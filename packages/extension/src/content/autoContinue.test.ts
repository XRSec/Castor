import {
  matchAutoContinueReply,
  shouldAutoContinueReply,
} from "./autoContinue.js";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(
      `${message}: expected ${String(expected)}, got ${String(actual)}`,
    );
  }
}

function run(): void {
  // 1. Positive exact_continue cases
  assertEqual(
    matchAutoContinueReply("继续").reason,
    "exact_continue",
    "Should match exact 继续",
  );
  assertEqual(
    matchAutoContinueReply("  “继续”  ").reason,
    "exact_continue",
    "Should match quoted “继续”",
  );
  assertEqual(
    matchAutoContinueReply("「继续。」").reason,
    "exact_continue",
    "Should match bracketed 「继续。」",
  );
  assertEqual(
    matchAutoContinueReply("**【继续】**！").reason,
    "exact_continue",
    "Should match markdown-wrapped 【继续】！",
  );

  // 2. Positive reply_continue_prompt cases
  const positivePrompts: Array<[string, string]> = [
    ["请回复“继续”", "Should match 请回复“继续”"],
    ["回复「继续」", "Should match 回复「继续」"],
    ["回复继续", "Should match 回复继续"],
    ["回复：继续", "Should match 回复：继续"],
    ["**请回复“继续”**", "Should match bold **请回复“继续”**"],
    ["如需继续，请发送 `继续`。", "Should match inline code `继续`"],
    [
      "（当前阶段完成，请回复“继续”）",
      "Should match parenthesized prompt （当前阶段完成，请回复“继续”）",
    ],
    [
      'Please reply "继续" to continue',
      'Should match English Please reply "继续" to continue',
    ],
    [
      "已完成第 1 步，工具调用次数达到上限。\r\n\r\n请回复“继续”让我继续执行\r\n---",
      "Should match multi-line response with trailing divider",
    ],
    [
      "本轮已完成初步排查，你可以输入【继续】以继续。",
      "Should match 输入【继续】以继续",
    ],
    [
      "可回复“继续”即可",
      "Should match 可回复“继续”即可",
    ],
    [
      "回我一句“继续”（顺便确认一下：点伙伴首页里的 模型 行，你是希望直接跳转到智能路由页，还是先进入伙伴模型子页再点顶部按钮跳智能路由？），我立刻按你的偏好一步落地并跑通全量验证。",
      "Should match exact Gemini screenshot prompt with trailing parenthetical question",
    ],
    ["回一句“继续”", "Should match 回一句“继续”"],
    ["发个“继续”", "Should match 发个“继续”"],
    ["说一声“继续”", "Should match 说一声“继续”"],
    ["回复继续，我接着处理", "Should match 回复继续，我接着处理"],
    [
      "回复“继续”\n（进度 2/5）",
      "Should match prompt followed by short parenthetical status line",
    ],
  ];

  for (const [text, label] of positivePrompts) {
    const res = matchAutoContinueReply(text);
    assertEqual(res.matched, true, label);
    assertEqual(res.reason, "reply_continue_prompt", `${label} reason`);
    assertEqual(shouldAutoContinueReply(text), true, `${label} helper`);
  }

  // 3. Negative cases
  const negativeCases: Array<[string, string]> = [
    ["", "Should NOT match empty string"],
    ["   \r\n\t  ", "Should NOT match whitespace-only string"],
    ["接下来继续分析", "Should NOT match 接下来继续分析"],
    ["点击界面上的继续按钮", "Should NOT match 点击界面上的继续按钮"],
    [
      "如果用户回复继续讨论，我们就展开",
      "Should NOT match 如果用户回复继续讨论，我们就展开",
    ],
    [
      "如果用户回复继续讨论，我们就展开细节",
      "Should NOT match 如果用户回复继续讨论，我们就展开细节",
    ],
    ["请回复继续支持我们", "Should NOT match 请回复继续支持我们"],
    ["不要回复“继续”", "Should NOT match negated 不要回复“继续”"],
    ["无需回复继续", "Should NOT match negated 无需回复继续"],
    [
      "不用再发“继续”了，已经全部做完",
      "Should NOT match negated 不用再发“继续”了，已经全部做完",
    ],
    ["不需要回复“继续”", "Should NOT match negated 不需要回复“继续”"],
    ["请回复“继续”或“取消”", "Should NOT match choice ending with 或“取消”"],
    ["继续？", "Should NOT match question 继续？"],
  ];

  for (const [text, label] of negativeCases) {
    const res = matchAutoContinueReply(text);
    assertEqual(res.matched, false, label);
    assertEqual(shouldAutoContinueReply(text), false, `${label} helper`);
  }
}

run();
console.log("[autoContinue.test] PASS");
