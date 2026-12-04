import {
  CASTOR_TAB_GROUP_TITLE,
  TurnState,
  buildGeminiAppUrl,
  isGeminiChatRoute,
  parseGeminiUrl,
  type ChatIdAssignedPayload,
  type ChatSummary,
  type SessionObservedPayload,
  type TurnState as TurnStateType,
} from "@castor/shared";

const TAB_LOAD_TIMEOUT_MS = 20000;
const CONTENT_READY_TIMEOUT_MS = 5000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPendingChatId(chatId: string | undefined): boolean {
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

export type ChatIdAssignedHandler = (payload: ChatIdAssignedPayload) => void;
export type SessionObservedHandler = (payload: SessionObservedPayload) => void;

export interface GeminiTabPoolOptions {
  onChatIdAssigned: ChatIdAssignedHandler;
  onSessionObserved?: SessionObservedHandler;
}

export interface ResolvedTab {
  tabId: number;
  chatId: string;
  url: string;
  accountIndex?: number;
}

export class GeminiTabPool {
  private readonly chatIdToTabId = new Map<string, number>();
  private readonly tabIdToChatId = new Map<number, string>();
  private readonly tabIdToUrl = new Map<number, string>();
  private readonly tabIdToState = new Map<number, TurnStateType>();
  private readonly managedTabIds = new Set<number>();
  private readonly injectingTabs = new Set<number>();
  private readonly windowGroupQueue = new Map<number, Promise<void>>();
  private readonly onChatIdAssigned: ChatIdAssignedHandler;
  private readonly onSessionObserved?: SessionObservedHandler;
  private initialized = false;

  constructor(options: ChatIdAssignedHandler | GeminiTabPoolOptions) {
    if (typeof options === "function") {
      this.onChatIdAssigned = options;
    } else {
      this.onChatIdAssigned = options.onChatIdAssigned;
      this.onSessionObserved = options.onSessionObserved;
    }
  }

  async init(): Promise<void> {
    if (this.initialized) {
      return;
    }
    this.initialized = true;

    chrome.tabs.onCreated.addListener((tab) => {
      const url = tab.pendingUrl ?? tab.url;
      if (tab.id === undefined || !url) {
        return;
      }
      this.handleTabUrlObservation(tab.id, url, {
        knownWindowId: tab.windowId,
        title: tab.title,
      });
    });

    chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
      const url = changeInfo.url ?? tab.url;
      if (!url) {
        return;
      }
      if (
        changeInfo.url !== undefined ||
        changeInfo.pinned === false ||
        changeInfo.status === "complete" ||
        !this.tabIdToUrl.has(tabId)
      ) {
        this.handleTabUrlObservation(tabId, url, {
          knownWindowId: tab.windowId,
          title: changeInfo.title ?? tab.title,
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
          });
        })
        .catch(() => {});
    });

    chrome.tabs.onRemoved.addListener((tabId) => {
      this.unregisterTab(tabId);
    });

    await this.syncExistingTabs();
  }

  async syncExistingTabs(): Promise<void> {
    const tabs = await chrome.tabs
      .query({ url: "https://gemini.google.com/*" })
      .catch(() => [] as chrome.tabs.Tab[]);

    for (const tab of tabs) {
      if (tab.id !== undefined && tab.url) {
        this.handleTabUrlObservation(tab.id, tab.url, {
          knownWindowId: tab.windowId,
          title: tab.title,
          reportExisting: true,
        });
        if (!tab.discarded && tab.status === "complete") {
          void this.ensureContentScriptIfLoaded(tab.id);
        }
      }
    }
  }

  setTabState(tabId: number, state: TurnStateType): void {
    this.tabIdToState.set(tabId, state);
  }

  getTabState(tabId: number): TurnStateType {
    return this.tabIdToState.get(tabId) ?? TurnState.IDLE;
  }

  isTabIdle(tabId: number): boolean {
    return this.getTabState(tabId) === TurnState.IDLE;
  }

  getActiveTabCount(): number {
    return this.tabIdToUrl.size;
  }

  getChatIdForTab(tabId: number): string | undefined {
    return this.tabIdToChatId.get(tabId);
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
      summaries.push({
        chatId,
        title: tab.title?.trim() || `Gemini Chat (${chatId})`,
        url: parsed.canonicalUrl,
        tabId: tab.id,
        isOpenTab: true,
      });
    }
    return summaries;
  }

  async resolveOrOpenTab(options: {
    chatId?: string;
    newChat?: boolean;
    accountIndex?: number;
    tabId?: number;
  }): Promise<ResolvedTab> {
    await this.init();

    // 1-Chat-1-Tab hard routing lock: newChat ALWAYS opens an isolated background tab.
    if (options.newChat) {
      const newChatUrl = buildGeminiAppUrl({
        accountIndex: options.accountIndex,
      });
      return this.createAndPrepareTab(newChatUrl);
    }

    if (options.tabId !== undefined) {
      const existing = await this.verifyGeminiTab(options.tabId);
      if (!existing) {
        throw new Error(`Tab ${options.tabId} is not an active Gemini tab`);
      }

      // Never reuse or navigate a tab bound to a different chatId or a non-IDLE tab.
      if (options.chatId && existing.chatId !== options.chatId) {
        if (!this.isTabIdle(existing.tabId)) {
          // Fall through to resolve/create dedicated tab for options.chatId.
        } else {
          // Even if IDLE, enforce 1-Chat-1-Tab isolation by resolving/opening target chatId's own tab.
        }
      } else {
        if (!this.isTabIdle(existing.tabId)) {
          throw new Error(
            `Tab ${existing.tabId} is currently busy (${this.getTabState(existing.tabId)})`,
          );
        }
        this.managedTabIds.add(existing.tabId);
        await this.ensureNoDiscard(existing.tabId);
        await this.ensureTabInCastorPoolGroup(existing.tabId);
        await this.ensureContentScriptReady(existing.tabId);
        return existing;
      }
    }

    if (options.chatId) {
      const mappedTabId = this.chatIdToTabId.get(options.chatId);
      if (mappedTabId !== undefined) {
        const verified = await this.verifyGeminiTab(mappedTabId);
        if (verified && verified.chatId === options.chatId) {
          if (!this.isTabIdle(verified.tabId)) {
            throw new Error(
              `Tab ${verified.tabId} for chatId "${options.chatId}" is currently busy (${this.getTabState(verified.tabId)})`,
            );
          }
          this.managedTabIds.add(verified.tabId);
          await this.ensureNoDiscard(verified.tabId);
          await this.ensureTabInCastorPoolGroup(verified.tabId);
          await this.ensureContentScriptReady(verified.tabId);
          return verified;
        }
      }

      // Scan open tabs in case a matching chatId was opened manually.
      await this.syncExistingTabs();
      const rescannedTabId = this.chatIdToTabId.get(options.chatId);
      if (rescannedTabId !== undefined) {
        const verified = await this.verifyGeminiTab(rescannedTabId);
        if (verified && verified.chatId === options.chatId) {
          if (!this.isTabIdle(verified.tabId)) {
            throw new Error(
              `Tab ${verified.tabId} for chatId "${options.chatId}" is currently busy (${this.getTabState(verified.tabId)})`,
            );
          }
          this.managedTabIds.add(verified.tabId);
          await this.ensureNoDiscard(verified.tabId);
          await this.ensureTabInCastorPoolGroup(verified.tabId);
          await this.ensureContentScriptReady(verified.tabId);
          return verified;
        }
      }

      const targetUrl = buildGeminiAppUrl({
        chatId: options.chatId,
        accountIndex: options.accountIndex,
      });
      return this.createAndPrepareTab(targetUrl, options.chatId);
    }

    // New chat flow (never hijack any existing chat tab)
    const newChatUrl = buildGeminiAppUrl({
      accountIndex: options.accountIndex,
    });
    return this.createAndPrepareTab(newChatUrl);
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
      await this.ensureNoDiscard(verified.tabId);
      await this.ensureContentScriptReady(verified.tabId);
      return verified;
    }

    if (options.chatId) {
      const mapped = this.chatIdToTabId.get(options.chatId);
      if (mapped !== undefined) {
        const verified = await this.verifyGeminiTab(mapped);
        if (verified) {
          await this.ensureNoDiscard(verified.tabId);
          await this.ensureContentScriptReady(verified.tabId);
          return verified;
        }
      }
      await this.syncExistingTabs();
      const rescanned = this.chatIdToTabId.get(options.chatId);
      if (rescanned !== undefined) {
        const verified = await this.verifyGeminiTab(rescanned);
        if (verified) {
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
        await this.ensureNoDiscard(verified.tabId);
        await this.ensureContentScriptReady(verified.tabId);
        return verified;
      }
    }

    throw new Error("No open Gemini tab found");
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
    if (!this.isTabIdle(tabId)) {
      throw new Error(`Refusing to navigate non-IDLE tab ${tabId}`);
    }
    await chrome.tabs.update(tabId, { url });
    await this.waitForTabLoad(tabId);
    await this.ensureContentScriptReady(tabId);
  }

  async openTemporaryTab(url: string): Promise<number> {
    const tab = await chrome.tabs.create({ url, active: false });
    if (tab.id === undefined) {
      throw new Error(`Failed to create tab for ${url}`);
    }
    this.managedTabIds.add(tab.id);
    await this.ensureNoDiscard(tab.id);
    await this.ensureTabInCastorPoolGroup(tab.id);
    await this.waitForTabLoad(tab.id);
    await this.ensureContentScriptReady(tab.id);
    return tab.id;
  }

  async closeTab(tabId: number): Promise<void> {
    this.unregisterTab(tabId);
    await chrome.tabs.remove(tabId).catch(() => {});
  }

  async ensureNoDiscard(tabId: number): Promise<void> {
    await chrome.tabs
      .update(tabId, { autoDiscardable: false })
      .catch(() => {});
  }

  async ensureTabInCastorPoolGroup(
    tabId: number,
    knownWindowId?: number,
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

      const prev = this.windowGroupQueue.get(windowId) ?? Promise.resolve();
      const next = prev
        .catch(() => {})
        .then(async () => {
          const latestTab = await chrome.tabs.get(tabId).catch(() => null);
          if (
            !latestTab ||
            latestTab.windowId === undefined ||
            latestTab.pinned
          ) {
            return;
          }

          if (latestTab.url && !parseGeminiUrl(latestTab.url).isGemini) {
            return;
          }

          if (chrome.windows?.get) {
            const win = await chrome.windows
              .get(latestTab.windowId)
              .catch(() => null);
            if (win && win.type && win.type !== "normal") {
              return;
            }
          }

          const groups = await chrome.tabGroups
            .query({
              windowId: latestTab.windowId,
              title: CASTOR_TAB_GROUP_TITLE,
            })
            .catch(() => [] as chrome.tabGroups.TabGroup[]);

          const activeTabs = await chrome.tabs
            .query({ windowId: latestTab.windowId, active: true })
            .catch(() => [] as chrome.tabs.Tab[]);
          const activeTab = activeTabs[0];
          const isThisTabActive =
            Boolean(latestTab.active) || activeTab?.id === tabId;

          const existingGroup = groups[0];
          if (existingGroup) {
            if (latestTab.groupId !== existingGroup.id) {
              const wasCollapsed = existingGroup.collapsed;
              await chrome.tabs.group({
                groupId: existingGroup.id,
                tabIds: [tabId],
              });
              const groupContainsActive =
                isThisTabActive || activeTab?.groupId === existingGroup.id;
              if (wasCollapsed && !groupContainsActive) {
                await chrome.tabGroups
                  .update(existingGroup.id, {
                    title: CASTOR_TAB_GROUP_TITLE,
                    collapsed: true,
                  })
                  .catch(() => {});
              }
            }
            return;
          }

          const createdGroupId = await chrome.tabs.group({
            createProperties: { windowId: latestTab.windowId },
            tabIds: [tabId],
          });
          if (createdGroupId !== undefined) {
            await chrome.tabGroups
              .update(createdGroupId, {
                title: CASTOR_TAB_GROUP_TITLE,
                ...(isThisTabActive ? {} : { collapsed: true }),
              })
              .catch(() => {});
          }
        });

      this.windowGroupQueue.set(windowId, next);
      await next;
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

    const deadline = Date.now() + CONTENT_READY_TIMEOUT_MS;
    while (Date.now() <= deadline) {
      if (await ping()) {
        return;
      }
      await sleep(150);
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
    await this.ensureNoDiscard(tabId);
    await this.ensureTabInCastorPoolGroup(tabId);
    await this.waitForTabLoad(tabId);
    await this.ensureContentScriptReady(tabId);

    const latestTab = await chrome.tabs.get(tabId);
    const currentUrl = latestTab.url ?? url;
    const parsed = parseGeminiUrl(currentUrl);
    const resolvedChatId =
      parsed.chatId ?? expectedChatId ?? `pending:${tabId}`;

    this.registerMapping(tabId, resolvedChatId, parsed.canonicalUrl);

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
    if (!tab.url) {
      return null;
    }
    const parsed = parseGeminiUrl(tab.url);
    if (!parsed.isGemini) {
      this.unregisterTab(tabId);
      return null;
    }

    const chatId =
      parsed.chatId ?? this.tabIdToChatId.get(tabId) ?? `pending:${tabId}`;
    this.registerMapping(tabId, chatId, parsed.canonicalUrl);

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

  private handleTabUrlObservation(
    tabId: number,
    rawUrl: string,
    options?: {
      silent?: boolean;
      knownWindowId?: number;
      title?: string;
      reportExisting?: boolean;
    },
  ): void {
    const parsed = parseGeminiUrl(rawUrl);
    if (!parsed.isGemini) {
      if (
        this.tabIdToChatId.has(tabId) ||
        this.tabIdToState.has(tabId) ||
        this.tabIdToUrl.has(tabId)
      ) {
        this.unregisterTab(tabId);
        void this.ungroupFromCastorPoolIfNeeded(tabId);
      }
      return;
    }

    void this.ensureNoDiscard(tabId);
    void this.ensureTabInCastorPoolGroup(tabId, options?.knownWindowId);

    if (!isGeminiChatRoute(parsed.route)) {
      const prevChatId = this.tabIdToChatId.get(tabId);
      if (prevChatId) {
        if (this.chatIdToTabId.get(prevChatId) === tabId) {
          this.chatIdToTabId.delete(prevChatId);
        }
        this.tabIdToChatId.delete(tabId);
      }
      this.tabIdToState.delete(tabId);
      this.tabIdToUrl.set(tabId, parsed.canonicalUrl);
      return;
    }

    const oldChatId = this.tabIdToChatId.get(tabId);
    const nextChatId = parsed.chatId ?? oldChatId ?? `pending:${tabId}`;
    const cleanedTitle = cleanTabTitle(options?.title);
    const silent = options?.silent ?? false;

    if (parsed.chatId && oldChatId !== parsed.chatId) {
      this.registerMapping(tabId, parsed.chatId, parsed.canonicalUrl);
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
    } else {
      this.registerMapping(tabId, nextChatId, parsed.canonicalUrl);
      if (!silent && options?.reportExisting && parsed.chatId) {
        this.onSessionObserved?.({
          chatId: parsed.chatId,
          tabId,
          url: parsed.canonicalUrl,
          ...(cleanedTitle ? { title: cleanedTitle } : {}),
          reason: "discovered",
        });
      }
    }
  }

  private registerMapping(tabId: number, chatId: string, url: string): void {
    const prevChatId = this.tabIdToChatId.get(tabId);
    if (prevChatId && prevChatId !== chatId) {
      if (this.chatIdToTabId.get(prevChatId) === tabId) {
        this.chatIdToTabId.delete(prevChatId);
      }
    }
    this.tabIdToChatId.set(tabId, chatId);
    this.chatIdToTabId.set(chatId, tabId);
    this.tabIdToUrl.set(tabId, url);
  }

  private unregisterTab(tabId: number): void {
    const chatId = this.tabIdToChatId.get(tabId);
    if (chatId) {
      if (this.chatIdToTabId.get(chatId) === tabId) {
        this.chatIdToTabId.delete(chatId);
      }
      this.tabIdToChatId.delete(tabId);
    }
    this.tabIdToUrl.delete(tabId);
    this.tabIdToState.delete(tabId);
    this.managedTabIds.delete(tabId);
  }
}
