/**
 * 自己直播间弹幕自动客服：监听弹幕 → 命中关键词 → 按话术库回复。
 *
 * 用法：
 *   npm run autoreply -- "https://live.douyin.com/<你自己直播间房间号>"
 *
 * 安全设计（看清楚再用）：
 * - 默认 dryRun=true：只打印"本来会回复什么"，不真发。确认无误后再改 reply-rules.json 里
 *   settings.dryRun=false，并且必须先在 noVNC 里用你自己的号登录抖音。
 * - 防封控制：全局限频(maxPerMinute)、两条之间最小间隔(minIntervalMs)、
 *   同一规则冷却(perRuleCooldownMs)、发送前随机延迟(replyDelayMs)、话术轮换。
 * - commentSelector 必须先在真实页面核对（用 probe-selector 脚本），空着会拒绝真发。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import type { Page } from 'playwright-core'
import { connect } from './browser.js'
import { pickAdapter, frameFromEvent, douyin } from './platforms/index.js'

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
  }
  rules: Rule[]
}

const url = process.argv[2]
if (!url) {
  console.error('用法: npm run autoreply -- "https://live.douyin.com/<你的房间号>"')
  process.exit(1)
}

const cfgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'reply-rules.json')
const cfg: Config = JSON.parse(readFileSync(cfgPath, 'utf8'))
const S = cfg.settings
const adapter = pickAdapter(url) ?? douyin

const ts = () => new Date().toLocaleTimeString('zh-CN')
const rand = (a: number, b: number) => a + Math.floor((b - a) * ((Date.now() % 997) / 997))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// 限频/去重状态
let lastSentAt = 0
const sentTimestamps: number[] = [] // 近一分钟内发送时间
const ruleCooldownUntil = new Map<string, number>()
const rrIndex = new Map<string, number>() // 每条规则话术轮换游标

function pickRule(content: string): Rule | null {
  for (const r of cfg.rules) {
    if (r.any.some((kw) => content.includes(kw))) return r
  }
  return null
}

/** 通过所有限频/冷却检查后，返回要发的话术；否则 null 并说明原因 */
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

async function sendComment(page: Page, text: string): Promise<void> {
  if (!S.commentSelector) throw new Error('commentSelector 未配置，拒绝真发（先用 probe-selector 核对评论框）')
  const box = page.locator(S.commentSelector)
  await box.click({ timeout: 5000 })
  await box.fill('') // 清空
  // 逐字输入更像真人
  for (const ch of text) await page.keyboard.type(ch, { delay: rand(40, 120) })
  await page.keyboard.press('Enter')
}

const { page } = await connect((e) => {
  const f = frameFromEvent(e)
  if (!f || !(adapter.wantsFrame?.(f) ?? true)) return
  for (const m of adapter.decodeFrame(f)) {
    if (m.kind !== 'chat' || !m.content) continue
    const rule = pickRule(m.content)
    if (!rule) continue

    const g = gate(rule)
    if ('skip' in g) {
      console.log(`[${ts()}] ⏭  命中[${rule.id}]「${m.content}」但跳过：${g.skip}`)
      continue
    }

    // 命中 → 记账 → 延迟后发送
    const now = Date.now()
    lastSentAt = now
    sentTimestamps.push(now)
    ruleCooldownUntil.set(rule.id, now + S.perRuleCooldownMs)

    void (async () => {
      await sleep(rand(S.replyDelayMs[0], S.replyDelayMs[1]))
      if (S.dryRun) {
        console.log(`[${ts()}] 🧪[dryRun] 收到「${m.user}: ${m.content}」→ 本来回复：${g.text}`)
        return
      }
      try {
        await sendComment(page, g.text)
        console.log(`[${ts()}] ✅ 已回复「${m.content}」→ ${g.text}`)
      } catch (err) {
        console.log(`[${ts()}] ❌ 发送失败：${(err as Error).message}`)
      }
    })()
  }
})

console.log(`连接${adapter.name}直播间: ${url}`)
console.log(`模式: ${S.dryRun ? '🧪 dryRun(不真发)' : '🔴 真发'} | 限频 ${S.maxPerMinute}/分钟, 最小间隔 ${S.minIntervalMs}ms`)
if (!S.dryRun && !S.commentSelector) console.log('⚠️  已设真发但 commentSelector 为空，会发送失败——先核对评论框选择器')
await page.goto(url, { waitUntil: 'domcontentloaded' })
console.log('开始监听自动回复（Ctrl+C 结束）...\n')
