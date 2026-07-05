/**
 * 混合模式自动客服：
 *   监听弹幕  → 容器里的 Chromium（monitorCdpUrl，机房也无所谓，只收数据）
 *   发送回复  → 你本机的真 Chrome（sendCdpUrl，真指纹/真IP/已登录，最干净）
 *
 * 用法：
 *   监听端(容器)由这条命令自己连并导航；发送端(本机Chrome)需你先手动准备好：
 *     1. 启动带调试端口的 Chrome：
 *        /Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome \
 *          --remote-debugging-port=9222 --user-data-dir="$HOME/chrome-debug-profile"
 *     2. 在这个 Chrome 里登录抖音、打开你自己的直播间页面
 *     3. 用 probe:selector 对着这个 Chrome 抠出评论框 selector 填进 reply-rules.json：
 *        CDP_URL=http://127.0.0.1:9222 npm run probe:selector -- "<你的直播间URL>"
 *     4. reply-rules.json 里 dryRun 改 false，再跑：
 *        npm run autoreply:hybrid -- "<你的直播间URL>"
 *
 * dryRun=true 时只连监听端(容器)、只打印，不需要本机 Chrome，可先单独验证命中逻辑。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import type { Page } from 'playwright-core'
import { connect } from './browser.js'
import { decodeFrame } from './douyin.js'

interface Rule {
  id: string
  any: string[]
  replies: string[]
}
interface Config {
  settings: {
    dryRun: boolean
    minIntervalMs: number
    maxPerMinute: number
    perRuleCooldownMs: number
    replyDelayMs: [number, number]
    commentSelector: string
    monitorCdpUrl: string
    sendCdpUrl: string
  }
  rules: Rule[]
}

const url = process.argv[2]
if (!url) {
  console.error('用法: npm run autoreply:hybrid -- "https://live.douyin.com/<你的房间号>"')
  process.exit(1)
}

const cfgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'reply-rules.json')
const cfg: Config = JSON.parse(readFileSync(cfgPath, 'utf8'))
const S = cfg.settings

const ts = () => new Date().toLocaleTimeString('zh-CN')
const rand = (a: number, b: number) => a + Math.floor((b - a) * ((Date.now() % 997) / 997))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// 限频/去重状态
let lastSentAt = 0
const sentTimestamps: number[] = []
const ruleCooldownUntil = new Map<string, number>()
const rrIndex = new Map<string, number>()

function pickRule(content: string): Rule | null {
  for (const r of cfg.rules) if (r.any.some((kw) => content.includes(kw))) return r
  return null
}

function gate(rule: Rule): { text: string } | { skip: string } {
  const now = Date.now()
  if (now < (ruleCooldownUntil.get(rule.id) ?? 0)) return { skip: `规则[${rule.id}]冷却中` }
  if (now - lastSentAt < S.minIntervalMs) return { skip: '距上条太近' }
  while (sentTimestamps.length && now - sentTimestamps[0] > 60_000) sentTimestamps.shift()
  if (sentTimestamps.length >= S.maxPerMinute) return { skip: '已达每分钟上限' }
  const i = (rrIndex.get(rule.id) ?? 0) % rule.replies.length
  rrIndex.set(rule.id, i + 1)
  return { text: rule.replies[i] }
}

// 发送端：本机 Chrome 的页面（dryRun 时为 null）
let sendPage: Page | null = null

async function sendComment(text: string): Promise<void> {
  if (!sendPage) throw new Error('发送端未连接')
  if (!S.commentSelector) throw new Error('commentSelector 未配置')
  const box = sendPage.locator(S.commentSelector)
  await box.click({ timeout: 5000 })
  await box.fill('')
  for (const ch of text) await sendPage.keyboard.type(ch, { delay: rand(40, 120) })
  await sendPage.keyboard.press('Enter')
}

// --- 发送端(本机 Chrome)：仅在真发时连接 ---
if (!S.dryRun) {
  if (!S.commentSelector) {
    console.error('❌ 真发模式但 commentSelector 为空。先用 probe:selector 对着本机 Chrome 抠出评论框。')
    process.exit(1)
  }
  try {
    const send = await connect(undefined, S.sendCdpUrl)
    sendPage = send.page
    const onRoom = /live\.douyin\.com/.test(sendPage.url())
    console.log(`发送端(本机Chrome) 已连接，当前页面: ${sendPage.url()}`)
    if (!onRoom) console.log('⚠️  本机 Chrome 当前不在抖音直播间页面，请先在该 Chrome 里打开并登录你的直播间。')
  } catch (err) {
    console.error(`❌ 连不上本机 Chrome(${S.sendCdpUrl})：${(err as Error).message}`)
    console.error('   请先用调试端口启动 Chrome 并登录抖音（见文件头注释）。')
    process.exit(1)
  }
}

// --- 监听端(容器)：连接并挂弹幕解码 ---
const monitor = await connect((e) => {
  if (e.type !== 'wsframe' || e.dir !== 'recv' || e.encoding !== 'binary') return
  let msgs
  try {
    msgs = decodeFrame(e.base64 as string)
  } catch {
    return
  }
  for (const m of msgs) {
    if (m.method !== 'WebcastChatMessage' || !m.content) continue
    const rule = pickRule(m.content)
    if (!rule) continue
    const g = gate(rule)
    if ('skip' in g) {
      console.log(`[${ts()}] ⏭  命中[${rule.id}]「${m.content}」跳过：${g.skip}`)
      continue
    }
    const now = Date.now()
    lastSentAt = now
    sentTimestamps.push(now)
    ruleCooldownUntil.set(rule.id, now + S.perRuleCooldownMs)

    void (async () => {
      await sleep(rand(S.replyDelayMs[0], S.replyDelayMs[1]))
      if (S.dryRun || !sendPage) {
        console.log(`[${ts()}] 🧪[dryRun] 「${m.user}: ${m.content}」→ 本来回复：${g.text}`)
        return
      }
      try {
        await sendComment(g.text)
        console.log(`[${ts()}] ✅ 已回复「${m.content}」→ ${g.text}`)
      } catch (err) {
        console.log(`[${ts()}] ❌ 发送失败：${(err as Error).message}`)
      }
    })()
  }
}, S.monitorCdpUrl)

console.log(`监听端(容器) ${S.monitorCdpUrl} → 打开 ${url}`)
console.log(`模式: ${S.dryRun ? '🧪 dryRun(不真发)' : '🔴 真发→本机Chrome'} | 限频 ${S.maxPerMinute}/分钟`)
await monitor.page.goto(url, { waitUntil: 'domcontentloaded' })
console.log('开始监听自动回复（Ctrl+C 结束）...\n')
