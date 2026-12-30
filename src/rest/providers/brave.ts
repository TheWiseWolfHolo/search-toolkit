import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { HttpError, InvalidRequestError, PlanLimitError } from "../../errors.js";
import { redact } from "../../provenance.js";
import type { ProviderConfig, SearchItem } from "../../types.js";
import {
  parseRateLimitResetMs, rateLimitWindows, READ_ONLY_OPEN, searchTool, timeoutOf,
  type RestAdapter, type RestAdapterContext,
} from "../base.js";
import {
  getProviderJson, postProviderJson, postProviderSse, resolveProviderEndpoint, type HttpErrorContext,
} from "../http.js";
import {
  cleanHighlightText, normalizeBraveImage, normalizeItem, numberArg, numberValue, objectRecord, stringArg, stringValue,
} from "../normalize.js";
import { requireNonBlankQuery } from "../schema.js";

const BRAVE_ROOT = "https://api.search.brave.com";
const BRAVE_KNOWN_SUFFIXES = [
  "/res/v1/web/search",
  "/res/v1/news/search",
  "/res/v1/images/search",
  "/res/v1/videos/search",
  "/res/v1/llm/context",
  "/res/v1/chat/completions",
  "/res/v1",
] as const;

const BRAVE_ERROR_CODE_RE = /\b(SUBSCRIPTION_TOKEN_INVALID|SUBSCRIPTION_NOT_FOUND|QUOTA_LIMITED|OPTION_NOT_IN_PLAN|RESOURCE_NOT_ALLOWED)\b/i;

function parseBraveMonthlyQuota(headers: Headers): { limit: number; remaining?: number; reset?: number } | undefined {
  const limit = rateLimitWindows(headers.get("x-ratelimit-limit") ?? headers.get("ratelimit-limit"))[1];
  if (limit === undefined) return undefined;
  const remaining = rateLimitWindows(headers.get("x-ratelimit-remaining") ?? headers.get("ratelimit-remaining"))[1];
  const reset = rateLimitWindows(headers.get("x-ratelimit-reset") ?? headers.get("ratelimit-reset"))[1];
  return {
    limit,
    ...(remaining !== undefined ? { remaining } : {}),
    ...(reset !== undefined ? { reset } : {}),
  };
}

function isBraveMonthlyQuotaExhausted(headers: Headers): boolean {
  const monthly = parseBraveMonthlyQuota(headers);
  return monthly !== undefined && monthly.limit > 0 && monthly.remaining === 0;
}

function observeBraveQuota(headers: Headers, context?: RestAdapterContext): void {
  if (!context?.recordMonthlyRequestQuota) return;
  const monthly = parseBraveMonthlyQuota(headers);
  if (!monthly) return;
  context.recordMonthlyRequestQuota({
    limit: monthly.limit,
    remaining: monthly.limit > 0 ? monthly.remaining ?? null : null,
    ...(monthly.limit > 0 && monthly.reset !== undefined ? { resetsAt: Date.now() + monthly.reset * 1000 } : {}),
    scope: context.account ? "account" : "key",
  });
}

function extractBraveErrorCodeFromBody(parsed: Record<string, unknown> | undefined, rawText: string): string {
  if (parsed) {
    const nested = objectRecord(parsed.error);
    const code = stringValue(nested.code) ?? stringValue(parsed.code);
    if (code) return code.trim().toUpperCase();
  }
  const match = rawText.match(BRAVE_ERROR_CODE_RE);
  return match?.[1]?.toUpperCase() ?? "";
}

function extractBraveErrorCode(message: string): string {
  const jsonStart = message.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const parsed = objectRecord(JSON.parse(message.slice(jsonStart)));
      const nested = objectRecord(parsed.error);
      const code = stringValue(nested.code) ?? stringValue(parsed.code);
      if (code) return code.trim().toUpperCase();
    } catch {
      // Truncated or non-JSON error body; fall back to known Brave error codes below.
    }
  }
  const match = message.match(BRAVE_ERROR_CODE_RE);
  return match?.[1]?.toUpperCase() ?? "";
}

/**
 * Translate Brave-specific HTTP status + error codes so rotation benches bad keys,
 * marks monthly quota exhaustion instead of transient cooldown, and routes around plan limits.
 */
export function classifyBraveError(error: unknown): unknown {
  if (!(error instanceof HttpError)) return error;
  const code = extractBraveErrorCode(error.message);
  if (error.status === 422 && code === "SUBSCRIPTION_TOKEN_INVALID") {
    return new HttpError(error.message, 401);
  }
  if (error.status === 404 && code === "SUBSCRIPTION_NOT_FOUND") {
    return new PlanLimitError(error);
  }
  if (error.status === 429 && code === "QUOTA_LIMITED") {
    return new HttpError(error.message, 402, error.retryAfterMs);
  }
  if ((error.status === 400 && code === "OPTION_NOT_IN_PLAN")
    || (error.status === 403 && code === "RESOURCE_NOT_ALLOWED")) {
    return new PlanLimitError(error);
  }
  return error;
}

/** Classify Brave HTTP failures on the FULL untrimmed body + response headers before truncation. */
function classifyBraveHttpError(ctx: HttpErrorContext): Error | undefined {
  const code = extractBraveErrorCodeFromBody(ctx.parsed, ctx.rawText);
  const safe = redact(ctx.rawText).slice(0, 500);
  const message = `HTTP ${ctx.status}: ${safe}`;

  if (ctx.status === 422 && code === "SUBSCRIPTION_TOKEN_INVALID") {
    return new HttpError(message, 401);
  }
  if (ctx.status === 404 && code === "SUBSCRIPTION_NOT_FOUND") {
    return new PlanLimitError(new HttpError(message, 404));
  }
  if (ctx.status === 429 && (code === "QUOTA_LIMITED" || isBraveMonthlyQuotaExhausted(ctx.headers))) {
    return new HttpError(message, 402, ctx.retryAfterMs);
  }
  if ((ctx.status === 400 && code === "OPTION_NOT_IN_PLAN")
    || (ctx.status === 403 && code === "RESOURCE_NOT_ALLOWED")) {
    return new PlanLimitError(new HttpError(message, ctx.status));
  }
  return undefined;
}

/** Classify mid-stream `chunk.error` or `event: error` frames in Brave Answers SSE so key rotation works. */
function classifyBraveSseChunkError(
  chunk: Record<string, unknown>,
  headers: Headers | undefined,
): Error {
  const rawErr = chunk.error;
  const errObj = rawErr && typeof rawErr === "object" && !Array.isArray(rawErr)
    ? rawErr as Record<string, unknown>
    : chunk;
  const code = (stringValue(errObj.code) ?? stringValue(chunk.code) ?? "").trim().toUpperCase();
  const type = (stringValue(errObj.type) ?? stringValue(chunk.type) ?? "").trim().toLowerCase();
  const rawMessage = stringValue(errObj.message)
    ?? (typeof rawErr === "string" ? rawErr : undefined)
    ?? stringValue(chunk.message)
    ?? JSON.stringify(rawErr ?? chunk);
  const safe = redact(rawMessage).slice(0, 500);
  const rawStatus = numberValue(errObj.status)
    ?? numberValue(errObj.status_code)
    ?? numberValue(errObj.statusCode)
    ?? numberValue(chunk.status);
  const status = rawStatus !== undefined && Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599
    ? rawStatus
    : undefined;
  const retryAfterMs = headers ? parseRateLimitResetMs(headers) : undefined;

  if (code === "SUBSCRIPTION_TOKEN_INVALID") {
    return new HttpError(`HTTP 401 (SUBSCRIPTION_TOKEN_INVALID): ${safe}`, 401);
  }
  if (code === "SUBSCRIPTION_NOT_FOUND" || code === "OPTION_NOT_IN_PLAN" || code === "RESOURCE_NOT_ALLOWED") {
    return new PlanLimitError(new HttpError(`HTTP ${status ?? 403} (${code}): ${safe}`, status ?? 403));
  }
  if (code === "QUOTA_LIMITED") {
    return new HttpError(`HTTP 402 (QUOTA_LIMITED): ${safe}`, 402, retryAfterMs);
  }
  if (status === 429 || type.includes("rate_limit") || code.includes("RATE_LIMIT")) {
    const mappedStatus = headers && isBraveMonthlyQuotaExhausted(headers) ? 402 : 429;
    return new HttpError(`HTTP ${mappedStatus}${code ? ` (${code})` : ""}: ${safe}`, mappedStatus, retryAfterMs);
  }
  if (status !== undefined) {
    return new HttpError(`HTTP ${status}${code ? ` (${code})` : ""}: ${safe}`, status, retryAfterMs);
  }
  if (/unauthori[sz]ed|invalid[\s_-]+(?:token|api[\s_-]?key)|authentication/i.test(`${type} ${safe}`)) {
    return new HttpError(`HTTP 401: ${safe}`, 401);
  }
  if (/quota|credit|insufficient[\s_-]+balance|payment/i.test(`${type} ${safe}`)) {
    return new HttpError(`HTTP 402: ${safe}`, 402, retryAfterMs);
  }
  return new HttpError(`HTTP 502: Brave Answers SSE error: ${safe}`, 502);
}

interface BraveVideoSearchItem extends SearchItem {
  duration?: string;
  views?: number | string;
  creator?: string;
  publisher?: string;
  thumbnailUrl?: string;
}

function normalizeBraveVideo(row: unknown): BraveVideoSearchItem {
  const rec = objectRecord(row);
  const base = normalizeItem(rec, { html: true, dateKeys: ["page_age", "age"] });
  const video = objectRecord(rec.video);
  const thumbnail = objectRecord(rec.thumbnail);
  const duration = stringValue(video.duration);
  const views = typeof video.views === "number" && Number.isFinite(video.views)
    ? video.views
    : stringValue(video.views);
  const creator = stringValue(video.creator) ?? stringValue(objectRecord(video.author).name);
  const publisher = stringValue(video.publisher);
  const thumbnailUrl = stringValue(thumbnail.src) ?? stringValue(thumbnail.original);
  const metaParts = [
    duration ? `Duration: ${duration}` : "",
    creator ? `Creator: ${creator}` : "",
    publisher && publisher !== creator ? `Publisher: ${publisher}` : "",
    views !== undefined ? `Views: ${views}` : "",
  ].filter(Boolean);
  const text = [metaParts.join(" · "), base.text].filter(Boolean).join("\n");
  return {
    ...base,
    text,
    ...(duration ? { duration } : {}),
    ...(views !== undefined ? { views } : {}),
    ...(creator ? { creator } : {}),
    ...(publisher ? { publisher } : {}),
    ...(thumbnailUrl ? { thumbnailUrl } : {}),
  };
}

function extractBraveWebAnswer(data: Record<string, unknown>): string | undefined {
  const sections: string[] = [];

  const infobox = objectRecord(data.infobox);
  const boxEntry = Array.isArray(infobox.results) && infobox.results.length
    ? objectRecord(infobox.results[0])
    : infobox;
  const boxTitle = cleanHighlightText(stringValue(boxEntry.title)?.trim() ?? "");
  const boxDesc = cleanHighlightText(
    stringValue(boxEntry.long_desc)?.trim()
    || stringValue(boxEntry.description)?.trim()
    || "",
  );
  const attrs: string[] = [];
  if (Array.isArray(boxEntry.attributes)) {
    for (const pair of boxEntry.attributes.slice(0, 4)) {
      if (!Array.isArray(pair) || pair.length < 2) continue;
      const k = cleanHighlightText(String(pair[0] ?? "").trim());
      const v = cleanHighlightText(String(pair[1] ?? "").trim());
      if (k && v) attrs.push(`${k}: ${v}`);
    }
  }
  if (boxDesc || attrs.length) {
    sections.push([boxTitle, boxDesc, attrs.join(" · ")].filter(Boolean).join("\n"));
  }

  const faq = objectRecord(data.faq);
  if (Array.isArray(faq.results) && faq.results.length) {
    const qaLines: string[] = [];
    for (const entry of faq.results.slice(0, 3)) {
      const rec = objectRecord(entry);
      const q = cleanHighlightText(stringValue(rec.question)?.trim() ?? "");
      const a = cleanHighlightText(stringValue(rec.answer)?.trim() ?? "");
      if (q && a) qaLines.push(`Q: ${q}\nA: ${a}`);
    }
    if (qaLines.length) sections.push(qaLines.join("\n\n"));
  }

  return sections.length ? sections.join("\n\n") : undefined;
}

interface BraveAnswerCitation {
  url: string;
  title?: string;
  snippet?: string;
}

function extractBraveAnswerCitations(
  data: Record<string, unknown>,
  message: Record<string, unknown>,
  content: string,
): BraveAnswerCitation[] {
  const seen = new Set<string>();
  const citations: BraveAnswerCitation[] = [];
  const push = (url: string | undefined, title?: string, snippet?: string): void => {
    const cleanUrl = url?.trim();
    if (!cleanUrl || seen.has(cleanUrl)) return;
    seen.add(cleanUrl);
    citations.push({
      url: cleanUrl,
      ...(title?.trim() ? { title: title.trim() } : {}),
      ...(snippet?.trim() ? { snippet: snippet.trim() } : {}),
    });
  };
  const collectList = (raw: unknown): void => {
    if (!Array.isArray(raw)) return;
    for (const entry of raw) {
      if (typeof entry === "string") {
        push(entry);
        continue;
      }
      const record = objectRecord(entry);
      const urlCitation = objectRecord(record.url_citation);
      push(
        stringValue(record.url) ?? stringValue(urlCitation.url) ?? stringValue(record.source),
        stringValue(record.title) ?? stringValue(urlCitation.title),
        stringValue(record.snippet) ?? stringValue(record.description),
      );
    }
  };
  collectList(data.citations);
  collectList(message.citations);
  collectList(message.annotations);
  for (const match of content.matchAll(/<citation>([\s\S]*?)<\/citation>/gi)) {
    const inner = match[1]?.trim();
    if (!inner || !inner.startsWith("{")) continue;
    try {
      const parsed = objectRecord(JSON.parse(inner));
      push(stringValue(parsed.url), stringValue(parsed.title), stringValue(parsed.snippet));
    } catch {
      // Ignore malformed inline citation payloads.
    }
  }
  return citations;
}

/** Remove inline `<citation>{...}</citation>` JSON blocks from answer prose without mangling surrounding spacing or indentation. */
function stripBraveCitationTags(content: string): string {
  return content
    .replace(/([ \t]*)(?:<citation>[\s\S]*?<\/citation>[ \t]*)+/gi, (match, before: string, offset: number, full: string) => {
      const prevChar = offset > 0 ? full[offset - 1] ?? "" : "";
      const nextChar = full[offset + match.length] ?? "";
      const hasTrailingSpace = /[ \t]$/.test(match);
      if (!prevChar || prevChar === "\n" || prevChar === "\r") return "";
      if (!nextChar || /^[\n\r.,;:!?)\]]/.test(nextChar)) return "";
      return before || hasTrailingSpace ? " " : "";
    })
    .trim();
}

export class BraveAdapter implements RestAdapter {
  tools(): Tool[] {
    const searches = ["web", "news"].map((kind) => searchTool(
      `brave_${kind}_search`,
      `Brave ${kind === "web" ? "Web" : "News"} Search`,
      `Search Brave's independent ${kind} index with the official Search API.`,
      {
        ...(kind === "news" ? { limit: { type: "integer", minimum: 1, maximum: 50, default: 6 } } : {}),
        country: { type: "string" },
        searchLang: { type: "string" },
        freshness: { type: "string" },
        safesearch: { type: "string", enum: ["off", "moderate", "strict"] },
        extraSnippets: { type: "boolean", description: "Return up to 5 extra text excerpts per result" },
        offset: { type: "integer", minimum: 0, maximum: 9, description: "Pagination offset (0-9)" },
        spellcheck: { type: "boolean", default: true, description: "Whether to spellcheck the query" },
        operators: { type: "boolean", default: true, description: "Apply search operators such as site: and quotes" },
        operatorsFallback: { type: "boolean", default: false, description: "Fall back to plain results when operator matching finds nothing" },
        includeFetchMetadata: { type: "boolean", default: false, description: "Include fetch metadata timestamps on results" },
        goggles: {
          oneOf: [
            { type: "string" },
            { type: "array", minItems: 1, maxItems: 3, items: { type: "string" } },
          ],
          description: "Custom ranking Goggle URL(s) or inline Goggle DSL rules",
        },
      },
    ));
    const context: Tool = {
      name: "brave_llm_context",
      title: "Brave LLM Context",
      description: "Retrieve pre-extracted, relevance-ranked Web content for AI agents, grounding, and RAG with explicit token and URL budgets.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1, maxLength: 600, description: "Search query; Brave allows at most 75 words" },
          country: { type: "string", minLength: 2, maxLength: 2 },
          searchLang: { type: "string", minLength: 2 },
          count: { type: "integer", minimum: 1, maximum: 50, default: 20, description: "Search results considered before context extraction" },
          maximumNumberOfUrls: { type: "integer", minimum: 1, maximum: 50, default: 20 },
          maximumNumberOfTokens: { type: "integer", minimum: 1024, maximum: 32768, default: 8192 },
          maximumNumberOfSnippets: { type: "integer", minimum: 1, maximum: 256, description: "Deprecated and ignored by Brave 2026-07-31; use maximumNumberOfTokens and maximumNumberOfUrls" },
          contextThresholdMode: { type: "string", enum: ["disabled", "strict", "balanced", "lenient"] },
          maximumNumberOfTokensPerUrl: { type: "integer", minimum: 512, maximum: 8192, default: 4096 },
          maximumNumberOfSnippetsPerUrl: { type: "integer", minimum: 1, maximum: 100, description: "Deprecated and ignored by Brave 2026-07-31; use maximumNumberOfTokensPerUrl" },
          goggles: {
            oneOf: [
              { type: "string" },
              { type: "array", minItems: 1, maxItems: 3, items: { type: "string" } },
            ],
          },
          freshness: { type: "string", description: "pd, pw, pm, py, or YYYY-MM-DDtoYYYY-MM-DD" },
          safesearch: { type: "string", enum: ["off", "moderate", "strict"] },
          spellcheck: { type: "boolean", default: true },
          operators: { type: "boolean", default: true, description: "Apply search operators such as site: and quotes" },
          operatorsFallback: { type: "boolean", default: true, description: "Fall back to plain results when operator matching finds nothing" },
          enableLocal: { type: "boolean" },
          enableSourceMetadata: { type: "boolean", default: false },
          includeFetchMetadata: { type: "boolean", default: false, description: "Add only fetched_content_timestamp to sources without full source metadata" },
          locationLatitude: { type: "number", minimum: -90, maximum: 90 },
          locationLongitude: { type: "number", minimum: -180, maximum: 180 },
          locationCity: { type: "string" },
          locationState: { type: "string" },
          locationStateName: { type: "string" },
          locationCountry: { type: "string", minLength: 2, maxLength: 2 },
          locationPostalCode: { type: "string" },
        },
        required: ["query"],
        additionalProperties: false,
      },
      annotations: READ_ONLY_OPEN,
    };
    const images: Tool = {
      name: "brave_image_search",
      title: "Brave Image Search",
      description: "Search Brave's independent image index. Returns original image and privacy-proxied thumbnail URLs, source pages, dimensions, descriptions, and publishers when available. This is text-to-image discovery, not reverse image search.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1, maxLength: 400, description: "Image search query; Brave allows at most 50 words" },
          limit: { type: "integer", minimum: 1, maximum: 200, default: 10 },
          country: {
            type: "string",
            enum: ["AR", "AU", "AT", "BE", "BR", "CA", "CL", "DK", "FI", "FR", "DE", "GR", "HK", "IN", "ID", "IT", "JP", "KR", "MY", "MX", "NL", "NZ", "NO", "CN", "PL", "PT", "PH", "RU", "SA", "ZA", "ES", "SE", "CH", "TW", "TR", "GB", "US", "ALL"],
            default: "ALL",
          },
          searchLang: { type: "string", minLength: 2 },
          safesearch: { type: "string", enum: ["off", "strict"], default: "strict" },
          spellcheck: { type: "boolean", default: true },
        },
        required: ["query"],
        additionalProperties: false,
      },
      annotations: READ_ONLY_OPEN,
    };
    const videos: Tool = {
      name: "brave_video_search",
      title: "Brave Video Search",
      description: "Search Brave's independent video index. Returns video URLs, titles, descriptions, durations, creators, publishers, view counts, and thumbnails.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1, maxLength: 400, description: "Video search query; Brave allows at most 50 words" },
          limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
          country: { type: "string", minLength: 2 },
          searchLang: { type: "string", minLength: 2 },
          freshness: { type: "string", description: "pd, pw, pm, py, or YYYY-MM-DDtoYYYY-MM-DD" },
          safesearch: { type: "string", enum: ["off", "moderate", "strict"] },
          spellcheck: { type: "boolean", default: true },
          offset: { type: "integer", minimum: 0, maximum: 9, description: "Pagination offset (0-9)" },
        },
        required: ["query"],
        additionalProperties: false,
      },
      annotations: READ_ONLY_OPEN,
    };
    const answer: Tool = {
      name: "brave_answer",
      title: "Brave Answer",
      description: "Get a web-grounded AI answer via Brave's OpenAI-compatible Answers API (/res/v1/chat/completions; requires the Answers plan).",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1, description: "Question or prompt to answer with real-time Brave Search grounding" },
          model: { type: "string", default: "brave", description: "Model identifier (brave or brave-pro; default brave)" },
          enableEntities: { type: "boolean", description: "Enable entity tags (automatically switches request to SSE streaming)" },
          enableCitations: { type: "boolean", description: "Enable inline citations (automatically switches request to SSE streaming)" },
          enableResearch: { type: "boolean", description: "Enable multi-search research mode (requires research plan; automatically switches request to SSE streaming)" },
          country: { type: "string", minLength: 2, maxLength: 2, description: "Two-letter target country code" },
          language: { type: "string", minLength: 2, description: "Response language code (e.g. en, it)" },
          safesearch: { type: "string", enum: ["off", "moderate", "strict"] },
        },
        required: ["query"],
        additionalProperties: false,
      },
      annotations: READ_ONLY_OPEN,
    };
    return [...searches, images, context, videos, answer];
  }

  async call(
    tool: string,
    args: Record<string, unknown>,
    key: string,
    config?: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    if (tool === "brave_llm_context") return this.callLlmContext(args, key, config, context);
    if (tool === "brave_image_search") return this.callImageSearch(args, key, config, context);
    if (tool === "brave_video_search") return this.callVideoSearch(args, key, config, context);
    if (tool === "brave_answer") return this.callAnswer(args, key, config, context);
    if (tool !== "brave_web_search" && tool !== "brave_news_search") {
      throw new InvalidRequestError(`Unsupported Brave tool: ${tool}`);
    }
    const query = requireNonBlankQuery(args, "query", tool);
    const kind = tool === "brave_news_search" ? "news" : "web";
    const maxLimit = kind === "news" ? 50 : 20;
    const limit = Math.min(maxLimit, Math.max(1, Math.round(numberArg(args, "limit", 6))));
    const url = new URL(resolveProviderEndpoint(config, BRAVE_ROOT, `/res/v1/${kind}/search`, BRAVE_KNOWN_SUFFIXES));
    // Plain text on Web Search (News Search does not accept text_decorations).
    if (kind === "web") url.searchParams.set("text_decorations", "false");
    url.searchParams.set("q", query);
    url.searchParams.set("count", String(limit));
    const country = stringArg(args, "country").trim();
    if (country) url.searchParams.set("country", country.toUpperCase());
    for (const [source, target] of [["searchLang", "search_lang"], ["freshness", "freshness"], ["safesearch", "safesearch"]] as const) {
      const value = stringArg(args, source).trim();
      if (value) url.searchParams.set(target, value);
    }
    for (const [source, target] of [
      ["extraSnippets", "extra_snippets"],
      ["spellcheck", "spellcheck"],
      ["operators", "operators"],
      ["operatorsFallback", "operators_fallback"],
      ["includeFetchMetadata", "include_fetch_metadata"],
    ] as const) {
      if (typeof args[source] === "boolean") url.searchParams.set(target, String(args[source]));
    }
    if (typeof args.offset === "number" && Number.isFinite(args.offset)) url.searchParams.set("offset", String(args.offset));
    if (typeof args.goggles === "string" && args.goggles) url.searchParams.set("goggles", args.goggles);
    else if (Array.isArray(args.goggles)) {
      for (const goggle of args.goggles) {
        if (typeof goggle === "string" && goggle) url.searchParams.append("goggles", goggle);
      }
    }
    const data = await getProviderJson(
      url.toString(),
      { Accept: "application/json", "X-Subscription-Token": key },
      {
        timeoutMs: timeoutOf(config, 15_000),
        signal: context?.signal,
        providerLabel: "Brave",
        onHeaders: (headers) => observeBraveQuota(headers, context),
        classifyHttpError: classifyBraveHttpError,
      },
    );
    const container = data[kind] as Record<string, unknown> | undefined;
    const rows = container?.results ?? data.results;
    const items: SearchItem[] = Array.isArray(rows)
      ? rows.slice(0, limit).map((row) => {
          const rec = objectRecord(row);
          const item = normalizeItem(rec, { html: true, dateKeys: ["page_age", "age"] });
          if (kind === "web") {
            const profile = objectRecord(rec.profile);
            const rawSiteName = stringValue(profile.long_name)?.trim() || stringValue(profile.name)?.trim();
            const siteName = rawSiteName ? cleanHighlightText(rawSiteName) : undefined;
            if (siteName) return { ...item, siteName };
          }
          return item;
        })
      : [];
    const answer = kind === "web" ? extractBraveWebAnswer(data) : undefined;
    return {
      items,
      ...(answer ? { answer } : {}),
    };
  }

  private async callImageSearch(
    args: Record<string, unknown>,
    key: string,
    config?: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const query = requireNonBlankQuery(args, "query", "brave_image_search");
    const limit = Math.min(200, Math.max(1, Math.round(numberArg(args, "limit", 10))));
    const url = new URL(resolveProviderEndpoint(config, BRAVE_ROOT, "/res/v1/images/search", BRAVE_KNOWN_SUFFIXES));
    url.searchParams.set("q", query);
    url.searchParams.set("count", String(limit));
    url.searchParams.set("country", stringArg(args, "country", "ALL").trim().toUpperCase() || "ALL");
    for (const [source, target] of [["searchLang", "search_lang"], ["safesearch", "safesearch"]] as const) {
      const value = stringArg(args, source).trim();
      if (value) url.searchParams.set(target, value);
    }
    if (typeof args.spellcheck === "boolean") url.searchParams.set("spellcheck", String(args.spellcheck));
    const data = await getProviderJson(
      url.toString(),
      { Accept: "application/json", "X-Subscription-Token": key },
      {
        timeoutMs: timeoutOf(config, 15_000),
        signal: context?.signal,
        providerLabel: "Brave",
        onHeaders: (headers) => observeBraveQuota(headers, context),
        classifyHttpError: classifyBraveHttpError,
      },
    );
    const rawResults = Array.isArray(data.results) ? data.results : [];
    const items = rawResults
      .map((row) => {
        const normalized = normalizeBraveImage(row);
        if (normalized.imageUrl) return normalized;
        const rec = objectRecord(row);
        const directUrl = stringValue(rec.imageUrl)?.trim() || stringValue(rec.image_url)?.trim() || "";
        return directUrl ? { ...normalized, imageUrl: directUrl } : normalized;
      })
      .filter((item) => Boolean(item.imageUrl))
      .slice(0, limit);
    return { items };
  }

  private async callVideoSearch(
    args: Record<string, unknown>,
    key: string,
    config?: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const query = requireNonBlankQuery(args, "query", "brave_video_search");
    const limit = Math.min(50, Math.max(1, Math.round(numberArg(args, "limit", 10))));
    const url = new URL(resolveProviderEndpoint(config, BRAVE_ROOT, "/res/v1/videos/search", BRAVE_KNOWN_SUFFIXES));
    url.searchParams.set("q", query);
    url.searchParams.set("count", String(limit));
    const country = stringArg(args, "country").trim();
    if (country) url.searchParams.set("country", country.toUpperCase());
    for (const [source, target] of [
      ["searchLang", "search_lang"],
      ["freshness", "freshness"],
      ["safesearch", "safesearch"],
    ] as const) {
      const value = stringArg(args, source).trim();
      if (value) url.searchParams.set(target, value);
    }
    if (typeof args.spellcheck === "boolean") url.searchParams.set("spellcheck", String(args.spellcheck));
    if (typeof args.offset === "number" && Number.isFinite(args.offset)) url.searchParams.set("offset", String(args.offset));
    const data = await getProviderJson(
      url.toString(),
      { Accept: "application/json", "X-Subscription-Token": key },
      {
        timeoutMs: timeoutOf(config, 15_000),
        signal: context?.signal,
        providerLabel: "Brave",
        onHeaders: (headers) => observeBraveQuota(headers, context),
        classifyHttpError: classifyBraveHttpError,
      },
    );
    const rows = data.results;
    return {
      items: Array.isArray(rows) ? rows.slice(0, limit).map(normalizeBraveVideo) : [],
    };
  }

  private async callAnswer(
    args: Record<string, unknown>,
    key: string,
    config?: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const query = requireNonBlankQuery(args, "query", "brave_answer");
    const model = stringArg(args, "model", "brave").trim() || "brave";
    const wantsStream = args.enableEntities === true || args.enableCitations === true || args.enableResearch === true;
    const body: Record<string, unknown> = {
      model,
      messages: [{ role: "user", content: query }],
      // Brave requires stream: true whenever enable_entities, enable_citations, or enable_research is set.
      stream: wantsStream,
    };
    if (typeof args.enableEntities === "boolean") body.enable_entities = args.enableEntities;
    if (typeof args.enableCitations === "boolean") body.enable_citations = args.enableCitations;
    if (typeof args.enableResearch === "boolean") body.enable_research = args.enableResearch;
    const country = stringArg(args, "country").trim();
    if (country) body.country = country.toUpperCase();
    const language = stringArg(args, "language").trim();
    if (language) body.language = language;
    const safesearch = stringArg(args, "safesearch").trim();
    if (safesearch) body.safesearch = safesearch;

    const url = resolveProviderEndpoint(config, BRAVE_ROOT, "/res/v1/chat/completions", BRAVE_KNOWN_SUFFIXES);
    const timeoutMs = timeoutOf(config, wantsStream && args.enableResearch === true ? 90_000 : 45_000);
    if (wantsStream) {
      return this.callAnswerSse(url, key, body, timeoutMs, context);
    }

    const data = await postProviderJson(
      url,
      { Accept: "application/json", "X-Subscription-Token": key },
      body,
      {
        timeoutMs,
        signal: context?.signal,
        providerLabel: "Brave",
        onHeaders: (headers) => observeBraveQuota(headers, context),
        classifyHttpError: classifyBraveHttpError,
      },
    );

    const choices = Array.isArray(data.choices) ? data.choices : [];
    const firstChoice = objectRecord(choices[0]);
    const message = objectRecord(firstChoice.message);
    const content = stringValue(message.content) ?? stringValue(data.answer);
    if (content === undefined) {
      throw new HttpError("HTTP 502: Brave Answers returned no answer content", 502, undefined, { noKeyRetry: true });
    }
    const citations = extractBraveAnswerCitations(data, message, content);
    const cleaned = stripBraveCitationTags(content);
    const responseModel = stringValue(data.model);
    const usage = data.usage && typeof data.usage === "object" && !Array.isArray(data.usage)
      ? data.usage as Record<string, unknown>
      : undefined;
    return {
      text: cleaned,
      ...(citations.length ? { citations } : {}),
      ...(responseModel ? { model: responseModel } : {}),
      ...(usage ? { usage } : {}),
    };
  }

  private async callAnswerSse(
    url: string,
    key: string,
    body: Record<string, unknown>,
    timeoutMs: number,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const parts: string[] = [];
    const rawCitations: unknown[] = [];
    let responseHeaders: Headers | undefined;
    let responseModel: string | undefined;
    let usage: Record<string, unknown> | undefined;
    let parsedEvents = 0;

    await postProviderSse(
      url,
      { Accept: "text/event-stream, application/json", "X-Subscription-Token": key },
      body,
      {
        timeoutMs,
        signal: context?.signal,
        providerLabel: "Brave",
        onHeaders: (headers) => {
          responseHeaders = headers;
          observeBraveQuota(headers, context);
        },
        classifyHttpError: classifyBraveHttpError,
        onData: (payload, eventType) => {
          let chunk: Record<string, unknown>;
          try {
            chunk = objectRecord(JSON.parse(payload));
          } catch {
            if (eventType === "error") {
              throw new HttpError(`HTTP 502: Brave Answers SSE error: ${redact(payload).slice(0, 500)}`, 502);
            }
            return;
          }
          if ((chunk.error !== undefined && chunk.error !== null) || eventType === "error") {
            throw classifyBraveSseChunkError(chunk, responseHeaders);
          }
          parsedEvents += 1;
          const chunkModel = stringValue(chunk.model);
          if (chunkModel) responseModel = chunkModel;
          if (chunk.usage && typeof chunk.usage === "object" && !Array.isArray(chunk.usage)) {
            usage = chunk.usage as Record<string, unknown>;
          }
          if (Array.isArray(chunk.citations)) rawCitations.push(...chunk.citations);
          const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
          const firstChoice = objectRecord(choices[0]);
          const delta = objectRecord(firstChoice.delta);
          const message = objectRecord(firstChoice.message);
          const piece = typeof delta.content === "string"
            ? delta.content
            : typeof message.content === "string"
              ? message.content
              : undefined;
          if (piece) parts.push(piece);
          if (Array.isArray(delta.citations)) rawCitations.push(...delta.citations);
          if (Array.isArray(delta.annotations)) rawCitations.push(...delta.annotations);
          if (Array.isArray(message.citations)) rawCitations.push(...message.citations);
          if (Array.isArray(message.annotations)) rawCitations.push(...message.annotations);
        },
      },
    );

    const content = parts.join("");
    if (parsedEvents === 0 || !content.trim()) {
      throw new HttpError("HTTP 502: Brave Answers SSE stream returned no answer content", 502, undefined, { noKeyRetry: true });
    }
    const citations = extractBraveAnswerCitations({ citations: rawCitations }, {}, content);
    const cleaned = stripBraveCitationTags(content);
    return {
      text: cleaned,
      ...(citations.length ? { citations } : {}),
      ...(responseModel ? { model: responseModel } : {}),
      ...(usage ? { usage } : {}),
    };
  }

  private async callLlmContext(
    args: Record<string, unknown>,
    key: string,
    config?: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const query = requireNonBlankQuery(args, "query", "brave_llm_context");
    const body: Record<string, unknown> = {
      q: query,
      maximum_number_of_tokens: numberArg(args, "maximumNumberOfTokens", 8192),
    };
    const country = stringArg(args, "country").trim();
    if (country) body.country = country.toUpperCase();
    for (const [source, target] of [
      ["searchLang", "search_lang"],
      ["count", "count"],
      ["maximumNumberOfUrls", "maximum_number_of_urls"],
      ["contextThresholdMode", "context_threshold_mode"],
      ["maximumNumberOfTokensPerUrl", "maximum_number_of_tokens_per_url"],
      ["goggles", "goggles"],
      ["freshness", "freshness"],
      ["safesearch", "safesearch"],
      ["spellcheck", "spellcheck"],
      ["operators", "operators"],
      ["operatorsFallback", "operators_fallback"],
      ["enableLocal", "enable_local"],
      ["enableSourceMetadata", "enable_source_metadata"],
      ["includeFetchMetadata", "include_fetch_metadata"],
    ] as const) {
      const value = args[source];
      if (value !== undefined && value !== null && value !== "") body[target] = value;
    }
    const headers: Record<string, string> = {
      Accept: "application/json",
      "Accept-Encoding": "gzip",
      "X-Subscription-Token": key,
      "Api-Version": "2026-07-31",
    };
    for (const [source, target] of [
      ["locationLatitude", "X-Loc-Lat"],
      ["locationLongitude", "X-Loc-Long"],
      ["locationCity", "X-Loc-City"],
      ["locationState", "X-Loc-State"],
      ["locationStateName", "X-Loc-State-Name"],
      ["locationCountry", "X-Loc-Country"],
      ["locationPostalCode", "X-Loc-Postal-Code"],
    ] as const) {
      const value = args[source];
      if (typeof value === "string" && value.trim()) {
        const normalized = source === "locationCountry" ? value.trim().toUpperCase() : value;
        headers[target] = sanitizeHeaderValue(normalized);
      }
      if (typeof value === "number" && Number.isFinite(value)) headers[target] = String(value);
    }
    const data = await postProviderJson(
      resolveProviderEndpoint(config, BRAVE_ROOT, "/res/v1/llm/context", BRAVE_KNOWN_SUFFIXES),
      headers,
      body,
      {
        timeoutMs: timeoutOf(config, 30_000),
        signal: context?.signal,
        providerLabel: "Brave",
        onHeaders: (responseHeaders) => observeBraveQuota(responseHeaders, context),
        classifyHttpError: classifyBraveHttpError,
      },
    );
    if (!data.grounding || typeof data.grounding !== "object") {
      throw new HttpError("HTTP 502: Brave LLM Context returned no grounding payload", 502);
    }
    return data;
  }
}

function sanitizeHeaderValue(raw: string): string {
  const cleaned = raw.replace(/[\r\n]+/g, " ").trim();
  return /[^\x20-\x7e]/.test(cleaned) ? encodeURIComponent(cleaned) : cleaned;
}
