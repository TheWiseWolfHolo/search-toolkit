import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { HttpError, InvalidRequestError, TargetPageError } from "../../errors.js";
import type { ProviderConfig } from "../../types.js";
import {
  cleanHosts, collectValidatedUrls, formatExtractedLink, formatExtractedPage, READ_ONLY_OPEN, requestJson,
  searchTool, timeoutOf, validateFetchTargetUrl, type RestAdapter, type RestAdapterContext,
} from "../base.js";
import { arrayArg, normalizeItem, numberArg, objectRecord, stringArg, stringValue } from "../normalize.js";

const SEARCH_ENDPOINT = "https://api.search.tinyfish.ai";
const FETCH_ENDPOINT = "https://api.fetch.tinyfish.ai";

const FETCH_TOOL: Tool = {
  name: "tinyfish_fetch",
  title: "TinyFish Fetch",
  description: "Read 1-10 known URLs through TinyFish's Chromium-rendered Fetch API and return clean Markdown, HTML, or a JSON document tree. Free up to 1,000 URLs a day.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", minLength: 1, description: "Single public http(s) URL" },
      urls: { type: "array", minItems: 1, maxItems: 10, items: { type: "string", minLength: 1 } },
      format: { type: "string", enum: ["markdown", "html", "json"], default: "markdown" },
      purpose: { type: "string", minLength: 1, maxLength: 2000, description: "Why the pages are being read; helps extraction" },
      links: { type: "boolean", description: "Also return the page's links" },
      imageLinks: { type: "boolean", description: "Also return image URLs found on the page" },
      iframeLinks: { type: "boolean", description: "Also return iframe src URLs found on the page" },
      ttl: { type: "integer", minimum: 0, description: "Accept cached copies younger than this many seconds; 0 forces a live fetch" },
      includeValidators: { type: "boolean", description: "Return ETag and Last-Modified validators for each URL when available" },
      ifNoneMatch: { type: "string", minLength: 1, description: "ETag from a previous fetch. Single URL only" },
      ifModifiedSince: { type: "string", minLength: 1, description: "Last-Modified value from a previous fetch. Single URL only" },
      includeSelectors: { type: "array", minItems: 1, maxItems: 20, items: { type: "string", minLength: 1 }, description: "CSS selectors to keep" },
      excludeSelectors: { type: "array", minItems: 1, maxItems: 20, items: { type: "string", minLength: 1 }, description: "CSS selectors to drop" },
      perUrlTimeoutMs: { type: "integer", minimum: 1, maximum: 110_000, default: 45_000, description: "Per-URL render timeout in milliseconds (1-110000)" },
    },
    additionalProperties: false,
  },
  annotations: READ_ONLY_OPEN,
};

function resolveTinyfishUrl(config: ProviderConfig | undefined, kind: "search" | "fetch"): string {
  const optionKey = kind === "search" ? "searchBaseUrl" : "fetchBaseUrl";
  const rawOption = config?.options?.[optionKey];
  if (typeof rawOption === "string" && rawOption.trim()) {
    validateFetchTargetUrl(rawOption.trim(), `tinyfish_${kind}`);
    return rawOption.trim();
  }
  const configuredBase = config?.integration.kind === "rest" && config.integration.baseUrl
    ? config.integration.baseUrl.trim()
    : undefined;
  if (!configuredBase) return kind === "search" ? SEARCH_ENDPOINT : FETCH_ENDPOINT;
  const lower = configuredBase.toLowerCase();
  if (kind === "search") {
    return lower.includes("api.fetch.tinyfish.ai") || /\/fetch\/?$/.test(lower)
      ? SEARCH_ENDPOINT
      : configuredBase;
  }
  // Avoid routing POST fetch requests onto a search-only baseUrl when search & fetch live on separate hosts.
  return lower.includes("fetch") ? configuredBase : FETCH_ENDPOINT;
}

export class TinyfishAdapter implements RestAdapter {
  tools(): Tool[] {
    return [searchTool(
      "tinyfish_search",
      "TinyFish Search",
      "Search through TinyFish's official Search API (web, news, and research papers). TinyFish browser automation remains available through its official CLI/MCP separately.",
      {
        location: { type: "string" },
        language: { type: "string" },
        purpose: { type: "string", maxLength: 2000, description: "Why the results are needed; guides ranking and snippet selection" },
        domainType: { type: "string", enum: ["web", "news", "research_paper"], description: "Vertical filter: web, news, or research_paper" },
        page: { type: "integer", minimum: 0, maximum: 10, description: "Zero-based pagination page (0-10)" },
        recencyMinutes: { type: "integer", minimum: 1, maximum: 5_256_000, description: "Only return results from the past N minutes (not for research_paper or with afterDate/beforeDate)" },
        afterDate: { type: "string", format: "date", description: "Only include results published on or after YYYY-MM-DD (not for research_paper)" },
        beforeDate: { type: "string", format: "date", description: "Only include results published on or before YYYY-MM-DD (not for research_paper)" },
        pubYearMin: { type: "integer", minimum: 0, maximum: 9999, description: "Lower publication-year bound (inclusive); only for domainType=research_paper" },
        pubYearMax: { type: "integer", minimum: 0, maximum: 9999, description: "Upper publication-year bound (inclusive); only for domainType=research_paper" },
        includeDomains: { type: "array", items: { type: "string" } },
        excludeDomains: { type: "array", items: { type: "string" } },
      },
    ), FETCH_TOOL];
  }

  async call(
    tool: string,
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    if (tool === "tinyfish_fetch") return this.fetch(args, key, config, context);
    const limit = Math.max(1, Math.round(numberArg(args, "limit", 6)));
    const domainType = stringArg(args, "domainType").trim();
    const afterDate = stringArg(args, "afterDate").trim();
    const beforeDate = stringArg(args, "beforeDate").trim();
    const hasRecency = typeof args.recencyMinutes === "number" && Number.isFinite(args.recencyMinutes);
    const pubYearMin = typeof args.pubYearMin === "number" && Number.isFinite(args.pubYearMin)
      ? Math.round(args.pubYearMin)
      : undefined;
    const pubYearMax = typeof args.pubYearMax === "number" && Number.isFinite(args.pubYearMax)
      ? Math.round(args.pubYearMax)
      : undefined;
    if (hasRecency && (afterDate || beforeDate)) {
      throw new InvalidRequestError("TinyFish Search cannot combine recencyMinutes with afterDate or beforeDate");
    }
    if (domainType === "research_paper" && (hasRecency || afterDate || beforeDate)) {
      throw new InvalidRequestError("TinyFish Search does not support recencyMinutes, afterDate, or beforeDate for domainType=research_paper; use pubYearMin/pubYearMax");
    }
    if ((pubYearMin !== undefined || pubYearMax !== undefined) && domainType !== "research_paper") {
      throw new InvalidRequestError("TinyFish Search pubYearMin and pubYearMax require domainType=research_paper");
    }
    if (pubYearMin !== undefined && pubYearMax !== undefined && pubYearMin > pubYearMax) {
      throw new InvalidRequestError("TinyFish Search pubYearMin must be <= pubYearMax");
    }
    if (afterDate && beforeDate && afterDate > beforeDate) {
      throw new InvalidRequestError("TinyFish Search afterDate must be <= beforeDate");
    }
    const url = new URL(resolveTinyfishUrl(config, "search"));
    url.searchParams.set("query", stringArg(args, "query"));
    for (const [source, target] of [
      ["location", "location"],
      ["language", "language"],
      ["purpose", "purpose"],
      ["domainType", "domain_type"],
      ["afterDate", "after_date"],
      ["beforeDate", "before_date"],
    ] as const) {
      const value = stringArg(args, source).trim();
      if (value) url.searchParams.set(target, value);
    }
    if (typeof args.page === "number" && Number.isFinite(args.page)) {
      url.searchParams.set("page", String(Math.min(10, Math.max(0, Math.round(args.page)))));
    }
    if (hasRecency) {
      url.searchParams.set("recency_minutes", String(Math.max(1, Math.round(args.recencyMinutes as number))));
    }
    if (pubYearMin !== undefined) url.searchParams.set("pub_year_min", String(pubYearMin));
    if (pubYearMax !== undefined) url.searchParams.set("pub_year_max", String(pubYearMax));
    const includeDomains = cleanHosts(arrayArg(args, "includeDomains"));
    const excludeDomains = cleanHosts(arrayArg(args, "excludeDomains"));
    if (includeDomains.length) url.searchParams.set("include_domains", includeDomains.join(","));
    if (excludeDomains.length) url.searchParams.set("exclude_domains", excludeDomains.join(","));
    const data = await requestJson(url.toString(), {
      headers: { "X-API-Key": key },
    }, {
      timeoutMs: timeoutOf(config, 15_000),
      ...(context?.signal ? { signal: context.signal } : {}),
    });
    return {
      items: Array.isArray(data.results)
        ? data.results.slice(0, limit).map((row) => normalizeTinyfishItem(row))
        : [],
    };
  }

  private async fetch(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const urls = collectValidatedUrls(args, "tinyfish_fetch", 10);
    const format = stringArg(args, "format", "markdown");
    const perUrlTimeoutMs = typeof args.perUrlTimeoutMs === "number" && Number.isFinite(args.perUrlTimeoutMs)
      ? args.perUrlTimeoutMs
      : 45_000;
    const body: Record<string, unknown> = { urls, format, per_url_timeout_ms: perUrlTimeoutMs };
    if (stringArg(args, "purpose").trim()) body.purpose = stringArg(args, "purpose").trim();
    if (typeof args.links === "boolean") body.links = args.links;
    if (typeof args.imageLinks === "boolean") body.image_links = args.imageLinks;
    if (typeof args.iframeLinks === "boolean") body.iframe_links = args.iframeLinks;
    if (typeof args.ttl === "number" && Number.isFinite(args.ttl)) body.ttl = args.ttl;
    if (args.includeValidators === true) body.include_etag_and_last_modified = true;
    let hasConditional = false;
    for (const [source, target] of [["ifNoneMatch", "if_none_match"], ["ifModifiedSince", "if_modified_since"]] as const) {
      if (args[source] === undefined) continue;
      const value = stringArg(args, source).trim();
      if (!value) throw new InvalidRequestError(`TinyFish ${source} must not be blank`);
      if (urls.length !== 1) throw new InvalidRequestError("TinyFish conditional fetch requires one URL");
      body[target] = value;
      hasConditional = true;
    }
    for (const [source, target] of [["includeSelectors", "include_selectors"], ["excludeSelectors", "exclude_selectors"]] as const) {
      const values = arrayArg(args, source);
      if (values.length) body[target] = values;
    }
    const requestedValidators = args.includeValidators === true || hasConditional;
    const fetchUrl = resolveTinyfishUrl(config, "fetch");
    const defaultClientTimeoutMs = urls.length > 1
      ? Math.max(150_000, perUrlTimeoutMs + 30_000)
      : Math.max(60_000, perUrlTimeoutMs + 15_000);
    let responseEtag: string | undefined;
    let responseLastModified: string | undefined;
    let data: Record<string, unknown>;
    try {
      data = await requestJson(fetchUrl, {
        method: "POST",
        headers: { "X-API-Key": key, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }, {
        timeoutMs: timeoutOf(config, defaultClientTimeoutMs),
        ...(context?.signal ? { signal: context.signal } : {}),
        onHeaders: (headers) => {
          responseEtag = headers.get("etag")?.trim() || undefined;
          responseLastModified = headers.get("last-modified")?.trim() || undefined;
        },
      });
    } catch (error) {
      if (hasConditional && error instanceof HttpError && error.status === 304) {
        const validator = {
          url: urls[0] as string,
          ...(responseEtag ? { etag: responseEtag } : {}),
          ...(responseLastModified ? { lastModified: responseLastModified } : {}),
          notModified: true,
        };
        const validators = [validator];
        return { text: `Not modified\n\nCache validators\n${JSON.stringify(validators)}`, validators };
      }
      throw error;
    }
    const results = Array.isArray(data.results) ? data.results.map(objectRecord) : [];
    const errors = Array.isArray(data.errors) ? data.errors.map(objectRecord) : [];
    const readable = results.filter((page) => readableText(page.text));
    const validators = results.flatMap((page) => {
      const url = stringValue(page.final_url) ?? stringValue(page.url) ?? (results.length === 1 ? urls[0] : undefined);
      const etag = stringValue(page.etag);
      const lastModified = stringValue(page.last_modified);
      const notModified = page.not_modified === true;
      return url && (etag || lastModified || notModified) ? [{
        url,
        ...(etag ? { etag } : {}),
        ...(lastModified ? { lastModified } : {}),
        ...(notModified ? { notModified } : {}),
      }] : [];
    });
    const appendValidatorText = requestedValidators && validators.length > 0 && format === "markdown";
    const validatorText = appendValidatorText ? `\n\nCache validators\n${JSON.stringify(validators)}` : "";
    if (!readable.length && validators.some((page) => page.notModified)) {
      const notModifiedSuffix = validators.length ? `\n\nCache validators\n${JSON.stringify(validators)}` : "";
      return { text: `Not modified${notModifiedSuffix}`, validators };
    }
    if (!readable.length) {
      // Per-URL failures are about the page (bot_blocked, page_not_found, timeout), not the key.
      const first = errors[0] ?? {};
      const code = stringValue(first.error) ?? (results.length ? "empty_content" : "fetch_error");
      const pageStatus = typeof first.status === "number" ? first.status : code === "page_not_found" ? 404 : undefined;
      const selectorDetails = code === "selector_not_matched" ? formatSelectorHints(first) : "";
      throw new TargetPageError(
        `TinyFish fetch failed: ${code}${pageStatus ? ` (page answered ${pageStatus})` : ""}${selectorDetails}`,
        pageStatus,
      );
    }
    const warnings: string[] = [];
    const text = readable.map((page) => {
      const title = stringValue(page.title);
      const url = stringValue(page.final_url) ?? stringValue(page.url);
      const date = stringValue(page.published_date);
      const links = args.links === true && Array.isArray(page.links)
        ? page.links.slice(0, 50).map(formatExtractedLink).filter(Boolean)
        : [];
      const imageLinks = args.imageLinks === true && Array.isArray(page.image_links)
        ? page.image_links.slice(0, 50).map(formatExtractedLink).filter(Boolean)
        : [];
      const iframeLinks = args.iframeLinks === true && Array.isArray(page.iframe_links)
        ? page.iframe_links.slice(0, 50).map(formatExtractedLink).filter(Boolean)
        : [];
      if (Array.isArray(page.unmatched_selectors) && page.unmatched_selectors.length) {
        warnings.push(`unmatched selectors${url ? ` on ${url}` : ""}: ${page.unmatched_selectors.map(String).join(", ")}`);
      }
      const extras = [
        imageLinks.length ? `Image links:\n${imageLinks.join("\n")}` : "",
        iframeLinks.length ? `Iframe links:\n${iframeLinks.join("\n")}` : "",
      ].filter(Boolean);
      const formattedPage = formatExtractedPage({
        ...(title ? { title } : {}),
        ...(url ? { url } : {}),
        ...(date ? { date } : {}),
        body: readableText(page.text),
        ...(links.length ? { links } : {}),
      });
      return extras.length && format === "markdown" ? `${formattedPage}\n\n${extras.join("\n\n")}` : formattedPage;
    }).join("\n\n---\n\n");
    return {
      text: text + validatorText,
      ...(validators.length ? { validators } : {}),
      ...(warnings.length ? { warnings } : {}),
      ...(errors.length ? { errors } : {}),
    };
  }
}

function normalizeTinyfishItem(row: unknown) {
  const item = objectRecord(row);
  const base = normalizeItem(item, { dateKeys: ["date", "year"] });
  const metaParts: string[] = [];
  if (typeof item.publisher === "string" && item.publisher.trim()) metaParts.push(item.publisher.trim());
  if (Array.isArray(item.authors) && item.authors.length) {
    metaParts.push(`Authors: ${item.authors.map(String).filter(Boolean).slice(0, 5).join(", ")}`);
  }
  if (typeof item.venue === "string" && item.venue.trim()) metaParts.push(item.venue.trim());
  if (typeof item.year === "number" && Number.isInteger(item.year)) metaParts.push(String(item.year));
  if (typeof item.cited_by_count === "number") metaParts.push(`Cited by ${item.cited_by_count}`);
  if (typeof item.pdf_url === "string" && item.pdf_url.trim()) metaParts.push(`PDF: ${item.pdf_url.trim()}`);
  if (!metaParts.length) return base;
  return { ...base, text: [metaParts.join(" · "), base.text].filter(Boolean).join("\n") };
}

function formatSelectorHints(error: Record<string, unknown>): string {
  const parts: string[] = [];
  if (Array.isArray(error.unmatched_selectors) && error.unmatched_selectors.length) {
    parts.push(`unmatched: ${error.unmatched_selectors.map(String).join(", ")}`);
  }
  if (Array.isArray(error.candidate_selectors) && error.candidate_selectors.length) {
    parts.push(`candidates: ${error.candidate_selectors.map(String).slice(0, 6).join(", ")}`);
  }
  return parts.length ? ` (${parts.join("; ")})` : "";
}

function readableText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  return value && typeof value === "object" ? JSON.stringify(value) : "";
}
