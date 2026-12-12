const STATIC_ASSET_RE =
  /\.(?:js|mjs|cjs|css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|otf|map|wasm|mp4|webm|mp3)$/i;

const TELEMETRY_PATH_RE =
  /(?:^|\/)(?:log|logs|jserror|cspreport|csp_report|client_log|gen_204|telemetry|metrics)(?:\/|$)/i;

const BATCHEXECUTE_PATH_RE = /(?:^|\/)batchexecute(?:\/|$)/i;

const STREAM_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)BardFrontendService\/Stream[A-Za-z0-9_-]*(?:\/|$)/i,
  /(?:^|\/)StreamGenerate(?:\/|$)/i,
  /(?:^|\/|:)processSession(?:\/|$)/i,
  /(?:^|\/|:)(?:streamGenerateContent|generateContentStream|StreamChat)(?:\/|$)/i,
];

const GENERATE_CONTENT_PATH_RE = /(?:^|\/|:)generateContent(?:\/|$)/i;

interface ParsedNetworkUrl {
  hostname: string;
  pathname: string;
  altParam: string | null;
}

function parseNetworkUrl(rawUrl: string): ParsedNetworkUrl | null {
  if (typeof rawUrl !== "string") {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return null;
  }

  try {
    const parsed = new URL(trimmed, "https://gemini.google.com");
    return {
      hostname: parsed.hostname.toLowerCase(),
      pathname: parsed.pathname,
      altParam: parsed.searchParams.get("alt"),
    };
  } catch {
    const hashIdx = trimmed.indexOf("#");
    const noHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
    const queryIdx = noHash.indexOf("?");
    const pathname = queryIdx >= 0 ? noHash.slice(0, queryIdx) : noHash;
    const query = queryIdx >= 0 ? noHash.slice(queryIdx + 1) : "";
    const altMatch = /(?:^|&)alt=([^&]+)/i.exec(query);
    return {
      hostname: "",
      pathname,
      altParam: altMatch?.[1] ? decodeURIComponent(altMatch[1]) : null,
    };
  }
}

function isStaticOrTelemetry(parsed: ParsedNetworkUrl): boolean {
  if (STATIC_ASSET_RE.test(parsed.pathname)) {
    return true;
  }
  if (TELEMETRY_PATH_RE.test(parsed.pathname)) {
    return true;
  }
  if (
    parsed.hostname === "play.google.com" &&
    parsed.pathname.toLowerCase().startsWith("/log")
  ) {
    return true;
  }
  return false;
}

export function isBatchexecuteUrl(url: string): boolean {
  const parsed = parseNetworkUrl(url);
  if (!parsed || isStaticOrTelemetry(parsed)) {
    return false;
  }
  return BATCHEXECUTE_PATH_RE.test(parsed.pathname);
}

export function isGeminiStreamGenerateUrl(url: string): boolean {
  const parsed = parseNetworkUrl(url);
  if (!parsed || isStaticOrTelemetry(parsed)) {
    return false;
  }
  if (BATCHEXECUTE_PATH_RE.test(parsed.pathname)) {
    return false;
  }

  for (const pattern of STREAM_PATTERNS) {
    if (pattern.test(parsed.pathname)) {
      return true;
    }
  }

  if (
    GENERATE_CONTENT_PATH_RE.test(parsed.pathname) &&
    parsed.altParam?.toLowerCase() === "sse"
  ) {
    return true;
  }

  return false;
}

export function classifyGeminiNetworkUrl(url: string): {
  isStreamGenerate: boolean;
  isBatchexecute: boolean;
} {
  const isBatchexecute = isBatchexecuteUrl(url);
  return {
    isStreamGenerate: isBatchexecute ? false : isGeminiStreamGenerateUrl(url),
    isBatchexecute,
  };
}
