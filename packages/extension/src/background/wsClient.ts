import {
  DEFAULT_WS_URL,
  HEARTBEAT_INTERVAL_MS,
  type EventMessage,
  type EventName,
  type HelloMessage,
  type PingMessage,
  type PongMessage,
  type RpcMethod,
  type RpcRequest,
  type RpcResponse,
  type WireMessage,
} from "@castor/shared";

const CLIENT_ID_STORAGE_KEY = "castorClientId";
const KEEPALIVE_ALARM_NAME = "castor-ws-keepalive";
const EXTENSION_VERSION = "0.1.0";
const MIN_RECONNECT_MS = 1000;
const MAX_RECONNECT_MS = 15000;

export type RpcRequestHandler = (
  request: RpcRequest,
) => Promise<unknown>;

interface PendingRpcCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class DaemonWsClient {
  private ws: WebSocket | null = null;
  private clientId: string | null = null;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private connecting = false;
  private readonly pendingCalls = new Map<string, PendingRpcCall>();
  private readonly onRpcRequest: RpcRequestHandler;
  private readonly onConnected?: () => void;

  constructor(options: {
    onRpcRequest: RpcRequestHandler;
    onConnected?: () => void;
  }) {
    this.onRpcRequest = options.onRpcRequest;
    this.onConnected = options.onConnected;
  }

  start(): void {
    this.setupKeepaliveAlarm();
    void this.connect();
  }

  ensureConnected(): void {
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN ||
        this.ws.readyState === WebSocket.CONNECTING)
    ) {
      if (this.ws.readyState === WebSocket.OPEN) {
        this.sendPing();
      }
      return;
    }
    void this.connect();
  }

  isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  sendEvent(event: EventName, payload: EventMessage["payload"]): void {
    if (!this.isConnected()) {
      return;
    }
    const msg: EventMessage = {
      type: "event",
      event,
      payload,
      timestamp: Date.now(),
    };
    this.sendRaw(msg);
  }

  async callDaemon<TResult = unknown>(
    method: RpcMethod,
    params?: unknown,
    timeoutMs = 15000,
  ): Promise<TResult> {
    if (!this.isConnected()) {
      throw new Error("Extension is not connected to Castor daemon");
    }

    const id = crypto.randomUUID();
    const request: RpcRequest = {
      type: "rpc_request",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    return new Promise<TResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCalls.delete(id);
        reject(new Error(`RPC ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingCalls.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      this.sendRaw(request);
    });
  }

  private async getOrCreateClientId(): Promise<string> {
    if (this.clientId) {
      return this.clientId;
    }
    try {
      const stored = await chrome.storage.local.get(CLIENT_ID_STORAGE_KEY);
      const existing = stored[CLIENT_ID_STORAGE_KEY];
      if (typeof existing === "string" && existing.length > 0) {
        this.clientId = existing;
        return existing;
      }
    } catch {
      // Fall back to ephemeral clientId if storage is unavailable.
    }
    const generated = `ext-${crypto.randomUUID()}`;
    this.clientId = generated;
    try {
      await chrome.storage.local.set({ [CLIENT_ID_STORAGE_KEY]: generated });
    } catch {
      // Ignore storage write errors.
    }
    return generated;
  }

  private setupKeepaliveAlarm(): void {
    try {
      void chrome.alarms.create(KEEPALIVE_ALARM_NAME, {
        periodInMinutes: 0.5,
      });
    } catch {
      // Some Chrome versions enforce minimum 1 minute in unpacked mode; retry at 1m.
      try {
        void chrome.alarms.create(KEEPALIVE_ALARM_NAME, {
          periodInMinutes: 1,
        });
      } catch {
        // Ignore if alarms API fails.
      }
    }

    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name === KEEPALIVE_ALARM_NAME) {
        this.ensureConnected();
      }
    });
  }

  private async connect(): Promise<void> {
    if (this.connecting) {
      return;
    }
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN ||
        this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    this.connecting = true;
    const clientId = await this.getOrCreateClientId();

    try {
      const socket = new WebSocket(DEFAULT_WS_URL);
      this.ws = socket;

      socket.addEventListener("open", () => {
        this.connecting = false;
        this.reconnectAttempt = 0;
        if (this.reconnectTimer !== null) {
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = null;
        }

        const hello: HelloMessage = {
          type: "hello",
          role: "extension",
          clientId,
          version: EXTENSION_VERSION,
        };
        this.sendRaw(hello);
        this.startHeartbeat();
        this.onConnected?.();
      });

      socket.addEventListener("message", (event: MessageEvent) => {
        if (typeof event.data !== "string") {
          return;
        }
        let parsed: WireMessage;
        try {
          parsed = JSON.parse(event.data) as WireMessage;
        } catch {
          return;
        }
        this.handleMessage(parsed);
      });

      socket.addEventListener("close", () => {
        this.cleanupSocket(socket);
        this.scheduleReconnect();
      });

      socket.addEventListener("error", () => {
        this.cleanupSocket(socket);
        this.scheduleReconnect();
      });
    } catch {
      this.connecting = false;
      this.scheduleReconnect();
    }
  }

  private cleanupSocket(socket: WebSocket): void {
    this.connecting = false;
    if (this.ws === socket) {
      this.ws = null;
    }
    this.stopHeartbeat();

    for (const [id, pending] of this.pendingCalls.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("WebSocket disconnected"));
      this.pendingCalls.delete(id);
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null) {
      return;
    }
    const delay = Math.min(
      MAX_RECONNECT_MS,
      MIN_RECONNECT_MS * 2 ** this.reconnectAttempt,
    );
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      this.sendPing();
    }, HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private sendPing(): void {
    if (!this.isConnected()) {
      return;
    }
    const ping: PingMessage = {
      type: "ping",
      timestamp: Date.now(),
    };
    this.sendRaw(ping);
  }

  private sendRaw(msg: WireMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    try {
      this.ws.send(JSON.stringify(msg));
    } catch {
      // Close/error handlers will trigger reconnect.
    }
  }

  private handleMessage(msg: WireMessage): void {
    switch (msg.type) {
      case "hello_ack":
      case "pong": {
        break;
      }

      case "ping": {
        const pong: PongMessage = {
          type: "pong",
          timestamp: Date.now(),
        };
        this.sendRaw(pong);
        break;
      }

      case "rpc_response": {
        const pending = this.pendingCalls.get(msg.id);
        if (!pending) {
          return;
        }
        this.pendingCalls.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.ok) {
          pending.resolve(msg.result);
        } else {
          pending.reject(
            new Error(msg.error?.message ?? "Unknown RPC error from daemon"),
          );
        }
        break;
      }

      case "rpc_request": {
        void this.dispatchIncomingRpc(msg);
        break;
      }

      default:
        break;
    }
  }

  private async dispatchIncomingRpc(req: RpcRequest): Promise<void> {
    try {
      const result = await this.onRpcRequest(req);
      const response: RpcResponse = {
        type: "rpc_response",
        id: req.id,
        ok: true,
        result,
      };
      this.sendRaw(response);
    } catch (err) {
      const response: RpcResponse = {
        type: "rpc_response",
        id: req.id,
        ok: false,
        error: {
          code: "EXTENSION_RPC_ERROR",
          message: err instanceof Error ? err.message : String(err),
        },
      };
      this.sendRaw(response);
    }
  }
}
