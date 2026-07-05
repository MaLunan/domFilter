/**
 * WebSocket 帧录制器 —— 摸清一个直播平台弹幕/商品协议的第一步。
 *
 * 用法：
 *   npm run record -- "<直播间URL>" [秒数]
 *   例：npm run record -- "https://live.bilibili.com/123" 60
 *
 * 会把这段时间内所有 WS 帧（文本预览 + 二进制 base64）写到 ws-<时间>.jsonl，
 * 同时在终端打印每个 WS 连接的地址和帧数统计，方便判断哪条连接是弹幕流。
 * 拿到样本后再按平台协议（JSON / protobuf）写解码器。
 */
import { createWriteStream } from 'node:fs'
import { connect } from './browser.js'

const url = process.argv[2]
const seconds = Number(process.argv[3] ?? 60)
if (!url) {
  console.error('用法: npm run record -- "<直播间URL>" [秒数]')
  process.exit(1)
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const outPath = `ws-${stamp}.jsonl`
const out = createWriteStream(outPath)

// 每条 WS 连接的统计：帧数 + 总字节，用来一眼看出哪条是高频弹幕流
const stats = new Map<string, { frames: number; bytes: number; encoding: string }>()

const { browser, page } = await connect((e) => {
  if (e.type === 'ws') {
    console.log(`[WS ${e.event}] ${e.url}`)
    return
  }
  if (e.type !== 'wsframe') return
  out.write(JSON.stringify(e) + '\n')
  const key = String(e.url)
  const s = stats.get(key) ?? { frames: 0, bytes: 0, encoding: String(e.encoding) }
  s.frames++
  s.bytes += Number(e.size ?? 0)
  stats.set(key, s)
})

console.log(`打开直播间: ${url}`)
await page.goto(url, { waitUntil: 'domcontentloaded' })
console.log(`录制 ${seconds}s，结束后写入 ${outPath} ...`)
console.log('（可在 http://localhost:6080/vnc.html 围观页面，需要登录/滑块就手动过一下）')

await page.waitForTimeout(seconds * 1000)

console.log('\n== 各 WS 连接帧数统计（帧多的通常就是弹幕流）==')
for (const [wsUrl, s] of [...stats.entries()].sort((a, b) => b[1].frames - a[1].frames)) {
  console.log(`  ${s.frames} 帧 / ${s.bytes} 字节 / ${s.encoding}\n    ${wsUrl}`)
}
out.end()
console.log(`\n原始帧已存到 controller/${outPath}`)
await browser.close()
