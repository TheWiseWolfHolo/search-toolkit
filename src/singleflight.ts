import { abortError } from "./errors.js";

export class Singleflight<T> {
  private readonly controller = new AbortController();
  readonly promise: Promise<T>;
  private waiters = 0;
  private settled = false;
  private removed = false;

  constructor(
    work: (signal: AbortSignal) => Promise<T>,
    private readonly remove: () => void,
    onWorkCreated?: (promise: Promise<unknown>) => void,
  ) {
    this.promise = Promise.resolve().then(async () => {
      try {
        return await work(this.controller.signal);
      } finally {
        this.settled = true;
        this.detach();
      }
    });
    // The last waiter can leave before the shared work settles.
    void this.promise.catch(() => undefined);
    onWorkCreated?.(this.promise);
  }

  private detach(): void {
    if (this.removed) return;
    this.removed = true;
    this.remove();
  }

  async join(signal?: AbortSignal): Promise<T> {
    this.waiters += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.waiters -= 1;
    };
    let onAbort: (() => void) | undefined;
    try {
      if (!signal) return await this.promise;
      return await new Promise<T>((resolve, reject) => {
        onAbort = () => {
          release();
          if (!this.settled && this.waiters === 0) {
            this.detach();
            this.controller.abort(signal.reason);
          }
          reject(abortError(signal.reason));
        };
        if (signal.aborted) onAbort();
        else {
          signal.addEventListener("abort", onAbort, { once: true });
          this.promise.then(resolve, reject);
        }
      });
    } finally {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      release();
    }
  }
}
