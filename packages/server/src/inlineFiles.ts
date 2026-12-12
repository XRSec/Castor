/**
 * Purpose: Safe inline file line slicing, binary filtering, and per-chat SHA-256 dedup cache.
 * Context: Used by @castor/server daemon to inline local code context cleanly into prompts.
 * Exports: InlineFileDedupCache, sliceInlineFile, InlineFileError.
 * Prerequisites: Node >= 22.18 ESM; path safety delegated to ./attachments.js.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  MAX_INLINE_FILES,
  MAX_INLINE_FILES_TOTAL_BYTES,
  MAX_INLINE_FILE_BYTES,
  type InlineFileSpec,
  type InlineFileSummary,
} from "@castor/shared";
import { validateSafeLocalPath } from "./attachments.js";

const MAX_CACHED_CHATS = 100;
const MAX_ENTRIES_PER_CHAT = 200;
const BINARY_PROBE_BYTES = 8192;

export class InlineFileError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "InlineFileError";
    this.code = code;
  }
}

interface CacheEntry {
  sha256: string;
  updatedAt: number;
}

interface PendingSliceCommit {
  sliceKey: string;
  sha256: string;
}

export interface PreparedInlineFiles {
  contextBlock: string;
  summaries: InlineFileSummary[];
  commit: (finalChatId: string) => void;
}

export interface SlicedFileResult {
  realPath: string;
  displayPath: string;
  lang: string;
  slicedContent: string;
  sliceBytes: number;
  sha256: string;
  startLine?: number;
  endLine?: number;
  headerRangeLabel: string;
  sliceKey: string;
}

const FENCE_LANG_MAP: Record<string, string> = {
  ".ts": "ts", ".mts": "ts", ".cts": "ts", ".tsx": "tsx",
  ".js": "js", ".mjs": "js", ".cjs": "js", ".jsx": "jsx",
  ".py": "python", ".rs": "rust", ".go": "go", ".java": "java",
  ".kt": "kotlin", ".kts": "kotlin", ".swift": "swift",
  ".c": "c", ".h": "c", ".cpp": "cpp", ".cc": "cpp", ".hpp": "cpp",
  ".cs": "csharp", ".rb": "ruby", ".php": "php",
  ".json": "json", ".jsonl": "json", ".jsonc": "json",
  ".yaml": "yaml", ".yml": "yaml", ".md": "markdown", ".markdown": "markdown",
  ".sh": "bash", ".bash": "bash", ".zsh": "bash", ".sql": "sql",
  ".css": "css", ".scss": "scss", ".html": "html", ".htm": "html",
  ".xml": "xml", ".toml": "toml", ".vue": "vue", ".svelte": "svelte",
};

function inferCodeFenceLanguage(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();
  return FENCE_LANG_MAP[ext] ?? "text";
}

function resolveDisplayPath(realPath: string, label?: string): string {
  if (label && label.trim().length > 0) {
    return label.trim();
  }
  let cwdReal: string;
  try {
    cwdReal = fs.realpathSync(process.cwd());
  } catch {
    cwdReal = path.resolve(process.cwd());
  }
  const cwdPrefix = cwdReal.endsWith(path.sep)
    ? cwdReal
    : `${cwdReal}${path.sep}`;
  if (realPath === cwdReal || realPath.startsWith(cwdPrefix)) {
    const rel = path.relative(cwdReal, realPath).split(path.sep).join("/");
    if (rel.length > 0) {
      return rel;
    }
  }
  return path.basename(realPath);
}

function splitUtf8Lines(rawText: string): string[] {
  if (rawText.length === 0) {
    return [];
  }
  const lines = rawText.split(/\r?\n/);
  if (rawText.endsWith("\n") && lines.length > 0) {
    lines.pop();
  }
  return lines;
}

export function sliceInlineFile(
  spec: InlineFileSpec,
  options?: { allowedRoots?: string[] },
): SlicedFileResult {
  if (
    spec.startLine !== undefined &&
    spec.endLine !== undefined &&
    spec.startLine > spec.endLine
  ) {
    throw new InlineFileError(
      "INVALID_INLINE_RANGE",
      `startLine (${spec.startLine}) must be <= endLine (${spec.endLine})`,
    );
  }

  const info = validateSafeLocalPath(spec.path, {
    allowedRoots: options?.allowedRoots,
  });
  const buffer = fs.readFileSync(info.realPath);
  const probe = buffer.subarray(0, Math.min(buffer.length, BINARY_PROBE_BYTES));
  if (probe.includes(0)) {
    throw new InlineFileError(
      "INLINE_BINARY_FILE",
      `Binary file cannot be inlined (${info.basename})`,
    );
  }

  const lines = splitUtf8Lines(buffer.toString("utf8"));
  const totalLines = lines.length;
  let slicedContent = "";
  let resolvedStart: number | undefined;
  let resolvedEnd: number | undefined;
  let headerRangeLabel = "lines 0-0";

  if (totalLines > 0) {
    const sStart = spec.startLine ?? 1;
    const sEnd = Math.min(spec.endLine ?? totalLines, totalLines);
    resolvedStart = sStart;
    resolvedEnd = sEnd;
    headerRangeLabel = `lines ${sStart}-${sEnd}`;
    slicedContent =
      sStart <= sEnd ? lines.slice(sStart - 1, sEnd).join("\n") : "";
  }

  const sliceBytes = Buffer.byteLength(slicedContent, "utf8");
  if (sliceBytes > MAX_INLINE_FILE_BYTES) {
    throw new InlineFileError(
      "INLINE_FILE_TOO_LARGE",
      `Inline file slice for ${info.basename} (${sliceBytes} bytes) exceeds limit of ${MAX_INLINE_FILE_BYTES} bytes`,
    );
  }

  const sha256 = crypto
    .createHash("sha256")
    .update(slicedContent, "utf8")
    .digest("hex");

  return {
    realPath: info.realPath,
    displayPath: resolveDisplayPath(info.realPath, spec.label),
    lang: inferCodeFenceLanguage(info.basename),
    slicedContent,
    sliceBytes,
    sha256,
    ...(resolvedStart !== undefined ? { startLine: resolvedStart } : {}),
    ...(resolvedEnd !== undefined ? { endLine: resolvedEnd } : {}),
    headerRangeLabel,
    sliceKey: `${info.realPath}:${spec.startLine ?? 1}-${spec.endLine ?? "EOF"}`,
  };
}

function touchMapEntry<K, V>(map: Map<K, V>, key: K): V | undefined {
  const value = map.get(key);
  if (value !== undefined) {
    map.delete(key);
    map.set(key, value);
  }
  return value;
}

function evictOverflow<K, V>(map: Map<K, V>, maxEntries: number): void {
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    map.delete(oldest);
  }
}

export class InlineFileDedupCache {
  private readonly chats = new Map<string, Map<string, CacheEntry>>();

  private getOrCreateChatEntries(chatId: string): Map<string, CacheEntry> {
    let entries = touchMapEntry(this.chats, chatId);
    if (!entries) {
      entries = new Map<string, CacheEntry>();
      this.chats.set(chatId, entries);
      evictOverflow(this.chats, MAX_CACHED_CHATS);
    }
    return entries;
  }

  private recordEntry(
    entries: Map<string, CacheEntry>,
    sliceKey: string,
    entry: CacheEntry,
  ): void {
    entries.delete(sliceKey);
    entries.set(sliceKey, entry);
    evictOverflow(entries, MAX_ENTRIES_PER_CHAT);
  }

  prepare(
    chatId: string | undefined,
    specs: InlineFileSpec[],
    options?: { allowedRoots?: string[] },
  ): PreparedInlineFiles {
    if (specs.length === 0) {
      return { contextBlock: "", summaries: [], commit: () => undefined };
    }
    if (specs.length > MAX_INLINE_FILES) {
      throw new InlineFileError(
        "INLINE_LIMIT_EXCEEDED",
        `Too many inline files: ${specs.length} exceeds limit of ${MAX_INLINE_FILES}`,
      );
    }

    const existingEntries = chatId ? touchMapEntry(this.chats, chatId) : undefined;
    const blocks: string[] = [];
    const summaries: InlineFileSummary[] = [];
    const pendingCommits: PendingSliceCommit[] = [];
    let totalBytes = 0;

    for (const spec of specs) {
      const sliced = sliceInlineFile(spec, options);
      totalBytes += sliced.sliceBytes;
      if (totalBytes > MAX_INLINE_FILES_TOTAL_BYTES) {
        throw new InlineFileError(
          "INLINE_TOTAL_TOO_LARGE",
          `Total inline files size exceeds limit of ${MAX_INLINE_FILES_TOTAL_BYTES} bytes`,
        );
      }

      const sha12 = sliced.sha256.slice(0, 12);
      const cached = existingEntries
        ? touchMapEntry(existingEntries, sliced.sliceKey)
        : undefined;
      const isDedup = cached !== undefined && cached.sha256 === sliced.sha256;

      if (isDedup) {
        blocks.push(
          `[Unchanged file context omitted: ${sliced.displayPath} (${sliced.headerRangeLabel}, sha256:${sha12}) — already provided earlier in this chat]`,
        );
      } else {
        blocks.push(
          `### File: \`${sliced.displayPath}\` (${sliced.headerRangeLabel}, sha256:${sha12})\n\`\`\`${sliced.lang}\n${sliced.slicedContent}\n\`\`\``,
        );
        pendingCommits.push({ sliceKey: sliced.sliceKey, sha256: sliced.sha256 });
      }

      summaries.push({
        path: sliced.displayPath,
        ...(sliced.startLine !== undefined ? { startLine: sliced.startLine } : {}),
        ...(sliced.endLine !== undefined ? { endLine: sliced.endLine } : {}),
        sha256: sliced.sha256,
        status: isDedup ? "deduplicated" : "inlined",
        bytes: sliced.sliceBytes,
      });
    }

    return {
      contextBlock: blocks.join("\n\n"),
      summaries,
      commit: (finalChatId: string) => {
        if (!finalChatId || pendingCommits.length === 0) {
          return;
        }
        const targetEntries = this.getOrCreateChatEntries(finalChatId);
        const now = Date.now();
        for (const item of pendingCommits) {
          this.recordEntry(targetEntries, item.sliceKey, {
            sha256: item.sha256,
            updatedAt: now,
          });
        }
      },
    };
  }

  migrateChatId(oldChatId: string, newChatId: string): void {
    if (!oldChatId || !newChatId || oldChatId === newChatId) {
      return;
    }
    const oldEntries = this.chats.get(oldChatId);
    if (!oldEntries) {
      return;
    }
    this.chats.delete(oldChatId);
    const targetEntries = this.getOrCreateChatEntries(newChatId);
    for (const [sliceKey, oldEntry] of oldEntries) {
      const existing = targetEntries.get(sliceKey);
      if (!existing || oldEntry.updatedAt >= existing.updatedAt) {
        this.recordEntry(targetEntries, sliceKey, oldEntry);
      }
    }
  }
}
