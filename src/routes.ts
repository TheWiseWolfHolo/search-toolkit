import type { KeylessPolicy } from "./config.js";
import {
  buildFetchCandidates, buildSearchCandidates, fitsQueryLimit, supportsMixedIncludeExclude,
  supportsPathDomainRules, type NormalizedSearchIntent,
} from "./route-registry.js";
import { cleanDomains } from "./url-utils.js";

export { cleanDomains } from "./url-utils.js";

export type AutoMode = "general" | "exact" | "current" | "official" | "context" | "scholar" | "code";
export type AutoQuality = "balanced" | "max";
export type AutoFreshness = "day" | "week" | "month" | "year";
export const WINDOW_SECONDS: Record<AutoFreshness, number> = {
  day: 86_400, week: 604_800, month: 2_592_000, year: 31_536_000,
};
export type ChineseScript = "zh-hans" | "zh-hant";

export interface AutoCandidate {
  name: string;
  nativeArguments?: Record<string, unknown>;
  /** True when the tool accepts multiple URLs in one request and returns canonical batchPages/batchErrors. */
  nativeBatch?: boolean;
  /** Build tool arguments for a multi-URL batch request. */
  batchArguments?: (urls: string[]) => Record<string, unknown>;
  /** Only peers in this retrieval task may move up on fresh allowance data. */
  peer?: boolean;
  promotedByAllowance?: boolean;
}

export function inferMode(query: string): AutoMode {
  if (quotedPhrases(query).length || /\b(?:ERR_[A-Z0-9_]+|SQLITE_[A-Z0-9_]+|[A-Z]+Error:|0x[0-9a-fA-F]{8})\b/.test(query)) return "exact";
  if (/\b(?:arxiv|doi:|preprints?)\b|论文|文献综述/i.test(query)) return "scholar";
  if (/\b(?:github\.com\/|github repo|pull request)\b|源代码|源码仓库/i.test(query)) return "code";
  if (/\b(?:breaking news|latest news|today.s news)\b|今日新闻|最新消息|最新报道/i.test(query)) return "current";
  if (/\bofficial (?:docs|documentation|website)\b|官方文档|官方网站|官网/i.test(query)) return "official";
  return "general";
}

export function autoMode(value: unknown): AutoMode {
  return value === "exact" || value === "current" || value === "official" || value === "context" || value === "scholar" || value === "code"
    ? value
    : "general";
}

function autoFreshness(value: unknown): AutoFreshness {
  return value === "day" || value === "month" || value === "year" ? value : "week";
}

function explicitFreshness(value: unknown): AutoFreshness | undefined {
  return value === "day" || value === "week" || value === "month" || value === "year" ? value : undefined;
}

/** Native domain filters take hosts; a path prefix there would match nothing. */
function hostsOf(domains: string[]): string[] {
  return [...new Set(domains.map((domain) => domain.replace(/\/.*$/, "")))];
}

/** Host-only exclusions: never strip a path prefix from excludeDomains into a whole-host exclusion. */
function hostOnlyExcludesOf(domains: string[]): string[] {
  return [...new Set(domains.filter((domain) => !domain.includes("/")))];
}

function normalizeSearchIntent(
  mode: AutoMode,
  quality: AutoQuality,
  args: Record<string, unknown>,
  keyless: ReadonlySet<string> | undefined,
  keylessPolicy: KeylessPolicy,
): NormalizedSearchIntent {
  const query = String(args.query ?? "").trim();
  const limit = Number(args.limit ?? 6);
  const requested = Math.min(limit + 2, 20);
  const basePriceRequested = limit <= 10 ? Math.min(requested, 10) : requested;
  const includeDomains = cleanDomains(args.includeDomains);
  const excludeDomains = cleanDomains(args.excludeDomains);
  const includeHosts = hostsOf(includeDomains);
  const excludeHostsOnly = hostOnlyExcludesOf(excludeDomains);
  const hasDomains = includeDomains.length > 0 || excludeDomains.length > 0;
  const freshness = mode === "current" ? autoFreshness(args.freshness) : explicitFreshness(args.freshness);
  const windowSeconds = freshness ? WINDOW_SECONDS[freshness] : undefined;
  const publishedSince = windowSeconds ? new Date(Date.now() - windowSeconds * 1000).toISOString().slice(0, 10) : undefined;
  const script = chineseScript(query);
  const zh = script !== undefined;
  const zhRegion: "CN" | "TW" | "HK" = script === "zh-hant" ? (isHongKongQuery(query) ? "HK" : "TW") : "CN";
  const maxCharsPerResult = typeof args.maxCharsPerResult === "number" && args.maxCharsPerResult > 0
    ? Math.round(args.maxCharsPerResult)
    : undefined;
  const braveTokens = typeof args.maximumNumberOfTokens === "number"
    ? args.maximumNumberOfTokens
    : (quality === "max" ? 8192 : 4096);
  const hasPathExclude = excludeDomains.some((domain) => domain.includes("/"));
  const hasMixedPathRules = includeDomains.length > 0 && excludeDomains.length > 0 && (
    hasPathExclude || includeDomains.some((domain) => domain.includes("/"))
  );
  return {
    query,
    mode,
    quality,
    limit,
    requested,
    basePriceRequested,
    script,
    zh,
    zhRegion,
    comparison: /\b(?:vs\.?|versus|comparison|compare)\b|比较|对比|区别/i.test(query),
    includeDomains,
    excludeDomains,
    includeHosts,
    excludeHostsOnly,
    hasDomains,
    domainFree: !hasDomains,
    hasPathExclude,
    hasMixedPathRules,
    freshness,
    publishedSince,
    windowSeconds,
    maxCharsPerResult,
    braveTokens,
    quoted: quotedPhrases(query),
    keyless,
    keylessPolicy,
  };
}

export function autoCandidates(
  mode: AutoMode,
  quality: AutoQuality,
  args: Record<string, unknown> = {},
  keyless?: ReadonlySet<string>,
  keylessPolicy: KeylessPolicy = "standard",
): AutoCandidate[] {
  const intent = normalizeSearchIntent(mode, quality, args, keyless, keylessPolicy);
  const filtered = buildSearchCandidates(intent);

  const words = intent.query.split(/\s+/);
  const noFilters = !args.freshness && intent.domainFree && intent.limit <= 10;
  const standardKeylessMatch = mode === "general" && quality === "balanced" && noFilters
    && intent.query.length <= 200 && words.length >= 3 && words.length <= 6
    && /^[\p{L}\p{N} ._+-]+$/u.test(intent.query) && !intent.zh;
  const broadKeylessMatch = mode === "general" && noFilters && intent.query.length > 0 && intent.query.length <= 400;

  if (keyless?.size) {
    if (keylessPolicy === "prefer" && quality === "balanced" && broadKeylessMatch) {
      const additions: AutoCandidate[] = [];
      if (!intent.zh && keyless.has("parallel_mcp")) {
        additions.push({ name: "parallel_mcp_web_search", nativeArguments: { objective: intent.query, search_queries: [intent.query] } });
      }
      if (keyless.has("tavily_keyless")) {
        additions.push({ name: "tavily_keyless_search", nativeArguments: { query: intent.query, limit: Math.min(intent.limit + 2, 10) } });
      }
      if (keyless.has("you_mcp")) {
        additions.push({ name: "you_mcp_you_search", nativeArguments: { query: intent.query, count: Math.min(intent.limit + 2, 10) } });
      }
      filtered.unshift(...additions);
    } else if (keylessPolicy === "fallback" && broadKeylessMatch) {
      if (!intent.zh && keyless.has("parallel_mcp")) {
        filtered.push({ name: "parallel_mcp_web_search", nativeArguments: { objective: intent.query, search_queries: [intent.query] } });
      }
      if (keyless.has("you_mcp")) {
        filtered.push({ name: "you_mcp_you_search", nativeArguments: { query: intent.query, count: Math.min(intent.limit + 2, 10) } });
      }
      if (keyless.has("tavily_keyless")) {
        filtered.push({ name: "tavily_keyless_search", nativeArguments: { query: intent.query, limit: Math.min(intent.limit + 2, 10) } });
      }
    } else if (keylessPolicy === "standard" && standardKeylessMatch) {
      if (keyless.has("parallel_mcp")) {
        filtered.unshift({ name: "parallel_mcp_web_search", nativeArguments: { objective: intent.query, search_queries: [intent.query] } });
      }
      const youIndex = filtered.findIndex(({ name }) => name === "you_search");
      if (youIndex >= 0 && keyless.has("you_mcp")) {
        filtered.splice(youIndex + 1, 0, {
          name: "you_mcp_you_search",
          nativeArguments: { query: intent.query, count: Math.min(intent.limit + 2, 10) },
        });
      }
      const tavilyIndex = filtered.findIndex(({ name }) => name === "tavily_search" || name === "tavily_tavily_search");
      if (tavilyIndex >= 0 && keyless.has("tavily_keyless")) {
        filtered.splice(tavilyIndex, 0, {
          name: "tavily_keyless_search",
          nativeArguments: { query: intent.query, limit: Math.min(intent.limit + 2, 10) },
        });
      }
    }
  }

  const hasMixedDomains = intent.includeDomains.length > 0 && intent.excludeDomains.length > 0;
  if (!intent.hasPathExclude && !intent.hasMixedPathRules && !hasMixedDomains) return filtered;
  // Stably prioritize providers that natively support path-scoped exclusions and simultaneous include+exclude rules.
  const rank = (name: string): number => {
    if (intent.hasMixedPathRules) {
      if (supportsPathDomainRules(name) && supportsMixedIncludeExclude(name)) return 0;
      if (supportsPathDomainRules(name)) return 1;
      return 2;
    }
    if (intent.hasPathExclude) {
      return supportsPathDomainRules(name) ? 0 : 1;
    }
    return supportsMixedIncludeExclude(name) ? 0 : 1;
  };
  return filtered
    .map((candidate, index) => ({ candidate, index, score: rank(candidate.name) }))
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map((entry) => entry.candidate);
}

export function quotedPhrases(query: string): string[] {
  const quotes = /"[^"]+"|“[^“”]+”|＂[^＂]+＂|「[^「」]+」|『[^『』]+』/gu;
  return Array.from(query.matchAll(quotes), (match) => match[0].slice(1, -1).trim()).filter(Boolean);
}

// High-frequency strictly Traditional vs strictly Simplified Han discriminators (excludes shared chars like 台).
const TRADITIONAL_ONLY_HAN = /[體國灣臺學發與為說這來時會們經過對開關點機電書車長門問間雲龍華萬億專業東產從優價僅儲儀兒兌黨蘭興養內寫軍農決況準減幾擊創刪劑劍劇辦務動勵勞勢匯區醫協單賣衛廠廳歷壓縣參叢號葉術語詞試請調論證變讓財貨費資買購輪軟輕載較輩輸轉運遠適選還邊達違郵鄭釋量銀錢錄錯鍵鎖鎮鏡防陽陰際險雜離霧靈靜響頁頂項順須預領頭題額顏飛食飯飲館馬駐驗驅鮮魚鳥鳴鳳黃齊龜繁簡積舉規範報]/g;
const SIMPLIFIED_ONLY_HAN = /[体国湾学发与为说这来时会们经过对开关点机电书车长门问间云龙华万亿专业东产从优价仅储仪儿兑党兰兴养内写军农决况准减几击创删剂剑剧办务动励劳势汇区医协单卖卫厂厅历压县参丛号叶术语词试请调论证变让财货费资买购轮软轻载较辈输转运远适选还边达违邮郑释量银钱录错键锁镇镜防阳阴际险杂离雾灵静响页顶项顺须预领头题额颜飞食饭饮馆马驻验驱鲜鱼鸟鸣凤黄齐龟繁简积举规范报铁线联档评测]/g;

/** Han characters with no kana or Hangul: Japanese and Korean text stay on the default routes. */
export function isChineseQuery(query: string): boolean {
  const han = query.match(/[\u3400-\u9fff]/g)?.length ?? 0;
  return han >= 2 && !/[\u3040-\u30ff\uac00-\ud7af]/.test(query);
}

/** Distinguish Traditional Chinese (TW/HK) from Simplified Chinese (CN) for Chinese queries. */
export function chineseScript(query: string): ChineseScript | undefined {
  if (!isChineseQuery(query)) return undefined;
  const trad = query.match(TRADITIONAL_ONLY_HAN)?.length ?? 0;
  const simp = query.match(SIMPLIFIED_ONLY_HAN)?.length ?? 0;
  return trad > 0 && trad > simp ? "zh-hant" : "zh-hans";
}

function isHongKongQuery(query: string): boolean {
  return /香港|港股|港幣|立法會|特首|九龍|新界|粵語/.test(query);
}

function normalizeImageLang(language: string | undefined, target: "brave" | "serper"): string | undefined {
  if (!language) return undefined;
  const lower = language.trim().toLowerCase();
  if (!lower) return undefined;
  if (lower === "zh" || lower === "zh-cn" || lower === "zh-hans") {
    return target === "brave" ? "zh-hans" : "zh-cn";
  }
  if (lower === "zh-tw" || lower === "zh-hant") {
    return target === "brave" ? "zh-hant" : "zh-tw";
  }
  if (lower === "zh-hk") {
    return target === "brave" ? "zh-hant" : "zh-hk";
  }
  return language.trim();
}

function orderByNames(candidates: AutoCandidate[], order: readonly string[]): AutoCandidate[] {
  const rank = new Map(order.map((name, i) => [name, i]));
  return candidates
    .map((candidate, index) => ({ candidate, index, score: rank.get(candidate.name) ?? order.length }))
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map((entry) => entry.candidate);
}

export function imageCandidates(args: Record<string, unknown> = {}, keyless?: ReadonlySet<string>): AutoCandidate[] {
  const query = String(args.query ?? "");
  const limit = Number(args.limit ?? 10);
  const language = typeof args.language === "string" && args.language ? args.language : undefined;
  const serperHl = normalizeImageLang(language, "serper");
  const braveLang = normalizeImageLang(language, "brave");
  if (typeof args.imageUrl === "string" && args.imageUrl.trim()) {
    const imageUrl = args.imageUrl.trim();
    return [
      { name: "serper_lens", nativeArguments: { url: imageUrl, limit, ...(serperHl ? { hl: serperHl } : {}) } },
      { name: "octen_image_search", nativeArguments: { imageUrl, limit } },
    ];
  }
  const safesearch = args.safesearch === "off" ? "off" : "strict";
  const all: AutoCandidate[] = [
    {
      name: "brave_image_search",
      nativeArguments: { query, limit, country: "ALL", ...(braveLang ? { searchLang: braveLang } : {}), safesearch },
    },
    {
      name: "serper_images",
      nativeArguments: { query, limit, ...(serperHl ? { hl: serperHl } : {}) },
    },
    ...(keyless?.has("parallel_mcp") && !language && query.trim().length <= 200 ? [{
      name: "parallel_mcp_image_search",
      nativeArguments: { objective: query, search_queries: [query], mode: "fast" },
    }] : []),
    {
      name: "parallel_image_search",
      nativeArguments: { query, limit, mode: "fast" },
    },
    {
      name: "octen_image_search",
      nativeArguments: { query, limit, safesearch },
    },
  ];
  const valid = all.filter((candidate) => fitsQueryLimit(candidate.name, String(candidate.nativeArguments?.query ?? "")));
  if (args.safesearch !== undefined || language) return valid;
  if (chineseScript(query)) return orderByNames(valid, ["serper_images", "brave_image_search", "octen_image_search"]);
  return orderByNames(valid, ["parallel_image_search", "brave_image_search", "serper_images", "octen_image_search"]);
}

export const DEFAULT_FETCH_CHARS = 12_000;

/**
 * Known-URL retrieval chain. Balanced starts with zero-cost native Markdown
 * negotiation (when enabled), then Keenable/Parallel/You.com native batch readers;
 * max leads with Firecrawl, Parallel Extract Advanced, and TinyFish for rendered pages.
 */
export function fetchCandidates(
  quality: AutoQuality,
  args: Record<string, unknown> = {},
  keyless?: ReadonlySet<string>,
  keylessPolicy: KeylessPolicy = "standard",
): AutoCandidate[] {
  const url = String(args.url ?? "");
  const maxChars = typeof args.maxChars === "number" ? args.maxChars : DEFAULT_FETCH_CHARS;
  return buildFetchCandidates(quality, url, maxChars, keyless, keylessPolicy);
}
