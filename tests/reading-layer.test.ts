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
  assert.equal(filterTextBySection(text, "setup token")?.reachesDocumentEnd, false);
  assert.equal(filterTextBySection(text, "Advanced")?.reachesDocumentEnd, true);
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
  const single = coordinator.fetchSingleUrl(urls[0]!, "balanced", 800, {}, false,
    async () => assert.fail("duplicate dispatch"));
  await started.promise;
  batchCaller.abort();
  await assert.rejects(batch, /abort/i);
  deferred.resolve();
  assert.match(bodyText(await single), /read me/);
});

test("fetch_auto preserves query identity and isolates cached, in-flight and live reads by principal and policy", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "reading-scope-"));
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify({
    version: 2, statePath: join(dir, "state.db"),
    providers: { parallel: { enabled: true, auto: ["fetch"], keys: ["test"], integration: { kind: "rest", adapter: "parallel" } } },
  }));
  const toolkit = new SearchToolkit(path, { lifecycle: "oneshot" });
  const original = globalThis.fetch;
  t.after(async () => { globalThis.fetch = original; await toolkit.close(); rmSync(dir, { recursive: true, force: true }); });
  const calls: string[][] = [];
  globalThis.fetch = async (_, init) => {
    const { urls } = JSON.parse(String(init?.body)) as { urls: string[] };
    const seq = calls.push(urls);
    return Response.json({ results: urls.map((url) => ({ url, full_content: `Read ${seq}: ${url}\n` + "article text ".repeat(50) })) });
  };
  await toolkit.initialize();
  const url = "https://example.org/document";
  const scopes = [
    { principalScope: "one", policyDigest: "first" }, { principalScope: "two", policyDigest: "first" },
    { principalScope: "one", policyDigest: "second" },
  ];
  const read = (suffix: string, scope = scopes[0]!, noCache = false) =>
    toolkit.callTool("fetch_auto", { url: url + suffix, noCache }, scope).then(bodyText);
  const variants = ["?si=A", "?si=B", "?utm_source=x&ei=1", "?ei=1&utm_source=x", "?ei=1", "?ei=1#/a", "?ei=1#/b"];
  for (const suffix of variants) assert.ok((await read(suffix)).includes(url + suffix));
  await read("?si=A#heading");
  assert.deepEqual(calls.flat(), variants.map((suffix) => url + suffix));
  const results = await Promise.all(scopes.map((scope) => read("", scope)));
  assert.equal(new Set(results).size, 3);
  assert.deepEqual(await Promise.all(scopes.map((scope) => read("", scope))), results);
  assert.equal(calls.length, variants.length + 3);
  const live = await Promise.all(scopes.map((scope) => read("", scope, true)));
  assert.equal(new Set(live).size, 3);
  assert.equal(calls.length, variants.length + 6);
  const batch = { urls: [url + "?si=A", url + "?si=B"] };
  await toolkit.callTool("fetch_auto", batch, scopes[1]);
  assert.deepEqual(calls.at(-1), batch.urls);
  await toolkit.callTool("fetch_auto", batch, scopes[0]);
  assert.equal(calls.length, variants.length + 7);
});

test("a capped reader only offers continuation for a section with more readable text", async () => {
  const coordinator = new FetchCoordinator(undefined, 0, () => true);
  const read = (lead: string, section: string | undefined, offset = 0) =>
    coordinator.fetchSingleUrl("https://example.org", "balanced", 1_000, { section, offset }, false,
      async (chars) => page(lead.padEnd(chars, "x"))) as Promise<{
        structuredContent: { searchAuto: { page: { status: string; nextOffset?: number; cursor?: string } } };
      }>;
  const early = await read("# Guide\n## First\nfinished\n### Child\nmore\n## Next\n", "First");
  assert.deepEqual(early.structuredContent.searchAuto.page, { status: "readable" });
  assert.doesNotMatch(bodyText(early), /reader capped|offset=|cursor=/);
  const late = await read("a".repeat(99_500) + "\n## Last\n", "Last");
  assert.equal(late.structuredContent.searchAuto.page.status, "partial");
  assert.equal(late.structuredContent.searchAuto.page.nextOffset, undefined);
  assert.doesNotMatch(bodyText(late), /0\+ more chars|offset=|cursor=/);
  const expandable = await read("\n## Last\n", "Last", 99_000);
  assert.equal(expandable.structuredContent.searchAuto.page.nextOffset, 100_000);
  assert.match(bodyText(expandable), /reader capped at 100001 chars/);
  assert.doesNotMatch(bodyText(expandable), /0\+ more chars/);
  const limit = await read("Document", undefined, 199_000);
  assert.equal(limit.structuredContent.searchAuto.page.status, "partial");
  assert.equal(limit.structuredContent.searchAuto.page.nextOffset, undefined);
  assert.match(bodyText(limit), /reader capped at 200000 chars/);
  assert.doesNotMatch(bodyText(limit), /offset=|cursor=/);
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

test("cursor persistence failure falls back to offset/continuation without dropping fetched pages and large leading blocks do not return tiny pages", async () => {
  const failingCursors = {
    issue: () => { throw new Error("SQLITE_BUSY: database is locked"); },
  } as unknown as ConstructorParameters<typeof FetchCoordinator>[3] extends { cursors?: infer C } ? NonNullable<C> : never;
  const coordinator = new FetchCoordinator(undefined, 0, () => false, { cursors: failingCursors });
  const bigCodePage = `# Short Heading\n\n\`\`\`ts\n${"const line = 1234567890;\n".repeat(700)}\`\`\`\n`;
  const auth = { principalScope: "owner", policyDigest: "p" };
  const single = await coordinator.fetchSingleUrl(
    "https://example.org/code",
    "balanced",
    12_000,
    {},
    false,
    async () => page(bigCodePage),
    undefined,
    { keylessPolicy: "standard", preset: "balanced", cursorAuth: auth },
  ) as { structuredContent: { searchAuto: { page: { status: string; nextOffset?: number; continuation?: string; cursor?: string } } } };
  assert.equal(single.structuredContent.searchAuto.page.status, "readable");
  assert.equal(single.structuredContent.searchAuto.page.cursor, undefined);
  assert.ok(single.structuredContent.searchAuto.page.continuation);
  assert.ok((single.structuredContent.searchAuto.page.nextOffset ?? 0) >= 4_000, "should not produce a tiny 23-char page before a huge code fence");

  const batch = await coordinator.fetchBatchUrls(
    ["https://example.org/b1", "https://example.org/b2"],
    "balanced",
    2_000,
    {},
    async (urls) => new Map(urls.map((u) => [u, { status: "fulfilled" as const, value: page(`# Page\n${"word ".repeat(600)}`) }])),
    undefined,
    { keylessPolicy: "standard", preset: "balanced", cursorAuth: auth },
  );
  assert.equal(batch.every((entry) => entry.status === "fulfilled"), true, "cursor DB write failure must not abort a batch");
});

test("capped reader (keenable) truncated prefetch is cached as readable, section otherMatches appear in MCP text, and Links normalization preserves legacy offset", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reading-layer-keen-"));
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify({
    version: 2, statePath: join(dir, "state.db"),
    providers: { keenable: { enabled: true, auto: ["fetch"], keys: ["keen-test"], integration: { kind: "rest", adapter: "keenable" } } },
  }));
  const toolkit = new SearchToolkit(path, { lifecycle: "oneshot" });
  const original = globalThis.fetch;
  let calls = 0;
  const url = "https://example.org/long-keenable";
  const body = `# Doc\n## Setup Guide\n${"setup details ".repeat(1200)}\n## Setup Advanced\n${"advanced details ".repeat(1200)}\n`;
  globalThis.fetch = async () => {
    calls++;
    return Response.json({
      results: [{ url, status: "ok", title: "Doc", content: body.slice(0, 32_000), truncated: true }],
    });
  };
  try {
    await toolkit.initialize();
    const first = await toolkit.callTool("fetch_auto", { url, maxChars: 12_000 }) as {
      structuredContent: { searchAuto: { page: { status: string; cursor?: string } } };
    };
    assert.equal(first.structuredContent.searchAuto.page.status, "readable");
    assert.ok(first.structuredContent.searchAuto.page.cursor);
    const second = await toolkit.callTool("fetch_auto", { url, maxChars: 12_000, cursor: first.structuredContent.searchAuto.page.cursor }) as {
      structuredContent: { searchAuto: { page: { status: string } } };
    };
    assert.equal(second.structuredContent.searchAuto.page.status, "readable");
    assert.equal(calls, 1, "second page within prefetched Keenable prefix must hit cache");

    // section with multiple heading matches includes visible otherMatches note in content text.
    const sec = await toolkit.callTool("fetch_auto", { url, section: "Setup", maxChars: 4_000 });
    assert.match(bodyText(sec), /Other matching headings: "Setup Advanced"/);
  } finally {
    globalThis.fetch = original;
    await toolkit.close();
    rmSync(dir, { recursive: true, force: true });
  }

  // Legacy offset-only continuation on an uncapped page with trailing Links: must not falsely return changed.
  const linksDoc = `# Page\n${"paragraph text ".repeat(200)}\n\nLinks:\n- https://a.example/1\n- https://a.example/1\n`;
  const previous = page(linksDoc);
  const current = truncateBody(page(linksDoc), 1_000, { offset: 500 }, "readable", {
    url: "https://example.org/links",
    previous,
    fullDocument: true,
  }) as { structuredContent: { searchAuto: { page: { status: string } } } };
  assert.equal(current.structuredContent.searchAuto.page.status, "readable");
});
