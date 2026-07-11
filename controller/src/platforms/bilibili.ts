/**
 * B站直播弹幕适配器。协议公开：
 *   WS 帧 = 一或多个「包」，每包 16 字节头：
 *     pkLen(4) headerLen(2=16) protoVer(2) op(4) seq(4) + body
 *   protoVer: 0=JSON  1=人气(uint32)  2=zlib(内含嵌套包)  3=brotli(内含嵌套包)
 *   op: 3=心跳回复(人气)  5=命令消息(body 为 JSON: {cmd,data,info})  8=进房回复
 *   cmd: DANMU_MSG=弹幕  SEND_GIFT=礼物  INTERACT_WORD=进场/关注  SUPER_CHAT_MESSAGE=SC
 *
 * Node 自带 zlib 就能解 brotli/zlib，无需额外依赖。
 */
import zlib from 'node:zlib'
import type { PlatformAdapter, LiveMessage } from './types.js'

function* iterPackets(buf: Buffer): Generator<{ ver: number; op: number; body: Buffer }> {
  let off = 0
  while (off + 16 <= buf.length) {
    const pkLen = buf.readUInt32BE(off)
    const headerLen = buf.readUInt16BE(off + 4)
    const ver = buf.readUInt16BE(off + 6)
    const op = buf.readUInt32BE(off + 8)
    if (pkLen < headerLen || off + pkLen > buf.length) break
    yield { ver, op, body: buf.subarray(off + headerLen, off + pkLen) }
    off += pkLen
  }
}

function cmdToMsg(j: any): LiveMessage[] {
  const cmd: string = j?.cmd ?? ''
  if (cmd.startsWith('DANMU_MSG')) {
    const info = j.info ?? []
    return [{ kind: 'chat', user: info?.[2]?.[1], content: info?.[1] }]
  }
  switch (cmd) {
    case 'SEND_GIFT': {
      const d = j.data ?? {}
      return [{ kind: 'gift', user: d.uname, content: `送出 ${d.giftName ?? '礼物'} x${d.num ?? 1}` }]
    }
    case 'INTERACT_WORD': {
      const d = j.data ?? {}
      const follow = d.msg_type === 2 // 1 进场 2 关注 3 分享
      return [{ kind: follow ? 'follow' : 'enter', user: d.uname, content: follow ? '关注了主播' : '进入直播间' }]
    }
    case 'SUPER_CHAT_MESSAGE': {
      const d = j.data ?? {}
      return [{ kind: 'chat', user: d.user_info?.uname, content: `[SC¥${d.price}] ${d.message}` }]
    }
    case 'WATCHED_CHANGE':
      return [{ kind: 'online', content: `看过 ${j.data?.text_large ?? j.data?.num ?? ''}` }]
    case 'ONLINE_RANK_COUNT':
      return [{ kind: 'online', content: `高能 ${j.data?.count ?? ''}` }]
    default:
      return [] // PREPARING/LIVE/心跳等忽略
  }
}

function decode(buf: Buffer): LiveMessage[] {
  const out: LiveMessage[] = []
  for (const { ver, op, body } of iterPackets(buf)) {
    if (ver === 2) out.push(...decode(zlib.inflateSync(body)))
    else if (ver === 3) out.push(...decode(zlib.brotliDecompressSync(body)))
    else if (op === 5) {
      try {
        out.push(...cmdToMsg(JSON.parse(body.toString('utf8'))))
      } catch {
        /* 非 JSON body 忽略 */
      }
    } else if (op === 3 && body.length >= 4) {
      out.push({ kind: 'online', content: `人气 ${body.readUInt32BE(0)}` })
    }
  }
  return out
}

export const bilibili: PlatformAdapter = {
  id: 'bilibili',
  name: 'B站',
  example: 'https://live.bilibili.com/123456',
  ready: true,
  match: (u) => /live\.bilibili\.com/.test(u),
  extractRoomId: (u) => u.match(/live\.bilibili\.com\/(\d+)/)?.[1] ?? null,
  wantsFrame: (f) => f.encoding === 'binary',
  commentKeywords: /弹幕|发个弹幕|发送弹幕|说点什么|高能/,
  decodeFrame(f) {
    if (!f.base64) return []
    try {
      return decode(Buffer.from(f.base64, 'base64'))
    } catch {
      return []
    }
  },
}
