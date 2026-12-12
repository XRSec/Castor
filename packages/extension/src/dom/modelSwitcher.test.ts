import {
  matchModelCandidate,
  normalizeModelName,
  readActiveModel,
  switchActiveModel,
} from "./modelSwitcher.js";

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

class MockElement {
  tagName: string;
  isConnected = true;
  hidden = false;
  textContent = "";
  children: MockElement[] = [];
  parentElement: MockElement | null = null;
  private attrs = new Map<string, string>();
  clickCount = 0;
  onClick?: () => void;

  constructor(tagName = "div", attrs?: Record<string, string>) {
    this.tagName = tagName.toUpperCase();
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        this.attrs.set(k, v);
      }
    }
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  setAttribute(name: string, val: string): void {
    this.attrs.set(name, val);
  }

  appendChild(child: MockElement): MockElement {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  removeChild(child: MockElement): MockElement {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentElement = null;
    }
    return child;
  }

  closest(): null {
    return null;
  }

  getBoundingClientRect() {
    return this.hidden
      ? { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }
      : { width: 120, height: 36, top: 0, left: 0, right: 120, bottom: 36 };
  }

  getClientRects() {
    return this.hidden ? [] : [this.getBoundingClientRect()];
  }

  click(): void {
    this.clickCount += 1;
    this.onClick?.();
  }

  matches(selector: string): boolean {
    if (selector === '[data-test-id="bard-mode-menu-button"]') {
      return this.getAttribute("data-test-id") === "bard-mode-menu-button";
    }
    if (selector === '[role="menu"] [role="menuitem"]') {
      return (
        this.getAttribute("role") === "menuitem" &&
        this.parentElement?.getAttribute("role") === "menu"
      );
    }
    return false;
  }

  querySelectorAll(selector: string): MockElement[] {
    const out: MockElement[] = [];
    const visit = (node: MockElement) => {
      for (const child of node.children) {
        if (child.matches(selector)) {
          out.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return out;
  }
}

function setupMockDocument(root: MockElement): Event[] {
  const docEvents: Event[] = [];
  const g = globalThis as Record<string, unknown>;
  g.HTMLElement = MockElement;
  g.window = {
    getComputedStyle: (el: MockElement) => ({
      display: el.hidden ? "none" : "block",
      visibility: el.hidden ? "hidden" : "visible",
      opacity: el.hidden ? "0" : "1",
    }),
  };
  g.document = {
    body: root,
    documentElement: root,
    activeElement: null,
    querySelectorAll: (selector: string) => root.querySelectorAll(selector),
    dispatchEvent: (ev: Event) => {
      docEvents.push(ev);
      return true;
    },
  };
  return docEvents;
}

async function runTests(): Promise<void> {
  // 1. readActiveModel & normalizeModelName
  {
    const root = new MockElement("body");
    const btn = new MockElement("button", {
      "data-test-id": "bard-mode-menu-button",
    });
    btn.textContent = "Switch model: 2.5 Flash keyboard_arrow_down";
    root.appendChild(btn);
    setupMockDocument(root);

    assertEqual(
      readActiveModel(),
      "2.5 Flash",
      "readActiveModel should strip boilerplate prefix and icon ligature",
    );
    assertEqual(
      normalizeModelName("选择模型：深度思考 check"),
      "深度思考",
      "normalizeModelName should strip CJK boilerplate and check ligature",
    );

    btn.textContent = "expand_more";
    btn.setAttribute("aria-label", "Select model 2.5 Pro");
    assertEqual(
      readActiveModel(),
      "2.5 Pro",
      "readActiveModel should fall back to aria-label when text is only icon",
    );
  }

  // 2. matchModelCandidate scoring & alias resolution
  {
    assertEqual(
      matchModelCandidate("2.5 Pro", "2.5 Pro"),
      100,
      "Exact match should score 100",
    );
    assertTrue(
      matchModelCandidate("2.5 Pro", "2.5 Pro") >
        matchModelCandidate("2.5", "2.5 Pro"),
      "Exact match should outrank prefix/partial",
    );
    assertTrue(
      matchModelCandidate("fast", "2.5 Flash") >= 60,
      "fast alias should match 2.5 Flash",
    );
    assertTrue(
      matchModelCandidate("快速", "2.5 Flash") >= 60,
      "Chinese fast alias should match 2.5 Flash",
    );
    assertTrue(
      matchModelCandidate("thinking", "深度思考") >= 60,
      "thinking alias should match 深度思考",
    );
    assertTrue(
      matchModelCandidate("deep research", "深度研究") >= 60,
      "deep research alias should match 深度研究",
    );
    assertEqual(
      matchModelCandidate("2.5 Pro", "2.5 Flash"),
      0,
      "2.5 Pro must not match 2.5 Flash",
    );
    assertEqual(
      matchModelCandidate("2.5 Pro Thinking", "2.5 Pro"),
      0,
      "2.5 Pro Thinking must not match 2.5 Pro",
    );
  }

  // 3. switchActiveModel: unavailable when button missing
  {
    const root = new MockElement("body");
    setupMockDocument(root);
    const res = await switchActiveModel("pro", {
      openMenuTimeoutMs: 50,
      settleTimeoutMs: 50,
    });
    assertEqual(res.ok, false, "Missing button should fail");
    assertEqual(res.status, "unavailable", "Status should be unavailable");
    assertEqual(res.switched, false, "switched should be false");
  }

  // 4. switchActiveModel: already_active with zero clicks
  {
    const root = new MockElement("body");
    const btn = new MockElement("button", {
      "data-test-id": "bard-mode-menu-button",
    });
    btn.textContent = "2.5 Flash keyboard_arrow_down";
    root.appendChild(btn);
    setupMockDocument(root);

    const res = await switchActiveModel("fast");
    assertEqual(res.ok, true, "already_active should succeed");
    assertEqual(res.status, "already_active", "Status should be already_active");
    assertEqual(res.activeModel, "2.5 Flash", "Should report activeModel");
    assertEqual(res.switched, false, "switched should be false");
    assertEqual(btn.clickCount, 0, "Should perform zero clicks");
  }

  // 5. switchActiveModel: switches via menu and settles
  {
    const root = new MockElement("body");
    const btn = new MockElement("button", {
      "data-test-id": "bard-mode-menu-button",
    });
    btn.textContent = "2.5 Flash";
    const menu = new MockElement("div", { role: "menu" });
    const optFlash = new MockElement("button", { role: "menuitem" });
    optFlash.textContent = "2.5 Flash check";
    const optPro = new MockElement("button", { role: "menuitem" });
    optPro.textContent = "2.5 Pro";

    btn.onClick = () => {
      menu.appendChild(optFlash);
      menu.appendChild(optPro);
      root.appendChild(menu);
    };
    optPro.onClick = () => {
      btn.textContent = "2.5 Pro";
      root.removeChild(menu);
    };

    root.appendChild(btn);
    setupMockDocument(root);

    const res = await switchActiveModel("pro", {
      openMenuTimeoutMs: 200,
      settleTimeoutMs: 200,
    });
    assertEqual(res.ok, true, "Switch should succeed");
    assertEqual(res.status, "switched", "Status should be switched");
    assertEqual(res.activeModel, "2.5 Pro", "Active model should update");
    assertEqual(res.switched, true, "switched should be true");
    assertEqual(btn.clickCount, 1, "Trigger button clicked once");
    assertEqual(optPro.clickCount, 1, "Pro option clicked once");
  }

  // 6. switchActiveModel: not_found dismisses menu via Escape
  {
    const root = new MockElement("body");
    const btn = new MockElement("button", {
      "data-test-id": "bard-mode-menu-button",
    });
    btn.textContent = "2.5 Flash";
    const menu = new MockElement("div", { role: "menu" });
    const optFlash = new MockElement("button", { role: "menuitem" });
    optFlash.textContent = "2.5 Flash";

    btn.onClick = () => {
      menu.appendChild(optFlash);
      root.appendChild(menu);
    };

    root.appendChild(btn);
    const docEvents = setupMockDocument(root);

    const res = await switchActiveModel("Ultra Mega", {
      openMenuTimeoutMs: 100,
      settleTimeoutMs: 100,
    });
    assertEqual(res.ok, false, "Missing model should fail");
    assertEqual(res.status, "not_found", "Status should be not_found");
    assertEqual(res.switched, false, "switched should be false");
    assertTrue(
      Boolean(res.error?.includes("Available: 2.5 Flash")),
      "Error should list available models",
    );
    assertTrue(
      docEvents.some((ev) => ev.type === "keydown"),
      "Should dispatch Escape keydown to dismiss menu",
    );
  }

  console.log("[modelSwitcher.test] PASS");
}

void runTests().catch((err) => {
  console.error("[modelSwitcher.test] FAIL", err);
  throw err;
});
