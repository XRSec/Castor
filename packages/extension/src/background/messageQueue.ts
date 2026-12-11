import type {
  ChatQueueState,
  DaemonQueueClaimResult,
  DaemonQueueEnqueueResult,
  DaemonQueueMigrateResult,
  DaemonQueueResult,
  DaemonQueueSnapshotResult,
  RpcMethod,
} from "@castor/shared";
import type { ChatQueueSnapshot, QueuedMessageItem } from "../shared/messages.js";
import { isPendingChatId } from "./tabPool.js";

export const MESSAGE_QUEUE_STORAGE_KEY = "castor_message_queue_v1";
export const MESSAGE_QUEUE_OFFLINE_IDS_KEY = "castor_message_queue_offline_ids_v1";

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

function cloneItem(item: QueuedMessageItem): QueuedMessageItem {
  return { ...item };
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
  return {
    id: rec.id,
    text: rec.text,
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

function isTransportError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /not connected|closed|timeout|disconnected/i.test(msg);
}

export class MessageQueueStore {
  private readonly queues = new Map<string, InternalQueueEntry>();
  private readonly offlinePendingIds = new Set<string>();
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
    const rawOfflineIds = rawOfflineResult?.[MESSAGE_QUEUE_OFFLINE_IDS_KEY];
    if (Array.isArray(rawOfflineIds)) {
      for (const id of rawOfflineIds) {
        if (typeof id === "string" && id.length > 0) {
          this.offlinePendingIds.add(id);
        }
      }
    }

    const rawMap = rawQueuesResult?.[MESSAGE_QUEUE_STORAGE_KEY];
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
    const payload = {
      [MESSAGE_QUEUE_STORAGE_KEY]: queuesPayload,
      [MESSAGE_QUEUE_OFFLINE_IDS_KEY]: Array.from(this.offlinePendingIds),
    };
    this.persistChain = this.persistChain.then(
      () => this.storage.set(payload),
      () => this.storage.set(payload),
    );
    return this.persistChain;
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
          const enqueued = await this.backend.callDaemon<DaemonQueueEnqueueResult>(
            "daemon.queueEnqueue",
            { chatKey, text: item.text, id: item.id, createdAt: item.createdAt },
          );
          backendQueues[chatKey] = enqueued.queue;
          backendItemIds.add(item.id);
          this.offlinePendingIds.delete(item.id);
        }
      }
    }

    this.queues.clear();
    this.offlinePendingIds.clear();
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
  ): Promise<{ queue: ChatQueueSnapshot; item: QueuedMessageItem }> {
    await this.init();
    if (text.trim().length === 0) {
      throw new Error("Cannot enqueue empty or whitespace-only message");
    }
    const id = this.generateId();
    const createdAt = this.now();
    if (this.canUseBackend() && this.backend) {
      try {
        const res = await this.backend.callDaemon<DaemonQueueEnqueueResult>(
          "daemon.queueEnqueue",
          { chatKey, text, id, createdAt },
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

    const item: QueuedMessageItem = { id, text, createdAt, status: "pending" };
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
    entry.items.splice(idx, 1);
    this.offlinePendingIds.delete(itemId);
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
    if (text.trim().length === 0) {
      return {
        edited: false,
        queue: this.getOrEmptySnapshot(chatKey),
        error: "Cannot save empty or whitespace-only message",
      };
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
        const prevCount = this.queues.get(chatKey)?.items.length ?? 0;
        const res = await this.backend.callDaemon<DaemonQueueResult>(
          "daemon.queueMutate",
          { chatKey, action: "clear" },
        );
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

  async claimNext(
    chatKey: string,
    tabId: number,
  ): Promise<QueuedMessageItem | null> {
    await this.init();
    if (this.canUseBackend() && this.backend) {
      try {
        const res = await this.backend.callDaemon<DaemonQueueClaimResult>(
          "daemon.queueClaim",
          { chatKey, tabId },
        );
        this.applyAuthoritativeQueue(res.queue);
        await this.persist();
        return res.item ? cloneItem(res.item) : null;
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
    const ts = this.now();
    head.status = "dispatching";
    head.dispatchTabId = tabId;
    head.dispatchStartedAt = ts;
    entry.updatedAt = ts;
    await this.persist();
    return cloneItem(head);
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
