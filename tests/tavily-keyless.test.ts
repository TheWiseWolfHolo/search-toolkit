import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { InvalidRequestError, isTerminalPageError, TargetPageError } from "../src/errors.js";
import { RestProvider } from "../src/rest/base.js";
import { TavilyKeylessAdapter } from "../src/rest/providers/tavily-keyless.js";
import { RotationStore } from "../src/rotation.js";
import type { ProviderConfig } from "../src/types.js";

function keylessConfig(baseUrl?: string): ProviderConfig {
  return {
    enabled: true,
    auto: ["search", "fetch"],
    keys: [],
    integration: {
      kind: "rest",
      adapter: "tavily_keyless",
      ...(baseUrl ? { baseUrl } : {}),
    },
  };
}

test("tavily_keyless_search sends X-Tavily-Access-Mode: keyless, forwards search params, clamps limit 1..20, and slices results", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
  globalThis.fetch = async (input, init) => {
    requests.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return Response.json({
      results: Array.from({ length: 25 }, (_, i) => ({
        title: `Hit ${i + 1}`,
        url: `https://example.com/${i + 1}`,
        content: `Snippet ${i + 1}`,
      })),
    });
  };
  try {
    const adapter = new TavilyKeylessAdapter();
    const out = await adapter.call("tavily_keyless_search", {
      query: "model context protocol",
      limit: 50,
      searchDepth: "fast",
      topic: "news",
      timeRange: "week",
      includeDomains: ["https://Docs.Example.com/guide", "openai.com"],
      excludeDomains: ["spam.example"],
      language: "en",
    }, "", keylessConfig()) as { items: Array<{ title: string; url: string }> };

    assert.equal(requests[0]?.url, "https://api.tavily.com/search");
    assert.equal(requests[0]?.headers.get("X-Tavily-Access-Mode"), "keyless");
    assert.equal(requests[0]?.headers.get("Authorization"), null);
    assert.deepEqual(requests[0]?.body, {
      query: "model context protocol",
      max_results: 20,
      search_depth: "fast",
      topic: "news",
      time_range: "week",
      include_domains: ["docs.example.com", "openai.com"],
      exclude_domains: ["spam.example"],
      language: "en",
    });
    assert.equal(out.items.length, 20);
    assert.equal(out.items[0]?.title, "Hit 1");

    // Lower clamp: limit 0 -> max_results 1 and slice to 1 item.
    const minOut = await adapter.call("tavily_keyless_search", {
      query: "single",
      limit: 0,
    }, "", keylessConfig()) as { items: unknown[] };
    assert.equal(requests[1]?.body.max_results, 1);
    assert.equal(requests[1]?.body.search_depth, "basic");
    assert.equal(minOut.items.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("tavily_keyless_fetch supports Chinese/IRI URLs, falls back across raw_content/markdown/content, and maps failed_results status to TargetPageError", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
  let responseBody: Record<string, unknown> = {
    results: [{ url: "https://zh.wikipedia.org/wiki/%E4%BA%BA%E5%B7%A5%E6%99%BA%E8%83%BD", raw_content: "# 人工智能\n\n全文内容" }],
  };
  globalThis.fetch = async (input, init) => {
    requests.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return Response.json(responseBody);
  };
  try {
    const adapter = new TavilyKeylessAdapter();
    // 1. IRI/Chinese URL accepted (no strict ASCII format:"uri" rejection) and reads raw_content.
    const iri = await adapter.call("tavily_keyless_fetch", {
      url: "https://zh.wikipedia.org/wiki/人工智能",
    }, "", keylessConfig()) as { text: string };
    assert.equal(requests[0]?.url, "https://api.tavily.com/extract");
    assert.equal(requests[0]?.headers.get("X-Tavily-Access-Mode"), "keyless");
    assert.deepEqual(requests[0]?.body, {
      urls: ["https://zh.wikipedia.org/wiki/人工智能"],
      extract_depth: "basic",
      format: "markdown",
    });
    assert.match(iri.text, /# 人工智能/);

    // 2. Fallback to markdown when raw_content is absent.
    responseBody = {
      results: [{ url: "https://docs.example.com/md", markdown: "## Markdown Fallback" }],
    };
    const md = await adapter.call("tavily_keyless_fetch", {
      url: "https://docs.example.com/md",
    }, "", keylessConfig()) as { text: string };
    assert.match(md.text, /## Markdown Fallback/);

    // 3. Fallback to content when raw_content and markdown are absent.
    responseBody = {
      results: [{ url: "https://docs.example.com/plain", content: "Plain content body" }],
    };
    const plain = await adapter.call("tavily_keyless_fetch", {
      url: "https://docs.example.com/plain",
    }, "", keylessConfig()) as { text: string };
    assert.match(plain.text, /Plain content body/);

    // 4. Empty results + failed_results with HTTP status -> TargetPageError with pageStatus.
    responseBody = {
      results: [],
      failed_results: [{ url: "https://geo.example.com/blocked", error: "HTTP 451 Unavailable For Legal Reasons", status_code: 451 }],
    };
    await assert.rejects(
      adapter.call("tavily_keyless_fetch", { url: "https://geo.example.com/blocked" }, "", keylessConfig()),
      (err: unknown) => err instanceof TargetPageError && err.pageStatus === 451 && /451/.test(err.message),
    );

    // 5. Fallback to message field when error is absent.
    responseBody = {
      results: [],
      failed_results: [{ url: "https://missing.example.com/404", message: "Status code: 404 Not Found" }],
    };
    await assert.rejects(
      adapter.call("tavily_keyless_fetch", { url: "https://missing.example.com/404" }, "", keylessConfig()),
      (err: unknown) => err instanceof TargetPageError && err.pageStatus === 404 && /404/.test(err.message),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("TavilyKeylessAdapter guards unknown tools and executes keyless through RestProvider without key rotation", async () => {
  const adapter = new TavilyKeylessAdapter();
  await assert.rejects(
    adapter.call("tavily_keyless_unknown", { query: "q" }, "", keylessConfig()),
    (err: unknown) => err instanceof InvalidRequestError && /Unknown Tavily Keyless tool/.test(err.message),
  );

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({
    results: [{ title: "Keyless Doc", url: "https://keyless.example/doc", content: "Zero-key answer" }],
  });
  const dir = mkdtempSync(join(tmpdir(), "search-toolkit-tavily-keyless-"));
  const rotation = new RotationStore(join(dir, "state.db"));
  try {
    const provider = new RestProvider("tavily_keyless", keylessConfig(), rotation, adapter);
    const searchBinding = provider.bindings().find((b) => b.upstreamName === "tavily_keyless_search");
    assert.ok(searchBinding);
    const out = await searchBinding.call({ query: "keyless check", limit: 3 }) as {
      structuredContent: {
        provider: string;
        keySlot: string;
        route: { provider: string; tool: string };
        data: { items: Array<{ title: string }> };
      };
    };
    assert.equal(out.structuredContent.provider, "tavily_keyless");
    assert.equal(out.structuredContent.keySlot, "none");
    assert.deepEqual(out.structuredContent.route, {
      provider: "tavily_keyless",
      tool: "tavily_keyless_search",
      upstreamTool: "tavily_keyless_search",
    });
    assert.equal(out.structuredContent.data.items[0]?.title, "Keyless Doc");
    assert.equal(rotation.status("tavily_keyless", []).keyCount, 0);
  } finally {
    globalThis.fetch = originalFetch;
    rotation.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TavilyKeylessAdapter rejects blank queries, preserves proxy prefix, and classifies long 403 unsupported URL responses as non-terminal TargetPageError", async () => {
  const adapter = new TavilyKeylessAdapter();
  await assert.rejects(
    adapter.call("tavily_keyless_search", { query: "   " }, "", keylessConfig()),
    InvalidRequestError,
  );

  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  let capturedAuth: string | null = null;
  globalThis.fetch = async (input, init) => {
    capturedUrl = String(input);
    capturedAuth = new Headers(init?.headers).get("Authorization");
    if (capturedUrl.endsWith("/extract")) {
      return new Response(
        JSON.stringify({ padding: "x".repeat(600), detail: { error: "URL is not supported" } }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      );
    }
    return Response.json({ results: [{ title: "Proxy Hit", url: "https://example.com/p", content: "ok" }] });
  };
  try {
    const proxyCfg = keylessConfig("https://proxy.example/tavily/search");
    const res = await adapter.call("tavily_keyless_search", { query: "proxy check" }, "", proxyCfg) as {
      items: Array<{ title: string }>;
    };
    assert.equal(capturedUrl, "https://proxy.example/tavily/search");
    assert.equal(capturedAuth, null);
    assert.equal(res.items[0]?.title, "Proxy Hit");

    await assert.rejects(
      adapter.call("tavily_keyless_fetch", { url: "https://blocked.example/app" }, "", proxyCfg),
      (err: unknown) => err instanceof TargetPageError && !isTerminalPageError(err),
    );
    assert.equal(capturedUrl, "https://proxy.example/tavily/extract");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
