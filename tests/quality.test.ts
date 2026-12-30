import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { cacheKey, ResultCache } from "../src/cache.js";
import { TargetPageError } from "../src/errors.js";
import { cleanExcerpt, compileQueryMatcher, focusExcerpt, queryTerms } from "../src/excerpt.js";
import { FetchCoordinator } from "../src/fetch-cache.js";
import { isUsableFetchResult, isUsableFetchText, readableFetchOutput, truncateBody } from "../src/fetching.js";
import { canonicalUrl, dedupeItems, nearDuplicateKey } from "../src/merge.js";
import {
  assessSearchQuality, assessSearchScope, capSearchOutput, filterOutputByDomains, hasContextContent,
} from "../src/result-postprocess.js";
import { extractUpstreamSearchItems } from "../src/rest/normalize.js";
import { autoCandidates } from "../src/routes.js";
import { safeSlice } from "../src/shape.js";
import { SearchToolkit } from "../src/toolkit.js";

type Json = Record<string, unknown>;

test("excerpts lose page furniture but keep their words", () => {
  const raw = [
    "SQLite #",
    "copy",
    "| --- | --- |",
    "import  sqlite  from 'node:sqlite';",
    "![logo](https://x/logo.png) See the [docs](https://nodejs.org/api) for details.",
    "Table of contents",
  ].join("\n");
  assert.equal(cleanExcerpt(raw), "SQLite\nimport sqlite from 'node:sqlite';\nSee the docs for details.");
});

test("query terms cover Latin words and Chinese character pairs, without operators", () => {
  assert.deepEqual(queryTerms('"database is locked" sqlite site:stackoverflow.com'), ["database", "locked", "sqlite"]);
  assert.deepEqual(queryTerms("地铁开通"), ["地铁", "铁开", "开通"]);
});

test("context rejects empty grounding and excerpt and URL identity preserve their boundaries", () => {
  assert.equal(hasContextContent({ content: [{ type: "text", text: "" }] }), false);
  assert.equal(hasContextContent({ content: [{ type: "text", text: "An answer" }] }), true);
  assert.equal(hasContextContent({ structuredContent: { data: { grounding: { generic: [null, {}] } } } }), false);
  assert.equal(hasContextContent({ structuredContent: { data: { grounding: { generic: [{ url: "https://example.com" }] } } } }), true);
  assert.notEqual(canonicalUrl("https://example.com/?a=1%26b%3D2"), canonicalUrl("https://example.com/?a=1&b=2"));
  for (let max = 1; max <= 50; max += 1) {
    const excerpt = focusExcerpt(`Intro. ${"words ".repeat(12)} keyword ${"extras ".repeat(12)}. End.`, "keyword", max);
    assert.ok(excerpt.length <= max, `excerpt exceeded ${max} characters`);
  }
});

test("a long excerpt keeps the sentences that mention the query", () => {
  const text = [
    "Node.js ships a built-in database module.",
    "Filler sentence about unrelated release logistics.",
    "Another filler sentence about governance and meetings.",
    "WAL mode lets readers proceed while one writer commits.",
    "Closing remarks about the documentation site.",
  ].join(" ");
  const focused = focusExcerpt(text, "sqlite WAL readers", 110);
  assert.match(focused, /WAL mode lets readers/);
  assert.doesNotMatch(focused, /governance/);
  assert.ok(focused.length <= 120, focused);
  // Without a matching term it falls back to the head.
  assert.match(focusExcerpt(text, "kubernetes", 60), /^Node\.js ships/);
});

test("different releases, mirrors and questions retain their own excerpts", () => {
  const items = dedupeItems([
    { title: "SQLite | Node.js v24.13.1 Documentation", url: "https://nodejs.org/download/release/v24.13.1/docs/api/sqlite.html", text: "a" },
    { title: "SQLite | Node.js v24.17.0 Documentation", url: "https://nodejs.org/dist/v24.17.0/docs/api/sqlite.html", text: "b" },
    { title: "如何评价 DeepSeek V4.1 Flash？", url: "https://www.zhihu.com/question/1", text: "c" },
    { title: "如何评价 DeepSeek V4.2 Flash？", url: "https://www.zhihu.com/question/2", text: "d" },
  ]);
  assert.deepEqual(items.map((item) => item.text), ["a", "b", "c", "d"]);
  assert.notEqual(nearDuplicateKey({ title: "Pricing", url: "https://a.com/x" }), nearDuplicateKey({ title: "Pricing", url: "https://a.com/y" }));
});

test("AnySearch Markdown results are parsed into items with dates", () => {
  const items = extractUpstreamSearchItems("search", {
    content: [{ type: "text", text: "## Search Results (2 results, 10ms)\n\n### 1. 深圳地铁16号线二期年内开通\n- **URL**: https://www.lg.gov.cn/a.html\n- 工程将于年内开通 date: Aug 25, 2025\n\n### 2. Second\n- **URL**: https://example.com/b\n- body text\n" }],
  });
  assert.deepEqual(items, [
    { title: "深圳地铁16号线二期年内开通", url: "https://www.lg.gov.cn/a.html", text: "工程将于年内开通", date: "Aug 25, 2025" },
    { title: "Second", url: "https://example.com/b", text: "body text" },
  ]);
  const current = extractUpstreamSearchItems("search", {
    content: [{ type: "text", text: "### 1. Test\n- **URL**: https://example.com/a\n- **Published**: 2026-12-04\n- New text" }],
  });
  assert.deepEqual(current, [{ title: "Test", url: "https://example.com/a", text: "New text", date: "2026-12-04" }]);
});

test("cache keys ignore argument order and undefined fields", () => {
  assert.equal(cacheKey("search_auto", { query: "q", mode: "general", freshness: undefined }), cacheKey("search_auto", { mode: "general", query: "q" }));
  assert.notEqual(cacheKey("search_auto", { query: "q" }), cacheKey("search_auto", { query: "r" }));
});

async function withRest(
  providers: Record<string, string>,
  respond: (host: string) => Response,
  run: (toolkit: SearchToolkit, hits: Record<string, number>) => Promise<void>,
  extra: Json = {},
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "search-toolkit-quality-"));
  const configPath = join(directory, "providers.json");
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    statePath: join(directory, "state.db"),
    ...extra,
    providers: Object.fromEntries(Object.entries(providers).map(([name, adapter]) => [name, {
      enabled: true, auto: ["search", "fetch"], keys: ["k1-123456"], integration: { kind: "rest", adapter },
    }])),
  }));
  const original = globalThis.fetch;
  const hits: Record<string, number> = {};
  globalThis.fetch = async (input) => {
    const host = new URL(String(input)).hostname;
    hits[host] = (hits[host] ?? 0) + 1;
    return respond(host);
  };
  const toolkit = new SearchToolkit(configPath);
  try {
    await toolkit.initialize();
    await run(toolkit, hits);
  } finally {
    globalThis.fetch = original;
    await toolkit.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

const braveOk = () => new Response(JSON.stringify({ web: { results: [{ url: "https://ok.example/", title: "OK result", description: "d" }] } }), { status: 200 });

test("a repeated search is answered from the cache and says how old it is", async () => {
  await withRest({ brave: "brave" }, braveOk, async (toolkit, hits) => {
    const first = await toolkit.callTool("search_auto", { query: "same question" }) as {
      content: Array<{ text: string }>;
      structuredContent: { searchAuto: Json };
    };
    const second = await toolkit.callTool("search_auto", { query: "same question" }) as {
      content: Array<{ text: string }>;
      structuredContent: { searchAuto: Json };
    };
    assert.equal(hits["api.search.brave.com"], 1);
    assert.equal(first.content[0]?.text, "[route brave/brave_web_search]");
    assert.equal(first.structuredContent.searchAuto.cached, undefined);
    assert.match(second.content[0]?.text ?? "", /^\[route brave\/brave_web_search \| cached \d+s\]$/);
    assert.match(String(second.structuredContent.searchAuto.cached), /^\d+s$/);
    assert.equal(second.content[1]?.text, first.content[1]?.text);
    await toolkit.callTool("search_auto", { query: "same question", limit: 3 });
    assert.equal(hits["api.search.brave.com"], 2, "different arguments are a different answer");
  });
});

test("search singleflight separates keyless policies and cached answers use the caller's preset", async () => {
  await withRest({ brave: "brave" }, braveOk, async (toolkit, hits) => {
    const args = { query: "shared question", quality: "balanced", crossCheck: false };
    const run = async (routingPreset: "economy" | "balanced" | "quality" | "thorough") => {
      const output = await toolkit.callTool("search_auto", args, { routingPreset }) as { structuredContent: { searchAuto: Json } };
      return output.structuredContent.searchAuto;
    };
    const [economy, balanced] = await Promise.all([run("economy"), run("balanced")]);
    assert.equal(hits["api.search.brave.com"], 2);
    assert.equal(economy.preset, "economy");
    assert.equal(Object.hasOwn(balanced, "preset"), false);
    assert.equal((await run("quality")).preset, "quality");
    const thorough = await run("thorough");
    assert.equal(thorough.preset, "thorough");
    assert.match(String(thorough.cached), /^\d+s$/);
    assert.equal(hits["api.search.brave.com"], 3);
  });
});

test("the cache can be turned off in config", async () => {
  await withRest({ brave: "brave" }, braveOk, async (toolkit, hits) => {
    await toolkit.callTool("search_auto", { query: "q" });
    await toolkit.callTool("search_auto", { query: "q" });
    assert.equal(hits["api.search.brave.com"], 2);
    assert.deepEqual((toolkit.status() as { cache: Json }).cache, { enabled: false });
  }, { cache: { enabled: false } });
});

test("a cached page serves the next offset without fetching again", async () => {
  const page = "readable sentence. ".repeat(400);
  await withRest({ parallel: "parallel" }, () => new Response(JSON.stringify({
    results: [{ url: "https://doc.example/", title: "Doc", full_content: page }], errors: [],
  }), { status: 200 }), async (toolkit, hits) => {
    await toolkit.callTool("fetch_auto", { url: "https://doc.example/", maxChars: 1000 });
    const next = await toolkit.callTool("fetch_auto", { url: "https://doc.example/", maxChars: 1000, offset: 1000 }) as {
      content: Array<{ text: string }>;
      structuredContent: { searchAuto: Json };
    };
    assert.equal(hits["api.parallel.ai"], 1);
    assert.match(next.content[0]?.text ?? "", /\| cached \d+s\]$/);
    assert.match(String(next.structuredContent.searchAuto.cached), /^\d+s$/);
  });
});

test("a provider failing repeatedly right now is tried after its healthy peers", async () => {
  await withRest({ parallel: "parallel", brave: "brave" }, (host) => {
    if (host === "api.parallel.ai") {
      return new Response("unavailable", { status: 503 });
    }
    return braveOk();
  }, async (toolkit, hits) => {
    await toolkit.callTool("search_auto", { query: "one" });
    await toolkit.callTool("search_auto", { query: "two" });
    assert.equal(hits["api.parallel.ai"], 2);
    // Two failures in a row: Parallel is now flaky, so Brave answers without Parallel being called.
    const third = await toolkit.callTool("search_auto", { query: "three" }) as { structuredContent: { route: Json } };
    assert.equal(third.structuredContent.route.provider, "brave");
    assert.equal(hits["api.parallel.ai"], 2);
    const status = toolkit.status() as { providers: Array<{ name: string; recentFailure?: number }> };
    assert.ok((status.providers.find((item) => item.name === "parallel")?.recentFailure ?? 0) >= 0.5);
  });
});

test("Octen sends its native filters, restores spacing, and treats a business error code as a failure", async () => {
  const { OctenAdapter, spaced } = await import("../src/rest/providers/octen.js");
  assert.equal(spaced("Shorncliffe,Brisbane,Queensland.The pier is 1,000 m; U.S. law.It"), "Shorncliffe, Brisbane, Queensland. The pier is 1,000 m; U.S. law. It");
  const original = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  let reply: Record<string, unknown> = {
    code: 0,
    data: { results: [{ title: "Pier", url: "https://example.com/pier", highlight: "Reopened in 2016.It hosts a dinner.", time_published: "2024-10-15T00:00:00Z" }] },
  };
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(JSON.stringify(reply), { status: 200 });
  };
  try {
    const adapter = new OctenAdapter();
    const config = { enabled: true, auto: [], keys: ["k"], integration: { kind: "rest", adapter: "octen" } } as never;
    const result = await adapter.call("octen_search", { query: "pier", limit: 3, freshness: "week", includeDomains: ["example.com"], language: ["zh"] }, "k", config) as { items: Array<{ text: string; date?: string }> };
    assert.deepEqual(bodies[0], { query: "pier", count: 3, include_domains: ["example.com"], language: ["zh"], time_range: "week" });
    assert.equal(result.items[0]?.text, "Reopened in 2016. It hosts a dinner.");
    assert.equal(result.items[0]?.date, "2024-10-15");
    reply = {
      code: 0,
      data: { results: [], subjects: [{ url: "https://omitted.example/forbidden" }] },
      meta: { usage: { num_search_queries: 1, full_content_extra_count: 0 } },
    };
    const scoped = await adapter.call("octen_news_search", {
      query: "pier", includeDomains: ["example.com"], subjects: true,
    }, "k", config) as Json;
    assert.deepEqual(bodies[1]?.subjects, { enable: false });
    assert.equal(scoped.subjects, undefined);
    assert.deepEqual(scoped.usage, { num_search_queries: 1, full_content_extra_count: 0 });
    reply = { code: 403, msg: "Insufficient balance in account" };
    await assert.rejects(adapter.call("octen_search", { query: "pier" }, "k", config), (error: { status?: number }) => error.status === 402);
  } finally {
    globalThis.fetch = original;
  }
});

test("search_images searches by image through Google Lens and explains an empty answer", async () => {
  const { imageCandidates } = await import("../src/routes.js");
  assert.deepEqual(imageCandidates({ imageUrl: " https://example.com/a.jpg ", limit: 5 }), [
    { name: "serper_lens", nativeArguments: { url: "https://example.com/a.jpg", limit: 5 } },
    { name: "octen_image_search", nativeArguments: { imageUrl: "https://example.com/a.jpg", limit: 5 } },
  ]);
  assert.equal(imageCandidates({ query: "pier" })[0]?.name, "parallel_image_search");
  assert.equal(imageCandidates({ query: "码头" })[0]?.name, "serper_images");
  assert.equal(imageCandidates({ query: "pier", language: "en" })[0]?.name, "brave_image_search");
  assert.equal(imageCandidates({ query: "pier", safesearch: "strict" })[0]?.name, "brave_image_search");
  const { SerperAdapter, LENS_NO_MATCHES } = await import("../src/rest/providers/serper.js");
  const original = globalThis.fetch;
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  let organic: unknown[] = [
    { title: "Pier at dusk", source: "Example News", link: "https://news.example/pier", imageUrl: "x-raw-image:///abc", thumbnailUrl: "https://gstatic.example/t.jpg" },
    { title: "Pier photo", source: "Photos", link: "https://photos.example/p", imageUrl: "https://photos.example/p.jpg", thumbnailUrl: "https://gstatic.example/u.jpg" },
  ];
  globalThis.fetch = async (url, init) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return new Response(JSON.stringify({ organic, credits: 3 }), { status: 200 });
  };
  try {
    const adapter = new SerperAdapter();
    const lens = adapter.tools().find((tool) => tool.name === "serper_lens");
    assert.equal((lens?.inputSchema.properties?.limit as { maximum: number } | undefined)?.maximum, 50);
    const found = await adapter.call("serper_lens", { url: "https://example.com/a.jpg", limit: 5 }, "k") as { items: Array<{ url: string; imageUrl: string; source?: string }> };
    assert.deepEqual(sent[0], { url: "https://google.serper.dev/lens", body: { url: "https://example.com/a.jpg" } });
    assert.deepEqual(found.items.map((item) => [item.url, item.imageUrl, item.source]), [
      ["https://news.example/pier", "https://gstatic.example/t.jpg", "Example News"],
      ["https://photos.example/p", "https://photos.example/p.jpg", "Photos"],
    ]);
    organic = Array.from({ length: 51 }, (_, index) => ({ link: `https://example.com/result/${index}` }));
    const capped = await adapter.call("serper_lens", { url: "https://example.com/a.jpg", limit: 50 }, "k") as { items: unknown[] };
    assert.equal(capped.items.length, 50);
    organic = [];
    assert.deepEqual(await adapter.call("serper_lens", { url: "https://example.com/b.jpg" }, "k"), { items: [], warnings: [LENS_NO_MATCHES] });
  } finally {
    globalThis.fetch = original;
  }
});

test("a time-bounded request sends Exa to native exa_search and legacy advanced tool with a publish-date filter", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-15T12:00:00Z") });
  const since = "2026-10-08";
  const official = autoCandidates("official", "balanced", { query: "Node.js release schedule", freshness: "week" });
  assert.equal(official[0]?.name, "exa_search");
  assert.equal(official[0]?.nativeArguments?.startPublishedDate, since);
  assert.equal(official[1]?.name, "exa_web_search_advanced_exa");
  assert.equal(official[1]?.nativeArguments?.startPublishedDate, since);
  assert.equal(official[1]?.nativeArguments?.objective, undefined);
  const scholarMax = autoCandidates("scholar", "max", { query: "retrieval augmented generation", freshness: "year" });
  assert.equal(scholarMax[0]?.name, "exa_search");
  assert.equal(scholarMax[0]?.nativeArguments?.type, "auto");
  assert.equal(scholarMax[0]?.nativeArguments?.category, "publication");
  assert.equal(scholarMax[0]?.nativeArguments?.startPublishedDate, "2025-10-15");
  assert.equal(scholarMax[1]?.name, "exa_web_search_advanced_exa");
  assert.equal(scholarMax[1]?.nativeArguments?.startPublishedDate, "2025-10-15");
  assert.equal(scholarMax[1]?.nativeArguments?.objective, undefined);
  const plain = autoCandidates("scholar", "max", { query: "retrieval augmented generation" });
  assert.equal(plain[0]?.name, "parallel_search");
  const exa = plain.find((candidate) => candidate.name === "exa_web_search_exa");
  assert.ok(exa);
  assert.equal(exa.nativeArguments?.startPublishedDate, undefined);
  assert.match(String(exa.nativeArguments?.objective), /retrieval augmented generation/);
});

function assertNoLoneSurrogates(value: string): void {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      assert.ok(next >= 0xdc00 && next <= 0xdfff, `lone high surrogate at index ${i}`);
      i += 1;
    } else {
      assert.ok(code < 0xdc00 || code > 0xdfff, `lone low surrogate at index ${i}`);
    }
  }
}

test("queryTerms keeps 2-char technical terms and strips search operators while focusExcerpt uses word boundaries and windowAroundMatch", () => {
  assert.deepEqual(
    queryTerms("Go AI TS C# v2 is in to after:2025-01-01 filetype:pdf lang:zh"),
    ["go", "ai", "ts", "c#", "v2"],
  );

  // Word-boundary matching: "log" must not match "blog" or "technology".
  const boundaryText = [
    "Our engineering blog explores modern web technology trends in depth.",
    "Another long blog post about distributed systems and cloud technology.",
    "Enable structured log rotation to prevent disk exhaustion on production nodes.",
  ].join(" ");
  const focusedBoundary = focusExcerpt(boundaryText, "log", 95);
  assert.match(focusedBoundary, /structured log rotation/);
  assert.doesNotMatch(focusedBoundary, /engineering blog/);

  // Short 0-hit opening segment + long matching segment (> max) must trigger windowAroundMatch around the densest cluster.
  const longMatch = [
    "Intro header.",
    `${"unrelated preamble words ".repeat(15)}WAL checkpoint latency drops sharply with SQLite synchronous normal mode${" trailing filler text".repeat(15)}.`,
  ].join(" ");
  const windowed = focusExcerpt(longMatch, "SQLite WAL checkpoint", 120);
  assert.match(windowed, /WAL checkpoint/);
  assert.match(windowed, /SQLite/);

  // Surrogate-pair safety on safeSlice and focusExcerpt.
  const emojiText = `${"alpha 🚀 ".repeat(12)}target 🚀 keyword ${"beta 🚀 ".repeat(12)}`;
  for (let cut = 1; cut < 30; cut += 1) {
    assertNoLoneSurrogates(safeSlice(emojiText, 0, cut));
    assertNoLoneSurrogates(safeSlice(emojiText, cut));
  }
  assertNoLoneSurrogates(focusExcerpt(emojiText, "target keyword", 55));
});

test("truncateBody and filterTextBySection parse Setext headings, skip frontmatter/code fences, prioritize exact headings, and avoid empty blocks", () => {
  const doc = [
    "---",
    "title: Auth",
    "---",
    "Auth Overview",
    "=============",
    "Top-level intro.",
    "",
    "## Authentication Setup",
    "Substring heading body.",
    "",
    "```bash",
    "## Auth",
    "# comment inside code fence",
    "```",
    "",
    "Auth",
    "----",
    "Exact Setext auth section body with token details.",
    "",
    "## Next Topic",
    "Unrelated footer.",
  ].join("\n");

  const exact = truncateBody({ content: [{ type: "text", text: doc }] }, 500, { section: "Auth" }) as {
    content: Array<{ text: string }>;
  };
  assert.equal(exact.content[0]?.text, "Auth\n----\nExact Setext auth section body with token details.");

  // Surrogate-pair safety and no empty text blocks emitted when offset lands on a block boundary.
  const emojiPage = `${"hello 🚀 world ".repeat(10)}`;
  const cut = truncateBody({ content: [{ type: "text", text: emojiPage }] }, 25, { offset: 7 }) as {
    content: Array<{ text: string }>;
  };
  assertNoLoneSurrogates(cut.content[0]?.text ?? "");
  assert.ok((cut.content[0]?.text ?? "").length > 0);

  // When offset skips block 0 completely, block 0 is omitted rather than emitting an empty text block.
  const multiBlock = truncateBody({
    content: [
      { type: "text", text: "0123456789" },
      { type: "text", text: "abcdefghij" },
    ],
  }, 5, { offset: 10 }, "readable", { section: "API" }) as { content: Array<{ text: string }> };
  assert.equal(multiBlock.content[0]?.text, "abcde");
  assert.match(multiBlock.content[1]?.text ?? "", /pass offset=15 with section="API"/);
});

test("isUsableFetchText rejects 2-4KB Cloudflare/WAF interstitials while passing substantive articles that quote challenge phrases", () => {
  const wafPage = [
    "Just a moment... Enable JavaScript and cookies to continue.",
    "Checking if the site connection is secure.",
    "Performance & security by Cloudflare.",
    "Cloudflare Ray ID: 8a1b2c3d4e5f6789",
    "Why have I been blocked? This website is using a security service to protect itself from online attacks.",
    "nav ".repeat(500),
  ].join("\n");
  assert.ok(wafPage.length > 1_500 && wafPage.length < 6_000);
  assert.equal(isUsableFetchText(wafPage), false);
  const paddedChallenge = `Verify you are human${" ".repeat(6_000)}Checking if the site connection is secure.`;
  assert.equal(isUsableFetchText(paddedChallenge), false);
  assert.throws(
    () => isUsableFetchResult({ content: [{ type: "text", text: paddedChallenge }] }),
    (error: unknown) => error instanceof TargetPageError && error.pageStatus === 403,
  );
  const short = { content: [{ type: "text", text: "Dummy PDF file" }] };
  assert.equal(isUsableFetchResult(short, "https://example.com/document.pdf"), true);
  assert.equal(isUsableFetchResult(short, "https://example.com/page"), false);
  assert.equal(isUsableFetchText("No content found", "https://example.com/document.pdf"), false);
  assert.equal(isUsableFetchText("本次系统维护已经结束。"), true);

  const realArticle = [
    "# Debugging HTTP Clients Behind Edge Firewalls",
    "",
    'When testing resilient web fetchers, you may occasionally encounter interstitial shells containing "Just a moment... Enable JavaScript and cookies" returned by edge proxies.',
    "",
    ...Array.from({ length: 24 }, (_, idx) =>
      `Paragraph ${idx + 1}: Production crawlers distinguish real documentation pages from edge challenges by checking substantive prose density across multiple coherent paragraphs.`,
    ),
  ].join("\n");
  assert.ok(realArticle.length > 2_000 && realArticle.length < 6_000);
  assert.equal(isUsableFetchText(realArticle), true);
});

test("readableFetchOutput ignores bare numeric counts while extracting explicit HTTP page statuses", () => {
  assert.throws(
    () => readableFetchOutput({
      content: [{ type: "text", text: JSON.stringify({ success: false, error: "failed to parse 404 items in payload" }) }],
    }),
    (err: unknown) => err instanceof TargetPageError && err.pageStatus === undefined,
  );

  assert.throws(
    () => readableFetchOutput({
      content: [{ type: "text", text: JSON.stringify({ success: false, error: "HTTP 404 Not Found" }) }],
    }),
    (err: unknown) => err instanceof TargetPageError && err.pageStatus === 404,
  );
});

test("ResultCache enforces maxEntries and maxTotalBytes eviction, deletes corrupt rows, and clamps backward clock skew", (t) => {
  const baseNow = Date.parse("2026-10-15T12:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: baseNow });
  const dir = mkdtempSync(join(tmpdir(), "search-toolkit-cache-limits-"));
  const dbPath = join(dir, "cache.db");
  const cache = new ResultCache(dbPath, { maxEntries: 2, maxTotalBytes: 200 });
  try {
    cache.set("k1", { v: "a".repeat(30) }, 60_000);
    t.mock.timers.tick(10);
    cache.set("k2", { v: "b".repeat(30) }, 60_000);
    t.mock.timers.tick(10);
    cache.set("k3", { v: "c".repeat(30) }, 60_000);
    // maxEntries=2 evicts oldest key k1.
    assert.equal(cache.get("k1"), undefined);
    assert.ok(cache.get("k2"));
    assert.ok(cache.get("k3"));

    // maxTotalBytes=200 evicts oldest entries while preserving the newly written key.
    t.mock.timers.tick(10);
    cache.set("k4", { v: "d".repeat(160) }, 60_000);
    assert.equal(cache.get("k2"), undefined);
    assert.equal(cache.get("k3"), undefined);
    assert.deepEqual(cache.get("k4")?.value, { v: "d".repeat(160) });
    cache.close();

    // Corrupt JSON row is deleted on read, and future created_at clamps ageMs to 0.
    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb.prepare("INSERT INTO result_cache(key, value, created_at, expires_at) VALUES (?, ?, ?, ?)")
        .run("corrupt", "{bad-json", baseNow, baseNow + 60_000);
      rawDb.prepare("INSERT INTO result_cache(key, value, created_at, expires_at) VALUES (?, ?, ?, ?)")
        .run("future", JSON.stringify({ ok: true }), baseNow + 50_000, baseNow + 120_000);
    } finally {
      rawDb.close();
    }

    const reopened = new ResultCache(dbPath);
    try {
      assert.equal(reopened.get("corrupt"), undefined);
      const futureHit = reopened.get("future");
      assert.equal(futureHit?.ageMs, 0);
      assert.deepEqual(futureHit?.value, { ok: true });
      const checkDb = new DatabaseSync(dbPath);
      try {
        assert.equal(checkDb.prepare("SELECT key FROM result_cache WHERE key = ?").get("corrupt"), undefined);
        const warmed = checkDb.prepare("SELECT bytes FROM result_cache WHERE key = ?").get("future");
        assert.equal(warmed?.bytes, null, "a warm reopen must not scan and backfill rows");
      } finally {
        checkDb.close();
      }
      reopened.close();
      assert.doesNotThrow(() => reopened.close());
    } finally {
      reopened.close();
    }
  } finally {
    cache.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coversRequest refetches for capped readers (parallel) on section/offset while serving uncapped readers (you) from cache", async () => {
  const fullDoc = [
    "# Full Document",
    "Intro paragraph with plenty of readable content to pass the usable fetch threshold easily. ".repeat(12),
    "",
    "## Details",
    "Detailed section content that lives well past the first 800 characters of the page. ".repeat(12),
  ].join("\n");

  // 1. Capped reader (parallel): honors max_chars_per_result so initial cache entry does NOT cover section or later offset.
  const dir1 = mkdtempSync(join(tmpdir(), "search-toolkit-capped-"));
  const config1 = join(dir1, "providers.json");
  writeFileSync(config1, JSON.stringify({
    version: 2,
    statePath: join(dir1, "state.db"),
    providers: {
      parallel: { enabled: true, auto: ["fetch"], keys: ["k1-123456"], integration: { kind: "rest", adapter: "parallel" } },
    },
  }));
  const original = globalThis.fetch;
  let parallelHits = 0;
  globalThis.fetch = async (_input, init) => {
    parallelHits += 1;
    const body = JSON.parse(String(init?.body)) as { advanced_settings?: { full_content?: { max_chars_per_result?: number } } };
    const cap = body.advanced_settings?.full_content?.max_chars_per_result ?? fullDoc.length;
    return Response.json({
      results: [{ url: "https://doc.example/capped", title: "Capped Doc", full_content: fullDoc.slice(0, cap) }],
      errors: [],
    });
  };
  const cappedToolkit = new SearchToolkit(config1);
  try {
    await cappedToolkit.initialize();
    await cappedToolkit.callTool("fetch_auto", { url: "https://doc.example/capped", maxChars: 600 });
    assert.equal(parallelHits, 1);
    await cappedToolkit.callTool("fetch_auto", { url: "https://doc.example/capped", maxChars: 600, offset: 900 });
    assert.equal(parallelHits, 2, "capped reader must refetch when offset exceeds cached slice");
    await cappedToolkit.callTool("fetch_auto", { url: "https://doc.example/capped", maxChars: 600, section: "Details" });
    assert.equal(parallelHits, 3, "capped reader must refetch when section requests full document");
  } finally {
    globalThis.fetch = original;
    await cappedToolkit.close();
    rmSync(dir1, { recursive: true, force: true });
  }

  // 2. Uncapped reader (you_contents): single fetch covers subsequent section and offset reads from cache.
  let youHits = 0;
  await withRest({ you: "you" }, () => {
    youHits += 1;
    return Response.json({
      url: "https://doc.example/uncapped",
      title: "Uncapped Doc",
      contents: { markdown: fullDoc },
    });
  }, async (toolkit) => {
    await toolkit.callTool("fetch_auto", { url: "https://doc.example/uncapped", maxChars: 600 });
    const sectioned = await toolkit.callTool("fetch_auto", {
      url: "https://doc.example/uncapped", maxChars: 600, section: "Details",
    }) as { content: Array<{ text: string }> };
    const paged = await toolkit.callTool("fetch_auto", {
      url: "https://doc.example/uncapped", maxChars: 600, offset: 900,
    }) as { content: Array<{ text: string }>; structuredContent: { searchAuto: Json } };
    assert.equal(youHits, 1, "uncapped reader serves section and offset directly from cache");
    assert.match(sectioned.content[1]?.text ?? "", /## Details/);
    assert.match(paged.content[0]?.text ?? "", /\| cached \d+s\]$/);
    assert.match(String(paged.structuredContent.searchAuto.cached), /^\d+s$/);
  });
});

test("ResultCache compresses payloads >8KiB, supports stale-if-error, LRU eviction, stats, and read-only legacy compatibility", (t) => {
  const baseNow = Date.parse("2026-10-15T12:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: baseNow });
  const dir = mkdtempSync(join(tmpdir(), "search-toolkit-cache-v2-"));
  const dbPath = join(dir, "state.db");
  const db = new DatabaseSync(dbPath);
  try {
    // 1. Legacy result_cache rows remain readable even on a read-only database without any table rewrite.
    db.exec(`
      CREATE TABLE result_cache (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);
    const legacyValue = JSON.stringify({ text: "legacy-row-payload" });
    db.prepare("INSERT INTO result_cache(key, value, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .run("legacy-key", legacyValue, baseNow - 2_000, baseNow + 60_000);

    const readOnlyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const readOnlyCache = new ResultCache(readOnlyDb);
      assert.deepEqual(readOnlyCache.get("legacy-key")?.value, { text: "legacy-row-payload" });
      readOnlyCache.close();
    } finally {
      readOnlyDb.close();
    }

    // 2. Large (>8 KiB) payloads compress with Brotli in result_cache_v2 (stored_bytes < raw_bytes).
    const cache = new ResultCache(db, { maxEntries: 10, maxTotalBytes: 200_000 });
    assert.deepEqual(cache.get("legacy-key")?.value, { text: "legacy-row-payload" });
    const bigText = "Search Toolkit compressed payload line with repeating structured markdown content.\n".repeat(250);
    cache.set("big-br", { text: bigText }, 30_000, undefined, { staleTtlMs: 120_000 });
    const meta = db.prepare("SELECT codec, raw_bytes, stored_bytes, revision FROM result_cache_v2 WHERE key = ?").get("big-br") as {
      codec: string; raw_bytes: number; stored_bytes: number; revision: number;
    };
    assert.equal(meta.codec, "br");
    assert.ok(meta.raw_bytes > 8 * 1024);
    assert.ok(meta.stored_bytes < meta.raw_bytes);
    assert.equal(meta.revision, 1);
    assert.deepEqual(cache.get("big-br")?.value, { text: bigText });

    // Deflate codec works identically and stats() reports fresh/compressed totals.
    const deflateCache = new ResultCache(db, { codec: "deflate" });
    deflateCache.set("big-deflate", { text: bigText }, 30_000);
    const defMeta = db.prepare("SELECT codec FROM result_cache_v2 WHERE key = ?").get("big-deflate") as { codec: string };
    assert.equal(defMeta.codec, "deflate");
    assert.deepEqual(deflateCache.get("big-deflate")?.value, { text: bigText });
    assert.ok(deflateCache.stats().compressedEntries >= 2);
    deflateCache.close();

    // 3. Stale-if-error: past fresh_until, get() misses while getStale() serves within maxStaleMs.
    t.mock.timers.tick(35_000);
    assert.equal(cache.get("big-br"), undefined);
    const staleHit = cache.getStale("big-br", 60_000);
    assert.equal(staleHit?.stale, true);
    assert.equal(staleHit?.staleAgeMs, 5_000);
    assert.deepEqual(staleHit?.value, { text: bigText });
    assert.equal(cache.getStale("big-br", 4_000), undefined, "exceeds caller maxStaleMs");
    assert.ok(cache.stats().staleEntries >= 1);

    // Past stale_until, getStale() returns undefined.
    t.mock.timers.tick(125_000);
    assert.equal(cache.getStale("big-br", 600_000), undefined);

    // 4. Corrupt compressed payload or decompression exceeding maxOutputLength is deleted safely.
    db.prepare(`
      INSERT INTO result_cache_v2(key, codec, payload, raw_bytes, stored_bytes, created_at, fresh_until, stale_until, last_accessed_at, revision)
      VALUES ('corrupt-br', 'br', ?, 100, 10, ?, ?, ?, ?, 1)
    `).run(Buffer.from("not-valid-brotli"), Date.now(), Date.now() + 60_000, Date.now() + 120_000, Date.now());
    assert.equal(cache.get("corrupt-br"), undefined);
    assert.equal(db.prepare("SELECT key FROM result_cache_v2 WHERE key = 'corrupt-br'").get(), undefined);

    const tinyLimitCache = new ResultCache(db, { maxDecompressedBytes: 512 });
    cache.set("too-expanded", { text: bigText }, 60_000);
    assert.equal(tinyLimitCache.get("too-expanded"), undefined);
    tinyLimitCache.close();

    // 5. LRU eviction protects recently read hot keys ahead of cold keys (and preserves the new write on clock skew).
    cache.clear();
    const lruCache = new ResultCache(db, { maxEntries: 2 });
    lruCache.set("hot", { v: 1 }, 60_000);
    t.mock.timers.tick(10);
    lruCache.set("cold", { v: 2 }, 60_000);
    t.mock.timers.tick(10);
    // Reading "hot" queues an LRU touch without taking a write lock; the subsequent set() flushes it before eviction.
    assert.deepEqual(lruCache.get("hot")?.value, { v: 1 });
    t.mock.timers.tick(10);
    lruCache.set("newest", { v: 3 }, 60_000);
    assert.deepEqual(lruCache.get("hot")?.value, { v: 1 });
    assert.equal(lruCache.get("cold"), undefined);
    assert.deepEqual(lruCache.get("newest")?.value, { v: 3 });

    const oneEntry = new ResultCache(db, { maxEntries: 1 });
    db.prepare("UPDATE result_cache_v2 SET created_at = ?, last_accessed_at = ? WHERE key = 'newest'")
      .run(Date.now() + 5_000, Date.now() + 5_000);
    oneEntry.set("clock-back", { text: "inserted after clock moved back" }, 60_000);
    assert.ok(oneEntry.get("clock-back"));
    assert.equal(oneEntry.get("newest"), undefined);
    oneEntry.close();
    lruCache.close();
    cache.close();
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FetchCoordinator never overwrites wider or uncapped cache entries with narrower capped entries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "search-toolkit-fetch-guard-"));
  const db = new DatabaseSync(join(dir, "state.db"));
  const cache = new ResultCache(db);
  const coordinator = new FetchCoordinator(cache, 60_000);
  const fullBody = "Full uncapped page body. ".repeat(60);
  const makeOutput = (provider: string, text: string) => ({
    content: [
      { type: "text", text: JSON.stringify({ searchToolkitRoute: { provider, tool: `${provider}_fetch` } }) },
      { type: "text", text },
    ],
    structuredContent: {
      route: { provider, tool: `${provider}_fetch`, upstreamTool: `${provider}_fetch` },
      searchAuto: { attempts: [{ provider, tool: `${provider}_fetch`, candidateRank: 1, outcome: "success" }] },
    },
  });
  try {
    // 1. Store an uncapped entry via you (providerCapped = false).
    await coordinator.fetchSingleUrl(
      "https://guard.example/doc",
      "balanced",
      800,
      {},
      false,
      async () => makeOutput("you", fullBody),
    );
    const key = cacheKey("fetch_auto:v4", { url: "https://guard.example/doc", quality: "balanced", keylessPolicy: "standard" });
    const uncappedEntry = cache.get(key)?.value as { providerCapped?: boolean };
    assert.equal(uncappedEntry.providerCapped, false);

    // Subsequent wider request hits the uncapped cache without calling upstream.
    let called = 0;
    const hit = await coordinator.fetchSingleUrl(
      "https://guard.example/doc",
      "balanced",
      4_000,
      {},
      false,
      async () => {
        called += 1;
        return makeOutput("parallel", fullBody.slice(0, 600));
      },
    ) as { content: Array<{ text: string }>; structuredContent: { searchAuto: Json } };
    assert.equal(called, 0);
    assert.match(hit.content[0]?.text ?? "", /^\[route you\/you_fetch \| cached \d+[sm]\]$/);
    assert.match(String(hit.structuredContent.searchAuto.cached), /^\d+[sm]$/);
    const scoped = await coordinator.fetchSingleUrl(
      "https://guard.example/doc", "balanced", 800, {}, false,
      async () => {
        called += 1;
        return makeOutput("you", fullBody);
      },
      undefined, { keylessPolicy: "prefer", preset: "economy" },
    ) as { structuredContent: { searchAuto: Json } };
    assert.equal(called, 1, "fetch must not share entries across keyless policies");
    assert.equal(scoped.structuredContent.searchAuto.preset, "economy");

    // 2. Concurrent capped fetches: narrower request finishes AFTER wider request and must not clobber wider cache entry.
    let resolveNarrow!: (val: unknown) => void;
    let resolveWide!: (val: unknown) => void;
    const narrowPromise = coordinator.fetchSingleUrl(
      "https://guard.example/race",
      "balanced",
      600,
      {},
      false,
      () => new Promise((resolve) => { resolveNarrow = resolve; }),
    );
    const widePromise = coordinator.fetchSingleUrl(
      "https://guard.example/race",
      "balanced",
      3_000,
      {},
      false,
      () => new Promise((resolve) => { resolveWide = resolve; }),
    );
    await Promise.resolve();
    resolveWide(makeOutput("parallel", "W".repeat(3_200)));
    await widePromise;
    resolveNarrow(makeOutput("parallel", "N".repeat(650)));
    await narrowPromise;

    const raceKey = cacheKey("fetch_auto:v4", { url: "https://guard.example/race", quality: "balanced", keylessPolicy: "standard" });
    const stored = cache.get(raceKey)?.value as { requestChars?: number; providerCapped?: boolean };
    assert.ok((stored.requestChars ?? 0) >= 3_001, "wider capped cache entry must survive a slower narrower finish");

    // A delayed uncapped response must not roll the snapshot back to an older document.
    const raceUrl = "https://guard.example/uncapped-race";
    const earlier = coordinator.fetchSingleUrl(raceUrl, "balanced", 500, {}, false,
      () => new Promise((resolve) => { resolveNarrow = resolve; }));
    const later = coordinator.fetchSingleUrl(raceUrl, "balanced", 1_000, {}, false, async () => makeOutput("you", "new text ".repeat(150)));
    await later;
    resolveNarrow(makeOutput("you", "old text ".repeat(150)));
    await earlier;
    const newest = await coordinator.fetchSingleUrl(raceUrl, "balanced", 500, {}, false,
      async () => { throw new Error("expected a cache hit"); }) as { content: Array<{ text: string }> };
    assert.match(newest.content[1]?.text ?? "", /^new text/);
  } finally {
    cache.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("quote checks ignore missing fields and domain filters preserve Brave grounding metadata", () => {
  const highlights = extractUpstreamSearchItems("web_search_advanced_exa", {
    structuredContent: { results: [
      { title: "Spec", url: "https://a.example/doc", highlights: ["first paragraph", "next section"] },
      { title: "Spec", url: "https://b.example/doc", highlights: ["paragraph next"] },
    ] },
  }, "exa");
  assert.equal(highlights?.[0]?.text, "first paragraph\nnext section");
  assert.deepEqual(highlights?.[0]?.highlights, ["first paragraph", "next section"]);
  const exact = assessSearchScope({ structuredContent: { data: { items: highlights } } }, ["paragraph next"], undefined, true) as {
    structuredContent: { data: { items: Array<{ url: string }> } };
  };
  assert.deepEqual(exact.structuredContent.data.items.map((item) => item.url), ["https://b.example/doc"]);

  const exactOutput = {
    content: [
      { type: "text", text: JSON.stringify({ searchToolkitRoute: { provider: "exa", tool: "exa_web_search_advanced_exa" } }) },
      { type: "text", text: "1. Missing fields" },
    ],
    structuredContent: {
      provider: "exa",
      data: {
        items: [
          { url: "https://a.example/no-title-text" },
          { url: "https://b.example/real", title: "Real undefined reference", text: "Explains JS undefined behavior" },
        ],
      },
    },
  };
  const filteredExact = assessSearchScope(exactOutput, ["UNDEFINED"], undefined, true) as {
    structuredContent: { data: { items: Array<{ url: string }> } };
  };
  assert.deepEqual(filteredExact.structuredContent.data.items.map((item) => item.url), ["https://b.example/real"]);

  // Brave LLM Context grounding filtering keeps matching generic/map/poi sources and filters sources map.
  const braveContext = {
    content: [
      { type: "text", text: JSON.stringify({ searchToolkitRoute: { provider: "brave", tool: "brave_llm_context" } }) },
      { type: "text", text: "raw context" },
    ],
    structuredContent: {
      provider: "brave",
      tool: "brave_llm_context",
      data: {
        grounding: {
          generic: [
            { url: "https://docs.python.org/3/", title: "Python Docs", snippets: ["keep"] },
            { url: "https://spam.example/x", title: "Spam", snippets: ["drop"] },
          ],
          map: [{ url: "https://docs.python.org/map", title: "Map" }],
          poi: { url: "https://spam.example/poi", title: "Drop POI" },
        },
        sources: {
          "https://docs.python.org/3/": { title: "Python Docs" },
          "https://docs.python.org/map": { title: "Map" },
          "https://spam.example/x": { title: "Spam" },
          "https://spam.example/poi": { title: "Drop POI" },
        },
      },
    },
  };
  const filteredBrave = filterOutputByDomains(braveContext, ["docs.python.org"], []) as {
    structuredContent: {
      provider: string;
      data: {
        grounding: { generic: Array<{ url: string }>; map: Array<{ url: string }>; poi?: unknown };
        sources: Record<string, unknown>;
      };
    };
  };
  assert.equal(filteredBrave.structuredContent.provider, "brave");
  assert.deepEqual(filteredBrave.structuredContent.data.grounding.generic.map((g) => g.url), ["https://docs.python.org/3/"]);
  assert.deepEqual(filteredBrave.structuredContent.data.grounding.map.map((m) => m.url), ["https://docs.python.org/map"]);
  assert.equal(filteredBrave.structuredContent.data.grounding.poi, undefined);
  assert.deepEqual(Object.keys(filteredBrave.structuredContent.data.sources).sort(), [
    "https://docs.python.org/3/",
    "https://docs.python.org/map",
  ]);

  // No-grounding fallback preserves structured metadata (provider/tool/keySlot) while clearing data.items.
  const noGrounding = {
    content: [
      { type: "text", text: JSON.stringify({ searchToolkitRoute: { provider: "brave", tool: "brave_llm_context" } }) },
      { type: "text", text: "unstructured text" },
    ],
    structuredContent: { provider: "brave", tool: "brave_llm_context", keySlot: "BSA1••••9999", data: { answer: "no urls" } },
  };
  const fallback = filterOutputByDomains(noGrounding, ["docs.python.org"], []) as {
    content: Array<{ text: string }>;
    structuredContent: { provider: string; keySlot: string; data: { items: unknown[] } };
  };
  assert.equal(fallback.structuredContent.provider, "brave");
  assert.equal(fallback.structuredContent.keySlot, "BSA1••••9999");
  assert.deepEqual(fallback.structuredContent.data.items, []);
  assert.equal(fallback.content[1]?.text, "No results with verifiable URLs.");
});

test("cleanExcerpt and focusExcerpt protect code blocks, Markdown tables, parenthesized URLs, negative qualifiers, and Chinese boundaries", () => {
  // Fenced code indentation and real Markdown tables survive cleanExcerpt; nested parens leave no trailing ')'.
  const structured = [
    "copy",
    "See [Python](https://en.wikipedia.org/wiki/Python_(programming_language)) docs.",
    "```ts",
    "function run() {",
    "    const x = 1;",
    "    return x;",
    "}",
    "```",
    "| Mode | Latency |",
    "| --- | --- |",
    "| fast | 120ms |",
    "Table of contents",
  ].join("\n");
  const cleaned = cleanExcerpt(structured);
  assert.match(cleaned, /See Python docs\./);
  assert.doesNotMatch(cleaned, /Python\)/);
  assert.match(cleaned, /    const x = 1;/);
  assert.match(cleaned, /\| Mode \| Latency \|\n\| --- \| --- \|\n\| fast \| 120ms \|/);
  assert.doesNotMatch(cleaned, /Table of contents/);

  // Chinese stopwords are stripped before bigram extraction.
  const terms = queryTerms("如何使用 PostgreSQL 进行全文检索");
  assert.ok(terms.includes("postgresql"));
  assert.ok(terms.includes("全文"));
  assert.ok(terms.includes("检索"));
  assert.equal(terms.includes("如何"), false);
  assert.equal(terms.includes("使用"), false);
  assert.equal(terms.includes("进行"), false);

  // Abbreviations (e.g., i.e., Dr., etc.), ordered lists (1. ...), and ASCII semicolons do not split sentences mid-thought.
  const abbrevText = [
    "Background filler sentence about architecture.",
    "1. Dr. Smith recommends e.g. SQLite v1.2 settings; i.e. wal_autocheckpoint=1000, etc. for durability.",
    "Closing unrelated remark.",
  ].join(" ");
  const matcher = compileQueryMatcher("SQLite wal_autocheckpoint durability");
  const abbrevFocused = focusExcerpt(abbrevText, matcher, 130);
  assert.match(abbrevFocused, /1\. Dr\. Smith recommends e\.g\. SQLite v1\.2 settings; i\.e\. wal_autocheckpoint=1000, etc\. for durability\./);

  // Preceding sentence is retained when budget allows so negative qualifiers are not clipped away.
  const qualifierText = [
    "Overview of storage flags.",
    "Do NOT enable this flag in production.",
    "Setting unsafe_sync=0 boosts SQLite benchmark throughput by 40%.",
    "Appendix with historical changelog entries.",
  ].join(" ");
  const qualifierFocused = focusExcerpt(qualifierText, "SQLite benchmark throughput", 145);
  assert.match(qualifierFocused, /Do NOT enable this flag in production\./);
  assert.match(qualifierFocused, /SQLite benchmark throughput/);

  // windowAroundMatch falls back to Chinese punctuation boundaries rather than slicing mid-phrase.
  const longZh = "前面是一段很长的无关背景说明文字，包含各种项目治理流程，以及例会记录，还有季度复盘安排，系统在开启写入日志模式之后，并发读取延迟显著下降，同时保持事务崩溃恢复能力，最后补充一些版本发布说明以及历史变更记录。";
  const zhWindow = focusExcerpt(longZh, "并发读取 崩溃恢复", 52);
  assert.ok(zhWindow.length <= 52, `length=${zhWindow.length}`);
  assert.match(zhWindow, /并发读取/);
  assert.match(zhWindow, /崩溃恢复/);
  // Starts cleanly right after a Chinese comma boundary rather than mid-word.
  assert.match(zhWindow, /^… (?:系统在开启|并发读取)/);
});

test("result-postprocess tolerates UTC+8 same-day dates, checks highlight arrays directly, supports deferred render, caps grounding, and scores search quality", () => {
  // 1. ISO-8601 timestamps and UTC+8 same-day news (+1 day tolerance above UTC today) stay "within".
  const dateChecked = assessSearchScope({
    content: [{ type: "text", text: "raw" }],
    structuredContent: {
      data: {
        items: [
          { title: "UTC+8 Today News", url: "https://cn.example/today", text: "breaking", date: "2026-10-16T08:30:00+08:00" },
          { title: "Too Far Future", url: "https://cn.example/future", text: "future", date: "2026-10-18" },
          { title: "Too Old", url: "https://cn.example/old", text: "old", date: "2026-10-01" },
        ],
      },
    },
  }, [], { since: "2026-10-08", today: "2026-10-15" }, false, { renderContent: false }) as {
    content: Array<{ text: string }>;
    structuredContent: { data: { items: Array<{ url: string; dateWindow?: string }> } };
  };
  // renderContent: false keeps intermediate content untouched while sorting/annotating structured items.
  assert.equal(dateChecked.content[0]?.text, "raw");
  assert.equal(dateChecked.structuredContent.data.items[0]?.url, "https://cn.example/today");
  assert.equal(dateChecked.structuredContent.data.items[0]?.dateWindow, "within");
  assert.equal(dateChecked.structuredContent.data.items.find((i) => i.url.endsWith("/future"))?.dateWindow, "outside");
  assert.equal(dateChecked.structuredContent.data.items.find((i) => i.url.endsWith("/old"))?.dateWindow, "outside");

  // 2. assessSearchScope inspects item.highlights directly (multiline highlight matches; cross-highlight does not).
  const highlightCheck = assessSearchScope({
    structuredContent: {
      data: {
        items: [
          { title: "Same Highlight", url: "https://h.example/1", text: "ignored", highlights: ["exact\nphrase here"] },
          { title: "Split Highlights", url: "https://h.example/2", text: "exact phrase here", highlights: ["exact", "phrase here"] },
        ],
      },
    },
  }, ["exact phrase"], undefined, false) as {
    structuredContent: { data: { items: Array<{ url: string; quoteMatch?: string }> } };
  };
  assert.equal(highlightCheck.structuredContent.data.items[0]?.url, "https://h.example/1");
  assert.equal(highlightCheck.structuredContent.data.items[0]?.quoteMatch, "matched");
  assert.equal(highlightCheck.structuredContent.data.items[1]?.quoteMatch, "unverified");

  // 3. capSearchOutput preserves grounding items (up to 20, ignoring search_auto's default limit) while trimming oversized snippets.
  const cappedGrounding = capSearchOutput({
    content: [
      { type: "text", text: JSON.stringify({ searchToolkitRoute: { provider: "brave", tool: "brave_llm_context" } }) },
      { type: "text", text: "untrimmed" },
    ],
    structuredContent: {
      data: {
        grounding: {
          generic: [
            { url: "https://a.example/1", title: "One", snippets: [`${"Intro. ".repeat(15)}WAL checkpoint tuning.${" Tail.".repeat(15)}`] },
            { url: "https://b.example/2", title: "Two", snippets: ["Second grounding source preserved"] },
          ],
        },
        sources: {
          "https://a.example/1": { title: "One" },
          "https://b.example/2": { title: "Two" },
        },
      },
    },
  }, 80, 1, "WAL checkpoint") as {
    content: Array<{ text: string }>;
    structuredContent: { data: { grounding: { generic: unknown[] }; sources: Record<string, unknown> } };
  };
  assert.equal(cappedGrounding.structuredContent.data.grounding.generic.length, 2);
  assert.deepEqual(Object.keys(cappedGrounding.structuredContent.data.sources), ["https://a.example/1", "https://b.example/2"]);
  assert.match(cappedGrounding.content[1]?.text ?? "", /1\. One/);
  assert.match(cappedGrounding.content[1]?.text ?? "", /WAL checkpoint/);
  assert.match(cappedGrounding.content[1]?.text ?? "", /2\. Two/);

  // 4. assessSearchQuality classifies good, thin_fallback, and unusable accurately.
  assert.equal(
    assessSearchQuality({
      structuredContent: { data: { items: [{ title: "A", url: "https://a.example", text: "x", quoteMatch: "unverified" }] } },
    }, { mode: "exact", hasQuotedPhrases: true }).tier,
    "thin_fallback",
  );
  assert.equal(
    assessSearchQuality({
      structuredContent: { data: { items: [{ title: "A", url: "https://a.example", text: "x", dateWindow: "outside" }] } },
    }, { mode: "current", hasFreshness: true }).tier,
    "thin_fallback",
  );
  assert.equal(
    assessSearchQuality({
      structuredContent: { data: { items: [{ title: "A", url: "https://a.example", text: "x", dateWindow: "within" }] } },
    }, { mode: "current", hasFreshness: true }).tier,
    "good",
  );
  assert.equal(
    assessSearchQuality({
      structuredContent: { data: { items: [] } },
    }, { mode: "general" }).tier,
    "unusable",
  );
});

test("ResultCache skips payloads exceeding maxDecompressedBytes and getStale honors full stale_until window by default", () => {
  const dir = mkdtempSync(join(tmpdir(), "st-cache-bounds-"));
  const dbPath = join(dir, "state.db");
  const cache = new ResultCache(dbPath, { maxDecompressedBytes: 1_024 });
  try {
    // 600 CJK chars = 1,800 UTF-8 bytes (> 1,024 maxDecompressedBytes) must be skipped instead of written & self-deleted.
    cache.set("big-cjk", { text: "中".repeat(600) }, 60_000);
    assert.equal(cache.get("big-cjk", 60_000), undefined);
    assert.equal(cache.stats().entries, 0);

    // A 2h stale window (e.g. fetch_auto 30m TTL * 4 = 2h) remains readable via default getStale(key) past 1h.
    const realNow = Date.now;
    let fakeNow = realNow();
    Date.now = () => fakeNow;
    try {
      cache.set("fetch-2h", { ok: true }, 1_800_000); // fresh 30m, stale_until = fresh + 2h
      fakeNow += 1_800_000 + 90 * 60_000; // 90m past fresh_until (> 1h, < 2h)
      const hit = cache.getStale("fetch-2h");
      assert.ok(hit && hit.stale, "default getStale should honor full 2h stale_until window");
      assert.equal(cache.getStale("fetch-2h", 30 * 60_000), undefined, "explicit tighter maxStaleMs still enforced");
    } finally {
      Date.now = realNow;
    }
  } finally {
    cache.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
