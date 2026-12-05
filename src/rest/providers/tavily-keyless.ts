import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { InvalidRequestError, TargetPageError } from "../../errors.js";
import { extractPageStatus } from "../../fetching.js";
import type { ProviderConfig } from "../../types.js";
import {
  cleanHosts, collectValidatedUrls, endpointOf, formatExtractedPage, MAX_FETCH_URL_LENGTH, READ_ONLY_OPEN,
  requestJson, searchTool, timeoutOf, type RestAdapter, type RestAdapterContext,
} from "../base.js";
import { arrayArg, normalizeItem, numberArg, objectRecord, stringArg, stringValue } from "../normalize.js";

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
    const limit = Math.min(20, Math.max(1, Math.round(numberArg(args, "limit", 6))));
    let body: Record<string, unknown>;
    if (search) {
      const includeDomains = cleanHosts(arrayArg(args, "includeDomains"));
      const excludeDomains = cleanHosts(arrayArg(args, "excludeDomains"));
      const searchDepth = stringArg(args, "searchDepth", "basic").trim() || "basic";
      const topic = stringArg(args, "topic").trim();
      const timeRange = stringArg(args, "timeRange").trim();
      const language = stringArg(args, "language").trim();
      body = {
        query: stringArg(args, "query"),
        max_results: limit,
        search_depth: searchDepth,
        ...(topic ? { topic } : {}),
        ...(timeRange ? { time_range: timeRange } : {}),
        ...(includeDomains.length ? { include_domains: includeDomains } : {}),
        ...(excludeDomains.length ? { exclude_domains: excludeDomains } : {}),
        ...(language ? { language } : {}),
      };
    } else {
      body = { urls: collectValidatedUrls(args, tool, 1), extract_depth: "basic", format: "markdown" };
    }
    const data = await requestJson(endpointOf(config, "https://api.tavily.com", search ? "/search" : "/extract"), {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Tavily-Access-Mode": "keyless" },
      body: JSON.stringify(body),
    }, {
      timeoutMs: timeoutOf(config, search ? 15_000 : 30_000),
      ...(context?.signal ? { signal: context.signal } : {}),
    });
    const results = Array.isArray(data.results) ? data.results : [];
    if (search) return { items: results.slice(0, limit).map((row) => normalizeItem(row)) };

    const page = objectRecord(results[0]);
    const text = stringValue(page.raw_content) ?? stringValue(page.markdown) ?? stringValue(page.content);
    if (!text) {
      const failures = Array.isArray(data.failed_results) ? data.failed_results : [];
      const firstFailure = objectRecord(failures[0]);
      const detail = stringValue(firstFailure.error) ?? stringValue(firstFailure.message) ?? "no content";
      const pageStatus = extractPageStatus(firstFailure, detail);
      throw new TargetPageError(`Tavily Keyless Extract could not read the target: ${detail}`, pageStatus);
    }
    const url = stringValue(page.url);
    return { text: formatExtractedPage({ ...(url ? { url } : {}), body: text }) };
  }
}
