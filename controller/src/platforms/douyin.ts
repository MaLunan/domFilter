/** 抖音适配器：把底层 protobuf 解码（../douyin.ts）包装成归一化消息。 */
import { decodeFrame as decodeDouyin } from '../douyin.js'
import type { PlatformAdapter, LiveMessage, MsgKind } from './types.js'

const KIND: Record<string, MsgKind> = {
  WebcastChatMessage: 'chat',
  WebcastGiftMessage: 'gift',
  WebcastMemberMessage: 'enter',
  WebcastSocialMessage: 'follow',
  WebcastRoomUserSeqMessage: 'online',
}

function kindOf(method: string): MsgKind {
  if (/Ecom|Product|Shopping/i.test(method)) return 'ecom'
  return KIND[method] ?? 'other'
}

export const douyin: PlatformAdapter = {
  id: 'douyin',
  name: '抖音',
  example: 'https://live.douyin.com/123456789',
  ready: true,
  match: (u) => /live\.douyin\.com/.test(u),
  extractRoomId: (u) => u.match(/live\.douyin\.com\/(\d+)/)?.[1] ?? null,
  wantsFrame: (f) => f.encoding === 'binary',
  commentKeywords: /说点什么|发个弹幕|评论|互动|发言|弹幕/,
  decodeFrame(f) {
    if (!f.base64) return []
    try {
      return decodeDouyin(f.base64).map((m) => ({
        kind: kindOf(m.method),
        user: m.user,
        content: m.content,
        extra: m.extra,
      }))
    } catch {
      return []
    }
  },
}
