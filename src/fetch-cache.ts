import { cacheKey, type ResultCache } from "./cache.js";
import { abortError } from "./errors.js";
import { bodyText, truncateBody, type TruncateOptions } from "./fetching.js";
import { updateAutoMetadata } from "./provenance.js";
import { succeeded } from "./result-postprocess.js";
import type { AutoQuality } from "./routes.js";

export interface FetchCacheEntry {
  output?: unknown;
  requestChars?: number;
  providerCapped?: boolean;
}

/** Fetch providers that accept and enforce a max-characters cap on their response. */
export const CAPPED_FETCH_PROVIDERS = new Set(["exa", "parallel"]);

interface FetchInflightEntry {
  requestChars: number;
  controller: AbortController;
  waiters: number;
  promise: Promise<{ output: unknown; readable: boolean }>;
}

/**
 * A cached page serves a request when the answering reader returned the whole page
 * uncapped, or when a capped reader fetched at least as many characters as requested.
 */
export function coversRequest(output: unknown, cachedChars: number, wantedChars: number, providerCapped = true): boolean {
  if (!providerCapped) return true;
  if (cachedChars >= wantedChars) return true;
  return bodyText(output).length >= wantedChars;
}

/** Say in the route block that this answer was reused, and how old it is. */
export function markCached(output: unknown, ageMs: number): unknown {
  const seconds = Math.max(0, Math.round(ageMs / 1000));
  return updateAutoMetadata(output, { cached: seconds < 60 ? `${seconds}s` : `${Math.round(seconds / 60)}m` });
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError(signal.reason));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal.reason));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Coordinates single-URL fetch caching and singleflight coalescing without letting
 * narrower concurrent requests clobber wider in-flight trackers or wider/uncapped cache entries.
 */
export class FetchCoordinator {
  private readonly inflight = new Map<string, FetchInflightEntry>();

  constructor(
    private readonly cache: ResultCache | undefined,
    private readonly fetchTtlMs: number,
  ) {}

  async fetchSingleUrl(
    url: string,
    quality: AutoQuality,
    maxChars: number,
    truncateOpts: TruncateOptions,
    isBatch: boolean,
    runChainForChars: (requestChars: number, signal: AbortSignal) => Promise<unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) throw abortError(signal.reason);
    // Read one character beyond the window (and at least 500 chars so small batch budgets do not trigger thin-page fallbacks).
    const baseChars = Math.max(500, (truncateOpts.offset ?? 0) + maxChars + 1);
    const requestChars = truncateOpts.section ? Math.max(baseChars, 100_000) : baseChars;
    const hintContext = {
      ...(isBatch ? { isBatch: true } : {}),
      ...(truncateOpts.section ? { section: truncateOpts.section } : {}),
    };
    // One cached read serves later pages and sections of the same document while it covers them.
    const key = cacheKey("fetch_auto:v2", { url, quality });
    const hit = this.cache?.get(key);
    const cached = hit?.value as FetchCacheEntry | undefined;
    if (hit && cached?.output && coversRequest(cached.output, cached.requestChars ?? 0, requestChars, cached.providerCapped)) {
      return truncateBody(markCached(cached.output, hit.ageMs), maxChars, truncateOpts, "readable", hintContext);
    }

    const activeFetch = this.inflight.get(key);
    if (activeFetch && activeFetch.requestChars >= requestChars) {
      return this.joinInflight(key, activeFetch, maxChars, truncateOpts, hintContext, signal);
    }

    const controller = new AbortController();
    const tracker: FetchInflightEntry = {
      requestChars,
      controller,
      waiters: 0,
      promise: (async () => {
        const output = await runChainForChars(requestChars, controller.signal);
        const readable = succeeded(output);
        if (readable) {
          const provider = (output as { structuredContent?: { route?: { provider?: string } } })?.structuredContent?.route?.provider;
          const providerCapped = provider ? CAPPED_FETCH_PROVIDERS.has(provider) : true;
          this.writeCacheIfWider(key, { output, requestChars, providerCapped });
        }
        return { output, readable };
      })().finally(() => {
        if (this.inflight.get(key) === tracker) this.inflight.delete(key);
      }),
    };
    // Prevent unhandled rejection when every waiter aborts before the underlying fetch rejects.
    void tracker.promise.catch(() => undefined);
    // Never clobber an active wider inflight tracker with a narrower one.
    if (!activeFetch || requestChars >= activeFetch.requestChars) {
      this.inflight.set(key, tracker);
    }
    return this.joinInflight(key, tracker, maxChars, truncateOpts, hintContext, signal);
  }

  private async joinInflight(
    key: string,
    entry: FetchInflightEntry,
    maxChars: number,
    truncateOpts: TruncateOptions,
    hintContext: { isBatch?: boolean; section?: string },
    signal?: AbortSignal,
  ): Promise<unknown> {
    entry.waiters += 1;
    let released = false;
    const release = (abortIfEmpty: boolean): void => {
      if (released) return;
      released = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (abortIfEmpty && entry.waiters === 0 && !entry.controller.signal.aborted) {
        if (this.inflight.get(key) === entry) this.inflight.delete(key);
        entry.controller.abort(signal?.reason);
      }
    };
    const onAbort = (): void => release(true);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const { output, readable } = await awaitWithSignal(entry.promise, signal);
      return truncateBody(output, maxChars, truncateOpts, readable ? "readable" : "partial", hintContext);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      release(false);
    }
  }

  private writeCacheIfWider(key: string, next: FetchCacheEntry): void {
    if (!this.cache) return;
    const existing = this.cache.get(key)?.value as FetchCacheEntry | undefined;
    if (existing?.output) {
      // Never overwrite an uncapped fresh cache entry with a capped one, or a wider capped entry with a narrower one.
      if (existing.providerCapped === false && next.providerCapped !== false) return;
      if (next.providerCapped !== false && (existing.requestChars ?? 0) > (next.requestChars ?? 0)) return;
    }
    this.cache.set(key, next, this.fetchTtlMs);
  }
}
