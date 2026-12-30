import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { formatActionableError, toActionableError } from "./errors.js";
import { redactSnippet } from "./provenance.js";
import type { SearchToolkit } from "./toolkit.js";
import { GATEWAY_CALL_TOOL, MANAGEMENT_TOOL_NAMES, PROBE_TOOL } from "./tools.js";
import type { RoutingPreset, ToolkitProfile } from "./types.js";
import { PACKAGE_VERSION } from "./version.js";

const DEFAULT_MAX_INPUT_DEPTH = 64;
const MAX_CACHED_INSTRUCTIONS_PER_TOOLKIT = 128;

const instructionCache = new WeakMap<SearchToolkit, Map<string, { generation: number; text: string }>>();
const allowToolIds = new WeakMap<(tool: Tool) => boolean, number>();
let nextAllowToolId = 1;

export interface CreateProtocolServerOptions {
  profile?: ToolkitProfile;
  routingPreset?: RoutingPreset;
  allowTool?: (tool: Tool) => boolean;
  beforeCall?: (toolName: string, arguments_: Record<string, unknown>) => void;
  assertEffectiveArguments?: (toolName: string, effectiveArgs: Record<string, unknown>) => void;
  /** Optional concurrency permit acquirer returning an idempotent release callback. */
  acquireCallPermit?: (toolName: string) => () => void;
  requestSignal?: (requestId: string | number) => AbortSignal | undefined;
  /** Fired when an in-flight MCP request is cancelled via `notifications/cancelled`. */
  onRequestCancelled?: (requestId: string | number) => void;
  includeInstructions?: boolean;
  maxToolInputElements?: number;
  maxToolInputDepth?: number;
  /** Advertise tools/listChanged capability and forward catalog updates (default true; set false for stateless HTTP). */
  listChanged?: boolean;
  /** Whether the caller has owner-level privileges (e.g. live quota refresh). Defaults to true. */
  isOwner?: boolean;
  /** Stable principal scope propagated to toolkit.callTool for cursor and cache isolation. */
  principalScope?: string;
  /** Canonical digest of caller policy propagated to toolkit.callTool for cross-request cursor checks. */
  policyDigest?: string;
  /** Optional stable cache key for `allowTool` policies so instruction synthesis is cached per policy. */
  policyCacheKey?: string;
  /** Optional lifecycle hooks for tracking in-flight MCP tool calls (e.g. stdio/HTTP draining & metrics). */
  onCallStart?: () => void;
  onCallEnd?: () => void;
  onCallFinish?: (info: { toolName: string; durationMs: number; isError: boolean }) => void;
}

function instructionCacheKey(activeProfile: ToolkitProfile, options: CreateProtocolServerOptions): string {
  if (!options.allowTool) return `profile:${activeProfile}`;
  if (options.policyCacheKey) return `profile:${activeProfile}:policy:${options.policyCacheKey}`;
  let fnId = allowToolIds.get(options.allowTool);
  if (fnId === undefined) {
    fnId = nextAllowToolId++;
    allowToolIds.set(options.allowTool, fnId);
  }
  return `profile:${activeProfile}:fn:${fnId}`;
}

/**
 * Derive concise server instructions from the tools this client can actually invoke,
 * so restricted HTTP tokens (guest/friend) and minimal configs never receive hints
 * pointing at unavailable providers.
 */
function buildInstructions(visible: Tool[], accessible: Tool[]): string {
  const visibleNames = new Set(visible.map((tool) => tool.name));
  const accessibleNames = new Set(accessible.map((tool) => tool.name));
  const parts: string[] = [];

  const unified: string[] = [];
  if (visibleNames.has("search_auto")) unified.push("search_auto (web)");
  if (visibleNames.has("search_images")) unified.push("search_images (images)");
  if (visibleNames.has("fetch_auto")) unified.push("fetch_auto (1-5 known URLs)");
  if (unified.length) {
    const joined = unified.length === 1
      ? unified[0]
      : `${unified.slice(0, -1).join(", ")}, and ${unified[unified.length - 1]}`;
    parts.push(`Search with ${joined} first; they pick a provider and report the route used.`);
  }

  if (visibleNames.has("search_auto")) {
    parts.push("Pass crossCheck=true on search_auto to corroborate results across two distinct indexes when accuracy matters.");
  }
  if (visibleNames.has("fetch_auto")) {
    parts.push('On long pages in fetch_auto, start with view="outline" or narrow via section/find, and paginate with cursor.');
  }

  const hasProviderTools = visible.some((tool) => !MANAGEMENT_TOOL_NAMES.has(tool.name))
    || visibleNames.has(GATEWAY_CALL_TOOL.name);
  if (hasProviderTools && unified.length) {
    parts.push(
      visibleNames.has(GATEWAY_CALL_TOOL.name)
        ? "Reach for a provider tool (directly or via provider_tools + provider_call) only when its specific capability is needed."
        : "Reach for a provider tool directly only when its specific capability is needed.",
    );
  }

  const specialistTips: string[] = [];
  if (accessibleNames.has("brave_llm_context")) specialistTips.push("Brave LLM Context gives token-bounded multi-source grounding");
  if (accessibleNames.has("you_search")) specialistTips.push("You.com gives Web+News with highlights");
  if (accessibleNames.has("parallel_search")) specialistTips.push("Parallel suits semantic objectives");
  if (specialistTips.length) parts.push(`${specialistTips.join(", ")}.`);

  const manualTips: string[] = [];
  if (accessibleNames.has("doubao_search")) manualTips.push("Doubao is manual-only");
  if (Array.from(accessibleNames).some((name) => name.startsWith("grok_"))) {
    manualTips.push("Grok (X/Web synthesis) is manual-only by default");
  }
  if (manualTips.length) parts.push(`${manualTips.join(", and ")}.`);

  if (visibleNames.has(PROBE_TOOL.name)) {
    parts.push("Rotation probes consume quota.");
  }

  if (accessible.some((tool) => tool.annotations?.readOnlyHint !== true)) {
    parts.push("Tools that create, update, delete, start jobs, or submit feedback need explicit user intent; respect annotations and approval prompts.");
  }

  return parts.join(" ") || "Use the exposed Search Toolkit tools according to their input schemas and annotations.";
}

/**
 * Clients such as Claude Code hand the model structuredContent instead of
 * content when both are present. None of these tools declares an
 * outputSchema, and the readable text lives in content, so structuredContent
 * stays inside the process (CLI --json, routing) and never crosses MCP.
 * Upstream `_meta` keys outside `searchToolkit` are also stripped at the boundary.
 */
function forModel(output: unknown, isOwner: boolean): unknown {
  if (!output || typeof output !== "object") return output;
  const record = output as Record<string, unknown>;
  const { structuredContent: _internal, _meta, ...visible } = record;
  if (_meta && typeof _meta === "object" && "searchToolkit" in _meta) {
    const { searchToolkit } = _meta;
    if (!isOwner && searchToolkit && typeof searchToolkit === "object") {
      const { usage: _private, ...shared } = searchToolkit as Record<string, unknown>;
      return { ...visible, _meta: { searchToolkit: shared } };
    }
    return { ...visible, _meta: { searchToolkit } };
  }
  return visible;
}

export function createProtocolServer(toolkit: SearchToolkit, options: CreateProtocolServerOptions = {}): Server {
  const activeProfile = options.profile ?? toolkit.profile;
  const listChanged = options.listChanged !== false;
  const listVisibleTools = () => toolkit.listTools(activeProfile).filter((tool) => options.allowTool?.(tool) ?? true);
  let instructions: string | undefined;
  if (options.includeInstructions !== false) {
    const cacheKey = instructionCacheKey(activeProfile, options);
    const profiles = instructionCache.get(toolkit);
    const cached = profiles?.get(cacheKey);
    if (cached?.generation === toolkit.toolsGeneration) {
      instructions = cached.text;
    } else {
      const visible = listVisibleTools();
      const accessible = visible.some((tool) => tool.name === GATEWAY_CALL_TOOL.name)
        ? toolkit.listTools("full").filter((tool) => options.allowTool?.(tool) ?? true)
        : visible;
      instructions = buildInstructions(visible, accessible);
      const nextMap = profiles ?? new Map<string, { generation: number; text: string }>();
      if (!nextMap.has(cacheKey) && nextMap.size >= MAX_CACHED_INSTRUCTIONS_PER_TOOLKIT) {
        const oldestKey = nextMap.keys().next().value;
        if (oldestKey !== undefined) nextMap.delete(oldestKey);
      }
      nextMap.set(cacheKey, { generation: toolkit.toolsGeneration, text: instructions });
      instructionCache.set(toolkit, nextMap);
    }
  }

  const server = new Server(
    { name: "search-toolkit", version: PACKAGE_VERSION },
    { capabilities: { tools: { listChanged } }, ...(instructions !== undefined ? { instructions } : {}) },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listVisibleTools() }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const startedAt = Date.now();
    let isError = false;
    let releasePermit: (() => void) | undefined;
    let activeSignal: AbortSignal | undefined;
    let onExtraAbort: (() => void) | undefined;
    options.onCallStart?.();
    if (options.onRequestCancelled && extra?.signal) {
      const requestId = extra.requestId;
      onExtraAbort = () => {
        if (requestId !== undefined) options.onRequestCancelled?.(requestId);
      };
      if (extra.signal.aborted) onExtraAbort();
      else extra.signal.addEventListener("abort", onExtraAbort, { once: true });
    }
    try {
      const name = request.params.name;
      const tool = toolkit.getTool(name, activeProfile);
      const known = tool || toolkit.pendingProviderForTool(name, activeProfile);
      if (!known || (options.allowTool && !options.allowTool(tool ?? { name, inputSchema: { type: "object" } }))) {
        if (options.allowTool) throw new Error("Tool is not available for this token");
        if (activeProfile === "full") {
          throw new Error(
            `Unknown tool "${request.params.name}". Check tools/list or call search_pool_status(verbose=true) to see available tools.`,
          );
        }
        throw new Error(
          `Tool "${request.params.name}" is not exposed in profile "${activeProfile}"; use provider_tools and provider_call to inspect and invoke provider tools.`,
        );
      }
      const arguments_ = request.params.arguments ?? {};
      if (options.maxToolInputElements !== undefined || options.maxToolInputDepth !== undefined) {
        enforceInputElementLimit(
          arguments_,
          options.maxToolInputElements ?? Number.POSITIVE_INFINITY,
          options.maxToolInputDepth ?? DEFAULT_MAX_INPUT_DEPTH,
        );
      }
      options.beforeCall?.(name, arguments_);
      releasePermit = options.acquireCallPermit?.(name);
      const requestSignal = options.requestSignal?.(extra.requestId);
      activeSignal = requestSignal && extra?.signal ? AbortSignal.any([requestSignal, extra.signal]) : requestSignal ?? extra?.signal;
      const result = forModel(
        await toolkit.callTool(name, arguments_, {
          profile: activeProfile,
          ...(options.routingPreset ? { routingPreset: options.routingPreset } : {}),
          ...(options.allowTool ? { allowTool: options.allowTool } : {}),
          ...(options.isOwner !== undefined ? { isOwner: options.isOwner } : {}),
          ...(options.principalScope ? { principalScope: options.principalScope } : {}),
          ...(options.policyDigest ? { policyDigest: options.policyDigest } : {}),
          ...(activeSignal ? { signal: activeSignal } : {}),
          ...(options.assertEffectiveArguments ? { assertEffectiveArguments: options.assertEffectiveArguments } : {}),
        }),
        options.isOwner === true,
      );
      isError = Boolean(result && typeof result === "object" && (result as { isError?: unknown }).isError === true);
      return result as never;
    } catch (error) {
      isError = true;
      const cleanText = redactSnippet(error instanceof Error ? error.message : String(error), 1_000);
      const actionable = toActionableError(error, cleanText, {
        toolName: request.params.name,
        ...(activeSignal ? { signal: activeSignal } : {}),
      });
      return {
        content: [{ type: "text", text: formatActionableError(actionable) }],
        isError: true,
        _meta: { searchToolkit: { error: actionable } },
      };
    } finally {
      if (onExtraAbort && extra?.signal) {
        extra.signal.removeEventListener("abort", onExtraAbort);
      }
      releasePermit?.();
      options.onCallFinish?.({ toolName: request.params.name, durationMs: Date.now() - startedAt, isError });
      options.onCallEnd?.();
    }
  });

  if (listChanged) {
    // An upstream catalog refreshed in the background changes the tool list mid-session.
    let unsubscribed = false;
    const unsubscribe = toolkit.onToolsChanged(() => {
      void server.sendToolListChanged().catch(() => undefined);
    });
    const prevOnClose = server.onclose;
    server.onclose = () => {
      if (!unsubscribed) {
        unsubscribed = true;
        unsubscribe();
      }
      prevOnClose?.();
    };
  }
  return server;
}

// The low-level Server has no McpServer maxToolInputElements option.
// Count JSON members and enforce maximum nesting depth before invoking AJV.
function enforceInputElementLimit(value: unknown, maximum: number, maxDepth: number): void {
  let count = 0;
  const pending: Array<{ node: unknown; depth: number }> = [{ node: value, depth: 0 }];
  while (pending.length) {
    const entry = pending.pop()!;
    const { node, depth } = entry;
    if (node === null || typeof node !== "object") continue;
    if (depth > maxDepth) {
      throw new Error(`Tool input exceeds maximum nesting depth of ${maxDepth}`);
    }
    for (const key in node) {
      if (!Object.hasOwn(node, key)) continue;
      if (++count > maximum) throw new Error(`Tool input exceeds ${maximum} array elements and object keys`);
      const child = (node as Record<string, unknown>)[key];
      if (child !== null && typeof child === "object") {
        pending.push({ node: child, depth: depth + 1 });
      }
    }
  }
}
