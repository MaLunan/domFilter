import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core'

const CDP_URL = process.env.CDP_URL ?? 'http://127.0.0.1:9223'

/** 从容器内浏览器上报的观察事件 */
export interface BrowserEvent {
  type: 'console' | 'mutation' | 'navigation' | 'request' | 'response' | 'pageerror' | 'ws' | 'wsframe'
  [key: string]: unknown
}

export interface Session {
  browser: Browser
  context: BrowserContext
  page: Page
}

/**
 * 通过 CDP 连接一个浏览器，复用它已打开的第一个页面，可选挂上观察器。
 * cdpUrl 不传则用容器（env CDP_URL / 9223）；传本机 Chrome 的 9222 即接管本机浏览器。
 */
export async function connect(onEvent?: (e: BrowserEvent) => void, cdpUrl?: string): Promise<Session> {
  const browser = await chromium.connectOverCDP(cdpUrl ?? CDP_URL)
  const context = browser.contexts()[0] ?? (await browser.newContext())
  const page = context.pages()[0] ?? (await context.newPage())
  if (onEvent) await attachObservers(page, onEvent)
  return { browser, context, page }
}

/** 给页面挂上 console / 网络 / 导航 / DOM 变化观察器 */
export async function attachObservers(page: Page, emit: (e: BrowserEvent) => void): Promise<void> {
  page.on('console', (msg) => emit({ type: 'console', level: msg.type(), text: msg.text() }))
  page.on('pageerror', (err) => emit({ type: 'pageerror', message: err.message }))
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) emit({ type: 'navigation', url: frame.url() })
  })
  page.on('request', (req) => {
    // 只上报文档和接口请求，静态资源太吵
    if (['document', 'xhr', 'fetch'].includes(req.resourceType())) {
      emit({ type: 'request', method: req.method(), url: req.url() })
    }
  })
  page.on('response', (res) => {
    const rt = res.request().resourceType()
    if (['document', 'xhr', 'fetch'].includes(rt)) {
      emit({ type: 'response', status: res.status(), url: res.url() })
    }
  })

  // WebSocket 帧捕获：直播弹幕/商品数据基本都走 WS，这是最全的数据源。
  // 只上报帧的元信息 + payload 预览，完整解码在宿主机侧按平台协议处理。
  page.on('websocket', (ws) => {
    emit({ type: 'ws', event: 'open', url: ws.url() })
    ws.on('framereceived', (data) => emit(describeFrame('recv', ws.url(), data.payload)))
    ws.on('framesent', (data) => emit(describeFrame('sent', ws.url(), data.payload)))
    ws.on('close', () => emit({ type: 'ws', event: 'close', url: ws.url() }))
  })

  // DOM 变化：注入 MutationObserver，300ms 合并一批回调到宿主机
  try {
    await page.exposeFunction('__domChanged', (payload: unknown) => {
      emit({ type: 'mutation', ...(payload as object) })
    })
  } catch {
    // 重复连接同一页面时已注册过，忽略
  }
  await page.addInitScript(domWatcherScript)
  // addInitScript 只对之后的导航生效，当前已打开的页面手动注入一次
  await page.evaluate(domWatcherScript).catch(() => {})
}

/**
 * 把一帧 WS 数据整理成事件。payload 可能是文本(JSON)或二进制(protobuf/压缩)。
 * 文本直接给出；二进制给出 base64，交由宿主机按平台协议(如抖音 protobuf)解码。
 */
function describeFrame(dir: 'recv' | 'sent', url: string, payload: string | Buffer): BrowserEvent {
  const isText = typeof payload === 'string'
  const buf = isText ? Buffer.from(payload as string) : (payload as Buffer)
  return {
    type: 'wsframe',
    dir,
    url,
    encoding: isText ? 'text' : 'binary',
    size: buf.length,
    // 文本给前 2KB 预览；二进制给 base64（弹幕帧一般不大）
    preview: isText ? (payload as string).slice(0, 2048) : undefined,
    base64: isText ? undefined : buf.toString('base64'),
  }
}

/** 获取给 LLM 用的页面结构化视图（ARIA 快照，比 HTML 干净得多） */
export async function ariaSnapshot(page: Page): Promise<string> {
  return page.locator('body').ariaSnapshot()
}

const domWatcherScript = `(() => {
  if (window.__domWatcherInstalled) return
  window.__domWatcherInstalled = true

  const describe = (node) => {
    if (!(node instanceof Element)) return node.nodeName
    const id = node.id ? '#' + node.id : ''
    const cls = node.classList.length ? '.' + [...node.classList].slice(0, 2).join('.') : ''
    return node.tagName.toLowerCase() + id + cls
  }

  const start = () => {
    let pending = []
    let timer = null
    const flush = () => {
      timer = null
      const batch = pending.splice(0, pending.length)
      if (!batch.length) return
      const sample = batch.slice(0, 20).map((m) => ({
        kind: m.type,
        target: describe(m.target),
        added: m.addedNodes.length,
        removed: m.removedNodes.length,
        attribute: m.attributeName || undefined,
      }))
      window.__domChanged && window.__domChanged({ total: batch.length, sample })
    }
    const observer = new MutationObserver((mutations) => {
      pending.push(...mutations)
      if (!timer) timer = setTimeout(flush, 300)
    })
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    })
  }

  if (document.documentElement) start()
  else document.addEventListener('DOMContentLoaded', start)
})()`
