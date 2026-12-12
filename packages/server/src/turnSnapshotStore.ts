/**
 * Purpose: Disk-backed persistence store for terminal Castor TurnSnapshot entries (.castor-snapshots.json).
 * Context: Survives daemon restarts and closed browser tabs so castor_inspect(forceRefresh=false) remains lossless.
 * Exports/Usage: TurnSnapshotStore, TurnSnapshotStoreOptions.
 * Prerequisites: @castor/shared (MAX_TURN_SNAPSHOT_ENTRIES, MAX_TURN_SNAPSHOT_TEXT_BYTES, TurnSnapshotSchema, TurnState).
 */

import fs from "node:fs";
import path from "node:path";
import {
  MAX_TURN_SNAPSHOT_ENTRIES,
  MAX_TURN_SNAPSHOT_TEXT_BYTES,
  TurnSnapshotSchema,
  TurnState,
  type TurnSnapshot,
} from "@castor/shared";
import { z } from "zod";
import {
  renameSyncWithRetry,
  type AtomicRenameRetryOptions,
} from "./chatHistoryStore.js";

const TurnSnapshotFileSchema = z.object({
  version: z.literal(1),
  snapshots: z.array(TurnSnapshotSchema),
});

export interface TurnSnapshotStoreOptions {
  maxEntries?: number;
  maxTextBytes?: number;
  renameOptions?: AtomicRenameRetryOptions;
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

function isTerminalPersistState(state: TurnSnapshot["state"]): boolean {
  return state === TurnState.IDLE || state === TurnState.ERROR;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) {
    return "";
  }
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = (low + high + 1) >>> 1;
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  if (low > 0) {
    const code = text.charCodeAt(low - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      low -= 1;
    }
  }
  return text.slice(0, low);
}

function sanitizeSnapshot(
  snapshot: TurnSnapshot,
  maxTextBytes: number,
): TurnSnapshot | undefined {
  const chatId = snapshot.chatId.trim();
  if (isPendingChatId(chatId) || !isTerminalPersistState(snapshot.state)) {
    return undefined;
  }

  const sanitized: TurnSnapshot = {
    chatId,
    url: snapshot.url,
    ...(snapshot.title !== undefined ? { title: snapshot.title } : {}),
    state: snapshot.state,
    previewText: truncateUtf8(snapshot.previewText, maxTextBytes),
    ...(snapshot.markdown !== undefined
      ? { markdown: truncateUtf8(snapshot.markdown, maxTextBytes) }
      : {}),
    ...(snapshot.pendingApproval !== undefined
      ? { pendingApproval: { ...snapshot.pendingApproval } }
      : {}),
    autoApprovedTools: snapshot.autoApprovedTools.map((log) => ({ ...log })),
    ...(snapshot.dispatchAttempt !== undefined
      ? { dispatchAttempt: snapshot.dispatchAttempt }
      : {}),
    ...(snapshot.reconciledAfterReload !== undefined
      ? { reconciledAfterReload: snapshot.reconciledAfterReload }
      : {}),
    ...(snapshot.error !== undefined ? { error: snapshot.error } : {}),
    updatedAt: snapshot.updatedAt,
  };
  return sanitized;
}

function cloneSnapshot(snapshot: TurnSnapshot): TurnSnapshot {
  return {
    ...snapshot,
    ...(snapshot.pendingApproval !== undefined
      ? { pendingApproval: { ...snapshot.pendingApproval } }
      : {}),
    autoApprovedTools: snapshot.autoApprovedTools.map((log) => ({ ...log })),
  };
}

export class TurnSnapshotStore {
  private readonly filePath: string;
  private readonly maxEntries: number;
  private readonly maxTextBytes: number;
  private readonly renameOptions?: AtomicRenameRetryOptions;
  private snapshots: TurnSnapshot[] = [];

  constructor(filePath: string, options?: TurnSnapshotStoreOptions) {
    this.filePath = path.resolve(filePath);
    this.maxEntries = Math.max(
      1,
      Math.floor(options?.maxEntries ?? MAX_TURN_SNAPSHOT_ENTRIES),
    );
    this.maxTextBytes = Math.max(
      0,
      Math.floor(options?.maxTextBytes ?? MAX_TURN_SNAPSHOT_TEXT_BYTES),
    );
    this.renameOptions = options?.renameOptions;
    this.load();
  }

  getFilePath(): string {
    return this.filePath;
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) {
        this.snapshots = [];
        return;
      }
      const raw = fs.readFileSync(this.filePath, "utf8");
      if (!raw.trim()) {
        this.snapshots = [];
        return;
      }
      const parsedJson = JSON.parse(raw) as unknown;
      const parsed = TurnSnapshotFileSchema.safeParse(parsedJson);
      if (!parsed.success) {
        console.error(
          `[castor:snapshots] Invalid snapshot file format at ${this.filePath}: ${parsed.error.message}`,
        );
        this.snapshots = [];
        return;
      }
      this.snapshots = this.normalizeLoadedSnapshots(parsed.data.snapshots);
    } catch (err) {
      console.error(
        `[castor:snapshots] Failed to load snapshots from ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
      this.snapshots = [];
    }
  }

  private normalizeLoadedSnapshots(rawSnapshots: TurnSnapshot[]): TurnSnapshot[] {
    const deduped = new Map<string, TurnSnapshot>();
    for (const item of rawSnapshots) {
      const sanitized = sanitizeSnapshot(item, this.maxTextBytes);
      if (!sanitized) {
        continue;
      }
      const prev = deduped.get(sanitized.chatId);
      if (!prev || sanitized.updatedAt >= prev.updatedAt) {
        deduped.set(sanitized.chatId, sanitized);
      }
    }
    return Array.from(deduped.values())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, this.maxEntries);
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
        { version: 1, snapshots: this.snapshots },
        null,
        2,
      );
      fs.writeFileSync(tmpPath, `${payload}\n`, "utf8");
      renameSyncWithRetry(tmpPath, this.filePath, this.renameOptions);
    } catch (err) {
      console.error(
        `[castor:snapshots] Failed to persist snapshots to ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`,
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

  list(): TurnSnapshot[] {
    return this.snapshots.map(cloneSnapshot);
  }

  get(chatId: string): TurnSnapshot | undefined {
    const trimmed = chatId.trim();
    if (isPendingChatId(trimmed)) {
      return undefined;
    }
    const found = this.snapshots.find((entry) => entry.chatId === trimmed);
    return found ? cloneSnapshot(found) : undefined;
  }

  upsert(snapshot: TurnSnapshot): TurnSnapshot | undefined {
    const sanitized = sanitizeSnapshot(snapshot, this.maxTextBytes);
    if (!sanitized) {
      return undefined;
    }
    const existingIdx = this.snapshots.findIndex(
      (entry) => entry.chatId === sanitized.chatId,
    );
    if (existingIdx >= 0) {
      this.snapshots.splice(existingIdx, 1);
    }
    // Prepend before sorting so equal updatedAt preserves MRU upsert order
    this.snapshots.unshift(sanitized);
    this.snapshots.sort((a, b) => b.updatedAt - a.updatedAt);
    if (this.snapshots.length > this.maxEntries) {
      this.snapshots = this.snapshots.slice(0, this.maxEntries);
    }
    this.persist();
    return cloneSnapshot(sanitized);
  }

  delete(chatId: string): boolean {
    const trimmed = chatId.trim();
    if (!trimmed) {
      return false;
    }
    const idx = this.snapshots.findIndex((entry) => entry.chatId === trimmed);
    if (idx < 0) {
      return false;
    }
    this.snapshots.splice(idx, 1);
    this.persist();
    return true;
  }

  clear(): void {
    this.snapshots = [];
    this.persist();
  }
}
