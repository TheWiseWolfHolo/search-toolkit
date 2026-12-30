import { cacheKey, type ResultCache } from "./cache.js";
import type { KeylessPolicy } from "./config.js";
import { abortError } from "./errors.js";
import { canUseStale } from "./routing-runner.js";
import { allocatePageBudgets, fetchBudget, selectedText, truncateBody, type TruncateOptions } from "./fetching.js";
import { updateAutoMetadata } from "./provenance.js";
import { DERIVED_CAPPED_FETCH_PROVIDERS } from "./providers/definitions.js";
import { payloadRecordOf, succeeded } from "./result-postprocess.js";
import type { AutoQuality } from "./routes.js";
import { Singleflight } from "./singleflight.js";
import type { FetchCursorStore, ResolveFetchCursorAuth } from "./fetch-cursors.js";
import type { BackgroundWorkTracker } from "./work-tracker.js";
import type { RoutingPreset } from "./types.js";

export interface FetchCacheEntry {
  output?: unknown;
  requestChars?: number;
  providerCapped?: boolean;
  startedUs?: number;
  windowEnd?: number;
}

/** Fetch providers that accept and enforce a max-characters cap on their response. */
export const CAPPED_FETCH_PROVIDERS: ReadonlySet<string> = DERIVED_CAPPED_FETCH_PROVIDERS;

interface FetchInflightEntry {
  requestChars: number;
  flight: Singleflight<ReadResult>;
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

interface ReadResult {
  output: unknown;
  readable: boolean;
  providerCapped: boolean;
  requestChars: number;
  previous?: unknown;
}

interface FetchPolicy {
  keylessPolicy: KeylessPolicy;
  preset: RoutingPreset;
  sources?: string[];
  getSources?: () => string[];
  sourcesForUrl?: (url: string) => string[];
  cursorAuth?: ResolveFetchCursorAuth;
}

export { fetchBudget } from "./fetching.js";

/** Share raw reads, then select, validate continuation and slice separately for each caller. */
export class FetchCoordinator {
  private readonly inflight = new Map<string, Set<FetchInflightEntry>>();
  private latestStartUs = 0;

  constructor(
    private readonly cache: ResultCache | undefined,
    private readonly fetchTtlMs: number,
    private readonly isProviderCapped: (provider: string) => boolean = (provider) => CAPPED_FETCH_PROVIDERS.has(provider),
    private readonly options: { tracker?: BackgroundWorkTracker; cursors?: FetchCursorStore; prefetchChars?: number } = {},
  ) {}

  private readonly track = (promise: Promise<unknown>) => {
    this.options.tracker?.track(promise, { critical: true });
  };

  private async read(
    url: string, quality: AutoQuality, maxChars: number, options: TruncateOptions,
    dispatch: (requestChars: number, signal: AbortSignal) => Promise<unknown>,
    signal?: AbortSignal, policy?: FetchPolicy,
  ): Promise<ReadResult> {
    if (signal?.aborted) throw abortError(signal.reason);
    const requestChars = fetchBudget(maxChars, options, this.options.prefetchChars);
    const sources = policy?.sourcesForUrl?.(url) ?? policy?.getSources?.() ?? policy?.sources;
    // parseFetchUrls already stripped ordinary anchors. Query order and tracking-like fields can select a different page.
    const key = cacheKey("fetch_auto:v4", {
      url, quality, sources, keylessPolicy: policy?.keylessPolicy ?? "standard",
      principalScope: policy?.cursorAuth?.principalScope, policyDigest: policy?.cursorAuth?.policyDigest,
    });
    const hit = options.noCache ? undefined : this.cache?.get(key, this.fetchTtlMs);
    const cached = hit?.value as FetchCacheEntry | undefined;
    const offset = options.offset ?? 0;
    const reuse = (entry: FetchCacheEntry, ageMs: number, stale = false): ReadResult | undefined => {
      if (!entry.output || !coversRequest(entry.output, entry.requestChars ?? 0, requestChars, entry.providerCapped)) return;
      const output = markCached(entry.output, ageMs, policy?.preset);
      return { output: stale ? updateAutoMetadata(output, { stale: true }) : output, readable: true,
        providerCapped: entry.providerCapped !== false, requestChars: entry.requestChars ?? 0 };
    };
    // A legacy unguarded jump past the displayed window needs a fresh prefix check on capped readers.
    const jump = !options.continuation && cached?.providerCapped && offset > (cached.windowEnd ?? Infinity);
    if (hit && cached && !jump) {
      const result = reuse(cached, hit.ageMs);
      if (result) return result;
    }
    const flightKey = `${options.noCache ? "live" : "read"}:${key}`;
    const active = this.inflight.get(flightKey) ?? new Set<FetchInflightEntry>();
    // A known routing policy guarantees the same prefetch request. For arbitrary callbacks
    // the caller's display window is the only guaranteed width.
    const width = sources || options.section || options.find || options.view === "outline" ? requestChars : offset + maxChars;
    let tracker = [...active].find((item) => item.requestChars >= width);
    if (!tracker) {
      const startedUs = Math.max(this.latestStartUs + 1, Math.round((performance.timeOrigin + performance.now()) * 1000));
      this.latestStartUs = startedUs;
      const created: FetchInflightEntry = {
        requestChars: width,
        flight: new Singleflight(async (sharedSignal) => {
          if (sharedSignal.aborted) throw abortError(sharedSignal.reason);
          const output = await dispatch(requestChars, sharedSignal);
          const readable = succeeded(output);
          const provider = (output as { structuredContent?: { route?: { provider?: string } } })?.structuredContent?.route?.provider;
          const providerCapped = provider ? this.isProviderCapped(provider) : true;
          const payload = payloadRecordOf(output);
          const fixedPrefix = !providerCapped && (payload?.truncated === true || payload?.coverage === "prefix");
          if (readable && !options.noCache && !sharedSignal.aborted && !fixedPrefix) {
            this.writeCacheIfWider(key, { output, requestChars, providerCapped, startedUs, windowEnd: offset + maxChars });
          }
          return { output, readable, providerCapped, requestChars };
        }, () => {
          active.delete(created);
          if (!active.size) this.inflight.delete(flightKey);
        }, this.track),
      };
      active.add(created);
      this.inflight.set(flightKey, active);
      tracker = created;
    }
    try {
      const result = await tracker.flight.join(signal);
      const output = policy ? updateAutoMetadata(result.output, { preset: policy.preset === "balanced" ? undefined : policy.preset }) : result.output;
      return { ...result, output, previous: cached?.output };
    } catch (error) {
      if (!options.noCache && this.fetchTtlMs > 0 && canUseStale(error, signal)) {
        const stale = this.cache?.getStale(key);
        const fallback = stale?.stale && reuse(stale.value as FetchCacheEntry, stale.ageMs, true);
        if (fallback) return fallback;
      }
      throw error;
    }
  }

  private render(url: string, read: ReadResult, budget: number, options: TruncateOptions, isBatch: boolean, policy?: FetchPolicy): unknown {
    const { output, readable, providerCapped, requestChars, previous } = read;
    const data = payloadRecordOf(output);
    const payloadCapped = data?.truncated === true || data?.coverage === "prefix";
    const prefixOnly = !providerCapped && payloadCapped;
    const readerCapped = providerCapped && readable && (payloadCapped || (selectedText(output)?.length ?? 0) >= requestChars);
    const fullDocument = !providerCapped && !prefixOnly;
    const route = (output as { structuredContent?: { route?: { provider: string; tool: string } } })?.structuredContent?.route;
    const auth = policy?.cursorAuth;
    const cursors = this.options.cursors;
    return truncateBody(output, budget, options, readable ? "readable" : "partial", {
      url, isBatch, previous, fullDocument, prefixOnly, readerCapped,
      ...(cursors && auth && route ? {
        issueCursor: (nextOffset, revision) => {
          try {
            return cursors.issue({
              ...auth, url, nextOffset, revision, fullDocument, provider: route.provider, tool: route.tool,
              section: options.section, findQuery: options.find,
            });
          } catch {
            // Cursor persistence is best-effort; never discard an already-fetched page on SQLite lock/readonly errors.
            return undefined;
          }
        },
      } : {}),
    });
  }

  async fetchSingleUrl(
    url: string, quality: AutoQuality, maxChars: number, options: TruncateOptions, isBatch: boolean,
    dispatch: (requestChars: number, signal: AbortSignal) => Promise<unknown>,
    signal?: AbortSignal, policy?: FetchPolicy,
  ): Promise<unknown> {
    const result = await this.read(url, quality, maxChars, options, dispatch, signal, policy);
    return this.render(url, result, maxChars, options, isBatch, policy);
  }

  async fetchBatchUrls(
    urls: string[], quality: AutoQuality, totalChars: number, options: TruncateOptions,
    runBatchUncached: (urls: string[], requestChars: number, signal: AbortSignal) => Promise<Map<string, PromiseSettledResult<unknown>>>,
    signal?: AbortSignal, policy?: FetchPolicy,
  ): Promise<PromiseSettledResult<unknown>[]> {
    const misses: string[] = [];
    let group: Singleflight<Map<string, PromiseSettledResult<unknown>>> | undefined;
    const reads = await Promise.allSettled(urls.map((url) => this.read(url, quality, totalChars, options,
      async (chars, pageSignal) => {
        // Per-page work is queued before the shared batch microtask. Each page holds one independent lease.
        misses.push(url);
        group ??= new Singleflight((batchSignal) => runBatchUncached(misses, chars, batchSignal), () => {}, this.track);
        const result = (await group.join(pageSignal)).get(url);
        if (!result) throw new Error(`No fetch outcome recorded for ${url}`);
        if (result.status === "rejected") throw result.reason;
        return result.value;
      }, signal, policy)));
    if (signal?.aborted) throw abortError(signal.reason);
    const budgets = allocatePageBudgets(reads.map((read) => read.status === "fulfilled"
      ? selectedText(read.value.output, options.section)?.length ?? 0 : 0), totalChars);
    return reads.map((read, i) => read.status === "rejected" ? read : {
      status: "fulfilled", value: this.render(urls[i]!, read.value, budgets[i]!, options, true, policy),
    });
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
