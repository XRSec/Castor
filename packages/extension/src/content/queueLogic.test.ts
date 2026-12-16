import type { ChatQueueSnapshot } from "../shared/messages.js";
import {
  canSaveEditedQueueItem,
  computeQueueListScrollDecision,
  doesQueueUpdateMatchPage,
  formatQueueAttachmentBadge,
  formatQueueItemDisplayText,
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
  assertEqual(
    shouldInterceptEnterToEnqueue(
      makeEnterInput({ editorText: "", hasComposerAttachments: true }),
    ),
    true,
    "Empty editor WITH composer attachments should intercept Enter while busy",
  );
  assertEqual(
    shouldInterceptEnterToEnqueue(
      makeEnterInput({ editorText: "   ", hasComposerAttachments: false }),
    ),
    false,
    "Empty editor without composer attachments must NOT intercept Enter",
  );
}

function testAttachmentHelpers(): void {
  assertEqual(
    formatQueueAttachmentBadge(undefined),
    null,
    "No attachments returns null badge",
  );
  const imgBadge = formatQueueAttachmentBadge([
    { id: "a1", name: "a.png", mimeType: "image/png", sizeBytes: 10 },
    { id: "a2", name: "b.jpg", mimeType: "image/jpeg", sizeBytes: 20 },
  ]);
  assertEqual(imgBadge?.label, "🖼 2", "All-image attachments use image badge");
  assertEqual(imgBadge?.title, "a.png, b.jpg", "Badge title lists filenames");

  const mixedBadge = formatQueueAttachmentBadge([
    { id: "a1", name: "a.png", mimeType: "image/png", sizeBytes: 10 },
    { id: "a2", name: "doc.pdf", mimeType: "application/pdf", sizeBytes: 20 },
  ]);
  assertEqual(mixedBadge?.label, "📎 2", "Mixed/non-image attachments use clip badge");

  const pureAttDisplay = formatQueueItemDisplayText(
    {
      text: "   ",
      attachments: [
        { id: "a1", name: "image.png", mimeType: "image/png", sizeBytes: 10 },
        { id: "a2", name: "spec.pdf", mimeType: "application/pdf", sizeBytes: 20 },
      ],
    },
    30,
  );
  assertTrue(
    pureAttDisplay.startsWith("[2 个附件] image.png"),
    "Pure-attachment display formats attachment count and names",
  );

  assertEqual(
    canSaveEditedQueueItem("   ", undefined),
    false,
    "Cannot save empty text without attachments",
  );
  assertEqual(
    canSaveEditedQueueItem("   ", [
      { id: "a1", name: "image.png", mimeType: "image/png", sizeBytes: 10 },
    ]),
    true,
    "Can save empty text when item has attachments",
  );
  assertEqual(
    canSaveEditedQueueItem("hello", undefined),
    true,
    "Can save non-empty text without attachments",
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

function testComputeQueueListScrollDecision(): void {
  const initialWithItems = computeQueueListScrollDecision({
    prevItemIds: new Set(),
    nextItemIds: ["a", "b"],
    prevScrollTop: 0,
    prevScrollHeight: 0,
    prevClientHeight: 0,
    hadPrevList: false,
  });
  assertEqual(
    initialWithItems.action,
    "scroll_to_bottom",
    "Initial render with items should scroll to bottom",
  );

  const initialEmpty = computeQueueListScrollDecision({
    prevItemIds: new Set(),
    nextItemIds: [],
    prevScrollTop: 0,
    prevScrollHeight: 0,
    prevClientHeight: 0,
    hadPrevList: false,
  });
  assertEqual(
    initialEmpty.action,
    "none",
    "Initial empty list without prev list returns none",
  );

  const tailAddedWhileScrolledUp = computeQueueListScrollDecision({
    prevItemIds: new Set(["a", "b"]),
    nextItemIds: ["a", "b", "c"],
    prevScrollTop: 20,
    prevScrollHeight: 400,
    prevClientHeight: 196,
    hadPrevList: true,
  });
  assertEqual(
    tailAddedWhileScrolledUp.action,
    "scroll_to_bottom",
    "New tail item auto-scrolls to bottom even when scrolled up",
  );

  const insertedItemWhileScrolledUp = computeQueueListScrollDecision({
    prevItemIds: new Set(["a", "c"]),
    nextItemIds: ["a", "b", "c"],
    prevScrollTop: 20,
    prevScrollHeight: 400,
    prevClientHeight: 196,
    hadPrevList: true,
  });
  assertEqual(
    insertedItemWhileScrolledUp.action,
    "scroll_to_bottom",
    "New item anywhere in list auto-scrolls to bottom",
  );

  const preserveScrolledUp = computeQueueListScrollDecision({
    prevItemIds: new Set(["a", "b", "c"]),
    nextItemIds: ["a", "b", "c"],
    prevScrollTop: 40,
    prevScrollHeight: 400,
    prevClientHeight: 196,
    hadPrevList: true,
  });
  assertEqual(preserveScrolledUp.action, "preserve", "Same items preserve scrollTop");
  if (preserveScrolledUp.action === "preserve") {
    assertEqual(preserveScrolledUp.scrollTop, 40, "Preserved scrollTop matches previous");
  }

  const reorderedWhileScrolledUp = computeQueueListScrollDecision({
    prevItemIds: new Set(["a", "b", "c"]),
    nextItemIds: ["b", "a", "c"],
    prevScrollTop: 55,
    prevScrollHeight: 400,
    prevClientHeight: 196,
    hadPrevList: true,
  });
  assertEqual(reorderedWhileScrolledUp.action, "preserve", "Reordering preserves scrollTop");
  if (reorderedWhileScrolledUp.action === "preserve") {
    assertEqual(reorderedWhileScrolledUp.scrollTop, 55, "Reordered preserved scrollTop");
  }

  const removedWhileScrolledUp = computeQueueListScrollDecision({
    prevItemIds: new Set(["a", "b", "c"]),
    nextItemIds: ["a", "b"],
    prevScrollTop: 45,
    prevScrollHeight: 400,
    prevClientHeight: 196,
    hadPrevList: true,
  });
  assertEqual(removedWhileScrolledUp.action, "preserve", "Removal preserves scrollTop");
  if (removedWhileScrolledUp.action === "preserve") {
    assertEqual(removedWhileScrolledUp.scrollTop, 45, "Removal preserved scrollTop");
  }

  const exactThreshold = computeQueueListScrollDecision({
    prevItemIds: new Set(["a", "b", "c"]),
    nextItemIds: ["a", "b", "c"],
    prevScrollTop: 180,
    prevScrollHeight: 400,
    prevClientHeight: 196,
    hadPrevList: true,
  });
  assertEqual(
    exactThreshold.action,
    "scroll_to_bottom",
    "Exact 24px distance from bottom stays pinned to bottom",
  );

  const justAboveThreshold = computeQueueListScrollDecision({
    prevItemIds: new Set(["a", "b", "c"]),
    nextItemIds: ["a", "b", "c"],
    prevScrollTop: 179,
    prevScrollHeight: 400,
    prevClientHeight: 196,
    hadPrevList: true,
  });
  assertEqual(
    justAboveThreshold.action,
    "preserve",
    "25px distance from bottom preserves scrollTop",
  );
  if (justAboveThreshold.action === "preserve") {
    assertEqual(justAboveThreshold.scrollTop, 179, "Preserves 179px scrollTop");
  }

  const customThreshold = computeQueueListScrollDecision({
    prevItemIds: new Set(["a", "b", "c"]),
    nextItemIds: ["a", "b", "c"],
    prevScrollTop: 165,
    prevScrollHeight: 400,
    prevClientHeight: 196,
    hadPrevList: true,
    nearBottomThresholdPx: 40,
  });
  assertEqual(
    customThreshold.action,
    "scroll_to_bottom",
    "Custom threshold 40px pins 39px distance to bottom",
  );

  const negativeScrollClamped = computeQueueListScrollDecision({
    prevItemIds: new Set(["a", "b"]),
    nextItemIds: ["a", "b"],
    prevScrollTop: -12,
    prevScrollHeight: 400,
    prevClientHeight: 196,
    hadPrevList: true,
  });
  assertEqual(
    negativeScrollClamped.action,
    "preserve",
    "Negative scrollTop preserves clamped value",
  );
  if (negativeScrollClamped.action === "preserve") {
    assertEqual(negativeScrollClamped.scrollTop, 0, "Negative scrollTop clamps to 0");
  }

  const expandedWithoutNewItems = computeQueueListScrollDecision({
    prevItemIds: new Set(["a", "b"]),
    nextItemIds: ["a", "b"],
    prevScrollTop: 0,
    prevScrollHeight: 0,
    prevClientHeight: 0,
    hadPrevList: false,
  });
  assertEqual(
    expandedWithoutNewItems.action,
    "none",
    "No previous list and no added items returns none",
  );
}

function run(): void {
  testShouldInterceptEnterToEnqueue();
  testAttachmentHelpers();
  testFormatQueuePreview();
  testGetQueueStatusHint();
  testDoesQueueUpdateMatchPage();
  testComputeQueueListScrollDecision();
  console.log("[queueLogic.test] PASS");
}

run();
