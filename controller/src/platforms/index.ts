/** 平台适配器注册表：按 URL 选适配器，把 wsframe 事件整理成 RawFrame。 */
import type { BrowserEvent } from '../browser.js'
import type { PlatformAdapter, RawFrame } from './types.js'
import { douyin } from './douyin.js'
import { bilibili } from './bilibili.js'
import { twitch } from './twitch.js'
import { youtube } from './youtube.js'

export * from './types.js'
export { douyin, bilibili, twitch, youtube }

/** 已支持/在建的平台，靠前的先匹配 */
export const adapters: PlatformAdapter[] = [douyin, bilibili, twitch, youtube]

/** 按直播间 URL 选平台适配器，选不到返回 null */
export function pickAdapter(url: string): PlatformAdapter | null {
  if (!url) return null
  return adapters.find((a) => a.match(url)) ?? null
}

/** 把 browser.ts 的观察事件整理成 RawFrame（只保留收到的弹幕帧），非帧返回 null */
export function frameFromEvent(e: BrowserEvent): RawFrame | null {
  if (e.type !== 'wsframe' || (e as { dir?: string }).dir !== 'recv') return null
  const enc = (e as { encoding?: string }).encoding
  const url = String((e as { url?: unknown }).url ?? '')
  if (enc === 'binary') return { url, encoding: 'binary', base64: (e as { base64?: string }).base64 }
  if (enc === 'text') return { url, encoding: 'text', text: (e as { preview?: string }).preview }
  return null
}
