import { cacheKey, type ResultCache } from "./cache.js";
import type { KeylessPolicy } from "./config.js";
import { abortError } from "./errors.js";
import { selectedText, truncateBody, type TruncateOptions } from "./fetching.js";
import { updateAutoMetadata } from "./provenance.js";
import { DERIVED_CAPPED_FETCH_PROVIDERS } from "./providers/definitions.js";
import { payloadRecordOf, succeeded } from "./result-postprocess.js";
import type { AutoQuality } from "./routes.js";
import { Singleflight } from "./singleflight.js";
import type { RoutingPreset } from "./types.js";

export interface FetchCacheEntry {
  output?: unknown;
  requestChars?: number;
  providerCapped?: boolean;
  startedUs?: number;
}

/** Fetch providers that accept and enforce a max-characters cap on their response. */
export const CAPPED_FETCH_PROVIDERS: ReadonlySet<string> = DERIVED_CAPPED_FETCH_PROVIDERS;

interface FetchInflightEntry {
  requestChars: number;
  flight: Singleflight<{ output: unknown; readable: boolean; providerCapped: boolean }>;
}

/**
 * A cached page serves a request when the answering reader returned the whole page
 * uncapped, or when a capped reader fetched at least as many characters as requested.
 */
export function coversRequest(output: unknown, cachedChars: number, wantedChars: number, providerCapped = true): boolean {
  if (!providerCapped) return true;
  if (cachedChars >= wantedChars) return true;
  return (selectedText(output)?.length ?? 0) >= wantedChars;
}

/** Say in the route block that this answer was reused, and how old it is. */
export function markCached(output: unknown, ageMs: number, preset?: RoutingPreset): unknown {
  const seconds = Math.max(0, Math.round(ageMs / 1000));
  return updateAutoMetadata(output, {
    cached: seconds < 60 ? `${seconds}s` : `${Math.round(seconds / 60)}m`,
    ...(preset ? { preset: preset === "balanced" ? undefined : preset } : {}),
  });
}

/**
 * Coordinates single-URL fetch caching and singleflight coalescing without letting
 * narrower concurrent requests clobber wider in-flight trackers or wider/uncapped cache entries.
 */
export class FetchCoordinator {
  private readonly inflight = new Map<string, FetchInflightEntry>();
  private latestStartUs = 0;

  constructor(
    private readonly cache: ResultCache | undefined,
    private readonly fetchTtlMs: number,
    private readonly isProviderCapped: (provider: string) => boolean = (provider) => CAPPED_FETCH_PROVIDERS.has(provider),
  ) {}

  async fetchSingleUrl(
    url: string,
    quality: AutoQuality,
    maxChars: number,
    truncateOpts: TruncateOptions,
    isBatch: boolean,
    runChainForChars: (requestChars: number, signal: AbortSignal) => Promise<unknown>,
    signal?: AbortSignal,
    policy?: { keylessPolicy: KeylessPolicy; preset: RoutingPreset; sources?: string[]; getSources?: () => string[] },
  ): Promise<unknown> {
    if (signal?.aborted) throw abortError(signal.reason);
    // Read one character beyond the window (and at least 500 chars so small batch budgets do not trigger thin-page fallbacks).
    const baseChars = Math.max(500, (truncateOpts.offset ?? 0) + maxChars + 1);
    const requestChars = truncateOpts.section ? Math.max(baseChars, 100_000) : baseChars;
    const hintContext = {
      url,
      ...(isBatch ? { isBatch: true } : {}),
      ...(truncateOpts.section ? { section: truncateOpts.section } : {}),
    };
    const buildKey = () => cacheKey("fetch_auto:v3", {
      url,
      quality,
      sources: policy?.getSources ? policy.getSources() : policy?.sources,
      keylessPolicy: policy?.keylessPolicy ?? "standard",
    });
    // One cached read serves later pages and sections of the same document while it covers them.
    const key = buildKey();
    const hit = this.cache?.get(key, this.fetchTtlMs);
    const cached = hit?.value as FetchCacheEntry | undefined;
    if (hit && cached?.output && coversRequest(cached.output, cached.requestChars ?? 0, requestChars, cached.providerCapped)) {
      return truncateBody(markCached(cached.output, hit.ageMs, policy?.preset), maxChars, truncateOpts, "readable", {
        ...hintContext, fullDocument: cached.providerCapped === false,
      });
    }

    const activeFetch = this.inflight.get(key);
    let tracker = activeFetch;
    if (!tracker || tracker.requestChars < requestChars) {
      // Compare dispatch times across instances in the same host's cache. Break local clock ties in request order.
      const startedUs = Math.max(this.latestStartUs + 1, Math.round((performance.timeOrigin + performance.now()) * 1000));
      this.latestStartUs = startedUs;
      const flight = new Singleflight(async (sharedSignal) => {
        const output = await runChainForChars(requestChars, sharedSignal);
        const readable = succeeded(output);
        const provider = (output as { structuredContent?: { route?: { provider?: string } } })?.structuredContent?.route?.provider;
        const providerCapped = provider ? this.isProviderCapped(provider) : true;
        if (readable && !sharedSignal.aborted && payloadRecordOf(output)?.truncated !== true) {
          this.writeCacheIfWider(buildKey(), { output, requestChars, providerCapped, startedUs });
        }
        return { output, readable, providerCapped };
      }, () => {
        if (this.inflight.get(key)?.flight === flight) this.inflight.delete(key);
      });
      tracker = { requestChars, flight };
      this.inflight.set(key, tracker);
    }
    const { output, readable, providerCapped } = await tracker.flight.join(signal);
    const scoped = policy ? updateAutoMetadata(output, { preset: policy.preset === "balanced" ? undefined : policy.preset }) : output;
    const prefixOnly = payloadRecordOf(output)?.truncated === true;
    return truncateBody(scoped, maxChars, truncateOpts, readable ? "readable" : "partial", {
      ...hintContext, previous: cached?.output, fullDocument: !providerCapped && !prefixOnly, prefixOnly,
    });
  }

  /**
   * Coordinates multi-URL batch fetching:
   * 1. Serves per-URL cache hits immediately.
   * 2. Joins any already in-flight single-URL fetches whose budget covers the request.
   * 3. Dispatches all remaining uncached URLs through `runBatchUncached` (which uses native batch APIs),
   *    caching each readable page under the exact same single-URL cache key so later pagination/section reads hit cache.
   */
  async fetchBatchUrls(
    urls: string[],
    quality: AutoQuality,
    perUrlChars: number,
    truncateOpts: TruncateOptions,
    runBatchUncached: (
      uncachedUrls: string[],
      requestChars: number,
      signal: AbortSignal,
    ) => Promise<Map<string, PromiseSettledResult<unknown>>>,
    signal?: AbortSignal,
    policy?: { keylessPolicy: KeylessPolicy; preset: RoutingPreset; sourcesForUrl?: (url: string) => string[] },
  ): Promise<PromiseSettledResult<unknown>[]> {
    if (signal?.aborted) throw abortError(signal.reason);
    const baseChars = Math.max(500, (truncateOpts.offset ?? 0) + perUrlChars + 1);
    const requestChars = truncateOpts.section ? Math.max(baseChars, 100_000) : baseChars;
    const outcomes = new Map<string, PromiseSettledResult<unknown>>();
    const inflightJoins: Array<Promise<void>> = [];
    const uncachedUrls: string[] = [];
    const cacheKeys = new Map<string, string>();
    const previousCached = new Map<string, unknown>();

    for (const url of urls) {
      const hintContext = {
        url,
        isBatch: true,
        ...(truncateOpts.section ? { section: truncateOpts.section } : {}),
      };
      const key = cacheKey("fetch_auto:v3", {
        url,
        quality,
        sources: policy?.sourcesForUrl?.(url),
        keylessPolicy: policy?.keylessPolicy ?? "standard",
      });
      cacheKeys.set(url, key);
      const hit = this.cache?.get(key, this.fetchTtlMs);
      const cached = hit?.value as FetchCacheEntry | undefined;
      if (cached?.output) previousCached.set(url, cached.output);
      if (hit && cached?.output && coversRequest(cached.output, cached.requestChars ?? 0, requestChars, cached.providerCapped)) {
        outcomes.set(url, {
          status: "fulfilled",
          value: truncateBody(markCached(cached.output, hit.ageMs, policy?.preset), perUrlChars, truncateOpts, "readable", {
            ...hintContext, fullDocument: cached.providerCapped === false,
          }),
        });
        continue;
      }
      const activeFetch = this.inflight.get(key);
      if (activeFetch && activeFetch.requestChars >= requestChars) {
        inflightJoins.push(
          activeFetch.flight.join(signal).then(
            ({ output, readable, providerCapped }) => {
              const scoped = policy ? updateAutoMetadata(output, { preset: policy.preset === "balanced" ? undefined : policy.preset }) : output;
              const prefixOnly = payloadRecordOf(output)?.truncated === true;
              outcomes.set(url, {
                status: "fulfilled",
                value: truncateBody(scoped, perUrlChars, truncateOpts, readable ? "readable" : "partial", {
                  ...hintContext, previous: cached?.output, fullDocument: !providerCapped && !prefixOnly, prefixOnly,
                }),
              });
            },
            (reason: unknown) => {
              outcomes.set(url, { status: "rejected", reason });
            },
          ),
        );
        continue;
      }
      uncachedUrls.push(url);
    }

    if (uncachedUrls.length) {
      const startedUs = Math.max(this.latestStartUs + 1, Math.round((performance.timeOrigin + performance.now()) * 1000));
      this.latestStartUs = startedUs;
      const batchController = new AbortController();
      const onAbort = () => batchController.abort(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const batchResults = await runBatchUncached(uncachedUrls, requestChars, batchController.signal);
        for (const url of uncachedUrls) {
          const outcome = batchResults.get(url);
          if (!outcome) {
            outcomes.set(url, { status: "rejected", reason: new Error(`No fetch outcome recorded for ${url}`) });
            continue;
          }
          if (outcome.status === "rejected") {
            outcomes.set(url, outcome);
            continue;
          }
          const output = outcome.value;
          const readable = succeeded(output);
          const provider = (output as { structuredContent?: { route?: { provider?: string } } })?.structuredContent?.route?.provider;
          const providerCapped = provider ? this.isProviderCapped(provider) : true;
          const writeKey = policy?.sourcesForUrl
            ? cacheKey("fetch_auto:v3", {
                url,
                quality,
                sources: policy.sourcesForUrl(url),
                keylessPolicy: policy.keylessPolicy ?? "standard",
              })
            : cacheKeys.get(url)!;
          if (readable && !batchController.signal.aborted && payloadRecordOf(output)?.truncated !== true) {
            this.writeCacheIfWider(writeKey, { output, requestChars, providerCapped, startedUs });
          }
          const scoped = policy ? updateAutoMetadata(output, { preset: policy.preset === "balanced" ? undefined : policy.preset }) : output;
          const prefixOnly = payloadRecordOf(output)?.truncated === true;
          outcomes.set(url, {
            status: "fulfilled",
            value: truncateBody(scoped, perUrlChars, truncateOpts, readable ? "readable" : "partial", {
              url,
              isBatch: true,
              ...(truncateOpts.section ? { section: truncateOpts.section } : {}),
              previous: previousCached.get(url),
              fullDocument: !providerCapped && !prefixOnly,
              prefixOnly,
            }),
          });
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    }

    if (inflightJoins.length) await Promise.all(inflightJoins);
    if (signal?.aborted) throw abortError(signal.reason);
    return urls.map((url) => outcomes.get(url) ?? { status: "rejected", reason: new Error(`Missing fetch result for ${url}`) });
  }

  private writeCacheIfWider(key: string, next: FetchCacheEntry): void {
    this.cache?.set(key, next, this.fetchTtlMs, (current) => {
      const existing = current as FetchCacheEntry | undefined;
      if (!existing?.output) return true;
      if ((existing.startedUs ?? 0) >= (next.startedUs ?? 0)) return false;
      if (next.providerCapped === false) return true;
      return existing.providerCapped !== false && (existing.requestChars ?? 0) <= (next.requestChars ?? 0);
    });
  }
}
