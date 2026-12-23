import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  abortError, HttpError, InvalidRequestError, isAbortError, PlanLimitError, ProviderFaultError, TargetPageError,
} from "../../errors.js";
import { redact } from "../../provenance.js";
import type {
  NormalizedFetchPage, NormalizedFetchPageError, ProviderConfig, SearchItem,
} from "../../types.js";
import { stripPageAnchor } from "../../url-utils.js";
import {
  DEFAULT_MAX_JSON_BYTES, endpointOf, formatExtractedLink, formatExtractedPage, MAX_FETCH_URL_LENGTH,
  parseRateLimitResetMs, READ_ONLY_OPEN, readLimitedText, timeoutOf, validateFetchTargetUrl,
  type RestAdapter, type RestAdapterContext,
} from "../base.js";
import {
  arrayArg, intArg, normalizeItem, numberValue, objectRecord, optionalIntArg, pickDate, stringArg, stringValue,
} from "../normalize.js";

const PERPLEXITY_ROOT = "https://api.perplexity.ai";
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
  "invalid_request",
  "invalid_language_code",
  "invalid_country_code",
  "unsupported_format",
  "unsupported_param",
]);
const RFC3339_WITH_TZ = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/i;

function assertRfc3339WithTz(raw: string, fieldName: string): string {
  const value = raw.trim();
  if (!RFC3339_WITH_TZ.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new InvalidRequestError(
      `Perplexity ${fieldName} must be an RFC 3339 timestamp with timezone offset (e.g. 2026-06-01T00:00:00Z)`,
    );
  }
  return value;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** Accept YYYY-MM-DD or M/D/YYYY / MM/DD/YYYY and normalize to Perplexity's required MM/DD/YYYY format. */
function toPerplexityDate(raw: string, fieldName: string): string {
  const trimmed = raw.trim();
  const iso = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) {
    const year = Number(iso[1]);
    const month = Number(iso[2]);
    const day = Number(iso[3]);
    if (!isValidCalendarDate(year, month, day)) {
      throw new InvalidRequestError(`perplexity_search ${fieldName} is not a valid calendar date: ${trimmed}`);
    }
    return `${String(month).padStart(2, "0")}/${String(day).padStart(2, "0")}/${year}`;
  }
  const us = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (us) {
    const month = Number(us[1]);
    const day = Number(us[2]);
    const year = Number(us[3]);
    if (!isValidCalendarDate(year, month, day)) {
      throw new InvalidRequestError(`perplexity_search ${fieldName} is not a valid calendar date: ${trimmed}`);
    }
    return `${String(month).padStart(2, "0")}/${String(day).padStart(2, "0")}/${year}`;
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
  value = value
    .replace(/^https?:\/\//i, "")
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "")
    .replace(/\s+/g, "");
  if (!value) return undefined;

  const slash = value.indexOf("/");
  let host = slash < 0 ? value : value.slice(0, slash);
  const path = slash < 0 ? "" : value.slice(slash);
  host = host.toLowerCase();
  if (host.startsWith("www.")) host = host.slice(4);
  if (!host) return undefined;

  const entry = `${exclude ? "-" : ""}${host}${path}`;
  if (entry.length > SEARCH_MAX_DOMAIN_LENGTH) {
    throw new InvalidRequestError(
      `perplexity_search domain filter entry exceeds ${SEARCH_MAX_DOMAIN_LENGTH} characters: ${raw}`,
    );
  }
  return entry;
}

function buildSearchDomainFilter(includeRaw: readonly string[], excludeRaw: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (entry: string | undefined) => {
    if (!entry || seen.has(entry)) return;
    seen.add(entry);
    out.push(entry);
  };
  for (const raw of includeRaw) push(normalizeDomainFilterEntry(raw, false));
  for (const raw of excludeRaw) push(normalizeDomainFilterEntry(raw, true));
  if (out.length > SEARCH_MAX_DOMAIN_FILTERS) {
    throw new InvalidRequestError(
      `perplexity_search allows at most ${SEARCH_MAX_DOMAIN_FILTERS} combined includeDomains and excludeDomains`,
    );
  }
  return out;
}

function collectPerplexityUrls(args: Record<string, unknown>, toolName: string, maxUrls: number): string[] {
  const raw: string[] = [];
  if (typeof args.url === "string" && args.url.trim()) raw.push(args.url.trim());
  if (Array.isArray(args.urls)) {
    for (const entry of args.urls) {
      const value = String(entry ?? "").trim();
      if (value) raw.push(value);
    }
  }
  if (!raw.length) throw new InvalidRequestError(`${toolName} requires url or urls`);
  const seen = new Set<string>();
  const valid: string[] = [];
  for (const candidate of raw) {
    validateFetchTargetUrl(candidate, toolName);
    if (!seen.has(candidate)) {
      seen.add(candidate);
      valid.push(candidate);
    }
  }
  if (valid.length > maxUrls) {
    throw new InvalidRequestError(`${toolName} accepts at most ${maxUrls} unique URLs`);
  }
  return valid;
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

function matchRequestedUrl(
  candidate: string | undefined,
  index: number,
  requestedUrls: readonly string[],
  rowCount: number,
  claimed: ReadonlySet<string>,
): string {
  if (candidate) {
    if (requestedUrls.includes(candidate)) return candidate;
    const key = canonicalUrlKey(candidate);
    const matched = requestedUrls.find((req) => canonicalUrlKey(req) === key);
    if (matched) return matched;
    const trimmed = key.replace(/\/+$/, "");
    const relaxed = requestedUrls.filter((req) => canonicalUrlKey(req).replace(/\/+$/, "") === trimmed);
    if (relaxed.length === 1) return relaxed[0]!;
  }
  if (rowCount === requestedUrls.length) {
    const byIndex = requestedUrls[index];
    if (byIndex && !claimed.has(byIndex)) return byIndex;
  }
  return candidate ?? "";
}

function parsePerplexityErrorBody(text: string): { type?: string; message?: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    return {};
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const top = raw as Record<string, unknown>;
  const nested = top.error && typeof top.error === "object" && !Array.isArray(top.error)
    ? top.error as Record<string, unknown>
    : top;
  const type = stringValue(nested.type) ?? stringValue(top.type);
  const message = stringValue(nested.message)
    ?? stringValue(top.message)
    ?? (typeof top.error === "string" && top.error.trim() ? top.error.trim() : undefined);
  return {
    ...(type ? { type: type.toLowerCase() } : {}),
    ...(message ? { message } : {}),
  };
}

function classifyPerplexityHttpError(status: number, text: string, headers: Headers): never {
  const parsed = parsePerplexityErrorBody(text);
  const retryAfterMs = parseRateLimitResetMs(headers);
  const safeDetail = redact(parsed.message ?? text).slice(0, 500);
  const label = parsed.type ? `HTTP ${status} (${parsed.type})` : `HTTP ${status}`;
  const msg = `Perplexity ${label}: ${safeDetail}`;
  const errType = parsed.type;

  // CRITICAL: Perplexity frequently returns HTTP 401 with error.type === "insufficient_quota" when credits run out.
  // Use ProviderFaultError(scope: "key", keyFault: "exhausted") so rotation marks quota_exhausted without policy_block collision.
  if (
    status === 402
    || errType === "insufficient_quota"
    || errType === "payment_required"
    || (status === 401 && /insufficient_quota/i.test(text))
  ) {
    throw new ProviderFaultError(msg, {
      scope: "key",
      acceptance: "not_accepted",
      status: 402,
      keyFault: "exhausted",
      stopProviderFailover: false,
    });
  }

  if (status === 401) {
    throw new HttpError(msg, 401);
  }

  if (errType === "api_product_not_allowed") {
    throw new PlanLimitError(msg);
  }

  if (status === 403) {
    if (errType === "safety_identifier_blocked") {
      throw new ProviderFaultError(msg, {
        scope: "policy",
        acceptance: "not_accepted",
        status: 403,
        stopProviderFailover: true,
      });
    }
    throw new HttpError(msg, 403, retryAfterMs);
  }

  if (status === 400 || (errType !== undefined && INVALID_REQUEST_ERROR_TYPES.has(errType))) {
    throw new InvalidRequestError(msg);
  }

  throw new HttpError(msg, status, retryAfterMs);
}

function extractHighlightsText(raw: unknown): string {
  if (typeof raw === "string") return raw.trim();
  if (!Array.isArray(raw)) return "";
  const parts: string[] = [];
  for (const entry of raw) {
    if (typeof entry === "string" && entry.trim()) {
      parts.push(entry.trim());
    } else if (entry && typeof entry === "object") {
      const record = entry as Record<string, unknown>;
      const text = stringValue(record.text) ?? stringValue(record.content) ?? stringValue(record.snippet);
      if (text?.trim()) parts.push(text.trim());
    }
  }
  return parts.join("\n\n");
}

function extractMarkdownText(raw: unknown): string {
  if (typeof raw === "string") return raw.trim();
  if (raw && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    return (stringValue(record.content) ?? stringValue(record.text) ?? stringValue(record.markdown) ?? "").trim();
  }
  return "";
}

export class PerplexityAdapter implements RestAdapter {
  tools(): Tool[] {
    const search: Tool = {
      name: "perplexity_search",
      title: "Perplexity Search",
      description: "Search Perplexity's live web index via POST /search. Supports single or batched (1-5) queries, web/fast/people modes, mixed allow/deny domain/path/TLD filters, language/country/date filters, and historical snapshot_as_of.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1, description: "Single search query (1-8192 UTF-8 bytes); provide either query or queries" },
          queries: {
            type: "array",
            minItems: 1,
            maxItems: SEARCH_MAX_QUERIES,
            items: { type: "string", minLength: 1 },
            description: "1-5 search queries executed in a single request; provide either query or queries",
          },
          searchType: {
            type: "string",
            enum: ["web", "fast", "people"],
            default: "web",
            description: "web (default, $5/1K), fast (low-latency, $1/1K), or people (supports up to 50 results)",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: SEARCH_MAX_RESULTS_PEOPLE,
            default: 10,
            description: "Max results (1-20 for web/fast; 1-50 for people)",
          },
          maxTokensPerPage: {
            type: "integer",
            minimum: 1,
            maximum: 1_000_000,
            description: "Max snippet tokens per result page (maps to max_tokens_per_page)",
          },
          country: { type: "string", minLength: 2, maxLength: 2, description: "ISO 3166-1 alpha-2 country code (e.g. US)" },
          includeDomains: {
            type: "array",
            maxItems: SEARCH_MAX_DOMAIN_FILTERS,
            items: { type: "string", maxLength: SEARCH_MAX_DOMAIN_LENGTH },
            description: "Allowlist domains, subdomains, path prefixes (nature.com/articles), or TLDs (.gov)",
          },
          excludeDomains: {
            type: "array",
            maxItems: SEARCH_MAX_DOMAIN_FILTERS,
            items: { type: "string", maxLength: SEARCH_MAX_DOMAIN_LENGTH },
            description: "Denylist domains, subdomains, path prefixes, or TLDs (mapped with - prefix into search_domain_filter)",
          },
          languages: {
            type: "array",
            maxItems: SEARCH_MAX_LANGUAGES,
            items: { type: "string", minLength: 2, maxLength: 2 },
            description: "Up to 20 lowercase ISO 639-1 language codes (e.g. [\"en\", \"zh\"])",
          },
          recency: {
            type: "string",
            enum: ["hour", "day", "week", "month", "year"],
            description: "Relative recency filter; cannot combine with afterDate, beforeDate, or snapshotAsOf",
          },
          afterDate: { type: "string", description: "Only results published on/after date (YYYY-MM-DD or MM/DD/YYYY)" },
          beforeDate: { type: "string", description: "Only results published on/before date (YYYY-MM-DD or MM/DD/YYYY)" },
          lastUpdatedAfter: { type: "string", description: "Only results last updated on/after date (YYYY-MM-DD or MM/DD/YYYY)" },
          lastUpdatedBefore: { type: "string", description: "Only results last updated on/before date (YYYY-MM-DD or MM/DD/YYYY)" },
          snapshotAsOf: {
            type: "string",
            format: "date-time",
            description: "Historical index cutoff (RFC 3339 with timezone); incompatible with recency, date filters, and searchType=people",
          },
          displayServerTime: { type: "boolean", description: "Include server_time latency string in response" },
        },
        additionalProperties: false,
      },
      annotations: READ_ONLY_OPEN,
    };

    const contextTool: Tool = {
      name: "perplexity_context",
      title: "Perplexity Context",
      description: "Extract clean Markdown, HTML, links, or query-focused highlights from 1-50 public URLs via Perplexity POST /v1/context (tier caps apply: 10/15/25 URLs).",
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string", minLength: 1, maxLength: MAX_FETCH_URL_LENGTH, description: "Single public http(s) URL" },
          urls: {
            type: "array",
            minItems: 1,
            maxItems: CONTEXT_MAX_URLS,
            items: { type: "string", minLength: 1, maxLength: MAX_FETCH_URL_LENGTH },
            description: "Up to 50 public http(s) URLs (tier-capped at 10, 15, or 25 by account tier)",
          },
          formats: {
            type: "array",
            items: { type: "string", enum: ["markdown", "html", "links", "highlights"] },
            default: ["markdown"],
            description: "Output formats to extract (empty array returns metadata only)",
          },
          highlights: {
            oneOf: [
              { const: false },
              {
                type: "object",
                properties: {
                  query: { type: "string", minLength: 1, maxLength: 1_024, description: "Query guiding passage highlights (1-1024 chars)" },
                  maxTokens: { type: "integer", minimum: 1, maximum: 32_768, description: "Max highlight tokens per URL (maps to max_tokens_per_url)" },
                  maxTokensPerUrl: { type: "integer", minimum: 1, maximum: 32_768, description: "Alias for maxTokens (maps to max_tokens_per_url)" },
                  subqueries: {
                    type: "array",
                    minItems: 1,
                    maxItems: 4,
                    items: { type: "string", minLength: 1, maxLength: 1_024 },
                  },
                },
                required: ["query"],
                additionalProperties: false,
              },
            ],
            description: "Query-focused passage extraction config ({ query, maxTokens?, subqueries? }, or false to disable)",
          },
          inlineLinks: { type: "boolean", description: "Include inline Markdown links (maps to markdown.inline_links; incompatible with snapshotAsOf)" },
          maxAgeSeconds: {
            type: "integer",
            minimum: 0,
            maximum: CONTEXT_MAX_AGE_SECONDS,
            description: "Max cached age in seconds before live fetch (0 forces live; incompatible with snapshotAsOf)",
          },
          cacheOnly: { type: "boolean", description: "Serve cached pages only (requires maxAgeSeconds > 0; incompatible with snapshotAsOf)" },
          ifModifiedSince: {
            type: "string",
            minLength: 1,
            description: "Conditional fetch timestamp (IMF-fixdate); requires 1 URL and maxAgeSeconds=0",
          },
          snapshotAsOf: {
            type: "string",
            format: "date-time",
            description: "Historical snapshot cutoff (RFC 3339 with timezone, max 365d); incompatible with cache/live options, html, links, and inlineLinks",
          },
          timeoutMs: {
            type: "integer",
            minimum: 1_000,
            maximum: 120_000,
            description: "Whole-request upstream timeout budget in milliseconds (1000-120000)",
          },
        },
        additionalProperties: false,
      },
      annotations: READ_ONLY_OPEN,
    };

    return [search, contextTool];
  }

  async call(
    tool: string,
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    switch (tool) {
      case "perplexity_search":
        return this.callSearch(args, key, config, context);
      case "perplexity_context":
        return this.callContext(args, key, config, context);
      default:
        throw new InvalidRequestError(`Unknown Perplexity tool: ${tool}`);
    }
  }

  private async postPerplexity(
    path: string,
    body: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context: RestAdapterContext | undefined,
    defaultTimeoutMs: number,
  ): Promise<Record<string, unknown>> {
    if (context?.signal?.aborted) {
      throw abortError(context.signal.reason);
    }
    const url = endpointOf(config, PERPLEXITY_ROOT, path);
    const timeoutMs = timeoutOf(config, defaultTimeoutMs);
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = context?.signal ? AbortSignal.any([context.signal, timeoutSignal]) : timeoutSignal;

    let response: Response;
    let text: string;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${key.trim()}`,
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal,
      });
      text = await readLimitedText(response, DEFAULT_MAX_JSON_BYTES, { throwOnLimit: response.ok });
    } catch (error) {
      if (isAbortError(error, context?.signal) || (error instanceof Error && error.name === "AbortError")) {
        throw abortError(context?.signal?.reason ?? error);
      }
      throw error;
    }

    if (!response.ok) {
      classifyPerplexityHttpError(response.status, text, response.headers);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw new HttpError(
        `HTTP 502: Perplexity returned non-JSON response (${redact(text).replace(/\s+/g, " ").slice(0, 120)})`,
        502,
        undefined,
        { noKeyRetry: true },
      );
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new HttpError("HTTP 502: Perplexity returned unexpected non-object JSON response", 502, undefined, { noKeyRetry: true });
    }
    return parsed as Record<string, unknown>;
  }

  private async callSearch(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const singleQuery = stringArg(args, "query").trim();
    const multiQueries = arrayArg(args, "queries");
    if (singleQuery && multiQueries.length) {
      throw new InvalidRequestError("perplexity_search accepts either query or queries, not both");
    }
    if (!singleQuery && !multiQueries.length) {
      throw new InvalidRequestError("perplexity_search requires query or queries");
    }
    if (multiQueries.length > SEARCH_MAX_QUERIES) {
      throw new InvalidRequestError(`perplexity_search accepts at most ${SEARCH_MAX_QUERIES} queries`);
    }
    const queryList = multiQueries.length ? multiQueries : [singleQuery];
    for (const q of queryList) {
      if (Buffer.byteLength(q, "utf8") > SEARCH_MAX_QUERY_BYTES) {
        throw new InvalidRequestError(`perplexity_search query exceeds ${SEARCH_MAX_QUERY_BYTES} UTF-8 bytes`);
      }
    }

    const searchType = stringArg(args, "searchType", "web").trim().toLowerCase() || "web";
    if (!SEARCH_TYPES.has(searchType)) {
      throw new InvalidRequestError(`perplexity_search searchType must be "web", "fast", or "people", got "${searchType}"`);
    }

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
      if (!/^[A-Z]{2}$/.test(country)) {
        throw new InvalidRequestError(`perplexity_search country must be a 2-letter ISO 3166-1 alpha-2 code, got "${country}"`);
      }
      body.country = country;
    }

    const domainFilter = buildSearchDomainFilter(
      arrayArg(args, "includeDomains"),
      arrayArg(args, "excludeDomains"),
    );
    if (domainFilter.length) body.search_domain_filter = domainFilter;

    const rawLanguages = arrayArg(args, "languages");
    if (rawLanguages.length) {
      const languages: string[] = [];
      const seenLang = new Set<string>();
      for (const entry of rawLanguages) {
        const lang = entry.toLowerCase();
        if (!/^[a-z]{2}$/.test(lang)) {
          throw new InvalidRequestError(`perplexity_search language must be a 2-letter ISO 639-1 code, got "${entry}"`);
        }
        if (!seenLang.has(lang)) {
          seenLang.add(lang);
          languages.push(lang);
        }
      }
      if (languages.length > SEARCH_MAX_LANGUAGES) {
        throw new InvalidRequestError(`perplexity_search accepts at most ${SEARCH_MAX_LANGUAGES} language codes`);
      }
      body.search_language_filter = languages;
    }

    const recency = stringArg(args, "recency").trim().toLowerCase();
    if (recency && !RECENCY_VALUES.has(recency)) {
      throw new InvalidRequestError(`perplexity_search recency must be hour, day, week, month, or year, got "${recency}"`);
    }

    const rawAfterDate = stringArg(args, "afterDate").trim();
    const rawBeforeDate = stringArg(args, "beforeDate").trim();
    const rawUpdatedAfter = stringArg(args, "lastUpdatedAfter").trim();
    const rawUpdatedBefore = stringArg(args, "lastUpdatedBefore").trim();
    const rawSnapshotAsOf = stringArg(args, "snapshotAsOf").trim();

    if (recency && (rawAfterDate || rawBeforeDate || rawSnapshotAsOf)) {
      throw new InvalidRequestError("perplexity_search recency cannot be combined with afterDate, beforeDate, or snapshotAsOf");
    }
    if (rawSnapshotAsOf) {
      if (searchType === "people") {
        throw new InvalidRequestError('perplexity_search snapshotAsOf cannot be used with searchType="people"');
      }
      if (rawAfterDate || rawBeforeDate || rawUpdatedAfter || rawUpdatedBefore) {
        throw new InvalidRequestError("perplexity_search snapshotAsOf cannot be combined with date filters");
      }
      body.snapshot_as_of = assertRfc3339WithTz(rawSnapshotAsOf, "snapshotAsOf");
    }

    if (recency) body.search_recency_filter = recency;
    if (rawAfterDate) body.search_after_date_filter = toPerplexityDate(rawAfterDate, "afterDate");
    if (rawBeforeDate) body.search_before_date_filter = toPerplexityDate(rawBeforeDate, "beforeDate");
    if (rawUpdatedAfter) body.last_updated_after_filter = toPerplexityDate(rawUpdatedAfter, "lastUpdatedAfter");
    if (rawUpdatedBefore) body.last_updated_before_filter = toPerplexityDate(rawUpdatedBefore, "lastUpdatedBefore");
    if (args.displayServerTime === true) body.display_server_time = true;

    const data = await this.postPerplexity("/search", body, key, config, context, 30_000);

    const rawResults = Array.isArray(data.results) ? data.results : [];
    // Multi-query responses return nested arrays per sub-query; keep up to limit * groupCount
    // and interleave across groups so later sub-queries are never starved.
    const groups: unknown[][] = rawResults.some((entry) => Array.isArray(entry))
      ? rawResults.map((entry) => (Array.isArray(entry) ? entry : [entry]))
      : [rawResults];
    const maxTotalItems = groups.length > 1 ? limit * groups.length : limit;

    const seenUrls = new Set<string>();
    const items: SearchItem[] = [];
    const maxGroupLen = groups.reduce((max, g) => Math.max(max, g.length), 0);
    outer: for (let slot = 0; slot < maxGroupLen; slot += 1) {
      for (const group of groups) {
        if (slot >= group.length) continue;
        const normalized = normalizeItem(group[slot], { dateKeys: ["date", "last_updated"] });
        const dedupeKey = normalized.url ? canonicalUrlKey(normalized.url) : "";
        if (dedupeKey) {
          if (seenUrls.has(dedupeKey)) continue;
          seenUrls.add(dedupeKey);
        }
        items.push(normalized);
        if (items.length >= maxTotalItems) break outer;
      }
    }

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
    const urls = collectPerplexityUrls(args, "perplexity_context", CONTEXT_MAX_URLS);
    const body: Record<string, unknown> = { urls };

    // Parse highlights config.
    let highlightsPayload: Record<string, unknown> | undefined;
    if (args.highlights === true) {
      throw new InvalidRequestError(
        "perplexity_context highlights requires an object with a non-empty query string (1-1024 chars)",
      );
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
        for (const sub of subqueries) {
          if (Array.from(sub).length > 1_024) {
            throw new InvalidRequestError("perplexity_context highlights.subqueries entries must be <= 1024 chars");
          }
        }
        highlightsPayload.subqueries = subqueries;
      }
    }

    // Resolve formats list.
    const formatsExplicit = args.formats !== undefined;
    let effectiveFormats: string[];
    if (formatsExplicit) {
      if (!Array.isArray(args.formats)) {
        throw new InvalidRequestError("perplexity_context formats must be an array");
      }
      const parsedFormats: string[] = [];
      const seenFmt = new Set<string>();
      for (const rawFmt of args.formats) {
        const fmt = String(rawFmt ?? "").trim().toLowerCase();
        if (!CONTEXT_FORMATS.has(fmt)) {
          throw new InvalidRequestError(
            `perplexity_context format must be markdown, html, links, or highlights, got "${fmt}"`,
          );
        }
        if (!seenFmt.has(fmt)) {
          seenFmt.add(fmt);
          parsedFormats.push(fmt);
        }
      }
      if (highlightsPayload && !seenFmt.has("highlights")) {
        parsedFormats.push("highlights");
      }
      effectiveFormats = parsedFormats;
    } else if (highlightsPayload) {
      effectiveFormats = args.inlineLinks !== undefined ? ["markdown", "highlights"] : ["highlights"];
    } else {
      effectiveFormats = ["markdown"];
    }

    if (effectiveFormats.includes("highlights") && !highlightsPayload) {
      throw new InvalidRequestError('perplexity_context format "highlights" requires highlights.query');
    }

    if (formatsExplicit || highlightsPayload) {
      body.formats = effectiveFormats;
    }
    if (highlightsPayload) {
      body.highlights = highlightsPayload;
    }

    const rawSnapshotAsOf = stringArg(args, "snapshotAsOf").trim();
    const snapshotAsOf = rawSnapshotAsOf ? assertRfc3339WithTz(rawSnapshotAsOf, "snapshotAsOf") : undefined;

    let maxAgeSeconds: number | undefined;
    if (args.maxAgeSeconds !== undefined) {
      const value = numberValue(args.maxAgeSeconds);
      if (value === undefined || !Number.isInteger(value) || value < 0 || value > CONTEXT_MAX_AGE_SECONDS) {
        throw new InvalidRequestError(
          `perplexity_context maxAgeSeconds must be an integer between 0 and ${CONTEXT_MAX_AGE_SECONDS}`,
        );
      }
      maxAgeSeconds = value;
    }

    const cacheOnly = typeof args.cacheOnly === "boolean" ? args.cacheOnly : undefined;
    const ifModifiedSince = stringArg(args, "ifModifiedSince").trim() || undefined;
    const inlineLinks = typeof args.inlineLinks === "boolean" ? args.inlineLinks : undefined;

    if (snapshotAsOf) {
      if (
        maxAgeSeconds !== undefined
        || cacheOnly !== undefined
        || ifModifiedSince !== undefined
        || inlineLinks !== undefined
        || effectiveFormats.includes("html")
        || effectiveFormats.includes("links")
      ) {
        throw new InvalidRequestError(
          "perplexity_context snapshotAsOf cannot be combined with maxAgeSeconds, cacheOnly, ifModifiedSince, inlineLinks, html, or links",
        );
      }
      body.snapshot_as_of = snapshotAsOf;
    }

    if (inlineLinks !== undefined) {
      if (!effectiveFormats.includes("markdown")) {
        throw new InvalidRequestError('perplexity_context inlineLinks requires "markdown" in formats');
      }
      body.markdown = { inline_links: inlineLinks };
    }

    if (cacheOnly === true) {
      if (ifModifiedSince !== undefined) {
        throw new InvalidRequestError("perplexity_context cacheOnly cannot be combined with ifModifiedSince");
      }
      if (maxAgeSeconds === undefined || maxAgeSeconds <= 0) {
        throw new InvalidRequestError("perplexity_context cacheOnly=true requires maxAgeSeconds > 0");
      }
    }

    if (ifModifiedSince !== undefined) {
      if (urls.length !== 1) {
        throw new InvalidRequestError("perplexity_context ifModifiedSince requires exactly 1 URL");
      }
      if (maxAgeSeconds !== undefined && maxAgeSeconds !== 0) {
        throw new InvalidRequestError("perplexity_context ifModifiedSince requires maxAgeSeconds=0");
      }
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

    const clientTimeoutMs = Math.max(60_000, (wireTimeoutMs ?? 60_000) + 15_000);
    const data = await this.postPerplexity("/v1/context", body, key, config, context, clientTimeoutMs);

    const rows = Array.isArray(data.results) ? data.results.map(objectRecord) : [];
    const batchPages: NormalizedFetchPage[] = [];
    const batchErrors: NormalizedFetchPageError[] = [];
    const sections: string[] = [];
    const htmlByUrl: Record<string, string> = {};
    const metadataOnly = formatsExplicit && effectiveFormats.length === 0;
    let invalidUrlCount = 0;
    let hasNotModified = false;
    const claimedUrls = new Set<string>();

    for (let index = 0; index < rows.length; index += 1) {
      const entry = rows[index]!;
      const rawUrl = stringValue(entry.url);
      const requestedUrl = matchRequestedUrl(rawUrl, index, urls, rows.length, claimedUrls);
      if (requestedUrl) claimedUrls.add(requestedUrl);
      const statusObj = entry.status && typeof entry.status === "object" && !Array.isArray(entry.status)
        ? entry.status as Record<string, unknown>
        : undefined;
      const statusType = (
        stringValue(statusObj?.type)
        ?? (typeof entry.status === "string" ? entry.status : undefined)
        ?? "ok"
      ).toLowerCase();

      if (statusType === "ok" || statusType === "not_modified") {
        const metadata = objectRecord(entry.metadata);
        const finalUrlRaw = stringValue(metadata.source_url) ?? rawUrl;
        const finalUrl = finalUrlRaw && finalUrlRaw !== requestedUrl ? finalUrlRaw : undefined;
        const title = stringValue(metadata.title) ?? stringValue(entry.title);
        const date = pickDate(metadata, ["published_date", "date", "last_modified"])
          ?? pickDate(entry, ["published_date", "date"]);

        if (statusType === "not_modified") {
          hasNotModified = true;
          const page: NormalizedFetchPage = {
            url: requestedUrl,
            ...(finalUrl ? { finalUrl } : {}),
            ...(title ? { title } : {}),
            ...(date ? { date } : {}),
            text: "Not modified",
          };
          batchPages.push(page);
          sections.push(formatExtractedPage({
            url: page.finalUrl ?? page.url,
            body: page.text,
            ...(page.title ? { title: page.title } : {}),
            ...(page.date ? { date: page.date } : {}),
          }));
          continue;
        }

        const markdown = extractMarkdownText(entry.markdown);
        const highlights = extractHighlightsText(entry.highlights);
        const html = stringValue(entry.html)?.trim() ?? "";
        const linkLines = Array.isArray(entry.links)
          ? entry.links.map(formatExtractedLink).filter(Boolean)
          : [];

        if (html && requestedUrl) htmlByUrl[requestedUrl] = html;
        const bodyParts: string[] = [];
        if (markdown) bodyParts.push(markdown);
        if (highlights) bodyParts.push(markdown ? `Highlights:\n${highlights}` : highlights);
        if (!markdown && !highlights && html) bodyParts.push(html);
        if (!bodyParts.length && metadataOnly && Object.keys(metadata).length) {
          bodyParts.push(JSON.stringify(metadata, null, 2));
        }
        const bodyText = bodyParts.join("\n\n");

        if (!bodyText && !linkLines.length) {
          batchErrors.push({
            url: requestedUrl,
            error: "no_content: Perplexity returned empty content",
          });
          continue;
        }

        const excerptOnly = Boolean(highlights && !markdown && !html);
        const page: NormalizedFetchPage = {
          url: requestedUrl,
          ...(finalUrl ? { finalUrl } : {}),
          ...(title ? { title } : {}),
          ...(date ? { date } : {}),
          text: bodyText,
          ...(linkLines.length ? { links: linkLines } : {}),
          ...(excerptOnly ? { excerptOnly: true } : {}),
        };
        batchPages.push(page);
        sections.push(formatExtractedPage({
          url: page.finalUrl ?? page.url,
          body: page.text,
          ...(page.title ? { title: page.title } : {}),
          ...(page.date ? { date: page.date } : {}),
          ...(page.links?.length ? { links: page.links } : {}),
        }));
        continue;
      }

      if (statusType === "invalid_url") {
        invalidUrlCount += 1;
      }

      const siteStatus = numberValue(statusObj?.status_code) ?? numberValue(entry.status_code);
      let pageStatus: number | undefined;
      if (statusType === "blocked" || statusType === "bot_challenge") {
        pageStatus = siteStatus !== undefined && TERMINAL_SITE_STATUSES.has(siteStatus) ? siteStatus : 403;
      } else if (statusType === "crawl_failed" && siteStatus !== undefined && TERMINAL_SITE_STATUSES.has(siteStatus)) {
        pageStatus = siteStatus;
      }

      const detail = redact(
        stringValue(statusObj?.message) ?? stringValue(statusObj?.error) ?? "",
      ).slice(0, 300);
      const errParts = [
        statusType,
        siteStatus !== undefined ? `(HTTP ${siteStatus})` : "",
        detail ? `: ${detail}` : "",
      ].filter(Boolean);
      batchErrors.push({
        url: requestedUrl,
        error: errParts.join(" ").replace(" :", ":"),
        ...(pageStatus !== undefined ? { status: pageStatus } : {}),
      });
    }

    // Backfill any requested URL omitted by upstream (no terminal status so failover retries it).
    const accountedUrls = new Set<string>([
      ...batchPages.map((p) => p.url),
      ...batchErrors.map((e) => e.url),
    ]);
    for (const reqUrl of urls) {
      if (!accountedUrls.has(reqUrl)) {
        batchErrors.push({
          url: reqUrl,
          error: "perplexity_context omitted target page from response",
        });
      }
    }

    if (!batchPages.length) {
      if (batchErrors.length > 0 && invalidUrlCount === batchErrors.length) {
        throw new InvalidRequestError(`perplexity_context rejected invalid URL: ${batchErrors[0]!.error}`);
      }
      const first = batchErrors[0]!;
      const sharedStatus = batchErrors.length === 1
        ? first.status
        : batchErrors.every((e) => e.status !== undefined && e.status === first.status)
          ? first.status
          : undefined;
      throw new TargetPageError(`perplexity_context failed: ${first.error}`, sharedStatus, batchErrors);
    }

    const requestId = stringValue(data.request_id);
    return {
      text: sections.join("\n\n---\n\n"),
      batchPages,
      batchErrors,
      ...(Object.keys(htmlByUrl).length && effectiveFormats.includes("html") ? { htmlByUrl } : {}),
      ...(hasNotModified ? { notModified: true } : {}),
      ...(requestId ? { requestId } : {}),
      ...(data.usage !== undefined ? { usage: data.usage } : {}),
    };
  }
}
