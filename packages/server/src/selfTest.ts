import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { WebSocket } from "ws";
import {
  EXTENSION_RELOAD_DELAY_MS,
  InlineFileSummarySchema,
  MAX_TURN_SNAPSHOT_ENTRIES,
  MAX_TURN_SNAPSHOT_TEXT_BYTES,
  TurnState,
  TurnStateChangedPayloadSchema,
  WireMessageSchema,
  type CastorChatParams,
  type CastorChatResult,
  type EncodedAttachment,
  type RpcRequest,
  type TurnSnapshot,
  type WireMessage,
} from "@castor/shared";
import {
  AttachmentError,
  inferMimeType,
  loadAndValidateAttachments,
  validateSafeLocalPath,
} from "./attachments.js";
import {
  ChatHistoryStore,
  DEFAULT_RENAME_BASE_DELAY_MS,
  DEFAULT_RENAME_MAX_ATTEMPTS,
  renameSyncWithRetry,
} from "./chatHistoryStore.js";
import { loadConfig } from "./config.js";
import { CastorDaemon, DaemonRpcError } from "./daemon.js";
import {
  createCastorMcpServer,
  formatTurnPayload,
  startHttpMcpServer,
} from "./mcpServer.js";
import { KeyedMutex, NEW_CHAT_MUTEX_KEY } from "./mutex.js";
import { resolveOpenAiModelAlias } from "./openaiCompat.js";
import { PolicyEngine } from "./policyEngine.js";
import { InlineFileDedupCache, sliceInlineFile } from "./inlineFiles.js";
import { CRASH_RECOVERY_PAUSE_REASON, QueueStore } from "./queueStore.js";
import {
  LocalDaemonBridge,
  ResilientCastorBridge,
  WsProxyBridge,
  computeReconnectDelayMs,
  type CastorBridge,
} from "./rpcBridge.js";
import { TurnSnapshotStore } from "./turnSnapshotStore.js";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractToolText(res: unknown): string {
  assert.ok(
    res !== null && typeof res === "object" && "content" in res,
    "Expected tool result with content",
  );
  const content = (res as { content?: unknown }).content;
  assert.ok(Array.isArray(content), "Expected tool result content array");
  const first = content[0] as { type?: unknown; text?: unknown } | undefined;
  assert.ok(
    first && first.type === "text" && typeof first.text === "string",
    "Expected text content item",
  );
  return first.text;
}

async function testPolicyEngine(): Promise<void> {
  const defaultCfg = loadConfig();
  const engine = new PolicyEngine(defaultCfg.policyPath);

  // Read-only tools -> allow
  assert.equal(
    engine.evaluate({
      serverName: "github",
      toolName: "read_file",
      rawText: "read README.md",
    }).decision,
    "allow",
  );
  assert.equal(
    engine.evaluate({
      serverName: "fs",
      toolName: "search_code",
      rawText: "search",
    }).decision,
    "allow",
  );
  assert.equal(
    engine.evaluate({
      serverName: "shell",
      toolName: "cat",
      rawText: "cat file",
    }).decision,
    "allow",
  );

  // Destructive / mutating tools -> ask or deny
  assert.equal(
    engine.evaluate({
      serverName: "sql",
      toolName: "drop_table",
      rawText: "DROP TABLE users",
    }).decision,
    "deny",
  );
  assert.equal(
    engine.evaluate({
      serverName: "fs",
      toolName: "write_file",
      rawText: "write",
    }).decision,
    "ask",
  );
  assert.equal(
    engine.evaluate({
      serverName: "fs",
      toolName: "delete_file",
      rawText: "delete",
    }).decision,
    "ask",
  );
  assert.equal(
    engine.evaluate({
      serverName: "terminal",
      toolName: "run_bash",
      rawText: "rm -rf",
    }).decision,
    "ask",
  );

  // Hot-reload test in temp dir
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "castor-policy-test-"));
  const tmpPolicyPath = path.join(tmpDir, "policy.json");
  try {
    fs.writeFileSync(
      tmpPolicyPath,
      JSON.stringify({
        version: 1,
        defaultDecision: "ask",
        rules: [
          {
            id: "allow-ping",
            decision: "allow",
            serverPattern: "*",
            toolPattern: "ping",
          },
        ],
      }),
      "utf8",
    );
    const hotEngine = new PolicyEngine(tmpPolicyPath);
    const v1 = hotEngine.getVersion();
    assert.equal(
      hotEngine.evaluate({ serverName: "s", toolName: "ping" }).decision,
      "allow",
    );

    // Ensure mtime changes reliably
    await delay(20);
    fs.writeFileSync(
      tmpPolicyPath,
      JSON.stringify({
        version: 1,
        defaultDecision: "ask",
        rules: [
          {
            id: "deny-ping",
            decision: "deny",
            serverPattern: "*",
            toolPattern: "ping",
          },
        ],
      }),
      "utf8",
    );
    const nextTime = new Date(Date.now() + 2000);
    fs.utimesSync(tmpPolicyPath, nextTime, nextTime);

    assert.equal(
      hotEngine.evaluate({ serverName: "s", toolName: "ping" }).decision,
      "deny",
    );
    assert.ok(hotEngine.getVersion() > v1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testKeyedMutex(): Promise<void> {
  const mutex = new KeyedMutex();
  const events: string[] = [];

  await Promise.all([
    mutex.runExclusive("chat-1", async () => {
      events.push("start-1");
      await delay(40);
      events.push("end-1");
    }),
    mutex.runExclusive("chat-1", async () => {
      events.push("start-2");
      await delay(10);
      events.push("end-2");
    }),
  ]);

  assert.deepEqual(events, ["start-1", "end-1", "start-2", "end-2"]);

  // Test rekey from __new_chat__ to assigned chatId
  const order: string[] = [];
  let releaseSecondNewChat = false;
  let rekeyDone!: () => void;
  const rekeyReady = new Promise<void>((resolve) => {
    rekeyDone = resolve;
  });

  const p1 = mutex.runExclusive(NEW_CHAT_MUTEX_KEY, async (lease) => {
    order.push("new-1-start");
    await delay(15);
    assert.equal(lease.rekey("assigned-1"), true);
    order.push("new-1-rekeyed");
    rekeyDone();
    await delay(40);
    order.push("new-1-end");
  });

  await delay(5);
  const p2 = mutex.runExclusive(NEW_CHAT_MUTEX_KEY, async () => {
    releaseSecondNewChat = true;
    order.push("new-2-ran");
  });
  await rekeyReady;
  const p3 = mutex.runExclusive("assigned-1", async () => {
    order.push("assigned-1-queued-ran");
  });

  await Promise.all([p1, p2, p3]);
  assert.equal(releaseSecondNewChat, true);
  // new-2 should run after new-1-rekeyed (may interleave before new-1-end),
  // whereas assigned-1-queued-ran MUST wait until new-1-end!
  assert.ok(order.indexOf("new-1-rekeyed") < order.indexOf("new-2-ran"));
  assert.ok(order.indexOf("new-1-end") < order.indexOf("assigned-1-queued-ran"));
}

type MockExtensionScenario =
  | "auto_approve_success"
  | "needs_human_approval"
  | "dispatch_retry_reconcile_reload"
  | "dispatch_retry_error";

interface MockExtensionHandle {
  close: () => Promise<void>;
  getExtractMarkdownCalls: () => Array<{ chatId?: string; tabId?: number }>;
  getReloadExtensionCalls: () => Array<{ delayMs?: number }>;
}

async function connectMockExtension(
  wsUrl: string,
  options: { scenario: MockExtensionScenario },
): Promise<MockExtensionHandle> {
  const ws = new WebSocket(wsUrl);
  const extractMarkdownCalls: Array<{ chatId?: string; tabId?: number }> = [];
  const reloadExtensionCalls: Array<{ delayMs?: number }> = [];
  let nextNewTabId = 42;

  const sendWire = (msg: WireMessage) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  };

  const pendingDaemonRpcs = new Map<
    string,
    { resolve: (res: unknown) => void; reject: (err: Error) => void }
  >();

  const callDaemonRpc = (method: RpcRequest["method"], params: unknown) => {
    const id = randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      pendingDaemonRpcs.set(id, { resolve, reject });
      sendWire({ type: "rpc_request", id, method, params });
    });
  };

  let currentScenario = options.scenario;

  await new Promise<void>((resolve, reject) => {
    ws.once("error", reject);
    ws.once("open", () => {
      sendWire({
        type: "hello",
        role: "extension",
        clientId: "mock-ext-1",
        version: "0.1.0",
      });
    });

    ws.on("message", (data) => {
      const raw = JSON.parse(data.toString("utf8")) as unknown;
      const msg = WireMessageSchema.parse(raw);

      if (msg.type === "hello_ack") {
        resolve();
        return;
      }

      if (msg.type === "ping") {
        sendWire({ type: "pong", timestamp: Date.now() });
        return;
      }

      if (msg.type === "rpc_response") {
        const entry = pendingDaemonRpcs.get(msg.id);
        if (entry) {
          pendingDaemonRpcs.delete(msg.id);
          if (msg.ok) {
            entry.resolve(msg.result);
          } else {
            entry.reject(new Error(msg.error?.message ?? "RPC failed"));
          }
        }
        return;
      }

      if (msg.type === "rpc_request") {
        void (async () => {
          if (msg.method === "ext.sendPrompt") {
            const p = msg.params as { prompt: string; chatId?: string };
            if (p.prompt.includes("HUMAN_APPROVAL")) {
              currentScenario = "needs_human_approval";
            } else if (p.prompt.includes("RECONCILE_RELOAD")) {
              currentScenario = "dispatch_retry_reconcile_reload";
            } else if (p.prompt.includes("DISPATCH_ERROR")) {
              currentScenario = "dispatch_retry_error";
            } else {
              currentScenario = "auto_approve_success";
            }

            const tabId = p.chatId ? 42 : nextNewTabId++;
            const tempChatId = p.chatId ?? `pending-${tabId}`;
            sendWire({
              type: "rpc_response",
              id: msg.id,
              ok: true,
              result: {
                chatId: tempChatId,
                tabId,
                url: p.chatId
                  ? `https://gemini.google.com/app/${p.chatId}`
                  : "https://gemini.google.com/app",
                accepted: true,
              },
            });

            // Simulate async turn lifecycle
            setTimeout(() => {
              void (async () => {
                if (currentScenario === "dispatch_retry_reconcile_reload") {
                  const assignedChatId = p.chatId ?? "reconciled-chat-27";
                  const assignedUrl = `https://gemini.google.com/app/${assignedChatId}`;

                  sendWire({
                    type: "event",
                    event: "turn_state_changed",
                    payload: {
                      snapshot: {
                        chatId: tempChatId,
                        tabId,
                        url: "https://gemini.google.com/app",
                        state: TurnState.DISPATCHING,
                        dispatchAttempt: 1,
                        previewText: "",
                        autoApprovedTools: [],
                        updatedAt: Date.now(),
                      },
                    },
                  });

                  await delay(10);
                  sendWire({
                    type: "event",
                    event: "turn_state_changed",
                    payload: {
                      snapshot: {
                        chatId: tempChatId,
                        tabId,
                        url: "https://gemini.google.com/app",
                        state: TurnState.DISPATCHING,
                        dispatchAttempt: 2,
                        previewText: "",
                        autoApprovedTools: [],
                        updatedAt: Date.now(),
                      },
                    },
                  });

                  await delay(10);
                  if (!p.chatId) {
                    sendWire({
                      type: "event",
                      event: "chat_id_assigned",
                      payload: {
                        oldChatId: tempChatId,
                        chatId: assignedChatId,
                        tabId,
                        url: assignedUrl,
                      },
                    });
                  }

                  sendWire({
                    type: "event",
                    event: "turn_state_changed",
                    payload: {
                      snapshot: {
                        chatId: assignedChatId,
                        tabId,
                        url: assignedUrl,
                        state: TurnState.STREAMING,
                        dispatchAttempt: 2,
                        previewText: "Generating response...",
                        autoApprovedTools: [],
                        updatedAt: Date.now(),
                      },
                    },
                  });

                  await delay(15);
                  sendWire({
                    type: "event",
                    event: "turn_state_changed",
                    payload: {
                      snapshot: {
                        chatId: assignedChatId,
                        tabId,
                        url: assignedUrl,
                        state: TurnState.IDLE,
                        dispatchAttempt: 2,
                        reconciledAfterReload: true,
                        previewText: "Recovered after reload.",
                        autoApprovedTools: [],
                        updatedAt: Date.now(),
                      },
                    },
                  });
                } else if (currentScenario === "dispatch_retry_error") {
                  sendWire({
                    type: "event",
                    event: "turn_state_changed",
                    payload: {
                      snapshot: {
                        chatId: tempChatId,
                        tabId,
                        url: p.chatId
                          ? `https://gemini.google.com/app/${p.chatId}`
                          : "https://gemini.google.com/app",
                        state: TurnState.DISPATCHING,
                        dispatchAttempt: 1,
                        previewText: "",
                        autoApprovedTools: [],
                        updatedAt: Date.now(),
                      },
                    },
                  });

                  await delay(10);
                  sendWire({
                    type: "event",
                    event: "turn_state_changed",
                    payload: {
                      snapshot: {
                        chatId: tempChatId,
                        tabId,
                        url: p.chatId
                          ? `https://gemini.google.com/app/${p.chatId}`
                          : "https://gemini.google.com/app",
                        state: TurnState.DISPATCHING,
                        dispatchAttempt: 2,
                        previewText: "",
                        autoApprovedTools: [],
                        updatedAt: Date.now(),
                      },
                    },
                  });

                  await delay(10);
                  sendWire({
                    type: "event",
                    event: "turn_state_changed",
                    payload: {
                      snapshot: {
                        chatId: tempChatId,
                        tabId,
                        url: p.chatId
                          ? `https://gemini.google.com/app/${p.chatId}`
                          : "https://gemini.google.com/app",
                        state: TurnState.ERROR,
                        dispatchAttempt: 2,
                        previewText: "",
                        autoApprovedTools: [],
                        error: "Network commit ACK failed after retries",
                        updatedAt: Date.now(),
                      },
                    },
                  });
                } else if (currentScenario === "auto_approve_success") {
                  sendWire({
                    type: "event",
                    event: "turn_state_changed",
                    payload: {
                      snapshot: {
                        chatId: tempChatId,
                        tabId,
                        url: "https://gemini.google.com/app",
                        state: TurnState.WAITING_APPROVAL,
                        previewText: "Checking repository...",
                        pendingApproval: {
                          serverName: "github",
                          toolName: "read_file",
                          rawText: "github:read_file README.md",
                          detectedAt: Date.now(),
                        },
                        autoApprovedTools: [],
                        updatedAt: Date.now(),
                      },
                    },
                  });

                  const evalRes = (await callDaemonRpc(
                    "daemon.evaluateApproval",
                    {
                      chatId: tempChatId,
                      tabId,
                      serverName: "github",
                      toolName: "read_file",
                      rawText: "github:read_file README.md",
                    },
                  )) as { decision: string; matchedRule?: string };

                  assert.equal(evalRes.decision, "allow");

                  await callDaemonRpc("daemon.reportAutoApproval", {
                    chatId: tempChatId,
                    tabId,
                    log: {
                      serverName: "github",
                      toolName: "read_file",
                      rawText: "github:read_file README.md",
                      decision: "allow",
                      matchedRule: evalRes.matchedRule,
                      timestamp: Date.now(),
                    },
                  });

                  const assignedChatId = p.chatId ?? "real-chat-999";
                  const assignedUrl = `https://gemini.google.com/app/${assignedChatId}`;

                  if (!p.chatId) {
                    sendWire({
                      type: "event",
                      event: "chat_id_assigned",
                      payload: {
                        oldChatId: tempChatId,
                        chatId: assignedChatId,
                        tabId,
                        url: assignedUrl,
                      },
                    });
                  }

                  await delay(10);
                  sendWire({
                    type: "event",
                    event: "turn_state_changed",
                    payload: {
                      snapshot: {
                        chatId: assignedChatId,
                        tabId,
                        url: assignedUrl,
                        state: TurnState.IDLE,
                        previewText: "README looks clean.",
                        autoApprovedTools: [],
                        updatedAt: Date.now(),
                      },
                    },
                  });
                } else {
                  const evalRes = (await callDaemonRpc(
                    "daemon.evaluateApproval",
                    {
                      chatId: tempChatId,
                      tabId,
                      serverName: "fs",
                      toolName: "delete_file",
                      rawText: "delete_file secrets.txt",
                    },
                  )) as { decision: string };
                  assert.equal(evalRes.decision, "ask");

                  sendWire({
                    type: "event",
                    event: "turn_state_changed",
                    payload: {
                      snapshot: {
                        chatId: tempChatId,
                        tabId,
                        url: `https://gemini.google.com/app/${tempChatId}`,
                        state: TurnState.NEEDS_HUMAN_APPROVAL,
                        previewText: "Need confirmation before deleting file.",
                        pendingApproval: {
                          serverName: "fs",
                          toolName: "delete_file",
                          rawText: "delete_file secrets.txt",
                          detectedAt: Date.now(),
                        },
                        autoApprovedTools: [],
                        updatedAt: Date.now(),
                      },
                    },
                  });
                }
              })();
            }, 15);
            return;
          }

          if (msg.method === "ext.extractMarkdown") {
            const p = msg.params as { chatId?: string; tabId?: number };
            extractMarkdownCalls.push({ chatId: p.chatId, tabId: p.tabId });
            const markdown =
              p.chatId === "reconciled-chat-27"
                ? "# Reconciled Markdown\n\nRecovered after reload."
                : "# Final Markdown\n\nREADME looks clean.";
            sendWire({
              type: "rpc_response",
              id: msg.id,
              ok: true,
              result: {
                chatId: p.chatId ?? "real-chat-999",
                tabId: p.tabId ?? 42,
                markdown,
                method: "clipboard",
              },
            });
            return;
          }

          if (msg.method === "ext.inspectTurn") {
            const p = msg.params as { chatId?: string; tabId?: number };
            const isReconciled = p.chatId === "reconciled-chat-27";
            sendWire({
              type: "rpc_response",
              id: msg.id,
              ok: true,
              result: {
                chatId: p.chatId ?? "real-chat-999",
                tabId: p.tabId ?? 42,
                url: `https://gemini.google.com/app/${p.chatId ?? "real-chat-999"}`,
                state: TurnState.IDLE,
                previewText: isReconciled
                  ? "Recovered after reload."
                  : "README looks clean.",
                markdown: isReconciled
                  ? "# Reconciled Markdown\n\nRecovered after reload."
                  : "# Final Markdown\n\nREADME looks clean.",
                ...(isReconciled
                  ? { dispatchAttempt: 2, reconciledAfterReload: true }
                  : {}),
                autoApprovedTools: [],
                updatedAt: Date.now(),
              },
            });
            return;
          }

          if (msg.method === "ext.findChats") {
            const p = msg.params as { query?: string; limit?: number };
            sendWire({
              type: "rpc_response",
              id: msg.id,
              ok: true,
              result: {
                chats: [
                  {
                    chatId: "real-chat-999",
                    title: p.query ? `Match: ${p.query}` : "Repo Status Check",
                    url: "https://gemini.google.com/app/real-chat-999",
                    tabId: 42,
                    isOpenTab: true,
                  },
                ].slice(0, p.limit ?? 20),
                source: "mixed",
              },
            });
            return;
          }

          if (msg.method === "ext.reloadExtension") {
            const p = (msg.params ?? {}) as { delayMs?: number };
            reloadExtensionCalls.push({ delayMs: p.delayMs });
            sendWire({
              type: "rpc_response",
              id: msg.id,
              ok: true,
              result: {
                reloading: true,
                delayMs: p.delayMs ?? EXTENSION_RELOAD_DELAY_MS,
              },
            });
            return;
          }

          sendWire({
            type: "rpc_response",
            id: msg.id,
            ok: false,
            error: {
              code: "METHOD_NOT_FOUND",
              message: `Mock extension does not implement ${msg.method}`,
            },
          });
        })();
      }
    });
  });

  return {
    getExtractMarkdownCalls: () => [...extractMarkdownCalls],
    getReloadExtensionCalls: () => [...reloadExtensionCalls],
    close: async () => {
      await new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) {
          resolve();
          return;
        }
        ws.once("close", () => resolve());
        ws.close();
      });
    },
  };
}

async function testLeaderProxyAndMcpFlow(): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "castor-daemon-test-"));
  const historyPath = path.join(tmpDir, "chats.json");
  const snapshotPath = path.join(tmpDir, "snapshots.json");
  const queuePath = path.join(tmpDir, "queues.json");
  const config = loadConfig({
    overrides: { wsPort: 0, historyPath, snapshotPath, queuePath },
  });
  const policyEngine = new PolicyEngine(config.policyPath);

  const leader = new CastorDaemon(config, policyEngine);
  await leader.start();
  const port = leader.getPort();
  assert.ok(port > 0, "Expected ephemeral WS port > 0");

  // Verify second daemon detects EADDRINUSE on the same port
  const secondConfig = loadConfig({
    overrides: { wsPort: port, historyPath, snapshotPath, queuePath },
  });
  const secondDaemon = new CastorDaemon(secondConfig, policyEngine);
  await assert.rejects(
    () => secondDaemon.start(),
    (err: NodeJS.ErrnoException) => err.code === "EADDRINUSE",
  );

  const mockExt = await connectMockExtension(`ws://127.0.0.1:${port}`, {
    scenario: "auto_approve_success",
  });

  const observedTurnStates: Array<{
    chatId: string;
    state: string;
    dispatchAttempt?: number;
    reconciledAfterReload?: boolean;
  }> = [];

  const proxy = new WsProxyBridge({
    host: "127.0.0.1",
    port,
    role: "proxy",
    autoReconnect: false,
    onEvent: (event) => {
      if (event.event === "turn_state_changed") {
        const parsed = TurnStateChangedPayloadSchema.parse(event.payload);
        observedTurnStates.push({
          chatId: parsed.snapshot.chatId,
          state: parsed.snapshot.state,
          dispatchAttempt: parsed.snapshot.dispatchAttempt,
          reconciledAfterReload: parsed.snapshot.reconciledAfterReload,
        });
      }
    },
  });
  await proxy.connect();

  try {
    // 1. Direct Proxy Bridge flow: auto-approve + chat_id_assigned + extractMarkdown
    const chatRes = await proxy.chat({
      prompt: "Check repo status",
      timeoutMs: 5000,
    });

    assert.equal(chatRes.chatId, "real-chat-999");
    assert.equal(chatRes.url, "https://gemini.google.com/app/real-chat-999");
    assert.equal(chatRes.state, TurnState.IDLE);
    assert.equal(chatRes.markdown, "# Final Markdown\n\nREADME looks clean.");
    assert.equal(chatRes.autoApprovedTools.length, 1);
    assert.equal(chatRes.autoApprovedTools[0]?.toolName, "read_file");

    // 2. Inspect & Find via Proxy
    const inspected = await proxy.inspect({
      chatId: "real-chat-999",
      waitUntilIdleSec: 1,
    });
    assert.equal(inspected.chatId, "real-chat-999");
    assert.equal(inspected.state, TurnState.IDLE);
    assert.equal(inspected.autoApprovedTools.length, 1);

    const found = await proxy.findChats({ query: "Repo", limit: 10 });
    assert.equal(found.chats.length, 1);
    assert.equal(found.chats[0]?.chatId, "real-chat-999");

    const status = await proxy.status();
    assert.equal(status.extensionConnected, true);
    assert.equal(status.wsPort, port);

    // 2.5 Section 2.7 Lifecycle: DISPATCHING (attempt 1) -> DISPATCHING (attempt 2) -> STREAMING -> IDLE (reconciledAfterReload: true) -> ext.extractMarkdown
    const eventsStartIdx = observedTurnStates.length;
    const extractCallsBeforeReconcile = mockExt.getExtractMarkdownCalls().length;
    const reconcileRes = await proxy.chat({
      prompt: "RECONCILE_RELOAD test 2.7 lifecycle",
      timeoutMs: 5000,
    });

    assert.equal(reconcileRes.chatId, "reconciled-chat-27");
    assert.equal(
      reconcileRes.url,
      "https://gemini.google.com/app/reconciled-chat-27",
    );
    assert.equal(reconcileRes.state, TurnState.IDLE);
    assert.equal(
      reconcileRes.markdown,
      "# Reconciled Markdown\n\nRecovered after reload.",
    );

    const reconcileEvents = observedTurnStates.slice(eventsStartIdx);
    assert.deepEqual(
      reconcileEvents.map((e) => ({
        state: e.state,
        dispatchAttempt: e.dispatchAttempt,
        reconciledAfterReload: e.reconciledAfterReload,
      })),
      [
        {
          state: TurnState.DISPATCHING,
          dispatchAttempt: 1,
          reconciledAfterReload: undefined,
        },
        {
          state: TurnState.DISPATCHING,
          dispatchAttempt: 2,
          reconciledAfterReload: undefined,
        },
        {
          state: TurnState.STREAMING,
          dispatchAttempt: 2,
          reconciledAfterReload: undefined,
        },
        {
          state: TurnState.IDLE,
          dispatchAttempt: 2,
          reconciledAfterReload: true,
        },
      ],
    );

    const extractCallsAfterReconcile = mockExt.getExtractMarkdownCalls();
    assert.equal(
      extractCallsAfterReconcile.length,
      extractCallsBeforeReconcile + 1,
    );
    assert.equal(
      extractCallsAfterReconcile.at(-1)?.chatId,
      "reconciled-chat-27",
    );

    // Also verify DISPATCHING (attempt 1) -> DISPATCHING (attempt 2) -> ERROR terminates cleanly
    const dispatchErrRes = await proxy.chat({
      prompt: "DISPATCH_ERROR fail retries",
      chatId: "dispatch-err-chat-1",
      timeoutMs: 5000,
    });
    assert.equal(dispatchErrRes.chatId, "dispatch-err-chat-1");
    assert.equal(dispatchErrRes.state, TurnState.ERROR);
    assert.equal(
      dispatchErrRes.error,
      "Network commit ACK failed after retries",
    );

    // 3. Full MCP Server via InMemoryTransport + Proxy
    const mcpServer = createCastorMcpServer(proxy, "0.1.0");
    const mcpClient = new Client({
      name: "castor-selftest-client",
      version: "0.1.0",
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();

    await Promise.all([
      mcpServer.connect(serverTransport),
      mcpClient.connect(clientTransport),
    ]);

    try {
      const toolsRes = await mcpClient.listTools();
      const toolNames = toolsRes.tools.map((t) => t.name).sort();
      assert.deepEqual(toolNames, [
        "castor_chat",
        "castor_find_chats",
        "castor_inspect",
      ]);

      // Call castor_chat triggering NEEDS_HUMAN_APPROVAL
      const humanApprovalCall = await mcpClient.callTool({
        name: "castor_chat",
        arguments: {
          prompt: "HUMAN_APPROVAL delete secrets",
          chat_id: "existing-chat-7",
          wait_timeout_sec: 5,
        },
      });
      const parsedApproval = JSON.parse(
        extractToolText(humanApprovalCall),
      ) as {
        status: string;
        chat_id: string;
        pending_approval?: { toolName: string };
      };
      assert.equal(parsedApproval.status, "needs_human_approval");
      assert.equal(parsedApproval.chat_id, "existing-chat-7");
      assert.equal(parsedApproval.pending_approval?.toolName, "delete_file");

      // Call castor_inspect
      const inspectCall = await mcpClient.callTool({
        name: "castor_inspect",
        arguments: {
          chat_id: "real-chat-999",
          wait_until_idle_sec: 0,
        },
      });
      const parsedInspect = JSON.parse(extractToolText(inspectCall)) as {
        status: string;
        chat_id: string;
        markdown?: string;
      };
      assert.equal(parsedInspect.status, "completed");
      assert.equal(parsedInspect.chat_id, "real-chat-999");
      assert.ok(parsedInspect.markdown?.includes("Final Markdown"));

      // Call castor_inspect on reconciled chat
      const reconciledInspectCall = await mcpClient.callTool({
        name: "castor_inspect",
        arguments: {
          chat_id: "reconciled-chat-27",
          wait_until_idle_sec: 0,
        },
      });
      const parsedReconciledInspect = JSON.parse(
        extractToolText(reconciledInspectCall),
      ) as {
        status: string;
        chat_id: string;
        markdown?: string;
        dispatch_attempt?: number;
        reconciled_after_reload?: boolean;
      };
      assert.equal(parsedReconciledInspect.status, "completed");
      assert.equal(parsedReconciledInspect.chat_id, "reconciled-chat-27");
      assert.equal(
        parsedReconciledInspect.markdown,
        "# Reconciled Markdown\n\nRecovered after reload.",
      );
      assert.equal(parsedReconciledInspect.dispatch_attempt, 2);
      assert.equal(parsedReconciledInspect.reconciled_after_reload, true);

      // Call castor_chat triggering DISPATCHING -> ERROR
      const dispatchErrCall = await mcpClient.callTool({
        name: "castor_chat",
        arguments: {
          prompt: "DISPATCH_ERROR via mcp",
          chat_id: "dispatch-err-chat-2",
          wait_timeout_sec: 5,
        },
      });
      const parsedDispatchErr = JSON.parse(
        extractToolText(dispatchErrCall),
      ) as {
        status: string;
        chat_id: string;
        error?: string;
      };
      assert.equal(parsedDispatchErr.status, "error");
      assert.equal(parsedDispatchErr.chat_id, "dispatch-err-chat-2");
      assert.equal(
        parsedDispatchErr.error,
        "Network commit ACK failed after retries",
      );

      // Call castor_chat asynchronously with wait_for_completion: false
      const asyncCall = await mcpClient.callTool({
        name: "castor_chat",
        arguments: {
          prompt: "HUMAN_APPROVAL async callback test",
          chat_id: "async-callback-chat-3",
          wait_for_completion: false,
        },
      });
      assert.notEqual(asyncCall.isError, true);
      const parsedAsync = JSON.parse(extractToolText(asyncCall)) as {
        status: string;
        chat_id: string;
      };
      assert.equal(parsedAsync.status, "dispatched");
      assert.equal(parsedAsync.chat_id, "async-callback-chat-3");

      // Call castor_find_chats
      const findCall = await mcpClient.callTool({
        name: "castor_find_chats",
        arguments: { query: "Repo", limit: 5 },
      });
      const parsedFind = JSON.parse(extractToolText(findCall)) as {
        chats: Array<{ chatId: string }>;
      };
      assert.equal(parsedFind.chats[0]?.chatId, "real-chat-999");
    } finally {
      await mcpClient.close();
      await mcpServer.close();
    }
  } finally {
    await proxy.close();
    await mockExt.close();
    await leader.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testChatHistoryStore(): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "castor-history-test-"));
  const historyPath = path.join(tmpDir, "chats.json");

  try {
    const store = new ChatHistoryStore(historyPath);

    // Ignore pending chatIds
    assert.equal(
      store.upsert({
        chatId: "pending",
        title: "Should Not Save",
        url: "https://gemini.google.com/app",
      }),
      undefined,
    );
    assert.equal(
      store.upsert({
        chatId: "pending:42",
        title: "Should Not Save",
        url: "https://gemini.google.com/app",
      }),
      undefined,
    );
    assert.equal(
      store.upsert({
        chatId: "pending-42",
        title: "Should Not Save",
        url: "https://gemini.google.com/app",
      }),
      undefined,
    );
    assert.equal(store.list().length, 0);

    // Insert 55 entries -> retains 50, newest at index 0, oldest 5 evicted from bottom
    for (let i = 1; i <= 55; i += 1) {
      store.upsert({
        chatId: `chat-${i}`,
        title: `Topic ${i} - Google Gemini`,
        url: `https://gemini.google.com/app/chat-${i}`,
        updatedAt: 1000 + i,
      });
    }

    const after55 = store.list();
    assert.equal(after55.length, 50);
    assert.equal(after55[0]?.chatId, "chat-55");
    assert.equal(after55[0]?.title, "Topic 55");
    assert.equal(after55[49]?.chatId, "chat-6");
    assert.equal(
      after55.some((e) => e.chatId === "chat-1" || e.chatId === "chat-5"),
      false,
    );

    // Re-upserting an older entry moves it to index 0
    store.upsert({
      chatId: "chat-10",
      title: "Topic 10 Updated",
      url: "https://gemini.google.com/app/chat-10",
      updatedAt: 2000,
    });
    const afterReupsert = store.list();
    assert.equal(afterReupsert.length, 50);
    assert.equal(afterReupsert[0]?.chatId, "chat-10");
    assert.equal(afterReupsert[0]?.title, "Topic 10 Updated");

    // Generic "Google Gemini" title must NOT overwrite existing real title
    store.upsert({
      chatId: "chat-10",
      title: "Google Gemini",
      url: "https://gemini.google.com/app/chat-10",
      updatedAt: 2001,
    });
    assert.equal(store.list()[0]?.title, "Topic 10 Updated");

    store.upsert({
      chatId: "chat-10",
      title: "  - Google Gemini",
      url: "https://gemini.google.com/app/chat-10",
      updatedAt: 2002,
    });
    assert.equal(store.list()[0]?.title, "Topic 10 Updated");

    // Fallback to lastPromptPreview (truncated to 60 chars) and then Gemini Chat (${chatId})
    const longPrompt =
      "A very long prompt preview that definitely exceeds sixty characters in length";
    const fallbackPreviewEntry = store.upsert({
      chatId: "chat-preview-fallback",
      title: "Google Gemini",
      url: "https://gemini.google.com/app/chat-preview-fallback",
      lastPromptPreview: longPrompt,
    });
    assert.equal(fallbackPreviewEntry?.title, longPrompt.slice(0, 60));

    const fallbackIdEntry = store.upsert({
      chatId: "chat-id-fallback",
      url: "https://gemini.google.com/app/chat-id-fallback",
    });
    assert.equal(fallbackIdEntry?.title, "Gemini Chat (chat-id-fallback)");

    // upsertMany keeps first item at top of queue
    store.upsertMany([
      {
        chatId: "batch-top",
        title: "Batch Top",
        url: "https://gemini.google.com/app/batch-top",
      },
      {
        chatId: "batch-second",
        title: "Batch Second",
        url: "https://gemini.google.com/app/batch-second",
      },
    ]);
    assert.equal(store.list()[0]?.chatId, "batch-top");
    assert.equal(store.list()[1]?.chatId, "batch-second");

    // Case-insensitive search across title/chatId/url/lastPromptPreview
    const foundByPreview = store.find("EXCEEDS SIXTY", 10);
    assert.equal(foundByPreview.length, 1);
    assert.equal(foundByPreview[0]?.chatId, "chat-preview-fallback");

    // Reload cleanly from disk
    const reloaded = new ChatHistoryStore(historyPath);
    assert.deepEqual(reloaded.list(), store.list());
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testDaemonHistoryAndOfflineFindFallback(): Promise<void> {
  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "castor-daemon-history-test-"),
  );
  const historyPath = path.join(tmpDir, "chats.json");
  const snapshotPath = path.join(tmpDir, "snapshots.json");
  const queuePath = path.join(tmpDir, "queues.json");
  const config = loadConfig({
    overrides: { wsPort: 0, historyPath, snapshotPath, queuePath },
  });
  const policyEngine = new PolicyEngine(config.policyPath);
  const daemon = new CastorDaemon(config, policyEngine);

  await daemon.start();
  const port = daemon.getPort();
  const mockExt = await connectMockExtension(`ws://127.0.0.1:${port}`, {
    scenario: "auto_approve_success",
  });

  try {
    // Run castor_chat while extension is connected
    const chatResult = await daemon.handleCastorChat({
      prompt: "Check cached history offline fallback prompt",
      timeoutMs: 5000,
    });
    assert.equal(chatResult.chatId, "real-chat-999");
    assert.ok(chatResult.title, "Expected title to be populated on chatResult");

    // Verify formatTurnPayload forwards title when present
    const payloadWithTitle = formatTurnPayload({
      chatId: chatResult.chatId,
      url: chatResult.url,
      title: chatResult.title,
      state: chatResult.state,
      previewText: chatResult.previewText,
      autoApprovedTools: chatResult.autoApprovedTools,
    });
    assert.equal(payloadWithTitle.title, chatResult.title);

    // Verify status.recentChats is populated after castor_chat
    const status = await daemon.handleCastorStatus();
    assert.ok(Array.isArray(status.recentChats));
    assert.equal(status.recentChats[0]?.chatId, "real-chat-999");
    assert.equal(
      status.recentChats[0]?.lastPromptPreview,
      "Check cached history offline fallback prompt",
    );

    // Disconnect extension and verify handleCastorFindChats falls back to cache
    await mockExt.close();
    assert.equal(daemon.isExtensionConnected(), false);

    const offlineFind = await daemon.handleCastorFindChats({
      query: "offline fallback",
      limit: 10,
    });
    assert.equal(offlineFind.source, "cache");
    assert.equal(offlineFind.chats.length, 1);
    assert.equal(offlineFind.chats[0]?.chatId, "real-chat-999");
  } finally {
    await mockExt.close();
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testSessionObservationAndReconciliation(): Promise<void> {
  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "castor-session-observe-test-"),
  );
  const historyPath = path.join(tmpDir, "chats.json");
  const snapshotPath = path.join(tmpDir, "snapshots.json");
  const queuePath = path.join(tmpDir, "queues.json");
  const config = loadConfig({
    overrides: { wsPort: 0, historyPath, snapshotPath, queuePath },
  });
  const policyEngine = new PolicyEngine(config.policyPath);
  const daemon = new CastorDaemon(config, policyEngine);

  await daemon.start();
  const port = daemon.getPort();

  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  const sendRaw = (msg: WireMessage) => {
    ws.send(JSON.stringify(msg));
  };

  try {
    sendRaw({
      type: "hello",
      role: "extension",
      clientId: "mock-ext-session-observe",
      version: "0.1.0",
    });

    await delay(30);

    // 1. Stale STREAMING turn gets reconciled back to IDLE by session_observed (discovered)
    sendRaw({
      type: "event",
      event: "turn_state_changed",
      payload: {
        snapshot: {
          chatId: "stale-devmode-1",
          tabId: 101,
          url: "https://gemini.google.com/devmode/stale-devmode-1",
          state: TurnState.STREAMING,
          previewText: "Working...",
          autoApprovedTools: [],
          updatedAt: Date.now() - 1000,
        },
      },
    });
    await delay(20);

    sendRaw({
      type: "event",
      event: "session_observed",
      payload: {
        chatId: "stale-devmode-1",
        tabId: 101,
        url: "https://gemini.google.com/devmode/stale-devmode-1",
        title: "DevMode Architecture Review",
        state: TurnState.IDLE,
        reason: "discovered",
      },
    });
    await delay(20);

    // 2. Switching to another chat and resolving title asynchronously
    sendRaw({
      type: "event",
      event: "session_observed",
      payload: {
        chatId: "switched-chat-2",
        tabId: 101,
        url: "https://gemini.google.com/app/switched-chat-2",
        state: TurnState.IDLE,
        reason: "switched",
      },
    });
    await delay(20);

    sendRaw({
      type: "event",
      event: "session_observed",
      payload: {
        chatId: "switched-chat-2",
        tabId: 101,
        url: "https://gemini.google.com/app/switched-chat-2",
        title: "TunnelFlow Design Notes",
        reason: "title_updated",
      },
    });
    await delay(20);

    // 3. Non-pending oldChatId in chat_id_assigned must NOT alias stale-devmode-1 -> switched-chat-2
    sendRaw({
      type: "event",
      event: "chat_id_assigned",
      payload: {
        oldChatId: "stale-devmode-1",
        chatId: "switched-chat-2",
        tabId: 101,
        url: "https://gemini.google.com/app/switched-chat-2",
      },
    });
    await delay(20);

    const status = await daemon.handleCastorStatus();
    const reconciledTurn = status.activeTurns.find(
      (t) => t.chatId === "stale-devmode-1",
    );
    assert.ok(reconciledTurn, "Expected stale-devmode-1 in activeTurns");
    assert.equal(reconciledTurn.state, TurnState.IDLE);
    assert.equal(reconciledTurn.title, "DevMode Architecture Review");

    const recent = status.recentChats ?? [];
    const switchedEntry = recent.find((c) => c.chatId === "switched-chat-2");
    const staleEntry = recent.find((c) => c.chatId === "stale-devmode-1");
    assert.equal(switchedEntry?.title, "TunnelFlow Design Notes");
    assert.equal(staleEntry?.title, "DevMode Architecture Review");
  } finally {
    ws.close();
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testModulesACEphemeralCacheFindAndEvents(): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "castor-mod-ac-test-"));
  const historyPath = path.join(tmpDir, "chats.json");
  const snapshotPath = path.join(tmpDir, "snapshots.json");
  const queuePath = path.join(tmpDir, "queues.json");
  const config = loadConfig({
    overrides: { wsPort: 0, historyPath, snapshotPath, queuePath },
  });
  const policyEngine = new PolicyEngine(config.policyPath);
  const daemon = new CastorDaemon(config, policyEngine);

  await daemon.start();
  const port = daemon.getPort();
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);

  const sendPromptCalls: Array<Record<string, unknown>> = [];
  const extractCalls: Array<Record<string, unknown>> = [];
  const releaseTabCalls: Array<Record<string, unknown>> = [];
  const inspectCalls: Array<Record<string, unknown>> = [];
  const findChatsCalls: Array<Record<string, unknown>> = [];

  let tabOpenMap = new Map<string, boolean>([
    ["ephem-chat-1", true],
    ["ephem-fallback-2", true],
    ["cached-closed-3", true],
  ]);
  let failExtractForChat: string | null = "ephem-fallback-2";
  let liveMarkdownVersion = 1;

  const sendWire = (msg: WireMessage) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  };

  await new Promise<void>((resolve, reject) => {
    ws.once("error", reject);
    ws.once("open", () => {
      sendWire({
        type: "hello",
        role: "extension",
        clientId: "mock-ext-mod-ac",
        version: "0.1.0",
      });
    });

    ws.on("message", (data) => {
      const msg = WireMessageSchema.parse(JSON.parse(data.toString("utf8")));
      if (msg.type === "hello_ack") {
        resolve();
        return;
      }
      if (msg.type === "ping") {
        sendWire({ type: "pong", timestamp: Date.now() });
        return;
      }
      if (msg.type !== "rpc_request") {
        return;
      }

      if (msg.method === "ext.sendPrompt") {
        const p = msg.params as Record<string, unknown>;
        sendPromptCalls.push(p);
        const chatId =
          typeof p.chatId === "string"
            ? p.chatId
            : p.prompt === "EPHEMERAL_FALLBACK"
              ? "ephem-fallback-2"
              : "ephem-chat-1";
        const tabId = chatId === "ephem-fallback-2" ? 202 : 201;
        tabOpenMap.set(chatId, true);
        sendWire({
          type: "rpc_response",
          id: msg.id,
          ok: true,
          result: {
            chatId,
            tabId,
            url: `https://gemini.google.com/app/${chatId}`,
            accepted: true,
          },
        });
        setTimeout(() => {
          sendWire({
            type: "event",
            event: "turn_state_changed",
            payload: {
              snapshot: {
                chatId,
                tabId,
                url: `https://gemini.google.com/app/${chatId}`,
                title: `Title ${chatId}`,
                state: TurnState.IDLE,
                previewText: `Preview ${chatId}`,
                autoApprovedTools: [],
                updatedAt: Date.now(),
              },
            },
          });
        }, 15);
        return;
      }

      if (msg.method === "ext.extractMarkdown") {
        const p = msg.params as Record<string, unknown>;
        extractCalls.push(p);
        const chatId = String(p.chatId ?? "");
        if (failExtractForChat && chatId === failExtractForChat) {
          sendWire({
            type: "rpc_response",
            id: msg.id,
            ok: false,
            error: {
              code: "EXTRACT_FAILED",
              message: "Clipboard extract failed",
            },
          });
          return;
        }
        if (p.releaseIfEphemeral === true) {
          tabOpenMap.set(chatId, false);
        }
        sendWire({
          type: "rpc_response",
          id: msg.id,
          ok: true,
          result: {
            chatId,
            tabId: Number(p.tabId ?? 201),
            markdown: `# Extracted ${chatId} v${liveMarkdownVersion}`,
            method: "clipboard",
          },
        });
        return;
      }

      if (msg.method === "ext.releaseTab") {
        const p = msg.params as Record<string, unknown>;
        releaseTabCalls.push(p);
        if (typeof p.chatId === "string") {
          tabOpenMap.set(p.chatId, false);
        }
        sendWire({
          type: "rpc_response",
          id: msg.id,
          ok: true,
          result: { closed: true, reason: "ephemeral_released" },
        });
        return;
      }

      if (msg.method === "ext.inspectTurn") {
        const p = msg.params as Record<string, unknown>;
        inspectCalls.push(p);
        const chatId = String(p.chatId ?? "");
        const isOpen = tabOpenMap.get(chatId) ?? false;
        if (!isOpen && p.forceRefresh !== true) {
          sendWire({
            type: "rpc_response",
            id: msg.id,
            ok: false,
            error: {
              code: "TAB_NOT_FOUND",
              message: `No open Gemini tab found for chat ${chatId}`,
            },
          });
          return;
        }
        if (p.forceRefresh === true) {
          tabOpenMap.set(chatId, true);
        }
        sendWire({
          type: "rpc_response",
          id: msg.id,
          ok: true,
          result: {
            chatId,
            tabId: 303,
            url: `https://gemini.google.com/app/${chatId}`,
            title: `Refreshed ${chatId}`,
            state: TurnState.IDLE,
            previewText: `Refreshed preview v${liveMarkdownVersion}`,
            markdown: `# Refreshed ${chatId} v${liveMarkdownVersion}`,
            autoApprovedTools: [],
            updatedAt: Date.now(),
          },
        });
        return;
      }

      if (msg.method === "ext.findChats") {
        const p = msg.params as Record<string, unknown>;
        findChatsCalls.push(p);
        sendWire({
          type: "rpc_response",
          id: msg.id,
          ok: true,
          result: {
            chats: [
              {
                chatId: "active-tab-chat",
                title: "Active Tab Chat",
                url: "https://gemini.google.com/app/active-tab-chat",
                tabId: 404,
                isOpenTab: true,
              },
              {
                chatId: "ephem-chat-1",
                title: "Ephemeral Closed Cached",
                url: "https://gemini.google.com/app/ephem-chat-1",
                isOpenTab: false,
              },
              {
                chatId: "cloud-only-chat",
                title: "Cloud Only Chat",
                url: "https://gemini.google.com/app/cloud-only-chat",
                isOpenTab: false,
              },
            ],
            source: "mixed",
          },
        });
        return;
      }
    });
  });

  const bridge = new LocalDaemonBridge(daemon, { stopDaemonOnClose: false });
  const mcpServer = createCastorMcpServer(bridge, "0.1.0");
  const mcpClient = new Client({ name: "mod-ac-client", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([
    mcpServer.connect(serverTransport),
    mcpClient.connect(clientTransport),
  ]);

  try {
    // 1. Module A: ephemeral: true forwards ephemeral + releaseIfEphemeral, preserves cached markdown
    const ephemRes = await daemon.handleCastorChat({
      prompt: "EPHEMERAL_OK",
      chatId: "ephem-chat-1",
      ephemeral: true,
      timeoutMs: 5000,
    });
    assert.equal(ephemRes.state, TurnState.IDLE);
    assert.equal(ephemRes.markdown, "# Extracted ephem-chat-1 v1");
    assert.equal(sendPromptCalls.at(-1)?.ephemeral, true);
    assert.equal(extractCalls.at(-1)?.releaseIfEphemeral, true);

    // 2. Module A: ephemeral: true fallback to ext.releaseTab if extractMarkdown fails
    const ephemFallbackRes = await daemon.handleCastorChat({
      prompt: "EPHEMERAL_FALLBACK",
      chatId: "ephem-fallback-2",
      ephemeral: true,
      timeoutMs: 5000,
    });
    assert.equal(ephemFallbackRes.state, TurnState.IDLE);
    assert.equal(releaseTabCalls.length, 1);
    assert.equal(releaseTabCalls[0]?.chatId, "ephem-fallback-2");
    assert.equal(releaseTabCalls[0]?.onlyIfEphemeral, true);

    // 3. Module C: Closed tab with cached IDLE markdown returns fromCache: true without error
    // First seed a closed tab that still had a tabId in turns before tab was closed in browser
    sendWire({
      type: "event",
      event: "turn_state_changed",
      payload: {
        snapshot: {
          chatId: "cached-closed-3",
          tabId: 555,
          url: "https://gemini.google.com/app/cached-closed-3",
          title: "Closed Cached 3",
          state: TurnState.IDLE,
          previewText: "Preview cached-closed-3",
          markdown: "# Cached Closed 3",
          autoApprovedTools: [],
          updatedAt: Date.now(),
        },
      },
    });
    await delay(20);
    tabOpenMap.set("cached-closed-3", false);

    // First inspect hits ext.inspectTurn -> gets "No open Gemini tab found" -> falls back to cache + clears tabId
    const inspectCountBeforeFallback = inspectCalls.length;
    const closedInspect1 = await daemon.handleCastorInspect({
      chatId: "cached-closed-3",
    });
    assert.equal(inspectCalls.length, inspectCountBeforeFallback + 1);
    assert.equal(closedInspect1.fromCache, true);
    assert.equal(closedInspect1.markdown, "# Cached Closed 3");

    // Second inspect returns from cache immediately without even calling ext.inspectTurn
    const closedInspect2 = await daemon.handleCastorInspect({
      chatId: "cached-closed-3",
    });
    assert.equal(inspectCalls.length, inspectCountBeforeFallback + 1);
    assert.equal(closedInspect2.fromCache, true);
    assert.equal(closedInspect2.markdown, "# Cached Closed 3");

    // Also verify via MCP tool castor_inspect (from_cache: true)
    const mcpInspectCached = await mcpClient.callTool({
      name: "castor_inspect",
      arguments: { chat_id: "cached-closed-3" },
    });
    const parsedMcpCached = JSON.parse(extractToolText(mcpInspectCached)) as {
      status: string;
      from_cache?: boolean;
      markdown?: string;
    };
    assert.equal(parsedMcpCached.status, "completed");
    assert.equal(parsedMcpCached.from_cache, true);
    assert.equal(parsedMcpCached.markdown, "# Cached Closed 3");

    // 4. Module C: forceRefresh: true bypasses local cache and sends forceRefresh: true to extension
    liveMarkdownVersion = 2;
    const mcpInspectForce = await mcpClient.callTool({
      name: "castor_inspect",
      arguments: { chat_id: "cached-closed-3", force_refresh: true },
    });
    const parsedMcpForce = JSON.parse(extractToolText(mcpInspectForce)) as {
      status: string;
      from_cache?: boolean;
      markdown?: string;
    };
    assert.equal(parsedMcpForce.status, "completed");
    assert.equal(parsedMcpForce.from_cache, false);
    assert.equal(parsedMcpForce.markdown, "# Refreshed cached-closed-3 v2");
    assert.equal(inspectCalls.at(-1)?.forceRefresh, true);

    // 5. Module C: cache_invalidated invalidates stale markdown
    tabOpenMap.set("ephem-chat-1", true);
    liveMarkdownVersion = 3;
    sendWire({
      type: "event",
      event: "cache_invalidated",
      payload: {
        chatId: "ephem-chat-1",
        reason: "sidebar_promoted",
      },
    });
    await delay(20);

    const inspectCountBeforeInvalidated = inspectCalls.length;
    const afterInvalidated = await daemon.handleCastorInspect({
      chatId: "ephem-chat-1",
    });
    assert.equal(inspectCalls.length, inspectCountBeforeInvalidated + 1);
    assert.equal(afterInvalidated.fromCache, false);
    assert.equal(afterInvalidated.markdown, "# Refreshed ephem-chat-1 v3");

    // 6. Module C: session_observed ("sidebar_discovered") without tabId upserts chatHistory without clobbering active tab state
    sendWire({
      type: "event",
      event: "turn_state_changed",
      payload: {
        snapshot: {
          chatId: "active-tab-chat",
          tabId: 404,
          url: "https://gemini.google.com/app/active-tab-chat",
          title: "Active Tab Chat",
          state: TurnState.STREAMING,
          previewText: "Streaming...",
          autoApprovedTools: [],
          updatedAt: Date.now(),
        },
      },
    });
    await delay(20);

    sendWire({
      type: "event",
      event: "session_observed",
      payload: {
        chatId: "active-tab-chat",
        url: "https://gemini.google.com/app/active-tab-chat",
        title: "Active Tab Chat Sidebar Title",
        state: TurnState.IDLE,
        reason: "sidebar_discovered",
      },
    });
    sendWire({
      type: "event",
      event: "session_observed",
      payload: {
        chatId: "sidebar-only-9",
        url: "https://gemini.google.com/app/sidebar-only-9",
        title: "Mobile Discovered Chat",
        reason: "sidebar_discovered",
      },
    });
    await delay(20);

    const statusNow = await daemon.handleCastorStatus();
    const activeTurn = statusNow.activeTurns.find(
      (t) => t.chatId === "active-tab-chat",
    );
    assert.equal(activeTurn?.state, TurnState.STREAMING);
    assert.equal(activeTurn?.tabId, 404);
    assert.ok(
      statusNow.recentChats?.some((c) => c.chatId === "sidebar-only-9"),
      "Expected sidebar_discovered chat in recentChats",
    );

    // 7. Module C: castor_find_chats forwards sync_cloud & account_index and populates status hints
    // Put ephem-chat-1 back into closed cached state first
    tabOpenMap.set("ephem-chat-1", false);
    const findRes = await mcpClient.callTool({
      name: "castor_find_chats",
      arguments: {
        account_index: 2,
        sync_cloud: false,
        limit: 10,
      },
    });
    assert.equal(findChatsCalls.at(-1)?.accountIndex, 2);
    assert.equal(findChatsCalls.at(-1)?.syncCloud, false);

    const parsedFind = JSON.parse(extractToolText(findRes)) as {
      chats: Array<{ chatId: string; status?: string }>;
    };
    const byId = new Map(parsedFind.chats.map((c) => [c.chatId, c.status]));
    assert.equal(byId.get("active-tab-chat"), TurnState.STREAMING);
    assert.equal(byId.get("ephem-chat-1"), "closed_cached");
    assert.equal(byId.get("cloud-only-chat"), "cloud_only");
  } finally {
    await mcpClient.close();
    await mcpServer.close();
    ws.close();
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testModuleDAsyncDispatchAndHttp404(): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "castor-mod-d-test-"));
  const historyPath = path.join(tmpDir, "chats.json");
  const snapshotPath = path.join(tmpDir, "snapshots.json");
  const queuePath = path.join(tmpDir, "queues.json");
  const config = loadConfig({
    overrides: { wsPort: 0, historyPath, snapshotPath, queuePath },
  });
  const policyEngine = new PolicyEngine(config.policyPath);
  const daemon = new CastorDaemon(config, policyEngine);

  await daemon.start();
  const port = daemon.getPort();
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);

  const sendPromptCalls: Array<Record<string, unknown>> = [];

  const sendWire = (msg: WireMessage) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  };

  await new Promise<void>((resolve, reject) => {
    ws.once("error", reject);
    ws.once("open", () => {
      sendWire({
        type: "hello",
        role: "extension",
        clientId: "mock-ext-mod-d",
        version: "0.1.0",
      });
    });

    ws.on("message", (data) => {
      const msg = WireMessageSchema.parse(JSON.parse(data.toString("utf8")));
      if (msg.type === "hello_ack") {
        resolve();
        return;
      }
      if (msg.type === "ping") {
        sendWire({ type: "pong", timestamp: Date.now() });
        return;
      }
      if (msg.type !== "rpc_request") {
        return;
      }

      if (msg.method === "ext.sendPrompt") {
        const p = msg.params as Record<string, unknown>;
        sendPromptCalls.push(p);

        if (p.chatId === "cold-slow-chat") {
          // Simulate 600ms cold-start delay before extension acks
          setTimeout(() => {
            sendWire({
              type: "rpc_response",
              id: msg.id,
              ok: true,
              result: {
                chatId: "cold-slow-chat",
                tabId: 701,
                url: "https://gemini.google.com/app/cold-slow-chat",
                accepted: true,
              },
            });
          }, 600);
          return;
        }

        if (p.chatId === "cold-fail-chat") {
          setTimeout(() => {
            sendWire({
              type: "rpc_response",
              id: msg.id,
              ok: false,
              error: {
                code: "COLD_START_FAILED",
                message: "Cold start timed out opening tab",
              },
            });
          }, 30);
          return;
        }

        // New chat (no chatId): respond with an old chatId that had stale IDLE state
        sendWire({
          type: "rpc_response",
          id: msg.id,
          ok: true,
          result: {
            chatId: "stale-new-chat",
            tabId: 702,
            url: "https://gemini.google.com/app/stale-new-chat",
            accepted: true,
          },
        });
        return;
      }

      if (msg.method === "ext.inspectTurn") {
        const p = msg.params as Record<string, unknown>;
        sendWire({
          type: "rpc_response",
          id: msg.id,
          ok: false,
          error: {
            code: "TAB_NOT_FOUND",
            message: `No open Gemini tab found for ${String(p.chatId)}`,
          },
        });
        return;
      }
    });
  });

  const bridge = new LocalDaemonBridge(daemon, { stopDaemonOnClose: false });
  const mcpServer = createCastorMcpServer(bridge, "0.1.0");
  const mcpClient = new Client({ name: "mod-d-client", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([
    mcpServer.connect(serverTransport),
    mcpClient.connect(clientTransport),
  ]);

  const httpServer = await startHttpMcpServer(bridge, {
    host: "127.0.0.1",
    port: 0,
    version: "0.1.0",
  });

  try {
    // Seed stale IDLE turn for cold-slow-chat & stale-new-chat
    sendWire({
      type: "event",
      event: "turn_state_changed",
      payload: {
        snapshot: {
          chatId: "cold-slow-chat",
          url: "https://gemini.google.com/app/cold-slow-chat",
          title: "Old Completed Chat",
          state: TurnState.IDLE,
          previewText: "Old reply",
          markdown: "# Old reply",
          autoApprovedTools: [],
          updatedAt: Date.now() - 5000,
        },
      },
    });
    sendWire({
      type: "event",
      event: "turn_state_changed",
      payload: {
        snapshot: {
          chatId: "stale-new-chat",
          tabId: 702,
          url: "https://gemini.google.com/app/stale-new-chat",
          state: TurnState.IDLE,
          previewText: "Stale idle",
          autoApprovedTools: [],
          updatedAt: Date.now() - 5000,
        },
      },
    });
    await delay(20);

    // 1. Cold-start wait_for_completion: false on existing completed chatId returns < 200ms with DISPATCHING ("dispatched")
    const startedAt = Date.now();
    const fastCall = await mcpClient.callTool({
      name: "castor_chat",
      arguments: {
        prompt: "Continue asynchronously",
        chat_id: "cold-slow-chat",
        wait_for_completion: false,
      },
    });
    const elapsedMs = Date.now() - startedAt;
    assert.ok(
      elapsedMs < 200,
      `Expected async dispatch < 200ms, got ${elapsedMs}ms`,
    );
    const parsedFast = JSON.parse(extractToolText(fastCall)) as {
      status: string;
      chat_id: string;
      markdown?: string;
    };
    assert.equal(parsedFast.status, "dispatched");
    assert.equal(parsedFast.chat_id, "cold-slow-chat");
    assert.equal(parsedFast.markdown, undefined);

    // Wait briefly for background sendPrompt to arrive at mock extension
    await delay(30);
    const slowCall = sendPromptCalls.find(
      (c) => c.chatId === "cold-slow-chat",
    );
    assert.ok(slowCall, "Expected background ext.sendPrompt call");
    assert.equal(slowCall.asyncDispatch, true);

    // 2. Background dispatch failure transitions turns[chatId] to TurnState.ERROR, visible via castor_inspect
    const failDispatchRes = await mcpClient.callTool({
      name: "castor_chat",
      arguments: {
        prompt: "Will fail cold start",
        chat_id: "cold-fail-chat",
        wait_for_completion: false,
      },
    });
    const parsedFailInit = JSON.parse(extractToolText(failDispatchRes)) as {
      status: string;
    };
    assert.equal(parsedFailInit.status, "dispatched");

    await delay(80);
    const inspectFailed = await mcpClient.callTool({
      name: "castor_inspect",
      arguments: { chat_id: "cold-fail-chat" },
    });
    assert.equal(inspectFailed.isError, true);
    const parsedInspectFailed = JSON.parse(extractToolText(inspectFailed)) as {
      status: string;
      error?: string;
    };
    assert.equal(parsedInspectFailed.status, "error");
    assert.ok(
      parsedInspectFailed.error?.includes("Cold start timed out opening tab"),
    );

    // 3. New chat (no chatId) with waitForCompletion: false never returns stale IDLE
    const newChatAsync = await mcpClient.callTool({
      name: "castor_chat",
      arguments: {
        prompt: "New chat async",
        wait_for_completion: false,
      },
    });
    const parsedNewChatAsync = JSON.parse(extractToolText(newChatAsync)) as {
      status: string;
      chat_id: string;
    };
    assert.equal(parsedNewChatAsync.status, "dispatched");
    assert.equal(parsedNewChatAsync.chat_id, "stale-new-chat");

    // 4. HTTP /mcp endpoint returns 404 when unknown mcp-session-id is provided (POST, GET, DELETE)
    assert.ok(httpServer.port > 0);
    const mcpUrl = `http://127.0.0.1:${httpServer.port}/mcp`;

    const postUnknownRes = await fetch(mcpUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "mcp-session-id": "unknown-session-id-123",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(postUnknownRes.status, 404);
    const postUnknownBody = (await postUnknownRes.json()) as {
      error?: { code?: number };
    };
    assert.equal(postUnknownBody.error?.code, -32001);

    const getUnknownRes = await fetch(mcpUrl, {
      method: "GET",
      headers: { "mcp-session-id": "unknown-session-id-123" },
    });
    assert.equal(getUnknownRes.status, 404);

    const deleteUnknownRes = await fetch(mcpUrl, {
      method: "DELETE",
      headers: { "mcp-session-id": "unknown-session-id-123" },
    });
    assert.equal(deleteUnknownRes.status, 404);

    // Missing mcp-session-id on non-initialize POST still returns 400
    const postMissingRes = await fetch(mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    assert.equal(postMissingRes.status, 400);

    // Wait for cold-slow-chat's 600ms mock callback to settle cleanly before closing
    await delay(650);
  } finally {
    await httpServer.close();
    await mcpClient.close();
    await mcpServer.close();
    ws.close();
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testChatHistoryRenameRetry(): Promise<void> {
  assert.equal(DEFAULT_RENAME_MAX_ATTEMPTS, 5);
  assert.equal(DEFAULT_RENAME_BASE_DELAY_MS, 20);

  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "castor-rename-retry-test-"),
  );

  try {
    // 1. Transient EPERM then EBUSY -> succeeds on attempt 3 with backoff [20, 40]
    const transientHistoryPath = path.join(tmpDir, "transient-chats.json");
    const transientSleeps: number[] = [];
    let transientAttempts = 0;

    const transientStore = new ChatHistoryStore(transientHistoryPath, 50, {
      renameFn: (oldPath, newPath) => {
        transientAttempts += 1;
        if (transientAttempts === 1) {
          throw Object.assign(new Error("EPERM: locked"), { code: "EPERM" });
        }
        if (transientAttempts === 2) {
          throw Object.assign(new Error("EBUSY: busy"), { code: "EBUSY" });
        }
        fs.renameSync(oldPath, newPath);
      },
      sleepFn: (ms) => {
        transientSleeps.push(ms);
      },
    });

    transientStore.upsert({
      chatId: "retry-chat-1",
      title: "Retry Persist Success",
      url: "https://gemini.google.com/app/retry-chat-1",
      updatedAt: 1000,
    });

    assert.equal(transientAttempts, 3);
    assert.deepEqual(transientSleeps, [20, 40]);

    const reloaded = new ChatHistoryStore(transientHistoryPath);
    assert.equal(reloaded.list().length, 1);
    assert.equal(reloaded.list()[0]?.chatId, "retry-chat-1");
    assert.deepEqual(fs.readdirSync(tmpDir), ["transient-chats.json"]);

    // 2. Persistent EPERM stops after maxAttempts and removes .tmp-* file
    const persistentHistoryPath = path.join(tmpDir, "persistent-chats.json");
    const persistentSleeps: number[] = [];
    let persistentAttempts = 0;

    const persistentStore = new ChatHistoryStore(persistentHistoryPath, 50, {
      maxAttempts: 4,
      baseDelayMs: 20,
      renameFn: () => {
        persistentAttempts += 1;
        throw Object.assign(new Error("EPERM: always locked"), {
          code: "EPERM",
        });
      },
      sleepFn: (ms) => {
        persistentSleeps.push(ms);
      },
    });

    persistentStore.upsert({
      chatId: "retry-chat-fail",
      title: "Should Fail Persist",
      url: "https://gemini.google.com/app/retry-chat-fail",
    });

    assert.equal(persistentAttempts, 4);
    assert.deepEqual(persistentSleeps, [20, 40, 80]);
    assert.equal(fs.existsSync(persistentHistoryPath), false);
    const leftoverTmp = fs
      .readdirSync(tmpDir)
      .filter((name) => name.includes(".tmp-"));
    assert.deepEqual(leftoverTmp, []);

    // Direct renameSyncWithRetry throws persistent EPERM with default backoff [20, 40, 80, 160]
    const directSleeps: number[] = [];
    let directAttempts = 0;
    assert.throws(
      () =>
        renameSyncWithRetry("src.tmp", "dst.json", {
          renameFn: () => {
            directAttempts += 1;
            throw Object.assign(new Error("EPERM: locked"), { code: "EPERM" });
          },
          sleepFn: (ms) => {
            directSleeps.push(ms);
          },
        }),
      (err: unknown) =>
        err instanceof Error && (err as { code?: string }).code === "EPERM",
    );
    assert.equal(directAttempts, DEFAULT_RENAME_MAX_ATTEMPTS);
    assert.deepEqual(directSleeps, [20, 40, 80, 160]);

    // 3. Non-retryable ENOENT fails on attempt 1 with zero sleeps
    const enoentSleeps: number[] = [];
    let enoentAttempts = 0;
    assert.throws(
      () =>
        renameSyncWithRetry("missing.tmp", "dst.json", {
          renameFn: () => {
            enoentAttempts += 1;
            throw Object.assign(new Error("ENOENT: missing"), {
              code: "ENOENT",
            });
          },
          sleepFn: (ms) => {
            enoentSleeps.push(ms);
          },
        }),
      (err: unknown) =>
        err instanceof Error && (err as { code?: string }).code === "ENOENT",
    );
    assert.equal(enoentAttempts, 1);
    assert.deepEqual(enoentSleeps, []);

    // Exercise default sleepSync (Atomics.wait) with short 5ms delay
    let defaultSleepAttempts = 0;
    renameSyncWithRetry("a.tmp", "b.json", {
      maxAttempts: 2,
      baseDelayMs: 5,
      renameFn: () => {
        defaultSleepAttempts += 1;
        if (defaultSleepAttempts === 1) {
          throw Object.assign(new Error("EBUSY: transient"), { code: "EBUSY" });
        }
      },
    });
    assert.equal(defaultSleepAttempts, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testReloadExtension(): Promise<void> {
  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "castor-reload-ext-test-"),
  );
  const historyPath = path.join(tmpDir, "chats.json");
  const snapshotPath = path.join(tmpDir, "snapshots.json");
  const queuePath = path.join(tmpDir, "queues.json");
  const config = loadConfig({
    overrides: { wsPort: 0, historyPath, snapshotPath, queuePath },
  });
  const policyEngine = new PolicyEngine(config.policyPath);
  const daemon = new CastorDaemon(config, policyEngine);

  await daemon.start();
  const port = daemon.getPort();
  const mockExt = await connectMockExtension(`ws://127.0.0.1:${port}`, {
    scenario: "auto_approve_success",
  });

  const localBridge = new LocalDaemonBridge(daemon, {
    stopDaemonOnClose: false,
  });
  const wsBridge = new WsProxyBridge({
    host: "127.0.0.1",
    port,
    role: "cli",
    autoReconnect: false,
  });

  try {
    // 1. LocalDaemonBridge default delayMs
    const localDefault = await localBridge.reloadExtension();
    assert.deepEqual(localDefault, {
      reloading: true,
      delayMs: EXTENSION_RELOAD_DELAY_MS,
      extensionClientId: "mock-ext-1",
      extensionVersion: "0.1.0",
    });

    // 2. LocalDaemonBridge custom delayMs
    const localCustom = await localBridge.reloadExtension({ delayMs: 250 });
    assert.deepEqual(localCustom, {
      reloading: true,
      delayMs: 250,
      extensionClientId: "mock-ext-1",
      extensionVersion: "0.1.0",
    });

    // 3. WsProxyBridge default delayMs
    const wsDefault = await wsBridge.reloadExtension();
    assert.deepEqual(wsDefault, {
      reloading: true,
      delayMs: EXTENSION_RELOAD_DELAY_MS,
      extensionClientId: "mock-ext-1",
      extensionVersion: "0.1.0",
    });

    // 4. WsProxyBridge custom delayMs
    const wsCustom = await wsBridge.reloadExtension({ delayMs: 750 });
    assert.deepEqual(wsCustom, {
      reloading: true,
      delayMs: 750,
      extensionClientId: "mock-ext-1",
      extensionVersion: "0.1.0",
    });

    assert.deepEqual(mockExt.getReloadExtensionCalls(), [
      { delayMs: undefined },
      { delayMs: 250 },
      { delayMs: undefined },
      { delayMs: 750 },
    ]);

    // 5. Disconnected extension rejects with EXTENSION_NOT_CONNECTED
    await mockExt.close();
    for (let i = 0; i < 40 && daemon.isExtensionConnected(); i += 1) {
      await delay(10);
    }
    assert.equal(daemon.isExtensionConnected(), false);

    await assert.rejects(
      () => localBridge.reloadExtension(),
      (err: unknown) =>
        err instanceof DaemonRpcError && err.code === "EXTENSION_NOT_CONNECTED",
    );

    await assert.rejects(
      () => wsBridge.reloadExtension({ delayMs: 200 }),
      (err: unknown) =>
        err instanceof DaemonRpcError && err.code === "EXTENSION_NOT_CONNECTED",
    );
  } finally {
    await wsBridge.close();
    await localBridge.close();
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function callWsRpc(
  ws: WebSocket,
  method: RpcRequest["method"],
  params?: unknown,
): Promise<{ ok: boolean; result?: unknown; error?: { code: string; message: string } }> {
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const onMessage = (raw: Buffer | string) => {
      const parsed = WireMessageSchema.parse(
        JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8")),
      );
      if (parsed.type === "rpc_response" && parsed.id === id) {
        ws.off("message", onMessage);
        resolve({
          ok: parsed.ok,
          ...(parsed.result !== undefined ? { result: parsed.result } : {}),
          ...(parsed.error !== undefined ? { error: parsed.error } : {}),
        });
      }
    };
    ws.on("message", onMessage);
    ws.once("error", reject);
    ws.send(
      JSON.stringify({
        type: "rpc_request",
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      }),
    );
  });
}

async function openHelloWs(
  url: string,
  role: "extension" | "proxy",
  clientId: string,
): Promise<WebSocket> {
  const ws = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  const ackPromise = new Promise<void>((resolve) => {
    const onMsg = (raw: Buffer | string) => {
      const parsed = WireMessageSchema.parse(
        JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8")),
      );
      if (parsed.type === "hello_ack") {
        ws.off("message", onMsg);
        resolve();
      }
    };
    ws.on("message", onMsg);
  });
  ws.send(
    JSON.stringify({
      type: "hello",
      role,
      clientId,
      version: "0.1.0",
    }),
  );
  await ackPromise;
  return ws;
}

async function testQueueStoreAndDaemonRpc(): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "castor-queue-test-"));
  const customPolicyPath = path.join(tmpDir, "policy.json");
  fs.writeFileSync(customPolicyPath, JSON.stringify({ version: 1, rules: [] }));

  try {
    // 1. Config anchors .castor-queues.json next to policyPath and honors --queue-path
    const anchoredCfg = loadConfig({ argv: ["--policy", customPolicyPath] });
    assert.equal(
      anchoredCfg.queuePath,
      path.join(tmpDir, ".castor-queues.json"),
    );
    const cliQueuePath = path.join(tmpDir, "custom-queues.json");
    const overriddenCfg = loadConfig({
      argv: ["--policy", customPolicyPath, "--queue-path", cliQueuePath],
    });
    assert.equal(overriddenCfg.queuePath, cliQueuePath);

    // 2. QueueStore unit persistence, FIFO mutations, rename retry, and crash recovery
    let renameAttempts = 0;
    const queueFilePath = path.join(tmpDir, "store-queues.json");
    const store = new QueueStore(queueFilePath, {
      renameOptions: {
        baseDelayMs: 0,
        renameFn: (oldPath, newPath) => {
          renameAttempts += 1;
          if (renameAttempts === 1) {
            throw Object.assign(new Error("EPERM transient"), { code: "EPERM" });
          }
          fs.renameSync(oldPath, newPath);
        },
        sleepFn: () => {},
      },
    });

    const first = store.enqueue({ chatKey: "tab:11", text: "First\nline 2", id: "q1", createdAt: 100 });
    const dup = store.enqueue({ chatKey: "tab:11", text: "First\nline 2", id: "q1", createdAt: 100 });
    assert.equal(first.queue.items.length, 1);
    assert.equal(dup.queue.items.length, 1, "Idempotent enqueue by item id");

    const second = store.enqueue({ chatKey: "tab:11", text: "Second", id: "q2", createdAt: 200 });
    assert.equal(second.queue.items.length, 2);

    const moved = store.mutate({ chatKey: "tab:11", action: "move", itemId: "q2", direction: "up" });
    assert.deepEqual(
      moved.items.map((i) => i.id),
      ["q2", "q1"],
    );
    const edited = store.mutate({ chatKey: "tab:11", action: "edit", itemId: "q2", text: "Second edited" });
    assert.equal(edited.items[0]?.text, "Second edited");

    const migrated = store.migrate("tab:11", "chat-real-1");
    assert.equal(migrated.migrated, true);
    assert.equal(store.getQueue("tab:11").items.length, 0);
    assert.deepEqual(
      migrated.queue.items.map((i) => i.id),
      ["q2", "q1"],
    );

    const claimed = store.claimNext("chat-real-1", 11);
    assert.equal(claimed.item?.id, "q2");
    assert.equal(claimed.item?.status, "dispatching");
    const reentrantClaim = store.claimNext("chat-real-1", 11);
    assert.equal(reentrantClaim.item, null, "Must refuse concurrent claim while dispatching");

    // Simulate process restart with lingering dispatching item -> recovered as pending + paused
    const reloaded = new QueueStore(queueFilePath);
    const recoveredQueue = reloaded.getQueue("chat-real-1");
    assert.equal(recoveredQueue.paused, true);
    assert.equal(recoveredQueue.pauseReason, CRASH_RECOVERY_PAUSE_REASON);
    assert.equal(recoveredQueue.items[0]?.status, "pending");
    assert.equal(recoveredQueue.items[0]?.dispatchTabId, undefined);
    assert.equal(reloaded.claimNext("chat-real-1", 11).item, null, "Paused queue must not claim");

    // Unpause, claim, rollback (non-pause then pause), unpause, claim & ack
    reloaded.mutate({ chatKey: "chat-real-1", action: "setPaused", paused: false });
    const c1 = reloaded.claimNext("chat-real-1", 11);
    assert.equal(c1.item?.id, "q2");
    const rbBusy = reloaded.rollbackDispatched({
      chatKey: "chat-real-1",
      itemId: "q2",
      pause: false,
    });
    assert.equal(rbBusy.paused, false);
    assert.equal(rbBusy.items[0]?.status, "pending");

    const c2 = reloaded.claimNext("chat-real-1", 11);
    assert.equal(c2.item?.id, "q2");
    const rbFail = reloaded.rollbackDispatched({
      chatKey: "chat-real-1",
      itemId: "q2",
      pause: true,
      pauseReason: "Inject failed",
    });
    assert.equal(rbFail.paused, true);
    assert.equal(rbFail.pauseReason, "Inject failed");

    reloaded.mutate({ chatKey: "chat-real-1", action: "setPaused", paused: false });
    const c3 = reloaded.claimNext("chat-real-1", 11);
    assert.equal(c3.item?.id, "q2");
    const acked = reloaded.ackDispatched("chat-real-1", "q2");
    assert.deepEqual(
      acked.items.map((i) => i.id),
      ["q1"],
    );

    // 3. End-to-end Daemon WS RPC tests for daemon.queue*
    const daemonQueuePath = path.join(tmpDir, "daemon-queues.json");
    const daemonHistoryPath = path.join(tmpDir, "daemon-chats.json");
    const daemonSnapshotPath = path.join(tmpDir, "daemon-snapshots.json");
    const daemonConfig = loadConfig({
      overrides: {
        wsPort: 0,
        policyPath: customPolicyPath,
        historyPath: daemonHistoryPath,
        queuePath: daemonQueuePath,
        snapshotPath: daemonSnapshotPath,
      },
    });
    const daemon = new CastorDaemon(
      daemonConfig,
      new PolicyEngine(daemonConfig.policyPath),
    );
    await daemon.start();
    const wsUrl = `ws://127.0.0.1:${daemon.getPort()}`;
    const extWs = await openHelloWs(wsUrl, "extension", "ext-queue-test");
    const proxyWs = await openHelloWs(wsUrl, "proxy", "proxy-queue-test");

    try {
      const unauth = await callWsRpc(proxyWs, "daemon.queueGet", {
        chatKey: "chat-rpc-1",
      });
      assert.equal(unauth.ok, false);
      assert.equal(unauth.error?.code, "UNAUTHORIZED");

      const enq1 = await callWsRpc(extWs, "daemon.queueEnqueue", {
        chatKey: "tab:50",
        text: "RPC msg 1",
        id: "rpc-1",
        createdAt: 1000,
      });
      assert.equal(enq1.ok, true);
      const enq2 = await callWsRpc(extWs, "daemon.queueEnqueue", {
        chatKey: "tab:50",
        text: "RPC msg 2",
        id: "rpc-2",
        createdAt: 2000,
      });
      assert.equal(enq2.ok, true);

      const mig = await callWsRpc(extWs, "daemon.queueMigrate", {
        fromChatKey: "tab:50",
        toChatKey: "chat-rpc-1",
      });
      assert.equal(mig.ok, true);
      assert.equal((mig.result as { migrated: boolean }).migrated, true);

      const snap = await callWsRpc(extWs, "daemon.queueSnapshot", {});
      assert.equal(snap.ok, true);
      const queues = (snap.result as { queues: Record<string, { items: unknown[] }> }).queues;
      assert.equal(queues["chat-rpc-1"]?.items.length, 2);

      const mutEdit = await callWsRpc(extWs, "daemon.queueMutate", {
        chatKey: "chat-rpc-1",
        action: "edit",
        itemId: "rpc-2",
        text: "RPC msg 2 updated",
      });
      assert.equal(mutEdit.ok, true);

      const claim = await callWsRpc(extWs, "daemon.queueClaim", {
        chatKey: "chat-rpc-1",
        tabId: 50,
      });
      assert.equal(claim.ok, true);
      assert.equal((claim.result as { item: { id: string } | null }).item?.id, "rpc-1");

      const ack = await callWsRpc(extWs, "daemon.queueAck", {
        chatKey: "chat-rpc-1",
        itemId: "rpc-1",
      });
      assert.equal(ack.ok, true);

      const getRes = await callWsRpc(extWs, "daemon.queueGet", {
        chatKey: "chat-rpc-1",
      });
      assert.equal(getRes.ok, true);
      const remaining = (getRes.result as { queue: { items: Array<{ id: string; text: string }> } }).queue.items;
      assert.equal(remaining.length, 1);
      assert.equal(remaining[0]?.id, "rpc-2");
      assert.equal(remaining[0]?.text, "RPC msg 2 updated");

      const clearRes = await callWsRpc(extWs, "daemon.queueMutate", {
        chatKey: "chat-rpc-1",
        action: "clear",
      });
      assert.equal(clearRes.ok, true);
      assert.equal(
        (clearRes.result as { queue: { items: unknown[] } }).queue.items.length,
        0,
      );
    } finally {
      extWs.close();
      proxyWs.close();
      await daemon.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3000,
  stepMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await delay(stepMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

async function testTurnSnapshotStore(): Promise<void> {
  assert.equal(MAX_TURN_SNAPSHOT_ENTRIES, 50);
  assert.equal(MAX_TURN_SNAPSHOT_TEXT_BYTES, 200 * 1024);

  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "castor-snapshot-store-test-"),
  );
  const customPolicyPath = path.join(tmpDir, "policy.json");
  fs.writeFileSync(customPolicyPath, JSON.stringify({ version: 1, rules: [] }));

  try {
    // 1. config.ts snapshotPath resolution (--policy anchor, --snapshot-path, CASTOR_SNAPSHOT_PATH)
    const anchoredCfg = loadConfig({ argv: ["--policy", customPolicyPath] });
    assert.equal(
      anchoredCfg.snapshotPath,
      path.join(tmpDir, ".castor-snapshots.json"),
    );

    const cliSnapPath = path.join(tmpDir, "cli-snapshots.json");
    const cliCfg = loadConfig({
      argv: ["--policy", customPolicyPath, "--snapshot-path", cliSnapPath],
    });
    assert.equal(cliCfg.snapshotPath, cliSnapPath);

    const prevEnvSnap = process.env.CASTOR_SNAPSHOT_PATH;
    const envSnapPath = path.join(tmpDir, "env-snapshots.json");
    process.env.CASTOR_SNAPSHOT_PATH = envSnapPath;
    try {
      const envCfg = loadConfig({ argv: ["--policy", customPolicyPath] });
      assert.equal(envCfg.snapshotPath, envSnapPath);
    } finally {
      if (prevEnvSnap === undefined) {
        delete process.env.CASTOR_SNAPSHOT_PATH;
      } else {
        process.env.CASTOR_SNAPSHOT_PATH = prevEnvSnap;
      }
    }

    // 2. Skip non-terminal states and pending chatIds; strip tabId
    const storePath = path.join(tmpDir, ".castor-snapshots.json");
    const store = new TurnSnapshotStore(storePath);

    const makeSnapshot = (
      overrides: Partial<TurnSnapshot> = {},
    ): TurnSnapshot => ({
      chatId: "chat-base",
      tabId: 99,
      url: "https://gemini.google.com/app/chat-base",
      title: "Base Chat",
      state: TurnState.IDLE,
      previewText: "Preview text",
      markdown: "# Lossless Markdown",
      autoApprovedTools: [],
      updatedAt: 1000,
      ...overrides,
    });

    for (const nonTerminal of [
      TurnState.DISPATCHING,
      TurnState.STREAMING,
      TurnState.WAITING_APPROVAL,
      TurnState.EXECUTING_TOOL,
      TurnState.NEEDS_HUMAN_APPROVAL,
    ]) {
      assert.equal(
        store.upsert(makeSnapshot({ chatId: `skip-${nonTerminal}`, state: nonTerminal })),
        undefined,
      );
    }

    for (const pendingId of ["", "   ", "pending", "pending:42", "pending-42"]) {
      assert.equal(
        store.upsert(makeSnapshot({ chatId: pendingId, state: TurnState.IDLE })),
        undefined,
      );
    }
    assert.equal(store.list().length, 0);

    const savedIdle = store.upsert(
      makeSnapshot({ chatId: "idle-1", tabId: 404, updatedAt: 2000 }),
    );
    assert.ok(savedIdle);
    assert.equal(savedIdle.tabId, undefined);
    assert.equal(store.get("idle-1")?.tabId, undefined);

    const savedError = store.upsert(
      makeSnapshot({
        chatId: "err-1",
        tabId: 405,
        state: TurnState.ERROR,
        error: "Dispatch failed",
        updatedAt: 2100,
      }),
    );
    assert.ok(savedError);
    assert.equal(savedError.state, TurnState.ERROR);
    assert.equal(savedError.tabId, undefined);

    // 3. UTF-8 byte-bounded truncation (> 200KB) without broken surrogate pairs
    const oversizedMarkdown = "🚀中".repeat(50_000); // 50_000 * 7 = 350_000 UTF-8 bytes
    const oversizedPreview = "🔥文".repeat(50_000);
    assert.ok(Buffer.byteLength(oversizedMarkdown, "utf8") > MAX_TURN_SNAPSHOT_TEXT_BYTES);
    const truncated = store.upsert(
      makeSnapshot({
        chatId: "huge-chat",
        previewText: oversizedPreview,
        markdown: oversizedMarkdown,
        updatedAt: 2200,
      }),
    );
    assert.ok(truncated);
    assert.ok(
      Buffer.byteLength(truncated.markdown ?? "", "utf8") <=
        MAX_TURN_SNAPSHOT_TEXT_BYTES,
    );
    assert.ok(
      Buffer.byteLength(truncated.previewText, "utf8") <=
        MAX_TURN_SNAPSHOT_TEXT_BYTES,
    );
    assert.equal((truncated.markdown ?? "").includes("\uFFFD"), false);
    assert.equal(truncated.previewText.includes("\uFFFD"), false);
    // Verify clean surrogate boundaries by re-encoding roundtrip
    assert.equal(
      Buffer.from(truncated.markdown ?? "", "utf8").toString("utf8"),
      truncated.markdown,
    );

    // 4. Max-50 cap sorted by updatedAt descending
    store.clear();
    assert.equal(store.list().length, 0);
    for (let i = 1; i <= 55; i += 1) {
      store.upsert(
        makeSnapshot({
          chatId: `cap-${i}`,
          updatedAt: 1000 + i,
        }),
      );
    }
    const capped = store.list();
    assert.equal(capped.length, MAX_TURN_SNAPSHOT_ENTRIES);
    assert.equal(capped[0]?.chatId, "cap-55");
    assert.equal(capped[49]?.chatId, "cap-6");
    assert.equal(store.get("cap-1"), undefined);
    assert.equal(store.get("cap-5"), undefined);

    // Delete & reload persistence
    assert.equal(store.delete("cap-55"), true);
    assert.equal(store.delete("does-not-exist"), false);
    assert.equal(store.list().length, 49);

    const reloaded = new TurnSnapshotStore(storePath);
    assert.equal(reloaded.list().length, 49);
    assert.equal(reloaded.get("cap-55"), undefined);
    assert.equal(reloaded.get("cap-54")?.tabId, undefined);

    // 5. Corrupt JSON recovers gracefully to empty
    const corruptPath = path.join(tmpDir, "corrupt-snapshots.json");
    fs.writeFileSync(corruptPath, "{not-valid-json", "utf8");
    const corruptStore = new TurnSnapshotStore(corruptPath);
    assert.deepEqual(corruptStore.list(), []);

    fs.writeFileSync(
      corruptPath,
      JSON.stringify({ version: 2, snapshots: [] }),
      "utf8",
    );
    const badSchemaStore = new TurnSnapshotStore(corruptPath);
    assert.deepEqual(badSchemaStore.list(), []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testDaemonSnapshotRestartRecovery(): Promise<void> {
  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "castor-snapshot-restart-test-"),
  );
  const policyPath = path.join(tmpDir, "policy.json");
  fs.writeFileSync(policyPath, JSON.stringify({ version: 1, rules: [] }));
  const historyPath = path.join(tmpDir, "chats.json");
  const queuePath = path.join(tmpDir, "queues.json");
  const snapshotPath = path.join(tmpDir, ".castor-snapshots.json");

  const cfg1 = loadConfig({
    overrides: {
      wsPort: 0,
      policyPath,
      historyPath,
      queuePath,
      snapshotPath,
    },
  });
  const daemon1 = new CastorDaemon(cfg1, new PolicyEngine(policyPath));
  await daemon1.start();

  let ext1Ws: WebSocket | null = null;
  let ext2Ws: WebSocket | null = null;
  let daemon2: CastorDaemon | null = null;

  const connectClosedTabExt = async (port: number) => {
    const inspectCalls: Array<Record<string, unknown>> = [];
    const openTabs = new Set<string>(["persisted-chat-1", "invalidated-chat-2"]);
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const sendWire = (msg: WireMessage) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(msg));
      }
    };

    await new Promise<void>((resolve, reject) => {
      ws.once("error", reject);
      ws.once("open", () => {
        sendWire({
          type: "hello",
          role: "extension",
          clientId: "mock-ext-snapshot-restart",
          version: "0.1.0",
        });
      });

      ws.on("message", (data) => {
        const msg = WireMessageSchema.parse(JSON.parse(data.toString("utf8")));
        if (msg.type === "hello_ack") {
          resolve();
          return;
        }
        if (msg.type === "ping") {
          sendWire({ type: "pong", timestamp: Date.now() });
          return;
        }
        if (msg.type !== "rpc_request") {
          return;
        }
        if (msg.method === "ext.sendPrompt") {
          const p = msg.params as { chatId?: string; prompt: string };
          const chatId = p.chatId ?? "persisted-chat-1";
          openTabs.add(chatId);
          sendWire({
            type: "rpc_response",
            id: msg.id,
            ok: true,
            result: {
              chatId,
              tabId: 801,
              url: `https://gemini.google.com/app/${chatId}`,
              accepted: true,
            },
          });
          setTimeout(() => {
            if (p.prompt.includes("ERR_TURN")) {
              sendWire({
                type: "event",
                event: "turn_state_changed",
                payload: {
                  snapshot: {
                    chatId,
                    tabId: 801,
                    url: `https://gemini.google.com/app/${chatId}`,
                    state: TurnState.ERROR,
                    previewText: "",
                    autoApprovedTools: [],
                    error: "Persisted terminal error",
                    updatedAt: Date.now(),
                  },
                },
              });
              return;
            }
            sendWire({
              type: "event",
              event: "turn_state_changed",
              payload: {
                snapshot: {
                  chatId,
                  tabId: 801,
                  url: `https://gemini.google.com/app/${chatId}`,
                  title: `Title ${chatId}`,
                  state: TurnState.IDLE,
                  previewText: `Preview ${chatId}`,
                  autoApprovedTools: [],
                  updatedAt: Date.now(),
                },
              },
            });
          }, 15);
          return;
        }
        if (msg.method === "ext.extractMarkdown") {
          const p = msg.params as { chatId?: string; tabId?: number };
          const chatId = p.chatId ?? "persisted-chat-1";
          sendWire({
            type: "rpc_response",
            id: msg.id,
            ok: true,
            result: {
              chatId,
              tabId: p.tabId ?? 801,
              markdown: `# Lossless ${chatId}\n\nPersisted across restart.`,
              method: "dom_markdown",
            },
          });
          return;
        }
        if (msg.method === "ext.inspectTurn") {
          const p = msg.params as Record<string, unknown>;
          inspectCalls.push(p);
          const chatId = String(p.chatId ?? "");
          if (!openTabs.has(chatId) && p.forceRefresh !== true) {
            sendWire({
              type: "rpc_response",
              id: msg.id,
              ok: false,
              error: {
                code: "TAB_NOT_FOUND",
                message: `No open Gemini tab found for chat ${chatId}`,
              },
            });
            return;
          }
          sendWire({
            type: "rpc_response",
            id: msg.id,
            ok: true,
            result: {
              chatId,
              tabId: 802,
              url: `https://gemini.google.com/app/${chatId}`,
              title: `Live Refreshed ${chatId}`,
              state: TurnState.IDLE,
              previewText: `Live preview ${chatId}`,
              markdown: `# Live Refreshed ${chatId}`,
              autoApprovedTools: [],
              updatedAt: Date.now(),
            },
          });
          return;
        }
        if (msg.method === "ext.findChats") {
          sendWire({
            type: "rpc_response",
            id: msg.id,
            ok: true,
            result: {
              chats: [
                {
                  chatId: "persisted-chat-1",
                  title: "Title persisted-chat-1",
                  url: "https://gemini.google.com/app/persisted-chat-1",
                  isOpenTab: false,
                },
              ],
              source: "mixed",
            },
          });
        }
      });
    });

    return { ws, openTabs, inspectCalls };
  };

  try {
    const ext1 = await connectClosedTabExt(daemon1.getPort());
    ext1Ws = ext1.ws;

    // 1. Persist an IDLE chat with lossless markdown
    const chat1 = await daemon1.handleCastorChat({
      prompt: "Save lossless snapshot",
      chatId: "persisted-chat-1",
      timeoutMs: 5000,
    });
    assert.equal(chat1.state, TurnState.IDLE);
    assert.equal(
      chat1.markdown,
      "# Lossless persisted-chat-1\n\nPersisted across restart.",
    );

    // 2. Persist a second IDLE chat then invalidate its cache via cache_invalidated
    const chat2 = await daemon1.handleCastorChat({
      prompt: "Save then invalidate",
      chatId: "invalidated-chat-2",
      timeoutMs: 5000,
    });
    assert.equal(chat2.state, TurnState.IDLE);

    ext1Ws.send(
      JSON.stringify({
        type: "event",
        event: "cache_invalidated",
        payload: { chatId: "invalidated-chat-2", reason: "tab_reloaded" },
      }),
    );
    await delay(25);

    // 3. Persist an ERROR terminal turn
    const errChat = await daemon1.handleCastorChat({
      prompt: "ERR_TURN fail",
      chatId: "persisted-err-3",
      timeoutMs: 5000,
    });
    assert.equal(errChat.state, TurnState.ERROR);

    // Close extension and restart daemon completely
    ext1Ws.close();
    ext1Ws = null;
    await daemon1.stop();

    const cfg2 = loadConfig({
      overrides: {
        wsPort: 0,
        policyPath,
        historyPath,
        queuePath,
        snapshotPath,
      },
    });
    daemon2 = new CastorDaemon(cfg2, new PolicyEngine(policyPath));
    await daemon2.start();

    // 4. Offline inspect immediately after daemon2 startup recovers lossless markdown
    const offlineInspect = await daemon2.handleCastorInspect({
      chatId: "persisted-chat-1",
      forceRefresh: false,
    });
    assert.equal(offlineInspect.fromCache, true);
    assert.equal(offlineInspect.tabId, undefined);
    assert.equal(
      offlineInspect.markdown,
      "# Lossless persisted-chat-1\n\nPersisted across restart.",
    );

    const offlineErrInspect = await daemon2.handleCastorInspect({
      chatId: "persisted-err-3",
      forceRefresh: false,
    });
    assert.equal(offlineErrInspect.fromCache, true);
    assert.equal(offlineErrInspect.state, TurnState.ERROR);
    assert.equal(offlineErrInspect.error, "Persisted terminal error");

    // Invalidated chat must NOT be resurrected after restart
    await assert.rejects(
      () =>
        daemon2!.handleCastorInspect({
          chatId: "invalidated-chat-2",
          forceRefresh: false,
        }),
      (err: unknown) =>
        err instanceof DaemonRpcError && err.code === "EXTENSION_NOT_CONNECTED",
    );

    // 5. Connect extension with closed tabs: forceRefresh=false still hits cache without ext.inspectTurn
    const ext2 = await connectClosedTabExt(daemon2.getPort());
    ext2Ws = ext2.ws;
    ext2.openTabs.clear(); // All tabs closed in browser

    const bridge = new LocalDaemonBridge(daemon2, { stopDaemonOnClose: false });
    const mcpServer = createCastorMcpServer(bridge, "0.1.0");
    const mcpClient = new Client({
      name: "snapshot-restart-client",
      version: "0.1.0",
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      mcpServer.connect(serverTransport),
      mcpClient.connect(clientTransport),
    ]);

    try {
      const mcpCached = await mcpClient.callTool({
        name: "castor_inspect",
        arguments: { chat_id: "persisted-chat-1", force_refresh: false },
      });
      const parsedCached = JSON.parse(extractToolText(mcpCached)) as {
        status: string;
        from_cache?: boolean;
        markdown?: string;
      };
      assert.equal(parsedCached.status, "completed");
      assert.equal(parsedCached.from_cache, true);
      assert.equal(
        parsedCached.markdown,
        "# Lossless persisted-chat-1\n\nPersisted across restart.",
      );
      assert.equal(
        ext2.inspectCalls.length,
        0,
        "Should serve hydrated snapshot cache without calling ext.inspectTurn",
      );

      // findChats marks hydrated closed snapshot as closed_cached
      const found = await daemon2.handleCastorFindChats({ limit: 10 });
      const persistedSummary = found.chats.find(
        (c) => c.chatId === "persisted-chat-1",
      );
      assert.equal(persistedSummary?.status, "closed_cached");

      // forceRefresh=true bypasses hydrated cache and calls ext.inspectTurn
      const refreshed = await daemon2.handleCastorInspect({
        chatId: "persisted-chat-1",
        forceRefresh: true,
      });
      assert.equal(refreshed.fromCache, false);
      assert.equal(refreshed.markdown, "# Live Refreshed persisted-chat-1");
      assert.equal(ext2.inspectCalls.length, 1);
    } finally {
      await mcpClient.close();
      await mcpServer.close();
    }
  } finally {
    ext1Ws?.close();
    ext2Ws?.close();
    await daemon1.stop();
    if (daemon2) {
      await daemon2.stop();
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testProxyBackoffAndResilientLeaderPromotion(): Promise<void> {
  // 1. computeReconnectDelayMs backoff, cap, and bounded jitter assertions
  assert.equal(
    computeReconnectDelayMs(0, {
      baseDelayMs: 500,
      maxDelayMs: 30_000,
      jitterRatio: 0,
    }),
    500,
  );
  assert.equal(
    computeReconnectDelayMs(3, {
      baseDelayMs: 500,
      maxDelayMs: 30_000,
      jitterRatio: 0,
    }),
    4000,
  );
  assert.equal(
    computeReconnectDelayMs(10, {
      baseDelayMs: 500,
      maxDelayMs: 30_000,
      jitterRatio: 0,
    }),
    30_000,
  );
  assert.equal(
    computeReconnectDelayMs(2, {
      baseDelayMs: 500,
      maxDelayMs: 30_000,
      jitterRatio: 0.2,
      random: () => 0,
    }),
    1600,
  );
  assert.equal(
    computeReconnectDelayMs(2, {
      baseDelayMs: 500,
      maxDelayMs: 30_000,
      jitterRatio: 0.2,
      random: () => 1,
    }),
    2400,
  );
  assert.equal(
    computeReconnectDelayMs(20, {
      baseDelayMs: 500,
      maxDelayMs: 30_000,
      jitterRatio: 0.2,
      random: () => 1,
    }),
    30_000,
  );

  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "castor-resilient-bridge-test-"),
  );
  const policyPath = path.join(tmpDir, "policy.json");
  fs.writeFileSync(policyPath, JSON.stringify({ version: 1, rules: [] }));
  const makeDaemonCfg = (wsPort: number) =>
    loadConfig({
      overrides: {
        wsPort,
        policyPath,
        historyPath: path.join(tmpDir, "chats.json"),
        queuePath: path.join(tmpDir, "queues.json"),
        snapshotPath: path.join(tmpDir, "snapshots.json"),
      },
    });
  const policyEngine = new PolicyEngine(policyPath);

  const isAddrInUse = (err: unknown): boolean =>
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "EADDRINUSE";

  // 2. WsProxyBridge disconnect -> exponential backoff retries -> reconnect to restarted daemon
  const daemonA = new CastorDaemon(makeDaemonCfg(0), policyEngine);
  await daemonA.start();
  const proxyTestPort = daemonA.getPort();
  let daemonB: CastorDaemon | null = null;

  let disconnectCount = 0;
  const failedAttempts: number[] = [];
  const proxy = new WsProxyBridge({
    host: "127.0.0.1",
    port: proxyTestPort,
    role: "proxy",
    autoReconnect: true,
    reconnectBaseDelayMs: 30,
    reconnectMaxDelayMs: 120,
    reconnectJitterRatio: 0,
    onDisconnect: () => {
      disconnectCount += 1;
    },
    onReconnectAttemptFailed: ({ attempt }) => {
      failedAttempts.push(attempt);
      return false;
    },
  });

  try {
    await proxy.connect();
    assert.equal(proxy.isConnected(), true);
    const s1 = await proxy.status();
    assert.equal(s1.wsPort, proxyTestPort);

    // Stop Daemon A and wait for at least 2 failed reconnect attempts
    await daemonA.stop();
    await waitForCondition(() => disconnectCount >= 1 && failedAttempts.length >= 2);
    assert.deepEqual(failedAttempts.slice(0, 2), [1, 2]);

    // Restart Daemon B on the same port; proxy reconnects and resets attempt counter
    daemonB = new CastorDaemon(makeDaemonCfg(proxyTestPort), policyEngine);
    await daemonB.start();
    await waitForCondition(() => proxy.isConnected(), 3000, 15);
    const s2 = await proxy.status();
    assert.equal(s2.wsPort, proxyTestPort);

    // Verify reconnectAttempt reset to 0 after hello_ack by bouncing once more
    await daemonB.stop();
    const countBeforeSecondBounce = failedAttempts.length;
    await waitForCondition(() => failedAttempts.length > countBeforeSecondBounce);
    assert.equal(failedAttempts[countBeforeSecondBounce], 1);
  } finally {
    await proxy.close();
    await daemonA.stop();
    if (daemonB) {
      await daemonB.stop();
    }
  }

  // 3. ResilientCastorBridge promotion from proxy -> leader + EADDRINUSE contention fallback
  const leader1 = new CastorDaemon(makeDaemonCfg(0), policyEngine);
  await leader1.start();
  const sharedPort = leader1.getPort();

  let leader2: CastorDaemon | null = null;
  let tryStartCount = 0;

  const resilient = new ResilientCastorBridge({
    host: "127.0.0.1",
    port: sharedPort,
    role: "proxy",
    reconnectBaseDelayMs: 35,
    reconnectMaxDelayMs: 120,
    reconnectJitterRatio: 0,
    tryStartLeader: async () => {
      tryStartCount += 1;
      const candidate = new CastorDaemon(makeDaemonCfg(sharedPort), policyEngine);
      try {
        await candidate.start();
        return candidate;
      } catch (err) {
        if (isAddrInUse(err)) {
          return null;
        }
        throw err;
      }
    },
  });

  try {
    await resilient.start();
    assert.equal(resilient.getRole(), "proxy");
    const initialStatus = await resilient.status();
    assert.equal(initialStatus.wsPort, sharedPort);

    // Contention case: Leader 1 exits, External Leader 2 immediately takes port -> resilient stays proxy & reconnects
    await leader1.stop();
    leader2 = new CastorDaemon(makeDaemonCfg(sharedPort), policyEngine);
    await leader2.start();
    await delay(120);
    assert.equal(resilient.getRole(), "proxy");
    const failoverProxyStatus = await resilient.status();
    assert.equal(failoverProxyStatus.wsPort, sharedPort);

    // Self-healing promotion case: External Leader 2 exits and port stays free -> resilient promotes to leader
    await leader2.stop();
    leader2 = null;
    await waitForCondition(() => resilient.getRole() === "leader", 3000, 15);
    assert.ok(tryStartCount >= 2);
    const promotedStatus = await resilient.status();
    assert.equal(promotedStatus.wsPort, sharedPort);

    await resilient.close();
    assert.equal(resilient.getRole(), "stopped");
  } finally {
    await resilient.close();
    await leader1.stop();
    if (leader2) {
      await leader2.stop();
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testAttachmentsAndConfig(): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "castor-attach-test-"));
  const allowedDir = path.join(tmpDir, "allowed");
  const outsideDir = path.join(tmpDir, "outside");
  fs.mkdirSync(allowedDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const prevEnvRoots = process.env.CASTOR_ATTACHMENT_ROOTS;
  try {
    process.env.CASTOR_ATTACHMENT_ROOTS = `${allowedDir}${path.delimiter}${outsideDir}`;
    const envCfg = loadConfig();
    assert.deepEqual(envCfg.attachmentAllowedRoots, [
      path.resolve(allowedDir),
      path.resolve(outsideDir),
    ]);

    const cliCfg = loadConfig({
      argv: ["--attachment-root", allowedDir],
    });
    assert.deepEqual(cliCfg.attachmentAllowedRoots, [path.resolve(allowedDir)]);

    const overrideCfg = loadConfig({
      argv: ["--attachment-root", allowedDir],
      overrides: { attachmentAllowedRoots: [outsideDir] },
    });
    assert.deepEqual(overrideCfg.attachmentAllowedRoots, [outsideDir]);
  } finally {
    if (prevEnvRoots === undefined) {
      delete process.env.CASTOR_ATTACHMENT_ROOTS;
    } else {
      process.env.CASTOR_ATTACHMENT_ROOTS = prevEnvRoots;
    }
  }

  try {
    // Path validation security checks
    assert.throws(() => validateSafeLocalPath(""), AttachmentError);
    assert.throws(() => validateSafeLocalPath("foo\0bar.txt"), AttachmentError);
    assert.throws(
      () => validateSafeLocalPath(path.join(allowedDir, "missing.txt")),
      AttachmentError,
    );
    assert.throws(() => validateSafeLocalPath(allowedDir), AttachmentError);

    const sensitiveNames = [
      ".env",
      ".env.local",
      "credentials.json",
      "secret.pem",
      "priv.key",
      "cert.p12",
      "id_rsa",
    ];
    for (const name of sensitiveNames) {
      const p = path.join(allowedDir, name);
      fs.writeFileSync(p, "SECRET=123", "utf8");
      assert.throws(
        () => validateSafeLocalPath(p, { allowedRoots: [allowedDir] }),
        /ATTACHMENT_FORBIDDEN/,
      );
    }

    const sshDir = path.join(allowedDir, ".ssh");
    fs.mkdirSync(sshDir, { recursive: true });
    const sshConfig = path.join(sshDir, "config");
    fs.writeFileSync(sshConfig, "Host *", "utf8");
    assert.throws(
      () => validateSafeLocalPath(sshConfig, { allowedRoots: [allowedDir] }),
      /ATTACHMENT_FORBIDDEN/,
    );

    const outsideFile = path.join(outsideDir, "outside.txt");
    fs.writeFileSync(outsideFile, "outside", "utf8");
    assert.throws(
      () => validateSafeLocalPath(outsideFile, { allowedRoots: [allowedDir] }),
      /PATH_NOT_ALLOWED/,
    );

    // Symlink pointing outside allowed root is also blocked
    const symlinkOutside = path.join(allowedDir, "link-outside.txt");
    fs.symlinkSync(outsideFile, symlinkOutside);
    assert.throws(
      () => validateSafeLocalPath(symlinkOutside, { allowedRoots: [allowedDir] }),
      /PATH_NOT_ALLOWED/,
    );

    // Dangerous executable extension rejected by inferMimeType
    assert.throws(() => inferMimeType("installer.exe"), /ATTACHMENT_FORBIDDEN/);
    assert.equal(inferMimeType("photo.png"), "image/png");
    assert.equal(inferMimeType("doc.pdf"), "application/pdf");
    assert.equal(inferMimeType("code.ts"), "text/plain");
    assert.equal(inferMimeType("data.json"), "application/json");

    // Empty and oversized attachment limits
    const emptyFile = path.join(allowedDir, "empty.txt");
    fs.writeFileSync(emptyFile, "", "utf8");
    assert.throws(
      () => loadAndValidateAttachments([emptyFile], { allowedRoots: [allowedDir] }),
      AttachmentError,
    );

    const validFile = path.join(allowedDir, "notes.txt");
    fs.writeFileSync(validFile, "Hello Castor Attachment", "utf8");
    assert.throws(
      () =>
        loadAndValidateAttachments([validFile], {
          allowedRoots: [allowedDir],
          maxFileBytes: 5,
        }),
      /exceeds limit/,
    );
    assert.throws(
      () =>
        loadAndValidateAttachments([validFile, validFile], {
          allowedRoots: [allowedDir],
          maxCount: 1,
        }),
      /Too many attachments/,
    );

    const loaded = loadAndValidateAttachments([validFile], {
      allowedRoots: [allowedDir],
    });
    assert.deepEqual(loaded.displayNames, ["notes.txt"]);
    assert.equal(loaded.encoded.length, 1);
    assert.equal(loaded.encoded[0]?.mimeType, "text/plain");
    assert.equal(
      Buffer.from(loaded.encoded[0]!.base64, "base64").toString("utf8"),
      "Hello Castor Attachment",
    );

    // Daemon integration: invalid attachment rejected, valid attachment forwarded
    const policyPath = path.join(tmpDir, "policy.json");
    fs.writeFileSync(policyPath, JSON.stringify({ version: 1, rules: [] }));
    const cfg = loadConfig({
      overrides: {
        wsPort: 0,
        policyPath,
        historyPath: path.join(tmpDir, "chats.json"),
        queuePath: path.join(tmpDir, "queues.json"),
        snapshotPath: path.join(tmpDir, "snapshots.json"),
        attachmentAllowedRoots: [allowedDir],
      },
    });
    const daemon = new CastorDaemon(cfg, new PolicyEngine(policyPath));
    await daemon.start();

    const receivedSendPrompts: Array<{
      attachments?: EncodedAttachment[];
    }> = [];
    const extWs = new WebSocket(`ws://127.0.0.1:${daemon.getPort()}`);
    await new Promise<void>((resolve, reject) => {
      extWs.once("error", reject);
      extWs.once("open", () => {
        extWs.send(
          JSON.stringify({
            type: "hello",
            role: "extension",
            clientId: "mock-ext-attach",
            version: "0.1.0",
          }),
        );
      });
      extWs.on("message", (data) => {
        const msg = WireMessageSchema.parse(JSON.parse(data.toString("utf8")));
        if (msg.type === "hello_ack") {
          resolve();
          return;
        }
        if (msg.type === "rpc_request" && msg.method === "ext.sendPrompt") {
          const p = msg.params as {
            chatId?: string;
            attachments?: EncodedAttachment[];
          };
          receivedSendPrompts.push({ attachments: p.attachments });
          const chatId = p.chatId ?? "attach-chat-1";
          extWs.send(
            JSON.stringify({
              type: "rpc_response",
              id: msg.id,
              ok: true,
              result: {
                chatId,
                tabId: 77,
                url: `https://gemini.google.com/app/${chatId}`,
                accepted: true,
                attachedCount: p.attachments?.length ?? 0,
              },
            }),
          );
          setTimeout(() => {
            extWs.send(
              JSON.stringify({
                type: "event",
                event: "turn_state_changed",
                payload: {
                  snapshot: {
                    chatId,
                    tabId: 77,
                    url: `https://gemini.google.com/app/${chatId}`,
                    state: TurnState.IDLE,
                    previewText: "Attachment received.",
                    autoApprovedTools: [],
                    updatedAt: Date.now(),
                  },
                },
              }),
            );
          }, 15);
          return;
        }
        if (msg.type === "rpc_request" && msg.method === "ext.extractMarkdown") {
          const p = msg.params as { chatId?: string; tabId?: number };
          extWs.send(
            JSON.stringify({
              type: "rpc_response",
              id: msg.id,
              ok: true,
              result: {
                chatId: p.chatId ?? "attach-chat-1",
                tabId: p.tabId ?? 77,
                markdown: "Attachment received.",
                method: "dom_markdown",
              },
            }),
          );
        }
      });
    });

    try {
      await assert.rejects(
        () =>
          daemon.handleCastorChat({
            prompt: "Read env",
            attachments: [path.join(allowedDir, ".env")],
          }),
        (err: unknown) =>
          err instanceof DaemonRpcError && err.code === "INVALID_ATTACHMENT",
      );

      await assert.rejects(
        () =>
          daemon.handleCastorChat({
            prompt: "Read outside",
            attachments: [outsideFile],
          }),
        (err: unknown) =>
          err instanceof DaemonRpcError && err.code === "INVALID_ATTACHMENT",
      );

      const okRes = await daemon.handleCastorChat({
        prompt: "Inspect attached file",
        attachments: [validFile],
        timeoutMs: 5000,
      });
      assert.deepEqual(okRes.attachedFiles, ["notes.txt"]);
      assert.equal(receivedSendPrompts.length, 1);
      assert.equal(receivedSendPrompts[0]?.attachments?.length, 1);
      assert.equal(receivedSendPrompts[0]?.attachments?.[0]?.name, "notes.txt");
    } finally {
      extWs.close();
      await daemon.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testInlineFilesAndDeduplication(): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "castor-inline-test-"));
  const allowedDir = path.join(tmpDir, "workspace");
  fs.mkdirSync(allowedDir, { recursive: true });

  try {
    const codeFile = path.join(allowedDir, "sample.ts");
    fs.writeFileSync(
      codeFile,
      ["line 1", "line 2", "line 3", "line 4", "line 5"].join("\n") + "\n",
      "utf8",
    );
    const emptyFile = path.join(allowedDir, "empty.ts");
    fs.writeFileSync(emptyFile, "", "utf8");
    const binaryFile = path.join(allowedDir, "bin.dat");
    fs.writeFileSync(binaryFile, Buffer.from([0x41, 0x00, 0x42, 0x43]));
    const envFile = path.join(allowedDir, ".env");
    fs.writeFileSync(envFile, "TOKEN=abc", "utf8");

    // Range validation, clamping, empty file, binary & secret rejection
    assert.throws(
      () => sliceInlineFile({ path: codeFile, startLine: 4, endLine: 2 }),
      /startLine/,
    );
    assert.throws(() => sliceInlineFile({ path: binaryFile }), /Binary/);
    assert.throws(() => sliceInlineFile({ path: envFile }), /ATTACHMENT_FORBIDDEN/);

    const clamped = sliceInlineFile({ path: codeFile, startLine: 2, endLine: 99 });
    assert.equal(clamped.startLine, 2);
    assert.equal(clamped.endLine, 5);
    assert.equal(clamped.slicedContent, "line 2\nline 3\nline 4\nline 5");

    const cache = new InlineFileDedupCache();
    const emptyPrep = cache.prepare(undefined, [{ path: emptyFile }]);
    assert.equal(emptyPrep.summaries.length, 1);
    InlineFileSummarySchema.parse(emptyPrep.summaries[0]);
    assert.equal(emptyPrep.summaries[0]?.bytes, 0);
    assert.equal(emptyPrep.summaries[0]?.status, "inlined");

    // Daemon + pending -> real chatId migration + SHA-256 deduplication across turns
    const policyPath = path.join(tmpDir, "policy.json");
    fs.writeFileSync(policyPath, JSON.stringify({ version: 1, rules: [] }));
    const cfg = loadConfig({
      overrides: {
        wsPort: 0,
        policyPath,
        historyPath: path.join(tmpDir, "chats.json"),
        queuePath: path.join(tmpDir, "queues.json"),
        snapshotPath: path.join(tmpDir, "snapshots.json"),
        attachmentAllowedRoots: [allowedDir],
      },
    });
    const daemon = new CastorDaemon(cfg, new PolicyEngine(policyPath));
    await daemon.start();

    const promptsSeen: string[] = [];
    const extWs = new WebSocket(`ws://127.0.0.1:${daemon.getPort()}`);
    await new Promise<void>((resolve, reject) => {
      extWs.once("error", reject);
      extWs.once("open", () => {
        extWs.send(
          JSON.stringify({
            type: "hello",
            role: "extension",
            clientId: "mock-ext-inline",
            version: "0.1.0",
          }),
        );
      });
      extWs.on("message", (data) => {
        const msg = WireMessageSchema.parse(JSON.parse(data.toString("utf8")));
        if (msg.type === "hello_ack") {
          resolve();
          return;
        }
        if (msg.type === "rpc_request" && msg.method === "ext.sendPrompt") {
          const p = msg.params as { prompt: string; chatId?: string };
          promptsSeen.push(p.prompt);
          const isNew = !p.chatId;
          const tempChatId = p.chatId ?? "pending-50";
          extWs.send(
            JSON.stringify({
              type: "rpc_response",
              id: msg.id,
              ok: true,
              result: {
                chatId: tempChatId,
                tabId: 50,
                url: `https://gemini.google.com/app/${tempChatId}`,
                accepted: true,
              },
            }),
          );
          setTimeout(() => {
            const finalChatId = isNew ? "inline-real-50" : tempChatId;
            if (isNew) {
              extWs.send(
                JSON.stringify({
                  type: "event",
                  event: "chat_id_assigned",
                  payload: {
                    oldChatId: tempChatId,
                    chatId: finalChatId,
                    tabId: 50,
                    url: `https://gemini.google.com/app/${finalChatId}`,
                  },
                }),
              );
            }
            extWs.send(
              JSON.stringify({
                type: "event",
                event: "turn_state_changed",
                payload: {
                  snapshot: {
                    chatId: finalChatId,
                    tabId: 50,
                    url: `https://gemini.google.com/app/${finalChatId}`,
                    state: TurnState.IDLE,
                    previewText: "Inline processed.",
                    autoApprovedTools: [],
                    updatedAt: Date.now(),
                  },
                },
              }),
            );
          }, 15);
          return;
        }
        if (msg.type === "rpc_request" && msg.method === "ext.extractMarkdown") {
          const p = msg.params as { chatId?: string; tabId?: number };
          extWs.send(
            JSON.stringify({
              type: "rpc_response",
              id: msg.id,
              ok: true,
              result: {
                chatId: p.chatId ?? "inline-real-50",
                tabId: p.tabId ?? 50,
                markdown: "Inline processed.",
                method: "dom_markdown",
              },
            }),
          );
        }
      });
    });

    try {
      await assert.rejects(
        () =>
          daemon.handleCastorChat({
            prompt: "Should fail",
            inlineFiles: [{ path: envFile }],
          }),
        (err: unknown) =>
          err instanceof DaemonRpcError && err.code === "INVALID_INLINE_FILE",
      );

      // Turn 1: new chat -> pending-50 -> migrated to inline-real-50
      const turn1 = await daemon.handleCastorChat({
        prompt: "Explain lines 2-4",
        inlineFiles: [{ path: codeFile, startLine: 2, endLine: 4 }],
        timeoutMs: 5000,
      });
      assert.equal(turn1.chatId, "inline-real-50");
      assert.equal(turn1.inlineFileSummaries?.[0]?.status, "inlined");
      assert.ok(promptsSeen[0]?.includes("### File: `sample.ts` (lines 2-4"));
      assert.ok(promptsSeen[0]?.includes("line 2\nline 3\nline 4"));

      // Turn 2: same chatId + unchanged slice -> deduplicated
      const turn2 = await daemon.handleCastorChat({
        prompt: "Follow up on same slice",
        chatId: "inline-real-50",
        inlineFiles: [{ path: codeFile, startLine: 2, endLine: 4 }],
        timeoutMs: 5000,
      });
      assert.equal(turn2.inlineFileSummaries?.[0]?.status, "deduplicated");
      assert.ok(
        promptsSeen[1]?.includes("[Unchanged file context omitted: sample.ts"),
      );
      assert.equal(promptsSeen[1]?.includes("line 2\nline 3\nline 4"), false);

      // Turn 3: modify file -> SHA-256 changes -> re-inlined
      fs.writeFileSync(
        codeFile,
        ["line 1", "line 2 edited", "line 3", "line 4", "line 5"].join("\n") +
          "\n",
        "utf8",
      );
      const turn3 = await daemon.handleCastorChat({
        prompt: "Check modified slice",
        chatId: "inline-real-50",
        inlineFiles: [{ path: codeFile, startLine: 2, endLine: 4 }],
        timeoutMs: 5000,
      });
      assert.equal(turn3.inlineFileSummaries?.[0]?.status, "inlined");
      assert.ok(promptsSeen[2]?.includes("line 2 edited"));
    } finally {
      extWs.close();
      await daemon.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testModelSwitchingAndAdaptiveTimeout(): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "castor-model-test-"));
  const policyPath = path.join(tmpDir, "policy.json");
  fs.writeFileSync(policyPath, JSON.stringify({ version: 1, rules: [] }));

  const cfg = loadConfig({
    overrides: {
      wsPort: 0,
      policyPath,
      historyPath: path.join(tmpDir, "chats.json"),
      queuePath: path.join(tmpDir, "queues.json"),
      snapshotPath: path.join(tmpDir, "snapshots.json"),
      defaultWaitTimeoutSec: 0.06,
    },
  });
  const daemon = new CastorDaemon(cfg, new PolicyEngine(policyPath));
  await daemon.start();

  const seenModels: Array<string | undefined> = [];
  const settledChats = new Set<string>();
  const extWs = new WebSocket(`ws://127.0.0.1:${daemon.getPort()}`);
  await new Promise<void>((resolve, reject) => {
    extWs.once("error", reject);
    extWs.once("open", () => {
      extWs.send(
        JSON.stringify({
          type: "hello",
          role: "extension",
          clientId: "mock-ext-model",
          version: "0.1.0",
        }),
      );
    });
    extWs.on("message", (data) => {
      const msg = WireMessageSchema.parse(JSON.parse(data.toString("utf8")));
      if (msg.type === "hello_ack") {
        resolve();
        return;
      }
      if (msg.type === "rpc_request" && msg.method === "ext.sendPrompt") {
        const p = msg.params as { chatId?: string; model?: string };
        seenModels.push(p.model);
        const chatId = p.chatId ?? `model-chat-${seenModels.length}`;
        const activeModel = p.model ?? "2.5 Flash";
        settledChats.delete(chatId);
        extWs.send(
          JSON.stringify({
            type: "rpc_response",
            id: msg.id,
            ok: true,
            result: {
              chatId,
              tabId: 88,
              url: `https://gemini.google.com/app/${chatId}`,
              accepted: true,
              activeModel,
              modelSwitched: p.model !== undefined,
            },
          }),
        );
        // Settle after 130ms (> 60ms defaultWaitTimeoutSec, < 180s thinking timeout)
        setTimeout(() => {
          settledChats.add(chatId);
          extWs.send(
            JSON.stringify({
              type: "event",
              event: "turn_state_changed",
              payload: {
                snapshot: {
                  chatId,
                  tabId: 88,
                  url: `https://gemini.google.com/app/${chatId}`,
                  activeModel,
                  state: TurnState.IDLE,
                  previewText: `Answered with ${activeModel}`,
                  autoApprovedTools: [],
                  updatedAt: Date.now(),
                },
              },
            }),
          );
        }, 130);
        return;
      }
      if (msg.type === "rpc_request" && msg.method === "ext.extractMarkdown") {
        const p = msg.params as { chatId?: string; tabId?: number };
        extWs.send(
          JSON.stringify({
            type: "rpc_response",
            id: msg.id,
            ok: true,
            result: {
              chatId: p.chatId ?? "model-chat-1",
              tabId: p.tabId ?? 88,
              markdown: "Model reply markdown",
              method: "dom_markdown",
            },
          }),
        );
        return;
      }
      if (msg.type === "rpc_request" && msg.method === "ext.inspectTurn") {
        const p = msg.params as { chatId?: string; tabId?: number };
        const chatId = p.chatId ?? "model-chat-1";
        const isSettled = settledChats.has(chatId);
        extWs.send(
          JSON.stringify({
            type: "rpc_response",
            id: msg.id,
            ok: true,
            result: {
              chatId,
              tabId: p.tabId ?? 88,
              url: `https://gemini.google.com/app/${chatId}`,
              activeModel: "2.5 Pro",
              state: isSettled ? TurnState.IDLE : TurnState.STREAMING,
              previewText: isSettled ? "Model inspect reply" : "Thinking...",
              ...(isSettled ? { markdown: "Model reply markdown" } : {}),
              autoApprovedTools: [],
              updatedAt: Date.now(),
            },
          }),
        );
      }
    });
  });

  const bridge = new WsProxyBridge({
    host: "127.0.0.1",
    port: daemon.getPort(),
    role: "proxy",
    autoReconnect: false,
  });
  await bridge.connect();

  const mcpServer = createCastorMcpServer(bridge, "0.1.0");
  const mcpClient = new Client({
    name: "castor-model-selftest",
    version: "0.1.0",
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([
    mcpServer.connect(serverTransport),
    mcpClient.connect(clientTransport),
  ]);

  try {
    // 1. Non-thinking model with omitted timeoutMs uses daemon base timeout (60ms) -> times out
    const flashTimeoutRes = await bridge.chat({
      prompt: "Quick flash prompt",
      chatId: "flash-timeout-chat",
      model: "2.5 Flash",
    });
    assert.equal(flashTimeoutRes.state, TurnState.STREAMING);
    await delay(100);

    // 2. Thinking/Pro model with omitted timeoutMs adapts 60ms -> 180s -> completes cleanly
    const proBridgeRes = await bridge.chat({
      prompt: "Deep reasoning via bridge",
      chatId: "pro-bridge-chat",
      model: "2.5 Pro",
    });
    assert.equal(proBridgeRes.state, TurnState.IDLE);
    assert.equal(proBridgeRes.activeModel, "2.5 Pro");
    assert.equal(proBridgeRes.modelSwitched, true);

    // 3. Thinking/Pro model via MCP with omitted wait_timeout_sec adapts cleanly & reports snake_case fields
    const proAdaptiveCall = await mcpClient.callTool({
      name: "castor_chat",
      arguments: {
        prompt: "Deep reasoning prompt",
        chat_id: "pro-adaptive-chat",
        model: "2.5 Pro",
      },
    });
    const proPayload = JSON.parse(extractToolText(proAdaptiveCall)) as {
      status: string;
      chat_id: string;
      active_model?: string;
      model_switched?: boolean;
    };
    assert.equal(proPayload.status, "completed");
    assert.equal(proPayload.chat_id, "pro-adaptive-chat");
    assert.equal(proPayload.active_model, "2.5 Pro");
    assert.equal(proPayload.model_switched, true);

    // 4. castor_inspect reports active_model
    const inspectProCall = await mcpClient.callTool({
      name: "castor_inspect",
      arguments: { chat_id: "pro-adaptive-chat" },
    });
    const inspectProPayload = JSON.parse(extractToolText(inspectProCall)) as {
      status: string;
      active_model?: string;
    };
    assert.equal(inspectProPayload.status, "completed");
    assert.equal(inspectProPayload.active_model, "2.5 Pro");

    // 5. Explicit wait_timeout_sec on Thinking/Pro model is honored (50ms -> times out)
    const explicitTimeoutCall = await mcpClient.callTool({
      name: "castor_chat",
      arguments: {
        prompt: "Explicit short timeout on Pro",
        chat_id: "pro-explicit-timeout-chat",
        model: "2.5 Pro",
        wait_timeout_sec: 0.05,
      },
    });
    const explicitPayload = JSON.parse(extractToolText(explicitTimeoutCall)) as {
      status: string;
    };
    assert.equal(explicitPayload.status, "timeout");
    assert.deepEqual(seenModels, ["2.5 Flash", "2.5 Pro", "2.5 Pro", "2.5 Pro"]);
  } finally {
    await mcpClient.close();
    await mcpServer.close();
    await bridge.close();
    extWs.close();
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testOpenAiCompatLayer(): Promise<void> {
  // Config parsing for CASTOR_OPENAI_API_KEY and --openai-api-key
  const prevApiKey = process.env.CASTOR_OPENAI_API_KEY;
  try {
    process.env.CASTOR_OPENAI_API_KEY = "env-secret-key";
    assert.equal(loadConfig().openaiApiKey, "env-secret-key");
    assert.equal(
      loadConfig({ argv: ["--openai-api-key", "cli-secret-key"] }).openaiApiKey,
      "cli-secret-key",
    );
    assert.equal(
      loadConfig({
        argv: ["--openai-api-key", "cli-secret-key"],
        overrides: { openaiApiKey: "override-key" },
      }).openaiApiKey,
      "override-key",
    );
    assert.equal(
      loadConfig({ overrides: { openaiApiKey: "" } }).openaiApiKey,
      undefined,
    );
  } finally {
    if (prevApiKey === undefined) {
      delete process.env.CASTOR_OPENAI_API_KEY;
    } else {
      process.env.CASTOR_OPENAI_API_KEY = prevApiKey;
    }
  }

  // Model alias resolution unit checks
  assert.deepEqual(resolveOpenAiModelAlias(undefined), {
    responseModel: "castor-gemini",
  });
  assert.deepEqual(resolveOpenAiModelAlias("castor-gemini"), {
    responseModel: "castor-gemini",
  });
  assert.deepEqual(resolveOpenAiModelAlias("auto"), { responseModel: "auto" });
  assert.deepEqual(resolveOpenAiModelAlias("gemini-fast"), {
    responseModel: "gemini-fast",
    castorModel: "Fast",
  });
  assert.deepEqual(resolveOpenAiModelAlias("gemini-thinking"), {
    responseModel: "gemini-thinking",
    castorModel: "Thinking",
  });
  assert.deepEqual(resolveOpenAiModelAlias("gemini-pro"), {
    responseModel: "gemini-pro",
    castorModel: "Pro",
  });
  assert.deepEqual(resolveOpenAiModelAlias("2.5 Pro"), {
    responseModel: "2.5 Pro",
    castorModel: "2.5 Pro",
  });

  const capturedChats: CastorChatParams[] = [];
  let nextChatHandler: (params: CastorChatParams) => Promise<CastorChatResult> =
    async (params) => ({
      chatId: params.chatId ?? "chat-openai-1",
      url: `https://gemini.google.com/app/${params.chatId ?? "chat-openai-1"}`,
      activeModel: params.model ?? "2.5 Flash",
      state: TurnState.IDLE,
      previewText: "Preview fallback",
      markdown: "# Markdown Answer",
      autoApprovedTools: [],
      updatedAt: Date.now(),
    });

  const mockBridge: CastorBridge = {
    async chat(params) {
      capturedChats.push(params);
      return nextChatHandler(params);
    },
    async inspect() {
      throw new Error("not used");
    },
    async findChats() {
      return { chats: [] };
    },
    async status() {
      throw new Error("not used");
    },
    async debugDumpDom() {
      throw new Error("not used");
    },
    async reloadExtension() {
      throw new Error("not used");
    },
    async close() {},
  };

  const openServer = await startHttpMcpServer(mockBridge, {
    host: "127.0.0.1",
    port: 0,
    version: "0.1.0",
  });
  const baseUrl = `http://127.0.0.1:${openServer.port}`;

  try {
    // 1. OPTIONS preflight + GET /v1/models
    const optRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "OPTIONS",
    });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get("access-control-allow-origin"), "*");
    assert.ok(
      optRes.headers
        .get("access-control-allow-headers")
        ?.includes("X-Castor-Chat-Id"),
    );
    assert.ok(
      optRes.headers
        .get("access-control-expose-headers")
        ?.includes("X-Castor-Chat-Id"),
    );

    const modelsRes = await fetch(`${baseUrl}/v1/models`);
    assert.equal(modelsRes.status, 200);
    assert.equal(modelsRes.headers.get("access-control-allow-origin"), "*");
    const modelsJson = (await modelsRes.json()) as {
      object: string;
      data: Array<{ id: string; object: string; created: number; owned_by: string }>;
    };
    assert.equal(modelsJson.object, "list");
    assert.deepEqual(
      modelsJson.data.map((m) => m.id),
      ["castor-gemini", "gemini-fast", "gemini-thinking", "gemini-pro"],
    );
    for (const entry of modelsJson.data) {
      assert.equal(entry.object, "model");
      assert.equal(entry.owned_by, "castor");
      assert.equal(typeof entry.created, "number");
    }

    // 2. Non-streaming completion: text-parts + system formatting, markdown preferred over previewText
    const compRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "castor-gemini",
        messages: [
          { role: "system", content: "Be concise." },
          { role: "user", content: [{ type: "text", text: "Hello Gemini" }] },
        ],
      }),
    });
    assert.equal(compRes.status, 200);
    assert.equal(compRes.headers.get("x-castor-chat-id"), "chat-openai-1");
    assert.equal(
      compRes.headers.get("x-castor-chat-url"),
      "https://gemini.google.com/app/chat-openai-1",
    );
    assert.equal(compRes.headers.get("x-castor-active-model"), "2.5 Flash");
    assert.equal(compRes.headers.get("access-control-allow-origin"), "*");
    const compJson = (await compRes.json()) as {
      id: string;
      object: string;
      model: string;
      choices: Array<{
        index: number;
        message: { role: string; content: string };
        finish_reason: string;
      }>;
      usage: {
        prompt_tokens: number;
        completion_tokens: number;
        total_tokens: number;
      };
    };
    assert.ok(compJson.id.startsWith("chatcmpl-"));
    assert.equal(compJson.object, "chat.completion");
    assert.equal(compJson.model, "castor-gemini");
    assert.equal(compJson.choices[0]?.message.role, "assistant");
    assert.equal(compJson.choices[0]?.message.content, "# Markdown Answer");
    assert.equal(compJson.choices[0]?.finish_reason, "stop");
    assert.ok(compJson.usage.prompt_tokens > 0);
    assert.ok(compJson.usage.completion_tokens > 0);
    assert.equal(
      compJson.usage.total_tokens,
      compJson.usage.prompt_tokens + compJson.usage.completion_tokens,
    );
    assert.equal(
      capturedChats[0]?.prompt,
      "[System]\nBe concise.\n\n[User]\nHello Gemini",
    );
    assert.equal(capturedChats[0]?.newChat, true);
    assert.equal(capturedChats[0]?.model, undefined);
    assert.equal(capturedChats[0]?.timeoutExplicit, false);

    // Fallback to previewText when markdown is empty/absent
    nextChatHandler = async () => ({
      chatId: "chat-preview-only",
      url: "https://gemini.google.com/app/chat-preview-only",
      state: TurnState.IDLE,
      previewText: "Only preview text",
      markdown: "",
      autoApprovedTools: [],
      updatedAt: Date.now(),
    });
    const previewRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [{ role: "user", content: "Single verbatim prompt" }],
      }),
    });
    assert.equal(previewRes.status, 200);
    const previewJson = (await previewRes.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    assert.equal(previewJson.choices[0]?.message.content, "Only preview text");
    assert.equal(capturedChats[1]?.prompt, "Single verbatim prompt");

    // 3. Streaming SSE frames
    nextChatHandler = async (params) => ({
      chatId: params.chatId ?? "chat-sse-1",
      url: "https://gemini.google.com/app/chat-sse-1",
      activeModel: "2.5 Pro",
      state: TurnState.IDLE,
      previewText: "Stream preview",
      markdown: "Streamed **content**",
      autoApprovedTools: [],
      updatedAt: Date.now(),
    });
    const sseRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-pro",
        stream: true,
        timeout_sec: 12,
        messages: [{ role: "user", content: "Stream this" }],
      }),
    });
    assert.equal(sseRes.status, 200);
    assert.ok(
      sseRes.headers.get("content-type")?.includes("text/event-stream"),
    );
    assert.equal(sseRes.headers.get("cache-control"), "no-cache");
    assert.equal(sseRes.headers.get("x-castor-chat-id"), "chat-sse-1");
    assert.equal(
      sseRes.headers.get("x-castor-chat-url"),
      "https://gemini.google.com/app/chat-sse-1",
    );
    const sseText = await sseRes.text();
    const sseFrames = sseText
      .split("\n\n")
      .map((f) => f.trim())
      .filter((f) => f.length > 0);
    assert.equal(sseFrames.length, 4);
    const roleChunk = JSON.parse(sseFrames[0]!.replace(/^data:\s*/, "")) as {
      object: string;
      model: string;
      choices: Array<{ delta: { role?: string; content?: string }; finish_reason: string | null }>;
    };
    assert.equal(roleChunk.object, "chat.completion.chunk");
    assert.equal(roleChunk.model, "gemini-pro");
    assert.equal(roleChunk.choices[0]?.delta.role, "assistant");
    assert.equal(roleChunk.choices[0]?.delta.content, "");
    assert.equal(roleChunk.choices[0]?.finish_reason, null);

    const contentChunk = JSON.parse(sseFrames[1]!.replace(/^data:\s*/, "")) as {
      choices: Array<{ delta: { content?: string }; finish_reason: string | null }>;
    };
    assert.equal(contentChunk.choices[0]?.delta.content, "Streamed **content**");
    assert.equal(contentChunk.choices[0]?.finish_reason, null);

    const finishChunk = JSON.parse(sseFrames[2]!.replace(/^data:\s*/, "")) as {
      choices: Array<{ delta: Record<string, unknown>; finish_reason: string | null }>;
    };
    assert.deepEqual(finishChunk.choices[0]?.delta, {});
    assert.equal(finishChunk.choices[0]?.finish_reason, "stop");
    assert.equal(sseFrames[3], "data: [DONE]");
    assert.equal(capturedChats[2]?.model, "Pro");
    assert.equal(capturedChats[2]?.timeoutExplicit, true);
    assert.equal(capturedChats[2]?.timeoutMs, 12000);

    // 4. X-Castor-Chat-Id continuation + X-Castor-Ephemeral + model alias mapping
    const contRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Castor-Chat-Id": "header-chat-42",
        "X-Castor-Ephemeral": "true",
      },
      body: JSON.stringify({
        model: "gemini-thinking",
        chat_id: "body-chat-ignored",
        messages: [
          { role: "system", content: "Ignored history" },
          { role: "user", content: "First question" },
          { role: "assistant", content: "First answer" },
          { role: "user", content: "Latest follow-up" },
        ],
      }),
    });
    assert.equal(contRes.status, 200);
    assert.equal(capturedChats[3]?.chatId, "header-chat-42");
    assert.equal(capturedChats[3]?.newChat, undefined);
    assert.equal(capturedChats[3]?.prompt, "Latest follow-up");
    assert.equal(capturedChats[3]?.ephemeral, true);
    assert.equal(capturedChats[3]?.model, "Thinking");

    // 5. Error mappings: 400, 409, 504, 502 (TurnState.ERROR + bridge throw)
    const badJsonRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not-json",
    });
    assert.equal(badJsonRes.status, 400);

    const emptyMsgRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });
    assert.equal(emptyMsgRes.status, 400);

    const emptyPromptRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: "c-1",
        messages: [{ role: "assistant", content: "No user message" }],
      }),
    });
    assert.equal(emptyPromptRes.status, 400);

    nextChatHandler = async () => ({
      chatId: "chat-409",
      url: "https://gemini.google.com/app/chat-409",
      state: TurnState.NEEDS_HUMAN_APPROVAL,
      previewText: "",
      autoApprovedTools: [],
      updatedAt: Date.now(),
    });
    const approvalRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-fast",
        messages: [{ role: "user", content: "Run dangerous tool" }],
      }),
    });
    assert.equal(approvalRes.status, 409);
    const approvalJson = (await approvalRes.json()) as {
      error: { type: string; code: string; chat_id: string; url: string };
    };
    assert.equal(approvalJson.error.type, "conflict_error");
    assert.equal(approvalJson.error.code, "needs_human_approval");
    assert.equal(approvalJson.error.chat_id, "chat-409");
    assert.equal(capturedChats[4]?.model, "Fast");

    nextChatHandler = async () => ({
      chatId: "chat-504",
      url: "https://gemini.google.com/app/chat-504",
      state: TurnState.STREAMING,
      previewText: "Partial",
      autoApprovedTools: [],
      updatedAt: Date.now(),
    });
    const timeoutRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "custom-model",
        messages: [{ role: "user", content: "Slow turn" }],
      }),
    });
    assert.equal(timeoutRes.status, 504);
    const timeoutJson = (await timeoutRes.json()) as {
      error: { type: string; code: string; chat_id: string };
    };
    assert.equal(timeoutJson.error.type, "timeout_error");
    assert.equal(timeoutJson.error.code, "turn_timeout");
    assert.equal(timeoutJson.error.chat_id, "chat-504");
    assert.equal(capturedChats[5]?.model, "custom-model");

    nextChatHandler = async () => ({
      chatId: "chat-502",
      url: "https://gemini.google.com/app/chat-502",
      state: TurnState.ERROR,
      previewText: "",
      error: "Extension disconnected",
      autoApprovedTools: [],
      updatedAt: Date.now(),
    });
    const turnErrRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "Fail turn" }] }),
    });
    assert.equal(turnErrRes.status, 502);
    const turnErrJson = (await turnErrRes.json()) as {
      error: { type: string; code: string; message: string };
    };
    assert.equal(turnErrJson.error.type, "upstream_error");
    assert.equal(turnErrJson.error.code, "castor_upstream_error");
    assert.equal(turnErrJson.error.message, "Extension disconnected");

    nextChatHandler = async () => {
      throw new Error("Bridge RPC exploded");
    };
    const throwRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "Throw" }] }),
    });
    assert.equal(throwRes.status, 502);
    const throwJson = (await throwRes.json()) as {
      error: { type: string; code: string; message: string };
    };
    assert.equal(throwJson.error.type, "upstream_error");
    assert.equal(throwJson.error.code, "castor_upstream_error");
    assert.equal(throwJson.error.message, "Bridge RPC exploded");

    // 8. Existing /health and /mcp 404/400 unaffected
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), { ok: true });

    const mcp404Res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "mcp-session-id": "non-existent",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(mcp404Res.status, 404);

    const mcp400Res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    assert.equal(mcp400Res.status, 400);
  } finally {
    await openServer.close();
  }

  // 6. Optional Bearer auth via openaiApiKey
  nextChatHandler = async () => ({
    chatId: "chat-auth-1",
    url: "https://gemini.google.com/app/chat-auth-1",
    state: TurnState.IDLE,
    previewText: "Authed reply",
    markdown: "Authed reply",
    autoApprovedTools: [],
    updatedAt: Date.now(),
  });
  const authServer = await startHttpMcpServer(mockBridge, {
    host: "127.0.0.1",
    port: 0,
    version: "0.1.0",
    openaiApiKey: "super-secret-castor-key",
  });
  const authUrl = `http://127.0.0.1:${authServer.port}`;
  try {
    const noAuthModels = await fetch(`${authUrl}/v1/models`);
    assert.equal(noAuthModels.status, 401);
    const noAuthJson = (await noAuthModels.json()) as {
      error: { type: string; code: string };
    };
    assert.equal(noAuthJson.error.type, "authentication_error");
    assert.equal(noAuthJson.error.code, "invalid_api_key");

    const wrongAuthChat = await fetch(`${authUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer wrong-key",
      },
      body: JSON.stringify({ messages: [{ role: "user", content: "Hi" }] }),
    });
    assert.equal(wrongAuthChat.status, 401);

    const preflightAuth = await fetch(`${authUrl}/v1/chat/completions`, {
      method: "OPTIONS",
    });
    assert.equal(preflightAuth.status, 204);

    const healthNoAuth = await fetch(`${authUrl}/health`);
    assert.equal(healthNoAuth.status, 200);
    assert.deepEqual(await healthNoAuth.json(), { ok: true });

    const validAuthModels = await fetch(`${authUrl}/v1/models`, {
      headers: { Authorization: "Bearer super-secret-castor-key" },
    });
    assert.equal(validAuthModels.status, 200);

    const validAuthChat = await fetch(`${authUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer super-secret-castor-key",
      },
      body: JSON.stringify({ messages: [{ role: "user", content: "Hello" }] }),
    });
    assert.equal(validAuthChat.status, 200);
    const validChatJson = (await validAuthChat.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    assert.equal(validChatJson.choices[0]?.message.content, "Authed reply");
  } finally {
    await authServer.close();
  }
}

async function main(): Promise<void> {
  await testPolicyEngine();
  console.error("[selfTest] PASS policyEngine");

  await testKeyedMutex();
  console.error("[selfTest] PASS keyedMutex");

  await testChatHistoryStore();
  console.error("[selfTest] PASS chatHistoryStore");

  await testChatHistoryRenameRetry();
  console.error("[selfTest] PASS chatHistoryRenameRetry");

  await testTurnSnapshotStore();
  console.error("[selfTest] PASS turnSnapshotStore");

  await testReloadExtension();
  console.error("[selfTest] PASS reloadExtension");

  await testQueueStoreAndDaemonRpc();
  console.error("[selfTest] PASS queueStoreAndDaemonRpc");

  await testDaemonHistoryAndOfflineFindFallback();
  console.error("[selfTest] PASS daemonHistoryAndOfflineFindFallback");

  await testDaemonSnapshotRestartRecovery();
  console.error("[selfTest] PASS daemonSnapshotRestartRecovery");

  await testSessionObservationAndReconciliation();
  console.error("[selfTest] PASS sessionObservationAndReconciliation");

  await testLeaderProxyAndMcpFlow();
  console.error("[selfTest] PASS leaderProxyAndMcpFlow");

  await testModulesACEphemeralCacheFindAndEvents();
  console.error("[selfTest] PASS modulesACEphemeralCacheFindAndEvents");

  await testModuleDAsyncDispatchAndHttp404();
  console.error("[selfTest] PASS moduleDAsyncDispatchAndHttp404");

  await testProxyBackoffAndResilientLeaderPromotion();
  console.error("[selfTest] PASS proxyBackoffAndResilientLeaderPromotion");

  await testAttachmentsAndConfig();
  console.error("[selfTest] PASS attachmentsAndConfig");

  await testInlineFilesAndDeduplication();
  console.error("[selfTest] PASS inlineFilesAndDeduplication");

  await testModelSwitchingAndAdaptiveTimeout();
  console.error("[selfTest] PASS modelSwitchingAndAdaptiveTimeout");

  await testOpenAiCompatLayer();
  console.error("[selfTest] PASS openAiCompatLayer");

  console.error("[selfTest] ALL TESTS PASSED");
}

main().catch((err) => {
  console.error("[selfTest] FAILED:", err);
  process.exit(1);
});
