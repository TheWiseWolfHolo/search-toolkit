import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FetchCoordinator } from "../src/fetch-cache.js";
import {
  allocatePageBudgets, bodyText, extractDocumentOutline, filterTextBySection, findInDocument,
  isUsableFetchResult, isUsableFetchText, truncateBody,
} from "../src/fetching.js";
import { SearchToolkit } from "../src/toolkit.js";

const page = (text: string) => ({
  content: [{ type: "text", text }],
  structuredContent: { route: { provider: "parallel", tool: "parallel_extract", upstreamTool: "extract" } },
});

test("long error documents, navigation shells and nested excerpts are unusable", () => {
  for (const lead of ["# Oops! 404", "找不到页面", "Enable JavaScript to continue.", "# Loading..."]) {
    assert.equal(isUsableFetchText(lead + "\n" + "navigation ".repeat(80)), false);
  }
  assert.equal(isUsableFetchText("[Help](https://example.org) ".repeat(30)), false);
  assert.equal(isUsableFetchText("# HTTP guide\n" + "How to handle a 404 response. ".repeat(7)), true);
  for (const flag of [{ excerptOnly: true }, { coverage: "excerpt" }]) {
    for (const data of [flag, { batchPages: [flag] }]) {
      assert.equal(isUsableFetchResult({ ...page("full text ".repeat(50)), structuredContent: { data } }), false);
    }
  }
});

test("outline, heading matches, keyword clusters and misses retain source offsets", () => {
  const text = ["---", "# no", "---", "Manual", "======", "~~~ts", "# hidden", "~~~",
    "## API token setup", "**令牌过期处理**", "refresh after expiry", "## Advanced", "other topics"].join("\r\n");
  const headings = extractDocumentOutline(text);
  assert.deepEqual(headings.map((h) => h.title), ["Manual", "API token setup", "令牌过期处理", "Advanced"]);
  assert.equal(headings[1]?.offset, text.indexOf("## API"));
  assert.equal(headings[1]?.chars, text.indexOf("## Advanced") - text.indexOf("## API"));
  assert.equal(filterTextBySection(text, "setup token")?.matchedHeading, "API token setup");
  assert.equal(filterTextBySection(text, "过期 令牌")?.matchedHeading, "令牌过期处理");
  assert.equal(filterTextBySection(text, "refresh")?.matchKind, "keyword");
  assert.match(findInDocument(text, "refresh", 500), /\[Match 1\/1 \| Manual > API token setup > 令牌过期处理 \| @\d+\.\.\d+\]/);
  assert.match(bodyText(truncateBody(page(text), 500, { view: "outline" })), /API token setup .*chars, @/);
  assert.match(bodyText(truncateBody(page(text), 500, { section: "not here" })), /Closest headings[\s\S]*Manual[\s\S]*outline/);
});

test("truncation backs up to complete code and table boundaries and offers the unread outline", () => {
  for (const block of ["```js\n" + "code\n".repeat(60) + "```", "| X | Y |\n|---|---|\n" + "| 1 | 2 |\n".repeat(30)]) {
    const lead = "intro ".repeat(70) + "\n\n";
    const output = truncateBody(page(lead + block + "\n## Remaining\nsome text"), 500, {}, "readable", { url: "https://example.org/" });
    assert.equal((output as { content: { text: string }[] }).content[1]?.text, lead);
    assert.match(bodyText(output), /Remaining outline[\s\S]*##? Remaining|Remaining outline[\s\S]*Remaining \(/);
    assert.match(bodyText(output), /continuation=[a-f0-9]{64}/);
  }
  assert.deepEqual(allocatePageBudgets([200, 800, 8_000, 10_000], 5000), [200, 800, 2000, 2000]);
  const links = "Links:\n" + "- https://example.org/\n".repeat(60);
  const withLinks = bodyText(truncateBody(page("body\n\n" + links), 500, { includeLinks: true }));
  assert.equal(withLinks.match(/https:/g)?.length, 1);
});

test("a batch registers each URL and cancellation cannot kill another waiting caller", async () => {
  const coordinator = new FetchCoordinator(undefined, 0);
  const urls = ["https://example.org/a?utm_source=x", "https://example.org/b"];
  const batchCaller = new AbortController();
  const deferred = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const batch = coordinator.fetchBatchUrls(urls, "balanced", 1500, {}, async (missing, chars, signal) => {
    assert.deepEqual(missing, urls);
    assert.ok(chars >= 32_000);
    started.resolve();
    await deferred.promise;
    assert.equal(signal.aborted, false);
    return new Map(missing.map((url) => [url, { status: "fulfilled" as const, value: page("read me ".repeat(500)) }]));
  }, batchCaller.signal);
  const single = coordinator.fetchSingleUrl("https://example.org/a", "balanced", 800, {}, false,
    async () => assert.fail("duplicate dispatch"));
  await started.promise;
  batchCaller.abort();
  await assert.rejects(batch, /abort/i);
  deferred.resolve();
  assert.match(bodyText(await single), /read me/);
});

test("fetch_auto cursor binds URL, principal and policy, and a second page uses the prefetched body", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reading-layer-"));
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify({
    version: 2, statePath: join(dir, "state.db"),
    providers: { parallel: { enabled: true, auto: ["fetch"], keys: ["test"], integration: { kind: "rest", adapter: "parallel" } } },
  }));
  const toolkit = new SearchToolkit(path, { lifecycle: "oneshot" });
  const original = globalThis.fetch;
  let calls = 0;
  const url = "https://example.org/document";
  const scope = { principalScope: "reader", policyDigest: "allowed" };
  globalThis.fetch = async () => {
    calls++;
    return Response.json({ results: [{ url, full_content: "# Intro\n" + "hello world ".repeat(4000) }] });
  };
  try {
    await toolkit.initialize();
    const fetch = (args: Record<string, unknown>, auth = scope) => toolkit.callTool("fetch_auto", { url, maxChars: 600, ...args }, auth);
    const first = await fetch({}) as { structuredContent: { searchAuto: { page: { cursor: string } } } };
    const cursor = first.structuredContent.searchAuto.page.cursor;
    assert.match(cursor, /^c_[\w-]{22}$/);
    assert.ok(bodyText(first).includes(`cursor="${cursor}"`));
    assert.match(bodyText(first), /reader capped/);
    for (const args of [{ cursor, url: url + "2" }, { cursor, offset: 0 }, { view: "outline", section: "Intro" },
      { view: "outline", offset: 0 }, { find: "abc", section: "Intro" }]) await assert.rejects(fetch(args));
    await assert.rejects(fetch({ cursor }, { ...scope, principalScope: "other" }), /cursor/);
    await assert.rejects(fetch({ cursor }, { ...scope, policyDigest: "other" }), /cursor/);
    await assert.rejects(toolkit.callTool("fetch_auto", { urls: [url, url + "2"], offset: 2 }));
    await fetch({ cursor });
    assert.equal(calls, 1);
    await fetch({ noCache: true });
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = original;
    await toolkit.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
