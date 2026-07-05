/**
 * 探测直播间评论框选择器 —— 登录后运行。
 *
 * 用法：
 *   1. 先在 http://localhost:6080/vnc.html 里用你自己的号扫码登录抖音
 *   2. npm run probe:selector -- "https://live.douyin.com/<你的房间号>"
 *   3. 从输出里找到评论框（placeholder 一般是"说点什么…"之类），
 *      把建议的 selector 填到 reply-rules.json 的 settings.commentSelector
 */
import { connect } from './browser.js'

const url = process.argv[2]
if (!url) {
  console.error('用法: npm run probe:selector -- "https://live.douyin.com/<房间号>"')
  process.exit(1)
}

const { browser, page } = await connect()
await page.goto(url, { waitUntil: 'domcontentloaded' })
await page.waitForTimeout(6000)

const cands = await page.evaluate(() => {
  const out: Array<Record<string, unknown>> = []
  const nodes = document.querySelectorAll('input, textarea, [contenteditable="true"], [contenteditable=""]')
  nodes.forEach((n) => {
    const el = n as HTMLElement
    const r = el.getBoundingClientRect()
    if (r.width === 0 || r.height === 0) return
    // 生成一个可用的建议选择器：优先 placeholder，其次首个 class
    const ph = el.getAttribute('placeholder') || el.getAttribute('data-placeholder') || ''
    const cls = (el.className || '').toString().trim().split(/\s+/)[0]
    let suggest = el.tagName.toLowerCase()
    if (ph) suggest = `${suggest}[placeholder="${ph}"]`
    else if (el.getAttribute('contenteditable') !== null) suggest = `[contenteditable="true"]`
    else if (cls) suggest = `${suggest}.${cls}`
    out.push({
      tag: el.tagName.toLowerCase(),
      contenteditable: el.getAttribute('contenteditable'),
      placeholder: ph,
      y: Math.round(r.y),
      suggestSelector: suggest,
    })
  })
  return out
})

if (!cands.length) {
  console.log('没找到可见的输入框。请确认：1) 已登录 2) 页面已完全加载 3) 评论框在可视区域内')
} else {
  console.log('== 页面上的可见输入框（评论框通常 placeholder 含"说点什么/评论/弹幕"，且在页面底部 y 值大）==\n')
  for (const c of cands) {
    console.log(`  [${c.tag}] y=${c.y} placeholder="${c.placeholder}"`)
    console.log(`     建议 selector: ${c.suggestSelector}\n`)
  }
  console.log('把评论框对应的 "建议 selector" 填到 reply-rules.json 的 settings.commentSelector')
}
await browser.close()
