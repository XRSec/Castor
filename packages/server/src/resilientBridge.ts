import type {
  CastorChatParams,
  CastorChatResult,
  CastorDebugDumpDomParams,
  CastorDebugDumpDomResult,
  CastorFindChatsParams,
  CastorFindChatsResult,
  CastorInspectResult,
  CastorReloadExtensionParams,
  CastorReloadExtensionResult,
  CastorStatusResult,
  ClientRole,
  EventMessage,
} from "@castor/shared";
import { DaemonRpcError, type CastorDaemon } from "./daemon.js";
import {
  LocalDaemonBridge,
  WsProxyBridge,
  type CastorBridge,
  type CastorInspectBridgeParams,
} from "./rpcBridge.js";

export type ResilientBridgeRole = "leader" | "proxy" | "stopped";

export interface ResilientCastorBridgeOptions {
  host: string;
  port: number;
  tryStartLeader: () => Promise<CastorDaemon | null>;
  role?: Exclude<ClientRole, "extension">;
  clientId?: string;
  version?: string;
  connectTimeoutMs?: number;
  reconnectDelayMs?: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  reconnectJitterRatio?: number;
  onEvent?: (event: EventMessage) => void;
  onRoleChanged?: (role: ResilientBridgeRole) => void;
}

export class ResilientCastorBridge implements CastorBridge {
  private readonly options: ResilientCastorBridgeOptions;
  private role: ResilientBridgeRole = "stopped";
  private activeBridge: CastorBridge | null = null;
  private proxyBridge: WsProxyBridge | null = null;
  private startPromise: Promise<void> | null = null;
  private promotionPromise: Promise<boolean> | null = null;
  private closed = false;

  constructor(options: ResilientCastorBridgeOptions) {
    this.options = options;
  }

  getRole(): ResilientBridgeRole {
    return this.role;
  }

  async start(): Promise<void> {
    if (this.closed) {
      throw new DaemonRpcError(
        "BRIDGE_CLOSED",
        "Resilient Castor bridge is closed",
      );
    }
    if (this.activeBridge) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = this.electInitialRole().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async electInitialRole(): Promise<void> {
    const daemon = await this.options.tryStartLeader();
    if (daemon) {
      await this.activateLeader(daemon);
      return;
    }

    const proxy = this.createProxyBridge();
    try {
      await proxy.connect();
      if (this.closed) {
        await proxy.close();
        return;
      }
      this.proxyBridge = proxy;
      this.activeBridge = proxy;
      this.role = "proxy";
      this.options.onRoleChanged?.("proxy");
    } catch (err) {
      await proxy.close();
      if (this.closed) {
        return;
      }
      // Retry leader election once in case the previous leader exited mid-handshake
      const retryDaemon = await this.options.tryStartLeader();
      if (retryDaemon) {
        await this.activateLeader(retryDaemon);
        return;
      }
      const retryProxy = this.createProxyBridge();
      try {
        await retryProxy.connect();
      } catch (retryErr) {
        await retryProxy.close();
        throw retryErr instanceof Error ? retryErr : err;
      }
      if (this.closed) {
        await retryProxy.close();
        return;
      }
      this.proxyBridge = retryProxy;
      this.activeBridge = retryProxy;
      this.role = "proxy";
      this.options.onRoleChanged?.("proxy");
    }
  }

  private async activateLeader(daemon: CastorDaemon): Promise<void> {
    if (this.closed) {
      await daemon.stop();
      return;
    }
    const oldProxy = this.proxyBridge;
    this.proxyBridge = null;
    this.activeBridge = new LocalDaemonBridge(daemon);
    this.role = "leader";
    this.options.onRoleChanged?.("leader");
    if (oldProxy) {
      await oldProxy.close();
    }
  }

  private createProxyBridge(): WsProxyBridge {
    const proxy = new WsProxyBridge({
      host: this.options.host,
      port: this.options.port,
      role: this.options.role ?? "proxy",
      ...(this.options.clientId !== undefined
        ? { clientId: this.options.clientId }
        : {}),
      ...(this.options.version !== undefined
        ? { version: this.options.version }
        : {}),
      ...(this.options.connectTimeoutMs !== undefined
        ? { connectTimeoutMs: this.options.connectTimeoutMs }
        : {}),
      ...(this.options.reconnectDelayMs !== undefined
        ? { reconnectDelayMs: this.options.reconnectDelayMs }
        : {}),
      ...(this.options.reconnectBaseDelayMs !== undefined
        ? { reconnectBaseDelayMs: this.options.reconnectBaseDelayMs }
        : {}),
      ...(this.options.reconnectMaxDelayMs !== undefined
        ? { reconnectMaxDelayMs: this.options.reconnectMaxDelayMs }
        : {}),
      ...(this.options.reconnectJitterRatio !== undefined
        ? { reconnectJitterRatio: this.options.reconnectJitterRatio }
        : {}),
      autoReconnect: true,
      ...(this.options.onEvent !== undefined
        ? { onEvent: this.options.onEvent }
        : {}),
      onDisconnect: () => {
        if (!this.closed && this.proxyBridge === proxy) {
          void this.attemptPromotion();
        }
      },
      onReconnectAttemptFailed: () => {
        if (this.closed || this.proxyBridge !== proxy) {
          return true;
        }
        return this.attemptPromotion();
      },
    });
    return proxy;
  }

  private attemptPromotion(): Promise<boolean> {
    if (this.closed || this.role === "leader") {
      return Promise.resolve(true);
    }
    if (this.promotionPromise) {
      return this.promotionPromise;
    }

    this.promotionPromise = this.runPromotion().finally(() => {
      this.promotionPromise = null;
    });
    return this.promotionPromise;
  }

  private async runPromotion(): Promise<boolean> {
    if (this.closed || this.role === "leader") {
      return true;
    }
    try {
      const daemon = await this.options.tryStartLeader();
      if (!daemon) {
        return false;
      }
      await this.activateLeader(daemon);
      return true;
    } catch (err) {
      console.error(
        `[castor:resilient] Leader promotion failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  private async getActiveBridge(): Promise<CastorBridge> {
    if (this.startPromise) {
      await this.startPromise;
    }
    if (this.promotionPromise) {
      await this.promotionPromise;
    }
    if (this.closed || !this.activeBridge) {
      throw new DaemonRpcError(
        "BRIDGE_CLOSED",
        "Resilient Castor bridge is closed",
      );
    }
    return this.activeBridge;
  }

  async chat(params: CastorChatParams): Promise<CastorChatResult> {
    const bridge = await this.getActiveBridge();
    return bridge.chat(params);
  }

  async inspect(
    params: CastorInspectBridgeParams,
  ): Promise<CastorInspectResult> {
    const bridge = await this.getActiveBridge();
    return bridge.inspect(params);
  }

  async findChats(
    params: CastorFindChatsParams,
  ): Promise<CastorFindChatsResult> {
    const bridge = await this.getActiveBridge();
    return bridge.findChats(params);
  }

  async status(): Promise<CastorStatusResult> {
    const bridge = await this.getActiveBridge();
    return bridge.status();
  }

  async debugDumpDom(
    params: CastorDebugDumpDomParams,
  ): Promise<CastorDebugDumpDomResult> {
    const bridge = await this.getActiveBridge();
    return bridge.debugDumpDom(params);
  }

  async reloadExtension(
    params?: CastorReloadExtensionParams,
  ): Promise<CastorReloadExtensionResult> {
    const bridge = await this.getActiveBridge();
    return bridge.reloadExtension(params);
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.role = "stopped";

    if (this.startPromise) {
      try {
        await this.startPromise;
      } catch {
        // ignore startup failure during close
      }
    }
    if (this.promotionPromise) {
      try {
        await this.promotionPromise;
      } catch {
        // ignore promotion failure during close
      }
    }

    const active = this.activeBridge;
    const proxy = this.proxyBridge;
    this.activeBridge = null;
    this.proxyBridge = null;
    this.options.onRoleChanged?.("stopped");

    if (active) {
      await active.close();
    }
    if (proxy && proxy !== active) {
      await proxy.close();
    }
  }
}
