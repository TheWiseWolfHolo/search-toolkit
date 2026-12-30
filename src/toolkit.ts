import { dirname, join } from "node:path";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { cacheKey, ResultCache } from "./cache.js";
import { integrationFingerprint, ToolCatalogCache, toolsFingerprint } from "./catalog.js";
import { loadConfigWithNotes, parseRoutingPreset, resolveRoutingPolicy, type ResolvedRoutingPolicy } from "./config.js";
import { abortError, InvalidRequestError, isAbortError, isPageFailure, SecretUnavailableError } from "./errors.js";
import { FetchCursorStore } from "./fetch-cursors.js";
import { foldNearDuplicates } from "./merge.js";
import { createSearchCandidateDiagnostics } from "./route-registry.js";
import { BackgroundWorkTracker } from "./work-tracker.js";
import { fetchBudget, FetchCoordinator, markCached } from "./fetch-cache.js";
import { eligibleSlots } from "./keys.js";
import {
  bodyText, combineBatchFetch, isUsableFetchResult, parseFetchUrls, readableFetchOutput, type TruncateOptions,
} from "./fetching.js";
import { runProbe } from "./probe.js";
import { cleanError, registerKnownSecrets, result, updateAutoMetadata } from "./provenance.js";
import {
  DERIVED_CACHED_DIRECT_PROVIDERS, isEnvelopeFetchReader, providerDefinitionFor, sanitizeName,
} from "./providers/definitions.js";
import { quotaEndpointFor, readAllQuotas, readQuota, type QuotaRow } from "./quota.js";
import {
  assessSearchScope, capSearchOutput, filterOutputByDomains, hasContextContent, hasCitableSearchItems, hasCitableImageItems, itemsOf, replaceStructuredItems, succeeded,
} from "./result-postprocess.js";
import { loadAdapter } from "./rest/adapter-loader.js";
import { RestProvider } from "./rest/base.js";
import { RotationStore } from "./rotation.js";
import {
  autoCandidates, autoMode, cleanDomains, fetchCandidates, imageCandidates, inferMode, quotedPhrases, WINDOW_SECONDS,
  type AutoCandidate, type AutoFreshness, type AutoQuality,
} from "./routes.js";
import {
  adaptCandidateArguments, canUseStale, configuredRoutes, crossCheck, keylessRoutes, routeCallOptions, runBatchFetchChain, runChain,
  searchIndex, type ChainHistory, type ChainSpec, type RoutingContext,
} from "./routing-runner.js";
import {
  hasUnresolvedHushkeyRef, isUnresolvedSecretRef, SecretCoordinator, resolveHushkeyCli,
} from "./secrets.js";
import { shapeTool } from "./shape.js";
import { Singleflight } from "./singleflight.js";
import { buildToolkitStatus, poolStatus } from "./status.js";
import {
  AUTO_TOOL, CURATED_SPECIALIST_TOOLS, FETCH_TOOL, GATEWAY_CALL_TOOL, GATEWAY_LIST_TOOL, GATEWAY_TOOL_NAMES,
  IMAGES_TOOL, MANAGEMENT_TOOL_NAMES, PROBE_TOOL, STATUS_TOOL,
} from "./tools.js";
import type {
  AutoCapability, CallToolOptions, ProviderConfig, RoutingPreset, SearchItem, ToolBinding, ToolkitConfig, ToolkitLifecycle, ToolkitProfile,
} from "./types.js";
import type { UpstreamMcpProvider } from "./upstream.js";

export { isUsableFetchText, truncateBody, type TruncateOptions } from "./fetching.js";
export { attachRouteMetadata } from "./provenance.js";
export { autoCandidates, fetchCandidates, imageCandidates } from "./routes.js";
export type { AutoCandidate, AutoFreshness, AutoMode, AutoQuality } from "./routes.js";

export interface ToolkitOptions {
  lifecycle?: ToolkitLifecycle;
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
  private readonly lifecycle: ToolkitLifecycle;
  private readonly background = new AbortController();
  private readonly workTracker = new BackgroundWorkTracker();
  private readonly trackWork = (work: Promise<unknown>) => { this.workTracker.track(work, { critical: true }); };
  private readonly secrets = new SecretCoordinator(SECRET_RESOLUTION_COOLDOWN_MS, this.trackWork);
  private readonly cursors: FetchCursorStore;
  private readonly pendingDiscovery = new Set<string>();
  private readonly drifts = new Map<string, { provider: string; tool: string; capability: AutoCapability; until: number; error: string }>();
  private catalogGeneration = 0;
  private closing = false;
  private closePromise: Promise<void> | undefined;

  constructor(configPath?: string, options: ToolkitOptions = {}) {
    const loaded = loadConfigWithNotes(configPath);
    this.lifecycle = options.lifecycle ?? "daemon";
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
    this.cursors = new FetchCursorStore(this.rotation.stateDb());
    this.fetchCoordinator = new FetchCoordinator(
      this.cache,
      this.cacheTtl.fetch,
      (provider) => providerDefinitionFor(provider, this.config.providers[provider])?.routing?.cappedFetch === true,
      { tracker: this.workTracker, cursors: this.cursors },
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
    if (this.lifecycle === "daemon") for (const startRefresh of pendingRefreshes) startRefresh();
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
    if (!provider?.enabled || (!hasUnresolvedHushkeyRef(provider) && !this.pendingDiscovery.has(name))) return;
    await this.withSingleflight(`secrets:${name}`, async (sharedSignal) => {
      if (hasUnresolvedHushkeyRef(provider)) {
        try {
          await this.secrets.ensureProviderSecrets(this.config, name, sharedSignal,
            (id, key, ref) => this.rotation.associateKeyRef(id, key, ref));
          this.rotation.adoptLegacyState({ [name]: provider.keys });
        } catch (error) {
          if (error instanceof SecretUnavailableError && this.secretCooldownUntil(name)) {
            console.error(`Search Toolkit warning: ${name} Hushkey resolution failed (${cleanError(error)}); cooling down`);
          }
          throw error;
        }
      }
      const upstream = this.upstreams.get(name);
      if (upstream && this.pendingDiscovery.has(name)) {
        const tools = await upstream.discover(sharedSignal);
        if (sharedSignal.aborted || this.closing) throw abortError(sharedSignal.reason);
        this.registerProvider(name, this.shapeBindings(provider, filterBindings(provider, upstream.bindingsFor(tools))));
        this.catalog.set(name, integrationFingerprint(provider.integration), tools);
        this.pendingDiscovery.delete(name);
        this.catalogGeneration++;
        for (const listener of this.listeners) listener();
      }
    }, signal);
  }

  private secretCooldownUntil(provider: string): number | undefined {
    if (!hasUnresolvedHushkeyRef(this.config.providers[provider])) return undefined;
    return this.secrets.cooldownUntil(this.config, provider);
  }

  private updateResultSource(name: string, config: ProviderConfig): void {
    const fingerprint = integrationFingerprint(config.integration);
    this.resultSources.set(name, cacheKey(name, {
      fingerprint,
      options: config.options,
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

  get providerAvailability(): "ready" | "pending" | "unavailable" | "disabled" {
    if (this.fullTools.size) return "ready";
    for (const name of this.pendingDiscovery) {
      if (hasUnresolvedHushkeyRef(this.config.providers[name]) || this.inflight.has(`secrets:${name}`)) return "pending";
    }
    return Object.values(this.config.providers).some((provider) => provider.enabled) ? "unavailable" : "disabled";
  }

  isDiscoveryPending(provider: string): boolean {
    return this.pendingDiscovery.has(provider);
  }

  /** Only a requested, profile-visible tool may trigger discovery before tools/list knows its schema. */
  pendingProviderForTool(name: string, profile?: ToolkitProfile): string | undefined {
    if (profile === "lean" || (profile === "curated" && !CURATED_TOOL_NAMES.has(name))) return;
    let provider: string | undefined;
    for (const candidate of this.pendingDiscovery) {
      if (name.startsWith(`${candidate}_`) && candidate.length > (provider?.length ?? 0)) provider = candidate;
    }
    if (!provider) return;
    const config = this.config.providers[provider]!;
    const upstream = name.slice(provider.length + 1);
    const matches = (tool: string) => tool === name || sanitizeName(tool) === upstream;
    const allow = config.toolPolicy?.allow;
    if (!upstream || config.toolPolicy?.deny?.some(matches) || (allow && !allow.includes("*") && !allow.some(matches))) return;
    return provider;
  }

  private async discoverNamedTool(name: string, args: Record<string, unknown>, options: CallToolOptions): Promise<void> {
    const provider = this.pendingProviderForTool(name);
    if (!provider) return;
    // Check the requested name and supplied arguments before unlock, then check the actual schema after discovery.
    if (options.allowTool && !options.allowTool({ name, inputSchema: { type: "object" } })) {
      throw new Error(`Tool ${name} is not available for this token`);
    }
    options.assertEffectiveArguments?.(name, args);
    await this.ensureProviderSecrets(provider, options.signal);
  }

  private async discoverAutoProviders(candidates: AutoCandidate[], capability: "search" | "fetch", options?: CallToolOptions): Promise<void> {
    const attempted = new Set<string>();
    let lastError: unknown;
    for (const candidate of candidates) {
      const provider = this.pendingProviderForTool(candidate.name);
      if (!provider || attempted.has(provider)) continue;
      const config = this.config.providers[provider]!;
      if (!config.auto.includes(capability)) continue;
      const def = providerDefinitionFor(provider, config);
      const permitted = def?.routing?.allowedAutoTools;
      if (permitted && !permitted[capability]?.includes(candidate.name)) continue;
      if (def?.security?.requireExplicitAutoEntitlement && options?.allowTool
        && !options.allowTool({ name: candidate.name, inputSchema: { type: "object" } })) continue;
      try {
        options?.assertEffectiveArguments?.(candidate.name, candidate.nativeArguments ?? {});
      } catch (error) {
        if (isArgumentDenial(error)) continue;
        throw error;
      }
      attempted.add(provider);
      try {
        await this.ensureProviderSecrets(provider, options?.signal);
      } catch (error) {
        if (isAbortError(error, options?.signal)) throw error;
        lastError = error;
      }
    }
    if (lastError && !configuredRoutes({ config: this.config, bindings: this.bindings },
      this.scopedCandidates(candidates, options), capability).length) throw lastError;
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
    if (this.closing) throw new Error("SearchToolkit is closing");
    const signal = callOptions?.signal ? AbortSignal.any([callOptions.signal, this.background.signal]) : this.background.signal;
    if (signal.aborted) throw abortError(signal.reason);
    return this.workTracker.track(this.dispatch(name, arguments_, { ...callOptions, signal }), { critical: true });
  }

  private async dispatch(name: string, arguments_: Record<string, unknown>, callOptions: CallToolOptions): Promise<unknown> {
    if (!this.bindings.has(name)) await this.discoverNamedTool(name, arguments_, callOptions);
    const binding = this.bindings.get(name);
    if (!binding) throw new Error(`Unknown Search Toolkit tool: ${name}`);
    if (callOptions.allowTool && !callOptions.allowTool(binding.exposed)) throw new Error(`Tool ${name} is not available for this token`);
    const input = (name === AUTO_TOOL.name || name === IMAGES_TOOL.name) && typeof arguments_?.query === "string"
      ? { ...arguments_, query: arguments_.query.trim() }
      : arguments_;
    if (name === FETCH_TOOL.name && (input.url === undefined) === (input.urls === undefined)) {
      throw new InvalidRequestError("fetch_auto accepts either url or urls, not both");
    }
    if (name === IMAGES_TOOL.name && (input.query === undefined) === (input.imageUrl === undefined)) {
      throw new InvalidRequestError("Invalid arguments for search_images: provide either query or imageUrl, not both");
    }
    const args = await this.validateArguments(binding.exposed, input);
    if (name === AUTO_TOOL.name) return this.callAuto(args, callOptions);
    if (name === FETCH_TOOL.name) return this.callFetch(args, callOptions);
    this.assertEffectiveArguments(binding.exposed, args, callOptions);
    if (name === IMAGES_TOOL.name) return this.callImageSearch(args, callOptions);
    if (name === GATEWAY_LIST_TOOL.name) {
      if (typeof args.provider === "string" && this.pendingDiscovery.has(args.provider)) {
        await this.ensureProviderSecrets(args.provider, callOptions.signal);
      }
      return this.gatewayList(args, callOptions.allowTool);
    }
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
    const key = cacheKey(binding.exposed.name, {
      source: this.resultSources.get(binding.provider),
      args: { ...args, query: typeof args.query === "string" ? args.query.trim() : args.query },
    });
    const hit = this.fromCache(key);
    if (hit) return hit;
    return this.withSingleflight(`direct:${key}`, async (sharedSignal) => {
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
      } catch (error) {
        if (MANAGEMENT_TOOL_NAMES.has(tool.name)) throw error;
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
    this.closing = true;
    this.closePromise ??= (async () => {
      this.listeners.clear();
      this.background.abort();
      this.secrets.invalidate();
      await this.workTracker.drain(5_000);
      await Promise.allSettled(Array.from(this.upstreams.values(), (provider) => provider.close()));
      this.catalog.close();
      this.cursors.close();
      this.cache?.close();
      this.rotation.close();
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
      warnings: [
        ...this.warnings,
        ...[...this.drifts.values()].filter(({ until }) => until > Date.now())
          .map(({ tool, error }) => `${tool}: adapter_contract (${error})`),
        ...[...this.pendingDiscovery].map((name) => {
          const refs = this.config.providers[name]?.keys.filter(isUnresolvedSecretRef) ?? [];
          return `${name}: MCP catalog discovery pending Hushkey unlock (${refs.join(", ")})`;
        }),
      ],
      pendingDiscovery: [...this.pendingDiscovery],
      secretCooldownUntil: (name) => this.secretCooldownUntil(name),
      adapterContractDrifts: [...this.drifts.values()].filter((entry) => entry.until > Date.now()),
      listTools: (profile) => this.listTools(profile),
    }, verbose, scope);
  }

  private routingContext(policy = this.routingPolicy): RoutingContext {
    return {
      config: this.config,
      rotation: this.rotation,
      bindings: this.bindings,
      noteOutcome: (provider, failed, capability, cooldownMs, latencyMs) =>
        this.noteOutcome(provider, failed, capability, cooldownMs, latencyMs),
      prepareProviderSecrets: (provider, signal) => this.ensureProviderSecrets(provider, signal),
      trackWork: this.trackWork,
      allowancePolicy: policy.allowancePolicy,
      noteHedgeLoss: (provider, capability, elapsedMs, threshold) => {
        try {
          this.rotation.recordHedgeLoss(provider, capability, elapsedMs, threshold);
        } catch (error) {
          this.warnings.push(`${provider} hedge health update: ${cleanError(error)}`);
        }
      },
      contractDrift: (provider, tool, capability) =>
        (this.drifts.get(`${provider}:${tool}:${capability}`)?.until ?? 0) > Date.now(),
      noteAdapterContractDrift: (provider, tool, capability, error) => {
        const key = `${provider}:${tool}:${capability}`;
        this.drifts.set(key, { provider, tool, capability, until: Date.now() + 300_000, error: cleanError(error) });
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
        if (hasUnresolvedHushkeyRef(config)) {
          this.pendingDiscovery.add(name);
          return { shaped: [], full: [] };
        }
        tools = await provider.discover(this.background.signal);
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
    this.workTracker.track(provider.discover(this.background.signal).then((tools) => {
      if (this.closing) return;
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
      if (!this.closing) this.warnings.push(`${name} catalog refresh: ${cleanError(error)}`);
    }));
  }

  private managementBindings(): ToolBinding[] {
    return [STATUS_TOOL, AUTO_TOOL, IMAGES_TOOL, FETCH_TOOL, PROBE_TOOL, GATEWAY_LIST_TOOL, GATEWAY_CALL_TOOL]
      .map((tool) => binding(tool, (args, opts) => this.callTool(tool.name, args, opts)));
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
      }, this.trackWork);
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
          if (isArgumentDenial(error)) return false;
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
    if (this.closing || this.lifecycle === "oneshot" || !this.config.routing?.refreshAllowances) return;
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
      const signal = this.background.signal;
      const legacyMonidCli = resolveHushkeyCli(this.config);
      this.workTracker.track(readQuota(name, config, this.rotation, {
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
        }));
    }
  }

  private async cachedRetrieval(
    key: string, ttl: number, preset: RoutingPreset, noCache: boolean, allowStale: boolean,
    signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<unknown>,
  ): Promise<unknown> {
    const hit = noCache ? undefined : this.fromCache(key, preset, ttl);
    if (hit) return hit;
    const result = await this.withSingleflight(`${noCache ? "live" : "read"}:${key}`, async (sharedSignal) => {
      if (sharedSignal.aborted) throw abortError(sharedSignal.reason);
      try {
        const output = await work(sharedSignal);
        const check = (output as { structuredContent?: { searchAuto?: { crossCheck?: { status?: string } } } })
          ?.structuredContent?.searchAuto?.crossCheck;
        if (noCache || sharedSignal.aborted || (check && check.status !== "complete")) return output;
        return this.remember(key, output, ttl);
      } catch (error) {
        if (allowStale && !noCache && ttl > 0 && canUseStale(error, sharedSignal)) {
          const old = this.cache?.getStale(key);
          if (old?.stale) return updateAutoMetadata(markCached(old.value, old.ageMs, preset), { stale: true });
        }
        throw error;
      }
    }, signal);
    return updateAutoMetadata(result, { preset: preset === "balanced" ? undefined : preset });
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
    const diagnostics = createSearchCandidateDiagnostics();
    const routes = autoCandidates(mode, quality, args, keylessRoutes(this.config, "search"), policy.keylessPolicy, diagnostics);
    if (this.pendingDiscovery.size) await this.discoverAutoProviders(routes, "search", callOptions);
    const candidates = this.scopedCandidates(routes, callOptions);
    const sources = this.cacheSources(candidates, "search");
    if (!sources.length && (diagnostics.queryTooLong || diagnostics.droppedByQueryLimit.some(({ name }) => this.bindings.has(name)))) {
      throw new InvalidRequestError("query_too_long: shorten the query or split it into separate searches.");
    }
    const key = cacheKey("search_auto:v7", {
      sources, language: args.language,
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
    const ttl = mode === "current" ? this.cacheTtl.news : this.cacheTtl.search;
    const answer = await this.cachedRetrieval(key, ttl, policy.preset, args.noCache === true, mode !== "current", signal, async (sharedSignal) => {
      const hasDomainFilter = includeDomains.length > 0 || excludeDomains.length > 0;
      this.updateAllowances(candidates, "search");
      const phrases = mode === "exact" ? quotedPhrases(query) : [];
      const transform = (output: unknown, provider: string): unknown => {
        const defer = { renderContent: false };
        const filtered = hasDomainFilter ? filterOutputByDomains(output, includeDomains, excludeDomains, defer) : output;
        const requireMatch = providerDefinitionFor(provider, this.config.providers[provider])?.routing?.requireExactQuoteMatch === true;
        const scoped = phrases.length || window ? assessSearchScope(filtered, phrases, window, requireMatch, defer) : filtered;
        const items = itemsOf(scoped) as SearchItem[] | undefined;
        return mode !== "exact" && items?.length ? replaceStructuredItems(scoped, foldNearDuplicates(items), defer) : scoped;
      };
      const spec: ChainSpec = {
        tool: "search_auto",
        capability: "search",
        maxProviders: 3,
        hedgeAfterMs: policy.searchHedgeMs,
        meta: {
          mode, quality, ...(policy.preset !== "balanced" ? { preset: policy.preset } : {}),
          ...(args.mode === undefined ? { modeInferred: true } : {}),
          ...(effectiveFreshness ? { freshness: effectiveFreshness } : {}),
        },
        emptyError: `No automatic provider is available for mode ${mode}`,
        usable: mode === "context" ? hasContextContent : hasCitableSearchItems,
        transform,
      };
      const ctx = this.routingContext(policy);
      let remaining = candidates;
      let history: ChainHistory | undefined;
      if (wantsCrossCheck && mode !== "context") {
        const checked = await crossCheck(ctx, candidates, spec, limit, maxCharsPerItem, query, sharedSignal);
        if (checked) {
          if (checked.output) return checked.output;
          if (checked.fatalError) throw checked.fatalError;
          // Both sides were unusable. Spend the remaining attempt on a different provider.
          const tried = new Set(checked.attempts.map((attempt) => searchIndex(attempt.tool, attempt.provider, this.config)));
          remaining = candidates.filter((candidate) =>
            !tried.has(searchIndex(candidate.name, this.bindings.get(candidate.name)?.provider ?? "", this.config)));
          spec.meta.crossCheck = checked.summary;
          history = checked;
        } else spec.meta.crossCheck = { routes: [], status: "unavailable", corroborated: 0 };
      }
      const output = await runChain(ctx, remaining, spec, history, sharedSignal);
      // Context mode keeps full passages unless maxCharsPerResult was explicitly given, while still capping item count.
      const capChars = mode === "context" ? explicitMaxChars : maxCharsPerItem;
      const rendered = capSearchOutput(output, capChars, limit, query);
      if (hasDomainFilter && !itemsOf(rendered)?.length && !hasContextContent(rendered)) {
        return updateAutoMetadata(rendered, { diagnostic: "filtered_empty", summaryNote: "No results matched the domain filters. Try a broader domain or path." });
      }
      return rendered;
    });
    // An explicit mode and the same inferred mode share the read, but each caller gets its own route header.
    return updateAutoMetadata(answer, { modeInferred: args.mode === undefined ? true : undefined });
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
    const policy = this.effectiveRoutingPolicy(options);
    const candidates = this.scopedCandidates(imageCandidates(args, keylessRoutes(this.config, "images"), policy.keylessPolicy), options);
    const key = cacheKey("search_images:v4", {
      keylessPolicy: policy.keylessPolicy,
      sources: this.cacheSources(candidates, "images"),
      query: imageUrl ? undefined : query,
      imageUrl: imageUrl || undefined,
      limit: args.limit,
      language: args.language,
      safesearch: args.safesearch,
    });
    return this.cachedRetrieval(key, this.cacheTtl.search, policy.preset, args.noCache === true, true, signal, async (sharedSignal) => {
      const output = await runChain(this.routingContext(policy), candidates, {
        tool: "search_images",
        capability: "images",
        maxProviders: 2,
        meta: { mode: imageUrl ? "reverse-image" : "images" },
        emptyError: "No automatic image-search provider is available",
        usable: hasCitableImageItems,
      }, undefined, sharedSignal);
      return capSearchOutput(output, undefined, Number(args.limit ?? 10), query);
    });
  }

  private async callFetch(args: Record<string, unknown>, callOptions?: CallToolOptions): Promise<unknown> {
    const signal = callOptions?.signal;
    if (signal?.aborted) throw abortError(signal.reason);
    const policy = this.effectiveRoutingPolicy(callOptions);
    const urls = parseFetchUrls(args);
    const quality: AutoQuality = args.quality === "max" || args.quality === "balanced"
      ? args.quality
      : policy.defaultFetchQuality;
    const maxChars = typeof args.maxChars === "number" ? args.maxChars : 12_000;
    const outline = args.view === "outline";
    const find = typeof args.find === "string" ? args.find.trim() : undefined;
    const requested = typeof args.section === "string" ? args.section.trim() : undefined;
    const paging = args.offset !== undefined || args.continuation !== undefined || args.cursor !== undefined;
    if (urls.length > 1 && paging) throw new InvalidRequestError("fetch_auto offset, continuation and cursor require one URL");
    if (outline && (requested || find || paging)) throw new InvalidRequestError("outline cannot be combined with section, find, offset, continuation or cursor");
    if (find && (requested || paging)) throw new InvalidRequestError("find cannot be combined with section or pagination");
    if (args.cursor !== undefined && (args.offset !== undefined || args.continuation !== undefined)) {
      throw new InvalidRequestError("cursor cannot be combined with offset or continuation");
    }
    const cursorAuth = {
      principalScope: callOptions?.principalScope ?? (callOptions?.isOwner === false ? "client" : "local"),
      policyDigest: cacheKey("cursor", {
        policy: callOptions?.policyDigest, preset: policy.preset, quality, includeLinks: args.includeLinks === true,
        profile: callOptions?.profile ?? this.profile,
      }),
    };
    const fetchPolicy = { ...policy, cursorAuth };
    const cursor = typeof args.cursor === "string" ? this.cursors.resolve(args.cursor, { ...cursorAuth, url: urls[0] }) : undefined;
    if (args.cursor && (!cursor || (requested && cursor.section !== requested))) {
      throw new InvalidRequestError("Invalid or expired cursor for this URL or policy. Restart without cursor.");
    }
    const offset = cursor?.nextOffset ?? Number(args.offset ?? 0);
    const section = cursor?.section ?? requested;
    const continuation = cursor?.revision ?? (typeof args.continuation === "string" ? args.continuation : undefined);
    if (!Number.isSafeInteger(offset + maxChars + 1)) throw new InvalidRequestError("fetch_auto offset is too large for the requested page");
    if (continuation && !offset) throw new InvalidRequestError("fetch_auto continuation requires one URL and a positive offset");
    const truncateOpts: TruncateOptions = {
      view: outline ? "outline" : "content", includeLinks: args.includeLinks === true, noCache: args.noCache === true,
      ...(find ? { find } : {}), ...(offset > 0 ? { offset } : {}), ...(section ? { section } : {}),
      ...(continuation ? { continuation } : {}),
    };
    this.assertEffectiveArguments(FETCH_TOOL, { ...args, ...truncateOpts, offset, quality, maxChars }, callOptions);
    const requestBudget = fetchBudget(maxChars, truncateOpts);
    const keyless = keylessRoutes(this.config, "fetch");
    if (this.pendingDiscovery.size) {
      const routes = urls.flatMap((url) => fetchCandidates(quality, { url, maxChars: requestBudget }, keyless, policy.keylessPolicy));
      await this.discoverAutoProviders(routes, "fetch", callOptions);
    }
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
        return runChain(this.routingContext(policy), candidates, {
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
      { ...fetchPolicy, sources: this.cacheSources(readers(url, requestBudget), "fetch") },
    );
    if (urls.length === 1) {
      return runSingle(urls[0] as string, maxChars, false);
    }
    const canRunArgs = callOptions?.assertEffectiveArguments
      ? (binding: ToolBinding, effectiveArgs: Record<string, unknown>): boolean => {
          try {
            this.assertEffectiveArguments(binding.exposed, effectiveArgs, callOptions);
            return true;
          } catch (error) {
            if (isArgumentDenial(error)) return false;
            throw error;
          }
        }
      : undefined;
    const settled = await this.fetchCoordinator.fetchBatchUrls(
      urls,
      quality,
      maxChars,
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
          this.routingContext(policy),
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
        ...fetchPolicy,
        sourcesForUrl: (url) => this.cacheSources(readers(url, requestBudget), "fetch"),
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

  listProviderToolsStructured(provider?: string, allowTool?: (tool: Tool) => boolean): Tool[] {
    return Array.from(this.bindings.values())
      .filter(({ exposed, provider: owner }) => !MANAGEMENT_TOOL_NAMES.has(exposed.name)
        && (!provider || owner === provider) && (!allowTool || allowTool(exposed)))
      .map(({ exposed }) => this.fullTools.get(exposed.name) ?? exposed);
  }

  private gatewayList(args: Record<string, unknown>, allowTool?: (tool: Tool) => boolean): unknown {
    const provider = typeof args.provider === "string" ? args.provider : undefined;
    const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
    const tools = this.listProviderToolsStructured(provider, allowTool)
      .filter((tool) => !query || `${tool.name} ${tool.description ?? ""}`.toLowerCase().includes(query));
    const describe = (name: string) => {
      const tool = tools.find((candidate) => candidate.name === name);
      if (!tool) throw unknownProviderTool(name, tools);
      return { name: tool.name, description: tool.description, inputSchema: tool.inputSchema, annotations: tool.annotations };
    };
    if (args.name && args.names) throw new InvalidRequestError("Choose name or names");
    if (typeof args.name === "string") return result(describe(args.name));
    if (Array.isArray(args.names)) return result({ tools: args.names.map(describe) });
    const rows = tools.map((tool) => {
      const kind = tool.annotations?.readOnlyHint === true ? "read" : "action";
      const required = new Set(tool.inputSchema.required ?? []);
      const params = [...required, ...Object.keys(tool.inputSchema.properties ?? {}).filter((name) => !required.has(name))]
        .map((name) => name + (required.has(name) ? "*" : "?")).join(", ");
      // The existing CLI reads the first whitespace-delimited field for provider-only listings.
      const signature = provider && !query ? `${tool.name} [${kind}] (${params})` : `${tool.name}(${params}) [${kind}]`;
      return `${signature} ${firstSentence(tool.description ?? "", 110)}`;
    });
    return { content: [{ type: "text", text: rows.length ? rows.join("\n") : "No provider tools match." }] };
  }

  private async gatewayCall(args: Record<string, unknown>, callOptions: CallToolOptions): Promise<unknown> {
    const name = String(args.name ?? "");
    const inner = args.arguments && typeof args.arguments === "object" ? args.arguments as Record<string, unknown> : {};
    if (!this.bindings.has(name)) await this.discoverNamedTool(name, inner, callOptions);
    const target = this.bindings.get(name);
    if (!target || MANAGEMENT_TOOL_NAMES.has(name)) throw unknownProviderTool(name, this.listProviderToolsStructured(undefined, callOptions?.allowTool));
    if (callOptions?.allowTool && !callOptions.allowTool(target.exposed)) {
      throw new Error(`Tool ${name} is not available for this token`);
    }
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

function isArgumentDenial(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, kind, policyDenied, name } = error as { code?: unknown; kind?: unknown; policyDenied?: unknown; name?: unknown };
  return policyDenied === true || [code, kind, name].some((value) => typeof value === "string"
    && /^(?:policy_block|policy_denied|argument_not_allowed|argument_policy_denied|ArgumentPolicyError|ArgumentPolicyDeniedError)$/i.test(value))
    || (error instanceof Error && /not allowed for this token/i.test(error.message));
}

function unknownProviderTool(name: string, tools: Tool[]): Error {
  const distance = (candidate: string) => {
    const row = Array.from({ length: candidate.length + 1 }, (_, i) => i);
    for (const ch of name.toLowerCase().slice(0, 128)) {
      let prev = row[0]!;
      row[0] = prev + 1;
      for (let i = 1; i < row.length; i++) {
        const old = row[i]!;
        row[i] = Math.min(old + 1, row[i - 1]! + 1, prev + Number(ch !== candidate[i - 1]));
        prev = old;
      }
    }
    return row.at(-1)!;
  };
  const similar = tools.map((tool) => ({ name: tool.name, score: distance(tool.name) }))
    .sort((a, b) => a.score - b.score).slice(0, 3).map((tool) => tool.name);
  return new Error(`Unknown provider tool: ${name}${similar.length ? `. Did you mean ${similar.join(", ")}?` : ""}`);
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
