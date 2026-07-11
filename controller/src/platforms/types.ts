/**
 * 平台适配器抽象 —— 支持多直播平台的核心。
 *
 * 业务层（监听 / 自动回复 / 控制台）只认归一化后的 LiveMessage，
 * 各平台的 WS 帧格式差异全部收进各自的 PlatformAdapter。
 *
 * 关键前提：我们拦的是浏览器**已解密**的 WS 帧（走 CDP，见 browser.ts），
 * 所以任何平台的签名/加密都不用碰，适配器只需解「那一层帧格式」。
 */

/** 归一化消息类型：不同平台的弹幕/礼物/进场…统一成这几类 */
export type MsgKind = 'chat' | 'gift' | 'enter' | 'follow' | 'online' | 'ecom' | 'other'

export interface LiveMessage {
  kind: MsgKind
  user?: string
  content?: string
  extra?: Record<string, unknown>
}

/** 从 browser.ts 的 wsframe 事件整理出的一帧原始数据 */
export interface RawFrame {
  url: string
  encoding: 'text' | 'binary'
  /** 文本帧内容（来自 wsframe.preview，注意可能被截断到前 2KB） */
  text?: string
  /** 二进制帧的 base64 */
  base64?: string
}

export interface PlatformAdapter {
  /** 稳定 id，如 'douyin' */
  id: string
  /** 展示名，如 '抖音' */
  name: string
  /** 按 URL 判断是否本平台 */
  match(url: string): boolean
  /** 从直播间 URL 提取房间号/频道标识（拿不到返回 null） */
  extractRoomId(url: string): string | null
  /** 该帧是否属于本平台弹幕流；不实现则默认尝试解所有收到的帧 */
  wantsFrame?(f: RawFrame): boolean
  /** 解一帧 → 归一化消息（可能多条）。实现内部请自行 try/catch，失败返回 [] */
  decodeFrame(f: RawFrame): LiveMessage[]
  /** 自动检测评论框时，placeholder/aria 命中这些关键词的输入框强优先 */
  commentKeywords: RegExp
  /** 直播间 URL 示例，用作前端平台下拉的占位提示 */
  example: string
  /** 解码是否已可用（骨架平台为 false，前端标注「接入中」） */
  ready: boolean
}
