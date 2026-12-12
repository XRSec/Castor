import { domToMarkdown } from "./domToMarkdown.js";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(
      `${message}: expected\n${JSON.stringify(expected)}\ngot\n${JSON.stringify(actual)}`,
    );
  }
}

class MockNode {
  nodeType: number;
  protected _text: string | null;
  parentElement: MockEl | null = null;

  constructor(nodeType: number, textContent: string | null) {
    this.nodeType = nodeType;
    this._text = textContent;
  }

  get textContent(): string | null {
    return this._text;
  }
}

class MockEl extends MockNode {
  tagName: string;
  children: MockEl[] = [];
  childNodes: MockNode[] = [];
  private attrs = new Map<string, string>();

  constructor(
    tagName: string,
    attrs?: Record<string, string>,
    children?: Array<MockEl | string>,
  ) {
    super(1, null);
    this.tagName = tagName.toUpperCase();
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        this.attrs.set(k, v);
      }
    }
    if (children) {
      for (const child of children) {
        if (typeof child === "string") {
          const textNode = new MockNode(3, child);
          textNode.parentElement = this;
          this.childNodes.push(textNode);
        } else {
          child.parentElement = this;
          this.children.push(child);
          this.childNodes.push(child);
        }
      }
    }
  }

  get textContent(): string {
    return this.childNodes.map((n) => n.textContent ?? "").join("");
  }

  set textContent(val: string | null) {
    this.children = [];
    this.childNodes = val !== null ? [new MockNode(3, val)] : [];
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  matches(selector: string): boolean {
    if (selector === "model-thoughts") {
      return this.tagName === "MODEL-THOUGHTS";
    }
    if (selector === '[data-test-id*="thought"]') {
      return (this.getAttribute("data-test-id") ?? "").includes("thought");
    }
    if (selector.startsWith(".")) {
      const cls = selector.slice(1);
      return (this.getAttribute("class") ?? "").split(/\s+/).includes(cls);
    }
    return false;
  }
}

function el(
  tag: string,
  attrs?: Record<string, string>,
  children?: Array<MockEl | string>,
): MockEl {
  return new MockEl(tag, attrs, children);
}

function toMd(node: MockEl): string {
  return domToMarkdown(node as unknown as Element);
}

function run(): void {
  // 1. Headings h1-h6, paragraphs, br, hr
  const doc1 = el("div", undefined, [
    el("h1", undefined, ["Title"]),
    el("h3", undefined, ["Subheading"]),
    el("p", undefined, ["First line", el("br"), "Second line"]),
    el("hr"),
    el("h6", undefined, ["Footnote"]),
  ]);
  assertEqual(
    toMd(doc1),
    "# Title\n\n### Subheading\n\nFirst line\nSecond line\n\n---\n\n###### Footnote",
    "Headings, paragraphs, br, hr",
  );

  // 2. Inline formatting, links, images, inline code
  const doc2 = el("p", undefined, [
    el("strong", undefined, ["Bold"]),
    " and ",
    el("b", undefined, ["B"]),
    ", ",
    el("em", undefined, ["Italic"]),
    " and ",
    el("i", undefined, ["I"]),
    ", ",
    el("del", undefined, ["Old"]),
    " ",
    el("s", undefined, ["Strike"]),
    ", ",
    el("code", undefined, ["const x = 1"]),
    ", ",
    el("code", undefined, ["`wrapped`"]),
    ", ",
    el("a", { href: "https://example.com" }, ["Link"]),
    ", ",
    el("a", { href: "javascript:alert(1)" }, ["Unsafe"]),
    ", ",
    el("a", { href: "" }, ["EmptyHref"]),
    ", ",
    el("img", { src: "https://example.com/a.png", alt: "Diagram" }),
  ]);
  assertEqual(
    toMd(doc2),
    "**Bold** and **B**, *Italic* and *I*, ~~Old~~ ~~Strike~~, `const x = 1`, `` `wrapped` ``, [Link](https://example.com), Unsafe, EmptyHref, ![Diagram](https://example.com/a.png)",
    "Inline formatting, links, images, inline code",
  );

  // 3. Fenced code blocks: language-* class, Gemini <code-block> header + Copy button exclusion, embedded triple backticks
  const doc3 = el("div", undefined, [
    el("pre", undefined, [
      el("code", { class: "language-typescript" }, [
        "const a = 1;\nconsole.log(a);\n",
      ]),
    ]),
    el("code-block", undefined, [
      el("div", { class: "code-block-decoration" }, [
        el("span", undefined, ["Python"]),
        el("button", undefined, ["Copy code"]),
      ]),
      el("pre", undefined, [
        el("code", undefined, ["print('```hello```')\n"]),
      ]),
    ]),
  ]);
  assertEqual(
    toMd(doc3),
    "```typescript\nconst a = 1;\nconsole.log(a);\n```\n\n````python\nprint('```hello```')\n````",
    "Fenced code blocks with language, Copy exclusion, and fence widening",
  );

  // 4. Nested ul/ol and <ol start>
  const doc4 = el("div", undefined, [
    el("ul", undefined, [
      el("li", undefined, [
        "Item A",
        el("ol", { start: "3" }, [
          el("li", undefined, ["Sub 3"]),
          el("li", undefined, ["Sub 4"]),
        ]),
      ]),
      el("li", undefined, ["Item B"]),
    ]),
  ]);
  assertEqual(
    toMd(doc4),
    "- Item A\n  3. Sub 3\n  4. Sub 4\n- Item B",
    "Nested unordered/ordered lists with start attribute",
  );

  // 5. Blockquote
  const doc5 = el("blockquote", undefined, [
    el("p", undefined, ["Line 1"]),
    el("p", undefined, ["Line 2"]),
  ]);
  assertEqual(
    toMd(doc5),
    "> Line 1\n>\n> Line 2",
    "Multi-paragraph blockquote",
  );

  // 6. Markdown tables with pipe escaping
  const doc6 = el("table", undefined, [
    el("thead", undefined, [
      el("tr", undefined, [
        el("th", undefined, ["Name"]),
        el("th", undefined, ["Expr"]),
      ]),
    ]),
    el("tbody", undefined, [
      el("tr", undefined, [
        el("td", undefined, ["Union"]),
        el("td", undefined, ["a | b"]),
      ]),
    ]),
  ]);
  assertEqual(
    toMd(doc6),
    "| Name | Expr |\n| --- | --- |\n| Union | a \\| b |",
    "Markdown table with separator and pipe escaping",
  );

  // 7. Thought container & decorative/script/button exclusion
  const doc7 = el("model-response", undefined, [
    el("model-thoughts", undefined, [
      el("p", undefined, ["Secret reasoning"]),
    ]),
    el("div", { "data-test-id": "thought-panel" }, ["More thoughts"]),
    el("div", { class: "thoughts-container" }, ["Hidden 2"]),
    el("div", { class: "thought-container" }, ["Hidden 3"]),
    el("div", { class: "model-thoughts" }, ["Hidden 4"]),
    el("script", undefined, ["window.evil = 1;"]),
    el("style", undefined, [".x { color: red; }"]),
    el("mat-icon", undefined, ["content_copy"]),
    el("span", { "aria-hidden": "true" }, ["decorative"]),
    el("button", undefined, ["Copy"]),
    el("message-content", undefined, [
      el("p", undefined, ["Visible answer"]),
    ]),
  ]);
  assertEqual(
    toMd(doc7),
    "Visible answer",
    "Excludes thought containers, script/style, buttons, and decorative icons",
  );

  console.log("[domToMarkdown.test] PASS");
}

run();
