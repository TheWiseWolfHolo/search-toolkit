import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { HttpError, InvalidRequestError, keyFaultStatusFromToolText } from "../../errors.js";
import { extractPageStatus } from "../../fetching.js";
import { redact } from "../../provenance.js";
import type {
  ImageSearchItem, NormalizedFetchPage, NormalizedFetchPageError, ProviderConfig, SearchItem,
} from "../../types.js";
import {
  cleanHosts, collectValidatedUrls, formatExtractedPage, READ_ONLY_OPEN, searchTool, timeoutOf,
  validateFetchTargetUrl, type RestAdapter, type RestAdapterContext,
} from "../base.js";
import { createRequestedUrlMatcher, finalizeBatchFetch } from "../batch-fetch.js";
import { postProviderJson, resolveProviderEndpoint } from "../http.js";
import {
  arrayArg, DEFAULT_ITEM_TEXT_CHARS, intArg, normalizeImageItem, normalizeItem, numberValue, objectRecord,
  optionalIntArg, pickDate, stringArg, stringValue,
} from "../normalize.js";
import { collectWarnings, interleaveBuckets, requireNonBlankQuery } from "../schema.js";

const OCTEN_ROOT = "https://api.octen.ai";
const OCTEN_SUFFIXES = ["/search-premier", "/news-search", "/broad-search", "/image-search", "/search", "/extract"] as const;
const FRESHNESS = ["day", "week", "month", "year"];
const TIME_BASIS = new Set(["auto", "published", "crawled"]);
const RESULT_TYPES = new Set(["standard", "dynamic"]);
const FORMATS = new Set(["text", "markdown"]);
const SAFESEARCH = new Set(["strict", "off"]);
const LINK_SCOPES = new Set(["prefer_internal", "prefer_external"]);
const HTML_TYPES = new Set(["raw", "sanitized"]);
const FULL_CONTENT_MAX_CHARS = 32_000;
const MAX_RESULTS = 100;
const MAX_IMAGE_RESULTS = 30;
const MAX_NEWS_SUBJECTS = 5;
const MAX_MEDIA_LINES = 50;
const SEARCH_LIMIT = { type: "integer", minimum: 1, maximum: MAX_RESULTS, default: 6 };

const USER_LOCATION_SCHEMA = {
  anyOf: [
    { type: "string", minLength: 2, maxLength: 2, description: 'ISO 3166-1 alpha-2 country code (e.g. "US")' },
    {
      type: "object",
      properties: {
        country: { type: "string", minLength: 2, maxLength: 2, description: "ISO 3166-1 alpha-2 country code" },
        city: { type: "string", minLength: 1 },
        region: { type: "string", minLength: 1 },
        timezone: { type: "string", minLength: 1, description: 'IANA time zone (e.g. "America/Los_Angeles")' },
      },
      additionalProperties: false,
    },
  ],
  description: 'Approximate user location: ISO 3166-1 alpha-2 country code (e.g. "US") or { country, city, region, timezone }',
};

const SENTENCE_STARTERS = new Set([
  "The", "It", "Its", "In", "He", "She", "They", "We", "This", "That", "These", "Those",
  "There", "Here", "However", "Also", "After", "Before", "When", "While", "Since",
  "Although", "Though", "Because", "During", "But", "And", "Or", "Yet", "If", "Once",
  "Then", "Now", "Today", "Later", "Earlier", "Many", "Some", "Most", "All", "Both",
  "Each", "Such", "According", "Following", "Despite", "Between", "Under", "Over",
  "Through", "His", "Her", "Their", "Our", "No", "Not", "Only", "Still", "Even", "Just",
  "An", "One", "Two", "Three", "New", "Other", "Another", "Afterward", "Meanwhile",
]);

const PROTECTED_SPAN = /(https?:\/\/[^\s)>"']+|`[^`]+`)/g;

function spaceSegment(segment: string, afterProtected: boolean): string {
  const leadingFixed = afterProtected
    ? segment
        .replace(/^([,;])([A-Za-z(])/, "$1 $2")
        .replace(/^([!?])([A-Z][a-z])/, "$1 $2")
        .replace(/^\.([A-Z][a-z]+)(?![.\w(/<:[_$-])/, ". $1")
    : segment;
  return leadingFixed
    .replace(/([A-Za-z)])([,;])([A-Za-z(])/g, "$1$2 $3")
    .replace(/([a-z0-9)])([!?])([A-Z][a-z])/g, "$1$2 $3")
    .replace(
      /(?<![.\w/])([A-Za-z0-9)]+)\.([A-Z][a-z]+)(?![.\w(/<:[_$-])/g,
      (match, left: string, right: string) =>
        left.endsWith(")") || /^(?:19|20)\d\d$/.test(left) || SENTENCE_STARTERS.has(right) ? `${left}. ${right}` : match,
    );
}

// Octen highlights drop the space after commas and sentence ends ("Shorncliffe,Brisbane", "2016.The").
// URLs, inline code spans, multi-dot domains, dotted identifiers, numbers, and abbreviations stay intact.
export function spaced(text: string): string {
  return text.split(PROTECTED_SPAN).map((part, index) => (index % 2 === 1 ? part : spaceSegment(part, index > 0))).join("");
}

/** Keep provider metering separate from monetary charges, including explicitly reported zeroes. */
function octenUsage(response: Record<string, unknown>): { usage?: Record<string, unknown> } {
  const usage = objectRecord(objectRecord(response.meta).usage);
  const pickCounts = (source: Record<string, unknown>, names: string[]) => {
    const values: Record<string, number> = {};
    for (const name of names) {
      const count = source[name];
      if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) values[name] = count;
    }
    return values;
  };
  const counts = pickCounts(usage, ["num_search_queries", "num_subject_search_queries", "full_content_extra_count", "total_urls", "successful_urls"]);
  const byMode = pickCounts(objectRecord(usage.successful_by_mode), ["standard_urls", "advanced_urls"]);
  if (Object.keys(byMode).length) return { usage: { ...counts, successful_by_mode: byMode } };
  return Object.keys(counts).length ? { usage: counts } : {};
}

function octenWarnings(response: Record<string, unknown>): { warnings?: string[] } {
  const meta = objectRecord(response.meta);
  const warnings = collectWarnings(meta.warning, meta.warnings);
  return warnings.length ? { warnings } : {};
}

function octenUserLocation(args: Record<string, unknown>): Record<string, string> | undefined {
  const raw = args.userLocation;
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw === "string") {
    const country = raw.trim().toUpperCase();
    if (!country) return undefined;
    if (!/^[A-Z]{2}$/.test(country)) throw new InvalidRequestError("userLocation country must be a 2-letter ISO 3166-1 alpha-2 code");
    return { type: "approximate", country };
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const loc: Record<string, string> = { type: "approximate" };
    const country = stringArg(obj, "country").trim().toUpperCase();
    if (country) {
      if (!/^[A-Z]{2}$/.test(country)) throw new InvalidRequestError("userLocation.country must be a 2-letter ISO 3166-1 alpha-2 code");
      loc.country = country;
    }
    for (const field of ["city", "region", "timezone"] as const) {
      const val = stringArg(obj, field).trim();
      if (val) loc[field] = val;
    }
    return Object.keys(loc).length > 1 ? loc : undefined;
  }
  throw new InvalidRequestError("userLocation must be a 2-letter country code or { country, city, region, timezone }");
}

function normalizeOctenSearchImage(value: unknown): { url: string; description?: string } | undefined {
  const obj = objectRecord(value);
  const url = stringValue(obj.url)?.trim();
  if (!url) return undefined;
  const description = stringValue(obj.description)?.trim();
  return description ? { url, description } : { url };
}

function normalizeOctenSearchRow(
  row: unknown,
  options: { fullContent: boolean; maxChars: number },
): SearchItem & {
  coverImage?: { url: string; description?: string };
  images?: Array<{ url: string; description?: string }>;
} {
  const record = objectRecord(row);
  const text = options.fullContent && typeof record.full_content === "string" && record.full_content.trim()
    ? record.full_content
    : spaced(String(record.highlight ?? ""));
  const item = normalizeItem({ ...record, text }, { dateKeys: ["time_published"], maxChars: options.maxChars, resolveRelative: true });
  const coverImage = normalizeOctenSearchImage(record.cover_image);
  const images = Array.isArray(record.images)
    ? record.images.map(normalizeOctenSearchImage).filter((img): img is { url: string; description?: string } => img !== undefined)
    : [];
  return { ...item, ...(coverImage ? { coverImage } : {}), ...(images.length ? { images } : {}) };
}

function normalizeOctenImage(row: unknown): ImageSearchItem | undefined {
  const item = objectRecord(row);
  const imageUrl = stringValue(item.url)?.trim() ?? "";
  return normalizeImageItem({
    title: stringValue(item.title)?.trim() || imageUrl,
    url: stringValue(item.source_page)?.trim() ?? "",
    text: stringValue(item.description)?.trim() || stringValue(item.title)?.trim() || "",
    imageUrl,
    thumbnailUrl: stringValue(item.thumbnail)?.trim(),
    width: numberValue(item.width),
    height: numberValue(item.height),
  });
}

function extractMediaUrls(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    const url = typeof entry === "string" ? entry.trim() : stringValue(objectRecord(entry).url)?.trim();
    if (url && !seen.has(url)) {
      seen.add(url);
      out.push(url);
    }
  }
  return out;
}

function formatBrandSummary(brand: Record<string, unknown>): string {
  const lines: string[] = [];
  const name = stringValue(brand.name)?.trim();
  if (name) lines.push(`- Name: ${name}`);
  const scheme = stringValue(brand.color_scheme)?.trim();
  if (scheme) lines.push(`- Color scheme: ${scheme}`);
  const logoUrl = stringValue(objectRecord(brand.logo).url)?.trim();
  if (logoUrl) lines.push(`- Logo: ${logoUrl.startsWith("data:") && logoUrl.length > 120 ? `${logoUrl.slice(0, 120)}...` : logoUrl}`);
  const colorParts = Object.entries(objectRecord(brand.colors))
    .filter(([, val]) => typeof val === "string" && val.trim())
    .map(([k, val]) => `${k}=${String(val).trim()}`);
  if (colorParts.length) lines.push(`- Colors: ${colorParts.join(", ")}`);
  if (Array.isArray(brand.fonts) && brand.fonts.length) {
    const fonts = [...new Set(brand.fonts.map((rawFont) => {
      const f = objectRecord(rawFont);
      const family = stringValue(f.family)?.trim();
      if (!family) return "";
      const role = stringValue(f.role)?.trim();
      return role ? `${family} (${role})` : family;
    }).filter(Boolean))];
    if (fonts.length) lines.push(`- Fonts: ${fonts.join(", ")}`);
  }
  const overall = stringValue(objectRecord(brand.confidence).overall)?.trim();
  if (overall) lines.push(`- Confidence: ${overall}`);
  return lines.join("\n");
}

function formatOctenExtractedSection(page: {
  title?: string;
  url?: string;
  date?: string;
  resolvedMode?: string;
  body: string;
  links?: readonly string[];
  brandSummary?: string;
  images?: readonly string[];
  videos?: readonly string[];
  audio?: readonly string[];
}): string {
  let rendered = formatExtractedPage({
    ...(page.title ? { title: page.title } : {}),
    ...(page.url ? { url: page.url } : {}),
    ...(page.date ? { date: page.date } : {}),
    body: page.body,
    ...(page.links?.length ? { links: page.links } : {}),
  });
  if (page.resolvedMode) {
    const lines = rendered.split("\n");
    const urlIdx = lines.findIndex((line) => line.startsWith("URL: "));
    if (urlIdx >= 0) {
      const current = lines[urlIdx]!;
      lines[urlIdx] = page.date?.trim()
        ? `${current.slice(0, -1)}, mode: ${page.resolvedMode})`
        : `${current} (mode: ${page.resolvedMode})`;
      rendered = lines.join("\n");
    }
  }
  const extraBlocks: string[] = [];
  if (page.brandSummary) extraBlocks.push(`Brand:\n${page.brandSummary}`);
  if (page.images?.length) extraBlocks.push(`Images:\n${page.images.slice(0, MAX_MEDIA_LINES).map((u) => `- ${u}`).join("\n")}`);
  if (page.videos?.length) extraBlocks.push(`Videos:\n${page.videos.slice(0, MAX_MEDIA_LINES).map((u) => `- ${u}`).join("\n")}`);
  if (page.audio?.length) extraBlocks.push(`Audio:\n${page.audio.slice(0, MAX_MEDIA_LINES).map((u) => `- ${u}`).join("\n")}`);
  return extraBlocks.length ? `${rendered}\n\n${extraBlocks.join("\n\n")}` : rendered;
}

/** Octen reports some failures (balance, rate limit) as a business code inside an HTTP 200 envelope. */
function checkOctenBusinessError(data: Record<string, unknown>): Error | undefined {
  const rawCode = data.code;
  const raw = typeof rawCode === "number" ? rawCode
    : typeof rawCode === "string" && /^\d+$/.test(rawCode.trim()) ? Number(rawCode.trim()) : NaN;
  if (raw === 0 || raw === 200) return undefined;
  const safeMsg = redact(String(data.msg ?? "Octen error")).slice(0, 500);
  let code: number | undefined;
  if (Number.isInteger(raw) && raw >= 400 && raw < 600) {
    code = raw;
  } else {
    code = keyFaultStatusFromToolText(safeMsg, "search")
      ?? (/balance|credit|quota|insufficient|余额/i.test(safeMsg) ? 402
        : /rate[\s_-]?limit|too[\s_-]?many|qps|throttl/i.test(safeMsg) ? 429
          : /auth|api[\s_-]?key|unauthorized|invalid[\s_-]?token/i.test(safeMsg) ? 401
            : undefined);
    if (code === undefined && Number.isInteger(raw) && raw >= 4_000) {
      const prefix = Number(String(raw).slice(0, 3));
      if (prefix >= 400 && prefix < 600) code = prefix;
    }
    code ??= 502;
  }
  // Octen uses code 403 for insufficient account balance; map to 402 so rotation marks the slot exhausted.
  if (code === 403 && /balance|credit|quota|insufficient|余额/i.test(safeMsg)) code = 402;
  return new HttpError(`HTTP ${code}: ${safeMsg}`, code);
}

function pageText(page: Record<string, unknown>): string {
  if (typeof page.full_content === "string" && page.full_content.trim()) return page.full_content.trim();
  return Array.isArray(page.highlights)
    ? page.highlights.map((item) => (typeof item === "string" ? spaced(item) : "")).filter(Boolean).join("\n\n")
    : "";
}

const SHARED_WEB_SEARCH_PROPS = {
  includeDomains: { type: "array", items: { type: "string", maxLength: 60 }, maxItems: 1200 },
  excludeDomains: { type: "array", items: { type: "string", maxLength: 60 }, maxItems: 1200 },
  includeText: { type: "array", maxItems: 5, items: { type: "string", maxLength: 30 }, description: "Strings that must appear in result page text" },
  excludeText: { type: "array", maxItems: 5, items: { type: "string", maxLength: 30 }, description: "Strings that must not appear in result page text" },
  freshness: { type: "string", enum: FRESHNESS },
  timeBasis: { type: "string", enum: ["auto", "published", "crawled"], description: "Timestamp field used for time filtering" },
  startTime: { type: "string", description: "Start time filter (ISO 8601; overrides freshness)" },
  endTime: { type: "string", description: "End time filter (ISO 8601; overrides freshness)" },
  language: { type: "array", items: { type: "string", minLength: 2, maxLength: 2 }, description: 'ISO 639-1 codes, such as ["en", "zh"]' },
  resultType: { type: "string", enum: ["standard", "dynamic"], default: "standard" },
  highlightMaxTokens: { type: "integer", minimum: 100, maximum: 20_000 },
  format: { type: "string", enum: ["text", "markdown"] },
  safesearch: { type: "string", enum: ["strict", "off"] },
  includeImages: { type: "boolean", default: false },
  fullContent: { type: "boolean", default: false },
  fullContentMaxTokens: { type: "integer", minimum: 100, maximum: 100_000 },
} as const;

export class OctenAdapter implements RestAdapter {
  tools(): Tool[] {
    return [
      searchTool("octen_search", "Octen Search", "Search Octen's live web index; each result carries a query-relevant highlight. Fast per call.", {
        query: { type: "string", minLength: 1, maxLength: 1000 },
        limit: SEARCH_LIMIT,
        ...SHARED_WEB_SEARCH_PROPS,
        userLocation: USER_LOCATION_SCHEMA,
        premier: { type: "boolean", default: false, description: "Use Octen's /search-premier endpoint for higher-precision ranking" },
      }),
      searchTool("octen_news_search", "Octen News Search", "Search live news articles by publication time with optional subject grouping and full content.", {
        query: { type: "string", minLength: 1, maxLength: 500 },
        limit: SEARCH_LIMIT,
        includeDomains: SHARED_WEB_SEARCH_PROPS.includeDomains,
        excludeDomains: SHARED_WEB_SEARCH_PROPS.excludeDomains,
        freshness: SHARED_WEB_SEARCH_PROPS.freshness,
        startTime: SHARED_WEB_SEARCH_PROPS.startTime,
        endTime: SHARED_WEB_SEARCH_PROPS.endTime,
        language: SHARED_WEB_SEARCH_PROPS.language,
        highlightMaxTokens: SHARED_WEB_SEARCH_PROPS.highlightMaxTokens,
        fullContent: SHARED_WEB_SEARCH_PROPS.fullContent,
        fullContentMaxTokens: SHARED_WEB_SEARCH_PROPS.fullContentMaxTokens,
        subjects: { type: "boolean", default: false, description: "Group coverage into subjects. Disabled for domain-filtered news." },
        subjectsCount: { type: "integer", minimum: 1, maximum: MAX_NEWS_SUBJECTS },
        subjectsMaxSubNews: { type: "integer", minimum: 1, maximum: 20 },
      }),
      searchTool("octen_broad_search", "Octen Broad Search", "Decompose a complex query into multiple sub-queries and search them concurrently for broad recall. Billed per sub-query.", {
        query: { type: "string", minLength: 1, maxLength: 1000 },
        limit: { type: "integer", minimum: 1, maximum: MAX_RESULTS, default: 10, description: "Max deduplicated results across sub-queries" },
        maxQueries: { type: "integer", minimum: 1, maximum: 30, default: 5, description: "Upper bound on generated sub-queries (1-30)" },
        ...SHARED_WEB_SEARCH_PROPS,
      }),
      {
        name: "octen_image_search",
        title: "Octen Image Search",
        description: "Search Octen's web image index by text query OR reverse-image search by public http(s) imageUrl.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", minLength: 1, maxLength: 500, description: "Text query for image search (mutually exclusive with imageUrl)" },
            imageUrl: { type: "string", minLength: 1, description: "Public http(s) image URL for reverse image search (mutually exclusive with query)" },
            limit: { type: "integer", minimum: 1, maximum: MAX_IMAGE_RESULTS, default: 10, description: "Max image results to return (API max 30)" },
            includeDomains: { type: "array", items: { type: "string", maxLength: 60 }, maxItems: 10 },
            excludeDomains: { type: "array", items: { type: "string", maxLength: 60 }, maxItems: 10 },
            userLocation: USER_LOCATION_SCHEMA,
            safesearch: { type: "string", enum: ["strict", "off"], default: "strict" },
          },
          additionalProperties: false,
        },
        annotations: READ_ONLY_OPEN,
      },
      {
        name: "octen_extract",
        title: "Octen Extract",
        description: "Read 1-20 known URLs through Octen's Extract API as clean Markdown, or only the passages relevant to a query.",
        inputSchema: {
          type: "object",
          properties: {
            url: { type: "string", minLength: 1, description: "Single public http(s) URL" },
            urls: { type: "array", minItems: 1, maxItems: 20, items: { type: "string", minLength: 1, maxLength: 2048 } },
            mode: { type: "string", enum: ["standard", "advanced", "auto"], default: "standard" },
            query: { type: "string", maxLength: 500, description: "Return only passages relevant to this instead of the whole page" },
            format: { type: "string", enum: ["markdown", "text"], default: "markdown" },
            maxAgeSeconds: { type: "integer", minimum: 300, maximum: 31_536_000 },
            timeout: { type: "integer", minimum: 1, maximum: 60, description: "Per-URL timeout in seconds" },
            includeLinks: { type: "boolean", default: false },
            includeLinksScope: { type: "string", enum: ["prefer_internal", "prefer_external"] },
            includeLinksMax: { type: "integer", minimum: 1, maximum: 1_000 },
            includeHtml: { anyOf: [{ type: "boolean" }, { type: "string", enum: ["raw", "sanitized"] }] },
            includeBrand: { type: "boolean", default: false },
            includeImages: { type: "boolean", default: false },
            includeVideos: { type: "boolean", default: false },
            includeAudio: { type: "boolean", default: false },
          },
          additionalProperties: false,
        },
        annotations: READ_ONLY_OPEN,
      },
    ];
  }

  async call(
    tool: string,
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    switch (tool) {
      case "octen_extract": return this.extract(args, key, config, context);
      case "octen_broad_search": return this.broadSearch(args, key, config, context);
      case "octen_image_search": return this.imageSearch(args, key, config, context);
      case "octen_search":
      case "octen_news_search": return this.searchOrNews(tool === "octen_news_search", args, key, config, context);
      default:
        throw new InvalidRequestError(`Unsupported Octen tool: ${tool}`);
    }
  }

  private postOcten(
    path: string,
    key: string,
    body: Record<string, unknown>,
    config: ProviderConfig,
    context: RestAdapterContext | undefined,
    defaultTimeoutMs: number,
  ): Promise<Record<string, unknown>> {
    return postProviderJson(
      resolveProviderEndpoint(config, OCTEN_ROOT, path, OCTEN_SUFFIXES),
      { "X-Api-Key": key },
      body,
      {
        timeoutMs: timeoutOf(config, defaultTimeoutMs),
        signal: context?.signal,
        providerLabel: "Octen",
        checkBusinessError: checkOctenBusinessError,
      },
    );
  }

  private buildWebSearchOptions(args: Record<string, unknown>, options: { limit: number; news: boolean }) {
    const fields: Record<string, unknown> = { count: options.limit };
    const includeDomains = cleanHosts(arrayArg(args, "includeDomains"));
    const excludeDomains = cleanHosts(arrayArg(args, "excludeDomains"));
    const language = arrayArg(args, "language");
    if (includeDomains.length) fields.include_domains = includeDomains;
    if (excludeDomains.length) fields.exclude_domains = excludeDomains;
    if (language.length) fields.language = language;
    const includeText = arrayArg(args, "includeText").slice(0, 5);
    const excludeText = arrayArg(args, "excludeText").slice(0, 5);
    if (!options.news && includeText.length) fields.include_text = includeText;
    if (!options.news && excludeText.length) fields.exclude_text = excludeText;
    const startTime = stringArg(args, "startTime").trim();
    const endTime = stringArg(args, "endTime").trim();
    const freshness = stringArg(args, "freshness");
    const explicitBasis = stringArg(args, "timeBasis").trim().toLowerCase();
    if (startTime) fields.start_time = startTime;
    if (endTime) fields.end_time = endTime;
    if (!startTime && !endTime && FRESHNESS.includes(freshness)) fields.time_range = freshness;
    if (TIME_BASIS.has(explicitBasis)) fields.time_basis = explicitBasis;
    else if (options.news && (startTime || endTime || FRESHNESS.includes(freshness))) fields.time_basis = "published";

    const resultType = stringArg(args, "resultType").trim().toLowerCase();
    if (!options.news && RESULT_TYPES.has(resultType) && resultType !== "standard") fields.result_type = resultType;
    const format = stringArg(args, "format").trim().toLowerCase();
    if (!options.news && FORMATS.has(format)) fields.format = format;
    const safesearch = stringArg(args, "safesearch").trim().toLowerCase();
    if (!options.news && SAFESEARCH.has(safesearch)) fields.safesearch = safesearch;
    if (!options.news && args.includeImages === true) fields.include_images = true;
    const highlightMaxTokens = optionalIntArg(args, "highlightMaxTokens", 100, 20_000);
    if (highlightMaxTokens !== undefined) fields.highlight = { enable: true, max_tokens: highlightMaxTokens };

    const fullContent = args.fullContent === true;
    if (fullContent) {
      const maxTokens = optionalIntArg(args, "fullContentMaxTokens", 100, 100_000);
      fields.full_content = { enable: true, ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}) };
    }
    return { fields, includeDomains, excludeDomains, fullContent };
  }

  private async searchOrNews(
    news: boolean,
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const query = requireNonBlankQuery(args, "query", news ? "octen_news_search" : "octen_search");
    const limit = intArg(args, "limit", 6, 1, MAX_RESULTS);
    const { fields, includeDomains, excludeDomains, fullContent } = this.buildWebSearchOptions(args, { limit, news });
    const body: Record<string, unknown> = { query, ...fields };
    if (!news) {
      const userLocation = octenUserLocation(args);
      if (userLocation) body.user_location = userLocation;
    }
    const premier = !news && args.premier === true;
    const domainFiltered = includeDomains.length || excludeDomains.length || /(?:^|[\s(])-?site:/i.test(query);
    const wantsSubjects = news && !domainFiltered && args.subjects !== false && (
      args.subjects === true || typeof args.subjectsCount === "number" || typeof args.subjectsMaxSubNews === "number"
    );
    if (news && !wantsSubjects) body.subjects = { enable: false };
    if (wantsSubjects) {
      const count = optionalIntArg(args, "subjectsCount", 1, MAX_NEWS_SUBJECTS);
      const maxSubNews = optionalIntArg(args, "subjectsMaxSubNews", 1, 20);
      body.subjects = {
        enable: true,
        ...(count !== undefined ? { count } : {}),
        ...(maxSubNews !== undefined ? { max_sub_news: maxSubNews } : {}),
      };
    }

    const path = news ? "/news-search" : premier ? "/search-premier" : "/search";
    const data = await this.postOcten(path, key, body, config, context, fullContent || premier ? 35_000 : 15_000);
    const payload = objectRecord(data.data);
    const results = payload.results;
    const subjects = wantsSubjects && Array.isArray(payload.subjects) && payload.subjects.length ? payload.subjects : undefined;
    const maxChars = fullContent ? FULL_CONTENT_MAX_CHARS : DEFAULT_ITEM_TEXT_CHARS;
    return {
      items: Array.isArray(results) ? results.slice(0, limit).map((row) => normalizeOctenSearchRow(row, { fullContent, maxChars })) : [],
      ...(subjects ? { subjects } : {}),
      ...octenWarnings(data),
      ...octenUsage(data),
    };
  }

  private async broadSearch(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const query = requireNonBlankQuery(args, "query", "octen_broad_search");
    const limit = intArg(args, "limit", 10, 1, MAX_RESULTS);
    const { fields: searchOptions, fullContent } = this.buildWebSearchOptions(args, { limit, news: false });
    const body: Record<string, unknown> = { query, search_options: searchOptions };
    const maxQueries = optionalIntArg(args, "maxQueries", 1, 30);
    if (maxQueries !== undefined) body.max_queries = maxQueries;

    const data = await this.postOcten("/broad-search", key, body, config, context, fullContent ? 45_000 : 30_000);
    const payload = objectRecord(data.data);
    const maxChars = fullContent ? FULL_CONTENT_MAX_CHARS : DEFAULT_ITEM_TEXT_CHARS;
    const queries = Array.isArray(payload.queries) ? payload.queries.map((q) => (typeof q === "string" ? q.trim() : "")).filter(Boolean) : [];

    const buckets = Array.isArray(payload.search_results)
      ? payload.search_results
          .map((group) => objectRecord(group).results)
          .filter((rows): rows is unknown[] => Array.isArray(rows) && rows.length > 0)
          .map((rows) => rows.map((row) => normalizeOctenSearchRow(row, { fullContent, maxChars })))
      : Array.isArray(payload.results)
        ? [payload.results.map((row) => normalizeOctenSearchRow(row, { fullContent, maxChars }))]
        : [];

    return {
      items: interleaveBuckets(buckets, limit, (item) => item.url || undefined),
      ...(queries.length ? { queries } : {}),
      ...octenWarnings(data),
      ...octenUsage(data),
    };
  }

  private async imageSearch(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const query = stringArg(args, "query").trim();
    const imageUrl = stringArg(args, "imageUrl").trim();
    if (query && imageUrl) throw new InvalidRequestError("octen_image_search accepts either query or imageUrl, not both");
    if (!query && !imageUrl) throw new InvalidRequestError("octen_image_search requires query or imageUrl");
    if (imageUrl) validateFetchTargetUrl(imageUrl, "octen_image_search");

    const limit = intArg(args, "limit", 10, 1, MAX_IMAGE_RESULTS);
    const body: Record<string, unknown> = {
      inputs: imageUrl ? [{ type: "image", url: imageUrl }] : [{ type: "text", data: query }],
      count: limit,
    };
    const includeDomains = cleanHosts(arrayArg(args, "includeDomains")).slice(0, 10);
    const excludeDomains = cleanHosts(arrayArg(args, "excludeDomains")).slice(0, 10);
    if (includeDomains.length) body.include_domains = includeDomains;
    if (excludeDomains.length) body.exclude_domains = excludeDomains;
    const safesearch = stringArg(args, "safesearch").trim().toLowerCase();
    if (SAFESEARCH.has(safesearch)) body.safesearch = safesearch;
    const userLocation = octenUserLocation(args);
    if (userLocation) body.user_location = userLocation;

    const data = await this.postOcten("/image-search", key, body, config, context, 25_000);
    const results = objectRecord(data.data).results;
    const items = Array.isArray(results)
      ? results.map(normalizeOctenImage).filter((item): item is ImageSearchItem => item !== undefined).slice(0, limit)
      : [];
    return { items, ...octenWarnings(data), ...octenUsage(data) };
  }

  private async extract(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const urls = collectValidatedUrls(args, "octen_extract", 20);
    const body: Record<string, unknown> = { urls };
    for (const field of ["mode", "query", "format"] as const) {
      if (stringArg(args, field).trim()) body[field] = stringArg(args, field).trim();
    }
    if (typeof args.maxAgeSeconds === "number" && Number.isFinite(args.maxAgeSeconds)) body.max_age_seconds = args.maxAgeSeconds;
    const perUrlTimeout = numberValue(args.timeout);
    if (perUrlTimeout !== undefined) body.timeout = perUrlTimeout;

    const linkScope = stringArg(args, "includeLinksScope").trim().toLowerCase();
    const linkMax = optionalIntArg(args, "includeLinksMax", 1, 1_000);
    if (args.includeLinks === true || LINK_SCOPES.has(linkScope) || linkMax !== undefined) {
      body.include_links = {
        ...(LINK_SCOPES.has(linkScope) ? { scope: linkScope } : {}),
        ...(linkMax !== undefined ? { max_links: linkMax } : {}),
      };
    }
    if (args.includeHtml === true) {
      body.include_html = { type: "raw" };
    } else if (typeof args.includeHtml === "string") {
      const htmlType = args.includeHtml.trim().toLowerCase();
      if (HTML_TYPES.has(htmlType)) body.include_html = { type: htmlType };
      else if (htmlType) throw new InvalidRequestError('octen_extract includeHtml must be boolean, "raw", or "sanitized"');
    }
    if (args.includeBrand === true) body.include_brand = {};
    if (args.includeImages === true) body.include_images = true;
    if (args.includeVideos === true) body.include_videos = true;
    if (args.includeAudio === true) body.include_audio = true;

    const defaultTimeoutMs = Math.max(args.includeBrand === true ? 90_000 : 70_000, (perUrlTimeout ?? 30) * 1000 + 15_000);
    const data = await this.postOcten("/extract", key, body, config, context, defaultTimeoutMs);
    const rows = objectRecord(data.data).results;
    const pages = Array.isArray(rows) ? rows.map(objectRecord) : [];
    const matcher = createRequestedUrlMatcher(urls);

    const batchPages: NormalizedFetchPage[] = [];
    const batchErrors: NormalizedFetchPageError[] = [];
    const failed: Array<{ url: unknown; error: unknown }> = [];
    const resolvedModes: Record<string, string> = {};
    const pageExtras: Array<Record<string, unknown>> = [];
    const renderMeta: Array<{
      resolvedMode?: string;
      brandSummary?: string;
      images: string[];
      videos: string[];
      audio: string[];
    }> = [];
    const seenPageUrls = new Set<string>();
    const seenErrorUrls = new Set<string>();

    for (const page of pages) {
      const content = pageText(page);
      const html = stringValue(objectRecord(page.html).content)?.trim();
      const brand = page.brand && typeof page.brand === "object" && !Array.isArray(page.brand)
        ? page.brand as Record<string, unknown>
        : undefined;
      const brandSummary = brand ? formatBrandSummary(brand) : "";
      const coverImage = stringValue(objectRecord(page.cover_image).url)?.trim();
      const images = extractMediaUrls(page.images);
      const videos = extractMediaUrls(page.videos);
      const audio = extractMediaUrls(page.audio);
      const resolvedMode = stringValue(page.resolved_mode)?.trim();
      const bodyText = content || (args.includeHtml ? html ?? "" : "") || (args.includeBrand ? brandSummary : "");
      const rawUrl = stringValue(page.url)?.trim();
      const canonicalUrl = matcher.match(rawUrl) ?? (pages.length === 1 && urls.length === 1 ? urls[0] : undefined) ?? rawUrl;

      if (page.status === "success" && bodyText) {
        const url = canonicalUrl ?? "";
        const title = stringValue(page.title)?.trim();
        const date = pickDate(page, ["time_published", "published_date", "published_at", "date"], { resolveRelative: true });
        const linkLines = (Array.isArray(page.links) ? page.links.map(objectRecord) : [])
          .map((link) => {
            const href = stringValue(link.url)?.trim();
            if (!href) return "";
            const anchor = stringValue(link.anchor_text)?.trim();
            return anchor ? `- ${anchor}: ${href}` : `- ${href}`;
          })
          .filter(Boolean);

        if (url && !seenPageUrls.has(url)) {
          seenPageUrls.add(url);
          const excerptOnly = !(typeof page.full_content === "string" && page.full_content.trim())
            && Array.isArray(page.highlights) && page.highlights.length > 0;
          batchPages.push({
            url,
            ...(rawUrl && rawUrl !== url ? { finalUrl: rawUrl } : {}),
            ...(title ? { title } : {}),
            ...(date ? { date } : {}),
            text: bodyText,
            ...(linkLines.length ? { links: linkLines } : {}),
            ...(excerptOnly ? { excerptOnly: true, coverage: "excerpt" as const } : { coverage: "full" as const }),
          });
          if (resolvedMode) resolvedModes[url] = resolvedMode;
          const allImages = coverImage ? [coverImage, ...images.filter((u) => u !== coverImage)] : images;
          renderMeta.push({
            ...(resolvedMode ? { resolvedMode } : {}),
            ...(brandSummary && content ? { brandSummary } : {}),
            images: allImages,
            videos,
            audio,
          });
          if (html || brand || coverImage || images.length || videos.length || audio.length) {
            pageExtras.push({
              url,
              ...(resolvedMode ? { resolvedMode } : {}),
              ...(html ? { html } : {}),
              ...(brand ? { brand } : {}),
              ...(coverImage ? { coverImage } : {}),
              ...(images.length ? { images } : {}),
              ...(videos.length ? { videos } : {}),
              ...(audio.length ? { audio } : {}),
            });
          }
        }
      } else {
        const rawErr = stringValue(page.error_message)?.trim() ?? (page.status === "success" ? "empty content" : "extract failed");
        const safeErr = redact(rawErr).slice(0, 500);
        const pageStatus = extractPageStatus(page, rawErr) ?? (/page[\s_]+not[\s_]+found/i.test(rawErr) ? 404 : undefined);
        failed.push({ url: page.url, error: safeErr });
        if (canonicalUrl && !seenPageUrls.has(canonicalUrl) && !seenErrorUrls.has(canonicalUrl)) {
          seenErrorUrls.add(canonicalUrl);
          batchErrors.push({
            url: canonicalUrl,
            error: `Octen extract failed: ${safeErr}`,
            ...(pageStatus !== undefined ? { status: pageStatus } : {}),
          });
        }
      }
    }

    const uniqueModes = new Set(Object.values(resolvedModes));
    const uniformMode = uniqueModes.size === 1 ? Array.from(uniqueModes)[0] : undefined;
    const warnings = collectWarnings(objectRecord(data.meta).warning, objectRecord(data.meta).warnings);

    return finalizeBatchFetch({
      label: "Octen extract",
      requestedUrls: urls,
      pages: batchPages,
      errors: batchErrors,
      warnings,
      formatSection: (page, index) => {
        const meta = renderMeta[index];
        return formatOctenExtractedSection({
          ...(page.title ? { title: page.title } : {}),
          url: page.finalUrl ?? page.url,
          ...(page.date ? { date: page.date } : {}),
          ...(meta?.resolvedMode ? { resolvedMode: meta.resolvedMode } : {}),
          body: page.text,
          ...(page.links?.length ? { links: page.links } : {}),
          ...(meta?.brandSummary ? { brandSummary: meta.brandSummary } : {}),
          ...(meta?.images.length ? { images: meta.images } : {}),
          ...(meta?.videos.length ? { videos: meta.videos } : {}),
          ...(meta?.audio.length ? { audio: meta.audio } : {}),
        });
      },
      extra: {
        ...(failed.length ? { failed } : {}),
        ...(uniformMode ? { resolvedMode: uniformMode } : {}),
        ...(Object.keys(resolvedModes).length ? { resolvedModes } : {}),
        ...(pageExtras.length ? { pages: pageExtras } : {}),
        ...octenUsage(data),
      },
    });
  }
}
