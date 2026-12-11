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
    [
      "第一阶段已完成。\n请回复“继续”让我继续执行。\n当前进度：剩余 3 个子模块待更新与校验，预计下一轮完成。\n提示：如暂不执行，可先关闭页面。\n\n---\n\n（注意：当前仅完成了静态检查，尚未运行回归测试）",
      "Should match prompt within last 5 meaningful lines despite trailing long notes and dividers",
    ],
    [
      "回“继续”\n备注1：已同步 schema\n备注2：待补齐单测\n备注3：等待下一步指令\n---",
      "Should match bare verb 回“继续” at 4th meaningful line from bottom",
    ],
    ["回“继续”", "Should match bare verb 回“继续”"],
    ["发“继续”", "Should match bare verb 发“继续”"],
    ["直接发“继续”", "Should match bare verb 直接发“继续”"],
    ["打“继续”", "Should match bare verb 打“继续”"],
    ["敲“继续”", "Should match bare verb 敲“继续”"],
    ["回：继续", "Should match bare verb with colon 回：继续"],
    ["回复“继续执行”", "Should match quoted extension 回复“继续执行”"],
    ["回复“继续下一步”", "Should match quoted extension 回复“继续下一步”"],
    ["回复「继续处理」", "Should match quoted extension 回复「继续处理」"],
    ['reply "continue"', 'Should match English reply "continue"'],
    ['send "continue"', 'Should match English send "continue"'],
    ['type "continue"', 'Should match English type "continue"'],
    ['reply with "continue"', 'Should match English reply with "continue"'],
    ["Reply 'Continue'", "Should match mixed-case single-quoted Reply 'Continue'"],
    ["Send `CONTINUE`", "Should match backticked uppercase Send `CONTINUE`"],
    ["Type “continue”", "Should match curly-quoted Type “continue”"],
    [
      "Step 1 complete. Please reply continue to proceed.",
      "Should match safe unquoted English reply continue to proceed",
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
    ["打算继续分析", "Should NOT match 打算继续分析"],
    ["触发继续执行", "Should NOT match 触发继续执行"],
    ["不要回复“继续”", "Should NOT match negated 不要回复“继续”"],
    ["无需回复继续", "Should NOT match negated 无需回复继续"],
    [
      "不用再发“继续”了，已经全部做完",
      "Should NOT match negated 不用再发“继续”了，已经全部做完",
    ],
    ["不需要回复“继续”", "Should NOT match negated 不需要回复“继续”"],
    ['don\'t reply "continue"', 'Should NOT match negated don\'t reply "continue"'],
    ['Do not send "continue"', 'Should NOT match negated Do not send "continue"'],
    ["请回复“继续”或“取消”", "Should NOT match choice ending with 或“取消”"],
    ['reply "continue" or "cancel"', 'Should NOT match English choice reply "continue" or "cancel"'],
    ["reply continue or cancel", "Should NOT match unquoted English choice reply continue or cancel"],
    ["Please reply continue reading", "Should NOT match prose reply continue reading"],
    ["继续？", "Should NOT match question 继续？"],
    [
      "历史说明：请回复“继续”\n第1行总结\n第2行总结\n第3行总结\n第4行总结\n第5行总结",
      "Should NOT match prompt older than last 5 meaningful lines",
    ],
  ];

  for (const [text, label] of negativeCases) {
    const res = matchAutoContinueReply(text);
    assertEqual(res.matched, false, label);
    assertEqual(shouldAutoContinueReply(text), false, `${label} helper`);
  }
}

run();
console.log("[autoContinue.test] PASS");
