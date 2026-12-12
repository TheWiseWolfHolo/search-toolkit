import type { Tool } from "@modelcontextprotocol/sdk/types.js";

export type AuthConfig =
  | { kind: "header"; name: string }
  | { kind: "bearer" }
  | { kind: "query"; name: string }
  | { kind: "none" };

export type IntegrationConfig =
  | {
      kind: "remote_mcp";
      url: string;
      auth: AuthConfig;
      headers?: Record<string, string>;
      /** Per-call RPC timeout in ms (defaults to 30000 for search/fetch, 120000 for long jobs). */
      timeoutMs?: number;
      /** Close idle remote MCP transports after this many ms (default 600000; 0 disables). */
      idleTimeoutMs?: number;
    }
  | {
      kind: "stdio_mcp";
      command: string;
      args: string[];
      envKey: string;
      env?: Record<string, string>;
      /** Per-call RPC timeout in ms (defaults to 30000 for search/fetch, 120000 for long jobs). */
      timeoutMs?: number;
      /** Close idle stdio child processes after this many ms (default 600000; 0 disables). */
      idleTimeoutMs?: number;
    }
  | {
      kind: "rest";
      adapter:
        | "querit"
        | "serper"
        | "tavily_keyless"
        | "doubao"
        | "jina"
        | "tinyfish"
        | "brave"
        | "you"
        | "parallel"
        | "grok"
        | "octen"
        | "deepseek"
        | "vercel_gateway"
        | "direct_markdown";
      baseUrl?: string;
      timeoutMs?: number;
    };

/** What a provider may be chosen for without being named explicitly. An empty list means manual use only. */
export type AutoCapability = "search" | "images" | "fetch";

/** How a provider's key pool is walked. */
export type KeyStrategy = "round_robin" | "sticky" | "drain";

/** The subscription plan a key belongs to, when the operator has said so. */
export type KeyTier = "free" | "paid";

/** Per-slot annotations; `keys` stays a plain string list so every consumer keeps working. */
export interface KeyMeta {
  tier?: KeyTier;
  label?: string;
  /** Only these tools (upstream or exposed names) may use this key. */
  allowTools?: string[];
  /** These tools never use this key. */
  denyTools?: string[];
}

export interface ProviderConfig {
  enabled: boolean;
  auto: AutoCapability[];
  keys: string[];
  /** Original secret reference (`env:VAR` / `file:PATH`) per slot, kept so migrations never inline resolved secrets. */
  keyRefs?: Array<string | undefined>;
  /** Same length as `keys` when any slot is annotated. */
  keyMeta?: KeyMeta[];
  /** round_robin (default) spreads load; sticky stays on one key until it fails; drain uses keys in order. */
  strategy?: KeyStrategy;
  /** Tier for slots that do not name one. */
  defaultTier?: KeyTier;
  /** Tools that only paid-tier keys may call. */
  paidTools?: string[];
  /** Account-level billing credentials are separate from the pool's search keys. */
  billingAccounts?: Record<string, string>;
  billingBaseDir?: string;
  integration: IntegrationConfig;
  toolPolicy?: {
    allow?: string[];
    deny?: string[];
    /** Replace the exposed description of a tool, keyed by its upstream name. */
    descriptions?: Record<string, string>;
  };
  options?: Record<string, unknown>;
}

export type ToolkitProfile = "full" | "curated" | "lean";

export type RoutingPreset = "economy" | "balanced" | "quality" | "thorough";

export interface RoutingConfig {
  /** High-level routing posture: economy, balanced (default), quality, or thorough. */
  preset?: RoutingPreset;
  /** Default quality for search_auto when the caller omits `quality`. */
  defaultSearchQuality?: "balanced" | "max";
  /** Default quality for fetch_auto when the caller omits `quality`. */
  defaultFetchQuality?: "balanced" | "max";
  /** Default crossCheck behavior for non-context search_auto when the caller omits `crossCheck`. */
  autoCrossCheck?: boolean;
  /** Speculatively launch a distinct-index backup search after this many ms (0 disables). */
  searchHedgeMs?: number;
  /** Speculatively launch a backup fetch reader after this many ms (0 disables). */
  fetchHedgeMs?: number;
}

export interface ShapingConfig {
  /** Longest exposed tool description; 0 keeps upstream text untouched. */
  maxDescriptionChars?: number;
  /** Longest description on a single input parameter; 0 keeps them untouched. */
  maxParamDescriptionChars?: number;
}

/** Short-lived reuse of unified-tool results. Seconds; 0 turns that kind off. */
export interface CacheConfig {
  enabled?: boolean;
  searchTtlSeconds?: number;
  newsTtlSeconds?: number;
  fetchTtlSeconds?: number;
  maxEntries?: number;
  maxTotalBytes?: number;
}

export type QuotaUnit = "credits" | "USD" | "cents" | "CNY";

export interface MonthlyRequestQuota {
  limit: number;
  remaining: number | null;
  resetsAt?: number;
}

export interface ToolkitConfig {
  version: 2;
  statePath: string;
  profile?: ToolkitProfile;
  routing?: RoutingConfig;
  shaping?: ShapingConfig;
  cache?: CacheConfig;
  providers: Record<string, ProviderConfig>;
}

export interface KeySelection {
  probeUntil?: number;
  provider: string;
  slot: number;
  key: string;
  masked: string;
  fingerprint: string;
}

export interface CallOptions {
  /** Run on this key slot only, healthy or not (rotation probes). */
  slot?: number;
  /** Permit selecting 402-exhausted slots while still blocking 401/403/429 benched slots ($0 promo tools). */
  allowExhausted?: boolean;
  /** Abort signal propagated from MCP client cancellation or caller timeouts. */
  signal?: AbortSignal;
}

export interface CallToolOptions {
  profile?: ToolkitProfile;
  /** Optional per-caller routing preset override (e.g. from an HTTP token policy). */
  routingPreset?: RoutingPreset;
  allowTool?: (tool: Tool) => boolean;
  assertEffectiveArguments?: (toolName: string, effectiveArgs: Record<string, unknown>) => void;
  /** Whether the caller has owner-level access (e.g. live quota refresh). Defaults to true for local stdio/CLI. */
  isOwner?: boolean;
  /** Abort signal propagated from MCP client cancellation (`notifications/cancelled`). */
  signal?: AbortSignal;
}

export interface ToolBinding {
  exposed: Tool;
  provider: string;
  upstreamName: string;
  call(arguments_: Record<string, unknown>, options?: CallOptions): Promise<unknown>;
}

export interface SearchItem {
  title: string;
  url: string;
  text: string;
  /** Best one-based position in the normalized provider response, before filtering. */
  sourceRank?: number;
  /** Scope checks apply to returned metadata and excerpts only. */
  quoteMatch?: "matched" | "unverified";
  dateWindow?: "within" | "outside" | "unknown";
  /** Publication or crawl date as the provider reports it (ISO date when available). */
  date?: string;
}

export interface ImageSearchItem extends SearchItem {
  imageUrl: string;
  thumbnailUrl?: string;
  width?: number;
  height?: number;
  thumbnailWidth?: number;
  thumbnailHeight?: number;
  source?: string;
  domain?: string;
  position?: number;
}
