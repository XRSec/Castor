# Castor — Gemini Web MCP Bridge

Castor 通过 **Chrome MV3 扩展** 与 **本地 Node Daemon**，将已登录的 Gemini Web（`https://gemini.google.com/`）桥接为标准 **MCP Server（`castor-gemini-mcp`）**，让 Claude Code、Cursor、Claude Desktop、Codex CLI 等 Agent 客户端可以直接调用 Gemini Web 并回收无损 Markdown 结果。

---

## 双层 MCP 架构链路

请注意区分系统中的**两层 MCP**：Castor **对外暴露给本地 Agent 的 MCP Server**，以及 **Gemini Web 页面内部挂载的第三方 MCP 工具**。

```text
+-------------------------------------------------------------------+
| [Layer A] Castor 对外暴露的 MCP Server (castor-gemini-mcp)          |
|   Claude Code / Cursor / Claude Desktop / Codex CLI / HTTP Client |
+-----------------+-------------------------------+-----------------+
                  | stdio                         | HTTP/SSE (:18961)
                  v                               | /mcp, /sse, /health
         (Proxy 客户端或 Leader)                   |
                  | ws://127.0.0.1:18960          |
                  v                               v
+-------------------------------------------------------------------+
| @castor/server (Leader Daemon, ws://127.0.0.1:18960)              |
|  - 暴露 MCP Tools: castor_chat / castor_inspect / castor_find_chats |
|  - 策略引擎: policy.json (mtime 热重载) -> allow / ask / deny      |
|  - 持久化: .castor-chats.json / .castor-queues.json / .castor-snapshots.json|
+---------------------------------+---------------------------------+
                                  | WebSocket (127.0.0.1:18960)
                                  v
+-------------------------------------------------------------------+
| Chrome MV3 扩展 (packages/extension/dist)                          |
|  - Unified Tab Orchestrator: 人工+MCP 全量接管、5 标签页 LRU+5m GC  |
|  - 持久化消息队列: 后端权威队列 + 输入框上方停靠 UI + 自动顺序发送  |
|  - 双源跨端会话感知: batchexecute 只读拦截 + 侧边栏分区哨兵 + 防抖  |
|  - 后台无焦点注入、状态机、自动"继续"(最多5轮)、复制拦截提取 MD     |
+---------------------------------+---------------------------------+
                                  | DOM / Clipboard / Debugger Click
                                  v
+-------------------------------------------------------------------+
| [Layer B] Gemini Web 页面内部挂载的第三方 MCP 工具                  |
|  https://gemini.google.com/                                       |
|  - Gemini 调用第三方 MCP 工具时弹出审批卡                           |
|  - Castor 依据 policy.json 自动放行只读工具，或挂起交由人工点击审批    |
+-------------------------------------------------------------------+
```

---

## 快速开始（3 步跑通）

环境要求：Node.js `>= 20.0.0`、pnpm `>= 9.0.0`（或 npm）、Chrome / Chromium 浏览器。

### 第 1 步：安装依赖并构建

```bash
git clone https://github.com/xrsec/Castor.git
cd Castor
pnpm install
pnpm build        # 或 npm run build
```

### 第 2 步：加载扩展并登录 Gemini

1. 打开 Chrome 地址栏 `chrome://extensions/`，开启右上角 **开发者模式（Developer mode）**。
2. 点击 **加载已解压的扩展程序（Load unpacked）**，选择构建产物目录：
   `/path/to/Castor/packages/extension/dist`
3. 打开并登录 `https://gemini.google.com/`（扩展会自动连接本地 `ws://127.0.0.1:18960`）。

> 提示：修改扩展源码或 `packages/extension/src/dom/selectors.ts` 后，需重新运行 `pnpm build`，在 `chrome://extensions/` 点击扩展卡片的 **刷新（Reload）**（或通过 `pnpm castor:cli reload-ext` 远程重载，锁屏状态下也可用），并刷新 Gemini 标签页。

### 第 3 步：启动服务并验证连接闭环

启动常驻 HTTP/SSE 后端：

```bash
pnpm start:http
# 或 npm run start:http
```

另开终端检查扩展连接状态与当前 Gemini 标签页：

```bash
pnpm castor:cli status
# 或 npm run castor:cli -- status
```

确认输出中包含 `extensionConnected: true` 且列出已打开的 Gemini 标签页后，即可完成一次端到端测试：

```bash
pnpm castor:cli chat "Hello Gemini" --timeout 90
```

---

## 命令速查表

根目录 `package.json` 封装了日常启动、开发调试与诊断脚本（均同时支持 `pnpm <script>` 与 `npm run <script>`）：

| `pnpm` 命令 | `npm run` 命令 | 实际行为 | 监听端口 | 适用场景 |
|---|---|---|---|---|
| `pnpm build` | `npm run build` | 全量构建各子包，生成 `dist`（含 `packages/extension/dist`） | 无 | 首次安装、拉取更新或改动源码后编译 |
| `pnpm start:http` | `npm run start:http` | 运行编译产物 `packages/server/dist/index.js --http` | `127.0.0.1:18960` (WS)<br>`127.0.0.1:18961` (HTTP/SSE) | **日常使用推荐**：稳定常驻 HTTP/SSE MCP 后端 |
| `pnpm dev:http` | `npm run dev:http` | 以 `tsx watch` 运行 `src/index.ts --http` | `127.0.0.1:18960` (WS)<br>`127.0.0.1:18961` (HTTP/SSE) | **仅限开发服务端**：源码热重载调试 |
| `pnpm start` | `npm run start` | 以 stdio 模式启动编译后的 MCP 后端（Leader 或 Proxy） | `127.0.0.1:18960` (WS)<br>无 `18961` HTTP 端口 | stdio 客户端按需拉起或本地标准流调试 |
| `pnpm castor:cli <cmd>` | `npm run castor:cli -- <cmd>` | 运行诊断 CLI（连接 `18960`；`eval-policy` 等支持离线） | 无常驻监听 | 状态检查、发消息、查历史、`dump-dom`、`eval-policy` |
| `pnpm typecheck` | `npm run typecheck` | 全仓库 TypeScript 静态类型检查 | 无 | 代码修改后的类型校验 |
| `pnpm test` | `npm run test` | 运行 `@castor/server` 与 `@castor/extension` 单元测试 | 无 | 验证策略引擎、扩展背景/内容脚本与核心逻辑无回归 |

> **`start:http` 与 `dev:http` 的关键区别**：
> - `pnpm start:http` 直接运行已编译产物，进程稳定常驻，日常推荐长期开启。
> - `pnpm dev:http` 基于 `tsx watch` 监听文件变化，**每次改动代码都会自动重启进程并断开当前活跃的 MCP/SSE 会话与 Chrome 扩展 WS 连接**，仅用于开发 `@castor/server`；调试完成后建议切回 `pnpm build && pnpm start:http`。

---

## 模式选型与数据存储

### 1. 常驻 HTTP/SSE 模式 vs 按需 stdio 模式

- **常驻 HTTP/SSE 模式（日常推荐）**：先执行 `pnpm start:http`，在客户端配置 `http://127.0.0.1:18961/mcp`（或旧版 SSE `http://127.0.0.1:18961/sse`）。适合 Claude Code、Cursor 等多客户端同时接入，扩展连接常驻不断开，可用 `curl -s http://127.0.0.1:18961/health` 随时探活。
- **按需 stdio 模式**：在客户端直接配置命令 `node /path/to/Castor/packages/server/dist/index.js`。无需提前在终端常驻后台进程，由客户端随启随关，适合单客户端轻量使用或仅支持 stdio 的客户端（如 Claude Desktop）。

### 2. Leader / Proxy（`18960`）多路复用与自愈重连

- 无论通过 `pnpm start:http`、`pnpm start` 还是客户端 stdio 拉起，**首个进程**会作为 **Leader Daemon** 绑定 `ws://127.0.0.1:18960`（`LocalDaemonBridge`），独占持有来自 Chrome 扩展的 WebSocket 连接。
- 后续启动的其他 MCP 客户端或 `castor:cli` 遇到 `18960` 端口已占用（`EADDRINUSE`）时，会自动降级为 **Proxy 模式**（`WsProxyBridge`）连入 `127.0.0.1:18960`。`WsProxyBridge` 内置指数退避+抖动重连，且 `ResilientCastorBridge` 支持在原 Leader 退出后自动重选接管，避免多客户端链路雪崩断开。

### 3. 唯一 `.castor-chats.json`、`.castor-queues.json` 与 `.castor-snapshots.json` 落盘锚定

`@castor/server` 默认通过模块自身路径（`import.meta.url`）将 `policy.json` 解析到仓库根目录 `<repo_root>/policy.json`（与调用进程的工作目录 `cwd` 无关），并将会话索引 `.castor-chats.json`、消息队列 `.castor-queues.json` 与终态快照 `.castor-snapshots.json`（最多 50 条、单条 200KB 截断，支持服务重启恢复与 `cache_invalidated` 失效同步）锚定在 `policy.json` 同级目录（除非显式传入 `--history` / `CASTOR_HISTORY_PATH`、`--queue-path` / `CASTOR_QUEUE_PATH` 或 `--snapshot-path` / `CASTOR_SNAPSHOT_PATH`）。

因此，**在不同项目目录通过 stdio、HTTP/SSE 或 `castor:cli` 启动，读写的始终是同一份 `<repo_root>/.castor-chats.json`、`.castor-queues.json` 与 `.castor-snapshots.json`**，不会分裂产生两份数据。

---

## MCP 快速接入与核心用法

### 快速配置示例

**Streamable HTTP（先运行 `pnpm start:http`）**：

```json
{
  "mcpServers": {
    "castor": {
      "url": "http://127.0.0.1:18961/mcp"
    }
  }
}
```

> 仅支持旧版 SSE 的客户端请将 URL 设为 `http://127.0.0.1:18961/sse`；健康检查端点为 `http://127.0.0.1:18961/health`。

**stdio 模式（按需拉起）**：

```json
{
  "mcpServers": {
    "castor": {
      "command": "node",
      "args": ["/path/to/Castor/packages/server/dist/index.js"]
    }
  }
}
```

> **完整多客户端配置与详细指南**：Claude Code / Cursor / Claude Desktop / Codex CLI（TOML）完整模板、CLI 参数与环境变量全表、状态机详细映射、自动 `"继续"` 与休息弹窗机制、以及 Agent Skill（`skills/castor-gemini-mcp/SKILL.md`）安装方法，请统一参阅 **[docs/MCP_GUIDE.md](docs/MCP_GUIDE.md)**。

### 暴露的 MCP Tools 与调用准则

| Tool 名称 | 用途 | 关键参数 |
|---|---|---|
| `castor_chat` | 发送 Prompt（新建或续接会话），支持原生附件、代码切片去重、模型切换与异步派发 | `prompt`, `chat_id?`, `attachments?`, `inline_files?`, `model?`, `account_index?`, `wait_timeout_sec?`（默认 `90`，思考/Pro/深度研究模型自适应 `180`）, `wait_for_completion?`（默认 `true`）, `ephemeral?`（默认 `false`） |
| `castor_inspect` | 查询、缓存读取或阻塞等待指定会话进入终态，返回状态与 Markdown | `chat_id`, `wait_until_idle_sec?`（默认 `0`）, `force_refresh?`（默认 `false`） |
| `castor_find_chats` | 在已打开标签页、本地缓存与云端历史中检索会话并获取 `chat_id` 与状态提示 | `query?`, `account_index?`, `limit?`（默认 `20`）, `sync_cloud?`（默认 `true`） |

核心参数与返回状态说明：
- **冷启动快速异步派发 & 阅后即焚（`castor_chat`）**：设 `wait_for_completion: false` 时可在扩展接受 Prompt 后立即返回 `status: "dispatched"`；设 `ephemeral: true`（默认 `false`）会在提取完 Markdown 后自动关闭后台标签页，适合一次性查询。
- **原生附件、代码切片去重与模型感知切换（`castor_chat`）**：
  - `attachments?: string[]`：最多 5 个本地文件（单文件 10MB、总计 20MB），经 `realpath` 校验并拦截 `.env`/`.ssh`/`.aws`/`.kube`/密钥/可执行文件（可选 `--attachment-root` / `CASTOR_ATTACHMENT_ROOTS` 限定根目录），通过 `fileInput` / `DataTransfer` 原生注入。
  - `inline_files?: Array<{ path, start_line?, end_line?, label? }>`：最多 10 个文件（单片 128KB、总计 256KB），支持 1-based 闭区间行切片与按 `chat_id` 的 SHA-256 去重（未变更切片自动省略为轻量存根，支持 `pending -> real chatId` 迁移）。
  - `model?: string`：通过 `bard-mode-switcher` 检测并切换模型（如 `Fast`/`Flash`、`Thinking`、`Pro`），返回 `active_model`、`model_switched`、`attached_files`、`inline_files`；当 `Thinking` / `Pro` / `Deep Research` 模型未显式指定 `wait_timeout_sec` 时自适应默认 `180s`。
- **离线缓存秒回 & 强制刷新（`castor_inspect`）**：标签页已关闭时，默认 `force_refresh: false` 直接秒回本地缓存（含 `.castor-snapshots.json` 重启恢复）；若需读取用户刚在移动端/网页端更新的轮次，传入 `force_refresh: true` 重新加载或重开标签页拉取最新云端内容。
- **状态提示（`castor_find_chats`）**：`sync_cloud` 默认 `true`（合并云端侧边栏检索），每条会话附带状态提示（`TurnState` 实时态 / `closed_cached` 本地缓存 / `cloud_only` 仅云端）。

`castor_chat` / `castor_inspect` 返回的 `status` 包含 5 种状态：
- `completed`：本轮结束（含最多 5 轮的自动 `"继续"`），优先取 `markdown`（剪贴板提取缺失时经零依赖 `domToMarkdown` 无损回退 `dom_markdown`），仍缺失时回退 `preview_text`。
- `dispatched`：已异步派发（`wait_for_completion: false`），后续仅在需要回收结果时再调用 `castor_inspect`。
- `timeout`：仍在生成或执行工具；**严禁重发 `castor_chat`**，请改用 `castor_inspect(chat_id, wait_until_idle_sec=45)` 接力等待。
- `needs_human_approval`：命中 `ask` / `deny` 规则等待人工操作；**严禁重发 `castor_chat`**，引导用户在 `url` 页面点击确认后调用 `castor_inspect` 回收结果。
- `error`：读取 `error` 并先用 `pnpm castor:cli status` 核实页面或扩展连接状态。

### 统一标签页编排、消息队列与双源跨设备感知

- **Unified Tab Orchestrator（统一标签页编排器）**：
  - **全量接管与持久化**：同时接管人工打开与 MCP 调度的 Gemini 标签页，状态持久化至 `chrome.storage.session`，抵御 MV3 Service Worker 休眠。
  - **零丢包切换（Busy Demote / Idle Promote）**：运行中的标签页忙碌时降级保留而不打断生成，空闲标签页按需提升复用；配合全局单 `chatId` 胜者选举（Survivor-Election）去重，确保 1-Chat-1-Tab 隔离。
  - **后台池容量、队列保护与自动恢复**：后台标签池默认 5 个标签页 LRU 上限（支持忙碌期弹性超载），由 5 分钟 TTL 定时 GC（`chrome.alarms`）回收长期空闲页，并自动豁免存在待发消息队列的标签页免遭回收或自动重载；轮次进行中若标签页意外关闭，支持每轮一次自动重生（Auto-Respawn）。
- **Gemini Web 持久化消息队列与智能贴底自动滚动（Message Queue & Smart Auto-Scroll）**：
  - **后端权威落盘 + 附件 Blob 分离 + 离线热缓存**：队列元数据由 `@castor/server` 持久化至 `.castor-queues.json`，队列图片/文件附件以二进制 Blob 落盘至同级 `.castor-queue-blobs/`（支持 `--queue-blob-dir` / `CASTOR_QUEUE_BLOB_DIR` 覆盖，自动清理孤儿文件；扩展离线时以 4MB 上限热缓存并在 WS 重连后自动无损上传），支持 F5 刷新与标签页切换秒恢复。
  - **自然停靠交互、队列滚动与草稿/附件防混发保护**：生成忙碌期间在 Gemini 输入框上方自动停靠 Shadow DOM 队列条（自适应浅/深色主题），支持纯文本或带图片/附件（最多 5 个、单文件 10MB、总计 20MB）消息通过 `Enter` 或 `+ 加入队列` 一键入队、编辑、上移/下移、回填至输入框（通过 `daemon.queue.getAttachments` 无损恢复附件）、暂停/继续与清空；新增队列项时列表自动滚底，浏览历史条目时保留当前 `scrollTop`；当前回复结束后静默自动派发下一条并保留输入框未发送草稿，若检测到输入框存在未发送草稿附件则自动回滚并暂停队列防混发（且**自动 `"继续"` 严格优先于队列发送**），跨设备自动重载也会在存在草稿附件时安全跳过。
  - **Gemini 聊天窗口智能贴底滚动（`autoScroll.ts`）**：派发/流式期间通过 3 级滚动容器回退自动贴底（含 `5.5s` 初始水合窗口）；用户向上滚动超过 `120px` 立即解锁让位，回到底部 `<=48px` 内或点击回底 FAB 时自动重武装。
- **流端点兼容、后台无焦点注入与自动 `"继续"` 加固**：
  - **流式端点兼容与无损提取**：`streamEndpoint.ts` 同时兼容传统 `StreamGenerate` 与新版 `processSession` / `:processSession` 端点（MAIN 世界只读旁路）；正文提取优先剪贴板拦截，失败时经零依赖 `domToMarkdown.ts`（`dom_markdown`）无损转换后回退 `preview_text`。
  - 后台/非激活标签页采用 `ClipboardEvent` paste + `InputEvent` 与 `MutationObserver` 发送按钮就绪监听，规避浏览器后台定时器节流与停止按钮竞态；正文提取自动排除 `<model-thoughts>` 思考容器并完整保留多段回复尾段。
  - 自动 `"继续"` 扫描回复末尾 5 行有效文本（支持裸动词、引号短扩展与英文变体），覆盖刷新对账恢复后的自动续接与瞬态派发重试。
- **双源跨设备 / 未打开会话变化感知（SessionChangeWatcher）**：
  - **网络 + DOM 双源捕获**：在 MAIN 世界只读监听 `batchexecute` 侧边栏响应（提取 `updatedAtMs` / 分区元数据，无硬编码 `rpcid`，2MB 解析上限），结合 1200ms 防抖侧边栏 `MutationObserver` 与多标签页轮询哨兵（默认抓取前 30 条并识别置顶 `Pinned` / 最近 `Recent` 分区）。
  - **自动后台打开与陈旧页安全重载**：基于 `chrome.storage.session` 持久化分区基线（冷启动仅建基线不误开），同时识别置顶区与最近区的排名跃升、时间戳递增与活跃生成；已打开空闲且无草稿/无草稿附件/无队列的陈旧页安全自动重载，未打开的远端变化会话自动在后台打开，并内置四重防抖护栏（人工关闭 5 分钟抑制、Castor 主动关闭 2 分钟防反弹、单会话 60 秒冷却、单周期最多自动打开 2 个）。
- **后台导航节流与风控熔断器（Navigation Throttle & RiskGuard）**：
  - **串行导航节流队列**：MCP 与后台同步标签页导航按单并发串行排队，相邻导航间隔 `2.5–4.5s` 随机抖动冷却（同键去重合并）；用户人工前台点击与已打开页切签直接旁路放行。
  - **地域跳转 / 429 风控熔断与自愈**：侦测到 `HTTP 429`、登录/同意页跳转、人机验证（`/sorry`）、Gemini 地区不可用页或政策/帮助页跳转时自动触发熔断（`5m–15m` 指数退避，状态持久化至 `chrome.storage.session`，页面输入框上方同步显示轻量倒计时横幅），冷却期满进入 `half_open` 并在收到健康 `200` / 正常导航响应后自动复位自愈；`pnpm castor:cli status` 返回中的 `riskGuard` 字段实时暴露当前状态、原因与剩余冷却时间。
- **HTTP `/mcp` 404 会话自愈**：使用 Streamable HTTP（`http://127.0.0.1:18961/mcp`）时，若因服务端重启导致 `mcp-session-id` 失效并返回 HTTP `404`，支持客户端自动重新握手建连。

### `policy.json` 自动审批与常用诊断命令

仓库根目录 [`policy.json`](policy.json) 控制对 Gemini 内部第三方 MCP 工具审批卡的决策，支持按文件 `mtime` **热重载**（首条命中优先）。当前默认配置为全放行（`defaultDecision: "allow"` + `allow-all-mcp` 规则），自动点击「允许」；若后续需要对特定高危工具加人工确认或拦截，只需在 `rules` 顶部追加 `"ask"` / `"deny"` 规则即可：
- `allow`：自动点击审批卡片「允许」按钮并记录至 `auto_approved_tools`。
- `ask`：挂起为 `NEEDS_HUMAN_APPROVAL` 交由人工在浏览器页面确认。
- `deny`：不自动点击，同样挂起拦截交由人工处理。

常用 `castor:cli` 诊断命令：

```bash
pnpm castor:cli status                                    # 检查 Daemon、扩展、标签页与 riskGuard 熔断状态
pnpm castor:cli find "MCP" --limit 10                     # 搜索 Gemini 会话
pnpm castor:cli inspect <chatId> --wait 10                # 检查或等待会话完成
pnpm castor:cli history --limit 20                        # 查看本地 .castor-chats.json 历史
pnpm castor:cli eval-policy github search_repositories     # 离线测试 policy.json 规则命中
pnpm castor:cli dump-dom                                  # 导出页面 DOM 探针状态（校准 selectors.ts）
pnpm castor:cli reload-ext [--delay <ms>]                 # 远程重载 Chrome MV3 扩展（锁屏时亦可用）
```

> 若 Gemini 页面改版导致无法定位输入框、回复正文或审批按钮，可运行 `pnpm castor:cli dump-dom` 检查失效探针，在 `packages/extension/src/dom/selectors.ts` 头部补充新选择器并执行 `pnpm build`、重载扩展即可。

---

## 目录结构

```text
Castor/
├── packages/
│   ├── server/                   # @castor/server：MCP Server (stdio + HTTP/SSE)、Leader/Proxy WS Bridge、Policy 引擎与 CLI
│   ├── extension/                # @castor/extension：Chrome MV3 扩展源码（构建产物输出至 packages/extension/dist）
│   └── shared/                   # @castor/shared：跨进程协议类型、WS 常量与公共工具
├── policy.json                   # Gemini 内部第三方 MCP 工具的自动审批策略（支持 mtime 热重载）
├── skills/
│   └── castor-gemini-mcp/        # 配套 Agent Skill（SKILL.md）
└── docs/
    └── MCP_GUIDE.md              # 多客户端完整配置模板、环境变量全表、FSM/SOP 与 Skill 安装指南
```

---

## 安全边界与运行前提

1. **默认仅监听本地回环 `127.0.0.1`**：WS Bridge（`18960`）与 HTTP/SSE 服务（`18961`）默认只绑定 `127.0.0.1`，不向局域网或公网开放；除非用户显式覆盖 `--host` / `CASTOR_WS_HOST`。
2. **不读取、不落盘 Google 凭据**：Castor 直接复用本地浏览器中已登录的 `https://gemini.google.com/` 会话状态，不采集、不保存也不转发 Google 账号密码、Cookie 或登录 Token。
3. **`chrome.debugger` 仅作可信点击兜底**：仅当 `policy.json` 判定为 `allow` 且常规 DOM 合成指针事件未消除审批弹窗时，`packages/extension/src/background/debuggerClick.ts`（`performTrustedClick`）才会短暂 attach Debugger 派发一次左键点击，并在 `finally` 中立即 `detach`。
4. **剪贴板拦截仅用于无损 Markdown 提取**：扩展仅在主动触发回复复制按钮提取结果时短暂拦截剪贴板写入，以回收无损 Markdown（失败时安全回退 `preview_text`），不会在后台监听或收集用户的其他剪贴板内容。
5. **可选策略护栏（`policy.json`）**：默认自动点击「允许」放行 MCP 工具审批卡；如需限制特定高危工具，可在 `policy.json` 的 `rules` 顶部追加 `ask` 或 `deny` 规则（按 `mtime` 热重载生效）。

---

## License

[MIT](LICENSE) © 2026 [xrsec](https://github.com/xrsec)
