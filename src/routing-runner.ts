import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { prioritizeRenewable } from "./allowance.js";
import {
  abortError, classifyFailure, HttpError, isQuotaExhausted, isSharedRateLimit, isTerminalPageError,
  ProviderFaultError, retryAfterMsFromError, SecretUnavailableError, shouldFailoverProvider, statusFromError, TargetPageError, textOfContent, ToolResultError,
} from "./errors.js";
import { bodyText, extractBatchPages, isUsableFetchText, wrapBatchPageResult } from "./fetching.js";
import { eligibleSlots } from "./keys.js";
import { mergeItems } from "./merge.js";
import {
  attachRouteMetadata, bodyBlocks, cleanError, isToolErrorResult, routeBlock, type Route,
} from "./provenance.js";
import {
  DERIVED_KEYLESS_FETCH_PROBES, DERIVED_KEYLESS_PROVIDER_NAMES, DERIVED_NON_ITEM_TOOLS,
  PROVIDER_DEFINITIONS, providerDefinitionFor,
} from "./providers/definitions.js";
import { renderItems } from "./render.js";
import { itemsOf, payloadRecordOf } from "./result-postprocess.js";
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
  slots?: readonly number[] | undefined;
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
  /** Active in-memory secret hydration cooldown timestamp (ms epoch), if any. */
  secretCooldownUntil?: (provider: string) => number | undefined;
}

const KEYLESS_PROVIDER_NAMES = DERIVED_KEYLESS_PROVIDER_NAMES;
const KEYLESS_FETCH_PROBES = DERIVED_KEYLESS_FETCH_PROBES;
/** Grounding tools that return prose chunks rather than item arrays and must never be paired in crossCheck. */
const NON_ITEM_TOOLS = DERIVED_NON_ITEM_TOOLS;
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
  const def = PROVIDER_DEFINITIONS[provider];
  if (def?.routing?.resolveIndexFamily) return def.routing.resolveIndexFamily(tool);
  if (def?.routing?.indexFamily) return def.routing.indexFamily;
  if (tool === "vercel_parallel_fast") return "parallel";
  if (tool === "vercel_deepseek_search" || tool === "vercel_deepseek_fetch") return "deepseek";
  if (tool.startsWith("monid_")) return PROVIDER_DEFINITIONS.monid?.routing?.resolveIndexFamily?.(tool) ?? "monid";
  return provider;
}

function stopChainProvider(binding: ToolBinding, config: ToolkitConfig): boolean {
  const providerCfg = config.providers[binding.provider];
  return providerDefinitionFor(binding.provider, providerCfg)?.pool?.stopChainOnFailure === true;
}

function canRunConcurrently(binding: ToolBinding, config: ToolkitConfig): boolean {
  const providerCfg = config.providers[binding.provider];
  const def = providerDefinitionFor(binding.provider, providerCfg);
  const { annotations } = binding.exposed;
  return def?.pool?.concurrencySafe !== false && annotations?.readOnlyHint !== false
    && annotations?.destructiveHint !== true && annotations?.idempotentHint !== false;
}

/** A policy rejection, bad input or potentially accepted job stops all further dispatch. */
function stopsDispatch(error: unknown, failure: ReturnType<typeof classifyFailure>): boolean {
  return (error instanceof ProviderFaultError && error.stopProviderFailover) || isTerminalPageError(error)
    || failure.kind === "caller_abort" || failure.kind === "invalid_request" || failure.kind === "policy_block";
}

function missingEndpoint(error: unknown): boolean {
  return error instanceof HttpError && error.status === 404
    && !/policy|safety|permission|auth|denied|blocked|robots|restricted|forbidden|budget/i.test(error.message);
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

function channelCooldownMs(error: unknown, isKeyless: boolean): number | undefined {
  const retryAfterMs = retryAfterMsFromError(error);
  if (isSharedRateLimit(error)) return penaltyFor(429, 0, retryAfterMs)?.cooldownMs;
  if (!isKeyless) return undefined;
  const status = statusFromError(error);
  const exhausted = isQuotaExhausted(error);
  if (exhausted || status === 429 || status === 402) {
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
    const def = providerDefinitionFor(binding.provider, config);
    const allowedAuto = def?.routing?.allowedAutoTools;
    if (allowedAuto) {
      const permitted = allowedAuto[capability];
      if (!permitted || !permitted.includes(candidate.name)) return [];
    }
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
  const now = Date.now();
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
    const secretUntil = ctx.secretCooldownUntil?.(provider);
    if (cooldowns.has(provider) || (secretUntil !== undefined && secretUntil > now)) {
      cooling.push(entry);
      continue;
    }
    if (keys.length > 0) {
      const allowExhausted = routeCallOptions(ctx.config, entry.binding)?.allowExhausted;
      const summary = ctx.rotation.slotSummary(provider, keys, slots, allowExhausted);
      if (summary.healthy.length === 0) {
        (summary.sunk.length > 0 ? sunk : cooling).push(entry);
        continue;
      }
    }
    const isFlaky = (scores.get(provider) ?? 0) >= FLAKY_SCORE;
    const isSlow = (latencies.get(provider) ?? 0) >= slowThreshold;
    if (isFlaky || isSlow) flaky.push(entry);
    else ready.push(entry);
  }
  return { active: [...prioritizeRenewable(ready, ctx, capability), ...flaky, ...sunk], cooling };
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
  // Cross-check fallback must obey the same restrictions as the original pair.
  const eligible = history || spec.meta.crossCheck ? active.filter(({ binding }) => canRunConcurrently(binding, ctx.config)) : active;
  if (!eligible.length && !history) {
    if (cooling.length) {
      // In particular, anonymous readers have no key selector to stop a request during cooldown.
      const times = cooling.flatMap(({ binding }) => {
        const config = ctx.config.providers[binding.provider]!;
        const secretUntil = ctx.secretCooldownUntil?.(binding.provider);
        const channelUntil = ctx.rotation.providerCooldownUntil(binding.provider, spec.capability);
        if (secretUntil !== undefined && secretUntil > Date.now()) {
          return [channelUntil !== undefined ? Math.max(secretUntil, channelUntil) : secretUntil];
        }
        if (channelUntil || !config.keys.length) return [channelUntil ?? Infinity];
        const slots = eligibleSlots(config, [binding.upstreamName, binding.exposed.name]);
        return ctx.rotation.slotStates(binding.provider, config.keys)
          .map(({ until }, i) => !slots || slots.includes(i) ? until ?? Infinity : Infinity);
      });
      const recovery = Math.min(...times);
      const hint = Number.isFinite(recovery) ? ` (next recovery at ${new Date(recovery).toISOString()})` : "";
      throw new Error(`${spec.tool} has no healthy key slots available${hint}`);
    }
    throw new Error(spec.emptyError);
  }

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
      if (legSignal?.aborted) throw abortError(legSignal.reason);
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
        if (stopChainProvider(entry.binding, ctx.config)) throw new ProviderFaultError(
          `${provider} accepted the run but returned no usable content. No additional request was sent.`,
          { scope: "provider", acceptance: "accepted", stopProviderFailover: true },
        );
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
      // Only a recognized empty list may stand in for a search miss. Never serve
      // an unknown envelope or a list whose entries lack a citable source.
      const emptyContext = toolName === "brave_llm_context" && !!payloadRecordOf(outcome.output)?.grounding;
      if (spec.capability !== "fetch" && !emptyContext && itemsOf(outcome.output)?.length !== 0) {
        lastError = new Error(`${toolName} returned no verifiable result links`);
      } else if (!fallback || isBetterFallback(outcome.output, fallback.output)) {
        fallback = { entry, output: outcome.output };
      }
      return {};
    }
    const { error } = outcome;
    const failure = classifyFailure(error, signal ? { signal } : undefined);
    if (failure.kind === "caller_abort") throw error;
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
    if ((stopChainProvider(entry.binding, ctx.config) && !(error instanceof SecretUnavailableError)) || stopsDispatch(error, failure)) throw autoFailure(error, attempts, spec.tool);
    if (!skippedProbe) {
      if (!failover || !consumeFetchProbeBudget(toolName)) realAttempts += 1;
      if (failure.penalizeProvider) {
        ctx.noteOutcome(provider, true, spec.capability, channelCooldownMs(error, isKeyless));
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
      ...(entry.candidate.promotedByAllowance ? { selection: "renewable-allowance" } : {}),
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
    const primarySource = searchIndex(primary.binding.exposed.name, primary.binding.provider);
    for (let j = primaryIndex + 1; j < eligible.length; j += 1) {
      if (attemptedIndices.has(j)) continue;
      const cand = eligible[j]!;
      if (cand.binding.exposed.name === "direct_markdown_fetch" || !canRunConcurrently(cand.binding, ctx.config)) continue;
      if (!canTryEntry(cand)) continue;
      const candSource = searchIndex(cand.binding.exposed.name, cand.binding.provider);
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
      && canRunConcurrently(entry.binding, ctx.config)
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
      if (firstFatal || secondFatal) throw firstFatal ?? secondFatal;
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
    if (NON_ITEM_TOOLS.has(entry.binding.exposed.name) || !canRunConcurrently(entry.binding, ctx.config)) return false;
    const index = searchIndex(entry.binding.exposed.name, entry.binding.provider);
    if (seen.has(index)) return false;
    seen.add(index);
    return true;
  });
  const pair = distinct.slice(0, Math.min(2, spec.maxProviders));
  if (pair.length < 2) return undefined;

  const history: ChainHistory = { attempts: [] };
  const callGroup = async (entries: RoutedCandidate[]) => {
    const { controller, detach } = linkAbortController(signal);
    const groupSignal = controller.signal;
    const pending: AutoAttempt[] = [];
    try {
      return await Promise.all(entries.map(async (entry): Promise<PromiseSettledResult<{ value: unknown; latencyMs: number }>> => {
        const startedAt = Date.now();
        const attempt: AutoAttempt = {
          provider: entry.binding.provider, tool: entry.binding.exposed.name, candidateRank: entry.candidateRank, outcome: "cancelled",
        };
        try {
          if (groupSignal.aborted) throw abortError(groupSignal.reason);
          pending.push(attempt);
          const raw = await entry.binding.call(
            adaptCandidateArguments(entry.binding.exposed, entry.candidate.nativeArguments ?? {}),
            routeCallOptions(ctx.config, entry.binding, groupSignal),
          );
          if (groupSignal.aborted) throw abortError(groupSignal.reason);
          if (isToolErrorResult(raw)) throw new ToolResultError(textOfContent(bodyBlocks(raw)).slice(0, 500), bodyBlocks(raw));
          const value = spec.transform ? spec.transform(raw, entry.binding.provider) : raw;
          if (isToolErrorResult(value)) throw new ToolResultError(textOfContent(bodyBlocks(value)).slice(0, 500), bodyBlocks(value));
          attempt.outcome = !itemsOf(value)?.length || spec.usable?.(value) === false ? "empty" : "success";
          return { status: "fulfilled", value: { value, latencyMs: Math.max(0, Date.now() - startedAt) } };
        } catch (error) {
          if (signal?.aborted) throw abortError(signal.reason);
          if (groupSignal.aborted) throw groupSignal.reason;
          const failure = classifyFailure(error, { signal: groupSignal });
          attempt.outcome = "error";
          if (failure.status !== undefined) attempt.status = failure.status;
          if (stopsDispatch(error, failure) && !missingEndpoint(error)) {
            const fatal = autoFailure(error, [...history.attempts, ...pending], spec.tool);
            controller.abort(fatal);
            throw fatal;
          }
          return { status: "rejected", reason: error };
        }
      }));
    } finally {
      detach();
    }
  };

  const settled = await callGroup(pair);
  if (signal?.aborted) throw abortError(signal.reason);

  const lists: Array<{ provider: string; index: string; items: SearchItem[] }> = [];
  const routes: Route[] = [];
  const failed: string[] = [];
  const empty: string[] = [];
  const errors: unknown[] = [];

  const recordSettled = (
    entry: RoutedCandidate,
    outcome: PromiseSettledResult<{ value: unknown; latencyMs: number }>,
  ): void => {
    const { provider, upstreamName, exposed } = entry.binding;
    const isKeyless = (ctx.config.providers[provider]?.keys.length ?? 0) === 0;
    const base = { provider, tool: exposed.name, candidateRank: entry.candidateRank };
    if (outcome.status === "rejected") {
      const error: unknown = outcome.reason;
      history.lastError = error;
      errors.push(error);
      const failure = classifyFailure(error, signal ? { signal } : undefined);
      const status = failure.status;
      history.attempts.push({ ...base, outcome: "error", ...(status ? { status } : {}) });
      failed.push(provider);
      if (failure.penalizeProvider) {
        ctx.noteOutcome(provider, true, spec.capability, channelCooldownMs(error, isKeyless));
      }
      return;
    }
    const { value: filtered, latencyMs } = outcome.value;
    const items = itemsOf(filtered) as SearchItem[] | undefined;
    if (!items) {
      const shapeErr = new Error(`${exposed.name} returned no structured search results`);
      history.lastError = shapeErr;
      errors.push(shapeErr);
      history.attempts.push({ ...base, outcome: "error" });
      failed.push(provider);
      return;
    }
    if (items.length === 0 || spec.usable?.(filtered) === false) {
      history.attempts.push({ ...base, outcome: "empty" });
      empty.push(provider);
      if (!items.length) history.fallback ??= { entry, output: filtered };
      else history.lastError = new Error(`${exposed.name} returned no verifiable result links`);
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
  // A missing API endpoint does not invalidate a successful sibling, but it
  // must not fan out to another provider or turn a partial answer into a cache hit.
  const endpointError = errors.find(missingEndpoint);
  if (!endpointError && lists.length === 1 && distinct.length >= 3 && history.attempts.length < spec.maxProviders && !signal?.aborted) {
    const refillEntry = distinct[2]!;
    const [refillOutcome] = await callGroup([refillEntry]);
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
      ...(endpointError || allNonFailoverErrors
        ? { fatalError: autoFailure(endpointError ?? history.lastError ?? new Error(spec.emptyError), history.attempts, spec.tool) }
        : {}),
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

export interface BatchFetchSpec {
  maxProviders: number;
  meta: Record<string, unknown>;
  emptyError: string;
  usable: (output: unknown, url: string) => boolean;
  failover: (error: unknown) => boolean;
  transform: (output: unknown, provider: string) => unknown;
  singleArgsForUrl: (candidate: AutoCandidate, url: string) => Record<string, unknown>;
  canRunArgs?: (binding: ToolBinding, args: Record<string, unknown>) => boolean;
}

/**
 * Multi-URL fetch execution with native batch support and per-URL partial failover.
 * - Native batch readers (`candidate.nativeBatch && candidate.batchArguments`) receive all remaining URLs in ONE request.
 * - Single-URL readers (including zero-cost `direct_markdown_fetch`) run concurrently for remaining URLs.
 * - Terminal per-URL page errors stop retrying that URL immediately without penalizing other URLs or API keys.
 * - Only failed/unusable URLs fail over to the next reader.
 */
export async function runBatchFetchChain(
  ctx: RoutingContext,
  urls: string[],
  candidates: AutoCandidate[],
  spec: BatchFetchSpec,
  signal?: AbortSignal,
): Promise<Map<string, PromiseSettledResult<unknown>>> {
  if (signal?.aborted) throw abortError(signal.reason);
  const { active, cooling } = eligibleBuckets(ctx, candidates, "fetch");
  const results = new Map<string, PromiseSettledResult<unknown>>();

  if (!active.length) {
    const err = cooling.length
      ? new Error("fetch_auto has no healthy key slots available")
      : new Error(spec.emptyError);
    for (const url of urls) results.set(url, { status: "rejected", reason: err });
    return results;
  }

  let remaining = [...urls];
  const attemptsByUrl = new Map<string, AutoAttempt[]>(urls.map((url) => [url, []]));
  const fallbackByUrl = new Map<string, { entry: RoutedCandidate; output: unknown }>();
  const lastErrorByUrl = new Map<string, unknown>();
  const providerWideFailed = new Set<string>();
  const providerExhausted = new Set<string>();
  let realRounds = 0;
  let keylessProbes = 0;

  for (const entry of active) {
    if (!remaining.length) break;
    if (signal?.aborted) throw abortError(signal.reason);
    if (realRounds >= spec.maxProviders) break;

    const provider = entry.binding.provider;
    const toolName = entry.binding.exposed.name;
    if (providerWideFailed.has(provider)) continue;
    const callOpts = routeCallOptions(ctx.config, entry.binding, signal);
    if (providerExhausted.has(provider) && !callOpts?.allowExhausted) continue;

    const isZeroCostProbe = toolName === "direct_markdown_fetch";
    const isKeyless = (ctx.config.providers[provider]?.keys.length ?? 0) === 0;
    const isKeylessProbe = KEYLESS_FETCH_PROBES.has(toolName) && keylessProbes < MAX_KEYLESS_FETCH_PROBES;

    const useNativeBatch = entry.candidate.nativeBatch === true
      && typeof entry.candidate.batchArguments === "function"
      && remaining.length > 1;

    if (useNativeBatch) {
      const batchArgs = adaptCandidateArguments(entry.binding.exposed, entry.candidate.batchArguments!(remaining));
      if (spec.canRunArgs && !spec.canRunArgs(entry.binding, batchArgs)) {
        continue;
      }
      const startedAt = Date.now();
      let rawBatch: unknown;
      try {
        rawBatch = await entry.binding.call(batchArgs, callOpts);
        if (signal?.aborted) throw abortError(signal.reason);
        if (isToolErrorResult(rawBatch)) {
          throw new ToolResultError(textOfContent(bodyBlocks(rawBatch)).slice(0, 500), bodyBlocks(rawBatch));
        }
      } catch (error) {
        if (signal?.aborted) throw abortError(signal.reason);
        const failure = classifyFailure(error, signal ? { signal } : undefined);
        if (failure.kind === "caller_abort") throw error;

        // Per-URL errors carried inside a TargetPageError (all URLs failed at target sites)
        if (error instanceof TargetPageError && error.pageErrors?.length) {
          const nextRemaining: string[] = [];
          const errMap = new Map(error.pageErrors.map((e) => [e.url, e]));
          let notedProviderFault = false;
          for (const url of remaining) {
            const perErr = errMap.get(url);
            if (perErr?.providerFault) {
              const pErr = new HttpError(perErr.error, perErr.status ?? 503);
              const pFail = classifyFailure(pErr, signal ? { signal } : undefined);
              lastErrorByUrl.set(url, pErr);
              attemptsByUrl.get(url)!.push({
                provider, tool: toolName, candidateRank: entry.candidateRank, outcome: "error",
                ...(perErr.status ? { status: perErr.status } : {}),
              });
              if (!notedProviderFault) {
                notedProviderFault = true;
                if (pFail.penalizeProvider) ctx.noteOutcome(provider, true, "fetch", channelCooldownMs(pErr, isKeyless));
                if (pFail.kind === "quota_exhausted") providerExhausted.add(provider);
                else if (pFail.providerWide) providerWideFailed.add(provider);
              }
              nextRemaining.push(url);
              continue;
            }
            const urlError = perErr
              ? new TargetPageError(perErr.error, perErr.status)
              : new TargetPageError(`${toolName} omitted target page from batch response`);
            lastErrorByUrl.set(url, urlError);
            attemptsByUrl.get(url)!.push({
              provider, tool: toolName, candidateRank: entry.candidateRank, outcome: "error",
              ...(perErr?.status ? { status: perErr.status } : {}),
            });
            if (isTerminalPageError(urlError)) {
              results.set(url, { status: "rejected", reason: autoFailure(urlError, attemptsByUrl.get(url)!, "fetch_auto") });
            } else {
              nextRemaining.push(url);
            }
          }
          remaining = nextRemaining;
          if (isKeylessProbe) keylessProbes += 1;
          else realRounds += 1;
          continue;
        }

        const failover = failure.failoverProvider || spec.failover(error);
        for (const url of remaining) {
          lastErrorByUrl.set(url, error);
          attemptsByUrl.get(url)!.push({
            provider, tool: toolName, candidateRank: entry.candidateRank, outcome: "error",
            ...(failure.status ? { status: failure.status } : {}),
          });
        }
        if ((stopChainProvider(entry.binding, ctx.config) && !(error instanceof SecretUnavailableError)) || stopsDispatch(error, failure) || !failover) {
          for (const url of remaining) {
            results.set(url, { status: "rejected", reason: autoFailure(error, attemptsByUrl.get(url)!, "fetch_auto") });
          }
          remaining = [];
          break;
        }
        if (isKeylessProbe) keylessProbes += 1;
        else realRounds += 1;
        if (failure.penalizeProvider) {
          ctx.noteOutcome(provider, true, "fetch", channelCooldownMs(error, isKeyless));
        }
        if (failure.kind === "quota_exhausted") providerExhausted.add(provider);
        else if (failure.providerWide) providerWideFailed.add(provider);
        continue;
      }

      const latencyMs = Math.max(0, Date.now() - startedAt);
      const extracted = extractBatchPages(rawBatch, remaining);
      if (extracted) {
        let anySucceeded = false;
        const nextRemaining: string[] = [];
        for (const url of remaining) {
          const urlAttempts = attemptsByUrl.get(url)!;
          const page = extracted.pages.get(url);
          if (page) {
            const pageMeta: Record<string, unknown> = {
              ...spec.meta,
              ...(entry.candidate.promotedByAllowance ? { selection: "renewable-allowance" } : {}),
              candidateRank: entry.candidateRank,
              providerAttempt: urlAttempts.filter((a) => a.outcome !== "skipped").length + 1,
              attempts: [...urlAttempts, { provider, tool: toolName, candidateRank: entry.candidateRank, outcome: "success" as const }],
            };
            const wrapped = wrapBatchPageResult(entry.binding, page, pageMeta, rawBatch);
            try {
              if (spec.usable(wrapped, url)) {
                anySucceeded = true;
                urlAttempts.push({ provider, tool: toolName, candidateRank: entry.candidateRank, outcome: "success" });
                results.set(url, { status: "fulfilled", value: wrapped });
                continue;
              }
              urlAttempts.push({ provider, tool: toolName, candidateRank: entry.candidateRank, outcome: "empty" });
              const currentFb = fallbackByUrl.get(url);
              if (!currentFb || isBetterFallback(wrapped, currentFb.output)) {
                fallbackByUrl.set(url, { entry, output: wrapped });
              }
              nextRemaining.push(url);
            } catch (usableErr) {
              lastErrorByUrl.set(url, usableErr);
              const failStatus = statusFromError(usableErr) ?? (usableErr instanceof TargetPageError ? usableErr.pageStatus : undefined);
              urlAttempts.push({
                provider, tool: toolName, candidateRank: entry.candidateRank, outcome: "error",
                ...(failStatus ? { status: failStatus } : {}),
              });
              if (isTerminalPageError(usableErr)) {
                results.set(url, { status: "rejected", reason: autoFailure(usableErr, urlAttempts, "fetch_auto") });
              } else {
                nextRemaining.push(url);
              }
            }
            continue;
          }
          const pageErr = extracted.errors.get(url);
          if (pageErr?.providerFault) {
            const pErr = new HttpError(pageErr.error, pageErr.status ?? 503);
            const pFail = classifyFailure(pErr, signal ? { signal } : undefined);
            lastErrorByUrl.set(url, pErr);
            urlAttempts.push({
              provider, tool: toolName, candidateRank: entry.candidateRank, outcome: "error",
              ...(pageErr.status ? { status: pageErr.status } : {}),
            });
            if (pFail.penalizeProvider) ctx.noteOutcome(provider, true, "fetch", channelCooldownMs(pErr, isKeyless));
            if (pFail.kind === "quota_exhausted") providerExhausted.add(provider);
            else if (pFail.providerWide) providerWideFailed.add(provider);
            nextRemaining.push(url);
            continue;
          }
          const urlErr = pageErr
            ? new TargetPageError(pageErr.error, pageErr.status)
            : new TargetPageError(`${toolName} omitted target page from batch response`);
          lastErrorByUrl.set(url, urlErr);
          urlAttempts.push({
            provider, tool: toolName, candidateRank: entry.candidateRank, outcome: "error",
            ...(pageErr?.status ? { status: pageErr.status } : {}),
          });
          if (isTerminalPageError(urlErr)) {
            results.set(url, { status: "rejected", reason: autoFailure(urlErr, urlAttempts, "fetch_auto") });
          } else {
            nextRemaining.push(url);
          }
        }
        if (anySucceeded) ctx.noteOutcome(provider, false, "fetch", undefined, latencyMs);
        remaining = nextRemaining;
        if (isKeylessProbe) keylessProbes += 1;
        else realRounds += 1;
        continue;
      }
      // Fall through if an adapter marked nativeBatch did not emit canonical batchPages.
    }

    // Single-URL reader (or 1 remaining URL): fan out concurrently across remaining URLs
    const roundUrls = [...remaining];
    const allowedRoundUrls: string[] = [];
    const policySkippedUrls: string[] = [];
    const argsByUrl = new Map<string, Record<string, unknown>>();
    for (const url of roundUrls) {
      const argsForUrl = adaptCandidateArguments(entry.binding.exposed, spec.singleArgsForUrl(entry.candidate, url));
      if (spec.canRunArgs && !spec.canRunArgs(entry.binding, argsForUrl)) {
        policySkippedUrls.push(url);
      } else {
        allowedRoundUrls.push(url);
        argsByUrl.set(url, argsForUrl);
      }
    }
    if (!allowedRoundUrls.length) {
      continue;
    }
    const concurrent = canRunConcurrently(entry.binding, ctx.config);
    const runOneUrl = async (url: string): Promise<{ url: string; outcome: LegOutcome }> => {
      const startedAt = Date.now();
      try {
        if (signal?.aborted) throw abortError(signal.reason);
        const raw = await entry.binding.call(argsByUrl.get(url)!, callOpts);
        if (signal?.aborted) throw abortError(signal.reason);
        if (isToolErrorResult(raw)) {
          throw new ToolResultError(textOfContent(bodyBlocks(raw)).slice(0, 500), bodyBlocks(raw));
        }
        const transformed = spec.transform(raw, provider);
        if (isToolErrorResult(transformed)) {
          throw new ToolResultError(textOfContent(bodyBlocks(transformed)).slice(0, 500), bodyBlocks(transformed));
        }
        if (!spec.usable(transformed, url)) {
          if (stopChainProvider(entry.binding, ctx.config)) {
            throw new ProviderFaultError(
              `${provider} accepted the run but returned no usable content. No additional request was sent.`,
              { scope: "provider", acceptance: "accepted", stopProviderFailover: true },
            );
          }
          return { url, outcome: { kind: "empty", entry, output: transformed } };
        }
        return { url, outcome: { kind: "success", entry, output: transformed, latencyMs: Math.max(0, Date.now() - startedAt) } };
      } catch (error) {
        return { url, outcome: { kind: "error", entry, error } };
      }
    };

    const legResults: Array<{ url: string; outcome: LegOutcome }> = [];
    if (concurrent) {
      legResults.push(...await Promise.all(allowedRoundUrls.map(runOneUrl)));
    } else {
      for (const url of allowedRoundUrls) {
        if (signal?.aborted) throw abortError(signal.reason);
        legResults.push(await runOneUrl(url));
      }
    }
    if (signal?.aborted) throw abortError(signal.reason);

    const nextRemaining: string[] = [...policySkippedUrls];
    let anySucceeded = false;
    let maxSuccessLatency = 0;
    let providerFaultRecorded = false;
    for (const { url, outcome } of legResults) {
      const urlAttempts = attemptsByUrl.get(url)!;
      if (outcome.kind === "success") {
        anySucceeded = true;
        maxSuccessLatency = Math.max(maxSuccessLatency, outcome.latencyMs);
        urlAttempts.push({ provider, tool: toolName, candidateRank: entry.candidateRank, outcome: "success" });
        results.set(url, {
          status: "fulfilled",
          value: attachRouteMetadata(entry.binding, outcome.output, {
            ...spec.meta,
            ...(entry.candidate.promotedByAllowance ? { selection: "renewable-allowance" } : {}),
            candidateRank: entry.candidateRank,
            providerAttempt: urlAttempts.filter((a) => a.outcome !== "skipped").length,
            attempts: [...urlAttempts],
          }),
        });
        continue;
      }
      if (outcome.kind === "empty") {
        urlAttempts.push({ provider, tool: toolName, candidateRank: entry.candidateRank, outcome: "empty" });
        const currentFb = fallbackByUrl.get(url);
        if (!currentFb || isBetterFallback(outcome.output, currentFb.output)) {
          fallbackByUrl.set(url, { entry, output: outcome.output });
        }
        nextRemaining.push(url);
        continue;
      }
      if (outcome.kind !== "error") continue;
      const { error } = outcome;
      const failure = classifyFailure(error, signal ? { signal } : undefined);
      if (failure.kind === "caller_abort") throw error;
      lastErrorByUrl.set(url, error);
      const skippedProbe = isZeroCostProbe && failure.failoverProvider;
      const failover = failure.failoverProvider || spec.failover(error);
      urlAttempts.push({
        provider, tool: toolName, candidateRank: entry.candidateRank,
        outcome: skippedProbe ? "skipped" : "error",
        ...(failure.status ? { status: failure.status } : {}),
      });
      if ((stopChainProvider(entry.binding, ctx.config) && !(error instanceof SecretUnavailableError)) || stopsDispatch(error, failure) || !failover) {
        results.set(url, { status: "rejected", reason: autoFailure(error, urlAttempts, "fetch_auto") });
        continue;
      }
      if (!skippedProbe && !providerFaultRecorded) {
        providerFaultRecorded = true;
        if (failure.penalizeProvider) {
          ctx.noteOutcome(provider, true, "fetch", channelCooldownMs(error, isKeyless));
        }
        if (failure.kind === "quota_exhausted") providerExhausted.add(provider);
        else if (failure.providerWide) providerWideFailed.add(provider);
      }
      nextRemaining.push(url);
    }

    if (anySucceeded) ctx.noteOutcome(provider, false, "fetch", undefined, maxSuccessLatency);
    remaining = nextRemaining;
    if (!isZeroCostProbe) {
      if (isKeylessProbe) keylessProbes += 1;
      else realRounds += 1;
    }
  }

  for (const url of remaining) {
    const urlAttempts = attemptsByUrl.get(url)!;
    const fb = fallbackByUrl.get(url);
    if (fb) {
      results.set(url, {
        status: "fulfilled",
        value: attachRouteMetadata(fb.entry.binding, fb.output, {
          ...spec.meta,
          candidateRank: fb.entry.candidateRank,
          providerAttempt: urlAttempts.filter((a) => a.outcome !== "skipped").length,
          attempts: urlAttempts,
        }),
      });
    } else {
      results.set(url, {
        status: "rejected",
        reason: autoFailure(lastErrorByUrl.get(url) ?? new Error(spec.emptyError), urlAttempts, "fetch_auto"),
      });
    }
  }
  return results;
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
