import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { InvalidRequestError, TargetPageError } from "../../errors.js";
import type { NormalizedFetchPageError, ProviderConfig } from "../../types.js";
import {
  collectValidatedUrls, MAX_FETCH_URL_LENGTH, searchTool, timeoutOf,
  type RestAdapter, type RestAdapterContext,
} from "../base.js";
import { postProviderJson, resolveProviderEndpoint, type HttpErrorContext } from "../http.js";
import { READ_ONLY_OPEN, requireNonBlankQuery } from "../schema.js";
import {
  buildTavilySearchBody, normalizeTavilySearchResults, parseTavilyExtractResponse, rethrowTargetUnsupported,
  TAVILY_API_ROOT,
} from "./tavily.js";

const TAVILY_KEYLESS_SUFFIXES = ["/search", "/extract"] as const;
const UNSUPPORTED_URL_PATTERN = /url\s+is\s+not\s+supported/i;

const FETCH_TOOL: Tool = {
  name: "tavily_keyless_fetch",
  title: "Tavily Keyless Extract",
  description: "Read a public URL as Markdown with Tavily's limited, keyless Extract API.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", minLength: 1, maxLength: MAX_FETCH_URL_LENGTH, description: "Single public http(s) URL" },
    },
    required: ["url"],
    additionalProperties: false,
  },
  annotations: READ_ONLY_OPEN,
};

function classifyKeylessExtractHttpError(
  ctx: HttpErrorContext,
  urls: readonly string[],
): Error | undefined {
  if (ctx.status === 403 && UNSUPPORTED_URL_PATTERN.test(ctx.rawText)) {
    const reason = "Tavily Keyless Extract does not support this target URL";
    const pageErrors: NormalizedFetchPageError[] | undefined = urls.length
      ? urls.map((url) => ({ url, error: reason }))
      : undefined;
    return new TargetPageError(reason, undefined, pageErrors);
  }
  return undefined;
}

export class TavilyKeylessAdapter implements RestAdapter {
  tools(): Tool[] {
    return [
      searchTool(
        "tavily_keyless_search",
        "Tavily Keyless Search",
        "Search the web with Tavily's limited, keyless Search API.",
        {
          searchDepth: { type: "string", enum: ["basic", "advanced", "fast", "ultra-fast"], default: "basic" },
          topic: { type: "string", enum: ["general", "news"], default: "general" },
          timeRange: { type: "string", enum: ["day", "week", "month", "year"] },
          includeDomains: { type: "array", maxItems: 300, items: { type: "string" } },
          excludeDomains: { type: "array", maxItems: 150, items: { type: "string" } },
          language: { type: "string", description: "Boost results in a specific language (ISO 639-1 code or English language name)" },
        },
      ),
      FETCH_TOOL,
    ];
  }

  async call(
    tool: string, args: Record<string, unknown>, _key: string, config: ProviderConfig, context?: RestAdapterContext,
  ): Promise<unknown> {
    if (tool !== "tavily_keyless_search" && tool !== "tavily_keyless_fetch") {
      throw new InvalidRequestError(`Unknown Tavily Keyless tool: ${tool}`);
    }
    const search = tool === "tavily_keyless_search";
    let body: Record<string, unknown>;
    let limit = 6;
    let includeRawContent = false;
    let extractUrls: string[] = [];
    if (search) {
      const query = requireNonBlankQuery(args, "query", tool);
      const keylessArgs: Record<string, unknown> = {
        query,
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
        ...(args.searchDepth !== undefined ? { searchDepth: args.searchDepth } : {}),
        ...(args.topic === "general" || args.topic === "news" ? { topic: args.topic } : {}),
        ...(args.timeRange !== undefined ? { timeRange: args.timeRange } : {}),
        ...(args.includeDomains !== undefined ? { includeDomains: args.includeDomains } : {}),
        ...(args.excludeDomains !== undefined ? { excludeDomains: args.excludeDomains } : {}),
        ...(args.language !== undefined ? { language: args.language } : {}),
      };
      const built = buildTavilySearchBody(keylessArgs, tool);
      body = built.body;
      limit = built.limit;
      includeRawContent = built.includeRawContent;
    } else {
      extractUrls = collectValidatedUrls(args, tool, 1);
      body = { urls: extractUrls, extract_depth: "basic", format: "markdown" };
    }
    let data: Record<string, unknown>;
    try {
      data = await postProviderJson(
        resolveProviderEndpoint(config, TAVILY_API_ROOT, search ? "/search" : "/extract", TAVILY_KEYLESS_SUFFIXES),
        { "X-Tavily-Access-Mode": "keyless" },
        body,
        {
          timeoutMs: timeoutOf(config, search ? 15_000 : 30_000),
          signal: context?.signal,
          providerLabel: "Tavily Keyless",
          ...(!search ? { classifyHttpError: (ctx) => classifyKeylessExtractHttpError(ctx, extractUrls) } : {}),
        },
      );
    } catch (error) {
      if (!search) rethrowTargetUnsupported(error, "Tavily Keyless Extract", extractUrls);
      throw error;
    }
    if (search) return { items: normalizeTavilySearchResults(data, limit, includeRawContent) };

    const parsed = parseTavilyExtractResponse(data, extractUrls, "Tavily Keyless Extract");
    return { text: parsed.text };
  }
}
