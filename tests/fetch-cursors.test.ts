import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { FetchCursorStore, isFetchCursorToken } from "../src/fetch-cursors.js";
import { StateDb } from "../src/state-db.js";

test("FetchCursorStore issues opaque 128-bit cursors, hashes tokens at rest, and allows retry-safe reads", (t) => {
  const baseNow = Date.parse("2026-11-01T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: baseNow });
  const dir = mkdtempSync(join(tmpdir(), "st-cursors-basic-"));
  const stateDb = new StateDb(join(dir, "state.db"));
  const store = new FetchCursorStore(stateDb);
  try {
    const secretUrl = "https://docs.example.com/private/path?token=super-secret#intro";
    const cursor = store.issue({
      principalScope: "principal-alpha",
      policyDigest: "policy-sha256-aaa",
      url: secretUrl,
      section: "Rate Limits",
      findQuery: "burst",
      nextOffset: 4_096,
      revision: "rev-01",
      provider: "keenable",
      tool: "keenable_fetch",
      fullDocument: true,
      ttlMs: 60_000,
    });

    assert.equal(isFetchCursorToken(cursor), true);
    assert.match(cursor, /^c_[A-Za-z0-9_-]{22}$/);
    assert.equal(cursor.includes("docs.example.com"), false);
    assert.equal(cursor.includes("super-secret"), false);
    assert.equal(cursor.includes("Rate Limits"), false);

    // Raw cursor token must never appear in SQLite; only its SHA-256 digest is stored.
    const rawRows = stateDb.database().prepare("SELECT token_hash, url, section, find_query, full_document FROM fetch_cursors").all() as Array<{
      token_hash: string;
      url: string;
      section: string | null;
      find_query: string | null;
      full_document: number;
    }>;
    assert.equal(rawRows.length, 1);
    assert.equal(rawRows[0]?.token_hash, createHash("sha256").update(cursor).digest("hex"));
    assert.notEqual(rawRows[0]?.token_hash, cursor);
    assert.equal(rawRows[0]?.url, "https://docs.example.com/private/path?token=super-secret");
    assert.equal(rawRows[0]?.section, "Rate Limits");
    assert.equal(rawRows[0]?.find_query, "burst");
    assert.equal(rawRows[0]?.full_document, 1);

    // Non-destructive retry-safe resolution (anchors stripped consistently).
    const auth = {
      principalScope: "principal-alpha",
      policyDigest: "policy-sha256-aaa",
      url: "https://docs.example.com/private/path?token=super-secret#other-anchor",
    };
    const first = store.resolve(cursor, auth);
    const second = store.resolve(cursor, auth);
    assert.deepEqual(first, second);
    assert.deepEqual(first, {
      principalScope: "principal-alpha",
      policyDigest: "policy-sha256-aaa",
      url: "https://docs.example.com/private/path?token=super-secret",
      section: "Rate Limits",
      findQuery: "burst",
      nextOffset: 4_096,
      revision: "rev-01",
      provider: "keenable",
      tool: "keenable_fetch",
      fullDocument: true,
      expiresAt: baseNow + 60_000,
      createdAt: baseNow,
    });
  } finally {
    store.close();
    // Closing FetchCursorStore must not close a borrowed StateDb.
    assert.equal(stateDb.isClosed, false);
    stateDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FetchCursorStore enforces principal, policy, URL, SPA-hash, and expiry isolation uniformly", (t) => {
  const baseNow = Date.parse("2026-11-01T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: baseNow });
  const db = new DatabaseSync(":memory:");
  const store = new FetchCursorStore(db, { defaultTtlMs: 30_000 });
  try {
    const cursor = store.issue({
      principalScope: "user-a",
      policyDigest: "pol-1",
      url: "https://app.example.com/#/docs/v1",
      nextOffset: 1_000,
      revision: "r1",
      provider: "parallel",
      tool: "parallel_extract",
    });

    // Wrong principal, wrong policy, wrong URL, wrong SPA hash route, malformed or unknown tokens all return undefined uniformly.
    assert.equal(store.resolve(cursor, { principalScope: "user-b", policyDigest: "pol-1" }), undefined);
    assert.equal(store.resolve(cursor, { principalScope: "user-a", policyDigest: "pol-2" }), undefined);
    assert.equal(store.resolve(cursor, { principalScope: "user-a", policyDigest: "pol-1", url: "https://app.example.com/#/docs/v2" }), undefined);
    assert.equal(store.resolve(cursor, { principalScope: "user-a", policyDigest: "pol-1", url: "https://other.example.com/" }), undefined);
    assert.equal(store.resolve("not-a-cursor", { principalScope: "user-a", policyDigest: "pol-1" }), undefined);
    assert.equal(store.resolve(`c_${"A".repeat(22)}`, { principalScope: "user-a", policyDigest: "pol-1" }), undefined);

    // Matching principal + policy + SPA hash route resolves cleanly before expiry.
    assert.equal(
      store.resolve(cursor, { principalScope: "user-a", policyDigest: "pol-1", url: "https://app.example.com/#/docs/v1" })?.nextOffset,
      1_000,
    );

    // Exact expiry boundary returns undefined.
    t.mock.timers.tick(30_000);
    assert.equal(store.resolve(cursor, { principalScope: "user-a", policyDigest: "pol-1" }), undefined);
    assert.equal(store.count(), 0);
    assert.equal(store.pruneExpired(), 1);
  } finally {
    store.close();
    db.close();
  }
});

test("FetchCursorStore prunes expired entries periodically, enforces maxEntries, and revokes per principal", (t) => {
  const baseNow = Date.parse("2026-11-01T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: baseNow });
  const db = new DatabaseSync(":memory:");
  const store = new FetchCursorStore(db, { maxEntries: 2 });
  try {
    const c1 = store.issue({
      principalScope: "p1",
      policyDigest: "d1",
      url: "https://example.com/1",
      nextOffset: 100,
      revision: "r1",
      provider: "you",
      tool: "you_contents",
      ttlMs: 10_000,
    });
    t.mock.timers.tick(10);
    const c2 = store.issue({
      principalScope: "p1",
      policyDigest: "d1",
      url: "https://example.com/2",
      nextOffset: 200,
      revision: "r2",
      provider: "you",
      tool: "you_contents",
      ttlMs: 60_000,
    });
    t.mock.timers.tick(10);
    const c3 = store.issue({
      principalScope: "p2",
      policyDigest: "d2",
      url: "https://example.com/3",
      nextOffset: 300,
      revision: "r3",
      provider: "you",
      tool: "you_contents",
      ttlMs: 60_000,
    });

    // maxEntries=2 evicted earliest-expiring c1 while preserving c2 and c3.
    assert.equal(store.resolve(c1, { principalScope: "p1", policyDigest: "d1" }), undefined);
    assert.ok(store.resolve(c2, { principalScope: "p1", policyDigest: "d1" }));
    assert.ok(store.resolve(c3, { principalScope: "p2", policyDigest: "d2" }));

    // Revoking p1 removes c2 without touching p2's c3.
    assert.equal(store.revokeForPrincipal("p1"), 1);
    assert.equal(store.resolve(c2, { principalScope: "p1", policyDigest: "d1" }), undefined);
    assert.ok(store.resolve(c3, { principalScope: "p2", policyDigest: "d2" }));

    // Periodic pruning cleans expired rows on subsequent issue after 60s.
    t.mock.timers.tick(65_000);
    const c4 = store.issue({
      principalScope: "p2",
      policyDigest: "d2",
      url: "https://example.com/4",
      nextOffset: 400,
      revision: "r4",
      provider: "you",
      tool: "you_contents",
      ttlMs: 60_000,
    });
    assert.equal(store.resolve(c3, { principalScope: "p2", policyDigest: "d2" }), undefined);
    assert.ok(store.resolve(c4, { principalScope: "p2", policyDigest: "d2" }));
    const rawTotal = (db.prepare("SELECT COUNT(*) AS count FROM fetch_cursors").get() as { count: number }).count;
    assert.equal(rawTotal, 1);

    store.close();
    assert.doesNotThrow(() => store.close());
    assert.equal(store.resolve(c4, { principalScope: "p2", policyDigest: "d2" }), undefined);
  } finally {
    db.close();
  }
});
