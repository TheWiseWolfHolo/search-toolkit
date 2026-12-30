import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { InvalidRequestError } from "../src/errors.js";
import { parseFetchUrls } from "../src/fetching.js";
import { parseRouteHeader } from "../src/provenance.js";
import {
  chineseScript, cleanDomains, detectLangProfile, inferMode, isChineseQuery, isHongKongQuery,
  SIMPLIFIED_ONLY_HAN_CHARS, TRADITIONAL_ONLY_HAN_CHARS,
} from "../src/routes.js";
import { createSearchCandidateDiagnostics } from "../src/route-registry.js";
import { autoCandidates, fetchCandidates, imageCandidates, SearchToolkit } from "../src/toolkit.js";

const fakeServer = fileURLToPath(new URL("./fixtures/fake-mcp.js", import.meta.url));

type Json = Record<string, unknown>;

function upstream(tool: string, reply: string, auto: string[] = ["fetch"], env: Record<string, string> = {}): Json {
  return {
    enabled: true,
    auto,
    keys: ["good-1"],
    integration: {
      kind: "stdio_mcp", command: process.execPath, args: [fakeServer], envKey: "FAKE_KEY",
      env: { FAKE_TOOLS: JSON.stringify([tool]), FAKE_REPLY: reply, ...env },
    },
  };
}

async function withToolkit(
  providers: Json,
  run: (toolkit: SearchToolkit) => Promise<void>,
  extra: Json = {},
  options: ConstructorParameters<typeof SearchToolkit>[1] = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-routing-"));
  const configPath = join(directory, "providers.json");
  writeFileSync(configPath, JSON.stringify({ version: 2, statePath: join(directory, "state.db"), ...extra, providers }));
  const toolkit = new SearchToolkit(configPath, options);
  try {
    await toolkit.initialize();
    await run(toolkit);
  } finally {
    await toolkit.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

function text(output: unknown): string {
  return (output as { content: Array<{ text: string }> }).content.map((block) => block.text).join("\n");
}

function routeLine(output: unknown): string {
  return (output as { content: Array<{ text: string }> }).content[0]?.text ?? "";
}

function routeHeader(output: unknown): { provider: string; tool?: string } | undefined {
  return parseRouteHeader(routeLine(output));
}

function autoMeta(output: unknown): Json {
  return (output as { structuredContent: { searchAuto: Json } }).structuredContent.searchAuto;
}

const LONG = "readable page content. ".repeat(40);

test("fetch_auto uses the first reader that returns real content and skips the rest", async () => {
  await withToolkit({
    exa: upstream("web_fetch_exa", LONG),
    tavily: upstream("tavily_extract", "never reached"),
  }, async (toolkit) => {
    const output = await toolkit.callTool("fetch_auto", { url: "https://example.com/page" });
    assert.equal(routeLine(output), "[route exa/exa_web_fetch_exa | fetch]");
    assert.deepEqual(routeHeader(output), { provider: "exa", tool: "exa_web_fetch_exa" });
    assert.match(text(output), /readable page content/);
    assert.deepEqual((autoMeta(output) as Json).attempts, [
      { provider: "exa", tool: "exa_web_fetch_exa", candidateRank: 8, outcome: "success" },
    ]);
  });
});

test("fetch_auto falls through a reader that answers with almost nothing", async () => {
  await withToolkit({
    exa: upstream("web_fetch_exa", "tiny"),
    tavily: upstream("tavily_extract", LONG),
  }, async (toolkit) => {
    const output = await toolkit.callTool("fetch_auto", { url: "https://example.com/page" });
    const auto = autoMeta(output) as { attempts: Array<Json> };
    assert.equal(routeHeader(output)?.provider, "tavily");
    assert.equal(routeLine(output), "[route tavily/tavily_tavily_extract | fetch | tried exa:empty]");
    assert.deepEqual(auto.attempts.map((attempt) => attempt.outcome), ["empty", "success"]);
  });
});

test("fetch_auto returns the fullest thin answer rather than failing when nothing is substantial", async () => {
  await withToolkit({
    exa: upstream("web_fetch_exa", "ab"),
    tavily: upstream("tavily_extract", "a bit more text"),
  }, async (toolkit) => {
    const output = await toolkit.callTool("fetch_auto", { url: "https://example.com/page" });
    assert.match(text(output), /a bit more text/);
    assert.equal(routeHeader(output)?.provider, "tavily");
    assert.match(routeLine(output), /^\[route tavily\/tavily_tavily_extract \| fetch \| partial \| tried exa:empty,tavily:empty\]$/);
    assert.deepEqual(autoMeta(output).page, { status: "partial" });
  });
});

test("fetch_auto truncates long pages and says so", async () => {
  await withToolkit({ exa: upstream("web_fetch_exa", "x".repeat(2_000)) }, async (toolkit) => {
    const output = await toolkit.callTool("fetch_auto", { url: "https://example.com/page", maxChars: 500 });
    assert.match(text(output), /truncated: 1500 more characters/);
  });
});

test("fetch_auto rejects non-http URLs and respects provider eligibility", async () => {
  await withToolkit({ exa: upstream("web_fetch_exa", LONG, []) }, async (toolkit) => {
    await assert.rejects(toolkit.callTool("fetch_auto", { url: "file:///etc/passwd" }), /http\(s\)/);
    await assert.rejects(toolkit.callTool("fetch_auto", { url: "https://example.com" }), /No automatic fetch provider/);
  });
});

test("max quality keeps zero-cost Direct Markdown first and leads paid fetch with Firecrawl", () => {
  const balanced = fetchCandidates("balanced", { url: "https://e.com" });
  assert.equal(balanced[0]?.name, "direct_markdown_fetch");
  assert.deepEqual(balanced.slice(1, 5).map(({ name }) => name), [
    "keenable_fetch", "parallel_extract", "you_contents", "firecrawl_scrape",
  ]);
  const keyless = fetchCandidates("balanced", { url: "https://e.com" }, new Set(["parallel_mcp"]));
  assert.equal(keyless[9]?.name, "parallel_mcp_web_fetch");
  const max = fetchCandidates("max", { url: "https://e.com" });
  assert.equal(max[0]?.name, "direct_markdown_fetch");
  assert.equal(max[1]?.name, "firecrawl_scrape");
  assert.equal(max[2]?.name, "firecrawl_firecrawl_scrape");
  assert.equal(max.find((item) => item.name === "tavily_extract")?.nativeArguments?.extractDepth, "advanced");
  assert.equal(max.find((item) => item.name === "tavily_tavily_extract")?.nativeArguments?.extract_depth, "advanced");
});

test("a tool-level error is handed back to a direct caller as the upstream's own result", async () => {
  await withToolkit({ exa: upstream("tool_error", "unused") }, async (toolkit) => {
    const output = await toolkit.callTool("exa_tool_error", {}) as { isError?: boolean };
    assert.equal(output.isError, true);
    assert.match(text(output), /Status code: 403/);
  });
});

test("fetch_auto stops on missing or restricted pages and falls through on availability errors", async () => {
  await withToolkit({
    exa: upstream("web_fetch_exa", "unused", ["fetch"], { FAKE_ERROR: "Failed to scrape URL. Status code: 404 Not Found" }),
    tavily: upstream("tavily_extract", LONG),
  }, async (toolkit) => {
    await assert.rejects(
      toolkit.callTool("fetch_auto", { url: "https://example.com/page" }),
      /fetch_auto failed after exa\/exa_web_fetch_exa\[error\]: .*Status code: 404/,
    );
  });
  for (const status of ["403 Forbidden", "451 Unavailable For Legal Reasons"]) {
    await withToolkit({
      exa: upstream("web_fetch_exa", "unused", ["fetch"], { FAKE_ERROR: `Failed to scrape URL. Status code: ${status}` }),
      tavily: upstream("tavily_extract", LONG),
    }, async (toolkit) => {
      await assert.rejects(
        toolkit.callTool("fetch_auto", { url: "https://example.com/page" }),
        new RegExp(`Status code: ${status}`),
      );
      assert.equal(toolkit.rotation.status("tavily", ["good-1"]).keys[0]?.status.requests, 0);
    });
  }
  await withToolkit({
    exa: upstream("web_fetch_exa", "unused", ["fetch"], { FAKE_ERROR: "Service temporarily unavailable" }),
    tavily: upstream("tavily_extract", LONG),
  }, async (toolkit) => {
    const output = await toolkit.callTool("fetch_auto", { url: "https://example.com/page" });
    assert.equal(routeHeader(output)?.provider, "tavily");
    assert.equal(routeLine(output), "[route tavily/tavily_tavily_extract | fetch | tried exa:error]");
    const auto = autoMeta(output) as { mode: string; quality: string; page: Json; attempts: Json[] };
    assert.equal(auto.mode, "fetch");
    assert.equal(auto.quality, "balanced");
    assert.deepEqual(auto.page, { status: "readable" });
    assert.deepEqual(auto.attempts.map((attempt) => attempt.outcome), ["error", "success"]);
  });
});

function stubSearchFetch(handlers: Record<string, unknown>) {
  const original = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(input);
    const hit = Object.entries(handlers).find(([fragment]) => url.includes(fragment));
    return hit
      ? new Response(JSON.stringify(hit[1]), { status: 200, headers: { "Content-Type": "application/json" } })
      : new Response("{}", { status: 404 });
  };
  return () => { globalThis.fetch = original; };
}

const restProvider = (adapter: string, auto: string[] = ["search"]): Json => ({
  enabled: true, auto, keys: ["k1"], integration: { kind: "rest", adapter },
});

test("empty search lists fall through without caching incomplete cross-checks", async () => {
  const original = globalThis.fetch;
  const hosts: string[] = [];
  const parallelItems: unknown[] = [];
  const serperItems: unknown[] = [];
  globalThis.fetch = async (input) => {
    const host = new URL(String(input)).hostname;
    hosts.push(host);
    if (host === "api.parallel.ai") return Response.json({ results: parallelItems });
    if (host === "google.serper.dev") return Response.json({ organic: serperItems });
    if (host === "api.search.brave.com") return Response.json({ web: { results: [] } });
    throw new Error("Unexpected provider");
  };
  try {
    await withToolkit({ parallel: restProvider("parallel"), serper: restProvider("serper"), brave: restProvider("brave") }, async (toolkit) => {
      const args = { query: "q", crossCheck: true };
      const empty = await toolkit.callTool("search_auto", args);
      assert.match(text(empty), /No results/);
      assert.deepEqual(hosts, ["api.parallel.ai", "api.search.brave.com", "google.serper.dev"]);
      assert.deepEqual((autoMeta(empty).crossCheck as Json).empty, ["parallel", "brave"]);

      serperItems.push({ link: "https://found.example/", title: "Found", snippet: "Readable result" });
      const found = await toolkit.callTool("search_auto", args);
      assert.match(text(found), /Found/);
      assert.equal((autoMeta(found).crossCheck as Json).status, "unavailable");
      assert.match(text(await toolkit.callTool("search_auto", { query: "q" })), /Found/);

      parallelItems.push({ url: "https://one.example/", title: "One", excerpts: ["First index has results"] });
      // Serper refills the empty second leg with a third distinct index.
      const refilled = await toolkit.callTool("search_auto", args);
      assert.equal((autoMeta(refilled).crossCheck as Json).status, "complete");
      assert.deepEqual((autoMeta(refilled).crossCheck as Json).empty, ["brave"]);
      assert.deepEqual(
        ((autoMeta(refilled).crossCheck as Json).routes as Json[]).map((route) => route.provider),
        ["parallel", "serper"],
      );

      // When the 3rd index is also empty, crossCheck degrades cleanly to partial without caching.
      serperItems.length = 0;
      const partial = await toolkit.callTool("search_auto", { query: "q2", crossCheck: true });
      assert.equal((autoMeta(partial).crossCheck as Json).status, "partial");
      assert.deepEqual((autoMeta(partial).crossCheck as Json).empty, ["brave", "serper"]);
    });
  } finally { globalThis.fetch = original; }
});

test("search_auto recognizes an explicit empty list from an upstream MCP server", async () => {
  const restore = stubSearchFetch({
    "api.search.brave.com": { web: { results: [{ url: "https://example.com/", title: "Fallback" }] } },
  });
  try {
    await withToolkit({
      exa: upstream("web_search_advanced_exa", '{"results":[]}', ["search"]),
      brave: restProvider("brave"),
    }, async (toolkit) => {
      const output = await toolkit.callTool("search_auto", { query: "q", mode: "official" });
      assert.match(text(output), /Fallback/);
      assert.deepEqual((autoMeta(output).attempts as Json[]).map((attempt) => attempt.outcome), ["empty", "success"]);
    });
  } finally { restore(); }
});

test("crossCheck merges two independent indexes and reports which provider found what", async () => {
  const restore = stubSearchFetch({
    "api.parallel.ai": { results: [
      { url: "https://example.com/a/", title: "Shared A", excerpts: ["parallel text"], publish_date: "2026-09-30" },
      { url: "https://parallel-only.example/", title: "P only", excerpts: ["p"] },
    ] },
    "api.search.brave.com": { web: { results: [
      { url: "https://example.com/a/?utm_source=x", title: "Shared A", description: "brave <strong>text</strong> that is longer" },
      { url: "https://brave-only.example/", title: "B only", description: "b" },
    ] } },
  });
  try {
    await withToolkit({ parallel: restProvider("parallel"), brave: restProvider("brave") }, async (toolkit) => {
      const output = await toolkit.callTool("search_auto", { query: "q", limit: 3, crossCheck: true });
      const auto = autoMeta(output) as { crossCheck: { routes: Json[]; failed: string[]; corroborated: number } };
      assert.deepEqual(auto.crossCheck.routes.map((item) => item.provider), ["parallel", "brave"]);
      assert.equal(auto.crossCheck.corroborated, 1);
      assert.deepEqual(auto.crossCheck.failed, []);
      const rendered = text(output);
      assert.equal(routeLine(output), "[route parallel+brave | general | cross-check complete (1 corroborated)]");
      assert.match(rendered, /1\. Shared A\n   https:\/\/example\.com\/a\/\?utm_source=x · 2026-09-30 \[corroborated: parallel, brave\]/);
      assert.doesNotMatch(rendered, /found by:/);
      assert.match(rendered, /brave text that is longer/);
      assert.doesNotMatch(rendered, /<strong>/);
      assert.equal((output as { structuredContent: { result: { items: unknown[] } } }).structuredContent.result.items.length, 3);
    });
  } finally { restore(); }
});

test("crossCheck degrades to the surviving provider when one index fails", async () => {
  const restore = stubSearchFetch({
    "api.search.brave.com": { web: { results: [{ url: "https://only.example/", title: "Only", description: "d" }] } },
  });
  try {
    await withToolkit({ parallel: restProvider("parallel"), brave: restProvider("brave") }, async (toolkit) => {
      const output = await toolkit.callTool("search_auto", { query: "q", crossCheck: true });
      const auto = autoMeta(output) as { crossCheck: { routes: Json[]; failed: string[] } };
      assert.deepEqual(auto.crossCheck.failed, ["parallel"]);
      assert.deepEqual(auto.crossCheck.routes.map((item) => item.provider), ["brave"]);
      assert.match(text(output), /Only/);
    });
  } finally { restore(); }
});

test("crossCheck with a single eligible provider returns results and reports that the check was unavailable", async () => {
  const restore = stubSearchFetch({ "api.search.brave.com": { web: { results: [{ url: "https://x.example/", title: "X", description: "d" }] } } });
  try {
    await withToolkit({ brave: restProvider("brave") }, async (toolkit) => {
      const output = await toolkit.callTool("search_auto", { query: "q", crossCheck: true });
      assert.equal((autoMeta(output).crossCheck as Json).status, "unavailable");
      assert.match(text(output), /X/);
      assert.equal(toolkit.cache?.entries(), 0, "an uncorroborated answer must not be cached");
    });
  } finally { restore(); }
});

test("the lean profile exposes the unified tools and a gateway instead of every provider tool", async () => {
  const restore = stubSearchFetch({ "api.search.brave.com": { web: { results: [{ url: "https://x.example/", title: "X", description: "d" }] } } });
  try {
    await withToolkit({ brave: restProvider("brave"), serper: restProvider("serper") }, async (toolkit) => {
      assert.equal(toolkit.profile, "lean");
      assert.deepEqual(toolkit.listTools().map((tool) => tool.name).sort(), [
        "fetch_auto", "provider_call", "provider_tools", "search_auto", "search_images", "search_pool_status", "search_rotation_probe",
      ]);
      const listing = text(await toolkit.callTool("provider_tools", { provider: "brave" }));
      assert.match(listing, /^brave_web_search \[read\] /m);
      assert.doesNotMatch(listing, /serper_/);
      const described = await toolkit.callTool("provider_tools", { name: "brave_web_search" }) as { structuredContent: { inputSchema: { properties: Json } } };
      assert.ok("query" in described.structuredContent.inputSchema.properties);
      const called = await toolkit.callTool("provider_call", { name: "brave_web_search", arguments: { query: "q" } });
      assert.match(text(called), /1\. X/);
      await assert.rejects(toolkit.callTool("provider_call", { name: "brave_web_search", arguments: { limit: 3 } }), /Invalid arguments for brave_web_search/);
      await assert.rejects(toolkit.callTool("provider_call", { name: "search_auto", arguments: { query: "q" } }), /Unknown provider tool/);
      await assert.rejects(toolkit.callTool("provider_tools", { name: "nope" }), /Unknown provider tool/);
    }, {}, { profile: "lean" });
  } finally { restore(); }
});

test("the full profile hides the gateway and keeps every provider tool", async () => {
  await withToolkit({ brave: restProvider("brave") }, async (toolkit) => {
    const names = toolkit.listTools().map((tool) => tool.name);
    assert.equal(toolkit.profile, "full");
    assert.ok(names.includes("brave_web_search"));
    assert.equal(names.includes("provider_call"), false);
  });
});

test("the curated profile exposes unified tools, gateway tools, and high-value specialist tools only", async () => {
  await withToolkit({
    brave: restProvider("brave"),
    serper: restProvider("serper"),
    exa: restProvider("exa"),
  }, async (toolkit) => {
    const names = toolkit.listTools().map((tool) => tool.name);
    assert.equal(toolkit.profile, "curated");
    assert.ok(names.includes("search_auto"));
    assert.ok(names.includes("fetch_auto"));
    assert.ok(names.includes("provider_call"));
    assert.ok(names.includes("brave_llm_context"));
    assert.ok(names.includes("brave_answer"));
    assert.ok(names.includes("brave_video_search"));
    assert.ok(names.includes("serper_patents"));
    assert.ok(names.includes("exa_answer"));
    assert.equal(names.includes("brave_web_search"), false);
    assert.equal(names.includes("serper_search"), false);
    assert.equal(names.includes("serper_scholar"), false);
    assert.equal(names.includes("exa_search"), false);
  }, {}, { profile: "curated" });
});

test("fetch_auto stops on a verification challenge before calling another reader", async () => {
  const challenge = `Just a moment... Enable JavaScript and cookies to continue. ${"padding ".repeat(25)}`;
  await withToolkit({
    exa: upstream("web_fetch_exa", challenge),
    tavily: upstream("tavily_extract", LONG),
  }, async (toolkit) => {
    await assert.rejects(
      toolkit.callTool("fetch_auto", { url: "https://example.com/protected" }),
      /site denied access or requires verification/i,
    );
    assert.equal(toolkit.rotation.status("tavily", ["good-1"]).keys[0]?.status.requests, 0);
  });
});

test("fetch_auto supports concurrent batch URLs and per-page section extraction", async () => {
  const doc = `# Title\nIntro text.\n\n## API Reference\n${LONG}\n\n## Changelog\nOld notes.`;
  await withToolkit({
    exa: upstream("web_fetch_exa", doc),
  }, async (toolkit) => {
    const output = await toolkit.callTool("fetch_auto", {
      urls: ["https://example.com/one", "https://example.com/two"],
      section: "API Reference",
      maxChars: 800,
    });
    const rendered = text(output);
    assert.match(rendered, /=== \[1\/2\] https:\/\/example\.com\/one \(exa, readable\) ===/);
    assert.match(rendered, /=== \[2\/2\] https:\/\/example\.com\/two \(exa, readable\) ===/);
    assert.match(rendered, /## API Reference/);
    assert.doesNotMatch(rendered, /# Title/);
    assert.doesNotMatch(rendered, /## Changelog/);
    const auto = autoMeta(output) as { batch: { total: number; succeeded: number } };
    assert.equal(auto.batch.total, 2);
    assert.equal(auto.batch.succeeded, 2);
  });
});

test("fetch_auto counts full bodies separately from excerpts and provides a continuation at a reader limit", async () => {
  const original = globalThis.fetch;
  let upstreamCalls = 0;
  globalThis.fetch = async (_input, init) => {
    upstreamCalls += 1;
    const args = JSON.parse(String(init?.body)) as { urls: string[]; advanced_settings: { full_content: { max_chars_per_result: number } } };
    const limit = args.advanced_settings.full_content.max_chars_per_result;
    return Response.json({
      results: args.urls.map((url) => url.endsWith("/excerpt")
        ? { url, excerpts: [LONG] }
        : { url, full_content: LONG.slice(0, limit) }),
    });
  };
  try {
    await withToolkit({ parallel: restProvider("parallel", ["fetch"]) }, async (toolkit) => {
      const output = await toolkit.callTool("fetch_auto", {
        urls: ["https://example.com/excerpt", "https://example.com/full"], maxChars: 500,
      });
      assert.equal(upstreamCalls, 1, "native batch fetch sends both URLs in a single upstream call");
      assert.equal(routeLine(output), "[route batch | 1/2 readable, 1 partial]");
      const batch = autoMeta(output).batch as { total: number; succeeded: number; partial: string[] };
      assert.equal(batch.total, 2);
      assert.equal(batch.succeeded, 1);
      assert.deepEqual(batch.partial, ["https://example.com/excerpt"]);
      assert.match(text(output), /\(parallel, partial\)/);
      assert.match(text(output), /re-fetch this single URL with offset=250/);
      const pages = (output as { structuredContent: { result: { pages: Json[] } } }).structuredContent.result.pages;
      const continuation = pages[1]?.continuation;
      assert.match(String(continuation), /^[a-f0-9]{64}$/);
      assert.deepEqual(pages, [
        { url: "https://example.com/excerpt", status: "partial" },
        { url: "https://example.com/full", status: "readable", nextOffset: 250, continuation },
      ]);
    });
  } finally { globalThis.fetch = original; }
});

test("crossCheck keeps distinct Markdown and extensionless URLs across REST and MCP providers", async () => {
  const exaReply = [
    "Title: Shared Spec",
    "URL: https://modelcontextprotocol.io/specification/2025-11-25.md",
    "Published Date: 2025-11-25T00:00:00.000Z",
    "Highlights: Exa highlight for the shared specification page with extra detail.",
    "",
    "Title: Exa Only",
    "URL: https://exa-only.example/doc",
    "Highlights: Exa exclusive result.",
  ].join("\n");
  const restore = stubSearchFetch({
    "api.parallel.ai": {
      results: [
        { url: "https://modelcontextprotocol.io/specification/2025-11-25", title: "Shared Spec", excerpts: ["short"] },
        { url: "https://parallel-only.example/doc", title: "Parallel Only", excerpts: ["parallel exclusive"] },
      ],
    },
  });
  try {
    await withToolkit({
      parallel: restProvider("parallel"),
      exa: upstream("web_search_advanced_exa", exaReply, ["search"]),
    }, async (toolkit) => {
      const output = await toolkit.callTool("search_auto", { query: "mcp spec", limit: 4, crossCheck: true });
      const auto = autoMeta(output) as { crossCheck: { routes: Json[]; corroborated: number } };
      assert.deepEqual(auto.crossCheck.routes.map((item) => item.provider), ["parallel", "exa"]);
      assert.equal(auto.crossCheck.corroborated, 0);
      const rendered = text(output);
      assert.equal(routeLine(output), "[route parallel+exa | general | cross-check complete (0 corroborated)]");
      assert.doesNotMatch(rendered, /corroborated:/);
      assert.doesNotMatch(rendered, /found by:/);
      assert.match(rendered, /2025-11-25\n   short/);
      assert.match(rendered, /2025-11-25\.md · 2025-11-25\n   Exa highlight for the shared specification page/);
    });
  } finally {
    restore();
  }
});

test("search_auto prioritizes providers with healthy keys over providers whose key pool is in cooldown", async () => {
  const restore = stubSearchFetch({
    "api.search.brave.com": { web: { results: [{ url: "https://brave.example/", title: "Brave Hit", description: "healthy brave" }] } },
  });
  try {
    await withToolkit({
      parallel: restProvider("parallel"),
      brave: restProvider("brave"),
    }, async (toolkit) => {
      // Bench parallel's only key
      const slot = toolkit.rotation.select("parallel", ["k1"], true);
      toolkit.rotation.record(slot, { ok: false, latencyMs: 10, httpStatus: 429 });
      const output = await toolkit.callTool("search_auto", { query: "q" });
      assert.equal(routeLine(output), "[route brave/brave_web_search]");
      assert.equal(routeHeader(output)?.provider, "brave");
      assert.deepEqual((autoMeta(output) as Json).attempts, [
        { provider: "brave", tool: "brave_web_search", candidateRank: 4, outcome: "success" },
      ]);
    });
  } finally {
    restore();
  }
});

test("path-scoped excludeDomains never widens to whole-host exclusions and is post-filtered deterministically", async () => {
  const pathOnly = autoCandidates("general", "balanced", {
    query: "mcp sdk",
    excludeDomains: ["github.com/spam-org"],
  });
  const byName = new Map(pathOnly.map((item) => [item.name, item.nativeArguments]));
  // Host-only providers must NOT receive whole-host github.com in excludeDomains/exclude_domains.
  assert.equal(byName.get("you_search")?.excludeDomains, undefined);
  assert.equal(byName.get("octen_search")?.excludeDomains, undefined);
  assert.equal(byName.get("tavily_tavily_search")?.exclude_domains, undefined);
  // Path-capable providers still receive the path-scoped exclusion and precede host-only providers.
  assert.deepEqual(byName.get("exa_web_search_advanced_exa")?.excludeDomains, ["github.com/spam-org"]);
  const names = pathOnly.map((item) => item.name);
  assert.ok(names.indexOf("brave_web_search") < names.indexOf("you_search"));
  assert.ok(names.indexOf("exa_web_search_advanced_exa") < names.indexOf("tavily_tavily_search"));

  // Mixed includeDomains + path-scoped excludeDomains prioritizes providers supporting both simultaneously (including parallel_search) ahead of you_search.
  const mixed = autoCandidates("general", "balanced", {
    query: "mcp sdk",
    includeDomains: ["github.com/org"],
    excludeDomains: ["github.com/org/legacy"],
  });
  const mixedNames = mixed.map((item) => item.name);
  assert.ok(mixedNames.indexOf("parallel_search") < mixedNames.indexOf("you_search"));
  assert.ok(mixedNames.indexOf("serper_search") < mixedNames.indexOf("you_search"));
  assert.ok(mixedNames.indexOf("exa_web_search_advanced_exa") < mixedNames.indexOf("you_search"));

  // End-to-end search_auto and crossCheck post-filter leaked URLs from providers that ignore path exclusions.
  const restore = stubSearchFetch({
    "api.parallel.ai": {
      results: [
        { url: "https://github.com/org/legacy/old-issue", title: "Legacy Issue", excerpts: ["should be filtered"] },
        { url: "https://github.com/org/core/README.md", title: "Core Repo", excerpts: ["kept from parallel"] },
        { url: "https://unrelated.example/page", title: "Unrelated", excerpts: ["outside includeDomains"] },
      ],
    },
    "ydc-index.io": {
      results: {
        web: [
          { url: "https://github.com/org/legacy/v1", title: "Legacy V1", snippets: ["filtered out"] },
          { url: "https://github.com/org/core/README.md", title: "Core Repo", snippets: ["kept from you"] },
        ],
        news: [],
      },
    },
  });
  try {
    await withToolkit({
      parallel: restProvider("parallel"),
      you: restProvider("you"),
    }, async (toolkit) => {
      const single = await toolkit.callTool("search_auto", {
        query: "mcp sdk",
        includeDomains: ["github.com/org"],
        excludeDomains: ["github.com/org/legacy"],
      }) as { structuredContent: { result: { data?: { items: Array<{ url: string }> }; items?: Array<{ url: string }> } } };
      const singleItems = single.structuredContent.result.data?.items ?? single.structuredContent.result.items ?? [];
      assert.deepEqual(singleItems.map((item) => item.url), ["https://github.com/org/core/README.md"]);

      const checked = await toolkit.callTool("search_auto", {
        query: "mcp sdk",
        includeDomains: ["github.com/org"],
        excludeDomains: ["github.com/org/legacy"],
        crossCheck: true,
      }) as { structuredContent: { result: { items: Array<{ url: string }> } } };
      assert.deepEqual(checked.structuredContent.result.items.map((item) => item.url), ["https://github.com/org/core/README.md"]);
    });
  } finally {
    restore();
  }
});

test("scholar max with freshness keeps Exa Auto publication filtering and startPublishedDate", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-15T12:00:00Z") });
  const candidates = autoCandidates("scholar", "max", {
    query: "retrieval augmented generation",
    freshness: "year",
    limit: 5,
  });
  assert.equal(candidates[0]?.name, "exa_search");
  assert.deepEqual(candidates[0]?.nativeArguments, {
    query: "retrieval augmented generation",
    limit: 7,
    type: "auto",
    category: "publication",
    startPublishedDate: "2025-10-15",
  });
  assert.equal(candidates[1]?.name, "exa_web_search_advanced_exa");
  assert.deepEqual(candidates[1]?.nativeArguments, {
    query: "retrieval augmented generation",
    numResults: 7,
    type: "auto",
    category: "publication",
    startPublishedDate: "2025-10-15",
  });
});

test("Chinese script detection distinguishes Traditional TW/HK from Simplified CN and passes DeepSeek zh language", () => {
  assert.equal(chineseScript("台北捷運票價調整"), "zh-hant");
  assert.equal(chineseScript("香港立法會最新議程"), "zh-hant");
  assert.equal(chineseScript("深圳地铁16号线"), "zh-hans");
  assert.equal(chineseScript("Node.js documentation"), undefined);

  const tw = new Map(autoCandidates("general", "balanced", { query: "台北捷運票價調整", limit: 6 }).map((c) => [c.name, c.nativeArguments]));
  assert.deepEqual(tw.get("brave_web_search"), { query: "台北捷運票價調整", limit: 8, searchLang: "zh-hant", country: "TW" });
  assert.deepEqual(tw.get("serper_search"), { query: "台北捷運票價調整", limit: 8, gl: "tw", hl: "zh-tw" });
  assert.equal(tw.get("you_search")?.language, "zh-hant");
  assert.equal(tw.get("you_search")?.country, "TW");
  assert.deepEqual(tw.get("deepseek_search")?.languages, ["zh"]);

  const hk = new Map(autoCandidates("general", "balanced", { query: "香港立法會最新議程", limit: 6 }).map((c) => [c.name, c.nativeArguments]));
  assert.deepEqual(hk.get("brave_web_search"), { query: "香港立法會最新議程", limit: 8, searchLang: "zh-hant", country: "HK" });
  assert.deepEqual(hk.get("serper_search"), { query: "香港立法會最新議程", limit: 8, gl: "hk", hl: "zh-hk" });
  assert.equal(hk.get("you_search")?.language, "zh-hant");
  assert.equal(hk.get("you_search")?.country, "HK");

  const cn = new Map(autoCandidates("general", "balanced", { query: "深圳地铁16号线", limit: 6 }).map((c) => [c.name, c.nativeArguments]));
  assert.deepEqual(cn.get("deepseek_search")?.languages, ["zh"]);
  assert.deepEqual(cn.get("vercel_deepseek_search")?.languages, ["zh"]);
});

test("imageCandidates filters out providers whose query length or word limits are exceeded", () => {
  const longToken = "a".repeat(450);
  const byChars = imageCandidates({ query: longToken }).map((c) => c.name);
  assert.equal(byChars.includes("brave_image_search"), false);
  assert.ok(byChars.includes("serper_images"));
  assert.ok(byChars.includes("parallel_image_search"));

  const manyWords = Array.from({ length: 40 }, (_, i) => `w${i}`).join(" ");
  const byWords = imageCandidates({ query: manyWords }).map((c) => c.name);
  assert.equal(byWords.includes("serper_images"), false);
  assert.ok(byWords.includes("brave_image_search"));
  assert.ok(byWords.includes("parallel_image_search"));
});

test("parseFetchUrls strips non-SPA fragments for dedupe while preserving SPA hash routes", () => {
  for (const url of ["/relative", "file:///path", "https://user:pass@example.com/"]) {
    assert.throws(() => parseFetchUrls({ url }), InvalidRequestError);
  }
  assert.deepEqual(
    parseFetchUrls({
      urls: [
        "https://example.com/guide#intro",
        "https://example.com/guide#details",
        "https://example.com/app#/settings",
        "https://example.com/app#!home",
      ],
    }),
    [
      "https://example.com/guide",
      "https://example.com/app#/settings",
      "https://example.com/app#!home",
    ],
  );
});

test("cleanDomains preserves path case, Tavily gets Chinese language, LinkUp max gets mode=pro, and keyless routes honor eligibility gates", () => {
  assert.deepEqual(
    cleanDomains(["https://Reddit.COM/r/LocalLLaMA/?sort=top", "GitHub.com/ModelContextProtocol/"]),
    ["reddit.com/r/LocalLLaMA", "github.com/ModelContextProtocol"],
  );

  // Native REST Tavily receives zh-cn / zh-tw on Chinese general and current routes; remote MCP omits unsupported `language`.
  const cnGeneral = new Map(autoCandidates("general", "balanced", { query: "深圳地铁16号线", limit: 6 }).map((c) => [c.name, c.nativeArguments]));
  assert.equal(cnGeneral.get("tavily_search")?.language, "zh-cn");
  assert.equal(cnGeneral.get("tavily_tavily_search")?.language, undefined);
  const twCurrent = new Map(autoCandidates("current", "balanced", { query: "台北捷運最新公告", limit: 6 }).map((c) => [c.name, c.nativeArguments]));
  assert.equal(twCurrent.get("tavily_search")?.language, "zh-tw");
  assert.equal(twCurrent.get("tavily_tavily_search")?.language, undefined);

  // LinkUp max fetch sends renderJs: true and mode: "pro" on both native REST and legacy MCP tools.
  const maxFetch = new Map(fetchCandidates("max", { url: "https://example.com/app" }).map((c) => [c.name, c.nativeArguments]));
  assert.deepEqual(maxFetch.get("linkup_fetch"), { url: "https://example.com/app", renderJs: true, mode: "pro" });
  assert.deepEqual(maxFetch.get("linkup_linkup_fetch"), { url: "https://example.com/app", renderJs: true, mode: "pro" });
  const balFetch = new Map(fetchCandidates("balanced", { url: "https://example.com/app" }).map((c) => [c.name, c.nativeArguments]));
  assert.deepEqual(balFetch.get("linkup_fetch"), { url: "https://example.com/app" });
  assert.deepEqual(balFetch.get("linkup_linkup_fetch"), { url: "https://example.com/app" });

  // Keyless search injection & dedupe buffer (+2 capped at 10) + eligibility gate.
  const keylessSet = new Set(["parallel_mcp", "you_mcp", "tavily_keyless", "firecrawl_mcp"]);
  const eligible = autoCandidates("general", "balanced", { query: "rust async runtime comparison", limit: 6 }, keylessSet);
  assert.equal(eligible[0]?.name, "parallel_mcp_web_search");
  const eligibleMap = new Map(eligible.map((c) => [c.name, c.nativeArguments]));
  assert.equal(eligibleMap.get("you_mcp_you_search")?.count, 8);
  assert.equal(eligibleMap.get("tavily_keyless_search")?.limit, 8);

  const capped = new Map(autoCandidates("general", "balanced", { query: "rust async runtime comparison", limit: 10 }, keylessSet).map((c) => [c.name, c.nativeArguments]));
  assert.equal(capped.get("tavily_keyless_search")?.limit, 10);

  // Eligibility gate blocks keyless injection on Chinese queries, freshness, domain filters, too-short queries, or max quality.
  for (const blocked of [
    autoCandidates("general", "max", { query: "rust async runtime comparison" }, keylessSet),
    autoCandidates("general", "balanced", { query: "rust async runtime comparison", freshness: "week" }, keylessSet),
    autoCandidates("general", "balanced", { query: "rust async runtime comparison", includeDomains: ["rust-lang.org"] }, keylessSet),
    autoCandidates("general", "balanced", { query: "short query" }, keylessSet),
    autoCandidates("general", "balanced", { query: "深圳地铁16号线 线路图 站点" }, keylessSet),
  ]) {
    assert.equal(blocked.some((c) => c.name === "tavily_keyless_search" || c.name === "parallel_mcp_web_search"), false);
  }

  // Keyless image & fetch candidates.
  const imgs = imageCandidates({ query: "golden retriever puppy" }, keylessSet).map((c) => c.name);
  assert.equal(imgs[0], "parallel_mcp_image_search");
  assert.equal(imageCandidates({ query: "golden retriever", language: "en" }, keylessSet).some((c) => c.name === "parallel_mcp_image_search"), false);

  const keylessFetch = fetchCandidates("balanced", { url: "https://example.com/doc" }, keylessSet).map((c) => c.name);
  assert.ok(keylessFetch.includes("parallel_mcp_web_fetch"));
  assert.ok(keylessFetch.includes("firecrawl_mcp_firecrawl_scrape"));
  assert.ok(keylessFetch.includes("tavily_keyless_fetch"));
  assert.ok(keylessFetch.includes("you_mcp_you_extract"));
});

test("inferMode matches real error stacks/codes and DOIs without letting CJK quotes hijack vertical intents", () => {
  for (const exactQuery of [
    "TypeError: cannot read properties of undefined",
    "IOError: disk full",
    "ERR_CONNECTION_REFUSED",
    "SQLITE_BUSY database is locked",
    "TS2322 type string is not assignable",
    "ORA-00942 table or view does not exist",
    '"database is locked" sqlite',
  ]) {
    assert.equal(inferMode(exactQuery), "exact", exactQuery);
  }
  assert.equal(inferMode("doi: 10.1038/s41586-024-07421-0"), "scholar");
  assert.equal(inferMode("doi:10.1145/3613904.3642123"), "scholar");
  assert.equal(inferMode("『深度學習』論文"), "scholar");
  assert.equal(inferMode("「人工智能」最新报道"), "current");
  assert.equal(inferMode("「人工智慧」最新報導"), "current");
  assert.equal(inferMode("「Node.js」官方文件"), "official");
  assert.equal(inferMode("「React」原始碼"), "code");
  assert.equal(inferMode("“PostgreSQL” 對比 “MySQL”"), "general");
  assert.equal(inferMode('"PostgreSQL" vs "MySQL"'), "general");
  assert.equal(inferMode("「人工智慧」"), "general");
});

test("Traditional/Simplified Han sets are strictly disjoint, cover expanded vocabulary, and handle HK/mixed/Japanese queries", () => {
  const tradSet = new Set(Array.from(TRADITIONAL_ONLY_HAN_CHARS));
  const simpSet = new Set(Array.from(SIMPLIFIED_ONLY_HAN_CHARS));
  const overlap = Array.from(tradSet).filter((ch) => simpSet.has(ch));
  assert.deepEqual(overlap, [], `Overlap found: ${overlap.join("")}`);
  for (const ambiguous of ["量", "防", "食", "繁"]) {
    assert.equal(tradSet.has(ambiguous), false);
    assert.equal(simpSet.has(ambiguous), false);
  }

  assert.equal(chineseScript("網站檔案評測系統資料庫代碼"), "zh-hant");
  assert.equal(chineseScript("网站档案评测系统数据库代码"), "zh-hans");

  // Simplified Hong Kong query still routes to HK region without forcing Traditional script.
  assert.equal(isHongKongQuery("香港立法会最新议程"), true);
  const hkSimp = new Map(autoCandidates("general", "balanced", { query: "香港立法会最新议程" }).map((c) => [c.name, c.nativeArguments]));
  assert.equal(hkSimp.get("brave_web_search")?.country, "HK");
  assert.equal(hkSimp.get("brave_web_search")?.searchLang, "zh-hans");
  assert.equal(hkSimp.get("serper_search")?.gl, "hk");
  assert.equal(hkSimp.get("serper_search")?.hl, "zh-cn");

  // Bilingual technical queries stay zh-mixed and do not lock CN/zh filters.
  const mixedQuery = "PostgreSQL 17 JSONB performance benchmark 对比";
  assert.equal(detectLangProfile(mixedQuery), "zh-mixed");
  const mixedMap = new Map(autoCandidates("general", "balanced", { query: mixedQuery }).map((c) => [c.name, c.nativeArguments]));
  assert.equal(mixedMap.get("brave_web_search")?.country, undefined);
  assert.equal(mixedMap.get("brave_web_search")?.searchLang, undefined);
  assert.equal(mixedMap.get("deepseek_search")?.languages, undefined);
  assert.equal(mixedMap.get("perplexity_search")?.languages, undefined);
  assert.equal(mixedMap.get("octen_search")?.language, undefined);

  // Kanji-only Japanese queries are classified as cjk-other rather than Chinese.
  assert.equal(detectLangProfile("東京大学 経済学部"), "cjk-other");
  assert.equal(isChineseQuery("東京大学 経済学部"), false);
  assert.equal(chineseScript("東京大学 経済学部"), undefined);
});

test("explicit BCP-47 args.language overrides auto detection and propagates across language-aware providers", () => {
  for (const language of ["fil", "cmn", "yue-HK"]) {
    const candidates = new Map(autoCandidates("general", "balanced", { query: "语言", language })
      .map((candidate) => [candidate.name, candidate.nativeArguments]));
    for (const [name, field] of [["perplexity_search", "languages"], ["octen_search", "language"]] as const) {
      assert.ok(candidates.has(name));
      assert.equal(Object.hasOwn(candidates.get(name)!, field), false);
    }
  }
  const enOverride = new Map(autoCandidates("general", "balanced", {
    query: "深圳地铁16号线",
    language: "en",
  }).map((c) => [c.name, c.nativeArguments]));
  assert.equal(enOverride.get("brave_web_search")?.searchLang, "en");
  assert.equal(enOverride.get("brave_web_search")?.country, undefined);
  assert.equal(enOverride.get("serper_search")?.hl, "en");
  assert.deepEqual(enOverride.get("perplexity_search")?.languages, ["en"]);
  assert.deepEqual(enOverride.get("octen_search")?.language, ["en"]);
  assert.deepEqual(enOverride.get("deepseek_search")?.languages, ["en"]);
  assert.equal(enOverride.get("tavily_search")?.language, "en");
  assert.equal(enOverride.get("tinyfish_search")?.language, "en");

  const deOverride = new Map(autoCandidates("general", "balanced", {
    query: "PostgreSQL performance",
    language: "de-DE",
  }).map((c) => [c.name, c.nativeArguments]));
  assert.deepEqual(deOverride.get("brave_web_search"), {
    query: "PostgreSQL performance",
    limit: 8,
    searchLang: "de",
    country: "DE",
  });
  assert.deepEqual(deOverride.get("serper_search"), {
    query: "PostgreSQL performance",
    limit: 8,
    hl: "de",
    gl: "de",
  });
  assert.equal(deOverride.get("you_search")?.language, "de-DE");
  assert.equal(deOverride.get("you_search")?.country, "DE");

  const twOverride = new Map(autoCandidates("general", "balanced", {
    query: "OpenAI API",
    language: "zh-TW",
  }).map((c) => [c.name, c.nativeArguments]));
  assert.equal(twOverride.get("brave_web_search")?.searchLang, "zh-hant");
  assert.equal(twOverride.get("brave_web_search")?.country, "TW");
  assert.equal(twOverride.get("tavily_search")?.language, "zh-tw");
});

test("path-prefix includeDomains prioritizes path-aware providers, scholar freshness skips serper_scholar, peers respect tier/economy, and diagnostics record length drops", () => {
  const pathIncludeOnly = autoCandidates("general", "balanced", {
    query: "responses api",
    includeDomains: ["github.com/openai"],
  }).map((c) => c.name);
  assert.ok(pathIncludeOnly.indexOf("parallel_search") < pathIncludeOnly.indexOf("octen_search"));
  assert.ok(pathIncludeOnly.indexOf("brave_web_search") < pathIncludeOnly.indexOf("octen_search"));
  assert.ok(pathIncludeOnly.indexOf("exa_search") < pathIncludeOnly.indexOf("you_search"));

  const scholarFresh = autoCandidates("scholar", "balanced", {
    query: "sparse attention",
    freshness: "year",
  });
  assert.equal(scholarFresh.some((c) => c.name === "serper_scholar"), false);

  // keenable_search and tavily_search never hijack max quality or mismatched verticals as peers.
  const maxGeneral = autoCandidates("general", "max", { query: "distributed consensus" });
  assert.equal(maxGeneral.find((c) => c.name === "keenable_search")?.peer, undefined);
  assert.equal(maxGeneral.find((c) => c.name === "keenable_search")?.tierGroup, "search:general:max");
  const codeMax = autoCandidates("code", "max", { query: "tokio spawn" });
  assert.equal(codeMax.find((c) => c.name === "tavily_search")?.peer, undefined);
  assert.equal(codeMax.find((c) => c.name === "keenable_search")?.peer, undefined);
  const scholarBal = autoCandidates("scholar", "balanced", { query: "attention mechanism" });
  assert.equal(scholarBal.find((c) => c.name === "keenable_search")?.peer, undefined);

  // Economy preset without keyless providers retains peer flags so renewable allowances can still be spent.
  const economyNoKeyless = autoCandidates("general", "balanced", { query: "distributed consensus" }, new Set(), "prefer");
  assert.equal(economyNoKeyless.find((c) => c.name === "keenable_search")?.peer, true);
  assert.equal(economyNoKeyless.find((c) => c.name === "brave_web_search")?.peer, true);
  // Economy preset WITH prepended keyless providers keeps keyless at the front by clearing paid peer flags.
  const economyWithKeyless = autoCandidates("general", "balanced", { query: "distributed consensus" }, new Set(["parallel_mcp"]), "prefer");
  assert.equal(economyWithKeyless[0]?.name, "parallel_mcp_web_search");
  assert.equal(economyWithKeyless.find((c) => c.name === "brave_web_search")?.peer, undefined);

  // Query-limit diagnostics capture dropped providers.
  const diag = createSearchCandidateDiagnostics();
  autoCandidates("general", "balanced", { query: "a".repeat(650) }, undefined, "standard", diag);
  assert.ok(diag.droppedByQueryLimit.some((d) => d.name === "brave_web_search"));
  assert.ok(diag.droppedByQueryLimit.some((d) => d.name === "deepseek_search"));
  assert.equal(diag.queryTooLong, false);
});

test("imageCandidates respects keylessPolicy ordering, safesearch/language placement, and query limits", () => {
  const keyless = new Set(["parallel_mcp"]);
  const stdEn = imageCandidates({ query: "golden retriever" }, keyless, "standard").map((c) => c.name);
  assert.equal(stdEn[0], "parallel_mcp_image_search");
  assert.equal(stdEn[1], "parallel_image_search");

  const fallbackEn = imageCandidates({ query: "golden retriever" }, keyless, "fallback").map((c) => c.name);
  assert.equal(fallbackEn[0], "parallel_image_search");
  assert.equal(fallbackEn.at(-1), "parallel_mcp_image_search");

  const preferZh = imageCandidates({ query: "故宫雪景" }, keyless, "prefer").map((c) => c.name);
  assert.equal(preferZh[0], "parallel_mcp_image_search");
  const stdZh = imageCandidates({ query: "故宫雪景" }, keyless, "standard").map((c) => c.name);
  assert.equal(stdZh[0], "serper_images");
  assert.ok(stdZh.indexOf("parallel_mcp_image_search") < stdZh.indexOf("octen_image_search"));

  const safeOnly = imageCandidates({ query: "golden retriever", safesearch: "off" }, keyless).map((c) => c.name);
  assert.deepEqual(safeOnly.slice(0, 2), ["brave_image_search", "octen_image_search"]);
  assert.equal(safeOnly.includes("parallel_mcp_image_search"), false);
});

test("Brave explicit language mapping translates ja->jp, pt-BR->pt-br, no->nb and omits unsupported languages/countries", () => {
  const jaBrave = autoCandidates("exact", "balanced", { query: "test", language: "ja" })
    .find((c) => c.name === "brave_web_search")?.nativeArguments;
  assert.equal(jaBrave?.searchLang, "jp");
  assert.equal(jaBrave?.country, undefined);

  const ptBrBrave = autoCandidates("general", "balanced", { query: "test", language: "pt-BR" })
    .find((c) => c.name === "brave_web_search")?.nativeArguments;
  assert.equal(ptBrBrave?.searchLang, "pt-br");
  assert.equal(ptBrBrave?.country, "BR");

  const filBrave = autoCandidates("general", "balanced", { query: "test", language: "fil-SG" })
    .find((c) => c.name === "brave_web_search")?.nativeArguments;
  assert.equal(filBrave?.searchLang, undefined);
  assert.equal(filBrave?.country, undefined);

  const jaImg = imageCandidates({ query: "kyoto", language: "ja" })
    .find((c) => c.name === "brave_image_search")?.nativeArguments;
  assert.equal(jaImg?.searchLang, "jp");
  const filImg = imageCandidates({ query: "manila", language: "fil" })
    .find((c) => c.name === "brave_image_search")?.nativeArguments;
  assert.equal(filImg?.searchLang, undefined);
});

