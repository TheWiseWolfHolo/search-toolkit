import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  HttpError, InvalidRequestError, isPlanLimit, isQuotaExhausted, PlanLimitError, ProviderFaultError,
  ProviderRejectedError, TargetPageError,
} from "../../errors.js";
import { redact } from "../../provenance.js";
import { safeSlice } from "../../shape.js";
import type { ImageSearchItem, ProviderConfig, SearchItem } from "../../types.js";
import {
  boundedJsonBlock, DEFAULT_MAX_JOB_JSON_CHARS, formatJobStarted, formatJobStatus, validateJobId,
} from "../async-job.js";
import {
  cleanHosts, formatExtractedLink, formatExtractedPage, parseRateLimitResetMs, READ_ONLY_OPEN,
  searchTool, timeoutOf, validateFetchTargetUrl, type RestAdapter, type RestAdapterContext,
} from "../base.js";
import { getProviderJson, postProviderJson, resolveProviderEndpoint, type ProviderHttpOptions } from "../http.js";
import {
  arrayArg, DEFAULT_ITEM_TEXT_CHARS, intArg, normalizeImageItem, normalizeItem, numberValue,
  objectRecord, optionalIntArg, pickDate, stringArg, stringValue,
} from "../normalize.js";
import {
  ACTION_OPEN, assertDateRange, collectWarnings, interleaveBuckets, jobStatusTool,
  requireNonBlankQuery, validateIsoCalendarDate,
} from "../schema.js";

const FIRECRAWL_ROOT = "https://api.firecrawl.dev";
const FIRECRAWL_SUFFIXES = [
  "/v2/search/research/papers", "/v2/search/developer", "/v2/search/gov", "/v2/batch/scrape",
  "/v2/scrape", "/v2/search", "/v2/map", "/v2/crawl", "/v2/agent", "/v2",
  "/v1/batch/scrape", "/v1/scrape", "/v1/search", "/v1/map", "/v1/crawl", "/v1/agent", "/v1/extract", "/v1",
] as const;
const FULL_SCRAPE_MAX_CHARS = 32_000;

const FIRECRAWL_TARGET_CODES = new Set([
  "SCRAPE_TIMEOUT", "SCRAPE_MARKDOWN_NOT_AVAILABLE", "SCRAPE_ALL_ENGINES_FAILED", "SCRAPE_SITE_ERROR",
  "SCRAPE_SSL_ERROR", "SCRAPE_DNS_RESOLUTION_ERROR", "SCRAPE_UNSUPPORTED_FILE_ERROR",
  "SCRAPE_PDF_ANTIBOT_ERROR", "SCRAPE_DOCUMENT_ANTIBOT_ERROR", "SCRAPE_PDF_INSUFFICIENT_TIME_ERROR",
  "SCRAPE_ACTION_ERROR", "SCRAPE_REDACT_PII_FAILED",
  "SCRAPE_NO_CACHED_DATA", "SCRAPE_LOCKDOWN_CACHE_MISS", "THIRD_PARTY_DATA_NOT_FOUND",
]);

const ADAPTER_CONTRACT_CODES = new Set([
  "UNKNOWN_FIELD", "UNRECOGNIZED_KEYS", "UNSUPPORTED_PARAMETER", "DEPRECATED_PARAMETER", "BAD_REQUEST_UNKNOWN_FIELD",
]);
const ADAPTER_CONTRACT_PATTERN = /unrecognized[\s_]+key|unknown[\s_]+(?:field|parameter)|deprecated[\s_]+(?:field|parameter)|unsupported[\s_]+(?:field|parameter)|is\s+not\s+a\s+valid\s+parameter/i;

const SCRAPE_FORMAT_STRINGS = [
  "markdown", "html", "rawHtml", "rawBase64", "links", "images", "emails", "phoneNumbers",
  "summary", "branding", "product", "menu", "screenshot", "changeTracking", "audio", "video",
] as const;

const SCRAPE_FORMAT_OBJECT_TYPES = [
  ...SCRAPE_FORMAT_STRINGS, "parse", "attributes", "network", "json", "question", "highlights",
] as const;

const LOCATION_SCHEMA = {
  type: "object",
  properties: {
    country: { type: "string", minLength: 2, maxLength: 2, description: "ISO 3166-1 alpha-2 country code (e.g. US)" },
    languages: { type: "array", items: { type: "string" }, description: "Preferred Accept-Language tags" },
  },
  additionalProperties: false,
};

const CORE_SCRAPE_PROPERTIES: Record<string, unknown> = {
  formats: {
    type: "array",
    minItems: 1,
    default: ["markdown"],
    items: {
      oneOf: [
        { type: "string", enum: [...SCRAPE_FORMAT_STRINGS] },
        { type: "object", properties: { type: { type: "string", enum: [...SCRAPE_FORMAT_OBJECT_TYPES] } }, required: ["type"], additionalProperties: true },
      ],
    },
    description: "Output formats (strings or { type, ... } objects)",
  },
  onlyMainContent: { type: "boolean", default: true, description: "Exclude headers, navs, and footers" },
  onlyCleanContent: { type: "boolean", description: "Beta LLM boilerplate cleanup over markdown" },
  redactPII: {
    oneOf: [
      { type: "boolean" },
      {
        type: "object",
        properties: {
          mode: { type: "string", enum: ["accurate", "aggressive", "fast"] },
          entities: { type: "array", items: { type: "string", enum: ["PERSON", "EMAIL", "PHONE", "LOCATION", "FINANCIAL", "SECRET"] } },
          replaceStyle: { type: "string", enum: ["tag", "mask", "remove"] },
        },
        additionalProperties: false,
      },
    ],
    description: "Redact PII from scraped output (+4 credits/page; replaces legacy 'pii' format)",
  },
  parsers: {
    type: "array",
    items: {
      oneOf: [
        { type: "string", enum: ["pdf", "image"] },
        {
          type: "object",
          properties: {
            type: { type: "string", enum: ["pdf", "image"] },
            mode: { type: "string", enum: ["fast", "auto", "ocr"] },
            maxPages: { type: "integer", minimum: 1, maximum: 10_000 },
            pages: { type: "boolean" },
            blocks: { type: "boolean" },
            pageMarkers: { type: "boolean" },
          },
          required: ["type"],
          additionalProperties: false,
        },
      ],
    },
    description: "Document parsers (default ['pdf', 'image']; pass [] to skip parsing)",
  },
  maxAge: { type: "integer", minimum: 0, description: "Max cached page age in milliseconds (0 forces live scrape)" },
  timeout: { type: "integer", minimum: 1_000, maximum: 300_000, default: 60_000, description: "Timeout in milliseconds (1000-300000)" },
  waitFor: { type: "integer", minimum: 0, maximum: 60_000, description: "Milliseconds to wait before scraping (0-60000)" },
  location: LOCATION_SCHEMA,
  proxy: { type: "string", enum: ["basic", "enhanced", "auto"], default: "auto" },
};

const FULL_SCRAPE_PROPERTIES: Record<string, unknown> = {
  ...CORE_SCRAPE_PROPERTIES,
  minAge: { type: "integer", minimum: 0, description: "Minimum cached age in ms (cache-only; misses return SCRAPE_NO_CACHED_DATA)" },
  timeoutBehavior: { type: "string", enum: ["fail", "return-partial"], default: "fail" },
  waitFor: {
    oneOf: [
      { type: "integer", minimum: 0, maximum: 60_000 },
      { type: "string", minLength: 1, maxLength: 2_048 },
    ],
    description: "Milliseconds to wait (0-60000) or a CSS selector string to wait for",
  },
  mobile: { type: "boolean", default: false },
  includeTags: { type: "array", items: { type: "string" } },
  excludeTags: { type: "array", items: { type: "string" } },
  dismissCookies: { type: "boolean" },
  dismissPopups: { type: "boolean" },
  includeFrames: { oneOf: [{ type: "boolean" }, { type: "string", enum: ["auto"] }] },
  checkPromptInjection: { type: "boolean", description: "Detect prompt injection in scraped page (+4 credits)" },
  lockdown: { type: "boolean", description: "Cache-only lockdown mode (+4 cr hit / 1 cr miss)" },
  blockAds: { type: "boolean", default: true },
  removeBase64Images: { type: "boolean", default: true },
  skipTlsVerification: { type: "boolean", default: false },
};

const GOV_COURT_TYPES = [
  "federal-supreme", "federal-appellate", "federal-district", "federal-bankruptcy", "federal-special",
  "military", "state-supreme", "state-appellate", "state-trial", "state-special", "state-attorney-general",
] as const;

const SCRAPE_JSON_SECTIONS: ReadonlyArray<readonly [string, string]> = [
  ["json", "Extracted JSON"],
  ["parsed", "Parsed Data"],
  ["attributes", "Attributes"],
  ["branding", "Branding"],
  ["product", "Product"],
  ["menu", "Menu"],
  ["changeTracking", "Change Tracking"],
];

const SCRAPE_STRUCTURED_FIELDS = [
  "markdown", "html", "rawHtml", "rawBase64", "summary", "links", "linksWithText", "images", "imageDetails",
  "emails", "phoneNumbers", "parsed", "attributes", "network", "screenshot", "audio", "video", "answer",
  "highlights", "json", "pages", "blocks", "actions", "changeTracking", "branding", "product", "menu",
] as const;

function firecrawlEndpoint(config: ProviderConfig, path: string): string {
  return resolveProviderEndpoint(config, FIRECRAWL_ROOT, path, FIRECRAWL_SUFFIXES);
}

function firecrawlRequestOptions(
  timeoutMs: number,
  signal: AbortSignal | undefined,
  allowSuccessFalse = false,
): ProviderHttpOptions {
  return {
    timeoutMs,
    signal,
    providerLabel: "Firecrawl",
    classifyHttpError: ({ status, headers, rawText, parsed, url }) =>
      mapFirecrawlHttpError(status, headers, rawText, parsed, url),
    ...(!allowSuccessFalse
      ? {
          checkBusinessError: (data, headers, url) =>
            data.success === false ? mapFirecrawlBusinessError(200, headers, "", data, url) : undefined,
        }
      : {}),
  };
}

export class FirecrawlAdapter implements RestAdapter {
  tools(): Tool[] {
    const scrapeOptionsSchema = {
      type: "object",
      properties: FULL_SCRAPE_PROPERTIES,
      additionalProperties: false,
      description: "Optional per-page scrape options (incurs per-page scrape credits)",
    };
    const crawlScrapeOptionsSchema = {
      type: "object",
      properties: { ...FULL_SCRAPE_PROPERTIES, waitFor: CORE_SCRAPE_PROPERTIES.waitFor },
      additionalProperties: false,
      description: "Optional per-page scrape options (incurs per-page scrape credits)",
    };

    return [
      {
        name: "firecrawl_scrape",
        title: "Firecrawl Scrape",
        description: "Scrape a single URL via Firecrawl v2 into Markdown, HTML, links, emails, phone numbers, CSS-parsed data, network captures, screenshots, or structured JSON.",
        inputSchema: {
          type: "object",
          properties: {
            url: { type: "string", minLength: 1, description: "Public http(s) URL to scrape" },
            ...FULL_SCRAPE_PROPERTIES,
          },
          required: ["url"],
          additionalProperties: false,
        },
        annotations: READ_ONLY_OPEN,
      },
      {
        name: "firecrawl_batch_scrape",
        title: "Firecrawl Batch Scrape",
        description: "Start an asynchronous Firecrawl v2 batch scrape job for 1-100 URLs. Poll progress with firecrawl_batch_scrape_status.",
        inputSchema: {
          type: "object",
          properties: {
            urls: { type: "array", minItems: 1, maxItems: 100, items: { type: "string", minLength: 1 }, description: "1 to 100 public http(s) URLs to scrape" },
            ignoreInvalidURLs: { type: "boolean", default: false },
            maxConcurrency: { type: "integer", minimum: 1 },
            ...CORE_SCRAPE_PROPERTIES,
          },
          required: ["urls"],
          additionalProperties: false,
        },
        annotations: ACTION_OPEN,
      },
      jobStatusTool(
        "firecrawl_batch_scrape_status",
        "Firecrawl Batch Scrape Status",
        "Poll a Firecrawl v2 batch scrape job (0 credits). Optionally fetch per-URL errors.",
        "id",
        { includeErrors: { type: "boolean", default: false, description: "Also fetch GET /v2/batch/scrape/{id}/errors" } },
      ),
      searchTool(
        "firecrawl_search",
        "Firecrawl Search",
        "Search the web, news, images, or papers through Firecrawl v2 (2 credits per 10 results; papers source is 0 credits).",
        {
          query: { type: "string", minLength: 1, maxLength: 500, description: "Search query (max 500 characters)" },
          limit: { type: "integer", minimum: 1, maximum: 100, default: 6 },
          sources: {
            type: "array",
            minItems: 1,
            items: {
              oneOf: [
                { type: "string", enum: ["web", "news", "images", "papers"] },
                { type: "object", properties: { type: { type: "string", enum: ["web", "news", "images", "papers"] } }, required: ["type"], additionalProperties: true },
              ],
            },
            description: "Result verticals: web, news, images, or papers",
          },
          categories: {
            type: "array",
            minItems: 1,
            items: { type: "string", enum: ["research", "pdf", "developer", "gov"] },
            description: "Category filters (developer and gov must each be used alone)",
          },
          includeDomains: { type: "array", items: { type: "string" }, description: "Hostnames to include" },
          excludeDomains: { type: "array", items: { type: "string" }, description: "Hostnames to exclude" },
          fromDate: { type: "string", format: "date", description: "Start date YYYY-MM-DD (mutually exclusive with tbs)" },
          toDate: { type: "string", format: "date", description: "End date YYYY-MM-DD (mutually exclusive with tbs)" },
          tbs: { type: "string", description: "Time-based search filter such as qdr:d, qdr:w, qdr:m, qdr:y, sbd:1 (mutually exclusive with fromDate/toDate)" },
          location: { type: "string", description: "Geo location string (e.g. 'San Francisco,California,United States')" },
          country: { type: "string", minLength: 2, maxLength: 2, description: "ISO 3166-1 alpha-2 country code" },
          safe: { type: "boolean", description: "Enable SafeSearch filtering" },
          highlights: {
            oneOf: [
              { type: "boolean" },
              { type: "object", properties: { maxCharacters: { type: "integer", minimum: 100, maximum: 20_000 } }, required: ["maxCharacters"], additionalProperties: false },
            ],
            description: "Include query-aware highlights (default true)",
          },
          lane: { type: "string", enum: ["instant", "ultra"], default: "instant", description: "instant (default) or ultra (calls paid data sources up to 20 credits)" },
          scrapeOptions: scrapeOptionsSchema,
          timeout: { type: "integer", minimum: 1_000, maximum: 300_000, default: 60_000 },
        },
      ),
      searchTool(
        "firecrawl_developer_search",
        "Firecrawl Developer Search",
        "Search Firecrawl's Developer Index across documentation, GitHub issues, pull requests, and READMEs (2 credits per 10 results).",
        {
          limit: { type: "integer", minimum: 1, maximum: 100, default: 10 },
          types: { type: "array", minItems: 1, items: { type: "string", enum: ["doc", "issue", "pull_request", "readme"] } },
          repos: { type: "array", items: { type: "string" }, description: "Filter to owner/repo identifiers" },
          sources: { type: "array", maxItems: 20, items: { type: "string", maxLength: 512 }, description: "Up to 20 documentation source IDs" },
          skills: { type: "string", enum: ["only"], description: "Pass 'only' to restrict results to agent skills" },
          passages: { type: "integer", minimum: 1, maximum: 5, default: 1, description: "Passages returned per match (1-5)" },
          language: { type: "string", description: "Repository programming language filter" },
          topic: { type: "string", description: "Repository topic filter" },
          license: { type: "string", description: "Repository license filter" },
          minStars: { type: "integer", minimum: 0 },
          maxStars: { type: "integer", minimum: 0 },
          archived: { type: "boolean" },
          fork: { type: "boolean" },
        },
      ),
      searchTool(
        "firecrawl_research_search_papers",
        "Firecrawl Research Papers Search",
        "Search Firecrawl's Research Index of academic papers (0 credits; subject to team daily cap).",
        {
          limit: { type: "integer", minimum: 1, maximum: 500, default: 10 },
          authors: { type: "array", items: { type: "string" }, description: "Author names to filter by" },
          categories: { type: "array", items: { type: "string" }, description: "Subject categories (e.g. cs.AI)" },
          from: { type: "string", format: "date", description: "Earliest date (YYYY-MM-DD)" },
          to: { type: "string", format: "date", description: "Latest date (YYYY-MM-DD)" },
        },
      ),
      searchTool(
        "firecrawl_gov_search",
        "Firecrawl Government Search",
        "Search Firecrawl's Government and legal opinions index (0 credits; subject to team daily cap).",
        {
          limit: { type: "integer", minimum: 1, maximum: 100, default: 10 },
          jurisdiction: { type: "string", description: "Jurisdiction code (e.g. us or us-ca)" },
          court: { type: "string", description: "CourtListener court ID" },
          courtType: { type: "string", enum: [...GOV_COURT_TYPES] },
          cites: { type: "array", maxItems: 32, items: { type: "string" }, description: "Up to 32 cited case identifiers" },
          domain: { type: "string", description: "Restrict to a single hostname" },
          sources: { type: "array", minItems: 1, items: { type: "string", enum: ["web", "gov"] }, description: "Sources to query: web (default), gov (rich legal metadata), or both" },
        },
      ),
      {
        name: "firecrawl_map",
        title: "Firecrawl Map",
        description: "Discover URLs on a website quickly via Firecrawl v2 /v2/map (1 credit per call).",
        inputSchema: {
          type: "object",
          properties: {
            url: { type: "string", minLength: 1, description: "Base http(s) URL to map" },
            search: { type: "string", description: "Optional search string to rank discovered URLs" },
            sitemap: { type: "string", enum: ["skip", "include", "only"], default: "include" },
            includeSubdomains: { type: "boolean", default: true },
            ignoreQueryParameters: { type: "boolean", default: true },
            ignoreCache: { type: "boolean", default: false },
            limit: { type: "integer", minimum: 1, maximum: 100_000, default: 100 },
            timeout: { type: "integer", minimum: 1_000, maximum: 300_000 },
            location: LOCATION_SCHEMA,
          },
          required: ["url"],
          additionalProperties: false,
        },
        annotations: READ_ONLY_OPEN,
      },
      {
        name: "firecrawl_crawl",
        title: "Firecrawl Crawl",
        description: "Start an asynchronous Firecrawl v2 site crawl job. Poll progress with firecrawl_crawl_status.",
        inputSchema: {
          type: "object",
          properties: {
            url: { type: "string", minLength: 1, description: "Starting http(s) URL to crawl" },
            prompt: { type: "string", description: "Natural-language instructions for crawl path generation" },
            limit: { type: "integer", minimum: 1, maximum: 10_000, default: 25 },
            maxDiscoveryDepth: { type: "integer", minimum: 0 },
            includePaths: { type: "array", maxItems: 1_000, items: { type: "string", maxLength: 2_000 } },
            excludePaths: { type: "array", maxItems: 1_000, items: { type: "string", maxLength: 2_000 } },
            sitemap: { type: "string", enum: ["skip", "include", "only"], default: "include" },
            crawlEntireDomain: { type: "boolean", default: false },
            allowExternalLinks: { type: "boolean", default: false },
            allowSubdomains: { type: "boolean", default: false },
            delay: { type: "number", minimum: 0, maximum: 60, description: "Delay between requests in seconds (forces concurrency 1)" },
            maxConcurrency: { type: "integer", minimum: 1 },
            scrapeOptions: crawlScrapeOptionsSchema,
          },
          required: ["url"],
          additionalProperties: false,
        },
        annotations: ACTION_OPEN,
      },
      jobStatusTool(
        "firecrawl_crawl_status",
        "Firecrawl Crawl Status",
        "Poll a Firecrawl v2 crawl job (0 credits). Optionally fetch per-URL errors.",
        "id",
        { includeErrors: { type: "boolean", default: false, description: "Also fetch GET /v2/crawl/{id}/errors" } },
      ),
      {
        name: "firecrawl_agent",
        title: "Firecrawl Agent",
        description: "Start an asynchronous Firecrawl v2 autonomous extraction/research agent job. Poll with firecrawl_agent_status.",
        inputSchema: {
          type: "object",
          properties: {
            prompt: { type: "string", minLength: 1, maxLength: 10_000, description: "Natural-language goal or extraction task" },
            urls: { type: "array", minItems: 1, items: { type: "string", minLength: 1 }, description: "Optional seed or constrained http(s) URLs" },
            schema: { oneOf: [{ type: "object" }, { type: "string", minLength: 1 }], description: "Optional JSON Schema for structured extraction" },
            maxCredits: { type: "number", minimum: 1, default: 2_500, description: "Maximum credits the agent may spend (default 2500)" },
            strictConstrainToURLs: { type: "boolean", description: "Restrict agent navigation strictly to provided urls" },
            model: { type: "string", enum: ["spark-2", "spark-1-mini", "spark-1-pro"], description: "Agent model (default spark-2)" },
            effort: { type: "string", enum: ["low", "medium", "high"] },
            mode: { type: "string", enum: ["extract", "chat"], default: "extract" },
            threadId: { type: "string", minLength: 1, description: "Existing agent thread UUID for follow-up turns" },
            location: { type: "object", properties: { country: { type: "string", minLength: 2, maxLength: 2 } }, additionalProperties: false },
            safe: { type: "boolean" },
          },
          required: ["prompt"],
          additionalProperties: false,
        },
        annotations: ACTION_OPEN,
      },
      jobStatusTool(
        "firecrawl_agent_status",
        "Firecrawl Agent Status",
        "Poll a Firecrawl v2 agent job by jobId (0 credits).",
        "jobId",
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
      case "firecrawl_scrape": return this.callScrape(args, key, config, context);
      case "firecrawl_batch_scrape": return this.callBatchScrape(args, key, config, context);
      case "firecrawl_batch_scrape_status": return this.callAsyncStatus("Batch scrape", "/v2/batch/scrape", args, key, config, context);
      case "firecrawl_search": return this.callSearch(args, key, config, context);
      case "firecrawl_developer_search": return this.callDeveloperSearch(args, key, config, context);
      case "firecrawl_research_search_papers": return this.callResearchPapers(args, key, config, context);
      case "firecrawl_gov_search": return this.callGovSearch(args, key, config, context);
      case "firecrawl_map": return this.callMap(args, key, config, context);
      case "firecrawl_crawl": return this.callCrawl(args, key, config, context);
      case "firecrawl_crawl_status": return this.callAsyncStatus("Crawl", "/v2/crawl", args, key, config, context);
      case "firecrawl_agent": return this.callAgent(args, key, config, context);
      case "firecrawl_agent_status": return this.callAgentStatus(args, key, config, context);
      default:
        throw new InvalidRequestError(`Unknown Firecrawl tool: ${tool}`);
    }
  }

  private authHeaders(key: string): Record<string, string> {
    return { Authorization: `Bearer ${key}` };
  }

  private async callScrape(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const url = stringArg(args, "url").trim();
    validateFetchTargetUrl(url, "firecrawl_scrape");
    const scrapeBody = buildScrapeOptions(args, true);
    const upstreamTimeout = numberValue(scrapeBody.timeout) ?? 60_000;
    const data = await postProviderJson(
      firecrawlEndpoint(config, "/v2/scrape"),
      this.authHeaders(key),
      { url, ...scrapeBody },
      firecrawlRequestOptions(
        timeoutOf(config, Math.max(75_000, upstreamTimeout + 15_000), { maxMs: 330_000 }),
        context?.signal,
      ),
    );
    return formatFirecrawlScrapeResult(objectRecord(data.data), url, Array.isArray(scrapeBody.formats) ? scrapeBody.formats : undefined);
  }

  private async callBatchScrape(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const ignoreInvalidURLs = args.ignoreInvalidURLs === true;
    const urls = collectBatchUrls(args.urls, "firecrawl_batch_scrape", 100, ignoreInvalidURLs);
    const body: Record<string, unknown> = { urls, ...buildScrapeOptions(args, false) };
    if (typeof args.ignoreInvalidURLs === "boolean") body.ignoreInvalidURLs = args.ignoreInvalidURLs;
    const maxConcurrency = optionalIntArg(args, "maxConcurrency", 1, 10_000);
    if (maxConcurrency !== undefined) body.maxConcurrency = maxConcurrency;
    const res = await postProviderJson(
      firecrawlEndpoint(config, "/v2/batch/scrape"),
      this.authHeaders(key),
      body,
      {
        ...firecrawlRequestOptions(timeoutOf(config, 30_000), context?.signal),
        guardNetworkDropAsUnknownAcceptance: { stopProviderFailover: true },
      },
    );
    const id = stringValue(res.id)?.trim() || stringValue(res.jobId)?.trim() || "";
    if (!id) {
      throw new ProviderFaultError(
        "Firecrawl batch scrape response did not include a verifiable job id; upstream acceptance is unknown",
        { scope: "provider", acceptance: "unknown", status: 502, maxKeyRetries: 0, stopProviderFailover: true },
      );
    }
    const statusUrl = stringValue(res.url);
    const invalidURLs = Array.isArray(res.invalidURLs) ? res.invalidURLs.map(String).filter(Boolean) : undefined;
    return {
      text: formatJobStarted({
        label: `Batch scrape job (${urls.length} URL${urls.length === 1 ? "" : "s"})`,
        id,
        statusTool: "firecrawl_batch_scrape_status",
        extraLines: invalidURLs?.length ? [`Invalid URLs skipped: ${invalidURLs.join(", ")}`] : undefined,
      }),
      id,
      ...(statusUrl ? { url: statusUrl } : {}),
      ...(invalidURLs?.length ? { invalidURLs } : {}),
    };
  }

  private async callAsyncStatus(
    label: string,
    basePath: string,
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const id = validateJobId(args.id, "id");
    const encoded = encodeURIComponent(id);
    const opts = firecrawlRequestOptions(timeoutOf(config, 30_000), context?.signal, true);
    const statusData = await getProviderJson(firecrawlEndpoint(config, `${basePath}/${encoded}`), this.authHeaders(key), opts);
    const errorReport = args.includeErrors === true
      ? await getProviderJson(firecrawlEndpoint(config, `${basePath}/${encoded}/errors`), this.authHeaders(key), opts)
      : undefined;
    return formatAsyncJobStatus(label, id, statusData, errorReport);
  }

  private async callSearch(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const query = requireNonBlankQuery(args, "query", "firecrawl_search");
    const limit = intArg(args, "limit", 6, 1, 100);
    const body: Record<string, unknown> = { query, limit };

    const sources = normalizeSearchSources(args.sources);
    if (sources) body.sources = sources;

    const categories = arrayArg(args, "categories");
    if (categories.length) {
      if (categories.includes("github")) {
        throw new InvalidRequestError("Firecrawl v2 removed the 'github' search category; use 'developer' or firecrawl_developer_search");
      }
      if ((categories.includes("developer") || categories.includes("gov")) && categories.length > 1) {
        throw new InvalidRequestError("Firecrawl search categories 'developer' and 'gov' must each be used as the sole category");
      }
      body.categories = categories;
    }

    const includeDomains = cleanHosts(arrayArg(args, "includeDomains"));
    const excludeDomains = cleanHosts(arrayArg(args, "excludeDomains"));
    if (includeDomains.length) body.includeDomains = includeDomains;
    if (excludeDomains.length) body.excludeDomains = excludeDomains;

    const rawFrom = stringArg(args, "fromDate").trim();
    const rawTo = stringArg(args, "toDate").trim();
    const tbs = stringArg(args, "tbs").trim();
    if ((rawFrom || rawTo) && tbs) {
      throw new InvalidRequestError("firecrawl_search cannot combine fromDate/toDate with tbs");
    }
    const fromDate = rawFrom ? validateIsoCalendarDate(rawFrom, "firecrawl_search fromDate") : undefined;
    const toDate = rawTo ? validateIsoCalendarDate(rawTo, "firecrawl_search toDate") : undefined;
    assertDateRange(fromDate, toDate, "firecrawl_search fromDate", "firecrawl_search toDate");
    if (fromDate || toDate) {
      body.date = { ...(fromDate ? { from: fromDate } : {}), ...(toDate ? { to: toDate } : {}) };
    } else if (tbs) {
      body.tbs = tbs;
    }

    const location = stringArg(args, "location").trim();
    if (location) body.location = location;
    const country = stringArg(args, "country").trim().toUpperCase();
    if (country) body.country = country;
    if (typeof args.safe === "boolean") body.safe = args.safe;

    if (typeof args.highlights === "boolean") {
      body.highlights = args.highlights;
    } else if (args.highlights && typeof args.highlights === "object" && !Array.isArray(args.highlights)) {
      const maxCharacters = optionalIntArg(args.highlights as Record<string, unknown>, "maxCharacters", 100, 20_000);
      if (maxCharacters !== undefined) body.highlights = { maxCharacters };
    }

    const lane = stringArg(args, "lane", "instant").trim();
    if (lane === "instant" || lane === "ultra") body.lane = lane;

    const hasScrapeOptions = args.scrapeOptions && typeof args.scrapeOptions === "object" && !Array.isArray(args.scrapeOptions);
    if (hasScrapeOptions) {
      body.scrapeOptions = buildScrapeOptions(args.scrapeOptions as Record<string, unknown>, true);
    }

    const upstreamTimeout = optionalIntArg(args, "timeout", 1_000, 300_000);
    if (upstreamTimeout !== undefined) body.timeout = upstreamTimeout;
    const scrapeTimeout = hasScrapeOptions
      ? optionalIntArg(args.scrapeOptions as Record<string, unknown>, "timeout", 1_000, 300_000)
      : undefined;
    const effectiveTimeout = Math.max(upstreamTimeout ?? 0, scrapeTimeout ?? 0);

    const res = await postProviderJson(
      firecrawlEndpoint(config, "/v2/search"),
      this.authHeaders(key),
      body,
      firecrawlRequestOptions(
        timeoutOf(config, Math.max(hasScrapeOptions ? 75_000 : 30_000, (effectiveTimeout || 30_000) + 15_000), { maxMs: 330_000 }),
        context?.signal,
      ),
    );

    const maxChars = hasScrapeOptions ? FULL_SCRAPE_MAX_CHARS : DEFAULT_ITEM_TEXT_CHARS;
    const dataObj = res.data && typeof res.data === "object" && !Array.isArray(res.data)
      ? res.data as Record<string, unknown>
      : undefined;

    const buckets: SearchItem[][] = [];
    let images: ImageSearchItem[] | undefined;

    if (dataObj) {
      if (Array.isArray(dataObj.web) && dataObj.web.length) {
        buckets.push(dataObj.web.map((row) => normalizeFirecrawlSearchRow(row, maxChars)));
      }
      if (Array.isArray(dataObj.news) && dataObj.news.length) {
        buckets.push(dataObj.news.map((row) => normalizeFirecrawlSearchRow(row, maxChars)));
      }
      if (Array.isArray(dataObj.papers) && dataObj.papers.length) {
        buckets.push(dataObj.papers.map(normalizeFirecrawlPaper));
      }
      if (Array.isArray(dataObj.images)) {
        images = dataObj.images
          .map(normalizeFirecrawlImage)
          .filter((item): item is ImageSearchItem => item !== undefined)
          .slice(0, limit);
      }
    } else if (Array.isArray(res.data)) {
      buckets.push(res.data.map((row) => normalizeFirecrawlSearchRow(row, maxChars)));
    } else if (Array.isArray(res.results)) {
      buckets.push(res.results.map((row) => normalizeFirecrawlSearchRow(row, maxChars)));
    }

    const interleaved = interleaveBuckets(buckets, limit, (item) => item.url || undefined);
    const wantsImagesOnly = Boolean(
      sources?.length && sources.every((entry) => (typeof entry === "string" ? entry : entry.type) === "images"),
    );
    const finalItems: SearchItem[] = interleaved.length === 0 && images?.length && wantsImagesOnly
      ? images.slice(0, limit)
      : interleaved;

    const creditsUsed = numberValue(res.creditsUsed);
    const warnings = collectWarnings(res.warning, res.warnings);
    const id = stringValue(res.id);
    const responseLane = stringValue(res.lane);
    return {
      items: finalItems,
      ...(creditsUsed !== undefined ? { creditsUsed } : {}),
      ...(warnings.length ? { warning: warnings[0], warnings } : {}),
      ...(images?.length && !wantsImagesOnly ? { images } : {}),
      ...(id ? { id } : {}),
      ...(responseLane ? { lane: responseLane } : {}),
    };
  }

  private async callDeveloperSearch(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const query = requireNonBlankQuery(args, "query", "firecrawl_developer_search");
    const limit = intArg(args, "limit", 10, 1, 100);
    const types = arrayArg(args, "types");
    const repos = arrayArg(args, "repos");
    const sources = arrayArg(args, "sources");
    if (repos.length && types.length && !types.some((t) => t === "issue" || t === "pull_request" || t === "readme")) {
      throw new InvalidRequestError("firecrawl_developer_search repos filter requires at least one of issue, pull_request, or readme in types");
    }
    if (sources.length && types.length && !types.includes("doc")) {
      throw new InvalidRequestError("firecrawl_developer_search sources filter requires 'doc' in types");
    }
    const minStars = optionalIntArg(args, "minStars", 0, Number.MAX_SAFE_INTEGER);
    const maxStars = optionalIntArg(args, "maxStars", 0, Number.MAX_SAFE_INTEGER);
    if (minStars !== undefined && maxStars !== undefined && minStars > maxStars) {
      throw new InvalidRequestError("firecrawl_developer_search minStars must be <= maxStars");
    }

    const body: Record<string, unknown> = { query, k: limit };
    if (types.length) body.types = types;
    if (repos.length) body.repos = repos;
    if (sources.length) body.sources = sources.slice(0, 20);
    if (stringArg(args, "skills").trim() === "only") body.skills = "only";
    const passages = optionalIntArg(args, "passages", 1, 5);
    if (passages !== undefined) body.passages = passages;
    for (const field of ["language", "topic", "license"] as const) {
      const value = stringArg(args, field).trim();
      if (value) body[field] = value;
    }
    if (minStars !== undefined) body.min_stars = minStars;
    if (maxStars !== undefined) body.max_stars = maxStars;
    if (typeof args.archived === "boolean") body.archived = args.archived;
    if (typeof args.fork === "boolean") body.fork = args.fork;

    const res = await postProviderJson(
      firecrawlEndpoint(config, "/v2/search/developer"),
      this.authHeaders(key),
      body,
      firecrawlRequestOptions(timeoutOf(config, 30_000), context?.signal),
    );
    const rows = Array.isArray(res.results) ? res.results : [];
    const items: SearchItem[] = rows.slice(0, limit).map((raw) => {
      const row = objectRecord(raw);
      const passageTexts = Array.isArray(row.passages)
        ? row.passages.map((e) => (typeof e === "string" ? e.trim() : stringValue(objectRecord(e).text)?.trim() ?? "")).filter(Boolean)
        : [];
      const base = normalizeItem(
        passageTexts.length ? { ...row, text: passageTexts.join("\n"), highlights: passageTexts } : row,
        { resolveRelative: true },
      );
      return base;
    });
    return {
      items,
      ...(res.coverage && typeof res.coverage === "object" ? { coverage: res.coverage } : {}),
      ...(typeof res.reranked === "boolean" ? { reranked: res.reranked } : {}),
      ...(Array.isArray(res.repos) ? { repos: res.repos } : {}),
      ...(Array.isArray(res.sources) ? { sources: res.sources } : {}),
    };
  }

  private async callResearchPapers(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const query = requireNonBlankQuery(args, "query", "firecrawl_research_search_papers");
    const limit = intArg(args, "limit", 10, 1, 500);
    const rawFrom = stringArg(args, "from").trim();
    const rawTo = stringArg(args, "to").trim();
    const from = rawFrom ? validateIsoCalendarDate(rawFrom, "firecrawl_research_search_papers from") : undefined;
    const to = rawTo ? validateIsoCalendarDate(rawTo, "firecrawl_research_search_papers to") : undefined;
    assertDateRange(from, to, "firecrawl_research_search_papers from", "firecrawl_research_search_papers to");

    const url = new URL(firecrawlEndpoint(config, "/v2/search/research/papers"));
    url.searchParams.set("query", query);
    url.searchParams.set("k", String(limit));
    for (const author of arrayArg(args, "authors")) url.searchParams.append("authors", author);
    for (const category of arrayArg(args, "categories")) url.searchParams.append("categories", category);
    if (from) url.searchParams.set("from", from);
    if (to) url.searchParams.set("to", to);

    const res = await getProviderJson(
      url.toString(),
      this.authHeaders(key),
      firecrawlRequestOptions(timeoutOf(config, 30_000), context?.signal),
    );
    const rows = Array.isArray(res.results) ? res.results : [];
    return { items: rows.slice(0, limit).map(normalizeFirecrawlPaper) };
  }

  private async callGovSearch(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const query = requireNonBlankQuery(args, "query", "firecrawl_gov_search");
    const limit = intArg(args, "limit", 10, 1, 100);
    const body: Record<string, unknown> = { query, k: limit };
    for (const field of ["jurisdiction", "court", "courtType"] as const) {
      const value = stringArg(args, field).trim();
      if (value) body[field] = value;
    }
    const cites = arrayArg(args, "cites").slice(0, 32);
    if (cites.length) body.cites = cites;
    const rawDomain = stringArg(args, "domain").trim();
    if (rawDomain) {
      const host = cleanHosts([rawDomain])[0];
      if (host) body.domain = host;
    }
    const sources = arrayArg(args, "sources").filter((entry) => entry === "web" || entry === "gov");
    if (sources.length) body.sources = sources;

    const res = await postProviderJson(
      firecrawlEndpoint(config, "/v2/search/gov"),
      this.authHeaders(key),
      body,
      firecrawlRequestOptions(timeoutOf(config, 30_000), context?.signal),
    );

    const dataObj = res.data && typeof res.data === "object" && !Array.isArray(res.data)
      ? res.data as Record<string, unknown>
      : undefined;
    const buckets: SearchItem[][] = [];
    if (dataObj) {
      if (Array.isArray(dataObj.gov) && dataObj.gov.length) buckets.push(dataObj.gov.map(normalizeGovRow));
      if (Array.isArray(dataObj.web) && dataObj.web.length) buckets.push(dataObj.web.map(normalizeGovRow));
    } else if (Array.isArray(res.results)) {
      buckets.push(res.results.map(normalizeGovRow));
    }

    const warnings = collectWarnings(res.warning, res.warnings);
    return {
      items: interleaveBuckets(buckets, limit, (item) => item.url || undefined),
      ...(warnings.length ? { warning: warnings[0], warnings } : {}),
    };
  }

  private async callMap(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const url = stringArg(args, "url").trim();
    validateFetchTargetUrl(url, "firecrawl_map");
    const limit = intArg(args, "limit", 100, 1, 100_000);
    const body: Record<string, unknown> = { url, limit };

    const search = stringArg(args, "search").trim();
    if (search) body.search = search;
    const sitemap = stringArg(args, "sitemap").trim();
    if (sitemap === "skip" || sitemap === "include" || sitemap === "only") body.sitemap = sitemap;
    for (const field of ["includeSubdomains", "ignoreQueryParameters", "ignoreCache"] as const) {
      if (typeof args[field] === "boolean") body[field] = args[field];
    }
    const upstreamTimeout = optionalIntArg(args, "timeout", 1_000, 300_000);
    if (upstreamTimeout !== undefined) body.timeout = upstreamTimeout;
    const location = normalizeLocation(args.location);
    if (location) body.location = location;

    const res = await postProviderJson(
      firecrawlEndpoint(config, "/v2/map"),
      this.authHeaders(key),
      body,
      firecrawlRequestOptions(
        timeoutOf(config, Math.max(45_000, (upstreamTimeout ?? 30_000) + 15_000), { maxMs: 330_000 }),
        context?.signal,
      ),
    );
    const rawLinks = Array.isArray(res.links) ? res.links.slice(0, limit) : [];
    const items: SearchItem[] = rawLinks
      .map((entry) => {
        if (typeof entry === "string") {
          const href = entry.trim();
          return href ? { title: href, url: href, text: "" } : undefined;
        }
        const item = normalizeItem(entry);
        return item.url ? item : undefined;
      })
      .filter((entry): entry is SearchItem => entry !== undefined);
    const warnings = collectWarnings(res.warning, res.warnings);
    return {
      items,
      links: rawLinks,
      ...(warnings.length ? { warning: warnings[0], warnings } : {}),
    };
  }

  private async callCrawl(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const url = stringArg(args, "url").trim();
    validateFetchTargetUrl(url, "firecrawl_crawl");
    const limit = intArg(args, "limit", 25, 1, 10_000);
    const body: Record<string, unknown> = { url, limit };

    const prompt = stringArg(args, "prompt").trim();
    if (prompt) body.prompt = prompt;
    const maxDiscoveryDepth = optionalIntArg(args, "maxDiscoveryDepth", 0, 100);
    if (maxDiscoveryDepth !== undefined) body.maxDiscoveryDepth = maxDiscoveryDepth;
    const includePaths = arrayArg(args, "includePaths").slice(0, 1_000);
    const excludePaths = arrayArg(args, "excludePaths").slice(0, 1_000);
    if (includePaths.length) body.includePaths = includePaths;
    if (excludePaths.length) body.excludePaths = excludePaths;
    const sitemap = stringArg(args, "sitemap").trim();
    if (sitemap === "skip" || sitemap === "include" || sitemap === "only") body.sitemap = sitemap;
    for (const field of ["crawlEntireDomain", "allowExternalLinks", "allowSubdomains"] as const) {
      if (typeof args[field] === "boolean") body[field] = args[field];
    }
    const delay = numberValue(args.delay);
    if (delay !== undefined) body.delay = Math.min(60, Math.max(0, delay));
    const maxConcurrency = optionalIntArg(args, "maxConcurrency", 1, 10_000);
    if (maxConcurrency !== undefined) body.maxConcurrency = maxConcurrency;
    const rawScrapeOptions = args.scrapeOptions && typeof args.scrapeOptions === "object" && !Array.isArray(args.scrapeOptions)
      ? args.scrapeOptions as Record<string, unknown>
      : {};
    body.scrapeOptions = buildScrapeOptions(rawScrapeOptions, false);

    const res = await postProviderJson(
      firecrawlEndpoint(config, "/v2/crawl"),
      this.authHeaders(key),
      body,
      {
        ...firecrawlRequestOptions(timeoutOf(config, 30_000), context?.signal),
        guardNetworkDropAsUnknownAcceptance: { stopProviderFailover: true },
      },
    );
    const id = stringValue(res.id)?.trim() || stringValue(res.jobId)?.trim() || "";
    if (!id) {
      throw new ProviderFaultError(
        "Firecrawl crawl response did not include a verifiable job id; upstream acceptance is unknown",
        { scope: "provider", acceptance: "unknown", status: 502, maxKeyRetries: 0, stopProviderFailover: true },
      );
    }
    const statusUrl = stringValue(res.url);
    return {
      text: formatJobStarted({
        label: `Crawl job for ${url} (limit: ${limit})`,
        id,
        statusTool: "firecrawl_crawl_status",
      }),
      id,
      ...(statusUrl ? { url: statusUrl } : {}),
      ...(res.promptGeneratedOptions !== undefined ? { promptGeneratedOptions: res.promptGeneratedOptions } : {}),
      ...(res.finalCrawlerOptions !== undefined ? { finalCrawlerOptions: res.finalCrawlerOptions } : {}),
    };
  }

  private async callAgent(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const prompt = requireNonBlankQuery(args, "prompt", "firecrawl_agent");
    const body: Record<string, unknown> = { prompt };

    if (Array.isArray(args.urls)) {
      body.urls = collectBatchUrls(args.urls, "firecrawl_agent", 100, false);
    }
    if (args.schema !== undefined) body.schema = parseJsonObjectArg(args.schema, "firecrawl_agent", "schema");
    const maxCredits = numberValue(args.maxCredits);
    body.maxCredits = maxCredits !== undefined ? Math.max(1, maxCredits) : 2_500;
    if (typeof args.strictConstrainToURLs === "boolean") body.strictConstrainToURLs = args.strictConstrainToURLs;
    for (const field of ["model", "effort", "mode", "threadId"] as const) {
      const value = stringArg(args, field).trim();
      if (value) body[field] = value;
    }
    const location = normalizeLocation(args.location);
    if (location) body.location = location;
    if (typeof args.safe === "boolean") body.safe = args.safe;

    const res = await postProviderJson(
      firecrawlEndpoint(config, "/v2/agent"),
      this.authHeaders(key),
      body,
      {
        ...firecrawlRequestOptions(timeoutOf(config, 30_000), context?.signal),
        guardNetworkDropAsUnknownAcceptance: { stopProviderFailover: true },
      },
    );
    const id = stringValue(res.id)?.trim() || stringValue(res.jobId)?.trim() || "";
    if (!id) {
      throw new ProviderFaultError(
        "Firecrawl agent response did not include a verifiable job id; upstream acceptance is unknown",
        { scope: "provider", acceptance: "unknown", status: 502, maxKeyRetries: 0, stopProviderFailover: true },
      );
    }
    const resThreadId = stringValue(res.threadId);
    const threadTurn = numberValue(res.threadTurn);
    return {
      text: formatJobStarted({
        label: `Firecrawl agent job (maxCredits: ${body.maxCredits})`,
        id,
        statusTool: "firecrawl_agent_status",
        idParam: "jobId",
        extraLines: resThreadId
          ? [`Thread: ${resThreadId}${threadTurn !== undefined ? ` (turn ${threadTurn})` : ""}`]
          : undefined,
      }),
      id,
      ...(resThreadId ? { threadId: resThreadId } : {}),
      ...(threadTurn !== undefined ? { threadTurn } : {}),
    };
  }

  private async callAgentStatus(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const jobId = validateJobId(args.jobId, "jobId");
    const res = await getProviderJson(
      firecrawlEndpoint(config, `/v2/agent/${encodeURIComponent(jobId)}`),
      this.authHeaders(key),
      firecrawlRequestOptions(timeoutOf(config, 30_000), context?.signal, true),
    );
    const status = stringValue(res.status) ?? "unknown";
    const creditsUsed = numberValue(res.creditsUsed);
    const stopReason = stringValue(res.stopReason);
    const payload = res.data !== undefined && res.data !== null ? res.data : res.partial;
    const dataHeading = res.data !== undefined && res.data !== null ? "## Result" : res.partial !== undefined && res.partial !== null ? "## Partial Result" : undefined;
    return {
      ...res,
      text: formatJobStatus({
        label: "Firecrawl agent",
        id: jobId,
        status: stopReason ? `${status} [stopReason: ${stopReason}]` : status,
        creditsUsed,
        error: stringValue(res.error)?.trim(),
        summary: stringValue(res.message)?.trim(),
        data: payload,
        dataHeading,
        maxJsonChars: DEFAULT_MAX_JOB_JSON_CHARS,
      }),
    };
  }
}

function mapFirecrawlCodeError(
  codeUpper: string,
  code: string,
  rawErr: string,
  safeErr: string,
  retryAfterMs: number | undefined,
): Error | undefined {
  if (codeUpper === "UNSUPPORTED_SITE" || /do not support this site/i.test(rawErr)) {
    return new TargetPageError(safeErr || "Firecrawl does not support this site");
  }
  if (codeUpper === "SCRAPE_PROMPT_INJECTION_DETECTED") {
    return new TargetPageError(safeErr || "SCRAPE_PROMPT_INJECTION_DETECTED", 403);
  }
  if (codeUpper === "PAID_PLAN_REQUIRED") {
    return new PlanLimitError(new HttpError(`HTTP 403 (${code}): ${safeErr}`, 403));
  }
  if (codeUpper === "INDEX_DAILY_LIMIT") {
    // Per-vertical daily cap: NEVER bench the API key or sibling slots, and allow automatic failover.
    return new ProviderFaultError(`HTTP 429 (INDEX_DAILY_LIMIT): ${safeErr}`, {
      scope: "workspace",
      acceptance: "not_accepted",
      status: 429,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      stopProviderFailover: false,
      benchScope: "none",
    });
  }
  if (FIRECRAWL_TARGET_CODES.has(codeUpper)) {
    return new TargetPageError(code && !safeErr.includes(code) ? `${code}: ${safeErr}` : (safeErr || code));
  }
  return undefined;
}

function mapFirecrawlBusinessError(
  status: number,
  headers: Headers,
  rawText: string,
  parsed: Record<string, unknown>,
  url: string,
): Error {
  const code = stringValue(parsed.code)?.trim() ?? "";
  const codeUpper = code.toUpperCase();
  const rawErr = stringValue(parsed.error) ?? stringValue(parsed.message) ?? "";
  const safeErr = redact(rawErr || rawText).slice(0, 500);
  const retryAfterMs = parseRateLimitResetMs(headers) ?? parseResetsAtMs(parsed.resetsAt);
  const byCode = mapFirecrawlCodeError(codeUpper, code, rawErr, safeErr, retryAfterMs);
  if (byCode) return byCode;
  if (rawErr && isQuotaExhausted(new Error(rawErr))) return new HttpError(`HTTP 402: ${safeErr}`, 402);
  if (rawErr && isPlanLimit(new Error(rawErr))) return new PlanLimitError(new HttpError(`HTTP 403: ${safeErr}`, 403));
  if (ADAPTER_CONTRACT_CODES.has(codeUpper) || ADAPTER_CONTRACT_PATTERN.test(rawErr)) {
    return new ProviderRejectedError(`Firecrawl contract mismatch: ${safeErr}`, { status: status === 200 ? 400 : status, ...(code ? { code } : {}) });
  }
  if (status === 200) {
    return new HttpError(`HTTP 502: Firecrawl returned success=false${safeErr ? `: ${safeErr}` : ""}`, 502, undefined, { noKeyRetry: true });
  }
  return mapFirecrawlHttpError(status, headers, rawText, parsed, url);
}

function mapFirecrawlHttpError(
  status: number,
  headers: Headers,
  rawText: string,
  parsed: Record<string, unknown> | undefined,
  url = "",
): Error {
  const code = stringValue(parsed?.code)?.trim() ?? "";
  const codeUpper = code.toUpperCase();
  const rawErr = stringValue(parsed?.error) ?? stringValue(parsed?.message) ?? "";
  const safeErr = redact(rawErr || rawText).slice(0, 500);
  const detail = code && !safeErr.includes(code) ? `${code}: ${safeErr}` : safeErr;
  const retryAfterMs = parseRateLimitResetMs(headers) ?? parseResetsAtMs(parsed?.resetsAt);

  const byCode = mapFirecrawlCodeError(codeUpper, code, rawErr, safeErr, retryAfterMs);
  if (byCode) return byCode;

  if (status === 408) {
    return new HttpError(codeUpper === "CONCURRENCY_QUEUE_TIMEOUT" ? `HTTP 408 (CONCURRENCY_QUEUE_TIMEOUT): ${safeErr}` : `HTTP 408: ${detail}`, 408, retryAfterMs);
  }
  if (status === 413 && /\/scrape(?:[?#]|$)/i.test(url)) {
    return new TargetPageError(`Firecrawl target page exceeded size limit: ${detail}`);
  }
  if (status === 400 || status === 422) {
    if (status === 400) {
      const probe = new HttpError(`HTTP 400: ${detail}`, 400);
      if (isQuotaExhausted(probe)) return new HttpError(`HTTP 402: ${detail}`, 402);
      if (isPlanLimit(probe)) return new PlanLimitError(probe);
    }
    if (ADAPTER_CONTRACT_CODES.has(codeUpper) || ADAPTER_CONTRACT_PATTERN.test(rawErr || rawText)) {
      return new ProviderRejectedError(`Firecrawl rejected adapter field (HTTP ${status}): ${detail}`, {
        status,
        ...(code ? { code } : {}),
      });
    }
    return new InvalidRequestError(status === 422 ? `Firecrawl validation error: ${detail}` : `Firecrawl request rejected (HTTP 400): ${detail}`);
  }
  if (status === 410 || status === 413) {
    return new InvalidRequestError(`Firecrawl request rejected (HTTP ${status}): ${detail}`);
  }
  return new HttpError(`HTTP ${status}: ${detail}`, status, retryAfterMs);
}

function parseResetsAtMs(value: unknown): number | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const ts = Date.parse(value.trim());
  return Number.isFinite(ts) ? Math.max(0, ts - Date.now()) : undefined;
}

function buildScrapeOptions(args: Record<string, unknown>, allowSelectorWaitFor: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (args.formats !== undefined) {
    if (!Array.isArray(args.formats) || args.formats.length === 0) {
      throw new InvalidRequestError("Firecrawl formats must be a non-empty array");
    }
    const formats: unknown[] = [];
    for (const entry of args.formats) {
      if (typeof entry === "string") {
        const trimmed = entry.trim();
        if (!trimmed) continue;
        if (trimmed.toLowerCase() === "pii") throw new InvalidRequestError("Firecrawl v2 replaced the 'pii' format with top-level redactPII");
        formats.push(trimmed);
      } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const formatType = stringValue((entry as Record<string, unknown>).type)?.trim();
        if (!formatType) throw new InvalidRequestError("Firecrawl format objects require a non-empty type");
        if (formatType.toLowerCase() === "pii") throw new InvalidRequestError("Firecrawl v2 replaced the 'pii' format with top-level redactPII");
        formats.push(entry);
      } else {
        throw new InvalidRequestError("Firecrawl formats entries must be strings or format objects");
      }
    }
    if (!formats.length) throw new InvalidRequestError("Firecrawl formats must contain at least one format");
    out.formats = formats;
  }

  // Consistently enforce schema default `onlyMainContent: true` across scrape, batch_scrape, and crawl.
  out.onlyMainContent = typeof args.onlyMainContent === "boolean" ? args.onlyMainContent : true;

  for (const field of [
    "onlyCleanContent", "mobile", "dismissCookies", "dismissPopups",
    "checkPromptInjection", "lockdown", "blockAds", "removeBase64Images", "skipTlsVerification",
  ] as const) {
    if (typeof args[field] === "boolean") out[field] = args[field];
  }
  if (typeof args.redactPII === "boolean" || (args.redactPII && typeof args.redactPII === "object" && !Array.isArray(args.redactPII))) {
    out.redactPII = args.redactPII;
  }
  if (Array.isArray(args.parsers)) out.parsers = args.parsers;

  const maxAge = optionalIntArg(args, "maxAge", 0, Number.MAX_SAFE_INTEGER);
  if (maxAge !== undefined) out.maxAge = maxAge;
  const minAge = optionalIntArg(args, "minAge", 0, Number.MAX_SAFE_INTEGER);
  if (minAge !== undefined) out.minAge = minAge;
  const timeout = optionalIntArg(args, "timeout", 1_000, 300_000);
  if (timeout !== undefined) out.timeout = timeout;

  const timeoutBehavior = stringArg(args, "timeoutBehavior").trim();
  if (timeoutBehavior === "fail" || timeoutBehavior === "return-partial") out.timeoutBehavior = timeoutBehavior;

  if (typeof args.waitFor === "number" && Number.isFinite(args.waitFor)) {
    out.waitFor = Math.min(60_000, Math.max(0, Math.round(args.waitFor)));
  } else if (typeof args.waitFor === "string" && args.waitFor.trim()) {
    if (!allowSelectorWaitFor) {
      throw new InvalidRequestError("Firecrawl waitFor CSS selector strings are only supported on firecrawl_scrape");
    }
    out.waitFor = args.waitFor.trim();
  }

  const location = normalizeLocation(args.location);
  if (location) out.location = location;
  const proxy = stringArg(args, "proxy").trim();
  if (proxy === "basic" || proxy === "enhanced" || proxy === "auto") out.proxy = proxy;
  const includeTags = arrayArg(args, "includeTags");
  if (includeTags.length) out.includeTags = includeTags;
  const excludeTags = arrayArg(args, "excludeTags");
  if (excludeTags.length) out.excludeTags = excludeTags;
  if (typeof args.includeFrames === "boolean" || args.includeFrames === "auto") out.includeFrames = args.includeFrames;
  return out;
}

function normalizeLocation(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const country = stringValue(obj.country)?.trim().toUpperCase();
  if (country) out.country = country;
  const languages = Array.isArray(obj.languages) ? obj.languages.map(String).map((l) => l.trim()).filter(Boolean) : [];
  if (languages.length) out.languages = languages;
  return Object.keys(out).length ? out : undefined;
}

function normalizeSearchSources(value: unknown): Array<string | Record<string, unknown>> | undefined {
  if (!Array.isArray(value) || !value.length) return undefined;
  const out: Array<string | Record<string, unknown>> = [];
  for (const entry of value) {
    if (typeof entry === "string" && entry.trim()) out.push(entry.trim());
    else if (entry && typeof entry === "object" && !Array.isArray(entry) && stringValue((entry as Record<string, unknown>).type)?.trim()) {
      out.push(entry as Record<string, unknown>);
    }
  }
  return out.length ? out : undefined;
}

function formatFirecrawlScrapeResult(
  doc: Record<string, unknown>,
  fallbackUrl: string,
  requestedFormats?: readonly unknown[],
): Record<string, unknown> {
  const metadata = objectRecord(doc.metadata);
  const statusCode = numberValue(metadata.statusCode);
  const metaErr = stringValue(metadata.error)?.trim();
  if (statusCode !== undefined && Number.isInteger(statusCode) && statusCode >= 400) {
    throw new TargetPageError(`Firecrawl scrape target returned HTTP ${statusCode}${metaErr ? `: ${redact(metaErr).slice(0, 300)}` : ""}`, statusCode);
  }
  if (metaErr && metadata.partial !== true) {
    throw new TargetPageError(`Firecrawl scrape error: ${redact(metaErr).slice(0, 300)}`);
  }

  const title = stringValue(metadata.title);
  const pageUrl = stringValue(metadata.url) ?? stringValue(metadata.sourceURL) ?? fallbackUrl;
  const date = pickDate(metadata, undefined, { resolveRelative: true });
  const markdown = stringValue(doc.markdown)?.trim();
  const formattedLinks = formatLinkEntries(doc.linksWithText ?? doc.links, 100);
  const formattedImages = formatImageEntries(doc.imageDetails ?? doc.images, 50);

  const extraSections: string[] = [];
  if (stringValue(doc.summary)?.trim()) extraSections.push(`## Summary\n${stringValue(doc.summary)!.trim()}`);
  if (stringValue(doc.answer)?.trim()) extraSections.push(`## Answer\n${stringValue(doc.answer)!.trim()}`);
  const highlightsText = formatHighlightsBlock(doc.highlights);
  if (highlightsText) extraSections.push(`## Highlights\n${highlightsText}`);
  for (const [key, heading] of SCRAPE_JSON_SECTIONS) {
    if (doc[key] !== undefined && doc[key] !== null) {
      extraSections.push(`## ${heading}\n\`\`\`json\n${boundedJsonBlock(doc[key])}\n\`\`\``);
    }
  }
  for (const [key, heading] of [["emails", "Emails"], ["phoneNumbers", "Phone Numbers"]] as const) {
    if (Array.isArray(doc[key])) {
      const vals = (doc[key] as unknown[]).map(String).filter(Boolean);
      extraSections.push(`## ${heading}\n${vals.length ? vals.map((item) => `- ${item}`).join("\n") : "(none)"}`);
    }
  }
  if (Array.isArray(doc.network)) extraSections.push(`## Network\n${formatNetworkEntries(doc.network)}`);
  if (formattedImages.length) extraSections.push(`## Images\n${formattedImages.join("\n")}`);
  else if (Array.isArray(doc.images) || Array.isArray(doc.imageDetails)) extraSections.push("## Images\n(none)");
  for (const [key, heading] of [["screenshot", "Screenshot"], ["audio", "Audio"], ["video", "Video"]] as const) {
    if (doc[key] !== undefined && doc[key] !== null) {
      extraSections.push(`## ${heading}\n${typeof doc[key] === "string" ? doc[key] : boundedJsonBlock(doc[key], 4_000)}`);
    }
  }

  const wantsMarkdown = !requestedFormats?.length || requestedFormats.some((entry) =>
    entry === "markdown" || (typeof entry === "object" && entry !== null && (entry as { type?: unknown }).type === "markdown"));

  let body = "";
  let linksForHeader: string[] | undefined;
  if (markdown) {
    body = [markdown, ...extraSections].join("\n\n");
    if (formattedLinks.length) linksForHeader = formattedLinks;
  } else {
    const primaryFallback = stringValue(doc.html)?.trim() ?? stringValue(doc.rawHtml)?.trim() ?? "";
    const parts = [primaryFallback, ...extraSections].filter(Boolean);
    if (formattedLinks.length) parts.push(`## Links\n${formattedLinks.join("\n")}`);
    else if (Array.isArray(doc.links) || Array.isArray(doc.linksWithText)) parts.push("## Links\n(none)");
    const rawBase64 = stringValue(doc.rawBase64);
    if (!parts.length && rawBase64) parts.push(`Raw Base64 payload returned (${rawBase64.length} characters; see structured data).`);
    if (!parts.length && !wantsMarkdown && Object.keys(metadata).length > 0) {
      parts.push(`## Metadata\n\`\`\`json\n${boundedJsonBlock(metadata)}\n\`\`\``);
    }
    body = parts.join("\n\n");
  }
  if (!body.trim()) throw new TargetPageError("Firecrawl scrape returned no content for the page");

  const text = formatExtractedPage({
    ...(title ? { title } : {}),
    ...(pageUrl ? { url: pageUrl } : {}),
    ...(date ? { date } : {}),
    body,
    ...(linksForHeader?.length ? { links: linksForHeader } : {}),
  });

  const warnings = collectWarnings(doc.warning, doc.warnings);
  const structuredFields: Record<string, unknown> = {};
  for (const field of SCRAPE_STRUCTURED_FIELDS) {
    if (doc[field] !== undefined) structuredFields[field] = doc[field];
  }
  return {
    text,
    ...structuredFields,
    ...(Object.keys(metadata).length ? { metadata } : {}),
    ...(warnings.length ? { warning: warnings[0], warnings } : {}),
  };
}

function formatHighlightsBlock(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (!Array.isArray(value)) return "";
  return value
    .map((entry) => typeof entry === "string"
      ? entry.trim()
      : stringValue(objectRecord(entry).text)?.trim() ?? stringValue(objectRecord(entry).highlight)?.trim() ?? stringValue(objectRecord(entry).snippet)?.trim() ?? "")
    .filter(Boolean)
    .map((line) => `- ${line}`)
    .join("\n");
}

function formatLinkEntries(value: unknown, maxItems: number): string[] {
  if (!Array.isArray(value)) return [];
  const lines = value.slice(0, maxItems).map(formatExtractedLink).filter(Boolean);
  if (value.length > maxItems) lines.push(`- ... (${value.length - maxItems} more links)`);
  return lines;
}

function formatImageEntries(value: unknown, maxItems: number): string[] {
  if (!Array.isArray(value)) return [];
  const lines: string[] = [];
  for (const entry of value.slice(0, maxItems)) {
    if (typeof entry === "string" && entry.trim()) {
      lines.push(`- ${entry.trim()}`);
      continue;
    }
    const obj = objectRecord(entry);
    const href = stringValue(obj.url) ?? stringValue(obj.src);
    if (!href) continue;
    const alt = stringValue(obj.alt) ?? stringValue(obj.title);
    const width = numberValue(obj.width);
    const height = numberValue(obj.height);
    const dims = width !== undefined && height !== undefined ? ` (${width}x${height})` : "";
    lines.push(alt ? `- ${alt}${dims}: ${href}` : `- ${href}${dims}`);
  }
  if (value.length > maxItems) lines.push(`- ... (${value.length - maxItems} more images)`);
  return lines;
}

function formatNetworkEntries(entries: readonly unknown[]): string {
  if (!entries.length) return "(none)";
  const lines = entries.slice(0, 20).map((raw) => {
    const entry = objectRecord(raw);
    const url = stringValue(entry.url) ?? "(unknown URL)";
    const status = numberValue(entry.status);
    const contentType = stringValue(entry.contentType);
    const body = stringValue(entry.body);
    const header = `- ${status !== undefined ? `[${status}] ` : ""}${url}${contentType ? ` (${contentType})` : ""}`;
    if (!body) return header;
    const preview = stringValue(entry.encoding) === "base64"
      ? `[base64, ${body.length} chars]`
      : safeSlice(body.replace(/\s+/g, " ").trim(), 0, 400);
    return `${header}\n  ${preview}`;
  });
  if (entries.length > 20) lines.push(`- ... (${entries.length - 20} more network responses)`);
  return lines.join("\n");
}

function normalizeFirecrawlSearchRow(raw: unknown, maxChars: number): SearchItem {
  const row = objectRecord(raw);
  const metadata = objectRecord(row.metadata);
  const markdown = stringValue(row.markdown)?.trim();
  const base = normalizeItem(markdown ? { ...row, text: markdown } : row, { maxChars, resolveRelative: true });
  if (base.date) return base;
  const metaDate = pickDate(metadata, undefined, { resolveRelative: true });
  return metaDate ? { ...base, date: metaDate } : base;
}

function normalizeFirecrawlImage(raw: unknown): ImageSearchItem | undefined {
  const item = objectRecord(raw);
  const imageUrl = stringValue(item.imageUrl) ?? "";
  return normalizeImageItem({
    title: stringValue(item.title) ?? imageUrl,
    url: stringValue(item.url) ?? imageUrl,
    text: stringValue(item.title) ?? "",
    imageUrl,
    width: numberValue(item.imageWidth) ?? numberValue(item.width),
    height: numberValue(item.imageHeight) ?? numberValue(item.height),
    position: numberValue(item.position),
  });
}

function normalizeFirecrawlPaper(raw: unknown): SearchItem & { paperId?: string; primaryId?: string; authors?: string[] } {
  const row = objectRecord(raw);
  const url = synthesizePaperUrl(row);
  const title = stringValue(row.title) ?? stringValue(row.primaryId) ?? url;
  const abstract = stringValue(row.abstract)?.trim()
    ?? stringValue(row.text)?.trim()
    ?? stringValue(row.description)?.trim()
    ?? "";
  const date = pickDate(row, ["updateDate", "createdDate", "publishedDate", "date"], { resolveRelative: true });
  const paperId = stringValue(row.paperId);
  const primaryId = stringValue(row.primaryId);
  const authors = Array.isArray(row.authors) ? row.authors.map(String).map((n) => n.trim()).filter(Boolean) : [];
  const author = authors.length ? authors.join(", ") : stringValue(row.author)?.trim();
  const score = numberValue(row.score);
  return {
    title,
    url,
    text: safeSlice(abstract, 0, DEFAULT_ITEM_TEXT_CHARS),
    ...(date ? { date } : {}),
    ...(author ? { author } : {}),
    ...(score !== undefined ? { score } : {}),
    ...(paperId ? { paperId } : {}),
    ...(primaryId ? { primaryId } : {}),
    ...(authors.length ? { authors } : {}),
    ...(/\.pdf(?:[?#]|$)/i.test(url) ? { contentType: "pdf" } : {}),
  };
}

function synthesizePaperUrl(row: Record<string, unknown>): string {
  const direct = stringValue(row.url)?.trim();
  if (direct && /^https?:\/\//i.test(direct)) return direct;
  const fromPrimary = paperIdToUrl(stringValue(row.primaryId));
  if (fromPrimary) return fromPrimary;
  if (row.ids && typeof row.ids === "object") {
    if (Array.isArray(row.ids)) {
      for (const entry of row.ids) {
        const candidate = paperIdToUrl(stringValue(entry));
        if (candidate) return candidate;
      }
    } else {
      const ids = row.ids as Record<string, unknown>;
      const directIdUrl = stringValue(ids.url)?.trim();
      if (directIdUrl && /^https?:\/\//i.test(directIdUrl)) return directIdUrl;
      const arxiv = stringValue(ids.arxiv) ?? stringValue(ids.arXiv);
      if (arxiv) return `https://arxiv.org/abs/${arxiv.replace(/^arxiv:/i, "").trim()}`;
      const doi = stringValue(ids.doi) ?? stringValue(ids.DOI);
      if (doi) return `https://doi.org/${doi.replace(/^doi:/i, "").trim()}`;
      const pubmed = stringValue(ids.pubmed) ?? stringValue(ids.pmid) ?? stringValue(ids.PMID);
      if (pubmed) return `https://pubmed.ncbi.nlm.nih.gov/${pubmed.replace(/^(?:pubmed|pmid):/i, "").trim()}/`;
      const pmc = stringValue(ids.pmc) ?? stringValue(ids.pmcid) ?? stringValue(ids.PMCID);
      if (pmc) return `https://pmc.ncbi.nlm.nih.gov/articles/${pmc.replace(/^(?:pmc|pmcid):/i, "").trim()}/`;
    }
  }
  return paperIdToUrl(stringValue(row.paperId)) ?? "";
}

function paperIdToUrl(rawId: string | undefined): string | undefined {
  const id = rawId?.trim();
  if (!id) return undefined;
  if (/^https?:\/\//i.test(id)) return id;
  const arxivPrefix = id.match(/^arxiv:(.+)$/i);
  if (arxivPrefix?.[1]) return `https://arxiv.org/abs/${arxivPrefix[1].trim()}`;
  const doiPrefix = id.match(/^doi:(.+)$/i);
  if (doiPrefix?.[1]) return `https://doi.org/${doiPrefix[1].trim()}`;
  const pubmedPrefix = id.match(/^(?:pubmed|pmid):(\d+)$/i);
  if (pubmedPrefix?.[1]) return `https://pubmed.ncbi.nlm.nih.gov/${pubmedPrefix[1]}/`;
  const pmcPrefix = id.match(/^(?:pmc|pmcid):(PMC\d+|\d+)$/i);
  if (pmcPrefix?.[1]) {
    const token = /^PMC/i.test(pmcPrefix[1]) ? pmcPrefix[1].toUpperCase() : `PMC${pmcPrefix[1]}`;
    return `https://pmc.ncbi.nlm.nih.gov/articles/${token}/`;
  }
  const aclPrefix = id.match(/^acl:(.+)$/i);
  if (aclPrefix?.[1]) return `https://aclanthology.org/${aclPrefix[1].trim()}/`;
  if (/^\d{4}\.\d{4,5}(?:v\d+)?$/.test(id) || /^[a-z-]+(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?$/.test(id)) {
    return `https://arxiv.org/abs/${id}`;
  }
  if (/^10\.\d{4,9}\/\S+$/.test(id)) return `https://doi.org/${id}`;
  return undefined;
}

function normalizeGovRow(raw: unknown): SearchItem {
  const row = objectRecord(raw);
  const base = normalizeItem(row, { dateKeys: ["updatedAt", "date", "publishedDate"], resolveRelative: true });
  const metaParts = [
    stringValue(row.jurisdiction)?.trim(),
    stringValue(row.court)?.trim(),
    stringValue(row.courtType)?.trim(),
    stringValue(row.citedAs)?.trim(),
  ].filter(Boolean);
  if (!metaParts.length) return base;
  return { ...base, text: safeSlice([metaParts.join(" · "), base.text].filter(Boolean).join("\n"), 0, DEFAULT_ITEM_TEXT_CHARS) };
}

function formatAsyncJobStatus(
  label: string,
  id: string,
  statusData: Record<string, unknown>,
  errorReport: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const status = stringValue(statusData.status) ?? "unknown";
  const completed = numberValue(statusData.completed);
  const total = numberValue(statusData.total);
  const creditsUsed = numberValue(statusData.creditsUsed);
  const docs = Array.isArray(statusData.data) ? statusData.data.map(objectRecord) : [];
  const extraSections: string[] = [];

  if (docs.length) {
    const preview = docs.slice(0, 20).map((doc, index) => {
      const meta = objectRecord(doc.metadata);
      const title = stringValue(meta.title) ?? stringValue(meta.url) ?? stringValue(meta.sourceURL) ?? `Document ${index + 1}`;
      const docUrl = stringValue(meta.url) ?? stringValue(meta.sourceURL);
      const body = stringValue(doc.markdown)?.trim() ?? stringValue(doc.summary)?.trim() ?? "";
      const snippet = body ? safeSlice(body.replace(/\s+/g, " "), 0, 240) : "";
      return [
        `${index + 1}. ${title}`,
        ...(docUrl && docUrl !== title ? [`   ${docUrl}`] : []),
        ...(snippet ? [`   ${snippet}`] : []),
      ].join("\n");
    }).join("\n");
    const more = docs.length > 20 ? `\n... (${docs.length - 20} more documents in structured data)` : "";
    extraSections.push(`## Documents (${docs.length})\n${preview}${more}`);
  }
  if (stringValue(statusData.next)) extraSections.push("Next page URL available in structured data.");

  const errors = Array.isArray(errorReport?.errors) ? errorReport.errors : undefined;
  const robotsBlocked = Array.isArray(errorReport?.robotsBlocked) ? errorReport.robotsBlocked : undefined;
  if (errors?.length) {
    const lines = errors.slice(0, 20).map((entry) => {
      const err = objectRecord(entry);
      return `- ${stringValue(err.url) ?? "(unknown URL)"}: ${redact(stringValue(err.error) ?? "failed").slice(0, 200)}`;
    });
    extraSections.push(`## Errors (${errors.length})\n${lines.join("\n")}`);
  }
  if (robotsBlocked?.length) {
    extraSections.push(`## Robots Blocked (${robotsBlocked.length})\n${robotsBlocked.slice(0, 20).map((u) => `- ${String(u)}`).join("\n")}`);
  }

  return {
    ...statusData,
    ...(errors ? { errors } : {}),
    ...(robotsBlocked ? { robotsBlocked } : {}),
    text: formatJobStatus({
      label,
      id,
      status,
      progress: completed !== undefined && total !== undefined ? `${completed}/${total}` : undefined,
      creditsUsed,
      error: stringValue(statusData.error)?.trim(),
      extraSections,
      maxJsonChars: DEFAULT_MAX_JOB_JSON_CHARS,
    }),
  };
}

function collectBatchUrls(raw: unknown, toolName: string, maxUrls: number, ignoreInvalidURLs: boolean): string[] {
  if (!Array.isArray(raw) || !raw.length) throw new InvalidRequestError(`${toolName} requires a non-empty urls array`);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    const value = typeof entry === "string" ? entry.trim() : "";
    if (!value) {
      if (ignoreInvalidURLs) continue;
      throw new InvalidRequestError(`${toolName} urls entries must be non-empty http(s) URLs`);
    }
    if (!ignoreInvalidURLs) {
      validateFetchTargetUrl(value, toolName);
    } else {
      let parsed: URL | undefined;
      try {
        parsed = new URL(value);
      } catch {
        // Leave malformed string for Firecrawl's ignoreInvalidURLs reporting.
      }
      if (parsed && (parsed.username || parsed.password)) throw new InvalidRequestError(`${toolName} rejects URLs with embedded credentials`);
      if (parsed && parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new InvalidRequestError(`${toolName} requires http(s) URLs`);
    }
    if (!seen.has(value)) {
      seen.add(value);
      out.push(value);
      if (out.length >= maxUrls) break;
    }
  }
  if (!out.length) throw new InvalidRequestError(`${toolName} requires at least one URL`);
  return out;
}

function parseJsonObjectArg(value: unknown, toolName: string, field: string): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value.trim()) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      throw new InvalidRequestError(`${toolName} ${field} must be valid JSON`);
    }
  }
  throw new InvalidRequestError(`${toolName} ${field} must be a JSON object`);
}
