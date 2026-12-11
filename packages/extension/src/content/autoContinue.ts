export interface AutoContinueMatchResult {
  matched: boolean;
  reason?: "exact_continue" | "reply_continue_prompt";
}

const MAX_TAIL_MEANINGFUL_LINES = 5;

const DIVIDER_LINE_RE = /^[-*_~=\s]+$/;

const EXACT_EDGE_STRIP_RE =
  /^[“”"「」『』'‘’\[\]【】()（）\s]+|[“”"「」『』'‘’\[\]【】()（）。.!！~～…\s]+$/g;

const POLITE_PREFIX_PATTERN =
  "(?:(?:请|可|可以|不妨|直接|只需|只需要|麻烦|帮我)\\s*)*";

const SAFE_VERB_PATTERN =
  "(?:回复(?:我)?|回我|回(?:一)?句|回个|发送(?:给?我)?|发(?:一)?句|发个|输入|敲(?:一)?句|敲个|打(?:一)?句|打个|回传|说(?:一声|一句)?|\\b(?:reply(?:\\s+to\\s+me)?(?:\\s+with)?|send|type))";

const BARE_ZH_VERB_PATTERN = "(?:回|发|打|敲)";

const QUOTED_TARGET_PATTERN =
  "[“\"「『'‘`\\[【]\\s*(?:继续(?:执行|下一步|处理|生成|操作|分析|完成|调用|吧)?[。.!！]?|continue[!.]?)\\s*[”\"」』'’`\\]】]";

const UNQUOTED_ZH_TARGET_PATTERN =
  "继续(?=$|[\\s，,。.;；:：!！?？(（\\[【)）\\]】]|(?:即可|以继续|(?:让我|帮我)?继续(?:执行|处理|生成|调用|操作|分析|完成|下一步)?|下一步|吧|后|就行|就好|就可以|to\\s+continue))";

const UNQUOTED_EN_TARGET_PATTERN =
  "continue\\b(?=$|\\s*(?:[,.;:!)\\]]|$)|\\s+(?:to\\s+(?:continue|proceed|resume)\\b|when\\s+ready\\b|and\\s+(?:i|we)\\b|or\\b))";

const UNQUOTED_TARGET_PATTERN = `(?:${UNQUOTED_ZH_TARGET_PATTERN}|${UNQUOTED_EN_TARGET_PATTERN})`;

const REPLY_CONTINUE_PROMPT_RE = new RegExp(
  `${POLITE_PREFIX_PATTERN}(?:${SAFE_VERB_PATTERN}\\s*(?:(?:一)?句|一个|个|一下)?\\s*[:：]?\\s*(?:${QUOTED_TARGET_PATTERN}|${UNQUOTED_TARGET_PATTERN})|${BARE_ZH_VERB_PATTERN}\\s*(?:[:：]\\s*(?:${QUOTED_TARGET_PATTERN}|${UNQUOTED_TARGET_PATTERN})|${QUOTED_TARGET_PATTERN}))`,
  "gi",
);

const NEGATION_PREFIX_RE =
  /(?:(?:不|别|勿|不要|不用|不需要|无需|不必|无须|切勿|莫)\s*(?:再\s*)?|(?:don['’]t|do\s+not|never)\s+)$/i;

const CHOICE_SUFFIX_RE =
  /^\s*(?:或|或者|还是|\/|\bor\b)\s*(?:[“"「『'‘`\[【(（]|取消|停止|终止|放弃|退出|暂停|算了|\b(?:cancel|stop|abort|quit|exit|skip)\b)/i;

function stripMarkdownWrappers(text: string): string {
  return text.replace(/\*\*/g, "").replace(/__/g, "").replace(/`/g, "");
}

function stripBoldAndUnderline(text: string): string {
  return text.replace(/\*\*/g, "").replace(/__/g, "");
}

function pickMeaningfulLines(normalizedText: string): string[] {
  const lines = normalizedText.split("\n");
  const result: string[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const rawLine = (lines[i] ?? "").trim();
    if (!rawLine || DIVIDER_LINE_RE.test(rawLine)) {
      continue;
    }
    const cleanedLine = stripBoldAndUnderline(rawLine).trim();
    if (!cleanedLine || DIVIDER_LINE_RE.test(cleanedLine)) {
      continue;
    }
    result.push(cleanedLine);
    if (result.length >= MAX_TAIL_MEANINGFUL_LINES) {
      break;
    }
  }
  return result;
}

function matchesReplyContinuePrompt(line: string): boolean {
  for (const match of line.matchAll(REPLY_CONTINUE_PROMPT_RE)) {
    const matchIndex = match.index ?? 0;
    const prefixStart = Math.max(0, matchIndex - 16);
    const precedingSlice = line.slice(prefixStart, matchIndex);
    if (NEGATION_PREFIX_RE.test(precedingSlice)) {
      continue;
    }
    const afterMatch = line.slice(matchIndex + match[0].length);
    if (CHOICE_SUFFIX_RE.test(afterMatch)) {
      continue;
    }
    return true;
  }
  return false;
}

export function matchAutoContinueReply(
  rawText: string,
): AutoContinueMatchResult {
  const normalized = rawText.replace(/\r\n?/g, "\n").trim();
  if (!normalized) {
    return { matched: false };
  }

  const cleanedWhole = stripMarkdownWrappers(normalized).trim();
  const exactCandidate = cleanedWhole.replace(EXACT_EDGE_STRIP_RE, "");
  if (exactCandidate === "继续") {
    return { matched: true, reason: "exact_continue" };
  }

  const meaningfulLines = pickMeaningfulLines(normalized);
  for (const line of meaningfulLines) {
    if (matchesReplyContinuePrompt(line)) {
      return { matched: true, reason: "reply_continue_prompt" };
    }
  }

  return { matched: false };
}

export function shouldAutoContinueReply(rawText: string): boolean {
  return matchAutoContinueReply(rawText).matched;
}
