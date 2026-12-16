import type {
  ChatQueueState,
  EncodedAttachment,
  QueuedAttachmentMeta,
  RpcMethod,
} from "@castor/shared";
import { TurnState, type TurnState as TurnStateType } from "@castor/shared";
import {
  MESSAGE_QUEUE_OFFLINE_ATTACHMENTS_KEY,
  MESSAGE_QUEUE_STORAGE_KEY,
  MessageQueueStore,
  OFFLINE_ATTACHMENT_BUFFER_MAX_BYTES,
  resolveQueueChatKey,
  type QueueBackendClient,
  type QueueStorageAdapter,
} from "./messageQueue.js";
import {
  QUEUE_DRAIN_SETTLE_MS,
  QueueDrainCoordinator,
} from "./queueCoordinator.js";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(
      `${message}: expected ${String(expected)}, got ${String(actual)}`,
    );
  }
}

function assertTrue(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function createMemoryStorage(
  initial: Record<string, unknown> = {},
): QueueStorageAdapter & { data: Record<string, unknown> } {
  const data: Record<string, unknown> = structuredClone(initial);
  return {
    data,
    async get(key: string) {
      return key in data ? { [key]: structuredClone(data[key]) } : {};
    },
    async set(items: Record<string, unknown>) {
      for (const [k, v] of Object.entries(items)) {
        data[k] = structuredClone(v);
      }
    },
  };
}

async function testFifoCrudAndMultilinePreservation(): Promise<void> {
  let now = 1000;
  let seq = 1;
  const storage = createMemoryStorage();
  const store = new MessageQueueStore({
    storage,
    now: () => ++now,
    generateId: () => `id-${seq++}`,
  });

  assertEqual(
    resolveQueueChatKey(42, "pending"),
    "tab:42",
    "pending chatId falls back to tab key",
  );
  assertEqual(
    resolveQueueChatKey(42, "chat_abc"),
    "chat_abc",
    "real chatId takes precedence",
  );

  let threwBlank = false;
  try {
    await store.enqueue("chat_1", "   \n\t  ");
  } catch {
    threwBlank = true;
  }
  assertTrue(threwBlank, "blank enqueue rejected");

  const first = await store.enqueue("chat_1", "line 1\nline 2");
  const second = await store.enqueue("chat_1", "  keep indent\nline 3");
  const third = await store.enqueue("chat_1", "third");

  assertEqual(first.item.text, "line 1\nline 2", "multiline preserved");
  assertEqual(
    second.item.text,
    "  keep indent\nline 3",
    "leading spaces and multiline preserved",
  );
  assertEqual(third.queue.items.length, 3, "3 items enqueued");
  assertTrue(store.hasProtectedQueue(99, "chat_1"), "hasProtectedQueue true");

  // Move third up -> [first, third, second]
  const movedUp = await store.move("chat_1", third.item.id, "up");
  assertTrue(movedUp.moved, "move up succeeded");
  assertEqual(movedUp.queue.items[1]!.id, third.item.id, "third moved to index 1");

  // Move third down -> [first, second, third]
  const movedDown = await store.move("chat_1", third.item.id, "down");
  assertTrue(movedDown.moved, "move down succeeded");
  assertEqual(movedDown.queue.items[2]!.id, third.item.id, "third moved back");

  // Edit second
  const edited = await store.edit("chat_1", second.item.id, "edited\nmultiline");
  assertTrue(edited.edited, "edit succeeded");
  assertEqual(
    edited.queue.items[1]!.text,
    "edited\nmultiline",
    "edited text updated",
  );

  // Remove second
  const removed = await store.remove("chat_1", second.item.id);
  assertTrue(removed.removed, "remove succeeded");
  assertEqual(removed.queue.items.length, 2, "2 items remain after remove");

  // Clear all remaining
  const cleared = await store.clear("chat_1");
  assertEqual(cleared.clearedCount, 2, "cleared 2 items");
  assertEqual(cleared.queue.items.length, 0, "queue empty after clear");
  assertTrue(!store.hasProtectedQueue(99, "chat_1"), "hasProtectedQueue false");
}

async function testPersistenceAndColdStartCrashRecovery(): Promise<void> {
  const storage = createMemoryStorage();
  let seq = 1;
  const store1 = new MessageQueueStore({
    storage,
    now: () => 5000,
    generateId: () => `m-${seq++}`,
  });

  await store1.enqueue("chat_persist", "first prompt");
  await store1.enqueue("chat_persist", "second prompt");
  const claimed = await store1.claimNext("chat_persist", 7);
  assertTrue(claimed !== null, "claimed head item");
  assertEqual(claimed!.status, "dispatching", "item marked dispatching");

  // Simulate Service Worker restart with a new store instance reading same storage
  const store2 = new MessageQueueStore({ storage, now: () => 6000 });
  await store2.init();
  const recovered = await store2.getQueue("chat_persist");

  assertTrue(recovered.paused, "queue auto-paused after SW cold-start recovery");
  assertTrue(
    Boolean(recovered.pauseReason && recovered.pauseReason.length > 0),
    "cold-start recovery sets pauseReason",
  );
  assertEqual(recovered.items.length, 2, "both items preserved");
  assertEqual(
    recovered.items[0]!.status,
    "pending",
    "lingering dispatching item reset to pending",
  );
  assertEqual(
    recovered.items[0]!.dispatchTabId,
    undefined,
    "dispatchTabId cleared",
  );
  assertEqual(
    recovered.items[0]!.dispatchStartedAt,
    undefined,
    "dispatchStartedAt cleared",
  );

  // Verify persisted state in storage was also updated immediately
  const rawStored = storage.data[MESSAGE_QUEUE_STORAGE_KEY] as Record<
    string,
    { paused: boolean; items: Array<{ status: string }> }
  >;
  assertTrue(rawStored["chat_persist"]!.paused, "recovered pause persisted");
  assertEqual(
    rawStored["chat_persist"]!.items[0]!.status,
    "pending",
    "recovered pending status persisted",
  );
}

async function testRekeyTabToChatMerge(): Promise<void> {
  const storage = createMemoryStorage();
  let seq = 1;
  const store = new MessageQueueStore({
    storage,
    now: () => 1000,
    generateId: () => `k-${seq++}`,
  });

  const existing = await store.enqueue("real_chat", "existing");
  await store.setPaused("real_chat", true, "existing pause");
  await store.enqueue("tab:12", "from tab 1");
  await store.enqueue("tab:12", "from tab 2");

  // Pending chatIds must be ignored
  const ignored = await store.rekeyTabToChat(12, "pending:12");
  assertTrue(!ignored.migrated, "pending chatId ignored for rekey");
  assertTrue(store.hasProtectedQueue(12), "tab:12 still protected");

  const migrated = await store.rekeyTabToChat(12, "real_chat");
  assertTrue(migrated.migrated, "rekey migrated tab:12 into real_chat");
  assertEqual(migrated.queue.chatKey, "real_chat", "chatKey is real_chat");
  assertEqual(migrated.queue.items.length, 3, "3 items merged");
  assertEqual(migrated.queue.items[0]!.id, existing.item.id, "existing item first");
  assertEqual(migrated.queue.items[1]!.text, "from tab 1", "tab item 1 preserved");
  assertEqual(migrated.queue.items[2]!.text, "from tab 2", "tab item 2 preserved");
  assertTrue(migrated.queue.paused, "pause state preserved across merge");
  assertEqual(
    migrated.queue.pauseReason,
    "existing pause",
    "pauseReason preserved",
  );

  const oldTabQueue = await store.getQueue("tab:12");
  assertEqual(oldTabQueue.items.length, 0, "old tab:12 queue cleared");
}

async function testAtomicClaimAckRollbackAndMoveProtection(): Promise<void> {
  const storage = createMemoryStorage();
  let seq = 1;
  const store = new MessageQueueStore({
    storage,
    now: () => 2000,
    generateId: () => `c-${seq++}`,
  });

  const a = await store.enqueue("chat_c", "A");
  const b = await store.enqueue("chat_c", "B");

  const claimed1 = await store.claimNext("chat_c", 5);
  assertEqual(claimed1?.id, a.item.id, "claimed A");

  // Anti-reentrancy: second claim while A is dispatching returns null
  const claimed2 = await store.claimNext("chat_c", 5);
  assertEqual(claimed2, null, "concurrent claimNext blocked while dispatching");

  // Cannot move B ahead of dispatching A, cannot remove A
  const moveAhead = await store.move("chat_c", b.item.id, "up");
  assertTrue(!moveAhead.moved, "cannot move pending item ahead of dispatching head");
  const removeDispatching = await store.remove("chat_c", a.item.id);
  assertTrue(!removeDispatching.removed, "cannot remove dispatching item");

  // Rollback without pause (busy)
  const rolledBackBusy = await store.rollbackDispatched("chat_c", a.item.id, {
    pause: false,
  });
  assertTrue(!rolledBackBusy.paused, "busy rollback does not pause");
  assertEqual(rolledBackBusy.items[0]!.status, "pending", "A restored to pending");

  // Claim again, rollback with pause
  await store.claimNext("chat_c", 5);
  const rolledBackErr = await store.rollbackDispatched("chat_c", a.item.id, {
    pause: true,
    pauseReason: "send failed",
  });
  assertTrue(rolledBackErr.paused, "error rollback pauses queue");
  assertEqual(rolledBackErr.pauseReason, "send failed", "pauseReason recorded");

  // Unpause, claim, ack
  await store.setPaused("chat_c", false);
  await store.claimNext("chat_c", 5);
  const afterAck = await store.ackDispatched("chat_c", a.item.id);
  assertEqual(afterAck.items.length, 1, "A removed on ack");
  assertEqual(afterAck.items[0]!.id, b.item.id, "B is now head");

  // Remove B -> queue becomes empty and pause clears
  await store.setPaused("chat_c", true, "manual pause");
  const afterRemoveB = await store.remove("chat_c", b.item.id);
  assertEqual(afterRemoveB.queue.items.length, 0, "queue empty");
  assertTrue(!afterRemoveB.queue.paused, "paused reset when queue becomes empty");
  assertEqual(afterRemoveB.queue.pauseReason, undefined, "pauseReason cleared");
}

async function testQueueDrainCoordinator(): Promise<void> {
  const storage = createMemoryStorage();
  let seq = 1;
  const store = new MessageQueueStore({
    storage,
    now: () => 3000,
    generateId: () => `d-${seq++}`,
  });

  let tabState: TurnStateType = TurnState.IDLE;
  let tabChatId: string | undefined = "chat_coord";
  let mcpBusy = false;
  let drifted = false;
  const broadcasts: string[] = [];
  const dispatchedPrompts: Array<{ tabId: number; prompt: string }> = [];
  let nextResponse: { ok: boolean; busy?: boolean; error?: string } = { ok: true };

  // Fake deterministic scheduler
  let scheduledFn: (() => void) | null = null;
  let scheduledMs = 0;

  const coordinator = new QueueDrainCoordinator({
    queueStore: store,
    getTabState: () => tabState,
    setTabState: (_tabId, s) => {
      tabState = s;
    },
    getTabChatId: () => tabChatId,
    hasTabDrifted: () => drifted,
    isMcpBusy: () => mcpBusy,
    sendDispatchPrompt: async (tabId, msg) => {
      dispatchedPrompts.push({ tabId, prompt: msg.prompt });
      return nextResponse;
    },
    broadcastQueueUpdated: (q) => {
      broadcasts.push(`${q.chatKey}:${q.items.length}:paused=${q.paused}`);
    },
    schedule: (fn, ms) => {
      scheduledFn = fn;
      scheduledMs = ms;
      return 1 as unknown as ReturnType<typeof setTimeout>;
    },
    cancelSchedule: () => {
      scheduledFn = null;
    },
  });

  await store.enqueue("chat_coord", "msg 1");
  await store.enqueue("chat_coord", "msg 2");

  // 1. STREAMING -> IDLE schedules 350ms settle drain
  await coordinator.onTurnStateChanged({
    tabId: 10,
    chatId: "chat_coord",
    state: TurnState.IDLE,
    previousState: TurnState.STREAMING,
  });
  assertEqual(scheduledMs, QUEUE_DRAIN_SETTLE_MS, "schedules 350ms settle timer");
  assertTrue(scheduledFn !== null, "drain timer scheduled");

  // Fire timer -> dispatches msg 1
  const fn1 = scheduledFn!;
  scheduledFn = null;
  fn1();
  await new Promise((r) => setTimeout(r, 10));

  assertEqual(dispatchedPrompts.length, 1, "dispatched msg 1");
  assertEqual(dispatchedPrompts[0]!.prompt, "msg 1", "msg 1 prompt sent");
  assertEqual(tabState, TurnState.DISPATCHING, "tab state reserved as DISPATCHING");

  // 2. Simulate busy response -> rollback without pause
  tabState = TurnState.IDLE;
  nextResponse = { ok: false, busy: true };
  await coordinator.dispatchNextNow(10, "chat_coord");
  const afterBusy = await store.getQueue("chat_coord");
  assertTrue(!afterBusy.paused, "busy response does not pause queue");
  assertEqual(afterBusy.items.length, 1, "msg 2 still in queue");
  assertEqual(tabState, TurnState.IDLE, "tab state reverted to IDLE on busy");

  // 3. Simulate TurnState.ERROR -> auto-pauses queue
  await coordinator.onTurnStateChanged({
    tabId: 10,
    chatId: "chat_coord",
    state: TurnState.ERROR,
    previousState: TurnState.STREAMING,
    error: "Model overloaded",
  });
  const afterError = await store.getQueue("chat_coord");
  assertTrue(afterError.paused, "ERROR state auto-pauses queue");
  assertEqual(afterError.pauseReason, "Model overloaded", "error reason preserved");

  // 4. Unpause and test NEEDS_HUMAN_APPROVAL cancels drain
  await store.setPaused("chat_coord", false);
  await coordinator.onTurnStateChanged({
    tabId: 10,
    chatId: "chat_coord",
    state: TurnState.IDLE,
    previousState: TurnState.STREAMING,
  });
  assertTrue(scheduledFn !== null, "timer scheduled");
  await coordinator.onTurnStateChanged({
    tabId: 10,
    chatId: "chat_coord",
    state: TurnState.NEEDS_HUMAN_APPROVAL,
    previousState: TurnState.STREAMING,
  });
  assertTrue(scheduledFn === null, "NEEDS_HUMAN_APPROVAL cancels pending drain");

  // 5. MCP busy & drift guards skip dispatch
  mcpBusy = true;
  await coordinator.dispatchNextNow(10, "chat_coord");
  assertEqual((await store.getQueue("chat_coord")).items.length, 1, "skipped when MCP busy");
  mcpBusy = false;

  drifted = true;
  await coordinator.dispatchNextNow(10, "chat_coord");
  assertEqual((await store.getQueue("chat_coord")).items.length, 1, "skipped when tab drifted");
  drifted = false;

  // 6. Failure response -> rollback & pause
  nextResponse = { ok: false, error: "Composer missing" };
  await coordinator.dispatchNextNow(10, "chat_coord");
  const afterFail = await store.getQueue("chat_coord");
  assertTrue(afterFail.paused, "failure pauses queue");
  assertEqual(afterFail.pauseReason, "Composer missing", "failure reason saved");
  assertTrue(broadcasts.length > 0, "broadcasts emitted");
}

async function testBackendAuthoritativeAndOfflineSync(): Promise<void> {
  const storage = createMemoryStorage();
  let connected = true;
  const backendQueues = new Map<string, ChatQueueState>();
  const rpcCalls: string[] = [];

  const getOrInit = (chatKey: string): ChatQueueState => {
    const existing = backendQueues.get(chatKey);
    if (existing) return existing;
    return { chatKey, items: [], paused: false, updatedAt: 1000 };
  };

  const backend: QueueBackendClient = {
    isConnected: () => connected,
    async callDaemon<TResult>(method: RpcMethod, params?: unknown): Promise<TResult> {
      rpcCalls.push(method);
      const p = (params ?? {}) as Record<string, unknown>;
      if (method === "daemon.queueGet") {
        return { queue: structuredClone(getOrInit(String(p.chatKey))) } as TResult;
      }
      if (method === "daemon.queueSnapshot") {
        const queues: Record<string, ChatQueueState> = {};
        for (const [k, v] of backendQueues.entries()) {
          queues[k] = structuredClone(v);
        }
        return { queues } as TResult;
      }
      if (method === "daemon.queueEnqueue") {
        const chatKey = String(p.chatKey);
        const q = getOrInit(chatKey);
        const item = {
          id: String(p.id ?? "srv-id"),
          text: String(p.text),
          createdAt: Number(p.createdAt ?? 1000),
          status: "pending" as const,
        };
        if (!q.items.some((i) => i.id === item.id)) {
          q.items.push(item);
        }
        q.updatedAt = 2000;
        backendQueues.set(chatKey, q);
        return { queue: structuredClone(q), item: structuredClone(item) } as TResult;
      }
      if (method === "daemon.queueClaim") {
        const chatKey = String(p.chatKey);
        const q = getOrInit(chatKey);
        const head = q.items[0] ?? null;
        if (head) {
          head.status = "dispatching";
          head.dispatchTabId = Number(p.tabId);
        }
        return { item: head ? structuredClone(head) : null, queue: structuredClone(q) } as TResult;
      }
      if (method === "daemon.queueAck") {
        const chatKey = String(p.chatKey);
        const q = getOrInit(chatKey);
        q.items = q.items.filter((i) => i.id !== String(p.itemId));
        if (q.items.length === 0) backendQueues.delete(chatKey);
        return { queue: structuredClone(q) } as TResult;
      }
      throw new Error(`Unexpected RPC method: ${method}`);
    },
  };

  let seq = 1;
  const store = new MessageQueueStore({
    storage,
    backend,
    now: () => 2000,
    generateId: () => `loc-${seq++}`,
  });

  // (a) Backend-authoritative RPC flow when connected
  await store.enqueue("chat_auth", "online-1");
  assertTrue(rpcCalls.includes("daemon.queueEnqueue"), "online enqueue calls daemon.queueEnqueue");
  assertTrue(store.hasProtectedQueue(1, "chat_auth"), "hot cache synced");

  const claimed = await store.claimNext("chat_auth", 1);
  assertEqual(claimed?.text, "online-1", "online claimNext returns backend item");
  await store.ackDispatched("chat_auth", claimed!.id);
  assertTrue(!store.hasProtectedQueue(1, "chat_auth"), "hot cache cleared after ack");

  // (b) Offline fallback + lossless syncWithBackend on reconnect
  connected = false;
  const off1 = await store.enqueue("chat_sync", "offline-msg");
  assertEqual(off1.queue.items.length, 1, "offline enqueue stored in local hot cache");

  // Simulate another client adding an item on backend while extension was offline
  backendQueues.set("chat_sync", {
    chatKey: "chat_sync",
    items: [
      { id: "remote-1", text: "from-cli", createdAt: 1500, status: "pending" },
    ],
    paused: false,
    updatedAt: 1500,
  });

  connected = true;
  const synced = await store.syncWithBackend();
  assertTrue(synced.length >= 1, "syncWithBackend returns reconciled queues");
  const merged = await store.getQueue("chat_sync");
  assertEqual(merged.items.length, 2, "remote + offline items merged losslessly");
  assertEqual(merged.items[0]!.id, "remote-1", "remote item preserved");
  assertEqual(merged.items[1]!.id, off1.item.id, "offline item pushed to backend");

  // (c) getQueue pulls authoritative backend state on refresh
  backendQueues.set("chat_sync", {
    chatKey: "chat_sync",
    items: [],
    paused: false,
    updatedAt: 3000,
  });
  const refreshed = await store.getQueue("chat_sync");
  assertEqual(refreshed.items.length, 0, "getQueue reflects authoritative backend state");
}

async function testAttachmentsOfflineSyncAndCoordinator(): Promise<void> {
  const storage = createMemoryStorage();
  let connected = false;
  const backendQueues = new Map<string, ChatQueueState>();
  const backendBlobs = new Map<string, EncodedAttachment[]>();

  const getOrInit = (chatKey: string): ChatQueueState => {
    const existing = backendQueues.get(chatKey);
    if (existing) return existing;
    return { chatKey, items: [], paused: false, updatedAt: 1000 };
  };

  const backend: QueueBackendClient = {
    isConnected: () => connected,
    async callDaemon<TResult>(method: RpcMethod, params?: unknown): Promise<TResult> {
      const p = (params ?? {}) as Record<string, unknown>;
      if (method === "daemon.queueSnapshot") {
        const queues: Record<string, ChatQueueState> = {};
        for (const [k, v] of backendQueues.entries()) {
          queues[k] = structuredClone(v);
        }
        return { queues } as TResult;
      }
      if (method === "daemon.queueGet") {
        return { queue: structuredClone(getOrInit(String(p.chatKey))) } as TResult;
      }
      if (method === "daemon.queueEnqueue") {
        const chatKey = String(p.chatKey);
        const q = getOrInit(chatKey);
        const rawAtts = (p.attachments as EncodedAttachment[] | undefined) ?? [];
        const metas: QueuedAttachmentMeta[] | undefined =
          rawAtts.length > 0
            ? rawAtts.map((a, idx) => ({
                id: `srv-blob-${p.id ?? "x"}-${idx}`,
                name: a.name,
                mimeType: a.mimeType,
                sizeBytes: a.sizeBytes,
              }))
            : undefined;
        const item = {
          id: String(p.id ?? "srv-id"),
          text: String(p.text ?? ""),
          ...(metas ? { attachments: metas } : {}),
          createdAt: Number(p.createdAt ?? 1000),
          status: "pending" as const,
        };
        if (!q.items.some((i) => i.id === item.id)) {
          q.items.push(item);
          if (rawAtts.length > 0) {
            backendBlobs.set(item.id, structuredClone(rawAtts));
          }
        }
        q.updatedAt = 2000;
        backendQueues.set(chatKey, q);
        return { queue: structuredClone(q), item: structuredClone(item) } as TResult;
      }
      if (method === "daemon.queueMutate" && p.action === "setPaused") {
        const chatKey = String(p.chatKey);
        const q = getOrInit(chatKey);
        q.paused = Boolean(p.paused);
        if (q.paused && typeof p.pauseReason === "string") {
          q.pauseReason = p.pauseReason;
        } else if (!q.paused) {
          delete q.pauseReason;
        }
        return { queue: structuredClone(q) } as TResult;
      }
      if (method === "daemon.queueMutate" && p.action === "edit") {
        const chatKey = String(p.chatKey);
        const q = getOrInit(chatKey);
        const item = q.items.find((i) => i.id === String(p.itemId));
        if (item) {
          item.text = String(p.text ?? "");
        }
        return { queue: structuredClone(q) } as TResult;
      }
      if (method === "daemon.queueClaim") {
        const chatKey = String(p.chatKey);
        const q = getOrInit(chatKey);
        const head = q.items.find((i) => i.status === "pending") ?? null;
        if (head) {
          head.status = "dispatching";
          head.dispatchTabId = Number(p.tabId);
        }
        const claimedAttachments = head ? backendBlobs.get(head.id) : undefined;
        return {
          item: head ? structuredClone(head) : null,
          queue: structuredClone(q),
          ...(claimedAttachments ? { claimedAttachments: structuredClone(claimedAttachments) } : {}),
        } as TResult;
      }
      if (method === "daemon.queue.getAttachments") {
        const atts = backendBlobs.get(String(p.itemId)) ?? [];
        return { attachments: structuredClone(atts) } as TResult;
      }
      if (method === "daemon.queueAck") {
        const chatKey = String(p.chatKey);
        const q = getOrInit(chatKey);
        q.items = q.items.filter((i) => i.id !== String(p.itemId));
        backendBlobs.delete(String(p.itemId));
        return { queue: structuredClone(q) } as TResult;
      }
      if (method === "daemon.queueMigrate") {
        const toChatKey = String(p.toChatKey);
        return { migrated: false, queue: structuredClone(getOrInit(toChatKey)) } as TResult;
      }
      if (method === "daemon.queueRollback") {
        const chatKey = String(p.chatKey);
        const q = getOrInit(chatKey);
        const item = q.items.find((i) => i.id === String(p.itemId));
        if (item) {
          item.status = "pending";
          delete item.dispatchTabId;
        }
        if (p.pause) {
          q.paused = true;
          if (typeof p.pauseReason === "string") q.pauseReason = p.pauseReason;
        }
        return { queue: structuredClone(q) } as TResult;
      }
      throw new Error(`Unexpected RPC method: ${method}`);
    },
  };

  let seq = 1;
  const store = new MessageQueueStore({
    storage,
    backend,
    now: () => 5000,
    generateId: () => `att-${seq++}`,
  });

  const sampleAtt: EncodedAttachment = {
    name: "screenshot.png",
    mimeType: "image/png",
    base64: "iVBORw0KGgo=",
    sizeBytes: 8,
  };

  // 1. Offline pure-attachment enqueue + empty-text edit allowed
  const offEnq = await store.enqueue("chat_att", "", [sampleAtt]);
  assertEqual(offEnq.item.text, "", "pure-attachment enqueue allows empty text");
  assertEqual(offEnq.item.attachments?.length, 1, "attachment metadata stored");
  const offAtts = await store.getAttachments("chat_att", offEnq.item.id);
  assertEqual(offAtts[0]?.base64, sampleAtt.base64, "offline getAttachments returns buffered attachment");

  const offEdited = await store.edit("chat_att", offEnq.item.id, "   ");
  assertTrue(offEdited.edited, "empty-text edit allowed when item has attachments");

  // 2. Offline attachment buffer cap enforced cleanly
  let threwOverCap = false;
  try {
    await store.enqueue("chat_att", "too big", [
      {
        name: "huge.png",
        mimeType: "image/png",
        base64: "AAAA",
        sizeBytes: OFFLINE_ATTACHMENT_BUFFER_MAX_BYTES + 1,
      },
    ]);
  } catch {
    threwOverCap = true;
  }
  assertTrue(threwOverCap, "offline buffer cap rejects oversized attachments");

  // 3. Persistence across reload + syncWithBackend uploads buffered attachments & cleans buffer
  const storeReloaded = new MessageQueueStore({
    storage,
    backend,
    now: () => 5100,
    generateId: () => `att-${seq++}`,
  });
  await storeReloaded.init();
  const reloadedOffAtts = await storeReloaded.getAttachments("chat_att", offEnq.item.id);
  assertEqual(reloadedOffAtts[0]?.name, "screenshot.png", "offline attachment persisted across reload");

  connected = true;
  await storeReloaded.syncWithBackend();
  const storedBufAfterSync = storage.data[MESSAGE_QUEUE_OFFLINE_ATTACHMENTS_KEY] as Record<string, unknown>;
  assertEqual(Object.keys(storedBufAfterSync).length, 0, "offline attachment buffer cleared after sync");

  const onlineAtts = await storeReloaded.getAttachments("chat_att", offEnq.item.id);
  assertEqual(onlineAtts[0]?.base64, sampleAtt.base64, "online getAttachments fetches via RPC");

  // 4. Online empty-text edit allowed
  const onlineEdited = await storeReloaded.edit("chat_att", offEnq.item.id, "");
  assertTrue(onlineEdited.edited, "online empty-text edit allowed with attachments");

  // 5. Coordinator forwards attachments and pauses on blockedByDraftAttachments
  let tabState: TurnStateType = TurnState.IDLE;
  const sentMessages: Array<{ prompt: string; attachments?: EncodedAttachment[] }> = [];
  let dispatchResponse: {
    ok: boolean;
    busy?: boolean;
    blockedByDraftAttachments?: boolean;
    error?: string;
  } = {
    ok: false,
    blockedByDraftAttachments: true,
    error: "Draft has unsent attachments",
  };

  const coordinator = new QueueDrainCoordinator({
    queueStore: storeReloaded,
    getTabState: () => tabState,
    setTabState: (_tabId, s) => {
      tabState = s;
    },
    getTabChatId: () => "chat_att",
    hasTabDrifted: () => false,
    isMcpBusy: () => false,
    sendDispatchPrompt: async (_tabId, msg) => {
      sentMessages.push({ prompt: msg.prompt, attachments: msg.attachments });
      return dispatchResponse;
    },
    broadcastQueueUpdated: () => {},
  });

  await coordinator.dispatchNextNow(20, "chat_att");
  assertEqual(sentMessages.length, 1, "coordinator dispatched queued item");
  assertEqual(sentMessages[0]!.attachments?.length, 1, "coordinator forwarded claimedAttachments");
  assertEqual(sentMessages[0]!.attachments?.[0]?.base64, sampleAtt.base64, "attachment payload forwarded intact");
  const pausedAfterDraftBlock = await storeReloaded.getQueue("chat_att");
  assertTrue(pausedAfterDraftBlock.paused, "blockedByDraftAttachments pauses queue");
  assertEqual(
    pausedAfterDraftBlock.pauseReason,
    "Draft has unsent attachments",
    "blockedByDraftAttachments sets pauseReason",
  );
  assertEqual(tabState, TurnState.IDLE, "tab state reverted to IDLE");

  // Unpause & dispatch successfully
  await storeReloaded.setPaused("chat_att", false);
  dispatchResponse = { ok: true };
  await coordinator.dispatchNextNow(20, "chat_att");
  const afterSuccess = await storeReloaded.getQueue("chat_att");
  assertEqual(afterSuccess.items.length, 0, "item acked after successful attachment dispatch");

  // Server-persisted attachment item MUST NOT dispatch without attachments when backend disconnects
  connected = true;
  const serverItem = await storeReloaded.enqueue("chat_att", "keep attachment", [sampleAtt]);
  assertEqual(serverItem.item.attachments?.length, 1, "server-persisted item has attachment meta");
  connected = false;
  const offlineClaim = await storeReloaded.claimNextWithAttachments("chat_att", 20);
  assertEqual(offlineClaim, null, "offline claim refuses to drop server-persisted attachments");
  const pausedOffline = await storeReloaded.getQueue("chat_att");
  assertTrue(pausedOffline.paused, "queue auto-paused while server attachment is unavailable offline");
  assertTrue(Boolean(pausedOffline.pauseReason), "pause reason explains offline attachment guard");
}

async function run(): Promise<void> {
  await testFifoCrudAndMultilinePreservation();
  await testPersistenceAndColdStartCrashRecovery();
  await testRekeyTabToChatMerge();
  await testAtomicClaimAckRollbackAndMoveProtection();
  await testQueueDrainCoordinator();
  await testBackendAuthoritativeAndOfflineSync();
  await testAttachmentsOfflineSyncAndCoordinator();
  console.log("messageQueue.test.ts: all 7 test suites passed");
}

run().catch((err) => {
  console.error(err);
  throw err;
});
