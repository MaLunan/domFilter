# domFilter — 浏览器容器

一个可编程控制、可实时观察的浏览器沙箱：Docker 容器内跑有头 Chromium，
宿主机通过 CDP（Playwright）模拟点击 / 输入 / 导航，通过 noVNC 在网页里实时看到容器内画面，
并以事件流的形式实时拿到 DOM 变化、console 日志、网络请求。

## 架构

```
┌─ 宿主机 ────────────────────────────────────────────┐
│  controller（Node/TS）                               │
│   ├─ HTTP API：/goto /click /type /screenshot ...    │
│   └─ WS /events：DOM 变化、console、网络、导航事件流   │
└──────┬──────────────────────────┬───────────────────┘
       │ CDP (Playwright, :9223)   │ 浏览器打开 :6080
┌──────▼──────────────────────────▼───────────────────┐
│  Docker 容器                                         │
│  Xvfb(:99) ← Chromium(有头, CDP :9222)               │
│     └─ x11vnc(:5900) ← websockify/noVNC(:6080)       │
│  socat: 9223 → 127.0.0.1:9222（CDP 对外转发）         │
└──────────────────────────────────────────────────────┘
```

## 一键部署

```bash
cp .env.example .env          # 按需改分辨率/端口/默认直播间
./run.sh "https://live.douyin.com/<房间号>"
```

`run.sh` 会：构建并启动浏览器容器 → 安装控制端依赖 → 首次从 `reply-rules.example.json`
生成本地 `reply-rules.json`（含账号昵称等真实配置，已被 git 忽略）→ 启动网页控制台。

启动后打开：
- 控制台：`http://localhost:3100`
- 实时画面：`http://localhost:6080/vnc.html?autoconnect=1&resize=scale`

## 快速开始（手动分步）

```bash
# 1. 启动浏览器容器
docker compose up -d --build

# 2. 浏览器打开实时画面（可围观、可手动接管）
open "http://localhost:6080/vnc.html?autoconnect=1&resize=scale"

# 3. 安装控制端依赖
cd controller && npm install

# 4a. 跑演示脚本：导航 → ARIA 快照 → 点击 → 截图
npm run demo

# 4b. 或启动控制服务
npm run server
```

## API 示例

```bash
curl -X POST localhost:3000/goto  -H 'content-type: application/json' -d '{"url":"https://example.com"}'
curl -X POST localhost:3000/click -H 'content-type: application/json' -d '{"selector":"a"}'
curl -X POST localhost:3000/type  -H 'content-type: application/json' -d '{"selector":"#q","text":"hello"}'
curl localhost:3000/snapshot          # ARIA 结构化快照（适合喂给 LLM）
curl localhost:3000/screenshot -o s.png
# 事件流：websocat ws://localhost:3000/events
```

## 观察手段

| 手段 | 入口 | 用途 |
|---|---|---|
| 实时画面 | noVNC `:6080` | 人眼围观 / 手动接管 |
| 截图 | `GET /screenshot` | 给多模态模型"看" |
| ARIA 快照 | `GET /snapshot` | 给 LLM 的结构化文本视图 |
| DOM 变化 | WS `/events`（MutationObserver 注入，300ms 合批） | 感知页面改变 |
| console / 网络 / 导航 | WS `/events` | 判断加载状态、调试 |

## 安全注意

- `6080`（noVNC）和 `9223`（CDP）都**没有鉴权**，只应绑定在本机 / 内网，不要暴露公网。
- 容器内 Chromium 用 `--no-sandbox` 运行，隔离依赖 Docker 边界；多租户场景应改为每会话一个容器并加 seccomp/资源限制。

## 抖音直播监听 + 自动客服

```bash
cd controller && npm install

# 1. 实时看弹幕（监听走容器，纯读，零风险）
npm run watch:douyin -- "https://live.douyin.com/<房间号>"

# 2. 摸新平台协议时先录原始 WS 帧
npm run record -- "https://live.douyin.com/<房间号>" 60
```

### 混合模式自动客服（监听走容器，发言走本机真 Chrome）

发言用本机真 Chrome，指纹/IP/登录态全真，账号风险最低；监听仍在容器。

```bash
# 步骤1：用调试端口启动本机 Chrome（单独的 profile，避免动日常那个）
/Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome \
  --remote-debugging-port=9222 --user-data-dir="$HOME/chrome-debug-profile"
# 在这个 Chrome 里登录抖音、打开你自己的直播间

# 步骤2：对着本机 Chrome 抠出评论框选择器，填进 reply-rules.json 的 commentSelector
CDP_URL=http://127.0.0.1:9222 npm run probe:selector -- "https://live.douyin.com/<你的房间号>"

# 步骤3：先 dryRun（默认）跑一遍，确认命中和频率没问题（此步不需要本机 Chrome）
npm run autoreply:hybrid -- "https://live.douyin.com/<你的房间号>"

# 步骤4：reply-rules.json 里 dryRun 改 false，正式启用（发言会真的发出去）
npm run autoreply:hybrid -- "https://live.douyin.com/<你的房间号>"
```

话术、限频、冷却都在 `controller/reply-rules.json` 里配置。**自动发言是账号级操作，请克制频率、遵守平台规则。**

### 网页控制台

一个页面搞定：实时弹幕流、命中/发送高亮、商品上架提醒、总开关、空跑↔真发切换、
在线改话术和限频参数（改完即时生效并写回 reply-rules.json）。

```bash
npm run console -- "https://live.douyin.com/<房间号>"
# 打开 http://localhost:3100
```

- 左侧实时弹幕；命中规则的行会高亮，真发成功的行蓝色标注
- 右侧：总开关、发送模式（空跑/真发，切真发有二次确认）、房间切换、限频、话术规则编辑

**一键配置真发（推荐路径，全在网页里点）：**
1. 发送端选「容器(noVNC登录)」——省掉另起本机 Chrome
2. 打开 `http://localhost:6080/vnc.html`，在容器浏览器里登录抖音、打开你的直播间
3. 回控制台点「🔍 一键检测评论框」——自动抠出 commentSelector 并保存
4. 把发送模式切到「🔴 真发」（有二次确认）即可

也可把发送端切「本机 Chrome」，指纹/IP 更真（需先用调试端口起 Chrome，见上一节）。

## 后续可扩展

- 会话管理：用 dockerode 按需起/销毁容器，一个会话一个容器
- 画面流升级：VNC → WebRTC（参考 neko）降低延迟
- 参考项目：[Steel Browser](https://github.com/steel-dev/steel-browser)、browserless、neko
