import type { ModelSwitchStatus } from "@castor/shared";
import { queryAllProbe, queryProbe } from "./selectors.js";

const DEFAULT_OPEN_MENU_TIMEOUT_MS = 1500;
const DEFAULT_SETTLE_TIMEOUT_MS = 1500;
const POLL_STEP_MS = 50;

const ICON_LIGATURES_RE =
  /\b(?:keyboard_arrow_down|expand_more|arrow_drop_down|chevron_right|check)\b/gi;
const BOILERPLATE_PREFIX_RE =
  /^(?:switch\s+model|select\s+model|切换模式|选择模型)\s*[:：\-–—]?\s*/i;

const ALIAS_GROUPS: ReadonlyArray<{ id: string; terms: readonly string[] }> = [
  { id: "fast", terms: ["fast", "flash", "快速"] },
  { id: "thinking", terms: ["thinking", "思考", "深度思考", "reasoning", "推理"] },
  { id: "pro", terms: ["pro"] },
  { id: "deep_research", terms: ["deep research", "deep_research", "深度研究"] },
  { id: "ultra", terms: ["ultra"] },
];

export interface SwitchModelOptions {
  openMenuTimeoutMs?: number;
  settleTimeoutMs?: number;
}

export interface SwitchModelResult {
  ok: boolean;
  status: ModelSwitchStatus;
  activeModel?: string;
  switched: boolean;
  error?: string;
}

function cleanModelLabel(raw: string): string {
  return raw
    .replace(ICON_LIGATURES_RE, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(BOILERPLATE_PREFIX_RE, "")
    .replace(/\s+/g, " ")
    .trim();
}

function extractElementLabel(el: Element): string {
  const fromText = cleanModelLabel(el.textContent ?? "");
  if (fromText) return fromText;
  return cleanModelLabel(el.getAttribute("aria-label") ?? "");
}

export function readActiveModel(root?: ParentNode): string | undefined {
  const targetRoot =
    root ?? (typeof document !== "undefined" ? document : undefined);
  if (!targetRoot) return undefined;
  const btn =
    queryProbe("modelSwitcherButton", targetRoot, { visibleOnly: true }).element ??
    queryProbe("modelSwitcherButton", targetRoot).element;
  if (!btn) return undefined;
  return extractElementLabel(btn) || undefined;
}

export function normalizeModelName(raw: string): string {
  return cleanModelLabel(raw).toLowerCase();
}

function extractAliasGroups(normalized: string): Set<string> {
  const groups = new Set<string>();
  for (const group of ALIAS_GROUPS) {
    for (const term of group.terms) {
      if (/^[a-z0-9_\s]+$/i.test(term)) {
        const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "i").test(normalized)) {
          groups.add(group.id);
          break;
        }
      } else if (normalized.includes(term)) {
        groups.add(group.id);
        break;
      }
    }
  }
  return groups;
}

function tokenizeModelWords(normalized: string): string[] {
  return normalized
    .split(/[^a-z0-9.\u4e00-\u9fff]+/i)
    .map((t) => t.trim())
    .filter(Boolean);
}

export function matchModelCandidate(desired: string, candidate: string): number {
  const normDesired = normalizeModelName(desired);
  const normCandidate = normalizeModelName(candidate);
  if (!normDesired || !normCandidate) return 0;
  if (normDesired === normCandidate) return 100;

  const desiredGroups = extractAliasGroups(normDesired);
  const candidateGroups = extractAliasGroups(normCandidate);
  const missingDesired = Array.from(desiredGroups).some((g) => !candidateGroups.has(g));
  const hasExtraCandidate = Array.from(candidateGroups).some((g) => !desiredGroups.has(g));

  if (desiredGroups.size > 0 && missingDesired) return 0;
  if (!hasExtraCandidate && (normCandidate.startsWith(normDesired) || normDesired.startsWith(normCandidate))) {
    return 85;
  }
  if (!hasExtraCandidate && (normCandidate.includes(normDesired) || normDesired.includes(normCandidate))) {
    return 75;
  }

  if (desiredGroups.size > 0) {
    const candidateTokenSet = new Set(tokenizeModelWords(normCandidate));
    const extraMatches = tokenizeModelWords(normDesired).filter((t) =>
      candidateTokenSet.has(t),
    ).length;
    return (hasExtraCandidate ? 40 : 65) + Math.min(extraMatches * 3, 9);
  }

  const desiredTokens = tokenizeModelWords(normDesired).filter(
    (t) => !/^\d+(?:\.\d+)?$/.test(t),
  );
  if (desiredTokens.length === 0) return 0;
  const candidateTokenSet = new Set(tokenizeModelWords(normCandidate));
  const matchedCount = desiredTokens.filter((t) => candidateTokenSet.has(t)).length;
  if (matchedCount === 0) return 0;
  return matchedCount === desiredTokens.length ? 60 : 40;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForVisibleMenuOptions(timeoutMs: number): Promise<Element[]> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (true) {
    const visible = queryAllProbe("modelSwitcherMenuOption", document, {
      visibleOnly: true,
    }).elements;
    if (visible.length > 0 || Date.now() >= deadline) return visible;
    await sleep(POLL_STEP_MS);
  }
}

function dismissMenu(triggerBtn: Element): void {
  try {
    let escEvent: Event;
    if (typeof KeyboardEvent === "function") {
      escEvent = new KeyboardEvent("keydown", {
        key: "Escape",
        code: "Escape",
        keyCode: 27,
        bubbles: true,
        cancelable: true,
      });
    } else {
      escEvent = new Event("keydown", { bubbles: true, cancelable: true });
      Object.defineProperty(escEvent, "key", { value: "Escape" });
    }
    const target =
      (typeof document !== "undefined" ? document.activeElement : null) ??
      (typeof document !== "undefined" ? document : null) ??
      triggerBtn;
    target.dispatchEvent(escEvent);
  } catch {
    // Ignore dispatch errors in restricted test environments.
  }

  if (queryAllProbe("modelSwitcherMenuOption", document, { visibleOnly: true }).count > 0) {
    try {
      (triggerBtn as HTMLElement).click?.();
    } catch {
      // Ignore fallback click errors.
    }
  }
}

async function waitForModelSettle(
  desiredModel: string,
  previousModel: string | undefined,
  timeoutMs: number,
): Promise<string | undefined> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (true) {
    const current = readActiveModel();
    const menuCount = queryAllProbe("modelSwitcherMenuOption", document, {
      visibleOnly: true,
    }).count;
    if (
      menuCount === 0 &&
      current &&
      (current !== previousModel || matchModelCandidate(desiredModel, current) > 0)
    ) {
      return current;
    }
    if (Date.now() >= deadline) return current;
    await sleep(POLL_STEP_MS);
  }
}

export async function switchActiveModel(
  desiredModel: string,
  options?: SwitchModelOptions,
): Promise<SwitchModelResult> {
  const btn =
    queryProbe("modelSwitcherButton", document, { visibleOnly: true }).element ??
    queryProbe("modelSwitcherButton", document).element;

  if (!btn) {
    return {
      ok: false,
      status: "unavailable",
      activeModel: undefined,
      switched: false,
      error: "Model switcher button not found",
    };
  }

  const activeModel = readActiveModel();
  if (activeModel && matchModelCandidate(desiredModel, activeModel) >= 60) {
    return { ok: true, status: "already_active", activeModel, switched: false };
  }

  (btn as HTMLElement).click?.();

  const menuOptions = await waitForVisibleMenuOptions(
    options?.openMenuTimeoutMs ?? DEFAULT_OPEN_MENU_TIMEOUT_MS,
  );

  let bestEl: Element | null = null;
  let bestScore = 0;
  let bestLabel = "";
  const availableLabels: string[] = [];

  for (const optionEl of menuOptions) {
    const label = extractElementLabel(optionEl);
    if (!label) continue;
    availableLabels.push(label);
    const score = matchModelCandidate(desiredModel, label);
    if (score > bestScore) {
      bestScore = score;
      bestEl = optionEl;
      bestLabel = label;
    }
  }

  if (!bestEl || bestScore <= 0) {
    dismissMenu(btn);
    return {
      ok: false,
      status: "not_found",
      ...(activeModel ? { activeModel } : {}),
      switched: false,
      error: `Requested model "${desiredModel}" not found. Available: ${
        availableLabels.length > 0 ? availableLabels.join(", ") : "none"
      }`,
    };
  }

  (bestEl as HTMLElement).click?.();

  const settledModel = await waitForModelSettle(
    desiredModel,
    activeModel,
    options?.settleTimeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS,
  );

  return {
    ok: true,
    status: "switched",
    activeModel: settledModel ?? bestLabel,
    switched: true,
  };
}
