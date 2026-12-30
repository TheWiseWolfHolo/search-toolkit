import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ResolvedRoutingPolicy } from "./config.js";
import type { ResultCache } from "./cache.js";
import { listPendingMonidRuns } from "./monid-run.js";
import { cleanError } from "./provenance.js";
import { slotTier } from "./keys.js";
import { providerDefinitionFor } from "./providers/definitions.js";
import { accountQuotaStatus, isLowBalance, quotaEndpointFor } from "./quota.js";
import { objectRecord } from "./rest/normalize.js";
import { formatDuration, type RotationStore } from "./rotation.js";
import type { CallToolOptions, ProviderConfig, ToolkitConfig, ToolkitProfile } from "./types.js";

export type SlotStatus = ReturnType<RotationStore["status"]>;

export interface StatusContext {
  config: ToolkitConfig;
  profile: ToolkitProfile;
  routingPolicy?: ResolvedRoutingPolicy;
  rotation: RotationStore;
  cache: ResultCache | undefined;
  warnings: readonly string[];
  pendingDiscovery?: string[];
  secretCooldownUntil?: (provider: string) => number | undefined;
  adapterContractDrifts?: Array<{ provider: string; tool: string; capability: string; until: number; error: string }>;
  listTools: (profile?: ToolkitProfile) => Tool[];
}

export function buildToolkitStatus(
  ctx: StatusContext,
  verbose = false,
  scope?: CallToolOptions,
): unknown {
  const activeProfile = scope?.profile ?? ctx.profile;
  const tools = ctx.listTools(activeProfile).filter((tool) => scope?.allowTool?.(tool) ?? true);
  const { failureScores, latencies, cooldowns } = ctx.rotation.providerHealthSnapshot();
  const isOwner = scope?.isOwner !== false;
  const secretCooldowns = Object.fromEntries(Object.keys(ctx.config.providers).flatMap((provider) => {
    const until = ctx.secretCooldownUntil?.(provider);
    return until ? [[provider, until]] : [];
  }));
  const db = ctx.rotation.database();
  return {
    version: 2,
    profile: activeProfile,
    ...(ctx.routingPolicy ? { routing: ctx.routingPolicy } : {}),
    verbose,
    providerCooldowns: Object.fromEntries(cooldowns),
    ...(isOwner ? {
      secretCooldowns,
      pendingDiscovery: ctx.pendingDiscovery ?? [],
      adapterContractDrifts: (ctx.adapterContractDrifts ?? []).map((entry) => ({ ...entry, error: cleanError(entry.error) })),
      planAllowances: db.prepare(`SELECT provider, remaining, capacity, observed, renews, unit
        FROM plan_allowance ORDER BY provider, observed DESC`).all(),
      monidRuns: { pending: listPendingMonidRuns(db).length },
    } : {}),
    providers: Object.entries(ctx.config.providers).map(([name, config]) => ({
      name,
      enabled: config.enabled,
      auto: config.auto,
      integration: config.integration.kind,
      ...((failureScores.get(name) ?? 0) >= 0.05 ? { recentFailure: Number((failureScores.get(name) ?? 0).toFixed(2)) } : {}),
      ...(latencies.has(name) ? { latencyMs: Math.round(latencies.get(name)!) } : {}),
      ...(config.strategy && config.strategy !== "round_robin" ? { strategy: config.strategy } : {}),
      rotation: poolStatus(ctx.rotation, name, config, verbose, isOwner),
      ...(isOwner && config.billingAccounts
        ? { billingAccounts: accountQuotaStatus(name, config, ctx.rotation).map((row) => ({
          ...row, ...(row.lastError ? { lastError: cleanError(row.lastError) } : {}),
          ...(row.error ? { error: cleanError(row.error) } : {}),
        })) }
        : {}),
    })),
    toolCount: tools.length,
    cache: ctx.cache ? { entries: ctx.cache.entries() } : { enabled: false },
    ...(verbose ? { tools: tools.map((tool) => tool.name) } : {}),
    warnings: isOwner ? ctx.warnings.map(cleanError) : [],
  };
}

export function poolStatus(
  rotationStore: RotationStore,
  provider: string,
  config: ProviderConfig,
  verbose: boolean,
  isOwner: boolean,
): unknown {
  const rotation = annotateSlots(provider, config, rotationStore.status(provider, config.keys), isOwner);
  return verbose ? rotation : compactRotation(rotation, provider, config);
}

/** Add each slot's plan, label, and account from the config; none are secret, and label/account stay owner-only. */
export function annotateSlots(provider: string, config: ProviderConfig, rotation: SlotStatus, isOwner: boolean): SlotStatus {
  const hideLegacyQuota = providerDefinitionFor(provider, config)?.quota?.hideLegacyQuotaColumns === true;
  return {
    ...rotation,
    keys: rotation.keys.map((key) => {
      const tier = slotTier(config, key.slot);
      const label = config.keyMeta?.[key.slot]?.label;
      const account = config.keyMeta?.[key.slot]?.account;
      const status = { ...key.status };
      if (status.last_error) status.last_error = cleanError(status.last_error);
      if (!isOwner) {
        delete status.last_error;
        for (const field of Object.keys(status)) if (field.startsWith("quota_") || field === "monthlyRequests") delete status[field];
      }
      // Older Brave builds stored a monthly request count in the balance columns.
      if (hideLegacyQuota) {
        for (const field of ["quota_remaining", "quota_checked", "quota_checked_at", "quota_unit", "quota_stale"]) delete status[field];
      }
      return {
        ...key,
        status,
        ...(tier ? { tier } : {}),
        ...(isOwner && label ? { label } : {}),
        ...(isOwner && account ? { account } : {}),
      };
    }),
  };
}

export function compactRotation(rotation: SlotStatus, provider?: string, config?: ProviderConfig): unknown {
  const counts = { healthy: 0, cooldown: 0, disabled: 0, exhausted: 0 };
  const unhealthySlots: Array<Record<string, unknown>> = [];
  const balances: Array<Record<string, unknown>> = [];
  const requestQuotas: Array<Record<string, unknown>> = [];
  const quotaEndpoint = provider ? quotaEndpointFor(provider, config) : undefined;
  for (const key of rotation.keys) {
    const details = key.status as Record<string, unknown>;
    if (typeof details.quota_remaining === "number") {
      const unit = typeof details.quota_unit === "string" ? details.quota_unit : undefined;
      const account = (key as { account?: string }).account;
      const lowBalance = quotaEndpoint?.exhaustOnZero === false && details.quota_remaining <= 0
        ? false
        : isLowBalance(details.quota_remaining, unit);
      balances.push({
        slot: key.slot,
        ...(account ? { account } : {}),
        remaining: details.quota_remaining,
        unit,
        checkedAt: details.quota_checked_at,
        ...(details.quota_stale === true ? { stale: true } : { lowBalance }),
      });
    }
    if (details.monthlyRequests) requestQuotas.push({ slot: key.slot, ...objectRecord(details.monthlyRequests) });
    const status = details.status === "cooldown" || details.status === "disabled" || details.status === "exhausted"
      ? details.status
      : "healthy";
    counts[status] += 1;
    if (status !== "healthy") {
      const { slot: _duplicateSlot, quota_checked_at: _ts, ...health } = details;
      const { tier, label } = key as { tier?: string; label?: string };
      unhealthySlots.push({ slot: key.slot, masked: key.masked, ...(tier ? { tier } : {}), ...(label ? { label } : {}), ...health });
    }
  }
  const singleBalance = rotation.keyCount === 1 && balances[0]?.stale !== true ? balances[0] : undefined;
  return {
    keyCount: rotation.keyCount,
    nextSlot: rotation.nextSlot,
    ...counts,
    ...(singleBalance ? {
      remaining: singleBalance.remaining,
      ...(singleBalance.unit ? { quotaUnit: singleBalance.unit } : {}),
      ...(typeof singleBalance.checkedAt === "number"
        ? { quotaChecked: `${formatDuration(Math.max(0, Date.now() - singleBalance.checkedAt))} ago` } : {}),
      ...(singleBalance.lowBalance === true ? { lowBalance: true } : {}),
    } : {}),
    ...(balances.length ? { balances } : {}),
    ...(requestQuotas.length ? { requestQuotas } : {}),
    unhealthySlots,
  };
}
