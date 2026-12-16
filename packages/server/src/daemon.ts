import { randomUUID } from "node:crypto";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import {
  CacheInvalidatedPayloadSchema,
  CastorChatParamsSchema,
  CastorDebugDumpDomParamsSchema,
  CastorFindChatsParamsSchema,
  CastorInspectParamsSchema,
  CastorReloadExtensionParamsSchema,
  ChatIdAssignedPayloadSchema,
  DaemonEvaluateApprovalParamsSchema,
  DaemonQueueAckParamsSchema,
  DaemonQueueClaimParamsSchema,
  DaemonQueueEnqueueParamsSchema,
  DaemonQueueGetAttachmentsParamsSchema,
  DaemonQueueGetParamsSchema,
  DaemonQueueMigrateParamsSchema,
  DaemonQueueMutateParamsSchema,
  DaemonQueueRollbackParamsSchema,
  DaemonQueueSnapshotParamsSchema,
  DaemonReportAutoApprovalParamsSchema,
  ExtensionStatusPayloadSchema,
  HEARTBEAT_INTERVAL_MS,
  HelloMessageSchema,
  SessionObservedPayloadSchema,
  THINKING_MODEL_DEFAULT_TIMEOUT_SEC,
  TurnState,
  TurnStateChangedPayloadSchema,
  WireMessageSchema,
  isThinkingOrDeepModel,
  type AutoApprovedToolLog,
  type CastorChatParams,
  type CastorChatResult,
  type CastorDebugDumpDomParams,
  type CastorDebugDumpDomResult,
  type CastorFindChatsParams,
  type CastorFindChatsResult,
  type CastorInspectParams,
  type CastorInspectResult,
  type CastorReloadExtensionParams,
  type CastorReloadExtensionResult,
  type CastorStatusResult,
  type ChatIdAssignedPayload,
  type ChatSummary,
  type ChatSummaryStatus,
  type ClientRole,
  type EncodedAttachment,
  type EventMessage,
  type ExtDebugDumpDomResult,
  type ExtExtractMarkdownResult,
  type ExtFindChatsResult,
  type ExtInspectTurnResult,
  type ExtReleaseTabResult,
  type ExtReloadExtensionResult,
  type ExtSendPromptResult,
  type InlineFileSummary,
  type RiskGuardSnapshot,
  type RpcError,
  type RpcMethod,
  type RpcRequest,
  type RpcResponse,
  type TurnSnapshot,
  type TurnState as TurnStateType,
  type WireMessage,
} from "@castor/shared";
import { loadAndValidateAttachments } from "./attachments.js";
import { ChatHistoryStore } from "./chatHistoryStore.js";
import type { CastorServerConfig } from "./config.js";
import {
  InlineFileDedupCache,
  type PreparedInlineFiles,
} from "./inlineFiles.js";
import { KeyedMutex, NEW_CHAT_MUTEX_KEY } from "./mutex.js";
import type { PolicyEngine } from "./policyEngine.js";
import { QueueStore } from "./queueStore.js";
import { TurnSnapshotStore } from "./turnSnapshotStore.js";

function isPendingChatId(chatId: string): boolean {
  const trimmed = chatId.trim();
  return (
    !trimmed ||
    trimmed === "pending" ||
    trimmed.startsWith("pending:") ||
    trimmed.startsWith("pending-")
  );
}

export class DaemonRpcError extends Error {
  readonly code: string;
  readonly data?: unknown;

  constructor(code: string, message: string, data?: unknown) {
    super(message);
    this.name = "DaemonRpcError";
    this.code = code;
    this.data = data;
  }
}

interface ClientRecord {
  socket: WebSocket;
  role?: ClientRole;
  clientId?: string;
  version?: string;
  lastSeenAt: number;
}

interface PendingRpc {
  method: RpcMethod;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

interface StoredTurn {
  snapshot: TurnSnapshot;
  seq: number;
}

interface TurnWaiter {
  chatId: string;
  resolve: (snapshot: TurnSnapshot) => void;
  reject: (err: Error) => void;
  onChatIdAssigned?: (payload: ChatIdAssignedPayload) => void;
}

function isTerminalWaitState(state: TurnStateType): boolean {
  return (
    state === TurnState.IDLE ||
    state === TurnState.NEEDS_HUMAN_APPROVAL ||
    state === TurnState.ERROR
  );
}

function mergeAutoApprovedTools(
  a: AutoApprovedToolLog[],
  b: AutoApprovedToolLog[],
): AutoApprovedToolLog[] {
  const seen = new Set<string>();
  const merged: AutoApprovedToolLog[] = [];
  for (const item of [...a, ...b]) {
    const key = `${item.timestamp}:${item.serverName}:${item.toolName}:${item.rawText}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(item);
    }
  }
  return merged;
}

function rawDataToString(data: RawData): string {
  if (typeof data === "string") {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  return Buffer.from(data).toString("utf8");
}

export class CastorDaemon {
  private readonly config: CastorServerConfig;
  private readonly policyEngine: PolicyEngine;
  private readonly chatHistory: ChatHistoryStore;
  private readonly queueStore: QueueStore;
  private readonly turnSnapshotStore: TurnSnapshotStore;
  private readonly mutex = new KeyedMutex();
  private readonly startedAt = Date.now();

  private wss: WebSocketServer | null = null;
  private actualPort: number;
  private heartbeatTimer: NodeJS.Timeout | null = null;

  private readonly clients = new Map<WebSocket, ClientRecord>();
  private extensionSocket: WebSocket | null = null;
  private extensionMeta: { clientId: string; version: string } | null = null;
  private extensionRiskGuard: RiskGuardSnapshot | undefined = undefined;

  private readonly pendingExtensionRpcs = new Map<string, PendingRpc>();
  private readonly turns = new Map<string, StoredTurn>();
  private readonly invalidatedCaches = new Set<string>();
  private readonly dispatchErrorChats = new Set<string>();
  private readonly autoApprovedLogs = new Map<string, AutoApprovedToolLog[]>();
  private readonly chatIdAliases = new Map<string, string>();
  private readonly turnWaiters = new Map<string, Set<TurnWaiter>>();
  private readonly inlineFileCache = new InlineFileDedupCache();
  private eventSeq = 0;

  constructor(config: CastorServerConfig, policyEngine: PolicyEngine) {
    this.config = config;
    this.policyEngine = policyEngine;
    this.chatHistory = new ChatHistoryStore(config.historyPath);
    this.queueStore = new QueueStore(config.queuePath, {
      ...(config.queueBlobDir !== undefined
        ? { blobDir: config.queueBlobDir }
        : {}),
    });
    this.turnSnapshotStore = new TurnSnapshotStore(config.snapshotPath);
    this.actualPort = config.wsPort;
    this.hydrateTurnSnapshots();
  }

  private hydrateTurnSnapshots(): void {
    for (const snapshot of this.turnSnapshotStore.list()) {
      const sanitized: TurnSnapshot = { ...snapshot };
      delete sanitized.tabId;
      this.eventSeq += 1;
      this.turns.set(sanitized.chatId, {
        seq: this.eventSeq,
        snapshot: sanitized,
      });
      if (sanitized.autoApprovedTools.length > 0) {
        this.autoApprovedLogs.set(sanitized.chatId, [
          ...sanitized.autoApprovedTools,
        ]);
      }
    }
  }

  private persistIfTerminalSnapshot(snapshot: TurnSnapshot): void {
    if (
      snapshot.state === TurnState.IDLE ||
      snapshot.state === TurnState.ERROR
    ) {
      this.turnSnapshotStore.upsert(snapshot);
    }
  }

  getPort(): number {
    return this.actualPort;
  }

  getHost(): string {
    return this.config.wsHost;
  }

  isExtensionConnected(): boolean {
    return (
      this.extensionSocket !== null &&
      this.extensionSocket.readyState === WebSocket.OPEN
    );
  }

  async start(): Promise<void> {
    if (this.wss) {
      return;
    }

    const wss = new WebSocketServer({
      host: this.config.wsHost,
      port: this.config.wsPort,
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        wss.removeListener("listening", onListening);
        try {
          wss.close();
        } catch {
          // ignore cleanup failure
        }
        reject(err);
      };

      const onListening = () => {
        wss.removeListener("error", onError);
        const addr = wss.address();
        if (addr && typeof addr === "object") {
          this.actualPort = addr.port;
        }
        resolve();
      };

      wss.once("error", onError);
      wss.once("listening", onListening);
    });

    this.wss = wss;

    wss.on("error", (err) => {
      console.error(`[castor:daemon] WebSocketServer error: ${err.message}`);
    });

    wss.on("connection", (ws) => {
      this.handleConnection(ws);
    });

    this.heartbeatTimer = setInterval(() => {
      const now = Date.now();
      for (const [ws] of this.clients) {
        if (ws.readyState === WebSocket.OPEN) {
          this.sendWire(ws, { type: "ping", timestamp: now });
        }
      }
    }, HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref();

    console.error(
      `[castor:daemon] Listening on ws://${this.config.wsHost}:${this.actualPort}`,
    );
  }

  async stop(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    for (const [id, pending] of this.pendingExtensionRpcs) {
      clearTimeout(pending.timer);
      pending.reject(
        new DaemonRpcError("DAEMON_STOPPED", "Daemon is shutting down"),
      );
      this.pendingExtensionRpcs.delete(id);
    }

    for (const [chatId, waiters] of this.turnWaiters) {
      for (const waiter of waiters) {
        waiter.reject(
          new DaemonRpcError("DAEMON_STOPPED", "Daemon is shutting down"),
        );
      }
      this.turnWaiters.delete(chatId);
    }

    for (const [ws] of this.clients) {
      try {
        ws.close(1001, "Daemon shutting down");
      } catch {
        // ignore close failure
      }
    }
    this.clients.clear();
    this.extensionSocket = null;
    this.extensionMeta = null;
    this.extensionRiskGuard = undefined;

    const wss = this.wss;
    this.wss = null;
    if (wss) {
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
    }
  }

  private sendWire(ws: WebSocket, msg: WireMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  private broadcastToClients(msg: EventMessage): void {
    for (const [ws, record] of this.clients) {
      if (
        (record.role === "proxy" || record.role === "cli") &&
        ws.readyState === WebSocket.OPEN
      ) {
        this.sendWire(ws, msg);
      }
    }
  }

  private resolveChatAlias(chatId: string): string {
    let current = chatId;
    const visited = new Set<string>();
    while (this.chatIdAliases.has(current) && !visited.has(current)) {
      visited.add(current);
      current = this.chatIdAliases.get(current)!;
    }
    return current;
  }

  private handleConnection(ws: WebSocket): void {
    const record: ClientRecord = {
      socket: ws,
      lastSeenAt: Date.now(),
    };
    this.clients.set(ws, record);

    ws.on("message", (data) => {
      let rawJson: unknown;
      try {
        rawJson = JSON.parse(rawDataToString(data));
      } catch (err) {
        console.error(
          `[castor:daemon] Invalid JSON message: ${err instanceof Error ? err.message : String(err)}`,
        );
        return;
      }

      const parsed = WireMessageSchema.safeParse(rawJson);
      if (!parsed.success) {
        console.error(
          `[castor:daemon] Invalid wire message: ${parsed.error.message}`,
        );
        return;
      }

      this.handleWireMessage(ws, record, parsed.data);
    });

    ws.on("close", () => {
      this.clients.delete(ws);
      if (ws === this.extensionSocket) {
        this.extensionSocket = null;
        this.extensionMeta = null;
        this.extensionRiskGuard = undefined;

        for (const [id, pending] of this.pendingExtensionRpcs) {
          clearTimeout(pending.timer);
          pending.reject(
            new DaemonRpcError(
              "EXTENSION_DISCONNECTED",
              "Browser extension disconnected",
            ),
          );
          this.pendingExtensionRpcs.delete(id);
        }

        this.broadcastToClients({
          type: "event",
          event: "extension_status",
          payload: { connected: false },
          timestamp: Date.now(),
        });
      }
    });

    ws.on("error", (err) => {
      console.error(`[castor:daemon] Client socket error: ${err.message}`);
    });
  }

  private handleWireMessage(
    ws: WebSocket,
    record: ClientRecord,
    msg: WireMessage,
  ): void {
    record.lastSeenAt = Date.now();

    switch (msg.type) {
      case "hello": {
        const parsedHello = HelloMessageSchema.parse(msg);
        record.role = parsedHello.role;
        record.clientId = parsedHello.clientId;
        record.version = parsedHello.version;

        if (parsedHello.role === "extension") {
          if (this.extensionSocket && this.extensionSocket !== ws) {
            try {
              this.extensionSocket.close(
                4000,
                "Replaced by new extension connection",
              );
            } catch {
              // ignore
            }
          }
          this.extensionSocket = ws;
          this.extensionMeta = {
            clientId: parsedHello.clientId,
            version: parsedHello.version,
          };
          this.extensionRiskGuard = undefined;

          this.sendWire(ws, {
            type: "hello_ack",
            clientId: parsedHello.clientId,
            serverVersion: this.config.serverVersion,
            connectedExtension: true,
            timestamp: Date.now(),
          });

          this.broadcastToClients({
            type: "event",
            event: "extension_status",
            payload: {
              connected: true,
              clientId: parsedHello.clientId,
              version: parsedHello.version,
            },
            timestamp: Date.now(),
          });
        } else {
          this.sendWire(ws, {
            type: "hello_ack",
            clientId: parsedHello.clientId,
            serverVersion: this.config.serverVersion,
            connectedExtension: this.isExtensionConnected(),
            timestamp: Date.now(),
          });
        }
        break;
      }

      case "ping": {
        this.sendWire(ws, { type: "pong", timestamp: Date.now() });
        break;
      }

      case "pong": {
        break;
      }

      case "rpc_response": {
        if (ws !== this.extensionSocket) {
          return;
        }
        const pending = this.pendingExtensionRpcs.get(msg.id);
        if (!pending) {
          return;
        }
        this.pendingExtensionRpcs.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.ok) {
          pending.resolve(msg.result);
        } else {
          const err = msg.error ?? {
            code: "EXTENSION_RPC_ERROR",
            message: `Extension RPC ${pending.method} failed`,
          };
          pending.reject(new DaemonRpcError(err.code, err.message, err.data));
        }
        break;
      }

      case "rpc_request": {
        void this.handleIncomingRpc(ws, record, msg);
        break;
      }

      case "event": {
        if (ws !== this.extensionSocket) {
          return;
        }
        this.handleExtensionEvent(msg);
        break;
      }
    }
  }

  private async handleIncomingRpc(
    ws: WebSocket,
    record: ClientRecord,
    req: RpcRequest,
  ): Promise<void> {
    const sendError = (code: string, message: string, data?: unknown) => {
      const errObj: RpcError = {
        code,
        message,
        ...(data !== undefined ? { data } : {}),
      };
      const res: RpcResponse = {
        type: "rpc_response",
        id: req.id,
        ok: false,
        error: errObj,
      };
      this.sendWire(ws, res);
    };

    const sendOk = (result: unknown) => {
      const res: RpcResponse = {
        type: "rpc_response",
        id: req.id,
        ok: true,
        result,
      };
      this.sendWire(ws, res);
    };

    try {
      switch (req.method) {
        case "daemon.evaluateApproval": {
          if (record.role !== "extension") {
            sendError(
              "UNAUTHORIZED",
              "Only extension clients may call daemon.evaluateApproval",
            );
            return;
          }
          const params = DaemonEvaluateApprovalParamsSchema.parse(req.params);
          const evaluation = this.policyEngine.evaluate({
            serverName: params.serverName,
            toolName: params.toolName,
            rawText: params.rawText,
          });
          sendOk(evaluation);
          return;
        }

        case "daemon.reportAutoApproval": {
          if (record.role !== "extension") {
            sendError(
              "UNAUTHORIZED",
              "Only extension clients may call daemon.reportAutoApproval",
            );
            return;
          }
          const params = DaemonReportAutoApprovalParamsSchema.parse(req.params);
          const canonicalChatId = this.resolveChatAlias(params.chatId);
          const existingLogs = this.autoApprovedLogs.get(canonicalChatId) ?? [];
          const mergedLogs = mergeAutoApprovedTools(existingLogs, [params.log]);
          this.autoApprovedLogs.set(canonicalChatId, mergedLogs);

          const stored = this.turns.get(canonicalChatId);
          if (stored) {
            stored.snapshot = {
              ...stored.snapshot,
              autoApprovedTools: mergeAutoApprovedTools(
                stored.snapshot.autoApprovedTools,
                [params.log],
              ),
            };
            this.persistIfTerminalSnapshot(stored.snapshot);
          }
          sendOk({ recorded: true });
          return;
        }

        case "daemon.queueGet": {
          if (record.role !== "extension") {
            sendError(
              "UNAUTHORIZED",
              "Only extension clients may call daemon.queueGet",
            );
            return;
          }
          const params = DaemonQueueGetParamsSchema.parse(req.params);
          sendOk({ queue: this.queueStore.getQueue(params.chatKey) });
          return;
        }

        case "daemon.queueSnapshot": {
          if (record.role !== "extension") {
            sendError(
              "UNAUTHORIZED",
              "Only extension clients may call daemon.queueSnapshot",
            );
            return;
          }
          DaemonQueueSnapshotParamsSchema.parse(req.params);
          sendOk({ queues: this.queueStore.snapshot() });
          return;
        }

        case "daemon.queueEnqueue": {
          if (record.role !== "extension") {
            sendError(
              "UNAUTHORIZED",
              "Only extension clients may call daemon.queueEnqueue",
            );
            return;
          }
          const params = DaemonQueueEnqueueParamsSchema.parse(req.params);
          const result = this.queueStore.enqueue(params);
          sendOk(result);
          return;
        }

        case "daemon.queueMutate": {
          if (record.role !== "extension") {
            sendError(
              "UNAUTHORIZED",
              "Only extension clients may call daemon.queueMutate",
            );
            return;
          }
          const params = DaemonQueueMutateParamsSchema.parse(req.params);
          const queue = this.queueStore.mutate(params);
          sendOk({ queue });
          return;
        }

        case "daemon.queueMigrate": {
          if (record.role !== "extension") {
            sendError(
              "UNAUTHORIZED",
              "Only extension clients may call daemon.queueMigrate",
            );
            return;
          }
          const params = DaemonQueueMigrateParamsSchema.parse(req.params);
          const result = this.queueStore.migrate(
            params.fromChatKey,
            params.toChatKey,
          );
          sendOk(result);
          return;
        }

        case "daemon.queueClaim": {
          if (record.role !== "extension") {
            sendError(
              "UNAUTHORIZED",
              "Only extension clients may call daemon.queueClaim",
            );
            return;
          }
          const params = DaemonQueueClaimParamsSchema.parse(req.params);
          const result = this.queueStore.claimNext(params.chatKey, params.tabId);
          sendOk(result);
          return;
        }

        case "daemon.queueAck": {
          if (record.role !== "extension") {
            sendError(
              "UNAUTHORIZED",
              "Only extension clients may call daemon.queueAck",
            );
            return;
          }
          const params = DaemonQueueAckParamsSchema.parse(req.params);
          const queue = this.queueStore.ackDispatched(
            params.chatKey,
            params.itemId,
          );
          sendOk({ queue });
          return;
        }

        case "daemon.queueRollback": {
          if (record.role !== "extension") {
            sendError(
              "UNAUTHORIZED",
              "Only extension clients may call daemon.queueRollback",
            );
            return;
          }
          const params = DaemonQueueRollbackParamsSchema.parse(req.params);
          const queue = this.queueStore.rollbackDispatched(params);
          sendOk({ queue });
          return;
        }

        case "daemon.queue.getAttachments": {
          if (record.role !== "extension") {
            sendError(
              "UNAUTHORIZED",
              "Only extension clients may call daemon.queue.getAttachments",
            );
            return;
          }
          const params = DaemonQueueGetAttachmentsParamsSchema.parse(req.params);
          const attachments = this.queueStore.getAttachments(
            params.chatKey,
            params.itemId,
          );
          sendOk({ attachments });
          return;
        }

        case "castor.chat": {
          const params = CastorChatParamsSchema.parse(req.params);
          const result = await this.handleCastorChat(params);
          sendOk(result);
          return;
        }

        case "castor.inspect": {
          const rawParams =
            req.params && typeof req.params === "object"
              ? (req.params as Record<string, unknown>)
              : {};
          const base = CastorInspectParamsSchema.parse(rawParams);
          const waitUntilIdleSec =
            typeof rawParams.waitUntilIdleSec === "number" &&
            Number.isFinite(rawParams.waitUntilIdleSec)
              ? rawParams.waitUntilIdleSec
              : undefined;
          const result = await this.handleCastorInspect({
            ...base,
            ...(waitUntilIdleSec !== undefined ? { waitUntilIdleSec } : {}),
          });
          sendOk(result);
          return;
        }

        case "castor.find_chats": {
          const params = CastorFindChatsParamsSchema.parse(req.params ?? {});
          const result = await this.handleCastorFindChats(params);
          sendOk(result);
          return;
        }

        case "castor.status": {
          const result = await this.handleCastorStatus();
          sendOk(result);
          return;
        }

        case "castor.debug_dump_dom": {
          const params = CastorDebugDumpDomParamsSchema.parse(req.params ?? {});
          const result = await this.handleCastorDebugDumpDom(params);
          sendOk(result);
          return;
        }

        case "castor.reload_extension": {
          const params = CastorReloadExtensionParamsSchema.parse(
            req.params ?? {},
          );
          const result = await this.handleCastorReloadExtension(params);
          sendOk(result);
          return;
        }

        default: {
          sendError(
            "METHOD_NOT_FOUND",
            `Unsupported RPC method: ${req.method}`,
          );
        }
      }
    } catch (error) {
      if (error instanceof DaemonRpcError) {
        sendError(error.code, error.message, error.data);
      } else {
        const message = error instanceof Error ? error.message : String(error);
        sendError("INTERNAL_ERROR", message);
      }
    }
  }

  private handleExtensionEvent(msg: EventMessage): void {
    if (msg.event === "extension_status") {
      const payload = ExtensionStatusPayloadSchema.parse(msg.payload);
      if (!payload.connected) {
        this.extensionRiskGuard = undefined;
      } else if (payload.riskGuard !== undefined) {
        this.extensionRiskGuard = payload.riskGuard;
      }
      this.broadcastToClients({
        type: "event",
        event: "extension_status",
        payload,
        timestamp: msg.timestamp ?? Date.now(),
      });
      return;
    }

    if (msg.event === "turn_state_changed") {
      const payload = TurnStateChangedPayloadSchema.parse(msg.payload);
      const canonicalChatId = this.resolveChatAlias(payload.snapshot.chatId);
      const existingSnapshot = this.turns.get(canonicalChatId)?.snapshot;
      const logs = this.autoApprovedLogs.get(canonicalChatId) ?? [];
      const mergedActiveModel =
        payload.snapshot.activeModel ?? existingSnapshot?.activeModel;
      const mergedSnapshot: TurnSnapshot = {
        ...payload.snapshot,
        chatId: canonicalChatId,
        ...(mergedActiveModel !== undefined
          ? { activeModel: mergedActiveModel }
          : {}),
        autoApprovedTools: mergeAutoApprovedTools(
          logs,
          payload.snapshot.autoApprovedTools,
        ),
      };
      this.autoApprovedLogs.set(canonicalChatId, mergedSnapshot.autoApprovedTools);
      this.invalidatedCaches.delete(canonicalChatId);
      this.dispatchErrorChats.delete(canonicalChatId);

      this.eventSeq += 1;
      this.turns.set(canonicalChatId, {
        snapshot: mergedSnapshot,
        seq: this.eventSeq,
      });
      this.persistIfTerminalSnapshot(mergedSnapshot);

      this.chatHistory.upsert({
        chatId: canonicalChatId,
        title: mergedSnapshot.title,
        url: mergedSnapshot.url,
        updatedAt: mergedSnapshot.updatedAt,
      });

      this.broadcastToClients({
        type: "event",
        event: "turn_state_changed",
        payload: {
          ...payload,
          snapshot: mergedSnapshot,
        },
        timestamp: msg.timestamp ?? Date.now(),
      });

      const waiters = this.turnWaiters.get(canonicalChatId);
      if (waiters && isTerminalWaitState(mergedSnapshot.state)) {
        for (const waiter of Array.from(waiters)) {
          waiters.delete(waiter);
          waiter.resolve(mergedSnapshot);
        }
        if (waiters.size === 0) {
          this.turnWaiters.delete(canonicalChatId);
        }
      }
      return;
    }

    if (msg.event === "cache_invalidated") {
      const payload = CacheInvalidatedPayloadSchema.parse(msg.payload);
      const canonicalChatId = this.resolveChatAlias(payload.chatId);
      const now = msg.timestamp ?? Date.now();
      this.invalidatedCaches.add(canonicalChatId);
      this.turnSnapshotStore.delete(canonicalChatId);

      const stored = this.turns.get(canonicalChatId);
      if (stored) {
        const clearedSnapshot: TurnSnapshot = {
          ...stored.snapshot,
          previewText: "",
        };
        delete clearedSnapshot.markdown;
        this.eventSeq += 1;
        this.turns.set(canonicalChatId, {
          seq: this.eventSeq,
          snapshot: clearedSnapshot,
        });
      }

      this.broadcastToClients({
        type: "event",
        event: "cache_invalidated",
        payload: {
          ...payload,
          chatId: canonicalChatId,
        },
        timestamp: now,
      });
      return;
    }

    if (msg.event === "chat_id_assigned") {
      const payload = ChatIdAssignedPayloadSchema.parse(msg.payload);
      const { oldChatId, chatId, tabId, url, title } = payload;
      const now = msg.timestamp ?? Date.now();

      if (oldChatId && oldChatId !== chatId && isPendingChatId(oldChatId)) {
        this.chatIdAliases.set(oldChatId, chatId);
        this.inlineFileCache.migrateChatId(oldChatId, chatId);

        const oldLogs = this.autoApprovedLogs.get(oldChatId) ?? [];
        const existingLogs = this.autoApprovedLogs.get(chatId) ?? [];
        if (oldLogs.length > 0 || existingLogs.length > 0) {
          this.autoApprovedLogs.set(
            chatId,
            mergeAutoApprovedTools(oldLogs, existingLogs),
          );
        }
        this.autoApprovedLogs.delete(oldChatId);

        if (this.invalidatedCaches.delete(oldChatId)) {
          this.invalidatedCaches.add(chatId);
        }
        if (this.dispatchErrorChats.delete(oldChatId)) {
          this.dispatchErrorChats.add(chatId);
        }

        const oldTurn = this.turns.get(oldChatId);
        if (oldTurn) {
          this.turns.delete(oldChatId);
          const migratedSnapshot: TurnSnapshot = {
            ...oldTurn.snapshot,
            chatId,
            tabId,
            url,
            ...(title ? { title } : {}),
            autoApprovedTools:
              this.autoApprovedLogs.get(chatId) ??
              oldTurn.snapshot.autoApprovedTools,
          };
          this.turns.set(chatId, {
            seq: oldTurn.seq,
            snapshot: migratedSnapshot,
          });
          this.persistIfTerminalSnapshot(migratedSnapshot);
        }

        const oldWaiters = this.turnWaiters.get(oldChatId);
        if (oldWaiters && oldWaiters.size > 0) {
          let targetWaiters = this.turnWaiters.get(chatId);
          if (!targetWaiters) {
            targetWaiters = new Set<TurnWaiter>();
            this.turnWaiters.set(chatId, targetWaiters);
          }
          for (const waiter of oldWaiters) {
            waiter.chatId = chatId;
            targetWaiters.add(waiter);
            waiter.onChatIdAssigned?.(payload);
          }
          this.turnWaiters.delete(oldChatId);
        }
      }

      this.chatHistory.upsert({
        chatId,
        ...(title !== undefined ? { title } : {}),
        url,
        updatedAt: now,
      });

      this.broadcastToClients({
        type: "event",
        event: "chat_id_assigned",
        payload,
        timestamp: now,
      });
      return;
    }

    if (msg.event === "session_observed") {
      const payload = SessionObservedPayloadSchema.parse(msg.payload);
      const canonicalChatId = this.resolveChatAlias(payload.chatId);
      const now = msg.timestamp ?? Date.now();

      const historyEntry = this.chatHistory.upsert({
        chatId: canonicalChatId,
        ...(payload.title !== undefined ? { title: payload.title } : {}),
        url: payload.url,
        updatedAt: now,
      });

      const resolvedTitle = historyEntry?.title ?? payload.title;
      const existing = this.turns.get(canonicalChatId);
      const hasWaiters = this.turnWaiters.has(canonicalChatId);

      if (
        payload.reason === "sidebar_discovered" &&
        payload.tabId === undefined
      ) {
        if (existing && resolvedTitle !== undefined) {
          existing.snapshot = {
            ...existing.snapshot,
            url: payload.url || existing.snapshot.url,
            title: resolvedTitle,
          };
          this.persistIfTerminalSnapshot(existing.snapshot);
        }
      } else if (payload.state !== undefined) {
        if (
          existing &&
          (!hasWaiters ||
            payload.reason === "discovered" ||
            payload.reason === "reconciled")
        ) {
          this.eventSeq += 1;
          const nextSnapshot: TurnSnapshot = {
            ...existing.snapshot,
            ...(payload.tabId !== undefined ? { tabId: payload.tabId } : {}),
            url: payload.url || existing.snapshot.url,
            ...(resolvedTitle !== undefined ? { title: resolvedTitle } : {}),
            state: payload.state,
            updatedAt: Math.max(existing.snapshot.updatedAt, now),
          };
          if (payload.state === TurnState.IDLE) {
            delete nextSnapshot.pendingApproval;
            delete nextSnapshot.error;
          }
          this.turns.set(canonicalChatId, {
            seq: this.eventSeq,
            snapshot: nextSnapshot,
          });
          this.persistIfTerminalSnapshot(nextSnapshot);
        } else if (!existing && payload.state !== TurnState.IDLE) {
          this.eventSeq += 1;
          const observedSnapshot: TurnSnapshot = {
            chatId: canonicalChatId,
            ...(payload.tabId !== undefined ? { tabId: payload.tabId } : {}),
            url: payload.url,
            ...(resolvedTitle !== undefined ? { title: resolvedTitle } : {}),
            state: payload.state,
            previewText: "",
            autoApprovedTools:
              this.autoApprovedLogs.get(canonicalChatId) ?? [],
            updatedAt: now,
          };
          this.turns.set(canonicalChatId, {
            seq: this.eventSeq,
            snapshot: observedSnapshot,
          });
          this.persistIfTerminalSnapshot(observedSnapshot);
        }
      } else if (existing && resolvedTitle !== undefined) {
        existing.snapshot = {
          ...existing.snapshot,
          ...(payload.tabId !== undefined ? { tabId: payload.tabId } : {}),
          url: payload.url || existing.snapshot.url,
          title: resolvedTitle,
        };
        this.persistIfTerminalSnapshot(existing.snapshot);
      }

      this.broadcastToClients({
        type: "event",
        event: "session_observed",
        payload: {
          ...payload,
          chatId: canonicalChatId,
          ...(resolvedTitle !== undefined ? { title: resolvedTitle } : {}),
        },
        timestamp: now,
      });
      return;
    }

    this.broadcastToClients(msg);
  }

  private async sendExtensionRpc<TResult>(
    method: RpcMethod,
    params: unknown,
    timeoutMs = 30000,
  ): Promise<TResult> {
    const ext = this.extensionSocket;
    if (!ext || ext.readyState !== WebSocket.OPEN) {
      throw new DaemonRpcError(
        "EXTENSION_NOT_CONNECTED",
        "Chrome extension is not connected to Castor daemon",
      );
    }

    const id = randomUUID();
    return new Promise<TResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingExtensionRpcs.delete(id);
        reject(
          new DaemonRpcError(
            "EXTENSION_RPC_TIMEOUT",
            `Extension RPC ${method} timed out after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);

      this.pendingExtensionRpcs.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      this.sendWire(ext, {
        type: "rpc_request",
        id,
        method,
        params,
      });
    });
  }

  private waitForTerminalTurn(
    initialChatId: string,
    seqAfter: number,
    timeoutMs: number,
    onChatIdAssigned?: (payload: ChatIdAssignedPayload) => void,
  ): Promise<{ snapshot: TurnSnapshot | null; timedOut: boolean }> {
    const canonical = this.resolveChatAlias(initialChatId);
    const existing = this.turns.get(canonical);
    if (
      existing &&
      existing.seq > seqAfter &&
      isTerminalWaitState(existing.snapshot.state)
    ) {
      return Promise.resolve({ snapshot: existing.snapshot, timedOut: false });
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const waiter: TurnWaiter = {
        chatId: canonical,
        onChatIdAssigned,
        resolve: (snapshot) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve({ snapshot, timedOut: false });
        },
        reject: (err) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          reject(err);
        },
      };

      let set = this.turnWaiters.get(canonical);
      if (!set) {
        set = new Set<TurnWaiter>();
        this.turnWaiters.set(canonical, set);
      }
      set.add(waiter);

      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        const currentSet = this.turnWaiters.get(waiter.chatId);
        if (currentSet) {
          currentSet.delete(waiter);
          if (currentSet.size === 0) {
            this.turnWaiters.delete(waiter.chatId);
          }
        }
        resolve({
          snapshot: this.turns.get(waiter.chatId)?.snapshot ?? null,
          timedOut: true,
        });
      }, timeoutMs);
    });
  }

  private prepareChatInputs(
    parsed: CastorChatParams,
    dedupChatId: string | undefined,
  ): {
    effectivePrompt: string;
    encodedAttachments?: EncodedAttachment[];
    attachedFiles?: string[];
    inlineFileSummaries?: InlineFileSummary[];
    preparedInline?: PreparedInlineFiles;
  } {
    let encodedAttachments: EncodedAttachment[] | undefined;
    let attachedFiles: string[] | undefined;
    if (parsed.attachments && parsed.attachments.length > 0) {
      try {
        const loaded = loadAndValidateAttachments(parsed.attachments, {
          allowedRoots: this.config.attachmentAllowedRoots,
        });
        encodedAttachments = loaded.encoded;
        attachedFiles = loaded.displayNames;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new DaemonRpcError("INVALID_ATTACHMENT", message);
      }
    }

    let preparedInline: PreparedInlineFiles | undefined;
    if (parsed.inlineFiles && parsed.inlineFiles.length > 0) {
      try {
        preparedInline = this.inlineFileCache.prepare(
          dedupChatId,
          parsed.inlineFiles,
          { allowedRoots: this.config.attachmentAllowedRoots },
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new DaemonRpcError("INVALID_INLINE_FILE", message);
      }
    }

    const effectivePrompt =
      preparedInline && preparedInline.contextBlock.length > 0
        ? `${preparedInline.contextBlock}\n\n${parsed.prompt}`
        : parsed.prompt;
    const inlineFileSummaries =
      preparedInline && preparedInline.summaries.length > 0
        ? preparedInline.summaries
        : undefined;

    return {
      effectivePrompt,
      ...(encodedAttachments ? { encodedAttachments } : {}),
      ...(attachedFiles ? { attachedFiles } : {}),
      ...(inlineFileSummaries ? { inlineFileSummaries } : {}),
      ...(preparedInline ? { preparedInline } : {}),
    };
  }

  private resolveAdaptiveChatTimeoutMs(
    baseTimeoutMs: number,
    parsed: CastorChatParams,
    sendResActiveModel: string | undefined,
    existingActiveModel: string | undefined,
  ): number {
    const effectiveModel =
      sendResActiveModel ?? parsed.model ?? existingActiveModel;
    if (!parsed.timeoutExplicit && isThinkingOrDeepModel(effectiveModel)) {
      return Math.max(
        baseTimeoutMs,
        THINKING_MODEL_DEFAULT_TIMEOUT_SEC * 1000,
      );
    }
    return baseTimeoutMs;
  }

  async handleCastorChat(params: CastorChatParams): Promise<CastorChatResult> {
    const parsed = CastorChatParamsSchema.parse(params);
    const baseTimeoutMs =
      parsed.timeoutMs ?? this.config.defaultWaitTimeoutSec * 1000;
    const waitForCompletion = parsed.waitForCompletion ?? true;
    const accountIndex =
      parsed.accountIndex ?? this.config.defaultAccountIndex;
    const ephemeral = parsed.ephemeral;
    const requestedChatId =
      parsed.chatId && !parsed.newChat
        ? this.resolveChatAlias(parsed.chatId)
        : undefined;

    const {
      effectivePrompt,
      encodedAttachments,
      attachedFiles,
      inlineFileSummaries,
      preparedInline,
    } = this.prepareChatInputs(parsed, requestedChatId);

    if (!waitForCompletion && requestedChatId) {
      if (!this.isExtensionConnected()) {
        throw new DaemonRpcError(
          "EXTENSION_NOT_CONNECTED",
          "Chrome extension is not connected to Castor daemon",
        );
      }

      const now = Date.now();
      const existing = this.turns.get(requestedChatId)?.snapshot;
      const logs = this.autoApprovedLogs.get(requestedChatId) ?? [];
      const mergedLogs = mergeAutoApprovedTools(
        logs,
        existing?.autoApprovedTools ?? [],
      );
      const resolvedUrl =
        existing?.url ?? `https://gemini.google.com/app/${requestedChatId}`;
      const historyEntry = this.chatHistory.upsert({
        chatId: requestedChatId,
        title: existing?.title,
        url: resolvedUrl,
        updatedAt: now,
        lastPromptPreview: parsed.prompt.slice(0, 80),
      });
      const resolvedTitle = historyEntry?.title ?? existing?.title;
      const initialActiveModel = parsed.model ?? existing?.activeModel;

      this.invalidatedCaches.delete(requestedChatId);
      this.dispatchErrorChats.delete(requestedChatId);

      const dispatchingSnapshot: TurnSnapshot = {
        chatId: requestedChatId,
        ...(existing?.tabId !== undefined ? { tabId: existing.tabId } : {}),
        url: resolvedUrl,
        ...(resolvedTitle !== undefined ? { title: resolvedTitle } : {}),
        ...(initialActiveModel !== undefined
          ? { activeModel: initialActiveModel }
          : {}),
        state: TurnState.DISPATCHING,
        previewText: "",
        autoApprovedTools: mergedLogs,
        updatedAt: now,
      };
      this.eventSeq += 1;
      this.turns.set(requestedChatId, {
        seq: this.eventSeq,
        snapshot: dispatchingSnapshot,
      });

      this.broadcastToClients({
        type: "event",
        event: "turn_state_changed",
        payload: {
          snapshot: dispatchingSnapshot,
          ...(existing?.state !== undefined
            ? { previousState: existing.state }
            : {}),
        },
        timestamp: now,
      });

      void this.mutex.runExclusive(requestedChatId, async () => {
        try {
          const sendRes = await this.sendExtensionRpc<ExtSendPromptResult>(
            "ext.sendPrompt",
            {
              prompt: effectivePrompt,
              chatId: requestedChatId,
              ...(accountIndex !== undefined ? { accountIndex } : {}),
              ...(ephemeral !== undefined ? { ephemeral } : {}),
              ...(encodedAttachments && encodedAttachments.length > 0
                ? { attachments: encodedAttachments }
                : {}),
              ...(parsed.model !== undefined ? { model: parsed.model } : {}),
              asyncDispatch: true,
            },
            Math.min(baseTimeoutMs, 35000),
          );
          if (!sendRes.accepted) {
            throw new DaemonRpcError(
              "PROMPT_REJECTED",
              "Extension did not accept prompt",
            );
          }
          const canonical = this.resolveChatAlias(sendRes.chatId);
          preparedInline?.commit(canonical);
          const currentTurn = this.turns.get(canonical);
          const nextActiveModel =
            sendRes.activeModel ?? currentTurn?.snapshot.activeModel;
          if (
            currentTurn &&
            (sendRes.tabId !== undefined ||
              sendRes.url ||
              nextActiveModel !== undefined)
          ) {
            this.turns.set(canonical, {
              seq: currentTurn.seq,
              snapshot: {
                ...currentTurn.snapshot,
                ...(sendRes.tabId !== undefined ? { tabId: sendRes.tabId } : {}),
                ...(sendRes.url ? { url: sendRes.url } : {}),
                ...(nextActiveModel !== undefined
                  ? { activeModel: nextActiveModel }
                  : {}),
              },
            });
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.dispatchErrorChats.add(requestedChatId);
          const currentTurn = this.turns.get(requestedChatId)?.snapshot;
          const prevState = currentTurn?.state;
          const errorSnapshot: TurnSnapshot = {
            chatId: requestedChatId,
            ...(currentTurn?.tabId !== undefined
              ? { tabId: currentTurn.tabId }
              : {}),
            url: currentTurn?.url ?? resolvedUrl,
            ...(currentTurn?.title !== undefined
              ? { title: currentTurn.title }
              : {}),
            state: TurnState.ERROR,
            previewText: currentTurn?.previewText ?? "",
            autoApprovedTools:
              this.autoApprovedLogs.get(requestedChatId) ??
              currentTurn?.autoApprovedTools ??
              [],
            error: message,
            updatedAt: Date.now(),
          };
          this.eventSeq += 1;
          this.turns.set(requestedChatId, {
            seq: this.eventSeq,
            snapshot: errorSnapshot,
          });
          this.persistIfTerminalSnapshot(errorSnapshot);
          this.broadcastToClients({
            type: "event",
            event: "turn_state_changed",
            payload: {
              snapshot: errorSnapshot,
              ...(prevState !== undefined ? { previousState: prevState } : {}),
            },
            timestamp: Date.now(),
          });
          const waiters = this.turnWaiters.get(requestedChatId);
          if (waiters) {
            for (const waiter of Array.from(waiters)) {
              waiters.delete(waiter);
              waiter.resolve(errorSnapshot);
            }
            if (waiters.size === 0) {
              this.turnWaiters.delete(requestedChatId);
            }
          }
        }
      });

      return {
        chatId: requestedChatId,
        ...(dispatchingSnapshot.tabId !== undefined
          ? { tabId: dispatchingSnapshot.tabId }
          : {}),
        url: resolvedUrl,
        ...(resolvedTitle !== undefined ? { title: resolvedTitle } : {}),
        ...(initialActiveModel !== undefined
          ? { activeModel: initialActiveModel }
          : {}),
        ...(attachedFiles ? { attachedFiles } : {}),
        ...(inlineFileSummaries ? { inlineFileSummaries } : {}),
        state: TurnState.DISPATCHING,
        previewText: "",
        autoApprovedTools: mergedLogs,
        updatedAt: now,
      };
    }

    const initialMutexKey =
      parsed.chatId && !parsed.newChat ? parsed.chatId : NEW_CHAT_MUTEX_KEY;

    return this.mutex.runExclusive(initialMutexKey, async (lease) => {
      const seqBeforeSend = this.eventSeq;
      const sendRes = await this.sendExtensionRpc<ExtSendPromptResult>(
        "ext.sendPrompt",
        {
          prompt: effectivePrompt,
          ...(parsed.chatId !== undefined ? { chatId: parsed.chatId } : {}),
          ...(parsed.newChat !== undefined ? { newChat: parsed.newChat } : {}),
          ...(accountIndex !== undefined ? { accountIndex } : {}),
          ...(ephemeral !== undefined ? { ephemeral } : {}),
          ...(encodedAttachments && encodedAttachments.length > 0
            ? { attachments: encodedAttachments }
            : {}),
          ...(parsed.model !== undefined ? { model: parsed.model } : {}),
        },
        Math.min(baseTimeoutMs, 35000),
      );

      if (!sendRes.accepted) {
        throw new DaemonRpcError(
          "PROMPT_REJECTED",
          "Extension did not accept prompt",
        );
      }

      let currentChatId = this.resolveChatAlias(sendRes.chatId);
      let currentTabId: number | undefined = sendRes.tabId;
      let currentUrl = sendRes.url;

      preparedInline?.commit(currentChatId);

      if (lease.key() !== currentChatId) {
        lease.rekey(currentChatId);
      }

      this.invalidatedCaches.delete(currentChatId);
      this.dispatchErrorChats.delete(currentChatId);

      const existingTurnBeforeWait = this.turns.get(currentChatId)?.snapshot;
      const effectiveTimeoutMs = this.resolveAdaptiveChatTimeoutMs(
        baseTimeoutMs,
        parsed,
        sendRes.activeModel,
        existingTurnBeforeWait?.activeModel,
      );

      if (!waitForCompletion) {
        const cachedTurn = this.turns.get(currentChatId);
        const cached = cachedTurn?.snapshot;
        const logs = this.autoApprovedLogs.get(currentChatId) ?? [];
        const mergedLogs = mergeAutoApprovedTools(
          logs,
          cached?.autoApprovedTools ?? [],
        );
        const isFreshNonIdle =
          cachedTurn !== undefined &&
          cachedTurn.seq > seqBeforeSend &&
          cachedTurn.snapshot.state !== TurnState.IDLE;
        const nextState: TurnStateType = isFreshNonIdle
          ? cachedTurn.snapshot.state
          : TurnState.DISPATCHING;
        const resolvedUrl = cached?.url || currentUrl;
        const resolvedUpdatedAt = isFreshNonIdle
          ? cachedTurn.snapshot.updatedAt
          : Date.now();
        const historyEntry = this.chatHistory.upsert({
          chatId: currentChatId,
          title: cached?.title,
          url: resolvedUrl,
          updatedAt: resolvedUpdatedAt,
          lastPromptPreview: parsed.prompt.slice(0, 80),
        });
        const resolvedTitle = historyEntry?.title ?? cached?.title;
        const resolvedActiveModel =
          sendRes.activeModel ?? cached?.activeModel ?? parsed.model;

        const nextSnapshot: TurnSnapshot = {
          chatId: currentChatId,
          ...(currentTabId !== undefined
            ? { tabId: currentTabId }
            : cached?.tabId !== undefined
              ? { tabId: cached.tabId }
              : {}),
          url: resolvedUrl,
          ...(resolvedTitle !== undefined ? { title: resolvedTitle } : {}),
          ...(resolvedActiveModel !== undefined
            ? { activeModel: resolvedActiveModel }
            : {}),
          state: nextState,
          previewText: isFreshNonIdle ? cachedTurn.snapshot.previewText : "",
          ...(isFreshNonIdle && cachedTurn.snapshot.pendingApproval
            ? { pendingApproval: cachedTurn.snapshot.pendingApproval }
            : {}),
          autoApprovedTools: mergedLogs,
          ...(isFreshNonIdle && cachedTurn.snapshot.error
            ? { error: cachedTurn.snapshot.error }
            : {}),
          updatedAt: resolvedUpdatedAt,
        };

        if (!isFreshNonIdle) {
          this.eventSeq += 1;
          this.turns.set(currentChatId, {
            seq: this.eventSeq,
            snapshot: nextSnapshot,
          });
          this.broadcastToClients({
            type: "event",
            event: "turn_state_changed",
            payload: {
              snapshot: nextSnapshot,
              ...(cached?.state !== undefined
                ? { previousState: cached.state }
                : {}),
            },
            timestamp: resolvedUpdatedAt,
          });
        }

        return {
          chatId: currentChatId,
          ...(nextSnapshot.tabId !== undefined
            ? { tabId: nextSnapshot.tabId }
            : {}),
          url: resolvedUrl,
          ...(resolvedTitle !== undefined ? { title: resolvedTitle } : {}),
          ...(resolvedActiveModel !== undefined
            ? { activeModel: resolvedActiveModel }
            : {}),
          ...(sendRes.modelSwitched !== undefined
            ? { modelSwitched: sendRes.modelSwitched }
            : {}),
          ...(attachedFiles ? { attachedFiles } : {}),
          ...(inlineFileSummaries ? { inlineFileSummaries } : {}),
          state: nextState,
          previewText: nextSnapshot.previewText,
          ...(nextSnapshot.pendingApproval
            ? { pendingApproval: nextSnapshot.pendingApproval }
            : {}),
          autoApprovedTools: mergedLogs,
          ...(nextSnapshot.error ? { error: nextSnapshot.error } : {}),
          updatedAt: resolvedUpdatedAt,
        };
      }

      const waitOutcome = await this.waitForTerminalTurn(
        currentChatId,
        seqBeforeSend,
        effectiveTimeoutMs,
        (assigned) => {
          currentChatId = assigned.chatId;
          currentTabId = assigned.tabId;
          currentUrl = assigned.url;
          lease.rekey(assigned.chatId);
        },
      );

      currentChatId = this.resolveChatAlias(currentChatId);
      let finalSnapshot = waitOutcome.snapshot;

      if (waitOutcome.timedOut || !finalSnapshot) {
        try {
          const inspected = await this.sendExtensionRpc<ExtInspectTurnResult>(
            "ext.inspectTurn",
            {
              chatId: currentChatId,
              tabId: currentTabId,
              includeMarkdown: false,
            },
            5000,
          );
          const logs = this.autoApprovedLogs.get(currentChatId) ?? [];
          finalSnapshot = {
            ...inspected,
            chatId: this.resolveChatAlias(inspected.chatId),
            autoApprovedTools: mergeAutoApprovedTools(
              logs,
              inspected.autoApprovedTools,
            ),
          };
        } catch {
          // Keep cached/fallback snapshot
        }
      }

      if (!finalSnapshot) {
        const logs = this.autoApprovedLogs.get(currentChatId) ?? [];
        finalSnapshot = {
          chatId: currentChatId,
          tabId: currentTabId,
          url: currentUrl,
          state: TurnState.STREAMING,
          previewText: "",
          autoApprovedTools: logs,
          updatedAt: Date.now(),
        };
      }

      const logs = this.autoApprovedLogs.get(currentChatId) ?? [];
      const autoApprovedTools = mergeAutoApprovedTools(
        logs,
        finalSnapshot.autoApprovedTools,
      );

      const resolvedTabId = finalSnapshot.tabId ?? currentTabId;
      let markdown = finalSnapshot.markdown;
      let releaseHandled = false;
      if (finalSnapshot.state === TurnState.IDLE) {
        try {
          const extracted =
            await this.sendExtensionRpc<ExtExtractMarkdownResult>(
              "ext.extractMarkdown",
              {
                chatId: currentChatId,
                ...(resolvedTabId !== undefined ? { tabId: resolvedTabId } : {}),
                ...(ephemeral !== undefined
                  ? { releaseIfEphemeral: ephemeral }
                  : {}),
              },
              10000,
            );
          if (extracted.markdown.length > 0 || markdown === undefined) {
            markdown = extracted.markdown;
          }
          if (ephemeral) {
            releaseHandled = true;
          }
        } catch (err) {
          console.error(
            `[castor:daemon] extractMarkdown fallback for ${currentChatId}: ${err instanceof Error ? err.message : String(err)}`,
          );
          if (markdown === undefined && finalSnapshot.previewText.length > 0) {
            markdown = finalSnapshot.previewText;
          }
        }

        if (ephemeral && !releaseHandled) {
          try {
            await this.sendExtensionRpc<ExtReleaseTabResult>(
              "ext.releaseTab",
              {
                chatId: currentChatId,
                ...(resolvedTabId !== undefined ? { tabId: resolvedTabId } : {}),
                onlyIfEphemeral: true,
              },
              5000,
            );
          } catch {
            // Best-effort tab release
          }
        }
      }

      const resolvedUrl = finalSnapshot.url || currentUrl;
      const historyEntry = this.chatHistory.upsert({
        chatId: currentChatId,
        title: finalSnapshot.title,
        url: resolvedUrl,
        updatedAt: finalSnapshot.updatedAt,
        lastPromptPreview: parsed.prompt.slice(0, 80),
      });
      const resolvedTitle = historyEntry?.title ?? finalSnapshot.title;
      const resolvedActiveModel =
        finalSnapshot.activeModel ??
        sendRes.activeModel ??
        existingTurnBeforeWait?.activeModel ??
        parsed.model;

      const updatedCachedSnapshot: TurnSnapshot = {
        ...finalSnapshot,
        chatId: currentChatId,
        url: resolvedUrl,
        ...(resolvedTitle !== undefined ? { title: resolvedTitle } : {}),
        ...(resolvedActiveModel !== undefined
          ? { activeModel: resolvedActiveModel }
          : {}),
        ...(markdown !== undefined ? { markdown } : {}),
        autoApprovedTools,
      };
      if (ephemeral && finalSnapshot.state === TurnState.IDLE) {
        delete updatedCachedSnapshot.tabId;
      } else if (resolvedTabId !== undefined) {
        updatedCachedSnapshot.tabId = resolvedTabId;
      }

      this.invalidatedCaches.delete(currentChatId);
      this.dispatchErrorChats.delete(currentChatId);
      this.eventSeq += 1;
      this.turns.set(currentChatId, {
        seq: this.eventSeq,
        snapshot: updatedCachedSnapshot,
      });
      this.persistIfTerminalSnapshot(updatedCachedSnapshot);

      return {
        chatId: currentChatId,
        ...(resolvedTabId !== undefined ? { tabId: resolvedTabId } : {}),
        url: resolvedUrl,
        ...(resolvedTitle !== undefined ? { title: resolvedTitle } : {}),
        ...(resolvedActiveModel !== undefined
          ? { activeModel: resolvedActiveModel }
          : {}),
        ...(sendRes.modelSwitched !== undefined
          ? { modelSwitched: sendRes.modelSwitched }
          : {}),
        ...(attachedFiles ? { attachedFiles } : {}),
        ...(inlineFileSummaries ? { inlineFileSummaries } : {}),
        state: finalSnapshot.state,
        previewText: finalSnapshot.previewText,
        ...(markdown !== undefined ? { markdown } : {}),
        ...(finalSnapshot.pendingApproval
          ? { pendingApproval: finalSnapshot.pendingApproval }
          : {}),
        autoApprovedTools,
        ...(finalSnapshot.error ? { error: finalSnapshot.error } : {}),
        updatedAt: finalSnapshot.updatedAt,
      };
    });
  }

  async handleCastorInspect(
    params: CastorInspectParams & { waitUntilIdleSec?: number },
  ): Promise<CastorInspectResult> {
    const parsed = CastorInspectParamsSchema.parse(params);
    const includeMarkdown = parsed.includeMarkdown ?? true;
    const forceRefresh = parsed.forceRefresh ?? false;
    const waitUntilIdleSec = params.waitUntilIdleSec ?? 0;

    const targetChatId = parsed.chatId
      ? this.resolveChatAlias(parsed.chatId)
      : undefined;

    const cachedTurn = targetChatId ? this.turns.get(targetChatId) : undefined;
    const cached = cachedTurn?.snapshot;
    const isInvalidated = targetChatId
      ? this.invalidatedCaches.has(targetChatId)
      : false;
    const hasUsableIdleCache =
      cached !== undefined &&
      cached.state === TurnState.IDLE &&
      !isInvalidated &&
      Boolean(cached.markdown || cached.previewText);
    const hasDispatchErrorCache =
      targetChatId !== undefined &&
      cached !== undefined &&
      cached.state === TurnState.ERROR &&
      (cached.tabId === undefined || this.dispatchErrorChats.has(targetChatId));

    if (!forceRefresh && targetChatId) {
      if (hasDispatchErrorCache) {
        return { ...cached, fromCache: true };
      }
      if (!this.isExtensionConnected() && hasUsableIdleCache) {
        return { ...cached, fromCache: true };
      }
      if (hasUsableIdleCache && cached.tabId === undefined) {
        return { ...cached, fromCache: true };
      }
    }

    if (waitUntilIdleSec > 0 && targetChatId) {
      let current: TurnSnapshot | undefined;
      try {
        current = await this.sendExtensionRpc<ExtInspectTurnResult>(
          "ext.inspectTurn",
          {
            chatId: targetChatId,
            ...(parsed.tabId !== undefined ? { tabId: parsed.tabId } : {}),
            includeMarkdown: false,
            ...(forceRefresh ? { forceRefresh: true } : {}),
          },
          5000,
        );
      } catch {
        current = this.turns.get(targetChatId)?.snapshot;
      }

      if (!current || !isTerminalWaitState(current.state)) {
        const seqNow = this.eventSeq;
        await this.waitForTerminalTurn(
          targetChatId,
          seqNow,
          Math.round(waitUntilIdleSec * 1000),
        );
      }
    }

    const latestCachedTurn = targetChatId
      ? this.turns.get(targetChatId)
      : undefined;
    const latestCached = latestCachedTurn?.snapshot;
    const latestIsInvalidated = targetChatId
      ? this.invalidatedCaches.has(targetChatId)
      : false;
    const latestHasUsableIdleCache =
      latestCached !== undefined &&
      latestCached.state === TurnState.IDLE &&
      !latestIsInvalidated &&
      Boolean(latestCached.markdown || latestCached.previewText);
    const latestHasDispatchErrorCache =
      targetChatId !== undefined &&
      latestCached !== undefined &&
      latestCached.state === TurnState.ERROR &&
      (latestCached.tabId === undefined ||
        this.dispatchErrorChats.has(targetChatId));

    if (!forceRefresh && latestHasDispatchErrorCache && latestCached) {
      return { ...latestCached, fromCache: true };
    }

    let inspected: ExtInspectTurnResult;
    try {
      inspected = await this.sendExtensionRpc<ExtInspectTurnResult>(
        "ext.inspectTurn",
        {
          ...(targetChatId !== undefined ? { chatId: targetChatId } : {}),
          ...(parsed.tabId !== undefined ? { tabId: parsed.tabId } : {}),
          includeMarkdown,
          ...(forceRefresh ? { forceRefresh: true } : {}),
        },
        forceRefresh ? 25000 : 15000,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isTabNotFound =
        /no open gemini tab/i.test(msg) ||
        /tab.*(not found|closed)/i.test(msg) ||
        (err instanceof DaemonRpcError &&
          (err.code === "TAB_NOT_FOUND" ||
            err.code === "EXTENSION_NOT_CONNECTED" ||
            err.code === "EXTENSION_DISCONNECTED"));

      if (!forceRefresh && isTabNotFound && latestCached && targetChatId) {
        if (latestHasUsableIdleCache) {
          if (latestCached.tabId !== undefined) {
            const cleaned: TurnSnapshot = { ...latestCached };
            delete cleaned.tabId;
            this.turns.set(targetChatId, {
              seq: latestCachedTurn!.seq,
              snapshot: cleaned,
            });
            return { ...cleaned, fromCache: true };
          }
          return { ...latestCached, fromCache: true };
        }
        if (
          latestCached.state === TurnState.ERROR ||
          latestCached.state === TurnState.DISPATCHING
        ) {
          return { ...latestCached, fromCache: true };
        }
      }
      throw err;
    }

    const canonical = this.resolveChatAlias(inspected.chatId);
    const logs = this.autoApprovedLogs.get(canonical) ?? [];
    const mergedActiveModel =
      inspected.activeModel ?? latestCached?.activeModel;
    const merged: TurnSnapshot = {
      ...inspected,
      chatId: canonical,
      ...(mergedActiveModel !== undefined
        ? { activeModel: mergedActiveModel }
        : {}),
      autoApprovedTools: mergeAutoApprovedTools(
        logs,
        inspected.autoApprovedTools,
      ),
    };

    if (
      merged.state === TurnState.IDLE &&
      includeMarkdown &&
      merged.markdown === undefined
    ) {
      try {
        const extracted =
          await this.sendExtensionRpc<ExtExtractMarkdownResult>(
            "ext.extractMarkdown",
            {
              chatId: canonical,
              tabId: merged.tabId ?? parsed.tabId,
            },
            10000,
          );
        merged.markdown = extracted.markdown;
      } catch {
        // Ignore if extractMarkdown isn't available
      }
    }

    this.invalidatedCaches.delete(canonical);
    this.dispatchErrorChats.delete(canonical);
    this.eventSeq += 1;
    this.turns.set(canonical, { snapshot: merged, seq: this.eventSeq });
    const historyEntry = this.chatHistory.upsert({
      chatId: canonical,
      title: merged.title,
      url: merged.url,
      updatedAt: merged.updatedAt,
    });
    if (historyEntry?.title !== undefined) {
      merged.title = historyEntry.title;
    }
    this.persistIfTerminalSnapshot(merged);
    return { ...merged, fromCache: false };
  }

  private enrichChatSummaries(chats: ChatSummary[]): ChatSummary[] {
    return chats.map((chat) => {
      const canonical = this.resolveChatAlias(chat.chatId);
      const storedTurn = this.turns.get(canonical);
      const stored = storedTurn?.snapshot;
      const isInvalidated = this.invalidatedCaches.has(canonical);

      if (
        chat.isOpenTab === false &&
        stored &&
        stored.tabId !== undefined &&
        stored.state === TurnState.IDLE
      ) {
        const cleaned: TurnSnapshot = { ...stored };
        delete cleaned.tabId;
        this.turns.set(canonical, {
          seq: storedTurn.seq,
          snapshot: cleaned,
        });
      }

      const currentStored = this.turns.get(canonical)?.snapshot;
      const hasOpenTab =
        chat.isOpenTab === true ||
        chat.tabId !== undefined ||
        (currentStored?.tabId !== undefined && chat.isOpenTab !== false);

      let status: ChatSummaryStatus;
      if (hasOpenTab) {
        status = currentStored?.state ?? TurnState.IDLE;
      } else if (
        currentStored &&
        currentStored.state === TurnState.IDLE &&
        !isInvalidated &&
        Boolean(currentStored.markdown || currentStored.previewText)
      ) {
        status = "closed_cached";
      } else {
        status = "cloud_only";
      }

      return {
        ...chat,
        ...(currentStored?.tabId !== undefined &&
        chat.tabId === undefined &&
        chat.isOpenTab !== false
          ? { tabId: currentStored.tabId }
          : {}),
        status,
      };
    });
  }

  async handleCastorFindChats(
    params: CastorFindChatsParams,
  ): Promise<CastorFindChatsResult> {
    const parsed = CastorFindChatsParamsSchema.parse(params);
    const limit = parsed.limit ?? 20;
    const syncCloud = parsed.syncCloud ?? true;
    const accountIndex =
      parsed.accountIndex ?? this.config.defaultAccountIndex;

    if (!this.isExtensionConnected()) {
      return {
        chats: this.enrichChatSummaries(
          this.chatHistory.find(parsed.query, limit),
        ),
        source: "cache",
      };
    }

    try {
      const result = await this.sendExtensionRpc<ExtFindChatsResult>(
        "ext.findChats",
        {
          ...(parsed.query !== undefined ? { query: parsed.query } : {}),
          ...(accountIndex !== undefined ? { accountIndex } : {}),
          ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
          syncCloud,
        },
        15000,
      );
      if (result.chats.length > 0) {
        this.chatHistory.upsertMany(
          result.chats.map((chat) => ({
            chatId: chat.chatId,
            title: chat.title,
            url: chat.url,
            ...(chat.snippet ? { lastPromptPreview: chat.snippet } : {}),
          })),
        );
      }

      const merged: ChatSummary[] = [];
      const seen = new Set<string>();
      for (const chat of result.chats) {
        const canonical = this.resolveChatAlias(chat.chatId);
        if (!seen.has(canonical)) {
          seen.add(canonical);
          merged.push({ ...chat, chatId: canonical });
        }
      }
      if (merged.length < limit) {
        for (const cached of this.chatHistory.find(parsed.query, limit)) {
          const canonical = this.resolveChatAlias(cached.chatId);
          if (!seen.has(canonical)) {
            seen.add(canonical);
            merged.push(cached);
            if (merged.length >= limit) {
              break;
            }
          }
        }
      }

      return {
        ...result,
        chats: this.enrichChatSummaries(merged.slice(0, limit)),
      };
    } catch (err) {
      if (
        err instanceof DaemonRpcError &&
        (err.code === "EXTENSION_NOT_CONNECTED" ||
          err.code === "EXTENSION_DISCONNECTED")
      ) {
        return {
          chats: this.enrichChatSummaries(
            this.chatHistory.find(parsed.query, limit),
          ),
          source: "cache",
        };
      }
      throw err;
    }
  }

  private getProjectedExtensionRiskGuard(
    now = Date.now(),
  ): RiskGuardSnapshot | undefined {
    const cached = this.extensionRiskGuard;
    if (!cached) {
      return undefined;
    }
    if (cached.state === "open" && cached.cooldownUntil !== undefined) {
      const remainingMs = Math.max(0, Math.round(cached.cooldownUntil - now));
      if (remainingMs === 0) {
        return {
          ...cached,
          state: "half_open",
          remainingMs: 0,
        };
      }
      return {
        ...cached,
        remainingMs,
      };
    }
    return cached;
  }

  async handleCastorStatus(): Promise<CastorStatusResult> {
    const projectedRiskGuard = this.getProjectedExtensionRiskGuard();
    return {
      daemonVersion: this.config.serverVersion,
      wsHost: this.config.wsHost,
      wsPort: this.actualPort,
      extensionConnected: this.isExtensionConnected(),
      ...(this.extensionMeta?.clientId
        ? { extensionClientId: this.extensionMeta.clientId }
        : {}),
      ...(this.extensionMeta?.version
        ? { extensionVersion: this.extensionMeta.version }
        : {}),
      activeTurns: Array.from(this.turns.values()).map((t) => t.snapshot),
      recentChats: this.chatHistory.list(),
      policyVersion: this.policyEngine.getVersion(),
      uptimeMs: Date.now() - this.startedAt,
      ...(projectedRiskGuard ? { riskGuard: projectedRiskGuard } : {}),
    };
  }

  async handleCastorDebugDumpDom(
    params: CastorDebugDumpDomParams,
  ): Promise<CastorDebugDumpDomResult> {
    const parsed = CastorDebugDumpDomParamsSchema.parse(params);
    const timeoutMs = parsed.url ? 25000 : 15000;
    return this.sendExtensionRpc<ExtDebugDumpDomResult>(
      "ext.debugDumpDom",
      parsed,
      timeoutMs,
    );
  }

  async handleCastorReloadExtension(
    params?: CastorReloadExtensionParams,
  ): Promise<CastorReloadExtensionResult> {
    const parsed = CastorReloadExtensionParamsSchema.parse(params) ?? {};
    const extensionClientId = this.extensionMeta?.clientId;
    const extensionVersion = this.extensionMeta?.version;
    const extRes = await this.sendExtensionRpc<ExtReloadExtensionResult>(
      "ext.reloadExtension",
      parsed,
      10000,
    );
    return {
      reloading: extRes.reloading,
      delayMs: extRes.delayMs,
      ...(extensionClientId ? { extensionClientId } : {}),
      ...(extensionVersion ? { extensionVersion } : {}),
    };
  }
}
