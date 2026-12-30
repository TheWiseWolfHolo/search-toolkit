import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  HttpError, InvalidRequestError, PlanLimitError, ProviderFaultError,
} from "../../errors.js";
import { redact } from "../../provenance.js";
import type {
  NormalizedFetchPage, NormalizedFetchPageError, ProviderConfig, SearchItem,
} from "../../types.js";
import {
  collectValidatedUrls, formatExtractedLink, MAX_FETCH_URL_LENGTH, parseRateLimitResetMs,
  READ_ONLY_OPEN, timeoutOf, type RestAdapter, type RestAdapterContext,
} from "../base.js";
import {
  canonicalFetchUrlKey, createRequestedUrlMatcher, finalizeBatchFetch,
} from "../batch-fetch.js";
import { postProviderJson, resolveProviderEndpoint } from "../http.js";
import {
  arrayArg, intArg, normalizeItem, numberValue, objectRecord, optionalIntArg, pickDate, stringArg, stringValue,
} from "../normalize.js";
import { interleaveBuckets, validateIsoCalendarDate, validateRfc3339 } from "../schema.js";

const PERPLEXITY_ROOT = "https://api.perplexity.ai";
const PERPLEXITY_SUFFIXES = ["/v1/context", "/v1/search", "/context", "/search", "/v1"] as const;
const SEARCH_MAX_RESULTS_PEOPLE = 50;
const SEARCH_MAX_RESULTS_STANDARD = 20;
const SEARCH_MAX_QUERIES = 5;
const SEARCH_MAX_QUERY_BYTES = 8_192;
const SEARCH_MAX_DOMAIN_FILTERS = 200;
const SEARCH_MAX_DOMAIN_LENGTH = 253;
const SEARCH_MAX_LANGUAGES = 20;
const CONTEXT_MAX_URLS = 50;
const CONTEXT_MAX_AGE_SECONDS = 63_072_000;

const SEARCH_TYPES = new Set(["web", "fast", "people"]);
const RECENCY_VALUES = new Set(["hour", "day", "week", "month", "year"]);
const CONTEXT_FORMATS = new Set(["markdown", "html", "links", "highlights"]);
const TERMINAL_SITE_STATUSES = new Set([401, 403, 404, 410, 429, 451]);
const INVALID_REQUEST_ERROR_TYPES = new Set([
  "invalid_request", "invalid_language_code", "invalid_country_code", "unsupported_format", "unsupported_param",
]);

/** Accept YYYY-MM-DD or M/D/YYYY and normalize to Perplexity's required MM/DD/YYYY format. */
function toPerplexityDate(raw: string, fieldName: string): string {
  const trimmed = raw.trim();
  const iso = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) {
    const valid = validateIsoCalendarDate(trimmed, `perplexity_search ${fieldName}`);
    return `${valid.slice(5, 7)}/${valid.slice(8, 10)}/${valid.slice(0, 4)}`;
  }
  const us = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (us) {
    const normalizedIso = `${us[3]!}-${us[1]!.padStart(2, "0")}-${us[2]!.padStart(2, "0")}`;
    const valid = validateIsoCalendarDate(normalizedIso, `perplexity_search ${fieldName}`);
    return `${valid.slice(5, 7)}/${valid.slice(8, 10)}/${valid.slice(0, 4)}`;
  }
  throw new InvalidRequestError(`perplexity_search ${fieldName} must be YYYY-MM-DD or MM/DD/YYYY, got "${trimmed}"`);
}

function normalizeDomainFilterEntry(raw: string, forceExclude: boolean): string | undefined {
  let value = raw.trim();
  if (!value) return undefined;
  let exclude = forceExclude;
  if (value.startsWith("-")) {
    exclude = true;
    value = value.slice(1).trim();
  }
  value = value.replace(/^https?:\/\//i, "").replace(/[?#].*$/, "").replace(/\/+$/, "").replace(/\s+/g, "");
  if (!value) return undefined;
  const slash = value.indexOf("/");
  let host = (slash < 0 ? value : value.slice(0, slash)).toLowerCase();
  const path = slash < 0 ? "" : value.slice(slash);
  if (host.startsWith("www.")) host = host.slice(4);
  if (!host) return undefined;
  const entry = `${exclude ? "-" : ""}${host}${path}`;
  if (entry.length > SEARCH_MAX_DOMAIN_LENGTH) {
    throw new InvalidRequestError(`perplexity_search domain filter entry exceeds ${SEARCH_MAX_DOMAIN_LENGTH} characters: ${raw}`);
  }
  return entry;
}

function buildSearchDomainFilter(includeRaw: readonly string[], excludeRaw: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (entry: string | undefined) => {
    if (entry && !seen.has(entry)) {
      seen.add(entry);
      out.push(entry);
    }
  };
  for (const raw of includeRaw) push(normalizeDomainFilterEntry(raw, false));
  for (const raw of excludeRaw) push(normalizeDomainFilterEntry(raw, true));
  if (out.length > SEARCH_MAX_DOMAIN_FILTERS) {
    throw new InvalidRequestError(`perplexity_search allows at most ${SEARCH_MAX_DOMAIN_FILTERS} combined includeDomains and excludeDomains`);
  }
  return out;
}

function classifyPerplexityHttpError(status: number, text: string, headers: Headers, parsed?: Record<string, unknown>): Error {
  const nested = parsed?.error && typeof parsed.error === "object" && !Array.isArray(parsed.error)
    ? parsed.error as Record<string, unknown>
    : parsed;
  const errType = (stringValue(nested?.type) ?? stringValue(parsed?.type))?.toLowerCase();
  const rawMsg = stringValue(nested?.message) ?? stringValue(parsed?.message)
    ?? (typeof parsed?.error === "string" && parsed.error.trim() ? parsed.error.trim() : undefined);
  const retryAfterMs = parseRateLimitResetMs(headers);
  const safeDetail = redact(rawMsg ?? text).slice(0, 500);
  const msg = `Perplexity ${errType ? `HTTP ${status} (${errType})` : `HTTP ${status}`}: ${safeDetail}`;

  // Perplexity frequently answers HTTP 401 with error.type === "insufficient_quota" on depleted credits.
  if (status === 402 || errType === "insufficient_quota" || errType === "payment_required" || (status === 401 && /insufficient_quota/i.test(text))) {
    return new ProviderFaultError(msg, {
      scope: "key",
      acceptance: "not_accepted",
      status: 402,
      keyFault: "exhausted",
      stopProviderFailover: false,
    });
  }
  if (status === 401) return new HttpError(msg, 401);
  if (errType === "api_product_not_allowed") return new PlanLimitError(msg);
  if (status === 403) {
    if (errType === "safety_identifier_blocked") {
      return new ProviderFaultError(msg, { scope: "policy", acceptance: "not_accepted", status: 403, stopProviderFailover: true });
    }
    return new HttpError(msg, 403, retryAfterMs);
  }
  if (status === 400 || (errType !== undefined && INVALID_REQUEST_ERROR_TYPES.has(errType))) {
    return new InvalidRequestError(msg);
  }
  return new HttpError(msg, status, retryAfterMs);
}

function extractHighlightsText(raw: unknown): string {
  if (typeof raw === "string") return raw.trim();
  if (!Array.isArray(raw)) return "";
  return raw
    .map((entry) => typeof entry === "string"
      ? entry.trim()
      : (stringValue(objectRecord(entry).text) ?? stringValue(objectRecord(entry).content) ?? stringValue(objectRecord(entry).snippet) ?? "").trim())
    .filter(Boolean)
    .join("\n\n");
}

function extractMarkdownText(raw: unknown): string {
  if (typeof raw === "string") return raw.trim();
  if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    return (stringValue(rec.content) ?? stringValue(rec.text) ?? stringValue(rec.markdown) ?? "").trim();
  }
  return "";
}

export class PerplexityAdapter implements RestAdapter {
  tools(): Tool[] {
    return [
      {
        name: "perplexity_search",
        title: "Perplexity Search",
        description: "Search Perplexity's live web index via POST /search. Supports single or batched (1-5) queries, web/fast/people modes, mixed allow/deny domain/path/TLD filters, language/country/date filters, and historical snapshot_as_of.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", minLength: 1, description: "Single search query (1-8192 UTF-8 bytes); provide either query or queries" },
            queries: { type: "array", minItems: 1, maxItems: SEARCH_MAX_QUERIES, items: { type: "string", minLength: 1 }, description: "1-5 search queries executed in a single request" },
            searchType: { type: "string", enum: ["web", "fast", "people"], default: "web", description: "web (default), fast (low-latency), or people (up to 50 results)" },
            limit: { type: "integer", minimum: 1, maximum: SEARCH_MAX_RESULTS_PEOPLE, default: 10, description: "Max results (1-20 for web/fast; 1-50 for people)" },
            maxTokensPerPage: { type: "integer", minimum: 1, maximum: 1_000_000, description: "Max snippet tokens per result page" },
            country: { type: "string", minLength: 2, maxLength: 2, description: "ISO 3166-1 alpha-2 country code (e.g. US)" },
            includeDomains: { type: "array", maxItems: SEARCH_MAX_DOMAIN_FILTERS, items: { type: "string", maxLength: SEARCH_MAX_DOMAIN_LENGTH }, description: "Allowlist domains, subdomains, path prefixes, or TLDs" },
            excludeDomains: { type: "array", maxItems: SEARCH_MAX_DOMAIN_FILTERS, items: { type: "string", maxLength: SEARCH_MAX_DOMAIN_LENGTH }, description: "Denylist domains, subdomains, path prefixes, or TLDs" },
            languages: { type: "array", maxItems: SEARCH_MAX_LANGUAGES, items: { type: "string", minLength: 2, maxLength: 2 }, description: "Up to 20 lowercase ISO 639-1 language codes" },
            recency: { type: "string", enum: ["hour", "day", "week", "month", "year"], description: "Relative recency filter; cannot combine with afterDate, beforeDate, or snapshotAsOf" },
            afterDate: { type: "string", description: "Published on/after date (YYYY-MM-DD or MM/DD/YYYY)" },
            beforeDate: { type: "string", description: "Published on/before date (YYYY-MM-DD or MM/DD/YYYY)" },
            lastUpdatedAfter: { type: "string", description: "Last updated on/after date (YYYY-MM-DD or MM/DD/YYYY)" },
            lastUpdatedBefore: { type: "string", description: "Last updated on/before date (YYYY-MM-DD or MM/DD/YYYY)" },
            snapshotAsOf: { type: "string", format: "date-time", description: "Historical index cutoff (RFC 3339 with timezone; incompatible with recency, date filters, and people)" },
            displayServerTime: { type: "boolean", description: "Include server_time latency string in response" },
          },
          additionalProperties: false,
        },
        annotations: READ_ONLY_OPEN,
      },
      {
        name: "perplexity_context",
        title: "Perplexity Context",
        description: "Extract clean Markdown, HTML, links, or query-focused highlights from 1-50 public URLs via Perplexity POST /v1/context (tier caps apply: 10/15/25 URLs).",
        inputSchema: {
          type: "object",
          properties: {
            url: { type: "string", minLength: 1, maxLength: MAX_FETCH_URL_LENGTH, description: "Single public http(s) URL" },
            urls: { type: "array", minItems: 1, maxItems: CONTEXT_MAX_URLS, items: { type: "string", minLength: 1, maxLength: MAX_FETCH_URL_LENGTH }, description: "Up to 50 public http(s) URLs" },
            formats: { type: "array", items: { type: "string", enum: ["markdown", "html", "links", "highlights"] }, default: ["markdown"], description: "Output formats to extract (empty array returns metadata only)" },
            highlights: {
              oneOf: [
                { const: false },
                {
                  type: "object",
                  properties: {
                    query: { type: "string", minLength: 1, maxLength: 1_024 },
                    maxTokens: { type: "integer", minimum: 1, maximum: 32_768 },
                    maxTokensPerUrl: { type: "integer", minimum: 1, maximum: 32_768 },
                    subqueries: { type: "array", minItems: 1, maxItems: 4, items: { type: "string", minLength: 1, maxLength: 1_024 } },
                  },
                  required: ["query"],
                  additionalProperties: false,
                },
              ],
              description: "Query-focused passage extraction config ({ query, maxTokens?, subqueries? }, or false)",
            },
            inlineLinks: { type: "boolean", description: "Include inline Markdown links (incompatible with snapshotAsOf)" },
            maxAgeSeconds: { type: "integer", minimum: 0, maximum: CONTEXT_MAX_AGE_SECONDS, description: "Max cached age in seconds before live fetch (0 forces live)" },
            cacheOnly: { type: "boolean", description: "Serve cached pages only (requires maxAgeSeconds > 0)" },
            ifModifiedSince: { type: "string", minLength: 1, description: "Conditional fetch timestamp (IMF-fixdate); requires 1 URL and maxAgeSeconds=0" },
            snapshotAsOf: { type: "string", format: "date-time", description: "Historical snapshot cutoff (RFC 3339 with timezone)" },
            timeoutMs: { type: "integer", minimum: 1_000, maximum: 120_000, description: "Whole-request upstream timeout budget in ms (1000-120000)" },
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
      case "perplexity_search": return this.callSearch(args, key, config, context);
      case "perplexity_context": return this.callContext(args, key, config, context);
      default:
        throw new InvalidRequestError(`Unknown Perplexity tool: ${tool}`);
    }
  }

  private postPerplexity(
    path: string,
    body: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context: RestAdapterContext | undefined,
    defaultTimeoutMs: number,
  ): Promise<Record<string, unknown>> {
    return postProviderJson(
      resolveProviderEndpoint(config, PERPLEXITY_ROOT, path, PERPLEXITY_SUFFIXES),
      { Authorization: `Bearer ${key.trim()}` },
      body,
      {
        timeoutMs: timeoutOf(config, defaultTimeoutMs),
        signal: context?.signal,
        providerLabel: "Perplexity",
        classifyHttpError: ({ status, rawText, headers, parsed }) => classifyPerplexityHttpError(status, rawText, headers, parsed),
      },
    );
  }

  private async callSearch(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const singleQuery = stringArg(args, "query").trim();
    const multiQueries = arrayArg(args, "queries");
    if (singleQuery && multiQueries.length) throw new InvalidRequestError("perplexity_search accepts either query or queries, not both");
    if (!singleQuery && !multiQueries.length) throw new InvalidRequestError("perplexity_search requires query or queries");
    if (multiQueries.length > SEARCH_MAX_QUERIES) throw new InvalidRequestError(`perplexity_search accepts at most ${SEARCH_MAX_QUERIES} queries`);
    for (const q of multiQueries.length ? multiQueries : [singleQuery]) {
      if (Buffer.byteLength(q, "utf8") > SEARCH_MAX_QUERY_BYTES) {
        throw new InvalidRequestError(`perplexity_search query exceeds ${SEARCH_MAX_QUERY_BYTES} UTF-8 bytes`);
      }
    }

    const searchType = stringArg(args, "searchType", "web").trim().toLowerCase() || "web";
    if (!SEARCH_TYPES.has(searchType)) throw new InvalidRequestError(`perplexity_search searchType must be "web", "fast", or "people", got "${searchType}"`);

    const limit = intArg(args, "limit", 10, 1, SEARCH_MAX_RESULTS_PEOPLE);
    const maxResults = searchType === "people" ? limit : Math.min(SEARCH_MAX_RESULTS_STANDARD, limit);
    const body: Record<string, unknown> = {
      query: multiQueries.length ? multiQueries : singleQuery,
      search_type: searchType,
      max_results: maxResults,
    };

    const maxTokensPerPage = optionalIntArg(args, "maxTokensPerPage", 1, 1_000_000);
    if (maxTokensPerPage !== undefined) body.max_tokens_per_page = maxTokensPerPage;

    const country = stringArg(args, "country").trim().toUpperCase();
    if (country) {
      if (!/^[A-Z]{2}$/.test(country)) throw new InvalidRequestError(`perplexity_search country must be a 2-letter ISO 3166-1 alpha-2 code, got "${country}"`);
      body.country = country;
    }

    const domainFilter = buildSearchDomainFilter(arrayArg(args, "includeDomains"), arrayArg(args, "excludeDomains"));
    if (domainFilter.length) body.search_domain_filter = domainFilter;

    const rawLanguages = arrayArg(args, "languages");
    if (rawLanguages.length) {
      const languages = [...new Set(rawLanguages.map((entry) => {
        const lang = entry.toLowerCase();
        if (!/^[a-z]{2}$/.test(lang)) throw new InvalidRequestError(`perplexity_search language must be a 2-letter ISO 639-1 code, got "${entry}"`);
        return lang;
      }))];
      if (languages.length > SEARCH_MAX_LANGUAGES) throw new InvalidRequestError(`perplexity_search accepts at most ${SEARCH_MAX_LANGUAGES} language codes`);
      body.search_language_filter = languages;
    }

    const recency = stringArg(args, "recency").trim().toLowerCase();
    if (recency && !RECENCY_VALUES.has(recency)) throw new InvalidRequestError(`perplexity_search recency must be hour, day, week, month, or year, got "${recency}"`);

    const rawAfterDate = stringArg(args, "afterDate").trim();
    const rawBeforeDate = stringArg(args, "beforeDate").trim();
    const rawUpdatedAfter = stringArg(args, "lastUpdatedAfter").trim();
    const rawUpdatedBefore = stringArg(args, "lastUpdatedBefore").trim();
    const rawSnapshotAsOf = stringArg(args, "snapshotAsOf").trim();

    if (recency && (rawAfterDate || rawBeforeDate || rawSnapshotAsOf)) {
      throw new InvalidRequestError("perplexity_search recency cannot be combined with afterDate, beforeDate, or snapshotAsOf");
    }
    if (rawSnapshotAsOf) {
      if (searchType === "people") throw new InvalidRequestError('perplexity_search snapshotAsOf cannot be used with searchType="people"');
      if (rawAfterDate || rawBeforeDate || rawUpdatedAfter || rawUpdatedBefore) {
        throw new InvalidRequestError("perplexity_search snapshotAsOf cannot be combined with date filters");
      }
      body.snapshot_as_of = validateRfc3339(rawSnapshotAsOf, "Perplexity snapshotAsOf");
    }
    if (recency) body.search_recency_filter = recency;
    if (rawAfterDate) body.search_after_date_filter = toPerplexityDate(rawAfterDate, "afterDate");
    if (rawBeforeDate) body.search_before_date_filter = toPerplexityDate(rawBeforeDate, "beforeDate");
    if (rawUpdatedAfter) body.last_updated_after_filter = toPerplexityDate(rawUpdatedAfter, "lastUpdatedAfter");
    if (rawUpdatedBefore) body.last_updated_before_filter = toPerplexityDate(rawUpdatedBefore, "lastUpdatedBefore");
    if (args.displayServerTime === true) body.display_server_time = true;

    const data = await this.postPerplexity("/search", body, key, config, context, 30_000);
    const rawResults = Array.isArray(data.results) ? data.results : [];
    const groups: SearchItem[][] = (rawResults.some((entry) => Array.isArray(entry))
      ? rawResults.map((entry) => (Array.isArray(entry) ? entry : [entry]))
      : [rawResults]
    ).map((group) => group.map((row) => normalizeItem(row, { dateKeys: ["date", "last_updated"], resolveRelative: true })));

    const maxTotalItems = groups.length > 1 ? limit * groups.length : limit;
    const items = interleaveBuckets(groups, maxTotalItems, (item) => (item.url ? canonicalFetchUrlKey(item.url) : undefined));
    const searchId = stringValue(data.id);
    const serverTime = stringValue(data.server_time);
    return {
      items,
      ...(searchId ? { searchId } : {}),
      ...(serverTime ? { serverTime } : {}),
    };
  }

  private async callContext(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const urls = collectValidatedUrls(args, "perplexity_context", CONTEXT_MAX_URLS, { strictLimit: true });
    const body: Record<string, unknown> = { urls };

    let highlightsPayload: Record<string, unknown> | undefined;
    if (args.highlights === true) {
      throw new InvalidRequestError("perplexity_context highlights requires an object with a non-empty query string (1-1024 chars)");
    }
    if (args.highlights !== undefined && args.highlights !== false) {
      if (!args.highlights || typeof args.highlights !== "object" || Array.isArray(args.highlights)) {
        throw new InvalidRequestError("perplexity_context highlights must be false or an object with a query string");
      }
      const hObj = args.highlights as Record<string, unknown>;
      const hQuery = stringArg(hObj, "query").trim();
      if (!hQuery || Array.from(hQuery).length > 1_024) {
        throw new InvalidRequestError("perplexity_context highlights.query must be 1 to 1024 non-whitespace characters");
      }
      highlightsPayload = { query: hQuery };
      const rawMaxTokens = hObj.maxTokensPerUrl ?? hObj.maxTokens;
      if (rawMaxTokens !== undefined) {
        const maxTokens = numberValue(rawMaxTokens);
        if (maxTokens === undefined || !Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 32_768) {
          throw new InvalidRequestError("perplexity_context highlights maxTokens must be an integer between 1 and 32768");
        }
        highlightsPayload.max_tokens_per_url = maxTokens;
      }
      if (hObj.subqueries !== undefined) {
        const subqueries = arrayArg(hObj, "subqueries");
        if (subqueries.length < 1 || subqueries.length > 4) {
          throw new InvalidRequestError("perplexity_context highlights.subqueries must contain 1 to 4 non-empty strings");
        }
        if (subqueries.some((sub) => Array.from(sub).length > 1_024)) {
          throw new InvalidRequestError("perplexity_context highlights.subqueries entries must be <= 1024 chars");
        }
        highlightsPayload.subqueries = subqueries;
      }
    }

    const formatsExplicit = args.formats !== undefined;
    let effectiveFormats: string[];
    if (formatsExplicit) {
      if (!Array.isArray(args.formats)) throw new InvalidRequestError("perplexity_context formats must be an array");
      const parsedFormats: string[] = [];
      const seenFmt = new Set<string>();
      for (const rawFmt of args.formats) {
        const fmt = String(rawFmt ?? "").trim().toLowerCase();
        if (!CONTEXT_FORMATS.has(fmt)) throw new InvalidRequestError(`perplexity_context format must be markdown, html, links, or highlights, got "${fmt}"`);
        if (!seenFmt.has(fmt)) {
          seenFmt.add(fmt);
          parsedFormats.push(fmt);
        }
      }
      if (highlightsPayload && !seenFmt.has("highlights")) parsedFormats.push("highlights");
      effectiveFormats = parsedFormats;
    } else if (highlightsPayload) {
      effectiveFormats = args.inlineLinks !== undefined ? ["markdown", "highlights"] : ["highlights"];
    } else {
      effectiveFormats = ["markdown"];
    }

    if (effectiveFormats.includes("highlights") && !highlightsPayload) {
      throw new InvalidRequestError('perplexity_context format "highlights" requires highlights.query');
    }
    if (formatsExplicit || highlightsPayload) body.formats = effectiveFormats;
    if (highlightsPayload) body.highlights = highlightsPayload;

    const rawSnapshotAsOf = stringArg(args, "snapshotAsOf").trim();
    const snapshotAsOf = rawSnapshotAsOf ? validateRfc3339(rawSnapshotAsOf, "Perplexity snapshotAsOf") : undefined;

    let maxAgeSeconds: number | undefined;
    if (args.maxAgeSeconds !== undefined) {
      const value = numberValue(args.maxAgeSeconds);
      if (value === undefined || !Number.isInteger(value) || value < 0 || value > CONTEXT_MAX_AGE_SECONDS) {
        throw new InvalidRequestError(`perplexity_context maxAgeSeconds must be an integer between 0 and ${CONTEXT_MAX_AGE_SECONDS}`);
      }
      maxAgeSeconds = value;
    }

    const cacheOnly = typeof args.cacheOnly === "boolean" ? args.cacheOnly : undefined;
    const ifModifiedSince = stringArg(args, "ifModifiedSince").trim() || undefined;
    const inlineLinks = typeof args.inlineLinks === "boolean" ? args.inlineLinks : undefined;

    if (snapshotAsOf) {
      if (
        maxAgeSeconds !== undefined || cacheOnly !== undefined || ifModifiedSince !== undefined
        || inlineLinks !== undefined || effectiveFormats.includes("html") || effectiveFormats.includes("links")
      ) {
        throw new InvalidRequestError(
          "perplexity_context snapshotAsOf cannot be combined with maxAgeSeconds, cacheOnly, ifModifiedSince, inlineLinks, html, or links",
        );
      }
      body.snapshot_as_of = snapshotAsOf;
    }
    if (inlineLinks !== undefined) {
      if (!effectiveFormats.includes("markdown")) throw new InvalidRequestError('perplexity_context inlineLinks requires "markdown" in formats');
      body.markdown = { inline_links: inlineLinks };
    }
    if (cacheOnly === true) {
      if (ifModifiedSince !== undefined) throw new InvalidRequestError("perplexity_context cacheOnly cannot be combined with ifModifiedSince");
      if (maxAgeSeconds === undefined || maxAgeSeconds <= 0) throw new InvalidRequestError("perplexity_context cacheOnly=true requires maxAgeSeconds > 0");
    }
    if (ifModifiedSince !== undefined) {
      if (urls.length !== 1) throw new InvalidRequestError("perplexity_context ifModifiedSince requires exactly 1 URL");
      if (maxAgeSeconds !== undefined && maxAgeSeconds !== 0) throw new InvalidRequestError("perplexity_context ifModifiedSince requires maxAgeSeconds=0");
      maxAgeSeconds = 0;
      body.if_modified_since = ifModifiedSince;
    }
    if (maxAgeSeconds !== undefined) body.max_age_seconds = maxAgeSeconds;
    if (cacheOnly !== undefined) body.cache_only = cacheOnly;

    let wireTimeoutMs: number | undefined;
    if (args.timeoutMs !== undefined) {
      const value = numberValue(args.timeoutMs);
      if (value === undefined || !Number.isInteger(value) || value < 1_000 || value > 120_000) {
        throw new InvalidRequestError("perplexity_context timeoutMs must be an integer between 1000 and 120000");
      }
      wireTimeoutMs = value;
      body.timeout_ms = wireTimeoutMs;
    }

    const data = await this.postPerplexity("/v1/context", body, key, config, context, Math.max(60_000, (wireTimeoutMs ?? 60_000) + 15_000));
    const rows = Array.isArray(data.results) ? data.results.map(objectRecord) : [];
    const matcher = createRequestedUrlMatcher(urls);
    const batchPages: NormalizedFetchPage[] = [];
    const batchErrors: NormalizedFetchPageError[] = [];
    const htmlByUrl: Record<string, string> = {};
    const metadataOnly = formatsExplicit && effectiveFormats.length === 0;
    const claimed = new Set<string>();
    let hasNotModified = false;

    for (let index = 0; index < rows.length; index += 1) {
      const entry = rows[index]!;
      const rawUrl = stringValue(entry.url);
      let requestedUrl = matcher.match(rawUrl);
      if (!requestedUrl && rows.length === urls.length) {
        const byIndex = urls[index];
        if (byIndex && !claimed.has(byIndex)) requestedUrl = byIndex;
      }
      requestedUrl = requestedUrl ?? matcher.matchOrSingle(rawUrl) ?? rawUrl ?? "";
      if (requestedUrl) claimed.add(requestedUrl);

      const statusObj = entry.status && typeof entry.status === "object" && !Array.isArray(entry.status)
        ? entry.status as Record<string, unknown>
        : undefined;
      const statusType = (stringValue(statusObj?.type) ?? (typeof entry.status === "string" ? entry.status : undefined) ?? "ok").toLowerCase();

      if (statusType === "ok" || statusType === "not_modified") {
        const metadata = objectRecord(entry.metadata);
        const finalUrlRaw = stringValue(metadata.source_url) ?? rawUrl;
        const finalUrl = finalUrlRaw && finalUrlRaw !== requestedUrl ? finalUrlRaw : undefined;
        const title = stringValue(metadata.title) ?? stringValue(entry.title);
        const date = pickDate(metadata, ["published_date", "date", "last_modified"], { resolveRelative: true })
          ?? pickDate(entry, ["published_date", "date"], { resolveRelative: true });

        if (statusType === "not_modified") {
          hasNotModified = true;
          batchPages.push({
            url: requestedUrl,
            ...(finalUrl ? { finalUrl } : {}),
            ...(title ? { title } : {}),
            ...(date ? { date } : {}),
            text: "Not modified",
          });
          continue;
        }

        const markdown = extractMarkdownText(entry.markdown);
        const highlights = extractHighlightsText(entry.highlights);
        const html = stringValue(entry.html)?.trim() ?? "";
        const linkLines = Array.isArray(entry.links) ? entry.links.map(formatExtractedLink).filter(Boolean) : [];
        if (html && requestedUrl) htmlByUrl[requestedUrl] = html;

        const bodyParts: string[] = [];
        if (markdown) bodyParts.push(markdown);
        if (highlights) bodyParts.push(markdown ? `Highlights:\n${highlights}` : highlights);
        if (!markdown && !highlights && html) bodyParts.push(html);
        if (!bodyParts.length && metadataOnly && Object.keys(metadata).length) bodyParts.push(JSON.stringify(metadata, null, 2));
        const bodyText = bodyParts.join("\n\n");

        if (!bodyText && !linkLines.length) {
          batchErrors.push({ url: requestedUrl, error: "no_content: Perplexity returned empty content" });
          continue;
        }

        const excerptOnly = Boolean(highlights && !markdown && !html);
        batchPages.push({
          url: requestedUrl,
          ...(finalUrl ? { finalUrl } : {}),
          ...(title ? { title } : {}),
          ...(date ? { date } : {}),
          text: bodyText,
          ...(linkLines.length ? { links: linkLines } : {}),
          ...(excerptOnly ? { excerptOnly: true, coverage: "excerpt" as const } : { coverage: "full" as const }),
        });
        continue;
      }

      const siteStatus = numberValue(statusObj?.status_code) ?? numberValue(entry.status_code);
      let pageStatus: number | undefined;
      if (statusType === "blocked" || statusType === "bot_challenge") {
        pageStatus = siteStatus !== undefined && TERMINAL_SITE_STATUSES.has(siteStatus) ? siteStatus : 403;
      } else if (statusType === "crawl_failed" && siteStatus !== undefined && TERMINAL_SITE_STATUSES.has(siteStatus)) {
        pageStatus = siteStatus;
      }

      const detail = redact(stringValue(statusObj?.message) ?? stringValue(statusObj?.error) ?? "").slice(0, 300);
      const errMsg = [statusType, siteStatus !== undefined ? `(HTTP ${siteStatus})` : "", detail ? `: ${detail}` : ""]
        .filter(Boolean).join(" ").replace(" :", ":");
      const isInvalidUrl = statusType === "invalid_url";

      batchErrors.push({
        url: requestedUrl,
        error: errMsg,
        ...(pageStatus !== undefined ? { status: pageStatus } : {}),
        ...(isInvalidUrl ? { scope: "request" as const, code: "invalid_url", terminal: true } : {}),
      });
    }

    const requestId = stringValue(data.request_id);
    return finalizeBatchFetch({
      label: "perplexity_context",
      requestedUrls: urls,
      pages: batchPages,
      errors: batchErrors,
      extra: {
        ...(Object.keys(htmlByUrl).length && effectiveFormats.includes("html") ? { htmlByUrl } : {}),
        ...(hasNotModified ? { notModified: true } : {}),
        ...(requestId ? { requestId } : {}),
        ...(data.usage !== undefined ? { usage: data.usage } : {}),
      },
    });
  }
}
