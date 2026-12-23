import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { HttpError, InvalidRequestError, TargetPageError } from "../../errors.js";
import { extractPageStatus } from "../../fetching.js";
import type {
  NormalizedFetchPage, NormalizedFetchPageError, ProviderConfig, SearchItem,
} from "../../types.js";
import { stripPageAnchor } from "../../url-utils.js";
import {
  cleanHosts, collectValidatedUrls, endpointOf, formatExtractedPage, getJson, MAX_FETCH_URL_LENGTH,
  postJson, READ_ONLY_OPEN, searchTool, timeoutOf, validateFetchTargetUrl,
  type RestAdapter, type RestAdapterContext,
} from "../base.js";
import {
  arrayArg, DEFAULT_ITEM_TEXT_CHARS, normalizeItem, numberValue, objectRecord, optionalIntArg,
  pickDate, stringArg, stringValue,
} from "../normalize.js";

export const TAVILY_API_ROOT = "https://api.tavily.com";

const TAVILY_SEARCH_DEPTHS = ["basic", "advanced", "fast", "ultra-fast"] as const;
const TAVILY_TOPICS = ["general", "news", "finance"] as const;
const TAVILY_TIME_RANGES = ["day", "week", "month", "year", "d", "w", "m", "y"] as const;
const TAVILY_EXTRACT_DEPTHS = ["basic", "advanced"] as const;
const TAVILY_FORMATS = ["markdown", "text"] as const;
const TAVILY_RESEARCH_MODELS = ["mini", "pro", "auto"] as const;
const TAVILY_CITATION_FORMATS = ["numbered", "mla", "apa", "chicago"] as const;
const FULL_RAW_CONTENT_MAX_CHARS = 32_000;
const SAFE_REQUEST_ID_PATTERN = /^[A-Za-z0-9_.:-]+$/;
const UNSUPPORTED_URL_PATTERN = /url\s+is\s+not\s+supported/i;

const ACTION_OPEN = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function canonicalUrlKey(raw: string): string {
  try {
    const parsed = new URL(raw.trim());
    stripPageAnchor(parsed);
    return parsed.toString();
  } catch {
    return raw.trim();
  }
}

function stripTrailingSlash(raw: string): string {
  return raw.replace(/\/+$/, "");
}

function matchRequestedUrl(requestedUrls: readonly string[], candidate: string | undefined): string | undefined {
  const trimmed = candidate?.trim();
  if (!trimmed) return undefined;
  if (requestedUrls.includes(trimmed)) return trimmed;
  const byCanonical = new Map<string, string>();
  const byNoSlash = new Map<string, string>();
  for (const url of requestedUrls) {
    const canonical = canonicalUrlKey(url);
    byCanonical.set(canonical, url);
    byNoSlash.set(stripTrailingSlash(canonical), url);
  }
  const canonical = canonicalUrlKey(trimmed);
  return byCanonical.get(canonical) ?? byNoSlash.get(stripTrailingSlash(canonical));
}

export function rethrowTargetUnsupported(error: unknown, label: string, urls?: readonly string[]): never {
  if (error instanceof HttpError && error.status === 403 && UNSUPPORTED_URL_PATTERN.test(error.message)) {
    // Omit HTTP 403 status and "HTTP 403:" prefix so fetch_auto treats Tavily's unsupported-site
    // restriction as a non-terminal provider limitation and fails over to another reader (never poisoning sibling URLs).
    const reason = `${label} does not support this target URL`;
    const pageErrors = urls?.length
      ? urls.map((url): NormalizedFetchPageError => ({ url, error: reason }))
      : undefined;
    throw new TargetPageError(reason, undefined, pageErrors);
  }
  throw error;
}

export function buildTavilySearchBody(args: Record<string, unknown>, toolName = "tavily_search"): {
  body: Record<string, unknown>;
  limit: number;
  includeRawContent: boolean;
} {
  const query = stringArg(args, "query");
  if (!query.trim()) throw new InvalidRequestError(`${toolName} requires a non-empty query`);
  const rawLimit = numberValue(args.limit) ?? numberValue(args.maxResults) ?? numberValue(args.max_results) ?? 6;
  const limit = Math.min(20, Math.max(1, Math.round(rawLimit)));
  const searchDepth = stringArg(args, "searchDepth", "basic").trim() || "basic";
  const topic = stringArg(args, "topic").trim();
  const timeRange = stringArg(args, "timeRange").trim();
  const startDate = stringArg(args, "startDate").trim();
  const endDate = stringArg(args, "endDate").trim();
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
  if (args.filterByLanguage === true && !language) {
    throw new InvalidRequestError(`${toolName} filterByLanguage requires language`);
  }
  if (includeDomainsMode && !includeDomains.length) {
    throw new InvalidRequestError(`${toolName} includeDomainsMode requires includeDomains`);
  }
  if (country && topic && topic !== "general") {
    throw new InvalidRequestError(`${toolName} country is only supported when topic is general`);
  }
  if (timeRange && (startDate || endDate)) {
    throw new InvalidRequestError(`${toolName} cannot combine timeRange with startDate or endDate`);
  }
  const isoDate = /^\d{4}-\d{2}-\d{2}$/;
  if (startDate && !isoDate.test(startDate)) {
    throw new InvalidRequestError(`${toolName} startDate must be YYYY-MM-DD`);
  }
  if (endDate && !isoDate.test(endDate)) {
    throw new InvalidRequestError(`${toolName} endDate must be YYYY-MM-DD`);
  }
  if (startDate && endDate && startDate > endDate) {
    throw new InvalidRequestError(`${toolName} startDate must be <= endDate`);
  }

  const body: Record<string, unknown> = {
    query,
    max_results: limit,
    search_depth: searchDepth,
  };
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
  if (typeof args.includeImages === "boolean") body.include_images = args.includeImages;
  if (typeof args.includeImageDescriptions === "boolean") body.include_image_descriptions = args.includeImageDescriptions;
  if (typeof args.includeFavicon === "boolean") body.include_favicon = args.includeFavicon;
  if (typeof args.includeUsage === "boolean") body.include_usage = args.includeUsage;
  if (typeof args.autoParameters === "boolean") body.auto_parameters = args.autoParameters;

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
    if (rawContent) {
      return normalizeItem({ ...rec, text: rawContent }, { maxChars });
    }
    return normalizeItem(rec, { maxChars });
  });
}

export interface ParsedTavilyExtract {
  text: string;
  batchPages: NormalizedFetchPage[];
  batchErrors: NormalizedFetchPageError[];
  results: Array<Record<string, unknown>>;
  failedResults: Array<Record<string, unknown>>;
}

export function parseTavilyExtractResponse(
  data: Record<string, unknown>,
  requestedUrls: readonly string[],
  label = "Tavily Extract",
): ParsedTavilyExtract {
  const results = Array.isArray(data.results) ? data.results.map(objectRecord) : [];
  const failedResults = Array.isArray(data.failed_results) ? data.failed_results.map(objectRecord) : [];

  const batchPages: NormalizedFetchPage[] = [];
  const succeededUrls = new Set<string>();
  const unmatchedPages: Array<{ page: NormalizedFetchPage; resultUrl: string }> = [];
  for (const entry of results) {
    const rawBody = stringValue(entry.raw_content) ?? stringValue(entry.markdown) ?? stringValue(entry.content);
    const body = rawBody?.trim();
    if (!body) continue;
    const resultUrl = stringValue(entry.url)?.trim();
    const matched = matchRequestedUrl(requestedUrls, resultUrl);
    const url = matched ?? resultUrl ?? "";
    const finalUrl = resultUrl && resultUrl !== url ? resultUrl : undefined;
    const title = stringValue(entry.title)?.trim();
    const date = pickDate(entry);
    const page: NormalizedFetchPage = {
      url,
      ...(finalUrl ? { finalUrl } : {}),
      ...(title ? { title } : {}),
      ...(date ? { date } : {}),
      text: body,
    };
    if (matched) {
      succeededUrls.add(matched);
      batchPages.push(page);
    } else if (resultUrl) {
      unmatchedPages.push({ page, resultUrl });
    } else {
      batchPages.push(page);
    }
  }

  const batchErrors: NormalizedFetchPageError[] = [];
  const erroredUrls = new Set<string>();
  for (const entry of failedResults) {
    const rawUrl = stringValue(entry.url)?.trim();
    const matched = matchRequestedUrl(requestedUrls, rawUrl);
    const url = matched ?? rawUrl ?? "";
    if (url && (succeededUrls.has(url) || erroredUrls.has(url))) continue;
    if (url) erroredUrls.add(url);
    const detail = stringValue(entry.error)?.trim() ?? stringValue(entry.message)?.trim() ?? "no content";
    const status = extractPageStatus(entry, detail);
    batchErrors.push({
      url,
      error: detail,
      ...(status !== undefined ? { status } : {}),
    });
  }
  // If exactly one requested URL remains unaccounted and exactly one result redirected to a different URL, pair them unambiguously.
  const missingRequested = requestedUrls.filter((u) => !succeededUrls.has(u) && !erroredUrls.has(u));
  if (unmatchedPages.length === 1 && missingRequested.length === 1) {
    const only = unmatchedPages[0]!;
    const targetReq = missingRequested[0]!;
    succeededUrls.add(targetReq);
    batchPages.push({ ...only.page, url: targetReq, finalUrl: only.resultUrl });
  } else {
    for (const item of unmatchedPages) {
      succeededUrls.add(item.page.url);
      batchPages.push(item.page);
    }
  }
  for (const url of requestedUrls) {
    if (!succeededUrls.has(url) && !erroredUrls.has(url)) {
      erroredUrls.add(url);
      batchErrors.push({ url, error: "no content" });
    }
  }

  if (batchPages.length === 0) {
    const first = batchErrors[0];
    const detail = first?.error ?? "no content";
    throw new TargetPageError(`${label} could not read the target: ${detail}`, first?.status, batchErrors);
  }

  const sections = batchPages.map((page) => formatExtractedPage({
    url: page.finalUrl ?? page.url,
    body: page.text,
    ...(page.title ? { title: page.title } : {}),
    ...(page.date ? { date: page.date } : {}),
  }));

  return {
    text: sections.join("\n\n---\n\n"),
    batchPages,
    batchErrors,
    results,
    failedResults,
  };
}

function buildMapCrawlBaseBody(args: Record<string, unknown>, toolName: string): {
  body: Record<string, unknown>;
  url: string;
  limit: number;
  instructions: string;
  timeoutSec?: number;
} {
  const rawUrl = stringArg(args, "url").trim();
  if (!rawUrl) throw new InvalidRequestError(`${toolName} requires url`);
  validateFetchTargetUrl(rawUrl, toolName);
  const limit = optionalIntArg(args, "limit", 1, 500) ?? 50;
  const maxDepth = optionalIntArg(args, "maxDepth", 1, 5);
  const maxBreadth = optionalIntArg(args, "maxBreadth", 1, 500);
  const instructions = stringArg(args, "instructions").trim();
  const selectPaths = arrayArg(args, "selectPaths");
  const selectDomains = arrayArg(args, "selectDomains");
  const excludePaths = arrayArg(args, "excludePaths");
  const excludeDomains = arrayArg(args, "excludeDomains");
  const rawTimeout = numberValue(args.timeout);
  const timeoutSec = rawTimeout !== undefined ? Math.min(150, Math.max(10, rawTimeout)) : undefined;

  const body: Record<string, unknown> = { url: rawUrl };
  if (instructions) body.instructions = instructions;
  if (maxDepth !== undefined) body.max_depth = maxDepth;
  if (maxBreadth !== undefined) body.max_breadth = maxBreadth;
  if (args.limit !== undefined) body.limit = limit;
  if (selectPaths.length) body.select_paths = selectPaths;
  if (selectDomains.length) body.select_domains = selectDomains;
  if (excludePaths.length) body.exclude_paths = excludePaths;
  if (excludeDomains.length) body.exclude_domains = excludeDomains;
  if (typeof args.allowExternal === "boolean") body.allow_external = args.allowExternal;
  if (typeof args.includeUsage === "boolean") body.include_usage = args.includeUsage;
  if (timeoutSec !== undefined) body.timeout = timeoutSec;

  return {
    body,
    url: rawUrl,
    limit,
    instructions,
    ...(timeoutSec !== undefined ? { timeoutSec } : {}),
  };
}

const MAP_COMMON_PROPERTIES = {
  url: { type: "string", minLength: 1, maxLength: MAX_FETCH_URL_LENGTH, description: "Starting public http(s) URL" },
  instructions: { type: "string", description: "Optional natural-language guidance for URL discovery" },
  maxDepth: { type: "integer", minimum: 1, maximum: 5, default: 1, description: "Maximum link traversal depth (1-5)" },
  maxBreadth: { type: "integer", minimum: 1, maximum: 500, default: 20, description: "Maximum links followed per page (1-500)" },
  limit: { type: "integer", minimum: 1, maximum: 500, default: 50, description: "Maximum total links/pages processed" },
  selectPaths: { type: "array", items: { type: "string" }, description: "Regex patterns of URL paths to include" },
  selectDomains: { type: "array", items: { type: "string" }, description: "Regex patterns of domains to include" },
  excludePaths: { type: "array", items: { type: "string" }, description: "Regex patterns of URL paths to exclude" },
  excludeDomains: { type: "array", items: { type: "string" }, description: "Regex patterns of domains to exclude" },
  allowExternal: { type: "boolean", default: true, description: "Allow following external domain links" },
  includeUsage: { type: "boolean", default: false, description: "Include credit usage in response" },
  timeout: { type: "number", minimum: 10, maximum: 150, description: "Server-side timeout in seconds (10-150)" },
} as const;

const EXTRACT_TOOL: Tool = {
  name: "tavily_extract",
  title: "Tavily Extract",
  description: "Extract clean Markdown or plain text from 1-20 public URLs via Tavily's POST /extract API.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", minLength: 1, maxLength: MAX_FETCH_URL_LENGTH, description: "Single public http(s) URL" },
      urls: {
        type: "array",
        minItems: 1,
        maxItems: 20,
        items: { type: "string", minLength: 1, maxLength: MAX_FETCH_URL_LENGTH },
        description: "Up to 20 public http(s) URLs to extract",
      },
      extractDepth: { type: "string", enum: [...TAVILY_EXTRACT_DEPTHS], default: "basic", description: "basic (default) or advanced (for complex/protected pages)" },
      format: { type: "string", enum: [...TAVILY_FORMATS], default: "markdown", description: "Output format: markdown or text" },
      query: { type: "string", description: "Optional query to rerank extracted chunks by relevance" },
      chunksPerSource: { type: "integer", minimum: 1, maximum: 5, description: "Number of relevant chunks per URL (1-5; requires query)" },
      includeImages: { type: "boolean", default: false, description: "Include image URLs extracted from pages" },
      includeFavicon: { type: "boolean", default: false, description: "Include page favicon URLs" },
      includePublishedDate: { type: "boolean", default: false, description: "Include publication date when available" },
      includeUsage: { type: "boolean", default: false, description: "Include credit usage in response" },
      timeout: { type: "number", minimum: 1, maximum: 60, description: "Extraction timeout in seconds (1-60)" },
    },
    additionalProperties: false,
  },
  annotations: READ_ONLY_OPEN,
};

const MAP_TOOL: Tool = {
  name: "tavily_map",
  title: "Tavily Map",
  description: "Discover URLs across a website graph via Tavily's POST /map API.",
  inputSchema: {
    type: "object",
    properties: {
      ...MAP_COMMON_PROPERTIES,
    },
    required: ["url"],
    additionalProperties: false,
  },
  annotations: READ_ONLY_OPEN,
};

const CRAWL_TOOL: Tool = {
  name: "tavily_crawl",
  title: "Tavily Crawl",
  description: "Crawl and extract multi-page content from a website via Tavily's POST /crawl API (bills mapping + extraction credits).",
  inputSchema: {
    type: "object",
    properties: {
      ...MAP_COMMON_PROPERTIES,
      extractDepth: { type: "string", enum: [...TAVILY_EXTRACT_DEPTHS], default: "basic", description: "basic or advanced extraction depth" },
      format: { type: "string", enum: [...TAVILY_FORMATS], default: "markdown", description: "Output format: markdown or text" },
      chunksPerSource: { type: "integer", minimum: 1, maximum: 5, description: "Relevant chunks per page (1-5; requires instructions)" },
      includeImages: { type: "boolean", default: false, description: "Include extracted image URLs" },
      includeFavicon: { type: "boolean", default: false, description: "Include page favicon URLs" },
    },
    required: ["url"],
    additionalProperties: false,
  },
  annotations: ACTION_OPEN,
};

const RESEARCH_TOOL: Tool = {
  name: "tavily_research",
  title: "Tavily Research",
  description: "Start an asynchronous deep research task via Tavily's POST /research API. Poll progress via tavily_research_status.",
  inputSchema: {
    type: "object",
    properties: {
      input: { type: "string", minLength: 1, description: "Research task or question" },
      query: { type: "string", minLength: 1, description: "Alias for input" },
      model: { type: "string", enum: [...TAVILY_RESEARCH_MODELS], default: "auto", description: "Research model tier: mini, pro, or auto" },
      outputSchema: { type: "object", description: "Optional JSON Schema for structured research output" },
      citationFormat: { type: "string", enum: [...TAVILY_CITATION_FORMATS], default: "numbered", description: "Citation formatting style" },
      includeDomains: { type: "array", maxItems: 20, items: { type: "string" }, description: "Preferred domains (up to 20)" },
      excludeDomains: { type: "array", maxItems: 20, items: { type: "string" }, description: "Excluded domains (up to 20)" },
      outputLength: { type: "string", enum: ["short", "standard", "long"], description: "Desired report length" },
    },
    additionalProperties: false,
  },
  annotations: ACTION_OPEN,
};

const RESEARCH_STATUS_TOOL: Tool = {
  name: "tavily_research_status",
  title: "Tavily Research Status",
  description: "Poll status and fetch completed output of a Tavily research task via GET /research/{requestId}.",
  inputSchema: {
    type: "object",
    properties: {
      requestId: { type: "string", minLength: 1, description: "Research request ID returned by tavily_research" },
      includeUsage: { type: "boolean", default: false, description: "Include credit usage in the response" },
    },
    required: ["requestId"],
    additionalProperties: false,
  },
  annotations: READ_ONLY_OPEN,
};

export class TavilyAdapter implements RestAdapter {
  tools(): Tool[] {
    const search = searchTool(
      "tavily_search",
      "Tavily Search",
      "Search the web, news, or finance with Tavily's POST /search API. Supports depth tuning, domain/date/language/country filters, exact match, raw content, and synthesized answers.",
      {
        limit: { type: "integer", minimum: 1, maximum: 20, default: 6, description: "Maximum results (1-20, mapped to max_results)" },
        searchDepth: { type: "string", enum: [...TAVILY_SEARCH_DEPTHS], default: "basic", description: "basic (1 credit), advanced (2 credits), fast, or ultra-fast" },
        chunksPerSource: { type: "integer", minimum: 1, maximum: 3, description: "Content chunks per source (1-3; unsupported on ultra-fast)" },
        topic: { type: "string", enum: [...TAVILY_TOPICS], default: "general", description: "Search vertical: general, news, or finance" },
        timeRange: { type: "string", enum: [...TAVILY_TIME_RANGES], description: "Relative recency window: day, week, month, year (or d, w, m, y)" },
        startDate: { type: "string", format: "date", description: "Publish-date start bound (YYYY-MM-DD)" },
        endDate: { type: "string", format: "date", description: "Publish-date end bound (YYYY-MM-DD)" },
        includePublishedDate: { type: "boolean", description: "Include publication dates in results" },
        filterByPublishedDate: { type: "boolean", description: "Drop results outside the date window or missing publish dates" },
        maxAgeHours: { type: "integer", minimum: -1, maximum: 720, description: "Cache staleness in hours (-1 cache-only, 0 live, 1-720; unsupported on fast/ultra-fast)" },
        language: { type: "string", description: "Boost results in a specific language (ISO 639-1 code or English language name)" },
        filterByLanguage: { type: "boolean", description: "Strictly filter to language (requires language)" },
        country: { type: "string", description: "Lowercase full English country name (e.g. 'united states'; topic=general only)" },
        exactMatch: { type: "boolean", description: "Enforce quoted phrases verbatim" },
        safeSearch: { type: "boolean", description: "Enable safe-search filtering (unsupported on fast/ultra-fast)" },
        includeDomains: { type: "array", maxItems: 300, items: { type: "string" }, description: "Hostnames to include (up to 300)" },
        excludeDomains: { type: "array", maxItems: 150, items: { type: "string" }, description: "Hostnames to exclude (up to 150)" },
        includeDomainsMode: { type: "string", enum: ["restrict", "prefer"], description: "restrict (default) or prefer (requires includeDomains)" },
        includeAnswer: {
          oneOf: [
            { type: "boolean" },
            { type: "string", enum: ["basic", "advanced"] },
          ],
          description: "Include a short LLM answer alongside search results",
        },
        includeRawContent: {
          oneOf: [
            { type: "boolean" },
            { type: "string", enum: ["markdown", "text"] },
          ],
          description: "Include full cleaned page content per result",
        },
        includeImages: { type: "boolean", description: "Include relevant image URLs" },
        includeImageDescriptions: { type: "boolean", description: "Include descriptions for returned images" },
        includeFavicon: { type: "boolean", description: "Include favicon URLs" },
        includeUsage: { type: "boolean", description: "Include credit usage in response" },
        autoParameters: { type: "boolean", description: "Let Tavily automatically configure search parameters" },
      },
    );
    return [search, EXTRACT_TOOL, MAP_TOOL, CRAWL_TOOL, RESEARCH_TOOL, RESEARCH_STATUS_TOOL];
  }

  async call(
    tool: string,
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    switch (tool) {
      case "tavily_search":
        return this.callSearch(args, key, config, context);
      case "tavily_extract":
        return this.callExtract(args, key, config, context);
      case "tavily_map":
        return this.callMap(args, key, config, context);
      case "tavily_crawl":
        return this.callCrawl(args, key, config, context);
      case "tavily_research":
        return this.callResearch(args, key, config, context);
      case "tavily_research_status":
        return this.callResearchStatus(args, key, config, context);
      default:
        throw new InvalidRequestError(`Unknown Tavily tool: ${tool}`);
    }
  }

  private authHeaders(key: string): Record<string, string> {
    return { Authorization: `Bearer ${key}` };
  }

  private async callSearch(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const { body, limit, includeRawContent } = buildTavilySearchBody(args, "tavily_search");
    const data = await postJson(
      endpointOf(config, TAVILY_API_ROOT, "/search"),
      this.authHeaders(key),
      body,
      {
        timeoutMs: timeoutOf(config, body.search_depth === "advanced" ? 30_000 : 20_000),
        signal: context?.signal,
      },
    );
    const items = normalizeTavilySearchResults(data, limit, includeRawContent);
    return {
      items,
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
    if (chunksPerSource !== undefined && !query) {
      throw new InvalidRequestError("tavily_extract chunksPerSource requires query");
    }
    const rawTimeout = numberValue(args.timeout);
    const timeoutSec = rawTimeout !== undefined ? Math.min(60, Math.max(1, rawTimeout)) : undefined;

    const body: Record<string, unknown> = {
      urls,
      extract_depth: extractDepth,
      format,
    };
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
      data = await postJson(
        endpointOf(config, TAVILY_API_ROOT, "/extract"),
        this.authHeaders(key),
        body,
        {
          timeoutMs: timeoutOf(config, defaultTimeoutMs),
          signal: context?.signal,
        },
      );
    } catch (error) {
      rethrowTargetUnsupported(error, "Tavily Extract", urls);
    }

    const parsed = parseTavilyExtractResponse(data, urls, "Tavily Extract");
    return {
      text: parsed.text,
      batchPages: parsed.batchPages,
      batchErrors: parsed.batchErrors,
      results: parsed.results,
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
    const defaultTimeoutMs = Math.max(
      60_000,
      timeoutSec !== undefined ? Math.ceil(timeoutSec * 1000) + 15_000 : 165_000,
    );
    let data: Record<string, unknown>;
    try {
      data = await postJson(
        endpointOf(config, TAVILY_API_ROOT, "/map"),
        this.authHeaders(key),
        body,
        {
          timeoutMs: timeoutOf(config, defaultTimeoutMs),
          signal: context?.signal,
        },
      );
    } catch (error) {
      rethrowTargetUnsupported(error, "Tavily Map");
    }

    const baseUrl = stringValue(data.base_url)?.trim() ?? url;
    const rawResults = Array.isArray(data.results)
      ? data.results.filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim())).map((entry) => entry.trim())
      : [];
    const results = rawResults.slice(0, limit);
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
    if (chunksPerSource !== undefined && !instructions) {
      throw new InvalidRequestError("tavily_crawl chunksPerSource requires instructions");
    }
    if (extractDepth) body.extract_depth = extractDepth;
    if (format) body.format = format;
    if (chunksPerSource !== undefined) body.chunks_per_source = chunksPerSource;
    if (typeof args.includeImages === "boolean") body.include_images = args.includeImages;
    if (typeof args.includeFavicon === "boolean") body.include_favicon = args.includeFavicon;

    const defaultTimeoutMs = Math.max(
      90_000,
      timeoutSec !== undefined ? Math.ceil(timeoutSec * 1000) + 15_000 : 165_000,
    );
    let data: Record<string, unknown>;
    try {
      data = await postJson(
        endpointOf(config, TAVILY_API_ROOT, "/crawl"),
        this.authHeaders(key),
        body,
        {
          timeoutMs: timeoutOf(config, defaultTimeoutMs),
          signal: context?.signal,
        },
      );
    } catch (error) {
      rethrowTargetUnsupported(error, "Tavily Crawl");
    }

    const baseUrl = stringValue(data.base_url)?.trim() ?? url;
    const rawResults = Array.isArray(data.results) ? data.results.map(objectRecord).slice(0, limit) : [];
    const sections = rawResults.map((entry) => {
      const pageUrl = stringValue(entry.url)?.trim();
      const content = (stringValue(entry.raw_content) ?? stringValue(entry.markdown) ?? stringValue(entry.content))?.trim() ?? "";
      if (!content) return "";
      const title = stringValue(entry.title)?.trim();
      const date = pickDate(entry);
      return formatExtractedPage({
        ...(title ? { title } : {}),
        ...(pageUrl ? { url: pageUrl } : {}),
        ...(date ? { date } : {}),
        body: content,
      });
    }).filter(Boolean);

    return {
      text: sections.length ? sections.join("\n\n---\n\n") : `No pages crawled from ${baseUrl}.`,
      baseUrl,
      results: rawResults,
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

    const data = await postJson(
      endpointOf(config, TAVILY_API_ROOT, "/research"),
      this.authHeaders(key),
      body,
      {
        timeoutMs: timeoutOf(config, 30_000),
        signal: context?.signal,
      },
    );

    const requestId = stringValue(data.request_id) ?? "";
    const status = stringValue(data.status) ?? "pending";
    const resolvedModel = stringValue(data.model) ?? (model || "auto");
    return {
      text: `Tavily research task created: requestId=${requestId || "(unknown)"}, status=${status}, model=${resolvedModel}`,
      ...(requestId ? { requestId } : {}),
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
    const requestId = stringArg(args, "requestId").trim();
    if (!requestId || !SAFE_REQUEST_ID_PATTERN.test(requestId) || requestId === "." || requestId === ".." || requestId.includes("..")) {
      throw new InvalidRequestError("tavily_research_status requires a valid requestId");
    }
    const url = new URL(endpointOf(config, TAVILY_API_ROOT, `/research/${encodeURIComponent(requestId)}`));
    if (args.includeUsage === true) url.searchParams.set("include_usage", "true");

    const data = await getJson(
      url.toString(),
      this.authHeaders(key),
      {
        timeoutMs: timeoutOf(config, 30_000),
        signal: context?.signal,
      },
    );

    const status = stringValue(data.status) ?? "unknown";
    const rawContent = data.content;
    const text = status === "completed" && rawContent !== undefined && rawContent !== null
      ? (typeof rawContent === "string" ? rawContent : JSON.stringify(rawContent, null, 2))
      : `Tavily research task ${requestId}: status=${status}`;
    const citations = Array.isArray(data.sources)
      ? data.sources
          .map((entry) => {
            const rec = objectRecord(entry);
            const sourceUrl = stringValue(rec.url)?.trim();
            if (!sourceUrl) return undefined;
            const title = stringValue(rec.title)?.trim();
            const favicon = stringValue(rec.favicon)?.trim();
            return {
              url: sourceUrl,
              ...(title ? { title } : {}),
              ...(favicon ? { favicon } : {}),
            };
          })
          .filter((entry): entry is { url: string; title?: string; favicon?: string } => entry !== undefined)
      : [];

    return {
      text,
      ...(citations.length ? { citations } : {}),
      requestId: stringValue(data.request_id) ?? requestId,
      status,
      ...(rawContent !== undefined && typeof rawContent !== "string" ? { content: rawContent } : {}),
      ...(data.created_at !== undefined ? { createdAt: data.created_at } : {}),
      ...(data.usage !== undefined ? { usage: data.usage } : {}),
      ...(data.response_time !== undefined ? { responseTime: data.response_time } : {}),
    };
  }
}
