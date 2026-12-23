import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { InvalidRequestError, TargetPageError } from "../../errors.js";
import { redact } from "../../provenance.js";
import type { NormalizedFetchPage, NormalizedFetchPageError, ProviderConfig } from "../../types.js";
import {
  cleanDomains, collectValidatedUrls, endpointOf, formatExtractedLink, formatExtractedPage, READ_ONLY_OPEN,
  requestJson, searchTool, timeoutOf, type RestAdapter, type RestAdapterContext,
} from "../base.js";
import {
  arrayArg, DEFAULT_ITEM_TEXT_CHARS, normalizeParallelImage, normalizeParallelItem, numberArg, objectRecord,
  stringArg, stringValue,
} from "../normalize.js";

function formatParallelWarning(entry: unknown): string {
  if (typeof entry === "string") return entry.trim();
  const obj = objectRecord(entry);
  const type = stringValue(obj.type)?.trim();
  const message = stringValue(obj.message)?.trim();
  const detail = objectRecord(obj.detail);
  const urls = Array.isArray(detail.urls)
    ? detail.urls.filter((u): u is string => typeof u === "string" && Boolean(u.trim())).map((u) => u.trim())
    : [];
  const base = message || (type ?? "");
  if (!base) return "";
  const prefix = type && type !== "warning" && !base.toLowerCase().includes(type.toLowerCase()) ? `[${type}] ` : "";
  const suffix = urls.length ? ` (${urls.join(", ")})` : "";
  return `${prefix}${base}${suffix}`;
}

function mergeWarnings(upstream: unknown, extra: readonly string[] = []): string[] | undefined {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  if (Array.isArray(upstream)) {
    for (const entry of upstream) add(formatParallelWarning(entry));
  } else if (typeof upstream === "string") {
    add(upstream);
  }
  for (const note of extra) add(note);
  return out.length ? out : undefined;
}

function parallelFetchPolicy(args: Record<string, unknown>): Record<string, string | number | boolean> | undefined {
  const policy: Record<string, string | number | boolean> = {};
  const asOf = stringArg(args, "asOf").trim();
  if (asOf) {
    if (args.maxAgeSeconds !== undefined) throw new InvalidRequestError("asOf and maxAgeSeconds cannot be combined");
    policy.as_of = asOf;
  } else if (typeof args.maxAgeSeconds === "number" && Number.isFinite(args.maxAgeSeconds)) {
    policy.max_age_seconds = Math.max(600, Math.round(args.maxAgeSeconds));
  }
  const rawTimeout = typeof args.timeoutSeconds === "number" && Number.isFinite(args.timeoutSeconds)
    ? args.timeoutSeconds
    : typeof args.fetchPolicyTimeoutSeconds === "number" && Number.isFinite(args.fetchPolicyTimeoutSeconds)
      ? args.fetchPolicyTimeoutSeconds
      : undefined;
  if (rawTimeout !== undefined) {
    if (rawTimeout <= 0) throw new InvalidRequestError("timeoutSeconds must be positive");
    policy.timeout_seconds = rawTimeout;
  }
  if (typeof args.disableCacheFallback === "boolean") {
    policy.disable_cache_fallback = args.disableCacheFallback;
  }
  return Object.keys(policy).length ? policy : undefined;
}

function parallelSourcePolicy(
  args: Record<string, unknown>,
  options: { allowAfterDate?: boolean } = {},
): { sourcePolicy?: Record<string, unknown>; hasPathPrefix: boolean } {
  const sourcePolicy: Record<string, unknown> = {};
  const include = cleanDomains(arrayArg(args, "includeDomains"));
  const exclude = cleanDomains(arrayArg(args, "excludeDomains"));
  if (include.length + exclude.length > 200) {
    throw new InvalidRequestError("Parallel source_policy allows at most 200 combined includeDomains and excludeDomains");
  }
  if (include.length) sourcePolicy.include_domains = include;
  if (exclude.length) sourcePolicy.exclude_domains = exclude;
  if (options.allowAfterDate) {
    const afterDate = stringArg(args, "afterDate").trim();
    if (afterDate) sourcePolicy.after_date = afterDate;
  }
  const hasPathPrefix = [...include, ...exclude].some((entry) => entry.includes("/"));
  return {
    ...(Object.keys(sourcePolicy).length ? { sourcePolicy } : {}),
    hasPathPrefix,
  };
}

function formatParallelExtractedSection(page: {
  title?: string;
  url?: string;
  date?: string;
  acquiredAt?: string;
  body: string;
  links?: readonly string[];
}): string {
  const rendered = formatExtractedPage({
    ...(page.title ? { title: page.title } : {}),
    ...(page.url ? { url: page.url } : {}),
    ...(page.date ? { date: page.date } : {}),
    body: page.body,
    ...(page.links?.length ? { links: page.links } : {}),
  });
  if (!page.acquiredAt) return rendered;
  const lines = rendered.split("\n");
  const urlIdx = lines.findIndex((line) => line.startsWith("URL: "));
  if (urlIdx >= 0) {
    const current = lines[urlIdx]!;
    lines[urlIdx] = page.date?.trim()
      ? `${current.slice(0, -1)}, acquired ${page.acquiredAt})`
      : `${current} (acquired ${page.acquiredAt})`;
    return lines.join("\n");
  }
  return `${rendered}\n\nAcquired: ${page.acquiredAt}`;
}

export class ParallelAdapter implements RestAdapter {
  tools(): Tool[] {
    const search = searchTool(
      "parallel_search",
      "Parallel Search",
      "Search Parallel's AI-native index with a natural-language objective and LLM-optimized excerpts. Supply 1-3 concise keyword queries when possible.",
      {
        searchQueries: {
          type: "array",
          minItems: 1,
          maxItems: 5,
          items: { type: "string", maxLength: 200 },
          description: "Concise 3-6 word keyword searches; the main query is used if omitted",
        },
        mode: {
          type: "string",
          enum: ["turbo", "fast", "basic", "advanced"],
          default: "fast",
          description: "Fast is the recommended default for most agents and shares turbo's price tier; turbo minimizes latency (English/Japanese, no path-prefix domain filters), basic returns extended excerpts at the same price tier as advanced, and advanced targets highest-quality multi-hop retrieval",
        },
        maxCharsTotal: { type: "integer", minimum: 1 },
        maxResults: { type: "integer", minimum: 1, maximum: 20 },
        maxCharsPerResult: { type: "integer", minimum: 1, description: "Approximate per-result budget; mapped to max_chars_total when maxCharsTotal is unset" },
        includeDomains: { type: "array", items: { type: "string" } },
        excludeDomains: { type: "array", items: { type: "string" } },
        afterDate: { type: "string", format: "date", description: "Only include content published on or after this YYYY-MM-DD date" },
        maxAgeSeconds: { type: "integer", minimum: 600, description: "Max cached page age in seconds before a live fetch (not a publish-date filter; use afterDate)" },
        timeoutSeconds: { type: "number", exclusiveMinimum: 0, description: "Timeout in seconds for live fetch when content is unavailable in cache" },
        disableCacheFallback: { type: "boolean", description: "When true, fail instead of falling back to stale cached content if live fetch fails or times out" },
        asOf: {
          anyOf: [{ type: "string", format: "date" }, { type: "string", format: "date-time" }],
          description: "Lookback snapshot cutoff. Requires Parallel account access and cannot be combined with maxAgeSeconds.",
        },
        includeImageUrl: { type: "boolean", default: false, description: "Include each result's preview image URL (og:image / twitter:image) at no extra cost" },
        includeFaviconUrl: { type: "boolean", default: false, description: "Include each result's site favicon URL at no extra cost" },
        location: { type: "string", minLength: 2, maxLength: 2, description: "ISO 3166-1 alpha-2 country code" },
        sessionId: { type: "string", maxLength: 1000 },
        clientModel: { type: "string" },
      },
    );
    const extract: Tool = {
      name: "parallel_extract",
      title: "Parallel Extract",
      description: "Extract clean, LLM-optimized Markdown excerpts or full page content from 1-20 public URLs via Parallel's v1 Extract API. mode=advanced interacts with pages (tabs, forms, pagination) to reach content described by objective.",
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string", minLength: 1, description: "Single public http(s) URL to extract" },
          urls: {
            type: "array",
            minItems: 1,
            maxItems: 20,
            items: { type: "string", minLength: 1 },
            description: "Up to 20 public http(s) URLs to extract",
          },
          mode: {
            type: "string",
            enum: ["fast", "advanced"],
            default: "fast",
            description: "fast reads each page as loaded ($1/1k); advanced also interacts with tabs, forms, and pagination ($5/1k, unavailable on eu.parallel.ai)",
          },
          objective: { type: "string", description: "Optional natural-language goal to focus extracted excerpts (and guide advanced mode interaction)" },
          searchQueries: {
            type: "array",
            minItems: 1,
            maxItems: 5,
            items: { type: "string", maxLength: 200 },
            description: "Optional keyword queries to focus extracted excerpts",
          },
          fullContent: { type: "boolean", default: true, description: "Return full Markdown page content alongside excerpts" },
          links: { type: "boolean", description: "Return extracted links from each page" },
          maxCharsPerResult: { type: "integer", minimum: 100, description: "Max characters per URL" },
          maxCharsTotal: { type: "integer", minimum: 100 },
          maxAgeSeconds: { type: "integer", minimum: 600, description: "Max cached content age in seconds before live fetch (min 600)" },
          timeoutSeconds: { type: "number", exclusiveMinimum: 0, description: "Live fetch timeout in seconds (also caps page interaction in advanced mode)" },
          disableCacheFallback: { type: "boolean", description: "When true, return an error instead of falling back to stale cached content on live fetch failure" },
          asOf: {
            anyOf: [{ type: "string", format: "date" }, { type: "string", format: "date-time" }],
            description: "Lookback snapshot cutoff. Requires Parallel account access and cannot be combined with maxAgeSeconds.",
          },
          sessionId: { type: "string", maxLength: 1000 },
          clientModel: { type: "string" },
        },
        additionalProperties: false,
      },
      annotations: READ_ONLY_OPEN,
    };
    const imageSearch = searchTool(
      "parallel_image_search",
      "Parallel Image Search",
      "Search Parallel's web image index with keyword queries and a natural-language objective. Returns direct image URLs, source page URLs, and dimensions.",
      {
        searchQueries: {
          type: "array",
          minItems: 1,
          maxItems: 3,
          items: { type: "string", maxLength: 200 },
          description: "Up to 3 concise keyword image queries; defaults to [query]",
        },
        limit: { type: "integer", minimum: 1, maximum: 20, default: 10 },
        mode: {
          type: "string",
          enum: ["fast", "advanced"],
          default: "fast",
          description: "fast minimizes latency and cost; advanced targets higher-quality image discovery",
        },
        includeDomains: { type: "array", items: { type: "string" }, description: "Only return images from these source page domains or path prefixes" },
        excludeDomains: { type: "array", items: { type: "string" }, description: "Exclude images matching these source page or image URL domains/paths" },
        location: { type: "string", minLength: 2, maxLength: 2, description: "ISO 3166-1 alpha-2 country code" },
        sessionId: { type: "string", maxLength: 1000 },
        clientModel: { type: "string" },
      },
    );
    return [search, extract, imageSearch];
  }

  async call(
    tool: string,
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    if (tool === "parallel_extract") return this.callExtract(args, key, config, context);
    if (tool === "parallel_image_search") return this.callImageSearch(args, key, config, context);
    if (tool !== "parallel_search") {
      throw new InvalidRequestError(`Unsupported Parallel tool: ${tool}`);
    }
    return this.callSearch(args, key, config, context);
  }

  private async callSearch(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const query = stringArg(args, "query");
    const searches = arrayArg(args, "searchQueries");
    const localWarnings: string[] = [];
    const body: Record<string, unknown> = {
      objective: query,
      search_queries: searches.length ? searches : [Array.from(query).slice(0, 200).join("")],
      mode: stringArg(args, "mode", "fast"),
    };
    for (const [source, target] of [
      ["maxCharsTotal", "max_chars_total"],
      ["sessionId", "session_id"],
      ["clientModel", "client_model"],
    ] as const) {
      const value = args[source];
      if (value !== undefined && value !== null && value !== "") body[target] = value;
    }
    if (typeof args.includeImageUrl === "boolean") body.include_image_url = args.includeImageUrl;
    if (typeof args.includeFaviconUrl === "boolean") body.include_favicon_url = args.includeFaviconUrl;
    const advanced: Record<string, unknown> = {};
    const { sourcePolicy, hasPathPrefix } = parallelSourcePolicy(args, { allowAfterDate: true });
    if (body.mode === "turbo" && hasPathPrefix) {
      body.mode = "fast";
      localWarnings.push("Parallel turbo mode does not support domain/path prefixes; promoted mode to fast");
    }
    if (sourcePolicy) advanced.source_policy = sourcePolicy;
    const fetchPolicy = parallelFetchPolicy(args);
    if (fetchPolicy) advanced.fetch_policy = fetchPolicy;
    const maxResults = typeof args.maxResults === "number" && Number.isFinite(args.maxResults)
      ? Math.min(20, Math.max(1, Math.round(args.maxResults)))
      : Math.min(20, Math.max(1, Math.round(numberArg(args, "limit", 6))));
    const maxCharsPerResult = typeof args.maxCharsPerResult === "number" && Number.isFinite(args.maxCharsPerResult)
      ? args.maxCharsPerResult
      : undefined;
    if (body.max_chars_total === undefined && maxCharsPerResult !== undefined) {
      // Parallel v1 Search uses top-level max_chars_total instead of advanced_settings.excerpt_settings.
      body.max_chars_total = Math.max(1, Math.round(maxCharsPerResult * maxResults));
    }
    advanced.max_results = maxResults;
    if (stringArg(args, "location").trim()) advanced.location = stringArg(args, "location").trim().toLowerCase();
    if (Object.keys(advanced).length) body.advanced_settings = advanced;
    const fetchTimeoutSeconds = typeof fetchPolicy?.timeout_seconds === "number" ? fetchPolicy.timeout_seconds : undefined;
    const defaultTimeoutMs = fetchTimeoutSeconds !== undefined
      ? Math.max(60_000, Math.round(fetchTimeoutSeconds * 1000) + 15_000)
      : 60_000;
    const data = await requestJson(endpointOf(config, "https://api.parallel.ai", "/v1/search"), {
      method: "POST",
      headers: { "x-api-key": key, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }, {
      timeoutMs: timeoutOf(config, defaultTimeoutMs),
      ...(context?.signal ? { signal: context.signal } : {}),
    });
    const maxCharsTotalNum = typeof body.max_chars_total === "number" && Number.isFinite(body.max_chars_total)
      ? Math.min(32_000, Math.max(1, Math.round(body.max_chars_total)))
      : 0;
    const itemMaxChars = Math.max(
      DEFAULT_ITEM_TEXT_CHARS,
      maxCharsPerResult ? Math.round(maxCharsPerResult) : 0,
      maxCharsTotalNum,
    );
    return {
      items: Array.isArray(data.results)
        ? data.results.slice(0, maxResults).map((row) => {
            const item = normalizeParallelItem(row, itemMaxChars);
            const record = objectRecord(row);
            const previewImageUrl = stringValue(record.image_url)?.trim();
            const faviconUrl = stringValue(record.favicon_url)?.trim();
            return {
              ...item,
              ...(previewImageUrl ? { previewImageUrl } : {}),
              ...(faviconUrl ? { faviconUrl } : {}),
            };
          })
        : [],
      searchId: data.search_id,
      sessionId: data.session_id,
      warnings: mergeWarnings(data.warnings, localWarnings),
      usage: data.usage,
    };
  }

  private async callExtract(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const urls = collectValidatedUrls(args, "parallel_extract", 20);
    const body: Record<string, unknown> = { urls };
    const rawMode = stringArg(args, "mode").trim();
    if (rawMode && rawMode !== "fast" && rawMode !== "advanced") {
      throw new InvalidRequestError('parallel_extract mode must be "fast" or "advanced"');
    }
    const mode = rawMode === "advanced" ? "advanced" : "fast";
    if (mode === "advanced") body.mode = "advanced";
    if (stringArg(args, "objective")) body.objective = stringArg(args, "objective");
    const searches = arrayArg(args, "searchQueries");
    if (searches.length) body.search_queries = searches;
    for (const [source, target] of [
      ["maxCharsTotal", "max_chars_total"],
      ["sessionId", "session_id"],
      ["clientModel", "client_model"],
    ] as const) {
      const value = args[source];
      if (value !== undefined && value !== null && value !== "") body[target] = value;
    }
    const advanced: Record<string, unknown> = {};
    const fullContent = args.fullContent !== false;
    const maxCharsPerResult = typeof args.maxCharsPerResult === "number" && Number.isFinite(args.maxCharsPerResult)
      ? args.maxCharsPerResult
      : undefined;
    if (fullContent) {
      advanced.full_content = maxCharsPerResult !== undefined ? { max_chars_per_result: maxCharsPerResult } : true;
    } else if (maxCharsPerResult !== undefined) {
      advanced.excerpt_settings = { max_chars_per_result: maxCharsPerResult };
    }
    const fetchPolicy = parallelFetchPolicy(args);
    if (fetchPolicy) advanced.fetch_policy = fetchPolicy;
    if (args.links === true) advanced.links = true;
    if (Object.keys(advanced).length) body.advanced_settings = advanced;
    const fetchTimeoutSeconds = typeof fetchPolicy?.timeout_seconds === "number" ? fetchPolicy.timeout_seconds : undefined;
    const defaultTimeoutMs = mode === "advanced"
      ? (fetchTimeoutSeconds !== undefined ? Math.max(60_000, Math.round(fetchTimeoutSeconds * 1000) + 20_000) : 180_000)
      : (fetchTimeoutSeconds !== undefined ? Math.max(60_000, Math.round(fetchTimeoutSeconds * 1000) + 15_000) : 60_000);
    const data = await requestJson(endpointOf(config, "https://api.parallel.ai", "/v1/extract"), {
      method: "POST",
      headers: { "x-api-key": key, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }, {
      timeoutMs: timeoutOf(config, defaultTimeoutMs, mode === "advanced" ? { maxMs: 600_000 } : undefined),
      ...(context?.signal ? { signal: context.signal } : {}),
    });
    const results = Array.isArray(data.results) ? data.results.map(objectRecord) : [];
    const errors = Array.isArray(data.errors) ? data.errors.map(objectRecord) : [];
    const matchRequestedUrl = buildParallelUrlMatcher(urls);
    const seenErrorUrls = new Set<string>();
    const pageErrors: NormalizedFetchPageError[] = errors
      .map((entry): NormalizedFetchPageError | undefined => {
        const rawErrUrl = stringValue(entry.url)?.trim();
        const errUrl = matchRequestedUrl(rawErrUrl) ?? rawErrUrl;
        if (!errUrl || seenErrorUrls.has(errUrl)) return undefined;
        seenErrorUrls.add(errUrl);
        const status = typeof entry.http_status_code === "number"
          && Number.isInteger(entry.http_status_code)
          && entry.http_status_code >= 400
          && entry.http_status_code <= 599
          ? entry.http_status_code
          : undefined;
        const rawDetail = stringValue(entry.content)?.trim() || stringValue(entry.error_type)?.trim() || "fetch_error";
        const detail = redact(rawDetail).slice(0, 500);
        return {
          url: errUrl,
          error: `Parallel extract failed${status ? ` (page answered ${status})` : ""}: ${detail}`,
          ...(status !== undefined ? { status } : {}),
        };
      })
      .filter((item): item is NormalizedFetchPageError => item !== undefined);
    if (results.length === 0 && errors.length > 0) {
      const firstErr = errors[0] ?? {};
      const firstStatus = typeof firstErr.http_status_code === "number"
        && Number.isInteger(firstErr.http_status_code)
        && firstErr.http_status_code >= 400
        && firstErr.http_status_code <= 599
        ? firstErr.http_status_code
        : undefined;
      const rawDetail = stringValue(firstErr.content)?.trim() || stringValue(firstErr.error_type)?.trim() || "fetch_error";
      const detail = redact(rawDetail).slice(0, 500);
      for (const reqUrl of urls) {
        if (!seenErrorUrls.has(reqUrl)) {
          seenErrorUrls.add(reqUrl);
          pageErrors.push({
            url: reqUrl,
            error: "Parallel extract omitted target page from response",
          });
        }
      }
      const sharedStatus = pageErrors.length > 0 && pageErrors.every((entry) => entry.status === pageErrors[0]!.status)
        ? pageErrors[0]!.status
        : undefined;
      throw new TargetPageError(
        `Parallel extract failed${firstStatus ? ` (page answered ${firstStatus})` : ""}: ${detail}`,
        sharedStatus,
        pageErrors.length ? pageErrors : undefined,
      );
    }
    const batchPages: NormalizedFetchPage[] = [];
    const batchErrors: NormalizedFetchPageError[] = [...pageErrors];
    const seenPageUrls = new Set<string>();
    const sections: string[] = [];
    for (const entry of results) {
      const title = stringValue(entry.title)?.trim();
      const requestedUrl = stringValue(entry.url)?.trim();
      const finalUrl = stringValue(entry.final_url)?.trim();
      const displayUrl = finalUrl || requestedUrl;
      const canonicalUrl = matchRequestedUrl(requestedUrl)
        ?? matchRequestedUrl(finalUrl)
        ?? (results.length === 1 && urls.length === 1 ? urls[0] : undefined)
        ?? requestedUrl
        ?? displayUrl;
      const date = stringValue(entry.publish_date)?.trim();
      const acquiredAt = stringValue(entry.acquired_at)?.trim();
      const full = stringValue(entry.full_content)?.trim();
      const excerpts = Array.isArray(entry.excerpts)
        ? entry.excerpts.map((part) => (typeof part === "string" ? part.trim() : "")).filter(Boolean).join("\n\n")
        : "";
      const bodyText = full || excerpts;
      const links = args.links === true && Array.isArray(entry.links)
        ? entry.links.slice(0, 50).map(formatExtractedLink).filter(Boolean)
        : [];
      if (!bodyText && !links.length) {
        if (canonicalUrl && !seenPageUrls.has(canonicalUrl) && !seenErrorUrls.has(canonicalUrl)) {
          seenErrorUrls.add(canonicalUrl);
          batchErrors.push({ url: canonicalUrl, error: "Parallel extract returned no content for the page" });
        }
        continue;
      }
      if (canonicalUrl && !seenPageUrls.has(canonicalUrl)) {
        seenPageUrls.add(canonicalUrl);
        const excerptOnly = !full && Boolean(excerpts);
        batchPages.push({
          url: canonicalUrl,
          ...(finalUrl && finalUrl !== canonicalUrl ? { finalUrl } : {}),
          ...(title ? { title } : {}),
          ...(date ? { date } : {}),
          text: bodyText,
          ...(links.length ? { links } : {}),
          ...(excerptOnly ? { excerptOnly: true } : {}),
        });
      }
      sections.push(formatParallelExtractedSection({
        ...(title ? { title } : {}),
        ...(displayUrl ? { url: displayUrl } : {}),
        ...(date ? { date } : {}),
        ...(acquiredAt ? { acquiredAt } : {}),
        body: bodyText,
        ...(links.length ? { links } : {}),
      }));
    }
    for (const reqUrl of urls) {
      if (!seenPageUrls.has(reqUrl) && !seenErrorUrls.has(reqUrl)) {
        seenErrorUrls.add(reqUrl);
        batchErrors.push({ url: reqUrl, error: "Parallel extract omitted target page from response" });
      }
    }
    if (!sections.length) {
      throw new TargetPageError(
        "Parallel extract returned no content for the page",
        undefined,
        batchErrors.length ? batchErrors : undefined,
      );
    }
    return {
      text: sections.join("\n\n---\n\n"),
      results,
      errors,
      batchPages,
      batchErrors,
      extractId: data.extract_id,
      sessionId: data.session_id,
      warnings: mergeWarnings(data.warnings),
      usage: data.usage,
    };
  }

  private async callImageSearch(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const query = stringArg(args, "query");
    const searches = arrayArg(args, "searchQueries");
    const limit = Math.min(20, Math.max(1, Math.round(numberArg(args, "limit", 10))));
    const body: Record<string, unknown> = {
      objective: query,
      search_queries: searches.length ? searches : [Array.from(query).slice(0, 200).join("")],
      mode: stringArg(args, "mode", "fast"),
    };
    for (const [source, target] of [
      ["sessionId", "session_id"],
      ["clientModel", "client_model"],
    ] as const) {
      const value = args[source];
      if (value !== undefined && value !== null && value !== "") body[target] = value;
    }
    const advanced: Record<string, unknown> = { max_results: limit };
    const { sourcePolicy } = parallelSourcePolicy(args);
    if (sourcePolicy) advanced.source_policy = sourcePolicy;
    if (stringArg(args, "location").trim()) advanced.location = stringArg(args, "location").trim().toLowerCase();
    body.advanced_settings = advanced;
    const data = await requestJson(endpointOf(config, "https://api.parallel.ai", "/v1/images/search"), {
      method: "POST",
      headers: { "x-api-key": key, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }, {
      timeoutMs: timeoutOf(config, 30_000),
      ...(context?.signal ? { signal: context.signal } : {}),
    });
    return {
      items: Array.isArray(data.results) ? data.results.slice(0, limit).map(normalizeParallelImage) : [],
      searchId: data.search_id,
      sessionId: data.session_id,
      warnings: mergeWarnings(data.warnings),
      usage: data.usage,
    };
  }
}

function stripTrailingSlashForMatch(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.pathname.length > 1 && parsed.pathname.endsWith("/")) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, "");
    }
    return parsed.toString();
  } catch {
    return rawUrl.replace(/\/+$/, "");
  }
}

function buildParallelUrlMatcher(urls: readonly string[]): (candidate: string | undefined) => string | undefined {
  const byExact = new Set(urls);
  const byCanonical = new Map<string, string>();
  const byNoSlash = new Map<string, string | null>();
  for (const reqUrl of urls) {
    try {
      byCanonical.set(new URL(reqUrl).toString(), reqUrl);
    } catch {
      byCanonical.set(reqUrl, reqUrl);
    }
    const noSlash = stripTrailingSlashForMatch(reqUrl);
    byNoSlash.set(noSlash, byNoSlash.has(noSlash) ? null : reqUrl);
  }
  return (candidate: string | undefined): string | undefined => {
    if (!candidate) return undefined;
    if (byExact.has(candidate)) return candidate;
    try {
      const hit = byCanonical.get(new URL(candidate).toString());
      if (hit) return hit;
    } catch {
      // Fall through to slash-stripped matching.
    }
    const noSlashHit = byNoSlash.get(stripTrailingSlashForMatch(candidate));
    return noSlashHit ?? undefined;
  };
}
