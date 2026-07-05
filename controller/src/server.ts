/**
 * HTTP + WebSocket 控制服务：
 *   POST /goto        {url}                    导航
 *   POST /click       {selector} 或 {x,y}      模拟点击
 *   POST /type        {selector, text}         输入文本
 *   GET  /screenshot                           当前页面截图 (png)
 *   GET  /snapshot                             ARIA 结构化快照 (text)
 *   WS   /events                               实时事件流（DOM 变化 / console / 网络 / 导航）
 */
import http from 'node:http'
import express from 'express'
import { WebSocketServer, WebSocket } from 'ws'
import { connect, ariaSnapshot, type BrowserEvent } from './browser.js'

const PORT = Number(process.env.PORT ?? 3000)

const clients = new Set<WebSocket>()
const broadcast = (e: BrowserEvent) => {
  const data = JSON.stringify(e)
  for (const ws of clients) if (ws.readyState === WebSocket.OPEN) ws.send(data)
}

const { page } = await connect(broadcast)

const app = express()
app.use(express.json())

app.post('/goto', async (req, res) => {
  const { url } = req.body as { url?: string }
  if (!url) return res.status(400).json({ error: '缺少 url' })
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  res.json({ ok: true, url: page.url(), title: await page.title() })
})

app.post('/click', async (req, res) => {
  const { selector, x, y } = req.body as { selector?: string; x?: number; y?: number }
  if (selector) await page.click(selector, { timeout: 5000 })
  else if (typeof x === 'number' && typeof y === 'number') await page.mouse.click(x, y)
  else return res.status(400).json({ error: '需要 selector 或 x/y 坐标' })
  res.json({ ok: true, url: page.url() })
})

app.post('/type', async (req, res) => {
  const { selector, text } = req.body as { selector?: string; text?: string }
  if (!selector || text === undefined) return res.status(400).json({ error: '需要 selector 和 text' })
  await page.fill(selector, text, { timeout: 5000 })
  res.json({ ok: true })
})

app.get('/screenshot', async (_req, res) => {
  res.type('png').send(await page.screenshot())
})

app.get('/snapshot', async (_req, res) => {
  res.type('text/plain').send(await ariaSnapshot(page))
})

// 统一错误处理（Playwright 超时等）
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status(500).json({ error: err.message })
})

const server = http.createServer(app)
const wss = new WebSocketServer({ server, path: '/events' })
wss.on('connection', (ws) => {
  clients.add(ws)
  ws.on('close', () => clients.delete(ws))
})

server.listen(PORT, () => {
  console.log(`控制服务已启动: http://localhost:${PORT}`)
  console.log(`事件流:        ws://localhost:${PORT}/events`)
  console.log(`实时画面:      http://localhost:6080/vnc.html?autoconnect=1&resize=scale`)
})
