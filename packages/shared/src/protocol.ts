import { z } from "zod";
import {
  AutoApprovedToolLogSchema,
  PendingApprovalInfoSchema,
  TurnSnapshotSchema,
  TurnStateSchema,
} from "./fsm.js";
import { PolicyDecisionSchema } from "./policy.js";

export const DEFAULT_WS_PORT = 18960;
export const DEFAULT_WS_HOST = "127.0.0.1";
export const DEFAULT_WS_URL = `ws://${DEFAULT_WS_HOST}:${DEFAULT_WS_PORT}`;
export const HEARTBEAT_INTERVAL_MS = 15000;
export const CLIPBOARD_INTERCEPT_TIMEOUT_MS = 1500;
export const ACTION_BAR_STABLE_MS = 800;
export const APPROVAL_CLICK_FALLBACK_MS = 500;
export const NETWORK_ACK_TIMEOUT_MS = 5000;
export const MAX_DISPATCH_RETRIES = 2;
export const STREAM_STALL_WATCHDOG_MS = 3000;
export const AUTO_CONTINUE_PROMPT = "继续";
export const MAX_AUTO_CONTINUE_ROUNDS = 5;
export const CASTOR_TAB_GROUP_TITLE = "Castor Pool";
export const MAX_CHAT_HISTORY_ENTRIES = 50;
export const MAX_TURN_SNAPSHOT_ENTRIES = 50;
export const MAX_TURN_SNAPSHOT_TEXT_BYTES = 200 * 1024;
export const MAX_BACKGROUND_POOL_TABS = 5;
export const IDLE_TAB_TTL_MS = 300_000;
export const CROSS_DEVICE_POLL_INTERVAL_MS = 90_000;
export const CROSS_DEVICE_FOCUS_COOLDOWN_MS = 15_000;
export const AUTO_RESPAWN_DELAY_MS = 300;
export const EXTENSION_RELOAD_DELAY_MS = 100;
export const MAX_ATTACHMENT_COUNT = 5;
export const MAX_ATTACHMENT_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENTS_TOTAL_BYTES = 20 * 1024 * 1024;
export const MAX_INLINE_FILES = 10;
export const MAX_INLINE_FILE_BYTES = 128 * 1024;
export const MAX_INLINE_FILES_TOTAL_BYTES = 256 * 1024;
export const THINKING_MODEL_DEFAULT_TIMEOUT_SEC = 180;

export function isThinkingOrDeepModel(
  modelLabel: string | null | undefined,
): boolean {
  if (!modelLabel) {
    return false;
  }
  const normalized = modelLabel.trim();
  if (!normalized) {
    return false;
  }
  if (
    /thinking|deep\s*research|reasoning|思考|深度研究|深度思考|推理/i.test(
      normalized,
    )
  ) {
    return true;
  }
  if (
    /\b(?:pro|ultra)\b/i.test(normalized) &&
    !/\b(?:flash|fast)\b|快速/i.test(normalized)
  ) {
    return true;
  }
  return false;
}

export const ClientRoleSchema = z.enum(["extension", "proxy", "cli"]);
export type ClientRole = z.infer<typeof ClientRoleSchema>;

export const HelloMessageSchema = z.object({
  type: z.literal("hello"),
  role: ClientRoleSchema,
  clientId: z.string().min(1),
  version: z.string().min(1),
});
export type HelloMessage = z.infer<typeof HelloMessageSchema>;

export const HelloAckMessageSchema = z.object({
  type: z.literal("hello_ack"),
  clientId: z.string().min(1),
  serverVersion: z.string().min(1),
  connectedExtension: z.boolean().optional(),
  timestamp: z.number(),
});
export type HelloAckMessage = z.infer<typeof HelloAckMessageSchema>;

export const PingMessageSchema = z.object({
  type: z.literal("ping"),
  timestamp: z.number(),
});
export type PingMessage = z.infer<typeof PingMessageSchema>;

export const PongMessageSchema = z.object({
  type: z.literal("pong"),
  timestamp: z.number(),
});
export type PongMessage = z.infer<typeof PongMessageSchema>;

export const RpcMethodSchema = z.enum([
  "castor.chat",
  "castor.inspect",
  "castor.find_chats",
  "castor.status",
  "castor.debug_dump_dom",
  "castor.reload_extension",
  "ext.sendPrompt",
  "ext.inspectTurn",
  "ext.extractMarkdown",
  "ext.findChats",
  "ext.debugDumpDom",
  "ext.releaseTab",
  "ext.reloadExtension",
  "daemon.evaluateApproval",
  "daemon.reportAutoApproval",
  "daemon.queueGet",
  "daemon.queueSnapshot",
  "daemon.queueEnqueue",
  "daemon.queueMutate",
  "daemon.queueMigrate",
  "daemon.queueClaim",
  "daemon.queueAck",
  "daemon.queueRollback",
  "daemon.queue.getAttachments",
]);
export type RpcMethod = z.infer<typeof RpcMethodSchema>;

export const RpcErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
  data: z.unknown().optional(),
});
export type RpcError = z.infer<typeof RpcErrorSchema>;

export const RpcRequestSchema = z.object({
  type: z.literal("rpc_request"),
  id: z.string().min(1),
  method: RpcMethodSchema,
  params: z.unknown().optional(),
});
export type RpcRequest = z.infer<typeof RpcRequestSchema>;

export const RpcResponseSchema = z.object({
  type: z.literal("rpc_response"),
  id: z.string().min(1),
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: RpcErrorSchema.optional(),
});
export type RpcResponse = z.infer<typeof RpcResponseSchema>;

export const EventNameSchema = z.enum([
  "turn_state_changed",
  "chat_id_assigned",
  "session_observed",
  "extension_status",
  "cache_invalidated",
]);
export type EventName = z.infer<typeof EventNameSchema>;

export const TurnStateChangedPayloadSchema = z.object({
  snapshot: TurnSnapshotSchema,
  previousState: TurnStateSchema.optional(),
});
export type TurnStateChangedPayload = z.infer<
  typeof TurnStateChangedPayloadSchema
>;

export const ChatIdAssignedPayloadSchema = z.object({
  oldChatId: z.string().optional(),
  chatId: z.string(),
  tabId: z.number().int(),
  url: z.string(),
  title: z.string().optional(),
});
export type ChatIdAssignedPayload = z.infer<typeof ChatIdAssignedPayloadSchema>;

export const SessionObservedReasonSchema = z.enum([
  "discovered",
  "switched",
  "title_updated",
  "reconciled",
  "sidebar_discovered",
]);
export type SessionObservedReason = z.infer<typeof SessionObservedReasonSchema>;

export const SessionObservedPayloadSchema = z.object({
  chatId: z.string(),
  tabId: z.number().int().optional(),
  url: z.string(),
  title: z.string().optional(),
  state: TurnStateSchema.optional(),
  reason: SessionObservedReasonSchema.optional(),
});
export type SessionObservedPayload = z.infer<
  typeof SessionObservedPayloadSchema
>;

export const RiskGuardStateSchema = z.enum(["closed", "open", "half_open"]);
export type RiskGuardState = z.infer<typeof RiskGuardStateSchema>;

export const RiskGuardReasonSchema = z.enum([
  "http_429",
  "auth_redirect",
  "captcha_sorry",
  "region_unavailable",
  "policy_redirect",
]);
export type RiskGuardReason = z.infer<typeof RiskGuardReasonSchema>;

export const RiskGuardSnapshotSchema = z.object({
  state: RiskGuardStateSchema,
  reason: RiskGuardReasonSchema.optional(),
  detail: z.string().optional(),
  triggerUrl: z.string().optional(),
  triggerStatus: z.number().int().optional(),
  trippedAt: z.number().optional(),
  cooldownUntil: z.number().optional(),
  remainingMs: z.number().int().nonnegative().optional(),
  consecutiveTrips: z.number().int().nonnegative(),
  queuedBackgroundTasks: z.number().int().nonnegative().optional(),
});
export type RiskGuardSnapshot = z.infer<typeof RiskGuardSnapshotSchema>;

export const ExtensionStatusPayloadSchema = z.object({
  connected: z.boolean(),
  clientId: z.string().optional(),
  version: z.string().optional(),
  activeTabCount: z.number().int().nonnegative().optional(),
  riskGuard: RiskGuardSnapshotSchema.optional(),
});
export type ExtensionStatusPayload = z.infer<
  typeof ExtensionStatusPayloadSchema
>;

export const CacheInvalidatedPayloadSchema = z.object({
  chatId: z.string(),
  tabId: z.number().int().optional(),
  reason: z
    .enum(["sidebar_promoted", "force_refresh", "tab_reloaded"])
    .optional(),
});
export type CacheInvalidatedPayload = z.infer<
  typeof CacheInvalidatedPayloadSchema
>;

export const EventMessageSchema = z.object({
  type: z.literal("event"),
  event: EventNameSchema,
  payload: z.union([
    TurnStateChangedPayloadSchema.strict(),
    ChatIdAssignedPayloadSchema.strict(),
    SessionObservedPayloadSchema.strict(),
    ExtensionStatusPayloadSchema.strict(),
    CacheInvalidatedPayloadSchema.strict(),
    z.record(z.string(), z.unknown()),
  ]),
  timestamp: z.number().optional(),
});
export type EventMessage = z.infer<typeof EventMessageSchema>;

export const WireMessageSchema = z.discriminatedUnion("type", [
  HelloMessageSchema,
  HelloAckMessageSchema,
  PingMessageSchema,
  PongMessageSchema,
  RpcRequestSchema,
  RpcResponseSchema,
  EventMessageSchema,
]);
export type WireMessage = z.infer<typeof WireMessageSchema>;

// --- Typed RPC Param & Result Schemas ---

export const ChatSummaryStatusSchema = z.union([
  TurnStateSchema,
  z.enum(["closed_cached", "cloud_only"]),
]);
export type ChatSummaryStatus = z.infer<typeof ChatSummaryStatusSchema>;

export const ChatSummarySchema = z.object({
  chatId: z.string(),
  title: z.string(),
  url: z.string(),
  tabId: z.number().int().optional(),
  isOpenTab: z.boolean().optional(),
  snippet: z.string().optional(),
  updatedAtText: z.string().optional(),
  status: ChatSummaryStatusSchema.optional(),
  isActiveInSidebar: z.boolean().optional(),
  sidebarIndex: z.number().int().nonnegative().optional(),
});
export type ChatSummary = z.infer<typeof ChatSummarySchema>;

export const ChatHistoryEntrySchema = z.object({
  chatId: z.string(),
  title: z.string(),
  url: z.string(),
  updatedAt: z.number(),
  lastPromptPreview: z.string().optional(),
});
export type ChatHistoryEntry = z.infer<typeof ChatHistoryEntrySchema>;

export const DebugDumpDomProbeSchema = z.object({
  matched: z.boolean(),
  strategy: z.string().optional(),
  count: z.number().int().nonnegative(),
  sampleHtml: z.string().optional(),
});
export type DebugDumpDomProbe = z.infer<typeof DebugDumpDomProbeSchema>;

export const DebugDumpDomResultSchema = z.object({
  url: z.string(),
  title: z.string(),
  probes: z.record(z.string(), DebugDumpDomProbeSchema),
  outline: z.array(z.string()).optional(),
});
export type DebugDumpDomResult = z.infer<typeof DebugDumpDomResultSchema>;

export const EncodedAttachmentSchema = z.object({
  name: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(128),
  base64: z.string().min(1),
  sizeBytes: z.number().int().positive(),
});
export type EncodedAttachment = z.infer<typeof EncodedAttachmentSchema>;

export const InlineFileSpecSchema = z.object({
  path: z.string().min(1),
  startLine: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional(),
  label: z.string().min(1).max(200).optional(),
});
export type InlineFileSpec = z.infer<typeof InlineFileSpecSchema>;

export const InlineFileSummarySchema = z.object({
  path: z.string(),
  startLine: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional(),
  sha256: z.string(),
  status: z.enum(["inlined", "deduplicated"]),
  bytes: z.number().int().nonnegative(),
});
export type InlineFileSummary = z.infer<typeof InlineFileSummarySchema>;

export const ModelSwitchStatusSchema = z.enum([
  "already_active",
  "switched",
  "not_found",
  "unavailable",
]);
export type ModelSwitchStatus = z.infer<typeof ModelSwitchStatusSchema>;

// castor.chat / castor_chat
export const CastorChatParamsSchema = z.object({
  prompt: z.string().min(1),
  chatId: z.string().optional(),
  newChat: z.boolean().optional(),
  accountIndex: z.number().int().nonnegative().optional(),
  timeoutMs: z.number().int().positive().optional(),
  timeoutExplicit: z.boolean().optional(),
  waitForCompletion: z.boolean().optional(),
  ephemeral: z.boolean().optional(),
  attachments: z.array(z.string().min(1)).max(MAX_ATTACHMENT_COUNT).optional(),
  inlineFiles: z.array(InlineFileSpecSchema).max(MAX_INLINE_FILES).optional(),
  model: z.string().min(1).max(100).optional(),
});
export type CastorChatParams = z.infer<typeof CastorChatParamsSchema>;

export const CastorChatResultSchema = z.object({
  chatId: z.string(),
  tabId: z.number().int().optional(),
  url: z.string(),
  title: z.string().optional(),
  activeModel: z.string().optional(),
  modelSwitched: z.boolean().optional(),
  attachedFiles: z.array(z.string()).optional(),
  inlineFileSummaries: z.array(InlineFileSummarySchema).optional(),
  state: TurnStateSchema,
  previewText: z.string(),
  markdown: z.string().optional(),
  pendingApproval: PendingApprovalInfoSchema.optional(),
  autoApprovedTools: z.array(AutoApprovedToolLogSchema),
  error: z.string().optional(),
  updatedAt: z.number(),
});
export type CastorChatResult = z.infer<typeof CastorChatResultSchema>;

// castor.inspect / castor_inspect
export const CastorInspectParamsSchema = z.object({
  chatId: z.string().optional(),
  tabId: z.number().int().optional(),
  includeMarkdown: z.boolean().optional(),
  forceRefresh: z.boolean().optional(),
});
export type CastorInspectParams = z.infer<typeof CastorInspectParamsSchema>;

export const CastorInspectResultSchema = TurnSnapshotSchema.extend({
  fromCache: z.boolean().optional(),
});
export type CastorInspectResult = z.infer<typeof CastorInspectResultSchema>;

// castor.find_chats / castor_find_chats
export const CastorFindChatsParamsSchema = z.object({
  query: z.string().optional(),
  accountIndex: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().optional(),
  syncCloud: z.boolean().optional(),
});
export type CastorFindChatsParams = z.infer<typeof CastorFindChatsParamsSchema>;

export const CastorFindChatsResultSchema = z.object({
  chats: z.array(ChatSummarySchema),
  source: z.enum(["tabs", "sidebar", "search", "mixed", "cache"]).optional(),
});
export type CastorFindChatsResult = z.infer<typeof CastorFindChatsResultSchema>;

// castor.status
export const CastorStatusParamsSchema = z.object({}).optional();
export type CastorStatusParams = z.infer<typeof CastorStatusParamsSchema>;

export const CastorStatusResultSchema = z.object({
  daemonVersion: z.string(),
  wsHost: z.string(),
  wsPort: z.number().int(),
  extensionConnected: z.boolean(),
  extensionClientId: z.string().optional(),
  extensionVersion: z.string().optional(),
  activeTurns: z.array(TurnSnapshotSchema),
  recentChats: z.array(ChatHistoryEntrySchema).optional(),
  policyVersion: z.number().int(),
  uptimeMs: z.number(),
  riskGuard: RiskGuardSnapshotSchema.optional(),
});
export type CastorStatusResult = z.infer<typeof CastorStatusResultSchema>;

// castor.debug_dump_dom
export const CastorDebugDumpDomParamsSchema = z.object({
  chatId: z.string().optional(),
  tabId: z.number().int().optional(),
  url: z.string().url().optional(),
});
export type CastorDebugDumpDomParams = z.infer<
  typeof CastorDebugDumpDomParamsSchema
>;

export const CastorDebugDumpDomResultSchema = DebugDumpDomResultSchema;
export type CastorDebugDumpDomResult = DebugDumpDomResult;

// castor.reload_extension
export const CastorReloadExtensionParamsSchema = z
  .object({
    delayMs: z.number().int().min(0).max(5000).optional(),
  })
  .optional();
export type CastorReloadExtensionParams = z.infer<
  typeof CastorReloadExtensionParamsSchema
>;

export const CastorReloadExtensionResultSchema = z.object({
  reloading: z.boolean(),
  delayMs: z.number().int().nonnegative(),
  extensionClientId: z.string().optional(),
  extensionVersion: z.string().optional(),
});
export type CastorReloadExtensionResult = z.infer<
  typeof CastorReloadExtensionResultSchema
>;

// ext.sendPrompt
export const ExtSendPromptParamsSchema = z.object({
  prompt: z.string().min(1),
  chatId: z.string().optional(),
  newChat: z.boolean().optional(),
  accountIndex: z.number().int().nonnegative().optional(),
  tabId: z.number().int().optional(),
  ephemeral: z.boolean().optional(),
  asyncDispatch: z.boolean().optional(),
  attachments: z
    .array(EncodedAttachmentSchema)
    .max(MAX_ATTACHMENT_COUNT)
    .optional(),
  model: z.string().min(1).max(100).optional(),
});
export type ExtSendPromptParams = z.infer<typeof ExtSendPromptParamsSchema>;

export const ExtSendPromptResultSchema = z.object({
  chatId: z.string(),
  tabId: z.number().int().optional(),
  url: z.string(),
  accepted: z.boolean(),
  activeModel: z.string().optional(),
  modelSwitched: z.boolean().optional(),
  attachedCount: z.number().int().nonnegative().optional(),
});
export type ExtSendPromptResult = z.infer<typeof ExtSendPromptResultSchema>;

// ext.inspectTurn
export const ExtInspectTurnParamsSchema = z.object({
  chatId: z.string().optional(),
  tabId: z.number().int().optional(),
  includeMarkdown: z.boolean().optional(),
  forceRefresh: z.boolean().optional(),
});
export type ExtInspectTurnParams = z.infer<typeof ExtInspectTurnParamsSchema>;

export const ExtInspectTurnResultSchema = TurnSnapshotSchema;
export type ExtInspectTurnResult = z.infer<typeof ExtInspectTurnResultSchema>;

// ext.extractMarkdown
export const ExtExtractMarkdownParamsSchema = z.object({
  chatId: z.string().optional(),
  tabId: z.number().int().optional(),
  messageIndex: z.number().int().optional(),
  releaseIfEphemeral: z.boolean().optional(),
});
export type ExtExtractMarkdownParams = z.infer<
  typeof ExtExtractMarkdownParamsSchema
>;

export const ExtExtractMarkdownResultSchema = z.object({
  chatId: z.string(),
  tabId: z.number().int().optional(),
  markdown: z.string(),
  method: z.enum(["clipboard", "dom_markdown", "turndown", "text"]).optional(),
});
export type ExtExtractMarkdownResult = z.infer<
  typeof ExtExtractMarkdownResultSchema
>;

// ext.findChats
export const ExtFindChatsParamsSchema = CastorFindChatsParamsSchema;
export type ExtFindChatsParams = z.infer<typeof ExtFindChatsParamsSchema>;

export const ExtFindChatsResultSchema = CastorFindChatsResultSchema;
export type ExtFindChatsResult = z.infer<typeof ExtFindChatsResultSchema>;

// ext.debugDumpDom
export const ExtDebugDumpDomParamsSchema = CastorDebugDumpDomParamsSchema;
export type ExtDebugDumpDomParams = z.infer<typeof ExtDebugDumpDomParamsSchema>;

export const ExtDebugDumpDomResultSchema = DebugDumpDomResultSchema;
export type ExtDebugDumpDomResult = DebugDumpDomResult;

// ext.releaseTab
export const ExtReleaseTabParamsSchema = z.object({
  chatId: z.string().optional(),
  tabId: z.number().int().optional(),
  onlyIfEphemeral: z.boolean().optional(),
});
export type ExtReleaseTabParams = z.infer<typeof ExtReleaseTabParamsSchema>;

export const ExtReleaseTabResultSchema = z.object({
  closed: z.boolean(),
  reason: z.string().optional(),
});
export type ExtReleaseTabResult = z.infer<typeof ExtReleaseTabResultSchema>;

// ext.reloadExtension
export const ExtReloadExtensionParamsSchema = z
  .object({
    delayMs: z.number().int().min(0).max(5000).optional(),
  })
  .optional();
export type ExtReloadExtensionParams = z.infer<
  typeof ExtReloadExtensionParamsSchema
>;

export const ExtReloadExtensionResultSchema = z.object({
  reloading: z.boolean(),
  delayMs: z.number().int().nonnegative(),
});
export type ExtReloadExtensionResult = z.infer<
  typeof ExtReloadExtensionResultSchema
>;

// daemon.evaluateApproval
export const DaemonEvaluateApprovalParamsSchema = z.object({
  chatId: z.string(),
  tabId: z.number().int().optional(),
  serverName: z.string(),
  toolName: z.string(),
  rawText: z.string(),
});
export type DaemonEvaluateApprovalParams = z.infer<
  typeof DaemonEvaluateApprovalParamsSchema
>;

export const DaemonEvaluateApprovalResultSchema = z.object({
  decision: PolicyDecisionSchema,
  matchedRule: z.string().optional(),
  reason: z.string(),
});
export type DaemonEvaluateApprovalResult = z.infer<
  typeof DaemonEvaluateApprovalResultSchema
>;

// daemon.reportAutoApproval
export const DaemonReportAutoApprovalParamsSchema = z.object({
  chatId: z.string(),
  tabId: z.number().int().optional(),
  log: AutoApprovedToolLogSchema,
});
export type DaemonReportAutoApprovalParams = z.infer<
  typeof DaemonReportAutoApprovalParamsSchema
>;

export const DaemonReportAutoApprovalResultSchema = z.object({
  recorded: z.boolean(),
});
export type DaemonReportAutoApprovalResult = z.infer<
  typeof DaemonReportAutoApprovalResultSchema
>;

// --- Authoritative Backend Message Queue Schemas ---

export const QueuedMessageStatusSchema = z.enum(["pending", "dispatching"]);
export type QueuedMessageStatus = z.infer<typeof QueuedMessageStatusSchema>;

export const QueuedAttachmentMetaSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(128),
  sizeBytes: z.number().int().positive(),
});
export type QueuedAttachmentMeta = z.infer<typeof QueuedAttachmentMetaSchema>;

export const QueuedMessageItemSchema = z
  .object({
    id: z.string().min(1),
    text: z.string(),
    attachments: z
      .array(QueuedAttachmentMetaSchema)
      .max(MAX_ATTACHMENT_COUNT)
      .optional(),
    createdAt: z.number(),
    status: QueuedMessageStatusSchema,
    dispatchTabId: z.number().int().optional(),
    dispatchStartedAt: z.number().optional(),
  })
  .refine(
    (val) =>
      val.text.trim().length > 0 ||
      (val.attachments !== undefined && val.attachments.length > 0),
    {
      message: "Queued message must contain non-empty text or attachments",
    },
  );
export type QueuedMessageItem = z.infer<typeof QueuedMessageItemSchema>;

export const ChatQueueStateSchema = z.object({
  chatKey: z.string().min(1),
  items: z.array(QueuedMessageItemSchema),
  paused: z.boolean(),
  pauseReason: z.string().optional(),
  updatedAt: z.number(),
});
export type ChatQueueState = z.infer<typeof ChatQueueStateSchema>;

export const DaemonQueueGetParamsSchema = z.object({
  chatKey: z.string().min(1),
});
export type DaemonQueueGetParams = z.infer<typeof DaemonQueueGetParamsSchema>;

export const DaemonQueueResultSchema = z.object({
  queue: ChatQueueStateSchema,
});
export type DaemonQueueResult = z.infer<typeof DaemonQueueResultSchema>;

export const DaemonQueueSnapshotParamsSchema = z.object({}).optional();
export type DaemonQueueSnapshotParams = z.infer<
  typeof DaemonQueueSnapshotParamsSchema
>;

export const DaemonQueueSnapshotResultSchema = z.object({
  queues: z.record(z.string(), ChatQueueStateSchema),
});
export type DaemonQueueSnapshotResult = z.infer<
  typeof DaemonQueueSnapshotResultSchema
>;

export const DaemonQueueEnqueueParamsSchema = z
  .object({
    chatKey: z.string().min(1),
    text: z.string(),
    attachments: z
      .array(EncodedAttachmentSchema)
      .max(MAX_ATTACHMENT_COUNT)
      .optional(),
    id: z.string().min(1).optional(),
    createdAt: z.number().optional(),
  })
  .superRefine((val, ctx) => {
    const hasText = val.text.trim().length > 0;
    const attachments = val.attachments ?? [];
    if (!hasText && attachments.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Queued message must contain non-empty text or attachments",
      });
    }
    let totalBytes = 0;
    for (const att of attachments) {
      if (att.sizeBytes > MAX_ATTACHMENT_FILE_BYTES) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Attachment "${att.name}" exceeds max file size (${MAX_ATTACHMENT_FILE_BYTES} bytes)`,
        });
      }
      totalBytes += att.sizeBytes;
    }
    if (totalBytes > MAX_ATTACHMENTS_TOTAL_BYTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Total attachments size exceeds limit (${MAX_ATTACHMENTS_TOTAL_BYTES} bytes)`,
      });
    }
  });
export type DaemonQueueEnqueueParams = z.infer<
  typeof DaemonQueueEnqueueParamsSchema
>;

export const DaemonQueueEnqueueResultSchema = z.object({
  queue: ChatQueueStateSchema,
  item: QueuedMessageItemSchema,
});
export type DaemonQueueEnqueueResult = z.infer<
  typeof DaemonQueueEnqueueResultSchema
>;

export const DaemonQueueMutateParamsSchema = z.discriminatedUnion("action", [
  z.object({
    chatKey: z.string().min(1),
    action: z.literal("remove"),
    itemId: z.string().min(1),
  }),
  z.object({
    chatKey: z.string().min(1),
    action: z.literal("move"),
    itemId: z.string().min(1),
    direction: z.enum(["up", "down"]),
  }),
  z.object({
    chatKey: z.string().min(1),
    action: z.literal("edit"),
    itemId: z.string().min(1),
    text: z.string(),
  }),
  z.object({
    chatKey: z.string().min(1),
    action: z.literal("clear"),
  }),
  z.object({
    chatKey: z.string().min(1),
    action: z.literal("setPaused"),
    paused: z.boolean(),
    pauseReason: z.string().optional(),
  }),
]);
export type DaemonQueueMutateParams = z.infer<
  typeof DaemonQueueMutateParamsSchema
>;

export const DaemonQueueMigrateParamsSchema = z.object({
  fromChatKey: z.string().min(1),
  toChatKey: z.string().min(1),
});
export type DaemonQueueMigrateParams = z.infer<
  typeof DaemonQueueMigrateParamsSchema
>;

export const DaemonQueueMigrateResultSchema = z.object({
  migrated: z.boolean(),
  queue: ChatQueueStateSchema,
});
export type DaemonQueueMigrateResult = z.infer<
  typeof DaemonQueueMigrateResultSchema
>;

export const DaemonQueueClaimParamsSchema = z.object({
  chatKey: z.string().min(1),
  tabId: z.number().int(),
});
export type DaemonQueueClaimParams = z.infer<
  typeof DaemonQueueClaimParamsSchema
>;

export const DaemonQueueClaimResultSchema = z.object({
  item: QueuedMessageItemSchema.nullable(),
  queue: ChatQueueStateSchema,
  claimedAttachments: z
    .array(EncodedAttachmentSchema)
    .max(MAX_ATTACHMENT_COUNT)
    .optional(),
});
export type DaemonQueueClaimResult = z.infer<
  typeof DaemonQueueClaimResultSchema
>;

export const DaemonQueueGetAttachmentsParamsSchema = z.object({
  chatKey: z.string().min(1),
  itemId: z.string().min(1),
});
export type DaemonQueueGetAttachmentsParams = z.infer<
  typeof DaemonQueueGetAttachmentsParamsSchema
>;

export const DaemonQueueGetAttachmentsResultSchema = z.object({
  attachments: z.array(EncodedAttachmentSchema).max(MAX_ATTACHMENT_COUNT),
});
export type DaemonQueueGetAttachmentsResult = z.infer<
  typeof DaemonQueueGetAttachmentsResultSchema
>;

export const DaemonQueueAckParamsSchema = z.object({
  chatKey: z.string().min(1),
  itemId: z.string().min(1),
});
export type DaemonQueueAckParams = z.infer<typeof DaemonQueueAckParamsSchema>;

export const DaemonQueueRollbackParamsSchema = z.object({
  chatKey: z.string().min(1),
  itemId: z.string().min(1),
  pause: z.boolean(),
  pauseReason: z.string().optional(),
});
export type DaemonQueueRollbackParams = z.infer<
  typeof DaemonQueueRollbackParamsSchema
>;
