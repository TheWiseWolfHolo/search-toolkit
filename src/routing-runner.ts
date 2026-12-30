import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { prioritizeRenewable } from "./allowance.js";
import {
  abortError, AutoFailure, type AutoAttempt, classifyFailure, HttpError, isQuotaExhausted, isSharedRateLimit, isTerminalPageError,
  ProviderFaultError, ProviderRejectedError, retryAfterMsFromError, SecretUnavailableError, shouldFailoverProvider, statusFromError, TargetPageError, textOfContent, ToolResultError,
} from "./errors.js";
import { bodyText, extractBatchPages, isUsableFetchText, wrapBatchPageResult } from "./fetching.js";
import { eligibleSlots } from "./keys.js";
import { hasUnresolvedHushkeyRef } from "./secrets.js";
import { mergeItems } from "./merge.js";
import {
  attachRouteMetadata, bodyBlocks, cleanError, isToolErrorResult, redactSnippet, routeBlock, type Route,
} from "./provenance.js";
import {
  DERIVED_KEYLESS_FETCH_PROBES, DERIVED_KEYLESS_PROVIDER_NAMES, DERIVED_NON_ITEM_TOOLS,
  PROVIDER_DEFINITIONS, providerDefinitionFor,
} from "./providers/definitions.js";
import { renderPayload } from "./render.js";
import { assessSearchQuality, itemsOf, payloadRecordOf } from "./result-postprocess.js";
import { isVercelParallelFree, isVercelParallelPromotionActive } from "./rest/providers/vercel-gateway.js";
import { FLAKY_SCORE, penaltyFor, type RotationStore } from "./rotation.js";
import type { AutoCandidate, AutoMode } from "./routes.js";
import type { AutoCapability, CallOptions, NormalizedFetchPageError, SearchItem, ToolBinding, ToolkitConfig } from "./types.js";

export type { AutoAttempt } from "./errors.js";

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
  rejectedProviders?: Set<string>;
  transientOnly?: boolean;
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
  prepareProviderSecrets?: (provider: string, signal?: AbortSignal) => Promise<void>;
  noteHedgeLoss?: (provider: string, capability: AutoCapability, elapsedMs: number, hedgeAfterMs: number) => void;
  noteAdapterContractDrift?: (provider: string, tool: string, capability: AutoCapability, error: unknown) => void;
  contractDrift?: (provider: string, tool: string, capability: AutoCapability) => boolean;
  trackWork?: (promise: Promise<unknown>) => void;
  allowancePolicy?: import("./types.js").AllowancePolicy;
  noteLatency?: (provider: string, elapsedMs: number, capability: AutoCapability) => void;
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

export function searchIndex(tool: string, provider: string, config?: ToolkitConfig): string {
  const def = providerDefinitionFor(provider, config?.providers[provider]);
  if (def?.routing?.resolveIndexFamily) return def.routing.resolveIndexFamily(tool);
  if (def?.routing?.indexFamily) return def.routing.indexFamily;
  if (tool === "vercel_parallel_fast") return "parallel";
  if (tool === "vercel_deepseek_search" || tool === "vercel_deepseek_fetch") return "deepseek";
  if (tool.startsWith("monid_")) return PROVIDER_DEFINITIONS.monid?.routing?.resolveIndexFamily?.(tool) ?? "monid";
  return def?.id ?? provider;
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

/** A stale read is safe only when every attempted route failed temporarily. */
export function canUseStale(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted || error instanceof SecretUnavailableError || isTerminalPageError(error)) return false;
  if (error instanceof AutoFailure) return error.transient;
  const failure = classifyFailure(error);
  return failure.failoverProvider && ["timeout", "transient_upstream", "rate_limit", "shared_rate_limit", "target_page"].includes(failure.kind);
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
  quality: "balanced" | "max" = "balanced",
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
  const slow: RoutedCandidate[] = [];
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
    if (isFlaky || ctx.contractDrift?.(provider, entry.binding.exposed.name, capability)) flaky.push(entry);
    else if (isSlow) slow.push(entry);
    else ready.push(entry);
  }
  const preferred = prioritizeRenewable(ready, ctx, capability, {
    quality, ...(ctx.allowancePolicy ? { allowancePolicy: ctx.allowancePolicy } : {}),
  });
  return { active: [...preferred, ...slow, ...flaky, ...sunk], cooling };
}

type LegOutcome =
  | { kind: "success"; entry: RoutedCandidate; output: unknown; latencyMs: number }
  | { kind: "empty"; entry: RoutedCandidate; output: unknown; thin?: boolean }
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

function nextRecoveryAt(ctx: RoutingContext, cooling: RoutedCandidate[], capability: AutoCapability): string {
  const now = Date.now();
  const channels = ctx.rotation.providerCooldowns(capability, now);
  const times = cooling.map(({ binding, slots }) => {
    const name = binding.provider;
    const keys = ctx.config.providers[name]!.keys;
    const states = ctx.rotation.slotStates(name, keys, routeCallOptions(ctx.config, binding)?.allowExhausted);
    const slot = keys.length ? Math.min(...states.map(({ state, until }, i) => slots && !slots.includes(i)
      ? Infinity : state === "benched" ? until ?? Infinity : 0)) : 0;
    return Math.max(channels.get(name) ?? 0, ctx.secretCooldownUntil?.(name) ?? 0, slot);
  });
  const recovery = Math.min(...times);
  return Number.isFinite(recovery) && recovery > now ? ` (next recovery at ${new Date(recovery).toISOString()})` : "";
}

function thinSearch(output: unknown, spec: ChainSpec): boolean {
  return spec.capability === "search" && assessSearchQuality(output, {
    mode: (spec.meta.mode ?? "general") as AutoMode, hasFreshness: Boolean(spec.meta.freshness),
  }).tier === "thin_fallback";
}

function betterSearchFallback(candidate: unknown, current: unknown): boolean {
  return assessSearchQuality(candidate).citableCount > assessSearchQuality(current).citableCount;
}

function checkedOutput(output: unknown): unknown {
  if (isToolErrorResult(output)) {
    const blocks = bodyBlocks(output);
    throw new ToolResultError(redactSnippet(textOfContent(blocks), 500), blocks);
  }
  return output;
}

async function executeLeg(
  ctx: RoutingContext, spec: ChainSpec, entry: RoutedCandidate, legSignal?: AbortSignal,
  onDispatch?: (start: number) => void,
): Promise<LegOutcome> {
  const provider = entry.binding.provider;
  try {
    if (legSignal?.aborted) throw abortError(legSignal.reason);
    await ctx.prepareProviderSecrets?.(provider, legSignal);
    if (legSignal?.aborted) throw abortError(legSignal.reason);
    const startedAt = Date.now();
    onDispatch?.(startedAt);
    const raw = checkedOutput(await entry.binding.call(
      adaptCandidateArguments(entry.binding.exposed, entry.candidate.nativeArguments ?? {}),
      routeCallOptions(ctx.config, entry.binding, legSignal),
    ));
    if (legSignal?.aborted) throw abortError(legSignal.reason);
    const output = spec.transform ? checkedOutput(spec.transform(raw, provider)) : raw;
    const thin = thinSearch(output, spec);
    if (thin || spec.usable?.(output) === false) {
      if (stopChainProvider(entry.binding, ctx.config)) throw new ProviderFaultError(
        `${provider} accepted the run but returned no usable content. No additional request was sent.`,
        { scope: "provider", acceptance: "accepted", stopProviderFailover: true },
      );
      return { kind: "empty", entry, output, thin };
    }
    return { kind: "success", entry, output, latencyMs: Math.max(0, Date.now() - startedAt) };
  } catch (error) {
    if (legSignal?.aborted) return { kind: "aborted_hedge", entry };
    return { kind: "error", entry, error };
  }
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
  const { active, cooling } = eligibleBuckets(ctx, candidates, spec.capability, spec.meta.quality === "max" ? "max" : "balanced");
  // Cross-check fallback must obey the same restrictions as the original pair.
  const eligible = history || spec.meta.crossCheck ? active.filter(({ binding }) => canRunConcurrently(binding, ctx.config)) : active;
  if (!eligible.length && !history) {
    if (cooling.length) {
      const hint = nextRecoveryAt(ctx, cooling, spec.capability);
      throw new Error(`${spec.tool} has no healthy key slots available${hint}`);
    }
    throw new Error(spec.emptyError);
  }

  const attempts = history ? [...history.attempts] : [];
  let lastError = history?.lastError;
  let transientOnly = history?.transientOnly ?? true;
  let fallback = history?.fallback;
  let realAttempts = attempts.filter((attempt) => attempt.outcome !== "skipped").length;
  let keylessFetchProbes = 0;
  const rejectedProviders = history?.rejectedProviders ?? new Set<string>();
  const providerWideFailed = new Set(rejectedProviders);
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

  const recordNonSuccess = (outcome: Exclude<LegOutcome, { kind: "success" } | { kind: "aborted_hedge" }>): { fatal?: Error } => {
    const { entry } = outcome;
    const provider = entry.binding.provider;
    const toolName = entry.binding.exposed.name;
    const isKeyless = (ctx.config.providers[provider]?.keys.length ?? 0) === 0;
    const base = { provider, tool: toolName, candidateRank: entry.candidateRank };
    if (outcome.kind === "empty") {
      transientOnly = false;
      attempts.push({ ...base, outcome: outcome.thin ? "thin_fallback" : "empty" });
      if (!consumeFetchProbeBudget(toolName)) realAttempts += 1;
      // Only a recognized empty list may stand in for a search miss. Never serve
      // an unknown envelope or a list whose entries lack a citable source.
      const emptyContext = toolName === "brave_llm_context" && !!payloadRecordOf(outcome.output)?.grounding;
      if (!outcome.thin && spec.capability !== "fetch" && !emptyContext && itemsOf(outcome.output)?.length !== 0) {
        lastError = new Error(`${toolName} returned no verifiable result links`);
      } else if (!fallback || (spec.capability === "fetch" ? betterFetchFallback : betterSearchFallback)(outcome.output, fallback.output)) {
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
    if (!skippedProbe && !canUseStale(error, signal)) transientOnly = false;
    attempts.push({
      ...base,
      outcome: skippedProbe ? "skipped" : "error",
      ...(status ? { status } : {}),
    });
    if (failure.kind === "adapter_contract") {
      ctx.noteAdapterContractDrift?.(provider, toolName, spec.capability, error);
      if (rejectedProviders.size) throw autoFailure(error, attempts, spec.tool);
      rejectedProviders.add(provider);
      providerWideFailed.add(provider);
    }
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
    const primarySource = searchIndex(primary.binding.exposed.name, primary.binding.provider, ctx.config);
    for (let j = primaryIndex + 1; j < eligible.length; j += 1) {
      if (attemptedIndices.has(j)) continue;
      const cand = eligible[j]!;
      if (cand.binding.exposed.name === "direct_markdown_fetch" || !canRunConcurrently(cand.binding, ctx.config)) continue;
      if (!canTryEntry(cand) || hasUnresolvedHushkeyRef(ctx.config.providers[cand.binding.provider])) continue;
      const candSource = searchIndex(cand.binding.exposed.name, cand.binding.provider, ctx.config);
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
      const outcome = await executeLeg(ctx, spec, entry, signal);
      if (signal?.aborted) throw abortError(signal.reason);
      if (outcome.kind === "success") return finishSuccess(outcome);
      if (outcome.kind !== "aborted_hedge") {
        const { fatal } = recordNonSuccess(outcome);
        if (fatal) throw fatal;
      }
      continue;
    }

    const primaryLink = linkAbortController(signal);
    let primaryStartedAt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const trigger = Promise.withResolvers<"hedge">();
    const hedgeTrigger = trigger.promise;
    const primaryPromise = executeLeg(ctx, spec, entry, primaryLink.controller.signal, (start) => {
      primaryStartedAt = start;
      timer = setTimeout(() => trigger.resolve("hedge"), hedgeAfterMs);
      timer.unref?.();
    });
    ctx.trackWork?.(primaryPromise);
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
    const backupPromise = executeLeg(ctx, spec, backupEntry, backupLink.controller.signal);
    ctx.trackWork?.(backupPromise);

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
        if (ctx.noteHedgeLoss) ctx.noteHedgeLoss(entry.binding.provider, spec.capability, elapsedMs, hedgeAfterMs);
        else ctx.noteLatency?.(entry.binding.provider, elapsedMs, spec.capability);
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
      ...(thinSearch(fallback.output, spec) ? { qualityTier: "thin_fallback" } : {}),
      candidateRank: fallback.entry.candidateRank,
      providerAttempt: realAttempts,
      attempts,
    });
  }
  throw autoFailure(lastError ?? new Error(spec.emptyError), attempts, spec.tool, transientOnly);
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
  const { active } = eligibleBuckets(ctx, candidates, spec.capability, spec.meta.quality === "max" ? "max" : "balanced");
  const distinct = active.filter((entry) => {
    if (NON_ITEM_TOOLS.has(entry.binding.exposed.name) || !canRunConcurrently(entry.binding, ctx.config)) return false;
    const index = searchIndex(entry.binding.exposed.name, entry.binding.provider, ctx.config);
    if (seen.has(index)) return false;
    seen.add(index);
    return true;
  });
  const pair = distinct.slice(0, Math.min(2, spec.maxProviders));
  if (pair.length < 2) return undefined;

  const rejectedProviders = new Set<string>();
  const history: ChainHistory = { attempts: [], rejectedProviders };
  const group = linkAbortController(signal);
  const running = new Map<RoutedCandidate, Promise<LegOutcome>>();
  const started = new Map<RoutedCandidate, number>();
  const dispatched = new Map<RoutedCandidate, Promise<number>>();
  const finished = new Map<RoutedCandidate, LegOutcome>();
  const launch = (entry: RoutedCandidate) => {
    const ready = Promise.withResolvers<number>();
    dispatched.set(entry, ready.promise);
    const work = executeLeg(ctx, spec, entry, group.controller.signal, (time) => {
      started.set(entry, time);
      ready.resolve(time);
    });
    ctx.trackWork?.(work);
    running.set(entry, work);
  };
  const valid = (outcome: LegOutcome) => outcome.kind === "success" && Boolean(itemsOf(outcome.output)?.length);
  let firstMs: number | undefined;
  let endpointError: unknown;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    pair.forEach(launch);
    while (running.size) {
      const third = distinct[2];
      const slow = running.keys().next().value;
      const mayRefill = third && !endpointError && !rejectedProviders.has(third.binding.provider)
        && finished.size + running.size < Math.min(3, spec.maxProviders);
      const wait: Array<Promise<LegOutcome | "hedge">> = [...running.values()];
      if (mayRefill && firstMs !== undefined && slow && (spec.hedgeAfterMs ?? 0) > 0
        && !hasUnresolvedHushkeyRef(ctx.config.providers[third.binding.provider])) {
        const threshold = Math.max(2500, spec.hedgeAfterMs ?? 0, firstMs * 3);
        wait.push(dispatched.get(slow)!.then((start) => new Promise<"hedge">((resolve) => {
          if (group.controller.signal.aborted || !running.has(slow)) return;
          timer = setTimeout(() => resolve("hedge"), Math.max(0, start + threshold - Date.now()));
          timer.unref?.();
        })));
      }
      const outcome = await Promise.race(wait);
      if (timer) clearTimeout(timer);
      if (signal?.aborted) throw abortError(signal.reason);
      if (outcome === "hedge") {
        launch(third!);
        continue;
      }
      const { entry } = outcome;
      running.delete(entry);
      finished.set(entry, outcome);
      if (outcome.kind === "error") {
        const failure = classifyFailure(outcome.error);
        let stop = stopsDispatch(outcome.error, failure);
        if (failure.kind === "adapter_contract") {
          ctx.noteAdapterContractDrift?.(entry.binding.provider, entry.binding.exposed.name, spec.capability, outcome.error);
          stop ||= rejectedProviders.size > 0;
          rejectedProviders.add(entry.binding.provider);
        }
        if (missingEndpoint(outcome.error)) endpointError = outcome.error;
        else if (stop) {
          const hasValid = [...finished.values()].some(valid);
          if (failure.kind === "adapter_contract" && hasValid) break;
          const attempts = [...finished, ...running].map(([leg]): AutoAttempt => {
            const result = finished.get(leg);
            const status = result?.kind === "error" ? statusFromError(result.error) : undefined;
            return { provider: leg.binding.provider, tool: leg.binding.exposed.name, candidateRank: leg.candidateRank,
              ...(status !== undefined ? { status } : {}),
              outcome: !result || result.kind === "aborted_hedge" ? "cancelled" : result.kind };
          });
          throw autoFailure(outcome.error, attempts, spec.tool);
        }
      }
      firstMs ??= outcome.kind === "success" ? outcome.latencyMs : Date.now() - (started.get(entry) ?? Date.now());
      const count = [...finished.values()].filter(valid).length;
      if (count >= 2) break;
      if (!running.size && mayRefill && count === 1 && !endpointError && !rejectedProviders.has(third.binding.provider)) launch(third);
    }
  } finally {
    if (timer) clearTimeout(timer);
    group.controller.abort();
    group.detach();
  }
  const warnings = new Set<string>();
  const lists: Array<{ provider: string; index: string; items: SearchItem[] }> = [];
  const routes: Route[] = [];
  const failed: string[] = [];
  const empty: string[] = [];
  const errors: unknown[] = [];

  for (const entry of distinct) {
    const outcome = finished.get(entry);
    const { provider, upstreamName, exposed } = entry.binding;
    const base = { provider, tool: exposed.name, candidateRank: entry.candidateRank };
    if (!outcome || outcome.kind === "aborted_hedge") {
      if (running.has(entry)) {
        history.attempts.push({ ...base, outcome: "cancelled" });
        const start = started.get(entry);
        if (pair.includes(entry) && start !== undefined && spec.hedgeAfterMs) {
          ctx.noteHedgeLoss?.(provider, spec.capability, Date.now() - start, spec.hedgeAfterMs);
        }
      }
      continue;
    }
    if (outcome.kind === "error") {
      const { error } = outcome;
      history.lastError = error;
      errors.push(error);
      const failure = classifyFailure(error);
      history.attempts.push({ ...base, outcome: "error", ...(failure.status ? { status: failure.status } : {}) });
      failed.push(provider);
      if (failure.penalizeProvider) {
        const keyless = (ctx.config.providers[provider]?.keys.length ?? 0) === 0;
        ctx.noteOutcome(provider, true, spec.capability, channelCooldownMs(error, keyless));
      }
      continue;
    }
    const items = itemsOf(outcome.output) as SearchItem[] | undefined;
    if (!items) {
      history.lastError = new Error(`${exposed.name} returned no structured search results`);
      errors.push(history.lastError);
      history.attempts.push({ ...base, outcome: "error" });
      failed.push(provider);
      continue;
    }
    if (!items.length || outcome.kind === "empty") {
      const thin = outcome.kind === "empty" && outcome.thin;
      history.attempts.push({ ...base, outcome: thin ? "thin_fallback" : "empty" });
      empty.push(provider);
      if (!items.length || thin) {
        if (!history.fallback || betterSearchFallback(outcome.output, history.fallback.output)) {
          history.fallback = { entry, output: outcome.output };
        }
      } else history.lastError = new Error(`${exposed.name} returned no verifiable result links`);
      continue;
    }
    const notes = payloadRecordOf(outcome.output)?.warnings;
    if (Array.isArray(notes)) for (const note of notes) if (typeof note === "string") warnings.add(note);
    history.attempts.push({ ...base, outcome: "success" });
    ctx.noteOutcome(provider, false, spec.capability, undefined, outcome.latencyMs);
    lists.push({ provider, index: searchIndex(exposed.name, provider, ctx.config), items });
    routes.push({ provider, tool: exposed.name, upstreamTool: upstreamName });
  }

  history.transientOnly = !empty.length && errors.every((error) => canUseStale(error, signal));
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
  const result = { items: merged, ...(warnings.size ? { warnings: [...warnings] } : {}) };
  return {
    ...history,
    summary,
    output: {
      content: [
        routeBlock(route, auto),
        { type: "text", text: renderPayload(result, { maxCharsPerItem, dedupe: false, query }) },
      ],
      structuredContent: { route, searchAuto: auto, result },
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

function batchPageFailure(problem: NormalizedFetchPageError | undefined, tool: string): Error {
  if (!problem) return new TargetPageError(`${tool} omitted target page from batch response`);
  const { code, status, error, terminal, scope } = problem;
  if (terminal || scope === "request" || scope === "policy"
    || /^(?:policy_block|invalid_request|invalid_url|private_url_not_allowed|terminal)$/i.test(code ?? "")) {
    return new ProviderFaultError(error, {
      scope: scope === "policy" || code === "policy_block" ? "policy" : "request",
      ...(status !== undefined ? { status } : {}), stopProviderFailover: true, acceptance: "not_accepted",
    });
  }
  return problem.providerFault || scope === "provider"
    ? new HttpError(error, status ?? 503, problem.retryAfterMs)
    : new TargetPageError(error, status);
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
  const { active, cooling } = eligibleBuckets(ctx, candidates, "fetch", spec.meta.quality === "max" ? "max" : "balanced");
  const results = new Map<string, PromiseSettledResult<unknown>>();

  if (!active.length) {
    const err = cooling.length
      ? new Error(`fetch_auto has no healthy key slots available${nextRecoveryAt(ctx, cooling, "fetch")}`)
      : new Error(spec.emptyError);
    for (const url of urls) results.set(url, { status: "rejected", reason: err });
    return results;
  }

  let remaining = [...urls];
  const attemptsByUrl = new Map<string, AutoAttempt[]>(urls.map((url) => [url, []]));
  const fallbackByUrl = new Map<string, { entry: RoutedCandidate; output: unknown }>();
  const lastErrorByUrl = new Map<string, unknown>();
  const permanentFaults = new Set<string>();
  const providerWideFailed = new Set<string>();
  const providerExhausted = new Set<string>();
  let rejectedProvider: string | undefined;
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

    const argsByUrl = new Map<string, Record<string, unknown>>();
    const nextRemaining: string[] = [];
    for (const url of remaining) {
      const args = adaptCandidateArguments(entry.binding.exposed, spec.singleArgsForUrl(entry.candidate, url));
      if (spec.canRunArgs && !spec.canRunArgs(entry.binding, args)) nextRemaining.push(url);
      else argsByUrl.set(url, args);
    }
    const allowed = [...argsByUrl.keys()];
    if (!allowed.length) continue;
    const batchArgs = entry.candidate.nativeBatch && entry.candidate.batchArguments && allowed.length > 1
      ? adaptCandidateArguments(entry.binding.exposed, entry.candidate.batchArguments(allowed)) : undefined;
    if (batchArgs && spec.canRunArgs && !spec.canRunArgs(entry.binding, batchArgs)) continue;

    const legResults: Array<{ url: string; outcome: LegOutcome }> = [];
    if (batchArgs) {
      try {
        await ctx.prepareProviderSecrets?.(provider, signal);
        if (signal?.aborted) throw abortError(signal.reason);
        const start = Date.now();
        let raw: unknown;
        try {
          raw = checkedOutput(await entry.binding.call(batchArgs, callOpts));
        } catch (error) {
          if (!(error instanceof TargetPageError && error.pageErrors?.length)) throw error;
          raw = { structuredContent: { data: { batchErrors: error.pageErrors } } };
        }
        if (signal?.aborted) throw abortError(signal.reason);
        const latencyMs = Date.now() - start;
        const batch = extractBatchPages(raw, allowed);
        if (!batch) throw new ProviderRejectedError(`${toolName} failed to return batchPages or batchErrors`);
        for (const url of allowed) {
          const page = batch.pages.get(url);
          try {
            if (!page) throw batchPageFailure(batch.errors.get(url), toolName);
            const wrapped = wrapBatchPageResult(entry.binding, page, {}, raw) as {
              structuredContent: { result: unknown }; _meta: unknown;
            };
            // Strip the temporary route so all outcomes receive a single final route and attempt history.
            const output = { content: bodyBlocks(wrapped), structuredContent: wrapped.structuredContent.result, _meta: wrapped._meta };
            const outcome: LegOutcome = spec.usable(wrapped, url)
              ? { kind: "success", entry, output, latencyMs } : { kind: "empty", entry, output };
            legResults.push({ url, outcome });
          } catch (error) {
            legResults.push({ url, outcome: { kind: "error", entry, error } });
          }
        }
      } catch (error) {
        for (const url of allowed) legResults.push({ url, outcome: { kind: "error", entry, error } });
      }
    } else {
      const run = async (url: string) => {
        const single = { ...entry, candidate: { ...entry.candidate, nativeArguments: argsByUrl.get(url)! } };
        const outcome = await executeLeg(ctx, {
          ...spec, tool: "fetch_auto", capability: "fetch", usable: (output) => spec.usable(output, url),
        }, single, signal);
        return { url, outcome };
      };
      if (canRunConcurrently(entry.binding, ctx.config)) legResults.push(...await Promise.all(allowed.map(run)));
      else for (const url of allowed) {
        if (signal?.aborted) throw abortError(signal.reason);
        legResults.push(await run(url));
      }
    }
    if (signal?.aborted) throw abortError(signal.reason);

    let anySucceeded = false;
    let maxSuccessLatency = 0;
    let notedProviderFault = false;
    const anotherRejection = rejectedProvider !== undefined;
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
        if (!currentFb || betterFetchFallback(outcome.output, currentFb.output)) {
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
      if (!skippedProbe && !canUseStale(error, signal)) permanentFaults.add(url);
      urlAttempts.push({
        provider, tool: toolName, candidateRank: entry.candidateRank,
        outcome: skippedProbe ? "skipped" : "error",
        ...(failure.status ? { status: failure.status } : {}),
      });
      const contract = failure.kind === "adapter_contract";
      if (contract && rejectedProvider !== provider) {
        rejectedProvider = provider;
        providerWideFailed.add(provider);
        ctx.noteAdapterContractDrift?.(provider, toolName, "fetch", error);
      }
      if ((contract && anotherRejection) || (stopChainProvider(entry.binding, ctx.config) && !(error instanceof SecretUnavailableError)) || stopsDispatch(error, failure) || !failover) {
        results.set(url, { status: "rejected", reason: autoFailure(error, urlAttempts, "fetch_auto") });
        continue;
      }
      if (!skippedProbe && !notedProviderFault) {
        if (failure.penalizeProvider) {
          notedProviderFault = true;
          ctx.noteOutcome(provider, true, "fetch", channelCooldownMs(error, isKeyless));
        }
        if (failure.kind === "quota_exhausted") providerExhausted.add(provider);
        else if (failure.providerWide) providerWideFailed.add(provider);
      }
      nextRemaining.push(url);
    }

    if (anySucceeded && !notedProviderFault) ctx.noteOutcome(provider, false, "fetch", undefined, maxSuccessLatency);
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
        reason: autoFailure(lastErrorByUrl.get(url) ?? new Error(spec.emptyError), urlAttempts, "fetch_auto", !permanentFaults.has(url)),
      });
    }
  }
  return results;
}

export function betterFetchFallback(candidate: unknown, current: unknown): boolean {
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

export function autoFailure(error: unknown, attempts: AutoAttempt[], toolName = "search_auto", transientOnly = false): AutoFailure {
  const summary = attempts
    .map((attempt) => `${attempt.provider}/${attempt.tool}[${attempt.status ?? attempt.outcome}]`)
    .join(" -> ");
  const transient = transientOnly && canUseStale(error);
  return new AutoFailure(`${toolName} failed after ${summary || "no provider attempts"}: ${cleanError(error)}`,
    attempts.map((attempt) => ({ ...attempt })), transient, error);
}
