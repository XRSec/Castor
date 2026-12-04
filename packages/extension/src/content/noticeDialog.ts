import { APPROVAL_CLICK_FALLBACK_MS } from "@castor/shared";
import { isVisibleElement } from "../dom/selectors.js";
import type { TrustedClickResponse } from "../shared/messages.js";
import {
  dispatchPointerClickSequence,
  safeSendRuntimeMessage,
} from "./approval.js";

const DIALOG_CONTAINER_SELECTORS = [
  "mat-dialog-container",
  '[role="dialog"]',
  '[role="alertdialog"]',
  "dialog[open]",
  ".cdk-overlay-pane",
] as const;

const INNER_DIALOG_SELECTOR =
  'mat-dialog-container, [role="dialog"], [role="alertdialog"], dialog[open]';

const EXCLUDED_ANCESTOR_SELECTOR =
  "model-response, user-query, conversations-list, #castor-devmode-toggle, #castor-nav-lock-toast";

const BUTTON_SELECTOR = 'button, [role="button"]';
const POLL_STEP_MS = 50;
const TRUSTED_CLICK_SETTLE_MS = 300;
const DISMISS_COOLDOWN_MS = 3000;

const DISMISS_BUTTON_RE = /^(?:got\s*it|知道了|我知道了)$/i;
const CLOSE_BUTTON_RE = /^(?:close|dismiss|关闭)$/i;
const CONFLICTING_BUTTON_RE =
  /(?:\b(?:allow|approve|run|confirm|yes|agree|accept|deny|reject|decline|cancel|delete|remove|retry)\b|允许|批准|同意|确认|拒绝|取消|删除|移除|重试)/i;

const BREAK_REMINDER_TEXT_RE =
  /(?:try\s+a\s+short\s+break|take\s+(?:a\s+)?breaks?|chatting\s+with\s+gemini\s+for\s+a\s+while|ai\s+assistant\s+that\s+isn['’]t\s+human|休息一下|休息片刻|稍作休息|短暂休息|适当休息|小憩|聊了一会儿|聊了一段时间|对话了一段时间|与非人类.*助手)/i;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeText(raw: string | null | undefined): string {
  return (raw ?? "").replace(/\s+/g, " ").trim();
}

function isButtonDisabled(btn: HTMLElement): boolean {
  return (
    (btn instanceof HTMLButtonElement && btn.disabled) ||
    btn.getAttribute("aria-disabled") === "true"
  );
}

export function isNoticeDismissButtonLabel(label: string): boolean {
  return DISMISS_BUTTON_RE.test(normalizeText(label));
}

export function isNoticeCloseButtonLabel(label: string): boolean {
  return CLOSE_BUTTON_RE.test(normalizeText(label));
}

export function isConflictingDialogButtonLabel(label: string): boolean {
  return CONFLICTING_BUTTON_RE.test(normalizeText(label));
}

export function isBreakReminderNoticeText(rawText: string): boolean {
  return BREAK_REMINDER_TEXT_RE.test(normalizeText(rawText));
}

export function shouldAutoDismissNoticeDialog(params: {
  dialogText: string;
  buttonLabels: readonly string[];
}): number {
  if (!isBreakReminderNoticeText(params.dialogText)) {
    return -1;
  }

  let dismissIndex = -1;
  let auxiliaryCount = 0;

  for (let i = 0; i < params.buttonLabels.length; i += 1) {
    const label = normalizeText(params.buttonLabels[i]);
    if (isConflictingDialogButtonLabel(label)) {
      return -1;
    }
    if (isNoticeDismissButtonLabel(label)) {
      if (dismissIndex === -1) {
        dismissIndex = i;
      }
      continue;
    }
    if (label.length === 0 || isNoticeCloseButtonLabel(label)) {
      auxiliaryCount += 1;
      if (auxiliaryCount > 1) {
        return -1;
      }
      continue;
    }
    return -1;
  }

  return dismissIndex;
}

export interface NoticeDismissCandidate {
  dialog: Element;
  button: HTMLElement;
  signature: string;
}

export function findNoticeDismissCandidate(
  root: ParentNode = document,
): NoticeDismissCandidate | null {
  if (typeof document === "undefined") {
    return null;
  }

  const seen = new Set<Element>();
  const candidates: Element[] = [];

  for (const selector of DIALOG_CONTAINER_SELECTORS) {
    let matches: Element[] = [];
    try {
      matches = Array.from(root.querySelectorAll(selector));
    } catch {
      continue;
    }
    for (const el of matches) {
      if (seen.has(el) || !isVisibleElement(el)) {
        continue;
      }
      if (el.closest(EXCLUDED_ANCESTOR_SELECTOR)) {
        continue;
      }
      seen.add(el);
      candidates.push(el);
    }
  }

  for (const dialog of candidates) {
    const innerDialogs = Array.from(
      dialog.querySelectorAll(INNER_DIALOG_SELECTOR),
    );
    if (
      innerDialogs.some((inner) => inner !== dialog && isVisibleElement(inner))
    ) {
      continue;
    }

    const dialogText = normalizeText(
      dialog instanceof HTMLElement ? dialog.innerText : dialog.textContent,
    );
    if (!dialogText) {
      continue;
    }

    const buttons = Array.from(dialog.querySelectorAll(BUTTON_SELECTOR)).filter(
      (btn): btn is HTMLElement =>
        btn instanceof HTMLElement &&
        isVisibleElement(btn) &&
        !isButtonDisabled(btn),
    );
    if (buttons.length === 0) {
      continue;
    }

    const buttonLabels = buttons.map((btn) => {
      const text = normalizeText(btn.innerText || btn.textContent);
      const aria = normalizeText(btn.getAttribute("aria-label"));
      const tooltip = normalizeText(
        btn.getAttribute("mattooltip") ?? btn.getAttribute("title"),
      );
      if (isNoticeCloseButtonLabel(aria)) {
        return aria;
      }
      return text || aria || tooltip;
    });

    const matchIndex = shouldAutoDismissNoticeDialog({
      dialogText,
      buttonLabels,
    });
    if (matchIndex >= 0) {
      return {
        dialog,
        button: buttons[matchIndex]!,
        signature: dialogText.slice(0, 160),
      };
    }
  }

  return null;
}

let activeDismissPromise: Promise<boolean> | null = null;
const attemptedElements = new WeakSet<Element>();
const recentlyAttemptedSignatures = new Map<string, number>();

function pruneCooldowns(now: number): void {
  for (const [sig, ts] of recentlyAttemptedSignatures.entries()) {
    if (now - ts >= DISMISS_COOLDOWN_MS) {
      recentlyAttemptedSignatures.delete(sig);
    }
  }
}

async function waitUntilDialogGone(
  expectedDialog: Element,
  expectedSig: string,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const current = findNoticeDismissCandidate();
    if (!current) {
      return true;
    }
    if (
      current.dialog !== expectedDialog &&
      current.signature !== expectedSig
    ) {
      return true;
    }
    await sleep(POLL_STEP_MS);
  }
  return findNoticeDismissCandidate() === null;
}

export async function dismissNoticeDialogsIfNeeded(
  onDismissed?: () => void,
): Promise<boolean> {
  if (activeDismissPromise) {
    return activeDismissPromise;
  }

  const candidate = findNoticeDismissCandidate();
  if (!candidate) {
    return false;
  }

  const now = Date.now();
  pruneCooldowns(now);
  const lastAttempt = recentlyAttemptedSignatures.get(candidate.signature);
  if (
    lastAttempt !== undefined &&
    now - lastAttempt < DISMISS_COOLDOWN_MS &&
    attemptedElements.has(candidate.dialog)
  ) {
    return false;
  }

  attemptedElements.add(candidate.dialog);
  recentlyAttemptedSignatures.set(candidate.signature, now);

  activeDismissPromise = (async () => {
    try {
      dispatchPointerClickSequence(candidate.button);
      const goneAfterSynthetic = await waitUntilDialogGone(
        candidate.dialog,
        candidate.signature,
        APPROVAL_CLICK_FALLBACK_MS,
      );
      if (goneAfterSynthetic) {
        onDismissed?.();
        return true;
      }

      const retryCandidate = findNoticeDismissCandidate();
      if (!retryCandidate) {
        onDismissed?.();
        return true;
      }

      retryCandidate.button.scrollIntoView({
        block: "center",
        inline: "center",
        behavior: "instant",
      });
      const rect = retryCandidate.button.getBoundingClientRect();
      const x = Math.round(rect.left + rect.width / 2);
      const y = Math.round(rect.top + rect.height / 2);

      const resp = await safeSendRuntimeMessage<TrustedClickResponse>({
        type: "castor:trustedClick",
        x,
        y,
      });
      if (resp?.ok) {
        await waitUntilDialogGone(
          retryCandidate.dialog,
          retryCandidate.signature,
          TRUSTED_CLICK_SETTLE_MS,
        );
      }

      const dismissed = findNoticeDismissCandidate() === null;
      if (dismissed) {
        onDismissed?.();
      }
      return dismissed;
    } finally {
      activeDismissPromise = null;
    }
  })();

  return activeDismissPromise;
}
