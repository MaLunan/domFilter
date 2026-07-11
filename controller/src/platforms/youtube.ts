/**
 * YouTube 适配器（骨架 —— 采集路径与其它平台不同）。
 *
 * YouTube 直播聊天**不走 WebSocket**，而是 HTTP 轮询：
 *   POST youtubei/v1/live_chat/get_live_chat  → JSON(continuation + actions[])
 * 因此 wantsFrame 恒为 false（拦 WS 帧的通道拿不到它）。要支持需二选一：
 *   A) 在 browser.ts 增加「网络响应体捕获」通道，拦 get_live_chat 的响应 JSON；
 *   B) 在页面上下文 page.evaluate 读取聊天 iframe 的 DOM（yt-live-chat-text-message-renderer）。
 * 属于不同的采集路径，待按需实现。
 */
import type { PlatformAdapter } from './types.js'

export const youtube: PlatformAdapter = {
  id: 'youtube',
  name: 'YouTube',
  example: 'https://www.youtube.com/watch?v=视频ID',
  ready: false,
  match: (u) => /youtube\.com\/(watch|live)|youtu\.be/.test(u),
  extractRoomId: (u) => u.match(/[?&]v=([^&]+)/)?.[1] ?? u.match(/youtu\.be\/([^?#]+)/)?.[1] ?? null,
  wantsFrame: () => false, // 聊天走 HTTP 轮询，非 WS
  commentKeywords: /say something|chat|message/i,
  decodeFrame() {
    return [] // 见文件头：需另接「网络响应体捕获」或读聊天 DOM
  },
}
