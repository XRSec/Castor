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

export type BgToContentMessage =
  | { type: "castor:ping" }
  | { type: "castor:sendPrompt"; prompt: string }
  | { type: "castor:inspectTurn"; includeMarkdown?: boolean }
  | { type: "castor:extractMarkdown"; messageIndex?: number }
  | { type: "castor:scrapeSidebar"; limit?: number }
  | { type: "castor:scrapeSearch"; query: string; limit?: number }
  | { type: "castor:debugDumpDom" };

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
    };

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

export type EvaluateApprovalContentResponse = DaemonEvaluateApprovalResult;
export type ReportAutoApprovalContentResponse = DaemonReportAutoApprovalResult;
export type DebugDumpDomContentResponse = DebugDumpDomResult;
