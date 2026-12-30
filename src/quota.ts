import { recordIncludedCredits, type AllowanceUnit } from "./allowance.js";
import { abortError } from "./errors.js";
import { slotTier } from "./keys.js";
import { redact, registerKnownSecrets } from "./provenance.js";
import { providerDefinitionFor } from "./providers/definitions.js";
import { KNOWN_ENDPOINT_SUFFIX, readLimitedText } from "./rest/base.js";
import { keyFingerprint, maskKey, observationTime, type QuotaUnit, type RotationStore } from "./rotation.js";
import { hasUnresolvedHushkeyRef, isUnresolvedSecretRef, parseHushkeyRef, resolveBillingCredentials } from "./secrets.js";
import type { ProviderConfig, SecretsConfig } from "./types.js";

export type { QuotaUnit } from "./rotation.js";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_QUOTA_RESPONSE_BYTES = 1024 * 1024;
/** Tavily /usage allows 10 requests per 10 minutes; guard repeated non-forced refreshes. */
const TAVILY_MIN_COOLDOWN_MS = 65_000;

interface ScopedBalance {
  remaining: number;
  scope: "key" | "account";
}

/** A provider's own balance or usage endpoint. Reading it costs no credits. */
export interface QuotaEndpoint {
  url: string;
  /** Optional relative path appended to a configured REST baseUrl root. */
  baseUrlPath?: string;
  /** Canonical unit of `remaining` ("credits" | "USD" | "cents"). */
  unit: QuotaUnit;
  headers(key: string, config?: ProviderConfig): Record<string, string>;
  /** What is left, in the provider's own unit (credits, USD, cents); undefined when the answer does not say. */
  remaining(data: unknown): number | ScopedBalance | undefined;
  /** Optional override of `unit` derived from the response payload (e.g. non-USD DeepSeek wallet). */
  resolveUnit?(data: unknown): QuotaUnit | undefined;
  /** Optional human-friendly display conversion (e.g. cents -> USD, or DeepSeek primary currency). */
  display?(data: unknown, remaining: number): { remaining: number; unit: string } | undefined;
  /** Optional plan allowance for the current billing period. */
  planLimit?(data: unknown): number | undefined;
  /** Optional ISO timestamp for when the current billing period ends/resets. */
  billingPeriodEnd?(data: unknown): string | undefined;
  /** Optional extra flattened fields added to `row.quota` (e.g. DeepSeek per-currency breakdown). */
  extraFields?(data: unknown): Record<string, string | number | boolean> | undefined;
  /** Optional validity check for providers that report failures inside HTTP 200 envelopes. */
  isValid?(data: unknown): boolean;
  /** Optional provider-specific low-balance rule. */
  isLowBalance?(data: unknown, remaining: number): boolean;
  /** When false, a 0 reading is recorded for display without benching the key (e.g. TinyFish $0 wallet with free daily tier). */
  exhaustOnZero?: boolean;
  /** An account balance does not prove that a key-specific spending cap has reset. */
  preserveStatusOnPositive?: boolean;
  /** Optional recurring included allowance extracted from the quota response (never wallet top-ups/PAYGO). */
  includedAllowance?(data: unknown, remaining: number, tier?: string): {
    remaining: number;
    capacity: number;
    renewsAt?: number;
    unit?: AllowanceUnit;
  } | undefined;
  /** Minimum interval between live reads when `!force`. */
  minCooldownMs?: number;
}

export interface QuotaRow {
  provider: string;
  slot: number | null;
  account?: string;
  checkedAt?: number;
  billingMode?: "prepaid" | "invoice";
  masked: string;
  tier?: string;
  label?: string;
  ok: boolean;
  /** The single number the pool acts on: at or below zero the key is exhausted. */
  remaining?: number;
  /** Canonical unit of `remaining` ("credits" | "USD" | "cents"). */
  unit?: QuotaUnit;
  /** Human-friendly converted balance (e.g. You.com cents -> USD, DeepSeek primary currency). */
  displayRemaining?: number;
  /** Human-friendly unit label matching `displayRemaining`. */
  displayUnit?: string;
  /** Plan allowance for the current billing period when reported. */
  planLimit?: number;
  /** ISO timestamp for when the current billing period ends/resets when reported. */
  billingPeriodEnd?: string;
  /** True when remaining balance is below the low-balance warning threshold. */
  lowBalance?: boolean;
  /** True when returned from recent cached state under a cooldown/maxAge guard. */
  cached?: boolean;
  /** Balance, usage, limit, plan, and billing-period fields, flattened to dotted paths. */
  quota?: Record<string, string | number | boolean>;
  error?: string;
  scope?: "key" | "account";
  lastError?: string;
  lastErrorAt?: number;
}

export interface ReadQuotaOptions {
  slot?: number;
  timeoutMs?: number;
  maxAgeMs?: number;
  force?: boolean;
  signal?: AbortSignal;
  secrets?: SecretsConfig;
  legacyMonidCli?: string;
  ensureSecrets?: (signal?: AbortSignal) => Promise<void>;
}

export interface ReadAllQuotasOptions extends ReadQuotaOptions {
  providers?: string[];
  ensureProviderSecrets?: (provider: string, signal?: AbortSignal) => Promise<void>;
}

function quotaDeadline(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

interface CachedQuotaEntry {
  checkedAt: number;
  row: QuotaRow;
}

/** Per-RotationStore in-process cache so cooldown hits preserve full metadata without cross-store bleed. */
const IN_PROCESS_CACHE = new WeakMap<RotationStore, Map<string, CachedQuotaEntry>>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function valueAt(data: unknown, path: string): unknown {
  let value: unknown = data;
  for (const part of path.split(".")) {
    value = isRecord(value) ? value[part] : undefined;
  }
  return value;
}

function numberAt(data: unknown, path: string): number | undefined {
  const value = valueAt(data, path);
  if (typeof value === "string" && !value.trim()) return undefined;
  const number = typeof value === "string" ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) ? number : undefined;
}

function stringAt(data: unknown, path: string): string | undefined {
  const value = valueAt(data, path);
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function extractErrorMessage(data: unknown): string | undefined {
  if (!isRecord(data)) return undefined;
  if (typeof data.error === "string" && data.error.trim()) return data.error.trim();
  if (isRecord(data.error) && typeof data.error.message === "string" && data.error.message.trim()) {
    return data.error.message.trim();
  }
  if (typeof data.message === "string" && data.message.trim()) return data.message.trim();
  return undefined;
}

/** Tavily: plan monthly allowance left plus PAYGO room, capped by any per-key limit. */
function tavilyRemaining(data: unknown): ScopedBalance | undefined {
  const limit = numberAt(data, "account.plan_limit");
  const used = numberAt(data, "account.plan_usage");
  const keyLimit = numberAt(data, "key.limit");
  const keyUsed = numberAt(data, "key.usage");

  let accountRemaining: number | undefined;
  if (limit !== undefined && used !== undefined) {
    const paygoLimit = numberAt(data, "account.paygo_limit");
    const paygoUsed = numberAt(data, "account.paygo_usage") ?? 0;
    accountRemaining = Math.max(0, limit - used)
      + (paygoLimit !== undefined ? Math.max(0, paygoLimit - paygoUsed) : 0);
  }

  let keyRemaining: number | undefined;
  if (keyLimit !== undefined && keyUsed !== undefined) {
    keyRemaining = Math.max(0, keyLimit - keyUsed);
  }

  if (keyRemaining !== undefined && (accountRemaining === undefined || keyRemaining < accountRemaining)) {
    return { remaining: keyRemaining, scope: "key" };
  }
  return accountRemaining === undefined ? undefined : { remaining: accountRemaining, scope: "account" };
}

function tavilyPlanLimit(data: unknown): number | undefined {
  const accountLimit = numberAt(data, "account.plan_limit");
  const keyLimit = numberAt(data, "key.limit");
  if (accountLimit !== undefined && keyLimit !== undefined) return Math.min(accountLimit, keyLimit);
  return accountLimit ?? keyLimit;
}

interface DeepSeekWallet {
  currency: string;
  total: number;
}

interface DeepSeekParsed {
  isAvailable: boolean | undefined;
  wallets: DeepSeekWallet[];
  primary: DeepSeekWallet | undefined;
}

function parseDeepSeek(data: unknown): DeepSeekParsed | undefined {
  if (!isRecord(data)) return undefined;
  const isAvailable = typeof data.is_available === "boolean" ? data.is_available : undefined;
  const infos = Array.isArray(data.balance_infos) ? data.balance_infos : [];
  const wallets: DeepSeekWallet[] = [];
  for (const info of infos) {
    const total = numberAt(info, "total_balance");
    if (total === undefined) continue;
    const currency = stringAt(info, "currency")?.toUpperCase() || "USD";
    wallets.push({ currency, total: Number(total.toFixed(6)) });
  }
  if (isAvailable === undefined && wallets.length === 0) return undefined;
  const primary = wallets.find((wallet) => wallet.total > 0) ?? wallets[0];
  return { isAvailable, wallets, primary };
}

/** DeepSeek: `is_available: false` means empty; otherwise pick the primary currency wallet without mixing currencies. */
function deepseekRemaining(data: unknown): number | undefined {
  const parsed = parseDeepSeek(data);
  if (!parsed) return undefined;
  if (parsed.isAvailable === false) return 0;
  return parsed.primary?.total;
}

function deepseekExtraFields(data: unknown): Record<string, string | number | boolean> | undefined {
  const parsed = parseDeepSeek(data);
  if (!parsed || parsed.wallets.length === 0) return undefined;
  const fields: Record<string, string | number | boolean> = {
    currencies: parsed.wallets.map((wallet) => `${wallet.currency}:${wallet.total}`).join(", "),
  };
  for (const wallet of parsed.wallets) {
    fields[`balance.${wallet.currency}`] = wallet.total;
  }
  return fields;
}

function deepseekIsLowBalance(data: unknown, remaining: number): boolean {
  const parsed = parseDeepSeek(data);
  if (!parsed || parsed.isAvailable === false || remaining <= 0) return true;
  if (parsed.wallets.length === 0) return remaining < 2;
  return parsed.wallets.every((wallet) => (wallet.currency === "CNY" ? wallet.total < 10 : wallet.total < 2));
}

const bearer = (key: string): Record<string, string> => ({ Authorization: `Bearer ${key}` });

const ACCOUNT_QUOTA_ENDPOINTS = {
  exa: {
    url: "https://admin-api.exa.ai/team-management/credits",
    unit: "USD",
    headers: (key) => ({ "x-api-key": key }),
    remaining: (data) => numberAt(data, "credits_usd"),
  },
  parallel: {
    url: "https://api.parallel.ai/account/service/v1/balance",
    unit: "cents",
    headers: bearer,
    remaining: (data) => valueAt(data, "will_invoice") === true ? undefined : numberAt(data, "credit_balance_cents"),
    display: (_data, remaining) => ({ remaining: remaining / 100, unit: "USD" }),
  },
} satisfies Record<string, QuotaEndpoint>;

function accountEndpointFor(name: string, config: ProviderConfig): QuotaEndpoint | undefined {
  if (name === "exa" || (config.integration.kind === "rest" && config.integration.adapter === "exa")) return ACCOUNT_QUOTA_ENDPOINTS.exa;
  if (config.integration.kind === "rest" && config.integration.adapter === "parallel") return ACCOUNT_QUOTA_ENDPOINTS.parallel;
  return undefined;
}

function supportedQuotaProviders(): string {
  return [...Object.keys(QUOTA_ENDPOINTS), ...Object.keys(ACCOUNT_QUOTA_ENDPOINTS)].join(", ");
}

function parseAccountRow(raw: string): QuotaRow | undefined {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (isRecord(parsed) && typeof parsed.provider === "string" && typeof parsed.ok === "boolean") {
      return parsed as unknown as QuotaRow;
    }
  } catch {
    // Corrupt persisted row must never crash status or quota reads.
  }
  return undefined;
}

export function accountQuotaStatus(provider: string, config: ProviderConfig, rotation: RotationStore): QuotaRow[] {
  const accounts = config.billingAccounts;
  if (!accounts) return [];
  const rows = rotation.readBillingAccounts(provider);
  const result: QuotaRow[] = [];
  for (const { account, reading, last_error, last_error_at } of rows) {
    if (!Object.hasOwn(accounts, account)) continue;
    const parsed = parseAccountRow(reading);
    if (parsed) result.push(last_error && last_error_at != null
      ? { ...parsed, lastError: last_error, lastErrorAt: last_error_at } : parsed);
  }
  return result;
}

async function readAccountQuotas(
  name: string,
  config: ProviderConfig,
  endpoint: QuotaEndpoint,
  rotation: RotationStore | undefined,
  options: ReadQuotaOptions,
  resolveAccounts: typeof resolveBillingCredentials = resolveBillingCredentials,
): Promise<QuotaRow[]> {
  const force = options.force ?? (options.maxAgeMs === undefined);
  const effectiveCooldownMs = force ? 0 : (options.maxAgeMs ?? 0);
  const memCache = rotation ? memCacheFor(rotation) : undefined;
  const persistedByAccount = new Map<string, { row: QuotaRow; checkedAt: number }>();
  if (rotation) {
    for (const row of accountQuotaStatus(name, config, rotation)) {
      if (row.account) persistedByAccount.set(row.account, { row, checkedAt: row.checkedAt ?? 0 });
    }
  }

  const pendingAccounts: Array<{ account: string; reference: string; checkedAt: number }> = [];
  const rows: QuotaRow[] = [];
  for (const [account, reference] of Object.entries(config.billingAccounts ?? {})) {
    if (options.signal?.aborted) throw abortError(options.signal.reason);
    const base = { provider: name, slot: null, account, masked: "<account>" };
    const cacheKey = `${name}:account:${account}`;
    const existing = persistedByAccount.get(account);
    if (effectiveCooldownMs > 0 && rotation) {
      const now = Date.now();
      const memEntry = memCache?.get(cacheKey);
      if (memEntry && memEntry.row.ok && memEntry.checkedAt > (existing?.checkedAt ?? 0)
        && now - memEntry.checkedAt < effectiveCooldownMs) {
        rows.push({ ...memEntry.row, ...base, cached: true });
        continue;
      }
      if (existing && existing.row.ok && now - existing.checkedAt < effectiveCooldownMs) {
        rows.push({ ...existing.row, ...base, cached: true });
        continue;
      }
    }
    pendingAccounts.push({ account, reference, checkedAt: observationTime() });
  }

  const credentials = pendingAccounts.length
    ? await resolveAccounts(
        pendingAccounts.map((item) => ({
          provider: name,
          account: item.account,
          ref: item.reference,
          baseDir: config.billingBaseDir,
        })),
        options.secrets,
        options.legacyMonidCli,
        options.signal,
      )
    : new Map<string, { ok: true; value: string } | { ok: false; error: string }>();

  for (const { account, checkedAt } of pendingAccounts) {
    if (options.signal?.aborted) throw abortError(options.signal.reason);
    const base = { provider: name, slot: null, account, masked: "<account>" };
    const cacheKey = `${name}:account:${account}`;
    let row: QuotaRow;
    try {
      const cred = credentials.get(`${name}:${account}`);
      if (!cred) throw new Error(`Missing billing credential for ${account}`);
      if (!cred.ok) throw new Error(cred.error);
      const key = cred.value;
      registerKnownSecrets([key]);
      const response = await fetch(endpoint.url, {
        headers: { Accept: "application/json", ...endpoint.headers(key) },
        redirect: "error",
        signal: quotaDeadline(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, options.signal),
      });
      const text = await readLimitedText(response, MAX_QUOTA_RESPONSE_BYTES);
      if (options.signal?.aborted) throw abortError(options.signal.reason);
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${redact(text).slice(0, 160)}`);
      const data = JSON.parse(text) as unknown;
      const balance = endpoint.remaining(data);
      const remaining = typeof balance === "object" ? balance.remaining : balance;
      const display = remaining === undefined ? undefined : endpoint.display?.(data, remaining);
      const invoice = endpoint === ACCOUNT_QUOTA_ENDPOINTS.parallel && valueAt(data, "will_invoice") === true;
      if (remaining === undefined && !invoice) throw new Error("unexpected account balance response schema");
      row = {
        ...base, ok: true, checkedAt, billingMode: invoice ? "invoice" : "prepaid",
        ...(remaining !== undefined ? {
          remaining, unit: endpoint.unit,
          lowBalance: isLowBalance(remaining, endpoint.unit, undefined, display?.remaining, display?.unit),
        } : {}),
        ...(display ? { displayRemaining: display.remaining, displayUnit: display.unit } : {}),
        quota: quotaFields(data),
      };
      rotation?.saveBillingAccount(name, account, JSON.stringify(row), checkedAt);
      remember(memCache, cacheKey, checkedAt, row);
    } catch (error) {
      if (options.signal?.aborted) throw abortError(options.signal.reason);
      row = { ...base, ok: false, checkedAt, error: formatQuotaError(error) };
      rotation?.saveBillingAccount(name, account, JSON.stringify(row), checkedAt, row.error);
    }
    rows.push(row);
  }
  return rows;
}

export const QUOTA_ENDPOINTS: Record<string, QuotaEndpoint> = {
  keenable: {
    url: "https://api.keenable.ai/v1/billing",
    baseUrlPath: "/v1/billing",
    unit: "USD",
    headers: (key) => ({ "X-API-Key": key }),
    remaining: (data) => numberAt(data, "account.balance.available.amount")
      ?? numberAt(data, "balance.available.amount")
      ?? numberAt(data, "account.balance.amount"),
    planLimit: (data) => numberAt(data, "account.balance.monthly_limit.amount")
      ?? numberAt(data, "account.plan.monthly_credit_usd")
      ?? numberAt(data, "account.monthly_allowance.amount"),
    billingPeriodEnd: (data) => stringAt(data, "account.billing_period.end")
      ?? stringAt(data, "account.billing_period_end")
      ?? stringAt(data, "billing_period.end"),
    includedAllowance: (data, remaining, tier) => {
      const explicitCap = numberAt(data, "account.balance.monthly_limit.amount")
        ?? numberAt(data, "account.plan.monthly_credit_usd")
        ?? numberAt(data, "account.monthly_allowance.amount");
      const cap = explicitCap ?? (tier === "free" && remaining <= 400 ? 400 : undefined);
      if (!cap || remaining > cap) return undefined;
      const periodEnd = stringAt(data, "account.billing_period.end")
        ?? stringAt(data, "account.billing_period_end")
        ?? stringAt(data, "billing_period.end");
      const renewsAt = periodEnd ? Date.parse(periodEnd) : undefined;
      return {
        remaining,
        capacity: cap,
        ...(renewsAt !== undefined && Number.isFinite(renewsAt) ? { renewsAt } : {}),
        unit: "USD",
      };
    },
  },
  monid: {
    url: "https://api.monid.ai/v1/wallet/balance",
    unit: "USD",
    headers: bearer,
    remaining: (data) => numberAt(data, "balance.value"),
    extraFields: (data) => {
      const held = numberAt(data, "held.value");
      return held === undefined ? undefined : { held };
    },
    exhaustOnZero: false,
    preserveStatusOnPositive: true,
    isLowBalance: () => false,
  },
  serper: {
    url: "https://google.serper.dev/account",
    baseUrlPath: "/account",
    unit: "credits",
    headers: (key) => ({ "X-API-KEY": key }),
    remaining: (data) => numberAt(data, "balance"),
  },
  tavily: {
    url: "https://api.tavily.com/usage",
    baseUrlPath: "/usage",
    unit: "credits",
    headers: bearer,
    remaining: tavilyRemaining,
    planLimit: tavilyPlanLimit,
    includedAllowance: (data, remaining) => {
      const cap = numberAt(data, "account.plan_limit");
      const used = numberAt(data, "account.plan_usage");
      if (cap === undefined || used === undefined) return undefined;
      return { remaining: Math.max(0, Math.min(cap - used, remaining)), capacity: cap, unit: "credits" };
    },
    minCooldownMs: TAVILY_MIN_COOLDOWN_MS,
  },
  firecrawl: {
    url: "https://api.firecrawl.dev/v2/team/credit-usage",
    baseUrlPath: "/v2/team/credit-usage",
    unit: "credits",
    headers: bearer,
    isValid: (data) => !isRecord(data) || data.success !== false,
    remaining: (data) => (isRecord(data) && data.success === false ? undefined : numberAt(data, "data.remainingCredits")),
    planLimit: (data) => numberAt(data, "data.planCredits"),
    billingPeriodEnd: (data) => stringAt(data, "data.billingPeriodEnd"),
    includedAllowance: (data, remaining) => {
      const planLimit = numberAt(data, "data.planCredits");
      const periodEnd = stringAt(data, "data.billingPeriodEnd");
      if (!planLimit || remaining > planLimit || !periodEnd) return undefined;
      const renewsAt = Date.parse(periodEnd);
      return Number.isFinite(renewsAt) ? { remaining, capacity: planLimit, renewsAt, unit: "credits" } : undefined;
    },
  },
  linkup: {
    url: "https://api.linkup.so/v1/credits/balance",
    baseUrlPath: "/v1/credits/balance",
    unit: "USD",
    headers: bearer,
    remaining: (data) => numberAt(data, "balance"),
  },
  you: {
    url: "https://api.you.com/v1/billing/account_balance",
    unit: "cents",
    headers: (key) => ({ "X-API-Key": key }),
    remaining: (data) => numberAt(data, "data.attributes.balance"),
    display: (_data, rem) => ({ remaining: Number((rem / 100).toFixed(2)), unit: "USD" }),
    preserveStatusOnPositive: true,
  },
  tinyfish: {
    url: "https://agent.tinyfish.ai/v1/wallet",
    unit: "USD",
    headers: (key) => ({ "X-API-Key": key }),
    remaining: (data) => numberAt(data, "available_balance"),
    display: (data, rem) => {
      const currency = stringAt(data, "currency")?.toUpperCase();
      return currency && currency !== "USD" ? { remaining: rem, unit: currency } : undefined;
    },
    exhaustOnZero: false,
    preserveStatusOnPositive: true,
  },
  deepseek: {
    url: "https://api.deepseek.com/user/balance",
    baseUrlPath: "/user/balance",
    unit: "USD",
    headers: bearer,
    remaining: deepseekRemaining,
    resolveUnit: (data) => {
      const currency = parseDeepSeek(data)?.primary?.currency;
      return currency === "USD" || currency === "CNY" ? currency : undefined;
    },
    display: (data, rem) => {
      const currency = parseDeepSeek(data)?.primary?.currency;
      return currency ? { remaining: rem, unit: currency } : undefined;
    },
    extraFields: deepseekExtraFields,
    isLowBalance: deepseekIsLowBalance,
  },
  vercel_gateway: {
    url: "https://ai-gateway.vercel.sh/v1/credits",
    baseUrlPath: "/v1/credits",
    unit: "USD",
    headers: (key, config) => ({
      Authorization: `Bearer ${key}`,
      "ai-gateway-auth-method": config?.options?.authMethod === "oidc" ? "oidc" : "api-key",
    }),
    remaining: (data) => numberAt(data, "balance"),
    billingPeriodEnd: (data) => stringAt(data, "token_pass.resets_at"),
    extraFields: (data) => {
      const passRemaining = numberAt(data, "token_pass.remaining");
      const passResetsAt = stringAt(data, "token_pass.resets_at");
      if (passRemaining === undefined && !passResetsAt) return undefined;
      return {
        ...(passRemaining !== undefined ? { "token_pass.remaining": passRemaining } : {}),
        ...(passResetsAt ? { "token_pass.resets_at": passResetsAt } : {}),
      };
    },
    isLowBalance: (data, remaining) => {
      const passRemaining = numberAt(data, "token_pass.remaining") ?? 0;
      const total = remaining + passRemaining;
      return total <= 0 || total < 2;
    },
    // A $0 credit balance still allows $0 promo tools such as vercel_parallel_fast.
    exhaustOnZero: false,
    preserveStatusOnPositive: false,
  },
};

const QUOTA_FIELD = /balance|remaining|credit|usage|limit|plan|currency|period|reset|available|used/i;
const NOISY_QUOTA_CONTAINER = /(?:^|\.)(?:rates|meters|pricing|tiers|prices)(?:\.|$)/i;

/** Keep the fields that say how much is left; drop ids, URLs, pricing catalogs, and nested noise. */
export function quotaFields(
  value: unknown,
  prefix = "",
  depth = 0,
  out: Record<string, string | number | boolean> = {},
): Record<string, string | number | boolean> {
  if (!value || typeof value !== "object" || depth > 3) return out;
  for (const [name, item] of Object.entries(value as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${name}` : name;
    if (NOISY_QUOTA_CONTAINER.test(path)) continue;
    if (Array.isArray(item)) {
      // Only descend into balance/quota arrays (e.g. DeepSeek `balance_infos`), not meter/rate catalogs.
      if (!QUOTA_FIELD.test(path)) continue;
      item.slice(0, 4).forEach((entry, index) => {
        if (entry && typeof entry === "object" && !Array.isArray(entry)) {
          quotaFields(entry, `${path}.${index}`, depth + 1, out);
        }
      });
    } else if (item && typeof item === "object") {
      quotaFields(item, path, depth + 1, out);
    } else if ((typeof item === "number" || typeof item === "string" || typeof item === "boolean") && QUOTA_FIELD.test(path)) {
      if (typeof item === "string") {
        if (item.length > 80) continue;
        out[path] = redact(item);
      } else {
        out[path] = item;
      }
    }
  }
  return out;
}

export function quotaEndpointFor(name: string, config?: ProviderConfig): QuotaEndpoint | undefined {
  if (config?.integration.kind === "rest") {
    return QUOTA_ENDPOINTS[config.integration.adapter] ?? QUOTA_ENDPOINTS[name];
  }
  return QUOTA_ENDPOINTS[name];
}

function quotaUrl(endpoint: QuotaEndpoint, config: ProviderConfig): string {
  if (endpoint.baseUrlPath && config.integration.kind === "rest" && config.integration.baseUrl) {
    const root = config.integration.baseUrl.replace(/\/+$/, "").replace(KNOWN_ENDPOINT_SUFFIX, "");
    return `${root}${endpoint.baseUrlPath}`;
  }
  return endpoint.url;
}

export function isLowBalance(
  remaining: number,
  unit: string | undefined,
  planLimit?: number,
  displayRemaining?: number,
  displayUnit?: string,
): boolean {
  if (remaining <= 0) return true;
  if (planLimit !== undefined && planLimit > 0) {
    return remaining < planLimit * 0.1;
  }
  if (displayUnit === "CNY" && displayRemaining !== undefined) {
    return displayRemaining < 10;
  }
  if (displayUnit === "USD" && displayRemaining !== undefined) {
    return displayRemaining < 2;
  }
  if (unit === "CNY") return remaining < 10;
  if (unit === "USD") return remaining < 2;
  if (unit === "cents") return remaining < 200;
  if (unit === "credits") return remaining < 200;
  return false;
}

function remember(cache: Map<string, CachedQuotaEntry> | undefined, key: string, checkedAt: number, row: QuotaRow): void {
  if (cache && checkedAt >= (cache.get(key)?.checkedAt ?? 0)) cache.set(key, { checkedAt, row });
}

type DbQuotaSnapshot = {
  quota_plan_limit: number | null;
  quota_resets_at: number | null;
  quota_remaining: number | null;
  quota_checked_at: number | null;
  quota_unit: QuotaUnit | null;
};

function parseQuotaUnit(value: unknown): QuotaUnit | null {
  return value === "credits" || value === "USD" || value === "cents" || value === "CNY" ? value : null;
}

function readDbQuotaSnapshots(rotation: RotationStore | undefined, provider: string): Map<string, DbQuotaSnapshot> {
  const snapshots = new Map<string, DbQuotaSnapshot>();
  if (!rotation || typeof rotation.database !== "function") return snapshots;
  try {
    const rows = rotation
      .database()
      .prepare("SELECT fp, quota_remaining, quota_checked_at, quota_unit, quota_plan_limit, quota_resets_at FROM key_state WHERE provider = ?")
      .all(provider) as Array<DbQuotaSnapshot & { fp: string }>;
    for (const row of rows) snapshots.set(row.fp, { ...row, quota_unit: parseQuotaUnit(row.quota_unit) });
  } catch {
    // Advisory lookup only; fall through to live query.
  }
  return snapshots;
}

function memCacheFor(rotation: RotationStore): Map<string, CachedQuotaEntry> {
  let cache = IN_PROCESS_CACHE.get(rotation);
  if (!cache) {
    cache = new Map<string, CachedQuotaEntry>();
    IN_PROCESS_CACHE.set(rotation, cache);
  }
  return cache;
}

function buildCachedRow(
  endpoint: QuotaEndpoint,
  base: { provider: string; slot: number; masked: string; tier?: string; label?: string },
  remaining: number,
  snapshot: DbQuotaSnapshot,
): QuotaRow {
  const unit = snapshot.quota_unit ?? endpoint.unit;
  const display = endpoint.display?.({}, remaining)
    ?? (unit === "CNY" ? { remaining, unit: "CNY" } : undefined);
  const lowBalance = isLowBalance(
    remaining,
    unit,
    snapshot.quota_plan_limit ?? undefined,
    display?.remaining,
    display?.unit,
  );
  return {
    ...base,
    ok: true,
    cached: true,
    ...(snapshot.quota_plan_limit != null ? { planLimit: snapshot.quota_plan_limit } : {}),
    ...(snapshot.quota_resets_at != null ? { billingPeriodEnd: new Date(snapshot.quota_resets_at).toISOString() } : {}),
    remaining,
    unit,
    ...(display ? { displayRemaining: display.remaining, displayUnit: display.unit } : {}),
    lowBalance,
  };
}

function formatQuotaError(error: unknown): string {
  if (error instanceof Error) {
    const cause = error.cause instanceof Error && error.cause.message && !error.message.includes(error.cause.message)
      ? `: ${error.cause.message}`
      : "";
    return redact(`${error.message}${cause}`).slice(0, 200);
  }
  return redact(String(error)).slice(0, 200);
}

/**
 * Ask each key's own billing endpoint what is left. One read per key, in order.
 * With a rotation store, each answer is recorded: an empty key is marked
 * exhausted (unless the endpoint has a separate free daily tier), a refilled one
 * is put back in rotation.
 */
export async function readQuota(
  name: string,
  config: ProviderConfig,
  rotation?: RotationStore,
  optionsOrTimeout: number | ReadQuotaOptions = DEFAULT_TIMEOUT_MS,
): Promise<QuotaRow[]> {
  const options: ReadQuotaOptions = typeof optionsOrTimeout === "number"
    ? { timeoutMs: optionsOrTimeout, force: true }
    : optionsOrTimeout;
  if (options.signal?.aborted) throw abortError(options.signal.reason);
  if (!config.enabled) {
    return [{
      provider: name,
      slot: 0,
      masked: "disabled",
      ok: false,
      error: "provider is disabled",
    }];
  }
  const accountEndpoint = accountEndpointFor(name, config);
  if (accountEndpoint) {
    if (!Object.keys(config.billingAccounts ?? {}).length) {
      throw new Error(`${name} requires a separate billingAccounts credential`);
    }
    return readAccountQuotas(name, config, accountEndpoint, rotation, options);
  }
  const endpoint = quotaEndpointFor(name, config);
  if (!endpoint) {
    throw new Error(`${name} has no known balance endpoint (supported: ${supportedQuotaProviders()})`);
  }

  if (options.ensureSecrets && hasUnresolvedHushkeyRef(config)) {
    try {
      await options.ensureSecrets(options.signal);
    } catch (error) {
      if (options.signal?.aborted) throw abortError(options.signal.reason);
      const message = formatQuotaError(error);
      const failedRows: QuotaRow[] = [];
      for (const [slot, key] of config.keys.entries()) {
        if (options.slot !== undefined && options.slot !== slot) continue;
        const tier = slotTier(config, slot);
        const label = config.keyMeta?.[slot]?.label;
        const account = config.keyMeta?.[slot]?.account;
        failedRows.push({
          provider: name,
          slot,
          masked: maskKey(key),
          ...(tier ? { tier } : {}),
          ...(label ? { label } : {}),
          ...(account ? { account } : {}),
          ok: false,
          error: message,
        });
      }
      return failedRows;
    }
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // Direct readQuota(name, cfg, store) defaults to live reads unless force:false or maxAgeMs is explicitly supplied.
  const force = options.force ?? (options.maxAgeMs === undefined);
  const effectiveCooldownMs = force ? 0 : Math.max(options.maxAgeMs ?? 0, endpoint.minCooldownMs ?? 0);

  const url = quotaUrl(endpoint, config);
  const def = providerDefinitionFor(name, config);
  const accountScoped = def?.quota?.accountScopedBalance === true;
  const ignoreAuthStatuses = new Set(def?.quota?.ignoreBillingAuthStatuses ?? []);
  const dbSnapshots = effectiveCooldownMs > 0 ? readDbQuotaSnapshots(rotation, name) : undefined;
  const memCache = rotation ? memCacheFor(rotation) : undefined;
  const fetchedAccounts = new Map<string, QuotaRow>();
  const rows: QuotaRow[] = [];

  for (const [slot, key] of config.keys.entries()) {
    if (options.slot !== undefined && options.slot !== slot) continue;
    if (options.signal?.aborted) throw abortError(options.signal.reason);
    const tier = slotTier(config, slot);
    const label = config.keyMeta?.[slot]?.label;
    const account = config.keyMeta?.[slot]?.account;
    if (isUnresolvedSecretRef(key)) {
      rows.push({
        provider: name,
        slot,
        masked: parseHushkeyRef(key) ? "<hushkey:pending>" : "<unresolved>",
        ...(tier ? { tier } : {}),
        ...(label ? { label } : {}),
        ...(account ? { account } : {}),
        ok: false,
        error: "unresolved secret reference",
      });
      continue;
    }

    const base = {
      provider: name,
      slot,
      masked: maskKey(key),
      ...(tier ? { tier } : {}),
      ...(label ? { label } : {}),
      ...(account ? { account } : {}),
    };

    if (accountScoped && account && fetchedAccounts.has(account)) {
      const shared = fetchedAccounts.get(account)!;
      rows.push({ ...shared, ...base, cached: true });
      continue;
    }

    if (effectiveCooldownMs > 0 && rotation) {
      const fp = keyFingerprint(key);
      const cacheKey = `${name}:${fp}`;
      const now = Date.now();
      const memEntry = memCache?.get(cacheKey);
      const dbSnap = dbSnapshots?.get(fp);
      if (memEntry && memEntry.checkedAt >= (dbSnap?.quota_checked_at ?? 0) && now - memEntry.checkedAt < effectiveCooldownMs) {
        rows.push({ ...memEntry.row, ...base, cached: true });
        continue;
      }
      if (
        dbSnap
        && typeof dbSnap.quota_checked_at === "number"
        && now - dbSnap.quota_checked_at < effectiveCooldownMs
        && typeof dbSnap.quota_remaining === "number"
      ) {
        rows.push(buildCachedRow(endpoint, base, dbSnap.quota_remaining, dbSnap));
        continue;
      }
    }

    try {
      const readStartedAt = observationTime();
      const signal = quotaDeadline(timeoutMs, options.signal);
      const response = await fetch(url, {
        headers: { Accept: "application/json", ...endpoint.headers(key, config) },
        redirect: "error",
        signal,
      });
      const text = await readLimitedText(response, MAX_QUOTA_RESPONSE_BYTES);
      if (options.signal?.aborted) throw abortError(options.signal.reason);
      if (!response.ok) {
        const safeError = `HTTP ${response.status}: ${redact(text).slice(0, 160)}`;
        if ((response.status === 401 || response.status === 402) && !ignoreAuthStatuses.has(response.status)) {
          rotation?.recordQuotaAuthError(name, key, response.status, safeError, readStartedAt, config.keyRefs?.[slot]);
        }
        rows.push({ ...base, ok: false, error: safeError });
        continue;
      }

      const parsed = JSON.parse(text) as unknown;
      if (endpoint.isValid && !endpoint.isValid(parsed)) {
        const detail = extractErrorMessage(parsed) ?? "provider returned unsuccessful quota response";
        rows.push({ ...base, ok: false, error: redact(detail).slice(0, 160) });
        continue;
      }

      const balance = endpoint.remaining(parsed);
      const remaining = typeof balance === "object" ? balance.remaining : balance;
      const fields = { ...quotaFields(parsed), ...(endpoint.extraFields?.(parsed) ?? {}) };
      if (remaining === undefined) {
        rows.push({
          ...base,
          ok: false,
          error: "unexpected quota response schema",
          quota: fields,
        });
        continue;
      }

      const unit = endpoint.resolveUnit ? endpoint.resolveUnit(parsed) : endpoint.unit;
      const display = endpoint.display?.(parsed, remaining);
      const planLimit = endpoint.planLimit?.(parsed);
      const billingPeriodEnd = endpoint.billingPeriodEnd?.(parsed);
      const allowance = endpoint.includedAllowance?.(parsed, remaining, tier);
      const scope = typeof balance === "object" ? balance.scope : accountScoped ? "account" : "key";
      // A positive Tavily account balance cannot establish another key's independent spending limit.
      const share = account && scope === "account" && (endpoint !== QUOTA_ENDPOINTS.tavily || remaining <= 0);
      const targets = share
        ? [...config.keys.entries()].filter(([idx, candidate]) => config.keyMeta?.[idx]?.account === account && !isUnresolvedSecretRef(candidate))
        : [[slot, key] as const];
      const lowBalance = endpoint.isLowBalance
        ? endpoint.isLowBalance(parsed, remaining)
        : isLowBalance(remaining, unit, planLimit, display?.remaining, display?.unit);

      const row: QuotaRow = {
        ...base,
        ok: true,
        checkedAt: readStartedAt,
        scope,
        remaining,
        ...(unit !== undefined ? { unit } : {}),
        ...(display ? { displayRemaining: display.remaining, displayUnit: display.unit } : {}),
        ...(planLimit !== undefined ? { planLimit } : {}),
        ...(billingPeriodEnd !== undefined ? { billingPeriodEnd } : {}),
        lowBalance,
        quota: fields,
      };

      const resetsAt = billingPeriodEnd ? Date.parse(billingPeriodEnd) : NaN;
      for (const [idx, targetKey] of targets) {
        const keyRef = config.keyRefs?.[idx];
        try {
          if (rotation && allowance) {
            recordIncludedCredits(
              rotation,
              name,
              targetKey,
              allowance.remaining,
              allowance.capacity,
              readStartedAt,
              allowance.renewsAt,
              allowance.unit ?? unit ?? "credits",
              keyRef,
            );
          }
          rotation?.recordQuota(name, targetKey, remaining, {
            exhaustOnZero: endpoint.exhaustOnZero !== false,
            preserveStatusOnPositive: endpoint.preserveStatusOnPositive ?? false,
            readStartedAt, keyRef, planLimit,
            ...(Number.isFinite(resetsAt) ? { resetsAt } : {}),
            ...(unit !== undefined ? { unit } : {}),
          });
        } catch {
          // Persisting a fresh quota reading is advisory; a busy SQLite DB must not turn a live HTTP 200 into an error.
        }
        remember(memCache, `${name}:${keyFingerprint(targetKey)}`, readStartedAt, row);
      }
      if (share && account) fetchedAccounts.set(account, row);
      rows.push(row);
    } catch (error) {
      if (options.signal?.aborted) throw abortError(options.signal.reason);
      rows.push({
        ...base,
        ok: false,
        error: formatQuotaError(error),
      });
    }
  }
  return rows;
}

/**
 * Query multiple providers' billing APIs concurrently (keeping each provider's
 * keys sequential). Disabled providers are rejected safely without leaking
 * unresolved secret references, and per-provider cooldowns (such as Tavily's
 * 65s guard) are enforced unless `force: true` is passed.
 */
export async function readAllQuotas(
  configs: Record<string, ProviderConfig>,
  rotation: RotationStore,
  options: ReadAllQuotasOptions = {},
): Promise<QuotaRow[]> {
  if (options.signal?.aborted) throw abortError(options.signal.reason);
  const requested = options.providers !== undefined
    ? Array.from(new Set(options.providers))
    : Object.entries(configs)
        .filter(([provider, config]) => config.enabled && (
          Boolean(quotaEndpointFor(provider, config)) || Object.keys(config.billingAccounts ?? {}).length > 0))
        .map(([provider]) => provider);

  const perProviderOptions: ReadQuotaOptions = {
    force: options.force === true,
    ...(options.maxAgeMs !== undefined ? { maxAgeMs: options.maxAgeMs } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.secrets ? { secrets: options.secrets } : {}),
    ...(options.legacyMonidCli ? { legacyMonidCli: options.legacyMonidCli } : {}),
  };

  // Each provider checks its cache synchronously. Batch only the remaining billing references on the next microtask.
  const pending: Array<Parameters<typeof resolveBillingCredentials>[0][number]> = [];
  let batch: ReturnType<typeof resolveBillingCredentials> | undefined;
  const collect: typeof resolveBillingCredentials = (requests) => {
    pending.push(...requests);
    return batch ??= Promise.resolve().then(() =>
      resolveBillingCredentials(pending, options.secrets, options.legacyMonidCli, options.signal));
  };
  const settled = await Promise.all(
    requested.map(async (provider): Promise<QuotaRow[]> => {
      const config = configs[provider];
      if (!config) {
        return [{
          provider,
          slot: 0,
          masked: "unknown",
          ok: false,
          error: `Unknown provider: ${provider}`,
        }];
      }
      if (!config.enabled) {
        return [{
          provider,
          slot: 0,
          masked: "disabled",
          ok: false,
          error: "provider is disabled",
        }];
      }
      if (!quotaEndpointFor(provider, config) && !accountEndpointFor(provider, config)) {
        return [{
          provider,
          slot: 0,
          masked: "unsupported",
          ok: false,
          error: `${provider} has no known balance endpoint (supported: ${supportedQuotaProviders()})`,
        }];
      }
      const accountEndpoint = accountEndpointFor(provider, config);
      if (accountEndpoint && !Object.keys(config.billingAccounts ?? {}).length) {
        return [{ provider, slot: null, masked: "<account>", ok: false, error: "no separate billingAccounts credential configured" }];
      }
      if (accountEndpoint) return readAccountQuotas(provider, config, accountEndpoint, rotation, perProviderOptions, collect);
      return readQuota(provider, config, rotation, {
        ...perProviderOptions,
        ...(options.ensureProviderSecrets
          ? { ensureSecrets: (sig?: AbortSignal) => options.ensureProviderSecrets!(provider, sig) }
          : {}),
      });
    }),
  );

  return settled.flat();
}
