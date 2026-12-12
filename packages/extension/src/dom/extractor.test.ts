import { extractLatestMarkdown, readPreviewText } from "./extractor.js";
import {
  CASTOR_ARM_CLIPBOARD_EVENT,
  CASTOR_CLIPBOARD_CAPTURED_EVENT,
  type ArmClipboardDetail,
  type ClipboardCapturedDetail,
} from "../shared/messages.js";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(
      `${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

class MockElement {
  tagName: string;
  isConnected = true;
  hidden = false;
  parentElement: MockElement | null = null;
  children: MockElement[] = [];
  onClick?: () => void;
  private _text = "";
  private attrs = new Map<string, string>();

  constructor(
    tagName: string,
    attrs?: Record<string, string>,
    children?: MockElement[],
    text?: string,
  ) {
    this.tagName = tagName.toUpperCase();
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        this.attrs.set(k, v);
      }
    }
    if (text !== undefined) {
      this._text = text;
    }
    if (children) {
      for (const child of children) {
        this.appendChild(child);
      }
    }
  }

  get childNodes(): MockElement[] {
    return this.children;
  }

  get nodeType(): number {
    return 1;
  }

  get textContent(): string {
    if (this.children.length === 0) {
      return this._text;
    }
    return this.children.map((c) => c.textContent).join("");
  }

  get innerText(): string {
    if (this.children.length === 0) {
      return this._text;
    }
    return this.children
      .map((c) => c.innerText)
      .filter((t) => t.length > 0)
      .join("\n");
  }

  appendChild(child: MockElement): MockElement {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  contains(other: MockElement): boolean {
    let cur: MockElement | null = other.parentElement;
    while (cur) {
      if (cur === this) {
        return true;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  getBoundingClientRect(): { width: number; height: number } {
    return { width: 24, height: 24 };
  }

  getClientRects(): Array<{ width: number; height: number }> {
    return [{ width: 24, height: 24 }];
  }

  dispatchEvent(_event: Event): boolean {
    return true;
  }

  click(): void {
    this.onClick?.();
  }

  matches(selector: string): boolean {
    if (selector === "model-response") {
      return this.tagName === "MODEL-RESPONSE";
    }
    if (selector === "model-thoughts") {
      return this.tagName === "MODEL-THOUGHTS";
    }
    if (selector === "message-content") {
      return this.tagName === "MESSAGE-CONTENT";
    }
    if (selector === '[data-test-id*="thought"]') {
      const val = this.getAttribute("data-test-id") ?? "";
      return val.includes("thought");
    }
    if (selector === 'button[aria-label*="Copy" i]') {
      return (
        this.tagName === "BUTTON" &&
        (this.getAttribute("aria-label") ?? "").toLowerCase().includes("copy")
      );
    }
    if (selector === "[hidden]") {
      return this.hidden || this.attrs.has("hidden");
    }
    if (selector.startsWith(".")) {
      const cls = selector.slice(1);
      const tokens = (this.getAttribute("class") ?? "").split(/\s+/);
      return tokens.includes(cls);
    }
    if (selector === "message-content .markdown-main-panel") {
      return (
        this.matches(".markdown-main-panel") &&
        this.closest("message-content") !== null
      );
    }
    return false;
  }

  closest(selector: string): MockElement | null {
    let cur: MockElement | null = this;
    while (cur) {
      if (cur.matches(selector)) {
        return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selector: string): MockElement[] {
    const results: MockElement[] = [];
    const visit = (node: MockElement) => {
      for (const child of node.children) {
        if (child.matches(selector)) {
          results.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return results;
  }
}

function el(
  tag: string,
  attrs?: Record<string, string>,
  children?: MockElement[],
  text?: string,
): MockElement {
  return new MockElement(tag, attrs, children, text);
}

async function run(): Promise<void> {
  let responses: MockElement[] = [];
  const winTarget = new EventTarget();

  (globalThis as Record<string, unknown>).HTMLElement = MockElement;
  if (typeof (globalThis as Record<string, unknown>).MouseEvent === "undefined") {
    (globalThis as Record<string, unknown>).MouseEvent = class MockMouseEvent extends Event {
      constructor(type: string, init?: EventInit) {
        super(type, init);
      }
    };
  }
  (globalThis as Record<string, unknown>).window = {
    addEventListener: winTarget.addEventListener.bind(winTarget),
    removeEventListener: winTarget.removeEventListener.bind(winTarget),
    dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
    getComputedStyle: () => ({
      display: "block",
      visibility: "visible",
      opacity: "1",
    }),
  };
  (globalThis as Record<string, unknown>).document = {
    querySelectorAll: (selector: string) => {
      if (selector === "model-response") {
        return responses;
      }
      return [];
    },
  };

  // (a) <model-thoughts> with .markdown before <message-content> .markdown
  responses = [
    el("model-response", undefined, [
      el("model-thoughts", undefined, [
        el("div", { class: "markdown" }, undefined, "Internal reasoning step 1"),
      ]),
      el("message-content", undefined, [
        el("div", { class: "markdown" }, undefined, "Final visible answer"),
      ]),
    ]),
  ];
  assertEqual(
    readPreviewText(),
    "Final visible answer",
    "Should exclude <model-thoughts> .markdown and return <message-content> .markdown",
  );

  // (b) [data-test-id*="thought"], .thoughts-container, .thought-container, .model-thoughts variants
  responses = [
    el("model-response", undefined, [
      el("div", { "data-test-id": "model-thought-panel" }, [
        el("div", { class: "markdown" }, undefined, "Thought variant 1"),
      ]),
      el("div", { class: "thoughts-container" }, [
        el("div", { class: "markdown" }, undefined, "Thought variant 2"),
      ]),
      el("div", { class: "thought-container" }, [
        el("div", { class: "markdown" }, undefined, "Thought variant 3"),
      ]),
      el("div", { class: "model-thoughts" }, [
        el("div", { class: "markdown" }, undefined, "Thought variant 4"),
      ]),
      el("message-content", undefined, [
        el("div", { class: "markdown" }, undefined, "Actual reply after thoughts"),
      ]),
    ]),
  ];
  assertEqual(
    readPreviewText(),
    "Actual reply after thoughts",
    "Should exclude all thought container selector variants",
  );

  // (c) Multi-segment <message-content> MCP tool-call reply preserving final "请回复继续" segment
  // Also tests nested .markdown deduplication
  responses = [
    el("model-response", undefined, [
      el("model-thoughts", undefined, [
        el("div", { class: "markdown" }, undefined, "Thinking about tool call..."),
      ]),
      el("message-content", undefined, [
        el("div", { class: "markdown" }, [
          el("div", { class: "markdown" }, undefined, "Step 1: Calling MCP tool..."),
        ]),
        el("div", { class: "markdown" }, undefined, "Step 2: Tool finished.\n请回复继续"),
      ]),
    ]),
  ];
  assertEqual(
    readPreviewText(),
    "Step 1: Calling MCP tool...\n\nStep 2: Tool finished.\n请回复继续",
    "Should join multi-segment non-thought replies and preserve final 请回复继续",
  );

  // (d) Strategy fallthrough when .markdown only exists inside <model-thoughts>
  // and actual answer is in <message-content> without .markdown class
  responses = [
    el("model-response", undefined, [
      el("model-thoughts", undefined, [
        el("div", { class: "markdown" }, undefined, "Thought only markdown"),
      ]),
      el("message-content", undefined, undefined, "Plain message-content answer"),
    ]),
  ];
  assertEqual(
    readPreviewText(),
    "Plain message-content answer",
    "Should fall through .markdown strategy when only thought has .markdown",
  );

  // Also test fallback when no responseTextBody strategy matches at all
  responses = [
    el("model-response", undefined, [
      el("model-thoughts", undefined, undefined, "Hidden reasoning text"),
      el("p", undefined, undefined, "Direct paragraph fallback"),
    ]),
  ];
  assertEqual(
    readPreviewText(),
    "Direct paragraph fallback",
    "Fallback extraction should exclude thought containers",
  );

  // (e) Positive and negative messageIndex
  responses = [
    el("model-response", undefined, [
      el("message-content", undefined, [
        el("div", { class: "markdown" }, undefined, "First reply"),
      ]),
    ]),
    el("model-response", undefined, [
      el("model-thoughts", undefined, [
        el("div", { class: "markdown" }, undefined, "Second reply thought"),
      ]),
      el("message-content", undefined, [
        el("div", { class: "markdown" }, undefined, "Second reply"),
      ]),
    ]),
    el("model-response", undefined, [
      el("message-content", undefined, [
        el("div", { class: "markdown" }, undefined, "Third reply"),
      ]),
    ]),
  ];
  assertEqual(readPreviewText(0), "First reply", "messageIndex=0");
  assertEqual(readPreviewText(1), "Second reply", "messageIndex=1");
  assertEqual(readPreviewText(-1), "Third reply", "messageIndex=-1");
  assertEqual(readPreviewText(-2), "Second reply", "messageIndex=-2");
  assertEqual(readPreviewText(99), "", "Out-of-bounds messageIndex returns empty");

  // (f) extractLatestMarkdown: copyButton absent -> dom_markdown
  responses = [
    el("model-response", undefined, [
      el("model-thoughts", undefined, [
        el("div", { class: "markdown" }, undefined, "Hidden thought"),
      ]),
      el("message-content", undefined, [
        el("div", { class: "markdown" }, [
          el("h2", undefined, undefined, "Heading"),
          el("p", undefined, [
            el("strong", undefined, undefined, "Bold"),
          ]),
          el("pre", undefined, [
            el("code", { class: "language-ts" }, undefined, "const x = 1;"),
          ]),
        ]),
      ]),
    ]),
  ];
  const absentRes = await extractLatestMarkdown();
  assertEqual(absentRes.method, "dom_markdown", "copyButton absent uses dom_markdown");
  assertEqual(
    absentRes.markdown,
    "## Heading\n\n**Bold**\n\n```ts\nconst x = 1;\n```",
    "copyButton absent preserves structured Markdown and excludes thoughts",
  );

  // (g) extractLatestMarkdown: clipboard capture -> clipboard
  let armedToken = "";
  const onArm = (ev: Event) => {
    armedToken =
      (ev as CustomEvent<ArmClipboardDetail | undefined>).detail?.token ?? "";
  };
  winTarget.addEventListener(CASTOR_ARM_CLIPBOARD_EVENT, onArm);

  const copyBtnOk = el("button", { "aria-label": "Copy" }, undefined, "Copy");
  copyBtnOk.onClick = () => {
    winTarget.dispatchEvent(
      new CustomEvent<ClipboardCapturedDetail>(CASTOR_CLIPBOARD_CAPTURED_EVENT, {
        detail: { token: armedToken, text: "Clipboard **Markdown**" },
      }),
    );
  };
  responses = [
    el("model-response", undefined, [
      el("message-content", undefined, [
        el("div", { class: "markdown" }, undefined, "DOM fallback"),
      ]),
      el("div", { class: "response-footer" }, [copyBtnOk]),
    ]),
  ];
  const clipRes = await extractLatestMarkdown();
  assertEqual(clipRes.method, "clipboard", "Clipboard capture method");
  assertEqual(
    clipRes.markdown,
    "Clipboard **Markdown**",
    "Clipboard capture markdown",
  );
  winTarget.removeEventListener(CASTOR_ARM_CLIPBOARD_EVENT, onArm);

  // (h) extractLatestMarkdown: clipboard timeout -> dom_markdown
  const copyBtnTimeout = el(
    "button",
    { "aria-label": "Copy" },
    undefined,
    "Copy",
  );
  responses = [
    el("model-response", undefined, [
      el("message-content", undefined, [
        el("div", { class: "markdown" }, [
          el("p", undefined, [el("strong", undefined, undefined, "Timeout MD")]),
        ]),
      ]),
      el("div", { class: "response-footer" }, [copyBtnTimeout]),
    ]),
  ];
  const timeoutRes = await extractLatestMarkdown();
  assertEqual(
    timeoutRes.method,
    "dom_markdown",
    "Clipboard timeout falls back to dom_markdown",
  );
  assertEqual(
    timeoutRes.markdown,
    "**Timeout MD**",
    "Clipboard timeout preserves structured Markdown",
  );

  // (i) extractLatestMarkdown: empty structured result -> text
  responses = [
    el("model-response", undefined, [
      el("message-content", undefined, [
        el(
          "div",
          { class: "markdown", "aria-hidden": "true" },
          undefined,
          "Plain text only",
        ),
      ]),
    ]),
  ];
  const textFallbackRes = await extractLatestMarkdown();
  assertEqual(
    textFallbackRes.method,
    "text",
    "Empty structured dom_markdown falls back to text",
  );
  assertEqual(
    textFallbackRes.markdown,
    "Plain text only",
    "Text fallback returns preview text",
  );

  console.log("[extractor.test] PASS");
}

void run();
