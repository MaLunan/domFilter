/**
 * 一键分发的平台注册表（配置驱动）。
 *
 * 每个平台 = 一个创作中心「上传/编辑页」URL + 选择器配置。通用驱动（publish.ts）
 * 用发送端浏览器（走 CDP，建议本机 Chrome：能读本地视频、指纹真）打开该页、尽力上传/预填。
 *
 * 现实：各平台发布都要**登录**（登录态存浏览器 profile）且**发布不可逆**，所以：
 *  - 默认只「打开 + 上传视频文件 + 预填」，不自动点发布，留人确认。
 *  - `ready=false` 的平台暂只打开页面 + 通用文件上传；登录后补齐 titleInput/descInput/fileInput
 *    并置 `ready=true`，即接入「自动填标题/简介」。全自动发布再逐个加发布按钮选择器。
 */
import type { Page, Frame, Locator } from 'playwright-core'

// 仿人填写：逐字随机人手速度打字（40–130ms/字，中文 OK）
const rand = (a: number, b: number) => a + Math.floor(Math.random() * (b - a))
async function humanType(page: Page, text: string) {
  for (const ch of text) await page.keyboard.type(ch, { delay: rand(40, 130) })
}
/** 点开输入框 → 清空 → 逐字打（仿人填标题等普通输入框） */
async function humanFill(page: Page, box: Locator, text: string) {
  await box.click({ timeout: 10000 })
  await page.keyboard.press('ControlOrMeta+A').catch(() => {})
  await page.keyboard.press('Delete').catch(() => {})
  await humanType(page, text)
}

export type PublishKind = 'video' | 'article'

export interface Distributor {
  id: string
  name: string
  kind: PublishKind
  /** 创作中心上传/编辑页（需已登录） */
  uploadUrl: string
  /** 是否已接入自动填充（false=仅打开页面 + 通用文件上传，其余手动） */
  ready: boolean
  /** 视频文件 input 选择器；留空回退到通用 input[type=file] */
  fileInput?: string
  titleInput?: string
  descInput?: string
  /** 平台专属填充：处理 contenteditable 富文本、上传后跳转等；返回标题/简介各自是否填成功 */
  fill?: (page: Page, input: { title: string; desc: string }) => Promise<{ title: boolean; desc: boolean }>
  /** 文章类专属：填标题 + 注入正文 HTML；返回标题/正文是否成功 */
  fillArticle?: (
    page: Page,
    art: { title: string; contentHtml: string; text: string; cover: string | null },
  ) => Promise<{ title: boolean; content: boolean }>
  /** 文章类：编辑器 URL 带会话 token 时——先打开 uploadUrl(首页)拿到落地 URL，再由此算出真正的编辑器 URL */
  editorUrlFromHome?: (landedUrl: string) => string | null
  /** 文章正文承载方式：'html' 注入富文本（默认）；'image' 把文章渲染成长图上传（图文平台） */
  articleMode?: 'html' | 'image'
  /** image 模式：进发布页后先点这个文字的 tab 切到「图文」（如小红书"上传图文"） */
  imageTab?: string
  /** 「存草稿」按钮选择器/文案；留空则用通用文案匹配（存草稿/暂存/保存草稿…） */
  draftButton?: string
}

/**
 * 公众号：标题 + 正文都是 ProseMirror。真实键盘 Ctrl+A/Delete 清空（走 ProseMirror 键位），
 * 标题打字；正文派发带 text/html 的 paste 事件，让 ProseMirror 自己把 HTML 解析进模型（保留格式）。
 */
async function fillArticleWeixinMp(
  page: Page,
  art: { title: string; contentHtml: string; text: string; cover: string | null },
) {
  const res = { title: false, content: false }
  try {
    await page.waitForSelector('.ProseMirror', { timeout: 15000 })
  } catch {
    return res
  }
  const editors = page.locator('.ProseMirror')
  if ((await editors.count()) < 2) return res
  // 找哪个是标题（带"标题"placeholder），另一个是正文
  const titleIdx = await page.evaluate(() => {
    const els = Array.from(document.querySelectorAll('.ProseMirror'))
    for (let i = 0; i < els.length; i++) {
      const p =
        els[i].getAttribute('data-placeholder') || els[i].getAttribute('placeholder') || els[i].getAttribute('aria-label') || ''
      if (/标题/.test(p)) return i
    }
    return 0
  })
  const bodyIdx = titleIdx === 0 ? 1 : 0
  if (art.title) {
    try {
      await editors.nth(titleIdx).click()
      await page.keyboard.press('ControlOrMeta+A').catch(() => {})
      await page.keyboard.press('Delete').catch(() => {})
      await humanType(page, art.title)
      res.title = true
    } catch {}
  }
  if (art.contentHtml) {
    try {
      await editors.nth(bodyIdx).click()
      await page.keyboard.press('ControlOrMeta+A').catch(() => {})
      await page.keyboard.press('Delete').catch(() => {})
      await page.evaluate(
        (data) => {
          const bodyEl = Array.from(document.querySelectorAll('.ProseMirror'))[data.idx] as HTMLElement
          if (!bodyEl) return
          bodyEl.focus()
          const dt = new DataTransfer()
          dt.setData('text/html', data.html)
          dt.setData('text/plain', data.text || '')
          let ev: any = null
          try {
            ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
          } catch (e) {
            ev = null
          }
          if (!ev || !ev.clipboardData) {
            ev = new Event('paste', { bubbles: true, cancelable: true })
            Object.defineProperty(ev, 'clipboardData', { value: dt })
          }
          bodyEl.dispatchEvent(ev)
        },
        { idx: bodyIdx, html: art.contentHtml, text: art.text },
      )
      res.content = true
    } catch {}
  }
  return res
}

/** 抖音：上传视频/图文后自动跳到发布页，标题是普通 input、简介是 contenteditable 富文本
 *  （标题 placeholder 视频是"填写作品标题"、图文是"添加作品标题"，用"作品标题"子串兼容两者） */
async function fillDouyin(page: Page, { title, desc }: { title: string; desc: string }) {
  const titleSel = 'input[placeholder*="作品标题"]'
  const descSel = '[contenteditable="true"].editor-kit-container'
  const res = { title: false, desc: false }
  try {
    await page.waitForSelector(titleSel, { timeout: 25000 }) // 等上传跳转到发布页
  } catch {
    return res // 没到发布页（多半是没上传视频）
  }
  if (title) {
    try {
      await humanFill(page, page.locator(titleSel).first(), title)
      res.title = true
    } catch {}
  }
  if (desc) {
    try {
      const box = page.locator(descSel).first()
      await box.click()
      await page.keyboard.press('ControlOrMeta+A').catch(() => {})
      await page.keyboard.press('Delete').catch(() => {})
      await humanType(page, desc) // 富文本逐字打，page.fill 填不进
      res.desc = true
    } catch {}
  }
  return res
}

/**
 * 通用：表单在某个 iframe 里的平台（视频号/B站等），遍历 frame 找到含标题框的那个，
 * 填标题(普通 input) + 简介(contenteditable，逐字打)。传视频后表单才出现，故轮询等待。
 */
async function fillInFrame(
  page: Page,
  opts: { titleSel: string; descSel: string; titleMax?: number },
  { title, desc }: { title: string; desc: string },
) {
  const res = { title: false, desc: false }
  let frame: Frame | undefined
  for (let i = 0; i < 20 && !frame; i++) {
    for (const f of page.frames()) {
      if (await f.locator(opts.titleSel).count().catch(() => 0)) {
        frame = f
        break
      }
    }
    if (!frame) await page.waitForTimeout(1000)
  }
  if (!frame) return res
  if (title) {
    try {
      await humanFill(page, frame.locator(opts.titleSel).first(), opts.titleMax ? title.slice(0, opts.titleMax) : title)
      res.title = true
    } catch {}
  }
  if (desc) {
    try {
      const box = frame.locator(opts.descSel).first()
      await box.click()
      await page.keyboard.press('ControlOrMeta+A').catch(() => {})
      await page.keyboard.press('Delete').catch(() => {})
      await humanType(page, desc)
      res.desc = true
    } catch {}
  }
  return res
}

/** 视频号：iframe 内，短标题(限16字) + 描述(input-editor) */
const fillWeixinChannels = (page: Page, input: { title: string; desc: string }) =>
  fillInFrame(page, { titleSel: 'input[placeholder*="短标题"]', descSel: 'div.input-editor', titleMax: 16 }, input)

/** B站：iframe 内，标题(限80字) + 简介(ql-editor Quill 富文本) */
const fillBilibili = (page: Page, input: { title: string; desc: string }) =>
  fillInFrame(page, { titleSel: 'input[placeholder="请输入稿件标题"]', descSel: 'div.ql-editor', titleMax: 80 }, input)

/** 小红书：标题(限20字) + 正文(tiptap ProseMirror 富文本) */
const fillXiaohongshu = (page: Page, input: { title: string; desc: string }) =>
  fillInFrame(page, { titleSel: 'input[placeholder*="填写标题"]', descSel: 'div.tiptap.ProseMirror', titleMax: 20 }, input)

/** 快手：无独立标题，只有一个「作品描述」contenteditable(placeholder 含"作品描述")，标题+简介合并填入 */
async function fillKuaishou(page: Page, { title, desc }: { title: string; desc: string }) {
  const descSel = '[contenteditable="true"][placeholder*="作品描述"]'
  const res = { title: false, desc: false }
  const text = [title, desc].map((s) => (s || '').trim()).filter(Boolean).join('\n')
  if (!text) return res
  let frame: Frame | undefined
  for (let i = 0; i < 20 && !frame; i++) {
    for (const f of page.frames()) {
      if (await f.locator(descSel).count().catch(() => 0)) {
        frame = f
        break
      }
    }
    if (!frame) await page.waitForTimeout(1000)
  }
  if (!frame) return res
  try {
    const box = frame.locator(descSel).first()
    await box.click()
    await page.keyboard.press('ControlOrMeta+A').catch(() => {})
    await page.keyboard.press('Delete').catch(() => {})
    await humanType(page, text)
    res.title = !!title.trim()
    res.desc = !!desc.trim()
  } catch {}
  return res
}

/** 掘金：标题是普通 input；正文是 ByteMD(CodeMirror)，粘贴 HTML 会被 ByteMD 自动转成 Markdown */
async function fillArticleJuejin(
  page: Page,
  art: { title: string; contentHtml: string; text: string; cover: string | null },
) {
  const res = { title: false, content: false }
  if (art.title) {
    try {
      await humanFill(page, page.locator('input.title-input').first(), art.title)
      res.title = true
    } catch {}
  }
  if (art.contentHtml) {
    try {
      await page.locator('.CodeMirror').first().click({ timeout: 10000 })
      await page.keyboard.press('ControlOrMeta+A').catch(() => {})
      await page.keyboard.press('Delete').catch(() => {})
      await page.evaluate(
        (data) => {
          const target = (document.querySelector('.CodeMirror textarea') || document.activeElement) as HTMLElement
          if (!target) return
          target.focus()
          const dt = new DataTransfer()
          dt.setData('text/html', data.html)
          dt.setData('text/plain', data.text || '')
          let ev: any = null
          try {
            ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
          } catch (e) {
            ev = null
          }
          if (!ev || !ev.clipboardData) {
            ev = new Event('paste', { bubbles: true, cancelable: true })
            Object.defineProperty(ev, 'clipboardData', { value: dt })
          }
          target.dispatchEvent(ev)
        },
        { html: art.contentHtml, text: art.text },
      )
      res.content = true
    } catch {}
  }
  return res
}

/** CSDN 富文本(CKEditor)：标题是 textarea；正文是 iframe 里的 .cke_editable，直接注入 HTML（原样保留格式） */
async function fillArticleCsdn(
  page: Page,
  art: { title: string; contentHtml: string; text: string; cover: string | null },
) {
  const res = { title: false, content: false }
  if (art.title) {
    try {
      await humanFill(page, page.locator('textarea[placeholder*="文章标题"]').first(), art.title)
      res.title = true
    } catch {}
  }
  if (art.contentHtml) {
    // 正文在 CKEditor 的 iframe 里，找到含 .cke_editable 的 frame
    let frame: Frame | undefined
    for (let i = 0; i < 15 && !frame; i++) {
      for (const f of page.frames()) {
        if (await f.locator('.cke_editable').count().catch(() => 0)) {
          frame = f
          break
        }
      }
      if (!frame) await page.waitForTimeout(1000)
    }
    if (frame) {
      try {
        await frame.locator('.cke_editable').first().click()
        await page.keyboard.press('ControlOrMeta+A').catch(() => {})
        await page.keyboard.press('Delete').catch(() => {})
        await frame.evaluate(
          (data) => {
            const el = document.querySelector('.cke_editable') as HTMLElement
            if (!el) return
            el.focus()
            const dt = new DataTransfer()
            dt.setData('text/html', data.html)
            dt.setData('text/plain', data.text || '')
            let ev: any = null
            try {
              ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
            } catch (e) {
              ev = null
            }
            if (!ev || !ev.clipboardData) {
              ev = new Event('paste', { bubbles: true, cancelable: true })
              Object.defineProperty(ev, 'clipboardData', { value: dt })
            }
            el.dispatchEvent(ev)
          },
          { html: art.contentHtml, text: art.text },
        )
        res.content = true
      } catch {}
    }
  }
  return res
}

/** 抖音图文：长图上传后跳发表页，标题/描述与视频版同表单（复用 fillDouyin），描述用文章纯文本 */
const fillArticleDouyinImage = async (
  page: Page,
  art: { title: string; contentHtml: string; text: string; cover: string | null },
) => {
  const f = await fillDouyin(page, { title: art.title, desc: (art.text || '').slice(0, 1000) })
  return { title: f.title, content: f.desc }
}

/** 小红书图文：与视频版同表单（复用 fillXiaohongshu），正文用文章纯文本 */
const fillArticleXiaohongshuImage = async (
  page: Page,
  art: { title: string; contentHtml: string; text: string; cover: string | null },
) => {
  const f = await fillXiaohongshu(page, { title: art.title, desc: (art.text || '').slice(0, 1000) })
  return { title: f.title, content: f.desc }
}

export const distributors: Distributor[] = [
  // —— 视频 ——
  { id: 'bilibili', name: 'B站', kind: 'video', uploadUrl: 'https://member.bilibili.com/platform/upload/video/frame', ready: true, fill: fillBilibili },
  { id: 'douyin', name: '抖音', kind: 'video', uploadUrl: 'https://creator.douyin.com/creator-micro/content/upload', ready: true, fill: fillDouyin },
  { id: 'kuaishou', name: '快手', kind: 'video', uploadUrl: 'https://cp.kuaishou.com/article/publish/video', ready: true, fill: fillKuaishou },
  { id: 'weixinchannels', name: '视频号', kind: 'video', uploadUrl: 'https://channels.weixin.qq.com/platform/post/create', ready: true, fill: fillWeixinChannels },
  { id: 'xiaohongshu', name: '小红书', kind: 'video', uploadUrl: 'https://creator.xiaohongshu.com/publish/publish?target=video', ready: true, fill: fillXiaohongshu },
  // —— 文章 ——
  {
    id: 'weixinmp',
    name: '公众号',
    kind: 'article',
    uploadUrl: 'https://mp.weixin.qq.com/',
    ready: true,
    fillArticle: fillArticleWeixinMp,
    // 首页 URL 带 token，据此拼出「写新图文」编辑器 URL，自动打开
    editorUrlFromHome: (u) => {
      const token = u.match(/token=(\d+)/)?.[1]
      return token
        ? `https://mp.weixin.qq.com/cgi-bin/appmsg?t=media/appmsg_edit_v2&action=edit&isNew=1&type=77&createType=0&token=${token}&lang=zh_CN`
        : null
    },
  },
  { id: 'csdn', name: 'CSDN', kind: 'article', uploadUrl: 'https://mp.csdn.net/mp_blog/creation/editor', ready: true, fillArticle: fillArticleCsdn },
  { id: 'juejin', name: '稀土掘金', kind: 'article', uploadUrl: 'https://juejin.cn/editor/drafts/new', ready: true, fillArticle: fillArticleJuejin },
  // —— 文章渲染成长图 → 发图文 ——
  { id: 'douyin-image', name: '抖音图文', kind: 'article', articleMode: 'image', uploadUrl: 'https://creator.douyin.com/creator-micro/content/upload?default-tab=3', ready: true, fillArticle: fillArticleDouyinImage },
  { id: 'xiaohongshu-image', name: '小红书图文', kind: 'article', articleMode: 'image', imageTab: '上传图文', uploadUrl: 'https://creator.xiaohongshu.com/publish/publish', ready: true, fillArticle: fillArticleXiaohongshuImage },
]
