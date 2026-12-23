import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { HttpError, InvalidRequestError, PlanLimitError, ProviderFaultError, TargetPageError } from "../../errors.js";
import { redact } from "../../provenance.js";
import type { ImageSearchItem, ProviderConfig, SearchItem } from "../../types.js";
import {
  cleanHosts, DEFAULT_MAX_JSON_BYTES, endpointOf, formatExtractedPage, parseRateLimitResetMs, READ_ONLY_OPEN,
  readLimitedText, searchTool, timeoutOf, validateFetchTargetUrl,
  type RestAdapter, type RestAdapterContext,
} from "../base.js";
import {
  arrayArg, intArg, normalizeItem, objectRecord, optionalIntArg, stringArg, stringValue,
} from "../normalize.js";

const LINKUP_ROOT = "https://api.linkup.so";
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_TASK_ID_RE = /^[A-Za-z0-9._:-]{1,200}$/;

const ACTION_OPEN = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const;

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

interface LinkupRequestOptions {
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  treatNoResultAsEmpty?: boolean;
}

const NO_RESULT_SENTINEL = Symbol("linkup_no_result");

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
        fromDate: { type: "string", format: "date", description: "Earliest publication date YYYY-MM-DD (excludes undated pages)" },
        toDate: { type: "string", format: "date", description: "Latest publication date YYYY-MM-DD" },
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
          fromDate: { type: "string", format: "date", description: "Earliest publication date YYYY-MM-DD" },
          toDate: { type: "string", format: "date", description: "Latest publication date YYYY-MM-DD" },
        },
        required: ["query"],
        additionalProperties: false,
      },
      annotations: ACTION_OPEN,
    };

    const researchStatus: Tool = {
      name: "linkup_research_status",
      title: "Linkup Research Status",
      description: "Poll a Linkup v1 async research task by id (max 1 request/second).",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", minLength: 1, description: "Research task ID" },
        },
        required: ["id"],
        additionalProperties: false,
      },
      annotations: READ_ONLY_OPEN,
    };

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
    const query = stringArg(args, "query").trim();
    if (!query) throw new InvalidRequestError("linkup_search requires a non-empty query");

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

    const fromDate = stringArg(args, "fromDate").trim();
    const toDate = stringArg(args, "toDate").trim();
    if (fromDate) validateIsoDate(fromDate, "linkup_search", "fromDate");
    if (toDate) validateIsoDate(toDate, "linkup_search", "toDate");
    if (fromDate && toDate && fromDate > toDate) {
      throw new InvalidRequestError("linkup_search fromDate must be <= toDate");
    }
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

    const res = await linkupPost(
      endpointOf(config, LINKUP_ROOT, "/v1/search"),
      key,
      body,
      {
        timeoutMs: timeoutOf(config, depth === "deep" ? 90_000 : 30_000),
        signal: context?.signal,
        treatNoResultAsEmpty: true,
      },
    );

    if (res === NO_RESULT_SENTINEL) {
      return outputType === "structured" ? { data: null } : { items: [] };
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

    const res = await linkupPost(
      endpointOf(config, LINKUP_ROOT, "/v1/fetch"),
      key,
      body,
      {
        timeoutMs: timeoutOf(config, renderJs || mode === "pro" ? 60_000 : 30_000),
        signal: context?.signal,
      },
    );
    if (res === NO_RESULT_SENTINEL) {
      throw new TargetPageError("Linkup fetch returned no content for the page");
    }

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
      bodyParts.push(`## Extracted Data\n\`\`\`json\n${JSON.stringify(extractedData, null, 2)}\n\`\`\``);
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
      url,
      body: bodyParts.join("\n\n"),
    });

    return {
      text,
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
    const query = stringArg(args, "query").trim();
    if (!query) throw new InvalidRequestError("linkup_research requires a non-empty query");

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

    const fromDate = stringArg(args, "fromDate").trim();
    const toDate = stringArg(args, "toDate").trim();
    if (fromDate) validateIsoDate(fromDate, "linkup_research", "fromDate");
    if (toDate) validateIsoDate(toDate, "linkup_research", "toDate");
    if (fromDate && toDate && fromDate > toDate) {
      throw new InvalidRequestError("linkup_research fromDate must be <= toDate");
    }
    if (fromDate) body.fromDate = fromDate;
    if (toDate) body.toDate = toDate;

    const res = await linkupPost(
      endpointOf(config, LINKUP_ROOT, "/v1/research"),
      key,
      body,
      { timeoutMs: timeoutOf(config, 30_000), signal: context?.signal },
    );
    if (res === NO_RESULT_SENTINEL) {
      throw new HttpError("HTTP 502: unexpected empty response from Linkup research", 502);
    }

    const id = stringValue(res.id) ?? "";
    const status = stringValue(res.status) ?? "pending";
    const lines = [
      `Linkup research task created${id ? ` (id: ${id})` : ""} with status "${status}".`,
      ...(id ? [`Poll with linkup_research_status using id="${id}" (max 1 request/second).`] : []),
    ];
    return {
      text: lines.join("\n"),
      ...res,
    };
  }

  private async callResearchStatus(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const id = validateTaskId(stringArg(args, "id"), "linkup_research_status");
    const res = await linkupGet(
      endpointOf(config, LINKUP_ROOT, `/v1/research/${encodeURIComponent(id)}`),
      key,
      { timeoutMs: timeoutOf(config, 30_000), signal: context?.signal },
    );
    if (res === NO_RESULT_SENTINEL) {
      throw new HttpError("HTTP 502: unexpected empty response from Linkup research status", 502);
    }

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
          text: `Linkup research ${id}: completed\n\n\`\`\`json\n${JSON.stringify(output, null, 2)}\n\`\`\``,
        };
      }
      if (typeof res.output === "string" && res.output.trim()) {
        return { ...res, text: res.output.trim() };
      }
      if (res.output !== undefined && res.output !== null) {
        return {
          ...res,
          text: `Linkup research ${id}: completed\n\n\`\`\`json\n${JSON.stringify(res.output, null, 2)}\n\`\`\``,
        };
      }
      return { ...res, text: `Linkup research ${id}: completed (no output payload)` };
    }

    if (status === "failed") {
      return {
        ...res,
        text: `Linkup research ${id}: failed${errorMsg ? ` — ${redact(errorMsg)}` : ""}`,
      };
    }

    return {
      ...res,
      text: `Linkup research ${id}: ${status}${updatedAt ? ` (updated ${updatedAt})` : ""}. Poll at most once per second.`,
    };
  }
}

async function linkupPost(
  url: string,
  key: string,
  body: unknown,
  options: LinkupRequestOptions,
): Promise<Record<string, unknown> | typeof NO_RESULT_SENTINEL> {
  return linkupRequest(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  }, options);
}

async function linkupGet(
  url: string,
  key: string,
  options: LinkupRequestOptions,
): Promise<Record<string, unknown> | typeof NO_RESULT_SENTINEL> {
  return linkupRequest(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${key}`,
    },
  }, options);
}

async function linkupRequest(
  url: string,
  init: RequestInit,
  options: LinkupRequestOptions,
): Promise<Record<string, unknown> | typeof NO_RESULT_SENTINEL> {
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  const response = await fetch(url, { ...init, redirect: "error", signal });
  const text = await readLimitedText(response, DEFAULT_MAX_JSON_BYTES, { throwOnLimit: response.ok });

  let parsed: Record<string, unknown> | undefined;
  try {
    const raw = JSON.parse(text) as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      parsed = raw as Record<string, unknown>;
    }
  } catch {
    // Handled below based on response.ok.
  }

  if (!response.ok) {
    const mapped = mapLinkupHttpError(response.status, response.headers, text, parsed, options.treatNoResultAsEmpty === true);
    if (mapped === NO_RESULT_SENTINEL) return NO_RESULT_SENTINEL;
    throw mapped;
  }

  if (!parsed) {
    throw new HttpError(
      `HTTP 502: non-JSON response (${redact(text).replace(/\s+/g, " ").slice(0, 120)})`,
      502,
      undefined,
      { noKeyRetry: true },
    );
  }
  return parsed;
}

function mapLinkupHttpError(
  status: number,
  headers: Headers,
  rawText: string,
  parsed: Record<string, unknown> | undefined,
  treatNoResultAsEmpty: boolean,
): Error | typeof NO_RESULT_SENTINEL {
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
  const retryAfterMs = parseRateLimitResetMs(headers);

  if (status === 400) {
    if (codeUpper === "SEARCH_QUERY_NO_RESULT" && treatNoResultAsEmpty) {
      return NO_RESULT_SENTINEL;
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
      // Stop spinning sibling keys in the same workspace while still permitting cross-provider failover.
      return new ProviderFaultError(
        `HTTP 429 (EXCEED_BUDGET_LIMIT): ${safeMsg}`,
        {
          scope: "workspace",
          acceptance: "not_accepted",
          status: 402,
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

function validateIsoDate(value: string, toolName: string, field: string): void {
  if (!ISO_DATE_RE.test(value)) {
    throw new InvalidRequestError(`${toolName} ${field} must be formatted as YYYY-MM-DD`);
  }
}

function validateTaskId(raw: string, toolName: string): string {
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_TASK_ID_RE.test(trimmed) || trimmed.includes("..")) {
    throw new InvalidRequestError(`${toolName} requires a valid id`);
  }
  return trimmed;
}
