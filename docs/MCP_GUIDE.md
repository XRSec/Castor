# Castor MCP 专属配置与使用指南

本文档面向需要在 **Claude Code、Cursor、Claude Desktop、Codex CLI** 或任意 **HTTP Streamable / SSE** 客户端中接入 Castor（MCP Server 名称：`castor-gemini-mcp`）的开发者与 Agent 使用者，涵盖架构原理、多客户端配置模板、参数与环境变量，以及 **MCP 工具调用 SOP 与专属行为说明**。

> 下文示例中的 `/path/to/Castor` 请替换为你本机克隆 Castor 仓库的绝对路径，并确保已提前完成 `pnpm install && pnpm build` 与 Chrome 扩展加载（详见 [README.md](../README.md)）。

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

`@castor/server` 入口文件为 `/path/to/Castor/packages/server/dist/index.js`（亦可通过包内 bin `castor-mcp` 启动）。

### 2.1 Claude Code

#### 方式 A：使用 `claude mcp add` CLI（推荐）

stdio 模式（由 Claude Code 按需拉起进程）：

```bash
claude mcp add --transport stdio castor \
  --env CASTOR_POLICY_PATH=/path/to/Castor/policy.json \
  -- node /path/to/Castor/packages/server/dist/index.js
```

若已常驻运行 HTTP/SSE Daemon（见 [2.5 节](#25-http-streamable--sse-常驻服务与健康检查)），可直接添加 Streamable HTTP：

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

先在独立终端启动开启 HTTP/SSE 传输的 Daemon：

```bash
node /path/to/Castor/packages/server/dist/index.js --http --http-port 18961
```

也可以通过环境变量启用：

```bash
CASTOR_HTTP_PORT=18961 node /path/to/Castor/packages/server/dist/index.js
```

启动后暴露以下 HTTP 端点：
- **Streamable HTTP（推荐）**：`http://127.0.0.1:18961/mcp`（支持 `POST` / `GET` / `DELETE` 与 `mcp-session-id` 会话管理）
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

---

## 4. MCP 专属行为说明与调用 SOP

### 4.1 暴露的 MCP Tools 详解

#### 1) `castor_chat`

向 Gemini Web 发送一条 Prompt（新建会话或续接已有 `chat_id`），在等待期间自动按 `policy.json` 处理只读工具审批，直至完成、需要人工确认、超时或出错。

- **输入参数**：
  - `prompt`（`string`，必填，非空）：要发送给 Gemini 的提示词。
  - `chat_id`（`string`，可选）：已有 Gemini 会话 ID（如从 URL `/app/<chat_id>` 或 `castor_find_chats` 获取）；省略则新建会话。
  - `account_index`（`integer >= 0`，可选）：指定 Google 多账号索引（`/u/<n>`）。
  - `wait_timeout_sec`（`number > 0`，可选，默认 `90`）：最大等待完成秒数。

#### 2) `castor_inspect`

检查指定 `chat_id` 当前轮次的状态、实时预览文本、完整 Markdown、待人工审批的工具信息以及自动放行记录，支持阻塞等待至 `IDLE`。

- **输入参数**：
  - `chat_id`（`string`，必填，非空）：目标 Gemini 会话 ID。
  - `wait_until_idle_sec`（`number >= 0`，可选，默认 `0`）：大于 `0` 时会在服务端挂起等待，直到轮次进入终态（`IDLE` / `NEEDS_HUMAN_APPROVAL` / `ERROR`）或超出该秒数。

#### 3) `castor_find_chats`

在已打开的 Gemini 浏览器标签页以及 Gemini 历史/侧边栏中检索会话，用于恢复上下文或查找 `chat_id`。

- **输入参数**：
  - `query`（`string`，可选）：按标题或关键词过滤；省略则返回最近会话。
  - `limit`（`integer > 0`，可选，默认 `20`）：最大返回条数。

#### `castor_chat` / `castor_inspect` 返回 JSON 结构

```json
{
  "status": "completed | needs_human_approval | timeout | error",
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
- `DISPATCHING` / `STREAMING` / `WAITING_APPROVAL` / `EXECUTING_TOOL` -> `timeout`

**MCP 客户端与 Agent 必须遵守以下 SOP：**

1. **严格禁止在 `timeout` 或 `needs_human_approval` 时盲目重试 `castor_chat`**：
   - Gemini 网页端此时往往仍在生成回复、正在执行工具或正在等待审批按钮被点击。再次调用 `castor_chat` 会向同一对话发送**重复的 Prompt** 并扰乱状态机。
2. **遇到 `status: "timeout"` 时**：
   - 记录返回的 `chat_id`。
   - 改用 `castor_inspect({ chat_id, wait_until_idle_sec: 45 })` 继续等待当前轮次完成，必要时可再次以 `castor_inspect` 接力，直到返回 `completed` 或 `needs_human_approval`。
3. **遇到 `status: "needs_human_approval"` 时**：
   - 读取 `pending_approval`（`serverName`、`toolName`、`rawText`）与 `url`。
   - 向用户清晰汇报待审批的工具与会话链接，提示用户在浏览器中打开 `url` 手动点击**允许**或**拒绝**。
   - 用户确认已处理后，调用 `castor_inspect({ chat_id, wait_until_idle_sec: 30 })` 获取工具执行后的最终回复。
4. **遇到 `status: "completed"` 时**：
   - 优先使用 `markdown` 字段；若因页面未渲染复制按钮导致 `markdown` 缺失，回退使用 `preview_text`。
   - 保存 `chat_id`，同一主题的后续追问传入该 `chat_id` 即可保持多轮上下文。
5. **遇到 `status: "error"` 时**：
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

## 5. Agent Skill 安装与使用

仓库内置了配套 Agent Skill：`skills/castor-gemini-mcp/SKILL.md`，封装了 `castor_chat` / `castor_inspect` / `castor_find_chats` 的标准编排流程与防重发约束。

将其链接或复制到你的 Agent Skills 目录即可启用：

```bash
# Claude Code 全局 Skills 目录
mkdir -p ~/.claude/skills
ln -s /path/to/Castor/skills/castor-gemini-mcp ~/.claude/skills/castor-gemini-mcp

# Codex CLI 全局 Skills 目录
mkdir -p ~/.codex/skills
ln -s /path/to/Castor/skills/castor-gemini-mcp ~/.codex/skills/castor-gemini-mcp
```

启用后，Agent 在调用 Gemini Web 时会自动遵循先查找/续接 `chat_id`、`timeout` 转 `castor_inspect` 轮询、`needs_human_approval` 提示人工放行等最佳实践。
