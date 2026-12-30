import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CallerAbortError, classifyFailure, HttpError, InvalidRequestError, isTerminalPageError,
  PlanLimitError, ProviderFaultError, ProviderRejectedError, TargetPageError,
} from "../src/errors.js";
import { clearKnownSecretsForTest, registerKnownSecrets } from "../src/provenance.js";
import { assessSearchScope } from "../src/result-postprocess.js";
import {
  boundedJsonBlock, DEFAULT_MAX_JOB_JSON_CHARS, formatJobStarted, formatJobStatus, validateJobId,
} from "../src/rest/async-job.js";
import {
  collectValidatedUrls, DIRECT_SEARCH_TOTAL_CHARS, type RestAdapter, RestProvider,
} from "../src/rest/base.js";
import {
  createRequestedUrlMatcher, finalizeBatchFetch, mapWithConcurrency,
} from "../src/rest/batch-fetch.js";
import {
  getProviderJson, postProviderJson, postProviderSse, requestProviderJson, resolveProviderEndpoint,
} from "../src/rest/http.js";
import {
  cleanHighlightText, normalizeImageItem, normalizeItem, normalizeParallelItem,
  normalizeYouSection, parseRelativeDate, pickDate,
} from "../src/rest/normalize.js";
import {
  assertDateRange, collectWarnings, interleaveBuckets, requireNonBlankQuery,
  validateIsoCalendarDate, validateRfc3339,
} from "../src/rest/schema.js";
import { keyFingerprint, RotationStore } from "../src/rotation.js";
import type { ProviderConfig } from "../src/types.js";

async function withMockFetch<T>(handler: typeof fetch, work: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await work();
  } finally {
    globalThis.fetch = original;
  }
}

function makeTempRotation(): { dir: string; rotation: RotationStore; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "st-rest-primitives-"));
  const rotation = new RotationStore(join(dir, "state.db"));
  return {
    dir,
    rotation,
    cleanup: () => {
      rotation.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeDummyAdapter(handler: RestAdapter["call"]): RestAdapter {
  return {
    tools: () => [{
      name: "dummy_search",
      description: "Dummy search tool",
      inputSchema: { type: "object", properties: { query: { type: "string" } } },
      annotations: { readOnlyHint: true, idempotentHint: true },
    }],
    call: handler,
  };
}

test("http.ts: resolves provider endpoints, separates caller abort from timeout, guards unknown acceptance, and parses full error bodies", async () => {
  assert.equal(
    resolveProviderEndpoint(
      { enabled: true, auto: [], keys: [], integration: { kind: "rest", adapter: "exa", baseUrl: "https://proxy.example/exa/search/" } },
      "https://api.exa.ai",
      "/contents",
      ["/search", "/contents"],
    ),
    "https://proxy.example/exa/contents",
  );

  // 1. Caller abort produces CallerAbortError -> caller_abort (never timeout).
  const caller = new AbortController();
  caller.abort("user cancelled");
  await assert.rejects(
    getProviderJson("https://api.example/v1/search", {}, { signal: caller.signal }),
    (err: unknown) => err instanceof CallerAbortError && classifyFailure(err).kind === "caller_abort",
  );

  // 2. Internal timeout produces TimeoutError -> kind="timeout", failoverProvider=true (never caller_abort).
  await withMockFetch((_input, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")), { once: true });
  }), async () => {
    await assert.rejects(
      requestProviderJson("https://api.example/slow", { method: "GET" }, { timeoutMs: 25, providerLabel: "TestAPI" }),
      (err: unknown) => {
        if (!(err instanceof Error) || err instanceof CallerAbortError) return false;
        const c = classifyFailure(err);
        return err.name === "TimeoutError" && c.kind === "timeout" && c.failoverProvider === true;
      },
    );

    // 3. guardNetworkDropAsUnknownAcceptance=true maps timeout to unknown-acceptance ProviderFaultError:
    // no same-provider key retry (maxKeyRetries=0), allows idempotent failover, blocks non-idempotent failover.
    await assert.rejects(
      postProviderJson("https://api.example/fetch", {}, { url: "https://x" }, {
        timeoutMs: 25,
        providerLabel: "Keenable",
        guardNetworkDropAsUnknownAcceptance: true,
      }),
      (err: unknown) => {
        if (!(err instanceof ProviderFaultError)) return false;
        const idem = classifyFailure(err, { idempotent: true });
        const nonIdem = classifyFailure(err, { idempotent: false });
        return err.acceptance === "unknown"
          && idem.maxKeyRetries === 0
          && idem.failoverProvider === true
          && nonIdem.failoverProvider === false;
      },
    );

    // 4. guardNetworkDropAsUnknownAcceptance with stopProviderFailover=true blocks failover even when idempotent.
    await assert.rejects(
      postProviderJson("https://api.example/fetch", {}, { url: "https://x" }, {
        timeoutMs: 25,
        guardNetworkDropAsUnknownAcceptance: { stopProviderFailover: true },
      }),
      (err: unknown) => err instanceof ProviderFaultError && classifyFailure(err, { idempotent: true }).failoverProvider === false,
    );
  });

  // 5. Full untrimmed error body reaches classifyHttpError (>500 chars), supports synthetic okValue,
  // checkBusinessError rejects 200 envelopes, and advisory hooks never crash a live response.
  const longErrorTail = `${"x".repeat(600)}SPECIAL_SENTINEL`;
  await withMockFetch(async () => new Response(JSON.stringify({ detail: longErrorTail }), { status: 400 }), async () => {
    let sawFull = false;
    const out = await postProviderJson("https://api.example/search", {}, {}, {
      classifyHttpError: ({ rawText, parsed }) => {
        sawFull = rawText.includes("SPECIAL_SENTINEL") && typeof parsed?.detail === "string";
        return { okValue: { items: [], synthetic: true } };
      },
    });
    assert.equal(sawFull, true);
    assert.equal(out.synthetic, true);
  });

  await withMockFetch(async () => Response.json({ code: 402, msg: "no balance" }), async () => {
    await assert.rejects(
      postProviderJson("https://api.example/search", {}, {}, {
        checkBusinessError: (data) => (data.code === 402 ? new HttpError("HTTP 402: no balance", 402) : undefined),
      }),
      (err: unknown) => err instanceof HttpError && err.status === 402,
    );
  });

  await withMockFetch(async () => Response.json({ ok: true }), async () => {
    const res = await getProviderJson("https://api.example/ok", {}, {
      onHeaders: () => { throw new Error("advisory header hook failure"); },
      onSuccessBody: () => { throw new Error("advisory body hook failure"); },
    });
    assert.equal(res.ok, true);
  });
});

test("http.ts: postProviderSse concatenates multiline data events, stops on [DONE], and enforces line/stream byte caps", async () => {
  await withMockFetch(async () => {
    const sse = [
      ": heartbeat comment",
      "event: chunk",
      "data: line1",
      "data: line2",
      "",
      "data: [DONE]",
      "",
      "data: ignored-after-done",
      "",
    ].join("\r\n");
    return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  }, async () => {
    const events: Array<{ data: string; eventType: string | undefined }> = [];
    const summary = await postProviderSse("https://api.example/sse", {}, { q: "hi" }, {
      onData: (data, eventType) => { events.push({ data, eventType }); },
    });
    assert.equal(summary.sawDone, true);
    assert.equal(summary.eventCount, 1);
    assert.deepEqual(events, [{ data: "line1\nline2", eventType: "chunk" }]);
  });

  await withMockFetch(async () => new Response(`data: ${"a".repeat(200)}\n\n`, { status: 200 }), async () => {
    await assert.rejects(
      postProviderSse("https://api.example/sse", {}, {}, { maxLineBytes: 64, onData: () => undefined }),
      (err: unknown) => err instanceof HttpError && err.status === 502 && err.noKeyRetry === true,
    );
    await assert.rejects(
      postProviderSse("https://api.example/sse", {}, {}, { maxBytes: 100, onData: () => undefined }),
      (err: unknown) => err instanceof HttpError && err.status === 502 && err.noKeyRetry === true,
    );
  });

  // onData callback exception must cancel the upstream ReadableStream before rethrowing.
  let readerCancelled = false;
  await withMockFetch(async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("event: error\ndata: {\"code\":\"QUOTA_LIMITED\"}\n\n"));
        controller.enqueue(encoder.encode("data: trailing-chunk\n\n"));
      },
      cancel() {
        readerCancelled = true;
      },
    });
    return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  }, async () => {
    const expected = new HttpError("HTTP 402: QUOTA_LIMITED", 402);
    await assert.rejects(
      postProviderSse("https://api.example/sse", {}, {}, {
        onData: (_data, eventType) => {
          if (eventType === "error") throw expected;
        },
      }),
      (err: unknown) => err === expected,
    );
    assert.equal(readerCancelled, true, "postProviderSse must cancel reader when onData throws");
  });
});

test("batch-fetch.ts: matches URLs cleanly, bounds concurrency with failFast, and unifies batch finalization", async () => {
  const matcher = createRequestedUrlMatcher([
    "https://a.example/page#top",
    "https://b.example/path/",
    "https://dup.example/x",
    "https://dup.example/x/",
  ]);
  assert.equal(matcher.match("https://a.example/page"), "https://a.example/page#top");
  assert.equal(matcher.match("https://b.example/path"), "https://b.example/path/");
  // Ambiguous trailing slash must not silently guess when both variants were requested.
  assert.equal(matcher.match("https://dup.example/x/"), "https://dup.example/x/");
  assert.equal(matcher.match("https://unknown.example/"), undefined);

  const singleMatcher = createRequestedUrlMatcher(["https://only.example/doc"]);
  assert.equal(singleMatcher.matchOrSingle("https://redirected.example/doc"), "https://only.example/doc");

  // Concurrency bound + failFastOnProviderFault.
  let inFlight = 0;
  let peak = 0;
  let started = 0;
  const settled = await mapWithConcurrency([1, 2, 3, 4, 5], 2, async (n) => {
    started += 1;
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 15));
    inFlight -= 1;
    if (n === 1) throw new HttpError("HTTP 429: rate limit", 429);
    return n;
  }, { failFastOnProviderFault: true });
  assert.ok(peak <= 2);
  assert.ok(started < 5, "failFastOnProviderFault should abort queued items after 429");
  assert.equal(settled.length, 5);
  assert.equal(settled[4]?.status, "rejected");

  // All-failed batch: mixed statuses (404 + omitted undefined) leaves outer pageStatus undefined,
  // and URL path /robots.txt never leaks into TargetPageError.message to falsely trip isTerminalPageError.
  assert.throws(
    () => finalizeBatchFetch({
      label: "TestFetch",
      requestedUrls: ["https://site.example/gone", "https://site.example/robots.txt"],
      pages: [],
      errors: [{ url: "https://site.example/gone", error: "not found", status: 404 }],
    }),
    (err: unknown) => {
      if (!(err instanceof TargetPageError)) return false;
      return err.pageStatus === undefined
        && err.pageErrors?.length === 2
        && !err.message.includes("robots.txt")
        && !isTerminalPageError(err);
    },
  );

  // All-failed with unanimous status 404 propagates pageStatus=404.
  assert.throws(
    () => finalizeBatchFetch({
      label: "TestFetch",
      requestedUrls: ["https://site.example/a", "https://site.example/b"],
      pages: [],
      errors: [
        { url: "https://site.example/a", error: "404", status: 404 },
        { url: "https://site.example/b", error: "404", status: 404 },
      ],
    }),
    (err: unknown) => err instanceof TargetPageError && err.pageStatus === 404,
  );

  // All invalid_url -> InvalidRequestError; all plan_limit -> PlanLimitError.
  assert.throws(
    () => finalizeBatchFetch({
      label: "TestFetch",
      requestedUrls: ["https://bad.example"],
      pages: [],
      errors: [{ url: "https://bad.example", error: "invalid url", scope: "request", code: "invalid_url", terminal: true }],
    }),
    InvalidRequestError,
  );
  assert.throws(
    () => finalizeBatchFetch({
      label: "TestFetch",
      requestedUrls: ["https://pro.example"],
      pages: [],
      errors: [{ url: "https://pro.example", error: "upgrade plan", code: "plan_limit" }],
    }),
    PlanLimitError,
  );

  // Single-page excerptOnly/truncated promotes coverage & flags to top level.
  const excerptSingle = finalizeBatchFetch({
    label: "Exa",
    requestedUrls: ["https://a.example"],
    pages: [{ url: "https://a.example", text: "snippet", excerptOnly: true }],
    errors: [],
  }) as { excerptOnly?: boolean; coverage?: string; batchPages: Array<{ coverage?: string }> };
  assert.equal(excerptSingle.excerptOnly, true);
  assert.equal(excerptSingle.coverage, "excerpt");
  assert.equal(excerptSingle.batchPages[0]?.coverage, "excerpt");

  const prefixSingle = finalizeBatchFetch({
    label: "Keenable",
    requestedUrls: ["https://a.example"],
    pages: [{ url: "https://a.example", text: "prefix", truncated: true }],
    errors: [],
  }) as { truncated?: boolean; coverage?: string };
  assert.equal(prefixSingle.truncated, true);
  assert.equal(prefixSingle.coverage, "prefix");
});

test("async-job.ts and schema.ts: validate job IDs, bound JSON payloads, validate calendar dates, dedupe warnings, and interleave buckets", () => {
  assert.equal(validateJobId("job:abc_123-4.5"), "job:abc_123-4.5");
  for (const bad of ["", "   ", "../etc/passwd", "a/b", "a b", 123]) {
    assert.throws(() => validateJobId(bad, "runId"), InvalidRequestError);
  }

  const big = { text: "😀".repeat(20_000) };
  const bounded = boundedJsonBlock(big);
  assert.ok(bounded.length <= DEFAULT_MAX_JOB_JSON_CHARS + 120);
  assert.match(bounded, /truncated \d+ more chars of JSON payload/);
  // Ensure no unpaired UTF-16 surrogates remain after truncation.
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(bounded), false);

  const startedText = formatJobStarted({ label: "Exa research", id: "run_1", statusTool: "exa_agent_run_status", idParam: "runId" });
  assert.match(startedText, /exa_agent_run_status\(\{ runId: "run_1" \}\)/);

  const secret = "JOB_SECRET_TOKEN_XYZ_99999";
  registerKnownSecrets([secret]);
  try {
    const statusText = formatJobStatus({
      label: "Research",
      id: "run_1",
      status: "failed",
      error: `Auth failed with ${secret}`,
      data: { payload: "x".repeat(500) },
      dataHeading: "Result:",
      maxJsonChars: 240,
    });
    assert.equal(statusText.includes(secret), false);
    assert.match(statusText, /Result:/);
    assert.match(statusText, /truncated/);
  } finally {
    clearKnownSecretsForTest();
  }

  assert.equal(validateIsoCalendarDate("2024-02-29", "startDate"), "2024-02-29");
  for (const badDate of ["0000-00-00", "2026-02-29", "2026-02-30", "2026-13-01", "2026/05/01"]) {
    assert.throws(() => validateIsoCalendarDate(badDate, "startDate"), InvalidRequestError);
  }
  assert.equal(validateRfc3339("2026-05-01T12:30:00Z", "asOf"), "2026-05-01T12:30:00Z");
  assert.throws(() => validateRfc3339("2026-05-01T25:00:00Z", "asOf"), InvalidRequestError);
  assert.throws(() => validateRfc3339("2026-05-01T12:00:00", "asOf"), InvalidRequestError);
  assert.throws(() => assertDateRange("2026-06-01", "2026-05-01", "start", "end"), InvalidRequestError);
  assert.throws(() => requireNonBlankQuery({ query: "   \t\n  " }, "query", "octen_search"), InvalidRequestError);

  assert.deepEqual(
    collectWarnings("dup", ["dup", { code: "W1", message: "partial" }, { code: "W1", message: "W1: partial" }]),
    ["dup", "W1: partial"],
  );
  assert.deepEqual(
    interleaveBuckets([["a1", "a2", "a3"], ["b1", "a2", "b2"], ["c1"]], 5, (x) => x),
    ["a1", "b1", "c1", "a2", "b2"],
  );
});

test("normalize.ts: validates dates, parses relative/CJK/high-precision timestamps, sanitizes highlights, enriches items, and guards scope checks", () => {
  assert.equal(pickDate({ date: "0000-00-00" }), undefined);
  assert.equal(pickDate({ date: "2026-02-30" }), undefined);
  assert.equal(pickDate({ date: "2026/5/1" }), "2026-05-01");
  assert.equal(pickDate({ date: "2026年5月1日" }), "2026-05-01");
  // 16-digit microseconds & 19-digit nanoseconds as strings
  const epochMs = Date.UTC(2026, 4, 15, 8, 0, 0);
  assert.equal(pickDate({ date: String(epochMs * 1000) }), "2026-05-15");
  assert.equal(pickDate({ date: `${epochMs}000000` }), "2026-05-15");

  const fixedNow = Date.UTC(2026, 5, 10, 12, 0, 0); // 2026-06-10T12:00:00Z
  assert.equal(parseRelativeDate("3 hours ago", fixedNow), "2026-06-10");
  assert.equal(parseRelativeDate("2 days ago", fixedNow), "2026-06-08");
  assert.equal(parseRelativeDate("yesterday", fixedNow), "2026-06-09");
  assert.equal(parseRelativeDate("1 week ago", fixedNow), "2026-06-03");
  assert.equal(pickDate({ age: "2 days ago" }, undefined, { resolveRelative: true, now: fixedNow }), "2026-06-08");

  // cleanHighlightText: drop &#0;/C0, map WHATWG 0x80-0x9F to Windows-1252, drop unmapped C1, decode HTML5 entities, strip span/br.
  const cleaned = cleanHighlightText(
    "<span>A&#0;\u0007&#128; &#147;quote&#148;&#151;&#129;&hellip;&copy;<br/>B</span>",
  );
  assert.equal(cleaned.includes("\u0000"), false);
  assert.equal(cleaned.includes("\u0007"), false);
  assert.equal(cleaned.includes("\u0081"), false);
  assert.equal(cleaned, "A€ “quote”—…©\nB");

  // normalizeItem: preserves author (array), siteName, score/rerankScore, authority, coexisting summary, links.
  const enriched = normalizeItem({
    title: "Paper",
    url: "https://arxiv.org/abs/2605.00001",
    text: "Full excerpt body text",
    summary: "Short abstract summary",
    authors: ["Alice", "Bob"],
    site_name: "arXiv",
    rerankScore: 0.94,
    authority: 0.88,
    extras: { links: ["https://arxiv.org/pdf/2605.00001"] },
  });
  assert.equal(enriched.author, "Alice, Bob");
  assert.equal(enriched.siteName, "arXiv");
  assert.equal(enriched.score, 0.94);
  assert.equal(enriched.authority, 0.88);
  assert.equal(enriched.summary, "Short abstract summary");
  assert.deepEqual(enriched.links, ["https://arxiv.org/pdf/2605.00001"]);

  // Multi-passage You & Parallel items populate highlights so assessSearchScope does not falsely match quotes across separate passages.
  const par = normalizeParallelItem({
    title: "Docs",
    url: "https://docs.example/a",
    excerpts: ["This section ends with alpha", "beta starts another unrelated passage"],
  });
  assert.equal(par.highlights?.length, 2);
  const [you] = normalizeYouSection([{
    title: "Docs",
    url: "https://docs.example/b",
    snippets: ["First passage ends with alpha", "beta opens a separate snippet"],
  }], "web");
  assert.ok(you);
  assert.equal(you.highlights?.length, 2);
  const assessed = assessSearchScope(
    { structuredContent: { data: { items: [par, you] } } },
    ["alpha beta"],
    undefined,
    false,
    { renderContent: false },
  ) as { structuredContent: { data: { items: Array<{ quoteMatch?: string }> } } };
  assert.deepEqual(
    assessed.structuredContent.data.items.map((item) => item.quoteMatch),
    ["unverified", "unverified"],
    "quoted phrase spanning separate passages must not produce a false match",
  );

  // normalizeImageItem filters missing or non-http(s) imageUrl.
  assert.equal(normalizeImageItem({ title: "No img", url: "https://x.example", imageUrl: "" }), undefined);
  assert.equal(normalizeImageItem({ title: "JS img", url: "https://x.example", imageUrl: "javascript:alert(1)" }), undefined);
  assert.equal(normalizeImageItem({ title: "Valid", url: "https://x.example", imageUrl: "https://img.example/1.png" })?.imageUrl, "https://img.example/1.png");
});

test("base.ts: RestProvider fixes workspace 402/429 & benchScope accounting, forwards quota metadata, guards direct context bombs, validates strict URL limits, and passes usage metadata", async () => {
  const { rotation, cleanup } = makeTempRotation();
  try {
    // 1. benchScope="none" (e.g. Firecrawl INDEX_DAILY_LIMIT) must NEVER bench triggering slot or account siblings.
    const cfgNone: ProviderConfig = {
      enabled: true,
      auto: ["search"],
      keys: ["k-none-1", "k-none-2"],
      keyMeta: [{ account: "acct-a" }, { account: "acct-a" }],
      integration: { kind: "rest", adapter: "firecrawl" },
    };
    const noneProvider = new RestProvider("firecrawl", cfgNone, rotation, makeDummyAdapter(async () => {
      throw new ProviderFaultError("daily index limit", { scope: "workspace", acceptance: "not_accepted", status: 429, benchScope: "none" });
    }));
    await assert.rejects(noneProvider.bindings()[0]!.call({ query: "q" }), ProviderFaultError);
    const noneRows = rotation.database().prepare("SELECT fp, status, requests, failures FROM key_state WHERE provider = 'firecrawl'").all() as Array<{
      fp: string; status: string; requests: number; failures: number;
    }>;
    assert.equal(noneRows.length, 1);
    assert.equal(noneRows[0]?.status, "healthy");
    assert.equal(noneRows[0]?.requests, 1);
    assert.equal(noneRows[0]?.failures, 0);

    // 2. Workspace 402 WITHOUT account configured: benches triggering slot in ONE transaction (requests === 1, status === 'exhausted').
    const cfgNoAcct: ProviderConfig = {
      enabled: true,
      auto: ["search"],
      keys: ["k-noacct-1"],
      integration: { kind: "rest", adapter: "exa" },
    };
    const noAcctProvider = new RestProvider("exa_noacct", cfgNoAcct, rotation, makeDummyAdapter(async () => {
      throw new ProviderFaultError("team budget exceeded", { scope: "workspace", acceptance: "not_accepted", status: 402, benchScope: "account" });
    }));
    await assert.rejects(noAcctProvider.bindings()[0]!.call({ query: "q" }), ProviderFaultError);
    const noAcctRow = rotation.database().prepare("SELECT status, requests, failures FROM key_state WHERE provider = 'exa_noacct'").get() as {
      status: string; requests: number; failures: number;
    };
    assert.equal(noAcctRow.status, "exhausted");
    assert.equal(noAcctRow.requests, 1, "triggering slot must only increment requests ONCE");
    assert.equal(noAcctRow.failures, 1);

    // 3. Workspace 429 WITH account configured: benches triggering slot AND sibling in one transaction without polluting sibling requests/failures.
    const cfgWithAcct: ProviderConfig = {
      enabled: true,
      auto: ["search"],
      keys: ["k-org-1", "k-org-2"],
      keyMeta: [{ account: "org-1" }, { account: "org-1" }],
      integration: { kind: "rest", adapter: "keenable" },
    };
    const orgProvider = new RestProvider("keen_org", cfgWithAcct, rotation, makeDummyAdapter(async () => {
      throw new ProviderFaultError("org qps limit", { scope: "workspace", acceptance: "not_accepted", status: 429, benchScope: "account", retryAfterMs: 30_000 });
    }));
    await assert.rejects(orgProvider.bindings()[0]!.call({ query: "q" }), ProviderFaultError);
    const orgRow1 = rotation.database().prepare("SELECT status, requests, failures FROM key_state WHERE provider = 'keen_org' AND fp = ?")
      .get(keyFingerprint("k-org-1")) as { status: string; requests: number; failures: number };
    const orgRow2 = rotation.database().prepare("SELECT status, requests, failures FROM key_state WHERE provider = 'keen_org' AND fp = ?")
      .get(keyFingerprint("k-org-2")) as { status: string; requests: number; failures: number };
    assert.equal(orgRow1.status, "cooldown");
    assert.equal(orgRow1.requests, 1);
    assert.equal(orgRow1.failures, 1);
    assert.equal(orgRow2.status, "cooldown");
    assert.equal(orgRow2.requests, 0, "sibling must not have requests polluted");
    assert.equal(orgRow2.failures, 0, "sibling must not have failures polluted");

    // 4. recordBalance forwards planLimit & resetsAt; direct call forwards usage metadata without writing to quota_remaining;
    // direct call caps oversized items in rendered text while keeping full structuredContent.
    const hugeBody = "Detailed paragraph content for testing context bomb cap. ".repeat(300); // ~17k chars each
    const resetsAt = Date.UTC(2026, 11, 31, 0, 0, 0);
    const cfgOk: ProviderConfig = {
      enabled: true,
      auto: ["search"],
      keys: ["k-ok-1"],
      integration: { kind: "rest", adapter: "exa" },
    };
    const okProvider = new RestProvider("exa_ok", cfgOk, rotation, makeDummyAdapter(async (_tool, _args, _key, _cfg, ctx) => {
      ctx?.recordBalance?.({ remaining: 120, unit: "credits", planLimit: 500, resetsAt });
      return {
        items: Array.from({ length: 10 }, (_, idx) => ({
          title: `Result ${idx}`,
          url: `https://example.com/${idx}`,
          text: hugeBody,
        })),
        creditsUsed: 3,
        costDollars: 0.005,
      };
    }));
    const out = await okProvider.bindings()[0]!.call({ query: "context bomb" }) as {
      content: Array<{ text: string }>;
      structuredContent: { data: { items: Array<{ text: string }> } };
      _meta?: { searchToolkit?: { usage?: { creditsUsed?: number; costDollars?: number } } };
    };
    const renderedText = out.content.map((c) => c.text).join("\n");
    assert.ok(renderedText.length < DIRECT_SEARCH_TOTAL_CHARS + 4_000, `rendered direct search output should be capped, got ${renderedText.length}`);
    assert.equal(out.structuredContent.data.items[0]?.text.length, hugeBody.length, "structuredContent must keep full item text");
    assert.deepEqual(out._meta?.searchToolkit?.usage, { creditsUsed: 3, costDollars: 0.005 });

    const quotaRow = rotation.database().prepare("SELECT quota_remaining, quota_plan_limit, quota_resets_at FROM key_state WHERE provider = 'exa_ok'").get() as {
      quota_remaining: number; quota_plan_limit: number; quota_resets_at: number;
    };
    assert.equal(quotaRow.quota_remaining, 120);
    assert.equal(quotaRow.quota_plan_limit, 500);
    assert.equal(quotaRow.quota_resets_at, resetsAt);

    // 5. collectValidatedUrls strictLimit throws on excess and validates every URL first.
    assert.throws(
      () => collectValidatedUrls({ urls: ["https://a.example", "https://b.example", "https://c.example"] }, "test_fetch", 2, { strictLimit: true }),
      (err: unknown) => err instanceof InvalidRequestError && /at most 2 unique URLs/.test(err.message),
    );
    assert.throws(
      () => collectValidatedUrls({ urls: ["https://a.example", "https://b.example", "javascript:alert(1)"] }, "test_fetch", 2, { strictLimit: true }),
      (err: unknown) => err instanceof InvalidRequestError && /http\(s\)/.test(err.message),
    );
  } finally {
    cleanup();
  }
});

test("requestProviderJson maps upstream unknown/deprecated field 400/422 to ProviderRejectedError while keeping user input 400 as HttpError", async () => {
  await withMockFetch(async () => new Response(JSON.stringify({
    detail: "Unknown field 'legacy_mode': extra inputs are not permitted",
  }), { status: 422, headers: { "Content-Type": "application/json" } }), async () => {
    await assert.rejects(
      postProviderJson("https://api.example/v1/search", {}, { query: "hi" }, { providerLabel: "Example" }),
      (err: unknown) => err instanceof ProviderRejectedError && err.code === "adapter_contract" && err.status === 422,
    );
  });

  await withMockFetch(async () => new Response(JSON.stringify({
    error: "invalid_url: unsupported parameter value for url",
  }), { status: 400, headers: { "Content-Type": "application/json" } }), async () => {
    await assert.rejects(
      postProviderJson("https://api.example/v1/extract", {}, { url: "https://bad.example" }, { providerLabel: "Example" }),
      (err: unknown) => err instanceof HttpError && !(err instanceof ProviderRejectedError) && err.status === 400,
    );
  });
});
