/**
 * 一键分发通用驱动。把路由挂到控制台的 express app 上（与直播控制台同一个 :3100 服务）。
 *
 * 设计原则（与项目铁律一致）：
 *  - 用你自己的登录态：驱动的是发送端浏览器（建议本机 Chrome），复用其已登录各平台的 Cookie。
 *  - 调平台官方接口：文章存草稿在页面上下文（page.evaluate）调平台 Web 编辑器用的同一套 API；
 *    视频喂进平台自己的上传控件——都等价于你手动在网页上操作，签名/风控不用碰。
 *  - 数据不离开设备：控制端是本机程序，真正的请求都是浏览器→平台直发，不经第三方。
 *  - 草稿优先：默认只到「草稿/预填」，绝不自动点发布，留人工确认。
 */
import { chromium, type BrowserContext, type Page } from 'playwright-core'
import { execFile } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import type { Express } from 'express'
import { distributors, type Distributor } from './distributors.js'
import { parseArticle } from './article.js'

/** 遍历所有 frame 找文件输入框并塞文件（视频号/图文的上传框常在 iframe，最多等 ~12s） */
async function uploadFileToFrames(page: Page, sel: string, filePath: string): Promise<boolean> {
  for (let i = 0; i < 12; i++) {
    for (const f of page.frames()) {
      const inp = f.locator(sel).first()
      if (await inp.count().catch(() => 0)) {
        try {
          await inp.setInputFiles(filePath)
          return true
        } catch {
          /* 试下一个 frame */
        }
      }
    }
    await page.waitForTimeout(1000)
  }
  return false
}

/** 把本地 HTML 文件渲染成长图（750 宽整页截图），返回 PNG 临时路径；失败返回 null */
async function renderLongImage(ctx: BrowserContext, filePath: string): Promise<string | null> {
  let page: Page | undefined
  try {
    page = await ctx.newPage()
    await page.setViewportSize({ width: 750, height: 1200 }).catch(() => {})
    await page.goto(pathToFileURL(filePath).href, { waitUntil: 'networkidle', timeout: 20000 })
    await page.waitForTimeout(400)
    const buf = await page.screenshot({ fullPage: true, type: 'png' })
    const out = `/tmp/domfilter-longimg-${Date.now()}.png`
    writeFileSync(out, buf)
    return out
  } catch {
    return null
  } finally {
    await page?.close().catch(() => {})
  }
}

export interface PublishInput {
  title: string
  desc: string
  filePath?: string
}
export interface PublishResult {
  id: string
  name: string
  ok: boolean
  opened: boolean
  uploaded: boolean
  filled: boolean
  detail: string
}

/** 打开一个平台的创作页，尽力上传视频文件 + 预填标题/简介；不点发布。 */
async function publishOne(ctx: BrowserContext, d: Distributor, input: PublishInput): Promise<PublishResult> {
  const r: PublishResult = { id: d.id, name: d.name, ok: false, opened: false, uploaded: false, filled: false, detail: '' }
  let page: Page | undefined
  try {
    page = await ctx.newPage()
    await page.goto(d.uploadUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
    r.opened = true

    // 疑似未登录：URL 跳到登录/passport
    if (/login|passport|signin|account\.|reg\b/i.test(page.url())) {
      r.detail = `未登录，已打开登录页——请在该标签页登录 ${d.name} 后重试（登录态会存在浏览器里）`
      return r
    }

    // 视频：喂进平台自己的上传控件（文件框可能在 iframe 里，如视频号）
    if (d.kind === 'video' && input.filePath) {
      r.uploaded = await uploadFileToFrames(page, d.fileInput || 'input[type=file]', input.filePath)
    }

    // 填标题/简介：平台专属 fill 优先（处理富文本/跳转），否则用通用选择器
    if (d.fill) {
      const f = await d.fill(page, { title: input.title, desc: input.desc })
      r.filled = f.title || f.desc
    } else {
      if (d.titleInput && input.title) {
        await page.fill(d.titleInput, input.title).catch(() => {})
        r.filled = true
      }
      if (d.descInput && input.desc) await page.fill(d.descInput, input.desc).catch(() => {})
    }

    const parts: string[] = []
    if (r.uploaded) parts.push('已传视频')
    if (r.filled) parts.push('已填标题/简介')
    r.ok = true
    r.detail = parts.length
      ? parts.join('、') + '，请确认后手动存草稿/发布'
      : d.kind === 'video'
        ? '已打开创作页（自动填充接入中），请手动选择视频'
        : '已打开编辑器（自动存草稿接入中），请粘贴内容后手动存草稿'
    return r
  } catch (e) {
    r.detail = `失败：${(e as Error).message}`
    return r
  }
}

export interface ArticleInput {
  title: string
  contentHtml: string
  text: string
  cover: string | null
  imagePath?: string // 图文平台：文章渲染成的长图路径
}

/** 打开一个文章平台编辑器，尽力填标题 + 注入正文；不点发布（草稿优先）。 */
async function publishArticleOne(ctx: BrowserContext, d: Distributor, art: ArticleInput): Promise<PublishResult> {
  const r: PublishResult = { id: d.id, name: d.name, ok: false, opened: false, uploaded: false, filled: false, detail: '' }
  let page: Page | undefined
  try {
    if (d.articleMode === 'image') {
      // 图文平台：文章已渲染成长图，上传长图 + 填标题/纯文本文案（HTML 格式在这类平台会转纯文字）
      page = await ctx.newPage()
      await page.goto(d.uploadUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
      r.opened = true
      if (/login|passport|signin|\/sso\//i.test(page.url())) {
        r.detail = `未登录，已打开登录页——请在该标签页登录 ${d.name} 后重试`
        return r
      }
      await page.waitForTimeout(2000)
      if (d.imageTab) {
        await page.getByText(d.imageTab, { exact: true }).first().click({ timeout: 6000 }).catch(() => {})
        await page.waitForTimeout(1500)
      }
      if (art.imagePath) r.uploaded = await uploadFileToFrames(page, d.fileInput || 'input[type=file]', art.imagePath)
      if (d.fillArticle) {
        const f = await d.fillArticle(page, art)
        r.filled = f.title || f.content
      }
      r.ok = true
      const parts: string[] = []
      if (r.uploaded) parts.push('已传长图')
      if (r.filled) parts.push('已填标题/文案')
      r.detail = (parts.length ? parts.join('、') : '已打开图文发布页') + '（图文=长图+纯文本文案），请确认后手动发布'
      return r
    }
    page = await ctx.newPage()
    await page.goto(d.uploadUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
    r.opened = true
    if (/login|passport|signin|account\.|\/sso\//i.test(page.url())) {
      r.detail = `未登录，已打开登录页——请在该标签页登录 ${d.name} 后重试`
      return r
    }
    // 编辑器 URL 带 token：从落地首页 URL 算出真正的编辑器 URL 再打开
    if (d.editorUrlFromHome) {
      await page.waitForTimeout(1200)
      const editUrl = d.editorUrlFromHome(page.url())
      if (!editUrl) {
        r.detail = `拿不到 ${d.name} 的会话信息（可能未登录），请在浏览器里登录后重试`
        return r
      }
      await page.goto(editUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
      await page.waitForTimeout(1500)
    }
    if (d.fillArticle) {
      const f = await d.fillArticle(page, art)
      r.filled = f.title || f.content
    }
    r.ok = true
    r.detail = r.filled ? '已填标题/正文，请确认后手动存草稿/发布' : '已打开编辑器（自动填充接入中），请手动粘贴正文'
    return r
  } catch (e) {
    r.detail = `失败：${(e as Error).message}`
    return r
  }
}

export function mountPublish(app: Express, opts: { getSendCdpUrl: () => string; log?: (m: object) => void }) {
  // 平台列表（前端分组渲染）
  app.get('/api/distributors', (_req, res) =>
    res.json(distributors.map((d) => ({ id: d.id, name: d.name, kind: d.kind, ready: d.ready }))),
  )

  // 原生文件选择框（网页 input[type=file] 拿不到真实路径，由本机控制端弹系统对话框返回绝对路径）
  app.post('/api/pick-file', (_req, res) => {
    if (process.platform !== 'darwin') {
      return res.json({ ok: false, reason: '当前系统暂不支持原生选择框，请直接粘贴本地路径' })
    }
    execFile('osascript', ['-e', 'POSIX path of (choose file with prompt "选择要分发的视频")'], (err, stdout) => {
      if (err) {
        const canceled = /User canceled|-128/.test(String(err.message))
        return res.json({ ok: false, canceled, reason: canceled ? '已取消' : `选择失败：${err.message}` })
      }
      res.json({ ok: true, path: stdout.trim() })
    })
  })

  // 一键分发：逐个平台打开创作页 + 尽力预填/上传。草稿优先，不自动发布。
  app.post('/api/publish', async (req, res) => {
    const { ids, title = '', desc = '', filePath = '' } = (req.body ?? {}) as {
      ids?: string[]
      title?: string
      desc?: string
      filePath?: string
    }
    if (!ids || !ids.length) return res.status(400).json({ ok: false, reason: '未选择平台' })

    const cdp = opts.getSendCdpUrl()
    let browser
    try {
      browser = await chromium.connectOverCDP(cdp)
    } catch (e) {
      return res.json({
        ok: false,
        reason: `连不上发送端浏览器(${cdp})：${(e as Error).message}。请先在控制台里启动/登录本机 Chrome（分发建议用本机 Chrome，能读本地视频）。`,
      })
    }
    try {
      const ctx = browser.contexts()[0] ?? (await browser.newContext())
      const input: PublishInput = { title, desc, filePath }
      const results: PublishResult[] = []
      for (const id of ids) {
        const d = distributors.find((x) => x.id === id)
        if (!d) continue
        opts.log?.({ t: 'publish', id, name: d.name, stage: 'start' })
        const one = await publishOne(ctx, d, input)
        opts.log?.({ t: 'publish', stage: 'done', ...one })
        results.push(one)
      }
      res.json({ ok: true, results })
    } finally {
      await browser.close() // 只断开 CDP，浏览器与已打开的创作页标签保留给你操作
    }
  })

  // 文章：原生选 .html 文件
  app.post('/api/pick-html', (_req, res) => {
    if (process.platform !== 'darwin') {
      return res.json({ ok: false, reason: '当前系统暂不支持原生选择框，请直接粘贴路径' })
    }
    execFile('osascript', ['-e', 'POSIX path of (choose file with prompt "选择要分发的文章 HTML 文件")'], (err, stdout) => {
      if (err) {
        const canceled = /User canceled|-128/.test(String(err.message))
        return res.json({ ok: false, canceled, reason: canceled ? '已取消' : `选择失败：${err.message}` })
      }
      res.json({ ok: true, path: stdout.trim() })
    })
  })

  // 文章：解析 HTML → 标题/封面/正文（预览用；contentHtml 前端保留、发布时回传）
  app.post('/api/article/parse', (req, res) => {
    const { filePath } = (req.body ?? {}) as { filePath?: string }
    if (!filePath) return res.status(400).json({ ok: false, reason: '缺少文件路径' })
    try {
      res.json({ ok: true, ...parseArticle(filePath) })
    } catch (e) {
      res.json({ ok: false, reason: `解析失败：${(e as Error).message}` })
    }
  })

  // 文章分发：逐个平台打开编辑器 + 尽力填标题/正文。草稿优先，不自动发布。
  app.post('/api/publish-article', async (req, res) => {
    const { ids, title = '', contentHtml = '', text = '', cover = null, filePath = '' } = (req.body ?? {}) as {
      ids?: string[]
      title?: string
      contentHtml?: string
      text?: string
      cover?: string | null
      filePath?: string
    }
    if (!ids || !ids.length) return res.status(400).json({ ok: false, reason: '未选择平台' })
    const cdp = opts.getSendCdpUrl()
    let browser
    try {
      browser = await chromium.connectOverCDP(cdp)
    } catch (e) {
      return res.json({ ok: false, reason: `连不上发送端浏览器(${cdp})：${(e as Error).message}。请先启动/登录本机 Chrome。` })
    }
    try {
      const ctx = browser.contexts()[0] ?? (await browser.newContext())
      // 选了图文平台就把文章渲染成长图（一次，多个图文平台共用）
      const needImage = ids.some((id) => distributors.find((d) => d.id === id && d.kind === 'article')?.articleMode === 'image')
      let imagePath: string | undefined
      if (needImage && filePath) {
        imagePath = (await renderLongImage(ctx, filePath)) ?? undefined
        opts.log?.({ t: 'publish', stage: 'longimage', detail: imagePath ? '长图已生成' : '长图生成失败' })
      }
      const art: ArticleInput = { title, contentHtml, text, cover, imagePath }
      const results: PublishResult[] = []
      for (const id of ids) {
        const d = distributors.find((x) => x.id === id && x.kind === 'article')
        if (!d) continue
        opts.log?.({ t: 'publish', id, name: d.name, stage: 'start' })
        const one = await publishArticleOne(ctx, d, art)
        opts.log?.({ t: 'publish', stage: 'done', ...one })
        results.push(one)
      }
      res.json({ ok: true, results })
    } finally {
      await browser.close()
    }
  })
}
