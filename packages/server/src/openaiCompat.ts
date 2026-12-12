// Purpose: OpenAI-compatible HTTP adapter (/v1/models, /v1/chat/completions) for Castor.
// Context: Mounted on mcpServer.ts HTTP server; delegates execution to CastorBridge.chat.
// Exports: handleOpenAiCompatRequest, resolveOpenAiModelAlias, extractOpenAiPrompt.
// Prerequisites: Connected CastorBridge (LocalDaemonBridge, WsProxyBridge, or ResilientCastorBridge).

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type http from "node:http";
import { TurnState, type CastorChatResult } from "@castor/shared";
import { z } from "zod";
import type { CastorBridge } from "./rpcBridge.js";

const DEFAULT_MODEL_ID = "castor-gemini";
const MODELS_CREATED_AT = Math.floor(Date.now() / 1000);
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const OPENAI_MODEL_LIST = ["castor-gemini", "gemini-fast", "gemini-thinking", "gemini-pro"].map(
  (id) => ({ id, object: "model" as const, created: MODELS_CREATED_AT, owned_by: "castor" as const }),
);

const ContentPartSchema = z.object({ type: z.string(), text: z.string().optional() });
const ChatMessageSchema = z.object({
  role: z.enum(["system", "developer", "user", "assistant", "tool"]),
  content: z.union([z.string(), z.array(ContentPartSchema)]),
});
const ChatCompletionRequestSchema = z.object({
  model: z.string().optional(),
  messages: z.array(ChatMessageSchema).min(1),
  stream: z.boolean().optional().default(false),
  chat_id: z.string().optional(),
  ephemeral: z.boolean().optional(),
  timeout_sec: z.number().finite().positive().optional(),
});

export type OpenAiChatMessage = z.infer<typeof ChatMessageSchema>;
export interface OpenAiModelResolution {
  responseModel: string;
  castorModel?: string;
}

const MODEL_ALIAS_MAP: Record<string, string | undefined> = {
  "castor-gemini": undefined,
  "gemini-auto": undefined,
  auto: undefined,
  "gemini-fast": "Fast",
  fast: "Fast",
  flash: "Fast",
  "gemini-thinking": "Thinking",
  thinking: "Thinking",
  "gemini-pro": "Pro",
  pro: "Pro",
};

export function resolveOpenAiModelAlias(rawModel?: string): OpenAiModelResolution {
  const trimmed = rawModel?.trim() ?? "";
  if (!trimmed) return { responseModel: DEFAULT_MODEL_ID };
  const lower = trimmed.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(MODEL_ALIAS_MAP, lower)) {
    const castorModel = MODEL_ALIAS_MAP[lower];
    return castorModel ? { responseModel: trimmed, castorModel } : { responseModel: trimmed };
  }
  return { responseModel: trimmed, castorModel: trimmed };
}

function extractMessageText(content: OpenAiChatMessage["content"]): string {
  if (typeof content === "string") return content;
  return content
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n");
}

function formatRoleHeader(role: OpenAiChatMessage["role"]): string {
  return `[${role.charAt(0).toUpperCase()}${role.slice(1)}]`;
}

export function extractOpenAiPrompt(
  messages: OpenAiChatMessage[],
  chatId?: string,
): { ok: true; prompt: string } | { ok: false; message: string } {
  if (chatId) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (!msg || msg.role !== "user") continue;
      const text = extractMessageText(msg.content);
      if (text.trim().length > 0) return { ok: true, prompt: text };
    }
    return {
      ok: false,
      message: "Continuation request with chat_id requires a non-empty user message.",
    };
  }
  if (messages.length === 1 && messages[0]?.role === "user") {
    const text = extractMessageText(messages[0].content);
    return text.trim().length > 0
      ? { ok: true, prompt: text }
      : { ok: false, message: "Prompt must not be empty." };
  }
  const formatted = messages
    .map((msg) => {
      const text = extractMessageText(msg.content).trim();
      return text.length > 0 ? `${formatRoleHeader(msg.role)}\n${text}` : "";
    })
    .filter((part) => part.length > 0)
    .join("\n\n");
  return formatted
    ? { ok: true, prompt: formatted }
    : { ok: false, message: "Messages produced an empty prompt." };
}

function buildCorsHeaders(isPreflight = false): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Expose-Headers": "X-Castor-Chat-Id, X-Castor-Chat-Url, X-Castor-Active-Model",
  };
  if (isPreflight) {
    headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
    headers["Access-Control-Allow-Headers"] =
      "Authorization, Content-Type, X-Castor-Chat-Id, X-Castor-Ephemeral";
  }
  return headers;
}

function sendJsonResponse(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): void {
  res.writeHead(status, {
    ...buildCorsHeaders(false),
    "Content-Type": "application/json; charset=utf-8",
    ...(extraHeaders ?? {}),
  });
  res.end(JSON.stringify(payload));
}

function sendOpenAiError(
  res: http.ServerResponse,
  status: number,
  message: string,
  type: string,
  code: string,
  extra?: { chat_id?: string; url?: string },
  extraHeaders?: Record<string, string>,
): void {
  sendJsonResponse(res, status, { error: { message, type, code, ...extra } }, extraHeaders);
}

function getHeaderString(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isAuthorizedRequest(req: http.IncomingMessage, apiKey?: string): boolean {
  if (!apiKey) return true;
  const authHeader = getHeaderString(req.headers.authorization);
  const provided = authHeader?.match(/^Bearer\s+(\S.*)$/i)?.[1]?.trim();
  if (!provided) return false;
  const providedDigest = createHash("sha256").update(provided, "utf8").digest();
  const expectedDigest = createHash("sha256").update(apiKey, "utf8").digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

async function readJsonBodySafe(
  req: http.IncomingMessage,
): Promise<{ ok: true; data: unknown } | { ok: false; status: number; message: string }> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      return { ok: false, status: 413, message: "Request body too large." };
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) {
    return { ok: false, status: 400, message: "Request body must be non-empty JSON." };
  }
  try {
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, message: "Invalid JSON in request body." };
  }
}

function resolveEphemeralOption(
  req: http.IncomingMessage,
  bodyEphemeral?: boolean,
): boolean | undefined {
  const headerVal = getHeaderString(req.headers["x-castor-ephemeral"])?.toLowerCase();
  if (headerVal === "true" || headerVal === "1") return true;
  if (headerVal === "false" || headerVal === "0") return false;
  return bodyEphemeral;
}

function buildCastorResponseHeaders(result: CastorChatResult): Record<string, string> {
  const headers: Record<string, string> = {};
  if (result.chatId) headers["X-Castor-Chat-Id"] = result.chatId;
  if (result.url) headers["X-Castor-Chat-Url"] = result.url;
  if (result.activeModel) headers["X-Castor-Active-Model"] = result.activeModel;
  return headers;
}

function estimateTokens(text: string): number {
  return text.length > 0 ? Math.ceil(text.length / 4) : 0;
}

function sendCompletionJson(
  res: http.ServerResponse,
  prompt: string,
  content: string,
  responseModel: string,
  castorHeaders: Record<string, string>,
): void {
  const promptTokens = estimateTokens(prompt);
  const completionTokens = estimateTokens(content);
  sendJsonResponse(
    res,
    200,
    {
      id: `chatcmpl-${randomUUID()}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: responseModel,
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    },
    castorHeaders,
  );
}

function sendCompletionSse(
  res: http.ServerResponse,
  content: string,
  responseModel: string,
  castorHeaders: Record<string, string>,
): void {
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  res.writeHead(200, {
    ...buildCorsHeaders(false),
    ...castorHeaders,
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  const base = { id, object: "chat.completion.chunk", created, model: responseModel };
  const writeFrame = (delta: Record<string, unknown>, finishReason: string | null) => {
    res.write(
      `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`,
    );
  };
  writeFrame({ role: "assistant", content: "" }, null);
  if (content.length > 0) writeFrame({ content }, null);
  writeFrame({}, "stop");
  res.write("data: [DONE]\n\n");
  res.end();
}

function sendTurnError(
  res: http.ServerResponse,
  result: CastorChatResult,
  castorHeaders: Record<string, string>,
): void {
  const meta = { chat_id: result.chatId, url: result.url };
  if (result.state === TurnState.NEEDS_HUMAN_APPROVAL) {
    const msg =
      "Gemini Web requires human approval for a tool call. Do NOT blindly resend this request; approve or deny in Gemini Web and inspect/continue with chat_id.";
    sendOpenAiError(res, 409, msg, "conflict_error", "needs_human_approval", meta, castorHeaders);
    return;
  }
  const isErr = result.state === TurnState.ERROR;
  const msg = isErr
    ? result.error || "Gemini turn failed"
    : "Gemini turn timed out while still running. Do NOT blindly resend this request to avoid duplicate prompts; inspect or continue later with chat_id.";
  sendOpenAiError(
    res,
    isErr ? 502 : 504,
    msg,
    isErr ? "upstream_error" : "timeout_error",
    isErr ? "castor_upstream_error" : "turn_timeout",
    meta,
    castorHeaders,
  );
}

interface ParsedChatRequest {
  body: z.infer<typeof ChatCompletionRequestSchema>;
  chatId?: string;
  prompt: string;
}

async function parseChatCompletionRequest(
  req: http.IncomingMessage,
): Promise<{ ok: true; value: ParsedChatRequest } | { ok: false; status: number; message: string }> {
  const rawBody = await readJsonBodySafe(req);
  if (!rawBody.ok) return rawBody;
  const parsed = ChatCompletionRequestSchema.safeParse(rawBody.data);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      message: parsed.error.issues.map((i) => i.message).join("; ") || "Invalid request body",
    };
  }
  const body = parsed.data;
  const chatId = getHeaderString(req.headers["x-castor-chat-id"]) ?? (body.chat_id?.trim() || undefined);
  const promptResult = extractOpenAiPrompt(body.messages, chatId);
  if (!promptResult.ok) return { ok: false, status: 400, message: promptResult.message };
  return { ok: true, value: { body, chatId, prompt: promptResult.prompt } };
}

async function handleChatCompletions(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  bridge: CastorBridge,
): Promise<void> {
  const parsed = await parseChatCompletionRequest(req);
  if (!parsed.ok) {
    sendOpenAiError(res, parsed.status, parsed.message, "invalid_request_error", "invalid_request");
    return;
  }
  const { body, chatId, prompt } = parsed.value;
  const { responseModel, castorModel } = resolveOpenAiModelAlias(body.model);
  const ephemeral = resolveEphemeralOption(req, body.ephemeral);
  const timeoutSec = body.timeout_sec;

  let result: CastorChatResult;
  try {
    result = await bridge.chat({
      prompt,
      ...(chatId !== undefined ? { chatId } : { newChat: true }),
      ...(castorModel !== undefined ? { model: castorModel } : {}),
      ...(ephemeral !== undefined ? { ephemeral } : {}),
      waitForCompletion: true,
      timeoutMs: Math.round((timeoutSec ?? 90) * 1000),
      timeoutExplicit: timeoutSec !== undefined,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    sendOpenAiError(res, 502, msg, "upstream_error", "castor_upstream_error");
    return;
  }

  const castorHeaders = buildCastorResponseHeaders(result);
  if (result.state !== TurnState.IDLE) {
    sendTurnError(res, result, castorHeaders);
    return;
  }
  const content =
    result.markdown && result.markdown.length > 0 ? result.markdown : result.previewText;
  if (body.stream) {
    sendCompletionSse(res, content, responseModel, castorHeaders);
  } else {
    sendCompletionJson(res, prompt, content, responseModel, castorHeaders);
  }
}

export async function handleOpenAiCompatRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  reqUrl: URL,
  bridge: CastorBridge,
  options?: { apiKey?: string },
): Promise<boolean> {
  if (reqUrl.pathname !== "/v1" && !reqUrl.pathname.startsWith("/v1/")) return false;
  if (req.method === "OPTIONS") {
    res.writeHead(204, buildCorsHeaders(true));
    res.end();
    return true;
  }
  if (!isAuthorizedRequest(req, options?.apiKey)) {
    sendOpenAiError(res, 401, "Invalid or missing API key.", "authentication_error", "invalid_api_key");
    return true;
  }
  if (reqUrl.pathname === "/v1/models" && req.method === "GET") {
    sendJsonResponse(res, 200, { object: "list", data: OPENAI_MODEL_LIST });
    return true;
  }
  if (reqUrl.pathname === "/v1/chat/completions" && req.method === "POST") {
    await handleChatCompletions(req, res, bridge);
    return true;
  }
  const notFoundMsg = `Unknown endpoint: ${req.method ?? "GET"} ${reqUrl.pathname}`;
  sendOpenAiError(res, 404, notFoundMsg, "invalid_request_error", "not_found");
  return true;
}
