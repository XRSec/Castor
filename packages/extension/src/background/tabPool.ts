import {
  AUTO_RESPAWN_DELAY_MS,
  CASTOR_TAB_GROUP_TITLE,
  IDLE_TAB_TTL_MS,
  MAX_BACKGROUND_POOL_TABS,
  TurnState,
  buildGeminiAppUrl,
  isGeminiChatRoute,
  parseGeminiUrl,
  type ChatIdAssignedPayload,
  type ChatSummary,
  type ExtReleaseTabResult,
  type SessionObservedPayload,
  type TurnState as TurnStateType,
} from "@castor/shared";
import type { HandoffNavigationResponse } from "../shared/messages.js";
import {
  NavigationThrottleQueue,
  type NavigationPriority,
} from "./navigationThrottle.js";
import {
  RiskCircuitBreaker,
  classifyRiskUrl,
  formatRiskGuardError,
} from "./riskCircuitBreaker.js";

const TAB_LOAD_TIMEOUT_MS = 20000;
const CONTENT_READY_TIMEOUT_MS = 5000;
export const TAB_REGISTRY_STORAGE_KEY = [
  "castor",
  "tab",
  "registry",
  "v1",
].join("_");

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isPendingChatId(chatId: string | undefined): boolean {
  if (!chatId) {
    return true;
  }
  const trimmed = chatId.trim();
  return (
    !trimmed ||
    trimmed === "pending" ||
    trimmed.startsWith("pending:") ||
    trimmed.startsWith("pending-")
  );
}

export function isBusyTurnState(state: TurnStateType | undefined): boolean {
  return (
    state !== undefined &&
    state !== TurnState.IDLE &&
    state !== TurnState.ERROR
  );
}

export function isRespawnableTurnState(state: TurnStateType | undefined): boolean {
  return (
    state === TurnState.DISPATCHING ||
    state === TurnState.STREAMING ||
    state === TurnState.WAITING_APPROVAL ||
    state === TurnState.EXECUTING_TOOL
  );
}

function cleanTabTitle(rawTitle: string | undefined): string | undefined {
  if (!rawTitle) {
    return undefined;
  }
  const cleaned = rawTitle.replace(/\s*-\s*Google Gemini$/i, "").trim();
  if (!cleaned || /^google gemini$/i.test(cleaned)) {
    return undefined;
  }
  return cleaned;
}

export interface TabRecord {
  tabId: number;
  chatId?: string;
  url: string;
  accountIndex?: number;
  state: TurnStateType;
  lastActiveAt: number;
  ephemeral: boolean;
  active?: boolean;
  pinned?: boolean;
  title?: string;
}

export type ChatIdAssignedHandler = (payload: ChatIdAssignedPayload) => void;
export type SessionObservedHandler = (payload: SessionObservedPayload) => void;
export type OpenChatsChangedHandler = (openChatIds: string[]) => void;

export interface TabRemovedInfo {
  tabId: number;
  chatId?: string;
  url?: string;
  state?: TurnStateType;
  intentional?: boolean;
}

export type TabRemovedHandler = (info: TabRemovedInfo) => void;

export interface GeminiTabPoolOptions {
  onChatIdAssigned: ChatIdAssignedHandler;
  onSessionObserved?: SessionObservedHandler;
  onTabRemoved?: TabRemovedHandler;
  onOpenChatsChanged?: OpenChatsChangedHandler;
  hasProtectedQueue?: (tabId: number, chatId?: string) => boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  maxBackgroundTabs?: number;
  idleTtlMs?: number;
  contentReadyTimeoutMs?: number;
  navigationThrottle?: NavigationThrottleQueue;
  riskBreaker?: RiskCircuitBreaker;
  navigationCooldownMs?: { min: number; max: number };
}

export interface ResolvedTab {
  tabId: number;
  chatId: string;
  url: string;
  accountIndex?: number;
}

export interface NavigationHandoffRequest {
  reason: "busy_demote" | "idle_promote" | "sidebar_switch";
  targetChatId?: string;
  targetUrl?: string;
  isNewChat?: boolean;
  currentChatId?: string;
  currentUrl: string;
}

export interface MidTurnRespawnDeps {
  hasReconcilingTarget: (chatId: string) => boolean;
  respawnChat: (info: {
    chatId: string;
    url: string;
    removedTabId: number;
    previousState: TurnStateType;
  }) => Promise<void>;
  emitTurnError: (info: {
    chatId: string;
    tabId: number;
    url: string;
    previousState: TurnStateType;
    error: string;
  }) => void;
  delayMs?: number;
  schedule?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  cancelSchedule?: (timer: ReturnType<typeof setTimeout>) => void;
}

/**
 * Coordinates mid-turn accidental tab close auto-respawn (max 1 respawn per turn).
 */
export class MidTurnRespawnController {
  private readonly autoRespawnedChatIds = new Set<string>();
  private readonly pendingTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly deps: MidTurnRespawnDeps;

  constructor(deps: MidTurnRespawnDeps) {
    this.deps = deps;
  }

  hasRespawned(chatId: string): boolean {
    return this.autoRespawnedChatIds.has(chatId);
  }

  clearChat(chatId: string): void {
    this.autoRespawnedChatIds.delete(chatId);
    const timer = this.pendingTimers.get(chatId);
    if (timer !== undefined) {
      const cancel = this.deps.cancelSchedule ?? clearTimeout;
      cancel(timer);
      this.pendingTimers.delete(chatId);
    }
  }

  handleUnexpectedActiveTabRemoved(info: {
    tabId: number;
    chatId?: string;
    url?: string;
    state?: TurnStateType;
  }): "ignored" | "scheduled" | "errored" {
    if (!isRespawnableTurnState(info.state)) {
      return "ignored";
    }
    const chatId = info.chatId;
    const targetUrl = info.url || "https://gemini.google.com/app";
    if (!chatId || isPendingChatId(chatId)) {
      if (chatId) {
        this.deps.emitTurnError({
          chatId,
          tabId: info.tabId,
          url: targetUrl,
          previousState: info.state!,
          error: `Gemini tab (${info.tabId}) was closed while turn was active (${info.state})`,
        });
      }
      return "errored";
    }
    if (this.deps.hasReconcilingTarget(chatId)) {
      return "ignored";
    }
    if (this.autoRespawnedChatIds.has(chatId)) {
      this.autoRespawnedChatIds.delete(chatId);
      this.deps.emitTurnError({
        chatId,
        tabId: info.tabId,
        url: targetUrl,
        previousState: info.state!,
        error: `Gemini tab (${info.tabId}) was closed again after mid-turn auto-respawn (${info.state})`,
      });
      return "errored";
    }

    this.autoRespawnedChatIds.add(chatId);
    const schedule = this.deps.schedule ?? setTimeout;
    const delayMs = this.deps.delayMs ?? AUTO_RESPAWN_DELAY_MS;
    const timer = schedule(() => {
      this.pendingTimers.delete(chatId);
      void this.deps
        .respawnChat({
          chatId,
          url: info.url || buildGeminiAppUrl({ chatId }),
          removedTabId: info.tabId,
          previousState: info.state!,
        })
        .catch((err) => {
          this.autoRespawnedChatIds.delete(chatId);
          this.deps.emitTurnError({
            chatId,
            tabId: info.tabId,
            url: targetUrl,
            previousState: info.state!,
            error: `Mid-turn auto-respawn failed for chat ${chatId}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          });
        });
    }, delayMs);
    this.pendingTimers.set(chatId, timer);
    return "scheduled";
  }
}

export class GeminiTabPool {
  private readonly tabRecords = new Map<number, TabRecord>();
  private readonly chatIdToTabId = new Map<string, number>();
  private readonly tabIdToUrl = new Map<number, string>();
  private readonly detachedChatsByTab = new Map<number, Set<string>>();
  private readonly managedTabIds = new Set<number>();
  private readonly injectingTabs = new Set<number>();
  private readonly closingTabIds = new Set<number>();
  private readonly windowGroupQueue = new Map<number, Promise<void>>();
  private readonly dedupInFlight = new Map<string, Promise<number | undefined>>();
  private persistQueue: Promise<void> = Promise.resolve();
  private lastNotifiedOpenChatIdsKey = "";

  private readonly onChatIdAssigned: ChatIdAssignedHandler;
  private readonly onSessionObserved?: SessionObservedHandler;
  private readonly onTabRemoved?: TabRemovedHandler;
  private readonly onOpenChatsChanged?: OpenChatsChangedHandler;
  private readonly hasProtectedQueueFn?: (
    tabId: number,
    chatId?: string,
  ) => boolean;
  private readonly now: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly defaultMaxBackgroundTabs: number;
  private readonly defaultIdleTtlMs: number;
  private readonly contentReadyTimeoutMs: number;
  private readonly navigationThrottle: NavigationThrottleQueue;
  private readonly riskBreaker: RiskCircuitBreaker;

  private initialized = false;
  private initPromise: Promise<void> | null = null;

  constructor(options: ChatIdAssignedHandler | GeminiTabPoolOptions) {
    if (typeof options === "function") {
      this.onChatIdAssigned = options;
      this.now = () => Date.now();
      this.sleepFn = defaultSleep;
      this.defaultMaxBackgroundTabs = MAX_BACKGROUND_POOL_TABS;
      this.defaultIdleTtlMs = IDLE_TAB_TTL_MS;
      this.contentReadyTimeoutMs = CONTENT_READY_TIMEOUT_MS;
      this.navigationThrottle = new NavigationThrottleQueue({
        now: this.now,
        sleep: this.sleepFn,
      });
      this.riskBreaker = new RiskCircuitBreaker({ now: this.now });
    } else {
      this.onChatIdAssigned = options.onChatIdAssigned;
      this.onSessionObserved = options.onSessionObserved;
      this.onTabRemoved = options.onTabRemoved;
      this.onOpenChatsChanged = options.onOpenChatsChanged;
      this.hasProtectedQueueFn = options.hasProtectedQueue;
      this.now = options.now ?? (() => Date.now());
      this.sleepFn = options.sleep ?? defaultSleep;
      this.defaultMaxBackgroundTabs =
        options.maxBackgroundTabs ?? MAX_BACKGROUND_POOL_TABS;
      this.defaultIdleTtlMs = options.idleTtlMs ?? IDLE_TAB_TTL_MS;
      this.contentReadyTimeoutMs =
        options.contentReadyTimeoutMs ?? CONTENT_READY_TIMEOUT_MS;
      this.navigationThrottle =
        options.navigationThrottle ??
        new NavigationThrottleQueue({
          ...(options.navigationCooldownMs
            ? {
                minCooldownMs: options.navigationCooldownMs.min,
                maxCooldownMs: options.navigationCooldownMs.max,
              }
            : {}),
          now: this.now,
          sleep: this.sleepFn,
        });
      this.riskBreaker =
        options.riskBreaker ?? new RiskCircuitBreaker({ now: this.now });
    }
  }

  getNavigationThrottle(): NavigationThrottleQueue {
    return this.navigationThrottle;
  }

  getRiskBreaker(): RiskCircuitBreaker {
    return this.riskBreaker;
  }

  async init(): Promise<void> {
    if (this.initialized) {
      return;
    }
    if (this.initPromise) {
      return this.initPromise;
    }
    this.initPromise = this.runInit();
    try {
      await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  private async runInit(): Promise<void> {
    this.initialized = true;

    chrome.tabs.onCreated.addListener((tab) => {
      const url = tab.pendingUrl ?? tab.url;
      if (tab.id === undefined || !url) {
        return;
      }
      this.handleTabUrlObservation(tab.id, url, {
        knownWindowId: tab.windowId,
        title: tab.title,
        active: tab.active,
        pinned: tab.pinned,
      });
    });

    chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
      const url = changeInfo.url ?? tab.url ?? tab.pendingUrl;
      if (!url) {
        if (changeInfo.pinned !== undefined) {
          const rec = this.tabRecords.get(tabId);
          if (rec) {
            rec.pinned = changeInfo.pinned;
            this.schedulePersist();
          }
        }
        return;
      }
      if (
        changeInfo.url !== undefined ||
        changeInfo.pinned !== undefined ||
        changeInfo.status === "complete" ||
        !this.tabIdToUrl.has(tabId)
      ) {
        this.handleTabUrlObservation(tabId, url, {
          knownWindowId: tab.windowId,
          title: changeInfo.title ?? tab.title,
          active: tab.active,
          pinned: changeInfo.pinned ?? tab.pinned,
          completed: changeInfo.status === "complete",
        });
      }
      if (
        changeInfo.status === "complete" &&
        !tab.discarded &&
        parseGeminiUrl(url).isGemini
      ) {
        void this.ensureContentScriptIfLoaded(tabId);
      }
    });

    chrome.tabs.onAttached.addListener((tabId, attachInfo) => {
      void chrome.tabs
        .get(tabId)
        .then((tab) => {
          if (!tab.url) {
            return;
          }
          this.handleTabUrlObservation(tabId, tab.url, {
            knownWindowId: attachInfo.newWindowId,
            title: tab.title,
            active: tab.active,
            pinned: tab.pinned,
          });
        })
        .catch(() => {});
    });

    chrome.tabs.onActivated?.addListener((activeInfo) => {
      void this.handleTabActivated(activeInfo);
    });

    chrome.tabs.onRemoved.addListener((tabId) => {
      const intentional = this.closingTabIds.delete(tabId);
      const record = this.tabRecords.get(tabId);
      const url = record?.url ?? this.tabIdToUrl.get(tabId);
      const removedInfo: TabRemovedInfo = {
        tabId,
        ...(record?.chatId !== undefined ? { chatId: record.chatId } : {}),
        ...(url !== undefined ? { url } : {}),
        ...(record?.state !== undefined ? { state: record.state } : {}),
        intentional,
      };
      this.unregisterTab(tabId);
      this.onTabRemoved?.(removedInfo);
    });

    await this.restoreAndReconcileRegistry();
  }

  private async handleTabActivated(
    activeInfo: chrome.tabs.TabActiveInfo,
  ): Promise<void> {
    const activatedTab = await chrome.tabs
      .get(activeInfo.tabId)
      .catch(() => null);

    // Update active flags for tabs in the same window (query live window tabs if possible).
    let sameWindowTabIds: Set<number> | null = null;
    if (chrome.tabs?.query && activeInfo.windowId !== undefined) {
      const windowTabs = await chrome.tabs
        .query({ windowId: activeInfo.windowId })
        .catch(() => [] as chrome.tabs.Tab[]);
      if (windowTabs.length > 0) {
        sameWindowTabIds = new Set(
          windowTabs.map((t) => t.id).filter((id): id is number => id !== undefined),
        );
      }
    }

    const nowTs = this.now();
    for (const rec of this.tabRecords.values()) {
      if (rec.tabId === activeInfo.tabId) {
        rec.active = true;
        rec.lastActiveAt = nowTs;
      } else if (!sameWindowTabIds || sameWindowTabIds.has(rec.tabId)) {
        rec.active = false;
      }
    }

    if (activatedTab?.url && parseGeminiUrl(activatedTab.url).isGemini) {
      this.handleTabUrlObservation(activeInfo.tabId, activatedTab.url, {
        knownWindowId: activatedTab.windowId,
        title: activatedTab.title,
        active: true,
        pinned: activatedTab.pinned,
      });
      // Preserve current browser tab group membership on tab switch (never kick active tabs out of their group).
    }

    this.schedulePersist();
  }

  private async restoreAndReconcileRegistry(): Promise<void> {
    const persisted = await this.loadPersistedRegistry();
    const persistedByTabId = new Map<number, TabRecord>();
    for (const item of persisted) {
      if (typeof item.tabId === "number") {
        persistedByTabId.set(item.tabId, item);
      }
    }

    const tabs = await chrome.tabs
      .query({ url: "https://gemini.google.com/*" })
      .catch(() => [] as chrome.tabs.Tab[]);

    const liveTabIds = new Set<number>();
    const groupTabIds = await this.queryCastorPoolTabIds();

    for (const tab of tabs) {
      if (tab.id === undefined) {
        continue;
      }
      const rawUrl = tab.url ?? tab.pendingUrl;
      if (!rawUrl) {
        continue;
      }
      const parsed = parseGeminiUrl(rawUrl);
      if (!parsed.isGemini) {
        continue;
      }
      liveTabIds.add(tab.id);

      const saved = persistedByTabId.get(tab.id);
      if (!isGeminiChatRoute(parsed.route)) {
        this.tabIdToUrl.set(tab.id, parsed.canonicalUrl);
        continue;
      }

      const resolvedChatId =
        parsed.chatId ??
        (saved?.chatId && isPendingChatId(saved.chatId)
          ? saved.chatId
          : undefined) ??
        `pending:${tab.id}`;

      const sameChat =
        !saved?.chatId ||
        !parsed.chatId ||
        saved.chatId === parsed.chatId ||
        isPendingChatId(saved.chatId);

      const record: TabRecord = {
        tabId: tab.id,
        chatId: resolvedChatId,
        url: parsed.canonicalUrl,
        ...(parsed.accountIndex !== undefined
          ? { accountIndex: parsed.accountIndex }
          : saved?.accountIndex !== undefined
            ? { accountIndex: saved.accountIndex }
            : {}),
        state: sameChat && saved?.state ? saved.state : TurnState.IDLE,
        lastActiveAt:
          sameChat && typeof saved?.lastActiveAt === "number"
            ? saved.lastActiveAt
            : this.now(),
        ephemeral: sameChat ? Boolean(saved?.ephemeral) : false,
        active: Boolean(tab.active),
        pinned: Boolean(tab.pinned),
        ...(cleanTabTitle(tab.title) ?? saved?.title
          ? { title: cleanTabTitle(tab.title) ?? saved?.title }
          : {}),
      };

      this.tabRecords.set(tab.id, record);
      this.tabIdToUrl.set(tab.id, record.url);
      if (!isPendingChatId(resolvedChatId)) {
        this.chatIdToTabId.set(resolvedChatId, tab.id);
      } else {
        this.chatIdToTabId.set(resolvedChatId, tab.id);
      }

      if (groupTabIds.has(tab.id)) {
        this.managedTabIds.add(tab.id);
      }
      void this.ensureNoDiscard(tab.id);
      if (!record.active && !record.pinned) {
        void this.ensureTabInCastorPoolGroup(tab.id, tab.windowId, {
          collapse: true,
        });
      }
      if (!tab.discarded && tab.status === "complete") {
        void this.ensureContentScriptIfLoaded(tab.id);
      }
      if (parsed.chatId) {
        this.onSessionObserved?.({
          chatId: parsed.chatId,
          tabId: tab.id,
          url: record.url,
          ...(record.title ? { title: record.title } : {}),
          state: record.state,
          reason: "discovered",
        });
      }
    }

    // Prune dead/orphan entries that were in storage but no longer live Gemini tabs.
    for (const tabId of Array.from(this.tabRecords.keys())) {
      if (!liveTabIds.has(tabId)) {
        this.unregisterTab(tabId, { skipPersist: true });
      }
    }

    // Deduplicate any duplicate real chatIds discovered on startup.
    const chatCounts = new Map<string, number>();
    for (const rec of this.tabRecords.values()) {
      if (rec.chatId && !isPendingChatId(rec.chatId)) {
        chatCounts.set(rec.chatId, (chatCounts.get(rec.chatId) ?? 0) + 1);
      }
    }
    for (const [chatId, count] of chatCounts.entries()) {
      if (count > 1) {
        await this.deduplicateChatId(chatId);
      }
    }

    await this.consolidateDuplicateTabGroups();
    this.notifyOpenChatsIfChanged();
    await this.persistRegistry();
  }

  private async queryCastorPoolTabIds(): Promise<Set<number>> {
    const result = new Set<number>();
    try {
      if (
        typeof chrome === "undefined" ||
        !chrome.tabGroups?.query ||
        !chrome.tabs?.query
      ) {
        return result;
      }
      const groups = await chrome.tabGroups
        .query({})
        .catch(() => [] as chrome.tabGroups.TabGroup[]);
      for (const group of groups) {
        if ((group.title ?? "").trim() !== CASTOR_TAB_GROUP_TITLE) {
          continue;
        }
        const tabs = await chrome.tabs
          .query({ groupId: group.id })
          .catch(() => [] as chrome.tabs.Tab[]);
        for (const tab of tabs) {
          if (tab.id !== undefined) {
            result.add(tab.id);
          }
        }
      }
    } catch {
      // Ignore in restricted/test environments.
    }
    return result;
  }

  private async loadPersistedRegistry(): Promise<TabRecord[]> {
    try {
      if (typeof chrome === "undefined" || !chrome.storage?.session?.get) {
        return [];
      }
      const raw = await chrome.storage.session.get(TAB_REGISTRY_STORAGE_KEY);
      const value = raw?.[TAB_REGISTRY_STORAGE_KEY];
      if (!Array.isArray(value)) {
        return [];
      }
      return value.filter(
        (entry): entry is TabRecord =>
          Boolean(entry) &&
          typeof entry === "object" &&
          typeof (entry as TabRecord).tabId === "number" &&
          typeof (entry as TabRecord).url === "string",
      );
    } catch {
      return [];
    }
  }

  async persistRegistry(): Promise<void> {
    const snapshot = Array.from(this.tabRecords.values()).map((r) => ({ ...r }));
    const next = this.persistQueue
      .catch(() => {})
      .then(async () => {
        try {
          if (
            typeof chrome === "undefined" ||
            !chrome.storage?.session?.set
          ) {
            return;
          }
          await chrome.storage.session.set({
            [TAB_REGISTRY_STORAGE_KEY]: snapshot,
          });
        } catch {
          // Ignore storage write failures.
        }
      });
    this.persistQueue = next;
    await next;
  }

  private schedulePersist(): void {
    void this.persistRegistry();
  }

  async syncExistingTabs(): Promise<void> {
    const tabs = await chrome.tabs
      .query({ url: "https://gemini.google.com/*" })
      .catch(() => [] as chrome.tabs.Tab[]);

    const liveIds = new Set<number>();
    for (const tab of tabs) {
      const url = tab.url ?? tab.pendingUrl;
      if (tab.id !== undefined && url) {
        liveIds.add(tab.id);
        this.handleTabUrlObservation(tab.id, url, {
          knownWindowId: tab.windowId,
          title: tab.title,
          reportExisting: true,
          active: tab.active,
          pinned: tab.pinned,
        });
        if (!tab.discarded && tab.status === "complete") {
          void this.ensureContentScriptIfLoaded(tab.id);
        }
      }
    }

    for (const tabId of Array.from(this.tabRecords.keys())) {
      if (!liveIds.has(tabId)) {
        this.unregisterTab(tabId);
      }
    }
  }

  setTabState(tabId: number, state: TurnStateType): void {
    const record = this.tabRecords.get(tabId);
    const prevState = record?.state ?? TurnState.IDLE;
    if (record) {
      record.state = state;
      record.lastActiveAt = this.now();
    } else {
      const url = this.tabIdToUrl.get(tabId);
      if (url) {
        this.tabRecords.set(tabId, {
          tabId,
          url,
          state,
          lastActiveAt: this.now(),
          ephemeral: false,
        });
      }
    }
    this.schedulePersist();

    if (state === TurnState.IDLE && prevState !== TurnState.IDLE) {
      void this.enforcePoolCapacity();
    }
  }

  getTabState(tabId: number): TurnStateType {
    return this.tabRecords.get(tabId)?.state ?? TurnState.IDLE;
  }

  isTabIdle(tabId: number): boolean {
    return this.getTabState(tabId) === TurnState.IDLE;
  }

  getActiveTabCount(): number {
    return this.tabRecords.size > 0
      ? this.tabRecords.size
      : this.tabIdToUrl.size;
  }

  getChatIdForTab(tabId: number): string | undefined {
    return this.tabRecords.get(tabId)?.chatId;
  }

  getTabIdForChat(chatId: string): number | undefined {
    const direct = this.chatIdToTabId.get(chatId);
    if (direct !== undefined && this.tabRecords.has(direct)) {
      return direct;
    }
    for (const rec of this.tabRecords.values()) {
      if (rec.chatId === chatId) {
        return rec.tabId;
      }
    }
    return undefined;
  }

  getTabUrl(tabId: number): string | undefined {
    return this.tabRecords.get(tabId)?.url ?? this.tabIdToUrl.get(tabId);
  }

  getTabRecord(tabId: number): TabRecord | undefined {
    const rec = this.tabRecords.get(tabId);
    return rec ? { ...rec } : undefined;
  }

  listTabRecords(): TabRecord[] {
    return Array.from(this.tabRecords.values()).map((r) => ({ ...r }));
  }

  getOpenChatIds(): string[] {
    const ids = new Set<string>();
    for (const rec of this.tabRecords.values()) {
      if (rec.chatId && !isPendingChatId(rec.chatId)) {
        ids.add(rec.chatId);
      }
    }
    return Array.from(ids).sort();
  }

  setTabEphemeral(tabId: number, ephemeral: boolean): void {
    const rec = this.tabRecords.get(tabId);
    if (rec) {
      rec.ephemeral = ephemeral;
      this.schedulePersist();
    }
  }

  isTabEphemeral(tabId: number): boolean {
    return this.tabRecords.get(tabId)?.ephemeral ?? false;
  }

  async releaseEphemeralTab(
    tabId: number,
  ): Promise<{ closed: boolean; reason?: string }> {
    const record = this.tabRecords.get(tabId);
    if (!record) {
      return { closed: false, reason: `Tab ${tabId} is not registered` };
    }
    if (!record.ephemeral) {
      return { closed: false, reason: `Tab ${tabId} is not ephemeral` };
    }
    if (this.isQueueProtected(record)) {
      return {
        closed: false,
        reason: `Tab ${tabId} has a protected message queue`,
      };
    }

    let isActive = Boolean(record.active);
    try {
      const liveTab = await chrome.tabs.get(tabId);
      if (liveTab.active) {
        isActive = true;
      }
    } catch {
      this.unregisterTab(tabId);
      return { closed: false, reason: `Tab ${tabId} no longer exists` };
    }

    if (isActive) {
      return {
        closed: false,
        reason: `Tab ${tabId} is currently active in foreground`,
      };
    }

    await this.closeTabSilently(tabId);
    return { closed: true };
  }

  async releaseTab(options: {
    chatId?: string;
    tabId?: number;
    onlyIfEphemeral?: boolean;
  }): Promise<ExtReleaseTabResult> {
    await this.init();
    const targetTabId =
      options.tabId ??
      (options.chatId ? this.getTabIdForChat(options.chatId) : undefined);

    if (targetTabId === undefined) {
      return { closed: false, reason: "No matching open tab found" };
    }

    if (options.onlyIfEphemeral) {
      return this.releaseEphemeralTab(targetTabId);
    }

    const record = this.tabRecords.get(targetTabId);
    let isActive = Boolean(record?.active);
    try {
      const liveTab = await chrome.tabs.get(targetTabId);
      if (liveTab.active) {
        isActive = true;
      }
    } catch {
      this.unregisterTab(targetTabId);
      return { closed: false, reason: `Tab ${targetTabId} no longer exists` };
    }

    if (isActive) {
      return {
        closed: false,
        reason: `Tab ${targetTabId} is currently active in foreground`,
      };
    }

    await this.closeTabSilently(targetTabId);
    return { closed: true };
  }

  wasChatDetachedFromTab(tabId: number, chatId: string): boolean {
    return this.detachedChatsByTab.get(tabId)?.has(chatId) ?? false;
  }

  detachChatFromTab(tabId: number, chatId: string): void {
    if (this.chatIdToTabId.get(chatId) === tabId) {
      this.chatIdToTabId.delete(chatId);
    }
    const rec = this.tabRecords.get(tabId);
    if (rec) {
      if (rec.chatId === chatId) {
        delete rec.chatId;
      }
      rec.state = TurnState.IDLE;
      rec.lastActiveAt = this.now();
    }
    if (chatId && !isPendingChatId(chatId)) {
      this.markChatDetachedFromTab(tabId, chatId);
    }
    this.notifyOpenChatsIfChanged();
    this.schedulePersist();
  }

  private isQueueProtected(rec: TabRecord): boolean {
    return Boolean(this.hasProtectedQueueFn?.(rec.tabId, rec.chatId));
  }

  private getBackgroundPoolRecords(): TabRecord[] {
    const out: TabRecord[] = [];
    for (const rec of this.tabRecords.values()) {
      if (!rec.active && !rec.pinned) {
        out.push(rec);
      }
    }
    return out;
  }

  private findLruIdleBackgroundTab(excludeTabId?: number): TabRecord | null {
    const candidates = this.getBackgroundPoolRecords()
      .filter(
        (rec) =>
          rec.tabId !== excludeTabId &&
          rec.state === TurnState.IDLE &&
          !this.isQueueProtected(rec),
      )
      .sort((a, b) => a.lastActiveAt - b.lastActiveAt || a.tabId - b.tabId);
    return candidates[0] ?? null;
  }

  /**
   * Enforces the background tab pool LRU cap without killing any non-IDLE (busy) tabs.
   */
  async enforcePoolCapacity(
    maxBackgroundTabs = this.defaultMaxBackgroundTabs,
  ): Promise<number[]> {
    const bgTabs = this.getBackgroundPoolRecords();
    if (bgTabs.length <= maxBackgroundTabs) {
      return [];
    }

    const idleCandidates = bgTabs
      .filter(
        (rec) => rec.state === TurnState.IDLE && !this.isQueueProtected(rec),
      )
      .sort((a, b) => a.lastActiveAt - b.lastActiveAt || a.tabId - b.tabId);

    const closed: number[] = [];
    let remainingBg = bgTabs.length;

    for (const victim of idleCandidates) {
      if (remainingBg <= maxBackgroundTabs) {
        break;
      }
      await this.closeTabSilently(victim.tabId);
      closed.push(victim.tabId);
      remainingBg -= 1;
    }

    return closed;
  }

  /**
   * Closes idle background tabs exceeding ttlMs; exempts active and pinned tabs.
   */
  async runIdleTtlGc(
    nowTs = this.now(),
    ttlMs = this.defaultIdleTtlMs,
  ): Promise<number[]> {
    const closed: number[] = [];
    const records = Array.from(this.tabRecords.values());
    for (const rec of records) {
      if (
        rec.state === TurnState.IDLE &&
        !rec.active &&
        !rec.pinned &&
        !this.isQueueProtected(rec) &&
        nowTs - rec.lastActiveAt > ttlMs
      ) {
        await this.closeTabSilently(rec.tabId);
        closed.push(rec.tabId);
      }
    }
    return closed;
  }

  /**
   * Global single-chatId Survivor Election: ensures at most one tab holds a real chatId.
   */
  async deduplicateChatId(
    chatId: string,
    preferredTabId?: number,
  ): Promise<number | undefined> {
    if (isPendingChatId(chatId)) {
      return undefined;
    }
    const existingInFlight = this.dedupInFlight.get(chatId);
    if (existingInFlight) {
      return existingInFlight;
    }

    const run = this.deduplicateChatIdInternal(chatId, preferredTabId);
    this.dedupInFlight.set(chatId, run);
    try {
      return await run;
    } finally {
      if (this.dedupInFlight.get(chatId) === run) {
        this.dedupInFlight.delete(chatId);
      }
    }
  }

  private async deduplicateChatIdInternal(
    chatId: string,
    preferredTabId?: number,
  ): Promise<number | undefined> {
    const matches = Array.from(this.tabRecords.values()).filter(
      (rec) => rec.chatId === chatId,
    );
    if (matches.length === 0) {
      return undefined;
    }
    if (matches.length === 1) {
      this.chatIdToTabId.set(chatId, matches[0]!.tabId);
      return matches[0]!.tabId;
    }

    // Refresh active status from live Chrome tabs when available.
    for (const rec of matches) {
      try {
        const live = await chrome.tabs.get(rec.tabId);
        rec.active = Boolean(live.active);
        rec.pinned = Boolean(live.pinned);
      } catch {
        // Use cached flags if tab lookup fails.
      }
    }

    const sorted = [...matches].sort((a, b) => {
      const aBusy = isBusyTurnState(a.state) ? 1 : 0;
      const bBusy = isBusyTurnState(b.state) ? 1 : 0;
      if (aBusy !== bBusy) {
        return bBusy - aBusy;
      }
      const aActive = a.active ? 1 : 0;
      const bActive = b.active ? 1 : 0;
      if (aActive !== bActive) {
        return bActive - aActive;
      }
      if (a.lastActiveAt !== b.lastActiveAt) {
        return b.lastActiveAt - a.lastActiveAt;
      }
      const aPref = a.tabId === preferredTabId ? 1 : 0;
      const bPref = b.tabId === preferredTabId ? 1 : 0;
      if (aPref !== bPref) {
        return bPref - aPref;
      }
      return b.tabId - a.tabId;
    });

    const survivor = sorted[0]!;
    const duplicates = sorted.slice(1);
    const hadActiveDuplicate = duplicates.some((d) => Boolean(d.active));

    for (const dup of duplicates) {
      await this.closeTabSilently(dup.tabId);
    }

    // If a duplicate IDLE tab was focused by user while survivor is an active stream tab, focus survivor!
    if (hadActiveDuplicate && !survivor.active) {
      await this.activateTabAndFocusWindow(survivor.tabId);
      survivor.active = true;
      survivor.lastActiveAt = this.now();
    }

    this.chatIdToTabId.set(chatId, survivor.tabId);
    this.notifyOpenChatsIfChanged();
    this.schedulePersist();
    return survivor.tabId;
  }

  /**
   * Handles Demote & Promote seamless tab handoff triggered by content script clicks/shortcuts.
   */
  async handleNavigationHandoff(
    sourceTabId: number,
    request: NavigationHandoffRequest,
  ): Promise<HandoffNavigationResponse> {
    await this.init();

    const sourceTabInfo = await chrome.tabs
      .get(sourceTabId)
      .catch(() => null);
    const sourceWindowId = sourceTabInfo?.windowId;
    const sourceGroupId =
      sourceTabInfo?.groupId !== undefined && sourceTabInfo.groupId >= 0
        ? sourceTabInfo.groupId
        : undefined;
    const sourceRecord = this.tabRecords.get(sourceTabId);
    const nowTs = this.now();

    const parsedCurrent = parseGeminiUrl(request.currentUrl);
    const parsedTarget = request.targetUrl
      ? parseGeminiUrl(request.targetUrl)
      : null;
    const accountIndex =
      sourceRecord?.accountIndex ??
      parsedCurrent.accountIndex ??
      parsedTarget?.accountIndex;

    if (
      !request.isNewChat &&
      request.targetChatId &&
      request.targetChatId === (sourceRecord?.chatId ?? request.currentChatId)
    ) {
      return { ok: true, action: "noop", targetTabId: sourceTabId };
    }

    // Step 1: If targetChatId already exists in an open tab, switch to that tab (preserving its browser group).
    if (!request.isNewChat && request.targetChatId) {
      let existingTargetId = this.getTabIdForChat(request.targetChatId);
      if (existingTargetId === undefined) {
        await this.syncExistingTabs();
        existingTargetId = this.getTabIdForChat(request.targetChatId);
      }

      if (existingTargetId !== undefined && existingTargetId !== sourceTabId) {
        const targetTab = await chrome.tabs
          .get(existingTargetId)
          .catch(() => null);
        if (targetTab) {
          await this.ensureNoDiscard(existingTargetId);
          await this.activateTabAndFocusWindow(
            existingTargetId,
            sourceWindowId,
          );
          this.markOnlyTabActive(existingTargetId, sourceTabId, nowTs);

          if (sourceRecord) {
            sourceRecord.active = false;
            sourceRecord.lastActiveAt = nowTs;
          }
          this.schedulePersist();
          return {
            ok: true,
            action: "promoted",
            targetTabId: existingTargetId,
          };
        }
        this.unregisterTab(existingTargetId);
      } else if (existingTargetId === sourceTabId) {
        return { ok: true, action: "noop", targetTabId: sourceTabId };
      }
    }

    // Step 2: Target chat does not exist in any open tab (or user clicked New Chat) -> open a new foreground tab.
    const resolvedTargetUrl =
      request.isNewChat || !request.targetUrl
        ? buildGeminiAppUrl({
            ...(accountIndex !== undefined ? { accountIndex } : {}),
          })
        : request.targetUrl;

    const created = await chrome.tabs.create({
      url: resolvedTargetUrl,
      active: true,
      ...(sourceWindowId !== undefined ? { windowId: sourceWindowId } : {}),
      ...(sourceTabInfo && typeof sourceTabInfo.index === "number"
        ? { index: sourceTabInfo.index + 1 }
        : {}),
    });
    if (created.id === undefined) {
      return { ok: false, error: "Failed to create foreground Gemini tab" };
    }
    const newTabId = created.id;
    const newChatId =
      !request.isNewChat && request.targetChatId
        ? request.targetChatId
        : `pending:${newTabId}`;

    this.tabRecords.set(newTabId, {
      tabId: newTabId,
      chatId: newChatId,
      url: resolvedTargetUrl,
      ...(accountIndex !== undefined ? { accountIndex } : {}),
      state: TurnState.IDLE,
      lastActiveAt: nowTs,
      ephemeral: false,
      active: true,
      pinned: false,
    });
    this.tabIdToUrl.set(newTabId, resolvedTargetUrl);
    if (!isPendingChatId(newChatId)) {
      this.chatIdToTabId.set(newChatId, newTabId);
    }

    this.markOnlyTabActive(newTabId, sourceTabId, nowTs);
    if (sourceRecord) {
      sourceRecord.active = false;
      sourceRecord.lastActiveAt = nowTs;
    }
    await this.ensureNoDiscard(newTabId);

    // Keep the newly opened tab inside the same browser group as the source tab (if any),
    // and consolidate any duplicate same-named groups in this window.
    if (
      sourceGroupId !== undefined &&
      typeof chrome !== "undefined" &&
      chrome.tabs?.group
    ) {
      if (sourceWindowId !== undefined) {
        await this.runInWindowGroupQueue(sourceWindowId, async () => {
          await chrome.tabs
            .group({ groupId: sourceGroupId, tabIds: [newTabId] })
            .catch(() => {});
          await this.consolidateSameNameGroupsInWindowLocked(sourceWindowId);
        });
      } else {
        await chrome.tabs
          .group({ groupId: sourceGroupId, tabIds: [newTabId] })
          .catch(() => {});
      }
    }

    this.notifyOpenChatsIfChanged();
    this.schedulePersist();
    return { ok: true, action: "opened_new", targetTabId: newTabId };
  }

  private async activateTabAndFocusWindow(
    tabId: number,
    sourceWindowId?: number,
  ): Promise<void> {
    const targetTab = await chrome.tabs.get(tabId).catch(() => null);
    if (
      targetTab?.groupId !== undefined &&
      targetTab.groupId >= 0 &&
      typeof chrome !== "undefined" &&
      chrome.tabGroups?.update
    ) {
      await chrome.tabGroups
        .update(targetTab.groupId, { collapsed: false })
        .catch(() => {});
    }
    await chrome.tabs.update(tabId, { active: true }).catch(() => {});
    if (
      targetTab?.windowId !== undefined &&
      targetTab.windowId !== sourceWindowId &&
      typeof chrome !== "undefined" &&
      chrome.windows?.update
    ) {
      await chrome.windows
        .update(targetTab.windowId, { focused: true })
        .catch(() => {});
    }
  }

  private markOnlyTabActive(
    activeTabId: number,
    demotedTabId: number,
    nowTs: number,
  ): void {
    const activeRec = this.tabRecords.get(activeTabId);
    if (activeRec) {
      activeRec.active = true;
      activeRec.lastActiveAt = nowTs;
    }
    const demotedRec = this.tabRecords.get(demotedTabId);
    if (demotedRec) {
      demotedRec.active = false;
      demotedRec.lastActiveAt = nowTs;
    }
  }

  async listOpenChats(): Promise<ChatSummary[]> {
    await this.syncExistingTabs();
    const tabs = await chrome.tabs
      .query({ url: "https://gemini.google.com/*" })
      .catch(() => [] as chrome.tabs.Tab[]);

    const summaries: ChatSummary[] = [];
    for (const tab of tabs) {
      if (tab.id === undefined || !tab.url) {
        continue;
      }
      const parsed = parseGeminiUrl(tab.url);
      if (!parsed.isGemini || !isGeminiChatRoute(parsed.route)) {
        continue;
      }
      const chatId = parsed.chatId ?? `pending:${tab.id}`;
      const state = this.getTabState(tab.id);
      summaries.push({
        chatId,
        title: tab.title?.trim() || `Gemini Chat (${chatId})`,
        url: parsed.canonicalUrl,
        tabId: tab.id,
        isOpenTab: true,
        status: state,
      });
    }
    return summaries;
  }

  async openBackgroundTabForChat(
    chatId: string,
    accountIndex?: number,
    options?: { priority?: NavigationPriority },
  ): Promise<ResolvedTab> {
    await this.init();
    const existingTabId = this.getTabIdForChat(chatId);
    if (existingTabId !== undefined) {
      const verified = await this.verifyGeminiTab(existingTabId);
      if (verified && verified.chatId === chatId) {
        this.managedTabIds.add(verified.tabId);
        await this.ensureNoDiscard(verified.tabId);
        if (!this.tabRecords.get(verified.tabId)?.active) {
          await this.ensureTabInCastorPoolGroup(verified.tabId, undefined, {
            collapse: true,
          });
        }
        await this.ensureContentScriptReady(verified.tabId);
        return verified;
      }
    }
    return this.resolveOrOpenTab({
      chatId,
      accountIndex,
      ...(options?.priority ? { priority: options.priority } : {}),
    });
  }

  async reloadTabAndWaitReady(
    tabId: number,
    options?: { priority?: NavigationPriority },
  ): Promise<void> {
    const priority = options?.priority ?? "high";
    await this.runThrottledNavigation(
      { priority, dedupeKey: `reload:${tabId}`, label: `reload:${tabId}` },
      async () => {
        await this.ensureNoDiscard(tabId);
        await this.disarmBeforeUnloadForTab(tabId);
        await chrome.tabs.reload(tabId);
        await this.waitForTabLoad(tabId);
        await this.assertHealthyLandingUrl(tabId);
        await this.ensureContentScriptReady(tabId);
        const rec = this.tabRecords.get(tabId);
        if (rec) {
          rec.lastActiveAt = this.now();
          this.schedulePersist();
        }
      },
    );
  }

  async resolveOrOpenTab(options: {
    chatId?: string;
    newChat?: boolean;
    accountIndex?: number;
    tabId?: number;
    priority?: NavigationPriority;
  }): Promise<ResolvedTab> {
    await this.init();
    const priority = options.priority ?? "high";

    // 1-Chat-1-Tab hard routing lock: newChat ALWAYS opens an isolated background tab.
    if (options.newChat) {
      const newChatUrl = buildGeminiAppUrl({
        accountIndex: options.accountIndex,
      });
      return this.openOrReuseBackgroundTab(newChatUrl, undefined, priority);
    }

    if (options.tabId !== undefined) {
      const existing = await this.verifyGeminiTab(options.tabId);
      if (!existing) {
        throw new Error(`Tab ${options.tabId} is not an active Gemini tab`);
      }

      // Never reuse or navigate a tab bound to a different chatId or a non-IDLE tab.
      if (options.chatId && existing.chatId !== options.chatId) {
        // Enforce 1-Chat-1-Tab isolation by resolving/opening target chatId's own tab.
      } else {
        if (!this.isTabIdle(existing.tabId)) {
          throw new Error(
            `Tab ${existing.tabId} is currently busy (${this.getTabState(existing.tabId)})`,
          );
        }
        this.managedTabIds.add(existing.tabId);
        this.touchRecord(existing.tabId);
        await this.ensureNoDiscard(existing.tabId);
        if (!this.tabRecords.get(existing.tabId)?.active) {
          await this.ensureTabInCastorPoolGroup(existing.tabId, undefined, {
            collapse: true,
          });
        }
        await this.ensureContentScriptReady(existing.tabId);
        return existing;
      }
    }

    if (options.chatId) {
      const mappedTabId = this.getTabIdForChat(options.chatId);
      if (mappedTabId !== undefined) {
        const verified = await this.verifyGeminiTab(mappedTabId);
        if (verified && verified.chatId === options.chatId) {
          if (!this.isTabIdle(verified.tabId)) {
            throw new Error(
              `Tab ${verified.tabId} for chatId "${options.chatId}" is currently busy (${this.getTabState(verified.tabId)})`,
            );
          }
          this.managedTabIds.add(verified.tabId);
          this.touchRecord(verified.tabId);
          await this.ensureNoDiscard(verified.tabId);
          if (!this.tabRecords.get(verified.tabId)?.active) {
            await this.ensureTabInCastorPoolGroup(verified.tabId, undefined, {
              collapse: true,
            });
          }
          await this.ensureContentScriptReady(verified.tabId);
          return verified;
        }
      }

      // Scan open tabs in case a matching chatId was opened manually.
      await this.syncExistingTabs();
      const rescannedTabId = this.getTabIdForChat(options.chatId);
      if (rescannedTabId !== undefined) {
        const verified = await this.verifyGeminiTab(rescannedTabId);
        if (verified && verified.chatId === options.chatId) {
          if (!this.isTabIdle(verified.tabId)) {
            throw new Error(
              `Tab ${verified.tabId} for chatId "${options.chatId}" is currently busy (${this.getTabState(verified.tabId)})`,
            );
          }
          this.managedTabIds.add(verified.tabId);
          this.touchRecord(verified.tabId);
          await this.ensureNoDiscard(verified.tabId);
          if (!this.tabRecords.get(verified.tabId)?.active) {
            await this.ensureTabInCastorPoolGroup(verified.tabId, undefined, {
              collapse: true,
            });
          }
          await this.ensureContentScriptReady(verified.tabId);
          return verified;
        }
      }

      const targetUrl = buildGeminiAppUrl({
        chatId: options.chatId,
        accountIndex: options.accountIndex,
      });
      return this.openOrReuseBackgroundTab(targetUrl, options.chatId, priority);
    }

    // New chat flow (never hijack any existing chat tab)
    const newChatUrl = buildGeminiAppUrl({
      accountIndex: options.accountIndex,
    });
    return this.openOrReuseBackgroundTab(newChatUrl, undefined, priority);
  }

  private async openOrReuseBackgroundTab(
    targetUrl: string,
    expectedChatId?: string,
    priority: NavigationPriority = "high",
  ): Promise<ResolvedTab> {
    const dedupeKey = expectedChatId ? `open:${expectedChatId}` : undefined;
    return this.runThrottledNavigation(
      {
        priority,
        ...(dedupeKey ? { dedupeKey } : {}),
        label: dedupeKey ?? "open:new",
      },
      async () => {
        const bgTabs = this.getBackgroundPoolRecords();
        if (bgTabs.length >= this.defaultMaxBackgroundTabs) {
          const victim = this.findLruIdleBackgroundTab();
          if (victim) {
            return this.reuseBackgroundTab(
              victim.tabId,
              targetUrl,
              expectedChatId,
            );
          }
        }
        return this.createAndPrepareTab(targetUrl, expectedChatId);
      },
    );
  }

  private async reuseBackgroundTab(
    tabId: number,
    targetUrl: string,
    expectedChatId?: string,
  ): Promise<ResolvedTab> {
    const rec = this.tabRecords.get(tabId);
    const oldChatId = rec?.chatId;
    if (oldChatId) {
      if (this.chatIdToTabId.get(oldChatId) === tabId) {
        this.chatIdToTabId.delete(oldChatId);
      }
      if (!isPendingChatId(oldChatId)) {
        this.markChatDetachedFromTab(tabId, oldChatId);
      }
    }
    if (rec) {
      rec.chatId = expectedChatId ?? `pending:${tabId}`;
      rec.url = targetUrl;
      rec.state = TurnState.IDLE;
      rec.ephemeral = false;
      rec.lastActiveAt = this.now();
      delete rec.title;
    }

    this.managedTabIds.add(tabId);
    await this.ensureNoDiscard(tabId);
    await this.ensureTabInCastorPoolGroup(tabId, undefined, { collapse: true });
    await chrome.tabs.update(tabId, { url: targetUrl });
    await this.waitForTabLoad(tabId);
    const landedUrl = await this.assertHealthyLandingUrl(tabId, targetUrl);
    await this.ensureContentScriptReady(tabId);

    const latestTab = await chrome.tabs.get(tabId);
    const currentUrl = latestTab.url ?? landedUrl;
    const parsed = parseGeminiUrl(currentUrl);
    const resolvedChatId =
      parsed.chatId ?? expectedChatId ?? `pending:${tabId}`;

    this.registerMapping(tabId, resolvedChatId, parsed.canonicalUrl, {
      active: Boolean(latestTab.active),
      pinned: Boolean(latestTab.pinned),
      title: latestTab.title,
    });

    return {
      tabId,
      chatId: resolvedChatId,
      url: parsed.canonicalUrl,
      ...(parsed.accountIndex !== undefined
        ? { accountIndex: parsed.accountIndex }
        : {}),
    };
  }

  async resolveExistingTab(options: {
    chatId?: string;
    tabId?: number;
  }): Promise<ResolvedTab> {
    await this.init();

    if (options.tabId !== undefined) {
      const verified = await this.verifyGeminiTab(options.tabId);
      if (!verified) {
        throw new Error(`Tab ${options.tabId} is not an active Gemini tab`);
      }
      this.touchRecord(verified.tabId);
      await this.ensureNoDiscard(verified.tabId);
      await this.ensureContentScriptReady(verified.tabId);
      return verified;
    }

    if (options.chatId) {
      const mapped = this.getTabIdForChat(options.chatId);
      if (mapped !== undefined) {
        const verified = await this.verifyGeminiTab(mapped);
        if (verified && verified.chatId === options.chatId) {
          this.touchRecord(verified.tabId);
          await this.ensureNoDiscard(verified.tabId);
          await this.ensureContentScriptReady(verified.tabId);
          return verified;
        }
      }
      await this.syncExistingTabs();
      const rescanned = this.getTabIdForChat(options.chatId);
      if (rescanned !== undefined) {
        const verified = await this.verifyGeminiTab(rescanned);
        if (verified && verified.chatId === options.chatId) {
          this.touchRecord(verified.tabId);
          await this.ensureNoDiscard(verified.tabId);
          await this.ensureContentScriptReady(verified.tabId);
          return verified;
        }
      }
      throw new Error(`No open Gemini tab found for chatId "${options.chatId}"`);
    }

    // Fall back to active Gemini tab, or any open Gemini tab.
    const tabs = await chrome.tabs
      .query({ url: "https://gemini.google.com/*" })
      .catch(() => [] as chrome.tabs.Tab[]);
    const preferred = tabs.find((t) => t.active) ?? tabs[0];
    if (preferred?.id !== undefined) {
      const verified = await this.verifyGeminiTab(preferred.id);
      if (verified) {
        this.touchRecord(verified.tabId);
        await this.ensureNoDiscard(verified.tabId);
        await this.ensureContentScriptReady(verified.tabId);
        return verified;
      }
    }

    throw new Error("No open Gemini tab found");
  }

  async resolveOrOpenReconcileTab(options: {
    chatId: string;
    url: string;
    excludeTabId?: number;
  }): Promise<{ tabId: number; url: string; reused: boolean }> {
    await this.init();

    const tryReuseTab = async (
      tabId: number,
    ): Promise<{ tabId: number; url: string; reused: boolean } | null> => {
      if (tabId === options.excludeTabId) {
        return null;
      }
      const verified = await this.verifyGeminiTab(tabId);
      if (!verified || verified.chatId !== options.chatId) {
        return null;
      }
      this.managedTabIds.add(verified.tabId);
      this.touchRecord(verified.tabId);
      await this.ensureNoDiscard(verified.tabId);
      await this.ensureContentScriptReady(verified.tabId);
      return { tabId: verified.tabId, url: verified.url, reused: true };
    };

    const mappedTabId = this.getTabIdForChat(options.chatId);
    if (mappedTabId !== undefined) {
      const reused = await tryReuseTab(mappedTabId);
      if (reused) {
        return reused;
      }
    }

    await this.syncExistingTabs();
    const rescannedTabId = this.getTabIdForChat(options.chatId);
    if (rescannedTabId !== undefined) {
      const reused = await tryReuseTab(rescannedTabId);
      if (reused) {
        return reused;
      }
    }

    const openTabs = await chrome.tabs
      .query({ url: "https://gemini.google.com/*" })
      .catch(() => [] as chrome.tabs.Tab[]);
    for (const tab of openTabs) {
      if (tab.id === undefined || tab.id === options.excludeTabId || !tab.url) {
        continue;
      }
      const parsed = parseGeminiUrl(tab.url);
      if (!parsed.isGemini || parsed.chatId !== options.chatId) {
        continue;
      }
      const reused = await tryReuseTab(tab.id);
      if (reused) {
        return reused;
      }
    }

    const parsedInput = options.url ? parseGeminiUrl(options.url) : null;
    const targetUrl =
      parsedInput?.isGemini && parsedInput.chatId === options.chatId
        ? options.url
        : buildGeminiAppUrl({
            chatId: options.chatId,
            ...(parsedInput?.isGemini && parsedInput.accountIndex !== undefined
              ? { accountIndex: parsedInput.accountIndex }
              : {}),
          });

    return this.runThrottledNavigation(
      {
        priority: "high",
        dedupeKey: `reconcile:${options.chatId}`,
        label: `reconcile:${options.chatId}`,
      },
      async () => {
        const created = await chrome.tabs.create({
          url: targetUrl,
          active: false,
        });
        if (created.id === undefined) {
          throw new Error(
            `Failed to create background reconcile tab for chatId "${options.chatId}"`,
          );
        }
        const tabId = created.id;
        this.managedTabIds.add(tabId);
        this.registerMapping(tabId, options.chatId, targetUrl, {
          active: false,
          pinned: Boolean(created.pinned),
        });
        await this.ensureNoDiscard(tabId);
        await this.ensureTabInCastorPoolGroup(tabId, created.windowId, {
          collapse: true,
        });
        await this.waitForTabLoad(tabId);
        const landedUrl = await this.assertHealthyLandingUrl(tabId, targetUrl);
        await this.ensureContentScriptReady(tabId);

        const latestTab = await chrome.tabs.get(tabId);
        const currentUrl = latestTab.url ?? landedUrl;
        const parsedLatest = parseGeminiUrl(currentUrl);
        if (
          parsedLatest.isGemini &&
          parsedLatest.chatId &&
          parsedLatest.chatId !== options.chatId
        ) {
          throw new Error(
            `Background reconcile tab ${tabId} navigated to unexpected chatId "${parsedLatest.chatId}" (expected "${options.chatId}")`,
          );
        }
        const finalUrl = parsedLatest.isGemini
          ? parsedLatest.canonicalUrl
          : currentUrl;
        this.registerMapping(tabId, options.chatId, finalUrl, {
          active: Boolean(latestTab.active),
          pinned: Boolean(latestTab.pinned),
          title: latestTab.title,
        });

        return { tabId, url: finalUrl, reused: false };
      },
    );
  }

  async findTabForAccount(accountIndex?: number): Promise<ResolvedTab | null> {
    await this.init();
    const tabs = await chrome.tabs
      .query({ url: "https://gemini.google.com/*" })
      .catch(() => [] as chrome.tabs.Tab[]);

    for (const tab of tabs) {
      if (tab.id === undefined || !tab.url) {
        continue;
      }
      // Hard routing lock: never disturb a non-IDLE tab.
      if (!this.isTabIdle(tab.id)) {
        continue;
      }
      const parsed = parseGeminiUrl(tab.url);
      if (!parsed.isGemini || !isGeminiChatRoute(parsed.route)) {
        continue;
      }
      if (
        accountIndex !== undefined &&
        parsed.accountIndex !== accountIndex
      ) {
        continue;
      }
      const verified = await this.verifyGeminiTab(tab.id);
      if (verified && this.isTabIdle(verified.tabId)) {
        await this.ensureContentScriptReady(verified.tabId);
        return verified;
      }
    }
    return null;
  }

  async findIdleSearchTab(
    accountIndex?: number,
  ): Promise<{ tabId: number; rawUrl: string } | null> {
    await this.init();
    const tabs = await chrome.tabs
      .query({ url: "https://gemini.google.com/*" })
      .catch(() => [] as chrome.tabs.Tab[]);

    for (const tab of tabs) {
      if (tab.id === undefined || !tab.url) {
        continue;
      }
      if (!this.isTabIdle(tab.id)) {
        continue;
      }
      const parsed = parseGeminiUrl(tab.url);
      if (!parsed.isGemini || parsed.route !== "search") {
        continue;
      }
      if (
        accountIndex !== undefined &&
        parsed.accountIndex !== accountIndex
      ) {
        continue;
      }
      await this.ensureNoDiscard(tab.id);
      await this.ensureContentScriptReady(tab.id);
      return { tabId: tab.id, rawUrl: tab.url };
    }
    return null;
  }

  async navigateIdleSearchTab(tabId: number, url: string): Promise<void> {
    await this.runThrottledNavigation(
      { priority: "high", dedupeKey: `search:${tabId}`, label: `search:${tabId}` },
      async () => {
        if (!this.isTabIdle(tabId)) {
          throw new Error(`Refusing to navigate non-IDLE tab ${tabId}`);
        }
        await chrome.tabs.update(tabId, { url });
        await this.waitForTabLoad(tabId);
        await this.assertHealthyLandingUrl(tabId, url);
        await this.ensureContentScriptReady(tabId);
      },
    );
  }

  async openTemporaryTab(url: string): Promise<number> {
    return this.runThrottledNavigation(
      { priority: "high", label: "temp_tab" },
      async () => {
        const tab = await chrome.tabs.create({ url, active: false });
        if (tab.id === undefined) {
          throw new Error(`Failed to create tab for ${url}`);
        }
        const tabId = tab.id;
        this.managedTabIds.add(tabId);
        try {
          await this.ensureNoDiscard(tabId);
          await this.ensureTabInCastorPoolGroup(tabId, tab.windowId, {
            collapse: true,
          });
          await this.waitForTabLoad(tabId);
          await this.assertHealthyLandingUrl(tabId, url);
          await this.ensureContentScriptReady(tabId);
          return tabId;
        } catch (err) {
          await this.closeTabSilently(tabId).catch(() => {});
          throw err;
        }
      },
    );
  }

  async closeTab(tabId: number): Promise<void> {
    await this.closeTabSilently(tabId);
  }

  private async disarmBeforeUnloadForTab(tabId: number): Promise<void> {
    if (typeof chrome === "undefined") {
      return;
    }
    const tab = await chrome.tabs?.get?.(tabId).catch(() => null);
    if (tab?.discarded) {
      return;
    }

    const tasks: Array<Promise<unknown>> = [];
    if (chrome.tabs?.sendMessage) {
      tasks.push(
        chrome.tabs
          .sendMessage(tabId, { type: "castor:prepareSilentClose" })
          .catch(() => {}),
      );
    }
    if (chrome.scripting?.executeScript) {
      tasks.push(
        chrome.scripting
          .executeScript({
            target: { tabId },
            world: "MAIN",
            func: (eventName: string) => {
              try {
                window.onbeforeunload = null;
              } catch {
                // Ignore read-only onbeforeunload.
              }
              try {
                window.dispatchEvent(new Event(eventName));
              } catch {
                // Ignore dispatch errors.
              }
            },
            args: ["castor:allow-unload"],
          })
          .catch(() => {}),
      );
    }

    if (tasks.length === 0) {
      return;
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([
      Promise.allSettled(tasks),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 350);
      }),
    ]);
    if (timer !== null) {
      clearTimeout(timer);
    }
  }

  private async closeTabSilently(tabId: number): Promise<void> {
    this.closingTabIds.add(tabId);
    await this.disarmBeforeUnloadForTab(tabId);
    this.unregisterTab(tabId);
    await chrome.tabs.remove(tabId).catch(() => {});
  }

  async ensureNoDiscard(tabId: number): Promise<void> {
    await chrome.tabs
      .update(tabId, { autoDiscardable: false })
      .catch(() => {});
  }

  private async runInWindowGroupQueue<T>(
    windowId: number,
    task: () => Promise<T>,
  ): Promise<T> {
    const prev = this.windowGroupQueue.get(windowId) ?? Promise.resolve();
    const resultPromise = prev.catch(() => {}).then(task);
    const tail = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    this.windowGroupQueue.set(windowId, tail);
    return resultPromise;
  }

  private async consolidateSameNameGroupsInWindowLocked(
    windowId: number,
  ): Promise<number> {
    if (
      typeof chrome === "undefined" ||
      !chrome.tabs?.group ||
      !chrome.tabs?.query ||
      !chrome.tabGroups?.query
    ) {
      return 0;
    }

    const windowGroups = await chrome.tabGroups
      .query({ windowId })
      .catch(() => [] as chrome.tabGroups.TabGroup[]);
    if (windowGroups.length < 2) {
      return 0;
    }

    const groupsByTitle = new Map<string, chrome.tabGroups.TabGroup[]>();
    for (const group of windowGroups) {
      const normalizedTitle = (group.title ?? "").trim();
      if (!normalizedTitle) {
        // Never merge untitled user groups.
        continue;
      }
      const list = groupsByTitle.get(normalizedTitle) ?? [];
      list.push(group);
      groupsByTitle.set(normalizedTitle, list);
    }

    const activeTabs = await chrome.tabs
      .query({ windowId, active: true })
      .catch(() => [] as chrome.tabs.Tab[]);
    const activeTab = activeTabs[0];

    let mergedCount = 0;

    for (const [title, sameTitleGroups] of groupsByTitle.entries()) {
      if (sameTitleGroups.length < 2) {
        continue;
      }

      const tabsByGroup = new Map<number, chrome.tabs.Tab[]>();
      let touchesGeminiTab = title === CASTOR_TAB_GROUP_TITLE;

      for (const group of sameTitleGroups) {
        const groupTabs = await chrome.tabs
          .query({ windowId, groupId: group.id })
          .catch(() => [] as chrome.tabs.Tab[]);
        tabsByGroup.set(group.id, groupTabs);
        if (!touchesGeminiTab) {
          for (const t of groupTabs) {
            const rawUrl = t.url ?? t.pendingUrl;
            if (rawUrl && parseGeminiUrl(rawUrl).isGemini) {
              touchesGeminiTab = true;
              break;
            }
          }
        }
      }

      // Only touch Castor Pool groups or duplicate same-named groups that contain Gemini tabs.
      if (!touchesGeminiTab) {
        continue;
      }

      const sorted = [...sameTitleGroups].sort((a, b) => {
        const aHasActive = activeTab?.groupId === a.id ? 1 : 0;
        const bHasActive = activeTab?.groupId === b.id ? 1 : 0;
        if (aHasActive !== bHasActive) {
          return bHasActive - aHasActive;
        }
        const aCount = tabsByGroup.get(a.id)?.length ?? 0;
        const bCount = tabsByGroup.get(b.id)?.length ?? 0;
        if (aCount !== bCount) {
          return bCount - aCount;
        }
        return a.id - b.id;
      });

      const primary = sorted[0]!;
      const duplicates = sorted.slice(1);
      const tabIdsToMove: number[] = [];
      let movedContainsActive = false;

      for (const dup of duplicates) {
        const dupTabs = tabsByGroup.get(dup.id) ?? [];
        for (const t of dupTabs) {
          if (t.id !== undefined && !t.pinned) {
            tabIdsToMove.push(t.id);
            if (t.active || t.id === activeTab?.id) {
              movedContainsActive = true;
            }
          }
        }
      }

      if (tabIdsToMove.length > 0) {
        await chrome.tabs
          .group({
            groupId: primary.id,
            tabIds: tabIdsToMove,
          })
          .catch(() => {});
        mergedCount += duplicates.length;

        const primaryContainsActive =
          activeTab?.groupId === primary.id || movedContainsActive;
        if (primaryContainsActive && chrome.tabGroups?.update) {
          await chrome.tabGroups
            .update(primary.id, { collapsed: false })
            .catch(() => {});
        }
      }
    }

    return mergedCount;
  }

  async consolidateDuplicateTabGroups(windowId?: number): Promise<number> {
    try {
      if (
        typeof chrome === "undefined" ||
        !chrome.tabs?.group ||
        !chrome.tabs?.query ||
        !chrome.tabGroups?.query
      ) {
        return 0;
      }

      if (windowId !== undefined) {
        return await this.runInWindowGroupQueue(windowId, () =>
          this.consolidateSameNameGroupsInWindowLocked(windowId),
        );
      }

      const allGroups = await chrome.tabGroups
        .query({})
        .catch(() => [] as chrome.tabGroups.TabGroup[]);
      const windowIds = new Set<number>();
      for (const group of allGroups) {
        if (typeof group.windowId === "number") {
          windowIds.add(group.windowId);
        }
      }

      let totalMerged = 0;
      for (const wid of windowIds) {
        totalMerged += await this.runInWindowGroupQueue(wid, () =>
          this.consolidateSameNameGroupsInWindowLocked(wid),
        );
      }
      return totalMerged;
    } catch {
      return 0;
    }
  }

  async ensureTabInCastorPoolGroup(
    tabId: number,
    knownWindowId?: number,
    options?: { collapse?: boolean },
  ): Promise<void> {
    try {
      if (
        typeof chrome === "undefined" ||
        !chrome.tabs?.group ||
        !chrome.tabGroups?.query ||
        !chrome.tabGroups?.update
      ) {
        return;
      }

      let windowId = knownWindowId;
      if (windowId === undefined) {
        const initialTab = await chrome.tabs.get(tabId).catch(() => null);
        if (!initialTab || initialTab.windowId === undefined) {
          return;
        }
        windowId = initialTab.windowId;
      }

      await this.runInWindowGroupQueue(windowId, async () => {
        const initialLatestTab = await chrome.tabs.get(tabId).catch(() => null);
        if (
          !initialLatestTab ||
          initialLatestTab.windowId === undefined ||
          initialLatestTab.pinned ||
          initialLatestTab.active ||
          this.tabRecords.get(tabId)?.active
        ) {
          return;
        }

        if (
          initialLatestTab.url &&
          !parseGeminiUrl(initialLatestTab.url).isGemini
        ) {
          return;
        }

        const targetWindowId = initialLatestTab.windowId;
        if (chrome.windows?.get) {
          const win = await chrome.windows
            .get(targetWindowId)
            .catch(() => null);
          if (win && win.type && win.type !== "normal") {
            return;
          }
        }

        // First consolidate any duplicate same-named groups in this window so we never leave or create duplicates.
        await this.consolidateSameNameGroupsInWindowLocked(targetWindowId);

        const latestTab = await chrome.tabs.get(tabId).catch(() => null);
        if (
          !latestTab ||
          latestTab.windowId !== targetWindowId ||
          latestTab.pinned ||
          latestTab.active ||
          this.tabRecords.get(tabId)?.active
        ) {
          return;
        }

        const windowGroups = await chrome.tabGroups
          .query({ windowId: targetWindowId })
          .catch(() => [] as chrome.tabGroups.TabGroup[]);
        const castorGroups = windowGroups.filter(
          (g) => (g.title ?? "").trim() === CASTOR_TAB_GROUP_TITLE,
        );
        const castorGroupIds = new Set(castorGroups.map((g) => g.id));

        const activeTabs = await chrome.tabs
          .query({ windowId: targetWindowId, active: true })
          .catch(() => [] as chrome.tabs.Tab[]);
        const activeTab = activeTabs[0];
        const isThisTabActive =
          Boolean(latestTab.active) || activeTab?.id === tabId;

        const shouldCollapse =
          options?.collapse === true ? !isThisTabActive : false;

        const existingGroup =
          castorGroups.find((g) => activeTab?.groupId === g.id) ??
          castorGroups[0];

        // Never steal a tab out of a user-created non-Castor browser tab group.
        if (
          latestTab.groupId !== undefined &&
          latestTab.groupId >= 0 &&
          !castorGroupIds.has(latestTab.groupId)
        ) {
          return;
        }

        if (existingGroup) {
          if (latestTab.groupId !== existingGroup.id) {
            await chrome.tabs.group({
              groupId: existingGroup.id,
              tabIds: [tabId],
            });
          }
          const groupContainsActive =
            isThisTabActive || activeTab?.groupId === existingGroup.id;
          if (
            (existingGroup.collapsed || shouldCollapse) &&
            !groupContainsActive
          ) {
            await chrome.tabGroups
              .update(existingGroup.id, {
                title: CASTOR_TAB_GROUP_TITLE,
                collapsed: true,
              })
              .catch(() => {});
          }
          return;
        }

        const createdGroupId = await chrome.tabs.group({
          createProperties: { windowId: targetWindowId },
          tabIds: [tabId],
        });
        if (createdGroupId !== undefined) {
          await chrome.tabGroups
            .update(createdGroupId, {
              title: CASTOR_TAB_GROUP_TITLE,
              ...(!isThisTabActive ? { collapsed: true } : {}),
            })
            .catch(() => {});
        }
      });
    } catch {
      // Defensive: tabGroups may be unavailable in tests or restricted contexts.
    }
  }

  private async ungroupFromCastorPoolIfNeeded(tabId: number): Promise<void> {
    try {
      if (
        typeof chrome === "undefined" ||
        !chrome.tabs?.ungroup ||
        !chrome.tabGroups?.get
      ) {
        return;
      }
      const initialTab = await chrome.tabs.get(tabId).catch(() => null);
      if (!initialTab) {
        return;
      }
      if (initialTab.windowId !== undefined) {
        const pendingGroupOp = this.windowGroupQueue.get(initialTab.windowId);
        if (pendingGroupOp) {
          await pendingGroupOp.catch(() => {});
        }
      }
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab || tab.groupId === undefined || tab.groupId < 0) {
        return;
      }
      const group = await chrome.tabGroups.get(tab.groupId).catch(() => null);
      if (group?.title === CASTOR_TAB_GROUP_TITLE) {
        await chrome.tabs.ungroup(tabId).catch(() => {});
      }
    } catch {
      // Ignore if tab or group no longer exists.
    }
  }

  private async ensureContentScriptIfLoaded(tabId: number): Promise<void> {
    if (this.injectingTabs.has(tabId)) {
      return;
    }
    this.injectingTabs.add(tabId);
    try {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (
        !tab ||
        tab.discarded ||
        tab.status !== "complete" ||
        !tab.url ||
        !parseGeminiUrl(tab.url).isGemini
      ) {
        return;
      }
      await this.ensureContentScriptReady(tabId).catch(() => {});
    } finally {
      this.injectingTabs.delete(tabId);
    }
  }

  async ensureContentScriptReady(tabId: number): Promise<void> {
    const ping = async (): Promise<boolean> => {
      try {
        const res = (await chrome.tabs.sendMessage(tabId, {
          type: "castor:ping",
        })) as { ok?: boolean } | undefined;
        return Boolean(res?.ok);
      } catch {
        return false;
      }
    };

    if (await ping()) {
      return;
    }

    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ["content-main.js"],
        world: "MAIN",
      });
    } catch {
      // Ignore if already injected or navigation in flight.
    }

    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ["content-isolated.js"],
        world: "ISOLATED",
      });
    } catch {
      // Ignore and poll below.
    }

    const deadline = this.now() + this.contentReadyTimeoutMs;
    while (this.now() <= deadline) {
      if (await ping()) {
        return;
      }
      await this.sleepFn(150);
    }

    throw new Error(`Content script did not respond in tab ${tabId}`);
  }

  private async createAndPrepareTab(
    url: string,
    expectedChatId?: string,
  ): Promise<ResolvedTab> {
    const created = await chrome.tabs.create({ url, active: false });
    if (created.id === undefined) {
      throw new Error(`Failed to create Gemini tab for ${url}`);
    }
    const tabId = created.id;
    this.managedTabIds.add(tabId);
    const parsedInitial = parseGeminiUrl(url);
    this.registerMapping(
      tabId,
      expectedChatId ?? parsedInitial.chatId ?? `pending:${tabId}`,
      parsedInitial.canonicalUrl,
      { active: false, pinned: Boolean(created.pinned) },
    );
    await this.ensureNoDiscard(tabId);
    await this.ensureTabInCastorPoolGroup(tabId, created.windowId, {
      collapse: true,
    });
    await this.waitForTabLoad(tabId);
    const landedUrl = await this.assertHealthyLandingUrl(tabId, url);
    await this.ensureContentScriptReady(tabId);

    const latestTab = await chrome.tabs.get(tabId);
    const currentUrl = latestTab.url ?? landedUrl;
    const parsed = parseGeminiUrl(currentUrl);
    const resolvedChatId =
      parsed.chatId ?? expectedChatId ?? `pending:${tabId}`;

    this.registerMapping(tabId, resolvedChatId, parsed.canonicalUrl, {
      active: Boolean(latestTab.active),
      pinned: Boolean(latestTab.pinned),
      title: latestTab.title,
    });

    return {
      tabId,
      chatId: resolvedChatId,
      url: parsed.canonicalUrl,
      ...(parsed.accountIndex !== undefined
        ? { accountIndex: parsed.accountIndex }
        : {}),
    };
  }

  private async verifyGeminiTab(tabId: number): Promise<ResolvedTab | null> {
    let tab: chrome.tabs.Tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      this.unregisterTab(tabId);
      return null;
    }
    const rawUrl = tab.url ?? tab.pendingUrl;
    if (!rawUrl) {
      return null;
    }
    const parsed = parseGeminiUrl(rawUrl);
    if (!parsed.isGemini) {
      this.unregisterTab(tabId);
      return null;
    }

    const chatId =
      parsed.chatId ??
      this.tabRecords.get(tabId)?.chatId ??
      `pending:${tabId}`;
    this.registerMapping(tabId, chatId, parsed.canonicalUrl, {
      active: Boolean(tab.active),
      pinned: Boolean(tab.pinned),
      title: tab.title,
    });

    return {
      tabId,
      chatId,
      url: parsed.canonicalUrl,
      ...(parsed.accountIndex !== undefined
        ? { accountIndex: parsed.accountIndex }
        : {}),
    };
  }

  private async waitForTabLoad(tabId: number): Promise<void> {
    try {
      const current = await chrome.tabs.get(tabId);
      if (current.status === "complete") {
        return;
      }
    } catch {
      throw new Error(`Tab ${tabId} closed while waiting to load`);
    }

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        chrome.tabs.onUpdated.removeListener(onUpdated);
        chrome.tabs.onRemoved.removeListener(onRemoved);
        resolve();
      }, TAB_LOAD_TIMEOUT_MS);

      const onUpdated = (
        updatedTabId: number,
        changeInfo: chrome.tabs.TabChangeInfo,
      ) => {
        if (updatedTabId === tabId && changeInfo.status === "complete") {
          clearTimeout(timer);
          chrome.tabs.onUpdated.removeListener(onUpdated);
          chrome.tabs.onRemoved.removeListener(onRemoved);
          resolve();
        }
      };

      const onRemoved = (removedTabId: number) => {
        if (removedTabId === tabId) {
          clearTimeout(timer);
          chrome.tabs.onUpdated.removeListener(onUpdated);
          chrome.tabs.onRemoved.removeListener(onRemoved);
          reject(new Error(`Tab ${tabId} was closed before finishing load`));
        }
      };

      chrome.tabs.onUpdated.addListener(onUpdated);
      chrome.tabs.onRemoved.addListener(onRemoved);
    });
  }

  private async runThrottledNavigation<T>(
    options: {
      priority: NavigationPriority;
      dedupeKey?: string;
      label?: string;
    },
    fn: () => Promise<T>,
  ): Promise<T> {
    await this.riskBreaker.init();
    if (this.riskBreaker.isOpen()) {
      const blocked = this.riskBreaker.evaluateBeforeNavigation(options.priority);
      throw new Error(blocked.errorMessage ?? "Navigation blocked by risk guard");
    }

    return this.navigationThrottle.enqueue(async () => {
      await this.riskBreaker.init();
      const gate = this.riskBreaker.evaluateBeforeNavigation(options.priority);
      if (!gate.allowed) {
        throw new Error(gate.errorMessage ?? "Navigation blocked by risk guard");
      }
      try {
        return await fn();
      } catch (err) {
        if (gate.isProbe) {
          this.riskBreaker.recordProbeFailed();
        }
        throw err;
      }
    }, options);
  }

  private async assertHealthyLandingUrl(
    tabId: number,
    fallbackUrl?: string,
  ): Promise<string> {
    const latestTab = await chrome.tabs.get(tabId).catch(() => null);
    const landedUrl = latestTab?.url ?? fallbackUrl ?? "";
    if (!landedUrl) {
      return landedUrl;
    }
    const risk = classifyRiskUrl(landedUrl, { wasGeminiChatTab: true });
    if (risk.isRisk && risk.reason) {
      const snapshot = this.riskBreaker.trip({
        reason: risk.reason,
        ...(risk.detail ? { detail: risk.detail } : {}),
        triggerUrl: landedUrl,
      });
      this.navigationThrottle.clearBackgroundQueue(
        formatRiskGuardError(snapshot),
      );
      this.unregisterTab(tabId);
      throw new Error(formatRiskGuardError(snapshot));
    }
    const parsed = parseGeminiUrl(landedUrl);
    if (parsed.isGemini && isGeminiChatRoute(parsed.route)) {
      this.riskBreaker.recordHealthyNavigation();
    }
    return landedUrl;
  }

  private handleTabUrlObservation(
    tabId: number,
    rawUrl: string,
    options?: {
      silent?: boolean;
      knownWindowId?: number;
      title?: string;
      reportExisting?: boolean;
      active?: boolean;
      pinned?: boolean;
      completed?: boolean;
    },
  ): void {
    const parsed = parseGeminiUrl(rawUrl);
    const wasKnownGeminiTab =
      this.tabRecords.has(tabId) ||
      this.tabIdToUrl.has(tabId) ||
      this.managedTabIds.has(tabId);
    if (!parsed.isGemini && !wasKnownGeminiTab) {
      return;
    }

    const risk = classifyRiskUrl(rawUrl, {
      wasGeminiChatTab: wasKnownGeminiTab,
    });
    if (risk.isRisk && risk.reason) {
      const snapshot = this.riskBreaker.trip({
        reason: risk.reason,
        ...(risk.detail ? { detail: risk.detail } : {}),
        triggerUrl: rawUrl,
      });
      this.navigationThrottle.clearBackgroundQueue(
        formatRiskGuardError(snapshot),
      );
    }

    if (!parsed.isGemini) {
      if (wasKnownGeminiTab) {
        this.unregisterTab(tabId);
        void this.ungroupFromCastorPoolIfNeeded(tabId);
      }
      return;
    }

    void this.ensureNoDiscard(tabId);

    if (!isGeminiChatRoute(parsed.route)) {
      const existing = this.tabRecords.get(tabId);
      const prevChatId = existing?.chatId;
      if (prevChatId) {
        if (!isPendingChatId(prevChatId)) {
          this.markChatDetachedFromTab(tabId, prevChatId);
        }
        if (this.chatIdToTabId.get(prevChatId) === tabId) {
          this.chatIdToTabId.delete(prevChatId);
        }
      }
      this.tabRecords.delete(tabId);
      this.tabIdToUrl.set(tabId, parsed.canonicalUrl);
      this.notifyOpenChatsIfChanged();
      this.schedulePersist();
      return;
    }

    if (options?.completed && !risk.isRisk) {
      this.riskBreaker.recordHealthyNavigation();
    }

    const existing = this.tabRecords.get(tabId);
    const oldChatId = existing?.chatId;
    const switchedFromRealChat =
      Boolean(oldChatId && !isPendingChatId(oldChatId)) &&
      (parsed.chatId ? oldChatId !== parsed.chatId : true);
    const nextChatId =
      parsed.chatId ??
      (oldChatId && isPendingChatId(oldChatId)
        ? oldChatId
        : `pending:${tabId}`);
    if (switchedFromRealChat) {
      if (oldChatId) {
        this.markChatDetachedFromTab(tabId, oldChatId);
      }
      if (existing) {
        existing.state = TurnState.IDLE;
      }
    }

    const cleanedTitle = cleanTabTitle(options?.title);
    const silent = options?.silent ?? false;

    const isActive = options?.active ?? existing?.active ?? false;
    const isPinned = options?.pinned ?? existing?.pinned ?? false;

    if (!isActive && !isPinned) {
      void this.ensureTabInCastorPoolGroup(tabId, options?.knownWindowId, {
        collapse: true,
      });
    }

    const mappingResult = this.registerMapping(
      tabId,
      nextChatId,
      parsed.canonicalUrl,
      {
        active: isActive,
        pinned: isPinned,
        title: cleanedTitle,
      },
    );

    if (parsed.chatId && oldChatId !== parsed.chatId) {
      if (!silent) {
        if (oldChatId && isPendingChatId(oldChatId)) {
          this.onChatIdAssigned({
            oldChatId,
            chatId: parsed.chatId,
            tabId,
            url: parsed.canonicalUrl,
            ...(cleanedTitle ? { title: cleanedTitle } : {}),
          });
        } else {
          this.onSessionObserved?.({
            chatId: parsed.chatId,
            tabId,
            url: parsed.canonicalUrl,
            ...(cleanedTitle ? { title: cleanedTitle } : {}),
            reason:
              oldChatId && !isPendingChatId(oldChatId)
                ? "switched"
                : "discovered",
          });
        }
      }
    } else if (!silent && options?.reportExisting && parsed.chatId) {
      this.onSessionObserved?.({
        chatId: parsed.chatId,
        tabId,
        url: parsed.canonicalUrl,
        ...(cleanedTitle ? { title: cleanedTitle } : {}),
        reason: "discovered",
      });
    }

    if (mappingResult.hasDuplicateChatId && parsed.chatId) {
      void this.deduplicateChatId(parsed.chatId, tabId);
    }
  }

  private touchRecord(tabId: number): void {
    const rec = this.tabRecords.get(tabId);
    if (rec) {
      rec.lastActiveAt = this.now();
      this.schedulePersist();
    }
  }

  private markChatDetachedFromTab(tabId: number, chatId: string): void {
    let detached = this.detachedChatsByTab.get(tabId);
    if (!detached) {
      detached = new Set<string>();
      this.detachedChatsByTab.set(tabId, detached);
    }
    detached.add(chatId);
  }

  private registerMapping(
    tabId: number,
    chatId: string,
    url: string,
    meta?: {
      active?: boolean;
      pinned?: boolean;
      title?: string;
    },
  ): { hasDuplicateChatId: boolean } {
    const parsed = parseGeminiUrl(url);
    const existing = this.tabRecords.get(tabId);
    const prevChatId = existing?.chatId;

    if (prevChatId && prevChatId !== chatId) {
      if (this.chatIdToTabId.get(prevChatId) === tabId) {
        this.chatIdToTabId.delete(prevChatId);
        // Re-link if another tab holds prevChatId.
        for (const rec of this.tabRecords.values()) {
          if (rec.tabId !== tabId && rec.chatId === prevChatId) {
            this.chatIdToTabId.set(prevChatId, rec.tabId);
            break;
          }
        }
      }
    }

    this.detachedChatsByTab.get(tabId)?.delete(chatId);

    const cleanedTitle = cleanTabTitle(meta?.title) ?? existing?.title;
    const record: TabRecord = {
      tabId,
      chatId,
      url,
      ...(parsed.accountIndex !== undefined
        ? { accountIndex: parsed.accountIndex }
        : existing?.accountIndex !== undefined
          ? { accountIndex: existing.accountIndex }
          : {}),
      state: existing?.state ?? TurnState.IDLE,
      lastActiveAt: existing?.lastActiveAt ?? this.now(),
      ephemeral: existing?.ephemeral ?? false,
      active: meta?.active ?? existing?.active ?? false,
      pinned: meta?.pinned ?? existing?.pinned ?? false,
      ...(cleanedTitle ? { title: cleanedTitle } : {}),
    };

    this.tabRecords.set(tabId, record);
    this.tabIdToUrl.set(tabId, url);

    let hasDuplicateChatId = false;
    const existingOwner = this.chatIdToTabId.get(chatId);
    if (
      existingOwner !== undefined &&
      existingOwner !== tabId &&
      this.tabRecords.has(existingOwner) &&
      !isPendingChatId(chatId)
    ) {
      hasDuplicateChatId = true;
    } else {
      this.chatIdToTabId.set(chatId, tabId);
    }

    this.notifyOpenChatsIfChanged();
    this.schedulePersist();

    return { hasDuplicateChatId };
  }

  private unregisterTab(
    tabId: number,
    options?: { skipPersist?: boolean },
  ): void {
    const record = this.tabRecords.get(tabId);
    const chatId = record?.chatId;
    this.tabRecords.delete(tabId);

    if (chatId) {
      if (this.chatIdToTabId.get(chatId) === tabId) {
        this.chatIdToTabId.delete(chatId);
        for (const rec of this.tabRecords.values()) {
          if (rec.chatId === chatId) {
            this.chatIdToTabId.set(chatId, rec.tabId);
            break;
          }
        }
      }
    }

    this.tabIdToUrl.delete(tabId);
    this.detachedChatsByTab.delete(tabId);
    this.managedTabIds.delete(tabId);

    this.notifyOpenChatsIfChanged();
    if (!options?.skipPersist) {
      this.schedulePersist();
    }
  }

  private notifyOpenChatsIfChanged(): void {
    const ids = this.getOpenChatIds();
    const key = ids.join(",");
    if (key !== this.lastNotifiedOpenChatIdsKey) {
      this.lastNotifiedOpenChatIdsKey = key;
      this.onOpenChatsChanged?.(ids);
    }
  }
}
