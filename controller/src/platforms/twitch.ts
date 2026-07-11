/**
 * Twitch 适配器。Twitch 聊天走 IRC-over-WebSocket（纯文本），
 * 帧内是 IRC 行：`@tags :nick!nick@... PRIVMSG #channel :消息内容`。
 *
 * 注意：网页版 Twitch 是否把 IRC 帧暴露成可读的 WS text 帧，需用
 *   npm run record -- "https://www.twitch.tv/<频道>"
 * 抓一次确认；若走了别的传输，按样本调整 wantsFrame / 解析。
 */
import type { PlatformAdapter, LiveMessage } from './types.js'

export const twitch: PlatformAdapter = {
  id: 'twitch',
  name: 'Twitch',
  example: 'https://www.twitch.tv/频道名',
  ready: false,
  match: (u) => /twitch\.tv/.test(u),
  extractRoomId: (u) => u.match(/twitch\.tv\/([^/?#]+)/)?.[1] ?? null,
  wantsFrame: (f) => f.encoding === 'text' && (f.text?.includes('PRIVMSG') ?? false),
  commentKeywords: /send a message|chat|message/i,
  decodeFrame(f) {
    const out: LiveMessage[] = []
    for (const line of (f.text ?? '').split('\r\n')) {
      const at = line.indexOf(' PRIVMSG ')
      if (at < 0) continue
      const nick = line.match(/:([^!]+)!/)?.[1]
      const p = line.indexOf(' :', at)
      out.push({ kind: 'chat', user: nick, content: p >= 0 ? line.slice(p + 2) : '' })
    }
    return out
  },
}
