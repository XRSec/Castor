/**
 * Purpose: Unit tests for `CastorQueueUi` verifying auto-scroll on new items, scroll preservation, and clean unmount.
 * Context: Uses a lightweight headless DOM mock to run directly via `tsx` and `packages/extension/scripts/run-tests.mjs`.
 * Exports/Usage: Executed directly as a standalone test script; asserts DOM state and timer/listener cleanup.
 * Prerequisites: Requires Node >= 22.18 with `tsx`; no external browser or JSDOM dependency required.
 */
import type { ChatQueueSnapshot, QueuedMessageItem } from "../shared/messages.js";
import { CastorQueueUi, type CastorQueueUiOptions } from "./queueUi.js";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(`${message}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

function assertTrue(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

class MockShadowRoot {
  children: MockElement[] = [];

  append(...nodes: MockElement[]): void {
    this.children.push(...nodes);
  }

  querySelector(selector: string): MockElement | null {
    for (const child of this.children) {
      if (child.matchesSimple(selector)) return child;
      const found = child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }
}

class MockElement {
  readonly tagName: string;
  id = "";
  className = "";
  textContent: string | null = "";
  title = "";
  type = "";
  disabled = false;
  value = "";
  style: Record<string, string> = {};
  children: MockElement[] = [];
  parentElement: MockElement | null = null;
  shadowRoot: MockShadowRoot | null = null;
  scrollTop = 0;
  private readonly attrs = new Map<string, string>();
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();
  private readonly ownerRoot: () => MockElement;

  constructor(tagName: string, ownerRoot: () => MockElement) {
    this.tagName = tagName.toUpperCase();
    this.ownerRoot = ownerRoot;
  }

  get isConnected(): boolean {
    let cur: MockElement | null = this;
    const root = this.ownerRoot();
    while (cur) {
      if (cur === root) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  get scrollHeight(): number {
    return this.hasClass("list") ? this.children.length * 48 : 0;
  }

  get clientHeight(): number {
    return this.hasClass("list") ? Math.min(196, this.children.length * 48) : 0;
  }

  hasClass(name: string): boolean {
    return this.className.split(/\s+/).filter(Boolean).includes(name);
  }

  matchesSimple(selector: string): boolean {
    if (selector.startsWith(".")) return this.hasClass(selector.slice(1));
    if (selector.startsWith("#")) return this.id === selector.slice(1);
    return this.tagName.toLowerCase() === selector.toLowerCase();
  }

  setAttribute(name: string, val: string): void {
    this.attrs.set(name, val);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  attachShadow(_init: { mode: "open" | "closed" }): MockShadowRoot {
    this.shadowRoot = new MockShadowRoot();
    return this.shadowRoot;
  }

  append(...nodes: MockElement[]): void {
    for (const node of nodes) this.appendChild(node);
  }

  appendChild(node: MockElement): MockElement {
    if (node.parentElement) node.remove();
    node.parentElement = this;
    this.children.push(node);
    return node;
  }

  replaceChildren(...nodes: MockElement[]): void {
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    for (const node of nodes) this.appendChild(node);
  }

  remove(): void {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
    this.parentElement = null;
  }

  querySelector(selector: string): MockElement | null {
    for (const child of this.children) {
      if (child.matchesSimple(selector)) return child;
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }

  querySelectorAll(selector: string): MockElement[] {
    const out: MockElement[] = [];
    for (const child of this.children) {
      if (child.matchesSimple(selector)) out.push(child);
      out.push(...child.querySelectorAll(selector));
    }
    return out;
  }

  closest(_selector: string): MockElement | null {
    return null;
  }

  getBoundingClientRect(): DOMRect {
    return {
      width: 0,
      height: 0,
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    };
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(type, list.filter((item) => item !== listener));
  }

  click(): void {
    if (this.disabled) return;
    const list = this.listeners.get("click") ?? [];
    for (const fn of list) {
      fn({ preventDefault: () => undefined, stopPropagation: () => undefined });
    }
  }

  dispatchInput(): void {
    const list = this.listeners.get("input") ?? [];
    for (const fn of list) {
      fn({ preventDefault: () => undefined, stopPropagation: () => undefined });
    }
  }

  focus(): void {}

  setSelectionRange(_start: number, _end: number): void {}
}

interface DomHarness {
  document: {
    documentElement: MockElement;
    body: MockElement;
    createElement: (tag: string) => MockElement;
    getElementById: (id: string) => MockElement | null;
    querySelector: (selector: string) => MockElement | null;
    querySelectorAll: (selector: string) => MockElement[];
  };
  window: {
    location: { href: string };
    innerWidth: number;
    innerHeight: number;
    addEventListener: (type: string, fn: unknown) => void;
    removeEventListener: (type: string, fn: unknown) => void;
    getComputedStyle: () => { backgroundColor: string };
    matchMedia: () => {
      matches: boolean;
      addEventListener: (type: string, fn: unknown) => void;
      removeEventListener: (type: string, fn: unknown) => void;
    };
  };
  windowListeners: Map<string, Set<unknown>>;
  mediaListeners: Set<unknown>;
  activeIntervals: Set<ReturnType<typeof setInterval>>;
  restore: () => void;
}

function installDomHarness(): DomHarness {
  const prevDoc = (globalThis as Record<string, unknown>).document;
  const prevWin = (globalThis as Record<string, unknown>).window;
  const prevSetInterval = globalThis.setInterval;
  const prevClearInterval = globalThis.clearInterval;

  let docEl: MockElement;
  const rootRef = () => docEl;
  docEl = new MockElement("html", rootRef);
  const body = new MockElement("body", rootRef);
  docEl.appendChild(body);

  const windowListeners = new Map<string, Set<unknown>>();
  const mediaListeners = new Set<unknown>();
  const activeIntervals = new Set<ReturnType<typeof setInterval>>();

  const mockDocument = {
    documentElement: docEl,
    body,
    createElement: (tag: string) => new MockElement(tag, rootRef),
    getElementById: (id: string) => docEl.querySelector(`#${id}`),
    querySelector: (_selector: string) => null,
    querySelectorAll: (_selector: string) => [],
  };

  const mockWindow = {
    location: { href: "https://gemini.google.com/app/chat-1" },
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: (type: string, fn: unknown) => {
      const set = windowListeners.get(type) ?? new Set<unknown>();
      set.add(fn);
      windowListeners.set(type, set);
    },
    removeEventListener: (type: string, fn: unknown) => {
      windowListeners.get(type)?.delete(fn);
    },
    getComputedStyle: () => ({ backgroundColor: "rgb(30, 31, 32)" }),
    matchMedia: () => ({
      matches: true,
      addEventListener: (_type: string, fn: unknown) => {
        mediaListeners.add(fn);
      },
      removeEventListener: (_type: string, fn: unknown) => {
        mediaListeners.delete(fn);
      },
    }),
  };

  globalThis.setInterval = ((handler: TimerHandler, timeout?: number) => {
    const id = prevSetInterval(handler, timeout);
    activeIntervals.add(id);
    return id;
  }) as typeof setInterval;

  globalThis.clearInterval = ((id?: ReturnType<typeof setInterval>) => {
    if (id !== undefined) activeIntervals.delete(id);
    prevClearInterval(id);
  }) as typeof clearInterval;

  (globalThis as Record<string, unknown>).document = mockDocument;
  (globalThis as Record<string, unknown>).window = mockWindow;

  return {
    document: mockDocument,
    window: mockWindow,
    windowListeners,
    mediaListeners,
    activeIntervals,
    restore: () => {
      for (const id of activeIntervals) prevClearInterval(id);
      activeIntervals.clear();
      globalThis.setInterval = prevSetInterval;
      globalThis.clearInterval = prevClearInterval;
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDoc;
      if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWin;
    },
  };
}

function makeItems(count: number, prefix = "id"): QueuedMessageItem[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `${prefix}-${idx + 1}`,
    text: `Queued message ${idx + 1}`,
    createdAt: 1000 + idx,
    status: "pending" as const,
  }));
}

function makeQueue(
  items: QueuedMessageItem[],
  overrides?: Partial<ChatQueueSnapshot>,
): ChatQueueSnapshot {
  return {
    chatKey: "chat-1",
    items,
    paused: false,
    updatedAt: 2000,
    ...overrides,
  };
}

function getListElement(harness: DomHarness): MockElement {
  const host = harness.document.getElementById("castor-queue-ui-host");
  assertTrue(host !== null, "Queue UI host should be mounted");
  const list = host!.shadowRoot?.querySelector(".list") ?? null;
  assertTrue(list !== null, "Queue list element should be rendered");
  return list!;
}

function makeCallbacks(
  onEdit?: (itemId: string, text: string) => void,
  overrides?: Partial<CastorQueueUiOptions>,
): CastorQueueUiOptions {
  return {
    onEnqueueFromInput: () => undefined,
    onRemove: () => undefined,
    onMove: () => undefined,
    onEdit: onEdit ?? (() => undefined),
    onRefill: () => undefined,
    onClear: () => undefined,
    onSetPaused: () => undefined,
    onDispatchNext: () => undefined,
    ...overrides,
  };
}

function testAutoScrollOnNewItemEvenWhenScrolledUp(): void {
  const harness = installDomHarness();
  const ui = new CastorQueueUi(makeCallbacks());
  try {
    ui.mount();
    const initialItems = makeItems(6);
    ui.setQueue(makeQueue(initialItems));

    const list1 = getListElement(harness);
    assertEqual(list1.scrollHeight, 288, "Overflowing 6-item list scrollHeight");
    assertEqual(list1.scrollTop, list1.scrollHeight, "Initial items scroll to bottom");

    // Simulate user scrolling up well away from bottom (> 24px).
    list1.scrollTop = 36;

    // Add a new 7th item; should auto-scroll to bottom despite scrolled-up state.
    ui.setQueue(makeQueue(makeItems(7)));
    const list2 = getListElement(harness);
    assertEqual(list2.scrollHeight, 336, "7-item list scrollHeight");
    assertEqual(list2.scrollTop, list2.scrollHeight, "New item scrolls list to bottom");
  } finally {
    ui.unmount();
    harness.restore();
  }
}

function testNonAddingRerendersPreserveScrollTopWhenScrolledUp(): void {
  const harness = installDomHarness();
  let editedRecord: { id: string; text: string } | null = null;
  const ui = new CastorQueueUi(
    makeCallbacks((id, text) => {
      editedRecord = { id, text };
    }),
  );
  try {
    ui.mount();
    let items = makeItems(6);
    ui.setQueue(makeQueue(items));

    // Scroll up far from bottom (288 - 40 - 196 = 52 > 24).
    getListElement(harness).scrollTop = 40;

    // 1. Status change pending -> dispatching
    items = items.map((item, idx) =>
      idx === 0 ? { ...item, status: "dispatching" as const } : item,
    );
    ui.setQueue(makeQueue(items));
    assertEqual(getListElement(harness).scrollTop, 40, "Status change preserves scrollTop");

    // 2. Pause & resume
    ui.setQueue(makeQueue(items, { paused: true, pauseReason: "Manual pause" }));
    assertEqual(getListElement(harness).scrollTop, 40, "Pause preserves scrollTop");
    ui.setQueue(makeQueue(items, { paused: false }));
    assertEqual(getListElement(harness).scrollTop, 40, "Resume preserves scrollTop");

    // 3. Reorder up/down (swap items 2 and 3)
    const reordered = [items[0]!, items[2]!, items[1]!, ...items.slice(3)];
    ui.setQueue(makeQueue(reordered));
    assertEqual(getListElement(harness).scrollTop, 40, "Reorder preserves scrollTop");

    // 4. Inline edit + save
    const editBtn = getListElement(harness)
      .querySelectorAll("button")
      .find((btn) => btn.textContent === "编辑" && !btn.disabled);
    assertTrue(editBtn !== undefined, "Edit button should exist");
    editBtn!.click();
    assertEqual(getListElement(harness).scrollTop, 40, "Opening inline editor preserves scrollTop");

    const textarea = getListElement(harness).querySelector(".edit-input");
    assertTrue(textarea !== null, "Inline edit textarea should render");
    textarea!.value = "Updated queued prompt";
    textarea!.dispatchInput();
    const saveBtn = getListElement(harness)
      .querySelectorAll("button")
      .find((btn) => btn.textContent === "保存");
    assertTrue(saveBtn !== undefined, "Save button should exist");
    saveBtn!.click();
    assertTrue(editedRecord !== null, "Save button should trigger onEdit");
    assertEqual(getListElement(harness).scrollTop, 40, "Saving inline edit preserves scrollTop");

    // 5. setPageState redraw
    ui.setPageState({ isBusy: true, hasDraft: true });
    assertEqual(getListElement(harness).scrollTop, 40, "setPageState redraw preserves scrollTop");
  } finally {
    ui.unmount();
    harness.restore();
  }
}

function testNearBottomStaysPinnedOnRerender(): void {
  const harness = installDomHarness();
  const ui = new CastorQueueUi(makeCallbacks());
  try {
    ui.mount();
    const items = makeItems(6);
    ui.setQueue(makeQueue(items));

    // scrollHeight=288, clientHeight=196 -> bottom is 92; 72 is 20px away (<= 24px).
    getListElement(harness).scrollTop = 72;

    ui.setQueue(makeQueue(items, { paused: true }));
    const listAfter = getListElement(harness);
    assertEqual(listAfter.scrollTop, listAfter.scrollHeight, "Near-bottom stays pinned to bottom");
  } finally {
    ui.unmount();
    harness.restore();
  }
}

function testItemRemovalPreservesScrollTopWhenScrolledUp(): void {
  const harness = installDomHarness();
  const ui = new CastorQueueUi(makeCallbacks());
  try {
    ui.mount();
    const items = makeItems(7);
    ui.setQueue(makeQueue(items));

    // scrollHeight=336, clientHeight=196 -> scrollTop=42 is well above bottom.
    getListElement(harness).scrollTop = 42;

    ui.setQueue(makeQueue(items.slice(0, 6)));
    assertEqual(getListElement(harness).scrollTop, 42, "Item removal preserves scrollTop");
  } finally {
    ui.unmount();
    harness.restore();
  }
}

function testUnmountAndCollapseChatSwitchReset(): void {
  const harness = installDomHarness();
  const ui = new CastorQueueUi(makeCallbacks());
  try {
    ui.mount();
    assertEqual(harness.activeIntervals.size, 1, "mount registers refresh interval");
    assertTrue((harness.windowListeners.get("resize")?.size ?? 0) === 1, "mount registers resize listener");
    assertTrue(harness.mediaListeners.size === 1, "mount registers media listener");

    ui.setQueue(makeQueue(makeItems(6)));
    getListElement(harness).scrollTop = 30;

    // Collapse then expand without adding items should NOT scroll to bottom.
    const host = harness.document.getElementById("castor-queue-ui-host")!;
    const collapseBtn = host.shadowRoot!
      .querySelector(".queue-card")!
      .querySelectorAll("button")
      .find((btn) => btn.textContent === "收起");
    assertTrue(collapseBtn !== undefined, "Collapse button should exist");
    collapseBtn!.click();
    assertEqual(host.shadowRoot!.querySelector(".list"), null, "Collapsed state hides list");

    const expandBtn = host.shadowRoot!
      .querySelector(".queue-card")!
      .querySelectorAll("button")
      .find((btn) => btn.textContent === "展开");
    assertTrue(expandBtn !== undefined, "Expand button should exist");
    expandBtn!.click();
    assertEqual(
      getListElement(harness).scrollTop,
      0,
      "Expanding existing items does not treat them as newly added",
    );

    // Switching chatKey resets prevItemIds so new chat's items scroll to bottom.
    getListElement(harness).scrollTop = 25;
    ui.setQueue(makeQueue(makeItems(6, "chat2"), { chatKey: "chat-2" }));
    const chat2List = getListElement(harness);
    assertEqual(chat2List.scrollTop, chat2List.scrollHeight, "New chatKey scrolls to bottom");

    // unmount() cleans up DOM, listeners, timers, and scroll tracking state.
    ui.unmount();
    assertEqual(harness.document.getElementById("castor-queue-ui-host"), null, "unmount removes host");
    assertEqual(harness.activeIntervals.size, 0, "unmount clears refresh interval");
    assertEqual(harness.windowListeners.get("resize")?.size ?? 0, 0, "unmount removes resize listener");
    assertEqual(harness.windowListeners.get("scroll")?.size ?? 0, 0, "unmount removes scroll listener");
    assertEqual(harness.mediaListeners.size, 0, "unmount removes media listener");

    // Remounting after unmount treats existing queue as fresh render (prevItemIds was reset).
    ui.mount();
    const remountList = getListElement(harness);
    assertEqual(remountList.scrollTop, remountList.scrollHeight, "Remount after unmount resets prevItemIds");
  } finally {
    ui.unmount();
    harness.restore();
  }
}

function testAttachmentBadgeEditRefillAndPill(): void {
  const harness = installDomHarness();
  let edited = null as { id: string; text: string } | null;
  let refilled = null as { id: string; text: string; hasAttachments?: boolean } | null;
  let enqueueClicked = 0;
  const ui = new CastorQueueUi(
    makeCallbacks(
      (id, text) => {
        edited = { id, text };
      },
      {
        onRefill: (id, text, hasAttachments) => {
          refilled = { id, text, hasAttachments };
        },
        onEnqueueFromInput: () => {
          enqueueClicked += 1;
        },
      },
    ),
  );
  try {
    ui.mount();
    ui.setPageState({ isBusy: true, hasDraft: true });
    const host = harness.document.getElementById("castor-queue-ui-host")!;
    const pill = host.shadowRoot!.querySelector(".enqueue-pill");
    assertTrue(pill !== null, "Enqueue pill renders when busy with draft/attachments");
    pill!.click();
    assertEqual(enqueueClicked, 1, "Clicking enqueue pill invokes onEnqueueFromInput");

    const items: QueuedMessageItem[] = [
      {
        id: "att-1",
        text: "",
        attachments: [
          { id: "f1", name: "shot.png", mimeType: "image/png", sizeBytes: 120 },
          { id: "f2", name: "shot2.png", mimeType: "image/png", sizeBytes: 240 },
        ],
        createdAt: 1000,
        status: "pending",
      },
      {
        id: "txt-1",
        text: "text only",
        createdAt: 1001,
        status: "pending",
      },
    ];
    ui.setQueue(makeQueue(items));

    const list = getListElement(harness);
    const attBadge = list.querySelector(".att-badge");
    assertEqual(attBadge?.textContent, "🖼 2", "Renders image attachment badge");
    assertEqual(attBadge?.title, "shot.png, shot2.png", "Badge title lists filenames");
    const preview = list.querySelector(".preview");
    assertTrue(
      Boolean(preview?.textContent?.includes("[2 个附件] shot.png")),
      "Pure-attachment item renders placeholder summary",
    );

    const refillBtns = list.querySelectorAll("button").filter((b) => b.textContent === "回填");
    refillBtns[0]!.click();
    assertEqual(refilled?.id, "att-1", "Refill passes itemId");
    assertEqual(refilled?.hasAttachments, true, "Refill passes hasAttachments=true for attachment item");
    refillBtns[1]!.click();
    assertEqual(refilled?.hasAttachments, false, "Refill passes hasAttachments=false for text-only item");

    // Inline edit of attachment item allows saving empty text
    const editBtns = list.querySelectorAll("button").filter((b) => b.textContent === "编辑");
    editBtns[0]!.click();
    const textarea = getListElement(harness).querySelector(".edit-input")!;
    textarea.value = "   ";
    textarea.dispatchInput();
    const saveBtn = getListElement(harness).querySelectorAll("button").find((b) => b.textContent === "保存")!;
    saveBtn.click();
    assertTrue(edited !== null && edited.text === "", "Saves empty text when item has attachments");
  } finally {
    ui.unmount();
    harness.restore();
  }
}

function run(): void {
  testAutoScrollOnNewItemEvenWhenScrolledUp();
  testNonAddingRerendersPreserveScrollTopWhenScrolledUp();
  testNearBottomStaysPinnedOnRerender();
  testItemRemovalPreservesScrollTopWhenScrolledUp();
  testUnmountAndCollapseChatSwitchReset();
  testAttachmentBadgeEditRefillAndPill();
  console.log("[queueUi.test] PASS");
}

run();
