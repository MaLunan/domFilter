/**
 * 自动客服网页控制台后端。
 *   浏览器打开 http://localhost:3100 即可：实时看弹幕、命中高亮、商品上架提醒、
 *   一键开关自动回复、在线改话术和限频参数。
 *
 * 用法：
 *   npm run console -- "https://live.douyin.com/<房间号>"
 *   （房间号也可以之后在网页里填）
 *
 * 监听走容器(monitorCdpUrl)，真发走本机 Chrome(sendCdpUrl)——和 hybrid 一致。
 * dryRun/enabled 都能在网页里实时切换，无需重启。
 */
import { readFileSync, writeFileSync, existsSync, copyFileSync, openSync } from 'node:fs'
import { spawn } from 'node:child_process'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import http from 'node:http'
import express from 'express'
import { WebSocketServer, WebSocket } from 'ws'
import { chromium, type Page, type Browser } from 'playwright-core'
import { connect } from './browser.js'
import { pickAdapter, frameFromEvent, adapters, douyin, type PlatformAdapter } from './platforms/index.js'
import { mountPublish } from './publish.js'

const PORT = Number(process.env.CONSOLE_PORT ?? 3100)
const __dir = path.dirname(fileURLToPath(import.meta.url))
const cfgPath = path.resolve(__dir, '..', 'reply-rules.json')
const examplePath = path.resolve(__dir, '..', 'reply-rules.example.json')
const pubDir = path.resolve(__dir, '..', 'public')

// 首次运行（如 clone 后）没有 reply-rules.json，就从模板复制一份，真实配置不进 git
if (!existsSync(cfgPath) && existsSync(examplePath)) copyFileSync(examplePath, cfgPath)

interface Rule {
  id: string
  any: string[]
  replies: string[]
}
interface Settings {
  enabled: boolean
  dryRun: boolean
  minIntervalMs: number
  maxPerMinute: number
  perRuleCooldownMs: number
  replyDelayMs: [number, number]
  commentSelector: string
  monitorCdpUrl: string
  sendCdpUrl: string
  ignoreNicks?: string[]
  consoleUrl?: string
}
interface Config {
  settings: Settings
  rules: Rule[]
}

let cfg: Config = JSON.parse(readFileSync(cfgPath, 'utf8'))
const saveCfg = () => writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n')

const now = () => Date.now()
const rand = (a: number, b: number) => a + Math.floor((b - a) * ((now() % 997) / 997))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// ---- 运行时统计/限频状态 ----
const stats = { online: '-', hits: 0, sent: 0, room: process.argv[2] ?? '' }
// 当前平台适配器（随监听房间切换），选不到默认抖音
let adapter: PlatformAdapter = pickAdapter(stats.room) ?? douyin
let lastSentAt = 0
const sentTimestamps: number[] = []
const ruleCooldownUntil = new Map<string, number>()
const rrIndex = new Map<string, number>()

function pickRule(content: string): Rule | null {
  for (const r of cfg.rules) if (r.any.some((kw) => content.includes(kw))) return r
  return null
}
// 记录本机器人最近发出去的话术，用来识别"自己的回复被当成弹幕读回来"，避免自我循环刷屏
const recentReplies: Array<{ text: string; at: number }> = []
const normText = (s: string) => s.replace(/\s+/g, '').replace(/[～~。.！!，,]/g, '')
function rememberReply(text: string) {
  recentReplies.push({ text: normText(text), at: now() })
  while (recentReplies.length > 40) recentReplies.shift()
}
function isOwnEcho(content: string): boolean {
  const c = normText(content)
  const t = now()
  // 5 分钟内、内容与我们发过的某条话术高度重合 → 判定为自己的回声
  return recentReplies.some((r) => t - r.at < 300_000 && (r.text === c || c.includes(r.text) || r.text.includes(c)))
}

function gate(rule: Rule): { text: string } | { skip: string } {
  const S = cfg.settings
  const t = now()
  if (t < (ruleCooldownUntil.get(rule.id) ?? 0)) return { skip: `规则[${rule.id}]冷却中` }
  if (t - lastSentAt < S.minIntervalMs) return { skip: '距上条太近' }
  while (sentTimestamps.length && t - sentTimestamps[0] > 60_000) sentTimestamps.shift()
  if (sentTimestamps.length >= S.maxPerMinute) return { skip: '每分钟上限' }
  const i = (rrIndex.get(rule.id) ?? 0) % rule.replies.length
  rrIndex.set(rule.id, i + 1)
  return { text: rule.replies[i] }
}

// ---- WS 广播 ----
const clients = new Set<WebSocket>()
function push(msg: object) {
  const data = JSON.stringify(msg)
  for (const ws of clients) if (ws.readyState === WebSocket.OPEN) ws.send(data)
}
const pushStat = () =>
  push({ t: 'stat', ...stats, platform: adapter.name, platformId: adapter.id, enabled: cfg.settings.enabled, dryRun: cfg.settings.dryRun })

// ---- 发送端(本机 Chrome / 容器)：按需连接 ----
let sendPage: Page | null = null
let sendConnecting: Promise<void> | null = null

const roomId = (u: string) => pickAdapter(u)?.extractRoomId(u) ?? ''

/** 通过 CDP HTTP 保证发送端浏览器有一个标签页开在指定直播间（没有页面时连接会崩，先兜住） */
async function ensureRoomTab(cdpUrl: string, roomUrl: string): Promise<void> {
  let tabs: Array<{ type: string; url: string }> = []
  try {
    const r = await fetch(`${cdpUrl}/json/list`, { signal: AbortSignal.timeout(3000) })
    tabs = (await r.json()) as typeof tabs
  } catch {
    return // 拿不到列表就交给后续 connectOverCDP 报错
  }
  const pages = tabs.filter((t) => t.type === 'page')
  const wanted = roomId(roomUrl)
  const has = pages.some((p) => (wanted ? p.url.includes(wanted) : (pickAdapter(roomUrl) ?? adapter).match(p.url)))
  if (has) return
  // 没有目标房间的标签页 → 开一个
  await fetch(`${cdpUrl}/json/new?${roomUrl}`, { method: 'PUT', signal: AbortSignal.timeout(5000) }).catch(() => {})
}

async function ensureSendPage(): Promise<Page> {
  if (sendPage) return sendPage
  if (!sendConnecting) {
    sendConnecting = (async () => {
      const cdpUrl = cfg.settings.sendCdpUrl
      if (stats.room) await ensureRoomTab(cdpUrl, stats.room) // 关键：连接前先保证有页面
      const browser = await chromium.connectOverCDP(cdpUrl)
      const ctx = browser.contexts()[0]
      if (!ctx) throw new Error('发送端浏览器没有可用的上下文')
      const pages = ctx.pages()
      // 优先选直播间标签页，否则第一个，都没有再新开一个
      sendPage = pages.find((p) => adapter.match(p.url())) ?? pages[0] ?? (await ctx.newPage())
      push({ t: 'log', level: 'ok', text: `发送端已连接: ${sendPage.url()}` })
    })().catch((e) => {
      sendConnecting = null
      throw e
    })
  }
  await sendConnecting
  return sendPage!
}

// ---- 讲解商品：在同一个发送端浏览器里操作带货中控台标签页 ----
const hostOf = (u: string) => {
  try {
    return new URL(u).host
  } catch {
    return ''
  }
}
/** 保证发送端浏览器有一个标签页开在指定 URL（按 host 匹配），没有就开一个 */
async function ensureTabForUrl(cdpUrl: string, url: string): Promise<void> {
  const host = hostOf(url)
  if (!host) return
  let tabs: Array<{ type: string; url: string }> = []
  try {
    tabs = (await (await fetch(`${cdpUrl}/json/list`, { signal: AbortSignal.timeout(3000) })).json()) as typeof tabs
  } catch {
    return
  }
  if (tabs.some((t) => t.type === 'page' && hostOf(t.url) === host)) return
  await fetch(`${cdpUrl}/json/new?${url}`, { method: 'PUT', signal: AbortSignal.timeout(5000) }).catch(() => {})
}

// 控制端浏览器连接（用于中控台，和发送评论共用同一个本机 Chrome）
let ctrlBrowser: Browser | null = null
async function ctrlCtx() {
  if (!ctrlBrowser || !ctrlBrowser.isConnected()) ctrlBrowser = await chromium.connectOverCDP(cfg.settings.sendCdpUrl)
  const ctx = ctrlBrowser.contexts()[0]
  if (!ctx) throw new Error('发送端浏览器没有可用上下文')
  return ctx
}
async function ensureConsolePage(): Promise<Page> {
  const url = cfg.settings.consoleUrl
  if (!url) throw new Error('未设置中控台地址（先在"讲解商品"里填并打开）')
  await ensureTabForUrl(cfg.settings.sendCdpUrl, url)
  const ctx = await ctrlCtx()
  const host = hostOf(url)
  const page = ctx.pages().find((p) => hostOf(p.url()) === host)
  if (!page) throw new Error('没找到中控台标签页，请先点"打开中控台"并登录')
  return page
}

interface ExplainItem {
  idx: number
  label: string
  title: string
}
// 扫描中控台里的"讲解/取消讲解"按钮，并给每个打上 data-explain-idx 方便后续点击
async function scanExplain(): Promise<ExplainItem[]> {
  const page = await ensureConsolePage()
  return page.evaluate(() => {
    const re = /^(讲解|取消讲解|结束讲解|开始讲解|正在讲解|讲解中)$/
    const strip = /讲解|取消讲解|结束讲解|开始讲解|正在讲解|讲解中/g
    const out: Array<{ idx: number; label: string; title: string }> = []
    let i = 0
    for (const el of Array.from(document.querySelectorAll('button, [role="button"], a, span, div'))) {
      const txt = (el.textContent || '').trim()
      if (!re.test(txt)) continue
      if (el.childElementCount > 0) continue // 取最内层文字节点
      const r = el.getBoundingClientRect()
      if (r.width < 8 || r.height < 6) continue
      el.setAttribute('data-explain-idx', String(i))
      // 尽力往上找同卡片里的商品标题
      let title = ''
      let p: Element | null = el.parentElement
      for (let k = 0; k < 6 && p; k++) {
        const t = (p.textContent || '').replace(strip, '').trim()
        if (t.length >= 4) {
          title = t.slice(0, 40)
          break
        }
        p = p.parentElement
      }
      out.push({ idx: i, label: txt, title })
      i++
    }
    return out
  })
}

async function sendComment(text: string): Promise<void> {
  const S = cfg.settings
  if (!S.commentSelector) throw new Error('commentSelector 未配置')
  const page = await ensureSendPage()
  const box = page.locator(S.commentSelector)
  await box.click({ timeout: 5000 })
  await box.fill('')
  for (const ch of text) await page.keyboard.type(ch, { delay: rand(40, 120) })
  await page.keyboard.press('Enter')
}

// ---- 监听端(容器) ----
const monitor = await connect((e) => {
  const f = frameFromEvent(e)
  if (!f || !(adapter.wantsFrame?.(f) ?? true)) return
  for (const m of adapter.decodeFrame(f)) {
    if (m.kind === 'online') {
      if (m.content) stats.online = m.content
      pushStat()
      continue
    }
    // 商品/电商事件：单独高亮
    if (m.kind === 'ecom') {
      push({ t: 'event', kind: 'ecom', content: m.content ?? '电商事件' })
      continue
    }
    if (m.kind !== 'chat' || !m.content) {
      // 进场/关注/礼物等
      if (m.user || m.content) push({ t: 'event', kind: 'other', user: m.user, content: m.content })
      continue
    }

    // 弹幕
    push({ t: 'chat', user: m.user, content: m.content })

    // 防自我循环：忽略机器人自己发出去的回复被读回来的那条
    if (isOwnEcho(m.content)) {
      // 顺便学到机器人自己的昵称（回声那条的发送者就是机器人本身），加入忽略名单
      if (m.user) addIgnoreNick(m.user, '回声自动学习')
      continue
    }
    // 忽略指定账号（把机器人自己的抖音昵称填进 settings.ignoreNicks 更保险）
    if (m.user && cfg.settings.ignoreNicks?.includes(m.user)) continue

    const rule = pickRule(m.content)
    if (!rule) continue
    if (!cfg.settings.enabled) {
      push({ t: 'hit', user: m.user, content: m.content, ruleId: rule.id, action: 'paused', detail: '总开关关闭' })
      continue
    }
    const g = gate(rule)
    if ('skip' in g) {
      push({ t: 'hit', user: m.user, content: m.content, ruleId: rule.id, action: 'skip', detail: g.skip })
      continue
    }
    lastSentAt = now()
    sentTimestamps.push(lastSentAt)
    ruleCooldownUntil.set(rule.id, lastSentAt + cfg.settings.perRuleCooldownMs)
    stats.hits++
    // 立刻登记这条话术，抢在它被读回来之前，彻底堵死自我循环
    if (!cfg.settings.dryRun) rememberReply(g.text)

    void (async () => {
      await sleep(rand(cfg.settings.replyDelayMs[0], cfg.settings.replyDelayMs[1]))
      if (cfg.settings.dryRun) {
        push({ t: 'hit', user: m.user, content: m.content, ruleId: rule.id, reply: g.text, action: 'dryrun' })
        pushStat()
        return
      }
      try {
        await sendComment(g.text)
        stats.sent++
        push({ t: 'hit', user: m.user, content: m.content, ruleId: rule.id, reply: g.text, action: 'sent' })
      } catch (err) {
        push({ t: 'hit', user: m.user, content: m.content, ruleId: rule.id, reply: g.text, action: 'failed', detail: (err as Error).message })
      }
      pushStat()
    })()
  }
}, cfg.settings.monitorCdpUrl)

/** 把一个昵称加入忽略名单并持久化（去重） */
function addIgnoreNick(nick: string, source: string) {
  const n = (nick ?? '').trim()
  if (!n) return
  const list = cfg.settings.ignoreNicks ?? []
  if (list.includes(n)) return
  cfg.settings.ignoreNicks = [...list, n]
  saveCfg()
  push({ t: 'log', level: 'ok', text: `已识别机器人昵称并加入忽略名单：${n}（来源：${source}）` })
}

// 自动检测评论框选择器 + 尽力抓一下当前登录昵称
async function detectSelector(): Promise<{ ok: true; selector: string; placeholder: string; nick: string } | { ok: false; reason: string }> {
  let page: Page
  try {
    page = await ensureSendPage()
  } catch (e) {
    return { ok: false, reason: `连不上发送端浏览器(${cfg.settings.sendCdpUrl}): ${(e as Error).message}` }
  }
  if (!adapter.match(page.url())) {
    return { ok: false, reason: `发送端当前不在${adapter.name}直播间页面，请先在该浏览器里打开你的直播间` }
  }
  let found: { best: { sel: string; ph: string } | null; nick: string }
  try {
    found = await page.evaluate((kwSource: string) => {
    const kw = new RegExp(kwSource)
    type C = { sel: string; ph: string; score: number }
    const list: C[] = []
    const nodes = document.querySelectorAll('input, textarea, [contenteditable="true"], [contenteditable=""]')
    nodes.forEach((n) => {
      const el = n as HTMLElement
      const r = el.getBoundingClientRect()
      if (r.width < 40 || r.height < 10) return // 不可见/太小
      const ph = el.getAttribute('placeholder') || el.getAttribute('data-placeholder') || el.getAttribute('aria-label') || ''
      const e2e = el.getAttribute('data-e2e')
      const cls = (el.className || '').toString().trim().split(/\s+/)[0]
      // 生成稳定选择器：优先 data-e2e，其次 placeholder，其次 contenteditable，最后 class
      let sel = el.tagName.toLowerCase()
      if (e2e) sel = `[data-e2e="${e2e}"]`
      else if (el.getAttribute('placeholder')) sel = `${sel}[placeholder="${el.getAttribute('placeholder')}"]`
      else if (el.getAttribute('contenteditable') !== null) sel = '[contenteditable="true"]'
      else if (cls) sel = `${sel}.${cls}`
      let score = r.y // 越靠下越可能是评论框
      if (kw.test(ph)) score += 100000 // placeholder 命中关键词，强优先
      list.push({ sel, ph, score })
    })
    list.sort((a, b) => b.score - a.score)

    // 尽力抓当前登录昵称：从常见头像/昵称节点的 alt/title/文本里找（内联，勿抽具名函数，否则 esbuild 注入 __name 会在页面里报错）
    let nick = ''
    const nickSels = [
      '[data-e2e*="user-info"] img',
      'img[class*="avatar" i]',
      '[class*="nickname" i]',
      '[class*="userName" i]',
      '[data-e2e*="nickname"]',
    ]
    for (const s of nickSels) {
      const el = document.querySelector(s)
      const t = ((el && (el.getAttribute('alt') || el.getAttribute('title') || el.textContent)) || '').trim()
      if (t && t.length >= 1 && t.length <= 20) { nick = t; break }
    }
    return { best: list[0] ?? null, nick }
    }, adapter.commentKeywords.source)
  } catch (e) {
    return { ok: false, reason: `检测脚本执行失败: ${(e as Error).message}` }
  }
  if (!found.best) return { ok: false, reason: '没找到可见的输入框，请确认已登录、直播间已完全加载' }
  cfg.settings.commentSelector = found.best.sel
  saveCfg()
  if (found.nick) addIgnoreNick(found.nick, '检测评论框')
  return { ok: true, selector: found.best.sel, placeholder: found.best.ph, nick: found.nick }
}

async function gotoRoom(url: string) {
  stats.room = url
  adapter = pickAdapter(url) ?? douyin
  pushStat() // 立刻把新平台推给前端
  await monitor.page.goto(url, { waitUntil: 'domcontentloaded' })
  push({ t: 'log', level: 'ok', text: `监听已切到房间(${adapter.name}): ${url}` })
}

// ---- HTTP / API ----
const app = express()
app.use(express.json())
app.use(express.static(pubDir))

app.get('/api/config', (_req, res) => res.json({ ...cfg, stats }))

// 支持的平台列表（前端平台下拉用），current 标出当前监听平台
app.get('/api/platforms', (_req, res) =>
  res.json(adapters.map((a) => ({ id: a.id, name: a.name, example: a.example, ready: a.ready, current: a.id === adapter.id }))),
)

// 更新设置（部分字段）
app.post('/api/settings', (req, res) => {
  const patch = req.body as Partial<Settings>
  // 切换发送目标时，丢弃旧的发送端连接，下次真发/检测重新连
  if (patch.sendCdpUrl && patch.sendCdpUrl !== cfg.settings.sendCdpUrl) {
    sendPage = null
    sendConnecting = null
    ctrlBrowser = null
  }
  cfg.settings = { ...cfg.settings, ...patch }
  saveCfg()
  pushStat()
  res.json({ ok: true, settings: cfg.settings })
})

// 一键启动本机 Chrome（带调试端口 9222 + 独立 profile，不影响日常 Chrome）
const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
]
async function portAlive(cdpUrl: string): Promise<boolean> {
  try {
    const r = await fetch(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(1500) })
    return r.ok
  } catch {
    return false
  }
}
app.post('/api/launch-chrome', async (_req, res) => {
  const local = 'http://127.0.0.1:9222'
  // 已经起过就直接复用（并确保打开监听房间的标签页）
  if (await portAlive(local)) {
    cfg.settings.sendCdpUrl = local
    sendPage = null
    sendConnecting = null
    saveCfg()
    if (stats.room) await ensureRoomTab(local, stats.room)
    push({ t: 'log', level: 'ok', text: `本机 Chrome 已在运行，直接复用${stats.room ? '，并打开了直播间' : ''}` })
    return res.json({ ok: true, already: true })
  }
  const bin = CHROME_CANDIDATES.find((p) => existsSync(p))
  if (!bin) return res.json({ ok: false, reason: '没找到 Chrome/Edge/Chromium，请手动启动或改用容器发送端' })

  const profile = path.join(os.homedir(), 'chrome-debug-profile')
  const openUrl = stats.room || 'https://live.douyin.com'
  const args = ['--remote-debugging-port=9222', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', openUrl]
  try {
    const child = spawn(bin, args, { detached: true, stdio: 'ignore' })
    child.unref()
  } catch (e) {
    return res.json({ ok: false, reason: `启动失败: ${(e as Error).message}` })
  }
  // 等调试端口就绪（最多 ~12s）
  let up = false
  for (let i = 0; i < 40; i++) {
    if (await portAlive(local)) {
      up = true
      break
    }
    await sleep(300)
  }
  if (!up) return res.json({ ok: false, reason: 'Chrome 已拉起但调试端口未就绪，请稍等重试' })

  cfg.settings.sendCdpUrl = local
  sendPage = null
  sendConnecting = null
  saveCfg()
  push({ t: 'log', level: 'ok', text: `本机 Chrome 已启动(${path.basename(bin)})，已打开 ${openUrl}，请在其中扫码登录抖音` })
  res.json({ ok: true, bin: path.basename(bin), opened: openUrl })
})

// 关闭本机调试 Chrome（只杀监听 9222 的进程，不动日常 Chrome）
app.post('/api/kill-chrome', async (_req, res) => {
  const pids = await new Promise<string[]>((resolve) => {
    const p = spawn('lsof', ['-ti', 'tcp:9222', '-sTCP:LISTEN'])
    let out = ''
    p.stdout.on('data', (d) => (out += d))
    p.on('close', () => resolve(out.split(/\s+/).filter(Boolean)))
    p.on('error', () => resolve([]))
  })
  if (!pids.length) {
    push({ t: 'log', level: 'ok', text: '9222 上没有调试 Chrome 在跑' })
    return res.json({ ok: true, killed: 0 })
  }
  for (const pid of pids) spawn('kill', [pid])
  sendPage = null
  sendConnecting = null
  push({ t: 'log', level: 'ok', text: `已关闭本机调试 Chrome (pid ${pids.join(',')})` })
  res.json({ ok: true, killed: pids.length })
})

// 一键检测评论框选择器（在发送端浏览器当前页面上）
app.post('/api/detect-selector', async (_req, res) => {
  const r = await detectSelector()
  if (r.ok) push({ t: 'log', level: 'ok', text: `已自动识别评论框: ${r.selector}` })
  res.json(r)
})

// 覆盖话术规则
app.post('/api/rules', (req, res) => {
  cfg.rules = req.body as Rule[]
  saveCfg()
  res.json({ ok: true, count: cfg.rules.length })
})

// 打开/设置带货中控台地址
app.post('/api/console/open', async (req, res) => {
  const { url } = req.body as { url?: string }
  if (!url || !hostOf(url)) return res.status(400).json({ error: '中控台 URL 无效' })
  cfg.settings.consoleUrl = url
  saveCfg()
  try {
    await ensureTabForUrl(cfg.settings.sendCdpUrl, url)
    push({ t: 'log', level: 'ok', text: `已在发送端浏览器打开中控台：${url}（如未登录请在该标签页登录）` })
    res.json({ ok: true })
  } catch (e) {
    res.json({ ok: false, reason: (e as Error).message })
  }
})

// 扫描讲解按钮
app.post('/api/explain/scan', async (_req, res) => {
  try {
    const items = await scanExplain()
    res.json({ ok: true, items })
  } catch (e) {
    res.json({ ok: false, reason: (e as Error).message })
  }
})

// 一键点击第 index 个讲解按钮（直接作用到直播间，观众会看到）
app.post('/api/explain/click', async (req, res) => {
  const { index } = req.body as { index?: number }
  if (typeof index !== 'number') return res.status(400).json({ error: '缺少 index' })
  try {
    const page = await ensureConsolePage()
    await page.locator(`[data-explain-idx="${index}"]`).click({ timeout: 5000 })
    // 点完重新扫一遍，返回最新状态（讲解↔取消讲解会切换）
    const items = await scanExplain().catch(() => [])
    push({ t: 'log', level: 'ok', text: `已点击讲解按钮 #${index}` })
    res.json({ ok: true, items })
  } catch (e) {
    res.json({ ok: false, reason: `点击失败（可能页面刷新了，请重新扫描）：${(e as Error).message}` })
  }
})

// 切房间
app.post('/api/room', async (req, res) => {
  const { url } = req.body as { url?: string }
  if (!url) return res.status(400).json({ error: '缺少 url' })
  await gotoRoom(url)
  res.json({ ok: true, room: url })
})

// 一键分发（草稿优先，走发送端浏览器的登录态）
mountPublish(app, { getSendCdpUrl: () => cfg.settings.sendCdpUrl, log: push })

// 停止服务：网页上「🛑 停止服务」按钮调这里，杀掉本机进程（省去手动 lsof kill）
app.post('/api/shutdown', (_req, res) => {
  res.json({ ok: true })
  console.log('收到停止请求，进程即将退出')
  setTimeout(() => process.exit(0), 200)
})

// 重启服务：脱离启动一个新进程（等端口释放后再 exec 原命令），随后本进程退出。
// 新进程日志写到 /tmp/domfilter-console.log（脱离终端后拿不到 stdout）。
app.post('/api/restart', (_req, res) => {
  res.json({ ok: true })
  console.log('收到重启请求，进程即将重启')
  const out = openSync('/tmp/domfilter-console.log', 'a')
  // 等端口释放后用 npm 重新起 console：npm 会正确加载 tsx（直接 node 跑 .ts 会因缺 tsx 而失败）。
  // PATH/CONSOLE_PORT 等靠 env: process.env 继承。
  const wait = `for _ in $(seq 1 60); do lsof -ti tcp:${PORT} -sTCP:LISTEN >/dev/null 2>&1 || break; sleep 0.25; done; exec npm run console`
  const child = spawn('bash', ['-c', wait], {
    cwd: process.cwd(),
    env: process.env,
    detached: true,
    stdio: ['ignore', out, out],
  })
  child.unref()
  setTimeout(() => process.exit(0), 250)
})

const server = http.createServer(app)
const wss = new WebSocketServer({ server, path: '/feed' })
wss.on('connection', (ws) => {
  clients.add(ws)
  ws.send(JSON.stringify({ t: 'stat', ...stats, platform: adapter.name, platformId: adapter.id, enabled: cfg.settings.enabled, dryRun: cfg.settings.dryRun }))
  ws.on('close', () => clients.delete(ws))
})

server.listen(PORT, async () => {
  console.log(`功能入口:     http://localhost:${PORT}`)
  console.log(`直播自动客服: http://localhost:${PORT}/douyin.html`)
  if (stats.room) await gotoRoom(stats.room)
  else console.log('未指定房间，请在网页里填写直播间 URL')
})
