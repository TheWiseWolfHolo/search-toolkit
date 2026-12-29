import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isUnresolvedSecretRef } from "./secrets.js";
import type { AutoCapability, KeySelection, KeyStrategy, MonthlyRequestQuota, QuotaUnit } from "./types.js";

export type { QuotaUnit } from "./types.js";

export interface BillingAccountRecord {
  provider: string;
  account: string;
  reading: string;
  checked_at: number;
}

const SCHEMA_VERSION = 2;
const STATE_SCHEMA_VERSION = 4;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const HEALTH_STEP = 0.4;
const HEALTH_HALF_LIFE_MS = 15 * MINUTE;
/** Strikes decay after a quiet 24h window so an isolated fault days later starts fresh. */
const STRIKE_DECAY_MS = 24 * HOUR;
/** Half-open single-canary probe lease so concurrent callers do not stampede a recovering key. */
const PROBE_LEASE_MS = 30_000;
const LATENCY_WINDOW_MS = 30 * MINUTE;
const fingerprints = new Map<string, string>();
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
  const trimmed = key.trim();
  const cached = fingerprints.get(trimmed);
  if (cached !== undefined) return cached;
  const value = createHash("sha256").update(trimmed).digest("hex").slice(0, 16);
  if (fingerprints.size >= 1_024) fingerprints.clear();
  fingerprints.set(trimmed, value);
  return value;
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
}

export interface RecordQuotaOptions {
  exhaustOnZero?: boolean;
  /** Keep existing exhausted status even when remaining > 0 (e.g. separate daily free cap). */
  preserveStatusOnPositive?: boolean;
  unit?: QuotaUnit;
  readStartedAt?: number;
}

/** healthy: selectable now. sunk: exhausted, window over, tried only as a last resort. benched: still inside its window. */
export type SlotState = "healthy" | "sunk" | "benched";

interface StateRow {
  fp: string;
  status: string;
  cooldown_until: number | null;
  probe_until: number | null;
  health_version: number;
  strikes: number;
}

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
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, Statement>();
  private closed = false;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;
    `);
    const version = this.db.prepare("PRAGMA user_version");
    const currentVersion = () => (version.get() as { user_version: number }).user_version;
    if (currentVersion() >= STATE_SCHEMA_VERSION) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (currentVersion() < STATE_SCHEMA_VERSION) this.migrateSchema();
      this.db.exec("COMMIT");
    } catch (error) {
      this.rollback();
      this.db.close();
      throw error;
    }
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
      PRAGMA user_version = ${STATE_SCHEMA_VERSION};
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
          "SELECT provider, account, reading, checked_at FROM billing_account WHERE provider = ?",
        ).all(provider) as unknown as BillingAccountRecord[];
      }
      return this.statement(
        "SELECT provider, account, reading, checked_at FROM billing_account",
      ).all() as unknown as BillingAccountRecord[];
    } catch {
      return [];
    }
  }

  /** Persist one account-level billing snapshot cleanly (advisory; ignores busy/read-only DB failures). */
  saveBillingAccount(provider: string, account: string, reading: string, checkedAt = Date.now()): void {
    if (this.closed) return;
    try {
      this.statement(`
        INSERT INTO billing_account(provider, account, reading, checked_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(provider, account) DO UPDATE SET reading = excluded.reading, checked_at = excluded.checked_at
        WHERE excluded.checked_at >= billing_account.checked_at
      `).run(provider, account, reading, checkedAt);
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
    const key = capability ? `${provider}:${capability}` : provider;
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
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
          latency_updated_at = COALESCE(excluded.latency_updated_at, provider_health.latency_updated_at)
      `).run(key, next, now, nextCooldown, latency, hasSample ? now : null);
      this.db.exec("COMMIT");
    } catch (error) {
      this.rollback();
      throw error;
    }
  }

  private providerHealthRow(key: string): ProviderHealthRow | undefined {
    return this.statement("SELECT provider, failure_score, updated_at, cooldown_until, latency_ms, latency_updated_at FROM provider_health WHERE provider = ?")
      .get(key) as ProviderHealthRow | undefined;
  }

  /** Record a latency sample without affecting the failure score or cooldown. */
  recordProviderLatency(provider: string, latencyMs: number, capability?: AutoCapability, options?: { floorExisting?: boolean }): void {
    if (!Number.isFinite(latencyMs) || latencyMs < 0) return;
    const key = capability ? `${provider}:${capability}` : provider;
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.providerHealthRow(key) ?? (capability ? this.providerHealthRow(provider) : undefined);
      const latency = sampleLatency(existing, latencyMs, now, options?.floorExisting);
      this.statement(`
        INSERT INTO provider_health(provider, failure_score, updated_at, latency_ms, latency_updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(provider) DO UPDATE SET latency_ms = excluded.latency_ms, latency_updated_at = excluded.latency_updated_at
      `).run(key, existing?.failure_score ?? 0, existing?.updated_at ?? now, latency, now);
      this.db.exec("COMMIT");
    } catch (error) {
      this.rollback();
      throw error;
    }
  }

  providerHealthSnapshot(capability?: AutoCapability, now = Date.now()): {
    failureScores: Map<string, number>;
    cooldowns: Map<string, number>;
    latencies: Map<string, number>;
  } {
    const rows = this.statement(`
      SELECT provider, failure_score, updated_at, cooldown_until,
        CASE WHEN COALESCE(latency_updated_at, updated_at) >= ? THEN latency_ms END AS latency_ms
      FROM provider_health
    `).all(now - LATENCY_WINDOW_MS) as Array<Omit<ProviderHealthRow, "latency_updated_at">>;
    return {
      failureScores: mergeHealth(rows, capability, (row) => this.decayedScore(row, now)),
      cooldowns: mergeHealth(rows, capability, (row) => row.cooldown_until !== null && row.cooldown_until > now ? row.cooldown_until : null, false),
      latencies: mergeHealth(rows, capability, (row) => row.latency_ms),
    };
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

  private rollback(): void {
    try {
      this.db.exec("ROLLBACK");
    } catch {
      // Transaction was never started or already rolled back.
    }
  }

  private decayedScore(row: { failure_score: number; updated_at: number } | undefined, now: number): number {
    if (!row) return 0;
    return row.failure_score * 0.5 ** (Math.max(0, now - row.updated_at) / HEALTH_HALF_LIFE_MS);
  }

  /** Columns added after a state file was first created. Older processes keep working: they name their columns. */
  private addColumn(name: string, type: string, table = "key_state"): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (columns.some((column) => column.name === name)) return;
    try {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    } catch (error) {
      // Another process starting at the same moment may have added it first.
      if (!/duplicate column/i.test(error instanceof Error ? error.message : String(error))) throw error;
    }
  }

  private statement(sql: string): Statement {
    let prepared = this.statements.get(sql);
    if (!prepared) {
      prepared = this.db.prepare(sql);
      this.statements.set(sql, prepared);
    }
    return prepared;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  /**
   * One-time import of the slot-indexed v1 `key_health` table. Rows are mapped
   * through the current key order, which is the only meaning they ever had.
   * The legacy table is left untouched so older processes that are still
   * running keep working until they restart.
   */
  adoptLegacyState(keysByProvider: Record<string, string[]>): void {
    const alreadyDone = this.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string } | undefined;
    if (Number(alreadyDone?.value ?? 0) >= SCHEMA_VERSION) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const done = this.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string } | undefined;
      if (Number(done?.value ?? 0) >= SCHEMA_VERSION) {
        this.db.exec("COMMIT");
        return;
      }
      const legacy = this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'key_health'").get();
      if (legacy) {
        const rows = this.db.prepare(`
          SELECT provider, slot, status, requests, successes, failures,
                 last_http_status, last_latency_ms, last_used_at
          FROM key_health
        `).all() as Array<{
          provider: string; slot: number; status: string; requests: number; successes: number;
          failures: number; last_http_status: number | null; last_latency_ms: number | null; last_used_at: number | null;
        }>;
        const insert = this.db.prepare(`
          INSERT OR IGNORE INTO key_state(
            provider, fp, status, cooldown_until, strikes, requests, successes, failures,
            last_http_status, last_latency_ms, last_used_at
          ) VALUES (?, ?, 'healthy', NULL, 0, ?, ?, ?, ?, ?, ?)
        `);
        for (const row of rows) {
          const key = keysByProvider[row.provider]?.[row.slot];
          if (!key || isUnresolvedSecretRef(key)) continue;
          // v1 permanently disabled keys on any 401/403, including misattributed ones.
          // Start them healthy; a real fault earns a fresh, recoverable cool-down.
          insert.run(
            row.provider, keyFingerprint(key), row.requests, row.successes, row.failures,
            row.last_http_status, row.last_latency_ms, row.last_used_at,
          );
        }
      }
      this.db.prepare("INSERT INTO meta(key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(String(SCHEMA_VERSION));
      this.db.exec("COMMIT");
    } catch (error) {
      this.rollback();
      throw error;
    }
  }

  select(provider: string, keys: string[], options: boolean | SelectOptions = {}): KeySelection {
    if (keys.length === 0) throw new Error(`${provider} has no API keys`);
    const opts: SelectOptions = typeof options === "boolean" ? { strict: options } : options;
    const strategy = opts.strategy ?? "round_robin";
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.statement("SELECT next_slot FROM provider_cursor WHERE provider = ?").get(provider) as
        | { next_slot: number }
        | undefined;
      const cursor = (row?.next_slot ?? 0) % keys.length;
      let slot: number;
      let chosenFp: string | undefined;
      let healthVersion: number | undefined;
      let probeUntil: number | undefined;
      if (opts.pin !== undefined) {
        if (!keys[opts.pin]) throw new Error(`${provider} key slot ${opts.pin} is missing`);
        slot = opts.pin;
      } else if (opts.strict) {
        slot = cursor;
      } else {
        const health = this.healthByFingerprint(provider);
        const fps = keys.map((key) => keyFingerprint(key));
        const allowExhausted = opts.allowExhausted === true;
        const states = fps.map((fp) => evaluateSlotState(health.get(fp), now, allowExhausted));
        const allowed = (opts.eligible ?? keys.map((_, index) => index))
          .filter((index) => index >= 0 && index < keys.length && !opts.exclude?.has(index));
        // drain walks the pool in configured order; the others start from the cursor.
        const distance = (index: number) => (index - cursor + keys.length) % keys.length;
        const ordered = strategy === "drain"
          ? [...allowed].sort((a, b) => a - b)
          : [...allowed].sort((a, b) => distance(a) - distance(b));
        // An exhausted key past its window waits behind every healthy key, except under drain:
        // there the order is the point (spend this key first), so it gets one try per window,
        // which is how a monthly allowance that has reset gets used again instead of a paid balance.
        const found = strategy === "drain"
          ? ordered.find((index) => states[index]?.state !== "benched")
          : ordered.find((index) => states[index]?.state === "healthy")
            ?? ordered.find((index) => states[index]?.state === "sunk");
        if (found === undefined) {
          const soonest = Math.min(...allowed.map((index) => states[index]?.until ?? Infinity));
          const wait = Number.isFinite(soonest) ? ` (next recovery in ${formatDuration(soonest - now)})` : "";
          const scope = opts.eligible && opts.eligible.length < keys.length ? " for this tool" : "";
          throw new Error(`${provider} has no healthy key slots available${scope}${wait}`);
        }
        slot = found;
        chosenFp = fps[slot];
        // Half-open canary lease: when a recovering/sunk key is chosen and backup slots exist,
        // hold a brief probe lease so concurrent callers use backup slots instead of stampeding.
        // Skip lease when a $0 promo call intentionally runs on an exhausted key.
        const existing = chosenFp ? health.get(chosenFp) : undefined;
        healthVersion = existing?.health_version ?? 0;
        const isRecovering = existing !== undefined
          && !(allowExhausted && existing.status === "exhausted")
          && (existing.status === "exhausted" || (existing.status !== "healthy" && existing.cooldown_until !== null && existing.cooldown_until <= now));
        if (isRecovering && chosenFp && allowed.some((index) => index !== slot && states[index]?.state !== "benched")) {
          probeUntil = now + PROBE_LEASE_MS;
          this.statement("UPDATE key_state SET probe_until = ?, health_version = health_version + 1 WHERE provider = ? AND fp = ?")
            .run(probeUntil, provider, chosenFp);
          healthVersion += 1;
        }
      }
      // sticky keeps pointing at the key in use; round_robin moves past it; drain never moves.
      // A call limited to some slots, or pinned to one, leaves the shared cursor untouched.
      const restricted = opts.pin !== undefined || (opts.eligible !== undefined && opts.eligible.length < keys.length);
      const next = strategy === "drain" || restricted ? undefined : strategy === "sticky" ? slot : (slot + 1) % keys.length;
      if (next !== undefined) {
        this.statement(`
          INSERT INTO provider_cursor(provider, next_slot) VALUES (?, ?)
          ON CONFLICT(provider) DO UPDATE SET next_slot = excluded.next_slot
        `).run(provider, next);
      }
      const key = keys[slot];
      if (!key) throw new Error(`${provider} key slot ${slot} is missing`);
      const fingerprint = chosenFp ?? keyFingerprint(key);
      if (healthVersion === undefined) {
        const row = this.statement("SELECT health_version FROM key_state WHERE provider = ? AND fp = ?")
          .get(provider, fingerprint) as { health_version: number } | undefined;
        healthVersion = row?.health_version ?? 0;
      }
      this.db.exec("COMMIT");
      return { provider, slot, key, masked: maskKey(key), fingerprint, healthVersion, ...(probeUntil !== undefined ? { probeUntil } : {}) };
    } catch (error) {
      this.rollback();
      throw error;
    }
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
      isUnresolvedSecretRef(key) ? undefined : health.get(keyFingerprint(key)),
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

  record(
    selection: KeySelection,
    result: {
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
    },
  ): void {
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.statement("SELECT status, cooldown_until, probe_until, health_version, strikes, COALESCE(last_penalty_at, last_error_at) AS penalty_at FROM key_state WHERE provider = ? AND fp = ?")
        .get(selection.provider, selection.fingerprint) as {
          status: string; cooldown_until: number | null; probe_until: number | null; health_version: number; strikes: number; penalty_at: number | null;
        } | undefined;
      const failureDelta = result.ok || result.nonKeyError ? 0 : 1;
      const version = current?.health_version ?? 0;
      if (selection.healthVersion !== undefined && selection.healthVersion !== version) {
        // A concurrent penalty, reset or newer canary owns health. Count this request only.
        this.statement(`
          UPDATE key_state SET requests = requests + 1, successes = successes + ?,
            failures = failures + ?, tool_errors = tool_errors + ?
          WHERE provider = ? AND fp = ?
        `).run(result.ok ? 1 : 0, failureDelta, result.toolError ? 1 : 0, selection.provider, selection.fingerprint);
        this.db.exec("COMMIT");
        return;
      }
      const rawStrikes = current?.strikes ?? 0;
      const strikes = current?.penalty_at != null && now - current.penalty_at > STRIKE_DECAY_MS ? 0 : rawStrikes;
      const keepExhausted = result.ok && result.preserveExhausted === true && current?.status === "exhausted";
      const skipPenalty = result.ok || result.planLimit || result.nonKeyError || result.toolError;
      const penalty = skipPenalty
        ? undefined
        : penaltyFor(result.httpStatus, strikes, result.retryAfterMs, result.exhausted === true);
      const nextStatus = keepExhausted ? "exhausted" : result.ok ? "healthy" : penalty ? penalty.status : (current?.status ?? "healthy");
      const nextCooldown = keepExhausted ? (current?.cooldown_until ?? null) : result.ok ? null : penalty ? now + penalty.cooldownMs : (current?.cooldown_until ?? null);
      const nextStrikes = result.nonKeyError ? rawStrikes : keepExhausted ? strikes : result.ok ? 0 : penalty ? strikes + 1 : strikes;
      const healthChanged = penalty !== undefined || nextStatus !== (current?.status ?? "healthy");
      const ownsLease = selection.probeUntil !== undefined && current?.probe_until === selection.probeUntil;
      this.statement(`
        INSERT INTO key_state(
          provider, fp, status, cooldown_until, probe_until, strikes, requests, successes, failures, tool_errors,
          last_http_status, last_latency_ms, last_used_at, last_error, last_error_at, last_penalty_at, health_version, health_changed_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider, fp) DO UPDATE SET
          status = excluded.status,
          cooldown_until = excluded.cooldown_until,
          probe_until = excluded.probe_until,
          health_version = excluded.health_version,
          health_changed_at = COALESCE(excluded.health_changed_at, key_state.health_changed_at),
          strikes = excluded.strikes,
          requests = key_state.requests + 1,
          successes = key_state.successes + excluded.successes,
          failures = key_state.failures + excluded.failures,
          tool_errors = key_state.tool_errors + excluded.tool_errors,
          last_http_status = excluded.last_http_status,
          last_latency_ms = excluded.last_latency_ms,
          last_used_at = excluded.last_used_at,
          last_error = COALESCE(excluded.last_error, key_state.last_error),
          last_error_at = COALESCE(excluded.last_error_at, key_state.last_error_at),
          last_penalty_at = COALESCE(excluded.last_penalty_at, key_state.last_penalty_at)
      `).run(
        selection.provider,
        selection.fingerprint,
        nextStatus,
        nextCooldown,
        healthChanged || ownsLease ? null : current?.probe_until ?? null,
        nextStrikes,
        result.ok ? 1 : 0,
        failureDelta,
        result.toolError ? 1 : 0,
        result.httpStatus ?? null,
        result.latencyMs,
        now,
        result.error ? result.error.slice(0, 200) : null,
        result.error ? now : null,
        penalty ? now : null,
        version + Number(healthChanged || ownsLease),
        healthChanged ? now : null,
      );
      this.db.exec("COMMIT");
    } catch (error) {
      this.rollback();
      throw error;
    }
  }

  /** Healthy slots (not benched, not exhausted), in key order, without moving the cursor. */
  usableSlots(provider: string, keys: string[], eligible?: readonly number[]): number[] {
    return this.slotSummary(provider, keys, eligible).healthy;
  }

  recordMonthlyRequestQuota(selection: KeySelection, quota: MonthlyRequestQuota): void {
    this.statement(`
      INSERT INTO key_state(
        provider, fp, monthly_requests_limit, monthly_requests_remaining, monthly_requests_reset_at, monthly_requests_checked_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(provider, fp) DO UPDATE SET
        monthly_requests_limit = excluded.monthly_requests_limit,
        monthly_requests_remaining = excluded.monthly_requests_remaining,
        monthly_requests_reset_at = excluded.monthly_requests_reset_at,
        monthly_requests_checked_at = excluded.monthly_requests_checked_at
    `).run(selection.provider, selection.fingerprint, quota.limit, quota.remaining, quota.resetsAt ?? null, Date.now());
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
    const opts: RecordQuotaOptions = typeof options === "boolean" ? { exhaustOnZero: options } : options;
    const exhaustOnZero = opts.exhaustOnZero ?? true;
    const preserveStatusOnPositive = opts.preserveStatusOnPositive ?? false;
    const unit = opts.unit ?? null;
    if (remaining === undefined) {
      if (unit) {
        const fp = keyFingerprint(key);
        this.statement("UPDATE key_state SET quota_unit = ? WHERE provider = ? AND fp = ? AND quota_unit IS NULL")
          .run(unit, provider, fp);
      }
      return;
    }
    const now = Date.now();
    const checkedAt = opts.readStartedAt !== undefined ? Math.min(now, opts.readStartedAt) : now;
    const fp = keyFingerprint(key);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const write = this.statement(`
        INSERT INTO key_state(provider, fp, quota_remaining, quota_checked_at, quota_unit) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(provider, fp) DO UPDATE SET
          quota_remaining = excluded.quota_remaining,
          quota_checked_at = excluded.quota_checked_at,
          quota_unit = COALESCE(excluded.quota_unit, key_state.quota_unit)
        WHERE key_state.quota_checked_at IS NULL OR excluded.quota_checked_at >= key_state.quota_checked_at
      `).run(provider, fp, remaining, checkedAt, unit);
      if (!write.changes) {
        this.db.exec("COMMIT");
        return;
      }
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
            AND COALESCE(health_changed_at, 0) <= ?
        `).run(now + 6 * HOUR, now, now, provider, fp, checkedAt);
      } else if (remaining > 0 && !preserveStatusOnPositive) {
        this.statement(`
          UPDATE key_state SET status = 'healthy', cooldown_until = NULL, probe_until = NULL, strikes = 0,
            health_version = health_version + 1, health_changed_at = ?
          WHERE provider = ? AND fp = ? AND status = 'exhausted'
            AND COALESCE(health_changed_at, last_penalty_at, last_error_at, 0) <= ?
        `).run(now, provider, fp, checkedAt);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.rollback();
      throw error;
    }
  }

  /**
   * Record a confirmed auth or balance fault returned by a provider's billing endpoint.
   * 401 disables the key and 402 marks it exhausted; other statuses record last_error only.
   */
  recordQuotaAuthError(provider: string, key: string, status: number, message: string, readStartedAt = Date.now()): void {
    const now = Date.now();
    const fp = keyFingerprint(key);
    const trimmed = message.slice(0, 200);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.statement(`
        SELECT status, cooldown_until, strikes, COALESCE(last_penalty_at, last_error_at) AS penalty_at,
          MAX(COALESCE(quota_checked_at, 0), COALESCE(health_changed_at, 0)) AS latest
        FROM key_state WHERE provider = ? AND fp = ?
      `).get(provider, fp) as { status: string; cooldown_until: number | null; strikes: number; penalty_at: number | null; latest: number } | undefined;
      if (current && current.latest > readStartedAt) {
        this.db.exec("COMMIT");
        return;
      }
      const strikes = current?.penalty_at != null && now - current.penalty_at > STRIKE_DECAY_MS ? 0 : current?.strikes ?? 0;
      const penalty = status === 401 || status === 402 ? penaltyFor(status, strikes, undefined, status === 402) : undefined;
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
      this.db.exec("COMMIT");
    } catch (error) {
      this.rollback();
      throw error;
    }
  }

  /** Clear cool-downs, exhaustion, and strikes so keys are selectable immediately. Returns the number of keys cleared. */
  reset(provider: string, keys: string[], slot?: number): number {
    const targets = slot === undefined ? keys : [keys[slot]].filter((key): key is string => Boolean(key));
    let cleared = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const key of targets) {
        const result = this.statement(`
          UPDATE key_state SET status = 'healthy', cooldown_until = NULL, probe_until = NULL, strikes = 0,
            health_version = health_version + 1, health_changed_at = ?
          WHERE provider = ? AND fp = ? AND (status != 'healthy' OR cooldown_until IS NOT NULL OR probe_until IS NOT NULL OR strikes > 0)
        `).run(Date.now(), provider, keyFingerprint(key));
        cleared += Number(result.changes);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.rollback();
      throw error;
    }
    return cleared;
  }

  status(provider: string, keys: string[]) {
    const cursor = this.statement("SELECT next_slot FROM provider_cursor WHERE provider = ?").get(provider) as
      | { next_slot: number }
      | undefined;
    const rows = this.statement(`
      SELECT fp, status, cooldown_until, strikes, requests, successes, failures, tool_errors,
             last_http_status, last_latency_ms, last_used_at, last_error, last_error_at,
             quota_remaining, quota_checked_at, quota_unit, monthly_requests_limit,
             monthly_requests_remaining, monthly_requests_reset_at, monthly_requests_checked_at
      FROM key_state WHERE provider = ?
    `).all(provider) as Array<Record<string, unknown> & { fp: string }>;
    const byFingerprint = new Map(rows.map((item) => [item.fp, item]));
    const now = Date.now();
    return {
      provider,
      keyCount: keys.length,
      nextSlot: (cursor?.next_slot ?? 0) % Math.max(keys.length, 1),
      keys: keys.map((key, slot) => {
        const unresolved = isUnresolvedSecretRef(key);
        const {
          fp: _fp,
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
        } = (unresolved ? undefined : byFingerprint.get(keyFingerprint(key))) ?? {} as Record<string, unknown>;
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
      "SELECT fp, status, cooldown_until, probe_until, health_version, strikes FROM key_state WHERE provider = ?",
    ).all(provider) as unknown as StateRow[];
    return new Map(rows.map((item) => [item.fp, item]));
  }
}

function evaluateSlotState(item: StateRow | undefined, now: number, allowExhausted = false): { state: SlotState; until?: number } {
  if (!item) return { state: "healthy" };
  if (allowExhausted && item.status === "exhausted") return { state: "healthy" };
  if (item.cooldown_until !== null && item.cooldown_until > now) return { state: "benched", until: item.cooldown_until };
  if (item.probe_until !== null && item.probe_until > now) return { state: "benched", until: item.probe_until };
  return { state: item.status === "exhausted" ? "sunk" : "healthy" };
}

export function formatDuration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / MINUTE));
  if (minutes < 120) return `${minutes}m`;
  return `${Math.round(minutes / 60)}h`;
}
