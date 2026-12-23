import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { HttpError, InvalidRequestError, keyFaultStatusFromToolText, TargetPageError } from "../../errors.js";
import { extractPageStatus } from "../../fetching.js";
import { redact } from "../../provenance.js";
import type {
  ImageSearchItem, NormalizedFetchPage, NormalizedFetchPageError, ProviderConfig, SearchItem,
} from "../../types.js";
import {
  cleanHosts, collectValidatedUrls, endpointOf, formatExtractedPage, postJson, READ_ONLY_OPEN, searchTool, timeoutOf,
  validateFetchTargetUrl, type RestAdapter, type RestAdapterContext,
} from "../base.js";
import {
  arrayArg, DEFAULT_ITEM_TEXT_CHARS, intArg, normalizeItem, numberValue, objectRecord, optionalIntArg, stringArg,
  stringValue,
} from "../normalize.js";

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
    { type: "string", minLength: 2, maxLength: 2, description: "ISO 3166-1 alpha-2 country code (e.g. \"US\")" },
    {
      type: "object",
      properties: {
        country: { type: "string", minLength: 2, maxLength: 2, description: "ISO 3166-1 alpha-2 country code" },
        city: { type: "string", minLength: 1 },
        region: { type: "string", minLength: 1 },
        timezone: { type: "string", minLength: 1, description: "IANA time zone (e.g. \"America/Los_Angeles\")" },
      },
      additionalProperties: false,
    },
  ],
  description: "Approximate user location for geo-localized results: ISO 3166-1 alpha-2 country code (e.g. \"US\") or { country, city, region, timezone }",
};

/** Keep provider metering separate from monetary charges, including explicitly reported zeroes. */
function octenUsage(response: Record<string, unknown>): { usage?: Record<string, unknown> } {
  const usage = objectRecord(objectRecord(response.meta).usage);
  const fields = (source: Record<string, unknown>, names: string[]) => {
    const values: Record<string, number> = {};
    for (const name of names) {
      const count = source[name];
      if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) values[name] = count;
    }
    return values;
  };
  const counts = fields(usage, ["num_search_queries", "num_subject_search_queries", "full_content_extra_count", "total_urls", "successful_urls"]);
  const byMode = fields(objectRecord(usage.successful_by_mode), ["standard_urls", "advanced_urls"]);
  if (Object.keys(byMode).length) return { usage: { ...counts, successful_by_mode: byMode } };
  return Object.keys(counts).length ? { usage: counts } : {};
}

function octenWarnings(response: Record<string, unknown>): { warnings?: string[] } {
  const raw = stringValue(objectRecord(response.meta).warning)?.trim();
  return raw ? { warnings: [raw] } : {};
}

function octenUserLocation(args: Record<string, unknown>): Record<string, string> | undefined {
  const raw = args.userLocation;
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw === "string") {
    const country = raw.trim().toUpperCase();
    if (!country) return undefined;
    if (!/^[A-Z]{2}$/.test(country)) {
      throw new InvalidRequestError("userLocation country must be a 2-letter ISO 3166-1 alpha-2 code");
    }
    return { type: "approximate", country };
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const loc: Record<string, string> = { type: "approximate" };
    const country = stringArg(obj, "country").trim().toUpperCase();
    if (country) {
      if (!/^[A-Z]{2}$/.test(country)) {
        throw new InvalidRequestError("userLocation.country must be a 2-letter ISO 3166-1 alpha-2 code");
      }
      loc.country = country;
    }
    const city = stringArg(obj, "city").trim();
    if (city) loc.city = city;
    const region = stringArg(obj, "region").trim();
    if (region) loc.region = region;
    const timezone = stringArg(obj, "timezone").trim();
    if (timezone) loc.timezone = timezone;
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
  const item = normalizeItem({ ...record, text }, { dateKeys: ["time_published"], maxChars: options.maxChars });
  const coverImage = normalizeOctenSearchImage(record.cover_image);
  const images = Array.isArray(record.images)
    ? record.images.map(normalizeOctenSearchImage).filter((img): img is { url: string; description?: string } => img !== undefined)
    : [];
  return {
    ...item,
    ...(coverImage ? { coverImage } : {}),
    ...(images.length ? { images } : {}),
  };
}

function normalizeOctenImage(row: unknown): ImageSearchItem {
  const item = objectRecord(row);
  const imageUrl = stringValue(item.url)?.trim() ?? "";
  const sourcePage = stringValue(item.source_page)?.trim() ?? "";
  const title = stringValue(item.title)?.trim() || imageUrl;
  const text = stringValue(item.description)?.trim() || stringValue(item.title)?.trim() || "";
  const thumbnailUrl = stringValue(item.thumbnail)?.trim();
  const width = numberValue(item.width);
  const height = numberValue(item.height);
  return {
    title,
    url: sourcePage,
    text,
    imageUrl,
    ...(thumbnailUrl ? { thumbnailUrl } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  };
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
  if (logoUrl) {
    lines.push(`- Logo: ${logoUrl.startsWith("data:") && logoUrl.length > 120 ? `${logoUrl.slice(0, 120)}...` : logoUrl}`);
  }
  const colors = objectRecord(brand.colors);
  const colorParts = Object.entries(colors)
    .filter(([, val]) => typeof val === "string" && val.trim())
    .map(([k, val]) => `${k}=${String(val).trim()}`);
  if (colorParts.length) lines.push(`- Colors: ${colorParts.join(", ")}`);
  if (Array.isArray(brand.fonts) && brand.fonts.length) {
    const seenFonts = new Set<string>();
    const fontParts: string[] = [];
    for (const rawFont of brand.fonts) {
      const f = objectRecord(rawFont);
      const family = stringValue(f.family)?.trim();
      if (!family) continue;
      const role = stringValue(f.role)?.trim();
      const label = role ? `${family} (${role})` : family;
      if (!seenFonts.has(label)) {
        seenFonts.add(label);
        fontParts.push(label);
      }
    }
    if (fontParts.length) lines.push(`- Fonts: ${fontParts.join(", ")}`);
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

const SENTENCE_STARTERS = new Set([
  "The", "It", "Its", "In", "He", "She", "They", "We", "This", "That", "These", "Those",
  "There", "Here", "However", "Also", "After", "Before", "When", "While", "Since",
  "Although", "Though", "Because", "During", "But", "And", "Or", "Yet", "If", "Once",
  "Then", "Now", "Today", "Later", "Earlier", "Many", "Some", "Most", "All", "Both",
  "Each", "Such", "According", "Following", "Despite", "Between", "Under", "Over",
  "Through", "His", "Her", "Their", "Our", "No", "Not", "Only", "Still", "Even", "Just",
  "An", "One", "Two", "Three", "New", "Other", "Another", "Afterward", "Meanwhile",
]);

const EXTRACT_TOOL: Tool = {
  name: "octen_extract",
  title: "Octen Extract",
  description: "Read 1-20 known URLs through Octen's Extract API as clean Markdown, or only the passages relevant to a query. mode=advanced tries harder on difficult pages; failed URLs are not billed.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", minLength: 1, description: "Single public http(s) URL" },
      urls: { type: "array", minItems: 1, maxItems: 20, items: { type: "string", minLength: 1, maxLength: 2048 } },
      mode: { type: "string", enum: ["standard", "advanced", "auto"], default: "standard" },
      query: { type: "string", maxLength: 500, description: "Return only passages relevant to this instead of the whole page" },
      format: { type: "string", enum: ["markdown", "text"], default: "markdown" },
      maxAgeSeconds: { type: "integer", minimum: 300, maximum: 31_536_000, description: "Re-fetch pages cached longer than this" },
      timeout: { type: "integer", minimum: 1, maximum: 60, description: "Per-URL timeout in seconds" },
      includeLinks: { type: "boolean", default: false, description: "Return deduplicated page links alongside extracted content" },
      includeLinksScope: { type: "string", enum: ["prefer_internal", "prefer_external"], description: "Link prioritization when includeLinks is enabled" },
      includeLinksMax: { type: "integer", minimum: 1, maximum: 1_000, description: "Max links per URL when includeLinks is enabled (default 200)" },
      includeHtml: {
        anyOf: [
          { type: "boolean" },
          { type: "string", enum: ["raw", "sanitized"] },
        ],
        description: "Return page HTML (free): true/\"raw\" for raw HTML, or \"sanitized\" to strip scripts",
      },
      includeBrand: { type: "boolean", default: false, description: "Return detected brand metadata (name, color scheme, logo, colors, fonts; free, may add latency)" },
      includeImages: { type: "boolean", default: false, description: "Return image URLs detected on each page" },
      includeVideos: { type: "boolean", default: false, description: "Return video URLs detected on each page" },
      includeAudio: { type: "boolean", default: false, description: "Return audio URLs detected on each page" },
    },
    additionalProperties: false,
  },
  annotations: READ_ONLY_OPEN,
};

const IMAGE_SEARCH_TOOL: Tool = {
  name: "octen_image_search",
  title: "Octen Image Search",
  description: "Search Octen's web image index by text query OR reverse-image search by public http(s) imageUrl. Returns direct image URLs, source pages, thumbnails, and dimensions.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", minLength: 1, maxLength: 500, description: "Text query for image search (mutually exclusive with imageUrl)" },
      imageUrl: { type: "string", minLength: 1, description: "Public http(s) image URL for reverse image search (mutually exclusive with query)" },
      limit: { type: "integer", minimum: 1, maximum: MAX_IMAGE_RESULTS, default: 10, description: "Max image results to return (API max 30)" },
      includeDomains: { type: "array", items: { type: "string", maxLength: 60 }, maxItems: 10, description: "Domains to include, matched against source_page URL (max 10)" },
      excludeDomains: { type: "array", items: { type: "string", maxLength: 60 }, maxItems: 10, description: "Domains to exclude, matched against source_page URL (max 10)" },
      userLocation: USER_LOCATION_SCHEMA,
      safesearch: { type: "string", enum: ["strict", "off"], default: "strict", description: "Explicit content filter" },
    },
    additionalProperties: false,
  },
  annotations: READ_ONLY_OPEN,
};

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
      (match, left: string, right: string) => {
        if (left.endsWith(")") || /^(?:19|20)\d\d$/.test(left) || SENTENCE_STARTERS.has(right)) {
          return `${left}. ${right}`;
        }
        return match;
      },
    );
}

// Octen highlights drop the space after commas and sentence ends ("Shorncliffe,Brisbane", "2016.The").
// URLs, inline code spans, multi-dot domains (docs.Python.org), dotted identifiers (React.Component),
// numbers (1,000), and abbreviations (U.S.) are left intact.
export function spaced(text: string): string {
  const parts = text.split(PROTECTED_SPAN);
  return parts.map((part, index) => (index % 2 === 1 ? part : spaceSegment(part, index > 0))).join("");
}

export class OctenAdapter implements RestAdapter {
  tools(): Tool[] {
    const search = searchTool(
      "octen_search",
      "Octen Search",
      "Search Octen's live web index; each result carries a query-relevant highlight. Fast per call.",
      {
        query: { type: "string", minLength: 1, maxLength: 1000 },
        limit: SEARCH_LIMIT,
        includeDomains: { type: "array", items: { type: "string", maxLength: 60 }, maxItems: 1200 },
        excludeDomains: { type: "array", items: { type: "string", maxLength: 60 }, maxItems: 1200 },
        includeText: { type: "array", maxItems: 5, items: { type: "string", maxLength: 30 }, description: "Strings that must appear in result page text" },
        excludeText: { type: "array", maxItems: 5, items: { type: "string", maxLength: 30 }, description: "Strings that must not appear in result page text" },
        freshness: { type: "string", enum: FRESHNESS },
        timeBasis: { type: "string", enum: ["auto", "published", "crawled"], description: "Timestamp field used for time filtering" },
        startTime: { type: "string", description: "Start time filter (ISO 8601; overrides freshness)" },
        endTime: { type: "string", description: "End time filter (ISO 8601; overrides freshness)" },
        language: { type: "array", items: { type: "string", minLength: 2, maxLength: 2 }, description: "ISO 639-1 codes, such as [\"zh\"]" },
        userLocation: USER_LOCATION_SCHEMA,
        resultType: { type: "string", enum: ["standard", "dynamic"], default: "standard", description: "standard returns up to count; dynamic returns only relevant results with adaptive highlights" },
        highlightMaxTokens: { type: "integer", minimum: 100, maximum: 20_000, description: "Max tokens per highlight snippet" },
        format: { type: "string", enum: ["text", "markdown"], description: "Highlight formatting mode" },
        safesearch: { type: "string", enum: ["strict", "off"], description: "Explicit content filter" },
        includeImages: { type: "boolean", default: false, description: "Include cover_image and in-body image metadata on each result" },
        fullContent: { type: "boolean", default: false, description: "Return each page's full content instead of a highlight" },
        fullContentMaxTokens: { type: "integer", minimum: 100, maximum: 100_000, description: "Token cap per page when fullContent is on" },
        premier: { type: "boolean", default: false, description: "Use Octen's /search-premier endpoint for higher-precision ranking" },
      },
    );
    const news = searchTool("octen_news_search", "Octen News Search",
      "Search live news articles by publication time with optional subject grouping and full content.", {
        query: { type: "string", minLength: 1, maxLength: 500 },
        limit: SEARCH_LIMIT,
        includeDomains: { type: "array", items: { type: "string", maxLength: 60 }, maxItems: 1200 },
        excludeDomains: { type: "array", items: { type: "string", maxLength: 60 }, maxItems: 1200 },
        freshness: { type: "string", enum: FRESHNESS },
        startTime: { type: "string", description: "Start time filter (ISO 8601; overrides freshness)" },
        endTime: { type: "string", description: "End time filter (ISO 8601; overrides freshness)" },
        language: { type: "array", items: { type: "string", minLength: 2, maxLength: 2 } },
        highlightMaxTokens: { type: "integer", minimum: 100, maximum: 20_000, description: "Max tokens per highlight snippet" },
        fullContent: { type: "boolean", default: false, description: "Return each article's full content instead of a highlight" },
        fullContentMaxTokens: { type: "integer", minimum: 100, maximum: 100_000, description: "Token cap per article when fullContent is on" },
        subjects: { type: "boolean", default: false, description: "Group coverage into subjects. Disabled for domain-filtered news." },
        subjectsCount: { type: "integer", minimum: 1, maximum: MAX_NEWS_SUBJECTS, description: "Max subject groups when subjects=true (1-5)" },
        subjectsMaxSubNews: { type: "integer", minimum: 1, maximum: 20, description: "Max sub-articles per subject group when subjects=true" },
      });
    const broadSearch = searchTool(
      "octen_broad_search",
      "Octen Broad Search",
      "Decompose a complex query into multiple sub-queries and search them concurrently for broad recall across angles. Billed per executed sub-query.",
      {
        query: { type: "string", minLength: 1, maxLength: 1000 },
        limit: { type: "integer", minimum: 1, maximum: MAX_RESULTS, default: 10, description: "Max deduplicated results to return across sub-queries" },
        maxQueries: { type: "integer", minimum: 1, maximum: 30, default: 5, description: "Upper bound on generated sub-queries (1-30)" },
        includeDomains: { type: "array", items: { type: "string", maxLength: 60 }, maxItems: 1200 },
        excludeDomains: { type: "array", items: { type: "string", maxLength: 60 }, maxItems: 1200 },
        includeText: { type: "array", maxItems: 5, items: { type: "string", maxLength: 30 }, description: "Strings that must appear in result page text" },
        excludeText: { type: "array", maxItems: 5, items: { type: "string", maxLength: 30 }, description: "Strings that must not appear in result page text" },
        freshness: { type: "string", enum: FRESHNESS },
        timeBasis: { type: "string", enum: ["auto", "published", "crawled"], description: "Timestamp field used for time filtering" },
        startTime: { type: "string", description: "Start time filter (ISO 8601; overrides freshness)" },
        endTime: { type: "string", description: "End time filter (ISO 8601; overrides freshness)" },
        language: { type: "array", items: { type: "string", minLength: 2, maxLength: 2 }, description: "ISO 639-1 codes, such as [\"en\", \"zh\"]" },
        resultType: { type: "string", enum: ["standard", "dynamic"], default: "standard" },
        highlightMaxTokens: { type: "integer", minimum: 100, maximum: 20_000 },
        format: { type: "string", enum: ["text", "markdown"] },
        safesearch: { type: "string", enum: ["strict", "off"] },
        includeImages: { type: "boolean", default: false },
        fullContent: { type: "boolean", default: false },
        fullContentMaxTokens: { type: "integer", minimum: 100, maximum: 100_000 },
      },
    );
    return [search, news, broadSearch, IMAGE_SEARCH_TOOL, EXTRACT_TOOL];
  }

  async call(
    tool: string,
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    if (tool === "octen_extract") return this.extract(args, key, config, context);
    if (tool === "octen_broad_search") return this.broadSearch(args, key, config, context);
    if (tool === "octen_image_search") return this.imageSearch(args, key, config, context);
    if (tool !== "octen_search" && tool !== "octen_news_search") {
      throw new InvalidRequestError(`Unsupported Octen tool: ${tool}`);
    }
    return this.searchOrNews(tool === "octen_news_search", args, key, config, context);
  }

  private buildWebSearchOptions(
    args: Record<string, unknown>,
    options: { limit: number; news: boolean },
  ): {
    fields: Record<string, unknown>;
    includeDomains: string[];
    excludeDomains: string[];
    fullContent: boolean;
  } {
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
    if (!startTime && !endTime && FRESHNESS.includes(freshness)) {
      fields.time_range = freshness;
    }
    if (TIME_BASIS.has(explicitBasis)) {
      fields.time_basis = explicitBasis;
    } else if (options.news && (startTime || endTime || FRESHNESS.includes(freshness))) {
      fields.time_basis = "published";
    }
    const resultType = stringArg(args, "resultType").trim().toLowerCase();
    if (!options.news && RESULT_TYPES.has(resultType) && resultType !== "standard") fields.result_type = resultType;
    const format = stringArg(args, "format").trim().toLowerCase();
    if (!options.news && FORMATS.has(format)) fields.format = format;
    const safesearch = stringArg(args, "safesearch").trim().toLowerCase();
    if (!options.news && SAFESEARCH.has(safesearch)) fields.safesearch = safesearch;
    if (!options.news && args.includeImages === true) fields.include_images = true;
    const highlightMaxTokens = optionalIntArg(args, "highlightMaxTokens", 100, 20_000);
    if (highlightMaxTokens !== undefined) {
      fields.highlight = {
        enable: true,
        max_tokens: highlightMaxTokens,
      };
    }
    const fullContent = args.fullContent === true;
    if (fullContent) {
      fields.full_content = {
        enable: true,
        ...(typeof args.fullContentMaxTokens === "number" && Number.isFinite(args.fullContentMaxTokens)
          ? { max_tokens: Math.min(100_000, Math.max(100, Math.round(args.fullContentMaxTokens))) }
          : {}),
      };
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
    const limit = intArg(args, "limit", 6, 1, MAX_RESULTS);
    const { fields, includeDomains, excludeDomains, fullContent } = this.buildWebSearchOptions(args, { limit, news });
    const body: Record<string, unknown> = { query: stringArg(args, "query"), ...fields };
    if (!news) {
      const userLocation = octenUserLocation(args);
      if (userLocation) body.user_location = userLocation;
    }
    const premier = !news && args.premier === true;
    // News subjects come from the full index even on a domain-restricted request.
    const domainFiltered = includeDomains.length || excludeDomains.length || /(?:^|[\s(])-?site:/i.test(stringArg(args, "query"));
    const wantsSubjects = news && !domainFiltered && args.subjects !== false && (
      args.subjects === true
      || typeof args.subjectsCount === "number"
      || typeof args.subjectsMaxSubNews === "number"
    );
    if (news && !wantsSubjects) body.subjects = { enable: false };
    if (wantsSubjects) {
      body.subjects = {
        enable: true,
        ...(typeof args.subjectsCount === "number" && Number.isFinite(args.subjectsCount)
          ? { count: Math.min(MAX_NEWS_SUBJECTS, Math.max(1, Math.round(args.subjectsCount))) }
          : {}),
        ...(typeof args.subjectsMaxSubNews === "number" && Number.isFinite(args.subjectsMaxSubNews)
          ? { max_sub_news: Math.min(20, Math.max(1, Math.round(args.subjectsMaxSubNews))) }
          : {}),
      };
    }
    const path = news ? "/news-search" : premier ? "/search-premier" : "/search";
    const data = checked(await postJson(endpointOf(config, "https://api.octen.ai", path), { "X-Api-Key": key }, body, {
      timeoutMs: timeoutOf(config, fullContent || premier ? 35_000 : 15_000),
      signal: context?.signal,
    }));
    const payload = objectRecord(data.data);
    const results = payload.results;
    const subjects = wantsSubjects && Array.isArray(payload.subjects) && payload.subjects.length ? payload.subjects : undefined;
    const maxChars = fullContent ? FULL_CONTENT_MAX_CHARS : DEFAULT_ITEM_TEXT_CHARS;
    return {
      items: Array.isArray(results)
        ? results.slice(0, limit).map((row) => normalizeOctenSearchRow(row, { fullContent, maxChars }))
        : [],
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
    const query = stringArg(args, "query").trim();
    if (!query) throw new InvalidRequestError("octen_broad_search requires a non-empty query");
    const limit = intArg(args, "limit", 10, 1, MAX_RESULTS);
    const { fields: searchOptions, fullContent } = this.buildWebSearchOptions(args, { limit, news: false });
    const body: Record<string, unknown> = { query, search_options: searchOptions };
    const maxQueries = optionalIntArg(args, "maxQueries", 1, 30);
    if (maxQueries !== undefined) body.max_queries = maxQueries;
    const data = checked(await postJson(endpointOf(config, "https://api.octen.ai", "/broad-search"), { "X-Api-Key": key }, body, {
      timeoutMs: timeoutOf(config, fullContent ? 45_000 : 30_000),
      signal: context?.signal,
    }));
    const payload = objectRecord(data.data);
    const maxChars = fullContent ? FULL_CONTENT_MAX_CHARS : DEFAULT_ITEM_TEXT_CHARS;
    const queries = Array.isArray(payload.queries)
      ? payload.queries.map((q) => (typeof q === "string" ? q.trim() : "")).filter(Boolean)
      : [];
    const items: Array<ReturnType<typeof normalizeOctenSearchRow>> = [];
    const seenUrls = new Set<string>();
    const addRow = (row: unknown) => {
      if (items.length >= limit) return;
      const normalized = normalizeOctenSearchRow(row, { fullContent, maxChars });
      if (normalized.url) {
        if (seenUrls.has(normalized.url)) return;
        seenUrls.add(normalized.url);
      }
      items.push(normalized);
    };
    if (Array.isArray(payload.search_results)) {
      const groups = payload.search_results
        .map((group) => objectRecord(group).results)
        .filter((rows): rows is unknown[] => Array.isArray(rows) && rows.length > 0);
      const maxLen = groups.reduce((acc, rows) => Math.max(acc, rows.length), 0);
      // Round-robin interleave across sub-query groups so every angle is represented within `limit`.
      for (let rank = 0; rank < maxLen && items.length < limit; rank += 1) {
        for (const rows of groups) {
          if (rank < rows.length) addRow(rows[rank]);
          if (items.length >= limit) break;
        }
      }
    } else if (Array.isArray(payload.results)) {
      for (const row of payload.results) addRow(row);
    }
    return {
      items: items.slice(0, limit),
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
    if (query && imageUrl) {
      throw new InvalidRequestError("octen_image_search accepts either query or imageUrl, not both");
    }
    if (!query && !imageUrl) {
      throw new InvalidRequestError("octen_image_search requires query or imageUrl");
    }
    if (imageUrl) {
      validateFetchTargetUrl(imageUrl, "octen_image_search");
    }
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
    const data = checked(await postJson(endpointOf(config, "https://api.octen.ai", "/image-search"), { "X-Api-Key": key }, body, {
      timeoutMs: timeoutOf(config, 25_000),
      signal: context?.signal,
    }));
    const payload = objectRecord(data.data);
    const results = payload.results;
    return {
      items: Array.isArray(results) ? results.slice(0, limit).map(normalizeOctenImage) : [],
      ...octenWarnings(data),
      ...octenUsage(data),
    };
  }

  private async extract(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const urls = collectValidatedUrls(args, "octen_extract", 20);
    const body: Record<string, unknown> = { urls };
    for (const [source, target] of [["mode", "mode"], ["query", "query"], ["format", "format"]] as const) {
      if (stringArg(args, source).trim()) body[target] = stringArg(args, source).trim();
    }
    if (typeof args.maxAgeSeconds === "number" && Number.isFinite(args.maxAgeSeconds)) body.max_age_seconds = args.maxAgeSeconds;
    const perUrlTimeout = typeof args.timeout === "number" && Number.isFinite(args.timeout) ? args.timeout : undefined;
    if (perUrlTimeout !== undefined) body.timeout = perUrlTimeout;
    const linkScope = stringArg(args, "includeLinksScope").trim().toLowerCase();
    const linkMax = typeof args.includeLinksMax === "number" && Number.isFinite(args.includeLinksMax)
      ? Math.min(1_000, Math.max(1, Math.round(args.includeLinksMax)))
      : undefined;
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
      if (HTML_TYPES.has(htmlType)) {
        body.include_html = { type: htmlType };
      } else if (htmlType) {
        throw new InvalidRequestError('octen_extract includeHtml must be boolean, "raw", or "sanitized"');
      }
    }
    if (args.includeBrand === true) body.include_brand = {};
    if (args.includeImages === true) body.include_images = true;
    if (args.includeVideos === true) body.include_videos = true;
    if (args.includeAudio === true) body.include_audio = true;
    const defaultTimeoutMs = Math.max(args.includeBrand === true ? 90_000 : 70_000, (perUrlTimeout ?? 30) * 1000 + 15_000);
    const data = checked(await postJson(endpointOf(config, "https://api.octen.ai", "/extract"), { "X-Api-Key": key }, body, {
      timeoutMs: timeoutOf(config, defaultTimeoutMs),
      signal: context?.signal,
    }));
    const rows = ((data.data as { results?: unknown } | undefined)?.results ?? []) as unknown[];
    const pages = Array.isArray(rows) ? rows.map(objectRecord) : [];
    const matchRequestedUrl = buildOctenUrlMatcher(urls);
    const succeeded: Array<{
      page: Record<string, unknown>;
      canonicalUrl?: string;
      text: string;
      resolvedMode?: string;
      html?: string;
      brand?: Record<string, unknown>;
      brandSummary?: string;
      coverImage?: string;
      images: string[];
      videos: string[];
      audio: string[];
    }> = [];
    const failed: Array<{ url: unknown; error: unknown }> = [];
    const batchErrors: NormalizedFetchPageError[] = [];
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
      const bodyText = content
        || (args.includeHtml ? html ?? "" : "")
        || (args.includeBrand ? brandSummary : "");
      const rawUrl = stringValue(page.url)?.trim();
      const canonicalUrl = matchRequestedUrl(rawUrl)
        ?? (pages.length === 1 && urls.length === 1 ? urls[0] : undefined)
        ?? rawUrl;
      if (page.status === "success" && bodyText) {
        if (canonicalUrl) seenPageUrls.add(canonicalUrl);
        succeeded.push({
          page,
          ...(canonicalUrl ? { canonicalUrl } : {}),
          text: bodyText,
          ...(resolvedMode ? { resolvedMode } : {}),
          ...(html ? { html } : {}),
          ...(brand ? { brand } : {}),
          ...(brandSummary && content ? { brandSummary } : {}),
          ...(coverImage ? { coverImage } : {}),
          images,
          videos,
          audio,
        });
      } else {
        const rawErr = stringValue(page.error_message)?.trim()
          ?? (page.status === "success" ? "empty content" : "extract failed");
        const safeErr = redact(rawErr).slice(0, 500);
        const pageStatus = extractPageStatus(page, rawErr)
          ?? (/page[\s_]+not[\s_]+found/i.test(rawErr) ? 404 : undefined);
        failed.push({
          url: page.url,
          error: safeErr,
        });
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
    for (const reqUrl of urls) {
      if (!seenPageUrls.has(reqUrl) && !seenErrorUrls.has(reqUrl)) {
        seenErrorUrls.add(reqUrl);
        batchErrors.push({
          url: reqUrl,
          error: "Octen extract omitted target page from response",
        });
      }
    }
    if (!succeeded.length) {
      // A batch answers 200 while every URL failed; the failure belongs to the page.
      const firstFailed = pages.find((page) => page.status !== "success") ?? pages[0];
      const rawReason = stringValue(firstFailed?.error_message)?.trim() ?? "no content";
      const reason = redact(rawReason).slice(0, 500);
      const sharedStatus = batchErrors.length > 0 && batchErrors.every((entry) => entry.status === batchErrors[0]!.status)
        ? batchErrors[0]!.status
        : undefined;
      throw new TargetPageError(
        `Octen extract failed: ${reason}`,
        sharedStatus,
        batchErrors.length ? batchErrors : undefined,
      );
    }
    const batchPages: NormalizedFetchPage[] = [];
    const seenBatchPages = new Set<string>();
    const resolvedModes: Record<string, string> = {};
    const pageExtras: Array<Record<string, unknown>> = [];
    const sections = succeeded.map((entry) => {
      const { page, canonicalUrl, text: bodyText, resolvedMode, html, brand, brandSummary, coverImage, images, videos, audio } = entry;
      const title = stringValue(page.title)?.trim();
      const rawUrl = stringValue(page.url)?.trim();
      const url = canonicalUrl ?? rawUrl;
      const date = stringValue(page.time_published)?.trim();
      const links = Array.isArray(page.links) ? page.links.map(objectRecord) : [];
      const linkLines = links
        .map((link) => {
          const href = stringValue(link.url)?.trim();
          if (!href) return "";
          const anchor = stringValue(link.anchor_text)?.trim();
          return anchor ? `- ${anchor}: ${href}` : `- ${href}`;
        })
        .filter(Boolean);
      if (url && !seenBatchPages.has(url)) {
        seenBatchPages.add(url);
        batchPages.push({
          url,
          ...(rawUrl && rawUrl !== url ? { finalUrl: rawUrl } : {}),
          ...(title ? { title } : {}),
          ...(date ? { date } : {}),
          text: bodyText,
          ...(linkLines.length ? { links: linkLines } : {}),
        });
        if (resolvedMode) resolvedModes[url] = resolvedMode;
      }
      const allImages = coverImage ? [coverImage, ...images.filter((u) => u !== coverImage)] : images;
      if (html || brand || coverImage || images.length || videos.length || audio.length) {
        pageExtras.push({
          ...(url ? { url } : {}),
          ...(resolvedMode ? { resolvedMode } : {}),
          ...(html ? { html } : {}),
          ...(brand ? { brand } : {}),
          ...(coverImage ? { coverImage } : {}),
          ...(images.length ? { images } : {}),
          ...(videos.length ? { videos } : {}),
          ...(audio.length ? { audio } : {}),
        });
      }
      return formatOctenExtractedSection({
        ...(title ? { title } : {}),
        ...(url ? { url } : {}),
        ...(date ? { date } : {}),
        ...(resolvedMode ? { resolvedMode } : {}),
        body: bodyText,
        ...(linkLines.length ? { links: linkLines } : {}),
        ...(brandSummary ? { brandSummary } : {}),
        ...(allImages.length ? { images: allImages } : {}),
        ...(videos.length ? { videos } : {}),
        ...(audio.length ? { audio } : {}),
      });
    });
    const uniqueModes = new Set(Object.values(resolvedModes));
    const uniformMode = uniqueModes.size === 1 ? Array.from(uniqueModes)[0] : undefined;
    return {
      text: sections.join("\n\n---\n\n"),
      batchPages,
      batchErrors,
      ...(failed.length ? { failed } : {}),
      ...(uniformMode ? { resolvedMode: uniformMode } : {}),
      ...(Object.keys(resolvedModes).length ? { resolvedModes } : {}),
      ...(pageExtras.length ? { pages: pageExtras } : {}),
      ...octenWarnings(data),
      ...octenUsage(data),
    };
  }
}

/** Octen reports some failures (balance, rate limit) as a business code inside a 200 body. */
function checked(data: Record<string, unknown>): Record<string, unknown> {
  const rawCode = data.code;
  const raw = typeof rawCode === "number"
    ? rawCode
    : typeof rawCode === "string" && /^\d+$/.test(rawCode.trim())
      ? Number(rawCode.trim())
      : NaN;
  if (raw === 0 || raw === 200) return data;
  const safeMsg = redact(String(data.msg ?? "Octen error")).slice(0, 500);
  let code: number | undefined;
  if (Number.isInteger(raw) && raw >= 400 && raw < 600) {
    code = raw;
  } else {
    // Check semantic text faults before prefix-slicing 5-digit business codes so quota/rate errors map accurately.
    code = keyFaultStatusFromToolText(safeMsg, "search")
      ?? (/balance|credit|quota|insufficient|余额/i.test(safeMsg)
        ? 402
        : /rate[\s_-]?limit|too[\s_-]?many|qps|throttl/i.test(safeMsg)
          ? 429
          : /auth|api[\s_-]?key|unauthorized|invalid[\s_-]?token/i.test(safeMsg)
            ? 401
            : undefined);
    if (code === undefined && Number.isInteger(raw) && raw >= 4_000) {
      const prefix = Number(String(raw).slice(0, 3));
      if (prefix >= 400 && prefix < 600) code = prefix;
    }
    code ??= 502;
  }
  // Octen uses code 403 for insufficient account balance; map it to 402 so rotation marks the slot exhausted.
  if (code === 403 && /balance|credit|quota|insufficient|余额/i.test(safeMsg)) {
    code = 402;
  }
  throw new HttpError(`HTTP ${code}: ${safeMsg}`, code);
}

function stripOctenTrailingSlash(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.pathname.length > 1 && parsed.pathname.endsWith("/")) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, "");
    }
    return parsed.toString();
  } catch {
    return rawUrl.replace(/\/+$/, "");
  }
}

function buildOctenUrlMatcher(urls: readonly string[]): (candidate: string | undefined) => string | undefined {
  const byExact = new Set(urls);
  const byCanonical = new Map<string, string>();
  const byNoSlash = new Map<string, string | null>();
  for (const reqUrl of urls) {
    try {
      byCanonical.set(new URL(reqUrl).toString(), reqUrl);
    } catch {
      byCanonical.set(reqUrl, reqUrl);
    }
    const noSlash = stripOctenTrailingSlash(reqUrl);
    byNoSlash.set(noSlash, byNoSlash.has(noSlash) ? null : reqUrl);
  }
  return (candidate: string | undefined): string | undefined => {
    if (!candidate) return undefined;
    if (byExact.has(candidate)) return candidate;
    try {
      const hit = byCanonical.get(new URL(candidate).toString());
      if (hit) return hit;
    } catch {
      // Fall through to slash-stripped matching.
    }
    const noSlashHit = byNoSlash.get(stripOctenTrailingSlash(candidate));
    return noSlashHit ?? undefined;
  };
}

function pageText(page: Record<string, unknown>): string {
  if (typeof page.full_content === "string" && page.full_content.trim()) return page.full_content.trim();
  return Array.isArray(page.highlights)
    ? page.highlights.map((item) => (typeof item === "string" ? spaced(item) : "")).filter(Boolean).join("\n\n")
    : "";
}
