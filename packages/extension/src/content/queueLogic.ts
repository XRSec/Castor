/**
 * Purpose: Pure, DOM-free helper functions for busy-time prompt queue interception, preview formatting, status hints, and chat key matching.
 * Context: Used by the isolated content script and Shadow DOM queue UI to keep keyboard and queue matching logic unit-testable.
 * Exports/Usage: Exports `shouldInterceptEnterToEnqueue`, `formatQueuePreview`, `getQueueStatusHint`, `doesQueueUpdateMatchPage`, and `computeQueueListScrollDecision`.
 * Prerequisites: Consumes `ChatQueueSnapshot` from `../shared/messages.js`; no DOM or browser globals required.
 */
import type { ChatQueueSnapshot } from "../shared/messages.js";

export interface EnterEnqueueInput {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  isComposing: boolean;
  keyCode: number;
  isBusy: boolean;
  isInInputEditor: boolean;
  editorText: string;
}

export function shouldInterceptEnterToEnqueue(input: EnterEnqueueInput): boolean {
  if (input.key !== "Enter") {
    return false;
  }
  if (input.shiftKey || input.ctrlKey || input.metaKey || input.altKey) {
    return false;
  }
  if (input.isComposing || input.keyCode === 229) {
    return false;
  }
  if (!input.isBusy || !input.isInInputEditor) {
    return false;
  }
  return input.editorText.trim().length > 0;
}

export function formatQueuePreview(text: string, maxLength = 72): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (!collapsed || maxLength <= 0) {
    return "";
  }
  if (collapsed.length <= maxLength) {
    return collapsed;
  }
  if (maxLength === 1) {
    return "…";
  }
  return `${collapsed.slice(0, maxLength - 1)}…`;
}

export function getQueueStatusHint(
  queue: ChatQueueSnapshot,
  isBusy: boolean,
): string {
  const hasDispatching = queue.items.some(
    (item) => item.status === "dispatching",
  );
  if (hasDispatching) {
    return "正在发送下一条排队消息…";
  }
  if (queue.paused) {
    const reason = queue.pauseReason?.trim();
    if (reason) {
      return reason.startsWith("已暂停") ? reason : `已暂停：${reason}`;
    }
    return "已暂停自动发送";
  }
  if (queue.items.length === 0) {
    return isBusy ? "回答中，按 Enter 可加入排队队列" : "队列为空";
  }
  if (isBusy) {
    return "回答完成后自动发送（遇“继续”将优先执行）";
  }
  return "页面空闲，准备自动发送（可点“立即发送”）";
}

export function doesQueueUpdateMatchPage(
  queueChatKey: string,
  currentUrlChatId: string | undefined,
): boolean {
  if (!queueChatKey) {
    return false;
  }
  const normalizedChatId =
    currentUrlChatId && currentUrlChatId !== "pending"
      ? currentUrlChatId
      : undefined;
  if (normalizedChatId) {
    return queueChatKey === normalizedChatId;
  }
  return queueChatKey.startsWith("tab:");
}

export interface QueueListScrollInput {
  prevItemIds: ReadonlySet<string>;
  nextItemIds: readonly string[];
  prevScrollTop: number;
  prevScrollHeight: number;
  prevClientHeight: number;
  hadPrevList: boolean;
  nearBottomThresholdPx?: number;
}

export type QueueListScrollDecision =
  | { action: "scroll_to_bottom" }
  | { action: "preserve"; scrollTop: number }
  | { action: "none" };

export function computeQueueListScrollDecision(
  input: QueueListScrollInput,
): QueueListScrollDecision {
  const hasAddedItem = input.nextItemIds.some(
    (id) => !input.prevItemIds.has(id),
  );
  if (hasAddedItem) {
    return { action: "scroll_to_bottom" };
  }
  const threshold = input.nearBottomThresholdPx ?? 24;
  const distanceFromBottom =
    input.prevScrollHeight - input.prevScrollTop - input.prevClientHeight;
  const wasNearBottom = input.hadPrevList && distanceFromBottom <= threshold;
  if (wasNearBottom) {
    return { action: "scroll_to_bottom" };
  }
  if (input.hadPrevList) {
    return { action: "preserve", scrollTop: Math.max(0, input.prevScrollTop) };
  }
  return { action: "none" };
}
