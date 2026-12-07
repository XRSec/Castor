import {
  STREAM_STALL_WATCHDOG_MS,
  TurnState,
  type TurnSnapshot,
  type TurnState as TurnStateType,
} from "@castor/shared";
import {
  CASTOR_ARM_CLIPBOARD_EVENT,
  CASTOR_CLIPBOARD_CAPTURED_EVENT,
  type ArmClipboardDetail,
  type ClipboardCapturedDetail,
  type DetachedTurnContext,
} from "../shared/messages.js";
import { TurnFsmController } from "./fsm.js";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(
      `${message}: expected ${String(expected)}, got ${String(actual)}`,
    );
  }
}

function assertTrue(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class MockElement {
  tagName: string;
  isConnected = true;
  hidden = false;
  innerText: string;
  textContent: string;
  parentElement: MockElement | null = null;
  children: MockElement[] = [];
  private attrs = new Map<string, string>();
  private onClick?: () => void;

  constructor(
    tagName = "div",
    text = "",
    options?: {
      attrs?: Record<string, string>;
      onClick?: () => void;
    },
  ) {
    this.tagName = tagName.toUpperCase();
    this.innerText = text;
    this.textContent = text;
    if (options?.attrs) {
      for (const [k, v] of Object.entries(options.attrs)) {
        this.attrs.set(k, v);
      }
    }
    this.onClick = options?.onClick;
  }

  appendChild(child: MockElement): MockElement {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  closest(_selector: string): MockElement | null {
    return null;
  }

  getBoundingClientRect(): {
    width: number;
    height: number;
    left: number;
    top: number;
    right: number;
    bottom: number;
  } {
    return { width: 120, height: 28, left: 0, top: 0, right: 120, bottom: 28 };
  }

  getClientRects(): Array<{ width: number; height: number }> {
    return [{ width: 120, height: 28 }];
  }

  querySelectorAll(selector: string): MockElement[] {
    const out: MockElement[] = [];
    const visit = (node: MockElement) => {
      for (const child of node.children) {
        if (matchesSelector(child, selector)) {
          out.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector: string): MockElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  dispatchEvent(_event: unknown): boolean {
    return true;
  }

  click(): void {
    this.onClick?.();
  }
}

function matchesSelector(el: MockElement, selector: string): boolean {
  const tag = el.tagName.toLowerCase();
  if (selector === tag) {
    return true;
  }
  if (
    selector === ".response-footer" &&
    (el.getAttribute("data-role") === "action-bar" ||
      el.getAttribute("data-role") === "action-bar-complete")
  ) {
    return true;
  }
  if (
    selector === ".response-footer.complete" &&
    (el.getAttribute("data-role") === "action-bar-complete" ||
      ((el.getAttribute("class") ?? "").split(/\s+/).includes("response-footer") &&
        (el.getAttribute("class") ?? "").split(/\s+/).includes("complete")))
  ) {
    return true;
  }
  if (
    selector === 'button[aria-label*="Copy" i]' &&
    tag === "button" &&
    (el.getAttribute("aria-label") ?? "").toLowerCase().includes("copy")
  ) {
    return true;
  }
  if (
    selector === 'button[aria-label*="Stop" i]' &&
    tag === "button" &&
    (el.getAttribute("aria-label") ?? "").toLowerCase().includes("stop")
  ) {
    return true;
  }
  if (
    selector === ".markdown" &&
    el.getAttribute("data-role") === "markdown"
  ) {
    return true;
  }
  if (
    selector === 'model-response .markdown[aria-busy="true"]' &&
    el.getAttribute("data-role") === "markdown" &&
    el.getAttribute("aria-busy") === "true"
  ) {
    return true;
  }
  if (
    selector === 'rich-textarea [contenteditable="true"]' &&
    el.getAttribute("contenteditable") === "true"
  ) {
    return true;
  }
  return false;
}

interface DomHarnessState {
  href: string;
  reloadCount: number;
  reloadError?: Error;
  modelResponses: MockElement[];
  userQueries: MockElement[];
  inputEditorVisible: boolean;
  stopButtonVisible: boolean;
  clipboardCaptureText?: string;
}

function installBrowserShim(initialHref: string): {
  state: DomHarnessState;
  resetDom: (href: string) => void;
} {
  const state: DomHarnessState = {
    href: initialHref,
    reloadCount: 0,
    modelResponses: [],
    userQueries: [],
    inputEditorVisible: false,
    stopButtonVisible: false,
  };

  const storage = new Map<string, string>();
  const windowListeners = new Map<string, Set<(event: Event) => void>>();
  let armedClipboardToken: string | null = null;

  class MockHTMLElement extends MockElement {}
  class MockHTMLButtonElement extends MockHTMLElement {}
  class MockMouseEvent {
    type: string;
    constructor(type: string, _init?: unknown) {
      this.type = type;
    }
  }
  class MockCustomEvent<T = unknown> {
    type: string;
    detail: T;
    constructor(type: string, init?: { detail?: T }) {
      this.type = type;
      this.detail = init?.detail as T;
    }
  }
  class MockMutationObserver {
    constructor(_cb: () => void) {}
    observe(): void {}
    disconnect(): void {}
  }

  Object.assign(globalThis, {
    HTMLElement: MockHTMLElement,
    HTMLButtonElement: MockHTMLButtonElement,
    MouseEvent: MockMouseEvent,
    CustomEvent: MockCustomEvent,
    MutationObserver: MockMutationObserver,
  });

  const windowObj = {
    location: {
      get href(): string {
        return state.href;
      },
      set href(val: string) {
        state.href = val;
      },
      reload(): void {
        state.reloadCount += 1;
        if (state.reloadError) {
          throw state.reloadError;
        }
      },
    },
    sessionStorage: {
      getItem(key: string): string | null {
        return storage.get(key) ?? null;
      },
      setItem(key: string, value: string): void {
        storage.set(key, value);
      },
      removeItem(key: string): void {
        storage.delete(key);
      },
    },
    getComputedStyle(_el: unknown): {
      display: string;
      visibility: string;
      opacity: string;
    } {
      return { display: "block", visibility: "visible", opacity: "1" };
    },
    addEventListener(type: string, fn: (event: Event) => void): void {
      let set = windowListeners.get(type);
      if (!set) {
        set = new Set();
        windowListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (event: Event) => void): void {
      windowListeners.get(type)?.delete(fn);
    },
    dispatchEvent(event: Event & { detail?: unknown }): boolean {
      if (event.type === CASTOR_ARM_CLIPBOARD_EVENT) {
        const detail = event.detail as ArmClipboardDetail | undefined;
        armedClipboardToken = detail?.token ?? null;
      }
      const listeners = windowListeners.get(event.type);
      if (listeners) {
        for (const fn of [...listeners]) {
          fn(event);
        }
      }
      return true;
    },
  };

  const makeCopyButton = () =>
    new MockHTMLButtonElement("button", "Copy", {
      attrs: { "aria-label": "Copy" },
      onClick: () => {
        if (armedClipboardToken && state.clipboardCaptureText !== undefined) {
          const token = armedClipboardToken;
          armedClipboardToken = null;
          windowObj.dispatchEvent(
            new MockCustomEvent<ClipboardCapturedDetail>(
              CASTOR_CLIPBOARD_CAPTURED_EVENT,
              {
                detail: {
                  token,
                  text: state.clipboardCaptureText,
                },
              },
            ) as unknown as Event,
          );
        }
      },
    });

  const editorEl = new MockHTMLElement("div", "", {
    attrs: { contenteditable: "true" },
  });
  const stopBtnEl = new MockHTMLButtonElement("button", "Stop", {
    attrs: { "aria-label": "Stop generating" },
  });

  const rootBody = new MockHTMLElement("body");
  const documentObj = {
    title: "",
    body: rootBody,
    documentElement: rootBody,
    querySelectorAll(selector: string): MockElement[] {
      if (selector === "model-response") {
        return state.modelResponses;
      }
      if (selector === "user-query") {
        return state.userQueries;
      }
      if (selector === 'rich-textarea [contenteditable="true"]') {
        return state.inputEditorVisible ? [editorEl] : [];
      }
      if (selector === 'button[aria-label*="Stop" i]') {
        return state.stopButtonVisible ? [stopBtnEl] : [];
      }
      if (selector === 'model-response .markdown[aria-busy="true"]') {
        const out: MockElement[] = [];
        for (const resp of state.modelResponses) {
          out.push(...resp.querySelectorAll(selector));
        }
        return out;
      }
      return [];
    },
    querySelector(selector: string): MockElement | null {
      return this.querySelectorAll(selector)[0] ?? null;
    },
  };

  Object.assign(globalThis, {
    window: windowObj,
    document: documentObj,
  });

  const resetDom = (href: string) => {
    state.href = href;
    state.reloadCount = 0;
    state.reloadError = undefined;
    state.modelResponses = [];
    state.userQueries = [];
    state.inputEditorVisible = false;
    state.stopButtonVisible = false;
    state.clipboardCaptureText = undefined;
    storage.clear();
    armedClipboardToken = null;
  };

  // Helper exposed via closure on state
  (state as DomHarnessState & { makeCopyButton?: () => MockElement }).makeCopyButton =
    makeCopyButton;

  return { state, resetDom };
}

function addModelResponse(
  state: DomHarnessState,
  text: string,
  withCopyActionBar: boolean,
  options?: {
    ariaBusy?: boolean;
    footerComplete?: boolean;
  },
): void {
  const resp = new MockElement("model-response", text);
  const bodyAttrs: Record<string, string> = { "data-role": "markdown" };
  if (options?.ariaBusy) {
    bodyAttrs["aria-busy"] = "true";
  }
  const body = new MockElement("div", text, { attrs: bodyAttrs });
  resp.appendChild(body);
  if (withCopyActionBar || options?.footerComplete) {
    const bar = new MockElement("div", "", {
      attrs: {
        "data-role": options?.footerComplete
          ? "action-bar-complete"
          : "action-bar",
        ...(options?.footerComplete ? { class: "response-footer complete" } : {}),
      },
    });
    if (withCopyActionBar) {
      const makeCopy = (
        state as DomHarnessState & { makeCopyButton?: () => MockElement }
      ).makeCopyButton!;
      bar.appendChild(makeCopy());
    }
    resp.appendChild(bar);
  }
  state.modelResponses.push(resp);
}

function addUserQuery(state: DomHarnessState, text: string): void {
  state.userQueries.push(new MockElement("user-query", text));
}

async function testPendingChatPromotionDoesNotDrift(
  state: DomHarnessState,
  resetDom: (href: string) => void,
): Promise<void> {
  resetDom("https://gemini.google.com/app");
  const events: Array<{ snapshot: TurnSnapshot; prev?: TurnStateType }> = [];
  const detached: DetachedTurnContext[] = [];

  const fsm = new TurnFsmController(
    (snapshot, prev) => {
      events.push({ snapshot, prev });
    },
    {
      onActiveTurnDetached: (ctx) => detached.push(ctx),
    },
  );

  try {
    const res = await fsm.dispatchPromptWithAck("New chat prompt", async () => ({
      ok: true,
    }));
    assertEqual(res.ok, true, "Pending dispatch should succeed");
    assertEqual(events[0]?.snapshot.chatId, "pending", "Initial chatId pending");

    // Gemini assigns real chatId while turn is active
    state.href = "https://gemini.google.com/app/chat-real-123";
    fsm.handleChatSwitch("chat-real-123");

    assertEqual(
      detached.length,
      0,
      "Pending -> realChatId must NOT trigger detached callback",
    );
    assertTrue(
      !events.some((e) => e.snapshot.state === TurnState.ERROR),
      "Pending -> realChatId must NOT emit ERROR",
    );
    assertEqual(
      fsm.getSnapshot().chatId,
      "chat-real-123",
      "Snapshot chatId should promote to real chatId",
    );
    assertEqual(
      fsm.getSnapshot().url,
      "https://gemini.google.com/app/chat-real-123",
      "Snapshot url should promote to real chat url",
    );

    fsm.handleNetworkEvent({
      transport: "fetch",
      phase: "ttfb_200",
      url: "https://gemini.google.com/StreamGenerate",
      timestamp: Date.now(),
    });

    const last = events[events.length - 1]!;
    assertEqual(last.snapshot.state, TurnState.STREAMING, "Should enter STREAMING");
    assertEqual(last.snapshot.chatId, "chat-real-123", "STREAMING keeps real chatId");
  } finally {
    fsm.stop();
  }
}

async function testPreAckDriftFastFailsAndCancelsRetries(
  state: DomHarnessState,
  resetDom: (href: string) => void,
): Promise<void> {
  // Case A -> B
  resetDom("https://gemini.google.com/app/chat-A");
  const events: Array<{ snapshot: TurnSnapshot; prev?: TurnStateType }> = [];
  const detached: DetachedTurnContext[] = [];
  let injectorCalls = 0;

  const fsm = new TurnFsmController(
    (snapshot, prev) => {
      events.push({ snapshot, prev });
    },
    {
      onActiveTurnDetached: (ctx) => detached.push(ctx),
    },
  );

  try {
    await fsm.dispatchPromptWithAck("Hello A", async () => {
      injectorCalls += 1;
      return { ok: true };
    });
    assertEqual(injectorCalls, 1, "Initial injector call should run once");
    assertEqual(fsm.isBusy(), true, "FSM should be busy in DISPATCHING");

    // Navigate away to chat-B before ACK
    state.href = "https://gemini.google.com/app/chat-B";
    fsm.handleChatSwitch("chat-B");

    assertEqual(detached.length, 0, "Pre-ACK drift must NOT emit detached handoff");
    const errorEvent = events.find((e) => e.snapshot.state === TurnState.ERROR);
    assertTrue(Boolean(errorEvent), "Pre-ACK drift must emit TurnState.ERROR");
    assertEqual(
      errorEvent!.snapshot.chatId,
      "chat-A",
      "Pre-ACK ERROR must be anchored to origin chat-A",
    );
    assertEqual(
      errorEvent!.snapshot.url,
      "https://gemini.google.com/app/chat-A",
      "Pre-ACK ERROR url must be origin chat-A url",
    );
    assertTrue(
      (errorEvent!.snapshot.error ?? "").includes("chat-A"),
      "Pre-ACK ERROR message should reference origin chat-A",
    );
    assertTrue(
      !events.some((e) => e.snapshot.chatId === "chat-B"),
      "Must NOT emit any state change for target chat-B",
    );
    assertEqual(fsm.isBusy(), false, "Local FSM must reset to IDLE after drift");
    assertEqual(
      fsm.getSnapshot().state,
      TurnState.IDLE,
      "Local snapshot state should be IDLE",
    );
    assertEqual(
      fsm.getSnapshot().chatId,
      "chat-B",
      "Local snapshot should now reflect chat-B IDLE",
    );

    await sleep(30);
    assertEqual(
      injectorCalls,
      1,
      "Retry loop must abort immediately and NEVER inject into chat-B",
    );
  } finally {
    fsm.stop();
  }

  // Case A -> pending (/app)
  resetDom("https://gemini.google.com/app/chat-A2");
  const events2: Array<{ snapshot: TurnSnapshot; prev?: TurnStateType }> = [];
  const detached2: DetachedTurnContext[] = [];
  let injectorCalls2 = 0;

  const fsm2 = new TurnFsmController(
    (snapshot, prev) => {
      events2.push({ snapshot, prev });
    },
    {
      onActiveTurnDetached: (ctx) => detached2.push(ctx),
    },
  );

  try {
    await fsm2.dispatchPromptWithAck("Hello A2", async () => {
      injectorCalls2 += 1;
      return { ok: true };
    });

    state.href = "https://gemini.google.com/app";
    fsm2.handleChatSwitch("pending");

    assertEqual(detached2.length, 0, "A -> pending Pre-ACK must not detach");
    const err2 = events2.find((e) => e.snapshot.state === TurnState.ERROR);
    assertTrue(Boolean(err2), "A -> pending Pre-ACK must emit ERROR");
    assertEqual(err2!.snapshot.chatId, "chat-A2", "Error anchored to chat-A2");
    assertEqual(fsm2.isBusy(), false, "Local FSM resets to IDLE");
    assertEqual(injectorCalls2, 1, "Injector never called again");
  } finally {
    fsm2.stop();
  }
}

async function testPostAckDriftEmitsDetachedContextWithoutBLeak(
  state: DomHarnessState,
  resetDom: (href: string) => void,
): Promise<void> {
  resetDom("https://gemini.google.com/app/chat-A");
  addUserQuery(state, "old u1");
  addUserQuery(state, "old u2");
  addModelResponse(state, "old r1", true);
  addModelResponse(state, "old r2", true);

  const events: Array<{ snapshot: TurnSnapshot; prev?: TurnStateType }> = [];
  const detached: DetachedTurnContext[] = [];

  const fsm = new TurnFsmController(
    (snapshot, prev) => {
      events.push({ snapshot, prev });
    },
    {
      onActiveTurnDetached: (ctx) => detached.push(ctx),
    },
  );

  try {
    await fsm.dispatchPromptWithAck("Hello A", async () => ({ ok: true }));
    fsm.handleNetworkEvent({
      transport: "fetch",
      phase: "ttfb_200",
      url: "https://gemini.google.com/StreamGenerate",
      timestamp: Date.now(),
    });

    // Simulate live URL changing to B before handleChatSwitch runs: getSnapshot() must stay pinned to A.
    state.href = "https://gemini.google.com/app/chat-B";
    assertEqual(
      fsm.getSnapshot().chatId,
      "chat-A",
      "Active turn snapshot must stay pinned to chat-A despite live URL drift",
    );

    const eventCountBeforeSwitch = events.length;
    fsm.handleChatSwitch("chat-B");

    assertEqual(detached.length, 1, "Post-ACK drift must call onActiveTurnDetached");
    assertEqual(detached[0]!.chatId, "chat-A", "Detached context chatId must be A");
    assertEqual(
      detached[0]!.url,
      "https://gemini.google.com/app/chat-A",
      "Detached context url must be A",
    );
    assertEqual(
      detached[0]!.turnCountBefore,
      2,
      "Detached context must preserve turnCountBefore",
    );
    assertEqual(
      detached[0]!.userQueryCountBefore,
      2,
      "Detached context must preserve userQueryCountBefore",
    );
    assertEqual(
      events.length,
      eventCountBeforeSwitch,
      "Post-ACK drift must NOT emit ERROR or B snapshot to onStateChange",
    );
    assertEqual(fsm.isBusy(), false, "Local FSM must reset to IDLE");
    assertEqual(
      fsm.getSnapshot().state,
      TurnState.IDLE,
      "Local snapshot state should be IDLE",
    );
    assertEqual(
      fsm.getSnapshot().chatId,
      "chat-B",
      "Local snapshot chatId should reflect chat-B after reset",
    );
  } finally {
    fsm.stop();
  }
}

async function testReconcileDetachedTurnSuccessAndFailureWithoutResend(
  state: DomHarnessState,
  resetDom: (href: string) => void,
): Promise<void> {
  // 4a. Hydrates new response + copy button -> extracts markdown & returns IDLE without calling injector
  resetDom("https://gemini.google.com/app/chat-A");
  addUserQuery(state, "u1");
  addUserQuery(state, "u2");
  addModelResponse(state, "old response", true);
  state.clipboardCaptureText = "Recovered markdown from A";

  const events1: Array<{ snapshot: TurnSnapshot; prev?: TurnStateType }> = [];
  let injectorCalls1 = 0;
  const fsm1 = new TurnFsmController(
    (snapshot, prev) => {
      events1.push({ snapshot, prev });
    },
    {
      defaultInjector: async () => {
        injectorCalls1 += 1;
        return { ok: true };
      },
    },
  );

  try {
    const reconcilePromise = fsm1.reconcileDetachedTurn(
      {
        chatId: "chat-A",
        url: "https://gemini.google.com/app/chat-A",
        turnCountBefore: 1,
        userQueryCountBefore: 1,
        autoApprovedTools: [],
      },
      {
        hydrationTimeoutMs: 600,
        settleMs: 120,
        actionBarWaitMs: 150,
        pollIntervalMs: 20,
      },
    );

    await sleep(40);
    addModelResponse(state, "Recovered answer text", true);
    await reconcilePromise;

    assertEqual(
      injectorCalls1,
      0,
      "reconcileDetachedTurn must NEVER call injector on success",
    );
    const final1 = events1[events1.length - 1]!;
    assertEqual(final1.snapshot.state, TurnState.IDLE, "Should transition to IDLE");
    assertEqual(final1.snapshot.chatId, "chat-A", "Snapshot anchored to chat-A");
    assertEqual(
      final1.snapshot.markdown,
      "Recovered markdown from A",
      "Should extract latest markdown",
    );
  } finally {
    fsm1.stop();
  }

  // 4b. No new response appears before settle/timeout -> ERROR without resending prompt
  resetDom("https://gemini.google.com/app/chat-A");
  addUserQuery(state, "u1");
  addModelResponse(state, "old response", true);
  state.inputEditorVisible = true;

  const events2: Array<{ snapshot: TurnSnapshot; prev?: TurnStateType }> = [];
  let injectorCalls2 = 0;
  const fsm2 = new TurnFsmController(
    (snapshot, prev) => {
      events2.push({ snapshot, prev });
    },
    {
      defaultInjector: async () => {
        injectorCalls2 += 1;
        return { ok: true };
      },
    },
  );

  try {
    await fsm2.reconcileDetachedTurn(
      {
        chatId: "chat-A",
        url: "https://gemini.google.com/app/chat-A",
        turnCountBefore: 1,
        userQueryCountBefore: 1,
        autoApprovedTools: [],
      },
      {
        hydrationTimeoutMs: 400,
        settleMs: 60,
        actionBarWaitMs: 60,
        pollIntervalMs: 20,
      },
    );

    assertEqual(
      injectorCalls2,
      0,
      "reconcileDetachedTurn must NEVER resend prompt even when no new response appears",
    );
    const final2 = events2[events2.length - 1]!;
    assertEqual(final2.snapshot.state, TurnState.ERROR, "Should emit ERROR");
    assertEqual(final2.snapshot.chatId, "chat-A", "ERROR anchored to chat-A");
    assertTrue(
      (final2.snapshot.error ?? "").includes("chat-A"),
      "ERROR should mention chat-A",
    );
  } finally {
    fsm2.stop();
  }
}

async function testInternalReloadPendingOnStallWatchdog(
  state: DomHarnessState,
  resetDom: (href: string) => void,
): Promise<void> {
  resetDom("https://gemini.google.com/app/chat-A");
  const fsm = new TurnFsmController(() => {});

  const originalSetTimeout = globalThis.setTimeout;
  // Accelerate only the STREAM_STALL_WATCHDOG_MS timer so the test runs rapidly.
  globalThis.setTimeout = ((
    handler: TimerHandler,
    timeout?: number,
    ...args: unknown[]
  ) => {
    const effectiveDelay =
      timeout === STREAM_STALL_WATCHDOG_MS ? 15 : timeout;
    return originalSetTimeout(handler, effectiveDelay, ...args);
  }) as typeof setTimeout;

  try {
    assertEqual(
      fsm.isInternalReloadPending(),
      false,
      "isInternalReloadPending should be false initially",
    );

    await fsm.dispatchPromptWithAck("Long turn", async () => ({ ok: true }));
    fsm.handleNetworkEvent({
      transport: "fetch",
      phase: "ttfb_200",
      url: "https://gemini.google.com/StreamGenerate",
      timestamp: Date.now(),
    });
    fsm.handleNetworkEvent({
      transport: "fetch",
      phase: "stream_eof",
      url: "https://gemini.google.com/StreamGenerate",
      timestamp: Date.now(),
    });

    await sleep(50);

    assertEqual(
      state.reloadCount,
      1,
      "Stall watchdog should trigger window.location.reload()",
    );
    assertEqual(
      fsm.isInternalReloadPending(),
      true,
      "isInternalReloadPending() must be true after watchdog reload so beforeunload allows self-healing",
    );
    assertEqual(
      fsm.isBusy() && !fsm.isInternalReloadPending(),
      false,
      "beforeunload guard expression must NOT block internal reload",
    );
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    fsm.stop();
  }
}

async function testStaleAriaBusyWithStreamEofAndResponseFooterComplete(
  state: DomHarnessState,
  resetDom: (href: string) => void,
): Promise<void> {
  resetDom("https://gemini.google.com/app/chat-stale-eof");
  const events: Array<{ snapshot: TurnSnapshot; prev?: TurnStateType }> = [];
  const fsm = new TurnFsmController((snapshot, prev) => {
    events.push({ snapshot, prev });
  });

  try {
    await fsm.dispatchPromptWithAck("Explain TypeScript", async () => ({
      ok: true,
    }));
    fsm.handleNetworkEvent({
      transport: "fetch",
      phase: "ttfb_200",
      url: "https://gemini.google.com/StreamGenerate",
      timestamp: Date.now(),
    });
    assertEqual(
      fsm.getSnapshot().state,
      TurnState.STREAMING,
      "Should enter STREAMING after ttfb_200",
    );

    // Response completed in DOM with .response-footer.complete, no stopButton,
    // but .markdown[aria-busy="true"] lingered.
    addModelResponse(state, "TypeScript is a typed superset of JS.", false, {
      ariaBusy: true,
      footerComplete: true,
    });
    fsm.handleNetworkEvent({
      transport: "fetch",
      phase: "stream_eof",
      url: "https://gemini.google.com/StreamGenerate",
      timestamp: Date.now(),
    });

    await sleep(30);

    assertEqual(
      fsm.getSnapshot().state,
      TurnState.IDLE,
      "Lingering aria-busy=true with stream_eof + no stopButton + .response-footer.complete must converge to IDLE",
    );
    assertEqual(fsm.isBusy(), false, "FSM must not remain busy after convergence");

    // Subsequent tick must stay IDLE (no bounce back to STREAMING).
    (fsm as unknown as { evaluateTick: () => void }).evaluateTick();
    assertEqual(
      fsm.getSnapshot().state,
      TurnState.IDLE,
      "FSM must stay IDLE on subsequent ticks despite lingering aria-busy=true",
    );
  } finally {
    fsm.stop();
  }
}

async function testPassiveStaleAriaBusyWithStablePreviewAndCopyButton(
  state: DomHarnessState,
  resetDom: (href: string) => void,
): Promise<void> {
  resetDom("https://gemini.google.com/app/chat-passive-stale");
  const fsm = new TurnFsmController(() => {});
  const realDateNow = Date.now;
  let nowOffset = 0;
  Date.now = () => realDateNow() + nowOffset;

  try {
    // Passively observed tab (NOT locally dispatched): has lingering aria-busy="true"
    // and a visible copyButton, no stopButton.
    addModelResponse(state, "Passive completed response", true, {
      ariaBusy: true,
    });

    const tick = () =>
      (fsm as unknown as { evaluateTick: () => void }).evaluateTick();

    tick();
    assertEqual(
      fsm.getSnapshot().state,
      TurnState.STREAMING,
      "Initial passive observation enters STREAMING before preview stability threshold",
    );

    nowOffset = 900;
    tick();
    assertEqual(
      fsm.getSnapshot().state,
      TurnState.STREAMING,
      "Must remain STREAMING before 1500ms preview stability even when copyButton >= 800ms",
    );

    nowOffset = 1600;
    tick();
    assertEqual(
      fsm.getSnapshot().state,
      TurnState.IDLE,
      "Passively observed lingering aria-busy=true with preview unchanged >= 1500ms and stable copyButton must converge to IDLE",
    );
    assertEqual(fsm.isBusy(), false, "FSM must not remain busy");

    nowOffset = 1800;
    tick();
    assertEqual(
      fsm.getSnapshot().state,
      TurnState.IDLE,
      "FSM must remain IDLE without oscillating",
    );
  } finally {
    Date.now = realDateNow;
    fsm.stop();
  }
}

async function testActiveStopButtonWithAriaBusyStaysStreaming(
  state: DomHarnessState,
  resetDom: (href: string) => void,
): Promise<void> {
  resetDom("https://gemini.google.com/app/chat-active-stop");
  const fsm = new TurnFsmController(() => {});
  const realDateNow = Date.now;
  let nowOffset = 0;
  Date.now = () => realDateNow() + nowOffset;

  try {
    await fsm.dispatchPromptWithAck("Long streaming prompt", async () => ({
      ok: true,
    }));
    fsm.handleNetworkEvent({
      transport: "fetch",
      phase: "ttfb_200",
      url: "https://gemini.google.com/StreamGenerate",
      timestamp: Date.now(),
    });

    state.stopButtonVisible = true;
    addModelResponse(state, "Still generating...", true, {
      ariaBusy: true,
      footerComplete: true,
    });
    fsm.handleNetworkEvent({
      transport: "fetch",
      phase: "stream_eof",
      url: "https://gemini.google.com/StreamGenerate",
      timestamp: Date.now(),
    });

    nowOffset = 2000;
    (fsm as unknown as { evaluateTick: () => void }).evaluateTick();

    assertEqual(
      fsm.getSnapshot().state,
      TurnState.STREAMING,
      "Active stopButton with aria-busy=true must stay STREAMING (no premature IDLE)",
    );
    assertEqual(fsm.isBusy(), true, "FSM must stay busy while stopButton is visible");
  } finally {
    Date.now = realDateNow;
    fsm.stop();
  }
}

async function run(): Promise<void> {
  const { state, resetDom } = installBrowserShim(
    "https://gemini.google.com/app",
  );
  await testPendingChatPromotionDoesNotDrift(state, resetDom);
  await testPreAckDriftFastFailsAndCancelsRetries(state, resetDom);
  await testPostAckDriftEmitsDetachedContextWithoutBLeak(state, resetDom);
  await testReconcileDetachedTurnSuccessAndFailureWithoutResend(
    state,
    resetDom,
  );
  await testInternalReloadPendingOnStallWatchdog(state, resetDom);
  await testStaleAriaBusyWithStreamEofAndResponseFooterComplete(
    state,
    resetDom,
  );
  await testPassiveStaleAriaBusyWithStablePreviewAndCopyButton(
    state,
    resetDom,
  );
  await testActiveStopButtonWithAriaBusyStaysStreaming(state, resetDom);
}

run()
  .then(() => {
    console.log("[fsm.test] PASS");
  })
  .catch((err) => {
    console.error("[fsm.test] FAIL", err);
    throw err;
  });
