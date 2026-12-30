import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ensureColumn, StateDb, type StateDbOptions } from "./state-db.js";
import { isUnresolvedSecretRef } from "./secrets.js";
import type { AutoCapability, KeyMeta, KeySelection, KeyStrategy, MonthlyRequestQuota, QuotaUnit } from "./types.js";

export type { QuotaUnit } from "./types.js";

export interface BillingAccountRecord {
  provider: string;
  account: string;
  reading: string;
  checked_at: number;
  last_error?: string | null;
  last_error_at?: number | null;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const HEALTH_STEP = 0.4;
const HEALTH_HALF_LIFE_MS = 15 * MINUTE;
/** Strikes decay after a quiet 24h window so an isolated fault days later starts fresh. */
const STRIKE_DECAY_MS = 24 * HOUR;
/** Half-open single-canary probe lease so concurrent callers do not stampede a recovering key. */
const PROBE_LEASE_MS = 30_000;
const LATENCY_WINDOW_MS = 30 * MINUTE;
/** A provider at or above this recent failure score is tried after its healthy peers. */
export const FLAKY_SCORE = 0.5;

export function maskKey(key: string): string {
  const value = key.trim();
  if (/^hushkey:/i.test(value)) return "<hushkey:pending>";
  if (value.length <= 8) return "••••••••";
  return `${value.slice(0, 4)}••••${value.slice(-4)}`;
}

/** Stable identity for a key that survives reordering of the provider's key list. */
export function keyFingerprint(key: string): string {
  return createHash("sha256").update(key.trim()).digest("hex").slice(0, 16);
}

export interface KeyPenalty {
  status: "cooldown" | "disabled" | "exhausted";
  cooldownMs: number;
}

/**
 * Translate a key-attributable failure into a recoverable penalty. Repeated
 * faults back off further; a success clears the strike count. Nothing is ever
 * disabled forever: when the window ends the key gets another chance.
 *
 * An exhausted key (out of credit or quota) is different from a cooling one:
 * after its window it stays at the back of the pool and is only tried again
 * when no other key is healthy, so a spent prepaid key does not keep taking
 * a share of the traffic just to fail with 402. Under `drain` it gets one try
 * per window instead, so a key whose allowance reset is spent first again.
 * A success, a positive quota reading, or `reset` makes it healthy.
 */
export function penaltyFor(
  status: number | undefined,
  strikes: number,
  retryAfterMs?: number,
  exhausted = false,
): KeyPenalty | undefined {
  const step = Math.min(strikes, 2);
  if (exhausted || status === 402) {
    return { status: "exhausted", cooldownMs: [30 * MINUTE, 6 * HOUR, 24 * HOUR][step] as number };
  }
  if (status === 401 || status === 403) return { status: "disabled", cooldownMs: [HOUR, 6 * HOUR, 24 * HOUR][step] as number };
  if (status === 429) {
    const fallback = [MINUTE, 5 * MINUTE, 15 * MINUTE][step] as number;
    const cooldownMs = retryAfterMs === undefined ? fallback : Math.min(Math.max(retryAfterMs, 5_000), 6 * HOUR);
    return { status: "cooldown", cooldownMs };
  }
  return undefined;
}

export interface SelectOptions {
  /** Return the cursor slot regardless of health (tests and diagnostics). */
  strict?: boolean;
  strategy?: KeyStrategy;
  /** Slots this call may use; omitted means the whole pool. */
  eligible?: readonly number[];
  /** Slots already tried by this call. */
  exclude?: ReadonlySet<number>;
  /** Use exactly this slot, healthy or not (probes). */
  pin?: number;
  /** Permit selecting 402-exhausted slots while still blocking 401/403/429 benched slots ($0 promo tools). */
  allowExhausted?: boolean;
  keyMeta?: readonly KeyMeta[] | undefined;
  keyRefs?: readonly (string | undefined)[] | undefined;
  idempotent?: boolean | undefined;
}

export interface RecordQuotaOptions {
  exhaustOnZero?: boolean;
  /** Keep existing exhausted status even when remaining > 0 (e.g. separate daily free cap). */
  preserveStatusOnPositive?: boolean;
  unit?: QuotaUnit;
  readStartedAt?: number;
  keyRef?: string | undefined;
  planLimit?: number | undefined;
  resetsAt?: number | undefined;
}

/** healthy: selectable now. sunk: exhausted, window over, tried only as a last resort. benched: still inside its window. */
export type SlotState = "healthy" | "sunk" | "benched";

export interface PoolSelection extends KeySelection {
  keyRef?: string;
  selectedAt?: number;
}

export interface RecordOutcome {
  ok: boolean;
  latencyMs: number;
  httpStatus?: number;
  retryAfterMs?: number;
  toolError?: boolean;
  error?: string;
  /** Out of credit or quota, whatever status code said so. */
  exhausted?: boolean;
  /** The key's plan does not cover this request: noted, but the key is not benched. */
  planLimit?: boolean;
  /** Error caused by target page or invalid caller arguments: record diagnostics without inflating key failures. */
  nonKeyError?: boolean;
  /** Keep an existing exhausted status intact on success (e.g. a $0 promo call on a 402-exhausted key). */
  preserveExhausted?: boolean;
  keyRef?: string | undefined;
}

export interface AccountPropagation {
  siblings: readonly { key: string; keyRef?: string | undefined }[];
  /** Use for workspace rejection when the original result has nonKeyError set. */
  status?: 402 | 429;
}

interface StateRow {
  fp: string;
  key_ref: string | null;
  status: "healthy" | KeyPenalty["status"];
  cooldown_until: number | null;
  probe_until: number | null;
  health_version: number;
  strikes: number;
}

const severity = { healthy: 0, cooldown: 1, exhausted: 2, disabled: 3 };

type Statement = ReturnType<DatabaseSync["prepare"]>;
type ProviderHealthRow = {
  provider: string;
  failure_score: number;
  updated_at: number;
  cooldown_until: number | null;
  latency_ms: number | null;
  latency_updated_at: number | null;
};

function mergeHealth<T extends { provider: string }>(
  rows: T[],
  capability: AutoCapability | undefined,
  valueOf: (row: T) => number | null,
  preferScoped = true,
): Map<string, number> {
  const values = new Map<string, number>();
  if (capability) {
    const suffix = `:${capability}`;
    for (const row of rows) {
      if (row.provider.includes(":")) continue;
      const value = valueOf(row);
      if (value !== null) values.set(row.provider, value);
    }
    for (const row of rows) {
      if (!row.provider.endsWith(suffix)) continue;
      const value = valueOf(row);
      if (value === null) continue;
      const base = row.provider.slice(0, -suffix.length);
      values.set(base, preferScoped ? value : Math.max(values.get(base) ?? 0, value));
    }
  } else {
    for (const row of rows) {
      const value = valueOf(row);
      if (value === null) continue;
      const base = row.provider.split(":")[0] ?? row.provider;
      values.set(base, Math.max(values.get(base) ?? 0, value));
    }
  }
  return values;
}

function sampleLatency(existing: ProviderHealthRow | undefined, latencyMs: number, now: number, floorExisting = false): number {
  const clamped = Math.min(Math.round(latencyMs), 120_000);
  const previous = existing?.latency_ms ?? null;
  const hasFreshPrevious = previous !== null && existing !== undefined
    && now - (existing.latency_updated_at ?? existing.updated_at) <= LATENCY_WINDOW_MS;
  const sample = floorExisting && hasFreshPrevious ? Math.max(previous, clamped) : clamped;
  return hasFreshPrevious ? previous * 0.65 + sample * 0.35 : sample;
}

export class RotationStore {
  private readonly state: StateDb;
  private readonly statements = new Map<string, Statement>();

  constructor(path: string, options?: StateDbOptions) {
    this.state = new StateDb(path, options);
    try {
      this.state.migrate([
        { version: 4, up: () => this.migrateSchema() },
        { version: 5, up: (db) => {
          db.exec(`CREATE TABLE IF NOT EXISTS plan_allowance (
            provider TEXT NOT NULL, fp TEXT NOT NULL, remaining REAL NOT NULL, capacity REAL NOT NULL,
            observed INTEGER NOT NULL, renews INTEGER, PRIMARY KEY(provider,fp)
          )`);
          ensureColumn(db, "plan_allowance", "unit", "TEXT NOT NULL DEFAULT 'credits'");
          for (const table of ["key_state", "plan_allowance"]) {
            ensureColumn(db, table, "key_ref", "TEXT");
            db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${table}_ref ON ${table}(provider,key_ref) WHERE key_ref IS NOT NULL`);
          }
          ensureColumn(db, "key_state", "key_ref_at", "REAL");
          ensureColumn(db, "key_state", "last_success_at", "INTEGER");
          ensureColumn(db, "key_state", "quota_plan_limit", "REAL");
          ensureColumn(db, "key_state", "quota_resets_at", "INTEGER");
          ensureColumn(db, "key_state", "probe_failures", "INTEGER NOT NULL DEFAULT 0");
          ensureColumn(db, "provider_health", "hedge_losses", "INTEGER NOT NULL DEFAULT 0");
          ensureColumn(db, "provider_health", "censored_latency_ms", "REAL");
          ensureColumn(db, "provider_health", "hedge_updated_at", "INTEGER");
          ensureColumn(db, "billing_account", "last_error", "TEXT");
          ensureColumn(db, "billing_account", "last_error_at", "INTEGER");
        } },
      ]);
    } catch (error) {
      this.state.close();
      throw error;
    }
  }

  private get db(): DatabaseSync { return this.state.database(); }
  private get closed(): boolean { return this.state.isClosed; }

  stateDb(): StateDb {
    if (this.closed) throw new Error("RotationStore is closed");
    return this.state;
  }

  private migrateSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS provider_cursor (
        provider TEXT PRIMARY KEY,
        next_slot INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS key_state (
        provider TEXT NOT NULL,
        fp TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'healthy',
        cooldown_until INTEGER,
        strikes INTEGER NOT NULL DEFAULT 0,
        requests INTEGER NOT NULL DEFAULT 0,
        successes INTEGER NOT NULL DEFAULT 0,
        failures INTEGER NOT NULL DEFAULT 0,
        tool_errors INTEGER NOT NULL DEFAULT 0,
        last_http_status INTEGER,
        last_latency_ms INTEGER,
        last_used_at INTEGER,
        PRIMARY KEY (provider, fp)
      );
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    this.addColumn("last_error", "TEXT");
    this.addColumn("last_error_at", "INTEGER");
    this.addColumn("last_penalty_at", "INTEGER");
    this.addColumn("quota_remaining", "REAL");
    this.addColumn("quota_checked_at", "INTEGER");
    this.addColumn("quota_unit", "TEXT");
    this.addColumn("monthly_requests_limit", "INTEGER");
    this.addColumn("monthly_requests_remaining", "INTEGER");
    this.addColumn("monthly_requests_reset_at", "INTEGER");
    this.addColumn("monthly_requests_checked_at", "INTEGER");
    this.addColumn("probe_until", "INTEGER");
    this.addColumn("health_version", "INTEGER NOT NULL DEFAULT 0");
    this.addColumn("health_changed_at", "INTEGER");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS provider_health (
        provider TEXT PRIMARY KEY,
        failure_score REAL NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        cooldown_until INTEGER,
        latency_ms REAL
      );
      CREATE TABLE IF NOT EXISTS billing_account (
        provider TEXT NOT NULL,
        account TEXT NOT NULL,
        reading TEXT NOT NULL,
        checked_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (provider, account)
      );
    `);
    this.addColumn("cooldown_until", "INTEGER", "provider_health");
    this.addColumn("latency_ms", "REAL", "provider_health");
    this.addColumn("latency_updated_at", "INTEGER", "provider_health");
    this.addColumn("checked_at", "INTEGER NOT NULL DEFAULT 0", "billing_account");
    this.db.exec(`
      UPDATE provider_health SET latency_updated_at = updated_at WHERE latency_ms IS NOT NULL AND latency_updated_at IS NULL;
      UPDATE key_state SET last_penalty_at = last_error_at WHERE strikes > 0 AND last_penalty_at IS NULL;
      UPDATE key_state SET health_changed_at = last_penalty_at WHERE health_changed_at IS NULL;
    `);
  }

  /** Shared SQLite connection for co-located state tables such as the result cache and tool catalog. */
  database(): DatabaseSync {
    return this.db;
  }

  /** Read persisted account-level billing snapshots (returns [] on read error). */
  readBillingAccounts(provider?: string): BillingAccountRecord[] {
    if (this.closed) return [];
    try {
      if (provider !== undefined) {
        return this.statement(
          "SELECT provider, account, reading, checked_at, last_error, last_error_at FROM billing_account WHERE provider = ?",
        ).all(provider) as unknown as BillingAccountRecord[];
      }
      return this.statement(
        "SELECT provider, account, reading, checked_at, last_error, last_error_at FROM billing_account",
      ).all() as unknown as BillingAccountRecord[];
    } catch {
      return [];
    }
  }

  /** Persist one account-level billing snapshot cleanly (advisory; ignores busy/read-only DB failures). */
  saveBillingAccount(provider: string, account: string, reading: string, checkedAt = Date.now(), error?: string): void {
    if (this.closed) return;
    try {
      this.statement(`
        INSERT INTO billing_account(provider, account, reading, checked_at, last_error, last_error_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider, account) DO UPDATE SET
          reading = CASE WHEN excluded.last_error IS NULL THEN excluded.reading ELSE billing_account.reading END,
          checked_at = CASE WHEN excluded.last_error IS NULL THEN excluded.checked_at ELSE billing_account.checked_at END,
          last_error = excluded.last_error, last_error_at = excluded.last_error_at
        WHERE excluded.checked_at >= MAX(billing_account.checked_at, COALESCE(billing_account.last_error_at, 0))
      `).run(provider, account, reading, checkedAt, error ?? null, error ? checkedAt : null);
    } catch {
      // Billing persistence is advisory and must not fail live quota reads.
    }
  }

  /**
   * Fold one automatic-route outcome into the provider's recent failure score.
   * Each failure moves the score 40% of the way to 1, each success 40% toward 0,
   * and the score halves every 15 minutes without news, so two failures in a
   * row mark a provider flaky and one success or a quiet half hour clears it.
   * When a capability is supplied, scores stay isolated per capability so Fetch
   * hiccups never demote Search on dual-capability providers.
   * Optional `cooldownMs` records an explicit provider-level cooldown window
   * (e.g. keyless 429/432 honoring Retry-After); a success clears it.
   */
  recordProviderOutcome(
    provider: string,
    failed: boolean,
    capability?: AutoCapability,
    cooldownMs?: number,
    latencyMs?: number,
  ): void {
    if (this.closed) return;
    const key = capability ? `${provider}:${capability}` : provider;
    const now = Date.now();
    this.state.withImmediateTransaction(() => {
      const existing = this.providerHealthRow(key);
      const current = this.decayedScore(existing, now);
      const next = current * (1 - HEALTH_STEP) + (failed ? HEALTH_STEP : 0);
      // An automatic request already in flight when a sibling hit the limit cannot reopen the channel.
      let nextCooldown = latencyMs !== undefined && existing?.cooldown_until && existing.cooldown_until > now
        ? existing.cooldown_until : null;
      if (failed) {
        const clamped = cooldownMs !== undefined && Number.isFinite(cooldownMs) && cooldownMs > 0
          ? Math.min(Math.max(Math.round(cooldownMs), 5_000), 6 * HOUR)
          : undefined;
        const proposed = clamped !== undefined ? now + clamped : undefined;
        const prev = typeof existing?.cooldown_until === "number" && existing.cooldown_until > now
          ? existing.cooldown_until
          : undefined;
        nextCooldown = proposed !== undefined && prev !== undefined
          ? Math.max(proposed, prev)
          : proposed ?? prev ?? null;
      }
      const hasSample = !failed && latencyMs !== undefined && Number.isFinite(latencyMs) && latencyMs >= 0;
      const latency = hasSample ? sampleLatency(existing, latencyMs, now) : null;
      this.statement(`
        INSERT INTO provider_health(provider, failure_score, updated_at, cooldown_until, latency_ms, latency_updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider) DO UPDATE SET
          failure_score = excluded.failure_score,
          updated_at = excluded.updated_at,
          cooldown_until = excluded.cooldown_until,
          latency_ms = COALESCE(excluded.latency_ms, provider_health.latency_ms),
          latency_updated_at = COALESCE(excluded.latency_updated_at, provider_health.latency_updated_at),
          hedge_losses = CASE WHEN ? THEN hedge_losses ELSE 0 END,
          censored_latency_ms = CASE WHEN ? THEN censored_latency_ms ELSE NULL END
      `).run(key, next, now, nextCooldown, latency, hasSample ? now : null, Number(failed), Number(failed));
    });
  }

  private providerHealthRow(key: string): ProviderHealthRow | undefined {
    return this.statement("SELECT provider, failure_score, updated_at, cooldown_until, latency_ms, latency_updated_at FROM provider_health WHERE provider = ?")
      .get(key) as ProviderHealthRow | undefined;
  }

  /** Record a latency sample without affecting the failure score or cooldown. */
  recordProviderLatency(provider: string, latencyMs: number, capability?: AutoCapability, options?: { floorExisting?: boolean }): void {
    if (this.closed || !Number.isFinite(latencyMs) || latencyMs < 0) return;
    const key = capability ? `${provider}:${capability}` : provider;
    const now = Date.now();
    this.state.withImmediateTransaction(() => {
      const existing = this.providerHealthRow(key) ?? (capability ? this.providerHealthRow(provider) : undefined);
      const latency = sampleLatency(existing, latencyMs, now, options?.floorExisting);
      this.statement(`
        INSERT INTO provider_health(provider, failure_score, updated_at, latency_ms, latency_updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(provider) DO UPDATE SET latency_ms = excluded.latency_ms, latency_updated_at = excluded.latency_updated_at
      `).run(key, existing?.failure_score ?? 0, existing?.updated_at ?? now, latency, now);
    });
  }

  /** A losing leg gives a lower bound on latency, never a successful timing sample. */
  recordHedgeLoss(provider: string, capability: AutoCapability, elapsedMs: number, hedgeAfterMs: number): void {
    if (this.closed || !Number.isFinite(elapsedMs) || !Number.isFinite(hedgeAfterMs) || elapsedMs < 0 || hedgeAfterMs < 0) return;
    const now = Date.now();
    const floor = Math.min(120_000, Math.max(elapsedMs, hedgeAfterMs));
    this.statement(`
      INSERT INTO provider_health(provider, updated_at, hedge_losses, censored_latency_ms, hedge_updated_at)
      VALUES (?, ?, 1, ?, ?)
      ON CONFLICT(provider) DO UPDATE SET
        hedge_losses = CASE WHEN hedge_updated_at >= ? THEN hedge_losses + 1 ELSE 1 END,
        censored_latency_ms = CASE WHEN hedge_updated_at >= ?
          THEN MAX(COALESCE(censored_latency_ms, 0), excluded.censored_latency_ms)
          ELSE excluded.censored_latency_ms END,
        hedge_updated_at = excluded.hedge_updated_at
    `).run(`${provider}:${capability}`, now, floor, now, now - LATENCY_WINDOW_MS, now - LATENCY_WINDOW_MS);
  }

  providerHealthSnapshot(capability?: AutoCapability, now = Date.now()) {
    const rows = this.closed ? [] : this.statement(`
      SELECT provider, failure_score, updated_at, cooldown_until,
        CASE WHEN COALESCE(latency_updated_at, updated_at) >= ? THEN latency_ms END AS latency_ms,
        CASE WHEN hedge_updated_at >= ? THEN hedge_losses END AS hedge_losses,
        CASE WHEN hedge_updated_at >= ? THEN censored_latency_ms END AS censored_latency_ms
      FROM provider_health
    `).all(now - LATENCY_WINDOW_MS, now - LATENCY_WINDOW_MS, now - LATENCY_WINDOW_MS) as Array<
      Omit<ProviderHealthRow, "latency_updated_at"> & { hedge_losses: number | null; censored_latency_ms: number | null }
    >;
    const hedgeLosses = mergeHealth(rows, capability, (row) => row.hedge_losses);
    const censoredLatency = mergeHealth(rows, capability, (row) => row.censored_latency_ms);
    const latencies = mergeHealth(rows, capability, (row) => row.latency_ms);
    const failureScores = mergeHealth(rows, capability, (row) => this.decayedScore(row, now));
    for (const [name, bound] of censoredLatency) {
      latencies.set(name, Math.max(latencies.get(name) ?? 0, bound));
      // Repeated losses should demote a hung primary even when the hedge delay is short.
      if ((hedgeLosses.get(name) ?? 0) >= 3) failureScores.set(name, Math.max(failureScores.get(name) ?? 0, FLAKY_SCORE));
    }
    return {
      failureScores, latencies, hedgeLosses, hedge_losses: hedgeLosses, censoredLatency,
      cooldowns: mergeHealth(rows, capability, (row) => row.cooldown_until !== null && row.cooldown_until > now ? row.cooldown_until : null, false),
    };
  }

  resetProviderHealth(provider?: string, capability?: AutoCapability): number {
    if (this.closed) return 0;
    return Number(this.statement(`
      DELETE FROM provider_health WHERE (? IS NULL OR provider = ? OR instr(provider, ? || ':') = 1)
        AND (? IS NULL OR substr(provider, instr(provider, ':') + 1) = ? AND instr(provider, ':') > 0)
    `).run(provider ?? null, provider ?? null, provider ?? null, capability ?? null, capability ?? null).changes);
  }

  /** Remove obsolete provider state. Never discard unresolved Monid receipts. */
  gcState(activeProviders: Iterable<string>): number {
    if (this.closed) return 0;
    const active = new Set(activeProviders);
    return this.state.withImmediateTransaction((db) => {
      let removed = 0;
      for (const table of ["key_state", "plan_allowance", "provider_cursor", "provider_health", "billing_account", "tool_catalog"]) {
        if (!this.statement("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) continue;
        const rows = db.prepare(`SELECT DISTINCT provider FROM ${table}`).all() as { provider: string }[];
        const drop = db.prepare(`DELETE FROM ${table} WHERE provider = ?`);
        for (const { provider } of rows) {
          if (!active.has(table === "provider_health" ? provider.split(":")[0]! : provider)) removed += Number(drop.run(provider).changes);
        }
      }
      return removed;
    });
  }

  /** Recent successful-call or censored EWMA latency in ms per provider. */
  providerLatencies(capability?: AutoCapability, now = Date.now()): Map<string, number> {
    return this.providerHealthSnapshot(capability, now).latencies;
  }

  /** Active provider-level cooldown timestamp (ms epoch) if currently cooling down, else undefined. */
  providerCooldownUntil(provider: string, capability?: AutoCapability): number | undefined {
    const now = Date.now();
    const map = this.providerCooldowns(capability, now);
    return map.get(provider);
  }

  /** Active provider-level cooldowns (> now), scoped to capability when provided. */
  providerCooldowns(capability?: AutoCapability, now = Date.now()): Map<string, number> {
    if (this.closed) return new Map();
    const rows = this.statement("SELECT provider, cooldown_until FROM provider_health WHERE cooldown_until > ?")
      .all(now) as Array<{ provider: string; cooldown_until: number }>;
    return mergeHealth(rows, capability, (row) => row.cooldown_until, false);
  }

  /**
   * Recent failure score per provider, 0 (healthy) to 1 (failing every time), decayed to now.
   * When `capability` is given, returns scores scoped to that capability (falling back to
   * legacy unscoped rows); when omitted, returns each provider's worst active score.
   */
  providerFailureScores(capability?: AutoCapability): Map<string, number> {
    return this.providerHealthSnapshot(capability).failureScores;
  }

  private decayedScore(row: { failure_score: number; updated_at: number } | undefined, now: number): number {
    if (!row) return 0;
    return row.failure_score * 0.5 ** (Math.max(0, now - row.updated_at) / HEALTH_HALF_LIFE_MS);
  }

  /** Columns added after a state file was first created. Older processes keep working: they name their columns. */
  private addColumn(name: string, type: string, table = "key_state"): void {
    ensureColumn(this.db, table, name, type);
  }

  private statement(sql: string): Statement {
    if (this.closed) throw new Error("RotationStore is closed");
    let prepared = this.statements.get(sql);
    if (!prepared) {
      prepared = this.db.prepare(sql);
      this.statements.set(sql, prepared);
    }
    return prepared;
  }

  close(): void {
    if (this.closed) return;
    this.statements.clear();
    this.state.close();
  }

  /**
   * One-time import of the slot-indexed v1 `key_health` table. Rows are mapped
   * through the current key order, which is the only meaning they ever had.
   * The legacy table is left untouched so older processes that are still
   * running keep working until they restart.
   */
  adoptLegacyState(keysByProvider: Record<string, string[]>): void {
    if (this.closed || !this.statement("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'key_health'").get()) return;
    const done = this.statement("SELECT 1 FROM meta WHERE key = ?");
    const pending = Object.entries(keysByProvider).filter(([provider, keys]) =>
      keys.length && !keys.some(isUnresolvedSecretRef) && !done.get(`legacy:${provider}`));
    if (!pending.length) return;
    this.state.withImmediateTransaction(() => {
      // Older releases marked the entire slot migration complete before per-provider markers existed.
      if (this.statement("SELECT 1 FROM meta WHERE key = 'schema_version' AND value = '2'").get()) return;
      const insert = this.statement(`
        INSERT INTO key_state(provider, fp, requests, successes, failures, last_http_status, last_latency_ms, last_used_at)
        SELECT provider, ?, requests, successes, failures, last_http_status, last_latency_ms, last_used_at
        FROM key_health WHERE provider = ? AND slot = ?
        ON CONFLICT(provider, fp) DO UPDATE SET
          requests = excluded.requests, successes = excluded.successes, failures = excluded.failures,
          last_http_status = excluded.last_http_status, last_latency_ms = excluded.last_latency_ms,
          last_used_at = excluded.last_used_at
        WHERE key_state.requests = 0 AND key_state.last_used_at IS NULL
      `);
      for (const [provider, keys] of pending) {
        if (!this.statement("INSERT OR IGNORE INTO meta(key,value) VALUES (?, '1')").run(`legacy:${provider}`).changes) continue;
        keys.forEach((key, slot) => insert.run(keyFingerprint(key), provider, slot));
      }
    });
  }

  /** Store only a validated reference, never the secret. Both tables follow a rotated reference atomically. */
  associateKeyRef(provider: string, key: string, keyRef?: string, observed = observationTime()): void {
    if (this.closed || !keyRef || !isUnresolvedSecretRef(keyRef) || isUnresolvedSecretRef(key)) return;
    const fp = keyFingerprint(key);
    const ref = keyRef.trim();
    this.state.withImmediateTransaction(() => {
      // A slow call made with a previous key must not move the reference back after a rotation.
      if (this.statement(`
        SELECT 1 FROM key_state WHERE provider = ? AND (key_ref = ? OR fp = ?) AND key_ref_at > ?
      `).get(provider, ref, fp, observed)) return;
      this.statement("UPDATE key_state SET key_ref = NULL WHERE provider = ? AND key_ref = ? AND fp <> ?")
        .run(provider, ref, fp);
      this.statement(`
        INSERT INTO key_state(provider, fp, key_ref, key_ref_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(provider,fp) DO UPDATE SET key_ref = excluded.key_ref, key_ref_at = excluded.key_ref_at
      `).run(provider, fp, ref, observed);
      this.statement("UPDATE plan_allowance SET key_ref = NULL WHERE provider = ? AND key_ref = ? AND fp <> ?")
        .run(provider, ref, fp);
      this.statement("UPDATE plan_allowance SET key_ref = ? WHERE provider = ? AND fp = ? AND key_ref IS NOT ?")
        .run(ref, provider, fp, ref);
    });
  }

  select(provider: string, keys: string[], options: boolean | SelectOptions = {}): PoolSelection {
    const opts: SelectOptions = typeof options === "boolean" ? { strict: options } : options;
    // Re-evaluate the entire choice after acquiring the lock. No async work between selection and lease.
    const first = this.choose(provider, keys, opts);
    if (first.next === undefined && first.selection.probeUntil === undefined) return first.selection;
    return this.state.withImmediateTransaction(() => {
      const { selection, next } = this.choose(provider, keys, opts);
      if (selection.probeUntil !== undefined) {
        this.statement("UPDATE key_state SET probe_until = ?, health_version = health_version + 1 WHERE provider = ? AND fp = ?")
          .run(selection.probeUntil, provider, selection.fingerprint);
        selection.healthVersion = (selection.healthVersion ?? 0) + 1;
      }
      if (next !== undefined) {
        this.statement(`
          INSERT INTO provider_cursor(provider, next_slot) VALUES (?, ?)
          ON CONFLICT(provider) DO UPDATE SET next_slot = excluded.next_slot
        `).run(provider, next);
      }
      return selection;
    });
  }

  private choose(provider: string, keys: string[], opts: SelectOptions) {
    if (this.closed) throw new Error("RotationStore is closed");
    if (!keys.length) throw new Error(`${provider} has no API keys`);
    const strategy = opts.strategy ?? "round_robin";
    const now = Date.now();
    const cursor = Number(this.statement("SELECT next_slot FROM provider_cursor WHERE provider = ?").get(provider)?.next_slot ?? 0) % keys.length;
    const health = this.healthByFingerprint(provider);
    const fps = keys.map((key) => isUnresolvedSecretRef(key) ? key.trim() : keyFingerprint(key));
    const states = fps.map((fp) => evaluateSlotState(health.get(fp), now, opts.allowExhausted));
    let slot = opts.pin ?? (opts.strict ? cursor : undefined);
    if (slot === undefined) {
      const allowed = (opts.eligible ?? keys.map((_, index) => index))
        .filter((index) => index >= 0 && index < keys.length && !opts.exclude?.has(index));
      slot = chooseSlot(states, allowed, cursor, opts);
      if (slot === undefined) {
        const soonest = Math.min(...allowed.map((index) => states[index]?.until ?? Infinity));
        const wait = Number.isFinite(soonest) ? ` (next recovery in ${formatDuration(soonest - now)})` : "";
        const scope = opts.eligible && opts.eligible.length < keys.length ? " for this tool" : "";
        throw new Error(`${provider} has no healthy key slots available${scope}${wait}`);
      }
    }
    const key = keys[slot];
    if (!key) throw new Error(`${provider} key slot ${slot} is missing`);
    if (isUnresolvedSecretRef(key)) throw new Error(`${provider} key slot ${slot} is unresolved`);
    const fingerprint = fps[slot]!;
    const existing = health.get(fingerprint);
    const recovering = existing && existing.status !== "healthy" && !(opts.allowExhausted && existing.status === "exhausted")
      && (existing.cooldown_until ?? 0) <= now;
    if (recovering && (existing.probe_until ?? 0) > now) throw new Error(`${provider} has no healthy key slots available`);
    const restricted = opts.pin !== undefined || (opts.eligible !== undefined && opts.eligible.length < keys.length);
    const desired = strategy === "drain" || restricted ? cursor : strategy === "sticky" ? slot : (slot + 1) % keys.length;
    const keyRef = opts.keyRefs?.[slot];
    const selection: PoolSelection = {
      provider, slot, key, masked: maskKey(key), fingerprint, healthVersion: existing?.health_version ?? 0,
      selectedAt: observationTime(), ...(keyRef ? { keyRef } : {}), ...(recovering ? { probeUntil: now + PROBE_LEASE_MS } : {}),
    };
    return { selection, next: desired === cursor ? undefined : desired };
  }

  releaseProbeLease(selection: KeySelection): void {
    if (this.closed || selection.probeUntil === undefined) return;
    this.statement(`
      UPDATE key_state SET probe_until = NULL, health_version = health_version + 1
      WHERE provider = ? AND fp = ? AND probe_until = ? AND health_version = ?
    `).run(selection.provider, selection.fingerprint, selection.probeUntil, selection.healthVersion ?? 0);
  }

  /** Where each slot stands right now, in key order. */
  slotStates(provider: string, keys: string[], allowExhausted = false): Array<{ state: SlotState; until?: number }> {
    const health = this.healthByFingerprint(provider);
    const now = Date.now();
    return keys.map((key) => evaluateSlotState(
      health.get(isUnresolvedSecretRef(key) ? key.trim() : keyFingerprint(key)),
      now,
      allowExhausted,
    ));
  }

  /** Partition eligible slots into healthy, sunk, and benched in a single DB query and SHA-256 pass. */
  slotSummary(provider: string, keys: string[], eligible?: readonly number[], allowExhausted = false): {
    healthy: number[];
    sunk: number[];
    benched: number[];
  } {
    const states = this.slotStates(provider, keys, allowExhausted);
    const healthy: number[] = [];
    const sunk: number[] = [];
    const benched: number[] = [];
    for (const slot of eligible ?? keys.map((_, index) => index)) {
      const state = states[slot]?.state;
      if (state === "healthy") healthy.push(slot);
      else if (state === "sunk") sunk.push(slot);
      else if (state === "benched") benched.push(slot);
    }
    return { healthy, sunk, benched };
  }

  record(selection: PoolSelection, outcome: RecordOutcome): void {
    this.recordWithPropagation(selection, outcome);
  }

  recordWithPropagation(selection: PoolSelection, outcome: RecordOutcome, propagation?: AccountPropagation): void {
    if (this.closed || isUnresolvedSecretRef(selection.key)) return;
    const { provider, fingerprint: fp } = selection;
    const now = Date.now();
    this.state.withImmediateTransaction(() => {
      const result = !outcome.ok && propagation?.status
        ? { ...outcome, httpStatus: propagation.status, nonKeyError: false, exhausted: propagation.status === 402 }
        : outcome;
      this.associateKeyRef(provider, selection.key, outcome.keyRef ?? selection.keyRef, selection.selectedAt);
      this.statement(`
        INSERT INTO key_state(provider, fp, requests, successes, failures, tool_errors, last_success_at)
        VALUES (?, ?, 1, ?, ?, ?, ?)
        ON CONFLICT(provider,fp) DO UPDATE SET
          requests = requests + 1, successes = successes + excluded.successes, failures = failures + excluded.failures,
          tool_errors = tool_errors + excluded.tool_errors, last_success_at = COALESCE(excluded.last_success_at, last_success_at)
      `).run(provider, fp, Number(result.ok), Number(!result.ok && !result.nonKeyError), Number(Boolean(result.toolError)), result.ok ? now : null);
      const penalty = this.updateHealth(provider, fp, result, now, selection);
      if (!propagation || !penalty) return;
      const seen = new Set([fp]);
      for (const { key, keyRef } of propagation.siblings) {
        if (isUnresolvedSecretRef(key)) continue;
        const sibling = keyFingerprint(key);
        if (seen.has(sibling)) continue;
        seen.add(sibling);
        this.associateKeyRef(provider, key, keyRef, selection.selectedAt);
        this.updateHealth(provider, sibling, result, now);
      }
    });
  }

  /** Merge restrictions under the writer lock. Only the actual caller owns diagnostics and probe completion. */
  private updateHealth(provider: string, fp: string, result: RecordOutcome, now: number, selection?: PoolSelection): boolean {
    const current = this.statement(`
      SELECT status, cooldown_until, probe_until, probe_failures, health_version, strikes,
        COALESCE(last_penalty_at, last_error_at) AS penalty_at FROM key_state WHERE provider = ? AND fp = ?
    `).get(provider, fp) as (StateRow & { penalty_at: number | null; probe_failures: number }) | undefined;
    const status = current?.status ?? "healthy";
    const version = current?.health_version ?? 0;
    const stale = selection?.healthVersion !== undefined && selection.healthVersion !== version;
    const ownsLease = !stale && selection?.probeUntil !== undefined && current?.probe_until === selection.probeUntil;
    const decayed = current?.penalty_at != null && now - current.penalty_at > STRIKE_DECAY_MS;
    const strikes = decayed && !result.nonKeyError ? 0 : current?.strikes ?? 0;
    const restore = result.ok && !(result.preserveExhausted && status === "exhausted");
    const fault = !result.ok && !result.nonKeyError && !result.planLimit;
    const penalty = fault && !result.toolError
      ? penaltyFor(result.httpStatus, strikes, result.retryAfterMs, result.exhausted)
      : undefined;
    // A later reset, recovery or lease wins. Concurrent penalties may only increase severity.
    if (stale && (!penalty || status === "healthy" || current?.probe_until != null)) return false;
    if (stale && penalty && severity[penalty.status] <= severity[status]) return true;
    const probeFailure = ownsLease && !result.ok && (!result.nonKeyError || (result.httpStatus ?? 0) >= 500);
    const probeFailures = restore ? 0 : current?.probe_failures ?? 0;
    const retryProbe = probeFailure && !penalty;
    const keepStronger = penalty && severity[penalty.status] < severity[status]
      && (!selection || (current?.cooldown_until ?? 0) > now);
    const nextStatus = restore ? "healthy" : penalty && !keepStronger ? penalty.status : status;
    const cooldown = restore ? null : retryProbe ? now + Math.min(5 * MINUTE, PROBE_LEASE_MS * 2 ** probeFailures)
      : penalty && !keepStronger ? Math.max(current?.cooldown_until ?? 0, now + penalty.cooldownMs) : current?.cooldown_until ?? null;
    const changed = Boolean(penalty || retryProbe || nextStatus !== status);
    if (selection) {
      this.statement(`
        UPDATE key_state SET last_http_status = ?, last_latency_ms = ?, last_used_at = ?,
          last_error = COALESCE(?, last_error), last_error_at = COALESCE(?, last_error_at)
        WHERE provider = ? AND fp = ?
      `).run(result.httpStatus ?? null, result.latencyMs, now, result.error?.slice(0, 200) || null, result.error ? now : null, provider, fp);
    }
    if (!keepStronger || ownsLease) {
      this.statement(`
        INSERT INTO key_state(provider, fp, status, cooldown_until, probe_until, strikes, probe_failures,
          last_penalty_at, health_version, health_changed_at) VALUES (?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(provider,fp) DO UPDATE SET status = excluded.status, cooldown_until = excluded.cooldown_until,
          probe_until = excluded.probe_until, strikes = excluded.strikes, probe_failures = excluded.probe_failures,
          last_penalty_at = COALESCE(excluded.last_penalty_at, last_penalty_at), health_version = excluded.health_version,
          health_changed_at = COALESCE(excluded.health_changed_at, health_changed_at)
      `).run(provider, fp, nextStatus, cooldown, changed || ownsLease ? null : current?.probe_until ?? null,
        restore ? 0 : strikes + Number(Boolean(penalty)), probeFailures + Number(retryProbe),
        penalty ? now : null, version + Number(changed || ownsLease), changed ? now : null);
    }
    return penalty !== undefined;
  }

  /** Healthy slots (not benched, not exhausted), in key order, without moving the cursor. */
  usableSlots(provider: string, keys: string[], eligible?: readonly number[]): number[] {
    return this.slotSummary(provider, keys, eligible).healthy;
  }

  recordMonthlyRequestQuota(
    selection: PoolSelection, quota: MonthlyRequestQuota & { observedAt?: number }, readStartedAt?: number,
  ): void {
    if (this.closed || isUnresolvedSecretRef(selection.key)) return;
    const observed = readStartedAt ?? quota.observedAt ?? selection.selectedAt ?? observationTime();
    this.state.withImmediateTransaction(() => {
      const write = this.statement(`
        INSERT INTO key_state(
          provider, fp, monthly_requests_limit, monthly_requests_remaining, monthly_requests_reset_at, monthly_requests_checked_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider, fp) DO UPDATE SET
          monthly_requests_limit = excluded.monthly_requests_limit,
          monthly_requests_remaining = excluded.monthly_requests_remaining,
          monthly_requests_reset_at = excluded.monthly_requests_reset_at,
          monthly_requests_checked_at = excluded.monthly_requests_checked_at
        WHERE monthly_requests_checked_at IS NULL OR monthly_requests_checked_at < excluded.monthly_requests_checked_at
          OR (monthly_requests_checked_at = excluded.monthly_requests_checked_at AND
            (monthly_requests_remaining IS NULL OR excluded.monthly_requests_remaining <= monthly_requests_remaining))
      `).run(selection.provider, selection.fingerprint, quota.limit, quota.remaining, quota.resetsAt ?? null, observed);
      if (write.changes) this.associateKeyRef(selection.provider, selection.key, selection.keyRef, observed);
    });
  }

  /**
   * Store what a provider's billing API says is left on a key. An empty key
   * sinks to the back of the pool at once; an exhausted key that has credit
   * again (recharged, or a new billing period) is healthy again. Cool-downs
   * and auth failures are left alone: a balance says nothing about them.
   * When `remaining` is undefined, any previously cached reading is preserved.
   */
  recordQuota(
    provider: string,
    key: string,
    remaining: number | undefined,
    options: boolean | RecordQuotaOptions = true,
  ): void {
    if (this.closed || isUnresolvedSecretRef(key)) return;
    const opts: RecordQuotaOptions = typeof options === "boolean" ? { exhaustOnZero: options } : options;
    const exhaustOnZero = opts.exhaustOnZero ?? true;
    const preserveStatusOnPositive = opts.preserveStatusOnPositive ?? false;
    const unit = opts.unit ?? null;
    if (remaining === undefined) {
      this.associateKeyRef(provider, key, opts.keyRef, opts.readStartedAt);
      if (unit) {
        const fp = keyFingerprint(key);
        this.statement("UPDATE key_state SET quota_unit = ? WHERE provider = ? AND fp = ? AND quota_unit IS NULL")
          .run(unit, provider, fp);
      }
      return;
    }
    const now = Date.now();
    const checkedAt = opts.readStartedAt !== undefined && Math.floor(opts.readStartedAt) <= now ? opts.readStartedAt : now;
    const fp = keyFingerprint(key);
    this.state.withImmediateTransaction(() => {
      const write = this.statement(`
        INSERT INTO key_state(provider, fp, quota_remaining, quota_checked_at, quota_unit, quota_plan_limit, quota_resets_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider, fp) DO UPDATE SET
          quota_remaining = excluded.quota_remaining,
          quota_checked_at = excluded.quota_checked_at,
          quota_unit = COALESCE(excluded.quota_unit, key_state.quota_unit),
          quota_plan_limit = excluded.quota_plan_limit, quota_resets_at = excluded.quota_resets_at
        WHERE key_state.quota_checked_at IS NULL OR excluded.quota_checked_at >= key_state.quota_checked_at
      `).run(provider, fp, remaining, checkedAt, unit, opts.planLimit ?? null, opts.resetsAt ?? null);
      if (!write.changes) {
        return;
      }
      this.associateKeyRef(provider, key, opts.keyRef, checkedAt);
      if (remaining <= 0 && exhaustOnZero) {
        // Confirmed empty: bench for 6h and advance strikes >= 1 so a follow-up 402 does not shrink backoff to 30m.
        this.statement(`
          UPDATE key_state
          SET status = 'exhausted',
              cooldown_until = MAX(COALESCE(cooldown_until, 0), ?),
              probe_until = NULL,
              strikes = MAX(strikes, 1),
              health_version = health_version + 1,
              health_changed_at = ?,
              last_penalty_at = ?
          WHERE provider = ? AND fp = ? AND status IN ('healthy', 'exhausted')
            AND COALESCE(health_changed_at, 0) <= ? AND COALESCE(last_success_at, 0) <= ?
        `).run(now + 6 * HOUR, now, now, provider, fp, checkedAt, checkedAt);
      } else if (remaining > 0 && !preserveStatusOnPositive) {
        this.statement(`
          UPDATE key_state SET status = 'healthy', cooldown_until = NULL, probe_until = NULL, strikes = 0, probe_failures = 0,
            health_version = health_version + 1, health_changed_at = ?
          WHERE provider = ? AND fp = ? AND status = 'exhausted'
            AND COALESCE(health_changed_at, last_penalty_at, last_error_at, 0) <= ?
        `).run(now, provider, fp, checkedAt);
      }
    });
  }

  /**
   * Record a confirmed auth or balance fault returned by a provider's billing endpoint.
   * 401 disables the key and 402 marks it exhausted; other statuses record last_error only.
   */
  recordQuotaAuthError(provider: string, key: string, status: number, message: string, readStartedAt = Date.now(), keyRef?: string): void {
    if (this.closed || isUnresolvedSecretRef(key)) return;
    const now = Date.now();
    const fp = keyFingerprint(key);
    const trimmed = message.slice(0, 200);
    this.state.withImmediateTransaction(() => {
      const current = this.statement(`
        SELECT status, cooldown_until, strikes, COALESCE(last_penalty_at, last_error_at) AS penalty_at,
          MAX(COALESCE(quota_checked_at, 0), COALESCE(health_changed_at, 0), COALESCE(last_success_at, 0)) AS latest
        FROM key_state WHERE provider = ? AND fp = ?
      `).get(provider, fp) as { status: string; cooldown_until: number | null; strikes: number; penalty_at: number | null; latest: number } | undefined;
      if (current && current.latest > readStartedAt) {
        return;
      }
      const strikes = current?.penalty_at != null && now - current.penalty_at > STRIKE_DECAY_MS ? 0 : current?.strikes ?? 0;
      const penalty = status === 401 || status === 402 ? penaltyFor(status, strikes, undefined, status === 402) : undefined;
      if (penalty?.status === "exhausted" && current?.status === "disabled" && (current.cooldown_until ?? 0) > now) return;
      this.associateKeyRef(provider, key, keyRef, readStartedAt);
      const nextStatus = penalty ? penalty.status : (current?.status ?? "healthy");
      const nextCooldown = penalty
        ? Math.max(current?.cooldown_until ?? 0, now + penalty.cooldownMs)
        : (current?.cooldown_until ?? null);
      const nextStrikes = penalty ? Math.max(strikes + 1, 1) : strikes;
      this.statement(`
        INSERT INTO key_state(
          provider, fp, status, cooldown_until, probe_until, strikes, last_http_status, last_error, last_error_at, last_penalty_at,
          health_version, health_changed_at
        ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider, fp) DO UPDATE SET
          status = excluded.status,
          cooldown_until = excluded.cooldown_until,
          probe_until = CASE WHEN excluded.health_version = 1 THEN NULL ELSE key_state.probe_until END,
          health_version = key_state.health_version + excluded.health_version,
          health_changed_at = COALESCE(excluded.health_changed_at, key_state.health_changed_at),
          strikes = excluded.strikes,
          last_http_status = excluded.last_http_status,
          last_error = excluded.last_error,
          last_error_at = excluded.last_error_at,
          last_penalty_at = COALESCE(excluded.last_penalty_at, key_state.last_penalty_at)
      `).run(provider, fp, nextStatus, nextCooldown, nextStrikes, status, trimmed, now, penalty ? now : null, penalty ? 1 : 0, penalty ? now : null);
    });
  }

  /** Clear cool-downs, exhaustion, and strikes so keys are selectable immediately. Returns the number of keys cleared. */
  reset(provider: string, keys: string[], slot?: number): number {
    if (this.closed) return 0;
    const targets = slot === undefined ? keys : [keys[slot]].filter((key): key is string => Boolean(key));
    let cleared = 0;
    this.state.withImmediateTransaction(() => {
      for (const key of targets) {
        if (isUnresolvedSecretRef(key)) continue;
        const result = this.statement(`
          UPDATE key_state SET status = 'healthy', cooldown_until = NULL, probe_until = NULL, strikes = 0, probe_failures = 0,
            health_version = health_version + 1, health_changed_at = ?
          WHERE provider = ? AND fp = ? AND (status != 'healthy' OR cooldown_until IS NOT NULL OR probe_until IS NOT NULL OR strikes > 0)
        `).run(Date.now(), provider, keyFingerprint(key));
        cleared += Number(result.changes);
      }
    });
    return cleared;
  }

  status(provider: string, keys: string[]) {
    const cursor = this.statement("SELECT next_slot FROM provider_cursor WHERE provider = ?").get(provider) as
      | { next_slot: number }
      | undefined;
    const rows = this.statement(`
      SELECT fp, key_ref, status, cooldown_until, strikes, requests, successes, failures, tool_errors,
             last_http_status, last_latency_ms, last_used_at, last_error, last_error_at,
             quota_remaining, quota_checked_at, quota_unit, quota_plan_limit, quota_resets_at, monthly_requests_limit,
             monthly_requests_remaining, monthly_requests_reset_at, monthly_requests_checked_at
      FROM key_state WHERE provider = ?
    `).all(provider) as Array<Record<string, unknown> & { fp: string }>;
    const byFingerprint = indexHealth(rows);
    const now = Date.now();
    return {
      provider,
      keyCount: keys.length,
      nextSlot: (cursor?.next_slot ?? 0) % Math.max(keys.length, 1),
      keys: keys.map((key, slot) => {
        const unresolved = isUnresolvedSecretRef(key);
        const {
          fp: _fp,
          key_ref: _keyRef,
          quota_plan_limit: planLimit,
          quota_resets_at: resetsAt,
          quota_remaining: remaining,
          quota_checked_at: checkedAt,
          quota_unit: quotaUnit,
          monthly_requests_limit: requestLimit,
          monthly_requests_remaining: requestsRemaining,
          monthly_requests_reset_at: requestsResetAt,
          monthly_requests_checked_at: requestsCheckedAt,
          cooldown_until: cooldownUntil,
          strikes: rawStrikes,
          ...row
        } = byFingerprint.get(unresolved ? key.trim() : keyFingerprint(key)) ?? {} as Record<string, unknown>;
        const coolingDown = typeof cooldownUntil === "number" && cooldownUntil > now;
        // Exhaustion outlives its window: the key stays at the back until a call succeeds or it is reset.
        const shown = coolingDown || row.status === "exhausted" ? row.status : "healthy";
        const isHealthy = shown === "healthy";
        return {
          slot,
          masked: maskKey(key),
          status: {
            requests: 0, successes: 0, failures: 0, tool_errors: 0,
            ...row,
            status: shown,
            ...(!isHealthy && typeof cooldownUntil === "number" && coolingDown ? { cooldown_until: cooldownUntil } : {}),
            ...(!isHealthy && typeof rawStrikes === "number" && rawStrikes > 0 ? { strikes: rawStrikes } : {}),
            ...(coolingDown ? { recovers_in: formatDuration(Number(cooldownUntil) - now) } : {}),
            // Last balance read by `search-toolkit quota`, and how long ago.
            ...(typeof checkedAt === "number"
              ? {
                  quota_remaining: remaining ?? null,
                  quota_checked: `${formatDuration(Math.max(0, now - checkedAt))} ago`,
                  quota_checked_at: checkedAt,
                  ...(typeof planLimit === "number" ? { quota_plan_limit: planLimit } : {}),
                  ...(typeof resetsAt === "number" ? { quota_resets_at: resetsAt } : {}),
                  ...(typeof quotaUnit === "string" ? { quota_unit: quotaUnit } : {}),
                  ...(shown === "exhausted" && typeof row.last_error_at === "number" && row.last_error_at > checkedAt
                    ? { quota_stale: true } : {}),
                }
              : {}),
            ...(typeof requestLimit === "number" && typeof requestsCheckedAt === "number"
              ? { monthlyRequests: {
                limit: requestLimit || null,
                remaining: requestsRemaining ?? null,
                checkedAt: requestsCheckedAt,
                ...(typeof requestsResetAt === "number" ? { resetsAt: requestsResetAt } : {}),
              } }
              : {}),
          } as Record<string, unknown>,
        };
      }),
    };
  }

  private healthByFingerprint(provider: string): Map<string, StateRow> {
    const rows = this.statement(
      "SELECT fp, key_ref, status, cooldown_until, probe_until, health_version, strikes FROM key_state WHERE provider = ?",
    ).all(provider) as unknown as StateRow[];
    return indexHealth(rows);
  }
}

function indexHealth<T extends { fp: string; key_ref?: unknown }>(rows: T[]): Map<string, T> {
  const index = new Map<string, T>();
  for (const row of rows) {
    index.set(row.fp, row);
    if (typeof row.key_ref === "string") index.set(row.key_ref, row);
  }
  return index;
}

function evaluateSlotState(item: StateRow | undefined, now: number, allowExhausted = false): { state: SlotState; until?: number } {
  if (!item) return { state: "healthy" };
  if (allowExhausted && item.status === "exhausted") return { state: "healthy" };
  if (item.cooldown_until !== null && item.cooldown_until > now) return { state: "benched", until: item.cooldown_until };
  if (item.probe_until !== null && item.probe_until > now) return { state: "benched", until: item.probe_until };
  return { state: item.status === "exhausted" ? "sunk" : "healthy" };
}

/** Keep same-millisecond reads ordered without advancing to a future wall-clock millisecond. */
let lastObservation = 0;
export function observationTime(): number {
  const now = Date.now();
  lastObservation = Math.floor(lastObservation) === now ? Math.min(now + 0.999, lastObservation + 0.001) : now;
  return lastObservation;
}

export function chooseSlot(
  states: readonly { state: SlotState }[], allowed: readonly number[], cursor: number, opts: SelectOptions,
): number | undefined {
  const drain = opts.strategy === "drain";
  const distance = (index: number) => drain ? index : (index - cursor + states.length) % states.length;
  const ordered = [...allowed].sort((a, b) => distance(a) - distance(b));
  const sunk = (index: number) => opts.idempotent !== false && states[index]?.state === "sunk"
    && (!drain || opts.keyMeta?.[index]?.renewable !== false);
  return ordered.find((index) => states[index]?.state === "healthy" || (drain && sunk(index)))
    ?? ordered.find(sunk);
}

export function formatDuration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / MINUTE));
  if (minutes < 120) return `${minutes}m`;
  return `${Math.round(minutes / 60)}h`;
}
