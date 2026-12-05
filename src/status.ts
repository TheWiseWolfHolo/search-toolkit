import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ResolvedRoutingPolicy } from "./config.js";
import type { ResultCache } from "./cache.js";
import { slotTier } from "./keys.js";
import { accountQuotaStatus, isLowBalance } from "./quota.js";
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
  listTools: (profile?: ToolkitProfile) => Tool[];
}

export function buildToolkitStatus(
  ctx: StatusContext,
  verbose = false,
  scope?: CallToolOptions,
): unknown {
  const activeProfile = scope?.profile ?? ctx.profile;
  const tools = ctx.listTools(activeProfile).filter((tool) => scope?.allowTool?.(tool) ?? true);
  const failureScores = ctx.rotation.providerFailureScores();
  const latencies = ctx.rotation.providerLatencies();
  const isOwner = scope?.isOwner !== false;
  return {
    version: 2,
    profile: activeProfile,
    ...(ctx.routingPolicy ? { routing: ctx.routingPolicy } : {}),
    verbose,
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
        ? { billingAccounts: accountQuotaStatus(name, config, ctx.rotation) }
        : {}),
    })),
    toolCount: tools.length,
    cache: ctx.cache ? { entries: ctx.cache.entries() } : { enabled: false },
    ...(verbose ? { tools: tools.map((tool) => tool.name) } : {}),
    warnings: isOwner ? ctx.warnings : [],
  };
}

export function poolStatus(
  rotationStore: RotationStore,
  provider: string,
  config: ProviderConfig,
  verbose: boolean,
  isOwner: boolean,
): unknown {
  const rotation = annotateSlots(config, rotationStore.status(provider, config.keys), isOwner);
  return verbose ? rotation : compactRotation(rotation);
}

/** Add each slot's plan and label from the config; neither is secret. */
export function annotateSlots(config: ProviderConfig, rotation: SlotStatus, isOwner: boolean): SlotStatus {
  return {
    ...rotation,
    keys: rotation.keys.map((key) => {
      const tier = slotTier(config, key.slot);
      const label = config.keyMeta?.[key.slot]?.label;
      const status = { ...key.status };
      if (!isOwner) delete status.last_error;
      // Older Brave builds stored a monthly request count in the balance columns.
      if (config.integration.kind === "rest" && config.integration.adapter === "brave") {
        for (const field of ["quota_remaining", "quota_checked", "quota_checked_at", "quota_unit", "quota_stale"]) delete status[field];
      }
      return { ...key, status, ...(tier ? { tier } : {}), ...(isOwner && label ? { label } : {}) };
    }),
  };
}

export function compactRotation(rotation: SlotStatus): unknown {
  const counts = { healthy: 0, cooldown: 0, disabled: 0, exhausted: 0 };
  const unhealthySlots: Array<Record<string, unknown>> = [];
  const balances: Array<Record<string, unknown>> = [];
  const requestQuotas: Array<Record<string, unknown>> = [];
  for (const key of rotation.keys) {
    const details = key.status as Record<string, unknown>;
    if (typeof details.quota_remaining === "number") {
      const unit = typeof details.quota_unit === "string" ? details.quota_unit : undefined;
      balances.push({
        slot: key.slot,
        remaining: details.quota_remaining,
        unit,
        checkedAt: details.quota_checked_at,
        ...(details.quota_stale === true ? { stale: true } : { lowBalance: isLowBalance(details.quota_remaining, unit) }),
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
