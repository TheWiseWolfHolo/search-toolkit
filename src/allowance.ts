import { providerDefinitionFor } from "./providers/definitions.js";
import { chooseSlot, keyFingerprint, type RotationStore } from "./rotation.js";
import { isUnresolvedSecretRef } from "./secrets.js";
import type { AllowancePolicy, AutoCapability, QuotaUnit } from "./types.js";
import type { RoutedCandidate, RoutingContext } from "./routing-runner.js";

const DAY = 86_400_000;

export type AllowanceUnit = QuotaUnit | "requests";

/** Minimum remaining allowance eligible for end-of-cycle promotion, scaled by unit. */
function minRemainingForUnit(unit: string): number {
  if (unit === "USD") return 0.05;
  if (unit === "CNY") return 0.35;
  return 5;
}

// Remaining included credits only. Wallet top-ups, PAYGO headroom and promotional prices
// cannot substitute for an observed recurring allowance.
export function recordIncludedCredits(
  rotation: RotationStore,
  provider: string,
  key: string,
  remaining: number,
  capacity: number,
  observed: number,
  renews?: number,
  unit: AllowanceUnit = "credits",
  keyRef?: string,
): void {
  if (!Number.isFinite(capacity) || capacity <= 0 || !Number.isFinite(remaining) || remaining < 0) return;
  if (isUnresolvedSecretRef(key) || !Number.isFinite(observed)) return;
  rotation.stateDb().withImmediateTransaction((db) => {
    const fp = keyFingerprint(key);
    const write = db.prepare(`
      INSERT INTO plan_allowance(provider,fp,remaining,capacity,observed,renews,unit,key_ref)
      VALUES (?,?,?,?,?,?,?,(SELECT key_ref FROM key_state WHERE provider = ? AND fp = ?))
      ON CONFLICT(provider,fp) DO UPDATE SET
        remaining=excluded.remaining,capacity=excluded.capacity,observed=excluded.observed,
        renews=COALESCE(excluded.renews, plan_allowance.renews),unit=excluded.unit
      WHERE excluded.observed >= plan_allowance.observed
    `).run(provider, fp, Math.min(remaining, capacity), capacity, observed,
      renews && Number.isFinite(renews) ? renews : null, unit, provider, fp);
    if (write.changes) rotation.associateKeyRef(provider, key, keyRef, observed);
  });
}

interface AllowanceSnapshot {
  remaining: number | null;
  capacity: number;
  observed: number;
  renews: number | null;
  unit: string;
}

function pressure(entry: RoutedCandidate, ctx: RoutingContext, now: number, policy: AllowancePolicy) {
  const name = entry.binding.provider;
  const config = ctx.config.providers[name];
  if (!config?.keys.length) return;
  const db = ctx.rotation.database();
  const pool = providerDefinitionFor(name, config)?.pool;
  const strategy = pool?.forcedStrategy ?? config.strategy ?? pool?.defaultStrategy ?? "round_robin";
  const states = ctx.rotation.slotStates(name, config.keys);
  const rawCursor = strategy === "drain" ? 0 : Number(db.prepare("SELECT next_slot FROM provider_cursor WHERE provider=?").get(name)?.next_slot ?? 0);
  const cursor = ((rawCursor % config.keys.length) + config.keys.length) % config.keys.length;
  const slot = chooseSlot(states, entry.slots ?? config.keys.map((_, i) => i), cursor, { strategy, keyMeta: config.keyMeta });
  if (slot === undefined || states[slot]?.state !== "healthy" || config.keyMeta?.[slot]?.renewable === false) return;
  const key = config.keys[slot]!;
  const ref = isUnresolvedSecretRef(key);
  const lookup = ref ? "key_ref" : "fp";
  const id = ref ? key.trim() : keyFingerprint(key);
  // Compare intact snapshots. A recent zero also supersedes an older, positive reading.
  const snapshot = db.prepare(`
    SELECT * FROM (
      SELECT remaining, capacity, observed, renews, unit FROM plan_allowance WHERE provider=? AND ${lookup}=?
      UNION ALL
      SELECT monthly_requests_remaining, monthly_requests_limit, monthly_requests_checked_at, monthly_requests_reset_at, 'requests'
      FROM key_state WHERE provider=? AND ${lookup}=?
    ) WHERE capacity > 0 AND remaining IS NOT NULL AND observed BETWEEN ? AND ? AND (renews IS NULL OR renews > ?)
    ORDER BY observed DESC, remaining / CAST(capacity AS REAL) ASC LIMIT 1
  `).get(name, id, name, id, now - DAY, now + 0.999, now) as AllowanceSnapshot | undefined;
  if (!snapshot || snapshot.remaining === null || snapshot.remaining <= 0) return;
  const portion = Math.min(snapshot.remaining / snapshot.capacity, 1);
  if (policy === "aggressive") {
    const free = (config.keyMeta?.[slot]?.tier ?? config.defaultTier) === "free";
    if (!free) return;
    return { portion, weight: portion > 0.1 ? portion : 0, urgent: false };
  }
  const days = snapshot.renews === null ? Infinity : (snapshot.renews - now) / DAY;
  const urgent = days <= 5 && portion > days / 30 && snapshot.remaining >= minRemainingForUnit(snapshot.unit);
  return { portion, weight: urgent ? portion + 1 - days / 5 : portion >= 0.5 ? portion : 0, urgent };
}

type PeerEntry = RoutedCandidate & { candidate: { tierGroup?: string } };

export function prioritizeRenewable(
  ready: PeerEntry[], ctx: RoutingContext, capability: AutoCapability,
  options: { quality?: "balanced" | "max"; allowancePolicy?: AllowancePolicy } = {},
): RoutedCandidate[] {
  const routing = ctx.config.routing;
  const policy = options.allowancePolicy ?? routing?.allowancePolicy ?? (routing?.preset === "economy" ? "aggressive" : "balanced");
  if (ready.length < 2 || policy === "off" || capability === "images") return ready;
  const first = ready[0]?.candidate.name === "direct_markdown_fetch" ? 1 : 0;
  const leader = ready[first]?.candidate;
  if (!leader?.peer) return ready;
  // At maximum quality require explicit confirmation that these peers share a tier.
  if (options.quality === "max" && !leader.tierGroup) return ready;
  const now = Date.now();
  const initial = pressure(ready[first]!, ctx, now, policy);
  let chosen = first;
  let weight = initial?.weight ?? 0;
  for (let i = first + 1; i < ready.length; i++) {
    const entry = ready[i]!;
    if (!entry.candidate.peer || entry.candidate.tierGroup !== leader.tierGroup) break;
    const score = pressure(entry, ctx, now, policy);
    const passesDelta = (score?.urgent && !initial?.urgent)
      || (score !== undefined && score.portion - (initial?.portion ?? 0) >= 0.15 - Number.EPSILON);
    if (score && score.weight > weight && passesDelta) {
      chosen = i;
      weight = score.weight;
    }
  }
  if (chosen === first) return ready;
  const out = ready.slice();
  const item = out.splice(chosen, 1)[0]!;
  out.splice(first, 0, { ...item, candidate: { ...item.candidate, promotedByAllowance: true } });
  return out;
}
