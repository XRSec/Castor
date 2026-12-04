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
  type PendingApprovalInfo,
  type TurnSnapshot,
  type TurnState as TurnStateType,
} from "@castor/shared";
import { extractLatestMarkdown, readPreviewText } from "../dom/extractor.js";
import { queryAllProbe, queryProbe } from "../dom/selectors.js";
import type { StreamNetworkEventDetail } from "../shared/messages.js";
import {
  evaluateAndHandleApproval,
  extractApprovalInfo,
  getApprovalSignature,
} from "./approval.js";
import { shouldAutoContinueReply } from "./autoContinue.js";
import { dismissNoticeDialogsIfNeeded } from "./noticeDialog.js";

const TICK_INTERVAL_MS = 150;
const WATCHDOG_STORAGE_KEY = "castor:active_turn_watchdog";
const WATCHDOG_MAX_AGE_MS = 5 * 60 * 1000;
const RELOAD_HYDRATION_TIMEOUT_MS = 8000;
const RELOAD_HYDRATION_SETTLE_MS = 2000;
const RELOAD_ACTION_BAR_WAIT_MS = 1500;
const POLL_STEP_MS = 200;

export type PromptInjector = (
  prompt: string,
) => Promise<{ ok: boolean; error?: string }>;

export interface DispatchOptions {
  preserveReloadAttempted?: boolean;
  reconciledAfterReload?: boolean;
  autoApprovedTools?: AutoApprovedToolLog[];
  baselineTurnCount?: number;
  baselineUserQueryCount?: number;
  isAutoContinue?: boolean;
}

export interface TurnFsmControllerOptions {
  onDomActivity?: () => void;
  defaultInjector?: PromptInjector;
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
  private attemptWaitResolver: ((acked: boolean) => void) | null = null;
  private stallWatchdogTimer: ReturnType<typeof setTimeout> | null = null;

  private autoContinueCount = 0;
  private autoContinueInFlight = false;
  private isCastorManagedPrompt = false;
  private defaultInjector?: PromptInjector;
  private lastInjector?: PromptInjector;

  private lockRelease: (() => void) | null = null;
  private lockPending = false;

  private lastObservedChatId: string = getCurrentChatId();

  private readonly onStateChange: TurnStateListener;
  private readonly onDomActivity?: () => void;

  constructor(
    onStateChange: TurnStateListener,
    onDomActivityOrOptions?: (() => void) | TurnFsmControllerOptions,
    options?: TurnFsmControllerOptions,
  ) {
    this.onStateChange = onStateChange;
    if (typeof onDomActivityOrOptions === "function") {
      this.onDomActivity = onDomActivityOrOptions;
      this.defaultInjector = options?.defaultInjector;
    } else if (onDomActivityOrOptions) {
      this.onDomActivity = onDomActivityOrOptions.onDomActivity;
      this.defaultInjector = onDomActivityOrOptions.defaultInjector;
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
    if (resolved !== this.lastObservedChatId) {
      this.lastObservedChatId = resolved;
      if (!this.turnActive) {
        this.evaluatedSignatures.clear();
        this.pendingApproval = undefined;
        this.error = undefined;
        this.autoApprovedTools = [];
        this.extractedMarkdown = undefined;
        this.actionBarStableSince = null;
        this.autoContinueCount = 0;
        this.autoContinueInFlight = false;
        this.isCastorManagedPrompt = false;
        this.updatedAt = Date.now();
        if (this.state !== TurnState.IDLE) {
          this.transitionTo(TurnState.IDLE);
        }
      }
    }
    this.evaluateTick();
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
    this.isCastorManagedPrompt = false;
    this.clearWatchdogTimers();
    this.resolveAttemptWaiter(false);
    this.releaseActiveLock();
  }

  isBusy(): boolean {
    return this.state !== TurnState.IDLE && this.state !== TurnState.ERROR;
  }

  notifyTurnStarted(): void {
    const count = queryAllProbe("modelResponses").count;
    this.turnCountBefore = count;
    this.userQueryCountBefore = queryAllProbe("userQueries").count;
    this.baselineResponseCount = count;
    this.baselinePreviewText = readPreviewText();
    this.activePrompt = "";
    this.isCastorManagedPrompt = false;
    this.dispatchAttempt = undefined;
    this.reconciledAfterReload = undefined;
    this.reloadAttempted = false;
    this.autoContinueCount = 0;
    this.autoContinueInFlight = false;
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
  ): Promise<{ ok: boolean; error?: string }> {
    const gen = ++this.dispatchGeneration;
    const currentResponses = queryAllProbe("modelResponses").count;
    const currentUserQueries = queryAllProbe("userQueries").count;

    this.lastInjector = injector;
    this.isCastorManagedPrompt = true;
    this.turnCountBefore = options?.baselineTurnCount ?? currentResponses;
    this.userQueryCountBefore =
      options?.baselineUserQueryCount ?? currentUserQueries;
    this.baselineResponseCount = this.turnCountBefore;
    this.baselinePreviewText = readPreviewText();
    this.activePrompt = prompt;
    this.dispatchAttempt = 1;
    this.reconciledAfterReload = options?.reconciledAfterReload
      ? true
      : undefined;
    this.reloadAttempted = options?.preserveReloadAttempted ?? false;
    this.extractedMarkdown = undefined;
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

    let firstResult: { ok: boolean; error?: string };
    try {
      firstResult = await injector(prompt);
    } catch (err) {
      firstResult = {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (gen !== this.dispatchGeneration) {
      return { ok: false, error: "Dispatch superseded" };
    }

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
      return { ok: false, error: this.error };
    }

    void this.runDispatchRetryLoop(gen, prompt, injector);
    return { ok: true };
  }

  handleNetworkEvent(detail: StreamNetworkEventDetail): void {
    if (!this.turnActive) {
      return;
    }

    switch (detail.phase) {
      case "request_start": {
        this.disarmStallWatchdog();
        break;
      }

      case "ttfb_200": {
        this.attemptAckSeen = true;
        this.ackReceivedForTurn = true;
        this.disarmStallWatchdog();
        if (this.state === TurnState.DISPATCHING) {
          this.transitionTo(TurnState.STREAMING);
        }
        this.resolveAttemptWaiter(true);
        break;
      }

      case "stream_eof": {
        if (!this.attemptAckSeen) {
          this.attemptAckSeen = true;
          this.ackReceivedForTurn = true;
          if (this.state === TurnState.DISPATCHING) {
            this.transitionTo(TurnState.STREAMING);
          }
          this.resolveAttemptWaiter(true);
        }
        this.armStallWatchdog();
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
    this.turnCountBefore = saved.turnCountBefore;
    this.userQueryCountBefore = saved.userQueryCountBefore;
    this.baselineResponseCount = saved.turnCountBefore;
    this.baselinePreviewText = "";
    this.activePrompt = saved.prompt;
    this.autoApprovedTools = [...saved.autoApprovedTools];
    this.reloadAttempted = true;
    this.reconciledAfterReload = true;
    this.extractedMarkdown = undefined;
    this.turnActive = true;
    this.sawActivePhase = false;
    this.error = undefined;

    // Enter STREAMING so Web Lock stays held and terminal IDLE/ERROR transition emits an event.
    this.transitionTo(TurnState.STREAMING);

    const deadline = Date.now() + RELOAD_HYDRATION_TIMEOUT_MS;
    let editorReadySince: number | null = null;

    while (Date.now() <= deadline) {
      if (gen !== this.dispatchGeneration) {
        return;
      }

      const responseCount = queryAllProbe("modelResponses").count;
      if (responseCount >= saved.turnCountBefore + 1) {
        // Response snapshot loaded! Check if it's still active or ready for Markdown extraction.
        const barDeadline = Date.now() + RELOAD_ACTION_BAR_WAIT_MS;
        while (Date.now() <= barDeadline) {
          if (gen !== this.dispatchGeneration) {
            return;
          }
          if (this.hasStrongActiveDomSignal()) {
            // Turn is actively streaming or awaiting tool/approval after reload.
            this.sawActivePhase = true;
            this.evaluateTick();
            return;
          }
          if (hasActionBarWithCopyOnLatestResponse()) {
            break;
          }
          await sleep(POLL_STEP_MS);
        }

        if (gen !== this.dispatchGeneration) {
          return;
        }
        if (this.hasStrongActiveDomSignal()) {
          this.sawActivePhase = true;
          this.evaluateTick();
          return;
        }

        const extracted = await extractLatestMarkdown();
        if (gen !== this.dispatchGeneration) {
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
        saved.turnCountBefore === 0 ||
        responseCount >= saved.turnCountBefore ||
        userQueryCount >= saved.userQueryCountBefore;

      if (editorReady && historyLikelyLoaded) {
        if (editorReadySince === null) {
          editorReadySince = Date.now();
        }
        if (Date.now() - editorReadySince >= RELOAD_HYDRATION_SETTLE_MS) {
          break;
        }
      }

      await sleep(POLL_STEP_MS);
    }

    if (gen !== this.dispatchGeneration) {
      return;
    }

    const finalResponses = queryAllProbe("modelResponses").count;
    if (finalResponses >= saved.turnCountBefore + 1) {
      const extracted = await extractLatestMarkdown();
      if (gen !== this.dispatchGeneration) {
        return;
      }
      this.extractedMarkdown = extracted.markdown;
      this.turnActive = false;
      this.sawActivePhase = false;
      this.error = undefined;
      this.transitionTo(TurnState.IDLE);
      return;
    }

    const finalUserQueries = queryAllProbe("userQueries").count;
    if (finalUserQueries <= saved.userQueryCountBefore) {
      // Even the user prompt never persisted on server; resend idempotently once.
      await this.dispatchPromptWithAck(saved.prompt, injector, {
        preserveReloadAttempted: true,
        reconciledAfterReload: true,
        autoApprovedTools: saved.autoApprovedTools,
        baselineTurnCount: saved.turnCountBefore,
        baselineUserQueryCount: saved.userQueryCountBefore,
      });
      return;
    }

    // Prompt persisted in history, but model response is missing; fail cleanly without duplicating prompt.
    this.turnActive = false;
    this.sawActivePhase = false;
    this.error =
      "Prompt persisted in chat history after reload without a model response";
    this.transitionTo(TurnState.ERROR);
  }

  getSnapshot(): TurnSnapshot {
    const parsed = parseGeminiUrl(window.location.href);
    const title = getCleanPageTitle(parsed.chatId);
    return {
      chatId: parsed.chatId ?? "pending",
      url: parsed.canonicalUrl,
      ...(title ? { title } : {}),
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
  ): Promise<void> {
    for (let retry = 0; retry <= MAX_DISPATCH_RETRIES; retry++) {
      if (gen !== this.dispatchGeneration || !this.turnActive) {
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
          await injector(prompt);
        } catch {
          // Continue to wait/next retry if injection threw transiently.
        }

        if (gen !== this.dispatchGeneration || !this.turnActive) {
          return;
        }
      }

      const acked = await this.waitForAttemptAckOrAbort(
        gen,
        NETWORK_ACK_TIMEOUT_MS,
      );
      if (gen !== this.dispatchGeneration || !this.turnActive) {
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
      hasActionBarWithCopyOnLatestResponse()
    ) {
      return;
    }

    this.reloadAttempted = true;
    const persisted: WatchdogPersistedState = {
      chatId: getCurrentChatId(),
      url: window.location.href,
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

    window.location.reload();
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
    const lockName = `castor:turn-active:${getCurrentChatId()}:${crypto.randomUUID()}`;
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
    }

    this.onStateChange(this.getSnapshot(), previousState);
  }

  private resetTurnMetadataForManualStart(): void {
    this.activePrompt = "";
    this.isCastorManagedPrompt = false;
    this.dispatchAttempt = undefined;
    this.reconciledAfterReload = undefined;
    this.reloadAttempted = false;
    this.autoApprovedTools = [];
    this.extractedMarkdown = undefined;
    this.error = undefined;
    this.autoContinueCount = 0;
    this.autoContinueInFlight = false;
    this.evaluatedSignatures.clear();
  }

  private evaluateTick(): void {
    const now = Date.now();

    void dismissNoticeDialogsIfNeeded(() => {
      this.scheduleTick();
    });

    const approvalCard = queryProbe("approvalCard", document, {
      visibleOnly: true,
    }).element;
    const toolCard = queryProbe("toolExecutionCard", document, {
      visibleOnly: true,
    }).element;
    const stopBtn = queryProbe("stopButton", document, {
      visibleOnly: true,
    }).element;
    const streamingEl = queryProbe("streamingIndicator", document, {
      visibleOnly: true,
    }).element;
    const errorEl = queryProbe("errorBanner", document, {
      visibleOnly: true,
    }).element;

    if (
      (approvalCard || toolCard || stopBtn || streamingEl) &&
      !this.turnActive &&
      (this.state === TurnState.IDLE || this.state === TurnState.ERROR)
    ) {
      this.resetTurnMetadataForManualStart();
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

        void evaluateAndHandleApproval(
          getCurrentChatId(),
          approvalCard,
          info,
        ).then((result) => {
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

    if (stopBtn || streamingEl) {
      this.turnActive = true;
      this.sawActivePhase = true;
      this.actionBarStableSince = null;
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

    // All active indicators (stop/streaming, approval, tool execution) are absent.
    if (this.turnActive || this.state !== TurnState.IDLE) {
      const currentCount = queryAllProbe("modelResponses").count;
      const currentPreview = readPreviewText();
      const responseProgressed =
        this.sawActivePhase ||
        currentCount > this.baselineResponseCount ||
        (currentPreview.length > 0 &&
          currentPreview !== this.baselinePreviewText);

      if (responseProgressed && hasActionBarWithCopyOnLatestResponse()) {
        this.disarmStallWatchdog();
        this.resolveAttemptWaiter(true);
        if (this.actionBarStableSince === null) {
          this.actionBarStableSince = now;
        }
        if (now - this.actionBarStableSince >= ACTION_BAR_STABLE_MS) {
          const latestPreviewText = readPreviewText();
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
            void this.dispatchPromptWithAck(AUTO_CONTINUE_PROMPT, injector, {
              isAutoContinue: true,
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
