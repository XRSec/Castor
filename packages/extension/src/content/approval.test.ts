import { PolicyConfigSchema, evaluatePolicy } from "@castor/shared";
import rawPolicy from "../../../../policy.json" with { type: "json" };
import { extractApprovalInfoFromText } from "./approval.js";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(
      `${message}: expected ${String(expected)}, got ${String(actual)}`,
    );
  }
}

function run(): void {
  const policy = PolicyConfigSchema.parse(rawPolicy);

  // 1. Exact Chinese Gemini MCP approval card from user report + policy evaluation
  const zhGeminiCard = [
    "Aura",
    "要允许 Gemini 共享信息来完成任务吗？",
    "• 工具: codemode",
    "• Code: const [snapRes, syncRes, createRoutineRes] = await Promise.allSettled([ tools.bash({ cmd: 'echo ok' }) ])",
    "不允许",
    "允许",
  ].join("\n");
  const zhInfo = extractApprovalInfoFromText(zhGeminiCard);
  assertEqual(zhInfo.serverName, "Aura", "Chinese card serverName");
  assertEqual(zhInfo.toolName, "codemode", "Chinese card toolName");
  const zhEval = evaluatePolicy(policy, zhInfo);
  assertEqual(
    zhEval.decision,
    "allow",
    "Chinese codemode card should evaluate to allow against policy.json",
  );
  assertEqual(
    zhEval.matchedRule,
    "allow-all-mcp",
    "Chinese codemode card should match allow-all-mcp rule",
  );

  // 1b. Non-read MCP tools (e.g. Aura:replace) also auto-allow by default
  const replaceEval = evaluatePolicy(policy, {
    serverName: "Aura",
    toolName: "replace",
    rawText: "Aura\n• 工具: replace",
  });
  assertEqual(
    replaceEval.decision,
    "allow",
    "Aura:replace should evaluate to allow against default policy.json",
  );
  assertEqual(
    replaceEval.matchedRule,
    "allow-all-mcp",
    "Aura:replace should match allow-all-mcp rule",
  );

  // 2. Chinese full-width colon keys
  const zhFullWidthCard = "服务器：github\n工具：search_repositories";
  const zhFullWidthInfo = extractApprovalInfoFromText(zhFullWidthCard);
  assertEqual(
    zhFullWidthInfo.serverName,
    "github",
    "Chinese full-width serverName",
  );
  assertEqual(
    zhFullWidthInfo.toolName,
    "search_repositories",
    "Chinese full-width toolName",
  );

  // 3. Quoted Chinese values and alphanumeric tool identifiers
  const zhQuotedCard = 'Aura\n• 工具：「codem0de」\n• 参数: {"x":1}';
  const zhQuotedInfo = extractApprovalInfoFromText(zhQuotedCard);
  assertEqual(zhQuotedInfo.serverName, "Aura", "Quoted Chinese serverName");
  assertEqual(zhQuotedInfo.toolName, "codem0de", "Quoted Chinese toolName");

  // 4. English Server/Tool card
  const enServerToolCard = "Server: Aura\nTool: codem0de";
  const enServerToolInfo = extractApprovalInfoFromText(enServerToolCard);
  assertEqual(enServerToolInfo.serverName, "Aura", "English Server label");
  assertEqual(enServerToolInfo.toolName, "codem0de", "English Tool label");

  // 5. English phrase card
  const enPhraseInfo = extractApprovalInfoFromText(
    "Allow read_file from filesystem",
  );
  assertEqual(
    enPhraseInfo.serverName,
    "filesystem",
    "English phrase serverName",
  );
  assertEqual(enPhraseInfo.toolName, "read_file", "English phrase toolName");

  // 6. Chinese phrase card
  const zhPhraseInfo = extractApprovalInfoFromText('使用 Aura 中的 "read_file"');
  assertEqual(zhPhraseInfo.serverName, "Aura", "Chinese phrase serverName");
  assertEqual(zhPhraseInfo.toolName, "read_file", "Chinese phrase toolName");

  // 7. Payload colon safety: Code payload colons must not shadow header extraction
  const payloadSafetyCard =
    "Aura\n工具: codemode\nCode: const x = foo:bar; const y = { server: 'evil', action: 'drop' };";
  const payloadSafetyInfo = extractApprovalInfoFromText(payloadSafetyCard);
  assertEqual(
    payloadSafetyInfo.serverName,
    "Aura",
    "Payload colon safety serverName",
  );
  assertEqual(
    payloadSafetyInfo.toolName,
    "codemode",
    "Payload colon safety toolName",
  );

  // 8. Payload-only colon must not be misread by Pattern 5
  const codeOnlyInfo = extractApprovalInfoFromText(
    "Aura\nCode: const x = foo:bar;",
  );
  assertEqual(
    codeOnlyInfo.serverName,
    "unknown",
    "Code-only card should not extract foo from Code payload",
  );
  assertEqual(
    codeOnlyInfo.toolName,
    "unknown",
    "Code-only card should not extract bar from Code payload",
  );
}

run();
console.log("[approval.test] PASS");
