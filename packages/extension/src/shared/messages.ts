import type {
  AutoApprovedToolLog,
  ChatSummary,
  DaemonEvaluateApprovalResult,
  DaemonReportAutoApprovalResult,
  DebugDumpDomResult,
  EncodedAttachment,
  QueuedAttachmentMeta,
  RiskGuardSnapshot,
  SessionObservedReason,
  TurnSnapshot,
  TurnState,
} from "@castor/shared";

export const CASTOR_ARM_CLIPBOARD_EVENT = "castor:arm-clipboard";
export const CASTOR_CLIPBOARD_CAPTURED_EVENT = "castor:clipboard-captured";
export const CASTOR_NETWORK_EVENT = "castor:network-event";
export const CASTOR_SIDEBAR_NETWORK_EVENT = "castor:sidebar-network-event";
export const CASTOR_RISK_SIGNAL_EVENT = "castor:risk-signal";
export const CASTOR_ALLOW_UNLOAD_EVENT = "castor:allow-unload";

export interface MainWorldRiskSignalDetail {
  transport: "fetch" | "xhr";
  status: number;
  url: string;
  endpoint: "stream" | "batchexecute";
  timestamp: number;
}

export type StreamNetworkPhase =
  | "request_start"
  | "ttfb_200"
  | "stream_eof"
  | "stream_error";

export interface StreamNetworkEventDetail {
  transport: "fetch" | "xhr";
  phase: StreamNetworkPhase;
  url: string;
  status?: number;
  error?: string;
  timestamp: number;
}

export interface ArmClipboardDetail {
  token: string;
  ttlMs?: number;
}

export interface ClipboardCapturedDetail {
  token: string;
  text: string;
}

export interface DetachedTurnContext {
  chatId: string;
  url: string;
  turnCountBefore: number;
  userQueryCountBefore: number;
  autoApprovedTools: AutoApprovedToolLog[];
}

export interface SidebarChatItem {
  chatId: string;
  title: string;
  url: string;
  index: number;
  isActive: boolean;
  isPinned?: boolean;
  updatedAtMs?: number;
}

export interface SidebarNetworkChatItem {
  chatId: string;
  title: string;
  order: number;
  updatedAtMs?: number;
  isPinned?: boolean;
}

export interface SidebarNetworkEventDetail {
  transport: "fetch" | "xhr";
  url: string;
  chats: SidebarNetworkChatItem[];
  timestamp: number;
}

export type QueuedMessageStatus = "pending" | "dispatching";

export interface QueuedMessageItem {
  id: string;
  text: string;
  attachments?: QueuedAttachmentMeta[];
  createdAt: number;
  status: QueuedMessageStatus;
  dispatchTabId?: number;
  dispatchStartedAt?: number;
}

export interface ChatQueueSnapshot {
  chatKey: string;
  items: QueuedMessageItem[];
  paused: boolean;
  pauseReason?: string;
  updatedAt: number;
}

export type BgToContentMessage =
  | { type: "castor:ping" }
  | {
      type: "castor:sendPrompt";
      prompt: string;
      attachments?: EncodedAttachment[];
      model?: string;
    }
  | {
      type: "castor:dispatchQueuedPrompt";
      prompt: string;
      attachments?: EncodedAttachment[];
      itemId: string;
      chatKey: string;
    }
  | { type: "castor:queueUpdated"; queue: ChatQueueSnapshot }
  | { type: "castor:inspectTurn"; includeMarkdown?: boolean }
  | { type: "castor:extractMarkdown"; messageIndex?: number }
  | { type: "castor:scrapeSidebar"; limit?: number }
  | { type: "castor:scrapeSearch"; query: string; limit?: number }
  | { type: "castor:debugDumpDom" }
  | { type: "castor:reconcileDetachedTurn"; context: DetachedTurnContext }
  | { type: "castor:openChatsSync"; openChatIds: string[] }
  | { type: "castor:getDraftStatus" }
  | { type: "castor:scrapeSidebarTop"; limit?: number }
  | { type: "castor:prepareSilentClose" }
  | { type: "castor:riskGuardChanged"; snapshot: RiskGuardSnapshot };

export type ContentToBgMessage =
  | {
      type: "castor:turnStateChanged";
      snapshot: TurnSnapshot;
      previousState?: TurnState;
    }
  | {
      type: "castor:sessionObserved";
      snapshot: TurnSnapshot;
      reason: SessionObservedReason;
    }
  | {
      type: "castor:evaluateApproval";
      chatId: string;
      serverName: string;
      toolName: string;
      rawText: string;
    }
  | {
      type: "castor:reportAutoApproval";
      chatId: string;
      log: AutoApprovedToolLog;
    }
  | {
      type: "castor:trustedClick";
      x: number;
      y: number;
    }
  | { type: "castor:turnDetached"; context: DetachedTurnContext }
  | {
      type: "castor:handoffNavigation";
      reason: "busy_demote" | "idle_promote" | "sidebar_switch";
      targetChatId?: string;
      targetUrl?: string;
      isNewChat?: boolean;
      currentChatId?: string;
      currentUrl: string;
    }
  | { type: "castor:getOpenChats" }
  | { type: "castor:sidebarActiveChats"; chats: SidebarChatItem[] }
  | {
      type: "castor:sidebarNetworkSync";
      chats: SidebarChatItem[];
      sourceUrl?: string;
      timestamp: number;
    }
  | {
      type: "castor:sidebarDomSync";
      chats: SidebarChatItem[];
      reason: "mutation" | "poll" | "initial";
      timestamp: number;
    }
  | { type: "castor:queueGet"; chatId?: string }
  | {
      type: "castor:queueEnqueue";
      chatId?: string;
      text: string;
      attachments?: EncodedAttachment[];
    }
  | {
      type: "castor:queueGetAttachments";
      chatId?: string;
      itemId: string;
    }
  | { type: "castor:queueRemove"; chatId?: string; itemId: string }
  | {
      type: "castor:queueMove";
      chatId?: string;
      itemId: string;
      direction: "up" | "down";
    }
  | { type: "castor:queueEdit"; chatId?: string; itemId: string; text: string }
  | { type: "castor:queueClear"; chatId?: string }
  | {
      type: "castor:queueSetPaused";
      chatId?: string;
      paused: boolean;
      pauseReason?: string;
    }
  | { type: "castor:queueDispatchNext"; chatId?: string }
  | {
      type: "castor:riskSignal";
      status: number;
      url: string;
      transport?: "fetch" | "xhr";
      endpoint?: "stream" | "batchexecute";
    }
  | { type: "castor:getRiskGuardState" };

export interface SendPromptContentResponse {
  ok: boolean;
  error?: string;
  busy?: boolean;
  blockedByDraftAttachments?: boolean;
  activeModel?: string;
  modelSwitched?: boolean;
  attachedCount?: number;
}

export interface QueueActionResponse {
  ok: boolean;
  queue: ChatQueueSnapshot;
  item?: QueuedMessageItem;
  error?: string;
}

export interface QueueAttachmentsResponse {
  ok: boolean;
  attachments?: EncodedAttachment[];
  error?: string;
}

export interface ExtractMarkdownContentResponse {
  chatId: string;
  markdown: string;
  method: "clipboard" | "dom_markdown" | "text";
}

export interface ScrapeChatsContentResponse {
  chats: ChatSummary[];
}

export interface TrustedClickResponse {
  ok: boolean;
  error?: string;
}

export interface DraftStatusContentResponse {
  draftLength: number;
  attachmentCount: number;
  isBusy: boolean;
}

export interface HandoffNavigationResponse {
  ok: boolean;
  action?: "promoted" | "reused_idle" | "opened_new" | "noop";
  targetTabId?: number;
  error?: string;
}

export interface OpenChatsResponse {
  openChatIds: string[];
}

export interface ScrapeSidebarTopResponse {
  chats: SidebarChatItem[];
}

export interface RiskGuardStateResponse {
  snapshot: RiskGuardSnapshot;
}

export type EvaluateApprovalContentResponse = DaemonEvaluateApprovalResult;
export type ReportAutoApprovalContentResponse = DaemonReportAutoApprovalResult;
export type DebugDumpDomContentResponse = DebugDumpDomResult;
