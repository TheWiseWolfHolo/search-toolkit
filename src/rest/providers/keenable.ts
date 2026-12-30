import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  HttpError, InvalidRequestError, PlanLimitError, ProviderFaultError, TargetPageError,
} from "../../errors.js";
import { redact } from "../../provenance.js";
import type {
  KeyTier, NormalizedFetchPage, NormalizedFetchPageError, ProviderConfig, QuotaReportScope, SearchItem,
} from "../../types.js";
import {
  cleanDomains, collectValidatedUrls, formatExtractedLink, MAX_FETCH_URL_LENGTH,
  parseRateLimitResetMs, READ_ONLY_OPEN, searchTool, timeoutOf, validateFetchTargetUrl,
  type RestAdapter, type RestAdapterContext,
} from "../base.js";
import { createRequestedUrlMatcher, finalizeBatchFetch } from "../batch-fetch.js";
import { postProviderJson, resolveProviderEndpoint } from "../http.js";
import {
  arrayArg, intArg, normalizeItem, numberValue, objectRecord, optionalIntArg, pickDate, stringArg, stringValue,
} from "../normalize.js";
import { collectWarnings, requireNonBlankQuery, validateRfc3339 } from "../schema.js";

const KEENABLE_ROOT = "https://api.keenable.ai";
const KEENABLE_SUFFIXES = [
  "/v1/time-machine/versions", "/v1/time-machine/search", "/v1/time-machine/fetch",
  "/v1/search/public", "/v1/fetch/public", "/v1/search", "/v1/fetch", "/v1/billing", "/v1",
] as const;
const KEENABLE_APP_TITLE = "Search Toolkit";
const KEENABLE_FREE_ALLOWANCE_USD = 400;
const KEENABLE_USD_PER_CREDIT = 0.004;
const SEARCH_MAX_RESULTS = 50;
const KEYED_FETCH_MAX_URLS = 20;
const KEYLESS_FETCH_MAX_URLS = 10;
const TIME_MACHINE_FETCH_MAX_URLS = 20;
const EXCLUDE_DOMAINS_MAX_SENT = 2_000;
const EXCLUDE_DOMAINS_MAX_DISTINCT = 1_000;
const EXCLUDE_DOMAIN_MAX_BYTES = 2_048;
const SCHEMA_MAX_JSON_CHARS = 20_000;

const SEARCH_MODES = new Set(["pro", "realtime"]);
const MODERATION_LEVELS = new Set(["moderate", "strict"]);
const COLLAPSE_INTERVALS = new Set(["none", "hour", "day", "week", "month", "year"]);

const PLAN_LIMIT_CODES = new Set([
  "time_machine_not_enabled", "monitors_not_enabled", "mode_requires_api_key",
  "zdr_header_not_enabled", "feedback_zdr_unsupported", "monitor_limit_reached",
  "admin_required", "forbidden", "public_domain_requires_api_key",
]);

const TARGET_ERROR_CODES = new Set([
  "target_blocked", "target_paywalled", "page_not_found", "target_rate_limited",
  "content_not_extracted", "target_wrong_page", "target_http_error",
  "target_unreachable", "target_timeout", "not_stored", "version_not_found",
]);

interface ParsedKeenableError {
  type?: string;
  code?: string;
  message?: string;
  retryable?: boolean;
  retryAfterSeconds?: number;
  limitScope?: string;
  limitResetsAt?: string;
}

function sanitizeHeaderValue(value: string, maxLength: number): string {
  return value.replace(/[\r\n]+/g, " ").trim().slice(0, maxLength);
}

/** Validate and normalize Keenable `exclude_domains` entries (bare hosts or public suffixes only). */
function normalizeExcludeDomains(entries: readonly string[]): string[] {
  if (entries.length > EXCLUDE_DOMAINS_MAX_SENT) {
    throw new InvalidRequestError(`keenable_search excludeDomains accepts at most ${EXCLUDE_DOMAINS_MAX_SENT} entries`);
  }
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const raw of entries) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^https?:\/\//i.test(trimmed)) {
      throw new InvalidRequestError(`keenable_search excludeDomains rejects non-http(s) scheme: ${trimmed}`);
    }
    const stripped = trimmed.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
    if (!stripped || /[/\\?#@\s]/.test(stripped)) {
      throw new InvalidRequestError(`keenable_search excludeDomains accepts bare hosts or public suffixes only: ${trimmed}`);
    }
    if (Buffer.byteLength(stripped, "utf8") > EXCLUDE_DOMAIN_MAX_BYTES) {
      throw new InvalidRequestError(`keenable_search excludeDomains entry exceeds ${EXCLUDE_DOMAIN_MAX_BYTES} bytes`);
    }
    const normalized = stripped.toLowerCase();
    if (!seen.has(normalized)) {
      seen.add(normalized);
      cleaned.push(normalized);
    }
  }
  if (cleaned.length > EXCLUDE_DOMAINS_MAX_DISTINCT) {
    throw new InvalidRequestError(`keenable_search excludeDomains accepts at most ${EXCLUDE_DOMAINS_MAX_DISTINCT} distinct hosts`);
  }
  return cleaned;
}

function parseKeenableErrorBody(parsed?: Record<string, unknown>): ParsedKeenableError {
  if (!parsed) return {};
  const nested = parsed.error && typeof parsed.error === "object" && !Array.isArray(parsed.error)
    ? parsed.error as Record<string, unknown>
    : undefined;
  const src = nested ?? parsed;
  const limitObj = objectRecord(src.limit ?? parsed.limit);
  const type = stringValue(src.type) ?? stringValue(parsed.type);
  const code = stringValue(src.code) ?? stringValue(parsed.code);
  const message = stringValue(src.message)
    ?? stringValue(parsed.message)
    ?? (typeof parsed.error === "string" && parsed.error.trim() ? parsed.error.trim() : undefined);
  const retryable = typeof src.retryable === "boolean" ? src.retryable
    : typeof parsed.retryable === "boolean" ? parsed.retryable : undefined;
  const retryAfterSeconds = numberValue(src.retry_after_seconds) ?? numberValue(src.retryAfter)
    ?? numberValue(parsed.retry_after_seconds) ?? numberValue(parsed.retryAfter);
  const limitScope = stringValue(limitObj.scope)?.toLowerCase();
  const limitResetsAt = stringValue(limitObj.resets_at);
  return {
    ...(type ? { type: type.toLowerCase() } : {}),
    ...(code ? { code: code.toLowerCase() } : {}),
    ...(message ? { message } : {}),
    ...(retryable !== undefined ? { retryable } : {}),
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    ...(limitScope ? { limitScope } : {}),
    ...(limitResetsAt ? { limitResetsAt } : {}),
  };
}

function targetPageStatusForCode(code: string | undefined): number | undefined {
  if (code === "page_not_found") return 404;
  if (code === "target_blocked" || code === "target_paywalled") return 403;
  if (code === "target_rate_limited") return 429;
  return undefined;
}

function classifyKeenableHttpError(
  status: number,
  text: string,
  headers: Headers,
  parsedJson?: Record<string, unknown>,
  requestedUrls?: readonly string[],
): Error {
  const parsed = parseKeenableErrorBody(parsedJson);
  const headerRetryMs = parseRateLimitResetMs(headers);
  const bodyRetryMs = parsed.retryAfterSeconds !== undefined && parsed.retryAfterSeconds >= 0
    ? Math.round(parsed.retryAfterSeconds * 1000)
    : parsed.limitResetsAt && Number.isFinite(Date.parse(parsed.limitResetsAt))
      ? Math.max(0, Date.parse(parsed.limitResetsAt) - Date.now())
      : undefined;
  const retryAfterMs = headerRetryMs ?? bodyRetryMs;
  const safeDetail = redact(parsed.message ?? text).slice(0, 500);
  const msg = `Keenable ${parsed.code ? `HTTP ${status} (${parsed.code})` : `HTTP ${status}`}: ${safeDetail}`;
  const { code, type } = parsed;

  if (code === "credentials_forbidden" || type === "authentication_error" || status === 401) return new HttpError(msg, 401);
  if (status === 451) return new HttpError(msg, 451);

  if (status === 402 || code === "insufficient_credits" || code === "insufficient_balance" || type === "billing_error") {
    return new ProviderFaultError(msg, {
      scope: "key",
      acceptance: "not_accepted",
      status: 402,
      keyFault: "exhausted",
      stopProviderFailover: false,
      accountScoped: true,
    });
  }

  if (type === "target_error" || (code !== undefined && TARGET_ERROR_CODES.has(code))) {
    const pageStatus = targetPageStatusForCode(code);
    const pageErrors: NormalizedFetchPageError[] | undefined = requestedUrls?.length
      ? requestedUrls.map((url) => ({
          url,
          error: code ? `${code}: ${safeDetail}` : safeDetail,
          ...(pageStatus !== undefined ? { status: pageStatus } : {}),
        }))
      : undefined;
    return new TargetPageError(msg, pageStatus, pageErrors);
  }

  if ((code !== undefined && PLAN_LIMIT_CODES.has(code)) || type === "permission_error") return new PlanLimitError(msg);
  if (code === "search_failed_upstream" || (type === "api_error" && parsed.retryable === true)) {
    return new HttpError(msg, status >= 500 ? status : 502, retryAfterMs);
  }
  if (code === "private_url_not_allowed" || type === "invalid_request_error") return new InvalidRequestError(msg);

  if ((status === 429 || type === "rate_limit_error") && parsed.limitScope === "organization") {
    return new ProviderFaultError(msg, {
      scope: "workspace",
      acceptance: "not_accepted",
      status: 429,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      stopProviderFailover: false,
      benchScope: "account",
    });
  }
  return new HttpError(msg, status, retryAfterMs);
}

function parseNumericField(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const num = Number(value.trim());
    if (Number.isFinite(num)) return num;
  }
  return undefined;
}

function extractBalanceAmount(usageRaw: unknown): number | undefined {
  const usage = objectRecord(usageRaw);
  const balance = objectRecord(usage.balance);
  const available = objectRecord(balance.available);
  const direct = parseNumericField(balance.amount)
    ?? parseNumericField(balance.amount_decimal)
    ?? parseNumericField(available.amount)
    ?? parseNumericField(available.amount_decimal);
  if (direct !== undefined) return direct;
  const creditsRemaining = parseNumericField(usage.credits_remaining);
  return creditsRemaining !== undefined ? Number((creditsRemaining * KEENABLE_USD_PER_CREDIT).toFixed(6)) : undefined;
}

function resolveSlotTier(config: ProviderConfig, apiKey: string, slot?: number): KeyTier | undefined {
  const idx = slot !== undefined && slot >= 0 && slot < config.keys.length
    ? slot
    : apiKey ? config.keys.indexOf(apiKey) : -1;
  return (idx >= 0 ? config.keyMeta?.[idx]?.tier : undefined) ?? config.defaultTier;
}

function pickLastValidUsage(data: Record<string, unknown>): unknown {
  const rows = Array.isArray(data.results) ? data.results : [];
  let lastRowUsage: unknown;
  for (const raw of rows) {
    const u = objectRecord(raw).usage;
    if (u !== undefined && u !== null && extractBalanceAmount(u) !== undefined) {
      lastRowUsage = u;
    }
  }
  if (data.usage !== undefined && data.usage !== null && extractBalanceAmount(data.usage) !== undefined) {
    return data.usage;
  }
  return lastRowUsage ?? data.usage;
}

function reportPassiveUsage(
  usageRaw: unknown,
  apiKey: string,
  config: ProviderConfig,
  context: RestAdapterContext | undefined,
  keyless: boolean,
): void {
  if (keyless || !context) return;
  const remaining = extractBalanceAmount(usageRaw);
  if (remaining === undefined || !Number.isFinite(remaining)) return;

  const usage = objectRecord(usageRaw);
  const balance = objectRecord(usage.balance);
  const rawPlanLimit = parseNumericField(usage.plan_limit)
    ?? parseNumericField(balance.plan_limit)
    ?? parseNumericField(balance.limit);
  const planLimit = rawPlanLimit !== undefined && rawPlanLimit > 0 ? rawPlanLimit : undefined;
  const rawResets = stringValue(usage.resets_at) ?? stringValue(usage.billing_period_end)
    ?? stringValue(balance.resets_at) ?? stringValue(balance.billing_period_end);
  const renewsAt = rawResets && Number.isFinite(Date.parse(rawResets)) ? Date.parse(rawResets) : undefined;
  const scope: QuotaReportScope = context.account ? "account" : "key";

  context.recordBalance?.({
    remaining,
    unit: "USD",
    ...(planLimit !== undefined ? { planLimit } : {}),
    ...(renewsAt !== undefined ? { resetsAt: renewsAt } : {}),
    scope,
  });

  // Align tier resolution with quota.ts: check slot-level keyMeta[slot].tier before falling back to config.defaultTier.
  const tier = resolveSlotTier(config, apiKey, context.slot);
  const capacity = planLimit ?? (tier === "free" ? KEENABLE_FREE_ALLOWANCE_USD : undefined);
  if (capacity !== undefined && remaining >= 0 && remaining <= capacity) {
    context.recordAllowance?.({
      remaining,
      capacity,
      ...(renewsAt !== undefined ? { renewsAt } : {}),
      unit: "USD",
      scope,
    });
  }
}

function formatImageEntry(entry: unknown): string {
  if (typeof entry === "string") return entry.trim() ? `- ${entry.trim()}` : "";
  if (!entry || typeof entry !== "object") return "";
  const record = entry as Record<string, unknown>;
  const href = stringValue(record.url)?.trim();
  if (!href) return "";
  const alt = stringValue(record.alt)?.trim();
  return alt ? `- ${alt}: ${href}` : `- ${href}`;
}

function formatKeenableCards(raw: unknown): string | undefined {
  if (!Array.isArray(raw) || !raw.length) return undefined;
  const blocks: string[] = [];
  for (const entry of raw.slice(0, 6)) {
    if (typeof entry === "string" && entry.trim()) {
      blocks.push(entry.trim());
      continue;
    }
    const card = objectRecord(entry);
    const heading = stringValue(card.title)?.trim() ?? stringValue(card.name)?.trim() ?? stringValue(card.type)?.trim();
    const body = stringValue(card.content)?.trim()
      ?? stringValue(card.summary)?.trim()
      ?? stringValue(card.description)?.trim()
      ?? stringValue(card.answer)?.trim()
      ?? stringValue(card.text)?.trim()
      ?? "";
    const url = stringValue(card.url)?.trim();
    const lines = [heading ? `[${heading}]` : "", body, url ? `Source: ${url}` : ""].filter(Boolean);
    if (lines.length) blocks.push(lines.join("\n"));
    else if (Object.keys(card).length) blocks.push(JSON.stringify(card));
  }
  return blocks.length ? blocks.join("\n\n") : undefined;
}

function finalizeKeenableFetch(
  data: Record<string, unknown>,
  requestedUrls: readonly string[],
  toolName: string,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  const rows = Array.isArray(data.results) ? data.results.map(objectRecord) : [];
  const matcher = createRequestedUrlMatcher(requestedUrls);
  const batchPages: NormalizedFetchPage[] = [];
  const batchErrors: NormalizedFetchPageError[] = [];
  const warnings = collectWarnings(data.warning, data.warnings);
  const claimed = new Set<string>();

  for (let index = 0; index < rows.length; index += 1) {
    const entry = rows[index]!;
    const rawUrl = stringValue(entry.url);
    let requestedUrl = matcher.match(rawUrl);
    if (!requestedUrl && rows.length === requestedUrls.length) {
      const byIndex = requestedUrls[index];
      if (byIndex && !claimed.has(byIndex)) requestedUrl = byIndex;
    }
    requestedUrl = requestedUrl ?? matcher.matchOrSingle(rawUrl) ?? rawUrl ?? "";
    if (requestedUrl) claimed.add(requestedUrl);

    const status = stringValue(entry.status)?.toLowerCase();
    if (status === "ok") {
      const title = stringValue(entry.title);
      const date = pickDate(entry, ["published_at", "published_date", "date", "acquired_at"], { resolveRelative: true });
      const rawContent = stringValue(entry.content)?.trim() ?? "";
      const structuredBlock = entry.structured !== undefined && entry.structured !== null
        ? JSON.stringify(entry.structured, null, 2)
        : "";
      const linkLines = Array.isArray(entry.links) ? entry.links.map(formatExtractedLink).filter(Boolean) : [];
      const imageLines = Array.isArray(entry.images) ? entry.images.map(formatImageEntry).filter(Boolean) : [];
      const bodyText = [
        rawContent,
        structuredBlock ? (rawContent ? `Structured:\n${structuredBlock}` : structuredBlock) : "",
        imageLines.length ? `Images:\n${imageLines.join("\n")}` : "",
      ].filter(Boolean).join("\n\n");

      const answerErr = objectRecord(entry.answer_error);
      const answerErrMsg = stringValue(answerErr.message) ?? stringValue(answerErr.code);
      if (answerErrMsg) warnings.push(`answer_error on ${requestedUrl}: ${redact(answerErrMsg).slice(0, 200)}`);

      if (!bodyText && !linkLines.length) {
        batchErrors.push({ url: requestedUrl, error: "content_not_extracted: Keenable returned empty content" });
        continue;
      }

      const finalUrl = rawUrl && rawUrl !== requestedUrl ? rawUrl : undefined;
      const truncated = entry.truncated === true;
      batchPages.push({
        url: requestedUrl,
        ...(finalUrl ? { finalUrl } : {}),
        ...(title ? { title } : {}),
        ...(date ? { date } : {}),
        text: bodyText,
        ...(linkLines.length ? { links: linkLines } : {}),
        ...(truncated ? { truncated: true } : {}),
        coverage: truncated ? "prefix" : "full",
      });
      continue;
    }

    const errStr = typeof entry.error === "string" && entry.error.trim() ? entry.error.trim() : undefined;
    const errObj = objectRecord(entry.error);
    const errCode = stringValue(errObj.code)?.toLowerCase() ?? (errStr ? undefined : status);
    const errDetail = redact(
      errStr
        ?? stringValue(errObj.message)
        ?? stringValue(errObj.error)
        ?? (status === "not_captured" ? "No archived snapshot captured before as_of" : status ?? "fetch failed"),
    ).slice(0, 400);
    const isInvalidUrl = errCode === "invalid_url" || errCode === "private_url_not_allowed";
    const isPlanErr = errCode !== undefined && PLAN_LIMIT_CODES.has(errCode);
    const pageStatus = targetPageStatusForCode(errCode);

    batchErrors.push({
      url: requestedUrl,
      error: errCode ? `${errCode}: ${errDetail}` : errDetail,
      ...(pageStatus !== undefined ? { status: pageStatus } : {}),
      ...(isInvalidUrl ? { scope: "request" as const, code: "invalid_url", terminal: true } : {}),
      ...(isPlanErr ? { code: "plan_limit" } : {}),
    });
  }

  return finalizeBatchFetch({
    label: toolName,
    requestedUrls,
    pages: batchPages,
    errors: batchErrors,
    warnings,
    extra,
  });
}

export class KeenableAdapter implements RestAdapter {
  tools(): Tool[] {
    return [
      searchTool(
        "keenable_search",
        "Keenable Search",
        "Search the web through Keenable's Search API (keyed or keyless). Supports pro and realtime modes, single-site and exclude-domain filters, date windows, point-in-time query cutoff, and objective reranking.",
        {
          limit: { type: "integer", minimum: 1, maximum: SEARCH_MAX_RESULTS, default: 10, description: "Max results (1-50)" },
          mode: { type: "string", enum: ["pro", "realtime"], default: "pro", description: "pro (default indexed + neural search) or realtime (fresher retrieval; keyed)" },
          site: { type: "string", minLength: 1, description: "Restrict search to one domain or domain/path prefix (e.g. github.com/microsoft)" },
          excludeDomains: {
            type: "array",
            maxItems: EXCLUDE_DOMAINS_MAX_SENT,
            items: { type: "string", minLength: 1, maxLength: EXCLUDE_DOMAIN_MAX_BYTES },
            description: "Up to 1,000 distinct excluded hostnames or public suffixes (.gov, .co.uk); paths are rejected",
          },
          publishedAfter: { type: "string", minLength: 1, description: "Published on/after YYYY-MM-DD, ISO 8601, or relative duration (e.g. 7d, 1mo)" },
          publishedBefore: { type: "string", minLength: 1, description: "Published on/before YYYY-MM-DD, ISO 8601, or relative duration" },
          acquiredAfter: { type: "string", minLength: 1, description: "Crawled/acquired on/after YYYY-MM-DD, ISO 8601, or relative duration" },
          acquiredBefore: { type: "string", minLength: 1, description: "Crawled/acquired on/before YYYY-MM-DD, ISO 8601, or relative duration" },
          queryTime: { type: "string", minLength: 1, description: "Point-in-time index cutoff (acquired <= queryTime)" },
          snippetMaxLength: { type: "integer", minimum: 180, maximum: 10_000, description: "Max snippet length in characters (180-10000)" },
          disableCards: { type: "boolean", description: "Disable generated Keenable summary cards and backfill normal web results" },
          moderation: { type: "string", enum: ["moderate", "strict"], description: "Content moderation level (moderate or strict)" },
          objective: { type: "string", minLength: 1, maxLength: 1_000, description: "Natural-language reranking objective (<=1000 Unicode code points, free)" },
          sessionId: { type: "string", maxLength: 128 },
          clientModel: { type: "string", maxLength: 100 },
        },
      ),
      {
        name: "keenable_fetch",
        title: "Keenable Fetch",
        description: "Fetch and extract clean Markdown, LLM-prompted answers, JSON-schema structured output, links, or images from 1-20 public URLs (1-10 in keyless mode) via Keenable POST /v1/fetch.",
        inputSchema: {
          type: "object",
          properties: {
            url: { type: "string", minLength: 1, maxLength: MAX_FETCH_URL_LENGTH, description: "Single public http(s) URL to fetch" },
            urls: {
              type: "array",
              minItems: 1,
              maxItems: KEYED_FETCH_MAX_URLS,
              items: { type: "string", minLength: 1, maxLength: MAX_FETCH_URL_LENGTH },
              description: "Up to 20 public http(s) URLs keyed (max 10 keyless)",
            },
            maxChars: { type: "integer", minimum: 1, description: "Max content length in Unicode code points (default 50000)" },
            prompt: { type: "string", minLength: 1, maxLength: 2_000, description: "Extract an LLM answer instead of raw Markdown (1-2000 chars, no extra cost)" },
            schema: { type: "object", description: 'JSON Schema (root type "object", <=20000 chars compact JSON) for structured extraction' },
            links: { type: "integer", minimum: 1, maximum: 1_000, description: "Max extracted links per page (1-1000)" },
            images: { type: "integer", minimum: 0, maximum: 25, description: "Max extracted images per page (0-25)" },
            maxAgeHours: { type: "number", minimum: -1, maximum: 720, description: "Cache freshness (-1 stored-only, 0 live, 0..720 max age in hours)" },
            clientModel: { type: "string", maxLength: 100 },
            sessionId: { type: "string", maxLength: 128, description: "Optional session grouping ID sent via X-Keenable-Session-Id header" },
          },
          additionalProperties: false,
        },
        annotations: READ_ONLY_OPEN,
      },
      searchTool(
        "keenable_time_machine_search",
        "Keenable Time Machine Search",
        "Search historical web index snapshots as of an RFC 3339 timestamp (requires a Keenable API key with Time Machine enabled).",
        {
          limit: { type: "integer", minimum: 1, maximum: SEARCH_MAX_RESULTS, default: 10, description: "Max results (1-50)" },
          asOf: { type: "string", format: "date-time", description: "RFC 3339 snapshot cutoff with timezone offset" },
          includeDomains: { type: "array", minItems: 1, maxItems: 1, items: { type: "string", minLength: 1 }, description: "Optional single domain filter" },
          publishedAfter: { type: "string", format: "date-time", description: "RFC 3339 publication lower bound with timezone offset" },
          publishedBefore: { type: "string", format: "date-time", description: "RFC 3339 publication upper bound with timezone offset" },
          snippetMaxLength: { type: "integer", minimum: 180, maximum: 10_000 },
          sessionId: { type: "string", maxLength: 128 },
        },
      ),
      {
        name: "keenable_time_machine_fetch",
        title: "Keenable Time Machine Fetch",
        description: "Read stored historical snapshots of 1-20 public URLs as of an RFC 3339 timestamp (requires a Keenable API key with Time Machine enabled).",
        inputSchema: {
          type: "object",
          properties: {
            url: { type: "string", minLength: 1, maxLength: MAX_FETCH_URL_LENGTH, description: "Single public http(s) URL" },
            urls: { type: "array", minItems: 1, maxItems: TIME_MACHINE_FETCH_MAX_URLS, items: { type: "string", minLength: 1, maxLength: MAX_FETCH_URL_LENGTH } },
            asOf: { type: "string", format: "date-time", description: "RFC 3339 snapshot cutoff with timezone offset" },
            maxChars: { type: "integer", minimum: 1, description: "Max content length in Unicode code points (default 50000)" },
            sessionId: { type: "string", maxLength: 128 },
          },
          additionalProperties: false,
        },
        annotations: READ_ONLY_OPEN,
      },
      {
        name: "keenable_time_machine_versions",
        title: "Keenable Time Machine Versions",
        description: "List archived capture timestamps available in Keenable Time Machine for one public URL ($0; requires a Keenable API key with Time Machine enabled).",
        inputSchema: {
          type: "object",
          properties: {
            url: { type: "string", minLength: 1, maxLength: MAX_FETCH_URL_LENGTH, description: "Single public http(s) URL" },
            from: { type: "string", format: "date-time", description: "RFC 3339 lower bound with timezone offset" },
            to: { type: "string", format: "date-time", description: "RFC 3339 upper bound with timezone offset" },
            collapse: { type: "string", enum: ["none", "hour", "day", "week", "month", "year"], default: "none" },
            maxVersions: { type: "integer", minimum: 1, maximum: 1_000, default: 100, description: "Max version timestamps per page (1-1000)" },
            cursor: { type: "string", minLength: 1, description: "Pagination cursor from a previous versions response" },
            sessionId: { type: "string", maxLength: 128 },
          },
          required: ["url"],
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
    const apiKey = key.trim();
    const keyless = apiKey.length === 0;
    switch (tool) {
      case "keenable_search": return this.callSearch(args, apiKey, keyless, config, context);
      case "keenable_fetch": return this.callFetch(args, apiKey, keyless, config, context);
      case "keenable_time_machine_search": return this.callTimeMachineSearch(args, apiKey, keyless, config, context);
      case "keenable_time_machine_fetch": return this.callTimeMachineFetch(args, apiKey, keyless, config, context);
      case "keenable_time_machine_versions": return this.callTimeMachineVersions(args, apiKey, keyless, config, context);
      default:
        throw new InvalidRequestError(`Unknown Keenable tool: ${tool}`);
    }
  }

  private postKeenable(
    path: string,
    body: Record<string, unknown>,
    apiKey: string,
    keyless: boolean,
    config: ProviderConfig,
    context: RestAdapterContext | undefined,
    options: {
      defaultTimeoutMs: number;
      extraHeaders?: Record<string, string>;
      requestedUrls?: readonly string[];
      guardKeyedNetworkDrop?: boolean;
    },
  ): Promise<Record<string, unknown>> {
    const url = resolveProviderEndpoint(config, KEENABLE_ROOT, path, KEENABLE_SUFFIXES);
    const headers: Record<string, string> = {
      ...(keyless ? { "X-Keenable-Title": KEENABLE_APP_TITLE } : { "X-API-Key": apiKey }),
      ...(options.extraHeaders ?? {}),
    };
    return postProviderJson(url, headers, body, {
      timeoutMs: timeoutOf(config, options.defaultTimeoutMs),
      signal: context?.signal,
      providerLabel: "Keenable",
      guardNetworkDropAsUnknownAcceptance: options.guardKeyedNetworkDrop === true && !keyless,
      classifyHttpError: ({ status, rawText, headers: resHeaders, parsed }) =>
        classifyKeenableHttpError(status, rawText, resHeaders, parsed, options.requestedUrls),
    });
  }

  private async callSearch(
    args: Record<string, unknown>,
    apiKey: string,
    keyless: boolean,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const query = requireNonBlankQuery(args, "query", "keenable_search");
    const limit = intArg(args, "limit", 10, 1, SEARCH_MAX_RESULTS);
    const mode = stringArg(args, "mode", "pro").trim().toLowerCase() || "pro";
    if (!SEARCH_MODES.has(mode)) throw new InvalidRequestError(`keenable_search mode must be "pro" or "realtime", got "${mode}"`);
    if (keyless && mode === "realtime") throw new PlanLimitError("Keenable realtime mode requires an API key");

    const body: Record<string, unknown> = { query, mode, max_results: limit };
    const rawSite = stringArg(args, "site").trim();
    if (rawSite) {
      const cleanedSite = cleanDomains([rawSite])[0];
      if (cleanedSite) body.site = cleanedSite;
    }
    const excludeDomains = arrayArg(args, "excludeDomains");
    if (excludeDomains.length) {
      const cleaned = normalizeExcludeDomains(excludeDomains);
      if (cleaned.length) body.exclude_domains = cleaned;
    }
    for (const [source, target] of [
      ["publishedAfter", "published_after"], ["publishedBefore", "published_before"],
      ["acquiredAfter", "acquired_after"], ["acquiredBefore", "acquired_before"], ["queryTime", "query_time"],
    ] as const) {
      const value = stringArg(args, source).trim();
      if (value) body[target] = value;
    }
    const snippetMaxLength = optionalIntArg(args, "snippetMaxLength", 180, 10_000);
    if (snippetMaxLength !== undefined) body.snippet_max_length = snippetMaxLength;
    if (typeof args.disableCards === "boolean") body.disable_cards = args.disableCards;

    const moderation = stringArg(args, "moderation").trim().toLowerCase();
    if (moderation) {
      if (!MODERATION_LEVELS.has(moderation)) throw new InvalidRequestError(`keenable_search moderation must be "moderate" or "strict", got "${moderation}"`);
      body.moderation = moderation;
    }
    if (args.objective !== undefined) {
      const objective = stringArg(args, "objective").trim();
      if (objective) {
        if (Array.from(objective).length > 1_000) throw new InvalidRequestError("keenable_search objective must be at most 1000 Unicode code points");
        body.objective = objective;
      }
    }
    const sessionId = stringArg(args, "sessionId").trim();
    if (sessionId) body.session_id = sessionId.slice(0, 128);
    const clientModel = stringArg(args, "clientModel").trim();
    if (clientModel) body.client_model = clientModel.slice(0, 100);

    const data = await this.postKeenable(keyless ? "/v1/search/public" : "/v1/search", body, apiKey, keyless, config, context, {
      defaultTimeoutMs: 30_000,
    });
    reportPassiveUsage(data.usage, apiKey, config, context, keyless);

    const rows = Array.isArray(data.results) ? data.results.slice(0, limit) : [];
    const items: SearchItem[] = rows.map((row) => normalizeItem(row, { dateKeys: ["published_at", "date"], resolveRelative: true }));
    const warnings = collectWarnings(data.warning, data.warnings);
    const cards = Array.isArray(data.cards) && data.cards.length ? data.cards : undefined;
    const formattedCards = cards ? formatKeenableCards(cards) : undefined;
    const searchId = stringValue(data.id);
    const responseMode = stringValue(data.mode);

    return {
      items,
      ...(cards ? { cards } : {}),
      ...(formattedCards ? { output: formattedCards } : {}),
      ...(searchId ? { searchId } : {}),
      ...(responseMode ? { mode: responseMode } : {}),
      ...(warnings.length ? { warnings } : {}),
      ...(data.usage !== undefined ? { usage: data.usage } : {}),
    };
  }

  private async callFetch(
    args: Record<string, unknown>,
    apiKey: string,
    keyless: boolean,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const maxUrls = keyless ? KEYLESS_FETCH_MAX_URLS : KEYED_FETCH_MAX_URLS;
    const urls = collectValidatedUrls(args, "keenable_fetch", maxUrls, {
      strictLimit: true,
      ...(keyless ? { limitDetail: "in keyless mode" } : {}),
    });
    const body: Record<string, unknown> = { urls };

    const contentOpts: Record<string, unknown> = {};
    if (args.maxChars !== undefined) {
      const maxChars = numberValue(args.maxChars);
      if (maxChars === undefined || !Number.isInteger(maxChars) || maxChars < 1) {
        throw new InvalidRequestError("keenable_fetch maxChars must be an integer >= 1");
      }
      contentOpts.max_chars = maxChars;
    }
    if (args.prompt !== undefined) {
      if (typeof args.prompt !== "string") throw new InvalidRequestError("keenable_fetch prompt must be a non-empty string (1-2000 chars)");
      const prompt = args.prompt.trim();
      const length = Array.from(prompt).length;
      if (length < 1 || length > 2_000) throw new InvalidRequestError("keenable_fetch prompt must be 1 to 2000 characters");
      contentOpts.prompt = prompt;
    }
    if (args.schema !== undefined) {
      if (!args.schema || typeof args.schema !== "object" || Array.isArray(args.schema)) {
        throw new InvalidRequestError("keenable_fetch schema must be a JSON Schema object");
      }
      const schemaObj = args.schema as Record<string, unknown>;
      if (schemaObj.type !== "object") throw new InvalidRequestError('keenable_fetch schema must have root type "object"');
      if (JSON.stringify(schemaObj).length > SCHEMA_MAX_JSON_CHARS) {
        throw new InvalidRequestError(`keenable_fetch schema exceeds ${SCHEMA_MAX_JSON_CHARS}-character JSON limit`);
      }
      contentOpts.schema = schemaObj;
    }
    if (args.links !== undefined) {
      const links = numberValue(args.links);
      if (links === undefined || !Number.isInteger(links) || links < 1 || links > 1_000) {
        throw new InvalidRequestError("keenable_fetch links must be an integer between 1 and 1000");
      }
      contentOpts.links = links;
    }
    if (args.images !== undefined) {
      const images = numberValue(args.images);
      if (images === undefined || !Number.isInteger(images) || images < 0 || images > 25) {
        throw new InvalidRequestError("keenable_fetch images must be an integer between 0 and 25");
      }
      contentOpts.images = images;
    }
    if (Object.keys(contentOpts).length) body.content = contentOpts;

    if (args.maxAgeHours !== undefined) {
      const maxAgeHours = numberValue(args.maxAgeHours);
      if (maxAgeHours === undefined || !(maxAgeHours === -1 || (maxAgeHours >= 0 && maxAgeHours <= 720))) {
        throw new InvalidRequestError("keenable_fetch maxAgeHours must be -1 (stored-only) or between 0 and 720");
      }
      body.retrieval = { max_age_hours: maxAgeHours };
    }
    const clientModel = stringArg(args, "clientModel").trim();
    if (clientModel) body.client_model = clientModel.slice(0, 100);
    const sessionId = stringArg(args, "sessionId").trim();
    const extraHeaders = sessionId ? { "X-Keenable-Session-Id": sanitizeHeaderValue(sessionId, 128) } : undefined;

    const data = await this.postKeenable(keyless ? "/v1/fetch/public" : "/v1/fetch", body, apiKey, keyless, config, context, {
      defaultTimeoutMs: 60_000,
      ...(extraHeaders ? { extraHeaders } : {}),
      requestedUrls: urls,
      guardKeyedNetworkDrop: true,
    });

    const usageForBalance = pickLastValidUsage(data);
    reportPassiveUsage(usageForBalance, apiKey, config, context, keyless);

    const fetchId = stringValue(data.id);
    return finalizeKeenableFetch(data, urls, "keenable_fetch", {
      ...(fetchId ? { fetchId } : {}),
      ...(usageForBalance !== undefined ? { usage: usageForBalance } : {}),
    });
  }

  private async callTimeMachineSearch(
    args: Record<string, unknown>,
    apiKey: string,
    keyless: boolean,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    if (keyless) throw new PlanLimitError("Keenable Time Machine requires an API key");
    const query = requireNonBlankQuery(args, "query", "keenable_time_machine_search");
    const limit = intArg(args, "limit", 10, 1, SEARCH_MAX_RESULTS);
    const body: Record<string, unknown> = { query, max_results: limit };

    for (const [source, target] of [
      ["asOf", "as_of"], ["publishedAfter", "published_after"], ["publishedBefore", "published_before"],
    ] as const) {
      const value = stringArg(args, source).trim();
      if (value) body[target] = validateRfc3339(value, `Keenable ${source}`);
    }
    const includeDomains = cleanDomains(arrayArg(args, "includeDomains"));
    if (includeDomains.length > 1) throw new InvalidRequestError("keenable_time_machine_search currently supports at most 1 domain in includeDomains");
    if (includeDomains.length === 1) body.include_domains = includeDomains;

    const snippetMaxLength = optionalIntArg(args, "snippetMaxLength", 180, 10_000);
    if (snippetMaxLength !== undefined) body.snippet_max_length = snippetMaxLength;
    const sessionId = stringArg(args, "sessionId").trim();
    if (sessionId) body.session_id = sessionId.slice(0, 128);

    const data = await this.postKeenable("/v1/time-machine/search", body, apiKey, false, config, context, {
      defaultTimeoutMs: 30_000,
    });
    reportPassiveUsage(data.usage, apiKey, config, context, false);

    const rows = Array.isArray(data.results) ? data.results.slice(0, limit) : [];
    const items: SearchItem[] = rows.map((row) => normalizeItem(row, { dateKeys: ["published_at", "acquired_at", "date"], resolveRelative: true }));
    const warnings = collectWarnings(data.warning, data.warnings);
    const searchId = stringValue(data.id);
    const asOf = stringValue(data.as_of);

    return {
      items,
      ...(asOf ? { asOf } : {}),
      ...(searchId ? { searchId } : {}),
      ...(warnings.length ? { warnings } : {}),
      ...(data.usage !== undefined ? { usage: data.usage } : {}),
    };
  }

  private async callTimeMachineFetch(
    args: Record<string, unknown>,
    apiKey: string,
    keyless: boolean,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    if (keyless) throw new PlanLimitError("Keenable Time Machine requires an API key");
    const urls = collectValidatedUrls(args, "keenable_time_machine_fetch", TIME_MACHINE_FETCH_MAX_URLS, { strictLimit: true });
    const body: Record<string, unknown> = { urls };
    const asOf = stringArg(args, "asOf").trim();
    if (asOf) body.as_of = validateRfc3339(asOf, "Keenable asOf");
    if (args.maxChars !== undefined) {
      const maxChars = numberValue(args.maxChars);
      if (maxChars === undefined || !Number.isInteger(maxChars) || maxChars < 1) {
        throw new InvalidRequestError("keenable_time_machine_fetch maxChars must be an integer >= 1");
      }
      body.content = { max_chars: maxChars };
    }
    const sessionId = stringArg(args, "sessionId").trim();
    if (sessionId) body.session_id = sessionId.slice(0, 128);

    const data = await this.postKeenable("/v1/time-machine/fetch", body, apiKey, false, config, context, {
      defaultTimeoutMs: 60_000,
      requestedUrls: urls,
      guardKeyedNetworkDrop: true,
    });
    const usageForBalance = pickLastValidUsage(data);
    reportPassiveUsage(usageForBalance, apiKey, config, context, false);

    const fetchId = stringValue(data.id);
    const responseAsOf = stringValue(data.as_of);
    return finalizeKeenableFetch(data, urls, "keenable_time_machine_fetch", {
      ...(responseAsOf ? { asOf: responseAsOf } : {}),
      ...(fetchId ? { fetchId } : {}),
      ...(usageForBalance !== undefined ? { usage: usageForBalance } : {}),
    });
  }

  private async callTimeMachineVersions(
    args: Record<string, unknown>,
    apiKey: string,
    keyless: boolean,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    if (keyless) throw new PlanLimitError("Keenable Time Machine requires an API key");
    const rawUrl = stringArg(args, "url").trim();
    if (!rawUrl) throw new InvalidRequestError("keenable_time_machine_versions requires url");
    validateFetchTargetUrl(rawUrl, "keenable_time_machine_versions");

    const body: Record<string, unknown> = { url: rawUrl };
    const from = stringArg(args, "from").trim();
    if (from) body.from = validateRfc3339(from, "Keenable from");
    const to = stringArg(args, "to").trim();
    if (to) body.to = validateRfc3339(to, "Keenable to");

    const collapse = stringArg(args, "collapse").trim().toLowerCase();
    if (collapse) {
      if (!COLLAPSE_INTERVALS.has(collapse)) {
        throw new InvalidRequestError("keenable_time_machine_versions collapse must be one of none, hour, day, week, month, year");
      }
      body.collapse = collapse;
    }
    const maxVersions = optionalIntArg(args, "maxVersions", 1, 1_000);
    if (maxVersions !== undefined) body.limit = maxVersions;
    const cursor = stringArg(args, "cursor").trim();
    if (cursor) body.cursor = cursor;
    const sessionId = stringArg(args, "sessionId").trim();
    if (sessionId) body.session_id = sessionId.slice(0, 128);

    const data = await this.postKeenable("/v1/time-machine/versions", body, apiKey, false, config, context, {
      defaultTimeoutMs: 30_000,
    });
    reportPassiveUsage(data.usage, apiKey, config, context, false);

    const versions = Array.isArray(data.versions)
      ? data.versions.map((row) => stringValue(objectRecord(row).acquired_at)).filter((ts): ts is string => Boolean(ts))
      : [];
    const resolvedUrl = stringValue(data.url) ?? rawUrl;
    const hasMore = data.has_more === true;
    const nextCursor = stringValue(data.next_cursor) ?? null;

    return {
      text: [
        `Time Machine versions for ${resolvedUrl} (${versions.length}${hasMore ? "+" : ""})`,
        ...(versions.length ? versions.map((ts) => `- ${ts}`) : ["No archived snapshots found."]),
        ...(hasMore && nextCursor ? [`Next cursor: ${nextCursor}`] : []),
      ].join("\n"),
      url: resolvedUrl,
      versions,
      hasMore,
      nextCursor,
      ...(data.usage !== undefined ? { usage: data.usage } : {}),
    };
  }
}
