import { CLIPBOARD_INTERCEPT_TIMEOUT_MS } from "@castor/shared";
import {
  CASTOR_ARM_CLIPBOARD_EVENT,
  CASTOR_CLIPBOARD_CAPTURED_EVENT,
  type ArmClipboardDetail,
  type ClipboardCapturedDetail,
} from "../shared/messages.js";
import { PROBE_SELECTORS, queryAllProbe, queryProbe } from "./selectors.js";

const THOUGHT_CONTAINER_SELECTORS = [
  "model-thoughts",
  '[data-test-id*="thought"]',
  ".thoughts-container",
  ".thought-container",
  ".model-thoughts",
] as const;

const THOUGHT_CLASS_NAMES = new Set([
  "thoughts-container",
  "thought-container",
  "model-thoughts",
]);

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

function isThoughtContainerElement(el: Element): boolean {
  if (el.tagName.toUpperCase() === "MODEL-THOUGHTS") {
    return true;
  }
  const testId = el.getAttribute("data-test-id");
  if (testId && testId.toLowerCase().includes("thought")) {
    return true;
  }
  const classAttr = el.getAttribute("class");
  if (classAttr) {
    for (const token of classAttr.split(/\s+/)) {
      if (THOUGHT_CLASS_NAMES.has(token)) {
        return true;
      }
    }
  }
  if (typeof el.matches === "function") {
    for (const selector of THOUGHT_CONTAINER_SELECTORS) {
      try {
        if (el.matches(selector)) {
          return true;
        }
      } catch {
        // Ignore unsupported selector syntax in lightweight DOM mocks.
      }
    }
  }
  return false;
}

function isInsideThoughtContainer(el: Element, boundary: Element): boolean {
  if (typeof el.closest === "function") {
    for (const selector of THOUGHT_CONTAINER_SELECTORS) {
      try {
        const matched = el.closest(selector);
        if (matched && (matched === el || containsDescendant(boundary, matched))) {
          return true;
        }
      } catch {
        // Ignore unsupported selector syntax.
      }
    }
  }

  let cur: Element | null = el;
  while (cur) {
    if (isThoughtContainerElement(cur)) {
      return true;
    }
    if (cur === boundary) {
      break;
    }
    cur = cur.parentElement;
  }
  return false;
}

function containsDescendant(ancestor: Element, candidate: Element): boolean {
  if (ancestor === candidate) {
    return false;
  }
  if (typeof ancestor.contains === "function") {
    return ancestor.contains(candidate);
  }
  let cur: Element | null = candidate.parentElement;
  while (cur) {
    if (cur === ancestor) {
      return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

function hasThoughtContainer(root: Element): boolean {
  for (const selector of THOUGHT_CONTAINER_SELECTORS) {
    try {
      if (root.querySelectorAll(selector).length > 0) {
        return true;
      }
    } catch {
      // Ignore unsupported selector syntax.
    }
  }
  const children = Array.from(root.children ?? []);
  for (const child of children) {
    if (isThoughtContainerElement(child) || hasThoughtContainer(child)) {
      return true;
    }
  }
  return false;
}

function collectNonThoughtText(node: Node, out: string[]): void {
  if (node.nodeType === 3) {
    const text = (node.textContent || "").trim();
    if (text.length > 0) {
      out.push(text);
    }
    return;
  }
  const el = node as Element;
  if (typeof el.tagName !== "string") {
    return;
  }
  if (isThoughtContainerElement(el)) {
    return;
  }
  if (!hasThoughtContainer(el)) {
    const text = getElementText(el);
    if (text.length > 0) {
      out.push(text);
    }
    return;
  }
  const childNodes = el.childNodes;
  if (childNodes && childNodes.length > 0) {
    for (const child of Array.from(childNodes)) {
      collectNonThoughtText(child, out);
    }
    return;
  }
  for (const child of Array.from(el.children ?? [])) {
    collectNonThoughtText(child, out);
  }
}

function extractNonThoughtText(responseEl: Element): string {
  if (!hasThoughtContainer(responseEl)) {
    return getElementText(responseEl);
  }
  const parts: string[] = [];
  const childNodes = responseEl.childNodes;
  if (childNodes && childNodes.length > 0) {
    for (const child of Array.from(childNodes)) {
      collectNonThoughtText(child, parts);
    }
  } else {
    for (const child of Array.from(responseEl.children ?? [])) {
      collectNonThoughtText(child, parts);
    }
  }
  return parts.join("\n\n");
}

export function readPreviewText(messageIndex?: number): string {
  const responseEl = selectResponseElement(messageIndex);
  if (!responseEl) {
    return "";
  }

  for (const strategy of PROBE_SELECTORS.responseTextBody) {
    let matches: Element[] = [];
    try {
      matches = Array.from(responseEl.querySelectorAll(strategy));
    } catch {
      continue;
    }
    const nonThought = matches.filter(
      (el) => !isInsideThoughtContainer(el, responseEl),
    );
    if (nonThought.length === 0) {
      continue;
    }

    const deduplicated = nonThought.filter(
      (el) =>
        !nonThought.some(
          (other) => other !== el && containsDescendant(el, other),
        ),
    );
    const parts = deduplicated
      .map(getElementText)
      .filter((text) => text.length > 0);
    if (parts.length > 0) {
      return parts.join("\n\n");
    }
  }

  return extractNonThoughtText(responseEl);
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
