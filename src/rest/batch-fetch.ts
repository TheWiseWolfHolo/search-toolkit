import {
  abortError, classifyFailure, InvalidRequestError, isAbortError, PlanLimitError, TargetPageError,
} from "../errors.js";
import type { NormalizedFetchPage, NormalizedFetchPageError } from "../types.js";
import { stripPageAnchor } from "../url-utils.js";
import { formatExtractedPage } from "./base.js";

export function canonicalFetchUrlKey(raw: string): string {
  try {
    const parsed = new URL(raw.trim());
    stripPageAnchor(parsed);
    return parsed.toString();
  } catch {
    return raw.trim();
  }
}

export function slashNormalizedFetchUrlKey(raw: string): string {
  try {
    const parsed = new URL(raw.trim());
    stripPageAnchor(parsed);
    if (parsed.pathname.length > 1) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, "");
    }
    return parsed.toString();
  } catch {
    return raw.trim().replace(/\/+$/, "");
  }
}

export interface RequestedUrlMatcher {
  /** Match an upstream URL (or finalUrl) back to the exact requested URL. Returns undefined on miss (never the raw candidate). */
  match(candidateUrl: string | undefined, finalUrl?: string): string | undefined;
  /** Single-URL fallback when upstream omitted/rewrote the URL completely on a 1-URL request. */
  matchOrSingle(candidateUrl: string | undefined, finalUrl?: string): string | undefined;
}

/**
 * Shared URL matcher for all 9 multi-URL batch fetch adapters and `fetching.ts`.
 * Priority: exact requested string -> anchor-stripped canonical URL -> unique trailing-slash-stripped URL.
 */
export function createRequestedUrlMatcher(requestedUrls: readonly string[]): RequestedUrlMatcher {
  const exactSet = new Set(requestedUrls);
  const byCanonical = new Map<string, string>();
  const bySlashNormalized = new Map<string, string | null>();
  for (const req of requestedUrls) {
    byCanonical.set(canonicalFetchUrlKey(req), req);
    const slashKey = slashNormalizedFetchUrlKey(req);
    bySlashNormalized.set(slashKey, bySlashNormalized.has(slashKey) ? null : req);
  }

  const lookup = (candidate: string | undefined): string | undefined => {
    if (!candidate) return undefined;
    const trimmed = candidate.trim();
    if (!trimmed) return undefined;
    if (exactSet.has(trimmed)) return trimmed;
    const exact = byCanonical.get(canonicalFetchUrlKey(trimmed));
    if (exact) return exact;
    const relaxed = bySlashNormalized.get(slashNormalizedFetchUrlKey(trimmed));
    return relaxed ?? undefined;
  };

  const match = (candidateUrl: string | undefined, finalUrl?: string): string | undefined =>
    lookup(candidateUrl) ?? lookup(finalUrl);

  return {
    match,
    matchOrSingle(candidateUrl: string | undefined, finalUrl?: string): string | undefined {
      return match(candidateUrl, finalUrl) ?? (requestedUrls.length === 1 ? requestedUrls[0] : undefined);
    },
  };
}

export interface ConcurrencyOptions {
  signal?: AbortSignal | undefined;
  /**
   * Abort remaining queued work immediately when a worker fails with a pool/provider-wide fault
   * (401/402/429/5xx/policy) instead of burning remaining URLs in the batch.
   */
  failFastOnProviderFault?: boolean;
}

/**
 * Bounded-concurrency worker pool with optional fast-fail circuit breaker on key/provider faults.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number, signal: AbortSignal) => Promise<R>,
  options: ConcurrencyOptions = {},
): Promise<Array<PromiseSettledResult<R>>> {
  if (options.signal?.aborted) throw abortError(options.signal.reason);
  const results = new Array<PromiseSettledResult<R>>(items.length);
  if (!items.length) return results;

  const controller = new AbortController();
  let fatalError: unknown;
  let aborted = false;

  const onParentAbort = () => {
    aborted = true;
    controller.abort(options.signal?.reason);
  };
  if (options.signal) {
    options.signal.addEventListener("abort", onParentAbort, { once: true });
  }

  let nextIndex = 0;
  const maxWorkers = Math.max(1, Math.min(Math.floor(concurrency), items.length));

  const runWorker = async () => {
    while (nextIndex < items.length) {
      if (aborted || controller.signal.aborted) return;
      const current = nextIndex;
      nextIndex += 1;
      try {
        const value = await worker(items[current]!, current, controller.signal);
        results[current] = { status: "fulfilled", value };
      } catch (error) {
        if (options.signal?.aborted || isAbortError(error, options.signal)) {
          aborted = true;
          controller.abort(options.signal?.reason ?? error);
          results[current] = { status: "rejected", reason: abortError(options.signal?.reason ?? error) };
          return;
        }
        results[current] = { status: "rejected", reason: error };
        if (options.failFastOnProviderFault) {
          const failure = classifyFailure(error);
          if (
            failure.benchKey
            || failure.kind === "shared_rate_limit"
            || failure.kind === "account_exhausted"
            || failure.kind === "policy_block"
            || (failure.status !== undefined && failure.status >= 500)
          ) {
            if (fatalError === undefined) fatalError = error;
            controller.abort(error);
            return;
          }
        }
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: maxWorkers }, () => runWorker()));
  } finally {
    if (options.signal) {
      options.signal.removeEventListener("abort", onParentAbort);
    }
  }

  if (options.signal?.aborted) throw abortError(options.signal.reason);

  // Fill any unstarted items when fast-fail aborted remaining slots.
  for (let i = 0; i < results.length; i += 1) {
    if (!results[i]) {
      results[i] = {
        status: "rejected",
        reason: fatalError ?? new Error("Batch aborted after fatal provider error"),
      };
    }
  }
  return results;
}

export interface FinalizeBatchFetchInput {
  label: string;
  requestedUrls: readonly string[];
  pages: readonly NormalizedFetchPage[];
  errors: readonly NormalizedFetchPageError[];
  warnings?: readonly string[] | undefined;
  /** Optional raw payload extras preserved on the returned object (e.g. creditsUsed, requestId). */
  extra?: Record<string, unknown> | undefined;
  /** Custom omission message when an upstream drops a requested URL silently. */
  omittedMessage?: string;
  /** Optional per-page section renderer (defaults to formatExtractedPage). */
  formatSection?: (page: NormalizedFetchPage, index: number) => string;
}

/**
 * Unify post-processing for all multi-URL batch fetch adapters:
 * - Aligns pages & errors back to requestedUrls without silent drops.
 * - Computes strict sharedStatus (only propagates status to outer TargetPageError when ALL errors share it).
 * - Avoids putting raw URL paths (e.g. /robots.txt) into TargetPageError.message so isTerminalPageError never misfires.
 * - Propagates single-URL coverage/truncated/excerptOnly flags to top-level so single & batch paths agree.
 */
export function finalizeBatchFetch(input: FinalizeBatchFetchInput): Record<string, unknown> {
  const { label, requestedUrls, pages, errors, warnings, extra, omittedMessage, formatSection } = input;
  const seenPages = new Set<string>(pages.map((p) => p.url));
  const seenErrors = new Set<string>(errors.map((e) => e.url));
  const fullErrors: NormalizedFetchPageError[] = [...errors];

  for (const url of requestedUrls) {
    if (!seenPages.has(url) && !seenErrors.has(url)) {
      fullErrors.push({
        url,
        error: omittedMessage ?? `${label} omitted target page from response`,
      });
    }
  }

  if (pages.length === 0) {
    if (fullErrors.length > 0 && fullErrors.every((e) => e.scope === "request" || e.code === "invalid_url")) {
      throw new InvalidRequestError(fullErrors.map((e) => `${e.url}: ${e.error}`).join("; "));
    }
    if (fullErrors.length > 0 && fullErrors.every((e) => e.code === "plan_limit")) {
      throw new PlanLimitError(new Error(fullErrors.map((e) => `${e.url}: ${e.error}`).join("; ")));
    }
    const statuses = fullErrors.map((e) => e.status);
    const sharedStatus = statuses.length > 0
      && statuses[0] !== undefined
      && statuses.every((s) => s === statuses[0])
      ? statuses[0]
      : undefined;
    const summary = fullErrors.length === 1
      ? `${label} failed: ${fullErrors[0]!.error}`
      : fullErrors.length > 1
        ? `${label} failed for ${fullErrors.length} URLs: ${fullErrors.map((e) => e.error).join("; ")}`
        : `${label} returned no readable content`;
    throw new TargetPageError(summary, sharedStatus, fullErrors);
  }

  const normalizedPages: NormalizedFetchPage[] = pages.map((page) => {
    const coverage = page.coverage
      ?? (page.excerptOnly ? "excerpt" : page.truncated ? "prefix" : undefined);
    return coverage && !page.coverage ? { ...page, coverage } : page;
  });

  const sections = normalizedPages.map((page, index) => formatSection
    ? formatSection(page, index)
    : formatExtractedPage({
        url: page.finalUrl ?? page.url,
        body: page.text,
        ...(page.title ? { title: page.title } : {}),
        ...(page.date ? { date: page.date } : {}),
        ...(page.links?.length ? { links: page.links } : {}),
      }));

  const text = sections.join("\n\n---\n\n");
  const singlePage = normalizedPages.length === 1 && fullErrors.length === 0 ? normalizedPages[0] : undefined;

  return {
    text,
    ...(singlePage?.title ? { title: singlePage.title } : {}),
    ...(singlePage?.date ? { date: singlePage.date } : {}),
    ...(singlePage?.truncated ? { truncated: true } : {}),
    ...(singlePage?.excerptOnly ? { excerptOnly: true } : {}),
    ...(singlePage?.coverage ? { coverage: singlePage.coverage } : {}),
    batchPages: normalizedPages,
    ...(fullErrors.length ? { batchErrors: fullErrors } : {}),
    ...(warnings?.length ? { warnings: [...warnings] } : {}),
    ...(extra ?? {}),
  };
}
