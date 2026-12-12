import {
  decodeBase64ToBytes,
  injectAttachments,
} from "./attachmentInjector.js";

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

class MockElement {
  tagName: string;
  isConnected = true;
  hidden = false;
  type = "";
  private _files: unknown = null;
  private _readOnlyFiles = false;
  private attrs = new Map<string, string>();
  children: MockElement[] = [];
  parentElement: MockElement | null = null;
  dispatchedEvents: Event[] = [];

  private listeners = new Map<string, Array<(ev: Event) => void>>();

  constructor(tagName = "div", attrs?: Record<string, string>) {
    this.tagName = tagName.toUpperCase();
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        this.attrs.set(k, v);
        if (k === "type") {
          this.type = v;
        }
      }
    }
  }

  get files(): unknown {
    return this._files;
  }

  set files(val: unknown) {
    if (this._readOnlyFiles) {
      throw new Error("Cannot assign to read-only files property");
    }
    this._files = val;
  }

  setReadOnlyFiles(readOnly: boolean): void {
    this._readOnlyFiles = readOnly;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  setAttribute(name: string, val: string): void {
    this.attrs.set(name, val);
    if (name === "type") {
      this.type = val;
    }
  }

  appendChild(child: MockElement): MockElement {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  closest(): null {
    return null;
  }

  getBoundingClientRect() {
    return { width: 120, height: 40, top: 0, left: 0, right: 120, bottom: 40 };
  }

  getClientRects() {
    return [this.getBoundingClientRect()];
  }

  addEventListener(type: string, cb: (ev: Event) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(cb);
    this.listeners.set(type, list);
  }

  dispatchEvent(ev: Event): boolean {
    this.dispatchedEvents.push(ev);
    for (const cb of this.listeners.get(ev.type) ?? []) {
      cb(ev);
    }
    return true;
  }

  matches(selector: string): boolean {
    if (selector === 'input[type="file"]') {
      return this.tagName === "INPUT" && this.getAttribute("type") === "file";
    }
    if (selector === "input-area-v2") {
      return this.tagName === "INPUT-AREA-V2";
    }
    if (selector === "file-preview-chip") {
      return this.tagName === "FILE-PREVIEW-CHIP";
    }
    return false;
  }

  querySelectorAll(selector: string): MockElement[] {
    const out: MockElement[] = [];
    const visit = (node: MockElement) => {
      for (const child of node.children) {
        if (child.matches(selector)) {
          out.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return out;
  }
}

function setupMockDocument(root: MockElement): void {
  const g = globalThis as Record<string, unknown>;
  g.HTMLElement = MockElement;
  g.window = {
    getComputedStyle: () => ({
      display: "block",
      visibility: "visible",
      opacity: "1",
    }),
  };
  g.document = {
    body: root,
    documentElement: root,
    querySelectorAll: (selector: string) => root.querySelectorAll(selector),
  };
}

async function runTests(): Promise<void> {
  // 1. decodeBase64ToBytes: plain ASCII + data URI + whitespace
  {
    const bytes = decodeBase64ToBytes("SGVsbG8gd29ybGQ=");
    assertEqual(
      new TextDecoder().decode(bytes),
      "Hello world",
      "decodeBase64ToBytes should decode plain base64",
    );

    const prefixed = decodeBase64ToBytes(
      "data:text/plain;base64, SGVs\nbG8h ",
    );
    assertEqual(
      new TextDecoder().decode(prefixed),
      "Hello!",
      "decodeBase64ToBytes should strip data URI prefix and whitespace",
    );

    let threw = false;
    try {
      decodeBase64ToBytes("   ");
    } catch {
      threw = true;
    }
    assertTrue(threw, "decodeBase64ToBytes should throw on empty payload");
  }

  // 2. Empty attachments array
  {
    const root = new MockElement("body");
    setupMockDocument(root);
    const res = await injectAttachments([], { chipWaitMs: 0 });
    assertEqual(res.ok, true, "Empty attachments should succeed");
    assertEqual(res.attachedCount, 0, "Empty attachments count should be 0");
    assertEqual(res.strategy, "none", "Empty attachments strategy should be none");
  }

  // 3. Strategy A: fileInput injection + chip detection
  {
    const root = new MockElement("body");
    const input = new MockElement("input", { type: "file" });
    input.setReadOnlyFiles(true);
    root.appendChild(input);
    const chip = new MockElement("file-preview-chip");
    input.addEventListener("change", () => {
      root.appendChild(chip);
    });
    setupMockDocument(root);

    const res = await injectAttachments(
      [
        {
          name: "notes.txt",
          mimeType: "text/plain",
          base64: "SGVsbG8=",
          sizeBytes: 5,
        },
      ],
      { chipWaitMs: 0 },
    );

    assertEqual(res.ok, true, "fileInput injection should succeed");
    assertEqual(res.strategy, "fileInput", "Should use fileInput strategy");
    assertEqual(res.attachedCount, 1, "Should report 1 attached file");
    assertEqual(res.chipDetected, true, "Should detect attachment chip");
    const fileList = input.files as { length: number; item: (i: number) => File | null };
    assertEqual(fileList.length, 1, "input.files should contain 1 file");
    assertEqual(
      fileList.item(0)?.name,
      "notes.txt",
      "Assigned file name should match",
    );
    const eventTypes = input.dispatchedEvents.map((e) => e.type);
    assertTrue(
      eventTypes.includes("input") && eventTypes.includes("change"),
      "fileInput should dispatch input and change events",
    );
  }

  // 4. Strategy B: fallback to dropZone paste + drop when fileInput missing
  {
    const root = new MockElement("body");
    const dropZone = new MockElement("input-area-v2");
    root.appendChild(dropZone);
    setupMockDocument(root);

    const res = await injectAttachments(
      [
        {
          name: "image.png",
          mimeType: "image/png",
          base64: "iVBORw0KGgo=",
          sizeBytes: 8,
        },
      ],
      { chipWaitMs: 0 },
    );

    assertEqual(res.ok, true, "dropPaste fallback should succeed");
    assertEqual(res.strategy, "dropPaste", "Should use dropPaste strategy");
    assertEqual(res.attachedCount, 1, "Should report 1 attached file");
    assertEqual(
      res.chipDetected,
      false,
      "Should succeed gracefully when no chip appears within timeout",
    );
    const eventTypes = dropZone.dispatchedEvents.map((e) => e.type);
    assertTrue(
      eventTypes.includes("paste") && eventTypes.includes("drop"),
      "dropZone should receive paste and drop events when paste is not prevented",
    );
  }

  // 4b. Strategy B skips drop when paste already handled the attachment (prevents duplicate upload)
  {
    const root = new MockElement("body");
    const dropZone = new MockElement("input-area-v2");
    dropZone.addEventListener("paste", (ev) => {
      ev.preventDefault();
      root.appendChild(new MockElement("file-preview-chip"));
    });
    root.appendChild(dropZone);
    setupMockDocument(root);

    const res = await injectAttachments(
      [
        {
          name: "image.png",
          mimeType: "image/png",
          base64: "iVBORw0KGgo=",
          sizeBytes: 8,
        },
      ],
      { chipWaitMs: 0 },
    );

    assertEqual(res.ok, true, "Handled paste should succeed");
    assertEqual(res.chipDetected, true, "Should detect chip added by paste handler");
    const eventTypes = dropZone.dispatchedEvents.map((e) => e.type);
    assertTrue(
      eventTypes.includes("paste") && !eventTypes.includes("drop"),
      "dropZone should skip drop when paste already handled the attachment",
    );
  }

  // 5. Fails cleanly when neither fileInput nor dropZone/editor exists
  {
    const root = new MockElement("body");
    setupMockDocument(root);

    const res = await injectAttachments(
      [
        {
          name: "doc.pdf",
          mimeType: "application/pdf",
          base64: "JVBERi0=",
          sizeBytes: 5,
        },
      ],
      { chipWaitMs: 0 },
    );

    assertEqual(res.ok, false, "Should fail when no target exists");
    assertEqual(res.attachedCount, 0, "Failed injection count should be 0");
    assertTrue(Boolean(res.error), "Failed injection should include error");
  }

  // 6. Fails cleanly on invalid base64
  {
    const root = new MockElement("body");
    root.appendChild(new MockElement("input", { type: "file" }));
    setupMockDocument(root);

    const res = await injectAttachments(
      [
        {
          name: "bad.bin",
          mimeType: "application/octet-stream",
          base64: "!!!not-base64!!!",
          sizeBytes: 4,
        },
      ],
      { chipWaitMs: 0 },
    );

    assertEqual(res.ok, false, "Invalid base64 should fail");
    assertTrue(
      Boolean(res.error?.includes("Failed to decode attachment")),
      "Error should mention decode failure",
    );
  }

  console.log("[attachmentInjector.test] PASS");
}

void runTests().catch((err) => {
  console.error("[attachmentInjector.test] FAIL", err);
  throw err;
});
