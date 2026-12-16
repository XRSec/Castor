/**
 * Purpose: Shadow DOM composer-docked queue card and busy-time enqueue pill for Gemini Web.
 * Context: Mounted by the isolated content script; tracks Gemini's composer geometry and light/dark theme automatically.
 * Exports/Usage: Exports `CastorQueueUi` and `CastorQueueUiOptions` with `mount`, `unmount`, `setQueue`, and `setPageState`.
 * Prerequisites: Requires browser DOM with `attachShadow` support and `@castor/shared` URL helpers.
 */
import { isGeminiChatRoute, parseGeminiUrl, type RiskGuardSnapshot } from "@castor/shared";
import { queryProbe } from "../dom/selectors.js";
import type { ChatQueueSnapshot, QueuedMessageItem } from "../shared/messages.js";
import {
  canSaveEditedQueueItem,
  computeQueueListScrollDecision,
  formatQueueAttachmentBadge,
  formatQueueItemDisplayText,
  getQueueStatusHint,
} from "./queueLogic.js";
import { buildRiskGuardBanner, formatRiskGuardBannerText, isRiskGuardBannerVisible } from "./riskGuardUi.js";

export interface CastorQueueUiOptions {
  onEnqueueFromInput: () => void;
  onRemove: (itemId: string) => void;
  onMove: (itemId: string, direction: "up" | "down") => void;
  onEdit: (itemId: string, text: string) => void;
  onRefill: (itemId: string, text: string, hasAttachments?: boolean) => void;
  onClear: () => void;
  onSetPaused: (paused: boolean) => void;
  onDispatchNext: () => void;
}

type UiTheme = "light" | "dark";
type PillVariant = "active" | "sending" | "paused" | "idle";

const HOST_ID = "castor-queue-ui-host";
const COMPOSER_PRIMARY_SELECTOR = "input-container, form, .input-container, .input-area-container, input-area-v2";
const COMPOSER_SECONDARY_SELECTOR = ".input-area, .text-input-field";

const QUEUE_STYLES = `
:host { all: initial; position: fixed; z-index: 2147482900; font-family: "Google Sans", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; pointer-events: none; box-sizing: border-box; }
.root { display: flex; flex-direction: column; align-items: stretch; gap: 8px; width: 100%; box-sizing: border-box; --c-surface: rgba(30, 31, 32, 0.91); --c-surface-hover: rgba(44, 46, 48, 0.96); --c-item: rgba(255, 255, 255, 0.045); --c-item-hover: rgba(255, 255, 255, 0.075); --c-border: rgba(255, 255, 255, 0.11); --c-border-soft: rgba(255, 255, 255, 0.08); --c-text: #e3e3e3; --c-muted: #a8abb0; --c-accent: #a8c7fa; --c-accent-bg: rgba(168, 199, 250, 0.16); --c-accent-border: rgba(168, 199, 250, 0.34); --c-warn: #fdd663; --c-warn-bg: rgba(253, 214, 99, 0.14); --c-warn-border: rgba(253, 214, 99, 0.30); --c-ok: #81c995; --c-ok-bg: rgba(129, 201, 149, 0.14); --c-ok-border: rgba(129, 201, 149, 0.28); --c-btn: rgba(255, 255, 255, 0.07); --c-btn-hover: rgba(255, 255, 255, 0.14); --c-danger: #f28b82; --c-danger-hover: rgba(242, 139, 130, 0.18); --c-input: rgba(19, 19, 20, 0.72); --c-shadow: 0 8px 28px rgba(0, 0, 0, 0.30), 0 1px 3px rgba(0, 0, 0, 0.18); }
.root[data-theme="light"] { --c-surface: rgba(255, 255, 255, 0.92); --c-surface-hover: rgba(240, 244, 249, 0.98); --c-item: rgba(240, 244, 249, 0.72); --c-item-hover: rgba(232, 238, 246, 0.95); --c-border: rgba(31, 31, 31, 0.10); --c-border-soft: rgba(31, 31, 31, 0.07); --c-text: #1f1f1f; --c-muted: #5f6368; --c-accent: #0b57d0; --c-accent-bg: rgba(11, 87, 208, 0.10); --c-accent-border: rgba(11, 87, 208, 0.25); --c-warn: #b06000; --c-warn-bg: rgba(234, 134, 0, 0.11); --c-warn-border: rgba(234, 134, 0, 0.24); --c-ok: #137333; --c-ok-bg: rgba(19, 115, 51, 0.10); --c-ok-border: rgba(19, 115, 51, 0.22); --c-btn: rgba(31, 31, 31, 0.05); --c-btn-hover: rgba(31, 31, 31, 0.10); --c-danger: #c5221f; --c-danger-hover: rgba(197, 34, 31, 0.10); --c-input: rgba(248, 250, 253, 0.96); --c-shadow: 0 8px 28px rgba(15, 23, 42, 0.10), 0 1px 3px rgba(15, 23, 42, 0.06); }
.enqueue-pill { align-self: flex-end; pointer-events: auto; display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 13px; border-radius: 9999px; font-size: 12px; font-weight: 500; color: var(--c-accent); background: var(--c-surface); border: 1px solid var(--c-accent-border); backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px); box-shadow: var(--c-shadow); cursor: pointer; transition: transform 0.12s ease, background 0.12s ease; }
.enqueue-pill:hover { background: var(--c-surface-hover); transform: translateY(-1px); }
.queue-card { width: 100%; pointer-events: auto; color: var(--c-text); background: var(--c-surface); border: 1px solid var(--c-border); border-radius: 16px; padding: 10px 12px; box-sizing: border-box; backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px); box-shadow: var(--c-shadow); font-size: 12px; }
.header { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.title-group { display: inline-flex; align-items: center; gap: 8px; min-width: 0; flex-wrap: wrap; }
.title { font-size: 12.5px; font-weight: 600; letter-spacing: -0.01em; white-space: nowrap; }
.status-pill { display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 9999px; font-size: 11px; font-weight: 500; border: 1px solid var(--c-border-soft); background: var(--c-btn); color: var(--c-muted); max-width: 280px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.status-pill.active, .status-pill.sending { background: var(--c-accent-bg); border-color: var(--c-accent-border); color: var(--c-accent); }
.status-pill.paused { background: var(--c-warn-bg); border-color: var(--c-warn-border); color: var(--c-warn); }
.status-pill.idle { background: var(--c-ok-bg); border-color: var(--c-ok-border); color: var(--c-ok); }
.header-actions, .item-actions { display: inline-flex; align-items: center; gap: 4px; flex-shrink: 0; }
.item-actions { gap: 3px; }
.btn { appearance: none; border: 1px solid var(--c-border-soft); background: var(--c-btn); color: inherit; border-radius: 8px; padding: 3px 8px; font-size: 11px; font-weight: 500; line-height: 1.3; cursor: pointer; white-space: nowrap; transition: background 0.1s ease; }
.btn:hover:not(:disabled) { background: var(--c-btn-hover); }
.btn:disabled { opacity: 0.4; cursor: not-allowed; }
.btn-primary { background: var(--c-accent-bg); border-color: var(--c-accent-border); color: var(--c-accent); }
.btn-danger:hover:not(:disabled) { background: var(--c-danger-hover); color: var(--c-danger); }
.list { margin-top: 8px; display: flex; flex-direction: column; gap: 6px; max-height: 196px; overflow-y: auto; padding-right: 2px; }
.item { display: flex; align-items: center; gap: 8px; padding: 7px 9px; border-radius: 11px; background: var(--c-item); border: 1px solid var(--c-border-soft); transition: background 0.1s ease; }
.item:hover { background: var(--c-item-hover); }
.item.editing { flex-direction: column; align-items: stretch; }
.badge { flex-shrink: 0; padding: 2px 6px; border-radius: 6px; font-size: 10.5px; font-weight: 600; font-variant-numeric: tabular-nums; background: var(--c-btn); color: var(--c-muted); }
.att-badge { flex-shrink: 0; padding: 2px 6px; border-radius: 6px; font-size: 10.5px; font-weight: 500; background: var(--c-accent-bg); color: var(--c-accent); }
.preview { flex: 1; min-width: 0; font-size: 12px; line-height: 1.4; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; word-break: break-word; }
.item-status { flex-shrink: 0; padding: 2px 7px; border-radius: 9999px; font-size: 10.5px; font-weight: 500; background: var(--c-btn); color: var(--c-muted); }
.item-status.sending { background: var(--c-accent-bg); color: var(--c-accent); }
.icon-btn { padding: 2px 6px; font-size: 11px; border-radius: 6px; }
.edit-input { width: 100%; box-sizing: border-box; resize: vertical; min-height: 52px; max-height: 140px; padding: 7px 9px; border-radius: 8px; border: 1px solid var(--c-accent-border); background: var(--c-input); color: inherit; font: inherit; font-size: 12px; line-height: 1.45; outline: none; }
.edit-actions { display: flex; justify-content: flex-end; gap: 6px; }
.risk-banner { width: 100%; pointer-events: auto; display: flex; align-items: center; gap: 7px; padding: 6px 11px; border-radius: 12px; box-sizing: border-box; font-size: 11.5px; font-weight: 500; line-height: 1.35; color: var(--c-warn); background: var(--c-warn-bg); border: 1px solid var(--c-warn-border); backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px); box-shadow: var(--c-shadow); }
.risk-banner.half-open { color: var(--c-accent); background: var(--c-accent-bg); border-color: var(--c-accent-border); }
.risk-dot { width: 7px; height: 7px; border-radius: 9999px; flex-shrink: 0; background: currentColor; }
.risk-text { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
`;

function parseColorLuminance(color: string): number | null {
  const m = /^rgba?\(\s*(\d+(?:\.\d+)?)[,\s]+(\d+(?:\.\d+)?)[,\s]+(\d+(?:\.\d+)?)(?:\s*[,/]\s*(\d+(?:\.\d+)?%?))?\s*\)$/i.exec(color.trim());
  if (!m) return null;
  const rawAlpha = m[4];
  const alpha = rawAlpha === undefined ? 1 : rawAlpha.endsWith("%") ? Number(rawAlpha.slice(0, -1)) / 100 : Number(rawAlpha);
  if (!Number.isFinite(alpha) || alpha <= 0.05) return null;
  return (0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3])) / 255;
}

function detectGeminiTheme(): UiTheme {
  if (typeof document === "undefined" || typeof window === "undefined") return "dark";
  const candidates = [document.body, document.documentElement, document.querySelector("bard-sidenav-container, mat-sidenav-container, main")];
  for (const el of candidates) {
    if (!el) continue;
    const lum = parseColorLuminance(window.getComputedStyle(el).backgroundColor);
    if (lum !== null) return lum < 0.5 ? "dark" : "light";
  }
  const hints = [document.body?.className ?? "", document.documentElement?.className ?? "", document.documentElement?.getAttribute("data-theme") ?? "", document.body?.getAttribute("data-theme") ?? ""].join(" ");
  if (/\blight(?:-theme)?\b/i.test(hints)) return "light";
  if (/\bdark(?:-theme)?\b/i.test(hints)) return "dark";
  return window.matchMedia?.("(prefers-color-scheme: dark)")?.matches ? "dark" : "light";
}

function isComposerRectValid(rect: DOMRect): boolean {
  return typeof window !== "undefined" && rect.width >= 240 && rect.width <= window.innerWidth * 0.96 && rect.height > 0 && rect.height <= 460;
}

function findComposerContainer(): Element | null {
  const editor = queryProbe("inputEditor", document, { visibleOnly: true }).element;
  if (!editor) return null;
  for (const selector of [COMPOSER_PRIMARY_SELECTOR, COMPOSER_SECONDARY_SELECTOR]) {
    const matched = editor.closest(selector);
    if (matched && isComposerRectValid(matched.getBoundingClientRect())) return matched;
  }
  const rich =
    editor.closest("rich-textarea") ??
    (editor.tagName.toLowerCase() === "rich-textarea" ? editor : null);
  let node: Element | null = rich?.parentElement ?? editor.parentElement;
  let best: Element | null = null;
  for (let depth = 0; depth < 3 && node; depth += 1) {
    if (node === document.body || node === document.documentElement || node.tagName.toLowerCase() === "main") break;
    if (isComposerRectValid(node.getBoundingClientRect())) best = node;
    node = node.parentElement;
  }
  return best ?? (editor.getBoundingClientRect().width >= 200 ? editor : null);
}

function getStatusPillInfo(queue: ChatQueueSnapshot, isBusy: boolean): { text: string; variant: PillVariant } {
  if (queue.items.some((item) => item.status === "dispatching")) return { text: "发送中...", variant: "sending" };
  if (queue.paused) {
    const reason = queue.pauseReason?.trim();
    return { text: reason ? (reason.startsWith("已暂停") ? reason : `已暂停：${reason}`) : "已暂停", variant: "paused" };
  }
  return isBusy ? { text: "自动发送中 · “继续”优先", variant: "active" } : { text: "空闲待发", variant: "idle" };
}

function makeEl<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

export class CastorQueueUi {
  private readonly options: CastorQueueUiOptions;
  private host: HTMLDivElement | null = null;
  private container: HTMLDivElement | null = null;
  private queue: ChatQueueSnapshot = { chatKey: "", items: [], paused: false, updatedAt: 0 };
  private riskGuard: RiskGuardSnapshot | null = null;
  private isBusy = false;
  private hasDraft = false;
  private collapsed = false;
  private editingItemId: string | null = null;
  private editingDraft = "";
  private prevItemIds = new Set<string>();
  private lastRenderedChatKey = "";
  private observedComposer: Element | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private themeObserver: MutationObserver | null = null;
  private colorSchemeQuery: MediaQueryList | null = null;
  private onSchemeChange: (() => void) | null = null;
  private onReposition: (() => void) | null = null;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: CastorQueueUiOptions) {
    this.options = options;
  }

  mount(): void {
    if (typeof document === "undefined") return;
    this.ensureMounted();
    this.bindTrackers();
    this.render();
  }

  unmount(): void {
    this.unbindTrackers();
    this.host?.remove();
    this.host = null;
    this.container = null;
    this.observedComposer = null;
    this.editingItemId = null;
    this.editingDraft = "";
    this.prevItemIds.clear();
    this.lastRenderedChatKey = "";
  }

  setQueue(queue: ChatQueueSnapshot): void {
    this.queue = queue;
    if (this.editingItemId) {
      const editable = queue.items.find((i) => i.id === this.editingItemId && i.status !== "dispatching");
      if (!editable) {
        this.editingItemId = null;
        this.editingDraft = "";
      }
    }
    this.render();
  }

  setRiskGuard(snapshot: RiskGuardSnapshot | null): void {
    this.riskGuard = snapshot;
    this.render();
  }

  setPageState(state: { isBusy: boolean; hasDraft: boolean }): void {
    if (this.isBusy === state.isBusy && this.hasDraft === state.hasDraft && this.host?.isConnected) return;
    this.isBusy = state.isBusy;
    this.hasDraft = state.hasDraft;
    this.render();
  }

  private bindTrackers(): void {
    if (typeof window === "undefined") return;
    if (!this.onReposition) {
      this.onReposition = () => this.positionHost();
      window.addEventListener("resize", this.onReposition);
      window.addEventListener("scroll", this.onReposition, true);
    }
    if (!this.themeObserver && typeof MutationObserver !== "undefined") {
      this.themeObserver = new MutationObserver(() => this.syncTheme());
      const obsOpts: MutationObserverInit = { attributes: true, attributeFilter: ["class", "style", "data-theme", "theme"] };
      if (document.documentElement) this.themeObserver.observe(document.documentElement, obsOpts);
      if (document.body) this.themeObserver.observe(document.body, obsOpts);
    }
    if (!this.onSchemeChange && window.matchMedia) {
      this.colorSchemeQuery = window.matchMedia("(prefers-color-scheme: dark)");
      this.onSchemeChange = () => this.syncTheme();
      this.colorSchemeQuery.addEventListener("change", this.onSchemeChange);
    }
    if (this.refreshTimer === null) {
      this.refreshTimer = setInterval(() => {
        if (this.host?.style.display !== "none") {
          this.positionHost();
          this.syncTheme();
          this.updateRiskBannerCountdown();
        }
      }, 800);
    }
  }

  private updateRiskBannerCountdown(): void {
    if (this.riskGuard?.state !== "open" || !this.container) return;
    const banner = this.container.querySelector(".risk-banner") as HTMLElement | null;
    const textEl = banner?.querySelector(".risk-text");
    if (!banner || !textEl) return;
    const text = formatRiskGuardBannerText(this.riskGuard);
    textEl.textContent = `${text.title} · ${text.subtitle}`;
    banner.title = text.detailTitle;
  }

  private unbindTrackers(): void {
    if (this.onReposition && typeof window !== "undefined") {
      window.removeEventListener("resize", this.onReposition);
      window.removeEventListener("scroll", this.onReposition, true);
      this.onReposition = null;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.themeObserver?.disconnect();
    this.themeObserver = null;
    if (this.colorSchemeQuery && this.onSchemeChange) {
      this.colorSchemeQuery.removeEventListener("change", this.onSchemeChange);
      this.colorSchemeQuery = null;
      this.onSchemeChange = null;
    }
    if (this.refreshTimer !== null) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  private ensureMounted(): void {
    const parent = document.body ?? document.documentElement;
    if (!parent) return;
    const stale = document.getElementById(HOST_ID);
    if (stale && stale !== this.host) stale.remove();
    if (!this.host) {
      const host = document.createElement("div");
      host.id = HOST_ID;
      const shadow = host.attachShadow({ mode: "open" });
      const style = document.createElement("style");
      style.textContent = QUEUE_STYLES;
      const root = makeEl("div", "root");
      shadow.append(style, root);
      this.host = host;
      this.container = root;
    }
    if (!this.host.isConnected) parent.appendChild(this.host);
  }

  private syncTheme(): void {
    this.container?.setAttribute("data-theme", detectGeminiTheme());
  }

  private trackComposerResize(composer: Element | null): void {
    if (typeof ResizeObserver === "undefined" || composer === this.observedComposer) return;
    this.resizeObserver?.disconnect();
    this.observedComposer = composer;
    if (!composer) {
      this.resizeObserver = null;
      return;
    }
    this.resizeObserver = new ResizeObserver(() => this.positionHost());
    this.resizeObserver.observe(composer);
    if (document.body && document.body !== composer) this.resizeObserver.observe(document.body);
  }

  private positionHost(): void {
    if (!this.host || typeof window === "undefined") return;
    const composer = findComposerContainer();
    this.trackComposerResize(composer);
    const rect = composer?.getBoundingClientRect();
    if (rect && rect.width > 0 && rect.height > 0 && rect.top > 40 && rect.top < window.innerHeight) {
      const availW = Math.max(260, window.innerWidth - 24);
      const widthPx = Math.min(availW, Math.max(280, Math.round(rect.width)));
      const leftPx = Math.max(12, Math.min(window.innerWidth - widthPx - 12, Math.round(rect.left)));
      const bottomPx = Math.max(16, Math.min(window.innerHeight - 72, Math.round(window.innerHeight - rect.top + 10)));
      Object.assign(this.host.style, { left: `${leftPx}px`, right: "auto", bottom: `${bottomPx}px`, width: `${widthPx}px`, transform: "" });
      return;
    }
    const fallbackWidth = Math.min(680, Math.max(280, window.innerWidth - 32));
    Object.assign(this.host.style, { left: "50%", right: "auto", bottom: "96px", width: `${fallbackWidth}px`, transform: "translateX(-50%)" });
  }

  private render(): void {
    if (typeof document === "undefined" || typeof window === "undefined") return;
    const parsed = parseGeminiUrl(window.location.href);
    const isChatRoute = parsed.isGemini && isGeminiChatRoute(parsed.route);
    const hasItems = this.queue.items.length > 0;
    const showEnqueuePill = this.isBusy && this.hasDraft;
    const showRiskBanner = isRiskGuardBannerVisible(this.riskGuard);

    if (!isChatRoute || (!hasItems && !showEnqueuePill && !showRiskBanner)) {
      if (this.host) this.host.style.display = "none";
      this.prevItemIds.clear();
      if (this.queue.chatKey) this.lastRenderedChatKey = this.queue.chatKey;
      return;
    }
    this.ensureMounted();
    if (!this.host || !this.container) return;
    this.host.style.display = "block";
    this.syncTheme();
    this.positionHost();

    const prevList = this.container.querySelector(".list") as HTMLElement | null;
    const hadPrevList = prevList !== null;
    const prevScrollTop = prevList?.scrollTop ?? 0;
    const prevScrollHeight = prevList?.scrollHeight ?? 0;
    const prevClientHeight = prevList?.clientHeight ?? 0;
    if (this.queue.chatKey && this.queue.chatKey !== this.lastRenderedChatKey) {
      this.prevItemIds.clear();
      this.lastRenderedChatKey = this.queue.chatKey;
    }

    this.container.replaceChildren();
    if (showRiskBanner && this.riskGuard) this.container.appendChild(buildRiskGuardBanner(this.riskGuard));
    if (showEnqueuePill) this.container.appendChild(this.buildEnqueuePill());
    if (!hasItems) {
      this.prevItemIds.clear();
      return;
    }
    this.container.appendChild(this.buildQueueCard());
    this.applyListScrollDecision(hadPrevList, prevScrollTop, prevScrollHeight, prevClientHeight);
    this.prevItemIds = new Set(this.queue.items.map((item) => item.id));
  }

  private applyListScrollDecision(hadPrevList: boolean, prevScrollTop: number, prevScrollHeight: number, prevClientHeight: number): void {
    const newList = this.container?.querySelector(".list") as HTMLElement | null;
    if (!newList) return;
    const decision = computeQueueListScrollDecision({
      prevItemIds: this.prevItemIds,
      nextItemIds: this.queue.items.map((item) => item.id),
      prevScrollTop,
      prevScrollHeight,
      prevClientHeight,
      hadPrevList,
    });
    if (decision.action === "scroll_to_bottom") newList.scrollTop = newList.scrollHeight;
    else if (decision.action === "preserve") newList.scrollTop = decision.scrollTop;
  }

  private buildEnqueuePill(): HTMLButtonElement {
    const btn = makeEl("button", "enqueue-pill", "+ 加入队列");
    btn.type = "button";
    btn.title = "将当前输入加入排队队列（也可按 Enter）";
    btn.addEventListener("mousedown", (event) => event.preventDefault());
    btn.addEventListener("click", () => this.options.onEnqueueFromInput());
    return btn;
  }

  private buildQueueCard(): HTMLDivElement {
    const card = makeEl("div", "queue-card");
    card.appendChild(this.buildHeader());
    if (!this.collapsed) card.appendChild(this.buildItemsList());
    return card;
  }

  private buildHeader(): HTMLDivElement {
    const header = makeEl("div", "header");
    const titleGroup = makeEl("div", "title-group");
    const title = makeEl("span", "title", `排队消息 (${this.queue.items.length})`);
    const pillInfo = getStatusPillInfo(this.queue, this.isBusy);
    const pill = makeEl("span", `status-pill ${pillInfo.variant}`, pillInfo.text);
    pill.title = getQueueStatusHint(this.queue, this.isBusy);
    titleGroup.append(title, pill);

    const actions = makeEl("div", "header-actions");
    actions.appendChild(this.makeButton(this.queue.paused ? "继续" : "暂停", "btn", () => this.options.onSetPaused(!this.queue.paused)));

    const hasDispatching = this.queue.items.some((i) => i.status === "dispatching");
    const hasPending = this.queue.items.some((i) => i.status === "pending");
    if (!this.isBusy && !this.queue.paused && hasPending && !hasDispatching) {
      actions.appendChild(this.makeButton("立即发送", "btn btn-primary", () => this.options.onDispatchNext()));
    }
    actions.append(
      this.makeButton("清空", "btn", () => this.options.onClear()),
      this.makeButton(this.collapsed ? "展开" : "收起", "btn", () => { this.collapsed = !this.collapsed; this.render(); }),
    );
    header.append(titleGroup, actions);
    return header;
  }

  private buildItemsList(): HTMLDivElement {
    const list = makeEl("div", "list");
    const total = this.queue.items.length;
    this.queue.items.forEach((item, index) => {
      list.appendChild(this.editingItemId === item.id && item.status !== "dispatching" ? this.buildInlineEditorRow(item) : this.buildItemRow(item, index, total));
    });
    return list;
  }

  private buildItemRow(item: QueuedMessageItem, index: number, total: number): HTMLDivElement {
    const row = makeEl("div", "item");
    const isDispatching = item.status === "dispatching";
    const badge = makeEl("span", "badge", `#${index + 1}`);
    const attBadge = formatQueueAttachmentBadge(item.attachments);
    const preview = makeEl("span", "preview", formatQueueItemDisplayText(item, 240));
    preview.title = item.text.trim() || attBadge?.title || "";
    const statusPill = makeEl("span", isDispatching ? "item-status sending" : "item-status", isDispatching ? "发送中" : "等待中");
    const prevIsDispatching = index > 0 && this.queue.items[index - 1]?.status === "dispatching";
    const hasAttachments = Boolean(item.attachments && item.attachments.length > 0);
    const actions = makeEl("div", "item-actions");
    actions.append(
      this.makeButton("↑", "btn icon-btn", () => this.options.onMove(item.id, "up"), isDispatching || index === 0 || prevIsDispatching, "上移"),
      this.makeButton("↓", "btn icon-btn", () => this.options.onMove(item.id, "down"), isDispatching || index === total - 1, "下移"),
      this.makeButton("编辑", "btn icon-btn", () => { this.editingItemId = item.id; this.editingDraft = item.text; this.render(); }, isDispatching),
      this.makeButton("回填", "btn icon-btn", () => this.options.onRefill(item.id, item.text, hasAttachments), isDispatching, "回填到输入框并从队列移除"),
      this.makeButton("×", "btn icon-btn btn-danger", () => this.options.onRemove(item.id), isDispatching, "删除"),
    );
    if (attBadge) {
      const attEl = makeEl("span", "att-badge", attBadge.label);
      attEl.title = attBadge.title;
      row.append(badge, attEl, preview, statusPill, actions);
    } else {
      row.append(badge, preview, statusPill, actions);
    }
    return row;
  }

  private buildInlineEditorRow(item: QueuedMessageItem): HTMLDivElement {
    const row = makeEl("div", "item editing");
    const textarea = makeEl("textarea", "edit-input");
    textarea.value = this.editingDraft;
    if (item.attachments?.length) textarea.placeholder = "输入补充说明（留空将仅发送附件）";
    textarea.addEventListener("input", () => { this.editingDraft = textarea.value; });
    textarea.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Escape") { event.preventDefault(); this.cancelInlineEdit(); }
      else if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); this.commitInlineEdit(item.id); }
    });
    const actions = makeEl("div", "edit-actions");
    actions.append(this.makeButton("取消", "btn", () => this.cancelInlineEdit()), this.makeButton("保存", "btn btn-primary", () => this.commitInlineEdit(item.id)));
    row.append(textarea, actions);
    queueMicrotask(() => { textarea.focus(); textarea.setSelectionRange(textarea.value.length, textarea.value.length); });
    return row;
  }

  private cancelInlineEdit(): void {
    this.editingItemId = null;
    this.editingDraft = "";
    this.render();
  }

  private commitInlineEdit(itemId: string): void {
    const item = this.queue.items.find((i) => i.id === itemId);
    const trimmed = this.editingDraft.trim();
    if (!canSaveEditedQueueItem(trimmed, item?.attachments)) return;
    this.editingItemId = null;
    this.editingDraft = "";
    this.options.onEdit(itemId, trimmed);
    this.render();
  }

  private makeButton(label: string, className: string, onClick: () => void, disabled = false, title?: string): HTMLButtonElement {
    const btn = makeEl("button", className, label);
    btn.type = "button";
    btn.disabled = disabled;
    if (title) btn.title = title;
    btn.addEventListener("click", onClick);
    return btn;
  }
}
