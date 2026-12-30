/**
 * Tracks in-flight background work (shared singleflight tasks, losing hedge legs,
 * background allowance/catalog refreshes, Monid cancellation reconciliations) so
 * SearchToolkit.close() drains critical finalizers before closing SQLite.
 */
export interface TrackedWorkOptions {
  /** Critical finalizers (e.g. Monid reconciliation, atomic quota/state commits) are awaited during close(). */
  critical?: boolean;
  /** Optional label for diagnostics. */
  label?: string;
}

interface WorkEntry {
  promise: Promise<unknown>;
  critical: boolean;
  label?: string;
}

export class BackgroundWorkTracker {
  private readonly entries = new Set<WorkEntry>();
  private closing = false;

  get activeCount(): number {
    return this.entries.size;
  }

  get criticalCount(): number {
    let count = 0;
    for (const entry of this.entries) {
      if (entry.critical) count += 1;
    }
    return count;
  }

  get isClosing(): boolean {
    return this.closing;
  }

  track<T>(promise: Promise<T>, options: TrackedWorkOptions = {}): Promise<T> {
    const entry: WorkEntry = {
      promise,
      critical: options.critical === true,
      ...(options.label ? { label: options.label } : {}),
    };
    this.entries.add(entry);
    const cleanup = () => {
      this.entries.delete(entry);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  /**
   * Wait for tracked background work to settle (up to timeoutMs) before closing shared resources like SQLite.
   * Waits for newly spawned critical work in a bounded loop until drained or deadline expires.
   */
  async drain(timeoutMs = 5_000): Promise<{ drained: boolean; remaining: number }> {
    this.closing = true;
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (this.entries.size > 0) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        return { drained: false, remaining: this.entries.size };
      }
      const snapshot = Array.from(this.entries, (entry) => entry.promise);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled(snapshot),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, remainingMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    return { drained: true, remaining: 0 };
  }
}
