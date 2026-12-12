import { cacheKey, type ResultCache } from "./cache.js";
import type { KeylessPolicy } from "./config.js";
import { abortError } from "./errors.js";
import { selectedText, truncateBody, type TruncateOptions } from "./fetching.js";
import { updateAutoMetadata } from "./provenance.js";
import { succeeded } from "./result-postprocess.js";
import type { AutoQuality } from "./routes.js";
import { Singleflight } from "./singleflight.js";
import type { RoutingPreset } from "./types.js";

export interface FetchCacheEntry {
  output?: unknown;
  requestChars?: number;
  providerCapped?: boolean;
}

/** Fetch providers that accept and enforce a max-characters cap on their response. */
export const CAPPED_FETCH_PROVIDERS = new Set(["exa", "parallel"]);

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
    policy?: { keylessPolicy: KeylessPolicy; preset: RoutingPreset; sources?: string[] },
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
    // One cached read serves later pages and sections of the same document while it covers them.
    const key = cacheKey("fetch_auto:v3", { url, quality, sources: policy?.sources, keylessPolicy: policy?.keylessPolicy ?? "standard" });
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
      const flight = new Singleflight(async (sharedSignal) => {
        const output = await runChainForChars(requestChars, sharedSignal);
        const readable = succeeded(output);
        const provider = (output as { structuredContent?: { route?: { provider?: string } } })?.structuredContent?.route?.provider;
        const providerCapped = provider ? CAPPED_FETCH_PROVIDERS.has(provider) : true;
        if (readable && !sharedSignal.aborted) {
          this.writeCacheIfWider(key, { output, requestChars, providerCapped });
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
    return truncateBody(scoped, maxChars, truncateOpts, readable ? "readable" : "partial", {
      ...hintContext, previous: cached?.output, fullDocument: !providerCapped,
    });
  }

  private writeCacheIfWider(key: string, next: FetchCacheEntry): void {
    if (next.providerCapped === false) {
      this.cache?.set(key, next, this.fetchTtlMs);
      return;
    }
    this.cache?.set(key, next, this.fetchTtlMs, (current) => {
      const existing = current as FetchCacheEntry | undefined;
      if (!existing?.output) return true;
      return existing.providerCapped !== false && (existing.requestChars ?? 0) <= (next.requestChars ?? 0);
    });
  }
}
