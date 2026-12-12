import {
  ChatAutoScrollController,
  type ScrollableElementLike,
} from "./autoScroll.js";
import { PROBE_SELECTORS } from "../dom/selectors.js";

function assertEqual<T>(actual: T, expected: T, message = "assertEqual"): void {
  if (actual !== expected) {
    throw new Error(
      `${message}: expected ${String(expected)}, got ${String(actual)}`,
    );
  }
}

function assertDeepEqual(
  actual: unknown,
  expected: unknown,
  message = "assertDeepEqual",
): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    throw new Error(`${message}: expected ${e}, got ${a}`);
  }
}

const SEL_SCROLL = PROBE_SELECTORS.chatScrollContainer[0]!;
const SEL_FAB = PROBE_SELECTORS.backToBottomButton[0]!;
const SEL_RESPONSE = PROBE_SELECTORS.modelResponses[0]!;

interface MockNode extends ScrollableElementLike {
  scrollHeight: number;
  clientHeight: number;
  overflowY: string;
  visible: boolean;
  clicked: number;
  scrollIntoViewCalls: Array<boolean | ScrollIntoViewOptions | undefined>;
  immovableScrollTop?: boolean;
  matchedSelectors: Set<string>;
}

function createMockElement(
  opts: Partial<MockNode> = {},
): MockNode {
  let _scrollTop = opts.scrollTop ?? 0;
  const node: MockNode = {
    get scrollTop() {
      return _scrollTop;
    },
    set scrollTop(val: number) {
      if (node.immovableScrollTop) {
        return;
      }
      const maxTop = Math.max(0, node.scrollHeight - node.clientHeight);
      _scrollTop = Math.max(0, Math.min(val, maxTop));
    },
    scrollHeight: opts.scrollHeight ?? 1000,
    clientHeight: opts.clientHeight ?? 400,
    overflowY: opts.overflowY ?? "auto",
    visible: opts.visible ?? true,
    clicked: 0,
    scrollIntoViewCalls: [],
    immovableScrollTop: opts.immovableScrollTop ?? false,
    matchedSelectors: opts.matchedSelectors ?? new Set<string>(),
    tagName: opts.tagName ?? "DIV",
    isConnected: opts.isConnected ?? true,
    parentElement: opts.parentElement ?? null,
    isContentEditable: opts.isContentEditable ?? false,
    click() {
      node.clicked += 1;
    },
    scrollIntoView(arg) {
      node.scrollIntoViewCalls.push(arg);
    },
    matches(selector: string) {
      return node.matchedSelectors.has(selector);
    },
    closest(selector: string) {
      return node.matchedSelectors.has(selector)
        ? (node as unknown as Element)
        : null;
    },
    getAttribute(name: string) {
      if (name === "contenteditable" && node.isContentEditable) {
        return "true";
      }
      return null;
    },
  };
  return node;
}

class Harness {
  nowMs = 1000;
  visibilityState: DocumentVisibilityState = "visible";
  streaming = false;
  listeners = new Map<string, Set<(e: unknown) => void>>();
  rafCallbacks = new Map<number, () => void>();
  nextRafId = 1;
  timers = new Map<number, { cb: () => void; ms: number }>();
  nextTimerId = 1;
  observerCallback: MutationCallback | null = null;
  observerDisconnected = false;
  elementsBySelector = new Map<string, MockNode[]>();
  observerRoot: Node | null = {} as Node;

  controller: ChatAutoScrollController;

  constructor() {
    this.controller = new ChatAutoScrollController({
      isStreaming: () => this.streaming,
      deps: {
        querySelectorAll: (sel) => this.elementsBySelector.get(sel) ?? [],
        getComputedStyle: (el) => ({
          overflowY: (el as MockNode).overflowY ?? "visible",
        }),
        isElementVisible: (el) => Boolean((el as MockNode).visible),
        getObserverRoot: () => this.observerRoot,
        getVisibilityState: () => this.visibilityState,
        addEventListener: (type, listener) => {
          let set = this.listeners.get(type);
          if (!set) {
            set = new Set();
            this.listeners.set(type, set);
          }
          set.add(listener as (e: unknown) => void);
        },
        removeEventListener: (type, listener) => {
          this.listeners.get(type)?.delete(listener as (e: unknown) => void);
        },
        createMutationObserver: (cb) => {
          this.observerCallback = cb;
          this.observerDisconnected = false;
          return {
            observe: () => {},
            disconnect: () => {
              this.observerDisconnected = true;
            },
          };
        },
        requestAnimationFrame: (cb) => {
          const id = this.nextRafId++;
          this.rafCallbacks.set(id, cb);
          return id;
        },
        cancelAnimationFrame: (id) => {
          this.rafCallbacks.delete(id);
        },
        setTimeout: (cb, ms) => {
          const id = this.nextTimerId++;
          this.timers.set(id, { cb, ms });
          return id as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeout: (id) => {
          this.timers.delete(id as unknown as number);
        },
        now: () => this.nowMs,
      },
    });
  }

  emit(type: string, event: unknown): void {
    const set = this.listeners.get(type);
    if (!set) {
      return;
    }
    for (const fn of Array.from(set)) {
      fn(event);
    }
  }

  flushRaf(): void {
    const entries = Array.from(this.rafCallbacks.entries());
    this.rafCallbacks.clear();
    for (const [, cb] of entries) {
      cb();
    }
  }

  flushTimers(): void {
    const entries = Array.from(this.timers.entries());
    this.timers.clear();
    for (const [, entry] of entries) {
      entry.cb();
    }
  }

  triggerMutation(): void {
    this.observerCallback?.([], {} as MutationObserver);
  }
}

// (1) Initial load / route switch auto-scrolls to bottom + hydration follow stops on user scroll-up
{
  const h = new Harness();
  const container = createMockElement({
    scrollTop: 0,
    scrollHeight: 1200,
    clientHeight: 400,
  });
  h.elementsBySelector.set(SEL_SCROLL, [container]);

  h.controller.start();
  h.controller.forceScrollToBottom("initial_load");
  assertEqual(h.controller.isStickyToBottom(), true);
  assertEqual(container.scrollTop, 800);

  // Async SPA history hydration grows container within hydration window
  h.nowMs += 1000;
  container.scrollHeight = 1600;
  h.triggerMutation();
  h.flushRaf();
  assertEqual(container.scrollTop, 1200);

  // Route change re-arms hydration follow, then user scrolls up -> immediately stops
  h.controller.forceScrollToBottom("route_change");
  h.emit("wheel", { deltaY: -50 });
  assertEqual(h.controller.isStickyToBottom(), false);

  container.scrollHeight = 2000;
  h.triggerMutation();
  h.flushRaf();
  assertEqual(container.scrollTop, 1200, "Must not follow after user wheel up");
  h.controller.stop();
}

// (2) Streaming growth while stickyToBottom=true auto-follows to bottom (and programmatic scroll doesn't unlock)
{
  const h = new Harness();
  const container = createMockElement({
    scrollTop: 0,
    scrollHeight: 1000,
    clientHeight: 400,
  });
  h.elementsBySelector.set(SEL_SCROLL, [container]);

  h.controller.start();
  h.controller.forceScrollToBottom("send_prompt");
  assertEqual(container.scrollTop, 600);

  // Programmatic scroll event right after scrollToBottom must not unlock sticky
  h.emit("scroll", { target: container });
  assertEqual(h.controller.isStickyToBottom(), true);

  // Streaming grows content
  h.streaming = true;
  container.scrollHeight = 1500;
  h.controller.notifyContentActivity();
  h.flushRaf();
  assertEqual(container.scrollTop, 1100);
  assertEqual(h.controller.isStickyToBottom(), true);

  // Background tab streaming uses setTimeout fallback
  h.visibilityState = "hidden";
  container.scrollHeight = 1800;
  h.controller.notifyContentActivity();
  assertEqual(h.timers.size, 1);
  h.flushTimers();
  assertEqual(container.scrollTop, 1400);
  h.controller.stop();
}

// (3) User upward wheel / touchmove / PageUp-ArrowUp-Home (outside input, ignored inside input) / scroll > 120px
{
  const h = new Harness();
  const container = createMockElement({
    scrollTop: 600,
    scrollHeight: 1000,
    clientHeight: 400,
  });
  h.elementsBySelector.set(SEL_SCROLL, [container]);
  h.controller.start();
  h.streaming = true;

  // Keydown inside editable input must NOT unlock sticky
  const editor = createMockElement({ tagName: "DIV", isContentEditable: true });
  h.emit("keydown", { key: "ArrowUp", target: editor });
  assertEqual(h.controller.isStickyToBottom(), true);

  const textarea = createMockElement({ tagName: "TEXTAREA" });
  h.emit("keydown", { key: "PageUp", target: textarea });
  assertEqual(h.controller.isStickyToBottom(), true);

  // Keydown outside editable input unlocks sticky
  const body = createMockElement({ tagName: "DIV" });
  h.emit("keydown", { key: "PageUp", target: body });
  assertEqual(h.controller.isStickyToBottom(), false);

  // Streaming growth must NOT yank back
  container.scrollHeight = 1400;
  h.controller.notifyContentActivity();
  h.flushRaf();
  assertEqual(container.scrollTop, 600);

  // Re-arm and test touchmove upward (finger drags down -> clientY increases > 8)
  h.controller.forceScrollToBottom("send_prompt");
  assertEqual(h.controller.isStickyToBottom(), true);
  h.emit("touchstart", { touches: [{ clientY: 100 }] });
  h.emit("touchmove", { touches: [{ clientY: 120 }] });
  assertEqual(h.controller.isStickyToBottom(), false);

  // Re-arm and test non-programmatic scroll > 120px from bottom
  h.controller.forceScrollToBottom("send_prompt");
  h.nowMs += 500; // past programmatic guard
  container.scrollTop = 700; // scrollHeight=1400, clientHeight=400 -> dist = 300 > 120
  h.emit("scroll", { target: container });
  assertEqual(h.controller.isStickyToBottom(), false);

  // Also test Home & ArrowUp outside input
  h.controller.forceScrollToBottom("send_prompt");
  h.emit("keydown", { key: "Home", target: body });
  assertEqual(h.controller.isStickyToBottom(), false);

  h.controller.forceScrollToBottom("send_prompt");
  h.emit("keydown", { key: "ArrowUp", target: body });
  assertEqual(h.controller.isStickyToBottom(), false);

  h.controller.stop();
}

// (4) User scrolling back <= 48px OR clicking back-to-bottom-fab re-arms stickyToBottom=true
{
  const h = new Harness();
  const container = createMockElement({
    scrollTop: 200,
    scrollHeight: 1000,
    clientHeight: 400,
  });
  h.elementsBySelector.set(SEL_SCROLL, [container]);
  h.controller.start();

  h.emit("wheel", { deltaY: -20 });
  assertEqual(h.controller.isStickyToBottom(), false);

  // Scroll back to within 48px of bottom (dist = 1000 - 560 - 400 = 40 <= 48)
  container.scrollTop = 560;
  h.emit("scroll", { target: container });
  assertEqual(h.controller.isStickyToBottom(), true);

  // Unlock again, then click back-to-bottom-fab
  h.emit("wheel", { deltaY: -20 });
  assertEqual(h.controller.isStickyToBottom(), false);

  const fab = createMockElement({
    matchedSelectors: new Set([SEL_FAB]),
  });
  container.scrollTop = 100;
  h.emit("click", { target: fab });
  assertEqual(h.controller.isStickyToBottom(), true);
  // Intermediate smooth-scroll frame still > 120px from bottom must NOT falsely unlock
  h.nowMs += 50;
  container.scrollTop = 300;
  h.emit("scroll", { target: container });
  assertEqual(
    h.controller.isStickyToBottom(),
    true,
    "Smooth scroll toward bottom after FAB click must keep sticky armed",
  );
  // Wheel up inside queue UI or sidebar must NOT unlock main chat sticky
  const queueHost = createMockElement({
    matchedSelectors: new Set([
      "#castor-queue-ui-host, bard-sidenav, side-navigation-content, conversations-list",
    ]),
  });
  h.emit("wheel", { deltaY: -40, target: queueHost });
  assertEqual(
    h.controller.isStickyToBottom(),
    true,
    "Wheel inside queue UI / sidebar must not unlock chat sticky",
  );
  h.controller.stop();
}

// (5) Castor forceScrollToBottom (send_prompt / queued_prompt / auto_continue) re-arms sticky and scrolls
{
  const h = new Harness();
  const container = createMockElement({
    scrollTop: 100,
    scrollHeight: 1200,
    clientHeight: 400,
  });
  h.elementsBySelector.set(SEL_SCROLL, [container]);
  h.controller.start();

  for (const reason of ["send_prompt", "queued_prompt", "auto_continue"]) {
    h.emit("wheel", { deltaY: -30 });
    assertEqual(h.controller.isStickyToBottom(), false);
    container.scrollTop = 100;
    h.controller.forceScrollToBottom(reason);
    assertEqual(h.controller.isStickyToBottom(), true);
    assertEqual(container.scrollTop, 800);
  }
  h.controller.stop();
}

// (6) Missing scrollable container (or immovable scrollTop) falls back to fab click, then scrollIntoView
{
  const h = new Harness();
  // Case A: immovable scrollTop falls back to visible back-to-bottom-fab
  const stuckContainer = createMockElement({
    scrollTop: 0,
    scrollHeight: 1000,
    clientHeight: 400,
    immovableScrollTop: true,
  });
  const fab = createMockElement({ visible: true });
  h.elementsBySelector.set(SEL_SCROLL, [
    stuckContainer,
  ]);
  h.elementsBySelector.set(SEL_FAB, [fab]);

  h.controller.forceScrollToBottom("send_prompt");
  assertEqual(fab.clicked, 1);

  // Case B: no scrollable container and no visible fab falls back to scrollIntoView({ block: "end" })
  h.elementsBySelector.clear();
  const hiddenFab = createMockElement({ visible: false });
  const latestMsg = createMockElement();
  h.elementsBySelector.set(SEL_FAB, [hiddenFab]);
  h.elementsBySelector.set(SEL_RESPONSE, [latestMsg]);

  h.controller.forceScrollToBottom("send_prompt");
  assertEqual(hiddenFab.clicked, 0);
  assertEqual(latestMsg.scrollIntoViewCalls.length, 1);
  assertDeepEqual(latestMsg.scrollIntoViewCalls[0], { block: "end" });
}

// (7) stop() cleans up all listeners, observer, and timers
{
  const h = new Harness();
  const container = createMockElement({
    scrollTop: 0,
    scrollHeight: 1000,
    clientHeight: 400,
  });
  h.elementsBySelector.set(SEL_SCROLL, [container]);

  h.controller.start();
  h.streaming = true;
  h.controller.notifyContentActivity();
  assertEqual(h.rafCallbacks.size, 1);

  h.visibilityState = "hidden";
  h.controller.notifyContentActivity();
  assertEqual(h.timers.size, 1);

  h.controller.stop();
  // Idempotent second stop
  h.controller.stop();

  assertEqual(h.observerDisconnected, true);
  assertEqual(h.rafCallbacks.size, 0);
  assertEqual(h.timers.size, 0);
  for (const [, set] of h.listeners) {
    assertEqual(set.size, 0);
  }
}

console.log("[autoScroll.test] PASS");
