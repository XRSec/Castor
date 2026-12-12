import {
  isGeminiAnchor,
  queryAllProbe,
} from "../dom/selectors.js";
import {
  decodeBardVeChatId,
  extractChatIdFromElement,
  extractSidebarItemInfo,
  isSidebarItemPinned,
  scrapeSearchResults,
  scrapeSidebarChats,
  scrapeSidebarTopItems,
} from "./chatFinder.js";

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

class MockNode {
  nodeType: number;
  textContent: string | null;
  parentElement: MockElement | null = null;
  constructor(nodeType: number, textContent: string | null) {
    this.nodeType = nodeType;
    this.textContent = textContent;
  }
}

class MockTextNode extends MockNode {
  constructor(text: string) {
    super(3, text);
  }
}

class MockElement extends MockNode {
  tagName: string;
  isConnected = true;
  hidden = false;
  innerText: string;
  children: MockElement[] = [];
  childNodes: MockNode[] = [];
  private attrs = new Map<string, string>();

  constructor(
    tagName = "div",
    text = "",
    options?: {
      attrs?: Record<string, string>;
    },
  ) {
    super(1, text);
    this.tagName = tagName.toUpperCase();
    this.innerText = text;
    if (text) {
      this.childNodes.push(new MockTextNode(text));
    }
    if (options?.attrs) {
      for (const [k, v] of Object.entries(options.attrs)) {
        this.attrs.set(k, v);
      }
    }
  }

  get className(): string {
    return this.attrs.get("class") ?? "";
  }

  appendChild(child: MockNode): MockNode {
    if (child instanceof MockElement) {
      child.parentElement = this;
      this.children.push(child);
    }
    this.childNodes.push(child);
    return child;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  closest(selector: string): MockElement | null {
    let cur: MockElement | null = this;
    while (cur) {
      if (matchesSimpleSelector(cur, selector)) {
        return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  matches(selector: string): boolean {
    return matchesComplexSelector(this, selector);
  }

  getBoundingClientRect(): {
    width: number;
    height: number;
    left: number;
    top: number;
    right: number;
    bottom: number;
  } {
    return { width: 140, height: 32, left: 0, top: 0, right: 140, bottom: 32 };
  }

  getClientRects(): Array<{ width: number; height: number }> {
    return [{ width: 140, height: 32 }];
  }

  querySelectorAll(selector: string): MockElement[] {
    const out: MockElement[] = [];
    const visit = (node: MockElement) => {
      for (const child of node.children) {
        if (matchesComplexSelector(child, selector)) {
          out.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector: string): MockElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function matchesSimpleSelector(el: MockElement, rawPart: string): boolean {
  const part = rawPart.trim();
  if (!part) {
    return false;
  }
  const tagMatch = /^([a-z0-9-]+)/i.exec(part);
  let rest = part;
  if (tagMatch?.[1]) {
    if (el.tagName.toLowerCase() !== tagMatch[1].toLowerCase()) {
      return false;
    }
    rest = part.slice(tagMatch[1].length);
  }

  const classMatches = rest.matchAll(/\.([a-z0-9_-]+)/gi);
  for (const cm of classMatches) {
    const cls = cm[1];
    if (!cls || !el.className.split(/\s+/).includes(cls)) {
      return false;
    }
  }

  const attrMatches = rest.matchAll(
    /\[([a-z0-9-]+)(?:(\*?=)"([^"]*)")?(?:\s+i)?\]/gi,
  );
  for (const am of attrMatches) {
    const attrName = am[1];
    const op = am[2];
    const expected = am[3];
    if (!attrName) {
      continue;
    }
    const actual = el.getAttribute(attrName);
    if (actual === null) {
      return false;
    }
    if (op === "=" && expected !== undefined && actual !== expected) {
      return false;
    }
    if (op === "*=" && expected !== undefined && !actual.includes(expected)) {
      return false;
    }
  }

  return true;
}

function matchesComplexSelector(el: MockElement, selector: string): boolean {
  const groups = selector.split(",").map((s) => s.trim()).filter(Boolean);
  for (const group of groups) {
    const parts = group.split(/\s+/).filter(Boolean);
    if (parts.length === 0) {
      continue;
    }
    const lastPart = parts[parts.length - 1]!;
    if (!matchesSimpleSelector(el, lastPart)) {
      continue;
    }
    let ancestorIdx = parts.length - 2;
    let cur: MockElement | null = el.parentElement;
    while (ancestorIdx >= 0 && cur) {
      if (matchesSimpleSelector(cur, parts[ancestorIdx]!)) {
        ancestorIdx -= 1;
      }
      cur = cur.parentElement;
    }
    if (ancestorIdx < 0) {
      return true;
    }
  }
  return false;
}

function installDomHarness(href = "https://gemini.google.com/app"): {
  body: MockElement;
  setHref: (nextHref: string) => void;
  resetBody: () => MockElement;
} {
  let currentHref = href;
  let body = new MockElement("body");

  class MockHTMLElement extends MockElement {}
  class MockHTMLAnchorElement extends MockHTMLElement {}
  class MockHTMLInputElement extends MockHTMLElement {
    value = "";
    focus(): void {}
    dispatchEvent(): boolean {
      return true;
    }
  }

  Object.assign(globalThis, {
    HTMLElement: MockHTMLElement,
    HTMLAnchorElement: MockHTMLAnchorElement,
    HTMLInputElement: MockHTMLInputElement,
  });

  const windowObj = {
    location: {
      get href(): string {
        return currentHref;
      },
      set href(val: string) {
        currentHref = val;
      },
      get origin(): string {
        return new URL(currentHref).origin;
      },
    },
    getComputedStyle(): {
      display: string;
      visibility: string;
      opacity: string;
    } {
      return { display: "block", visibility: "visible", opacity: "1" };
    },
  };

  const documentObj = {
    get body(): MockElement {
      return body;
    },
    get documentElement(): MockElement {
      return body;
    },
    querySelectorAll(selector: string): MockElement[] {
      return body.querySelectorAll(selector);
    },
    querySelector(selector: string): MockElement | null {
      return body.querySelector(selector);
    },
  };

  Object.assign(globalThis, {
    window: windowObj,
    document: documentObj,
  });

  return {
    get body() {
      return body;
    },
    setHref(nextHref: string) {
      currentHref = nextHref;
    },
    resetBody() {
      body = new MockElement("body");
      return body;
    },
  };
}

function encodeBardMeta(payload: string, urlSafe = false, stripPad = false): string {
  const bytes = new TextEncoder().encode(payload);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  let b64 = btoa(binary);
  if (urlSafe) {
    b64 = b64.replace(/\+/g, "-").replace(/\//g, "_");
  }
  if (stripPad) {
    b64 = b64.replace(/=+$/, "");
  }
  return b64;
}

function testDecodeBardVeChatId(): void {
  const b64 = encodeBardMeta('[["r_12345","c_cbb1cf25200f148e",null,1]]');
  assertEqual(
    decodeBardVeChatId(`12345;track:click;BardVeMetadataKey:${b64};other:1`),
    "cbb1cf25200f148e",
    "Should decode standard base64 BardVeMetadataKey",
  );

  const urlSafeNoPad = encodeBardMeta(
    '[["r_abc","c_00112233445566778899aabb",null]]',
    true,
    true,
  );
  assertEqual(
    decodeBardVeChatId(`BardVeMetadataKey:"${urlSafeNoPad}"`),
    "00112233445566778899aabb",
    "Should decode URL-safe unpadded quoted BardVeMetadataKey",
  );

  assertEqual(
    decodeBardVeChatId("12345;track:click"),
    undefined,
    "Should return undefined when BardVeMetadataKey is absent",
  );
}

function testSignOutLinkExclusionAndFallback(
  harness: ReturnType<typeof installDomHarness>,
): void {
  // 1. accounts.google.com sign-out link inside <nav> must NOT block fallback to <conversations-list><gem-nav-list-item>
  const body = harness.resetBody();
  harness.setHref("https://gemini.google.com/u/1/app");

  const nav = new MockElement("nav");
  const signOutLink = new MockElement("a", "Sign out", {
    attrs: {
      href: "https://accounts.google.com/SignOutOptions?continue=https://gemini.google.com/app/deadbeef12345678",
    },
  });
  nav.appendChild(signOutLink);
  body.appendChild(nav);

  assertEqual(
    isGeminiAnchor(signOutLink as unknown as Element),
    false,
    "accounts.google.com SignOutOptions anchor must be rejected by isGeminiAnchor",
  );
  assertEqual(
    extractChatIdFromElement(signOutLink as unknown as Element),
    undefined,
    "extractChatIdFromElement must reject accounts.google.com link",
  );

  const convList = new MockElement("conversations-list");
  const b64One = encodeBardMeta('[["r_1","c_cbb1cf25200f148e"]]');
  const item1 = new MockElement("gem-nav-list-item", "", {
    attrs: { jslog: `1001;BardVeMetadataKey:${b64One}` },
  });
  const btn1 = new MockElement("button");
  const icon1 = new MockElement("mat-icon", "chat_bubble");
  const title1 = new MockElement("div", "  Refactor   Extension  ", {
    attrs: { class: "conversation-title" },
  });
  btn1.appendChild(icon1);
  btn1.appendChild(title1);
  item1.appendChild(btn1);
  convList.appendChild(item1);

  const b64Two = encodeBardMeta('[["r_2","c_aabbccddeeff0011"]]');
  const item2 = new MockElement("gem-nav-list-item", "", {
    attrs: { jslog: `1002;BardVeMetadataKey:${b64Two}` },
  });
  const title2 = new MockElement("div", "Active Gen Chat", {
    attrs: { class: "conversation-title" },
  });
  const spinner2 = new MockElement("mat-spinner");
  item2.appendChild(title2);
  item2.appendChild(spinner2);
  convList.appendChild(item2);
  body.appendChild(convList);

  const topItems = scrapeSidebarTopItems(10);
  assertEqual(topItems.length, 2, "Should scrape 2 items from gem-nav-list-item");
  assertEqual(topItems[0]!.chatId, "cbb1cf25200f148e", "Item 0 chatId");
  assertEqual(topItems[0]!.title, "Refactor Extension", "Item 0 clean title");
  assertEqual(
    topItems[0]!.url,
    "https://gemini.google.com/u/1/app/cbb1cf25200f148e",
    "Item 0 url preserves /u/1 accountIndex",
  );
  assertEqual(topItems[0]!.index, 0, "Item 0 index");
  assertEqual(topItems[0]!.isActive, false, "Item 0 isActive");

  assertEqual(topItems[1]!.chatId, "aabbccddeeff0011", "Item 1 chatId");
  assertEqual(topItems[1]!.index, 1, "Item 1 index");
  assertEqual(topItems[1]!.isActive, true, "Item 1 isActive via mat-spinner");

  // 2. Even without <conversations-list>, nav a[href*="/app/"] containing ONLY accounts.google.com
  //    must NOT short-circuit fallback to aside a[href*="/app/"]!
  const body2 = harness.resetBody();
  harness.setHref("https://gemini.google.com/app");

  const nav2 = new MockElement("nav");
  nav2.appendChild(
    new MockElement("a", "Sign out", {
      attrs: {
        href: "https://accounts.google.com/SignOutOptions?continue=https://gemini.google.com/app/deadbeef12345678",
      },
    }),
  );
  body2.appendChild(nav2);

  const aside2 = new MockElement("aside");
  aside2.appendChild(
    new MockElement("a", "Fallback Gemini Chat", {
      attrs: { href: "https://gemini.google.com/app/1122334455667788" },
    }),
  );
  body2.appendChild(aside2);

  const probe = queryAllProbe("sidebarChatLinks");
  assertEqual(
    probe.count,
    1,
    "Domain filter must ignore accounts.google.com in nav and fall back to aside",
  );
  const chats = scrapeSidebarChats(30);
  assertEqual(chats.length, 1, "scrapeSidebarChats should find fallback Gemini chat");
  assertEqual(chats[0]!.chatId, "1122334455667788", "Fallback chatId");
  assertEqual(chats[0]!.sidebarIndex, 0, "Fallback sidebarIndex");
}

function testExtractSidebarItemInfoVariants(
  harness: ReturnType<typeof installDomHarness>,
): void {
  harness.resetBody();

  // New chat button via /app href
  const newChatLink = new MockElement("a", "New chat", {
    attrs: { href: "/app" },
  });
  const newInfo = extractSidebarItemInfo(
    newChatLink as unknown as Element,
    "https://gemini.google.com/u/3/app/abc123def456",
  );
  assertTrue(newInfo !== null, "newChatLink info should not be null");
  assertEqual(newInfo!.isNewChat, true, "Should detect isNewChat from /app");
  assertEqual(newInfo!.chatId, undefined, "New chat has no chatId");
  assertEqual(newInfo!.url, "https://gemini.google.com/app", "Canonical /app url");

  // New chat button via Chinese label + data-test-id
  const zhNewBtn = new MockElement("button", "发起新对话", {
    attrs: { "data-test-id": "new-chat-button" },
  });
  const zhNewInfo = extractSidebarItemInfo(
    zhNewBtn as unknown as Element,
    "https://gemini.google.com/u/2/app/abc123def456",
  );
  assertTrue(zhNewInfo !== null, "zhNewBtn info should not be null");
  assertEqual(zhNewInfo!.isNewChat, true, "Should detect Chinese new chat button");
  assertEqual(
    zhNewInfo!.url,
    "https://gemini.google.com/u/2/app",
    "Chinese new chat preserves /u/2",
  );

  // Conversation item with data-test-id and aria-busy="true"
  const convItem = new MockElement("div", "", {
    attrs: {
      "data-test-id": "conversation-c_fedcba9876543210",
      "aria-busy": "true",
    },
  });
  convItem.appendChild(new MockElement("span", "Busy Item"));
  convItem.appendChild(
    new MockElement("button", "more_vert", {
      attrs: { "aria-label": "More options" },
    }),
  );
  const convInfo = extractSidebarItemInfo(
    convItem as unknown as Element,
    "https://gemini.google.com/app",
  );
  assertTrue(convInfo !== null, "convItem info should not be null");
  assertEqual(
    convInfo!.chatId,
    "fedcba9876543210",
    "Should extract chatId from data-test-id",
  );
  assertEqual(convInfo!.title, "Busy Item", "Should strip More options noise");
  assertEqual(convInfo!.isActive, true, "Should detect aria-busy=true as active");
  assertEqual(convInfo!.isNewChat, false, "Existing chat is not newChat");
}

async function testOrderDedupeAndSearchHardening(
  harness: ReturnType<typeof installDomHarness>,
): Promise<void> {
  const body = harness.resetBody();
  harness.setHref("https://gemini.google.com/app");

  const list = new MockElement("conversations-list");
  const ids = [
    "aaaa1111bbbb2222",
    "cccc3333dddd4444",
    "aaaa1111bbbb2222", // duplicate
    "eeee5555ffff6666",
  ];
  ids.forEach((id, i) => {
    const item = new MockElement("gem-nav-list-item", "", {
      attrs: {
        jslog: `100;BardVeMetadataKey:${encodeBardMeta(`[["r_${i}","c_${id}"]]`)}`,
      },
    });
    item.appendChild(new MockElement("span", `Chat ${i}`));
    list.appendChild(item);
  });
  // Add a new chat item inside list that must be skipped by scrapeSidebarTopItems
  list.appendChild(
    new MockElement("gem-nav-list-item", "New chat", {
      attrs: { "data-test-id": "new-chat-button" },
    }),
  );
  body.appendChild(list);

  const top = scrapeSidebarTopItems(10);
  assertEqual(top.length, 3, "Should deduplicate to 3 items");
  assertEqual(top[0]!.chatId, "aaaa1111bbbb2222", "Order 0");
  assertEqual(top[0]!.index, 0, "Index 0");
  assertEqual(top[1]!.chatId, "cccc3333dddd4444", "Order 1");
  assertEqual(top[1]!.index, 1, "Index 1");
  assertEqual(top[2]!.chatId, "eeee5555ffff6666", "Order 2");
  assertEqual(top[2]!.index, 2, "Index 2");

  const sidebarChats = scrapeSidebarChats(2);
  assertEqual(sidebarChats.length, 2, "scrapeSidebarChats should respect limit");
  assertEqual(sidebarChats[1]!.sidebarIndex, 1, "sidebarIndex preserved");

  // Search results hardening against accounts.google.com
  const searchBody = harness.resetBody();
  const main = new MockElement("main");
  main.appendChild(
    new MockElement("a", "Sign out", {
      attrs: {
        href: "https://accounts.google.com/SignOutOptions?continue=https://gemini.google.com/app/deadbeef12345678",
      },
    }),
  );
  main.appendChild(
    new MockElement("a", "Search Hit", {
      attrs: { href: "https://gemini.google.com/app/9988776655443322" },
    }),
  );
  searchBody.appendChild(main);

  const searchRes = await scrapeSearchResults("", 10);
  assertEqual(searchRes.length, 1, "Search results must filter out accounts.google.com");
  assertEqual(searchRes[0]!.chatId, "9988776655443322", "Search result chatId");
}

async function testPinnedDetectionAndDefaultLimit30(
  harness: ReturnType<typeof installDomHarness>,
): Promise<void> {
  const body = harness.resetBody();
  harness.setHref("https://gemini.google.com/app");

  // 1. push_pin fonticon
  const pushPinItem = new MockElement("gem-nav-list-item", "", {
    attrs: { "data-chat-id": "1111111111111111" },
  });
  pushPinItem.appendChild(new MockElement("span", "Pinned via push_pin"));
  pushPinItem.appendChild(
    new MockElement("mat-icon", "", { attrs: { fonticon: "push_pin" } }),
  );
  assertEqual(
    isSidebarItemPinned(pushPinItem as unknown as Element),
    true,
    "Should detect mat-icon[fonticon='push_pin']",
  );

  // 2. keep fonticon
  const keepItem = new MockElement("gem-nav-list-item", "", {
    attrs: { "data-chat-id": "2222222222222222" },
  });
  keepItem.appendChild(new MockElement("span", "Pinned via keep"));
  keepItem.appendChild(
    new MockElement("mat-icon", "", { attrs: { fonticon: "keep" } }),
  );
  assertEqual(
    isSidebarItemPinned(keepItem as unknown as Element),
    true,
    "Should detect mat-icon[fonticon='keep']",
  );

  // 3. data-mat-icon-name
  const matIconNameItem = new MockElement("gem-nav-list-item", "", {
    attrs: { "data-chat-id": "3333333333333333" },
  });
  matIconNameItem.appendChild(
    new MockElement("mat-icon", "", {
      attrs: { "data-mat-icon-name": "keep_pin_outline" },
    }),
  );
  assertEqual(
    isSidebarItemPinned(matIconNameItem as unknown as Element),
    true,
    "Should detect data-mat-icon-name containing pin/keep",
  );

  // 4. data-test-id and data-pinned="true"
  const testIdItem = new MockElement("gem-nav-list-item", "", {
    attrs: { "data-chat-id": "4444444444444444" },
  });
  testIdItem.appendChild(
    new MockElement("span", "", { attrs: { "data-test-id": "pin-badge" } }),
  );
  assertEqual(
    isSidebarItemPinned(testIdItem as unknown as Element),
    true,
    "Should detect data-test-id containing pin",
  );

  // 5. Pinned container ancestor
  const pinnedSection = new MockElement("div", "", {
    attrs: { "data-test-id": "pinned-conversations-section" },
  });
  const sectionChild = new MockElement("gem-nav-list-item", "", {
    attrs: { "data-chat-id": "5555555555555555" },
  });
  sectionChild.appendChild(new MockElement("span", "Inside Pinned Section"));
  pinnedSection.appendChild(sectionChild);
  body.appendChild(pinnedSection);
  assertEqual(
    isSidebarItemPinned(sectionChild as unknown as Element),
    true,
    "Should detect pinned container ancestor",
  );

  // 6. aria-label / mattooltip (pinned / 置顶 / 固定)
  const ariaItem = new MockElement("gem-nav-list-item", "", {
    attrs: {
      "data-chat-id": "6666666666666666",
      "aria-label": "Pinned conversation",
    },
  });
  assertEqual(
    isSidebarItemPinned(ariaItem as unknown as Element),
    true,
    "Should detect item aria-label containing pinned",
  );

  const zhBadgeItem = new MockElement("gem-nav-list-item", "", {
    attrs: { "data-chat-id": "7777777777777777" },
  });
  zhBadgeItem.appendChild(
    new MockElement("span", "", { attrs: { mattooltip: "置顶" } }),
  );
  assertEqual(
    isSidebarItemPinned(zhBadgeItem as unknown as Element),
    true,
    "Should detect mattooltip='置顶'",
  );

  // 7. Non-pinned item, action menu button false-positive guard, spinner guard, hidden guard
  const normalItem = new MockElement("gem-nav-list-item", "", {
    attrs: { "data-chat-id": "8888888888888888" },
  });
  normalItem.appendChild(new MockElement("span", "Normal Recent Chat"));
  normalItem.appendChild(
    new MockElement("mat-progress-spinner", "", {
      attrs: { "data-test-id": "loading-content-spinner" },
    }),
  );
  const actionsBtn = new MockElement("button", "", {
    attrs: {
      "data-test-id": "actions-menu-button",
      "aria-label": "More options",
    },
  });
  actionsBtn.appendChild(
    new MockElement("mat-icon", "", { attrs: { fonticon: "push_pin" } }),
  );
  normalItem.appendChild(actionsBtn);
  const hiddenPin = new MockElement("mat-icon", "", {
    attrs: { fonticon: "push_pin", style: "display: none" },
  });
  normalItem.appendChild(hiddenPin);
  assertEqual(
    isSidebarItemPinned(normalItem as unknown as Element),
    false,
    "Must NOT false-positive on action menu, spinner, or hidden pin icon",
  );

  // 8. Scrape 21 items (9 pinned + 12 recent) with default limit 30
  const listBody = harness.resetBody();
  const convList = new MockElement("conversations-list");
  const pinnedGroup = new MockElement("div", "", {
    attrs: { class: "pinned-section" },
  });
  for (let i = 0; i < 9; i += 1) {
    const id = `aa0000000000000${i}`;
    const item = new MockElement("gem-nav-list-item", "", {
      attrs: { "data-chat-id": id },
    });
    item.appendChild(new MockElement("span", `Pinned ${i}`));
    if (i % 2 === 0) {
      item.appendChild(
        new MockElement("mat-icon", "", { attrs: { fonticon: "push_pin" } }),
      );
    }
    pinnedGroup.appendChild(item);
  }
  convList.appendChild(pinnedGroup);

  for (let i = 0; i < 12; i += 1) {
    const hexSuffix = i.toString(16).padStart(2, "0");
    const id = `bb000000000000${hexSuffix}`;
    const item = new MockElement("gem-nav-list-item", "", {
      attrs: { "data-chat-id": id },
    });
    item.appendChild(new MockElement("span", `Recent ${i}`));
    convList.appendChild(item);
  }
  listBody.appendChild(convList);

  const scraped = scrapeSidebarTopItems();
  assertEqual(
    scraped.length,
    21,
    "Default scrapeSidebarTopItems() limit (30) should return all 21 items",
  );
  for (let i = 0; i < 9; i += 1) {
    assertEqual(scraped[i]!.isPinned, true, `Item ${i} should be pinned`);
  }
  for (let i = 9; i < 21; i += 1) {
    assertEqual(scraped[i]!.isPinned, false, `Item ${i} should not be pinned`);
  }
}

async function run(): Promise<void> {
  const harness = installDomHarness();
  testDecodeBardVeChatId();
  testSignOutLinkExclusionAndFallback(harness);
  testExtractSidebarItemInfoVariants(harness);
  await testOrderDedupeAndSearchHardening(harness);
  await testPinnedDetectionAndDefaultLimit30(harness);
}

run()
  .then(() => {
    console.log("[chatFinder.test] PASS");
  })
  .catch((err) => {
    console.error("[chatFinder.test] FAIL", err);
    throw err;
  });
