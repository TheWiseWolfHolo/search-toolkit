import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ParallelAdapter, YouAdapter } from "../src/rest/adapters.js";
import { RestProvider } from "../src/rest/base.js";
import { HttpError, InvalidRequestError, TargetPageError } from "../src/errors.js";
import { RotationStore } from "../src/rotation.js";
import { SearchToolkit } from "../src/toolkit.js";

test("You.com exposes unified Web/News/Knowledge search, Contents extraction, and Answer", () => {
  const tools = new YouAdapter().tools();
  assert.deepEqual(tools.map((t) => t.name), ["you_search", "you_contents", "you_answer"]);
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

test("max quality comparison reaches Parallel Advanced after unavailable Octen and Exa and reports the route", async () => {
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
      candidateRank: 5,
      providerAttempt: 1,
      attempts: [{
        provider: "parallel",
        tool: "parallel_search",
        candidateRank: 5,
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
      { provider: "parallel", tool: "parallel_search", candidateRank: 2, outcome: "error", status: 503 },
      { provider: "you", tool: "you_search", candidateRank: 9, outcome: "success" },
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

test("parallel_search sends combined includeDomains + excludeDomains, preserves path case, promotes turbo with path prefix to fast, and validates asOf/maxAgeSeconds", async () => {
  const originalFetch = globalThis.fetch;
  const capturedBodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = async (_input, init) => {
    capturedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return Response.json({ search_id: "s1", results: [{ url: "https://a.example/", title: "A", excerpts: ["x"] }] });
  };
  const config = {
    enabled: true,
    auto: ["search", "fetch"] as Array<"search" | "fetch">,
    keys: ["test-key"],
    integration: { kind: "rest" as const, adapter: "parallel" as const },
  };
  try {
    const adapter = new ParallelAdapter();
    // 1. Native combined include_domains + exclude_domains, case-preserved path, and turbo -> fast promotion.
    const out = await adapter.call("parallel_search", {
      query: "llama quant",
      mode: "turbo",
      includeDomains: ["https://Reddit.com/r/LocalLLaMA/"],
      excludeDomains: ["Reddit.com/r/LocalLLaMA/wiki"],
      asOf: "2026-10-01",
    }, "test-key", config) as { warnings?: string[] };
    assert.equal(capturedBodies[0]?.mode, "fast");
    const advanced = capturedBodies[0]?.advanced_settings as {
      source_policy?: Record<string, unknown>;
      fetch_policy?: Record<string, unknown>;
    };
    assert.deepEqual(advanced?.source_policy?.include_domains, ["reddit.com/r/LocalLLaMA"]);
    assert.deepEqual(advanced?.source_policy?.exclude_domains, ["reddit.com/r/LocalLLaMA/wiki"]);
    assert.deepEqual(advanced?.fetch_policy, { as_of: "2026-10-01" });
    assert.ok(out.warnings?.some((w) => /promoted mode to fast/i.test(w)));

    // 2. Rejects combining asOf + maxAgeSeconds on search and extract.
    await assert.rejects(
      adapter.call("parallel_search", { query: "q", asOf: "2026-10-01", maxAgeSeconds: 3600 }, "test-key", config),
      (err: unknown) => err instanceof InvalidRequestError && /asOf and maxAgeSeconds/.test(err.message),
    );
    await assert.rejects(
      adapter.call("parallel_extract", { url: "https://example.com/p", asOf: "2026-10-01", maxAgeSeconds: 3600 }, "test-key", config),
      (err: unknown) => err instanceof InvalidRequestError && /asOf and maxAgeSeconds/.test(err.message),
    );

    // 3. Rejects > 200 combined domain rules.
    const many = Array.from({ length: 101 }, (_, i) => `d${i}.example.com`);
    await assert.rejects(
      adapter.call("parallel_search", { query: "q", includeDomains: many, excludeDomains: many }, "test-key", config),
      (err: unknown) => err instanceof InvalidRequestError && /200/.test(err.message),
    );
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

test("You.com /v1/extract reads contents.full_page.{markdown,html}, validates parseEffort, omits metadata field, clamps crawlTimeout, and you_search supports knowledgeMode=pro + knowledgeCount", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  let extractPayload: Record<string, unknown> = {
    url: "https://example.com/v1-doc",
    title: "V1 Extract Doc",
    contents: { full_page: { markdown: "# Full Page Markdown\n\nExtracted via nested full_page." } },
    metadata: { author: "You" },
  };
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    requests.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    if (url.endsWith("/v1/extract")) return Response.json(extractPayload);
    return Response.json({
      results: {
        knowledge: [{ type: "company", title: "Acme", description: "Widget maker" }],
        web: [],
        news: [],
      },
    });
  };
  const config = {
    enabled: true,
    auto: ["search", "fetch"] as Array<"search" | "fetch">,
    keys: ["you-key-123456"],
    integration: { kind: "rest" as const, adapter: "you" as const },
  };
  try {
    const adapter = new YouAdapter();

    // 1. /v1/extract nested contents.full_page.markdown, parseEffort=lite, crawlTimeout clamped to 100, and no `metadata` body field.
    const mdOut = await adapter.call("you_contents", {
      url: "https://example.com/v1-doc",
      formats: ["markdown", "metadata"],
      parseEffort: "lite",
      crawlTimeout: 250,
    }, "you-key-123456", config) as { text: string };
    assert.deepEqual(requests[0]?.body, {
      url: "https://example.com/v1-doc",
      full_page: { extraction_formats: ["markdown"] },
      parse_effort: "lite",
      timeout: 100,
    });
    assert.equal("metadata" in (requests[0]?.body ?? {}), false);
    assert.match(mdOut.text, /# Full Page Markdown/);

    // 2. /v1/extract nested contents.full_page.html and lower crawlTimeout clamp to 2.
    extractPayload = {
      url: "https://example.com/html-doc",
      title: "HTML Doc",
      contents: { full_page: { html: "<article>Full Page HTML</article>" } },
    };
    const htmlOut = await adapter.call("you_contents", {
      url: "https://example.com/html-doc",
      formats: ["html"],
      parseEffort: "standard",
      crawlTimeout: 1,
    }, "you-key-123456", config) as { text: string };
    assert.equal(requests[1]?.body.parse_effort, "standard");
    assert.equal(requests[1]?.body.timeout, 2);
    assert.match(htmlOut.text, /<article>Full Page HTML<\/article>/);

    // 3. Invalid parseEffort throws InvalidRequestError.
    await assert.rejects(
      adapter.call("you_contents", { url: "https://example.com/bad", parseEffort: "thorough" }, "you-key-123456", config),
      (err: unknown) => err instanceof InvalidRequestError && /parseEffort/.test(err.message),
    );

    // 4. you_search supports knowledgeMode="pro" + knowledgeCount (clamped 1..25).
    await adapter.call("you_search", {
      query: "Acme leadership",
      knowledgeMode: "pro",
      knowledgeCount: 40,
    }, "you-key-123456", config);
    assert.deepEqual(requests[2]?.body.knowledge, { mode: "pro", count: 25 });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("you_contents fail-fasts on 401/429 without hammering queued URLs, classifies >500-char errors, passes date to formatted text, and avoids leaking terminal status on mixed batch failure", async () => {
  const originalFetch = globalThis.fetch;
  const config = {
    enabled: true,
    auto: ["search", "fetch"] as Array<"search" | "fetch">,
    keys: ["you-key-123456"],
    integration: { kind: "rest" as const, adapter: "you" as const },
  };
  const adapter = new YouAdapter();
  try {
    // 1. Fail-fast circuit breaker on 401 stops queued URLs 4..10 from being sent.
    const calledUrls: string[] = [];
    globalThis.fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { url: string };
      calledUrls.push(body.url);
      return new Response(JSON.stringify({ error: { code: "unauthorized", message: "Invalid API key" } }), { status: 401 });
    };
    const tenUrls = Array.from({ length: 10 }, (_, i) => `https://example.com/u-${i + 1}`);
    await assert.rejects(
      adapter.call("you_contents", { urls: tenUrls }, "bad-key", config),
      (err: unknown) => err instanceof HttpError && err.status === 401,
    );
    assert.ok(calledUrls.length <= 3, `fail-fast on 401 should stop queued URLs (called ${calledUrls.length}/10)`);

    // 2. Full-body (>600 char) JSON error code past char 500 still classifies as TargetPageError(404).
    const padding = "x".repeat(600);
    globalThis.fetch = async () => new Response(JSON.stringify({
      padding,
      error: { code: "site_unreachable", details: { reason: "not_found" } },
    }), { status: 422 });
    await assert.rejects(
      adapter.call("you_contents", { url: "https://example.com/long-err" }, "k", config),
      (err: unknown) => err instanceof TargetPageError && err.pageStatus === 404,
    );

    // 3. Mixed-status all-failed batch (404 + 503) must NOT propagate terminal 404 as outer pageStatus.
    globalThis.fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { url: string };
      if (body.url.endsWith("/missing")) {
        return new Response(JSON.stringify({ error: { code: "site_unreachable", details: { reason: "not_found" } } }), { status: 422 });
      }
      return new Response(JSON.stringify({ error: { code: "timeout", details: { reason: "timeout" } } }), { status: 504 });
    };
    await assert.rejects(
      adapter.call("you_contents", { urls: ["https://example.com/missing", "https://example.com/slow"] }, "k", config),
      (err: unknown) => err instanceof TargetPageError
        && err.pageStatus === undefined
        && err.pageErrors?.find((e) => e.url.endsWith("/missing"))?.status === 404
        && err.pageErrors?.find((e) => e.url.endsWith("/slow"))?.status === undefined,
    );

    // 4. Date extracted in you_contents is rendered into formatted text AND returned in batchPages + top-level.
    globalThis.fetch = async () => Response.json({
      url: "https://example.com/dated",
      title: "Dated Article",
      publish_date: "2026-10-15T12:00:00Z",
      contents: { full_page: { markdown: "Body with date." } },
    });
    const dated = await adapter.call("you_contents", { url: "https://example.com/dated" }, "k", config) as {
      text: string;
      date?: string;
      batchPages: Array<{ date?: string }>;
    };
    assert.match(dated.text, /URL: https:\/\/example\.com\/dated \(2026-10-15\)/);
    assert.equal(dated.date, "2026-10-15");
    assert.equal(dated.batchPages[0]?.date, "2026-10-15");

    // 5. you_search preserves highlights[], siteName, author and rejects blank queries.
    globalThis.fetch = async () => Response.json({
      results: {
        web: [{
          title: "Highlights Hit",
          url: "https://blog.example.com/post",
          site_name: "Example Engineering",
          author: "Ada Lovelace",
          contents: { highlights: ["Highlight A", "Highlight B"] },
        }],
        news: [],
      },
    });
    const searched = await adapter.call("you_search", { query: "highlights", contentLevel: "highlights" }, "k", config) as {
      items: Array<{ highlights?: string[]; siteName?: string; author?: string }>;
    };
    assert.deepEqual(searched.items[0]?.highlights, ["Highlight A", "Highlight B"]);
    assert.equal(searched.items[0]?.siteName, "Example Engineering");
    assert.equal(searched.items[0]?.author, "Ada Lovelace");

    await assert.rejects(adapter.call("you_search", { query: "   " }, "k", config), InvalidRequestError);
    await assert.rejects(adapter.call("you_answer", { query: "   " }, "k", config), InvalidRequestError);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Parallel extracts pickDate + excerpt coverage, filters empty imageUrl, and rejects blank queries and invalid calendar dates", async () => {
  const originalFetch = globalThis.fetch;
  const config = {
    enabled: true,
    auto: ["search", "images", "fetch"] as Array<"search" | "images" | "fetch">,
    keys: ["par-key"],
    integration: { kind: "rest" as const, adapter: "parallel" as const },
  };
  const adapter = new ParallelAdapter();
  try {
    await assert.rejects(adapter.call("parallel_search", { query: "  " }, "k", config), InvalidRequestError);
    await assert.rejects(adapter.call("parallel_image_search", { query: "  " }, "k", config), InvalidRequestError);
    await assert.rejects(
      adapter.call("parallel_search", { query: "dates", afterDate: "2026-02-30" }, "k", config),
      InvalidRequestError,
    );

    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/v1/extract")) {
        return Response.json({
          extract_id: "ext-cov",
          results: [{
            url: "https://example.com/guide/",
            title: "Excerpt Guide",
            published_at: "2026-11-05T08:00:00Z",
            excerpts: ["Focused excerpt only."],
          }],
          errors: [],
        });
      }
      return Response.json({
        results: [
          { title: "Broken", image_url: "", source_page_url: "https://example.com/broken" },
          { title: "Good", image_url: "https://cdn.example.com/good.png", source_page_url: "https://example.com/good" },
        ],
      });
    };

    const extracted = await adapter.call("parallel_extract", {
      url: "https://example.com/guide",
      fullContent: false,
    }, "k", config) as {
      text: string;
      date?: string;
      excerptOnly?: boolean;
      coverage?: string;
      batchPages: Array<{ url: string; date?: string; excerptOnly?: boolean; coverage?: string }>;
      batchErrors?: unknown[];
    };
    assert.equal(extracted.date, "2026-11-05");
    assert.equal(extracted.excerptOnly, true);
    assert.equal(extracted.coverage, "excerpt");
    assert.equal(extracted.batchPages[0]?.url, "https://example.com/guide");
    assert.equal(extracted.batchPages[0]?.coverage, "excerpt");
    assert.equal(extracted.batchErrors, undefined);
    assert.match(extracted.text, /URL: https:\/\/example\.com\/guide \(2026-11-05\)/);

    const images = await adapter.call("parallel_image_search", { query: "chart", limit: 1 }, "k", config) as {
      items: Array<{ imageUrl: string }>;
    };
    assert.equal(images.items.length, 1);
    assert.equal(images.items[0]?.imageUrl, "https://cdn.example.com/good.png");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
