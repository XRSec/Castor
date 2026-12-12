import {
  classifyGeminiNetworkUrl,
  isBatchexecuteUrl,
  isGeminiStreamGenerateUrl,
} from "./streamEndpoint.js";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(
      `${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function assertClassify(
  url: string,
  expected: { isStreamGenerate: boolean; isBatchexecute: boolean },
  label: string,
): void {
  const actual = classifyGeminiNetworkUrl(url);
  assertEqual(
    actual.isStreamGenerate,
    expected.isStreamGenerate,
    `${label} (isStreamGenerate)`,
  );
  assertEqual(
    actual.isBatchexecute,
    expected.isBatchexecute,
    `${label} (isBatchexecute)`,
  );
}

function run(): void {
  // 1. Legacy BardFrontendService/StreamGenerate variants
  assertClassify(
    "https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate?bl=boq_assistant-bard-web-server&rt=c",
    { isStreamGenerate: true, isBatchexecute: false },
    "Legacy absolute StreamGenerate",
  );
  assertClassify(
    "/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate?rt=c",
    { isStreamGenerate: true, isBatchexecute: false },
    "Legacy relative StreamGenerate",
  );
  assertClassify(
    "https://gemini.google.com/u/1/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamChat",
    { isStreamGenerate: true, isBatchexecute: false },
    "BardFrontendService/StreamChat",
  );

  // 2. New 2026-11+ processSession endpoint variants
  assertClassify(
    "https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/processSession?rt=c",
    { isStreamGenerate: true, isBatchexecute: false },
    "processSession under BardFrontendService",
  );
  assertClassify(
    "/u/0/_/BardChatUi/data/processSession?f.req=abc",
    { isStreamGenerate: true, isBatchexecute: false },
    "Relative processSession with query",
  );
  assertClassify(
    "https://gemini.google.com/processSession",
    { isStreamGenerate: true, isBatchexecute: false },
    "Root processSession path",
  );
  assertClassify(
    "https://gemini.google.com/v1/sessions:processSession?alt=sse",
    { isStreamGenerate: true, isBatchexecute: false },
    "AIP-136 colon-prefixed :processSession",
  );

  // 3. Standard Gemini streaming generation endpoints
  assertClassify(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
    { isStreamGenerate: true, isBatchexecute: false },
    "streamGenerateContent with alt=sse",
  );
  assertClassify(
    "https://generativelanguage.googleapis.com/v1/models/gemini-2.5-flash:streamGenerateContent",
    { isStreamGenerate: true, isBatchexecute: false },
    "streamGenerateContent without query",
  );
  assertClassify(
    "https://gemini.google.com/api/generateContentStream",
    { isStreamGenerate: true, isBatchexecute: false },
    "generateContentStream",
  );
  assertClassify(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?alt=sse",
    { isStreamGenerate: true, isBatchexecute: false },
    "generateContent with alt=sse",
  );
  assertClassify(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
    { isStreamGenerate: false, isBatchexecute: false },
    "generateContent without alt=sse should NOT match",
  );

  // 4. batchexecute (must be isBatchexecute=true, isStreamGenerate=false)
  assertClassify(
    "https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=MaZiqc&rt=c",
    { isStreamGenerate: false, isBatchexecute: true },
    "batchexecute RPC",
  );
  assertEqual(
    isBatchexecuteUrl("/_/BardChatUi/data/batchexecute?rpcids=processSession"),
    true,
    "batchexecute with rpcids query",
  );
  assertEqual(
    isGeminiStreamGenerateUrl(
      "/_/BardChatUi/data/batchexecute?rpcids=StreamGenerate",
    ),
    false,
    "batchexecute must never classify as streamGenerate even if query mentions StreamGenerate",
  );

  // 5. Static assets (negative)
  assertClassify(
    "https://gemini.google.com/static/StreamGenerate.js",
    { isStreamGenerate: false, isBatchexecute: false },
    "Static JS asset",
  );
  assertClassify(
    "https://www.gstatic.com/_/mss/boq-bard/_/ss/k=boq-bard.css",
    { isStreamGenerate: false, isBatchexecute: false },
    "Static CSS asset",
  );
  assertClassify(
    "https://gemini.google.com/assets/processSession.svg?v=1",
    { isStreamGenerate: false, isBatchexecute: false },
    "Static SVG asset",
  );
  assertClassify(
    "https://fonts.gstatic.com/s/roboto/v30/font.woff2",
    { isStreamGenerate: false, isBatchexecute: false },
    "Static woff2 asset",
  );
  assertClassify(
    "https://gemini.google.com/images/avatar.png",
    { isStreamGenerate: false, isBatchexecute: false },
    "Static PNG asset",
  );

  // 6. Telemetry / logging (negative)
  assertClassify(
    "https://play.google.com/log?format=json&hasfast=true",
    { isStreamGenerate: false, isBatchexecute: false },
    "play.google.com/log telemetry",
  );
  assertClassify(
    "https://gemini.google.com/_/BardChatUi/cspreport",
    { isStreamGenerate: false, isBatchexecute: false },
    "cspreport endpoint",
  );
  assertClassify(
    "https://gemini.google.com/log?target=StreamGenerate",
    { isStreamGenerate: false, isBatchexecute: false },
    "/log endpoint with StreamGenerate query",
  );

  // 7. Non-generation sidebar/history RPCs & empty/invalid URLs (negative)
  assertClassify(
    "https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/ListConversations",
    { isStreamGenerate: false, isBatchexecute: false },
    "Sidebar ListConversations RPC",
  );
  assertClassify(
    "https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/GetConversation",
    { isStreamGenerate: false, isBatchexecute: false },
    "History GetConversation RPC",
  );
  assertClassify(
    "",
    { isStreamGenerate: false, isBatchexecute: false },
    "Empty URL",
  );
  assertClassify(
    "   ",
    { isStreamGenerate: false, isBatchexecute: false },
    "Whitespace URL",
  );
  assertClassify(
    "http://[invalid-url",
    { isStreamGenerate: false, isBatchexecute: false },
    "Malformed URL",
  );

  console.log("[streamEndpoint.test] PASS");
}

run();
