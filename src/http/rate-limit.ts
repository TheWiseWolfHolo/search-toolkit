interface WindowCounter {
  windowStart: number;
  prevCount: number;
  currCount: number;
  lastSeen: number;
}

/**
 * O(1)-memory-per-key Two-Window Sliding Counter rate limiter with LRU ordering,
 * periodic expiry cleanup, and high-score bucket retention under eviction pressure
 * so IP spraying cannot evict active rate-limit ban buckets.
 */
export class TwoWindowRateLimiter<K> {
  private readonly buckets = new Map<K, WindowCounter>();

  constructor(private readonly windowMs: number, private readonly maxKeys = 10_000) {}

  get size(): number {
    return this.buckets.size;
  }

  private align(entry: WindowCounter, now: number): WindowCounter {
    const currentStart = Math.floor(now / this.windowMs) * this.windowMs;
    if (entry.windowStart === currentStart) return entry;
    if (entry.windowStart === currentStart - this.windowMs) {
      entry.prevCount = entry.currCount;
      entry.currCount = 0;
      entry.windowStart = currentStart;
      return entry;
    }
    entry.prevCount = 0;
    entry.currCount = 0;
    entry.windowStart = currentStart;
    return entry;
  }

  private effectiveCount(entry: WindowCounter, now: number): number {
    const elapsed = Math.min(this.windowMs, Math.max(0, now - entry.windowStart));
    const weight = 1 - elapsed / this.windowMs;
    return entry.prevCount * weight + entry.currCount;
  }

  private computeRetrySeconds(entry: WindowCounter, limit: number, now: number): number {
    const nextWindowStart = entry.windowStart + this.windowMs;
    if (entry.currCount >= limit) {
      const remainingInCurrent = nextWindowStart - now;
      // Next window starts with prevCount = currCount and currCount = 0; wait until prevCount * (1 - f) <= limit - 1.
      const neededFraction = Math.max(0, 1 - (limit - 1) / entry.currCount);
      return Math.max(1, Math.ceil((remainingInCurrent + neededFraction * this.windowMs) / 1_000));
    }
    if (entry.prevCount > 0) {
      const allowedFromPrev = Math.max(0, limit - 1 - entry.currCount);
      const neededFraction = Math.max(0, 1 - allowedFromPrev / entry.prevCount);
      const targetTime = entry.windowStart + Math.ceil(neededFraction * this.windowMs);
      return Math.max(1, Math.ceil((targetTime - now) / 1_000));
    }
    return Math.max(1, Math.ceil((nextWindowStart - now) / 1_000));
  }

  private touch(key: K, entry: WindowCounter, now: number): void {
    entry.lastSeen = now;
    if (this.buckets.has(key)) {
      this.buckets.delete(key);
    } else if (this.buckets.size >= this.maxKeys) {
      this.prune(now);
      if (this.buckets.size >= this.maxKeys) {
        this.evictLowestPriority(now);
      }
    }
    this.buckets.set(key, entry);
  }

  /**
   * Check whether a new event is allowed; returns remaining retry seconds when blocked,
   * or `undefined` when allowed.
   */
  check(key: K, limit: number, record = true, now = Date.now()): number | undefined {
    const existing = this.buckets.get(key);
    const currentStart = Math.floor(now / this.windowMs) * this.windowMs;
    const entry: WindowCounter = existing
      ? this.align(existing, now)
      : { windowStart: currentStart, prevCount: 0, currCount: 0, lastSeen: now };

    const count = this.effectiveCount(entry, now);
    if (count > limit - 1 + 1e-9 || (entry.prevCount === 0 && entry.currCount >= limit)) {
      if (existing) this.touch(key, entry, now);
      return this.computeRetrySeconds(entry, limit, now);
    }
    if (record) {
      entry.currCount += 1;
      this.touch(key, entry, now);
    } else if (existing && entry.prevCount === 0 && entry.currCount === 0) {
      this.buckets.delete(key);
    }
    return undefined;
  }

  record(key: K, now = Date.now()): void {
    const existing = this.buckets.get(key);
    const currentStart = Math.floor(now / this.windowMs) * this.windowMs;
    const entry: WindowCounter = existing
      ? this.align(existing, now)
      : { windowStart: currentStart, prevCount: 0, currCount: 0, lastSeen: now };
    entry.currCount += 1;
    this.touch(key, entry, now);
  }

  prune(now = Date.now()): number {
    const expiryWindowStart = Math.floor(now / this.windowMs) * this.windowMs - this.windowMs;
    let removed = 0;
    for (const [key, entry] of this.buckets) {
      if (entry.windowStart < expiryWindowStart) {
        this.buckets.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  /**
   * Evict the oldest low-score bucket among the least-recently-used candidates so
   * high-count ban buckets are preferentially retained when the map is full.
   */
  private evictLowestPriority(now: number): void {
    const sampleLimit = Math.min(this.buckets.size, 64);
    let victimKey: K | undefined;
    let victimScore = Number.POSITIVE_INFINITY;
    let scanned = 0;
    for (const [key, entry] of this.buckets) {
      const aligned = this.align(entry, now);
      const score = this.effectiveCount(aligned, now);
      if (score < victimScore) {
        victimScore = score;
        victimKey = key;
        if (score <= 1) break;
      }
      scanned += 1;
      if (scanned >= sampleLimit) break;
    }
    if (victimKey !== undefined) {
      this.buckets.delete(victimKey);
    }
  }
}

export type ConcurrencyAcquireResult =
  | { ok: true; release: () => void }
  | { ok: false; scope: "token" | "global"; limit: number; current: number };

/**
 * Per-token and global concurrency bulkhead with guaranteed once-only permit release.
 */
export class ConcurrencyBulkhead {
  private globalActive = 0;
  private readonly perTokenActive = new Map<string, number>();

  constructor(private readonly maxGlobal: number) {}

  tryAcquire(tokenKey: string, tokenLimit: number, isOwner = false): ConcurrencyAcquireResult {
    const currentToken = this.perTokenActive.get(tokenKey) ?? 0;
    if (currentToken >= tokenLimit) {
      return { ok: false, scope: "token", limit: tokenLimit, current: currentToken };
    }
    const ownerReserve = this.maxGlobal >= 4
      ? Math.min(Math.max(1, Math.floor(this.maxGlobal / 4)), this.maxGlobal - 1)
      : 0;
    const effectiveGlobal = isOwner ? this.maxGlobal : this.maxGlobal - ownerReserve;
    if (this.globalActive >= effectiveGlobal) {
      return { ok: false, scope: "global", limit: effectiveGlobal, current: this.globalActive };
    }
    this.globalActive += 1;
    this.perTokenActive.set(tokenKey, currentToken + 1);
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        this.globalActive = Math.max(0, this.globalActive - 1);
        const remaining = (this.perTokenActive.get(tokenKey) ?? 1) - 1;
        if (remaining > 0) this.perTokenActive.set(tokenKey, remaining);
        else this.perTokenActive.delete(tokenKey);
      },
    };
  }

  get activeGlobal(): number {
    return this.globalActive;
  }

  activeForToken(tokenKey: string): number {
    return this.perTokenActive.get(tokenKey) ?? 0;
  }

  get trackedTokens(): number {
    return this.perTokenActive.size;
  }
}
