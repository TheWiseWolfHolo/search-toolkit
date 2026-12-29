import { keyFingerprint, type RotationStore } from "./rotation.js";
import { isUnresolvedSecretRef } from "./secrets.js";
import type { AutoCapability, QuotaUnit } from "./types.js";
import type { RoutedCandidate, RoutingContext } from "./routing-runner.js";

const DAY = 86_400_000;
const initialized = new WeakSet<RotationStore>();

export type AllowanceUnit = QuotaUnit | "requests";

/** Minimum remaining allowance eligible for end-of-cycle promotion, scaled by unit. */
function minRemainingForUnit(unit: string): number {
  if (unit === "USD") return 0.05;
  if (unit === "CNY") return 0.35;
  return 5;
}

// Remaining included credits only. Wallet top-ups, PAYGO headroom and promotional prices
// cannot substitute for an observed recurring allowance.
function database(rotation: RotationStore) {
  const db = rotation.database();
  if (!initialized.has(rotation)) {
    db.exec(`CREATE TABLE IF NOT EXISTS plan_allowance (
      provider TEXT NOT NULL, fp TEXT NOT NULL, remaining REAL NOT NULL, capacity REAL NOT NULL,
      observed INTEGER NOT NULL, renews INTEGER, unit TEXT NOT NULL DEFAULT 'credits', PRIMARY KEY(provider,fp)
    )`);
    const columns = db.prepare("PRAGMA table_info(plan_allowance)").all() as Array<{ name: string }>;
    if (!columns.some((col) => col.name === "unit")) {
      try {
        db.exec("ALTER TABLE plan_allowance ADD COLUMN unit TEXT NOT NULL DEFAULT 'credits'");
      } catch (error) {
        if (!/duplicate column/i.test(error instanceof Error ? error.message : String(error))) throw error;
      }
    }
    initialized.add(rotation);
  }
  return db;
}

export function recordIncludedCredits(
  rotation: RotationStore,
  provider: string,
  key: string,
  remaining: number,
  capacity: number,
  observed: number,
  renews?: number,
  unit: AllowanceUnit = "credits",
): void {
  if (!Number.isFinite(capacity) || capacity <= 0 || !Number.isFinite(remaining) || remaining < 0) return;
  database(rotation).prepare(`INSERT INTO plan_allowance(provider,fp,remaining,capacity,observed,renews,unit)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(provider,fp) DO UPDATE SET
      remaining=excluded.remaining,capacity=excluded.capacity,observed=excluded.observed,
      renews=COALESCE(excluded.renews, plan_allowance.renews),unit=excluded.unit
      WHERE excluded.observed >= plan_allowance.observed`)
    .run(
      provider,
      keyFingerprint(key),
      Math.min(remaining, capacity),
      capacity,
      observed,
      renews && Number.isFinite(renews) ? renews : null,
      unit,
    );
}

function pressure(entry: RoutedCandidate, ctx: RoutingContext, now: number): number {
  const name = entry.binding.provider;
  const config = ctx.config.providers[name];
  if (!config?.keys.length) return 0;
  const status = ctx.rotation.status(name, config.keys);
  const db = database(ctx.rotation);
  const snapshot = db.prepare("SELECT * FROM plan_allowance WHERE provider=? AND fp=?");
  const eligible = entry.slots;
  const healthy = status.keys.filter(({ slot, status }) => status.status === "healthy" && (!eligible || eligible.includes(slot)));
  const next = config.strategy === "drain" ? healthy[0] : healthy.find((s) => s.slot >= status.nextSlot) ?? healthy[0];
  if (!next) return 0;
  const nextKey = config.keys[next.slot];
  if (!nextKey || isUnresolvedSecretRef(nextKey)) return 0;
  if (config.strategy === "drain" && ctx.rotation.slotStates(name, config.keys)[next.slot]?.state !== "healthy") return 0;
  const header = next.status.monthlyRequests as { remaining?: number; limit?: number; resetsAt?: number; checkedAt?: number } | undefined;
  const plan = snapshot.get(name, keyFingerprint(nextKey)) as
    | { observed?: number; capacity?: number; remaining?: number; renews?: number | null; unit?: string | null }
    | undefined;
  const observed = Number(plan?.observed ?? header?.checkedAt);
  const capacity = Number(plan?.capacity ?? header?.limit);
  const left = Number(plan?.remaining ?? header?.remaining);
  const resets = Number(plan?.renews ?? header?.resetsAt);
  const unit = plan ? (plan.unit ?? "credits") : "requests";
  if (!(capacity > 0 && left > 0 && observed <= now && now - observed <= DAY) || next.status.quota_stale) return 0;
  if (Number.isFinite(resets) && resets <= now) return 0;
  const portion = Math.min(left / capacity, 1);
  // Favour abundant plans throughout the cycle, and smaller remaining pools near expiry.
  if (portion >= 0.5) return portion;
  if (!(resets > now) || left < minRemainingForUnit(unit)) return 0;
  const days = (resets - now) / DAY;
  return days <= 5 && portion > days / 30 ? portion + 1 - days / 5 : 0;
}

export function prioritizeRenewable(
  ready: RoutedCandidate[], ctx: RoutingContext, capability: AutoCapability,
): RoutedCandidate[] {
  if (ready.length < 2 || capability === "images") return ready;
  const first = ready[0]?.candidate.name === "direct_markdown_fetch" ? 1 : 0;
  const now = Date.now();
  let chosen = first;
  let weight = 0;
  for (const [i, entry] of ready.entries()) {
    if (i < first || !entry.candidate.peer) continue;
    const score = pressure(entry, ctx, now);
    if (score > weight) { chosen = i; weight = score; }
  }
  if (chosen === first) return ready;
  const out = ready.slice();
  const item = out.splice(chosen, 1)[0]!;
  out.splice(first, 0, { ...item, candidate: { ...item.candidate, promotedByAllowance: true } });
  return out;
}
