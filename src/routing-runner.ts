import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  abortError, classifyFailure, HttpError, InvalidRequestError, isQuotaExhausted,
  shouldFailoverProvider, statusFromError, textOfContent, ToolResultError,
} from "./errors.js";
import { bodyText, isUsableFetchText } from "./fetching.js";
import { eligibleSlots } from "./keys.js";
import { mergeItems } from "./merge.js";
import {
  attachRouteMetadata, bodyBlocks, cleanError, isToolErrorResult, routeBlock, type Route,
} from "./provenance.js";
import { renderItems } from "./render.js";
import { itemsOf } from "./result-postprocess.js";
import { isVercelParallelFree, isVercelParallelPromotionActive } from "./rest/providers/vercel-gateway.js";
import { FLAKY_SCORE, penaltyFor, type RotationStore } from "./rotation.js";
import type { AutoCandidate } from "./routes.js";
import type { AutoCapability, CallOptions, SearchItem, ToolBinding, ToolkitConfig } from "./types.js";

export interface AutoAttempt {
  provider: string;
  tool: string;
  candidateRank: number;
  outcome: "success" | "error" | "empty" | "skipped" | "cancelled";
  status?: number;
}

export interface ChainSpec {
  tool: string;
  capability: AutoCapability;
  maxProviders: number;
  meta: Record<string, unknown>;
  emptyError: string;
  /** Speculatively launch a distinct-index/provider backup when the primary exceeds this many ms (0 disables). */
  hedgeAfterMs?: number;
  /** Soft success test: false means "answered, but nothing usable"; the next provider is tried. */
  usable?: (output: unknown) => boolean;
  /** Extra failures worth trying the next provider for, beyond availability failures. */
  failover?: (error: unknown) => boolean;
  /** Rewrite a provider's answer before it is judged; may throw to move on. */
  transform?: (output: unknown, provider: string) => unknown;
}

export interface RoutedCandidate {
  candidate: AutoCandidate;
  candidateRank: number;
  binding: ToolBinding;
}

export interface ChainHistory {
  attempts: AutoAttempt[];
  fallback?: { entry: RoutedCandidate; output: unknown };
  lastError?: unknown;
}

export interface CrossCheckSummary {
  routes: Route[];
  failed: string[];
  empty: string[];
  status: "complete" | "partial" | "unavailable";
  corroborated: number;
}

export interface RoutingContext {
  config: ToolkitConfig;
  rotation: RotationStore;
  bindings: ReadonlyMap<string, ToolBinding>;
  noteOutcome: (
    provider: string,
    failed: boolean,
    capability?: AutoCapability,
    cooldownMs?: number,
    latencyMs?: number,
  ) => void;
  noteLatency: (provider: string, elapsedMs: number, capability: AutoCapability) => void;
}

const KEYLESS_PROVIDER_NAMES = ["parallel_mcp", "you_mcp", "tavily_keyless", "firecrawl_mcp"] as const;
const KEYLESS_FETCH_PROBES = new Set([
  "parallel_mcp_web_fetch",
  "firecrawl_mcp_firecrawl_scrape",
  "tavily_keyless_fetch",
  "you_mcp_you_extract",
]);
/** Grounding tools that return prose chunks rather than item arrays and must never be paired in crossCheck. */
const NON_ITEM_TOOLS = new Set(["brave_llm_context"]);
/** Maximum failed/empty keyless fetch probes that do not consume the billed `maxProviders` failover budget. */
const MAX_KEYLESS_FETCH_PROBES = 2;
/** Sustained EWMA latency above these thresholds softly demotes a provider behind healthy fast peers. */
const SLOW_LATENCY_MS: Record<AutoCapability, number> = {
  search: 8_000,
  images: 8_000,
  fetch: 15_000,
};

export function keylessRoutes(config: ToolkitConfig, capability: AutoCapability): ReadonlySet<string> {
  return new Set(KEYLESS_PROVIDER_NAMES.filter((name) => {
    const provider = config.providers[name];
    return provider?.enabled && provider.auto.includes(capability);
  }));
}

export function routeCallOptions(config: ToolkitConfig, binding: ToolBinding, signal?: AbortSignal): CallOptions | undefined {
  const allowExhausted = binding.exposed.name === "vercel_parallel_fast"
    && isVercelParallelFree(config.providers[binding.provider]);
  if (!allowExhausted && !signal) return undefined;
  return {
    ...(allowExhausted ? { allowExhausted: true } : {}),
    ...(signal ? { signal } : {}),
  };
}

export function searchIndex(tool: string, provider: string): string {
  if (tool === "vercel_parallel_fast" || provider === "parallel_mcp") return "parallel";
  if (tool === "vercel_deepseek_search") return "deepseek";
  if (provider === "you_mcp") return "you";
  if (provider === "tavily_keyless") return "tavily";
  return provider;
}

/**
 * Fill schema-required metadata fields added by newer upstream MCP servers
 * (such as Firecrawl hosted v2 MCP requiring `objective` on `firecrawl_scrape`)
 * without sending unknown keys to older schemas that reject them.
 */
export function adaptCandidateArguments(tool: Tool, args: Record<string, unknown>): Record<string, unknown> {
  const next = { ...args };
  const required = Array.isArray(tool.inputSchema?.required) ? tool.inputSchema.required : [];
  if (required.includes("objective") && (typeof next.objective !== "string" || !next.objective.trim())) {
    const query = typeof next.query === "string" && next.query.trim() ? next.query.trim() : undefined;
    next.objective = query ?? "Read the main readable content of this web page as clean Markdown.";
  }
  return next;
}

function keylessCooldownMs(error: unknown, isKeyless: boolean): number | undefined {
  if (!isKeyless) return undefined;
  const status = statusFromError(error);
  const exhausted = isQuotaExhausted(error);
  const retryAfterMs = error instanceof HttpError ? error.retryAfterMs : undefined;
  if (exhausted || status === 429 || status === 432 || status === 433 || status === 434 || status === 402) {
    return penaltyFor(status, 0, retryAfterMs, exhausted)?.cooldownMs;
  }
  return undefined;
}

/** Static eligibility is shared by cache lookups and routing. Health only affects live ordering. */
export function configuredRoutes(
  ctx: Pick<RoutingContext, "bindings" | "config">,
  candidates: AutoCandidate[],
  capability: AutoCapability,
) {
  return candidates.flatMap((candidate, index) => {
    const binding = ctx.bindings.get(candidate.name);
    if (!binding) return [];
    if (candidate.name === "vercel_parallel_fast" && !isVercelParallelPromotionActive()) return [];
    const config = ctx.config.providers[binding.provider];
    if (!config?.enabled || !config.auto.includes(capability)) return [];
    const slots = eligibleSlots(config, [binding.upstreamName, binding.exposed.name]);
    if (slots?.length === 0) return [];
    return [{ candidate, candidateRank: index + 1, binding, slots }];
  });
}

export function eligibleBuckets(
  ctx: RoutingContext,
  candidates: AutoCandidate[],
  capability: AutoCapability,
): {
  active: RoutedCandidate[];
  cooling: RoutedCandidate[];
} {
  const matched = configuredRoutes(ctx, candidates, capability);
  // Healthy providers first, then ones failing repeatedly or running persistently slow right now,
  // then ones left only with exhausted keys (worth one last try); cooling providers are kept separate.
  const { failureScores: scores, cooldowns, latencies } = ctx.rotation.providerHealthSnapshot(capability);
  const slowThreshold = SLOW_LATENCY_MS[capability];
  const ready: RoutedCandidate[] = [];
  const flaky: RoutedCandidate[] = [];
  const sunk: RoutedCandidate[] = [];
  const cooling: RoutedCandidate[] = [];
  for (const entry of matched) {
    const provider = entry.binding.provider;
    const config = ctx.config.providers[provider];
    const keys = config?.keys ?? [];
    const { slots } = entry;
    if (keys.length > 0) {
      const allowExhausted = routeCallOptions(ctx.config, entry.binding)?.allowExhausted;
      const summary = ctx.rotation.slotSummary(provider, keys, slots, allowExhausted);
      if (summary.healthy.length === 0) {
        (summary.sunk.length > 0 ? sunk : cooling).push(entry);
        continue;
      }
    } else if (cooldowns.has(provider)) {
      cooling.push(entry);
      continue;
    }
    const isFlaky = (scores.get(provider) ?? 0) >= FLAKY_SCORE;
    const isSlow = (latencies.get(provider) ?? 0) >= slowThreshold;
    if (isFlaky || isSlow) flaky.push(entry);
    else ready.push(entry);
  }
  return { active: [...ready, ...flaky, ...sunk], cooling };
}

type LegOutcome =
  | { kind: "success"; entry: RoutedCandidate; output: unknown; latencyMs: number }
  | { kind: "empty"; entry: RoutedCandidate; output: unknown }
  | { kind: "error"; entry: RoutedCandidate; error: unknown }
  | { kind: "aborted_hedge"; entry: RoutedCandidate };

function linkAbortController(parent?: AbortSignal): { controller: AbortController; detach: () => void } {
  const controller = new AbortController();
  if (!parent) return { controller, detach: () => undefined };
  if (parent.aborted) {
    controller.abort(parent.reason);
    return { controller, detach: () => undefined };
  }
  const onAbort = () => controller.abort(parent.reason);
  parent.addEventListener("abort", onAbort, { once: true });
  return { controller, detach: () => parent.removeEventListener("abort", onAbort) };
}

/** Try candidates in order; move on only after a recognised availability failure or an unusable answer. */
export async function runChain(
  ctx: RoutingContext,
  candidates: AutoCandidate[],
  spec: ChainSpec,
  history?: ChainHistory,
  signal?: AbortSignal,
): Promise<unknown> {
  if (signal?.aborted) throw abortError(signal.reason);
  const { active, cooling } = eligibleBuckets(ctx, candidates, spec.capability);
  // Avoid selecting cooling providers when active providers exist (prevents pointless local errors);
  // fall back to cooling only when nothing else exists so recovery-time diagnostics are surfaced.
  const eligible = active.length > 0 || history ? active : cooling;
  if (!eligible.length && !history) throw new Error(spec.emptyError);

  const attempts = history ? [...history.attempts] : [];
  let lastError = history?.lastError;
  let fallback = history?.fallback;
  let realAttempts = attempts.filter((attempt) => attempt.outcome !== "skipped").length;
  let keylessFetchProbes = 0;
  const providerWideFailed = new Set<string>();
  const providerExhausted = new Set<string>();
  const attemptedIndices = new Set<number>();

  const consumeFetchProbeBudget = (toolName: string): boolean => {
    if (spec.capability === "fetch" && KEYLESS_FETCH_PROBES.has(toolName) && keylessFetchProbes < MAX_KEYLESS_FETCH_PROBES) {
      keylessFetchProbes += 1;
      return true;
    }
    return false;
  };

  const canTryEntry = (entry: RoutedCandidate): boolean => {
    const provider = entry.binding.provider;
    if (providerWideFailed.has(provider)) return false;
    const callOpts = routeCallOptions(ctx.config, entry.binding, signal);
    if (providerExhausted.has(provider) && !callOpts?.allowExhausted) return false;
    return true;
  };

  const executeLeg = async (entry: RoutedCandidate, legSignal: AbortSignal | undefined): Promise<LegOutcome> => {
    const provider = entry.binding.provider;
    const startedAt = Date.now();
    try {
      const raw = await entry.binding.call(
        adaptCandidateArguments(entry.binding.exposed, entry.candidate.nativeArguments ?? {}),
        routeCallOptions(ctx.config, entry.binding, legSignal),
      );
      if (legSignal?.aborted && !signal?.aborted) return { kind: "aborted_hedge", entry };
      if (isToolErrorResult(raw)) {
        throw new ToolResultError(textOfContent(bodyBlocks(raw)).slice(0, 500), bodyBlocks(raw));
      }
      const output = spec.transform ? spec.transform(raw, provider) : raw;
      if (isToolErrorResult(output)) {
        throw new ToolResultError(textOfContent(bodyBlocks(output)).slice(0, 500), bodyBlocks(output));
      }
      if (spec.usable && !spec.usable(output)) {
        return { kind: "empty", entry, output };
      }
      return { kind: "success", entry, output, latencyMs: Math.max(0, Date.now() - startedAt) };
    } catch (error) {
      if (legSignal?.aborted && !signal?.aborted) return { kind: "aborted_hedge", entry };
      return { kind: "error", entry, error };
    }
  };

  const recordNonSuccess = (outcome: Exclude<LegOutcome, { kind: "success" } | { kind: "aborted_hedge" }>): { fatal?: Error } => {
    const { entry } = outcome;
    const provider = entry.binding.provider;
    const toolName = entry.binding.exposed.name;
    const isKeyless = (ctx.config.providers[provider]?.keys.length ?? 0) === 0;
    const base = { provider, tool: toolName, candidateRank: entry.candidateRank };
    if (outcome.kind === "empty") {
      attempts.push({ ...base, outcome: "empty" });
      if (!consumeFetchProbeBudget(toolName)) realAttempts += 1;
      if (!fallback || isBetterFallback(outcome.output, fallback.output)) fallback = { entry, output: outcome.output };
      return {};
    }
    const { error } = outcome;
    const failure = classifyFailure(error, signal ? { signal } : undefined);
    if (failure.kind === "caller_abort") throw error;
    if (error instanceof InvalidRequestError || failure.kind === "policy_block") throw error;
    lastError = error;
    const status = failure.status;
    const isZeroCostProbe = toolName === "direct_markdown_fetch";
    const skippedProbe = isZeroCostProbe && failure.failoverProvider;
    const failover = failure.failoverProvider || spec.failover?.(error) === true;
    attempts.push({
      ...base,
      outcome: skippedProbe ? "skipped" : "error",
      ...(status ? { status } : {}),
    });
    if (!skippedProbe) {
      if (!failover || !consumeFetchProbeBudget(toolName)) realAttempts += 1;
      if (failure.penalizeProvider) {
        ctx.noteOutcome(provider, true, spec.capability, keylessCooldownMs(error, isKeyless));
      }
      if (failure.kind === "quota_exhausted") {
        providerExhausted.add(provider);
      } else if (failure.providerWide) {
        providerWideFailed.add(provider);
      }
    }
    if (!failover) {
      return { fatal: autoFailure(error, attempts, spec.tool) };
    }
    return {};
  };

  const finishSuccess = (
    outcome: Extract<LegOutcome, { kind: "success" }>,
    hedgeMeta?: { hedged: true; hedgedAgainst?: string },
  ): unknown => {
    const { entry, output, latencyMs } = outcome;
    const provider = entry.binding.provider;
    const toolName = entry.binding.exposed.name;
    attempts.push({ provider, tool: toolName, candidateRank: entry.candidateRank, outcome: "success" });
    realAttempts += 1;
    ctx.noteOutcome(provider, false, spec.capability, undefined, latencyMs);
    return attachRouteMetadata(entry.binding, output, {
      ...spec.meta,
      ...(hedgeMeta ?? {}),
      candidateRank: entry.candidateRank,
      providerAttempt: realAttempts,
      attempts,
    });
  };

  const cancelHedge = (loser: RoutedCandidate, controller: AbortController, reason: string): void => {
    controller.abort(new Error(reason));
    // A local cancellation says nothing about upstream acceptance or billing.
    attempts.push({
      provider: loser.binding.provider, tool: loser.binding.exposed.name,
      candidateRank: loser.candidateRank, outcome: "cancelled",
    });
    realAttempts += 1;
  };

  const findHedgeBackupIndex = (primaryIndex: number, primary: RoutedCandidate): number => {
    const primarySource = spec.capability === "search"
      ? searchIndex(primary.binding.exposed.name, primary.binding.provider)
      : primary.binding.provider;
    for (let j = primaryIndex + 1; j < eligible.length; j += 1) {
      if (attemptedIndices.has(j)) continue;
      const cand = eligible[j]!;
      if (cand.binding.exposed.name === "direct_markdown_fetch") continue;
      if (!canTryEntry(cand)) continue;
      const candSource = spec.capability === "search"
        ? searchIndex(cand.binding.exposed.name, cand.binding.provider)
        : cand.binding.provider;
      if (candSource === primarySource) continue;
      return j;
    }
    return -1;
  };

  const hedgeAfterMs = spec.hedgeAfterMs && spec.hedgeAfterMs > 0 ? spec.hedgeAfterMs : 0;

  for (let idx = 0; idx < eligible.length; idx += 1) {
    if (signal?.aborted) throw abortError(signal.reason);
    if (realAttempts >= spec.maxProviders) break;
    if (attemptedIndices.has(idx)) continue;
    const entry = eligible[idx]!;
    if (!canTryEntry(entry)) continue;
    attemptedIndices.add(idx);

    const isZeroCostProbe = entry.binding.exposed.name === "direct_markdown_fetch";
    const hedgeEligible = hedgeAfterMs > 0
      && !isZeroCostProbe
      && realAttempts + 1 < spec.maxProviders
      && findHedgeBackupIndex(idx, entry) >= 0;

    if (!hedgeEligible) {
      const outcome = await executeLeg(entry, signal);
      if (signal?.aborted) throw abortError(signal.reason);
      if (outcome.kind === "success") return finishSuccess(outcome);
      if (outcome.kind !== "aborted_hedge") {
        const { fatal } = recordNonSuccess(outcome);
        if (fatal) throw fatal;
      }
      continue;
    }

    const primaryLink = linkAbortController(signal);
    const primaryStartedAt = Date.now();
    const primaryPromise = executeLeg(entry, primaryLink.controller.signal);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const hedgeTrigger = new Promise<"hedge">((resolve) => {
      timer = setTimeout(() => resolve("hedge"), hedgeAfterMs);
      timer.unref?.();
    });
    const first = await Promise.race([
      primaryPromise.then((res) => ({ tag: "primary" as const, res })),
      hedgeTrigger.then(() => ({ tag: "hedge" as const })),
    ]);
    if (timer) clearTimeout(timer);

    if (first.tag === "primary") {
      primaryLink.detach();
      if (signal?.aborted) throw abortError(signal.reason);
      if (first.res.kind === "success") return finishSuccess(first.res);
      if (first.res.kind !== "aborted_hedge") {
        const { fatal } = recordNonSuccess(first.res);
        if (fatal) throw fatal;
      }
      continue;
    }

    if (signal?.aborted) {
      primaryLink.detach();
      throw abortError(signal.reason);
    }
    // Primary exceeded hedgeAfterMs; launch a speculative backup from a distinct source if one is still eligible.
    const backupIdx = findHedgeBackupIndex(idx, entry);
    if (backupIdx < 0) {
      const outcome = await primaryPromise;
      primaryLink.detach();
      if (signal?.aborted) throw abortError(signal.reason);
      if (outcome.kind === "success") return finishSuccess(outcome);
      if (outcome.kind !== "aborted_hedge") {
        const { fatal } = recordNonSuccess(outcome);
        if (fatal) throw fatal;
      }
      continue;
    }

    attemptedIndices.add(backupIdx);
    const backupEntry = eligible[backupIdx]!;
    const backupLink = linkAbortController(signal);
    const backupPromise = executeLeg(backupEntry, backupLink.controller.signal);

    try {
      const winner = await Promise.race([
        primaryPromise.then((res) => ({ which: "primary" as const, res })),
        backupPromise.then((res) => ({ which: "backup" as const, res })),
      ]);
      if (signal?.aborted) throw abortError(signal.reason);

      if (winner.res.kind === "success") {
        if (winner.which === "primary") {
          cancelHedge(backupEntry, backupLink.controller, "hedged primary won");
          return finishSuccess(winner.res, { hedged: true });
        }
        const elapsedMs = Date.now() - primaryStartedAt;
        cancelHedge(entry, primaryLink.controller, "hedged backup won");
        ctx.noteLatency(entry.binding.provider, elapsedMs, spec.capability);
        return finishSuccess(winner.res, { hedged: true, hedgedAgainst: entry.binding.provider });
      }

      const firstFatal = winner.res.kind !== "aborted_hedge" ? recordNonSuccess(winner.res).fatal : undefined;
      const secondOutcome = winner.which === "primary" ? await backupPromise : await primaryPromise;
      if (signal?.aborted) throw abortError(signal.reason);

      if (secondOutcome.kind === "success") {
        const backupWon = winner.which === "primary";
        return finishSuccess(secondOutcome, backupWon ? { hedged: true, hedgedAgainst: entry.binding.provider } : { hedged: true });
      }
      const secondFatal = secondOutcome.kind !== "aborted_hedge" ? recordNonSuccess(secondOutcome).fatal : undefined;
      // Only stop early with a non-failover error if neither leg produced a failover-eligible fault.
      if (firstFatal && secondFatal) throw secondFatal;
    } catch (error) {
      primaryLink.controller.abort(error);
      backupLink.controller.abort(error);
      throw error;
    } finally {
      primaryLink.detach();
      backupLink.detach();
    }
  }
  if (fallback) {
    // Every reader answered thinly; return the fullest non-challenge answer rather than an error.
    return attachRouteMetadata(fallback.entry.binding, fallback.output, {
      ...spec.meta,
      candidateRank: fallback.entry.candidateRank,
      providerAttempt: realAttempts,
      attempts,
    });
  }
  throw autoFailure(lastError ?? new Error(spec.emptyError), attempts, spec.tool);
}

/**
 * Query two providers concurrently. Empty lists and errors do not count as
 * corroboration and carry forward into the remaining routing budget.
 */
export async function crossCheck(
  ctx: RoutingContext,
  candidates: AutoCandidate[],
  spec: ChainSpec,
  limit: number,
  maxCharsPerItem: number,
  query: string,
  signal?: AbortSignal,
): Promise<(ChainHistory & { output?: unknown; summary: CrossCheckSummary; fatalError?: Error }) | undefined> {
  if (signal?.aborted) throw abortError(signal.reason);
  const seen = new Set<string>();
  const { active } = eligibleBuckets(ctx, candidates, spec.capability);
  const distinct = active.filter((entry) => {
    if (NON_ITEM_TOOLS.has(entry.binding.exposed.name)) return false;
    const index = searchIndex(entry.binding.exposed.name, entry.binding.provider);
    if (seen.has(index)) return false;
    seen.add(index);
    return true;
  });
  const pair = distinct.slice(0, 2);
  if (pair.length < 2) return undefined;

  const callTimed = async (entry: RoutedCandidate) => {
    const startedAt = Date.now();
    const raw = await entry.binding.call(
      adaptCandidateArguments(entry.binding.exposed, entry.candidate.nativeArguments ?? {}),
      routeCallOptions(ctx.config, entry.binding, signal),
    );
    return { value: raw, latencyMs: Math.max(0, Date.now() - startedAt) };
  };

  const settled = await Promise.allSettled(pair.map((entry) => callTimed(entry)));
  if (signal?.aborted) throw abortError(signal.reason);

  const lists: Array<{ provider: string; index: string; items: SearchItem[] }> = [];
  const routes: Route[] = [];
  const failed: string[] = [];
  const empty: string[] = [];
  const errors: unknown[] = [];
  const history: ChainHistory = { attempts: [] };

  const recordSettled = (
    entry: RoutedCandidate,
    outcome: PromiseSettledResult<{ value: unknown; latencyMs: number }>,
  ): void => {
    const { provider, upstreamName, exposed } = entry.binding;
    const isKeyless = (ctx.config.providers[provider]?.keys.length ?? 0) === 0;
    const base = { provider, tool: exposed.name, candidateRank: entry.candidateRank };
    const recordFailure = (error: unknown): void => {
      history.lastError = error;
      errors.push(error);
      const failure = classifyFailure(error, signal ? { signal } : undefined);
      const status = failure.status;
      history.attempts.push({ ...base, outcome: "error", ...(status ? { status } : {}) });
      failed.push(provider);
      if (failure.penalizeProvider) {
        ctx.noteOutcome(provider, true, spec.capability, keylessCooldownMs(error, isKeyless));
      }
    };
    if (outcome.status === "rejected") {
      recordFailure(outcome.reason);
      return;
    }
    const { value, latencyMs } = outcome.value;
    if (isToolErrorResult(value)) {
      recordFailure(new ToolResultError(textOfContent(bodyBlocks(value)).slice(0, 500), bodyBlocks(value)));
      return;
    }
    let filtered: unknown;
    try {
      filtered = spec.transform ? spec.transform(value, provider) : value;
    } catch (error) {
      recordFailure(error);
      return;
    }
    const items = itemsOf(filtered) as SearchItem[] | undefined;
    if (!items) {
      const shapeErr = new Error(`${exposed.name} returned no structured search results`);
      history.lastError = shapeErr;
      errors.push(shapeErr);
      history.attempts.push({ ...base, outcome: "error" });
      failed.push(provider);
      return;
    }
    if (items.length === 0) {
      history.attempts.push({ ...base, outcome: "empty" });
      empty.push(provider);
      history.fallback ??= { entry, output: filtered };
      return;
    }
    history.attempts.push({ ...base, outcome: "success" });
    ctx.noteOutcome(provider, false, spec.capability, undefined, latencyMs);
    lists.push({ provider, index: searchIndex(exposed.name, provider), items });
    routes.push({ provider, tool: exposed.name, upstreamTool: upstreamName });
  };

  settled.forEach((outcome, index) => {
    recordSettled(pair[index] as RoutedCandidate, outcome);
  });

  // Auto-refill: when one index succeeds and the other errors or returns empty, try the 3rd distinct
  // index within the provider budget so corroboration can still complete cleanly.
  if (lists.length === 1 && distinct.length >= 3 && history.attempts.length < spec.maxProviders && !signal?.aborted) {
    const refillEntry = distinct[2]!;
    const [refillOutcome] = await Promise.allSettled([callTimed(refillEntry)]);
    if (signal?.aborted) throw abortError(signal.reason);
    if (refillOutcome) recordSettled(refillEntry, refillOutcome);
  }

  const merged = mergeItems(lists, limit);
  const summary: CrossCheckSummary = {
    routes,
    failed,
    empty,
    status: lists.length >= 2 ? "complete" : lists.length === 1 ? "partial" : "unavailable",
    corroborated: merged.filter((item) => item.foundBy.length > 1).length,
  };
  const route = routes[0];
  if (!route) {
    // If both sides errored with non-failover faults (e.g. 400/422), stop instead of burning a 3rd provider.
    const allNonFailoverErrors = empty.length === 0 && errors.length > 0 && errors.every((err) => !shouldFailoverProvider(err));
    return {
      ...history,
      summary,
      ...(allNonFailoverErrors ? { fatalError: autoFailure(history.lastError ?? new Error(spec.emptyError), history.attempts, spec.tool) } : {}),
    };
  }
  const auto = { ...spec.meta, crossCheck: summary, attempts: history.attempts };
  return {
    ...history,
    summary,
    output: {
      content: [
        routeBlock(route, auto),
        { type: "text", text: renderItems(merged, { maxCharsPerItem, dedupe: false, query }) },
      ],
      structuredContent: { route, searchAuto: auto, result: { items: merged } },
      _meta: { searchToolkit: { route, auto } },
    },
  };
}

export function isBetterFallback(candidate: unknown, current: unknown): boolean {
  const candText = bodyText(candidate);
  const currText = bodyText(current);
  const candUsable = isUsableFetchText(candText);
  const currUsable = isUsableFetchText(currText);
  if (candUsable !== currUsable) return candUsable;
  const candInterstitial = /cloudflare|verify you are human|just a moment|access denied|enable javascript|环境异常|安全验证/i.test(candText);
  const currInterstitial = /cloudflare|verify you are human|just a moment|access denied|enable javascript|环境异常|安全验证/i.test(currText);
  if (candInterstitial !== currInterstitial) return !candInterstitial;
  return candText.length > currText.length;
}

export function autoFailure(error: unknown, attempts: AutoAttempt[], toolName = "search_auto"): Error {
  const summary = attempts
    .map((attempt) => `${attempt.provider}/${attempt.tool}[${attempt.status ?? attempt.outcome}]`)
    .join(" -> ");
  const wrapped = new Error(`${toolName} failed after ${summary || "no provider attempts"}: ${cleanError(error)}`);
  (wrapped as Error & { attempts: AutoAttempt[] }).attempts = attempts.map((attempt) => ({ ...attempt }));
  return wrapped;
}
