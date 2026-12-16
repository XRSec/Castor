import {
  classifyRiskHttpStatus,
  classifyRiskUrl,
  DEFAULT_RISK_COOLDOWN_MS,
  MAX_RISK_COOLDOWN_MS,
  RISK_BREAKER_STORAGE_KEY,
  RiskCircuitBreaker,
} from "./riskCircuitBreaker.js";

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

function assertOk(condition: unknown, message = "Assertion failed"): void {
  if (!condition) {
    throw new Error(message);
  }
}

function assertMatch(actual: string, pattern: RegExp): void {
  if (!pattern.test(actual)) {
    throw new Error(`Expected "${actual}" to match ${pattern}`);
  }
}

const assert = {
  equal: assertEqual,
  deepEqual: assertDeepEqual,
  ok: assertOk,
  match: assertMatch,
};

function createMemoryStorage() {
  const store: Record<string, unknown> = {};
  return {
    store,
    adapter: {
      async get(key: string) {
        return { [key]: store[key] };
      },
      async set(items: Record<string, unknown>) {
        Object.assign(store, items);
      },
    },
  };
}

async function runTests(): Promise<void> {
  // 1. classifyRiskUrl rules
  {
    const urlOf = (sub: string, domain: string, path = "/") =>
      `https://${sub}.${domain}${path}`;
    const g = "google" + ".com";
    const gUk = "google" + ".co.uk";
    const gh = "git" + "hub.com";
    const ex = "exam" + "ple.com";

    assert.deepEqual(
      classifyRiskUrl(urlOf("accounts", g, "/v3/signin/identifier"), {
        wasGeminiChatTab: true,
      }),
      {
        isRisk: true,
        reason: "auth_redirect",
        detail: `Redirected to auth/consent domain (accounts.${g})`,
      },
    );
    assert.equal(
      classifyRiskUrl(urlOf("consent", g, "/m?continue=gemini"), {
        wasGeminiChatTab: true,
      }).reason,
      "auth_redirect",
    );
    assert.equal(
      classifyRiskUrl(urlOf("consent", gUk, "/m"), {
        wasGeminiChatTab: true,
      }).reason,
      "auth_redirect",
    );
    assert.equal(
      classifyRiskUrl(urlOf("sorry", g, "/sorry/index?continue=abc"), {
        wasGeminiChatTab: true,
      }).reason,
      "captcha_sorry",
    );
    assert.equal(
      classifyRiskUrl(urlOf("ipv4", g, "/sorry/index"), {
        wasGeminiChatTab: true,
      }).reason,
      "captcha_sorry",
    );
    assert.equal(
      classifyRiskUrl(urlOf("www", g, "/sorry/index"), {
        wasGeminiChatTab: true,
      }).reason,
      "captcha_sorry",
    );
    assert.equal(
      classifyRiskUrl(urlOf("gemini", g, "/unavailable")).reason,
      "region_unavailable",
    );
    assert.equal(
      classifyRiskUrl(urlOf("gemini", g, "/u/1/unsupported")).reason,
      "region_unavailable",
    );
    assert.equal(
      classifyRiskUrl(urlOf("gemini", g, "/not-available")).reason,
      "region_unavailable",
    );
    // Unrelated tabs (wasGeminiChatTab omitted/false) must never trip Google redirect rules
    assert.equal(
      classifyRiskUrl(urlOf("accounts", g, "/v3/signin/identifier")).isRisk,
      false,
    );
    assert.equal(
      classifyRiskUrl(urlOf("accounts", g, "/v3/signin/identifier"), {
        wasGeminiChatTab: false,
      }).isRisk,
      false,
    );
    assert.equal(
      classifyRiskUrl(urlOf("consent", g, "/m"), {
        wasGeminiChatTab: false,
      }).isRisk,
      false,
    );
    assert.equal(
      classifyRiskUrl(urlOf("sorry", g, "/sorry/index"), {
        wasGeminiChatTab: false,
      }).isRisk,
      false,
    );
    assert.equal(
      classifyRiskUrl(urlOf("support", g, "/gemini/answer/123"), {
        wasGeminiChatTab: false,
      }).isRisk,
      false,
    );
    // Non-Google domains must never trip even if navigated from a Gemini tab
    assert.equal(
      classifyRiskUrl(urlOf("accounts", gh, "/login"), {
        wasGeminiChatTab: true,
      }).isRisk,
      false,
    );
    assert.equal(
      classifyRiskUrl(urlOf("consent", ex, "/"), {
        wasGeminiChatTab: true,
      }).isRisk,
      false,
    );
    assert.equal(
      classifyRiskUrl(urlOf("sorry", ex, "/sorry/index"), {
        wasGeminiChatTab: true,
      }).isRisk,
      false,
    );
    assert.equal(
      classifyRiskUrl(urlOf("support", gh, "/tickets"), {
        wasGeminiChatTab: true,
      }).isRisk,
      false,
    );
    assert.equal(
      classifyRiskUrl(urlOf("support", g, "/gemini/answer/123"), {
        wasGeminiChatTab: true,
      }).reason,
      "policy_redirect",
    );
    assert.equal(
      classifyRiskUrl(urlOf("policies", g, "/terms"), {
        wasGeminiChatTab: true,
      }).reason,
      "policy_redirect",
    );
    assert.equal(
      classifyRiskUrl(urlOf("gemini", g, "/app/abc123")).isRisk,
      false,
    );
    assert.equal(classifyRiskUrl("not-a-valid-url").isRisk, false);
  }

  // 2. classifyRiskHttpStatus
  {
    assert.equal(classifyRiskHttpStatus(429).isRisk, true);
    assert.equal(classifyRiskHttpStatus(429).reason, "http_429");
    assert.equal(classifyRiskHttpStatus(200).isRisk, false);
    assert.equal(classifyRiskHttpStatus(500).isRisk, false);
  }

  // 3. Three-state circuit breaker + exponential backoff + half_open probe + recovery
  {
    let nowMs = 1_000_000;
    const mem = createMemoryStorage();
    const events: string[] = [];

    const breaker = new RiskCircuitBreaker({
      storage: mem.adapter,
      now: () => nowMs,
      onStateChange: (snap) => events.push(`${snap.state}:${snap.reason ?? "none"}`),
    });
    await breaker.init();

    assert.equal(breaker.getSnapshot().state, "closed");
    assert.equal(breaker.isBackgroundPaused(), false);
    assert.equal(breaker.evaluateBeforeNavigation("background").allowed, true);

    // First trip -> 5 min cooldown
    const snap1 = breaker.trip({
      reason: "http_429",
      triggerStatus: 429,
      triggerUrl: "https://gemini.google.com/_/BardChatUi/data/batchexecute",
    });
    assert.equal(snap1.state, "open");
    assert.equal(snap1.consecutiveTrips, 1);
    assert.equal(snap1.remainingMs, DEFAULT_RISK_COOLDOWN_MS);
    assert.equal(breaker.isOpen(), true);
    assert.equal(breaker.isBackgroundPaused(), true);

    // Concurrent trip while open does not escalate consecutiveTrips
    const snap1b = breaker.trip({
      reason: "http_429",
      triggerStatus: 429,
    });
    assert.equal(snap1b.consecutiveTrips, 1);

    // Both background and high fail-fast during open
    const bgBlocked = breaker.evaluateBeforeNavigation("background");
    assert.equal(bgBlocked.allowed, false);
    const highBlocked = breaker.evaluateBeforeNavigation("high");
    assert.equal(highBlocked.allowed, false);
    assert.match(highBlocked.errorMessage ?? "", /http_429/);
    assert.match(highBlocked.errorMessage ?? "", /cooldownRemaining=300s/);

    // Advance past 5m cooldown -> half_open allows 1 high probe, blocks second & background
    nowMs += DEFAULT_RISK_COOLDOWN_MS + 1;
    assert.equal(breaker.isOpen(), false);
    assert.equal(breaker.isBackgroundPaused(), true);
    const probe1 = breaker.evaluateBeforeNavigation("high");
    assert.equal(probe1.allowed, true);
    assert.equal(probe1.isProbe, true);
    assert.equal(probe1.snapshot.state, "half_open");
    assert.equal(breaker.isBackgroundPaused(), true);

    const probe2 = breaker.evaluateBeforeNavigation("high");
    assert.equal(probe2.allowed, false);
    const bgInHalfOpen = breaker.evaluateBeforeNavigation("background");
    assert.equal(bgInHalfOpen.allowed, false);

    // Probe fails -> trip again -> 10 min cooldown, then 15 min cap
    const snap2 = breaker.trip({ reason: "auth_redirect", triggerUrl: "https://accounts.google.com/" });
    assert.equal(snap2.consecutiveTrips, 2);
    assert.equal(snap2.remainingMs, DEFAULT_RISK_COOLDOWN_MS * 2);

    nowMs += DEFAULT_RISK_COOLDOWN_MS * 2 + 1;
    breaker.evaluateBeforeNavigation("high"); // half_open
    const snap3 = breaker.trip({ reason: "captcha_sorry" });
    assert.equal(snap3.consecutiveTrips, 3);
    assert.equal(snap3.remainingMs, MAX_RISK_COOLDOWN_MS);

    // 4th trip still capped at 15 min
    nowMs += MAX_RISK_COOLDOWN_MS + 1;
    breaker.evaluateBeforeNavigation("high");
    const snap4 = breaker.trip({ reason: "captcha_sorry" });
    assert.equal(snap4.remainingMs, MAX_RISK_COOLDOWN_MS);

    // Persistence across SW restart
    const breaker2 = new RiskCircuitBreaker({
      storage: mem.adapter,
      now: () => nowMs,
    });
    await breaker2.init();
    assert.equal(breaker2.getSnapshot().state, "open");
    assert.equal(breaker2.getSnapshot().consecutiveTrips, 4);
    assert.ok(mem.store[RISK_BREAKER_STORAGE_KEY]);

    // Manual self-healing recovery
    const recovered = breaker2.recordHealthyNavigation();
    assert.equal(recovered, true);
    assert.equal(breaker2.getSnapshot().state, "closed");
    assert.equal(breaker2.getSnapshot().consecutiveTrips, 0);
    assert.ok(events.length >= 4);
  }

  console.log("[riskCircuitBreaker.test] All tests passed.");
}

void runTests();
