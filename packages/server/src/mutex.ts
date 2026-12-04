export const NEW_CHAT_MUTEX_KEY = "__new_chat__";

export interface MutexLease {
  (): void;
  key: () => string;
  rekey: (newKey: string) => boolean;
}

interface Bucket {
  locked: boolean;
  waiters: Array<() => void>;
}

/**
 * Async FIFO keyed mutex supporting safe re-keying (e.g., from "__new_chat__"
 * or a temporary pending chatId to the real assigned chatId).
 */
export class KeyedMutex {
  private buckets = new Map<string, Bucket>();

  isLocked(key: string): boolean {
    return this.buckets.get(key)?.locked ?? false;
  }

  pendingCount(key: string): number {
    return this.buckets.get(key)?.waiters.length ?? 0;
  }

  async acquire(key: string): Promise<MutexLease> {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { locked: false, waiters: [] };
      this.buckets.set(key, bucket);
    }

    if (bucket.locked) {
      await new Promise<void>((resolve) => {
        bucket!.waiters.push(resolve);
      });
    } else {
      bucket.locked = true;
    }

    let currentKey = key;
    let released = false;

    const releaseKey = (targetKey: string): void => {
      const targetBucket = this.buckets.get(targetKey);
      if (!targetBucket) {
        return;
      }
      const next = targetBucket.waiters.shift();
      if (next) {
        next();
      } else {
        targetBucket.locked = false;
        this.buckets.delete(targetKey);
      }
    };

    const releaseFn = (() => {
      if (released) {
        return;
      }
      released = true;
      releaseKey(currentKey);
    }) as MutexLease;

    releaseFn.key = () => currentKey;

    releaseFn.rekey = (newKey: string): boolean => {
      if (released || newKey === currentKey) {
        return false;
      }
      const targetBucket = this.buckets.get(newKey);
      if (targetBucket?.locked) {
        // Cannot atomically steal an already-locked target bucket synchronously;
        // keep currentKey locked until release.
        return false;
      }
      this.buckets.set(newKey, {
        locked: true,
        waiters: targetBucket?.waiters ?? [],
      });
      const oldKey = currentKey;
      currentKey = newKey;
      releaseKey(oldKey);
      return true;
    };

    return releaseFn;
  }

  async runExclusive<T>(
    key: string,
    fn: (lease: MutexLease) => Promise<T>,
  ): Promise<T> {
    const lease = await this.acquire(key);
    try {
      return await fn(lease);
    } finally {
      lease();
    }
  }
}
