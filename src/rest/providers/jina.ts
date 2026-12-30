import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { InvalidRequestError } from "../../errors.js";
import type { ProviderConfig } from "../../types.js";
import { baseUrlOf, searchTool, timeoutOf, type RestAdapter, type RestAdapterContext } from "../base.js";
import { postProviderJson } from "../http.js";
import { DEFAULT_ITEM_TEXT_CHARS, normalizeItem, numberArg, stringArg } from "../normalize.js";
import { requireNonBlankQuery } from "../schema.js";

const FULL_CONTENT_MAX_CHARS = 32_000;

export class JinaAdapter implements RestAdapter {
  tools(): Tool[] {
    return [searchTool("jina_search", "Jina Search", "Search with Jina Search and return compact result descriptions (uses X-Respond-With: no-content by default for low latency).", {
      limit: { type: "integer", minimum: 1, maximum: 20, default: 6, description: "Number of results (1-20, s.jina.ai cap)" },
      fullContent: { type: "boolean", default: false, description: "Read full page content for each hit (slower and uses more tokens)" },
      gl: { type: "string", minLength: 2, maxLength: 2, description: "Optional two-letter country code (e.g. us, gb)" },
      hl: { type: "string", minLength: 2, description: "Optional interface language code (e.g. en, zh-cn)" },
      page: { type: "integer", minimum: 1, description: "Optional 1-based result page number" },
    })];
  }

  async call(
    tool: string,
    args: Record<string, unknown>,
    key: string,
    config?: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    if (tool !== "jina_search") {
      throw new InvalidRequestError(`Unsupported Jina tool: ${tool}`);
    }
    const query = requireNonBlankQuery(args, "query", "jina_search");
    const fullContent = args.fullContent === true;
    const limit = Math.min(20, Math.max(1, Math.round(numberArg(args, "limit", 6))));
    const headers: Record<string, string> = {
      Authorization: `Bearer ${key}`,
      Accept: "application/json",
    };
    if (!fullContent) headers["X-Respond-With"] = "no-content";
    const body: Record<string, unknown> = { q: query, num: limit };
    const gl = stringArg(args, "gl").trim().toLowerCase();
    const hl = stringArg(args, "hl").trim();
    if (gl) body.gl = gl;
    if (hl) body.hl = hl;
    if (typeof args.page === "number" && Number.isFinite(args.page) && args.page >= 1) {
      body.page = Math.round(args.page);
    }
    const data = await postProviderJson(
      baseUrlOf(config, "https://s.jina.ai/"),
      headers,
      body,
      {
        timeoutMs: timeoutOf(config, fullContent ? 30_000 : 20_000),
        signal: context?.signal,
        providerLabel: "Jina",
      },
    );
    const rows = data.data ?? data.results;
    const maxChars = fullContent ? FULL_CONTENT_MAX_CHARS : DEFAULT_ITEM_TEXT_CHARS;
    return { items: Array.isArray(rows) ? rows.slice(0, limit).map((row) => normalizeItem(row, { maxChars })) : [] };
  }
}
