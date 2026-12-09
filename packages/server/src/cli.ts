#!/usr/bin/env node
import { MAX_CHAT_HISTORY_ENTRIES } from "@castor/shared";
import { ChatHistoryStore } from "./chatHistoryStore.js";
import { loadConfig } from "./config.js";
import { PolicyEngine } from "./policyEngine.js";
import { WsProxyBridge } from "./rpcBridge.js";

function printHelp(): void {
  const helpText = `Castor CLI Diagnostic Tool

Usage:
  castor-cli <command> [args] [options]

Commands:
  status                                       Show daemon & extension status
  chat <prompt> [--chat <id>] [--account <n>] [--timeout <sec>] [--no-wait]
                                               Send a prompt via daemon
  inspect <chatId> [--wait <sec>]              Inspect a chat turn
  find [query] [--limit <n>]                   Find Gemini chats
  history [--limit <n>]                        Show recent chat history (daemon or local cache)
  dump-dom [--chat <id>] [--url <url>]         Dump Gemini DOM selector probes
  reload-ext [--delay <ms>]                    Reload Chrome extension remotely via MV3 runtime (screen-lock safe)
  eval-policy <serverName> <toolName> [rawText]
                                               Evaluate policy.json locally

Global Options:
  --host <host>      Daemon WS host (default 127.0.0.1)
  --port <port>      Daemon WS port (default 18960)
  --policy <path>    Path to policy.json
  --history <path>   Path to .castor-chats.json
  -h, --help         Show this help
`;
  process.stdout.write(helpText);
}

interface ParsedCliArgs {
  command?: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseCliArgs(argv: string[]): ParsedCliArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "-h" || token === "--help") {
      flags.help = true;
      continue;
    }
    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx !== -1) {
        const key = token.slice(2, eqIdx);
        const val = token.slice(eqIdx + 1);
        flags[key] = val;
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
      continue;
    }
    positionals.push(token);
  }

  const [command, ...rest] = positionals;
  return { command, positionals: rest, flags };
}

function getStringFlag(
  flags: Record<string, string | boolean>,
  key: string,
): string | undefined {
  const val = flags[key];
  return typeof val === "string" ? val : undefined;
}

function getIntFlag(
  flags: Record<string, string | boolean>,
  key: string,
): number | undefined {
  const raw = getStringFlag(flags, key);
  if (raw === undefined) {
    return undefined;
  }
  const num = Number.parseInt(raw, 10);
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid integer for --${key}: ${raw}`);
  }
  return num;
}

function getNumberFlag(
  flags: Record<string, string | boolean>,
  key: string,
): number | undefined {
  const raw = getStringFlag(flags, key);
  if (raw === undefined) {
    return undefined;
  }
  const num = Number.parseFloat(raw);
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid number for --${key}: ${raw}`);
  }
  return num;
}

async function run(): Promise<void> {
  const rawArgv = process.argv.slice(2);
  const config = loadConfig({ argv: rawArgv });
  const parsed = parseCliArgs(rawArgv);

  if (parsed.flags.help || !parsed.command || parsed.command === "help") {
    printHelp();
    return;
  }

  if (parsed.command === "eval-policy") {
    const [serverName, toolName, ...rawRest] = parsed.positionals;
    if (!serverName || !toolName) {
      throw new Error(
        "Usage: eval-policy <serverName> <toolName> [rawText]",
      );
    }
    const rawText = rawRest.join(" ");
    const engine = new PolicyEngine(config.policyPath);
    const result = engine.evaluate({
      serverName,
      toolName,
      ...(rawText ? { rawText } : {}),
    });
    process.stdout.write(
      `${JSON.stringify(
        {
          policyPath: engine.getPolicyPath(),
          policyVersion: engine.getVersion(),
          input: { serverName, toolName, rawText },
          result,
        },
        null,
        2,
      )}\n`,
    );
    return;
  }

  if (parsed.command === "history") {
    const rawLimit = getIntFlag(parsed.flags, "limit");
    if (rawLimit !== undefined && rawLimit <= 0) {
      throw new Error("--limit must be a positive integer");
    }
    const limit = rawLimit ?? MAX_CHAT_HISTORY_ENTRIES;

    const client = new WsProxyBridge({
      host: config.wsHost,
      port: config.wsPort,
      role: "cli",
      version: config.serverVersion,
      autoReconnect: false,
      connectTimeoutMs: 2500,
    });

    let source: "daemon" | "file" = "file";
    let recentChats;
    try {
      await client.connect();
      const status = await client.status();
      recentChats = (status.recentChats ?? []).slice(0, limit);
      source = "daemon";
    } catch {
      const store = new ChatHistoryStore(config.historyPath);
      recentChats = store.list(limit);
      source = "file";
    } finally {
      await client.close();
    }

    process.stdout.write(
      `${JSON.stringify(
        {
          source,
          historyPath: config.historyPath,
          count: recentChats.length,
          recentChats,
        },
        null,
        2,
      )}\n`,
    );
    return;
  }

  const client = new WsProxyBridge({
    host: config.wsHost,
    port: config.wsPort,
    role: "cli",
    version: config.serverVersion,
    autoReconnect: false,
    connectTimeoutMs: 4000,
  });

  try {
    await client.connect();

    switch (parsed.command) {
      case "status": {
        const res = await client.status();
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        break;
      }

      case "chat": {
        const prompt = parsed.positionals.join(" ").trim();
        if (!prompt) {
          throw new Error(
            "Usage: chat <prompt> [--chat <id>] [--account <n>] [--timeout <sec>] [--no-wait]",
          );
        }
        const chatId = getStringFlag(parsed.flags, "chat");
        const accountIndex = getIntFlag(parsed.flags, "account");
        const timeoutSec = getNumberFlag(parsed.flags, "timeout");
        const noWait = Boolean(parsed.flags["no-wait"]);
        const res = await client.chat({
          prompt,
          ...(chatId !== undefined ? { chatId } : {}),
          ...(accountIndex !== undefined ? { accountIndex } : {}),
          ...(timeoutSec !== undefined
            ? { timeoutMs: Math.round(timeoutSec * 1000) }
            : {}),
          waitForCompletion: !noWait,
        });
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        break;
      }

      case "inspect": {
        const chatId = parsed.positionals[0];
        if (!chatId) {
          throw new Error("Usage: inspect <chatId> [--wait <sec>]");
        }
        const waitSec = getNumberFlag(parsed.flags, "wait");
        const res = await client.inspect({
          chatId,
          includeMarkdown: true,
          ...(waitSec !== undefined ? { waitUntilIdleSec: waitSec } : {}),
        });
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        break;
      }

      case "find": {
        const query = parsed.positionals.join(" ").trim();
        const limit = getIntFlag(parsed.flags, "limit");
        const res = await client.findChats({
          ...(query ? { query } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        break;
      }

      case "dump-dom": {
        const chatId = getStringFlag(parsed.flags, "chat");
        const url = getStringFlag(parsed.flags, "url");
        const res = await client.debugDumpDom({
          ...(chatId !== undefined ? { chatId } : {}),
          ...(url !== undefined ? { url } : {}),
        });
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        break;
      }

      case "reload-ext": {
        const delayMs = getIntFlag(parsed.flags, "delay");
        if (delayMs !== undefined && (delayMs < 0 || delayMs > 5000)) {
          throw new Error("--delay must be an integer between 0 and 5000");
        }
        const res = await client.reloadExtension(
          delayMs !== undefined ? { delayMs } : {},
        );
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        break;
      }

      default:
        throw new Error(
          `Unknown command "${parsed.command}". Run with --help for usage.`,
        );
    }
  } finally {
    await client.close();
  }
}

run().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[castor:cli] Error: ${message}\n`);
  process.exit(1);
});
