import {
  TurnState,
  buildGeminiAppUrl,
  buildGeminiSearchUrl,
  isGeminiChatRoute,
  parseGeminiUrl,
  type ChatSummary,
  type DebugDumpDomResult,
  type ExtDebugDumpDomParams,
  type ExtExtractMarkdownParams,
  type ExtExtractMarkdownResult,
  type ExtFindChatsParams,
  type ExtFindChatsResult,
  type ExtInspectTurnParams,
  type ExtInspectTurnResult,
  type ExtSendPromptParams,
  type ExtSendPromptResult,
  type RpcRequest,
  type TurnSnapshot,
} from "@castor/shared";
import type {
  BgToContentMessage,
  ContentToBgMessage,
  ExtractMarkdownContentResponse,
  ScrapeChatsContentResponse,
  SendPromptContentResponse,
} from "../shared/messages.js";
import { performTrustedClick } from "./debuggerClick.js";
import { GeminiTabPool } from "./tabPool.js";
import { DaemonWsClient } from "./wsClient.js";

const EXTENSION_VERSION = "0.1.0";

const tabTitleCache = new Map<number, string>();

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

function isPendingChatId(chatId: string): boolean {
  const trimmed = chatId.trim();
  return (
    !trimmed ||
    trimmed === "pending" ||
    trimmed.startsWith("pending:") ||
    trimmed.startsWith("pending-")
  );
}

const tabPool = new GeminiTabPool({
  onChatIdAssigned: (payload) => {
    const title = cleanGeminiTitle(payload.title) ?? tabTitleCache.get(payload.tabId);
    if (title) {
      tabTitleCache.set(payload.tabId, title);
    }
    wsClient.sendEvent("chat_id_assigned", {
      ...payload,
      ...(title ? { title } : {}),
    });
  },
  onSessionObserved: (payload) => {
    const title = cleanGeminiTitle(payload.title) ?? tabTitleCache.get(payload.tabId);
    if (title) {
      tabTitleCache.set(payload.tabId, title);
    }
    wsClient.sendEvent("session_observed", {
      ...payload,
      ...(title ? { title } : {}),
    });
  },
});

const wsClient = new DaemonWsClient({
  onRpcRequest: handleDaemonRpcRequest,
  onConnected: () => {
    void tabPool.syncExistingTabs().then(() => {
      wsClient.sendEvent("extension_status", {
        connected: true,
        version: EXTENSION_VERSION,
        activeTabCount: tabPool.getActiveTabCount(),
      });
    });
  },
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

async function handleSendPrompt(
  params: ExtSendPromptParams,
): Promise<ExtSendPromptResult> {
  const resolved = await tabPool.resolveOrOpenTab({
    chatId: params.chatId,
    newChat: params.newChat,
    accountIndex: params.accountIndex,
    tabId: params.tabId,
  });

  // Reserve tab state immediately so concurrent RPCs cannot pick this tab before turnStateChanged arrives.
  tabPool.setTabState(resolved.tabId, TurnState.DISPATCHING);

  let resp: SendPromptContentResponse;
  try {
    resp = await sendTabMessage<SendPromptContentResponse>(resolved.tabId, {
      type: "castor:sendPrompt",
      prompt: params.prompt,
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
  };
}

async function handleInspectTurn(
  params: ExtInspectTurnParams,
): Promise<ExtInspectTurnResult> {
  const resolved = await tabPool.resolveExistingTab({
    chatId: params.chatId,
    tabId: params.tabId,
  });

  const snapshot = await sendTabMessage<TurnSnapshot>(resolved.tabId, {
    type: "castor:inspectTurn",
    includeMarkdown: params.includeMarkdown,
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

  return {
    chatId: normalizeChatId(extracted.chatId, resolved.tabId),
    tabId: resolved.tabId,
    markdown: extracted.markdown,
    method: extracted.method,
  };
}

async function handleFindChats(
  params: ExtFindChatsParams,
): Promise<ExtFindChatsResult> {
  const limit = params.limit ?? 20;
  const openTabs = await tabPool.listOpenChats();
  const byChatId = new Map<string, ChatSummary>();

  const queryLower = params.query?.trim().toLowerCase();

  for (const chat of openTabs) {
    if (
      queryLower &&
      !chat.title.toLowerCase().includes(queryLower) &&
      !chat.chatId.toLowerCase().includes(queryLower) &&
      !chat.url.toLowerCase().includes(queryLower)
    ) {
      continue;
    }
    byChatId.set(chat.chatId, chat);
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
        });
      } else {
        byChatId.set(item.chatId, item);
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
      });
    } else {
      byChatId.set(item.chatId, item);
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
    default:
      throw new Error(`Unsupported extension RPC method: ${req.method}`);
  }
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
        if (tabId !== undefined) {
          tabPool.setTabState(tabId, message.snapshot.state);
        }
        const resolvedTitle =
          cleanGeminiTitle(message.snapshot.title) ??
          cleanGeminiTitle(sender.tab?.title) ??
          (tabId !== undefined ? tabTitleCache.get(tabId) : undefined);
        if (tabId !== undefined && resolvedTitle) {
          tabTitleCache.set(tabId, resolvedTitle);
        }
        const enrichedSnapshot: TurnSnapshot = {
          ...message.snapshot,
          ...(resolvedTitle ? { title: resolvedTitle } : {}),
          ...(tabId !== undefined
            ? {
                tabId,
                chatId: normalizeChatId(message.snapshot.chatId, tabId),
              }
            : {}),
        };
        wsClient.sendEvent("turn_state_changed", {
          snapshot: enrichedSnapshot,
          ...(message.previousState !== undefined
            ? { previousState: message.previousState }
            : {}),
        });
        sendResponse({ ok: true });
        return false;
      }

      case "castor:sessionObserved": {
        if (tabId !== undefined) {
          tabPool.setTabState(tabId, message.snapshot.state);
        }
        const resolvedTitle =
          cleanGeminiTitle(message.snapshot.title) ??
          cleanGeminiTitle(sender.tab?.title) ??
          (tabId !== undefined ? tabTitleCache.get(tabId) : undefined);
        if (tabId !== undefined && resolvedTitle) {
          tabTitleCache.set(tabId, resolvedTitle);
        }
        const resolvedChatId =
          tabId !== undefined
            ? normalizeChatId(message.snapshot.chatId, tabId)
            : message.snapshot.chatId;
        if (tabId !== undefined && !isPendingChatId(resolvedChatId)) {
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

chrome.tabs.onRemoved.addListener((tabId) => {
  tabTitleCache.delete(tabId);
});

chrome.runtime.onInstalled.addListener(() => {
  wsClient.ensureConnected();
  void tabPool.init();
});

chrome.runtime.onStartup.addListener(() => {
  wsClient.ensureConnected();
  void tabPool.init();
});

void tabPool.init();
wsClient.start();
