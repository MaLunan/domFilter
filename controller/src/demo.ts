/**
 * 演示脚本：连上容器内浏览器 → 打开网页 → 观察事件 → 模拟点击 → 截图。
 * 跑之前先 docker compose up -d，并在 http://localhost:6080/vnc.html 围观。
 */
import { writeFile } from 'node:fs/promises'
import { connect, ariaSnapshot } from './browser.js'

const { browser, page } = await connect((e) => {
  console.log('[事件]', JSON.stringify(e))
})

console.log('== 打开 example.com ==')
await page.goto('https://example.com', { waitUntil: 'domcontentloaded' })

console.log('== ARIA 快照（给 LLM 看的结构化视图）==')
console.log(await ariaSnapshot(page))

console.log('== 模拟点击 "More information" 链接 ==')
await page.click('a')
await page.waitForLoadState('domcontentloaded')
console.log('当前 URL:', page.url())

await writeFile('demo.png', await page.screenshot())
console.log('== 截图已保存到 controller/demo.png ==')

await browser.close() // 只断开 CDP 连接，容器内浏览器继续运行
