const THOUGHT_CONTAINER_SELECTORS = [
  "model-thoughts",
  '[data-test-id*="thought"]',
  ".thoughts-container",
  ".thought-container",
  ".model-thoughts",
] as const;

const THOUGHT_CLASS_NAMES = new Set([
  "thoughts-container",
  "thought-container",
  "model-thoughts",
]);

const SKIP_TAG_NAMES = new Set([
  "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "BUTTON", "MAT-ICON", "SVG",
]);

const BLOCK_TAG_NAMES = new Set([
  "P", "H1", "H2", "H3", "H4", "H5", "H6", "PRE", "CODE-BLOCK",
  "UL", "OL", "LI", "BLOCKQUOTE", "TABLE", "HR", "DIV", "SECTION",
  "ARTICLE", "HEADER", "FOOTER", "MAIN", "ASIDE",
  "MESSAGE-CONTENT", "MODEL-RESPONSE", "RESPONSE-CONTAINER",
]);

const INLINE_WRAP: Record<string, string> = {
  STRONG: "**", B: "**", EM: "*", I: "*", DEL: "~~", S: "~~", STRIKE: "~~",
};

function isElementNode(node: Node): node is Element {
  return (
    node.nodeType === 1 &&
    typeof (node as Partial<Element>).tagName === "string"
  );
}

function getChildNodes(el: Element): Node[] {
  if (el.childNodes && el.childNodes.length > 0) {
    return Array.from(el.childNodes);
  }
  return Array.from(el.children ?? []);
}

function hasClass(el: Element, className: string): boolean {
  const classAttr = el.getAttribute("class");
  if (!classAttr) {
    return false;
  }
  return classAttr.split(/\s+/).includes(className);
}

function isThoughtContainerElement(el: Element): boolean {
  if (el.tagName.toUpperCase() === "MODEL-THOUGHTS") return true;
  if ((el.getAttribute("data-test-id") ?? "").toLowerCase().includes("thought")) {
    return true;
  }
  const classAttr = el.getAttribute("class");
  if (classAttr && classAttr.split(/\s+/).some((t) => THOUGHT_CLASS_NAMES.has(t))) {
    return true;
  }
  if (typeof el.matches === "function") {
    for (const selector of THOUGHT_CONTAINER_SELECTORS) {
      try {
        if (el.matches(selector)) return true;
      } catch {
        // Ignore unsupported selector syntax in lightweight DOM mocks.
      }
    }
  }
  return false;
}

export { isThoughtContainerElement };

function shouldSkipElement(el: Element): boolean {
  const tag = el.tagName.toUpperCase();
  return (
    SKIP_TAG_NAMES.has(tag) ||
    el.getAttribute("aria-hidden") === "true" ||
    isThoughtContainerElement(el)
  );
}

function isCodeBlockWrapper(el: Element): boolean {
  return (
    el.tagName.toUpperCase() === "CODE-BLOCK" || hasClass(el, "code-block")
  );
}

function extractLangFromClass(el: Element | null): string {
  const classAttr = el?.getAttribute("class");
  if (!classAttr) return "";
  for (const token of classAttr.split(/\s+/)) {
    const match = /^(?:language|lang)-([a-zA-Z0-9_+#.-]+)$/i.exec(token);
    if (match?.[1]) return match[1].toLowerCase();
  }
  return "";
}

function extractLangFromHeader(wrapper: Element): string {
  const queue = Array.from(wrapper.children ?? []);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const tag = cur.tagName.toUpperCase();
    if (tag === "PRE" || tag === "CODE" || shouldSkipElement(cur)) continue;
    if (tag === "SPAN" || hasClass(cur, "code-block-decoration")) {
      const text = (cur.textContent ?? "").trim();
      if (/^[a-zA-Z0-9_+#.-]{1,32}$/.test(text) && !/^copy$/i.test(text)) {
        return text.toLowerCase();
      }
    }
    queue.push(...Array.from(cur.children ?? []));
  }
  return "";
}

function findFirstDescendantByTag(el: Element, tagName: string): Element | null {
  const upper = tagName.toUpperCase();
  for (const child of Array.from(el.children ?? [])) {
    if (shouldSkipElement(child)) continue;
    if (child.tagName.toUpperCase() === upper) return child;
    const nested = findFirstDescendantByTag(child, upper);
    if (nested) return nested;
  }
  return null;
}

function collectRawText(node: Node): string {
  if (node.nodeType === 3) return node.textContent ?? "";
  if (!isElementNode(node) || shouldSkipElement(node)) return "";
  if (node.tagName.toUpperCase() === "BR") return "\n";
  const children = getChildNodes(node);
  return children.length === 0 ? (node.textContent ?? "") : children.map(collectRawText).join("");
}

function maxBacktickRun(text: string): number {
  let maxRun = 0;
  for (const m of text.match(/`+/g) ?? []) {
    if (m.length > maxRun) maxRun = m.length;
  }
  return maxRun;
}

function renderFencedCodeBlock(el: Element): string {
  const preEl =
    el.tagName.toUpperCase() === "PRE"
      ? el
      : findFirstDescendantByTag(el, "PRE");
  const codeEl = findFirstDescendantByTag(preEl ?? el, "CODE");

  const lang =
    extractLangFromClass(codeEl) ||
    extractLangFromClass(preEl) ||
    extractLangFromClass(el) ||
    (codeEl?.getAttribute("data-lang") ??
      codeEl?.getAttribute("data-language") ??
      preEl?.getAttribute("data-lang") ??
      preEl?.getAttribute("data-language") ??
      el.getAttribute("data-lang") ??
      el.getAttribute("data-language") ??
      "").trim().toLowerCase() ||
    (isCodeBlockWrapper(el) ? extractLangFromHeader(el) : "");

  const sourceEl = codeEl ?? preEl ?? el;
  const rawCode = collectRawText(sourceEl).replace(/\r\n?/g, "\n");
  const code = rawCode.replace(/\n$/, "");
  const fence = "`".repeat(Math.max(3, maxBacktickRun(code) + 1));
  return `${fence}${lang}\n${code}\n${fence}`;
}

function renderInlineCode(el: Element): string {
  const code = collectRawText(el).replace(/\r\n?/g, " ").replace(/\n/g, " ");
  if (code.length === 0) {
    return "";
  }
  const fence = "`".repeat(maxBacktickRun(code) + 1);
  const needsPadding = code.startsWith("`") || code.endsWith("`");
  return needsPadding ? `${fence} ${code} ${fence}` : `${fence}${code}${fence}`;
}

function normalizeInlineText(raw: string): string {
  return raw.replace(/[\r\n\t ]+/g, " ");
}

function collapseInlineSpaces(text: string): string {
  return text.replace(/ {2,}/g, " ");
}

function renderInlineNode(node: Node): string {
  if (node.nodeType === 3) {
    return normalizeInlineText(node.textContent ?? "");
  }
  if (!isElementNode(node) || shouldSkipElement(node)) {
    return "";
  }

  const tag = node.tagName.toUpperCase();
  if (tag === "BR") {
    return "\n";
  }
  if (tag === "CODE") {
    return renderInlineCode(node);
  }
  if (tag === "IMG") {
    const src = (node.getAttribute("src") ?? "").trim();
    if (!src || /^javascript:/i.test(src)) {
      return "";
    }
    const alt = (node.getAttribute("alt") ?? "").replace(/\r?\n/g, " ").trim();
    return `![${alt}](${src})`;
  }

  const inner = renderInlineChildren(node);
  const wrap = INLINE_WRAP[tag];
  if (wrap) {
    const trimmed = inner.trim();
    return trimmed ? `${wrap}${trimmed}${wrap}` : "";
  }
  if (tag === "A") {
    const href = (node.getAttribute("href") ?? "").trim();
    if (!href || /^javascript:/i.test(href)) {
      return inner;
    }
    return `[${inner.trim() || href}](${href})`;
  }
  return inner;
}

function renderInlineChildren(el: Element): string {
  const children = getChildNodes(el);
  if (children.length === 0) {
    return normalizeInlineText(el.textContent ?? "");
  }
  const raw = children.map(renderInlineNode).join("");
  return raw
    .split("\n")
    .map((line) => collapseInlineSpaces(line).trim())
    .join("\n")
    .replace(/^\n+|\n+$/g, "");
}

function renderList(el: Element, depth: number): string {
  const isOrdered = el.tagName.toUpperCase() === "OL";
  const startAttr = isOrdered ? el.getAttribute("start") : null;
  const parsedStart = startAttr ? Number.parseInt(startAttr, 10) : 1;
  let index = Number.isFinite(parsedStart) && parsedStart >= 0 ? parsedStart : 1;

  const indent = "  ".repeat(depth);
  const lines: string[] = [];

  for (const child of Array.from(el.children ?? [])) {
    if (shouldSkipElement(child) || child.tagName.toUpperCase() !== "LI") {
      continue;
    }
    const marker = isOrdered ? `${index++}.` : "-";
    const itemLines = renderListItem(child, depth, indent, marker);
    if (itemLines) {
      lines.push(itemLines);
    }
  }

  return lines.join("\n");
}

function renderListItem(
  li: Element,
  depth: number,
  indent: string,
  marker: string,
): string {
  const subIndent = " ".repeat(indent.length + marker.length + 1);
  const blocks: string[] = [];
  const nestedLists: string[] = [];
  let inlineBuf: Node[] = [];

  const flushInline = () => {
    if (inlineBuf.length === 0) {
      return;
    }
    const text = inlineBuf
      .map(renderInlineNode)
      .join("")
      .replace(/ {2,}/g, " ")
      .trim();
    inlineBuf = [];
    if (text) {
      blocks.push(text);
    }
  };

  for (const child of getChildNodes(li)) {
    if (isElementNode(child)) {
      if (shouldSkipElement(child)) {
        continue;
      }
      const tag = child.tagName.toUpperCase();
      if (tag === "UL" || tag === "OL") {
        flushInline();
        const nested = renderList(child, depth + 1);
        if (nested) {
          nestedLists.push(nested);
        }
        continue;
      }
      if (BLOCK_TAG_NAMES.has(tag)) {
        flushInline();
        blocks.push(...renderElementBlocks(child, depth));
        continue;
      }
    }
    inlineBuf.push(child);
  }
  flushInline();

  if (blocks.length === 0 && nestedLists.length === 0) {
    return "";
  }

  const out: string[] = [];
  const firstBlock = blocks[0];
  if (firstBlock !== undefined) {
    const firstLines = firstBlock.split("\n");
    out.push(`${indent}${marker} ${firstLines[0] ?? ""}`);
    for (let i = 1; i < firstLines.length; i++) {
      out.push(`${subIndent}${firstLines[i] ?? ""}`);
    }
    for (let b = 1; b < blocks.length; b++) {
      const block = blocks[b];
      if (block === undefined) {
        continue;
      }
      for (const line of block.split("\n")) {
        out.push(line ? `${subIndent}${line}` : "");
      }
    }
  } else {
    out.push(`${indent}${marker}`);
  }

  for (const nested of nestedLists) {
    out.push(nested);
  }
  return out.join("\n");
}

function collectTableRows(node: Element, rows: string[][]): void {
  if (shouldSkipElement(node)) {
    return;
  }
  const tag = node.tagName.toUpperCase();
  if (tag === "TR") {
    const cells: string[] = [];
    for (const cell of Array.from(node.children ?? [])) {
      if (shouldSkipElement(cell)) {
        continue;
      }
      const cellTag = cell.tagName.toUpperCase();
      if (cellTag === "TH" || cellTag === "TD") {
        const text = renderInlineChildren(cell)
          .replace(/\r?\n/g, " ")
          .replace(/\|/g, "\\|")
          .trim();
        cells.push(text);
      }
    }
    if (cells.length > 0) {
      rows.push(cells);
    }
    return;
  }
  for (const child of Array.from(node.children ?? [])) {
    collectTableRows(child, rows);
  }
}

function renderTable(tableEl: Element): string {
  const rows: string[][] = [];
  collectTableRows(tableEl, rows);
  if (rows.length === 0) return "";
  const colCount = Math.max(...rows.map((r) => r.length));
  const headerRow = rows[0];
  if (colCount === 0 || !headerRow) return "";

  const normalizeRow = (row: string[]): string => {
    const padded = row.slice();
    while (padded.length < colCount) padded.push("");
    return `| ${padded.join(" | ")} |`;
  };
  const separator = `| ${Array(colCount).fill("---").join(" | ")} |`;
  return [
    normalizeRow(headerRow),
    separator,
    ...rows.slice(1).map(normalizeRow),
  ].join("\n");
}

function renderElementBlocks(el: Element, listDepth = 0): string[] {
  if (shouldSkipElement(el)) return [];
  const tag = el.tagName.toUpperCase();

  if (tag === "PRE" || isCodeBlockWrapper(el)) {
    const fenced = renderFencedCodeBlock(el);
    return fenced ? [fenced] : [];
  }
  if (/^H[1-6]$/.test(tag)) {
    const text = renderInlineChildren(el).trim();
    return text ? [`${"#".repeat(Number.parseInt(tag.slice(1), 10))} ${text}`] : [];
  }
  if (tag === "HR") return ["---"];
  if (tag === "UL" || tag === "OL") {
    const list = renderList(el, listDepth);
    return list ? [list] : [];
  }
  if (tag === "BLOCKQUOTE") {
    const inner = renderContainerBlocks(el, listDepth).join("\n\n");
    if (!inner) return [];
    return [inner.split("\n").map((l) => (l.length > 0 ? `> ${l}` : ">")).join("\n")];
  }
  if (tag === "TABLE") {
    const table = renderTable(el);
    return table ? [table] : [];
  }
  if (tag === "P") {
    const text = renderInlineChildren(el).trim();
    return text ? [text] : [];
  }
  return renderContainerBlocks(el, listDepth);
}

function renderContainerBlocks(el: Element, listDepth = 0): string[] {
  const children = getChildNodes(el);
  if (children.length === 0) {
    const text = normalizeInlineText(el.textContent ?? "").trim();
    return text ? [text] : [];
  }

  const blocks: string[] = [];
  let inlineBuf: Node[] = [];

  const flushInline = () => {
    if (inlineBuf.length === 0) {
      return;
    }
    const text = inlineBuf
      .map(renderInlineNode)
      .join("")
      .split("\n")
      .map((line) => collapseInlineSpaces(line).trim())
      .join("\n")
      .trim();
    inlineBuf = [];
    if (text) {
      blocks.push(text);
    }
  };

  for (const child of children) {
    if (isElementNode(child)) {
      if (shouldSkipElement(child)) {
        continue;
      }
      const tag = child.tagName.toUpperCase();
      if (BLOCK_TAG_NAMES.has(tag) || isCodeBlockWrapper(child)) {
        flushInline();
        blocks.push(...renderElementBlocks(child, listDepth));
        continue;
      }
    }
    inlineBuf.push(child);
  }
  flushInline();

  return blocks;
}

export function domToMarkdown(root: Element | readonly Element[]): string {
  const elements = Array.isArray(root) ? root : [root];
  const blocks: string[] = [];
  for (const el of elements) {
    if (el) {
      blocks.push(...renderElementBlocks(el, 0));
    }
  }
  return blocks.join("\n\n").trim();
}
