import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  HttpError, InvalidRequestError, PlanLimitError, ProviderFaultError, TargetPageError,
} from "../../errors.js";
import { extractPageStatus } from "../../fetching.js";
import { redact } from "../../provenance.js";
import type {
  NormalizedFetchPage, NormalizedFetchPageError, ProviderConfig,
} from "../../types.js";
import { stripPageAnchor } from "../../url-utils.js";
import {
  cleanDomains, collectValidatedUrls, DEFAULT_MAX_JSON_BYTES, endpointOf, formatExtractedLink,
  formatExtractedPage, MAX_FETCH_URL_LENGTH, parseRateLimitResetMs, READ_ONLY_OPEN, readLimitedText,
  searchTool, timeoutOf, type RestAdapter, type RestAdapterContext,
} from "../base.js";
import {
  arrayArg, DEFAULT_ITEM_TEXT_CHARS, normalizeItem, numberArg, numberValue, objectRecord, pickDate,
  stringArg, stringValue,
} from "../normalize.js";

const EXA_API_ROOT = "https://api.exa.ai";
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
const SAFE_ID_PATTERN = /^[A-Za-z0-9_.:-]+$/;
const FULL_TEXT_MAX_CHARS = 32_000;

const ACTION_OPEN = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function compactObject(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function normalizeExaDate(raw: string, bound: "start" | "end"): string {
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return bound === "start" ? `${trimmed}T00:00:00.000Z` : `${trimmed}T23:59:59.999Z`;
  }
  return trimmed;
}

function stringArrayOrSingle(args: Record<string, unknown>, name: string): string[] {
  const raw = args[name];
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed ? [trimmed] : [];
  }
  return arrayArg(args, name);
}

function normalizeUserLocation(raw: unknown): string | Record<string, unknown> | undefined {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    return trimmed.length === 2 ? trimmed.toUpperCase() : trimmed;
  }
  if (isPlainObject(raw)) {
    const out: Record<string, unknown> = {};
    const country = stringValue(raw.country)?.trim();
    if (country) out.country = country.length === 2 ? country.toUpperCase() : country;
    const latitude = numberValue(raw.latitude);
    if (latitude !== undefined) out.latitude = latitude;
    const longitude = numberValue(raw.longitude);
    if (longitude !== undefined) out.longitude = longitude;
    return Object.keys(out).length ? out : undefined;
  }
  return undefined;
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

function matchRequestedTarget(targets: readonly string[], ...candidates: Array<string | undefined>): string | undefined {
  const byCanonical = new Map<string, string>();
  const byNoSlash = new Map<string, string>();
  for (const target of targets) {
    const canonical = canonicalUrlKey(target);
    byCanonical.set(canonical, target);
    byNoSlash.set(stripTrailingSlash(canonical), target);
  }
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (!trimmed) continue;
    if (targets.includes(trimmed)) return trimmed;
    const canonical = canonicalUrlKey(trimmed);
    const matched = byCanonical.get(canonical) ?? byNoSlash.get(stripTrailingSlash(canonical));
    if (matched) return matched;
  }
  return undefined;
}

function parseExaError(text: string): { tag?: string; message: string } {
  const safeFallback = redact(text).slice(0, 500);
  try {
    const parsed = JSON.parse(text) as unknown;
    if (isPlainObject(parsed)) {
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
  } catch {
    // Fall back to redacted plain text.
  }
  return { message: safeFallback };
}

function classifyExaHttpError(status: number, text: string, headers: Headers): Error {
  const { tag, message } = parseExaError(text);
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
      });
    }
    if (effectiveTag === "X402_PAYMENT_REQUIRED") {
      return new HttpError(msg, 401);
    }
  }

  if (status === 403) {
    if (effectiveTag === "FEATURE_DISABLED" || effectiveTag?.startsWith("SNAPSHOT_")) {
      return new PlanLimitError(new HttpError(msg, 403));
    }
    if (effectiveTag === "PROHIBITED_CONTENT" || effectiveTag === "CONTENT_FILTER_ERROR") {
      return new ProviderFaultError(msg, {
        scope: "policy",
        acceptance: "not_accepted",
        status: 403,
        stopProviderFailover: true,
      });
    }
  }

  if (status === 400 && effectiveTag === "NUM_RESULTS_EXCEEDED") {
    return new PlanLimitError(new HttpError(msg, 400));
  }

  return new HttpError(msg, status, retryAfterMs);
}

async function exaRequestJson(
  url: string,
  init: RequestInit,
  options: { timeoutMs: number; signal?: AbortSignal | undefined },
): Promise<Record<string, unknown>> {
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  const response = await fetch(url, { ...init, redirect: "error", signal });
  const text = await readLimitedText(response, DEFAULT_MAX_JSON_BYTES, { throwOnLimit: response.ok });
  if (!response.ok) {
    throw classifyExaHttpError(response.status, text, response.headers);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new HttpError(
      `HTTP 502: non-JSON response (${redact(text).replace(/\s+/g, " ").slice(0, 120)})`,
      502,
      undefined,
      { noKeyRetry: true },
    );
  }
  if (!isPlainObject(parsed)) {
    throw new HttpError("HTTP 502: unexpected non-object JSON response", 502, undefined, { noKeyRetry: true });
  }
  return parsed;
}

function extractExaNotices(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    let text = "";
    if (typeof entry === "string") {
      text = entry.trim();
    } else if (isPlainObject(entry)) {
      text = stringValue(entry.message)?.trim() ?? stringValue(entry.code)?.trim() ?? "";
    }
    if (text && !seen.has(text)) {
      seen.add(text);
      out.push(text);
    }
  }
  return out;
}

function normalizeHighlightsOption(raw: unknown): true | Record<string, unknown> | undefined {
  if (raw === true) return true;
  if (!isPlainObject(raw)) return undefined;
  const cleaned = compactObject(raw);
  return Object.keys(cleaned).length ? cleaned : true;
}

function normalizeTextOption(raw: unknown): true | Record<string, unknown> | undefined {
  if (raw === true) return true;
  if (!isPlainObject(raw)) return undefined;
  const cleaned = compactObject(raw);
  return Object.keys(cleaned).length ? cleaned : true;
}

function normalizeSummaryOption(raw: unknown): Record<string, unknown> | undefined {
  if (raw === true) return {};
  if (!isPlainObject(raw)) return undefined;
  return compactObject(raw);
}

function applyMaxCharacters(
  option: true | Record<string, unknown>,
  maxCharacters: number,
): Record<string, unknown> {
  if (option === true) return { maxCharacters };
  return option.maxCharacters === undefined ? { ...option, maxCharacters } : option;
}

function requestedMaxCharsFrom(option: true | Record<string, unknown> | undefined): number | undefined {
  if (!option || option === true) return undefined;
  return numberValue(option.maxCharacters);
}

function buildExaSearchContents(args: Record<string, unknown>, isLite: boolean): {
  contents?: Record<string, unknown>;
  itemMaxChars: number;
} {
  const rawContents = isPlainObject(args.contents) ? args.contents : {};
  const explicitContentChoice =
    args.contents !== undefined
    || args.highlights !== undefined
    || args.text !== undefined
    || args.summary !== undefined
    || args.enableHighlights !== undefined
    || args.highlightsMaxCharacters !== undefined
    || args.textMaxCharacters !== undefined
    || args.maxCharacters !== undefined;

  let highlights = normalizeHighlightsOption(
    args.highlights !== undefined
      ? args.highlights
      : rawContents.highlights !== undefined
        ? rawContents.highlights
        : args.enableHighlights === true
          ? true
          : undefined,
  );
  const hlMaxChars = numberValue(args.highlightsMaxCharacters);
  if (hlMaxChars !== undefined) {
    highlights = applyMaxCharacters(highlights ?? true, Math.max(1, Math.round(hlMaxChars)));
  }

  let text = normalizeTextOption(args.text !== undefined ? args.text : rawContents.text);
  const txtMaxChars = numberValue(args.textMaxCharacters);
  if (txtMaxChars !== undefined) {
    text = applyMaxCharacters(text ?? true, Math.max(1, Math.round(txtMaxChars)));
  }

  const summary = normalizeSummaryOption(args.summary !== undefined ? args.summary : rawContents.summary);

  const shorthandMax = numberValue(args.maxCharacters);
  if (shorthandMax !== undefined) {
    const clamped = Math.max(1, Math.round(shorthandMax));
    if (text !== undefined) {
      text = applyMaxCharacters(text, clamped);
    } else if (highlights !== undefined) {
      highlights = applyMaxCharacters(highlights, clamped);
    } else if (summary === undefined) {
      highlights = { maxCharacters: clamped };
    }
  }

  if (!explicitContentChoice) {
    highlights = true;
  }

  const snapshotAsOf = stringValue(args.snapshotAsOf)?.trim()
    ?? stringValue(rawContents.snapshotAsOf)?.trim()
    ?? undefined;
  const rawMaxAgeHours = numberValue(args.maxAgeHours) ?? numberValue(rawContents.maxAgeHours);
  const maxAgeHours = rawMaxAgeHours !== undefined ? Math.min(720, Math.max(-1, Math.round(rawMaxAgeHours))) : undefined;
  const rawLivecrawlTimeout = numberValue(args.livecrawlTimeout) ?? numberValue(rawContents.livecrawlTimeout);
  const livecrawlTimeout = rawLivecrawlTimeout !== undefined
    ? Math.min(90_000, Math.max(1, Math.round(rawLivecrawlTimeout)))
    : undefined;
  const livecrawl = stringValue(args.livecrawl)?.trim() ?? stringValue(rawContents.livecrawl)?.trim() ?? undefined;
  const rawExtras = isPlainObject(args.extras)
    ? compactObject(args.extras)
    : isPlainObject(rawContents.extras)
      ? compactObject(rawContents.extras)
      : undefined;
  const extras = rawExtras && Object.keys(rawExtras).length ? rawExtras : undefined;

  const itemMaxChars = Math.max(
    DEFAULT_ITEM_TEXT_CHARS,
    text === true ? FULL_TEXT_MAX_CHARS : 0,
    requestedMaxCharsFrom(text) ?? 0,
    requestedMaxCharsFrom(highlights) ?? 0,
  );

  // Exa Lite rejects disallowed fields with HTTP 400 even when false, empty, or maxAgeHours: -1.
  if (isLite) {
    const stripLiteFalsy = (val: true | Record<string, unknown>): true | Record<string, unknown> => {
      if (val === true) return true;
      const cleaned: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val)) {
        if (v === false || v === undefined || v === null || v === "") continue;
        cleaned[k] = v;
      }
      return Object.keys(cleaned).length ? cleaned : true;
    };
    const liteContents: Record<string, unknown> = {};
    if (highlights !== undefined) liteContents.highlights = stripLiteFalsy(highlights);
    if (text !== undefined) liteContents.text = stripLiteFalsy(text);
    if (snapshotAsOf) liteContents.snapshotAsOf = snapshotAsOf;
    return {
      ...(Object.keys(liteContents).length ? { contents: liteContents } : {}),
      itemMaxChars,
    };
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
  return {
    ...(Object.keys(contents).length ? { contents } : {}),
    itemMaxChars,
  };
}

function parseExaStatusError(
  entry: Record<string, unknown>,
  targets: readonly string[],
): NormalizedFetchPageError | undefined {
  if (stringValue(entry.status)?.toLowerCase() !== "error") return undefined;
  const rawId = stringValue(entry.id);
  const rawUrl = stringValue(entry.url);
  const url = matchRequestedTarget(targets, rawId, rawUrl) ?? rawId ?? rawUrl ?? "";
  const errObj = objectRecord(entry.error);
  const tag = stringValue(errObj.tag)
    ?? (typeof entry.error === "string" && entry.error.trim() ? entry.error.trim() : undefined)
    ?? "CRAWL_UNKNOWN_ERROR";
  const detailMsg = stringValue(errObj.message)?.trim();
  const explicitStatus = typeof errObj.httpStatusCode === "number"
    && Number.isInteger(errObj.httpStatusCode)
    && errObj.httpStatusCode >= 400
    && errObj.httpStatusCode <= 599
    ? errObj.httpStatusCode
    : undefined;
  const crawlHttpMatch = tag.match(/^CRAWL_HTTP_([45]\d\d)$/i);
  // Keep CONTENT_NOT_CACHED and CRAWL_NOT_FOUND non-terminal (undefined status) so fetch_auto can fail over.
  const derivedStatus = explicitStatus
    ?? (crawlHttpMatch?.[1] ? Number(crawlHttpMatch[1]) : undefined)
    ?? (tag === "CRAWL_NOT_FOUND" || tag === "CONTENT_NOT_CACHED"
      ? undefined
      : extractPageStatus(errObj, `${tag} ${detailMsg ?? ""}`));
  const detail = detailMsg && detailMsg !== tag ? `${tag}: ${detailMsg}` : tag;
  return {
    url,
    error: `Exa contents failed: ${detail}${derivedStatus ? ` (HTTP ${derivedStatus})` : ""}`,
    ...(derivedStatus !== undefined ? { status: derivedStatus } : {}),
  };
}

function extractExaPageBody(entry: Record<string, unknown>): string {
  const parts: string[] = [];
  const summary = stringValue(entry.summary)?.trim();
  const text = stringValue(entry.text)?.trim();
  const highlights = Array.isArray(entry.highlights)
    ? entry.highlights.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map((item) => item.trim())
    : [];
  if (summary && (text || highlights.length)) {
    parts.push(`Summary:\n${summary}`);
  } else if (summary) {
    parts.push(summary);
  }
  if (text) {
    parts.push(text);
  } else if (highlights.length) {
    parts.push(highlights.join("\n\n"));
  }
  if (Array.isArray(entry.subpages) && entry.subpages.length) {
    const subSections: string[] = [];
    for (const rawSub of entry.subpages) {
      const sub = objectRecord(rawSub);
      const subUrl = stringValue(sub.url);
      const subTitle = stringValue(sub.title);
      const subText = stringValue(sub.text)?.trim()
        ?? (Array.isArray(sub.highlights)
          ? sub.highlights.filter((h): h is string => typeof h === "string" && Boolean(h.trim())).join("\n")
          : "")
        ?? stringValue(sub.summary)?.trim()
        ?? "";
      if (!subText) continue;
      const heading = [subTitle ? `## ${subTitle}` : "", subUrl ? `URL: ${subUrl}` : ""].filter(Boolean).join("\n");
      subSections.push([heading, subText].filter(Boolean).join("\n"));
    }
    if (subSections.length) parts.push(subSections.join("\n\n"));
  }
  return parts.join("\n\n").trim();
}

function extractExaPageLinks(entry: Record<string, unknown>): string[] {
  const extras = objectRecord(entry.extras);
  const rawLinks = Array.isArray(extras.links) ? extras.links : [];
  return rawLinks.slice(0, 50).map(formatExtractedLink).filter(Boolean);
}

function normalizeExaCitations(raw: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(raw)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const entry of raw) {
    const rec = objectRecord(entry);
    const url = stringValue(rec.url)?.trim();
    if (!url) continue;
    const title = stringValue(rec.title)?.trim();
    const date = pickDate(rec);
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
  const id = stringValue(data.id) ?? fallbackId ?? "";
  const status = stringValue(data.status) ?? "unknown";
  const output = isPlainObject(data.output) ? data.output : undefined;
  const outputText = output ? stringValue(output.text)?.trim() : undefined;
  const outputStructured = output?.structured;
  const citations = output ? collectAgentGroundingCitations(output) : [];
  const errObj = isPlainObject(data.error) ? data.error : undefined;
  const errMsg = errObj ? (stringValue(errObj.message) ?? stringValue(errObj.code)) : stringValue(data.error);

  let text: string;
  if (outputText) {
    text = outputText;
  } else if (outputStructured !== undefined && outputStructured !== null) {
    text = typeof outputStructured === "string" ? outputStructured : JSON.stringify(outputStructured, null, 2);
  } else if (errMsg) {
    text = `Exa agent run ${id || "(unknown)"} (${status}): ${errMsg}`;
  } else {
    text = `Exa agent run ${id || "(unknown)"}: status=${status}`;
  }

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

const CONTENTS_OBJECT_SCHEMA = {
  type: "object",
  properties: {
    highlights: {
      oneOf: [
        { type: "boolean" },
        {
          type: "object",
          properties: {
            query: { type: "string" },
            maxCharacters: { type: "integer", minimum: 1, maximum: 1_000_000 },
          },
          additionalProperties: true,
        },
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
        {
          type: "object",
          properties: {
            query: { type: "string" },
            schema: { type: "object" },
          },
          additionalProperties: true,
        },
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

const CONTENTS_TOOL: Tool = {
  name: "exa_contents",
  title: "Exa Contents",
  description: "Extract clean page text, query-focused highlights, or LLM summaries from 1-100 URLs or Exa document IDs via POST /contents.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", minLength: 1, maxLength: MAX_FETCH_URL_LENGTH, description: "Single public http(s) URL" },
      urls: {
        type: "array",
        minItems: 1,
        maxItems: 100,
        items: { type: "string", minLength: 1, maxLength: MAX_FETCH_URL_LENGTH },
        description: "Up to 100 public http(s) URLs to extract",
      },
      ids: {
        type: "array",
        minItems: 1,
        maxItems: 100,
        items: { type: "string", minLength: 1 },
        description: "Up to 100 Exa document IDs (mutually exclusive with url/urls)",
      },
      text: CONTENTS_OBJECT_SCHEMA.properties.text,
      highlights: CONTENTS_OBJECT_SCHEMA.properties.highlights,
      summary: CONTENTS_OBJECT_SCHEMA.properties.summary,
      maxCharacters: { type: "integer", minimum: 1, maximum: 5_000_000, description: "Shorthand max character limit for extracted text or highlights" },
      maxAgeHours: { type: "integer", minimum: -1, maximum: 720, description: "Cache staleness in hours (-1 cache-only, 0 live, 1-720 max age; omit for cache with live fallback)" },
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
};

const ANSWER_TOOL: Tool = {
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
      userLocation: {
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
      },
    },
    required: ["query"],
    additionalProperties: false,
  },
  annotations: READ_ONLY_OPEN,
};

const AGENT_RUN_TOOL: Tool = {
  name: "exa_agent_run",
  title: "Exa Agent Run",
  description: "Start an asynchronous Exa Agent research run (POST /agent/runs). Returns a runId to poll via exa_agent_run_status.",
  inputSchema: {
    type: "object",
    properties: {
      instructions: { type: "string", minLength: 1, description: "Research instructions or task prompt (sent as Agent API query)" },
      query: { type: "string", minLength: 1, description: "Alias for instructions" },
      model: {
        type: "string",
        description: "Effort level (minimal|low|medium|high|xhigh|auto|ultra) or legacy research model alias (exa-research-fast|exa-research|exa-research-pro)",
      },
      effort: {
        type: "string",
        enum: ["minimal", "low", "medium", "high", "xhigh", "auto", "ultra"],
        description: "Agent effort level (default auto)",
      },
      outputSchema: { type: "object", description: "Optional JSON Schema for structured output" },
      systemPrompt: { type: "string", description: "Optional system prompt" },
      previousRunId: { type: "string", minLength: 1, description: "Optional previous run ID to continue" },
    },
    additionalProperties: false,
  },
  annotations: ACTION_OPEN,
};

const AGENT_RUN_STATUS_TOOL: Tool = {
  name: "exa_agent_run_status",
  title: "Exa Agent Run Status",
  description: "Poll status and retrieve output of an Exa Agent run via GET /agent/runs/{id}.",
  inputSchema: {
    type: "object",
    properties: {
      runId: { type: "string", minLength: 1, description: "Agent run ID returned by exa_agent_run" },
    },
    required: ["runId"],
    additionalProperties: false,
  },
  annotations: READ_ONLY_OPEN,
};

export class ExaAdapter implements RestAdapter {
  tools(): Tool[] {
    const search = searchTool(
      "exa_search",
      "Exa Search",
      "Search Exa's neural/hybrid web index via POST /search. Supports lite, auto, and deep modes, path-prefixed domain filters, date bounds, highlights, full text, summaries, and structured output.",
      {
        limit: { type: "integer", minimum: 1, maximum: 100, default: 6, description: "Number of results (1-100, mapped to numResults)" },
        type: {
          type: "string",
          enum: [...EXA_SEARCH_TYPES],
          default: "auto",
          description: "Search mode: lite (fastest, cache-only), auto (default), deep-lite, deep, fast, neural, or instant",
        },
        category: {
          type: "string",
          enum: [...EXA_CATEGORIES],
          description: "Optional content category filter (publication is automatically omitted when includeDomains is set)",
        },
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
        userLocation: {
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
        },
        moderation: { type: "boolean", description: "Enable content moderation filtering" },
      },
    );
    return [search, CONTENTS_TOOL, ANSWER_TOOL, AGENT_RUN_TOOL, AGENT_RUN_STATUS_TOOL];
  }

  async call(
    tool: string,
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    switch (tool) {
      case "exa_search":
        return this.callSearch(args, key, config, context);
      case "exa_contents":
        return this.callContents(args, key, config, context);
      case "exa_answer":
        return this.callAnswer(args, key, config, context);
      case "exa_agent_run":
        return this.callAgentRun(args, key, config, context);
      case "exa_agent_run_status":
        return this.callAgentRunStatus(args, key, config, context);
      default:
        throw new InvalidRequestError(`Unknown Exa tool: ${tool}`);
    }
  }

  private async callSearch(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const query = stringArg(args, "query").trim();
    if (!query) throw new InvalidRequestError("exa_search requires a non-empty query");
    const rawLimit = numberValue(args.limit) ?? numberArg(args, "numResults", 6);
    const limit = Math.min(100, Math.max(1, Math.round(rawLimit)));
    const searchType = stringArg(args, "type", "auto").trim() || "auto";
    const isLite = searchType === "lite";

    const includeDomains = cleanDomains(arrayArg(args, "includeDomains")).slice(0, 1200);
    const excludeDomains = cleanDomains(arrayArg(args, "excludeDomains")).slice(0, 1200);
    const rawCategory = stringArg(args, "category").trim();
    // Exa returns HTTP 400 when category="publication" is combined with includeDomains.
    const category = rawCategory === "publication" && includeDomains.length > 0 ? "" : rawCategory;

    const startPublishedDate = stringArg(args, "startPublishedDate").trim();
    const endPublishedDate = stringArg(args, "endPublishedDate").trim();
    const userLocation = normalizeUserLocation(args.userLocation);
    const objective = stringArg(args, "objective").trim();
    const { contents, itemMaxChars } = buildExaSearchContents(args, isLite);

    const body: Record<string, unknown> = {
      query,
      type: searchType,
      numResults: limit,
    };
    if (objective) body.objective = objective;
    if (category) body.category = category;
    if (includeDomains.length) body.includeDomains = includeDomains;
    if (excludeDomains.length) body.excludeDomains = excludeDomains;
    if (startPublishedDate) body.startPublishedDate = normalizeExaDate(startPublishedDate, "start");
    if (endPublishedDate) body.endPublishedDate = normalizeExaDate(endPublishedDate, "end");
    if (userLocation !== undefined) body.userLocation = userLocation;
    if (contents) body.contents = contents;

    if (isLite) {
      // Strictly omit disallowed keys and false booleans on Exa Lite.
      if (args.moderation === true) body.moderation = true;
    } else {
      const startCrawlDate = stringArg(args, "startCrawlDate").trim();
      const endCrawlDate = stringArg(args, "endCrawlDate").trim();
      const includeText = stringArrayOrSingle(args, "includeText");
      const excludeText = stringArrayOrSingle(args, "excludeText");
      const systemPrompt = stringArg(args, "systemPrompt").trim();
      const additionalQueries = arrayArg(args, "additionalQueries").slice(0, 10);

      if (startCrawlDate) body.startCrawlDate = normalizeExaDate(startCrawlDate, "start");
      if (endCrawlDate) body.endCrawlDate = normalizeExaDate(endCrawlDate, "end");
      if (includeText.length) body.includeText = includeText;
      if (excludeText.length) body.excludeText = excludeText;
      if (isPlainObject(args.outputSchema)) body.outputSchema = args.outputSchema;
      if (systemPrompt) body.systemPrompt = systemPrompt;
      if (additionalQueries.length && EXA_DEEP_TYPES.has(searchType)) body.additionalQueries = additionalQueries;
      if (typeof args.moderation === "boolean") body.moderation = args.moderation;
    }

    const defaultTimeoutMs = EXA_DEEP_TYPES.has(searchType)
      ? 60_000
      : body.outputSchema !== undefined
        ? 45_000
        : 30_000;
    const data = await exaRequestJson(endpointOf(config, EXA_API_ROOT, "/search"), {
      method: "POST",
      headers: { "x-api-key": key, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }, {
      timeoutMs: timeoutOf(config, defaultTimeoutMs),
      signal: context?.signal,
    });

    const items = Array.isArray(data.results)
      ? data.results.slice(0, limit).map((row) => normalizeItem(row, { maxChars: itemMaxChars }))
      : [];
    // Exa warnings[] are developer-only; NEVER surface them to the model. Surface notices[] only.
    const noticeTexts = extractExaNotices(data.notices);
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
    if (hasUrls && ids.length) {
      throw new InvalidRequestError("exa_contents accepts url/urls or ids, not both");
    }
    let targets: string[];
    const body: Record<string, unknown> = {};
    if (hasUrls) {
      targets = collectValidatedUrls(args, "exa_contents", 100);
      body.urls = targets;
    } else if (ids.length) {
      targets = [...new Set(ids)];
      body.ids = targets;
    } else {
      throw new InvalidRequestError("exa_contents requires url, urls, or ids");
    }

    let text = normalizeTextOption(args.text);
    let highlights = normalizeHighlightsOption(args.highlights);
    const summary = normalizeSummaryOption(args.summary);
    const shorthandMax = numberValue(args.maxCharacters) ?? numberValue(args.textMaxCharacters);
    if (shorthandMax !== undefined) {
      const clamped = Math.max(1, Math.round(shorthandMax));
      if (text !== undefined) {
        text = applyMaxCharacters(text, clamped);
      } else if (highlights !== undefined) {
        highlights = applyMaxCharacters(highlights, clamped);
      } else if (summary === undefined) {
        text = { maxCharacters: clamped };
      }
    }
    if (text === undefined && highlights === undefined && summary === undefined) {
      text = true;
    }
    if (text !== undefined) body.text = text;
    if (highlights !== undefined) body.highlights = highlights;
    if (summary !== undefined) body.summary = summary;

    const rawMaxAgeHours = numberValue(args.maxAgeHours);
    const maxAgeHours = rawMaxAgeHours !== undefined ? Math.min(720, Math.max(-1, Math.round(rawMaxAgeHours))) : undefined;
    const livecrawl = stringArg(args, "livecrawl").trim() || undefined;
    const rawLivecrawlTimeout = numberValue(args.livecrawlTimeout);
    const livecrawlTimeout = rawLivecrawlTimeout !== undefined
      ? Math.min(90_000, Math.max(1, Math.round(rawLivecrawlTimeout)))
      : undefined;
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
    const data = await exaRequestJson(endpointOf(config, EXA_API_ROOT, "/contents"), {
      method: "POST",
      headers: { "x-api-key": key, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }, {
      timeoutMs: timeoutOf(config, defaultTimeoutMs),
      signal: context?.signal,
    });

    const results = Array.isArray(data.results) ? data.results.map(objectRecord) : [];
    const statuses = Array.isArray(data.statuses) ? data.statuses.map(objectRecord) : [];

    const batchPages: NormalizedFetchPage[] = [];
    const succeededTargets = new Set<string>();
    const unmatchedPages: Array<{ page: NormalizedFetchPage; rawUrl: string }> = [];
    for (const entry of results) {
      const rawId = stringValue(entry.id);
      const rawUrl = stringValue(entry.url);
      const matched = matchRequestedTarget(targets, rawId, rawUrl);
      const url = matched ?? rawUrl ?? rawId ?? "";
      const finalUrl = rawUrl && rawUrl !== url ? rawUrl : undefined;
      const title = stringValue(entry.title)?.trim();
      const date = pickDate(entry);
      const pageBody = extractExaPageBody(entry);
      const links = extractExaPageLinks(entry);
      const hasFullText = Boolean(stringValue(entry.text)?.trim());
      if (!pageBody && !links.length) continue;
      const page: NormalizedFetchPage = {
        url,
        ...(finalUrl ? { finalUrl } : {}),
        ...(title ? { title } : {}),
        ...(date ? { date } : {}),
        text: pageBody,
        ...(links.length ? { links } : {}),
        ...(!hasFullText && pageBody ? { excerptOnly: true } : {}),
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
      const parsedError = parseExaStatusError(statusEntry, targets);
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
    for (const target of targets) {
      if (!succeededTargets.has(target) && !erroredTargets.has(target)) {
        erroredTargets.add(target);
        batchErrors.push({ url: target, error: "Exa contents returned no content" });
      }
    }

    if (batchPages.length === 0) {
      const first = batchErrors[0];
      const sharedStatus = batchErrors.length === 1
        ? first?.status
        : batchErrors.every((e) => e.status !== undefined && e.status === first?.status)
          ? first?.status
          : undefined;
      const message = first?.error ?? "Exa contents returned no content for the target";
      throw new TargetPageError(message, sharedStatus, batchErrors);
    }

    const sections = batchPages.map((page) => formatExtractedPage({
      url: page.finalUrl ?? page.url,
      body: page.text,
      ...(page.title ? { title: page.title } : {}),
      ...(page.date ? { date: page.date } : {}),
      ...(page.links?.length ? { links: page.links } : {}),
    }));

    return {
      text: sections.join("\n\n---\n\n"),
      batchPages,
      batchErrors,
      results,
      ...(statuses.length ? { statuses } : {}),
      ...(data.requestId !== undefined ? { requestId: data.requestId } : {}),
      ...(data.searchTime !== undefined ? { searchTime: data.searchTime } : {}),
      ...(data.costDollars !== undefined ? { costDollars: data.costDollars } : {}),
    };
  }

  private async callAnswer(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const query = stringArg(args, "query").trim();
    if (!query) throw new InvalidRequestError("exa_answer requires a non-empty query");
    const body: Record<string, unknown> = { query, stream: false };
    const model = stringArg(args, "model").trim();
    if (model) body.model = model;
    if (typeof args.text === "boolean") body.text = args.text;
    const systemPrompt = stringArg(args, "systemPrompt").trim();
    if (systemPrompt) body.systemPrompt = systemPrompt;
    if (isPlainObject(args.outputSchema)) body.outputSchema = args.outputSchema;
    const userLocation = normalizeUserLocation(args.userLocation);
    if (userLocation !== undefined) body.userLocation = userLocation;

    const data = await exaRequestJson(endpointOf(config, EXA_API_ROOT, "/answer"), {
      method: "POST",
      headers: { "x-api-key": key, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }, {
      timeoutMs: timeoutOf(config, 60_000),
      signal: context?.signal,
    });

    const rawAnswer = data.answer;
    const answerText = typeof rawAnswer === "string"
      ? rawAnswer
      : rawAnswer !== undefined && rawAnswer !== null
        ? JSON.stringify(rawAnswer, null, 2)
        : "";
    const citations = normalizeExaCitations(data.citations);
    return {
      text: answerText,
      citations,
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
      if (!EXA_AGENT_EFFORTS.has(rawEffort)) {
        throw new InvalidRequestError(`exa_agent_run unsupported effort: ${rawEffort}`);
      }
      body.effort = rawEffort;
    } else if (rawModel) {
      const mapped = EXA_LEGACY_MODEL_TO_EFFORT[rawModel] ?? rawModel;
      if (!EXA_AGENT_EFFORTS.has(mapped)) {
        throw new InvalidRequestError(`exa_agent_run unsupported model/effort: ${rawModel}`);
      }
      body.effort = mapped;
    }
    if (isPlainObject(args.outputSchema)) body.outputSchema = args.outputSchema;
    const systemPrompt = stringArg(args, "systemPrompt").trim();
    if (systemPrompt) body.systemPrompt = systemPrompt;
    const previousRunId = stringArg(args, "previousRunId").trim();
    if (previousRunId) {
      if (!SAFE_ID_PATTERN.test(previousRunId) || previousRunId === "." || previousRunId === ".." || previousRunId.includes("..")) {
        throw new InvalidRequestError("exa_agent_run previousRunId contains invalid characters");
      }
      body.previousRunId = previousRunId;
    }

    const data = await exaRequestJson(endpointOf(config, EXA_API_ROOT, "/agent/runs"), {
      method: "POST",
      headers: { "x-api-key": key, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }, {
      timeoutMs: timeoutOf(config, 30_000),
      signal: context?.signal,
    });

    return formatAgentRunPayload(data);
  }

  private async callAgentRunStatus(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const runId = stringArg(args, "runId").trim();
    if (!runId || !SAFE_ID_PATTERN.test(runId) || runId === "." || runId === ".." || runId.includes("..")) {
      throw new InvalidRequestError("exa_agent_run_status requires a valid runId");
    }

    const data = await exaRequestJson(
      endpointOf(config, EXA_API_ROOT, `/agent/runs/${encodeURIComponent(runId)}`),
      {
        method: "GET",
        headers: { "x-api-key": key },
      },
      {
        timeoutMs: timeoutOf(config, 30_000),
        signal: context?.signal,
      },
    );

    return formatAgentRunPayload(data, runId);
  }
}
