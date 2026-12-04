import { dismissNoticeDialogsIfNeeded } from "../content/noticeDialog.js";
import {
  isVisibleElement,
  queryProbe,
  resolveEditableElement,
} from "./selectors.js";

const EDITOR_WAIT_MS = 2000;
const SEND_BUTTON_WAIT_MS = 2500;
const POLL_INTERVAL_MS = 50;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getEditableValue(el: HTMLElement): string {
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    return el.value;
  }
  return el.innerText || el.textContent || "";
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

function insertPromptText(el: HTMLElement, prompt: string): void {
  el.focus();

  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    el.value = prompt;
    el.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        cancelable: true,
        inputType: "insertText",
        data: prompt,
      }),
    );
    return;
  }

  let execInserted = false;
  try {
    execInserted = document.execCommand("insertText", false, prompt);
  } catch {
    execInserted = false;
  }

  if (execInserted && getEditableValue(el).trim().length > 0) {
    return;
  }

  // Fallback: synthetic ClipboardEvent paste + InputEvent
  try {
    const dt = new DataTransfer();
    dt.setData("text/plain", prompt);
    const pasteEvent = new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });
    el.dispatchEvent(pasteEvent);
  } catch {
    // Some contexts disallow constructing ClipboardEvent with clipboardData.
  }

  if (getEditableValue(el).trim().length === 0) {
    el.textContent = prompt;
  }

  el.dispatchEvent(
    new InputEvent("input", {
      bubbles: true,
      cancelable: true,
      inputType: "insertText",
      data: prompt,
    }),
  );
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
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const probe = queryProbe("inputEditor", document, { visibleOnly: true });
    if (probe.element) {
      return probe.element;
    }
    await sleep(POLL_INTERVAL_MS);
  }
  return queryProbe("inputEditor").element;
}

export async function injectAndSendPrompt(
  prompt: string,
): Promise<{ ok: boolean; error?: string }> {
  await dismissNoticeDialogsIfNeeded();

  const editorHost = await waitForInputEditor(EDITOR_WAIT_MS);
  if (!editorHost) {
    return {
      ok: false,
      error: "Could not locate Gemini input editor",
    };
  }

  const target = resolveEditableElement(editorHost);
  clearEditable(target);
  insertPromptText(target, prompt);

  const deadline = Date.now() + SEND_BUTTON_WAIT_MS;
  let nudged = false;
  const nudgeAt = Date.now() + 300;

  while (Date.now() <= deadline) {
    const sendProbe = queryProbe("sendButton", document, { visibleOnly: true });
    if (isSendButtonEnabled(sendProbe.element)) {
      sendProbe.element.click();
      return { ok: true };
    }

    if (!nudged && Date.now() >= nudgeAt) {
      nudged = true;
      target.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          cancelable: true,
          inputType: "insertText",
          data: prompt,
        }),
      );
    }

    await sleep(POLL_INTERVAL_MS);
  }

  // Fallback: Enter keydown on the editor if send button remained disabled/hidden.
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

  if (
    stopProbe.element ||
    streamingProbe.element ||
    remaining.length === 0
  ) {
    return { ok: true };
  }

  return {
    ok: false,
    error: "Send button remained disabled and Enter fallback did not submit",
  };
}
