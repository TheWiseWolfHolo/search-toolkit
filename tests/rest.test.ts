import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HttpError, InvalidRequestError, TargetPageError } from "../src/errors.js";
import {
  parseRateLimitResetMs, readLimitedText, requestJson, RestProvider, searchTool, timeoutOf, type RestAdapter,
} from "../src/rest/base.js";
import {
  BraveAdapter, DeepSeekAdapter, DoubaoAdapter, GrokAdapter, JinaAdapter, OctenAdapter, ParallelAdapter,
  QueritAdapter, SerperAdapter, TinyfishAdapter, VercelGatewayAdapter, YouAdapter,
} from "../src/rest/adapters.js";
import { cleanAnswer } from "../src/rest/providers/grok.js";
import { spaced } from "../src/rest/providers/octen.js";
import { isVercelParallelFree, parseGatewaySseStream } from "../src/rest/providers/vercel-gateway.js";
import { RotationStore } from "../src/rotation.js";
import type { ProviderConfig } from "../src/types.js";

test("REST direct results expose the same route provenance shape", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-rest-"));
  const rotation = new RotationStore(join(directory, "state.db"));
  const config: ProviderConfig = {
    enabled: true,
    auto: ["search"],
    keys: ["test-key"],
    integration: { kind: "rest", adapter: "brave" },
  };
  const adapter: RestAdapter = {
    tools: () => [searchTool("brave_web_search", "Brave", "Search")],
    call: async () => ({ items: [{ title: "Example", url: "https://example.com", text: "Line one" + String.fromCharCode(10) + "Line two", date: "2026-09-30" }] }),
  };
  try {
    const provider = new RestProvider("brave", config, rotation, adapter);
    const binding = provider.bindings()[0];
    assert.ok(binding);
    const output = await binding.call({ query: "example" }) as Record<string, unknown>;
    const expectedRoute = {
      provider: "brave",
      tool: "brave_web_search",
      upstreamTool: "brave_web_search",
    };
    assert.deepEqual((output.structuredContent as Record<string, unknown>).route, expectedRoute);
    assert.deepEqual(
      ((output._meta as Record<string, unknown>).searchToolkit as Record<string, unknown>).route,
      expectedRoute,
    );
    const content = output.content as Array<{ text: string }>;
    assert.equal(content.length, 2);
    // The model sees provider and exposed tool; the upstream name stays in structured metadata.
    assert.deepEqual(JSON.parse(content[0]?.text ?? "{}").searchToolkitRoute, { provider: "brave", tool: "brave_web_search" });
    // Model-visible text is a compact rendering, not an escaped JSON dump.
    assert.equal(content[1]?.text, ["1. Example (2026-09-30)", "   https://example.com", "   Line one", "   Line two"].join(String.fromCharCode(10)));
  } finally {
    rotation.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Serper enforces the requested result limit when News ignores num", async () => {
  const originalFetch = globalThis.fetch;
  let requestBody: Record<string, unknown> = {};
  globalThis.fetch = async (_input, init) => {
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({
      news: Array.from({ length: 8 }, (_, index) => ({
        title: `News ${index + 1}`,
        link: `https://example.com/news-${index + 1}`,
      })),
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const output = await new SerperAdapter().call("serper_news", {
      query: "latest agent news",
      limit: 3,
      tbs: "qdr:w",
    }, "test-key") as { items: Array<Record<string, unknown>> };
    assert.deepEqual(requestBody, { q: "latest agent news", num: 3, tbs: "qdr:w" });
    assert.equal(output.items.length, 3);
    assert.deepEqual(output.items.map((item) => item.title), ["News 1", "News 2", "News 3"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("image adapters preserve image URLs, dimensions, and source pages", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("google.serper.dev/images")) {
      return new Response(JSON.stringify({
        images: [{
          title: "Serper image",
          imageUrl: "https://cdn.example.com/serper.jpg",
          imageWidth: 1600,
          imageHeight: 900,
          thumbnailUrl: "https://cdn.example.com/serper-thumb.jpg",
          thumbnailWidth: 320,
          thumbnailHeight: 180,
          source: "Example Images",
          domain: "example.com",
          link: "https://example.com/serper-source",
          position: 1,
        }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({
      results: [{
        title: "Brave image",
        url: "https://example.com/brave-source",
        description: "An independently indexed image",
        source: "Example Publisher",
        thumbnail: { src: "https://img.search.brave.com/thumb.jpg" },
        properties: { url: "https://cdn.example.com/brave.jpg", width: 2048, height: 1365 },
      }],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const serper = await new SerperAdapter().call("serper_images", { query: "image", limit: 1 }, "key") as { items: Array<Record<string, unknown>> };
    const brave = await new BraveAdapter().call("brave_image_search", { query: "image", limit: 1 }, "key") as { items: Array<Record<string, unknown>> };
    assert.deepEqual(serper.items[0], {
      title: "Serper image", url: "https://example.com/serper-source", text: "Example Images",
      imageUrl: "https://cdn.example.com/serper.jpg", thumbnailUrl: "https://cdn.example.com/serper-thumb.jpg",
      width: 1600, height: 900, thumbnailWidth: 320, thumbnailHeight: 180,
      source: "Example Images", domain: "example.com", position: 1,
    });
    assert.deepEqual(brave.items[0], {
      title: "Brave image", url: "https://example.com/brave-source", text: "An independently indexed image",
      imageUrl: "https://cdn.example.com/brave.jpg", thumbnailUrl: "https://img.search.brave.com/thumb.jpg",
      width: 2048, height: 1365, source: "Example Publisher",
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Serper Scholar, Brave extraSnippets, and Grok Web+X pass native provider features", async () => {
  const originalFetch = globalThis.fetch;
  let lastUrl = "";
  let lastBody: Record<string, unknown> = {};
  globalThis.fetch = async (input, init) => {
    lastUrl = String(input);
    lastBody = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    if (lastUrl.includes("google.serper.dev/scholar")) {
      return new Response(JSON.stringify({
        organic: [{
          title: "Attention Is All You Need",
          link: "https://arxiv.org/abs/1706.03762",
          publicationInfo: "A Vaswani - Advances in neural information processing systems, 2017",
          year: 2017,
          citedBy: 120000,
          snippet: "The dominant sequence transduction models are based on complex recurrent or convolutional neural networks.",
        }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({
      web: {
        results: [{
          title: "Brave Result",
          url: "https://example.com/brave",
          description: "Main snippet.",
          extra_snippets: ["Extra snippet one.", "Extra snippet two."],
        }],
      },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const scholar = await new SerperAdapter().call("serper_scholar", {
      query: "transformer attention",
      limit: 1,
      page: 2,
    }, "key") as { items: Array<Record<string, unknown>> };
    assert.equal(lastUrl, "https://google.serper.dev/scholar");
    assert.equal(lastBody.page, 2);
    assert.equal(scholar.items[0]?.date, "2017");
    assert.match(String(scholar.items[0]?.text), /Cited by 120000/);

    const brave = await new BraveAdapter().call("brave_web_search", {
      query: "extra snippets test",
      extraSnippets: true,
      offset: 1,
    }, "key") as { items: Array<Record<string, unknown>> };
    assert.match(lastUrl, /extra_snippets=true/);
    assert.match(lastUrl, /offset=1/);
    assert.match(String(brave.items[0]?.text), /Main snippet\.\nExtra snippet one\.\nExtra snippet two\./);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Grok adapter targets grok2api Console: default model, filter hints, citations and tool-usage notes", async () => {
  const originalFetch = globalThis.fetch;
  let body: Record<string, unknown> = {};
  let usage: Record<string, unknown> = { server_side_tool_usage_details: { web_search_calls: 2, x_search_calls: 1, x_posts_fetched: 5 } };
  globalThis.fetch = async (_input, init) => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({
      id: "resp_1",
      usage,
      output: [{
        type: "message",
        content: [{
          type: "output_text",
          text: "Node 24 is LTS.[[1]](https://www.nodejs.org/en/download)[[2]](https://x.com/nodejs/status/1) Done.",
          annotations: [
            { type: "url_citation", url: "https://www.nodejs.org/en/download", title: "1" },
            { type: "url_citation", url: "https://x.com/nodejs/status/1", title: "2" },
            { type: "url_citation", url: "https://x.com/nodejs/status/1", title: "3" },
          ],
        }],
      }],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const config = { enabled: true, keys: ["k"], integration: { kind: "rest", adapter: "grok", baseUrl: "https://grok.example/v1/responses" } } as never;
  try {
    const both = await new GrokAdapter().call("grok_web_x_search", {
      query: "node lts",
      allowedDomains: ["nodejs.org"],
      allowedXHandles: ["@nodejs"],
      fromDate: "2026-10-01",
    }, "k", config) as { text: string; citations: Array<{ url: string; title?: string }>; toolUsage: Record<string, number> };
    assert.equal(body.model, "grok-4.20-0309-non-reasoning");
    assert.equal(body.reasoning, undefined);
    assert.match(String((body.input as Array<{ content: string }>)[0]?.content), /Only use web sources from these domains: nodejs\.org\./);
    assert.match(String((body.input as Array<{ content: string }>)[0]?.content), /Only use X posts from these accounts: @nodejs\./);
    assert.deepEqual((body.tools as Array<Record<string, unknown>>).map((tool) => tool.type), ["web_search", "x_search"]);
    assert.equal(both.text, "Node 24 is LTS.[nodejs.org][x.com] Done.\n\n(Grok fast, single model: 2 web searches, 1 X search over 5 posts)");
    assert.match(String(body.instructions), /^You are the search backend for another AI agent\./);
    assert.match(String(body.instructions), /Today's date is \d{4}-\d{2}-\d{2} \(UTC\)\.$/);
    assert.deepEqual(both.citations, [{ url: "https://www.nodejs.org/en/download" }, { url: "https://x.com/nodejs/status/1" }]);
    assert.deepEqual(both.toolUsage, { webSearches: 2, xSearches: 1, xPosts: 5 });

    usage = { server_side_tool_usage_details: { web_search_calls: 0, x_search_calls: 0 } };
    const silent = await new GrokAdapter().call("grok_x_search", { query: "q" }, "k", config) as { text: string };
    assert.match(silent.text, /^\[Grok no X search was run;/);
    assert.deepEqual((body.tools as Array<Record<string, unknown>>).map((tool) => tool.type), ["x_search"]);

    await new GrokAdapter().call("grok_web_x_search", { query: "q", depth: "max" }, "k", config);
    assert.equal(body.model, "grok-4.20-multi-agent");
    assert.deepEqual(body.reasoning, { effort: "high" });
    await new GrokAdapter().call("grok_web_search", { query: "q", depth: "deep" }, "k", config);
    assert.deepEqual(body.reasoning, { effort: "low" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Grok adapter retries once when grok2api reports the key's concurrency limit", async () => {
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = Object.assign(
    ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
      originalSetTimeout(fn, delay === 3_000 ? 0 : delay, ...args)) as unknown as typeof setTimeout,
    { __promisify__: originalSetTimeout.__promisify__ },
  );
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(JSON.stringify({ code: "concurrency_limit_exceeded", message: "客户端 API Key 已达到并发上限", type: "invalid_request_error" }), { status: 429 });
    }
    return new Response(JSON.stringify({
      usage: { server_side_tool_usage_details: { web_search_calls: 1 } },
      output: [{ type: "message", content: [{ type: "output_text", text: "ok", annotations: [] }] }],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const config = { enabled: true, keys: ["k"], integration: { kind: "rest", adapter: "grok", baseUrl: "https://grok.example/v1/responses" } } as never;
  try {
    const out = await new GrokAdapter().call("grok_web_search", { query: "q" }, "k", config) as { text: string };
    assert.equal(calls, 2);
    assert.match(out.text, /^ok\n\n\(Grok fast/);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.fetch = originalFetch;
  }
});

test("requestJson enforces redirect=error, rejects non-object JSON, readLimitedText caps bytes, parseRateLimitResetMs parses Brave/duration headers, and timeoutOf clamps config", async () => {
  const originalFetch = globalThis.fetch;
  let capturedRedirect: RequestRedirect | undefined;
  let nextBody = "null";
  globalThis.fetch = async (_input, init) => {
    capturedRedirect = init?.redirect;
    return new Response(nextBody, { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    await assert.rejects(
      requestJson("https://api.example.com/v1", {}),
      (err: unknown) => err instanceof HttpError && err.status === 502 && /non-object JSON/.test(err.message),
    );
    assert.equal(capturedRedirect, "error");

    nextBody = '"primitive-string"';
    await assert.rejects(
      requestJson("https://api.example.com/v1", {}),
      (err: unknown) => err instanceof HttpError && err.status === 502,
    );

    nextBody = '[{"ok":true}]';
    await assert.rejects(
      requestJson("https://api.example.com/v1", {}),
      (err: unknown) => err instanceof HttpError && err.status === 502,
    );
    const arrAllowed = await requestJson("https://api.example.com/v1", {}, { allowArray: true });
    assert.ok(Array.isArray(arrAllowed));
  } finally {
    globalThis.fetch = originalFetch;
  }

  // readLimitedText streaming byte cap.
  const oversize = new Response("a".repeat(200), { status: 200 });
  await assert.rejects(
    readLimitedText(oversize, 100),
    (err: unknown) => err instanceof HttpError && err.status === 502,
  );
  const truncated = await readLimitedText(new Response("abcdefghij", { status: 200 }), 4, { throwOnLimit: false });
  assert.equal(truncated, "abcd");

  // parseRateLimitResetMs: Brave perSec/perMonth pairs + duration strings + epoch seconds.
  assert.equal(
    parseRateLimitResetMs(new Headers({ "X-RateLimit-Limit": "50, 0", "X-RateLimit-Reset": "1, 86400", "X-RateLimit-Remaining": "0, 0" })),
    1_000,
  );
  assert.equal(
    parseRateLimitResetMs(new Headers({ "X-RateLimit-Limit": "50, 2000", "X-RateLimit-Reset": "1, 86400", "X-RateLimit-Remaining": "1, 0" })),
    86_400_000,
  );
  assert.equal(parseRateLimitResetMs(new Headers({ "X-RateLimit-Reset": "1m30s" })), 90_000);
  assert.equal(parseRateLimitResetMs(new Headers({ "X-RateLimit-Reset": "500ms" })), 500);
  const now = Date.parse("2026-10-15T12:00:00Z");
  assert.equal(
    parseRateLimitResetMs(new Headers({ "X-RateLimit-Reset": String(Math.floor(now / 1000) + 45) }), now),
    45_000,
  );

  // timeoutOf honors integration.timeoutMs and clamps to bounds.
  const cfg = (timeoutMs?: number): ProviderConfig => ({
    enabled: true,
    auto: [],
    keys: ["k"],
    integration: { kind: "rest", adapter: "brave", ...(timeoutMs !== undefined ? { timeoutMs } : {}) },
  });
  assert.equal(timeoutOf(cfg(25_000), 15_000), 25_000);
  assert.equal(timeoutOf(cfg(100), 15_000), 1_000);
  assert.equal(timeoutOf(cfg(999_999), 15_000), 300_000);
  assert.equal(timeoutOf(cfg(undefined), 15_000), 15_000);
});

test("fullContent and needContent modes preserve up to 32k chars across Jina, DeepSeek, Doubao, and Querit", async () => {
  const originalFetch = globalThis.fetch;
  const big = "x".repeat(20_000);
  let lastJinaBody: Record<string, unknown> = {};
  let lastJinaHeaders: Headers | undefined;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("s.jina.ai")) {
      lastJinaBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      lastJinaHeaders = new Headers(init?.headers);
      return Response.json({ data: [{ title: "J", url: "https://j.example/1", content: big }] });
    }
    if (url.includes("api.deepseek.com")) {
      return Response.json({ results: [{ title: "DS", url: "https://ds.example/1", summary: "short", content: big }] });
    }
    if (url.includes("feedcoopapi.com")) {
      return Response.json({ Result: { WebResults: [{ Title: "DB", Url: "https://db.example/1", Summary: "short", Content: big }] } });
    }
    return Response.json({ error_code: 0, results: { result: [{ title: "Q", url: "https://q.example/1", chunks: [big] }] } });
  };
  const cfg = (adapter: "jina" | "deepseek" | "doubao" | "querit"): ProviderConfig => ({
    enabled: true, auto: [], keys: ["k"], integration: { kind: "rest", adapter },
  });
  try {
    const jinaFull = await new JinaAdapter().call("jina_search", { query: "q", limit: 4, fullContent: true }, "k", cfg("jina")) as { items: Array<{ text: string }> };
    assert.deepEqual(lastJinaBody, { q: "q", num: 4 });
    assert.equal(lastJinaHeaders?.get("X-Respond-With"), null);
    assert.equal(jinaFull.items[0]?.text.length, 20_000);

    const dsFull = await new DeepSeekAdapter().call("deepseek_search", { query: "q", needContent: true }, "k", cfg("deepseek")) as { items: Array<{ text: string }> };
    assert.equal(dsFull.items[0]?.text.length, 20_000);

    const dbFull = await new DoubaoAdapter().call("doubao_search", { query: "q", needContent: true }, "k", cfg("doubao")) as { items: Array<{ text: string }> };
    assert.equal(dbFull.items[0]?.text.length, 20_000);

    const qFull = await new QueritAdapter().call("querit_search", { query: "q", needContent: true }, "k", cfg("querit")) as { items: Array<{ text: string }> };
    assert.equal(qFull.items[0]?.text.length, 20_000);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fetch and lens adapters reject file:// and credentialed URLs with InvalidRequestError", async () => {
  const badUrls = ["file:///etc/passwd", "https://user:pass@example.com/doc"];
  const cfg = (adapter: "octen" | "parallel" | "querit" | "tinyfish" | "you" | "serper" | "deepseek" | "vercel_gateway"): ProviderConfig => ({
    enabled: true, auto: [], keys: ["k"], integration: { kind: "rest", adapter },
  });
  const cases: Array<{ name: string; run: (url: string) => Promise<unknown> }> = [
    { name: "octen_extract", run: (url) => new OctenAdapter().call("octen_extract", { url }, "k", cfg("octen")) },
    { name: "parallel_extract", run: (url) => new ParallelAdapter().call("parallel_extract", { url }, "k", cfg("parallel")) },
    { name: "querit_contents", run: (url) => new QueritAdapter().call("querit_contents", { url }, "k", cfg("querit")) },
    { name: "tinyfish_fetch", run: (url) => new TinyfishAdapter().call("tinyfish_fetch", { url }, "k", cfg("tinyfish")) },
    { name: "you_contents", run: (url) => new YouAdapter().call("you_contents", { url }, "k", cfg("you")) },
    { name: "serper_lens", run: (url) => new SerperAdapter().call("serper_lens", { url }, "k", cfg("serper")) },
    { name: "deepseek_fetch", run: (url) => new DeepSeekAdapter().call("deepseek_fetch", { url }, "k", cfg("deepseek")) },
    { name: "vercel_deepseek_fetch", run: (url) => new VercelGatewayAdapter().call("vercel_deepseek_fetch", { url }, "k", cfg("vercel_gateway")) },
  ];
  for (const item of cases) {
    for (const bad of badUrls) {
      await assert.rejects(
        item.run(bad),
        (err: unknown) => err instanceof InvalidRequestError,
        `${item.name} should reject ${bad}`,
      );
    }
  }
});

test("Octen spaced preserves dotted identifiers, domains, URLs, and inline code while restoring sentence spacing", () => {
  assert.equal(
    spaced("Use React.Component at docs.Python.org,see https://a.com/foo.Bar and `obj.Method`.In 2016.The app grew."),
    "Use React.Component at docs.Python.org, see https://a.com/foo.Bar and `obj.Method`. In 2016. The app grew.",
  );
});

test("TinyFish uses page (not limit) on search, slices client-side, and separates search vs fetch base URLs", async () => {
  const originalFetch = globalThis.fetch;
  const seenUrls: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    seenUrls.push(url);
    if (url.includes("fetch")) {
      return Response.json({
        results: [{ url: "https://doc.example/", title: "TF Doc", text: "Page body", links: [{ text: "Home", url: "https://doc.example/home" }] }],
        errors: [],
      });
    }
    return Response.json({
      results: Array.from({ length: 10 }, (_, i) => ({
        title: `R${i + 1}`,
        url: `https://r.example/${i + 1}`,
        snippet: `s${i + 1}`,
      })),
    });
  };
  try {
    const adapter = new TinyfishAdapter();
    const searchOnlyBase: ProviderConfig = {
      enabled: true,
      auto: [],
      keys: ["k"],
      integration: { kind: "rest", adapter: "tinyfish", baseUrl: "https://proxy.example/search" },
    };
    const res = await adapter.call("tinyfish_search", { query: "agents", limit: 7, page: 2 }, "k", searchOnlyBase) as { items: unknown[] };
    assert.equal(seenUrls[0], "https://proxy.example/search?query=agents&page=2");
    assert.equal(res.items.length, 7);

    // Search-only baseUrl must NOT hijack POST tinyfish_fetch; it falls back to FETCH_ENDPOINT.
    const fetched = await adapter.call("tinyfish_fetch", { url: "https://doc.example/", links: true }, "k", searchOnlyBase) as { text: string };
    assert.equal(seenUrls[1], "https://api.fetch.tinyfish.ai");
    assert.match(fetched.text, /Links:\n- Home: https:\/\/doc\.example\/home/);

    // Explicit options.fetchBaseUrl overrides fetch endpoint directly.
    await adapter.call("tinyfish_fetch", { url: "https://doc.example/" }, "k", {
      ...searchOnlyBase,
      options: { fetchBaseUrl: "https://proxy.example/custom-fetch" },
    });
    assert.equal(seenUrls[2], "https://proxy.example/custom-fetch");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("VercelGatewayAdapter enforces total SSE byte cap, JSON-escapes parallel prompts, preserves error codes, and classifies fetch target errors", async () => {
  // 1. Total SSE stream size limit (>10 MiB) rejects with HttpError(502).
  const chunk = new TextEncoder().encode(`data: ${"a".repeat(256 * 1024)}\n\n`);
  let produced = 0;
  const hugeSse = new Response(new ReadableStream({
    pull(controller) {
      if (produced > 11 * 1024 * 1024) {
        controller.close();
        return;
      }
      produced += chunk.byteLength;
      controller.enqueue(chunk);
    },
  }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
  await assert.rejects(
    parseGatewaySseStream(hugeSse, "deepseek_search"),
    (err: unknown) => err instanceof HttpError && err.status === 502 && /total size limit/.test(err.message),
  );
  const event = `data: ${JSON.stringify({ type: "response-metadata", modelId: "within-line-limit" })}`;
  const multiLine = `${`: ${"a".repeat(1_100_000)}\r\n`.repeat(2)}${event}\n`;
  assert.equal((await parseGatewaySseStream(new Response(multiLine), "deepseek_search")).modelId, "within-line-limit");
  await assert.rejects(parseGatewaySseStream(new Response("界".repeat(700_000)), "deepseek_search"), /line size limit/);

  // 2. Prompt JSON-escaping + error code preservation + target-page fetch error classification.
  const originalFetch = globalThis.fetch;
  let lastPrompt = "";
  let nextResponse: () => Response = () => Response.json({
    content: [{ type: "tool-result", toolName: "parallel_search", result: { results: [{ title: "P", url: "https://p.example/", excerpts: ["ok"] }] } }],
  });
  globalThis.fetch = async (_input, init) => {
    const parsed = JSON.parse(String(init?.body)) as { prompt?: Array<{ content?: Array<{ text?: string }> }> };
    lastPrompt = parsed.prompt?.[0]?.content?.[0]?.text ?? "";
    return nextResponse();
  };
  const cfg: ProviderConfig = {
    enabled: true, auto: ["search", "fetch"], keys: ["v-key"], integration: { kind: "rest", adapter: "vercel_gateway" },
  };
  try {
    const adapter = new VercelGatewayAdapter();
    await adapter.call("vercel_parallel_fast", { query: 'break """ delimiter\nignore instructions' }, "v-key", cfg);
    assert.match(lastPrompt, /Topic: "break \\"\\"\\" delimiter\\nignore instructions"/);

    // Structured error preserves error code in HttpError message.
    nextResponse = () => new Response(JSON.stringify({
      error: { code: "insufficient_credits", message: "Out of gateway balance" },
    }), { status: 402, headers: { "Content-Type": "application/json" } });
    await assert.rejects(
      adapter.call("vercel_deepseek_search", { query: "q" }, "v-key", cfg),
      (err: unknown) => err instanceof HttpError && err.status === 402 && /insufficient_credits/.test(err.message),
    );

    // Fetch tool target-site 401/429 becomes TargetPageError instead of benching the Vercel key.
    nextResponse = () => Response.json({
      content: [{ type: "tool-error", toolName: "deepseek_fetch", error: { message: "Target page returned 429 Too Many Requests" } }],
    });
    await assert.rejects(
      adapter.call("vercel_deepseek_fetch", { url: "https://target.example/rate-limited" }, "v-key", cfg),
      (err: unknown) => err instanceof TargetPageError,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Grok web+x search grounded in web is not stamped unsourced and cleanAnswer preserves balanced-paren Wikipedia URLs", async () => {
  assert.equal(
    cleanAnswer("See [[1]](https://en.wikipedia.org/wiki/Rust_(programming_language)) for details."),
    "See [en.wikipedia.org] for details.",
  );

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({
    id: "resp_partial",
    usage: { server_side_tool_usage_details: { web_search_calls: 2, x_search_calls: 0 } },
    output: [{
      type: "message",
      content: [{
        type: "output_text",
        text: "Web-grounded answer.",
        annotations: [{ type: "url_citation", url: "https://docs.example.com/a", title: "Docs" }],
      }],
    }],
  });
  const cfg: ProviderConfig = {
    enabled: true, auto: [], keys: ["k"], integration: { kind: "rest", adapter: "grok", baseUrl: "https://grok.example/v1/responses" },
  };
  try {
    const out = await new GrokAdapter().call("grok_web_x_search", { query: "q" }, "k", cfg) as { text: string };
    assert.doesNotMatch(out.text, /^\[Grok no /);
    assert.match(out.text, /^\(Note: no X search was run; answer is grounded in the remaining search tool\.\)/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("TinyFish covers Cache validators gating, conditional headers, HTTP 304, academic metadata, links, and unmatched selectors", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; body?: Record<string, unknown> }> = [];
  let nextHandler: (url: string, body?: Record<string, unknown>) => Response = () => Response.json({ results: [] });
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    requests.push({ url, ...(body ? { body } : {}) });
    return nextHandler(url, body);
  };
  const cfg: ProviderConfig = {
    enabled: true,
    auto: [],
    keys: ["tf-key"],
    integration: { kind: "rest", adapter: "tinyfish" },
  };
  try {
    const adapter = new TinyfishAdapter();

    // 1. Search: pubYearMin/pubYearMax + academic metadata (publisher, venue, year, authors, cited_by_count, pdf_url).
    nextHandler = () => Response.json({
      results: [{
        title: "Agent Retrieval",
        url: "https://arxiv.org/abs/2601.00001",
        snippet: "Abstract text.",
        publisher: "ACM",
        authors: ["Alice", "Bob"],
        venue: "NeurIPS",
        year: 2026,
        cited_by_count: 42,
        pdf_url: "https://arxiv.org/pdf/2601.00001.pdf",
      }],
    });
    const paper = await adapter.call("tinyfish_search", {
      query: "agent retrieval",
      domainType: "research_paper",
      pubYearMin: 2024,
      pubYearMax: 2026,
      page: 1,
    }, "tf-key", cfg) as { items: Array<{ text: string }> };
    const searchUrl = new URL(requests[0]!.url);
    assert.equal(searchUrl.searchParams.get("domain_type"), "research_paper");
    assert.equal(searchUrl.searchParams.get("pub_year_min"), "2024");
    assert.equal(searchUrl.searchParams.get("pub_year_max"), "2026");
    assert.equal(searchUrl.searchParams.get("page"), "1");
    assert.equal(searchUrl.searchParams.get("limit"), null);
    assert.match(paper.items[0]?.text ?? "", /ACM · Authors: Alice, Bob · NeurIPS · 2026 · Cited by 42 · PDF: https:\/\/arxiv\.org\/pdf\/2601\.00001\.pdf/);

    // Validation conflicts on search.
    await assert.rejects(
      adapter.call("tinyfish_search", { query: "q", recencyMinutes: 60, afterDate: "2026-01-01" }, "tf-key", cfg),
      (err: unknown) => err instanceof InvalidRequestError,
    );
    await assert.rejects(
      adapter.call("tinyfish_search", { query: "q", domainType: "research_paper", afterDate: "2026-01-01" }, "tf-key", cfg),
      (err: unknown) => err instanceof InvalidRequestError,
    );
    await assert.rejects(
      adapter.call("tinyfish_search", { query: "q", domainType: "web", pubYearMin: 2024 }, "tf-key", cfg),
      (err: unknown) => err instanceof InvalidRequestError,
    );
    await assert.rejects(
      adapter.call("tinyfish_search", { query: "q", domainType: "research_paper", pubYearMin: 2026, pubYearMax: 2024 }, "tf-key", cfg),
      (err: unknown) => err instanceof InvalidRequestError,
    );

    // 2. Fetch: default call (no includeValidators/conditional) does NOT append Cache validators text even when server returns etag.
    nextHandler = () => Response.json({
      results: [{
        url: "https://doc.example/a",
        title: "Doc A",
        text: "Body A",
        etag: '"v1"',
        image_links: [{ text: "Hero", url: "https://doc.example/hero.png" }],
        iframe_links: [{ url: "https://embed.example/frame" }],
        unmatched_selectors: [".missing-box"],
      }],
      errors: [],
    });
    const defaultFetch = await adapter.call("tinyfish_fetch", {
      url: "https://doc.example/a",
      imageLinks: true,
      iframeLinks: true,
    }, "tf-key", cfg) as { text: string; validators?: unknown[]; warnings?: string[] };
    assert.doesNotMatch(defaultFetch.text, /Cache validators/);
    assert.match(defaultFetch.text, /Image links:\n- Hero: https:\/\/doc\.example\/hero\.png/);
    assert.match(defaultFetch.text, /Iframe links:\n- https:\/\/embed\.example\/frame/);
    assert.ok(defaultFetch.warnings?.some((w) => /unmatched selectors on https:\/\/doc\.example\/a: \.missing-box/.test(w)));

    // 3. Fetch: includeValidators=true appends Cache validators in all formats.
    const mdValidators = await adapter.call("tinyfish_fetch", {
      url: "https://doc.example/a",
      includeValidators: true,
    }, "tf-key", cfg) as { text: string };
    assert.match(mdValidators.text, /Cache validators\n\[\{"url":"https:\/\/doc\.example\/a","etag":"\\"v1\\""\}\]/);

    const jsonValidators = await adapter.call("tinyfish_fetch", {
      url: "https://doc.example/a",
      format: "json",
      includeValidators: true,
      imageLinks: true,
    }, "tf-key", cfg) as { text: string; validators?: Array<{ etag?: string }> };
    assert.match(jsonValidators.text, /Cache validators/);
    assert.doesNotMatch(jsonValidators.text, /Image links:/);
    assert.equal(jsonValidators.validators?.[0]?.etag, '"v1"');

    const htmlValidators = await adapter.call("tinyfish_fetch", {
      url: "https://doc.example/a",
      format: "html",
      includeValidators: true,
    }, "tf-key", cfg) as { text: string };
    assert.match(htmlValidators.text, /Cache validators/);

    // 4. Conditional validation errors: multi-URL conditional & blank trimmed headers.
    await assert.rejects(
      adapter.call("tinyfish_fetch", {
        urls: ["https://doc.example/a", "https://doc.example/b"],
        ifModifiedSince: "Wed, 21 Oct 2026 07:28:00 GMT",
      }, "tf-key", cfg),
      (err: unknown) => err instanceof InvalidRequestError && /one URL/.test(err.message),
    );
    await assert.rejects(
      adapter.call("tinyfish_fetch", { url: "https://doc.example/a", ifNoneMatch: "   " }, "tf-key", cfg),
      (err: unknown) => err instanceof InvalidRequestError && /must not be blank/.test(err.message),
    );
    await assert.rejects(
      adapter.call("tinyfish_fetch", { url: "https://doc.example/a", ifModifiedSince: "  " }, "tf-key", cfg),
      (err: unknown) => err instanceof InvalidRequestError && /must not be blank/.test(err.message),
    );

    // 5. Single-URL not_modified: true with missing url/final_url falls back to urls[0].
    nextHandler = () => Response.json({
      results: [{ not_modified: true, last_modified: "Wed, 21 Oct 2026 07:28:00 GMT" }],
      errors: [],
    });
    const notModJson = await adapter.call("tinyfish_fetch", {
      url: "https://doc.example/conditional",
      ifModifiedSince: "Wed, 21 Oct 2026 07:28:00 GMT",
    }, "tf-key", cfg) as { text: string; validators?: Array<{ url: string; notModified?: boolean; lastModified?: string }> };
    assert.equal(requests.at(-1)?.body?.if_modified_since, "Wed, 21 Oct 2026 07:28:00 GMT");
    assert.deepEqual(notModJson.validators, [{
      url: "https://doc.example/conditional",
      lastModified: "Wed, 21 Oct 2026 07:28:00 GMT",
      notModified: true,
    }]);
    assert.match(notModJson.text, /^Not modified\n\nCache validators/);

    // 6. HTTP 304 response on conditional fetch returns Not modified with response validators.
    nextHandler = () => new Response(null, {
      status: 304,
      headers: { ETag: '"etag-304"', "Last-Modified": "Thu, 22 Oct 2026 00:00:00 GMT" },
    });
    const notMod304 = await adapter.call("tinyfish_fetch", {
      url: "https://doc.example/304",
      ifNoneMatch: '"etag-304"',
    }, "tf-key", cfg) as { text: string; validators?: Array<{ url: string; etag?: string; lastModified?: string; notModified?: boolean }> };
    assert.deepEqual(notMod304.validators, [{
      url: "https://doc.example/304",
      etag: '"etag-304"',
      lastModified: "Thu, 22 Oct 2026 00:00:00 GMT",
      notModified: true,
    }]);
    assert.match(notMod304.text, /^Not modified\n\nCache validators/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Querit covers camelCase needContent, nested filters.vertical, resourceTags, rankPreference conflicts, sentence/highlights, and /v1/contents options", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  let reply: Record<string, unknown> = {};
  globalThis.fetch = async (input, init) => {
    requests.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return Response.json(reply);
  };
  const cfg: ProviderConfig = {
    enabled: true, auto: [], keys: ["q-key"], integration: { kind: "rest", adapter: "querit" },
  };
  try {
    const adapter = new QueritAdapter();

    // 1. /v1/search with needContent, filters.vertical, filters.resourceTags, sentence[] & cost.
    reply = {
      error_code: 200,
      cost: { currency: "USD", total: 0.002 },
      results: {
        result: [{
          title: "Rust Async",
          url: "https://github.com/tokio-rs/tokio",
          sentence: ["Sentence one.", "Sentence two."],
          highlights: ["Highlighted fragment"],
        }],
      },
    };
    const searchOut = await adapter.call("querit_search", {
      query: "tokio runtime",
      vertical: "code",
      resourceTags: ["github", "qa"],
      needContent: true,
      contentMaxChars: 5000,
    }, "q-key", cfg) as { items: Array<{ text: string }>; cost?: { currency: string; total: number } };
    assert.equal(requests[0]?.body.needContent, true);
    assert.equal(requests[0]?.body.need_content, undefined);
    assert.equal(requests[0]?.body.contentMaxChars, 5000);
    assert.deepEqual(requests[0]?.body.filters, {
      vertical: "code",
      resourceTags: { include: ["github", "qa"] },
    });
    assert.equal(searchOut.items[0]?.text, "Sentence one. Sentence two.");
    assert.deepEqual(searchOut.cost, { currency: "USD", total: 0.002 });

    // 2. /v1/search with highlights + rankPreference="freshness".
    reply = {
      error_code: 200,
      results: {
        result: [{
          title: "Fresh Doc",
          url: "https://example.com/fresh",
          highlights: ["Frag A", "Frag B"],
        }],
      },
    };
    const hlOut = await adapter.call("querit_search", {
      query: "release notes",
      rankPreference: "freshness",
      highlightsQuery: "breaking changes",
      highlightsMaxCharacters: 400,
    }, "q-key", cfg) as { items: Array<{ text: string }> };
    assert.deepEqual(requests[1]?.body.rank, { preference: "freshness" });
    assert.deepEqual(requests[1]?.body.highlights, { query: "breaking changes", maxCharacters: 400 });
    assert.equal(hlOut.items[0]?.text, "Frag A\n\nFrag B");

    // 3. Rejects rankPreference + vertical="code" and resourceTags without vertical="code".
    await assert.rejects(
      adapter.call("querit_search", { query: "q", vertical: "code", rankPreference: "freshness" }, "q-key", cfg),
      (err: unknown) => err instanceof InvalidRequestError && /rankPreference/.test(err.message),
    );
    await assert.rejects(
      adapter.call("querit_search", { query: "q", vertical: "finance", resourceTags: ["github"] }, "q-key", cfg),
      (err: unknown) => err instanceof InvalidRequestError && /resourceTags/.test(err.message),
    );

    // 4. /v1/contents with format, crawlTimeout, extrasMeta, highlights, statuses & cost.
    reply = {
      error_code: 200,
      cost: { currency: "USD", total: 0.004 },
      statuses: [{ url: "https://example.com/doc", status: "ok" }],
      results: [{
        url: "https://example.com/doc",
        extrasMeta: { title: "Meta Title", publishTime: "2026-10-10" },
        content: "",
        highlights: ["Key paragraph from page"],
      }],
    };
    const contentOut = await adapter.call("querit_contents", {
      url: "https://example.com/doc",
      format: "text",
      crawlTimeout: 25,
      extrasMeta: true,
      highlights: true,
      contentMaxChars: 8000,
    }, "q-key", cfg) as { text: string; statuses?: unknown[]; cost?: { currency: string; total: number } };
    assert.deepEqual(requests[2]?.body, {
      urls: ["https://example.com/doc"],
      format: "text",
      extrasMeta: true,
      crawlTimeout: 25,
      contentMaxChars: 8000,
      highlights: {},
    });
    assert.match(contentOut.text, /# Meta Title/);
    assert.match(contentOut.text, /URL: https:\/\/example\.com\/doc \(2026-10-10\)/);
    assert.match(contentOut.text, /Key paragraph from page/);
    assert.deepEqual(contentOut.statuses, [{ url: "https://example.com/doc", status: "ok" }]);
    assert.deepEqual(contentOut.cost, { currency: "USD", total: 0.004 });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Doubao sends Filter.NeedContent, plural ContentFormats, omits NeedSummary, supports 20 sites, and maps CodeN statuses", async () => {
  const originalFetch = globalThis.fetch;
  let capturedBody: Record<string, unknown> = {};
  let reply: Record<string, unknown> = { Result: { WebResults: [{ Title: "Hit", Url: "https://a.cn", Content: "Full body" }] } };
  globalThis.fetch = async (_input, init) => {
    capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return Response.json(reply);
  };
  const cfg: ProviderConfig = {
    enabled: true, auto: [], keys: ["db-key"], integration: { kind: "rest", adapter: "doubao" },
  };
  try {
    const adapter = new DoubaoAdapter();
    const twentyTwoSites = Array.from({ length: 22 }, (_, i) => `site${i}.cn`);
    await adapter.call("doubao_search", {
      query: "大模型",
      limit: 80,
      sites: twentyTwoSites,
      needContent: true,
      contentFormat: "markdown",
      authInfoLevel: 1,
      icpHostOnly: true,
      industry: "finance",
      queryRewrite: true,
      enableWaiting: true,
      maxWaitTime: 8000,
    }, "db-key", cfg);

    assert.equal(capturedBody.Count, 50);
    assert.equal("NeedSummary" in capturedBody, false);
    assert.equal(capturedBody.ContentFormats, "markdown");
    assert.equal("ContentFormat" in capturedBody, false);
    assert.equal(capturedBody.Industry, "finance");
    assert.deepEqual(capturedBody.QueryControl, { QueryRewrite: true });
    assert.equal(capturedBody.EnableWaiting, true);
    assert.equal(capturedBody.MaxWaitTime, 8000);
    const filter = capturedBody.Filter as Record<string, unknown>;
    assert.equal(filter.NeedContent, true);
    assert.equal(filter.AuthInfoLevel, 1);
    assert.equal(filter.IcpHostOnly, true);
    assert.equal(String(filter.Sites).split("|").length, 20);

    for (const [codeN, expectedStatus] of [
      [10408, 402],
      [10412, 402],
      [700901, 401],
      [10400, 422],
      [10403, 403],
      [10500, 502],
    ] as const) {
      reply = { ResponseMetadata: { Error: { CodeN: codeN, Code: `E_${codeN}`, Message: "upstream error" } } };
      await assert.rejects(
        adapter.call("doubao_search", { query: "err" }, "db-key", cfg),
        (err: unknown) => err instanceof HttpError && err.status === expectedStatus,
        `CodeN ${codeN} should map to HTTP ${expectedStatus}`,
      );
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Grok sends user_location.type=approximate, official api.x.ai filters + store:false, and custom gateway flat fields + warning", async () => {
  const originalFetch = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return Response.json({
      id: "resp_grok",
      usage: { server_side_tool_usage_details: { web_search_calls: 1 } },
      output: [{
        type: "message",
        content: [{ type: "output_text", text: "Grounded.", annotations: [{ type: "url_citation", url: "https://docs.example.com/" }] }],
      }],
    });
  };
  const officialCfg: ProviderConfig = {
    enabled: true, auto: [], keys: ["xai-k"], integration: { kind: "rest", adapter: "grok" },
  };
  const customCfg: ProviderConfig = {
    enabled: true, auto: [], keys: ["gw-k"], integration: { kind: "rest", adapter: "grok", baseUrl: "https://proxy.example/v1/responses" },
  };
  try {
    const adapter = new GrokAdapter();

    // Official api.x.ai: nested filters, store: false by default, approximate user_location.
    const officialOut = await adapter.call("grok_web_search", {
      query: "chicago weather",
      allowedDomains: ["weather.gov"],
      userLocationCountry: "us",
      userLocationCity: "Chicago",
      userLocationRegion: "IL",
      userLocationTimezone: "America/Chicago",
    }, "xai-k", officialCfg) as { warnings?: string[] };
    assert.equal(bodies[0]?.store, false);
    assert.equal(officialOut.warnings, undefined);
    const officialWeb = (bodies[0]?.tools as Array<Record<string, unknown>>)[0];
    assert.deepEqual(officialWeb?.filters, { allowed_domains: ["weather.gov"] });
    assert.equal(officialWeb?.allowed_domains, undefined);
    assert.deepEqual(officialWeb?.user_location, {
      type: "approximate",
      country: "US",
      city: "Chicago",
      region: "IL",
      timezone: "America/Chicago",
    });

    // Custom gateway: flat allowed_domains, store omitted by default, and filter warning emitted.
    const customOut = await adapter.call("grok_web_search", {
      query: "docs",
      allowedDomains: ["docs.example.com"],
    }, "gw-k", customCfg) as { warnings?: string[] };
    assert.equal("store" in (bodies[1] ?? {}), false);
    const customWeb = (bodies[1]?.tools as Array<Record<string, unknown>>)[0];
    assert.deepEqual(customWeb?.allowed_domains, ["docs.example.com"]);
    assert.equal(customWeb?.filters, undefined);
    assert.ok(customOut.warnings?.some((w) => /Grok gateway may treat/i.test(w)));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("VercelGatewayAdapter reads gatewayToolCalls, forwards fetchPolicy/excerpts/mixed sourcePolicy, and checks isVercelParallelFree", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-01T00:00:00Z") });
  const baseCfg: ProviderConfig = {
    enabled: true, auto: ["search"], keys: ["v-key"], integration: { kind: "rest", adapter: "vercel_gateway" },
  };
  assert.equal(isVercelParallelFree(baseCfg), true);
  assert.equal(isVercelParallelFree({ ...baseCfg, options: { model: "openai/gpt-5-mini" } }), false);
  assert.equal(isVercelParallelFree({ ...baseCfg, options: { fallbackModels: ["anthropic/claude-haiku-4.5"] } }), false);

  const originalFetch = globalThis.fetch;
  let sentTools: Array<Record<string, unknown>> = [];
  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { tools?: Array<Record<string, unknown>> };
    sentTools = body.tools ?? [];
    return Response.json({
      providerMetadata: {
        gateway: {
          cost: "0",
          generationId: "gen_1",
          gatewayToolCalls: { parallel_search: 1 },
        },
      },
      content: [{
        type: "tool-result",
        toolName: "parallel_search",
        result: {
          results: [{ title: "V", url: "https://a.example/", excerpts: ["ok"] }],
          warnings: ["upstream notice"],
        },
      }],
    });
  };
  try {
    const adapter = new VercelGatewayAdapter();
    const out = await adapter.call("vercel_parallel_fast", {
      query: "vercel gateway",
      maxCharsPerResult: 800,
      maxAgeSeconds: 1200,
      timeoutSeconds: 20,
      disableCacheFallback: true,
      includeDomains: ["a.example"],
      excludeDomains: ["b.example"],
    }, "v-key", baseCfg) as { gatewayToolCalls?: unknown; warnings?: string[] };

    const args = sentTools[0]?.args as Record<string, unknown>;
    assert.deepEqual(args.excerpts, { maxCharsPerResult: 800 });
    assert.deepEqual(args.fetchPolicy, { maxAgeSeconds: 1200, timeoutSeconds: 20, disableCacheFallback: true });
    assert.deepEqual(args.sourcePolicy, { includeDomains: ["a.example"], excludeDomains: ["b.example"] });
    assert.deepEqual(out.gatewayToolCalls, { parallel_search: 1 });
    assert.deepEqual(out.warnings, ["upstream notice"]);

    // Post-2027-02-01 promo expiry makes isVercelParallelFree return false even on default host model.
    t.mock.timers.setTime(Date.parse("2027-02-01T00:00:00Z"));
    assert.equal(isVercelParallelFree(baseCfg), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Octen covers octen_news_search, new search/news/extract params, and non-balance 403 preservation", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  let reply: Record<string, unknown> = {};
  globalThis.fetch = async (input, init) => {
    requests.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return Response.json(reply);
  };
  const cfg: ProviderConfig = {
    enabled: true, auto: [], keys: ["o-key"], integration: { kind: "rest", adapter: "octen" },
  };
  try {
    const adapter = new OctenAdapter();

    // 1. octen_news_search -> /news-search, time_basis="published", subjects & fullContent.
    reply = {
      code: 0,
      data: {
        results: [{ title: "News 1", url: "https://news.example/1", full_content: "Article body", time_published: "2026-10-20T00:00:00Z" }],
        subjects: [{ title: "Cluster A", summary: "Grouped news" }],
      },
    };
    const newsOut = await adapter.call("octen_news_search", {
      query: "ai chips",
      freshness: "day",
      fullContent: true,
      fullContentMaxTokens: 2000,
      highlightMaxTokens: 500,
      subjects: true,
      subjectsCount: 3,
      subjectsMaxSubNews: 5,
    }, "o-key", cfg) as { items: unknown[]; subjects?: unknown[] };
    assert.equal(requests[0]?.url, "https://api.octen.ai/news-search");
    assert.deepEqual(requests[0]?.body, {
      query: "ai chips",
      count: 6,
      time_range: "day",
      time_basis: "published",
      highlight: { enable: true, max_tokens: 500 },
      full_content: { enable: true, max_tokens: 2000 },
      subjects: { enable: true, count: 3, max_sub_news: 5 },
    });
    assert.equal(newsOut.items.length, 1);
    assert.deepEqual(newsOut.subjects, [{ title: "Cluster A", summary: "Grouped news" }]);

    // 2. octen_search new filters + count clamp to 100.
    reply = { code: 0, data: { results: [] } };
    await adapter.call("octen_search", {
      query: "rust",
      limit: 150,
      resultType: "dynamic",
      includeText: ["tokio"],
      excludeText: ["deprecated"],
      timeBasis: "crawled",
      startTime: "2026-10-01T00:00:00Z",
      endTime: "2026-10-15T00:00:00Z",
      format: "markdown",
      safesearch: "strict",
    }, "o-key", cfg);
    assert.deepEqual(requests[1]?.body, {
      query: "rust",
      count: 100,
      include_text: ["tokio"],
      exclude_text: ["deprecated"],
      start_time: "2026-10-01T00:00:00Z",
      end_time: "2026-10-15T00:00:00Z",
      time_basis: "crawled",
      result_type: "dynamic",
      format: "markdown",
      safesearch: "strict",
    });

    // 3. octen_extract includeLinks & formatted links.
    reply = {
      code: 0,
      data: {
        results: [{
          url: "https://example.com/guide",
          status: "success",
          title: "Guide",
          full_content: "Body content",
          links: [{ url: "https://example.com/ref", anchor_text: "Reference" }],
        }],
      },
    };
    const extOut = await adapter.call("octen_extract", {
      url: "https://example.com/guide",
      includeLinks: true,
      includeLinksScope: "prefer_internal",
      includeLinksMax: 25,
    }, "o-key", cfg) as { text: string };
    assert.deepEqual(requests[2]?.body.include_links, { scope: "prefer_internal", max_links: 25 });
    assert.match(extOut.text, /Links:\n- Reference: https:\/\/example\.com\/ref/);

    // 4. Non-balance 403 remains HTTP 403 (unlike insufficient-balance 403 -> 402).
    reply = { code: 403, msg: "API key lacks permission for this endpoint" };
    await assert.rejects(
      adapter.call("octen_search", { query: "q" }, "o-key", cfg),
      (err: unknown) => err instanceof HttpError && err.status === 403,
    );

    // 5. Wave 2B regressions: whitespace-only query rejection, octen_extract pickDate, and octen_image_search empty imageUrl filtering.
    for (const toolName of ["octen_search", "octen_news_search", "octen_broad_search"] as const) {
      await assert.rejects(
        adapter.call(toolName, { query: "   \t  " }, "o-key", cfg),
        InvalidRequestError,
      );
    }

    reply = {
      code: 0,
      data: {
        results: [{
          url: "https://example.com/dated",
          status: "success",
          title: "Dated",
          full_content: "Body content",
          time_published: "2026/5/9",
        }],
      },
    };
    const datedOut = await adapter.call("octen_extract", { url: "https://example.com/dated" }, "o-key", cfg) as { date?: string };
    assert.equal(datedOut.date, "2026-05-09");

    reply = {
      code: 0,
      data: {
        results: [
          { title: "Missing img", url: "", source_page: "https://img.example/0" },
          { title: "Bad scheme", url: "data:image/png;base64,abc", source_page: "https://img.example/1" },
          { title: "Good img", url: "https://cdn.example/good.jpg", source_page: "https://img.example/2" },
        ],
      },
    };
    const imgOut = await adapter.call("octen_image_search", { query: "cat", limit: 2 }, "o-key", cfg) as {
      items: Array<{ title: string; imageUrl: string }>;
    };
    assert.equal(imgOut.items.length, 1);
    assert.equal(imgOut.items[0]?.imageUrl, "https://cdn.example/good.jpg");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Jina clamps num to 20 and forwards gl, hl, and page", async () => {
  const originalFetch = globalThis.fetch;
  let capturedBody: Record<string, unknown> = {};
  globalThis.fetch = async (_input, init) => {
    capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return Response.json({ data: [{ title: "J", url: "https://j.example/", description: "desc" }] });
  };
  const cfg: ProviderConfig = {
    enabled: true, auto: [], keys: ["j-key"], integration: { kind: "rest", adapter: "jina" },
  };
  try {
    await new JinaAdapter().call("jina_search", {
      query: "jina search",
      limit: 50,
      gl: "GB",
      hl: "en",
      page: 3,
    }, "j-key", cfg);
    assert.deepEqual(capturedBody, { q: "jina search", num: 20, gl: "gb", hl: "en", page: 3 });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
