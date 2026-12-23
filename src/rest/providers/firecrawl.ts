import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { HttpError, InvalidRequestError, isPlanLimit, isQuotaExhausted, PlanLimitError, ProviderFaultError, TargetPageError } from "../../errors.js";
import { redact } from "../../provenance.js";
import { safeSlice } from "../../shape.js";
import type { ImageSearchItem, ProviderConfig, SearchItem } from "../../types.js";
import {
  cleanHosts, DEFAULT_MAX_JSON_BYTES, endpointOf, formatExtractedLink, formatExtractedPage, parseRateLimitResetMs,
  READ_ONLY_OPEN, readLimitedText, searchTool, timeoutOf, validateFetchTargetUrl,
  type RestAdapter, type RestAdapterContext,
} from "../base.js";
import {
  arrayArg, DEFAULT_ITEM_TEXT_CHARS, intArg, normalizeItem, numberValue, objectRecord, optionalIntArg, pickDate,
  stringArg, stringValue,
} from "../normalize.js";

const FIRECRAWL_ROOT = "https://api.firecrawl.dev";
const FULL_SCRAPE_MAX_CHARS = 32_000;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_JOB_ID_RE = /^[A-Za-z0-9._:-]{1,200}$/;

const ACTION_OPEN = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const;

const FIRECRAWL_500_TARGET_CODES = new Set([
  "SCRAPE_ALL_ENGINES_FAILED",
  "SCRAPE_SITE_ERROR",
  "SCRAPE_SSL_ERROR",
  "SCRAPE_DNS_RESOLUTION_ERROR",
  "SCRAPE_UNSUPPORTED_FILE_ERROR",
  "SCRAPE_PDF_ANTIBOT_ERROR",
  "SCRAPE_DOCUMENT_ANTIBOT_ERROR",
  "SCRAPE_PDF_INSUFFICIENT_TIME_ERROR",
  "SCRAPE_ACTION_ERROR",
  "SCRAPE_REDACT_PII_FAILED",
]);

const FIRECRAWL_404_TARGET_CODES = new Set([
  "SCRAPE_NO_CACHED_DATA",
  "SCRAPE_LOCKDOWN_CACHE_MISS",
  "THIRD_PARTY_DATA_NOT_FOUND",
]);

const SCRAPE_FORMAT_STRINGS = [
  "markdown", "html", "rawHtml", "rawBase64", "links", "images", "emails", "phoneNumbers",
  "summary", "branding", "product", "menu", "screenshot", "changeTracking", "audio", "video",
] as const;

const SCRAPE_FORMAT_OBJECT_TYPES = [
  ...SCRAPE_FORMAT_STRINGS,
  "parse", "attributes", "network", "json", "question", "highlights",
] as const;

const FORMAT_ITEM_SCHEMA = {
  oneOf: [
    { type: "string", enum: [...SCRAPE_FORMAT_STRINGS] },
    {
      type: "object",
      properties: {
        type: { type: "string", enum: [...SCRAPE_FORMAT_OBJECT_TYPES] },
      },
      required: ["type"],
      additionalProperties: true,
    },
  ],
};

const LOCATION_SCHEMA = {
  type: "object",
  properties: {
    country: { type: "string", minLength: 2, maxLength: 2, description: "ISO 3166-1 alpha-2 country code (e.g. US)" },
    languages: { type: "array", items: { type: "string" }, description: "Preferred Accept-Language tags" },
  },
  additionalProperties: false,
};

const REDACT_PII_SCHEMA = {
  oneOf: [
    { type: "boolean" },
    {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["accurate", "aggressive", "fast"] },
        entities: {
          type: "array",
          items: { type: "string", enum: ["PERSON", "EMAIL", "PHONE", "LOCATION", "FINANCIAL", "SECRET"] },
        },
        replaceStyle: { type: "string", enum: ["tag", "mask", "remove"] },
      },
      additionalProperties: false,
    },
  ],
  description: "Redact PII from scraped output (+4 credits/page; replaces legacy 'pii' format)",
};

const PARSERS_SCHEMA = {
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
};

const CORE_SCRAPE_PROPERTIES: Record<string, unknown> = {
  formats: {
    type: "array",
    minItems: 1,
    items: FORMAT_ITEM_SCHEMA,
    default: ["markdown"],
    description: "Output formats (strings or { type, ... } objects including parse, attributes, network, json, question, highlights, screenshot, changeTracking)",
  },
  onlyMainContent: { type: "boolean", default: true, description: "Exclude headers, navs, and footers" },
  onlyCleanContent: { type: "boolean", description: "Beta LLM boilerplate cleanup over markdown" },
  redactPII: REDACT_PII_SCHEMA,
  parsers: PARSERS_SCHEMA,
  maxAge: { type: "integer", minimum: 0, description: "Max cached page age in milliseconds (0 forces live scrape)" },
  timeout: { type: "integer", minimum: 1_000, maximum: 300_000, default: 60_000, description: "Timeout in milliseconds (1000-300000)" },
  waitFor: {
    type: "integer",
    minimum: 0,
    maximum: 60_000,
    description: "Milliseconds to wait before scraping (0-60000)",
  },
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

const SCRAPE_OPTIONS_SCHEMA = {
  type: "object",
  properties: FULL_SCRAPE_PROPERTIES,
  additionalProperties: false,
  description: "Optional per-page scrape options (incurs per-page scrape credits)",
};

const CRAWL_SCRAPE_OPTIONS_SCHEMA = {
  type: "object",
  properties: {
    ...FULL_SCRAPE_PROPERTIES,
    waitFor: CORE_SCRAPE_PROPERTIES.waitFor,
  },
  additionalProperties: false,
  description: "Optional per-page scrape options (incurs per-page scrape credits)",
};

const GOV_COURT_TYPES = [
  "federal-supreme", "federal-appellate", "federal-district", "federal-bankruptcy", "federal-special",
  "military", "state-supreme", "state-appellate", "state-trial", "state-special", "state-attorney-general",
] as const;

interface FirecrawlRequestOptions {
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  allowSuccessFalse?: boolean;
}

export class FirecrawlAdapter implements RestAdapter {
  tools(): Tool[] {
    const scrape: Tool = {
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
    };

    const batchScrape: Tool = {
      name: "firecrawl_batch_scrape",
      title: "Firecrawl Batch Scrape",
      description: "Start an asynchronous Firecrawl v2 batch scrape job for 1-100 URLs. Poll progress with firecrawl_batch_scrape_status.",
      inputSchema: {
        type: "object",
        properties: {
          urls: {
            type: "array",
            minItems: 1,
            maxItems: 100,
            items: { type: "string", minLength: 1 },
            description: "1 to 100 public http(s) URLs to scrape",
          },
          ignoreInvalidURLs: { type: "boolean", default: false },
          maxConcurrency: { type: "integer", minimum: 1 },
          ...CORE_SCRAPE_PROPERTIES,
        },
        required: ["urls"],
        additionalProperties: false,
      },
      annotations: ACTION_OPEN,
    };

    const batchScrapeStatus: Tool = {
      name: "firecrawl_batch_scrape_status",
      title: "Firecrawl Batch Scrape Status",
      description: "Poll a Firecrawl v2 batch scrape job (0 credits). Optionally fetch per-URL errors.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", minLength: 1, description: "Batch scrape job ID" },
          includeErrors: { type: "boolean", default: false, description: "Also fetch GET /v2/batch/scrape/{id}/errors" },
        },
        required: ["id"],
        additionalProperties: false,
      },
      annotations: READ_ONLY_OPEN,
    };

    const search = searchTool(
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
              {
                type: "object",
                properties: { type: { type: "string", enum: ["web", "news", "images", "papers"] } },
                required: ["type"],
                additionalProperties: true,
              },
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
            {
              type: "object",
              properties: { maxCharacters: { type: "integer", minimum: 100, maximum: 20_000 } },
              required: ["maxCharacters"],
              additionalProperties: false,
            },
          ],
          description: "Include query-aware highlights (default true)",
        },
        lane: {
          type: "string",
          enum: ["instant", "ultra"],
          default: "instant",
          description: "instant (default) or ultra (calls paid data sources up to 20 credits)",
        },
        scrapeOptions: SCRAPE_OPTIONS_SCHEMA,
        timeout: { type: "integer", minimum: 1_000, maximum: 300_000, default: 60_000 },
      },
    );

    const developerSearch = searchTool(
      "firecrawl_developer_search",
      "Firecrawl Developer Search",
      "Search Firecrawl's Developer Index across documentation, GitHub issues, pull requests, and READMEs (2 credits per 10 results).",
      {
        limit: { type: "integer", minimum: 1, maximum: 100, default: 10 },
        types: {
          type: "array",
          minItems: 1,
          items: { type: "string", enum: ["doc", "issue", "pull_request", "readme"] },
        },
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
    );

    const researchPapers = searchTool(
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
    );

    const govSearch = searchTool(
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
        sources: {
          type: "array",
          minItems: 1,
          items: { type: "string", enum: ["web", "gov"] },
          description: "Sources to query: web (default), gov (rich legal metadata), or both",
        },
      },
    );

    const mapTool: Tool = {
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
    };

    const crawl: Tool = {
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
          scrapeOptions: CRAWL_SCRAPE_OPTIONS_SCHEMA,
        },
        required: ["url"],
        additionalProperties: false,
      },
      annotations: ACTION_OPEN,
    };

    const crawlStatus: Tool = {
      name: "firecrawl_crawl_status",
      title: "Firecrawl Crawl Status",
      description: "Poll a Firecrawl v2 crawl job (0 credits). Optionally fetch per-URL errors.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", minLength: 1, description: "Crawl job ID" },
          includeErrors: { type: "boolean", default: false, description: "Also fetch GET /v2/crawl/{id}/errors" },
        },
        required: ["id"],
        additionalProperties: false,
      },
      annotations: READ_ONLY_OPEN,
    };

    const agent: Tool = {
      name: "firecrawl_agent",
      title: "Firecrawl Agent",
      description: "Start an asynchronous Firecrawl v2 autonomous extraction/research agent job. Poll with firecrawl_agent_status.",
      inputSchema: {
        type: "object",
        properties: {
          prompt: { type: "string", minLength: 1, maxLength: 10_000, description: "Natural-language goal or extraction task" },
          urls: { type: "array", minItems: 1, items: { type: "string", minLength: 1 }, description: "Optional seed or constrained http(s) URLs" },
          schema: {
            oneOf: [{ type: "object" }, { type: "string", minLength: 1 }],
            description: "Optional JSON Schema for structured extraction",
          },
          maxCredits: { type: "number", minimum: 1, default: 2_500, description: "Maximum credits the agent may spend (default 2500)" },
          strictConstrainToURLs: { type: "boolean", description: "Restrict agent navigation strictly to provided urls" },
          model: { type: "string", enum: ["spark-2", "spark-1-mini", "spark-1-pro"], description: "Agent model (default spark-2)" },
          effort: { type: "string", enum: ["low", "medium", "high"] },
          mode: { type: "string", enum: ["extract", "chat"], default: "extract" },
          threadId: { type: "string", minLength: 1, description: "Existing agent thread UUID for follow-up turns" },
          location: {
            type: "object",
            properties: {
              country: { type: "string", minLength: 2, maxLength: 2, description: "ISO 3166-1 alpha-2 country code" },
            },
            additionalProperties: false,
          },
          safe: { type: "boolean" },
        },
        required: ["prompt"],
        additionalProperties: false,
      },
      annotations: ACTION_OPEN,
    };

    const agentStatus: Tool = {
      name: "firecrawl_agent_status",
      title: "Firecrawl Agent Status",
      description: "Poll a Firecrawl v2 agent job by jobId (0 credits).",
      inputSchema: {
        type: "object",
        properties: {
          jobId: { type: "string", minLength: 1, description: "Agent job ID" },
        },
        required: ["jobId"],
        additionalProperties: false,
      },
      annotations: READ_ONLY_OPEN,
    };

    return [
      scrape,
      batchScrape,
      batchScrapeStatus,
      search,
      developerSearch,
      researchPapers,
      govSearch,
      mapTool,
      crawl,
      crawlStatus,
      agent,
      agentStatus,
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
      case "firecrawl_batch_scrape_status": return this.callBatchScrapeStatus(args, key, config, context);
      case "firecrawl_search": return this.callSearch(args, key, config, context);
      case "firecrawl_developer_search": return this.callDeveloperSearch(args, key, config, context);
      case "firecrawl_research_search_papers": return this.callResearchPapers(args, key, config, context);
      case "firecrawl_gov_search": return this.callGovSearch(args, key, config, context);
      case "firecrawl_map": return this.callMap(args, key, config, context);
      case "firecrawl_crawl": return this.callCrawl(args, key, config, context);
      case "firecrawl_crawl_status": return this.callCrawlStatus(args, key, config, context);
      case "firecrawl_agent": return this.callAgent(args, key, config, context);
      case "firecrawl_agent_status": return this.callAgentStatus(args, key, config, context);
      default:
        throw new InvalidRequestError(`Unknown Firecrawl tool: ${tool}`);
    }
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
    const body: Record<string, unknown> = { url, ...scrapeBody };
    const upstreamTimeout = numberValue(scrapeBody.timeout) ?? 60_000;
    const data = await firecrawlPost(
      endpointOf(config, FIRECRAWL_ROOT, "/v2/scrape"),
      key,
      body,
      {
        timeoutMs: timeoutOf(config, Math.max(75_000, upstreamTimeout + 15_000), { maxMs: 330_000 }),
        signal: context?.signal,
      },
    );
    const doc = objectRecord(data.data);
    return formatFirecrawlScrapeResult(doc, url, Array.isArray(scrapeBody.formats) ? scrapeBody.formats : undefined);
  }

  private async callBatchScrape(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const ignoreInvalidURLs = args.ignoreInvalidURLs === true;
    const urls = collectBatchUrls(args.urls, "firecrawl_batch_scrape", 100, ignoreInvalidURLs);
    const scrapeBody = buildScrapeOptions(args, false);
    const body: Record<string, unknown> = { urls, ...scrapeBody };
    if (typeof args.ignoreInvalidURLs === "boolean") body.ignoreInvalidURLs = args.ignoreInvalidURLs;
    const maxConcurrency = optionalIntArg(args, "maxConcurrency", 1, 10_000);
    if (maxConcurrency !== undefined) body.maxConcurrency = maxConcurrency;
    const res = await firecrawlPost(
      endpointOf(config, FIRECRAWL_ROOT, "/v2/batch/scrape"),
      key,
      body,
      { timeoutMs: timeoutOf(config, 30_000), signal: context?.signal },
    );
    const id = stringValue(res.id) ?? "";
    const statusUrl = stringValue(res.url);
    const invalidURLs = Array.isArray(res.invalidURLs) ? res.invalidURLs.map(String).filter(Boolean) : undefined;
    const lines = [
      `Batch scrape job started${id ? ` (id: ${id})` : ""} for ${urls.length} URL${urls.length === 1 ? "" : "s"}.`,
      ...(invalidURLs?.length ? [`Invalid URLs skipped: ${invalidURLs.join(", ")}`] : []),
      ...(id ? [`Poll status with firecrawl_batch_scrape_status using id="${id}".`] : []),
    ];
    return {
      text: lines.join("\n"),
      ...(id ? { id } : {}),
      ...(statusUrl ? { url: statusUrl } : {}),
      ...(invalidURLs?.length ? { invalidURLs } : {}),
    };
  }

  private async callBatchScrapeStatus(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const id = validateJobId(stringArg(args, "id"), "firecrawl_batch_scrape_status", "id");
    const encoded = encodeURIComponent(id);
    const timeoutMs = timeoutOf(config, 30_000);
    const statusData = await firecrawlGet(
      endpointOf(config, FIRECRAWL_ROOT, `/v2/batch/scrape/${encoded}`),
      key,
      { timeoutMs, signal: context?.signal, allowSuccessFalse: true },
    );
    let errorReport: Record<string, unknown> | undefined;
    if (args.includeErrors === true) {
      errorReport = await firecrawlGet(
        endpointOf(config, FIRECRAWL_ROOT, `/v2/batch/scrape/${encoded}/errors`),
        key,
        { timeoutMs, signal: context?.signal, allowSuccessFalse: true },
      );
    }
    return formatAsyncJobStatus("Batch scrape", id, statusData, errorReport);
  }

  private async callSearch(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const query = stringArg(args, "query").trim();
    if (!query) throw new InvalidRequestError("firecrawl_search requires a non-empty query");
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

    const fromDate = stringArg(args, "fromDate").trim();
    const toDate = stringArg(args, "toDate").trim();
    const tbs = stringArg(args, "tbs").trim();
    if ((fromDate || toDate) && tbs) {
      throw new InvalidRequestError("firecrawl_search cannot combine fromDate/toDate with tbs");
    }
    if (fromDate) validateIsoDate(fromDate, "firecrawl_search", "fromDate");
    if (toDate) validateIsoDate(toDate, "firecrawl_search", "toDate");
    if (fromDate && toDate && fromDate > toDate) {
      throw new InvalidRequestError("firecrawl_search fromDate must be <= toDate");
    }
    if (fromDate || toDate) {
      body.date = {
        ...(fromDate ? { from: fromDate } : {}),
        ...(toDate ? { to: toDate } : {}),
      };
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
    const effectiveUpstreamTimeout = Math.max(upstreamTimeout ?? 0, scrapeTimeout ?? 0);

    const res = await firecrawlPost(
      endpointOf(config, FIRECRAWL_ROOT, "/v2/search"),
      key,
      body,
      {
        timeoutMs: timeoutOf(
          config,
          Math.max(hasScrapeOptions ? 75_000 : 30_000, (effectiveUpstreamTimeout || 30_000) + 15_000),
          { maxMs: 330_000 },
        ),
        signal: context?.signal,
      },
    );

    const maxChars = hasScrapeOptions ? FULL_SCRAPE_MAX_CHARS : DEFAULT_ITEM_TEXT_CHARS;
    const dataObj = res.data && typeof res.data === "object" && !Array.isArray(res.data)
      ? res.data as Record<string, unknown>
      : undefined;

    const items: SearchItem[] = [];
    let images: ImageSearchItem[] | undefined;

    if (dataObj) {
      if (Array.isArray(dataObj.web)) {
        for (const row of dataObj.web) items.push(normalizeFirecrawlSearchRow(row, maxChars));
      }
      if (Array.isArray(dataObj.news)) {
        for (const row of dataObj.news) items.push(normalizeFirecrawlSearchRow(row, maxChars));
      }
      if (Array.isArray(dataObj.papers)) {
        for (const row of dataObj.papers) items.push(normalizeFirecrawlPaper(row));
      }
      if (Array.isArray(dataObj.images)) {
        images = dataObj.images.slice(0, limit).map(normalizeFirecrawlImage).filter((item) => Boolean(item.imageUrl));
      }
    } else if (Array.isArray(res.data)) {
      for (const row of res.data) items.push(normalizeFirecrawlSearchRow(row, maxChars));
    } else if (Array.isArray(res.results)) {
      for (const row of res.results) items.push(normalizeFirecrawlSearchRow(row, maxChars));
    }

    const wantsImagesOnly = Boolean(
      sources?.length
      && sources.every((entry) => (typeof entry === "string" ? entry : entry.type) === "images"),
    );
    const finalItems: SearchItem[] = items.length === 0 && images?.length && wantsImagesOnly
      ? images.slice(0, limit)
      : items.slice(0, limit);

    const creditsUsed = numberValue(res.creditsUsed);
    const warning = stringValue(res.warning)?.trim();
    const id = stringValue(res.id);
    const responseLane = stringValue(res.lane);
    return {
      items: finalItems,
      ...(creditsUsed !== undefined ? { creditsUsed } : {}),
      ...(warning ? { warning, warnings: [warning] } : {}),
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
    const query = stringArg(args, "query").trim();
    if (!query) throw new InvalidRequestError("firecrawl_developer_search requires a non-empty query");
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
    const skills = stringArg(args, "skills").trim();
    if (skills === "only") body.skills = skills;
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

    const res = await firecrawlPost(
      endpointOf(config, FIRECRAWL_ROOT, "/v2/search/developer"),
      key,
      body,
      { timeoutMs: timeoutOf(config, 30_000), signal: context?.signal },
    );
    const rows = Array.isArray(res.results) ? res.results : [];
    const items: SearchItem[] = rows.slice(0, limit).map((raw) => {
      const row = objectRecord(raw);
      const url = stringValue(row.url) ?? "";
      const title = stringValue(row.title) ?? url;
      const passageTexts = Array.isArray(row.passages)
        ? row.passages
            .map((entry) => (typeof entry === "string" ? entry.trim() : stringValue(objectRecord(entry).text)?.trim() ?? ""))
            .filter(Boolean)
        : [];
      const fallbackText = stringValue(row.text) ?? stringValue(row.snippet) ?? stringValue(row.description) ?? "";
      const text = safeSlice(passageTexts.length ? passageTexts.join("\n") : fallbackText, 0, DEFAULT_ITEM_TEXT_CHARS);
      const date = pickDate(row);
      return {
        title,
        url,
        text,
        ...(date ? { date } : {}),
      };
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
    const query = stringArg(args, "query").trim();
    if (!query) throw new InvalidRequestError("firecrawl_research_search_papers requires a non-empty query");
    const limit = intArg(args, "limit", 10, 1, 500);
    const from = stringArg(args, "from").trim();
    const to = stringArg(args, "to").trim();
    if (from) validateIsoDate(from, "firecrawl_research_search_papers", "from");
    if (to) validateIsoDate(to, "firecrawl_research_search_papers", "to");
    if (from && to && from > to) {
      throw new InvalidRequestError("firecrawl_research_search_papers from must be <= to");
    }

    const url = new URL(endpointOf(config, FIRECRAWL_ROOT, "/v2/search/research/papers"));
    url.searchParams.set("query", query);
    url.searchParams.set("k", String(limit));
    for (const author of arrayArg(args, "authors")) url.searchParams.append("authors", author);
    for (const category of arrayArg(args, "categories")) url.searchParams.append("categories", category);
    if (from) url.searchParams.set("from", from);
    if (to) url.searchParams.set("to", to);

    const res = await firecrawlGet(url.toString(), key, {
      timeoutMs: timeoutOf(config, 30_000),
      signal: context?.signal,
    });
    const rows = Array.isArray(res.results) ? res.results : [];
    return {
      items: rows.slice(0, limit).map(normalizeFirecrawlPaper),
    };
  }

  private async callGovSearch(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const query = stringArg(args, "query").trim();
    if (!query) throw new InvalidRequestError("firecrawl_gov_search requires a non-empty query");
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

    const res = await firecrawlPost(
      endpointOf(config, FIRECRAWL_ROOT, "/v2/search/gov"),
      key,
      body,
      { timeoutMs: timeoutOf(config, 30_000), signal: context?.signal },
    );

    const dataObj = res.data && typeof res.data === "object" && !Array.isArray(res.data)
      ? res.data as Record<string, unknown>
      : undefined;
    const items: SearchItem[] = [];
    if (dataObj) {
      if (Array.isArray(dataObj.gov)) {
        for (const row of dataObj.gov) items.push(normalizeGovRow(row));
      }
      if (Array.isArray(dataObj.web)) {
        for (const row of dataObj.web) items.push(normalizeGovRow(row));
      }
    } else if (Array.isArray(res.results)) {
      for (const row of res.results) items.push(normalizeGovRow(row));
    }

    const warning = stringValue(res.warning)?.trim();
    return {
      items: items.slice(0, limit),
      ...(warning ? { warning, warnings: [warning] } : {}),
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

    const res = await firecrawlPost(
      endpointOf(config, FIRECRAWL_ROOT, "/v2/map"),
      key,
      body,
      {
        timeoutMs: timeoutOf(config, Math.max(45_000, (upstreamTimeout ?? 30_000) + 15_000), { maxMs: 330_000 }),
        signal: context?.signal,
      },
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
    const warning = stringValue(res.warning)?.trim();
    return {
      items,
      links: rawLinks,
      ...(warning ? { warning, warnings: [warning] } : {}),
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
    if (args.scrapeOptions && typeof args.scrapeOptions === "object" && !Array.isArray(args.scrapeOptions)) {
      body.scrapeOptions = buildScrapeOptions(args.scrapeOptions as Record<string, unknown>, false);
    }

    const res = await firecrawlPost(
      endpointOf(config, FIRECRAWL_ROOT, "/v2/crawl"),
      key,
      body,
      { timeoutMs: timeoutOf(config, 30_000), signal: context?.signal },
    );
    const id = stringValue(res.id) ?? "";
    const statusUrl = stringValue(res.url);
    const lines = [
      `Crawl job started${id ? ` (id: ${id})` : ""} for ${url} (limit: ${limit}).`,
      ...(id ? [`Poll status with firecrawl_crawl_status using id="${id}".`] : []),
    ];
    return {
      text: lines.join("\n"),
      ...(id ? { id } : {}),
      ...(statusUrl ? { url: statusUrl } : {}),
      ...(res.promptGeneratedOptions !== undefined ? { promptGeneratedOptions: res.promptGeneratedOptions } : {}),
      ...(res.finalCrawlerOptions !== undefined ? { finalCrawlerOptions: res.finalCrawlerOptions } : {}),
    };
  }

  private async callCrawlStatus(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const id = validateJobId(stringArg(args, "id"), "firecrawl_crawl_status", "id");
    const encoded = encodeURIComponent(id);
    const timeoutMs = timeoutOf(config, 30_000);
    const statusData = await firecrawlGet(
      endpointOf(config, FIRECRAWL_ROOT, `/v2/crawl/${encoded}`),
      key,
      { timeoutMs, signal: context?.signal, allowSuccessFalse: true },
    );
    let errorReport: Record<string, unknown> | undefined;
    if (args.includeErrors === true) {
      errorReport = await firecrawlGet(
        endpointOf(config, FIRECRAWL_ROOT, `/v2/crawl/${encoded}/errors`),
        key,
        { timeoutMs, signal: context?.signal, allowSuccessFalse: true },
      );
    }
    return formatAsyncJobStatus("Crawl", id, statusData, errorReport);
  }

  private async callAgent(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const prompt = stringArg(args, "prompt").trim();
    if (!prompt) throw new InvalidRequestError("firecrawl_agent requires a non-empty prompt");
    const body: Record<string, unknown> = { prompt };

    if (Array.isArray(args.urls)) {
      const urls = collectBatchUrls(args.urls, "firecrawl_agent", 100, false);
      body.urls = urls;
    }
    if (args.schema !== undefined) {
      body.schema = parseJsonObjectArg(args.schema, "firecrawl_agent", "schema");
    }
    const maxCredits = numberValue(args.maxCredits);
    body.maxCredits = maxCredits !== undefined ? Math.max(1, maxCredits) : 2_500;
    if (typeof args.strictConstrainToURLs === "boolean") body.strictConstrainToURLs = args.strictConstrainToURLs;
    const model = stringArg(args, "model").trim();
    if (model) body.model = model;
    const effort = stringArg(args, "effort").trim();
    if (effort) body.effort = effort;
    const mode = stringArg(args, "mode").trim();
    if (mode) body.mode = mode;
    const threadId = stringArg(args, "threadId").trim();
    if (threadId) body.threadId = threadId;
    const location = normalizeLocation(args.location);
    if (location) body.location = location;
    if (typeof args.safe === "boolean") body.safe = args.safe;

    const res = await firecrawlPost(
      endpointOf(config, FIRECRAWL_ROOT, "/v2/agent"),
      key,
      body,
      { timeoutMs: timeoutOf(config, 30_000), signal: context?.signal },
    );
    const id = stringValue(res.id) ?? "";
    const resThreadId = stringValue(res.threadId);
    const threadTurn = numberValue(res.threadTurn);
    const lines = [
      `Firecrawl agent job started${id ? ` (jobId: ${id})` : ""} (maxCredits: ${body.maxCredits}).`,
      ...(resThreadId ? [`Thread: ${resThreadId}${threadTurn !== undefined ? ` (turn ${threadTurn})` : ""}`] : []),
      ...(id ? [`Poll status with firecrawl_agent_status using jobId="${id}".`] : []),
    ];
    return {
      text: lines.join("\n"),
      ...(id ? { id } : {}),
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
    const jobId = validateJobId(stringArg(args, "jobId"), "firecrawl_agent_status", "jobId");
    const res = await firecrawlGet(
      endpointOf(config, FIRECRAWL_ROOT, `/v2/agent/${encodeURIComponent(jobId)}`),
      key,
      { timeoutMs: timeoutOf(config, 30_000), signal: context?.signal, allowSuccessFalse: true },
    );
    const status = stringValue(res.status) ?? "unknown";
    const creditsUsed = numberValue(res.creditsUsed);
    const stopReason = stringValue(res.stopReason);
    const message = stringValue(res.message)?.trim();
    const errorText = stringValue(res.error)?.trim();
    const sections = [
      `Firecrawl agent ${jobId}: ${status}${creditsUsed !== undefined ? ` (creditsUsed: ${creditsUsed})` : ""}${stopReason ? ` [stopReason: ${stopReason}]` : ""}`,
    ];
    if (errorText) sections.push(`Error: ${redact(errorText)}`);
    if (message) sections.push(message);
    if (res.data !== undefined && res.data !== null) {
      sections.push(`## Result\n\`\`\`json\n${JSON.stringify(res.data, null, 2)}\n\`\`\``);
    } else if (res.partial !== undefined && res.partial !== null) {
      sections.push(`## Partial Result\n\`\`\`json\n${JSON.stringify(res.partial, null, 2)}\n\`\`\``);
    }
    return {
      ...res,
      text: sections.join("\n\n"),
    };
  }
}

async function firecrawlPost(
  url: string,
  key: string,
  body: unknown,
  options: FirecrawlRequestOptions,
): Promise<Record<string, unknown>> {
  return firecrawlRequest(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  }, options);
}

async function firecrawlGet(
  url: string,
  key: string,
  options: FirecrawlRequestOptions,
): Promise<Record<string, unknown>> {
  return firecrawlRequest(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${key}`,
    },
  }, options);
}

async function firecrawlRequest(
  url: string,
  init: RequestInit,
  options: FirecrawlRequestOptions,
): Promise<Record<string, unknown>> {
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  const response = await fetch(url, { ...init, redirect: "error", signal });
  const text = await readLimitedText(response, DEFAULT_MAX_JSON_BYTES, { throwOnLimit: response.ok });

  let parsed: Record<string, unknown> | undefined;
  try {
    const raw = JSON.parse(text) as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      parsed = raw as Record<string, unknown>;
    }
  } catch {
    // Handled below based on response.ok.
  }

  if (!response.ok) {
    throw mapFirecrawlHttpError(response.status, response.headers, text, parsed, url);
  }
  if (!parsed) {
    throw new HttpError(
      `HTTP 502: non-JSON response (${redact(text).replace(/\s+/g, " ").slice(0, 120)})`,
      502,
      undefined,
      { noKeyRetry: true },
    );
  }

  if (parsed.success === false && !options.allowSuccessFalse) {
    throw mapFirecrawlBusinessError(200, response.headers, text, parsed, url);
  }

  return parsed;
}

function mapFirecrawlCodeError(
  codeUpper: string,
  code: string,
  rawErr: string,
  safeErr: string,
  retryAfterMs: number | undefined,
): Error | undefined {
  if (codeUpper === "UNSUPPORTED_SITE" || /do not support this site/i.test(rawErr)) {
    // Omit pageStatus (403) so fetch_auto can fail over to another reader instead of treating it as terminal.
    return new TargetPageError(safeErr || "Firecrawl does not support this site");
  }
  if (codeUpper === "SCRAPE_PROMPT_INJECTION_DETECTED") {
    return new TargetPageError(safeErr || "SCRAPE_PROMPT_INJECTION_DETECTED", 403);
  }
  if (codeUpper === "PAID_PLAN_REQUIRED") {
    return new PlanLimitError(new HttpError(`HTTP 403 (${code}): ${safeErr}`, 403));
  }
  if (codeUpper === "INDEX_DAILY_LIMIT") {
    // Workspace/daily vertical search limit: do NOT bench scrape/web API key, and allow search_auto failover.
    return new ProviderFaultError(
      `HTTP 429 (INDEX_DAILY_LIMIT): ${safeErr}`,
      {
        scope: "workspace",
        acceptance: "not_accepted",
        status: 429,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        stopProviderFailover: false,
      },
    );
  }
  if (
    codeUpper === "SCRAPE_TIMEOUT"
    || codeUpper === "SCRAPE_MARKDOWN_NOT_AVAILABLE"
    || FIRECRAWL_500_TARGET_CODES.has(codeUpper)
    || FIRECRAWL_404_TARGET_CODES.has(codeUpper)
  ) {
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
  const probeQuota = new HttpError(`HTTP 402: ${safeErr}`, 402);
  if (rawErr && isQuotaExhausted(new Error(rawErr))) return probeQuota;
  if (rawErr && isPlanLimit(new Error(rawErr))) return new PlanLimitError(new HttpError(`HTTP 403: ${safeErr}`, 403));
  if (status === 200) {
    return new HttpError(
      `HTTP 502: Firecrawl returned success=false${safeErr ? `: ${safeErr}` : ""}`,
      502,
      undefined,
      { noKeyRetry: true },
    );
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
    if (codeUpper === "CONCURRENCY_QUEUE_TIMEOUT") {
      return new HttpError(`HTTP 408 (CONCURRENCY_QUEUE_TIMEOUT): ${safeErr}`, 408, retryAfterMs);
    }
    return new HttpError(`HTTP 408: ${detail}`, 408, retryAfterMs);
  }

  if (status === 422) {
    return new InvalidRequestError(`Firecrawl validation error: ${detail}`);
  }

  if (status === 413 && /\/scrape(?:[?#]|$)/i.test(url)) {
    return new TargetPageError(`Firecrawl target page exceeded size limit: ${detail}`);
  }

  if (status === 400) {
    const rawProbe = new HttpError(`HTTP 400: ${detail}`, 400);
    if (isQuotaExhausted(rawProbe)) return new HttpError(`HTTP 402: ${detail}`, 402);
    if (isPlanLimit(rawProbe)) return new PlanLimitError(rawProbe);
    return new InvalidRequestError(`Firecrawl request rejected (HTTP 400): ${detail}`);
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
        if (trimmed.toLowerCase() === "pii") {
          throw new InvalidRequestError("Firecrawl v2 replaced the 'pii' format with top-level redactPII");
        }
        formats.push(trimmed);
      } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const obj = entry as Record<string, unknown>;
        const formatType = stringValue(obj.type)?.trim();
        if (!formatType) throw new InvalidRequestError("Firecrawl format objects require a non-empty type");
        if (formatType.toLowerCase() === "pii") {
          throw new InvalidRequestError("Firecrawl v2 replaced the 'pii' format with top-level redactPII");
        }
        formats.push(obj);
      } else {
        throw new InvalidRequestError("Firecrawl formats entries must be strings or format objects");
      }
    }
    if (!formats.length) throw new InvalidRequestError("Firecrawl formats must contain at least one format");
    out.formats = formats;
  }

  if (typeof args.onlyMainContent === "boolean") out.onlyMainContent = args.onlyMainContent;
  else if (allowSelectorWaitFor) out.onlyMainContent = true;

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

  if (typeof args.includeFrames === "boolean" || args.includeFrames === "auto") {
    out.includeFrames = args.includeFrames;
  }

  return out;
}

function normalizeLocation(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const country = stringValue(obj.country)?.trim().toUpperCase();
  if (country) out.country = country;
  const languages = Array.isArray(obj.languages)
    ? obj.languages.map(String).map((lang) => lang.trim()).filter(Boolean)
    : [];
  if (languages.length) out.languages = languages;
  return Object.keys(out).length ? out : undefined;
}

function normalizeSearchSources(value: unknown): Array<string | Record<string, unknown>> | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const out: Array<string | Record<string, unknown>> = [];
  for (const entry of value) {
    if (typeof entry === "string" && entry.trim()) {
      out.push(entry.trim());
    } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const obj = entry as Record<string, unknown>;
      if (stringValue(obj.type)?.trim()) out.push(obj);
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
  if (statusCode !== undefined && Number.isInteger(statusCode) && statusCode >= 400) {
    const metaErr = stringValue(metadata.error)?.trim();
    throw new TargetPageError(
      `Firecrawl scrape target returned HTTP ${statusCode}${metaErr ? `: ${redact(metaErr).slice(0, 300)}` : ""}`,
      statusCode,
    );
  }
  const metaErr = stringValue(metadata.error)?.trim();
  if (metaErr && metadata.partial !== true) {
    throw new TargetPageError(`Firecrawl scrape error: ${redact(metaErr).slice(0, 300)}`);
  }

  const title = stringValue(metadata.title);
  const pageUrl = stringValue(metadata.url) ?? stringValue(metadata.sourceURL) ?? fallbackUrl;
  const date = pickDate(metadata);
  const markdown = stringValue(doc.markdown)?.trim();
  const html = stringValue(doc.html)?.trim();
  const rawHtml = stringValue(doc.rawHtml)?.trim();
  const rawBase64 = stringValue(doc.rawBase64);
  const summary = stringValue(doc.summary)?.trim();
  const answer = stringValue(doc.answer)?.trim();
  const highlightsText = formatHighlightsBlock(doc.highlights);

  const formattedLinks = formatLinkEntries(doc.linksWithText ?? doc.links, 100);
  const formattedImages = formatImageEntries(doc.imageDetails ?? doc.images, 50);
  const extraSections: string[] = [];

  if (summary) extraSections.push(`## Summary\n${summary}`);
  if (answer) extraSections.push(`## Answer\n${answer}`);
  if (highlightsText) extraSections.push(`## Highlights\n${highlightsText}`);
  if (doc.json !== undefined && doc.json !== null) {
    extraSections.push(`## Extracted JSON\n\`\`\`json\n${JSON.stringify(doc.json, null, 2)}\n\`\`\``);
  }
  if (doc.parsed !== undefined && doc.parsed !== null) {
    extraSections.push(`## Parsed Data\n\`\`\`json\n${JSON.stringify(doc.parsed, null, 2)}\n\`\`\``);
  }
  if (doc.attributes !== undefined && doc.attributes !== null) {
    extraSections.push(`## Attributes\n\`\`\`json\n${JSON.stringify(doc.attributes, null, 2)}\n\`\`\``);
  }
  if (Array.isArray(doc.emails)) {
    const emails = doc.emails.map(String).filter(Boolean);
    extraSections.push(`## Emails\n${emails.length ? emails.map((item) => `- ${item}`).join("\n") : "(none)"}`);
  }
  if (Array.isArray(doc.phoneNumbers)) {
    const phones = doc.phoneNumbers.map(String).filter(Boolean);
    extraSections.push(`## Phone Numbers\n${phones.length ? phones.map((item) => `- ${item}`).join("\n") : "(none)"}`);
  }
  if (Array.isArray(doc.network)) {
    extraSections.push(`## Network\n${formatNetworkEntries(doc.network)}`);
  }
  if (doc.branding !== undefined && doc.branding !== null) {
    extraSections.push(`## Branding\n\`\`\`json\n${JSON.stringify(doc.branding, null, 2)}\n\`\`\``);
  }
  if (doc.product !== undefined && doc.product !== null) {
    extraSections.push(`## Product\n\`\`\`json\n${JSON.stringify(doc.product, null, 2)}\n\`\`\``);
  }
  if (doc.menu !== undefined && doc.menu !== null) {
    extraSections.push(`## Menu\n\`\`\`json\n${JSON.stringify(doc.menu, null, 2)}\n\`\`\``);
  }
  if (doc.changeTracking !== undefined && doc.changeTracking !== null) {
    extraSections.push(`## Change Tracking\n\`\`\`json\n${JSON.stringify(doc.changeTracking, null, 2)}\n\`\`\``);
  }
  if (formattedImages.length) {
    extraSections.push(`## Images\n${formattedImages.join("\n")}`);
  } else if (Array.isArray(doc.images) || Array.isArray(doc.imageDetails)) {
    extraSections.push("## Images\n(none)");
  }
  if (doc.screenshot !== undefined && doc.screenshot !== null) {
    extraSections.push(`## Screenshot\n${typeof doc.screenshot === "string" ? doc.screenshot : JSON.stringify(doc.screenshot)}`);
  }
  if (doc.audio !== undefined && doc.audio !== null) {
    extraSections.push(`## Audio\n${typeof doc.audio === "string" ? doc.audio : JSON.stringify(doc.audio)}`);
  }
  if (doc.video !== undefined && doc.video !== null) {
    extraSections.push(`## Video\n${typeof doc.video === "string" ? doc.video : JSON.stringify(doc.video)}`);
  }

  const wantsMarkdown = !requestedFormats?.length || requestedFormats.some((entry) =>
    entry === "markdown" || (typeof entry === "object" && entry !== null && (entry as { type?: unknown }).type === "markdown"));

  let body = "";
  let linksForHeader: string[] | undefined;

  if (markdown) {
    const parts = [markdown, ...extraSections];
    body = parts.join("\n\n");
    if (formattedLinks.length) linksForHeader = formattedLinks;
  } else {
    const primaryFallback = html ?? rawHtml ?? "";
    const parts = [primaryFallback, ...extraSections].filter(Boolean);
    if (formattedLinks.length) parts.push(`## Links\n${formattedLinks.join("\n")}`);
    else if (Array.isArray(doc.links) || Array.isArray(doc.linksWithText)) parts.push("## Links\n(none)");
    if (!parts.length && rawBase64) {
      parts.push(`Raw Base64 payload returned (${rawBase64.length} characters; see structured data).`);
    }
    if (!parts.length && !wantsMarkdown && Object.keys(metadata).length > 0) {
      parts.push(`## Metadata\n\`\`\`json\n${JSON.stringify(metadata, null, 2)}\n\`\`\``);
    }
    body = parts.join("\n\n");
  }

  if (!body.trim()) {
    throw new TargetPageError("Firecrawl scrape returned no content for the page");
  }

  const text = formatExtractedPage({
    ...(title ? { title } : {}),
    ...(pageUrl ? { url: pageUrl } : {}),
    ...(date ? { date } : {}),
    body,
    ...(linksForHeader?.length ? { links: linksForHeader } : {}),
  });

  const warning = stringValue(doc.warning)?.trim();
  const structuredFields: Record<string, unknown> = {};
  for (const field of [
    "markdown", "html", "rawHtml", "rawBase64", "summary", "links", "linksWithText", "images", "imageDetails",
    "emails", "phoneNumbers", "parsed", "attributes", "network", "screenshot", "audio", "video", "answer",
    "highlights", "json", "pages", "blocks", "actions", "changeTracking", "branding", "product", "menu",
  ] as const) {
    if (doc[field] !== undefined) structuredFields[field] = doc[field];
  }

  return {
    text,
    ...structuredFields,
    ...(Object.keys(metadata).length ? { metadata } : {}),
    ...(warning ? { warning, warnings: [warning] } : {}),
  };
}

function formatHighlightsBlock(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (!Array.isArray(value)) return "";
  const lines = value
    .map((entry) => {
      if (typeof entry === "string") return entry.trim();
      const obj = objectRecord(entry);
      return stringValue(obj.text)?.trim() ?? stringValue(obj.highlight)?.trim() ?? stringValue(obj.snippet)?.trim() ?? "";
    })
    .filter(Boolean);
  return lines.map((line) => `- ${line}`).join("\n");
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
  const lines: string[] = [];
  for (const raw of entries.slice(0, 20)) {
    const entry = objectRecord(raw);
    const url = stringValue(entry.url) ?? "(unknown URL)";
    const status = numberValue(entry.status);
    const contentType = stringValue(entry.contentType);
    const encoding = stringValue(entry.encoding);
    const body = stringValue(entry.body);
    const header = `- ${status !== undefined ? `[${status}] ` : ""}${url}${contentType ? ` (${contentType})` : ""}`;
    if (!body) {
      lines.push(header);
      continue;
    }
    const preview = encoding === "base64"
      ? `[base64, ${body.length} chars]`
      : safeSlice(body.replace(/\s+/g, " ").trim(), 0, 400);
    lines.push(`${header}\n  ${preview}`);
  }
  if (entries.length > 20) lines.push(`- ... (${entries.length - 20} more network responses)`);
  return lines.join("\n");
}

function normalizeFirecrawlSearchRow(raw: unknown, maxChars: number): SearchItem {
  const row = objectRecord(raw);
  const metadata = objectRecord(row.metadata);
  const markdown = stringValue(row.markdown)?.trim();
  const base = normalizeItem(
    markdown ? { ...row, text: markdown } : row,
    { maxChars },
  );
  if (base.date) return base;
  const metaDate = pickDate(metadata);
  return metaDate ? { ...base, date: metaDate } : base;
}

function normalizeFirecrawlImage(raw: unknown): ImageSearchItem {
  const item = objectRecord(raw);
  const imageUrl = stringValue(item.imageUrl) ?? "";
  const url = stringValue(item.url) ?? imageUrl;
  const title = stringValue(item.title) ?? imageUrl;
  const width = numberValue(item.imageWidth) ?? numberValue(item.width);
  const height = numberValue(item.imageHeight) ?? numberValue(item.height);
  const position = numberValue(item.position);
  return {
    title,
    url,
    text: stringValue(item.title) ?? "",
    imageUrl,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(position !== undefined ? { position } : {}),
  };
}

function normalizeFirecrawlPaper(raw: unknown): SearchItem {
  const row = objectRecord(raw);
  const url = synthesizePaperUrl(row);
  const title = stringValue(row.title) ?? stringValue(row.primaryId) ?? url;
  const abstract = stringValue(row.abstract)?.trim()
    ?? stringValue(row.text)?.trim()
    ?? stringValue(row.description)?.trim()
    ?? "";
  const date = pickDate(row, ["updateDate", "createdDate", "publishedDate", "date"]);
  const paperId = stringValue(row.paperId);
  const primaryId = stringValue(row.primaryId);
  const authors = Array.isArray(row.authors)
    ? row.authors.map(String).map((name) => name.trim()).filter(Boolean)
    : [];
  return {
    title,
    url,
    text: safeSlice(abstract, 0, DEFAULT_ITEM_TEXT_CHARS),
    ...(date ? { date } : {}),
    ...(paperId ? { paperId } : {}),
    ...(primaryId ? { primaryId } : {}),
    ...(authors.length ? { authors } : {}),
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

  // Bare arXiv IDs (new YYMM.NNNNN[vN] or legacy archive/YYMMNNN)
  if (/^\d{4}\.\d{4,5}(?:v\d+)?$/.test(id) || /^[a-z-]+(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?$/.test(id)) {
    return `https://arxiv.org/abs/${id}`;
  }

  // Bare DOI
  if (/^10\.\d{4,9}\/\S+$/.test(id)) {
    return `https://doi.org/${id}`;
  }

  return undefined;
}

function normalizeGovRow(raw: unknown): SearchItem {
  const row = objectRecord(raw);
  const base = normalizeItem(row, { dateKeys: ["updatedAt", "date", "publishedDate"] });
  const metaParts = [
    stringValue(row.jurisdiction)?.trim(),
    stringValue(row.court)?.trim(),
    stringValue(row.courtType)?.trim(),
    stringValue(row.citedAs)?.trim(),
  ].filter(Boolean);
  if (!metaParts.length) return base;
  return {
    ...base,
    text: safeSlice([metaParts.join(" · "), base.text].filter(Boolean).join("\n"), 0, DEFAULT_ITEM_TEXT_CHARS),
  };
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
  const next = stringValue(statusData.next);
  const docs = Array.isArray(statusData.data) ? statusData.data.map(objectRecord) : [];

  const progress = completed !== undefined && total !== undefined ? ` (${completed}/${total})` : "";
  const credits = creditsUsed !== undefined ? `, creditsUsed: ${creditsUsed}` : "";
  const statusError = stringValue(statusData.error)?.trim();
  const sections = [`${label} ${id}: ${status}${progress}${credits}`];
  if (statusError) sections.push(`Error: ${redact(statusError)}`);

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
    sections.push(`## Documents (${docs.length})\n${preview}${more}`);
  }
  if (next) sections.push(`Next page URL available in structured data.`);

  const errors = Array.isArray(errorReport?.errors) ? errorReport.errors : undefined;
  const robotsBlocked = Array.isArray(errorReport?.robotsBlocked) ? errorReport.robotsBlocked : undefined;
  if (errors?.length) {
    const lines = errors.slice(0, 20).map((entry) => {
      const err = objectRecord(entry);
      const errUrl = stringValue(err.url) ?? "(unknown URL)";
      const errMsg = redact(stringValue(err.error) ?? "failed").slice(0, 200);
      return `- ${errUrl}: ${errMsg}`;
    });
    sections.push(`## Errors (${errors.length})\n${lines.join("\n")}`);
  }
  if (robotsBlocked?.length) {
    sections.push(`## Robots Blocked (${robotsBlocked.length})\n${robotsBlocked.slice(0, 20).map((u) => `- ${String(u)}`).join("\n")}`);
  }

  return {
    ...statusData,
    ...(errors ? { errors } : {}),
    ...(robotsBlocked ? { robotsBlocked } : {}),
    text: sections.join("\n\n"),
  };
}

function collectBatchUrls(
  raw: unknown,
  toolName: string,
  maxUrls: number,
  ignoreInvalidURLs: boolean,
): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new InvalidRequestError(`${toolName} requires a non-empty urls array`);
  }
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
      // Even when Firecrawl skips invalid URLs, reject embedded credentials and non-http(s) schemes locally.
      let parsed: URL | undefined;
      try {
        parsed = new URL(value);
      } catch {
        // Leave malformed string for Firecrawl's ignoreInvalidURLs reporting.
      }
      if (parsed && (parsed.username || parsed.password)) {
        throw new InvalidRequestError(`${toolName} rejects URLs with embedded credentials`);
      }
      if (parsed && parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new InvalidRequestError(`${toolName} requires http(s) URLs`);
      }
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

function validateJobId(raw: string, toolName: string, field: string): string {
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_JOB_ID_RE.test(trimmed) || trimmed.includes("..")) {
    throw new InvalidRequestError(`${toolName} requires a valid ${field}`);
  }
  return trimmed;
}

function validateIsoDate(value: string, toolName: string, field: string): void {
  if (!ISO_DATE_RE.test(value)) {
    throw new InvalidRequestError(`${toolName} ${field} must be formatted as YYYY-MM-DD`);
  }
}

function parseJsonObjectArg(value: unknown, toolName: string, field: string): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string" && value.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value.trim()) as unknown;
    } catch {
      throw new InvalidRequestError(`${toolName} ${field} must be valid JSON`);
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  }
  throw new InvalidRequestError(`${toolName} ${field} must be a JSON object`);
}
