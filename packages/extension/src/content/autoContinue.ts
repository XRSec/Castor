export interface AutoContinueMatchResult {
  matched: boolean;
  reason?: "exact_continue" | "reply_continue_prompt";
}

const DIVIDER_LINE_RE = /^[-*_~=\s]+$/;

const EXACT_EDGE_STRIP_RE =
  /^[“”"「」『』'‘’\[\]【】()（）\s]+|[“”"「」『』'‘’\[\]【】()（）。.!！~～…\s]+$/g;

const REPLY_CONTINUE_PROMPT_RE =
  /(?:(?:请|可|可以|不妨|直接|只需|只需要|麻烦|帮我)\s*)?(?:回复(?:我)?|回我|回(?:一)?句|回个|发送(?:给?我)?|发(?:一)?句|发个|输入|敲(?:一)?句|敲个|回传|说(?:一声|一句)?|\b(?:reply(?:\s+to\s+me)?(?:\s+with)?|send|type))\s*(?:(?:一)?句|一个|个|一下)?\s*[:：]?\s*(?:[“"「『'‘`\[【]\s*继续\s*[”"」』'’`\]】]|继续(?=$|[\s，,。.;；:：!！?？(（\[【)）\]】]|(?:即可|以继续|(?:让我|帮我)?继续(?:执行|处理|生成|调用|操作|分析|完成|下一步)?|下一步|吧|后|就行|就好|就可以|to\s+continue)))/gi;

const NEGATION_PREFIX_RE =
  /(?:(?:不|别|勿|不要|不用|不需要|无需|不必|无须|切勿|莫)\s*(?:再\s*)?|(?:don't|do\s+not)\s+)$/i;

const CHOICE_SUFFIX_RE =
  /^\s*(?:或|或者|还是|\/|\bor\b)\s*(?:[“"「『'‘`\[【(（]|取消|停止|终止|放弃|退出|暂停|算了)/i;

const SHORT_PARENTHETICAL_LINE_RE =
  /^[（(\[【].+[）)\]】][。.!！~～…\s]*$/;

const SHORT_STATUS_LINE_RE =
  /^(?:(?:当前)?(?:进度|状态|阶段|步骤|轮次)|progress|status|step|stage|round)\s*[:：]?\s*\S+|^\d+\s*\/\s*\d+$/i;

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
    if (result.length >= 2) {
      break;
    }
  }
  return result;
}

function isShortParentheticalOrStatusLine(line: string): boolean {
  if (line.length > 40) {
    return false;
  }
  return SHORT_PARENTHETICAL_LINE_RE.test(line) || SHORT_STATUS_LINE_RE.test(line);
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
  const lastMeaningfulLine = meaningfulLines[0];
  if (lastMeaningfulLine && matchesReplyContinuePrompt(lastMeaningfulLine)) {
    return { matched: true, reason: "reply_continue_prompt" };
  }

  const secondLastMeaningfulLine = meaningfulLines[1];
  if (
    lastMeaningfulLine &&
    secondLastMeaningfulLine &&
    isShortParentheticalOrStatusLine(lastMeaningfulLine) &&
    matchesReplyContinuePrompt(secondLastMeaningfulLine)
  ) {
    return { matched: true, reason: "reply_continue_prompt" };
  }

  return { matched: false };
}

export function shouldAutoContinueReply(rawText: string): boolean {
  return matchAutoContinueReply(rawText).matched;
}
