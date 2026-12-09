import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { abortError, isAbortError } from "./errors.js";
import { cleanError, isToolErrorResult, result } from "./provenance.js";
import { routeCallOptions } from "./routing-runner.js";
import type { CallToolOptions, ProviderConfig, ToolBinding, ToolkitConfig } from "./types.js";

export interface ProbeContext {
  config: ToolkitConfig;
  bindings: ReadonlyMap<string, ToolBinding>;
  validateArguments: (tool: Tool, arguments_: Record<string, unknown>) => Record<string, unknown>;
  poolStatus: (provider: string, config: ProviderConfig, verbose: boolean, isOwner: boolean) => unknown;
}

export async function runProbe(
  ctx: ProbeContext,
  args: Record<string, unknown>,
  scope?: CallToolOptions,
): Promise<unknown> {
  const signal = scope?.signal;
  if (signal?.aborted) throw abortError(signal.reason);
  const provider = String(args.provider ?? "");
  const config = ctx.config.providers[provider];
  if (!config?.enabled) throw new Error(`Provider is not enabled: ${provider}`);
  const providerTools = Array.from(ctx.bindings.values()).filter((item) => item.provider === provider);
  const requested = typeof args.tool === "string" ? ctx.bindings.get(args.tool) : undefined;
  const selected = requested
    ?? providerTools.find((item) => item.exposed.name === `${provider}_search`)
    ?? providerTools.find((item) => item.upstreamName === "search")
    ?? providerTools.find((item) => /search/i.test(item.exposed.name))
    ?? providerTools[0];
  if (!selected || selected.provider !== provider) throw new Error(`No callable tool found for provider: ${provider}`);
  if (scope?.allowTool && !scope.allowTool(selected.exposed)) {
    throw new Error(`Tool ${selected.exposed.name} is not available for this token`);
  }
  // Each call is pinned to one slot, walking the pool, so sticky and drain pools are probed key by key.
  const requestedSlot = typeof args.slot === "number" && Number.isInteger(args.slot) ? args.slot : undefined;
  if (requestedSlot !== undefined && (requestedSlot < 0 || requestedSlot >= config.keys.length)) {
    throw new Error(`${provider} has no key slot ${requestedSlot}`);
  }
  const slots = requestedSlot !== undefined
    ? [requestedSlot]
    : config.keys.length
      ? Array.from({ length: Math.min(Number(args.calls ?? config.keys.length), config.keys.length, 12) }, (_, index) => index)
      : [undefined];
  const attempts: unknown[] = [];
  const effectiveArgs = ctx.validateArguments(selected.exposed, probeArguments(selected.exposed, String(args.query ?? ""), 1));
  const routeOptions = routeCallOptions(ctx.config, selected, signal);
  for (const [index, slot] of slots.entries()) {
    if (signal?.aborted) throw abortError(signal.reason);
    const options = {
      ...routeOptions,
      ...(slot !== undefined ? { slot } : {}),
    };
    try {
      const output = await selected.call(effectiveArgs, options);
      attempts.push({ index: index + 1, ...(slot !== undefined ? { slot } : {}), ok: !isToolErrorResult(output), meta: extractMeta(output) });
    } catch (error) {
      if (isAbortError(error, signal)) throw error;
      attempts.push({ index: index + 1, ...(slot !== undefined ? { slot } : {}), ok: false, error: cleanError(error) });
    }
  }
  return result({
    provider,
    tool: selected.exposed.name,
    attempts,
    status: ctx.poolStatus(provider, config, true, scope?.isOwner !== false),
  });
}

export function extractMeta(value: unknown): unknown {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  return record._meta ?? record.structuredContent;
}

export function probeArguments(tool: Tool, query: string, limit: number): Record<string, unknown> {
  const properties = tool.inputSchema && typeof tool.inputSchema === "object"
    ? (tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}
    : {};
  const args: Record<string, unknown> = {};
  const queryName = ["query", "q", "search_query"].find((name) => name in properties) ?? "query";
  args[queryName] = query;
  for (const name of ["max_results", "maxResults", "numResults", "limit", "count", "num"]) {
    if (name in properties) {
      args[name] = limit;
      break;
    }
  }
  return args;
}
