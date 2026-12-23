import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  classifyFailure, HttpError, InvalidRequestError, isPlanLimit, isPolicyBlock, isTerminalPageError,
  PlanLimitError, ProviderFaultError, TargetPageError,
} from "../src/errors.js";
import { clearKnownSecretsForTest, registerKnownSecrets } from "../src/provenance.js";
import { readQuota } from "../src/quota.js";
import { adapterFor } from "../src/rest/adapters.js";
import { requestJson, RestProvider } from "../src/rest/base.js";
import { pickDate } from "../src/rest/normalize.js";
import { RotationStore } from "../src/rotation.js";
import { autoCandidates } from "../src/routes.js";
import { SearchToolkit } from "../src/toolkit.js";
import type { ProviderConfig } from "../src/types.js";

const LONG = "Detailed specification text covering architecture, wire contracts, caching behavior, error handling, and failover semantics for reliable verification. ".repeat(4);

function restCfg(adapter: Extract<ProviderConfig["integration"], { kind: "rest" }>["adapter"], keys: string[] = ["test-key-123456"], extra: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    enabled: true,
    auto: ["search", "fetch"],
    keys,
    integration: { kind: "rest", adapter: adapter as never },
    ...extra,
  };
}

async function withMockFetch<T>(handler: typeof fetch, work: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await work();
  } finally {
    globalThis.fetch = original;
  }
}

test("Keenable adapter supports keyed/keyless search & fetch, passive balance/allowance, Time Machine, and exact error mapping", async () => {
  const adapter = adapterFor("keenable");
  const cfg = restCfg("keenable", ["keen_test_key_123456"], { defaultTier: "free" });
  const balances: unknown[] = [];
  const allowances: unknown[] = [];

  await withMockFetch(async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    if (url.endsWith("/v1/search")) {
      assert.equal(headers.get("x-api-key"), "keen_test_key_123456");
      assert.equal(body.safety_mode, undefined);
      return Response.json({
        results: [{ title: "Keen Hit", url: "https://keenable.ai/docs", snippet: "Fast native search", published_at: "2026-12-01T00:00:00Z" }],
        usage: { balance: { amount: 399.996, currency: "USD" } },
      });
    }
    if (url.endsWith("/v1/search/public")) {
      assert.equal(headers.get("x-keenable-title"), "Search Toolkit");
      assert.equal(headers.get("x-api-key"), null);
      return Response.json({ results: [{ title: "Public Hit", url: "https://example.org", snippet: "keyless ok" }] });
    }
    if (url.endsWith("/v1/fetch")) {
      return Response.json({
        status: "partial",
        results: [
          { url: "https://a.example", status: "ok", title: "Page A", content: LONG, published_at: "2026-12-10" },
          { url: "https://b.example", status: "failed", error: { code: "target_blocked", message: "blocked by target" } },
        ],
        usage: { balance: { amount: 399.992, currency: "USD" } },
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  }, async () => {
    const searchRes = await adapter.call("keenable_search", { query: "test", moderation: "strict", limit: 5 }, "keen_test_key_123456", cfg, {
      account: "org-1",
      recordBalance: (r) => balances.push(r),
      recordAllowance: (r) => allowances.push(r),
    }) as { items: Array<{ url: string; date?: string }> };
    assert.equal(searchRes.items.length, 1);
    assert.equal(searchRes.items[0]?.date, "2026-12-01");
    assert.equal(balances.length, 1);
    assert.equal(allowances.length, 1);

    const publicRes = await adapter.call("keenable_search", { query: "public" }, "", restCfg("keenable", [])) as { items: unknown[] };
    assert.equal(publicRes.items.length, 1);

    const fetchRes = await adapter.call("keenable_fetch", { urls: ["https://a.example", "https://b.example"] }, "keen_test_key_123456", cfg) as {
      batchPages: Array<{ url: string }>;
      batchErrors: Array<{ url: string; status?: number }>;
    };
    assert.equal(fetchRes.batchPages.length, 1);
    assert.equal(fetchRes.batchPages[0]?.url, "https://a.example");
    assert.equal(fetchRes.batchErrors.length, 1);
    assert.equal(fetchRes.batchErrors[0]?.status, 403);
  });

  // Error mapping checks
  await withMockFetch(async () => new Response(JSON.stringify({ error: { type: "api_error", code: "search_failed_upstream", retryable: true, message: "upstream busy" } }), { status: 422 }), async () => {
    await assert.rejects(
      adapter.call("keenable_search", { query: "q" }, "keen_k", cfg),
      (err: unknown) => err instanceof HttpError && err.status === 502,
    );
  });
  await withMockFetch(async () => new Response(JSON.stringify({ error: { type: "permission_error", code: "credentials_forbidden", message: "bad key" } }), { status: 403 }), async () => {
    await assert.rejects(
      adapter.call("keenable_search", { query: "q" }, "keen_k", cfg),
      (err: unknown) => err instanceof HttpError && err.status === 401,
    );
  });
  await withMockFetch(async () => new Response(JSON.stringify({ error: { type: "permission_error", code: "time_machine_not_enabled", message: "early access" } }), { status: 403 }), async () => {
    await assert.rejects(
      adapter.call("keenable_time_machine_search", { query: "q", asOf: "2026-10-01T00:00:00Z" }, "keen_k", cfg),
      PlanLimitError,
    );
  });
  await withMockFetch(async () => new Response(JSON.stringify({ error: { type: "rate_limit_error", code: "rate_limit_per_second", limit: { scope: "organization" }, message: "org qps" } }), { status: 429 }), async () => {
    await assert.rejects(
      adapter.call("keenable_search", { query: "q" }, "keen_k", cfg),
      (err: unknown) => err instanceof ProviderFaultError && classifyFailure(err).kind === "shared_rate_limit",
    );
  });
  // Quota endpoint for Keenable
  await withMockFetch(async () => Response.json({ account: { balance: { available: { amount: 400, currency: "USD" } } } }), async () => {
    const rows = await readQuota("keenable", cfg, undefined, { force: true });
    assert.equal(rows[0]?.ok, true);
    assert.equal(rows[0]?.remaining, 400);
    assert.equal(rows[0]?.unit, "USD");
  });
});

test("Exa adapter enforces strict Lite allowlist, omits publication with includeDomains, and classifies 402 budget tags properly", async () => {
  const adapter = adapterFor("exa");
  const cfg = restCfg("exa", ["exa-test-key-123456"]);

  await withMockFetch(async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    assert.equal(body.type, "lite");
    assert.equal(body.category, undefined); // omitted when includeDomains present
    assert.equal(body.maxAgeHours, undefined);
    assert.equal(body.summary, undefined);
    assert.equal(body.outputSchema, undefined);
    return Response.json({
      results: [{ title: "Exa Paper", url: "https://arxiv.org/abs/2601.00001", highlights: ["Key finding"], publishedDate: "2026-11-20T00:00:00.000Z" }],
      notices: ["Using cached snapshot"],
      warnings: ["internal dev warning should not surface"],
    });
  }, async () => {
    const res = await adapter.call("exa_search", {
      query: "papers",
      type: "lite",
      category: "publication",
      includeDomains: ["arxiv.org"],
      maxAgeHours: -1,
      summary: false,
    }, "exa-test-key-123456", cfg) as { items: unknown[]; notices?: string[]; warnings?: string[] };
    assert.equal(res.items.length, 1);
    assert.deepEqual(res.notices, ["Using cached snapshot"]);
    // Exa developer-only warnings[] are dropped; only notices[] are surfaced in warnings for rendering.
    assert.deepEqual(res.warnings, ["Using cached snapshot"]);
    assert.equal(res.warnings?.some((w) => w.includes("internal dev warning")), false);
  });

  // API_KEY_BUDGET_EXCEEDED must map to quota_exhausted (key fault), NOT policy_block!
  await withMockFetch(async () => new Response(JSON.stringify({ error: "API key budget exceeded", tag: "API_KEY_BUDGET_EXCEEDED" }), { status: 402 }), async () => {
    await assert.rejects(
      adapter.call("exa_search", { query: "q" }, "exa-test-key-123456", cfg),
      (err: unknown) => {
        const c = classifyFailure(err);
        return c.kind === "quota_exhausted" && c.benchKey === true && c.retryNextKey === true && !isPolicyBlock(err);
      },
    );
  });
});

test("Tavily native adapter supports language=zh-cn, normalizes RFC 2822 dates, and maps map/crawl 403 to TargetPageError", async () => {
  assert.equal(pickDate({ published_date: "Tue, 11 Mar 2025 17:00:00 GMT" }), "2025-03-11");
  const adapter = adapterFor("tavily");
  const cfg = restCfg("tavily", ["tvly-test-key-123456"]);

  await withMockFetch(async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    assert.equal(body.language, "zh-cn");
    return Response.json({
      results: [{ title: "中文结果", url: "https://zh.example.com/1", content: "内容", published_date: "Tue, 11 Mar 2025 17:00:00 GMT" }],
    });
  }, async () => {
    const res = await adapter.call("tavily_search", { query: "测试", language: "zh-cn" }, "tvly-test-key-123456", cfg) as { items: Array<{ date?: string }> };
    assert.equal(res.items[0]?.date, "2025-03-11");
  });

  await withMockFetch(async () => new Response(JSON.stringify({ detail: { error: "[403] URL is not supported" } }), { status: 403 }), async () => {
    await assert.rejects(
      adapter.call("tavily_map", { url: "https://blocked.example.com" }, "tvly-test-key-123456", cfg),
      (err: unknown) => err instanceof TargetPageError && !isTerminalPageError(err),
    );
  });
});

test("Firecrawl v2, Linkup v1, and Perplexity adapters classify critical upstream error contracts cleanly", async () => {
  const fc = adapterFor("firecrawl");
  const fcCfg = restCfg("firecrawl", ["fc-test-key-123456"]);
  await withMockFetch(async () => Response.json({ success: false, code: "SCRAPE_DNS_RESOLUTION_ERROR", error: "DNS failed" }), async () => {
    await assert.rejects(fc.call("firecrawl_scrape", { url: "https://no-dns.example" }, "fc-test-key-123456", fcCfg), TargetPageError);
  });
  await withMockFetch(async () => new Response(JSON.stringify({ success: false, code: "UNSUPPORTED_SITE", error: "do not support this site" }), { status: 403 }), async () => {
    await assert.rejects(
      fc.call("firecrawl_scrape", { url: "https://unsupported.example" }, "fc-test-key-123456", fcCfg),
      (err: unknown) => err instanceof TargetPageError && !isTerminalPageError(err),
    );
  });

  const lk = adapterFor("linkup");
  const lkCfg = restCfg("linkup", ["lk-test-key-123456"]);
  await withMockFetch(async () => new Response(JSON.stringify({ statusCode: 400, error: { code: "SEARCH_QUERY_NO_RESULT", message: "No result" } }), { status: 400 }), async () => {
    const res = await lk.call("linkup_search", { query: "rare query" }, "lk-test-key-123456", lkCfg) as { items: unknown[] };
    assert.deepEqual(res.items, []);
  });
  await withMockFetch(async () => new Response(JSON.stringify({ statusCode: 429, error: { code: "INSUFFICIENT_FUNDS_CREDITS", message: "No credits" } }), { status: 429 }), async () => {
    await assert.rejects(
      lk.call("linkup_search", { query: "q" }, "lk-test-key-123456", lkCfg),
      (err: unknown) => err instanceof HttpError && err.status === 402 && classifyFailure(err).kind === "quota_exhausted",
    );
  });
  await assert.rejects(
    lk.call("linkup_fetch", { url: "https://example.com", instructions: "extract price" }, "lk-test-key-123456", lkCfg),
    InvalidRequestError,
  );

  const pplx = adapterFor("perplexity");
  const pplxCfg = restCfg("perplexity", ["pplx-test-key-123456"]);
  await withMockFetch(async () => new Response(JSON.stringify({ error: { type: "insufficient_quota", message: "quota reached" } }), { status: 401 }), async () => {
    await assert.rejects(
      pplx.call("perplexity_search", { query: "q" }, "pplx-test-key-123456", pplxCfg),
      (err: unknown) => err instanceof ProviderFaultError && err.status === 402 && classifyFailure(err).kind === "quota_exhausted",
    );
  });

  // Querit plan limit pattern fix
  assert.equal(isPlanLimit(new HttpError("HTTP 403: No active contents subscription", 403)), true);
});

test("fetch_auto executes ONE native batch call, caches pages individually, and fails over only failed URLs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "st-native-batch-"));
  const cfgPath = join(dir, "providers.json");
  writeFileSync(cfgPath, JSON.stringify({
    version: 2,
    statePath: join(dir, "state.db"),
    providers: {
      keenable: { enabled: true, auto: ["fetch"], keys: ["keen_batch_key_123456"], integration: { kind: "rest", adapter: "keenable" } },
      parallel: { enabled: true, auto: ["fetch"], keys: ["par_batch_key_123456"], integration: { kind: "rest", adapter: "parallel" } },
    },
  }));

  const keenableCalls: string[][] = [];
  const parallelCalls: string[][] = [];
  await withMockFetch(async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as { urls?: string[] };
    if (url.includes("api.keenable.ai/v1/fetch")) {
      keenableCalls.push(body.urls ?? []);
      return Response.json({
        status: "partial",
        results: (body.urls ?? []).map((u) => {
          if (u.endsWith("/ok")) return { url: u, status: "ok", title: "OK Page", content: LONG };
          if (u.endsWith("/gone")) return { url: u, status: "failed", error: { code: "page_not_found", message: "404 Not Found" } };
          return { url: u, status: "failed", error: { code: "target_timeout", message: "timed out" } };
        }),
      });
    }
    if (url.includes("api.parallel.ai/v1/extract")) {
      parallelCalls.push(body.urls ?? []);
      return Response.json({
        results: (body.urls ?? []).map((u) => ({ url: u, title: "Recovered Page", full_content: LONG })),
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  }, async () => {
    const toolkit = new SearchToolkit(cfgPath);
    try {
      await toolkit.initialize();
      const output = await toolkit.callTool("fetch_auto", {
        urls: ["https://site.example/ok", "https://site.example/gone", "https://site.example/retry"],
      }) as { structuredContent: { searchAuto: { batch: { total: number; succeeded: number; failed: Array<{ url: string }> } } } };

      // 1. Keenable received all 3 URLs in ONE native batch call!
      assert.deepEqual(keenableCalls, [["https://site.example/ok", "https://site.example/gone", "https://site.example/retry"]]);
      // 2. ONLY /retry failed over to Parallel (/ok already succeeded, /gone was terminal 404)!
      assert.deepEqual(parallelCalls, [["https://site.example/retry"]]);
      assert.equal(output.structuredContent.searchAuto.batch.total, 3);
      assert.equal(output.structuredContent.searchAuto.batch.succeeded, 2);
      assert.deepEqual(output.structuredContent.searchAuto.batch.failed.map((f) => f.url), ["https://site.example/gone"]);

      // 3. Subsequent batch within the cached per-URL budget (3000 <= 4000) hits ZERO upstream calls!
      const second = await toolkit.callTool("fetch_auto", {
        urls: ["https://site.example/ok", "https://site.example/retry"],
        maxChars: 6000,
      }) as { structuredContent: { searchAuto: { batch: { succeeded: number } } } };
      assert.equal(second.structuredContent.searchAuto.batch.succeeded, 2);
      assert.equal(keenableCalls.length, 1);
      assert.equal(parallelCalls.length, 1);
    } finally {
      await toolkit.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("audit regressions: non-idempotent REST actions never retry across keys on 502 or non-JSON 200, and requestJson redacts before slicing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "st-idempotent-"));
  const rotation = new RotationStore(join(dir, "state.db"));
  try {
    const cases: Array<{ adapter: "exa" | "tavily" | "linkup" | "firecrawl"; tool: string; args: Record<string, unknown> }> = [
      { adapter: "exa", tool: "exa_agent_run", args: { instructions: "research topic" } },
      { adapter: "tavily", tool: "tavily_research", args: { input: "research topic" } },
      { adapter: "linkup", tool: "linkup_research", args: { query: "research topic" } },
      { adapter: "firecrawl", tool: "firecrawl_agent", args: { prompt: "research topic" } },
    ];
    for (const c of cases) {
      for (const responseKind of ["502", "non_json_200"] as const) {
        let calls = 0;
        await withMockFetch(async () => {
          calls += 1;
          return responseKind === "502"
            ? new Response("bad gateway", { status: 502 })
            : new Response("<html>gateway timeout</html>", { status: 200 });
        }, async () => {
          const cfg = restCfg(c.adapter, ["key-1", "key-2"]);
          const provider = new RestProvider(c.adapter, cfg, rotation, adapterFor(c.adapter));
          const binding = provider.bindings().find((b) => b.exposed.name === c.tool);
          assert.ok(binding, `Missing binding for ${c.tool}`);
          await assert.rejects(binding.call(c.args));
          assert.equal(calls, 1, `${c.tool} (${responseKind}) must NOT retry a second key on unknown acceptance`);
        });
      }
    }

    // requestJson redacts secret BEFORE slicing to 120 chars (secret spanning char 115..140 must not leak).
    const secret = "MY_SUPER_LONG_SECRET_TOKEN_9876543210";
    registerKnownSecrets([secret]);
    try {
      const prefix = "X".repeat(110);
      await withMockFetch(async () => new Response(`${prefix}${secret} trailing`, { status: 200 }), async () => {
        await assert.rejects(
          requestJson("https://example.test/api", {}, 5_000),
          (err: unknown) => err instanceof HttpError && err.noKeyRetry === true && !err.message.includes("MY_SUPER_LONG_SECRET"),
        );
      });
    } finally {
      clearKnownSecretsForTest();
    }
  } finally {
    rotation.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("audit regressions: Tavily 432 plan usage limit & HTTP 500 echoing 'budget' fail over cleanly in search_auto", async () => {
  const dir = mkdtempSync(join(tmpdir(), "st-h1-h2-"));
  const cfgPath = join(dir, "providers.json");
  writeFileSync(cfgPath, JSON.stringify({
    version: 2,
    statePath: join(dir, "state.db"),
    providers: {
      tavily: { enabled: true, auto: ["search"], keys: ["tvly-k1", "tvly-k2"], integration: { kind: "rest", adapter: "tavily" } },
      linkup: { enabled: true, auto: ["search"], keys: ["lk-k1"], integration: { kind: "rest", adapter: "linkup" } },
    },
  }));

  // 1. Bare "budget" in HTTP 500 or 401 must NOT become policy_block.
  assert.equal(classifyFailure(new HttpError("HTTP 500: upstream error for query 'budget travel 2026'", 500)).kind, "transient_upstream");
  assert.equal(classifyFailure(new HttpError("HTTP 401: invalid key for budget query", 401)).kind, "key_auth");
  assert.equal(classifyFailure(new HttpError("HTTP 432: Request exceeds your plan's set usage limit", 432)).kind, "quota_exhausted");

  // 2. End-to-end search_auto fails over from Tavily 432 plan usage limit to Linkup.
  let tavilyCalls = 0;
  let linkupCalls = 0;
  await withMockFetch(async (input) => {
    const url = String(input);
    if (url.includes("api.tavily.com")) {
      tavilyCalls += 1;
      return new Response(JSON.stringify({ detail: { error: "This request exceeds your plan's set usage limit." } }), { status: 432 });
    }
    if (url.includes("api.linkup.so")) {
      linkupCalls += 1;
      return Response.json({ results: [{ name: "Linkup Hit", url: "https://linkup.example/1", content: "Recovered result" }] });
    }
    throw new Error(`Unexpected URL: ${url}`);
  }, async () => {
    const toolkit = new SearchToolkit(cfgPath);
    try {
      await toolkit.initialize();
      const res = await toolkit.callTool("search_auto", { query: "budget travel 2026" }) as { isError?: boolean };
      assert.notEqual(res.isError, true);
      assert.ok(tavilyCalls >= 1);
      assert.equal(linkupCalls, 1);
    } finally {
      await toolkit.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("audit regressions: Tavily batch 403 fails over, batch fetch enforces per-URL token policy, omitted robots.txt fails over, and custom parallel alias is cappedFetch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "st-batch-audit-"));
  const cfgPath = join(dir, "providers.json");
  writeFileSync(cfgPath, JSON.stringify({
    version: 2,
    statePath: join(dir, "state.db"),
    providers: {
      tavily: { enabled: true, auto: ["fetch"], keys: ["tvly-f1"], integration: { kind: "rest", adapter: "tavily" } },
      you: { enabled: true, auto: ["fetch"], keys: ["you-f1"], integration: { kind: "rest", adapter: "you" } },
      my_parallel: { enabled: true, auto: ["fetch"], keys: ["par-f1"], integration: { kind: "rest", adapter: "parallel" } },
    },
  }));

  let youCalls = 0;
  let parallelCalls = 0;
  const fullLongText = `${"A".repeat(1200)} ${"B".repeat(3000)}`;
  await withMockFetch(async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    if (url.includes("api.tavily.com/extract")) {
      // H3: Tavily returns 403 URL is not supported -> must NOT be terminal; must fail over to next reader!
      return new Response(JSON.stringify({ detail: { error: "URL is not supported" } }), { status: 403 });
    }
    if (url.includes("ydc-index.io/v1/extract")) {
      youCalls += 1;
      const target = String(body.url ?? "");
      if (target.endsWith("/page")) {
        return Response.json({ url: target, title: "You Page", contents: { full_page: { markdown: LONG } } });
      }
      return new Response(JSON.stringify({ error: { message: "rate limited" } }), { status: 429 });
    }
    if (url.includes("api.parallel.ai/v1/extract")) {
      parallelCalls += 1;
      const urls = (body.urls as string[]) ?? [];
      const maxPer = (body.advanced_settings as { full_content?: { max_chars_per_result?: number } } | undefined)
        ?.full_content?.max_chars_per_result;
      return Response.json({
        results: urls.map((u) => ({
          url: u,
          title: "Parallel Page",
          full_content: maxPer ? fullLongText.slice(0, maxPer) : fullLongText,
        })),
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  }, async () => {
    const toolkit = new SearchToolkit(cfgPath);
    try {
      await toolkit.initialize();

      // H4: Batch fetch [normal, doc.pdf] with token policy forbidding you_contents parseEffort=lite must NOT call you_contents!
      const pdfBatch = await toolkit.callTool(
        "fetch_auto",
        { urls: ["https://site.example/normal", "https://site.example/doc.pdf"] },
        {
          assertEffectiveArguments: (toolName, effectiveArgs) => {
            if (toolName === "you_contents" && effectiveArgs.parseEffort === "lite") {
              throw new Error('Argument "parseEffort" value "lite" is not allowed for this token');
            }
          },
        },
      ) as { structuredContent: { searchAuto: { batch: { succeeded: number } } } };
      assert.equal(youCalls, 0, "Token policy forbidding parseEffort=lite must exclude you_contents for [normal, doc.pdf]");
      assert.equal(pdfBatch.structuredContent.searchAuto.batch.succeeded, 2);

      // M2: Custom alias my_parallel is recognized as cappedFetch -> reading offset=2000 re-fetches full text instead of returning premature EOF!
      const firstSlice = await toolkit.callTool("fetch_auto", { url: "https://capped.example/article", maxChars: 1000 }) as { content: Array<{ text: string }> };
      assert.ok(firstSlice.content.map((c) => c.text).join("\n").includes("AAAA"));
      const beforeOffsetCalls = parallelCalls;
      const secondSlice = await toolkit.callTool("fetch_auto", { url: "https://capped.example/article", offset: 2000, maxChars: 1000 }) as { content: Array<{ text: string }> };
      assert.ok(parallelCalls > beforeOffsetCalls, "Custom alias my_parallel must trigger full re-fetch when reading past initial capped slice");
      assert.ok(secondSlice.content.map((c) => c.text).join("\n").includes("BBBB"));
    } finally {
      await toolkit.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // M1: Omitted batch URL containing robots.txt must NOT become terminal; must fail over to next reader!
  const dir2 = mkdtempSync(join(tmpdir(), "st-m1-robots-"));
  const cfgPath2 = join(dir2, "providers.json");
  writeFileSync(cfgPath2, JSON.stringify({
    version: 2,
    statePath: join(dir2, "state.db"),
    providers: {
      keenable: { enabled: true, auto: ["fetch"], keys: ["keen-m1"], integration: { kind: "rest", adapter: "keenable" } },
      parallel: { enabled: true, auto: ["fetch"], keys: ["par-m1"], integration: { kind: "rest", adapter: "parallel" } },
    },
  }));
  let parallelGotRobots = false;
  await withMockFetch(async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as { urls?: string[] };
    if (url.includes("api.keenable.ai/v1/fetch")) {
      // Omit robots.txt from Keenable response
      return Response.json({
        status: "partial",
        results: [{ url: "https://site.example/index", status: "ok", title: "Home", content: LONG }],
      });
    }
    if (url.includes("api.parallel.ai/v1/extract")) {
      parallelGotRobots = (body.urls ?? []).includes("https://site.example/robots.txt");
      return Response.json({
        results: (body.urls ?? []).map((u) => ({ url: u, title: "Robots", full_content: LONG })),
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  }, async () => {
    const toolkit = new SearchToolkit(cfgPath2);
    try {
      await toolkit.initialize();
      const res = await toolkit.callTool("fetch_auto", {
        urls: ["https://site.example/index", "https://site.example/robots.txt"],
      }) as { structuredContent: { searchAuto: { batch: { succeeded: number } } } };
      assert.equal(parallelGotRobots, true, "Omitted robots.txt URL must fail over instead of tripping terminal robots.txt match");
      assert.equal(res.structuredContent.searchAuto.batch.succeeded, 2);
    } finally {
      await toolkit.close();
      rmSync(dir2, { recursive: true, force: true });
    }
  });
});

test("audit regressions: adapter fixes across Keenable, Exa, Firecrawl, Perplexity, Brave SSE, Grok, TinyFish, and date/routing helpers", async () => {
  // 1. Timezone-less named date parses in UTC (no local timezone day shift).
  assert.equal(pickDate({ published_date: "11 Mar 2025 00:30:00" }), "2025-03-11");

  // 2. Host-level mixed includeDomains + excludeDomains prioritizes supportsMixedIncludeExclude providers.
  const mixed = autoCandidates("general", "balanced", {
    query: "mixed filter test",
    includeDomains: ["foo.com"],
    excludeDomains: ["bar.com"],
  }, new Set(), "standard").map((c) => c.name);
  assert.ok(mixed.indexOf("parallel_search") < mixed.indexOf("firecrawl_search"));
  assert.ok(mixed.indexOf("exa_search") < mixed.indexOf("linkup_search"));

  // 3. Keenable: keyless realtime throws PlanLimitError; invalid_request_error with search_failed_upstream maps to 502.
  const keen = adapterFor("keenable");
  await assert.rejects(
    keen.call("keenable_search", { query: "q", mode: "realtime" }, "", restCfg("keenable", [])),
    PlanLimitError,
  );
  await withMockFetch(async () => new Response(JSON.stringify({
    error: { type: "invalid_request_error", code: "search_failed_upstream", message: "upstream failure" },
  }), { status: 400 }), async () => {
    await assert.rejects(
      keen.call("keenable_search", { query: "q" }, "keen_k", restCfg("keenable")),
      (err: unknown) => err instanceof HttpError && err.status === 502,
    );
  });

  // 4. Exa: CONTENT_NOT_CACHED is non-terminal; path traversal IDs are rejected locally.
  const exa = adapterFor("exa");
  await withMockFetch(async () => Response.json({
    results: [],
    statuses: [{ id: "https://uncached.example", status: "error", error: { tag: "CONTENT_NOT_CACHED" } }],
  }), async () => {
    await assert.rejects(
      exa.call("exa_contents", { urls: ["https://uncached.example"] }, "exa-k", restCfg("exa")),
      (err: unknown) => err instanceof TargetPageError && !isTerminalPageError(err),
    );
  });
  await assert.rejects(
    exa.call("exa_agent_run_status", { runId: "../evil" }, "exa-k", restCfg("exa")),
    InvalidRequestError,
  );

  // 5. Firecrawl: INDEX_DAILY_LIMIT maps to shared_rate_limit (failoverProvider: true, benchKey: false).
  const fc = adapterFor("firecrawl");
  await withMockFetch(async () => new Response(JSON.stringify({
    success: false, code: "INDEX_DAILY_LIMIT", error: "Daily index limit reached",
  }), { status: 429 }), async () => {
    await assert.rejects(
      fc.call("firecrawl_search", { query: "q" }, "fc-k", restCfg("firecrawl")),
      (err: unknown) => {
        const c = classifyFailure(err);
        return c.kind === "shared_rate_limit" && c.failoverProvider === true && c.benchKey === false;
      },
    );
  });

  // 6. Perplexity: cacheOnly requires maxAgeSeconds > 0; multi-query interleaves results.
  const pplx = adapterFor("perplexity");
  await assert.rejects(
    pplx.call("perplexity_context", { urls: ["https://a.example"], cacheOnly: true }, "pplx-k", restCfg("perplexity")),
    InvalidRequestError,
  );
  await withMockFetch(async () => Response.json({
    results: [
      [{ title: "A1", url: "https://a1.example", snippet: "a1" }, { title: "A2", url: "https://a2.example", snippet: "a2" }],
      [{ title: "B1", url: "https://b1.example", snippet: "b1" }, { title: "B2", url: "https://b2.example", snippet: "b2" }],
    ],
  }), async () => {
    const res = await pplx.call("perplexity_search", { queries: ["q1", "q2"], limit: 2 }, "pplx-k", restCfg("perplexity")) as {
      items: Array<{ title: string }>;
    };
    assert.deepEqual(res.items.map((i) => i.title), ["A1", "B1", "A2", "B2"]);
  });

  // 7. Brave Answer: enableCitations switches to stream: true and parses SSE chunks + citations.
  const brave = adapterFor("brave");
  await withMockFetch(async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    assert.equal(body.stream, true);
    const sse = [
      `data: ${JSON.stringify({ model: "brave", choices: [{ delta: { content: "Answer part 1. " } }] })}`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'Part 2.<citation>{"url":"https://cite.example","title":"Cite"}</citation>' } }] })}`,
      "data: [DONE]",
      "",
    ].join("\n\n");
    return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  }, async () => {
    const res = await brave.call("brave_answer", { query: "test", enableCitations: true }, "brave-k", restCfg("brave")) as {
      text: string;
      citations?: Array<{ url: string }>;
    };
    assert.match(res.text, /Answer part 1\. Part 2\./);
    assert.equal(res.citations?.[0]?.url, "https://cite.example");
  });

  // 8. Grok: grok-4.20-reasoning does NOT get default reasoning.effort: "low".
  const grok = adapterFor("grok");
  await withMockFetch(async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    assert.equal(body.reasoning, undefined, "grok-4.20-* must not receive default reasoning.effort");
    return Response.json({ output_text: "ok", usage: { server_side_tool_usage_details: { web_search_calls: 1 } } });
  }, async () => {
    await grok.call("grok_web_search", { query: "q" }, "grok-k", restCfg("grok", ["grok-k"], { options: { model: "grok-4.20-reasoning" } }));
  });

  // 9. TinyFish: omitted URL in all-failed batch does NOT inherit errors[0]'s 404 status.
  const tf = adapterFor("tinyfish");
  await withMockFetch(async () => Response.json({
    results: [],
    errors: [{ url: "https://a.example", error: "page_not_found", status: 404 }],
  }), async () => {
    await assert.rejects(
      tf.call("tinyfish_fetch", { urls: ["https://a.example", "https://b.example"] }, "tf-k", restCfg("tinyfish")),
      (err: unknown) => {
        if (!(err instanceof TargetPageError) || !err.pageErrors) return false;
        const aErr = err.pageErrors.find((e) => e.url === "https://a.example");
        const bErr = err.pageErrors.find((e) => e.url === "https://b.example");
        return aErr?.status === 404 && bErr?.status === undefined && err.pageStatus === undefined;
      },
    );
  });
});
