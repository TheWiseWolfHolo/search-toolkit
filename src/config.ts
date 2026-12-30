import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DERIVED_CONSUMED_OPTIONS, DERIVED_V1_FETCH_CAPABLE, providerDefinitionFor,
} from "./providers/definitions.js";
import { allowsEmptyKeysRestAdapter, isKeylessRestAdapter, REST_ADAPTER_NAMES } from "./rest/adapter-names.js";
import type {
  AllowancePolicy, AutoCapability, HushkeyResolutionMode, KeyMeta, KeyStrategy, KeyTier, ProviderConfig, RoutingConfig,
  RoutingPreset, SecretsConfig, ToolkitConfig,
} from "./types.js";

const projectDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const CAPABILITIES: readonly AutoCapability[] = ["search", "images", "fetch"];
// Providers whose upstream tools can fetch a known URL; granted "fetch" when migrating a v1 config.
const FETCH_CAPABLE = DERIVED_V1_FETCH_CAPABLE;
const STRATEGIES: readonly KeyStrategy[] = ["round_robin", "sticky", "drain"];
const TIERS: readonly KeyTier[] = ["free", "paid"];
const KEY_FIELDS = new Set(["key", "tier", "renewable", "label", "account", "allowTools", "denyTools"]);
const KNOWN_REST_ADAPTERS = new Set<string>(REST_ADAPTER_NAMES);
const KNOWN_AUTH_KINDS = new Set(["header", "bearer", "query", "none"]);
const TOP_LEVEL_FIELDS = new Set(["version", "statePath", "profile", "routing", "shaping", "cache", "secrets", "providers"]);
const SECRETS_FIELDS = new Set(["hushkeyCli", "hushkeyUrl", "hushkeyTokenFile", "hushkeyFallback", "hushkeyMode", "hushkeyTimeoutMs"]);
const LOOPBACK_HUSHKEY_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const HUSHKEY_MODES = new Set<HushkeyResolutionMode>(["auto", "mcp", "env"]);
const HUSHKEY_REF_RE = /^hushkey:([A-Za-z_][A-Za-z0-9_]*)$/;
const ACCOUNT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const ROUTING_FIELDS = new Set([
  "preset", "defaultSearchQuality", "defaultFetchQuality", "autoCrossCheck", "searchHedgeMs", "fetchHedgeMs", "refreshAllowances", "allowancePolicy",
]);
export const ROUTING_PRESETS: readonly RoutingPreset[] = ["economy", "balanced", "quality", "thorough"];
const QUALITIES = new Set(["balanced", "max"]);

export type KeylessPolicy = "prefer" | "standard" | "fallback";

export interface ResolvedRoutingPolicy {
  preset: RoutingPreset;
  defaultSearchQuality: "balanced" | "max";
  defaultFetchQuality: "balanced" | "max";
  autoCrossCheck: boolean;
  searchHedgeMs: number;
  fetchHedgeMs: number;
  keylessPolicy: KeylessPolicy;
  allowancePolicy: AllowancePolicy;
}

const PRESET_POLICIES: Record<RoutingPreset, ResolvedRoutingPolicy> = {
  economy: {
    preset: "economy",
    defaultSearchQuality: "balanced",
    defaultFetchQuality: "balanced",
    autoCrossCheck: false,
    searchHedgeMs: 0,
    fetchHedgeMs: 0,
    keylessPolicy: "prefer",
    allowancePolicy: "aggressive",
  },
  balanced: {
    preset: "balanced",
    defaultSearchQuality: "balanced",
    defaultFetchQuality: "balanced",
    autoCrossCheck: false,
    searchHedgeMs: 0,
    fetchHedgeMs: 0,
    keylessPolicy: "standard",
    allowancePolicy: "balanced",
  },
  quality: {
    preset: "quality",
    defaultSearchQuality: "max",
    defaultFetchQuality: "balanced",
    autoCrossCheck: false,
    searchHedgeMs: 2_500,
    fetchHedgeMs: 4_500,
    keylessPolicy: "fallback",
    allowancePolicy: "balanced",
  },
  thorough: {
    preset: "thorough",
    defaultSearchQuality: "max",
    defaultFetchQuality: "max",
    autoCrossCheck: true,
    searchHedgeMs: 2_500,
    fetchHedgeMs: 4_500,
    keylessPolicy: "fallback",
    allowancePolicy: "balanced",
  },
};

export function parseRoutingPreset(value: string | undefined): RoutingPreset | undefined {
  return value === "economy" || value === "balanced" || value === "quality" || value === "thorough"
    ? value
    : undefined;
}

/**
 * Resolve the effective routing policy from config defaults and optional caller/env overrides.
 * A per-token preset override selects that preset cleanly without inheriting operator-level overrides.
 */
export function resolveRoutingPolicy(
  routing?: RoutingConfig,
  options: { envPreset?: RoutingPreset; tokenPreset?: RoutingPreset } = {},
): ResolvedRoutingPolicy {
  if (options.tokenPreset) {
    return { ...PRESET_POLICIES[options.tokenPreset] };
  }
  const preset = options.envPreset ?? routing?.preset ?? "balanced";
  const base = PRESET_POLICIES[preset];
  if (options.envPreset && options.envPreset !== routing?.preset) return { ...base };
  return {
    preset,
    defaultSearchQuality: routing?.defaultSearchQuality ?? base.defaultSearchQuality,
    defaultFetchQuality: routing?.defaultFetchQuality ?? base.defaultFetchQuality,
    autoCrossCheck: routing?.autoCrossCheck ?? base.autoCrossCheck,
    searchHedgeMs: routing?.searchHedgeMs ?? base.searchHedgeMs,
    fetchHedgeMs: routing?.fetchHedgeMs ?? base.fetchHedgeMs,
    keylessPolicy: base.keylessPolicy,
    allowancePolicy: routing?.allowancePolicy ?? base.allowancePolicy,
  };
}
const SHAPING_FIELDS = new Set(["maxDescriptionChars", "maxParamDescriptionChars"]);
const CACHE_FIELDS = new Set(["enabled", "searchTtlSeconds", "newsTtlSeconds", "fetchTtlSeconds", "maxEntries", "maxTotalBytes"]);
const INTEGRATION_FIELDS = {
  rest: new Set(["kind", "adapter", "baseUrl", "timeoutMs"]),
  remote_mcp: new Set(["kind", "url", "auth", "headers", "timeoutMs", "idleTimeoutMs"]),
  stdio_mcp: new Set(["kind", "command", "args", "envKey", "env", "timeoutMs", "idleTimeoutMs"]),
};

function knownFields(record: object, fields: ReadonlySet<string>) {
  return Object.fromEntries(Object.entries(record).filter(([name]) => fields.has(name)));
}

function keyRefSummary(provider: ProviderConfig) {
  const counts = { env: 0, file: 0, hushkey: 0, plaintext: 0 };
  provider.keys.forEach((key, slot) => {
    const ref = provider.keyRefs?.[slot];
    if (ref?.startsWith("env:")) counts.env++;
    else if (ref?.startsWith("file:")) counts.file++;
    else if (ref?.startsWith("hushkey:")) counts.hushkey++;
    else if (key.trim()) counts.plaintext++;
  });
  return counts;
}

const TOOL_POLICY_FIELDS = new Set(["allow", "deny", "descriptions"]);
// Provider options that some adapter actually reads. Everything else is dead weight.
export const CONSUMED_OPTIONS: Readonly<Record<string, readonly string[]>> = DERIVED_CONSUMED_OPTIONS;
const PROVIDER_FIELDS = new Set([
  "enabled", "automatic", "manualOnly", "auto", "keys", "integration", "toolPolicy", "options",
  "strategy", "defaultTier", "paidTools", "billingAccounts",
]);

export interface LoadedConfig {
  config: ToolkitConfig;
  /** Non-fatal observations: legacy format, dead fields. Surfaced as startup warnings. */
  notes: string[];
}

export interface NormalizeConfigOptions {
  /** When false, validate env:/file: syntax without requiring local env vars or secret files (used by migrateConfig). */
  resolveSecrets?: boolean;
}

export function defaultConfigPath(): string {
  if (process.env.SEARCH_TOOLKIT_CONFIG) return resolve(process.env.SEARCH_TOOLKIT_CONFIG);
  if (process.platform === "win32") {
    // AppData/Local is transparently virtualized for packaged Windows apps.
    // A home-relative path is visible to packaged Codex and ordinary CLI/Claude
    // processes as the same physical file.
    return resolve(homedir(), ".config/search-toolkit/providers.json");
  }
  const configHome = process.env.XDG_CONFIG_HOME ?? resolve(homedir(), ".config");
  return resolve(configHome, "search-toolkit/providers.json");
}

export function exampleConfigPath(): string {
  return resolve(projectDir, "config.example.json");
}

function readUtf8(path: string): string {
  return readFileSync(path, "utf8").replace(/^\uFEFF/, "");
}

export function readConfigFile(path = defaultConfigPath()): unknown {
  if (!existsSync(path)) {
    throw new Error(`Search Toolkit config not found: ${path}. Import or copy ${exampleConfigPath()}.`);
  }
  return JSON.parse(readUtf8(path)) as unknown;
}

export function loadConfigWithNotes(path = defaultConfigPath(), options?: NormalizeConfigOptions): LoadedConfig {
  return normalizeConfig(readConfigFile(path), dirname(resolve(path)), options);
}

function resolvePathRef(rawPath: string, baseDir?: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolve(homedir(), trimmed.slice(2));
  }
  return baseDir ? resolve(baseDir, trimmed) : trimmed;
}

/** Accept v1 and v2 files and return the v2 shape the rest of the code uses. */
export function normalizeConfig(raw: unknown, baseDir?: string, options: NormalizeConfigOptions = {}): LoadedConfig {
  const record = asRecord(raw, "config");
  const version = record.version;
  if (version !== 1 && version !== 2) throw new Error(`Unsupported config version: ${String(version)}`);
  const notes: string[] = [];
  for (const field of Object.keys(record)) {
    if (!TOP_LEVEL_FIELDS.has(field)) notes.push(`config.${field} is not a recognised field and is ignored`);
  }
  if (version === 1) {
    notes.push("config uses the v1 format (automatic/manualOnly); run `search-toolkit migrate-config --write` to upgrade it");
  }
  const providersRaw = asRecord(record.providers, "providers");
  const resolveSecrets = options.resolveSecrets !== false;
  const providers: Record<string, ProviderConfig> = {};
  for (const [name, value] of Object.entries(providersRaw)) {
    providers[name] = normalizeProvider(name, asRecord(value, `${name}`), version, notes, baseDir, resolveSecrets);
  }
  const rawStatePath = typeof record.statePath === "string" ? record.statePath.trim() : "";
  const statePath = rawStatePath ? resolvePathRef(rawStatePath, baseDir) : (record.statePath as string);
  const config: ToolkitConfig = { version: 2, statePath, providers };
  if (record.profile !== undefined) config.profile = record.profile as NonNullable<ToolkitConfig["profile"]>;
  if (record.routing !== undefined) {
    const routingRaw = asRecord(record.routing, "routing");
    for (const field of Object.keys(routingRaw)) {
      if (!ROUTING_FIELDS.has(field)) notes.push(`routing.${field} is not a recognised field and is ignored`);
    }
    config.routing = Object.fromEntries(
      Object.entries(routingRaw).filter(([field]) => ROUTING_FIELDS.has(field)),
    ) as RoutingConfig;
  }
  if (record.shaping !== undefined) config.shaping = record.shaping as NonNullable<ToolkitConfig["shaping"]>;
  if (record.cache !== undefined) config.cache = record.cache as NonNullable<ToolkitConfig["cache"]>;
  if (record.secrets !== undefined) {
    const secretsRaw = asRecord(record.secrets, "secrets");
    for (const field of Object.keys(secretsRaw)) {
      if (!SECRETS_FIELDS.has(field)) notes.push(`secrets.${field} is not a recognised field and is ignored`);
    }
    config.secrets = Object.fromEntries(
      Object.entries(secretsRaw).filter(([field]) => SECRETS_FIELDS.has(field)),
    ) as SecretsConfig;
  }
  validateConfig(config);
  return { config, notes };
}

function normalizeProvider(
  name: string,
  raw: Record<string, unknown>,
  version: unknown,
  notes: string[],
  baseDir: string | undefined,
  resolveSecrets: boolean,
): ProviderConfig {
  for (const field of Object.keys(raw)) {
    if (!PROVIDER_FIELDS.has(field)) notes.push(`${name}.${field} is not a recognised field and is ignored`);
  }
  let auto: AutoCapability[];
  if (version === 1) {
    const automatic = raw.automatic === true && raw.manualOnly !== true;
    auto = automatic ? ["search", "images"] : [];
    if (FETCH_CAPABLE.has(name) && raw.manualOnly !== true && (automatic || name === "firecrawl")) auto = [...auto, "fetch"];
  } else {
    if (!Array.isArray(raw.auto) || raw.auto.some((item) => !CAPABILITIES.includes(item as AutoCapability))) {
      throw new Error(`${name}.auto must be an array drawn from ${CAPABILITIES.join(", ")}`);
    }
    auto = raw.auto as AutoCapability[];
  }
  const options = raw.options && typeof raw.options === "object" && !Array.isArray(raw.options)
    ? raw.options as Record<string, unknown>
    : undefined;
  const integration = raw.integration as ProviderConfig["integration"];
  if (!integration || typeof integration !== "object") throw new Error(`${name}.integration must be an object`);
  const consumed = integration?.kind === "rest" ? CONSUMED_OPTIONS[integration.adapter] ?? [] : [];
  const unused = Object.keys(options ?? {}).filter((key) => !consumed.includes(key));
  if (unused.length) notes.push(`${name}.options.{${unused.join(",")}} is never read by this server`);
  const enabled = raw.enabled === true;
  const { keys, keyRefs, keyMeta } = normalizeKeys(name, raw.keys, enabled && resolveSecrets, notes, baseDir);
  const provider: ProviderConfig = { enabled, auto, keys, integration };
  if (keyRefs.some((ref) => ref !== undefined)) provider.keyRefs = keyRefs;
  if (keyMeta.some((meta) => Object.keys(meta).length)) provider.keyMeta = keyMeta;
  const def = providerDefinitionFor(name, { enabled, auto, keys, integration });
  if (raw.strategy !== undefined) provider.strategy = raw.strategy as KeyStrategy;
  else if (def?.pool?.defaultStrategy) provider.strategy = def.pool.defaultStrategy;
  if (raw.defaultTier !== undefined) provider.defaultTier = raw.defaultTier as KeyTier;
  if (raw.paidTools !== undefined) provider.paidTools = raw.paidTools as string[];
  if (raw.billingAccounts !== undefined) {
    if (!def?.quota?.supportsBillingAccounts) {
      throw new Error(`${name}.billingAccounts is supported by Exa and Parallel`);
    }
    const accounts = asRecord(raw.billingAccounts, `${name}.billingAccounts`);
    provider.billingAccounts = Object.fromEntries(Object.entries(accounts).map(([account, reference]) => {
      const label = `${name}.billingAccounts.${account}`;
      if (!ACCOUNT_ID_RE.test(account) || typeof reference !== "string") {
        throw new Error(`${label} must be an env:, file:, or hushkey: reference`);
      }
      const { ref } = resolveKeyRef(reference, false, label, baseDir);
      if (ref === undefined) throw new Error(`${label} must be an env:, file:, or hushkey: reference`);
      return [account, ref];
    }));
    if (baseDir) provider.billingBaseDir = baseDir;
  }
  if (raw.toolPolicy !== undefined) provider.toolPolicy = raw.toolPolicy as NonNullable<ProviderConfig["toolPolicy"]>;
  if (options && consumed.length) {
    const kept = Object.fromEntries(Object.entries(options).filter(([key]) => consumed.includes(key)));
    if (Object.keys(kept).length) provider.options = kept;
  }
  return provider;
}

export function loadBillingCredential(config: ProviderConfig, account: string, reference: string): string {
  return resolveKeyRef(reference, true, `billingAccounts.${account}`, config.billingBaseDir).value;
}

/**
 * Resolve `env:VAR_NAME` and `file:/path/to/secret` indirections so credentials
 * do not need to sit in plaintext inside providers.json. Disabled providers and
 * offline config migrations skip env/file reads so paused or portable entries
 * stay valid and never fail on unreadable paths.
 */
function resolveKeyRef(
  rawKey: string,
  shouldResolve: boolean,
  label: string,
  baseDir?: string,
): { value: string; ref?: string } {
  const trimmed = rawKey.trim();
  if (trimmed.startsWith("hushkey:")) {
    if (!HUSHKEY_REF_RE.test(trimmed)) {
      throw new Error(`${label} has invalid hushkey reference: ${trimmed}`);
    }
    return { value: trimmed, ref: trimmed };
  }
  if (trimmed.startsWith("env:")) {
    const varName = trimmed.slice(4).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(varName)) {
      throw new Error(`${label} has invalid env reference: ${trimmed}`);
    }
    if (!shouldResolve) return { value: trimmed, ref: trimmed };
    const envVal = process.env[varName]?.trim();
    if (!envVal) throw new Error(`${label}: environment variable ${varName} is not set`);
    if (/[\r\n]/.test(envVal)) throw new Error(`${label}: resolved key from ${varName} contains newline characters`);
    return { value: envVal, ref: trimmed };
  }
  if (trimmed.startsWith("file:")) {
    const filePath = trimmed.slice(5).trim();
    if (!filePath) throw new Error(`${label} has empty file reference`);
    if (!shouldResolve) return { value: trimmed, ref: trimmed };
    const resolved = filePath.startsWith("~/") || filePath.startsWith("~\\")
      ? resolve(homedir(), filePath.slice(2))
      : resolve(baseDir ?? process.cwd(), filePath);
    if (!existsSync(resolved)) throw new Error(`${label}: secret file not found: ${resolved}`);
    const contents = readUtf8(resolved).trim();
    if (!contents) throw new Error(`${label}: secret file is empty: ${resolved}`);
    if (/[\r\n]/.test(contents)) throw new Error(`${label}: secret file contains newline characters`);
    return { value: contents, ref: trimmed };
  }
  if (/[\r\n]/.test(trimmed)) throw new Error(`${label}: key contains newline characters`);
  return { value: trimmed };
}

/**
 * A key is either its plain string (or `env:VAR` / `file:PATH`) or
 * `{ key, tier?, label?, allowTools?, denyTools? }`. Both shapes become a plain
 * key list plus parallel references and annotations.
 */
function normalizeKeys(
  name: string,
  raw: unknown,
  shouldResolve: boolean,
  notes: string[],
  baseDir?: string,
): { keys: string[]; keyRefs: Array<string | undefined>; keyMeta: KeyMeta[] } {
  if (!Array.isArray(raw)) throw new Error(`${name}.keys must be an array`);
  const keys: string[] = [];
  const keyRefs: Array<string | undefined> = [];
  const keyMeta: KeyMeta[] = [];
  raw.forEach((entry, slot) => {
    const label = `${name}.keys[${slot}]`;
    if (typeof entry === "string") {
      const resolved = resolveKeyRef(entry, shouldResolve, label, baseDir);
      keys.push(resolved.value);
      keyRefs.push(resolved.ref);
      keyMeta.push({});
      return;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || typeof (entry as { key?: unknown }).key !== "string") {
      throw new Error(`${label} must be a string or an object with a string key`);
    }
    const record = entry as Record<string, unknown>;
    for (const field of Object.keys(record)) {
      if (!KEY_FIELDS.has(field)) notes.push(`${label}.${field} is not a recognised field and is ignored`);
    }
    const meta: KeyMeta = {};
    if (record.renewable !== undefined) {
      if (typeof record.renewable !== "boolean") throw new Error(`${label}.renewable must be a boolean`);
      meta.renewable = record.renewable;
    }
    if (record.tier !== undefined) {
      if (!TIERS.includes(record.tier as KeyTier)) throw new Error(`${label}.tier must be "free" or "paid"`);
      meta.tier = record.tier as KeyTier;
    }
    if (record.label !== undefined) {
      if (typeof record.label !== "string") throw new Error(`${label}.label must be a string`);
      meta.label = record.label;
    }
    if (record.account !== undefined) {
      if (typeof record.account !== "string" || !ACCOUNT_ID_RE.test(record.account)) {
        throw new Error(`${label}.account must match /^[a-zA-Z0-9_-]{1,64}$/`);
      }
      meta.account = record.account;
    }
    for (const field of ["allowTools", "denyTools"] as const) {
      if (record[field] === undefined) continue;
      meta[field] = toolNames(record[field], `${label}.${field}`);
    }
    const resolved = resolveKeyRef(record.key as string, shouldResolve, label, baseDir);
    keys.push(resolved.value);
    keyRefs.push(resolved.ref);
    keyMeta.push(meta);
  });
  return { keys, keyRefs, keyMeta };
}

function toolNames(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new Error(`${label} must contain non-blank tool names`);
  }
  return value as string[];
}

/** The written form of one key: a bare string unless it carries annotations. */
function keyDocument(key: string, meta: KeyMeta | undefined): unknown {
  return meta && Object.keys(meta).length ? { key, ...meta } : key;
}

/**
 * Produce a clean v2 document from any readable config: legacy switches become
 * `auto`, and options no adapter reads are dropped. Preserves `env:`/`file:` refs
 * without requiring them to be resolvable on the machine running migration.
 */
export function migrateConfig(raw: unknown, baseDir?: string): { document: Record<string, unknown>; changes: string[] } {
  const { config, notes } = normalizeConfig(raw, baseDir, { resolveSecrets: false });
  const source = asRecord(raw, "config");
  const rawStatePath = typeof source.statePath === "string" && source.statePath.trim() ? source.statePath.trim() : config.statePath;
  const changes = notes.filter((note) => !note.startsWith("config uses the v1 format"));
  if (source.version === 1) changes.unshift("version 1 → 2: automatic/manualOnly replaced by auto[] (exa, tavily, firecrawl, linkup, anysearch, parallel, you also get fetch where they were automatic or Firecrawl)");
  const legacyMonidCli = typeof config.providers.monid?.options?.hushkeyCli === "string"
    ? config.providers.monid.options.hushkeyCli
    : undefined;
  let migratedSecrets = config.secrets ? { ...config.secrets } : undefined;
  if (legacyMonidCli && !migratedSecrets?.hushkeyCli) {
    migratedSecrets = { ...migratedSecrets, hushkeyCli: legacyMonidCli };
    changes.push("monid.options.hushkeyCli moved to top-level secrets.hushkeyCli");
  } else if (legacyMonidCli) {
    changes.push("Removed redundant monid.options.hushkeyCli and retained secrets.hushkeyCli");
  }
  const providers = Object.fromEntries(Object.entries(config.providers).map(([name, provider]) => {
    const nextOptions = legacyMonidCli && name === "monid" && provider.options
      ? Object.fromEntries(Object.entries(provider.options).filter(([key]) => key !== "hushkeyCli"))
      : provider.options;
    return [name, {
      enabled: provider.enabled,
      auto: provider.auto,
      ...(provider.strategy ? { strategy: provider.strategy } : {}),
      ...(provider.defaultTier ? { defaultTier: provider.defaultTier } : {}),
      keys: provider.keys.map((key, slot) => keyDocument(provider.keyRefs?.[slot] ?? key, provider.keyMeta?.[slot])),
      ...(provider.paidTools ? { paidTools: provider.paidTools } : {}),
      ...(provider.billingAccounts ? { billingAccounts: provider.billingAccounts } : {}),
      integration: provider.integration,
      ...(provider.toolPolicy ? { toolPolicy: provider.toolPolicy } : {}),
      ...(nextOptions && Object.keys(nextOptions).length ? { options: nextOptions } : {}),
    }];
  }));
  return {
    document: {
      version: 2,
      statePath: rawStatePath,
      ...(config.profile ? { profile: config.profile } : {}),
      ...(config.routing ? { routing: config.routing } : {}),
      ...(config.shaping ? { shaping: config.shaping } : {}),
      ...(config.cache ? { cache: config.cache } : {}),
      ...(migratedSecrets ? { secrets: migratedSecrets } : {}),
      providers,
    },
    changes,
  };
}

export function validateConfig(config: ToolkitConfig): void {
  if (config.version !== 2) throw new Error(`Unsupported config version: ${String(config.version)}`);
  if (!config.statePath || typeof config.statePath !== "string" || !config.statePath.trim()) throw new Error("statePath is required");
  if (!config.providers || typeof config.providers !== "object") throw new Error("providers is required");
  if (config.profile !== undefined && config.profile !== "full" && config.profile !== "curated" && config.profile !== "lean") {
    throw new Error("profile must be \"full\", \"curated\", or \"lean\"");
  }
  if (config.routing !== undefined) validateRouting(config.routing);
  if (config.shaping !== undefined) validateShaping(config.shaping);
  if (config.cache !== undefined) validateCache(config.cache);
  if (config.secrets !== undefined) validateSecrets(config.secrets);
  for (const [name, provider] of Object.entries(config.providers)) validateProvider(name, provider, config.secrets);
}

export function parseLoopbackHushkeyUrl(raw: unknown, label = "secrets.hushkeyUrl"): URL {
  if (typeof raw !== "string" || !raw.trim() || /[\r\n\0]/.test(raw)) {
    throw new Error(`${label} must be a valid loopback http(s) URL (127.0.0.1, localhost, or [::1])`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error(`${label} must be a valid loopback http(s) URL (127.0.0.1, localhost, or [::1])`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label} must be a valid loopback http(s) URL (127.0.0.1, localhost, or [::1])`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not contain inline credentials`);
  }
  if (!LOOPBACK_HUSHKEY_HOSTS.has(parsed.hostname)) {
    throw new Error(`${label} must use a loopback host (127.0.0.1, localhost, or [::1])`);
  }
  if (parsed.search || parsed.hash || raw.includes("?") || raw.includes("#")) {
    throw new Error(`${label} must not contain query parameters or a fragment`);
  }
  return parsed;
}

export function resolveHushkeyTokenFilePath(raw: unknown, label = "secrets.hushkeyTokenFile"): string {
  if (typeof raw !== "string") {
    throw new Error(`${label} must be an absolute path`);
  }
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    throw new Error(`${label} must be an absolute path`);
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    const rest = trimmed.slice(2).trim();
    if (!rest) throw new Error(`${label} must be an absolute path`);
    return resolve(homedir(), rest);
  }
  if (!isAbsolute(trimmed)) {
    throw new Error(`${label} must be an absolute path`);
  }
  return trimmed;
}

function validateSecrets(secrets: SecretsConfig): void {
  if (!secrets || typeof secrets !== "object" || Array.isArray(secrets)) throw new Error("secrets must be an object");
  if (secrets.hushkeyCli !== undefined && (typeof secrets.hushkeyCli !== "string" || !isAbsolute(secrets.hushkeyCli))) {
    throw new Error("secrets.hushkeyCli must be an absolute path");
  }
  if (secrets.hushkeyUrl !== undefined) {
    parseLoopbackHushkeyUrl(secrets.hushkeyUrl, "secrets.hushkeyUrl");
  }
  if (secrets.hushkeyTokenFile !== undefined) {
    resolveHushkeyTokenFilePath(secrets.hushkeyTokenFile, "secrets.hushkeyTokenFile");
  }
  if (secrets.hushkeyFallback !== undefined && !["none", "stdio"].includes(secrets.hushkeyFallback)) {
    throw new Error('secrets.hushkeyFallback must be "none" or "stdio"');
  }
  if (secrets.hushkeyMode !== undefined && !HUSHKEY_MODES.has(secrets.hushkeyMode)) {
    throw new Error('secrets.hushkeyMode must be "auto", "mcp", or "env"');
  }
  if (secrets.hushkeyTimeoutMs !== undefined) {
    validateTimeoutMs(secrets.hushkeyTimeoutMs, "secrets.hushkeyTimeoutMs", 120_000);
  }
}

function validateRouting(routing: NonNullable<ToolkitConfig["routing"]>): void {
  if (!routing || typeof routing !== "object" || Array.isArray(routing)) throw new Error("routing must be an object");
  if (routing.allowancePolicy !== undefined && !["off", "balanced", "aggressive"].includes(routing.allowancePolicy)) {
    throw new Error('routing.allowancePolicy must be "off", "balanced" or "aggressive"');
  }
  if (routing.preset !== undefined && !ROUTING_PRESETS.includes(routing.preset)) {
    throw new Error(`routing.preset must be one of ${ROUTING_PRESETS.join(", ")}`);
  }
  if (routing.defaultSearchQuality !== undefined && !QUALITIES.has(routing.defaultSearchQuality)) {
    throw new Error('routing.defaultSearchQuality must be "balanced" or "max"');
  }
  if (routing.defaultFetchQuality !== undefined && !QUALITIES.has(routing.defaultFetchQuality)) {
    throw new Error('routing.defaultFetchQuality must be "balanced" or "max"');
  }
  if (routing.autoCrossCheck !== undefined && typeof routing.autoCrossCheck !== "boolean") {
    throw new Error("routing.autoCrossCheck must be a boolean");
  }
  if (routing.refreshAllowances !== undefined && typeof routing.refreshAllowances !== "boolean") {
    throw new Error("routing.refreshAllowances must be a boolean");
  }
  if (routing.searchHedgeMs !== undefined && (!Number.isInteger(routing.searchHedgeMs) || routing.searchHedgeMs < 0 || routing.searchHedgeMs > 30_000)) {
    throw new Error("routing.searchHedgeMs must be an integer from 0 to 30000");
  }
  if (routing.fetchHedgeMs !== undefined && (!Number.isInteger(routing.fetchHedgeMs) || routing.fetchHedgeMs < 0 || routing.fetchHedgeMs > 60_000)) {
    throw new Error("routing.fetchHedgeMs must be an integer from 0 to 60000");
  }
}

function validateShaping(shaping: NonNullable<ToolkitConfig["shaping"]>): void {
  if (!shaping || typeof shaping !== "object" || Array.isArray(shaping)) throw new Error("shaping must be an object");
  for (const field of ["maxDescriptionChars", "maxParamDescriptionChars"] as const) {
    const value = shaping[field];
    if (value !== undefined && (!Number.isInteger(value) || value < 0 || value > 100_000)) {
      throw new Error(`shaping.${field} must be an integer from 0 to 100000`);
    }
  }
}

function validateCache(cache: NonNullable<ToolkitConfig["cache"]>): void {
  if (!cache || typeof cache !== "object" || Array.isArray(cache)) throw new Error("cache must be an object");
  if (cache.enabled !== undefined && typeof cache.enabled !== "boolean") throw new Error("cache.enabled must be a boolean");
  for (const field of ["searchTtlSeconds", "newsTtlSeconds", "fetchTtlSeconds"] as const) {
    const value = cache[field];
    if (value !== undefined && (!Number.isInteger(value) || value < 0 || value > 86_400)) {
      throw new Error(`cache.${field} must be an integer from 0 to 86400`);
    }
  }
  if (cache.maxEntries !== undefined && (!Number.isInteger(cache.maxEntries) || cache.maxEntries < 0 || cache.maxEntries > 100_000)) {
    throw new Error("cache.maxEntries must be an integer from 0 to 100000");
  }
  if (cache.maxTotalBytes !== undefined && (!Number.isInteger(cache.maxTotalBytes) || cache.maxTotalBytes < 0 || cache.maxTotalBytes > 1_073_741_824)) {
    throw new Error("cache.maxTotalBytes must be an integer from 0 to 1073741824");
  }
}

function validateHttpUrl(raw: unknown, label: string): void {
  if (typeof raw !== "string" || !raw.trim()) throw new Error(`${label} must be a valid http(s) URL`);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${label} must be a valid http(s) URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label} must be a valid http(s) URL`);
  }
}

function validateStringRecord(value: unknown, label: string, rejectNewlines = false): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a string-to-string object`);
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v !== "string") throw new Error(`${label}.${k} must be a string`);
    if (rejectNewlines && /[\r\n]/.test(v)) throw new Error(`${label}.${k} must not contain newline characters`);
  }
}

function validateTimeoutMs(value: number | undefined, field: string, maximum = 300_000): void {
  if (value !== undefined && (!Number.isInteger(value) || value < 1_000 || value > maximum)) {
    throw new Error(`${field} must be an integer from 1000 to ${maximum}`);
  }
}

function validateIdleTimeoutMs(value: number | undefined, field: string): void {
  if (value !== undefined && (!Number.isInteger(value) || value < 0 || value > 86_400_000)) {
    throw new Error(`${field} must be an integer from 0 to 86400000`);
  }
}

function validateIntegration(name: string, integration: ProviderConfig["integration"]): void {
  if (!integration || typeof integration !== "object" || Array.isArray(integration)) {
    throw new Error(`${name}.integration must be an object`);
  }
  if (integration.kind === "rest") {
    if (!KNOWN_REST_ADAPTERS.has(integration.adapter)) {
      throw new Error(`${name}.integration.adapter is unknown: ${String(integration.adapter)}`);
    }
    if (integration.baseUrl !== undefined) {
      validateHttpUrl(integration.baseUrl, `${name}.integration.baseUrl`);
    }
    validateTimeoutMs(integration.timeoutMs, `${name}.integration.timeoutMs`);
    return;
  }
  if (integration.kind === "remote_mcp") {
    if (typeof integration.url !== "string" || !integration.url.trim()) {
      throw new Error(`${name}.integration.url is required`);
    }
    validateHttpUrl(integration.url, `${name}.integration.url`);
    const auth = integration.auth as { kind?: unknown; name?: unknown } | undefined;
    if (!auth || typeof auth !== "object" || typeof auth.kind !== "string" || !KNOWN_AUTH_KINDS.has(auth.kind)) {
      throw new Error(`${name}.integration.auth.kind must be one of header, bearer, query, none`);
    }
    if ((auth.kind === "header" || auth.kind === "query") && (typeof auth.name !== "string" || !auth.name.trim())) {
      throw new Error(`${name}.integration.auth.name is required for ${auth.kind} auth`);
    }
    if (integration.headers !== undefined) {
      validateStringRecord(integration.headers, `${name}.integration.headers`, true);
    }
    validateTimeoutMs(integration.timeoutMs, `${name}.integration.timeoutMs`);
    validateIdleTimeoutMs(integration.idleTimeoutMs, `${name}.integration.idleTimeoutMs`);
    return;
  }
  if (integration.kind === "stdio_mcp") {
    if (typeof integration.command !== "string" || !integration.command.trim()) {
      throw new Error(`${name}.integration.command is required`);
    }
    if (!Array.isArray(integration.args) || integration.args.some((arg) => typeof arg !== "string")) {
      throw new Error(`${name}.integration.args must be a string array`);
    }
    if (typeof integration.envKey !== "string" || !integration.envKey.trim()) {
      throw new Error(`${name}.integration.envKey is required`);
    }
    if (integration.env !== undefined) {
      validateStringRecord(integration.env, `${name}.integration.env`);
    }
    validateTimeoutMs(integration.timeoutMs, `${name}.integration.timeoutMs`);
    validateIdleTimeoutMs(integration.idleTimeoutMs, `${name}.integration.idleTimeoutMs`);
    return;
  }
  throw new Error(`${name}.integration.kind must be "remote_mcp", "stdio_mcp", or "rest"`);
}

function validateProvider(name: string, provider: ProviderConfig, secrets?: SecretsConfig): void {
  if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error(`Invalid provider name: ${name}`);
  validateIntegration(name, provider.integration);
  if (!Array.isArray(provider.keys)) throw new Error(`${name}.keys must be an array`);
  const def = providerDefinitionFor(name, provider);
  const isMonidName = name === "monid";
  const isMonidAdapter = provider.integration.kind === "rest" && provider.integration.adapter === "monid";
  if (isMonidName !== isMonidAdapter) throw new Error("Use the reserved monid provider with its REST adapter");
  if (def?.security?.forbidCustomBaseUrl && provider.integration.kind === "rest" && provider.integration.baseUrl !== undefined) {
    throw new Error(`${def.displayName} does not support custom API origins`);
  }
  if (def?.pool?.forcedStrategy && provider.strategy && provider.strategy !== def.pool.forcedStrategy) {
    throw new Error(`${def.displayName} requires ${def.pool.forcedStrategy} priority`);
  }
  if (isMonidAdapter && provider.options?.hushkeyCli !== undefined) {
    if (typeof provider.options.hushkeyCli !== "string" || !isAbsolute(provider.options.hushkeyCli)) {
      throw new Error("monid.options.hushkeyCli must be an absolute path");
    }
  }
  if (def?.security?.requireSecretRefs && provider.enabled && provider.keys.some((_, index) => !provider.keyRefs?.[index])) {
    throw new Error(`Use env:, file: or hushkey: references for ${def.displayName} credentials`);
  }
  // Suppress unused warning when secrets is passed for future cross-field validation.
  void secrets;
  const keylessAllowed = (provider.integration.kind === "remote_mcp" && provider.integration.auth.kind === "none")
    || (provider.integration.kind === "rest" && allowsEmptyKeysRestAdapter(provider.integration.adapter));
  if (provider.integration.kind === "rest" && isKeylessRestAdapter(provider.integration.adapter) && provider.keys.length) {
    throw new Error(`${name}.keys must be empty for keyless REST adapter ${provider.integration.adapter}`);
  }
  if (provider.enabled && provider.keys.length === 0 && !keylessAllowed) {
    throw new Error(`${name} is enabled but has no keys`);
  }
  if (provider.enabled) {
    const unique = new Set(provider.keys.map((key) => key.trim()).filter(Boolean));
    if (unique.size !== provider.keys.length) throw new Error(`${name}.keys contains blanks or duplicates`);
  } else {
    const nonBlank = provider.keys.map((key) => key.trim()).filter(Boolean);
    if (new Set(nonBlank).size !== nonBlank.length) throw new Error(`${name}.keys contains duplicates`);
  }
  if (provider.strategy !== undefined && !STRATEGIES.includes(provider.strategy)) {
    throw new Error(`${name}.strategy must be one of ${STRATEGIES.join(", ")}`);
  }
  if (provider.defaultTier !== undefined && !TIERS.includes(provider.defaultTier)) {
    throw new Error(`${name}.defaultTier must be "free" or "paid"`);
  }
  if (provider.paidTools !== undefined) toolNames(provider.paidTools, `${name}.paidTools`);
  if (provider.keyMeta !== undefined && provider.keyMeta.length !== provider.keys.length) {
    throw new Error(`${name}.keyMeta must match keys`);
  }
  provider.keyMeta?.forEach((meta, slot) => {
    if (meta.renewable !== undefined && typeof meta.renewable !== "boolean") {
      throw new Error(`${name}.keyMeta[${slot}].renewable must be a boolean`);
    }
  });
  if (provider.integration.kind === "rest" && provider.integration.adapter === "direct_markdown") {
    validateTimeoutMs(provider.options?.timeoutMs as number | undefined, `${name}.options.timeoutMs`, 15_000);
    const allowedPorts = provider.options?.allowedPorts;
    if (allowedPorts !== undefined) {
      if (!Array.isArray(allowedPorts) || allowedPorts.some((port) => !Number.isInteger(port) || (port as number) < 1 || (port as number) > 65_535)) {
        throw new Error(`${name}.options.allowedPorts must be an array of integer ports from 1 to 65535`);
      }
    }
  }
  if (provider.integration.kind === "rest" && provider.integration.adapter === "tinyfish") {
    if (provider.options?.searchBaseUrl !== undefined) {
      validateHttpUrl(provider.options.searchBaseUrl, `${name}.options.searchBaseUrl`);
    }
    if (provider.options?.fetchBaseUrl !== undefined) {
      validateHttpUrl(provider.options.fetchBaseUrl, `${name}.options.fetchBaseUrl`);
    }
  }
  if (provider.integration.kind === "rest" && provider.integration.adapter === "serper" && provider.options?.scrapeBaseUrl !== undefined) {
    validateHttpUrl(provider.options.scrapeBaseUrl, `${name}.options.scrapeBaseUrl`);
  }
  if (provider.integration.kind === "rest" && provider.integration.adapter === "grok") {
    if (provider.options?.customUrl !== undefined) {
      validateHttpUrl(provider.options.customUrl, `${name}.options.customUrl`);
    }
    if (provider.options?.reasoningEffort !== undefined) {
      const effort = typeof provider.options.reasoningEffort === "string"
        ? provider.options.reasoningEffort.trim().toLowerCase()
        : "";
      if (!["low", "medium", "high", "xhigh"].includes(effort)) {
        throw new Error(`${name}.options.reasoningEffort must be one of low, medium, high, xhigh`);
      }
    }
  }
  for (const [policyName, values] of Object.entries(provider.toolPolicy ?? {})) {
    if (!TOOL_POLICY_FIELDS.has(policyName)) {
      throw new Error(`${name}.toolPolicy.${policyName} is not a recognised field (expected allow, deny, or descriptions)`);
    }
    if (policyName === "descriptions") {
      if (!values || typeof values !== "object" || Array.isArray(values)
        || Object.values(values).some((text) => typeof text !== "string")) {
        throw new Error(`${name}.toolPolicy.descriptions must map tool names to strings`);
      }
      continue;
    }
    if (!Array.isArray(values) || values.some((value) => typeof value !== "string" || !value.trim())) {
      throw new Error(`${name}.toolPolicy.${policyName} must contain non-blank tool names`);
    }
    if (new Set(values).size !== values.length) {
      throw new Error(`${name}.toolPolicy.${policyName} contains duplicates`);
    }
  }
}

export interface ConfigReport {
  errors: string[];
  warnings: string[];
}

/** Offline lint. Validate independent fields even if another section is malformed. */
export function validateConfigReport(raw: unknown, baseDir?: string): ConfigReport {
  const errors = new Set<string>();
  const warnings = new Set<string>();
  const result = () => ({ errors: [...errors], warnings: [...warnings] });
  const check = (path: string, fn: () => void) => {
    try { fn(); }
    catch (error) {
      const message = error instanceof Error ? error.message : "invalid value";
      errors.add(`${path}: ${message.replace(/(invalid (?:env|hushkey) reference|adapter is unknown):.*$/, "$1")}`);
    }
  };
  const record = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  const warnUnknown = (path: string, source: Record<string, unknown>, fields: ReadonlySet<string>) => {
    for (const key of Object.keys(source)) {
      if (!fields.has(key)) warnings.add(`${path}.${key}: unknown field`);
    }
  };
  if (!record(raw)) {
    errors.add("$: config must be an object");
    return result();
  }
  warnUnknown("$", raw, TOP_LEVEL_FIELDS);
  if (raw.version !== 1 && raw.version !== 2) errors.add("$.version: expected 1 or 2");
  if (raw.version === 1) warnings.add("$.version: migrate legacy automatic/manualOnly settings to auto");
  if (typeof raw.statePath !== "string" || !raw.statePath.trim()) errors.add("$.statePath: required");
  if (raw.profile !== undefined && !["lean", "full", "curated"].includes(String(raw.profile))) errors.add("$.profile: invalid profile");
  for (const [key, fields, validate] of [
    ["routing", ROUTING_FIELDS, validateRouting], ["cache", CACHE_FIELDS, validateCache],
    ["shaping", SHAPING_FIELDS, validateShaping], ["secrets", SECRETS_FIELDS, validateSecrets],
  ] as const) {
    const section = raw[key];
    if (section === undefined) continue;
    if (!record(section)) {
      errors.add(`$.${key}: expected an object`);
      continue;
    }
    warnUnknown(`$.${key}`, section, fields);
    for (const [field, value] of Object.entries(section)) check(`$.${key}.${field}`, () => validate({ [field]: value }));
  }
  const secrets = record(raw.secrets) ? raw.secrets : {};
  if (secrets.hushkeyTokenFile && !secrets.hushkeyUrl) errors.add("$.secrets.hushkeyTokenFile: requires hushkeyUrl");
  if (!record(raw.providers)) {
    errors.add("$.providers: required object");
    return result();
  }
  const monid = raw.providers.monid;
  const legacyCli = record(monid) && record(monid.options) && monid.options.hushkeyCli;
  if (secrets.hushkeyFallback === "stdio" && !secrets.hushkeyCli && !legacyCli) errors.add("$.secrets.hushkeyFallback: stdio requires hushkeyCli");
  const checkRef = (ref: unknown, path: string) => {
    if (typeof ref !== "string" || !ref.trim()) return;
    if (ref.trim().startsWith("hushkey:") && secrets.hushkeyMode !== "env" && !secrets.hushkeyCli && !legacyCli && !secrets.hushkeyUrl) {
      warnings.add(`${path}: hushkey: needs hushkeyCli or hushkeyUrl unless supplied by the launcher environment`);
    }
    if (!/^(?:env|file|hushkey):/.test(ref.trim())) warnings.add(`${path}: plaintext key, prefer a secret reference`);
  };
  for (const [name, provider] of Object.entries(raw.providers)) {
    const path = `$.providers.${name}`;
    if (!record(provider)) {
      errors.add(`${path}: expected an object`);
      continue;
    }
    warnUnknown(path, provider, PROVIDER_FIELDS);
    if (typeof provider.enabled !== "boolean") errors.add(`${path}.enabled: expected a boolean`);
    if (raw.version !== 1 && (!Array.isArray(provider.auto) || provider.auto.some((v) => !CAPABILITIES.includes(v)))) {
      errors.add(`${path}.auto: expected an array of search, images or fetch`);
    }
    if (provider.options !== undefined && !record(provider.options)) errors.add(`${path}.options: expected an object`);
    if (provider.toolPolicy !== undefined && !record(provider.toolPolicy)) errors.add(`${path}.toolPolicy: expected an object`);
    if (provider.paidTools !== undefined) check(`${path}.paidTools`, () => toolNames(provider.paidTools, "paidTools"));
    const integration = provider.integration;
    if (record(integration)) {
      const fields = INTEGRATION_FIELDS[integration.kind as keyof typeof INTEGRATION_FIELDS];
      if (fields instanceof Set) warnUnknown(`${path}.integration`, integration, fields);
      if (integration.kind === "remote_mcp") {
        check(`${path}.integration.url`, () => validateHttpUrl(integration.url, "url"));
        if (!record(integration.auth) || !KNOWN_AUTH_KINDS.has(String(integration.auth.kind))) {
          errors.add(`${path}.integration.auth.kind: invalid authentication type`);
        }
      }
      if (integration.kind === "rest" && integration.baseUrl !== undefined) {
        check(`${path}.integration.baseUrl`, () => validateHttpUrl(integration.baseUrl, "baseUrl"));
      }
      check(`${path}.integration.timeoutMs`, () => validateTimeoutMs(integration.timeoutMs as number, "timeoutMs"));
      if (integration.kind !== "rest") check(`${path}.integration.idleTimeoutMs`, () => validateIdleTimeoutMs(integration.idleTimeoutMs as number, "idleTimeoutMs"));
      const def = providerDefinitionFor(name, { integration } as ProviderConfig);
      if ((provider.manualOnly === true || def?.routing?.manualOnly) && Array.isArray(provider.auto) && provider.auto.length) {
        errors.add(`${path}.auto: manualOnly provider cannot use automatic routing`);
      }
    }
    check(`${path}.integration`, () => validateIntegration(name, integration as ProviderConfig["integration"]));
    if (provider.strategy !== undefined && !STRATEGIES.includes(provider.strategy as KeyStrategy)) errors.add(`${path}.strategy: invalid strategy`);
    if (provider.defaultTier !== undefined && !TIERS.includes(provider.defaultTier as KeyTier)) errors.add(`${path}.defaultTier: invalid tier`);
    if (Array.isArray(provider.keys)) provider.keys.forEach((entry, i) => {
      const slot = `${path}.keys[${i}]`;
      checkRef(record(entry) ? entry.key : entry, slot);
      if (record(entry)) {
        warnUnknown(slot, entry, KEY_FIELDS);
        for (const field of Object.keys(entry)) {
          if (field === "key" || !KEY_FIELDS.has(field)) continue;
          check(`${slot}.${field}`, () => normalizeKeys(name, [{ key: entry.key, [field]: entry[field] }], false, [], baseDir));
        }
      }
      check(slot, () => normalizeKeys(name, [entry], false, [], baseDir));
    });
    else errors.add(`${path}.keys: expected an array`);
    if (record(provider.billingAccounts)) {
      for (const [id, ref] of Object.entries(provider.billingAccounts)) checkRef(ref, `${path}.billingAccounts.${id}`);
    }
    const notes: string[] = [];
    check(path, () => {
      const normalized = normalizeProvider(name, provider, raw.version, notes, baseDir, false);
      validateProvider(name, normalized);
    });
    for (const note of notes) if (note.includes("never read")) warnings.add(`$.providers.${note}`);
  }
  return result();
}

export function sanitizedConfig(config: ToolkitConfig): unknown {
  return {
    version: config.version,
    statePath: config.statePath,
    profile: config.profile ?? "full",
    ...(config.routing ? { routing: config.routing } : {}),
    ...(config.cache ? { cache: knownFields(config.cache, CACHE_FIELDS) } : {}),
    ...(config.shaping ? { shaping: knownFields(config.shaping, SHAPING_FIELDS) } : {}),
    ...(config.secrets ? { secrets: {
      hushkeyMode: config.secrets.hushkeyMode ?? "auto",
      hushkeyFallback: config.secrets.hushkeyFallback ?? "none",
      hasCli: Boolean(config.secrets.hushkeyCli), hasUrl: Boolean(config.secrets.hushkeyUrl),
      hasTokenFile: Boolean(config.secrets.hushkeyTokenFile),
    } } : {}),
    providers: Object.fromEntries(
      Object.entries(config.providers).map(([name, value]) => [name, {
        enabled: value.enabled,
        auto: value.auto,
        keyCount: value.keys.length,
        keyRefSummary: keyRefSummary(value),
        ...(value.integration.kind === "rest" ? { adapter: value.integration.adapter } : {}),
        ...(value.integration.timeoutMs !== undefined ? { timeoutMs: value.integration.timeoutMs } : {}),
        ...(value.paidTools?.length ? { paidTools: value.paidTools } : {}),
        ...(value.billingAccounts ? { billingAccounts: Object.keys(value.billingAccounts) } : {}),
        ...(value.strategy ? { strategy: value.strategy } : {}),
        ...tierCounts(value),
        integration: value.integration.kind,
        toolPolicy: value.toolPolicy,
      }]),
    ),
  };
}

/** How many keys sit on each plan, when any plan is known. Never includes key material. */
function tierCounts(provider: ProviderConfig): { tiers?: Record<string, number> } {
  const tiers: Record<string, number> = {};
  provider.keys.forEach((_, slot) => {
    const tier = provider.keyMeta?.[slot]?.tier ?? provider.defaultTier ?? "unset";
    tiers[tier] = (tiers[tier] ?? 0) + 1;
  });
  return Object.keys(tiers).length === 1 && tiers.unset ? {} : { tiers };
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}
