import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { MonidError } from "../src/errors.js";
import { executeMonid } from "../src/monid-run.js";
import { MonidAdapter } from "../src/rest/providers/monid.js";
import { keyFingerprint } from "../src/rotation.js";
import type { ProviderConfig } from "../src/types.js";

function monidConfig(): ProviderConfig {
  return {
    enabled: true,
    auto: ["search", "fetch"],
    strategy: "drain",
    keys: ["monid_test_key_123456"],
    keyRefs: ["env:MONID_TEST_KEY"],
    integration: { kind: "rest", adapter: "monid" },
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

function zeroKeenableInspect(): Response {
  return Response.json({
    provider: "keenable",
    endpoint: "/promo/v1/search",
    price: { type: "PER_CALL", amount: { currency: "USD", value: 0 } },
    method: "POST",
    tags: ["promotion"],
    input: {
      body: {
        type: "object",
        properties: { query: {}, mode: {}, max_results: {}, snippet_max_length: {} },
        required: ["query"],
      },
    },
  });
}

test("executeMonid fails closed without network requests when a prior UNKNOWN or SUBMITTING journal entry exists", async () => {
  const db = new DatabaseSync(":memory:");
  const key = "monid_test_key_replay_123";
  const fields = { query: "replay guard test", mode: "fast", max_results: 5, snippet_max_length: 1500 };

  try {
    // 1. First call passes /inspect, writes SUBMITTING, then drops connection on /run -> journal transitions to UNKNOWN.
    await withMockFetch(async (input) => {
      if (String(input).endsWith("/v1/inspect")) return zeroKeenableInspect();
      throw new Error("ECONNRESET after POST /v1/run");
    }, async () => {
      await assert.rejects(
        executeMonid(db, key, "monid_keenable_search", fields, 5_000),
        (err: unknown) => err instanceof MonidError && err.acceptance === "unknown",
      );
    });

    // 2. Second call with the same inputs must fail closed BEFORE touching /inspect or /run!
    let fetchCalls = 0;
    await withMockFetch(async () => {
      fetchCalls += 1;
      return Response.json({});
    }, async () => {
      await assert.rejects(
        executeMonid(db, key, "monid_keenable_search", fields, 5_000),
        (err: unknown) => err instanceof MonidError && err.acceptance === "unknown" && /UNKNOWN/.test(err.message),
      );
      assert.equal(fetchCalls, 0, "Pending UNKNOWN journal entry must fail closed before any network call");
    });

    // 3. Simulate a crash that left the row stuck in SUBMITTING -> must also fail closed with 0 network calls!
    db.prepare(`UPDATE monid_runs SET state = 'SUBMITTING'`).run();
    await withMockFetch(async () => {
      fetchCalls += 1;
      return Response.json({});
    }, async () => {
      await assert.rejects(
        executeMonid(db, key, "monid_keenable_search", fields, 5_000),
        (err: unknown) => err instanceof MonidError && err.acceptance === "unknown" && /SUBMITTING/.test(err.message),
      );
      assert.equal(fetchCalls, 0, "Pending SUBMITTING journal entry must fail closed before any network call");
    });
  } finally {
    db.close();
  }
});

test("executeMonid rejects poll delay > timeoutMs immediately without sleeping and persists 60s default backoff on 429 without Retry-After", async () => {
  const db = new DatabaseSync(":memory:");
  const key = "monid_test_key_rl_123";
  const keyRef = keyFingerprint(key);

  try {
    // 1. 202 RUNNING with Retry-After: 30s and timeoutMs: 1000ms must reject immediately (< 400ms), NOT sleep 30s!
    const started = performance.now();
    await withMockFetch(async (input, init) => {
      if (String(input).endsWith("/v1/inspect")) return zeroKeenableInspect();
      const body = JSON.parse(String(init?.body ?? "{}")) as { tag?: string };
      return new Response(JSON.stringify({
        provider: "keenable",
        endpoint: "/promo/v1/search",
        price: { type: "PER_CALL", amount: { currency: "USD", value: 0 } },
        tag: body.tag,
        tenantId: "main",
        runId: "01JGXYZABCDEFGHJKMNPQRSTVW",
        status: "RUNNING",
        stoppable: false,
      }), { status: 202, headers: { "Content-Type": "application/json", "Retry-After": "30" } });
    }, async () => {
      await assert.rejects(
        executeMonid(db, key, "monid_keenable_search", { query: "poll deferred", mode: "fast", max_results: 3, snippet_max_length: 1000 }, 1_000),
        (err: unknown) => err instanceof MonidError && err.acceptance === "accepted" && /beyond deadline/i.test(err.message),
      );
    });
    assert.ok(performance.now() - started < 500, "Must throw immediately without sleeping when Retry-After > timeoutMs");

    // 2. HTTP 429 without Retry-After header persists a ~60s default cooldown in monid_limits.
    const before = Date.now();
    await withMockFetch(async () => new Response(JSON.stringify({ code: 429, errorCode: "RATE_LIMITED", message: "rate limited" }), { status: 429 }), async () => {
      await assert.rejects(
        executeMonid(db, key, "monid_keenable_search", { query: "rl test", mode: "fast", max_results: 3, snippet_max_length: 1000 }, 5_000),
        (err: unknown) => err instanceof MonidError && err.status === 429,
      );
    });
    const row = db.prepare(`SELECT reset_at FROM monid_limits WHERE key_ref = ? AND bucket = ?`).get(keyRef, "keenable") as { reset_at?: number } | undefined;
    assert.ok(row?.reset_at !== undefined && row.reset_at >= before + 55_000, "429 without Retry-After must persist ~60s default backoff");
  } finally {
    db.close();
  }
});

test("executeMonid blocks non-zero /inspect price before calling /run and handles #fragment URL stripping on monid_tinyfish_fetch", async () => {
  const db = new DatabaseSync(":memory:");
  const key = "monid_test_key_price_123";
  let runCalls = 0;

  try {
    // 1. Non-zero /inspect price must refuse before /run
    await withMockFetch(async (input) => {
      if (String(input).endsWith("/v1/inspect")) {
        return Response.json({
          provider: "keenable",
          endpoint: "/promo/v1/search",
          price: { type: "PER_CALL", amount: { currency: "USD", value: 0.005 } },
          method: "POST",
          tags: ["promotion"],
          input: {
            body: {
              type: "object",
              properties: { query: {}, mode: {}, max_results: {}, snippet_max_length: {} },
              required: ["query"],
            },
          },
        });
      }
      runCalls += 1;
      return Response.json({});
    }, async () => {
      await assert.rejects(
        executeMonid(db, key, "monid_keenable_search", { query: "paid check", mode: "fast", max_results: 3, snippet_max_length: 1000 }, 5_000),
        (err: unknown) => err instanceof MonidError && err.acceptance === "not_accepted" && /free/i.test(err.message),
      );
      assert.equal(runCalls, 0);
    });

    // 2. monid_tinyfish_fetch strips non-SPA #fragment when matching returned URL from upstream
    const adapter = new MonidAdapter();
    await withMockFetch(async (input, init) => {
      if (String(input).endsWith("/v1/inspect")) {
        return Response.json({
          provider: "tinyfish",
          endpoint: "/free/fetch",
          price: { type: "PER_RESULT", amount: { currency: "USD", value: 0 } },
          method: "POST",
          tags: ["free"],
          input: { body: { type: "object", properties: { urls: {}, format: {} }, required: ["urls"] } },
        });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { tag?: string };
      return Response.json({
        provider: "tinyfish",
        endpoint: "/free/fetch",
        price: { type: "PER_RESULT", amount: { currency: "USD", value: 0 } },
        tag: body.tag,
        tenantId: "main",
        runId: "01JGXYZABCDEFGHJKMNPQRSTVW",
        status: "COMPLETED",
        providerResponse: { httpStatus: 200 },
        output: {
          results: [{
            url: "https://docs.example.com/guide",
            final_url: "https://docs.example.com/guide",
            title: "Guide",
            text: "Full documentation body content for section anchor verification with detailed architecture notes and examples. ".repeat(6),
          }],
        },
        billing: { reportedCost: { currency: "USD", unit: "MICRO_DOLLAR", value: 0 } },
      });
    }, async () => {
      const res = await adapter.call(
        "monid_tinyfish_fetch",
        { url: "https://docs.example.com/guide#section-2" },
        key,
        monidConfig(),
        { database: db },
      ) as { text: string };
      assert.match(res.text, /Full documentation body content/);
    });
  } finally {
    db.close();
  }
});
