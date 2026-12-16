import type { SidebarChatItem } from "../shared/messages.js";
import { isPendingChatId } from "./tabPool.js";

export const SESSION_CHANGE_BASELINE_STORAGE_KEY =
  "castor_session_change_baseline_v1";

export const MANUAL_CLOSE_SUPPRESSION_MS = 5 * 60_000;
export const INTENTIONAL_CLOSE_SUPPRESSION_MS = 2 * 60_000;
export const AUTO_OPEN_COOLDOWN_MS = 60_000;
export const MAX_AUTO_OPEN_PER_CYCLE = 2;
export const MAX_AUTO_RELOAD_PER_CYCLE = 2;

export interface ChatBaselineEntry {
  lastSeenUpdatedAtMs?: number;
  isPinned?: boolean;
  pinnedIndex?: number;
  recentIndex?: number;
  title?: string;
}

export interface ManualCloseSuppression {
  dismissedAt: number;
  dismissedUpdatedAtMs?: number;
}

export interface IntentionalCloseSuppression {
  closedAt: number;
  closedUpdatedAtMs?: number;
}

export interface SessionChangeStorageAdapter {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export interface SessionChangeWatcherOptions {
  storage?: SessionChangeStorageAdapter;
  now?: () => number;
}

export interface ProcessSnapshotInput {
  source: "network" | "dom";
  chats: SidebarChatItem[];
  isChatOpen: (chatId: string) => boolean;
  isChatIdle: (chatId: string) => boolean;
  now?: number;
}

export interface SessionChangePlan {
  newlyObserved: SidebarChatItem[];
  toOpen: SidebarChatItem[];
  toReload: SidebarChatItem[];
}

interface PersistedSessionChangeState {
  hasBaseline: boolean;
  baselines: Record<string, ChatBaselineEntry>;
  manualCloses: Record<string, ManualCloseSuppression>;
  intentionalCloses: Record<string, IntentionalCloseSuppression>;
  autoOpenCooldowns: Record<string, number>;
}

interface PartitionedChatItem {
  item: SidebarChatItem;
  effectiveIsPinned?: boolean;
  pinnedIndex?: number;
  recentIndex?: number;
}

function createDefaultStorageAdapter(): SessionChangeStorageAdapter {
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

/**
 * Tracks Gemini sidebar chat baselines across network and DOM snapshots,
 * emitting open/reload plans while enforcing anti-thrash guardrails.
 */
export class SessionChangeWatcher {
  private readonly storage: SessionChangeStorageAdapter;
  private readonly nowFn: () => number;

  private hasBaseline = false;
  private initPromise: Promise<void> | undefined;
  private readonly baselines = new Map<string, ChatBaselineEntry>();
  private readonly manualCloses = new Map<string, ManualCloseSuppression>();
  private readonly intentionalCloses = new Map<
    string,
    IntentionalCloseSuppression
  >();
  private readonly autoOpenCooldowns = new Map<string, number>();

  constructor(options: SessionChangeWatcherOptions = {}) {
    this.storage = options.storage ?? createDefaultStorageAdapter();
    this.nowFn = options.now ?? (() => Date.now());
  }

  async init(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.restoreFromStorage().catch(() => {});
    }
    return this.initPromise;
  }

  recordManualClose(chatId: string, now = this.nowFn()): void {
    if (!chatId || isPendingChatId(chatId)) {
      return;
    }
    const baseline = this.baselines.get(chatId);
    this.manualCloses.set(chatId, {
      dismissedAt: now,
      ...(baseline?.lastSeenUpdatedAtMs !== undefined
        ? { dismissedUpdatedAtMs: baseline.lastSeenUpdatedAtMs }
        : {}),
    });
    this.persist(now);
  }

  recordIntentionalClose(chatId: string, now = this.nowFn()): void {
    if (!chatId || isPendingChatId(chatId)) {
      return;
    }
    const baseline = this.baselines.get(chatId);
    this.intentionalCloses.set(chatId, {
      closedAt: now,
      ...(baseline?.lastSeenUpdatedAtMs !== undefined
        ? { closedUpdatedAtMs: baseline.lastSeenUpdatedAtMs }
        : {}),
    });
    this.persist(now);
  }

  processSnapshot(input: ProcessSnapshotInput): SessionChangePlan {
    const now = input.now ?? this.nowFn();
    const deduped = this.dedupeChats(input.chats);
    if (deduped.length === 0) {
      return { newlyObserved: [], toOpen: [], toReload: [] };
    }

    const isPartialNetworkSingle =
      input.source === "network" && deduped.length === 1;
    const partitioned = this.partitionChats(deduped, isPartialNetworkSingle);

    if (!this.hasBaseline) {
      const newlyObserved: SidebarChatItem[] = [];
      for (const entry of partitioned) {
        if (!input.isChatOpen(entry.item.chatId)) {
          newlyObserved.push(entry.item);
        }
        this.updateBaselineEntry(entry, isPartialNetworkSingle);
      }
      if (!isPartialNetworkSingle) {
        this.hasBaseline = true;
      }
      this.persist(now);
      return { newlyObserved, toOpen: [], toReload: [] };
    }

    const newlyObserved: SidebarChatItem[] = [];
    const toReload: SidebarChatItem[] = [];
    const openCandidates: PartitionedChatItem[] = [];

    for (const entry of partitioned) {
      const { item, effectiveIsPinned, pinnedIndex, recentIndex } = entry;
      const baseline = this.baselines.get(item.chatId);
      const isOpen = input.isChatOpen(item.chatId);

      if (!baseline && !isOpen) {
        newlyObserved.push(item);
      }

      const changed = this.detectChange(
        item,
        baseline,
        effectiveIsPinned,
        pinnedIndex,
        recentIndex,
        isPartialNetworkSingle,
      );

      this.updateBaselineEntry(entry, isPartialNetworkSingle);

      if (!changed) {
        continue;
      }

      if (isOpen) {
        if (input.isChatIdle(item.chatId)) {
          toReload.push(item);
        }
        continue;
      }

      if (this.canAutoOpen(item, now)) {
        openCandidates.push(entry);
      }
    }

    const toOpen = this.selectTopOpenCandidates(openCandidates, now);
    const limitedReload = toReload.slice(0, MAX_AUTO_RELOAD_PER_CYCLE);
    this.persist(now);

    return {
      newlyObserved,
      toOpen,
      toReload: limitedReload,
    };
  }

  private dedupeChats(chats: SidebarChatItem[]): SidebarChatItem[] {
    const seen = new Set<string>();
    const result: SidebarChatItem[] = [];
    for (const item of chats) {
      if (!item.chatId || isPendingChatId(item.chatId)) {
        continue;
      }
      if (seen.has(item.chatId)) {
        continue;
      }
      seen.add(item.chatId);
      result.push(item);
    }
    return result;
  }

  private partitionChats(
    chats: SidebarChatItem[],
    skipRankAssignment = false,
  ): PartitionedChatItem[] {
    let nextPinnedIndex = 0;
    let nextRecentIndex = 0;

    return chats.map((item) => {
      const baseline = this.baselines.get(item.chatId);
      const effectiveIsPinned =
        item.isPinned !== undefined ? item.isPinned : baseline?.isPinned;

      if (skipRankAssignment) {
        return {
          item,
          effectiveIsPinned,
        };
      }

      if (effectiveIsPinned === true) {
        return {
          item,
          effectiveIsPinned,
          pinnedIndex: nextPinnedIndex++,
        };
      }

      return {
        item,
        effectiveIsPinned,
        recentIndex: nextRecentIndex++,
      };
    });
  }

  private detectChange(
    item: SidebarChatItem,
    baseline: ChatBaselineEntry | undefined,
    effectiveIsPinned: boolean | undefined,
    pinnedIndex: number | undefined,
    recentIndex: number | undefined,
    skipRankSignals = false,
  ): boolean {
    if (
      item.updatedAtMs !== undefined &&
      baseline?.lastSeenUpdatedAtMs !== undefined &&
      item.updatedAtMs > baseline.lastSeenUpdatedAtMs
    ) {
      return true;
    }

    if (item.isActive === true) {
      return true;
    }

    if (skipRankSignals) {
      return false;
    }

    if (baseline !== undefined) {
      if (
        effectiveIsPinned === true &&
        baseline.isPinned === true &&
        baseline.pinnedIndex !== undefined &&
        pinnedIndex !== undefined &&
        pinnedIndex < baseline.pinnedIndex
      ) {
        return true;
      }

      if (
        effectiveIsPinned !== true &&
        baseline.isPinned !== true &&
        baseline.recentIndex !== undefined &&
        recentIndex !== undefined &&
        recentIndex < baseline.recentIndex
      ) {
        return true;
      }

      return false;
    }

    if (
      (effectiveIsPinned === true &&
        pinnedIndex !== undefined &&
        pinnedIndex <= 2) ||
      (effectiveIsPinned !== true &&
        recentIndex !== undefined &&
        recentIndex <= 2)
    ) {
      return true;
    }

    return false;
  }

  private updateBaselineEntry(
    entry: PartitionedChatItem,
    preserveExistingRanks = false,
  ): void {
    const { item, effectiveIsPinned, pinnedIndex, recentIndex } = entry;
    const prev = this.baselines.get(item.chatId);

    let lastSeenUpdatedAtMs = prev?.lastSeenUpdatedAtMs;
    if (item.updatedAtMs !== undefined) {
      lastSeenUpdatedAtMs =
        lastSeenUpdatedAtMs !== undefined
          ? Math.max(lastSeenUpdatedAtMs, item.updatedAtMs)
          : item.updatedAtMs;
    }

    const title = item.title || prev?.title;
    const resolvedPinnedIndex = preserveExistingRanks
      ? prev?.pinnedIndex
      : pinnedIndex;
    const resolvedRecentIndex = preserveExistingRanks
      ? prev?.recentIndex
      : recentIndex;

    this.baselines.set(item.chatId, {
      ...(lastSeenUpdatedAtMs !== undefined ? { lastSeenUpdatedAtMs } : {}),
      ...(effectiveIsPinned !== undefined
        ? { isPinned: effectiveIsPinned }
        : {}),
      ...(resolvedPinnedIndex !== undefined
        ? { pinnedIndex: resolvedPinnedIndex }
        : {}),
      ...(resolvedRecentIndex !== undefined
        ? { recentIndex: resolvedRecentIndex }
        : {}),
      ...(title ? { title } : {}),
    });
  }

  private canAutoOpen(item: SidebarChatItem, now: number): boolean {
    const manual = this.manualCloses.get(item.chatId);
    if (manual) {
      if (now - manual.dismissedAt < MANUAL_CLOSE_SUPPRESSION_MS) {
        const lifted =
          item.isActive === true ||
          (item.updatedAtMs !== undefined &&
            (manual.dismissedUpdatedAtMs !== undefined
              ? item.updatedAtMs > manual.dismissedUpdatedAtMs
              : item.updatedAtMs > manual.dismissedAt));
        if (!lifted) {
          return false;
        }
      }
      this.manualCloses.delete(item.chatId);
    }

    const intentional = this.intentionalCloses.get(item.chatId);
    if (intentional) {
      if (now - intentional.closedAt < INTENTIONAL_CLOSE_SUPPRESSION_MS) {
        const lifted =
          item.isActive === true ||
          (item.updatedAtMs !== undefined &&
            (intentional.closedUpdatedAtMs !== undefined
              ? item.updatedAtMs > intentional.closedUpdatedAtMs
              : item.updatedAtMs > intentional.closedAt));
        if (!lifted) {
          return false;
        }
      }
      this.intentionalCloses.delete(item.chatId);
    }

    const lastAutoOpen = this.autoOpenCooldowns.get(item.chatId);
    if (lastAutoOpen !== undefined) {
      if (now - lastAutoOpen < AUTO_OPEN_COOLDOWN_MS) {
        return false;
      }
      this.autoOpenCooldowns.delete(item.chatId);
    }

    return true;
  }

  private selectTopOpenCandidates(
    candidates: PartitionedChatItem[],
    now: number,
  ): SidebarChatItem[] {
    if (candidates.length === 0) {
      return [];
    }

    const sorted = [...candidates].sort((a, b) => {
      const aActive = a.item.isActive ? 1 : 0;
      const bActive = b.item.isActive ? 1 : 0;
      if (aActive !== bActive) {
        return bActive - aActive;
      }

      const aUpdated = a.item.updatedAtMs ?? -1;
      const bUpdated = b.item.updatedAtMs ?? -1;
      if (aUpdated !== bUpdated) {
        return bUpdated - aUpdated;
      }

      const aRank =
        a.pinnedIndex ?? a.recentIndex ?? Number.MAX_SAFE_INTEGER;
      const bRank =
        b.pinnedIndex ?? b.recentIndex ?? Number.MAX_SAFE_INTEGER;
      if (aRank !== bRank) {
        return aRank - bRank;
      }

      return a.item.index - b.item.index;
    });

    const selected = sorted.slice(0, MAX_AUTO_OPEN_PER_CYCLE);
    for (const entry of selected) {
      this.autoOpenCooldowns.set(entry.item.chatId, now);
    }
    return selected.map((entry) => entry.item);
  }

  private pruneExpired(now: number): void {
    for (const [chatId, rec] of this.manualCloses.entries()) {
      if (now - rec.dismissedAt >= MANUAL_CLOSE_SUPPRESSION_MS) {
        this.manualCloses.delete(chatId);
      }
    }
    for (const [chatId, rec] of this.intentionalCloses.entries()) {
      if (now - rec.closedAt >= INTENTIONAL_CLOSE_SUPPRESSION_MS) {
        this.intentionalCloses.delete(chatId);
      }
    }
    for (const [chatId, openedAt] of this.autoOpenCooldowns.entries()) {
      if (now - openedAt >= AUTO_OPEN_COOLDOWN_MS) {
        this.autoOpenCooldowns.delete(chatId);
      }
    }
  }

  private persist(now: number): void {
    this.pruneExpired(now);
    const payload: PersistedSessionChangeState = {
      hasBaseline: this.hasBaseline,
      baselines: Object.fromEntries(this.baselines.entries()),
      manualCloses: Object.fromEntries(this.manualCloses.entries()),
      intentionalCloses: Object.fromEntries(this.intentionalCloses.entries()),
      autoOpenCooldowns: Object.fromEntries(this.autoOpenCooldowns.entries()),
    };
    void this.storage
      .set({ [SESSION_CHANGE_BASELINE_STORAGE_KEY]: payload })
      .catch(() => {});
  }

  private async restoreFromStorage(): Promise<void> {
    const raw = await this.storage.get(SESSION_CHANGE_BASELINE_STORAGE_KEY);
    const saved = raw?.[SESSION_CHANGE_BASELINE_STORAGE_KEY];
    if (!isObjectRecord(saved)) {
      return;
    }

    if (isObjectRecord(saved.baselines)) {
      for (const [chatId, value] of Object.entries(saved.baselines)) {
        if (!isObjectRecord(value) || isPendingChatId(chatId)) {
          continue;
        }
        const entry: ChatBaselineEntry = {};
        if (typeof value.lastSeenUpdatedAtMs === "number") {
          entry.lastSeenUpdatedAtMs = value.lastSeenUpdatedAtMs;
        }
        if (typeof value.isPinned === "boolean") {
          entry.isPinned = value.isPinned;
        }
        if (typeof value.pinnedIndex === "number") {
          entry.pinnedIndex = value.pinnedIndex;
        }
        if (typeof value.recentIndex === "number") {
          entry.recentIndex = value.recentIndex;
        }
        if (typeof value.title === "string") {
          entry.title = value.title;
        }
        if (!this.baselines.has(chatId)) {
          this.baselines.set(chatId, entry);
        }
      }
    }

    const now = this.nowFn();

    if (isObjectRecord(saved.manualCloses)) {
      for (const [chatId, value] of Object.entries(saved.manualCloses)) {
        if (!isObjectRecord(value) || typeof value.dismissedAt !== "number") {
          continue;
        }
        if (now - value.dismissedAt >= MANUAL_CLOSE_SUPPRESSION_MS) {
          continue;
        }
        if (!this.manualCloses.has(chatId)) {
          this.manualCloses.set(chatId, {
            dismissedAt: value.dismissedAt,
            ...(typeof value.dismissedUpdatedAtMs === "number"
              ? { dismissedUpdatedAtMs: value.dismissedUpdatedAtMs }
              : {}),
          });
        }
      }
    }

    if (isObjectRecord(saved.intentionalCloses)) {
      for (const [chatId, value] of Object.entries(saved.intentionalCloses)) {
        if (!isObjectRecord(value) || typeof value.closedAt !== "number") {
          continue;
        }
        if (now - value.closedAt >= INTENTIONAL_CLOSE_SUPPRESSION_MS) {
          continue;
        }
        if (!this.intentionalCloses.has(chatId)) {
          this.intentionalCloses.set(chatId, {
            closedAt: value.closedAt,
            ...(typeof value.closedUpdatedAtMs === "number"
              ? { closedUpdatedAtMs: value.closedUpdatedAtMs }
              : {}),
          });
        }
      }
    }

    if (isObjectRecord(saved.autoOpenCooldowns)) {
      for (const [chatId, value] of Object.entries(saved.autoOpenCooldowns)) {
        if (typeof value !== "number") {
          continue;
        }
        if (now - value >= AUTO_OPEN_COOLDOWN_MS) {
          continue;
        }
        if (!this.autoOpenCooldowns.has(chatId)) {
          this.autoOpenCooldowns.set(chatId, value);
        }
      }
    }

    if (saved.hasBaseline === true || this.baselines.size > 0) {
      this.hasBaseline = true;
    }
  }
}
