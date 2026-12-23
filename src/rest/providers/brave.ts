import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { HttpError, InvalidRequestError, PlanLimitError } from "../../errors.js";
import { redact } from "../../provenance.js";
import type { ProviderConfig, SearchItem } from "../../types.js";
import {
  DEFAULT_MAX_JSON_BYTES, endpointOf, getJson, parseRateLimitResetMs, rateLimitWindows, READ_ONLY_OPEN,
  readLimitedText, requestJson, searchTool, timeoutOf,
  type RequestJsonOptions, type RestAdapter, type RestAdapterContext,
} from "../base.js";
import { normalizeBraveImage, normalizeItem, numberArg, objectRecord, stringArg, stringValue } from "../normalize.js";

function observeBraveQuota(headers: Headers, context?: RestAdapterContext): void {
  if (!context?.recordMonthlyRequestQuota) return;
  const limit = rateLimitWindows(headers.get("x-ratelimit-limit") ?? headers.get("ratelimit-limit"))[1];
  if (limit === undefined) return;
  const remaining = rateLimitWindows(headers.get("x-ratelimit-remaining") ?? headers.get("ratelimit-remaining"))[1];
  const reset = rateLimitWindows(headers.get("x-ratelimit-reset") ?? headers.get("ratelimit-reset"))[1];
  context.recordMonthlyRequestQuota({
    limit,
    remaining: limit > 0 ? remaining ?? null : null,
    ...(limit > 0 && reset !== undefined ? { resetsAt: Date.now() + reset * 1000 } : {}),
    scope: context.account ? "account" : "key",
  });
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
  const match = message.match(/\b(SUBSCRIPTION_TOKEN_INVALID|SUBSCRIPTION_NOT_FOUND|QUOTA_LIMITED|OPTION_NOT_IN_PLAN|RESOURCE_NOT_ALLOWED)\b/i);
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

async function braveGetJson(
  url: string,
  headers: Record<string, string>,
  options: RequestJsonOptions,
): Promise<Record<string, unknown>> {
  try {
    return await getJson(url, headers, options);
  } catch (error) {
    throw classifyBraveError(error);
  }
}

async function braveRequestJson(
  url: string,
  init: RequestInit,
  options: RequestJsonOptions,
): Promise<Record<string, unknown>> {
  try {
    return await requestJson(url, init, options);
  } catch (error) {
    throw classifyBraveError(error);
  }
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
    const kind = tool === "brave_news_search" ? "news" : "web";
    const maxLimit = kind === "news" ? 50 : 20;
    const limit = Math.min(maxLimit, Math.max(1, Math.round(numberArg(args, "limit", 6))));
    const url = new URL(endpointOf(config, "https://api.search.brave.com", `/res/v1/${kind}/search`));
    // Plain text on Web Search (News Search does not accept text_decorations).
    if (kind === "web") url.searchParams.set("text_decorations", "false");
    url.searchParams.set("q", stringArg(args, "query"));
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
    const data = await braveGetJson(url.toString(), { Accept: "application/json", "X-Subscription-Token": key }, {
      timeoutMs: timeoutOf(config, 15_000),
      signal: context?.signal,
      onHeaders: (headers) => observeBraveQuota(headers, context),
    });
    const container = data[kind] as Record<string, unknown> | undefined;
    const rows = container?.results ?? data.results;
    return {
      items: Array.isArray(rows)
        ? rows.slice(0, limit).map((row) => normalizeItem(row, { html: true, dateKeys: ["page_age", "age"] }))
        : [],
    };
  }

  private async callImageSearch(
    args: Record<string, unknown>,
    key: string,
    config?: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const limit = Math.min(200, Math.max(1, Math.round(numberArg(args, "limit", 10))));
    const url = new URL(endpointOf(config, "https://api.search.brave.com", "/res/v1/images/search"));
    url.searchParams.set("q", stringArg(args, "query"));
    url.searchParams.set("count", String(limit));
    url.searchParams.set("country", stringArg(args, "country", "ALL").trim().toUpperCase() || "ALL");
    for (const [source, target] of [["searchLang", "search_lang"], ["safesearch", "safesearch"]] as const) {
      const value = stringArg(args, source).trim();
      if (value) url.searchParams.set(target, value);
    }
    if (typeof args.spellcheck === "boolean") url.searchParams.set("spellcheck", String(args.spellcheck));
    const data = await braveGetJson(url.toString(), { Accept: "application/json", "X-Subscription-Token": key }, {
      timeoutMs: timeoutOf(config, 15_000),
      signal: context?.signal,
      onHeaders: (headers) => observeBraveQuota(headers, context),
    });
    return { items: Array.isArray(data.results) ? data.results.slice(0, limit).map(normalizeBraveImage) : [] };
  }

  private async callVideoSearch(
    args: Record<string, unknown>,
    key: string,
    config?: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const limit = Math.min(50, Math.max(1, Math.round(numberArg(args, "limit", 10))));
    const url = new URL(endpointOf(config, "https://api.search.brave.com", "/res/v1/videos/search"));
    url.searchParams.set("q", stringArg(args, "query"));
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
    const data = await braveGetJson(url.toString(), { Accept: "application/json", "X-Subscription-Token": key }, {
      timeoutMs: timeoutOf(config, 15_000),
      signal: context?.signal,
      onHeaders: (headers) => observeBraveQuota(headers, context),
    });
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
    const query = stringArg(args, "query").trim();
    if (!query) throw new InvalidRequestError("brave_answer requires a non-empty query");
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

    const url = endpointOf(config, "https://api.search.brave.com", "/res/v1/chat/completions");
    const timeoutMs = timeoutOf(config, wantsStream && args.enableResearch === true ? 90_000 : 45_000);
    if (wantsStream) {
      return this.callAnswerSse(url, key, body, timeoutMs, context);
    }

    const data = await braveRequestJson(url, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-Subscription-Token": key,
      },
      body: JSON.stringify(body),
    }, {
      timeoutMs,
      ...(context?.signal ? { signal: context.signal } : {}),
      onHeaders: (headers) => observeBraveQuota(headers, context),
    });

    const choices = Array.isArray(data.choices) ? data.choices : [];
    const firstChoice = objectRecord(choices[0]);
    const message = objectRecord(firstChoice.message);
    const content = stringValue(message.content) ?? stringValue(data.answer);
    if (content === undefined) {
      throw new HttpError("HTTP 502: Brave Answers returned no answer content", 502, undefined, { noKeyRetry: true });
    }
    const citations = extractBraveAnswerCitations(data, message, content);
    const responseModel = stringValue(data.model);
    const usage = data.usage && typeof data.usage === "object" && !Array.isArray(data.usage)
      ? data.usage as Record<string, unknown>
      : undefined;
    return {
      text: content.trim(),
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
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = context?.signal ? AbortSignal.any([context.signal, timeoutSignal]) : timeoutSignal;
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Accept: "text/event-stream, application/json",
        "Content-Type": "application/json",
        "X-Subscription-Token": key,
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal,
    });
    try {
      observeBraveQuota(response.headers, context);
    } catch {
      // Advisory quota header hook must never abort a live response.
    }
    const rawText = await readLimitedText(response, DEFAULT_MAX_JSON_BYTES, { throwOnLimit: response.ok });
    if (!response.ok) {
      const safe = redact(rawText).slice(0, 500);
      throw classifyBraveError(new HttpError(`HTTP ${response.status}: ${safe}`, response.status, parseRateLimitResetMs(response.headers)));
    }
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    const trimmed = rawText.trim();
    if (contentType.includes("application/json") || trimmed.startsWith("{")) {
      let data: Record<string, unknown>;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new HttpError("HTTP 502: unexpected non-object JSON response", 502, undefined, { noKeyRetry: true });
        }
        data = parsed as Record<string, unknown>;
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(
          `HTTP 502: non-JSON response (${redact(rawText).replace(/\s+/g, " ").slice(0, 120)})`,
          502,
          undefined,
          { noKeyRetry: true },
        );
      }
      const choices = Array.isArray(data.choices) ? data.choices : [];
      const message = objectRecord(objectRecord(choices[0]).message);
      const content = stringValue(message.content) ?? stringValue(data.answer);
      if (content === undefined) {
        throw new HttpError("HTTP 502: Brave Answers returned no answer content", 502, undefined, { noKeyRetry: true });
      }
      const citations = extractBraveAnswerCitations(data, message, content);
      const responseModel = stringValue(data.model);
      const usage = data.usage && typeof data.usage === "object" && !Array.isArray(data.usage)
        ? data.usage as Record<string, unknown>
        : undefined;
      return {
        text: content.trim(),
        ...(citations.length ? { citations } : {}),
        ...(responseModel ? { model: responseModel } : {}),
        ...(usage ? { usage } : {}),
      };
    }

    const parts: string[] = [];
    const rawCitations: unknown[] = [];
    let responseModel: string | undefined;
    let usage: Record<string, unknown> | undefined;
    let parsedEvents = 0;
    for (const rawLine of rawText.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      let chunk: Record<string, unknown>;
      try {
        chunk = objectRecord(JSON.parse(payload));
      } catch {
        continue;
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
    }
    const content = parts.join("");
    if (parsedEvents === 0 || !content.trim()) {
      throw new HttpError("HTTP 502: Brave Answers SSE stream returned no answer content", 502, undefined, { noKeyRetry: true });
    }
    const citations = extractBraveAnswerCitations({ citations: rawCitations }, {}, content);
    return {
      text: content.trim(),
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
    const body: Record<string, unknown> = {
      q: stringArg(args, "query"),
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
      "Content-Type": "application/json",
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
    const data = await braveRequestJson(endpointOf(config, "https://api.search.brave.com", "/res/v1/llm/context"), {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    }, {
      timeoutMs: timeoutOf(config, 30_000),
      ...(context?.signal ? { signal: context.signal } : {}),
      onHeaders: (responseHeaders) => observeBraveQuota(responseHeaders, context),
    });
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
