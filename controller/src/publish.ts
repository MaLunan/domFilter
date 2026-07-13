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
import { basename } from 'node:path'
import type { Express } from 'express'
import { distributors, type Distributor } from './distributors.js'
import { parseArticle } from './article.js'
import { processVideo } from './video.js'

/**
 * 用本机 Chrome 打开 file:// 还原文档样式：
 *  1) 优先「复制全文」按钮——点它，它会强制浅色主题 + 浏览器把 computed 样式内联进剪贴板 HTML，最忠实；
 *  2) 无该按钮时兜底——自己把 computed 样式内联到每个元素（var()/继承已解析成具体值）。
 * 平台会剥 <style> 块但保留元素 inline 样式，故这样注入能保住排版。
 */
async function parseArticleStyled(ctx: BrowserContext, filePath: string) {
  try {
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'])
  } catch {
    /* 部分环境不支持授权，忽略 */
  }
  const page = await ctx.newPage()
  try {
    await page.goto(pathToFileURL(filePath).href, { waitUntil: 'networkidle', timeout: 20000 })

    // 标题 / 封面 / 纯文本
    const meta = await page.evaluate(() => {
      const root = document.querySelector('article') || document.body
      const h1 = root.querySelector('h1')
      const title = ((h1?.textContent || document.title || '') as string).trim() || '未命名'
      const og = document.querySelector('meta[property="og:image"]')?.getAttribute('content')
      const img = root.querySelector('img')?.getAttribute('src')
      const text = ((root.textContent || '') as string).replace(/\s+/g, ' ').trim()
      return { title, cover: og || img || null, text }
    })

    // ① 复制全文按钮 → 剪贴板 HTML
    let contentHtml = ''
    let styleSource = 'computed'
    const btn = page.locator('#copyBtn, .copy-fab').first()
    if (await btn.count().catch(() => 0)) {
      await page.bringToFront().catch(() => {})
      await btn.click({ timeout: 6000 }).catch(() => {})
      await page.waitForTimeout(600)
      contentHtml = await page.evaluate(async () => {
        try {
          const items = await navigator.clipboard.read()
          for (const it of items) {
            if (it.types.includes('text/html')) return await (await it.getType('text/html')).text()
          }
        } catch {
          /* 读剪贴板失败 */
        }
        return ''
      })
      if (contentHtml) styleSource = 'copy-button'
    }

    if (contentHtml) {
      // 去掉剪贴板前缀 <meta> 和首个 h1（已作标题）
      contentHtml = contentHtml.replace(/^\s*<meta[^>]*>/i, '').replace(/<h1[\s\S]*?<\/h1>/i, '').trim()
    } else {
      // ② 兜底：自己内联 computed 样式（无复制按钮的文件；颜色按当前主题）
      contentHtml = await page.evaluate(() => {
        document.querySelectorAll('.copy-fab, [class*="copy-fab"], script').forEach((e) => e.remove())
        const PROPS = ['color','background-color','font-family','font-size','font-weight','font-style','line-height','letter-spacing','text-align','text-decoration-line','text-indent','white-space','margin-top','margin-right','margin-bottom','margin-left','padding-top','padding-right','padding-bottom','padding-left','border-top','border-right','border-bottom','border-left','border-radius','list-style-type']
        const root = (document.querySelector('article') || document.body) as HTMLElement
        const all = [root, ...Array.from(root.querySelectorAll('*'))] as HTMLElement[]
        const styles = all.map((el) => {
          const cs = getComputedStyle(el)
          const parts: string[] = []
          for (const p of PROPS) {
            const v = cs.getPropertyValue(p)
            if (!v) continue
            if (p === 'background-color' && /rgba\(0, 0, 0, 0\)|transparent/.test(v)) continue
            if (p.startsWith('border') && p !== 'border-radius' && /^(0px|none)/.test(v)) continue
            parts.push(`${p}:${v}`)
          }
          return parts.join(';')
        })
        all.forEach((el, i) => {
          if (styles[i]) el.setAttribute('style', styles[i])
        })
        document.querySelectorAll('style').forEach((e) => e.remove())
        const h1 = root.querySelector('h1')
        if (h1) h1.remove()
        return root.innerHTML
      })
    }

    return { ...meta, contentHtml, charCount: meta.text.length, styleSource }
  } finally {
    await page.close().catch(() => {})
  }
}

/**
 * 遍历所有 frame + 多个候选选择器(按优先级)找文件框塞文件，最多等 ~15s。
 * - sels 按优先级尝试：先带 mp4/video/image 的框，避免点到封面/字幕/.txt 等错框。
 * - setInputFiles 加 8s 超时：命中不可用的框也不会默认等 30s 把整批发布堵死。
 */
async function uploadFileToFrames(page: Page, sels: string[], filePath: string): Promise<boolean> {
  for (let i = 0; i < 15; i++) {
    for (const sel of sels) {
      for (const f of page.frames()) {
        const inp = f.locator(sel).first()
        if (await inp.count().catch(() => 0)) {
          try {
            await inp.setInputFiles(filePath, { timeout: 8000 })
            return true
          } catch {
            /* 这个框不行，试下一个 */
          }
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

export type PublishMode = 'prefill' | 'draft'
export interface PublishInput {
  title: string
  desc: string
  filePath?: string
  mode?: PublishMode
}
export interface PublishResult {
  id: string
  name: string
  ok: boolean
  opened: boolean
  uploaded: boolean
  filled: boolean
  draft: boolean
  detail: string
}

// 仿人节奏：随机停顿，避免机械化匀速被检测
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const rand = (a: number, b: number) => a + Math.floor(Math.random() * (b - a))

const DRAFT_RE = /存草稿|暂存|保存草稿|存为草稿|保存至草稿|保存到草稿/
/** 点「存草稿」类按钮（在主/子 frame 里找视口内可见的），把当前编辑内容落成草稿。 */
async function saveDraft(page: Page, d: Distributor): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const f of page.frames()) {
      const loc = d.draftButton ? f.locator(d.draftButton) : f.getByText(DRAFT_RE)
      const n = await loc.count().catch(() => 0)
      for (let i = 0; i < n; i++) {
        const el = loc.nth(i)
        const box = await el.boundingBox().catch(() => null)
        if (box && box.x >= 0 && box.y >= 0 && box.width > 0) {
          try {
            await el.click({ timeout: 5000 })
            await page.waitForTimeout(1200)
            return true
          } catch {
            /* 试下一个 */
          }
        }
      }
    }
    await page.waitForTimeout(1000)
  }
  return false
}

/** 打开一个平台的创作页，尽力上传视频文件 + 预填标题/简介；可选存草稿。 */
async function publishOne(ctx: BrowserContext, d: Distributor, input: PublishInput): Promise<PublishResult> {
  const r: PublishResult = { id: d.id, name: d.name, ok: false, opened: false, uploaded: false, filled: false, draft: false, detail: '' }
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
    await sleep(rand(700, 1800)) // 打开后停顿（仿人：看一眼页面再操作）

    // 视频：喂进平台自己的上传控件（文件框可能在 iframe 里，如视频号）
    if (d.kind === 'video' && input.filePath) {
      const sels = d.fileInput
        ? [d.fileInput]
        : ['input[type=file][accept*="mp4"]', 'input[type=file][accept*="video"]', 'input[type=file]']
      r.uploaded = await uploadFileToFrames(page, sels, input.filePath)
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

    // 存草稿模式：填完点「存草稿」按钮
    if (input.mode === 'draft') r.draft = await saveDraft(page, d)

    const parts: string[] = []
    if (r.uploaded) parts.push('已传视频')
    if (r.filled) parts.push('已填标题/简介')
    if (r.draft) parts.push('已存草稿')
    r.ok = true
    r.detail = parts.length
      ? parts.join('、') + (r.draft ? '，可在平台草稿箱查看' : input.mode === 'draft' ? '，但没找到存草稿按钮，请手动存' : '，请确认后手动存草稿/发布')
      : d.kind === 'video'
        ? '已打开创作页（自动填充接入中），请手动选择视频'
        : '已打开编辑器（自动填充接入中），请手动粘贴内容'
    // 存草稿成功即关掉标签，避免批量堆积
    if (input.mode === 'draft' && r.draft) {
      await sleep(rand(1500, 2500)) // 等存草稿请求完成
      await page.close().catch(() => {})
    }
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
  mode?: PublishMode
}

/** 打开一个文章平台编辑器，尽力填标题 + 注入正文；不点发布（草稿优先）。 */
async function publishArticleOne(ctx: BrowserContext, d: Distributor, art: ArticleInput): Promise<PublishResult> {
  const r: PublishResult = { id: d.id, name: d.name, ok: false, opened: false, uploaded: false, filled: false, draft: false, detail: '' }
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
      if (art.imagePath) {
        const sels = d.fileInput
          ? [d.fileInput]
          : ['input[type=file][accept*="image"]', 'input[type=file][accept*="jpeg"]', 'input[type=file]']
        r.uploaded = await uploadFileToFrames(page, sels, art.imagePath)
      }
      if (d.fillArticle) {
        const f = await d.fillArticle(page, art)
        r.filled = f.title || f.content
      }
      if (art.mode === 'draft') r.draft = await saveDraft(page, d)
      r.ok = true
      const parts: string[] = []
      if (r.uploaded) parts.push('已传长图')
      if (r.filled) parts.push('已填标题/文案')
      if (r.draft) parts.push('已存草稿')
      r.detail = (parts.length ? parts.join('、') : '已打开图文发布页') + '（图文=长图+纯文本文案）' + (r.draft ? '，可在草稿箱查看' : '，请确认后手动发布')
      if (art.mode === 'draft' && r.draft) {
        await sleep(rand(1500, 2500))
        await page.close().catch(() => {})
      }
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
    // 等编辑器就绪再填：掘金 drafts/new 会重定向到 drafts/<id>，富文本也要初始化，
    // 太早填会填错位置（标题打进别处）
    await page.waitForTimeout(rand(2500, 4000))
    if (d.fillArticle) {
      const f = await d.fillArticle(page, art)
      r.filled = f.title || f.content
    }
    if (art.mode === 'draft') r.draft = await saveDraft(page, d)
    r.ok = true
    r.detail = r.draft
      ? '已填标题/正文并存草稿，可在平台草稿箱查看'
      : r.filled
        ? '已填标题/正文，请确认后手动存草稿/发布'
        : '已打开编辑器（自动填充接入中），请手动粘贴正文'
    if (art.mode === 'draft' && r.draft) {
      await sleep(rand(1500, 2500))
      await page.close().catch(() => {})
    }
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
    const args = [
      '-e', 'set fs to choose file with prompt "选择要分发的视频（可多选）" with multiple selections allowed',
      '-e', 'set t to ""',
      '-e', 'repeat with f in fs',
      '-e', 'set t to t & POSIX path of f & linefeed',
      '-e', 'end repeat',
      '-e', 'return t',
    ]
    execFile('osascript', args, (err, stdout) => {
      if (err) {
        const canceled = /User canceled|-128/.test(String(err.message))
        return res.json({ ok: false, canceled, reason: canceled ? '已取消' : `选择失败：${err.message}` })
      }
      const paths = stdout.split('\n').map((s) => s.trim()).filter(Boolean)
      res.json({ ok: true, paths, path: paths[0] || '' })
    })
  })

  // 一键分发：逐个平台打开创作页 + 尽力预填/上传。草稿优先，不自动发布。
  app.post('/api/publish', async (req, res) => {
    const { ids, videos, title = '', desc = '', filePath = '', cleanVideo = false, cleanStrong = false, mode = 'prefill' } = (req.body ?? {}) as {
      ids?: string[]
      videos?: Array<{ path: string; title?: string; desc?: string }> // 批量：多个视频，各自标题/简介
      title?: string
      desc?: string
      filePath?: string
      cleanVideo?: boolean
      cleanStrong?: boolean
      mode?: PublishMode
    }
    if (!ids || !ids.length) return res.status(400).json({ ok: false, reason: '未选择平台' })

    // 归一成视频列表（批量 videos，或单个 filePath）
    let vids =
      Array.isArray(videos) && videos.length
        ? videos.filter((v) => v && v.path).map((v) => ({ path: v.path, title: v.title || '', desc: v.desc || '' }))
        : [{ path: filePath, title, desc }]
    if (!vids.length) vids = [{ path: filePath, title, desc }]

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
      const batch: Array<{ file: string; clean?: string; results: PublishResult[] }> = []
      for (const v of vids) {
        if (batch.length) await sleep(rand(2500, 6000)) // 视频之间停顿（仿人）
        // 逐个视频：先去元数据处理，再分发到各平台
        let uploadPath = v.path
        let cleanNote = ''
        if (cleanVideo && v.path) {
          opts.log?.({ t: 'publish', stage: 'clean', detail: `去元数据处理 ${basename(v.path)}…` })
          const c = await processVideo(v.path, cleanStrong)
          uploadPath = c.path
          cleanNote = c.note
        }
        const input: PublishInput = { title: v.title, desc: v.desc, filePath: uploadPath, mode }
        const results: PublishResult[] = []
        for (const id of ids) {
          const d = distributors.find((x) => x.id === id)
          if (!d) continue
          if (results.length) await sleep(rand(1500, 3500)) // 平台之间停顿（仿人）
          const one = await publishOne(ctx, d, input)
          opts.log?.({ t: 'publish', stage: 'done', file: v.path ? basename(v.path) : '', ...one })
          results.push(one)
        }
        batch.push({ file: v.path ? basename(v.path) : '(无视频)', clean: cleanNote || undefined, results })
      }
      res.json({ ok: true, batch })
    } finally {
      await browser.close() // 只断开 CDP，浏览器与已打开的创作页标签保留给你操作
    }
  })

  // 文章：原生选 .html 文件
  app.post('/api/pick-html', (_req, res) => {
    if (process.platform !== 'darwin') {
      return res.json({ ok: false, reason: '当前系统暂不支持原生选择框，请直接粘贴路径' })
    }
    const args = [
      '-e', 'set fs to choose file with prompt "选择要分发的文章 HTML（可多选）" with multiple selections allowed',
      '-e', 'set t to ""',
      '-e', 'repeat with f in fs',
      '-e', 'set t to t & POSIX path of f & linefeed',
      '-e', 'end repeat',
      '-e', 'return t',
    ]
    execFile('osascript', args, (err, stdout) => {
      if (err) {
        const canceled = /User canceled|-128/.test(String(err.message))
        return res.json({ ok: false, canceled, reason: canceled ? '已取消' : `选择失败：${err.message}` })
      }
      const paths = stdout.split('\n').map((s) => s.trim()).filter(Boolean)
      res.json({ ok: true, paths, path: paths[0] || '' })
    })
  })

  // 文章：解析 HTML → 标题/封面/正文（预览用；contentHtml 前端保留、发布时回传）
  app.post('/api/article/parse', async (req, res) => {
    const { filePath } = (req.body ?? {}) as { filePath?: string }
    if (!filePath) return res.status(400).json({ ok: false, reason: '缺少文件路径' })
    // 优先用本机 Chrome 把 <style> 内联进元素（还原文档样式）；连不上则退回纯解析（无样式）
    let browser
    try {
      browser = await chromium.connectOverCDP(opts.getSendCdpUrl())
    } catch {
      try {
        return res.json({ ok: true, styled: false, ...parseArticle(filePath) })
      } catch (e) {
        return res.json({ ok: false, reason: `解析失败：${(e as Error).message}` })
      }
    }
    try {
      const ctx = browser.contexts()[0] ?? (await browser.newContext())
      res.json({ ok: true, styled: true, ...(await parseArticleStyled(ctx, filePath)) })
    } catch (e) {
      try {
        res.json({ ok: true, styled: false, ...parseArticle(filePath) })
      } catch {
        res.json({ ok: false, reason: `解析失败：${(e as Error).message}` })
      }
    } finally {
      await browser.close()
    }
  })

  // 文章分发：逐个平台打开编辑器 + 尽力填标题/正文。草稿优先，不自动发布。
  app.post('/api/publish-article', async (req, res) => {
    const { ids, files, titlePrefix = '', title = '', contentHtml = '', text = '', cover = null, filePath = '', mode = 'prefill' } = (req.body ?? {}) as {
      ids?: string[]
      files?: string[] // 批量：多个 HTML 路径（每个自己解析标题/正文）
      titlePrefix?: string // 批量：公共标题前缀
      title?: string
      contentHtml?: string
      text?: string
      cover?: string | null
      filePath?: string
      mode?: PublishMode
    }
    if (!ids || !ids.length) return res.status(400).json({ ok: false, reason: '未选择平台' })
    const articleIds = ids.filter((id) => distributors.find((d) => d.id === id && d.kind === 'article'))
    if (!articleIds.length) return res.status(400).json({ ok: false, reason: '未选择文章平台' })
    const cdp = opts.getSendCdpUrl()
    let browser
    try {
      browser = await chromium.connectOverCDP(cdp)
    } catch (e) {
      return res.json({ ok: false, reason: `连不上发送端浏览器(${cdp})：${(e as Error).message}。请先启动/登录本机 Chrome。` })
    }
    try {
      const ctx = browser.contexts()[0] ?? (await browser.newContext())
      const needImage = articleIds.some((id) => distributors.find((d) => d.id === id)?.articleMode === 'image')

      // 归一成待发布文章列表：批量=逐个解析并加前缀；单篇=用前端已解析好的
      const items: Array<{ file: string; art: ArticleInput }> = []
      if (Array.isArray(files) && files.length) {
        for (const f of files) {
          const a = await parseArticleStyled(ctx, f)
          const imagePath = needImage ? ((await renderLongImage(ctx, f)) ?? undefined) : undefined
          items.push({ file: basename(f), art: { title: (titlePrefix || '') + a.title, contentHtml: a.contentHtml, text: a.text, cover: a.cover, imagePath, mode } })
        }
      } else {
        const imagePath = needImage && filePath ? ((await renderLongImage(ctx, filePath)) ?? undefined) : undefined
        items.push({ file: filePath ? basename(filePath) : '(当前)', art: { title: (titlePrefix || '') + title, contentHtml, text, cover, imagePath, mode } })
      }

      const batch: Array<{ file: string; title: string; results: PublishResult[] }> = []
      for (const it of items) {
        if (batch.length) await sleep(rand(3000, 7000)) // 文章之间停顿（仿人）
        opts.log?.({ t: 'publish', stage: 'file', detail: it.file })
        const results: PublishResult[] = []
        for (const id of articleIds) {
          const d = distributors.find((x) => x.id === id && x.kind === 'article')!
          if (results.length) await sleep(rand(1500, 3500)) // 平台之间停顿（仿人）
          const one = await publishArticleOne(ctx, d, it.art)
          opts.log?.({ t: 'publish', stage: 'done', file: it.file, ...one })
          results.push(one)
        }
        batch.push({ file: it.file, title: it.art.title, results })
      }
      res.json({ ok: true, batch })
    } finally {
      await browser.close()
    }
  })
}
