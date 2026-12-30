import type { KeylessPolicy } from "./config.js";
import { PROVIDER_DEFINITIONS, type QueryLimitSpec } from "./providers/definitions.js";
import {
  toBraveCountry,
  toBraveSearchLang,
  type AutoCandidate,
  type AutoFreshness,
  type AutoMode,
  type AutoQuality,
  type ChineseScript,
  type LangProfile,
} from "./routes.js";

export interface ExplicitLanguage {
  raw: string;
  normalized: string;
  base: string;
  script?: ChineseScript;
  region?: string;
}

export interface SearchCandidateDiagnostics {
  droppedByQueryLimit: Array<{
    name: string;
    provider: string;
    queryLength: number;
    limit?: QueryLimitSpec;
  }>;
  queryTooLong: boolean;
}

export interface NormalizedSearchIntent {
  query: string;
  mode: AutoMode;
  quality: AutoQuality;
  limit: number;
  requested: number;
  basePriceRequested: number;
  langProfile: LangProfile;
  explicitLanguage?: ExplicitLanguage | undefined;
  script: ChineseScript | undefined;
  zh: boolean;
  zhRegion: "CN" | "TW" | "HK";
  comparison: boolean;
  includeDomains: string[];
  excludeDomains: string[];
  includeHosts: string[];
  excludeHostsOnly: string[];
  hasDomains: boolean;
  domainFree: boolean;
  hasPathInclude: boolean;
  hasPathExclude: boolean;
  hasPathRules: boolean;
  hasMixedPathRules: boolean;
  freshness: AutoFreshness | undefined;
  publishedSince: string | undefined;
  windowSeconds: number | undefined;
  maxCharsPerResult: number | undefined;
  braveTokens: number;
  quoted: string[];
  keyless: ReadonlySet<string> | undefined;
  keylessPolicy: KeylessPolicy;
}

export interface SearchToolSpec {
  readonly name: string;
  readonly provider: string;
  readonly eligible?: (intent: NormalizedSearchIntent) => boolean;
  readonly buildArgs: (intent: NormalizedSearchIntent) => Record<string, unknown> | undefined;
  readonly isPeer?: (intent: NormalizedSearchIntent) => boolean;
  readonly tierGroup?: (intent: NormalizedSearchIntent) => string;
}

export interface FetchToolSpec {
  readonly name: string;
  readonly provider: string;
  readonly nativeBatch?: boolean;
  readonly buildSingleArgs: (url: string, quality: AutoQuality, maxChars: number) => Record<string, unknown>;
  readonly buildBatchArgs?: (urls: string[], quality: AutoQuality, maxChars: number) => Record<string, unknown>;
  readonly isPeer?: (quality: AutoQuality) => boolean;
}

function queryWithSiteOperators(query: string, include: string[], exclude: string[]): string {
  const parts = [query];
  if (include.length === 1) parts.push(`site:${include[0]}`);
  else if (include.length > 1) parts.push(`(${include.map((domain) => `site:${domain}`).join(" OR ")})`);
  for (const domain of exclude) parts.push(`-site:${domain}`);
  return parts.join(" ");
}

function deepseekOperatorQuery(query: string, include: string[], exclude: string[], publishedSince?: string): string {
  const parts = [queryWithSiteOperators(query, include, exclude)];
  if (publishedSince) parts.push(`after:${publishedSince}`);
  return parts.join(" ").trim();
}

function braveLangFor(intent: NormalizedSearchIntent): Record<string, unknown> {
  if (intent.script === "zh-hant") return { searchLang: "zh-hant", country: intent.zhRegion };
  if (intent.script === "zh-hans") return { searchLang: "zh-hans", country: intent.zhRegion };
  if (intent.explicitLanguage) {
    const searchLang = toBraveSearchLang(intent.explicitLanguage);
    const country = toBraveCountry(intent.explicitLanguage.region);
    return {
      ...(searchLang ? { searchLang } : {}),
      ...(country ? { country } : {}),
    };
  }
  return {};
}

function serperLangFor(intent: NormalizedSearchIntent): Record<string, unknown> {
  if (intent.script === "zh-hant") return { gl: intent.zhRegion.toLowerCase(), hl: intent.zhRegion === "HK" ? "zh-hk" : "zh-tw" };
  if (intent.script === "zh-hans") return { gl: intent.zhRegion.toLowerCase(), hl: "zh-cn" };
  if (intent.explicitLanguage) {
    return {
      hl: intent.explicitLanguage.base,
      ...(intent.explicitLanguage.region ? { gl: intent.explicitLanguage.region.toLowerCase() } : {}),
    };
  }
  return {};
}

function youLangFor(intent: NormalizedSearchIntent): Record<string, unknown> {
  if (intent.script === "zh-hant") return { language: "zh-hant", country: intent.zhRegion };
  if (intent.script === "zh-hans") return { language: "zh-hans", country: intent.zhRegion };
  if (intent.explicitLanguage) {
    return {
      language: intent.explicitLanguage.normalized,
      ...(intent.explicitLanguage.region ? { country: intent.explicitLanguage.region } : {}),
    };
  }
  return {};
}

function tavilyLangFor(intent: NormalizedSearchIntent): Record<string, unknown> {
  if (intent.script === "zh-hant") return { language: "zh-tw" };
  if (intent.script === "zh-hans") return { language: "zh-cn" };
  if (intent.explicitLanguage) return { language: intent.explicitLanguage.base };
  return {};
}

function isoLanguageFor(intent: NormalizedSearchIntent): string | undefined {
  if (intent.zh) return "zh";
  const base = intent.explicitLanguage?.base;
  return base && /^[a-z]{2}$/.test(base) ? base : undefined;
}

function braveFreshnessFor(f: AutoFreshness | undefined): string | undefined {
  return f ? { day: "pd", week: "pw", month: "pm", year: "py" }[f] : undefined;
}

function serperFreshnessFor(f: AutoFreshness | undefined): string | undefined {
  return f ? { day: "qdr:d", week: "qdr:w", month: "qdr:m", year: "qdr:y" }[f] : undefined;
}

function effectiveQueryForLimit(name: string, args: Record<string, unknown>): string {
  const query = String(args.query ?? "");
  if (name !== "deepseek_search" && name !== "vercel_deepseek_search") return query;
  const languages = Array.isArray(args.languages)
    ? (args.languages as unknown[]).map((lang) => String(lang).toLowerCase())
    : [];
  return languages.length ? `${query} lang:${languages.join(",")}`.trim() : query;
}

export function queryLimitFor(name: string): QueryLimitSpec | undefined {
  const providerPrefix = name.split("_")[0] ?? "";
  let limit: QueryLimitSpec | undefined;
  for (const def of Object.values(PROVIDER_DEFINITIONS)) {
    const limits = def.routing?.queryLimits;
    if (!limits) continue;
    if (limits[name]) { limit = limits[name]; break; }
    if (!limit && limits[providerPrefix]) limit = limits[providerPrefix];
  }
  return limit;
}

export function fitsQueryLimit(name: string, query: string): boolean {
  const limit = queryLimitFor(name);
  if (!limit) return true;
  if (limit.codePoints !== undefined && Array.from(query).length > limit.codePoints) return false;
  if (limit.chars !== undefined && query.length > limit.chars) return false;
  if (limit.words !== undefined && query.trim().split(/\s+/).length > limit.words) return false;
  return true;
}

export function supportsPathDomainRules(name: string): boolean {
  for (const def of Object.values(PROVIDER_DEFINITIONS)) {
    const rules = def.routing?.domainFilters?.supportsPathRules;
    if (rules === true && (name === def.id || name.startsWith(`${def.id}_`))) return true;
    if (Array.isArray(rules) && rules.includes(name)) return true;
  }
  return false;
}

export function supportsMixedIncludeExclude(name: string): boolean {
  for (const def of Object.values(PROVIDER_DEFINITIONS)) {
    const rules = def.routing?.domainFilters?.supportsMixedIncludeExclude;
    if (rules === true && (name === def.id || name.startsWith(`${def.id}_`))) return true;
    if (Array.isArray(rules) && rules.includes(name)) return true;
  }
  return false;
}

function parallelModeFor(intent: NormalizedSearchIntent): string {
  if (intent.mode === "context") return intent.quality === "max" ? "advanced" : "basic";
  return intent.quality === "max" ? "advanced" : "fast";
}

function exaCodeDomains(intent: NormalizedSearchIntent): string[] | undefined {
  if (intent.includeDomains.length) return intent.includeDomains;
  if (intent.excludeHostsOnly.includes("github.com")) return undefined;
  return ["github.com"];
}

function defaultSearchTierGroup(intent: NormalizedSearchIntent): string {
  if (intent.quality === "max") return `search:${intent.mode}:max`;
  return `search:${intent.mode}:balanced`;
}

/**
 * Declarative catalog of every automatic search tool and how it maps a NormalizedSearchIntent to native wire args.
 * Domain filter and query limit capabilities live solely in PROVIDER_DEFINITIONS (single source of truth).
 */
export const SEARCH_TOOL_SPECS: Readonly<Record<string, SearchToolSpec>> = {
  keenable_search: {
    name: "keenable_search",
    provider: "keenable",
    eligible: (intent) => intent.includeDomains.length <= 1,
    isPeer: (intent) => intent.quality === "balanced"
      && ((intent.mode === "general" && !intent.comparison && !intent.zh && !intent.freshness) || intent.mode === "current")
      && intent.includeDomains.length <= 1
      && !intent.hasPathRules,
    buildArgs: (intent) => {
      const mode = intent.mode === "current" ? "realtime" : "pro";
      const snippetMaxLength = intent.maxCharsPerResult !== undefined
        ? Math.min(10_000, Math.max(180, intent.maxCharsPerResult))
        : intent.quality === "max" ? 2_400 : 1_000;
      const args: Record<string, unknown> = {
        query: intent.query,
        limit: intent.requested,
        mode,
        snippetMaxLength,
      };
      if (intent.includeDomains.length === 1) args.site = intent.includeDomains[0];
      if (intent.excludeHostsOnly.length) args.excludeDomains = intent.excludeHostsOnly;
      if (intent.publishedSince) args.publishedAfter = intent.publishedSince;
      return args;
    },
  },
  exa_search: {
    name: "exa_search",
    provider: "exa",
    eligible: (intent) => {
      if (intent.mode === "exact") return !intent.zh && intent.quoted.length > 0;
      if (intent.mode === "general" && intent.zh && intent.quality !== "max") return false;
      return intent.mode !== "context";
    },
    buildArgs: (intent) => {
      const isMax = intent.quality === "max";
      const type = (intent.mode === "exact" || isMax) ? "auto" : "lite";
      const args: Record<string, unknown> = {
        query: intent.query,
        limit: intent.basePriceRequested,
        type,
      };
      if (intent.mode === "code") {
        const codeDomains = exaCodeDomains(intent);
        if (codeDomains) args.includeDomains = codeDomains;
      } else if (intent.includeDomains.length) {
        args.includeDomains = intent.includeDomains;
      }
      if (intent.excludeDomains.length) args.excludeDomains = intent.excludeDomains;
      if (intent.publishedSince) args.startPublishedDate = intent.publishedSince;
      if (intent.mode === "current") {
        args.category = "news";
      } else if (intent.mode === "scholar" && !args.includeDomains) {
        args.category = "publication";
      }
      if (type !== "lite") {
        if (intent.mode === "exact") {
          args.highlights = true;
          args.maxCharacters = 6_500;
        } else if (isMax && intent.mode === "general") {
          args.highlights = true;
        }
        if (intent.maxCharsPerResult !== undefined && args.maxCharacters === undefined) {
          args.maxCharacters = intent.maxCharsPerResult;
        }
      }
      return args;
    },
  },
  exa_web_search_advanced_exa: {
    name: "exa_web_search_advanced_exa",
    provider: "exa",
    eligible: (intent) => {
      if (intent.mode === "exact") return !intent.zh && intent.quoted.length > 0;
      if (intent.mode === "general" && intent.zh && intent.quality !== "max") return false;
      if (intent.mode === "scholar" && intent.quality === "max" && !intent.publishedSince) return false;
      return intent.mode !== "context";
    },
    buildArgs: (intent) => {
      const isMax = intent.quality === "max";
      const type = (intent.mode === "exact" || isMax) ? "auto" : "lite";
      const args: Record<string, unknown> = {
        query: intent.query,
        numResults: intent.basePriceRequested,
        type,
      };
      if (intent.mode === "code") {
        const codeDomains = exaCodeDomains(intent);
        if (codeDomains) args.includeDomains = codeDomains;
      } else if (intent.includeDomains.length) {
        args.includeDomains = intent.includeDomains;
      }
      if (intent.excludeDomains.length) args.excludeDomains = intent.excludeDomains;
      if (intent.publishedSince) args.startPublishedDate = intent.publishedSince;
      if (intent.mode === "current") args.category = "news";
      else if (intent.mode === "scholar" && !args.includeDomains) args.category = "publication";
      if (intent.mode === "exact") {
        args.enableHighlights = true;
        args.textMaxCharacters = 6_500;
      } else if (isMax && intent.mode === "general") {
        args.enableHighlights = true;
      }
      if (type !== "lite" && intent.maxCharsPerResult !== undefined) {
        args.contextMaxCharacters = intent.maxCharsPerResult * intent.limit;
      }
      return args;
    },
  },
  exa_web_search_exa: {
    name: "exa_web_search_exa",
    provider: "exa",
    eligible: (intent) => intent.mode === "scholar" && intent.quality === "max" && !intent.publishedSince,
    buildArgs: (intent) => ({
      query: intent.hasDomains ? queryWithSiteOperators(intent.query, intent.includeDomains, intent.excludeDomains) : intent.query,
      numResults: intent.basePriceRequested,
      objective: `Research papers, preprints, and scholarly reviews about: ${intent.query}`,
    }),
  },
  parallel_search: {
    name: "parallel_search",
    provider: "parallel",
    buildArgs: (intent) => {
      const args: Record<string, unknown> = {
        query: intent.query,
        maxResults: intent.basePriceRequested,
        mode: parallelModeFor(intent),
      };
      if (intent.includeDomains.length) args.includeDomains = intent.includeDomains;
      if (intent.excludeDomains.length) args.excludeDomains = intent.excludeDomains;
      if (intent.publishedSince && intent.mode !== "current") args.afterDate = intent.publishedSince;
      if (intent.maxCharsPerResult !== undefined) args.maxCharsPerResult = intent.maxCharsPerResult;
      return args;
    },
  },
  perplexity_search: {
    name: "perplexity_search",
    provider: "perplexity",
    buildArgs: (intent) => {
      const lang = isoLanguageFor(intent);
      const args: Record<string, unknown> = {
        query: intent.query,
        limit: intent.basePriceRequested,
        searchType: intent.quality === "max" || intent.mode === "context" ? "web" : "fast",
      };
      if (intent.includeDomains.length) args.includeDomains = intent.includeDomains;
      if (intent.excludeDomains.length) args.excludeDomains = intent.excludeDomains;
      if (intent.freshness) args.recency = intent.freshness;
      if (lang) args.languages = [lang];
      if (intent.maxCharsPerResult !== undefined) {
        args.maxTokensPerPage = Math.max(256, Math.round(intent.maxCharsPerResult / 4));
      }
      return args;
    },
  },
  octen_search: {
    name: "octen_search",
    provider: "octen",
    eligible: (intent) => {
      if (intent.mode === "official" && intent.quality !== "max") return false;
      if (intent.mode === "exact" || intent.mode === "context" || intent.mode === "current" || intent.mode === "code") return false;
      if ([...intent.includeHosts, ...intent.excludeHostsOnly].some((host) => host.length > 60)) return false;
      return true;
    },
    buildArgs: (intent) => {
      const lang = isoLanguageFor(intent);
      const args: Record<string, unknown> = {
        query: intent.query,
        limit: intent.requested,
        resultType: "dynamic",
        highlightMaxTokens: intent.quality === "max" ? 600 : 300,
      };
      if (lang && (intent.explicitLanguage || intent.mode === "general" || intent.mode === "official")) {
        args.language = [lang];
      }
      if (intent.includeHosts.length) args.includeDomains = intent.includeHosts;
      if (intent.excludeHostsOnly.length) args.excludeDomains = intent.excludeHostsOnly;
      if (intent.freshness) args.freshness = intent.freshness;
      return args;
    },
  },
  octen_news_search: {
    name: "octen_news_search",
    provider: "octen",
    eligible: (intent) => intent.mode === "current"
      && ![...intent.includeHosts, ...intent.excludeHostsOnly].some((host) => host.length > 60),
    buildArgs: (intent) => {
      const lang = isoLanguageFor(intent);
      const args: Record<string, unknown> = {
        query: intent.query,
        limit: intent.requested,
        ...(intent.freshness ? { freshness: intent.freshness } : {}),
        ...(lang ? { language: [lang] } : {}),
      };
      if (intent.includeHosts.length) args.includeDomains = intent.includeHosts;
      if (intent.excludeHostsOnly.length) args.excludeDomains = intent.excludeHostsOnly;
      return args;
    },
  },
  brave_web_search: {
    name: "brave_web_search",
    provider: "brave",
    eligible: (intent) => intent.mode !== "current" && intent.mode !== "context" && intent.mode !== "scholar",
    isPeer: (intent) => intent.quality === "balanced"
      && intent.mode === "general"
      && !intent.comparison
      && !intent.zh
      && !intent.freshness
      && intent.domainFree,
    buildArgs: (intent) => ({
      query: intent.hasDomains ? queryWithSiteOperators(intent.query, intent.includeDomains, intent.excludeDomains) : intent.query,
      limit: intent.requested,
      ...(intent.zh || intent.explicitLanguage || intent.mode === "code" ? braveLangFor(intent) : {}),
      ...(intent.quality === "max" ? { extraSnippets: true } : {}),
      ...(intent.freshness ? { freshness: braveFreshnessFor(intent.freshness) } : {}),
    }),
  },
  brave_news_search: {
    name: "brave_news_search",
    provider: "brave",
    eligible: (intent) => intent.mode === "current",
    buildArgs: (intent) => ({
      query: intent.hasDomains ? queryWithSiteOperators(intent.query, intent.includeDomains, intent.excludeDomains) : intent.query,
      limit: intent.requested,
      ...(intent.freshness ? { freshness: braveFreshnessFor(intent.freshness) } : {}),
      ...braveLangFor(intent),
      ...(intent.quality === "max" ? { extraSnippets: true } : {}),
    }),
  },
  brave_llm_context: {
    name: "brave_llm_context",
    provider: "brave",
    eligible: (intent) => intent.mode === "context",
    buildArgs: (intent) => ({
      query: intent.hasDomains ? queryWithSiteOperators(intent.query, intent.includeDomains, intent.excludeDomains) : intent.query,
      count: 20,
      maximumNumberOfTokens: intent.braveTokens,
      ...braveLangFor(intent),
      ...(intent.freshness ? { freshness: braveFreshnessFor(intent.freshness) } : {}),
    }),
  },
  serper_search: {
    name: "serper_search",
    provider: "serper",
    eligible: (intent) => intent.mode !== "current" && intent.mode !== "context" && intent.mode !== "scholar",
    buildArgs: (intent) => ({
      query: intent.hasDomains ? queryWithSiteOperators(intent.query, intent.includeDomains, intent.excludeDomains) : intent.query,
      limit: intent.basePriceRequested,
      ...(intent.zh || intent.explicitLanguage || intent.mode === "code" ? serperLangFor(intent) : {}),
      ...(intent.freshness ? { tbs: serperFreshnessFor(intent.freshness) } : {}),
    }),
  },
  serper_news: {
    name: "serper_news",
    provider: "serper",
    eligible: (intent) => intent.mode === "current",
    buildArgs: (intent) => ({
      query: intent.hasDomains ? queryWithSiteOperators(intent.query, intent.includeDomains, intent.excludeDomains) : intent.query,
      limit: intent.basePriceRequested,
      ...(intent.freshness ? { tbs: serperFreshnessFor(intent.freshness) } : {}),
      ...serperLangFor(intent),
    }),
  },
  serper_scholar: {
    name: "serper_scholar",
    provider: "serper",
    // Google Scholar through Serper does not support tbs/date-window filtering.
    eligible: (intent) => intent.mode === "scholar" && !intent.freshness,
    buildArgs: (intent) => ({
      query: intent.hasDomains ? queryWithSiteOperators(intent.query, intent.includeDomains, intent.excludeDomains) : intent.query,
      limit: intent.basePriceRequested,
      ...serperLangFor(intent),
    }),
  },
  you_search: {
    name: "you_search",
    provider: "you",
    eligible: (intent) => !(intent.mode === "official" && intent.zh) && intent.mode !== "code",
    buildArgs: (intent) => {
      const contentLevel = intent.mode === "context" || intent.quality === "max" ? "highlights" : "snippets";
      const knowledge = intent.quality === "max" && intent.mode !== "exact" ? { knowledgeMode: "pro" } : {};
      const args: Record<string, unknown> = {
        query: intent.query,
        limit: intent.requested,
        ...youLangFor(intent),
        contentLevel,
        ...knowledge,
      };
      if (intent.includeHosts.length) args.includeDomains = intent.includeHosts;
      if (intent.excludeHostsOnly.length) args.excludeDomains = intent.excludeHostsOnly;
      if (intent.mode === "current") {
        if (intent.freshness) args.freshness = intent.freshness;
        args.preferNews = true;
      } else if (intent.freshness) {
        args.freshness = intent.freshness;
      }
      return args;
    },
  },
  tavily_search: {
    name: "tavily_search",
    provider: "tavily",
    eligible: (intent) => {
      if (intent.mode === "exact" && intent.zh) return false;
      if (intent.mode === "official" || intent.mode === "scholar") return false;
      return true;
    },
    isPeer: (intent) => intent.quality === "balanced"
      && (intent.mode === "code" || intent.mode === "current")
      && intent.domainFree,
    buildArgs: (intent) => {
      const searchDepth = intent.quality === "max" ? "advanced" : "basic";
      const args: Record<string, unknown> = {
        query: intent.query,
        limit: intent.requested,
        searchDepth,
      };
      if (intent.includeHosts.length) args.includeDomains = intent.includeHosts;
      if (intent.excludeHostsOnly.length) args.excludeDomains = intent.excludeHostsOnly;
      if (intent.mode === "exact") args.exactMatch = true;
      if (intent.mode === "current") {
        args.topic = "news";
        if (intent.freshness) args.timeRange = intent.freshness;
        Object.assign(args, tavilyLangFor(intent));
      } else {
        if (intent.freshness) args.timeRange = intent.freshness;
        if (intent.mode === "general" || intent.explicitLanguage) Object.assign(args, tavilyLangFor(intent));
      }
      return args;
    },
  },
  tavily_tavily_search: {
    name: "tavily_tavily_search",
    provider: "tavily",
    eligible: (intent) => {
      if (intent.mode === "exact" && intent.zh) return false;
      if (intent.mode === "official" || intent.mode === "scholar") return false;
      return true;
    },
    isPeer: (intent) => intent.quality === "balanced"
      && (intent.mode === "code" || intent.mode === "current")
      && intent.domainFree,
    buildArgs: (intent) => {
      const searchDepth = intent.quality === "max" ? "advanced" : "basic";
      const args: Record<string, unknown> = {
        query: intent.query,
        max_results: intent.requested,
        search_depth: searchDepth,
      };
      if (intent.includeHosts.length) args.include_domains = intent.includeHosts;
      if (intent.excludeHostsOnly.length) args.exclude_domains = intent.excludeHostsOnly;
      if (intent.mode === "exact") args.exact_match = true;
      if (intent.mode === "current") {
        args.topic = "news";
        if (intent.freshness) args.time_range = intent.freshness;
        // Remote MCP Tavily rejects `language`; only send language on native REST `tavily_search`.
      } else if (intent.freshness) {
        args.time_range = intent.freshness;
      }
      return args;
    },
  },
  firecrawl_research_search_papers: {
    name: "firecrawl_research_search_papers",
    provider: "firecrawl",
    eligible: (intent) => intent.mode === "scholar" && intent.domainFree,
    buildArgs: (intent) => ({
      query: intent.query,
      limit: intent.requested,
      ...(intent.publishedSince ? { from: intent.publishedSince } : {}),
    }),
  },
  firecrawl_developer_search: {
    name: "firecrawl_developer_search",
    provider: "firecrawl",
    eligible: (intent) => intent.mode === "code" && intent.domainFree && !intent.freshness,
    buildArgs: (intent) => ({
      query: intent.query,
      limit: intent.basePriceRequested,
    }),
  },
  firecrawl_search: {
    name: "firecrawl_search",
    provider: "firecrawl",
    eligible: (intent) => intent.mode === "general" || intent.mode === "current" || intent.mode === "official",
    buildArgs: (intent) => {
      const args: Record<string, unknown> = {
        query: intent.query,
        limit: intent.basePriceRequested,
        lane: "instant",
        highlights: intent.maxCharsPerResult !== undefined
          ? { maxCharacters: Math.max(100, Math.min(20_000, intent.maxCharsPerResult)) }
          : true,
      };
      if (intent.mode === "current") args.sources = ["news"];
      if (intent.freshness) args.tbs = serperFreshnessFor(intent.freshness);
      if (intent.includeHosts.length) args.includeDomains = intent.includeHosts;
      else if (intent.excludeHostsOnly.length) args.excludeDomains = intent.excludeHostsOnly;
      return args;
    },
  },
  linkup_search: {
    name: "linkup_search",
    provider: "linkup",
    eligible: (intent) => intent.mode === "general" || intent.mode === "official" || intent.mode === "current" || intent.mode === "exact",
    buildArgs: (intent) => {
      const args: Record<string, unknown> = {
        query: intent.query,
        depth: intent.quality === "max" ? "standard" : "fast",
        outputType: "searchResults",
        limit: Math.min(intent.requested, 20),
      };
      if (intent.publishedSince) args.fromDate = intent.publishedSince;
      if (intent.includeHosts.length) args.includeDomains = intent.includeHosts;
      else if (intent.excludeHostsOnly.length) args.excludeDomains = intent.excludeHostsOnly;
      if (intent.maxCharsPerResult !== undefined) {
        args.maxTokensPerSnippet = Math.max(50, Math.round(intent.maxCharsPerResult / 4));
      }
      return args;
    },
  },
  deepseek_search: {
    name: "deepseek_search",
    provider: "deepseek",
    eligible: (intent) => intent.mode !== "scholar",
    buildArgs: (intent) => {
      const lang = isoLanguageFor(intent);
      return {
        query: deepseekOperatorQuery(intent.query, intent.includeDomains, intent.excludeDomains, intent.publishedSince),
        limit: intent.requested,
        ...(intent.quality === "max" ? { needContent: true } : {}),
        ...(lang ? { languages: [lang] } : {}),
      };
    },
  },
  vercel_deepseek_search: {
    name: "vercel_deepseek_search",
    provider: "vercel_gateway",
    eligible: (intent) => intent.mode !== "scholar",
    buildArgs: (intent) => {
      const lang = isoLanguageFor(intent);
      return {
        query: deepseekOperatorQuery(intent.query, intent.includeDomains, intent.excludeDomains, intent.publishedSince),
        limit: intent.requested,
        ...(intent.quality === "max" ? { needContent: true } : {}),
        ...(lang ? { languages: [lang] } : {}),
      };
    },
  },
  querit_search: {
    name: "querit_search",
    provider: "querit",
    eligible: (intent) => intent.mode === "general" || intent.mode === "code",
    buildArgs: (intent) => {
      const args: Record<string, unknown> = {
        query: intent.query,
        limit: intent.requested,
        ...(intent.mode === "code" ? { vertical: "code" } : {}),
        ...(intent.quality === "max" ? { highlights: true } : {}),
      };
      if (intent.includeHosts.length) args.sitesInclude = intent.includeHosts;
      if (intent.excludeHostsOnly.length) args.sitesExclude = intent.excludeHostsOnly;
      if (intent.freshness) args.timeRange = intent.freshness;
      return args;
    },
  },
  vercel_parallel_fast: {
    name: "vercel_parallel_fast",
    provider: "vercel_gateway",
    eligible: (intent) => intent.mode === "general" || (intent.mode === "official" && !intent.zh) || intent.mode === "scholar" || intent.mode === "code",
    buildArgs: (intent) => {
      const args: Record<string, unknown> = {
        query: intent.query,
        maxResults: intent.basePriceRequested,
      };
      if (intent.includeDomains.length) args.includeDomains = intent.includeDomains;
      if (intent.excludeDomains.length) args.excludeDomains = intent.excludeDomains;
      if (intent.publishedSince) args.afterDate = intent.publishedSince;
      if (intent.maxCharsPerResult !== undefined) args.maxCharsTotal = intent.maxCharsPerResult * intent.limit;
      return args;
    },
  },
  tinyfish_search: {
    name: "tinyfish_search",
    provider: "tinyfish",
    eligible: (intent) => intent.domainFree && intent.limit <= 10 && intent.query.length <= 400
      && intent.mode !== "context" && intent.mode !== "code"
      && !(intent.mode === "scholar" && intent.freshness),
    buildArgs: (intent) => {
      const lang = isoLanguageFor(intent);
      return {
        query: intent.query,
        limit: intent.limit,
        ...(lang ? { language: lang } : {}),
        ...(intent.mode === "current" ? { domainType: "news" } : intent.mode === "scholar" ? { domainType: "research_paper" } : {}),
        ...(intent.freshness ? { recencyMinutes: intent.windowSeconds! / 60 } : {}),
      };
    },
  },
  monid_tinyfish_search: {
    name: "monid_tinyfish_search",
    provider: "monid",
    eligible: (intent) => intent.domainFree && intent.limit <= 10 && intent.query.length <= 400
      && intent.mode !== "context" && intent.mode !== "code"
      && !(intent.mode === "scholar" && intent.freshness),
    buildArgs: (intent) => {
      const lang = isoLanguageFor(intent);
      return {
        query: intent.query,
        limit: intent.limit,
        ...(lang ? { language: lang } : {}),
        ...(intent.mode === "current" ? { domainType: "news" } : intent.mode === "scholar" ? { domainType: "research_paper" } : {}),
        ...(intent.freshness ? { recencyMinutes: intent.windowSeconds! / 60 } : {}),
      };
    },
  },
};

/**
 * Single declarative priority table for every search mode / language / quality combination.
 * Native REST tools precede legacy MCP equivalents; `configuredRoutes()` selects whichever is registered.
 */
export function selectSearchOrder(intent: NormalizedSearchIntent): string[] {
  switch (intent.mode) {
    case "exact":
      return intent.zh
        ? [
            "brave_web_search", "you_search", "serper_search", "keenable_search", "parallel_search",
            "perplexity_search", "linkup_search", "deepseek_search", "vercel_deepseek_search",
            "tinyfish_search", "monid_tinyfish_search",
          ]
        : [
            "brave_web_search", "you_search", "serper_search", "keenable_search", "parallel_search",
            "exa_search", "exa_web_search_advanced_exa", "perplexity_search",
            "tavily_search", "tavily_tavily_search", "linkup_search",
            "deepseek_search", "vercel_deepseek_search", "tinyfish_search", "monid_tinyfish_search",
          ];
    case "context":
      return intent.quality === "max"
        ? [
            "parallel_search", "brave_llm_context", "keenable_search", "perplexity_search",
            "you_search", "tavily_search", "tavily_tavily_search",
            "deepseek_search", "vercel_deepseek_search",
          ]
        : [
            "brave_llm_context", "keenable_search", "parallel_search", "perplexity_search",
            "you_search", "tavily_search", "tavily_tavily_search",
            "deepseek_search", "vercel_deepseek_search",
          ];
    case "current":
      return intent.zh
        ? [
            "exa_search", "exa_web_search_advanced_exa", "keenable_search", "you_search",
            "octen_news_search", "perplexity_search", "serper_news", "brave_news_search",
            "tavily_search", "tavily_tavily_search", "firecrawl_search", "linkup_search",
            "deepseek_search", "vercel_deepseek_search", "tinyfish_search", "monid_tinyfish_search",
          ]
        : [
            "you_search", "keenable_search", "exa_search", "exa_web_search_advanced_exa",
            "octen_news_search", "perplexity_search", "serper_news", "brave_news_search",
            "tavily_search", "tavily_tavily_search", "firecrawl_search", "linkup_search",
            "deepseek_search", "vercel_deepseek_search", "tinyfish_search", "monid_tinyfish_search",
          ];
    case "official":
      return intent.zh
        ? [
            "exa_search", "exa_web_search_advanced_exa", "keenable_search", "parallel_search",
            "brave_web_search", "serper_search", "perplexity_search",
            "deepseek_search", "vercel_deepseek_search", "octen_search", "firecrawl_search", "linkup_search",
            "tinyfish_search", "monid_tinyfish_search",
          ]
        : [
            "exa_search", "exa_web_search_advanced_exa", "keenable_search", "parallel_search",
            "brave_web_search", "perplexity_search", "serper_search", "you_search",
            "octen_search", "firecrawl_search", "linkup_search",
            "deepseek_search", "vercel_deepseek_search", "vercel_parallel_fast",
            "tinyfish_search", "monid_tinyfish_search",
          ];
    case "scholar":
      return intent.freshness
        ? [
            "exa_search", "exa_web_search_advanced_exa", "keenable_search", "parallel_search",
            "octen_search", "firecrawl_research_search_papers", "perplexity_search",
            "you_search", "vercel_parallel_fast",
          ]
        : [
            "parallel_search", "octen_search", "firecrawl_research_search_papers", "serper_scholar",
            "keenable_search", "exa_search", "exa_web_search_advanced_exa", "exa_web_search_exa",
            "perplexity_search", "you_search", "vercel_parallel_fast",
            "tinyfish_search", "monid_tinyfish_search",
          ];
    case "code":
      return [
        "parallel_search", "firecrawl_developer_search", "brave_web_search", "keenable_search",
        "exa_search", "exa_web_search_advanced_exa", "tavily_search", "tavily_tavily_search",
        "perplexity_search", "serper_search", "querit_search",
        "deepseek_search", "vercel_deepseek_search", "vercel_parallel_fast",
      ];
    default: // general
      if (intent.comparison) {
        return [
          "octen_search", "keenable_search", "exa_search", "exa_web_search_advanced_exa", "parallel_search",
          "perplexity_search", "brave_web_search", "serper_search", "you_search",
          "tavily_search", "tavily_tavily_search", "firecrawl_search", "linkup_search",
          "deepseek_search", "vercel_deepseek_search", "querit_search", "vercel_parallel_fast",
          "tinyfish_search", "monid_tinyfish_search",
        ];
      }
      if (intent.zh) {
        return [
          "brave_web_search", "octen_search", "keenable_search", "serper_search",
          "exa_search", "exa_web_search_advanced_exa", "perplexity_search",
          "deepseek_search", "vercel_deepseek_search", "you_search", "parallel_search",
          "vercel_parallel_fast", "tavily_search", "tavily_tavily_search", "firecrawl_search", "linkup_search",
          "querit_search", "tinyfish_search", "monid_tinyfish_search",
        ];
      }
      return intent.quality === "max"
        ? [
            "exa_search", "exa_web_search_advanced_exa", "keenable_search", "parallel_search",
            "octen_search", "brave_web_search", "perplexity_search", "serper_search", "you_search",
            "tavily_search", "tavily_tavily_search", "firecrawl_search", "linkup_search",
            "deepseek_search", "vercel_deepseek_search", "querit_search", "vercel_parallel_fast",
            "tinyfish_search", "monid_tinyfish_search",
          ]
        : [
            "keenable_search", "parallel_search", "octen_search", "brave_web_search",
            "exa_search", "exa_web_search_advanced_exa", "perplexity_search", "serper_search", "you_search",
            "tavily_search", "tavily_tavily_search", "firecrawl_search", "linkup_search",
            "deepseek_search", "vercel_deepseek_search", "querit_search", "vercel_parallel_fast",
            "tinyfish_search", "monid_tinyfish_search",
          ];
  }
}

export function createSearchCandidateDiagnostics(): SearchCandidateDiagnostics {
  return { droppedByQueryLimit: [], queryTooLong: false };
}

export function buildSearchCandidates(
  intent: NormalizedSearchIntent,
  diagnostics?: SearchCandidateDiagnostics,
): AutoCandidate[] {
  const order = selectSearchOrder(intent);
  const built: AutoCandidate[] = [];
  for (const name of order) {
    const spec = SEARCH_TOOL_SPECS[name];
    if (!spec) continue;
    if (spec.eligible && !spec.eligible(intent)) continue;
    const nativeArguments = spec.buildArgs(intent);
    if (!nativeArguments) continue;
    const effectiveQuery = effectiveQueryForLimit(name, nativeArguments);
    if (!fitsQueryLimit(name, effectiveQuery)) {
      if (diagnostics) {
        const limit = queryLimitFor(name);
        diagnostics.droppedByQueryLimit.push({
          name,
          provider: spec.provider,
          queryLength: effectiveQuery.length,
          ...(limit ? { limit } : {}),
        });
      }
      continue;
    }
    const candidate: AutoCandidate = {
      name,
      nativeArguments,
      tierGroup: spec.tierGroup?.(intent) ?? defaultSearchTierGroup(intent),
    };
    if (spec.isPeer?.(intent)) {
      candidate.peer = true;
    }
    built.push(candidate);
  }
  if (diagnostics) {
    diagnostics.queryTooLong = built.length === 0 && diagnostics.droppedByQueryLimit.length > 0;
  }
  return built;
}

/** Declarative catalog of fetch readers for fetch_auto (single & native multi-URL batch). */
export const FETCH_TOOL_SPECS: Readonly<Record<string, FetchToolSpec>> = {
  direct_markdown_fetch: {
    name: "direct_markdown_fetch",
    provider: "direct_markdown",
    buildSingleArgs: (url) => ({ url }),
  },
  keenable_fetch: {
    name: "keenable_fetch",
    provider: "keenable",
    nativeBatch: true,
    buildSingleArgs: (url, quality, maxChars) => ({
      urls: [url],
      maxChars,
      ...(quality === "max" ? { maxAgeHours: 0 } : {}),
    }),
    buildBatchArgs: (urls, quality, maxChars) => ({
      urls,
      maxChars,
      ...(quality === "max" ? { maxAgeHours: 0 } : {}),
    }),
    isPeer: (quality) => quality === "balanced",
  },
  parallel_extract: {
    name: "parallel_extract",
    provider: "parallel",
    nativeBatch: true,
    buildSingleArgs: (url, quality, maxChars) => ({
      urls: [url],
      fullContent: true,
      maxCharsPerResult: maxChars,
      ...(quality === "max" ? { mode: "advanced" } : {}),
    }),
    buildBatchArgs: (urls, quality, maxChars) => ({
      urls,
      fullContent: true,
      maxCharsPerResult: maxChars,
      ...(quality === "max" ? { mode: "advanced" } : {}),
    }),
  },
  you_contents: {
    name: "you_contents",
    provider: "you",
    nativeBatch: true,
    buildSingleArgs: (url) => ({
      urls: [url],
      formats: ["markdown"],
      ...(/\.pdf(?:[?#]|$)/i.test(url) ? { parseEffort: "lite" } : {}),
    }),
    buildBatchArgs: (urls) => ({
      urls,
      formats: ["markdown"],
      ...(urls.some((u) => /\.pdf(?:[?#]|$)/i.test(u)) ? { parseEffort: "lite" } : {}),
    }),
  },
  firecrawl_scrape: {
    name: "firecrawl_scrape",
    provider: "firecrawl",
    buildSingleArgs: (url) => ({ url, formats: ["markdown"], onlyMainContent: true }),
    isPeer: (quality) => quality === "balanced",
  },
  firecrawl_firecrawl_scrape: {
    name: "firecrawl_firecrawl_scrape",
    provider: "firecrawl",
    buildSingleArgs: (url) => ({ url, formats: ["markdown"], onlyMainContent: true }),
    isPeer: (quality) => quality === "balanced",
  },
  exa_contents: {
    name: "exa_contents",
    provider: "exa",
    nativeBatch: true,
    buildSingleArgs: (url, _quality, maxChars) => ({ urls: [url], maxCharacters: maxChars }),
    buildBatchArgs: (urls, _quality, maxChars) => ({ urls, maxCharacters: maxChars }),
  },
  exa_web_fetch_exa: {
    name: "exa_web_fetch_exa",
    provider: "exa",
    buildSingleArgs: (url, _quality, maxChars) => ({ urls: [url], maxCharacters: maxChars }),
  },
  perplexity_context: {
    name: "perplexity_context",
    provider: "perplexity",
    nativeBatch: true,
    buildSingleArgs: (url) => ({ urls: [url], formats: ["markdown"] }),
    buildBatchArgs: (urls) => ({ urls, formats: ["markdown"] }),
  },
  octen_extract: {
    name: "octen_extract",
    provider: "octen",
    nativeBatch: true,
    buildSingleArgs: (url, quality) => ({ urls: [url], ...(quality === "max" ? { mode: "auto" } : {}) }),
    buildBatchArgs: (urls, quality) => ({ urls, ...(quality === "max" ? { mode: "auto" } : {}) }),
  },
  tinyfish_fetch: {
    name: "tinyfish_fetch",
    provider: "tinyfish",
    nativeBatch: true,
    buildSingleArgs: (url) => ({ urls: [url], format: "markdown" }),
    buildBatchArgs: (urls) => ({ urls, format: "markdown" }),
  },
  tavily_extract: {
    name: "tavily_extract",
    provider: "tavily",
    nativeBatch: true,
    buildSingleArgs: (url, quality) => ({
      urls: [url],
      extractDepth: quality === "max" ? "advanced" : "basic",
      format: "markdown",
    }),
    buildBatchArgs: (urls, quality) => ({
      urls,
      extractDepth: quality === "max" ? "advanced" : "basic",
      format: "markdown",
    }),
  },
  tavily_tavily_extract: {
    name: "tavily_tavily_extract",
    provider: "tavily",
    buildSingleArgs: (url, quality) => ({
      urls: [url],
      extract_depth: quality === "max" ? "advanced" : "basic",
      format: "markdown",
    }),
  },
  deepseek_fetch: {
    name: "deepseek_fetch",
    provider: "deepseek",
    buildSingleArgs: (url) => ({ url }),
  },
  vercel_deepseek_fetch: {
    name: "vercel_deepseek_fetch",
    provider: "vercel_gateway",
    buildSingleArgs: (url) => ({ url }),
  },
  linkup_fetch: {
    name: "linkup_fetch",
    provider: "linkup",
    buildSingleArgs: (url, quality) => ({
      url,
      ...(quality === "max" ? { renderJs: true, mode: "pro" } : {}),
    }),
  },
  linkup_linkup_fetch: {
    name: "linkup_linkup_fetch",
    provider: "linkup",
    buildSingleArgs: (url, quality) => ({
      url,
      ...(quality === "max" ? { renderJs: true, mode: "pro" } : {}),
    }),
  },
  querit_contents: {
    name: "querit_contents",
    provider: "querit",
    nativeBatch: true,
    buildSingleArgs: (url) => ({ urls: [url], format: "markdown" }),
    buildBatchArgs: (urls) => ({ urls, format: "markdown" }),
  },
  anysearch_extract: {
    name: "anysearch_extract",
    provider: "anysearch",
    buildSingleArgs: (url) => ({ url }),
  },
  monid_tinyfish_fetch: {
    name: "monid_tinyfish_fetch",
    provider: "monid",
    buildSingleArgs: (url) => ({ url }),
  },
  parallel_mcp_web_fetch: {
    name: "parallel_mcp_web_fetch",
    provider: "parallel_mcp",
    buildSingleArgs: (url) => ({ urls: [url], full_content: true }),
  },
  firecrawl_mcp_firecrawl_scrape: {
    name: "firecrawl_mcp_firecrawl_scrape",
    provider: "firecrawl_mcp",
    buildSingleArgs: (url) => ({ url, formats: ["markdown"], onlyMainContent: true }),
  },
  tavily_keyless_fetch: {
    name: "tavily_keyless_fetch",
    provider: "tavily_keyless",
    buildSingleArgs: (url) => ({ url }),
  },
  you_mcp_you_extract: {
    name: "you_mcp_you_extract",
    provider: "you_mcp",
    buildSingleArgs: (url) => ({ url }),
  },
};

const KEYLESS_FETCH_TOOL_SET = new Set([
  "parallel_mcp_web_fetch",
  "firecrawl_mcp_firecrawl_scrape",
  "tavily_keyless_fetch",
  "you_mcp_you_extract",
]);

export function selectFetchOrder(
  quality: AutoQuality,
  keyless: ReadonlySet<string> | undefined,
  keylessPolicy: KeylessPolicy,
): string[] {
  const keylessList = [
    ...(keyless?.has("parallel_mcp") ? ["parallel_mcp_web_fetch"] : []),
    ...(keyless?.has("firecrawl_mcp") ? ["firecrawl_mcp_firecrawl_scrape"] : []),
    ...(keyless?.has("tavily_keyless") ? ["tavily_keyless_fetch"] : []),
    ...(keyless?.has("you_mcp") ? ["you_mcp_you_extract"] : []),
  ];
  if (quality === "max") {
    return [
      "direct_markdown_fetch",
      "firecrawl_scrape", "firecrawl_firecrawl_scrape",
      "parallel_extract",
      "tinyfish_fetch",
      "keenable_fetch",
      "you_contents",
      "octen_extract",
      "linkup_fetch", "linkup_linkup_fetch",
      "exa_contents", "exa_web_fetch_exa",
      "perplexity_context",
      "tavily_extract", "tavily_tavily_extract",
      "deepseek_fetch", "vercel_deepseek_fetch",
      "querit_contents", "anysearch_extract", "monid_tinyfish_fetch",
    ];
  }
  if (keylessPolicy === "prefer") {
    return [
      "direct_markdown_fetch",
      ...keylessList,
      "keenable_fetch",
      "parallel_extract",
      "you_contents",
      "monid_tinyfish_fetch",
      "exa_contents", "exa_web_fetch_exa",
      "perplexity_context",
      "deepseek_fetch", "vercel_deepseek_fetch",
      "tavily_extract", "tavily_tavily_extract",
      "tinyfish_fetch", "octen_extract",
      "firecrawl_scrape", "firecrawl_firecrawl_scrape",
      "linkup_fetch", "linkup_linkup_fetch",
      "querit_contents", "anysearch_extract",
    ];
  }
  if (keylessPolicy === "fallback") {
    return [
      "direct_markdown_fetch",
      "keenable_fetch",
      "parallel_extract",
      "you_contents",
      "firecrawl_scrape", "firecrawl_firecrawl_scrape",
      "exa_contents", "exa_web_fetch_exa",
      "perplexity_context",
      "octen_extract", "tinyfish_fetch",
      "tavily_extract", "tavily_tavily_extract",
      "deepseek_fetch", "vercel_deepseek_fetch",
      "linkup_fetch", "linkup_linkup_fetch",
      "querit_contents", "anysearch_extract", "monid_tinyfish_fetch",
      ...keylessList,
    ];
  }
  // standard
  return [
    "direct_markdown_fetch",
    "keenable_fetch",
    "parallel_extract",
    "you_contents",
    "firecrawl_scrape", "firecrawl_firecrawl_scrape",
    "exa_contents", "exa_web_fetch_exa",
    "perplexity_context",
    ...(keyless?.has("parallel_mcp") ? ["parallel_mcp_web_fetch"] : []),
    ...(keyless?.has("firecrawl_mcp") ? ["firecrawl_mcp_firecrawl_scrape"] : []),
    "octen_extract", "tinyfish_fetch",
    "tavily_extract", "tavily_tavily_extract",
    "deepseek_fetch", "vercel_deepseek_fetch",
    ...(keyless?.has("tavily_keyless") ? ["tavily_keyless_fetch"] : []),
    ...(keyless?.has("you_mcp") ? ["you_mcp_you_extract"] : []),
    "linkup_fetch", "linkup_linkup_fetch",
    "querit_contents", "anysearch_extract", "monid_tinyfish_fetch",
  ];
}

export function buildFetchCandidates(
  quality: AutoQuality,
  url: string,
  maxChars: number,
  keyless: ReadonlySet<string> | undefined,
  keylessPolicy: KeylessPolicy,
): AutoCandidate[] {
  const order = selectFetchOrder(quality, keyless, keylessPolicy);
  const hasPrependedKeyless = quality === "balanced" && keylessPolicy === "prefer"
    && order.some((name) => KEYLESS_FETCH_TOOL_SET.has(name));
  const candidates: AutoCandidate[] = [];
  for (const name of order) {
    const spec = FETCH_TOOL_SPECS[name];
    if (!spec) continue;
    const isKeyless = KEYLESS_FETCH_TOOL_SET.has(name) || name === "direct_markdown_fetch";
    const candidate: AutoCandidate = {
      name,
      nativeArguments: spec.buildSingleArgs(url, quality, maxChars),
      tierGroup: isKeyless ? "keyless" : `fetch:${quality}`,
      ...(spec.nativeBatch && spec.buildBatchArgs
        ? {
            nativeBatch: true,
            batchArguments: (urls: string[]) => spec.buildBatchArgs!(urls, quality, maxChars),
          }
        : {}),
      ...(!hasPrependedKeyless && spec.isPeer?.(quality) ? { peer: true } : {}),
    };
    candidates.push(candidate);
  }
  return candidates;
}
