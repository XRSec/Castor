import { z } from "zod";

export const TurnState = {
  IDLE: "IDLE",
  DISPATCHING: "DISPATCHING",
  STREAMING: "STREAMING",
  WAITING_APPROVAL: "WAITING_APPROVAL",
  EXECUTING_TOOL: "EXECUTING_TOOL",
  NEEDS_HUMAN_APPROVAL: "NEEDS_HUMAN_APPROVAL",
  ERROR: "ERROR",
} as const;

export const TurnStateSchema = z.enum([
  "IDLE",
  "DISPATCHING",
  "STREAMING",
  "WAITING_APPROVAL",
  "EXECUTING_TOOL",
  "NEEDS_HUMAN_APPROVAL",
  "ERROR",
]);

export type TurnState = z.infer<typeof TurnStateSchema>;

export const PendingApprovalInfoSchema = z.object({
  serverName: z.string(),
  toolName: z.string(),
  rawText: z.string(),
  detectedAt: z.number(),
});

export type PendingApprovalInfo = z.infer<typeof PendingApprovalInfoSchema>;

export const AutoApprovedToolLogSchema = z.object({
  serverName: z.string(),
  toolName: z.string(),
  rawText: z.string(),
  decision: z.literal("allow"),
  matchedRule: z.string().optional(),
  timestamp: z.number(),
  fallbackUsed: z.boolean().optional(),
});

export type AutoApprovedToolLog = z.infer<typeof AutoApprovedToolLogSchema>;

export const TurnSnapshotSchema = z.object({
  chatId: z.string(),
  tabId: z.number().int().optional(),
  url: z.string(),
  title: z.string().optional(),
  activeModel: z.string().optional(),
  state: TurnStateSchema,
  previewText: z.string(),
  markdown: z.string().optional(),
  pendingApproval: PendingApprovalInfoSchema.optional(),
  autoApprovedTools: z.array(AutoApprovedToolLogSchema),
  dispatchAttempt: z.number().int().nonnegative().optional(),
  reconciledAfterReload: z.boolean().optional(),
  error: z.string().optional(),
  updatedAt: z.number(),
});

export type TurnSnapshot = z.infer<typeof TurnSnapshotSchema>;
