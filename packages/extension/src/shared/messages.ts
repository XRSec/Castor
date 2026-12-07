import type {
  AutoApprovedToolLog,
  ChatSummary,
  DaemonEvaluateApprovalResult,
  DaemonReportAutoApprovalResult,
  DebugDumpDomResult,
  SessionObservedReason,
  TurnSnapshot,
  TurnState,
} from "@castor/shared";

export const CASTOR_ARM_CLIPBOARD_EVENT = "castor:arm-clipboard";
export const CASTOR_CLIPBOARD_CAPTURED_EVENT = "castor:clipboard-captured";
export const CASTOR_NETWORK_EVENT = "castor:network-event";
export const CASTOR_ALLOW_UNLOAD_EVENT = "castor:allow-unload";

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
}

export type BgToContentMessage =
  | { type: "castor:ping" }
  | { type: "castor:sendPrompt"; prompt: string }
  | { type: "castor:inspectTurn"; includeMarkdown?: boolean }
  | { type: "castor:extractMarkdown"; messageIndex?: number }
  | { type: "castor:scrapeSidebar"; limit?: number }
  | { type: "castor:scrapeSearch"; query: string; limit?: number }
  | { type: "castor:debugDumpDom" }
  | { type: "castor:reconcileDetachedTurn"; context: DetachedTurnContext }
  | { type: "castor:openChatsSync"; openChatIds: string[] }
  | { type: "castor:getDraftStatus" }
  | { type: "castor:scrapeSidebarTop"; limit?: number }
  | { type: "castor:prepareSilentClose" };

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
  | { type: "castor:sidebarActiveChats"; chats: SidebarChatItem[] };

export interface SendPromptContentResponse {
  ok: boolean;
  error?: string;
}

export interface ExtractMarkdownContentResponse {
  chatId: string;
  markdown: string;
  method: "clipboard" | "text";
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

export type EvaluateApprovalContentResponse = DaemonEvaluateApprovalResult;
export type ReportAutoApprovalContentResponse = DaemonReportAutoApprovalResult;
export type DebugDumpDomContentResponse = DebugDumpDomResult;
