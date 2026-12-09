import { abortError } from "./errors.js";

export class Singleflight<T> {
  private readonly controller = new AbortController();
  readonly promise: Promise<T>;
  private waiters = 0;

  constructor(work: (signal: AbortSignal) => Promise<T>, private readonly remove: () => void) {
    this.promise = Promise.resolve().then(() => work(this.controller.signal)).finally(remove);
    // The last waiter can leave before the shared work settles.
    void this.promise.catch(() => undefined);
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
          if (this.waiters === 0) {
            this.remove();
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
