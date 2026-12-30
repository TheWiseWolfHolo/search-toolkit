import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { InvalidRequestError } from "../../errors.js";
import { redact } from "../../provenance.js";
import type { NormalizedFetchPage, NormalizedFetchPageError, ProviderConfig } from "../../types.js";
import {
  cleanHosts, collectValidatedUrls, formatExtractedLink, formatExtractedPage, searchTool, timeoutOf,
  validateFetchTargetUrl, type RestAdapter, type RestAdapterContext,
} from "../base.js";
import { createRequestedUrlMatcher, finalizeBatchFetch } from "../batch-fetch.js";
import { getProviderJson, postProviderJson } from "../http.js";
import {
  arrayArg, DEFAULT_ITEM_TEXT_CHARS, normalizeItem, numberArg, objectRecord, pickDate, stringArg, stringValue,
} from "../normalize.js";
import {
  assertDateRange, ISO_DATE_PROP, READ_ONLY_OPEN, requireNonBlankQuery, validateIsoCalendarDate,
} from "../schema.js";

const SEARCH_ENDPOINT = "https://api.search.tinyfish.ai";
const FETCH_ENDPOINT = "https://api.fetch.tinyfish.ai";
const INLINE_FETCH_MAX_CHARS = 32_000;
const INLINE_FETCH_FORMATS = new Set(["markdown", "html"]);
const NOT_MODIFIED_304_VALUE: Record<string, unknown> = Object.freeze({});

const FETCH_TOOL: Tool = {
  name: "tinyfish_fetch",
  title: "TinyFish Fetch",
  description: "Read 1–10 URLs as Markdown, HTML or JSON with TinyFetch. The free allowance depends on the plan.",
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
      ttl: { type: "integer", minimum: 0, description: "Cache tolerance in seconds. Omission permits old copies. 0 prefers live retrieval, subject to site exceptions." },
      includeValidators: { type: "boolean", description: "Request ETag and Last-Modified when present. Use ttl=0, cached copies omit validators." },
      ifNoneMatch: { type: "string", minLength: 1, description: "ETag from a previous fetch. Single URL only" },
      ifModifiedSince: { type: "string", minLength: 1, description: "Last-Modified value from a previous fetch. Single URL only" },
      includeSelectors: { type: "array", minItems: 1, maxItems: 20, items: { type: "string", minLength: 1, maxLength: 1000 }, description: "CSS selectors to keep" },
      excludeSelectors: { type: "array", minItems: 1, maxItems: 20, items: { type: "string", minLength: 1, maxLength: 1000 }, description: "CSS selectors to drop" },
      perUrlTimeoutMs: { type: "integer", minimum: 1, maximum: 110_000, default: 45_000, description: "Per-URL render timeout in milliseconds (1-110000)" },
    },
    additionalProperties: false,
  },
  annotations: READ_ONLY_OPEN,
};

function resolveTinyfishUrl(config: ProviderConfig | undefined, kind: "search" | "fetch"): string {
  const rawOption = kind === "search" ? config?.options?.searchBaseUrl : config?.options?.fetchBaseUrl;
  if (typeof rawOption === "string" && rawOption.trim()) {
    validateFetchTargetUrl(rawOption.trim(), `tinyfish_${kind}`);
    return rawOption.trim();
  }
  const configuredBase = config?.integration.kind === "rest" && config.integration.baseUrl
    ? config.integration.baseUrl.trim()
    : undefined;
  if (!configuredBase) return kind === "search" ? SEARCH_ENDPOINT : FETCH_ENDPOINT;
  let host = "";
  let pathname = "";
  try {
    const parsed = new URL(configuredBase);
    host = parsed.hostname.toLowerCase();
    pathname = parsed.pathname.toLowerCase();
  } catch {
    return kind === "search" ? SEARCH_ENDPOINT : FETCH_ENDPOINT;
  }
  const isFetchOrigin = host === "api.fetch.tinyfish.ai" || /\/fetch\/?$/.test(pathname);
  if (kind === "search") {
    return isFetchOrigin ? SEARCH_ENDPOINT : configuredBase;
  }
  // Avoid routing POST fetch requests onto a search-only baseUrl when search & fetch live on separate hosts.
  return isFetchOrigin ? configuredBase : FETCH_ENDPOINT;
}

export class TinyfishAdapter implements RestAdapter {
  tools(): Tool[] {
    return [searchTool(
      "tinyfish_search",
      "TinyFish Search",
      "Search through TinyFish's official Search API (web, news, and research papers). TinyFish browser automation remains available through its official CLI/MCP separately.",
      {
        query: { type: "string", minLength: 1, maxLength: 2000 },
        location: { type: "string" },
        language: { type: "string" },
        purpose: { type: "string", maxLength: 2000, description: "Why the results are needed; guides ranking and snippet selection" },
        domainType: { type: "string", enum: ["web", "news", "research_paper"], description: "Vertical filter: web, news, or research_paper" },
        page: { type: "integer", minimum: 0, maximum: 10, description: "Zero-based pagination page (0-10)" },
        recencyMinutes: { type: "integer", minimum: 1, maximum: 5_256_000, description: "Only return results from the past N minutes (not for research_paper or with afterDate/beforeDate)" },
        afterDate: { ...ISO_DATE_PROP("Only include results published on or after YYYY-MM-DD (not for research_paper)"), format: "date" },
        beforeDate: { ...ISO_DATE_PROP("Only include results published on or before YYYY-MM-DD (not for research_paper)"), format: "date" },
        pubYearMin: { type: "integer", minimum: 0, maximum: 9999, description: "Lower publication-year bound (inclusive); only for domainType=research_paper" },
        pubYearMax: { type: "integer", minimum: 0, maximum: 9999, description: "Upper publication-year bound (inclusive); only for domainType=research_paper" },
        includeDomains: { type: "array", items: { type: "string" } },
        excludeDomains: { type: "array", items: { type: "string" } },
        fetch: { type: "boolean", description: "Return each result's full page content inline in the same response (TinySearch fetch query param)" },
        fetchFormat: { type: "string", enum: ["markdown", "html"], description: "Inline fetched page format (default markdown; implies fetch)" },
        fetchIncludeSelectors: {
          type: "array",
          minItems: 1,
          maxItems: 20,
          items: { type: "string", minLength: 1, maxLength: 200 },
          description: "CSS selectors to keep when inline fetch is enabled (implies fetch; JSON payload must fit 256 characters)",
        },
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
    if (tool !== "tinyfish_search") {
      throw new InvalidRequestError(`Unsupported TinyFish tool: ${tool}`);
    }
    const query = requireNonBlankQuery(args, "query", "tinyfish_search");
    const limit = Math.min(20, Math.max(1, Math.round(numberArg(args, "limit", 6))));
    const domainType = stringArg(args, "domainType").trim();
    const rawAfterDate = stringArg(args, "afterDate").trim();
    const rawBeforeDate = stringArg(args, "beforeDate").trim();
    const afterDate = rawAfterDate ? validateIsoCalendarDate(rawAfterDate, "afterDate") : undefined;
    const beforeDate = rawBeforeDate ? validateIsoCalendarDate(rawBeforeDate, "beforeDate") : undefined;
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
    assertDateRange(afterDate, beforeDate, "afterDate", "beforeDate");
    const url = new URL(resolveTinyfishUrl(config, "search"));
    url.searchParams.set("query", query);
    for (const [source, target] of [
      ["location", "location"],
      ["language", "language"],
      ["purpose", "purpose"],
      ["domainType", "domain_type"],
    ] as const) {
      const value = stringArg(args, source).trim();
      if (value) url.searchParams.set(target, value);
    }
    if (afterDate) url.searchParams.set("after_date", afterDate);
    if (beforeDate) url.searchParams.set("before_date", beforeDate);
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
    if (includeDomains.join(",").length + excludeDomains.join(",").length > 1000) {
      throw new InvalidRequestError("TinyFish Search domain filters must fit 1000 characters combined");
    }
    if (includeDomains.length) url.searchParams.set("include_domains", includeDomains.join(","));
    if (excludeDomains.length) url.searchParams.set("exclude_domains", excludeDomains.join(","));
    const rawFetchFormat = stringArg(args, "fetchFormat").trim().toLowerCase();
    const fetchIncludeSelectors = arrayArg(args, "fetchIncludeSelectors");
    if (rawFetchFormat && !INLINE_FETCH_FORMATS.has(rawFetchFormat)) {
      throw new InvalidRequestError('TinyFish Search fetchFormat must be "markdown" or "html"');
    }
    const wantsInlineFetch = args.fetch === true || Boolean(rawFetchFormat) || fetchIncludeSelectors.length > 0;
    if (wantsInlineFetch) {
      const fetchSpec: Record<string, unknown> = {
        ...(rawFetchFormat ? { format: rawFetchFormat } : {}),
        ...(fetchIncludeSelectors.length ? { include_selectors: fetchIncludeSelectors } : {}),
      };
      const encoded = JSON.stringify(fetchSpec);
      if (encoded.length > 256) {
        throw new InvalidRequestError("TinyFish Search inline fetch options must fit 256 characters as JSON");
      }
      url.searchParams.set("fetch", encoded);
    }
    const data = await getProviderJson(
      url.toString(),
      { "X-API-Key": key },
      {
        timeoutMs: timeoutOf(config, wantsInlineFetch ? 60_000 : 15_000),
        signal: context?.signal,
        providerLabel: "TinyFish",
      },
    );
    const sliced = Array.isArray(data.results) ? data.results.slice(0, limit) : [];
    const warnings: string[] = [];
    const items = sliced.map((row) => {
      if (wantsInlineFetch) {
        const rec = objectRecord(row);
        const fetchErr = rec.fetch_error && typeof rec.fetch_error === "object" ? objectRecord(rec.fetch_error) : undefined;
        if (fetchErr && Object.keys(fetchErr).length) {
          const errUrl = stringValue(rec.url) ?? "";
          const errMsg = redact(stringValue(fetchErr.error) ?? "fetch_error").slice(0, 200);
          const errStatus = typeof fetchErr.status === "number" && Number.isFinite(fetchErr.status) ? fetchErr.status : undefined;
          warnings.push(`inline fetch failed${errUrl ? ` on ${errUrl}` : ""}: ${errMsg}${errStatus ? ` (HTTP ${errStatus})` : ""}`);
        }
      }
      return normalizeTinyfishItem(row, wantsInlineFetch);
    });
    const requestId = wantsInlineFetch ? stringValue(data.request_id) : undefined;
    return {
      items,
      ...(warnings.length ? { warnings } : {}),
      ...(requestId ? { requestId } : {}),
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
    const fetchUrl = resolveTinyfishUrl(config, "fetch");
    const defaultClientTimeoutMs = urls.length > 1
      ? Math.max(150_000, perUrlTimeoutMs + 30_000)
      : Math.max(60_000, perUrlTimeoutMs + 15_000);
    let responseEtag: string | undefined;
    let responseLastModified: string | undefined;
    const data = await postProviderJson(
      fetchUrl,
      { "X-API-Key": key },
      body,
      {
        timeoutMs: timeoutOf(config, defaultClientTimeoutMs),
        signal: context?.signal,
        providerLabel: "TinyFish",
        onHeaders: (headers) => {
          responseEtag = headers.get("etag")?.trim() || undefined;
          responseLastModified = headers.get("last-modified")?.trim() || undefined;
        },
        classifyHttpError: (ctx) => {
          if (hasConditional && ctx.status === 304) return { okValue: NOT_MODIFIED_304_VALUE };
          return undefined;
        },
      },
    );

    if (data === NOT_MODIFIED_304_VALUE) {
      const validators = [{
        url: urls[0] as string,
        ...(responseEtag ? { etag: responseEtag } : {}),
        ...(responseLastModified ? { lastModified: responseLastModified } : {}),
        notModified: true,
      }];
      return { text: `Not modified\n\nCache validators\n${JSON.stringify(validators)}`, validators };
    }

    const results = Array.isArray(data.results) ? data.results.map(objectRecord) : [];
    const errors = Array.isArray(data.errors) ? data.errors.map(objectRecord) : [];
    const matcher = createRequestedUrlMatcher(urls);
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
    const appendValidatorText = validators.length > 0 && (args.includeValidators === true || (hasConditional && format === "markdown"));
    const validatorText = appendValidatorText ? `\n\nCache validators\n${JSON.stringify(validators)}` : "";
    if (!readable.length && validators.some((page) => page.notModified)) {
      const notModifiedSuffix = validators.length ? `\n\nCache validators\n${JSON.stringify(validators)}` : "";
      return { text: `Not modified${notModifiedSuffix}`, validators };
    }

    const warnings: string[] = [];
    const batchPages: NormalizedFetchPage[] = [];
    const batchErrors: NormalizedFetchPageError[] = [];
    const seenPageUrls = new Set<string>();
    const seenErrorUrls = new Set<string>();
    const extraBlocksByUrl = new Map<string, string[]>();
    const unmatchedPages: Array<{ page: NormalizedFetchPage; displayUrl: string; extras: string[] }> = [];

    for (const page of readable) {
      const title = stringValue(page.title);
      const origUrl = stringValue(page.url);
      const finalUrl = stringValue(page.final_url);
      const displayUrl = finalUrl ?? origUrl ?? "";
      const matchedUrl = results.length === 1
        ? matcher.matchOrSingle(origUrl, finalUrl)
        : matcher.match(origUrl, finalUrl);
      const date = pickDate(page);
      const bodyText = readableText(page.text);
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
        warnings.push(`unmatched selectors${displayUrl ? ` on ${displayUrl}` : ""}: ${page.unmatched_selectors.map(String).join(", ")}`);
      }
      const extras = format === "markdown"
        ? [
            imageLinks.length ? `Image links:\n${imageLinks.join("\n")}` : "",
            iframeLinks.length ? `Iframe links:\n${iframeLinks.join("\n")}` : "",
          ].filter(Boolean)
        : [];

      const normalizedPage: NormalizedFetchPage = {
        url: matchedUrl ?? origUrl ?? displayUrl,
        ...(finalUrl && finalUrl !== (matchedUrl ?? origUrl) ? { finalUrl } : {}),
        ...(title ? { title } : {}),
        ...(date ? { date } : {}),
        text: bodyText,
        ...(links.length ? { links } : {}),
      };
      if (matchedUrl) {
        if (!seenPageUrls.has(matchedUrl)) {
          seenPageUrls.add(matchedUrl);
          batchPages.push(normalizedPage);
          if (extras.length) extraBlocksByUrl.set(matchedUrl, extras);
        }
      } else if (displayUrl) {
        unmatchedPages.push({ page: normalizedPage, displayUrl, extras });
      }
    }

    for (const err of errors) {
      const errUrl = errors.length === 1
        ? matcher.matchOrSingle(stringValue(err.url))
        : matcher.match(stringValue(err.url));
      if (!errUrl || seenPageUrls.has(errUrl) || seenErrorUrls.has(errUrl)) continue;
      seenErrorUrls.add(errUrl);
      const code = redact(stringValue(err.error) ?? "fetch_error").slice(0, 200);
      const status = tinyfishErrorStatus(err, code);
      const selectorDetails = code === "selector_not_matched" ? formatSelectorHints(err) : "";
      batchErrors.push({
        url: errUrl,
        error: `TinyFish fetch failed: ${code}${status ? ` (page answered ${status})` : ""}${selectorDetails}`,
        ...(status !== undefined ? { status } : {}),
      });
    }

    for (const page of results) {
      if (readableText(page.text) || page.not_modified === true) continue;
      const emptyUrl = results.length === 1
        ? matcher.matchOrSingle(stringValue(page.url), stringValue(page.final_url))
        : matcher.match(stringValue(page.url), stringValue(page.final_url));
      if (!emptyUrl || seenPageUrls.has(emptyUrl) || seenErrorUrls.has(emptyUrl)) continue;
      seenErrorUrls.add(emptyUrl);
      batchErrors.push({
        url: emptyUrl,
        error: "TinyFish fetch failed: empty_content",
      });
    }

    // Pair an unambiguous single redirected page with the lone remaining requested URL.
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
      if (only.extras.length) extraBlocksByUrl.set(targetReq, only.extras);
    } else {
      for (const item of unmatchedPages) {
        if (!item.page.url || seenPageUrls.has(item.page.url)) continue;
        seenPageUrls.add(item.page.url);
        batchPages.push(item.page);
        if (item.extras.length) extraBlocksByUrl.set(item.page.url, item.extras);
      }
    }

    const finalized = finalizeBatchFetch({
      label: "TinyFish fetch",
      requestedUrls: urls,
      pages: batchPages,
      errors: batchErrors,
      warnings,
      omittedMessage: "TinyFish fetch omitted target page from response",
      extra: {
        ...(validators.length ? { validators } : {}),
        ...(errors.length ? { errors } : {}),
      },
    });

    if (extraBlocksByUrl.size > 0) {
      const sections = batchPages.map((page) => {
        const rendered = formatExtractedPage({
          url: page.finalUrl ?? page.url,
          body: page.text,
          ...(page.title ? { title: page.title } : {}),
          ...(page.date ? { date: page.date } : {}),
          ...(page.links?.length ? { links: page.links } : {}),
        });
        const extras = extraBlocksByUrl.get(page.url);
        return extras?.length ? `${rendered}\n\n${extras.join("\n\n")}` : rendered;
      });
      return { ...finalized, text: sections.join("\n\n---\n\n") + validatorText };
    }

    return validatorText
      ? { ...finalized, text: String(finalized.text ?? "") + validatorText }
      : finalized;
  }
}

function tinyfishErrorStatus(error: Record<string, unknown>, code: string): number | undefined {
  if (code === "login_required") return 401;
  if (code === "bot_blocked") return 403;
  if (typeof error.status === "number" && Number.isFinite(error.status)) return error.status;
  if (code === "page_not_found") return 404;
  return undefined;
}

function normalizeTinyfishItem(row: unknown, wantsInlineFetch = false) {
  const item = objectRecord(row);
  const fetched = wantsInlineFetch && item.fetch && typeof item.fetch === "object"
    ? objectRecord(item.fetch)
    : undefined;
  const fetchedText = fetched ? readableText(fetched.text) : "";
  const fetchedDate = fetched ? pickDate(fetched) : undefined;
  const normalizedInput = fetchedText
    ? {
        ...item,
        text: fetchedText,
        ...(!item.date && !item.year && fetchedDate ? { date: fetchedDate } : {}),
      }
    : item;
  const base = normalizeItem(normalizedInput, {
    dateKeys: ["date", "year"],
    maxChars: fetchedText ? INLINE_FETCH_MAX_CHARS : DEFAULT_ITEM_TEXT_CHARS,
  });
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
