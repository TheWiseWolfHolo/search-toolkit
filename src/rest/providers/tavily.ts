import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { HttpError, InvalidRequestError, ProviderFaultError, TargetPageError } from "../../errors.js";
import { extractPageStatus } from "../../fetching.js";
import { redact } from "../../provenance.js";
import type {
  NormalizedFetchPage, NormalizedFetchPageError, ProviderConfig, SearchItem,
} from "../../types.js";
import {
  boundedJsonBlock, DEFAULT_MAX_JOB_JSON_CHARS, formatJobStarted, formatJobStatus, validateJobId,
} from "../async-job.js";
import {
  cleanHosts, collectValidatedUrls, formatExtractedPage, MAX_FETCH_URL_LENGTH, READ_ONLY_OPEN,
  searchTool, timeoutOf, validateFetchTargetUrl, type RestAdapter, type RestAdapterContext,
} from "../base.js";
import { createRequestedUrlMatcher, finalizeBatchFetch } from "../batch-fetch.js";
import { getProviderJson, postProviderJson, resolveProviderEndpoint } from "../http.js";
import {
  arrayArg, DEFAULT_ITEM_TEXT_CHARS, isValidImageUrl, normalizeItem, numberValue, objectRecord,
  optionalIntArg, pickDate, stringArg, stringValue,
} from "../normalize.js";
import {
  ACTION_OPEN, assertDateRange, jobStatusTool, requireNonBlankQuery, validateIsoCalendarDate,
} from "../schema.js";

export const TAVILY_API_ROOT = "https://api.tavily.com";
const TAVILY_SUFFIXES = ["/search", "/extract", "/map", "/crawl", "/research"] as const;

const TAVILY_SEARCH_DEPTHS = ["basic", "advanced", "fast", "ultra-fast"] as const;
const TAVILY_TOPICS = ["general", "news", "finance"] as const;
const TAVILY_TIME_RANGES = ["day", "week", "month", "year", "d", "w", "m", "y"] as const;
const TAVILY_EXTRACT_DEPTHS = ["basic", "advanced"] as const;
const TAVILY_FORMATS = ["markdown", "text"] as const;
const TAVILY_RESEARCH_MODELS = ["mini", "pro", "auto"] as const;
const TAVILY_CITATION_FORMATS = ["numbered", "mla", "apa", "chicago"] as const;
const FULL_RAW_CONTENT_MAX_CHARS = 32_000;
const MAX_PAGE_IMAGES = 50;
const UNSUPPORTED_URL_PATTERN = /url\s+is\s+not\s+supported/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function extractValidImages(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    const candidate = typeof entry === "string"
      ? entry.trim()
      : (stringValue(objectRecord(entry).url) ?? stringValue(objectRecord(entry).imageUrl) ?? "").trim();
    if (isValidImageUrl(candidate) && !seen.has(candidate)) {
      seen.add(candidate);
      out.push(candidate);
      if (out.length >= MAX_PAGE_IMAGES) break;
    }
  }
  return out;
}

export function rethrowTargetUnsupported(error: unknown, label: string, urls?: readonly string[]): never {
  if (error instanceof HttpError && error.status === 403 && UNSUPPORTED_URL_PATTERN.test(error.message)) {
    const reason = `${label} does not support this target URL`;
    const pageErrors = urls?.length ? urls.map((url): NormalizedFetchPageError => ({ url, error: reason })) : undefined;
    throw new TargetPageError(reason, undefined, pageErrors);
  }
  throw error;
}

export function buildTavilySearchBody(args: Record<string, unknown>, toolName = "tavily_search"): {
  body: Record<string, unknown>;
  limit: number;
  includeRawContent: boolean;
} {
  const query = requireNonBlankQuery(args, "query", toolName);
  const rawLimit = numberValue(args.limit) ?? numberValue(args.maxResults) ?? numberValue(args.max_results) ?? 6;
  const limit = Math.min(20, Math.max(1, Math.round(rawLimit)));
  const searchDepth = stringArg(args, "searchDepth", "basic").trim() || "basic";
  const topic = stringArg(args, "topic").trim();
  const timeRange = stringArg(args, "timeRange").trim();
  const rawStartDate = stringArg(args, "startDate").trim();
  const rawEndDate = stringArg(args, "endDate").trim();
  const language = stringArg(args, "language").trim();
  const country = stringArg(args, "country").trim().toLowerCase();
  const includeDomains = cleanHosts(arrayArg(args, "includeDomains")).slice(0, 300);
  const excludeDomains = cleanHosts(arrayArg(args, "excludeDomains")).slice(0, 150);
  const includeDomainsMode = stringArg(args, "includeDomainsMode").trim();
  const chunksPerSource = optionalIntArg(args, "chunksPerSource", 1, 3);
  const maxAgeHours = optionalIntArg(args, "maxAgeHours", -1, 720);

  if (chunksPerSource !== undefined && searchDepth === "ultra-fast") {
    throw new InvalidRequestError(`${toolName} chunksPerSource is not supported with searchDepth=ultra-fast`);
  }
  if (maxAgeHours !== undefined && (searchDepth === "fast" || searchDepth === "ultra-fast")) {
    throw new InvalidRequestError(`${toolName} maxAgeHours is not supported with fast or ultra-fast searchDepth`);
  }
  if (args.safeSearch === true && (searchDepth === "fast" || searchDepth === "ultra-fast")) {
    throw new InvalidRequestError(`${toolName} safeSearch is not supported with fast or ultra-fast searchDepth`);
  }
  if (args.filterByLanguage === true && !language) throw new InvalidRequestError(`${toolName} filterByLanguage requires language`);
  if (includeDomainsMode && !includeDomains.length) throw new InvalidRequestError(`${toolName} includeDomainsMode requires includeDomains`);
  if (country && topic && topic !== "general") throw new InvalidRequestError(`${toolName} country is only supported when topic is general`);
  if (timeRange && (rawStartDate || rawEndDate)) throw new InvalidRequestError(`${toolName} cannot combine timeRange with startDate or endDate`);

  const startDate = rawStartDate ? validateIsoCalendarDate(rawStartDate, `${toolName} startDate`) : undefined;
  const endDate = rawEndDate ? validateIsoCalendarDate(rawEndDate, `${toolName} endDate`) : undefined;
  assertDateRange(startDate, endDate, `${toolName} startDate`, `${toolName} endDate`);

  const body: Record<string, unknown> = { query, max_results: limit, search_depth: searchDepth };
  if (chunksPerSource !== undefined) body.chunks_per_source = chunksPerSource;
  if (topic) body.topic = topic;
  if (timeRange) body.time_range = timeRange;
  if (startDate) body.start_date = startDate;
  if (endDate) body.end_date = endDate;
  if (typeof args.includePublishedDate === "boolean") body.include_published_date = args.includePublishedDate;
  if (typeof args.filterByPublishedDate === "boolean") body.filter_by_published_date = args.filterByPublishedDate;
  if (maxAgeHours !== undefined) body.max_age_hours = maxAgeHours;
  if (language) body.language = language;
  if (typeof args.filterByLanguage === "boolean") body.filter_by_language = args.filterByLanguage;
  if (country) body.country = country;
  if (typeof args.exactMatch === "boolean") body.exact_match = args.exactMatch;
  if (typeof args.safeSearch === "boolean") body.safe_search = args.safeSearch;
  if (includeDomains.length) body.include_domains = includeDomains;
  if (excludeDomains.length) body.exclude_domains = excludeDomains;
  if (includeDomainsMode) body.include_domains_mode = includeDomainsMode;
  if (typeof args.includeAnswer === "boolean" || args.includeAnswer === "basic" || args.includeAnswer === "advanced") {
    body.include_answer = args.includeAnswer;
  }
  let includeRawContent = false;
  if (typeof args.includeRawContent === "boolean" || args.includeRawContent === "markdown" || args.includeRawContent === "text") {
    body.include_raw_content = args.includeRawContent;
    includeRawContent = args.includeRawContent !== false;
  }
  for (const [src, dst] of [
    ["includeImages", "include_images"], ["includeImageDescriptions", "include_image_descriptions"],
    ["includeFavicon", "include_favicon"], ["includeUsage", "include_usage"], ["autoParameters", "auto_parameters"],
  ] as const) {
    if (typeof args[src] === "boolean") body[dst] = args[src];
  }
  return { body, limit, includeRawContent };
}

export function normalizeTavilySearchResults(
  data: Record<string, unknown>,
  limit: number,
  includeRawContent = false,
): SearchItem[] {
  const results = Array.isArray(data.results) ? data.results : [];
  const maxChars = includeRawContent ? FULL_RAW_CONTENT_MAX_CHARS : DEFAULT_ITEM_TEXT_CHARS;
  return results.slice(0, limit).map((row) => {
    const rec = objectRecord(row);
    const rawContent = includeRawContent ? stringValue(rec.raw_content)?.trim() : undefined;
    return normalizeItem(rawContent ? { ...rec, text: rawContent } : rec, { maxChars, resolveRelative: true });
  });
}

export interface ParsedTavilyExtract {
  text: string;
  batchPages: NormalizedFetchPage[];
  batchErrors: NormalizedFetchPageError[];
  results: Array<Record<string, unknown>>;
  failedResults: Array<Record<string, unknown>>;
  images?: string[];
}

export function parseTavilyExtractResponse(
  data: Record<string, unknown>,
  requestedUrls: readonly string[],
  label = "Tavily Extract",
): ParsedTavilyExtract {
  const results = Array.isArray(data.results) ? data.results.map(objectRecord) : [];
  const failedResults = Array.isArray(data.failed_results) ? data.failed_results.map(objectRecord) : [];
  const matcher = createRequestedUrlMatcher(requestedUrls);

  const batchPages: NormalizedFetchPage[] = [];
  const pageImages: string[][] = [];
  const allImages: string[] = [];
  const seenImages = new Set<string>();
  const succeededUrls = new Set<string>();
  const unmatchedPages: Array<{ page: NormalizedFetchPage; resultUrl: string; images: string[] }> = [];

  const collectImages = (imgs: string[]) => {
    for (const u of imgs) {
      if (!seenImages.has(u)) {
        seenImages.add(u);
        allImages.push(u);
      }
    }
  };

  for (const entry of results) {
    const body = (stringValue(entry.raw_content) ?? stringValue(entry.markdown) ?? stringValue(entry.content))?.trim();
    if (!body) continue;
    const resultUrl = stringValue(entry.url)?.trim();
    const matched = matcher.match(resultUrl);
    const url = matched ?? resultUrl ?? "";
    const finalUrl = resultUrl && resultUrl !== url ? resultUrl : undefined;
    const title = stringValue(entry.title)?.trim();
    const date = pickDate(entry, undefined, { resolveRelative: true });
    const imgs = extractValidImages(entry.images);
    const page: NormalizedFetchPage = {
      url,
      ...(finalUrl ? { finalUrl } : {}),
      ...(title ? { title } : {}),
      ...(date ? { date } : {}),
      text: body,
      coverage: "full",
    };
    if (matched) {
      succeededUrls.add(matched);
      batchPages.push(page);
      pageImages.push(imgs);
      collectImages(imgs);
    } else if (resultUrl) {
      unmatchedPages.push({ page, resultUrl, images: imgs });
    } else {
      batchPages.push(page);
      pageImages.push(imgs);
      collectImages(imgs);
    }
  }

  const batchErrors: NormalizedFetchPageError[] = [];
  const erroredUrls = new Set<string>();
  for (const entry of failedResults) {
    const rawUrl = stringValue(entry.url)?.trim();
    const matched = matcher.match(rawUrl);
    const url = matched ?? rawUrl ?? "";
    if (url && (succeededUrls.has(url) || erroredUrls.has(url))) continue;
    if (url) erroredUrls.add(url);
    const detail = stringValue(entry.error)?.trim() ?? stringValue(entry.message)?.trim() ?? "no content";
    const status = extractPageStatus(entry, detail);
    batchErrors.push({ url, error: detail, ...(status !== undefined ? { status } : {}) });
  }

  const missingRequested = requestedUrls.filter((u) => !succeededUrls.has(u) && !erroredUrls.has(u));
  if (unmatchedPages.length === 1 && missingRequested.length === 1) {
    const only = unmatchedPages[0]!;
    const targetReq = missingRequested[0]!;
    succeededUrls.add(targetReq);
    batchPages.push({ ...only.page, url: targetReq, finalUrl: only.resultUrl });
    pageImages.push(only.images);
    collectImages(only.images);
  } else {
    for (const item of unmatchedPages) {
      succeededUrls.add(item.page.url);
      batchPages.push(item.page);
      pageImages.push(item.images);
      collectImages(item.images);
    }
  }

  const finalized = finalizeBatchFetch({
    label,
    requestedUrls,
    pages: batchPages,
    errors: batchErrors,
    omittedMessage: "no content",
    formatSection: (page, index) => {
      const rendered = formatExtractedPage({
        url: page.finalUrl ?? page.url,
        body: page.text,
        ...(page.title ? { title: page.title } : {}),
        ...(page.date ? { date: page.date } : {}),
      });
      const imgs = pageImages[index] ?? [];
      return imgs.length ? `${rendered}\n\nImages:\n${imgs.map((u) => `- ${u}`).join("\n")}` : rendered;
    },
  });

  return {
    text: String(finalized.text ?? ""),
    batchPages: (finalized.batchPages as NormalizedFetchPage[]) ?? [],
    batchErrors: (finalized.batchErrors as NormalizedFetchPageError[] | undefined) ?? [],
    results,
    failedResults,
    ...(allImages.length ? { images: allImages } : {}),
  };
}

function buildMapCrawlBaseBody(args: Record<string, unknown>, toolName: string) {
  const rawUrl = stringArg(args, "url").trim();
  if (!rawUrl) throw new InvalidRequestError(`${toolName} requires url`);
  validateFetchTargetUrl(rawUrl, toolName);
  const limit = optionalIntArg(args, "limit", 1, 500) ?? 50;
  const maxDepth = optionalIntArg(args, "maxDepth", 1, 5);
  const maxBreadth = optionalIntArg(args, "maxBreadth", 1, 500);
  const instructions = stringArg(args, "instructions").trim();
  const rawTimeout = numberValue(args.timeout);
  const timeoutSec = rawTimeout !== undefined ? Math.min(150, Math.max(10, rawTimeout)) : undefined;

  const body: Record<string, unknown> = { url: rawUrl };
  if (instructions) body.instructions = instructions;
  if (maxDepth !== undefined) body.max_depth = maxDepth;
  if (maxBreadth !== undefined) body.max_breadth = maxBreadth;
  if (args.limit !== undefined) body.limit = limit;
  for (const [src, dst] of [
    ["selectPaths", "select_paths"], ["selectDomains", "select_domains"],
    ["excludePaths", "exclude_paths"], ["excludeDomains", "exclude_domains"],
  ] as const) {
    const arr = arrayArg(args, src);
    if (arr.length) body[dst] = arr;
  }
  if (typeof args.allowExternal === "boolean") body.allow_external = args.allowExternal;
  if (typeof args.includeUsage === "boolean") body.include_usage = args.includeUsage;
  if (timeoutSec !== undefined) body.timeout = timeoutSec;
  return { body, url: rawUrl, limit, instructions, ...(timeoutSec !== undefined ? { timeoutSec } : {}) };
}

const MAP_COMMON_PROPERTIES = {
  url: { type: "string", minLength: 1, maxLength: MAX_FETCH_URL_LENGTH, description: "Starting public http(s) URL" },
  instructions: { type: "string", description: "Optional natural-language guidance for URL discovery" },
  maxDepth: { type: "integer", minimum: 1, maximum: 5, default: 1, description: "Maximum link traversal depth (1-5)" },
  maxBreadth: { type: "integer", minimum: 1, maximum: 500, default: 20, description: "Maximum links followed per page (1-500)" },
  limit: { type: "integer", minimum: 1, maximum: 500, default: 50, description: "Maximum total links/pages processed" },
  selectPaths: { type: "array", items: { type: "string" } },
  selectDomains: { type: "array", items: { type: "string" } },
  excludePaths: { type: "array", items: { type: "string" } },
  excludeDomains: { type: "array", items: { type: "string" } },
  allowExternal: { type: "boolean", default: true },
  includeUsage: { type: "boolean", default: false },
  timeout: { type: "number", minimum: 10, maximum: 150, description: "Server-side timeout in seconds (10-150)" },
} as const;

export class TavilyAdapter implements RestAdapter {
  tools(): Tool[] {
    return [
      searchTool(
        "tavily_search",
        "Tavily Search",
        "Search the web, news, or finance with Tavily's POST /search API. Supports depth tuning, domain/date/language/country filters, exact match, raw content, and synthesized answers.",
        {
          limit: { type: "integer", minimum: 1, maximum: 20, default: 6, description: "Maximum results (1-20, mapped to max_results)" },
          searchDepth: { type: "string", enum: [...TAVILY_SEARCH_DEPTHS], default: "basic" },
          chunksPerSource: { type: "integer", minimum: 1, maximum: 3 },
          topic: { type: "string", enum: [...TAVILY_TOPICS], default: "general" },
          timeRange: { type: "string", enum: [...TAVILY_TIME_RANGES] },
          startDate: { type: "string", format: "date", description: "Publish-date start bound (YYYY-MM-DD)" },
          endDate: { type: "string", format: "date", description: "Publish-date end bound (YYYY-MM-DD)" },
          includePublishedDate: { type: "boolean" },
          filterByPublishedDate: { type: "boolean" },
          maxAgeHours: { type: "integer", minimum: -1, maximum: 720 },
          language: { type: "string", description: "ISO 639-1 code or English language name" },
          filterByLanguage: { type: "boolean" },
          country: { type: "string", description: "Lowercase full English country name (topic=general only)" },
          exactMatch: { type: "boolean" },
          safeSearch: { type: "boolean" },
          includeDomains: { type: "array", maxItems: 300, items: { type: "string" } },
          excludeDomains: { type: "array", maxItems: 150, items: { type: "string" } },
          includeDomainsMode: { type: "string", enum: ["restrict", "prefer"] },
          includeAnswer: { oneOf: [{ type: "boolean" }, { type: "string", enum: ["basic", "advanced"] }] },
          includeRawContent: { oneOf: [{ type: "boolean" }, { type: "string", enum: ["markdown", "text"] }] },
          includeImages: { type: "boolean" },
          includeImageDescriptions: { type: "boolean" },
          includeFavicon: { type: "boolean" },
          includeUsage: { type: "boolean" },
          autoParameters: { type: "boolean" },
        },
      ),
      {
        name: "tavily_extract",
        title: "Tavily Extract",
        description: "Extract clean Markdown or plain text from 1-20 public URLs via Tavily's POST /extract API.",
        inputSchema: {
          type: "object",
          properties: {
            url: { type: "string", minLength: 1, maxLength: MAX_FETCH_URL_LENGTH, description: "Single public http(s) URL" },
            urls: { type: "array", minItems: 1, maxItems: 20, items: { type: "string", minLength: 1, maxLength: MAX_FETCH_URL_LENGTH } },
            extractDepth: { type: "string", enum: [...TAVILY_EXTRACT_DEPTHS], default: "basic" },
            format: { type: "string", enum: [...TAVILY_FORMATS], default: "markdown" },
            query: { type: "string" },
            chunksPerSource: { type: "integer", minimum: 1, maximum: 5 },
            includeImages: { type: "boolean", default: false },
            includeFavicon: { type: "boolean", default: false },
            includePublishedDate: { type: "boolean", default: false },
            includeUsage: { type: "boolean", default: false },
            timeout: { type: "number", minimum: 1, maximum: 60 },
          },
          additionalProperties: false,
        },
        annotations: READ_ONLY_OPEN,
      },
      {
        name: "tavily_map",
        title: "Tavily Map",
        description: "Discover URLs across a website graph via Tavily's POST /map API.",
        inputSchema: { type: "object", properties: { ...MAP_COMMON_PROPERTIES }, required: ["url"], additionalProperties: false },
        annotations: READ_ONLY_OPEN,
      },
      {
        name: "tavily_crawl",
        title: "Tavily Crawl",
        description: "Crawl and extract multi-page content from a website via Tavily's POST /crawl API (bills mapping + extraction credits).",
        inputSchema: {
          type: "object",
          properties: {
            ...MAP_COMMON_PROPERTIES,
            extractDepth: { type: "string", enum: [...TAVILY_EXTRACT_DEPTHS], default: "basic" },
            format: { type: "string", enum: [...TAVILY_FORMATS], default: "markdown" },
            chunksPerSource: { type: "integer", minimum: 1, maximum: 5 },
            includeImages: { type: "boolean", default: false },
            includeFavicon: { type: "boolean", default: false },
          },
          required: ["url"],
          additionalProperties: false,
        },
        annotations: ACTION_OPEN,
      },
      {
        name: "tavily_research",
        title: "Tavily Research",
        description: "Start an asynchronous deep research task via Tavily's POST /research API. Poll progress via tavily_research_status.",
        inputSchema: {
          type: "object",
          properties: {
            input: { type: "string", minLength: 1, description: "Research task or question" },
            query: { type: "string", minLength: 1, description: "Alias for input" },
            model: { type: "string", enum: [...TAVILY_RESEARCH_MODELS], default: "auto" },
            outputSchema: { type: "object" },
            citationFormat: { type: "string", enum: [...TAVILY_CITATION_FORMATS], default: "numbered" },
            includeDomains: { type: "array", maxItems: 20, items: { type: "string" } },
            excludeDomains: { type: "array", maxItems: 20, items: { type: "string" } },
            outputLength: { type: "string", enum: ["short", "standard", "long"] },
          },
          additionalProperties: false,
        },
        annotations: ACTION_OPEN,
      },
      jobStatusTool(
        "tavily_research_status",
        "Tavily Research Status",
        "Poll status and fetch completed output of a Tavily research task via GET /research/{requestId}.",
        "requestId",
        { includeUsage: { type: "boolean", default: false, description: "Include credit usage in the response" } },
      ),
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
      case "tavily_search": return this.callSearch(args, key, config, context);
      case "tavily_extract": return this.callExtract(args, key, config, context);
      case "tavily_map": return this.callMap(args, key, config, context);
      case "tavily_crawl": return this.callCrawl(args, key, config, context);
      case "tavily_research": return this.callResearch(args, key, config, context);
      case "tavily_research_status": return this.callResearchStatus(args, key, config, context);
      default:
        throw new InvalidRequestError(`Unknown Tavily tool: ${tool}`);
    }
  }

  private authHeaders(key: string): Record<string, string> {
    return { Authorization: `Bearer ${key}` };
  }

  private endpoint(config: ProviderConfig, path: string): string {
    return resolveProviderEndpoint(config, TAVILY_API_ROOT, path, TAVILY_SUFFIXES);
  }

  private async callSearch(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const { body, limit, includeRawContent } = buildTavilySearchBody(args, "tavily_search");
    const data = await postProviderJson(this.endpoint(config, "/search"), this.authHeaders(key), body, {
      timeoutMs: timeoutOf(config, body.search_depth === "advanced" ? 30_000 : 20_000),
      signal: context?.signal,
      providerLabel: "Tavily",
    });
    return {
      items: normalizeTavilySearchResults(data, limit, includeRawContent),
      ...(typeof data.answer === "string" && data.answer.trim() ? { answer: data.answer.trim() } : {}),
      ...(Array.isArray(data.images) && data.images.length ? { images: data.images } : {}),
      ...(data.auto_parameters !== undefined ? { autoParameters: data.auto_parameters } : {}),
      ...(data.usage !== undefined ? { usage: data.usage } : {}),
      ...(data.request_id !== undefined ? { requestId: data.request_id } : {}),
      ...(data.response_time !== undefined ? { responseTime: data.response_time } : {}),
    };
  }

  private async callExtract(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const urls = collectValidatedUrls(args, "tavily_extract", 20);
    const extractDepth = stringArg(args, "extractDepth", "basic").trim() || "basic";
    const format = stringArg(args, "format", "markdown").trim() || "markdown";
    const query = stringArg(args, "query").trim();
    const chunksPerSource = optionalIntArg(args, "chunksPerSource", 1, 5);
    if (chunksPerSource !== undefined && !query) throw new InvalidRequestError("tavily_extract chunksPerSource requires query");
    const rawTimeout = numberValue(args.timeout);
    const timeoutSec = rawTimeout !== undefined ? Math.min(60, Math.max(1, rawTimeout)) : undefined;

    const body: Record<string, unknown> = { urls, extract_depth: extractDepth, format };
    if (query) body.query = query;
    if (chunksPerSource !== undefined) body.chunks_per_source = chunksPerSource;
    if (typeof args.includeImages === "boolean") body.include_images = args.includeImages;
    if (typeof args.includeFavicon === "boolean") body.include_favicon = args.includeFavicon;
    if (typeof args.includePublishedDate === "boolean") body.include_published_date = args.includePublishedDate;
    if (typeof args.includeUsage === "boolean") body.include_usage = args.includeUsage;
    if (timeoutSec !== undefined) body.timeout = timeoutSec;

    const defaultTimeoutMs = Math.max(
      extractDepth === "advanced" || urls.length > 1 ? 45_000 : 30_000,
      timeoutSec !== undefined ? Math.ceil(timeoutSec * 1000) + 15_000 : 0,
    );
    let data: Record<string, unknown>;
    try {
      data = await postProviderJson(this.endpoint(config, "/extract"), this.authHeaders(key), body, {
        timeoutMs: timeoutOf(config, defaultTimeoutMs),
        signal: context?.signal,
        providerLabel: "Tavily",
      });
    } catch (error) {
      rethrowTargetUnsupported(error, "Tavily Extract", urls);
    }

    const parsed = parseTavilyExtractResponse(data, urls, "Tavily Extract");
    return {
      text: parsed.text,
      batchPages: parsed.batchPages,
      batchErrors: parsed.batchErrors,
      results: parsed.results,
      ...(parsed.images?.length ? { images: parsed.images } : {}),
      ...(parsed.failedResults.length ? { failedResults: parsed.failedResults } : {}),
      ...(data.usage !== undefined ? { usage: data.usage } : {}),
      ...(data.request_id !== undefined ? { requestId: data.request_id } : {}),
      ...(data.response_time !== undefined ? { responseTime: data.response_time } : {}),
    };
  }

  private async callMap(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const { body, url, limit, timeoutSec } = buildMapCrawlBaseBody(args, "tavily_map");
    const defaultTimeoutMs = Math.max(60_000, timeoutSec !== undefined ? Math.ceil(timeoutSec * 1000) + 15_000 : 165_000);
    let data: Record<string, unknown>;
    try {
      data = await postProviderJson(this.endpoint(config, "/map"), this.authHeaders(key), body, {
        timeoutMs: timeoutOf(config, defaultTimeoutMs),
        signal: context?.signal,
        providerLabel: "Tavily",
      });
    } catch (error) {
      rethrowTargetUnsupported(error, "Tavily Map");
    }

    const baseUrl = stringValue(data.base_url)?.trim() ?? url;
    const results = (Array.isArray(data.results)
      ? data.results.filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim())).map((entry) => entry.trim())
      : []
    ).slice(0, limit);
    const lines = results.length
      ? [`Base URL: ${baseUrl}`, `Discovered ${results.length} URL(s):`, ...results.map((entry) => `- ${entry}`)]
      : [`Base URL: ${baseUrl}`, "No URLs discovered."];
    return {
      text: lines.join("\n"),
      baseUrl,
      results,
      ...(data.usage !== undefined ? { usage: data.usage } : {}),
      ...(data.request_id !== undefined ? { requestId: data.request_id } : {}),
      ...(data.response_time !== undefined ? { responseTime: data.response_time } : {}),
    };
  }

  private async callCrawl(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const { body, url, limit, instructions, timeoutSec } = buildMapCrawlBaseBody(args, "tavily_crawl");
    const extractDepth = stringArg(args, "extractDepth").trim();
    const format = stringArg(args, "format").trim();
    const chunksPerSource = optionalIntArg(args, "chunksPerSource", 1, 5);
    if (chunksPerSource !== undefined && !instructions) throw new InvalidRequestError("tavily_crawl chunksPerSource requires instructions");
    if (extractDepth) body.extract_depth = extractDepth;
    if (format) body.format = format;
    if (chunksPerSource !== undefined) body.chunks_per_source = chunksPerSource;
    if (typeof args.includeImages === "boolean") body.include_images = args.includeImages;
    if (typeof args.includeFavicon === "boolean") body.include_favicon = args.includeFavicon;

    const defaultTimeoutMs = Math.max(90_000, timeoutSec !== undefined ? Math.ceil(timeoutSec * 1000) + 15_000 : 165_000);
    let data: Record<string, unknown>;
    try {
      data = await postProviderJson(this.endpoint(config, "/crawl"), this.authHeaders(key), body, {
        timeoutMs: timeoutOf(config, defaultTimeoutMs),
        signal: context?.signal,
        providerLabel: "Tavily",
        guardNetworkDropAsUnknownAcceptance: { stopProviderFailover: true },
      });
    } catch (error) {
      rethrowTargetUnsupported(error, "Tavily Crawl");
    }

    if (!Array.isArray(data.results)) {
      throw new ProviderFaultError(
        "Tavily crawl response did not include a verifiable results payload; upstream acceptance is unknown",
        { scope: "provider", acceptance: "unknown", status: 502, maxKeyRetries: 0, stopProviderFailover: true },
      );
    }

    const baseUrl = stringValue(data.base_url)?.trim() ?? url;
    const rawResults = data.results.map(objectRecord).slice(0, limit);
    const allImages: string[] = [];
    const seenImages = new Set<string>();

    const sections = rawResults.map((entry) => {
      const pageUrl = stringValue(entry.url)?.trim();
      const content = (stringValue(entry.raw_content) ?? stringValue(entry.markdown) ?? stringValue(entry.content))?.trim() ?? "";
      const imgs = extractValidImages(entry.images);
      for (const u of imgs) {
        if (!seenImages.has(u)) {
          seenImages.add(u);
          allImages.push(u);
        }
      }
      if (!content && !imgs.length) return "";
      const title = stringValue(entry.title)?.trim();
      const date = pickDate(entry, undefined, { resolveRelative: true });
      const rendered = formatExtractedPage({
        ...(title ? { title } : {}),
        ...(pageUrl ? { url: pageUrl } : {}),
        ...(date ? { date } : {}),
        body: content,
      });
      return imgs.length ? `${rendered}\n\nImages:\n${imgs.map((u) => `- ${u}`).join("\n")}` : rendered;
    }).filter(Boolean);

    return {
      text: sections.length ? sections.join("\n\n---\n\n") : `No pages crawled from ${baseUrl}.`,
      baseUrl,
      results: rawResults,
      ...(allImages.length ? { images: allImages } : {}),
      ...(data.usage !== undefined ? { usage: data.usage } : {}),
      ...(data.request_id !== undefined ? { requestId: data.request_id } : {}),
      ...(data.response_time !== undefined ? { responseTime: data.response_time } : {}),
    };
  }

  private async callResearch(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const input = stringArg(args, "input").trim() || stringArg(args, "query").trim();
    if (!input) throw new InvalidRequestError("tavily_research requires input or query");
    const body: Record<string, unknown> = { input, stream: false };
    const model = stringArg(args, "model").trim();
    if (model) body.model = model;
    if (isPlainObject(args.outputSchema)) body.output_schema = args.outputSchema;
    const citationFormat = stringArg(args, "citationFormat").trim();
    if (citationFormat) body.citation_format = citationFormat;
    const includeDomains = cleanHosts(arrayArg(args, "includeDomains")).slice(0, 20);
    const excludeDomains = cleanHosts(arrayArg(args, "excludeDomains")).slice(0, 20);
    if (includeDomains.length) body.include_domains = includeDomains;
    if (excludeDomains.length) body.exclude_domains = excludeDomains;
    const outputLength = stringArg(args, "outputLength").trim();
    if (outputLength) body.output_length = outputLength;

    const data = await postProviderJson(this.endpoint(config, "/research"), this.authHeaders(key), body, {
      timeoutMs: timeoutOf(config, 30_000),
      signal: context?.signal,
      providerLabel: "Tavily",
      guardNetworkDropAsUnknownAcceptance: { stopProviderFailover: true },
    });

    const requestId = stringValue(data.request_id)?.trim()
      || stringValue(data.requestId)?.trim()
      || stringValue(data.id)?.trim()
      || "";
    if (!requestId) {
      throw new ProviderFaultError(
        "Tavily research response did not include a verifiable request_id; upstream acceptance is unknown",
        { scope: "provider", acceptance: "unknown", status: 502, maxKeyRetries: 0, stopProviderFailover: true },
      );
    }
    const status = stringValue(data.status) ?? "pending";
    const resolvedModel = stringValue(data.model) ?? (model || "auto");
    return {
      text: formatJobStarted({
        label: `Tavily research task (model=${resolvedModel})`,
        id: requestId,
        statusTool: "tavily_research_status",
        idParam: "requestId",
        status,
      }),
      requestId,
      status,
      ...(data.created_at !== undefined ? { createdAt: data.created_at } : {}),
      ...(data.input !== undefined ? { input: data.input } : {}),
      ...(data.model !== undefined ? { model: data.model } : {}),
      ...(data.response_time !== undefined ? { responseTime: data.response_time } : {}),
    };
  }

  private async callResearchStatus(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const requestId = validateJobId(args.requestId, "requestId");
    const url = new URL(this.endpoint(config, `/research/${encodeURIComponent(requestId)}`));
    if (args.includeUsage === true) url.searchParams.set("include_usage", "true");

    const data = await getProviderJson(url.toString(), this.authHeaders(key), {
      timeoutMs: timeoutOf(config, 30_000),
      signal: context?.signal,
      providerLabel: "Tavily",
    });

    const status = stringValue(data.status) ?? "unknown";
    const rawContent = data.content;
    const errObj = isPlainObject(data.error) ? data.error : undefined;
    const rawError = stringValue(errObj?.message) ?? stringValue(errObj?.error)
      ?? (typeof data.error === "string" && data.error.trim() ? data.error.trim() : undefined)
      ?? stringValue(data.message)?.trim();
    const errorText = rawError ? redact(rawError).slice(0, 1_000) : undefined;

    const citations = Array.isArray(data.sources)
      ? data.sources
          .map((entry) => {
            const rec = objectRecord(entry);
            const sourceUrl = stringValue(rec.url)?.trim();
            if (!sourceUrl) return undefined;
            const title = stringValue(rec.title)?.trim();
            const favicon = stringValue(rec.favicon)?.trim();
            return { url: sourceUrl, ...(title ? { title } : {}), ...(favicon ? { favicon } : {}) };
          })
          .filter((entry): entry is { url: string; title?: string; favicon?: string } => entry !== undefined)
      : [];

    const text = status === "completed" && rawContent !== undefined && rawContent !== null
      ? (typeof rawContent === "string" ? rawContent : boundedJsonBlock(rawContent, DEFAULT_MAX_JOB_JSON_CHARS))
      : formatJobStatus({
          label: "Tavily research task",
          id: requestId,
          status,
          error: errorText,
          maxJsonChars: DEFAULT_MAX_JOB_JSON_CHARS,
        });

    return {
      text,
      ...(citations.length ? { citations } : {}),
      requestId: stringValue(data.request_id) ?? requestId,
      status,
      ...(errorText ? { error: errorText } : {}),
      ...(rawContent !== undefined && typeof rawContent !== "string" ? { content: rawContent } : {}),
      ...(data.created_at !== undefined ? { createdAt: data.created_at } : {}),
      ...(data.usage !== undefined ? { usage: data.usage } : {}),
      ...(data.response_time !== undefined ? { responseTime: data.response_time } : {}),
    };
  }
}
