import {
  MAX_ATTACHMENTS_TOTAL_BYTES,
  MAX_ATTACHMENT_COUNT,
  MAX_ATTACHMENT_FILE_BYTES,
  type ChatQueueState,
  type DaemonQueueClaimResult,
  type DaemonQueueEnqueueResult,
  type DaemonQueueGetAttachmentsResult,
  type DaemonQueueMigrateResult,
  type DaemonQueueResult,
  type DaemonQueueSnapshotResult,
  type EncodedAttachment,
  type QueuedAttachmentMeta,
  type RpcMethod,
} from "@castor/shared";
import type { ChatQueueSnapshot, QueuedMessageItem } from "../shared/messages.js";
import { isPendingChatId } from "./tabPool.js";

export const MESSAGE_QUEUE_STORAGE_KEY = "castor_message_queue_v1";
export const MESSAGE_QUEUE_OFFLINE_IDS_KEY = "castor_message_queue_offline_ids_v1";
export const MESSAGE_QUEUE_OFFLINE_ATTACHMENTS_KEY =
  "castor_message_queue_offline_attachments_v1";
export const OFFLINE_ATTACHMENT_BUFFER_MAX_BYTES = 4 * 1024 * 1024;

const COLD_START_PAUSE_REASON =
  "扩展后台重启，为防止重复发送已自动暂停队列";

export interface QueueStorageAdapter {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export interface QueueBackendClient {
  isConnected(): boolean;
  callDaemon<TResult = unknown>(
    method: RpcMethod,
    params?: unknown,
  ): Promise<TResult>;
}

export interface MessageQueueStoreOptions {
  storage?: QueueStorageAdapter;
  backend?: QueueBackendClient;
  now?: () => number;
  generateId?: () => string;
}

interface InternalQueueEntry {
  chatKey: string;
  items: QueuedMessageItem[];
  paused: boolean;
  pauseReason?: string;
  updatedAt: number;
}

function createDefaultStorageAdapter(): QueueStorageAdapter {
  if (typeof chrome !== "undefined" && chrome.storage?.local) {
    return {
      get: (key) => chrome.storage.local.get(key),
      set: (items) => chrome.storage.local.set(items),
    };
  }
  const memory = new Map<string, unknown>();
  return {
    async get(key) {
      return memory.has(key) ? { [key]: memory.get(key) } : {};
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) {
        memory.set(k, v);
      }
    },
  };
}

function defaultGenerateId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `q_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function resolveQueueChatKey(
  tabId: number | undefined,
  chatId?: string,
): string {
  if (chatId && !isPendingChatId(chatId)) {
    return chatId.trim();
  }
  if (tabId !== undefined) {
    return `tab:${tabId}`;
  }
  throw new Error("Cannot resolve queue chatKey without tabId or real chatId");
}

function cloneEncodedAttachment(att: EncodedAttachment): EncodedAttachment {
  return { ...att };
}

function cloneItem(item: QueuedMessageItem): QueuedMessageItem {
  const attachments =
    item.attachments && item.attachments.length > 0
      ? item.attachments.map((att) => ({ ...att }))
      : undefined;
  return {
    ...item,
    ...(attachments ? { attachments } : {}),
  };
}

function cloneSnapshot(entry: InternalQueueEntry): ChatQueueSnapshot {
  return {
    chatKey: entry.chatKey,
    items: entry.items.map(cloneItem),
    paused: entry.paused,
    ...(entry.pauseReason !== undefined ? { pauseReason: entry.pauseReason } : {}),
    updatedAt: entry.updatedAt,
  };
}

function normalizeStoredAttachments(
  raw: unknown,
): QueuedAttachmentMeta[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) {
    return undefined;
  }
  const metas: QueuedAttachmentMeta[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const rec = entry as Record<string, unknown>;
    if (
      typeof rec.id === "string" &&
      rec.id.length > 0 &&
      typeof rec.name === "string" &&
      rec.name.length > 0 &&
      typeof rec.mimeType === "string" &&
      rec.mimeType.length > 0 &&
      typeof rec.sizeBytes === "number" &&
      Number.isInteger(rec.sizeBytes) &&
      rec.sizeBytes > 0
    ) {
      metas.push({
        id: rec.id,
        name: rec.name,
        mimeType: rec.mimeType,
        sizeBytes: rec.sizeBytes,
      });
    }
  }
  return metas.length > 0 ? metas : undefined;
}

function normalizeStoredItem(raw: unknown): QueuedMessageItem | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.id !== "string" ||
    typeof rec.text !== "string" ||
    typeof rec.createdAt !== "number"
  ) {
    return null;
  }
  const attachments = normalizeStoredAttachments(rec.attachments);
  return {
    id: rec.id,
    text: rec.text,
    ...(attachments ? { attachments } : {}),
    createdAt: rec.createdAt,
    status: rec.status === "dispatching" ? "dispatching" : "pending",
    ...(typeof rec.dispatchTabId === "number"
      ? { dispatchTabId: rec.dispatchTabId }
      : {}),
    ...(typeof rec.dispatchStartedAt === "number"
      ? { dispatchStartedAt: rec.dispatchStartedAt }
      : {}),
  };
}

function validateEncodedAttachments(
  attachments: readonly EncodedAttachment[],
): number {
  if (attachments.length > MAX_ATTACHMENT_COUNT) {
    throw new Error(
      `Attachment count ${attachments.length} exceeds limit (${MAX_ATTACHMENT_COUNT})`,
    );
  }
  let totalBytes = 0;
  for (const att of attachments) {
    if (!att.name.trim() || !att.mimeType.trim() || !att.base64.trim()) {
      throw new Error("Queued attachment must have non-empty name, mimeType, and base64");
    }
    if (!Number.isInteger(att.sizeBytes) || att.sizeBytes <= 0) {
      throw new Error(`Attachment "${att.name}" has invalid sizeBytes`);
    }
    if (att.sizeBytes > MAX_ATTACHMENT_FILE_BYTES) {
      throw new Error(
        `Attachment "${att.name}" exceeds max file size (${MAX_ATTACHMENT_FILE_BYTES} bytes)`,
      );
    }
    totalBytes += att.sizeBytes;
  }
  if (totalBytes > MAX_ATTACHMENTS_TOTAL_BYTES) {
    throw new Error(
      `Total attachments size exceeds limit (${MAX_ATTACHMENTS_TOTAL_BYTES} bytes)`,
    );
  }
  return totalBytes;
}

function normalizeOfflineAttachmentsMap(
  raw: unknown,
): Map<string, EncodedAttachment[]> {
  const out = new Map<string, EncodedAttachment[]>();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return out;
  }
  for (const [itemId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!itemId || !Array.isArray(value)) {
      continue;
    }
    const valid: EncodedAttachment[] = [];
    for (const entry of value) {
      if (!entry || typeof entry !== "object") {
        continue;
      }
      const rec = entry as Record<string, unknown>;
      if (
        typeof rec.name === "string" &&
        rec.name.length > 0 &&
        typeof rec.mimeType === "string" &&
        rec.mimeType.length > 0 &&
        typeof rec.base64 === "string" &&
        rec.base64.length > 0 &&
        typeof rec.sizeBytes === "number" &&
        Number.isInteger(rec.sizeBytes) &&
        rec.sizeBytes > 0
      ) {
        valid.push({
          name: rec.name,
          mimeType: rec.mimeType,
          base64: rec.base64,
          sizeBytes: rec.sizeBytes,
        });
      }
    }
    if (valid.length > 0) {
      out.set(itemId, valid);
    }
  }
  return out;
}

function isTransportError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /not connected|closed|timeout|disconnected/i.test(msg);
}

export class MessageQueueStore {
  private readonly queues = new Map<string, InternalQueueEntry>();
  private readonly offlinePendingIds = new Set<string>();
  private readonly offlineAttachments = new Map<string, EncodedAttachment[]>();
  private readonly storage: QueueStorageAdapter;
  private readonly backend?: QueueBackendClient;
  private readonly now: () => number;
  private readonly generateId: () => string;

  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private persistChain: Promise<void> = Promise.resolve();

  constructor(options: MessageQueueStoreOptions = {}) {
    this.storage = options.storage ?? createDefaultStorageAdapter();
    this.backend = options.backend;
    this.now = options.now ?? (() => Date.now());
    this.generateId = options.generateId ?? defaultGenerateId;
  }

  async init(): Promise<void> {
    if (this.initialized) {
      return;
    }
    if (this.initPromise) {
      return this.initPromise;
    }
    this.initPromise = this.loadAndRecover();
    try {
      await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  private async loadAndRecover(): Promise<void> {
    const rawQueuesResult = await this.storage.get(MESSAGE_QUEUE_STORAGE_KEY);
    const rawOfflineResult = await this.storage.get(MESSAGE_QUEUE_OFFLINE_IDS_KEY);
    const rawOfflineAttResult = await this.storage.get(
      MESSAGE_QUEUE_OFFLINE_ATTACHMENTS_KEY,
    );
    const rawOfflineIds = rawOfflineResult?.[MESSAGE_QUEUE_OFFLINE_IDS_KEY];
    if (Array.isArray(rawOfflineIds)) {
      for (const id of rawOfflineIds) {
        if (typeof id === "string" && id.length > 0) {
          this.offlinePendingIds.add(id);
        }
      }
    }
    const loadedOfflineAtts = normalizeOfflineAttachmentsMap(
      rawOfflineAttResult?.[MESSAGE_QUEUE_OFFLINE_ATTACHMENTS_KEY],
    );
    for (const [id, atts] of loadedOfflineAtts.entries()) {
      this.offlineAttachments.set(id, atts);
    }

    const rawMap = rawQueuesResult?.[MESSAGE_QUEUE_STORAGE_KEY];
    const presentItemIds = new Set<string>();
    let needsPersist = false;
    if (rawMap && typeof rawMap === "object" && !Array.isArray(rawMap)) {
      for (const [chatKey, rawEntry] of Object.entries(
        rawMap as Record<string, unknown>,
      )) {
        if (!rawEntry || typeof rawEntry !== "object") {
          needsPersist = true;
          continue;
        }
        const entryObj = rawEntry as Record<string, unknown>;
        const rawItems = Array.isArray(entryObj.items) ? entryObj.items : [];
        const items: QueuedMessageItem[] = [];
        let hadDispatching = false;
        for (const rawItem of rawItems) {
          const item = normalizeStoredItem(rawItem);
          if (!item) {
            needsPersist = true;
            continue;
          }
          if (item.status === "dispatching") {
            hadDispatching = true;
            item.status = "pending";
            delete item.dispatchTabId;
            delete item.dispatchStartedAt;
          }
          presentItemIds.add(item.id);
          items.push(item);
        }
        if (items.length === 0) {
          needsPersist = true;
          continue;
        }
        const paused = hadDispatching ? true : Boolean(entryObj.paused);
        const pauseReason = hadDispatching
          ? COLD_START_PAUSE_REASON
          : typeof entryObj.pauseReason === "string"
            ? entryObj.pauseReason
            : undefined;
        if (hadDispatching) {
          needsPersist = true;
        }
        this.queues.set(chatKey, {
          chatKey,
          items,
          paused,
          ...(pauseReason !== undefined ? { pauseReason } : {}),
          updatedAt:
            typeof entryObj.updatedAt === "number" ? entryObj.updatedAt : this.now(),
        });
      }
    }
    for (const id of Array.from(this.offlineAttachments.keys())) {
      if (!presentItemIds.has(id)) {
        this.offlineAttachments.delete(id);
        needsPersist = true;
      }
    }
    this.initialized = true;
    if (needsPersist) {
      await this.persist();
    }
  }

  private persist(): Promise<void> {
    const queuesPayload: Record<string, ChatQueueSnapshot> = {};
    for (const [chatKey, entry] of this.queues.entries()) {
      queuesPayload[chatKey] = cloneSnapshot(entry);
    }
    const offlineAttPayload: Record<string, EncodedAttachment[]> = {};
    for (const [itemId, atts] of this.offlineAttachments.entries()) {
      if (atts.length > 0) {
        offlineAttPayload[itemId] = atts.map(cloneEncodedAttachment);
      }
    }
    const payload = {
      [MESSAGE_QUEUE_STORAGE_KEY]: queuesPayload,
      [MESSAGE_QUEUE_OFFLINE_IDS_KEY]: Array.from(this.offlinePendingIds),
      [MESSAGE_QUEUE_OFFLINE_ATTACHMENTS_KEY]: offlineAttPayload,
    };
    this.persistChain = this.persistChain.then(
      () => this.storage.set(payload),
      () => this.storage.set(payload),
    );
    return this.persistChain;
  }

  private computeOfflineBufferBytes(): number {
    let total = 0;
    for (const atts of this.offlineAttachments.values()) {
      for (const att of atts) {
        total += att.sizeBytes;
      }
    }
    return total;
  }

  private canUseBackend(): boolean {
    return Boolean(this.backend?.isConnected());
  }

  private applyAuthoritativeQueue(queue: ChatQueueState): ChatQueueSnapshot {
    for (const item of queue.items) {
      this.offlinePendingIds.delete(item.id);
    }
    if (queue.items.length === 0 && !queue.paused) {
      this.queues.delete(queue.chatKey);
    } else {
      this.queues.set(queue.chatKey, {
        chatKey: queue.chatKey,
        items: queue.items.map(cloneItem),
        paused: queue.paused,
        ...(queue.pauseReason !== undefined
          ? { pauseReason: queue.pauseReason }
          : {}),
        updatedAt: queue.updatedAt,
      });
    }
    return this.getOrEmptySnapshot(queue.chatKey);
  }

  private getOrEmptySnapshot(chatKey: string): ChatQueueSnapshot {
    const existing = this.queues.get(chatKey);
    return existing
      ? cloneSnapshot(existing)
      : { chatKey, items: [], paused: false, updatedAt: this.now() };
  }

  hasProtectedQueue(tabId: number, chatId?: string): boolean {
    const tabEntry = this.queues.get(`tab:${tabId}`);
    if (tabEntry && tabEntry.items.length > 0) {
      return true;
    }
    if (chatId && !isPendingChatId(chatId)) {
      const chatEntry = this.queues.get(chatId);
      if (chatEntry && chatEntry.items.length > 0) {
        return true;
      }
    }
    return false;
  }

  async syncWithBackend(): Promise<ChatQueueSnapshot[]> {
    await this.init();
    if (!this.canUseBackend() || !this.backend) {
      return [];
    }
    const prevKeys = new Set(this.queues.keys());
    const snapRes = await this.backend.callDaemon<DaemonQueueSnapshotResult>(
      "daemon.queueSnapshot",
      {},
    );
    const backendQueues: Record<string, ChatQueueState> = {
      ...(snapRes.queues ?? {}),
    };
    const backendItemIds = new Set<string>();
    for (const q of Object.values(backendQueues)) {
      for (const item of q.items) {
        backendItemIds.add(item.id);
      }
    }

    for (const [chatKey, entry] of this.queues.entries()) {
      for (const item of entry.items) {
        if (!backendItemIds.has(item.id) && this.offlinePendingIds.has(item.id)) {
          const bufferedAttachments = this.offlineAttachments.get(item.id);
          const enqueued = await this.backend.callDaemon<DaemonQueueEnqueueResult>(
            "daemon.queueEnqueue",
            {
              chatKey,
              text: item.text,
              id: item.id,
              createdAt: item.createdAt,
              ...(bufferedAttachments && bufferedAttachments.length > 0
                ? { attachments: bufferedAttachments }
                : {}),
            },
          );
          backendQueues[chatKey] = enqueued.queue;
          backendItemIds.add(item.id);
          this.offlinePendingIds.delete(item.id);
          this.offlineAttachments.delete(item.id);
        }
      }
    }

    this.queues.clear();
    this.offlinePendingIds.clear();
    this.offlineAttachments.clear();
    const updated: ChatQueueSnapshot[] = [];
    for (const q of Object.values(backendQueues)) {
      updated.push(this.applyAuthoritativeQueue(q));
      prevKeys.delete(q.chatKey);
    }
    for (const staleKey of prevKeys) {
      updated.push(this.getOrEmptySnapshot(staleKey));
    }
    await this.persist();
    return updated;
  }

  async getQueue(chatKey: string): Promise<ChatQueueSnapshot> {
    await this.init();
    if (this.canUseBackend() && this.backend) {
      try {
        const res = await this.backend.callDaemon<DaemonQueueResult>(
          "daemon.queueGet",
          { chatKey },
        );
        const snap = this.applyAuthoritativeQueue(res.queue);
        await this.persist();
        return snap;
      } catch {
        // Fall back to local hot cache when daemon is unreachable.
      }
    }
    return this.getOrEmptySnapshot(chatKey);
  }

  async enqueue(
    chatKey: string,
    text: string,
    attachments?: EncodedAttachment[],
  ): Promise<{ queue: ChatQueueSnapshot; item: QueuedMessageItem }> {
    await this.init();
    const atts = attachments ?? [];
    if (text.trim().length === 0 && atts.length === 0) {
      throw new Error("Cannot enqueue empty or whitespace-only message");
    }
    const incomingBytes = atts.length > 0 ? validateEncodedAttachments(atts) : 0;
    const id = this.generateId();
    const createdAt = this.now();
    if (this.canUseBackend() && this.backend) {
      try {
        const res = await this.backend.callDaemon<DaemonQueueEnqueueResult>(
          "daemon.queueEnqueue",
          {
            chatKey,
            text,
            id,
            createdAt,
            ...(atts.length > 0 ? { attachments: atts } : {}),
          },
        );
        const queue = this.applyAuthoritativeQueue(res.queue);
        await this.persist();
        return { queue, item: cloneItem(res.item) };
      } catch (err) {
        if (!isTransportError(err) && this.canUseBackend()) {
          throw err;
        }
      }
    }

    let attachmentMetas: QueuedAttachmentMeta[] | undefined;
    if (atts.length > 0) {
      const currentBuffered = this.computeOfflineBufferBytes();
      if (currentBuffered + incomingBytes > OFFLINE_ATTACHMENT_BUFFER_MAX_BYTES) {
        throw new Error(
          `Offline attachment buffer limit (${OFFLINE_ATTACHMENT_BUFFER_MAX_BYTES} bytes) exceeded; reconnect to Castor daemon or remove queued attachments`,
        );
      }
      attachmentMetas = atts.map((att) => ({
        id: this.generateId(),
        name: att.name,
        mimeType: att.mimeType,
        sizeBytes: att.sizeBytes,
      }));
      this.offlineAttachments.set(id, atts.map(cloneEncodedAttachment));
    }

    const item: QueuedMessageItem = {
      id,
      text,
      ...(attachmentMetas ? { attachments: attachmentMetas } : {}),
      createdAt,
      status: "pending",
    };
    this.offlinePendingIds.add(id);
    const existing = this.queues.get(chatKey);
    if (existing) {
      existing.items.push(item);
      existing.updatedAt = createdAt;
    } else {
      this.queues.set(chatKey, {
        chatKey,
        items: [item],
        paused: false,
        updatedAt: createdAt,
      });
    }
    await this.persist();
    return { queue: this.getOrEmptySnapshot(chatKey), item: cloneItem(item) };
  }

  async remove(
    chatKey: string,
    itemId: string,
  ): Promise<{ removed: boolean; queue: ChatQueueSnapshot; error?: string }> {
    await this.init();
    if (this.canUseBackend() && this.backend) {
      try {
        const prevExists =
          this.queues.get(chatKey)?.items.some((i) => i.id === itemId) ?? false;
        const res = await this.backend.callDaemon<DaemonQueueResult>(
          "daemon.queueMutate",
          { chatKey, action: "remove", itemId },
        );
        const stillPresent = res.queue.items.find((i) => i.id === itemId);
        const queue = this.applyAuthoritativeQueue(res.queue);
        this.offlinePendingIds.delete(itemId);
        if (!stillPresent) {
          this.offlineAttachments.delete(itemId);
        }
        await this.persist();
        if (stillPresent) {
          return {
            removed: false,
            queue,
            error: "Cannot remove an item that is currently dispatching",
          };
        }
        return { removed: prevExists || true, queue };
      } catch (err) {
        if (!isTransportError(err) && this.canUseBackend()) {
          return {
            removed: false,
            queue: this.getOrEmptySnapshot(chatKey),
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }
    }

    const entry = this.queues.get(chatKey);
    const idx = entry ? entry.items.findIndex((i) => i.id === itemId) : -1;
    if (!entry || idx === -1) {
      return {
        removed: false,
        queue: this.getOrEmptySnapshot(chatKey),
        error: "Queue item not found",
      };
    }
    if (entry.items[idx]!.status !== "pending") {
      return {
        removed: false,
        queue: cloneSnapshot(entry),
        error: "Cannot remove an item that is currently dispatching",
      };
    }
    const [removed] = entry.items.splice(idx, 1);
    this.offlinePendingIds.delete(itemId);
    if (removed) {
      this.offlineAttachments.delete(removed.id);
    }
    entry.updatedAt = this.now();
    if (entry.items.length === 0) {
      this.queues.delete(chatKey);
    }
    await this.persist();
    return { removed: true, queue: this.getOrEmptySnapshot(chatKey) };
  }

  async move(
    chatKey: string,
    itemId: string,
    direction: "up" | "down",
  ): Promise<{ moved: boolean; queue: ChatQueueSnapshot; error?: string }> {
    await this.init();
    if (this.canUseBackend() && this.backend) {
      try {
        const prevIdx =
          this.queues.get(chatKey)?.items.findIndex((i) => i.id === itemId) ?? -1;
        const res = await this.backend.callDaemon<DaemonQueueResult>(
          "daemon.queueMutate",
          { chatKey, action: "move", itemId, direction },
        );
        const newIdx = res.queue.items.findIndex((i) => i.id === itemId);
        const queue = this.applyAuthoritativeQueue(res.queue);
        await this.persist();
        return { moved: prevIdx === -1 ? true : newIdx !== prevIdx, queue };
      } catch (err) {
        if (!isTransportError(err) && this.canUseBackend()) {
          return {
            moved: false,
            queue: this.getOrEmptySnapshot(chatKey),
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }
    }

    const entry = this.queues.get(chatKey);
    const idx = entry ? entry.items.findIndex((i) => i.id === itemId) : -1;
    if (!entry || idx === -1) {
      return {
        moved: false,
        queue: this.getOrEmptySnapshot(chatKey),
        error: "Queue item not found",
      };
    }
    if (entry.items[idx]!.status !== "pending") {
      return {
        moved: false,
        queue: cloneSnapshot(entry),
        error: "Cannot move an item that is currently dispatching",
      };
    }
    const targetIdx = direction === "up" ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= entry.items.length) {
      return { moved: false, queue: cloneSnapshot(entry) };
    }
    if (entry.items[targetIdx]!.status !== "pending") {
      return {
        moved: false,
        queue: cloneSnapshot(entry),
        error: "Cannot move ahead of a dispatching item",
      };
    }
    const [item] = entry.items.splice(idx, 1);
    entry.items.splice(targetIdx, 0, item!);
    entry.updatedAt = this.now();
    await this.persist();
    return { moved: true, queue: cloneSnapshot(entry) };
  }

  async edit(
    chatKey: string,
    itemId: string,
    text: string,
  ): Promise<{
    edited: boolean;
    queue: ChatQueueSnapshot;
    item?: QueuedMessageItem;
    error?: string;
  }> {
    await this.init();
    const cachedItem = this.queues.get(chatKey)?.items.find((i) => i.id === itemId);
    if (text.trim().length === 0) {
      const hasKnownAttachments = (cachedItem?.attachments?.length ?? 0) > 0;
      if (!this.canUseBackend() || !this.backend) {
        if (!cachedItem) {
          return {
            edited: false,
            queue: this.getOrEmptySnapshot(chatKey),
            error: "Queue item not found",
          };
        }
        if (!hasKnownAttachments) {
          return {
            edited: false,
            queue: this.getOrEmptySnapshot(chatKey),
            error: "Cannot save empty or whitespace-only message",
          };
        }
      } else if (cachedItem && !hasKnownAttachments) {
        return {
          edited: false,
          queue: this.getOrEmptySnapshot(chatKey),
          error: "Cannot save empty or whitespace-only message",
        };
      }
    }
    if (this.canUseBackend() && this.backend) {
      try {
        const res = await this.backend.callDaemon<DaemonQueueResult>(
          "daemon.queueMutate",
          { chatKey, action: "edit", itemId, text },
        );
        const queue = this.applyAuthoritativeQueue(res.queue);
        await this.persist();
        const item = queue.items.find((i) => i.id === itemId);
        return { edited: Boolean(item), queue, ...(item ? { item } : {}) };
      } catch (err) {
        if (!isTransportError(err) && this.canUseBackend()) {
          return {
            edited: false,
            queue: this.getOrEmptySnapshot(chatKey),
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }
    }

    const entry = this.queues.get(chatKey);
    const item = entry?.items.find((i) => i.id === itemId);
    if (!entry || !item) {
      return {
        edited: false,
        queue: this.getOrEmptySnapshot(chatKey),
        error: "Queue item not found",
      };
    }
    if (item.status !== "pending") {
      return {
        edited: false,
        queue: cloneSnapshot(entry),
        error: "Cannot edit an item that is currently dispatching",
      };
    }
    item.text = text;
    entry.updatedAt = this.now();
    await this.persist();
    return { edited: true, queue: cloneSnapshot(entry), item: cloneItem(item) };
  }

  async clear(
    chatKey: string,
  ): Promise<{ clearedCount: number; queue: ChatQueueSnapshot }> {
    await this.init();
    if (this.canUseBackend() && this.backend) {
      try {
        const prevItems = this.queues.get(chatKey)?.items ?? [];
        const prevCount = prevItems.length;
        const res = await this.backend.callDaemon<DaemonQueueResult>(
          "daemon.queueMutate",
          { chatKey, action: "clear" },
        );
        const keptIds = new Set(res.queue.items.map((i) => i.id));
        for (const prev of prevItems) {
          if (!keptIds.has(prev.id)) {
            this.offlinePendingIds.delete(prev.id);
            this.offlineAttachments.delete(prev.id);
          }
        }
        const queue = this.applyAuthoritativeQueue(res.queue);
        await this.persist();
        return {
          clearedCount: Math.max(0, prevCount - queue.items.length),
          queue,
        };
      } catch (err) {
        if (!isTransportError(err) && this.canUseBackend()) {
          throw err;
        }
      }
    }

    const entry = this.queues.get(chatKey);
    if (!entry) {
      return { clearedCount: 0, queue: this.getOrEmptySnapshot(chatKey) };
    }
    const kept = entry.items.filter((i) => i.status === "dispatching");
    for (const item of entry.items) {
      if (item.status !== "dispatching") {
        this.offlinePendingIds.delete(item.id);
        this.offlineAttachments.delete(item.id);
      }
    }
    const clearedCount = entry.items.length - kept.length;
    if (kept.length === 0) {
      this.queues.delete(chatKey);
    } else {
      entry.items = kept;
      entry.updatedAt = this.now();
    }
    if (clearedCount > 0) {
      await this.persist();
    }
    return { clearedCount, queue: this.getOrEmptySnapshot(chatKey) };
  }

  async setPaused(
    chatKey: string,
    paused: boolean,
    pauseReason?: string,
  ): Promise<ChatQueueSnapshot> {
    await this.init();
    if (this.canUseBackend() && this.backend) {
      try {
        const res = await this.backend.callDaemon<DaemonQueueResult>(
          "daemon.queueMutate",
          {
            chatKey,
            action: "setPaused",
            paused,
            ...(pauseReason !== undefined ? { pauseReason } : {}),
          },
        );
        const queue = this.applyAuthoritativeQueue(res.queue);
        await this.persist();
        return queue;
      } catch (err) {
        if (!isTransportError(err) && this.canUseBackend()) {
          throw err;
        }
      }
    }

    const entry = this.queues.get(chatKey);
    if (!entry) {
      return this.getOrEmptySnapshot(chatKey);
    }
    entry.paused = paused;
    if (paused) {
      if (pauseReason !== undefined) {
        entry.pauseReason = pauseReason;
      }
    } else {
      delete entry.pauseReason;
    }
    entry.updatedAt = this.now();
    if (!entry.paused && entry.items.length === 0) {
      this.queues.delete(chatKey);
    }
    await this.persist();
    return this.getOrEmptySnapshot(chatKey);
  }

  async rekeyTabToChat(
    tabId: number,
    realChatId: string,
  ): Promise<{ migrated: boolean; queue: ChatQueueSnapshot }> {
    await this.init();
    if (isPendingChatId(realChatId)) {
      return { migrated: false, queue: this.getOrEmptySnapshot(`tab:${tabId}`) };
    }
    const tabKey = `tab:${tabId}`;
    if (this.canUseBackend() && this.backend) {
      try {
        const res = await this.backend.callDaemon<DaemonQueueMigrateResult>(
          "daemon.queueMigrate",
          { fromChatKey: tabKey, toChatKey: realChatId },
        );
        this.queues.delete(tabKey);
        const queue = this.applyAuthoritativeQueue(res.queue);
        await this.persist();
        return { migrated: res.migrated, queue };
      } catch (err) {
        if (!isTransportError(err) && this.canUseBackend()) {
          throw err;
        }
      }
    }

    const tabEntry = this.queues.get(tabKey);
    if (!tabEntry) {
      return { migrated: false, queue: this.getOrEmptySnapshot(realChatId) };
    }
    const targetEntry = this.queues.get(realChatId);
    const seenIds = new Set<string>();
    const mergedItems: QueuedMessageItem[] = [];
    for (const item of [...(targetEntry?.items ?? []), ...tabEntry.items]) {
      if (!seenIds.has(item.id)) {
        seenIds.add(item.id);
        mergedItems.push(item);
      }
    }
    const paused = Boolean(targetEntry?.paused || tabEntry.paused);
    const pauseReason = paused
      ? targetEntry?.pauseReason ?? tabEntry.pauseReason
      : undefined;
    this.queues.delete(tabKey);
    if (mergedItems.length > 0 || paused) {
      this.queues.set(realChatId, {
        chatKey: realChatId,
        items: mergedItems,
        paused,
        ...(pauseReason !== undefined ? { pauseReason } : {}),
        updatedAt: this.now(),
      });
    }
    await this.persist();
    return { migrated: true, queue: this.getOrEmptySnapshot(realChatId) };
  }

  async getAttachments(
    chatKey: string,
    itemId: string,
  ): Promise<EncodedAttachment[]> {
    await this.init();
    if (this.canUseBackend() && this.backend) {
      try {
        const res =
          await this.backend.callDaemon<DaemonQueueGetAttachmentsResult>(
            "daemon.queue.getAttachments",
            { chatKey, itemId },
          );
        return (res.attachments ?? []).map(cloneEncodedAttachment);
      } catch (err) {
        if (!isTransportError(err) && this.canUseBackend()) {
          throw err;
        }
      }
    }

    const entry = this.queues.get(chatKey);
    const item = entry?.items.find((i) => i.id === itemId);
    if (!item) {
      throw new Error(`Queue item "${itemId}" not found`);
    }
    if (!item.attachments || item.attachments.length === 0) {
      return [];
    }
    const buffered = this.offlineAttachments.get(itemId);
    if (!buffered || buffered.length === 0) {
      throw new Error(
        `Attachments unavailable offline for queue item "${itemId}"`,
      );
    }
    return buffered.map(cloneEncodedAttachment);
  }

  async claimNextWithAttachments(
    chatKey: string,
    tabId: number,
  ): Promise<{
    item: QueuedMessageItem;
    claimedAttachments?: EncodedAttachment[];
  } | null> {
    await this.init();
    if (this.canUseBackend() && this.backend) {
      try {
        const res = await this.backend.callDaemon<DaemonQueueClaimResult>(
          "daemon.queueClaim",
          { chatKey, tabId },
        );
        this.applyAuthoritativeQueue(res.queue);
        await this.persist();
        if (!res.item) {
          return null;
        }
        const claimedAttachments =
          res.claimedAttachments && res.claimedAttachments.length > 0
            ? res.claimedAttachments.map(cloneEncodedAttachment)
            : undefined;
        return {
          item: cloneItem(res.item),
          ...(claimedAttachments ? { claimedAttachments } : {}),
        };
      } catch (err) {
        if (!isTransportError(err) && this.canUseBackend()) {
          throw err;
        }
      }
    }

    const entry = this.queues.get(chatKey);
    if (!entry || entry.paused || entry.items.length === 0) {
      return null;
    }
    if (entry.items.some((i) => i.status === "dispatching")) {
      return null;
    }
    const head = entry.items[0];
    if (!head || head.status !== "pending") {
      return null;
    }
    const buffered = this.offlineAttachments.get(head.id);
    if (
      head.attachments &&
      head.attachments.length > 0 &&
      (!buffered || buffered.length !== head.attachments.length)
    ) {
      entry.paused = true;
      entry.pauseReason =
        "附件保存在本地守护进程中，离线期间已暂停发送以避免丢失附件";
      entry.updatedAt = this.now();
      await this.persist();
      return null;
    }
    const ts = this.now();
    head.status = "dispatching";
    head.dispatchTabId = tabId;
    head.dispatchStartedAt = ts;
    entry.updatedAt = ts;
    await this.persist();
    const claimedAttachments =
      buffered && buffered.length > 0
        ? buffered.map(cloneEncodedAttachment)
        : undefined;
    return {
      item: cloneItem(head),
      ...(claimedAttachments ? { claimedAttachments } : {}),
    };
  }

  async claimNext(
    chatKey: string,
    tabId: number,
  ): Promise<QueuedMessageItem | null> {
    const claimed = await this.claimNextWithAttachments(chatKey, tabId);
    return claimed ? claimed.item : null;
  }

  async ackDispatched(
    chatKey: string,
    itemId: string,
  ): Promise<ChatQueueSnapshot> {
    await this.init();
    if (this.canUseBackend() && this.backend) {
      try {
        const res = await this.backend.callDaemon<DaemonQueueResult>(
          "daemon.queueAck",
          { chatKey, itemId },
        );
        this.offlinePendingIds.delete(itemId);
        this.offlineAttachments.delete(itemId);
        const queue = this.applyAuthoritativeQueue(res.queue);
        await this.persist();
        return queue;
      } catch (err) {
        if (!isTransportError(err) && this.canUseBackend()) {
          throw err;
        }
      }
    }

    const entry = this.queues.get(chatKey);
    if (!entry) {
      return this.getOrEmptySnapshot(chatKey);
    }
    entry.items = entry.items.filter((i) => i.id !== itemId);
    this.offlinePendingIds.delete(itemId);
    this.offlineAttachments.delete(itemId);
    entry.updatedAt = this.now();
    if (entry.items.length === 0) {
      this.queues.delete(chatKey);
    }
    await this.persist();
    return this.getOrEmptySnapshot(chatKey);
  }

  async rollbackDispatched(
    chatKey: string,
    itemId: string,
    options: { pause: boolean; pauseReason?: string },
  ): Promise<ChatQueueSnapshot> {
    await this.init();
    if (this.canUseBackend() && this.backend) {
      try {
        const res = await this.backend.callDaemon<DaemonQueueResult>(
          "daemon.queueRollback",
          {
            chatKey,
            itemId,
            pause: options.pause,
            ...(options.pauseReason !== undefined
              ? { pauseReason: options.pauseReason }
              : {}),
          },
        );
        const queue = this.applyAuthoritativeQueue(res.queue);
        await this.persist();
        return queue;
      } catch (err) {
        if (!isTransportError(err) && this.canUseBackend()) {
          throw err;
        }
      }
    }

    const entry = this.queues.get(chatKey);
    if (!entry) {
      return this.getOrEmptySnapshot(chatKey);
    }
    const item = entry.items.find((i) => i.id === itemId);
    if (item) {
      item.status = "pending";
      delete item.dispatchTabId;
      delete item.dispatchStartedAt;
    }
    if (options.pause) {
      entry.paused = true;
      if (options.pauseReason !== undefined) {
        entry.pauseReason = options.pauseReason;
      }
    }
    entry.updatedAt = this.now();
    await this.persist();
    return cloneSnapshot(entry);
  }
}
