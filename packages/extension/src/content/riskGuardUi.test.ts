/**
 * Purpose: Unit tests for `riskGuardUi` cooldown formatting, visibility gating, copy generation, and DOM construction.
 * Context: Standalone `tsx` test script discovered by `packages/extension/scripts/run-tests.mjs`.
 * Exports/Usage: Executed directly via `npx tsx packages/extension/src/content/riskGuardUi.test.ts`.
 * Prerequisites: Requires Node >= 22.18 with `tsx`; mocks `globalThis.document` cleanly inside `try/finally`.
 */
import type { RiskGuardReason, RiskGuardSnapshot } from "@castor/shared";
import {
  buildRiskGuardBanner,
  computeRiskGuardRemainingMs,
  formatCooldownDuration,
  formatRiskGuardBannerText,
  isRiskGuardBannerVisible,
} from "./riskGuardUi.js";

function assertEqual<T>(actual: T, expected: T, message = "Assertion failed"): void {
  if (actual !== expected) {
    throw new Error(`${message}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

function assertOk(condition: unknown, message = "Assertion failed"): void {
  if (!condition) {
    throw new Error(message);
  }
}

class MockElement {
  readonly tagName: string;
  className = "";
  title = "";
  textContent: string | null = null;
  readonly children: MockElement[] = [];
  readonly attrs = new Map<string, string>();

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  append(...nodes: MockElement[]): void {
    this.children.push(...nodes);
  }
}

function testFormatCooldownDuration(): void {
  assertEqual(formatCooldownDuration(-500), "0秒");
  assertEqual(formatCooldownDuration(0), "0秒");
  assertEqual(formatCooldownDuration(1), "1秒");
  assertEqual(formatCooldownDuration(1000), "1秒");
  assertEqual(formatCooldownDuration(45_000), "45秒");
  assertEqual(formatCooldownDuration(270_000), "4分30秒");
  assertEqual(formatCooldownDuration(300_000), "5分");
  assertEqual(formatCooldownDuration(Number.NaN), "0秒");
}

function testComputeRemainingMs(): void {
  const now = 1_700_000_000_000;
  const fromCooldownUntil: RiskGuardSnapshot = {
    state: "open",
    reason: "http_429",
    cooldownUntil: now + 92_340,
    remainingMs: 10_000,
    consecutiveTrips: 1,
  };
  assertEqual(computeRiskGuardRemainingMs(fromCooldownUntil, now), 92_340);
  assertEqual(
    computeRiskGuardRemainingMs(fromCooldownUntil, now + 100_000),
    0,
  );

  const fromFallback: RiskGuardSnapshot = {
    state: "open",
    reason: "region_unavailable",
    remainingMs: 45_000,
    consecutiveTrips: 2,
  };
  assertEqual(computeRiskGuardRemainingMs(fromFallback, now), 45_000);

  const empty: RiskGuardSnapshot = {
    state: "closed",
    consecutiveTrips: 0,
  };
  assertEqual(computeRiskGuardRemainingMs(empty, now), 0);
}

function testVisibilityGating(): void {
  assertEqual(isRiskGuardBannerVisible(null), false);
  assertEqual(isRiskGuardBannerVisible(undefined), false);
  assertEqual(
    isRiskGuardBannerVisible({ state: "closed", consecutiveTrips: 0 }),
    false,
  );
  assertEqual(
    isRiskGuardBannerVisible({
      state: "open",
      reason: "http_429",
      consecutiveTrips: 1,
    }),
    true,
  );
  assertEqual(
    isRiskGuardBannerVisible({
      state: "half_open",
      reason: "auth_redirect",
      consecutiveTrips: 1,
    }),
    true,
  );
}

function testReasonLabelsAndHalfOpenCopy(): void {
  const now = 1_700_000_000_000;
  const cases: Array<[RiskGuardReason, string]> = [
    ["http_429", "429 限流"],
    ["auth_redirect", "登录跳转"],
    ["captcha_sorry", "人机验证"],
    ["region_unavailable", "地区不可用"],
    ["policy_redirect", "政策跳转"],
  ];

  for (const [reason, expectedLabel] of cases) {
    const text = formatRiskGuardBannerText(
      {
        state: "open",
        reason,
        cooldownUntil: now + 270_000,
        consecutiveTrips: 2,
        triggerStatus: reason === "http_429" ? 429 : undefined,
        triggerUrl: "https://gemini.google.com/unavailable",
        detail: "test detail",
        queuedBackgroundTasks: 3,
      },
      now,
    );
    assertOk(text.title.includes(expectedLabel), `Expected ${expectedLabel}`);
    assertOk(text.subtitle.includes("4分30秒"));
    assertOk(text.subtitle.includes("排队 3 项"));
    assertOk(text.detailTitle.includes("连续触发次数: 2"));
    assertOk(text.detailTitle.includes("https://gemini.google.com/unavailable"));
  }

  const halfOpen = formatRiskGuardBannerText(
    {
      state: "half_open",
      reason: "captcha_sorry",
      consecutiveTrips: 1,
    },
    now,
  );
  assertEqual(halfOpen.title, "风控恢复探测（人机验证）");
  assertOk(halfOpen.subtitle.includes("等待健康响应恢复"));
}

function testBuildRiskGuardBanner(): void {
  const prevDoc = (globalThis as { document?: unknown }).document;
  (globalThis as { document: unknown }).document = {
    createElement: (tag: string) => new MockElement(tag),
  };

  try {
    const now = 1_700_000_000_000;
    const openBanner = buildRiskGuardBanner(
      {
        state: "open",
        reason: "http_429",
        triggerStatus: 429,
        cooldownUntil: now + 45_000,
        consecutiveTrips: 1,
      },
      now,
    ) as unknown as MockElement;

    assertEqual(openBanner.className, "risk-banner");
    assertEqual(openBanner.getAttribute("role"), "status");
    assertEqual(openBanner.getAttribute("data-state"), "open");
    assertEqual(openBanner.children.length, 2);
    assertEqual(openBanner.children[0]?.className, "risk-dot");
    assertEqual(openBanner.children[1]?.className, "risk-text");
    assertOk(openBanner.children[1]?.textContent?.includes("429 限流"));
    assertOk(openBanner.children[1]?.textContent?.includes("45秒"));
    assertOk(openBanner.title.includes("HTTP 429"));

    const halfOpenBanner = buildRiskGuardBanner(
      {
        state: "half_open",
        reason: "region_unavailable",
        consecutiveTrips: 1,
      },
      now,
    ) as unknown as MockElement;
    assertEqual(halfOpenBanner.className, "risk-banner half-open");
    assertEqual(halfOpenBanner.getAttribute("data-state"), "half_open");
    assertOk(
      halfOpenBanner.children[1]?.textContent?.includes("风控恢复探测（地区不可用）"),
    );
  } finally {
    if (prevDoc === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document: unknown }).document = prevDoc;
    }
  }
}

testFormatCooldownDuration();
testComputeRemainingMs();
testVisibilityGating();
testReasonLabelsAndHalfOpenCopy();
testBuildRiskGuardBanner();
console.log("[riskGuardUi.test] ALL TESTS PASSED");
