import { dirname, join } from "node:path";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { cacheKey, ResultCache } from "./cache.js";
import { integrationFingerprint, ToolCatalogCache, toolsFingerprint } from "./catalog.js";
import { loadConfigWithNotes, parseRoutingPreset, resolveRoutingPolicy, type ResolvedRoutingPolicy } from "./config.js";
import { abortError, InvalidRequestError, isAbortError, isPageFailure, SecretUnavailableError } from "./errors.js";
import { FetchCoordinator, markCached } from "./fetch-cache.js";
import { eligibleSlots } from "./keys.js";
import {
  bodyText, combineBatchFetch, isUsableFetchResult, parseFetchUrls, readableFetchOutput, type TruncateOptions,
} from "./fetching.js";
import { runProbe } from "./probe.js";
import { cleanError, registerKnownSecrets, result, updateAutoMetadata } from "./provenance.js";
import {
  DERIVED_CACHED_DIRECT_PROVIDERS, isEnvelopeFetchReader, providerDefinitionFor,
} from "./providers/definitions.js";
import { quotaEndpointFor, readAllQuotas, readQuota, type QuotaRow } from "./quota.js";
import {
  assessSearchScope, capSearchOutput, filterOutputByDomains, hasContextContent, hasCitableSearchItems, hasCitableImageItems, succeeded,
} from "./result-postprocess.js";
import { loadAdapter } from "./rest/adapter-loader.js";
import { RestProvider } from "./rest/base.js";
import { keyFingerprint, RotationStore } from "./rotation.js";
import {
  autoCandidates, autoMode, cleanDomains, fetchCandidates, imageCandidates, inferMode, quotedPhrases, WINDOW_SECONDS,
  type AutoCandidate, type AutoFreshness, type AutoQuality,
} from "./routes.js";
import {
  adaptCandidateArguments, configuredRoutes, crossCheck, keylessRoutes, routeCallOptions, runBatchFetchChain, runChain,
  searchIndex, type ChainHistory, type ChainSpec, type RoutingContext,
} from "./routing-runner.js";
import {
  hasUnresolvedHushkeyRef, isUnresolvedSecretRef, resolveConfigHushkeySecrets, resolveHushkeyCli,
} from "./secrets.js";
import { shapeTool } from "./shape.js";
import { Singleflight } from "./singleflight.js";
import { buildToolkitStatus, poolStatus } from "./status.js";
import {
  AUTO_TOOL, CURATED_SPECIALIST_TOOLS, FETCH_TOOL, GATEWAY_CALL_TOOL, GATEWAY_LIST_TOOL, GATEWAY_TOOL_NAMES,
  IMAGES_TOOL, MANAGEMENT_TOOL_NAMES, PROBE_TOOL, STATUS_TOOL,
} from "./tools.js";
import type {
  AutoCapability, CallToolOptions, ProviderConfig, RoutingPreset, ToolBinding, ToolkitConfig, ToolkitProfile,
} from "./types.js";
import type { UpstreamMcpProvider } from "./upstream.js";

export { isUsableFetchText, truncateBody, type TruncateOptions } from "./fetching.js";
export { attachRouteMetadata } from "./provenance.js";
export { autoCandidates, fetchCandidates, imageCandidates } from "./routes.js";
export type { AutoCandidate, AutoFreshness, AutoMode, AutoQuality } from "./routes.js";

export interface ToolkitOptions {
  profile?: ToolkitProfile;
  routingPreset?: RoutingPreset;
  /** false turns the result cache off for this process, whatever the config says. */
  cache?: boolean;
}

type Validator = ReturnType<AjvJsonSchemaValidator["getValidator"]>;

const DEFAULT_BALANCED_EXCERPT_CHARS = 700;
const DEFAULT_MAX_EXCERPT_CHARS = 1_800;
export const SECRET_RESOLUTION_COOLDOWN_MS = 45_000;
const LEAN_TOOL_NAMES = new Set(MANAGEMENT_TOOL_NAMES);
const CURATED_TOOL_NAMES = new Set([...MANAGEMENT_TOOL_NAMES, ...CURATED_SPECIALIST_TOOLS]);
/** Direct provider tools whose answers are cached like search_auto results (multi-agent Grok calls are expensive). */
const CACHED_DIRECT_PROVIDERS = DERIVED_CACHED_DIRECT_PROVIDERS;

export class SearchToolkit {
  readonly config: ToolkitConfig;
  readonly rotation: RotationStore;
  readonly warnings: string[] = [];
  readonly profile: ToolkitProfile;
  readonly routingPolicy: ResolvedRoutingPolicy;
  readonly cache: ResultCache | undefined;
  private readonly cacheTtl: { search: number; news: number; fetch: number };
  private readonly bindings = new Map<string, ToolBinding>();
  private readonly resultSources = new Map<string, string>();
  private readonly fullTools = new Map<string, Tool>();
  private readonly owned = new Map<string, string[]>();
  private readonly upstreams = new Map<string, UpstreamMcpProvider>();
  private readonly listeners = new Set<() => void>();
  private readonly validators = new Map<string, Validator | null>();
  private validatorFactory: Promise<AjvJsonSchemaValidator> | undefined;
  private readonly catalog: ToolCatalogCache;
  private readonly inflight = new Map<string, Singleflight<unknown>>();
  private readonly fetchCoordinator: FetchCoordinator;
  private readonly allowanceReadAt = new Map<string, number>();
  private readonly allowanceAbort = new AbortController();
  private readonly secretCooldowns = new Map<string, { until: number; reason: string }>();
  private catalogGeneration = 0;
  private closed = false;
  private closePromise: Promise<void> | undefined;

  constructor(configPath?: string, options: ToolkitOptions = {}) {
    const loaded = loadConfigWithNotes(configPath);
    this.config = loaded.config;
    this.warnings.push(...loaded.notes);
    for (const provider of Object.values(this.config.providers)) {
      if (provider.enabled) registerKnownSecrets(provider.keys);
    }
    this.rotation = new RotationStore(this.config.statePath);
    this.profile = options.profile ?? profileFromEnv() ?? this.config.profile ?? "full";
    const envPreset = options.routingPreset ?? parseRoutingPreset(process.env.SEARCH_TOOLKIT_ROUTING_PRESET);
    this.routingPolicy = resolveRoutingPolicy(this.config.routing, envPreset ? { envPreset } : {});
    this.catalog = new ToolCatalogCache(
      this.rotation.database(),
      join(dirname(this.config.statePath), "tool-catalog.json"),
    );
    const cache = this.config.cache ?? {};
    const cacheOn = options.cache ?? (process.env.SEARCH_TOOLKIT_CACHE !== "off" && cache.enabled !== false);
    this.cache = cacheOn
      ? new ResultCache(this.rotation.database(), {
          ...(cache.maxEntries !== undefined ? { maxEntries: cache.maxEntries } : {}),
          ...(cache.maxTotalBytes !== undefined ? { maxTotalBytes: cache.maxTotalBytes } : {}),
        })
      : undefined;
    this.cacheTtl = {
      search: (cache.searchTtlSeconds ?? 900) * 1000,
      news: (cache.newsTtlSeconds ?? 300) * 1000,
      fetch: (cache.fetchTtlSeconds ?? 1800) * 1000,
    };
    this.fetchCoordinator = new FetchCoordinator(
      this.cache,
      this.cacheTtl.fetch,
      (provider) => providerDefinitionFor(provider, this.config.providers[provider])?.routing?.cappedFetch === true,
    );
  }

  async initialize(): Promise<void> {
    const entries = Object.entries(this.config.providers);
    for (const [, provider] of entries) {
      if (provider.enabled) registerKnownSecrets(provider.keys);
    }
    this.rotation.adoptLegacyState(Object.fromEntries(
      entries
        .filter(([, provider]) => provider.keys.every((key) => !isUnresolvedSecretRef(key)))
        .map(([name, provider]) => [name, provider.keys]),
    ));
    const providers = entries.filter(([, config]) => config.enabled);
    const pendingRefreshes: Array<() => void> = [];
    // Providers are independent, so connect and discover them concurrently.
    const settled = await Promise.all(providers.map(async ([name, config]) => {
      try {
        return { name, bindings: await this.providerBindings(name, config, pendingRefreshes) };
      } catch (error) {
        this.warnings.push(`${name}: ${cleanError(error)}`);
        return { name, bindings: { shaped: [] as ToolBinding[], full: [] as Tool[] } };
      }
    }));
    for (const { name, bindings } of settled) {
      try {
        this.registerProvider(name, bindings);
      } catch (error) {
        this.warnings.push(`${name}: ${cleanError(error)}`);
      }
    }
    for (const managed of this.managementBindings()) this.bindings.set(managed.exposed.name, managed);
    this.catalogGeneration += 1;
    // Start stale background catalog refreshes only after initial registrations finish so fast refreshes cannot be overwritten.
    for (const startRefresh of pendingRefreshes) startRefresh();
  }

  /**
   * Lazily resolve pending `hushkey:` refs for one provider, deduplicated via Singleflight.
   * On failure (e.g. cancelled or timed-out Windows Hello), enters a short negative cooldown
   * instead of permanently killing the provider, and throws SecretUnavailableError so routing
   * fails over cleanly to healthy peers and retries automatically once cooldown expires.
   */
  async ensureProviderSecrets(name: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw abortError(signal.reason);
    const provider = this.config.providers[name];
    if (!provider || !provider.enabled || !hasUnresolvedHushkeyRef(provider)) return;

    const cooling = this.secretCooldowns.get(name);
    if (cooling) {
      const remainingMs = cooling.until - Date.now();
      if (remainingMs > 0) {
        throw new SecretUnavailableError(
          `${name}: Hushkey secrets cooling down (${cooling.reason}; retry in ${Math.ceil(remainingMs / 1_000)}s)`,
          remainingMs,
        );
      }
      this.secretCooldowns.delete(name);
    }

    await this.withSingleflight(`secrets:${name}`, async (sharedSignal) => {
      if (!hasUnresolvedHushkeyRef(provider)) return;
      const recheck = this.secretCooldowns.get(name);
      if (recheck) {
        const remainingMs = recheck.until - Date.now();
        if (remainingMs > 0) {
          throw new SecretUnavailableError(
            `${name}: Hushkey secrets cooling down (${recheck.reason}; retry in ${Math.ceil(remainingMs / 1_000)}s)`,
            remainingMs,
          );
        }
        this.secretCooldowns.delete(name);
      }
      try {
        await resolveConfigHushkeySecrets(this.config, { providers: [name] }, sharedSignal);
        registerKnownSecrets(provider.keys);
        this.updateResultSource(name, provider);
        this.secretCooldowns.delete(name);
      } catch (error) {
        if (isAbortError(error, sharedSignal)) throw error;
        const reason = cleanError(error);
        this.secretCooldowns.set(name, {
          until: Date.now() + SECRET_RESOLUTION_COOLDOWN_MS,
          reason,
        });
        console.error(
          `Search Toolkit warning: ${name} Hushkey resolution failed (${reason}); cooling down for ${Math.round(SECRET_RESOLUTION_COOLDOWN_MS / 1_000)}s`,
        );
        throw new SecretUnavailableError(
          `${name}: Hushkey secrets temporarily unavailable (${reason})`,
          SECRET_RESOLUTION_COOLDOWN_MS,
        );
      }
    }, signal);
  }

  private secretCooldownUntil(provider: string): number | undefined {
    const entry = this.secretCooldowns.get(provider);
    if (!entry) return undefined;
    if (entry.until <= Date.now()) {
      this.secretCooldowns.delete(provider);
      return undefined;
    }
    return entry.until;
  }

  private updateResultSource(name: string, config: ProviderConfig): void {
    const fingerprint = integrationFingerprint(config.integration);
    this.resultSources.set(name, cacheKey(name, {
      fingerprint,
      options: config.options,
      credentials: config.keys.map((key) => (isUnresolvedSecretRef(key) ? key.trim() : keyFingerprint(key))),
      scopes: config.keyMeta,
      policy: config.toolPolicy,
      paidTools: config.paidTools,
      tier: config.defaultTier,
    }));
  }

  /** Tools visible to MCP clients under the active profile (or a per-token HTTP profile override). */
  listTools(profileOverride?: ToolkitProfile): Tool[] {
    const active = profileOverride ?? this.profile;
    const exposed = Array.from(this.bindings.values(), (binding) => binding.exposed);
    if (active === "lean") return exposed.filter((tool) => LEAN_TOOL_NAMES.has(tool.name));
    if (active === "curated") return exposed.filter((tool) => CURATED_TOOL_NAMES.has(tool.name));
    return exposed.filter((tool) => !GATEWAY_TOOL_NAMES.has(tool.name));
  }

  /** Look up a single exposed tool without rebuilding the profile's tool list. */
  getTool(name: string, profile = this.profile): Tool | undefined {
    if (profile === "lean" && !LEAN_TOOL_NAMES.has(name)) return undefined;
    if (profile === "curated" && !CURATED_TOOL_NAMES.has(name)) return undefined;
    if (profile === "full" && GATEWAY_TOOL_NAMES.has(name)) return undefined;
    return this.bindings.get(name)?.exposed;
  }

  get toolsGeneration(): number {
    return this.catalogGeneration;
  }

  /** Subscribe to tool-catalog changes (an upstream's tools changed after a background refresh). */
  onToolsChanged(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Refresh live balance/quota readings from enabled providers' billing APIs. */
  async refreshQuotas(options?: { providers?: string[]; force?: boolean; signal?: AbortSignal }): Promise<QuotaRow[]> {
    const signal = options?.signal;
    if (signal?.aborted) throw abortError(signal.reason);
    const targets = options?.providers !== undefined
      ? Array.from(new Set(options.providers))
      : Object.entries(this.config.providers)
          .filter(([provider, config]) => config.enabled && Boolean(quotaEndpointFor(provider, config)))
          .map(([provider]) => provider);
    // Hydrate any pending Hushkey-backed quota providers sequentially so concurrent quota fetches never pop overlapping dialogs.
    for (const name of targets) {
      if (signal?.aborted) throw abortError(signal.reason);
      const provider = this.config.providers[name];
      if (!provider?.enabled || !quotaEndpointFor(name, provider) || !hasUnresolvedHushkeyRef(provider)) continue;
      try {
        await this.ensureProviderSecrets(name, signal);
      } catch (error) {
        if (isAbortError(error, signal)) throw error;
        // Cooldown is now active; readQuota will emit a clean failed row without re-triggering Hushkey.
      }
    }
    const legacyMonidCli = resolveHushkeyCli(this.config);
    return readAllQuotas(this.config.providers, this.rotation, {
      ...options,
      ...(this.config.secrets ? { secrets: this.config.secrets } : {}),
      ...(legacyMonidCli ? { legacyMonidCli } : {}),
      ensureProviderSecrets: (provider, sig) => this.ensureProviderSecrets(provider, sig),
    });
  }

  async callTool(
    name: string,
    arguments_: Record<string, unknown>,
    callOptions?: CallToolOptions,
  ): Promise<unknown> {
    if (callOptions?.signal?.aborted) throw abortError(callOptions.signal.reason);
    const binding = this.bindings.get(name);
    if (!binding) throw new Error(`Unknown Search Toolkit tool: ${name}`);
    const input = (name === AUTO_TOOL.name || name === IMAGES_TOOL.name) && typeof arguments_?.query === "string"
      ? { ...arguments_, query: arguments_.query.trim() }
      : arguments_;
    const args = await this.validateArguments(binding.exposed, input);
    if (name === AUTO_TOOL.name) return this.callAuto(args, callOptions);
    if (name === FETCH_TOOL.name) return this.callFetch(args, callOptions);
    this.assertEffectiveArguments(binding.exposed, args, callOptions);
    if (name === IMAGES_TOOL.name) return this.callImageSearch(args, callOptions);
    if (name === GATEWAY_LIST_TOOL.name) return this.gatewayList(args, callOptions?.allowTool);
    if (name === GATEWAY_CALL_TOOL.name) return this.gatewayCall(args, callOptions);
    if (name === PROBE_TOOL.name) return this.probe(args, callOptions);
    if (name === STATUS_TOOL.name) {
      if (args.refreshQuota === true) {
        if (callOptions?.isOwner === false) {
          throw new Error("refreshQuota requires owner access");
        }
        const quotaRows = await this.refreshQuotas(callOptions?.signal ? { signal: callOptions.signal } : undefined);
        const snapshot = this.status(args.verbose === true, callOptions) as Record<string, unknown>;
        return result({ ...snapshot, quotaRefresh: quotaRows });
      }
      return result(this.status(args.verbose === true, callOptions));
    }
    return this.invokeBinding(binding, args, callOptions?.signal);
  }

  private async invokeBinding(binding: ToolBinding, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) throw abortError(signal.reason);
    const config = this.config.providers[binding.provider];
    const def = providerDefinitionFor(binding.provider, config);
    if (!def?.routing?.cacheDirectCalls || !CACHED_DIRECT_PROVIDERS.has(def.id) || !config
      || eligibleSlots(config, [binding.upstreamName, binding.exposed.name])?.length === 0) {
      return binding.call(args, routeCallOptions(this.config, binding, signal));
    }
    // A Grok multi-agent answer costs dollars; asking the same question again within minutes reuses it.
    if (hasUnresolvedHushkeyRef(config)) {
      await this.ensureProviderSecrets(binding.provider, signal);
    }
    const key = cacheKey(binding.exposed.name, {
      source: this.resultSources.get(binding.provider),
      args: { ...args, query: typeof args.query === "string" ? args.query.trim() : args.query },
    });
    const hit = this.fromCache(key);
    if (hit) return hit;
    return this.withSingleflight(key, async (sharedSignal) => {
      const recheck = this.fromCache(key);
      if (recheck) return recheck;
      const output = await binding.call(args, routeCallOptions(this.config, binding, sharedSignal));
      if (def.routing?.shouldCacheDirectResult && !def.routing.shouldCacheDirectResult(bodyText(output))) {
        return output;
      }
      return this.remember(key, output, this.cacheTtl.search);
    }, signal);
  }

  private getValidatorFactory(): Promise<AjvJsonSchemaValidator> {
    if (!this.validatorFactory) {
      const pending = import("@modelcontextprotocol/sdk/validation/ajv").then(
        ({ AjvJsonSchemaValidator }) => new AjvJsonSchemaValidator(),
      );
      pending.catch(() => {
        if (this.validatorFactory === pending) this.validatorFactory = undefined;
      });
      this.validatorFactory = pending;
    }
    return this.validatorFactory;
  }

  /** Validate arguments against the exposed schema. A schema the validator cannot compile is left to the upstream. */
  async validateArguments(tool: Tool, arguments_: Record<string, unknown>): Promise<Record<string, unknown>> {
    let validator = this.validators.get(tool.name);
    if (validator === undefined) {
      try {
        const factory = await this.getValidatorFactory();
        validator = factory.getValidator(tool.inputSchema as Parameters<AjvJsonSchemaValidator["getValidator"]>[0]);
      } catch {
        validator = null;
      }
      this.validators.set(tool.name, validator);
    }
    if (!validator) return arguments_;
    const validation = validator(arguments_ ?? {});
    if (!validation.valid) throw new InvalidRequestError(`Invalid arguments for ${tool.name}: ${validation.errorMessage}`);
    return validation.data as Record<string, unknown>;
  }

  private assertEffectiveArguments(tool: Tool, args: Record<string, unknown>, options?: CallToolOptions): void {
    if (!options?.assertEffectiveArguments) return;
    const effective = { ...args };
    // Use schema defaults for policy without injecting extra fields into upstream calls.
    for (const [name, schema] of Object.entries(tool.inputSchema.properties ?? {})) {
      if (effective[name] === undefined && schema && typeof schema === "object" && Object.hasOwn(schema, "default")) {
        effective[name] = (schema as { default: unknown }).default;
      }
    }
    options.assertEffectiveArguments(tool.name, effective);
  }

  close(): Promise<void> {
    this.closed = true;
    this.closePromise ??= (async () => {
      this.listeners.clear();
      this.allowanceAbort.abort();
      await Promise.allSettled(Array.from(this.upstreams.values(), (provider) => provider.close()));
      this.catalog.close();
      this.rotation.close();
      this.cache?.close();
    })();
    return this.closePromise;
  }

  effectiveRoutingPolicy(scope?: CallToolOptions): ResolvedRoutingPolicy {
    if (scope?.routingPreset) {
      return resolveRoutingPolicy(this.config.routing, { tokenPreset: scope.routingPreset });
    }
    return this.routingPolicy;
  }

  status(verbose = false, scope?: CallToolOptions): unknown {
    return buildToolkitStatus({
      config: this.config,
      profile: this.profile,
      routingPolicy: this.effectiveRoutingPolicy(scope),
      rotation: this.rotation,
      cache: this.cache,
      warnings: this.warnings,
      listTools: (profile) => this.listTools(profile),
    }, verbose, scope);
  }

  private routingContext(): RoutingContext {
    return {
      config: this.config,
      rotation: this.rotation,
      bindings: this.bindings,
      noteOutcome: (provider, failed, capability, cooldownMs, latencyMs) =>
        this.noteOutcome(provider, failed, capability, cooldownMs, latencyMs),
      noteLatency: (provider, elapsedMs, capability) => {
        try {
          this.rotation.recordProviderLatency(provider, elapsedMs, capability, { floorExisting: true });
        } catch {
          // Provider health is advisory.
        }
      },
      secretCooldownUntil: (provider) => this.secretCooldownUntil(provider),
    };
  }

  private async providerBindings(
    name: string,
    config: ProviderConfig,
    pendingRefreshes: Array<() => void>,
  ): Promise<{ shaped: ToolBinding[]; full: Tool[] }> {
    let bindings: ToolBinding[];
    const fingerprint = integrationFingerprint(config.integration);
    this.updateResultSource(name, config);
    const ensureSecrets = (signal?: AbortSignal) => this.ensureProviderSecrets(name, signal);
    if (config.integration.kind === "rest") {
      const adapter = await loadAdapter(config.integration.adapter);
      bindings = new RestProvider(name, config, this.rotation, adapter, ensureSecrets).bindings();
    } else {
      const { UpstreamMcpProvider } = await import("./upstream.js");
      const provider = new UpstreamMcpProvider(name, config, this.rotation, ensureSecrets);
      this.upstreams.set(name, provider);
      const cached = this.catalog.get(name, fingerprint);
      let tools: Tool[];
      if (cached) {
        // Ready immediately from the snapshot; the upstream is contacted on first use.
        tools = cached.tools;
        if (cached.stale && !hasUnresolvedHushkeyRef(config)) {
          const known = toolsFingerprint(tools);
          pendingRefreshes.push(() => this.refreshCatalog(name, config, provider, fingerprint, known));
        }
      } else {
        tools = await provider.discover();
        this.catalog.set(name, fingerprint, tools);
      }
      bindings = provider.bindingsFor(tools);
    }
    return this.shapeBindings(config, filterBindings(config, bindings));
  }

  private shapeBindings(config: ProviderConfig, bindings: ToolBinding[]): { shaped: ToolBinding[]; full: Tool[] } {
    const full: Tool[] = [];
    const shaped = bindings.map((binding) => {
      const override = config.toolPolicy?.descriptions?.[binding.upstreamName];
      // Preserve operator description overrides in provider_tools(name) while keeping full parameter schemas.
      full.push(override !== undefined ? { ...binding.exposed, description: override } : binding.exposed);
      return { ...binding, exposed: shapeTool(binding.exposed, this.config.shaping, override) };
    });
    return { shaped, full };
  }

  private registerProvider(name: string, pack: { shaped: ToolBinding[]; full: Tool[] }): void {
    const previousOwned = new Set(this.owned.get(name) ?? []);
    // Validate for cross-provider name collisions before mutating existing maps.
    for (const binding of pack.shaped) {
      if (this.bindings.has(binding.exposed.name) && !previousOwned.has(binding.exposed.name)) {
        throw new Error(`Duplicate tool name: ${binding.exposed.name}`);
      }
    }
    for (const previous of previousOwned) {
      this.bindings.delete(previous);
      this.fullTools.delete(previous);
      this.validators.delete(previous);
    }
    const names: string[] = [];
    pack.shaped.forEach((binding, index) => {
      this.bindings.set(binding.exposed.name, binding);
      const fullTool = pack.full[index];
      if (fullTool) this.fullTools.set(binding.exposed.name, fullTool);
      names.push(binding.exposed.name);
    });
    this.owned.set(name, names);
  }

  private refreshCatalog(name: string, config: ProviderConfig, provider: UpstreamMcpProvider, fingerprint: string, known: string): void {
    void provider.discover().then((tools) => {
      if (this.closed) return;
      this.catalog.set(name, fingerprint, tools);
      if (toolsFingerprint(tools) === known) return;
      try {
        this.registerProvider(name, this.shapeBindings(config, filterBindings(config, provider.bindingsFor(tools))));
        this.catalogGeneration += 1;
        for (const listener of this.listeners) listener();
      } catch (error) {
        this.warnings.push(`${name} catalog refresh: ${cleanError(error)}`);
      }
    }).catch((error) => {
      if (!this.closed) this.warnings.push(`${name} catalog refresh: ${cleanError(error)}`);
    });
  }

  private managementBindings(): ToolBinding[] {
    return [
      binding(STATUS_TOOL, async (args) => result(this.status(args.verbose === true))),
      binding(AUTO_TOOL, async (args, opts) => this.callAuto(args, opts?.signal ? { signal: opts.signal } : undefined)),
      binding(IMAGES_TOOL, async (args, opts) => this.callImageSearch(args, opts)),
      binding(FETCH_TOOL, async (args, opts) => this.callFetch(args, opts?.signal ? { signal: opts.signal } : undefined)),
      binding(PROBE_TOOL, async (args, opts) => this.probe(args, opts?.signal ? { signal: opts.signal } : undefined)),
      binding(GATEWAY_LIST_TOOL, async (args) => this.gatewayList(args)),
      binding(GATEWAY_CALL_TOOL, async (args, opts) => this.gatewayCall(args, opts?.signal ? { signal: opts.signal } : undefined)),
    ];
  }

  private async withSingleflight<T>(
    key: string,
    work: (signal: AbortSignal) => Promise<T>,
    callerSignal?: AbortSignal,
  ): Promise<T> {
    if (callerSignal?.aborted) throw abortError(callerSignal.reason);
    let entry = this.inflight.get(key) as Singleflight<T> | undefined;
    if (!entry) {
      const created = new Singleflight(work, () => {
        if (this.inflight.get(key) === created) this.inflight.delete(key);
      });
      this.inflight.set(key, created);
      entry = created;
    }
    return entry.join(callerSignal);
  }

  private scopedCandidates(candidates: AutoCandidate[], options?: CallToolOptions): AutoCandidate[] {
    if (!options?.assertEffectiveArguments && !options?.allowTool) return candidates;
    return candidates.filter((candidate) => {
      const binding = this.bindings.get(candidate.name);
      if (!binding) return false;
      // The HTTP allowlist grants unified retrieval independently of direct provider
      // tools. Gateways requiring explicit auto entitlement still require allowTool().
      const providerCfg = this.config.providers[binding.provider];
      if (providerDefinitionFor(binding.provider, providerCfg)?.security?.requireExplicitAutoEntitlement
        && options.allowTool && !options.allowTool(binding.exposed)) {
        return false;
      }
      if (options.assertEffectiveArguments) {
        const args = adaptCandidateArguments(binding.exposed, candidate.nativeArguments ?? {});
        try { this.assertEffectiveArguments(binding.exposed, args, options); }
        catch (error) {
          if (error instanceof Error && /not allowed for this token/i.test(error.message)) return false;
          throw error;
        }
      }
      return true;
    });
  }

  private cacheSources(candidates: AutoCandidate[], capability: AutoCapability): string[] {
    return configuredRoutes({ config: this.config, bindings: this.bindings }, candidates, capability)
      .map(({ binding }) => `4:${binding.exposed.name}:${this.resultSources.get(binding.provider)}`);
  }

  /** Never block a search on a billing API or touch a provider that cannot run the task. */
  private updateAllowances(candidates: AutoCandidate[], capability: AutoCapability): void {
    if (this.closed || !this.config.routing?.refreshAllowances) return;
    for (const entry of configuredRoutes(this.routingContext(), candidates.filter((c) => c.peer), capability)) {
      const name = entry.binding.provider;
      const config = this.config.providers[name];
      if (!config || hasUnresolvedHushkeyRef(config)) continue;
      const def = providerDefinitionFor(name, config);
      if (!def?.routing?.supportsRenewableAllowance || !quotaEndpointFor(name, config)) continue;
      const interval = 12 * 60 * 60 * 1000;
      const now = Date.now();
      const state = this.rotation.status(name, config.keys);
      const healthy = this.rotation.usableSlots(name, config.keys, entry.slots);
      const slot = config.strategy === "drain" ? healthy[0] : healthy.find((s) => s >= state.nextSlot) ?? healthy[0];
      if (slot === undefined) continue;
      const id = name + ":" + slot;
      const last = Math.max(this.allowanceReadAt.get(id) ?? 0, Number(state.keys[slot]?.status.quota_checked_at ?? 0));
      if (now - last < interval) continue;
      this.allowanceReadAt.set(id, now);
      const signal = this.allowanceAbort.signal;
      const legacyMonidCli = resolveHushkeyCli(this.config);
      void readQuota(name, config, this.rotation, {
        slot,
        signal,
        maxAgeMs: interval,
        timeoutMs: 6000,
        ...(this.config.secrets ? { secrets: this.config.secrets } : {}),
        ...(legacyMonidCli ? { legacyMonidCli } : {}),
      })
        .then((rows) => {
          if (!signal.aborted && rows.some((r) => !r.ok)) this.warnings.push(`${name}: allowance refresh unavailable`);
        }).catch((error: unknown) => {
          if (!signal.aborted) this.warnings.push(`${name}: ${cleanError(error)}`);
        });
    }
  }

  private async callAuto(args: Record<string, unknown>, callOptions?: CallToolOptions): Promise<unknown> {
    const signal = callOptions?.signal;
    if (signal?.aborted) throw abortError(signal.reason);
    const policy = this.effectiveRoutingPolicy(callOptions);
    const mode = args.mode === undefined ? inferMode(String(args.query ?? "")) : autoMode(args.mode);
    const quality: AutoQuality = args.quality === "max" || args.quality === "balanced"
      ? args.quality
      : policy.defaultSearchQuality;
    const wantsCrossCheck = typeof args.crossCheck === "boolean"
      ? args.crossCheck
      : policy.autoCrossCheck;
    const limit = Number(args.limit ?? 6);
    const explicitMaxChars = typeof args.maxCharsPerResult === "number" ? args.maxCharsPerResult : undefined;
    const maxCharsPerItem = explicitMaxChars
      ?? (quality === "max" ? DEFAULT_MAX_EXCERPT_CHARS : DEFAULT_BALANCED_EXCERPT_CHARS);
    const query = String(args.query ?? "");
    const includeDomains = cleanDomains(args.includeDomains);
    const excludeDomains = cleanDomains(args.excludeDomains);
    if (Array.isArray(args.includeDomains) && args.includeDomains.length && !includeDomains.length) {
      throw new InvalidRequestError("search_auto requires a non-empty domain or path prefix in includeDomains");
    }
    if (Array.isArray(args.excludeDomains) && args.excludeDomains.length && !excludeDomains.length) {
      throw new InvalidRequestError("search_auto requires a non-empty domain or path prefix in excludeDomains");
    }
    const effectiveFreshness = normalizedFreshness(mode, args.freshness);
    const now = Date.now();
    const window = effectiveFreshness ? {
      since: new Date(now - WINDOW_SECONDS[effectiveFreshness] * 1000).toISOString().slice(0, 10),
      today: new Date(now).toISOString().slice(0, 10),
    } : undefined;
    this.assertEffectiveArguments(AUTO_TOOL, {
      ...args,
      mode,
      quality,
      limit,
      crossCheck: wantsCrossCheck,
      ...(mode !== "context" ? { maxCharsPerResult: maxCharsPerItem } : {
        maximumNumberOfTokens: args.maximumNumberOfTokens ?? (quality === "max" ? 8192 : 4096),
      }),
      ...(effectiveFreshness ? { freshness: effectiveFreshness } : {}),
    }, callOptions);
    const candidates = this.scopedCandidates(autoCandidates(mode, quality, args, keylessRoutes(this.config, "search"), policy.keylessPolicy), callOptions);
    const buildCacheKey = () => cacheKey("search_auto:v6", {
      sources: this.cacheSources(candidates, "search"),
      query,
      mode,
      quality,
      keylessPolicy: policy.keylessPolicy,
      limit,
      freshness: effectiveFreshness,
      window,
      includeDomains: includeDomains.length ? [...new Set(includeDomains)].sort() : undefined,
      excludeDomains: excludeDomains.length ? [...new Set(excludeDomains)].sort() : undefined,
      maxCharsPerResult: explicitMaxChars,
      maximumNumberOfTokens: mode === "context" ? args.maximumNumberOfTokens : undefined,
      crossCheck: wantsCrossCheck && mode !== "context",
    });
    const key = buildCacheKey();
    const ttl = mode === "current" ? this.cacheTtl.news : this.cacheTtl.search;
    const hit = this.fromCache(key, policy.preset, ttl);
    if (hit) return hit;

    const answer = await this.withSingleflight(key, async (sharedSignal) => {
      const recheck = this.fromCache(buildCacheKey(), policy.preset, ttl);
      if (recheck) return recheck;
      const hasDomainFilter = includeDomains.length > 0 || excludeDomains.length > 0;
      this.updateAllowances(candidates, "search");
      const phrases = mode === "exact" ? quotedPhrases(query) : [];
      const transform = (output: unknown, provider: string): unknown => {
        const filtered = hasDomainFilter ? filterOutputByDomains(output, includeDomains, excludeDomains) : output;
        const requireMatch = providerDefinitionFor(provider, this.config.providers[provider])?.routing?.requireExactQuoteMatch === true;
        return phrases.length || window ? assessSearchScope(filtered, phrases, window, requireMatch) : filtered;
      };
      const spec: ChainSpec = {
        tool: "search_auto",
        capability: "search",
        maxProviders: 3,
        hedgeAfterMs: policy.searchHedgeMs,
        meta: {
          mode, quality, ...(policy.preset !== "balanced" ? { preset: policy.preset } : {}),
          ...(effectiveFreshness ? { freshness: effectiveFreshness } : {}),
        },
        emptyError: `No automatic provider is available for mode ${mode}`,
        usable: mode === "context" ? hasContextContent : hasCitableSearchItems,
        ...(hasDomainFilter || phrases.length || window ? { transform } : {}),
      };
      const ctx = this.routingContext();
      let remaining = candidates;
      let history: ChainHistory | undefined;
      if (wantsCrossCheck && mode !== "context") {
        const checked = await crossCheck(ctx, candidates, spec, limit, maxCharsPerItem, query, sharedSignal);
        if (checked) {
          if (checked.output) return checked.summary.status === "complete" ? this.remember(buildCacheKey(), checked.output, ttl) : checked.output;
          if (checked.fatalError) throw checked.fatalError;
          // Both sides were unusable. Spend the remaining attempt on a different provider.
          const tried = new Set(checked.attempts.map((attempt) => searchIndex(attempt.tool, attempt.provider)));
          remaining = candidates.filter((candidate) =>
            !tried.has(searchIndex(candidate.name, this.bindings.get(candidate.name)?.provider ?? "")));
          spec.meta.crossCheck = checked.summary;
          history = checked;
        } else spec.meta.crossCheck = { routes: [], status: "unavailable", corroborated: 0 };
      }
      const output = await runChain(ctx, remaining, spec, history, sharedSignal);
      // Context mode keeps full passages unless maxCharsPerResult was explicitly given, while still capping item count.
      const capChars = mode === "context" ? explicitMaxChars : maxCharsPerItem;
      const rendered = capSearchOutput(output, capChars, limit, query);
      return wantsCrossCheck && mode !== "context" ? rendered : this.remember(buildCacheKey(), rendered, ttl);
    }, signal);
    return updateAutoMetadata(answer, { preset: policy.preset === "balanced" ? undefined : policy.preset });
  }

  private async callImageSearch(args: Record<string, unknown>, options?: CallToolOptions): Promise<unknown> {
    const signal = options?.signal;
    if (signal?.aborted) throw abortError(signal.reason);
    const imageUrl = typeof args.imageUrl === "string" ? args.imageUrl.trim() : "";
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (imageUrl && query) {
      throw new InvalidRequestError("Invalid arguments for search_images: provide either query or imageUrl, not both");
    }
    if (!imageUrl && !query) {
      throw new InvalidRequestError("Invalid arguments for search_images: provide query (text) or imageUrl (an image to search by)");
    }
    if (imageUrl) {
      let parsed: URL;
      try {
        parsed = new URL(imageUrl);
      } catch {
        throw new InvalidRequestError("Invalid arguments for search_images: imageUrl must be a public http(s) URL; local files cannot be searched by image");
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new InvalidRequestError("Invalid arguments for search_images: imageUrl must be a public http(s) URL; local files cannot be searched by image");
      }
      if (parsed.username || parsed.password) {
        throw new InvalidRequestError("Invalid arguments for search_images: imageUrl must not contain embedded credentials");
      }
    }
    const candidates = this.scopedCandidates(imageCandidates(args, keylessRoutes(this.config, "images")), options);
    const buildImageKey = () => cacheKey("search_images:v3", {
      sources: this.cacheSources(candidates, "images"),
      query: imageUrl ? undefined : query,
      imageUrl: imageUrl || undefined,
      limit: args.limit,
      language: args.language,
      safesearch: args.safesearch,
    });
    const key = buildImageKey();
    const hit = this.fromCache(key);
    if (hit) return hit;
    return this.withSingleflight(key, async (sharedSignal) => {
      const recheck = this.fromCache(buildImageKey());
      if (recheck) return recheck;
      const output = await runChain(this.routingContext(), candidates, {
        tool: "search_images",
        capability: "images",
        maxProviders: 2,
        meta: { mode: imageUrl ? "reverse-image" : "images" },
        emptyError: "No automatic image-search provider is available",
        usable: hasCitableImageItems,
      }, undefined, sharedSignal);
      return this.remember(buildImageKey(), capSearchOutput(output, undefined, Number(args.limit ?? 10), query), this.cacheTtl.search);
    }, signal);
  }

  private async callFetch(args: Record<string, unknown>, callOptions?: CallToolOptions): Promise<unknown> {
    const signal = callOptions?.signal;
    if (signal?.aborted) throw abortError(signal.reason);
    const policy = this.effectiveRoutingPolicy(callOptions);
    const urls = parseFetchUrls(args);
    const quality: AutoQuality = args.quality === "max" || args.quality === "balanced"
      ? args.quality
      : policy.defaultFetchQuality;
    this.assertEffectiveArguments(FETCH_TOOL, { ...args, quality }, callOptions);
    const maxChars = typeof args.maxChars === "number" ? args.maxChars : 12_000;
    const offset = typeof args.offset === "number" && args.offset > 0 ? Math.floor(args.offset) : 0;
    if (!Number.isSafeInteger(offset + maxChars + 1)) {
      throw new InvalidRequestError("fetch_auto offset is too large for the requested page");
    }
    const section = typeof args.section === "string" && args.section.trim() ? args.section.trim() : undefined;
    if (args.continuation !== undefined && (urls.length !== 1 || !offset)) {
      throw new InvalidRequestError("fetch_auto continuation requires one URL and a positive offset");
    }
    const truncateOpts: TruncateOptions = {
      ...(offset > 0 ? { offset } : {}),
      ...(section ? { section } : {}),
      ...(typeof args.continuation === "string" ? { continuation: args.continuation } : {}),
    };
    const keyless = keylessRoutes(this.config, "fetch");
    const readers = (url: string, maxChars: number) => this.scopedCandidates(
      fetchCandidates(quality, { url, maxChars }, keyless, policy.keylessPolicy), callOptions,
    );
    const runSingle = (url: string, budgetChars: number, isBatch: boolean) => this.fetchCoordinator.fetchSingleUrl(
      url,
      quality,
      budgetChars,
      truncateOpts,
      isBatch,
      (requestChars, sharedSignal) => {
        const candidates = readers(url, requestChars);
        this.updateAllowances(candidates, "fetch");
        return runChain(this.routingContext(), candidates, {
          tool: "fetch_auto",
          capability: "fetch",
          maxProviders: 3,
          hedgeAfterMs: policy.fetchHedgeMs,
          meta: { mode: "fetch", quality, ...(policy.preset !== "balanced" ? { preset: policy.preset } : {}) },
          emptyError: "No automatic fetch provider is available",
          usable: (output) => isUsableFetchResult(output, url),
          failover: isPageFailure,
          transform: (candidate, provider) => isEnvelopeFetchReader(provider, this.config.providers[provider]) ? readableFetchOutput(candidate) : candidate,
        }, undefined, sharedSignal);
      },
      signal,
      { ...policy, getSources: () => this.cacheSources(readers(url, budgetChars), "fetch") },
    );
    if (urls.length === 1) {
      return runSingle(urls[0] as string, maxChars, false);
    }
    const perUrlChars = Math.floor(maxChars / urls.length);
    const canRunArgs = callOptions?.assertEffectiveArguments
      ? (binding: ToolBinding, effectiveArgs: Record<string, unknown>): boolean => {
          try {
            this.assertEffectiveArguments(binding.exposed, effectiveArgs, callOptions);
            return true;
          } catch (error) {
            if (error instanceof Error && /not allowed for this token/i.test(error.message)) return false;
            throw error;
          }
        }
      : undefined;
    const settled = await this.fetchCoordinator.fetchBatchUrls(
      urls,
      quality,
      perUrlChars,
      truncateOpts,
      (uncachedUrls, requestChars, batchSignal) => {
        // Keep readers allowed by allowTool (per-URL and batch argument policies are enforced by canRunArgs below).
        const candidateCallOptions = callOptions
          ? (() => {
              const { assertEffectiveArguments: _ignored, ...rest } = callOptions;
              return rest;
            })()
          : undefined;
        const batchCandidates = this.scopedCandidates(
          fetchCandidates(quality, { url: uncachedUrls[0]!, maxChars: requestChars }, keyless, policy.keylessPolicy),
          candidateCallOptions,
        );
        this.updateAllowances(batchCandidates, "fetch");
        return runBatchFetchChain(
          this.routingContext(),
          uncachedUrls,
          batchCandidates,
          {
            maxProviders: 3,
            meta: { mode: "fetch", quality, ...(policy.preset !== "balanced" ? { preset: policy.preset } : {}) },
            emptyError: "No automatic fetch provider is available",
            usable: (output, url) => isUsableFetchResult(output, url),
            failover: isPageFailure,
            transform: (candidate, provider) => isEnvelopeFetchReader(provider, this.config.providers[provider])
              ? readableFetchOutput(candidate)
              : candidate,
            singleArgsForUrl: (candidate, url) => {
              const single = fetchCandidates(quality, { url, maxChars: requestChars }, keyless, policy.keylessPolicy)
                .find((item) => item.name === candidate.name);
              return single?.nativeArguments ?? candidate.nativeArguments ?? { url };
            },
            ...(canRunArgs ? { canRunArgs } : {}),
          },
          batchSignal,
        );
      },
      signal,
      {
        ...policy,
        sourcesForUrl: (url) => this.cacheSources(readers(url, perUrlChars), "fetch"),
      },
    );
    if (signal?.aborted) throw abortError(signal.reason);
    const output = combineBatchFetch(urls, settled, quality);
    return policy.preset === "balanced" ? output : updateAutoMetadata(output, { preset: policy.preset });
  }

  private fromCache(key: string, preset?: RoutingPreset, ttlMs = this.cacheTtl.search): unknown | undefined {
    const hit = this.cache?.get(key, ttlMs);
    return hit ? markCached(hit.value, hit.ageMs, preset) : undefined;
  }

  /** Cache an answer that came from a provider that actually succeeded, then hand it back. */
  private remember(key: string, output: unknown, ttlMs: number): unknown {
    if (succeeded(output)) this.cache?.set(key, output, ttlMs);
    return output;
  }

  /** Provider health is advisory: a busy state file must not fail the call. */
  private noteOutcome(
    provider: string,
    failed: boolean,
    capability?: AutoCapability,
    cooldownMs?: number,
    latencyMs?: number,
  ): void {
    try {
      this.rotation.recordProviderOutcome(provider, failed, capability, cooldownMs, latencyMs);
    } catch {
      // ordering falls back to the configured order
    }
  }

  private gatewayList(args: Record<string, unknown>, allowTool?: (tool: Tool) => boolean): unknown {
    const name = typeof args.name === "string" ? args.name : undefined;
    if (name) {
      const tool = this.fullTools.get(name);
      if (!tool || MANAGEMENT_TOOL_NAMES.has(name) || (allowTool && !allowTool(tool))) {
        throw new Error(`Unknown provider tool: ${name}`);
      }
      return result({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema, annotations: tool.annotations });
    }
    const provider = typeof args.provider === "string" ? args.provider : undefined;
    const rows = Array.from(this.bindings.values())
      .filter((item) => !MANAGEMENT_TOOL_NAMES.has(item.exposed.name)
        && (!provider || item.provider === provider)
        && (!allowTool || allowTool(item.exposed)))
      .map((item) => {
        const full = this.fullTools.get(item.exposed.name) ?? item.exposed;
        const kind = full.annotations?.readOnlyHint === true ? "read" : "action";
        return `${item.exposed.name} [${kind}] ${firstSentence(full.description ?? "", 110)}`;
      });
    return { content: [{ type: "text", text: rows.length ? rows.join("\n") : "No provider tools match." }] };
  }

  private async gatewayCall(args: Record<string, unknown>, callOptions?: CallToolOptions): Promise<unknown> {
    const name = String(args.name ?? "");
    const target = this.bindings.get(name);
    if (!target || MANAGEMENT_TOOL_NAMES.has(name)) throw new Error(`Unknown provider tool: ${name}`);
    if (callOptions?.allowTool && !callOptions.allowTool(target.exposed)) {
      throw new Error(`Tool ${name} is not available for this token`);
    }
    const inner = args.arguments && typeof args.arguments === "object" ? args.arguments as Record<string, unknown> : {};
    const effective = await this.validateArguments(target.exposed, inner);
    this.assertEffectiveArguments(target.exposed, effective, callOptions);
    return this.invokeBinding(target, effective, callOptions?.signal);
  }

  private async probe(args: Record<string, unknown>, scope?: CallToolOptions): Promise<unknown> {
    return runProbe({
      config: this.config,
      bindings: this.bindings,
      validateArguments: async (tool, arguments_) => {
        const effective = await this.validateArguments(tool, arguments_);
        this.assertEffectiveArguments(tool, effective, scope);
        return effective;
      },
      poolStatus: (provider, config, verbose, isOwner) => poolStatus(this.rotation, provider, config, verbose, isOwner),
    }, args, scope);
  }
}

function profileFromEnv(): ToolkitProfile | undefined {
  const value = process.env.SEARCH_TOOLKIT_PROFILE;
  return value === "full" || value === "curated" || value === "lean" ? value : undefined;
}

function binding(tool: Tool, call: ToolBinding["call"]): ToolBinding {
  return { exposed: tool, provider: "search_toolkit", upstreamName: tool.name, call };
}

function normalizedFreshness(mode: ReturnType<typeof autoMode>, value: unknown): AutoFreshness | undefined {
  if (value === "day" || value === "week" || value === "month" || value === "year") return value;
  return mode === "current" ? "week" : undefined;
}

export function filterBindings(config: ProviderConfig, bindings: ToolBinding[]): ToolBinding[] {
  const allow = config.toolPolicy?.allow;
  const deny = new Set(config.toolPolicy?.deny ?? []);
  return bindings.filter((item) => {
    const names = [item.upstreamName, item.exposed.name];
    const allowed = !allow || allow.includes("*") || names.some((name) => allow.includes(name));
    return allowed && !names.some((name) => deny.has(name));
  });
}

function firstSentence(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const end = flat.search(/[.!?](?:\s|$)/);
  const sentence = end > 0 ? flat.slice(0, end + 1) : flat;
  return sentence.length > max ? `${sentence.slice(0, max - 1).trimEnd()}…` : sentence;
}
