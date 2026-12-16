/**
 * Purpose: Unit tests for composer attachment dual-source capture, synthetic event exclusion, fail-closed integrity, and safe chip clearing.
 * Context: Exercises `composerAttachments.ts` and `attachmentInjector.ts` synthetic tracking in a headless mock DOM via `tsx`.
 * Exports/Usage: Standalone test runner executed by `packages/extension/scripts/run-tests.mjs`.
 * Prerequisites: Requires Node >= 22.18 with `tsx`; no external browser or JSDOM dependency required.
 */
import { MAX_ATTACHMENT_COUNT, MAX_ATTACHMENT_FILE_BYTES } from "@castor/shared";
import { injectAttachments } from "./attachmentInjector.js";
import {
  captureComposerAttachments,
  clearComposerAttachments,
  countComposerAttachmentChips,
  findRemoveButtonInChip,
  hasComposerAttachments,
  resetComposerAttachmentCache,
  seedComposerAttachments,
  startComposerAttachmentTracker,
  stopComposerAttachmentTracker,
} from "./composerAttachments.js";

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

class MockDomElement {
  tagName: string;
  isConnected = true;
  hidden = false;
  type = "";
  files: unknown = null;
  textContent = "";
  children: MockDomElement[] = [];
  parentElement: MockDomElement | null = null;
  private readonly attrs = new Map<string, string>();
  private readonly listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor(tagName = "div", attrs?: Record<string, string>, text = "") {
    this.tagName = tagName.toUpperCase();
    this.textContent = text;
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        this.attrs.set(k, v);
        if (k === "type") this.type = v;
      }
    }
  }

  get src(): string {
    return this.attrs.get("src") ?? "";
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  setAttribute(name: string, val: string): void {
    this.attrs.set(name, val);
    if (name === "type") this.type = val;
  }

  appendChild(child: MockDomElement): MockDomElement {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  remove(): void {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
    this.parentElement = null;
  }

  closest(selector: string): MockDomElement | null {
    const parts = selector.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
    let cur: MockDomElement | null = this;
    while (cur) {
      if (parts.includes(cur.tagName)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  getBoundingClientRect() {
    return { width: 100, height: 40, top: 0, left: 0, right: 100, bottom: 40 };
  }

  getClientRects() {
    return [this.getBoundingClientRect()];
  }

  addEventListener(type: string, cb: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(cb);
    this.listeners.set(type, list);
  }

  click(): void {
    for (const cb of this.listeners.get("click") ?? []) cb({ type: "click" });
  }

  dispatchEvent(ev: unknown): boolean {
    const type = (ev as { type?: string })?.type ?? "";
    for (const cb of this.listeners.get(type) ?? []) cb(ev);
    return true;
  }

  private hasAncestorTag(tag: string): boolean {
    const upper = tag.toUpperCase();
    let cur = this.parentElement;
    while (cur) {
      if (cur.tagName === upper) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  private hasClass(cls: string): boolean {
    return (this.attrs.get("class") ?? "").split(/\s+/).includes(cls);
  }

  matches(selector: string): boolean {
    if (selector === "input-area-v2 uploader-file-preview") {
      return this.tagName === "UPLOADER-FILE-PREVIEW" && this.hasAncestorTag("input-area-v2");
    }
    if (selector === "uploader-file-preview") return this.tagName === "UPLOADER-FILE-PREVIEW";
    if (selector === "input-area-v2") return this.tagName === "INPUT-AREA-V2";
    if (selector === "input-area-v2 .file-preview-container") {
      return this.hasClass("file-preview-container") && this.hasAncestorTag("input-area-v2");
    }
    if (selector === "uploader-file-preview-container .file-preview-container") {
      return this.hasClass("file-preview-container") && this.hasAncestorTag("uploader-file-preview-container");
    }
    if (selector === ".file-preview-container") return this.hasClass("file-preview-container");
    if (selector === 'input[type="file"]') return this.tagName === "INPUT" && this.getAttribute("type") === "file";
    if (selector === "button") return this.tagName === "BUTTON";
    if (selector === '[role="button"]') return this.getAttribute("role") === "button";
    if (selector === "mat-icon") return this.tagName === "MAT-ICON";
    if (selector === "[data-mat-icon-name]") return this.attrs.has("data-mat-icon-name");
    if (selector === "img") return this.tagName === "IMG";
    return false;
  }

  querySelectorAll(selector: string): MockDomElement[] {
    const out: MockDomElement[] = [];
    const visit = (node: MockDomElement) => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }
}

class MockEvent {
  readonly type: string;
  target: unknown = null;
  clipboardData?: unknown;
  dataTransfer?: unknown;
  defaultPrevented = false;

  constructor(type: string, init?: { clipboardData?: unknown; dataTransfer?: unknown }) {
    this.type = type;
    this.clipboardData = init?.clipboardData;
    this.dataTransfer = init?.dataTransfer;
  }

  preventDefault(): void {
    this.defaultPrevented = true;
  }
}

class MockMutationObserver {
  static instances: MockMutationObserver[] = [];
  private readonly cb: () => void;
  constructor(cb: () => void) {
    this.cb = cb;
    MockMutationObserver.instances.push(this);
  }
  observe(): void {}
  disconnect(): void {}
  static notifyAll(): void {
    for (const inst of [...MockMutationObserver.instances]) inst.cb();
  }
}

function setupHarness() {
  const g = globalThis as Record<string, unknown>;
  const root = new MockDomElement("body");
  const docListeners = new Map<string, Array<(ev: unknown) => void>>();

  g.HTMLElement = MockDomElement;
  g.Event = MockEvent;
  g.MutationObserver = MockMutationObserver;
  g.window = {
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
  };
  g.document = {
    body: root,
    documentElement: root,
    querySelectorAll: (sel: string) => root.querySelectorAll(sel),
    addEventListener: (type: string, cb: (ev: unknown) => void) => {
      const list = docListeners.get(type) ?? [];
      list.push(cb);
      docListeners.set(type, list);
    },
    removeEventListener: (type: string, cb: (ev: unknown) => void) => {
      const list = docListeners.get(type) ?? [];
      docListeners.set(type, list.filter((fn) => fn !== cb));
    },
    dispatchEvent: (ev: MockEvent) => {
      for (const cb of docListeners.get(ev.type) ?? []) cb(ev);
      return !ev.defaultPrevented;
    },
  };

  return {
    root,
    doc: g.document as { dispatchEvent: (ev: MockEvent) => boolean },
  };
}

function makeFakeFile(name: string, content: string, type = "text/plain"): File {
  const bytes = new TextEncoder().encode(content);
  return {
    name,
    type,
    size: bytes.byteLength,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  } as unknown as File;
}

function makeGeminiChip(root: MockDomElement, opts?: { imgSrc?: string; removeAttr?: Record<string, string>; removeText?: string; closeIcon?: boolean; editLabel?: string }): { chip: MockDomElement; editClicks: () => number; removeClicks: () => number } {
  const chip = new MockDomElement("uploader-file-preview", { class: "file-preview-chip ng-star-inserted" });
  const container = new MockDomElement("div", { class: "file-preview-container" });
  const media = new MockDomElement("gem-media-attachment");
  if (opts?.imgSrc) {
    media.appendChild(new MockDomElement("img", { src: opts.imgSrc, alt: "preview.png" }));
  }
  let editCount = 0;
  let removeCount = 0;
  const editBtn = new MockDomElement("button", { "aria-label": opts?.editLabel ?? "编辑图片" });
  editBtn.appendChild(new MockDomElement("mat-icon", { fonticon: "edit" }, "edit"));
  editBtn.addEventListener("click", () => {
    editCount += 1;
  });
  const removeBtn = new MockDomElement("button", opts?.removeAttr ?? { "aria-label": "移除附件" }, opts?.removeText ?? "");
  if (opts?.closeIcon !== false) {
    removeBtn.appendChild(new MockDomElement("mat-icon", { fonticon: "close" }, "close"));
  }
  removeBtn.addEventListener("click", () => {
    removeCount += 1;
    chip.remove();
  });
  media.appendChild(editBtn);
  media.appendChild(removeBtn);
  container.appendChild(media);
  chip.appendChild(container);
  root.appendChild(chip);
  return { chip, editClicks: () => editCount, removeClicks: () => removeCount };
}

async function runTests(): Promise<void> {
  // 1. Source 1: paste + drop + fileInput capture, synthetic event exclusion, and chip removal sync
  {
    const { root, doc } = setupHarness();
    let changeCalls = 0;
    startComposerAttachmentTracker(() => {
      changeCalls += 1;
    });

    // Paste event with clipboardData.files
    const file1 = makeFakeFile("shot.png", "PNGDATA", "image/png");
    doc.dispatchEvent(new MockEvent("paste", { clipboardData: { files: [file1] } }));
    makeGeminiChip(root);
    MockMutationObserver.notifyAll();

    // Drop event with dataTransfer.files
    const file2 = makeFakeFile("notes.txt", "HELLO", "text/plain");
    doc.dispatchEvent(new MockEvent("drop", { dataTransfer: { files: [file2] } }));
    const chip2 = makeGeminiChip(root);
    MockMutationObserver.notifyAll();

    // File input change event
    const file3 = makeFakeFile("spec.md", "# Spec", "text/markdown");
    const fileInput = new MockDomElement("input", { type: "file" });
    fileInput.files = [file3];
    root.appendChild(fileInput);
    const changeEv = new MockEvent("change");
    changeEv.target = fileInput;
    doc.dispatchEvent(changeEv);
    makeGeminiChip(root);
    MockMutationObserver.notifyAll();

    assertTrue(hasComposerAttachments(), "Should detect 3 composer chips");
    assertEqual(countComposerAttachmentChips(), 3, "Chip count should be 3");
    assertTrue(changeCalls >= 1, "onChange callback should fire on chip updates");

    // Synthetic injectAttachments MUST be ignored by Source 1 tracker
    const origDispatch = fileInput.dispatchEvent.bind(fileInput);
    fileInput.dispatchEvent = (ev: unknown) => {
      const m = ev as MockEvent;
      m.target = fileInput;
      doc.dispatchEvent(m);
      return origDispatch(ev);
    };
    await injectAttachments(
      [{ name: "synthetic.txt", mimeType: "text/plain", base64: "U1lO", sizeBytes: 3 }],
      { chipWaitMs: 0 },
    );

    // Remove middle chip (#2 notes.txt) manually; remaining should be shot.png + spec.md
    chip2.chip.remove();
    MockMutationObserver.notifyAll();

    const captured = await captureComposerAttachments();
    assertEqual(captured.ok, true, "Capture after manual removal should succeed");
    assertEqual(captured.attachments.length, 2, "Remaining captured attachments should match 2 DOM chips");
    assertEqual(captured.attachments[0]?.name, "shot.png", "First chip file preserved");
    assertEqual(captured.attachments[1]?.name, "spec.md", "Third chip file preserved after removing second");

    stopComposerAttachmentTracker();
  }

  // 2. Source 1 via clipboardData.items fallback
  {
    const { root, doc } = setupHarness();
    startComposerAttachmentTracker();
    const itemFile = makeFakeFile("clip.png", "CLIP", "image/png");
    doc.dispatchEvent(
      new MockEvent("paste", {
        clipboardData: {
          files: [],
          items: [{ kind: "file", getAsFile: () => itemFile }],
        },
      }),
    );
    makeGeminiChip(root);
    const captured = await captureComposerAttachments();
    assertEqual(captured.ok, true, "clipboardData.items fallback should succeed");
    assertEqual(captured.attachments[0]?.name, "clip.png", "Captured name from items");
    stopComposerAttachmentTracker();
  }

  // 3. Source 2 fallback: data URI + blob URI (when no Source 1 event was observed)
  {
    const { root } = setupHarness();
    resetComposerAttachmentCache();
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: true,
      blob: async () => makeFakeFile("blob.png", "BLOBPNG", "image/png"),
    })) as unknown as typeof fetch;

    try {
      makeGeminiChip(root, { imgSrc: "data:image/png;base64,QUJD" });
      makeGeminiChip(root, { imgSrc: "blob:https://gemini.google.com/123" });

      const captured = await captureComposerAttachments();
      assertEqual(captured.ok, true, "Source 2 data + blob fallback should succeed");
      assertEqual(captured.attachments.length, 2, "Both fallback chips should be extracted");
      assertEqual(captured.attachments[0]?.base64, "QUJD", "Data URI base64 extracted");
      assertEqual(captured.attachments[1]?.mimeType, "image/png", "Blob URI mimeType extracted");
    } finally {
      globalThis.fetch = prevFetch;
    }
  }

  // 4. Fail-closed integrity when chip cannot be read (non-image chip without Source 1 cache)
  {
    const { root } = setupHarness();
    resetComposerAttachmentCache();
    makeGeminiChip(root); // No img src and no Source 1 File
    const captured = await captureComposerAttachments();
    assertEqual(captured.ok, false, "Unreadable chip MUST fail closed");
    assertEqual(captured.attachments.length, 0, "Failed capture must return empty attachments");
    assertTrue(Boolean(captured.error), "Failed capture must include descriptive error");
  }

  // 5. Enforces MAX_ATTACHMENT_COUNT and MAX_ATTACHMENT_FILE_BYTES
  {
    const { root, doc } = setupHarness();
    startComposerAttachmentTracker();
    for (let i = 0; i < MAX_ATTACHMENT_COUNT + 1; i += 1) {
      doc.dispatchEvent(
        new MockEvent("paste", {
          clipboardData: { files: [makeFakeFile(`f${i}.txt`, "x")] },
        }),
      );
      makeGeminiChip(root);
    }
    const tooMany = await captureComposerAttachments();
    assertEqual(tooMany.ok, false, "Exceeding MAX_ATTACHMENT_COUNT should fail");

    stopComposerAttachmentTracker();
    const { root: root2, doc: doc2 } = setupHarness();
    startComposerAttachmentTracker();
    const oversized = {
      name: "huge.bin",
      type: "application/octet-stream",
      size: MAX_ATTACHMENT_FILE_BYTES + 1,
      arrayBuffer: async () => new ArrayBuffer(0),
    } as unknown as File;
    doc2.dispatchEvent(new MockEvent("paste", { clipboardData: { files: [oversized] } }));
    makeGeminiChip(root2);
    const tooBig = await captureComposerAttachments();
    assertEqual(tooBig.ok, false, "Exceeding MAX_ATTACHMENT_FILE_BYTES should fail");
    stopComposerAttachmentTracker();
  }

  // 6. clearComposerAttachments clicks ONLY remove button and NEVER edit button
  {
    const { root } = setupHarness();
    const c1 = makeGeminiChip(root, { removeAttr: { "aria-label": "移除附件" } });
    const c2 = makeGeminiChip(root, { removeAttr: { mattooltip: "Remove attachment" }, editLabel: "Edit image" });
    const c3 = makeGeminiChip(root, { removeAttr: {}, removeText: "", closeIcon: true });

    const btn1 = findRemoveButtonInChip(c1.chip as unknown as Element);
    assertEqual(btn1?.getAttribute("aria-label"), "移除附件", "Finds zh remove button");
    const btn2 = findRemoveButtonInChip(c2.chip as unknown as Element);
    assertEqual(btn2?.getAttribute("mattooltip"), "Remove attachment", "Finds en remove button");
    const btn3 = findRemoveButtonInChip(c3.chip as unknown as Element);
    assertTrue(btn3 !== null, "Finds close icon fallback remove button");

    const cleared = await clearComposerAttachments(200);
    assertEqual(cleared, true, "clearComposerAttachments should clear all chips");
    assertEqual(countComposerAttachmentChips(), 0, "Zero chips remain after clear");
    assertEqual(c1.editClicks() + c2.editClicks() + c3.editClicks(), 0, "MUST NEVER click edit button");
    assertEqual(c1.removeClicks(), 1, "Clicked remove button on chip 1");
    assertEqual(c2.removeClicks(), 1, "Clicked remove button on chip 2");
    assertEqual(c3.removeClicks(), 1, "Clicked remove button on chip 3");
  }

  // 7. clearComposerAttachments returns false on timeout when chip stays in DOM
  {
    const { root } = setupHarness();
    const stubborn = new MockDomElement("uploader-file-preview");
    root.appendChild(stubborn);
    const cleared = await clearComposerAttachments(60);
    assertEqual(cleared, false, "Should return false when chip does not clear before timeout");
  }

  // 8. seedComposerAttachments preserves lossless re-capture of refilled non-image files
  {
    const { root } = setupHarness();
    startComposerAttachmentTracker();
    seedComposerAttachments([
      {
        name: "spec.pdf",
        mimeType: "application/pdf",
        base64: btoa("PDF-DATA"),
        sizeBytes: 8,
      },
    ]);
    makeGeminiChip(root); // Non-image chip with no <img>
    const recaptured = await captureComposerAttachments();
    assertEqual(recaptured.ok, true, "Seeded refilled non-image chip should re-capture losslessly");
    assertEqual(recaptured.attachments.length, 1, "Captured 1 seeded attachment");
    assertEqual(recaptured.attachments[0]?.name, "spec.pdf", "Preserved seeded filename");
    assertEqual(recaptured.attachments[0]?.mimeType, "application/pdf", "Preserved seeded mimeType");
    stopComposerAttachmentTracker();
  }

  // 9. Chat history .file-preview-container placeholders (and empty containers) must never count as composer attachments
  {
    const { root } = setupHarness();
    for (let i = 0; i < 12; i += 1) {
      const uq = new MockDomElement("user-query");
      const uqc = new MockDomElement("user-query-content");
      uqc.appendChild(new MockDomElement("div", { class: "file-preview-container" }));
      uq.appendChild(uqc);
      root.appendChild(uq);
    }
    const inputArea = new MockDomElement("input-area-v2");
    inputArea.appendChild(new MockDomElement("div", { class: "file-preview-container" }));
    root.appendChild(inputArea);

    assertEqual(countComposerAttachmentChips(), 0, "History and empty .file-preview-container divs must not count as chips");
    assertEqual(hasComposerAttachments(), false, "hasComposerAttachments must be false when only history placeholders exist");
    const capEmpty = await captureComposerAttachments();
    assertEqual(capEmpty.ok, true, "Capturing text-only composer with 12 history turns must succeed");
    assertEqual(capEmpty.attachments.length, 0, "No phantom attachments captured from chat history");

    // Adding a real chip inside input-area-v2 is still detected accurately (count = 1)
    makeGeminiChip(inputArea, { imgSrc: "data:image/png;base64,iVBORw0KGgo=" });
    assertEqual(countComposerAttachmentChips(), 1, "Single real chip inside input-area-v2 counts as 1");
  }

  console.log("[composerAttachments.test] PASS");
}

void runTests().catch((err) => {
  console.error("[composerAttachments.test] FAIL", err);
  throw err;
});
