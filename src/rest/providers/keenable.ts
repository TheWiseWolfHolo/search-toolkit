import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  abortError, HttpError, InvalidRequestError, isAbortError, PlanLimitError, ProviderFaultError, TargetPageError,
} from "../../errors.js";
import { redact } from "../../provenance.js";
import type {
  NormalizedFetchPage, NormalizedFetchPageError, ProviderConfig, QuotaReportScope, SearchItem,
} from "../../types.js";
import { stripPageAnchor } from "../../url-utils.js";
import {
  cleanDomains, DEFAULT_MAX_JSON_BYTES, endpointOf, formatExtractedLink, formatExtractedPage, MAX_FETCH_URL_LENGTH,
  parseRateLimitResetMs, READ_ONLY_OPEN, readLimitedText, searchTool, timeoutOf, validateFetchTargetUrl,
  type RestAdapter, type RestAdapterContext,
} from "../base.js";
import {
  arrayArg, intArg, normalizeItem, numberValue, objectRecord, optionalIntArg, pickDate, stringArg, stringValue,
} from "../normalize.js";

const KEENABLE_ROOT = "https://api.keenable.ai";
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
const RFC3339_WITH_TZ = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/i;

const PLAN_LIMIT_CODES = new Set([
  "time_machine_not_enabled",
  "monitors_not_enabled",
  "mode_requires_api_key",
  "zdr_header_not_enabled",
  "feedback_zdr_unsupported",
  "monitor_limit_reached",
  "admin_required",
  "forbidden",
  "public_domain_requires_api_key",
]);

const TARGET_ERROR_CODES = new Set([
  "target_blocked",
  "target_paywalled",
  "page_not_found",
  "target_rate_limited",
  "content_not_extracted",
  "target_wrong_page",
  "target_http_error",
  "target_unreachable",
  "target_timeout",
  "not_stored",
  "version_not_found",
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

function assertRfc3339WithTz(raw: string, fieldName: string): string {
  const value = raw.trim();
  if (!RFC3339_WITH_TZ.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new InvalidRequestError(
      `Keenable ${fieldName} must be an RFC 3339 timestamp with explicit timezone offset (e.g. 2026-01-15T00:00:00Z)`,
    );
  }
  return value;
}

function collectKeenableUrls(args: Record<string, unknown>, toolName: string, maxUrls: number, keyless = false): string[] {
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
    throw new InvalidRequestError(
      `${toolName} accepts at most ${maxUrls} unique URLs${keyless ? " in keyless mode" : ""}`,
    );
  }
  return valid;
}

/**
 * Validate and normalize Keenable `exclude_domains` entries.
 * Keenable accepts bare hostnames (example.com) and public suffixes (.gov, .co.uk, *.gov),
 * and rejects URL paths, query strings, fragments, userinfo, and non-http(s) schemes.
 */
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
      throw new InvalidRequestError(
        `keenable_search excludeDomains accepts bare hosts or public suffixes only (no paths, queries, or userinfo): ${trimmed}`,
      );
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
    throw new InvalidRequestError(
      `keenable_search excludeDomains accepts at most ${EXCLUDE_DOMAINS_MAX_DISTINCT} distinct hosts`,
    );
  }
  return cleaned;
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

function parseKeenableErrorBody(text: string): ParsedKeenableError {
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
    : undefined;
  const src = nested ?? top;
  const limitObj = objectRecord(src.limit ?? top.limit);
  const type = stringValue(src.type) ?? stringValue(top.type);
  const code = stringValue(src.code) ?? stringValue(top.code);
  const message = stringValue(src.message)
    ?? stringValue(top.message)
    ?? (typeof top.error === "string" && top.error.trim() ? top.error.trim() : undefined);
  const retryable = typeof src.retryable === "boolean"
    ? src.retryable
    : typeof top.retryable === "boolean"
      ? top.retryable
      : undefined;
  const retryAfterSeconds = numberValue(src.retry_after_seconds)
    ?? numberValue(src.retryAfter)
    ?? numberValue(top.retry_after_seconds)
    ?? numberValue(top.retryAfter);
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
  switch (code) {
    case "page_not_found":
      return 404;
    case "target_blocked":
    case "target_paywalled":
      return 403;
    case "target_rate_limited":
      return 429;
    default:
      return undefined;
  }
}

function classifyKeenableHttpError(
  status: number,
  text: string,
  headers: Headers,
  requestedUrls?: readonly string[],
): never {
  const parsed = parseKeenableErrorBody(text);
  const headerRetryMs = parseRateLimitResetMs(headers);
  const bodyRetryMs = parsed.retryAfterSeconds !== undefined && parsed.retryAfterSeconds >= 0
    ? Math.round(parsed.retryAfterSeconds * 1000)
    : parsed.limitResetsAt && Number.isFinite(Date.parse(parsed.limitResetsAt))
      ? Math.max(0, Date.parse(parsed.limitResetsAt) - Date.now())
      : undefined;
  const retryAfterMs = headerRetryMs ?? bodyRetryMs;

  const safeDetail = redact(parsed.message ?? text).slice(0, 500);
  const label = parsed.code ? `HTTP ${status} (${parsed.code})` : `HTTP ${status}`;
  const msg = `Keenable ${label}: ${safeDetail}`;
  const code = parsed.code;
  const type = parsed.type;

  // 1. Key authentication faults (including 403 credentials_forbidden).
  if (code === "credentials_forbidden" || type === "authentication_error" || status === 401) {
    throw new HttpError(msg, 401);
  }

  // 2. Legal/regional policy blocks (e.g. 451 payments_region_unavailable).
  if (status === 451) {
    throw new HttpError(msg, 451);
  }

  // 3. Quota / balance exhaustion (explicit key/account exhaustion, never misclassified as policy_block).
  if (
    status === 402
    || code === "insufficient_credits"
    || code === "insufficient_balance"
    || type === "billing_error"
  ) {
    throw new ProviderFaultError(msg, {
      scope: "key",
      acceptance: "not_accepted",
      status: 402,
      keyFault: "exhausted",
      stopProviderFailover: false,
      accountScoped: true,
    });
  }

  // 4. Target page errors (must NEVER bench an API key).
  if (type === "target_error" || (code !== undefined && TARGET_ERROR_CODES.has(code))) {
    const pageStatus = targetPageStatusForCode(code);
    const pageErrors: NormalizedFetchPageError[] | undefined = requestedUrls?.length
      ? requestedUrls.map((url) => ({
          url,
          error: code ? `${code}: ${safeDetail}` : safeDetail,
          ...(pageStatus !== undefined ? { status: pageStatus } : {}),
        }))
      : undefined;
    throw new TargetPageError(msg, pageStatus, pageErrors);
  }

  // 5. Plan / feature / keyless-domain restrictions (must run BEFORE invalid_request_error).
  if (
    (code !== undefined && PLAN_LIMIT_CODES.has(code))
    || type === "permission_error"
  ) {
    throw new PlanLimitError(msg);
  }

  // 6. Retryable upstream API failure (e.g. 422 search_failed_upstream must NOT be InvalidRequestError).
  if (code === "search_failed_upstream" || (type === "api_error" && parsed.retryable === true)) {
    throw new HttpError(msg, status >= 500 ? status : 502, retryAfterMs);
  }

  // 7. Private URL SSRF guard & invalid request errors.
  if (code === "private_url_not_allowed" || type === "invalid_request_error") {
    throw new InvalidRequestError(msg);
  }

  // 8. Org-scoped rate limit (shared across all keys of the workspace/organization).
  if (
    (status === 429 || type === "rate_limit_error")
    && parsed.limitScope === "organization"
  ) {
    throw new ProviderFaultError(msg, {
      scope: "workspace",
      acceptance: "not_accepted",
      status: 429,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      stopProviderFailover: false,
    });
  }

  // 9. Remaining rate-limit and HTTP failures.
  throw new HttpError(msg, status, retryAfterMs);
}

function parseNumericField(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const num = Number(value.trim());
    if (Number.isFinite(num)) return num;
  }
  return undefined;
}

function reportPassiveUsage(
  usageRaw: unknown,
  config: ProviderConfig,
  context: RestAdapterContext | undefined,
  keyless: boolean,
): void {
  if (keyless || !context) return;
  const usage = objectRecord(usageRaw);
  const balance = objectRecord(usage.balance);
  let remaining = parseNumericField(balance.amount) ?? parseNumericField(balance.amount_decimal);
  if (remaining === undefined) {
    const creditsRemaining = parseNumericField(usage.credits_remaining);
    if (creditsRemaining !== undefined) {
      remaining = Number((creditsRemaining * KEENABLE_USD_PER_CREDIT).toFixed(6));
    }
  }
  if (remaining === undefined || !Number.isFinite(remaining)) return;

  const rawPlanLimit = parseNumericField(usage.plan_limit)
    ?? parseNumericField(balance.plan_limit)
    ?? parseNumericField(balance.limit);
  const planLimit = rawPlanLimit !== undefined && rawPlanLimit > 0 ? rawPlanLimit : undefined;
  const rawResets = stringValue(usage.resets_at)
    ?? stringValue(usage.billing_period_end)
    ?? stringValue(balance.resets_at)
    ?? stringValue(balance.billing_period_end);
  const renewsAt = rawResets && Number.isFinite(Date.parse(rawResets)) ? Date.parse(rawResets) : undefined;
  const scope: QuotaReportScope = context.account ? "account" : "key";

  context.recordBalance?.({
    remaining,
    unit: "USD",
    ...(planLimit !== undefined ? { planLimit } : {}),
    ...(renewsAt !== undefined ? { resetsAt: renewsAt } : {}),
    scope,
  });

  // Only treat as recurring included allowance when an explicit plan_limit is reported or the pool is marked free.
  const capacity = planLimit ?? (config.defaultTier === "free" ? KEENABLE_FREE_ALLOWANCE_USD : undefined);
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

function extractWarnings(data: Record<string, unknown>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (text: string | undefined) => {
    const clean = text?.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };
  add(stringValue(data.warning));
  if (Array.isArray(data.warnings)) {
    for (const entry of data.warnings) {
      if (typeof entry === "string") {
        add(entry);
      } else if (entry && typeof entry === "object") {
        const record = entry as Record<string, unknown>;
        const message = stringValue(record.message);
        const code = stringValue(record.code);
        add(code && message ? `${code}: ${message}` : message ?? code);
      }
    }
  }
  return out;
}

function formatImageEntry(entry: unknown): string {
  if (typeof entry === "string") {
    const trimmed = entry.trim();
    return trimmed ? `- ${trimmed}` : "";
  }
  if (!entry || typeof entry !== "object") return "";
  const record = entry as Record<string, unknown>;
  const href = stringValue(record.url)?.trim();
  if (!href) return "";
  const alt = stringValue(record.alt)?.trim();
  return alt ? `- ${alt}: ${href}` : `- ${href}`;
}

function formatFetchResults(
  data: Record<string, unknown>,
  requestedUrls: readonly string[],
  toolName: string,
): {
  text: string;
  batchPages: NormalizedFetchPage[];
  batchErrors: NormalizedFetchPageError[];
  warnings: string[];
  usageForBalance: unknown;
} {
  const rows = Array.isArray(data.results) ? data.results.map(objectRecord) : [];
  const batchPages: NormalizedFetchPage[] = [];
  const batchErrors: NormalizedFetchPageError[] = [];
  const sections: string[] = [];
  const warnings = extractWarnings(data);
  let usageForBalance: unknown = data.usage;
  let invalidUrlErrorCount = 0;
  let planLimitErrorCount = 0;
  const claimedUrls = new Set<string>();

  for (let index = 0; index < rows.length; index += 1) {
    const entry = rows[index]!;
    if (entry.usage !== undefined && entry.usage !== null) {
      usageForBalance = entry.usage;
    }
    const rawUrl = stringValue(entry.url);
    const requestedUrl = matchRequestedUrl(rawUrl, index, requestedUrls, rows.length, claimedUrls);
    if (requestedUrl) claimedUrls.add(requestedUrl);
    const status = stringValue(entry.status)?.toLowerCase();

    if (status === "ok") {
      const title = stringValue(entry.title);
      const date = pickDate(entry, ["published_at", "published_date", "date", "acquired_at"]);
      const rawContent = stringValue(entry.content)?.trim() ?? "";
      const hasStructured = entry.structured !== undefined && entry.structured !== null;
      const structuredBlock = hasStructured ? JSON.stringify(entry.structured, null, 2) : "";
      const linkLines = Array.isArray(entry.links)
        ? entry.links.map(formatExtractedLink).filter(Boolean)
        : [];
      const imageLines = Array.isArray(entry.images)
        ? entry.images.map(formatImageEntry).filter(Boolean)
        : [];
      const bodyParts = [
        rawContent,
        structuredBlock ? (rawContent ? `Structured:\n${structuredBlock}` : structuredBlock) : "",
        imageLines.length ? `Images:\n${imageLines.join("\n")}` : "",
      ].filter(Boolean);
      const bodyText = bodyParts.join("\n\n");

      const answerErr = objectRecord(entry.answer_error);
      const answerErrMsg = stringValue(answerErr.message) ?? stringValue(answerErr.code);
      if (answerErrMsg) {
        warnings.push(`answer_error on ${requestedUrl}: ${redact(answerErrMsg).slice(0, 200)}`);
      }

      if (!bodyText && !linkLines.length) {
        batchErrors.push({
          url: requestedUrl,
          error: "content_not_extracted: Keenable returned empty content",
        });
        continue;
      }

      const finalUrl = rawUrl && rawUrl !== requestedUrl ? rawUrl : undefined;
      const page: NormalizedFetchPage = {
        url: requestedUrl,
        ...(finalUrl ? { finalUrl } : {}),
        ...(title ? { title } : {}),
        ...(date ? { date } : {}),
        text: bodyText,
        ...(linkLines.length ? { links: linkLines } : {}),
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

    const errStr = typeof entry.error === "string" && entry.error.trim() ? entry.error.trim() : undefined;
    const errObj = objectRecord(entry.error);
    const errCode = stringValue(errObj.code)?.toLowerCase() ?? (errStr ? undefined : status);
    const errDetail = redact(
      errStr
        ?? stringValue(errObj.message)
        ?? stringValue(errObj.error)
        ?? (status === "not_captured" ? "No archived snapshot captured before as_of" : status ?? "fetch failed"),
    ).slice(0, 400);
    if (errCode === "invalid_url" || errCode === "private_url_not_allowed") {
      invalidUrlErrorCount += 1;
    }
    if (errCode !== undefined && PLAN_LIMIT_CODES.has(errCode)) {
      planLimitErrorCount += 1;
    }
    const pageStatus = targetPageStatusForCode(errCode);
    batchErrors.push({
      url: requestedUrl,
      error: errCode ? `${errCode}: ${errDetail}` : errDetail,
      ...(pageStatus !== undefined ? { status: pageStatus } : {}),
    });
  }

  // Backfill any requested URL omitted by upstream (without terminal status so failover retries it).
  const accounted = new Set<string>([
    ...batchPages.map((p) => p.url),
    ...batchErrors.map((e) => e.url),
  ]);
  for (const reqUrl of requestedUrls) {
    if (!accounted.has(reqUrl)) {
      batchErrors.push({
        url: reqUrl,
        error: `${toolName} omitted target page from response`,
      });
    }
  }

  if (!batchPages.length) {
    if (batchErrors.length > 0 && invalidUrlErrorCount === batchErrors.length) {
      throw new InvalidRequestError(`${toolName} rejected invalid/private URL: ${batchErrors[0]!.error}`);
    }
    if (batchErrors.length > 0 && planLimitErrorCount === batchErrors.length) {
      throw new PlanLimitError(`${toolName}: ${batchErrors[0]!.error}`);
    }
    const first = batchErrors[0]!;
    const sharedStatus = batchErrors.length === 1
      ? first.status
      : batchErrors.every((e) => e.status !== undefined && e.status === first.status)
        ? first.status
        : undefined;
    throw new TargetPageError(`${toolName} failed: ${first.error}`, sharedStatus, batchErrors);
  }

  return {
    text: sections.join("\n\n---\n\n"),
    batchPages,
    batchErrors,
    warnings,
    usageForBalance,
  };
}

export class KeenableAdapter implements RestAdapter {
  tools(): Tool[] {
    const search = searchTool(
      "keenable_search",
      "Keenable Search",
      "Search the web through Keenable's Search API (keyed or keyless). Supports pro and realtime modes, single-site and exclude-domain filters, date windows, point-in-time query cutoff, and objective reranking.",
      {
        limit: { type: "integer", minimum: 1, maximum: SEARCH_MAX_RESULTS, default: 10, description: "Max results (1-50)" },
        mode: {
          type: "string",
          enum: ["pro", "realtime"],
          default: "pro",
          description: "pro (default indexed + neural search) or realtime (fresher retrieval; keyed)",
        },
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
        queryTime: { type: "string", minLength: 1, description: "Point-in-time index cutoff (acquired <= queryTime): YYYY-MM-DD, ISO 8601, relative (<N><unit>), epoch, or now" },
        snippetMaxLength: { type: "integer", minimum: 180, maximum: 10_000, description: "Max snippet length in characters (180-10000)" },
        disableCards: { type: "boolean", description: "Disable generated Keenable summary cards and backfill normal web results" },
        moderation: { type: "string", enum: ["moderate", "strict"], description: "Content moderation level (moderate or strict)" },
        objective: { type: "string", minLength: 1, maxLength: 1_000, description: "Natural-language reranking objective (<=1000 Unicode code points, free)" },
        sessionId: { type: "string", maxLength: 128 },
        clientModel: { type: "string", maxLength: 100 },
      },
    );

    const fetchTool: Tool = {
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
          schema: { type: "object", description: "JSON Schema (root type \"object\", <=20000 chars compact JSON) for structured extraction" },
          links: { type: "integer", minimum: 1, maximum: 1_000, description: "Max extracted links per page (1-1000)" },
          images: { type: "integer", minimum: 0, maximum: 25, description: "Max extracted images per page (0-25)" },
          maxAgeHours: {
            type: "number",
            minimum: -1,
            maximum: 720,
            description: "Cache freshness: omitted = indexed copy else live, 0 = force live, 0..720 = max age in hours before live fetch, -1 = stored-only",
          },
          clientModel: { type: "string", maxLength: 100 },
          sessionId: { type: "string", maxLength: 128, description: "Optional session grouping ID sent via X-Keenable-Session-Id header" },
        },
        additionalProperties: false,
      },
      annotations: READ_ONLY_OPEN,
    };

    const tmSearch = searchTool(
      "keenable_time_machine_search",
      "Keenable Time Machine Search",
      "Search historical web index snapshots as of an RFC 3339 timestamp (requires a Keenable API key with Time Machine enabled).",
      {
        limit: { type: "integer", minimum: 1, maximum: SEARCH_MAX_RESULTS, default: 10, description: "Max results (1-50)" },
        asOf: { type: "string", format: "date-time", description: "RFC 3339 snapshot cutoff with timezone offset (e.g. 2025-06-01T00:00:00Z)" },
        includeDomains: {
          type: "array",
          minItems: 1,
          maxItems: 1,
          items: { type: "string", minLength: 1 },
          description: "Optional single domain filter (Time Machine currently allows at most 1 domain)",
        },
        publishedAfter: { type: "string", format: "date-time", description: "RFC 3339 publication lower bound with timezone offset" },
        publishedBefore: { type: "string", format: "date-time", description: "RFC 3339 publication upper bound with timezone offset" },
        snippetMaxLength: { type: "integer", minimum: 180, maximum: 10_000 },
        sessionId: { type: "string", maxLength: 128 },
      },
    );

    const tmFetch: Tool = {
      name: "keenable_time_machine_fetch",
      title: "Keenable Time Machine Fetch",
      description: "Read stored historical snapshots of 1-20 public URLs as of an RFC 3339 timestamp (requires a Keenable API key with Time Machine enabled; live API currently limits 10 URLs/call).",
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string", minLength: 1, maxLength: MAX_FETCH_URL_LENGTH, description: "Single public http(s) URL" },
          urls: {
            type: "array",
            minItems: 1,
            maxItems: TIME_MACHINE_FETCH_MAX_URLS,
            items: { type: "string", minLength: 1, maxLength: MAX_FETCH_URL_LENGTH },
            description: "Up to 20 public http(s) URLs (live API currently caps at 10 per call)",
          },
          asOf: { type: "string", format: "date-time", description: "RFC 3339 snapshot cutoff with timezone offset" },
          maxChars: { type: "integer", minimum: 1, description: "Max content length in Unicode code points (default 50000)" },
          sessionId: { type: "string", maxLength: 128 },
        },
        additionalProperties: false,
      },
      annotations: READ_ONLY_OPEN,
    };

    const tmVersions: Tool = {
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
          maxVersions: { type: "integer", minimum: 1, maximum: 1_000, default: 100, description: "Max version timestamps per page (1-1000; maps to API limit)" },
          cursor: { type: "string", minLength: 1, description: "Pagination cursor from a previous versions response" },
          sessionId: { type: "string", maxLength: 128 },
        },
        required: ["url"],
        additionalProperties: false,
      },
      annotations: READ_ONLY_OPEN,
    };

    return [search, fetchTool, tmSearch, tmFetch, tmVersions];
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
      case "keenable_search":
        return this.callSearch(args, apiKey, keyless, config, context);
      case "keenable_fetch":
        return this.callFetch(args, apiKey, keyless, config, context);
      case "keenable_time_machine_search":
        return this.callTimeMachineSearch(args, apiKey, keyless, config, context);
      case "keenable_time_machine_fetch":
        return this.callTimeMachineFetch(args, apiKey, keyless, config, context);
      case "keenable_time_machine_versions":
        return this.callTimeMachineVersions(args, apiKey, keyless, config, context);
      default:
        throw new InvalidRequestError(`Unknown Keenable tool: ${tool}`);
    }
  }

  private async postKeenable(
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
    if (context?.signal?.aborted) {
      throw abortError(context.signal.reason);
    }
    const url = endpointOf(config, KEENABLE_ROOT, path);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(keyless
        ? { "X-Keenable-Title": KEENABLE_APP_TITLE }
        : { "X-API-Key": apiKey }),
      ...(options.extraHeaders ?? {}),
    };
    const timeoutMs = timeoutOf(config, options.defaultTimeoutMs);
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = context?.signal ? AbortSignal.any([context.signal, timeoutSignal]) : timeoutSignal;

    let response: Response;
    let text: string;
    try {
      response = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        redirect: "error",
        signal,
      });
      text = await readLimitedText(response, DEFAULT_MAX_JSON_BYTES, { throwOnLimit: response.ok });
    } catch (error) {
      if (isAbortError(error, context?.signal) || (error instanceof Error && error.name === "AbortError")) {
        throw abortError(context?.signal?.reason ?? error);
      }
      if (error instanceof HttpError) {
        throw error;
      }
      if (options.guardKeyedNetworkDrop && !keyless) {
        const detail = redact(error instanceof Error ? error.message : String(error)).slice(0, 300);
        throw new ProviderFaultError(
          `Keenable fetch interrupted before response completion (acceptance unknown): ${detail}`,
          { scope: "gateway", acceptance: "unknown", stopProviderFailover: false },
        );
      }
      throw error;
    }

    if (!response.ok) {
      classifyKeenableHttpError(response.status, text, response.headers, options.requestedUrls);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw new HttpError(
        `HTTP 502: Keenable returned non-JSON response (${redact(text).replace(/\s+/g, " ").slice(0, 120)})`,
        502,
        undefined,
        { noKeyRetry: true },
      );
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new HttpError("HTTP 502: Keenable returned unexpected non-object JSON response", 502, undefined, { noKeyRetry: true });
    }
    return parsed as Record<string, unknown>;
  }

  private async callSearch(
    args: Record<string, unknown>,
    apiKey: string,
    keyless: boolean,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const query = stringArg(args, "query").trim();
    if (!query) throw new InvalidRequestError("keenable_search requires a non-empty query");

    const limit = intArg(args, "limit", 10, 1, SEARCH_MAX_RESULTS);
    const mode = stringArg(args, "mode", "pro").trim().toLowerCase() || "pro";
    if (!SEARCH_MODES.has(mode)) {
      throw new InvalidRequestError(`keenable_search mode must be "pro" or "realtime", got "${mode}"`);
    }
    if (keyless && mode === "realtime") {
      throw new PlanLimitError("Keenable realtime mode requires an API key");
    }

    const body: Record<string, unknown> = {
      query,
      mode,
      max_results: limit,
    };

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
      ["publishedAfter", "published_after"],
      ["publishedBefore", "published_before"],
      ["acquiredAfter", "acquired_after"],
      ["acquiredBefore", "acquired_before"],
      ["queryTime", "query_time"],
    ] as const) {
      const value = stringArg(args, source).trim();
      if (value) body[target] = value;
    }

    const snippetMaxLength = optionalIntArg(args, "snippetMaxLength", 180, 10_000);
    if (snippetMaxLength !== undefined) body.snippet_max_length = snippetMaxLength;
    if (typeof args.disableCards === "boolean") body.disable_cards = args.disableCards;

    const moderation = stringArg(args, "moderation").trim().toLowerCase();
    if (moderation) {
      if (!MODERATION_LEVELS.has(moderation)) {
        throw new InvalidRequestError(`keenable_search moderation must be "moderate" or "strict", got "${moderation}"`);
      }
      body.moderation = moderation;
    }

    if (args.objective !== undefined) {
      const objective = stringArg(args, "objective").trim();
      if (objective) {
        if (Array.from(objective).length > 1_000) {
          throw new InvalidRequestError("keenable_search objective must be at most 1000 Unicode code points");
        }
        body.objective = objective;
      }
    }

    const sessionId = stringArg(args, "sessionId").trim();
    if (sessionId) body.session_id = sessionId.slice(0, 128);
    const clientModel = stringArg(args, "clientModel").trim();
    if (clientModel) body.client_model = clientModel.slice(0, 100);

    const path = keyless ? "/v1/search/public" : "/v1/search";
    const data = await this.postKeenable(path, body, apiKey, keyless, config, context, {
      defaultTimeoutMs: 30_000,
    });

    reportPassiveUsage(data.usage, config, context, keyless);

    const rows = Array.isArray(data.results) ? data.results.slice(0, limit) : [];
    const items: SearchItem[] = rows.map((row) => normalizeItem(row, { dateKeys: ["published_at", "date"] }));
    const warnings = extractWarnings(data);
    const searchId = stringValue(data.id);
    const responseMode = stringValue(data.mode);

    return {
      items,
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
    const urls = collectKeenableUrls(args, "keenable_fetch", maxUrls, keyless);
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
      if (typeof args.prompt !== "string") {
        throw new InvalidRequestError("keenable_fetch prompt must be a non-empty string (1-2000 chars)");
      }
      const prompt = args.prompt.trim();
      const length = Array.from(prompt).length;
      if (length < 1 || length > 2_000) {
        throw new InvalidRequestError("keenable_fetch prompt must be 1 to 2000 characters");
      }
      contentOpts.prompt = prompt;
    }

    if (args.schema !== undefined) {
      if (!args.schema || typeof args.schema !== "object" || Array.isArray(args.schema)) {
        throw new InvalidRequestError("keenable_fetch schema must be a JSON Schema object");
      }
      const schemaObj = args.schema as Record<string, unknown>;
      if (schemaObj.type !== "object") {
        throw new InvalidRequestError('keenable_fetch schema must have root type "object"');
      }
      const serialized = JSON.stringify(schemaObj);
      if (serialized.length > SCHEMA_MAX_JSON_CHARS) {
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

    const extraHeaders: Record<string, string> = {};
    const sessionId = stringArg(args, "sessionId").trim();
    if (sessionId) extraHeaders["X-Keenable-Session-Id"] = sanitizeHeaderValue(sessionId, 128);

    const path = keyless ? "/v1/fetch/public" : "/v1/fetch";
    const data = await this.postKeenable(path, body, apiKey, keyless, config, context, {
      defaultTimeoutMs: 60_000,
      ...(Object.keys(extraHeaders).length ? { extraHeaders } : {}),
      requestedUrls: urls,
      guardKeyedNetworkDrop: true,
    });

    const rowsForUsage = Array.isArray(data.results) ? data.results : [];
    const fallbackRowUsage = rowsForUsage.map((r) => objectRecord(r).usage).find((u) => u !== undefined);
    reportPassiveUsage(data.usage ?? fallbackRowUsage, config, context, keyless);

    const formatted = formatFetchResults(data, urls, "keenable_fetch");

    const fetchId = stringValue(data.id);
    return {
      text: formatted.text,
      batchPages: formatted.batchPages,
      batchErrors: formatted.batchErrors,
      ...(fetchId ? { fetchId } : {}),
      ...(formatted.warnings.length ? { warnings: formatted.warnings } : {}),
      ...(formatted.usageForBalance !== undefined ? { usage: formatted.usageForBalance } : {}),
    };
  }

  private async callTimeMachineSearch(
    args: Record<string, unknown>,
    apiKey: string,
    keyless: boolean,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    if (keyless) {
      throw new PlanLimitError("Keenable Time Machine requires an API key");
    }
    const query = stringArg(args, "query").trim();
    if (!query) throw new InvalidRequestError("keenable_time_machine_search requires a non-empty query");

    const limit = intArg(args, "limit", 10, 1, SEARCH_MAX_RESULTS);
    const body: Record<string, unknown> = {
      query,
      max_results: limit,
    };

    for (const [source, target] of [
      ["asOf", "as_of"],
      ["publishedAfter", "published_after"],
      ["publishedBefore", "published_before"],
    ] as const) {
      const value = stringArg(args, source).trim();
      if (value) body[target] = assertRfc3339WithTz(value, source);
    }

    const includeDomains = cleanDomains(arrayArg(args, "includeDomains"));
    if (includeDomains.length > 1) {
      throw new InvalidRequestError("keenable_time_machine_search currently supports at most 1 domain in includeDomains");
    }
    if (includeDomains.length === 1) body.include_domains = includeDomains;

    const snippetMaxLength = optionalIntArg(args, "snippetMaxLength", 180, 10_000);
    if (snippetMaxLength !== undefined) body.snippet_max_length = snippetMaxLength;

    const sessionId = stringArg(args, "sessionId").trim();
    if (sessionId) body.session_id = sessionId.slice(0, 128);

    const data = await this.postKeenable("/v1/time-machine/search", body, apiKey, false, config, context, {
      defaultTimeoutMs: 30_000,
    });
    reportPassiveUsage(data.usage, config, context, false);

    const rows = Array.isArray(data.results) ? data.results.slice(0, limit) : [];
    const items: SearchItem[] = rows.map((row) => normalizeItem(row, { dateKeys: ["published_at", "acquired_at", "date"] }));
    const warnings = extractWarnings(data);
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
    if (keyless) {
      throw new PlanLimitError("Keenable Time Machine requires an API key");
    }
    const urls = collectKeenableUrls(args, "keenable_time_machine_fetch", TIME_MACHINE_FETCH_MAX_URLS);
    const body: Record<string, unknown> = { urls };

    const asOf = stringArg(args, "asOf").trim();
    if (asOf) body.as_of = assertRfc3339WithTz(asOf, "asOf");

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
    reportPassiveUsage(data.usage, config, context, false);

    const formatted = formatFetchResults(data, urls, "keenable_time_machine_fetch");
    const fetchId = stringValue(data.id);
    const responseAsOf = stringValue(data.as_of);
    return {
      text: formatted.text,
      batchPages: formatted.batchPages,
      batchErrors: formatted.batchErrors,
      ...(responseAsOf ? { asOf: responseAsOf } : {}),
      ...(fetchId ? { fetchId } : {}),
      ...(formatted.warnings.length ? { warnings: formatted.warnings } : {}),
      ...(data.usage !== undefined ? { usage: data.usage } : {}),
    };
  }

  private async callTimeMachineVersions(
    args: Record<string, unknown>,
    apiKey: string,
    keyless: boolean,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    if (keyless) {
      throw new PlanLimitError("Keenable Time Machine requires an API key");
    }
    const rawUrl = stringArg(args, "url").trim();
    if (!rawUrl) throw new InvalidRequestError("keenable_time_machine_versions requires url");
    validateFetchTargetUrl(rawUrl, "keenable_time_machine_versions");

    const body: Record<string, unknown> = { url: rawUrl };
    const from = stringArg(args, "from").trim();
    if (from) body.from = assertRfc3339WithTz(from, "from");
    const to = stringArg(args, "to").trim();
    if (to) body.to = assertRfc3339WithTz(to, "to");

    const collapse = stringArg(args, "collapse").trim().toLowerCase();
    if (collapse) {
      if (!COLLAPSE_INTERVALS.has(collapse)) {
        throw new InvalidRequestError(
          `keenable_time_machine_versions collapse must be one of none, hour, day, week, month, year`,
        );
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
    reportPassiveUsage(data.usage, config, context, false);

    const versions = Array.isArray(data.versions)
      ? data.versions
          .map((row) => stringValue(objectRecord(row).acquired_at))
          .filter((ts): ts is string => Boolean(ts))
      : [];
    const resolvedUrl = stringValue(data.url) ?? rawUrl;
    const hasMore = data.has_more === true;
    const nextCursor = stringValue(data.next_cursor) ?? null;

    const lines = [
      `Time Machine versions for ${resolvedUrl} (${versions.length}${hasMore ? "+" : ""})`,
      ...(versions.length ? versions.map((ts) => `- ${ts}`) : ["No archived snapshots found."]),
      ...(hasMore && nextCursor ? [`Next cursor: ${nextCursor}`] : []),
    ];

    return {
      text: lines.join("\n"),
      url: resolvedUrl,
      versions,
      hasMore,
      nextCursor,
      ...(data.usage !== undefined ? { usage: data.usage } : {}),
    };
  }
}
