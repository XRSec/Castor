import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { WebSocket } from "ws";
import {
  TurnState,
  TurnStateChangedPayloadSchema,
  WireMessageSchema,
  type RpcRequest,
  type WireMessage,
} from "@castor/shared";
import { ChatHistoryStore } from "./chatHistoryStore.js";
import { loadConfig } from "./config.js";
import { CastorDaemon } from "./daemon.js";
import { createCastorMcpServer, formatTurnPayload } from "./mcpServer.js";
import { KeyedMutex, NEW_CHAT_MUTEX_KEY } from "./mutex.js";
import { PolicyEngine } from "./policyEngine.js";
import { WsProxyBridge } from "./rpcBridge.js";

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
}

async function connectMockExtension(
  wsUrl: string,
  options: { scenario: MockExtensionScenario },
): Promise<MockExtensionHandle> {
  const ws = new WebSocket(wsUrl);
  const extractMarkdownCalls: Array<{ chatId?: string; tabId?: number }> = [];
  let nextNewTabId = 42;

  const sendWire = (msg: WireMessage) => {
    ws.send(JSON.stringify(msg));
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
  const config = loadConfig({ overrides: { wsPort: 0, historyPath } });
  const policyEngine = new PolicyEngine(config.policyPath);

  const leader = new CastorDaemon(config, policyEngine);
  await leader.start();
  const port = leader.getPort();
  assert.ok(port > 0, "Expected ephemeral WS port > 0");

  // Verify second daemon detects EADDRINUSE on the same port
  const secondConfig = loadConfig({ overrides: { wsPort: port, historyPath } });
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
  const config = loadConfig({ overrides: { wsPort: 0, historyPath } });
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
  const config = loadConfig({ overrides: { wsPort: 0, historyPath } });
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

async function main(): Promise<void> {
  await testPolicyEngine();
  console.error("[selfTest] PASS policyEngine");

  await testKeyedMutex();
  console.error("[selfTest] PASS keyedMutex");

  await testChatHistoryStore();
  console.error("[selfTest] PASS chatHistoryStore");

  await testDaemonHistoryAndOfflineFindFallback();
  console.error("[selfTest] PASS daemonHistoryAndOfflineFindFallback");

  await testSessionObservationAndReconciliation();
  console.error("[selfTest] PASS sessionObservationAndReconciliation");

  await testLeaderProxyAndMcpFlow();
  console.error("[selfTest] PASS leaderProxyAndMcpFlow");

  console.error("[selfTest] ALL TESTS PASSED");
}

main().catch((err) => {
  console.error("[selfTest] FAILED:", err);
  process.exit(1);
});
