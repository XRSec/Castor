import type { EncodedAttachment } from "@castor/shared";
import { dismissNoticeDialogsIfNeeded } from "../content/noticeDialog.js";
import { injectAttachments } from "./attachmentInjector.js";
import { readActiveModel, switchActiveModel } from "./modelSwitcher.js";
import {
  isVisibleElement,
  queryAllProbe,
  queryProbe,
  resolveEditableElement,
} from "./selectors.js";

const EDITOR_WAIT_MS = 2000;
const SEND_BUTTON_WAIT_MS = 2500;
const UNFOCUSED_SEND_BUTTON_WAIT_MS = 4500;
const TRANSIENT_STOP_WAIT_MS = 1500;
const DRAFT_CLEAR_WAIT_MS = 400;
const FALLBACK_POLL_INTERVAL_MS = 100;
const SEND_NUDGE_DELAY_MS = 300;
const MUTATION_ATTRIBUTE_FILTER = [
  "disabled",
  "aria-disabled",
  "class",
  "hidden",
  "style",
];

export interface InjectPromptOptions {
  preserveDraft?: boolean;
  attachments?: EncodedAttachment[];
  model?: string;
  chipWaitMs?: number;
}

export interface InjectPromptResult {
  ok: boolean;
  error?: string;
  activeModel?: string;
  modelSwitched?: boolean;
  attachedCount?: number;
}

function isDocumentUnfocusedOrHidden(): boolean {
  return (
    document.visibilityState === "hidden" ||
    (typeof document.hasFocus === "function" && !document.hasFocus())
  );
}

interface ObserveDomOptions<T> {
  timeoutMs: number;
  evaluate: () => T | null | undefined | false;
  fallbackIntervalMs?: number;
  onTimeout?: () => T;
}

function observeDomUntil<T>(options: ObserveDomOptions<T>): Promise<T> {
  const immediate = options.evaluate();
  if (immediate) {
    return Promise.resolve(immediate);
  }

  return new Promise<T>((resolve) => {
    let settled = false;
    let observer: MutationObserver | null = null;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
    let fallbackTimer: ReturnType<typeof setInterval> | null = null;

    const cleanup = () => {
      if (settled) {
        return;
      }
      settled = true;
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      if (deadlineTimer !== null) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      if (fallbackTimer !== null) {
        clearInterval(fallbackTimer);
        fallbackTimer = null;
      }
    };

    const finish = (value: T) => {
      if (settled) {
        return;
      }
      cleanup();
      resolve(value);
    };

    const check = () => {
      if (settled) {
        return;
      }
      const result = options.evaluate();
      if (result) {
        finish(result);
      }
    };

    if (typeof MutationObserver === "function") {
      try {
        const target =
          document.body ??
          document.documentElement ??
          (document as unknown as Node);
        if (target) {
          observer = new MutationObserver(() => {
            check();
          });
          observer.observe(target, {
            childList: true,
            subtree: true,
            characterData: true,
            attributes: true,
            attributeFilter: MUTATION_ATTRIBUTE_FILTER,
          });
        }
      } catch {
        // Fallback interval handles non-DOM or mock environments.
        if (observer) {
          observer.disconnect();
          observer = null;
        }
      }
    }

    fallbackTimer = setInterval(
      check,
      options.fallbackIntervalMs ?? FALLBACK_POLL_INTERVAL_MS,
    );

    deadlineTimer = setTimeout(() => {
      if (settled) {
        return;
      }
      const finalValue = options.evaluate();
      if (finalValue) {
        finish(finalValue);
        return;
      }
      finish(
        options.onTimeout ? options.onTimeout() : (undefined as unknown as T),
      );
    }, options.timeoutMs);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getEditableValue(el: HTMLElement): string {
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    return el.value;
  }
  return el.innerText || el.textContent || "";
}

function findVisibleEditorTarget(): HTMLElement | null {
  const editorHost = queryProbe("inputEditor", document, {
    visibleOnly: true,
  }).element;
  if (!editorHost) {
    return null;
  }
  return resolveEditableElement(editorHost);
}

export function readCurrentEditorText(): string {
  const target = findVisibleEditorTarget();
  if (!target) {
    return "";
  }
  return getEditableValue(target);
}

function clearEditable(el: HTMLElement): void {
  el.focus();
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    el.value = "";
    el.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        cancelable: true,
        inputType: "deleteContentBackward",
      }),
    );
    return;
  }

  if (isDocumentUnfocusedOrHidden()) {
    while (el.firstChild) {
      el.removeChild(el.firstChild);
    }
    el.textContent = "";
    el.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        cancelable: true,
        inputType: "deleteContentBackward",
      }),
    );
    return;
  }

  const selection = window.getSelection();
  if (selection) {
    const range = document.createRange();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);
  }
  try {
    document.execCommand("selectAll", false);
    document.execCommand("delete", false);
  } catch {
    // Ignore execCommand errors and fall back to clearing textContent.
  }
  if ((el.textContent ?? "").length > 0) {
    el.textContent = "";
    el.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        cancelable: true,
        inputType: "deleteContentBackward",
      }),
    );
  }
}

function populateMultilineParagraphs(el: HTMLElement, normalized: string): void {
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
  const lines = normalized.split("\n");
  for (const line of lines) {
    const p = document.createElement("p");
    if (line.length > 0) {
      p.textContent = line;
    } else {
      p.appendChild(document.createElement("br"));
    }
    el.appendChild(p);
  }
}

async function insertPromptText(el: HTMLElement, prompt: string): Promise<void> {
  const normalized = prompt.replace(/\r\n?/g, "\n");
  const isMultiline = normalized.includes("\n");
  const unfocused = isDocumentUnfocusedOrHidden();
  el.focus();

  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    el.value = normalized;
    el.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        cancelable: true,
        inputType: isMultiline ? "insertFromPaste" : "insertText",
        data: isMultiline ? null : normalized,
      }),
    );
    return;
  }

  // IMPORTANT: Never pass multiline text to document.execCommand("insertText")
  // on Gemini's Quill editor — Blink splits on "\n" and fires insertParagraph,
  // which triggers Gemini's Enter-to-send handler right after line 1 and drops
  // the rest of the prompt. In unfocused/hidden tabs, skip execCommand entirely
  // because Chromium ignores or drops execCommand edits without window focus.
  if (!isMultiline && !unfocused) {
    let execInserted = false;
    try {
      execInserted = document.execCommand("insertText", false, normalized);
    } catch {
      execInserted = false;
    }

    if (execInserted && getEditableValue(el).trim().length > 0) {
      return;
    }
  }

  // Primary path for multiline or unfocused/hidden prompts (and fallback for focused single-line):
  // synthetic ClipboardEvent("paste") handled atomically by Quill's Clipboard module.
  try {
    const dt = new DataTransfer();
    dt.setData("text/plain", normalized);
    const pasteEvent = new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });
    el.dispatchEvent(pasteEvent);
    if (unfocused) {
      await Promise.resolve();
    } else if (isMultiline) {
      await sleep(30);
    }
  } catch {
    // Some environments/test harnesses disallow constructing DataTransfer/ClipboardEvent.
  }

  const dispatchInputEvent = () => {
    el.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        cancelable: true,
        inputType: isMultiline ? "insertFromPaste" : "insertText",
        data: isMultiline ? null : normalized,
      }),
    );
  };

  if (getEditableValue(el).trim().length === 0) {
    if (unfocused || isMultiline) {
      populateMultilineParagraphs(el, normalized);
    } else {
      el.textContent = normalized;
    }
    dispatchInputEvent();
  } else if (unfocused) {
    dispatchInputEvent();
  }
}

function isSendButtonEnabled(el: Element | null): el is HTMLElement {
  if (!el || !(el instanceof HTMLElement) || !isVisibleElement(el)) {
    return false;
  }
  if (el instanceof HTMLButtonElement && el.disabled) {
    return false;
  }
  if (el.getAttribute("aria-disabled") === "true") {
    return false;
  }
  return true;
}

async function waitForInputEditor(timeoutMs: number): Promise<Element | null> {
  return observeDomUntil<Element | null>({
    timeoutMs,
    evaluate: () => queryProbe("inputEditor", document, { visibleOnly: true }).element,
    onTimeout: () => queryProbe("inputEditor").element,
  });
}

export function clearCurrentEditor(): boolean {
  const target = findVisibleEditorTarget();
  if (!target) {
    return false;
  }
  clearEditable(target);
  return true;
}

export async function restoreCurrentEditorText(text: string): Promise<boolean> {
  if (text.trim().length === 0) {
    return false;
  }
  const fallbackHost = queryProbe("inputEditor").element;
  const target =
    findVisibleEditorTarget() ??
    (fallbackHost ? resolveEditableElement(fallbackHost) : null);
  if (!target) {
    return false;
  }
  if (
    getEditableValue(target).trim().length > 0 ||
    (target.textContent ?? "").length > 0
  ) {
    clearEditable(target);
  }
  await insertPromptText(target, text);
  return true;
}

async function restoreDraftAfterSendClear(
  savedDraft: string,
  fallbackTarget: HTMLElement,
  waitForChipsClear = false,
): Promise<void> {
  if (savedDraft.trim().length === 0) {
    return;
  }
  await observeDomUntil<boolean>({
    timeoutMs: DRAFT_CLEAR_WAIT_MS,
    evaluate: () => {
      const liveTarget = findVisibleEditorTarget() ?? fallbackTarget;
      const textCleared = getEditableValue(liveTarget).trim().length === 0;
      if (!textCleared) {
        return false;
      }
      if (waitForChipsClear) {
        return queryAllProbe("attachmentChip", document).count === 0;
      }
      return true;
    },
    onTimeout: () => false,
  });
  await restoreCurrentEditorText(savedDraft);
}

async function triggerPromptSubmit(
  target: HTMLElement,
  prompt: string,
  hasAttachments = false,
): Promise<{ ok: boolean; error?: string }> {
  const hasPromptText = prompt.trim().length > 0;
  const isMultiline = /[\r\n]/.test(prompt);
  const waitTimeoutMs = isDocumentUnfocusedOrHidden()
    ? UNFOCUSED_SEND_BUTTON_WAIT_MS
    : SEND_BUTTON_WAIT_MS;

  const findEnabledSendButton = (): HTMLElement | null => {
    const sendProbe = queryProbe("sendButton", document, { visibleOnly: true });
    return isSendButtonEnabled(sendProbe.element) ? sendProbe.element : null;
  };

  // If a transient stopButton is still visible right as a turn finishes,
  // wait briefly for it to clear or for the send button to become enabled.
  const initialSendBtn = findEnabledSendButton();
  if (initialSendBtn) {
    initialSendBtn.click();
    return { ok: true };
  }

  const initialStopVisible = Boolean(
    queryProbe("stopButton", document, { visibleOnly: true }).element,
  );
  if (initialStopVisible) {
    const postStopState = await observeDomUntil<{ btn: HTMLElement | null }>({
      timeoutMs: Math.min(TRANSIENT_STOP_WAIT_MS, waitTimeoutMs),
      evaluate: () => {
        const enabledBtn = findEnabledSendButton();
        if (enabledBtn) {
          return { btn: enabledBtn };
        }
        const stopStillVisible = Boolean(
          queryProbe("stopButton", document, { visibleOnly: true }).element,
        );
        return stopStillVisible ? null : { btn: null };
      },
      onTimeout: () => ({ btn: findEnabledSendButton() }),
    });
    if (postStopState.btn) {
      postStopState.btn.click();
      return { ok: true };
    }
  }

  let nudgeTimer: ReturnType<typeof setTimeout> | null = hasPromptText
    ? setTimeout(() => {
        nudgeTimer = null;
        target.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            cancelable: true,
            inputType: isMultiline ? "insertFromPaste" : "insertText",
            data: isMultiline ? null : prompt,
          }),
        );
      }, SEND_NUDGE_DELAY_MS)
    : null;

  let enabledSendBtn: HTMLElement | null = null;
  try {
    enabledSendBtn = await observeDomUntil<HTMLElement | null>({
      timeoutMs: waitTimeoutMs,
      evaluate: () => findEnabledSendButton(),
      onTimeout: () => null,
    });
  } finally {
    if (nudgeTimer !== null) {
      clearTimeout(nudgeTimer);
      nudgeTimer = null;
    }
  }

  if (enabledSendBtn) {
    enabledSendBtn.click();
    return { ok: true };
  }

  // Fallback: Enter keydown on the editor if send button remained disabled/hidden.
  const stopLingeringBeforeEnter = Boolean(
    queryProbe("stopButton", document, { visibleOnly: true }).element,
  );
  const chipsBeforeEnter = queryAllProbe("attachmentChip", document).count;

  target.focus();
  const enterInit: KeyboardEventInit = {
    key: "Enter",
    code: "Enter",
    keyCode: 13,
    which: 13,
    bubbles: true,
    cancelable: true,
  };
  target.dispatchEvent(new KeyboardEvent("keydown", enterInit));
  target.dispatchEvent(new KeyboardEvent("keypress", enterInit));
  target.dispatchEvent(new KeyboardEvent("keyup", enterInit));

  await sleep(200);
  const stopProbe = queryProbe("stopButton", document, { visibleOnly: true });
  const streamingProbe = queryProbe("streamingIndicator", document, {
    visibleOnly: true,
  });
  const remaining = getEditableValue(target).trim();
  const chipsAfterEnter = queryAllProbe("attachmentChip", document).count;
  const stopTriggeredByEnter =
    Boolean(stopProbe.element) && !stopLingeringBeforeEnter;
  const textSubmitted = hasPromptText && remaining.length === 0;
  const attachmentChipsCleared =
    !hasPromptText &&
    hasAttachments &&
    chipsBeforeEnter > 0 &&
    chipsAfterEnter === 0;

  if (
    stopTriggeredByEnter ||
    streamingProbe.element ||
    textSubmitted ||
    attachmentChipsCleared
  ) {
    return { ok: true };
  }

  return {
    ok: false,
    error: "Send button remained disabled and Enter fallback did not submit",
  };
}

export async function injectAndSendPrompt(
  prompt: string,
  options?: InjectPromptOptions,
): Promise<InjectPromptResult> {
  const hasPromptText = prompt.trim().length > 0;
  const hasAttachments = Boolean(
    options?.attachments && options.attachments.length > 0,
  );
  if (!hasPromptText && !hasAttachments) {
    return {
      ok: false,
      error: "Prompt and attachments are both empty",
    };
  }

  await dismissNoticeDialogsIfNeeded();

  let activeModel = readActiveModel();
  let modelSwitched = false;
  if (options?.model) {
    const switchRes = await switchActiveModel(options.model);
    if (!switchRes.ok) {
      return {
        ok: false,
        error: switchRes.error ?? "Failed to switch model",
        ...(switchRes.activeModel !== undefined
          ? { activeModel: switchRes.activeModel }
          : {}),
        modelSwitched: false,
      };
    }
    activeModel = switchRes.activeModel ?? activeModel;
    modelSwitched = switchRes.switched;
  }

  const editorHost = await waitForInputEditor(EDITOR_WAIT_MS);
  if (!editorHost) {
    return {
      ok: false,
      error: "Could not locate Gemini input editor",
      ...(activeModel !== undefined ? { activeModel } : {}),
      ...(options?.model !== undefined ? { modelSwitched } : {}),
    };
  }

  let attachedCount: number | undefined;
  if (options?.attachments && options.attachments.length > 0) {
    const attRes = await injectAttachments(
      options.attachments,
      options.chipWaitMs !== undefined
        ? { chipWaitMs: options.chipWaitMs }
        : undefined,
    );
    if (!attRes.ok) {
      return {
        ok: false,
        error: attRes.error ?? "Failed to inject attachments",
        ...(activeModel !== undefined ? { activeModel } : {}),
        ...(options?.model !== undefined ? { modelSwitched } : {}),
      };
    }
    attachedCount = attRes.attachedCount;
  }

  const target = resolveEditableElement(editorHost);
  const savedDraft = options?.preserveDraft ? getEditableValue(target) : "";
  const shouldPreserveDraft = Boolean(
    options?.preserveDraft && savedDraft.trim().length > 0,
  );
  const waitForChipsClear =
    shouldPreserveDraft &&
    !hasPromptText &&
    queryAllProbe("attachmentChip", document).count > 0;

  clearEditable(target);
  if (hasPromptText) {
    await insertPromptText(target, prompt);
  }

  const submitResult = await triggerPromptSubmit(target, prompt, hasAttachments);
  if (submitResult.ok && shouldPreserveDraft) {
    await restoreDraftAfterSendClear(savedDraft, target, waitForChipsClear);
  } else if (!submitResult.ok && shouldPreserveDraft) {
    await restoreCurrentEditorText(savedDraft);
  }
  return {
    ...submitResult,
    ...(activeModel !== undefined ? { activeModel } : {}),
    ...(options?.model !== undefined ? { modelSwitched } : {}),
    ...(attachedCount !== undefined ? { attachedCount } : {}),
  };
}
