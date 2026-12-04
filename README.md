# Castor — Gemini Web MCP Bridge

Castor 通过 **Chrome MV3 扩展** 与 **本地 Node Daemon** 将登录态下的 Gemini Web（`https://gemini.google.com/`）桥接为标准 **MCP Server（`castor-gemini-mcp`）**，让 Claude Code、Cursor、Claude Desktop、Codex CLI 等 Agent 客户端可以直接驱动 Gemini Web 并回收完整 Markdown 结果。

## 核心特性

- **双传输 MCP 桥接**：原生支持 **stdio**（默认）与 **Streamable HTTP（`/mcp`）+ SSE（`/sse`）**，提供 `castor_chat`、`castor_inspect`、`castor_find_chats` 三个标准工具。
- **Leader / Proxy WS 多路复用**：首个进程作为 Leader Daemon 监听 `ws://127.0.0.1:18960` 持有扩展连接，后续启动的 MCP 客户端或 CLI 自动降级为 WS Proxy 复用同一浏览器会话。
- **策略驱动的工具自动审批（`policy.json`）**：识别 Gemini Web 中的 MCP 工具审批卡，只读工具（含 `*search*`、`*read*`、`*codemode*` 等）自动放行，高危/写入工具挂起为 `needs_human_approval` 交由人工确认；支持修改后热重载。
- **智能自动 `"继续"`（Auto-Continue）**：检测到 Gemini 提示“回复继续”时自动注入 `"继续"`（最多 5 轮），并延迟 `IDLE` 转换，确保 MCP 调用方一次性拿到最终完整回答（同时支持 Castor 调度与网页手动对话）。
- **休息提醒弹窗自动关闭**：自动识别并关闭 Gemini 网页弹出的“休息一下 / Take a break”提示弹窗，不误触任何审批弹窗。
- **原始 Markdown 提取与诊断 CLI**：通过拦截复制按钮剪贴板写入获取无损 Markdown，内置 `pnpm castor:cli` 工具用于状态检查、会话检索、`policy.json` 测试与 DOM 选择器校准。

---

## 1. 这个东西怎么用？（快速开始）

### 1.1 环境要求与构建

要求：Node.js `>= 20.0.0`、pnpm `>= 9.0.0`、Chrome / Chromium 浏览器。

```bash
git clone https://github.com/xrsec/Castor.git
cd Castor
pnpm install
pnpm build
```

可选类型检查与自测：

```bash
pnpm typecheck
pnpm test
```

### 1.2 加载 Chrome MV3 扩展

1. 确认已完成 `pnpm build`，构建产物位于 `packages/extension/dist/`（包含 `manifest.json`、`background.js`、`content-main.js`、`content-isolated.js`）。
2. 在 Chrome 地址栏打开 `chrome://extensions/`，开启右上角 **开发者模式（Developer mode）**。
3. 点击 **加载已解压的扩展程序（Load unpacked）**，选择仓库内的目录：
   `/path/to/Castor/packages/extension/dist`
4. 打开并登录 `https://gemini.google.com/`。扩展 Service Worker 会自动连接到本地 Daemon WebSocket（硬编码连接 `ws://127.0.0.1:18960`）。

> 提示：修改扩展源码或 `packages/extension/src/dom/selectors.ts` 后，需重新执行 `pnpm build`，并在 `chrome://extensions/` 点击扩展卡片的 **刷新（Reload）**，再刷新 Gemini 标签页。

### 1.3 验证连接状态

任意终端或 MCP 客户端拉起 Daemon 后（或先单独启动 `node /path/to/Castor/packages/server/dist/index.js --http`），运行：

```bash
pnpm castor:cli status
```

确认输出中扩展已连接且可见已打开的 Gemini 标签页后，即可发一条测试消息：

```bash
pnpm castor:cli chat "Hello Gemini" --timeout 90
```

---

## 2. MCP 怎么配置？

`@castor/server`（MCP 服务名 `castor-gemini-mcp`）支持 **stdio（默认）** 与 **HTTP / SSE（`--http`）** 两种模式：

- **stdio 模式**：适合 Claude Code、Cursor、Claude Desktop、Codex CLI 等直接拉起子进程；多个客户端同时拉起时会自动通过 `18960` 进行 Leader/Proxy 复用。
- **HTTP / SSE 模式**：使用 `--http`（或设置 `CASTOR_HTTP_PORT`）默认监听 `http://127.0.0.1:18961`，提供 `/mcp`（Streamable HTTP）、`/sse` + `/messages`（旧版 SSE）与 `/health` 健康检查。

### stdio 模式快速配置（`.mcp.json` / `mcp.json` / `claude_desktop_config.json`）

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

Claude Code 也可以一行命令添加：

```bash
claude mcp add --transport stdio castor \
  --env CASTOR_POLICY_PATH=/path/to/Castor/policy.json \
  -- node /path/to/Castor/packages/server/dist/index.js
```

### HTTP / SSE 模式快速配置

先启动 HTTP/SSE 服务：

```bash
node /path/to/Castor/packages/server/dist/index.js --http --http-port 18961
```

健康检查与客户端配置：

```bash
curl -s http://127.0.0.1:18961/health
```

```json
{
  "mcpServers": {
    "castor": {
      "url": "http://127.0.0.1:18961/mcp"
    }
  }
}
```

> 仅支持旧版 SSE 的客户端请将 URL 设为 `http://127.0.0.1:18961/sse`。
> 完整配置（含 **Claude Code、Cursor、Claude Desktop、Codex CLI TOML** 与全量环境变量说明）请参阅 **[docs/MCP_GUIDE.md](docs/MCP_GUIDE.md)**。

---

## 3. MCP 专属说明

### 3.1 暴露的 MCP Tools

| Tool 名称 | 用途 | 主要参数 |
|---|---|---|
| `castor_chat` | 发送 Prompt（新建或续接会话），自动执行只读工具策略并等待完成 | `prompt`, `chat_id?`, `account_index?`, `wait_timeout_sec?`（默认 `90`） |
| `castor_inspect` | 检查指定会话当前轮次状态、预览文本、Markdown 与待审批工具信息 | `chat_id`, `wait_until_idle_sec?`（默认 `0`） |
| `castor_find_chats` | 在已打开标签页和 Gemini 侧边栏历史中检索对话 | `query?`, `limit?`（默认 `20`） |

### 3.2 返回状态与标准调用 SOP

`castor_chat` 与 `castor_inspect` 均返回结构化 JSON，核心 `status` 有 4 种取值：

| `status` | 含义 | 标准处理 SOP |
|---|---|---|
| `completed` | 本轮已结束（含已自动完成的 `"继续"` 轮次） | 优先读取 `markdown`，缺失时回退 `preview_text`；记录 `chat_id` 用于多轮续接 |
| `timeout` | 等待超时，Gemini 仍在生成或执行工具 | **不要重发 `castor_chat`**（会造成重复提问）；使用 `castor_inspect(chat_id, wait_until_idle_sec=45)` 接力等待 |
| `needs_human_approval` | 命中 `ask` / `deny` 规则，等待人工点击审批 | **不要重发 `castor_chat`**；展示 `pending_approval` 与 `url` 引导用户在页面手动审批，完成后调用 `castor_inspect(chat_id, wait_until_idle_sec=30)` |
| `error` | 派发失败、页面报错或连接断开 | 读取 `error` 字段，先用 `pnpm castor:cli status` 或 `castor_inspect` 核实页面状态 |

### 3.3 服务参数、行为与 Agent Skill

- **CLI 启动参数与环境变量**：支持 `--host`/`CASTOR_WS_HOST`、`--port`/`CASTOR_WS_PORT`、`--policy`/`CASTOR_POLICY_PATH`、`--history`/`CASTOR_HISTORY_PATH`、`--account`/`CASTOR_ACCOUNT_INDEX`、`--http`、`--http-port`/`CASTOR_HTTP_PORT`。
- **智能自动 `"继续"` & 弹窗清理**：在操作栏稳定 `800ms` 后自动识别“请回复继续”场景并最多续接 5 轮；自动关闭休息提醒弹窗，确保长任务无人值守跑通。
- **Agent Skill**：仓库在 [`skills/castor-gemini-mcp/SKILL.md`](skills/castor-gemini-mcp/SKILL.md) 提供了配套 Skill，可软链接到 `~/.claude/skills/` 或 `~/.codex/skills/`，让 Agent 自动遵守上述 MCP 编排 SOP。

更多细节请参阅 **[docs/MCP_GUIDE.md](docs/MCP_GUIDE.md)**。

---

## 4. `pnpm castor:cli` 诊断命令全览

在 Daemon 运行期间（`eval-policy` 与无 Daemon 时的 `history` 可离线运行），可通过根目录脚本 `pnpm castor:cli` 进行联调与排查：

```bash
# 查看 Daemon、扩展连接状态与当前标签页
pnpm castor:cli status

# 发送一条消息（新建或续接会话）
pnpm castor:cli chat "Hello Gemini" --timeout 90
pnpm castor:cli chat "继续上文" --chat <chatId> --account 0

# 检查指定会话状态与 Markdown 输出
pnpm castor:cli inspect <chatId> --wait 10

# 搜索或列出 Gemini 会话
pnpm castor:cli find "MCP" --limit 10

# 查看最近会话历史（优先从 Daemon 获取，失败时回退读取本地 .castor-chats.json）
pnpm castor:cli history --limit 20

# 导出当前或指定 Gemini 页面 DOM 探针匹配结果（用于校准 selectors.ts）
pnpm castor:cli dump-dom
pnpm castor:cli dump-dom --chat <chatId>
pnpm castor:cli dump-dom --url "https://gemini.google.com/app/<chatId>"

# 本地离线测试 policy.json 规则命中情况（无需启动 Daemon）
pnpm castor:cli eval-policy github search_repositories
```

通用全局选项：
- `--host <host>`：Daemon WS 主机（默认 `127.0.0.1`）
- `--port <port>`：Daemon WS 端口（默认 `18960`）
- `--policy <path>`：指定 `policy.json` 路径
- `--history <path>`：指定 `.castor-chats.json` 路径
- `-h, --help`：显示帮助信息

---

## 5. `policy.json` 工具审批策略

`policy.json` 控制扩展检测到 Gemini MCP 工具审批卡片时是否自动放行，支持按文件 `mtime` **热重载**：

- `version`：固定为 `1`。
- `defaultDecision`：未命中任何规则时的兜底决策，默认 `"ask"`（可选 `"allow"` / `"ask"` / `"deny"`）。
- `rules`：按数组顺序 **首条命中优先（first-match wins）**，对 `serverPattern` 与 `toolPattern` 执行大小写不敏感的通配符匹配（`*` 匹配任意字符、`?` 匹配单字符）。

仓库默认 [`policy.json`](policy.json) 规则概览：
1. **显式拒绝（`deny`）**：`*drop*`。
2. **人工确认（`ask`）**：`*delete*`、`*remove*`、`rm` / `rm_*` / `*_rm` / `*_rm_*` / `rm-*` / `*-rm`、`*write*`、`*edit*`、`*exec*`、`*shell*`、`*bash*`、`run` / `run_*` / `*_run` / `*_run_*` / `run-*` / `*-run`、`*update*`、`*create*`。
3. **自动放行（`allow`）**：`*search*`、`*list*`、`*get*`、`*read*`、`*find*`、`*query*`、`*fetch*`、`*inspect*`、`dir` / `dir_*` / `*_dir`、`cat` / `cat_*`、`*grep*`、`*codemode*`。

验证规则命中：

```bash
pnpm castor:cli eval-policy <serverName> <toolName> [rawText]
```

---

## 6. `selectors.ts` 校准与故障排查

Gemini Web 前端改版可能导致扩展无法定位输入框、发送按钮、回复正文或工具审批卡片，可通过 `dump-dom` 探针快速校准。

### 6.1 运行 `dump-dom` 探针

```bash
pnpm castor:cli dump-dom
# 或指定会话 ID / URL
pnpm castor:cli dump-dom --chat <chatId>
pnpm castor:cli dump-dom --url "https://gemini.google.com/app/<chatId>"
```

底层调用链路为 `castor.debug_dump_dom` -> `ext.debugDumpDom` -> `collectDebugDumpDom()`，返回 `{ url, title, probes }`。每个探针包含 `matched`、`strategy`、`count` 与 `sampleHtml`。

### 6.2 `PROBE_SELECTORS` 探针清单

所有探针定义在 `packages/extension/src/dom/selectors.ts` 的 `PROBE_SELECTORS` 中，按数组顺序依次尝试：

| ProbeName | 作用 |
|---|---|
| `inputEditor` | Prompt 输入框（优先解析 `contenteditable` / `textarea`） |
| `sendButton` | 发送按钮 |
| `stopButton` | 生成过程中的停止按钮 |
| `userQueries` | 用户消息容器列表（用于校验请求是否已提交及重载对齐） |
| `modelResponses` | 模型回复消息容器列表 |
| `responseTextBody` | 回复正文 Markdown / 文本容器 |
| `responseActionBar` | 回复底部操作栏（稳定判定依据） |
| `copyButton` | 复制按钮（用于触发剪贴板拦截提取原始 Markdown） |
| `streamingIndicator` | 流式生成中指示器 |
| `toolExecutionCard` | 工具执行中卡片 |
| `approvalCard` | MCP 工具审批弹窗 / 卡片 |
| `approvalAllowButton` | 审批卡片内的允许 / 批准按钮 |
| `errorBanner` | 页面错误提示横幅 |
| `sidebarChatLinks` | 侧边栏会话链接（提取 `/app/<chatId>`） |
| `sidebarNavSwitches` | 侧边栏展开/收起切换按钮 |
| `searchInput` | 历史搜索输入框 |
| `searchResults` | 搜索结果链接列表 |

### 6.3 校准步骤

1. 在目标状态的 Gemini 页面执行 `pnpm castor:cli dump-dom`，定位 `matched: false` 或命中错误元素的探针。
2. 在 Chrome DevTools 检查对应元素的稳定属性（优先顺序：`data-test-id` > `aria-label` > 自定义组件标签如 `model-response` > 类名）。
3. 将新选择器**前置追加**到 `packages/extension/src/dom/selectors.ts` 对应 `ProbeName` 数组头部（保留原有后备选择器）。
4. 执行 `pnpm build`，在 `chrome://extensions/` 重新加载扩展并刷新 Gemini 标签页，再次运行 `pnpm castor:cli dump-dom` 确认 `matched: true`。

### 6.4 常见问题排查

- **`status` 显示扩展未连接**：确认已加载 `packages/extension/dist`，至少打开了一个 `https://gemini.google.com/` 标签页。注意扩展在 `packages/extension/src/background/wsClient.ts` 中硬编码连接 `ws://127.0.0.1:18960`，请确保 Daemon 监听在 `18960` 端口且未被防火墙或异常进程占用。
- **审批卡未自动放行**：先运行 `pnpm castor:cli eval-policy <server> <tool>` 确认决策为 `allow`；再用 `dump-dom` 检查 `approvalCard` 与 `approvalAllowButton` 是否命中，以及按钮文本是否匹配 `ALLOW_BUTTON_TEXT_RE`。
- **`markdown` 为空或仅返回 `preview_text`**：检查 `responseActionBar` 与 `copyButton` 探针是否命中；若页面未渲染复制按钮或剪贴板拦截超时，系统会安全回退使用 `preview_text`。
- **端口冲突或僵尸进程**：确认 `18960`（WS）与 `18961`（HTTP）监听状态；多客户端场景下由首个 Leader Daemon 持有与扩展的 WS 连接，其余进程自动以 Proxy 模式连入。

---

## License

[MIT](LICENSE) © 2026 [xrsec](https://github.com/xrsec)
