/**
 * Purpose: Dual-source composer attachment capture, DOM chip synchronization, and safe chip clearing for Gemini Web.
 * Context: Used by the isolated content script to capture user-attached files for queue items without mixing drafts and clear chips safely.
 * Exports/Usage: Exports tracker lifecycle, `captureComposerAttachments`, `clearComposerAttachments`, `countComposerAttachmentChips`, `hasComposerAttachments`, `resetComposerAttachmentCache`, and `findRemoveButtonInChip`.
 * Prerequisites: Requires `@castor/shared` limits, `attachmentInjector` synthetic event tracking, and `selectors` DOM probes.
 */
import {
  MAX_ATTACHMENT_COUNT,
  MAX_ATTACHMENT_FILE_BYTES,
  MAX_ATTACHMENTS_TOTAL_BYTES,
  type EncodedAttachment,
} from "@castor/shared";
import { decodeBase64ToBytes, isSyntheticAttachmentEvent } from "./attachmentInjector.js";
import { queryAllProbe } from "./selectors.js";

const PENDING_FILE_TTL_MS = 10_000;
const CLEAR_POLL_INTERVAL_MS = 40;
const BASE64_CHUNK_SIZE = 0x8000;
const EDIT_BUTTON_RE = /编辑|edit/i;
const REMOVE_BUTTON_RE = /移除附件|移除|删除|remove|delete/i;
const CLOSE_ICON_RE = /^(?:close|cancel)$/i;
const MIME_EXT_MAP: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
  "application/pdf": "pdf",
  "text/plain": "txt",
};

export interface CaptureComposerAttachmentsResult {
  ok: boolean;
  attachments: EncodedAttachment[];
  error?: string;
}

interface PendingFileEntry {
  file: File;
  capturedAt: number;
}

let trackerActive = false;
let onChipsChangeCallback: (() => void) | null = null;
let pendingFiles: PendingFileEntry[] = [];
let chipFileMap = new WeakMap<Element, File>();
let lastObservedChipCount = 0;
let domObserver: MutationObserver | null = null;
let onPasteListener: ((event: Event) => void) | null = null;
let onDropListener: ((event: Event) => void) | null = null;
let onChangeListener: ((event: Event) => void) | null = null;

function getAttachmentChips(): Element[] {
  return typeof document === "undefined" ? [] : queryAllProbe("attachmentChip", document).elements;
}

export function countComposerAttachmentChips(): number {
  return getAttachmentChips().length;
}

export function hasComposerAttachments(): boolean {
  return countComposerAttachmentChips() > 0;
}

export function resetComposerAttachmentCache(): void {
  pendingFiles = [];
  chipFileMap = new WeakMap<Element, File>();
  lastObservedChipCount = getAttachmentChips().length;
}

function createSeededFile(att: EncodedAttachment): File {
  const bytes = decodeBase64ToBytes(att.base64);
  const buffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  const type = att.mimeType || "application/octet-stream";
  if (typeof File === "function") {
    return new File([buffer], att.name, { type });
  }
  return {
    name: att.name,
    type,
    size: bytes.byteLength,
    arrayBuffer: async () => buffer,
  } as unknown as File;
}

export function seedComposerAttachments(attachments: readonly EncodedAttachment[]): void {
  if (attachments.length === 0) return;
  const now = Date.now();
  for (const att of attachments) {
    pendingFiles.push({ file: createSeededFile(att), capturedAt: now });
  }
  reconcileChipsWithCache(false);
}

function reconcileChipsWithCache(notifyIfChanged = false): Element[] {
  const now = Date.now();
  if (pendingFiles.length > 0) {
    pendingFiles = pendingFiles.filter((entry) => now - entry.capturedAt <= PENDING_FILE_TTL_MS);
  }
  const chips = getAttachmentChips();
  if (chips.length === 0) {
    if (lastObservedChipCount > 0) pendingFiles = [];
  } else {
    for (const chip of chips) {
      if (!chipFileMap.has(chip) && pendingFiles.length > 0) {
        const next = pendingFiles.shift();
        if (next) chipFileMap.set(chip, next.file);
      }
    }
  }
  const changed = chips.length !== lastObservedChipCount;
  lastObservedChipCount = chips.length;
  if (changed && notifyIfChanged) onChipsChangeCallback?.();
  return chips;
}

function extractFilesFromDataTransfer(dt: DataTransfer | null | undefined): File[] {
  if (!dt) return [];
  if (dt.files && dt.files.length > 0) return Array.from(dt.files);
  const files: File[] = [];
  if (dt.items) {
    for (let i = 0; i < dt.items.length; i += 1) {
      const item = dt.items[i];
      if (item?.kind === "file" && typeof item.getAsFile === "function") {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
  }
  return files;
}

function isFileInputElement(target: EventTarget | null): target is HTMLInputElement {
  if (!target || typeof target !== "object") return false;
  const el = target as Element & { type?: string };
  return el.tagName?.toUpperCase() === "INPUT" && (el.type === "file" || el.getAttribute?.("type") === "file");
}

function recordCapturedFiles(files: File[]): void {
  if (files.length === 0) return;
  const now = Date.now();
  for (const file of files) pendingFiles.push({ file, capturedAt: now });
  reconcileChipsWithCache(true);
}

export function startComposerAttachmentTracker(onChange?: () => void): void {
  onChipsChangeCallback = onChange ?? null;
  if (trackerActive || typeof document === "undefined") return;
  trackerActive = true;
  lastObservedChipCount = getAttachmentChips().length;

  onPasteListener = (ev: Event) => {
    if (!isSyntheticAttachmentEvent(ev)) {
      recordCapturedFiles(extractFilesFromDataTransfer((ev as ClipboardEvent).clipboardData));
    }
  };
  onDropListener = (ev: Event) => {
    if (!isSyntheticAttachmentEvent(ev)) {
      recordCapturedFiles(extractFilesFromDataTransfer((ev as DragEvent).dataTransfer));
    }
  };
  onChangeListener = (ev: Event) => {
    if (!isSyntheticAttachmentEvent(ev) && isFileInputElement(ev.target)) {
      recordCapturedFiles(ev.target.files ? Array.from(ev.target.files) : []);
    }
  };
  document.addEventListener("paste", onPasteListener, true);
  document.addEventListener("drop", onDropListener, true);
  document.addEventListener("change", onChangeListener, true);

  if (typeof MutationObserver === "function") {
    const root = document.body ?? document.documentElement;
    if (root) {
      domObserver = new MutationObserver(() => reconcileChipsWithCache(true));
      domObserver.observe(root, { childList: true, subtree: true });
    }
  }
}

export function stopComposerAttachmentTracker(): void {
  if (typeof document !== "undefined") {
    if (onPasteListener) document.removeEventListener("paste", onPasteListener, true);
    if (onDropListener) document.removeEventListener("drop", onDropListener, true);
    if (onChangeListener) document.removeEventListener("change", onChangeListener, true);
  }
  onPasteListener = null;
  onDropListener = null;
  onChangeListener = null;
  domObserver?.disconnect();
  domObserver = null;
  trackerActive = false;
  onChipsChangeCallback = null;
  resetComposerAttachmentCache();
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_SIZE) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + BASE64_CHUNK_SIZE));
  }
  return btoa(binary);
}

async function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") {
    return new Uint8Array(await blob.arrayBuffer());
  }
  if (typeof Response === "function") {
    return new Uint8Array(await new Response(blob).arrayBuffer());
  }
  throw new Error("Current environment cannot read attachment bytes");
}

function buildEncodedAttachment(
  bytes: Uint8Array,
  rawName: string,
  rawMimeType: string,
): EncodedAttachment {
  const mimeType = rawMimeType.trim().slice(0, 128) || "application/octet-stream";
  const ext = MIME_EXT_MAP[mimeType.toLowerCase().split(";")[0]?.trim() ?? ""] ?? "bin";
  const cleanedName = rawName.replace(/[\r\n]+/g, " ").trim();
  const name = (cleanedName || `attachment.${ext}`).slice(0, 255);
  if (bytes.byteLength === 0) throw new Error(`附件 "${name}" 内容为空`);
  if (bytes.byteLength > MAX_ATTACHMENT_FILE_BYTES) {
    throw new Error(`附件 "${name}" 超过单文件大小上限 (10 MB)`);
  }
  return { name, mimeType, base64: bytesToBase64(bytes), sizeBytes: bytes.byteLength };
}

async function encodeBlobToAttachment(
  blob: Blob,
  name: string,
  fallbackMime = "application/octet-stream",
): Promise<EncodedAttachment> {
  if (blob.size > MAX_ATTACHMENT_FILE_BYTES) {
    throw new Error(`附件 "${name}" 超过单文件大小上限 (10 MB)`);
  }
  return buildEncodedAttachment(await readBlobBytes(blob), name, blob.type || fallbackMime);
}

function findPreviewImageSrc(chip: Element): { src: string; alt: string } | null {
  const imgs = chip.tagName.toUpperCase() === "IMG" ? [chip] : Array.from(chip.querySelectorAll("img"));
  for (const img of imgs) {
    const src = img.getAttribute("src") ?? (img as HTMLImageElement).src ?? "";
    if (src.startsWith("blob:") || src.startsWith("data:")) {
      return { src, alt: img.getAttribute("alt") ?? "" };
    }
  }
  return null;
}

function deriveChipAttachmentName(
  chip: Element,
  alt: string,
  mimeType: string,
  index: number,
): string {
  const candidates = [
    alt,
    chip.getAttribute("data-file-name") ?? "",
    chip.getAttribute("aria-label") ?? "",
    chip.getAttribute("title") ?? "",
  ];
  for (const raw of candidates) {
    const trimmed = raw.trim();
    if (trimmed && !EDIT_BUTTON_RE.test(trimmed) && !REMOVE_BUTTON_RE.test(trimmed)) {
      return trimmed;
    }
  }
  const ext = MIME_EXT_MAP[mimeType.toLowerCase().split(";")[0]?.trim() ?? ""] ?? "bin";
  return `attachment-${index + 1}.${ext}`;
}

function decodeDataUrlAttachment(dataUrl: string, name: string): EncodedAttachment {
  const match = /^data:([^;,]+)?(?:;charset=[^;,]+)?(;base64)?,(.*)$/is.exec(dataUrl.trim());
  if (!match) throw new Error(`无法解析附件 "${name}" 的 data URL`);
  const mimeType = match[1]?.trim() || "application/octet-stream";
  const payload = match[3] ?? "";
  const bytes = match[2]
    ? decodeBase64ToBytes(payload)
    : new TextEncoder().encode(decodeURIComponent(payload));
  return buildEncodedAttachment(bytes, name, mimeType);
}

async function extractAttachmentFromChipDom(chip: Element, index: number): Promise<EncodedAttachment> {
  const preview = findPreviewImageSrc(chip);
  if (!preview) {
    throw new Error("无法读取非图片或已失效预览附件的内容，请移除后重新上传");
  }
  if (preview.src.startsWith("data:")) {
    const mimeHint = /^data:([^;,]+)/i.exec(preview.src)?.[1] ?? "application/octet-stream";
    return decodeDataUrlAttachment(preview.src, deriveChipAttachmentName(chip, preview.alt, mimeHint, index));
  }
  const res = await fetch(preview.src);
  if (!res.ok) throw new Error(`无法读取附件预览资源 (HTTP ${res.status})`);
  const blob = await res.blob();
  const name = deriveChipAttachmentName(chip, preview.alt, blob.type || "image/png", index);
  return encodeBlobToAttachment(blob, name, "image/png");
}

export async function captureComposerAttachments(): Promise<CaptureComposerAttachmentsResult> {
  const chips = reconcileChipsWithCache(false);
  if (chips.length === 0) return { ok: true, attachments: [] };
  if (chips.length > MAX_ATTACHMENT_COUNT) {
    return { ok: false, attachments: [], error: `附件数量超过上限（最多 ${MAX_ATTACHMENT_COUNT} 个）` };
  }

  const attachments: EncodedAttachment[] = [];
  let totalBytes = 0;
  for (let i = 0; i < chips.length; i += 1) {
    const chip = chips[i]!;
    try {
      const cachedFile = chipFileMap.get(chip);
      const encoded = cachedFile
        ? await encodeBlobToAttachment(cachedFile, cachedFile.name)
        : await extractAttachmentFromChipDom(chip, i);
      totalBytes += encoded.sizeBytes;
      if (totalBytes > MAX_ATTACHMENTS_TOTAL_BYTES) {
        return { ok: false, attachments: [], error: "附件总大小超过限制 (20 MB)" };
      }
      attachments.push(encoded);
    } catch (err) {
      return { ok: false, attachments: [], error: err instanceof Error ? err.message : String(err) };
    }
  }
  if (attachments.length !== chips.length) {
    return { ok: false, attachments: [], error: "部分附件未能读取，已中止入队以避免丢失附件" };
  }
  return { ok: true, attachments };
}

function collectButtonLabels(btn: Element): string[] {
  return [
    btn.getAttribute("aria-label") ?? "",
    btn.getAttribute("mattooltip") ?? "",
    btn.getAttribute("title") ?? "",
    (btn as HTMLElement).innerText ?? btn.textContent ?? "",
  ]
    .map((s) => s.trim())
    .filter(Boolean);
}

function hasCloseIconChild(btn: Element): boolean {
  for (const sel of ["mat-icon", "[data-mat-icon-name]"]) {
    let icons: Element[] = [];
    try {
      icons = Array.from(btn.querySelectorAll(sel));
    } catch {
      continue;
    }
    for (const icon of icons) {
      const iconName = (icon.getAttribute("fonticon") ?? icon.getAttribute("data-mat-icon-name") ?? "").trim();
      const iconText = (icon.textContent ?? "").trim();
      if (CLOSE_ICON_RE.test(iconName) || CLOSE_ICON_RE.test(iconText)) return true;
    }
  }
  return false;
}

function collectButtonsInChip(chip: Element): Element[] {
  const seen = new Set<Element>();
  const buttons: Element[] = [];
  for (const sel of ["button", '[role="button"]']) {
    try {
      for (const el of chip.querySelectorAll(sel)) {
        if (!seen.has(el)) {
          seen.add(el);
          buttons.push(el);
        }
      }
    } catch {
      // Ignore selector errors in lightweight mocks.
    }
  }
  return buttons;
}

export function findRemoveButtonInChip(chip: Element): HTMLElement | null {
  for (const btn of collectButtonsInChip(chip)) {
    const labels = collectButtonLabels(btn);
    if (labels.some((label) => EDIT_BUTTON_RE.test(label))) continue;
    if (labels.some((label) => REMOVE_BUTTON_RE.test(label)) || hasCloseIconChild(btn)) {
      return btn as HTMLElement;
    }
  }
  return null;
}

function waitForChipsCleared(timeoutMs: number): Promise<boolean> {
  if (countComposerAttachmentChips() === 0) return Promise.resolve(true);
  if (timeoutMs <= 0) return Promise.resolve(false);

  return new Promise<boolean>((resolve) => {
    let settled = false;
    let observer: MutationObserver | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (cleared: boolean) => {
      if (settled) return;
      settled = true;
      observer?.disconnect();
      if (pollTimer !== null) clearInterval(pollTimer);
      if (deadlineTimer !== null) clearTimeout(deadlineTimer);
      resolve(cleared);
    };
    const check = () => {
      if (countComposerAttachmentChips() === 0) finish(true);
    };
    if (typeof MutationObserver === "function") {
      try {
        const root = document.body ?? document.documentElement;
        if (root) {
          observer = new MutationObserver(check);
          observer.observe(root, { childList: true, subtree: true });
        }
      } catch {
        observer = null;
      }
    }
    pollTimer = setInterval(check, CLEAR_POLL_INTERVAL_MS);
    deadlineTimer = setTimeout(() => finish(countComposerAttachmentChips() === 0), timeoutMs);
  });
}

export async function clearComposerAttachments(timeoutMs = 1500): Promise<boolean> {
  const chips = getAttachmentChips();
  if (chips.length === 0) {
    resetComposerAttachmentCache();
    return true;
  }
  for (const chip of chips) {
    const removeBtn = findRemoveButtonInChip(chip);
    if (removeBtn && typeof removeBtn.click === "function") removeBtn.click();
  }
  if (await waitForChipsCleared(timeoutMs)) {
    resetComposerAttachmentCache();
    onChipsChangeCallback?.();
    return true;
  }
  reconcileChipsWithCache(true);
  return false;
}
