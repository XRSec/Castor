import fs from "node:fs";
import path from "node:path";
import {
  ChatHistoryEntrySchema,
  MAX_CHAT_HISTORY_ENTRIES,
  type ChatHistoryEntry,
  type ChatSummary,
} from "@castor/shared";
import { z } from "zod";

const ChatHistoryFileSchema = z.object({
  version: z.literal(1),
  entries: z.array(ChatHistoryEntrySchema),
});

export const DEFAULT_RENAME_MAX_ATTEMPTS = 5;
export const DEFAULT_RENAME_BASE_DELAY_MS = 20;

export interface AtomicRenameRetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  renameFn?: (oldPath: string, newPath: string) => void;
  sleepFn?: (ms: number) => void;
}

function defaultSleepSync(ms: number): void {
  if (ms <= 0) {
    return;
  }
  if (
    typeof SharedArrayBuffer !== "undefined" &&
    typeof Atomics !== "undefined"
  ) {
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      return;
    } catch {
      // Fallback if Atomics.wait is disallowed on the current thread
    }
  }
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    // Bounded synchronous fallback when SharedArrayBuffer is unavailable
  }
}

function isRetryableRenameError(err: unknown): boolean {
  if (err === null || typeof err !== "object" || !("code" in err)) {
    return false;
  }
  const code = (err as { code?: unknown }).code;
  return code === "EPERM" || code === "EBUSY";
}

export function renameSyncWithRetry(
  oldPath: string,
  newPath: string,
  options?: AtomicRenameRetryOptions,
): void {
  const maxAttempts = Math.max(
    1,
    Math.floor(options?.maxAttempts ?? DEFAULT_RENAME_MAX_ATTEMPTS),
  );
  const baseDelayMs = Math.max(
    0,
    options?.baseDelayMs ?? DEFAULT_RENAME_BASE_DELAY_MS,
  );
  const renameFn = options?.renameFn ?? fs.renameSync;
  const sleepFn = options?.sleepFn ?? defaultSleepSync;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      renameFn(oldPath, newPath);
      return;
    } catch (err) {
      if (!isRetryableRenameError(err) || attempt >= maxAttempts) {
        throw err;
      }
      sleepFn(baseDelayMs * 2 ** (attempt - 1));
    }
  }
}

export interface UpsertChatHistoryInput {
  chatId: string;
  title?: string;
  url: string;
  updatedAt?: number;
  lastPromptPreview?: string;
}

function isPendingChatId(chatId: string): boolean {
  const trimmed = chatId.trim();
  return (
    !trimmed ||
    trimmed === "pending" ||
    trimmed.startsWith("pending:") ||
    trimmed.startsWith("pending-")
  );
}

function cleanTitle(rawTitle: string | undefined): string | undefined {
  if (!rawTitle) {
    return undefined;
  }
  const cleaned = rawTitle.replace(/\s*-\s*Google Gemini$/i, "").trim();
  if (!cleaned || /^Google Gemini$/i.test(cleaned)) {
    return undefined;
  }
  return cleaned;
}

function isGenericOrFallbackTitle(
  title: string | undefined,
  chatId: string,
): boolean {
  if (!title) {
    return true;
  }
  const trimmed = title.trim();
  if (!trimmed || /^Google Gemini$/i.test(trimmed)) {
    return true;
  }
  return trimmed === `Gemini Chat (${chatId})`;
}

export class ChatHistoryStore {
  private readonly filePath: string;
  private readonly maxEntries: number;
  private readonly renameOptions?: AtomicRenameRetryOptions;
  private entries: ChatHistoryEntry[] = [];

  constructor(
    filePath: string,
    maxEntries = MAX_CHAT_HISTORY_ENTRIES,
    renameOptions?: AtomicRenameRetryOptions,
  ) {
    this.filePath = path.resolve(filePath);
    this.maxEntries = Math.max(1, maxEntries);
    this.renameOptions = renameOptions;
    this.load();
  }

  getFilePath(): string {
    return this.filePath;
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) {
        this.entries = [];
        return;
      }
      const raw = fs.readFileSync(this.filePath, "utf8");
      if (!raw.trim()) {
        this.entries = [];
        return;
      }
      const parsedJson = JSON.parse(raw) as unknown;
      const parsed = ChatHistoryFileSchema.safeParse(parsedJson);
      if (!parsed.success) {
        console.error(
          `[castor:history] Invalid history file format at ${this.filePath}: ${parsed.error.message}`,
        );
        this.entries = [];
        return;
      }
      this.entries = parsed.data.entries
        .filter((entry) => !isPendingChatId(entry.chatId))
        .slice(0, this.maxEntries);
    } catch (err) {
      console.error(
        `[castor:history] Failed to load history from ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
      this.entries = [];
    }
  }

  private persist(): void {
    const dir = path.dirname(this.filePath);
    const tmpPath = path.join(
      dir,
      `.${path.basename(this.filePath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    try {
      fs.mkdirSync(dir, { recursive: true });
      const payload = JSON.stringify(
        { version: 1, entries: this.entries },
        null,
        2,
      );
      fs.writeFileSync(tmpPath, `${payload}\n`, "utf8");
      renameSyncWithRetry(tmpPath, this.filePath, this.renameOptions);
    } catch (err) {
      console.error(
        `[castor:history] Failed to persist history to ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
      try {
        if (fs.existsSync(tmpPath)) {
          fs.rmSync(tmpPath, { force: true });
        }
      } catch {
        // ignore temp cleanup failure
      }
    }
  }

  private upsertInMemory(
    input: UpsertChatHistoryInput,
  ): ChatHistoryEntry | undefined {
    const chatId = input.chatId.trim();
    if (isPendingChatId(chatId)) {
      return undefined;
    }

    const existingIdx = this.entries.findIndex((e) => e.chatId === chatId);
    const existing = existingIdx >= 0 ? this.entries[existingIdx] : undefined;

    const rawPreview = input.lastPromptPreview?.trim();
    const lastPromptPreview =
      rawPreview && rawPreview.length > 0
        ? rawPreview
        : existing?.lastPromptPreview;

    const cleaned = cleanTitle(input.title);
    let resolvedTitle: string;
    if (cleaned) {
      resolvedTitle = cleaned;
    } else if (
      existing &&
      !isGenericOrFallbackTitle(existing.title, chatId)
    ) {
      resolvedTitle = existing.title;
    } else if (lastPromptPreview && lastPromptPreview.length > 0) {
      resolvedTitle = lastPromptPreview.slice(0, 60);
    } else {
      resolvedTitle = `Gemini Chat (${chatId})`;
    }

    const trimmedUrl = input.url.trim();
    const resolvedUrl =
      trimmedUrl.length > 0
        ? trimmedUrl
        : (existing?.url ?? `https://gemini.google.com/app/${chatId}`);

    const updated: ChatHistoryEntry = {
      chatId,
      title: resolvedTitle,
      url: resolvedUrl,
      updatedAt: input.updatedAt ?? Date.now(),
      ...(lastPromptPreview !== undefined ? { lastPromptPreview } : {}),
    };

    if (existingIdx >= 0) {
      this.entries.splice(existingIdx, 1);
    }
    this.entries.unshift(updated);
    if (this.entries.length > this.maxEntries) {
      this.entries = this.entries.slice(0, this.maxEntries);
    }

    return updated;
  }

  upsert(input: UpsertChatHistoryInput): ChatHistoryEntry | undefined {
    const updated = this.upsertInMemory(input);
    if (updated) {
      this.persist();
    }
    return updated;
  }

  upsertMany(inputs: UpsertChatHistoryInput[]): ChatHistoryEntry[] {
    const upserted: ChatHistoryEntry[] = [];
    for (let i = inputs.length - 1; i >= 0; i -= 1) {
      const entry = inputs[i];
      if (!entry) {
        continue;
      }
      const res = this.upsertInMemory(entry);
      if (res) {
        upserted.unshift(res);
      }
    }
    if (upserted.length > 0) {
      this.persist();
    }
    return upserted;
  }

  list(limit = this.maxEntries): ChatHistoryEntry[] {
    if (limit <= 0) {
      return [];
    }
    return this.entries.slice(0, limit).map((e) => ({ ...e }));
  }

  find(query?: string, limit = 20): ChatSummary[] {
    if (limit <= 0) {
      return [];
    }
    const needle = query?.trim().toLowerCase() ?? "";
    const matched = needle
      ? this.entries.filter((entry) => {
          return (
            entry.title.toLowerCase().includes(needle) ||
            entry.chatId.toLowerCase().includes(needle) ||
            entry.url.toLowerCase().includes(needle) ||
            (entry.lastPromptPreview?.toLowerCase().includes(needle) ?? false)
          );
        })
      : this.entries;

    return matched.slice(0, limit).map((entry) => ({
      chatId: entry.chatId,
      title: entry.title,
      url: entry.url,
      ...(entry.lastPromptPreview ? { snippet: entry.lastPromptPreview } : {}),
      updatedAtText: new Date(entry.updatedAt).toISOString(),
    }));
  }
}
