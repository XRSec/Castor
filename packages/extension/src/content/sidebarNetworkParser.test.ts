/**
 * Purpose: Unit tests for batchexecute sidebar conversation network parser.
 * Context: Verifies anti-XSSI stripping, multi-chunk wrb.fr scanning, timestamps, pins, and safety guards.
 * Exports/Usage: Executed directly via tsx (`pnpm --filter @castor/extension exec tsx src/content/sidebarNetworkParser.test.ts`).
 * Prerequisites: None (pure Node/tsx execution without DOM).
 */
import {
  MAX_BATCHEXECUTE_PARSE_BYTES,
  parseBatchexecuteSidebarChats,
} from "./sidebarNetworkParser.js";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(
      `${message}: expected ${String(expected)}, got ${String(actual)}`,
    );
  }
}

function assertDeepEqual(actual: unknown, expected: unknown, message: string): void {
  const actualJson = JSON.stringify(actual);
  const expectedJson = JSON.stringify(expected);
  if (actualJson !== expectedJson) {
    throw new Error(
      `${message}: expected ${expectedJson}, got ${actualJson}`,
    );
  }
}

function testMultiChunkAndVaryingRpcids(): void {
  const innerA = JSON.stringify([
    [
      [
        "c_aabbccddeeff0011",
        "Design Review Notes",
        null,
        null,
        null,
        [1735689600, 500_000_000],
        null,
        true,
      ],
      [
        "c_1122334455667788",
        "TypeScript Migration",
        "https://gemini.google.com/app/1122334455667788",
        1735690000,
        false,
      ],
    ],
    "next_cursor_token",
  ]);
  const innerB = JSON.stringify({
    conversations: [
      {
        conversationId: "c_9988776655443322",
        title: "中文对话测试",
        updatedAt: 1735691234567,
        isPinned: true,
      },
      {
        conversationId: "c_0011223344556677",
        url: "https://gemini.google.com/app/0011223344556677",
        hexRef: "deadbeef12345678",
        summary: "Fallback Object Title",
        updatedAt: 42, // implausible timestamp should be ignored
      },
    ],
  });
  const nonChatInner = JSON.stringify({ status: "ok", items: [1, 2, 3] });

  const chunk1 = JSON.stringify([
    ["wrb.fr", "UnknownRpcOne", innerA, null, null, null, "generic"],
    ["wrb.fr", "NonChatRpc", nonChatInner, null, null, null, "generic"],
  ]);
  const chunk2 = JSON.stringify([
    ["wrb.fr", "CustomRpcTwo99", innerB, null, null, null, "generic"],
    ["di", 120],
  ]);

  const raw = `)]}'\n\n${chunk1.length}\n${chunk1}\n${chunk2.length}\n${chunk2}\n`;
  const parsed = parseBatchexecuteSidebarChats(raw);

  assertEqual(parsed.length, 4, "Should parse 4 chats across multiple rpcids and chunks");
  assertDeepEqual(
    parsed[0],
    {
      chatId: "aabbccddeeff0011",
      title: "Design Review Notes",
      order: 0,
      updatedAtMs: 1735689600500,
      isPinned: true,
    },
    "Chat 0 should parse [epochSec, nanos] and pin boolean",
  );
  assertDeepEqual(
    parsed[1],
    {
      chatId: "1122334455667788",
      title: "TypeScript Migration",
      order: 1,
      updatedAtMs: 1735690000000,
      isPinned: false,
    },
    "Chat 1 should convert epoch seconds to ms and exclude URL as title",
  );
  assertDeepEqual(
    parsed[2],
    {
      chatId: "9988776655443322",
      title: "中文对话测试",
      order: 2,
      updatedAtMs: 1735691234567,
      isPinned: true,
    },
    "Chat 2 should parse epoch ms and object isPinned",
  );
  assertDeepEqual(
    parsed[3],
    {
      chatId: "0011223344556677",
      title: "Fallback Object Title",
      order: 3,
    },
    "Chat 3 should ignore implausible timestamp, URL, and bare hex, omitting unknown isPinned",
  );
}

function testDedupMetadataMergeAndPlainFrame(): void {
  const inner = JSON.stringify([
    ["c_fedcba9876543210", "https://gemini.google.com/app/fedcba9876543210"],
    ["c_aaaa1111bbbb2222", "Second Chat", [1735700000, 0], true, false],
    [
      "c_fedcba9876543210",
      "Recovered Title",
      "r_0011223344556677",
      [1735701000, 250_000_000],
      { pinned: true },
    ],
  ]);
  const raw = `)]}'\n${JSON.stringify([["wrb.fr", "AnyRpcId", inner]])}`;
  const parsed = parseBatchexecuteSidebarChats(raw);

  assertEqual(parsed.length, 2, "Should deduplicate repeated chatId while preserving order");
  assertDeepEqual(
    parsed[0],
    {
      chatId: "fedcba9876543210",
      title: "Recovered Title",
      order: 0,
      updatedAtMs: 1735701000250,
      isPinned: true,
    },
    "Duplicate entry should merge richer title, timestamp, and isPinned",
  );
  assertDeepEqual(
    parsed[1],
    {
      chatId: "aaaa1111bbbb2222",
      title: "Second Chat",
      order: 1,
      updatedAtMs: 1735700000000,
    },
    "Ambiguous multiple booleans in tuple should omit isPinned",
  );
}

function testGuardsAndNonConversationPayloads(): void {
  assertEqual(parseBatchexecuteSidebarChats("").length, 0, "Empty string -> []");
  assertEqual(
    parseBatchexecuteSidebarChats("not valid json {{{").length,
    0,
    "Malformed JSON -> []",
  );

  const nonConv = `)]}'\n100\n${JSON.stringify([
    ["wrb.fr", "MaZiqc", JSON.stringify(["hello", "not_c_id", "c_short"])],
  ])}`;
  assertEqual(
    parseBatchexecuteSidebarChats(nonConv).length,
    0,
    "Non-conversation payload -> []",
  );

  const malformedInner = `)]}'\n${JSON.stringify([
    ["wrb.fr", "MaZiqc", "{broken json"],
  ])}`;
  assertEqual(
    parseBatchexecuteSidebarChats(malformedInner).length,
    0,
    "Malformed inner JSON -> []",
  );

  const oversized = `)]}'\n${"x".repeat(MAX_BATCHEXECUTE_PARSE_BYTES + 1)}`;
  assertEqual(
    parseBatchexecuteSidebarChats(oversized).length,
    0,
    "Oversized (>2MB) payload -> []",
  );
}

function run(): void {
  testMultiChunkAndVaryingRpcids();
  testDedupMetadataMergeAndPlainFrame();
  testGuardsAndNonConversationPayloads();
}

run();
console.log("[sidebarNetworkParser.test] PASS");
