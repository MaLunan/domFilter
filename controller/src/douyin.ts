/**
 * 抖音直播 WebSocket(webcast im) 协议解码。
 *
 * 帧结构：外层 PushFrame(protobuf) → payload 通常 gzip 压缩 → Response(protobuf)
 *   → messagesList[]，每条 Message 有 method(消息类型名) 和 payload(该类型的 protobuf)。
 * 弹幕、进场、礼物、在线人数、商品变动都是不同的 method。
 *
 * 因为我们拦的是真浏览器已解密的帧，签名/加密都不用管，只需按 protobuf 解。
 */
import protobuf from 'protobufjs'
import zlib from 'node:zlib'

// 只声明我们要用到的字段，抖音消息体字段很多，按需补充即可。
const PROTO = `
syntax = "proto3";

message PushFrame {
  uint64 seqId = 1;
  uint64 logId = 2;
  uint64 service = 3;
  uint64 method = 4;
  repeated HeadersList headersList = 5;
  string payloadEncoding = 6;
  string payloadType = 7;
  bytes payload = 8;
}
message HeadersList { string key = 1; string value = 2; }

message Response {
  repeated Message messagesList = 1;
  string cursor = 2;
  uint64 fetchInterval = 3;
  uint64 now = 4;
  string internalExt = 5;
  uint32 fetchType = 6;
  bool needAck = 9;
  string pushServer = 10;
}
message Message {
  string method = 1;
  bytes payload = 2;
  int64 msgId = 3;
  int32 msgType = 4;
  int64 offset = 5;
}

message ChatMessage {
  Common common = 1;
  User user = 2;
  string content = 3;
}
message MemberMessage {   // 进场
  Common common = 1;
  User user = 2;
}
message SocialMessage {   // 关注/分享
  Common common = 1;
  User user = 2;
}
message GiftMessage {     // 礼物
  Common common = 1;
  uint64 giftId = 2;
  uint64 comboCount = 6;
  User user = 7;
  Gift gift = 15;
}
message RoomUserSeqMessage { // 在线人数
  Common common = 1;
  int64 total = 3;
  string totalStr = 8;
}
message Common { string method = 1; uint64 msgId = 2; uint64 roomId = 3; }
message User {
  uint64 id = 1;
  string nickName = 3;
}
message Gift { uint64 id = 1; string name = 16; }
`

const root = protobuf.parse(PROTO, { keepCase: true }).root
const PushFrame = root.lookupType('PushFrame')
const Response = root.lookupType('Response')
const ChatMessage = root.lookupType('ChatMessage')
const MemberMessage = root.lookupType('MemberMessage')
const SocialMessage = root.lookupType('SocialMessage')
const GiftMessage = root.lookupType('GiftMessage')
const RoomUserSeqMessage = root.lookupType('RoomUserSeqMessage')

export interface DouyinMessage {
  method: string
  user?: string
  content?: string
  extra?: Record<string, unknown>
}

/** 解一帧原始 WS 二进制(Buffer 或 base64 字符串)，返回其中的所有业务消息 */
export function decodeFrame(input: Buffer | string): DouyinMessage[] {
  const buf = typeof input === 'string' ? Buffer.from(input, 'base64') : input
  const frame = PushFrame.decode(buf) as unknown as { payload?: Uint8Array; payloadType?: string }
  if (!frame.payload || frame.payload.length === 0) return []

  // payload 一般 gzip 压缩（URL 里 compress=gzip）；也可能没压
  let body: Buffer = Buffer.from(frame.payload)
  if (body[0] === 0x1f && body[1] === 0x8b) body = zlib.gunzipSync(body)

  const resp = Response.decode(body) as unknown as {
    messagesList?: Array<{ method: string; payload: Uint8Array }>
  }
  const out: DouyinMessage[] = []
  for (const m of resp.messagesList ?? []) {
    out.push(decodeMessage(m.method, Buffer.from(m.payload)))
  }
  return out
}

/** 不依赖完整 proto，从 protobuf 字节里取指定字段号的第一个字符串（用于取电商子类型名） */
function firstString(buf: Buffer, field: number): string | undefined {
  let i = 0
  while (i < buf.length) {
    const tag = buf[i++]
    const fn = tag >> 3
    const wt = tag & 7
    if (wt === 2) {
      let len = 0,
        sh = 0
      while (i < buf.length) {
        const b = buf[i++]
        len |= (b & 0x7f) << sh
        if (!(b & 0x80)) break
        sh += 7
      }
      if (fn === field) return buf.subarray(i, i + len).toString('utf8')
      i += len
    } else if (wt === 0) {
      while (i < buf.length && buf[i++] & 0x80);
    } else if (wt === 5) i += 4
    else if (wt === 1) i += 8
    else break
  }
  return undefined
}

function decodeMessage(method: string, payload: Buffer): DouyinMessage {
  try {
    switch (method) {
      case 'WebcastChatMessage': {
        const d = ChatMessage.decode(payload) as any
        return { method, user: d.user?.nickName, content: d.content }
      }
      case 'WebcastMemberMessage': {
        const d = MemberMessage.decode(payload) as any
        return { method, user: d.user?.nickName, content: '进入直播间' }
      }
      case 'WebcastSocialMessage': {
        const d = SocialMessage.decode(payload) as any
        return { method, user: d.user?.nickName, content: '关注了主播' }
      }
      case 'WebcastGiftMessage': {
        const d = GiftMessage.decode(payload) as any
        return {
          method,
          user: d.user?.nickName,
          content: `送出 ${d.gift?.name ?? '礼物'} x${d.comboCount ?? 1}`,
        }
      }
      case 'WebcastRoomUserSeqMessage': {
        const d = RoomUserSeqMessage.decode(payload) as any
        return { method, content: `在线人数 ${d.totalStr ?? d.total}` }
      }
      case 'WebcastLiveEcomGeneralMessage': {
        // 电商消息是个壳，真正类型在内层 f2；ProductListRefreshMessage = 商品上/下架
        const sub = firstString(payload, 2)
        return { method, content: sub ? `电商事件: ${sub}` : '电商事件', extra: { subType: sub } }
      }
      case 'WebcastLiveShoppingMessage':
        return { method, content: '直播购物事件', extra: { raw_len: payload.length } }
      default:
        // 商品相关(WebcastLive*/*Product*/*Shopping*)等未细解的，先原样标注，
        // 拿到样本后再补对应 message 定义。
        return { method, extra: { raw_len: payload.length } }
    }
  } catch (e) {
    return { method, extra: { decode_error: (e as Error).message } }
  }
}
