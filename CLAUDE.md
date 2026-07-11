# domFilter — 项目规范

可编程控制、可实时观察的浏览器沙箱：Docker 容器内跑有头 Chromium，宿主机通过 CDP 操控与观测，
落地场景是多平台直播（抖音 / B站 / Twitch / YouTube …）的实时监听 + 自动客服 + 一键讲解商品。
以功能入口页组织，后续持续加新功能。

## 第一铁律：一切浏览器交互只走 CDP

**只要是「获取浏览器数据」或「操作浏览器」，一律通过 CDP（Chrome DevTools Protocol）。**
统一入口是 `controller/src/browser.ts` 的 `connect()` / `attachObservers()`，底层是 Playwright 的
`chromium.connectOverCDP(cdpUrl)`。这是本项目的核心与地基，新功能必须遵守：

- **获取数据**：DOM 变化、console、网络请求、导航、**WebSocket 帧**、页面结构（ARIA 快照），
  全部从 CDP 的事件流 / Playwright Page API 拿，走 `attachObservers()` 已有的通道，不要另起抓取方式。
- **操作页面**：导航 / 点击 / 输入 / 截图，一律用 Playwright `Page`（底层即 CDP）。
  不要引入非 CDP 的自动化手段（系统级鼠标键盘模拟、其它自动化框架、浏览器插件注入等）。
- **要平台接口数据**：在页面上下文里用 `page.evaluate()` 调该站点自己的接口，借用真实登录态与签名；
  **禁止**在宿主机侧直接 `fetch` 平台私有接口去伪造签名——签名/风控易变、易触发风控，也违背「走真浏览器」的初衷。
- **CDP 端点可切换、但通道唯一**：端点可指向 **容器 Chromium（`:9223`）** 或 **本机真 Chrome（`:9222`）**，
  按角色选择（监听用容器、发送用本机指纹更真）；无论指向谁，通道都只有 CDP 这一条。
- 二进制帧（如抖音 protobuf/gzip）在**宿主机侧**解码（见 `controller/src/douyin.ts`）——因为拦的是浏览器
  已解密的帧，签名/加密都不用碰。新平台先用 `npm run record` 录原始帧再写解码器。

## 架构分层

- **容器层**（`docker/`）：Xvfb 虚拟屏 → 有头 Chromium（CDP `:9222`）→ x11vnc → noVNC 网页画面（`:6080`）；
  `socat` 把 `9222` 转发到 `9223` 供容器外连接。profile 挂 volume 持久化登录态。
- **控制端**（`controller/`，Node/TS，ESM，`tsx` 直接跑）：连 CDP、挂观测器、解码、跑业务、提供网页控制台。

## 关键文件地图

- `controller/src/browser.ts` — **地基**：`connect()` 连 CDP、`attachObservers()` 挂五类观测、`ariaSnapshot()`。
- `controller/src/platforms/` — **多平台适配器**：`types.ts` 接口、`index.ts` 注册表(`pickAdapter`/`frameFromEvent`)、`douyin.ts`/`bilibili.ts` 可用、`twitch.ts`/`youtube.ts` 骨架。
- `controller/src/douyin.ts` — 抖音底层 protobuf 解码（PushFrame→gzip→Response），被 `platforms/douyin.ts` 包装。
- `controller/src/console-server.ts` — 网页控制台后端（HTTP `/api/*` + WS `/feed`），直播自动客服的整合入口。
- `controller/public/index.html` — **功能入口页**（数据驱动，见下）。
- `controller/public/douyin.html` — 直播自动客服控制台前端。
- `controller/src/publish.ts` + `controller/src/distributors.ts` — **一键分发**：草稿优先，走发送端浏览器登录态调各平台官方接口/上传控件；路由挂在 console-server 上。
- `controller/public/publish.html` — 一键分发台前端（勾平台 / 填标题简介 / 选本地视频）。
- `controller/src/server.ts` — 通用浏览器控制 HTTP API（goto/click/type/screenshot/snapshot + WS `/events`）。
- 其它脚本：`watch-douyin` 监听、`record-ws` 录帧、`probe-selector` 抠评论框、`auto-reply(-hybrid)` 自动回复。

## 多平台适配器

业务层（监听 / 自动回复 / 控制台）**不认任何平台细节**，只消费归一化的 `LiveMessage`
（`kind: chat|gift|enter|follow|online|ecom|other`）。平台差异全部收进 `platforms/<id>.ts` 的 `PlatformAdapter`。

- 选平台：`pickAdapter(url)` 按房间 URL 选；控制台切房间时自动重选，选不到默认抖音。
- 取帧：`frameFromEvent(e)` 把 `wsframe` 事件整理成 `RawFrame`（文本/二进制都收），再交 `adapter.decodeFrame()`。
- 已支持：抖音（protobuf+gzip）、B站（WS 分包 + brotli/zlib + JSON cmd）。
  骨架：Twitch（IRC-over-WS 文本）、
  YouTube（聊天走 HTTP 轮询、非 WS，需另接「网络响应体捕获」通道，`wantsFrame` 恒 false）。

**加一个新平台**：`platforms/` 新建 `<id>.ts` 实现 `PlatformAdapter`
（`match`/`extractRoomId`/`wantsFrame`/`decodeFrame`/`commentKeywords`），注册进 `platforms/index.ts`
的 `adapters` 数组即可——业务层零改动。摸新协议先 `npm run record -- "<直播间URL>"` 抓原始帧再写解码。

## 新增功能的规范

1. 浏览器侧一律复用 `browser.ts` 的 `connect()` / `attachObservers()`，不要重复造 CDP 连接或另辟数据通道。
2. 前端在**功能入口页**登记：编辑 `controller/public/index.html` 里的 `FEATURES` 数组加一张卡片
   （`status: 'live' | 'soon'`，配 `href` 与子链接），保持"加功能=加一个对象"。
3. 新功能页放 `controller/public/<name>.html`，顶栏加「← 入口」返回链接；后端 API 挂到相应服务。

## 配置与安全

- 真实配置 `controller/reply-rules.json` **不进 git**，首次从 `reply-rules.example.json` 生成。
- `:6080`(noVNC) 与 `:9223`(CDP) **无鉴权**，只绑本机/内网，严禁暴露公网。
- 自动发言是账号级操作：默认 `enabled=false` + `dryRun=true`，真发需二次确认；限频/冷却/随机延迟不要随意放宽。
- 破坏性操作（删容器/卷、reset、强推、杀业务进程等）执行前先停下、用中文列清影响并等确认。

## 约定

- 一律用**中文**交流与写注释；标识符/第三方字段名/技术术语保留原文。
- 日常启动：`cd controller && npm run dev`（`scripts/start-browser.sh` 确保容器在跑 + 起控制台，平台在网页里选）。
- 从零一键：根目录 `./run.sh "<直播间URL>"`（build 容器 + 装依赖 + 生成配置 + 起控制台）。
