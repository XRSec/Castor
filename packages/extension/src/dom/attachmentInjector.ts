import type { EncodedAttachment } from "@castor/shared";
import { queryAllProbe, queryProbe } from "./selectors.js";

const DEFAULT_CHIP_WAIT_MS = 2500;
const CHIP_POLL_INTERVAL_MS = 80;

const syntheticAttachmentEvents = new WeakSet<Event>();
let injectingDepth = 0;

export function isSyntheticAttachmentEvent(event: Event): boolean {
  return injectingDepth > 0 || syntheticAttachmentEvents.has(event);
}

export interface InjectAttachmentsOptions {
  chipWaitMs?: number;
}

export interface InjectAttachmentsResult {
  ok: boolean;
  attachedCount: number;
  strategy?: "fileInput" | "dropPaste" | "none";
  chipDetected?: boolean;
  error?: string;
}

export function decodeBase64ToBytes(base64: string): Uint8Array {
  const trimmed = base64.trim();
  if (!trimmed) {
    throw new Error("Attachment base64 payload is empty");
  }
  const commaIdx = trimmed.indexOf(",");
  const rawPayload =
    trimmed.startsWith("data:") && commaIdx >= 0
      ? trimmed.slice(commaIdx + 1)
      : trimmed;
  const normalized = rawPayload.replace(/\s+/g, "");
  if (!normalized) {
    throw new Error("Attachment base64 payload is empty");
  }
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function createFileFromAttachment(att: EncodedAttachment): File {
  const bytes = decodeBase64ToBytes(att.base64);
  const buffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  const type = att.mimeType || "application/octet-stream";
  if (typeof File === "function") {
    return new File([buffer], att.name, { type });
  }
  return { name: att.name, type, size: bytes.byteLength } as unknown as File;
}

function createFallbackFileList(files: File[]): FileList {
  const list: Record<string | number, unknown> = {
    length: files.length,
    item: (index: number) => files[index] ?? null,
    [Symbol.iterator]: function* () {
      for (const file of files) yield file;
    },
  };
  files.forEach((file, i) => {
    list[i] = file;
  });
  return list as unknown as FileList;
}

function buildDataTransfer(files: File[]): DataTransfer | null {
  if (typeof DataTransfer !== "function") return null;
  try {
    const dt = new DataTransfer();
    if (dt.items && typeof dt.items.add === "function") {
      for (const file of files) dt.items.add(file);
    }
    return dt;
  } catch {
    return null;
  }
}

function isFileInputElement(el: Element | null): el is HTMLInputElement {
  if (!el) return false;
  if (typeof HTMLInputElement === "function" && el instanceof HTMLInputElement) {
    return el.type === "file" || el.getAttribute("type") === "file";
  }
  return (
    el.tagName.toUpperCase() === "INPUT" &&
    ((el as HTMLInputElement).type === "file" || el.getAttribute("type") === "file")
  );
}

function tryInjectViaFileInput(files: File[], dt: DataTransfer | null): boolean {
  const probe = queryProbe("fileInput", document);
  if (!isFileInputElement(probe.element)) return false;
  const inputEl = probe.element;
  const targetFileList =
    dt?.files && dt.files.length >= files.length
      ? dt.files
      : createFallbackFileList(files);

  let assigned = false;
  try {
    inputEl.files = targetFileList;
    assigned = Boolean(inputEl.files && inputEl.files.length >= files.length);
  } catch {
    assigned = false;
  }
  if (!assigned) {
    try {
      Object.defineProperty(inputEl, "files", { value: targetFileList, configurable: true });
      assigned = true;
    } catch {
      return false;
    }
  }
  try {
    const inputEv = new Event("input", { bubbles: true });
    const changeEv = new Event("change", { bubbles: true });
    syntheticAttachmentEvents.add(inputEv);
    syntheticAttachmentEvents.add(changeEv);
    inputEl.dispatchEvent(inputEv);
    inputEl.dispatchEvent(changeEv);
    return true;
  } catch {
    return false;
  }
}

function dispatchSyntheticTransferEvent(
  target: Element,
  eventType: "paste" | "drop",
  propName: "clipboardData" | "dataTransfer",
  dt: DataTransfer | null,
  fallbackDt: DataTransfer,
): { dispatched: boolean; handled: boolean } {
  try {
    let ev: Event;
    if (eventType === "paste" && typeof ClipboardEvent === "function" && dt) {
      ev = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt });
    } else if (eventType === "drop" && typeof DragEvent === "function" && dt) {
      ev = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt });
    } else {
      ev = new Event(eventType, { bubbles: true, cancelable: true });
      Object.defineProperty(ev, propName, { value: dt ?? fallbackDt, configurable: true });
    }
    syntheticAttachmentEvents.add(ev);
    const notCanceled = target.dispatchEvent(ev);
    return { dispatched: true, handled: ev.defaultPrevented || !notCanceled };
  } catch {
    return { dispatched: false, handled: false };
  }
}

function tryInjectViaDropZone(
  files: File[],
  dt: DataTransfer | null,
  beforeChipCount: number,
): boolean {
  const dropZone =
    queryProbe("attachmentDropZone", document, { visibleOnly: true }).element ??
    queryProbe("inputEditor", document, { visibleOnly: true }).element;
  if (!dropZone) return false;
  const fallbackDt = dt ?? ({ files: createFallbackFileList(files) } as unknown as DataTransfer);
  const pasteRes = dispatchSyntheticTransferEvent(
    dropZone,
    "paste",
    "clipboardData",
    dt,
    fallbackDt,
  );
  if (
    pasteRes.handled ||
    queryAllProbe("attachmentChip", document).count > beforeChipCount
  ) {
    return true;
  }
  const dropRes = dispatchSyntheticTransferEvent(
    dropZone,
    "drop",
    "dataTransfer",
    dt,
    fallbackDt,
  );
  return pasteRes.dispatched || dropRes.dispatched;
}

function waitForNewAttachmentChip(beforeCount: number, timeoutMs: number): Promise<boolean> {
  if (queryAllProbe("attachmentChip", document).count > beforeCount) {
    return Promise.resolve(true);
  }
  if (timeoutMs <= 0) return Promise.resolve(false);

  return new Promise<boolean>((resolve) => {
    let settled = false;
    let observer: MutationObserver | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (detected: boolean) => {
      if (settled) return;
      settled = true;
      observer?.disconnect();
      if (pollTimer !== null) clearInterval(pollTimer);
      if (deadlineTimer !== null) clearTimeout(deadlineTimer);
      resolve(detected);
    };

    const check = () => {
      if (queryAllProbe("attachmentChip", document).count > beforeCount) finish(true);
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
    pollTimer = setInterval(check, CHIP_POLL_INTERVAL_MS);
    deadlineTimer = setTimeout(() => {
      finish(queryAllProbe("attachmentChip", document).count > beforeCount);
    }, timeoutMs);
  });
}

export async function injectAttachments(
  attachments: EncodedAttachment[],
  options?: InjectAttachmentsOptions,
): Promise<InjectAttachmentsResult> {
  if (attachments.length === 0) {
    return { ok: true, attachedCount: 0, strategy: "none", chipDetected: false };
  }

  let files: File[];
  try {
    files = attachments.map(createFileFromAttachment);
  } catch (err) {
    return {
      ok: false,
      attachedCount: 0,
      error: `Failed to decode attachment: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const dt = buildDataTransfer(files);
  const beforeChipCount = queryAllProbe("attachmentChip", document).count;

  let strategy: "fileInput" | "dropPaste" | null = null;
  injectingDepth += 1;
  try {
    if (tryInjectViaFileInput(files, dt)) {
      strategy = "fileInput";
    } else if (tryInjectViaDropZone(files, dt, beforeChipCount)) {
      strategy = "dropPaste";
    }
  } finally {
    injectingDepth = Math.max(0, injectingDepth - 1);
  }

  if (!strategy) {
    return {
      ok: false,
      attachedCount: 0,
      error: "Could not locate file input or attachment drop zone",
    };
  }

  const chipDetected = await waitForNewAttachmentChip(
    beforeChipCount,
    options?.chipWaitMs ?? DEFAULT_CHIP_WAIT_MS,
  );

  return { ok: true, attachedCount: files.length, strategy, chipDetected };
}
