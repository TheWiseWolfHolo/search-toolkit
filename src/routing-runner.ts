import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  abortError, CapabilityGateError, HttpError, InvalidRequestError, isAbortError, isPageFailure, isQuotaExhausted,
  isTimeout, PlanLimitError, shouldFailoverProvider, statusFromError, textOfContent, ToolResultError,
} from "./errors.js";
import { bodyText, isUsableFetchText } from "./fetching.js";
import { eligibleSlots } from "./keys.js";
import { mergeItems, type MergedItem } from "./merge.js";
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
  outcome: "success" | "error" | "empty" | "skipped";
  status?: number;
}

export interface ChainSpec {
  tool: string;
  capability: AutoCapability;
  maxProviders: number;
  meta: Record<string, unknown>;
  emptyError: string;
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
  noteOutcome: (provider: string, failed: boolean, capability?: AutoCapability, cooldownMs?: number) => void;
}

const KEYLESS_PROVIDER_NAMES = ["parallel_mcp", "you_mcp", "tavily_keyless", "firecrawl_mcp"] as const;
const KEYLESS_FETCH_PROBES = new Set([
  "parallel_mcp_web_fetch",
  "firecrawl_mcp_firecrawl_scrape",
  "tavily_keyless_fetch",
  "you_mcp_you_extract",
]);
/** Maximum failed/empty keyless fetch probes that do not consume the billed `maxProviders` failover budget. */
const MAX_KEYLESS_FETCH_PROBES = 2;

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

export function eligibleBuckets(
  ctx: RoutingContext,
  candidates: AutoCandidate[],
  capability: AutoCapability,
): {
  active: RoutedCandidate[];
  cooling: RoutedCandidate[];
} {
  const matched = candidates
    .map((candidate, index) => ({ candidate, candidateRank: index + 1, binding: ctx.bindings.get(candidate.name) }))
    .filter((entry): entry is RoutedCandidate => {
      if (!entry.binding) return false;
      if (entry.binding.exposed.name === "vercel_parallel_fast" && !isVercelParallelPromotionActive()) return false;
      return ctx.config.providers[entry.binding.provider]?.auto.includes(capability) === true;
    });
  // Healthy providers first, then ones failing repeatedly right now, then ones left only with
  // exhausted keys (worth one last try); cooling providers (all keys benched or keyless cooldown) are kept separate.
  const scores = ctx.rotation.providerFailureScores(capability);
  const cooldowns = ctx.rotation.providerCooldowns(capability);
  const ready: RoutedCandidate[] = [];
  const flaky: RoutedCandidate[] = [];
  const sunk: RoutedCandidate[] = [];
  const cooling: RoutedCandidate[] = [];
  for (const entry of matched) {
    const provider = entry.binding.provider;
    const config = ctx.config.providers[provider];
    const keys = config?.keys ?? [];
    const slots = config ? eligibleSlots(config, [entry.binding.upstreamName, entry.binding.exposed.name]) : undefined;
    // Capability-gated with zero eligible slots (e.g., paid-only tool on a free-only pool): skip outright.
    if (slots && slots.length === 0) continue;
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
    if ((scores.get(provider) ?? 0) >= FLAKY_SCORE) flaky.push(entry);
    else ready.push(entry);
  }
  return { active: [...ready, ...flaky, ...sunk], cooling };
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

  for (const entry of eligible) {
    if (signal?.aborted) throw abortError(signal.reason);
    if (realAttempts >= spec.maxProviders) break;
    const provider = entry.binding.provider;
    const toolName = entry.binding.exposed.name;
    const isKeyless = (ctx.config.providers[provider]?.keys.length ?? 0) === 0;
    if (providerWideFailed.has(provider)) continue;
    const callOpts = routeCallOptions(ctx.config, entry.binding, signal);
    if (providerExhausted.has(provider) && !callOpts?.allowExhausted) continue;

    const base = { provider, tool: toolName, candidateRank: entry.candidateRank };
    const isZeroCostProbe = toolName === "direct_markdown_fetch";
    const isKeylessFetchProbe = spec.capability === "fetch" && KEYLESS_FETCH_PROBES.has(toolName);
    const consumeFetchProbeBudget = (): boolean => {
      if (isKeylessFetchProbe && keylessFetchProbes < MAX_KEYLESS_FETCH_PROBES) {
        keylessFetchProbes += 1;
        return true;
      }
      return false;
    };

    try {
      const raw = await entry.binding.call(adaptCandidateArguments(entry.binding.exposed, entry.candidate.nativeArguments ?? {}), callOpts);
      if (isToolErrorResult(raw)) {
        throw new ToolResultError(textOfContent(bodyBlocks(raw)).slice(0, 500), bodyBlocks(raw));
      }
      const output = spec.transform ? spec.transform(raw, provider) : raw;
      if (isToolErrorResult(output)) {
        throw new ToolResultError(textOfContent(bodyBlocks(output)).slice(0, 500), bodyBlocks(output));
      }
      if (spec.usable && !spec.usable(output)) {
        attempts.push({ ...base, outcome: "empty" });
        if (!consumeFetchProbeBudget()) realAttempts += 1;
        if (!fallback || isBetterFallback(output, fallback.output)) fallback = { entry, output };
        continue;
      }
      attempts.push({ ...base, outcome: "success" });
      realAttempts += 1;
      ctx.noteOutcome(provider, false, spec.capability);
      return attachRouteMetadata(entry.binding, output, {
        ...spec.meta,
        candidateRank: entry.candidateRank,
        providerAttempt: realAttempts,
        attempts,
      });
    } catch (error) {
      if (isAbortError(error, signal)) throw error;
      lastError = error;
      const status = statusFromError(error);
      const skippedProbe = isZeroCostProbe && shouldFailoverProvider(error);
      attempts.push({
        ...base,
        outcome: skippedProbe ? "skipped" : "error",
        ...(status ? { status } : {}),
      });
      if (!skippedProbe) {
        const failover = shouldFailoverProvider(error) || spec.failover?.(error) === true;
        if (!failover || !consumeFetchProbeBudget()) realAttempts += 1;
        if (shouldPenalizeProvider(error)) {
          ctx.noteOutcome(provider, true, spec.capability, keylessCooldownMs(error, isKeyless));
        }
        if (isQuotaExhausted(error)) {
          providerExhausted.add(provider);
        } else if (isProviderWideFault(error, status)) {
          providerWideFailed.add(provider);
        }
      }
      if (!shouldFailoverProvider(error) && !spec.failover?.(error)) throw autoFailure(error, attempts, spec.tool);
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
  const pair = active.filter((entry) => {
    const index = searchIndex(entry.binding.exposed.name, entry.binding.provider);
    if (seen.has(index)) return false;
    seen.add(index);
    return true;
  }).slice(0, 2);
  if (pair.length < 2) return undefined;

  const settled = await Promise.allSettled(
    pair.map((entry) => entry.binding.call(
      adaptCandidateArguments(entry.binding.exposed, entry.candidate.nativeArguments ?? {}),
      routeCallOptions(ctx.config, entry.binding, signal),
    )),
  );
  if (signal?.aborted) throw abortError(signal.reason);

  const lists: Array<{ provider: string; items: MergedItem[] }> = [];
  const routes: Route[] = [];
  const failed: string[] = [];
  const empty: string[] = [];
  const errors: unknown[] = [];
  const history: ChainHistory = { attempts: [] };

  settled.forEach((outcome, index) => {
    const entry = pair[index] as RoutedCandidate;
    const { provider, upstreamName, exposed } = entry.binding;
    const isKeyless = (ctx.config.providers[provider]?.keys.length ?? 0) === 0;
    const base = { provider, tool: exposed.name, candidateRank: entry.candidateRank };
    if (outcome.status === "rejected") {
      history.lastError = outcome.reason;
      errors.push(outcome.reason);
      const status = statusFromError(outcome.reason);
      history.attempts.push({ ...base, outcome: "error", ...(status ? { status } : {}) });
      failed.push(provider);
      if (shouldPenalizeProvider(outcome.reason)) {
        ctx.noteOutcome(provider, true, spec.capability, keylessCooldownMs(outcome.reason, isKeyless));
      }
      return;
    }
    if (isToolErrorResult(outcome.value)) {
      const toolErr = new ToolResultError(textOfContent(bodyBlocks(outcome.value)).slice(0, 500), bodyBlocks(outcome.value));
      history.lastError = toolErr;
      errors.push(toolErr);
      history.attempts.push({ ...base, outcome: "error" });
      failed.push(provider);
      if (shouldPenalizeProvider(toolErr)) {
        ctx.noteOutcome(provider, true, spec.capability, keylessCooldownMs(toolErr, isKeyless));
      }
      return;
    }
    const filtered = spec.transform ? spec.transform(outcome.value, provider) : outcome.value;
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
    ctx.noteOutcome(provider, false, spec.capability);
    lists.push({ provider, items: items as MergedItem[] });
    routes.push({ provider, tool: exposed.name, upstreamTool: upstreamName });
  });

  const merged = mergeItems(lists, limit);
  const summary: CrossCheckSummary = {
    routes,
    failed,
    empty,
    status: lists.length === 2 ? "complete" : lists.length === 1 ? "partial" : "unavailable",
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
  const auto = { ...spec.meta, crossCheck: summary };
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

export function isLocalNoHealthySlotsError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /has no healthy key slots available/i.test(msg);
}

export function shouldPenalizeProvider(error: unknown): boolean {
  if (error instanceof PlanLimitError || error instanceof CapabilityGateError || error instanceof InvalidRequestError) return false;
  if (isLocalNoHealthySlotsError(error)) return false;
  return shouldFailoverProvider(error) && !isPageFailure(error);
}

export function isProviderWideFault(error: unknown, status: number | undefined): boolean {
  if (isPageFailure(error) || error instanceof PlanLimitError || error instanceof CapabilityGateError) return false;
  if (isTimeout(error)) return true;
  if (status !== undefined) return status === 401 || status === 429 || status === 434 || status >= 500;
  return shouldFailoverProvider(error);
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
