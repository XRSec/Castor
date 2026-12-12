/**
 * Purpose: Pure TypeScript parser for Google batchexecute sidebar conversation payloads.
 * Context: Used by mainWorld network hooks to extract chat summaries without DOM/window dependencies.
 * Exports/Usage: Exports MAX_BATCHEXECUTE_PARSE_BYTES and parseBatchexecuteSidebarChats(rawText).
 * Prerequisites: None (pure string/JSON parsing; conforms to SidebarNetworkChatItem contract).
 */
import type { SidebarNetworkChatItem } from "../shared/messages.js";

export const MAX_BATCHEXECUTE_PARSE_BYTES = 2 * 1024 * 1024;

const CHAT_ID_RE = /^c_([a-f0-9]{12,32})$/i;
const INTERNAL_ID_RE = /^(?:c|r|rc|m|b)_[a-f0-9]{8,}$/i;
const BARE_HEX_RE = /^[a-f0-9]{8,}$/i;
const URL_LIKE_RE = /^(?:https?:\/\/|www\.|\/app(?:\/|$)|\/u\/\d+\/app)/i;
const RESOURCE_PATH_RE = /^(?:models|projects|locations)\//i;
const DIGITS_ONLY_RE = /^\d+$/;
const LOCALE_RE = /^[a-z]{2}(?:-[A-Z]{2})?$/;
const OPAQUE_TOKEN_RE = /^[A-Za-z0-9+/_-]{24,}={0,2}$/;

const MIN_EPOCH_SEC = 1_577_836_800; // 2020-01-01T00:00:00Z
const MAX_EPOCH_SEC = 4_102_444_800; // 2100-01-01T00:00:00Z
const MIN_EPOCH_MS = 1_577_836_800_000;
const MAX_EPOCH_MS = 4_102_444_800_000;

interface TitleCandidate {
  value: string;
  score: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripAntiXssiPrefix(rawText: string): string {
  const trimmed = rawText.trimStart();
  if (trimmed.startsWith(")]}'")) {
    return trimmed.slice(4).replace(/^\s+/, "");
  }
  return trimmed;
}

function findBalancedJsonEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "[" || ch === "{") {
      depth += 1;
    } else if (ch === "]" || ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return i + 1;
      }
      if (depth < 0) {
        return -1;
      }
    }
  }
  return -1;
}

function parseOuterFrames(rawText: string): unknown[] {
  const body = stripAntiXssiPrefix(rawText);
  if (!body) {
    return [];
  }

  if (body.startsWith("[")) {
    try {
      return [JSON.parse(body)];
    } catch {
      // Fall through to multi-chunk scanning.
    }
  }

  const frames: unknown[] = [];
  let pos = 0;
  while (pos < body.length) {
    while (pos < body.length && /\s/.test(body[pos]!)) {
      pos += 1;
    }
    if (pos >= body.length) {
      break;
    }

    const lineEnd = body.indexOf("\n", pos);
    const line = (lineEnd === -1 ? body.slice(pos) : body.slice(pos, lineEnd)).trim();
    if (DIGITS_ONLY_RE.test(line)) {
      pos = lineEnd === -1 ? body.length : lineEnd + 1;
      continue;
    }

    const ch = body[pos]!;
    if (ch === "[" || ch === "{") {
      const end = findBalancedJsonEnd(body, pos);
      if (end !== -1) {
        try {
          frames.push(JSON.parse(body.slice(pos, end)));
        } catch {
          // Ignore malformed chunk and keep scanning remaining frames.
        }
        pos = end;
        continue;
      }
    }

    pos = lineEnd === -1 ? body.length : lineEnd + 1;
  }

  return frames;
}

function collectWrbPayloads(node: unknown, out: unknown[], depth = 0): void {
  if (depth > 20 || !Array.isArray(node)) {
    return;
  }
  if (node[0] === "wrb.fr" && typeof node[1] === "string") {
    const rawPayload = node[2];
    if (typeof rawPayload === "string" && rawPayload.length > 0) {
      try {
        out.push(JSON.parse(rawPayload));
      } catch {
        // Ignore malformed inner wrb.fr JSON payload.
      }
    } else if (rawPayload !== null && typeof rawPayload === "object") {
      out.push(rawPayload);
    }
    return;
  }
  for (const item of node) {
    if (Array.isArray(item)) {
      collectWrbPayloads(item, out, depth + 1);
    }
  }
}

function isDisqualifiedTitle(text: string): boolean {
  if (!text || text.length > 300) {
    return true;
  }
  if (
    INTERNAL_ID_RE.test(text) ||
    BARE_HEX_RE.test(text) ||
    URL_LIKE_RE.test(text) ||
    RESOURCE_PATH_RE.test(text) ||
    DIGITS_ONLY_RE.test(text)
  ) {
    return true;
  }
  if (OPAQUE_TOKEN_RE.test(text) && /\d/.test(text) && /[a-z]/.test(text)) {
    return true;
  }
  return false;
}

function scoreTitleCandidate(text: string, indexBonus: number): number {
  let score = indexBonus;
  if (/\s/.test(text)) {
    score += 30;
  }
  if (/[^\x00-\x7F]/.test(text)) {
    score += 25;
  }
  if (text.length >= 4 && !LOCALE_RE.test(text)) {
    score += 15;
  }
  if (LOCALE_RE.test(text)) {
    score -= 20;
  }
  return score + Math.min(text.length, 40) * 0.1;
}

function pickBestTitle(candidates: TitleCandidate[]): string {
  if (candidates.length === 0) {
    return "";
  }
  let best = candidates[0]!;
  for (let i = 1; i < candidates.length; i += 1) {
    if (candidates[i]!.score > best.score) {
      best = candidates[i]!;
    }
  }
  return best.value;
}

function parseTimestampValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value >= MIN_EPOCH_MS && value <= MAX_EPOCH_MS) {
      return Math.floor(value);
    }
    if (value >= MIN_EPOCH_SEC && value <= MAX_EPOCH_SEC) {
      return Math.floor(value * 1000);
    }
    return undefined;
  }
  if (
    Array.isArray(value) &&
    value.length >= 2 &&
    typeof value[0] === "number" &&
    typeof value[1] === "number" &&
    Number.isFinite(value[0]) &&
    Number.isFinite(value[1]) &&
    value[0] >= MIN_EPOCH_SEC &&
    value[0] <= MAX_EPOCH_SEC &&
    value[1] >= 0 &&
    value[1] < 1_000_000_000
  ) {
    return Math.floor(value[0] * 1000 + value[1] / 1_000_000);
  }
  return undefined;
}

function extractChatIdFromRecord(record: Record<string, unknown>): string | undefined {
  for (const value of Object.values(record)) {
    if (typeof value === "string") {
      const match = CHAT_ID_RE.exec(value.trim());
      if (match?.[1]) {
        return match[1];
      }
    }
  }
  return undefined;
}

function extractFromRecord(record: Record<string, unknown>): SidebarNetworkChatItem | null {
  const chatId = extractChatIdFromRecord(record);
  if (!chatId) {
    return null;
  }

  const candidates: TitleCandidate[] = [];
  for (const [key, val] of Object.entries(record)) {
    if (typeof val !== "string") {
      continue;
    }
    const trimmed = val.replace(/\s+/g, " ").trim();
    if (isDisqualifiedTitle(trimmed)) {
      continue;
    }
    const keyBonus = /^(?:title|name|label|subject|summary)$/i.test(key) ? 50 : 0;
    candidates.push({ value: trimmed, score: scoreTitleCandidate(trimmed, keyBonus) });
  }

  let updatedAtMs: number | undefined;
  for (const [key, val] of Object.entries(record)) {
    const parsedTs = parseTimestampValue(val);
    if (parsedTs === undefined) {
      continue;
    }
    const isUpdatedKey = /update|modified|last/i.test(key);
    if (updatedAtMs === undefined || isUpdatedKey || parsedTs > updatedAtMs) {
      updatedAtMs = parsedTs;
      if (isUpdatedKey) {
        break;
      }
    }
  }

  let isPinned: boolean | undefined;
  if (typeof record.isPinned === "boolean") {
    isPinned = record.isPinned;
  } else if (typeof record.pinned === "boolean") {
    isPinned = record.pinned;
  }

  return {
    chatId,
    title: pickBestTitle(candidates),
    order: 0,
    ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
    ...(isPinned !== undefined ? { isPinned } : {}),
  };
}

function extractChatIdFromTuple(tuple: unknown[]): string | undefined {
  for (const element of tuple) {
    if (typeof element === "string") {
      const match = CHAT_ID_RE.exec(element.trim());
      if (match?.[1]) {
        return match[1];
      }
    }
  }
  return undefined;
}

function extractMetadataFromTuple(tuple: unknown[]): {
  candidates: TitleCandidate[];
  updatedAtMs?: number;
  isPinned?: boolean;
} {
  const candidates: TitleCandidate[] = [];
  let updatedAtMs: number | undefined;
  const tupleBooleans: boolean[] = [];
  let nestedPin: boolean | undefined;

  for (let i = 0; i < tuple.length; i += 1) {
    const el = tuple[i];
    if (typeof el === "string") {
      const trimmed = el.replace(/\s+/g, " ").trim();
      if (!isDisqualifiedTitle(trimmed)) {
        candidates.push({ value: trimmed, score: scoreTitleCandidate(trimmed, i === 1 ? 10 : 0) });
      }
      continue;
    }
    const ts = parseTimestampValue(el);
    if (ts !== undefined) {
      if (updatedAtMs === undefined || ts > updatedAtMs) {
        updatedAtMs = ts;
      }
      continue;
    }
    if (typeof el === "boolean" && i >= 2) {
      tupleBooleans.push(el);
      continue;
    }
    if (isPlainRecord(el)) {
      if (typeof el.isPinned === "boolean") {
        nestedPin = el.isPinned;
      } else if (typeof el.pinned === "boolean") {
        nestedPin = el.pinned;
      }
    }
  }

  const isPinned =
    nestedPin !== undefined
      ? nestedPin
      : tupleBooleans.length === 1
        ? tupleBooleans[0]
        : undefined;

  return {
    candidates,
    ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
    ...(isPinned !== undefined ? { isPinned } : {}),
  };
}

function extractFromTuple(tuple: unknown[]): SidebarNetworkChatItem | null {
  const chatId = extractChatIdFromTuple(tuple);
  if (!chatId) {
    return null;
  }
  const meta = extractMetadataFromTuple(tuple);
  return {
    chatId,
    title: pickBestTitle(meta.candidates),
    order: 0,
    ...(meta.updatedAtMs !== undefined ? { updatedAtMs: meta.updatedAtMs } : {}),
    ...(meta.isPinned !== undefined ? { isPinned: meta.isPinned } : {}),
  };
}

function scanInnerStructure(
  node: unknown,
  results: SidebarNetworkChatItem[],
  depth = 0,
): void {
  if (depth > 32 || node === null || typeof node !== "object") {
    return;
  }

  if (Array.isArray(node)) {
    const item = extractFromTuple(node);
    if (item) {
      results.push(item);
      return;
    }
    for (const child of node) {
      scanInnerStructure(child, results, depth + 1);
    }
    return;
  }

  const record = node as Record<string, unknown>;
  const item = extractFromRecord(record);
  if (item) {
    results.push(item);
    return;
  }
  for (const val of Object.values(record)) {
    scanInnerStructure(val, results, depth + 1);
  }
}

function mergeChatItem(
  existing: SidebarNetworkChatItem,
  incoming: SidebarNetworkChatItem,
): void {
  if (!existing.title && incoming.title) {
    existing.title = incoming.title;
  }
  if (incoming.updatedAtMs !== undefined) {
    existing.updatedAtMs =
      existing.updatedAtMs !== undefined
        ? Math.max(existing.updatedAtMs, incoming.updatedAtMs)
        : incoming.updatedAtMs;
  }
  if (existing.isPinned === undefined && incoming.isPinned !== undefined) {
    existing.isPinned = incoming.isPinned;
  } else if (incoming.isPinned === true) {
    existing.isPinned = true;
  }
}

export function parseBatchexecuteSidebarChats(
  rawText: string,
): SidebarNetworkChatItem[] {
  if (
    typeof rawText !== "string" ||
    rawText.length === 0 ||
    rawText.length > MAX_BATCHEXECUTE_PARSE_BYTES
  ) {
    return [];
  }

  const outerFrames = parseOuterFrames(rawText);
  if (outerFrames.length === 0) {
    return [];
  }

  const wrbPayloads: unknown[] = [];
  for (const frame of outerFrames) {
    collectWrbPayloads(frame, wrbPayloads);
  }
  if (wrbPayloads.length === 0) {
    return [];
  }

  const extracted: SidebarNetworkChatItem[] = [];
  for (const payload of wrbPayloads) {
    scanInnerStructure(payload, extracted);
  }

  const deduped = new Map<string, SidebarNetworkChatItem>();
  for (const item of extracted) {
    const existing = deduped.get(item.chatId);
    if (existing) {
      mergeChatItem(existing, item);
    } else {
      deduped.set(item.chatId, {
        ...item,
        order: deduped.size,
      });
    }
  }

  return Array.from(deduped.values());
}
