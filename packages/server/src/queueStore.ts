import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  ChatQueueStateSchema,
  type ChatQueueState,
  type DaemonQueueMutateParams,
  type EncodedAttachment,
  type QueuedAttachmentMeta,
  type QueuedMessageItem,
} from "@castor/shared";
import { z } from "zod";
import {
  renameSyncWithRetry,
  type AtomicRenameRetryOptions,
} from "./chatHistoryStore.js";
import { QueueBlobStore } from "./queueBlobStore.js";

const QueueStoreFileSchema = z.object({
  version: z.literal(1),
  queues: z.record(z.string(), ChatQueueStateSchema),
});

export const CRASH_RECOVERY_PAUSE_REASON =
  "服务重启时发现未完成发送项，已自动暂停以避免重复发送，请确认后继续";

export interface QueueStoreOptions {
  now?: () => number;
  renameOptions?: AtomicRenameRetryOptions;
  blobDir?: string;
}

function cloneAttachments(
  attachments?: QueuedAttachmentMeta[],
): QueuedAttachmentMeta[] | undefined {
  return attachments?.length ? attachments.map((att) => ({ ...att })) : undefined;
}

function cloneItem(item: QueuedMessageItem): QueuedMessageItem {
  const attachments = cloneAttachments(item.attachments);
  return { ...item, ...(attachments ? { attachments } : {}) };
}

function collectAttachmentIds(items: readonly QueuedMessageItem[]): string[] {
  return items.flatMap((item) => (item.attachments ?? []).map((att) => att.id));
}

function cloneQueue(queue: ChatQueueState): ChatQueueState {
  return {
    chatKey: queue.chatKey,
    items: queue.items.map(cloneItem),
    paused: queue.paused,
    ...(queue.pauseReason !== undefined ? { pauseReason: queue.pauseReason } : {}),
    updatedAt: queue.updatedAt,
  };
}

function createEmptyQueue(chatKey: string, nowTs: number): ChatQueueState {
  return { chatKey, items: [], paused: false, updatedAt: nowTs };
}

function normalizeQueueKey(chatKey: string): string {
  const trimmed = chatKey.trim();
  if (!trimmed) throw new Error("Queue chatKey must not be empty");
  return trimmed;
}

function assertValidContent(text: string, attachmentCount = 0): string {
  if (text.trim().length === 0 && attachmentCount === 0) {
    throw new Error("Queued message must contain non-empty text or attachments");
  }
  return text;
}

function recoverLoadedQueue(
  chatKey: string,
  rawQueue: ChatQueueState,
  nowTs: number,
): { queue: ChatQueueState; recovered: boolean } {
  let hadDispatching = false;
  const items: QueuedMessageItem[] = rawQueue.items.map((item) => {
    if (item.status !== "dispatching") return cloneItem(item);
    hadDispatching = true;
    const attachments = cloneAttachments(item.attachments);
    return {
      id: item.id,
      text: item.text,
      ...(attachments ? { attachments } : {}),
      createdAt: item.createdAt,
      status: "pending",
    };
  });
  const pauseReason = hadDispatching ? CRASH_RECOVERY_PAUSE_REASON : rawQueue.pauseReason;
  return {
    recovered: hadDispatching,
    queue: {
      chatKey,
      items,
      paused: hadDispatching ? true : rawQueue.paused,
      ...(pauseReason !== undefined ? { pauseReason } : {}),
      updatedAt: hadDispatching ? nowTs : rawQueue.updatedAt,
    },
  };
}

export class QueueStore {
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly renameOptions?: AtomicRenameRetryOptions;
  private readonly blobStore: QueueBlobStore;
  private readonly queues = new Map<string, ChatQueueState>();

  constructor(filePath: string, options?: QueueStoreOptions) {
    this.filePath = path.resolve(filePath);
    this.now = options?.now ?? (() => Date.now());
    this.renameOptions = options?.renameOptions;
    const blobDir = options?.blobDir
      ? path.resolve(options.blobDir)
      : path.join(path.dirname(this.filePath), ".castor-queue-blobs");
    this.blobStore = new QueueBlobStore(blobDir, options?.renameOptions);
    this.load();
  }

  getFilePath(): string {
    return this.filePath;
  }

  getBlobDir(): string {
    return this.blobStore.getBlobDir();
  }

  private collectReferencedBlobIds(): Set<string> {
    const ids = new Set<string>();
    for (const queue of this.queues.values()) {
      for (const id of collectAttachmentIds(queue.items)) ids.add(id);
    }
    return ids;
  }

  private deleteUnreferencedBlobs(candidateIds: readonly string[]): void {
    if (candidateIds.length === 0) return;
    const referenced = this.collectReferencedBlobIds();
    const unreferenced = candidateIds.filter((id) => !referenced.has(id));
    if (unreferenced.length > 0) this.blobStore.deleteBlobs(unreferenced);
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) {
        this.blobStore.sweepOrphans(new Set());
        return;
      }
      const raw = fs.readFileSync(this.filePath, "utf8");
      if (!raw.trim()) {
        this.blobStore.sweepOrphans(new Set());
        return;
      }
      const parsed = QueueStoreFileSchema.safeParse(JSON.parse(raw) as unknown);
      if (!parsed.success) {
        console.error(`[castor:queue] Invalid queue file format at ${this.filePath}: ${parsed.error.message}`);
        return;
      }
      let recoveredAny = false;
      const nowTs = this.now();
      for (const [key, rawQueue] of Object.entries(parsed.data.queues)) {
        const chatKey = key.trim();
        if (!chatKey || rawQueue.items.length === 0) continue;
        const { queue, recovered } = recoverLoadedQueue(chatKey, rawQueue, nowTs);
        if (recovered) recoveredAny = true;
        this.queues.set(chatKey, queue);
      }
      if (recoveredAny) this.persist();
      this.blobStore.sweepOrphans(this.collectReferencedBlobIds());
    } catch (err) {
      console.error(`[castor:queue] Failed to load queues from ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private persist(): void {
    const dir = path.dirname(this.filePath);
    const tmpPath = path.join(dir, `.${path.basename(this.filePath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const serializedQueues: Record<string, ChatQueueState> = {};
    for (const [key, queue] of this.queues.entries()) {
      if (queue.items.length > 0) serializedQueues[key] = cloneQueue(queue);
    }
    try {
      fs.mkdirSync(dir, { recursive: true });
      const payload = JSON.stringify({ version: 1, queues: serializedQueues }, null, 2);
      fs.writeFileSync(tmpPath, `${payload}\n`, "utf8");
      renameSyncWithRetry(tmpPath, this.filePath, this.renameOptions);
    } catch (err) {
      console.error(`[castor:queue] Failed to persist queues to ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`);
      try {
        if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
      } catch {
        // Ignore temp cleanup failure.
      }
    }
  }

  private getOrCreateMutable(chatKey: string): ChatQueueState {
    const existing = this.queues.get(chatKey);
    if (existing) {
      return existing;
    }
    const created = createEmptyQueue(chatKey, this.now());
    this.queues.set(chatKey, created);
    return created;
  }

  private cleanupIfEmpty(chatKey: string, queue: ChatQueueState): ChatQueueState {
    if (queue.items.length === 0) {
      queue.paused = false;
      delete queue.pauseReason;
      queue.updatedAt = this.now();
      this.queues.delete(chatKey);
      return cloneQueue(queue);
    }
    queue.updatedAt = this.now();
    return cloneQueue(queue);
  }

  getQueue(rawChatKey: string): ChatQueueState {
    const chatKey = normalizeQueueKey(rawChatKey);
    const existing = this.queues.get(chatKey);
    return existing ? cloneQueue(existing) : createEmptyQueue(chatKey, 0);
  }

  snapshot(): Record<string, ChatQueueState> {
    const out: Record<string, ChatQueueState> = {};
    for (const [key, queue] of this.queues.entries()) {
      if (queue.items.length > 0) {
        out[key] = cloneQueue(queue);
      }
    }
    return out;
  }

  enqueue(input: {
    chatKey: string;
    text: string;
    attachments?: EncodedAttachment[];
    id?: string;
    createdAt?: number;
  }): { queue: ChatQueueState; item: QueuedMessageItem } {
    const chatKey = normalizeQueueKey(input.chatKey);
    const attachments = input.attachments ?? [];
    const text = assertValidContent(input.text, attachments.length);
    const queue = this.getOrCreateMutable(chatKey);

    if (input.id) {
      const existing = queue.items.find((entry) => entry.id === input.id);
      if (existing) {
        return { queue: cloneQueue(queue), item: cloneItem(existing) };
      }
    }

    const attachmentMetas =
      attachments.length > 0 ? this.blobStore.saveBatch(attachments) : undefined;
    const nowTs = this.now();
    const item: QueuedMessageItem = {
      id: input.id ?? crypto.randomUUID(),
      text,
      ...(attachmentMetas && attachmentMetas.length > 0
        ? { attachments: attachmentMetas }
        : {}),
      createdAt: input.createdAt ?? nowTs,
      status: "pending",
    };
    queue.items.push(item);
    queue.updatedAt = nowTs;
    this.persist();
    return { queue: cloneQueue(queue), item: cloneItem(item) };
  }

  mutate(params: DaemonQueueMutateParams): ChatQueueState {
    const chatKey = normalizeQueueKey(params.chatKey);
    switch (params.action) {
      case "remove":
        return this.removeItem(chatKey, params.itemId);
      case "move":
        return this.moveItem(chatKey, params.itemId, params.direction);
      case "edit":
        return this.editItem(chatKey, params.itemId, params.text);
      case "clear":
        return this.clearPending(chatKey);
      case "setPaused":
        return this.setPaused(chatKey, params.paused, params.pauseReason);
    }
  }

  private removeItem(chatKey: string, itemId: string): ChatQueueState {
    const queue = this.queues.get(chatKey);
    if (!queue) return createEmptyQueue(chatKey, 0);
    const idx = queue.items.findIndex((item) => item.id === itemId);
    if (idx < 0 || queue.items[idx]?.status === "dispatching") return cloneQueue(queue);
    const [removed] = queue.items.splice(idx, 1);
    const snapshot = this.cleanupIfEmpty(chatKey, queue);
    this.persist();
    if (removed) this.deleteUnreferencedBlobs(collectAttachmentIds([removed]));
    return snapshot;
  }

  private moveItem(chatKey: string, itemId: string, direction: "up" | "down"): ChatQueueState {
    const queue = this.queues.get(chatKey);
    if (!queue) return createEmptyQueue(chatKey, 0);
    const idx = queue.items.findIndex((item) => item.id === itemId);
    if (idx < 0 || queue.items[idx]?.status !== "pending") return cloneQueue(queue);
    const targetIdx = direction === "up" ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= queue.items.length || queue.items[targetIdx]?.status !== "pending") {
      return cloneQueue(queue);
    }
    const current = queue.items[idx]!;
    queue.items[idx] = queue.items[targetIdx]!;
    queue.items[targetIdx] = current;
    queue.updatedAt = this.now();
    this.persist();
    return cloneQueue(queue);
  }

  private editItem(chatKey: string, itemId: string, rawText: string): ChatQueueState {
    const queue = this.queues.get(chatKey);
    const item = queue?.items.find((entry) => entry.id === itemId);
    const text = assertValidContent(rawText, item?.attachments?.length ?? 0);
    if (!queue) return createEmptyQueue(chatKey, 0);
    if (!item || item.status !== "pending") return cloneQueue(queue);
    item.text = text;
    queue.updatedAt = this.now();
    this.persist();
    return cloneQueue(queue);
  }

  private clearPending(chatKey: string): ChatQueueState {
    const queue = this.queues.get(chatKey);
    if (!queue) return createEmptyQueue(chatKey, 0);
    const removed = queue.items.filter((item) => item.status !== "dispatching");
    queue.items = queue.items.filter((item) => item.status === "dispatching");
    const snapshot = this.cleanupIfEmpty(chatKey, queue);
    this.persist();
    this.deleteUnreferencedBlobs(collectAttachmentIds(removed));
    return snapshot;
  }

  private setPaused(chatKey: string, paused: boolean, pauseReason?: string): ChatQueueState {
    const queue = this.queues.get(chatKey);
    if (!queue || queue.items.length === 0) return createEmptyQueue(chatKey, 0);
    queue.paused = paused;
    if (paused) {
      if (pauseReason !== undefined && pauseReason.trim().length > 0) {
        queue.pauseReason = pauseReason.trim();
      }
    } else {
      delete queue.pauseReason;
    }
    queue.updatedAt = this.now();
    this.persist();
    return cloneQueue(queue);
  }

  migrate(
    rawFromChatKey: string,
    rawToChatKey: string,
  ): { migrated: boolean; queue: ChatQueueState } {
    const fromChatKey = normalizeQueueKey(rawFromChatKey);
    const toChatKey = normalizeQueueKey(rawToChatKey);
    if (fromChatKey === toChatKey) {
      return { migrated: false, queue: this.getQueue(toChatKey) };
    }
    const source = this.queues.get(fromChatKey);
    if (!source || source.items.length === 0) {
      return { migrated: false, queue: this.getQueue(toChatKey) };
    }

    const target = this.getOrCreateMutable(toChatKey);
    const existingIds = new Set(target.items.map((item) => item.id));
    for (const item of source.items) {
      if (!existingIds.has(item.id)) {
        target.items.push(cloneItem(item));
        existingIds.add(item.id);
      }
    }
    if (source.paused && !target.paused) {
      target.paused = true;
      if (source.pauseReason !== undefined) {
        target.pauseReason = source.pauseReason;
      }
    }
    target.updatedAt = this.now();
    this.queues.delete(fromChatKey);
    this.persist();
    return { migrated: true, queue: cloneQueue(target) };
  }

  getAttachments(rawChatKey: string, itemId: string): EncodedAttachment[] {
    const chatKey = normalizeQueueKey(rawChatKey);
    const queue = this.queues.get(chatKey);
    const item = queue?.items.find((entry) => entry.id === itemId);
    if (!item) {
      throw new Error(`Queue item "${itemId}" not found in "${chatKey}"`);
    }
    if (!item.attachments || item.attachments.length === 0) {
      return [];
    }
    return this.blobStore.loadBatch(item.attachments);
  }

  claimNext(
    rawChatKey: string,
    tabId: number,
  ): { item: QueuedMessageItem | null; queue: ChatQueueState; claimedAttachments?: EncodedAttachment[] } {
    const chatKey = normalizeQueueKey(rawChatKey);
    const queue = this.queues.get(chatKey);
    if (!queue || queue.paused || queue.items.length === 0) {
      return { item: null, queue: queue ? cloneQueue(queue) : createEmptyQueue(chatKey, 0) };
    }
    if (queue.items.some((entry) => entry.status === "dispatching")) {
      return { item: null, queue: cloneQueue(queue) };
    }
    const nextPending = queue.items.find((entry) => entry.status === "pending");
    if (!nextPending) return { item: null, queue: cloneQueue(queue) };
    const claimedAttachments = nextPending.attachments?.length
      ? this.blobStore.loadBatch(nextPending.attachments)
      : undefined;
    const nowTs = this.now();
    nextPending.status = "dispatching";
    nextPending.dispatchTabId = tabId;
    nextPending.dispatchStartedAt = nowTs;
    queue.updatedAt = nowTs;
    this.persist();
    return {
      item: cloneItem(nextPending),
      queue: cloneQueue(queue),
      ...(claimedAttachments ? { claimedAttachments } : {}),
    };
  }

  ackDispatched(rawChatKey: string, itemId: string): ChatQueueState {
    const chatKey = normalizeQueueKey(rawChatKey);
    const queue = this.queues.get(chatKey);
    if (!queue) return createEmptyQueue(chatKey, 0);
    const idx = queue.items.findIndex((entry) => entry.id === itemId);
    const removed = idx >= 0 ? queue.items.splice(idx, 1) : [];
    const snapshot = this.cleanupIfEmpty(chatKey, queue);
    this.persist();
    if (removed.length > 0) this.deleteUnreferencedBlobs(collectAttachmentIds(removed));
    return snapshot;
  }

  rollbackDispatched(input: { chatKey: string; itemId: string; pause: boolean; pauseReason?: string }): ChatQueueState {
    const chatKey = normalizeQueueKey(input.chatKey);
    const queue = this.queues.get(chatKey);
    if (!queue) return createEmptyQueue(chatKey, 0);
    const item = queue.items.find((entry) => entry.id === input.itemId);
    if (item) {
      item.status = "pending";
      delete item.dispatchTabId;
      delete item.dispatchStartedAt;
    }
    if (input.pause) {
      queue.paused = true;
      if (input.pauseReason?.trim()) queue.pauseReason = input.pauseReason.trim();
    }
    queue.updatedAt = this.now();
    this.persist();
    return cloneQueue(queue);
  }
}
