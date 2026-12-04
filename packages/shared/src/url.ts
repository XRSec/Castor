export type GeminiRoute = "app" | "devmode" | "search" | "other";

export function isGeminiChatRoute(route: GeminiRoute): boolean {
  return route === "app" || route === "devmode";
}

export interface ParsedGeminiUrl {
  isGemini: boolean;
  accountIndex?: number;
  route: GeminiRoute;
  chatId?: string;
  canonicalUrl: string;
}

const GEMINI_ORIGIN = "https://gemini.google.com";
const GEMINI_HOSTNAME = "gemini.google.com";

/**
 * Parses a Gemini Web URL into structured route/account/chatId fields,
 * ignoring query string and hash when computing canonicalUrl.
 */
export function parseGeminiUrl(rawUrl: string): ParsedGeminiUrl {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      isGemini: false,
      route: "other",
      canonicalUrl: rawUrl,
    };
  }

  if (
    parsed.hostname !== GEMINI_HOSTNAME ||
    (parsed.protocol !== "https:" && parsed.protocol !== "http:")
  ) {
    return {
      isGemini: false,
      route: "other",
      canonicalUrl: rawUrl,
    };
  }

  const segments = parsed.pathname.split("/").filter((seg) => seg.length > 0);
  let accountIndex: number | undefined;
  let rest = segments;

  if (
    segments[0] === "u" &&
    segments[1] !== undefined &&
    /^\d+$/.test(segments[1])
  ) {
    accountIndex = Number.parseInt(segments[1], 10);
    rest = segments.slice(2);
  }

  const accountPrefix =
    accountIndex !== undefined ? `/u/${accountIndex}` : "";

  if (rest[0] === "app" || rest[0] === "devmode") {
    const route = rest[0];
    const chatId = rest[1] !== undefined && rest[1].length > 0 ? rest[1] : undefined;
    const canonicalUrl = `${GEMINI_ORIGIN}${accountPrefix}/${route}${chatId ? `/${chatId}` : ""}`;
    return {
      isGemini: true,
      ...(accountIndex !== undefined ? { accountIndex } : {}),
      route,
      ...(chatId !== undefined ? { chatId } : {}),
      canonicalUrl,
    };
  }

  if (rest[0] === "search") {
    const canonicalUrl = `${GEMINI_ORIGIN}${accountPrefix}/search`;
    return {
      isGemini: true,
      ...(accountIndex !== undefined ? { accountIndex } : {}),
      route: "search",
      canonicalUrl,
    };
  }

  const cleanPath =
    segments.length === 0 ? "/" : `/${segments.join("/")}`;
  return {
    isGemini: true,
    ...(accountIndex !== undefined ? { accountIndex } : {}),
    route: "other",
    canonicalUrl: `${GEMINI_ORIGIN}${cleanPath}`,
  };
}

export function buildGeminiAppUrl(options?: {
  chatId?: string;
  accountIndex?: number;
}): string {
  const prefix =
    options?.accountIndex !== undefined ? `/u/${options.accountIndex}` : "";
  const suffix =
    options?.chatId !== undefined && options.chatId.length > 0
      ? `/${encodeURIComponent(options.chatId)}`
      : "";
  return `${GEMINI_ORIGIN}${prefix}/app${suffix}`;
}

export function buildGeminiDevmodeUrl(options?: {
  chatId?: string;
  accountIndex?: number;
  hl?: string;
}): string {
  const prefix =
    options?.accountIndex !== undefined ? `/u/${options.accountIndex}` : "";
  const suffix =
    options?.chatId !== undefined && options.chatId.length > 0
      ? `/${encodeURIComponent(options.chatId)}`
      : "";
  const hl = options?.hl ?? "en";
  const base = `${GEMINI_ORIGIN}${prefix}/devmode${suffix}`;
  return hl === "" ? base : `${base}?hl=${encodeURIComponent(hl)}`;
}

export function buildGeminiSearchUrl(options?: {
  query?: string;
  accountIndex?: number;
}): string {
  const prefix =
    options?.accountIndex !== undefined ? `/u/${options.accountIndex}` : "";
  const base = `${GEMINI_ORIGIN}${prefix}/search`;
  if (options?.query !== undefined && options.query.length > 0) {
    return `${base}?q=${encodeURIComponent(options.query)}`;
  }
  return base;
}
