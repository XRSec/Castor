import {
  clearCurrentEditor,
  injectAndSendPrompt,
  readCurrentEditorText,
  restoreCurrentEditorText,
} from "./injector.js";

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

class MockNode {
  tagName: string;
  isConnected = true;
  hidden = false;
  disabled = false;
  parentElement: MockNode | null = null;
  children: MockNode[] = [];
  private _textContent = "";
  private attrs = new Map<string, string>();
  private listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor(tagName = "div", attrs?: Record<string, string>) {
    this.tagName = tagName.toUpperCase();
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        this.attrs.set(k, v);
      }
    }
  }

  get firstChild(): MockNode | null {
    return this.children[0] ?? null;
  }

  get textContent(): string {
    if (this.children.length === 0) {
      return this._textContent;
    }
    return this.children.map((c) => c.textContent).join("");
  }

  set textContent(val: string) {
    this.children = [];
    this._textContent = val;
  }

  get innerText(): string {
    if (this.children.length === 0) {
      return this._textContent;
    }
    return this.children
      .map((c) => (c.tagName === "BR" ? "" : c.innerText))
      .join("\n");
  }

  set innerText(val: string) {
    this.textContent = val;
  }

  appendChild(child: MockNode): MockNode {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  removeChild(child: MockNode): MockNode {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentElement = null;
    }
    return child;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  setAttribute(name: string, val: string): void {
    this.attrs.set(name, val);
  }

  closest(): null {
    return null;
  }

  matches(selector: string): boolean {
    if (selector === '[contenteditable="true"]') {
      return this.getAttribute("contenteditable") === "true";
    }
    if (selector === "div[role=\"textbox\"]") {
      return this.tagName === "DIV" && this.getAttribute("role") === "textbox";
    }
    return false;
  }

  querySelector(): null {
    return null;
  }

  querySelectorAll(): MockNode[] {
    return [];
  }

  getBoundingClientRect(): { width: number; height: number } {
    return { width: 120, height: 36 };
  }

  getClientRects(): Array<{ width: number; height: number }> {
    return [{ width: 120, height: 36 }];
  }

  focus(): void {}

  click(): void {
    this.dispatchEvent({ type: "click" });
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatchEvent(ev: unknown): boolean {
    const type = (ev as { type?: string })?.type ?? "";
    for (const fn of this.listeners.get(type) ?? []) {
      fn(ev);
    }
    return true;
  }
}

class MockButton extends MockNode {
  clickCount = 0;
  constructor(attrs?: Record<string, string>) {
    super("button", attrs);
  }
  override click(): void {
    this.clickCount += 1;
    super.click();
  }
}

class MockInputEvent {
  readonly type: string;
  readonly inputType: string | undefined;
  readonly data: string | null | undefined;
  constructor(
    type: string,
    init?: { inputType?: string; data?: string | null },
  ) {
    this.type = type;
    this.inputType = init?.inputType;
    this.data = init?.data;
  }
}

class MockDataTransfer {
  private store = new Map<string, string>();
  setData(format: string, data: string): void {
    this.store.set(format, data);
  }
  getData(format: string): string {
    return this.store.get(format) ?? "";
  }
}

class MockClipboardEvent {
  readonly type: string;
  readonly clipboardData: MockDataTransfer | undefined;
  constructor(type: string, init?: { clipboardData?: MockDataTransfer }) {
    this.type = type;
    this.clipboardData = init?.clipboardData;
  }
}

class MockMutationObserver {
  static instances: MockMutationObserver[] = [];
  static activeCount = 0;
  static totalCreated = 0;
  static totalDisconnected = 0;

  private readonly callback: (mutations: unknown[], observer: MockMutationObserver) => void;
  private observing = false;

  constructor(callback: (mutations: unknown[], observer: MockMutationObserver) => void) {
    this.callback = callback;
    MockMutationObserver.instances.push(this);
    MockMutationObserver.totalCreated += 1;
  }

  observe(_target: unknown, _options?: unknown): void {
    if (!this.observing) {
      this.observing = true;
      MockMutationObserver.activeCount += 1;
    }
  }

  disconnect(): void {
    if (this.observing) {
      this.observing = false;
      MockMutationObserver.activeCount -= 1;
      MockMutationObserver.totalDisconnected += 1;
    }
  }

  takeRecords(): unknown[] {
    return [];
  }

  static notifyAll(): void {
    for (const instance of [...MockMutationObserver.instances]) {
      if (instance.observing) {
        instance.callback([], instance);
      }
    }
  }

  static resetStats(): void {
    MockMutationObserver.instances = [];
    MockMutationObserver.activeCount = 0;
    MockMutationObserver.totalCreated = 0;
    MockMutationObserver.totalDisconnected = 0;
  }
}

async function run(): Promise<void> {
  const execCalls: Array<{ cmd: string; val?: string }> = [];
  let editor = new MockNode("div", {
    contenteditable: "true",
    role: "textbox",
  });
  let sendBtn = new MockButton({ "aria-label": "发送" });

  (globalThis as Record<string, unknown>).HTMLElement = MockNode;
  (globalThis as Record<string, unknown>).HTMLButtonElement = MockButton;
  (globalThis as Record<string, unknown>).HTMLTextAreaElement = class {};
  (globalThis as Record<string, unknown>).HTMLInputElement = class {};
  (globalThis as Record<string, unknown>).InputEvent = MockInputEvent;
  (globalThis as Record<string, unknown>).KeyboardEvent = class {
    readonly type: string;
    constructor(type: string) {
      this.type = type;
    }
  };
  (globalThis as Record<string, unknown>).window = {
    getComputedStyle: () => ({
      display: "block",
      visibility: "visible",
      opacity: "1",
    }),
    getSelection: () => null,
  };
  (globalThis as Record<string, unknown>).document = {
    createElement: (tag: string) => new MockNode(tag),
    createRange: () => ({ selectNodeContents: () => {} }),
    execCommand: (cmd: string, _ui?: boolean, val?: string) => {
      execCalls.push({ cmd, ...(val !== undefined ? { val } : {}) });
      if (cmd === "insertText" && val !== undefined) {
        // Simulate Gemini Quill bug: newline in execCommand("insertText") prematurely truncates/submits line 1!
        if (val.includes("\n")) {
          editor.textContent = val.split("\n")[0] ?? "";
          return true;
        }
        editor.textContent = val;
        return true;
      }
      if (cmd === "delete") {
        editor.textContent = "";
        return true;
      }
      return true;
    },
    querySelectorAll: (selector: string) => {
      if (selector === 'rich-textarea [contenteditable="true"]') {
        return [editor];
      }
      if (selector === 'button[aria-label*="发送" i]') {
        return editor.textContent.trim().length > 0 ? [sendBtn] : [];
      }
      return [];
    },
  };

  // 1. Single-line prompt uses execCommand("insertText") cleanly
  execCalls.length = 0;
  const singleRes = await injectAndSendPrompt("单行测试消息");
  assertTrue(singleRes.ok, "Single-line prompt should succeed");
  assertEqual(
    execCalls.some((c) => c.cmd === "insertText"),
    true,
    "Single-line prompt may use execCommand(insertText)",
  );
  assertEqual(sendBtn.clickCount, 1, "Send button clicked once for single-line");

  // 2. Multi-line prompt MUST NOT call execCommand("insertText") and MUST preserve all lines
  execCalls.length = 0;
  editor = new MockNode("div", {
    contenteditable: "true",
    role: "textbox",
  });
  sendBtn = new MockButton({ "aria-label": "发送" });
  const inputEvents: MockInputEvent[] = [];
  editor.addEventListener("input", (ev) => {
    if (ev instanceof MockInputEvent) {
      inputEvents.push(ev);
    }
  });

  const multilinePrompt =
    "Castor 增量架构升级（5 大模块）已全部完成：\n\n1. 模块 A（Unified Tab Orchestrator）\n2. 模块 B（DOM 探针校准）";
  const multiRes = await injectAndSendPrompt(multilinePrompt);

  assertTrue(multiRes.ok, "Multi-line prompt should succeed");
  assertEqual(
    execCalls.some((c) => c.cmd === "insertText"),
    false,
    "Multi-line prompt MUST NEVER call execCommand(insertText) to avoid line-1 Enter premature submit",
  );
  assertEqual(editor.children.length, 4, "Should build 4 <p> paragraph nodes");
  assertEqual(
    editor.innerText,
    multilinePrompt,
    "All lines of multi-line prompt must be preserved intact",
  );
  assertTrue(
    inputEvents.some((e) => e.inputType === "insertFromPaste"),
    "Should emit insertFromPaste InputEvent for multi-line fallback",
  );
  assertEqual(sendBtn.clickCount, 1, "Send button clicked once for multi-line");

  // 3. preserveDraft: true with immediate clear restores single-line draft without re-sending
  execCalls.length = 0;
  editor = new MockNode("div", {
    contenteditable: "true",
    role: "textbox",
  });
  editor.textContent = "用户正在编辑的草稿";
  sendBtn = new MockButton({ "aria-label": "发送" });
  let enterKeyCount = 0;
  editor.addEventListener("keydown", () => {
    enterKeyCount += 1;
  });
  sendBtn.addEventListener("click", () => {
    editor.textContent = "";
  });

  const preserveImmediateRes = await injectAndSendPrompt("继续", {
    preserveDraft: true,
  });
  assertTrue(preserveImmediateRes.ok, "Preserve draft immediate clear should succeed");
  assertEqual(sendBtn.clickCount, 1, "Send button must be clicked only once");
  assertEqual(enterKeyCount, 0, "Draft restoration must NOT dispatch Enter key");
  assertEqual(
    readCurrentEditorText(),
    "用户正在编辑的草稿",
    "Unsent user draft must be restored losslessly",
  );

  // 4. preserveDraft: true with delayed clear (120ms) restores multi-line draft intact
  editor = new MockNode("div", {
    contenteditable: "true",
    role: "textbox",
  });
  const multilineDraft = "草稿第一行\n\n草稿第二行：保留缩进  abc";
  await restoreCurrentEditorText(multilineDraft);
  assertEqual(
    readCurrentEditorText(),
    multilineDraft,
    "restoreCurrentEditorText should populate multi-line draft",
  );
  sendBtn = new MockButton({ "aria-label": "发送" });
  enterKeyCount = 0;
  editor.addEventListener("keydown", () => {
    enterKeyCount += 1;
  });
  sendBtn.addEventListener("click", () => {
    setTimeout(() => {
      editor.textContent = "";
    }, 120);
  });

  const preserveDelayedRes = await injectAndSendPrompt("排队消息 2", {
    preserveDraft: true,
  });
  assertTrue(preserveDelayedRes.ok, "Preserve draft delayed clear should succeed");
  assertEqual(sendBtn.clickCount, 1, "Send button clicked once on delayed clear");
  assertEqual(enterKeyCount, 0, "Delayed draft restoration must NOT dispatch Enter key");
  assertEqual(
    editor.innerText,
    multilineDraft,
    "Delayed Gemini clear must NOT wipe out restored multi-line draft",
  );

  // 5. preserveDraft: true with whitespace-only draft does NOT pollute cleared editor
  editor = new MockNode("div", {
    contenteditable: "true",
    role: "textbox",
  });
  editor.textContent = "   \n  ";
  sendBtn = new MockButton({ "aria-label": "发送" });
  sendBtn.addEventListener("click", () => {
    editor.textContent = "";
  });

  const emptyDraftRes = await injectAndSendPrompt("排队消息 3", {
    preserveDraft: true,
  });
  assertTrue(emptyDraftRes.ok, "Preserve draft with whitespace draft should succeed");
  assertEqual(
    readCurrentEditorText(),
    "",
    "Whitespace-only draft must NOT be restored into cleared editor",
  );

  // 6. clearCurrentEditor helper clears existing draft
  await restoreCurrentEditorText("待清空草稿");
  assertEqual(readCurrentEditorText(), "待清空草稿", "Draft set before clearCurrentEditor");
  assertTrue(clearCurrentEditor(), "clearCurrentEditor returns true when editor exists");
  assertEqual(readCurrentEditorText(), "", "Editor is empty after clearCurrentEditor");

  // 7. Unfocused/hidden single-line "继续" skips execCommand, uses paste + InputEvent, and clicks send
  let visibilityState: "visible" | "hidden" = "hidden";
  let hasFocusValue = false;
  let editorPresent = true;
  let stopVisible = false;
  const stopBtn = new MockButton({ "aria-label": "停止" });

  (globalThis as Record<string, unknown>).DataTransfer = MockDataTransfer;
  (globalThis as Record<string, unknown>).ClipboardEvent = MockClipboardEvent;
  (globalThis as Record<string, unknown>).MutationObserver = MockMutationObserver;

  const doc = (globalThis as Record<string, unknown>).document as Record<string, unknown>;
  Object.defineProperty(doc, "visibilityState", {
    configurable: true,
    get: () => visibilityState,
  });
  doc.hasFocus = () => hasFocusValue;
  const baseQuerySelectorAll = doc.querySelectorAll as (selector: string) => unknown[];
  doc.querySelectorAll = (selector: string) => {
    if (selector === 'rich-textarea [contenteditable="true"]') {
      return editorPresent ? [editor] : [];
    }
    if (selector === 'button[aria-label*="停止" i]') {
      return stopVisible ? [stopBtn] : [];
    }
    return baseQuerySelectorAll(selector);
  };

  execCalls.length = 0;
  editor = new MockNode("div", {
    contenteditable: "true",
    role: "textbox",
  });
  editor.textContent = "旧内容";
  sendBtn = new MockButton({ "aria-label": "发送" });
  const unfocusedEvents: Array<{ type: string; inputType?: string; data?: string | null; pasteText?: string }> = [];
  editor.addEventListener("paste", (ev) => {
    if (ev instanceof MockClipboardEvent) {
      const text = ev.clipboardData?.getData("text/plain") ?? "";
      unfocusedEvents.push({ type: "paste", pasteText: text });
      editor.textContent = text;
    }
  });
  editor.addEventListener("input", (ev) => {
    if (ev instanceof MockInputEvent) {
      unfocusedEvents.push({
        type: "input",
        inputType: ev.inputType,
        data: ev.data,
      });
    }
  });

  const unfocusedPasteRes = await injectAndSendPrompt("继续");
  assertTrue(unfocusedPasteRes.ok, "Unfocused single-line paste should succeed");
  assertEqual(
    execCalls.length,
    0,
    "Unfocused/hidden mode MUST skip execCommand(delete/insertText)",
  );
  assertTrue(
    unfocusedEvents.some((e) => e.type === "paste" && e.pasteText === "继续"),
    "Unfocused/hidden mode must dispatch ClipboardEvent(paste) with '继续'",
  );
  assertTrue(
    unfocusedEvents.some((e) => e.type === "input" && e.inputType === "deleteContentBackward"),
    "Unfocused/hidden clearEditable must dispatch deleteContentBackward InputEvent",
  );
  assertTrue(
    unfocusedEvents.some(
      (e) => e.type === "input" && e.inputType === "insertText" && e.data === "继续",
    ),
    "Unfocused/hidden paste must still dispatch matching insertText InputEvent",
  );
  assertEqual(sendBtn.clickCount, 1, "Send button clicked once in unfocused paste mode");

  // 8. Unfocused/hidden Quill <p> fallback when paste does not populate DOM
  execCalls.length = 0;
  editor = new MockNode("div", {
    contenteditable: "true",
    role: "textbox",
  });
  sendBtn = new MockButton({ "aria-label": "发送" });
  const fallbackInputs: MockInputEvent[] = [];
  editor.addEventListener("input", (ev) => {
    if (ev instanceof MockInputEvent) {
      fallbackInputs.push(ev);
    }
  });

  const unfocusedFallbackRes = await injectAndSendPrompt("继续");
  assertTrue(unfocusedFallbackRes.ok, "Unfocused Quill <p> fallback should succeed");
  assertEqual(execCalls.length, 0, "Unfocused fallback MUST NOT call execCommand");
  assertEqual(editor.children.length, 1, "Unfocused single-line fallback should build 1 <p> node");
  assertEqual(editor.children[0]?.tagName, "P", "Fallback child should be <p>");
  assertEqual(editor.innerText, "继续", "Fallback <p> node must contain '继续'");
  assertTrue(
    fallbackInputs.some((e) => e.inputType === "insertText" && e.data === "继续"),
    "Unfocused fallback must dispatch insertText InputEvent",
  );
  assertEqual(sendBtn.clickCount, 1, "Send button clicked once in unfocused fallback mode");

  // 9. Unfocused/hidden preserveDraft: true restores draft losslessly
  visibilityState = "visible";
  hasFocusValue = false; // unfocused even when visibilityState is visible
  editor = new MockNode("div", {
    contenteditable: "true",
    role: "textbox",
  });
  editor.textContent = "未发送草稿\n第二行";
  sendBtn = new MockButton({ "aria-label": "发送" });
  sendBtn.addEventListener("click", () => {
    editor.textContent = "";
  });

  const unfocusedPreserveRes = await injectAndSendPrompt("继续", {
    preserveDraft: true,
  });
  assertTrue(unfocusedPreserveRes.ok, "Unfocused preserveDraft should succeed");
  assertEqual(sendBtn.clickCount, 1, "Send button clicked once with unfocused preserveDraft");
  assertEqual(
    readCurrentEditorText(),
    "未发送草稿\n第二行",
    "Unfocused preserveDraft must restore multi-line draft losslessly",
  );

  // 10. MutationObserver immediate submit, waitForInputEditor, and restoreDraftAfterSendClear (zero leaks)
  MockMutationObserver.resetStats();
  editorPresent = false;
  editor = new MockNode("div", {
    contenteditable: "true",
    role: "textbox",
  });
  editor.textContent = "异步草稿";
  sendBtn = new MockButton({ "aria-label": "发送" });
  sendBtn.disabled = true;

  const observerPromise = injectAndSendPrompt("继续", { preserveDraft: true });

  // Step 1: Editor appears via DOM mutation
  await Promise.resolve();
  editorPresent = true;
  MockMutationObserver.notifyAll();

  // Step 2: Send button becomes enabled via attribute mutation
  await new Promise((r) => setTimeout(r, 10));
  sendBtn.disabled = false;
  MockMutationObserver.notifyAll();

  // Step 3: Gemini clears editor asynchronously after click
  await new Promise((r) => setTimeout(r, 10));
  editor.textContent = "";
  MockMutationObserver.notifyAll();

  const observerRes = await observerPromise;
  assertTrue(observerRes.ok, "MutationObserver-driven flow should succeed");
  assertEqual(sendBtn.clickCount, 1, "Send button clicked once via MutationObserver");
  assertEqual(readCurrentEditorText(), "异步草稿", "Draft restored via MutationObserver");
  assertTrue(
    MockMutationObserver.totalCreated >= 2,
    "MutationObserver should be used for waitForInputEditor / submit / draft clear",
  );
  assertEqual(
    MockMutationObserver.activeCount,
    0,
    "All MutationObservers must be disconnected (zero leaks)",
  );
  assertEqual(
    MockMutationObserver.totalDisconnected,
    MockMutationObserver.totalCreated,
    "Every created MutationObserver must be disconnected",
  );

  // 11. Transient stopButton clears before send button click
  MockMutationObserver.resetStats();
  editorPresent = true;
  stopVisible = true;
  editor = new MockNode("div", {
    contenteditable: "true",
    role: "textbox",
  });
  sendBtn = new MockButton({ "aria-label": "发送" });
  sendBtn.disabled = true;

  const transientStopPromise = injectAndSendPrompt("继续");
  await new Promise((r) => setTimeout(r, 15));
  stopVisible = false;
  sendBtn.disabled = false;
  MockMutationObserver.notifyAll();

  const transientStopRes = await transientStopPromise;
  assertTrue(transientStopRes.ok, "Transient stopButton clearing should allow send button click");
  assertEqual(sendBtn.clickCount, 1, "Send button clicked once after transient stopButton cleared");
  assertEqual(MockMutationObserver.activeCount, 0, "Zero observer leaks after transient stopButton");

  // 12. A-9: injectAndSendPrompt with model (already_active) + attachments
  {
    MockMutationObserver.resetStats();
    editorPresent = true;
    stopVisible = false;
    editor = new MockNode("div", {
      contenteditable: "true",
      role: "textbox",
    });
    sendBtn = new MockButton({ "aria-label": "发送" });
    const modelBtn = new MockButton({
      "data-test-id": "bard-mode-menu-button",
    });
    modelBtn.textContent = "2.5 Flash keyboard_arrow_down";
    const fileInput = new MockNode("input", { type: "file" });
    const docShim = globalThis.document as unknown as {
      querySelectorAll: (s: string) => unknown[];
    };
    const prevQsa = docShim.querySelectorAll;
    docShim.querySelectorAll = (selector: string) => {
      if (selector === '[data-test-id="bard-mode-menu-button"]') {
        return [modelBtn];
      }
      if (selector === 'input[type="file"]') {
        return [fileInput];
      }
      return prevQsa(selector);
    };

    const a9Res = await injectAndSendPrompt("Analyze attached file", {
      model: "fast",
      attachments: [
        {
          name: "sample.txt",
          mimeType: "text/plain",
          base64: "SGVsbG8=",
          sizeBytes: 5,
        },
      ],
      chipWaitMs: 0,
    });
    assertTrue(a9Res.ok, "A-9 injectAndSendPrompt with model + attachment should succeed");
    assertEqual(a9Res.activeModel, "2.5 Flash", "Should report activeModel");
    assertEqual(a9Res.modelSwitched, false, "already_active should report modelSwitched: false");
    assertEqual(a9Res.attachedCount, 1, "Should report attachedCount: 1");
    assertEqual(sendBtn.clickCount, 1, "Send button should be clicked once");

    // 13. A-9: Fails fast when requested model is unavailable/not_found
    const prevBtnClick = sendBtn.clickCount;
    const missingModelRes = await injectAndSendPrompt("Should not send", {
      model: "NonExistentModel",
    });
    assertEqual(missingModelRes.ok, false, "Missing model should fail fast");
    assertEqual(missingModelRes.modelSwitched, false, "modelSwitched should be false on failure");
    assertEqual(sendBtn.clickCount, prevBtnClick, "Send button must not be clicked on model failure");

    docShim.querySelectorAll = prevQsa;
  }

  // 14. A-12: Pure-attachment submission (prompt === "" with attachments)
  {
    MockMutationObserver.resetStats();
    editorPresent = true;
    stopVisible = false;
    editor = new MockNode("div", {
      contenteditable: "true",
      role: "textbox",
    });
    sendBtn = new MockButton({ "aria-label": "发送" });
    const fileInput = new MockNode("input", { type: "file" });
    let chipAttached = false;
    const chipNode = new MockNode("uploader-file-preview");

    const docShim = globalThis.document as unknown as {
      querySelectorAll: (s: string) => unknown[];
    };
    const prevQsa = docShim.querySelectorAll;
    docShim.querySelectorAll = (selector: string) => {
      if (selector === 'input[type="file"]') return [fileInput];
      if (selector === "uploader-file-preview") return chipAttached ? [chipNode] : [];
      if (selector === 'button[aria-label*="发送" i]') return chipAttached ? [sendBtn] : [];
      return prevQsa(selector);
    };
    fileInput.addEventListener("change", () => {
      chipAttached = true;
    });

    const pureAttRes = await injectAndSendPrompt("", {
      attachments: [
        {
          name: "diagram.png",
          mimeType: "image/png",
          base64: "iVBORw0KGgo=",
          sizeBytes: 8,
        },
      ],
      chipWaitMs: 0,
    });
    assertTrue(pureAttRes.ok, "Pure-attachment submission should succeed when send button enables");
    assertEqual(pureAttRes.attachedCount, 1, "Pure-attachment should report attachedCount: 1");
    assertEqual(sendBtn.clickCount, 1, "Send button should be clicked for pure-attachment prompt");
    assertEqual(editor.textContent, "", "Pure-attachment prompt should not insert text");

    // Empty prompt AND no attachments must fail fast
    const bothEmptyRes = await injectAndSendPrompt("   ");
    assertEqual(bothEmptyRes.ok, false, "Empty prompt without attachments must fail");

    // Enter fallback for pure-attachment must NOT treat empty editor as success unless chips clear or stop/streaming appears
    chipAttached = true;
    sendBtn.disabled = true;
    const prevQsa2 = docShim.querySelectorAll;
    docShim.querySelectorAll = (selector: string) => {
      if (selector === 'button[aria-label*="发送" i]') return [sendBtn];
      return prevQsa2(selector);
    };
    const stalledPureAtt = await injectAndSendPrompt("", {
      attachments: [
        {
          name: "diagram.png",
          mimeType: "image/png",
          base64: "iVBORw0KGgo=",
          sizeBytes: 8,
        },
      ],
      chipWaitMs: 0,
    });
    assertEqual(
      stalledPureAtt.ok,
      false,
      "Pure-attachment Enter fallback must fail if send stays disabled and chips do not clear",
    );

    // Enter fallback succeeds when attachment chips clear on Enter
    editor.addEventListener("keydown", () => {
      chipAttached = false;
    });
    chipAttached = true;
    const enterClearedRes = await injectAndSendPrompt("", {
      attachments: [
        {
          name: "diagram.png",
          mimeType: "image/png",
          base64: "iVBORw0KGgo=",
          sizeBytes: 8,
        },
      ],
      chipWaitMs: 0,
    });
    assertEqual(
      enterClearedRes.ok,
      true,
      "Pure-attachment Enter fallback should succeed when attachment chips clear",
    );

    docShim.querySelectorAll = prevQsa;
  }

  console.log("[injector.test] PASS");
}

void run();
