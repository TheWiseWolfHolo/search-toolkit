import assert from "node:assert/strict";
import test from "node:test";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { extractUpstreamSearchItems } from "../src/rest/normalize.js";
import {
  appendRotationMetadata,
  DEFAULT_FIRECRAWL_TOOLS,
  filterUpstreamTools,
  inferToolIntent,
  safeToolAnnotations,
  structuredKeyFault,
} from "../src/upstream.js";
import type { ProviderConfig } from "../src/types.js";

const baseConfig: ProviderConfig = {
  enabled: true,
  auto: [],
  keys: ["test-key"],
  integration: { kind: "stdio_mcp", command: "npx", args: [], envKey: "KEY" },
};

function tool(name: string, readOnlyHint?: boolean): Tool {
  return {
    name,
    inputSchema: { type: "object" },
    ...(readOnlyHint === undefined ? {} : { annotations: { readOnlyHint } }),
  };
}

test("Firecrawl exposes a safe focused default tool set", () => {
  const catalog = [
    ...DEFAULT_FIRECRAWL_TOOLS.map((name) => tool(name)),
    tool("firecrawl_monitor_create"),
    tool("firecrawl_monitor_delete"),
    tool("firecrawl_agent"),
  ];
  assert.deepEqual(
    filterUpstreamTools("firecrawl", baseConfig, catalog).map((item) => item.name),
    [...DEFAULT_FIRECRAWL_TOOLS],
  );
});

test("tool policy supports explicit full exposure and deny rules", () => {
  const catalog = [tool("firecrawl_scrape"), tool("firecrawl_monitor_delete")];
  const config: ProviderConfig = { ...baseConfig, toolPolicy: { allow: ["*"], deny: ["firecrawl_monitor_delete"] } };
  assert.deepEqual(filterUpstreamTools("firecrawl", config, catalog).map((item) => item.name), ["firecrawl_scrape"]);
});

test("corrects unsafe upstream annotations", () => {
  assert.deepEqual(
    safeToolAnnotations(tool("firecrawl_monitor_delete", true)),
    { readOnlyHint: false, destructiveHint: true },
  );
  assert.deepEqual(
    safeToolAnnotations(tool("firecrawl_monitor_create", true)),
    { readOnlyHint: false, destructiveHint: false },
  );
  assert.deepEqual(
    safeToolAnnotations(tool("firecrawl_crawl", true)),
    { readOnlyHint: false, destructiveHint: false },
  );
  assert.deepEqual(
    safeToolAnnotations(tool("firecrawl_search", false)),
    { readOnlyHint: false, destructiveHint: false },
  );
  assert.deepEqual(safeToolAnnotations({ ...tool("search", true), annotations: { destructiveHint: true } }),
    { readOnlyHint: false, destructiveHint: true });
  assert.deepEqual(
    safeToolAnnotations(tool("agent_run_status")),
    { readOnlyHint: true, destructiveHint: false },
  );
});

test("classifies hyphenated upstream tool names", () => {
  assert.deepEqual(
    safeToolAnnotations(tool("linkup-search")),
    { readOnlyHint: true, destructiveHint: false },
  );
  assert.deepEqual(
    safeToolAnnotations(tool("linkup-research")),
    { readOnlyHint: false, destructiveHint: false },
  );
  assert.deepEqual(
    safeToolAnnotations(tool("linkup-get-research")),
    { readOnlyHint: true, destructiveHint: false },
  );
  assert.deepEqual(
    safeToolAnnotations(tool("linkup-fetch")),
    { readOnlyHint: true, destructiveHint: false },
  );
  assert.deepEqual(
    safeToolAnnotations(tool("anysearch-extract")),
    { readOnlyHint: true, destructiveHint: false },
  );
  assert.deepEqual(
    safeToolAnnotations(tool("linkup-delete-cache")),
    { readOnlyHint: false, destructiveHint: true },
  );
});

test("upstream direct results expose route provenance to models", () => {
  const output = appendRotationMetadata(
    {
      content: [{ type: "text", text: "result body" }],
      _meta: { upstream: "preserved" },
    },
    "linkup",
    "linkup-search",
    "masked",
    12,
  ) as Record<string, unknown>;
  const content = output.content as Array<{ type: string; text: string }>;
  assert.deepEqual(JSON.parse(content[0]?.text ?? "{}"), {
    searchToolkitRoute: {
      provider: "linkup",
      tool: "linkup_linkup_search",
    },
  });
  assert.equal(content[1]?.text, "result body");
  assert.deepEqual(output._meta, {
    upstream: "preserved",
    searchToolkit: {
      provider: "linkup",
      upstreamTool: "linkup-search",
      keySlot: "masked",
      latencyMs: 12,
      route: {
        provider: "linkup",
        tool: "linkup_linkup_search",
        upstreamTool: "linkup-search",
      },
    },
  });
});

test("inferToolIntent distinguishes fetch, search, and other upstream tool names", () => {
  assert.equal(inferToolIntent("web_fetch_exa"), "fetch");
  assert.equal(inferToolIntent("firecrawl_scrape"), "fetch");
  assert.equal(inferToolIntent("linkup-fetch"), "fetch");
  assert.equal(inferToolIntent("anysearch-extract"), "fetch");
  assert.equal(inferToolIntent("web_search_exa"), "search");
  assert.equal(inferToolIntent("tavily_search"), "search");
  assert.equal(inferToolIntent("linkup-search"), "search");
  assert.equal(inferToolIntent("firecrawl_credit_usage"), "other");
  assert.equal(inferToolIntent("firecrawl_map"), "other");
});

test("structuredKeyFault isolates Firecrawl shared index limits from key authentication and balance", () => {
  assert.equal(structuredKeyFault({ error: { code: "index_daily_limit" } }), undefined);
  assert.equal(structuredKeyFault({ error: { code: "index_daily_limit", status: 402 } }), undefined);
  assert.equal(structuredKeyFault({ error: { code: "insufficient_credits" } }), 402);
  assert.equal(structuredKeyFault({ error: { status: 402 } }), 402);
  assert.equal(structuredKeyFault({ error: { code: "unauthorized" } }), 401);
  assert.equal(structuredKeyFault({ error: { code: "rate_limited" } }), 429);
  assert.equal(structuredKeyFault({ error: { status: 403, code: "forbidden" } }), undefined);
});

test("appendRotationMetadata preserves upstream structuredContent answer and warnings alongside extracted search items", () => {
  const output = appendRotationMetadata(
    {
      content: [{
        type: "text",
        text: JSON.stringify({
          results: [{ title: "Tavily Hit", url: "https://tavily.example/hit", content: "Snippet text" }],
        }),
      }],
      structuredContent: {
        answer: "Synthesized answer from upstream.",
        warnings: ["partial index coverage"],
      },
    },
    "tavily",
    "tavily_search",
    "masked",
    25,
  ) as {
    content: Array<{ text: string }>;
    structuredContent: { data: { items: unknown[]; answer?: string; warnings?: string[] } };
  };
  assert.equal(output.structuredContent.data.items.length, 1);
  assert.equal(output.structuredContent.data.answer, "Synthesized answer from upstream.");
  assert.deepEqual(output.structuredContent.data.warnings, ["partial index coverage"]);
  assert.match(output.content[1]?.text ?? "", /1\. Tavily Hit/);
  assert.match(output.content[1]?.text ?? "", /Warnings: partial index coverage/);
});

test("appendRotationMetadata forwards Exa notices[] alongside warnings[], DEFAULT_FIRECRAWL_TOOLS includes firecrawl_parse, and extractUpstreamSearchItems normalizes parallel_mcp and you_mcp JSON text", () => {
  assert.ok((DEFAULT_FIRECRAWL_TOOLS as readonly string[]).includes("firecrawl_parse"));

  // Exa notices[] merged into warnings[].
  const exaOut = appendRotationMetadata(
    {
      content: [{
        type: "text",
        text: JSON.stringify({
          results: [{ title: "Exa Hit", url: "https://exa.example/1", text: "Body" }],
        }),
      }],
      structuredContent: {
        warnings: ["warn-1"],
        notices: ["notice-1"],
      },
    },
    "exa",
    "web_search_advanced_exa",
    "masked",
    15,
  ) as {
    content: Array<{ text: string }>;
    structuredContent: { data: { warnings?: string[] } };
  };
  assert.deepEqual(exaOut.structuredContent.data.warnings, ["warn-1", "notice-1"]);
  assert.match(exaOut.content[1]?.text ?? "", /Warnings: warn-1; notice-1/);

  // parallel_mcp JSON text fallback (web_search & image_search) without structuredContent.
  const parallelWeb = extractUpstreamSearchItems("web_search", {
    content: [{
      type: "text",
      text: JSON.stringify({
        results: [{ title: "Parallel Web", url: "https://p.example/web", excerpts: ["excerpt text"] }],
      }),
    }],
  }, "parallel_mcp");
  assert.equal(parallelWeb?.length, 1);
  assert.equal(parallelWeb?.[0]?.url, "https://p.example/web");
  assert.equal(parallelWeb?.[0]?.text, "excerpt text");

  const parallelImg = extractUpstreamSearchItems("image_search", {
    content: [{
      type: "text",
      text: JSON.stringify({
        results: [{ title: "Cat Photo", image_url: "https://cdn.example/cat.jpg", source_url: "https://site.example/cat" }],
      }),
    }],
  }, "parallel_mcp");
  assert.equal(parallelImg?.length, 1);
  assert.equal((parallelImg?.[0] as { imageUrl?: string } | undefined)?.imageUrl, "https://cdn.example/cat.jpg");

  // you_mcp JSON text fallback (knowledge + web + news) without structuredContent.
  const youItems = extractUpstreamSearchItems("you_search", {
    content: [{
      type: "text",
      text: JSON.stringify({
        results: {
          knowledge: [{ type: "weather", title: "Tokyo Weather", description: "Sunny 22C" }],
          web: [{ title: "You Web", url: "https://y.example/web", snippets: ["web snippet"] }],
          news: [{ title: "You News", url: "https://y.example/news", description: "news desc" }],
        },
      }),
    }],
  }, "you_mcp");
  assert.deepEqual(youItems?.map((i) => i.title), ["Tokyo Weather", "You Web", "You News"]);
});
