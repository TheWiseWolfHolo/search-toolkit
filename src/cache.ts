import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

// Results larger than this are not worth the disk churn of caching.
const MAX_ENTRY_CHARS = 2_000_000;
const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;

export interface CacheHit {
  value: unknown;
  ageMs: number;
}

export interface ResultCacheOptions {
  /** Maximum cached rows retained before oldest entries are evicted (default 500; 0 disables count cap). */
  maxEntries?: number;
  /** Maximum total UTF-8 byte budget of cached values (default 32 MiB; 0 disables byte cap). */
  maxTotalBytes?: number;
}

/**
 * Short-lived results of the unified tools, shared by every process that uses
 * the same state file. Agents often repeat a search or page through the same
 * document within minutes; answering those from here saves quota and seconds.
 */
export class ResultCache {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private readonly maxEntries: number;
  private readonly maxTotalBytes: number;
  private readonly getStatement: StatementSync;
  private readonly setStatement?: StatementSync;
  private readonly deleteStatement: StatementSync;
  private readonly pruneStatement: StatementSync;
  private readonly evictExcessRowsStatement: StatementSync;
  private readonly totalBytesStatement?: StatementSync;
  private readonly oldestRowsStatement?: StatementSync;
  private readonly entriesStatement: StatementSync;
  private readonly clearStatement: StatementSync;
  private lastPrunedAt = 0;
  private writesSincePrune = 0;
  private closed = false;

  constructor(pathOrDb: string | DatabaseSync, options: ResultCacheOptions = {}) {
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
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS result_cache (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        bytes INTEGER,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);
    let writableSchema = true;
    try {
      this.ensureBytesColumn();
    } catch (error) {
      // A borrowed read-only legacy database can still serve cached results.
      if (this.ownsDb || !(error instanceof Error) || !/read.?only/i.test(error.message)) throw error;
      writableSchema = false;
    }
    this.getStatement = this.db.prepare("SELECT value, created_at FROM result_cache WHERE key = ? AND expires_at > ?");
    this.deleteStatement = this.db.prepare("DELETE FROM result_cache WHERE key = ?");
    this.pruneStatement = this.db.prepare("DELETE FROM result_cache WHERE expires_at <= ?");
    if (writableSchema) {
      this.setStatement = this.db.prepare(`
        INSERT INTO result_cache(key, value, bytes, created_at, expires_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          value = excluded.value,
          bytes = excluded.bytes,
          created_at = excluded.created_at,
          expires_at = excluded.expires_at
      `);
      this.totalBytesStatement = this.db.prepare("SELECT COALESCE(SUM(bytes), 0) AS total FROM result_cache INDEXED BY result_cache_created_bytes");
      this.oldestRowsStatement = this.db.prepare("SELECT key, COALESCE(bytes, 0) AS bytes FROM result_cache INDEXED BY result_cache_created_bytes ORDER BY created_at ASC");
    }
    this.evictExcessRowsStatement = this.db.prepare(`
      DELETE FROM result_cache WHERE key != ? AND key IN (
        SELECT key FROM result_cache WHERE key != ? ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?
      )
    `);
    this.entriesStatement = this.db.prepare("SELECT COUNT(*) AS count FROM result_cache WHERE expires_at > ?");
    this.clearStatement = this.db.prepare("DELETE FROM result_cache");
  }

  private ensureBytesColumn(): void {
    // The cache can share RotationStore's database and user_version.
    this.db.exec("CREATE TABLE IF NOT EXISTS result_cache_migrations (version INTEGER PRIMARY KEY)");
    const migrated = this.db.prepare("SELECT 1 FROM result_cache_migrations WHERE version = 1");
    if (migrated.get()) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!migrated.get()) {
        const columns = this.db.prepare("PRAGMA table_info(result_cache)").all() as Array<{ name: string }>;
        if (!columns.some((column) => column.name === "bytes")) {
          this.db.exec("ALTER TABLE result_cache ADD COLUMN bytes INTEGER");
        }
        this.db.exec(`
          UPDATE result_cache SET bytes = LENGTH(CAST(value AS BLOB)) WHERE bytes IS NULL;
          CREATE INDEX IF NOT EXISTS result_cache_expiry ON result_cache(expires_at);
          CREATE INDEX IF NOT EXISTS result_cache_created_bytes ON result_cache(created_at, bytes, key);
          CREATE INDEX IF NOT EXISTS result_cache_created ON result_cache(created_at);
          INSERT INTO result_cache_migrations(version) VALUES (1);
        `);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // SQLite may have already rolled back the migration.
      }
      throw error;
    }
  }

  get(key: string, maxAgeMs = Infinity): CacheHit | undefined {
    if (this.closed || maxAgeMs <= 0) return undefined;
    const now = Date.now();
    try {
      const row = this.getStatement.get(key, now) as { value: string; created_at: number } | undefined;
      if (!row) return undefined;
      // A reloaded policy may shorten the TTL of rows written by another instance.
      const ageMs = Math.max(0, now - row.created_at);
      if (ageMs >= maxAgeMs) return undefined;
      try {
        return { value: JSON.parse(row.value) as unknown, ageMs };
      } catch {
        // Delete corrupt JSON rows so subsequent lookups do not repeat parse failures.
        try {
          this.deleteStatement.run(key);
        } catch {
          // ignore read-only / busy failure
        }
        return undefined;
      }
    } catch {
      return undefined;
    }
  }

  set(key: string, value: unknown, ttlMs: number, shouldReplace?: (current: unknown) => boolean): void {
    if (this.closed || !this.setStatement || ttlMs <= 0) return;
    const text = JSON.stringify(value);
    if (text.length > MAX_ENTRY_CHARS) return;
    const byteLength = Buffer.byteLength(text, "utf8");
    if (this.maxTotalBytes > 0 && byteLength > this.maxTotalBytes) return;
    const now = Date.now();
    try {
      this.writesSincePrune += 1;
      const shouldPrune = now - this.lastPrunedAt >= 60_000 || this.writesSincePrune >= 20;
      this.db.exec("BEGIN IMMEDIATE");
      try {
        if (shouldPrune) {
          this.pruneStatement.run(now);
          this.lastPrunedAt = now;
          this.writesSincePrune = 0;
        }
        // Check coverage under the write lock so a second process cannot race the replacement.
        if (!shouldReplace || shouldReplace(this.get(key, ttlMs)?.value)) {
          this.setStatement.run(key, text, byteLength, now, now + ttlMs);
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
    } catch {
      // A busy or read-only state file only costs the cache, never the answer.
    }
  }

  private enforceCapacity(preserveKey: string): void {
    if (this.maxEntries > 0) {
      this.evictExcessRowsStatement.run(preserveKey, preserveKey, this.maxEntries - 1);
    }
    if (this.maxTotalBytes > 0 && this.totalBytesStatement && this.oldestRowsStatement) {
      const row = this.totalBytesStatement.get() as { total: number } | undefined;
      let total = Number(row?.total ?? 0);
      if (total > this.maxTotalBytes) {
        const oldest = this.oldestRowsStatement.all() as Array<{ key: string; bytes: number }>;
        for (const entry of oldest) {
          if (total <= this.maxTotalBytes) break;
          if (entry.key === preserveKey) continue;
          this.deleteStatement.run(entry.key);
          total -= Number(entry.bytes ?? 0);
        }
      }
    }
  }

  entries(): number {
    if (this.closed) return 0;
    const row = this.entriesStatement.get(Date.now()) as { count: number };
    return Number(row.count);
  }

  clear(): number {
    if (this.closed) return 0;
    return Number(this.clearStatement.run().changes);
  }

  close(): void {
    if (this.closed) return;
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
