import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ParallelAdapter, YouAdapter } from "../src/rest/adapters.js";
import { RestProvider } from "../src/rest/base.js";
import { TargetPageError } from "../src/errors.js";
import { RotationStore } from "../src/rotation.js";
import { SearchToolkit } from "../src/toolkit.js";

test("You.com exposes unified Web/News/Knowledge search and Contents extraction", () => {
  const tools = new YouAdapter().tools();
  assert.deepEqual(tools.map((t) => t.name), ["you_search", "you_contents"]);
  const tool = tools[0];
  assert.equal(tool?.name, "you_search");
  assert.equal(tool?.annotations?.readOnlyHint, true);
  const schema = tool?.inputSchema as { properties?: Record<string, Record<string, unknown>> };
  assert.deepEqual(schema.properties?.contentLevel?.enum, ["snippets", "highlights", "full_page"]);
  assert.equal(schema.properties?.includeDomains?.maxItems, 500);
  assert.equal(schema.properties?.knowledge?.type, "boolean");
});

test("You.com uses the current POST Search contract and normalizes Web plus News", async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  let capturedInit: RequestInit | undefined;
  globalThis.fetch = async (input, init) => {
    capturedUrl = String(input);
    capturedInit = init;
    return new Response(JSON.stringify({
      results: {
        web: Array.from({ length: 4 }, (_, index) => ({
          title: `Web ${index + 1}`,
          url: `https://example.com/web-${index + 1}`,
          contents: { highlights: [`Web highlight ${index + 1}`] },
        })),
        news: Array.from({ length: 4 }, (_, index) => ({
          title: `News ${index + 1}`,
          url: `https://example.com/news-${index + 1}`,
          snippets: [`News snippet ${index + 1}`],
        })),
      },
      metadata: { search_uuid: "search-id" },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const output = await new YouAdapter().call("you_search", {
      query: "latest retrieval APIs",
      limit: 4,
      freshness: "week",
      offset: 1,
      country: "SG",
      language: "EN",
      safesearch: "strict",
      includeDomains: ["example.com"],
      contentLevel: "highlights",
    }, "test-key", {
      enabled: true,
      auto: ["search"],
      keys: ["test-key"],
      integration: { kind: "rest", adapter: "you" },
    }) as Record<string, unknown>;
    assert.equal(capturedUrl, "https://ydc-index.io/v1/search");
    assert.equal(capturedInit?.method, "POST");
    assert.equal(new Headers(capturedInit?.headers).get("X-API-Key"), "test-key");
    assert.deepEqual(JSON.parse(String(capturedInit?.body)), {
      query: "latest retrieval APIs",
      count: 4,
      freshness: "week",
      offset: 1,
      country: "SG",
      language: "EN",
      safesearch: "strict",
      include_domains: ["example.com"],
      extraction: { extraction_mode: "highlights", highlights: {} },
    });
    assert.deepEqual((output.items as Array<Record<string, unknown>>).map((item) => item.section), ["web", "news", "web", "news"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Parallel uses the v1 semantic Search contract and advanced settings", async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  let capturedInit: RequestInit | undefined;
  globalThis.fetch = async (input, init) => {
    capturedUrl = String(input);
    capturedInit = init;
    return new Response(JSON.stringify({
      search_id: "search-id",
      session_id: "session-id",
      results: [{ title: "Result", url: "https://example.com", excerpts: ["Dense excerpt"] }],
      usage: [{ name: "search", count: 1 }],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const adapter = new ParallelAdapter();
    const tool = adapter.tools()[0];
    assert.equal(tool?.name, "parallel_search");
    assert.equal(tool?.annotations?.readOnlyHint, true);
    const schema = tool?.inputSchema as { properties?: Record<string, Record<string, unknown>> };
    assert.deepEqual(schema.properties?.mode?.enum, ["turbo", "fast", "basic", "advanced"]);
    assert.equal(schema.properties?.mode?.default, "fast");
    const output = await adapter.call("parallel_search", {
      query: "Find current official web retrieval API changes",
      searchQueries: ["web retrieval API changes", "official search API changelog"],
      mode: "turbo",
      maxCharsTotal: 12000,
      maxResults: 5,
      maxCharsPerResult: 2000,
      includeDomains: ["example.com"],
      maxAgeSeconds: 3600,
      location: "SG",
      sessionId: "session-input",
      clientModel: "gpt-5.6",
    }, "test-key", {
      enabled: true,
      auto: ["search"],
      keys: ["test-key"],
      integration: { kind: "rest", adapter: "parallel" },
    }) as Record<string, unknown>;
    assert.equal(capturedUrl, "https://api.parallel.ai/v1/search");
    assert.equal(capturedInit?.method, "POST");
    assert.equal(new Headers(capturedInit?.headers).get("x-api-key"), "test-key");
    assert.deepEqual(JSON.parse(String(capturedInit?.body)), {
      objective: "Find current official web retrieval API changes",
      search_queries: ["web retrieval API changes", "official search API changelog"],
      mode: "turbo",
      max_chars_total: 12000,
      session_id: "session-input",
      client_model: "gpt-5.6",
      advanced_settings: {
        source_policy: { include_domains: ["example.com"] },
        fetch_policy: { max_age_seconds: 3600 },
        max_results: 5,
        location: "sg",
      },
    });
    assert.equal((output.items as Array<Record<string, unknown>>)[0]?.text, "Dense excerpt");
    assert.equal(output.searchId, "search-id");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("search_auto context mode falls back to Parallel when Brave is unavailable", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-parallel-auto-"));
  const configPath = join(directory, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    statePath: join(directory, "state.db"),
    providers: {
      parallel: {
        enabled: true,
        automatic: true,
        keys: ["test-key"],
        integration: { kind: "rest", adapter: "parallel" },
      },
    },
  }));
  const originalFetch = globalThis.fetch;
  let requestBody: Record<string, unknown> = {};
  globalThis.fetch = async (_input, init) => {
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({
      search_id: "search-id",
      session_id: "session-id",
      results: [],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const toolkit = new SearchToolkit(configPath);
  try {
    await toolkit.initialize();
    const output = await toolkit.callTool("search_auto", {
      query: "ground this answer",
      mode: "context",
      limit: 4,
    }) as Record<string, unknown>;
    assert.deepEqual((output.structuredContent as Record<string, unknown>).route, {
      provider: "parallel",
      tool: "parallel_search",
      upstreamTool: "parallel_search",
    });
    assert.equal((requestBody.advanced_settings as Record<string, unknown>).max_results, 6);
    assert.equal(requestBody.mode, "basic");
  } finally {
    await toolkit.close();
    globalThis.fetch = originalFetch;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("search_auto honors automatic and manualOnly provider policy", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-auto-policy-"));
  const configPath = join(directory, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    statePath: join(directory, "state.db"),
    providers: {
      brave: {
        enabled: true,
        automatic: false,
        keys: ["test-key"],
        integration: { kind: "rest", adapter: "brave" },
      },
      parallel: {
        enabled: true,
        automatic: true,
        manualOnly: true,
        keys: ["test-key"],
        integration: { kind: "rest", adapter: "parallel" },
      },
      you: {
        enabled: true,
        automatic: true,
        keys: ["test-key"],
        integration: { kind: "rest", adapter: "you" },
      },
    },
  }));
  const originalFetch = globalThis.fetch;
  let requestBody: Record<string, unknown> = {};
  globalThis.fetch = async (_input, init) => {
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({ results: { web: [], news: [] } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const toolkit = new SearchToolkit(configPath);
  try {
    await toolkit.initialize();
    const output = await toolkit.callTool("search_auto", {
      query: "respect automatic policy",
      mode: "context",
      limit: 2,
    }) as Record<string, unknown>;
    assert.deepEqual((output.structuredContent as Record<string, unknown>).route, {
      provider: "you",
      tool: "you_search",
      upstreamTool: "you_search",
    });
    assert.deepEqual(requestBody.extraction, { extraction_mode: "highlights", highlights: {} });
  } finally {
    await toolkit.close();
    globalThis.fetch = originalFetch;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("search_auto max quality falls to Parallel Advanced without Exa and reports the auto route", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-parallel-quality-"));
  const configPath = join(directory, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    statePath: join(directory, "state.db"),
    providers: {
      parallel: {
        enabled: true,
        automatic: true,
        keys: ["test-key"],
        integration: { kind: "rest", adapter: "parallel" },
      },
    },
  }));
  const originalFetch = globalThis.fetch;
  let requestBody: Record<string, unknown> = {};
  globalThis.fetch = async (_input, init) => {
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({ search_id: "search-id", results: [{ url: "https://example.com/", title: "Example" }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const toolkit = new SearchToolkit(configPath);
  try {
    await toolkit.initialize();
    const output = await toolkit.callTool("search_auto", {
      query: "compare several retrieval architectures",
      mode: "general",
      quality: "max",
      limit: 5,
    }) as Record<string, unknown>;
    assert.equal(requestBody.mode, "advanced");
    assert.equal((requestBody.advanced_settings as Record<string, unknown>).max_results, 7);
    assert.deepEqual((output.structuredContent as Record<string, unknown>).searchAuto, {
      mode: "general",
      quality: "max",
      candidateRank: 2,
      providerAttempt: 1,
      attempts: [{
        provider: "parallel",
        tool: "parallel_search",
        candidateRank: 2,
        outcome: "success",
      }],
    });
  } finally {
    await toolkit.close();
    globalThis.fetch = originalFetch;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("search_auto tries one compatible retrieval provider after an availability failure", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-provider-failover-"));
  const configPath = join(directory, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    statePath: join(directory, "state.db"),
    providers: {
      parallel: {
        enabled: true,
        automatic: true,
        keys: ["parallel-key"],
        integration: { kind: "rest", adapter: "parallel" },
      },
      you: {
        enabled: true,
        automatic: true,
        keys: ["you-key"],
        integration: { kind: "rest", adapter: "you" },
      },
    },
  }));
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  let youBody: Record<string, unknown> = {};
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    urls.push(url);
    if (url.includes("parallel.ai")) return new Response("temporary", { status: 503 });
    youBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({ results: { web: [{ url: "https://example.com/", title: "Example" }], news: [] } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const toolkit = new SearchToolkit(configPath);
  try {
    await toolkit.initialize();
    const output = await toolkit.callTool("search_auto", {
      query: "current retrieval platforms",
      mode: "general",
      limit: 4,
    }) as Record<string, unknown>;
    assert.deepEqual(urls, ["https://api.parallel.ai/v1/search", "https://ydc-index.io/v1/search"]);
    assert.equal(youBody.count, 6);
    assert.equal(youBody.extraction, undefined);
    assert.deepEqual((output.structuredContent as Record<string, unknown>).route, {
      provider: "you",
      tool: "you_search",
      upstreamTool: "you_search",
    });
    const auto = (output.structuredContent as Record<string, unknown>).searchAuto as Record<string, unknown>;
    assert.equal(auto.providerAttempt, 2);
    assert.deepEqual(auto.attempts, [
      { provider: "parallel", tool: "parallel_search", candidateRank: 1, outcome: "error", status: 503 },
      { provider: "you", tool: "you_search", candidateRank: 4, outcome: "success" },
    ]);

    urls.length = 0;
    globalThis.fetch = async (input) => {
      urls.push(String(input));
      return new Response("temporary", { status: 503 });
    };
    await assert.rejects(toolkit.callTool("search_auto", {
      query: "both providers unavailable",
      mode: "general",
    }), /parallel\/parallel_search\[503\] -> you\/you_search\[503\]/);
    assert.deepEqual(urls, ["https://api.parallel.ai/v1/search", "https://ydc-index.io/v1/search"]);
  } finally {
    await toolkit.close();
    globalThis.fetch = originalFetch;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("search_auto does not fail over on request-shape errors", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-provider-terminal-"));
  const configPath = join(directory, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    statePath: join(directory, "state.db"),
    providers: {
      parallel: {
        enabled: true,
        automatic: true,
        keys: ["parallel-key"],
        integration: { kind: "rest", adapter: "parallel" },
      },
      you: {
        enabled: true,
        automatic: true,
        keys: ["you-key"],
        integration: { kind: "rest", adapter: "you" },
      },
    },
  }));
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = async (input) => {
    urls.push(String(input));
    return new Response("invalid request", { status: 422 });
  };
  const toolkit = new SearchToolkit(configPath);
  try {
    await toolkit.initialize();
    await assert.rejects(toolkit.callTool("search_auto", {
      query: "invalid provider request",
      mode: "general",
    }), /parallel\/parallel_search\[422\].*HTTP 422/);
    assert.deepEqual(urls, ["https://api.parallel.ai/v1/search"]);
  } finally {
    await toolkit.close();
    globalThis.fetch = originalFetch;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Parallel exposes v1 Extract and Image Search and normalizes their payloads", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    requests.push({ url, body });
    if (url.endsWith("/v1/extract")) {
      return new Response(JSON.stringify({
        extract_id: "ext-1",
        session_id: "sess-1",
        results: [{
          url: "https://example.com/guide",
          title: "Parallel Guide",
          publish_date: "2026-10-01",
          excerpts: ["Excerpt one"],
          full_content: "## Getting Started\nFull markdown content.",
        }],
        errors: [],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({
      search_id: "img-1",
      session_id: "sess-1",
      results: [{
        title: "Architecture diagram",
        image_url: "https://cdn.example.com/arch.png",
        source_page_url: "https://example.com/arch",
        width: 1200,
        height: 800,
      }],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const adapter = new ParallelAdapter();
    assert.deepEqual(adapter.tools().map((t) => t.name), ["parallel_search", "parallel_extract", "parallel_image_search"]);
    const config = {
      enabled: true,
      auto: ["search", "images", "fetch"] as Array<"search" | "images" | "fetch">,
      keys: ["test-key"],
      integration: { kind: "rest" as const, adapter: "parallel" as const },
    };
    const extracted = await adapter.call("parallel_extract", {
      url: "https://example.com/guide",
      objective: "Read setup instructions",
      maxCharsPerResult: 8000,
    }, "test-key", config) as { text: string; extractId: string };
    assert.equal(requests[0]?.url, "https://api.parallel.ai/v1/extract");
    assert.deepEqual(requests[0]?.body, {
      urls: ["https://example.com/guide"],
      objective: "Read setup instructions",
      advanced_settings: { full_content: { max_chars_per_result: 8000 } },
    });
    assert.match(extracted.text, /# Parallel Guide/);
    assert.match(extracted.text, /## Getting Started\nFull markdown content\./);

    const images = await adapter.call("parallel_image_search", {
      query: "system architecture diagram",
      limit: 3,
      mode: "advanced",
      location: "US",
    }, "test-key", config) as { items: Array<Record<string, unknown>> };
    assert.equal(requests[1]?.url, "https://api.parallel.ai/v1/images/search");
    assert.deepEqual(requests[1]?.body, {
      objective: "system architecture diagram",
      search_queries: ["system architecture diagram"],
      mode: "advanced",
      advanced_settings: { max_results: 3, location: "us" },
    });
    assert.deepEqual(images.items[0], {
      title: "Architecture diagram",
      url: "https://example.com/arch",
      text: "Architecture diagram",
      imageUrl: "https://cdn.example.com/arch.png",
      width: 1200,
      height: 800,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("You.com supports knowledge cards and Contents API extraction", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    requests.push({ url, body });
    if (url.endsWith("/v1/extract")) {
      return new Response(JSON.stringify({
        url: "https://you.com/docs",
        title: "You Docs",
        contents: { markdown: "## Overview\nClean markdown from You.com." },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({
      results: {
        knowledge: [{
          type: "answer",
          title: "Bitcoin Price",
          description: "$95,000 USD",
          as_of: "2026-10-18",
          attribution: [{ name: "CoinGecko" }],
        }],
        web: [{ title: "Market News", url: "https://example.com/market", snippets: ["BTC update"] }],
        news: [],
      },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const adapter = new YouAdapter();
    const config = {
      enabled: true,
      auto: ["search", "fetch"] as Array<"search" | "fetch">,
      keys: ["test-key"],
      integration: { kind: "rest" as const, adapter: "you" as const },
    };
    const searchOut = await adapter.call("you_search", {
      query: "bitcoin price",
      knowledge: true,
      includeDomains: ["example.com"],
      excludeDomains: ["ignored-when-include-present.com"],
    }, "test-key", config) as { items: Array<Record<string, unknown>> };
    assert.deepEqual(requests[0]?.body.knowledge, { mode: "standard" });
    assert.deepEqual(requests[0]?.body.include_domains, ["example.com"]);
    assert.equal(requests[0]?.body.exclude_domains, undefined);
    assert.equal(searchOut.items[0]?.section, "knowledge");
    assert.match(String(searchOut.items[0]?.text), /\$95,000 USD \(Source: CoinGecko\)/);

    const contentsOut = await adapter.call("you_contents", {
      url: "https://you.com/docs",
    }, "test-key", config) as { text: string };
    assert.equal(requests[1]?.url, "https://ydc-index.io/v1/extract");
    assert.deepEqual(requests[1]?.body, {
      url: "https://you.com/docs",
      full_page: { extraction_formats: ["markdown"] },
    });
    assert.match(contentsOut.text, /# You Docs/);
    assert.match(contentsOut.text, /## Overview\nClean markdown from You\.com\./);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("parallel_extract renders links when requested and throws TargetPageError when both results and errors are empty", async () => {
  const originalFetch = globalThis.fetch;
  let payload: Record<string, unknown> = {
    extract_id: "ext-links",
    results: [{
      url: "https://example.com/guide",
      title: "Guide",
      full_content: "Main body text.",
      links: ["https://example.com/a", { text: "Docs", url: "https://example.com/b" }],
    }],
    errors: [],
  };
  globalThis.fetch = async () => Response.json(payload);
  const config = {
    enabled: true,
    auto: ["fetch"] as Array<"fetch">,
    keys: ["test-key"],
    integration: { kind: "rest" as const, adapter: "parallel" as const },
  };
  try {
    const adapter = new ParallelAdapter();
    const withLinks = await adapter.call("parallel_extract", {
      url: "https://example.com/guide",
      links: true,
    }, "test-key", config) as { text: string };
    assert.match(withLinks.text, /Links:\n- https:\/\/example\.com\/a\n- Docs: https:\/\/example\.com\/b/);

    payload = { extract_id: "ext-empty", results: [], errors: [] };
    await assert.rejects(
      adapter.call("parallel_extract", { url: "https://example.com/empty" }, "test-key", config),
      (err: unknown) => err instanceof TargetPageError && /no content/.test(err.message),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("parallel_search warns when excludeDomains is dropped alongside includeDomains", async () => {
  const originalFetch = globalThis.fetch;
  let capturedBody: Record<string, unknown> = {};
  globalThis.fetch = async (_input, init) => {
    capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return Response.json({ search_id: "s1", results: [{ url: "https://a.example/", title: "A", excerpts: ["x"] }] });
  };
  try {
    const out = await new ParallelAdapter().call("parallel_search", {
      query: "q",
      includeDomains: ["a.example"],
      excludeDomains: ["b.example"],
    }, "test-key", {
      enabled: true,
      auto: ["search"],
      keys: ["test-key"],
      integration: { kind: "rest", adapter: "parallel" },
    }) as { warnings?: string[] };
    const sourcePolicy = (capturedBody.advanced_settings as { source_policy?: Record<string, unknown> }).source_policy;
    assert.deepEqual(sourcePolicy?.include_domains, ["a.example"]);
    assert.equal(sourcePolicy?.exclude_domains, undefined);
    assert.ok(out.warnings?.some((w) => /excludeDomains was ignored/.test(w)));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("you_search keeps web results ahead of news when neither preferNews nor freshness is set", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({
    results: {
      web: [
        { title: "Web 1", url: "https://w.example/1", snippets: ["w1"] },
        { title: "Web 2", url: "https://w.example/2", snippets: ["w2"] },
        { title: "Web 3", url: "https://w.example/3", snippets: ["w3"] },
      ],
      news: [
        { title: "News 1", url: "https://n.example/1", snippets: ["n1"] },
        { title: "News 2", url: "https://n.example/2", snippets: ["n2"] },
      ],
    },
  });
  const config = {
    enabled: true,
    auto: ["search"] as Array<"search">,
    keys: ["test-key"],
    integration: { kind: "rest" as const, adapter: "you" as const },
  };
  try {
    const general = await new YouAdapter().call("you_search", { query: "general topic", limit: 4 }, "test-key", config) as {
      items: Array<{ section: string }>;
    };
    assert.deepEqual(general.items.map((item) => item.section), ["web", "web", "web", "news"]);

    const preferNews = await new YouAdapter().call("you_search", { query: "breaking", limit: 4, preferNews: true }, "test-key", config) as {
      items: Array<{ section: string }>;
    };
    assert.deepEqual(preferNews.items.map((item) => item.section), ["news", "web", "news", "web"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("you_contents caps concurrency at 3, maps positive maxAgeSeconds to blend/cache, and records partial-batch fatal errors", async () => {
  const originalFetch = globalThis.fetch;
  let inFlight = 0;
  let maxInFlight = 0;
  const sentSources: Array<string | undefined> = [];
  globalThis.fetch = async (_input, init) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const body = JSON.parse(String(init?.body)) as { url: string; extraction_source?: string };
    sentSources.push(body.extraction_source);
    await new Promise((resolve) => setTimeout(resolve, 20));
    inFlight -= 1;
    if (body.url.endsWith("/rate-limited")) {
      return new Response("Too Many Requests", { status: 429 });
    }
    return Response.json({
      url: body.url,
      title: `Title ${body.url}`,
      contents: { markdown: `Body for ${body.url}` },
    });
  };
  const config = {
    enabled: true,
    auto: ["fetch"] as Array<"fetch">,
    keys: ["you-key-123456"],
    integration: { kind: "rest" as const, adapter: "you" as const },
  };
  try {
    const adapter = new YouAdapter();
    const sixUrls = Array.from({ length: 6 }, (_, i) => `https://example.com/page-${i + 1}`);
    await adapter.call("you_contents", { urls: sixUrls }, "you-key-123456", config);
    assert.ok(maxInFlight <= 3, `expected concurrency <= 3, saw ${maxInFlight}`);

    // maxAgeSeconds mapping: 0 -> fetch, 1..3600 -> blend, >3600 -> cache.
    sentSources.length = 0;
    await adapter.call("you_contents", { url: "https://example.com/a", maxAgeSeconds: 0 }, "you-key-123456", config);
    await adapter.call("you_contents", { url: "https://example.com/b", maxAgeSeconds: 1800 }, "you-key-123456", config);
    await adapter.call("you_contents", { url: "https://example.com/c", maxAgeSeconds: 7200 }, "you-key-123456", config);
    assert.deepEqual(sentSources, ["fetch", "blend", "cache"]);

    // Partial-batch fatal 429 invokes context.recordFailure via RestProvider (benches key) and surfaces warning.
    const dir = mkdtempSync(join(tmpdir(), "search-toolkit-you-partial-"));
    const rotation = new RotationStore(join(dir, "state.db"));
    try {
      const provider = new RestProvider("you", config, rotation, adapter);
      const binding = provider.bindings().find((b) => b.upstreamName === "you_contents");
      assert.ok(binding);
      const out = await binding.call({
        urls: ["https://example.com/ok", "https://example.com/rate-limited"],
      }) as { content: Array<{ text: string }>; structuredContent: { data: { warnings?: string[] } } };
      assert.match(out.content[1]?.text ?? "", /Body for https:\/\/example\.com\/ok/);
      assert.ok(out.structuredContent.data.warnings?.some((w) => /provider error/i.test(w)));
      assert.equal(rotation.status("you", config.keys).keys[0]?.status.status, "cooldown");
    } finally {
      rotation.close();
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
