import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CallerAbortError, classifyFailure, HttpError, InvalidRequestError, isPlanLimit, isPolicyBlock, isTerminalPageError,
  PlanLimitError, ProviderFaultError, ProviderRejectedError, TargetPageError,
} from "../src/errors.js";
import { clearKnownSecretsForTest, registerKnownSecrets } from "../src/provenance.js";
import { readQuota } from "../src/quota.js";
import { renderPayload } from "../src/render.js";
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

test("Wave 2B Top-6 regressions: Firecrawl INDEX_DAILY_LIMIT benchScope, multi-vertical interleave, default onlyMainContent, paper author, 32KB job cap, and ProviderRejectedError", async () => {
  const fc = adapterFor("firecrawl");
  const fcCfg = restCfg("firecrawl", ["fc-k1", "fc-k2"], { keyMeta: [{ account: "fc-org" }, { account: "fc-org" }] });

  // 1. INDEX_DAILY_LIMIT sets benchScope="none" and never benches triggering key or account sibling through RestProvider.
  const dir = mkdtempSync(join(tmpdir(), "st-w2b-fc-"));
  const rotation = new RotationStore(join(dir, "state.db"));
  try {
    await withMockFetch(async () => new Response(JSON.stringify({
      success: false, code: "INDEX_DAILY_LIMIT", error: "Daily index limit reached",
    }), { status: 429 }), async () => {
      const provider = new RestProvider("firecrawl", fcCfg, rotation, fc);
      const searchBinding = provider.bindings().find((b) => b.exposed.name === "firecrawl_search")!;
      await assert.rejects(
        searchBinding.call({ query: "q" }),
        (err: unknown) => err instanceof ProviderFaultError && err.benchScope === "none",
      );
      const states = rotation.slotStates("firecrawl", fcCfg.keys);
      assert.deepEqual(states.map((s) => s.state), ["healthy", "healthy"]);
    });
  } finally {
    rotation.close();
    rmSync(dir, { recursive: true, force: true });
  }

  // 2. Multi-vertical search interleaves web + news so bucket 1 cannot starve bucket 2.
  await withMockFetch(async () => Response.json({
    success: true,
    data: {
      web: [
        { title: "W1", url: "https://w.example/1", description: "w1" },
        { title: "W2", url: "https://w.example/2", description: "w2" },
        { title: "W3", url: "https://w.example/3", description: "w3" },
      ],
      news: [
        { title: "N1", url: "https://n.example/1", snippet: "n1" },
        { title: "N2", url: "https://n.example/2", snippet: "n2" },
      ],
    },
  }), async () => {
    const res = await fc.call("firecrawl_search", { query: "q", sources: ["web", "news"], limit: 4 }, "fc-k1", fcCfg) as {
      items: Array<{ title: string }>;
    };
    assert.deepEqual(res.items.map((i) => i.title), ["W1", "N1", "W2", "N2"]);
  });

  // 3. batch_scrape & crawl default scrapeOptions.onlyMainContent to true; research_search_papers maps authors -> author;
  // agent_status caps massive JSON output to ~32KB; unrecognized upstream field throws ProviderRejectedError.
  const sentBodies: Record<string, Record<string, unknown>> = {};
  await withMockFetch(async (input, init) => {
    const url = String(input);
    if (init?.body) sentBodies[url] = JSON.parse(String(init.body)) as Record<string, unknown>;
    if (url.endsWith("/batch/scrape")) return Response.json({ success: true, id: "bs_1" });
    if (url.endsWith("/crawl")) return Response.json({ success: true, id: "cr_1" });
    if (url.includes("/search/research/papers")) {
      return Response.json({
        results: [{ title: "Attention", url: "https://arxiv.org/abs/1706.03762", abstract: "Transformer", authors: ["Vaswani", "Shazeer"], paperId: "1706.03762" }],
      });
    }
    if (url.endsWith("/agent/ag_huge")) {
      return Response.json({ success: true, status: "completed", data: { giant: "Z".repeat(80_000) } });
    }
    return new Response(JSON.stringify({ success: false, error: "Unrecognized key(s) in object: 'badField'" }), { status: 400 });
  }, async () => {
    await fc.call("firecrawl_batch_scrape", { urls: ["https://a.example"] }, "fc-k1", fcCfg);
    await fc.call("firecrawl_crawl", { url: "https://a.example" }, "fc-k1", fcCfg);
    assert.equal(sentBodies["https://api.firecrawl.dev/v2/batch/scrape"]?.onlyMainContent, true);
    assert.equal((sentBodies["https://api.firecrawl.dev/v2/crawl"]?.scrapeOptions as { onlyMainContent?: boolean })?.onlyMainContent, true);

    const papers = await fc.call("firecrawl_research_search_papers", { query: "transformer" }, "fc-k1", fcCfg) as {
      items: Array<{ author?: string }>;
    };
    assert.equal(papers.items[0]?.author, "Vaswani, Shazeer");

    const hugeStatus = await fc.call("firecrawl_agent_status", { jobId: "ag_huge" }, "fc-k1", fcCfg) as { text: string };
    assert.ok(hugeStatus.text.length < 34_000, `agent_status text should be capped near 32KB, got ${hugeStatus.text.length}`);
    assert.match(hugeStatus.text, /truncated/);

    await assert.rejects(
      fc.call("firecrawl_scrape", { url: "https://a.example" }, "fc-k1", fcCfg),
      ProviderRejectedError,
    );
  });
});

test("Wave 2B Top-6 regressions: Exa subpages whitespace fallback, single-URL excerptOnly, TEAM_BUDGET_EXCEEDED, and rich metadata", async () => {
  const exa = adapterFor("exa");
  const cfg = restCfg("exa", ["exa-k1"]);

  // 1. subpages whitespace-only text must NOT swallow highlights/summary; single-URL highlights promotes top-level excerptOnly + coverage.
  await withMockFetch(async () => Response.json({
    results: [{
      url: "https://docs.example/root",
      title: "Root",
      highlights: ["Root highlight"],
      subpages: [{
        url: "https://docs.example/sub",
        title: "Subpage",
        text: "   \n  ",
        highlights: ["Subpage highlight"],
        summary: "Subpage summary",
      }],
    }],
  }), async () => {
    const out = await exa.call("exa_contents", { url: "https://docs.example/root", highlights: true, subpages: 1 }, "exa-k1", cfg) as {
      text: string;
      excerptOnly?: boolean;
      coverage?: string;
    };
    assert.equal(out.excerptOnly, true);
    assert.equal(out.coverage, "excerpt");
    assert.match(out.text, /Subpage highlight/);
    assert.match(out.text, /Subpage summary/);
  });

  // 2. TEAM_BUDGET_EXCEEDED sets benchScope="account" and scope="workspace" 402; deep search preserves output/author/score/summary/links.
  await withMockFetch(async () => new Response(JSON.stringify({ error: "Team budget exceeded", tag: "TEAM_BUDGET_EXCEEDED" }), { status: 402 }), async () => {
    await assert.rejects(
      exa.call("exa_search", { query: "q" }, "exa-k1", cfg),
      (err: unknown) => err instanceof ProviderFaultError && err.status === 402 && err.scope === "workspace" && err.benchScope === "account",
    );
  });

  await withMockFetch(async () => Response.json({
    output: { content: "Synthesized deep answer" },
    results: [{
      title: "Deep Result",
      url: "https://deep.example/1",
      highlights: ["Key snippet"],
      summary: "Concise summary",
      author: "Dr. Smith",
      score: 0.91,
      extras: { links: ["https://deep.example/ref"] },
    }],
  }), async () => {
    const out = await exa.call("exa_search", { query: "deep", type: "deep" }, "exa-k1", cfg) as {
      output?: unknown;
      items: Array<{ author?: string; score?: number; summary?: string; links?: string[] }>;
    };
    assert.deepEqual(out.output, { content: "Synthesized deep answer" });
    assert.match(renderPayload(out), /Synthesized deep answer/);
    assert.equal(out.items[0]?.author, "Dr. Smith");
    assert.equal(out.items[0]?.score, 0.91);
    assert.equal(out.items[0]?.summary, "Concise summary");
    assert.deepEqual(out.items[0]?.links, ["https://deep.example/ref"]);
  });
});

test("Wave 2B Top-6 regressions: Keenable timeout failover, truncated coverage, passive balance tier/fallback/last-row, org 429 benchScope, and cards", async () => {
  const keen = adapterFor("keenable");
  const cfg: ProviderConfig = {
    ...restCfg("keenable", ["keen-free", "keen-paid"], {
      defaultTier: "free",
      keyMeta: [{ tier: "free", account: "org-a" }, { tier: "paid", account: "org-b" }],
    }),
    integration: { kind: "rest", adapter: "keenable", timeoutMs: 1_000 },
  };

  // 1. Internal timeout never becomes CallerAbortError; keyed fetch guards unknown acceptance while preserving failoverProvider=true.
  await withMockFetch((_input, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")), { once: true });
  }), async () => {
    await Promise.all([
      assert.rejects(
        keen.call("keenable_search", { query: "slow" }, "keen-free", cfg),
        (err: unknown) => !(err instanceof CallerAbortError) && classifyFailure(err).kind === "timeout" && classifyFailure(err).failoverProvider === true,
      ),
      assert.rejects(
        keen.call("keenable_fetch", { url: "https://slow.example" }, "keen-free", cfg),
        (err: unknown) => err instanceof ProviderFaultError
          && err.acceptance === "unknown"
          && classifyFailure(err, { idempotent: true }).failoverProvider === true
          && classifyFailure(err, { idempotent: true }).maxKeyRetries === 0,
      ),
    ]);
  });

  // 2. keenable_fetch propagates truncated=true + coverage="prefix", picks LAST valid row usage, reads balance.available.amount,
  // and respects slot tier="paid" (does NOT record free-tier allowance on paid slot).
  const balances: Array<{ remaining: number }> = [];
  const allowances: unknown[] = [];
  await withMockFetch(async () => Response.json({
    status: "ok",
    results: [
      { url: "https://a.example", status: "ok", title: "A", content: LONG, truncated: true, usage: { balance: { available: { amount: 100, currency: "USD" } } } },
      { url: "https://b.example", status: "ok", title: "B", content: LONG, usage: { balance: { available: { amount: 99.5, currency: "USD" } } } },
    ],
  }), async () => {
    const out = await keen.call("keenable_fetch", { urls: ["https://a.example", "https://b.example"] }, "keen-paid", cfg, {
      slot: 1,
      recordBalance: (r) => balances.push({ remaining: r.remaining }),
      recordAllowance: (r) => allowances.push(r),
    }) as { batchPages: Array<{ url: string; truncated?: boolean; coverage?: string }> };
    assert.equal(out.batchPages[0]?.truncated, true);
    assert.equal(out.batchPages[0]?.coverage, "prefix");
    assert.deepEqual(balances, [{ remaining: 99.5 }]);
    assert.equal(allowances.length, 0, "paid keyMeta slot must not record free-tier allowance");
  });

  // 3. Org 429 sets benchScope="account"; cards are extracted to cards + renderable output.
  await withMockFetch(async () => new Response(JSON.stringify({
    error: { type: "rate_limit_error", code: "rate_limit_per_second", limit: { scope: "organization" }, message: "org qps" },
  }), { status: 429 }), async () => {
    await assert.rejects(
      keen.call("keenable_search", { query: "q" }, "keen-free", cfg),
      (err: unknown) => err instanceof ProviderFaultError && err.benchScope === "account" && err.scope === "workspace",
    );
  });

  await withMockFetch(async () => Response.json({
    results: [{ title: "Weather", url: "https://weather.example", snippet: "Sunny" }],
    cards: [{ type: "weather", title: "Tokyo", summary: "22C Sunny" }],
  }), async () => {
    const out = await keen.call("keenable_search", { query: "tokyo weather" }, "keen-free", cfg) as {
      cards?: unknown[];
      output?: string;
    };
    assert.equal(out.cards?.length, 1);
    assert.match(out.output ?? "", /Tokyo/);
  });
});

test("Wave 2B Top-6 regressions: Perplexity timeout failover + invalid_url semantics; Tavily mixed batch status, failed research error, images, and calendar dates", async () => {
  const pplx = adapterFor("perplexity");
  const pplxCfg: ProviderConfig = {
    ...restCfg("perplexity", ["pplx-k1"]),
    integration: { kind: "rest", adapter: "perplexity", timeoutMs: 1_000 },
  };

  // 1. Perplexity internal timeout -> TimeoutError (failoverProvider=true), NOT CallerAbortError.
  await withMockFetch((_input, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")), { once: true });
  }), async () => {
    await assert.rejects(
      pplx.call("perplexity_search", { query: "slow" }, "pplx-k1", pplxCfg),
      (err: unknown) => !(err instanceof CallerAbortError) && classifyFailure(err).kind === "timeout" && classifyFailure(err).failoverProvider === true,
    );
  });

  // 2. Perplexity partial batch invalid_url retains structured scope/code/terminal; all-invalid_url throws InvalidRequestError.
  await withMockFetch(async () => Response.json({
    results: [
      { url: "https://ok.example", status: { type: "ok" }, markdown: LONG, metadata: { title: "OK" } },
      { url: "https://bad.example", status: { type: "invalid_url", message: "Invalid target URL" } },
    ],
  }), async () => {
    const out = await pplx.call("perplexity_context", { urls: ["https://ok.example", "https://bad.example"] }, "pplx-k1", pplxCfg) as {
      batchErrors?: Array<{ url: string; scope?: string; code?: string; terminal?: boolean }>;
    };
    assert.deepEqual(out.batchErrors?.[0]?.scope, "request");
    assert.deepEqual(out.batchErrors?.[0]?.code, "invalid_url");
    assert.deepEqual(out.batchErrors?.[0]?.terminal, true);
  });

  await withMockFetch(async () => Response.json({
    results: [{ url: "https://bad.example", status: { type: "invalid_url", message: "Invalid target URL" } }],
  }), async () => {
    await assert.rejects(
      pplx.call("perplexity_context", { urls: ["https://bad.example"] }, "pplx-k1", pplxCfg),
      InvalidRequestError,
    );
  });

  // 3. Tavily: mixed all-failed batch leaves outer pageStatus undefined; failed research status preserves error;
  // extract & crawl retain/render images when includeImages=true; search rejects invalid calendar dates.
  const tvly = adapterFor("tavily");
  const tvlyCfg = restCfg("tavily", ["tvly-k1"]);

  await assert.rejects(
    tvly.call("tavily_search", { query: "q", startDate: "2026-02-30" }, "tvly-k1", tvlyCfg),
    InvalidRequestError,
  );

  await withMockFetch(async () => Response.json({
    results: [],
    failed_results: [{ url: "https://a.example", error: "404 Not Found" }],
  }), async () => {
    await assert.rejects(
      tvly.call("tavily_extract", { urls: ["https://a.example", "https://b.example"] }, "tvly-k1", tvlyCfg),
      (err: unknown) => err instanceof TargetPageError && err.pageStatus === undefined && err.pageErrors?.length === 2,
    );
  });

  await withMockFetch(async () => Response.json({
    request_id: "req_fail_1",
    status: "failed",
    error: "Upstream synthesis quota exceeded",
  }), async () => {
    const out = await tvly.call("tavily_research_status", { requestId: "req_fail_1" }, "tvly-k1", tvlyCfg) as {
      text: string;
      error?: string;
    };
    assert.equal(out.error, "Upstream synthesis quota exceeded");
    assert.match(out.text, /Upstream synthesis quota exceeded/);
  });

  await withMockFetch(async (input) => {
    const url = String(input);
    if (url.endsWith("/extract")) {
      return Response.json({
        results: [{ url: "https://img.example/page", title: "Page", raw_content: "Body", images: ["https://img.example/a.png"] }],
      });
    }
    return Response.json({
      results: [{ url: "https://img.example/crawl", title: "Crawl", raw_content: "Crawl body", images: ["https://img.example/b.png"] }],
    });
  }, async () => {
    const ext = await tvly.call("tavily_extract", { url: "https://img.example/page", includeImages: true }, "tvly-k1", tvlyCfg) as {
      text: string;
      images?: string[];
    };
    assert.deepEqual(ext.images, ["https://img.example/a.png"]);
    assert.match(ext.text, /https:\/\/img\.example\/a\.png/);

    const crawl = await tvly.call("tavily_crawl", { url: "https://img.example/crawl", includeImages: true }, "tvly-k1", tvlyCfg) as {
      text: string;
      images?: string[];
    };
    assert.deepEqual(crawl.images, ["https://img.example/b.png"]);
    assert.match(crawl.text, /https:\/\/img\.example\/b\.png/);
  });
});

test("Wave 4-FixB regressions: non-idempotent async submissions guard network drops and missing job IDs with unknown acceptance and zero retries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "st-w4-async-guard-"));
  const rotation = new RotationStore(join(dir, "state.db"));
  const cases: Array<{ adapter: "linkup" | "firecrawl" | "exa" | "tavily"; tool: string; args: Record<string, unknown> }> = [
    { adapter: "linkup", tool: "linkup_research", args: { query: "async research" } },
    { adapter: "firecrawl", tool: "firecrawl_crawl", args: { url: "https://docs.example" } },
    { adapter: "firecrawl", tool: "firecrawl_batch_scrape", args: { urls: ["https://docs.example/a"] } },
    { adapter: "firecrawl", tool: "firecrawl_agent", args: { prompt: "extract table" } },
    { adapter: "exa", tool: "exa_agent_run", args: { instructions: "research topic" } },
    { adapter: "tavily", tool: "tavily_research", args: { input: "research topic" } },
    { adapter: "tavily", tool: "tavily_crawl", args: { url: "https://docs.example" } },
  ];

  try {
    for (const c of cases) {
      // 1. Mid-flight network drop -> ProviderFaultError(acceptance="unknown", maxKeyRetries=0, stopProviderFailover=true), 1 attempt only.
      let dropCalls = 0;
      await withMockFetch(async () => {
        dropCalls += 1;
        throw new TypeError("fetch failed: socket closed");
      }, async () => {
        const cfg = restCfg(c.adapter, [`${c.tool}-k1`, `${c.tool}-k2`]);
        const provider = new RestProvider(`${c.adapter}_drop_${c.tool}`, cfg, rotation, adapterFor(c.adapter));
        const binding = provider.bindings().find((b) => b.exposed.name === c.tool);
        assert.ok(binding, `Missing binding for ${c.tool}`);
        await assert.rejects(
          binding.call(c.args),
          (err: unknown) => err instanceof ProviderFaultError
            && err.acceptance === "unknown"
            && err.maxKeyRetries === 0
            && err.stopProviderFailover === true
            && classifyFailure(err, { idempotent: true }).failoverProvider === false
            && classifyFailure(err, { idempotent: false }).maxKeyRetries === 0,
          `${c.tool} network drop must throw unknown-acceptance ProviderFaultError with stopProviderFailover=true`,
        );
        assert.equal(dropCalls, 1, `${c.tool} must never retry a second key after a network drop`);
      });

      // 2. 2xx response missing verifiable job ID / payload -> ProviderFaultError(acceptance="unknown", maxKeyRetries=0, stopProviderFailover=true), 1 attempt only.
      let emptyIdCalls = 0;
      await withMockFetch(async () => {
        emptyIdCalls += 1;
        return Response.json({ success: true, status: "pending", id: "   " });
      }, async () => {
        const cfg = restCfg(c.adapter, [`${c.tool}-id-k1`, `${c.tool}-id-k2`]);
        const provider = new RestProvider(`${c.adapter}_missingid_${c.tool}`, cfg, rotation, adapterFor(c.adapter));
        const binding = provider.bindings().find((b) => b.exposed.name === c.tool);
        assert.ok(binding, `Missing binding for ${c.tool}`);
        await assert.rejects(
          binding.call(c.args),
          (err: unknown) => err instanceof ProviderFaultError
            && err.acceptance === "unknown"
            && err.maxKeyRetries === 0
            && err.stopProviderFailover === true
            && classifyFailure(err, { idempotent: true }).failoverProvider === false
            && classifyFailure(err, { idempotent: false }).maxKeyRetries === 0,
          `${c.tool} 2xx response without verifiable ID must throw unknown-acceptance ProviderFaultError`,
        );
        assert.equal(emptyIdCalls, 1, `${c.tool} must never retry when 2xx lacks job ID`);
      });
    }
  } finally {
    rotation.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave 4-FixB regressions: Perplexity/Firecrawl /v1 baseUrl resolution, Exa nested alias conflicts, and DeepSeek 404 non-terminal failover", async () => {
  // 1. Perplexity & Firecrawl custom reverse-proxy /v1 baseUrl normalization.
  const capturedUrls: string[] = [];
  const pplx = adapterFor("perplexity");
  const fc = adapterFor("firecrawl");
  await withMockFetch(async (input) => {
    const url = String(input);
    capturedUrls.push(url);
    if (url.includes("/perplexity/")) {
      return Response.json({
        results: url.endsWith("/context")
          ? [{ url: "https://a.example", status: { type: "ok" }, markdown: LONG }]
          : [{ title: "Hit", url: "https://a.example", snippet: "ok" }],
      });
    }
    return Response.json({
      success: true,
      data: url.endsWith("/scrape")
        ? { markdown: LONG, metadata: { title: "Scraped", url: "https://a.example" } }
        : { web: [{ title: "FC Hit", url: "https://a.example", description: "ok" }] },
    });
  }, async () => {
    const pplxV1Cfg: ProviderConfig = {
      ...restCfg("perplexity", ["pplx-k1"]),
      integration: { kind: "rest", adapter: "perplexity", baseUrl: "https://proxy.example/perplexity/v1" },
    };
    await pplx.call("perplexity_context", { url: "https://a.example" }, "pplx-k1", pplxV1Cfg);
    await pplx.call("perplexity_search", { query: "q" }, "pplx-k1", pplxV1Cfg);
    const pplxCtxCfg: ProviderConfig = {
      ...restCfg("perplexity", ["pplx-k1"]),
      integration: { kind: "rest", adapter: "perplexity", baseUrl: "https://proxy.example/perplexity/v1/context" },
    };
    await pplx.call("perplexity_search", { query: "q" }, "pplx-k1", pplxCtxCfg);

    const fcLegacyScrapeCfg: ProviderConfig = {
      ...restCfg("firecrawl", ["fc-k1"]),
      integration: { kind: "rest", adapter: "firecrawl", baseUrl: "https://proxy.example/firecrawl/v1/scrape" },
    };
    await fc.call("firecrawl_scrape", { url: "https://a.example" }, "fc-k1", fcLegacyScrapeCfg);
    await fc.call("firecrawl_search", { query: "q" }, "fc-k1", fcLegacyScrapeCfg);
    const fcV1Cfg: ProviderConfig = {
      ...restCfg("firecrawl", ["fc-k1"]),
      integration: { kind: "rest", adapter: "firecrawl", baseUrl: "https://proxy.example/firecrawl/v1" },
    };
    await fc.call("firecrawl_scrape", { url: "https://a.example" }, "fc-k1", fcV1Cfg);
  });
  assert.deepEqual(capturedUrls, [
    "https://proxy.example/perplexity/v1/context",
    "https://proxy.example/perplexity/search",
    "https://proxy.example/perplexity/search",
    "https://proxy.example/firecrawl/v2/scrape",
    "https://proxy.example/firecrawl/v2/search",
    "https://proxy.example/firecrawl/v2/scrape",
  ]);

  // 2. Exa conflicting top-level and nested contents.* aliases throw InvalidRequestError; matching values succeed.
  const exa = adapterFor("exa");
  const exaCfg = restCfg("exa", ["exa-k1"]);
  for (const conflictingArgs of [
    { query: "q", maxAgeHours: 0, contents: { maxAgeHours: -1 } },
    { query: "q", text: true, contents: { text: false } },
    { query: "q", text: true, contents: { text: { maxCharacters: 500 } } },
    { query: "q", text: { maxCharacters: 1000 }, contents: { text: { maxCharacters: 500 } } },
    { query: "q", type: "lite", text: true, contents: { text: false } },
  ]) {
    await assert.rejects(
      exa.call("exa_search", conflictingArgs, "exa-k1", exaCfg),
      InvalidRequestError,
      `Expected conflicting Exa aliases to throw InvalidRequestError: ${JSON.stringify(conflictingArgs)}`,
    );
  }
  await withMockFetch(async () => Response.json({ results: [] }), async () => {
    await assert.doesNotReject(
      exa.call("exa_search", {
        query: "q",
        maxAgeHours: -1,
        text: { maxCharacters: 500, verbosity: "compact" },
        contents: { maxAgeHours: -1, text: { verbosity: "compact", maxCharacters: 500 } },
      }, "exa-k1", exaCfg),
    );
  });

  // 3. DeepSeek /v1/tools/fetch HTTP 404 must remain non-terminal so fetch_auto can fail over.
  const ds = adapterFor("deepseek");
  await withMockFetch(async () => new Response(JSON.stringify({ error: "HTTP 404 Not Found" }), { status: 404 }), async () => {
    await assert.rejects(
      ds.call("deepseek_fetch", { url: "https://spa.example/app" }, "ds-k1", restCfg("deepseek")),
      (err: unknown) => err instanceof TargetPageError
        && err.pageStatus === undefined
        && !isTerminalPageError(err)
        && classifyFailure(err).failoverProvider === true,
    );
  });
});
