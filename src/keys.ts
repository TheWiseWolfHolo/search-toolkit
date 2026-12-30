import {
  abortError, CapabilityGateError, classifyFailure, InvalidRequestError, PlanLimitError, ProviderFaultError,
} from "./errors.js";
import { providerDefinitionFor } from "./providers/definitions.js";
import type { RotationStore } from "./rotation.js";
import type { KeySelection, KeyTier, ProviderConfig } from "./types.js";

const MAX_KEY_ATTEMPTS = 3;

export interface RotationCall {
  /** Upstream and exposed names of the tool being called; per-slot tool rules and paidTools match either. */
  tools: readonly string[];
  /** Run on exactly this slot, healthy or not, with no fallback (probes). */
  pin?: number;
  /** Permit selecting 402-exhausted slots while still blocking 401/403/429 benched slots ($0 promo tools). */
  allowExhausted?: boolean;
  /** Abort signal from caller cancellation; stops retries immediately without penalizing keys. */
  signal?: AbortSignal;
  idempotent?: boolean;
  /** Unknown MCP operation. Only an unambiguous pre-execution rejection can rotate. */
  rejectionOnly?: boolean;
}

/** A slot's tier: its own, else the provider default, else unknown. */
export function slotTier(config: ProviderConfig, slot: number): KeyTier | undefined {
  return config.keyMeta?.[slot]?.tier ?? config.defaultTier;
}

/**
 * Slots that may run this tool under the operator's annotations. Undefined
 * means every slot, which keeps a sticky pointer free to move.
 */
export function eligibleSlots(config: ProviderConfig, tools: readonly string[]): number[] | undefined {
  const paidOnly = tools.some((tool) => config.paidTools?.includes(tool));
  if (!paidOnly && !config.keyMeta?.some((meta) => meta.allowTools || meta.denyTools)) return undefined;
  const slots = config.keys.flatMap((_, slot) => {
    const meta = config.keyMeta?.[slot];
    if (meta?.allowTools && !tools.some((tool) => meta.allowTools?.includes(tool))) return [];
    if (meta?.denyTools && tools.some((tool) => meta.denyTools?.includes(tool))) return [];
    if (paidOnly && slotTier(config, slot) !== "paid") return [];
    return [slot];
  });
  return slots.length === config.keys.length ? undefined : slots;
}

/**
 * Run one provider call on the next healthy key the tool may use. A key fault
 * (401/402/403/429, or out of credit) moves on to up to two more distinct
 * keys. A transient fault (5xx, dropped connection) gets one more key, since
 * it is rarely the key's doing and automatic routes would rather try another
 * provider. A plan limit ("not allowed for free accounts") moves to a paid key
 * when the pool has one, and otherwise lets automatic routes try the next
 * provider. Timeouts, target page failures, request-shape errors, and
 * tool-level errors are returned untouched: another key would not change them.
 *
 * After a plan limit only keys not marked `free` are tried: a `paid` key, or
 * one whose plan is unknown (some providers, Octen among them, answer the same
 * key differently from call to call).
 */
export async function callWithRotation<T>(
  rotation: RotationStore,
  provider: string,
  config: ProviderConfig,
  call: RotationCall,
  attempt: (selection: KeySelection) => Promise<T>,
): Promise<T> {
  const keys = config.keys;
  if (call.signal?.aborted) throw abortError(call.signal.reason);
  const eligible = eligibleSlots(config, call.tools);
  if (eligible && eligible.length === 0) {
    throw new CapabilityGateError(`${provider} has no key slot allowed to call ${call.tools[0] ?? "this tool"}${
      call.tools.some((tool) => config.paidTools?.includes(tool)) ? " (paid tier required)" : ""}`);
  }
  // A diagnostic may probe a cooling slot, never a tool or tier outside its grants.
  if (call.pin !== undefined) {
    if (eligible && !eligible.includes(call.pin)) {
      throw new CapabilityGateError(`${provider} key slot ${call.pin} is not allowed to call ${call.tools[0] ?? "this tool"}`);
    }
    return attempt(attachAccount(rotation.select(provider, keys, { pin: call.pin }), config));
  }
  const def = providerDefinitionFor(provider, config);
  const strategy = def?.pool?.forcedStrategy ?? config.strategy ?? def?.pool?.defaultStrategy ?? "round_robin";
  const maxAttempts = Math.min(Math.max(eligible?.length ?? keys.length, 1), MAX_KEY_ATTEMPTS);
  const tried = new Set<number>();
  const exhaustedAccounts = new Set<string>();
  let notFree = false;
  let limitedRetries = 0;
  let lastError: unknown;
  for (let index = 0; index < maxAttempts; index += 1) {
    if (call.signal?.aborted) throw abortError(call.signal.reason);
    const baseEligible = eligible ?? keys.map((_, slot) => slot);
    const filtered = baseEligible.filter((slot) => {
      if (notFree && slotTier(config, slot) === "free") return false;
      const acct = config.keyMeta?.[slot]?.account;
      if (acct && exhaustedAccounts.has(acct)) return false;
      return true;
    });
    const allowed = notFree || exhaustedAccounts.size > 0 ? filtered : eligible;
    let selection: KeySelection;
    try {
      selection = attachAccount(rotation.select(provider, keys, {
        strategy,
        ...(allowed ? { eligible: allowed } : {}),
        ...(call.allowExhausted ? { allowExhausted: true } : {}),
        exclude: tried,
      }), config);
    } catch (selectError) {
      throw lastError ?? selectError;
    }
    tried.add(selection.slot);
    try {
      return await attempt(selection);
    } catch (error) {
      lastError = error;
      const failure = classifyFailure(error, call);
      if (failure.kind === "caller_abort" || error instanceof InvalidRequestError) {
        try {
          rotation.releaseProbeLease(selection);
        } catch {
          // The lease expires on its own if the state file is unavailable.
        }
        throw error;
      }
      // Workspace/organization-scoped 402/429 (e.g. Exa TEAM_BUDGET_EXCEEDED or Keenable org QPS):
      // skip sibling slots in the same account and try a key from a DIFFERENT configured account if one exists.
      const workspaceCrossAccount = error instanceof ProviderFaultError
        && !error.stopProviderFailover
        && error.scope === "workspace"
        && (error.status === 402 || error.status === 429)
        && Boolean(selection.account)
        && baseEligible.some((slot) => {
          if (tried.has(slot)) return false;
          const acct = config.keyMeta?.[slot]?.account;
          return acct !== selection.account && (!acct || !exhaustedAccounts.has(acct));
        });
      if (workspaceCrossAccount && selection.account) {
        exhaustedAccounts.add(selection.account);
        if (index + 1 >= maxAttempts) throw error;
        continue;
      }
      // An unclassified adapter failure cannot prove a strict gateway rejected the run.
      if (!failure.retryNextKey || (def?.pool?.retryOnlyStructuredKeyFaults && !(error instanceof ProviderFaultError))) {
        throw error;
      }
      // Only skip sibling slots in the same account when the fault is account-scoped
      // (never skip siblings for an explicit single-key fault like Exa API_KEY_BUDGET_EXCEEDED).
      const isAccountScoped = (error instanceof ProviderFaultError && error.accountScoped === true)
        || (!(error instanceof ProviderFaultError) && def?.quota?.accountScopedBalance === true);
      if (failure.kind === "quota_exhausted" && selection.account && isAccountScoped) {
        exhaustedAccounts.add(selection.account);
      }
      if (failure.kind === "plan_limit") {
        const planError = error instanceof PlanLimitError ? error : new PlanLimitError(error);
        // Only a key not known to be on the free plan can do better; with none left, let the route move on.
        const candidateLeft = keys.some((_, slot) => !tried.has(slot) && slotTier(config, slot) !== "free"
          && (!eligible || eligible.includes(slot)));
        if (!candidateLeft || index + 1 >= maxAttempts) throw planError;
        lastError = planError;
        notFree = true;
        continue;
      }
      if (index + 1 >= maxAttempts) throw error;
      if (failure.maxKeyRetries === 1 && limitedRetries++ >= failure.maxKeyRetries) throw error;
    }
  }
  throw lastError;
}

function attachAccount(selection: KeySelection, config: ProviderConfig): KeySelection {
  const account = config.keyMeta?.[selection.slot]?.account;
  return account ? { ...selection, account } : selection;
}

/** What `record` needs to know about a failed call beyond its status code. */
export function failureFlags(error: unknown, context?: Parameters<typeof classifyFailure>[1]): { exhausted?: true; planLimit?: true; nonKeyError?: true } {
  const { kind, benchKey } = classifyFailure(error, context);
  if (error instanceof ProviderFaultError && !benchKey) return { nonKeyError: true };
  if (kind === "target_page" || kind === "invalid_request" || kind === "adapter_contract" || kind === "policy_block" || kind === "shared_rate_limit") {
    return { nonKeyError: true };
  }
  if (kind === "quota_exhausted" || kind === "account_exhausted") return { exhausted: true };
  if (kind === "plan_limit") return { planLimit: true };
  return {};
}
