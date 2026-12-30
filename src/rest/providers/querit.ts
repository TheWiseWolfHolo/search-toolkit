import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { HttpError, InvalidRequestError, keyFaultStatusFromToolText } from "../../errors.js";
import { extractPageStatus } from "../../fetching.js";
import { redact } from "../../provenance.js";
import type { NormalizedFetchPage, NormalizedFetchPageError, ProviderConfig, SearchItem } from "../../types.js";
import {
  cleanHosts, collectValidatedUrls, searchTool, timeoutOf,
  type RestAdapter, type RestAdapterContext,
} from "../base.js";
import { createRequestedUrlMatcher, finalizeBatchFetch, type RequestedUrlMatcher } from "../batch-fetch.js";
import { postProviderJson, resolveProviderEndpoint } from "../http.js";
import {
  arrayArg, DEFAULT_ITEM_TEXT_CHARS, normalizeItem, numberArg, numberValue, objectRecord, pickDate, stringArg,
  stringValue,
} from "../normalize.js";
import { READ_ONLY_OPEN, requireNonBlankQuery } from "../schema.js";

const QUERIT_ROOT = "https://api.querit.ai";
const QUERIT_KNOWN_SUFFIXES = [
  "/v1/search",
  "/v1/contents",
  "/search",
  "/contents",
  "/v1",
] as const;

// Querit's filters.timeRange.date takes d1/w1/m1/y1; the toolkit's freshness words map onto them.
const QUERIT_TIME: Record<string, string> = { day: "d1", week: "w1", month: "m1", year: "y1" };
const NEED_CONTENT_MAX_CHARS = 32_000;
const CONTENTS_FORMATS = new Set(["markdown", "text", "html"]);
const RESOURCE_TAGS = new Set(["github", "qa"]);
const RANK_PREFERENCES = new Set(["relevance", "freshness"]);
const QUERIT_DATE_KEYS = [
  "publishTime",
  "publish_time",
  "published_at",
  "publishedAt",
  "published_date",
  "publish_date",
  "page_time",
  "page_age",
  "published",
  "date",
] as const;

export interface QueritCost {
  currency: string;
  total: number;
}

const CONTENTS_TOOL: Tool = {
  name: "querit_contents",
  title: "Querit Contents",
  description: "Extract clean page content from 1-10 known URLs through Querit's /v1/contents API (supports markdown/text/html, metadata, crawlTimeout, and query highlights).",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", minLength: 1, description: "Single public http(s) URL" },
      urls: { type: "array", minItems: 1, maxItems: 10, items: { type: "string", minLength: 1 } },
      format: { type: "string", enum: ["markdown", "text", "html"], default: "markdown", description: "Output format (default markdown)" },
      crawlTimeout: { type: "integer", minimum: 1, maximum: 60, default: 10, description: "Per-page crawl timeout in seconds (1-60, default 10)" },
      extrasMeta: { type: "boolean", default: true, description: "Return page title, publishTime, siteName, and siteIcon under extrasMeta" },
      contentMaxChars: { type: "integer", minimum: 1, maximum: 1_000_000, description: "Max Unicode characters of content returned per URL" },
      highlights: { type: "boolean", description: "Request query-relevant fragments from each page" },
      highlightsQuery: { type: "string", minLength: 1, description: "Guiding query for highlight extraction (implies highlights)" },
      highlightsMaxCharacters: { type: "integer", minimum: 100, maximum: 8_000, description: "Max highlight characters per URL (100-8000; implies highlights)" },
    },
    additionalProperties: false,
  },
  annotations: READ_ONLY_OPEN,
};

function parseQueritCost(raw: unknown): QueritCost | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const currency = stringValue(rec.currency);
  const total = typeof rec.total === "number" && Number.isFinite(rec.total) ? rec.total : undefined;
  if (!currency || total === undefined) return undefined;
  return { currency, total };
}

function buildHighlightsArg(args: Record<string, unknown>, objectOnly: boolean): boolean | Record<string, unknown> | undefined {
  if (args.highlights && typeof args.highlights === "object" && !Array.isArray(args.highlights)) {
    const raw = args.highlights as Record<string, unknown>;
    const obj: Record<string, unknown> = {};
    const q = stringValue(raw.query)?.trim();
    if (q) obj.query = q;
    if (typeof raw.maxCharacters === "number" && Number.isFinite(raw.maxCharacters)) {
      obj.maxCharacters = Math.min(8_000, Math.max(100, Math.round(raw.maxCharacters)));
    }
    return Object.keys(obj).length ? obj : (objectOnly ? {} : true);
  }
  const hQuery = stringArg(args, "highlightsQuery").trim();
  const hMax = typeof args.highlightsMaxCharacters === "number" && Number.isFinite(args.highlightsMaxCharacters)
    ? Math.min(8_000, Math.max(100, Math.round(args.highlightsMaxCharacters)))
    : undefined;
  if (hQuery || hMax !== undefined) {
    return {
      ...(hQuery ? { query: hQuery } : {}),
      ...(hMax !== undefined ? { maxCharacters: hMax } : {}),
    };
  }
  if (args.highlights === true) return objectOnly ? {} : true;
  return undefined;
}

function joinStringList(value: unknown, separator: string): string {
  if (!Array.isArray(value) || !value.length) return "";
  return value
    .map((entry) => typeof entry === "string"
      ? entry
      : stringValue(objectRecord(entry).text) ?? stringValue(objectRecord(entry).content) ?? "")
    .map((part) => part.trim())
    .filter(Boolean)
    .join(separator);
}

export class QueritAdapter implements RestAdapter {
  tools(): Tool[] {
    return [searchTool(
      "querit_search",
      "Querit Search",
      "Search with Querit's filtered web search API. Supports vertical presets (code, finance), highlights, ranking preference, and optional body text.",
      {
        sitesInclude: { type: "array", items: { type: "string" } },
        sitesExclude: { type: "array", items: { type: "string" } },
        countries: { type: "array", items: { type: "string" }, description: "Lowercase full English country names (e.g. [\"united states\", \"japan\"])" },
        languages: { type: "array", items: { type: "string" }, description: "Lowercase full English language names (e.g. [\"english\", \"japanese\"])" },
        timeRange: { type: "string", description: "day, week, month, year (or d1, w1, m1, y1, or a YYYY-MM-DDtoYYYY-MM-DD range)" },
        vertical: { type: "string", enum: ["code", "finance"], description: "Optional vertical search index (sent under filters.vertical)" },
        resourceTags: { type: "array", items: { type: "string", enum: ["github", "qa"] }, description: "Sub-tags for vertical=\"code\" (allowed: github, qa)" },
        rankPreference: { type: "string", enum: ["relevance", "freshness"], description: "Ranking boost (not supported with vertical=\"code\")" },
        needContent: { type: "boolean", default: false, description: "Return extracted body text in each result's sentence array" },
        contentMaxChars: { type: "integer", minimum: 1, maximum: 1_000_000, description: "Max Unicode characters of body text per result when needContent=true" },
        highlights: { type: "boolean", description: "Request query-relevant fragments from result body text" },
        highlightsQuery: { type: "string", minLength: 1, description: "Guiding keyword for highlights (implies highlights)" },
        highlightsMaxCharacters: { type: "integer", minimum: 100, maximum: 8_000, description: "Max characters per highlight fragment (100-8000; implies highlights)" },
        needMarkdown: { type: "boolean", default: false, description: "Enterprise only: request snippet_markdown and content_markdown when available" },
        chunksPerDoc: { type: "integer", minimum: 1, maximum: 10, description: "Deprecated: migrate to highlights. Summary chunks per document (free/PAYG max 1, Enterprise max 3)" },
      },
    ), CONTENTS_TOOL];
  }

  async call(
    tool: string,
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    if (tool === "querit_contents") return this.callContents(args, key, config, context);
    if (tool !== "querit_search") {
      throw new InvalidRequestError(`Unsupported Querit tool: ${tool}`);
    }
    const query = requireNonBlankQuery(args, "query", "querit_search");
    const limit = Math.min(20, Math.max(1, Math.round(numberArg(args, "limit", 6))));
    const body: Record<string, unknown> = { query, count: limit };
    const filters: Record<string, unknown> = {};
    const include = cleanHosts(arrayArg(args, "sitesInclude"));
    const exclude = cleanHosts(arrayArg(args, "sitesExclude"));
    if (include.length || exclude.length) filters.sites = { ...(include.length ? { include } : {}), ...(exclude.length ? { exclude } : {}) };
    const countries = arrayArg(args, "countries").map((c) => c.trim().toLowerCase()).filter(Boolean);
    const languages = arrayArg(args, "languages").map((l) => l.trim().toLowerCase()).filter(Boolean);
    if (countries.length) filters.geo = { countries: { include: countries } };
    if (languages.length) filters.languages = { include: languages };
    const timeRange = stringArg(args, "timeRange").trim();
    if (timeRange) filters.timeRange = { date: QUERIT_TIME[timeRange.toLowerCase()] ?? timeRange };
    const vertical = stringArg(args, "vertical").trim().toLowerCase();
    if (vertical) filters.vertical = vertical;
    const rawResourceTags = arrayArg(args, "resourceTags").map((tag) => tag.trim().toLowerCase()).filter(Boolean);
    const invalidTag = rawResourceTags.find((tag) => !RESOURCE_TAGS.has(tag));
    if (invalidTag) {
      throw new InvalidRequestError(`querit_search resourceTags must only contain "github" or "qa" (got "${invalidTag}")`);
    }
    const resourceTags = rawResourceTags;
    if (resourceTags.length) {
      if (vertical !== "code") {
        throw new InvalidRequestError("querit_search resourceTags requires vertical=\"code\"");
      }
      filters.resourceTags = { include: resourceTags };
    }
    if (Object.keys(filters).length) body.filters = filters;

    const rankPreference = stringArg(args, "rankPreference").trim().toLowerCase();
    if (rankPreference) {
      if (!RANK_PREFERENCES.has(rankPreference)) {
        throw new InvalidRequestError(`querit_search rankPreference must be "relevance" or "freshness"`);
      }
      if (vertical === "code") {
        throw new InvalidRequestError("querit_search does not support rankPreference with vertical=\"code\"");
      }
      body.rank = { preference: rankPreference };
    }

    const needContent = args.needContent === true;
    if (needContent) body.needContent = true;
    if (typeof args.contentMaxChars === "number" && Number.isFinite(args.contentMaxChars)) {
      body.contentMaxChars = Math.min(1_000_000, Math.max(1, Math.round(args.contentMaxChars)));
    }
    if (args.needMarkdown === true) body.needMarkdown = true;
    const highlights = buildHighlightsArg(args, false);
    if (highlights !== undefined) body.highlights = highlights;
    if (typeof args.chunksPerDoc === "number" && Number.isFinite(args.chunksPerDoc)) {
      body.chunksPerDoc = Math.round(args.chunksPerDoc);
    }

    const data = await postProviderJson(
      resolveProviderEndpoint(config, QUERIT_ROOT, "/v1/search", QUERIT_KNOWN_SUFFIXES),
      { Authorization: `Bearer ${key}` },
      body,
      {
        timeoutMs: timeoutOf(config, needContent || highlights !== undefined ? 30_000 : 15_000),
        signal: context?.signal,
        providerLabel: "Querit",
        checkBusinessError: checkQueritBusinessError,
      },
    );
    const results = (data.results as Record<string, unknown> | undefined)?.result;
    const maxChars = needContent || highlights !== undefined ? NEED_CONTENT_MAX_CHARS : DEFAULT_ITEM_TEXT_CHARS;
    const cost = parseQueritCost(data.cost);
    const items: SearchItem[] = Array.isArray(results)
      ? results.slice(0, limit).map((row) => {
          const rec = objectRecord(row);
          const meta = objectRecord(rec.extrasMeta);
          const contentMarkdown = stringValue(rec.content_markdown)?.trim() ?? "";
          const sentenceText = joinStringList(rec.sentence, " ");
          const highlightsText = joinStringList(rec.highlights, "\n\n");
          const snippetMarkdown = joinStringList(rec.snippet_markdown, "\n\n");
          const chunkText = joinStringList(rec.chunks, "\n\n");
          const preferredText = needContent
            ? (contentMarkdown || sentenceText || chunkText || highlightsText || snippetMarkdown)
            : highlights !== undefined
              ? (highlightsText || snippetMarkdown || chunkText || contentMarkdown || sentenceText)
              : (snippetMarkdown || chunkText || highlightsText);
          const base = preferredText
            ? normalizeItem({ ...rec, text: preferredText }, { dateKeys: QUERIT_DATE_KEYS, maxChars })
            : normalizeItem(row, { dateKeys: QUERIT_DATE_KEYS, maxChars });
          const score = numberValue(rec.score) ?? numberValue(rec.relevance_score) ?? numberValue(rec.rerank_score);
          const siteName = stringValue(rec.siteName)?.trim()
            ?? stringValue(rec.site_name)?.trim()
            ?? stringValue(meta.siteName)?.trim()
            ?? stringValue(rec.source)?.trim();
          return {
            ...base,
            ...(score !== undefined ? { score } : {}),
            ...(siteName ? { siteName } : {}),
          };
        })
      : [];
    return {
      items,
      ...(cost ? { cost } : {}),
    };
  }

  private async callContents(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const urls = collectValidatedUrls(args, "querit_contents", 10);
    const rawFormat = stringArg(args, "format").trim().toLowerCase();
    if (rawFormat && !CONTENTS_FORMATS.has(rawFormat)) {
      throw new InvalidRequestError(`querit_contents format must be "markdown", "text", or "html" (got "${rawFormat}")`);
    }
    const format = rawFormat || "markdown";
    const crawlTimeout = typeof args.crawlTimeout === "number" && Number.isFinite(args.crawlTimeout)
      ? Math.min(60, Math.max(1, Math.round(args.crawlTimeout)))
      : undefined;
    const extrasMeta = args.extrasMeta !== false;
    const body: Record<string, unknown> = {
      urls,
      format,
      extrasMeta,
      ...(crawlTimeout !== undefined ? { crawlTimeout } : {}),
      ...(typeof args.contentMaxChars === "number" && Number.isFinite(args.contentMaxChars)
        ? { contentMaxChars: Math.min(1_000_000, Math.max(1, Math.round(args.contentMaxChars))) }
        : {}),
    };
    const highlights = buildHighlightsArg(args, true);
    if (highlights !== undefined) body.highlights = highlights;

    const defaultTimeoutMs = Math.max(30_000, ((crawlTimeout ?? 10) + 15) * 1_000);
    const data = await postProviderJson(
      resolveProviderEndpoint(config, QUERIT_ROOT, "/v1/contents", QUERIT_KNOWN_SUFFIXES),
      { Authorization: `Bearer ${key}` },
      body,
      {
        timeoutMs: timeoutOf(config, defaultTimeoutMs),
        signal: context?.signal,
        providerLabel: "Querit",
        checkBusinessError: checkQueritBusinessError,
      },
    );
    const rawResults = (data.results as Record<string, unknown> | undefined)?.result ?? data.results ?? data.data;
    const pages = Array.isArray(rawResults) ? rawResults.map(objectRecord) : [];
    const statuses = Array.isArray(data.statuses) ? data.statuses : undefined;
    const matcher = createRequestedUrlMatcher(urls);
    const statusErrorsByUrl = parseQueritStatusErrors(statuses, matcher);
    const batchPages: NormalizedFetchPage[] = [];
    const batchErrors: NormalizedFetchPageError[] = [];
    const seenPageUrls = new Set<string>();
    const seenErrorUrls = new Set<string>();
    const unmatchedPages: Array<{ page: NormalizedFetchPage; displayUrl: string }> = [];

    for (const page of pages) {
      const meta = objectRecord(page.extrasMeta);
      const title = stringValue(meta.title) ?? stringValue(page.title);
      const rawUrl = stringValue(page.url) ?? stringValue(meta.url);
      const finalUrl = stringValue(page.finalUrl) ?? stringValue(page.final_url) ?? stringValue(meta.finalUrl);
      const displayUrl = finalUrl ?? rawUrl ?? "";
      const matchedUrl = pages.length === 1
        ? matcher.matchOrSingle(rawUrl, finalUrl)
        : matcher.match(rawUrl, finalUrl);
      const date = pickDate(meta, QUERIT_DATE_KEYS) ?? pickDate(page, QUERIT_DATE_KEYS);
      const content = stringValue(page.content) ?? stringValue(page.markdown) ?? stringValue(page.text) ?? "";
      const highlightBody = joinStringList(page.highlights, "\n\n");
      const pageBody = content.trim() ? content.trim() : highlightBody;
      if (!pageBody) {
        if (matchedUrl && !seenPageUrls.has(matchedUrl) && !seenErrorUrls.has(matchedUrl)) {
          seenErrorUrls.add(matchedUrl);
          batchErrors.push(statusErrorsByUrl.get(matchedUrl) ?? {
            url: matchedUrl,
            error: "Querit returned no content for the page",
          });
        }
        continue;
      }
      const normalizedPage: NormalizedFetchPage = {
        url: matchedUrl ?? rawUrl ?? displayUrl,
        ...(finalUrl && finalUrl !== (matchedUrl ?? rawUrl) ? { finalUrl } : {}),
        ...(title ? { title } : {}),
        ...(date ? { date } : {}),
        text: pageBody,
      };
      if (matchedUrl) {
        if (!seenPageUrls.has(matchedUrl)) {
          seenPageUrls.add(matchedUrl);
          batchPages.push(normalizedPage);
        }
      } else if (displayUrl) {
        unmatchedPages.push({ page: normalizedPage, displayUrl });
      }
    }

    for (const [errUrl, err] of statusErrorsByUrl) {
      if (seenPageUrls.has(errUrl) || seenErrorUrls.has(errUrl)) continue;
      seenErrorUrls.add(errUrl);
      batchErrors.push(err);
    }

    const missingRequested = urls.filter((u) => !seenPageUrls.has(u) && !seenErrorUrls.has(u));
    if (unmatchedPages.length === 1 && missingRequested.length === 1) {
      const only = unmatchedPages[0]!;
      const targetReq = missingRequested[0]!;
      seenPageUrls.add(targetReq);
      batchPages.push({
        ...only.page,
        url: targetReq,
        ...(only.displayUrl !== targetReq ? { finalUrl: only.displayUrl } : {}),
      });
    } else {
      for (const item of unmatchedPages) {
        if (!item.page.url || seenPageUrls.has(item.page.url)) continue;
        seenPageUrls.add(item.page.url);
        batchPages.push(item.page);
      }
    }

    const cost = parseQueritCost(data.cost);
    return finalizeBatchFetch({
      label: "Querit contents",
      requestedUrls: urls,
      pages: batchPages,
      errors: batchErrors,
      omittedMessage: "Querit contents omitted target page from response",
      extra: {
        pages,
        ...(statuses ? { statuses } : {}),
        ...(cost ? { cost } : {}),
      },
    });
  }
}

function validQueritPageStatus(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599 ? value : undefined;
}

function parseQueritStatusErrors(
  statuses: readonly unknown[] | undefined,
  matcher: RequestedUrlMatcher,
): Map<string, NormalizedFetchPageError> {
  const errors = new Map<string, NormalizedFetchPageError>();
  if (!statuses) return errors;
  for (const entry of statuses) {
    const rec = objectRecord(entry);
    const statusStr = stringValue(rec.status)?.trim().toLowerCase();
    const errVal = rec.error;
    const isOk = (statusStr === "ok" || statusStr === "success" || statusStr === "succeeded") && !errVal;
    if (isOk) continue;
    const url = statuses.length === 1
      ? matcher.matchOrSingle(stringValue(rec.url))
      : matcher.match(stringValue(rec.url));
    if (!url || errors.has(url)) continue;
    const errRec = errVal && typeof errVal === "object" ? objectRecord(errVal) : {};
    const rawMsg = typeof errVal === "string" && errVal.trim()
      ? errVal.trim()
      : (stringValue(errRec.message)
        ?? stringValue(errRec.tag)
        ?? stringValue(rec.message)
        ?? stringValue(rec.error_msg)
        ?? statusStr
        ?? "fetch failed");
    const httpStatus = validQueritPageStatus(errRec.httpStatusCode)
      ?? validQueritPageStatus(rec.httpStatusCode)
      ?? extractPageStatus(errRec, rawMsg)
      ?? extractPageStatus(rec, rawMsg);
    const safeMsg = redact(rawMsg).slice(0, 300);
    const hasStatusInMsg = httpStatus !== undefined && new RegExp(`\\b${httpStatus}\\b`).test(safeMsg);
    errors.set(url, {
      url,
      error: `Querit contents failed: ${safeMsg}${httpStatus !== undefined && !hasStatusInMsg ? ` (page answered ${httpStatus})` : ""}`,
      ...(httpStatus !== undefined ? { status: httpStatus } : {}),
    });
  }
  return errors;
}

function checkQueritBusinessError(data: Record<string, unknown>): Error | undefined {
  // Querit reports some failures in a 200 body: 0 and 2xx indicate success.
  const rawCode = data.error_code;
  const errorCode = typeof rawCode === "number"
    ? rawCode
    : typeof rawCode === "string" && /^\d+$/.test(rawCode.trim())
      ? Number(rawCode.trim())
      : undefined;
  if (errorCode === undefined || errorCode === 0 || (errorCode >= 200 && errorCode < 300)) {
    return undefined;
  }
  const safeMsg = redact(String(data.error_msg ?? "Querit error")).slice(0, 500);
  let status: number | undefined;
  if (errorCode >= 400 && errorCode < 600) {
    status = errorCode;
  } else {
    // Check semantic text faults before prefix-slicing 5-digit error codes so quota/rate errors map accurately.
    status = keyFaultStatusFromToolText(safeMsg, "search")
      ?? (/balance|quota|insufficient|credit/i.test(safeMsg)
        ? 402
        : /rate[\s_-]?limit|too[\s_-]?many|qps|throttl/i.test(safeMsg)
          ? 429
          : /auth|api[\s_-]?key|unauthorized|forbidden|invalid[\s_-]?token/i.test(safeMsg)
            ? 401
            : /invalid[\s_-]?param|missing[\s_-]?param|bad[\s_-]?request/i.test(safeMsg)
              ? 422
              : undefined);
    if (status === undefined && errorCode >= 4_000) {
      const prefix = Number(String(errorCode).slice(0, 3));
      if (prefix >= 400 && prefix < 600) status = prefix;
    }
    status ??= 502;
  }
  return new HttpError(`HTTP ${status}: ${safeMsg} (error_code ${errorCode})`, status);
}
