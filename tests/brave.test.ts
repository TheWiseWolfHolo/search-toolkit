import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { classifyFailure, HttpError, InvalidRequestError } from "../src/errors.js";
import { BraveAdapter } from "../src/rest/adapters.js";
import { parseRateLimitResetMs, RestProvider } from "../src/rest/base.js";
import { cleanHighlightText } from "../src/rest/normalize.js";
import { RotationStore } from "../src/rotation.js";
import { SearchToolkit } from "../src/toolkit.js";

test("Brave exposes Web, News, Images, LLM Context, Videos, and Answer as distinct tools", () => {
  const tools = new BraveAdapter().tools();
  assert.deepEqual(tools.map((tool) => tool.name), [
    "brave_web_search",
    "brave_news_search",
    "brave_image_search",
    "brave_llm_context",
    "brave_video_search",
    "brave_answer",
  ]);
  const context = tools[3];
  assert.ok(context);
  const schema = context.inputSchema as { properties?: Record<string, Record<string, unknown>> };
  assert.equal(schema.properties?.maximumNumberOfTokens?.minimum, 1024);
  assert.equal(schema.properties?.maximumNumberOfTokens?.maximum, 32768);
  assert.equal(schema.properties?.maximumNumberOfTokens?.default, 8192);
  assert.equal(schema.properties?.query?.maxLength, 600);
  assert.deepEqual(schema.properties?.contextThresholdMode?.enum, ["disabled", "strict", "balanced", "lenient"]);
  assert.equal(context.annotations?.readOnlyHint, true);
});

test("Brave LLM Context uses the official POST contract", async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  let capturedInit: RequestInit | undefined;
  globalThis.fetch = async (input, init) => {
    capturedUrl = String(input);
    capturedInit = init;
    return new Response(JSON.stringify({
      grounding: {
        generic: [{
          url: "https://example.com/docs",
          title: "Example",
          snippets: ["Relevant context"],
        }],
        map: [],
      },
      sources: {
        "https://example.com/docs": { title: "Example", hostname: "example.com", age: [] },
      },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const output = await new BraveAdapter().call("brave_llm_context", {
      query: "How should agents ground technical answers?",
      country: "US",
      searchLang: "en",
      count: 12,
      maximumNumberOfUrls: 6,
      maximumNumberOfSnippets: 24,
      contextThresholdMode: "strict",
      maximumNumberOfTokensPerUrl: 1024,
      maximumNumberOfSnippetsPerUrl: 8,
      goggles: ["https://example.com/goggle"],
      freshness: "pw",
      safesearch: "moderate",
      spellcheck: false,
      enableLocal: false,
      enableSourceMetadata: true,
      includeFetchMetadata: true,
      locationCity: "Singapore",
      locationCountry: "SG",
    }, "test-key") as Record<string, unknown>;

    assert.equal(capturedUrl, "https://api.search.brave.com/res/v1/llm/context");
    assert.equal(capturedInit?.method, "POST");
    const headers = new Headers(capturedInit?.headers);
    assert.equal(headers.get("X-Subscription-Token"), "test-key");
    assert.equal(headers.get("X-Loc-City"), "Singapore");
    assert.equal(headers.get("X-Loc-Country"), "SG");
    assert.deepEqual(JSON.parse(String(capturedInit?.body)), {
      q: "How should agents ground technical answers?",
      country: "US",
      search_lang: "en",
      count: 12,
      maximum_number_of_urls: 6,
      maximum_number_of_tokens: 8192,
      context_threshold_mode: "strict",
      maximum_number_of_tokens_per_url: 1024,
      goggles: ["https://example.com/goggle"],
      freshness: "pw",
      safesearch: "moderate",
      spellcheck: false,
      enable_local: false,
      enable_source_metadata: true,
      include_fetch_metadata: true,
    });
    assert.equal(((output.grounding as Record<string, unknown>).generic as unknown[]).length, 1);
    assert.ok(output.sources);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("search_auto context mode routes to Brave LLM Context", async () => {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-brave-auto-"));
  const configPath = join(directory, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    statePath: join(directory, "state.db"),
    providers: {
      brave: {
        enabled: true,
        automatic: true,
        keys: ["test-key"],
        integration: { kind: "rest", adapter: "brave" },
      },
    },
  }));
  const originalFetch = globalThis.fetch;
  let requestBody: Record<string, unknown> = {};
  globalThis.fetch = async (_input, init) => {
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({ grounding: { generic: [], map: [] }, sources: {} }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const toolkit = new SearchToolkit(configPath);
  try {
    await toolkit.initialize();
    const auto = toolkit.listTools().find((tool) => tool.name === "search_auto");
    const mode = (auto?.inputSchema as { properties?: Record<string, { enum?: string[] }> }).properties?.mode;
    assert.ok(mode?.enum?.includes("context"));
    const tokenBudget = (auto?.inputSchema as { properties?: Record<string, Record<string, unknown>> }).properties?.maximumNumberOfTokens;
    assert.equal(tokenBudget?.default, undefined);
    const output = await toolkit.callTool("search_auto", {
      query: "ground this answer",
      mode: "context",
      limit: 4,
    }) as Record<string, unknown>;
    assert.equal(requestBody.q, "ground this answer");
    assert.equal(requestBody.count, 20);
    assert.equal(requestBody.maximum_number_of_tokens, 4096);
    assert.deepEqual((output.structuredContent as Record<string, unknown>).route, {
      provider: "brave",
      tool: "brave_llm_context",
      upstreamTool: "brave_llm_context",
    });
  } finally {
    await toolkit.close();
    globalThis.fetch = originalFetch;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Brave malformed numeric HTML entities do not throw RangeError and web search uppercases country and slices to limit", async () => {
  assert.doesNotThrow(() => cleanHighlightText("Bad &#9999999; &#x110000; &#xD800; and good &#65; &#x42;"));
  assert.equal(cleanHighlightText("Good &#65;&#x42; and bad &#9999999;"), "Good AB and bad &#9999999;");

  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  globalThis.fetch = async (input) => {
    capturedUrl = String(input);
    return new Response(JSON.stringify({
      web: {
        results: [
          { title: "One &#9999999;", url: "https://a.example/1", description: "Entity &#x110000; ok" },
          { title: "Two", url: "https://a.example/2", description: "second" },
          { title: "Three", url: "https://a.example/3", description: "third" },
        ],
      },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const out = await new BraveAdapter().call("brave_web_search", {
      query: "entities",
      country: "sg",
      limit: 2,
    }, "test-key") as { items: Array<{ title: string; text: string }> };
    assert.match(capturedUrl, /country=SG/);
    assert.equal(out.items.length, 2);
    assert.equal(out.items[0]?.title, "One &#9999999;");
    assert.equal(out.items[0]?.text, "Entity &#x110000; ok");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Brave captures passive monthly X-RateLimit-Remaining quota via RestProvider and rejects missing LLM Context grounding with 502", async () => {
  const originalFetch = globalThis.fetch;
  const dir = mkdtempSync(join(tmpdir(), "search-toolkit-brave-quota-"));
  const rotation = new RotationStore(join(dir, "state.db"));
  const config = {
    enabled: true,
    auto: ["search"] as Array<"search">,
    keys: ["brave-key-123456"],
    integration: { kind: "rest" as const, adapter: "brave" as const },
  };
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("/llm/context")) {
      return new Response(JSON.stringify({ sources: {} }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({
      web: { results: [{ title: "Hit", url: "https://hit.example/", description: "ok" }] },
    }), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "X-RateLimit-Remaining": "1, 1450",
        "X-RateLimit-Limit": "1, 2000",
      },
    });
  };
  try {
    const provider = new RestProvider("brave", config, rotation, new BraveAdapter());
    const web = provider.bindings().find((b) => b.upstreamName === "brave_web_search");
    const llm = provider.bindings().find((b) => b.upstreamName === "brave_llm_context");
    assert.ok(web && llm);
    await web.call({ query: "quota test" });
    const status = rotation.status("brave", config.keys).keys[0]?.status;
    const monthly = status?.monthlyRequests as { limit: number; remaining: number };
    assert.equal(monthly.limit, 2000);
    assert.equal(monthly.remaining, 1450);
    assert.equal(status?.quota_remaining, undefined);

    await assert.rejects(
      llm.call({ query: "missing grounding" }),
      (err: unknown) => err instanceof HttpError && err.status === 502 && /no grounding payload/.test(err.message),
    );
  } finally {
    globalThis.fetch = originalFetch;
    rotation.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Brave recordMonthlyRequestQuota swallows DB write errors on live HTTP 200 and parseRateLimitResetMs handles missing X-RateLimit-Limit", async () => {
  // Missing X-RateLimit-Limit must not hide an exhausted monthly window (only explicit 0 limit means unlimited).
  const missingLimit = new Headers({
    "X-RateLimit-Remaining": "1, 0",
    "X-RateLimit-Reset": "1, 86400",
  });
  assert.equal(parseRateLimitResetMs(missingLimit), 86_400_000);

  // Explicit 0 limit window is unlimited and skipped in favor of bounded exhausted window.
  const explicitZeroLimit = new Headers({
    "X-RateLimit-Limit": "1, 0",
    "X-RateLimit-Remaining": "0, 0",
    "X-RateLimit-Reset": "2, 99999",
  });
  assert.equal(parseRateLimitResetMs(explicitZeroLimit), 2_000);

  // Failing recordMonthlyRequestQuota must not abort a live HTTP 200 Brave search response.
  const originalFetch = globalThis.fetch;
  const dir = mkdtempSync(join(tmpdir(), "search-toolkit-brave-db-err-"));
  const rotation = new RotationStore(join(dir, "state.db"));
  const originalRecordMonthly = rotation.recordMonthlyRequestQuota.bind(rotation);
  rotation.recordMonthlyRequestQuota = () => {
    throw new Error("SQLITE_READONLY: database is read-only");
  };
  const config = {
    enabled: true,
    auto: ["search"] as Array<"search">,
    keys: ["brave-key-readonly-123"],
    integration: { kind: "rest" as const, adapter: "brave" as const },
  };
  globalThis.fetch = async () => new Response(JSON.stringify({
    web: { results: [{ title: "Resilient Hit", url: "https://resilient.example/", description: "still returned" }] },
  }), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "X-RateLimit-Remaining": "1, 900",
      "X-RateLimit-Limit": "1, 2000",
    },
  });
  try {
    const provider = new RestProvider("brave", config, rotation, new BraveAdapter());
    const web = provider.bindings().find((b) => b.upstreamName === "brave_web_search");
    assert.ok(web);
    const out = await web.call({ query: "db failure resilience" }) as {
      structuredContent: { data: { items: Array<{ title: string }> } };
    };
    assert.equal(out.structuredContent.data.items[0]?.title, "Resilient Hit");
  } finally {
    rotation.recordMonthlyRequestQuota = originalRecordMonthly;
    globalThis.fetch = originalFetch;
    rotation.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Brave SSE answer classifies chunk.error for key rotation and strips inline <citation> tags from prose", async () => {
  const originalFetch = globalThis.fetch;
  const dir = mkdtempSync(join(tmpdir(), "search-toolkit-brave-sse-"));
  const rotation = new RotationStore(join(dir, "state.db"));
  const config = {
    enabled: true,
    auto: ["search"] as Array<"search">,
    keys: ["brave-key-1-exhausted", "brave-key-2-healthy"],
    integration: { kind: "rest" as const, adapter: "brave" as const },
  };
  let attempt = 0;
  globalThis.fetch = async (_input, init) => {
    attempt += 1;
    const token = new Headers(init?.headers).get("X-Subscription-Token");
    if (token === "brave-key-1-exhausted") {
      const errSse = [
        `data: ${JSON.stringify({ error: { code: "QUOTA_LIMITED", message: "Monthly quota exceeded", status: 429 } })}`,
        "",
      ].join("\n\n");
      return new Response(errSse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }
    const okSse = [
      `data: ${JSON.stringify({ model: "brave", choices: [{ delta: { content: 'Rust 1.90 ships today <citation>{"url":"https://blog.rust-lang.org/1","title":"Rust Blog"}</citation> with faster builds.' } }] })}`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: ' See notes <citation>{"url":"https://releases.rs/1.90","title":"Notes"}</citation>.' } }] })}`,
      "data: [DONE]",
      "",
    ].join("\n\n");
    return new Response(okSse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  };
  try {
    const provider = new RestProvider("brave", config, rotation, new BraveAdapter());
    const answer = provider.bindings().find((b) => b.upstreamName === "brave_answer");
    assert.ok(answer);
    const out = await answer.call({ query: "Rust 1.90 release", enableCitations: true }) as {
      structuredContent: { data: { text: string; citations?: Array<{ url: string; title?: string }> } };
    };
    assert.equal(attempt, 2, "mid-stream SSE chunk.error must rotate to healthy key 2");
    assert.equal(rotation.status("brave", config.keys).keys[0]?.status.status, "exhausted");
    const data = out.structuredContent.data;
    assert.equal(data.text, "Rust 1.90 ships today with faster builds. See notes.");
    assert.equal(data.text.includes("<citation>"), false);
    assert.deepEqual(data.citations, [
      { url: "https://blog.rust-lang.org/1", title: "Rust Blog" },
      { url: "https://releases.rs/1.90", title: "Notes" },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    rotation.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Brave classifies monthly-exhausted 429 headers as 402 quota_exhausted and parses >500-char JSON error codes before truncation", async () => {
  const originalFetch = globalThis.fetch;
  let nextResponse: () => Response = () => new Response("", { status: 500 });
  globalThis.fetch = async () => nextResponse();
  const adapter = new BraveAdapter();
  try {
    // 1. 429 with monthly header limit > 0 && remaining === 0 (without QUOTA_LIMITED code) -> 402 quota_exhausted.
    nextResponse = () => new Response(JSON.stringify({ error: { message: "Rate limit exceeded" } }), {
      status: 429,
      headers: {
        "Content-Type": "application/json",
        "X-RateLimit-Limit": "1, 2000",
        "X-RateLimit-Remaining": "1, 0",
        "X-RateLimit-Reset": "1, 86400",
      },
    });
    await assert.rejects(
      adapter.call("brave_web_search", { query: "monthly cap" }, "k"),
      (err: unknown) => err instanceof HttpError && err.status === 402 && classifyFailure(err).kind === "quota_exhausted",
    );

    // 2. Per-second QPS 429 (monthly remaining > 0) remains transient 429 rate_limit.
    nextResponse = () => new Response(JSON.stringify({ error: { message: "Too fast" } }), {
      status: 429,
      headers: {
        "Content-Type": "application/json",
        "X-RateLimit-Limit": "1, 2000",
        "X-RateLimit-Remaining": "0, 1500",
        "X-RateLimit-Reset": "1, 86400",
      },
    });
    await assert.rejects(
      adapter.call("brave_web_search", { query: "qps limit" }, "k"),
      (err: unknown) => err instanceof HttpError && err.status === 429 && classifyFailure(err).kind === "rate_limit",
    );

    // 3. Long (>600 char) JSON error body with QUOTA_LIMITED / SUBSCRIPTION_TOKEN_INVALID past char 500.
    const padding = "x".repeat(600);
    nextResponse = () => new Response(JSON.stringify({ detail: padding, error: { code: "QUOTA_LIMITED", message: "Out of quota" } }), {
      status: 429,
      headers: { "Content-Type": "application/json" },
    });
    await assert.rejects(
      adapter.call("brave_web_search", { query: "long quota body" }, "k"),
      (err: unknown) => err instanceof HttpError && err.status === 402,
    );

    nextResponse = () => new Response(JSON.stringify({ detail: padding, error: { code: "SUBSCRIPTION_TOKEN_INVALID", message: "Bad key" } }), {
      status: 422,
      headers: { "Content-Type": "application/json" },
    });
    await assert.rejects(
      adapter.call("brave_web_search", { query: "long auth body" }, "k"),
      (err: unknown) => err instanceof HttpError && err.status === 401,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Brave extracts profile.long_name + infobox/faq, filters empty imageUrl, and rejects blank queries", async () => {
  const adapter = new BraveAdapter();
  for (const tool of ["brave_web_search", "brave_news_search", "brave_image_search", "brave_video_search", "brave_llm_context", "brave_answer"]) {
    await assert.rejects(
      adapter.call(tool, { query: "   \t\n  " }, "k"),
      InvalidRequestError,
      `${tool} must reject whitespace-only queries`,
    );
  }

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("/images/search")) {
      return Response.json({
        results: [
          { title: "Missing image", url: "https://a.example/page", properties: { url: "" }, thumbnail: { src: "https://thumb.example/1.jpg" } },
          { title: "Valid image", url: "https://b.example/page", properties: { url: "https://cdn.example/valid.jpg", width: 800, height: 600 } },
        ],
      });
    }
    return Response.json({
      infobox: {
        results: [{ title: "Node.js", long_desc: "JavaScript runtime built on V8.", attributes: [["License", "MIT"]] }],
      },
      faq: {
        results: [{ question: "What is Node.js?", answer: "A cross-platform JS runtime." }],
      },
      web: {
        results: [{
          title: "Node.js Docs",
          url: "https://nodejs.org/docs",
          description: "Official docs",
          profile: { long_name: "Node.js Foundation" },
        }],
      },
    });
  };
  try {
    const web = await adapter.call("brave_web_search", { query: "nodejs", limit: 5 }, "k") as {
      items: Array<{ siteName?: string }>;
      answer?: string;
    };
    assert.equal(web.items[0]?.siteName, "Node.js Foundation");
    assert.match(web.answer ?? "", /Node\.js\nJavaScript runtime built on V8\./);
    assert.match(web.answer ?? "", /Q: What is Node\.js\?/);

    const images = await adapter.call("brave_image_search", { query: "diagram", limit: 1 }, "k") as {
      items: Array<{ imageUrl: string; title: string }>;
    };
    assert.equal(images.items.length, 1);
    assert.equal(images.items[0]?.imageUrl, "https://cdn.example/valid.jpg");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Brave propagates passive monthly quota to same-account siblings with the original selection.selectedAt timestamp", async () => {
  const originalFetch = globalThis.fetch;
  const dir = mkdtempSync(join(tmpdir(), "search-toolkit-brave-sibling-ts-"));
  const rotation = new RotationStore(join(dir, "state.db"));
  const config = {
    enabled: true,
    auto: ["search"] as Array<"search">,
    keys: ["brave-acct-key-0", "brave-acct-key-1"],
    keyMeta: [{ account: "brave-org" }, { account: "brave-org" }],
    integration: { kind: "rest" as const, adapter: "brave" as const },
  };

  let releaseSlowFirst!: () => void;
  const slowFirstStarted = new Promise<void>((resolve) => {
    globalThis.fetch = async (_input, init) => {
      const token = new Headers(init?.headers).get("X-Subscription-Token");
      if (token === "brave-acct-key-0") {
        resolve();
        await new Promise<void>((done) => { releaseSlowFirst = done; });
        return new Response(JSON.stringify({
          web: { results: [{ title: "Older Slow", url: "https://older.example/", description: "slow" }] },
        }), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "X-RateLimit-Remaining": "1, 1500",
            "X-RateLimit-Limit": "1, 2000",
          },
        });
      }
      return new Response(JSON.stringify({
        web: { results: [{ title: "Newer Fast", url: "https://newer.example/", description: "fast" }] },
      }), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "X-RateLimit-Remaining": "1, 1490",
          "X-RateLimit-Limit": "1, 2000",
        },
      });
    };
  });

  try {
    const provider = new RestProvider("brave", config, rotation, new BraveAdapter());
    const web = provider.bindings().find((b) => b.upstreamName === "brave_web_search")!;

    // Start slot 0 first (selected earlier, returns stale remaining=1500 later).
    const slowFirst = web.call({ query: "first" });
    await slowFirstStarted;

    // Wait briefly so slot 1 gets a strictly newer selectedAt, then complete slot 1 first (remaining=1490).
    await new Promise((r) => setTimeout(r, 15));
    await web.call({ query: "second" });

    const midRows = rotation.database()
      .prepare("SELECT fp, monthly_requests_remaining, monthly_requests_checked_at FROM key_state WHERE provider = 'brave' ORDER BY fp")
      .all() as Array<{ fp: string; monthly_requests_remaining: number; monthly_requests_checked_at: number }>;
    assert.equal(midRows.length, 2);
    assert.equal(midRows[0]?.monthly_requests_checked_at, midRows[1]?.monthly_requests_checked_at,
      "same-account sibling must share identical monthly_requests_checked_at");
    assert.equal(midRows[0]?.monthly_requests_remaining, 1490);
    assert.equal(midRows[1]?.monthly_requests_remaining, 1490);

    // Now finish the earlier slow slot 0 call; its older selectedAt must NOT overwrite slot 1's newer 1490 reading.
    releaseSlowFirst();
    await slowFirst;

    const finalRows = rotation.database()
      .prepare("SELECT fp, monthly_requests_remaining, monthly_requests_checked_at FROM key_state WHERE provider = 'brave' ORDER BY fp")
      .all() as Array<{ fp: string; monthly_requests_remaining: number; monthly_requests_checked_at: number }>;
    assert.equal(finalRows[0]?.monthly_requests_remaining, 1490);
    assert.equal(finalRows[1]?.monthly_requests_remaining, 1490);
    assert.equal(finalRows[0]?.monthly_requests_checked_at, midRows[0]?.monthly_requests_checked_at);
    assert.equal(finalRows[1]?.monthly_requests_checked_at, midRows[1]?.monthly_requests_checked_at);
  } finally {
    globalThis.fetch = originalFetch;
    rotation.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
