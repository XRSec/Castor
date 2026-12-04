import {
  isGeminiChatRoute,
  parseGeminiUrl,
  type SessionObservedReason,
} from "@castor/shared";
import { extractLatestMarkdown } from "../dom/extractor.js";
import { injectAndSendPrompt } from "../dom/injector.js";
import { collectDebugDumpDom, findProbeAncestor } from "../dom/selectors.js";
import {
  CASTOR_NETWORK_EVENT,
  type BgToContentMessage,
  type StreamNetworkEventDetail,
} from "../shared/messages.js";
import { safeSendRuntimeMessage } from "./approval.js";
import { scrapeSearchResults, scrapeSidebarChats } from "./chatFinder.js";
import { CastorDevModeUi } from "./devmodeUi.js";
import { TurnFsmController, getCleanPageTitle } from "./fsm.js";

const LOCK_TOAST_DURATION_MS = 2600;
const LOCK_TOAST_MESSAGE = "Castor: 当前会话任务进行中，已锁定防切页误触";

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

  let toastEl: HTMLDivElement | null = null;
  let toastHideTimer: ReturnType<typeof setTimeout> | null = null;

  function showLockToast(text: string): void {
    const parent = document.body ?? document.documentElement;
    if (!parent) {
      return;
    }

    if (!toastEl || !toastEl.isConnected) {
      toastEl = document.createElement("div");
      toastEl.id = "castor-nav-lock-toast";
      toastEl.setAttribute("role", "status");
      toastEl.setAttribute("aria-live", "polite");
      Object.assign(toastEl.style, {
        position: "fixed",
        top: "18px",
        left: "50%",
        transform: "translateX(-50%)",
        zIndex: "2147483647",
        padding: "10px 16px",
        borderRadius: "9999px",
        backgroundColor: "rgba(24, 24, 27, 0.92)",
        color: "#f4f4f5",
        fontSize: "13px",
        fontWeight: "500",
        fontFamily:
          'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
        boxShadow: "0 8px 24px rgba(0, 0, 0, 0.25)",
        border: "1px solid rgba(255, 255, 255, 0.14)",
        pointerEvents: "none",
        opacity: "0",
        transition: "opacity 160ms ease",
      });
      parent.appendChild(toastEl);
    }

    toastEl.textContent = text;
    toastEl.style.opacity = "1";

    if (toastHideTimer !== null) {
      clearTimeout(toastHideTimer);
    }
    toastHideTimer = setTimeout(() => {
      toastHideTimer = null;
      if (toastEl && toastEl.isConnected) {
        toastEl.style.opacity = "0";
      }
    }, LOCK_TOAST_DURATION_MS);
  }

  let devmodeUi: CastorDevModeUi | null = null;
  let urlWatchTimer: ReturnType<typeof setInterval> | null = null;
  let titleObserver: MutationObserver | null = null;
  let lastObservedHref = window.location.href;
  let lastObservedChatId = parseGeminiUrl(lastObservedHref).chatId;
  let lastObservedTitle = getCleanPageTitle(lastObservedChatId);

  function shutdownIsolatedRuntime(): void {
    fsm.stop();
    if (urlWatchTimer !== null) {
      clearInterval(urlWatchTimer);
      urlWatchTimer = null;
    }
    if (titleObserver) {
      titleObserver.disconnect();
      titleObserver = null;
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
      devmodeUi?.update();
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

  // Capture-phase sidebar navigation lock while a turn is active.
  document.addEventListener(
    "click",
    (event: MouseEvent) => {
      if (!fsm.isBusy()) {
        return;
      }
      const navTarget = findProbeAncestor("sidebarNavSwitches", event.target);
      if (!navTarget) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      showLockToast(LOCK_TOAST_MESSAGE);
    },
    true,
  );

  fsm.start();
  devmodeUi.mount();
  emitSessionObserved("discovered");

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

          default:
            return false;
        }
      },
    );
  }
})();
