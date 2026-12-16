import {
  buildGeminiAppUrl,
  isGeminiChatRoute,
  parseGeminiUrl,
  type RiskGuardSnapshot,
  type SessionObservedReason,
} from "@castor/shared";
import { injectAttachments } from "../dom/attachmentInjector.js";
import {
  captureComposerAttachments,
  clearComposerAttachments,
  countComposerAttachmentChips,
  hasComposerAttachments,
  resetComposerAttachmentCache,
  seedComposerAttachments,
  startComposerAttachmentTracker,
  stopComposerAttachmentTracker,
} from "../dom/composerAttachments.js";
import { extractLatestMarkdown } from "../dom/extractor.js";
import {
  clearCurrentEditor,
  injectAndSendPrompt,
  readCurrentEditorText,
  restoreCurrentEditorText,
} from "../dom/injector.js";
import {
  collectDebugDumpDom,
  findProbeAncestor,
  queryProbe,
} from "../dom/selectors.js";
import {
  CASTOR_ALLOW_UNLOAD_EVENT,
  CASTOR_NETWORK_EVENT,
  CASTOR_RISK_SIGNAL_EVENT,
  CASTOR_SIDEBAR_NETWORK_EVENT,
  type BgToContentMessage,
  type ContentToBgMessage,
  type DraftStatusContentResponse,
  type HandoffNavigationResponse,
  type MainWorldRiskSignalDetail,
  type OpenChatsResponse,
  type QueueActionResponse,
  type QueueAttachmentsResponse,
  type RiskGuardStateResponse,
  type ScrapeSidebarTopResponse,
  type SendPromptContentResponse,
  type SidebarChatItem,
  type SidebarNetworkEventDetail,
  type StreamNetworkEventDetail,
} from "../shared/messages.js";
import { safeSendRuntimeMessage } from "./approval.js";
import { ChatAutoScrollController } from "./autoScroll.js";
import {
  extractSidebarItemInfo,
  scrapeSearchResults,
  scrapeSidebarChats,
  scrapeSidebarTopItems,
} from "./chatFinder.js";
import { CastorDevModeUi } from "./devmodeUi.js";
import { TurnFsmController, getCleanPageTitle } from "./fsm.js";
import {
  doesQueueUpdateMatchPage,
  shouldInterceptEnterToEnqueue,
} from "./queueLogic.js";
import { CastorQueueUi } from "./queueUi.js";

const SIDEBAR_ACTIVE_POLL_MS = 8000;
const SIDEBAR_DOM_DEBOUNCE_MS = 1200;
const SIDEBAR_TOP_LIMIT = 30;
const CASTOR_ISOLATED_SUPERSEDED_EVENT = "castor:isolated-superseded";

declare global {
  interface Window {
    __castorIsolatedInstalled?: boolean;
  }
}

(() => {
  if (window.__castorIsolatedInstalled) {
    return;
  }
  window.__castorIsolatedInstalled = true;

  const instanceId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

  // Evict any zombie listeners left behind by an earlier isolated world before an extension reload.
  try {
    document.dispatchEvent(
      new CustomEvent<{ instanceId: string }>(CASTOR_ISOLATED_SUPERSEDED_EVENT, {
        detail: { instanceId },
      }),
    );
  } catch {
    // Ignore CustomEvent dispatch failures.
  }

  const knownOpenChatIds = new Set<string>();

  let devmodeUi: CastorDevModeUi | null = null;
  let queueUi: CastorQueueUi | null = null;
  let autoScroll: ChatAutoScrollController | null = null;
  let urlWatchTimer: ReturnType<typeof setInterval> | null = null;
  let sidebarSenseTimer: ReturnType<typeof setInterval> | null = null;
  let sidebarDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let titleObserver: MutationObserver | null = null;
  let sidebarObserver: MutationObserver | null = null;
  let observedSidebarEl: Element | null = null;
  let initialSidebarSyncSent = false;
  let lastObservedHref = window.location.href;
  const initialParsed = parseGeminiUrl(lastObservedHref);
  let lastObservedChatId = initialParsed.chatId;
  let lastObservedRoute = initialParsed.route;
  let lastObservedTitle = getCleanPageTitle(lastObservedChatId);
  let enqueueInFlight = false;
  let riskGuardState: RiskGuardSnapshot | null = null;

  let onDocumentClick: ((event: MouseEvent) => void) | null = null;
  let onDocumentKeyDown: ((event: KeyboardEvent) => void) | null = null;
  let onDocumentInput: ((event: Event) => void) | null = null;
  let onVisibilityChange: (() => void) | null = null;
  let onWindowFocus: (() => void) | null = null;
  let onWindowBeforeUnload: ((event: BeforeUnloadEvent) => void) | null = null;
  let onSuperseded: ((event: Event) => void) | null = null;
  let onNetworkEvent: ((event: Event) => void) | null = null;
  let onRiskSignalEvent: ((event: Event) => void) | null = null;
  let onSidebarNetworkEvent: ((event: Event) => void) | null = null;

  function shutdownIsolatedRuntime(): void {
    fsm.stop();
    stopComposerAttachmentTracker();
    autoScroll?.stop();
    autoScroll = null;
    queueUi?.unmount();
    queueUi = null;
    if (urlWatchTimer !== null) {
      clearInterval(urlWatchTimer);
      urlWatchTimer = null;
    }
    if (sidebarSenseTimer !== null) {
      clearInterval(sidebarSenseTimer);
      sidebarSenseTimer = null;
    }
    if (sidebarDebounceTimer !== null) {
      clearTimeout(sidebarDebounceTimer);
      sidebarDebounceTimer = null;
    }
    if (titleObserver) {
      titleObserver.disconnect();
      titleObserver = null;
    }
    if (sidebarObserver) {
      sidebarObserver.disconnect();
      sidebarObserver = null;
      observedSidebarEl = null;
    }
    if (onNetworkEvent) {
      window.removeEventListener(CASTOR_NETWORK_EVENT, onNetworkEvent);
      onNetworkEvent = null;
    }
    if (onRiskSignalEvent) {
      window.removeEventListener(CASTOR_RISK_SIGNAL_EVENT, onRiskSignalEvent);
      onRiskSignalEvent = null;
    }
    if (onSidebarNetworkEvent) {
      window.removeEventListener(
        CASTOR_SIDEBAR_NETWORK_EVENT,
        onSidebarNetworkEvent,
      );
      onSidebarNetworkEvent = null;
    }
    if (onDocumentClick) {
      window.removeEventListener("click", onDocumentClick, true);
      onDocumentClick = null;
    }
    if (onDocumentKeyDown) {
      window.removeEventListener("keydown", onDocumentKeyDown, true);
      onDocumentKeyDown = null;
    }
    if (onDocumentInput) {
      document.removeEventListener("input", onDocumentInput, true);
      onDocumentInput = null;
    }
    if (onVisibilityChange) {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      onVisibilityChange = null;
    }
    if (onWindowFocus) {
      window.removeEventListener("focus", onWindowFocus);
      onWindowFocus = null;
    }
    if (onWindowBeforeUnload) {
      window.removeEventListener("beforeunload", onWindowBeforeUnload);
      onWindowBeforeUnload = null;
    }
    if (onSuperseded) {
      document.removeEventListener(CASTOR_ISOLATED_SUPERSEDED_EVENT, onSuperseded);
      onSuperseded = null;
    }
  }

  onSuperseded = (event: Event): void => {
    const incomingId = (event as CustomEvent<{ instanceId?: string }> | undefined)
      ?.detail?.instanceId;
    if (incomingId && incomingId !== instanceId) {
      shutdownIsolatedRuntime();
    }
  };
  document.addEventListener(CASTOR_ISOLATED_SUPERSEDED_EVENT, onSuperseded);

  function replaceKnownOpenChatIds(openChatIds: string[]): void {
    knownOpenChatIds.clear();
    for (const chatId of openChatIds) {
      knownOpenChatIds.add(chatId);
    }
  }

  function refreshKnownOpenChats(): void {
    void safeSendRuntimeMessage<OpenChatsResponse>(
      { type: "castor:getOpenChats" },
      shutdownIsolatedRuntime,
    ).then((res) => {
      if (res?.openChatIds) {
        replaceKnownOpenChatIds(res.openChatIds);
      }
    });
  }

  function checkSidebarActiveChats(): void {
    if (
      typeof document === "undefined" ||
      document.visibilityState === "hidden"
    ) {
      return;
    }
    const topItems = scrapeSidebarTopItems(SIDEBAR_TOP_LIMIT);
    const activeUnopened = topItems.filter(
      (item) =>
        item.isActive && item.chatId && !knownOpenChatIds.has(item.chatId),
    );
    if (activeUnopened.length > 0) {
      void safeSendRuntimeMessage(
        {
          type: "castor:sidebarActiveChats",
          chats: topItems,
        },
        shutdownIsolatedRuntime,
      );
    }
  }

  function sendSidebarDomSync(reason: "mutation" | "poll" | "initial"): boolean {
    if (
      typeof document === "undefined" ||
      document.visibilityState === "hidden"
    ) {
      return false;
    }
    const chats = scrapeSidebarTopItems(SIDEBAR_TOP_LIMIT);
    if (chats.length === 0) {
      return false;
    }
    void safeSendRuntimeMessage(
      {
        type: "castor:sidebarDomSync",
        chats,
        reason,
        timestamp: Date.now(),
      },
      shutdownIsolatedRuntime,
    );
    return true;
  }

  function scheduleSidebarMutationSync(): void {
    if (sidebarDebounceTimer !== null) {
      clearTimeout(sidebarDebounceTimer);
    }
    sidebarDebounceTimer = setTimeout(() => {
      sidebarDebounceTimer = null;
      sendSidebarDomSync("mutation");
    }, SIDEBAR_DOM_DEBOUNCE_MS);
  }

  function ensureSidebarObserverAttached(): void {
    if (typeof document === "undefined") {
      return;
    }
    const target =
      document.querySelector("conversations-list") ??
      document.querySelector("side-navigation-content");
    if (!target) {
      if (sidebarObserver) {
        sidebarObserver.disconnect();
        sidebarObserver = null;
        observedSidebarEl = null;
      }
      return;
    }
    if (target !== observedSidebarEl) {
      sidebarObserver?.disconnect();
      observedSidebarEl = target;
      sidebarObserver = new MutationObserver(() => {
        scheduleSidebarMutationSync();
      });
      sidebarObserver.observe(target, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true,
      });
    }
    if (!initialSidebarSyncSent && sendSidebarDomSync("initial")) {
      initialSidebarSyncSent = true;
    }
  }

  function emitSessionObserved(reason: SessionObservedReason): void {
    const parsed = parseGeminiUrl(window.location.href);
    if (!parsed.isGemini || !isGeminiChatRoute(parsed.route) || !parsed.chatId) {
      return;
    }
    const snapshot = fsm.getSnapshot();
    void safeSendRuntimeMessage(
      {
        type: "castor:sessionObserved",
        snapshot,
        reason,
      },
      shutdownIsolatedRuntime,
    );
  }

  function checkRouteOrTitleChange(): void {
    const currentHref = window.location.href;
    const parsed = parseGeminiUrl(currentHref);
    const currentChatId = parsed.chatId;
    const currentTitle = getCleanPageTitle(currentChatId);

    if (currentHref !== lastObservedHref) {
      const chatChanged = currentChatId !== lastObservedChatId;
      const routeChanged = parsed.route !== lastObservedRoute;
      lastObservedHref = currentHref;
      lastObservedChatId = currentChatId;
      lastObservedRoute = parsed.route;
      lastObservedTitle = currentTitle;

      if (chatChanged) {
        fsm.handleChatSwitch(currentChatId ?? "pending");
      }
      devmodeUi?.update(fsm.getSnapshot());
      if (chatChanged || routeChanged) {
        resetComposerAttachmentCache();
        syncQueueFromBackground();
      } else {
        syncQueueUiPageState();
      }
      if (parsed.isGemini && isGeminiChatRoute(parsed.route) && currentChatId) {
        emitSessionObserved("switched");
        autoScroll?.forceScrollToBottom("route_change");
      }
      return;
    }

    syncQueueUiPageState();

    if (currentTitle && currentTitle !== lastObservedTitle) {
      lastObservedTitle = currentTitle;
      if (parsed.isGemini && isGeminiChatRoute(parsed.route) && currentChatId) {
        emitSessionObserved("title_updated");
      }
    }
  }

  const fsm = new TurnFsmController(
    (snapshot, previousState) => {
      devmodeUi?.update(snapshot);
      syncQueueUiPageState();
      void safeSendRuntimeMessage(
        {
          type: "castor:turnStateChanged",
          snapshot,
          ...(previousState !== undefined ? { previousState } : {}),
        },
        shutdownIsolatedRuntime,
      );
    },
    {
      onDomActivity: () => {
        checkRouteOrTitleChange();
        autoScroll?.notifyContentActivity();
      },
      defaultInjector: injectAndSendPrompt,
      onAutoContinueTriggered: () => {
        autoScroll?.forceScrollToBottom("auto_continue");
      },
      onReconcileProgress: () => {
        autoScroll?.scrollIfSticky("reconcile");
      },
      onActiveTurnDetached: (context) => {
        void safeSendRuntimeMessage(
          {
            type: "castor:turnDetached",
            context,
          },
          shutdownIsolatedRuntime,
        );
      },
    },
  );

  autoScroll = new ChatAutoScrollController({
    isStreaming: () => fsm.isBusy(),
  });

  function isPageBusyForQueue(): boolean {
    return (
      fsm.isBusy() ||
      Boolean(queryProbe("stopButton", document, { visibleOnly: true }).element)
    );
  }

  function syncQueueUiPageState(): void {
    queueUi?.setPageState({
      isBusy: isPageBusyForQueue(),
      hasDraft:
        readCurrentEditorText().trim().length > 0 || hasComposerAttachments(),
    });
  }

  function applyQueueUpdateIfMatches(
    queue: QueueActionResponse["queue"],
  ): void {
    const currentChatId = parseGeminiUrl(window.location.href).chatId;
    if (doesQueueUpdateMatchPage(queue.chatKey, currentChatId)) {
      queueUi?.setQueue(queue);
    }
  }

  async function enqueuePromptFromComposer(rawText: string): Promise<void> {
    const text = rawText.trim();
    const hasAttachments = hasComposerAttachments();
    if ((!text && !hasAttachments) || enqueueInFlight) {
      return;
    }
    enqueueInFlight = true;
    try {
      const captured = await captureComposerAttachments();
      if (!captured.ok) {
        console.warn(
          "[castor] Failed to capture composer attachments for queue:",
          captured.error,
        );
        return;
      }
      if (!text && captured.attachments.length === 0) {
        return;
      }
      const chatId = parseGeminiUrl(window.location.href).chatId;
      const res = await safeSendRuntimeMessage<QueueActionResponse>(
        {
          type: "castor:queueEnqueue",
          ...(chatId ? { chatId } : {}),
          text,
          ...(captured.attachments.length > 0
            ? { attachments: captured.attachments }
            : {}),
        },
        shutdownIsolatedRuntime,
      );
      if (res?.ok) {
        if (text.length > 0) {
          clearCurrentEditor();
        }
        if (captured.attachments.length > 0) {
          await clearComposerAttachments();
        }
        if (res.queue) {
          applyQueueUpdateIfMatches(res.queue);
        }
        syncQueueUiPageState();
      }
    } finally {
      enqueueInFlight = false;
    }
  }

  async function sendQueueAction(message: ContentToBgMessage): Promise<void> {
    const res = await safeSendRuntimeMessage<QueueActionResponse>(
      message,
      shutdownIsolatedRuntime,
    );
    if (res?.queue) {
      applyQueueUpdateIfMatches(res.queue);
    }
    syncQueueUiPageState();
  }

  async function refillQueueItemToInput(
    itemId: string,
    text: string,
    hasAttachments?: boolean,
  ): Promise<void> {
    const chatId = parseGeminiUrl(window.location.href).chatId;
    if (hasAttachments) {
      const attRes = await safeSendRuntimeMessage<QueueAttachmentsResponse>(
        {
          type: "castor:queueGetAttachments",
          ...(chatId ? { chatId } : {}),
          itemId,
        },
        shutdownIsolatedRuntime,
      );
      if (!attRes?.ok || !attRes.attachments || attRes.attachments.length === 0) {
        return;
      }
      seedComposerAttachments(attRes.attachments);
      const injectRes = await injectAttachments(attRes.attachments);
      if (!injectRes.ok) {
        resetComposerAttachmentCache();
        return;
      }
    }

    if (text.trim().length > 0) {
      const current = readCurrentEditorText();
      const nextText =
        current.trim().length > 0 ? `${current.trimEnd()}\n${text}` : text;
      const restored = await restoreCurrentEditorText(nextText);
      if (!restored) {
        syncQueueUiPageState();
        return;
      }
    }

    await sendQueueAction({
      type: "castor:queueRemove",
      ...(chatId ? { chatId } : {}),
      itemId,
    });
  }

  function syncQueueFromBackground(): void {
    const parsed = parseGeminiUrl(window.location.href);
    if (!parsed.isGemini || !isGeminiChatRoute(parsed.route)) {
      queueUi?.setQueue({
        chatKey: "",
        items: [],
        paused: false,
        updatedAt: Date.now(),
      });
      syncQueueUiPageState();
      return;
    }
    void safeSendRuntimeMessage<QueueActionResponse>(
      {
        type: "castor:queueGet",
        ...(parsed.chatId ? { chatId: parsed.chatId } : {}),
      },
      shutdownIsolatedRuntime,
    ).then((res) => {
      if (res?.ok && res.queue) {
        applyQueueUpdateIfMatches(res.queue);
      }
      syncQueueUiPageState();
    });
  }

  function applyRiskGuardSnapshot(snapshot: RiskGuardSnapshot | null): void {
    riskGuardState = snapshot;
    queueUi?.setRiskGuard(snapshot);
  }

  function syncRiskGuardFromBackground(): void {
    void safeSendRuntimeMessage<RiskGuardStateResponse>(
      { type: "castor:getRiskGuardState" },
      shutdownIsolatedRuntime,
    ).then((res) => {
      if (res?.snapshot) {
        applyRiskGuardSnapshot(res.snapshot);
      }
    });
  }

  devmodeUi = new CastorDevModeUi({
    getSnapshot: () => fsm.getSnapshot(),
    isBusy: () => fsm.isBusy(),
  });

  queueUi = new CastorQueueUi({
    onEnqueueFromInput: () => {
      void enqueuePromptFromComposer(readCurrentEditorText());
    },
    onRemove: (itemId) => {
      const chatId = parseGeminiUrl(window.location.href).chatId;
      void sendQueueAction({
        type: "castor:queueRemove",
        ...(chatId ? { chatId } : {}),
        itemId,
      });
    },
    onMove: (itemId, direction) => {
      const chatId = parseGeminiUrl(window.location.href).chatId;
      void sendQueueAction({
        type: "castor:queueMove",
        ...(chatId ? { chatId } : {}),
        itemId,
        direction,
      });
    },
    onEdit: (itemId, text) => {
      const chatId = parseGeminiUrl(window.location.href).chatId;
      void sendQueueAction({
        type: "castor:queueEdit",
        ...(chatId ? { chatId } : {}),
        itemId,
        text,
      });
    },
    onRefill: (itemId, text, hasAttachments) => {
      void refillQueueItemToInput(itemId, text, hasAttachments);
    },
    onClear: () => {
      const chatId = parseGeminiUrl(window.location.href).chatId;
      void sendQueueAction({
        type: "castor:queueClear",
        ...(chatId ? { chatId } : {}),
      });
    },
    onSetPaused: (paused) => {
      const chatId = parseGeminiUrl(window.location.href).chatId;
      void sendQueueAction({
        type: "castor:queueSetPaused",
        ...(chatId ? { chatId } : {}),
        paused,
      });
    },
    onDispatchNext: () => {
      const chatId = parseGeminiUrl(window.location.href).chatId;
      void sendQueueAction({
        type: "castor:queueDispatchNext",
        ...(chatId ? { chatId } : {}),
      });
    },
  });

  onNetworkEvent = (event: Event): void => {
    const detail = (event as CustomEvent<StreamNetworkEventDetail | undefined>)
      .detail;
    if (!detail || typeof detail.phase !== "string") {
      return;
    }
    fsm.handleNetworkEvent(detail);
    if (
      detail.phase === "ttfb_200" &&
      riskGuardState &&
      riskGuardState.state !== "closed"
    ) {
      const parsed = parseGeminiUrl(window.location.href);
      if (parsed.isGemini && isGeminiChatRoute(parsed.route)) {
        void safeSendRuntimeMessage(
          {
            type: "castor:riskSignal",
            status: detail.status ?? 200,
            url: detail.url,
            transport: detail.transport,
            endpoint: "stream",
          },
          shutdownIsolatedRuntime,
        );
      }
    }
  };
  window.addEventListener(CASTOR_NETWORK_EVENT, onNetworkEvent);

  onRiskSignalEvent = (event: Event): void => {
    if (typeof chrome === "undefined" || !chrome.runtime?.id) {
      shutdownIsolatedRuntime();
      return;
    }
    const detail = (
      event as CustomEvent<MainWorldRiskSignalDetail | undefined>
    ).detail;
    if (
      !detail ||
      typeof detail.status !== "number" ||
      typeof detail.url !== "string"
    ) {
      return;
    }
    void safeSendRuntimeMessage(
      {
        type: "castor:riskSignal",
        status: detail.status,
        url: detail.url,
        ...(detail.transport ? { transport: detail.transport } : {}),
        ...(detail.endpoint ? { endpoint: detail.endpoint } : {}),
      },
      shutdownIsolatedRuntime,
    );
  };
  window.addEventListener(CASTOR_RISK_SIGNAL_EVENT, onRiskSignalEvent);

  onSidebarNetworkEvent = (event: Event): void => {
    if (typeof chrome === "undefined" || !chrome.runtime?.id) {
      shutdownIsolatedRuntime();
      return;
    }
    const detail = (event as CustomEvent<SidebarNetworkEventDetail | undefined>)
      .detail;
    if (!detail || !Array.isArray(detail.chats) || detail.chats.length === 0) {
      return;
    }
    const accountIndex = parseGeminiUrl(window.location.href).accountIndex;
    const chats: SidebarChatItem[] = detail.chats.map((item, idx) => ({
      chatId: item.chatId,
      title: item.title || `Chat ${item.chatId}`,
      url: buildGeminiAppUrl({
        chatId: item.chatId,
        ...(accountIndex !== undefined ? { accountIndex } : {}),
      }),
      index: Number.isFinite(item.order) ? item.order : idx,
      isActive: false,
      ...(item.isPinned !== undefined ? { isPinned: item.isPinned } : {}),
      ...(item.updatedAtMs !== undefined
        ? { updatedAtMs: item.updatedAtMs }
        : {}),
    }));
    void safeSendRuntimeMessage(
      {
        type: "castor:sidebarNetworkSync",
        chats,
        ...(detail.url ? { sourceUrl: detail.url } : {}),
        timestamp: detail.timestamp || Date.now(),
      },
      shutdownIsolatedRuntime,
    );
  };
  window.addEventListener(CASTOR_SIDEBAR_NETWORK_EVENT, onSidebarNetworkEvent);

  const SIDEBAR_AUX_BUTTON_LABEL_RE =
    /more|options|menu|delete|rename|pin|unpin|更多|选项|菜单|删除|重命名|置顶|固定/i;

  const SIDEBAR_AUX_SELECTOR =
    '[data-test-id="actions-menu-button"], conversation-actions-icon, conversation-action-menu, [aria-haspopup="menu"], [role="menu"], [role="menuitem"]';

  function isSidebarAuxiliaryControl(
    target: EventTarget | null,
    navRoot: Element,
    path?: EventTarget[],
  ): boolean {
    const candidates: Element[] = [];
    if (Array.isArray(path)) {
      for (const node of path) {
        if (node === navRoot) {
          break;
        }
        if (node instanceof Element && navRoot.contains(node)) {
          candidates.push(node);
        }
      }
    }
    if (candidates.length === 0 && target instanceof Node) {
      const startEl = target instanceof Element ? target : target.parentElement;
      if (startEl) {
        let cur: Element | null = startEl;
        while (cur && cur !== navRoot) {
          if (navRoot.contains(cur)) {
            candidates.push(cur);
          }
          cur = cur.parentElement;
        }
      }
    }

    for (const el of candidates) {
      try {
        if (el.matches(SIDEBAR_AUX_SELECTOR)) {
          return true;
        }
      } catch {
        // Ignore selector errors.
      }
      if (el.tagName.toUpperCase() === "BUTTON") {
        const label = (
          el.getAttribute("aria-label") ||
          el.getAttribute("mattooltip") ||
          el.getAttribute("title") ||
          el.textContent ||
          ""
        ).trim();
        if (SIDEBAR_AUX_BUTTON_LABEL_RE.test(label)) {
          return true;
        }
      }
    }
    return false;
  }

  function findSidebarNavTarget(event: MouseEvent): Element | null {
    const direct = findProbeAncestor("sidebarNavSwitches", event.target);
    if (direct) {
      return direct;
    }
    if (typeof event.composedPath === "function") {
      for (const node of event.composedPath()) {
        const matched = findProbeAncestor("sidebarNavSwitches", node);
        if (matched) {
          return matched;
        }
      }
    }
    return null;
  }

  // Capture-phase sidebar navigation handoff:
  // If the target chat already has an open tab -> switch to it (preserving browser group).
  // Otherwise (or for New Chat) -> open a new foreground tab in the same browser group.
  onDocumentClick = (event: MouseEvent): void => {
    if (typeof chrome === "undefined" || !chrome.runtime?.id) {
      shutdownIsolatedRuntime();
      return;
    }
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    const navTarget = findSidebarNavTarget(event);
    if (!navTarget) {
      return;
    }
    const path =
      typeof event.composedPath === "function" ? event.composedPath() : undefined;
    if (isSidebarAuxiliaryControl(event.target, navTarget, path)) {
      return;
    }
    const info = extractSidebarItemInfo(navTarget, window.location.href);
    if (!info || (!info.chatId && !info.isNewChat)) {
      return;
    }
    const currentChatId = parseGeminiUrl(window.location.href).chatId;

    if (!info.isNewChat && info.chatId && info.chatId === currentChatId) {
      return;
    }

    const busy = fsm.isBusy();
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    void safeSendRuntimeMessage<HandoffNavigationResponse>(
      {
        type: "castor:handoffNavigation",
        reason: busy ? "busy_demote" : "sidebar_switch",
        ...(info.chatId ? { targetChatId: info.chatId } : {}),
        ...(info.url ? { targetUrl: info.url } : {}),
        ...(info.isNewChat ? { isNewChat: true } : {}),
        ...(currentChatId ? { currentChatId } : {}),
        currentUrl: window.location.href,
      },
      shutdownIsolatedRuntime,
    ).then((res) => {
      if (res?.ok && res.action && res.action !== "noop") {
        return;
      }
      if (info.url) {
        const opened = window.open(info.url, "_blank");
        if (!opened && !busy) {
          window.location.href = info.url;
        }
      }
    });
  };
  window.addEventListener("click", onDocumentClick, true);

  function isEventInInputEditor(event: KeyboardEvent): boolean {
    if (findProbeAncestor("inputEditor", event.target)) {
      return true;
    }
    if (typeof event.composedPath === "function") {
      for (const node of event.composedPath()) {
        if (findProbeAncestor("inputEditor", node)) {
          return true;
        }
      }
    }
    return Boolean(
      typeof document !== "undefined" &&
        document.activeElement &&
        findProbeAncestor("inputEditor", document.activeElement),
    );
  }

  // Capture-phase shortcuts: Demote handoff (Cmd/Ctrl+Shift+O) and Enter-to-queue while busy.
  onDocumentKeyDown = (event: KeyboardEvent): void => {
    if (typeof chrome === "undefined" || !chrome.runtime?.id) {
      shutdownIsolatedRuntime();
      return;
    }
    if (
      fsm.isBusy() &&
      (event.metaKey || event.ctrlKey) &&
      event.shiftKey &&
      event.key.toLowerCase() === "o"
    ) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      const currentChatId = parseGeminiUrl(window.location.href).chatId;
      void safeSendRuntimeMessage<HandoffNavigationResponse>(
        {
          type: "castor:handoffNavigation",
          reason: "busy_demote",
          isNewChat: true,
          ...(currentChatId ? { currentChatId } : {}),
          currentUrl: window.location.href,
        },
        shutdownIsolatedRuntime,
      );
      return;
    }

    const editorText = readCurrentEditorText();
    if (
      shouldInterceptEnterToEnqueue({
        key: event.key,
        shiftKey: event.shiftKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        altKey: event.altKey,
        isComposing: event.isComposing,
        keyCode: event.keyCode,
        isBusy: isPageBusyForQueue(),
        isInInputEditor: isEventInInputEditor(event),
        editorText,
        hasComposerAttachments: hasComposerAttachments(),
      })
    ) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (!enqueueInFlight) {
        void enqueuePromptFromComposer(editorText);
      }
    }
  };
  window.addEventListener("keydown", onDocumentKeyDown, true);

  onDocumentInput = (): void => {
    syncQueueUiPageState();
  };
  document.addEventListener("input", onDocumentInput, true);

  onVisibilityChange = (): void => {
    if (document.visibilityState === "visible") {
      syncQueueFromBackground();
      syncRiskGuardFromBackground();
    }
  };
  document.addEventListener("visibilitychange", onVisibilityChange);

  onWindowFocus = (): void => {
    syncQueueFromBackground();
    syncRiskGuardFromBackground();
  };
  window.addEventListener("focus", onWindowFocus);

  let silentCloseArmed = false;

  // Warn before accidental tab close/navigation unless Castor initiated close or watchdog reload.
  onWindowBeforeUnload = (event: BeforeUnloadEvent): void => {
    if (silentCloseArmed) {
      return;
    }
    if (fsm.isBusy() && !fsm.isInternalReloadPending()) {
      event.preventDefault();
    }
  };
  window.addEventListener("beforeunload", onWindowBeforeUnload);

  fsm.start();
  startComposerAttachmentTracker(() => {
    syncQueueUiPageState();
  });
  autoScroll.start();
  if (
    initialParsed.isGemini &&
    isGeminiChatRoute(initialParsed.route) &&
    initialParsed.chatId
  ) {
    autoScroll.forceScrollToBottom("initial_load");
  }
  devmodeUi.mount();
  queueUi.mount();
  syncQueueFromBackground();
  syncRiskGuardFromBackground();
  emitSessionObserved("discovered");
  refreshKnownOpenChats();

  if (typeof document !== "undefined" && document.head) {
    titleObserver = new MutationObserver(() => {
      checkRouteOrTitleChange();
    });
    titleObserver.observe(document.head, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }

  ensureSidebarObserverAttached();

  window.addEventListener("popstate", () => {
    checkRouteOrTitleChange();
  });
  urlWatchTimer = setInterval(() => {
    checkRouteOrTitleChange();
    ensureSidebarObserverAttached();
  }, 500);
  sidebarSenseTimer = setInterval(() => {
    ensureSidebarObserverAttached();
    checkSidebarActiveChats();
  }, SIDEBAR_ACTIVE_POLL_MS);
  void fsm.reconcileAfterReloadIfNeeded(injectAndSendPrompt);

  if (typeof chrome !== "undefined" && chrome.runtime?.id) {
    chrome.runtime.onMessage.addListener(
      (
        message: BgToContentMessage,
        _sender: chrome.runtime.MessageSender,
        sendResponse: (response: unknown) => void,
      ) => {
        if (!message || typeof message.type !== "string") {
          return false;
        }

        switch (message.type) {
          case "castor:ping": {
            sendResponse({ ok: true, state: fsm.getSnapshot().state });
            return false;
          }

          case "castor:sendPrompt": {
            autoScroll?.forceScrollToBottom("send_prompt");
            void fsm
              .dispatchPromptWithAck(message.prompt, injectAndSendPrompt, {
                ...(message.attachments !== undefined
                  ? { attachments: message.attachments }
                  : {}),
                ...(message.model !== undefined
                  ? { model: message.model }
                  : {}),
              })
              .then((result) => {
                const response: SendPromptContentResponse = result;
                sendResponse(response);
              });
            return true;
          }

          case "castor:dispatchQueuedPrompt": {
            if (isPageBusyForQueue()) {
              const busyResponse: SendPromptContentResponse = {
                ok: false,
                busy: true,
                error: "Page is currently busy",
              };
              sendResponse(busyResponse);
              return false;
            }
            if (countComposerAttachmentChips() > 0) {
              const blockedResponse: SendPromptContentResponse = {
                ok: false,
                busy: false,
                blockedByDraftAttachments: true,
                error: "输入框中有未入队的附件，已暂停自动发送以避免混发",
              };
              sendResponse(blockedResponse);
              return false;
            }
            autoScroll?.forceScrollToBottom("queued_prompt");
            void fsm
              .dispatchPromptWithAck(message.prompt, injectAndSendPrompt, {
                preserveDraft: true,
                ...(message.attachments?.length
                  ? { attachments: message.attachments }
                  : {}),
              })
              .then((result) => {
                const response: SendPromptContentResponse = result;
                sendResponse(response);
              });
            return true;
          }

          case "castor:queueUpdated": {
            applyQueueUpdateIfMatches(message.queue);
            syncQueueUiPageState();
            sendResponse({ ok: true });
            return false;
          }

          case "castor:inspectTurn": {
            const snapshot = fsm.getSnapshot();
            if (message.includeMarkdown) {
              void extractLatestMarkdown().then((extracted) => {
                sendResponse({
                  ...snapshot,
                  markdown: extracted.markdown,
                });
              });
              return true;
            }
            sendResponse(snapshot);
            return false;
          }

          case "castor:extractMarkdown": {
            const parsed = parseGeminiUrl(window.location.href);
            void extractLatestMarkdown(message.messageIndex).then(
              (extracted) => {
                sendResponse({
                  chatId: parsed.chatId ?? "pending",
                  markdown: extracted.markdown,
                  method: extracted.method,
                });
              },
            );
            return true;
          }

          case "castor:scrapeSidebar": {
            const chats = scrapeSidebarChats(message.limit);
            sendResponse({ chats });
            return false;
          }

          case "castor:scrapeSearch": {
            void scrapeSearchResults(message.query, message.limit).then(
              (chats) => {
                sendResponse({ chats });
              },
            );
            return true;
          }

          case "castor:debugDumpDom": {
            sendResponse(collectDebugDumpDom());
            return false;
          }

          case "castor:reconcileDetachedTurn": {
            const parsed = parseGeminiUrl(window.location.href);
            if (parsed.chatId !== message.context.chatId) {
              sendResponse({
                ok: false,
                error: `Tab chatId (${parsed.chatId ?? "pending"}) does not match detached context (${message.context.chatId})`,
              });
              return false;
            }
            void fsm.reconcileDetachedTurn(message.context);
            sendResponse({ ok: true });
            return false;
          }

          case "castor:openChatsSync": {
            replaceKnownOpenChatIds(message.openChatIds);
            sendResponse({ ok: true });
            return false;
          }

          case "castor:getDraftStatus": {
            const response: DraftStatusContentResponse = {
              draftLength: readCurrentEditorText().trim().length,
              attachmentCount: countComposerAttachmentChips(),
              isBusy: fsm.isBusy(),
            };
            sendResponse(response);
            return false;
          }

          case "castor:scrapeSidebarTop": {
            const chats = scrapeSidebarTopItems(
              message.limit ?? SIDEBAR_TOP_LIMIT,
            );
            const response: ScrapeSidebarTopResponse = { chats };
            sendResponse(response);
            return false;
          }

          case "castor:prepareSilentClose": {
            silentCloseArmed = true;
            if (onWindowBeforeUnload) {
              window.removeEventListener("beforeunload", onWindowBeforeUnload);
              onWindowBeforeUnload = null;
            }
            try {
              window.dispatchEvent(new Event(CASTOR_ALLOW_UNLOAD_EVENT));
            } catch {
              // Ignore dispatch errors.
            }
            sendResponse({ ok: true });
            return false;
          }

          case "castor:riskGuardChanged": {
            applyRiskGuardSnapshot(message.snapshot);
            sendResponse({ ok: true });
            return false;
          }

          default:
            return false;
        }
      },
    );
  }
})();
