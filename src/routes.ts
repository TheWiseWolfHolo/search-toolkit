import type { KeylessPolicy } from "./config.js";
import {
  buildFetchCandidates, buildSearchCandidates, fitsQueryLimit, supportsMixedIncludeExclude,
  supportsPathDomainRules, type ExplicitLanguage, type NormalizedSearchIntent, type SearchCandidateDiagnostics,
} from "./route-registry.js";
import { cleanDomains } from "./url-utils.js";

export { cleanDomains } from "./url-utils.js";
export type { ExplicitLanguage, SearchCandidateDiagnostics } from "./route-registry.js";

export type AutoMode = "general" | "exact" | "current" | "official" | "context" | "scholar" | "code";
export type AutoQuality = "balanced" | "max";
export type AutoFreshness = "day" | "week" | "month" | "year";
export const WINDOW_SECONDS: Record<AutoFreshness, number> = {
  day: 86_400, week: 604_800, month: 2_592_000, year: 31_536_000,
};
export type ChineseScript = "zh-hans" | "zh-hant";
export type LangProfile = "en" | "zh-primary" | "zh-mixed" | "cjk-other";

export interface AutoCandidate {
  name: string;
  nativeArguments?: Record<string, unknown>;
  /** True when the tool accepts multiple URLs in one request and returns canonical batchPages/batchErrors. */
  nativeBatch?: boolean;
  /** Build tool arguments for a multi-URL batch request. */
  batchArguments?: (urls: string[]) => Record<string, unknown>;
  /** Only peers in this retrieval task may move up on fresh allowance data. */
  peer?: boolean;
  /** Tier bucket separating comparable candidates from max-quality or specialist verticals. */
  tierGroup?: string;
  promotedByAllowance?: boolean;
}

// High-frequency strictly Traditional vs strictly Simplified Han discriminators.
// Strictly disjoint (zero overlap; excludes shared forms like 台, 量, 防, 食, 繁).
export const TRADITIONAL_ONLY_HAN_CHARS =
  "體國灣臺學發與為說這來時會們經過對開關點機電書車長門問間雲龍華萬億專業東產從優價僅儲儀兒兌黨蘭興養內寫軍農決況準減幾擊創刪劑劍劇辦務動勵勞勢匯區醫協單賣衛廠廳歷壓縣參叢號葉術語詞試請調論證變讓財貨費資買購輪軟輕載較輩輸轉運遠適選還邊達違郵鄭釋銀錢錄錯鍵鎖鎮鏡陽陰際險雜離霧靈靜響頁頂項順須預領頭題額顏飯飲館馬駐驗驅鮮魚鳥鳴鳳黃齊龜簡積舉規範報網檔評測統庫碼連聞遊薦鐵線聯訊設權計導讀編譯顯覽記訪詢詳實複構組裝終條級圖標態數據應總";
export const SIMPLIFIED_ONLY_HAN_CHARS =
  "体国湾学发与为说这来时会们经过对开关点机电书车长门问间云龙华万亿专业东产从优价仅储仪儿兑党兰兴养内写军农决况准减几击创删剂剑剧办务动励劳势汇区医协单卖卫厂厅历压县参丛号叶术语词试请调论证变让财货费资买购轮软轻载较辈输转运远适选还边达违邮郑释银钱录错键锁镇镜阳阴际险杂离雾灵静响页顶项顺须预领头题额颜饭饮馆马驻验驱鲜鱼鸟鸣凤黄齐龟简积举规范报网档评测统库码连闻荐铁线联讯设权计导读编译显览记访询详实复构组装终条级图标态数据应总";

const TRADITIONAL_ONLY_HAN = new RegExp(`[${TRADITIONAL_ONLY_HAN_CHARS}]`, "g");
const SIMPLIFIED_ONLY_HAN = new RegExp(`[${SIMPLIFIED_ONLY_HAN_CHARS}]`, "g");

// Japanese Shinjitai / Kokuji characters not used in modern Simplified or Traditional Chinese.
const JAPANESE_ONLY_HAN = /[経済駅読売払価県広桜沢渋図専戦銭総増蔵続滝択単団弾庁鉄転伝発仏変満訳薬様覧両緑霊齢暦歴労録働込畑枠辻峠円]/;
// High-confidence kanji-only Japanese institutional / geographic terms.
const JAPANESE_KANJI_TERMS = /東京大学|京都大学|大阪大学|東北大学|早稲田|慶應義塾|経済学部|法学部|工学部|医学部|株式会社|有限会社|新幹線|東京都|大阪府|神奈川県|北海道庁|気象庁|財務省|外務省|厚生労働省|文部科学省|自衛隊|自治体|市役所|区役所/;

const EXACT_ERROR_PATTERN = /\b(?:ERR_[A-Z0-9_]+|SQLITE_[A-Z0-9_]+|0x[0-9a-fA-F]{6,}|TS\d{4,5}|ORA-\d{4,5}|E(?:NOENT|ACCES|CONNREFUSED|CONNRESET|TIMEDOUT|ADDRINUSE|PIPE|EXIST|NOTDIR|ISDIR|PERM|INVAL))\b|(?<![A-Za-z0-9_])(?:[A-Z][A-Za-z0-9]*Error|[A-Z][A-Za-z0-9]*Exception|Panic):(?=\s|$|\S)/;
const SCHOLAR_PATTERN = /\b(?:arxiv|preprints?)\b|\bdoi:\s*10\.\d+|\b10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+|论文|論文|文献综述|文獻綜述|学术论文|學術論文|预印本|預印本/i;
const CODE_PATTERN = /\b(?:github\.com\/|github repo|pull request)\b|源代码|原始碼|源码仓库|源碼倉庫|原始碼倉庫/i;
const CURRENT_PATTERN = /\b(?:breaking news|latest news|today'?s news)\b|今日新闻|今日新聞|最新消息|最新报道|最新報導|即时新闻|即時新聞/i;
const OFFICIAL_PATTERN = /\bofficial (?:docs|documentation|website)\b|官方文档|官方文件|官方网站|官方網站|官网|官網/i;
const COMPARISON_PATTERN = /\b(?:vs\.?|versus|comparison|compare)\b|比较|比較|对比|對比|区别|區別/i;

function asciiQuotedPhrases(query: string): string[] {
  return Array.from(query.matchAll(/"[^"]+"/g), (match) => match[0].slice(1, -1).trim()).filter(Boolean);
}

export function inferMode(query: string): AutoMode {
  if (EXACT_ERROR_PATTERN.test(query)) return "exact";
  if (SCHOLAR_PATTERN.test(query)) return "scholar";
  if (CODE_PATTERN.test(query)) return "code";
  if (CURRENT_PATTERN.test(query)) return "current";
  if (OFFICIAL_PATTERN.test(query)) return "official";
  if (!COMPARISON_PATTERN.test(query) && asciiQuotedPhrases(query).length > 0) return "exact";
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

/** Parse a BCP-47 language tag (e.g. "en", "zh-CN", "zh-TW", "zh-Hant-HK", "ja", "de"). */
export function parseLanguageTag(value: unknown): ExplicitLanguage | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parts = trimmed.replace(/_/g, "-").split("-").filter(Boolean);
  const base = parts[0]?.toLowerCase();
  if (!base || !/^[a-z]{2,3}$/.test(base)) return undefined;
  let script: ChineseScript | undefined;
  let region: string | undefined;
  for (let i = 1; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (/^[a-z]{4}$/i.test(part)) {
      const lower = part.toLowerCase();
      if (lower === "hans") script = "zh-hans";
      else if (lower === "hant") script = "zh-hant";
    } else if (/^[a-z]{2}$/i.test(part)) {
      region = part.toUpperCase();
    }
  }
  if (base === "zh" && !script) {
    if (region === "TW" || region === "HK" || region === "MO") script = "zh-hant";
    else script = "zh-hans";
  }
  const normalized = [base, ...(script ? [script.slice(3)] : []), ...(region ? [region] : [])].join("-");
  return {
    raw: trimmed,
    normalized,
    base,
    ...(script ? { script } : {}),
    ...(region ? { region } : {}),
  };
}

/**
 * Classify query language profile without forcing bilingual technical queries
 * onto CN-locked Chinese indexes or misclassifying kanji-only Japanese queries.
 */
export function detectLangProfile(query: string): LangProfile {
  if (/[\u3040-\u30ff\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/.test(query)) return "cjk-other";
  const hanMatches = query.match(/[\u3400-\u9fff]/g);
  const hanCount = hanMatches?.length ?? 0;
  if (hanCount < 2) return "en";

  const hasSimp = (query.match(SIMPLIFIED_ONLY_HAN)?.length ?? 0) > 0;
  if (JAPANESE_KANJI_TERMS.test(query) || (JAPANESE_ONLY_HAN.test(query) && !hasSimp)) {
    return "cjk-other";
  }

  const stripped = query.replace(/(?<=^|\s)-?(?:site|inurl|intitle|filetype|ext|after|before|lang|language):(?:"[^"]*"|\S+)/gi, " ");
  const latinTokens = stripped.match(/[A-Za-z][A-Za-z0-9._+#-]*/g) ?? [];
  const latinWords = latinTokens.length;
  const latinChars = latinTokens.reduce((sum, token) => sum + token.length, 0);
  if (latinWords >= 2 && (latinChars >= hanCount * 3 || (latinWords >= 3 && hanCount <= 4))) {
    return "zh-mixed";
  }
  return "zh-primary";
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

  const explicitLanguage = parseLanguageTag(args.language);
  let langProfile: LangProfile;
  let script: ChineseScript | undefined;
  let zhRegion: "CN" | "TW" | "HK" = "CN";

  if (explicitLanguage) {
    if (explicitLanguage.base === "zh") {
      langProfile = "zh-primary";
      script = explicitLanguage.script ?? chineseScript(query) ?? "zh-hans";
      if (explicitLanguage.region === "HK" || explicitLanguage.region === "TW" || explicitLanguage.region === "CN") {
        zhRegion = explicitLanguage.region;
      } else if (isHongKongQuery(query)) {
        zhRegion = "HK";
      } else {
        zhRegion = script === "zh-hant" ? "TW" : "CN";
      }
    } else if (explicitLanguage.base === "ja" || explicitLanguage.base === "ko") {
      langProfile = "cjk-other";
      script = undefined;
    } else {
      langProfile = "en";
      script = undefined;
    }
  } else {
    langProfile = detectLangProfile(query);
    if (langProfile === "zh-primary") {
      script = chineseScript(query);
      if (isHongKongQuery(query)) zhRegion = "HK";
      else zhRegion = script === "zh-hant" ? "TW" : "CN";
    } else {
      script = undefined;
    }
  }

  const zh = langProfile === "zh-primary";
  const maxCharsPerResult = typeof args.maxCharsPerResult === "number" && args.maxCharsPerResult > 0
    ? Math.round(args.maxCharsPerResult)
    : undefined;
  const braveTokens = typeof args.maximumNumberOfTokens === "number"
    ? args.maximumNumberOfTokens
    : (quality === "max" ? 8192 : 4096);
  const hasPathInclude = includeDomains.some((domain) => domain.includes("/"));
  const hasPathExclude = excludeDomains.some((domain) => domain.includes("/"));
  const hasPathRules = hasPathInclude || hasPathExclude;
  const hasMixedPathRules = includeDomains.length > 0 && excludeDomains.length > 0 && hasPathRules;

  return {
    query,
    mode,
    quality,
    limit,
    requested,
    basePriceRequested,
    langProfile,
    explicitLanguage,
    script,
    zh,
    zhRegion,
    comparison: COMPARISON_PATTERN.test(query),
    includeDomains,
    excludeDomains,
    includeHosts,
    excludeHostsOnly,
    hasDomains,
    domainFree: !hasDomains,
    hasPathInclude,
    hasPathExclude,
    hasPathRules,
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
  diagnostics?: SearchCandidateDiagnostics,
): AutoCandidate[] {
  const intent = normalizeSearchIntent(mode, quality, args, keyless, keylessPolicy);
  const filtered = buildSearchCandidates(intent, diagnostics);

  const words = intent.query.split(/\s+/);
  const noFilters = !args.freshness && intent.domainFree && intent.limit <= 10 && !intent.explicitLanguage;
  const standardKeylessMatch = mode === "general" && quality === "balanced" && noFilters
    && intent.langProfile === "en"
    && intent.query.length <= 200 && words.length >= 3 && words.length <= 6
    && /^[\p{L}\p{N} ._+-]+$/u.test(intent.query);
  const broadKeylessMatch = mode === "general" && noFilters && intent.query.length > 0 && intent.query.length <= 400;

  let prependedKeyless = false;
  if (keyless?.size) {
    if (keylessPolicy === "prefer" && quality === "balanced" && broadKeylessMatch) {
      const additions: AutoCandidate[] = [];
      if (intent.langProfile === "en" && keyless.has("parallel_mcp")) {
        additions.push({
          name: "parallel_mcp_web_search",
          nativeArguments: { objective: intent.query, search_queries: [intent.query] },
          tierGroup: "keyless",
        });
      }
      if (keyless.has("tavily_keyless")) {
        additions.push({
          name: "tavily_keyless_search",
          nativeArguments: { query: intent.query, limit: Math.min(intent.limit + 2, 10) },
          tierGroup: "keyless",
        });
      }
      if (keyless.has("you_mcp")) {
        additions.push({
          name: "you_mcp_you_search",
          nativeArguments: { query: intent.query, count: Math.min(intent.limit + 2, 10) },
          tierGroup: "keyless",
        });
      }
      if (additions.length) {
        filtered.unshift(...additions);
        prependedKeyless = true;
      }
    } else if (keylessPolicy === "fallback" && broadKeylessMatch) {
      if (intent.langProfile === "en" && keyless.has("parallel_mcp")) {
        filtered.push({
          name: "parallel_mcp_web_search",
          nativeArguments: { objective: intent.query, search_queries: [intent.query] },
          tierGroup: "keyless",
        });
      }
      if (keyless.has("you_mcp")) {
        filtered.push({
          name: "you_mcp_you_search",
          nativeArguments: { query: intent.query, count: Math.min(intent.limit + 2, 10) },
          tierGroup: "keyless",
        });
      }
      if (keyless.has("tavily_keyless")) {
        filtered.push({
          name: "tavily_keyless_search",
          nativeArguments: { query: intent.query, limit: Math.min(intent.limit + 2, 10) },
          tierGroup: "keyless",
        });
      }
    } else if (keylessPolicy === "standard" && standardKeylessMatch) {
      if (keyless.has("parallel_mcp")) {
        filtered.unshift({
          name: "parallel_mcp_web_search",
          nativeArguments: { objective: intent.query, search_queries: [intent.query] },
          tierGroup: "keyless",
        });
      }
      const youIndex = filtered.findIndex(({ name }) => name === "you_search");
      if (youIndex >= 0 && keyless.has("you_mcp")) {
        filtered.splice(youIndex + 1, 0, {
          name: "you_mcp_you_search",
          nativeArguments: { query: intent.query, count: Math.min(intent.limit + 2, 10) },
          tierGroup: "keyless",
        });
      }
      const tavilyIndex = filtered.findIndex(({ name }) => name === "tavily_search" || name === "tavily_tavily_search");
      if (tavilyIndex >= 0 && keyless.has("tavily_keyless")) {
        filtered.splice(tavilyIndex, 0, {
          name: "tavily_keyless_search",
          nativeArguments: { query: intent.query, limit: Math.min(intent.limit + 2, 10) },
          tierGroup: "keyless",
        });
      }
    }
  }

  // Only suppress paid-peer allowance promotion when economy actually has keyless candidates prepended;
  // when no keyless provider is available, economy can still spend renewable monthly allowances.
  if (prependedKeyless) {
    for (const candidate of filtered) {
      if (candidate.tierGroup !== "keyless" && candidate.peer) {
        delete candidate.peer;
      }
    }
  }

  const hasMixedDomains = intent.includeDomains.length > 0 && intent.excludeDomains.length > 0;
  if (!intent.hasPathRules && !intent.hasMixedPathRules && !hasMixedDomains) return filtered;
  // Stably prioritize providers that natively support path-scoped include/exclude rules and simultaneous include+exclude.
  const rank = (name: string): number => {
    if (intent.hasMixedPathRules) {
      if (supportsPathDomainRules(name) && supportsMixedIncludeExclude(name)) return 0;
      if (supportsPathDomainRules(name)) return 1;
      return 2;
    }
    if (intent.hasPathRules) {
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

/** True for Chinese queries (both zh-primary and zh-mixed); false for kana, Hangul, and kanji-only Japanese. */
export function isChineseQuery(query: string): boolean {
  const profile = detectLangProfile(query);
  return profile === "zh-primary" || profile === "zh-mixed";
}

/** Distinguish Traditional Chinese (TW/HK) from Simplified Chinese (CN) for Chinese queries. */
export function chineseScript(query: string): ChineseScript | undefined {
  if (!isChineseQuery(query)) return undefined;
  const trad = query.match(TRADITIONAL_ONLY_HAN)?.length ?? 0;
  const simp = query.match(SIMPLIFIED_ONLY_HAN)?.length ?? 0;
  return trad > 0 && trad > simp ? "zh-hant" : "zh-hans";
}

export function isHongKongQuery(query: string): boolean {
  return /香港|港股|港[幣币]|立法[會会]|特首|九[龍龙]|新界|[粵粤][語语]|港[鐵铁]|恆生指數|恒生指数/.test(query);
}

const BRAVE_SEARCH_LANGS = new Set([
  "ar", "eu", "bn", "bg", "ca", "zh-hans", "zh-hant", "hr", "cs", "da", "nl",
  "en", "en-gb", "et", "fi", "fr", "gl", "de", "gu", "he", "hi", "hu", "is",
  "it", "jp", "kn", "ko", "lv", "lt", "ms", "ml", "mr", "nb", "pl", "pt-br",
  "pt-pt", "pa", "ro", "ru", "sr", "sk", "sl", "es", "sv", "ta", "te", "th",
  "tr", "uk", "vi",
]);

const BRAVE_COUNTRIES = new Set([
  "ALL", "AR", "AU", "AT", "BE", "BR", "CA", "CL", "DK", "FI", "FR", "DE",
  "HK", "IN", "ID", "IT", "JP", "KR", "MY", "MX", "NL", "NZ", "NO", "CN",
  "PL", "PT", "PH", "RU", "SA", "ZA", "ES", "SE", "CH", "TW", "TR", "GB", "US",
]);

/** Map a BCP-47 language tag to Brave Search API's exact `search_lang` enum, or undefined when unsupported. */
export function toBraveSearchLang(language: string | ExplicitLanguage | undefined): string | undefined {
  const parsed = typeof language === "string" ? parseLanguageTag(language) : language;
  if (!parsed) return undefined;
  if (parsed.base === "zh") {
    if (parsed.script === "zh-hant" || parsed.region === "TW" || parsed.region === "HK" || parsed.region === "MO") {
      return "zh-hant";
    }
    return "zh-hans";
  }
  if (parsed.base === "ja" || parsed.base === "jp") return "jp";
  if (parsed.base === "no" || parsed.base === "nb") return "nb";
  if (parsed.base === "pt") return parsed.region === "BR" ? "pt-br" : "pt-pt";
  if (parsed.base === "en" && parsed.region === "GB") return "en-gb";
  return BRAVE_SEARCH_LANGS.has(parsed.base) ? parsed.base : undefined;
}

/** Validate a country code against Brave Search API's supported `country` enum. */
export function toBraveCountry(region: string | undefined): string | undefined {
  if (!region) return undefined;
  const upper = region.trim().toUpperCase();
  return BRAVE_COUNTRIES.has(upper) ? upper : undefined;
}

function normalizeImageLang(language: string | undefined, target: "brave" | "serper"): string | undefined {
  const parsed = parseLanguageTag(language);
  if (target === "brave") return toBraveSearchLang(parsed ?? language);
  if (!parsed) return language?.trim() || undefined;
  if (parsed.base === "zh") {
    if (parsed.region === "HK") return "zh-hk";
    if (parsed.script === "zh-hant" || parsed.region === "TW" || parsed.region === "MO") return "zh-tw";
    return "zh-cn";
  }
  return parsed.base;
}

function orderByNames(candidates: AutoCandidate[], order: readonly string[]): AutoCandidate[] {
  const rank = new Map(order.map((name, i) => [name, i]));
  return candidates
    .map((candidate, index) => ({ candidate, index, score: rank.get(candidate.name) ?? order.length }))
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map((entry) => entry.candidate);
}

export function imageCandidates(
  args: Record<string, unknown> = {},
  keyless?: ReadonlySet<string>,
  keylessPolicy: KeylessPolicy = "standard",
): AutoCandidate[] {
  const query = String(args.query ?? "");
  const limit = Number(args.limit ?? 10);
  const language = typeof args.language === "string" && args.language.trim() ? args.language.trim() : undefined;
  const serperHl = normalizeImageLang(language, "serper");
  const braveLang = normalizeImageLang(language, "brave");
  if (typeof args.imageUrl === "string" && args.imageUrl.trim()) {
    const imageUrl = args.imageUrl.trim();
    return [
      { name: "serper_lens", nativeArguments: { url: imageUrl, limit, ...(serperHl ? { hl: serperHl } : {}) } },
      { name: "octen_image_search", nativeArguments: { imageUrl, limit } },
    ];
  }
  const explicitSafesearch = args.safesearch === "strict" || args.safesearch === "off";
  const safesearch = args.safesearch === "off" ? "off" : "strict";
  const allowParallelMcp = Boolean(keyless?.has("parallel_mcp")) && !language && !explicitSafesearch && query.trim().length <= 200;
  const all: AutoCandidate[] = [
    {
      name: "brave_image_search",
      nativeArguments: { query, limit, country: "ALL", ...(braveLang ? { searchLang: braveLang } : {}), safesearch },
    },
    {
      name: "serper_images",
      nativeArguments: { query, limit, ...(serperHl ? { hl: serperHl } : {}) },
    },
    ...(allowParallelMcp ? [{
      name: "parallel_mcp_image_search",
      nativeArguments: { objective: query, search_queries: [query], mode: "fast" },
      tierGroup: "keyless",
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
  const valid = all.filter((candidate) => {
    const q = candidate.nativeArguments?.query !== undefined
      ? String(candidate.nativeArguments.query)
      : query;
    return fitsQueryLimit(candidate.name, q);
  });

  if (language && explicitSafesearch) {
    return orderByNames(valid, ["brave_image_search", "octen_image_search", "serper_images", "parallel_image_search"]);
  }
  if (explicitSafesearch) {
    return orderByNames(valid, ["brave_image_search", "octen_image_search", "serper_images", "parallel_image_search"]);
  }
  if (language) {
    return orderByNames(valid, ["brave_image_search", "serper_images", "octen_image_search", "parallel_image_search"]);
  }

  const isZhPrimary = detectLangProfile(query) === "zh-primary";
  if (isZhPrimary) {
    if (keylessPolicy === "prefer") {
      return orderByNames(valid, ["parallel_mcp_image_search", "serper_images", "brave_image_search", "parallel_image_search", "octen_image_search"]);
    }
    if (keylessPolicy === "fallback") {
      return orderByNames(valid, ["serper_images", "brave_image_search", "octen_image_search", "parallel_image_search", "parallel_mcp_image_search"]);
    }
    return orderByNames(valid, ["serper_images", "brave_image_search", "parallel_mcp_image_search", "parallel_image_search", "octen_image_search"]);
  }
  if (keylessPolicy === "fallback") {
    return orderByNames(valid, ["parallel_image_search", "brave_image_search", "serper_images", "octen_image_search", "parallel_mcp_image_search"]);
  }
  // Both standard and prefer place keyless parallel_mcp_image_search ahead of billed parallel_image_search (never dead last).
  return orderByNames(valid, ["parallel_mcp_image_search", "parallel_image_search", "brave_image_search", "serper_images", "octen_image_search"]);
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
