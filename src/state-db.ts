import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface StateDbOptions {
  /** SQLite busy_timeout in ms (default 5000 for CLI/migrations; HTTP hot paths may pass shorter bounds). */
  busyTimeoutMs?: number;
  /** Maximum WAL journal size in bytes after checkpoint (default 16 MiB). */
  journalSizeLimitBytes?: number;
}

export interface StateMigration {
  /** Monotonic target user_version. */
  version: number;
  /** Runs inside a single BEGIN IMMEDIATE transaction when current user_version < version. */
  up(db: DatabaseSync): void;
}

/**
 * Single owner of the SQLite connection shared by RotationStore, ResultCache,
 * ToolCatalogCache, Monid journal, and FetchCursorStore.
 *
 * Guarantees:
 * - Only enables WAL if not already in WAL mode (avoids write-lock contention on read-only starts).
 * - Checks schema version read-only first; only enters BEGIN IMMEDIATE when lagging.
 * - Prevents nested BEGIN transactions via inTransaction tracking.
 * - Guards access after close() and supports idempotent close().
 */
export class StateDb {
  readonly path: string;
  private readonly db: DatabaseSync;
  private inTransaction = false;
  private closed = false;

  constructor(path: string, options: StateDbOptions = {}) {
    this.path = path;
    if (path !== ":memory:" && !path.startsWith("file:")) {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.db = new DatabaseSync(path);
    const busyMs = Math.max(0, Math.round(options.busyTimeoutMs ?? 5_000));
    const journalLimit = Math.max(1_048_576, Math.round(options.journalSizeLimitBytes ?? 16 * 1024 * 1024));
    this.db.exec(`PRAGMA busy_timeout = ${busyMs};`);
    try {
      const modeRow = this.db.prepare("PRAGMA journal_mode").get() as { journal_mode?: string } | undefined;
      if (modeRow?.journal_mode?.toLowerCase() !== "wal" && path !== ":memory:") {
        this.db.exec("PRAGMA journal_mode = WAL;");
      }
    } catch {
      // Read-only or restricted database: continue without failing open.
    }
    this.db.exec(`
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;
      PRAGMA journal_size_limit = ${journalLimit};
    `);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Borrow the underlying DatabaseSync instance. Callers must never close it directly. */
  database(): DatabaseSync {
    if (this.closed) throw new Error("StateDb is closed");
    return this.db;
  }

  userVersion(): number {
    if (this.closed) throw new Error("StateDb is closed");
    const row = this.db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
    return Number(row?.user_version ?? 0);
  }

  /**
   * Run versioned migrations only when current PRAGMA user_version lags behind the highest target.
   * Re-checks user_version inside BEGIN IMMEDIATE so concurrent startups never double-migrate.
   */
  migrate(migrations: readonly StateMigration[]): void {
    if (this.closed) throw new Error("StateDb is closed");
    if (!migrations.length) return;
    const sorted = [...migrations].sort((a, b) => a.version - b.version);
    const target = sorted[sorted.length - 1]!.version;
    if (this.userVersion() >= target) return;

    this.withImmediateTransaction(() => {
      let current = this.userVersion();
      for (const step of sorted) {
        if (current < step.version) {
          step.up(this.db);
          this.db.exec(`PRAGMA user_version = ${step.version};`);
          current = step.version;
        }
      }
    });
  }

  /** Execute synchronous work inside a BEGIN IMMEDIATE transaction (re-entrant safe). */
  withImmediateTransaction<T>(fn: (db: DatabaseSync) => T): T {
    if (this.closed) throw new Error("StateDb is closed");
    if (this.inTransaction) return fn(this.db);
    this.db.exec("BEGIN IMMEDIATE");
    this.inTransaction = true;
    try {
      const value = fn(this.db);
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure when SQLite already aborted the transaction.
      }
      throw error;
    } finally {
      this.inTransaction = false;
    }
  }

  /** Run a read-only SQLite quick_check for `search-toolkit doctor`. */
  quickCheck(): { ok: boolean; details: string[] } {
    if (this.closed) return { ok: false, details: ["database is closed"] };
    try {
      const rows = this.db.prepare("PRAGMA quick_check").all() as Array<{ quick_check?: string }>;
      const details = rows.map((row) => String(row.quick_check ?? "")).filter(Boolean);
      return { ok: details.length === 1 && details[0] === "ok", details };
    } catch (error) {
      return { ok: false, details: [error instanceof Error ? error.message : String(error)] };
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.exec("PRAGMA optimize;");
    } catch {
      // Best-effort planner statistics update.
    }
    try {
      this.db.close();
    } catch {
      // Already closed.
    }
  }
}

/** Safely add a column to an existing SQLite table (idempotent across concurrent/older schemas). */
export function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!columns.some((entry) => entry.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}
