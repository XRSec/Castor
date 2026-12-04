#!/usr/bin/env node
import { loadConfig } from "./config.js";
import { CastorDaemon } from "./daemon.js";
import { startHttpMcpServer, startStdioMcpServer } from "./mcpServer.js";
import { PolicyEngine } from "./policyEngine.js";
import {
  LocalDaemonBridge,
  WsProxyBridge,
  type CastorBridge,
} from "./rpcBridge.js";

function isAddrInUseError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "EADDRINUSE"
  );
}

async function main(): Promise<void> {
  const config = loadConfig({ argv: process.argv.slice(2) });
  const policyEngine = new PolicyEngine(config.policyPath);

  let bridge: CastorBridge;
  let daemon: CastorDaemon | null = null;

  const candidateDaemon = new CastorDaemon(config, policyEngine);
  try {
    await candidateDaemon.start();
    daemon = candidateDaemon;
    bridge = new LocalDaemonBridge(daemon);
    console.error(
      `[castor:main] Running as Leader Daemon on ws://${config.wsHost}:${daemon.getPort()}`,
    );
  } catch (err) {
    if (!isAddrInUseError(err)) {
      throw err;
    }
    console.error(
      `[castor:main] Port ${config.wsPort} already in use; starting as WS Proxy Client`,
    );
    const proxy = new WsProxyBridge({
      host: config.wsHost,
      port: config.wsPort,
      role: "proxy",
      version: config.serverVersion,
    });
    await proxy.connect();
    bridge = proxy;
  }

  let shutdownStarted = false;
  let closeHttpServer: (() => Promise<void>) | null = null;
  let closeMcpServer: (() => Promise<void>) | null = null;

  const shutdown = async (signal: string) => {
    if (shutdownStarted) {
      return;
    }
    shutdownStarted = true;
    console.error(`[castor:main] Shutting down (${signal})...`);
    try {
      if (closeHttpServer) {
        await closeHttpServer();
      }
      if (closeMcpServer) {
        await closeMcpServer();
      }
      await bridge.close();
    } catch (err) {
      console.error(
        `[castor:main] Shutdown error: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      process.exit(0);
    }
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  if (config.httpEnabled) {
    const httpHandle = await startHttpMcpServer(bridge, {
      host: config.wsHost,
      port: config.httpPort,
      version: config.serverVersion,
    });
    closeHttpServer = httpHandle.close;
  } else {
    const mcpServer = await startStdioMcpServer(bridge, config.serverVersion);
    closeMcpServer = () => mcpServer.close();
    process.stdin.once("end", () => {
      void shutdown("STDIN_END");
    });
  }
}

main().catch((err) => {
  console.error(
    `[castor:main] Fatal error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
  );
  process.exit(1);
});
