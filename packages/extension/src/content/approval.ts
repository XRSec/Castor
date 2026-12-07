import {
  APPROVAL_CLICK_FALLBACK_MS,
  type AutoApprovedToolLog,
  type PendingApprovalInfo,
} from "@castor/shared";
import { findApprovalAllowButton, queryProbe } from "../dom/selectors.js";
import type {
  ContentToBgMessage,
  EvaluateApprovalContentResponse,
  TrustedClickResponse,
} from "../shared/messages.js";

export async function safeSendRuntimeMessage<T = unknown>(
  message: ContentToBgMessage,
  onInvalidated?: () => void,
): Promise<T | null> {
  if (typeof chrome === "undefined" || !chrome.runtime?.id) {
    onInvalidated?.();
    return null;
  }

  try {
    return (await chrome.runtime.sendMessage(message)) as T;
  } catch (err) {
    if (String(err).includes("Extension context invalidated")) {
      onInvalidated?.();
    }
    return null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const PAYLOAD_LABEL_REGEX =
  /(?:^|[\s•·\-*])(?:code|代码|arguments|args|params|parameters|参数|payload)\s*[:：]/i;

const RESERVED_COLON_PREFIX_REGEX =
  /^(?:server|extension|integration|mcp|tool|action|function|code|arguments|args|params|parameters|payload|http|https)$/i;

export function extractApprovalInfoFromText(
  originalText: string,
): PendingApprovalInfo {
  const rawText = originalText.replace(/\s+/g, " ").trim();
  const payloadSplitMatch = rawText.match(PAYLOAD_LABEL_REGEX);
  const headerText =
    payloadSplitMatch && payloadSplitMatch.index !== undefined
      ? rawText.slice(0, payloadSplitMatch.index).trim()
      : rawText;

  let serverName = "unknown";
  let toolName = "unknown";

  // Pattern 1: "Allow <tool> from <server>" / "Let Gemini use \"<tool>\" from <server>"
  const phraseMatch = headerText.match(
    /(?:allow|approve|run|use)\s+["'`]?([a-zA-Z0-9_.-]+)["'`]?\s+(?:from|on|in|via)\s+["'`]?([a-zA-Z0-9_.-]+)["'`]?/i,
  );
  if (phraseMatch?.[1] && phraseMatch?.[2]) {
    toolName = phraseMatch[1];
    serverName = phraseMatch[2];
  }

  // Pattern 2: Chinese phrasing fallback, e.g. "使用 Aura 中的 \"read\""
  if (toolName === "unknown" || serverName === "unknown") {
    const zhPhraseMatch = headerText.match(
      /(?:使用|调用)\s*(?:来自\s*)?["'`「『“”]?([a-zA-Z0-9_.-]+)["'`」』“”]?\s*(?:中的|的)\s*["'`「『“”]?([a-zA-Z0-9_.-]+)["'`」』“”]?/i,
    );
    if (zhPhraseMatch?.[1] && zhPhraseMatch?.[2]) {
      if (serverName === "unknown") {
        serverName = zhPhraseMatch[1];
      }
      if (toolName === "unknown") {
        toolName = zhPhraseMatch[2];
      }
    }
  }

  // Pattern 3: "Server: foo" / "Tool: bar" / "服务器：github" / "工具: codemode"
  if (toolName === "unknown" || serverName === "unknown") {
    const serverMatch = headerText.match(
      /(?:\b(?:server|extension|integration|mcp)\b|(?:服务器|服务|扩展|插件|集成|应用|来源))\s*[:：\-]\s*(?:[•·]\s*)?["'`「『“”]?([^\s,;，；。！？()（）[\]【】"'`「」『』“”•·]+)["'`」』“”]?/i,
    );
    const toolMatch = headerText.match(
      /(?:\b(?:tool|action|function)\b|(?:工具|操作|函数|方法))\s*[:：\-]\s*(?:[•·]\s*)?["'`「『“”]?([^\s,;，；。！？()（）[\]【】"'`「」『』“”•·]+)["'`」』“”]?/i,
    );
    if (serverName === "unknown" && serverMatch?.[1]) {
      serverName = serverMatch[1];
    }
    if (toolName === "unknown" && toolMatch?.[1]) {
      toolName = toolMatch[1];
    }
  }

  // Pattern 4: Fallback to first single-word token line (e.g. "Aura") when tool is known
  if (serverName === "unknown" && toolName !== "unknown") {
    const lines = originalText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const firstTokenLine = lines.find(
      (line) =>
        /^[a-zA-Z0-9_.-]{2,40}$/.test(line) &&
        line.toLowerCase() !== toolName.toLowerCase() &&
        !/^(allow|approve|deny|reject|cancel|run|confirm|yes|no)$/i.test(
          line,
        ),
    );
    if (firstTokenLine) {
      serverName = firstTokenLine;
    }
  }

  // Pattern 5: explicit "server:tool" token fallback on header portion before payload labels
  if (toolName === "unknown" || serverName === "unknown") {
    const colonMatch = headerText.match(
      /\b([a-zA-Z0-9_-]{2,40}):([a-zA-Z0-9_.-]{2,64})\b/,
    );
    if (
      colonMatch &&
      colonMatch[1] &&
      colonMatch[2] &&
      !RESERVED_COLON_PREFIX_REGEX.test(colonMatch[1])
    ) {
      if (serverName === "unknown") {
        serverName = colonMatch[1];
      }
      if (toolName === "unknown") {
        toolName = colonMatch[2];
      }
    }
  }

  return {
    serverName,
    toolName,
    rawText,
    detectedAt: Date.now(),
  };
}

export function extractApprovalInfo(card: Element): PendingApprovalInfo {
  const originalText =
    card instanceof HTMLElement ? card.innerText : (card.textContent ?? "");
  return extractApprovalInfoFromText(originalText);
}

export function getApprovalSignature(info: PendingApprovalInfo): string {
  return `${info.serverName}::${info.toolName}::${info.rawText.slice(0, 160)}`;
}

export function dispatchPointerClickSequence(target: HTMLElement): void {
  target.scrollIntoView({
    block: "center",
    inline: "center",
    behavior: "instant",
  });

  const rect = target.getBoundingClientRect();
  const clientX = rect.left + rect.width / 2;
  const clientY = rect.top + rect.height / 2;

  const pointerInit: PointerEventInit = {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX,
    clientY,
    pointerId: 1,
    pointerType: "mouse",
    isPrimary: true,
    button: 0,
    buttons: 1,
  };

  const mouseInit: MouseEventInit = {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX,
    clientY,
    button: 0,
    buttons: 1,
  };

  target.dispatchEvent(new PointerEvent("pointerdown", pointerInit));
  target.dispatchEvent(new MouseEvent("mousedown", mouseInit));
  target.dispatchEvent(
    new PointerEvent("pointerup", { ...pointerInit, buttons: 0 }),
  );
  target.dispatchEvent(
    new MouseEvent("mouseup", { ...mouseInit, buttons: 0 }),
  );
  target.dispatchEvent(
    new MouseEvent("click", { ...mouseInit, buttons: 0 }),
  );
  target.click();
}

export interface ApprovalExecutionResult {
  outcome: "needs_human" | "allowed" | "card_gone";
  log?: AutoApprovedToolLog;
}

export async function evaluateAndHandleApproval(
  chatId: string,
  card: Element,
  info: PendingApprovalInfo,
): Promise<ApprovalExecutionResult> {
  const evalResult =
    await safeSendRuntimeMessage<EvaluateApprovalContentResponse>({
      type: "castor:evaluateApproval",
      chatId,
      serverName: info.serverName,
      toolName: info.toolName,
      rawText: info.rawText,
    });
  if (!evalResult) {
    console.log(
      `[Castor] Approval paused: daemon_unavailable, server=${info.serverName}, tool=${info.toolName}`,
    );
    return { outcome: "needs_human" };
  }

  // If the card disappeared while awaiting policy response, do not click anything stale.
  const currentCard = queryProbe("approvalCard", document, {
    visibleOnly: true,
  }).element;
  if (!currentCard && !card.isConnected) {
    return { outcome: "card_gone" };
  }

  if (evalResult.decision !== "allow") {
    console.log(
      `[Castor] Approval paused: decision=${evalResult.decision}, server=${info.serverName}, tool=${info.toolName}, reason=${evalResult.reason}`,
    );
    return { outcome: "needs_human" };
  }

  const activeCard = currentCard ?? card;
  const allowBtn = findApprovalAllowButton(activeCard);
  if (!allowBtn) {
    return { outcome: "needs_human" };
  }

  const expectedSig = getApprovalSignature(info);
  const findSamePendingCard = (): Element | null => {
    if (activeCard.isConnected && findApprovalAllowButton(activeCard) !== null) {
      return activeCard;
    }
    const visibleCard = queryProbe("approvalCard", document, {
      visibleOnly: true,
    }).element;
    if (
      visibleCard &&
      getApprovalSignature(extractApprovalInfo(visibleCard)) === expectedSig
    ) {
      return visibleCard;
    }
    return null;
  };

  dispatchPointerClickSequence(allowBtn);
  await sleep(APPROVAL_CLICK_FALLBACK_MS);

  let fallbackUsed = false;
  const stillPresentCard = findSamePendingCard();

  if (stillPresentCard) {
    fallbackUsed = true;
    const retryBtn = findApprovalAllowButton(stillPresentCard) ?? allowBtn;
    retryBtn.scrollIntoView({
      block: "center",
      inline: "center",
      behavior: "instant",
    });
    const rect = retryBtn.getBoundingClientRect();
    const x = Math.round(rect.left + rect.width / 2);
    const y = Math.round(rect.top + rect.height / 2);

    const resp = await safeSendRuntimeMessage<TrustedClickResponse>({
      type: "castor:trustedClick",
      x,
      y,
    });
    if (resp?.ok) {
      await sleep(250);
    }
  }

  const log: AutoApprovedToolLog = {
    serverName: info.serverName,
    toolName: info.toolName,
    rawText: info.rawText,
    decision: "allow",
    ...(evalResult.matchedRule !== undefined
      ? { matchedRule: evalResult.matchedRule }
      : {}),
    timestamp: Date.now(),
    fallbackUsed,
  };

  await safeSendRuntimeMessage({
    type: "castor:reportAutoApproval",
    chatId,
    log,
  });

  const remainingCard = findSamePendingCard();
  if (remainingCard) {
    return { outcome: "needs_human", log };
  }

  return { outcome: "allowed", log };
}
