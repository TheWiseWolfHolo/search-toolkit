import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { StateDb } from "./state-db.js";
import { stripPageAnchor } from "./url-utils.js";

const CURSOR_PATTERN = /^c_[A-Za-z0-9_-]{22}$/;
const DEFAULT_CURSOR_TTL_MS = 30 * 60_000;
const DEFAULT_MAX_CURSORS = 2_000;
const PRUNE_INTERVAL_MS = 60_000;
const PRUNE_WRITE_CADENCE = 32;

export interface FetchCursorStoreOptions {
  /** Default cursor lifetime in ms when `issue()` omits `ttlMs` (default 30 minutes). */
  defaultTtlMs?: number;
  /** Maximum active cursor rows retained before oldest-expiring entries are pruned (default 2000; 0 disables cap). */
  maxEntries?: number;
}

export interface IssueFetchCursorInput {
  principalScope: string;
  policyDigest: string;
  url: string;
  section?: string | undefined;
  findQuery?: string | undefined;
  nextOffset: number;
  revision: string;
  provider: string;
  tool: string;
  fullDocument?: boolean | undefined;
  ttlMs?: number | undefined;
}

export interface ResolveFetchCursorAuth {
  principalScope: string;
  policyDigest: string;
  url?: string | undefined;
}

export interface FetchCursorRecord {
  principalScope: string;
  policyDigest: string;
  url: string;
  section?: string;
  findQuery?: string;
  nextOffset: number;
  revision: string;
  provider: string;
  tool: string;
  fullDocument: boolean;
  expiresAt: number;
  createdAt: number;
}

interface RawCursorRow {
  principal_scope: string;
  policy_digest: string;
  url: string;
  section: string | null;
  find_query: string | null;
  next_offset: number;
  revision: string;
  provider: string;
  tool: string;
  full_document: number;
  expires_at: number;
  created_at: number;
}

function isStateDb(value: string | DatabaseSync | StateDb): value is StateDb {
  return typeof value === "object" && value !== null && "database" in value && typeof value.database === "function";
}

function hashCursor(cursor: string): string {
  return createHash("sha256").update(cursor, "utf8").digest("hex");
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.byteLength !== bufB.byteLength) return false;
  return timingSafeEqual(bufA, bufB);
}

function normalizeCursorUrl(raw: string): string {
  const trimmed = raw.trim();
  try {
    const parsed = new URL(trimmed);
    stripPageAnchor(parsed);
    return parsed.toString();
  } catch {
    return trimmed;
  }
}

/**
 * Opaque, principal-scoped SQLite cursor store for paginated `fetch_auto` reads.
 *
 * Security invariants:
 * - Issued cursors are 128-bit random opaque tokens (`c_<22 base64url chars>`),
 *   containing zero URL, path, provider, or credential information.
 * - Only SHA-256 digests (`token_hash`) are persisted in SQLite.
 * - `resolve()` enforces principal, policy digest, optional URL equality, and expiry,
 *   returning `undefined` uniformly for expired, cross-principal, or missing cursors.
 * - Reads are non-destructive so client retries safely re-resolve the same cursor.
 */
export class FetchCursorStore {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private readonly defaultTtlMs: number;
  private readonly maxEntries: number;
  private readonly insertStmt: StatementSync;
  private readonly selectStmt: StatementSync;
  private readonly pruneStmt: StatementSync;
  private readonly evictExcessStmt: StatementSync;
  private readonly countStmt: StatementSync;
  private readonly revokePrincipalStmt: StatementSync;
  private lastPrunedAt = 0;
  private writesSincePrune = 0;
  private closed = false;

  constructor(pathOrDb: string | DatabaseSync | StateDb, options: FetchCursorStoreOptions = {}) {
    if (typeof pathOrDb === "string") {
      mkdirSync(dirname(pathOrDb), { recursive: true });
      this.db = new DatabaseSync(pathOrDb);
      this.ownsDb = true;
      this.db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA temp_store = MEMORY;
      `);
    } else if (isStateDb(pathOrDb)) {
      this.db = pathOrDb.database();
      this.ownsDb = false;
    } else {
      this.db = pathOrDb;
      this.ownsDb = false;
    }

    this.defaultTtlMs = options.defaultTtlMs !== undefined && Number.isFinite(options.defaultTtlMs) && options.defaultTtlMs > 0
      ? Math.round(options.defaultTtlMs)
      : DEFAULT_CURSOR_TTL_MS;
    this.maxEntries = options.maxEntries !== undefined && Number.isInteger(options.maxEntries) && options.maxEntries >= 0
      ? options.maxEntries
      : DEFAULT_MAX_CURSORS;

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS fetch_cursors (
        token_hash TEXT PRIMARY KEY,
        principal_scope TEXT NOT NULL,
        policy_digest TEXT NOT NULL,
        url TEXT NOT NULL,
        section TEXT,
        find_query TEXT,
        next_offset INTEGER NOT NULL,
        revision TEXT NOT NULL,
        provider TEXT NOT NULL,
        tool TEXT NOT NULL,
        full_document INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS fetch_cursors_expires ON fetch_cursors(expires_at);
    `);

    this.insertStmt = this.db.prepare(`
      INSERT INTO fetch_cursors(
        token_hash, principal_scope, policy_digest, url, section, find_query,
        next_offset, revision, provider, tool, full_document, expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.selectStmt = this.db.prepare(`
      SELECT
        principal_scope, policy_digest, url, section, find_query,
        next_offset, revision, provider, tool, full_document, expires_at, created_at
      FROM fetch_cursors
      WHERE token_hash = ?
    `);
    this.pruneStmt = this.db.prepare("DELETE FROM fetch_cursors WHERE expires_at <= ?");
    this.evictExcessStmt = this.db.prepare(`
      DELETE FROM fetch_cursors WHERE token_hash != ? AND token_hash IN (
        SELECT token_hash FROM fetch_cursors WHERE token_hash != ?
        ORDER BY expires_at DESC, created_at DESC, rowid DESC
        LIMIT -1 OFFSET ?
      )
    `);
    this.countStmt = this.db.prepare("SELECT COUNT(*) AS count FROM fetch_cursors WHERE expires_at > ?");
    this.revokePrincipalStmt = this.db.prepare("DELETE FROM fetch_cursors WHERE principal_scope = ?");
  }

  issue(input: IssueFetchCursorInput): string {
    if (this.closed) throw new Error("FetchCursorStore is closed");
    const principalScope = input.principalScope.trim();
    const policyDigest = input.policyDigest.trim();
    const url = normalizeCursorUrl(input.url);
    const revision = input.revision.trim();
    const provider = input.provider.trim();
    const tool = input.tool.trim();
    const nextOffset = Math.floor(input.nextOffset);
    const ttlMs = input.ttlMs !== undefined ? Math.round(input.ttlMs) : this.defaultTtlMs;

    if (!principalScope || !policyDigest || !url || !revision || !provider || !tool) {
      throw new Error("FetchCursorStore.issue requires non-empty scope, policyDigest, url, revision, provider, and tool");
    }
    if (!Number.isSafeInteger(nextOffset) || nextOffset < 0) {
      throw new Error("FetchCursorStore.issue requires a non-negative integer nextOffset");
    }
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error("FetchCursorStore.issue requires a positive ttlMs");
    }

    const cursor = `c_${randomBytes(16).toString("base64url")}`;
    const tokenHash = hashCursor(cursor);
    const now = Date.now();
    const expiresAt = now + ttlMs;
    const section = input.section?.trim() || null;
    const findQuery = input.findQuery?.trim() || null;

    this.writesSincePrune += 1;
    const shouldPrune = now - this.lastPrunedAt >= PRUNE_INTERVAL_MS || this.writesSincePrune >= PRUNE_WRITE_CADENCE;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (shouldPrune) {
        this.pruneStmt.run(now);
        this.lastPrunedAt = now;
        this.writesSincePrune = 0;
      }
      this.insertStmt.run(
        tokenHash,
        principalScope,
        policyDigest,
        url,
        section,
        findQuery,
        nextOffset,
        revision,
        provider,
        tool,
        input.fullDocument ? 1 : 0,
        expiresAt,
        now,
      );
      if (this.maxEntries > 0) {
        this.evictExcessStmt.run(tokenHash, tokenHash, this.maxEntries - 1);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure when SQLite already aborted.
      }
      throw error;
    }

    return cursor;
  }

  /**
   * Resolve a previously issued cursor under strict principal, policy, URL, and expiry checks.
   * Returns `undefined` identically for missing, malformed, expired, or unauthorized cursors
   * so callers cannot probe whether another principal's cursor exists.
   */
  resolve(cursor: string, auth: ResolveFetchCursorAuth): FetchCursorRecord | undefined {
    if (this.closed) return undefined;
    if (typeof cursor !== "string" || !CURSOR_PATTERN.test(cursor)) return undefined;
    const principalScope = auth.principalScope.trim();
    const policyDigest = auth.policyDigest.trim();
    if (!principalScope || !policyDigest) return undefined;

    const now = Date.now();
    let row: RawCursorRow | undefined;
    try {
      row = this.selectStmt.get(hashCursor(cursor)) as RawCursorRow | undefined;
    } catch {
      return undefined;
    }
    if (!row) return undefined;
    if (row.expires_at <= now) return undefined;
    if (!constantTimeEquals(row.principal_scope, principalScope)) return undefined;
    if (!constantTimeEquals(row.policy_digest, policyDigest)) return undefined;
    if (auth.url !== undefined && normalizeCursorUrl(auth.url) !== row.url) return undefined;

    return {
      principalScope: row.principal_scope,
      policyDigest: row.policy_digest,
      url: row.url,
      ...(row.section ? { section: row.section } : {}),
      ...(row.find_query ? { findQuery: row.find_query } : {}),
      nextOffset: row.next_offset,
      revision: row.revision,
      provider: row.provider,
      tool: row.tool,
      fullDocument: row.full_document === 1,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
    };
  }

  pruneExpired(now = Date.now()): number {
    if (this.closed) return 0;
    this.lastPrunedAt = now;
    this.writesSincePrune = 0;
    return Number(this.pruneStmt.run(now).changes);
  }

  revokeForPrincipal(principalScope: string): number {
    if (this.closed || !principalScope.trim()) return 0;
    return Number(this.revokePrincipalStmt.run(principalScope.trim()).changes);
  }

  count(now = Date.now()): number {
    if (this.closed) return 0;
    const row = this.countStmt.get(now) as { count?: number } | undefined;
    return Number(row?.count ?? 0);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.ownsDb) this.db.close();
  }
}

export function isFetchCursorToken(value: unknown): value is string {
  return typeof value === "string" && CURSOR_PATTERN.test(value);
}
