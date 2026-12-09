import { EXTENSION_RELOAD_DELAY_MS } from "@castor/shared";
import { createExtensionReloadHandler } from "./reloadExtension.js";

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

function assertThrows(fn: () => unknown, message: string): void {
  let threw = false;
  try {
    fn();
  } catch {
    threw = true;
  }
  if (!threw) {
    throw new Error(`Expected function to throw: ${message}`);
  }
}

async function testAckResolvesBeforeReloadRunsAndUsesDefaultDelay(): Promise<void> {
  const events: string[] = [];
  const scheduled: Array<{ delayMs: number; callback: () => void }> = [];

  const handler = createExtensionReloadHandler({
    reloadFn: () => {
      events.push("reload");
    },
    setTimeoutFn: (callback, delayMs) => {
      scheduled.push({ delayMs, callback });
      return 1;
    },
  });

  const result = await Promise.resolve(handler());
  events.push("ack");

  assertEqual(result.reloading, true, "reloading should be true");
  assertEqual(
    result.delayMs,
    EXTENSION_RELOAD_DELAY_MS,
    "default delayMs should match EXTENSION_RELOAD_DELAY_MS",
  );
  assertEqual(scheduled.length, 1, "should schedule one timer");
  assertEqual(
    scheduled[0]!.delayMs,
    100,
    "default timer delay should be 100ms",
  );
  assertEqual(
    events.join(","),
    "ack",
    "reloadFn must not run synchronously before ACK resolves",
  );

  scheduled[0]!.callback();
  assertEqual(
    events.join(","),
    "ack,reload",
    "reloadFn should run after ACK when timer fires",
  );
}

function testCustomDelayMs(): void {
  const scheduledDelays: number[] = [];
  let reloadCount = 0;

  const handler = createExtensionReloadHandler({
    reloadFn: () => {
      reloadCount += 1;
    },
    setTimeoutFn: (callback, delayMs) => {
      scheduledDelays.push(delayMs);
      callback();
      return 1;
    },
  });

  const result = handler({ delayMs: 250 });
  assertEqual(result.reloading, true, "reloading should be true");
  assertEqual(result.delayMs, 250, "should return custom delayMs");
  assertEqual(scheduledDelays.length, 1, "should schedule one timer");
  assertEqual(scheduledDelays[0]!, 250, "timer should receive custom delayMs");
  assertEqual(reloadCount, 1, "reloadFn should run once");
}

function testDuplicateTriggerCoalescing(): void {
  const callbacks: Array<() => void> = [];
  let reloadCount = 0;

  const handler = createExtensionReloadHandler({
    reloadFn: () => {
      reloadCount += 1;
    },
    setTimeoutFn: (callback) => {
      callbacks.push(callback);
      return callbacks.length;
    },
  });

  const first = handler({ delayMs: 150 });
  const second = handler({ delayMs: 300 });

  assertEqual(first.reloading, true, "first call should report reloading");
  assertEqual(first.delayMs, 150, "first call should use 150ms");
  assertEqual(second.reloading, true, "second call should report reloading");
  assertEqual(
    second.delayMs,
    150,
    "coalesced call should preserve scheduled delayMs",
  );
  assertEqual(callbacks.length, 1, "should only schedule timer once");

  callbacks[0]!();
  assertEqual(reloadCount, 1, "reloadFn should only be invoked once");
}

function testInvalidDelayMsRejected(): void {
  let scheduled = false;
  let reloaded = false;

  const handler = createExtensionReloadHandler({
    reloadFn: () => {
      reloaded = true;
    },
    setTimeoutFn: () => {
      scheduled = true;
      return 1;
    },
  });

  assertThrows(() => handler({ delayMs: -1 }), "negative delayMs");
  assertThrows(() => handler({ delayMs: 5001 }), "delayMs above 5000");
  assertThrows(() => handler({ delayMs: 12.5 }), "non-integer delayMs");
  assertThrows(() => handler({ delayMs: "100" }), "string delayMs");

  assertTrue(!scheduled, "invalid params must not schedule timer");
  assertTrue(!reloaded, "invalid params must not invoke reloadFn");
}

async function main(): Promise<void> {
  await testAckResolvesBeforeReloadRunsAndUsesDefaultDelay();
  testCustomDelayMs();
  testDuplicateTriggerCoalescing();
  testInvalidDelayMsRejected();
  console.log("reloadExtension.test.ts: all assertions passed");
}

main().catch((err) => {
  console.error(err);
  throw err;
});
