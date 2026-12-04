import { CLIPBOARD_INTERCEPT_TIMEOUT_MS } from "@castor/shared";
import {
  CASTOR_ARM_CLIPBOARD_EVENT,
  CASTOR_CLIPBOARD_CAPTURED_EVENT,
  type ArmClipboardDetail,
  type ClipboardCapturedDetail,
} from "../shared/messages.js";
import { queryAllProbe, queryProbe } from "./selectors.js";

function getElementText(el: Element): string {
  if (el instanceof HTMLElement) {
    return (el.innerText || el.textContent || "").trim();
  }
  return (el.textContent || "").trim();
}

function selectResponseElement(messageIndex?: number): Element | null {
  const responses = queryAllProbe("modelResponses");
  if (responses.elements.length === 0) {
    return null;
  }
  if (messageIndex === undefined) {
    return responses.elements[responses.elements.length - 1] ?? null;
  }
  const resolvedIndex =
    messageIndex < 0
      ? responses.elements.length + messageIndex
      : messageIndex;
  return responses.elements[resolvedIndex] ?? null;
}

export function readPreviewText(messageIndex?: number): string {
  const responseEl = selectResponseElement(messageIndex);
  if (!responseEl) {
    return "";
  }
  const bodyProbe = queryProbe("responseTextBody", responseEl);
  if (bodyProbe.element) {
    const bodyText = getElementText(bodyProbe.element);
    if (bodyText.length > 0) {
      return bodyText;
    }
  }
  return getElementText(responseEl);
}

function findCopyButtonForResponse(responseEl: Element): HTMLElement | null {
  const actionBarProbe = queryProbe("responseActionBar", responseEl);
  if (actionBarProbe.element) {
    const btnProbe = queryProbe("copyButton", actionBarProbe.element, {
      visibleOnly: true,
    });
    if (btnProbe.element instanceof HTMLElement) {
      return btnProbe.element;
    }
  }

  const fallbackProbe = queryProbe("copyButton", responseEl, {
    visibleOnly: true,
  });
  if (fallbackProbe.element instanceof HTMLElement) {
    return fallbackProbe.element;
  }

  // Some Gemini layouts place action bar right after responseEl in the parent container
  const parent = responseEl.parentElement;
  if (parent) {
    const siblingActionBar = queryProbe("responseActionBar", parent);
    if (siblingActionBar.element) {
      const btnProbe = queryProbe("copyButton", siblingActionBar.element, {
        visibleOnly: true,
      });
      if (btnProbe.element instanceof HTMLElement) {
        return btnProbe.element;
      }
    }
  }

  return null;
}

export async function extractLatestMarkdown(messageIndex?: number): Promise<{
  markdown: string;
  method: "clipboard" | "text";
}> {
  const responseEl = selectResponseElement(messageIndex);
  if (!responseEl) {
    return { markdown: "", method: "text" };
  }

  const copyBtn = findCopyButtonForResponse(responseEl);
  if (!copyBtn) {
    return {
      markdown: readPreviewText(messageIndex),
      method: "text",
    };
  }

  const token = crypto.randomUUID();

  return new Promise<{ markdown: string; method: "clipboard" | "text" }>(
    (resolve) => {
      let settled = false;

      const cleanup = () => {
        window.removeEventListener(
          CASTOR_CLIPBOARD_CAPTURED_EVENT,
          onCaptured,
        );
        clearTimeout(timer);
      };

      const onCaptured = (event: Event) => {
        const detail = (event as CustomEvent<ClipboardCapturedDetail | undefined>)
          .detail;
        if (!detail || detail.token !== token) {
          return;
        }
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve({
          markdown: detail.text,
          method: "clipboard",
        });
      };

      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve({
          markdown: readPreviewText(messageIndex),
          method: "text",
        });
      }, CLIPBOARD_INTERCEPT_TIMEOUT_MS);

      window.addEventListener(CASTOR_CLIPBOARD_CAPTURED_EVENT, onCaptured);

      window.dispatchEvent(
        new CustomEvent<ArmClipboardDetail>(CASTOR_ARM_CLIPBOARD_EVENT, {
          detail: {
            token,
            ttlMs: CLIPBOARD_INTERCEPT_TIMEOUT_MS,
          },
        }),
      );

      try {
        copyBtn.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
        copyBtn.click();
      } catch {
        // Timeout handler will resolve with DOM text fallback.
      }
    },
  );
}
