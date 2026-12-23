import type { AutoCapability, KeyStrategy, ProviderConfig } from "../types.js";

export type ProviderTransportKind = "rest" | "remote_mcp" | "stdio_mcp";

export interface QueryLimitSpec {
  readonly chars?: number;
  readonly words?: number;
  readonly codePoints?: number;
}

export interface ProviderDefinition {
  /** Canonical provider or adapter ID (e.g. "brave", "keenable", "monid", "exa"). */
  readonly id: string;
  readonly displayName: string;
  readonly transport: ProviderTransportKind;

  /** Config options accepted by this provider (drives CONSUMED_OPTIONS + validateProvider). */
  readonly options?: {
    readonly allowed: readonly string[];
  };

  /** Security & redaction metadata. */
  readonly security?: {
    /** Regex fragments (without outer parens/flags) compiled into provenance.ts KNOWN_KEY_PREFIX. */
    readonly keyPrefixPatterns?: readonly string[];
    /** Require env:/file:/hushkey: references; forbid plaintext inline keys. */
    readonly requireSecretRefs?: boolean;
    /** Disallow integration.baseUrl overrides. */
    readonly forbidCustomBaseUrl?: boolean;
    /** Provider config key must match id exactly. */
    readonly reservedName?: boolean;
    /** Scrub response body on HTTP 402. */
    readonly scrub402Body?: boolean;
    /** Require HTTP token allowTool() on unified auto routing as well as direct calls. */
    readonly requireExplicitAutoEntitlement?: boolean;
  };

  /** Key pool, concurrency, and execution constraints. */
  readonly pool?: {
    /** Keyless-only REST adapter: must have keys: [] (e.g. direct_markdown, tavily_keyless). */
    readonly isKeylessOnly?: boolean;
    /** Allows empty keys[] for public/keyless mode while also supporting keyed slots (e.g. keenable). */
    readonly allowsEmptyKeys?: boolean;
    readonly defaultStrategy?: KeyStrategy;
    /** Forces strategy and rejects other values during config validation. */
    readonly forcedStrategy?: KeyStrategy;
    /** Permit hedging and crossCheck concurrency (default true; false for monid). */
    readonly concurrencySafe?: boolean;
    /** Borrow RotationStore.database() in RestAdapterContext for durable run journals. */
    readonly requiresJournal?: boolean;
    /** Only retry another key on an explicit ProviderFaultError with rejectedKeyFault. */
    readonly retryOnlyStructuredKeyFaults?: boolean;
    /** Any runtime error or unusable result halts the auto-routing chain immediately. */
    readonly stopChainOnFailure?: boolean;
    /** Probe restrictions enforced by runProbe(). */
    readonly probe?: {
      readonly ownerOnly?: boolean;
      readonly requireExplicitSlot?: boolean;
      readonly allowedTools?: readonly string[];
    };
  };

  /** Routing, caching, and capability metadata. */
  readonly routing?: {
    /** Canonical search index family for crossCheck/hedge deduplication (defaults to id). */
    readonly indexFamily?: string;
    /** Dynamic/per-tool index family override. */
    readonly resolveIndexFamily?: (toolName: string) => string;
    /** Granted "fetch" capability on v1->v2 config migration. */
    readonly v1FetchCapable?: boolean;
    /** Provider must never appear in automatic routing. */
    readonly manualOnly?: boolean;
    /** Restricts which exposed tools may participate in automatic routing per capability. */
    readonly allowedAutoTools?: Readonly<Partial<Record<AutoCapability, readonly string[]>>>;
    /** Fetch reader enforces caller maxChars cap (affects FetchCoordinator cache coverage). */
    readonly cappedFetch?: boolean;
    /**
     * Fetch reader returns raw JSON envelope as text needing readableFetchOutput().
     * "mcp_only" applies only to non-REST integrations (so native REST adapters return clean Markdown directly).
     */
    readonly envelopeFetchReader?: boolean | "mcp_only";
    /** Keyless provider included in keylessRoutes(). */
    readonly isKeylessRouteProvider?: boolean;
    /** Keyless fetch tools that get non-billed probe attempts before consuming failover budget. */
    readonly keylessFetchTools?: readonly string[];
    /** Tools returning prose/grounding rather than SearchItem[] (excluded from crossCheck). */
    readonly nonItemTools?: readonly string[];
    /** Direct provider tool calls cached in ResultCache. */
    readonly cacheDirectCalls?: boolean;
    readonly shouldCacheDirectResult?: (renderedBodyText: string) => boolean;
    /** Eligible for renewable monthly allowance promotion & optional background refresh. */
    readonly supportsRenewableAllowance?: boolean;
    /** Exact-mode quote verification drops unverified hits. */
    readonly requireExactQuoteMatch?: boolean;
    /** Specialist tools exposed directly in `curated` profile. */
    readonly curatedTools?: readonly string[];
    /** Per-tool or provider-wide query length/word/codePoint limits. */
    readonly queryLimits?: Readonly<Record<string, QueryLimitSpec>>;
    /** Domain filter capabilities. */
    readonly domainFilters?: {
      readonly supportsPathRules?: boolean | readonly string[];
      readonly supportsMixedIncludeExclude?: boolean | readonly string[];
    };
  };

  /** Billing / quota metadata. */
  readonly quota?: {
    /** Supports `billingAccounts` config map. */
    readonly supportsBillingAccounts?: boolean;
    /** Quota endpoint reports an account-wide balance shared by sibling keys in the same `account`. */
    readonly accountScopedBalance?: boolean;
    /** Hide legacy quota_* columns in status. */
    readonly hideLegacyQuotaColumns?: boolean;
    /** HTTP statuses from billing endpoint that must not bench the key. */
    readonly ignoreBillingAuthStatuses?: readonly number[];
  };

  /** Upstream MCP defaults (for remote_mcp / stdio_mcp providers). */
  readonly mcpPolicy?: {
    readonly defaultAllowTools?: readonly string[];
    readonly defaultDenyTools?: readonly string[];
    readonly clientHeader?: { readonly name: string; readonly prefix: string };
  };
}

export const DEFAULT_FIRECRAWL_TOOLS = [
  "firecrawl_scrape",
  "firecrawl_parse",
  "firecrawl_map",
  "firecrawl_search",
  "firecrawl_crawl",
  "firecrawl_check_crawl_status",
  "firecrawl_developer_search",
  "firecrawl_research_search_papers",
  "firecrawl_gov_search",
  "firecrawl_credit_usage",
] as const;

export const PROVIDER_DEFINITIONS: Readonly<Record<string, ProviderDefinition>> = {
  keenable: {
    id: "keenable",
    displayName: "Keenable",
    transport: "rest",
    security: {
      keyPrefixPatterns: ["keen_[A-Za-z0-9_-]{12,}"],
    },
    pool: {
      allowsEmptyKeys: true,
    },
    routing: {
      v1FetchCapable: true,
      cappedFetch: true,
      supportsRenewableAllowance: true,
      curatedTools: ["keenable_search"],
      domainFilters: {
        // site accepts single host/path prefix; exclude_domains accepts up to 1000 hosts/PSL (no path excludes)
        supportsPathRules: false,
        supportsMixedIncludeExclude: false,
      },
    },
    quota: {
      accountScopedBalance: true,
    },
  },
  exa: {
    id: "exa",
    displayName: "Exa",
    transport: "rest",
    security: {
      keyPrefixPatterns: ["exa-[A-Za-z0-9_-]{12,}"],
    },
    routing: {
      v1FetchCapable: true,
      cappedFetch: true,
      requireExactQuoteMatch: true,
      curatedTools: ["exa_search", "exa_answer", "exa_web_search_advanced_exa"],
      domainFilters: {
        supportsPathRules: ["exa_search", "exa_web_search_advanced_exa", "exa_web_search_exa"],
        supportsMixedIncludeExclude: ["exa_search", "exa_web_search_advanced_exa", "exa_web_search_exa"],
      },
    },
    quota: {
      supportsBillingAccounts: true,
      accountScopedBalance: true,
    },
  },
  tavily: {
    id: "tavily",
    displayName: "Tavily",
    transport: "rest",
    security: {
      keyPrefixPatterns: ["tvly-[A-Za-z0-9_-]{12,}"],
    },
    routing: {
      v1FetchCapable: true,
      envelopeFetchReader: "mcp_only",
      supportsRenewableAllowance: true,
      domainFilters: {
        supportsPathRules: false,
        supportsMixedIncludeExclude: ["tavily_search", "tavily_tavily_search"],
      },
    },
    quota: {
      accountScopedBalance: true,
    },
  },
  firecrawl: {
    id: "firecrawl",
    displayName: "Firecrawl",
    transport: "rest",
    security: {
      keyPrefixPatterns: ["fc-[A-Za-z0-9_-]{12,}"],
    },
    routing: {
      v1FetchCapable: true,
      envelopeFetchReader: "mcp_only",
      supportsRenewableAllowance: true,
      curatedTools: [
        "firecrawl_developer_search",
        "firecrawl_research_search_papers",
        "firecrawl_gov_search",
      ],
      queryLimits: {
        firecrawl_search: { chars: 500 },
      },
      domainFilters: {
        supportsPathRules: false,
        supportsMixedIncludeExclude: false,
      },
    },
    quota: {
      accountScopedBalance: true,
    },
    mcpPolicy: {
      defaultAllowTools: DEFAULT_FIRECRAWL_TOOLS,
    },
  },
  linkup: {
    id: "linkup",
    displayName: "Linkup",
    transport: "rest",
    routing: {
      v1FetchCapable: true,
      domainFilters: {
        supportsPathRules: false,
        supportsMixedIncludeExclude: false,
      },
    },
    quota: {
      accountScopedBalance: true,
    },
  },
  perplexity: {
    id: "perplexity",
    displayName: "Perplexity",
    transport: "rest",
    security: {
      keyPrefixPatterns: ["pplx-[A-Za-z0-9_-]{12,}"],
    },
    routing: {
      v1FetchCapable: true,
      curatedTools: ["perplexity_search"],
      domainFilters: {
        supportsPathRules: ["perplexity_search"],
        supportsMixedIncludeExclude: ["perplexity_search"],
      },
    },
  },
  parallel: {
    id: "parallel",
    displayName: "Parallel",
    transport: "rest",
    routing: {
      v1FetchCapable: true,
      cappedFetch: true,
      curatedTools: ["parallel_search"],
      domainFilters: {
        supportsPathRules: ["parallel_search"],
        supportsMixedIncludeExclude: ["parallel_search"],
      },
    },
    quota: {
      supportsBillingAccounts: true,
      accountScopedBalance: true,
    },
  },
  brave: {
    id: "brave",
    displayName: "Brave",
    transport: "rest",
    security: {
      keyPrefixPatterns: ["BSA[A-Za-z0-9_-]{16,}"],
    },
    routing: {
      nonItemTools: ["brave_llm_context"],
      curatedTools: ["brave_llm_context", "brave_answer"],
      queryLimits: {
        brave_web_search: { chars: 600, words: 75 },
        brave_llm_context: { chars: 600, words: 75 },
        brave_news_search: { chars: 400, words: 50 },
        brave_image_search: { chars: 400, words: 50 },
        brave_video_search: { chars: 400, words: 50 },
        brave: { chars: 400, words: 50 },
      },
      domainFilters: {
        supportsPathRules: true,
        supportsMixedIncludeExclude: true,
      },
    },
    quota: {
      hideLegacyQuotaColumns: true,
    },
  },
  you: {
    id: "you",
    displayName: "You.com",
    transport: "rest",
    routing: {
      v1FetchCapable: true,
      curatedTools: ["you_search", "you_answer"],
      domainFilters: {
        supportsPathRules: false,
        supportsMixedIncludeExclude: false,
      },
    },
    quota: {
      accountScopedBalance: true,
    },
  },
  octen: {
    id: "octen",
    displayName: "Octen",
    transport: "rest",
    routing: {
      v1FetchCapable: true,
      curatedTools: ["octen_broad_search", "octen_image_search"],
      queryLimits: {
        octen_search: { chars: 1000 },
        octen_news_search: { chars: 500 },
      },
      domainFilters: {
        supportsPathRules: false,
        supportsMixedIncludeExclude: false,
      },
    },
  },
  serper: {
    id: "serper",
    displayName: "Serper",
    transport: "rest",
    options: {
      allowed: ["scrapeBaseUrl"],
    },
    routing: {
      curatedTools: ["serper_scholar"],
      queryLimits: {
        serper: { chars: 2_048, words: 32 },
      },
      domainFilters: {
        supportsPathRules: true,
        supportsMixedIncludeExclude: true,
      },
    },
  },
  tinyfish: {
    id: "tinyfish",
    displayName: "TinyFish",
    transport: "rest",
    options: {
      allowed: ["searchBaseUrl", "fetchBaseUrl"],
    },
    routing: {
      v1FetchCapable: true,
    },
  },
  querit: {
    id: "querit",
    displayName: "Querit",
    transport: "rest",
    routing: {
      v1FetchCapable: true,
      domainFilters: {
        supportsPathRules: false,
        supportsMixedIncludeExclude: ["querit_search"],
      },
    },
  },
  deepseek: {
    id: "deepseek",
    displayName: "DeepSeek",
    transport: "rest",
    options: {
      allowed: ["localization"],
    },
    routing: {
      v1FetchCapable: true,
      curatedTools: ["deepseek_search"],
      queryLimits: {
        deepseek_search: { codePoints: 128 },
      },
      domainFilters: {
        supportsPathRules: ["deepseek_search"],
        supportsMixedIncludeExclude: ["deepseek_search"],
      },
    },
  },
  vercel_gateway: {
    id: "vercel_gateway",
    displayName: "Vercel AI Gateway",
    transport: "rest",
    options: {
      allowed: ["model", "reasoning", "enableParallelFast", "localization", "fallbackModels", "authMethod"],
    },
    security: {
      keyPrefixPatterns: ["vck_[A-Za-z0-9_-]{12,}"],
    },
    routing: {
      resolveIndexFamily: (toolName) => {
        if (toolName === "vercel_parallel_fast") return "parallel";
        if (toolName === "vercel_deepseek_search" || toolName === "vercel_deepseek_fetch") return "deepseek";
        return "vercel_gateway";
      },
      v1FetchCapable: true,
      curatedTools: ["vercel_deepseek_search", "vercel_parallel_fast"],
      queryLimits: {
        vercel_deepseek_search: { codePoints: 128 },
      },
      domainFilters: {
        supportsPathRules: ["vercel_parallel_fast", "vercel_deepseek_search"],
        supportsMixedIncludeExclude: ["vercel_parallel_fast", "vercel_deepseek_search"],
      },
    },
  },
  direct_markdown: {
    id: "direct_markdown",
    displayName: "Direct Markdown",
    transport: "rest",
    options: {
      allowed: ["timeoutMs", "allowedPorts"],
    },
    pool: {
      isKeylessOnly: true,
      allowsEmptyKeys: true,
    },
    routing: {
      v1FetchCapable: true,
    },
  },
  tavily_keyless: {
    id: "tavily_keyless",
    displayName: "Tavily Keyless",
    transport: "rest",
    pool: {
      isKeylessOnly: true,
      allowsEmptyKeys: true,
    },
    routing: {
      indexFamily: "tavily",
      isKeylessRouteProvider: true,
      keylessFetchTools: ["tavily_keyless_fetch"],
    },
  },
  grok: {
    id: "grok",
    displayName: "Grok",
    transport: "rest",
    options: {
      allowed: ["model", "multiAgentModel", "reasoningEffort", "systemPrompt", "customUrl", "store"],
    },
    security: {
      keyPrefixPatterns: ["xai-[A-Za-z0-9_-]{12,}"],
    },
    routing: {
      manualOnly: true,
      cacheDirectCalls: true,
      shouldCacheDirectResult: (text) => !/^\[Grok no /m.test(text),
      curatedTools: ["grok_x_search", "grok_web_x_search"],
    },
  },
  doubao: {
    id: "doubao",
    displayName: "Doubao",
    transport: "rest",
    routing: {
      manualOnly: true,
      curatedTools: ["doubao_search"],
    },
  },
  jina: {
    id: "jina",
    displayName: "Jina",
    transport: "rest",
  },
  monid: {
    id: "monid",
    displayName: "Monid",
    transport: "rest",
    options: {
      allowed: ["hushkeyCli"],
    },
    security: {
      keyPrefixPatterns: ["monid_(?:live|test)_[A-Za-z0-9_-]+"],
      requireSecretRefs: true,
      forbidCustomBaseUrl: true,
      reservedName: true,
      requireExplicitAutoEntitlement: true,
    },
    pool: {
      defaultStrategy: "drain",
      forcedStrategy: "drain",
      concurrencySafe: false,
      requiresJournal: true,
      retryOnlyStructuredKeyFaults: true,
      stopChainOnFailure: true,
      probe: {
        ownerOnly: true,
        requireExplicitSlot: true,
        allowedTools: ["monid_tinyfish_search"],
      },
    },
    routing: {
      resolveIndexFamily: (toolName) => {
        if (toolName === "monid_x_search" || toolName === "monid_youtube_search") return "sft";
        return /^monid_([a-z0-9]+)_/.exec(toolName)?.[1] ?? "monid";
      },
      allowedAutoTools: {
        search: ["monid_tinyfish_search"],
        fetch: ["monid_tinyfish_fetch"],
      },
      curatedTools: ["monid_youtube_search", "monid_x_search"],
    },
    quota: {
      ignoreBillingAuthStatuses: [402],
    },
  },
  anysearch: {
    id: "anysearch",
    displayName: "AnySearch",
    transport: "remote_mcp",
    security: {
      scrub402Body: true,
    },
    routing: {
      v1FetchCapable: true,
      curatedTools: ["anysearch_batch_search"],
    },
    mcpPolicy: {
      defaultDenyTools: ["score"],
      clientHeader: { name: "X-Anysearch-Client", prefix: "search-toolkit/" },
    },
  },
  parallel_mcp: {
    id: "parallel_mcp",
    displayName: "Parallel MCP",
    transport: "remote_mcp",
    routing: {
      indexFamily: "parallel",
      envelopeFetchReader: true,
      isKeylessRouteProvider: true,
      keylessFetchTools: ["parallel_mcp_web_fetch"],
    },
  },
  you_mcp: {
    id: "you_mcp",
    displayName: "You.com MCP",
    transport: "remote_mcp",
    routing: {
      indexFamily: "you",
      envelopeFetchReader: true,
      isKeylessRouteProvider: true,
      keylessFetchTools: ["you_mcp_you_extract"],
    },
  },
  firecrawl_mcp: {
    id: "firecrawl_mcp",
    displayName: "Firecrawl MCP",
    transport: "remote_mcp",
    routing: {
      indexFamily: "firecrawl",
      envelopeFetchReader: true,
      isKeylessRouteProvider: true,
      keylessFetchTools: ["firecrawl_mcp_firecrawl_scrape"],
    },
  },
};

/** Resolve the ProviderDefinition for a provider name + optional config (handling aliased REST providers). */
export function providerDefinitionFor(name: string, config?: ProviderConfig): ProviderDefinition | undefined {
  if (config?.integration.kind === "rest") {
    return PROVIDER_DEFINITIONS[config.integration.adapter] ?? PROVIDER_DEFINITIONS[name];
  }
  return PROVIDER_DEFINITIONS[name];
}

export function isEnvelopeFetchReader(name: string, config?: ProviderConfig): boolean {
  const flag = providerDefinitionFor(name, config)?.routing?.envelopeFetchReader;
  if (flag === true) return true;
  if (flag === "mcp_only") return config?.integration.kind !== "rest";
  return false;
}

export const DERIVED_CONSUMED_OPTIONS: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  Object.values(PROVIDER_DEFINITIONS)
    .filter((def) => def.options?.allowed.length)
    .map((def) => [def.id, def.options!.allowed]),
);

export const DERIVED_V1_FETCH_CAPABLE: ReadonlySet<string> = new Set(
  Object.values(PROVIDER_DEFINITIONS)
    .filter((def) => def.routing?.v1FetchCapable)
    .map((def) => def.id),
);

export const DERIVED_CAPPED_FETCH_PROVIDERS: ReadonlySet<string> = new Set(
  Object.values(PROVIDER_DEFINITIONS)
    .filter((def) => def.routing?.cappedFetch)
    .map((def) => def.id),
);

export const DERIVED_KEYLESS_PROVIDER_NAMES: readonly string[] = Object.values(PROVIDER_DEFINITIONS)
  .filter((def) => def.routing?.isKeylessRouteProvider)
  .map((def) => def.id);

export const DERIVED_KEYLESS_FETCH_PROBES: ReadonlySet<string> = new Set(
  Object.values(PROVIDER_DEFINITIONS).flatMap((def) => def.routing?.keylessFetchTools ?? []),
);

export const DERIVED_NON_ITEM_TOOLS: ReadonlySet<string> = new Set(
  Object.values(PROVIDER_DEFINITIONS).flatMap((def) => def.routing?.nonItemTools ?? []),
);

export const DERIVED_CACHED_DIRECT_PROVIDERS: ReadonlySet<string> = new Set(
  Object.values(PROVIDER_DEFINITIONS)
    .filter((def) => def.routing?.cacheDirectCalls)
    .map((def) => def.id),
);

export const DERIVED_KEY_PREFIX_PATTERNS: readonly string[] = [
  "sk-[A-Za-z0-9_-]{12,}",
  ...Object.values(PROVIDER_DEFINITIONS).flatMap((def) => def.security?.keyPrefixPatterns ?? []),
];
