import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { MonidError } from "../src/errors.js";
import { executeMonid, listPendingMonidRuns, reconcileMonidRuns } from "../src/monid-run.js";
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

    // Aged UNKNOWN and SUBMITTING receipts must never be released by the preflight TTL.
    db.prepare("UPDATE monid_runs SET updated_at = 1").run();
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

test("a stale CHECKING claim can be replaced and its late inspector cannot submit", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const run = () => executeMonid(db, "test-stale-check", "monid_keenable_search", { query: "stale" }, 5_000);
  const inspecting = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let inspections = 0;
  let submissions = 0;
  await withMockFetch(async (url) => {
    if (String(url).endsWith("/inspect")) {
      if (++inspections === 1) {
        inspecting.resolve();
        await resume.promise;
      }
      return zeroKeenableInspect();
    }
    submissions++;
    throw new Error("response lost");
  }, async () => {
    const original = run();
    await inspecting.promise;
    const prior = listPendingMonidRuns(db)[0]!;
    await assert.rejects(run(), /CHECKING/);
    db.prepare("UPDATE monid_runs SET updated_at = ? WHERE operation = ?").run(Date.now() - 301_000, prior.operation);
    await assert.rejects(run(), (error: unknown) => error instanceof MonidError && error.acceptance === "unknown");
    resume.resolve();
    await assert.rejects(original, /claim lost/);
    assert.equal(db.prepare("SELECT state FROM monid_runs WHERE operation = ?").get(prior.operation)?.state, "REJECTED");
    assert.equal(inspections, 2);
    assert.equal(submissions, 1);
    assert.deepEqual(listPendingMonidRuns(db).map((item) => item.state), ["UNKNOWN"]);
  });
});

test("only one concurrent Monid submission crosses /run, non-JSON rate limits remain read-only locally", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const key = "monid-journal-test";
  const run = () => executeMonid(db, key, "monid_keenable_search", { query: "same request" }, 5_000);
  let inspections = 0;
  let calls = 0;
  await withMockFetch(async (url) => {
    if (String(url).endsWith("/inspect")) {
      inspections++;
      return zeroKeenableInspect();
    }
    calls++;
    return new Response("<html>rate limited", { status: 429, headers: { "Retry-After": "12" } });
  }, async () => {
    const outcomes = await Promise.allSettled([run(), run()]);
    assert.ok(outcomes.every((outcome) => outcome.status === "rejected" && outcome.reason instanceof MonidError));
    assert.equal(calls, 1);
    assert.equal(inspections, 1);
    assert.equal(listPendingMonidRuns(db)[0]?.state, "UNKNOWN");
    const remote = outcomes[0]!;
    assert.ok(remote.status === "rejected" && remote.reason.status === 429 && remote.reason.retryAfterMs === 12_000);
    db.prepare("UPDATE monid_limits SET reset_at=?").run(Date.now() + 750);
    const changes = () => db.prepare("SELECT total_changes() AS n").get()?.n;
    const before = changes();
    await assert.rejects(run(), /limit is still active/);
    assert.equal(changes(), before);
  });
});

test("Monid reconciles all legacy duplicate receipts using only GET after ownership verification", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const key = "monid-reconcile-test";
  const run = () => executeMonid(db, key, "monid_keenable_search", { query: "pending" }, 5_000);
  db.exec(`CREATE TABLE monid_runs(operation TEXT PRIMARY KEY, key_ref TEXT NOT NULL, tool TEXT NOT NULL,
    digest TEXT NOT NULL, state TEXT NOT NULL, run_id TEXT, reported_micros INTEGER, created_at INTEGER, updated_at INTEGER)`);
  for (const id of ["a", "b", "mismatch"]) {
    db.prepare("INSERT INTO monid_runs VALUES (?,?,'monid_keenable_search','digest','RUNNING',?,NULL,1,1)")
      .run(id, keyFingerprint(key), id);
  }
  await withMockFetch(async () => new Response("unavailable", { status: 503 }), async () => {
    await assert.rejects(run(), (error: unknown) => error instanceof MonidError && error.status === 503);
  });
  assert.equal(listPendingMonidRuns(db).length, 3);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name='monid_runs_inflight_uniq'").get());
  const methods: string[] = [];
  await withMockFetch(async (url, init) => {
    methods.push(String(init?.method));
    const id = String(url).split("/").at(-1);
    return Response.json({ status: "COMPLETED", provider: "keenable", endpoint: "/promo/v1/search",
      runId: id, tag: id === "mismatch" ? "foreign-tag" : "search-" + id });
  }, async () => {
    const result = await reconcileMonidRuns(db, [key]);
    assert.equal(result.reconciled, 2);
    assert.deepEqual(result.pending.map((row) => row.run_id), ["mismatch"]);
    assert.deepEqual(methods, ["GET", "GET", "GET"]);
  });
});

test("a deferred Monid poll attempts verified cancellation and persists the remote stop", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let tag: string | undefined;
  let stopped = false;
  const current = () => ({ tag, provider: "keenable", endpoint: "/promo/v1/search", runId: "tracked",
    status: stopped ? "STOPPED" : "RUNNING", stoppable: true });
  await withMockFetch(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/inspect")) return zeroKeenableInspect();
    if (url.endsWith("/run")) {
      tag = JSON.parse(String(init?.body)).tag;
      return Response.json(current(), { status: 202, headers: { "Retry-After": "30" } });
    }
    if (url.endsWith("/tracked/stop")) {
      stopped = true;
      return Response.json({}, { status: 409 });
    }
    return Response.json(current());
  }, async () => {
    await assert.rejects(executeMonid(db, "test-cancel", "monid_keenable_search", { query: "stop" }, 1000), /beyond deadline/);
    assert.equal(stopped, true);
    assert.equal(db.prepare("SELECT state FROM monid_runs").get()?.state, "STOPPED");
  });
});

test("Monid validates trimmed publication dates before inspection and trims optional fields", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const adapter = new MonidAdapter();
  const call = (args: Record<string, unknown>) => adapter.call("monid_keenable_search", { query: "text", ...args },
    "monid-input-test", monidConfig(), { database: db });
  let requests = 0;
  let fields: Record<string, unknown> = {};
  await withMockFetch(async (url, init) => {
    requests++;
    if (String(url).endsWith("/inspect")) {
      const card = await zeroKeenableInspect().json();
      Object.assign(card.input.body.properties, { site: {}, published_after: {}, published_before: {} });
      return Response.json(card);
    }
    fields = JSON.parse(String(init?.body)).input.body;
    return new Response("bad gateway", { status: 502 });
  }, async () => {
    await assert.rejects(call({ publishedAfter: " 2026-99-99 " }), /Invalid Monid input/);
    await assert.rejects(call({ publishedAfter: "2026-03-01", publishedBefore: "2026-02-28" }), /Invalid Monid input/);
    assert.equal(requests, 0);
    await assert.rejects(call({ site: " docs.example.com ", publishedAfter: " 2026-02-28 ", publishedBefore: " 7d " }),
      (error: unknown) => error instanceof MonidError && error.status === 502 && error.acceptance === "unknown");
    assert.equal(fields.site, "docs.example.com");
    assert.equal(fields.published_after, "2026-02-28");
    assert.equal(fields.published_before, "7d");
  });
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
