import { randomUUID } from "node:crypto";
import http from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import {
  TurnState,
  type AutoApprovedToolLog,
  type PendingApprovalInfo,
  type TurnState as TurnStateType,
} from "@castor/shared";
import { z } from "zod";
import type { CastorBridge } from "./rpcBridge.js";

export type McpTurnStatus =
  | "completed"
  | "dispatched"
  | "needs_human_approval"
  | "timeout"
  | "error";

export interface McpChatToolOutput {
  status: McpTurnStatus;
  chat_id: string;
  url: string;
  title?: string;
  markdown?: string;
  preview_text: string;
  pending_approval?: PendingApprovalInfo;
  auto_approved_tools: AutoApprovedToolLog[];
  dispatch_attempt?: number;
  reconciled_after_reload?: boolean;
  from_cache?: boolean;
  error?: string;
}

export function mapTurnStateToStatus(
  state: TurnStateType,
  options?: { waitForCompletion?: boolean },
): McpTurnStatus {
  switch (state) {
    case TurnState.IDLE:
      return "completed";
    case TurnState.NEEDS_HUMAN_APPROVAL:
      return "needs_human_approval";
    case TurnState.ERROR:
      return "error";
    case TurnState.DISPATCHING:
    case TurnState.STREAMING:
    case TurnState.WAITING_APPROVAL:
    case TurnState.EXECUTING_TOOL:
      return options?.waitForCompletion === false ? "dispatched" : "timeout";
  }
}

export function formatTurnPayload(input: {
  chatId: string;
  url: string;
  title?: string;
  state: TurnStateType;
  previewText: string;
  markdown?: string;
  pendingApproval?: PendingApprovalInfo;
  autoApprovedTools: AutoApprovedToolLog[];
  dispatchAttempt?: number;
  reconciledAfterReload?: boolean;
  fromCache?: boolean;
  error?: string;
  waitForCompletion?: boolean;
}): McpChatToolOutput {
  return {
    status: mapTurnStateToStatus(input.state, {
      waitForCompletion: input.waitForCompletion,
    }),
    chat_id: input.chatId,
    url: input.url,
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.markdown !== undefined ? { markdown: input.markdown } : {}),
    preview_text: input.previewText,
    ...(input.pendingApproval !== undefined
      ? { pending_approval: input.pendingApproval }
      : {}),
    auto_approved_tools: input.autoApprovedTools,
    ...(input.dispatchAttempt !== undefined
      ? { dispatch_attempt: input.dispatchAttempt }
      : {}),
    ...(input.reconciledAfterReload !== undefined
      ? { reconciled_after_reload: input.reconciledAfterReload }
      : {}),
    ...(input.fromCache !== undefined ? { from_cache: input.fromCache } : {}),
    ...(input.error !== undefined ? { error: input.error } : {}),
  };
}

export const CASTOR_MCP_INSTRUCTIONS = [
  "Castor bridges MCP clients to the user's Gemini Web (https://gemini.google.com/) session via a local daemon and Chrome MV3 extension.",
  "",
  "Prerequisites:",
  "- The Castor Chrome MV3 extension must be connected to the local daemon (ws://127.0.0.1:18960) with an active, signed-in https://gemini.google.com/ session.",
  "",
  "Tool Workflow:",
  "1. `castor_find_chats`: Search or list existing Gemini chats across open tabs and history before starting redundant chats.",
  "2. `castor_chat`: Send a prompt to Gemini Web. Omit `chat_id` to start a new chat; provide `chat_id` to continue an existing chat. Set `wait_for_completion: false` for async fire-and-forget callbacks.",
  "3. `castor_inspect`: Poll or resume an active, dispatched, timed-out, or human-approved turn (set `wait_until_idle_sec > 0`, e.g., 30-60).",
  "",
  "Status Handling (`completed`, `dispatched`, `needs_human_approval`, `timeout`, `error`):",
  "- `completed`: Turn finished. Prefer `markdown` (clipboard-extracted) over `preview_text` when both are present.",
  "- `dispatched`: Prompt was accepted asynchronously (`wait_for_completion: false`). Use `castor_inspect` later only if you need the reply.",
  "- `needs_human_approval`: A non-allowlisted Gemini Web tool card requires human action. Do NOT re-send `castor_chat`; surface `pending_approval` to the user to approve or deny in Gemini Web, then call `castor_inspect` with `wait_until_idle_sec` (e.g., 30-60).",
  "- `timeout`: The turn is still running in Gemini Web. Call `castor_inspect` with `wait_until_idle_sec` instead of re-sending `castor_chat` to avoid duplicate prompts.",
  "- `error`: Check `error` for details (for example, disconnected extension or missing Gemini session).",
  "",
  "Policy & Auto-Continue:",
  "- Read-only MCP tool cards matching `policy.json` are auto-approved and recorded in `auto_approved_tools`.",
  "- If Gemini hits web tool-call limits and asks the user to reply \"继续\", Castor automatically replies \"继续\" for up to 5 consecutive rounds before returning `completed`.",
].join("\n");

export function createCastorMcpServer(
  bridge: CastorBridge,
  version = "0.1.0",
): McpServer {
  const server = new McpServer(
    {
      name: "castor-gemini-mcp",
      version,
    },
    {
      instructions: CASTOR_MCP_INSTRUCTIONS,
    },
  );

  server.registerTool(
    "castor_chat",
    {
      title: "Send prompt to Gemini Web",
      description:
        "Send a prompt to Gemini Web (new chat or existing chat_id), automatically approve policy-allowed read-only tool calls, and optionally wait for completion, human approval prompt, error, or timeout (set wait_for_completion=false for async fire-and-forget callbacks).",
      inputSchema: {
        prompt: z.string().min(1).describe("Prompt text to send to Gemini"),
        chat_id: z
          .string()
          .min(1)
          .optional()
          .describe("Existing Gemini chat ID to continue; omit for a new chat"),
        account_index: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe("Optional Google account index (/u/<n>)"),
        wait_timeout_sec: z
          .number()
          .positive()
          .optional()
          .default(90)
          .describe("Maximum seconds to wait for completion (default 90)"),
        wait_for_completion: z
          .boolean()
          .optional()
          .default(true)
          .describe(
            "Wait for the turn to settle before returning (default true). Set false for async fire-and-forget callbacks.",
          ),
        ephemeral: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            "Close/reclaim the Gemini tab after markdown extraction completes while not in foreground (default false).",
          ),
      },
    },
    async ({
      prompt,
      chat_id,
      account_index,
      wait_timeout_sec,
      wait_for_completion,
      ephemeral,
    }) => {
      try {
        const shouldWait = wait_for_completion ?? true;
        const result = await bridge.chat({
          prompt,
          ...(chat_id !== undefined ? { chatId: chat_id } : {}),
          ...(account_index !== undefined
            ? { accountIndex: account_index }
            : {}),
          timeoutMs: Math.round((wait_timeout_sec ?? 90) * 1000),
          waitForCompletion: shouldWait,
          ...(ephemeral !== undefined ? { ephemeral } : {}),
        });

        const payload = formatTurnPayload({
          chatId: result.chatId,
          url: result.url,
          title: result.title,
          state: result.state,
          previewText: result.previewText,
          markdown: result.markdown,
          pendingApproval: result.pendingApproval,
          autoApprovedTools: result.autoApprovedTools,
          error: result.error,
          waitForCompletion: shouldWait,
        });

        return {
          isError: payload.status === "error",
          content: [
            {
              type: "text",
              text: JSON.stringify(payload, null, 2),
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const errorPayload: McpChatToolOutput = {
          status: "error",
          chat_id: chat_id ?? "",
          url: "",
          preview_text: "",
          auto_approved_tools: [],
          error: message,
        };
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify(errorPayload, null, 2),
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    "castor_inspect",
    {
      title: "Inspect Gemini Web chat turn",
      description:
        "Inspect the current state, preview text, markdown, pending tool approval, and auto-approved tool logs of a Gemini Web chat, optionally waiting until idle.",
      inputSchema: {
        chat_id: z.string().min(1).describe("Gemini chat ID to inspect"),
        wait_until_idle_sec: z
          .number()
          .nonnegative()
          .optional()
          .default(0)
          .describe(
            "Optional seconds to wait for the turn to become idle (default 0)",
          ),
        force_refresh: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            "Bypass local cache and force reloading/extracting latest content from Gemini tab (default false)",
          ),
      },
    },
    async ({ chat_id, wait_until_idle_sec, force_refresh }) => {
      try {
        const snapshot = await bridge.inspect({
          chatId: chat_id,
          includeMarkdown: true,
          waitUntilIdleSec: wait_until_idle_sec ?? 0,
          forceRefresh: force_refresh ?? false,
        });

        const payload = formatTurnPayload({
          chatId: snapshot.chatId,
          url: snapshot.url,
          title: snapshot.title,
          state: snapshot.state,
          previewText: snapshot.previewText,
          markdown: snapshot.markdown,
          pendingApproval: snapshot.pendingApproval,
          autoApprovedTools: snapshot.autoApprovedTools,
          dispatchAttempt: snapshot.dispatchAttempt,
          reconciledAfterReload: snapshot.reconciledAfterReload,
          fromCache: snapshot.fromCache,
          error: snapshot.error,
        });

        return {
          isError: payload.status === "error",
          content: [
            {
              type: "text",
              text: JSON.stringify(payload, null, 2),
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const errorPayload: McpChatToolOutput = {
          status: "error",
          chat_id,
          url: "",
          preview_text: "",
          auto_approved_tools: [],
          error: message,
        };
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify(errorPayload, null, 2),
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    "castor_find_chats",
    {
      title: "Find Gemini Web chats",
      description:
        "Search or list Gemini Web chats across open tabs and Gemini history/sidebar.",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe("Optional search query to filter chats"),
        account_index: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe("Optional Google account index (/u/<n>)"),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .default(20)
          .describe("Maximum number of chats to return (default 20)"),
        sync_cloud: z
          .boolean()
          .optional()
          .default(true)
          .describe(
            "Sync with Gemini cloud sidebar/search when extension is connected (default true)",
          ),
      },
    },
    async ({ query, account_index, limit, sync_cloud }) => {
      try {
        const res = await bridge.findChats({
          ...(query !== undefined ? { query } : {}),
          ...(account_index !== undefined
            ? { accountIndex: account_index }
            : {}),
          limit: limit ?? 20,
          syncCloud: sync_cloud ?? true,
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(res, null, 2),
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: message }, null, 2),
            },
          ],
        };
      }
    },
  );

  return server;
}

export async function startStdioMcpServer(
  bridge: CastorBridge,
  version = "0.1.0",
): Promise<McpServer> {
  const server = createCastorMcpServer(bridge, version);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[castor:mcp] Connected via stdio transport");
  return server;
}

export interface HttpMcpServerHandle {
  port: number;
  close: () => Promise<void>;
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) {
    return undefined;
  }
  return JSON.parse(text);
}

export async function startHttpMcpServer(
  bridge: CastorBridge,
  options: { host: string; port: number; version?: string },
): Promise<HttpMcpServerHandle> {
  const version = options.version ?? "0.1.0";
  const streamableTransports = new Map<string, StreamableHTTPServerTransport>();
  const sseTransports = new Map<string, SSEServerTransport>();

  const httpServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(
      req.url ?? "/",
      `http://${req.headers.host ?? `${options.host}:${options.port}`}`,
    );

    if (reqUrl.pathname === "/health" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (reqUrl.pathname === "/mcp") {
      try {
        const sessionId = req.headers["mcp-session-id"];
        const sid = Array.isArray(sessionId) ? sessionId[0] : sessionId;

        if (req.method === "POST") {
          const parsedBody = await readJsonBody(req);
          if (sid && streamableTransports.has(sid)) {
            const transport = streamableTransports.get(sid)!;
            await transport.handleRequest(req, res, parsedBody);
            return;
          }
          if (sid && !streamableTransports.has(sid)) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                error: {
                  code: -32001,
                  message: "Session not found",
                },
                id: null,
              }),
            );
            return;
          }
          if (!sid && isInitializeRequest(parsedBody)) {
            const transport = new StreamableHTTPServerTransport({
              sessionIdGenerator: () => randomUUID(),
              onsessioninitialized: (newSid) => {
                streamableTransports.set(newSid, transport);
              },
            });
            transport.onclose = () => {
              if (transport.sessionId) {
                streamableTransports.delete(transport.sessionId);
              }
            };
            const mcpServer = createCastorMcpServer(bridge, version);
            await mcpServer.connect(transport);
            await transport.handleRequest(req, res, parsedBody);
            return;
          }
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              error: {
                code: -32000,
                message: "Bad Request: No valid session ID provided",
              },
              id: null,
            }),
          );
          return;
        }

        if (req.method === "GET" || req.method === "DELETE") {
          if (sid && !streamableTransports.has(sid)) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                error: {
                  code: -32001,
                  message: "Session not found",
                },
                id: null,
              }),
            );
            return;
          }
          if (!sid) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                error: {
                  code: -32000,
                  message: "Bad Request: Missing mcp-session-id header",
                },
                id: null,
              }),
            );
            return;
          }
          const transport = streamableTransports.get(sid)!;
          await transport.handleRequest(req, res);
          return;
        }
      } catch (err) {
        console.error(
          `[castor:mcp:http] /mcp error: ${err instanceof Error ? err.message : String(err)}`,
        );
        if (!res.headersSent) {
          res.writeHead(500).end("Internal Server Error");
        }
        return;
      }
    }

    if (reqUrl.pathname === "/sse" && req.method === "GET") {
      try {
        const transport = new SSEServerTransport("/messages", res);
        sseTransports.set(transport.sessionId, transport);
        res.on("close", () => {
          sseTransports.delete(transport.sessionId);
        });
        const mcpServer = createCastorMcpServer(bridge, version);
        await mcpServer.connect(transport);
      } catch (err) {
        console.error(
          `[castor:mcp:http] /sse error: ${err instanceof Error ? err.message : String(err)}`,
        );
        if (!res.headersSent) {
          res.writeHead(500).end("Internal Server Error");
        }
      }
      return;
    }

    if (reqUrl.pathname === "/messages" && req.method === "POST") {
      const sid = reqUrl.searchParams.get("sessionId");
      const transport = sid ? sseTransports.get(sid) : undefined;
      if (!transport) {
        res.writeHead(404).end("Unknown SSE sessionId");
        return;
      }
      try {
        const parsedBody = await readJsonBody(req);
        await transport.handlePostMessage(req, res, parsedBody);
      } catch (err) {
        console.error(
          `[castor:mcp:http] /messages error: ${err instanceof Error ? err.message : String(err)}`,
        );
        if (!res.headersSent) {
          res.writeHead(400).end("Invalid POST message");
        }
      }
      return;
    }

    res.writeHead(404).end("Not Found");
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(options.port, options.host, () => {
      httpServer.removeListener("error", reject);
      resolve();
    });
  });

  const addr = httpServer.address();
  const actualPort =
    addr && typeof addr === "object" ? addr.port : options.port;

  console.error(
    `[castor:mcp] HTTP/SSE MCP server listening on http://${options.host}:${actualPort} (/mcp and /sse)`,
  );

  return {
    port: actualPort,
    close: async () => {
      for (const transport of streamableTransports.values()) {
        await transport.close().catch(() => undefined);
      }
      streamableTransports.clear();
      for (const transport of sseTransports.values()) {
        await transport.close().catch(() => undefined);
      }
      sseTransports.clear();
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
    },
  };
}
