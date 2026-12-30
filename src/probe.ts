import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { abortError, CapabilityGateError, isAbortError, isPolicyBlock, isSharedRateLimit, isTerminalPageError, SecretUnavailableError, textOfContent } from "./errors.js";
import { eligibleSlots } from "./keys.js";
import { bodyBlocks, cleanError, isToolErrorResult, result } from "./provenance.js";
import { providerDefinitionFor } from "./providers/definitions.js";
import { routeCallOptions } from "./routing-runner.js";
import type { CallToolOptions, ProviderConfig, ToolBinding, ToolkitConfig } from "./types.js";

export interface ProbeContext {
  config: ToolkitConfig;
  bindings: ReadonlyMap<string, ToolBinding>;
  validateArguments: (tool: Tool, arguments_: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>;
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
  if (args.tool !== undefined && !requested) throw new Error(`Unknown probe tool: ${String(args.tool)}`);
  const selected = requested
    ?? providerTools.find((item) => item.exposed.name === `${provider}_search`)
    ?? providerTools.find((item) => item.upstreamName === "search")
    ?? providerTools.find((item) => /search/i.test(item.exposed.name))
    ?? providerTools.find((item) => item.exposed.annotations?.readOnlyHint === true
      && ["url", "urls"].some((field) => Object.hasOwn(item.exposed.inputSchema.properties ?? {}, field)));
  if (!selected || selected.provider !== provider) throw new Error(`No callable tool found for provider: ${provider}`);
  if (scope?.allowTool && !scope.allowTool(selected.exposed)) {
    throw new Error(`Tool ${selected.exposed.name} is not available for this token`);
  }
  if (selected.exposed.annotations?.readOnlyHint !== true || selected.exposed.annotations.destructiveHint === true
    || selected.exposed.annotations.idempotentHint === false) {
    throw new CapabilityGateError("Rotation probes require a read-only retrieval tool");
  }
  // Each call is pinned to one slot, walking the pool, so sticky and drain pools are probed key by key.
  const requestedSlot = typeof args.slot === "number" && Number.isInteger(args.slot) ? args.slot : undefined;
  if (requestedSlot !== undefined && (requestedSlot < 0 || requestedSlot >= config.keys.length)) {
    throw new Error(`${provider} has no key slot ${requestedSlot}`);
  }
  const probePolicy = providerDefinitionFor(provider, config)?.pool?.probe;
  if (probePolicy) {
    const toolAllowed = !probePolicy.allowedTools || (typeof args.tool === "string" && probePolicy.allowedTools.includes(args.tool));
    if ((probePolicy.ownerOnly && scope?.isOwner === false)
      || (probePolicy.requireExplicitSlot && requestedSlot === undefined)
      || !toolAllowed) {
      const label = providerDefinitionFor(provider, config)?.displayName ?? provider;
      const toolHint = probePolicy.allowedTools?.length ? ` and tool ${probePolicy.allowedTools.join(" or ")}` : "";
      throw new CapabilityGateError(`${label} probes require owner access, one explicit slot${toolHint}`);
    }
  }
  const allowed = eligibleSlots(config, [selected.upstreamName, selected.exposed.name]);
  if (allowed && (!allowed.length || (requestedSlot !== undefined && !allowed.includes(requestedSlot)))) {
    throw new CapabilityGateError(`No permitted key slot for this probe of ${selected.exposed.name}`);
  }
  const slots = requestedSlot !== undefined
    ? [requestedSlot]
    : config.keys.length
      ? (allowed ?? config.keys.map((_, slot) => slot)).slice(0, Math.min(Number(args.calls ?? config.keys.length), 12))
      : [undefined];
  const attempts: unknown[] = [];
  const effectiveArgs = await ctx.validateArguments(selected.exposed, probeArguments(selected.exposed, String(args.query ?? ""), 1));
  const routeOptions = routeCallOptions(ctx.config, selected, signal);
  for (const [index, slot] of slots.entries()) {
    if (signal?.aborted) throw abortError(signal.reason);
    const options = {
      ...routeOptions,
      ...(slot !== undefined ? { slot } : {}),
    };
    try {
      const output = await selected.call(effectiveArgs, options);
      if (signal?.aborted) throw abortError(signal.reason);
      const failed = isToolErrorResult(output);
      attempts.push({ index: index + 1, ...(slot !== undefined ? { slot } : {}), ok: !failed, meta: extractMeta(output),
        ...(failed ? { error: cleanError(textOfContent(bodyBlocks(output))) } : {}) });
      if (failed) break;
    } catch (error) {
      if (isAbortError(error, signal)) throw error;
      attempts.push({ index: index + 1, ...(slot !== undefined ? { slot } : {}), ok: false, error: cleanError(error) });
      if (error instanceof SecretUnavailableError || isPolicyBlock(error) || isSharedRateLimit(error) || isTerminalPageError(error)) break;
    }
  }
  return result({
    provider,
    tool: selected.exposed.name,
    attempts,
    ...(requestedSlot === undefined && (allowed?.length ?? config.keys.length) > 12
      ? { notice: "A probe checks up to 12 slots. Use slot to probe another key." } : {}),
    status: ctx.poolStatus(provider, config, true, scope?.isOwner !== false),
  });
}

export function extractMeta(value: unknown): unknown {
  if (!value || typeof value !== "object") return undefined;
  // A probe serializes this field into visible content. Never copy the upstream envelope.
  const latencyMs = (value as { _meta?: { searchToolkit?: { latencyMs?: unknown } } })._meta?.searchToolkit?.latencyMs;
  return typeof latencyMs === "number" ? { searchToolkit: { latencyMs } } : undefined;
}

export function probeArguments(tool: Tool, query: string, limit: number): Record<string, unknown> {
  const properties = tool.inputSchema && typeof tool.inputSchema === "object"
    ? (tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}
    : {};
  const args: Record<string, unknown> = {};
  const fields = ["query", "q", "search_query", "url", "urls"];
  const queryName = fields.find((name) => tool.inputSchema.required?.includes(name))
    ?? fields.find((name) => name in properties) ?? "query";
  args[queryName] = queryName === "urls" ? [query] : query;
  for (const name of ["max_results", "maxResults", "numResults", "limit", "count", "num"]) {
    if (name in properties) {
      args[name] = limit;
      break;
    }
  }
  return args;
}
