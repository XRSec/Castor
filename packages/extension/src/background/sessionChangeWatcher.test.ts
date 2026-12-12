import type { SidebarChatItem } from "../shared/messages.js";
import {
  AUTO_OPEN_COOLDOWN_MS,
  INTENTIONAL_CLOSE_SUPPRESSION_MS,
  MANUAL_CLOSE_SUPPRESSION_MS,
  SESSION_CHANGE_BASELINE_STORAGE_KEY,
  SessionChangeWatcher,
  type SessionChangeStorageAdapter,
} from "./sessionChangeWatcher.js";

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

function makeChat(
  chatId: string,
  index: number,
  overrides: Partial<SidebarChatItem> = {},
): SidebarChatItem {
  return {
    chatId,
    title: `Chat ${chatId}`,
    url: `https://gemini.google.com/app/${chatId}`,
    index,
    isActive: false,
    ...overrides,
  };
}

function createMemoryStorage(): {
  adapter: SessionChangeStorageAdapter;
  data: Map<string, unknown>;
} {
  const data = new Map<string, unknown>();
  return {
    data,
    adapter: {
      async get(key: string): Promise<Record<string, unknown>> {
        if (data.has(key)) {
          return { [key]: structuredClone(data.get(key)) };
        }
        return {};
      },
      async set(items: Record<string, unknown>): Promise<void> {
        for (const [k, v] of Object.entries(items)) {
          data.set(k, structuredClone(v));
        }
      },
    },
  };
}

async function testColdStartBaseline(): Promise<void> {
  const { adapter } = createMemoryStorage();
  const watcher = new SessionChangeWatcher({ storage: adapter, now: () => 1_000 });
  await watcher.init();

  const plan = watcher.processSnapshot({
    source: "dom",
    chats: [
      makeChat("open-1", 0, { isActive: true }),
      makeChat("unopened-1", 1, { isActive: true, updatedAtMs: 900 }),
      makeChat("unopened-2", 2),
    ],
    isChatOpen: (id) => id === "open-1",
    isChatIdle: (id) => id === "open-1",
  });

  assertEqual(plan.toOpen.length, 0, "cold start must not auto-open");
  assertEqual(plan.toReload.length, 0, "cold start must not reload");
  assertEqual(
    plan.newlyObserved.map((c) => c.chatId).join(","),
    "unopened-1,unopened-2",
    "cold start must still report newlyObserved unopened chats",
  );
}

async function testPinnedRankRiseOpenAndReload(): Promise<void> {
  const { adapter } = createMemoryStorage();
  let now = 10_000;
  const watcher = new SessionChangeWatcher({ storage: adapter, now: () => now });
  await watcher.init();

  watcher.processSnapshot({
    source: "dom",
    chats: [
      makeChat("p0", 0, { isPinned: true }),
      makeChat("p1", 1, { isPinned: true }),
      makeChat("p2", 2, { isPinned: true }),
    ],
    isChatOpen: (id) => id === "p1",
    isChatIdle: (id) => id === "p1",
  });

  now += 5_000;
  const plan = watcher.processSnapshot({
    source: "dom",
    chats: [
      makeChat("p2", 0, { isPinned: true }),
      makeChat("p1", 1, { isPinned: true }),
      makeChat("p0", 2, { isPinned: true }),
    ],
    isChatOpen: (id) => id === "p1",
    isChatIdle: (id) => id === "p1",
  });

  assertEqual(
    plan.toOpen.map((c) => c.chatId).join(","),
    "p2",
    "pinned rank rise 2->0 on unopened chat should trigger open",
  );
  assertEqual(plan.toReload.length, 0, "p1 stayed at pinnedIndex 1");

  now += 5_000;
  const plan2 = watcher.processSnapshot({
    source: "dom",
    chats: [
      makeChat("p1", 0, { isPinned: true }),
      makeChat("p2", 1, { isPinned: true }),
      makeChat("p0", 2, { isPinned: true }),
    ],
    isChatOpen: (id) => id === "p1",
    isChatIdle: (id) => id === "p1",
  });

  assertEqual(
    plan2.toReload.map((c) => c.chatId).join(","),
    "p1",
    "pinned rank rise 1->0 on open idle chat should trigger reload",
  );
}

async function testRecentPartitionRankRiseBehindManyPinned(): Promise<void> {
  const { adapter } = createMemoryStorage();
  let now = 20_000;
  const watcher = new SessionChangeWatcher({ storage: adapter, now: () => now });
  await watcher.init();

  const initialChats: SidebarChatItem[] = [];
  for (let i = 0; i < 9; i++) {
    initialChats.push(makeChat(`pin-${i}`, i, { isPinned: true }));
  }
  initialChats.push(makeChat("rec-a", 9, { isPinned: false }));
  initialChats.push(makeChat("rec-b", 10, { isPinned: false }));
  initialChats.push(makeChat("rec-c", 11, { isPinned: false }));

  watcher.processSnapshot({
    source: "dom",
    chats: initialChats,
    isChatOpen: (id) => id === "rec-b",
    isChatIdle: (id) => id === "rec-b",
  });

  now += 5_000;
  const nextChats: SidebarChatItem[] = [];
  for (let i = 0; i < 9; i++) {
    nextChats.push(makeChat(`pin-${i}`, i, { isPinned: true }));
  }
  // rec-c rises from recentIndex 2 (global index 11) to recentIndex 0 (global index 9)
  // rec-b rises from recentIndex 1 (global index 10) to recentIndex 1? Let's make rec-b rise to 0 and rec-c to 1.
  nextChats.push(makeChat("rec-b", 9, { isPinned: false }));
  nextChats.push(makeChat("rec-c", 10, { isPinned: false }));
  nextChats.push(makeChat("rec-a", 11, { isPinned: false }));

  const plan = watcher.processSnapshot({
    source: "dom",
    chats: nextChats,
    isChatOpen: (id) => id === "rec-b",
    isChatIdle: (id) => id === "rec-b",
  });

  assertEqual(
    plan.toReload.map((c) => c.chatId).join(","),
    "rec-b",
    "recent rank rise behind 9 pinned chats should trigger reload at global index 9",
  );
  assertEqual(
    plan.toOpen.map((c) => c.chatId).join(","),
    "rec-c",
    "recent rank rise behind 9 pinned chats should trigger open at global index 10",
  );
}

async function testInPlaceTimestampUpdateOnPinnedIndex0(): Promise<void> {
  const { adapter } = createMemoryStorage();
  let now = 30_000;
  const watcher = new SessionChangeWatcher({ storage: adapter, now: () => now });
  await watcher.init();

  // Baseline established from DOM without updatedAtMs
  watcher.processSnapshot({
    source: "dom",
    chats: [
      makeChat("pin-top", 0, { isPinned: true }),
      makeChat("pin-open", 1, { isPinned: true }),
    ],
    isChatOpen: (id) => id === "pin-open",
    isChatIdle: (id) => id === "pin-open",
  });

  // Learning first updatedAtMs should NOT false-trigger
  now += 2_000;
  const learnPlan = watcher.processSnapshot({
    source: "network",
    chats: [
      makeChat("pin-top", 0, { updatedAtMs: 25_000 }), // isPinned omitted on network
      makeChat("pin-open", 1, { updatedAtMs: 24_000 }),
    ],
    isChatOpen: (id) => id === "pin-open",
    isChatIdle: (id) => id === "pin-open",
  });
  assertEqual(learnPlan.toOpen.length, 0, "learning first updatedAtMs must not false-trigger");
  assertEqual(learnPlan.toReload.length, 0, "learning first updatedAtMs must not false-reload");

  // Strict timestamp growth on pinned index 0 triggers open & reload
  now += 2_000;
  const updatePlan = watcher.processSnapshot({
    source: "network",
    chats: [
      makeChat("pin-top", 0, { updatedAtMs: 31_000 }),
      makeChat("pin-open", 1, { updatedAtMs: 31_500 }),
    ],
    isChatOpen: (id) => id === "pin-open",
    isChatIdle: (id) => id === "pin-open",
  });
  assertEqual(
    updatePlan.toOpen.map((c) => c.chatId).join(","),
    "pin-top",
    "in-place timestamp growth on pinned index 0 should trigger open",
  );
  assertEqual(
    updatePlan.toReload.map((c) => c.chatId).join(","),
    "pin-open",
    "in-place timestamp growth on open idle pinned chat should trigger reload",
  );
}

async function testUnknownNewChatNearTop(): Promise<void> {
  const { adapter } = createMemoryStorage();
  let now = 40_000;
  const watcher = new SessionChangeWatcher({ storage: adapter, now: () => now });
  await watcher.init();

  watcher.processSnapshot({
    source: "dom",
    chats: [
      makeChat("p0", 0, { isPinned: true }),
      makeChat("r0", 1, { isPinned: false }),
      makeChat("r1", 2, { isPinned: false }),
      makeChat("r2", 3, { isPinned: false }),
    ],
    isChatOpen: () => false,
    isChatIdle: () => false,
  });

  now += 5_000;
  const plan = watcher.processSnapshot({
    source: "dom",
    chats: [
      makeChat("p0", 0, { isPinned: true }),
      makeChat("new-pin", 1, { isPinned: true }), // pinnedIndex 1 <= 2 -> trigger
      makeChat("new-rec-top", 2, { isPinned: false }), // recentIndex 0 <= 2 -> trigger
      makeChat("r0", 3, { isPinned: false }),
      makeChat("r1", 4, { isPinned: false }),
      makeChat("new-rec-deep", 5, { isPinned: false }), // recentIndex 3 > 2 -> no trigger
    ],
    isChatOpen: () => false,
    isChatIdle: () => false,
  });

  assertEqual(
    plan.toOpen.map((c) => c.chatId).join(","),
    "new-rec-top,new-pin",
    "unknown new chats at pinnedIndex<=2 and recentIndex<=2 should trigger, deep index 3 should not",
  );
}

async function testNonTriggersDemotionAndPinToggle(): Promise<void> {
  const { adapter } = createMemoryStorage();
  let now = 50_000;
  const watcher = new SessionChangeWatcher({ storage: adapter, now: () => now });
  await watcher.init();

  watcher.processSnapshot({
    source: "dom",
    chats: [
      makeChat("c1", 0, { isPinned: true, updatedAtMs: 1_000 }),
      makeChat("c2", 1, { isPinned: false, updatedAtMs: 1_000 }),
      makeChat("c3", 2, { isPinned: false, updatedAtMs: 900 }),
    ],
    isChatOpen: () => false,
    isChatIdle: () => false,
  });

  now += 5_000;
  // c1 unpinned (isPinned: true -> false) and demoted, c2 pinned (isPinned: false -> true) without timestamp growth,
  // c3 demoted
  const plan = watcher.processSnapshot({
    source: "dom",
    chats: [
      makeChat("c2", 0, { isPinned: true, updatedAtMs: 1_000 }),
      makeChat("c1", 1, { isPinned: false, updatedAtMs: 1_000 }),
      makeChat("c3", 2, { isPinned: false, updatedAtMs: 900 }),
    ],
    isChatOpen: () => false,
    isChatIdle: () => false,
  });

  assertEqual(plan.toOpen.length, 0, "pin/unpin or demotion without timestamp growth must not trigger");
  assertEqual(plan.toReload.length, 0, "pin/unpin or demotion must not reload");
}

async function testManualCloseSuppression(): Promise<void> {
  const { adapter } = createMemoryStorage();
  let now = 100_000;
  const watcher = new SessionChangeWatcher({ storage: adapter, now: () => now });
  await watcher.init();

  watcher.processSnapshot({
    source: "network",
    chats: [
      makeChat("c1", 0, { updatedAtMs: 90_000 }),
      makeChat("c2", 1, { updatedAtMs: 80_000 }),
    ],
    isChatOpen: () => false,
    isChatIdle: () => false,
  });

  watcher.recordManualClose("c1", now);

  // Rank rise within 5m without newer updatedAtMs -> suppressed
  now += 60_000;
  const blocked = watcher.processSnapshot({
    source: "network",
    chats: [
      makeChat("c1", 0, { updatedAtMs: 90_000 }),
      makeChat("c2", 1, { updatedAtMs: 80_000 }),
    ],
    isChatOpen: () => false,
    isChatIdle: () => false,
  });
  assertEqual(blocked.toOpen.length, 0, "manual close should suppress auto-open for 5m");

  // Strictly newer updatedAtMs lifts suppression
  now += 10_000;
  const liftedByTs = watcher.processSnapshot({
    source: "network",
    chats: [
      makeChat("c1", 0, { updatedAtMs: 95_000 }),
      makeChat("c2", 1, { updatedAtMs: 80_000 }),
    ],
    isChatOpen: () => false,
    isChatIdle: () => false,
  });
  assertEqual(
    liftedByTs.toOpen.map((c) => c.chatId).join(","),
    "c1",
    "strictly newer updatedAtMs should lift manual close suppression",
  );

  // Manual close lifted by isActive === true
  now += AUTO_OPEN_COOLDOWN_MS + 1_000;
  watcher.recordManualClose("c1", now);
  now += 5_000;
  const liftedByActive = watcher.processSnapshot({
    source: "dom",
    chats: [
      makeChat("c1", 0, { isActive: true }),
      makeChat("c2", 1),
    ],
    isChatOpen: () => false,
    isChatIdle: () => false,
  });
  assertEqual(
    liftedByActive.toOpen.map((c) => c.chatId).join(","),
    "c1",
    "isActive === true should lift manual close suppression",
  );

  // Manual close expires after 5m
  now += AUTO_OPEN_COOLDOWN_MS + 1_000;
  watcher.recordManualClose("c2", now);
  now += MANUAL_CLOSE_SUPPRESSION_MS + 1;
  const expired = watcher.processSnapshot({
    source: "network",
    chats: [
      makeChat("c2", 0, { updatedAtMs: 80_000 }),
      makeChat("c1", 1, { updatedAtMs: 95_000 }),
    ],
    isChatOpen: () => false,
    isChatIdle: () => false,
  });
  assertEqual(
    expired.toOpen.map((c) => c.chatId).join(","),
    "c2",
    "manual close suppression should expire after 5m",
  );
}

async function testIntentionalCloseAntiBounce(): Promise<void> {
  const { adapter } = createMemoryStorage();
  let now = 500_000;
  const watcher = new SessionChangeWatcher({ storage: adapter, now: () => now });
  await watcher.init();

  watcher.processSnapshot({
    source: "network",
    chats: [
      makeChat("c1", 0, { updatedAtMs: 490_000 }),
      makeChat("c2", 1, { updatedAtMs: 480_000 }),
    ],
    isChatOpen: () => false,
    isChatIdle: () => false,
  });

  watcher.recordIntentionalClose("c2", now);

  // Within 2m with same updatedAtMs -> blocked even on rank rise
  now += 30_000;
  const blocked = watcher.processSnapshot({
    source: "network",
    chats: [
      makeChat("c2", 0, { updatedAtMs: 480_000 }),
      makeChat("c1", 1, { updatedAtMs: 490_000 }),
    ],
    isChatOpen: () => false,
    isChatIdle: () => false,
  });
  assertEqual(blocked.toOpen.length, 0, "intentional close should suppress for 2m");

  // Strictly newer updatedAtMs lifts intentional close suppression
  now += 10_000;
  const lifted = watcher.processSnapshot({
    source: "network",
    chats: [
      makeChat("c2", 0, { updatedAtMs: 505_000 }),
      makeChat("c1", 1, { updatedAtMs: 490_000 }),
    ],
    isChatOpen: () => false,
    isChatIdle: () => false,
  });
  assertEqual(
    lifted.toOpen.map((c) => c.chatId).join(","),
    "c2",
    "strictly newer updatedAtMs should lift intentional close suppression",
  );

  // Expires after 2m
  now += AUTO_OPEN_COOLDOWN_MS + 1_000;
  watcher.recordIntentionalClose("c1", now);
  now += INTENTIONAL_CLOSE_SUPPRESSION_MS + 1;
  const expired = watcher.processSnapshot({
    source: "network",
    chats: [
      makeChat("c1", 0, { updatedAtMs: 490_000 }),
      makeChat("c2", 1, { updatedAtMs: 505_000 }),
    ],
    isChatOpen: () => false,
    isChatIdle: () => false,
  });
  assertEqual(
    expired.toOpen.map((c) => c.chatId).join(","),
    "c1",
    "intentional close suppression should expire after 2m",
  );
}

async function testCooldownAndBurstCapPriority(): Promise<void> {
  const { adapter } = createMemoryStorage();
  let now = 900_000;
  const watcher = new SessionChangeWatcher({ storage: adapter, now: () => now });
  await watcher.init();

  watcher.processSnapshot({
    source: "network",
    chats: [
      makeChat("a", 0, { updatedAtMs: 100 }),
      makeChat("b", 1, { updatedAtMs: 100 }),
      makeChat("c", 2, { updatedAtMs: 100 }),
      makeChat("d", 3, { updatedAtMs: 100 }),
    ],
    isChatOpen: () => false,
    isChatIdle: () => false,
  });

  // 4 chats all update simultaneously:
  // d: isActive=true, updatedAtMs=200 (highest priority: isActive)
  // c: isActive=false, updatedAtMs=500 (second highest: highest updatedAtMs)
  // b: isActive=false, updatedAtMs=300
  // a: isActive=false, updatedAtMs=250
  now += 5_000;
  const burstPlan = watcher.processSnapshot({
    source: "network",
    chats: [
      makeChat("a", 0, { updatedAtMs: 250 }),
      makeChat("b", 1, { updatedAtMs: 300 }),
      makeChat("c", 2, { updatedAtMs: 500 }),
      makeChat("d", 3, { updatedAtMs: 200, isActive: true }),
    ],
    isChatOpen: () => false,
    isChatIdle: () => false,
  });

  assertEqual(
    burstPlan.toOpen.map((c) => c.chatId).join(","),
    "d,c",
    "burst cap of 2 should prioritize isActive first then highest updatedAtMs",
  );

  // Within 60s, d and c are on cooldown even if they update again
  now += 10_000;
  const cooldownPlan = watcher.processSnapshot({
    source: "network",
    chats: [
      makeChat("d", 0, { updatedAtMs: 900, isActive: true }),
      makeChat("c", 1, { updatedAtMs: 800 }),
    ],
    isChatOpen: () => false,
    isChatIdle: () => false,
  });
  assertEqual(cooldownPlan.toOpen.length, 0, "per-chat 60s cooldown should block repeat auto-open");

  // After 60s, cooldown expires
  now += AUTO_OPEN_COOLDOWN_MS;
  const afterCooldown = watcher.processSnapshot({
    source: "network",
    chats: [
      makeChat("d", 0, { updatedAtMs: 950 }),
      makeChat("c", 1, { updatedAtMs: 800 }),
    ],
    isChatOpen: () => false,
    isChatIdle: () => false,
  });
  assertEqual(
    afterCooldown.toOpen.map((c) => c.chatId).join(","),
    "d",
    "after 60s cooldown, updated chat can auto-open again",
  );
}

async function testPersistenceAcrossSwRestart(): Promise<void> {
  const { adapter, data } = createMemoryStorage();
  let now = 1_000_000;

  const watcher1 = new SessionChangeWatcher({ storage: adapter, now: () => now });
  await watcher1.init();
  watcher1.processSnapshot({
    source: "network",
    chats: [
      makeChat("c1", 0, { isPinned: true, updatedAtMs: 990_000 }),
      makeChat("c2", 1, { isPinned: false, updatedAtMs: 980_000 }),
    ],
    isChatOpen: () => false,
    isChatIdle: () => false,
  });
  watcher1.recordManualClose("c2", now);

  // Flush microtasks for async storage.set
  await Promise.resolve();
  assertTrue(
    data.has(SESSION_CHANGE_BASELINE_STORAGE_KEY),
    "baseline state should be persisted to storage",
  );

  // Simulate SW restart with a fresh SessionChangeWatcher instance
  now += 10_000;
  const watcher2 = new SessionChangeWatcher({ storage: adapter, now: () => now });
  await watcher2.init();

  // Same snapshot after restart must NOT trigger opens or newlyObserved
  const samePlan = watcher2.processSnapshot({
    source: "network",
    chats: [
      makeChat("c1", 0, { isPinned: true, updatedAtMs: 990_000 }),
      makeChat("c2", 1, { isPinned: false, updatedAtMs: 980_000 }),
    ],
    isChatOpen: () => false,
    isChatIdle: () => false,
  });
  assertEqual(samePlan.toOpen.length, 0, "restored baseline must prevent duplicate open after SW restart");
  assertEqual(samePlan.newlyObserved.length, 0, "restored baseline must prevent duplicate newlyObserved");

  // Manual close suppression restored across SW restart
  now += 10_000;
  const suppressedPlan = watcher2.processSnapshot({
    source: "network",
    chats: [
      makeChat("c2", 0, { isPinned: false, updatedAtMs: 980_000 }),
      makeChat("c1", 1, { isPinned: true, updatedAtMs: 990_000 }),
    ],
    isChatOpen: () => false,
    isChatIdle: () => false,
  });
  assertEqual(suppressedPlan.toOpen.length, 0, "manual close suppression must survive SW restart");
}

async function testPartialSingleChatNetworkSnapshotDoesNotCorruptRanks(): Promise<void> {
  const { adapter } = createMemoryStorage();
  let now = 2_000_000;
  const watcher = new SessionChangeWatcher({ storage: adapter, now: () => now });
  await watcher.init();

  // Single-chat network RPC before full list must not lock cold-start baseline
  const coldSingle = watcher.processSnapshot({
    source: "network",
    chats: [makeChat("deep-chat", 0, { updatedAtMs: 1_900_000 })],
    isChatOpen: () => false,
    isChatIdle: () => false,
  });
  assertEqual(coldSingle.toOpen.length, 0, "cold single-chat network RPC must not open");

  // First full list establishes baseline without false-opening top chats
  now += 2_000;
  const firstFull = watcher.processSnapshot({
    source: "dom",
    chats: [
      makeChat("top-0", 0, { isPinned: false }),
      makeChat("top-1", 1, { isPinned: false }),
      makeChat("deep-chat", 2, { isPinned: false }),
    ],
    isChatOpen: () => false,
    isChatIdle: () => false,
  });
  assertEqual(firstFull.toOpen.length, 0, "first full list after cold single-chat RPC must only set baseline");

  // Single-chat network RPC with same timestamp must NOT trigger fake rank rise (2 -> 0)
  now += 2_000;
  const sameTsSingle = watcher.processSnapshot({
    source: "network",
    chats: [makeChat("deep-chat", 0, { updatedAtMs: 1_900_000 })],
    isChatOpen: () => false,
    isChatIdle: () => false,
  });
  assertEqual(sameTsSingle.toOpen.length, 0, "single-chat network RPC without newer timestamp must not fake rank rise");

  // Single-chat network RPC with strictly newer timestamp DOES trigger auto-open
  now += 2_000;
  const newerTsSingle = watcher.processSnapshot({
    source: "network",
    chats: [makeChat("deep-chat", 0, { updatedAtMs: 2_005_000 })],
    isChatOpen: () => false,
    isChatIdle: () => false,
  });
  assertEqual(
    newerTsSingle.toOpen.map((c) => c.chatId).join(","),
    "deep-chat",
    "single-chat network RPC with newer updatedAtMs must still trigger auto-open",
  );
}

async function main(): Promise<void> {
  await testColdStartBaseline();
  await testPinnedRankRiseOpenAndReload();
  await testRecentPartitionRankRiseBehindManyPinned();
  await testInPlaceTimestampUpdateOnPinnedIndex0();
  await testUnknownNewChatNearTop();
  await testNonTriggersDemotionAndPinToggle();
  await testManualCloseSuppression();
  await testIntentionalCloseAntiBounce();
  await testCooldownAndBurstCapPriority();
  await testPersistenceAcrossSwRestart();
  await testPartialSingleChatNetworkSnapshotDoesNotCorruptRanks();
  console.log("sessionChangeWatcher.test.ts: all 11 tests passed");
}

main().catch((err) => {
  console.error(err);
  throw err;
});
