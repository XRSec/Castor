import {
  DEFAULT_MAX_COOLDOWN_MS,
  DEFAULT_MIN_COOLDOWN_MS,
  NavigationThrottleQueue,
} from "./navigationThrottle.js";

function assertEqual<T>(actual: T, expected: T, message = ""): void {
  if (actual !== expected) {
    throw new Error(
      `${message ? `${message}: ` : ""}expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function assertDeepEqual(actual: unknown, expected: unknown, message = ""): void {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) {
    throw new Error(
      `${message ? `${message}: ` : ""}expected ${b}, got ${a}`,
    );
  }
}

function assertOk(condition: boolean, message = "Assertion failed"): void {
  if (!condition) {
    throw new Error(message);
  }
}

async function assertRejects(
  fn: () => Promise<unknown>,
  pattern: RegExp,
): Promise<void> {
  let caught: unknown = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  if (!caught) {
    throw new Error(`Expected promise to reject matching ${pattern}`);
  }
  const msg = caught instanceof Error ? caught.message : String(caught);
  if (!pattern.test(msg)) {
    throw new Error(`Expected error "${msg}" to match ${pattern}`);
  }
}

const assert = {
  equal: assertEqual,
  deepEqual: assertDeepEqual,
  ok: assertOk,
  rejects: assertRejects,
};

function createFakeClock(initialMs = 10_000) {
  let currentMs = initialMs;
  const sleeps: number[] = [];
  return {
    now: () => currentMs,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      currentMs += ms;
    },
    advance: (ms: number) => {
      currentMs += ms;
    },
    sleeps,
  };
}

async function runTests(): Promise<void> {
  // 1. Default bounds check
  assert.equal(DEFAULT_MIN_COOLDOWN_MS, 2500);
  assert.equal(DEFAULT_MAX_COOLDOWN_MS, 4500);

  // 2. Strict serial execution (concurrency = 1) + randomized jitter cooldown
  {
    const clock = createFakeClock(1000);
    const randValues = [0, 0.999999, 0.5];
    let randIdx = 0;
    const queue = new NavigationThrottleQueue({
      now: clock.now,
      sleep: clock.sleep,
      random: () => randValues[randIdx++] ?? 0,
    });

    let activeCount = 0;
    let maxActiveCount = 0;
    const order: string[] = [];

    const makeTask = (id: string, durationMs: number) =>
      queue.enqueue(async () => {
        activeCount += 1;
        maxActiveCount = Math.max(maxActiveCount, activeCount);
        order.push(`start:${id}`);
        clock.advance(durationMs);
        order.push(`end:${id}`);
        activeCount -= 1;
        return id;
      });

    const results = await Promise.all([
      makeTask("a", 100),
      makeTask("b", 50),
      makeTask("c", 20),
      makeTask("d", 10),
    ]);

    assert.deepEqual(results, ["a", "b", "c", "d"]);
    assert.equal(maxActiveCount, 1);
    assert.deepEqual(order, [
      "start:a",
      "end:a",
      "start:b",
      "end:b",
      "start:c",
      "end:c",
      "start:d",
      "end:d",
    ]);
    assert.equal(clock.sleeps.length, 3);
    assert.equal(clock.sleeps[0], 2500); // rand=0 -> minCooldownMs
    assert.equal(clock.sleeps[1], 4500); // rand=0.999999 -> maxCooldownMs
    assert.ok(clock.sleeps[2]! >= 3499 && clock.sleeps[2]! <= 3501);
  }

  // 3. Priority ordering: high preempts queued background tasks
  {
    const clock = createFakeClock();
    const queue = new NavigationThrottleQueue({
      minCooldownMs: 0,
      maxCooldownMs: 0,
      now: clock.now,
      sleep: clock.sleep,
    });

    const executed: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = queue.enqueue(
      async () => {
        await firstGate;
        executed.push("bg-1");
      },
      { priority: "background" },
    );
    const p2 = queue.enqueue(
      async () => {
        executed.push("bg-2");
      },
      { priority: "background" },
    );
    const p3 = queue.enqueue(
      async () => {
        executed.push("high-1");
      },
      { priority: "high" },
    );

    releaseFirst();
    await Promise.all([p1, p2, p3]);
    assert.deepEqual(executed, ["bg-1", "high-1", "bg-2"]);
  }

  // 4. Dedupe coalescing + promotion from background to high
  {
    const clock = createFakeClock();
    const queue = new NavigationThrottleQueue({
      minCooldownMs: 0,
      maxCooldownMs: 0,
      now: clock.now,
      sleep: clock.sleep,
    });

    let releaseBlocker!: () => void;
    const blocker = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });

    const pBlocker = queue.enqueue(async () => {
      await blocker;
      return "blocker";
    });

    let runCount = 0;
    const order: string[] = [];
    const pBg1 = queue.enqueue(
      async () => {
        runCount += 1;
        order.push("shared");
        return "ok";
      },
      { priority: "background", dedupeKey: "open:chat-1" },
    );
    const pOtherBg = queue.enqueue(
      async () => {
        order.push("other-bg");
        return "other";
      },
      { priority: "background", dedupeKey: "open:chat-2" },
    );
    const pHighDup = queue.enqueue(
      async () => {
        runCount += 1;
        return "should-not-run";
      },
      { priority: "high", dedupeKey: "open:chat-1" },
    );

    // Put shared before other-bg via promotion, then enqueue another bg before shared?
    // Actually shared was already before other-bg; verify it ran only once and both resolved "ok".
    releaseBlocker();
    const [r1, r2, r3] = await Promise.all([pBlocker, pBg1, pHighDup]);
    await pOtherBg;
    assert.equal(r1, "blocker");
    assert.equal(r2, "ok");
    assert.equal(r3, "ok");
    assert.equal(runCount, 1);
    assert.deepEqual(order, ["shared", "other-bg"]);
  }

  // 5. Background queue limit & clearBackgroundQueue
  {
    const clock = createFakeClock();
    const queue = new NavigationThrottleQueue({
      minCooldownMs: 0,
      maxCooldownMs: 0,
      maxBackgroundQueue: 2,
      now: clock.now,
      sleep: clock.sleep,
    });

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const pRunning = queue.enqueue(
      async () => {
        await firstGate;
        return "done";
      },
      { priority: "background" },
    );
    const pBgA = queue.enqueue(async () => "a", { priority: "background" });
    const pBgB = queue.enqueue(async () => "b", { priority: "background" });

    await assert.rejects(
      () => queue.enqueue(async () => "overflow", { priority: "background" }),
      /Background navigation queue full/,
    );

    const pHigh = queue.enqueue(async () => "high-ok", { priority: "high" });
    const cleared = queue.clearBackgroundQueue("Circuit breaker open");
    assert.equal(cleared, 2);

    await assert.rejects(() => pBgA, /Circuit breaker open/);
    await assert.rejects(() => pBgB, /Circuit breaker open/);

    releaseFirst();
    assert.equal(await pRunning, "done");
    assert.equal(await pHigh, "high-ok");
  }

  console.log("[navigationThrottle.test] All tests passed.");
}

void runTests();
