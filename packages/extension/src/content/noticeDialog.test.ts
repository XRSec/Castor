import {
  isBreakReminderNoticeText,
  isNoticeDismissButtonLabel,
  shouldAutoDismissNoticeDialog,
} from "./noticeDialog.js";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(
      `${message}: expected ${String(expected)}, got ${String(actual)}`,
    );
  }
}

function run(): void {
  // 1. Exact screenshot match (English UI with curly apostrophes)
  assertEqual(
    shouldAutoDismissNoticeDialog({
      dialogText:
        "Try a short break You’ve been chatting with Gemini for a while. It can be helpful to take breaks when you’re talking to an AI assistant that isn’t human. Got it",
      buttonLabels: ["Got it"],
    }),
    0,
    "Should match English Try a short break dialog",
  );

  // 2. Chinese UI variants
  assertEqual(
    shouldAutoDismissNoticeDialog({
      dialogText:
        "休息一下 你已经和 Gemini 聊了一段时间。与非人类的 AI 助手交谈时，适当休息一下会很有帮助。 知道了",
      buttonLabels: ["知道了"],
    }),
    0,
    "Should match Chinese break reminder with 知道了",
  );

  assertEqual(
    shouldAutoDismissNoticeDialog({
      dialogText: "不妨休息片刻，你已与 Gemini 对话了一段时间。 我知道了",
      buttonLabels: ["关闭", "我知道了"],
    }),
    1,
    "Should match Chinese break reminder with close button + 我知道了",
  );

  // 3. Optional close button alongside Got it
  assertEqual(
    shouldAutoDismissNoticeDialog({
      dialogText:
        "Try a short break You've been chatting with Gemini for a while. Got it",
      buttonLabels: ["Close", "Got it"],
    }),
    1,
    "Should pick Got it index when Close icon precedes it",
  );

  // 4. Safety: do NOT dismiss unrelated/error/approval/destructive dialogs
  assertEqual(
    shouldAutoDismissNoticeDialog({
      dialogText: "Something went wrong. Please try again later. Got it",
      buttonLabels: ["Got it"],
    }),
    -1,
    "Should NOT dismiss unrelated error dialog",
  );

  assertEqual(
    shouldAutoDismissNoticeDialog({
      dialogText: "Try a short break? Delete conversation",
      buttonLabels: ["Cancel", "Got it"],
    }),
    -1,
    "Should NOT dismiss dialog with conflicting Cancel button",
  );

  assertEqual(
    shouldAutoDismissNoticeDialog({
      dialogText: "Try a short break",
      buttonLabels: ["Upgrade", "Got it"],
    }),
    -1,
    "Should NOT dismiss dialog with unexpected extra action button",
  );

  assertEqual(
    shouldAutoDismissNoticeDialog({
      dialogText: "Try a short break",
      buttonLabels: ["Allow", "Deny"],
    }),
    -1,
    "Should NOT dismiss approval-like dialog",
  );

  assertEqual(
    isNoticeDismissButtonLabel("  got   it "),
    true,
    "Should normalize whitespace and case for Got it",
  );
  assertEqual(
    isNoticeDismissButtonLabel("知道了"),
    true,
    "Should match 知道了",
  );
  assertEqual(
    isBreakReminderNoticeText("不妨小憩一下"),
    true,
    "Should match Chinese break phrasing",
  );
}

run();
console.log("[noticeDialog.test] PASS");

