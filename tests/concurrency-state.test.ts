import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { prioritizeRenewable, recordIncludedCredits } from "../src/allowance.js";
import { ToolCatalogCache } from "../src/catalog.js";
import { FLAKY_SCORE, keyFingerprint, RotationStore } from "../src/rotation.js";
import { Singleflight } from "../src/singleflight.js";
import type { ToolkitConfig } from "../src/types.js";
import { BackgroundWorkTracker } from "../src/work-tracker.js";

const keys = ["alpha-test-000", "beta-test-111", "gamma-test-222"];

test("a second WAL connection can select stationary keys under a writer lock and rechecks a sole probe", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "st-wal-"));
  const path = join(dir, "state.db");
  const writer = new RotationStore(path);
  const reader = new RotationStore(path, { busyTimeoutMs: 0 });
  t.after(() => { reader.close(); writer.close(); rmSync(dir, { recursive: true, force: true }); });
  writer.stateDb().withImmediateTransaction(() => {
    assert.equal(reader.select("p", keys, { pin: 0 }).slot, 0);
    assert.equal(reader.select("p", keys, { strategy: "drain" }).slot, 0);
    assert.equal(reader.select("p", keys, { strategy: "sticky" }).slot, 0);
    assert.throws(() => reader.select("p", keys), /locked/);
  });
  writer.record(writer.select("p", keys, { pin: 0 }), { ok: false, httpStatus: 429, latencyMs: 1 });
  writer.database().exec("UPDATE key_state SET cooldown_until = 0");
  const probe = reader.select("p", [keys[0]!]);
  assert.ok(probe.probeUntil);
  assert.throws(() => writer.select("p", [keys[0]!]), /no healthy/);
  reader.record(probe, { ok: false, httpStatus: 503, latencyMs: 2 });
  assert.equal(writer.slotStates("p", keys)[0]?.state, "benched");
  reader.close();
  reader.record(probe, { ok: true, latencyMs: 1 });
  assert.throws(() => reader.database(), /closed/);
});

test("legacy adoption waits for each resolved pool, references follow rotation without hashing unresolved keys", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "st-refs-"));
  const path = join(dir, "state.db");
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE key_health(provider TEXT,slot INTEGER,requests INTEGER,successes INTEGER,failures INTEGER,
      last_http_status INTEGER,last_latency_ms INTEGER,last_used_at INTEGER);
    INSERT INTO key_health VALUES ('p',0,20,19,1,200,1,1), ('q',0,10,9,1,200,1,1);
    CREATE TABLE plan_allowance (provider TEXT, fp TEXT, remaining REAL, capacity REAL, observed INTEGER,
      renews INTEGER, PRIMARY KEY(provider,fp));
  `);
  db.close();
  const store = new RotationStore(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const ref = "hushkey:TEST_REF";
  store.adoptLegacyState({ p: keys, q: [ref] });
  store.adoptLegacyState({ p: [keys[2]!], q: keys });
  assert.equal(store.status("p", keys).keys[2]?.status.requests, 0);
  assert.equal(store.status("q", keys).keys[0]?.status.requests, 10);
  store.recordQuota("q", keys[0]!, 0, { keyRef: ref, planLimit: 100, resetsAt: 123 });
  recordIncludedCredits(store, "q", keys[0]!, 4, 5, Date.now(), undefined, "credits", ref);
  const history = store.status("q", [ref]).keys[0]!;
  assert.equal(history.masked, "<hushkey:pending>");
  assert.equal(history.status.quota_plan_limit, 100);
  assert.equal(history.status.quota_resets_at, 123);
  assert.equal(history.status.quota_remaining, 0);
  assert.equal(history.status.key_ref, undefined);
  assert.equal(store.slotStates("q", [ref])[0]?.state, "benched");
  store.recordQuota("q", ref, 999);
  assert.equal(store.database().prepare("SELECT 1 FROM key_state WHERE fp=?").get(keyFingerprint(ref)), undefined);
  const pending = store.select("q", keys, { pin: 0, keyRefs: [ref] });
  store.associateKeyRef("q", keys[1]!, ref);
  store.record(pending, { ok: false, latencyMs: 2, httpStatus: 402 });
  assert.equal(store.slotStates("q", [ref])[0]?.state, "healthy");
  assert.equal(store.slotStates("q", keys)[0]?.state, "benched");
  assert.equal(store.database().prepare("SELECT 1 FROM plan_allowance WHERE key_ref=?").get(ref), undefined);
  assert.equal(store.stateDb().quickCheck().ok, true);
});

test("legacy schema_version 2 prevents reassigning migrated slot history to replacement keys", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "st-migrated-"));
  const path = join(dir, "state.db");
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta VALUES ('schema_version','2');
    CREATE TABLE key_health(provider TEXT,slot INTEGER,requests INTEGER,successes INTEGER,failures INTEGER,
      last_http_status INTEGER,last_latency_ms INTEGER,last_used_at INTEGER);
    INSERT INTO key_health VALUES ('p',0,20,19,1,200,1,1);
  `);
  db.close();
  const store = new RotationStore(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.adoptLegacyState({ p: [keys[2]!] });
  assert.equal(store.status("p", [keys[2]!]).keys[0]?.status.requests, 0);
  assert.equal(store.database().prepare("SELECT requests FROM key_health").get()?.requests, 20);
});

test("account propagation updates health once and preserves stronger faults, request evidence and reset ownership", (t) => {
  const store = new RotationStore(":memory:");
  t.after(() => store.close());
  for (const [first, second] of [[429, 401], [401, 429], [402, 429], [429, 402]] as const) {
    const p = String(first) + second;
    const a = store.select(p, keys, { pin: 0 });
    const b = store.select(p, keys, { pin: 0 });
    store.record(a, { ok: false, httpStatus: first, latencyMs: 1 });
    store.record(b, { ok: false, httpStatus: second, latencyMs: 2 });
    const state = store.status(p, keys).keys[0]!.status;
    assert.equal(state.status, first === 401 || second === 401 ? "disabled" : "exhausted");
    assert.equal(state.requests, 2);
    store.reset(p, keys);
    store.record(a, { ok: false, httpStatus: 401, latencyMs: 3 });
    assert.equal(store.status(p, keys).keys[0]?.status.status, "healthy");
  }
  store.record(store.select("p", keys, { pin: 1 }), { ok: false, httpStatus: 401, latencyMs: 21 });
  const primary = store.select("p", keys, { pin: 0 });
  store.recordWithPropagation(primary, { ok: false, nonKeyError: true, latencyMs: 17 }, {
    status: 402, siblings: keys.map((key) => ({ key })),
  });
  const rows = store.status("p", keys).keys.map(({ status }) => status);
  assert.deepEqual(rows.map((row) => row.status), ["exhausted", "disabled", "exhausted"]);
  assert.deepEqual(rows.map((row) => row.requests), [1, 1, 0]);
  assert.deepEqual(rows.map((row) => row.failures), [1, 1, 0]);
  assert.deepEqual(rows.map((row) => row.last_latency_ms), [17, 21, null]);
  assert.equal(rows[2]!.last_used_at, null);
  store.database().exec(`CREATE TRIGGER stop_write BEFORE INSERT ON key_state
    WHEN NEW.provider='fail' AND NEW.status='cooldown' AND NEW.fp='${keyFingerprint(keys[1]!)}'
    BEGIN SELECT RAISE(ABORT,'rollback'); END`);
  assert.throws(() => store.recordWithPropagation(store.select("fail", keys, { pin: 0 }), {
    ok: false, latencyMs: 1, httpStatus: 429,
  }, { siblings: [{ key: keys[1]! }] }), /rollback/);
  assert.equal(store.status("fail", keys).keys[0]?.status.requests, 0);
});

test("late zero and monthly observations cannot undo newer success or balance", (t) => {
  const store = new RotationStore(":memory:");
  t.after(() => store.close());
  const selection = store.select("p", keys);
  const now = Date.now();
  store.record(selection, { ok: true, latencyMs: 1 });
  store.recordQuotaAuthError("p", keys[0]!, 401, "late rejection", now - 1);
  assert.equal(store.status("p", keys).keys[0]?.status.status, "healthy");
  store.recordQuota("p", keys[0]!, 0, { readStartedAt: now - 1 });
  store.recordMonthlyRequestQuota(selection, { limit: 100, remaining: 1 }, now);
  store.recordMonthlyRequestQuota(selection, { limit: 100, remaining: 80 }, now - 1);
  const state = store.status("p", keys).keys[0]!.status;
  assert.equal(state.status, "healthy");
  assert.deepEqual(state.monthlyRequests, { limit: 100, remaining: 1, checkedAt: now });
});

test("hedge losses expire, a success clears them, reset and GC preserve other scopes", (t) => {
  const store = new RotationStore(":memory:");
  t.after(() => store.close());
  for (let i = 0; i < 3; i++) store.recordHedgeLoss("p", "search", 1_200, 1_000);
  const snapshot = store.providerHealthSnapshot("search");
  assert.equal(snapshot.hedgeLosses.get("p"), 3);
  assert.equal(snapshot.censoredLatency.get("p"), 1_200);
  assert.ok(snapshot.failureScores.get("p")! >= FLAKY_SCORE);
  assert.equal(store.providerHealthSnapshot("search", Date.now() + 3_600_000).hedgeLosses.size, 0);
  store.recordProviderOutcome("p", false, "search", undefined, 25);
  assert.equal(store.providerHealthSnapshot("search").latencies.get("p"), 25);
  store.recordHedgeLoss("p", "fetch", 1_000, 1_000);
  assert.equal(store.resetProviderHealth("p", "fetch"), 1);
  store.recordProviderOutcome("old", true, "search");
  store.recordQuota("old", keys[0]!, 42);
  assert.equal(store.gcState(new Set(["p"])), 2);
  assert.equal(store.providerHealthSnapshot("search").latencies.get("p"), 25);
});

test("allowance promotion respects adjacent peers, thresholds, policy, and complete unexpired snapshots", (t) => {
  const rotation = new RotationStore(":memory:");
  t.after(() => rotation.close());
  const config: ToolkitConfig = { version: 2, statePath: ":memory:", providers: {} };
  const ctx = { rotation, config, bindings: new Map(), noteOutcome() {}, noteLatency() {} };
  const entry = (provider: string, peer = true, tierGroup = "general") => {
    config.providers[provider] ??= { enabled: true, auto: ["search"], keys: [provider], defaultTier: "free",
      integration: { kind: "rest", adapter: "brave" } };
    return { candidate: { name: provider, peer, tierGroup }, candidateRank: 1,
      binding: { provider, upstreamName: provider, exposed: { name: provider, inputSchema: { type: "object" as const } }, call: async () => ({}) } };
  };
  const first = entry("one");
  const second = entry("two");
  const now = Date.now();
  const order = (entries = [first, second]) => prioritizeRenewable(entries, ctx, "search")[0]?.binding.provider;
  recordIncludedCredits(rotation, "one", "one", 76, 100, now - 100);
  recordIncludedCredits(rotation, "two", "two", 90, 100, now - 100);
  assert.equal(order(), "one");
  recordIncludedCredits(rotation, "two", "two", 91, 100, now - 80);
  assert.equal(order(), "two");
  assert.equal(order([entry("vertical", false), second]), "vertical");
  assert.equal(order([first, entry("other", true, "news"), second]), "one");
  assert.equal(order([first, entry("other", false), second]), "one");
  config.routing = { allowancePolicy: "off" };
  assert.equal(order(), "one");
  config.routing = { preset: "economy" };
  config.providers.two!.defaultTier = "paid";
  assert.equal(order(), "one");
  config.providers.two!.defaultTier = "free";
  assert.equal(order(), "two");
  const selection = rotation.select("two", ["two"]);
  rotation.recordMonthlyRequestQuota(selection, { remaining: 0, limit: 200, resetsAt: now + 10_000 }, now - 50);
  assert.equal(order(), "one");
  rotation.recordMonthlyRequestQuota(selection, { remaining: 0, limit: 200, resetsAt: now - 1 }, now - 30);
  assert.equal(order(), "two");
  recordIncludedCredits(rotation, "two", "two", 9, 100, now);
  assert.equal(order([entry("empty"), second]), "empty");
  config.routing = { allowancePolicy: "balanced" };
  const renews = now + 86_400_000;
  const low = entry("low");
  const high = entry("high");
  recordIncludedCredits(rotation, "low", "low", 49, 100, now, renews);
  recordIncludedCredits(rotation, "high", "high", 60, 100, now, renews);
  // Both clear the 15-point promotion threshold relative to the same leader.
  assert.equal(order([entry("empty"), low, high]), "high");

  // Urgent peer expiring tomorrow (55%) promotes over non-urgent leader (60%, 25 days left) even below 15-point delta.
  const steady = entry("steady");
  const expiring = entry("expiring");
  recordIncludedCredits(rotation, "steady", "steady", 60, 100, now, now + 25 * 86_400_000);
  recordIncludedCredits(rotation, "expiring", "expiring", 55, 100, now, now + 86_400_000);
  assert.equal(order([steady, expiring]), "expiring");

  // Under economy (aggressive), a paid leader with 90% remaining does not block an adjacent 80% free peer.
  config.routing = { preset: "economy" };
  const paidLead = entry("paidLead");
  const freePeer = entry("freePeer");
  config.providers.paidLead!.defaultTier = "paid";
  config.providers.freePeer!.defaultTier = "free";
  recordIncludedCredits(rotation, "paidLead", "paidLead", 90, 100, now);
  recordIncludedCredits(rotation, "freePeer", "freePeer", 80, 100, now);
  assert.equal(order([paidLead, freePeer]), "freePeer");

  // Out-of-range persisted cursor after shrinking key pool still selects slot 0 safely.
  rotation.database().prepare("INSERT OR REPLACE INTO provider_cursor(provider, next_slot) VALUES ('freePeer', 5)").run();
  assert.equal(order([paidLead, freePeer]), "freePeer");
});

test("tool catalog rejects stale discovery from an older config or same-config refresh", (t) => {
  const store = new RotationStore(":memory:");
  const old = new ToolCatalogCache(store.database());
  const fresh = new ToolCatalogCache(store.database());
  t.after(() => { fresh.close(); old.close(); store.close(); });
  old.get("p", "v1");
  fresh.get("p", "v2");
  fresh.set("p", "v2", [{ name: "fresh", inputSchema: { type: "object" } }]);
  old.set("p", "v1", []);
  fresh.set("p", "v2", [], Date.now() - 1_000);
  assert.equal(fresh.get("p", "v2")?.tools[0]?.name, "fresh");
});

test("singleflight tracks underlying work and never aborts a completed task when the waiter settles", async () => {
  const tracker = new BackgroundWorkTracker();
  const caller = new AbortController();
  let shared: AbortSignal | undefined;
  let removed = 0;
  const flight = new Singleflight(async (signal) => {
    shared = signal;
    return 42;
  }, () => { removed++; }, (promise) => tracker.track(promise, { critical: true }));
  assert.equal(tracker.criticalCount, 1);
  const waiting = flight.join(caller.signal);
  await flight.promise;
  caller.abort();
  assert.equal(await waiting, 42);
  assert.equal(shared?.aborted, false);
  assert.equal(removed, 1);
  assert.equal(tracker.activeCount, 0);
});
