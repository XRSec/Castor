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

1. Ensure the Chrome/Chromium browser is running, the unpacked Castor extension (`packages/extension/dist`) is loaded, and at least one `https://gemini.google.com` tab is signed in and open (or let Castor open/reuse one when extension is connected).
2. Run a quick status check from the Castor repo root:
   ```bash
   pnpm castor:cli status
   ```
3. Confirm the daemon reports `extensionConnected: true`. If `riskGuard` is present with `state: "open"` or `"half_open"`, background/MCP new-tab navigations will fail fast until cooldown/self-healing completes (`reason`, `remainingMs`, `consecutiveTrips` are shown in `status`). If `extensionConnected` is `false` or the WS port (`18960`) is unreachable, ensure an MCP server instance (leader daemon) is running, reload the extension in `chrome://extensions`, and refresh the `gemini.google.com` tab.

## Standard MCP Tool Workflow

### Tool Reference

| Tool | Parameters | Purpose |
|---|---|---|
| `castor_find_chats` | `query?: string`, `account_index?: number`, `limit?: number = 20`, `sync_cloud?: boolean = true` | Search open tabs, local cache, and Gemini cloud sidebar/history (`sync_cloud: false` for fast local-only lookup); returns `status` hints (`TurnState` for open tabs, `closed_cached`, or `cloud_only`) |
| `castor_chat` | `prompt: string`, `chat_id?: string`, `attachments?: string[]`, `inline_files?: Array<{ path, start_line?, end_line?, label? }>`, `model?: string`, `account_index?: number`, `wait_timeout_sec?: number = 90 (180 for Thinking/Pro/Deep Research)`, `wait_for_completion?: boolean = true`, `ephemeral?: boolean = false` | Send a prompt (with optional native file attachments, SHA-256 deduplicated inline code slices, and `bard-mode-switcher` model selection); `wait_for_completion: false` returns `dispatched` immediately; `ephemeral: true` auto-closes the background tab after extraction |
| `castor_inspect` | `chat_id: string`, `wait_until_idle_sec?: number = 0`, `force_refresh?: boolean = false` | Read current state, `markdown` (clipboard or `dom_markdown` fallback), `preview_text`, `active_model?`, and `pending_approval`; returns local cache (including `.castor-snapshots.json` across restarts) when closed (`force_refresh: false`), or reloads/reopens when `force_refresh: true` |

All `castor_chat` and `castor_inspect` calls return:
- `status`: `"completed" | "dispatched" | "needs_human_approval" | "timeout" | "error"`
- `chat_id`, `url`, `title?`, `active_model?`, `model_switched?`, `attached_files?`, `inline_files?`
- `markdown?` (clipboard extraction with zero-dependency `dom_markdown` fallback), `preview_text`
- `pending_approval?`, `auto_approved_tools`
- `dispatch_attempt?`, `reconciled_after_reload?`, `error?`

### Execution Steps

1. **Locate or reuse existing chats first.**
   Call `castor_find_chats({ query, account_index?, sync_cloud? })` to find an existing conversation before creating a redundant chat. Note the returned `status` hint (`TurnState` if open, `closed_cached` if locally cached, `cloud_only` if only in Gemini cloud history).
2. **Choose dispatch options intentionally (`ephemeral`, `wait_for_completion`).**
   - For **one-off queries** that do not need follow-up turns, pass `ephemeral: true` to `castor_chat` so Castor auto-closes the background tab right after extracting markdown and keeps the 5-tab background pool clean.
   - For **fire-and-forget / async dispatch** (especially on cold start), pass `wait_for_completion: false` to receive `status: "dispatched"` immediately, then call `castor_inspect` later only if you need the response.
   - **Productivity options (`attachments`, `inline_files`, `model`)**:
     - `attachments`: up to 5 local files (10MB/file, 20MB total; `realpath`-validated, blocks `.env`/`.ssh`/`.aws`/`.kube`/keys/executables; optional `CASTOR_ATTACHMENT_ROOTS` allowlist) injected natively via `fileInput`/`DataTransfer`.
     - `inline_files`: up to 10 code files (128KB/slice, 256KB total; 1-based inclusive line slicing) with per-`chat_id` SHA-256 deduplication omitting unchanged slices as compact stubs (`pending -> real chatId` migrated).
     - `model`: switch/verify via `bard-mode-switcher` (`Fast`/`Flash`, `Thinking`, `Pro`, `Deep Research`); Thinking/Pro/Deep Research models adaptively default to `180s` timeout when `wait_timeout_sec` is omitted.
   - Always capture the returned `chat_id` for follow-ups and recovery.
3. **Use `force_refresh` appropriately when inspecting.**
   - Default `castor_inspect({ chat_id })` (`force_refresh: false`) returns cached markdown immediately if the tab was closed/GC'd.
   - When reading a user's **recent mobile or cross-device Gemini conversation** (or any `cloud_only` / potentially stale `closed_cached` thread), pass `force_refresh: true` (`castor_inspect({ chat_id, force_refresh: true })`) to reload or reopen the tab and fetch the latest turns.
4. **Handle `status` deterministically:**
   - `completed`: Extract `markdown` (fall back to `preview_text` if `markdown` is absent). Review `auto_approved_tools` if auditing tool calls.
   - `dispatched`: Prompt was accepted asynchronously (`wait_for_completion: false`). **Do NOT re-send `castor_chat`**; poll with `castor_inspect({ chat_id, wait_until_idle_sec: 45 })` only if you need the output.
   - `needs_human_approval`: **NEVER re-send `castor_chat`.** Present `pending_approval` details (server/tool/raw prompt) and `url` to the user, ask them to approve or deny the tool prompt in the `gemini.google.com` tab, and then resume with:
     ```json
     { "chat_id": "<chat_id>", "wait_until_idle_sec": 30 }
     ```
     via `castor_inspect`.
   - `timeout`: **NEVER blindly re-send `castor_chat`** (re-sending causes duplicate prompts while Gemini is still streaming or waiting on tools). Poll with `castor_inspect({ chat_id, wait_until_idle_sec: 30 })` (use a larger `wait_until_idle_sec` such as `60`–`90` for multi-tool or auto-continue tasks) until `status` settles to `completed`, `needs_human_approval`, or `error`.
   - `error`: Read `error`, check `reconciled_after_reload` / `dispatch_attempt`, and verify extension, `riskGuard`, & DOM state with `pnpm castor:cli status` or `castor_inspect` before retrying. If the error reports an open/half-open `Castor risk guard` circuit breaker, do **not** retry in a tight loop—check `riskGuard` cooldown via `pnpm castor:cli status` and wait for cooldown/self-healing.

## Auto-Continue & Policy Rules

- **Policy auto-approval (`policy.json`):** Castor evaluates Gemini Web MCP tool confirmation prompts through `policy.json` (hot-reloaded on file change). Tools matching `allow` rules (such as read-only `*search*`, `*list*`, `*get*`, `*read*`, `*find*`, `*query*`, `*fetch*`, `*inspect*`, `*grep*`, `cat`, `dir`, `*codemode*`) are approved automatically and logged in `auto_approved_tools`. Destructive patterns (`*drop*`) are denied (`deny`), and mutating/shell patterns (`*delete*`, `*write*`, `*edit*`, `*exec*`, `*shell*`, `*bash*`, `run*`, `*update*`, `*create*`) or unmatched tools pause with `needs_human_approval`.
- **Automatic `"继续"` continuation (up to 5 rounds, hardened):** When Gemini hits its web tool-call limit mid-turn and asks the user to reply `"继续"`, Castor scans the last 5 meaningful non-thought lines (excluding `<model-thoughts>` containers and handling quoted/bare-verb Chinese and English variants, post-reload reconciliation recovery, and transient dispatch retries) and automatically submits `"继续"` up to 5 consecutive rounds within the same turn cycle. Auto-continue strictly takes priority over the browser message queue.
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
Optional flags/env: `--account <n>` (`CASTOR_ACCOUNT_INDEX`), `--policy <path>` (`CASTOR_POLICY_PATH`), `--history <path>` (`CASTOR_HISTORY_PATH`), `--queue-path <path>` (`CASTOR_QUEUE_PATH`), `--snapshot-path <path>` (`CASTOR_SNAPSHOT_PATH`, `.castor-snapshots.json` terminal snapshot persistence up to 50 entries/200KB), `--attachment-root <dir>` (`CASTOR_ATTACHMENT_ROOTS`), `--host` / `--port` (`CASTOR_WS_HOST`, `CASTOR_WS_PORT`, default `127.0.0.1:18960`). If port `18960` is already owned by another Castor daemon, additional `castor-mcp` processes attach as WS proxy clients with exponential backoff + jitter reconnect and `ResilientCastorBridge` Leader re-election on Leader exit.

**Streamable HTTP / SSE transport (shared persistent daemon on port `18961`):**
Start the persistent HTTP MCP daemon from the Castor repo root (recommended for daily use):
```bash
pnpm start:http
# or with npm:
npm run start:http
```
For development hot-reload (`tsx watch`; auto-restarts on source edits and drops active connections), use `pnpm dev:http` / `npm run dev:http`. If starting from outside the repo root or with custom ports/flags, invoke the built entrypoint directly:
```bash
node /path/to/Castor/packages/server/dist/index.js --http --http-port 18961
```
Endpoints exposed:
- Streamable HTTP: `http://127.0.0.1:18961/mcp` (supports automatic 404 session re-handshake recovery if the daemon restarts or `mcp-session-id` expires)
- Legacy SSE: `http://127.0.0.1:18961/sse` (POST `/messages`)
- Health check: `GET http://127.0.0.1:18961/health`

### Tab Orchestration, Message Queue & Cross-Device Sync Notes

- **Unified Tab Pool & Stream/Auto-Scroll Hardening:** Castor manages both human and MCP Gemini tabs (`1-Chat-1-Tab` isolation, `chrome.storage.session` persistence, busy-demote / idle-promote switching, 5-tab background LRU cap with elastic overload + 5-min TTL alarm GC, queue-protected tab exemption, and single-retry auto-respawn). Main-world stream sensing supports both `StreamGenerate` and `processSession` / `:processSession` endpoints; unfocused/background tabs use hardened paste+`InputEvent` injection, `MutationObserver` send-button detection, and smart sticky-bottom auto-scroll (3-tier fallback, 5.5s hydration window, `>120px` user scroll-up unlock, `<=48px` or FAB re-arm).
- **Persistent Web Message Queue (Text & Attachments):** Queued prompts (text, image/file attachments up to 5 files / 10MB each / 20MB total, or attachment-only items) created in Gemini Web's composer-docked Shadow DOM bar are persisted as metadata in `.castor-queues.json` with binary payloads stored atomically in `.castor-queue-blobs/` (`--queue-blob-dir` / `CASTOR_QUEUE_BLOB_DIR`, orphan-swept on load/ack/remove/clear) and an offline 4MB `chrome.storage.local` buffer that syncs on reconnect. Items support attachment refill via `daemon.queue.getAttachments`, auto-scroll to new items while preserving `scrollTop`, restore across reloads/tab switches, and drain silently once idle (strictly after auto-continue rounds complete, preserving unsent drafts, rolling back & pausing if unsent composer draft attachments are detected to prevent cross-item mixing, and never colliding with in-flight MCP `castor_chat`).
- **Dual-Source Cross-Device Session Sensing (`SessionChangeWatcher`):** Combines read-only `batchexecute` sidebar network parsing (with timestamp & partition metadata, 2MB cap) and a 1200ms debounced sidebar `MutationObserver` + multi-tab fallback sentinel (top 30 items, separate `Pinned` / `Recent` baselines in `chrome.storage.session`). Changed idle open tabs auto-reload safely when draft-free (`draftLength === 0` and `attachmentCount === 0`) and queue-free; changed unopened sessions auto-open in the background under 4 anti-thrash guardrails (5-min manual-close suppression, 2-min intentional-close anti-bounce, 60s per-chat cooldown, max 2 opens per cycle). Still prefer `force_refresh: true` in `castor_inspect` whenever you explicitly need the very latest mobile turns on demand.
- **Navigation Throttling & RiskGuard Circuit Breaker:** Background/MCP navigations are serialized (`concurrency = 1`) with `2.5–4.5s` random jitter and dedupe coalescing (human foreground clicks bypass immediately). On `HTTP 429`, auth/consent redirects, `/sorry` CAPTCHAs, region-unavailable routes, or policy redirects, the `5m–15m` backoff breaker trips (`open` -> `half_open` -> `closed` on healthy `200`/navigation), failing fast on new background/MCP navigations and exposing `riskGuard` in `castor.status` / `pnpm castor:cli status`.

### CLI Diagnostics

```bash
pnpm castor:cli status
pnpm castor:cli find "<query>" --limit 20
pnpm castor:cli inspect <chatId> --wait 30
pnpm castor:cli history --limit 20
pnpm castor:cli dump-dom [--chat <id>] [--url <url>]
pnpm castor:cli eval-policy <serverName> <toolName> [rawText]
pnpm castor:cli reload-ext [--delay <ms>]
```

### Common Failure Recovery

| Symptom | Cause | Fix |
|---|---|---|
| `extensionConnected: false` | Extension not loaded, service worker asleep, or no `gemini.google.com` tab | Reload unpacked extension in `chrome://extensions`, open/refresh `https://gemini.google.com`, re-run `pnpm castor:cli status` |
| `Castor risk guard is open` | Rate limit (`429`), auth/region redirect, or CAPTCHA tripped circuit breaker | Run `pnpm castor:cli status` to check `riskGuard.reason` & `remainingMs`; wait out cooldown or resolve redirect in browser |
| `status: "timeout"` on long tasks | Model still generating or executing tools past `wait_timeout_sec` | Poll with `castor_inspect({ chat_id, wait_until_idle_sec: 30 })`; do not re-send `castor_chat` |
| `status: "needs_human_approval"` | Tool matched `ask` or fell through to `defaultDecision: "ask"` | Ask user to approve/deny in browser tab, or test/adjust `policy.json` with `pnpm castor:cli eval-policy` |
| Selector / extraction errors | Gemini Web DOM updated or tab stuck mid-reload | Run `pnpm castor:cli dump-dom --chat <id>` to inspect matched selectors; reload extension and refresh tab |
