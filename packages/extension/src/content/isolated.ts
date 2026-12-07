import {
  isGeminiChatRoute,
  parseGeminiUrl,
  type SessionObservedReason,
} from "@castor/shared";
import { extractLatestMarkdown } from "../dom/extractor.js";
import { injectAndSendPrompt } from "../dom/injector.js";
import {
  collectDebugDumpDom,
  findProbeAncestor,
  queryProbe,
} from "../dom/selectors.js";
import {
  CASTOR_ALLOW_UNLOAD_EVENT,
  CASTOR_NETWORK_EVENT,
  type BgToContentMessage,
  type DraftStatusContentResponse,
  type HandoffNavigationResponse,
  type OpenChatsResponse,
  type ScrapeSidebarTopResponse,
  type StreamNetworkEventDetail,
} from "../shared/messages.js";
import { safeSendRuntimeMessage } from "./approval.js";
import {
  extractSidebarItemInfo,
  scrapeSearchResults,
  scrapeSidebarChats,
  scrapeSidebarTopItems,
} from "./chatFinder.js";
import { CastorDevModeUi } from "./devmodeUi.js";
import { TurnFsmController, getCleanPageTitle } from "./fsm.js";

const SIDEBAR_ACTIVE_POLL_MS = 8000;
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
  let urlWatchTimer: ReturnType<typeof setInterval> | null = null;
  let sidebarSenseTimer: ReturnType<typeof setInterval> | null = null;
  let titleObserver: MutationObserver | null = null;
  let lastObservedHref = window.location.href;
  let lastObservedChatId = parseGeminiUrl(lastObservedHref).chatId;
  let lastObservedTitle = getCleanPageTitle(lastObservedChatId);

  let onDocumentClick: ((event: MouseEvent) => void) | null = null;
  let onDocumentKeyDown: ((event: KeyboardEvent) => void) | null = null;
  let onWindowBeforeUnload: ((event: BeforeUnloadEvent) => void) | null = null;
  let onSuperseded: ((event: Event) => void) | null = null;

  function shutdownIsolatedRuntime(): void {
    fsm.stop();
    if (urlWatchTimer !== null) {
      clearInterval(urlWatchTimer);
      urlWatchTimer = null;
    }
    if (sidebarSenseTimer !== null) {
      clearInterval(sidebarSenseTimer);
      sidebarSenseTimer = null;
    }
    if (titleObserver) {
      titleObserver.disconnect();
      titleObserver = null;
    }
    if (onDocumentClick) {
      window.removeEventListener("click", onDocumentClick, true);
      onDocumentClick = null;
    }
    if (onDocumentKeyDown) {
      document.removeEventListener("keydown", onDocumentKeyDown, true);
      onDocumentKeyDown = null;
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
    const topItems = scrapeSidebarTopItems(10);
    const activeUnopened = topItems.filter(
      (item) =>
        item.isActive && item.chatId && !knownOpenChatIds.has(item.chatId),
    );
    if (activeUnopened.length > 0) {
      void safeSendRuntimeMessage(
        {
          type: "castor:sidebarActiveChats",
          chats: activeUnopened,
        },
        shutdownIsolatedRuntime,
      );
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
      lastObservedHref = currentHref;
      lastObservedChatId = currentChatId;
      lastObservedTitle = currentTitle;

      if (chatChanged) {
        fsm.handleChatSwitch(currentChatId ?? "pending");
      }
      devmodeUi?.update(fsm.getSnapshot());
      if (parsed.isGemini && isGeminiChatRoute(parsed.route) && currentChatId) {
        emitSessionObserved("switched");
      }
      return;
    }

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
      onDomActivity: checkRouteOrTitleChange,
      defaultInjector: injectAndSendPrompt,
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

  devmodeUi = new CastorDevModeUi({
    getSnapshot: () => fsm.getSnapshot(),
    isBusy: () => fsm.isBusy(),
  });

  window.addEventListener(CASTOR_NETWORK_EVENT, (event: Event) => {
    const detail = (event as CustomEvent<StreamNetworkEventDetail | undefined>)
      .detail;
    if (!detail || typeof detail.phase !== "string") {
      return;
    }
    fsm.handleNetworkEvent(detail);
  });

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

  // Capture-phase Demote handoff for Gemini New Chat shortcut (Cmd/Ctrl+Shift+O) while busy.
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
    }
  };
  window.addEventListener("keydown", onDocumentKeyDown, true);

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
  devmodeUi.mount();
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

  window.addEventListener("popstate", () => {
    checkRouteOrTitleChange();
  });
  urlWatchTimer = setInterval(() => {
    checkRouteOrTitleChange();
  }, 500);
  sidebarSenseTimer = setInterval(() => {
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
            void fsm
              .dispatchPromptWithAck(message.prompt, injectAndSendPrompt)
              .then((result) => {
                sendResponse(result);
              });
            return true;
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
            const editor = queryProbe("inputEditor", document, {
              visibleOnly: true,
            }).element;
            const rawText =
              editor instanceof HTMLTextAreaElement ||
              editor instanceof HTMLInputElement
                ? editor.value
                : editor instanceof HTMLElement
                  ? editor.innerText || editor.textContent || ""
                  : editor?.textContent || "";
            const response: DraftStatusContentResponse = {
              draftLength: rawText.trim().length,
              isBusy: fsm.isBusy(),
            };
            sendResponse(response);
            return false;
          }

          case "castor:scrapeSidebarTop": {
            const chats = scrapeSidebarTopItems(message.limit ?? 10);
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

          default:
            return false;
        }
      },
    );
  }
})();
