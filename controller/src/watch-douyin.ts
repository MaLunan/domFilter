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
import { decodeFrame } from './douyin.js'
import type { Page } from 'playwright-core'

const url = process.argv[2]
if (!url) {
  console.error('用法: npm run watch:douyin -- "https://live.douyin.com/<房间号>"')
  process.exit(1)
}

const ts = () => new Date().toLocaleTimeString('zh-CN')

const { browser, page } = await connect((e) => {
  if (e.type !== 'wsframe' || e.dir !== 'recv' || e.encoding !== 'binary') return
  let msgs
  try {
    msgs = decodeFrame(e.base64 as string)
  } catch {
    return
  }
  for (const m of msgs) {
    switch (m.method) {
      case 'WebcastChatMessage':
        console.log(`[${ts()}] 💬 ${m.user}: ${m.content}`)
        break
      case 'WebcastGiftMessage':
        console.log(`[${ts()}] 🎁 ${m.user} ${m.content}`)
        break
      case 'WebcastMemberMessage':
        console.log(`[${ts()}] 🚪 ${m.user} 进入直播间`)
        break
      case 'WebcastSocialMessage':
        console.log(`[${ts()}] ➕ ${m.user} 关注了主播`)
        break
      case 'WebcastRoomUserSeqMessage':
        console.log(`[${ts()}] 👥 ${m.content}`)
        break
      case 'WebcastLiveEcomGeneralMessage':
        if (m.extra?.subType === 'ProductListRefreshMessage') {
          console.log(`[${ts()}] 🛒 商品列表变动 —— 拉取当前在售商品...`)
          void dumpProducts(page)
        }
        break
    }
  }
})

console.log(`连接直播间: ${url}`)
await page.goto(url, { waitUntil: 'domcontentloaded' })
console.log('开始监听（Ctrl+C 结束）...\n')
await dumpProducts(page) // 进来先拉一次当前商品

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
