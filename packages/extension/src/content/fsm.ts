import {
  ACTION_BAR_STABLE_MS,
  AUTO_CONTINUE_PROMPT,
  MAX_AUTO_CONTINUE_ROUNDS,
  MAX_DISPATCH_RETRIES,
  NETWORK_ACK_TIMEOUT_MS,
  STREAM_STALL_WATCHDOG_MS,
  TurnState,
  parseGeminiUrl,
  type AutoApprovedToolLog,
  type EncodedAttachment,
  type PendingApprovalInfo,
  type TurnSnapshot,
  type TurnState as TurnStateType,
} from "@castor/shared";
import { extractLatestMarkdown, readPreviewText } from "../dom/extractor.js";
import { readActiveModel } from "../dom/modelSwitcher.js";
import {
  PROBE_SELECTORS,
  hasResponseFooterComplete,
  isVisibleElement,
  queryAllProbe,
  queryProbe,
} from "../dom/selectors.js";
import {
  CASTOR_ALLOW_UNLOAD_EVENT,
  type DetachedTurnContext,
  type StreamNetworkEventDetail,
} from "../shared/messages.js";
import {
  evaluateAndHandleApproval,
  extractApprovalInfo,
  getApprovalSignature,
} from "./approval.js";
import { shouldAutoContinueReply } from "./autoContinue.js";
import { dismissNoticeDialogsIfNeeded } from "./noticeDialog.js";

export type { DetachedTurnContext };

const TICK_INTERVAL_MS = 150;
const WATCHDOG_STORAGE_KEY = "castor:active_turn_watchdog";
const WATCHDOG_MAX_AGE_MS = 5 * 60 * 1000;
const RELOAD_HYDRATION_TIMEOUT_MS = 8000;
const RELOAD_HYDRATION_SETTLE_MS = 2000;
const RELOAD_ACTION_BAR_WAIT_MS = 1500;
const POLL_STEP_MS = 200;
const PASSIVE_PREVIEW_STABLE_MS = 1500;
const AUTO_CONTINUE_STOP_CLEAR_TIMEOUT_MS = 1000;
const AUTO_CONTINUE_STOP_CLEAR_STEP_MS = 50;
const AUTO_CONTINUE_INJECT_MAX_ATTEMPTS = 3;
const AUTO_CONTINUE_INJECT_RETRY_DELAY_MS = 120;

export interface PromptInjectorOptions {
  preserveDraft?: boolean;
  attachments?: EncodedAttachment[];
  model?: string;
}

export interface PromptInjectorResult {
  ok: boolean;
  error?: string;
  activeModel?: string;
  modelSwitched?: boolean;
  attachedCount?: number;
}

export type PromptInjector = (
  prompt: string,
  options?: PromptInjectorOptions,
) => Promise<PromptInjectorResult>;

export interface DispatchOptions {
  preserveReloadAttempted?: boolean;
  reconciledAfterReload?: boolean;
  autoApprovedTools?: AutoApprovedToolLog[];
  baselineTurnCount?: number;
  baselineUserQueryCount?: number;
  isAutoContinue?: boolean;
  preserveDraft?: boolean;
  attachments?: EncodedAttachment[];
  model?: string;
}

export interface ReconcileTimingOptions {
  hydrationTimeoutMs?: number;
  settleMs?: number;
  actionBarWaitMs?: number;
  pollIntervalMs?: number;
}

export interface TurnFsmControllerOptions {
  onDomActivity?: () => void;
  defaultInjector?: PromptInjector;
  onActiveTurnDetached?: (context: DetachedTurnContext) => void;
  onAutoContinueTriggered?: () => void;
  onReconcileProgress?: (phase: "started" | "progress" | "completed") => void;
}

interface WatchdogPersistedState {
  chatId: string;
  url: string;
  prompt: string;
  turnCountBefore: number;
  userQueryCountBefore: number;
  autoApprovedTools: AutoApprovedToolLog[];
  reloadAttempted: boolean;
  savedAt: number;
}

export type TurnStateListener = (
  snapshot: TurnSnapshot,
  previousState?: TurnStateType,
) => void;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getCurrentChatId(): string {
  const parsed = parseGeminiUrl(window.location.href);
  return parsed.chatId ?? "pending";
}

function getCanonicalUrlForChat(chatId: string): string {
  const parsed = parseGeminiUrl(window.location.href);
  if (parsed.chatId === chatId) {
    return parsed.canonicalUrl || window.location.href;
  }
  if (
    parsed.isGemini &&
    parsed.route !== "other" &&
    parsed.route !== "search"
  ) {
    const prefix =
      parsed.accountIndex !== undefined ? `/u/${parsed.accountIndex}` : "";
    return `https://gemini.google.com${prefix}/${parsed.route}${chatId !== "pending" ? `/${chatId}` : ""}`;
  }
  return chatId !== "pending"
    ? `https://gemini.google.com/app/${chatId}`
    : "https://gemini.google.com/app";
}

function normalizeCleanTitleCandidate(
  raw: string | null | undefined,
): string | undefined {
  if (!raw) {
    return undefined;
  }
  const cleaned = raw
    .replace(/\s*-\s*Google Gemini$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (
    !cleaned ||
    /^google gemini$/i.test(cleaned) ||
    /^new chat$/i.test(cleaned) ||
    /^新对话$/i.test(cleaned)
  ) {
    return undefined;
  }
  return cleaned;
}

export function getCleanPageTitle(chatId?: string): string | undefined {
  if (typeof document === "undefined") {
    return undefined;
  }
  const fromDocTitle = normalizeCleanTitleCandidate(document.title);
  if (fromDocTitle) {
    return fromDocTitle;
  }

  const headerTitleEl = document.querySelector(
    '[data-test-id="conversation-title"], .conversation-title, conversation-header .title',
  );
  const fromHeader = normalizeCleanTitleCandidate(
    headerTitleEl instanceof HTMLElement
      ? headerTitleEl.innerText
      : headerTitleEl?.textContent,
  );
  if (fromHeader) {
    return fromHeader;
  }

  const resolvedChatId =
    chatId && chatId !== "pending" ? chatId : getCurrentChatId();
  if (resolvedChatId && resolvedChatId !== "pending") {
    try {
      const escapedId =
        typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(resolvedChatId)
          : resolvedChatId.replace(/["\\]/g, "\\$&");
      const sidebarMatch = document.querySelector(
        `conversations-list a[href*="/${escapedId}"], nav a[href*="/${escapedId}"], aside a[href*="/${escapedId}"]`,
      );
      const fromSidebar = normalizeCleanTitleCandidate(
        sidebarMatch instanceof HTMLElement
          ? sidebarMatch.innerText
          : sidebarMatch?.textContent,
      );
      if (fromSidebar) {
        return fromSidebar;
      }
    } catch {
      // Ignore selector errors on unusual chatIds.
    }
  }

  return undefined;
}

function hasActionBarWithCopyOnLatestResponse(): boolean {
  const responses = queryAllProbe("modelResponses");
  const latest = responses.elements[responses.elements.length - 1];
  if (!latest) {
    return false;
  }

  const actionBar = queryProbe("responseActionBar", latest, {
    visibleOnly: true,
  }).element;
  if (actionBar) {
    const copyBtn = queryProbe("copyButton", actionBar, {
      visibleOnly: true,
    }).element;
    if (copyBtn) {
      return true;
    }
  }

  const directCopy = queryProbe("copyButton", latest, {
    visibleOnly: true,
  }).element;
  if (directCopy) {
    return true;
  }

  const parent = latest.parentElement;
  if (parent) {
    const siblingBar = queryProbe("responseActionBar", parent, {
      visibleOnly: true,
    }).element;
    if (siblingBar) {
      const siblingCopy = queryProbe("copyButton", siblingBar, {
        visibleOnly: true,
      }).element;
      if (siblingCopy) {
        return true;
      }
    }
  }

  return false;
}

function isLatestResponseActionBarOrFooterReady(): boolean {
  if (hasActionBarWithCopyOnLatestResponse()) {
    return true;
  }
  const responses = queryAllProbe("modelResponses");
  const latest = responses.elements[responses.elements.length - 1];
  return Boolean(latest && hasResponseFooterComplete(latest));
}

function detectStreamingIndicator(acknowledgedStaleNodes: WeakSet<Element>): {
  element: Element | null;
  onlyAriaBusy: boolean;
  ariaBusyElements: Element[];
} {
  const strategies = PROBE_SELECTORS.streamingIndicator;
  let ariaBusyElements: Element[] = [];

  for (const strategy of strategies) {
    let matches: Element[] = [];
    try {
      matches = Array.from(document.querySelectorAll(strategy)).filter(
        isVisibleElement,
      );
    } catch {
      continue;
    }
    if (strategy === 'model-response .markdown[aria-busy="true"]') {
      ariaBusyElements = matches.filter(
        (el) => !acknowledgedStaleNodes.has(el),
      );
      continue;
    }
    if (matches.length === 0) {
      continue;
    }
    return {
      element: matches[0] ?? null,
      onlyAriaBusy: false,
      ariaBusyElements: [],
    };
  }

  if (ariaBusyElements.length > 0) {
    return {
      element: ariaBusyElements[0] ?? null,
      onlyAriaBusy: true,
      ariaBusyElements,
    };
  }

  return {
    element: null,
    onlyAriaBusy: false,
    ariaBusyElements: [],
  };
}

export class TurnFsmController {
  private state: TurnStateType = TurnState.IDLE;
  private turnActive = false;
  private sawActivePhase = false;
  private turnCountBefore = 0;
  private userQueryCountBefore = 0;
  private baselineResponseCount = 0;
  private baselinePreviewText = "";
  private activePrompt = "";
  private dispatchAttempt: number | undefined = undefined;
  private reconciledAfterReload: boolean | undefined = undefined;
  private reloadAttempted = false;
  private extractedMarkdown: string | undefined = undefined;
  private actionBarStableSince: number | null = null;
  private pendingApproval: PendingApprovalInfo | undefined = undefined;
  private autoApprovedTools: AutoApprovedToolLog[] = [];
  private error: string | undefined = undefined;
  private updatedAt: number = Date.now();
  private evaluatedSignatures = new Map<
    string,
    "evaluating" | "needs_human" | "allowed"
  >();
  private observer: MutationObserver | null = null;
  private intervalId: ReturnType<typeof setInterval> | null = null;
  private tickScheduled = false;

  private dispatchGeneration = 0;
  private ackReceivedForTurn = false;
  private attemptAckSeen = false;
  private attemptStreamErrorSeen = false;
  private networkStreamEofSeen = false;
  private locallyDispatchedTurn = false;
  private lastPreviewText = "";
  private lastPreviewChangedAt: number = Date.now();
  private acknowledgedStaleAriaBusyNodes = new WeakSet<Element>();
  private attemptWaitResolver: ((acked: boolean) => void) | null = null;
  private stallWatchdogTimer: ReturnType<typeof setTimeout> | null = null;

  private autoContinueCount = 0;
  private autoContinueInFlight = false;
  private awaitingPreInjectStopClear = false;
  private isCastorManagedPrompt = false;
  private defaultInjector?: PromptInjector;
  private lastInjector?: PromptInjector;

  private lockRelease: (() => void) | null = null;
  private lockPending = false;

  private lastObservedChatId: string = getCurrentChatId();
  private expectedChatId: string | null = null;
  private expectedUrl: string | null = null;
  private internalReloadPending = false;

  private readonly onStateChange: TurnStateListener;
  private readonly onDomActivity?: () => void;
  private readonly onActiveTurnDetached?: (context: DetachedTurnContext) => void;
  private readonly onAutoContinueTriggered?: () => void;
  private readonly onReconcileProgress?: (
    phase: "started" | "progress" | "completed",
  ) => void;

  constructor(
    onStateChange: TurnStateListener,
    onDomActivityOrOptions?: (() => void) | TurnFsmControllerOptions,
    options?: TurnFsmControllerOptions,
  ) {
    this.onStateChange = onStateChange;
    if (typeof onDomActivityOrOptions === "function") {
      this.onDomActivity = onDomActivityOrOptions;
      this.defaultInjector = options?.defaultInjector;
      this.onActiveTurnDetached = options?.onActiveTurnDetached;
      this.onAutoContinueTriggered = options?.onAutoContinueTriggered;
      this.onReconcileProgress = options?.onReconcileProgress;
    } else if (onDomActivityOrOptions) {
      this.onDomActivity = onDomActivityOrOptions.onDomActivity;
      this.defaultInjector = onDomActivityOrOptions.defaultInjector;
      this.onActiveTurnDetached = onDomActivityOrOptions.onActiveTurnDetached;
      this.onAutoContinueTriggered =
        onDomActivityOrOptions.onAutoContinueTriggered;
      this.onReconcileProgress = onDomActivityOrOptions.onReconcileProgress;
    }
  }

  start(): void {
    if (this.observer) {
      return;
    }

    const root = document.body ?? document.documentElement;
    this.observer = new MutationObserver(() => {
      this.onDomActivity?.();
      this.scheduleTick();
    });
    this.observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    });

    this.intervalId = setInterval(() => {
      this.onDomActivity?.();
      this.evaluateTick();
    }, TICK_INTERVAL_MS);

    this.evaluateTick();
  }

  handleChatSwitch(nextChatId?: string): void {
    const resolved = nextChatId ?? getCurrentChatId();

    if (!this.turnActive) {
      if (resolved !== this.lastObservedChatId) {
        this.lastObservedChatId = resolved;
        this.expectedChatId = null;
        this.expectedUrl = null;
        this.evaluatedSignatures.clear();
        this.pendingApproval = undefined;
        this.error = undefined;
        this.autoApprovedTools = [];
        this.extractedMarkdown = undefined;
        this.actionBarStableSince = null;
        this.autoContinueCount = 0;
        this.autoContinueInFlight = false;
        this.awaitingPreInjectStopClear = false;
        this.isCastorManagedPrompt = false;
        this.internalReloadPending = false;
        this.networkStreamEofSeen = false;
        this.locallyDispatchedTurn = false;
        this.lastPreviewText = readPreviewText();
        this.lastPreviewChangedAt = Date.now();
        this.acknowledgedStaleAriaBusyNodes = new WeakSet<Element>();
        this.updatedAt = Date.now();
        if (this.state !== TurnState.IDLE) {
          this.transitionTo(TurnState.IDLE);
        }
      }
      this.evaluateTick();
      return;
    }

    // Active turn: check if we were waiting on a pending chatId assignment.
    if (!this.expectedChatId || this.expectedChatId === "pending") {
      if (resolved !== "pending") {
        this.expectedChatId = resolved;
        this.expectedUrl = getCanonicalUrlForChat(resolved);
        this.lastObservedChatId = resolved;
        this.evaluateTick();
      } else {
        this.lastObservedChatId = "pending";
      }
      return;
    }

    if (resolved === this.expectedChatId) {
      this.lastObservedChatId = resolved;
      return;
    }

    // Mid-turn drift detected (A -> B or A -> pending).
    const originChatId = this.expectedChatId;
    const originUrl =
      this.expectedUrl ?? `https://gemini.google.com/app/${originChatId}`;
    const prevState = this.state;
    const committedBeforeSwitch =
      this.ackReceivedForTurn || this.attemptAckSeen || this.sawActivePhase;
    const detachedContext: DetachedTurnContext = {
      chatId: originChatId,
      url: originUrl,
      turnCountBefore: this.turnCountBefore,
      userQueryCountBefore: this.userQueryCountBefore,
      autoApprovedTools: [...this.autoApprovedTools],
    };

    this.dispatchGeneration += 1;
    this.resolveAttemptWaiter(false);
    this.clearWatchdogTimers();
    this.clearPersistedWatchdogState();
    this.releaseActiveLock();

    this.resetLocalStateForChat(resolved);

    if (!committedBeforeSwitch) {
      const errorSnapshot: TurnSnapshot = {
        chatId: originChatId,
        url: originUrl,
        state: TurnState.ERROR,
        previewText: "",
        autoApprovedTools: detachedContext.autoApprovedTools,
        error: `Navigated away from chat ${originChatId} before StreamGenerate ACK`,
        updatedAt: Date.now(),
      };
      this.onStateChange(errorSnapshot, prevState);
    } else {
      this.onActiveTurnDetached?.(detachedContext);
    }
  }

  private resetLocalStateForChat(resolvedChatId: string): void {
    this.state = TurnState.IDLE;
    this.turnActive = false;
    this.sawActivePhase = false;
    this.expectedChatId = null;
    this.expectedUrl = null;
    this.lastObservedChatId = resolvedChatId;
    this.turnCountBefore = 0;
    this.userQueryCountBefore = 0;
    this.baselineResponseCount = 0;
    this.baselinePreviewText = "";
    this.activePrompt = "";
    this.dispatchAttempt = undefined;
    this.reconciledAfterReload = undefined;
    this.reloadAttempted = false;
    this.ackReceivedForTurn = false;
    this.attemptAckSeen = false;
    this.attemptStreamErrorSeen = false;
    this.networkStreamEofSeen = false;
    this.locallyDispatchedTurn = false;
    this.lastPreviewText = readPreviewText();
    this.lastPreviewChangedAt = Date.now();
    this.acknowledgedStaleAriaBusyNodes = new WeakSet<Element>();
    this.extractedMarkdown = undefined;
    this.actionBarStableSince = null;
    this.pendingApproval = undefined;
    this.autoApprovedTools = [];
    this.error = undefined;
    this.evaluatedSignatures.clear();
    this.autoContinueCount = 0;
    this.autoContinueInFlight = false;
    this.awaitingPreInjectStopClear = false;
    this.isCastorManagedPrompt = false;
    this.internalReloadPending = false;
    this.updatedAt = Date.now();
  }

  private anchorExpectedChatFromCurrentUrl(): void {
    const parsed = parseGeminiUrl(window.location.href);
    this.expectedChatId = parsed.chatId ?? "pending";
    this.expectedUrl = parsed.canonicalUrl || window.location.href;
    this.lastObservedChatId = this.expectedChatId;
  }

  private checkDriftDuringTurn(): boolean {
    if (!this.turnActive) {
      return false;
    }
    const liveChatId = getCurrentChatId();
    if (!this.expectedChatId || this.expectedChatId === "pending") {
      if (liveChatId !== "pending") {
        this.expectedChatId = liveChatId;
        this.expectedUrl = getCanonicalUrlForChat(liveChatId);
        this.lastObservedChatId = liveChatId;
      }
      return false;
    }
    if (liveChatId !== this.expectedChatId) {
      this.handleChatSwitch(liveChatId);
      return true;
    }
    return false;
  }

  stop(): void {
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    if (this.intervalId !== null) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    this.autoContinueCount = 0;
    this.autoContinueInFlight = false;
    this.awaitingPreInjectStopClear = false;
    this.isCastorManagedPrompt = false;
    this.clearWatchdogTimers();
    this.resolveAttemptWaiter(false);
    this.releaseActiveLock();
  }

  isBusy(): boolean {
    return this.state !== TurnState.IDLE && this.state !== TurnState.ERROR;
  }

  isInternalReloadPending(): boolean {
    return this.internalReloadPending;
  }

  notifyTurnStarted(): void {
    const count = queryAllProbe("modelResponses").count;
    const currentPreview = readPreviewText();
    this.anchorExpectedChatFromCurrentUrl();
    this.turnCountBefore = count;
    this.userQueryCountBefore = queryAllProbe("userQueries").count;
    this.baselineResponseCount = count;
    this.baselinePreviewText = currentPreview;
    this.lastPreviewText = currentPreview;
    this.lastPreviewChangedAt = Date.now();
    this.networkStreamEofSeen = false;
    this.locallyDispatchedTurn = false;
    this.acknowledgedStaleAriaBusyNodes = new WeakSet<Element>();
    this.activePrompt = "";
    this.isCastorManagedPrompt = false;
    this.dispatchAttempt = undefined;
    this.reconciledAfterReload = undefined;
    this.reloadAttempted = false;
    this.internalReloadPending = false;
    this.autoContinueCount = 0;
    this.autoContinueInFlight = false;
    this.awaitingPreInjectStopClear = false;
    this.turnActive = true;
    this.sawActivePhase = false;
    this.actionBarStableSince = null;
    this.pendingApproval = undefined;
    this.autoApprovedTools = [];
    this.extractedMarkdown = undefined;
    this.error = undefined;
    this.evaluatedSignatures.clear();
    this.transitionTo(TurnState.STREAMING);
  }

  async dispatchPromptWithAck(
    prompt: string,
    injector: PromptInjector,
    options?: DispatchOptions,
  ): Promise<PromptInjectorResult> {
    const gen = ++this.dispatchGeneration;
    const currentResponses = queryAllProbe("modelResponses").count;
    const currentUserQueries = queryAllProbe("userQueries").count;

    this.anchorExpectedChatFromCurrentUrl();
    this.lastInjector = injector;
    this.isCastorManagedPrompt = true;
    this.internalReloadPending = false;
    this.turnCountBefore = options?.baselineTurnCount ?? currentResponses;
    this.userQueryCountBefore =
      options?.baselineUserQueryCount ?? currentUserQueries;
    const currentPreview = readPreviewText();
    this.baselineResponseCount = this.turnCountBefore;
    this.baselinePreviewText = currentPreview;
    this.lastPreviewText = currentPreview;
    this.lastPreviewChangedAt = Date.now();
    this.networkStreamEofSeen = false;
    this.locallyDispatchedTurn = true;
    this.acknowledgedStaleAriaBusyNodes = new WeakSet<Element>();
    this.activePrompt = prompt;
    this.dispatchAttempt = 1;
    this.reconciledAfterReload = options?.reconciledAfterReload
      ? true
      : undefined;
    this.reloadAttempted = options?.preserveReloadAttempted ?? false;
    this.extractedMarkdown = undefined;
    this.awaitingPreInjectStopClear = false;
    this.turnActive = true;
    this.sawActivePhase = false;
    this.actionBarStableSince = null;
    this.pendingApproval = undefined;
    if (!options?.isAutoContinue) {
      this.autoContinueCount = 0;
      this.autoContinueInFlight = false;
      this.autoApprovedTools = options?.autoApprovedTools
        ? [...options.autoApprovedTools]
        : [];
    }
    this.error = undefined;
    this.evaluatedSignatures.clear();
    this.clearWatchdogTimers();
    this.ackReceivedForTurn = false;
    this.attemptAckSeen = false;
    this.attemptStreamErrorSeen = false;
    this.resolveAttemptWaiter(false);

    this.transitionTo(TurnState.DISPATCHING);

    const firstInjectorOptions: PromptInjectorOptions | undefined =
      options?.preserveDraft || options?.attachments || options?.model
        ? {
            ...(options.preserveDraft ? { preserveDraft: true } : {}),
            ...(options.attachments
              ? { attachments: options.attachments }
              : {}),
            ...(options.model ? { model: options.model } : {}),
          }
        : undefined;
    const retryInjectorOptions: PromptInjectorOptions | undefined =
      options?.preserveDraft ? { preserveDraft: true } : undefined;

    if (options?.isAutoContinue) {
      this.awaitingPreInjectStopClear = true;
      let stopWaitStatus: "ok" | "superseded" | "drifted" = "ok";
      try {
        stopWaitStatus = await this.waitForStopButtonToClear(
          gen,
          AUTO_CONTINUE_STOP_CLEAR_TIMEOUT_MS,
        );
      } finally {
        this.awaitingPreInjectStopClear = false;
      }
      if (stopWaitStatus === "superseded") {
        return { ok: false, error: "Dispatch superseded" };
      }
      if (stopWaitStatus === "drifted") {
        return {
          ok: false,
          error: "Navigated away from chat during prompt injection",
        };
      }
    }

    const injectOutcome = await this.invokeInjectorWithAutoContinueRetries(
      gen,
      prompt,
      injector,
      firstInjectorOptions,
      Boolean(options?.isAutoContinue),
    );
    if (injectOutcome.aborted === "superseded") {
      return { ok: false, error: "Dispatch superseded" };
    }
    if (injectOutcome.aborted === "drifted") {
      return {
        ok: false,
        error: "Navigated away from chat during prompt injection",
      };
    }

    const firstResult = injectOutcome.result;

    if (
      !firstResult.ok &&
      !this.attemptAckSeen &&
      !this.hasStrongActiveDomSignal() &&
      !this.isTurnAlreadyCommittedInDom()
    ) {
      this.turnActive = false;
      this.sawActivePhase = false;
      this.clearWatchdogTimers();
      this.clearPersistedWatchdogState();
      this.error = firstResult.error ?? "Failed to inject and send prompt";
      this.transitionTo(TurnState.ERROR);
      return {
        ok: false,
        error: this.error,
        ...(firstResult.activeModel !== undefined
          ? { activeModel: firstResult.activeModel }
          : {}),
        ...(firstResult.modelSwitched !== undefined
          ? { modelSwitched: firstResult.modelSwitched }
          : {}),
      };
    }

    void this.runDispatchRetryLoop(gen, prompt, injector, retryInjectorOptions);
    return {
      ok: true,
      ...(firstResult.activeModel !== undefined
        ? { activeModel: firstResult.activeModel }
        : {}),
      ...(firstResult.modelSwitched !== undefined
        ? { modelSwitched: firstResult.modelSwitched }
        : {}),
      ...(firstResult.attachedCount !== undefined
        ? { attachedCount: firstResult.attachedCount }
        : {}),
    };
  }

  private async waitForStopButtonToClear(
    gen: number,
    timeoutMs: number,
  ): Promise<"ok" | "superseded" | "drifted"> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (gen !== this.dispatchGeneration || !this.turnActive) {
        return "superseded";
      }
      if (this.checkDriftDuringTurn()) {
        return "drifted";
      }
      if (!queryProbe("stopButton", document, { visibleOnly: true }).element) {
        return "ok";
      }
      await sleep(AUTO_CONTINUE_STOP_CLEAR_STEP_MS);
    }
    if (gen !== this.dispatchGeneration || !this.turnActive) {
      return "superseded";
    }
    if (this.checkDriftDuringTurn()) {
      return "drifted";
    }
    return "ok";
  }

  private async invokeInjectorWithAutoContinueRetries(
    gen: number,
    prompt: string,
    injector: PromptInjector,
    injectorOptions: PromptInjectorOptions | undefined,
    isAutoContinue: boolean,
  ): Promise<{
    result: PromptInjectorResult;
    aborted?: "superseded" | "drifted";
  }> {
    const maxAttempts = isAutoContinue ? AUTO_CONTINUE_INJECT_MAX_ATTEMPTS : 1;
    let lastResult: PromptInjectorResult = {
      ok: false,
      error: "Failed to inject and send prompt",
    };

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (gen !== this.dispatchGeneration || !this.turnActive) {
        return { result: lastResult, aborted: "superseded" };
      }
      if (this.checkDriftDuringTurn()) {
        return { result: lastResult, aborted: "drifted" };
      }

      try {
        lastResult = injectorOptions
          ? await injector(prompt, injectorOptions)
          : await injector(prompt);
      } catch (err) {
        lastResult = {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      if (gen !== this.dispatchGeneration || !this.turnActive) {
        return { result: lastResult, aborted: "superseded" };
      }
      if (this.checkDriftDuringTurn()) {
        return { result: lastResult, aborted: "drifted" };
      }

      if (
        lastResult.ok ||
        this.attemptAckSeen ||
        this.hasStrongActiveDomSignal() ||
        this.isTurnAlreadyCommittedInDom()
      ) {
        return { result: lastResult };
      }

      if (attempt < maxAttempts) {
        await sleep(AUTO_CONTINUE_INJECT_RETRY_DELAY_MS);
      }
    }

    return { result: lastResult };
  }

  handleNetworkEvent(detail: StreamNetworkEventDetail): void {
    if (!this.turnActive || this.checkDriftDuringTurn()) {
      return;
    }

    switch (detail.phase) {
      case "request_start": {
        this.networkStreamEofSeen = false;
        this.disarmStallWatchdog();
        break;
      }

      case "ttfb_200": {
        this.attemptAckSeen = true;
        this.ackReceivedForTurn = true;
        this.networkStreamEofSeen = false;
        this.disarmStallWatchdog();
        if (this.state === TurnState.DISPATCHING) {
          this.transitionTo(TurnState.STREAMING);
        }
        this.resolveAttemptWaiter(true);
        break;
      }

      case "stream_eof": {
        this.networkStreamEofSeen = true;
        if (!this.attemptAckSeen) {
          this.attemptAckSeen = true;
          this.ackReceivedForTurn = true;
          if (this.state === TurnState.DISPATCHING) {
            this.transitionTo(TurnState.STREAMING);
          }
          this.resolveAttemptWaiter(true);
        }
        this.armStallWatchdog();
        this.scheduleTick();
        break;
      }

      case "stream_error": {
        if (!this.attemptAckSeen && this.state === TurnState.DISPATCHING) {
          this.attemptStreamErrorSeen = true;
          this.resolveAttemptWaiter(false);
        } else {
          this.armStallWatchdog();
        }
        break;
      }
    }
  }

  async reconcileAfterReloadIfNeeded(injector: PromptInjector): Promise<void> {
    const saved = this.consumePersistedWatchdogState();
    if (!saved) {
      return;
    }
    if (Date.now() - saved.savedAt > WATCHDOG_MAX_AGE_MS) {
      return;
    }

    const currentParsed = parseGeminiUrl(window.location.href);
    if (
      saved.chatId !== "pending" &&
      currentParsed.chatId &&
      currentParsed.chatId !== saved.chatId
    ) {
      return;
    }

    const gen = ++this.dispatchGeneration;
    this.lastInjector = injector;
    this.isCastorManagedPrompt = true;
    this.internalReloadPending = false;
    this.expectedChatId = saved.chatId;
    this.expectedUrl = saved.url;
    this.lastObservedChatId = saved.chatId;
    this.turnCountBefore = saved.turnCountBefore;
    this.userQueryCountBefore = saved.userQueryCountBefore;
    this.baselineResponseCount = saved.turnCountBefore;
    this.baselinePreviewText = "";
    this.lastPreviewText = readPreviewText();
    this.lastPreviewChangedAt = Date.now();
    this.networkStreamEofSeen = false;
    this.locallyDispatchedTurn = false;
    this.acknowledgedStaleAriaBusyNodes = new WeakSet<Element>();
    this.activePrompt = saved.prompt;
    this.autoApprovedTools = [...saved.autoApprovedTools];
    this.reloadAttempted = true;
    this.reconciledAfterReload = true;
    this.extractedMarkdown = undefined;
    this.autoContinueCount = 0;
    this.autoContinueInFlight = false;
    this.awaitingPreInjectStopClear = false;
    this.turnActive = true;
    this.sawActivePhase = false;
    this.error = undefined;

    // Enter STREAMING so Web Lock stays held and terminal IDLE/ERROR transition emits an event.
    this.transitionTo(TurnState.STREAMING);

    await this.runReconciliationCore({
      gen,
      chatId: saved.chatId,
      turnCountBefore: saved.turnCountBefore,
      userQueryCountBefore: saved.userQueryCountBefore,
      autoApprovedTools: saved.autoApprovedTools,
      allowResend: true,
      prompt: saved.prompt,
      injector,
    });
  }

  async reconcileDetachedTurn(
    context: DetachedTurnContext,
    options?: ReconcileTimingOptions,
  ): Promise<void> {
    const currentParsed = parseGeminiUrl(window.location.href);
    if (currentParsed.chatId !== context.chatId) {
      const mismatchSnapshot: TurnSnapshot = {
        chatId: context.chatId,
        url: context.url,
        state: TurnState.ERROR,
        previewText: "",
        autoApprovedTools: [...context.autoApprovedTools],
        error: `Detached turn recovery URL (${currentParsed.chatId ?? "pending"}) does not match expected chat ${context.chatId}`,
        updatedAt: Date.now(),
      };
      this.onStateChange(mismatchSnapshot, this.state);
      return;
    }

    const gen = ++this.dispatchGeneration;
    this.isCastorManagedPrompt = false;
    this.internalReloadPending = false;
    this.expectedChatId = context.chatId;
    this.expectedUrl = context.url;
    this.lastObservedChatId = context.chatId;
    this.turnCountBefore = context.turnCountBefore;
    this.userQueryCountBefore = context.userQueryCountBefore;
    this.baselineResponseCount = context.turnCountBefore;
    this.baselinePreviewText = "";
    this.lastPreviewText = readPreviewText();
    this.lastPreviewChangedAt = Date.now();
    this.networkStreamEofSeen = false;
    this.locallyDispatchedTurn = false;
    this.acknowledgedStaleAriaBusyNodes = new WeakSet<Element>();
    this.activePrompt = "";
    this.dispatchAttempt = undefined;
    this.reconciledAfterReload = undefined;
    this.reloadAttempted = true;
    this.autoApprovedTools = [...context.autoApprovedTools];
    this.extractedMarkdown = undefined;
    this.ackReceivedForTurn = true;
    this.attemptAckSeen = true;
    this.attemptStreamErrorSeen = false;
    this.turnActive = true;
    this.sawActivePhase = false;
    this.actionBarStableSince = null;
    this.pendingApproval = undefined;
    this.autoContinueCount = 0;
    this.autoContinueInFlight = false;
    this.awaitingPreInjectStopClear = false;
    this.error = undefined;

    // Enter STREAMING so Web Lock stays held and terminal IDLE/ERROR transition emits an event.
    this.transitionTo(TurnState.STREAMING);

    await this.runReconciliationCore({
      gen,
      chatId: context.chatId,
      turnCountBefore: context.turnCountBefore,
      userQueryCountBefore: context.userQueryCountBefore,
      autoApprovedTools: context.autoApprovedTools,
      allowResend: false,
      timings: options,
    });
  }

  private async runReconciliationCore(params: {
    gen: number;
    chatId: string;
    turnCountBefore: number;
    userQueryCountBefore: number;
    autoApprovedTools: AutoApprovedToolLog[];
    allowResend: boolean;
    prompt?: string;
    injector?: PromptInjector;
    timings?: ReconcileTimingOptions;
  }): Promise<void> {
    const hydrationTimeoutMs =
      params.timings?.hydrationTimeoutMs ?? RELOAD_HYDRATION_TIMEOUT_MS;
    const settleMs = params.timings?.settleMs ?? RELOAD_HYDRATION_SETTLE_MS;
    const actionBarWaitMs =
      params.timings?.actionBarWaitMs ?? RELOAD_ACTION_BAR_WAIT_MS;
    const pollIntervalMs = params.timings?.pollIntervalMs ?? POLL_STEP_MS;

    const deadline = Date.now() + hydrationTimeoutMs;
    let editorReadySince: number | null = null;
    this.onReconcileProgress?.("started");

    try {
      while (Date.now() <= deadline) {
        if (params.gen !== this.dispatchGeneration || !this.turnActive) {
          return;
        }

        if (this.hasStrongActiveDomSignal()) {
          this.onReconcileProgress?.("progress");
          this.sawActivePhase = true;
          this.evaluateTick();
          return;
        }

        const responseCount = queryAllProbe("modelResponses").count;
        if (responseCount >= params.turnCountBefore + 1) {
          this.onReconcileProgress?.("progress");
          // Response snapshot loaded! Check if it's still active or ready for Markdown extraction.
          const barDeadline = Date.now() + actionBarWaitMs;
          while (Date.now() <= barDeadline) {
            if (params.gen !== this.dispatchGeneration || !this.turnActive) {
              return;
            }
            if (this.hasStrongActiveDomSignal()) {
              // Turn is actively streaming or awaiting tool/approval after reload/detach.
              this.onReconcileProgress?.("progress");
              this.sawActivePhase = true;
              this.evaluateTick();
              return;
            }
            if (isLatestResponseActionBarOrFooterReady()) {
              break;
            }
            await sleep(pollIntervalMs);
          }

          if (params.gen !== this.dispatchGeneration || !this.turnActive) {
            return;
          }
          if (this.hasStrongActiveDomSignal()) {
            this.onReconcileProgress?.("progress");
            this.sawActivePhase = true;
            this.evaluateTick();
            return;
          }

          const extracted = await extractLatestMarkdown();
          if (params.gen !== this.dispatchGeneration || !this.turnActive) {
            return;
          }
          if (
            await this.tryAutoContinueAfterReconcile(
              extracted.markdown,
              params.injector,
            )
          ) {
            return;
          }
          this.extractedMarkdown = extracted.markdown;
          this.turnActive = false;
          this.sawActivePhase = false;
          this.actionBarStableSince = null;
          this.pendingApproval = undefined;
          this.error = undefined;
          this.transitionTo(TurnState.IDLE);
          return;
        }

        const editorReady = Boolean(
          queryProbe("inputEditor", document, { visibleOnly: true }).element,
        );
        const userQueryCount = queryAllProbe("userQueries").count;
        const historyLikelyLoaded =
          params.turnCountBefore === 0 ||
          responseCount >= params.turnCountBefore ||
          userQueryCount >= params.userQueryCountBefore;

        if (editorReady && historyLikelyLoaded) {
          if (editorReadySince === null) {
            editorReadySince = Date.now();
          }
          if (Date.now() - editorReadySince >= settleMs) {
            break;
          }
        }

        await sleep(pollIntervalMs);
      }

      if (params.gen !== this.dispatchGeneration || !this.turnActive) {
        return;
      }

      if (this.hasStrongActiveDomSignal()) {
        this.onReconcileProgress?.("progress");
        this.sawActivePhase = true;
        this.evaluateTick();
        return;
      }

      const finalResponses = queryAllProbe("modelResponses").count;
      if (finalResponses >= params.turnCountBefore + 1) {
        this.onReconcileProgress?.("progress");
        const extracted = await extractLatestMarkdown();
        if (params.gen !== this.dispatchGeneration || !this.turnActive) {
          return;
        }
        if (
          await this.tryAutoContinueAfterReconcile(
            extracted.markdown,
            params.injector,
          )
        ) {
          return;
        }
        this.extractedMarkdown = extracted.markdown;
        this.turnActive = false;
        this.sawActivePhase = false;
        this.actionBarStableSince = null;
        this.pendingApproval = undefined;
        this.error = undefined;
        this.transitionTo(TurnState.IDLE);
        return;
      }

      if (params.allowResend && params.injector && params.prompt !== undefined) {
        const finalUserQueries = queryAllProbe("userQueries").count;
        if (finalUserQueries <= params.userQueryCountBefore) {
          // Even the user prompt never persisted on server; resend idempotently once.
          await this.dispatchPromptWithAck(params.prompt, params.injector, {
            preserveReloadAttempted: true,
            reconciledAfterReload: true,
            autoApprovedTools: params.autoApprovedTools,
            baselineTurnCount: params.turnCountBefore,
            baselineUserQueryCount: params.userQueryCountBefore,
          });
          return;
        }

        // Prompt persisted in history, but model response is missing; fail cleanly without duplicating prompt.
        this.turnActive = false;
        this.sawActivePhase = false;
        this.error =
          "Prompt persisted in chat history after reload without a model response";
        this.transitionTo(TurnState.ERROR);
        return;
      }

      // Detached reconciliation never resends the prompt.
      this.turnActive = false;
      this.sawActivePhase = false;
      this.actionBarStableSince = null;
      this.pendingApproval = undefined;
      this.error = `Detached turn for chat ${params.chatId} did not produce a new response`;
      this.transitionTo(TurnState.ERROR);
    } finally {
      this.onReconcileProgress?.("completed");
    }
  }

  private async tryAutoContinueAfterReconcile(
    extractedMarkdown: string,
    paramInjector?: PromptInjector,
  ): Promise<boolean> {
    const candidateText = extractedMarkdown || readPreviewText();
    const injector = paramInjector ?? this.defaultInjector ?? this.lastInjector;
    if (
      !injector ||
      this.autoContinueInFlight ||
      this.autoContinueCount >= MAX_AUTO_CONTINUE_ROUNDS ||
      !shouldAutoContinueReply(candidateText)
    ) {
      return false;
    }

    this.extractedMarkdown = extractedMarkdown;
    this.autoContinueCount += 1;
    this.autoContinueInFlight = true;
    this.actionBarStableSince = null;
    this.sawActivePhase = false;
    console.log(
      `[Castor][FSM] Auto-continue triggered (${this.autoContinueCount}/${MAX_AUTO_CONTINUE_ROUNDS})`,
    );
    this.onAutoContinueTriggered?.();
    try {
      await this.dispatchPromptWithAck(AUTO_CONTINUE_PROMPT, injector, {
        isAutoContinue: true,
        preserveDraft: true,
      });
    } finally {
      this.autoContinueInFlight = false;
    }
    return true;
  }

  getSnapshot(): TurnSnapshot {
    const parsed = parseGeminiUrl(window.location.href);
    if (this.turnActive && this.expectedChatId === "pending" && parsed.chatId) {
      this.expectedChatId = parsed.chatId;
      this.expectedUrl = parsed.canonicalUrl || window.location.href;
      this.lastObservedChatId = parsed.chatId;
    }

    const pinnedChatId =
      this.expectedChatId && this.expectedChatId !== "pending"
        ? this.expectedChatId
        : undefined;
    const chatId = pinnedChatId ?? parsed.chatId ?? "pending";
    const url = pinnedChatId
      ? (this.expectedUrl ??
        (parsed.chatId === pinnedChatId
          ? parsed.canonicalUrl || window.location.href
          : `https://gemini.google.com/app/${pinnedChatId}`))
      : parsed.canonicalUrl;
    const title = getCleanPageTitle(chatId === "pending" ? undefined : chatId);
    const activeModel = readActiveModel();

    return {
      chatId,
      url,
      ...(title ? { title } : {}),
      ...(activeModel ? { activeModel } : {}),
      state: this.state,
      previewText: readPreviewText(),
      ...(this.extractedMarkdown !== undefined
        ? { markdown: this.extractedMarkdown }
        : {}),
      ...(this.pendingApproval !== undefined
        ? { pendingApproval: this.pendingApproval }
        : {}),
      autoApprovedTools: [...this.autoApprovedTools],
      ...(this.dispatchAttempt !== undefined
        ? { dispatchAttempt: this.dispatchAttempt }
        : {}),
      ...(this.reconciledAfterReload ? { reconciledAfterReload: true } : {}),
      ...(this.error !== undefined ? { error: this.error } : {}),
      updatedAt: this.updatedAt,
    };
  }

  private async runDispatchRetryLoop(
    gen: number,
    prompt: string,
    injector: PromptInjector,
    injectorOptions?: PromptInjectorOptions,
  ): Promise<void> {
    for (let retry = 0; retry <= MAX_DISPATCH_RETRIES; retry++) {
      if (
        gen !== this.dispatchGeneration ||
        !this.turnActive ||
        this.checkDriftDuringTurn()
      ) {
        return;
      }

      if (retry > 0) {
        // Idempotent DOM/network check before resending so committed turns are never duplicated.
        if (
          this.attemptAckSeen ||
          this.ackReceivedForTurn ||
          this.isTurnAlreadyCommittedInDom()
        ) {
          this.ackReceivedForTurn = true;
          if (this.state === TurnState.DISPATCHING) {
            this.transitionTo(TurnState.STREAMING);
          }
          return;
        }

        if (
          gen !== this.dispatchGeneration ||
          !this.turnActive ||
          this.checkDriftDuringTurn()
        ) {
          return;
        }

        this.dispatchAttempt = retry + 1;
        this.attemptAckSeen = false;
        this.attemptStreamErrorSeen = false;
        this.updatedAt = Date.now();
        if (this.state !== TurnState.DISPATCHING) {
          this.transitionTo(TurnState.DISPATCHING);
        } else {
          this.onStateChange(this.getSnapshot(), TurnState.DISPATCHING);
        }

        try {
          if (injectorOptions) {
            await injector(prompt, injectorOptions);
          } else {
            await injector(prompt);
          }
        } catch {
          // Continue to wait/next retry if injection threw transiently.
        }

        if (
          gen !== this.dispatchGeneration ||
          !this.turnActive ||
          this.checkDriftDuringTurn()
        ) {
          return;
        }
      }

      const acked = await this.waitForAttemptAckOrAbort(
        gen,
        NETWORK_ACK_TIMEOUT_MS,
      );
      if (
        gen !== this.dispatchGeneration ||
        !this.turnActive ||
        this.checkDriftDuringTurn()
      ) {
        return;
      }
      if (acked) {
        this.ackReceivedForTurn = true;
        if (this.state === TurnState.DISPATCHING) {
          this.transitionTo(TurnState.STREAMING);
        }
        return;
      }
    }

    if (gen !== this.dispatchGeneration || !this.turnActive) {
      return;
    }

    if (this.isTurnAlreadyCommittedInDom()) {
      this.ackReceivedForTurn = true;
      if (this.state === TurnState.DISPATCHING) {
        this.transitionTo(TurnState.STREAMING);
      }
      return;
    }

    this.turnActive = false;
    this.sawActivePhase = false;
    this.clearWatchdogTimers();
    this.clearPersistedWatchdogState();
    this.error = `StreamGenerate ACK timed out after ${1 + MAX_DISPATCH_RETRIES} dispatch attempts`;
    this.transitionTo(TurnState.ERROR);
  }

  private waitForAttemptAckOrAbort(
    gen: number,
    timeoutMs: number,
  ): Promise<boolean> {
    if (
      this.attemptAckSeen ||
      this.isTurnAlreadyCommittedInDom() ||
      (this.state !== TurnState.DISPATCHING && this.state !== TurnState.ERROR)
    ) {
      return Promise.resolve(true);
    }
    if (this.attemptStreamErrorSeen) {
      return Promise.resolve(false);
    }

    return new Promise<boolean>((resolve) => {
      let settled = false;

      const finish = (acked: boolean) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (this.attemptWaitResolver === finish) {
          this.attemptWaitResolver = null;
        }
        resolve(acked);
      };

      const timer = setTimeout(() => {
        if (gen !== this.dispatchGeneration) {
          finish(false);
          return;
        }
        finish(
          this.attemptAckSeen || this.isTurnAlreadyCommittedInDom(),
        );
      }, timeoutMs);

      this.attemptWaitResolver = finish;
    });
  }

  private resolveAttemptWaiter(acked: boolean): void {
    const resolver = this.attemptWaitResolver;
    if (resolver) {
      this.attemptWaitResolver = null;
      resolver(acked);
    }
  }

  private hasStrongActiveDomSignal(): boolean {
    return Boolean(
      queryProbe("approvalCard", document, { visibleOnly: true }).element ||
        queryProbe("toolExecutionCard", document, { visibleOnly: true })
          .element ||
        queryProbe("stopButton", document, { visibleOnly: true }).element ||
        queryProbe("streamingIndicator", document, { visibleOnly: true })
          .element,
    );
  }

  private isTurnAlreadyCommittedInDom(): boolean {
    if (this.hasStrongActiveDomSignal()) {
      return true;
    }
    const currentResponses = queryAllProbe("modelResponses").count;
    return currentResponses > this.turnCountBefore;
  }

  private armStallWatchdog(): void {
    if (
      !this.turnActive ||
      this.reloadAttempted ||
      !this.isCastorManagedPrompt ||
      this.activePrompt.trim().length === 0
    ) {
      return;
    }
    this.disarmStallWatchdog();
    this.stallWatchdogTimer = setTimeout(() => {
      this.handleStreamStallWatchdog();
    }, STREAM_STALL_WATCHDOG_MS);
  }

  private disarmStallWatchdog(): void {
    if (this.stallWatchdogTimer !== null) {
      clearTimeout(this.stallWatchdogTimer);
      this.stallWatchdogTimer = null;
    }
  }

  private clearWatchdogTimers(): void {
    this.disarmStallWatchdog();
  }

  private handleStreamStallWatchdog(): void {
    this.stallWatchdogTimer = null;
    if (
      !this.turnActive ||
      this.reloadAttempted ||
      !this.isCastorManagedPrompt ||
      this.activePrompt.trim().length === 0
    ) {
      return;
    }

    this.evaluateTick();
    if (
      !this.turnActive ||
      this.reloadAttempted ||
      !this.isCastorManagedPrompt ||
      this.activePrompt.trim().length === 0
    ) {
      return;
    }

    if (
      this.state === TurnState.IDLE ||
      this.state === TurnState.WAITING_APPROVAL ||
      this.state === TurnState.EXECUTING_TOOL ||
      this.state === TurnState.NEEDS_HUMAN_APPROVAL ||
      this.state === TurnState.ERROR
    ) {
      return;
    }

    const currentResponseCount = queryAllProbe("modelResponses").count;
    if (
      currentResponseCount >= this.turnCountBefore + 1 &&
      isLatestResponseActionBarOrFooterReady()
    ) {
      return;
    }

    this.reloadAttempted = true;
    const persistedChatId =
      this.expectedChatId && this.expectedChatId !== "pending"
        ? this.expectedChatId
        : getCurrentChatId();
    const persistedUrl =
      this.expectedUrl && persistedChatId !== "pending"
        ? this.expectedUrl
        : window.location.href;
    const persisted: WatchdogPersistedState = {
      chatId: persistedChatId,
      url: persistedUrl,
      prompt: this.activePrompt,
      turnCountBefore: this.turnCountBefore,
      userQueryCountBefore: this.userQueryCountBefore,
      autoApprovedTools: [...this.autoApprovedTools],
      reloadAttempted: true,
      savedAt: Date.now(),
    };

    try {
      window.sessionStorage.setItem(
        WATCHDOG_STORAGE_KEY,
        JSON.stringify(persisted),
      );
    } catch {
      // Best-effort persistence before reload.
    }

    this.internalReloadPending = true;
    try {
      window.dispatchEvent(new Event(CASTOR_ALLOW_UNLOAD_EVENT));
    } catch {
      // Ignore event dispatch errors in restricted environments.
    }
    try {
      window.location.reload();
    } catch (err) {
      this.internalReloadPending = false;
      throw err;
    }
  }

  private consumePersistedWatchdogState(): WatchdogPersistedState | null {
    try {
      const raw = window.sessionStorage.getItem(WATCHDOG_STORAGE_KEY);
      if (!raw) {
        return null;
      }
      window.sessionStorage.removeItem(WATCHDOG_STORAGE_KEY);
      const parsed = JSON.parse(raw) as Partial<WatchdogPersistedState>;
      if (
        !parsed ||
        typeof parsed.prompt !== "string" ||
        typeof parsed.turnCountBefore !== "number" ||
        typeof parsed.userQueryCountBefore !== "number" ||
        typeof parsed.savedAt !== "number"
      ) {
        return null;
      }
      return {
        chatId: typeof parsed.chatId === "string" ? parsed.chatId : "pending",
        url: typeof parsed.url === "string" ? parsed.url : window.location.href,
        prompt: parsed.prompt,
        turnCountBefore: parsed.turnCountBefore,
        userQueryCountBefore: parsed.userQueryCountBefore,
        autoApprovedTools: Array.isArray(parsed.autoApprovedTools)
          ? parsed.autoApprovedTools
          : [],
        reloadAttempted: Boolean(parsed.reloadAttempted),
        savedAt: parsed.savedAt,
      };
    } catch {
      return null;
    }
  }

  private clearPersistedWatchdogState(): void {
    try {
      window.sessionStorage.removeItem(WATCHDOG_STORAGE_KEY);
    } catch {
      // Ignore storage errors.
    }
  }

  private syncActiveLock(nextState: TurnStateType): void {
    const shouldHold =
      nextState !== TurnState.IDLE && nextState !== TurnState.ERROR;
    if (shouldHold) {
      this.acquireActiveLock();
    } else {
      this.releaseActiveLock();
    }
  }

  private acquireActiveLock(): void {
    if (this.lockRelease || this.lockPending) {
      return;
    }
    if (
      typeof navigator === "undefined" ||
      !navigator.locks ||
      typeof navigator.locks.request !== "function"
    ) {
      return;
    }

    this.lockPending = true;
    const lockName = `castor:turn-active:${this.expectedChatId ?? getCurrentChatId()}:${crypto.randomUUID()}`;
    void navigator.locks
      .request(lockName, () => {
        return new Promise<void>((resolve) => {
          this.lockPending = false;
          if (
            this.state === TurnState.IDLE ||
            this.state === TurnState.ERROR
          ) {
            this.lockRelease = null;
            resolve();
            return;
          }
          this.lockRelease = () => {
            this.lockRelease = null;
            resolve();
          };
        });
      })
      .catch(() => {
        this.lockPending = false;
        this.lockRelease = null;
      });
  }

  private releaseActiveLock(): void {
    if (this.lockRelease) {
      const release = this.lockRelease;
      this.lockRelease = null;
      release();
    }
  }

  private scheduleTick(): void {
    if (this.tickScheduled) {
      return;
    }
    this.tickScheduled = true;
    queueMicrotask(() => {
      this.tickScheduled = false;
      this.evaluateTick();
    });
  }

  private transitionTo(nextState: TurnStateType): void {
    if (this.state === nextState) {
      return;
    }
    const previousState = this.state;
    this.state = nextState;
    this.updatedAt = Date.now();
    this.syncActiveLock(nextState);

    if (nextState === TurnState.IDLE || nextState === TurnState.ERROR) {
      this.clearWatchdogTimers();
      this.clearPersistedWatchdogState();
      this.autoContinueCount = 0;
      this.autoContinueInFlight = false;
      this.isCastorManagedPrompt = false;
      this.networkStreamEofSeen = false;
      this.locallyDispatchedTurn = false;
    }

    this.onStateChange(this.getSnapshot(), previousState);

    if (this.state === TurnState.IDLE || this.state === TurnState.ERROR) {
      this.expectedChatId = null;
      this.expectedUrl = null;
      this.internalReloadPending = false;
    }
  }

  private resetTurnMetadataForManualStart(): void {
    const currentPreview = readPreviewText();
    this.anchorExpectedChatFromCurrentUrl();
    this.activePrompt = "";
    this.isCastorManagedPrompt = false;
    this.networkStreamEofSeen = false;
    this.locallyDispatchedTurn = false;
    this.actionBarStableSince = null;
    this.lastPreviewText = currentPreview;
    this.lastPreviewChangedAt = Date.now();
    this.dispatchAttempt = undefined;
    this.reconciledAfterReload = undefined;
    this.reloadAttempted = false;
    this.internalReloadPending = false;
    this.autoApprovedTools = [];
    this.extractedMarkdown = undefined;
    this.error = undefined;
    this.autoContinueCount = 0;
    this.autoContinueInFlight = false;
    this.awaitingPreInjectStopClear = false;
    this.evaluatedSignatures.clear();
  }

  private evaluateTick(): void {
    if (this.checkDriftDuringTurn() || this.awaitingPreInjectStopClear) {
      return;
    }

    const now = Date.now();

    void dismissNoticeDialogsIfNeeded(() => {
      this.scheduleTick();
    });

    const currentPreview = readPreviewText();
    if (currentPreview !== this.lastPreviewText) {
      this.lastPreviewText = currentPreview;
      this.lastPreviewChangedAt = now;
    }
    const previewStableMs = now - this.lastPreviewChangedAt;

    const approvalCard = queryProbe("approvalCard", document, {
      visibleOnly: true,
    }).element;
    const toolCard = queryProbe("toolExecutionCard", document, {
      visibleOnly: true,
    }).element;
    const stopBtn = queryProbe("stopButton", document, {
      visibleOnly: true,
    }).element;
    const streamingSignal = detectStreamingIndicator(
      this.acknowledgedStaleAriaBusyNodes,
    );
    const streamingEl = streamingSignal.element;
    const errorEl = queryProbe("errorBanner", document, {
      visibleOnly: true,
    }).element;

    if (stopBtn || (streamingEl && !streamingSignal.onlyAriaBusy)) {
      this.acknowledgedStaleAriaBusyNodes = new WeakSet<Element>();
    }

    const responses = queryAllProbe("modelResponses");
    const latestResponse = responses.elements[responses.elements.length - 1];
    const hasCopyBar = hasActionBarWithCopyOnLatestResponse();
    const latestHasFooterComplete = Boolean(
      latestResponse && hasResponseFooterComplete(latestResponse),
    );
    const hasCompletionSignal = hasCopyBar || latestHasFooterComplete;

    const isLikelyActiveStart =
      Boolean(approvalCard || toolCard || stopBtn || streamingEl) &&
      !this.turnActive &&
      (this.state === TurnState.IDLE || this.state === TurnState.ERROR);
    if (isLikelyActiveStart && (stopBtn || !streamingSignal.onlyAriaBusy)) {
      this.resetTurnMetadataForManualStart();
    }

    if (
      approvalCard ||
      toolCard ||
      stopBtn ||
      (streamingEl && !streamingSignal.onlyAriaBusy)
    ) {
      this.actionBarStableSince = null;
    } else if (hasCompletionSignal) {
      if (this.actionBarStableSince === null) {
        this.actionBarStableSince = now;
      }
    } else {
      this.actionBarStableSince = null;
    }

    const actionBarStableMs =
      this.actionBarStableSince !== null ? now - this.actionBarStableSince : 0;
    const latestResponseHasCompleteMarker =
      latestHasFooterComplete ||
      (hasCopyBar && actionBarStableMs >= ACTION_BAR_STABLE_MS);

    const staleAriaBusyOverride =
      !stopBtn &&
      !approvalCard &&
      !toolCard &&
      streamingSignal.onlyAriaBusy &&
      (this.networkStreamEofSeen ||
        (!this.locallyDispatchedTurn &&
          previewStableMs >= PASSIVE_PREVIEW_STABLE_MS)) &&
      latestResponseHasCompleteMarker;

    const effectiveStreamingEl = staleAriaBusyOverride ? null : streamingEl;

    if (
      (approvalCard || toolCard || stopBtn || effectiveStreamingEl) &&
      !this.turnActive &&
      (this.state === TurnState.IDLE || this.state === TurnState.ERROR) &&
      !isLikelyActiveStart
    ) {
      this.resetTurnMetadataForManualStart();
    } else if (
      effectiveStreamingEl &&
      isLikelyActiveStart &&
      streamingSignal.onlyAriaBusy
    ) {
      const savedStableSince = this.actionBarStableSince;
      this.resetTurnMetadataForManualStart();
      this.actionBarStableSince = savedStableSince;
    }

    if (approvalCard) {
      this.turnActive = true;
      this.sawActivePhase = true;
      this.actionBarStableSince = null;
      this.error = undefined;
      this.disarmStallWatchdog();
      this.resolveAttemptWaiter(true);

      const info = extractApprovalInfo(approvalCard);
      const sig = getApprovalSignature(info);
      const status = this.evaluatedSignatures.get(sig);

      if (!status) {
        this.evaluatedSignatures.set(sig, "evaluating");
        this.pendingApproval = info;
        this.transitionTo(TurnState.WAITING_APPROVAL);

        const evalGen = this.dispatchGeneration;
        const evalChatId =
          this.expectedChatId && this.expectedChatId !== "pending"
            ? this.expectedChatId
            : getCurrentChatId();
        void evaluateAndHandleApproval(
          evalChatId,
          approvalCard,
          info,
        ).then((result) => {
          if (evalGen !== this.dispatchGeneration || !this.turnActive) {
            return;
          }
          if (result.log) {
            this.autoApprovedTools.push(result.log);
          }
          if (result.outcome === "needs_human") {
            this.evaluatedSignatures.set(sig, "needs_human");
            this.pendingApproval = info;
            this.transitionTo(TurnState.NEEDS_HUMAN_APPROVAL);
          } else {
            this.evaluatedSignatures.set(sig, "allowed");
            this.pendingApproval = undefined;
            this.scheduleTick();
          }
        });
      } else if (status === "evaluating") {
        this.transitionTo(TurnState.WAITING_APPROVAL);
      } else {
        this.pendingApproval = info;
        this.transitionTo(TurnState.NEEDS_HUMAN_APPROVAL);
      }
      return;
    }

    for (const [sig, status] of this.evaluatedSignatures.entries()) {
      if (status !== "evaluating") {
        this.evaluatedSignatures.delete(sig);
      }
    }

    if (toolCard) {
      this.turnActive = true;
      this.sawActivePhase = true;
      this.actionBarStableSince = null;
      this.pendingApproval = undefined;
      this.error = undefined;
      this.disarmStallWatchdog();
      this.resolveAttemptWaiter(true);
      this.transitionTo(TurnState.EXECUTING_TOOL);
      return;
    }

    if (stopBtn || effectiveStreamingEl) {
      this.turnActive = true;
      this.sawActivePhase = true;
      if (stopBtn || !streamingSignal.onlyAriaBusy) {
        this.actionBarStableSince = null;
      }
      this.pendingApproval = undefined;
      this.error = undefined;
      this.resolveAttemptWaiter(true);
      this.transitionTo(TurnState.STREAMING);
      return;
    }

    if (errorEl) {
      const errorText = (
        errorEl instanceof HTMLElement
          ? errorEl.innerText
          : (errorEl.textContent ?? "")
      ).trim();
      this.turnActive = false;
      this.actionBarStableSince = null;
      this.pendingApproval = undefined;
      this.autoContinueCount = 0;
      this.autoContinueInFlight = false;
      this.isCastorManagedPrompt = false;
      this.error = errorText || "Gemini reported an error";
      this.resolveAttemptWaiter(false);
      this.transitionTo(TurnState.ERROR);
      return;
    }

    // All active indicators (stop/streaming, approval, tool execution) are absent,
    // or lingering aria-busy="true" was overridden by completion markers.
    if (this.turnActive || this.state !== TurnState.IDLE) {
      const currentCount = responses.count;
      const responseProgressed =
        this.sawActivePhase ||
        currentCount > this.baselineResponseCount ||
        (currentPreview.length > 0 &&
          currentPreview !== this.baselinePreviewText);

      const readyViaActionBar =
        hasCompletionSignal &&
        this.actionBarStableSince !== null &&
        now - this.actionBarStableSince >= ACTION_BAR_STABLE_MS;
      const readyViaStaleOverride =
        staleAriaBusyOverride && latestResponseHasCompleteMarker;

      if (responseProgressed && (hasCompletionSignal || readyViaStaleOverride)) {
        this.disarmStallWatchdog();
        this.resolveAttemptWaiter(true);
        if (hasCompletionSignal && this.actionBarStableSince === null) {
          this.actionBarStableSince = now;
        }
        if (readyViaActionBar || readyViaStaleOverride) {
          if (staleAriaBusyOverride) {
            for (const el of streamingSignal.ariaBusyElements) {
              this.acknowledgedStaleAriaBusyNodes.add(el);
            }
          }
          const latestPreviewText = currentPreview;
          const injector = this.defaultInjector ?? this.lastInjector;
          if (
            injector &&
            !this.autoContinueInFlight &&
            this.autoContinueCount < MAX_AUTO_CONTINUE_ROUNDS &&
            shouldAutoContinueReply(latestPreviewText)
          ) {
            this.autoContinueInFlight = true;
            this.autoContinueCount += 1;
            this.actionBarStableSince = null;
            this.sawActivePhase = false;
            console.log(
              `[Castor][FSM] Auto-continue triggered (${this.autoContinueCount}/${MAX_AUTO_CONTINUE_ROUNDS})`,
            );
            this.onAutoContinueTriggered?.();
            void this.dispatchPromptWithAck(AUTO_CONTINUE_PROMPT, injector, {
              isAutoContinue: true,
              preserveDraft: true,
            }).finally(() => {
              this.autoContinueInFlight = false;
            });
            return;
          }

          this.autoContinueCount = 0;
          this.autoContinueInFlight = false;
          this.isCastorManagedPrompt = false;
          this.turnActive = false;
          this.sawActivePhase = false;
          this.actionBarStableSince = null;
          this.pendingApproval = undefined;
          this.error = undefined;
          this.transitionTo(TurnState.IDLE);
        }
      } else {
        this.actionBarStableSince = null;
      }
    }
  }
}
