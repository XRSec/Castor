import { randomUUID } from "node:crypto";
import { WebSocket, type RawData } from "ws";
import {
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

export interface WsProxyBridgeOptions {
  host: string;
  port: number;
  role?: Exclude<ClientRole, "extension">;
  clientId?: string;
  version?: string;
  connectTimeoutMs?: number;
  reconnectDelayMs?: number;
  autoReconnect?: boolean;
  onEvent?: (event: EventMessage) => void;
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
  private readonly reconnectDelayMs: number;
  private readonly autoReconnect: boolean;
  private readonly onEvent?: (event: EventMessage) => void;

  private ws: WebSocket | null = null;
  private connectPromise: Promise<void> | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private closed = false;
  private readonly pending = new Map<string, PendingProxyRpc>();

  constructor(options: WsProxyBridgeOptions) {
    this.url = `ws://${options.host}:${options.port}`;
    this.role = options.role ?? "proxy";
    this.clientId = options.clientId ?? `${this.role}-${randomUUID().slice(0, 8)}`;
    this.version = options.version ?? "0.1.0";
    this.connectTimeoutMs = options.connectTimeoutMs ?? 5000;
    this.reconnectDelayMs = options.reconnectDelayMs ?? 1000;
    this.autoReconnect = options.autoReconnect ?? true;
    this.onEvent = options.onEvent;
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
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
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
        if (!settled) {
          fail(
            new DaemonRpcError(
              "WS_CLOSED_DURING_HANDSHAKE",
              `Connection to ${this.url} closed before hello_ack`,
            ),
          );
        }

        if (this.ws === ws) {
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

        if (!this.closed && this.autoReconnect) {
          this.scheduleReconnect();
        }
      });
    });
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) {
      return;
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed) {
        return;
      }
      void this.connect().catch((err) => {
        console.error(
          `[castor:proxy] Reconnect failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        if (!this.closed && this.autoReconnect) {
          this.scheduleReconnect();
        }
      });
    }, this.reconnectDelayMs);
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
    const rpcTimeoutMs = (params.timeoutMs ?? 90000) + 15000;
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
