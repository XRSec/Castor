import { randomUUID } from "node:crypto";
import { WebSocket, type RawData } from "ws";
import {
  THINKING_MODEL_DEFAULT_TIMEOUT_SEC,
  WireMessageSchema,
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
  type ClientRole,
  type EventMessage,
  type RpcMethod,
} from "@castor/shared";
import { DaemonRpcError, type CastorDaemon } from "./daemon.js";

export type CastorInspectBridgeParams = CastorInspectParams & {
  waitUntilIdleSec?: number;
};

export interface CastorBridge {
  chat(params: CastorChatParams): Promise<CastorChatResult>;
  inspect(params: CastorInspectBridgeParams): Promise<CastorInspectResult>;
  findChats(params: CastorFindChatsParams): Promise<CastorFindChatsResult>;
  status(): Promise<CastorStatusResult>;
  debugDumpDom(
    params: CastorDebugDumpDomParams,
  ): Promise<CastorDebugDumpDomResult>;
  reloadExtension(
    params?: CastorReloadExtensionParams,
  ): Promise<CastorReloadExtensionResult>;
  close(): Promise<void>;
}

export class LocalDaemonBridge implements CastorBridge {
  private readonly daemon: CastorDaemon;
  private readonly stopDaemonOnClose: boolean;

  constructor(daemon: CastorDaemon, options?: { stopDaemonOnClose?: boolean }) {
    this.daemon = daemon;
    this.stopDaemonOnClose = options?.stopDaemonOnClose ?? true;
  }

  chat(params: CastorChatParams): Promise<CastorChatResult> {
    return this.daemon.handleCastorChat(params);
  }

  inspect(params: CastorInspectBridgeParams): Promise<CastorInspectResult> {
    return this.daemon.handleCastorInspect(params);
  }

  findChats(params: CastorFindChatsParams): Promise<CastorFindChatsResult> {
    return this.daemon.handleCastorFindChats(params);
  }

  status(): Promise<CastorStatusResult> {
    return this.daemon.handleCastorStatus();
  }

  debugDumpDom(
    params: CastorDebugDumpDomParams,
  ): Promise<CastorDebugDumpDomResult> {
    return this.daemon.handleCastorDebugDumpDom(params);
  }

  reloadExtension(
    params?: CastorReloadExtensionParams,
  ): Promise<CastorReloadExtensionResult> {
    return this.daemon.handleCastorReloadExtension(params);
  }

  async close(): Promise<void> {
    if (this.stopDaemonOnClose) {
      await this.daemon.stop();
    }
  }
}

export interface ReconnectBackoffOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterRatio?: number;
  random?: () => number;
}

export function computeReconnectDelayMs(
  attempt: number,
  options?: ReconnectBackoffOptions,
): number {
  const baseDelayMs = Math.max(0, options?.baseDelayMs ?? 500);
  const maxDelayMs = Math.max(0, options?.maxDelayMs ?? 30_000);
  const jitterRatio = Math.min(1, Math.max(0, options?.jitterRatio ?? 0.2));
  const safeAttempt = Math.max(
    0,
    Math.floor(Number.isFinite(attempt) ? attempt : 0),
  );
  const expDelay = Math.min(
    maxDelayMs,
    baseDelayMs * 2 ** Math.min(safeAttempt, 30),
  );
  const rawRand = (options?.random ?? Math.random)();
  const rand = Number.isFinite(rawRand)
    ? Math.min(1, Math.max(0, rawRand))
    : 0.5;
  const jittered = expDelay * (1 + (rand * 2 - 1) * jitterRatio);
  return Math.max(0, Math.min(maxDelayMs, Math.round(jittered)));
}

export interface WsProxyBridgeOptions {
  host: string;
  port: number;
  role?: Exclude<ClientRole, "extension">;
  clientId?: string;
  version?: string;
  connectTimeoutMs?: number;
  reconnectDelayMs?: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  reconnectJitterRatio?: number;
  autoReconnect?: boolean;
  onEvent?: (event: EventMessage) => void;
  onDisconnect?: () => void;
  onReconnectAttemptFailed?: (ctx: {
    attempt: number;
    error: Error;
  }) => Promise<boolean> | boolean;
}

interface PendingProxyRpc {
  method: RpcMethod;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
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

export class WsProxyBridge implements CastorBridge {
  private readonly url: string;
  private readonly role: Exclude<ClientRole, "extension">;
  private readonly clientId: string;
  private readonly version: string;
  private readonly connectTimeoutMs: number;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly reconnectJitterRatio: number;
  private readonly autoReconnect: boolean;
  private readonly onEvent?: (event: EventMessage) => void;
  private readonly onDisconnect?: () => void;
  private readonly onReconnectAttemptFailed?: (ctx: {
    attempt: number;
    error: Error;
  }) => Promise<boolean> | boolean;

  private ws: WebSocket | null = null;
  private connectingWs: WebSocket | null = null;
  private connectPromise: Promise<void> | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private closed = false;
  private readonly pending = new Map<string, PendingProxyRpc>();

  constructor(options: WsProxyBridgeOptions) {
    this.url = `ws://${options.host}:${options.port}`;
    this.role = options.role ?? "proxy";
    this.clientId = options.clientId ?? `${this.role}-${randomUUID().slice(0, 8)}`;
    this.version = options.version ?? "0.1.0";
    this.connectTimeoutMs = options.connectTimeoutMs ?? 5000;
    this.reconnectBaseDelayMs =
      options.reconnectBaseDelayMs ?? options.reconnectDelayMs ?? 500;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 30_000;
    this.reconnectJitterRatio = options.reconnectJitterRatio ?? 0.2;
    this.autoReconnect = options.autoReconnect ?? true;
    this.onEvent = options.onEvent;
    this.onDisconnect = options.onDisconnect;
    this.onReconnectAttemptFailed = options.onReconnectAttemptFailed;
  }

  isConnected(): boolean {
    return !this.closed && this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  async connect(): Promise<void> {
    if (this.closed) {
      throw new DaemonRpcError("PROXY_CLOSED", "Proxy bridge is closed");
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = this.openAndHandshake().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  private openAndHandshake(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.connectingWs = ws;
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        if (this.connectingWs === ws) {
          this.connectingWs = null;
        }
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        reject(
          new DaemonRpcError(
            "WS_CONNECT_TIMEOUT",
            `Timed out connecting to ${this.url}`,
          ),
        );
      }, this.connectTimeoutMs);

      const fail = (err: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (this.connectingWs === ws) {
          this.connectingWs = null;
        }
        reject(err);
      };

      ws.once("open", () => {
        ws.send(
          JSON.stringify({
            type: "hello",
            role: this.role,
            clientId: this.clientId,
            version: this.version,
          }),
        );
      });

      ws.on("message", (data) => {
        let rawJson: unknown;
        try {
          rawJson = JSON.parse(rawDataToString(data));
        } catch {
          return;
        }
        const parsed = WireMessageSchema.safeParse(rawJson);
        if (!parsed.success) {
          return;
        }
        const msg = parsed.data;

        if (!settled && msg.type === "hello_ack") {
          settled = true;
          clearTimeout(timer);
          if (this.connectingWs === ws) {
            this.connectingWs = null;
          }
          if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
          }
          this.reconnectAttempt = 0;
          this.ws = ws;
          resolve();
          return;
        }

        if (msg.type === "ping") {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "pong", timestamp: Date.now() }));
          }
          return;
        }

        if (msg.type === "rpc_response") {
          const entry = this.pending.get(msg.id);
          if (!entry) {
            return;
          }
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.ok) {
            entry.resolve(msg.result);
          } else {
            const err = msg.error ?? {
              code: "RPC_ERROR",
              message: `RPC ${entry.method} failed`,
            };
            entry.reject(new DaemonRpcError(err.code, err.message, err.data));
          }
          return;
        }

        if (msg.type === "event") {
          this.onEvent?.(msg);
        }
      });

      ws.once("error", (err) => {
        if (!settled) {
          fail(err);
        } else {
          console.error(`[castor:proxy] WebSocket error: ${err.message}`);
        }
      });

      ws.once("close", () => {
        const wasConnected = this.ws === ws;
        if (this.connectingWs === ws) {
          this.connectingWs = null;
        }
        if (!settled) {
          fail(
            new DaemonRpcError(
              "WS_CLOSED_DURING_HANDSHAKE",
              `Connection to ${this.url} closed before hello_ack`,
            ),
          );
        }

        if (wasConnected) {
          this.ws = null;
        }

        for (const [id, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(
            new DaemonRpcError(
              "PROXY_DISCONNECTED",
              "Disconnected from Castor daemon",
            ),
          );
          this.pending.delete(id);
        }

        if (wasConnected && !this.closed) {
          this.onDisconnect?.();
          if (!this.closed && this.autoReconnect) {
            this.scheduleReconnect();
          }
        }
      });
    });
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) {
      return;
    }
    const delayMs = computeReconnectDelayMs(this.reconnectAttempt, {
      baseDelayMs: this.reconnectBaseDelayMs,
      maxDelayMs: this.reconnectMaxDelayMs,
      jitterRatio: this.reconnectJitterRatio,
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed) {
        return;
      }
      void this.connect().catch(async (err) => {
        if (this.closed) {
          return;
        }
        this.reconnectAttempt += 1;
        const error = err instanceof Error ? err : new Error(String(err));
        console.error(
          `[castor:proxy] Reconnect attempt ${this.reconnectAttempt} failed: ${error.message}`,
        );
        let stopReconnect = false;
        if (this.onReconnectAttemptFailed) {
          try {
            stopReconnect = Boolean(
              await this.onReconnectAttemptFailed({
                attempt: this.reconnectAttempt,
                error,
              }),
            );
          } catch (hookErr) {
            console.error(
              `[castor:proxy] onReconnectAttemptFailed error: ${hookErr instanceof Error ? hookErr.message : String(hookErr)}`,
            );
          }
        }
        if (!stopReconnect && !this.closed && this.autoReconnect) {
          this.scheduleReconnect();
        }
      });
    }, delayMs);
    this.reconnectTimer.unref();
  }

  private async request<TResult>(
    method: RpcMethod,
    params: unknown,
    timeoutMs: number,
  ): Promise<TResult> {
    await this.connect();
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new DaemonRpcError(
        "PROXY_NOT_CONNECTED",
        `Not connected to ${this.url}`,
      );
    }

    const id = randomUUID();
    return new Promise<TResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new DaemonRpcError(
            "PROXY_RPC_TIMEOUT",
            `RPC ${method} timed out after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);

      this.pending.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      ws.send(
        JSON.stringify({
          type: "rpc_request",
          id,
          method,
          params,
        }),
      );
    });
  }

  chat(params: CastorChatParams): Promise<CastorChatResult> {
    const thinkingFloorMs = THINKING_MODEL_DEFAULT_TIMEOUT_SEC * 1000;
    const baseTimeoutMs = !params.timeoutExplicit
      ? Math.max(params.timeoutMs ?? 90000, thinkingFloorMs)
      : (params.timeoutMs ?? 90000);
    const rpcTimeoutMs = baseTimeoutMs + 15000;
    return this.request<CastorChatResult>("castor.chat", params, rpcTimeoutMs);
  }

  inspect(params: CastorInspectBridgeParams): Promise<CastorInspectResult> {
    const waitMs = (params.waitUntilIdleSec ?? 0) * 1000;
    return this.request<CastorInspectResult>(
      "castor.inspect",
      params,
      waitMs + 20000,
    );
  }

  findChats(params: CastorFindChatsParams): Promise<CastorFindChatsResult> {
    return this.request<CastorFindChatsResult>(
      "castor.find_chats",
      params,
      20000,
    );
  }

  status(): Promise<CastorStatusResult> {
    return this.request<CastorStatusResult>("castor.status", {}, 10000);
  }

  debugDumpDom(
    params: CastorDebugDumpDomParams,
  ): Promise<CastorDebugDumpDomResult> {
    const timeoutMs = params.url ? 30000 : 20000;
    return this.request<CastorDebugDumpDomResult>(
      "castor.debug_dump_dom",
      params,
      timeoutMs,
    );
  }

  reloadExtension(
    params?: CastorReloadExtensionParams,
  ): Promise<CastorReloadExtensionResult> {
    return this.request<CastorReloadExtensionResult>(
      "castor.reload_extension",
      params ?? {},
      15000,
    );
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new DaemonRpcError("PROXY_CLOSED", "Proxy bridge closed"));
      this.pending.delete(id);
    }

    const connecting = this.connectingWs;
    this.connectingWs = null;
    if (connecting) {
      try {
        connecting.terminate();
      } catch {
        // ignore terminate failure
      }
    }

    const ws = this.ws;
    this.ws = null;
    if (ws) {
      await new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) {
          resolve();
          return;
        }
        ws.once("close", () => resolve());
        try {
          ws.close();
        } catch {
          resolve();
        }
      });
    }
  }
}

export {
  ResilientCastorBridge,
  type ResilientBridgeRole,
  type ResilientCastorBridgeOptions,
} from "./resilientBridge.js";
