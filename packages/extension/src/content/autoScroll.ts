import { PROBE_SELECTORS } from "../dom/selectors.js";

const SCROLLABLE_OVERFLOW_VALUES = new Set(["auto", "scroll", "overlay"]);
const MIN_SCROLLABLE_DELTA_PX = 4;
const AT_BOTTOM_EPSILON_PX = 2;
const REARM_STICKY_DISTANCE_PX = 48;
const UNLOCK_STICKY_DISTANCE_PX = 120;
const TOUCH_UPWARD_DELTA_PX = 8;
const PROGRAMMATIC_SCROLL_GUARD_MS = 180;
const FAB_SMOOTH_SCROLL_GUARD_MS = 700;
const HYDRATION_FOLLOW_WINDOW_MS = 5500;
const BACKGROUND_FOLLOW_THROTTLE_MS = 60;

const HYDRATION_REASONS = new Set(["initial_load", "route_change"]);
const UPWARD_KEYS = new Set(["PageUp", "ArrowUp", "Home"]);
const NON_CHAT_SCROLL_SELECTOR =
  "#castor-queue-ui-host, bard-sidenav, side-navigation-content, conversations-list";

export interface ScrollableElementLike {
  scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  tagName?: string;
  isConnected?: boolean;
  parentElement?: ScrollableElementLike | null;
  click?: () => void;
  scrollIntoView?: (arg?: boolean | ScrollIntoViewOptions) => void;
  matches?: (selector: string) => boolean;
  closest?: (selector: string) => Element | null;
  getAttribute?: (name: string) => string | null;
  isContentEditable?: boolean;
}

export interface AutoScrollDeps {
  querySelectorAll?: (selector: string) => ScrollableElementLike[];
  getComputedStyle?: (el: ScrollableElementLike) => { overflowY?: string };
  isElementVisible?: (el: ScrollableElementLike) => boolean;
  getObserverRoot?: () => Node | null;
  getVisibilityState?: () => DocumentVisibilityState;
  addEventListener?: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => void;
  removeEventListener?: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) => void;
  createMutationObserver?: (callback: MutationCallback) => {
    observe: (target: Node, options?: MutationObserverInit) => void;
    disconnect: () => void;
  };
  requestAnimationFrame?: (cb: () => void) => number;
  cancelAnimationFrame?: (id: number) => void;
  setTimeout?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (id: ReturnType<typeof setTimeout>) => void;
  now?: () => number;
}

export interface ChatAutoScrollControllerOptions {
  isStreaming?: () => boolean;
  deps?: AutoScrollDeps;
}

function defaultIsElementVisible(el: ScrollableElementLike): boolean {
  const htmlEl = el as unknown as HTMLElement;
  if (!htmlEl || htmlEl.isConnected === false || htmlEl.hidden) return false;
  if (typeof getComputedStyle === "function") {
    const s = getComputedStyle(htmlEl);
    if (s.display === "none" || s.visibility === "hidden" || s.opacity === "0") {
      return false;
    }
  }
  if (typeof htmlEl.getBoundingClientRect === "function") {
    const r = htmlEl.getBoundingClientRect();
    return r.width > 0 || r.height > 0 || htmlEl.getClientRects?.().length > 0;
  }
  return true;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as unknown as ScrollableElementLike;
  const tag = el.tagName?.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (el.isContentEditable) return true;
  const ce = el.getAttribute?.("contenteditable");
  if (ce === "true" || ce === "") return true;
  return Boolean(el.closest?.('rich-textarea, [contenteditable="true"]'));
}

function isNonChatScrollTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as unknown as ScrollableElementLike;
  return Boolean(
    el.matches?.(NON_CHAT_SCROLL_SELECTOR) ||
      el.closest?.(NON_CHAT_SCROLL_SELECTOR),
  );
}

function distanceFromBottom(el: ScrollableElementLike): number {
  return Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
}

export class ChatAutoScrollController {
  private readonly isStreaming: () => boolean;
  private readonly deps: Required<AutoScrollDeps>;

  private stickyToBottom = true;
  private started = false;
  private hydrationUntil = 0;
  private lastKnownScrollHeight = 0;

  private programmaticUntil = 0;
  private programmaticContainer: ScrollableElementLike | null = null;
  private programmaticLastScrollTop: number | null = null;
  private touchStartY: number | null = null;

  private rafId: number | null = null;
  private bgTimerId: ReturnType<typeof setTimeout> | null = null;
  private observer: {
    observe: (target: Node, options?: MutationObserverInit) => void;
    disconnect: () => void;
  } | null = null;

  private boundListeners: Array<
    [string, EventListenerOrEventListenerObject, boolean | AddEventListenerOptions]
  > = [];

  constructor(options: ChatAutoScrollControllerOptions = {}) {
    this.isStreaming = options.isStreaming ?? (() => false);
    const d = options.deps ?? {};
    this.deps = {
      querySelectorAll:
        d.querySelectorAll ??
        ((sel) => (typeof document !== "undefined" ? (Array.from(document.querySelectorAll(sel)) as unknown as ScrollableElementLike[]) : [])),
      getComputedStyle:
        d.getComputedStyle ??
        ((el) => (typeof getComputedStyle === "function" ? getComputedStyle(el as unknown as Element) : { overflowY: "auto" })),
      isElementVisible: d.isElementVisible ?? defaultIsElementVisible,
      getObserverRoot:
        d.getObserverRoot ??
        (() => (typeof document !== "undefined" ? (document.body ?? document.documentElement) : null)),
      getVisibilityState:
        d.getVisibilityState ??
        (() => (typeof document !== "undefined" ? document.visibilityState : "visible")),
      addEventListener:
        d.addEventListener ??
        ((type, listener, opts) => { if (typeof window !== "undefined") window.addEventListener(type, listener, opts); }),
      removeEventListener:
        d.removeEventListener ??
        ((type, listener, opts) => { if (typeof window !== "undefined") window.removeEventListener(type, listener, opts); }),
      createMutationObserver: d.createMutationObserver ?? ((cb) => new MutationObserver(cb)),
      requestAnimationFrame: d.requestAnimationFrame ?? ((cb) => globalThis.requestAnimationFrame(cb)),
      cancelAnimationFrame: d.cancelAnimationFrame ?? ((id) => globalThis.cancelAnimationFrame(id)),
      setTimeout: d.setTimeout ?? ((cb, ms) => globalThis.setTimeout(cb, ms)),
      clearTimeout: d.clearTimeout ?? ((id) => globalThis.clearTimeout(id)),
      now: d.now ?? (() => Date.now()),
    };
  }

  isStickyToBottom(): boolean {
    return this.stickyToBottom;
  }

  start(): void {
    if (this.started) return;
    this.started = true;

    const onTouchEnd = () => { this.touchStartY = null; };
    const passiveCapture: AddEventListenerOptions = { capture: true, passive: true };
    this.boundListeners = [
      ["wheel", (e: Event) => this.handleWheel(e as WheelEvent), passiveCapture],
      ["touchstart", (e: Event) => this.handleTouchStart(e as TouchEvent), passiveCapture],
      ["touchmove", (e: Event) => this.handleTouchMove(e as TouchEvent), passiveCapture],
      ["touchend", onTouchEnd, passiveCapture],
      ["touchcancel", onTouchEnd, passiveCapture],
      ["keydown", (e: Event) => this.handleKeyDown(e as KeyboardEvent), true],
      ["scroll", (e: Event) => this.handleScroll(e), passiveCapture],
      ["click", (e: Event) => this.handleClick(e), true],
    ];
    for (const [type, fn, opts] of this.boundListeners) {
      this.deps.addEventListener(type, fn, opts);
    }

    const root = this.deps.getObserverRoot();
    if (root) {
      try {
        this.observer = this.deps.createMutationObserver(() => this.notifyContentActivity());
        this.observer.observe(root, { childList: true, subtree: true, characterData: true });
      } catch {
        this.observer = null;
      }
    }
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.hydrationUntil = 0;
    this.programmaticUntil = 0;
    this.programmaticLastScrollTop = null;
    this.touchStartY = null;
    this.cancelScheduledScroll();

    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    for (const [type, fn] of this.boundListeners) {
      this.deps.removeEventListener(type, fn, true);
    }
    this.boundListeners = [];
  }

  forceScrollToBottom(reason: string): void {
    this.stickyToBottom = true;
    if (HYDRATION_REASONS.has(reason)) {
      this.hydrationUntil = this.deps.now() + HYDRATION_FOLLOW_WINDOW_MS;
      this.lastKnownScrollHeight = 0;
    }
    this.cancelScheduledScroll();
    this.performScrollToBottom();
  }

  scrollIfSticky(_reason: string): void {
    if (this.stickyToBottom) this.performScrollToBottom();
  }

  notifyContentActivity(): void {
    if (!this.started || !this.stickyToBottom) return;
    const container = this.resolveScrollContainer();
    const inHydration = this.deps.now() <= this.hydrationUntil;
    let heightGrew = false;

    if (container) {
      if (container.scrollHeight > this.lastKnownScrollHeight) {
        heightGrew = true;
        this.lastKnownScrollHeight = container.scrollHeight;
      } else if (container.scrollHeight < this.lastKnownScrollHeight) {
        this.lastKnownScrollHeight = container.scrollHeight;
      }
      if (distanceFromBottom(container) <= AT_BOTTOM_EPSILON_PX) return;
    }

    if (!this.isStreaming() && !inHydration && !heightGrew) return;
    this.scheduleFollowScroll();
  }

  private scheduleFollowScroll(): void {
    const isVisible = this.deps.getVisibilityState() === "visible";
    if (isVisible) {
      if (this.rafId !== null) return;
      this.rafId = this.deps.requestAnimationFrame(() => {
        this.rafId = null;
        if (this.started && this.stickyToBottom) this.performScrollToBottom();
      });
      return;
    }
    if (this.bgTimerId !== null) return;
    this.bgTimerId = this.deps.setTimeout(() => {
      this.bgTimerId = null;
      if (this.started && this.stickyToBottom) this.performScrollToBottom();
    }, BACKGROUND_FOLLOW_THROTTLE_MS);
  }

  private cancelScheduledScroll(): void {
    if (this.rafId !== null) {
      this.deps.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.bgTimerId !== null) {
      this.deps.clearTimeout(this.bgTimerId);
      this.bgTimerId = null;
    }
  }

  private isVerticallyScrollable(el: ScrollableElementLike): boolean {
    if (el.scrollHeight <= el.clientHeight + MIN_SCROLLABLE_DELTA_PX) {
      return false;
    }
    const overflowY = (this.deps.getComputedStyle(el).overflowY ?? "")
      .trim()
      .toLowerCase();
    return SCROLLABLE_OVERFLOW_VALUES.has(overflowY);
  }

  private resolveScrollContainer(): ScrollableElementLike | null {
    let fallbackMatched: ScrollableElementLike | null = null;
    for (const selector of PROBE_SELECTORS.chatScrollContainer) {
      const matches = this.deps.querySelectorAll(selector);
      for (const el of matches) {
        if (!fallbackMatched) {
          fallbackMatched = el;
        }
        if (this.isVerticallyScrollable(el)) {
          return el;
        }
      }
    }

    const latestMessage = this.findLatestMessageElement();
    let cursor = latestMessage?.parentElement ?? null;
    while (cursor) {
      if (this.isVerticallyScrollable(cursor)) {
        return cursor;
      }
      cursor = cursor.parentElement ?? null;
    }

    return fallbackMatched;
  }

  private findLatestMessageElement(): ScrollableElementLike | null {
    for (const probe of [
      PROBE_SELECTORS.modelResponses,
      PROBE_SELECTORS.userQueries,
    ]) {
      for (const selector of probe) {
        const matches = this.deps.querySelectorAll(selector);
        if (matches.length > 0) {
          return matches[matches.length - 1] ?? null;
        }
      }
    }
    return null;
  }

  private findVisibleBackToBottomButton(): ScrollableElementLike | null {
    for (const selector of PROBE_SELECTORS.backToBottomButton) {
      const matches = this.deps.querySelectorAll(selector);
      for (const el of matches) {
        if (this.deps.isElementVisible(el)) {
          return el;
        }
      }
    }
    return null;
  }

  private markProgrammaticScroll(
    container: ScrollableElementLike | null,
    durationMs = PROGRAMMATIC_SCROLL_GUARD_MS,
  ): void {
    this.programmaticUntil = this.deps.now() + durationMs;
    this.programmaticContainer = container;
    this.programmaticLastScrollTop = container ? container.scrollTop : null;
  }

  private performScrollToBottom(): boolean {
    const container = this.resolveScrollContainer();
    if (container) {
      this.lastKnownScrollHeight = container.scrollHeight;
      if (distanceFromBottom(container) <= AT_BOTTOM_EPSILON_PX) {
        return true;
      }
      if (this.isVerticallyScrollable(container)) {
        const beforeTop = container.scrollTop;
        this.markProgrammaticScroll(container);
        container.scrollTop = container.scrollHeight;
        this.programmaticLastScrollTop = container.scrollTop;
        if (
          container.scrollTop > beforeTop + 0.5 ||
          distanceFromBottom(container) <= AT_BOTTOM_EPSILON_PX
        ) {
          return true;
        }
      }
    }

    const fab = this.findVisibleBackToBottomButton();
    if (fab && typeof fab.click === "function") {
      this.markProgrammaticScroll(container, FAB_SMOOTH_SCROLL_GUARD_MS);
      fab.click();
      return true;
    }

    const latestMessage = this.findLatestMessageElement();
    if (latestMessage && typeof latestMessage.scrollIntoView === "function") {
      this.markProgrammaticScroll(container, FAB_SMOOTH_SCROLL_GUARD_MS);
      latestMessage.scrollIntoView({ block: "end" });
      return true;
    }

    return false;
  }

  private unlockSticky(): void {
    this.stickyToBottom = false;
    this.hydrationUntil = 0;
    this.programmaticUntil = 0;
    this.programmaticLastScrollTop = null;
    this.cancelScheduledScroll();
  }

  private handleWheel(event: WheelEvent): void {
    if (event.deltaY < 0 && !isNonChatScrollTarget(event.target)) {
      this.unlockSticky();
    }
  }

  private handleTouchStart(event: TouchEvent): void {
    if (isNonChatScrollTarget(event.target)) {
      this.touchStartY = null;
      return;
    }
    const y = event.touches?.[0]?.clientY;
    this.touchStartY = typeof y === "number" ? y : null;
  }

  private handleTouchMove(event: TouchEvent): void {
    if (this.touchStartY === null) {
      return;
    }
    const y = event.touches?.[0]?.clientY;
    if (typeof y === "number" && y - this.touchStartY > TOUCH_UPWARD_DELTA_PX) {
      this.touchStartY = null;
      this.unlockSticky();
    }
  }

  private handleKeyDown(event: KeyboardEvent): void {
    if (isEditableTarget(event.target)) {
      return;
    }
    if (UPWARD_KEYS.has(event.key)) {
      this.unlockSticky();
    }
  }

  private handleScroll(event: Event): void {
    const container = this.resolveScrollContainer();
    if (!container || !this.isVerticallyScrollable(container)) {
      return;
    }
    const target = event.target as ScrollableElementLike | null;
    const doc = typeof document !== "undefined" ? (document as unknown) : null;
    if (target && target !== container && target !== doc) {
      return;
    }

    const dist = distanceFromBottom(container);
    if (
      this.deps.now() <= this.programmaticUntil &&
      (this.programmaticContainer === null || this.programmaticContainer === container)
    ) {
      const movedUp =
        this.programmaticLastScrollTop !== null &&
        container.scrollTop < this.programmaticLastScrollTop - 16;
      if (!movedUp) {
        this.programmaticLastScrollTop = Math.max(
          this.programmaticLastScrollTop ?? 0,
          container.scrollTop,
        );
        return;
      }
    }

    if (dist > UNLOCK_STICKY_DISTANCE_PX) {
      this.unlockSticky();
    } else if (dist <= REARM_STICKY_DISTANCE_PX) {
      this.stickyToBottom = true;
    }
  }

  private handleClick(event: Event): void {
    const target = event.target as ScrollableElementLike | null;
    if (!target) {
      return;
    }
    for (const selector of PROBE_SELECTORS.backToBottomButton) {
      if (target.matches?.(selector) || target.closest?.(selector)) {
        this.stickyToBottom = true;
        this.markProgrammaticScroll(this.resolveScrollContainer(), FAB_SMOOTH_SCROLL_GUARD_MS);
        return;
      }
    }
  }
}
