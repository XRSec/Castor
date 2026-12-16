import type {
  RiskGuardReason,
  RiskGuardSnapshot,
  RiskGuardState,
} from "@castor/shared";

export const RISK_BREAKER_STORAGE_KEY = "castor_risk_circuit_breaker_v1";
export const DEFAULT_RISK_COOLDOWN_MS = 5 * 60_000;
export const MAX_RISK_COOLDOWN_MS = 15 * 60_000;

export interface RiskClassification {
  isRisk: boolean;
  reason?: RiskGuardReason;
  detail?: string;
}

export interface RiskBreakerStorageAdapter {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export interface RiskCircuitBreakerOptions {
  baseCooldownMs?: number;
  maxCooldownMs?: number;
  storage?: RiskBreakerStorageAdapter;
  now?: () => number;
  onStateChange?: (snapshot: RiskGuardSnapshot) => void;
}

export interface TripRiskInput {
  reason: RiskGuardReason;
  detail?: string;
  triggerUrl?: string;
  triggerStatus?: number;
}

export interface NavigationGateDecision {
  allowed: boolean;
  isProbe: boolean;
  snapshot: RiskGuardSnapshot;
  errorMessage?: string;
}

interface PersistedRiskState {
  state: RiskGuardState;
  reason?: RiskGuardReason;
  detail?: string;
  triggerUrl?: string;
  triggerStatus?: number;
  trippedAt?: number;
  cooldownUntil?: number;
  consecutiveTrips: number;
}

function createDefaultStorageAdapter(): RiskBreakerStorageAdapter {
  return {
    async get(key: string): Promise<Record<string, unknown>> {
      if (typeof chrome !== "undefined" && chrome.storage?.session) {
        return chrome.storage.session.get(key);
      }
      return {};
    },
    async set(items: Record<string, unknown>): Promise<void> {
      if (typeof chrome !== "undefined" && chrome.storage?.session) {
        await chrome.storage.session.set(items);
      }
    },
  };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasDomainPrefix(hostname: string, prefix: string): boolean {
  return hostname.startsWith(`${prefix}.`);
}

function isGeminiHostname(hostname: string): boolean {
  return hostname === "gemini.google.com" || hostname.endsWith(".gemini.google.com");
}

function isGoogleDomain(hostname: string): boolean {
  return (
    hostname === "google.com" ||
    hostname.endsWith(".google.com") ||
    /^(?:[a-z0-9-]+\.)*google\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2})$/.test(
      hostname,
    )
  );
}

/**
 * Classifies a URL for Gemini region-unavailable routes or Google auth/consent,
 * CAPTCHA/sorry, and help/policy redirects originating from a Gemini tab.
 */
export function classifyRiskUrl(
  rawUrl: string,
  options?: { wasGeminiChatTab?: boolean },
): RiskClassification {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { isRisk: false };
  }

  const hostname = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.toLowerCase();

  if (
    isGeminiHostname(hostname) &&
    /(?:^|\/)(?:unavailable|unsupported|not-available)(?:\/|$)/.test(pathname)
  ) {
    return {
      isRisk: true,
      reason: "region_unavailable",
      detail: `Gemini region/service unavailable (${pathname})`,
    };
  }

  if (!options?.wasGeminiChatTab || !isGoogleDomain(hostname)) {
    return { isRisk: false };
  }

  if (
    hasDomainPrefix(hostname, "accounts") ||
    hasDomainPrefix(hostname, "consent")
  ) {
    return {
      isRisk: true,
      reason: "auth_redirect",
      detail: `Redirected to auth/consent domain (${hostname})`,
    };
  }

  const isSorryPath = pathname === "/sorry" || pathname.startsWith("/sorry/");
  if (
    hasDomainPrefix(hostname, "sorry") ||
    ((hasDomainPrefix(hostname, "ipv4") ||
      hasDomainPrefix(hostname, "ipv6") ||
      hasDomainPrefix(hostname, "www")) &&
      isSorryPath)
  ) {
    return {
      isRisk: true,
      reason: "captcha_sorry",
      detail: `Redirected to Google verification page (${hostname}${pathname})`,
    };
  }

  if (
    hasDomainPrefix(hostname, "support") ||
    hasDomainPrefix(hostname, "policies")
  ) {
    return {
      isRisk: true,
      reason: "policy_redirect",
      detail: `Gemini chat tab redirected to ${hostname}`,
    };
  }

  return { isRisk: false };
}

/**
 * Classifies an HTTP status code for rate-limit risk signals.
 */
export function classifyRiskHttpStatus(status: number): RiskClassification {
  if (status === 429) {
    return {
      isRisk: true,
      reason: "http_429",
      detail: "HTTP 429 Too Many Requests",
    };
  }
  return { isRisk: false };
}

export function formatRiskGuardError(snapshot: RiskGuardSnapshot): string {
  const reasonLabel = snapshot.reason ?? "unknown";
  const parts = [`Castor risk guard is ${snapshot.state} (${reasonLabel})`];
  if (snapshot.triggerStatus !== undefined) {
    parts.push(`status=${snapshot.triggerStatus}`);
  }
  if (snapshot.triggerUrl) {
    parts.push(`url=${snapshot.triggerUrl}`);
  }
  if (snapshot.remainingMs !== undefined && snapshot.remainingMs > 0) {
    const secs = Math.ceil(snapshot.remainingMs / 1000);
    parts.push(`cooldownRemaining=${secs}s`);
  }
  return parts.join(" ");
}

/**
 * Three-state circuit breaker (closed / open / half_open) backed by
 * chrome.storage.session so risk cooldowns survive Service Worker restarts.
 */
export class RiskCircuitBreaker {
  private readonly baseCooldownMs: number;
  private readonly maxCooldownMs: number;
  private readonly storage: RiskBreakerStorageAdapter;
  private readonly now: () => number;
  private readonly onStateChange?: (snapshot: RiskGuardSnapshot) => void;

  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private probeInFlight = false;
  private state: PersistedRiskState = {
    state: "closed",
    consecutiveTrips: 0,
  };

  constructor(options: RiskCircuitBreakerOptions = {}) {
    this.baseCooldownMs = Math.max(
      1,
      options.baseCooldownMs ?? DEFAULT_RISK_COOLDOWN_MS,
    );
    this.maxCooldownMs = Math.max(
      this.baseCooldownMs,
      options.maxCooldownMs ?? MAX_RISK_COOLDOWN_MS,
    );
    this.storage = options.storage ?? createDefaultStorageAdapter();
    this.now = options.now ?? (() => Date.now());
    this.onStateChange = options.onStateChange;
  }

  async init(): Promise<void> {
    if (this.initialized) {
      return;
    }
    if (this.initPromise) {
      return this.initPromise;
    }
    this.initPromise = this.loadFromStorage();
    try {
      await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  isOpen(nowMs = this.now()): boolean {
    return (
      this.state.state === "open" &&
      this.state.cooldownUntil !== undefined &&
      nowMs < this.state.cooldownUntil
    );
  }

  isBackgroundPaused(): boolean {
    return this.state.state !== "closed";
  }

  getSnapshot(
    queuedBackgroundTasks?: number,
    nowMs = this.now(),
  ): RiskGuardSnapshot {
    const remainingMs =
      this.state.state === "open" && this.state.cooldownUntil !== undefined
        ? Math.max(0, this.state.cooldownUntil - nowMs)
        : undefined;

    return {
      state: this.state.state,
      ...(this.state.reason ? { reason: this.state.reason } : {}),
      ...(this.state.detail ? { detail: this.state.detail } : {}),
      ...(this.state.triggerUrl ? { triggerUrl: this.state.triggerUrl } : {}),
      ...(this.state.triggerStatus !== undefined
        ? { triggerStatus: this.state.triggerStatus }
        : {}),
      ...(this.state.trippedAt !== undefined
        ? { trippedAt: this.state.trippedAt }
        : {}),
      ...(this.state.cooldownUntil !== undefined
        ? { cooldownUntil: this.state.cooldownUntil }
        : {}),
      ...(remainingMs !== undefined ? { remainingMs } : {}),
      consecutiveTrips: this.state.consecutiveTrips,
      ...(queuedBackgroundTasks !== undefined
        ? { queuedBackgroundTasks }
        : {}),
    };
  }

  trip(input: TripRiskInput): RiskGuardSnapshot {
    const nowMs = this.now();
    const alreadyOpenActive =
      this.state.state === "open" &&
      this.state.cooldownUntil !== undefined &&
      nowMs < this.state.cooldownUntil;

    const nextTrips = alreadyOpenActive
      ? Math.max(1, this.state.consecutiveTrips)
      : this.state.consecutiveTrips + 1;
    const backoffFactor = Math.pow(2, Math.max(0, nextTrips - 1));
    const cooldownMs = Math.min(
      this.maxCooldownMs,
      this.baseCooldownMs * backoffFactor,
    );

    this.probeInFlight = false;
    this.state = {
      state: "open",
      reason: input.reason,
      ...(input.detail ? { detail: input.detail } : {}),
      ...(input.triggerUrl ? { triggerUrl: input.triggerUrl } : {}),
      ...(input.triggerStatus !== undefined
        ? { triggerStatus: input.triggerStatus }
        : {}),
      trippedAt: nowMs,
      cooldownUntil: nowMs + cooldownMs,
      consecutiveTrips: nextTrips,
    };

    this.persist();
    const snapshot = this.getSnapshot(undefined, nowMs);
    this.onStateChange?.(snapshot);
    return snapshot;
  }

  evaluateBeforeNavigation(
    priority: "high" | "background",
  ): NavigationGateDecision {
    const nowMs = this.now();

    if (this.state.state === "open") {
      if (
        this.state.cooldownUntil !== undefined &&
        nowMs < this.state.cooldownUntil
      ) {
        const snapshot = this.getSnapshot(undefined, nowMs);
        return {
          allowed: false,
          isProbe: false,
          snapshot,
          errorMessage: formatRiskGuardError(snapshot),
        };
      }

      if (priority === "background") {
        this.transitionToHalfOpen(nowMs);
        const snapshot = this.getSnapshot(undefined, nowMs);
        return {
          allowed: false,
          isProbe: false,
          snapshot,
          errorMessage: formatRiskGuardError(snapshot),
        };
      }

      this.transitionToHalfOpen(nowMs);
      this.probeInFlight = true;
      return {
        allowed: true,
        isProbe: true,
        snapshot: this.getSnapshot(undefined, nowMs),
      };
    }

    if (this.state.state === "half_open") {
      if (priority === "background" || this.probeInFlight) {
        const snapshot = this.getSnapshot(undefined, nowMs);
        return {
          allowed: false,
          isProbe: false,
          snapshot,
          errorMessage: formatRiskGuardError(snapshot),
        };
      }
      this.probeInFlight = true;
      return {
        allowed: true,
        isProbe: true,
        snapshot: this.getSnapshot(undefined, nowMs),
      };
    }

    return {
      allowed: true,
      isProbe: false,
      snapshot: this.getSnapshot(undefined, nowMs),
    };
  }

  recordHealthyNavigation(): boolean {
    if (this.state.state === "closed" && !this.probeInFlight) {
      return false;
    }
    this.reset();
    return true;
  }

  recordProbeFailed(): void {
    this.probeInFlight = false;
  }

  reset(): RiskGuardSnapshot {
    const wasNonClosed = this.state.state !== "closed" || this.state.consecutiveTrips > 0;
    this.probeInFlight = false;
    this.state = {
      state: "closed",
      consecutiveTrips: 0,
    };
    this.persist();
    const snapshot = this.getSnapshot();
    if (wasNonClosed) {
      this.onStateChange?.(snapshot);
    }
    return snapshot;
  }

  private transitionToHalfOpen(nowMs: number): void {
    this.state = {
      ...this.state,
      state: "half_open",
    };
    this.persist();
    this.onStateChange?.(this.getSnapshot(undefined, nowMs));
  }

  private async loadFromStorage(): Promise<void> {
    try {
      const stored = await this.storage.get(RISK_BREAKER_STORAGE_KEY);
      const raw = stored[RISK_BREAKER_STORAGE_KEY];
      if (!isObjectRecord(raw)) {
        this.initialized = true;
        return;
      }
      const st = raw.state;
      if (st !== "closed" && st !== "open" && st !== "half_open") {
        this.initialized = true;
        return;
      }
      this.state = {
        state: st,
        ...(typeof raw.reason === "string"
          ? { reason: raw.reason as RiskGuardReason }
          : {}),
        ...(typeof raw.detail === "string" ? { detail: raw.detail } : {}),
        ...(typeof raw.triggerUrl === "string"
          ? { triggerUrl: raw.triggerUrl }
          : {}),
        ...(typeof raw.triggerStatus === "number"
          ? { triggerStatus: raw.triggerStatus }
          : {}),
        ...(typeof raw.trippedAt === "number"
          ? { trippedAt: raw.trippedAt }
          : {}),
        ...(typeof raw.cooldownUntil === "number"
          ? { cooldownUntil: raw.cooldownUntil }
          : {}),
        consecutiveTrips:
          typeof raw.consecutiveTrips === "number" && raw.consecutiveTrips >= 0
            ? raw.consecutiveTrips
            : 0,
      };
    } catch {
      // Ignore storage read failures.
    } finally {
      this.initialized = true;
    }
  }

  private persist(): void {
    void this.storage
      .set({ [RISK_BREAKER_STORAGE_KEY]: this.state })
      .catch(() => {});
  }
}
