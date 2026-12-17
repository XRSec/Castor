# Castor MCP 专属配置与使用指南

本文档面向需要在 **Claude Code、Cursor、Claude Desktop、Codex CLI** 或任意 **HTTP Streamable / SSE** 客户端中接入 Castor（MCP Server 名称：`castor-gemini-mcp`）的开发者与 Agent 使用者，涵盖架构原理、多客户端配置模板、参数与环境变量，以及 **MCP 工具调用 SOP 与专属行为说明**。

> 下文示例中的 `/path/to/Castor` 请替换为你本机克隆 Castor 仓库的绝对路径，并确保已提前完成 `pnpm install && pnpm build` 与 Chrome 扩展加载（构建产物目录 `packages/extension/dist`，详见 [README.md](../README.md)）。

---

## 1. 架构与端口复用机制（Leader / Proxy）

Castor 由三部分协作构成：

1. **Chrome MV3 扩展（`packages/extension`）**：运行在 `https://gemini.google.com/` 页面，负责后台无焦点 Prompt 注入、DOM/网络流状态机、输入框停靠消息队列 UI、工具审批卡拦截、Markdown 剪贴板提取、双源侧边栏跨设备感知、智能 `"继续"` 与休息提醒弹窗自动关闭。
2. **本地 Daemon（`packages/server`）**：监听本地 WebSocket（默认 `ws://127.0.0.1:18960`），维护扩展连接、会话历史缓存（`.castor-chats.json`）、持久化消息队列（`.castor-queues.json`）、终态快照持久化（`.castor-snapshots.json`）与 `policy.json` 审批策略引擎。
3. **MCP Server 传输层（`castor-gemini-mcp`）**：对外提供 **stdio（默认）** 与 **HTTP / SSE（`--http`）** 两种接入方式。

### Leader / Proxy 多客户端复用与自愈重连

当多个 MCP 客户端或终端同时启动 `@castor/server` 时：
- **首个实例（Leader Daemon）**：成功绑定 `ws://127.0.0.1:18960`，直接通过 `LocalDaemonBridge` 与 Chrome 扩展通信。
- **后续实例（WS Proxy Client）**：捕获 `EADDRINUSE` 后自动降级为 `WsProxyBridge`（`role: "proxy"`），连入 Leader 的 `18960` 端口并复用同一个 Chrome 扩展连接，无需手动切换模式。
- **指数退避与 Leader 自愈重选**：`WsProxyBridge` 内置指数退避+抖动重连；`ResilientCastorBridge` 在原 Leader 进程退出时会自动重新竞选接管 `18960` 端口，保障长驻多客户端不中断。

> **重要端口提示**：Chrome 扩展在 `packages/extension/src/background/wsClient.ts` 中硬编码连接 `DEFAULT_WS_URL`（`ws://127.0.0.1:18960`）。因此如无修改共享常量并重新构建扩展，请保持 Daemon WS 端口为默认的 `18960`。HTTP/SSE 端口默认使用 `18961`（可通过 `--http-port` 或 `CASTOR_HTTP_PORT` 调整）。

---

## 2. MCP 客户端配置模板

`@castor/server` 入口文件为 `/path/to/Castor/packages/server/dist/index.js`（亦可通过包内 bin `castor-mcp` 启动）。在仓库根目录也可直接使用封装脚本：
- `pnpm start` / `npm run start`：以 **stdio** 模式启动（`node packages/server/dist/index.js`）。
- `pnpm start:http` / `npm run start:http`：以 **常驻 HTTP/SSE** 模式启动（`node packages/server/dist/index.js --http`，日常推荐）。
- `pnpm dev:http` / `npm run dev:http`：以 **开发热重载** 模式启动（`tsx watch`，修改源码会自动重启并断开当前连接）。

> MCP 客户端配置文件（如 `.mcp.json`、`claude_desktop_config.json`、`config.toml`）中由客户端直接拉起进程时，请保留绝对路径 `node /path/to/Castor/packages/server/dist/index.js`。

### 2.1 Claude Code

#### 方式 A：使用 `claude mcp add` CLI（推荐）

stdio 模式（由 Claude Code 按需拉起进程）：

```bash
claude mcp add --transport stdio castor \
  --env CASTOR_POLICY_PATH=/path/to/Castor/policy.json \
  -- node /path/to/Castor/packages/server/dist/index.js
```

若已常驻运行 HTTP/SSE Daemon（见 [2.5 节](#25-http-streamable-与旧版-sse-客户端)），可直接添加 Streamable HTTP：

```bash
claude mcp add --transport http castor http://127.0.0.1:18961/mcp
```

#### 方式 B：项目根目录 `.mcp.json`

```json
{
  "mcpServers": {
    "castor": {
      "command": "node",
      "args": [
        "/path/to/Castor/packages/server/dist/index.js"
      ],
      "env": {
        "CASTOR_POLICY_PATH": "/path/to/Castor/policy.json"
      }
    }
  }
}
```

### 2.2 Cursor

在全局 `~/.cursor/mcp.json` 或项目 `.cursor/mcp.json` 中添加：

stdio 模式：

```json
{
  "mcpServers": {
    "castor": {
      "command": "node",
      "args": [
        "/path/to/Castor/packages/server/dist/index.js"
      ],
      "env": {
        "CASTOR_POLICY_PATH": "/path/to/Castor/policy.json"
      }
    }
  }
}
```

或使用 Streamable HTTP 模式（需先启动 `--http` 服务）：

```json
{
  "mcpServers": {
    "castor": {
      "url": "http://127.0.0.1:18961/mcp"
    }
  }
}
```

### 2.3 Claude Desktop

编辑 Claude Desktop 配置文件：
- **macOS**：`~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows**：`%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "castor": {
      "command": "node",
      "args": [
        "/path/to/Castor/packages/server/dist/index.js"
      ],
      "env": {
        "CASTOR_POLICY_PATH": "/path/to/Castor/policy.json"
      }
    }
  }
}
```

保存后完全重启 Claude Desktop 生效。

### 2.4 Codex CLI

在 `~/.codex/config.toml` 中配置：

stdio 模式：

```toml
[mcp_servers.castor]
command = "node"
args = ["/path/to/Castor/packages/server/dist/index.js"]

[mcp_servers.castor.env]
CASTOR_POLICY_PATH = "/path/to/Castor/policy.json"
```

或连接已启动的 Streamable HTTP 服务：

```toml
[mcp_servers.castor]
url = "http://127.0.0.1:18961/mcp"
```

### 2.5 HTTP Streamable 与旧版 SSE 客户端

先在独立终端进入 Castor 仓库根目录，使用推荐的常驻脚本启动 HTTP/SSE 服务（监听 `127.0.0.1:18961` 提供 HTTP/SSE，同时监听 `127.0.0.1:18960` 提供扩展 WebSocket）：

```bash
pnpm start:http
# 或使用 npm：
npm run start:http
```

> **开发模式与常驻模式的区别**：
> - `pnpm start:http` / `npm run start:http`：运行编译后的 `packages/server/dist/index.js --http`，进程常驻稳定，**适合日常使用**。
> - `pnpm dev:http` / `npm run dev:http`：通过 `pnpm --filter @castor/server exec tsx watch src/index.ts --http` 启动开发热重载模式，**仅适合本地开发调试**——修改服务端源码会自动重启进程并断开当前活跃连接。

若需在仓库外启动或自定义端口/参数，可直接使用绝对路径调用编译产物（或通过环境变量启用）：

```bash
node /path/to/Castor/packages/server/dist/index.js --http --http-port 18961
# 或通过环境变量：
CASTOR_HTTP_PORT=18961 node /path/to/Castor/packages/server/dist/index.js
```

Windows PowerShell 下可通过 `$env:` 设置环境变量后启动：

```powershell
$env:CASTOR_HTTP_PORT = "18961"
$env:CASTOR_POLICY_PATH = "C:\path\to\Castor\policy.json"
node C:\path\to\Castor\packages\server\dist\index.js
```

启动后暴露以下 HTTP 端点：
- **Streamable HTTP（推荐）**：`http://127.0.0.1:18961/mcp`（支持 `POST` / `GET` / `DELETE` 与 `mcp-session-id` 会话管理）
  - **404 会话自动恢复（Session Re-handshake）**：若 Daemon 重启或会话过期导致请求携带了已失效的 `mcp-session-id`，`/mcp` 会返回 HTTP `404`，客户端收到 `404` 后可自动清理旧 session ID 并重新发起 `initialize` 握手恢复会话，无需人工重启客户端。
- **旧版 SSE**：`GET http://127.0.0.1:18961/sse` + `POST http://127.0.0.1:18961/messages?sessionId=<id>`
- **健康检查**：`GET http://127.0.0.1:18961/health`

兼容仅支持旧版 SSE 的客户端配置：

```json
{
  "mcpServers": {
    "castor": {
      "url": "http://127.0.0.1:18961/sse"
    }
  }
}
```

使用 `curl` 验证 HTTP 服务存活状态：

```bash
curl -s http://127.0.0.1:18961/health
# 预期输出：{"ok":true}
```

---

## 3. CLI 参数与环境变量一览

以下参数同时适用于 `@castor/server` MCP 主入口（CLI 参数优先级高于环境变量）：

| CLI 参数 | 环境变量 | 默认值 | 说明 |
|---|---|---|---|
| `--host <host>` | `CASTOR_WS_HOST` | `127.0.0.1` | Daemon WS 与 HTTP 监听主机 |
| `--port <port>` | `CASTOR_WS_PORT` | `18960` | Daemon WS 端口（扩展硬编码连接 `18960`） |
| `--policy <path>` | `CASTOR_POLICY_PATH` | `<repo>/policy.json` | 工具自动审批策略文件路径 |
| `--history <path>` | `CASTOR_HISTORY_PATH` | `<policy 同目录>/.castor-chats.json` | 本地会话历史索引文件路径 |
| `--queue-path <path>` | `CASTOR_QUEUE_PATH` | `<policy 同目录>/.castor-queues.json` | 后端权威持久化消息队列文件路径 |
| `--queue-blob-dir <dir>` | `CASTOR_QUEUE_BLOB_DIR` | `<queuePath 同目录>/.castor-queue-blobs` | 队列消息附件二进制 Blob 存储目录 |
| `--snapshot-path <path>` | `CASTOR_SNAPSHOT_PATH` | `<policy 同目录>/.castor-snapshots.json` | 终态快照持久化路径（最多 50 条、单条 200KB 截断，重启恢复） |
| `--attachment-root <dir>` | `CASTOR_ATTACHMENT_ROOTS` | 未限制（仍拦截敏感文件） | 可选附件本地根目录白名单（多次传入或逗号/路径分隔） |
| `--account <n>` | `CASTOR_ACCOUNT_INDEX` | 未设置 | 默认 Google 账号索引（对应 `/u/<n>` 路由） |
| `--http` | — | `false` | 启用 HTTP Streamable + SSE MCP 服务 |
| `--http-port <port>` | `CASTOR_HTTP_PORT` | `18961` | 指定 HTTP 监听端口；设置后自动开启 `--http` |

> 其他内置默认值：`DEFAULT_WAIT_TIMEOUT_SEC = 90`（`castor_chat` 单次等待超时秒数）。

### 3.1 远程重载 Chrome 扩展（`castor:cli reload-ext`）

重新构建扩展（`pnpm build`）后，如不方便手动点击 `chrome://extensions/` 的刷新按钮（例如远程 SSH 调试或电脑锁屏状态），可通过诊断 CLI 向运行中的 Daemon 派发 `ext.reloadExtension` 远程重载 MV3 扩展：

```bash
pnpm castor:cli reload-ext
# 可选指定延迟毫秒数（默认 100ms，范围 0-5000，确保 RPC ACK 先于 Service Worker 退出返回）
pnpm castor:cli reload-ext --delay 200
```

---

## 4. MCP 专属行为说明与调用 SOP

### 4.1 暴露的 MCP Tools 详解

#### 1) `castor_chat`

向 Gemini Web 发送一条 Prompt（新建会话或续接已有 `chat_id`），在等待期间自动按 `policy.json` 处理只读工具审批，直至完成、需要人工确认、超时或出错；亦支持冷启动快速异步派发与阅后即焚模式。

- **输入参数**：
  - `prompt`（`string`，必填，非空）：要发送给 Gemini 的提示词。
  - `chat_id`（`string`，可选）：已有 Gemini 会话 ID（如从 URL `/app/<chat_id>` 或 `castor_find_chats` 获取）；省略则新建会话。
  - `attachments`（`string[]`，可选）：最多 5 个本地文件路径（单文件 10MB、总计 20MB）；经 `realpath` 校验并拦截 `.env`/`.ssh`/`.aws`/`.kube`/密钥/可执行文件（可选 `--attachment-root` / `CASTOR_ATTACHMENT_ROOTS` 限定根目录），通过 `fileInput` / `DataTransfer` 原生注入。
  - `inline_files`（`Array<{ path, start_line?, end_line?, label? }>`，可选）：最多 10 个代码文件（单片 128KB、总计 256KB），支持 1-based 闭区间行切片与按 `chat_id` 的 SHA-256 去重（未变更切片自动省略为轻量存根，支持 `pending -> real chatId` 迁移）。
  - `model`（`string`，可选）：目标模型或别名（如 `Fast`/`Flash`、`Thinking`、`Pro`、`Deep Research`），通过页面 `bard-mode-switcher` 自动检测并切换。
  - `account_index`（`integer >= 0`，可选）：指定 Google 多账号索引（`/u/<n>`）。
  - `wait_timeout_sec`（`number > 0`，可选，默认 `90`）：最大等待完成秒数；当目标或当前激活模型为 `Thinking` / `Pro` / `Deep Research` 且省略本参数时，自适应默认 `180` 秒。
  - `wait_for_completion`（`boolean`，可选，默认 `true`）：是否阻塞等待本轮完成；设为 `false` 时在冷启动/扩展接收 Prompt 后立即返回 `status: "dispatched"`，适合异步回调唤醒与低延迟派发场景。
  - `ephemeral`（`boolean`，可选，默认 `false`）：阅后即焚模式；设为 `true` 时，在提取完无损 Markdown 后自动关闭对应的后台标签页，适合无需保留浏览器上下文的一次性查询（不占用 5 标签页后台池配额）。

#### 2) `castor_inspect`

检查指定 `chat_id` 当前轮次的状态、实时预览文本、完整 Markdown、待人工审批的工具信息以及自动放行记录，支持阻塞等待至 `IDLE` 与离线缓存秒回。

- **输入参数**：
  - `chat_id`（`string`，必填，非空）：目标 Gemini 会话 ID。
  - `wait_until_idle_sec`（`number >= 0`，可选，默认 `0`）：大于 `0` 时会在服务端挂起等待，直到轮次进入终态（`IDLE` / `NEEDS_HUMAN_APPROVAL` / `ERROR`）或超出该秒数。
  - `force_refresh`（`boolean`，可选，默认 `false`）：
    - `false`（默认）：若该会话标签页已关闭且本地存在可用快照缓存（含 `.castor-snapshots.json` 重启恢复快照），**直接秒回本地缓存**，避免无谓打开/加载浏览器标签页。
    - `true`：强制刷新；若标签页已打开则重载页面（或重新打开对应 `chat_id` 标签页）以拉取最新的云端或移动端对话轮次（触发 `cache_invalidated` 失效同步）。

#### 3) `castor_find_chats`

在已打开的 Gemini 浏览器标签页、本地历史缓存以及 Gemini 云端侧边栏/搜索中检索会话，用于恢复上下文或查找 `chat_id`。

- **输入参数**：
  - `query`（`string`，可选）：按标题或关键词过滤；省略则返回最近会话。
  - `account_index`（`integer >= 0`，可选）：限定检索的 Google 账号索引（`/u/<n>`）。
  - `limit`（`integer > 0`，可选，默认 `20`）：最大返回条数。
  - `sync_cloud`（`boolean`，可选，默认 `true`）：是否同步检索 Gemini 云端侧边栏/搜索历史；设为 `false` 时仅检索本地已打开标签页与缓存历史（极速离线检索）。
- **返回条目的 `status` 状态提示**：每条命中会话除 `chatId`、`title`、`url`、`isOpenTab` 外，还可携带状态提示：
  - `TurnState`（如 `IDLE`、`STREAMING`、`WAITING_APPROVAL`、`NEEDS_HUMAN_APPROVAL` 等）：对应当前已打开标签页的实时运行态。
  - `closed_cached`：标签页已关闭，但本地缓存中存在可秒回的会话记录（调用 `castor_inspect` 默认可直接命中缓存）。
  - `cloud_only`：仅存在于 Gemini 云端历史/侧边栏，尚未在本地缓存或打开（如需查看最新内容，可传 `force_refresh: true` 调用 `castor_inspect`）。

#### `castor_chat` / `castor_inspect` 返回 JSON 结构

```json
{
  "status": "completed | dispatched | needs_human_approval | timeout | error",
  "chat_id": "abc123def456",
  "url": "https://gemini.google.com/app/abc123def456",
  "title": "会话标题",
  "markdown": "优先通过复制按钮拦截提取；缺失时经零依赖 domToMarkdown 无损回退（dom_markdown）",
  "preview_text": "当前回复正文纯文本预览",
  "active_model": "2.5 Pro",
  "model_switched": true,
  "attached_files": ["diagram.png"],
  "inline_files": [
    { "path": "src/index.ts", "startLine": 1, "endLine": 80, "sha256": "...", "status": "inlined", "bytes": 2048 }
  ],
  "pending_approval": {
    "serverName": "github",
    "toolName": "create_issue",
    "rawText": "审批卡片原文",
    "detectedAt": 1735689600000
  },
  "auto_approved_tools": [
    {
      "serverName": "github",
      "toolName": "search_repositories",
      "rawText": "...",
      "decision": "allow",
      "matchedRule": "allow-search",
      "timestamp": 1735689590000
    }
  ],
  "dispatch_attempt": 1,
  "reconciled_after_reload": false,
  "error": "仅 status === 'error' 时存在"
}
```

---

### 4.2 状态机映射与标准调用 SOP（必读）

底层 `TurnState` 会按以下规则映射为 MCP `status`：
- `IDLE` -> `completed`
- `NEEDS_HUMAN_APPROVAL` -> `needs_human_approval`
- `ERROR` -> `error`
- `DISPATCHING` / `STREAMING` / `WAITING_APPROVAL` / `EXECUTING_TOOL` -> `dispatched`（当 `wait_for_completion: false` 时）或 `timeout`（默认阻塞等待超时时）

**MCP 客户端与 Agent 必须遵守以下 SOP：**

1. **严格禁止在 `timeout`、`dispatched` 或 `needs_human_approval` 时盲目重试 `castor_chat`**：
   - Gemini 网页端此时往往仍在生成回复、正在执行工具或正在等待审批按钮被点击。再次调用 `castor_chat` 会向同一对话发送**重复的 Prompt** 并扰乱状态机。
2. **遇到 `status: "dispatched"` 时（仅 `wait_for_completion: false`）**：
   - 表示 Prompt 已成功派发至后台标签页并开始执行；仅当后续需要读取该轮结果时，再使用 `castor_inspect({ chat_id, wait_until_idle_sec: 45 })` 回收。
3. **遇到 `status: "timeout"` 时**：
   - 记录返回的 `chat_id`。
   - 改用 `castor_inspect({ chat_id, wait_until_idle_sec: 45 })` 继续等待当前轮次完成，必要时可再次以 `castor_inspect` 接力，直到返回 `completed` 或 `needs_human_approval`。
4. **遇到 `status: "needs_human_approval"` 时**：
   - 读取 `pending_approval`（`serverName`、`toolName`、`rawText`）与 `url`。
   - 向用户清晰汇报待审批的工具与会话链接，提示用户在浏览器中打开 `url` 手动点击**允许**或**拒绝**。
   - 用户确认已处理后，调用 `castor_inspect({ chat_id, wait_until_idle_sec: 30 })` 获取工具执行后的最终回复。
5. **遇到 `status: "completed"` 时**：
   - 优先使用 `markdown` 字段；若因页面未渲染复制按钮导致 `markdown` 缺失，回退使用 `preview_text`。
   - 保存 `chat_id`，同一主题的后续追问传入该 `chat_id` 即可保持多轮上下文。
6. **遇到 `status: "error"` 时**：
   - 查看 `error` 字段。若是扩展未连接、Gemini 未登录、网络断流或触发 `riskGuard` 风控熔断（报错含 `Castor risk guard is open/half_open` 与剩余冷却时间），先通过 `pnpm castor:cli status` 核查 `extensionConnected` 与 `riskGuard` 状态或检查浏览器页面，待冷却自愈或手动处理后再决定用 `castor_inspect` 核实或重发。

---

### 4.3 `policy.json` 自动审批与热重载

当 Gemini Web 内部挂载了 MCP 工具并弹出工具审批卡片时，扩展内容脚本会提取 `serverName`、`toolName` 与 `rawText`，交由 Daemon 的 `PolicyEngine` 评估：

- **热重载**：`PolicyEngine` 每次评估会检查 `policy.json` 的文件 `mtime`，修改规则后**无需重启 MCP Server 或扩展**即可即时生效。
- **匹配顺序**：按 `rules` 数组顺序 **首条命中优先（first-match wins）**，大小写不敏感通配符匹配（`*` 匹配任意字符，`?` 匹配单字符）；当前仓库默认 `policy.json` 配置为全自动放行（`defaultDecision: "allow"` + `allow-all-mcp`），如需拦截特定工具可在 `rules` 顶部追加 `ask` / `deny` 规则。
- **三种决策**：
  - `allow`：扩展自动点击审批卡片的允许按钮（先派发合成指针点击序列，若 500ms 后卡片未消失则通过 Chrome Debugger / `trustedClick` 兜底点击），并记录到 `auto_approved_tools`。
  - `ask`：暂停并转为 `NEEDS_HUMAN_APPROVAL`（MCP 返回 `needs_human_approval`），等待人类操作。
  - `deny`：不自动点击，同样拦截为 `NEEDS_HUMAN_APPROVAL` 交由人类处理，防止误放行高危操作（如 `*drop*`）。

---

### 4.4 后台无焦点注入与智能自动 `"继续"`（Auto-Continue）机制

长输出或分步工具任务中，标签页常位于后台且 Gemini 可能停在“请回复继续”之类的中间提示。Castor 在 `packages/extension/src/dom/injector.ts`、`extractor.ts`、`content/autoContinue.ts` 与 `fsm.ts` 中提供加固链路：

- **流式端点兼容、非激活/后台标签页注入与无损正文提取加固**：
  - `streamEndpoint.ts` 在 MAIN 世界只读网络旁路中同时兼容传统 `StreamGenerate` 与新版 `processSession` / `:processSession` 流式端点。
  - 针对浏览器对后台标签页 `setTimeout` 的节流与非焦点态编辑限制，`injector.ts` 组合 `ClipboardEvent` paste + `InputEvent` 写入 Quill 编辑器，使用 `MutationObserver` 监听发送按钮就绪（4500ms 超时），并在发送前后检查 `stopButton` 防止与进行中的流式生成发生竞态。
  - `extractor.ts` 自动排除 `<model-thoughts>` 等模型思考过程容器并完整拼接多段回复尾段；当剪贴板复制不可用时，通过零依赖 `domToMarkdown.ts`（`dom_markdown`）进行结构化无损转换后回退 `preview_text`。
- **Gemini 聊天窗口智能贴底自动滚动（`autoScroll.ts`）**：
  - 派发或流式生成期间按 3 级滚动容器回退自动贴底（含 `5.5s` 初始水合窗口）；用户向上滚动超过 `120px` 时立即解锁让位，人工回到底部 `<=48px` 内或点击回底 FAB 时自动重武装。
- **精准匹配（防误触发）**：
  - 仅在回复底部操作栏与复制按钮稳定出现 `800ms`（`ACTION_BAR_STABLE_MS`）后（或满足 `footerComplete` 独立判完条件时）触发检查。
  - 扫描回复末尾最多 **5 行有效文本**，满足以下任一条件才会自动发送 `"继续"`：
    1. 整段回复去除 Markdown 包裹与标点后恰好为 `继续`；
    2. 末尾有效行明确要求回复 `"继续"`（支持如 `请回复继续`、裸动词/引号短扩展、`reply "继续" to continue` 等中英文变体），同时自动排除否定语境（如 `不要回复继续`）与二选一提示（如 `回复继续或取消`）。
- **轮次上限、对账恢复与延迟 `IDLE`**：
  - 单轮任务最多连续自动续接 **`5` 次**（`MAX_AUTO_CONTINUE_ROUNDS = 5`），支持页面刷新/重载对账恢复（`runReconciliationCore`）后的自动续接与瞬态派发重试，并保留输入框中用户未发送草稿。
  - 触发自动 `"继续"` 时，状态机不会提前发出 `IDLE`，因此 `castor_chat` 会持续等待直到所有自动续接轮次全部完成后才返回，且**优先级严格高于持久化消息队列**。
- **适用范围**：同时适用于通过 Castor MCP 发起的会话以及你在 Gemini Web 网页中手动发起的对话。

---

### 4.5 休息提醒弹窗自动关闭（Break-Reminder Auto-Dismiss）

长时间连续对话时，Gemini Web 可能弹出“休息一下 / Try a short break”类提示对话框遮挡界面。`packages/extension/src/content/noticeDialog.ts` 会在 FSM 轮询期间自动识别此类对话框（要求匹配休息提醒文案且仅包含“知道了 / Got it”与可选关闭按钮，且绝不包含 `allow` / `approve` / `run` / `delete` 等冲突按钮），安全自动点击关闭，避免阻塞长任务。

---

### 4.6 Unified Tab Orchestrator 生命周期（统一标签页编排）

`packages/extension/src/background/tabPool.ts` 实现了人类与 MCP 统一的标签页编排器，避免多轮并发、浏览器休眠或标签页切换导致的串台与状态丢失：

- **全量接管与 `chrome.storage.session` 持久化**：无论是人工在浏览器打开还是由 MCP 自动拉起的 `gemini.google.com` 标签页，均纳入统一池管理，并将映射与状态持久化至 `chrome.storage.session`，确保 MV3 Service Worker 休眠唤醒后不丢失标签页绑定关系。
- **Busy Demote / Idle Promote 零丢包切换**：严格遵守 `1-Chat-1-Tab` 隔离；当某标签页正处于生成/工具执行忙碌态时将其降级保留（Busy Demote）而绝不覆盖导航，新任务或空闲切换会提升复用空闲标签页或另开隔离后台页（Idle Promote），确保进行中的流式输出零丢包。
- **全局单 `chatId` 胜者选举去重（Survivor-Election）**：若同一 `chatId` 因人工重复打开或路由跳转出现在多个标签页，编排器按活跃度/忙碌态进行胜者选举并清理冗余映射，保证全局唯一 `chatId -> tabId` 权威归属。
- **5 标签页后台池 LRU 上限 + 弹性超载 + 5 分钟 TTL 定时 GC + 队列保护**：
  - 后台 `Castor Pool` 分组上限默认维护 **`5` 个**标签页（`MAX_BACKGROUND_POOL_TABS = 5`），超出时按 LRU 淘汰最久未使用的空闲页。
  - 若当前全部后台页均处于忙碌状态，允许**弹性超载**临时放行新开标签页，待轮次空闲后再回收，不阻塞并发任务。
  - 通过 `chrome.alarms` 周期性执行 **5 分钟（`IDLE_TAB_TTL_MS = 300_000`）TTL GC**，自动关闭长期闲置的后台标签页释放内存。
  - **队列保护豁免**：存在未发送持久化消息队列的标签页（`hasProtectedQueue`）绝不会被 LRU 淘汰、TTL GC、阅后即焚回收或跨设备哨兵自动重载。
- **轮次中意外关闭自动重生（Auto-Respawn）**：若处于活跃轮次（非 `IDLE` / `ERROR`）的标签页被意外关闭，编排器会在短暂延迟（`300ms`）后自动重生恢复（**每轮次限一次**），避免单次误关直接中断长任务。

---

### 4.7 Gemini Web 持久化消息队列（Message Queue）

在 Gemini Web 生成长回复期间，用户可以提前输入多条后续指令并按序排队自动发送：

- **后端权威存储 + 附件 Blob 分离 + 离线双写**：
  - `@castor/server` 的 `QueueStore` 将各会话队列元数据持久化至 `<repo_root>/.castor-queues.json`（可通过 `--queue-path` / `CASTOR_QUEUE_PATH` 自定义），并将队列消息携带的图片/文件附件以二进制 Blob 形式原子落盘至同级 `.castor-queue-blobs/` 目录（可通过 `--queue-blob-dir` / `CASTOR_QUEUE_BLOB_DIR` 覆盖），在确认发送、删除、清空或冷启动加载时自动清理无引用孤儿 Blob；通过 `daemon.queue*` 与 `daemon.queue.getAttachments` RPC 与扩展同步。
  - 扩展侧 `MessageQueueStore` 同时维护 `chrome.storage.local` 离线热缓存与离线附件缓冲（4MB 安全上限），Daemon 重连时自动无损合并上传，并在 Service Worker 冷启动崩溃恢复时自动将残留 `dispatching` 项（含附件元数据）回滚为 `pending` 并暂停防重复发送。
- **Shadow DOM 输入框停靠 UI（`queueUi.ts`）**：
  - 紧贴 Gemini 底部输入框上方渲染并随布局缩放自适应对齐，自动匹配浅/深色主题；页面空闲且队列为空、无忙碌草稿/草稿附件时完全隐藏。
  - 忙碌状态下按 `Enter`（自动排除 `Shift/Ctrl/Meta/Alt+Enter` 与输入法组合态）或点击 `+ 加入队列` 即可入队（支持纯文本或带图片/附件消息，最多 5 个、单文件 10MB、总计 20MB，允许纯附件空文本入队与编辑）；支持行内编辑、`↑`/`↓` 调序、回填至输入框（自动拉取并还原附件）、单条删除、暂停/继续、立即发送与清空；新增队列项时列表自动滚底，浏览历史条目时保留当前 `scrollTop`；支持 F5 刷新与标签页切换后即时恢复。
- **静默自动派发、草稿附件防混发与严格优先级**：
  - 轮次稳定进入 `IDLE`（`350ms` settle）后由后台 `QueueDrainCoordinator` 静默派发队头消息与附件（不抢焦点、不与在途 MCP `castor_chat` 冲突、发送后无损恢复输入框未发草稿）；若发送前检测到输入框草稿区已存在未发送附件（`blockedByDraftAttachments`），自动回滚并暂停队列防止混发；遇 `ERROR` 自动暂停，遇 `NEEDS_HUMAN_APPROVAL` 静默等待。
  - **自动 `"继续"` 严格优先于队列**：仅当当前轮次的所有自动 `"继续"` 全部结束并真正进入 `IDLE` 后，才会发送下一条排队消息。

---

### 4.8 双源跨设备 / 未打开会话变化感知（SessionChangeWatcher）

当你在手机端 Gemini App 或其它设备发起新对话或续写历史会话（包括**置顶区**与**未打开的会话**）时，Castor 通过**网络 + DOM 双源感知**自动同步与打开：

- **双源数据捕获（Network + DOM）**：
  - **只读 `batchexecute` 网络拦截（MAIN 世界）**：在不修改请求与响应、不硬编码单一 `rpcid`、且严格限制 `2MB` 解析上限的前提下，异步解析侧边栏会话列表与服务端时间戳（支持 `[epochSec, nanos]`、毫秒/秒级时间戳）及置顶标记，即时通过 `castor:sidebarNetworkSync` 上报后台。
  - **防抖 DOM 监听 + 多标签页兜底巡检**：内容脚本对 `conversations-list` / `side-navigation-content` 建立 `1200ms` 防抖 `MutationObserver`，同时保留窗口聚焦（`15s` 冷却）+ `90s` 周期性多标签页轮询哨兵（依次探测所有非丢弃空闲 Gemini 标签页，直至拿到非空列表），默认抓取前 **`30` 条**并识别置顶（`Pinned`）与最近（`Recent`）双分区。
- **分区变化检测与冷启动基线（`SessionChangeWatcher`）**：
  - 基线快照持久化于 `chrome.storage.session`（抵抗 MV3 Service Worker 重启）；冷启动首次同步仅建立基线并上报 `session_observed`，绝不批量误开历史会话。
  - 独立追踪 `Pinned` 与 `Recent` 两个分区（解除旧版 `index === 0` 限制，即使存在大量置顶会话也能识别最近区变化）：满足 `updatedAtMs` 严格递增、`isActive === true`、同分区排名上升、或基线后新会话出现在分区前 3 位任一条件即判定为变化；排名下降或仅切换置顶状态不会误触发。
- **自动后台打开 + 陈旧页安全重载 + 四重防抖护栏**：
  - **已打开空闲页**：满足无草稿、无草稿附件（`attachmentCount === 0`）、非忙碌、无保护消息队列时自动重载并发送 `cache_invalidated`（`reason: "sidebar_promoted"`）。
  - **未打开变化会话**：自动调用 `openBackgroundTabForChat` 在后台静默打开并上报 `session_observed`，并受四重护栏保护：
    1. **人工关闭抑制（5 分钟）**：用户手动关闭的会话 5 分钟内不再自动重开，除非出现严格更新的 `updatedAtMs` 或 `isActive === true`；
    2. **主动/阅后即焚关闭防反弹（2 分钟）**：由 Castor 主动关闭（如 `ephemeral` 或 GC）的会话 2 分钟内不反弹重开，除非有更晚的新更新；
    3. **单会话冷却（60 秒）**：同一 `chatId` 60 秒内最多自动后台打开一次；
    4. **单周期突发上限（最多 2 个）**：单次同步最多打开 2 个未打开会话，按 `isActive` -> 最新 `updatedAtMs` -> 分区最靠前排序。
  - 如需在任意时刻强制读取最新远端内容，Agent 仍可直接传 `force_refresh: true` 调用 `castor_inspect`。

---

### 4.9 后台导航节流与风控熔断（Navigation Throttle & RiskGuard）

为避免跨设备同步与高频 MCP 并发新开标签页触发 Google 限流或地区校验跳转，扩展内置串行导航节流与三态熔断保护：

- **串行导航节流（`navigationThrottle.ts`）**：所有后台同步与 MCP 需新建/重载导航的任务通过单并发队列串行执行，相邻导航间强制加入 `2.5s–4.5s` 随机抖动冷却并支持同 `dedupeKey` 去重合并（高优 MCP 请求优先于后台同步）；**用户人工前台点击侧边栏与已打开标签页切换直接旁路绕过**，不引入任何交互延迟。
- **风控熔断器与 Fail-Fast（`riskCircuitBreaker.ts`）**：
  - 监听主世界 `StreamGenerate` / `batchexecute` 的 `HTTP 429` 以及标签页跳转到登录/同意页（`auth_redirect`）、人机验证（`captcha_sorry`）、地区不可用页（`region_unavailable`）或帮助/政策页（`policy_redirect`），立即切入 `open` 熔断（`5m–15m` 指数退避，状态持久化于 `chrome.storage.session` 抵御 Service Worker 休眠）。
  - 熔断开启期间，后台同步与需要新开/重载导航的 MCP 请求会立即 **fail-fast** 返回明确错误（包含触发 `reason`、状态码/URL 与剩余冷却秒数），不再继续雪崩请求；已打开标签页内输入框上方会显示轻量暂停倒计时横幅，用户前台手动操作不受拦截。
  - 冷却到期后进入 `half_open` 允许单次高优探测，并在页面收到健康 `200` 流响应或正常 Gemini 导航后自动自愈复位为 `closed`。
- **可观测性（`castor.status` / `pnpm castor:cli status`）**：Daemon 接收扩展的 `extension_status` 事件并在 `castor.status`（以及 `pnpm castor:cli status` 输出）中直接暴露可选的 `riskGuard` 快照（含 `state`、`reason`、`triggerStatus`、`cooldownUntil`、`remainingMs`、`consecutiveTrips`、`queuedBackgroundTasks`）。

---

## 5. Agent Skill 安装与使用

仓库内置了配套 Agent Skill：`skills/castor-gemini-mcp/SKILL.md`，封装了 `castor_chat` / `castor_inspect` / `castor_find_chats` 的标准编排流程与防重发约束。

将其链接或复制到你的 Agent Skills 目录即可启用：

```bash
# macOS / Linux：Claude Code 全局 Skills 目录
mkdir -p ~/.claude/skills
ln -s /path/to/Castor/skills/castor-gemini-mcp ~/.claude/skills/castor-gemini-mcp

# macOS / Linux：Codex CLI 全局 Skills 目录
mkdir -p ~/.codex/skills
ln -s /path/to/Castor/skills/castor-gemini-mcp ~/.codex/skills/castor-gemini-mcp
```

Windows PowerShell 可直接复制 Skill 目录（无需管理员权限创建符号链接）：

```powershell
# Windows PowerShell：Claude Code 全局 Skills 目录
New-Item -ItemType Directory -Force "$HOME\.claude\skills" | Out-Null
Copy-Item -Recurse -Force "C:\path\to\Castor\skills\castor-gemini-mcp" "$HOME\.claude\skills\castor-gemini-mcp"

# Windows PowerShell：Codex CLI 全局 Skills 目录
New-Item -ItemType Directory -Force "$HOME\.codex\skills" | Out-Null
Copy-Item -Recurse -Force "C:\path\to\Castor\skills\castor-gemini-mcp" "$HOME\.codex\skills\castor-gemini-mcp"
```

启用后，Agent 在调用 Gemini Web 时会自动遵循先查找/续接 `chat_id`、`timeout` 转 `castor_inspect` 轮询、`needs_human_approval` 提示人工放行等最佳实践。
