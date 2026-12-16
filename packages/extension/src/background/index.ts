import {
  CROSS_DEVICE_FOCUS_COOLDOWN_MS,
  CROSS_DEVICE_POLL_INTERVAL_MS,
  TurnState,
  buildGeminiAppUrl,
  buildGeminiSearchUrl,
  isGeminiChatRoute,
  parseGeminiUrl,
  type AutoApprovedToolLog,
  type ChatSummary,
  type DebugDumpDomResult,
  type ExtDebugDumpDomParams,
  type ExtExtractMarkdownParams,
  type ExtExtractMarkdownResult,
  type ExtFindChatsParams,
  type ExtFindChatsResult,
  type ExtInspectTurnParams,
  type ExtInspectTurnResult,
  type ExtReleaseTabParams,
  type ExtReleaseTabResult,
  type ExtSendPromptParams,
  type ExtSendPromptResult,
  type RiskGuardSnapshot,
  type RpcRequest,
  type TurnSnapshot,
} from "@castor/shared";
import type {
  BgToContentMessage,
  ChatQueueSnapshot,
  ContentToBgMessage,
  DetachedTurnContext,
  DraftStatusContentResponse,
  ExtractMarkdownContentResponse,
  OpenChatsResponse,
  QueueActionResponse,
  QueueAttachmentsResponse,
  RiskGuardStateResponse,
  ScrapeChatsContentResponse,
  ScrapeSidebarTopResponse,
  SendPromptContentResponse,
  SidebarChatItem,
} from "../shared/messages.js";
import { performTrustedClick } from "./debuggerClick.js";
import { MessageQueueStore, resolveQueueChatKey } from "./messageQueue.js";
import { QueueDrainCoordinator } from "./queueCoordinator.js";
import { createExtensionReloadHandler } from "./reloadExtension.js";
import {
  RiskCircuitBreaker,
  classifyRiskHttpStatus,
  formatRiskGuardError,
} from "./riskCircuitBreaker.js";
import {
  MAX_AUTO_RELOAD_PER_CYCLE,
  SessionChangeWatcher,
} from "./sessionChangeWatcher.js";
import {
  GeminiTabPool,
  MidTurnRespawnController,
  isPendingChatId,
} from "./tabPool.js";
import { DaemonWsClient } from "./wsClient.js";

const EXTENSION_VERSION = "0.1.0";
const TAB_GC_ALARM_NAME = "castor-tab-gc";

const tabTitleCache = new Map<number, string>();
const reconcilingChatTargets = new Map<string, number | "opening">();
const approvedToolsByChat = new Map<string, AutoApprovedToolLog[]>();
const mcpSendInFlightTabs = new Set<number>();
const mcpSendInFlightChats = new Set<string>();
const sessionChangeWatcher = new SessionChangeWatcher();
const wsClient = new DaemonWsClient({
  onRpcRequest: handleDaemonRpcRequest,
  onConnected: () => {
    void Promise.all([tabPool.syncExistingTabs(), riskBreaker.init()]).then(
      () => {
        wsClient.sendEvent("extension_status", {
          connected: true,
          version: EXTENSION_VERSION,
          activeTabCount: tabPool.getActiveTabCount(),
          riskGuard: enrichRiskSnapshot(riskBreaker.getSnapshot()),
        });
      },
    );
    void messageQueue
      .syncWithBackend()
      .then((updatedQueues) => {
        for (const q of updatedQueues) {
          broadcastQueueUpdated(q);
        }
      })
      .catch(() => {});
  },
});

const messageQueue = new MessageQueueStore({ backend: wsClient });

let lastSentinelPollAt = 0;
let sentinelInFlight = false;

function cleanGeminiTitle(rawTitle: string | undefined): string | undefined {
  if (!rawTitle) {
    return undefined;
  }
  const cleaned = rawTitle.replace(/\s*-\s*Google Gemini$/i, "").trim();
  if (!cleaned || cleaned.toLowerCase() === "google gemini") {
    return undefined;
  }
  return cleaned;
}

async function broadcastOpenChatsSync(openChatIds: string[]): Promise<void> {
  const records = tabPool.listTabRecords();
  for (const record of records) {
    void chrome.tabs
      .sendMessage(record.tabId, {
        type: "castor:openChatsSync",
        openChatIds,
      } satisfies BgToContentMessage)
      .catch(() => {});
  }
}

function broadcastQueueUpdated(
  queue: ChatQueueSnapshot,
  preferredTabId?: number,
): void {
  const targetTabIds = new Set<number>();
  if (preferredTabId !== undefined) {
    targetTabIds.add(preferredTabId);
  }
  if (queue.chatKey.startsWith("tab:")) {
    const parsedTabId = Number(queue.chatKey.slice(4));
    if (Number.isInteger(parsedTabId) && parsedTabId > 0) {
      targetTabIds.add(parsedTabId);
    }
  } else {
    const mappedTabId = tabPool.getTabIdForChat(queue.chatKey);
    if (mappedTabId !== undefined) {
      targetTabIds.add(mappedTabId);
    }
    for (const rec of tabPool.listTabRecords()) {
      if (rec.chatId === queue.chatKey) {
        targetTabIds.add(rec.tabId);
      }
    }
  }
  for (const targetTabId of targetTabIds) {
    void chrome.tabs
      .sendMessage(targetTabId, {
        type: "castor:queueUpdated",
        queue,
      } satisfies BgToContentMessage)
      .catch(() => {});
  }
}

function isMcpBusy(tabId: number, chatId?: string): boolean {
  if (mcpSendInFlightTabs.has(tabId)) {
    return true;
  }
  if (chatId && !isPendingChatId(chatId) && mcpSendInFlightChats.has(chatId)) {
    return true;
  }
  return false;
}

const respawnController = new MidTurnRespawnController({
  hasReconcilingTarget: (chatId) => reconcilingChatTargets.has(chatId),
  respawnChat: async ({ chatId, url, removedTabId }) => {
    reconcilingChatTargets.set(chatId, "opening");
    try {
      const target = await tabPool.resolveOrOpenReconcileTab({
        chatId,
        url,
        excludeTabId: removedTabId,
      });
      reconcilingChatTargets.set(chatId, target.tabId);
      tabPool.setTabState(target.tabId, TurnState.STREAMING);

      const context: DetachedTurnContext = {
        chatId,
        url: target.url,
        turnCountBefore: 0,
        userQueryCountBefore: 0,
        autoApprovedTools: approvedToolsByChat.get(chatId) ?? [],
      };
      const resp = await sendTabMessage<{ ok: boolean; error?: string }>(
        target.tabId,
        {
          type: "castor:reconcileDetachedTurn",
          context,
        },
      );
      if (!resp?.ok) {
        throw new Error(
          resp?.error ?? "Content script rejected mid-turn auto-respawn",
        );
      }
    } catch (err) {
      reconcilingChatTargets.delete(chatId);
      throw err;
    }
  },
  emitTurnError: ({ chatId, tabId, url, previousState, error }) => {
    approvedToolsByChat.delete(chatId);
    wsClient.sendEvent("turn_state_changed", {
      snapshot: {
        chatId,
        tabId,
        url,
        state: TurnState.ERROR,
        previewText: "",
        autoApprovedTools: [],
        error,
        updatedAt: Date.now(),
      },
      previousState,
    });
  },
});

const riskBreaker = new RiskCircuitBreaker({
  onStateChange: (snapshot) => {
    handleRiskGuardStateChanged(snapshot);
  },
});

function enrichRiskSnapshot(snapshot: RiskGuardSnapshot): RiskGuardSnapshot {
  return {
    ...snapshot,
    queuedBackgroundTasks: tabPool
      .getNavigationThrottle()
      .getBackgroundQueueLength(),
  };
}

function handleRiskGuardStateChanged(snapshot: RiskGuardSnapshot): void {
  if (snapshot.state === "open") {
    tabPool
      .getNavigationThrottle()
      .clearBackgroundQueue(formatRiskGuardError(snapshot));
  }
  const enriched = enrichRiskSnapshot(snapshot);
  wsClient.sendEvent("extension_status", {
    connected: true,
    version: EXTENSION_VERSION,
    activeTabCount: tabPool.getActiveTabCount(),
    riskGuard: enriched,
  });
  for (const rec of tabPool.listTabRecords()) {
    void sendTabMessage(rec.tabId, {
      type: "castor:riskGuardChanged",
      snapshot: enriched,
    }).catch(() => {});
  }
}

const tabPool = new GeminiTabPool({
  riskBreaker,
  hasProtectedQueue: (tabId, chatId) =>
    messageQueue.hasProtectedQueue(tabId, chatId),
  onChatIdAssigned: (payload) => {
    void messageQueue
      .rekeyTabToChat(payload.tabId, payload.chatId)
      .then((res) => {
        if (res.migrated) {
          broadcastQueueUpdated(res.queue, payload.tabId);
        }
      });
    const title =
      cleanGeminiTitle(payload.title) ?? tabTitleCache.get(payload.tabId);
    if (title) {
      tabTitleCache.set(payload.tabId, title);
    }
    wsClient.sendEvent("chat_id_assigned", {
      ...payload,
      ...(title ? { title } : {}),
    });
  },
  onSessionObserved: (payload) => {
    const title =
      cleanGeminiTitle(payload.title) ??
      (payload.tabId !== undefined
        ? tabTitleCache.get(payload.tabId)
        : undefined);
    if (title && payload.tabId !== undefined) {
      tabTitleCache.set(payload.tabId, title);
    }
    wsClient.sendEvent("session_observed", {
      ...payload,
      ...(title ? { title } : {}),
    });
  },
  onOpenChatsChanged: (openChatIds) => {
    void broadcastOpenChatsSync(openChatIds);
  },
  onTabRemoved: (info) => {
    tabTitleCache.delete(info.tabId);
    if (info.chatId && !isPendingChatId(info.chatId)) {
      const closedChatId = normalizeChatId(info.chatId, info.tabId);
      if (!isPendingChatId(closedChatId)) {
        if (info.intentional) {
          sessionChangeWatcher.recordIntentionalClose(closedChatId);
        } else {
          sessionChangeWatcher.recordManualClose(closedChatId);
        }
      }
    }
    if (info.intentional) {
      return;
    }
    const wasActive =
      info.state !== undefined &&
      info.state !== TurnState.IDLE &&
      info.state !== TurnState.ERROR;
    const chatId = info.chatId
      ? normalizeChatId(info.chatId, info.tabId)
      : undefined;
    if (!wasActive || !chatId) {
      return;
    }

    const trackedTarget = reconcilingChatTargets.get(chatId);
    if (trackedTarget !== undefined && trackedTarget !== info.tabId) {
      return;
    }
    if (trackedTarget === info.tabId) {
      reconcilingChatTargets.delete(chatId);
      respawnController.clearChat(chatId);
      approvedToolsByChat.delete(chatId);
      wsClient.sendEvent("turn_state_changed", {
        snapshot: {
          chatId,
          tabId: info.tabId,
          url: info.url || "https://gemini.google.com/app",
          state: TurnState.ERROR,
          previewText: "",
          autoApprovedTools: [],
          error: `Gemini tab (${info.tabId}) was closed while turn was active (${info.state})`,
          updatedAt: Date.now(),
        },
        previousState: info.state,
      });
      return;
    }

    const outcome = respawnController.handleUnexpectedActiveTabRemoved({
      tabId: info.tabId,
      chatId,
      ...(info.url !== undefined ? { url: info.url } : {}),
      ...(info.state !== undefined ? { state: info.state } : {}),
    });
    if (outcome === "ignored") {
      // Non-respawnable active state such as NEEDS_HUMAN_APPROVAL
      approvedToolsByChat.delete(chatId);
      wsClient.sendEvent("turn_state_changed", {
        snapshot: {
          chatId,
          tabId: info.tabId,
          url: info.url || "https://gemini.google.com/app",
          state: TurnState.ERROR,
          previewText: "",
          autoApprovedTools: [],
          error: `Gemini tab (${info.tabId}) was closed while turn was active (${info.state})`,
          updatedAt: Date.now(),
        },
        previousState: info.state,
      });
    }
  },
});

const queueCoordinator = new QueueDrainCoordinator({
  queueStore: messageQueue,
  getTabState: (tabId) => tabPool.getTabState(tabId),
  setTabState: (tabId, state) => tabPool.setTabState(tabId, state),
  getTabChatId: (tabId) => tabPool.getChatIdForTab(tabId),
  hasTabDrifted: (tabId, chatId) =>
    Boolean(chatId && hasTabDriftedFromChat(tabId, chatId, TurnState.IDLE)),
  isMcpBusy,
  sendDispatchPrompt: (tabId, message) =>
    sendTabMessage<SendPromptContentResponse>(tabId, message),
  broadcastQueueUpdated,
});

async function sendTabMessage<TResponse>(
  tabId: number,
  message: BgToContentMessage,
): Promise<TResponse> {
  return (await chrome.tabs.sendMessage(tabId, message)) as TResponse;
}

function normalizeChatId(rawChatId: string, tabId: number): string {
  if (rawChatId && rawChatId !== "pending") {
    return rawChatId;
  }
  return tabPool.getChatIdForTab(tabId) ?? `pending:${tabId}`;
}

function hasTabDriftedFromChat(
  tabId: number,
  snapshotChatId: string,
  snapshotState: TurnState,
  senderTabUrl?: string,
): boolean {
  if (isPendingChatId(snapshotChatId)) {
    return false;
  }
  if (tabPool.wasChatDetachedFromTab(tabId, snapshotChatId)) {
    return true;
  }
  const currentTabChatId = tabPool.getChatIdForTab(tabId);
  if (currentTabChatId !== undefined && !isPendingChatId(currentTabChatId)) {
    return currentTabChatId !== snapshotChatId;
  }
  const currentTabUrl = tabPool.getTabUrl(tabId);
  if (currentTabUrl !== undefined) {
    const parsedTabUrl = parseGeminiUrl(currentTabUrl);
    if (!parsedTabUrl.isGemini || !isGeminiChatRoute(parsedTabUrl.route)) {
      return true;
    }
    if (
      !parsedTabUrl.chatId &&
      snapshotState === TurnState.ERROR &&
      tabPool.isTabIdle(tabId)
    ) {
      return true;
    }
  }
  if (senderTabUrl !== undefined) {
    const parsedSenderUrl = parseGeminiUrl(senderTabUrl);
    if (
      !parsedSenderUrl.isGemini ||
      !isGeminiChatRoute(parsedSenderUrl.route)
    ) {
      return true;
    }
    if (
      parsedSenderUrl.chatId !== undefined &&
      parsedSenderUrl.chatId !== snapshotChatId
    ) {
      return true;
    }
    if (
      !parsedSenderUrl.chatId &&
      snapshotState === TurnState.ERROR &&
      tabPool.isTabIdle(tabId)
    ) {
      return true;
    }
  }
  return false;
}

async function handleSendPrompt(
  params: ExtSendPromptParams,
): Promise<ExtSendPromptResult> {
  if (
    params.asyncDispatch &&
    params.chatId &&
    !params.newChat &&
    params.tabId === undefined &&
    tabPool.getTabIdForChat(params.chatId) === undefined
  ) {
    const targetChatId = params.chatId;
    const targetUrl = buildGeminiAppUrl({
      chatId: targetChatId,
      accountIndex: params.accountIndex,
    });

    void (async () => {
      mcpSendInFlightChats.add(targetChatId);
      let resolvedTabId: number | undefined;
      try {
        const resolved = await tabPool.resolveOrOpenTab({
          chatId: targetChatId,
          accountIndex: params.accountIndex,
        });
        resolvedTabId = resolved.tabId;
        mcpSendInFlightTabs.add(resolved.tabId);
        if (params.ephemeral) {
          tabPool.setTabEphemeral(resolved.tabId, true);
        }
        tabPool.setTabState(resolved.tabId, TurnState.DISPATCHING);
        let resp: SendPromptContentResponse;
        try {
          resp = await sendTabMessage<SendPromptContentResponse>(
            resolved.tabId,
            {
              type: "castor:sendPrompt",
              prompt: params.prompt,
              ...(params.attachments !== undefined
                ? { attachments: params.attachments }
                : {}),
              ...(params.model !== undefined ? { model: params.model } : {}),
            },
          );
        } catch (err) {
          if (tabPool.getTabState(resolved.tabId) === TurnState.DISPATCHING) {
            tabPool.setTabState(resolved.tabId, TurnState.IDLE);
          }
          throw err;
        }
        if (!resp?.ok) {
          if (tabPool.getTabState(resolved.tabId) === TurnState.DISPATCHING) {
            tabPool.setTabState(resolved.tabId, TurnState.IDLE);
          }
          throw new Error(resp?.error ?? "Failed to inject and send prompt");
        }
      } catch (err) {
        wsClient.sendEvent("turn_state_changed", {
          snapshot: {
            chatId: targetChatId,
            url: targetUrl,
            state: TurnState.ERROR,
            previewText: "",
            autoApprovedTools: [],
            error: err instanceof Error ? err.message : String(err),
            updatedAt: Date.now(),
          },
        });
      } finally {
        mcpSendInFlightChats.delete(targetChatId);
        if (resolvedTabId !== undefined) {
          mcpSendInFlightTabs.delete(resolvedTabId);
        }
      }
    })();

    return {
      chatId: targetChatId,
      url: targetUrl,
      accepted: true,
    };
  }

  const hasTrackableChatId = Boolean(params.chatId && !isPendingChatId(params.chatId));
  if (hasTrackableChatId && params.chatId) {
    mcpSendInFlightChats.add(params.chatId);
  }
  let resolvedTabId: number | undefined;
  try {
    const resolved = await tabPool.resolveOrOpenTab({
      chatId: params.chatId,
      newChat: params.newChat,
      accountIndex: params.accountIndex,
      tabId: params.tabId,
    });
    resolvedTabId = resolved.tabId;
    mcpSendInFlightTabs.add(resolved.tabId);

    if (params.ephemeral) {
      tabPool.setTabEphemeral(resolved.tabId, true);
    }

    // Reserve tab state immediately so concurrent RPCs cannot pick this tab before turnStateChanged arrives.
    tabPool.setTabState(resolved.tabId, TurnState.DISPATCHING);

    let resp: SendPromptContentResponse;
    try {
      resp = await sendTabMessage<SendPromptContentResponse>(resolved.tabId, {
        type: "castor:sendPrompt",
        prompt: params.prompt,
        ...(params.attachments !== undefined
          ? { attachments: params.attachments }
          : {}),
        ...(params.model !== undefined ? { model: params.model } : {}),
      });
    } catch (err) {
      if (tabPool.getTabState(resolved.tabId) === TurnState.DISPATCHING) {
        tabPool.setTabState(resolved.tabId, TurnState.IDLE);
      }
      throw err;
    }

    if (!resp?.ok) {
      if (tabPool.getTabState(resolved.tabId) === TurnState.DISPATCHING) {
        tabPool.setTabState(resolved.tabId, TurnState.IDLE);
      }
      throw new Error(resp?.error ?? "Failed to inject and send prompt");
    }

    // Re-read tab URL in case Gemini immediately updated the route.
    let latestChatId = resolved.chatId;
    let latestUrl = resolved.url;
    try {
      const tab = await chrome.tabs.get(resolved.tabId);
      if (tab.url) {
        const parsed = parseGeminiUrl(tab.url);
        if (parsed.isGemini) {
          latestUrl = parsed.canonicalUrl;
          if (parsed.chatId) {
            latestChatId = parsed.chatId;
          }
        }
      }
    } catch {
      // Use resolved metadata if tab lookup fails.
    }

    return {
      chatId: latestChatId,
      tabId: resolved.tabId,
      url: latestUrl,
      accepted: true,
      ...(resp.activeModel !== undefined
        ? { activeModel: resp.activeModel }
        : {}),
      ...(resp.modelSwitched !== undefined
        ? { modelSwitched: resp.modelSwitched }
        : {}),
      ...(resp.attachedCount !== undefined
        ? { attachedCount: resp.attachedCount }
        : {}),
    };
  } finally {
    if (resolvedTabId !== undefined) {
      mcpSendInFlightTabs.delete(resolvedTabId);
    }
    if (hasTrackableChatId && params.chatId) {
      mcpSendInFlightChats.delete(params.chatId);
    }
  }
}

async function handleInspectTurn(
  params: ExtInspectTurnParams,
): Promise<ExtInspectTurnResult> {
  let resolved;
  let freshlyOpened = false;

  if (
    params.forceRefresh &&
    params.chatId &&
    params.tabId === undefined &&
    tabPool.getTabIdForChat(params.chatId) === undefined
  ) {
    resolved = await tabPool.openBackgroundTabForChat(params.chatId);
    freshlyOpened = true;
  } else {
    resolved = await tabPool.resolveExistingTab({
      chatId: params.chatId,
      tabId: params.tabId,
    });
  }

  if (params.forceRefresh) {
    if (!freshlyOpened && tabPool.isTabIdle(resolved.tabId)) {
      const draftStatus = await sendTabMessage<DraftStatusContentResponse>(
        resolved.tabId,
        { type: "castor:getDraftStatus" },
      ).catch(() => null);
      if (
        draftStatus &&
        draftStatus.draftLength === 0 &&
        (draftStatus.attachmentCount ?? 0) === 0 &&
        !draftStatus.isBusy &&
        tabPool.isTabIdle(resolved.tabId) &&
        !messageQueue.hasProtectedQueue(resolved.tabId, params.chatId)
      ) {
        await tabPool.reloadTabAndWaitReady(resolved.tabId);
      }
    }
    wsClient.sendEvent("cache_invalidated", {
      chatId: resolved.chatId,
      tabId: resolved.tabId,
      reason: "force_refresh",
    });
  }

  const snapshot = await sendTabMessage<TurnSnapshot>(resolved.tabId, {
    type: "castor:inspectTurn",
    includeMarkdown: params.forceRefresh
      ? (params.includeMarkdown ?? true)
      : params.includeMarkdown,
  });

  let title = cleanGeminiTitle(snapshot.title);
  if (!title) {
    try {
      const tab = await chrome.tabs.get(resolved.tabId);
      title = cleanGeminiTitle(tab.title);
    } catch {
      // Ignore tab lookup failure.
    }
  }
  if (!title) {
    title = tabTitleCache.get(resolved.tabId);
  }
  if (title) {
    tabTitleCache.set(resolved.tabId, title);
  }

  return {
    ...snapshot,
    ...(title ? { title } : {}),
    chatId: normalizeChatId(snapshot.chatId, resolved.tabId),
    tabId: resolved.tabId,
  };
}

async function handleExtractMarkdown(
  params: ExtExtractMarkdownParams,
): Promise<ExtExtractMarkdownResult> {
  const resolved = await tabPool.resolveExistingTab({
    chatId: params.chatId,
    tabId: params.tabId,
  });

  const extracted = await sendTabMessage<ExtractMarkdownContentResponse>(
    resolved.tabId,
    {
      type: "castor:extractMarkdown",
      messageIndex: params.messageIndex,
    },
  );

  const result: ExtExtractMarkdownResult = {
    chatId: normalizeChatId(extracted.chatId, resolved.tabId),
    tabId: resolved.tabId,
    markdown: extracted.markdown,
    method: extracted.method,
  };

  if (params.releaseIfEphemeral || tabPool.isTabEphemeral(resolved.tabId)) {
    await tabPool.releaseEphemeralTab(resolved.tabId);
  }

  return result;
}

async function handleReleaseTab(
  params: ExtReleaseTabParams,
): Promise<ExtReleaseTabResult> {
  return tabPool.releaseTab({
    chatId: params.chatId,
    tabId: params.tabId,
    onlyIfEphemeral: params.onlyIfEphemeral,
  });
}

async function handleFindChats(
  params: ExtFindChatsParams,
): Promise<ExtFindChatsResult> {
  const limit = params.limit ?? 20;
  const syncCloud = params.syncCloud ?? true;
  const openTabs = await tabPool.listOpenChats();
  const byChatId = new Map<string, ChatSummary>();

  const queryLower = params.query?.trim().toLowerCase();

  for (const chat of openTabs) {
    if (params.accountIndex !== undefined) {
      const parsed = parseGeminiUrl(chat.url);
      if (
        parsed.accountIndex !== undefined &&
        parsed.accountIndex !== params.accountIndex
      ) {
        continue;
      }
    }
    if (
      queryLower &&
      !chat.title.toLowerCase().includes(queryLower) &&
      !chat.chatId.toLowerCase().includes(queryLower) &&
      !chat.url.toLowerCase().includes(queryLower)
    ) {
      continue;
    }
    byChatId.set(chat.chatId, {
      ...chat,
      status:
        chat.tabId !== undefined
          ? tabPool.getTabState(chat.tabId)
          : TurnState.IDLE,
    });
  }

  if (!syncCloud) {
    return {
      chats: Array.from(byChatId.values()).slice(0, limit),
      source: "tabs",
    };
  }

  if (params.query && params.query.trim().length > 0) {
    const trimmedQuery = params.query.trim();
    const searchUrl = buildGeminiSearchUrl({
      query: trimmedQuery,
      accountIndex: params.accountIndex,
    });
    const idleSearchTab = await tabPool.findIdleSearchTab(params.accountIndex);

    let searchResults: ChatSummary[] = [];
    if (idleSearchTab) {
      let currentQuery = "";
      try {
        currentQuery = new URL(idleSearchTab.rawUrl).searchParams.get("q") ?? "";
      } catch {
        currentQuery = "";
      }
      if (currentQuery !== trimmedQuery) {
        await tabPool.navigateIdleSearchTab(idleSearchTab.tabId, searchUrl);
      }
      const scraped = await sendTabMessage<ScrapeChatsContentResponse>(
        idleSearchTab.tabId,
        {
          type: "castor:scrapeSearch",
          query: trimmedQuery,
          limit,
        },
      );
      searchResults = scraped.chats;
    } else {
      const tempTabId = await tabPool.openTemporaryTab(searchUrl);
      try {
        const scraped = await sendTabMessage<ScrapeChatsContentResponse>(
          tempTabId,
          {
            type: "castor:scrapeSearch",
            query: trimmedQuery,
            limit,
          },
        );
        searchResults = scraped.chats;
      } finally {
        await tabPool.closeTab(tempTabId);
      }
    }

    for (const item of searchResults) {
      const existing = byChatId.get(item.chatId);
      if (existing) {
        byChatId.set(item.chatId, {
          ...item,
          tabId: existing.tabId,
          isOpenTab: true,
          status: existing.status ?? TurnState.IDLE,
        });
      } else {
        byChatId.set(item.chatId, {
          ...item,
          isOpenTab: false,
          status: "cloud_only",
        });
      }
    }

    return {
      chats: Array.from(byChatId.values()).slice(0, limit),
      source: openTabs.length > 0 ? "mixed" : "search",
    };
  }

  // No query: scrape sidebar from an existing Gemini tab or a temporary one.
  const existingTab = await tabPool.findTabForAccount(params.accountIndex);
  let sidebarChats: ChatSummary[] = [];

  if (existingTab) {
    const scraped = await sendTabMessage<ScrapeChatsContentResponse>(
      existingTab.tabId,
      {
        type: "castor:scrapeSidebar",
        limit,
      },
    );
    sidebarChats = scraped.chats;
  } else {
    const tempTabId = await tabPool.openTemporaryTab(
      buildGeminiAppUrl({ accountIndex: params.accountIndex }),
    );
    try {
      const scraped = await sendTabMessage<ScrapeChatsContentResponse>(
        tempTabId,
        {
          type: "castor:scrapeSidebar",
          limit,
        },
      );
      sidebarChats = scraped.chats;
    } finally {
      await tabPool.closeTab(tempTabId);
    }
  }

  for (const item of sidebarChats) {
    const existing = byChatId.get(item.chatId);
    if (existing) {
      byChatId.set(item.chatId, {
        ...item,
        tabId: existing.tabId,
        isOpenTab: true,
        status: existing.status ?? TurnState.IDLE,
      });
    } else {
      byChatId.set(item.chatId, {
        ...item,
        isOpenTab: false,
        status: "cloud_only",
      });
    }
  }

  return {
    chats: Array.from(byChatId.values()).slice(0, limit),
    source: sidebarChats.length > 0 ? "mixed" : "tabs",
  };
}

const GEMINI_ORIGIN_PREFIX = "https://gemini.google.com/";
const DEBUG_DUMP_SPA_HYDRATION_MS = 1500;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function handleDebugDumpDom(
  params: ExtDebugDumpDomParams,
): Promise<DebugDumpDomResult> {
  if (params.url !== undefined) {
    const targetUrl = params.url;
    if (!targetUrl.startsWith(GEMINI_ORIGIN_PREFIX)) {
      throw new Error(
        `Invalid url for debugDumpDom: must start with ${GEMINI_ORIGIN_PREFIX}`,
      );
    }

    await tabPool.init();
    const tabs = await chrome.tabs
      .query({ url: `${GEMINI_ORIGIN_PREFIX}*` })
      .catch(() => [] as chrome.tabs.Tab[]);
    const matchingTab =
      tabs.find(
        (tab) =>
          tab.id !== undefined &&
          tab.active &&
          tab.url?.startsWith(targetUrl),
      ) ??
      tabs.find((tab) => tab.id !== undefined && tab.url?.startsWith(targetUrl));

    if (matchingTab?.id !== undefined) {
      await tabPool.ensureNoDiscard(matchingTab.id);
      await tabPool.ensureContentScriptReady(matchingTab.id);
      return await sendTabMessage<DebugDumpDomResult>(matchingTab.id, {
        type: "castor:debugDumpDom",
      });
    }

    const tempTabId = await tabPool.openTemporaryTab(targetUrl);
    try {
      await sleep(DEBUG_DUMP_SPA_HYDRATION_MS);
      return await sendTabMessage<DebugDumpDomResult>(tempTabId, {
        type: "castor:debugDumpDom",
      });
    } finally {
      await tabPool.closeTab(tempTabId);
    }
  }

  const resolved =
    params.chatId !== undefined || params.tabId !== undefined
      ? await tabPool.resolveExistingTab({
          chatId: params.chatId,
          tabId: params.tabId,
        })
      : await tabPool.resolveOrOpenTab({});

  return await sendTabMessage<DebugDumpDomResult>(resolved.tabId, {
    type: "castor:debugDumpDom",
  });
}

async function handleTurnDetached(
  context: DetachedTurnContext,
  sourceTabId?: number,
): Promise<void> {
  const emitDetachedError = (errorMessage: string, tabId?: number): void => {
    wsClient.sendEvent("turn_state_changed", {
      snapshot: {
        chatId: context.chatId,
        ...(tabId !== undefined ? { tabId } : {}),
        url: context.url || "https://gemini.google.com/app",
        state: TurnState.ERROR,
        previewText: "",
        autoApprovedTools: context.autoApprovedTools ?? [],
        error: errorMessage,
        updatedAt: Date.now(),
      },
    });
  };

  if (!context.chatId || isPendingChatId(context.chatId)) {
    emitDetachedError(
      `Cannot reconcile detached turn without a persistent chatId (${context.chatId || "empty"})`,
      sourceTabId,
    );
    return;
  }

  const existingTarget = reconcilingChatTargets.get(context.chatId);
  if (existingTarget !== undefined) {
    if (typeof sourceTabId === "number" && existingTarget === sourceTabId) {
      tabPool.detachChatFromTab(sourceTabId, context.chatId);
      reconcilingChatTargets.delete(context.chatId);
      emitDetachedError(
        `Recovery tab (${sourceTabId}) navigated away from chat ${context.chatId} during reconciliation`,
        sourceTabId,
      );
      return;
    }
    return;
  }

  if (typeof sourceTabId === "number") {
    tabPool.detachChatFromTab(sourceTabId, context.chatId);
  }

  reconcilingChatTargets.set(context.chatId, "opening");

  try {
    const target = await tabPool.resolveOrOpenReconcileTab({
      chatId: context.chatId,
      url: context.url,
      ...(sourceTabId !== undefined ? { excludeTabId: sourceTabId } : {}),
    });
    reconcilingChatTargets.set(context.chatId, target.tabId);
    tabPool.setTabState(target.tabId, TurnState.STREAMING);

    const resp = await sendTabMessage<{ ok: boolean; error?: string }>(
      target.tabId,
      {
        type: "castor:reconcileDetachedTurn",
        context,
      },
    );
    if (!resp?.ok) {
      throw new Error(
        resp?.error || "Content script rejected detached turn reconciliation",
      );
    }
  } catch (err) {
    const tracked = reconcilingChatTargets.get(context.chatId);
    reconcilingChatTargets.delete(context.chatId);
    if (tracked === undefined) {
      return;
    }
    if (typeof tracked === "number") {
      tabPool.setTabState(tracked, TurnState.ERROR);
    }
    emitDetachedError(
      `Failed to reconcile detached chat ${context.chatId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
      typeof tracked === "number" ? tracked : undefined,
    );
  }
}

async function handleSidebarSnapshot(
  source: "network" | "dom",
  chats: SidebarChatItem[],
  fallbackAccountIndex?: number,
): Promise<void> {
  await Promise.all([sessionChangeWatcher.init(), riskBreaker.init()]);

  const plan = sessionChangeWatcher.processSnapshot({
    source,
    chats,
    isChatOpen: (chatId) => tabPool.getTabIdForChat(chatId) !== undefined,
    isChatIdle: (chatId) => {
      const openTabId = tabPool.getTabIdForChat(chatId);
      return openTabId !== undefined && tabPool.isTabIdle(openTabId);
    },
  });

  const toOpenIds = new Set(plan.toOpen.map((item) => item.chatId));

  for (const item of plan.newlyObserved) {
    if (toOpenIds.has(item.chatId)) {
      continue;
    }
    wsClient.sendEvent("session_observed", {
      chatId: item.chatId,
      url: item.url,
      ...(item.title ? { title: item.title } : {}),
      reason: "sidebar_discovered",
    });
  }

  if (riskBreaker.isBackgroundPaused()) {
    return;
  }

  for (const item of plan.toOpen) {
    if (riskBreaker.isBackgroundPaused()) {
      break;
    }
    const accountIndex =
      parseGeminiUrl(item.url).accountIndex ?? fallbackAccountIndex;
    try {
      const resolved = await tabPool.openBackgroundTabForChat(
        item.chatId,
        accountIndex,
        { priority: "background" },
      );
      wsClient.sendEvent("session_observed", {
        chatId: item.chatId,
        tabId: resolved.tabId,
        url: resolved.url || item.url,
        ...(item.title ? { title: item.title } : {}),
        reason: "sidebar_discovered",
      });
    } catch {
      // Ignore throttled/risk-blocked background opens.
    }
  }

  for (const item of plan.toReload.slice(0, MAX_AUTO_RELOAD_PER_CYCLE)) {
    if (riskBreaker.isBackgroundPaused()) {
      break;
    }
    const openTabId = tabPool.getTabIdForChat(item.chatId);
    if (openTabId === undefined || !tabPool.isTabIdle(openTabId)) {
      continue;
    }

    const draftStatus = await sendTabMessage<DraftStatusContentResponse>(
      openTabId,
      { type: "castor:getDraftStatus" },
    ).catch(() => null);

    if (
      draftStatus &&
      draftStatus.draftLength === 0 &&
      (draftStatus.attachmentCount ?? 0) === 0 &&
      !draftStatus.isBusy &&
      tabPool.isTabIdle(openTabId) &&
      !messageQueue.hasProtectedQueue(openTabId, item.chatId)
    ) {
      try {
        await tabPool.reloadTabAndWaitReady(openTabId, {
          priority: "background",
        });
        wsClient.sendEvent("cache_invalidated", {
          chatId: item.chatId,
          tabId: openTabId,
          reason: "sidebar_promoted",
        });
      } catch {
        // Ignore throttled/risk-blocked background reloads without invalidating cache.
      }
    }
  }
}

async function runCrossDeviceSentinel(
  trigger: "alarm" | "focus",
): Promise<void> {
  if (sentinelInFlight) {
    return;
  }
  await riskBreaker.init();
  if (riskBreaker.isBackgroundPaused()) {
    return;
  }
  const now = Date.now();
  const minInterval =
    trigger === "focus"
      ? CROSS_DEVICE_FOCUS_COOLDOWN_MS
      : CROSS_DEVICE_POLL_INTERVAL_MS;
  if (now - lastSentinelPollAt < minInterval) {
    return;
  }

  const records = tabPool.listTabRecords();
  const activeIdleTabs: Array<{ tabId: number; url?: string }> = [];
  const otherIdleTabs: Array<{ tabId: number; url?: string }> = [];

  for (const rec of records) {
    if (rec.state !== TurnState.IDLE) {
      continue;
    }
    const live = await chrome.tabs.get(rec.tabId).catch(() => null);
    if (!live || live.discarded) {
      continue;
    }
    const candidate = { tabId: rec.tabId, url: live.url ?? rec.url };
    if (rec.active) {
      activeIdleTabs.push(candidate);
    } else {
      otherIdleTabs.push(candidate);
    }
  }

  const probeCandidates = [...activeIdleTabs, ...otherIdleTabs];
  if (probeCandidates.length === 0) {
    return;
  }

  sentinelInFlight = true;
  lastSentinelPollAt = now;
  try {
    for (const candidate of probeCandidates) {
      const res = await sendTabMessage<ScrapeSidebarTopResponse>(
        candidate.tabId,
        {
          type: "castor:scrapeSidebarTop",
          limit: 30,
        },
      ).catch(() => null);

      if (!res?.chats || res.chats.length === 0) {
        continue;
      }

      const tabAccountIndex = candidate.url
        ? parseGeminiUrl(candidate.url).accountIndex
        : undefined;
      await handleSidebarSnapshot("dom", res.chats, tabAccountIndex);
      break;
    }
  } finally {
    sentinelInFlight = false;
  }
}

function setupTabGcAndSentinel(): void {
  try {
    void chrome.alarms.create(TAB_GC_ALARM_NAME, { periodInMinutes: 1 });
  } catch {
    // Ignore if alarms API is unavailable.
  }

  chrome.alarms?.onAlarm?.addListener((alarm) => {
    if (alarm.name === TAB_GC_ALARM_NAME) {
      void tabPool.runIdleTtlGc();
      void tabPool.enforcePoolCapacity();
      void tabPool.consolidateDuplicateTabGroups();
      void runCrossDeviceSentinel("alarm");
    }
  });

  chrome.windows?.onFocusChanged?.addListener((windowId) => {
    if (windowId !== chrome.windows.WINDOW_ID_NONE) {
      void runCrossDeviceSentinel("focus");
    }
  });
}

const handleReloadExtension = createExtensionReloadHandler({
  reloadFn: () => chrome.runtime.reload(),
});

async function handleDaemonRpcRequest(req: RpcRequest): Promise<unknown> {
  const params = (req.params ?? {}) as Record<string, unknown>;

  switch (req.method) {
    case "ext.sendPrompt":
      return handleSendPrompt(params as unknown as ExtSendPromptParams);
    case "ext.inspectTurn":
      return handleInspectTurn(params as unknown as ExtInspectTurnParams);
    case "ext.extractMarkdown":
      return handleExtractMarkdown(
        params as unknown as ExtExtractMarkdownParams,
      );
    case "ext.findChats":
      return handleFindChats(params as unknown as ExtFindChatsParams);
    case "ext.debugDumpDom":
      return handleDebugDumpDom(params as unknown as ExtDebugDumpDomParams);
    case "ext.releaseTab":
      return handleReleaseTab(params as unknown as ExtReleaseTabParams);
    case "ext.reloadExtension":
      return handleReloadExtension(req.params);
    default:
      throw new Error(`Unsupported extension RPC method: ${req.method}`);
  }
}

async function resolveSenderQueueKey(
  tabId: number | undefined,
  hintChatId?: string,
): Promise<{ chatKey: string; realChatId?: string }> {
  let realChatId: string | undefined;
  if (hintChatId && !isPendingChatId(hintChatId)) {
    realChatId = hintChatId.trim();
  } else if (tabId !== undefined) {
    const tabChatId = tabPool.getChatIdForTab(tabId);
    if (tabChatId && !isPendingChatId(tabChatId)) {
      realChatId = tabChatId.trim();
    }
  }
  if (tabId !== undefined && realChatId) {
    const rekeyed = await messageQueue.rekeyTabToChat(tabId, realChatId);
    if (rekeyed.migrated) {
      broadcastQueueUpdated(rekeyed.queue, tabId);
    }
  }
  return {
    chatKey: resolveQueueChatKey(tabId, realChatId),
    ...(realChatId ? { realChatId } : {}),
  };
}

chrome.runtime.onMessage.addListener(
  (
    message: ContentToBgMessage,
    sender: chrome.runtime.MessageSender,
    sendResponse: (response: unknown) => void,
  ) => {
    if (!message || typeof message.type !== "string") {
      return false;
    }

    const tabId = sender.tab?.id;

    switch (message.type) {
      case "castor:turnStateChanged": {
        const tabDrifted =
          tabId !== undefined &&
          hasTabDriftedFromChat(
            tabId,
            message.snapshot.chatId,
            message.snapshot.state,
            sender.tab?.url,
          );
        if (tabId !== undefined && !tabDrifted) {
          tabPool.setTabState(tabId, message.snapshot.state);
        }
        const resolvedTitle = tabDrifted
          ? cleanGeminiTitle(message.snapshot.title)
          : cleanGeminiTitle(message.snapshot.title) ??
            cleanGeminiTitle(sender.tab?.title) ??
            (tabId !== undefined ? tabTitleCache.get(tabId) : undefined);
        if (tabId !== undefined && !tabDrifted && resolvedTitle) {
          tabTitleCache.set(tabId, resolvedTitle);
        }
        const resolvedChatId =
          tabId !== undefined
            ? normalizeChatId(message.snapshot.chatId, tabId)
            : message.snapshot.chatId;
        if (!isPendingChatId(resolvedChatId)) {
          if (message.snapshot.autoApprovedTools?.length) {
            approvedToolsByChat.set(
              resolvedChatId,
              message.snapshot.autoApprovedTools,
            );
          }
          if (
            message.snapshot.state === TurnState.IDLE ||
            message.snapshot.state === TurnState.ERROR
          ) {
            respawnController.clearChat(resolvedChatId);
            approvedToolsByChat.delete(resolvedChatId);
          }
        }
        if (
          message.snapshot.state === TurnState.IDLE ||
          message.snapshot.state === TurnState.ERROR ||
          message.snapshot.state === TurnState.NEEDS_HUMAN_APPROVAL
        ) {
          const trackedTarget = reconcilingChatTargets.get(resolvedChatId);
          if (trackedTarget === undefined || trackedTarget === tabId) {
            reconcilingChatTargets.delete(resolvedChatId);
          }
        }
        const enrichedSnapshot: TurnSnapshot = {
          ...message.snapshot,
          ...(resolvedTitle ? { title: resolvedTitle } : {}),
          ...(tabId !== undefined
            ? {
                tabId,
                chatId: resolvedChatId,
              }
            : {}),
        };
        wsClient.sendEvent("turn_state_changed", {
          snapshot: enrichedSnapshot,
          ...(message.previousState !== undefined
            ? { previousState: message.previousState }
            : {}),
        });
        if (tabId !== undefined && !tabDrifted) {
          if (!isPendingChatId(resolvedChatId)) {
            void messageQueue
              .rekeyTabToChat(tabId, resolvedChatId)
              .then((res) => {
                if (res.migrated) {
                  broadcastQueueUpdated(res.queue, tabId);
                }
              });
          }
          void queueCoordinator.onTurnStateChanged({
            tabId,
            chatId: resolvedChatId,
            state: message.snapshot.state,
            ...(message.previousState !== undefined
              ? { previousState: message.previousState }
              : {}),
            ...(message.snapshot.error !== undefined
              ? { error: message.snapshot.error }
              : {}),
          });
        }
        sendResponse({ ok: true });
        return false;
      }

      case "castor:sessionObserved": {
        const tabDrifted =
          tabId !== undefined &&
          hasTabDriftedFromChat(
            tabId,
            message.snapshot.chatId,
            message.snapshot.state,
            sender.tab?.url,
          );
        if (tabId !== undefined && !tabDrifted) {
          tabPool.setTabState(tabId, message.snapshot.state);
        }
        const resolvedTitle = tabDrifted
          ? cleanGeminiTitle(message.snapshot.title)
          : cleanGeminiTitle(message.snapshot.title) ??
            cleanGeminiTitle(sender.tab?.title) ??
            (tabId !== undefined ? tabTitleCache.get(tabId) : undefined);
        if (tabId !== undefined && !tabDrifted && resolvedTitle) {
          tabTitleCache.set(tabId, resolvedTitle);
        }
        const resolvedChatId =
          tabId !== undefined
            ? normalizeChatId(message.snapshot.chatId, tabId)
            : message.snapshot.chatId;
        if (tabId !== undefined && !isPendingChatId(resolvedChatId)) {
          if (!tabDrifted) {
            void messageQueue
              .rekeyTabToChat(tabId, resolvedChatId)
              .then((res) => {
                if (res.migrated) {
                  broadcastQueueUpdated(res.queue, tabId);
                }
              });
          }
          wsClient.sendEvent("session_observed", {
            chatId: resolvedChatId,
            tabId,
            url: message.snapshot.url,
            ...(resolvedTitle ? { title: resolvedTitle } : {}),
            state: message.snapshot.state,
            reason: message.reason,
          });
        }
        sendResponse({ ok: true });
        return false;
      }

      case "castor:evaluateApproval": {
        const chatId =
          tabId !== undefined
            ? normalizeChatId(message.chatId, tabId)
            : message.chatId;
        void wsClient
          .callDaemon("daemon.evaluateApproval", {
            chatId,
            ...(tabId !== undefined ? { tabId } : {}),
            serverName: message.serverName,
            toolName: message.toolName,
            rawText: message.rawText,
          })
          .then((res) => sendResponse(res))
          .catch(() => {
            sendResponse({
              decision: "ask",
              reason: "Daemon unavailable; requiring human approval",
            });
          });
        return true;
      }

      case "castor:reportAutoApproval": {
        const chatId =
          tabId !== undefined
            ? normalizeChatId(message.chatId, tabId)
            : message.chatId;
        void wsClient
          .callDaemon("daemon.reportAutoApproval", {
            chatId,
            ...(tabId !== undefined ? { tabId } : {}),
            log: message.log,
          })
          .then((res) => sendResponse(res))
          .catch(() => {
            sendResponse({ recorded: false });
          });
        return true;
      }

      case "castor:trustedClick": {
        if (tabId === undefined) {
          sendResponse({ ok: false, error: "Missing sender tabId" });
          return false;
        }
        void performTrustedClick(tabId, message.x, message.y).then((res) => {
          sendResponse(res);
        });
        return true;
      }

      case "castor:turnDetached": {
        void handleTurnDetached(message.context, tabId);
        sendResponse({ ok: true });
        return false;
      }

      case "castor:handoffNavigation": {
        if (tabId === undefined) {
          sendResponse({ ok: false, error: "Missing sender tabId" });
          return false;
        }
        void tabPool
          .handleNavigationHandoff(tabId, {
            reason: message.reason,
            ...(message.targetChatId !== undefined
              ? { targetChatId: message.targetChatId }
              : {}),
            ...(message.targetUrl !== undefined
              ? { targetUrl: message.targetUrl }
              : {}),
            ...(message.isNewChat !== undefined
              ? { isNewChat: message.isNewChat }
              : {}),
            ...(message.currentChatId !== undefined
              ? { currentChatId: message.currentChatId }
              : {}),
            currentUrl: message.currentUrl,
          })
          .then((res) => sendResponse(res))
          .catch((err) =>
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        return true;
      }

      case "castor:getOpenChats": {
        sendResponse({
          openChatIds: tabPool.getOpenChatIds(),
        } satisfies OpenChatsResponse);
        return false;
      }

      case "castor:sidebarNetworkSync": {
        const senderAccountIndex = sender.tab?.url
          ? parseGeminiUrl(sender.tab.url).accountIndex
          : undefined;
        void handleSidebarSnapshot("network", message.chats, senderAccountIndex);
        sendResponse({ ok: true });
        return false;
      }

      case "castor:sidebarDomSync": {
        const senderAccountIndex = sender.tab?.url
          ? parseGeminiUrl(sender.tab.url).accountIndex
          : undefined;
        void handleSidebarSnapshot("dom", message.chats, senderAccountIndex);
        sendResponse({ ok: true });
        return false;
      }

      case "castor:sidebarActiveChats": {
        const senderAccountIndex = sender.tab?.url
          ? parseGeminiUrl(sender.tab.url).accountIndex
          : undefined;
        void handleSidebarSnapshot("dom", message.chats, senderAccountIndex);
        sendResponse({ ok: true });
        return false;
      }

      case "castor:queueGet": {
        void resolveSenderQueueKey(tabId, message.chatId)
          .then(async ({ chatKey }) => {
            const queue = await messageQueue.getQueue(chatKey);
            sendResponse({ ok: true, queue } satisfies QueueActionResponse);
          })
          .catch((err) => {
            sendResponse({
              ok: false,
              queue: { chatKey: "", items: [], paused: false, updatedAt: Date.now() },
              error: err instanceof Error ? err.message : String(err),
            } satisfies QueueActionResponse);
          });
        return true;
      }

      case "castor:queueEnqueue": {
        void resolveSenderQueueKey(tabId, message.chatId)
          .then(async ({ chatKey }) => {
            const { queue, item } = await messageQueue.enqueue(
              chatKey,
              message.text,
              message.attachments,
            );
            broadcastQueueUpdated(queue, tabId);
            sendResponse({ ok: true, queue, item } satisfies QueueActionResponse);
          })
          .catch((err) => {
            sendResponse({
              ok: false,
              queue: { chatKey: "", items: [], paused: false, updatedAt: Date.now() },
              error: err instanceof Error ? err.message : String(err),
            } satisfies QueueActionResponse);
          });
        return true;
      }

      case "castor:queueGetAttachments": {
        void resolveSenderQueueKey(tabId, message.chatId)
          .then(async ({ chatKey }) => {
            const attachments = await messageQueue.getAttachments(
              chatKey,
              message.itemId,
            );
            sendResponse({
              ok: true,
              attachments,
            } satisfies QueueAttachmentsResponse);
          })
          .catch((err) => {
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            } satisfies QueueAttachmentsResponse);
          });
        return true;
      }

      case "castor:queueRemove": {
        void resolveSenderQueueKey(tabId, message.chatId)
          .then(async ({ chatKey }) => {
            const res = await messageQueue.remove(chatKey, message.itemId);
            if (res.removed) {
              broadcastQueueUpdated(res.queue, tabId);
            }
            sendResponse({
              ok: res.removed,
              queue: res.queue,
              ...(res.error ? { error: res.error } : {}),
            } satisfies QueueActionResponse);
          })
          .catch((err) => {
            sendResponse({
              ok: false,
              queue: { chatKey: "", items: [], paused: false, updatedAt: Date.now() },
              error: err instanceof Error ? err.message : String(err),
            } satisfies QueueActionResponse);
          });
        return true;
      }

      case "castor:queueMove": {
        void resolveSenderQueueKey(tabId, message.chatId)
          .then(async ({ chatKey }) => {
            const res = await messageQueue.move(
              chatKey,
              message.itemId,
              message.direction,
            );
            if (res.moved) {
              broadcastQueueUpdated(res.queue, tabId);
            }
            sendResponse({
              ok: res.moved,
              queue: res.queue,
              ...(res.error ? { error: res.error } : {}),
            } satisfies QueueActionResponse);
          })
          .catch((err) => {
            sendResponse({
              ok: false,
              queue: { chatKey: "", items: [], paused: false, updatedAt: Date.now() },
              error: err instanceof Error ? err.message : String(err),
            } satisfies QueueActionResponse);
          });
        return true;
      }

      case "castor:queueEdit": {
        void resolveSenderQueueKey(tabId, message.chatId)
          .then(async ({ chatKey }) => {
            const res = await messageQueue.edit(
              chatKey,
              message.itemId,
              message.text,
            );
            if (res.edited) {
              broadcastQueueUpdated(res.queue, tabId);
            }
            sendResponse({
              ok: res.edited,
              queue: res.queue,
              ...(res.item ? { item: res.item } : {}),
              ...(res.error ? { error: res.error } : {}),
            } satisfies QueueActionResponse);
          })
          .catch((err) => {
            sendResponse({
              ok: false,
              queue: { chatKey: "", items: [], paused: false, updatedAt: Date.now() },
              error: err instanceof Error ? err.message : String(err),
            } satisfies QueueActionResponse);
          });
        return true;
      }

      case "castor:queueClear": {
        void resolveSenderQueueKey(tabId, message.chatId)
          .then(async ({ chatKey }) => {
            const res = await messageQueue.clear(chatKey);
            if (res.clearedCount > 0) {
              broadcastQueueUpdated(res.queue, tabId);
            }
            sendResponse({
              ok: true,
              queue: res.queue,
            } satisfies QueueActionResponse);
          })
          .catch((err) => {
            sendResponse({
              ok: false,
              queue: { chatKey: "", items: [], paused: false, updatedAt: Date.now() },
              error: err instanceof Error ? err.message : String(err),
            } satisfies QueueActionResponse);
          });
        return true;
      }

      case "castor:queueSetPaused": {
        void resolveSenderQueueKey(tabId, message.chatId)
          .then(async ({ chatKey, realChatId }) => {
            const queue = await messageQueue.setPaused(
              chatKey,
              message.paused,
              message.pauseReason,
            );
            broadcastQueueUpdated(queue, tabId);
            if (
              !message.paused &&
              tabId !== undefined &&
              tabPool.getTabState(tabId) === TurnState.IDLE &&
              !isMcpBusy(tabId, realChatId)
            ) {
              void queueCoordinator.dispatchNextNow(tabId, realChatId);
            }
            sendResponse({ ok: true, queue } satisfies QueueActionResponse);
          })
          .catch((err) => {
            sendResponse({
              ok: false,
              queue: { chatKey: "", items: [], paused: false, updatedAt: Date.now() },
              error: err instanceof Error ? err.message : String(err),
            } satisfies QueueActionResponse);
          });
        return true;
      }

      case "castor:queueDispatchNext": {
        if (tabId === undefined) {
          sendResponse({
            ok: false,
            queue: { chatKey: "", items: [], paused: false, updatedAt: Date.now() },
            error: "Missing sender tabId",
          } satisfies QueueActionResponse);
          return false;
        }
        void resolveSenderQueueKey(tabId, message.chatId)
          .then(async ({ chatKey, realChatId }) => {
            await queueCoordinator.dispatchNextNow(tabId, realChatId);
            const queue = await messageQueue.getQueue(chatKey);
            sendResponse({ ok: true, queue } satisfies QueueActionResponse);
          })
          .catch((err) => {
            sendResponse({
              ok: false,
              queue: { chatKey: "", items: [], paused: false, updatedAt: Date.now() },
              error: err instanceof Error ? err.message : String(err),
            } satisfies QueueActionResponse);
          });
        return true;
      }

      case "castor:riskSignal": {
        const risk = classifyRiskHttpStatus(message.status);
        if (risk.isRisk && risk.reason) {
          void riskBreaker.init().then(() => {
            riskBreaker.trip({
              reason: risk.reason!,
              ...(risk.detail ? { detail: risk.detail } : {}),
              triggerUrl: message.url,
              triggerStatus: message.status,
            });
          });
        } else if (message.status >= 200 && message.status < 300) {
          void riskBreaker.init().then(() => {
            riskBreaker.recordHealthyNavigation();
          });
        }
        sendResponse({ ok: true });
        return false;
      }

      case "castor:getRiskGuardState": {
        void riskBreaker
          .init()
          .then(() => {
            sendResponse({
              snapshot: enrichRiskSnapshot(riskBreaker.getSnapshot()),
            } satisfies RiskGuardStateResponse);
          })
          .catch(() => {
            sendResponse({
              snapshot: { state: "closed", consecutiveTrips: 0 },
            } satisfies RiskGuardStateResponse);
          });
        return true;
      }

      default:
        return false;
    }
  },
);

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url) {
    const cleanedFromTab = cleanGeminiTitle(tab.title);
    if (cleanedFromTab) {
      tabTitleCache.set(tabId, cleanedFromTab);
    } else {
      tabTitleCache.delete(tabId);
    }
    return;
  }
  if (changeInfo.title !== undefined) {
    const cleaned = cleanGeminiTitle(changeInfo.title);
    const prev = tabTitleCache.get(tabId);
    if (cleaned) {
      tabTitleCache.set(tabId, cleaned);
      if (cleaned !== prev && tab.url) {
        const parsed = parseGeminiUrl(tab.url);
        if (
          parsed.isGemini &&
          isGeminiChatRoute(parsed.route) &&
          parsed.chatId
        ) {
          wsClient.sendEvent("session_observed", {
            chatId: parsed.chatId,
            tabId,
            url: parsed.canonicalUrl,
            title: cleaned,
            reason: "title_updated",
          });
        }
      }
    } else {
      tabTitleCache.delete(tabId);
    }
  }
});

chrome.runtime.onInstalled.addListener(() => {
  wsClient.ensureConnected();
  setupTabGcAndSentinel();
  void tabPool.init();
  void messageQueue.init();
  void sessionChangeWatcher.init();
});

chrome.runtime.onStartup.addListener(() => {
  wsClient.ensureConnected();
  setupTabGcAndSentinel();
  void tabPool.init();
  void messageQueue.init();
  void sessionChangeWatcher.init();
});

setupTabGcAndSentinel();
void tabPool.init();
void messageQueue.init();
void sessionChangeWatcher.init();
wsClient.start();
