---
name: castor-gemini-mcp
description: Use when interacting with Gemini Web via the Castor MCP server or CLI (`castor_chat`, `castor_inspect`, `castor_find_chats`), configuring Castor MCP clients, handling tool approval pauses (`needs_human_approval`), timeouts, or diagnosing Chrome extension / Gemini DOM selector issues.
---

# Castor Gemini Web MCP Skill

Operate Gemini Web deterministically through the `castor-gemini-mcp` MCP server (`castor-mcp`) or `pnpm castor:cli`, preserving conversation context, handling tool approvals safely, and avoiding duplicate prompt submissions.

## When to Use

- Delegating prompts, research, or multi-turn analysis to an authenticated `gemini.google.com` browser session via `castor_chat`, `castor_inspect`, and `castor_find_chats`.
- Configuring an MCP client (Claude Code, Codex, Cursor, etc.) to connect to Castor over `stdio` or Streamable HTTP / SSE.
- Resuming paused turns (`needs_human_approval` or `timeout`) without re-sending prompts.
- Diagnosing Chrome extension connectivity, policy rules (`policy.json`), or Gemini DOM selector failures.

## Pre-flight & Connection Check

Before dispatching prompts (or when diagnosing connection failures):

1. Ensure the Chrome/Chromium browser is running, the unpacked Castor extension (`packages/extension`) is loaded, and at least one `https://gemini.google.com` tab is signed in and open (or let Castor open/reuse one when extension is connected).
2. Run a quick status check from the Castor repo root:
   ```bash
   pnpm castor:cli status
   ```
3. Confirm the daemon reports `extensionConnected: true`. If `false` or the WS port (`18960`) is unreachable, ensure an MCP server instance (leader daemon) is running, reload the extension in `chrome://extensions`, and refresh the `gemini.google.com` tab.

## Standard MCP Tool Workflow

### Tool Reference

| Tool | Parameters | Purpose |
|---|---|---|
| `castor_find_chats` | `query?: string`, `limit?: number = 20` | Search open tabs and Gemini history/sidebar before starting a new thread |
| `castor_chat` | `prompt: string`, `chat_id?: string`, `account_index?: number`, `wait_timeout_sec?: number = 90` | Send a prompt to a new or existing chat and wait for a terminal state or timeout |
| `castor_inspect` | `chat_id: string`, `wait_until_idle_sec?: number = 0` | Read current state, `markdown`, `preview_text`, and `pending_approval` (optionally polling until idle) |

All `castor_chat` and `castor_inspect` calls return:
- `status`: `"completed" | "needs_human_approval" | "timeout" | "error"`
- `chat_id`, `url`, `title?`
- `markdown?`, `preview_text`
- `pending_approval?`, `auto_approved_tools`
- `dispatch_attempt?`, `reconciled_after_reload?`, `error?`

### Execution Steps

1. **Locate or reuse existing chats first.**
   Call `castor_find_chats({ query })` to find an existing conversation before creating a redundant chat. If continuing a prior thread, pass its `chat_id` to `castor_chat`.
2. **Send the prompt and record `chat_id`.**
   Call `castor_chat({ prompt, chat_id?, account_index?, wait_timeout_sec? })`. Always capture the returned `chat_id` for follow-ups and recovery.
3. **Handle `status` deterministically:**
   - `completed`: Extract `markdown` (fall back to `preview_text` if `markdown` is absent). Review `auto_approved_tools` if auditing tool calls.
   - `needs_human_approval`: **NEVER re-send `castor_chat`.** Present `pending_approval` details (server/tool/raw prompt) and `url` to the user, ask them to approve or deny the tool prompt in the `gemini.google.com` tab, and then resume with:
     ```json
     { "chat_id": "<chat_id>", "wait_until_idle_sec": 30 }
     ```
     via `castor_inspect`.
   - `timeout`: **NEVER blindly re-send `castor_chat`** (re-sending causes duplicate prompts while Gemini is still streaming or waiting on tools). Poll with `castor_inspect({ chat_id, wait_until_idle_sec: 30 })` (use a larger `wait_until_idle_sec` such as `60`–`90` for multi-tool or auto-continue tasks) until `status` settles to `completed`, `needs_human_approval`, or `error`.
   - `error`: Read `error`, check `reconciled_after_reload` / `dispatch_attempt`, and verify extension & DOM state with `pnpm castor:cli status` or `castor_inspect` before retrying.

## Auto-Continue & Policy Rules

- **Policy auto-approval (`policy.json`):** Castor evaluates Gemini Web MCP tool confirmation prompts through `policy.json` (hot-reloaded on file change). Tools matching `allow` rules (such as read-only `*search*`, `*list*`, `*get*`, `*read*`, `*find*`, `*query*`, `*fetch*`, `*inspect*`, `*grep*`, `cat`, `dir`, `*codemode*`) are approved automatically and logged in `auto_approved_tools`. Destructive patterns (`*drop*`) are denied (`deny`), and mutating/shell patterns (`*delete*`, `*write*`, `*edit*`, `*exec*`, `*shell*`, `*bash*`, `run*`, `*update*`, `*create*`) or unmatched tools pause with `needs_human_approval`.
- **Automatic `"继续"` continuation (up to 5 rounds):** When Gemini hits its web tool-call limit mid-turn and asks the user to reply `"继续"`, Castor automatically submits `"继续"` up to 5 consecutive rounds within the same turn cycle.
- **Do not inject manual `"继续"` prematurely:** Wait until `castor_chat` or `castor_inspect` returns `status: "completed"`. Only send a follow-up `castor_chat({ chat_id, prompt: "继续" })` if the final completed response still ends with a request to continue after exhausting the 5-round auto-continue cap.

## Quick Setup & Troubleshooting

### MCP Client Configuration

Build the workspace once (`pnpm install && pnpm build`), then register `castor-gemini-mcp` using either `stdio` or HTTP/SSE mode.

**Stdio transport (recommended for single local client or auto-leader):**
```json
{
  "mcpServers": {
    "castor-gemini-mcp": {
      "command": "node",
      "args": ["/path/to/Castor/packages/server/dist/index.js"]
    }
  }
}
```
Optional flags/env: `--account <n>` (`CASTOR_ACCOUNT_INDEX`), `--policy <path>` (`CASTOR_POLICY_PATH`), `--history <path>` (`CASTOR_HISTORY_PATH`), `--host` / `--port` (`CASTOR_WS_HOST`, `CASTOR_WS_PORT`, default `127.0.0.1:18960`). If port `18960` is already owned by another Castor daemon, additional `castor-mcp` processes automatically attach as WS proxy clients.

**Streamable HTTP / SSE transport (shared persistent daemon on port `18961`):**
Start the HTTP MCP daemon:
```bash
node /path/to/Castor/packages/server/dist/index.js --http --http-port 18961
```
Endpoints exposed:
- Streamable HTTP: `http://127.0.0.1:18961/mcp`
- Legacy SSE: `http://127.0.0.1:18961/sse` (POST `/messages`)
- Health check: `GET http://127.0.0.1:18961/health`

### CLI Diagnostics

```bash
pnpm castor:cli status
pnpm castor:cli find "<query>" --limit 20
pnpm castor:cli inspect <chatId> --wait 30
pnpm castor:cli history --limit 20
pnpm castor:cli dump-dom [--chat <id>] [--url <url>]
pnpm castor:cli eval-policy <serverName> <toolName> [rawText]
```

### Common Failure Recovery

| Symptom | Cause | Fix |
|---|---|---|
| `extensionConnected: false` | Extension not loaded, service worker asleep, or no `gemini.google.com` tab | Reload unpacked extension in `chrome://extensions`, open/refresh `https://gemini.google.com`, re-run `pnpm castor:cli status` |
| `status: "timeout"` on long tasks | Model still generating or executing tools past `wait_timeout_sec` | Poll with `castor_inspect({ chat_id, wait_until_idle_sec: 30 })`; do not re-send `castor_chat` |
| `status: "needs_human_approval"` | Tool matched `ask` or fell through to `defaultDecision: "ask"` | Ask user to approve/deny in browser tab, or test/adjust `policy.json` with `pnpm castor:cli eval-policy` |
| Selector / extraction errors | Gemini Web DOM updated or tab stuck mid-reload | Run `pnpm castor:cli dump-dom --chat <id>` to inspect matched selectors; reload extension and refresh tab |
