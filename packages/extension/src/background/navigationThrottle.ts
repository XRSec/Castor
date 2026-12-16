export const DEFAULT_MIN_COOLDOWN_MS = 2500;
export const DEFAULT_MAX_COOLDOWN_MS = 4500;
export const DEFAULT_MAX_BACKGROUND_QUEUE = 8;

export type NavigationPriority = "high" | "background";

export interface NavigationThrottleOptions {
  minCooldownMs?: number;
  maxCooldownMs?: number;
  maxBackgroundQueue?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export interface EnqueueNavigationOptions {
  priority?: NavigationPriority;
  dedupeKey?: string;
  label?: string;
}

interface QueuedNavigationTask<T> {
  priority: NavigationPriority;
  dedupeKey?: string;
  label?: string;
  run: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
  promise: Promise<T>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Serializes background/MCP tab navigations (concurrency = 1) with randomized
 * cooldown jitter between navigations, priority ordering, and dedupe coalescing.
 * Human foreground handoffs must bypass this queue.
 */
export class NavigationThrottleQueue {
  private readonly minCooldownMs: number;
  private readonly maxCooldownMs: number;
  private readonly maxBackgroundQueue: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;

  private readonly highQueue: Array<QueuedNavigationTask<unknown>> = [];
  private readonly backgroundQueue: Array<QueuedNavigationTask<unknown>> = [];
  private running = false;
  private lastRunFinishedAt: number | null = null;

  constructor(options: NavigationThrottleOptions = {}) {
    const minCd = Math.max(0, options.minCooldownMs ?? DEFAULT_MIN_COOLDOWN_MS);
    const maxCd = Math.max(
      minCd,
      options.maxCooldownMs ?? DEFAULT_MAX_COOLDOWN_MS,
    );
    this.minCooldownMs = minCd;
    this.maxCooldownMs = maxCd;
    this.maxBackgroundQueue = Math.max(
      1,
      options.maxBackgroundQueue ?? DEFAULT_MAX_BACKGROUND_QUEUE,
    );
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? (() => Math.random());
  }

  enqueue<T>(
    run: () => Promise<T>,
    options: EnqueueNavigationOptions = {},
  ): Promise<T> {
    const priority: NavigationPriority = options.priority ?? "background";
    const dedupeKey = options.dedupeKey;

    if (dedupeKey) {
      const existing = this.findAndMaybePromote(dedupeKey, priority);
      if (existing) {
        return existing.promise as Promise<T>;
      }
    }

    if (
      priority === "background" &&
      this.backgroundQueue.length >= this.maxBackgroundQueue
    ) {
      return Promise.reject(
        new Error(
          `Background navigation queue full (limit ${this.maxBackgroundQueue})`,
        ),
      );
    }

    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });

    const task: QueuedNavigationTask<T> = {
      priority,
      ...(dedupeKey ? { dedupeKey } : {}),
      ...(options.label ? { label: options.label } : {}),
      run,
      resolve,
      reject,
      promise,
    };

    if (priority === "high") {
      this.highQueue.push(task as QueuedNavigationTask<unknown>);
    } else {
      this.backgroundQueue.push(task as QueuedNavigationTask<unknown>);
    }

    void this.drain();
    return promise;
  }

  clearBackgroundQueue(
    reason = "Background navigation queue cleared",
  ): number {
    const count = this.backgroundQueue.length;
    if (count === 0) {
      return 0;
    }
    const evicted = this.backgroundQueue.splice(0, count);
    const err = new Error(reason);
    for (const task of evicted) {
      task.reject(err);
    }
    return count;
  }

  getBackgroundQueueLength(): number {
    return this.backgroundQueue.length;
  }

  getHighQueueLength(): number {
    return this.highQueue.length;
  }

  getPendingCount(): number {
    return this.highQueue.length + this.backgroundQueue.length;
  }

  isRunning(): boolean {
    return this.running;
  }

  private findAndMaybePromote(
    dedupeKey: string,
    incomingPriority: NavigationPriority,
  ): QueuedNavigationTask<unknown> | undefined {
    const highHit = this.highQueue.find((t) => t.dedupeKey === dedupeKey);
    if (highHit) {
      return highHit;
    }

    const bgIdx = this.backgroundQueue.findIndex(
      (t) => t.dedupeKey === dedupeKey,
    );
    if (bgIdx === -1) {
      return undefined;
    }

    const bgTask = this.backgroundQueue[bgIdx]!;
    if (incomingPriority === "high") {
      this.backgroundQueue.splice(bgIdx, 1);
      bgTask.priority = "high";
      this.highQueue.push(bgTask);
    }
    return bgTask;
  }

  private nextTask(): QueuedNavigationTask<unknown> | undefined {
    if (this.highQueue.length > 0) {
      return this.highQueue.shift();
    }
    return this.backgroundQueue.shift();
  }

  private computeCooldownMs(): number {
    if (this.maxCooldownMs <= 0) {
      return 0;
    }
    if (this.maxCooldownMs === this.minCooldownMs) {
      return this.minCooldownMs;
    }
    const rawRand = this.random();
    const clampedRand = Math.min(0.999999999, Math.max(0, rawRand));
    const span = this.maxCooldownMs - this.minCooldownMs + 1;
    return this.minCooldownMs + Math.floor(clampedRand * span);
  }

  private async waitCooldownIfNeeded(): Promise<void> {
    if (this.lastRunFinishedAt === null || this.maxCooldownMs <= 0) {
      return;
    }
    const cooldownMs = this.computeCooldownMs();
    const elapsed = Math.max(0, this.now() - this.lastRunFinishedAt);
    const remaining = cooldownMs - elapsed;
    if (remaining > 0) {
      await this.sleep(remaining);
    }
  }

  private async drain(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      while (true) {
        const task = this.nextTask();
        if (!task) {
          break;
        }
        await this.waitCooldownIfNeeded();
        try {
          const result = await task.run();
          task.resolve(result);
        } catch (err) {
          task.reject(err);
        } finally {
          this.lastRunFinishedAt = this.now();
        }
      }
    } finally {
      this.running = false;
      if (this.highQueue.length > 0 || this.backgroundQueue.length > 0) {
        void this.drain();
      }
    }
  }
}
