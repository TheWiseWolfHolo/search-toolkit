import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  HttpError, InvalidRequestError, PlanLimitError, ProviderFaultError,
} from "../../errors.js";
import { extractPageStatus } from "../../fetching.js";
import { redact } from "../../provenance.js";
import type {
  NormalizedFetchPage, NormalizedFetchPageError, ProviderConfig,
} from "../../types.js";
import {
  boundedJsonBlock, DEFAULT_MAX_JOB_JSON_CHARS, formatJobStatus, validateJobId,
} from "../async-job.js";
import {
  cleanDomains, collectValidatedUrls, formatExtractedLink, MAX_FETCH_URL_LENGTH, parseRateLimitResetMs,
  READ_ONLY_OPEN, searchTool, timeoutOf, type RestAdapter, type RestAdapterContext,
} from "../base.js";
import { createRequestedUrlMatcher, finalizeBatchFetch, type RequestedUrlMatcher } from "../batch-fetch.js";
import { getProviderJson, postProviderJson, resolveProviderEndpoint, type ProviderHttpOptions } from "../http.js";
import {
  arrayArg, DEFAULT_ITEM_TEXT_CHARS, normalizeItem, numberArg, numberValue, objectRecord, pickDate,
  stringArg, stringValue,
} from "../normalize.js";
import {
  ACTION_OPEN, collectWarnings, jobStatusTool, requireNonBlankQuery, validateIsoCalendarDate,
} from "../schema.js";

const EXA_API_ROOT = "https://api.exa.ai";
const EXA_SUFFIXES = ["/search", "/contents", "/answer", "/agent/runs"] as const;
const EXA_SEARCH_TYPES = ["lite", "auto", "deep-lite", "deep", "deep-reasoning", "fast", "neural", "instant"] as const;
const EXA_DEEP_TYPES = new Set(["deep", "deep-lite", "deep-reasoning"]);
const EXA_CATEGORIES = [
  "company", "research paper", "news", "pdf", "github", "tweet",
  "personal site", "financial report", "people", "publication",
] as const;
const EXA_ANSWER_MODELS = ["exa", "exa-pro", "exa-research", "exa-fast"] as const;
const EXA_AGENT_EFFORTS = new Set(["minimal", "low", "medium", "high", "xhigh", "auto", "ultra"]);
const EXA_LEGACY_MODEL_TO_EFFORT: Record<string, string> = {
  "exa-research-fast": "low",
  "exa-research": "medium",
  "exa-research-pro": "high",
};
const FULL_TEXT_MAX_CHARS = 32_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function compactObject(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined));
}

function normalizeExaDate(raw: string, bound: "start" | "end", fieldName: string): string {
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const valid = validateIsoCalendarDate(trimmed, fieldName);
    return bound === "start" ? `${valid}T00:00:00.000Z` : `${valid}T23:59:59.999Z`;
  }
  return trimmed;
}

function stringArrayOrSingle(args: Record<string, unknown>, name: string): string[] {
  const raw = args[name];
  if (typeof raw === "string") return raw.trim() ? [raw.trim()] : [];
  return arrayArg(args, name);
}

function normalizeUserLocation(raw: unknown): string | Record<string, unknown> | undefined {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed ? (trimmed.length === 2 ? trimmed.toUpperCase() : trimmed) : undefined;
  }
  if (!isPlainObject(raw)) return undefined;
  const out: Record<string, unknown> = {};
  const country = stringValue(raw.country)?.trim();
  if (country) out.country = country.length === 2 ? country.toUpperCase() : country;
  const latitude = numberValue(raw.latitude);
  const longitude = numberValue(raw.longitude);
  if (latitude !== undefined) out.latitude = latitude;
  if (longitude !== undefined) out.longitude = longitude;
  return Object.keys(out).length ? out : undefined;
}

function parseExaError(text: string, parsed?: Record<string, unknown>): { tag?: string; message: string } {
  const safeFallback = redact(text).slice(0, 500);
  if (parsed) {
    const errField = parsed.error;
    const errObj = isPlainObject(errField) ? errField : undefined;
    const rawTag = stringValue(parsed.tag)
      ?? stringValue(errObj?.code)
      ?? (typeof errField === "string" && /^[A-Z][A-Z0-9_]+$/.test(errField) ? errField : undefined);
    const rawMsg = stringValue(errObj?.message)
      ?? stringValue(parsed.message)
      ?? (typeof errField === "string" ? errField : undefined);
    const parts = [rawTag, rawMsg && rawMsg !== rawTag ? rawMsg : undefined].filter(Boolean);
    const message = parts.length ? redact(parts.join(": ")).slice(0, 500) : safeFallback;
    return { ...(rawTag ? { tag: rawTag.toUpperCase() } : {}), message };
  }
  return { message: safeFallback };
}

function classifyExaHttpError(status: number, text: string, headers: Headers, parsed?: Record<string, unknown>): Error {
  const { tag, message } = parseExaError(text, parsed);
  const retryAfterMs = parseRateLimitResetMs(headers);
  const msg = `HTTP ${status}: ${message}`;
  const effectiveTag = tag ?? (
    /\bAPI_KEY_BUDGET_EXCEEDED\b/i.test(text) ? "API_KEY_BUDGET_EXCEEDED"
      : /\bNO_MORE_CREDITS\b/i.test(text) ? "NO_MORE_CREDITS"
        : /\bTEAM_BUDGET_EXCEEDED\b/i.test(text) ? "TEAM_BUDGET_EXCEEDED"
          : /\bX402_PAYMENT_REQUIRED\b/i.test(text) ? "X402_PAYMENT_REQUIRED"
            : /\bPROHIBITED_CONTENT\b/i.test(text) ? "PROHIBITED_CONTENT"
              : /\bCONTENT_FILTER_ERROR\b/i.test(text) ? "CONTENT_FILTER_ERROR"
                : /\bFEATURE_DISABLED\b/i.test(text) ? "FEATURE_DISABLED"
                  : /\bNUM_RESULTS_EXCEEDED\b/i.test(text) ? "NUM_RESULTS_EXCEEDED"
                    : text.match(/\b(SNAPSHOT_[A-Z0-9_]+)\b/i)?.[1]?.toUpperCase()
  );

  if (status === 402) {
    if (effectiveTag === "API_KEY_BUDGET_EXCEEDED" || effectiveTag === "NO_MORE_CREDITS") {
      return new ProviderFaultError(msg, {
        scope: "key",
        acceptance: "not_accepted",
        status: 402,
        keyFault: "exhausted",
        stopProviderFailover: false,
      });
    }
    if (effectiveTag === "TEAM_BUDGET_EXCEEDED") {
      return new ProviderFaultError(msg, {
        scope: "workspace",
        acceptance: "not_accepted",
        status: 402,
        stopProviderFailover: false,
        benchScope: "account",
      });
    }
    if (effectiveTag === "X402_PAYMENT_REQUIRED") return new HttpError(msg, 401);
  }

  if (status === 403) {
    if (effectiveTag === "FEATURE_DISABLED" || effectiveTag?.startsWith("SNAPSHOT_")) {
      return new PlanLimitError(new HttpError(msg, 403));
    }
    if (effectiveTag === "PROHIBITED_CONTENT" || effectiveTag === "CONTENT_FILTER_ERROR") {
      return new ProviderFaultError(msg, { scope: "policy", acceptance: "not_accepted", status: 403, stopProviderFailover: true });
    }
  }
  if (status === 400 && effectiveTag === "NUM_RESULTS_EXCEEDED") return new PlanLimitError(new HttpError(msg, 400));
  return new HttpError(msg, status, retryAfterMs);
}

function normalizeFlagOrObject(raw: unknown): true | Record<string, unknown> | undefined {
  if (raw === true) return true;
  if (!isPlainObject(raw)) return undefined;
  const cleaned = compactObject(raw);
  return Object.keys(cleaned).length ? cleaned : true;
}

function normalizeSummaryOption(raw: unknown): Record<string, unknown> | undefined {
  if (raw === true) return {};
  return isPlainObject(raw) ? compactObject(raw) : undefined;
}

function applyMaxCharacters(option: true | Record<string, unknown>, maxCharacters: number): Record<string, unknown> {
  if (option === true) return { maxCharacters };
  return option.maxCharacters === undefined ? { ...option, maxCharacters } : option;
}

function requestedMaxCharsFrom(option: true | Record<string, unknown> | undefined): number | undefined {
  return option && option !== true ? numberValue(option.maxCharacters) : undefined;
}

function canonicalEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => canonicalEqual(item, b[index]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a).filter((key) => a[key] !== undefined);
    const bKeys = Object.keys(b).filter((key) => b[key] !== undefined);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) => Object.hasOwn(b, key) && canonicalEqual(a[key], b[key]));
  }
  return false;
}

function assertNoConflictingExaContentAliases(args: Record<string, unknown>, rawContents: Record<string, unknown>): void {
  for (const field of [
    "maxAgeHours", "text", "highlights", "summary", "livecrawl", "livecrawlTimeout", "snapshotAsOf", "extras",
  ] as const) {
    if (args[field] === undefined || !Object.hasOwn(rawContents, field) || rawContents[field] === undefined) continue;
    const topVal = typeof args[field] === "string" ? (args[field] as string).trim() : args[field];
    const nestedVal = typeof rawContents[field] === "string" ? (rawContents[field] as string).trim() : rawContents[field];
    if (!canonicalEqual(topVal, nestedVal)) {
      throw new InvalidRequestError(
        `exa_search received conflicting top-level "${field}" and "contents.${field}" values; specify only one or use identical values`,
      );
    }
  }
}

function buildExaSearchContents(args: Record<string, unknown>, isLite: boolean): {
  contents?: Record<string, unknown>;
  itemMaxChars: number;
} {
  const rawContents = isPlainObject(args.contents) ? args.contents : {};
  assertNoConflictingExaContentAliases(args, rawContents);
  const explicitContentChoice = [
    "contents", "highlights", "text", "summary", "enableHighlights",
    "highlightsMaxCharacters", "textMaxCharacters", "maxCharacters",
  ].some((k) => args[k] !== undefined);

  let highlights = normalizeFlagOrObject(
    args.highlights !== undefined ? args.highlights
      : rawContents.highlights !== undefined ? rawContents.highlights
        : args.enableHighlights === true ? true : undefined,
  );
  const hlMaxChars = numberValue(args.highlightsMaxCharacters);
  if (hlMaxChars !== undefined) highlights = applyMaxCharacters(highlights ?? true, Math.max(1, Math.round(hlMaxChars)));

  let text = normalizeFlagOrObject(args.text !== undefined ? args.text : rawContents.text);
  const txtMaxChars = numberValue(args.textMaxCharacters);
  if (txtMaxChars !== undefined) text = applyMaxCharacters(text ?? true, Math.max(1, Math.round(txtMaxChars)));

  const summary = normalizeSummaryOption(args.summary !== undefined ? args.summary : rawContents.summary);

  const shorthandMax = numberValue(args.maxCharacters);
  if (shorthandMax !== undefined) {
    const clamped = Math.max(1, Math.round(shorthandMax));
    if (text !== undefined) text = applyMaxCharacters(text, clamped);
    else if (highlights !== undefined) highlights = applyMaxCharacters(highlights, clamped);
    else if (summary === undefined) highlights = { maxCharacters: clamped };
  }

  if (!explicitContentChoice) highlights = true;

  const snapshotAsOf = stringValue(args.snapshotAsOf)?.trim() ?? stringValue(rawContents.snapshotAsOf)?.trim();
  const rawMaxAgeHours = numberValue(args.maxAgeHours) ?? numberValue(rawContents.maxAgeHours);
  const maxAgeHours = rawMaxAgeHours !== undefined ? Math.min(720, Math.max(-1, Math.round(rawMaxAgeHours))) : undefined;
  const rawLivecrawlTimeout = numberValue(args.livecrawlTimeout) ?? numberValue(rawContents.livecrawlTimeout);
  const livecrawlTimeout = rawLivecrawlTimeout !== undefined ? Math.min(90_000, Math.max(1, Math.round(rawLivecrawlTimeout))) : undefined;
  const livecrawl = stringValue(args.livecrawl)?.trim() ?? stringValue(rawContents.livecrawl)?.trim();
  const rawExtras = isPlainObject(args.extras) ? compactObject(args.extras)
    : isPlainObject(rawContents.extras) ? compactObject(rawContents.extras) : undefined;
  const extras = rawExtras && Object.keys(rawExtras).length ? rawExtras : undefined;

  const itemMaxChars = Math.max(
    DEFAULT_ITEM_TEXT_CHARS,
    text === true ? FULL_TEXT_MAX_CHARS : 0,
    requestedMaxCharsFrom(text) ?? 0,
    requestedMaxCharsFrom(highlights) ?? 0,
  );

  // Exa Lite rejects disallowed keys with HTTP 400 even when false, empty, or maxAgeHours: -1.
  if (isLite) {
    const stripLiteFalsy = (val: true | Record<string, unknown>): true | Record<string, unknown> => {
      if (val === true) return true;
      const cleaned = Object.fromEntries(Object.entries(val).filter(([, v]) => v !== false && v !== undefined && v !== null && v !== ""));
      return Object.keys(cleaned).length ? cleaned : true;
    };
    const liteContents: Record<string, unknown> = {};
    if (highlights !== undefined) liteContents.highlights = stripLiteFalsy(highlights);
    if (text !== undefined) liteContents.text = stripLiteFalsy(text);
    if (snapshotAsOf) liteContents.snapshotAsOf = snapshotAsOf;
    return { ...(Object.keys(liteContents).length ? { contents: liteContents } : {}), itemMaxChars };
  }

  if (snapshotAsOf && (maxAgeHours !== undefined || livecrawl !== undefined || livecrawlTimeout !== undefined)) {
    throw new InvalidRequestError("exa_search snapshotAsOf cannot be combined with maxAgeHours, livecrawl, or livecrawlTimeout");
  }
  if (maxAgeHours !== undefined && livecrawl !== undefined) {
    throw new InvalidRequestError("exa_search cannot combine maxAgeHours and livecrawl");
  }

  const contents: Record<string, unknown> = {};
  if (highlights !== undefined) contents.highlights = highlights;
  if (text !== undefined) contents.text = text;
  if (summary !== undefined) contents.summary = summary;
  if (extras !== undefined) contents.extras = extras;
  if (snapshotAsOf) contents.snapshotAsOf = snapshotAsOf;
  else {
    if (maxAgeHours !== undefined) contents.maxAgeHours = maxAgeHours;
    else if (livecrawl) contents.livecrawl = livecrawl;
    if (livecrawlTimeout !== undefined) contents.livecrawlTimeout = livecrawlTimeout;
  }
  return { ...(Object.keys(contents).length ? { contents } : {}), itemMaxChars };
}

function parseExaStatusError(entry: Record<string, unknown>, matcher: RequestedUrlMatcher): NormalizedFetchPageError | undefined {
  if (stringValue(entry.status)?.toLowerCase() !== "error") return undefined;
  const rawId = stringValue(entry.id);
  const rawUrl = stringValue(entry.url);
  const url = matcher.match(rawId, rawUrl) ?? rawId ?? rawUrl ?? "";
  const errObj = objectRecord(entry.error);
  const tag = stringValue(errObj.tag)
    ?? (typeof entry.error === "string" && entry.error.trim() ? entry.error.trim() : undefined)
    ?? "CRAWL_UNKNOWN_ERROR";
  const detailMsg = stringValue(errObj.message)?.trim();
  const explicitStatus = typeof errObj.httpStatusCode === "number"
    && Number.isInteger(errObj.httpStatusCode) && errObj.httpStatusCode >= 400 && errObj.httpStatusCode <= 599
    ? errObj.httpStatusCode : undefined;
  const crawlHttpMatch = tag.match(/^CRAWL_HTTP_([45]\d\d)$/i);
  // Keep CONTENT_NOT_CACHED and CRAWL_NOT_FOUND non-terminal so fetch_auto can fail over.
  const derivedStatus = explicitStatus
    ?? (crawlHttpMatch?.[1] ? Number(crawlHttpMatch[1]) : undefined)
    ?? (tag === "CRAWL_NOT_FOUND" || tag === "CONTENT_NOT_CACHED" ? undefined : extractPageStatus(errObj, `${tag} ${detailMsg ?? ""}`));
  const detail = detailMsg && detailMsg !== tag ? `${tag}: ${detailMsg}` : tag;
  return {
    url,
    error: `Exa contents failed: ${detail}${derivedStatus ? ` (HTTP ${derivedStatus})` : ""}`,
    ...(derivedStatus !== undefined ? { status: derivedStatus } : {}),
  };
}

/** Combine summary, text, and highlights without whitespace-only text swallowing highlights/summary. */
function formatExaContentSections(rec: Record<string, unknown>): string {
  const summary = stringValue(rec.summary)?.trim() || "";
  const text = stringValue(rec.text)?.trim() || "";
  const highlights = Array.isArray(rec.highlights)
    ? rec.highlights.filter((h): h is string => typeof h === "string" && Boolean(h.trim())).map((h) => h.trim())
    : [];
  const parts: string[] = [];
  if (summary) parts.push(text || highlights.length ? `Summary:\n${summary}` : summary);
  if (text) parts.push(text);
  else if (highlights.length) parts.push(highlights.join("\n\n"));
  return parts.join("\n\n").trim();
}

function extractExaPageBody(entry: Record<string, unknown>): string {
  const parts: string[] = [];
  const primary = formatExaContentSections(entry);
  if (primary) parts.push(primary);
  if (Array.isArray(entry.subpages) && entry.subpages.length) {
    const subSections: string[] = [];
    for (const rawSub of entry.subpages) {
      const sub = objectRecord(rawSub);
      const subBody = formatExaContentSections(sub);
      if (!subBody) continue;
      const subTitle = stringValue(sub.title)?.trim();
      const subUrl = stringValue(sub.url)?.trim();
      const heading = [subTitle ? `## ${subTitle}` : "", subUrl ? `URL: ${subUrl}` : ""].filter(Boolean).join("\n");
      subSections.push([heading, subBody].filter(Boolean).join("\n"));
    }
    if (subSections.length) parts.push(subSections.join("\n\n"));
  }
  return parts.join("\n\n").trim();
}

function normalizeExaCitations(raw: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(raw)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const entry of raw) {
    const rec = objectRecord(entry);
    const url = stringValue(rec.url)?.trim();
    if (!url) continue;
    const title = stringValue(rec.title)?.trim();
    const date = pickDate(rec, undefined, { resolveRelative: true });
    const author = stringValue(rec.author)?.trim();
    const text = stringValue(rec.text)?.trim();
    out.push({
      url,
      ...(title ? { title } : {}),
      ...(date ? { date } : {}),
      ...(author ? { author } : {}),
      ...(text ? { text } : {}),
    });
  }
  return out;
}

function collectAgentGroundingCitations(output: Record<string, unknown>): Array<{ url: string; title?: string }> {
  const grounding = Array.isArray(output.grounding) ? output.grounding : [];
  const seen = new Set<string>();
  const citations: Array<{ url: string; title?: string }> = [];
  for (const item of grounding) {
    const rawCites = Array.isArray(objectRecord(item).citations) ? objectRecord(item).citations as unknown[] : [];
    for (const rawCite of rawCites) {
      const cite = objectRecord(rawCite);
      const url = stringValue(cite.url)?.trim();
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const title = stringValue(cite.title)?.trim();
      citations.push(title ? { url, title } : { url });
    }
  }
  return citations;
}

function formatAgentRunPayload(data: Record<string, unknown>, fallbackId?: string): Record<string, unknown> {
  const id = stringValue(data.id)?.trim() || stringValue(data.runId)?.trim() || fallbackId?.trim() || "";
  const status = stringValue(data.status) ?? "unknown";
  const output = isPlainObject(data.output) ? data.output : undefined;
  const outputText = output ? stringValue(output.text)?.trim() : undefined;
  const outputStructured = output?.structured;
  const citations = output ? collectAgentGroundingCitations(output) : [];
  const errObj = isPlainObject(data.error) ? data.error : undefined;
  const errMsg = errObj ? (stringValue(errObj.message) ?? stringValue(errObj.code)) : stringValue(data.error);

  const text = outputText
    ? outputText
    : outputStructured !== undefined && outputStructured !== null
      ? (typeof outputStructured === "string" ? outputStructured : boundedJsonBlock(outputStructured, DEFAULT_MAX_JOB_JSON_CHARS))
      : formatJobStatus({ label: "Exa agent run", id: id || "(unknown)", status, error: errMsg });

  return {
    text,
    ...(citations.length ? { citations } : {}),
    ...(id ? { id, runId: id } : {}),
    status,
    ...(data.stopReason !== undefined ? { stopReason: data.stopReason } : {}),
    ...(data.createdAt !== undefined ? { createdAt: data.createdAt } : {}),
    ...(data.completedAt !== undefined ? { completedAt: data.completedAt } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(data.error !== undefined ? { error: data.error } : {}),
    ...(data.usage !== undefined ? { usage: data.usage } : {}),
    ...(data.costDollars !== undefined ? { costDollars: data.costDollars } : {}),
  };
}

const USER_LOCATION_SCHEMA = {
  oneOf: [
    { type: "string", minLength: 2, maxLength: 2 },
    {
      type: "object",
      properties: {
        country: { type: "string", minLength: 2, maxLength: 2 },
        latitude: { type: "number", minimum: -90, maximum: 90 },
        longitude: { type: "number", minimum: -180, maximum: 180 },
      },
      additionalProperties: false,
    },
  ],
  description: "ISO 3166-1 alpha-2 country code or coordinates object",
};

const CONTENTS_OBJECT_SCHEMA = {
  type: "object",
  properties: {
    highlights: {
      oneOf: [
        { type: "boolean" },
        { type: "object", properties: { query: { type: "string" }, maxCharacters: { type: "integer", minimum: 1, maximum: 1_000_000 } }, additionalProperties: true },
      ],
    },
    text: {
      oneOf: [
        { type: "boolean" },
        {
          type: "object",
          properties: {
            maxCharacters: { type: "integer", minimum: 1, maximum: 5_000_000 },
            includeHtmlTags: { type: "boolean" },
            linkStyle: { type: "string", enum: ["full", "citation"] },
            verbosity: { type: "string", enum: ["compact", "standard", "full"] },
          },
          additionalProperties: true,
        },
      ],
    },
    summary: {
      oneOf: [
        { type: "boolean" },
        { type: "object", properties: { query: { type: "string" }, schema: { type: "object" } }, additionalProperties: true },
      ],
    },
    maxAgeHours: { type: "integer", minimum: -1, maximum: 720 },
    livecrawl: { type: "string", enum: ["always", "preferred", "fallback", "never"] },
    livecrawlTimeout: { type: "integer", minimum: 1, maximum: 90_000 },
    snapshotAsOf: { type: "string", description: "Snapshot cutoff ISO date-time or YYYY-MM-DD" },
    extras: {
      type: "object",
      properties: {
        links: { type: "integer", minimum: 0, maximum: 1_000 },
        imageLinks: { type: "integer", minimum: 0, maximum: 1_000 },
        richImageLinks: { type: "integer", minimum: 0, maximum: 1_000 },
      },
      additionalProperties: true,
    },
  },
  additionalProperties: true,
};

export class ExaAdapter implements RestAdapter {
  tools(): Tool[] {
    return [
      searchTool(
        "exa_search",
        "Exa Search",
        "Search Exa's neural/hybrid web index via POST /search. Supports lite, auto, and deep modes, path-prefixed domain filters, date bounds, highlights, full text, summaries, and structured output.",
        {
          limit: { type: "integer", minimum: 1, maximum: 100, default: 6, description: "Number of results (1-100, mapped to numResults)" },
          type: { type: "string", enum: [...EXA_SEARCH_TYPES], default: "auto", description: "Search mode: lite (fastest, cache-only), auto (default), deep-lite, deep, fast, neural, or instant" },
          category: { type: "string", enum: [...EXA_CATEGORIES], description: "Optional content category filter (publication is automatically omitted when includeDomains is set)" },
          objective: { type: "string", maxLength: 4096, description: "Optional search goal steering ranking and highlights" },
          includeDomains: { type: "array", maxItems: 1200, items: { type: "string" }, description: "Domains, subdomains (*.example.com), or path prefixes (example.com/docs) to include" },
          excludeDomains: { type: "array", maxItems: 1200, items: { type: "string" }, description: "Domains, subdomains, or path prefixes to exclude" },
          startPublishedDate: { type: "string", description: "Inclusive publish-date start (YYYY-MM-DD or ISO 8601 date-time)" },
          endPublishedDate: { type: "string", description: "Inclusive publish-date end (YYYY-MM-DD or ISO 8601 date-time)" },
          startCrawlDate: { type: "string", description: "Crawl-date start (YYYY-MM-DD or ISO 8601 date-time; omitted on lite)" },
          endCrawlDate: { type: "string", description: "Crawl-date end (YYYY-MM-DD or ISO 8601 date-time; omitted on lite)" },
          includeText: { type: "array", maxItems: 5, items: { type: "string" }, description: "Strings that must appear in result text (omitted on lite)" },
          excludeText: { type: "array", maxItems: 5, items: { type: "string" }, description: "Strings that must not appear in result text (omitted on lite)" },
          contents: CONTENTS_OBJECT_SCHEMA,
          highlights: CONTENTS_OBJECT_SCHEMA.properties.highlights,
          text: CONTENTS_OBJECT_SCHEMA.properties.text,
          summary: CONTENTS_OBJECT_SCHEMA.properties.summary,
          maxCharacters: { type: "integer", minimum: 1, maximum: 1_000_000, description: "Shorthand max character cap applied to text or highlights" },
          maxAgeHours: { type: "integer", minimum: -1, maximum: 720, description: "Content cache staleness in hours (omitted on lite)" },
          livecrawlTimeout: { type: "integer", minimum: 1, maximum: 90_000, description: "Live crawl timeout in ms (omitted on lite)" },
          snapshotAsOf: { type: "string", description: "Snapshot cutoff ISO date-time or YYYY-MM-DD" },
          extras: CONTENTS_OBJECT_SCHEMA.properties.extras,
          outputSchema: { type: "object", description: "Optional JSON Schema for synthesized structured output (omitted on lite)" },
          systemPrompt: { type: "string", description: "Optional synthesis prompt (omitted on lite)" },
          additionalQueries: { type: "array", maxItems: 10, items: { type: "string" }, description: "Additional sub-queries (deep modes only)" },
          userLocation: USER_LOCATION_SCHEMA,
          moderation: { type: "boolean", description: "Enable content moderation filtering" },
        },
      ),
      {
        name: "exa_contents",
        title: "Exa Contents",
        description: "Extract clean page text, query-focused highlights, or LLM summaries from 1-100 URLs or Exa document IDs via POST /contents.",
        inputSchema: {
          type: "object",
          properties: {
            url: { type: "string", minLength: 1, maxLength: MAX_FETCH_URL_LENGTH, description: "Single public http(s) URL" },
            urls: { type: "array", minItems: 1, maxItems: 100, items: { type: "string", minLength: 1, maxLength: MAX_FETCH_URL_LENGTH }, description: "Up to 100 public http(s) URLs to extract" },
            ids: { type: "array", minItems: 1, maxItems: 100, items: { type: "string", minLength: 1 }, description: "Up to 100 Exa document IDs (mutually exclusive with url/urls)" },
            text: CONTENTS_OBJECT_SCHEMA.properties.text,
            highlights: CONTENTS_OBJECT_SCHEMA.properties.highlights,
            summary: CONTENTS_OBJECT_SCHEMA.properties.summary,
            maxCharacters: { type: "integer", minimum: 1, maximum: 5_000_000, description: "Shorthand max character limit for extracted text or highlights" },
            maxAgeHours: { type: "integer", minimum: -1, maximum: 720, description: "Cache staleness in hours (-1 cache-only, 0 live, 1-720 max age)" },
            livecrawl: { type: "string", enum: ["always", "preferred", "fallback", "never"], description: "Deprecated alias for maxAgeHours; do not combine with maxAgeHours" },
            livecrawlTimeout: { type: "integer", minimum: 1, maximum: 90_000, description: "Live crawl timeout in milliseconds" },
            snapshotAsOf: { type: "string", description: "Snapshot cutoff ISO date-time or YYYY-MM-DD (incompatible with maxAgeHours/livecrawl/subpages)" },
            subpages: { type: "integer", minimum: 0, maximum: 100, description: "Number of subpages to crawl from each starting URL" },
            subpageTarget: {
              oneOf: [
                { type: "string", minLength: 1, maxLength: 100 },
                { type: "array", maxItems: 100, items: { type: "string", minLength: 1, maxLength: 100 } },
              ],
              description: "Keyword(s) prioritizing which subpages to crawl",
            },
            extras: {
              type: "object",
              properties: {
                links: { type: "integer", minimum: 0, maximum: 1_000 },
                imageLinks: { type: "integer", minimum: 0, maximum: 1_000 },
                richImageLinks: { type: "integer", minimum: 0, maximum: 1_000 },
                richLinks: { type: "integer", minimum: 0, maximum: 1_000 },
                codeBlocks: { type: "integer", minimum: 0, maximum: 1_000 },
              },
              additionalProperties: true,
            },
          },
          additionalProperties: false,
        },
        annotations: READ_ONLY_OPEN,
      },
      {
        name: "exa_answer",
        title: "Exa Answer",
        description: "Get a grounded LLM answer with web citations from Exa's POST /answer API.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", minLength: 1, description: "Question to answer with web grounding" },
            text: { type: "boolean", default: false, description: "Include full page text in citation objects" },
            model: { type: "string", enum: [...EXA_ANSWER_MODELS], default: "exa", description: "Exa answer model" },
            outputSchema: { type: "object", description: "Optional JSON Schema for structured answer output" },
            systemPrompt: { type: "string", description: "Optional system prompt guiding answer style and format" },
            userLocation: USER_LOCATION_SCHEMA,
          },
          required: ["query"],
          additionalProperties: false,
        },
        annotations: READ_ONLY_OPEN,
      },
      {
        name: "exa_agent_run",
        title: "Exa Agent Run",
        description: "Start an asynchronous Exa Agent research run (POST /agent/runs). Returns a runId to poll via exa_agent_run_status.",
        inputSchema: {
          type: "object",
          properties: {
            instructions: { type: "string", minLength: 1, description: "Research instructions or task prompt (sent as Agent API query)" },
            query: { type: "string", minLength: 1, description: "Alias for instructions" },
            model: { type: "string", description: "Effort level or legacy research model alias (exa-research-fast|exa-research|exa-research-pro)" },
            effort: { type: "string", enum: ["minimal", "low", "medium", "high", "xhigh", "auto", "ultra"], description: "Agent effort level (default auto)" },
            outputSchema: { type: "object", description: "Optional JSON Schema for structured output" },
            systemPrompt: { type: "string", description: "Optional system prompt" },
            previousRunId: { type: "string", minLength: 1, description: "Optional previous run ID to continue" },
          },
          additionalProperties: false,
        },
        annotations: ACTION_OPEN,
      },
      jobStatusTool(
        "exa_agent_run_status",
        "Exa Agent Run Status",
        "Poll status and retrieve output of an Exa Agent run via GET /agent/runs/{id}.",
        "runId",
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
      case "exa_search": return this.callSearch(args, key, config, context);
      case "exa_contents": return this.callContents(args, key, config, context);
      case "exa_answer": return this.callAnswer(args, key, config, context);
      case "exa_agent_run": return this.callAgentRun(args, key, config, context);
      case "exa_agent_run_status": return this.callAgentRunStatus(args, key, config, context);
      default:
        throw new InvalidRequestError(`Unknown Exa tool: ${tool}`);
    }
  }

  private httpOptions(timeoutMs: number, signal?: AbortSignal): ProviderHttpOptions {
    return {
      timeoutMs,
      signal,
      providerLabel: "Exa",
      classifyHttpError: ({ status, rawText, headers, parsed }) =>
        classifyExaHttpError(status, rawText, headers, parsed),
    };
  }

  private endpoint(config: ProviderConfig, path: string): string {
    return resolveProviderEndpoint(config, EXA_API_ROOT, path, EXA_SUFFIXES);
  }

  private async callSearch(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const query = requireNonBlankQuery(args, "query", "exa_search");
    const rawLimit = numberValue(args.limit) ?? numberArg(args, "numResults", 6);
    const limit = Math.min(100, Math.max(1, Math.round(rawLimit)));
    const searchType = stringArg(args, "type", "auto").trim() || "auto";
    const isLite = searchType === "lite";

    const includeDomains = cleanDomains(arrayArg(args, "includeDomains")).slice(0, 1200);
    const excludeDomains = cleanDomains(arrayArg(args, "excludeDomains")).slice(0, 1200);
    const rawCategory = stringArg(args, "category").trim();
    // Exa returns HTTP 400 when category="publication" is combined with includeDomains.
    const category = rawCategory === "publication" && includeDomains.length > 0 ? "" : rawCategory;
    const { contents, itemMaxChars } = buildExaSearchContents(args, isLite);

    const body: Record<string, unknown> = { query, type: searchType, numResults: limit };
    const objective = stringArg(args, "objective").trim();
    if (objective) body.objective = objective;
    if (category) body.category = category;
    if (includeDomains.length) body.includeDomains = includeDomains;
    if (excludeDomains.length) body.excludeDomains = excludeDomains;
    const startPub = stringArg(args, "startPublishedDate").trim();
    const endPub = stringArg(args, "endPublishedDate").trim();
    if (startPub) body.startPublishedDate = normalizeExaDate(startPub, "start", "exa_search startPublishedDate");
    if (endPub) body.endPublishedDate = normalizeExaDate(endPub, "end", "exa_search endPublishedDate");
    const userLocation = normalizeUserLocation(args.userLocation);
    if (userLocation !== undefined) body.userLocation = userLocation;
    if (contents) body.contents = contents;

    if (isLite) {
      if (args.moderation === true) body.moderation = true;
    } else {
      const startCrawl = stringArg(args, "startCrawlDate").trim();
      const endCrawl = stringArg(args, "endCrawlDate").trim();
      if (startCrawl) body.startCrawlDate = normalizeExaDate(startCrawl, "start", "exa_search startCrawlDate");
      if (endCrawl) body.endCrawlDate = normalizeExaDate(endCrawl, "end", "exa_search endCrawlDate");
      const includeText = stringArrayOrSingle(args, "includeText");
      const excludeText = stringArrayOrSingle(args, "excludeText");
      if (includeText.length) body.includeText = includeText;
      if (excludeText.length) body.excludeText = excludeText;
      if (isPlainObject(args.outputSchema)) body.outputSchema = args.outputSchema;
      const systemPrompt = stringArg(args, "systemPrompt").trim();
      if (systemPrompt) body.systemPrompt = systemPrompt;
      const additionalQueries = arrayArg(args, "additionalQueries").slice(0, 10);
      if (additionalQueries.length && EXA_DEEP_TYPES.has(searchType)) body.additionalQueries = additionalQueries;
      if (typeof args.moderation === "boolean") body.moderation = args.moderation;
    }

    const defaultTimeoutMs = EXA_DEEP_TYPES.has(searchType) ? 60_000 : body.outputSchema !== undefined ? 45_000 : 30_000;
    const data = await postProviderJson(
      this.endpoint(config, "/search"),
      { "x-api-key": key },
      body,
      this.httpOptions(timeoutOf(config, defaultTimeoutMs), context?.signal),
    );

    const items = Array.isArray(data.results)
      ? data.results.slice(0, limit).map((row) => normalizeItem(row, { maxChars: itemMaxChars, resolveRelative: true }))
      : [];
    // Exa warnings[] are developer-only; NEVER surface them to the model. Surface notices[] only.
    const noticeTexts = collectWarnings(data.notices);
    return {
      items,
      ...(noticeTexts.length ? { notices: data.notices, warnings: noticeTexts } : {}),
      ...(data.output !== undefined ? { output: data.output } : {}),
      ...(data.decisions !== undefined ? { decisions: data.decisions } : {}),
      ...(data.requestId !== undefined ? { requestId: data.requestId } : {}),
      ...(data.searchTime !== undefined ? { searchTime: data.searchTime } : {}),
      ...(data.costDollars !== undefined ? { costDollars: data.costDollars } : {}),
    };
  }

  private async callContents(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const hasUrls = args.url !== undefined || args.urls !== undefined;
    const ids = arrayArg(args, "ids").slice(0, 100);
    if (hasUrls && ids.length) throw new InvalidRequestError("exa_contents accepts url/urls or ids, not both");
    const body: Record<string, unknown> = {};
    let targets: string[];
    if (hasUrls) {
      targets = collectValidatedUrls(args, "exa_contents", 100);
      body.urls = targets;
    } else if (ids.length) {
      targets = [...new Set(ids)];
      body.ids = targets;
    } else {
      throw new InvalidRequestError("exa_contents requires url, urls, or ids");
    }

    let text = normalizeFlagOrObject(args.text);
    let highlights = normalizeFlagOrObject(args.highlights);
    const summary = normalizeSummaryOption(args.summary);
    const shorthandMax = numberValue(args.maxCharacters) ?? numberValue(args.textMaxCharacters);
    if (shorthandMax !== undefined) {
      const clamped = Math.max(1, Math.round(shorthandMax));
      if (text !== undefined) text = applyMaxCharacters(text, clamped);
      else if (highlights !== undefined) highlights = applyMaxCharacters(highlights, clamped);
      else if (summary === undefined) text = { maxCharacters: clamped };
    }
    if (text === undefined && highlights === undefined && summary === undefined) text = true;
    if (text !== undefined) body.text = text;
    if (highlights !== undefined) body.highlights = highlights;
    if (summary !== undefined) body.summary = summary;

    const rawMaxAgeHours = numberValue(args.maxAgeHours);
    const maxAgeHours = rawMaxAgeHours !== undefined ? Math.min(720, Math.max(-1, Math.round(rawMaxAgeHours))) : undefined;
    const livecrawl = stringArg(args, "livecrawl").trim() || undefined;
    const rawLivecrawlTimeout = numberValue(args.livecrawlTimeout);
    const livecrawlTimeout = rawLivecrawlTimeout !== undefined ? Math.min(90_000, Math.max(1, Math.round(rawLivecrawlTimeout))) : undefined;
    const snapshotAsOf = stringArg(args, "snapshotAsOf").trim() || undefined;
    const rawSubpages = numberValue(args.subpages);
    const subpages = rawSubpages !== undefined ? Math.min(100, Math.max(0, Math.round(rawSubpages))) : undefined;

    if (maxAgeHours !== undefined && livecrawl !== undefined) {
      throw new InvalidRequestError("exa_contents cannot combine maxAgeHours and livecrawl");
    }
    if (snapshotAsOf && (maxAgeHours !== undefined || livecrawl !== undefined || livecrawlTimeout !== undefined || subpages !== undefined || args.subpageTarget !== undefined)) {
      throw new InvalidRequestError("exa_contents snapshotAsOf cannot be combined with maxAgeHours, livecrawl, livecrawlTimeout, subpages, or subpageTarget");
    }
    if (snapshotAsOf) body.snapshotAsOf = snapshotAsOf;
    if (maxAgeHours !== undefined) body.maxAgeHours = maxAgeHours;
    if (livecrawl) body.livecrawl = livecrawl;
    if (livecrawlTimeout !== undefined) body.livecrawlTimeout = livecrawlTimeout;
    if (subpages !== undefined) body.subpages = subpages;
    if (typeof args.subpageTarget === "string" && args.subpageTarget.trim()) {
      body.subpageTarget = args.subpageTarget.trim();
    } else if (Array.isArray(args.subpageTarget)) {
      const subpageTargets = arrayArg(args, "subpageTarget").slice(0, 100);
      if (subpageTargets.length) body.subpageTarget = subpageTargets;
    }
    if (isPlainObject(args.extras)) {
      const extras = compactObject(args.extras);
      if (Object.keys(extras).length) body.extras = extras;
    }

    const defaultTimeoutMs = Math.max(
      targets.length > 1 || (subpages !== undefined && subpages > 0) ? 60_000 : 30_000,
      livecrawlTimeout !== undefined ? livecrawlTimeout + 15_000 : 0,
    );
    const data = await postProviderJson(
      this.endpoint(config, "/contents"),
      { "x-api-key": key },
      body,
      this.httpOptions(timeoutOf(config, defaultTimeoutMs), context?.signal),
    );

    const results = Array.isArray(data.results) ? data.results.map(objectRecord) : [];
    const statuses = Array.isArray(data.statuses) ? data.statuses.map(objectRecord) : [];
    const matcher = createRequestedUrlMatcher(targets);

    const batchPages: NormalizedFetchPage[] = [];
    const succeededTargets = new Set<string>();
    const unmatchedPages: Array<{ page: NormalizedFetchPage; rawUrl: string }> = [];

    for (const entry of results) {
      const rawId = stringValue(entry.id);
      const rawUrl = stringValue(entry.url);
      const matched = matcher.match(rawId, rawUrl);
      const url = matched ?? rawUrl ?? rawId ?? "";
      const finalUrl = rawUrl && rawUrl !== url ? rawUrl : undefined;
      const title = stringValue(entry.title)?.trim();
      const date = pickDate(entry, undefined, { resolveRelative: true });
      const pageBody = extractExaPageBody(entry);
      const rawLinks = Array.isArray(objectRecord(entry.extras).links) ? objectRecord(entry.extras).links as unknown[] : [];
      const links = rawLinks.slice(0, 50).map(formatExtractedLink).filter(Boolean);
      const hasFullText = Boolean(stringValue(entry.text)?.trim());
      if (!pageBody && !links.length) continue;

      const excerptOnly = !hasFullText && Boolean(pageBody);
      const page: NormalizedFetchPage = {
        url,
        ...(finalUrl ? { finalUrl } : {}),
        ...(title ? { title } : {}),
        ...(date ? { date } : {}),
        text: pageBody,
        ...(links.length ? { links } : {}),
        ...(excerptOnly ? { excerptOnly: true, coverage: "excerpt" as const } : { coverage: "full" as const }),
      };
      if (matched) {
        succeededTargets.add(matched);
        batchPages.push(page);
      } else if (rawUrl) {
        unmatchedPages.push({ page, rawUrl });
      } else {
        if (url) succeededTargets.add(url);
        batchPages.push(page);
      }
    }

    const batchErrors: NormalizedFetchPageError[] = [];
    const erroredTargets = new Set<string>();
    for (const statusEntry of statuses) {
      const parsedError = parseExaStatusError(statusEntry, matcher);
      if (!parsedError) continue;
      if (parsedError.url && (succeededTargets.has(parsedError.url) || erroredTargets.has(parsedError.url))) continue;
      if (parsedError.url) erroredTargets.add(parsedError.url);
      batchErrors.push(parsedError);
    }

    const missingTargets = targets.filter((t) => !succeededTargets.has(t) && !erroredTargets.has(t));
    if (unmatchedPages.length === 1 && missingTargets.length === 1) {
      const only = unmatchedPages[0]!;
      const targetReq = missingTargets[0]!;
      succeededTargets.add(targetReq);
      batchPages.push({ ...only.page, url: targetReq, finalUrl: only.rawUrl });
    } else {
      for (const item of unmatchedPages) {
        if (item.page.url) succeededTargets.add(item.page.url);
        batchPages.push(item.page);
      }
    }

    return finalizeBatchFetch({
      label: "Exa contents",
      requestedUrls: targets,
      pages: batchPages,
      errors: batchErrors,
      omittedMessage: "Exa contents returned no content",
      extra: {
        results,
        ...(statuses.length ? { statuses } : {}),
        ...(data.requestId !== undefined ? { requestId: data.requestId } : {}),
        ...(data.searchTime !== undefined ? { searchTime: data.searchTime } : {}),
        ...(data.costDollars !== undefined ? { costDollars: data.costDollars } : {}),
      },
    });
  }

  private async callAnswer(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const query = requireNonBlankQuery(args, "query", "exa_answer");
    const body: Record<string, unknown> = { query, stream: false };
    const model = stringArg(args, "model").trim();
    if (model) body.model = model;
    if (typeof args.text === "boolean") body.text = args.text;
    const systemPrompt = stringArg(args, "systemPrompt").trim();
    if (systemPrompt) body.systemPrompt = systemPrompt;
    if (isPlainObject(args.outputSchema)) body.outputSchema = args.outputSchema;
    const userLocation = normalizeUserLocation(args.userLocation);
    if (userLocation !== undefined) body.userLocation = userLocation;

    const data = await postProviderJson(
      this.endpoint(config, "/answer"),
      { "x-api-key": key },
      body,
      this.httpOptions(timeoutOf(config, 60_000), context?.signal),
    );
    const rawAnswer = data.answer;
    const answerText = typeof rawAnswer === "string"
      ? rawAnswer
      : rawAnswer !== undefined && rawAnswer !== null
        ? boundedJsonBlock(rawAnswer, DEFAULT_MAX_JOB_JSON_CHARS)
        : "";
    return {
      text: answerText,
      citations: normalizeExaCitations(data.citations),
      ...(rawAnswer !== undefined && typeof rawAnswer !== "string" ? { answer: rawAnswer } : {}),
      ...(data.requestId !== undefined ? { requestId: data.requestId } : {}),
      ...(data.costDollars !== undefined ? { costDollars: data.costDollars } : {}),
    };
  }

  private async callAgentRun(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const query = stringArg(args, "query").trim() || stringArg(args, "instructions").trim();
    if (!query) throw new InvalidRequestError("exa_agent_run requires instructions or query");

    const body: Record<string, unknown> = { query };
    const rawEffort = stringArg(args, "effort").trim();
    const rawModel = stringArg(args, "model").trim();
    if (rawEffort) {
      if (!EXA_AGENT_EFFORTS.has(rawEffort)) throw new InvalidRequestError(`exa_agent_run unsupported effort: ${rawEffort}`);
      body.effort = rawEffort;
    } else if (rawModel) {
      const mapped = EXA_LEGACY_MODEL_TO_EFFORT[rawModel] ?? rawModel;
      if (!EXA_AGENT_EFFORTS.has(mapped)) throw new InvalidRequestError(`exa_agent_run unsupported model/effort: ${rawModel}`);
      body.effort = mapped;
    }
    if (isPlainObject(args.outputSchema)) body.outputSchema = args.outputSchema;
    const systemPrompt = stringArg(args, "systemPrompt").trim();
    if (systemPrompt) body.systemPrompt = systemPrompt;
    if (args.previousRunId !== undefined && stringArg(args, "previousRunId").trim()) {
      body.previousRunId = validateJobId(args.previousRunId, "previousRunId");
    }

    const data = await postProviderJson(
      this.endpoint(config, "/agent/runs"),
      { "x-api-key": key },
      body,
      {
        ...this.httpOptions(timeoutOf(config, 30_000), context?.signal),
        guardNetworkDropAsUnknownAcceptance: { stopProviderFailover: true },
      },
    );
    const id = stringValue(data.id)?.trim() || stringValue(data.runId)?.trim() || "";
    if (!id) {
      throw new ProviderFaultError(
        "Exa agent run response did not include a verifiable run id; upstream acceptance is unknown",
        { scope: "provider", acceptance: "unknown", status: 502, maxKeyRetries: 0, stopProviderFailover: true },
      );
    }
    return formatAgentRunPayload(data, id);
  }

  private async callAgentRunStatus(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const runId = validateJobId(args.runId, "runId");
    const data = await getProviderJson(
      this.endpoint(config, `/agent/runs/${encodeURIComponent(runId)}`),
      { "x-api-key": key },
      this.httpOptions(timeoutOf(config, 30_000), context?.signal),
    );
    return formatAgentRunPayload(data, runId);
  }
}
