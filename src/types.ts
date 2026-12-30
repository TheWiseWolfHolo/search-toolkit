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
      adapter: import("./rest/adapter-names.js").RestAdapterName;
      baseUrl?: string;
      timeoutMs?: number;
    };

/** What a provider may be chosen for without being named explicitly. An empty list means manual use only. */
export type AutoCapability = "search" | "images" | "fetch";

/** How a provider's key pool is walked. */
export type KeyStrategy = "round_robin" | "sticky" | "drain";

/** The subscription plan a key belongs to, when the operator has said so. */
export type KeyTier = "free" | "paid";

export type HushkeyResolutionMode = "auto" | "mcp" | "env";

export interface SecretsConfig {
  /** Absolute path to HushKey's installed MCP CLI entry point (or env SEARCH_TOOLKIT_HUSHKEY_CLI). */
  hushkeyCli?: string;
  /** Loopback-only HTTP MCP URL for a shared HushKey daemon or McpHub route (or env SEARCH_TOOLKIT_HUSHKEY_URL). */
  hushkeyUrl?: string;
  /** Absolute path (or ~/...) to a local UTF-8 Bearer token file for `hushkeyUrl` (or env SEARCH_TOOLKIT_HUSHKEY_TOKEN_FILE). */
  hushkeyTokenFile?: string;
  /** Optional fallback when `hushkeyUrl` cannot connect ("none" default; "stdio" falls back to `hushkeyCli` on connection refusal). */
  hushkeyFallback?: "none" | "stdio";
  /** How `hushkey:<NAME>` refs are resolved: "auto" (env then batched MCP), "mcp" (always batched MCP), or "env" (launcher env only). */
  hushkeyMode?: HushkeyResolutionMode;
  /** Timeout in ms for one batched HushKey MCP resolution (1000-120000, default 90000). */
  hushkeyTimeoutMs?: number;
}

/** Per-slot annotations; `keys` stays a plain string list so every consumer keeps working. */
export interface KeyMeta {
  tier?: KeyTier;
  label?: string;
  /** Optional org/account/workspace identifier shared by keys on the same billing account. */
  account?: string;
  /** Whether this slot has recurring renewable credits (false avoids daily retry probes on spent prepaid keys under drain). */
  renewable?: boolean;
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

export type AllowancePolicy = "off" | "balanced" | "aggressive";

export type ToolkitLifecycle = "daemon" | "oneshot";

export interface RoutingConfig {
  /** Refresh an eligible plan's included credits on demand, at most twice a day per slot. */
  refreshAllowances?: boolean;
  /** How renewable included monthly allowances influence routing within peer tiers ("off", "balanced", or "aggressive"). */
  allowancePolicy?: AllowancePolicy;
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

export type QuotaReportScope = "key" | "account";

export interface PassiveBalanceReport {
  /** Observed remaining balance in `unit` (never synthesized from estimates). */
  remaining: number;
  unit: QuotaUnit;
  /** Optional plan/period capacity in the same unit. */
  planLimit?: number | undefined;
  /** Optional epoch ms when the balance/period resets. */
  resetsAt?: number | undefined;
  /** "account" updates all keys sharing selection.account; default "key". */
  scope?: QuotaReportScope | undefined;
  /** When false, remaining <= 0 records balance without benching the key (default true). */
  exhaustOnZero?: boolean | undefined;
  /** Keep existing exhausted status even when remaining > 0 (default false). */
  preserveStatusOnPositive?: boolean | undefined;
  /** Epoch ms when observed (defaults to call start time for monotonic ordering). */
  observedAt?: number | undefined;
}

export interface PassiveAllowanceReport {
  /** Observed remaining recurring included allowance (never wallet top-ups or PAYGO headroom). */
  remaining: number;
  /** Full recurring cycle capacity (> 0). */
  capacity: number;
  /** Unit for unit-aware threshold checks (defaults to "credits"). */
  unit?: QuotaUnit | "requests" | undefined;
  /** Optional epoch ms when the recurring allowance renews. */
  renewsAt?: number | undefined;
  /** Defaults to "account" when selection.account is set, else "key". */
  scope?: QuotaReportScope | undefined;
  /** Epoch ms when observed (defaults to call start time). */
  observedAt?: number | undefined;
}

export type FetchCoverageKind = "full" | "prefix" | "excerpt" | "unknown";

export interface NormalizedFetchPage {
  url: string;
  finalUrl?: string | undefined;
  title?: string | undefined;
  date?: string | undefined;
  text: string;
  links?: string[] | undefined;
  truncated?: boolean | undefined;
  /** True when the reader returned only search/extract excerpts rather than the full page body. */
  excerptOnly?: boolean | undefined;
  /** Unified coverage classification shared by single-URL and batch paths. */
  coverage?: FetchCoverageKind | undefined;
}

export interface NormalizedFetchPageError {
  url: string;
  error: string;
  status?: number | undefined;
  /** True when the failure came from the upstream provider/API (e.g. 429/401/5xx) rather than the target website. */
  providerFault?: boolean | undefined;
  /** True when this URL must stop immediately without failing over to another reader. */
  terminal?: boolean | undefined;
  /** Optional structured upstream error code (e.g. invalid_url, plan_limit, policy_block). */
  code?: string | undefined;
  /** Optional retry delay hint in ms. */
  retryAfterMs?: number | undefined;
  /** Discriminated error source for unified single & batch dispatch decisions. */
  scope?: "target" | "provider" | "policy" | "request" | undefined;
}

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
  secrets?: SecretsConfig;
  providers: Record<string, ProviderConfig>;
}

export interface KeySelection {
  healthVersion?: number;
  probeUntil?: number;
  provider: string;
  slot: number;
  key: string;
  masked: string;
  fingerprint: string;
  /** Propagated from config.keyMeta[slot].account when configured (owner-only). */
  account?: string;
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
  /** Stable principal identifier (e.g. HTTP token hash prefix or "local") for cursor and cache isolation. */
  principalScope?: string;
  /** Digest of caller policy/restrictions for cross-request cursor authorization checks. */
  policyDigest?: string;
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
  /** Original same-hit passages, kept separate from rendered text. */
  highlights?: string[];
  /** Best one-based position in the normalized provider response, before filtering. */
  sourceRank?: number;
  /** Scope checks apply to returned metadata and excerpts only. */
  quoteMatch?: "matched" | "unverified";
  dateWindow?: "within" | "outside" | "unknown";
  /** Publication or crawl date as the provider reports it (ISO date when available). */
  date?: string;
  /** Author / creator name when supplied by the upstream index (papers, blogs, posts). */
  author?: string;
  /** Publisher or site display name when supplied by the upstream index. */
  siteName?: string;
  /** Upstream relevance score when supplied. */
  score?: number;
  /** Upstream authority score when supplied. */
  authority?: number;
  /** Optional separate summary when requested alongside text/highlights. */
  summary?: string;
  /** Optional related/extracted links returned with the search hit. */
  links?: string[];
  /** Optional content type hint (e.g. "pdf"). */
  contentType?: string;
}

export type ActionableErrorCode =
  | "INVALID_ARGUMENT"
  | "CONFIG_ERROR"
  | "RATE_LIMITED"
  | "POOL_EXHAUSTED"
  | "QUOTA_EXHAUSTED"
  | "TARGET_BLOCKED"
  | "POLICY_BLOCKED"
  | "AUTH_OR_SECRET_ERROR"
  | "UPSTREAM_ERROR";

export interface ActionableErrorPayload {
  code: ActionableErrorCode;
  retryable: boolean;
  retryAfterSec?: number | undefined;
  httpStatus?: number | undefined;
  message: string;
  next: string;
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
