import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { abortError, HttpError, InvalidRequestError, isAbortError, ProviderFaultError } from "../src/errors.js";
import { callWithRotation } from "../src/keys.js";
import { RestProvider, searchTool } from "../src/rest/base.js";
import { keyFingerprint, penaltyFor, RotationStore } from "../src/rotation.js";
import type { ProviderConfig } from "../src/types.js";

function withStore(run: (store: RotationStore, dir: string) => void): void {
  const dir = mkdtempSync(resolve(tmpdir(), "search-toolkit-store-"));
  const store = new RotationStore(resolve(dir, "state.db"));
  try {
    run(store, dir);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("round robin persists across RotationStore instances", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "search-toolkit-rotation-"));
  try {
    const path = resolve(dir, "state.db");
    const keys = ["key-one-123456", "key-two-123456", "key-three-123456"];
    const first = new RotationStore(path);
    assert.deepEqual(
      [first.select("exa", keys, true).slot, first.select("exa", keys, true).slot],
      [0, 1],
    );
    first.close();
    const second = new RotationStore(path);
    assert.equal(second.select("exa", keys, true).slot, 2);
    assert.equal(second.select("exa", keys, true).slot, 0);
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("health-aware rotation skips disabled keys", () => {
  withStore((store) => {
    const keys = ["key-one-123456", "key-two-123456"];
    const disabled = store.select("querit", keys, true);
    store.record(disabled, { ok: false, latencyMs: 10, httpStatus: 401 });
    assert.equal(store.select("querit", keys).slot, 1);
  });
});

test("health-aware rotation fails closed when every key is disabled", () => {
  withStore((store) => {
    const keys = ["key-one-123456"];
    const disabled = store.select("brave", keys, true);
    store.record(disabled, { ok: false, latencyMs: 10, httpStatus: 403 });
    assert.throws(() => store.select("brave", keys), /no healthy key slots/);
  });
});

test("penalties back off and honour Retry-After without ever being permanent", () => {
  assert.equal(penaltyFor(401, 0)?.status, "disabled");
  assert.equal(penaltyFor(401, 0)?.cooldownMs, 3_600_000);
  assert.equal(penaltyFor(401, 1)?.cooldownMs, 6 * 3_600_000);
  assert.equal(penaltyFor(401, 9)?.cooldownMs, 24 * 3_600_000);
  assert.equal(penaltyFor(402, 0)?.cooldownMs, 30 * 60_000);
  assert.equal(penaltyFor(429, 0)?.cooldownMs, 60_000);
  assert.equal(penaltyFor(429, 0, 90_000)?.cooldownMs, 90_000);
  assert.equal(penaltyFor(429, 0, 1)?.cooldownMs, 5_000);
  assert.equal(penaltyFor(429, 0, 999 * 3_600_000)?.cooldownMs, 6 * 3_600_000);
  assert.equal(penaltyFor(500, 0), undefined);
  assert.equal(penaltyFor(undefined, 0), undefined);
  assert.equal(penaltyFor(422, 0), undefined);
});

test("key health follows the key, not its position in the list", () => {
  withStore((store) => {
    const keys = ["key-alpha-123456", "key-bravo-123456"];
    const alpha = store.select("exa", keys, true);
    store.record(alpha, { ok: false, latencyMs: 5, httpStatus: 401 });
    // The operator reorders the pool: alpha is now slot 1 and must still be benched.
    const reordered = ["key-bravo-123456", "key-alpha-123456"];
    const picks = [store.select("exa", reordered).slot, store.select("exa", reordered).slot, store.select("exa", reordered).slot];
    assert.deepEqual(picks, [0, 0, 0]);
    assert.equal(store.status("exa", reordered).keys[1]?.status.status, "disabled");
    assert.equal(keyFingerprint(" key-alpha-123456 "), keyFingerprint("key-alpha-123456"));
  });
});

test("a benched key returns after its cool-down, and repeated faults back off further", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-02T00:00:00Z") });
  withStore((store) => {
    const keys = ["only-key-123456"];
    store.record(store.select("brave", keys, true), { ok: false, latencyMs: 5, httpStatus: 401 });
    assert.throws(() => store.select("brave", keys), /no healthy key slots available \(next recovery in 60m\)/);
    t.mock.timers.tick(61 * 60_000);
    const probation = store.select("brave", keys);
    assert.equal(probation.slot, 0);
    // Still invalid: the second strike earns a longer bench (6h), not a permanent ban.
    store.record(probation, { ok: false, latencyMs: 5, httpStatus: 401 });
    assert.equal(store.status("brave", keys).keys[0]?.status.recovers_in, "6h");
    t.mock.timers.tick(6 * 3_600_000 + 1);
    store.record(store.select("brave", keys), { ok: true, latencyMs: 5, httpStatus: 200 });
    const healed = store.status("brave", keys).keys[0]?.status;
    assert.equal(healed?.status, "healthy");
    assert.equal(healed?.strikes, undefined);
    assert.equal(healed?.cooldown_until, undefined);
  });
});

test("429 with Retry-After benches only for the advertised time", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-02T00:00:00Z") });
  withStore((store) => {
    const keys = ["rate-key-123456", "other-key-123456"];
    store.record(store.select("serper", keys, true), { ok: false, latencyMs: 5, httpStatus: 429, retryAfterMs: 20_000 });
    assert.equal(store.select("serper", keys).slot, 1);
    t.mock.timers.tick(21_000);
    assert.deepEqual(store.usableSlots("serper", keys), [0, 1]);
  });
});

test("server errors and tool errors never bench a key", () => {
  withStore((store) => {
    const keys = ["steady-key-123456"];
    store.record(store.select("exa", keys, true), { ok: false, latencyMs: 5, httpStatus: 503 });
    store.record(store.select("exa", keys), { ok: true, latencyMs: 5, toolError: true });
    const status = store.status("exa", keys).keys[0]?.status;
    assert.equal(status?.status, "healthy");
    assert.equal(status?.failures, 1);
    assert.equal(status?.tool_errors, 1);
  });
});

test("reset clears cool-downs for one slot or the whole pool", () => {
  withStore((store) => {
    const keys = ["reset-one-123456", "reset-two-123456"];
    store.record(store.select("exa", keys, true), { ok: false, latencyMs: 5, httpStatus: 401 });
    store.record(store.select("exa", keys, true), { ok: false, latencyMs: 5, httpStatus: 429 });
    assert.equal(store.usableSlots("exa", keys).length, 0);
    assert.equal(store.reset("exa", keys, 0), 1);
    assert.deepEqual(store.usableSlots("exa", keys), [0]);
    assert.equal(store.reset("exa", keys), 1);
    assert.deepEqual(store.usableSlots("exa", keys), [0, 1]);
    assert.equal(store.reset("exa", keys), 0);
  });
});

test("callWithRotation retries up to 3 keys when multiple keys hit retryable rate limits", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "search-toolkit-multikey-"));
  const store = new RotationStore(resolve(dir, "state.db"));
  try {
    const keys = ["key-one-123456", "key-two-123456", "key-three-123456"];
    const tried: number[] = [];
    const config: ProviderConfig = { enabled: true, auto: [], keys, integration: { kind: "rest", adapter: "serper" } };
    const result = await callWithRotation(store, "exa", config, { tools: ["web_search_exa"] }, async (selected) => {
      tried.push(selected.slot);
      if (selected.slot < 2) {
        store.record(selected, { ok: false, latencyMs: 5, httpStatus: 429 });
        throw new HttpError("Too Many Requests", 429);
      }
      store.record(selected, { ok: true, latencyMs: 5, httpStatus: 200 });
      return `ok-${selected.slot}`;
    });
    assert.equal(result, "ok-2");
    assert.deepEqual(tried, [0, 1, 2]);
    assert.deepEqual(store.usableSlots("exa", keys), [2]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("v1 slot-indexed health is adopted once and re-keyed by fingerprint", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "search-toolkit-legacy-"));
  try {
    const path = resolve(dir, "state.db");
    const legacy = new DatabaseSync(path);
    legacy.exec(`
      CREATE TABLE key_health (
        provider TEXT NOT NULL, slot INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'healthy',
        cooldown_until INTEGER, requests INTEGER NOT NULL DEFAULT 0, successes INTEGER NOT NULL DEFAULT 0,
        failures INTEGER NOT NULL DEFAULT 0, last_http_status INTEGER, last_latency_ms INTEGER, last_used_at INTEGER,
        PRIMARY KEY (provider, slot)
      );
      INSERT INTO key_health VALUES ('exa', 0, 'disabled', NULL, 40, 30, 10, 403, 120, 1);
      INSERT INTO key_health VALUES ('exa', 1, 'healthy', NULL, 9, 9, 0, 200, 80, 2);
    `);
    legacy.close();
    const store = new RotationStore(path);
    const keys = ["legacy-key-aaaa", "legacy-key-bbbb"];
    store.adoptLegacyState({ exa: keys });
    const first = store.status("exa", keys).keys;
    // The v1 permanent ban is not carried over; counters are.
    assert.equal(first[0]?.status.status, "healthy");
    assert.equal(first[0]?.status.requests, 40);
    assert.equal(first[0]?.status.failures, 10);
    assert.equal(first[1]?.status.requests, 9);
    store.record(store.select("exa", keys, true), { ok: true, latencyMs: 1 });
    store.adoptLegacyState({ exa: keys });
    assert.equal(store.status("exa", keys).keys[0]?.status.requests, 41, "second adoption is a no-op");
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("strikes decay after 24 hours without a penalty regardless of later diagnostics", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-02T00:00:00Z") });
  withStore((store) => {
    const keys = ["decay-key-123456"];
    // First 401 strike benches for 60m and sets last_penalty_at.
    store.record(store.select("brave", keys, true), {
      ok: false, latencyMs: 5, httpStatus: 401, error: "HTTP 401: bad key",
    });
    assert.equal(store.status("brave", keys).keys[0]?.status.recovers_in, "60m");
    assert.equal(store.status("brave", keys).keys[0]?.status.strikes, 1);

    t.mock.timers.tick(23 * 3_600_000);
    store.record(store.select("brave", keys), {
      ok: false, latencyMs: 5, httpStatus: 403, nonKeyError: true, error: "HTTP 403: safety policy",
    });
    t.mock.timers.tick(2 * 3_600_000);
    const recovered = store.select("brave", keys);
    store.record(recovered, {
      ok: false, latencyMs: 5, httpStatus: 401, error: "HTTP 401: bad key again",
    });
    // Strikes decayed to 0 before penalty calculation, so backoff starts at 60m instead of 6h.
    const status = store.status("brave", keys).keys[0]?.status;
    assert.equal(status?.recovers_in, "60m");
    assert.equal(status?.strikes, 1);
    t.mock.timers.tick(25 * 3_600_000);
    store.recordQuotaAuthError("brave", keys[0]!, 401, "unauthorized");
    assert.equal(store.status("brave", keys).keys[0]?.status.strikes, 1);
  });
});

test("half-open recovery leases a single canary probe under drain and sticky strategies", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-02T00:00:00Z") });
  withStore((store) => {
    const keys = ["canary-one-123456", "canary-two-123456"];
    // Bench slot 0 with a 60s 429 cooldown.
    const first = store.select("serper", keys, { strategy: "drain" });
    assert.equal(first.slot, 0);
    store.record(first, { ok: false, latencyMs: 5, httpStatus: 429 });

    // Once cooldown expires, the first caller probes slot 0 and holds a 30s probe lease.
    t.mock.timers.tick(61_000);
    const probe = store.select("serper", keys, { strategy: "drain" });
    assert.equal(probe.slot, 0);

    // A concurrent caller during the 30s probe lease routes to slot 1 instead of stampeding slot 0.
    const concurrent = store.select("serper", keys, { strategy: "drain" });
    assert.equal(concurrent.slot, 1);

    // Recording the probe outcome immediately clears probe_until.
    store.record(probe, { ok: true, latencyMs: 5, httpStatus: 200 });
    assert.equal(store.select("serper", keys, { strategy: "drain" }).slot, 0);

    // Also verify probe_until expires automatically after 30s even if a probe never records.
    store.record(store.select("serper", keys, { strategy: "sticky" }), { ok: false, latencyMs: 5, httpStatus: 429 });
    t.mock.timers.tick(61_000);
    const stickyProbe = store.select("serper", keys, { strategy: "sticky" });
    assert.equal(stickyProbe.slot, 0);
    assert.equal(store.select("serper", keys, { strategy: "sticky" }).slot, 1);
    t.mock.timers.tick(31_000);
    assert.deepEqual(store.slotSummary("serper", keys).healthy, [0, 1]);

    // A sole recovering slot still admits exactly one canary.
    store.record(store.select("serper", keys, { pin: 1 }), { ok: false, latencyMs: 5, httpStatus: 401 });
    const sole = store.select("serper", keys, { strategy: "drain" });
    assert.equal(sole.slot, 0);
    assert.equal(sole.probeUntil, Date.now() + 30_000);
    assert.throws(() => store.select("serper", keys, { strategy: "drain" }), /no healthy/);
  });
});

test("nonKeyError records diagnostics without incrementing failures or benching the key", () => {
  withStore((store) => {
    const keys = ["page-err-123456"];
    const sel = store.select("parallel", keys, true);
    store.record(sel, {
      ok: false,
      latencyMs: 12,
      httpStatus: 422,
      toolError: true,
      nonKeyError: true,
      error: "page answered 403",
    });
    const status = store.status("parallel", keys).keys[0]?.status;
    assert.equal(status?.status, "healthy");
    assert.equal(status?.requests, 1);
    assert.equal(status?.failures, 0);
    assert.equal(status?.tool_errors, 1);
    assert.equal(status?.last_error, "page answered 403");
    assert.equal(status?.strikes, undefined);
    assert.equal(status?.cooldown_until, undefined);
  });
});

test("RotationStore.close is idempotent", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "search-toolkit-close-"));
  const store = new RotationStore(resolve(dir, "state.db"));
  try {
    store.close();
    assert.doesNotThrow(() => store.close());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("allowExhausted and preserveExhausted let $0 promo calls reuse 402-exhausted slots without clearing exhaustion or bypassing 401/429", () => {
  withStore((store) => {
    const keys = ["promo-key-123456", "backup-key-123456"];
    const first = store.select("vercel", keys, { strategy: "drain" });
    store.record(first, { ok: false, latencyMs: 5, httpStatus: 402, exhausted: true });

    // Default summary benches slot 0; allowExhausted treats 402-exhausted slot 0 as healthy.
    assert.deepEqual(store.slotSummary("vercel", keys, undefined, false).healthy, [1]);
    assert.deepEqual(store.slotSummary("vercel", keys, undefined, true).healthy, [0, 1]);

    // allowExhausted selects slot 0 without setting a half-open probe_until lease (concurrent calls still see slot 0).
    const promoA = store.select("vercel", keys, { strategy: "drain", allowExhausted: true });
    const promoB = store.select("vercel", keys, { strategy: "drain", allowExhausted: true });
    assert.equal(promoA.slot, 0);
    assert.equal(promoB.slot, 0);

    // preserveExhausted keeps status="exhausted" and cooldown_until intact on success.
    const beforeCooldown = store.status("vercel", keys).keys[0]?.status.cooldown_until;
    store.record(promoA, { ok: true, latencyMs: 5, httpStatus: 200, preserveExhausted: true });
    const afterStatus = store.status("vercel", keys).keys[0]?.status;
    assert.equal(afterStatus?.status, "exhausted");
    assert.equal(afterStatus?.cooldown_until, beforeCooldown);

    // 401 disabled and 429 cooldown remain blocked even when allowExhausted is true.
    const single = ["only-key-123456"];
    store.record(store.select("p429", single, true), { ok: false, latencyMs: 5, httpStatus: 429 });
    assert.throws(() => store.select("p429", single, { allowExhausted: true }), /no healthy key slots/);
    store.record(store.select("p401", single, true), { ok: false, latencyMs: 5, httpStatus: 401 });
    assert.throws(() => store.select("p401", single, { allowExhausted: true }), /no healthy key slots/);
  });
});

test("provider_health cooldown_until clamps 5s..6h, isolates by capability, clears on success, and billing_account CRUD persists safely", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-01T00:00:00Z") });
  withStore((store) => {
    // Cooldown lower clamp to 5s and capability scoping.
    store.recordProviderOutcome("tavily_keyless", true, "search", 1_000);
    const searchCooldown = store.providerCooldownUntil("tavily_keyless", "search");
    assert.equal(searchCooldown, Date.now() + 5_000);
    assert.equal(store.providerCooldownUntil("tavily_keyless", "fetch"), undefined);

    // Upper clamp to 6h and preserving longer existing cooldown on shorter follow-up.
    store.recordProviderOutcome("tavily_keyless", true, "search", 24 * 3_600_000);
    const capped = store.providerCooldownUntil("tavily_keyless", "search");
    assert.equal(capped, Date.now() + 6 * 3_600_000);
    store.recordProviderOutcome("tavily_keyless", true, "search", 30_000);
    assert.equal(store.providerCooldownUntil("tavily_keyless", "search"), capped);

    // Success clears cooldown_until.
    store.recordProviderOutcome("tavily_keyless", false, "search");
    assert.equal(store.providerCooldownUntil("tavily_keyless", "search"), undefined);

    // billing_account save & read helpers.
    store.saveBillingAccount("exa", "main", JSON.stringify({ remaining: 42.5, unit: "usd" }), Date.now());
    store.saveBillingAccount("parallel", "team", JSON.stringify({ remaining: 100, unit: "usd" }), Date.now());
    assert.equal(store.readBillingAccounts().length, 2);
    const exaRows = store.readBillingAccounts("exa");
    assert.equal(exaRows.length, 1);
    assert.equal(exaRows[0]?.account, "main");
    assert.equal(exaRows[0]?.checked_at, Date.now());

    // Closed store returns [] safely without throwing.
    store.close();
    assert.deepEqual(store.readBillingAccounts("exa"), []);
  });
});

test("callWithRotation stops immediately on signal abort and releases its canary lease", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-02T00:00:00Z") });
  const dir = mkdtempSync(resolve(tmpdir(), "search-toolkit-rot-abort-"));
  const store = new RotationStore(resolve(dir, "state.db"));
  const cfg: ProviderConfig = {
    enabled: true,
    auto: ["search"],
    keys: ["k1-123456", "k2-123456"],
    strategy: "drain",
    integration: { kind: "rest", adapter: "brave" },
  };
  try {
    store.record(store.select("brave", cfg.keys, { pin: 0 }), { ok: false, latencyMs: 5, httpStatus: 429 });
    t.mock.timers.tick(61_000);
    const controller = new AbortController();
    let attempts = 0;
    await assert.rejects(
      callWithRotation(store, "brave", cfg, { tools: ["brave_web_search"], signal: controller.signal }, async (selection) => {
        attempts += 1;
        assert.equal(selection.slot, 0);
        assert.ok(selection.probeUntil);
        controller.abort("caller cancelled");
        throw new HttpError("HTTP 429: rate limit", 429);
      }),
      (err: unknown) => isAbortError(err, controller.signal),
    );
    assert.equal(attempts, 1, "aborted signal must not rotate to second key");
    assert.equal(store.select("brave", cfg.keys, { strategy: "drain" }).slot, 0);

    // Pre-aborted signal never invokes attempt.
    let preCalled = false;
    await assert.rejects(
      callWithRotation(store, "brave", cfg, { tools: ["brave_web_search"], signal: controller.signal }, async () => {
        preCalled = true;
        return "ok";
      }),
      (err: unknown) => isAbortError(err, controller.signal),
    );
    assert.equal(preCalled, false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invalid requests and partial REST aborts release the recovering key's canary lease", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-02T00:00:00Z") });
  const dir = mkdtempSync(resolve(tmpdir(), "search-toolkit-rot-validation-"));
  const store = new RotationStore(resolve(dir, "state.db"));
  const cfg: ProviderConfig = {
    enabled: true,
    auto: ["search"],
    keys: ["recovering-key", "backup-key"],
    strategy: "drain",
    integration: { kind: "rest", adapter: "brave" },
  };
  try {
    const recovering = store.select("brave", cfg.keys, { pin: 0 });
    store.record(recovering, { ok: false, latencyMs: 5, httpStatus: 429 });
    t.mock.timers.tick(61_000);
    const probe = store.database().prepare("SELECT probe_until FROM key_state WHERE provider = ? AND fp = ?");
    const probeUntil = () => probe.get(recovering.provider, recovering.fingerprint)?.probe_until;
    const invalidRequest = new InvalidRequestError("missing query");
    const [binding] = new RestProvider("brave", cfg, store, {
      tools: () => [searchTool("brave_web_search", "Brave", "Search the web")],
      call: async (_tool, args, key, _config, context) => {
        assert.equal(key, recovering.key);
        assert.ok(probeUntil(), "the recovering slot must have an active canary lease during the call");
        if (!args.query) throw invalidRequest;
        context?.recordFailure?.(abortError("one page was cancelled"));
        return { items: [] };
      },
    }).bindings();

    assert.ok(binding);
    await assert.rejects(binding.call({}), invalidRequest);
    assert.equal(probeUntil(), null, "local validation must release the lease immediately");
    await binding.call({ query: "partial results" });
    assert.equal(probeUntil(), null, "a returned partial result with an abort must release the lease immediately");
    assert.equal(store.status("brave", cfg.keys).keys[0]?.status.requests, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an older positive quota read does not restore a newly exhausted key", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-02T00:00:00Z") });
  withStore((store) => {
    const keys = ["stale-quota-key"];
    const readStartedAt = Date.now();
    t.mock.timers.tick(10);
    store.record(store.select("vercel_gateway", keys), {
      ok: false, latencyMs: 1, httpStatus: 402, error: "HTTP 402: insufficient balance",
    });
    store.recordQuota("vercel_gateway", keys[0]!, 10, { readStartedAt });
    const stale = store.status("vercel_gateway", keys).keys[0]?.status;
    assert.equal(stale?.status, "exhausted");
    assert.equal(stale?.quota_checked_at, readStartedAt);
    assert.equal(stale?.quota_stale, true);
    store.recordQuota("vercel_gateway", keys[0]!, 10, { readStartedAt: Date.now() });
    assert.equal(store.status("vercel_gateway", keys).keys[0]?.status.status, "healthy");
    assert.equal(store.status("vercel_gateway", keys).keys[0]?.status.quota_stale, undefined);
  });
});

test("single-slot canary backs off from 30s to 5m on repeated transport failures and clears on success", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  withStore((store) => {
    const keys = ["test-probe"];
    store.record(store.select("p", keys), { ok: false, httpStatus: 429, latencyMs: 1 });
    t.mock.timers.tick(61_000);
    for (const seconds of [30, 60, 120, 240, 300, 300]) {
      const probe = store.select("p", keys);
      assert.throws(() => store.select("p", keys), /no healthy/);
      store.record(probe, { ok: false, latencyMs: 2_000, ...(seconds === 30 ? { httpStatus: 503 } : {}) });
      assert.equal(store.slotStates("p", keys)[0]?.until, Date.now() + seconds * 1000);
      t.mock.timers.tick(seconds * 1000);
    }
    store.record(store.select("p", keys), { ok: true, latencyMs: 10 });
    assert.equal(store.select("p", keys).probeUntil, undefined);
  });
});

test("drain skips non-renewable depleted credits and non-idempotent calls avoid sunk keys", () => {
  withStore((store) => {
    const keys = ["spent", "backup"];
    store.recordQuota("p", keys[0]!, 0);
    store.database().exec("UPDATE key_state SET cooldown_until=0");
    assert.equal(store.select("p", keys, { strategy: "drain", keyMeta: [{ renewable: false }] }).slot, 1);
    assert.equal(store.select("p", keys, { strategy: "drain", idempotent: false }).slot, 1);
    assert.throws(() => store.select("p", [keys[0]!], { idempotent: false }), /no healthy/);
  });
});

test("only independent accounts can retry account exhaustion or workspace throttling", async (t) => {
  const rotation = new RotationStore(":memory:");
  t.after(() => rotation.close());
  const config: ProviderConfig = {
    enabled: true, auto: [], strategy: "drain", integration: { kind: "rest", adapter: "exa" },
    keys: ["a", "b", "unknown", "c"], keyMeta: [{ account: "one" }, { account: "one" }, {}, { account: "two" }],
  };
  for (const status of [402, 429]) {
    const tried: number[] = [];
    const run = (none: boolean) => callWithRotation(rotation, "exa", config, { tools: ["exa_search"] }, async (selection) => {
      tried.push(selection.slot);
      if (selection.slot !== 3) throw new ProviderFaultError("workspace", {
        scope: "workspace", acceptance: "not_accepted", status, benchScope: none ? "none" : "account",
      });
      return selection.slot;
    });
    assert.equal(await run(false), 3);
    assert.deepEqual(tried, [0, 3]);
    tried.length = 0;
    await assert.rejects(run(true), /workspace/);
    assert.deepEqual(tried, [0]);
  }
});

