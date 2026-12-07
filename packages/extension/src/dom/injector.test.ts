import { injectAndSendPrompt } from "./injector.js";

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

  console.log("[injector.test] PASS");
}

void run();
