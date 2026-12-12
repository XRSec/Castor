import {
  buildGeminiAppUrl,
  isGeminiChatRoute,
  parseGeminiUrl,
  type ChatSummary,
} from "@castor/shared";
import {
  PROBE_SELECTORS,
  extractSearchResultSnippet,
  isGeminiAnchor,
  isVisibleElement,
  queryAllProbe,
  queryProbe,
} from "../dom/selectors.js";
import type { SidebarChatItem } from "../shared/messages.js";

export interface ExtractedSidebarItemInfo {
  chatId?: string;
  title: string;
  url?: string;
  isNewChat: boolean;
  isActive: boolean;
  isPinned?: boolean;
}

const BARD_VE_KEY_PAYLOAD_RE =
  /BardVeMetadataKey:\s*["']?([A-Za-z0-9+/_-]+={0,2})/gi;
const BARD_CHAT_ID_RE = /c_([a-f0-9]{12,32})/i;
const HEX_CHAT_ID_RE = /^([a-f0-9]{12,32})$/i;
const SAFE_CHAT_ID_ATTR_RE = /^[a-z0-9_-]{8,64}$/i;
const GENERIC_NON_CHAT_VALUES = new Set([
  "conversation",
  "conversations",
  "new",
  "new-chat",
  "new-chat-button",
  "true",
  "false",
  "null",
  "undefined",
]);
const NEW_CHAT_LABEL_RE = /^(?:new\s+chat|发起新对话|新建对话|新对话)$/i;

const NOISE_TAG_NAMES = new Set([
  "MAT-ICON",
  "SVG",
  "MAT-SPINNER",
  "MAT-PROGRESS-SPINNER",
]);

const TITLE_CHILD_SELECTORS = [
  ".conversation-title",
  '[data-test-id="conversation-title"]',
  ".nav-item-title",
  ".item-title",
  ".chat-title",
  ".title",
] as const;

const ACTIVE_INDICATOR_SELECTORS = [
  "mat-spinner",
  "mat-progress-spinner",
  '[role="progressbar"]',
  '[aria-busy="true"]',
  '[is-streaming="true"]',
  '[data-is-streaming="true"]',
  '[data-generating="true"]',
  '[data-loading="true"]',
  ".loading",
  ".generating",
  ".active-generation",
  ".streaming",
  ".loading-spinner",
  ".spinner",
] as const;

const CONTAINER_PARENT_TAGS = new Set([
  "CONVERSATIONS-LIST",
  "NAV",
  "ASIDE",
  "BODY",
  "HTML",
  "MAIN",
  "UL",
  "OL",
]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getEffectiveCurrentUrl(currentUrl?: string): string | undefined {
  if (currentUrl) {
    return currentUrl;
  }
  if (typeof window !== "undefined" && window.location?.href) {
    return window.location.href;
  }
  return undefined;
}

function getBaseOrigin(currentUrl?: string): string {
  const effective = getEffectiveCurrentUrl(currentUrl);
  if (effective) {
    try {
      return new URL(effective).origin;
    } catch {
      // Ignore invalid currentUrl.
    }
  }
  if (
    typeof window !== "undefined" &&
    window.location?.origin &&
    window.location.origin !== "null"
  ) {
    return window.location.origin;
  }
  return "https://gemini.google.com";
}

function toAbsoluteUrl(href: string, currentUrl?: string): string {
  try {
    return new URL(href, getBaseOrigin(currentUrl)).toString();
  } catch {
    return href;
  }
}

function decodeBase64Payload(rawPayload: string): string | null {
  let normalized = rawPayload.replace(/-/g, "+").replace(/_/g, "/");
  const rem = normalized.length % 4;
  if (rem === 1) {
    return null;
  }
  if (rem > 1) {
    normalized = normalized.padEnd(normalized.length + (4 - rem), "=");
  }
  try {
    if (typeof atob === "function") {
      return atob(normalized);
    }
    const nodeBuffer = (
      globalThis as {
        Buffer?: {
          from(input: string, encoding: string): { toString(enc: string): string };
        };
      }
    ).Buffer;
    if (nodeBuffer) {
      return nodeBuffer.from(normalized, "base64").toString("utf8");
    }
  } catch {
    return null;
  }
  return null;
}

export function decodeBardVeChatId(jslog: string): string | undefined {
  if (!jslog) {
    return undefined;
  }

  BARD_VE_KEY_PAYLOAD_RE.lastIndex = 0;
  for (const match of jslog.matchAll(BARD_VE_KEY_PAYLOAD_RE)) {
    const payload = match[1];
    if (!payload) {
      continue;
    }
    const decoded = decodeBase64Payload(payload);
    if (!decoded) {
      continue;
    }
    const chatMatch = BARD_CHAT_ID_RE.exec(decoded);
    if (chatMatch?.[1]) {
      return chatMatch[1];
    }
  }

  // Fallback for unencoded metadata payloads following BardVeMetadataKey:
  const keyIdx = jslog.indexOf("BardVeMetadataKey:");
  if (keyIdx !== -1) {
    const tail = jslog.slice(keyIdx);
    const segmentEnd = tail.indexOf(";");
    const segment = segmentEnd === -1 ? tail : tail.slice(0, segmentEnd);
    const rawMatch = BARD_CHAT_ID_RE.exec(segment);
    if (rawMatch?.[1]) {
      return rawMatch[1];
    }
  }

  return undefined;
}

function collectAnchors(el: Element): Element[] {
  const anchors: Element[] = [];
  if (el.tagName.toUpperCase() === "A") {
    anchors.push(el);
  }
  try {
    for (const child of el.querySelectorAll("a[href]")) {
      anchors.push(child);
    }
  } catch {
    // Fallback if mock selector engine doesn't support attribute presence selectors.
    for (const child of el.querySelectorAll("a")) {
      if (child.getAttribute("href")) {
        anchors.push(child);
      }
    }
  }
  return anchors;
}

function findFirstGeminiAnchor(
  el: Element,
  currentUrl?: string,
): { anchor: Element; parsed: ReturnType<typeof parseGeminiUrl> } | null {
  for (const anchor of collectAnchors(el)) {
    if (!isGeminiAnchor(anchor)) {
      continue;
    }
    const href = anchor.getAttribute("href");
    if (!href) {
      continue;
    }
    const parsed = parseGeminiUrl(toAbsoluteUrl(href, currentUrl));
    if (parsed.isGemini) {
      return { anchor, parsed };
    }
  }
  return null;
}

function extractChatIdFromElementAttributes(el: Element): string | undefined {
  const explicitAttrNames = [
    "data-chat-id",
    "data-conversation-id",
    "data-session-id",
    "data-id",
  ];
  for (const attr of explicitAttrNames) {
    const raw = el.getAttribute(attr)?.trim();
    if (!raw) {
      continue;
    }
    const prefixed = BARD_CHAT_ID_RE.exec(raw);
    if (prefixed?.[1]) {
      return prefixed[1];
    }
    const hex = HEX_CHAT_ID_RE.exec(raw);
    if (hex?.[1]) {
      return hex[1];
    }
    if (
      (attr === "data-chat-id" || attr === "data-conversation-id") &&
      !GENERIC_NON_CHAT_VALUES.has(raw.toLowerCase()) &&
      SAFE_CHAT_ID_ATTR_RE.test(raw)
    ) {
      return raw.replace(/^c_/i, "");
    }
  }

  const testId = el.getAttribute("data-test-id")?.trim();
  if (testId) {
    const prefixed = BARD_CHAT_ID_RE.exec(testId);
    if (prefixed?.[1]) {
      return prefixed[1];
    }
  }

  // Inspect any other data-* attributes if NamedNodeMap is present.
  const attrs = (el as { attributes?: ArrayLike<Attr> }).attributes;
  if (attrs && typeof attrs.length === "number") {
    for (let i = 0; i < attrs.length; i += 1) {
      const attr = attrs[i];
      if (!attr || !attr.name.startsWith("data-")) {
        continue;
      }
      const match = BARD_CHAT_ID_RE.exec(attr.value);
      if (match?.[1]) {
        return match[1];
      }
    }
  }

  return undefined;
}

function queryDescendantsSafe(el: Element, selector: string): Element[] {
  try {
    return Array.from(el.querySelectorAll(selector));
  } catch {
    return [];
  }
}

export function extractChatIdFromElement(el: Element): string | undefined {
  // 1. Strict Gemini <a href> on element or descendants (rejecting accounts.google.com etc.)
  if (el.tagName.toUpperCase() === "A" && !isGeminiAnchor(el)) {
    return undefined;
  }
  const anchorMatch = findFirstGeminiAnchor(el);
  if (
    anchorMatch &&
    isGeminiChatRoute(anchorMatch.parsed.route) &&
    anchorMatch.parsed.chatId
  ) {
    return anchorMatch.parsed.chatId;
  }

  // 2. data-* attributes on element and descendants
  const directAttrId = extractChatIdFromElementAttributes(el);
  if (directAttrId) {
    return directAttrId;
  }
  for (const attrSel of [
    "[data-chat-id]",
    "[data-conversation-id]",
    "[data-session-id]",
    "[data-id]",
    "[data-test-id]",
  ]) {
    for (const desc of queryDescendantsSafe(el, attrSel)) {
      const descId = extractChatIdFromElementAttributes(desc);
      if (descId) {
        return descId;
      }
    }
  }

  // 3. jslog attribute on element, descendants, or immediate item parent
  const ownJslog = el.getAttribute("jslog");
  if (ownJslog) {
    const id = decodeBardVeChatId(ownJslog);
    if (id) {
      return id;
    }
  }

  for (const desc of queryDescendantsSafe(el, "[jslog]")) {
    const descJslog = desc.getAttribute("jslog");
    if (descJslog) {
      const id = decodeBardVeChatId(descJslog);
      if (id) {
        return id;
      }
    }
  }

  const parent = el.parentElement;
  if (parent && !CONTAINER_PARENT_TAGS.has(parent.tagName.toUpperCase())) {
    const parentJslog = parent.getAttribute("jslog");
    if (parentJslog) {
      const id = decodeBardVeChatId(parentJslog);
      if (id) {
        return id;
      }
    }
  }

  return undefined;
}

function isIndicatorElementVisible(node: Element): boolean {
  if (node.getAttribute("hidden") !== null) {
    return false;
  }
  if (typeof HTMLElement !== "undefined" && node instanceof HTMLElement && node.hidden) {
    return false;
  }
  if (typeof node.closest === "function" && node.closest("[hidden]")) {
    return false;
  }
  const styleAttr = (node.getAttribute("style") ?? "").toLowerCase();
  if (
    /display\s*:\s*none/.test(styleAttr) ||
    /visibility\s*:\s*hidden/.test(styleAttr)
  ) {
    return false;
  }
  if (
    node.isConnected &&
    typeof window !== "undefined" &&
    typeof window.getComputedStyle === "function"
  ) {
    return isVisibleElement(node);
  }
  return true;
}

function matchesSimpleIndicatorSelector(
  el: Element,
  selector: string,
): boolean {
  if (typeof el.matches === "function") {
    try {
      return el.matches(selector);
    } catch {
      // Fall through to attribute/class checks.
    }
  }
  const tag = el.tagName.toLowerCase();
  if (selector === tag) {
    return true;
  }
  if (selector.startsWith(".")) {
    const cls = selector.slice(1);
    const className =
      el.getAttribute("class") ??
      (typeof (el as { className?: unknown }).className === "string"
        ? (el as { className: string }).className
        : "");
    return className.split(/\s+/).includes(cls);
  }
  const attrMatch = /^\[([a-z0-9-]+)="([^"]+)"\]$/i.exec(selector);
  if (attrMatch?.[1] && attrMatch[2] !== undefined) {
    return el.getAttribute(attrMatch[1]) === attrMatch[2];
  }
  return false;
}

export function isSidebarItemActive(el: Element): boolean {
  for (const selector of ACTIVE_INDICATOR_SELECTORS) {
    if (
      matchesSimpleIndicatorSelector(el, selector) &&
      isIndicatorElementVisible(el)
    ) {
      return true;
    }
    for (const desc of queryDescendantsSafe(el, selector)) {
      if (isIndicatorElementVisible(desc)) {
        return true;
      }
    }
  }
  return false;
}

const PIN_TOKEN_RE = /(?:^|[^a-z])pin(?:ned)?(?:[^a-z]|$)/i;
const PIN_ICON_NAME_RE = /(?:^|[^a-z])(?:pin(?:ned)?|keep)(?:[^a-z]|$)/i;
const PINNED_LABEL_RE = /(?:^|[^a-z])pinned(?:[^a-z]|$)|置顶|固定/i;
const PIN_BADGE_LABEL_RE = /(?:^|[^a-z])pin(?:ned)?(?:[^a-z]|$)|置顶|固定/i;
const PIN_ACTION_MENU_LABEL_RE = /more|options|menu|更多|选项|菜单/i;

function getElementClassString(el: Element): string {
  return (
    el.getAttribute("class") ??
    (typeof (el as { className?: unknown }).className === "string"
      ? (el as { className: string }).className
      : "")
  );
}

function isPinActionMenuElement(node: Element): boolean {
  const tag = node.tagName.toUpperCase();
  if (tag === "CONVERSATION-ACTIONS-ICON" || tag === "CONVERSATION-ACTION-MENU") {
    return true;
  }
  const testId = node.getAttribute("data-test-id") ?? "";
  if (testId === "actions-menu-button" || /action.*menu|menu.*button/i.test(testId)) {
    return true;
  }
  const role = node.getAttribute("role");
  if (role === "menu" || role === "menuitem" || node.getAttribute("aria-haspopup") === "menu") {
    return true;
  }
  const classes = getElementClassString(node).split(/\s+/);
  if (classes.includes("menu-button") || classes.includes("action-menu")) {
    return true;
  }
  if (tag === "BUTTON") {
    const label = `${node.getAttribute("aria-label") ?? ""} ${node.getAttribute("mattooltip") ?? ""} ${node.getAttribute("title") ?? ""}`;
    if (PIN_ACTION_MENU_LABEL_RE.test(label)) {
      return true;
    }
  }
  return false;
}

function hasPinnedSectionAncestor(el: Element): boolean {
  let cur = el.parentElement;
  while (cur) {
    const tag = cur.tagName.toUpperCase();
    if (tag === "BODY" || tag === "HTML") {
      break;
    }
    const testId = cur.getAttribute("data-test-id") ?? "";
    const cls = getElementClassString(cur);
    const aria = cur.getAttribute("aria-label") ?? "";
    if (
      PINNED_LABEL_RE.test(testId) ||
      PINNED_LABEL_RE.test(cls) ||
      PINNED_LABEL_RE.test(aria)
    ) {
      return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

function isVisiblePinNode(node: Element, isRoot: boolean): boolean {
  if (node.getAttribute("data-pinned") === "true") {
    return true;
  }
  const fontIcon = (node.getAttribute("fonticon") ?? "").trim().toLowerCase();
  if (fontIcon === "push_pin" || fontIcon === "keep") {
    return true;
  }
  const matIconName = node.getAttribute("data-mat-icon-name") ?? "";
  if (PIN_ICON_NAME_RE.test(matIconName)) {
    return true;
  }
  if (node.tagName.toUpperCase() === "MAT-ICON") {
    const iconText = (node.textContent ?? "").trim().toLowerCase();
    if (iconText === "push_pin" || iconText === "keep") {
      return true;
    }
  }
  const testId = node.getAttribute("data-test-id") ?? "";
  if (testId && PIN_TOKEN_RE.test(testId)) {
    return true;
  }
  const cls = getElementClassString(node);
  const labelText = `${node.getAttribute("aria-label") ?? ""} ${node.getAttribute("mattooltip") ?? ""} ${node.getAttribute("title") ?? ""}`;
  if (PINNED_LABEL_RE.test(labelText)) {
    return true;
  }
  const looksLikeBadge =
    !isRoot &&
    (node.tagName.toUpperCase() === "MAT-ICON" ||
      /\b(?:badge|pin|icon)\b/i.test(cls));
  if (looksLikeBadge && PIN_BADGE_LABEL_RE.test(labelText)) {
    return true;
  }
  return false;
}

function hasVisiblePinDescendant(node: Element, isRoot: boolean): boolean {
  if (!isRoot && isPinActionMenuElement(node)) {
    return false;
  }
  if (!isIndicatorElementVisible(node)) {
    return false;
  }
  if (isVisiblePinNode(node, isRoot)) {
    return true;
  }
  const children = (node as { children?: ArrayLike<Element> }).children;
  if (!children) {
    return false;
  }
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (child && hasVisiblePinDescendant(child, false)) {
      return true;
    }
  }
  return false;
}

export function isSidebarItemPinned(el: Element): boolean {
  if (!isIndicatorElementVisible(el)) {
    return false;
  }
  if (hasPinnedSectionAncestor(el)) {
    return true;
  }
  return hasVisiblePinDescendant(el, true);
}

function isNoiseElement(el: Element): boolean {
  if (NOISE_TAG_NAMES.has(el.tagName.toUpperCase())) {
    return true;
  }
  if (el.getAttribute("role") === "progressbar") {
    return true;
  }
  if (el.getAttribute("data-test-id") === "actions-menu-button") {
    return true;
  }
  const className =
    el.getAttribute("class") ??
    (typeof (el as { className?: unknown }).className === "string"
      ? (el as { className: string }).className
      : "");
  const classes = className.split(/\s+/).filter(Boolean);
  if (
    classes.includes("mat-icon") ||
    classes.includes("badge") ||
    classes.includes("pill") ||
    classes.includes("menu-button")
  ) {
    return true;
  }
  if (el.tagName.toUpperCase() === "BUTTON") {
    const aria = el.getAttribute("aria-label") ?? "";
    if (/more|options|menu|更多|选项/i.test(aria)) {
      return true;
    }
  }
  return false;
}

function collectCleanTextFromNode(node: Node): string {
  // Text node (nodeType === 3)
  if (node.nodeType === 3) {
    return node.textContent ?? "";
  }
  // Element node (nodeType === 1) or generic mock node with children
  if (node.nodeType === 1 || (node as { tagName?: string }).tagName) {
    const el = node as Element;
    if (isNoiseElement(el)) {
      return "";
    }
    const childNodes = (
      el as { childNodes?: ArrayLike<Node>; children?: ArrayLike<Element> }
    ).childNodes;
    if (childNodes && childNodes.length > 0) {
      const parts: string[] = [];
      for (let i = 0; i < childNodes.length; i += 1) {
        const child = childNodes[i];
        if (child) {
          const text = collectCleanTextFromNode(child);
          if (text) {
            parts.push(text);
          }
        }
      }
      return parts.join(" ");
    }
    const children = (el as { children?: ArrayLike<Element> }).children;
    if (children && children.length > 0) {
      const parts: string[] = [];
      for (let i = 0; i < children.length; i += 1) {
        const child = children[i];
        if (child) {
          const text = collectCleanTextFromNode(child);
          if (text) {
            parts.push(text);
          }
        }
      }
      const joined = parts.join(" ").trim();
      if (joined) {
        return joined;
      }
    }
    return (
      (typeof HTMLElement !== "undefined" && el instanceof HTMLElement
        ? el.innerText
        : el.textContent) ?? ""
    );
  }
  return node.textContent ?? "";
}

function extractCleanTitle(el: Element): string {
  for (const selector of TITLE_CHILD_SELECTORS) {
    for (const candidate of queryDescendantsSafe(el, selector)) {
      if (isNoiseElement(candidate)) {
        continue;
      }
      const text = collectCleanTextFromNode(candidate)
        .replace(/\s+/g, " ")
        .trim();
      if (text) {
        return text;
      }
    }
  }

  const collected = collectCleanTextFromNode(el)
    .replace(/\s+/g, " ")
    .trim();
  if (collected) {
    return collected;
  }

  const rawText = (
    (typeof HTMLElement !== "undefined" && el instanceof HTMLElement
      ? el.innerText
      : el.textContent) ||
    el.getAttribute("aria-label") ||
    el.getAttribute("title") ||
    ""
  )
    .replace(/\s+/g, " ")
    .trim();
  if (rawText) {
    return rawText;
  }

  for (const anchor of collectAnchors(el)) {
    const anchorLabel = (
      anchor.getAttribute("aria-label") ||
      anchor.getAttribute("title") ||
      ""
    )
      .replace(/\s+/g, " ")
      .trim();
    if (anchorLabel) {
      return anchorLabel;
    }
  }

  return "";
}

export function extractSidebarItemInfo(
  el: Element,
  currentUrl?: string,
): ExtractedSidebarItemInfo | null {
  if (el.tagName.toUpperCase() === "A" && !isGeminiAnchor(el)) {
    return null;
  }

  const effectiveUrl = getEffectiveCurrentUrl(currentUrl);
  const currentParsed = effectiveUrl
    ? parseGeminiUrl(effectiveUrl)
    : undefined;
  const accountIndex = currentParsed?.isGemini
    ? currentParsed.accountIndex
    : undefined;

  const anchorMatch = findFirstGeminiAnchor(el, effectiveUrl);
  const chatId = extractChatIdFromElement(el);
  const title = extractCleanTitle(el);
  const ariaLabel = (el.getAttribute("aria-label") ?? "")
    .replace(/\s+/g, " ")
    .trim();

  const hasNewChatAttr =
    el.getAttribute("data-test-id") === "new-chat-button" ||
    queryDescendantsSafe(el, '[data-test-id="new-chat-button"]').length > 0;
  const hasNewChatHref = Boolean(
    anchorMatch &&
      isGeminiChatRoute(anchorMatch.parsed.route) &&
      !anchorMatch.parsed.chatId,
  );
  const hasNewChatLabel =
    NEW_CHAT_LABEL_RE.test(title) || NEW_CHAT_LABEL_RE.test(ariaLabel);
  const isNewChat = !chatId && (hasNewChatAttr || hasNewChatHref || hasNewChatLabel);

  if (!chatId && !isNewChat && !title) {
    return null;
  }

  let url: string | undefined;
  if (anchorMatch) {
    url = anchorMatch.parsed.canonicalUrl;
  } else if (chatId) {
    url = buildGeminiAppUrl({
      chatId,
      ...(accountIndex !== undefined ? { accountIndex } : {}),
    });
  } else if (isNewChat) {
    url = buildGeminiAppUrl(
      accountIndex !== undefined ? { accountIndex } : undefined,
    );
  }

  const isActive = isSidebarItemActive(el);
  const isPinned = isSidebarItemPinned(el);

  return {
    ...(chatId !== undefined ? { chatId } : {}),
    title,
    ...(url !== undefined ? { url } : {}),
    isNewChat,
    isActive,
    isPinned,
  };
}

function collectSidebarTopItemsFromElements(
  elements: Element[],
  limit: number,
  currentUrl?: string,
): SidebarChatItem[] {
  const seen = new Set<string>();
  const items: SidebarChatItem[] = [];

  for (const el of elements) {
    const info = extractSidebarItemInfo(el, currentUrl);
    if (!info || !info.chatId || info.isNewChat) {
      continue;
    }
    if (seen.has(info.chatId)) {
      continue;
    }
    seen.add(info.chatId);

    items.push({
      chatId: info.chatId,
      title: info.title || `Chat ${info.chatId}`,
      url: info.url ?? buildGeminiAppUrl({ chatId: info.chatId }),
      index: items.length,
      isActive: info.isActive,
      ...(info.isPinned !== undefined ? { isPinned: info.isPinned } : {}),
    });

    if (items.length >= limit) {
      break;
    }
  }

  return items;
}

export function scrapeSidebarTopItems(limit = 30): SidebarChatItem[] {
  if (limit <= 0) {
    return [];
  }
  const currentUrl = getEffectiveCurrentUrl();
  const primary = queryAllProbe("sidebarChatLinks");
  const primaryItems = collectSidebarTopItemsFromElements(
    primary.elements,
    limit,
    currentUrl,
  );
  if (primaryItems.length > 0) {
    return primaryItems;
  }

  // If the first matched probe strategy contained only non-chat items (e.g., a menu item
  // without chatId), check remaining fallback strategies so we don't miss real chat items.
  for (const strategy of PROBE_SELECTORS.sidebarChatLinks) {
    if (strategy === primary.strategy) {
      continue;
    }
    let matches: Element[] = [];
    try {
      matches = Array.from(document.querySelectorAll(strategy));
    } catch {
      continue;
    }
    const filtered = matches.filter((el) =>
      el.tagName.toUpperCase() === "A" ? isGeminiAnchor(el) : true,
    );
    if (filtered.length === 0) {
      continue;
    }
    const items = collectSidebarTopItemsFromElements(
      filtered,
      limit,
      currentUrl,
    );
    if (items.length > 0) {
      return items;
    }
  }

  return [];
}

export function scrapeSidebarChats(limit = 30): ChatSummary[] {
  return scrapeSidebarTopItems(limit).map((item) => ({
    chatId: item.chatId,
    title: item.title,
    url: item.url,
    isActiveInSidebar: item.isActive,
    sidebarIndex: item.index,
  }));
}

function collectSearchResultsFromElements(
  elements: Element[],
  limit: number,
): ChatSummary[] {
  const seen = new Set<string>();
  const results: ChatSummary[] = [];

  for (const el of elements) {
    if (el.tagName.toUpperCase() === "A" && !isGeminiAnchor(el)) {
      continue;
    }
    const info = extractSidebarItemInfo(el);
    if (!info || !info.chatId || info.isNewChat) {
      continue;
    }
    if (seen.has(info.chatId)) {
      continue;
    }
    seen.add(info.chatId);

    const snippet = extractSearchResultSnippet(el);
    results.push({
      chatId: info.chatId,
      title: info.title || `Chat ${info.chatId}`,
      url: info.url ?? buildGeminiAppUrl({ chatId: info.chatId }),
      ...(snippet !== undefined ? { snippet } : {}),
    });

    if (results.length >= limit) {
      break;
    }
  }

  return results;
}

export async function scrapeSearchResults(
  query: string,
  limit = 20,
): Promise<ChatSummary[]> {
  if (limit <= 0) {
    return [];
  }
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
      return collectSearchResultsFromElements(probe.elements, limit);
    }
    await sleep(150);
  }

  const fallback = queryAllProbe("searchResults");
  return collectSearchResultsFromElements(fallback.elements, limit);
}
