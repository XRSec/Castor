import {
  AUTO_CONTINUE_PROMPT,
  MAX_AUTO_CONTINUE_ROUNDS,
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

async function testAutoContinuePriorityOverQueuedPrompt(
  state: DomHarnessState,
  resetDom: (href: string) => void,
): Promise<void> {
  resetDom("https://gemini.google.com/app/chat-priority");
  const events: Array<{ snapshot: TurnSnapshot; prev?: TurnStateType }> = [];
  const injectorCalls: Array<{
    prompt: string;
    options?: { preserveDraft?: boolean };
  }> = [];
  const injector = async (
    prompt: string,
    options?: { preserveDraft?: boolean },
  ): Promise<{ ok: boolean }> => {
    injectorCalls.push({ prompt, options });
    return { ok: true };
  };

  const fsm = new TurnFsmController(
    (snapshot, prev) => {
      events.push({ snapshot, prev });
    },
    { defaultInjector: injector },
  );

  const realDateNow = Date.now;
  let nowOffset = 0;
  Date.now = () => realDateNow() + nowOffset;

  const tick = () =>
    (fsm as unknown as { evaluateTick: () => void }).evaluateTick();

  try {
    // 1. Initial prompt starts turn
    const initRes = await fsm.dispatchPromptWithAck("Start multi-step work", injector);
    assertTrue(initRes.ok, "Initial dispatch should succeed");
    fsm.handleNetworkEvent({
      transport: "fetch",
      phase: "ttfb_200",
      url: "https://gemini.google.com/StreamGenerate",
      timestamp: Date.now(),
    });

    // Reply 1 asks user to reply "继续" -> triggers auto-continue without transitioning to IDLE
    addModelResponse(state, "步骤 1 已完成，请回复“继续”让我继续执行。", true);
    tick();
    nowOffset += 900;
    tick();
    await sleep(10);

    assertEqual(
      injectorCalls.length,
      2,
      "Auto-continue should invoke injector immediately before IDLE",
    );
    assertEqual(
      injectorCalls[1]!.prompt,
      AUTO_CONTINUE_PROMPT,
      "Auto-continue must send AUTO_CONTINUE_PROMPT",
    );
    assertEqual(
      injectorCalls[1]!.options?.preserveDraft,
      true,
      "Auto-continue MUST pass preserveDraft: true",
    );
    assertTrue(
      !events.some((e) => e.snapshot.state === TurnState.IDLE),
      "FSM MUST NOT transition to IDLE while auto-continue takes priority",
    );
    assertTrue(fsm.isBusy(), "FSM must remain busy during auto-continue");

    // 2. Auto-continue response completes cleanly -> FSM transitions to IDLE
    fsm.handleNetworkEvent({
      transport: "fetch",
      phase: "ttfb_200",
      url: "https://gemini.google.com/StreamGenerate",
      timestamp: Date.now(),
    });
    addModelResponse(state, "步骤 2 全部完成。", true);
    tick();
    nowOffset += 900;
    tick();

    const idleEventsAfterAutoContinue = events.filter(
      (e) => e.snapshot.state === TurnState.IDLE,
    );
    assertEqual(
      idleEventsAfterAutoContinue.length,
      1,
      "FSM should transition to IDLE once auto-continue finishes cleanly",
    );
    assertEqual(fsm.isBusy(), false, "FSM must be idle after auto-continue finishes");

    // 3. Exhaust MAX_AUTO_CONTINUE_ROUNDS on a turn, verify IDLE transition,
    // then verify queued prompt resets autoContinueCount=0 so auto-continue works again.
    await fsm.dispatchPromptWithAck("Max rounds prompt", injector);
    for (let round = 0; round < MAX_AUTO_CONTINUE_ROUNDS; round += 1) {
      fsm.handleNetworkEvent({
        transport: "fetch",
        phase: "ttfb_200",
        url: "https://gemini.google.com/StreamGenerate",
        timestamp: Date.now(),
      });
      addModelResponse(state, `轮次 ${round + 1}，请回复“继续”。`, true);
      tick();
      nowOffset += 900;
      tick();
      await sleep(10);
      assertTrue(
        fsm.isBusy(),
        `Round ${round + 1} auto-continue must keep FSM busy without IDLE`,
      );
    }

    // Now on the (MAX_AUTO_CONTINUE_ROUNDS + 1)-th response, even if it asks to continue,
    // cap is reached so FSM transitions to IDLE.
    fsm.handleNetworkEvent({
      transport: "fetch",
      phase: "ttfb_200",
      url: "https://gemini.google.com/StreamGenerate",
      timestamp: Date.now(),
    });
    addModelResponse(state, "已达上限，请回复“继续”。", true);
    tick();
    nowOffset += 900;
    tick();
    assertEqual(
      events.filter((e) => e.snapshot.state === TurnState.IDLE).length,
      2,
      "FSM must transition to IDLE once MAX_AUTO_CONTINUE_ROUNDS is reached",
    );
    assertEqual(fsm.isBusy(), false, "FSM is idle after hitting round cap");

    const callsBeforeQueue = injectorCalls.length;
    const queueRes = await fsm.dispatchPromptWithAck(
      "Queued follow-up task",
      injector,
      { preserveDraft: true },
    );
    assertTrue(queueRes.ok, "Queued prompt dispatch should succeed");
    assertEqual(
      injectorCalls[callsBeforeQueue]!.prompt,
      "Queued follow-up task",
      "Queued prompt should be injected",
    );
    assertEqual(
      injectorCalls[callsBeforeQueue]!.options?.preserveDraft,
      true,
      "Queued prompt dispatch MUST forward preserveDraft: true",
    );

    fsm.handleNetworkEvent({
      transport: "fetch",
      phase: "ttfb_200",
      url: "https://gemini.google.com/StreamGenerate",
      timestamp: Date.now(),
    });
    addModelResponse(state, "队列任务第一段完成，请回复“继续”执行下一段。", true);
    tick();
    nowOffset += 900;
    tick();
    await sleep(10);

    assertEqual(
      injectorCalls.length,
      callsBeforeQueue + 2,
      "Queued prompt must reset autoContinueCount=0 so auto-continue triggers again",
    );
    assertEqual(
      injectorCalls[callsBeforeQueue + 1]!.prompt,
      AUTO_CONTINUE_PROMPT,
      "Second turn auto-continue sends AUTO_CONTINUE_PROMPT",
    );
    assertEqual(
      injectorCalls[callsBeforeQueue + 1]!.options?.preserveDraft,
      true,
      "Second turn auto-continue passes preserveDraft: true",
    );
    assertEqual(
      events.filter((e) => e.snapshot.state === TurnState.IDLE).length,
      2,
      "Must NOT emit another IDLE while queued prompt's auto-continue is active",
    );
    assertTrue(fsm.isBusy(), "FSM stays busy during queued prompt auto-continue");

    // 4. Finish queued prompt's auto-continue cleanly
    fsm.handleNetworkEvent({
      transport: "fetch",
      phase: "ttfb_200",
      url: "https://gemini.google.com/StreamGenerate",
      timestamp: Date.now(),
    });
    addModelResponse(state, "队列任务已全部结束。", true);
    tick();
    nowOffset += 900;
    tick();

    assertEqual(
      events.filter((e) => e.snapshot.state === TurnState.IDLE).length,
      3,
      "FSM transitions to IDLE after queued prompt and its auto-continue finish",
    );
    assertEqual(fsm.isBusy(), false, "FSM returns to idle at end of lifecycle");
  } finally {
    Date.now = realDateNow;
    fsm.stop();
  }
}

async function testReconcileDetachedTurnTriggersAutoContinueWithoutIdle(
  state: DomHarnessState,
  resetDom: (href: string) => void,
): Promise<void> {
  resetDom("https://gemini.google.com/app/chat-detached-ac");
  addUserQuery(state, "u1");
  addModelResponse(state, "old response", true);

  const events: Array<{ snapshot: TurnSnapshot; prev?: TurnStateType }> = [];
  const injectorCalls: Array<{
    prompt: string;
    options?: { preserveDraft?: boolean };
  }> = [];

  const fsm = new TurnFsmController(
    (snapshot, prev) => {
      events.push({ snapshot, prev });
    },
    {
      defaultInjector: async (prompt, options) => {
        injectorCalls.push({ prompt, options });
        return { ok: true };
      },
    },
  );

  try {
    const reconcilePromise = fsm.reconcileDetachedTurn(
      {
        chatId: "chat-detached-ac",
        url: "https://gemini.google.com/app/chat-detached-ac",
        turnCountBefore: 1,
        userQueryCountBefore: 1,
        autoApprovedTools: [],
      },
      {
        hydrationTimeoutMs: 600,
        settleMs: 120,
        actionBarWaitMs: 200,
        pollIntervalMs: 20,
      },
    );

    await sleep(40);
    // Use footerComplete without copyButton so we also cover footerComplete in reconciliation.
    addModelResponse(state, "步骤 1 完成，请回复“继续”让我继续执行。", false, {
      footerComplete: true,
    });
    await reconcilePromise;

    assertEqual(
      injectorCalls.length,
      1,
      "reconcileDetachedTurn must trigger auto-continue when reply asks to continue",
    );
    assertEqual(
      injectorCalls[0]!.prompt,
      AUTO_CONTINUE_PROMPT,
      "Detached reconcile auto-continue must send AUTO_CONTINUE_PROMPT",
    );
    assertEqual(
      injectorCalls[0]!.options?.preserveDraft,
      true,
      "Detached reconcile auto-continue must pass preserveDraft: true",
    );
    assertTrue(
      !events.some((e) => e.snapshot.state === TurnState.IDLE),
      "reconcileDetachedTurn must NOT transition to IDLE before auto-continue",
    );
    assertTrue(fsm.isBusy(), "FSM must remain busy during reconciled auto-continue");
  } finally {
    fsm.stop();
  }
}

async function testReconcileAfterReloadTriggersAutoContinueWithoutIdle(
  state: DomHarnessState,
  resetDom: (href: string) => void,
): Promise<void> {
  resetDom("https://gemini.google.com/app/chat-reload-ac");
  addUserQuery(state, "u1");
  addModelResponse(state, "old response", true);
  state.clipboardCaptureText = "第一段完成，请发“继续”";

  window.sessionStorage.setItem(
    "castor:active_turn_watchdog",
    JSON.stringify({
      chatId: "chat-reload-ac",
      url: "https://gemini.google.com/app/chat-reload-ac",
      prompt: "Run multi-step task",
      turnCountBefore: 1,
      userQueryCountBefore: 1,
      autoApprovedTools: [],
      reloadAttempted: true,
      savedAt: Date.now(),
    }),
  );

  const events: Array<{ snapshot: TurnSnapshot; prev?: TurnStateType }> = [];
  const injectorCalls: Array<{
    prompt: string;
    options?: { preserveDraft?: boolean };
  }> = [];

  const fsm = new TurnFsmController((snapshot, prev) => {
    events.push({ snapshot, prev });
  });

  try {
    addModelResponse(state, "第一段完成，请发“继续”", true);
    await fsm.reconcileAfterReloadIfNeeded(async (prompt, options) => {
      injectorCalls.push({ prompt, options });
      return { ok: true };
    });

    assertEqual(
      injectorCalls.length,
      1,
      "reconcileAfterReloadIfNeeded must trigger auto-continue when reply asks to continue",
    );
    assertEqual(
      injectorCalls[0]!.prompt,
      AUTO_CONTINUE_PROMPT,
      "Reload reconcile auto-continue must send AUTO_CONTINUE_PROMPT",
    );
    assertEqual(
      injectorCalls[0]!.options?.preserveDraft,
      true,
      "Reload reconcile auto-continue must pass preserveDraft: true",
    );
    assertTrue(
      !events.some((e) => e.snapshot.state === TurnState.IDLE),
      "reconcileAfterReloadIfNeeded must NOT transition to IDLE before auto-continue",
    );
    assertTrue(fsm.isBusy(), "FSM must remain busy after reload reconcile auto-continue");
  } finally {
    fsm.stop();
  }
}

async function testFooterCompleteWithoutCopyButtonDrivesCompletionAndAutoContinue(
  state: DomHarnessState,
  resetDom: (href: string) => void,
): Promise<void> {
  resetDom("https://gemini.google.com/app/chat-footer-only");
  const events: Array<{ snapshot: TurnSnapshot; prev?: TurnStateType }> = [];
  const injectorCalls: Array<{
    prompt: string;
    options?: { preserveDraft?: boolean };
  }> = [];
  const injector = async (
    prompt: string,
    options?: { preserveDraft?: boolean },
  ): Promise<{ ok: boolean }> => {
    injectorCalls.push({ prompt, options });
    return { ok: true };
  };

  const fsm = new TurnFsmController(
    (snapshot, prev) => {
      events.push({ snapshot, prev });
    },
    { defaultInjector: injector },
  );

  const realDateNow = Date.now;
  let nowOffset = 0;
  Date.now = () => realDateNow() + nowOffset;
  const tick = () =>
    (fsm as unknown as { evaluateTick: () => void }).evaluateTick();

  try {
    await fsm.dispatchPromptWithAck("Start background task", injector);
    fsm.handleNetworkEvent({
      transport: "fetch",
      phase: "ttfb_200",
      url: "https://gemini.google.com/StreamGenerate",
      timestamp: Date.now(),
    });

    // Background tab / hover CSS: no visible copyButton, only .response-footer.complete.
    addModelResponse(state, 'Step 1 done. Reply "continue"', false, {
      footerComplete: true,
    });
    tick();
    assertEqual(
      injectorCalls.length,
      1,
      "Must NOT complete immediately before ACTION_BAR_STABLE_MS",
    );

    nowOffset += 500;
    tick();
    assertEqual(
      injectorCalls.length,
      1,
      "Must NOT complete at 500ms (< ACTION_BAR_STABLE_MS)",
    );

    nowOffset += 400;
    tick();
    await sleep(10);

    assertEqual(
      injectorCalls.length,
      2,
      "footerComplete without copyButton must trigger auto-continue after ACTION_BAR_STABLE_MS",
    );
    assertEqual(
      injectorCalls[1]!.prompt,
      AUTO_CONTINUE_PROMPT,
      "Must dispatch AUTO_CONTINUE_PROMPT",
    );
    assertEqual(
      injectorCalls[1]!.options?.preserveDraft,
      true,
      "Must pass preserveDraft: true",
    );
    assertTrue(
      !events.some((e) => e.snapshot.state === TurnState.IDLE),
      "Must NOT emit IDLE before auto-continue",
    );

    // Normal final reply with footerComplete only -> transitions to IDLE after ACTION_BAR_STABLE_MS.
    fsm.handleNetworkEvent({
      transport: "fetch",
      phase: "ttfb_200",
      url: "https://gemini.google.com/StreamGenerate",
      timestamp: Date.now(),
    });
    addModelResponse(state, "All steps completed.", false, {
      footerComplete: true,
    });
    tick();
    nowOffset += 900;
    tick();

    assertEqual(
      events.filter((e) => e.snapshot.state === TurnState.IDLE).length,
      1,
      "Normal reply with footerComplete only must transition to IDLE after ACTION_BAR_STABLE_MS",
    );
    assertEqual(fsm.isBusy(), false, "FSM must be idle after normal reply completes");
  } finally {
    Date.now = realDateNow;
    fsm.stop();
  }
}

async function testAutoContinueTransientFailuresAndStopButtonWait(
  state: DomHarnessState,
  resetDom: (href: string) => void,
): Promise<void> {
  // Part A: Transient injector failures during auto-continue retry cleanly without ERROR or wiping autoContinueCount.
  resetDom("https://gemini.google.com/app/chat-transient-retry");
  const events: Array<{ snapshot: TurnSnapshot; prev?: TurnStateType }> = [];
  let autoContinueAttempts = 0;
  let totalCalls = 0;

  const injector = async (
    prompt: string,
  ): Promise<{ ok: boolean; error?: string }> => {
    totalCalls += 1;
    if (prompt === AUTO_CONTINUE_PROMPT) {
      autoContinueAttempts += 1;
      if (autoContinueAttempts <= 2) {
        return { ok: false, error: "Transient editor busy" };
      }
    }
    return { ok: true };
  };

  const fsm = new TurnFsmController(
    (snapshot, prev) => {
      events.push({ snapshot, prev });
    },
    { defaultInjector: injector },
  );

  const realDateNow = Date.now;
  let nowOffset = 0;
  Date.now = () => realDateNow() + nowOffset;
  const tick = () =>
    (fsm as unknown as { evaluateTick: () => void }).evaluateTick();

  try {
    await fsm.dispatchPromptWithAck("Initial prompt", injector);
    fsm.handleNetworkEvent({
      transport: "fetch",
      phase: "ttfb_200",
      url: "https://gemini.google.com/StreamGenerate",
      timestamp: Date.now(),
    });

    addModelResponse(state, "第 1 轮，回复“继续执行”", true);
    tick();
    nowOffset += 900;
    tick();
    await sleep(320);

    assertEqual(
      autoContinueAttempts,
      3,
      "Auto-continue should retry transient { ok: false } up to 3 attempts and succeed",
    );
    assertTrue(
      !events.some((e) => e.snapshot.state === TurnState.ERROR),
      "Transient injector failures must NOT emit TurnState.ERROR when attempt 3 succeeds",
    );
    assertTrue(fsm.isBusy(), "FSM must remain busy after transient retry succeeds");

    // Verify autoContinueCount was preserved (still counts toward MAX_AUTO_CONTINUE_ROUNDS).
    for (let round = 2; round <= MAX_AUTO_CONTINUE_ROUNDS; round += 1) {
      fsm.handleNetworkEvent({
        transport: "fetch",
        phase: "ttfb_200",
        url: "https://gemini.google.com/StreamGenerate",
        timestamp: Date.now(),
      });
      addModelResponse(state, `第 ${round} 轮，回“继续”`, true);
      tick();
      nowOffset += 900;
      tick();
      await sleep(20);
      assertTrue(
        fsm.isBusy(),
        `Round ${round} must continue counting toward MAX_AUTO_CONTINUE_ROUNDS`,
      );
    }

    fsm.handleNetworkEvent({
      transport: "fetch",
      phase: "ttfb_200",
      url: "https://gemini.google.com/StreamGenerate",
      timestamp: Date.now(),
    });
    addModelResponse(state, "超出上限，请回复“继续”", true);
    tick();
    nowOffset += 900;
    tick();
    assertEqual(
      events.filter((e) => e.snapshot.state === TurnState.IDLE).length,
      1,
      "Must hit MAX_AUTO_CONTINUE_ROUNDS at round 5 (proving round 1 count was not wiped)",
    );
    assertTrue(totalCalls >= 7, "Expected initial + 3 transient attempts + remaining rounds");
  } finally {
    Date.now = realDateNow;
    fsm.stop();
  }

  // Part B: Brief lingering stopButton on isAutoContinue waits for stopButton to clear before calling injector.
  resetDom("https://gemini.google.com/app/chat-stop-clear");
  const eventsB: Array<{ snapshot: TurnSnapshot; prev?: TurnStateType }> = [];
  let stopWasVisibleDuringInject = false;
  let injectCallsB = 0;

  const fsmB = new TurnFsmController((snapshot, prev) => {
    eventsB.push({ snapshot, prev });
  });

  try {
    state.stopButtonVisible = true;
    setTimeout(() => {
      state.stopButtonVisible = false;
    }, 110);

    const res = await fsmB.dispatchPromptWithAck(
      AUTO_CONTINUE_PROMPT,
      async () => {
        injectCallsB += 1;
        stopWasVisibleDuringInject = state.stopButtonVisible;
        return { ok: true };
      },
      { isAutoContinue: true, preserveDraft: true },
    );

    assertEqual(res.ok, true, "Auto-continue should succeed after lingering stopButton clears");
    assertEqual(injectCallsB, 1, "Injector should run once after stopButton clears");
    assertEqual(
      stopWasVisibleDuringInject,
      false,
      "Injector must NOT be called while lingering stopButton is still visible",
    );
    assertTrue(
      !eventsB.some((e) => e.snapshot.state === TurnState.ERROR),
      "Waiting for stopButton clear must NOT emit ERROR",
    );
  } finally {
    fsmB.stop();
  }

  // Part C: Permanent 3-attempt failure on isAutoContinue transitions cleanly to ERROR.
  resetDom("https://gemini.google.com/app/chat-perm-fail");
  const eventsC: Array<{ snapshot: TurnSnapshot; prev?: TurnStateType }> = [];
  let failCalls = 0;
  const fsmC = new TurnFsmController((snapshot, prev) => {
    eventsC.push({ snapshot, prev });
  });

  try {
    const res = await fsmC.dispatchPromptWithAck(
      AUTO_CONTINUE_PROMPT,
      async () => {
        failCalls += 1;
        return { ok: false, error: "Persistent send failure" };
      },
      { isAutoContinue: true, preserveDraft: true },
    );
    assertEqual(res.ok, false, "Permanent 3-attempt failure should return ok: false");
    assertEqual(failCalls, 3, "Should perform exactly 3 bounded attempts before failing");
    assertTrue(
      eventsC.some((e) => e.snapshot.state === TurnState.ERROR),
      "Permanent failure must transition to TurnState.ERROR",
    );
  } finally {
    fsmC.stop();
  }
}

async function testA9ModelAndAttachmentDispatchAndSnapshot(
  _state: unknown,
  resetDom: (url: string) => void,
): Promise<void> {
  resetDom("https://gemini.google.com/app/a9-chat");

  const doc = globalThis.document as unknown as {
    querySelectorAll: (selector: string) => MockElement[];
  };
  const prevQsa = doc.querySelectorAll;
  const modelBtn = new MockElement("button", "2.5 Pro keyboard_arrow_down", {
    attrs: { "data-test-id": "bard-mode-menu-button" },
  });
  doc.querySelectorAll = (selector: string) => {
    if (selector === '[data-test-id="bard-mode-menu-button"]') {
      return [modelBtn];
    }
    return prevQsa(selector);
  };

  const fsm = new TurnFsmController(() => {});
  try {
    const snap = fsm.getSnapshot();
    assertEqual(
      snap.activeModel,
      "2.5 Pro",
      "getSnapshot() should include activeModel from modelSwitcherButton",
    );

    const calls: Array<{ prompt: string; options?: unknown }> = [];
    const okRes = await fsm.dispatchPromptWithAck(
      "Review attachment",
      async (prompt, options) => {
        calls.push({ prompt, options });
        return {
          ok: true,
          activeModel: "2.5 Pro",
          modelSwitched: true,
          attachedCount: 1,
        };
      },
      {
        model: "pro",
        attachments: [
          {
            name: "a.txt",
            mimeType: "text/plain",
            base64: "YQ==",
            sizeBytes: 1,
          },
        ],
      },
    );

    assertEqual(okRes.ok, true, "A-9 dispatch should succeed");
    assertEqual(okRes.activeModel, "2.5 Pro", "Should propagate activeModel");
    assertEqual(okRes.modelSwitched, true, "Should propagate modelSwitched");
    assertEqual(okRes.attachedCount, 1, "Should propagate attachedCount");
    assertEqual(calls.length, 1, "Should invoke injector once on first attempt");

    // Pre-submit model/attachment failure should fail immediately without retry
    let failCount = 0;
    const failRes = await fsm.dispatchPromptWithAck(
      "Bad model",
      async () => {
        failCount += 1;
        return {
          ok: false,
          error: "Requested model not found",
          activeModel: "2.5 Flash",
          modelSwitched: false,
        };
      },
      { model: "missing" },
    );
    assertEqual(failRes.ok, false, "Pre-submit failure should return ok: false");
    assertEqual(failRes.activeModel, "2.5 Flash", "Should preserve activeModel on failure");
    assertEqual(failRes.modelSwitched, false, "Should preserve modelSwitched: false");
    assertEqual(failCount, 1, "Should not retry pre-submit model/attachment failure");
    assertEqual(fsm.getSnapshot().state, TurnState.ERROR, "FSM should transition to ERROR");
  } finally {
    fsm.stop();
    doc.querySelectorAll = prevQsa;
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
  await testAutoContinuePriorityOverQueuedPrompt(state, resetDom);
  await testReconcileDetachedTurnTriggersAutoContinueWithoutIdle(
    state,
    resetDom,
  );
  await testReconcileAfterReloadTriggersAutoContinueWithoutIdle(
    state,
    resetDom,
  );
  await testFooterCompleteWithoutCopyButtonDrivesCompletionAndAutoContinue(
    state,
    resetDom,
  );
  await testAutoContinueTransientFailuresAndStopButtonWait(state, resetDom);
  await testA9ModelAndAttachmentDispatchAndSnapshot(state, resetDom);
}

run()
  .then(() => {
    console.log("[fsm.test] PASS");
  })
  .catch((err) => {
    console.error("[fsm.test] FAIL", err);
    throw err;
  });
