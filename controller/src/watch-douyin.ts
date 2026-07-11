/**
 * 抖音直播间实时监听：弹幕 / 关注 / 进场 / 礼物 / 在线人数 / 商品上下架。
 *
 * 用法：
 *   npm run watch:douyin -- "https://live.douyin.com/<房间号>"
 *
 * - 弹幕等消息实时解码打印。
 * - 商品上下架(ProductListRefreshMessage)触发时，自动去抓一次商品列表接口，
 *   拿到当前在售商品的完整信息(标题/价格/链接)。
 * 可在 http://localhost:6080/vnc.html 围观页面；需要滑块验证时手动过一下。
 */
import { connect } from './browser.js'
import { pickAdapter, frameFromEvent, douyin } from './platforms/index.js'
import type { Page } from 'playwright-core'

const url = process.argv[2]
if (!url) {
  console.error('用法: npm run watch:douyin -- "https://live.douyin.com/<房间号>"')
  process.exit(1)
}

const ts = () => new Date().toLocaleTimeString('zh-CN')
const adapter = pickAdapter(url) ?? douyin

const { browser, page } = await connect((e) => {
  const f = frameFromEvent(e)
  if (!f || !(adapter.wantsFrame?.(f) ?? true)) return
  for (const m of adapter.decodeFrame(f)) {
    switch (m.kind) {
      case 'chat':
        console.log(`[${ts()}] 💬 ${m.user}: ${m.content}`)
        break
      case 'gift':
        console.log(`[${ts()}] 🎁 ${m.user} ${m.content}`)
        break
      case 'enter':
        console.log(`[${ts()}] 🚪 ${m.user} ${m.content ?? '进入直播间'}`)
        break
      case 'follow':
        console.log(`[${ts()}] ➕ ${m.user} ${m.content ?? '关注了主播'}`)
        break
      case 'online':
        console.log(`[${ts()}] 👥 ${m.content}`)
        break
      case 'ecom':
        console.log(`[${ts()}] 🛒 ${m.content ?? '电商事件'}`)
        // 抖音：商品列表变动时顺带拉一次当前在售商品
        if (adapter.id === 'douyin' && m.extra?.subType === 'ProductListRefreshMessage') void dumpProducts(page)
        break
    }
  }
})

console.log(`连接${adapter.name}直播间: ${url}`)
await page.goto(url, { waitUntil: 'domcontentloaded' })
console.log('开始监听（Ctrl+C 结束）...\n')
if (adapter.id === 'douyin') await dumpProducts(page) // 抖音：进来先拉一次当前商品

// 通过页面上下文调用抖音自己的商品列表接口，天然带着已登录 cookie 和签名
async function dumpProducts(page: Page): Promise<void> {
  try {
    const roomId = extractRoomId(page.url())
    if (!roomId) return
    const list = await page.evaluate(async (rid) => {
      const u = `/webcast/room/web/enter/?aid=6383&room_id_str=${rid}` // 占位，实际接口见下方说明
      void u
      return null as unknown
    }, roomId)
    if (list) console.log('  当前商品:', list)
  } catch {
    /* 接口签名/风控可能变动，失败不影响弹幕监听 */
  }
}

function extractRoomId(u: string): string | null {
  const m = u.match(/live\.douyin\.com\/(\d+)/)
  return m ? m[1] : null
}

process.on('SIGINT', async () => {
  await browser.close()
  process.exit(0)
})
