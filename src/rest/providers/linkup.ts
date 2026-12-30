import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { HttpError, InvalidRequestError, PlanLimitError, ProviderFaultError, TargetPageError } from "../../errors.js";
import { redact } from "../../provenance.js";
import type { ImageSearchItem, ProviderConfig, SearchItem } from "../../types.js";
import {
  ACTION_OPEN, boundedJsonBlock, formatJobStarted, formatJobStatus, validateJobId,
} from "../async-job.js";
import {
  cleanHosts, formatExtractedPage, searchTool, timeoutOf, validateFetchTargetUrl,
  type RestAdapter, type RestAdapterContext,
} from "../base.js";
import {
  getProviderJson, postProviderJson, resolveProviderEndpoint, type HttpErrorContext,
} from "../http.js";
import {
  arrayArg, intArg, normalizeItem, objectRecord, optionalIntArg, pickDate, stringArg, stringValue,
} from "../normalize.js";
import {
  assertDateRange, ISO_DATE_PROP, jobStatusTool, READ_ONLY_OPEN, requireNonBlankQuery, validateIsoCalendarDate,
} from "../schema.js";

const LINKUP_ROOT = "https://api.linkup.so";
const LINKUP_KNOWN_SUFFIXES = [
  "/v1/search",
  "/v1/fetch",
  "/v1/research",
  "/search",
  "/fetch",
  "/research",
  "/v1",
] as const;

const LINKUP_FETCH_TARGET_CODES = new Set([
  "FETCH_ERROR",
  "FETCH_TARGET_UNREACHABLE",
  "FETCH_RESPONSE_TOO_LARGE",
  "FETCH_UNSUPPORTED_CONTENT_TYPE",
  "FETCH_URL_IS_FILE",
]);

const SCHEMA_ARG = {
  oneOf: [{ type: "object" }, { type: "string", minLength: 1 }],
  description: "JSON Schema object (or JSON string) with root type 'object'",
};

/** Identity sentinel returned via classifyHttpError({ okValue }) for Linkup 400 SEARCH_QUERY_NO_RESULT. */
const NO_RESULT_VALUE: Record<string, unknown> = Object.freeze({});

export class LinkupAdapter implements RestAdapter {
  tools(): Tool[] {
    const search = searchTool(
      "linkup_search",
      "Linkup Search",
      "Search the live web through Linkup v1 as ranked results, a sourced answer, or schema-constrained structured JSON.",
      {
        depth: {
          type: "string",
          enum: ["flash", "fast", "standard", "deep"],
          default: "fast",
          description: "flash (<200ms), fast (~1s default), standard (1-3s single-pass), or deep (5-30s multi-iteration, 10x price)",
        },
        outputType: {
          type: "string",
          enum: ["searchResults", "sourcedAnswer", "structured"],
          default: "searchResults",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 20,
          default: 10,
          description: "Maximum results to return (1-20, mapped to maxResults)",
        },
        maxTokensPerSnippet: {
          type: "integer",
          minimum: 1,
          description: "Best-effort token cap per dynamic result snippet",
        },
        includeDomains: { type: "array", maxItems: 100, items: { type: "string" }, description: "Hostnames to include" },
        excludeDomains: { type: "array", items: { type: "string" }, description: "Hostnames to exclude" },
        fromDate: { ...ISO_DATE_PROP("Earliest publication date YYYY-MM-DD (excludes undated pages)"), format: "date" },
        toDate: { ...ISO_DATE_PROP("Latest publication date YYYY-MM-DD"), format: "date" },
        includeImages: { type: "boolean", default: false },
        includeInlineCitations: { type: "boolean", default: false, description: "Inline citations for outputType=sourcedAnswer" },
        structuredOutputSchema: SCHEMA_ARG,
        includeSources: { type: "boolean", default: false, description: "Wrap outputType=structured response in { data, sources }" },
      },
    );

    const fetchTool: Tool = {
      name: "linkup_fetch",
      title: "Linkup Fetch",
      description: "Fetch a public URL into clean Markdown via Linkup v1 /v1/fetch, with optional JS rendering, pro retrieval mode, image extraction, or JSON schema extraction.",
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string", minLength: 1, description: "Public http(s) URL to fetch" },
          mode: {
            type: "string",
            enum: ["standard", "pro"],
            default: "standard",
            description: "standard ($0.001) or pro ($0.005) for harder-to-retrieve pages",
          },
          renderJs: { type: "boolean", default: false, description: "Execute JavaScript before extracting content" },
          includeRawContent: { type: "boolean", default: false, description: "Also return rawContent and contentType" },
          extractImages: { type: "boolean", default: false, description: "Also extract page image URLs and alt text" },
          schema: SCHEMA_ARG,
          instructions: { type: "string", minLength: 1, description: "Extraction guidance; requires schema" },
        },
        required: ["url"],
        additionalProperties: false,
      },
      annotations: READ_ONLY_OPEN,
    };

    const research: Tool = {
      name: "linkup_research",
      title: "Linkup Research",
      description: "Start an asynchronous Linkup v1 deep research task (2-20 min; $0.25-$2.50 depending on reasoningDepth). Poll with linkup_research_status.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1, description: "Research question or prompt" },
          outputType: {
            type: "string",
            enum: ["sourcedAnswer", "structured"],
            default: "sourcedAnswer",
          },
          mode: {
            type: "string",
            enum: ["auto", "answer", "investigate", "research"],
            default: "auto",
          },
          reasoningDepth: {
            type: "string",
            enum: ["S", "M", "L", "XL"],
            default: "L",
            description: "Reasoning budget tier: S ($0.25), M ($0.50), L ($1.50), or XL ($2.50)",
          },
          structuredOutputSchema: SCHEMA_ARG,
          includeDomains: { type: "array", maxItems: 100, items: { type: "string" } },
          excludeDomains: { type: "array", items: { type: "string" } },
          fromDate: { ...ISO_DATE_PROP("Earliest publication date YYYY-MM-DD"), format: "date" },
          toDate: { ...ISO_DATE_PROP("Latest publication date YYYY-MM-DD"), format: "date" },
        },
        required: ["query"],
        additionalProperties: false,
      },
      annotations: ACTION_OPEN,
    };

    const researchStatus = jobStatusTool(
      "linkup_research_status",
      "Linkup Research Status",
      "Poll a Linkup v1 async research task by id (max 1 request/second).",
      "id",
    );

    return [search, fetchTool, research, researchStatus];
  }

  async call(
    tool: string,
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    switch (tool) {
      case "linkup_search": return this.callSearch(args, key, config, context);
      case "linkup_fetch": return this.callFetch(args, key, config, context);
      case "linkup_research": return this.callResearch(args, key, config, context);
      case "linkup_research_status": return this.callResearchStatus(args, key, config, context);
      default:
        throw new InvalidRequestError(`Unknown Linkup tool: ${tool}`);
    }
  }

  private async callSearch(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const query = requireNonBlankQuery(args, "query", "linkup_search");
    const depth = stringArg(args, "depth", "fast").trim();
    const outputType = stringArg(args, "outputType", "searchResults").trim();
    const limit = intArg(args, "limit", 10, 1, 20);

    const body: Record<string, unknown> = {
      q: query,
      depth,
      outputType,
      maxResults: limit,
    };

    const maxTokensPerSnippet = optionalIntArg(args, "maxTokensPerSnippet", 1, Number.MAX_SAFE_INTEGER);
    if (maxTokensPerSnippet !== undefined) body.maxTokensPerSnippet = maxTokensPerSnippet;

    const includeDomains = cleanHosts(arrayArg(args, "includeDomains")).slice(0, 100);
    const excludeDomains = cleanHosts(arrayArg(args, "excludeDomains"));
    if (includeDomains.length) body.includeDomains = includeDomains;
    if (excludeDomains.length) body.excludeDomains = excludeDomains;

    const rawFromDate = stringArg(args, "fromDate").trim();
    const rawToDate = stringArg(args, "toDate").trim();
    const fromDate = rawFromDate ? validateIsoCalendarDate(rawFromDate, "fromDate") : undefined;
    const toDate = rawToDate ? validateIsoCalendarDate(rawToDate, "toDate") : undefined;
    assertDateRange(fromDate, toDate, "fromDate", "toDate");
    if (fromDate) body.fromDate = fromDate;
    if (toDate) body.toDate = toDate;

    if (typeof args.includeImages === "boolean") body.includeImages = args.includeImages;
    if (outputType === "sourcedAnswer" && typeof args.includeInlineCitations === "boolean") {
      body.includeInlineCitations = args.includeInlineCitations;
    }
    if (outputType === "structured") {
      if (args.structuredOutputSchema === undefined) {
        throw new InvalidRequestError("linkup_search with outputType='structured' requires structuredOutputSchema");
      }
      body.structuredOutputSchema = serializeSchemaString(args.structuredOutputSchema, "linkup_search", "structuredOutputSchema");
      if (typeof args.includeSources === "boolean") body.includeSources = args.includeSources;
    } else if (args.structuredOutputSchema !== undefined) {
      throw new InvalidRequestError("linkup_search structuredOutputSchema requires outputType='structured'");
    }

    const res = await postProviderJson(
      resolveProviderEndpoint(config, LINKUP_ROOT, "/v1/search", LINKUP_KNOWN_SUFFIXES),
      { Authorization: `Bearer ${key}` },
      body,
      {
        timeoutMs: timeoutOf(config, depth === "deep" ? 90_000 : 30_000),
        signal: context?.signal,
        providerLabel: "Linkup",
        classifyHttpError: (ctx) => mapLinkupHttpError(ctx, true),
      },
    );

    if (res === NO_RESULT_VALUE) {
      if (outputType === "sourcedAnswer") {
        return { text: "No sourced answer found for this query.", citations: [] };
      }
      if (outputType === "structured") {
        return { data: null };
      }
      return { items: [] };
    }

    if (outputType === "sourcedAnswer") {
      const sources = Array.isArray(res.sources) ? res.sources.map(objectRecord) : [];
      const citations = buildCitations(sources);
      return {
        text: stringValue(res.answer) ?? "",
        citations,
        sources,
      };
    }

    if (outputType === "structured") {
      if (args.includeSources === true && Object.hasOwn(res, "data")) {
        const sources = Array.isArray(res.sources) ? res.sources : undefined;
        return {
          data: res.data,
          ...(sources ? { sources } : {}),
        };
      }
      return { data: res };
    }

    const rawResults = Array.isArray(res.results) ? res.results : [];
    const textItems: SearchItem[] = [];
    const imageItems: ImageSearchItem[] = [];

    for (const entry of rawResults) {
      const row = objectRecord(entry);
      if (row.type === "image") {
        const imageUrl = stringValue(row.url) ?? "";
        if (imageUrl) {
          imageItems.push({
            title: stringValue(row.name) ?? stringValue(row.title) ?? imageUrl,
            url: imageUrl,
            text: stringValue(row.name) ?? "",
            imageUrl,
          });
        }
        continue;
      }
      textItems.push(normalizeItem(row, { dateKeys: ["publishedAt", "published_at", "publishedDate", "date"] }));
    }

    const items: SearchItem[] = textItems.length > 0
      ? textItems.slice(0, limit)
      : imageItems.slice(0, limit);

    return {
      items,
      ...(textItems.length > 0 && imageItems.length > 0 ? { images: imageItems } : {}),
    };
  }

  private async callFetch(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const url = stringArg(args, "url").trim();
    validateFetchTargetUrl(url, "linkup_fetch");

    const instructions = stringArg(args, "instructions").trim();
    if (instructions && args.schema === undefined) {
      throw new InvalidRequestError("linkup_fetch instructions requires schema");
    }

    const mode = stringArg(args, "mode", "standard").trim();
    const renderJs = args.renderJs === true;
    const includeRawContent = args.includeRawContent === true;
    const extractImages = args.extractImages === true;

    const body: Record<string, unknown> = {
      url,
      mode: mode === "pro" ? "pro" : "standard",
      renderJs,
      includeRawContent,
      extractImages,
    };

    if (args.schema !== undefined) {
      body.schema = parseSchemaObject(args.schema, "linkup_fetch", "schema");
    }
    if (instructions) {
      body.instructions = instructions;
    }

    const res = await postProviderJson(
      resolveProviderEndpoint(config, LINKUP_ROOT, "/v1/fetch", LINKUP_KNOWN_SUFFIXES),
      { Authorization: `Bearer ${key}` },
      body,
      {
        timeoutMs: timeoutOf(config, renderJs || mode === "pro" ? 60_000 : 30_000),
        signal: context?.signal,
        providerLabel: "Linkup",
        classifyHttpError: (ctx) => mapLinkupHttpError(ctx, false),
      },
    );

    const meta = objectRecord(res.metadata);
    const title = stringValue(res.title)?.trim()
      || stringValue(res.name)?.trim()
      || stringValue(meta.title)?.trim();
    const date = pickDate(res) ?? pickDate(meta);
    const markdown = stringValue(res.markdown)?.trim() ?? "";
    const favicon = stringValue(res.favicon);
    const rawContent = stringValue(res.rawContent) ?? stringValue(res.rawHtml);
    const contentType = stringValue(res.contentType);
    const images = Array.isArray(res.images) ? res.images.map(objectRecord) : undefined;
    const extractedData = res.data !== undefined && res.data !== null ? res.data : undefined;

    const imageLines = extractImages && images?.length
      ? images.slice(0, 50).map((img) => {
          const href = stringValue(img.url);
          if (!href) return "";
          const alt = stringValue(img.alt)?.trim();
          return alt ? `- ${alt}: ${href}` : `- ${href}`;
        }).filter(Boolean)
      : [];

    const bodyParts: string[] = [];
    if (markdown) bodyParts.push(markdown);
    if (extractedData !== undefined) {
      bodyParts.push(`## Extracted Data\n\`\`\`json\n${boundedJsonBlock(extractedData)}\n\`\`\``);
    }
    if (!bodyParts.length && rawContent?.trim()) {
      bodyParts.push(rawContent.trim());
    }
    if (imageLines.length) {
      bodyParts.push(`## Images\n${imageLines.join("\n")}`);
    }

    if (!bodyParts.length) {
      throw new TargetPageError("Linkup fetch returned no content for the page");
    }

    const text = formatExtractedPage({
      ...(title ? { title } : {}),
      url,
      ...(date ? { date } : {}),
      body: bodyParts.join("\n\n"),
    });

    return {
      text,
      ...(title ? { title } : {}),
      ...(date ? { date } : {}),
      ...(markdown ? { markdown } : {}),
      ...(favicon ? { favicon } : {}),
      ...(extractedData !== undefined ? { data: extractedData } : {}),
      ...(images ? { images } : {}),
      ...(rawContent !== undefined ? { rawContent } : {}),
      ...(contentType ? { contentType } : {}),
    };
  }

  private async callResearch(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const query = requireNonBlankQuery(args, "query", "linkup_research");
    const outputType = stringArg(args, "outputType", "sourcedAnswer").trim();
    const body: Record<string, unknown> = {
      q: query,
      outputType,
    };

    const mode = stringArg(args, "mode").trim();
    if (mode) body.mode = mode;
    const reasoningDepth = stringArg(args, "reasoningDepth").trim();
    if (reasoningDepth) body.reasoningDepth = reasoningDepth;

    if (outputType === "structured") {
      if (args.structuredOutputSchema === undefined) {
        throw new InvalidRequestError("linkup_research with outputType='structured' requires structuredOutputSchema");
      }
      body.structuredOutputSchema = serializeSchemaString(args.structuredOutputSchema, "linkup_research", "structuredOutputSchema");
    } else if (args.structuredOutputSchema !== undefined) {
      throw new InvalidRequestError("linkup_research structuredOutputSchema requires outputType='structured'");
    }

    const includeDomains = cleanHosts(arrayArg(args, "includeDomains")).slice(0, 100);
    const excludeDomains = cleanHosts(arrayArg(args, "excludeDomains"));
    if (includeDomains.length) body.includeDomains = includeDomains;
    if (excludeDomains.length) body.excludeDomains = excludeDomains;

    const rawFromDate = stringArg(args, "fromDate").trim();
    const rawToDate = stringArg(args, "toDate").trim();
    const fromDate = rawFromDate ? validateIsoCalendarDate(rawFromDate, "fromDate") : undefined;
    const toDate = rawToDate ? validateIsoCalendarDate(rawToDate, "toDate") : undefined;
    assertDateRange(fromDate, toDate, "fromDate", "toDate");
    if (fromDate) body.fromDate = fromDate;
    if (toDate) body.toDate = toDate;

    const res = await postProviderJson(
      resolveProviderEndpoint(config, LINKUP_ROOT, "/v1/research", LINKUP_KNOWN_SUFFIXES),
      { Authorization: `Bearer ${key}` },
      body,
      {
        timeoutMs: timeoutOf(config, 30_000),
        signal: context?.signal,
        providerLabel: "Linkup",
        guardNetworkDropAsUnknownAcceptance: { stopProviderFailover: true },
        classifyHttpError: (ctx) => mapLinkupHttpError(ctx, false),
      },
    );

    const id = stringValue(res.id)?.trim() || stringValue(res.researchId)?.trim() || "";
    if (!id) {
      throw new ProviderFaultError(
        "Linkup research response did not include a verifiable task id; upstream acceptance is unknown",
        { scope: "provider", acceptance: "unknown", status: 502, maxKeyRetries: 0, stopProviderFailover: true },
      );
    }
    const status = stringValue(res.status) ?? "pending";
    const text = formatJobStarted({
      label: "Linkup research task",
      id,
      statusTool: "linkup_research_status",
      status,
      extraLines: ["Poll at most once per second."],
    });
    return {
      text,
      ...res,
      id,
    };
  }

  private async callResearchStatus(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const id = validateJobId(args.id, "id");
    const res = await getProviderJson(
      resolveProviderEndpoint(config, LINKUP_ROOT, `/v1/research/${encodeURIComponent(id)}`, LINKUP_KNOWN_SUFFIXES),
      { Authorization: `Bearer ${key}` },
      {
        timeoutMs: timeoutOf(config, 30_000),
        signal: context?.signal,
        providerLabel: "Linkup",
        classifyHttpError: (ctx) => mapLinkupHttpError(ctx, false),
      },
    );

    const status = stringValue(res.status) ?? "unknown";
    const updatedAt = stringValue(res.updatedAt);
    const errorMsg = stringValue(res.error)?.trim();

    if (status === "completed") {
      if (res.output && typeof res.output === "object" && !Array.isArray(res.output)) {
        const output = res.output as Record<string, unknown>;
        const answer = stringValue(output.answer);
        if (answer !== undefined) {
          const sources = Array.isArray(output.sources) ? output.sources.map(objectRecord) : [];
          const citations = buildCitations(sources);
          return {
            ...res,
            text: answer,
            citations,
          };
        }
        return {
          ...res,
          text: formatJobStatus({ label: "Linkup research", id, status, data: output }),
        };
      }
      if (typeof res.output === "string" && res.output.trim()) {
        return { ...res, text: res.output.trim() };
      }
      if (res.output !== undefined && res.output !== null) {
        return {
          ...res,
          text: formatJobStatus({ label: "Linkup research", id, status, data: res.output }),
        };
      }
      return {
        ...res,
        text: formatJobStatus({ label: "Linkup research", id, status, summary: "(no output payload)" }),
      };
    }

    if (status === "failed") {
      return {
        ...res,
        text: formatJobStatus({
          label: "Linkup research",
          id,
          status,
          ...(errorMsg ? { error: redact(errorMsg) } : {}),
        }),
      };
    }

    return {
      ...res,
      text: formatJobStatus({
        label: "Linkup research",
        id,
        status,
        ...(updatedAt ? { progress: `updated ${updatedAt}` } : {}),
        summary: "Poll at most once per second.",
      }),
    };
  }
}

function mapLinkupHttpError(
  ctx: HttpErrorContext,
  treatNoResultAsEmpty: boolean,
): Error | { okValue: Record<string, unknown> } {
  const { status, rawText, parsed, retryAfterMs } = ctx;
  const errObj = parsed?.error && typeof parsed.error === "object" && !Array.isArray(parsed.error)
    ? parsed.error as Record<string, unknown>
    : undefined;
  const code = (stringValue(errObj?.code) ?? stringValue(parsed?.code) ?? "").trim();
  const codeUpper = code.toUpperCase();
  const baseMessage = stringValue(errObj?.message)
    ?? (typeof parsed?.error === "string" ? parsed.error : undefined)
    ?? stringValue(parsed?.message)
    ?? "";
  const details = formatLinkupDetails(errObj?.details);
  const combinedMessage = [baseMessage, details].filter(Boolean).join(": ");
  const safeMsg = redact(combinedMessage || rawText).slice(0, 500);

  if (status === 400) {
    if (codeUpper === "SEARCH_QUERY_NO_RESULT" && treatNoResultAsEmpty) {
      return { okValue: NO_RESULT_VALUE };
    }
    if (codeUpper === "FETCH_TARGET_NOT_FOUND") {
      return new TargetPageError(safeMsg || "FETCH_TARGET_NOT_FOUND", 404);
    }
    if (LINKUP_FETCH_TARGET_CODES.has(codeUpper) || codeUpper.startsWith("FETCH_")) {
      return new TargetPageError(code && !safeMsg.includes(code) ? `${code}: ${safeMsg}` : (safeMsg || code));
    }
    if (codeUpper === "VALIDATION_ERROR") {
      return new InvalidRequestError(safeMsg || "Linkup validation error");
    }
    return new InvalidRequestError(code && !safeMsg.includes(code) ? `${code}: ${safeMsg}` : (safeMsg || "Linkup bad request"));
  }

  if (status === 429) {
    if (codeUpper === "INSUFFICIENT_FUNDS_CREDITS") {
      // Linkup reports out-of-credits as HTTP 429; map to 402 so rotation marks the slot quota_exhausted.
      return new HttpError(`insufficient credits: ${safeMsg}`, 402);
    }
    if (codeUpper === "EXCEED_BUDGET_LIMIT") {
      // Bench sibling keys sharing the same account while still permitting cross-provider failover.
      return new ProviderFaultError(
        `HTTP 429 (EXCEED_BUDGET_LIMIT): ${safeMsg}`,
        {
          scope: "workspace",
          acceptance: "not_accepted",
          status: 402,
          benchScope: "account",
          accountScoped: true,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          stopProviderFailover: false,
        },
      );
    }
    return new HttpError(`HTTP 429${code ? ` (${code})` : ""}: ${safeMsg}`, 429, retryAfterMs);
  }

  if (status === 403) {
    if (codeUpper === "TASK_TYPE_NOT_SUPPORTED") {
      return new PlanLimitError(new HttpError(`HTTP 403 (${code}): ${safeMsg}`, 403));
    }
    return new HttpError(`HTTP 403${code ? ` (${code})` : ""}: ${safeMsg}`, 403, retryAfterMs);
  }

  if (status === 404 && codeUpper === "TASK_NOT_FOUND") {
    return new InvalidRequestError(safeMsg || "Linkup task not found");
  }

  return new HttpError(`HTTP ${status}${code ? ` (${code})` : ""}: ${safeMsg}`, status, retryAfterMs);
}

function formatLinkupDetails(raw: unknown): string {
  if (!Array.isArray(raw) || !raw.length) return "";
  return raw
    .slice(0, 5)
    .map((entry) => {
      if (typeof entry === "string") return entry.trim();
      const obj = objectRecord(entry);
      const field = stringValue(obj.field)?.trim();
      const msg = stringValue(obj.message)?.trim();
      if (field && msg) return `${field}: ${msg}`;
      return msg || field || "";
    })
    .filter(Boolean)
    .join("; ");
}

function buildCitations(sources: readonly Record<string, unknown>[]): Array<{ url: string; title?: string }> {
  const out: Array<{ url: string; title?: string }> = [];
  for (const src of sources) {
    const url = stringValue(src.url);
    if (!url) continue;
    const title = stringValue(src.name) ?? stringValue(src.title);
    out.push(title ? { title, url } : { url });
  }
  return out;
}

function parseSchemaObject(value: unknown, toolName: string, field: string): Record<string, unknown> {
  let obj: Record<string, unknown> | undefined;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    obj = value as Record<string, unknown>;
  } else if (typeof value === "string" && value.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value.trim()) as unknown;
    } catch {
      throw new InvalidRequestError(`${toolName} ${field} must be valid JSON`);
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      obj = parsed as Record<string, unknown>;
    }
  }
  if (!obj) {
    throw new InvalidRequestError(`${toolName} ${field} must be a JSON Schema object`);
  }
  if (obj.type !== undefined && obj.type !== "object") {
    throw new InvalidRequestError(`${toolName} ${field} root type must be "object"`);
  }
  return obj;
}

function serializeSchemaString(value: unknown, toolName: string, field: string): string {
  const parsed = parseSchemaObject(value, toolName, field);
  return JSON.stringify(parsed);
}
