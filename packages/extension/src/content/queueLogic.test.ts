import type { ChatQueueSnapshot } from "../shared/messages.js";
import {
  doesQueueUpdateMatchPage,
  formatQueuePreview,
  getQueueStatusHint,
  shouldInterceptEnterToEnqueue,
  type EnterEnqueueInput,
} from "./queueLogic.js";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(
      `${message}: expected ${String(expected)}, got ${String(actual)}`,
    );
  }
}

function assertTrue(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function makeEnterInput(
  overrides?: Partial<EnterEnqueueInput>,
): EnterEnqueueInput {
  return {
    key: "Enter",
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    isComposing: false,
    keyCode: 13,
    isBusy: true,
    isInInputEditor: true,
    editorText: "下一条排队问题",
    ...overrides,
  };
}

function makeQueue(overrides?: Partial<ChatQueueSnapshot>): ChatQueueSnapshot {
  return {
    chatKey: "chat-123",
    items: [
      {
        id: "item-1",
        text: "第一条排队消息",
        createdAt: 1000,
        status: "pending",
      },
    ],
    paused: false,
    updatedAt: 1000,
    ...overrides,
  };
}

function testShouldInterceptEnterToEnqueue(): void {
  assertEqual(
    shouldInterceptEnterToEnqueue(makeEnterInput()),
    true,
    "Plain Enter when busy + in editor + non-empty text should intercept",
  );
  assertEqual(
    shouldInterceptEnterToEnqueue(makeEnterInput({ shiftKey: true })),
    false,
    "Shift+Enter must NOT intercept (multiline newline)",
  );
  assertEqual(
    shouldInterceptEnterToEnqueue(makeEnterInput({ ctrlKey: true })),
    false,
    "Ctrl+Enter must NOT intercept",
  );
  assertEqual(
    shouldInterceptEnterToEnqueue(makeEnterInput({ metaKey: true })),
    false,
    "Meta+Enter must NOT intercept",
  );
  assertEqual(
    shouldInterceptEnterToEnqueue(makeEnterInput({ altKey: true })),
    false,
    "Alt+Enter must NOT intercept",
  );
  assertEqual(
    shouldInterceptEnterToEnqueue(makeEnterInput({ isComposing: true })),
    false,
    "IME composing (isComposing=true) must NOT intercept",
  );
  assertEqual(
    shouldInterceptEnterToEnqueue(makeEnterInput({ keyCode: 229 })),
    false,
    "IME keyCode 229 must NOT intercept",
  );
  assertEqual(
    shouldInterceptEnterToEnqueue(makeEnterInput({ key: "a", keyCode: 65 })),
    false,
    "Non-Enter key must NOT intercept",
  );
  assertEqual(
    shouldInterceptEnterToEnqueue(makeEnterInput({ key: "Escape", keyCode: 27 })),
    false,
    "Escape key must NOT intercept",
  );
  assertEqual(
    shouldInterceptEnterToEnqueue(makeEnterInput({ isBusy: false })),
    false,
    "Idle page must NOT intercept Enter",
  );
  assertEqual(
    shouldInterceptEnterToEnqueue(makeEnterInput({ isInInputEditor: false })),
    false,
    "Focus outside input editor must NOT intercept Enter",
  );
  assertEqual(
    shouldInterceptEnterToEnqueue(makeEnterInput({ editorText: "" })),
    false,
    "Empty editor must NOT intercept Enter",
  );
  assertEqual(
    shouldInterceptEnterToEnqueue(makeEnterInput({ editorText: "   \n\t  " })),
    false,
    "Whitespace-only editor must NOT intercept Enter",
  );
}

function testFormatQueuePreview(): void {
  assertEqual(
    formatQueuePreview("  hello\n\n   world \t ! "),
    "hello world !",
    "Collapses whitespace and newlines into single spaces",
  );
  assertEqual(
    formatQueuePreview("   \n  "),
    "",
    "Whitespace-only text formats to empty string",
  );
  assertEqual(
    formatQueuePreview("abcdefghij", 6),
    "abcde…",
    "Truncates long preview with ellipsis",
  );
  assertEqual(
    formatQueuePreview("abcdef", 6),
    "abcdef",
    "Does not truncate text within maxLength",
  );
}

function testGetQueueStatusHint(): void {
  const busyHint = getQueueStatusHint(makeQueue(), true);
  assertEqual(
    busyHint,
    "回答完成后自动发送（遇“继续”将优先执行）",
    "Busy pending queue hint mentions auto-continue priority",
  );

  const pausedWithReason = getQueueStatusHint(
    makeQueue({ paused: true, pauseReason: "需要人工审批" }),
    true,
  );
  assertTrue(
    pausedWithReason.includes("需要人工审批"),
    "Paused hint should include pauseReason",
  );

  const pausedNoReason = getQueueStatusHint(makeQueue({ paused: true }), false);
  assertTrue(
    pausedNoReason.includes("已暂停"),
    "Paused hint without reason mentions paused",
  );

  const dispatchingHint = getQueueStatusHint(
    makeQueue({
      items: [
        {
          id: "item-1",
          text: "msg",
          createdAt: 1,
          status: "dispatching",
        },
      ],
    }),
    false,
  );
  assertTrue(
    dispatchingHint.includes("正在发送"),
    "Dispatching hint mentions sending",
  );

  const idlePendingHint = getQueueStatusHint(makeQueue(), false);
  assertTrue(
    idlePendingHint.includes("空闲"),
    "Idle pending hint reflects idle ready state",
  );
}

function testDoesQueueUpdateMatchPage(): void {
  assertEqual(
    doesQueueUpdateMatchPage("chat-abc", "chat-abc"),
    true,
    "Exact real chatId should match",
  );
  assertEqual(
    doesQueueUpdateMatchPage("chat-abc", "chat-xyz"),
    false,
    "Mismatched real chatId should not match",
  );
  assertEqual(
    doesQueueUpdateMatchPage("tab:42", "chat-abc"),
    false,
    "tab: key should not match page with real chatId",
  );
  assertEqual(
    doesQueueUpdateMatchPage("tab:42", undefined),
    true,
    "tab: key should match page without chatId",
  );
  assertEqual(
    doesQueueUpdateMatchPage("tab:42", "pending"),
    true,
    "tab: key should match pending chatId",
  );
  assertEqual(
    doesQueueUpdateMatchPage("chat-abc", undefined),
    false,
    "Real chatId key should not match page without chatId",
  );
  assertEqual(
    doesQueueUpdateMatchPage("", undefined),
    false,
    "Empty chatKey should never match",
  );
}

function run(): void {
  testShouldInterceptEnterToEnqueue();
  testFormatQueuePreview();
  testGetQueueStatusHint();
  testDoesQueueUpdateMatchPage();
  console.log("[queueLogic.test] PASS");
}

run();
