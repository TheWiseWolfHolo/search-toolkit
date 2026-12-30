import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  CallerAbortError, HttpError, InvalidRequestError, statusFromError, TargetPageError,
} from "../../errors.js";
import { cleanError, redact } from "../../provenance.js";
import type { NormalizedFetchPage, NormalizedFetchPageError, ProviderConfig, SearchItem } from "../../types.js";
import {
  cleanHosts, collectValidatedUrls, READ_ONLY_OPEN, searchTool, timeoutOf,
  type RestAdapter, type RestAdapterContext,
} from "../base.js";
import { finalizeBatchFetch, mapWithConcurrency } from "../batch-fetch.js";
import { postProviderJson, resolveProviderEndpoint, type HttpErrorContext } from "../http.js";
import {
  arrayArg, DEFAULT_ITEM_TEXT_CHARS, normalizeYouKnowledge, normalizeYouSection, numberArg, objectRecord,
  pickDate, stringArg, stringValue,
} from "../normalize.js";
import { requireNonBlankQuery } from "../schema.js";

const YOU_SEARCH_ROOT = "https://ydc-index.io";
const YOU_ANSWER_ROOT = "https://api.you.com";
const YOU_KNOWN_SUFFIXES = [
  "/v1/search",
  "/v1/extract",
  "/v1/answer",
  "/search",
  "/extract",
  "/answer",
  "/v1",
] as const;

const FULL_PAGE_MAX_CHARS = 32_000;
const CONTENTS_CONCURRENCY = 3;
const YOU_PAGE_ERROR_CODES = new Set([
  "invalid_url",
  "pdf_too_large",
  "site_blocked",
  "site_unreachable",
  "unsupported_content",
  "timeout",
]);
const YOU_NON_TERMINAL_REASONS = new Set([
  "tls_error",
  "connection_failed",
  "load_failed",
  "unsupported_type",
  "too_large",
  "not_a_pdf",
  "unparseable",
  "no_text",
  "unreadable_text",
  "malformed",
  "unsupported_scheme",
  "private_address",
  "unresolvable",
]);
const YOU_PAGE_ERROR_TEXT = /site_blocked|site_unreachable|unsupported_content|pdf_too_large|invalid_url|cannot_extract|extract_failed|crawl_failed|page_not_found|blocked|unreachable|fetch_error/;

interface YouUsage {
  usage: Array<{ sku: string; count: number }>;
  estimated_cost_usd?: string;
}

/** Route /v1/answer to https://api.you.com even when baseUrl points at ydc-index.io (custom proxies stay intact). */
function youAnswerEndpoint(config: ProviderConfig | undefined): string {
  const configured = config?.integration.kind === "rest" ? config.integration.baseUrl?.trim() : undefined;
  if (configured) {
    try {
      const host = new URL(configured).hostname.toLowerCase();
      if (host === "ydc-index.io" || host.endsWith(".ydc-index.io")) {
        return `${YOU_ANSWER_ROOT}/v1/answer`;
      }
    } catch {
      // Fall through to resolveProviderEndpoint for non-URL values.
    }
  }
  return resolveProviderEndpoint(config, YOU_ANSWER_ROOT, "/v1/answer", YOU_KNOWN_SUFFIXES);
}

function parseYouErrorFields(
  parsed: Record<string, unknown> | undefined,
  rawText: string,
): { code: string; reason: string } {
  if (parsed) {
    const errObj = objectRecord(parsed.error);
    const details = objectRecord(errObj.details ?? parsed.details);
    const code = (stringValue(errObj.code) ?? stringValue(parsed.code) ?? "").trim().toLowerCase();
    const reason = (stringValue(details.reason) ?? stringValue(parsed.reason) ?? "").trim().toLowerCase();
    if (code || reason) return { code, reason };
  }
  const codeMatch = rawText.match(/"code"\s*:\s*"([^"]+)"/i);
  const reasonMatch = rawText.match(/"reason"\s*:\s*"([^"]+)"/i);
  return {
    code: codeMatch?.[1]?.trim().toLowerCase() ?? "",
    reason: reasonMatch?.[1]?.trim().toLowerCase() ?? "",
  };
}

/** Classify You.com /v1/extract HTTP failures on the FULL untrimmed response body before any truncation. */
function classifyYouExtractHttpError(ctx: HttpErrorContext): Error | undefined {
  const { status, rawText, parsed } = ctx;
  // Key, billing, rate-limit, and upstream infra errors must never be masked as target-page failures.
  if (status === 401 || status === 402 || status === 403 || status === 429 || status === 500 || status === 503) {
    return undefined;
  }
  const lower = rawText.toLowerCase();
  const { code, reason } = parseYouErrorFields(parsed, rawText);
  if (code === "invalid_request") return undefined;

  const safeMsg = `HTTP ${status}: ${redact(rawText).slice(0, 500)}`;

  // Target-page timeout (504 / code=timeout): NEVER bench healthy key, and omit terminal status so failover works.
  if (code === "timeout" || reason === "timeout" || (status === 504 && /\btimeout\b|timed[\s_]+out|timeout_s/.test(lower))) {
    return new TargetPageError(`You.com could not read the page: ${safeMsg}`);
  }

  const isKnownReason = reason === "not_found" || reason === "login_required" || reason === "anti_bot"
    || reason === "unsupported_site" || YOU_NON_TERMINAL_REASONS.has(reason);
  const isTargetText = YOU_PAGE_ERROR_TEXT.test(lower)
    || ((status === 502 || status === 422) && /\b(?:not_found|login_required|anti_bot)\b/.test(lower));

  if (!YOU_PAGE_ERROR_CODES.has(code) && !isKnownReason && !isTargetText) {
    return undefined;
  }

  let pageStatus: number | undefined;
  if (reason === "not_found") {
    pageStatus = 404;
  } else if (reason === "login_required") {
    pageStatus = 401;
  } else if (reason === "anti_bot" || reason === "unsupported_site") {
    pageStatus = 403;
  } else if (YOU_NON_TERMINAL_REASONS.has(reason) || code === "pdf_too_large" || code === "invalid_url" || code === "unsupported_content") {
    pageStatus = undefined;
  } else if (/\b404\b|page[\s_]+not[\s_]+found|404[\s_]+not[\s_]+found|\bnot_found\b/.test(lower)) {
    pageStatus = 404;
  } else if (/login[\s_]+required|\b401\b/.test(lower)) {
    pageStatus = 401;
  } else if (code === "site_blocked" || /anti[\s_]+bot|site_blocked|\b403\b/.test(lower)) {
    pageStatus = 403;
  }
  return new TargetPageError(`You.com could not read the page: ${safeMsg}`, pageStatus);
}

/** The estimate is a decimal string. Missing or malformed metering must not turn into a zero charge. */
function readUsage(headers: Headers): YouUsage | undefined {
  const header = headers.get("x-ydc-usage");
  if (!header) return undefined;
  let raw: Record<string, unknown>;
  try {
    raw = objectRecord(JSON.parse(header));
  } catch {
    return undefined;
  }
  if (!Array.isArray(raw.usage)) return undefined;
  const usage: YouUsage["usage"] = [];
  for (const item of raw.usage) {
    const { sku, count } = objectRecord(item);
    if (typeof sku !== "string" || !/^[a-z0-9_-]{1,64}$/i.test(sku)
      || typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return undefined;
    usage.push({ sku, count });
  }
  const cost = raw.estimated_cost_usd;
  return typeof cost === "string" && /^\d+(?:\.\d+)?$/.test(cost) ? { usage, estimated_cost_usd: cost } : { usage };
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string" && entry.trim()) out.push(entry.trim());
  }
  return out;
}

/** Preserve highlights[], siteName, and author alongside normalizeYouSection's canonical fields. */
function enrichYouSection(
  rows: unknown,
  section: "web" | "news",
  maxChars: number,
): Array<SearchItem & { section: string }> {
  if (!Array.isArray(rows)) return [];
  const baseItems = normalizeYouSection(rows, section, maxChars);
  return baseItems.map((base, idx) => {
    const raw = objectRecord(rows[idx]);
    const contents = objectRecord(raw.contents);
    const highlights = stringArray(contents.highlights);
    const fallbackHighlights = highlights.length ? highlights : stringArray(raw.highlights);
    const sourceObj = objectRecord(raw.source);
    const siteName = stringValue(raw.site_name)?.trim()
      ?? stringValue(raw.siteName)?.trim()
      ?? stringValue(raw.publisher)?.trim()
      ?? (typeof raw.source === "string" ? raw.source.trim() || undefined : undefined)
      ?? stringValue(sourceObj.name)?.trim();
    const rawAuthors = Array.isArray(raw.authors)
      ? raw.authors
          .map((entry) => (typeof entry === "string" ? entry.trim() : stringValue(objectRecord(entry).name)?.trim() ?? ""))
          .filter(Boolean)
          .join(", ")
      : "";
    const author = stringValue(raw.author)?.trim()
      ?? stringValue(raw.byline)?.trim()
      ?? (rawAuthors || undefined);
    return {
      ...base,
      ...(fallbackHighlights.length ? { highlights: fallbackHighlights } : {}),
      ...(siteName ? { siteName } : {}),
      ...(author ? { author } : {}),
    };
  });
}

export class YouAdapter implements RestAdapter {
  tools(): Tool[] {
    const search = searchTool(
      "you_search",
      "You.com Web Search",
      "Search You.com's unified Web, News, and Knowledge index. Returns snippets by default, query-aware highlights, or full-page Markdown.",
      {
        limit: { type: "integer", minimum: 1, maximum: 100, default: 6 },
        freshness: { type: "string", description: "day, week, month, year, or YYYY-MM-DDtoYYYY-MM-DD" },
        offset: { type: "integer", minimum: 0, maximum: 9, default: 0 },
        country: { type: "string" },
        language: { type: "string", description: "BCP 47 language code" },
        safesearch: { type: "string", enum: ["off", "moderate", "strict"], default: "moderate" },
        includeDomains: { type: "array", maxItems: 500, items: { type: "string" } },
        excludeDomains: { type: "array", maxItems: 5000, items: { type: "string" } },
        boostDomains: { type: "array", maxItems: 500, items: { type: "string" } },
        contentLevel: {
          type: "string",
          enum: ["snippets", "highlights", "full_page"],
          default: "snippets",
          description: "snippets (low-cost default), highlights (query-aware passage extraction), or full_page (full Markdown crawl)",
        },
        extractionSource: {
          type: "string",
          enum: ["blend", "cache", "fetch"],
          description: "For contentLevel=full_page only. Use blend (default), cache, or fetch (live).",
        },
        highlightsMaxTokens: {
          type: "integer",
          minimum: 1024,
          maximum: 8192,
          description: "Approximate total highlight token budget across results when contentLevel=highlights",
        },
        knowledge: {
          type: "boolean",
          default: false,
          description: "Include live licensed knowledge cards (stock/crypto prices, weather, sports, economic data; or people/companies with knowledgeMode=pro) alongside web/news at no extra cost",
        },
        knowledgeMode: {
          type: "string",
          enum: ["standard", "pro"],
          description: "Knowledge mode: standard (licensed facts/prices/weather/sports) or pro (adds structured people and company cards); setting this enables knowledge",
        },
        knowledgeCount: {
          type: "integer",
          minimum: 1,
          maximum: 25,
          description: "Max rows returned per structured knowledge list card (1-25, default 10)",
        },
        strictOperators: {
          type: "boolean",
          default: false,
          description: "Request strict operator matching; combine with includeDomains when hard domain pinning is required",
        },
        preferNews: {
          type: "boolean",
          default: false,
          description: "Interleave News items ahead of Web items (useful for breaking news)",
        },
        crawlTimeout: {
          type: "integer",
          minimum: 1,
          maximum: 60,
          description: "Max time in seconds to wait when contentLevel=full_page crawls pages",
        },
      },
    );
    const contents: Tool = {
      name: "you_contents",
      title: "You.com Extract",
      description: "Extract clean Markdown, HTML, or metadata from 1-10 known URLs via the You.com /v1/extract API.",
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string", minLength: 1, description: "Single public http(s) URL to extract" },
          urls: {
            type: "array",
            minItems: 1,
            maxItems: 10,
            items: { type: "string", minLength: 1 },
            description: "Up to 10 public http(s) URLs to extract",
          },
          formats: {
            type: "array",
            minItems: 1,
            items: { type: "string", enum: ["markdown", "html", "metadata"] },
            default: ["markdown"],
            description: "Content formats to return (markdown, html; metadata is returned automatically by /v1/extract)",
          },
          extractionSource: {
            type: "string",
            enum: ["blend", "cache", "fetch"],
            description: "blend (default), cache (faster), or fetch (live page fetch)",
          },
          parseEffort: {
            type: "string",
            enum: ["lite", "standard"],
            default: "standard",
            description: "PDF parse effort: lite (embedded text only, no page charge) or standard (default, parses charts/images with an advanced model); ignored on webpages",
          },
          crawlTimeout: {
            type: "integer",
            minimum: 2,
            maximum: 100,
            default: 30,
            description: "End-to-end request timeout in seconds (2-100, default 30)",
          },
          maxAgeSeconds: { type: "integer", minimum: 0, description: "0 forces extraction_source=fetch; 1-3600 selects blend; >3600 selects cache when extractionSource is omitted" },
        },
        additionalProperties: false,
      },
      annotations: READ_ONLY_OPEN,
    };
    const answer: Tool = {
      name: "you_answer",
      title: "You.com Answer",
      description: "Get a synthesized natural-language answer with inline citations and supporting web results via You.com's /v1/answer API.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1, maxLength: 400, description: "Question or search query to answer (<=400 chars)" },
          freshness: { type: "string", description: "day, week, month, year, or YYYY-MM-DDtoYYYY-MM-DD" },
          country: { type: "string", description: "Two-letter ISO country code" },
          language: { type: "string", description: "BCP 47 language tag (e.g. EN, EN-GB, FR)" },
          safesearch: { type: "string", enum: ["off", "moderate", "strict"], default: "moderate" },
          includeDomains: { type: "array", maxItems: 500, items: { type: "string" } },
          excludeDomains: { type: "array", maxItems: 500, items: { type: "string" } },
          boostDomains: { type: "array", maxItems: 500, items: { type: "string" } },
        },
        required: ["query"],
        additionalProperties: false,
      },
      annotations: READ_ONLY_OPEN,
    };
    return [search, contents, answer];
  }

  async call(
    tool: string,
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    if (tool === "you_contents") return this.callContents(args, key, config, context);
    if (tool === "you_answer") return this.callAnswer(args, key, config, context);
    if (tool !== "you_search") {
      throw new InvalidRequestError(`Unsupported You.com tool: ${tool}`);
    }
    return this.callSearch(args, key, config, context);
  }

  private async callSearch(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const query = requireNonBlankQuery(args, "query", "you_search");
    const contentLevel = stringArg(args, "contentLevel");
    const requestedLimit = Math.max(1, Math.round(numberArg(args, "limit", 6)));
    const maxCount = contentLevel === "highlights" ? 50 : 100;
    const limit = Math.min(maxCount, requestedLimit);
    const warnings: string[] = [];
    if (contentLevel === "highlights" && requestedLimit > 50) {
      warnings.push("You.com highlights mode supports count <= 50; capped limit to 50");
    }
    const body: Record<string, unknown> = {
      query,
      count: limit,
    };
    for (const [source, target] of [
      ["freshness", "freshness"],
      ["offset", "offset"],
      ["country", "country"],
      ["language", "language"],
      ["safesearch", "safesearch"],
    ] as const) {
      const value = args[source];
      if (value !== undefined && value !== null && value !== "") {
        body[target] = source === "country" && typeof value === "string" ? value.trim().toUpperCase() : value;
      }
    }
    const includeDomains = cleanHosts(arrayArg(args, "includeDomains"));
    const excludeDomains = cleanHosts(arrayArg(args, "excludeDomains"));
    const boostDomains = cleanHosts(arrayArg(args, "boostDomains"));
    // You.com returns 422 if include_domains is combined with exclude_domains or boost_domains.
    if (includeDomains.length) {
      body.include_domains = includeDomains;
      const dropped: string[] = [];
      if (excludeDomains.length) dropped.push("excludeDomains");
      if (boostDomains.length) dropped.push("boostDomains");
      if (dropped.length) {
        warnings.push(`${dropped.join(" and ")} ignored because You.com does not combine them with includeDomains`);
      }
    } else {
      if (excludeDomains.length) body.exclude_domains = excludeDomains;
      if (boostDomains.length) body.boost_domains = boostDomains;
    }
    const rawKnowledge = args.knowledge;
    const knowledgeObj = rawKnowledge && typeof rawKnowledge === "object" && !Array.isArray(rawKnowledge)
      ? rawKnowledge as Record<string, unknown>
      : undefined;
    const rawKnowledgeMode = stringArg(args, "knowledgeMode").trim()
      || (knowledgeObj ? stringValue(knowledgeObj.mode)?.trim() ?? "" : "");
    const rawKnowledgeCount = typeof args.knowledgeCount === "number" && Number.isFinite(args.knowledgeCount)
      ? args.knowledgeCount
      : knowledgeObj && typeof knowledgeObj.count === "number" && Number.isFinite(knowledgeObj.count)
        ? knowledgeObj.count
        : undefined;
    if (rawKnowledge === true || knowledgeObj || rawKnowledgeMode === "standard" || rawKnowledgeMode === "pro") {
      const mode = rawKnowledgeMode === "pro" ? "pro" : "standard";
      const count = rawKnowledgeCount !== undefined
        ? Math.min(25, Math.max(1, Math.round(rawKnowledgeCount)))
        : undefined;
      body.knowledge = { mode, ...(count !== undefined ? { count } : {}) };
    }
    if (typeof args.strictOperators === "boolean") body.strict_operators = args.strictOperators;
    const extractionSource = stringArg(args, "extractionSource");
    if (extractionSource && contentLevel !== "full_page") {
      throw new InvalidRequestError("You.com search extractionSource requires contentLevel=full_page");
    }
    // crawl_timeout only applies to full-page crawls; sent with snippets or highlights it is a 422.
    if (typeof args.crawlTimeout === "number" && Number.isFinite(args.crawlTimeout) && contentLevel === "full_page") {
      body.crawl_timeout = args.crawlTimeout;
    }
    if (contentLevel === "highlights") {
      const highlights: Record<string, unknown> = {};
      if (typeof args.highlightsMaxTokens === "number" && Number.isFinite(args.highlightsMaxTokens)) {
        highlights.total_max_tokens = Math.round(args.highlightsMaxTokens);
      }
      body.extraction = {
        extraction_mode: "highlights",
        highlights,
      };
    } else if (contentLevel === "full_page") {
      body.extraction = {
        extraction_mode: "full_page",
        full_page: { extraction_formats: ["markdown"] },
        ...(extractionSource ? { extraction_source: extractionSource } : {}),
      };
    }
    let usage: YouUsage | undefined;
    const data = await postProviderJson(
      resolveProviderEndpoint(config, YOU_SEARCH_ROOT, "/v1/search", YOU_KNOWN_SUFFIXES),
      { "X-API-Key": key },
      body,
      {
        timeoutMs: timeoutOf(config, 30_000),
        signal: context?.signal,
        providerLabel: "You.com",
        onHeaders: (headers) => { usage = readUsage(headers); },
      },
    );
    const results = data.results && typeof data.results === "object"
      ? data.results as Record<string, unknown>
      : {};
    const maxChars = contentLevel === "full_page" ? FULL_PAGE_MAX_CHARS : DEFAULT_ITEM_TEXT_CHARS;
    const knowledge = normalizeYouKnowledge(results.knowledge, maxChars);
    const web = enrichYouSection(results.web, "web", maxChars);
    const news = enrichYouSection(results.news, "news", maxChars);
    const items: SearchItem[] = [...knowledge.slice(0, Math.min(2, limit))];
    const preferNews = args.preferNews === true;
    const hasFreshness = Boolean(stringArg(args, "freshness").trim());
    if (preferNews || hasFreshness) {
      const primary = preferNews ? news : web;
      const secondary = preferNews ? web : news;
      for (let index = 0; items.length < limit && (index < primary.length || index < secondary.length); index += 1) {
        const first = primary[index];
        const second = secondary[index];
        if (first) items.push(first);
        if (second && items.length < limit) items.push(second);
      }
    } else {
      // General queries without freshness keep web results ahead of news instead of displacing half the list.
      for (const entry of web) {
        if (items.length >= limit) break;
        items.push(entry);
      }
      for (const entry of news) {
        if (items.length >= limit) break;
        items.push(entry);
      }
    }
    return {
      items,
      metadata: data.metadata,
      ...(usage ? { usage } : {}),
      ...(warnings.length ? { warnings } : {}),
    };
  }

  private async callAnswer(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const query = requireNonBlankQuery(args, "query", "you_answer");
    const body: Record<string, unknown> = { query };
    const freshness = stringArg(args, "freshness").trim();
    if (freshness) body.freshness = freshness;
    const country = stringArg(args, "country").trim();
    if (country) body.country = country.toUpperCase();
    const language = stringArg(args, "language").trim();
    if (language) body.language = language.toUpperCase();
    const safesearch = stringArg(args, "safesearch").trim();
    if (safesearch) body.safesearch = safesearch;

    const includeDomains = cleanHosts(arrayArg(args, "includeDomains")).slice(0, 500);
    const excludeDomains = cleanHosts(arrayArg(args, "excludeDomains")).slice(0, 500);
    const boostDomains = cleanHosts(arrayArg(args, "boostDomains")).slice(0, 500);
    const warnings: string[] = [];
    if (includeDomains.length) {
      body.include_domains = includeDomains;
      const dropped: string[] = [];
      if (excludeDomains.length) dropped.push("excludeDomains");
      if (boostDomains.length) dropped.push("boostDomains");
      if (dropped.length) {
        warnings.push(`${dropped.join(" and ")} ignored because You.com does not combine them with includeDomains`);
      }
    } else {
      if (excludeDomains.length) body.exclude_domains = excludeDomains;
      if (boostDomains.length) body.boost_domains = boostDomains;
    }

    let usage: YouUsage | undefined;
    const data = await postProviderJson(
      youAnswerEndpoint(config),
      { "X-API-Key": key },
      body,
      {
        timeoutMs: timeoutOf(config, 30_000),
        signal: context?.signal,
        providerLabel: "You.com",
        onHeaders: (headers) => { usage = readUsage(headers); },
      },
    );
    if (typeof data.answer !== "string") {
      throw new HttpError("HTTP 502: You.com Answer returned no answer text", 502, undefined, { noKeyRetry: true });
    }
    const resultsObj = objectRecord(data.results);
    const webResults = enrichYouSection(resultsObj.web, "web", DEFAULT_ITEM_TEXT_CHARS);
    const titlesByUrl = new Map<string, string>();
    for (const item of webResults) {
      if (item.url && item.title && item.title !== item.url && !titlesByUrl.has(item.url)) {
        titlesByUrl.set(item.url, item.title);
      }
    }
    const rawCitations = Array.isArray(data.citations) ? data.citations : [];
    const citations = rawCitations.map((entry) => {
      const record = objectRecord(entry);
      const url = stringValue(record.source) ?? stringValue(record.url);
      if (!url) return undefined;
      const title = stringValue(record.title) ?? titlesByUrl.get(url);
      const excerpts = Array.isArray(record.excerpts)
        ? record.excerpts.filter((part): part is string => typeof part === "string" && part.trim().length > 0)
        : [];
      return {
        url,
        source: url,
        ...(title ? { title } : {}),
        ...(excerpts.length ? { excerpts } : {}),
      };
    }).filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);

    return {
      text: data.answer.trim(),
      citations,
      ...(webResults.length ? { webResults } : {}),
      ...(usage ? { usage } : {}),
      ...(warnings.length ? { warnings } : {}),
    };
  }

  private async callContents(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const urls = collectValidatedUrls(args, "you_contents", 10);
    const requestedFormats = arrayArg(args, "formats");
    const formats = requestedFormats.length ? requestedFormats : ["markdown"];
    const fullPageFormats = formats.filter((format) => format === "markdown" || format === "html");
    const explicitSource = stringArg(args, "extractionSource").trim() || undefined;
    const maxAgeSeconds = typeof args.maxAgeSeconds === "number" && Number.isFinite(args.maxAgeSeconds)
      ? args.maxAgeSeconds
      : undefined;
    const extractionSource = maxAgeSeconds === 0
      ? "fetch"
      : explicitSource
        ?? (maxAgeSeconds !== undefined && maxAgeSeconds > 0
          ? (maxAgeSeconds <= 3_600 ? "blend" : "cache")
          : undefined);
    const rawParseEffort = stringArg(args, "parseEffort").trim();
    if (rawParseEffort && rawParseEffort !== "lite" && rawParseEffort !== "standard") {
      throw new InvalidRequestError(`You.com /v1/extract parseEffort must be "lite" or "standard", got "${rawParseEffort}"`);
    }
    const parseEffort = rawParseEffort || undefined;
    const timeout = typeof args.crawlTimeout === "number" && Number.isFinite(args.crawlTimeout)
      ? Math.min(100, Math.max(2, Math.round(args.crawlTimeout)))
      : undefined;
    const endpoint = resolveProviderEndpoint(config, YOU_SEARCH_ROOT, "/v1/extract", YOU_KNOWN_SUFFIXES);
    const timeoutMs = timeoutOf(config, Math.max(45_000, (timeout ?? 30) * 1000 + 15_000));

    const usage = urls.map((): YouUsage | null => null);
    const settled = await mapWithConcurrency(urls, CONTENTS_CONCURRENCY, async (url, index, workerSignal) => {
      const body: Record<string, unknown> = {
        url,
        ...(fullPageFormats.length ? { full_page: { extraction_formats: fullPageFormats } } : {}),
        ...(extractionSource ? { extraction_source: extractionSource } : {}),
        ...(parseEffort ? { parse_effort: parseEffort } : {}),
        ...(timeout !== undefined ? { timeout } : {}),
      };
      const raw = await postProviderJson(endpoint, { "X-API-Key": key }, body, {
        timeoutMs,
        allowArray: true,
        signal: workerSignal,
        providerLabel: "You.com",
        onHeaders: (headers) => { usage[index] = readUsage(headers) ?? null; },
        classifyHttpError: classifyYouExtractHttpError,
      });
      return objectRecord(Array.isArray(raw) ? raw[0] : raw);
    }, {
      signal: context?.signal,
      failFastOnProviderFault: true,
    });

    // Prefer the originating non-abort provider fault over secondary sibling aborts triggered by failFast.
    let firstFatalError: unknown;
    for (const outcome of settled) {
      if (outcome.status !== "rejected") continue;
      const reason = outcome.reason;
      if (reason instanceof TargetPageError) continue;
      if (firstFatalError === undefined || (firstFatalError instanceof CallerAbortError && !(reason instanceof CallerAbortError))) {
        firstFatalError = reason;
      }
    }

    const pages: Array<Record<string, unknown>> = [];
    const batchPages: NormalizedFetchPage[] = [];
    const errors: Array<{ url: string; error: string }> = [];
    const batchErrors: NormalizedFetchPageError[] = [];
    let hasText = false;
    const wantsText = fullPageFormats.length > 0;

    settled.forEach((outcome, index) => {
      const requestedUrl = urls[index] as string;
      if (outcome.status === "fulfilled") {
        const page = outcome.value;
        pages.push(page);
        const contents = objectRecord(page.contents);
        const fullPage = objectRecord(contents.full_page);
        const metadata = objectRecord(page.metadata);
        const title = stringValue(page.title) ?? stringValue(metadata.title);
        const returnedUrl = stringValue(page.url);
        const date = pickDate(page, ["page_age", "publish_date", "published_date", "date"])
          ?? pickDate(metadata, ["published_date", "publish_date", "date", "published_time"]);
        const markdown = stringValue(fullPage.markdown) ?? stringValue(contents.markdown) ?? stringValue(page.markdown);
        const html = stringValue(fullPage.html) ?? stringValue(contents.html) ?? stringValue(page.html);
        const content = markdown ?? html ?? "";
        if (content.trim()) hasText = true;
        const metaBlock = !content.trim() && formats.includes("metadata") && page.metadata && typeof page.metadata === "object"
          ? JSON.stringify(page.metadata, null, 2)
          : "";
        const body = content.trim() || metaBlock;
        if (body) {
          batchPages.push({
            url: requestedUrl,
            ...(returnedUrl && returnedUrl !== requestedUrl ? { finalUrl: returnedUrl } : {}),
            ...(title ? { title } : {}),
            ...(date ? { date } : {}),
            text: body,
          });
        } else {
          batchErrors.push({
            url: requestedUrl,
            error: "You.com returned no content for the page",
          });
        }
      } else {
        const reason = outcome.reason;
        if (reason instanceof TargetPageError) {
          errors.push({ url: requestedUrl, error: reason.message });
          batchErrors.push({
            url: requestedUrl,
            error: reason.message,
            ...(reason.pageStatus !== undefined ? { status: reason.pageStatus } : {}),
          });
        } else {
          const effectiveReason = reason instanceof CallerAbortError && !context?.signal?.aborted && firstFatalError !== undefined
            ? firstFatalError
            : reason;
          const msg = cleanError(effectiveReason);
          const status = statusFromError(effectiveReason);
          errors.push({ url: requestedUrl, error: msg });
          batchErrors.push({
            url: requestedUrl,
            error: msg,
            ...(status !== undefined ? { status } : {}),
            providerFault: true,
          });
        }
      }
    });

    if (!batchPages.length || (wantsText && !hasText)) {
      if (firstFatalError !== undefined) throw firstFatalError;
      return finalizeBatchFetch({
        label: "You.com",
        requestedUrls: urls,
        pages: [],
        errors: batchErrors,
        omittedMessage: "You.com returned no content for the page",
      });
    }

    const warnings: string[] = [];
    if (firstFatalError !== undefined) {
      // Record key-level / provider-level fatal failures even when earlier URLs in the batch succeeded.
      context?.recordFailure?.(firstFatalError);
      warnings.push(`Some URLs failed with provider error: ${cleanError(firstFatalError)}`);
    }

    return finalizeBatchFetch({
      label: "You.com",
      requestedUrls: urls,
      pages: batchPages,
      errors: batchErrors,
      warnings,
      omittedMessage: "You.com returned no content for the page",
      extra: {
        pages,
        ...(usage.some(Boolean) ? { usage: urls.length === 1 ? usage[0] : usage } : {}),
        ...(errors.length ? { errors } : {}),
      },
    });
  }
}
