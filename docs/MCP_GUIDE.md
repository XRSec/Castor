# Castor MCP 专属配置与使用指南

本文档面向需要在 **Claude Code、Cursor、Claude Desktop、Codex CLI** 或任意 **HTTP Streamable / SSE** 客户端中接入 Castor（MCP Server 名称：`castor-gemini-mcp`）的开发者与 Agent 使用者，涵盖架构原理、多客户端配置模板、参数与环境变量，以及 **MCP 工具调用 SOP 与专属行为说明**。

> 下文示例中的 `/path/to/Castor` 请替换为你本机克隆 Castor 仓库的绝对路径，并确保已提前完成 `pnpm install && pnpm build` 与 Chrome 扩展加载（构建产物目录 `packages/extension/dist`，详见 [README.md](../README.md)）。

---

## 1. 架构与端口复用机制（Leader / Proxy）

Castor 由三部分协作构成：

1. **Chrome MV3 扩展（`packages/extension`）**：运行在 `https://gemini.google.com/` 页面，负责 Prompt 注入、DOM/网络流状态机、工具审批卡拦截、Markdown 剪贴板提取、智能 `"继续"` 与休息提醒弹窗自动关闭。
2. **本地 Daemon（`packages/server`）**：监听本地 WebSocket（默认 `ws://127.0.0.1:18960`），维护扩展连接、会话历史缓存（`.castor-chats.json`）与 `policy.json` 审批策略引擎。
3. **MCP Server 传输层（`castor-gemini-mcp`）**：对外提供 **stdio（默认）** 与 **HTTP / SSE（`--http`）** 两种接入方式。

### Leader / Proxy 多客户端复用

当多个 MCP 客户端或终端同时启动 `@castor/server` 时：
- **首个实例（Leader Daemon）**：成功绑定 `ws://127.0.0.1:18960`，直接通过 `LocalDaemonBridge` 与 Chrome 扩展通信。
- **后续实例（WS Proxy Client）**：捕获 `EADDRINUSE` 后自动降级为 `WsProxyBridge`（`role: "proxy"`），连入 Leader 的 `18960` 端口并复用同一个 Chrome 扩展连接，无需手动切换模式。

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
  - `account_index`（`integer >= 0`，可选）：指定 Google 多账号索引（`/u/<n>`）。
  - `wait_timeout_sec`（`number > 0`，可选，默认 `90`）：最大等待完成秒数。
  - `wait_for_completion`（`boolean`，可选，默认 `true`）：是否阻塞等待本轮完成；设为 `false` 时在冷启动/扩展接收 Prompt 后立即返回 `status: "dispatched"`，适合异步回调唤醒与低延迟派发场景。
  - `ephemeral`（`boolean`，可选，默认 `false`）：阅后即焚模式；设为 `true` 时，在提取完无损 Markdown 后自动关闭对应的后台标签页，适合无需保留浏览器上下文的一次性查询（不占用 5 标签页后台池配额）。

#### 2) `castor_inspect`

检查指定 `chat_id` 当前轮次的状态、实时预览文本、完整 Markdown、待人工审批的工具信息以及自动放行记录，支持阻塞等待至 `IDLE` 与离线缓存秒回。

- **输入参数**：
  - `chat_id`（`string`，必填，非空）：目标 Gemini 会话 ID。
  - `wait_until_idle_sec`（`number >= 0`，可选，默认 `0`）：大于 `0` 时会在服务端挂起等待，直到轮次进入终态（`IDLE` / `NEEDS_HUMAN_APPROVAL` / `ERROR`）或超出该秒数。
  - `force_refresh`（`boolean`，可选，默认 `false`）：
    - `false`（默认）：若该会话标签页已关闭且本地存在可用快照缓存，**直接秒回本地缓存**，避免无谓打开/加载浏览器标签页。
    - `true`：强制刷新；若标签页已打开则重载页面（或重新打开对应 `chat_id` 标签页）以拉取最新的云端或移动端对话轮次。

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
  "markdown": "通过复制按钮拦截提取的原始 Markdown（可用时返回）",
  "preview_text": "当前回复正文纯文本预览",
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
   - 查看 `error` 字段。若是扩展未连接、Gemini 未登录或网络断流，先通过 `pnpm castor:cli status` 或检查浏览器页面恢复后，再决定用 `castor_inspect` 核实状态或重发。

---

### 4.3 `policy.json` 自动审批与热重载

当 Gemini Web 内部挂载了 MCP 工具并弹出工具审批卡片时，扩展内容脚本会提取 `serverName`、`toolName` 与 `rawText`，交由 Daemon 的 `PolicyEngine` 评估：

- **热重载**：`PolicyEngine` 每次评估会检查 `policy.json` 的文件 `mtime`，修改规则后**无需重启 MCP Server 或扩展**即可即时生效。
- **匹配顺序**：按 `rules` 数组顺序 **首条命中优先（first-match wins）**，大小写不敏感通配符匹配（`*` 匹配任意字符，`?` 匹配单字符）；未命中则采用 `defaultDecision`（默认为 `"ask"`）。
- **三种决策**：
  - `allow`：扩展自动点击审批卡片的允许按钮（先派发合成指针点击序列，若 500ms 后卡片未消失则通过 Chrome Debugger / `trustedClick` 兜底点击），并记录到 `auto_approved_tools`。
  - `ask`：暂停并转为 `NEEDS_HUMAN_APPROVAL`（MCP 返回 `needs_human_approval`），等待人类操作。
  - `deny`：不自动点击，同样拦截为 `NEEDS_HUMAN_APPROVAL` 交由人类处理，防止误放行高危操作（如 `*drop*`）。

---

### 4.4 智能自动 `"继续"`（Auto-Continue）机制

长输出或分步工具任务中，Gemini 有时会停在“请回复继续”之类的中间提示。Castor 在 `packages/extension/src/content/autoContinue.ts` 与 `fsm.ts` 中内置了智能自动续接逻辑：

- **精准匹配（防误触发）**：
  - 仅在回复底部操作栏与复制按钮稳定出现 `800ms`（`ACTION_BAR_STABLE_MS`）后触发检查。
  - 满足以下任一条件才会自动发送 `"继续"`：
    1. 整段回复去除 Markdown 包裹与标点后恰好为 `继续`；
    2. 最后一条有意义文本（或倒数第二条、当最后一条仅为短状态/括号备注行时）明确要求回复 `"继续"`（如 `请回复继续`、`reply "继续" to continue` 等），同时自动排除否定语境（如 `不要回复继续`）与二选一提示（如 `回复继续或取消`）。
- **轮次上限与延迟 `IDLE`**：
  - 单轮任务最多连续自动续接 **`5` 次**（`MAX_AUTO_CONTINUE_ROUNDS = 5`）。
  - 触发自动 `"继续"` 时，状态机不会提前发出 `IDLE`，因此 `castor_chat` 会持续等待直到所有自动续接轮次全部完成后，才一次性返回最终完整结果。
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
- **5 标签页后台池 LRU 上限 + 弹性超载 + 5 分钟 TTL 定时 GC**：
  - 后台 `Castor Pool` 分组上限默认维护 **`5` 个**标签页（`MAX_BACKGROUND_POOL_TABS = 5`），超出时按 LRU 淘汰最久未使用的空闲页。
  - 若当前全部后台页均处于忙碌状态，允许**弹性超载**临时放行新开标签页，待轮次空闲后再回收，不阻塞并发任务。
  - 通过 `chrome.alarms` 周期性执行 **5 分钟（`IDLE_TAB_TTL_MS = 300_000`）TTL GC**，自动关闭长期闲置的后台标签页释放内存。
- **轮次中意外关闭自动重生（Auto-Respawn）**：若处于活跃轮次（非 `IDLE` / `ERROR`）的标签页被意外关闭，编排器会在短暂延迟（`300ms`）后自动重生恢复（**每轮次限一次**），避免单次误关直接中断长任务。
- **侧边栏活跃会话自动感知**：自动监听并感知 Gemini 页面侧边栏当前高亮激活的会话变化（`sidebar_discovered` / `switched`），即时同步 `session_observed` 事件给本地 Daemon。

---

### 4.7 Cross-Device Mobile Sync & Stale-Tab Auto-Reload（跨设备同步与陈旧页自动重载）

当你在手机端 Gemini App 或其它设备上继续了某个历史对话时，本地已打开的桌面浏览器标签页与缓存可能处于陈旧状态。Castor 的跨设备同步哨兵会自动弥合这一差距：

- **双触发巡检（Window Focus + 90s 侧边栏低频检查）**：
  - **窗口聚焦检测**：浏览器窗口重新获得焦点时触发侧边栏增量核对（带 **`15s` 冷却时间** `CROSS_DEVICE_FOCUS_COOLDOWN_MS = 15_000`）。
  - **低频定时巡检**：后台以 **`90s` 间隔**（`CROSS_DEVICE_POLL_INTERVAL_MS = 90_000`）低频扫描侧边栏活跃会话与顺序变动。
- **跨设备对话本地持久化**：将手机端/远端新产生或更新的会话标题、URL 与摘要同步写入 `.castor-chats.json` 索引，使 `castor_find_chats` 可即时发现这些对话。
- **陈旧标签页安全自动重载与缓存失效**：当哨兵检测到侧边栏某会话已在远端更新，而桌面端对应标签页处于陈旧状态且**输入框草稿为空**（避免覆盖用户未发送的输入）时，会自动触发标签页重载并广播 `cache_invalidated` 事件失效旧缓存；如标签页已关闭，Agent 可直接传 `force_refresh: true` 调用 `castor_inspect` 主动拉取最新手机端/云端轮次。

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
