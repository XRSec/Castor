import type { DebugDumpDomProbe, DebugDumpDomResult } from "@castor/shared";

export type ProbeName =
  | "inputEditor"
  | "sendButton"
  | "stopButton"
  | "userQueries"
  | "modelResponses"
  | "responseTextBody"
  | "responseActionBar"
  | "responseFooterComplete"
  | "copyButton"
  | "streamingIndicator"
  | "toolExecutionCard"
  | "approvalCard"
  | "approvalAllowButton"
  | "errorBanner"
  | "sidebarChatLinks"
  | "sidebarNavSwitches"
  | "searchInput"
  | "searchResults"
  | "chatScrollContainer"
  | "backToBottomButton"
  | "fileInput"
  | "attachmentDropZone"
  | "attachmentPreviewContainer"
  | "attachmentChip"
  | "modelSwitcherButton"
  | "modelSwitcherMenuOption";

export const PROBE_SELECTORS: Record<ProbeName, readonly string[]> = {
  inputEditor: [
    'rich-textarea [contenteditable="true"]',
    'div[role="textbox"][contenteditable="true"]',
    'div.ql-editor[contenteditable="true"]',
    'textarea[aria-label*="prompt" i]',
    "rich-textarea",
  ],
  sendButton: [
    'button[aria-label*="Send" i]',
    'button[data-test-id="send-button"]',
    "button.send-button",
    'button[mattooltip*="Send" i]',
    'button[aria-label*="Submit" i]',
    'button[aria-label*="发送" i]',
    'button[aria-label*="提交" i]',
    'button:has(mat-icon[fonticon="send"])',
    'button:has(mat-icon[data-mat-icon-name="send"])',
  ],
  stopButton: [
    'button[aria-label*="Stop" i]',
    'button[data-test-id="stop-button"]',
    "button.stop-button",
    'button[mattooltip*="Stop" i]',
    'button[aria-label*="停止" i]',
    'button:has(mat-icon[fonticon="stop"])',
    'button:has(mat-icon[data-mat-icon-name="stop"])',
    'button:has(mat-icon[fonticon="stop_circle"])',
  ],
  userQueries: [
    "user-query",
    '[data-message-author-role="user"]',
    ".user-query-container",
    ".query-text",
    "user-query-content",
  ],
  modelResponses: [
    "model-response",
    '[data-message-author-role="model"]',
    ".model-response-text",
    "message-content",
  ],
  responseTextBody: [
    ".markdown",
    "message-content .markdown-main-panel",
    "message-content",
    ".model-response-text",
    ".response-content",
  ],
  responseActionBar: [
    ".response-footer",
    ".actions-container",
    "message-actions",
    '[data-test-id="message-actions"]',
    ".model-response-actions",
  ],
  responseFooterComplete: [
    ".response-footer.complete",
    "message-actions.complete",
    '[data-test-id="message-actions"].complete',
  ],
  copyButton: [
    'button[aria-label*="Copy" i]',
    'button[data-test-id="copy-button"]',
    'button[mattooltip*="Copy" i]',
    "copy-button button",
    'button[aria-label*="复制" i]',
  ],
  streamingIndicator: [
    'model-response .markdown[aria-busy="true"]',
    'model-response mat-progress-spinner:not([data-test-id="loading-content-spinner"])',
    'response-container mat-progress-spinner:not([data-test-id="loading-content-spinner"])',
    'bard-avatar[is-streaming="true"]',
    "bard-avatar mat-progress-spinner",
    '[data-is-streaming="true"]',
    ".response-streaming",
    "model-response .loading-spinner",
  ],
  toolExecutionCard: [
    "tool-call-card",
    '[data-test-id="tool-execution"]',
    ".tool-execution-card",
    ".mcp-tool-call",
    '[data-tool-status="running"]',
    "expansion-panel[data-tool-call]",
    "action-card:has(mat-progress-spinner)",
    'action-card[data-tool-status="running"]',
  ],
  approvalCard: [
    '[data-test-id="tool-approval-card"]',
    "tool-approval-card",
    ".tool-approval-card",
    ".mcp-approval-card",
    "[data-mcp-approval]",
    "action-card:has(button)",
    ".attachment-container.action-card:has(button)",
    'div[role="alertdialog"]',
    'div[role="dialog"][aria-label*="tool" i]',
    'div[role="dialog"]:has(button)',
    'div[role="region"]:has(button)',
    "mat-card:has(button)",
  ],
  approvalAllowButton: [
    'button[data-test-id="approve-tool-button"]',
    'button[data-test-id="allow-button"]',
    'button[aria-label*="Allow" i]',
    'button[aria-label*="Approve" i]',
    'button[aria-label="Run" i]',
    'button[aria-label^="Run " i]',
    'button[aria-label*="允许" i]',
  ],
  errorBanner: [
    '[role="alert"]',
    ".error-banner",
    '[data-test-id="error-banner"]',
    ".error-message",
    "model-response .error",
  ],
  sidebarChatLinks: [
    "conversations-list gem-nav-list-item",
    'conversations-list [data-test-id="conversation"]',
    'conversations-list a[href*="/app/"]',
    'conversations-list a[href*="/devmode/"]',
    'nav a[href*="/app/"]',
    'aside a[href*="/app/"]',
    'nav a[href*="/devmode/"]',
    'aside a[href*="/devmode/"]',
    'a[href*="/app/"]',
    'a[href*="/devmode/"]',
  ],
  sidebarNavSwitches: [
    "conversations-list gem-nav-list-item",
    "gem-nav-list-item[data-conversation-id]",
    'conversations-list [data-test-id="conversation"]',
    'conversations-list a[href*="/app/"]',
    'conversations-list a[href*="/devmode/"]',
    'nav a[href*="/app"]',
    'aside a[href*="/app"]',
    'mat-sidenav a[href*="/app"]',
    'side-navigation-content a[href*="/app"]',
    'conversations-list a[href*="/app"]',
    'conversations-list [role="button"]',
    "conversations-list button",
    '[data-test-id="conversation"]',
    '[data-test-id="new-chat-button"]',
    "side-nav-action-button",
    'button[aria-label*="New chat" i]',
    'button[aria-label*="新对话" i]',
    'a[aria-label*="New chat" i]',
    'a[aria-label*="新对话" i]',
    'nav [role="listitem"]',
    'aside [role="listitem"]',
    'side-navigation-content [role="listitem"]',
    'nav [role="button"][tabindex]',
    'aside [role="button"][tabindex]',
    'bard-sidenav a[href*="/app"]',
  ],
  searchInput: [
    'input[type="search"]',
    'input[aria-label*="Search" i]',
    'input[placeholder*="Search" i]',
    'input[aria-label*="搜索" i]',
  ],
  searchResults: [
    'search-results a[href*="/app/"]',
    '[data-test-id="search-result"] a[href*="/app/"]',
    '.search-results a[href*="/app/"]',
    'main a[href*="/app/"]',
  ],
  chatScrollContainer: [
    "chat-window-content infinite-scroller",
    "infinite-scroller.chat-history",
    '[data-test-id="chat-history-container"]',
  ],
  backToBottomButton: [
    "back-to-bottom-fab button",
    "back-to-bottom-fab",
    'button[aria-label*="Scroll to bottom" i]',
    'button[aria-label*="Back to bottom" i]',
    'button[aria-label*="回到底部" i]',
    'button[aria-label*="滚到底部" i]',
  ],
  fileInput: [
    'images-files-uploader input[type="file"].hidden-file-input',
    'images-files-uploader input[type="file"]',
    'uploader:not(drive-uploader) input[type="file"]',
    'uploader input[type="file"]',
    'input-area-v2 input[type="file"]',
    'input[type="file"]',
  ],
  attachmentDropZone: [
    "input-area-v2",
    ".input-area-container",
    "input-container",
    ".text-input-field",
    "rich-textarea",
  ],
  attachmentPreviewContainer: [
    "uploader-file-preview-container",
    ".file-preview-container-wrapper",
    "input-area-v2 uploader",
  ],
  attachmentChip: [
    "input-area-v2 uploader-file-preview",
    "uploader-file-preview",
    "file-preview-chip",
    '[data-test-id="file-preview"]',
    '[data-test-id="attachment-chip"]',
    "uploader-file-preview-container .file-preview-container",
    "input-area-v2 .file-preview-container",
    'input-area-v2 uploader-file-preview-container img[src^="blob:"]',
    'input-area-v2 img[src^="blob:"]',
  ],
  modelSwitcherButton: [
    "bard-mode-switcher button",
    'bard-mode-switcher [role="button"]',
    '[data-test-id="bard-mode-menu-button"]',
    "bard-mode-switcher",
    'button[aria-label*="Switch model" i]',
    'button[aria-label*="model" i]',
    'button[aria-label*="mode" i]',
    'button[aria-label*="切换模式" i]',
    'button[aria-label*="模型" i]',
  ],
  modelSwitcherMenuOption: [
    '.mat-mdc-menu-panel [role="menuitemradio"]',
    '.mat-mdc-menu-panel [role="menuitem"]',
    ".mat-mdc-menu-panel button",
    'bard-mode-switcher-menu [role="menuitem"]',
    '[role="listbox"] [role="option"]',
    '[role="menu"] [role="menuitemradio"]',
    '[role="menu"] [role="menuitem"]',
    '[role="menu"] button',
  ],
};

const EDITABLE_CHILD_SELECTORS = [
  '[contenteditable="true"]',
  "textarea",
  'div[role="textbox"]',
] as const;

const APPROVAL_BUTTON_SELECTOR = 'button, [role="button"]';
const SEARCH_RESULT_SNIPPET_SELECTORS = [
  ".snippet",
  ".search-snippet",
  "p",
  '[data-test-id="search-snippet"]',
] as const;

const ALLOW_BUTTON_TEXT_RE =
  /^((?:allow(?:\s+once|\s+for\s+this\s+chat|\s+this\s+time)?|always\s+allow|approve|run|confirm|yes)\b|(?:允许|允许一次|仅允许一次|仅此一次|始终允许|一律允许|批准|同意|确认|运行|继续)(?:\s|$))/i;

const REJECT_BUTTON_TEXT_RE =
  /^(?:(?:deny|reject|decline|cancel)\b|拒绝(?:\s|$))/i;

const GENERIC_APPROVAL_CARD_STRATEGY_RE =
  /action-card|role="dialog"|role="region"|mat-card/;
const HISTORY_TURN_ANCESTOR_SELECTOR =
  "user-query, user-query-content, model-response, user-query-file-carousel, user-query-file-preview";

function isValidComposerAttachmentChip(el: Element, strategy: string): boolean {
  try {
    if (
      typeof el.closest === "function" &&
      el.closest(HISTORY_TURN_ANCESTOR_SELECTOR) !== null
    ) {
      return false;
    }
  } catch {
    // Ignore closest() errors in lightweight test mocks.
  }
  if (strategy.includes(".file-preview-container")) {
    const childCount = el.children?.length ?? 0;
    const text = (el.textContent ?? "").trim();
    if (childCount === 0 && text.length === 0) {
      return false;
    }
  }
  return true;
}
const GEMINI_HOSTNAME = "gemini.google.com";
const LINK_DOMAIN_FILTERED_PROBES = new Set<ProbeName>([
  "sidebarChatLinks",
  "sidebarNavSwitches",
  "searchResults",
]);

function getBaseOrigin(): string {
  try {
    if (typeof window !== "undefined" && window.location) {
      if (window.location.origin && window.location.origin !== "null") {
        return window.location.origin;
      }
      if (window.location.href) {
        return new URL(window.location.href).origin;
      }
    }
  } catch {
    // Fallback to Gemini origin.
  }
  return "https://gemini.google.com";
}

export function isGeminiAnchor(el: Element): boolean {
  if (el.tagName.toUpperCase() !== "A") {
    return false;
  }
  const href = el.getAttribute("href");
  if (!href) {
    return false;
  }
  try {
    const resolved = new URL(href, getBaseOrigin());
    return (
      (resolved.protocol === "https:" || resolved.protocol === "http:") &&
      resolved.hostname === GEMINI_HOSTNAME
    );
  } catch {
    return false;
  }
}

export function hasResponseFooterComplete(responseEl: Element): boolean {
  if (queryProbe("responseFooterComplete", responseEl).element !== null) {
    return true;
  }
  const next = responseEl.nextElementSibling;
  if (next && next.tagName.toLowerCase() !== "model-response") {
    if (
      (typeof next.matches === "function" &&
        next.matches(".response-footer.complete")) ||
      queryProbe("responseFooterComplete", next).element !== null
    ) {
      return true;
    }
  }
  return false;
}

export interface ProbeOptions {
  visibleOnly?: boolean;
}

export interface ProbeSingleResult {
  element: Element | null;
  strategy?: string;
  count: number;
}

export interface ProbeAllResult {
  elements: Element[];
  strategy?: string;
  count: number;
}

export function isVisibleElement(el: Element): boolean {
  if (!el.isConnected) {
    return false;
  }
  if (el instanceof HTMLElement && el.hidden) {
    return false;
  }
  if (el.closest("[hidden]")) {
    return false;
  }
  const style = window.getComputedStyle(el);
  if (
    style.display === "none" ||
    style.visibility === "hidden" ||
    Number.parseFloat(style.opacity || "1") === 0
  ) {
    return false;
  }
  const rect = el.getBoundingClientRect();
  return rect.width > 0 || rect.height > 0 || el.getClientRects().length > 0;
}

export function queryAllProbe(
  name: ProbeName,
  root: ParentNode = document,
  options?: ProbeOptions,
): ProbeAllResult {
  const strategies = PROBE_SELECTORS[name];
  const visibleOnly = options?.visibleOnly ?? false;

  for (const strategy of strategies) {
    let matches: Element[] = [];
    try {
      matches = Array.from(root.querySelectorAll(strategy));
    } catch {
      continue;
    }
    let filtered = visibleOnly ? matches.filter(isVisibleElement) : matches;
    if (LINK_DOMAIN_FILTERED_PROBES.has(name)) {
      filtered = filtered.filter((el) =>
        el.tagName.toUpperCase() === "A" ? isGeminiAnchor(el) : true,
      );
    }
    if (name === "attachmentChip") {
      filtered = filtered.filter((el) =>
        isValidComposerAttachmentChip(el, strategy),
      );
    }
    if (
      name === "approvalCard" &&
      (visibleOnly || GENERIC_APPROVAL_CARD_STRATEGY_RE.test(strategy))
    ) {
      filtered = filtered.filter((el) => findApprovalAllowButton(el) !== null);
    }
    if (filtered.length > 0) {
      return {
        elements: filtered,
        strategy,
        count: filtered.length,
      };
    }
  }

  return {
    elements: [],
    count: 0,
  };
}

export function queryProbe(
  name: ProbeName,
  root: ParentNode = document,
  options?: ProbeOptions,
): ProbeSingleResult {
  const all = queryAllProbe(name, root, options);
  return {
    element: all.elements[0] ?? null,
    ...(all.strategy !== undefined ? { strategy: all.strategy } : {}),
    count: all.count,
  };
}

export function findProbeAncestor(
  probeName: ProbeName,
  target: EventTarget | null,
): Element | null {
  if (!(target instanceof Node)) {
    return null;
  }
  const startEl =
    target instanceof Element ? target : target.parentElement;
  if (!startEl) {
    return null;
  }
  const strategies = PROBE_SELECTORS[probeName];
  for (const strategy of strategies) {
    try {
      const matched = startEl.closest(strategy);
      if (matched) {
        if (
          LINK_DOMAIN_FILTERED_PROBES.has(probeName) &&
          matched.tagName.toUpperCase() === "A" &&
          !isGeminiAnchor(matched)
        ) {
          continue;
        }
        return matched;
      }
    } catch {
      // Ignore unsupported selector syntax.
    }
  }
  return null;
}

export function resolveEditableElement(editorEl: Element): HTMLElement {
  if (
    editorEl instanceof HTMLTextAreaElement ||
    editorEl instanceof HTMLInputElement ||
    (editorEl instanceof HTMLElement && editorEl.isContentEditable)
  ) {
    return editorEl;
  }
  for (const selector of EDITABLE_CHILD_SELECTORS) {
    const child = editorEl.querySelector(selector);
    if (child instanceof HTMLElement) {
      return child;
    }
  }
  return editorEl as HTMLElement;
}

function isButtonDisabled(btn: HTMLElement): boolean {
  return (
    (btn instanceof HTMLButtonElement && btn.disabled) ||
    btn.getAttribute("aria-disabled") === "true"
  );
}

export function findApprovalAllowButton(card: Element): HTMLElement | null {
  const probe = queryAllProbe("approvalAllowButton", card, { visibleOnly: true });
  for (const el of probe.elements) {
    if (el instanceof HTMLElement && !isButtonDisabled(el)) {
      return el;
    }
  }

  const buttons = Array.from(card.querySelectorAll(APPROVAL_BUTTON_SELECTOR));
  for (const btn of buttons) {
    if (
      !(btn instanceof HTMLElement) ||
      !isVisibleElement(btn) ||
      isButtonDisabled(btn)
    ) {
      continue;
    }
    const text = (btn.innerText || btn.textContent || "").trim();
    const aria = (btn.getAttribute("aria-label") || "").trim();
    if (ALLOW_BUTTON_TEXT_RE.test(text) || ALLOW_BUTTON_TEXT_RE.test(aria)) {
      return btn;
    }
  }
  return null;
}

export function extractSearchResultSnippet(anchor: Element): string | undefined {
  const container = anchor.parentElement ?? anchor;
  for (const selector of SEARCH_RESULT_SNIPPET_SELECTORS) {
    const el = container.querySelector(selector);
    const text = el?.textContent?.trim();
    if (text && text.length > 0) {
      return text;
    }
  }
  return undefined;
}

const MAX_OUTLINE_TAGS = 80;
const MAX_OUTLINE_BUTTONS = 80;
const MAX_OUTLINE_HEADINGS = 20;
const MAX_OUTLINE_TEXT_LENGTH = 600;

export function collectDebugDumpDom(): DebugDumpDomResult {
  const probeNames = Object.keys(PROBE_SELECTORS) as ProbeName[];
  const probes: Record<string, DebugDumpDomProbe> = {};
  let modelResponseElements: Element[] = [];

  for (const name of probeNames) {
    const res = queryAllProbe(name, document);
    if (name === "modelResponses") {
      modelResponseElements = res.elements;
    }
    const first = res.elements[0];
    probes[name] = {
      matched: res.count > 0,
      ...(res.strategy !== undefined ? { strategy: res.strategy } : {}),
      count: res.count,
      ...(first ? { sampleHtml: first.outerHTML.slice(0, 500) } : {}),
    };
  }

  const outline: string[] = [];
  const body = document.body;

  if (body) {
    const customTagCounts = new Map<string, number>();
    for (const el of body.querySelectorAll("*")) {
      const tag = el.tagName.toLowerCase();
      if (tag.includes("-")) {
        customTagCounts.set(tag, (customTagCounts.get(tag) ?? 0) + 1);
      }
    }
    let tagCount = 0;
    for (const [tag, count] of customTagCounts) {
      if (tagCount >= MAX_OUTLINE_TAGS) {
        break;
      }
      outline.push(`tag: ${tag} (count=${count})`);
      tagCount += 1;
    }

    const mainOrBody = document.querySelector("main") ?? body;

    const seenButtons = new Set<string>();
    let btnCount = 0;
    for (const el of mainOrBody.querySelectorAll('button, [role="button"], a')) {
      if (btnCount >= MAX_OUTLINE_BUTTONS) {
        break;
      }
      if (el.closest("conversations-list") || !isVisibleElement(el)) {
        continue;
      }
      const text = (
        (el instanceof HTMLElement ? el.innerText : el.textContent) ?? ""
      )
        .replace(/\s+/g, " ")
        .trim();
      const aria = (el.getAttribute("aria-label") ?? "")
        .replace(/\s+/g, " ")
        .trim();
      const tooltip = (
        el.getAttribute("mattooltip") ??
        el.getAttribute("title") ??
        ""
      )
        .replace(/\s+/g, " ")
        .trim();
      const rawLabel =
        text && aria && text !== aria
          ? `${text} [aria=${aria}]`
          : text || aria || tooltip;
      const label = rawLabel.slice(0, 120);
      if (label && !seenButtons.has(label)) {
        seenButtons.add(label);
        outline.push(`btn: ${label}`);
        btnCount += 1;
      }
    }

    let headingCount = 0;
    for (const heading of mainOrBody.querySelectorAll("h1, h2, h3")) {
      if (headingCount >= MAX_OUTLINE_HEADINGS) {
        break;
      }
      if (!isVisibleElement(heading)) {
        continue;
      }
      const text = (
        (heading instanceof HTMLElement
          ? heading.innerText
          : heading.textContent) ?? ""
      )
        .replace(/\s+/g, " ")
        .trim();
      if (text) {
        outline.push(`${heading.tagName.toLowerCase()}: ${text.slice(0, 160)}`);
        headingCount += 1;
      }
    }

    const mainText = (mainOrBody.innerText || mainOrBody.textContent || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, MAX_OUTLINE_TEXT_LENGTH);
    if (mainText) {
      outline.push(`text: ${mainText}`);
    }

    if (modelResponseElements.length > 0) {
      const lastResponse =
        modelResponseElements[modelResponseElements.length - 1]!;
      const lastResponseText = (
        (lastResponse instanceof HTMLElement
          ? lastResponse.innerText
          : lastResponse.textContent) ?? ""
      )
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_OUTLINE_TEXT_LENGTH);
      outline.push(`lastResponseText: ${lastResponseText}`);
      outline.push(`lastResponseHtml: ${lastResponse.outerHTML.slice(0, 600)}`);
      const lastResponseBtns = Array.from(
        lastResponse.querySelectorAll(APPROVAL_BUTTON_SELECTOR),
      )
        .filter(isVisibleElement)
        .map((btn) => {
          const t = (
            (btn instanceof HTMLElement ? btn.innerText : btn.textContent) ?? ""
          )
            .replace(/\s+/g, " ")
            .trim();
          const aria = (btn.getAttribute("aria-label") ?? "")
            .replace(/\s+/g, " ")
            .trim();
          const tooltip = (
            btn.getAttribute("mattooltip") ??
            btn.getAttribute("title") ??
            ""
          )
            .replace(/\s+/g, " ")
            .trim();
          return (t || aria || tooltip || "(unlabeled)").slice(0, 80);
        });
      outline.push(`lastResponseButtons: ${lastResponseBtns.join(", ")}`);
    }

    for (const el of mainOrBody.querySelectorAll(APPROVAL_BUTTON_SELECTOR)) {
      if (el.closest("conversations-list") || !isVisibleElement(el)) {
        continue;
      }
      const text = (
        (el instanceof HTMLElement ? el.innerText : el.textContent) ?? ""
      )
        .replace(/\s+/g, " ")
        .trim();
      const aria = (el.getAttribute("aria-label") ?? "")
        .replace(/\s+/g, " ")
        .trim();
      if (
        !REJECT_BUTTON_TEXT_RE.test(text) &&
        !REJECT_BUTTON_TEXT_RE.test(aria)
      ) {
        continue;
      }
      const parent = el.parentElement;
      let container: Element | null = parent;
      for (
        let depth = 0;
        depth < 3 && container && container !== body && container !== mainOrBody;
        depth += 1
      ) {
        if (container.querySelectorAll(APPROVAL_BUTTON_SELECTOR).length > 1) {
          break;
        }
        const nextParent = container.parentElement;
        if (nextParent && nextParent !== body && nextParent !== mainOrBody) {
          container = nextParent;
        } else {
          break;
        }
      }
      const parentTag = parent?.tagName.toLowerCase() ?? "none";
      const containerTag = container?.tagName.toLowerCase() ?? "none";
      const siblingEls = container
        ? Array.from(container.querySelectorAll(APPROVAL_BUTTON_SELECTOR)).slice(
            0,
            10,
          )
        : [el];
      const siblingDescs = siblingEls.map((sib) => {
        const sibText = (
          (sib instanceof HTMLElement ? sib.innerText : sib.textContent) ?? ""
        )
          .replace(/\s+/g, " ")
          .trim();
        const sibAria = (sib.getAttribute("aria-label") ?? "")
          .replace(/\s+/g, " ")
          .trim();
        const sibTag = sib.tagName.toLowerCase();
        const sibClass =
          typeof sib.className === "string"
            ? sib.className.replace(/\s+/g, " ").trim()
            : "";
        const sibLabel = (sibText || sibAria || "(unlabeled)").slice(0, 60);
        const classSuffix = sibClass
          ? ` .${sibClass.split(" ").filter(Boolean).join(".")}`
          : "";
        return `${sibTag}(${sibLabel}${classSuffix})`;
      });
      const containerSuffix =
        containerTag !== parentTag ? ` containerTag=${containerTag}` : "";
      outline.push(
        `rejectContext: parentTag=${parentTag}${containerSuffix} siblings=[${siblingDescs.join(", ")}]`,
      );
    }
  }

  return {
    url: window.location.href,
    title: document.title,
    probes,
    outline,
  };
}
