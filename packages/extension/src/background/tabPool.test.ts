import {
  AUTO_RESPAWN_DELAY_MS,
  CASTOR_TAB_GROUP_TITLE,
  IDLE_TAB_TTL_MS,
  MAX_BACKGROUND_POOL_TABS,
  TurnState,
  type ChatIdAssignedPayload,
  type SessionObservedPayload,
} from "@castor/shared";
import {
  GeminiTabPool,
  MidTurnRespawnController,
  TAB_REGISTRY_STORAGE_KEY,
  type TabRecord,
  type TabRemovedInfo,
} from "./tabPool.js";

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

interface MockTab {
  id: number;
  windowId: number;
  url: string;
  pendingUrl?: string;
  title?: string;
  active: boolean;
  pinned: boolean;
  discarded: boolean;
  autoDiscardable: boolean;
  status: "loading" | "complete";
  groupId: number;
}

interface MockGroup {
  id: number;
  windowId: number;
  title: string;
  collapsed: boolean;
}

function createEventHook<T extends (...args: never[]) => void>() {
  const listeners = new Set<T>();
  return {
    addListener(fn: T) {
      listeners.add(fn);
    },
    removeListener(fn: T) {
      listeners.delete(fn);
    },
    emit(...args: Parameters<T>) {
      for (const fn of Array.from(listeners)) {
        fn(...args);
      }
    },
  };
}

function installMockChrome() {
  const tabs = new Map<number, MockTab>();
  const groups = new Map<number, MockGroup>();
  const sessionStore: Record<string, unknown> = {};
  const focusedWindows: number[] = [];
  const sentMessages: Array<{ tabId: number; type?: string }> = [];
  const executedMainUnloadScripts: number[] = [];
  let nextTabId = 100;
  let nextGroupId = 1;

  const onCreated = createEventHook<(tab: chrome.tabs.Tab) => void>();
  const onUpdated =
    createEventHook<
      (
        tabId: number,
        changeInfo: chrome.tabs.TabChangeInfo,
        tab: chrome.tabs.Tab,
      ) => void
    >();
  const onAttached =
    createEventHook<
      (tabId: number, attachInfo: chrome.tabs.TabAttachInfo) => void
    >();
  const onActivated =
    createEventHook<(activeInfo: chrome.tabs.TabActiveInfo) => void>();
  const onRemoved =
    createEventHook<
      (tabId: number, removeInfo: chrome.tabs.TabRemoveInfo) => void
    >();
  const onAlarm = createEventHook<(alarm: chrome.alarms.Alarm) => void>();

  const toChromeTab = (t: MockTab): chrome.tabs.Tab =>
    ({
      id: t.id,
      index: 0,
      windowId: t.windowId,
      url: t.url,
      ...(t.pendingUrl ? { pendingUrl: t.pendingUrl } : {}),
      ...(t.title ? { title: t.title } : {}),
      active: t.active,
      pinned: t.pinned,
      discarded: t.discarded,
      autoDiscardable: t.autoDiscardable,
      status: t.status,
      groupId: t.groupId,
      highlighted: t.active,
      incognito: false,
      selected: t.active,
      frozen: false,
    }) as chrome.tabs.Tab;

  const mockChrome = {
    tabs: {
      onCreated,
      onUpdated,
      onAttached,
      onActivated,
      onRemoved,
      async get(tabId: number) {
        const tab = tabs.get(tabId);
        if (!tab) {
          throw new Error(`No tab with id: ${tabId}`);
        }
        return toChromeTab(tab);
      },
      async query(queryInfo: chrome.tabs.QueryInfo) {
        let out = Array.from(tabs.values());
        if (queryInfo.windowId !== undefined) {
          out = out.filter((t) => t.windowId === queryInfo.windowId);
        }
        if (queryInfo.active !== undefined) {
          out = out.filter((t) => t.active === queryInfo.active);
        }
        if (queryInfo.groupId !== undefined) {
          out = out.filter((t) => t.groupId === queryInfo.groupId);
        }
        if (queryInfo.url) {
          const pattern = String(queryInfo.url);
          if (pattern.startsWith("https://gemini.google.com/")) {
            out = out.filter((t) =>
              (t.url || t.pendingUrl || "").startsWith(
                "https://gemini.google.com/",
              ),
            );
          }
        }
        return out.map(toChromeTab);
      },
      async create(props: chrome.tabs.CreateProperties) {
        const id = nextTabId++;
        const windowId = props.windowId ?? 1;
        const active = Boolean(props.active);
        if (active) {
          for (const existing of tabs.values()) {
            if (existing.windowId === windowId) {
              existing.active = false;
            }
          }
        }
        const tab: MockTab = {
          id,
          windowId,
          url: props.url ?? "https://gemini.google.com/app",
          active,
          pinned: Boolean(props.pinned),
          discarded: false,
          autoDiscardable: true,
          status: "complete",
          groupId: -1,
        };
        tabs.set(id, tab);
        const chromeTab = toChromeTab(tab);
        onCreated.emit(chromeTab);
        return chromeTab;
      },
      async update(tabId: number, props: chrome.tabs.UpdateProperties) {
        const tab = tabs.get(tabId);
        if (!tab) {
          throw new Error(`No tab with id: ${tabId}`);
        }
        const changeInfo: chrome.tabs.TabChangeInfo = {};
        if (props.url !== undefined && props.url !== tab.url) {
          tab.url = props.url;
          changeInfo.url = props.url;
        }
        if (props.pinned !== undefined) {
          tab.pinned = props.pinned;
          changeInfo.pinned = props.pinned;
        }
        if (props.autoDiscardable !== undefined) {
          tab.autoDiscardable = props.autoDiscardable;
        }
        if (props.active === true) {
          for (const existing of tabs.values()) {
            if (existing.windowId === tab.windowId) {
              existing.active = existing.id === tabId;
            }
          }
          tab.active = true;
        } else if (props.active === false) {
          tab.active = false;
        }
        if (Object.keys(changeInfo).length > 0) {
          onUpdated.emit(tabId, changeInfo, toChromeTab(tab));
        }
        return toChromeTab(tab);
      },
      async reload(tabId: number) {
        const tab = tabs.get(tabId);
        if (!tab) {
          throw new Error(`No tab with id: ${tabId}`);
        }
        tab.status = "complete";
      },
      async remove(tabId: number) {
        const tab = tabs.get(tabId);
        if (!tab) {
          return;
        }
        tabs.delete(tabId);
        onRemoved.emit(tabId, {
          windowId: tab.windowId,
          isWindowClosing: false,
        });
      },
      async group(opts: {
        groupId?: number;
        createProperties?: { windowId?: number };
        tabIds: number | number[];
      }) {
        const tabIdList = Array.isArray(opts.tabIds)
          ? opts.tabIds
          : [opts.tabIds];
        let groupId = opts.groupId;
        if (groupId === undefined) {
          const firstTab = tabs.get(tabIdList[0]!);
          const windowId =
            opts.createProperties?.windowId ?? firstTab?.windowId ?? 1;
          groupId = nextGroupId++;
          groups.set(groupId, {
            id: groupId,
            windowId,
            title: "",
            collapsed: false,
          });
        }
        const touchedOldGroups = new Set<number>();
        for (const tid of tabIdList) {
          const tab = tabs.get(tid);
          if (tab) {
            if (tab.groupId >= 0 && tab.groupId !== groupId) {
              touchedOldGroups.add(tab.groupId);
            }
            tab.groupId = groupId;
          }
        }
        // Mirror Chromium behavior: delete tab groups once all tabs have left them.
        for (const oldGid of touchedOldGroups) {
          const stillHasTabs = Array.from(tabs.values()).some(
            (t) => t.groupId === oldGid,
          );
          if (!stillHasTabs) {
            groups.delete(oldGid);
          }
        }
        return groupId;
      },
      async ungroup(tabIds: number | number[]) {
        const tabIdList = Array.isArray(tabIds) ? tabIds : [tabIds];
        for (const tid of tabIdList) {
          const tab = tabs.get(tid);
          if (tab) {
            tab.groupId = -1;
          }
        }
      },
      async sendMessage(tabId: number, msg: { type?: string }) {
        sentMessages.push({ tabId, type: msg?.type });
        if (msg?.type === "castor:ping") {
          return { ok: true };
        }
        return { ok: true };
      },
    },
    tabGroups: {
      async query(queryInfo: { windowId?: number; title?: string }) {
        return Array.from(groups.values()).filter((g) => {
          if (
            queryInfo.windowId !== undefined &&
            g.windowId !== queryInfo.windowId
          ) {
            return false;
          }
          if (queryInfo.title !== undefined && g.title !== queryInfo.title) {
            return false;
          }
          return true;
        });
      },
      async get(groupId: number) {
        const group = groups.get(groupId);
        if (!group) {
          throw new Error(`No group ${groupId}`);
        }
        return { ...group };
      },
      async update(
        groupId: number,
        props: { title?: string; collapsed?: boolean },
      ) {
        const group = groups.get(groupId);
        if (!group) {
          throw new Error(`No group ${groupId}`);
        }
        if (props.title !== undefined) {
          group.title = props.title;
        }
        if (props.collapsed !== undefined) {
          group.collapsed = props.collapsed;
        }
        return { ...group };
      },
    },
    windows: {
      async get(windowId: number) {
        return { id: windowId, type: "normal" };
      },
      async update(windowId: number, props: { focused?: boolean }) {
        if (props.focused) {
          focusedWindows.push(windowId);
        }
        return { id: windowId, type: "normal" };
      },
    },
    storage: {
      session: {
        async get(keys?: string | string[]) {
          if (typeof keys === "string") {
            return { [keys]: sessionStore[keys] };
          }
          return { ...sessionStore };
        },
        async set(items: Record<string, unknown>) {
          Object.assign(sessionStore, items);
        },
      },
    },
    alarms: {
      onAlarm,
      async create() {},
    },
    scripting: {
      async executeScript(injection?: {
        target?: { tabId?: number };
        world?: string;
        args?: unknown[];
      }) {
        if (
          injection?.world === "MAIN" &&
          injection?.target?.tabId !== undefined &&
          Array.isArray(injection.args) &&
          injection.args[0] === "castor:allow-unload"
        ) {
          executedMainUnloadScripts.push(injection.target.tabId);
        }
        return [];
      },
    },
  };

  (globalThis as unknown as { chrome: typeof mockChrome }).chrome = mockChrome;

  return {
    tabs,
    groups,
    sessionStore,
    focusedWindows,
    sentMessages,
    executedMainUnloadScripts,
    seedTab(partial: Partial<MockTab> & { id: number; url: string }): MockTab {
      const tab: MockTab = {
        windowId: 1,
        active: false,
        pinned: false,
        discarded: false,
        autoDiscardable: true,
        status: "complete",
        groupId: -1,
        ...partial,
      };
      tabs.set(tab.id, tab);
      return tab;
    },
    emitUpdated(
      tabId: number,
      url: string,
      opts?: { active?: boolean; title?: string },
    ) {
      const tab = tabs.get(tabId);
      if (!tab) {
        throw new Error(`Missing tab ${tabId}`);
      }
      tab.url = url;
      if (opts?.active !== undefined) {
        if (opts.active) {
          for (const t of tabs.values()) {
            if (t.windowId === tab.windowId) {
              t.active = false;
            }
          }
        }
        tab.active = opts.active;
      }
      if (opts?.title !== undefined) {
        tab.title = opts.title;
      }
      onUpdated.emit(tabId, { url }, toChromeTab(tab));
    },
    emitActivated(tabId: number, windowId = 1) {
      for (const t of tabs.values()) {
        if (t.windowId === windowId) {
          t.active = t.id === tabId;
        }
      }
      onActivated.emit({ tabId, windowId });
    },
  };
}

function flushMicrotasks(ticks = 5): Promise<void> {
  let p = Promise.resolve();
  for (let i = 0; i < ticks; i++) {
    p = p.then(() => new Promise<void>((r) => setTimeout(r, 0)));
  }
  return p;
}

async function testFullTakeoverAndSessionPersistence(): Promise<void> {
  const env = installMockChrome();
  let clock = 10_000;

  // Seed 2 live human tabs and 1 dead orphan entry in chrome.storage.session
  env.seedTab({
    id: 1,
    url: "https://gemini.google.com/u/1/app/chat-human-1",
    active: true,
    title: "Human Chat 1 - Google Gemini",
  });
  env.seedTab({
    id: 2,
    url: "https://gemini.google.com/devmode/chat-dev-2",
    active: false,
    title: "Dev Chat 2 - Google Gemini",
  });

  const persistedSeed: TabRecord[] = [
    {
      tabId: 1,
      chatId: "chat-human-1",
      url: "https://gemini.google.com/u/1/app/chat-human-1",
      accountIndex: 1,
      state: TurnState.IDLE,
      lastActiveAt: 5_000,
      ephemeral: false,
      active: true,
    },
    {
      tabId: 2,
      chatId: "chat-dev-2",
      url: "https://gemini.google.com/devmode/chat-dev-2",
      state: TurnState.STREAMING,
      lastActiveAt: 7_500,
      ephemeral: true,
      active: false,
    },
    {
      tabId: 999,
      chatId: "dead-orphan-chat",
      url: "https://gemini.google.com/app/dead-orphan-chat",
      state: TurnState.STREAMING,
      lastActiveAt: 4_000,
      ephemeral: true,
    },
  ];
  env.sessionStore[TAB_REGISTRY_STORAGE_KEY] = persistedSeed;

  const observed: SessionObservedPayload[] = [];
  const openSyncLog: string[][] = [];

  const pool = new GeminiTabPool({
    onChatIdAssigned: () => {},
    onSessionObserved: (p) => observed.push(p),
    onOpenChatsChanged: (ids) => openSyncLog.push(ids),
    now: () => clock,
    sleep: async () => {},
  });

  await pool.init();

  // Orphan tab 999 must be pruned
  assertEqual(pool.getTabRecord(999), undefined, "orphan tab should be pruned");
  assertEqual(
    pool.getTabIdForChat("dead-orphan-chat"),
    undefined,
    "orphan chatId should be pruned",
  );

  // Live tabs 1 and 2 must be restored with persisted metadata
  const rec1 = pool.getTabRecord(1);
  const rec2 = pool.getTabRecord(2);
  assertTrue(rec1 !== undefined, "tab 1 should be tracked");
  assertEqual(rec1!.accountIndex, 1, "tab 1 accountIndex restored");
  assertEqual(rec1!.lastActiveAt, 5_000, "tab 1 lastActiveAt restored");
  assertEqual(rec1!.active, true, "tab 1 active restored");

  assertTrue(rec2 !== undefined, "tab 2 should be tracked");
  assertEqual(rec2!.state, TurnState.STREAMING, "tab 2 state restored");
  assertEqual(rec2!.ephemeral, true, "tab 2 ephemeral restored");
  assertEqual(rec2!.lastActiveAt, 7_500, "tab 2 lastActiveAt restored");

  // Persisted storage should now only contain live tabs 1 and 2
  const stored = env.sessionStore[TAB_REGISTRY_STORAGE_KEY] as TabRecord[];
  assertEqual(stored.length, 2, "persisted registry pruned to 2 live tabs");

  // Activating tab 2 updates active flag and lastActiveAt
  clock = 15_000;
  env.emitActivated(2, 1);
  await flushMicrotasks();
  assertEqual(pool.getTabRecord(2)?.active, true, "tab 2 became active");
  assertEqual(
    pool.getTabRecord(2)?.lastActiveAt,
    15_000,
    "tab 2 lastActiveAt updated on activation",
  );
  assertEqual(pool.getTabRecord(1)?.active, false, "tab 1 became inactive");
  assertTrue(observed.length >= 2, "sessionObserved emitted for live tabs");
  assertTrue(openSyncLog.length >= 1, "onOpenChatsChanged notified");
}

async function testBusyDemoteAndIdlePromote(): Promise<void> {
  const env = installMockChrome();
  let clock = 20_000;

  // Tab 1: foreground busy tab (chat-busy)
  env.seedTab({
    id: 1,
    url: "https://gemini.google.com/app/chat-busy",
    active: true,
  });
  // Tab 2: background IDLE older (LRU)
  env.seedTab({
    id: 2,
    url: "https://gemini.google.com/app/chat-lru",
    active: false,
  });
  // Tab 3: background IDLE newer (chat-existing)
  env.seedTab({
    id: 3,
    url: "https://gemini.google.com/app/chat-existing",
    active: false,
  });

  env.sessionStore[TAB_REGISTRY_STORAGE_KEY] = [
    {
      tabId: 1,
      chatId: "chat-busy",
      url: "https://gemini.google.com/app/chat-busy",
      state: TurnState.STREAMING,
      lastActiveAt: 19_000,
      ephemeral: false,
      active: true,
    },
    {
      tabId: 2,
      chatId: "chat-lru",
      url: "https://gemini.google.com/app/chat-lru",
      state: TurnState.IDLE,
      lastActiveAt: 10_000,
      ephemeral: false,
      active: false,
    },
    {
      tabId: 3,
      chatId: "chat-existing",
      url: "https://gemini.google.com/app/chat-existing",
      state: TurnState.IDLE,
      lastActiveAt: 15_000,
      ephemeral: false,
      active: false,
    },
  ] satisfies TabRecord[];

  const pool = new GeminiTabPool({
    onChatIdAssigned: () => {},
    now: () => clock,
    sleep: async () => {},
  });
  await pool.init();
  await flushMicrotasks();

  const appBase = env.tabs.get(1)!.url.replace("/chat-busy", "");
  const existingPoolGroup = Array.from(env.groups.values()).find(
    (g) => g.title === CASTOR_TAB_GROUP_TITLE,
  );
  assertTrue(existingPoolGroup !== undefined, "Castor Pool group exists");
  const poolGroupId = existingPoolGroup!.id;
  // Place foreground tab 1 in the Castor Pool group too so we verify group membership is preserved
  env.tabs.get(1)!.groupId = poolGroupId;
  existingPoolGroup!.collapsed = true;

  // Case 1: busy_demote to existing open chat (chat-existing on tab 3) -> switches to tab 3, keeping group membership
  clock = 21_000;
  const res1 = await pool.handleNavigationHandoff(1, {
    reason: "busy_demote",
    targetChatId: "chat-existing",
    targetUrl: `${appBase}/chat-existing`,
    currentChatId: "chat-busy",
    currentUrl: `${appBase}/chat-busy`,
  });
  assertEqual(res1.ok, true, "busy_demote to existing succeeded");
  assertEqual(res1.action, "promoted", "promoted existing tab");
  assertEqual(res1.targetTabId, 3, "targetTabId is tab 3");
  assertEqual(env.tabs.get(3)?.active, true, "tab 3 is now active");
  assertEqual(
    env.tabs.get(3)?.groupId,
    poolGroupId,
    "tab 3 stays in its browser group on promotion (never kicked out)",
  );
  assertEqual(
    env.groups.get(poolGroupId)?.collapsed,
    false,
    "collapsed browser group expands when switching to a tab inside it",
  );
  assertEqual(
    env.groups.get(poolGroupId)?.collapsed,
    false,
    "collapsed browser group expands when promoting a tab inside it",
  );
  assertEqual(env.tabs.get(1)?.active, false, "busy tab 1 demoted");
  assertEqual(
    env.tabs.get(1)?.groupId,
    poolGroupId,
    "busy tab 1 remains in browser group",
  );
  assertEqual(
    pool.getTabState(1),
    TurnState.STREAMING,
    "busy tab 1 stays STREAMING",
  );

  // Direct browser tab activation must NOT kick tab 2 out of its browser group
  env.emitActivated(2, 1);
  await flushMicrotasks();
  assertEqual(
    env.tabs.get(2)?.groupId,
    poolGroupId,
    "tab 2 stays in browser group when activated directly",
  );

  // Cross-window promotion focuses the target window
  env.seedTab({
    id: 4,
    windowId: 2,
    url: `${appBase}/chat-win2`,
    active: false,
  });
  await pool.syncExistingTabs();
  const resWin = await pool.handleNavigationHandoff(2, {
    reason: "sidebar_switch",
    targetChatId: "chat-win2",
    targetUrl: `${appBase}/chat-win2`,
    currentChatId: "chat-lru",
    currentUrl: `${appBase}/chat-lru`,
  });
  assertEqual(resWin.ok, true, "cross-window sidebar_switch succeeded");
  assertEqual(resWin.action, "promoted", "cross-window promoted tab 4");
  assertEqual(resWin.targetTabId, 4, "targetTabId is tab 4");
  assertTrue(
    env.focusedWindows.includes(2),
    "cross-window promotion focused target window 2",
  );

  // Case 2: sidebar_switch from tab 3 back to tab 2 (chat-lru) -> switches to existing tab 2
  clock = 22_000;
  const res2 = await pool.handleNavigationHandoff(3, {
    reason: "sidebar_switch",
    targetChatId: "chat-lru",
    targetUrl: `${appBase}/chat-lru`,
    currentChatId: "chat-existing",
    currentUrl: `${appBase}/chat-existing`,
  });
  assertEqual(res2.ok, true, "sidebar_switch to existing succeeded");
  assertEqual(res2.action, "promoted", "sidebar_switch promoted tab 2");
  assertEqual(res2.targetTabId, 2, "promoted target is tab 2");
  assertEqual(env.tabs.get(2)?.active, true, "tab 2 is active");
  assertEqual(
    env.tabs.get(2)?.groupId,
    poolGroupId,
    "tab 2 remains in browser group",
  );

  // Case 3: sidebar_switch to a chat NOT open in any tab -> opens NEW foreground tab in same group (does NOT overwrite tab 3)
  clock = 24_000;
  const res3 = await pool.handleNavigationHandoff(2, {
    reason: "sidebar_switch",
    targetChatId: "chat-unopened",
    targetUrl: `${appBase}/chat-unopened`,
    currentChatId: "chat-lru",
    currentUrl: `${appBase}/chat-lru`,
  });
  assertEqual(res3.ok, true, "sidebar_switch to unopened chat succeeded");
  assertEqual(
    res3.action,
    "opened_new",
    "unopened chat opens a new tab instead of overwriting an existing tab",
  );
  assertTrue(
    res3.targetTabId !== undefined && res3.targetTabId >= 100,
    "created new foreground tab",
  );
  assertEqual(env.tabs.get(res3.targetTabId!)?.active, true, "new tab is active");
  assertEqual(
    env.tabs.get(res3.targetTabId!)?.groupId,
    poolGroupId,
    "new tab joins the same browser group as source tab",
  );
  assertEqual(
    env.tabs.get(3)?.url,
    `${appBase}/chat-existing`,
    "existing idle tab 3 was NOT overwritten",
  );

  // Case 4: busy_demote -> New Chat -> opens a new foreground tab in the same group
  pool.setTabState(3, TurnState.STREAMING);
  clock = 25_000;
  const res4 = await pool.handleNavigationHandoff(3, {
    reason: "busy_demote",
    isNewChat: true,
    currentChatId: "chat-existing",
    currentUrl: `${appBase}/chat-existing`,
  });
  assertEqual(res4.ok, true, "busy_demote newChat succeeded");
  assertEqual(res4.action, "opened_new", "action is opened_new");
  assertTrue(
    res4.targetTabId !== undefined && res4.targetTabId >= 100,
    "created new foreground tab for New Chat",
  );
  assertEqual(
    env.tabs.get(res4.targetTabId!)?.url,
    appBase,
    "new tab opened at Gemini New Chat URL",
  );
  assertEqual(
    env.tabs.get(res4.targetTabId!)?.groupId,
    poolGroupId,
    "new chat tab stays in the same browser group",
  );
}

async function testSurvivorElectionDedup(): Promise<void> {
  const env = installMockChrome();
  let clock = 30_000;

  // Tab 1: background STREAMING for chat-dup
  env.seedTab({
    id: 1,
    url: "https://gemini.google.com/app/chat-dup",
    active: false,
  });
  // Tab 2: foreground IDLE tab that navigates to chat-dup
  env.seedTab({
    id: 2,
    url: "https://gemini.google.com/app",
    active: true,
  });

  const pool = new GeminiTabPool({
    onChatIdAssigned: () => {},
    now: () => clock,
    sleep: async () => {},
  });
  await pool.init();
  pool.setTabState(1, TurnState.STREAMING);

  // Simulate user navigating foreground tab 2 to chat-dup
  clock = 31_000;
  env.emitUpdated(2, "https://gemini.google.com/app/chat-dup", { active: true });
  await flushMicrotasks();

  // Active stream tab 1 must survive, be focused (active: true), stay in its group, and duplicate IDLE tab 2 must be closed!
  assertEqual(env.tabs.has(2), false, "duplicate IDLE tab 2 closed");
  assertEqual(env.tabs.has(1), true, "active stream tab 1 survived");
  assertEqual(env.tabs.get(1)?.active, true, "active stream tab 1 focused");
  assertTrue(
    (env.tabs.get(1)?.groupId ?? -1) > 0,
    "active stream tab 1 stays in its browser group",
  );
  assertEqual(
    pool.getTabIdForChat("chat-dup"),
    1,
    "chatIdToTabId points to survivor tab 1",
  );

  // Now test both IDLE: foreground IDLE wins over background IDLE
  env.seedTab({
    id: 10,
    url: "https://gemini.google.com/app/chat-idle-dup",
    active: false,
  });
  env.seedTab({
    id: 11,
    url: "https://gemini.google.com/app",
    active: true,
  });
  await pool.syncExistingTabs();
  clock = 32_000;
  env.emitUpdated(11, "https://gemini.google.com/app/chat-idle-dup", {
    active: true,
  });
  await flushMicrotasks();

  assertEqual(env.tabs.has(10), false, "background IDLE duplicate 10 closed");
  assertEqual(env.tabs.has(11), true, "foreground IDLE tab 11 survived");
  assertEqual(
    pool.getTabIdForChat("chat-idle-dup"),
    11,
    "chatIdToTabId points to foreground tab 11",
  );
}

async function testPoolLruCapAndElasticOverload(): Promise<void> {
  const env = installMockChrome();
  let clock = 40_000;

  // Create 1 foreground tab + 6 background IDLE tabs (exceeds MAX_BACKGROUND_POOL_TABS=5)
  env.seedTab({
    id: 1,
    url: "https://gemini.google.com/app/fg",
    active: true,
  });
  for (let i = 2; i <= 7; i++) {
    env.seedTab({
      id: i,
      url: `https://gemini.google.com/app/bg-${i}`,
      active: false,
    });
  }

  const persisted: TabRecord[] = [
    {
      tabId: 1,
      chatId: "fg",
      url: "https://gemini.google.com/app/fg",
      state: TurnState.IDLE,
      lastActiveAt: 1000,
      ephemeral: false,
      active: true,
    },
    // Background tabs with increasing lastActiveAt: tab 2 is oldest (LRU)
    ...[2, 3, 4, 5, 6, 7].map((id) => ({
      tabId: id,
      chatId: `bg-${id}`,
      url: `https://gemini.google.com/app/bg-${id}`,
      state: TurnState.IDLE,
      lastActiveAt: id * 1000,
      ephemeral: false,
      active: false,
    })),
  ];
  env.sessionStore[TAB_REGISTRY_STORAGE_KEY] = persisted;

  const pool = new GeminiTabPool({
    onChatIdAssigned: () => {},
    now: () => clock,
    sleep: async () => {},
  });
  await pool.init();

  const evicted = await pool.enforcePoolCapacity(MAX_BACKGROUND_POOL_TABS);
  assertEqual(evicted.length, 1, "1 excess LRU background tab evicted");
  assertEqual(evicted[0], 2, "oldest tab 2 evicted first");
  assertEqual(env.tabs.has(2), false, "tab 2 removed from chrome.tabs");
  assertEqual(env.tabs.has(1), true, "foreground tab 1 never counted/evicted");

  // Elastic overload: mark all remaining 5 bg tabs (3..7) as STREAMING and add 2 more busy bg tabs (8, 9)
  for (let i = 3; i <= 7; i++) {
    pool.setTabState(i, TurnState.STREAMING);
  }
  env.seedTab({
    id: 8,
    url: "https://gemini.google.com/app/bg-8",
    active: false,
  });
  env.seedTab({
    id: 9,
    url: "https://gemini.google.com/app/bg-9",
    active: false,
  });
  await pool.syncExistingTabs();
  pool.setTabState(8, TurnState.STREAMING);
  pool.setTabState(9, TurnState.WAITING_APPROVAL);

  const overloadedEvicted = await pool.enforcePoolCapacity(
    MAX_BACKGROUND_POOL_TABS,
  );
  assertEqual(
    overloadedEvicted.length,
    0,
    "elastic overload: 0 busy tabs killed even when 7 background tabs exist",
  );

  // Transition tab 3 and tab 4 back to IDLE -> triggers automatic trim back down to 5
  clock = 50_000;
  pool.setTabState(3, TurnState.IDLE);
  await flushMicrotasks();
  // Now 1 IDLE (tab 3) and 6 busy (4..9): total 7 bg -> tab 3 evicted immediately!
  assertEqual(
    env.tabs.has(3),
    false,
    "tab 3 auto-evicted upon returning to IDLE while overloaded",
  );

  clock = 51_000;
  pool.setTabState(4, TurnState.IDLE);
  await flushMicrotasks();
  // Now total 6 bg (4 IDLE, 5..9 busy) -> tab 4 evicted immediately, leaving 5 busy tabs!
  assertEqual(
    env.tabs.has(4),
    false,
    "tab 4 auto-evicted upon returning to IDLE while overloaded",
  );
}

async function testIdleTtlGcExemptsActiveAndPinned(): Promise<void> {
  const env = installMockChrome();
  const baseTime = 100_000;
  const nowAfterTtl = baseTime + IDLE_TAB_TTL_MS + 10_000;

  env.seedTab({
    id: 1,
    url: "https://gemini.google.com/app/fg-old",
    active: true,
    pinned: false,
  });
  env.seedTab({
    id: 2,
    url: "https://gemini.google.com/app/pinned-old",
    active: false,
    pinned: true,
  });
  env.seedTab({
    id: 3,
    url: "https://gemini.google.com/app/bg-busy-old",
    active: false,
    pinned: false,
  });
  env.seedTab({
    id: 4,
    url: "https://gemini.google.com/app/bg-idle-fresh",
    active: false,
    pinned: false,
  });
  env.seedTab({
    id: 5,
    url: "https://gemini.google.com/app/bg-idle-expired",
    active: false,
    pinned: false,
  });

  env.sessionStore[TAB_REGISTRY_STORAGE_KEY] = [
    {
      tabId: 1,
      chatId: "fg-old",
      url: "https://gemini.google.com/app/fg-old",
      state: TurnState.IDLE,
      lastActiveAt: baseTime,
      ephemeral: false,
      active: true,
      pinned: false,
    },
    {
      tabId: 2,
      chatId: "pinned-old",
      url: "https://gemini.google.com/app/pinned-old",
      state: TurnState.IDLE,
      lastActiveAt: baseTime,
      ephemeral: false,
      active: false,
      pinned: true,
    },
    {
      tabId: 3,
      chatId: "bg-busy-old",
      url: "https://gemini.google.com/app/bg-busy-old",
      state: TurnState.STREAMING,
      lastActiveAt: baseTime,
      ephemeral: false,
      active: false,
      pinned: false,
    },
    {
      tabId: 4,
      chatId: "bg-idle-fresh",
      url: "https://gemini.google.com/app/bg-idle-fresh",
      state: TurnState.IDLE,
      lastActiveAt: nowAfterTtl - 60_000,
      ephemeral: false,
      active: false,
      pinned: false,
    },
    {
      tabId: 5,
      chatId: "bg-idle-expired",
      url: "https://gemini.google.com/app/bg-idle-expired",
      state: TurnState.IDLE,
      lastActiveAt: baseTime,
      ephemeral: false,
      active: false,
      pinned: false,
    },
  ] satisfies TabRecord[];

  const pool = new GeminiTabPool({
    onChatIdAssigned: () => {},
    now: () => nowAfterTtl,
    sleep: async () => {},
  });
  await pool.init();

  const closed = await pool.runIdleTtlGc(nowAfterTtl, IDLE_TAB_TTL_MS);
  assertEqual(closed.length, 1, "only expired background IDLE tab closed");
  assertEqual(closed[0], 5, "tab 5 closed by TTL GC");
  assertEqual(env.tabs.has(1), true, "active foreground tab exempt from TTL");
  assertEqual(env.tabs.has(2), true, "pinned tab exempt from TTL");
  assertEqual(env.tabs.has(3), true, "busy tab exempt from TTL");
  assertEqual(env.tabs.has(4), true, "fresh idle tab exempt from TTL");
}

async function testEphemeralRelease(): Promise<void> {
  const env = installMockChrome();

  env.seedTab({
    id: 1,
    url: "https://gemini.google.com/app/eph-active",
    active: true,
  });
  env.seedTab({
    id: 2,
    url: "https://gemini.google.com/app/eph-bg",
    active: false,
  });
  env.seedTab({
    id: 3,
    url: "https://gemini.google.com/app/normal-bg",
    active: false,
  });

  const removedEvents: TabRemovedInfo[] = [];
  const pool = new GeminiTabPool({
    onChatIdAssigned: () => {},
    onTabRemoved: (info) => removedEvents.push(info),
    sleep: async () => {},
  });
  await pool.init();

  pool.setTabEphemeral(1, true);
  pool.setTabEphemeral(2, true);

  const resActive = await pool.releaseEphemeralTab(1);
  assertEqual(
    resActive.closed,
    false,
    "active foreground ephemeral tab preserved",
  );
  assertEqual(env.tabs.has(1), true, "tab 1 still open");

  const resNormal = await pool.releaseTab({
    tabId: 3,
    onlyIfEphemeral: true,
  });
  assertEqual(resNormal.closed, false, "non-ephemeral tab preserved");
  assertEqual(env.tabs.has(3), true, "tab 3 still open");

  const resBg = await pool.releaseEphemeralTab(2);
  assertEqual(resBg.closed, true, "background ephemeral tab closed");
  assertEqual(env.tabs.has(2), false, "tab 2 removed");
  assertTrue(
    removedEvents.some((e) => e.tabId === 2 && e.intentional === true),
    "ephemeral release marks removal as intentional",
  );
  assertTrue(
    env.sentMessages.some(
      (m) => m.tabId === 2 && m.type === "castor:prepareSilentClose",
    ),
    "closeTabSilently disarms isolated beforeunload via castor:prepareSilentClose",
  );
  assertTrue(
    env.executedMainUnloadScripts.includes(2),
    "closeTabSilently disarms MAIN-world beforeunload via executeScript",
  );
}

async function testMidTurnAutoRespawn(): Promise<void> {
  const scheduled: Array<{ fn: () => void; ms: number }> = [];
  const respawns: string[] = [];
  const errors: Array<{ chatId: string; error: string }> = [];
  let reconciling = false;

  const controller = new MidTurnRespawnController({
    hasReconcilingTarget: () => reconciling,
    respawnChat: async ({ chatId }) => {
      respawns.push(chatId);
      if (chatId === "chat-fail") {
        throw new Error("boom");
      }
    },
    emitTurnError: ({ chatId, error }) => {
      errors.push({ chatId, error });
    },
    schedule: (fn, ms) => {
      scheduled.push({ fn, ms });
      return scheduled.length as unknown as ReturnType<typeof setTimeout>;
    },
    cancelSchedule: () => {},
  });

  // IDLE tab ignored
  assertEqual(
    controller.handleUnexpectedActiveTabRemoved({
      tabId: 1,
      chatId: "chat-idle",
      state: TurnState.IDLE,
    }),
    "ignored",
    "IDLE removal ignored",
  );

  // First unexpected close of STREAMING tab schedules auto-respawn
  const firstOutcome = controller.handleUnexpectedActiveTabRemoved({
    tabId: 10,
    chatId: "chat-1",
    url: "https://gemini.google.com/app/chat-1",
    state: TurnState.STREAMING,
  });
  assertEqual(firstOutcome, "scheduled", "first mid-turn close scheduled");
  assertEqual(scheduled.length, 1, "one timer scheduled");
  assertEqual(
    scheduled[0]!.ms,
    AUTO_RESPAWN_DELAY_MS,
    "uses AUTO_RESPAWN_DELAY_MS",
  );

  scheduled[0]!.fn();
  await flushMicrotasks();
  assertEqual(respawns.length, 1, "respawn executed once");
  assertEqual(respawns[0], "chat-1", "respawned chat-1");
  assertEqual(errors.length, 0, "no error emitted on successful respawn");

  // Second close in the SAME turn -> immediately emits ERROR (max 1 respawn per turn)
  const secondOutcome = controller.handleUnexpectedActiveTabRemoved({
    tabId: 11,
    chatId: "chat-1",
    url: "https://gemini.google.com/app/chat-1",
    state: TurnState.STREAMING,
  });
  assertEqual(secondOutcome, "errored", "second close in same turn errors");
  assertEqual(errors.length, 1, "ERROR emitted on second close");

  // Clearing on IDLE resets quota for next turn
  controller.clearChat("chat-1");
  const nextTurnOutcome = controller.handleUnexpectedActiveTabRemoved({
    tabId: 12,
    chatId: "chat-1",
    url: "https://gemini.google.com/app/chat-1",
    state: TurnState.DISPATCHING,
  });
  assertEqual(nextTurnOutcome, "scheduled", "quota reset after clearChat");

  // Failed respawn emits ERROR
  const failOutcome = controller.handleUnexpectedActiveTabRemoved({
    tabId: 20,
    chatId: "chat-fail",
    url: "https://gemini.google.com/app/chat-fail",
    state: TurnState.EXECUTING_TOOL,
  });
  assertEqual(failOutcome, "scheduled", "scheduled failing respawn");
  scheduled[scheduled.length - 1]!.fn();
  await flushMicrotasks();
  assertTrue(
    errors.some((e) => e.chatId === "chat-fail" && e.error.includes("boom")),
    "failed respawn emitted ERROR",
  );

  // Already reconciling target is ignored
  reconciling = true;
  assertEqual(
    controller.handleUnexpectedActiveTabRemoved({
      tabId: 30,
      chatId: "chat-rec",
      state: TurnState.STREAMING,
    }),
    "ignored",
    "ignored when already reconciling",
  );
}

async function testDuplicateSameNameTabGroupConsolidation(): Promise<void> {
  const env = installMockChrome();
  const baseHost = ["https://", "gemini.google.com/app"].join("");
  const otherHost = ["https://", "example.com"].join("");

  // Window 1: 3 duplicate "Castor Pool" groups (group 10 has 1 tab, group 11 has active tab, group 12 has 2 tabs)
  env.groups.set(10, {
    id: 10,
    windowId: 1,
    title: CASTOR_TAB_GROUP_TITLE,
    collapsed: true,
  });
  env.groups.set(11, {
    id: 11,
    windowId: 1,
    title: CASTOR_TAB_GROUP_TITLE,
    collapsed: true,
  });
  env.groups.set(12, {
    id: 12,
    windowId: 1,
    title: ` ${CASTOR_TAB_GROUP_TITLE} `,
    collapsed: true,
  });
  env.seedTab({ id: 1, windowId: 1, url: `${baseHost}/cp-1`, active: false, groupId: 10 });
  env.seedTab({ id: 2, windowId: 1, url: `${baseHost}/cp-2`, active: true, groupId: 11 });
  env.seedTab({ id: 3, windowId: 1, url: `${baseHost}/cp-3`, active: false, groupId: 12 });
  env.seedTab({ id: 4, windowId: 1, url: `${baseHost}/cp-4`, active: false, groupId: 12 });

  // Window 1: 2 duplicate user-named "Gemini" groups containing Gemini tabs -> should merge into 1
  env.groups.set(20, { id: 20, windowId: 1, title: "Gemini", collapsed: false });
  env.groups.set(21, { id: 21, windowId: 1, title: "Gemini", collapsed: false });
  env.seedTab({ id: 5, windowId: 1, url: `${baseHost}/u-1`, active: false, groupId: 20 });
  env.seedTab({ id: 6, windowId: 1, url: `${baseHost}/u-2`, active: false, groupId: 21 });

  // Window 1: 2 untitled groups -> must NOT merge
  env.groups.set(30, { id: 30, windowId: 1, title: "", collapsed: false });
  env.groups.set(31, { id: 31, windowId: 1, title: "", collapsed: false });
  env.seedTab({ id: 7, windowId: 1, url: `${baseHost}/un-1`, active: false, groupId: 30 });
  env.seedTab({ id: 8, windowId: 1, url: `${baseHost}/un-2`, active: false, groupId: 31 });

  // Window 1: 2 non-Gemini "Work" groups -> must NOT merge
  env.groups.set(40, { id: 40, windowId: 1, title: "Work", collapsed: false });
  env.groups.set(41, { id: 41, windowId: 1, title: "Work", collapsed: false });
  env.seedTab({ id: 9, windowId: 1, url: `${otherHost}/a`, active: false, groupId: 40 });
  env.seedTab({ id: 10, windowId: 1, url: `${otherHost}/b`, active: false, groupId: 41 });

  // Window 2: another "Castor Pool" group -> must stay separate in Window 2 (no cross-window yank)
  env.groups.set(50, {
    id: 50,
    windowId: 2,
    title: CASTOR_TAB_GROUP_TITLE,
    collapsed: true,
  });
  env.seedTab({ id: 11, windowId: 2, url: `${baseHost}/w2-1`, active: false, groupId: 50 });

  const pool = new GeminiTabPool({
    onChatIdAssigned: () => {},
    sleep: async () => {},
  });
  await pool.init();
  await flushMicrotasks();

  // Only ONE Castor Pool group should remain in Window 1 (group 11 won because it holds active tab 2)
  const w1CastorGroups = Array.from(env.groups.values()).filter(
    (g) => g.windowId === 1 && g.title.trim() === CASTOR_TAB_GROUP_TITLE,
  );
  assertEqual(
    w1CastorGroups.length,
    1,
    "Window 1 duplicate Castor Pool groups merged into a single group",
  );
  assertEqual(
    w1CastorGroups[0]!.id,
    11,
    "primary Castor Pool group prefers the group containing the active tab",
  );
  assertEqual(
    w1CastorGroups[0]!.collapsed,
    false,
    "primary group stays expanded when it contains the active tab",
  );
  for (const tid of [1, 2, 3, 4]) {
    assertEqual(
      env.tabs.get(tid)?.groupId,
      11,
      `tab ${tid} consolidated into single Castor Pool group 11`,
    );
  }

  // Only ONE "Gemini" group should remain in Window 1
  const w1GeminiGroups = Array.from(env.groups.values()).filter(
    (g) => g.windowId === 1 && g.title.trim() === "Gemini",
  );
  assertEqual(
    w1GeminiGroups.length,
    1,
    "Window 1 duplicate Gemini groups merged into a single group",
  );
  assertEqual(env.tabs.get(5)?.groupId, w1GeminiGroups[0]!.id, "tab 5 in merged Gemini group");
  assertEqual(env.tabs.get(6)?.groupId, w1GeminiGroups[0]!.id, "tab 6 in merged Gemini group");

  // Untitled & unrelated non-Gemini "Work" groups remain untouched
  assertEqual(env.tabs.get(7)?.groupId, 30, "untitled group 30 untouched");
  assertEqual(env.tabs.get(8)?.groupId, 31, "untitled group 31 untouched");
  assertEqual(env.tabs.get(9)?.groupId, 40, "non-Gemini Work group 40 untouched");
  assertEqual(env.tabs.get(10)?.groupId, 41, "non-Gemini Work group 41 untouched");

  // Window 2's Castor Pool group was NOT merged across windows
  assertEqual(env.tabs.get(11)?.groupId, 50, "Window 2 Castor Pool untouched");

  // Concurrent ensureTabInCastorPoolGroup calls in a fresh Window 3 must create ONLY ONE group
  env.seedTab({ id: 20, windowId: 3, url: `${baseHost}/w3-1`, active: false, groupId: -1 });
  env.seedTab({ id: 21, windowId: 3, url: `${baseHost}/w3-2`, active: false, groupId: -1 });
  env.seedTab({ id: 22, windowId: 3, url: `${baseHost}/w3-3`, active: false, groupId: -1 });
  await Promise.all([
    pool.ensureTabInCastorPoolGroup(20, 3, { collapse: true }),
    pool.ensureTabInCastorPoolGroup(21, 3, { collapse: true }),
    pool.ensureTabInCastorPoolGroup(22, 3, { collapse: true }),
  ]);
  const w3CastorGroups = Array.from(env.groups.values()).filter(
    (g) => g.windowId === 3 && g.title.trim() === CASTOR_TAB_GROUP_TITLE,
  );
  assertEqual(
    w3CastorGroups.length,
    1,
    "concurrent ensureTabInCastorPoolGroup creates exactly 1 group",
  );
  for (const tid of [20, 21, 22]) {
    assertEqual(
      env.tabs.get(tid)?.groupId,
      w3CastorGroups[0]!.id,
      `tab ${tid} joined single Window 3 Castor Pool group`,
    );
  }
}

async function testQueueProtectedTabsNeverEvictedOrClosed(): Promise<void> {
  const env = installMockChrome();
  let now = 100_000;
  const protectedChats = new Set<string>(["chat_protected"]);
  const protectedTabs = new Set<number>([2]);

  const pool = new GeminiTabPool({
    onChatIdAssigned: () => {},
    hasProtectedQueue: (tabId, chatId) =>
      protectedTabs.has(tabId) || Boolean(chatId && protectedChats.has(chatId)),
    now: () => now,
    maxBackgroundTabs: 1,
    idleTtlMs: 1000,
  });

  env.seedTab({
    id: 1,
    windowId: 1,
    url: "https://gemini.google.com/app/chat_protected",
    active: false,
  });
  env.seedTab({
    id: 2,
    windowId: 1,
    url: "https://gemini.google.com/app",
    active: false,
  });
  env.seedTab({
    id: 3,
    windowId: 1,
    url: "https://gemini.google.com/app/chat_unprotected",
    active: false,
  });
  await pool.init();
  await pool.syncExistingTabs();

  pool.setTabEphemeral(1, true);
  pool.setTabEphemeral(2, true);

  // 1. releaseEphemeralTab must refuse queue-protected tabs
  const rel1 = await pool.releaseEphemeralTab(1);
  assertTrue(!rel1.closed, "releaseEphemeralTab skips chat-queue-protected tab");
  const rel2 = await pool.releaseEphemeralTab(2);
  assertTrue(!rel2.closed, "releaseEphemeralTab skips tab-queue-protected tab");

  // 2. enforcePoolCapacity skips protected tabs 1 & 2 (older) and evicts unprotected tab 3
  const evicted = await pool.enforcePoolCapacity(1);
  assertEqual(evicted.length, 1, "enforcePoolCapacity evicts only unprotected tab");
  assertEqual(evicted[0], 3, "evicted tab 3");
  assertTrue(env.tabs.has(1), "protected tab 1 remains open");
  assertTrue(env.tabs.has(2), "protected tab 2 remains open");

  // 3. runIdleTtlGc skips protected tabs even after TTL expires
  now += 50_000;
  const gcClosed = await pool.runIdleTtlGc(now, 1000);
  assertEqual(gcClosed.length, 0, "runIdleTtlGc skips all queue-protected tabs");
  assertTrue(env.tabs.has(1), "protected tab 1 survives TTL GC");
  assertTrue(env.tabs.has(2), "protected tab 2 survives TTL GC");
}

async function testRiskRedirectTripsBreakerAndHandoffBypassesThrottle(): Promise<void> {
  const env = installMockChrome();
  env.tabs.set(1, {
    id: 1,
    url: "https://gemini.google.com/app/chat-main",
    active: true,
    pinned: false,
    discarded: false,
    autoDiscardable: true,
    windowId: 10,
    status: "complete",
    groupId: -1,
  });

  let now = 500_000;
  const pool = new GeminiTabPool({
    onChatIdAssigned: () => {},
    now: () => now,
    sleep: async () => {},
    navigationCooldownMs: { min: 0, max: 0 },
  });
  await pool.init();

  // 1. Human foreground handoff must bypass throttle & succeed even if riskBreaker is open later,
  // and first verify normal foreground handoff works with zero throttle.
  const handoffRes = await pool.handleNavigationHandoff(1, {
    reason: "sidebar_switch",
    targetChatId: "chat-human",
    targetUrl: "https://gemini.google.com/app/chat-human",
    currentChatId: "chat-main",
    currentUrl: "https://gemini.google.com/app/chat-main",
  });
  assertEqual(handoffRes.ok, true, "foreground handoff succeeds");

  // 2. Simulate a background tab creation that redirects to accounts.google.com
  const origCreate = chrome.tabs.create;
  chrome.tabs.create = (async (props: chrome.tabs.CreateProperties) => {
    const tab = await origCreate(props);
    if (tab.id !== undefined) {
      const stored = env.tabs.get(tab.id);
      if (stored) {
        stored.url = "https://accounts.google.com/v3/signin/identifier";
      }
    }
    return tab;
  }) as typeof chrome.tabs.create;

  let threw = false;
  try {
    await pool.resolveOrOpenTab({ chatId: "blocked-chat" });
  } catch (err) {
    threw = true;
    assertTrue(
      String(err).includes("auth_redirect"),
      "risk redirect error should mention auth_redirect",
    );
  }
  assertTrue(threw, "redirect to accounts.google.com should throw");
  assertEqual(
    pool.getRiskBreaker().getSnapshot().state,
    "open",
    "risk breaker should be open after auth_redirect",
  );
  assertEqual(
    pool.getTabIdForChat("blocked-chat"),
    undefined,
    "risk-redirected tab must not be registered",
  );

  // 3. Subsequent resolveOrOpenTab fail-fasts while circuit breaker is open
  let fastFailed = false;
  try {
    await pool.resolveOrOpenTab({ chatId: "another-chat" });
  } catch (err) {
    fastFailed = true;
    assertTrue(
      String(err).includes("Castor risk guard is open"),
      "subsequent open should fail-fast with risk guard error",
    );
  }
  assertTrue(fastFailed, "second open must fail-fast");
}

async function testUnrelatedTabsIgnoreRiskAndTempTabCleansUpOnRisk(): Promise<void> {
  const env = installMockChrome();
  const g = "google" + ".com";
  const gemHost = `gemini.${g}`;
  const googleAuthUrl = `https://accounts.${g}/v3/signin/identifier`;
  const thirdPartyAuthUrl = `https://accounts.${"exam" + "ple.org"}/login`;
  env.tabs.set(1, {
    id: 1,
    url: `https://${gemHost}/app/chat-main`,
    active: true,
    pinned: false,
    discarded: false,
    autoDiscardable: true,
    windowId: 10,
    status: "complete",
    groupId: -1,
  });

  let now = 600_000;
  const pool = new GeminiTabPool({
    onChatIdAssigned: () => {},
    now: () => now,
    sleep: async () => {},
    navigationCooldownMs: { min: 0, max: 0 },
  });
  await pool.init();

  // 1. Unrelated browser tabs visiting Google auth or third-party auth must NOT trip breaker
  const authTab = await chrome.tabs.create({ url: googleAuthUrl, active: false });
  assertTrue(authTab.id !== undefined, "unrelated Google auth tab created");
  env.emitUpdated(authTab.id!, googleAuthUrl);
  assertEqual(
    pool.getRiskBreaker().getSnapshot().state,
    "closed",
    "unrelated tab on Google auth domain must not trip risk breaker",
  );

  env.seedTab({ id: 51, url: thirdPartyAuthUrl, windowId: 10 });
  env.emitUpdated(51, thirdPartyAuthUrl);
  assertEqual(
    pool.getRiskBreaker().getSnapshot().state,
    "closed",
    "unrelated tab on third-party auth domain must not trip risk breaker",
  );

  // 2. Navigating a known Gemini tab to a non-Google auth page must NOT trip breaker
  env.emitUpdated(1, thirdPartyAuthUrl);
  assertEqual(
    pool.getRiskBreaker().getSnapshot().state,
    "closed",
    "Gemini tab navigating to third-party auth domain must not trip risk breaker",
  );
  // 3. openTemporaryTab redirecting to Google auth must trip breaker AND close the leaked tab
  let createdTempId: number | undefined;
  const origCreate = chrome.tabs.create;
  chrome.tabs.create = (async (props: chrome.tabs.CreateProperties) => {
    const tab = await origCreate(props);
    createdTempId = tab.id;
    if (tab.id !== undefined) {
      const stored = env.tabs.get(tab.id);
      if (stored) {
        stored.url = googleAuthUrl;
      }
    }
    return tab;
  }) as typeof chrome.tabs.create;

  let tempThrew = false;
  try {
    await pool.openTemporaryTab(`https://${gemHost}/search?q=test`);
  } catch (err) {
    tempThrew = true;
    assertTrue(
      String(err).includes("auth_redirect"),
      "openTemporaryTab risk redirect error should mention auth_redirect",
    );
  }
  assertTrue(tempThrew, "openTemporaryTab must throw on risk redirect");
  assertTrue(createdTempId !== undefined, "temporary tab should have been created");
  assertEqual(
    env.tabs.has(createdTempId!),
    false,
    "leaked temporary tab must be closed when initialization fails",
  );
  assertEqual(
    pool.getRiskBreaker().getSnapshot().state,
    "open",
    "risk breaker should open after temporary tab redirects to Google auth",
  );
}

async function run(): Promise<void> {
  await testFullTakeoverAndSessionPersistence();
  await testBusyDemoteAndIdlePromote();
  await testSurvivorElectionDedup();
  await testPoolLruCapAndElasticOverload();
  await testIdleTtlGcExemptsActiveAndPinned();
  await testEphemeralRelease();
  await testMidTurnAutoRespawn();
  await testDuplicateSameNameTabGroupConsolidation();
  await testQueueProtectedTabsNeverEvictedOrClosed();
  await testRiskRedirectTripsBreakerAndHandoffBypassesThrottle();
  await testUnrelatedTabsIgnoreRiskAndTempTabCleansUpOnRisk();
  console.log("tabPool.test.ts: all 11 test suites passed");
}

run().catch((err) => {
  console.error(err);
  throw err;
});
