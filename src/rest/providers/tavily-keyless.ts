import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { TargetPageError } from "../../errors.js";
import type { ProviderConfig } from "../../types.js";
import {
  collectValidatedUrls, endpointOf, formatExtractedPage, READ_ONLY_OPEN, requestJson, searchTool,
  timeoutOf, type RestAdapter, type RestAdapterContext,
} from "../base.js";
import { normalizeItem, numberArg, objectRecord, stringArg, stringValue } from "../normalize.js";

const FETCH_TOOL: Tool = {
  name: "tavily_keyless_fetch",
  title: "Tavily Keyless Extract",
  description: "Read a public URL as Markdown with Tavily's limited, keyless Extract API.",
  inputSchema: {
    type: "object",
    properties: { url: { type: "string", format: "uri" } },
    required: ["url"],
    additionalProperties: false,
  },
  annotations: READ_ONLY_OPEN,
};

export class TavilyKeylessAdapter implements RestAdapter {
  tools(): Tool[] {
    return [
      searchTool("tavily_keyless_search", "Tavily Keyless Search", "Search the web with Tavily's limited, keyless Search API."),
      FETCH_TOOL,
    ];
  }

  async call(
    tool: string, args: Record<string, unknown>, _key: string, config: ProviderConfig, context?: RestAdapterContext,
  ): Promise<unknown> {
    const search = tool === "tavily_keyless_search";
    const limit = numberArg(args, "limit", 6);
    const body = search
      ? { query: stringArg(args, "query"), max_results: limit, search_depth: "basic" }
      : { urls: collectValidatedUrls(args, tool, 1), extract_depth: "basic", format: "markdown" };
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
    const text = stringValue(page.raw_content);
    if (!text) {
      const failures = Array.isArray(data.failed_results) ? data.failed_results : [];
      const detail = stringValue(objectRecord(failures[0]).error) ?? "no content";
      throw new TargetPageError(`Tavily Keyless Extract could not read the target: ${detail}`);
    }
    const url = stringValue(page.url);
    return { text: formatExtractedPage({ ...(url ? { url } : {}), body: text }) };
  }
}
