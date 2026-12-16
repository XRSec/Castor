import {
  TurnState,
  type EncodedAttachment,
  type TurnState as TurnStateType,
} from "@castor/shared";
import type {
  ChatQueueSnapshot,
  SendPromptContentResponse,
} from "../shared/messages.js";
import { type MessageQueueStore, resolveQueueChatKey } from "./messageQueue.js";
import { isPendingChatId } from "./tabPool.js";

export const QUEUE_DRAIN_SETTLE_MS = 350;

const DRAIN_ELIGIBLE_PREVIOUS_STATES = new Set<TurnStateType>([
  TurnState.DISPATCHING,
  TurnState.STREAMING,
  TurnState.WAITING_APPROVAL,
  TurnState.EXECUTING_TOOL,
]);

export interface QueueCoordinatorDeps {
  queueStore: MessageQueueStore;
  getTabState: (tabId: number) => TurnStateType | undefined;
  setTabState: (tabId: number, state: TurnStateType) => void;
  getTabChatId: (tabId: number) => string | undefined;
  hasTabDrifted: (tabId: number, chatId?: string) => boolean;
  isMcpBusy: (tabId: number, chatId?: string) => boolean;
  sendDispatchPrompt: (
    tabId: number,
    message: {
      type: "castor:dispatchQueuedPrompt";
      prompt: string;
      attachments?: EncodedAttachment[];
      itemId: string;
      chatKey: string;
    },
  ) => Promise<SendPromptContentResponse>;
  broadcastQueueUpdated: (
    queue: ChatQueueSnapshot,
    preferredTabId?: number,
  ) => void;
  settleMs?: number;
  schedule?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  cancelSchedule?: (timer: ReturnType<typeof setTimeout>) => void;
}

export interface TurnStateChangedForQueue {
  tabId: number;
  chatId?: string;
  state: TurnStateType;
  previousState?: TurnStateType;
  error?: string;
}

export class QueueDrainCoordinator {
  private readonly deps: QueueCoordinatorDeps;
  private readonly drainTimers = new Map<
    number,
    ReturnType<typeof setTimeout>
  >();
  private readonly inFlightTabs = new Set<number>();
  private readonly settleMs: number;
  private readonly schedule: (
    fn: () => void,
    ms: number,
  ) => ReturnType<typeof setTimeout>;
  private readonly cancelSchedule: (
    timer: ReturnType<typeof setTimeout>,
  ) => void;

  constructor(deps: QueueCoordinatorDeps) {
    this.deps = deps;
    this.settleMs = deps.settleMs ?? QUEUE_DRAIN_SETTLE_MS;
    this.schedule = deps.schedule ?? ((fn, ms) => setTimeout(fn, ms));
    this.cancelSchedule =
      deps.cancelSchedule ?? ((timer) => clearTimeout(timer));
  }

  cancelDrain(tabId: number): void {
    const timer = this.drainTimers.get(tabId);
    if (timer !== undefined) {
      this.cancelSchedule(timer);
      this.drainTimers.delete(tabId);
    }
  }

  scheduleDrain(tabId: number, chatId?: string): void {
    this.cancelDrain(tabId);
    const timer = this.schedule(() => {
      this.drainTimers.delete(tabId);
      void this.dispatchNextNow(tabId, chatId);
    }, this.settleMs);
    this.drainTimers.set(tabId, timer);
  }

  async onTurnStateChanged(info: TurnStateChangedForQueue): Promise<void> {
    const { tabId, chatId, state, previousState, error } = info;
    if (state === TurnState.ERROR) {
      this.cancelDrain(tabId);
      const resolvedChatId = this.resolveRealChatId(tabId, chatId);
      if (resolvedChatId) {
        const rekeyed = await this.deps.queueStore.rekeyTabToChat(
          tabId,
          resolvedChatId,
        );
        if (rekeyed.migrated) {
          this.deps.broadcastQueueUpdated(rekeyed.queue, tabId);
        }
      }
      const chatKey = resolveQueueChatKey(tabId, resolvedChatId);
      const queue = await this.deps.queueStore.getQueue(chatKey);
      if (queue.items.length > 0 && !queue.paused) {
        const pausedQueue = await this.deps.queueStore.setPaused(
          chatKey,
          true,
          error || "上一轮回答出错，队列已自动暂停",
        );
        this.deps.broadcastQueueUpdated(pausedQueue, tabId);
      }
      return;
    }

    if (state === TurnState.NEEDS_HUMAN_APPROVAL) {
      this.cancelDrain(tabId);
      return;
    }

    if (state === TurnState.IDLE) {
      if (previousState && DRAIN_ELIGIBLE_PREVIOUS_STATES.has(previousState)) {
        this.scheduleDrain(tabId, chatId);
      }
      return;
    }

    this.cancelDrain(tabId);
  }

  private resolveRealChatId(
    tabId: number,
    hintChatId?: string,
  ): string | undefined {
    if (hintChatId && !isPendingChatId(hintChatId)) {
      return hintChatId.trim();
    }
    const tabChatId = this.deps.getTabChatId(tabId);
    if (tabChatId && !isPendingChatId(tabChatId)) {
      return tabChatId.trim();
    }
    return undefined;
  }

  async dispatchNextNow(tabId: number, chatId?: string): Promise<void> {
    this.cancelDrain(tabId);
    if (this.inFlightTabs.has(tabId)) {
      return;
    }
    this.inFlightTabs.add(tabId);

    try {
      const resolvedChatId = this.resolveRealChatId(tabId, chatId);
      if (this.deps.getTabState(tabId) !== TurnState.IDLE) {
        return;
      }
      if (this.deps.isMcpBusy(tabId, resolvedChatId)) {
        return;
      }
      if (this.deps.hasTabDrifted(tabId, resolvedChatId)) {
        return;
      }

      if (resolvedChatId) {
        const rekeyed = await this.deps.queueStore.rekeyTabToChat(
          tabId,
          resolvedChatId,
        );
        if (rekeyed.migrated) {
          this.deps.broadcastQueueUpdated(rekeyed.queue, tabId);
        }
      }

      const chatKey = resolveQueueChatKey(tabId, resolvedChatId);
      const claimed = await this.deps.queueStore.claimNextWithAttachments(
        chatKey,
        tabId,
      );
      if (!claimed) {
        const current = await this.deps.queueStore.getQueue(chatKey);
        if (current.paused && current.pauseReason) {
          this.deps.broadcastQueueUpdated(current, tabId);
        }
        return;
      }
      const { item: claimedItem, claimedAttachments } = claimed;

      // Reserve tab state immediately before async content script dispatch.
      this.deps.setTabState(tabId, TurnState.DISPATCHING);
      const claimedSnapshot = await this.deps.queueStore.getQueue(chatKey);
      this.deps.broadcastQueueUpdated(claimedSnapshot, tabId);

      let resp: SendPromptContentResponse | undefined;
      let dispatchError: string | undefined;
      try {
        resp = await this.deps.sendDispatchPrompt(tabId, {
          type: "castor:dispatchQueuedPrompt",
          prompt: claimedItem.text,
          ...(claimedAttachments && claimedAttachments.length > 0
            ? { attachments: claimedAttachments }
            : {}),
          itemId: claimedItem.id,
          chatKey,
        });
      } catch (err) {
        dispatchError = err instanceof Error ? err.message : String(err);
      }

      if (resp?.ok) {
        const updated = await this.deps.queueStore.ackDispatched(
          chatKey,
          claimedItem.id,
        );
        this.deps.broadcastQueueUpdated(updated, tabId);
        return;
      }

      if (this.deps.getTabState(tabId) === TurnState.DISPATCHING) {
        this.deps.setTabState(tabId, TurnState.IDLE);
      }

      if (resp?.busy && !resp?.blockedByDraftAttachments) {
        const updated = await this.deps.queueStore.rollbackDispatched(
          chatKey,
          claimedItem.id,
          { pause: false },
        );
        this.deps.broadcastQueueUpdated(updated, tabId);
        return;
      }

      const pauseReason = resp?.blockedByDraftAttachments
        ? resp.error ||
          "当前输入框存在未发送附件，为防止混发已暂停队列，请先发送或清空输入框附件后继续"
        : resp?.error || dispatchError || "消息发送失败，队列已自动暂停";
      const updated = await this.deps.queueStore.rollbackDispatched(
        chatKey,
        claimedItem.id,
        { pause: true, pauseReason },
      );
      this.deps.broadcastQueueUpdated(updated, tabId);
    } finally {
      this.inFlightTabs.delete(tabId);
    }
  }
}
