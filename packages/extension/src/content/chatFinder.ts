import {
  isGeminiChatRoute,
  parseGeminiUrl,
  type ChatSummary,
} from "@castor/shared";
import {
  extractSearchResultSnippet,
  queryAllProbe,
  queryProbe,
} from "../dom/selectors.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toAbsoluteUrl(href: string): string {
  try {
    return new URL(href, window.location.origin).toString();
  } catch {
    return href;
  }
}

function collectChatLinksFromElements(
  elements: Element[],
  limit: number,
  includeSnippets: boolean,
): ChatSummary[] {
  const seen = new Set<string>();
  const results: ChatSummary[] = [];

  for (const el of elements) {
    if (!(el instanceof HTMLAnchorElement)) {
      continue;
    }
    const href = el.getAttribute("href");
    if (!href) {
      continue;
    }
    const absUrl = toAbsoluteUrl(href);
    const parsed = parseGeminiUrl(absUrl);
    if (!parsed.isGemini || !isGeminiChatRoute(parsed.route) || !parsed.chatId) {
      continue;
    }
    if (seen.has(parsed.chatId)) {
      continue;
    }
    seen.add(parsed.chatId);

    const rawTitle = (
      el.innerText ||
      el.textContent ||
      el.getAttribute("aria-label") ||
      ""
    )
      .replace(/\s+/g, " ")
      .trim();
    const snippet = includeSnippets
      ? extractSearchResultSnippet(el)
      : undefined;

    results.push({
      chatId: parsed.chatId,
      title: rawTitle || `Chat ${parsed.chatId}`,
      url: parsed.canonicalUrl,
      ...(snippet !== undefined ? { snippet } : {}),
    });

    if (results.length >= limit) {
      break;
    }
  }

  return results;
}

export function scrapeSidebarChats(limit = 20): ChatSummary[] {
  const probe = queryAllProbe("sidebarChatLinks");
  return collectChatLinksFromElements(probe.elements, limit, false);
}

export async function scrapeSearchResults(
  query: string,
  limit = 20,
): Promise<ChatSummary[]> {
  const trimmed = query.trim();
  const inputProbe = queryProbe("searchInput", document, { visibleOnly: true });
  if (
    trimmed.length > 0 &&
    inputProbe.element instanceof HTMLInputElement &&
    inputProbe.element.value.trim() !== trimmed
  ) {
    inputProbe.element.focus();
    inputProbe.element.value = trimmed;
    inputProbe.element.dispatchEvent(
      new InputEvent("input", { bubbles: true, data: trimmed }),
    );
    inputProbe.element.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        code: "Enter",
        keyCode: 13,
        which: 13,
        bubbles: true,
        cancelable: true,
      }),
    );
  }

  const deadline = Date.now() + 3000;
  while (Date.now() <= deadline) {
    const probe = queryAllProbe("searchResults");
    if (probe.elements.length > 0) {
      return collectChatLinksFromElements(probe.elements, limit, true);
    }
    await sleep(150);
  }

  const fallback = queryAllProbe("searchResults");
  return collectChatLinksFromElements(fallback.elements, limit, true);
}
