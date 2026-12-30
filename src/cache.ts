import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import {
  brotliCompressSync, brotliDecompressSync, constants as zlibConstants, deflateRawSync, inflateRawSync,
} from "node:zlib";
import type { StateDb } from "./state-db.js";

// Results larger than this are not worth the disk churn of caching.
const MAX_ENTRY_CHARS = 2_000_000;
const COMPRESS_THRESHOLD_BYTES = 8 * 1024;
const MAX_DECOMPRESSED_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const DEFAULT_STALE_WINDOW_MS = 3_600_000;
const LRU_FLUSH_BATCH = 32;
const LRU_FLUSH_INTERVAL_MS = 10_000;
const DELETE_BATCH_SIZE = 100;

export type CacheCodec = "none" | "br" | "deflate";

export interface CacheHit {
  value: unknown;
  ageMs: number;
  revision?: number;
}

export interface StaleCacheHit extends CacheHit {
  stale: boolean;
  staleAgeMs: number;
}

export interface CacheStats {
  entries: number;
  freshEntries: number;
  staleEntries: number;
  rawBytes: number;
  storedBytes: number;
  compressedEntries: number;
}

export interface ResultCacheOptions {
  /** Maximum cached rows retained before least-recently-used entries are evicted (default 500; 0 disables count cap). */
  maxEntries?: number;
  /** Maximum total stored byte budget of cached values (default 32 MiB; 0 disables byte cap). */
  maxTotalBytes?: number;
  /** Preferred compression codec for payloads exceeding 8 KiB (default "br"). */
  codec?: "br" | "deflate";
  /** Maximum decompressed byte size permitted when reading compressed entries (default 4 MiB). */
  maxDecompressedBytes?: number;
}

export interface CacheSetOptions {
  /** Extra milliseconds past `ttlMs` that the entry stays eligible for `getStale()` fallback. */
  staleTtlMs?: number;
}

interface EncodedPayload {
  codec: CacheCodec;
  payload: Uint8Array;
  rawBytes: number;
  storedBytes: number;
}

interface V2Row {
  codec: string;
  payload: Uint8Array | Buffer | string;
  raw_bytes: number;
  stored_bytes: number;
  created_at: number;
  fresh_until: number;
  stale_until: number;
  revision: number;
}

function isStateDb(value: string | DatabaseSync | StateDb): value is StateDb {
  return typeof value === "object" && value !== null && "database" in value && typeof value.database === "function";
}

function encodePayload(text: string, preferredCodec: "br" | "deflate"): EncodedPayload {
  const raw = Buffer.from(text, "utf8");
  const rawBytes = raw.byteLength;
  if (rawBytes > COMPRESS_THRESHOLD_BYTES) {
    const compressed = preferredCodec === "deflate"
      ? deflateRawSync(raw, { level: 6 })
      : brotliCompressSync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } });
    if (compressed.byteLength < rawBytes) {
      return {
        codec: preferredCodec,
        payload: compressed,
        rawBytes,
        storedBytes: compressed.byteLength,
      };
    }
  }
  return {
    codec: "none",
    payload: raw,
    rawBytes,
    storedBytes: rawBytes,
  };
}

function decodePayload(codec: string, rawPayload: Uint8Array | Buffer | string, maxOutputLength: number): string {
  if (codec === "none") {
    if (typeof rawPayload === "string") {
      if (Buffer.byteLength(rawPayload, "utf8") > maxOutputLength) {
        throw new Error("Cached payload exceeds maxOutputLength");
      }
      return rawPayload;
    }
    const buf = Buffer.from(rawPayload.buffer, rawPayload.byteOffset, rawPayload.byteLength);
    if (buf.byteLength > maxOutputLength) {
      throw new Error("Cached payload exceeds maxOutputLength");
    }
    return buf.toString("utf8");
  }
  const buf = typeof rawPayload === "string"
    ? Buffer.from(rawPayload, "utf8")
    : Buffer.from(rawPayload.buffer, rawPayload.byteOffset, rawPayload.byteLength);
  if (codec === "br") {
    return brotliDecompressSync(buf, { maxOutputLength }).toString("utf8");
  }
  if (codec === "deflate") {
    return inflateRawSync(buf, { maxOutputLength }).toString("utf8");
  }
  throw new Error(`Unsupported cache codec: ${codec}`);
}

/**
 * Short-lived results of the unified tools, shared by every process that uses
 * the same state file. Stores versioned `result_cache_v2` entries with
 * out-of-transaction compression (> 8 KiB), throttled LRU updates, batch eviction,
 * `stale-if-error` retrieval, and read-only backward compatibility with legacy `result_cache`.
 */
export class ResultCache {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private readonly maxEntries: number;
  private readonly maxTotalBytes: number;
  private readonly preferredCodec: "br" | "deflate";
  private readonly maxDecompressedBytes: number;
  private readonly writable: boolean;
  private readonly hasV2Table: boolean;
  private readonly hasLegacyTable: boolean;

  private readonly getV2FreshStmt?: StatementSync;
  private readonly getV2StaleStmt?: StatementSync;
  private readonly getV2RevisionStmt?: StatementSync;
  private readonly setV2Stmt?: StatementSync;
  private readonly touchV2Stmt?: StatementSync;
  private readonly deleteV2Stmt?: StatementSync;
  private readonly pruneV2Stmt?: StatementSync;
  private readonly statsV2Stmt?: StatementSync;
  private readonly countAndBytesV2Stmt?: StatementSync;
  private readonly lruOrderV2Stmt?: StatementSync;
  private readonly clearV2Stmt?: StatementSync;

  private readonly getLegacyStmt?: StatementSync;
  private readonly deleteLegacyStmt?: StatementSync;
  private readonly countLegacyStmt?: StatementSync;
  private readonly clearLegacyStmt?: StatementSync;

  private readonly pendingTouches = new Map<string, number>();
  private lastTouchFlushAt = 0;
  private lastPrunedAt = 0;
  private writesSincePrune = 0;
  private closed = false;

  constructor(pathOrDb: string | DatabaseSync | StateDb, options: ResultCacheOptions = {}) {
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

    this.maxEntries = options.maxEntries !== undefined && Number.isInteger(options.maxEntries) && options.maxEntries >= 0
      ? options.maxEntries
      : DEFAULT_MAX_ENTRIES;
    this.maxTotalBytes = options.maxTotalBytes !== undefined && Number.isInteger(options.maxTotalBytes) && options.maxTotalBytes >= 0
      ? options.maxTotalBytes
      : DEFAULT_MAX_TOTAL_BYTES;
    this.preferredCodec = options.codec === "deflate" ? "deflate" : "br";
    this.maxDecompressedBytes = options.maxDecompressedBytes !== undefined
      && Number.isInteger(options.maxDecompressedBytes)
      && options.maxDecompressedBytes > 0
      ? options.maxDecompressedBytes
      : MAX_DECOMPRESSED_BYTES;

    let writable = true;
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS result_cache_v2 (
          key TEXT PRIMARY KEY,
          codec TEXT NOT NULL DEFAULT 'none',
          payload BLOB NOT NULL,
          raw_bytes INTEGER NOT NULL,
          stored_bytes INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          fresh_until INTEGER NOT NULL,
          stale_until INTEGER NOT NULL,
          last_accessed_at INTEGER NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1
        );
        CREATE INDEX IF NOT EXISTS result_cache_v2_lru ON result_cache_v2(last_accessed_at, key);
        CREATE INDEX IF NOT EXISTS result_cache_v2_stale ON result_cache_v2(stale_until);
        CREATE TABLE IF NOT EXISTS result_cache (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          bytes INTEGER,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        );
      `);
    } catch (error) {
      // A borrowed read-only legacy database can still serve cached results.
      if (this.ownsDb || !(error instanceof Error) || !/read.?only/i.test(error.message)) throw error;
      writable = false;
    }
    this.writable = writable;

    const existingTables = new Set(
      (this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('result_cache_v2', 'result_cache')").all() as Array<{ name: string }>)
        .map((row) => row.name),
    );
    this.hasV2Table = existingTables.has("result_cache_v2");
    this.hasLegacyTable = existingTables.has("result_cache");

    if (this.hasV2Table) {
      this.getV2FreshStmt = this.db.prepare(`
        SELECT codec, payload, raw_bytes, stored_bytes, created_at, fresh_until, stale_until, revision
        FROM result_cache_v2
        WHERE key = ? AND fresh_until > ?
      `);
      this.getV2StaleStmt = this.db.prepare(`
        SELECT codec, payload, raw_bytes, stored_bytes, created_at, fresh_until, stale_until, revision
        FROM result_cache_v2
        WHERE key = ? AND stale_until > ?
      `);
      this.getV2RevisionStmt = this.db.prepare(
        "SELECT revision, fresh_until FROM result_cache_v2 WHERE key = ?",
      );
      this.statsV2Stmt = this.db.prepare(`
        SELECT
          COUNT(*) AS total_entries,
          COALESCE(SUM(CASE WHEN fresh_until > ? THEN 1 ELSE 0 END), 0) AS fresh_entries,
          COALESCE(SUM(CASE WHEN fresh_until <= ? AND stale_until > ? THEN 1 ELSE 0 END), 0) AS stale_entries,
          COALESCE(SUM(raw_bytes), 0) AS raw_bytes,
          COALESCE(SUM(stored_bytes), 0) AS stored_bytes,
          COALESCE(SUM(CASE WHEN codec != 'none' THEN 1 ELSE 0 END), 0) AS compressed_entries
        FROM result_cache_v2
        WHERE stale_until > ?
      `);
      this.countAndBytesV2Stmt = this.db.prepare(
        "SELECT COUNT(*) AS count, COALESCE(SUM(stored_bytes), 0) AS total_bytes FROM result_cache_v2",
      );
      this.lruOrderV2Stmt = this.db.prepare(
        "SELECT key, stored_bytes FROM result_cache_v2 ORDER BY last_accessed_at ASC, created_at ASC, rowid ASC",
      );
      if (this.writable) {
        this.setV2Stmt = this.db.prepare(`
          INSERT INTO result_cache_v2(
            key, codec, payload, raw_bytes, stored_bytes, created_at, fresh_until, stale_until, last_accessed_at, revision
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
          ON CONFLICT(key) DO UPDATE SET
            codec = excluded.codec,
            payload = excluded.payload,
            raw_bytes = excluded.raw_bytes,
            stored_bytes = excluded.stored_bytes,
            created_at = excluded.created_at,
            fresh_until = excluded.fresh_until,
            stale_until = excluded.stale_until,
            last_accessed_at = excluded.last_accessed_at,
            revision = result_cache_v2.revision + 1
        `);
        this.touchV2Stmt = this.db.prepare(
          "UPDATE result_cache_v2 SET last_accessed_at = ? WHERE key = ? AND last_accessed_at < ?",
        );
        this.deleteV2Stmt = this.db.prepare("DELETE FROM result_cache_v2 WHERE key = ?");
        this.pruneV2Stmt = this.db.prepare("DELETE FROM result_cache_v2 WHERE stale_until <= ?");
        this.clearV2Stmt = this.db.prepare("DELETE FROM result_cache_v2");
      }
    }

    if (this.hasLegacyTable) {
      this.getLegacyStmt = this.db.prepare("SELECT value, created_at FROM result_cache WHERE key = ? AND expires_at > ?");
      this.countLegacyStmt = this.db.prepare("SELECT COUNT(*) AS count FROM result_cache WHERE expires_at > ?");
      if (this.writable) {
        this.deleteLegacyStmt = this.db.prepare("DELETE FROM result_cache WHERE key = ?");
        this.clearLegacyStmt = this.db.prepare("DELETE FROM result_cache");
      }
    }
  }

  private recordTouch(key: string, now: number): void {
    if (!this.writable || !this.touchV2Stmt) return;
    this.pendingTouches.set(key, now);
    if (this.pendingTouches.size >= LRU_FLUSH_BATCH && now - this.lastTouchFlushAt >= LRU_FLUSH_INTERVAL_MS) {
      this.flushTouchesInTransaction(now);
    }
  }

  private flushTouchesInTransaction(now: number): void {
    if (!this.writable || !this.touchV2Stmt || this.pendingTouches.size === 0) return;
    const entries = Array.from(this.pendingTouches.entries());
    this.pendingTouches.clear();
    this.lastTouchFlushAt = now;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        for (const [key, accessedAt] of entries) {
          this.touchV2Stmt.run(accessedAt, key, accessedAt);
        }
        this.db.exec("COMMIT");
      } catch (inner) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // Ignore rollback failure when SQLite already rolled back.
        }
        throw inner;
      }
    } catch {
      // Throttled LRU touches are strictly best-effort and never fail reads.
    }
  }

  private flushTouchesInline(now: number): void {
    if (!this.touchV2Stmt || this.pendingTouches.size === 0) return;
    for (const [key, accessedAt] of this.pendingTouches.entries()) {
      this.touchV2Stmt.run(accessedAt, key, accessedAt);
    }
    this.pendingTouches.clear();
    this.lastTouchFlushAt = now;
  }

  private decodeV2Row(key: string, row: V2Row): { ok: true; value: unknown } | { ok: false } {
    try {
      const jsonText = decodePayload(row.codec, row.payload, this.maxDecompressedBytes);
      return { ok: true, value: JSON.parse(jsonText) as unknown };
    } catch {
      // Delete corrupt or over-expanded rows so subsequent lookups never repeat decode failures.
      if (this.writable && this.deleteV2Stmt) {
        try {
          this.deleteV2Stmt.run(key);
        } catch {
          // ignore read-only / busy failure
        }
      }
      return { ok: false };
    }
  }

  private getLegacy(key: string, now: number, maxAgeMs: number): CacheHit | undefined {
    if (!this.getLegacyStmt) return undefined;
    try {
      const row = this.getLegacyStmt.get(key, now) as { value: string; created_at: number } | undefined;
      if (!row) return undefined;
      const ageMs = Math.max(0, now - row.created_at);
      if (ageMs >= maxAgeMs) return undefined;
      try {
        return { value: JSON.parse(row.value) as unknown, ageMs };
      } catch {
        if (this.writable && this.deleteLegacyStmt) {
          try {
            this.deleteLegacyStmt.run(key);
          } catch {
            // ignore read-only / busy failure
          }
        }
        return undefined;
      }
    } catch {
      return undefined;
    }
  }

  get(key: string, maxAgeMs = Infinity): CacheHit | undefined {
    if (this.closed || maxAgeMs <= 0) return undefined;
    const now = Date.now();
    if (this.getV2FreshStmt) {
      try {
        const row = this.getV2FreshStmt.get(key, now) as V2Row | undefined;
        if (row) {
          const ageMs = Math.max(0, now - row.created_at);
          if (ageMs >= maxAgeMs) return undefined;
          const decoded = this.decodeV2Row(key, row);
          if (!decoded.ok) return undefined;
          this.recordTouch(key, now);
          return { value: decoded.value, ageMs, revision: row.revision };
        }
      } catch {
        return undefined;
      }
    }
    return this.getLegacy(key, now, maxAgeMs);
  }

  /**
   * Read an entry within its stale-if-error window (callers must restrict usage to
   * transient upstream faults, non-`current` searches, and non-terminal page failures).
   */
  getStale(key: string, maxStaleMs = Number.POSITIVE_INFINITY): StaleCacheHit | undefined {
    if (this.closed || maxStaleMs <= 0 || !this.getV2StaleStmt) return undefined;
    const now = Date.now();
    try {
      const row = this.getV2StaleStmt.get(key, now) as V2Row | undefined;
      if (!row) return undefined;
      const stale = now >= row.fresh_until;
      const staleAgeMs = stale ? Math.max(0, now - row.fresh_until) : 0;
      if (stale && staleAgeMs > maxStaleMs) return undefined;
      const decoded = this.decodeV2Row(key, row);
      if (!decoded.ok) return undefined;
      this.recordTouch(key, now);
      return {
        value: decoded.value,
        ageMs: Math.max(0, now - row.created_at),
        revision: row.revision,
        stale,
        staleAgeMs,
      };
    } catch {
      return undefined;
    }
  }

  set(
    key: string,
    value: unknown,
    ttlMs: number,
    shouldReplace?: (current: unknown) => boolean,
    options?: CacheSetOptions,
  ): void {
    if (this.closed || !this.writable || !this.setV2Stmt || ttlMs <= 0) return;
    // Perform serialization and compression strictly outside any SQLite transaction.
    const text = JSON.stringify(value);
    if (text.length > MAX_ENTRY_CHARS || Buffer.byteLength(text, "utf8") > this.maxDecompressedBytes) return;
    const encoded = encodePayload(text, this.preferredCodec);
    if (this.maxTotalBytes > 0 && encoded.storedBytes > this.maxTotalBytes) return;

    const extraStaleMs = options?.staleTtlMs !== undefined
      ? Math.max(0, Math.round(options.staleTtlMs))
      : Math.max(ttlMs * 4, DEFAULT_STALE_WINDOW_MS);

    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const now = Date.now();
        let expectedRevision: number | undefined;
        if (shouldReplace) {
          const current = this.get(key, ttlMs);
          expectedRevision = current?.revision;
          if (!shouldReplace(current?.value)) return;
        }

        const freshUntil = now + ttlMs;
        const staleUntil = freshUntil + extraStaleMs;
        this.writesSincePrune += 1;
        const shouldPrune = now - this.lastPrunedAt >= 60_000 || this.writesSincePrune >= 20;

        let retryConcurrentReplace = false;
        this.db.exec("BEGIN IMMEDIATE");
        try {
          if (shouldPrune && this.pruneV2Stmt) {
            this.pruneV2Stmt.run(now);
            this.lastPrunedAt = now;
            this.writesSincePrune = 0;
          }
          if (shouldReplace && this.getV2RevisionStmt) {
            const currentMeta = this.getV2RevisionStmt.get(key) as { revision: number; fresh_until: number } | undefined;
            const liveRevision = currentMeta && currentMeta.fresh_until > now ? currentMeta.revision : undefined;
            if (liveRevision !== expectedRevision) {
              retryConcurrentReplace = true;
            }
          }
          if (!retryConcurrentReplace) {
            this.flushTouchesInline(now);
            this.pendingTouches.delete(key);
            this.setV2Stmt.run(
              key,
              encoded.codec,
              encoded.payload,
              encoded.rawBytes,
              encoded.storedBytes,
              now,
              freshUntil,
              staleUntil,
              now,
            );
            this.deleteLegacyStmt?.run(key);
            this.enforceCapacity(key);
          }
          this.db.exec("COMMIT");
        } catch (inner) {
          try {
            this.db.exec("ROLLBACK");
          } catch {
            // ignore already-rolled-back transaction
          }
          throw inner;
        }
        if (!retryConcurrentReplace) return;
      }
    } catch {
      // A busy or read-only state file only costs the cache, never the answer.
    }
  }

  private enforceCapacity(preserveKey: string): void {
    if (!this.countAndBytesV2Stmt || !this.lruOrderV2Stmt) return;
    const totals = this.countAndBytesV2Stmt.get() as { count: number; total_bytes: number } | undefined;
    let count = Number(totals?.count ?? 0);
    let totalBytes = Number(totals?.total_bytes ?? 0);
    const overEntries = this.maxEntries > 0 && count > this.maxEntries;
    const overBytes = this.maxTotalBytes > 0 && totalBytes > this.maxTotalBytes;
    if (!overEntries && !overBytes) return;

    const toDelete: string[] = [];
    const ordered = this.lruOrderV2Stmt.all() as Array<{ key: string; stored_bytes: number }>;
    for (const row of ordered) {
      if ((this.maxEntries === 0 || count <= this.maxEntries) && (this.maxTotalBytes === 0 || totalBytes <= this.maxTotalBytes)) {
        break;
      }
      if (row.key === preserveKey) continue;
      toDelete.push(row.key);
      count -= 1;
      totalBytes -= Number(row.stored_bytes ?? 0);
    }

    for (let i = 0; i < toDelete.length; i += DELETE_BATCH_SIZE) {
      const batch = toDelete.slice(i, i + DELETE_BATCH_SIZE);
      const placeholders = batch.map(() => "?").join(", ");
      this.db.prepare(`DELETE FROM result_cache_v2 WHERE key IN (${placeholders})`).run(...batch);
    }
  }

  entries(): number {
    if (this.closed) return 0;
    const now = Date.now();
    let total = 0;
    if (this.statsV2Stmt) {
      const row = this.statsV2Stmt.get(now, now, now, now) as { fresh_entries?: number } | undefined;
      total += Number(row?.fresh_entries ?? 0);
    }
    if (this.countLegacyStmt) {
      const legacy = this.countLegacyStmt.get(now) as { count?: number } | undefined;
      total += Number(legacy?.count ?? 0);
    }
    return total;
  }

  stats(): CacheStats {
    if (this.closed) {
      return { entries: 0, freshEntries: 0, staleEntries: 0, rawBytes: 0, storedBytes: 0, compressedEntries: 0 };
    }
    const now = Date.now();
    const row = this.statsV2Stmt?.get(now, now, now, now) as {
      total_entries?: number;
      fresh_entries?: number;
      stale_entries?: number;
      raw_bytes?: number;
      stored_bytes?: number;
      compressed_entries?: number;
    } | undefined;
    const legacyCount = this.countLegacyStmt
      ? Number((this.countLegacyStmt.get(now) as { count?: number } | undefined)?.count ?? 0)
      : 0;
    const freshEntries = Number(row?.fresh_entries ?? 0) + legacyCount;
    const staleEntries = Number(row?.stale_entries ?? 0);
    return {
      entries: Number(row?.total_entries ?? 0) + legacyCount,
      freshEntries,
      staleEntries,
      rawBytes: Number(row?.raw_bytes ?? 0),
      storedBytes: Number(row?.stored_bytes ?? 0),
      compressedEntries: Number(row?.compressed_entries ?? 0),
    };
  }

  clear(): number {
    if (this.closed || !this.writable) return 0;
    this.pendingTouches.clear();
    let deleted = 0;
    if (this.clearV2Stmt) deleted += Number(this.clearV2Stmt.run().changes);
    if (this.clearLegacyStmt) deleted += Number(this.clearLegacyStmt.run().changes);
    return deleted;
  }

  close(): void {
    if (this.closed) return;
    if (this.writable && this.pendingTouches.size > 0) {
      this.flushTouchesInTransaction(Date.now());
    }
    this.closed = true;
    if (this.ownsDb) this.db.close();
  }
}

/** Order-independent key for a tool and the arguments that change its answer. */
export function cacheKey(tool: string, parts: Record<string, unknown>): string {
  const stable = JSON.stringify(parts, (_key, value: unknown) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .filter(([, item]) => item !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      )
    : value);
  return `${tool}:${createHash("sha256").update(stable).digest("hex").slice(0, 32)}`;
}
