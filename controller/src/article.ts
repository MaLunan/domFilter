/**
 * 文章 HTML 解析：从本地 .html 文件抽出「标题 / 封面 / 正文」，供文章分发用。
 * 走本机读文件（文件路径由本机原生选择框拿到），纯字符串处理、无额外依赖。
 */
import { readFileSync } from 'node:fs'

export interface ParsedArticle {
  title: string
  cover: string | null // 封面图 URL / 路径（og:image 或首个 <img>），没有则 null
  contentHtml: string // 正文 HTML（<article> 内层，去掉脚本/样式与首个 h1）
  text: string // 正文纯文本（预览/字数）
  charCount: number
}

const stripTags = (s: string) => s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
const decodeEntities = (s: string) =>
  s
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')

export function parseArticle(filePath: string): ParsedArticle {
  const html = readFileSync(filePath, 'utf8')

  // 标题：优先首个 <h1>，其次 <title>
  const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1]
  const titleTag = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]
  const title = decodeEntities(stripTags(h1 || titleTag || '')) || '未命名'

  // 封面：og:image 优先（content 在 property 前后都兼容），其次首个 <img>
  const cover =
    html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i)?.[1] ||
    html.match(/<img[^>]+src=["']([^"']+)["']/i)?.[1] ||
    null

  // 正文：优先 <article> 内层，其次 <body>；去脚本/样式，去掉首个 h1（已作标题）
  let content =
    html.match(/<article[^>]*>([\s\S]*?)<\/article>/i)?.[1] ||
    html.match(/<body[^>]*>([\s\S]*?)<\/body>/i)?.[1] ||
    html
  content = content
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<h1[^>]*>[\s\S]*?<\/h1>/i, '')
  const contentHtml = content.trim()
  const text = decodeEntities(stripTags(contentHtml))

  return { title, cover, contentHtml, text, charCount: text.length }
}
