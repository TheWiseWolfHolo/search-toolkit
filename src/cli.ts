#!/usr/bin/env node
import { accessSync, constants, copyFileSync, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import {
  defaultConfigPath, loadConfigWithNotes, migrateConfig, normalizeConfig, readConfigFile, resolveHushkeyTokenFilePath,
  sanitizedConfig, validateConfigReport, type ConfigReport,
} from "./config.js";
import { cliExitCodeForError, InvalidRequestError, SecretUnavailableError, toActionableError } from "./errors.js";
import { redact, registerKnownSecrets } from "./provenance.js";
import type { QuotaRow } from "./quota.js";
import type { RotationStore } from "./rotation.js";
import type { ActionableErrorCode, AutoCapability, ToolkitConfig, ToolkitProfile } from "./types.js";
import { PACKAGE_VERSION } from "./version.js";

const GLOBAL_BOOLEAN_FLAGS = new Set(["json", "no-cache", "help"]);
const GLOBAL_VALUE_FLAGS = new Set(["config", "profile"]);

interface CommandFlagSpec {
  boolean?: readonly string[];
  value?: readonly string[];
  usage: string;
}

const COMMAND_SPECS: Record<string, CommandFlagSpec> = {
  help: { usage: "search-toolkit help [command]" },
  version: { usage: "search-toolkit version" },
  "migrate-config": {
    boolean: ["write"],
    usage: "search-toolkit migrate-config [--write] [--json] [--config <path>]",
  },
  config: {
    boolean: ["strict"],
    usage: "search-toolkit config [validate [--strict]] [--json] [--config <path>]",
  },
  doctor: { usage: "search-toolkit doctor [--json] [--config <path>]" },
  state: {
    boolean: ["dry-run"],
    usage: "search-toolkit state gc [--dry-run] [--json] [--config <path>]",
  },
  monid: { usage: "search-toolkit monid reconcile [--json] [--config <path>]" },
  reset: {
    boolean: ["all", "include-health"],
    usage: "search-toolkit reset <provider [slot] | --all> [--include-health] [--json]",
  },
  quota: {
    boolean: ["verbose", "force"],
    value: ["slot"],
    usage: "search-toolkit quota [provider] [--slot n] [--verbose] [--force] [--json]",
  },
  "cache-clear": { usage: "search-toolkit cache-clear [--json]" },
  tools: {
    value: ["provider", "describe"],
    usage: "search-toolkit tools [--profile full|curated|lean] [--provider <name> | --describe <tool>] [--json]",
  },
  status: {
    boolean: ["verbose", "refresh-quota"],
    usage: "search-toolkit status [--verbose] [--refresh-quota]",
  },
  search: {
    boolean: ["cross"],
    value: ["mode", "quality", "limit", "freshness", "domains", "exclude-domains", "max-chars", "max-tokens", "language"],
    usage: "search-toolkit search <query> [--mode general|exact|current|official|scholar|code|context] [--quality balanced|max] [--limit n] [--freshness day|week|month|year] [--domains a.com,b.com] [--exclude-domains x.com] [--language code] [--max-chars n] [--max-tokens n] [--cross[=false]] [--no-cache] [--json]",
  },
  images: {
    value: ["limit", "language", "safesearch", "image-url", "query"],
    usage: "search-toolkit images <query | image-url> [--query <text> | --image-url <url>] [--limit n] [--language code] [--safesearch strict|off] [--json]",
  },
  fetch: {
    boolean: ["include-links"],
    value: ["quality", "max-chars", "offset", "section", "continuation", "view", "find", "cursor"],
    usage: "search-toolkit fetch <url...> [--quality balanced|max] [--max-chars n] [--offset n] [--continuation hash] [--section heading] [--view content|outline] [--find query] [--cursor token] [--include-links] [--no-cache] [--json]  (up to 5 URLs)",
  },
  call: {
    value: ["input"],
    usage: "search-toolkit call <tool> [json-arguments | @file.json] [--input - | <file.json>] [--json]",
  },
  probe: {
    value: ["slot", "calls", "tool"],
    usage: "search-toolkit probe <provider> <query> [--slot n] [--calls n] [--tool name] [--json]",
  },
};

class ConfigError extends Error {}

function detectEarlyJsonFlag(argv: readonly string[]): boolean {
  let enabled = false;
  for (const token of argv) {
    if (token === "--") break;
    if (/^--json(?:=(?:true|1|yes))?$/i.test(token)) enabled = true;
    else if (/^--json=(?:false|0|no)$/i.test(token)) enabled = false;
  }
  return enabled;
}

const rawArgv = process.argv.slice(2);
let jsonErrors = detectEarlyJsonFlag(rawArgv);
try {
  const { command, explicitCommand, positional, flags } = parseCliArgv(rawArgv);
  jsonErrors = flags.has("json");
  const profile = flags.string("profile");
  if (profile !== undefined && profile !== "full" && profile !== "curated" && profile !== "lean") {
    throw new InvalidRequestError(`--profile must be "full", "curated", or "lean", got "${profile}"`);
  }
  if (flags.has("help") || (command === "help" && (explicitCommand || !flags.has("version")))) {
    const topic = explicitCommand && command !== "help" ? command : positional[0];
    if (command === "help" && positional.length > 1) usage(command);
    if (topic && !Object.hasOwn(COMMAND_SPECS, topic)) throw new InvalidRequestError(`Unknown command: ${topic}`);
    console.log(topic && topic !== "help" ? commandHelp(topic) : helpText());
  } else if (command === "version" || (flags.has("version") && !explicitCommand)) {
    if (positional.length) usage("version");
    console.log(PACKAGE_VERSION);
  } else {
    await run(command, positional, flags, profile);
  }
} catch (error) {
  const actionable = toActionableError(error, errorMessage(error));
  const code: ActionableErrorCode = error instanceof ConfigError ? "CONFIG_ERROR" : actionable.code;
  const attempts = error instanceof Error && "attempts" in error && Array.isArray(error.attempts) ? error.attempts : undefined;
  if (jsonErrors) {
    console.error(JSON.stringify({
      ok: false,
      error: {
        code,
        message: actionable.message,
        retryAfterSeconds: actionable.retryAfterSec,
        suggestion: error instanceof ConfigError ? "Run search-toolkit config validate to check the configuration." : actionable.next,
        attempts,
      },
    }, (_, value: unknown) => typeof value === "string" ? redact(value) : value));
  } else {
    console.error(actionable.message);
  }
  process.exitCode = cliExitCodeForError(code);
}

function errorMessage(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error));
}

function configError(error: unknown): Error {
  // V8 syntax errors may quote the input, including a plaintext credential.
  if (error instanceof SyntaxError) return new ConfigError("Invalid JSON in configuration file");
  const message = errorMessage(error).replace(/(invalid (?:env|hushkey) reference):.*$/, "$1");
  if (/\.keys\[\d+\]: (environment variable|secret file|resolved key)/.test(message)) return new SecretUnavailableError(message);
  return new ConfigError(message);
}

function offlineConfig(path: string): ToolkitConfig {
  try {
    return loadConfigWithNotes(path, { resolveSecrets: false }).config;
  } catch (error) {
    throw configError(error);
  }
}

function inspectConfig(path: string): ConfigReport & { raw?: unknown } {
  try {
    const raw = readConfigFile(path);
    const report = validateConfigReport(raw, dirname(resolve(path)));
    return { raw, errors: report.errors.map(redact), warnings: report.warnings.map(redact) };
  } catch (error) {
    return { errors: [configError(error).message], warnings: [] };
  }
}

function validate(path: string, options: Flags): void {
  const { errors, warnings } = inspectConfig(path);
  const ok = !errors.length && !(options.has("strict") && warnings.length);
  if (options.has("json")) {
    console.log(JSON.stringify({ ok, path, errors, warnings }, null, 2));
  } else {
    console.log(`${path}: ${ok ? "ok" : "failed"}`);
    for (const error of errors) console.log(`[error] ${error}`);
    for (const warning of warnings) console.log(`[warn] ${warning}`);
  }
  if (!ok) process.exitCode = 2;
}

interface DoctorCheck {
  name: string;
  status: "ok" | "warn" | "fail";
  message: string;
}

function isFile(path: string, mode = constants.F_OK): boolean {
  try {
    accessSync(path, mode);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function commandExists(command: string): boolean {
  const dirs = /[\\/]/.test(command) ? [""] : (process.env.PATH ?? "").split(delimiter);
  const extensions = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";") : [];
  return dirs.some((dir) => ["", ...extensions].some((ext) => isFile(resolve(dir, command + ext), constants.X_OK)));
}

async function checkReferences(config: ToolkitConfig, baseDir: string, checks: DoctorCheck[]): Promise<void> {
  const { resolveSecretsOptions } = await import("./secrets.js");
  const { hushkeyCli, hushkeyUrl, hushkeyTokenFile, hushkeyMode } = resolveSecretsOptions(config);
  const check = (name: string, ref: string) => {
    const value = ref.slice(ref.indexOf(":") + 1).trim();
    let available: boolean;
    let source: string;
    if (ref.startsWith("env:")) {
      source = `environment variable ${value}`;
      available = Boolean(process.env[value]?.trim());
    } else if (ref.startsWith("file:")) {
      source = "secret file";
      const path = /^~[\\/]/.test(value) ? resolve(homedir(), value.slice(2)) : resolve(baseDir, value);
      available = isFile(path);
    } else {
      source = "HushKey reference";
      available = hushkeyMode !== "mcp" && Boolean(process.env[value]?.trim());
      if (!available && hushkeyMode !== "env") {
        available = hushkeyUrl
          ? !hushkeyTokenFile || isFile(resolveHushkeyTokenFilePath(hushkeyTokenFile))
          : Boolean(hushkeyCli && isFile(hushkeyCli));
        if (!available && hushkeyUrl && hushkeyTokenFile) source = "HushKey token file";
      }
    }
    checks.push({ name, status: available ? "ok" : "warn", message: `${source} ${available ? "available" : "missing"}` });
  };
  for (const [name, provider] of Object.entries(config.providers)) {
    if (!provider.enabled) continue;
    provider.keyRefs?.forEach((ref, slot) => {
      if (ref) check(`${name}.keys[${slot}]`, ref);
    });
    for (const [account, ref] of Object.entries(provider.billingAccounts ?? {})) check(`${name}.billingAccounts.${account}`, ref);
    if (provider.integration.kind === "stdio_mcp") {
      const found = commandExists(provider.integration.command);
      checks.push({ name: `${name}.command`, status: found ? "ok" : "fail", message: found ? "executable found" : "executable not found" });
    }
  }
}

async function doctor(path: string, options: Flags, profile?: ToolkitProfile): Promise<void> {
  const checks: DoctorCheck[] = [];
  const summary: {
    configPath: string;
    profile?: ToolkitProfile;
    statePath?: string;
    pendingMonidRuns?: number;
    auto?: Record<AutoCapability, { count: number; providers: string[] }>;
  } = { configPath: path };
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  const supported = major >= 24 || (major === 23 && minor >= 4) || (major === 22 && minor >= 13);
  checks.push({ name: "node", status: supported ? "ok" : "fail", message: `${process.version} (requires ^22.13 or >=23.4)` });
  const sqlite = await import("node:sqlite").catch(() => undefined);
  checks.push({ name: "node:sqlite", status: sqlite ? "ok" : "fail", message: sqlite ? "available" : "unavailable" });
  const { raw, errors, warnings } = inspectConfig(path);
  checks.push({ name: "config", status: errors.length ? "fail" : "ok", message: path });
  for (const message of errors) checks.push({ name: "config", status: "fail", message });
  for (const message of warnings) checks.push({ name: "config", status: "warn", message });
  if (!errors.length) {
    const baseDir = dirname(resolve(path));
    try {
      const { config } = normalizeConfig(raw, baseDir, { resolveSecrets: false });
      const env = process.env.SEARCH_TOOLKIT_PROFILE;
      summary.profile = profile ?? (env === "full" || env === "lean" || env === "curated" ? env : config.profile ?? "full");
      const coverage = (capability: AutoCapability) => {
        const providers = Object.entries(config.providers)
          .filter(([, p]) => p.enabled && p.auto.includes(capability)).map(([name]) => name);
        checks.push({ name: capability, status: "ok", message: `${providers.length} automatic providers ${providers.join(", ")}`.trim() });
        return { count: providers.length, providers };
      };
      checks.push({ name: "profile", status: "ok", message: summary.profile });
      summary.auto = { search: coverage("search"), images: coverage("images"), fetch: coverage("fetch") };
      summary.statePath = config.statePath;
      await checkReferences(config, baseDir, checks);
    } catch (error) {
      checks.push({ name: "config", status: "fail", message: configError(error).message });
    }
  }
  const state = summary.statePath;
  if (state && sqlite) {
    try {
      if (existsSync(state)) {
        const { listPendingMonidRuns } = await import("./monid-run.js");
        const db = new sqlite.DatabaseSync(state, { readOnly: true });
        try {
          const rows = db.prepare("PRAGMA quick_check").all();
          const ok = rows.length === 1 && rows[0]?.quick_check === "ok";
          checks.push({ name: "state", status: ok ? "ok" : "fail", message: `${state} quick_check ${ok ? "ok" : "failed"}` });
          summary.pendingMonidRuns = listPendingMonidRuns(db).length;
          checks.push({ name: "monid", status: summary.pendingMonidRuns ? "warn" : "ok", message: `${summary.pendingMonidRuns} pending runs` });
        } finally {
          db.close();
        }
      } else {
        const parent = dirname(state);
        if (!statSync(parent).isDirectory()) throw new Error("State parent is not a directory");
        accessSync(parent, constants.W_OK);
        checks.push({ name: "state", status: "ok", message: `${state} absent, parent directory writable` });
        summary.pendingMonidRuns = 0;
      }
    } catch (error) {
      checks.push({ name: "state", status: "fail", message: errorMessage(error) });
    }
  }
  const ok = !checks.some((check) => check.status === "fail");
  if (options.has("json")) console.log(JSON.stringify({ ok, checks, summary }, null, 2));
  else for (const check of checks) console.log(`[${check.status}] ${check.name}: ${check.message}`);
  if (!ok) process.exitCode = 2;
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

// Mirror RotationStore.gcState without opening a writable store or migrating older databases.
function countObsoleteRows(db: DatabaseSync, active: Set<string>): number {
  let count = 0;
  for (const table of ["key_state", "plan_allowance", "provider_cursor", "provider_health", "billing_account", "tool_catalog"]) {
    if (!hasTable(db, table)) continue;
    for (const row of db.prepare(`SELECT provider, count(*) AS n FROM ${table} GROUP BY provider`).all()) {
      const name = String(row.provider);
      if (!active.has(table === "provider_health" ? name.split(":")[0]! : name)) count += Number(row.n);
    }
  }
  return count;
}

async function gc(config: ToolkitConfig, options: Flags): Promise<void> {
  const { listPendingMonidRuns } = await import("./monid-run.js");
  const dryRun = options.has("dry-run");
  const providers = Object.keys(config.providers);
  const report = { ok: true, dryRun, removedProviderRows: 0, removedExpiredCursors: 0, preservedPendingMonidRuns: 0 };
  const now = Date.now();
  if (dryRun) {
    if (existsSync(config.statePath)) {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(config.statePath, { readOnly: true });
      try {
        db.exec("BEGIN");
        report.removedProviderRows = countObsoleteRows(db, new Set(providers));
        if (hasTable(db, "fetch_cursors")) {
          report.removedExpiredCursors = Number(db.prepare("SELECT count(*) AS n FROM fetch_cursors WHERE expires_at <= ?").get(now)?.n);
        }
        report.preservedPendingMonidRuns = listPendingMonidRuns(db).length;
      } finally {
        db.close();
      }
    }
  } else {
    const { RotationStore } = await import("./rotation.js");
    const rotation = new RotationStore(config.statePath);
    try {
      rotation.stateDb().withImmediateTransaction((db) => {
        report.removedProviderRows = rotation.gcState(providers);
        if (hasTable(db, "fetch_cursors")) {
          report.removedExpiredCursors = Number(db.prepare("DELETE FROM fetch_cursors WHERE expires_at <= ?").run(now).changes);
        }
        report.preservedPendingMonidRuns = listPendingMonidRuns(db).length;
      });
    } finally {
      rotation.close();
    }
  }
  if (options.has("json")) console.log(JSON.stringify(report, null, 2));
  else console.log(`${dryRun ? "Would remove" : "Removed"} ${report.removedProviderRows} provider rows and ${report.removedExpiredCursors} expired cursors. Preserved ${report.preservedPendingMonidRuns} pending Monid runs.`);
}

async function resolveKeys(config: ToolkitConfig, providers: string[], allowPartial = false): Promise<Map<string, string>> {
  const { resolveConfigHushkeySecrets } = await import("./secrets.js");
  try {
    const { failedProviders } = await resolveConfigHushkeySecrets(config, { providers, continueOnError: allowPartial });
    return failedProviders;
  } catch (error) {
    throw new SecretUnavailableError(errorMessage(error));
  }
}

async function reconcile(path: string, options: Flags): Promise<void> {
  const config = offlineConfig(path);
  const { isUnresolvedSecretRef } = await import("./secrets.js");
  const monid = config.providers.monid;
  if (monid?.enabled) {
    await resolvePoolKeys(config, dirname(resolve(path)), ["monid"], undefined, false);
  }
  const keys = monid?.enabled ? monid.keys.filter((key) => !isUnresolvedSecretRef(key)) : [];
  registerKnownSecrets(keys);
  const { keyFingerprint, RotationStore } = await import("./rotation.js");
  const { listPendingMonidRuns, reconcileMonidRuns } = await import("./monid-run.js");
  const rotation = new RotationStore(config.statePath);
  try {
    const db = rotation.database();
    const report = keys.length ? await reconcileMonidRuns(db, keys) : { reconciled: 0, pending: listPendingMonidRuns(db), errors: 0 };
    const keyFingerprints = new Set(keys.filter((key) => key.trim()).map((key) => keyFingerprint(key)));
    const unmatchedPending = report.pending.filter((row) => !keyFingerprints.has(row.key_ref));
    const warning = unmatchedPending.length
      ? !monid?.enabled
        ? `${unmatchedPending.length} pending Monid receipt(s) could not be reconciled because provider "monid" is not enabled in ${path}.`
        : `${unmatchedPending.length} pending Monid receipt(s) could not be reconciled because no configured Monid key matches their key fingerprint.`
      : undefined;
    if (options.has("json")) {
      console.log(JSON.stringify(
        warning ? { ...report, unmatchedPending: unmatchedPending.length, warning } : report,
        null,
        2,
      ));
    } else {
      console.log(`Monid: ${report.reconciled} reconciled, ${report.pending.length} pending, ${report.errors} errors`);
      if (warning) console.error(`warning: ${warning}`);
    }
    if (report.errors) process.exitCode = 1;
  } finally {
    rotation.close();
  }
}

function checkedSlot(config: ToolkitConfig, provider: string, raw?: string): number | undefined {
  if (!Object.hasOwn(config.providers, provider)) throw new InvalidRequestError(`Unknown provider: ${provider}`);
  if (raw === undefined) return undefined;
  const count = config.providers[provider]!.keys.length;
  const slot = Number(raw);
  if (!raw.trim() || !Number.isInteger(slot) || slot < 0 || slot >= count) {
    throw new InvalidRequestError(count ? `slot must be an integer from 0 to ${count - 1}` : `${provider} has no configured keys`);
  }
  return slot;
}

async function quota(
  config: ToolkitConfig, rotation: RotationStore, options: Flags, failures: Map<string, string>, wanted?: string, slot?: number,
): Promise<void> {
  const { readAllQuotas, readQuota, quotaEndpointFor } = await import("./quota.js");
  const { resolveHushkeyCli } = await import("./secrets.js");
  const legacyMonidCli = resolveHushkeyCli(config);
  const common = {
    force: options.has("force"),
    ...(config.secrets ? { secrets: config.secrets } : {}),
    ...(legacyMonidCli ? { legacyMonidCli } : {}),
  };
  let rows: QuotaRow[];
  if (wanted && slot !== undefined) {
    const provider = config.providers[wanted]!;
    if (provider.enabled && !quotaEndpointFor(wanted, provider)) {
      throw new InvalidRequestError(`${wanted} does not support per-slot quota checks`);
    }
    // readAllQuotas only forwards provider-wide options.
    rows = await readQuota(wanted, provider, rotation, { ...common, slot });
  } else {
    rows = await readAllQuotas(config.providers, rotation, { ...common, ...(wanted ? { providers: [wanted] } : {}) });
    for (const [provider, reason] of failures) {
      rows.push({ provider, slot: null, masked: "<unresolved>", ok: false, error: redact(reason) });
    }
  }
  if (options.has("json")) {
    console.log(JSON.stringify(rows, null, 2));
  } else if (!rows.length) {
    console.log("No enabled providers with configured quota APIs.");
  } else {
    for (const row of rows) {
      const line = formatQuotaRow(row, options.has("verbose"));
      if (row.ok) console.log(line);
      else console.error(redact(line));
    }
  }
  if (rows.some((row) => !row.ok)) process.exitCode = 1;
}

// Only hydrate the requested credentials. Keep the original slot numbers and metadata for quota and rotation.
async function resolvePoolKeys(
  config: ToolkitConfig, baseDir: string, targets: string[], slot: number | undefined, allowPartial: boolean,
): Promise<Map<string, string>> {
  const providers = Object.fromEntries(targets.map((name) => {
    const { enabled, auto, keys, integration, options } = config.providers[name]!;
    return [name, { enabled, auto, integration, options, keys: slot === undefined ? keys : [keys[slot]] }];
  }));
  const scoped = { ...config, providers: { ...config.providers } };
  try {
    const resolved = normalizeConfig({ version: 2, statePath: config.statePath, providers }, baseDir).config;
    Object.assign(scoped.providers, resolved.providers);
    for (const provider of Object.values(resolved.providers)) registerKnownSecrets(provider.keys);
  } catch (error) {
    throw configError(error);
  }
  const failed = await resolveKeys(scoped, targets, allowPartial);
  for (const name of targets) {
    const keys = scoped.providers[name]!.keys;
    if (slot === undefined) config.providers[name]!.keys = keys;
    else config.providers[name]!.keys[slot] = keys[0]!;
  }
  return failed;
}

async function runStateCommand(name: "reset" | "quota" | "cache-clear", path: string, args: string[], options: Flags): Promise<void> {
  const wanted = args[0];
  const config = offlineConfig(path);
  const slot = wanted ? checkedSlot(config, wanted, name === "reset" ? args[1] : options.string("slot")) : undefined;
  const targets = wanted ? [wanted] : Object.keys(config.providers);
  const failures = name === "cache-clear" ? new Map<string, string>()
    : await resolvePoolKeys(config, dirname(resolve(path)), targets, slot, name === "quota" && !wanted);
  for (const name of failures.keys()) config.providers[name]!.enabled = false;
  const { RotationStore } = await import("./rotation.js");
  const rotation = new RotationStore(config.statePath);
  try {
    if (name === "cache-clear") {
      const { ResultCache } = await import("./cache.js");
      const cache = new ResultCache(rotation.database());
      try {
        const cleared = cache.clear();
        console.log(options.has("json") ? JSON.stringify({ ok: true, cleared }, null, 2) : `cleared ${cleared} cached results`);
      } finally {
        cache.close();
      }
      return;
    }
    rotation.adoptLegacyState(Object.fromEntries(targets.map((name) => [name, config.providers[name]!.keys])));
    if (name === "quota") return await quota(config, rotation, options, failures, wanted, slot);
    const { cleared, healthCleared } = rotation.stateDb().withImmediateTransaction(() => ({
      cleared: targets.reduce((total, name) => total + rotation.reset(name, config.providers[name]!.keys, slot), 0),
      healthCleared: options.has("include-health") ? rotation.resetProviderHealth(wanted) : undefined,
    }));
    if (options.has("json")) {
      console.log(JSON.stringify({ ok: true, provider: wanted ?? "all", slot, cleared, healthCleared }, null, 2));
    } else {
      const health = healthCleared === undefined ? "" : ` and ${healthCleared} health records`;
      console.log(`${wanted ?? "all"}: cleared ${cleared} key${cleared === 1 ? "" : "s"}${health}`);
    }
  } finally {
    rotation.close();
  }
}

function usage(name: string): never {
  throw new InvalidRequestError(`Usage: ${COMMAND_SPECS[name]!.usage}`);
}

function toolRequest(name: string, args: string[], options: Flags): { tool: string; input: Record<string, unknown> } {
  const noCache = options.has("no-cache") ? { noCache: true } : {};
  const query = args.join(" ").trim();
  switch (name) {
    case "search": {
      if (!query) usage(name);
      const includeDomains = options.csv("domains");
      const excludeDomains = options.csv("exclude-domains");
      return { tool: "search_auto", input: {
        query,
        ...optional("mode", options.string("mode")),
        ...optional("quality", options.string("quality")),
        ...optional("limit", options.number("limit")),
        ...optional("freshness", options.string("freshness")),
        ...optional("language", options.string("language")),
        ...optional("maxCharsPerResult", options.number("max-chars")),
        ...optional("maximumNumberOfTokens", options.number("max-tokens")),
        ...(includeDomains.length ? { includeDomains } : {}),
        ...(excludeDomains.length ? { excludeDomains } : {}),
        ...optional("crossCheck", options.boolean("cross")),
        ...noCache,
      } };
    }
    case "images": {
      const explicitUrl = options.string("image-url");
      const explicitQuery = options.string("query");
      if (explicitUrl && explicitQuery) throw new InvalidRequestError("Provide either --query or --image-url, not both.");
      if ((explicitUrl || explicitQuery) ? args.length : !query) usage(name);
      const imageUrl = explicitUrl ?? (!explicitQuery && /^https?:\/\/\S+$/i.test(query) ? query : undefined);
      return { tool: "search_images", input: {
        ...(imageUrl ? { imageUrl } : { query: explicitQuery ?? query }),
        ...optional("limit", options.number("limit")),
        ...optional("language", options.string("language")),
        ...optional("safesearch", options.string("safesearch")),
        ...noCache,
      } };
    }
    case "fetch":
      if (!args.length || args.length > 5) usage(name);
      return { tool: "fetch_auto", input: {
        ...(args.length === 1 ? { url: args[0] } : { urls: args }),
        ...optional("quality", options.string("quality")),
        ...optional("maxChars", options.number("max-chars")),
        ...optional("offset", options.number("offset")),
        ...optional("continuation", options.string("continuation")),
        ...optional("section", options.string("section")),
        ...optional("view", options.string("view")),
        ...optional("find", options.string("find")),
        ...optional("cursor", options.string("cursor")),
        ...optional("includeLinks", options.boolean("include-links")),
        ...noCache,
      } };
    case "call": {
      const [tool, ...rest] = args;
      if (!tool) usage(name);
      return { tool, input: readCallArguments(tool, rest, options.string("input")) };
    }
    case "probe": {
      const [provider, ...rest] = args;
      if (!provider || !rest.join(" ").trim()) usage(name);
      return { tool: "search_rotation_probe", input: {
        provider,
        query: rest.join(" ").trim(),
        ...optional("slot", options.number("slot")),
        ...optional("calls", options.number("calls")),
        ...optional("tool", options.string("tool")),
      } };
    }
    default:
      throw new InvalidRequestError(`Unknown command: ${name}`);
  }
}

async function run(name: string, args: string[], options: Flags, profile?: ToolkitProfile): Promise<void> {
  const path = options.string("config") ?? defaultConfigPath();
  switch (name) {
    case "migrate-config":
      if (args.length) usage(name);
      return migrate(options);
    case "config":
      if (args.length === 1 && args[0] === "validate") return validate(path, options);
      if (args.length || options.boolean("strict") !== undefined) usage(name);
      console.log(JSON.stringify(sanitizedConfig(offlineConfig(path)), null, 2));
      return;
    case "doctor":
      if (args.length) usage(name);
      return doctor(path, options, profile);
    case "state":
      if (args.length !== 1 || args[0] !== "gc") usage(name);
      return gc(offlineConfig(path), options);
    case "monid":
      if (args.length !== 1 || args[0] !== "reconcile") usage(name);
      return reconcile(path, options);
    case "reset":
      if (options.has("all") ? args.length : !args[0] || args.length > 2) usage(name);
      return runStateCommand(name, path, args, options);
    case "quota":
      if (args.length > 1) usage(name);
      if (options.string("slot") && !args[0]) throw new InvalidRequestError("--slot requires a <provider>");
      return runStateCommand(name, path, args, options);
    case "cache-clear":
      if (args.length) usage(name);
      return runStateCommand(name, path, args, options);
    case "tools":
    case "status":
      if (args.length || (options.string("provider") && options.string("describe"))) usage(name);
      break;
  }
  const request = name === "tools" || name === "status" ? undefined : toolRequest(name, args, options);
  const { SearchToolkit } = await import("./toolkit.js");
  let toolkit: InstanceType<typeof SearchToolkit>;
  try {
    toolkit = new SearchToolkit(path, {
      lifecycle: "oneshot",
      ...(profile ? { profile } : {}),
      ...(options.has("no-cache") ? { cache: false } : {}),
    });
  } catch (error) {
    // Configuration is loaded inside the constructor. Keep SQLite and other runtime failures distinct.
    if (error instanceof Error && "code" in error && existsSync(path)) throw error;
    throw configError(error);
  }
  try {
    if (name === "probe") checkedSlot(toolkit.config, args[0]!, options.string("slot"));
    await toolkit.initialize();
    if (name === "tools") {
      const describe = options.string("describe");
      if (describe) {
        const tool = toolkit.getTool(describe, "lean") ?? toolkit.listProviderToolsStructured().find((tool) => tool.name === describe);
        if (!tool) throw new InvalidRequestError(`Unknown tool: ${describe}`);
        console.log(JSON.stringify(tool, null, 2));
        return;
      }
      const provider = options.string("provider");
      const tools = provider ? toolkit.listProviderToolsStructured(provider) : toolkit.listTools();
      const warnings = toolkit.warnings.map(redact);
      if (options.has("json")) {
        console.log(JSON.stringify({ provider, tools, warnings }, null, 2));
      } else {
        if (provider && !tools.length) console.log("No provider tools match.");
        for (const tool of tools) {
          const readOnly = tool.annotations?.readOnlyHint === true;
          if (provider) {
            const required = new Set(tool.inputSchema.required);
            const params = Object.keys(tool.inputSchema.properties ?? {}).map((key) => key + (required.has(key) ? "*" : "?"));
            console.log(`${tool.name} [${readOnly ? "read" : "action"}] (${params.join(", ")}) ${tool.description ?? ""}`.trim());
          } else {
            console.log(`${tool.name}${readOnly ? "" : "  [action]"}`);
          }
        }
        for (const warning of warnings) console.error(`warning: ${warning}`);
      }
    } else if (name === "status") {
      if (options.has("refresh-quota")) {
        const refreshed = await toolkit.callTool(
          "search_pool_status", { verbose: options.has("verbose"), refreshQuota: true }, { isOwner: true },
        ) as { structuredContent?: unknown; content?: Array<{ text?: string }>; isError?: boolean };
        if (refreshed.isError) show(refreshed, options);
        else if (refreshed.structuredContent !== undefined) console.log(JSON.stringify(refreshed.structuredContent, null, 2));
        else console.log(refreshed.content?.[0]?.text ?? "{}");
      } else {
        console.log(JSON.stringify(toolkit.status(options.has("verbose")), null, 2));
      }
    } else if (request) {
      if (name === "call" && !toolkit.getTool(request.tool, "lean") && !toolkit.getTool(request.tool, "full")) {
        throw new InvalidRequestError(`Unknown Search Toolkit tool: ${request.tool}`);
      }
      const probeTool = options.string("tool");
      if (name === "probe" && probeTool && !toolkit.listProviderToolsStructured(args[0]).some((tool) => tool.name === probeTool)) {
        throw new InvalidRequestError(`Unknown probe tool for ${args[0]}: ${probeTool}`);
      }
      const output = await toolkit.callTool(request.tool, request.input, { isOwner: true });
      if (name === "probe") showProbe(args[0]!, output, options);
      else show(output, options);
    }
  } finally {
    await toolkit.close();
  }
}

function showProbe(provider: string, output: unknown, options: Flags): void {
  const record = output as {
    isError?: boolean;
    structuredContent?: {
      tool?: string;
      attempts?: Array<{ index?: number; slot?: number; ok?: boolean; error?: string }>;
    };
  };
  if (record.isError) return show(output, options);
  const attempts = record.structuredContent?.attempts ?? [];
  if (options.has("json") || !attempts.length) {
    console.log(JSON.stringify(output, null, 2));
  } else {
    for (const attempt of attempts) {
      const label = attempt.slot !== undefined ? `slot ${attempt.slot}` : `call ${attempt.index ?? "?"}`;
      const prefix = `${provider} (${record.structuredContent?.tool ?? "probe"}) ${label}`;
      if (attempt.ok) console.log(`${prefix}: ok`);
      else console.error(redact(`${prefix}: error: ${attempt.error ?? "failed"}`));
    }
  }
  if (attempts.some((attempt) => !attempt.ok)) process.exitCode = 1;
}

function readCallArguments(tool: string, positional: string[], inputSource: string | undefined): Record<string, unknown> {
  const read = (source: string | number) => {
    try {
      return readFileSync(source, "utf8");
    } catch (error) {
      throw new InvalidRequestError(`Cannot read arguments for ${tool}: ${errorMessage(error)}`);
    }
  };
  let rawJson: string | undefined;
  if (inputSource !== undefined) {
    if (positional.length) {
      throw new InvalidRequestError(`Pass either inline JSON arguments or --input for ${tool}, not both`);
    }
    rawJson = read(inputSource === "-" ? 0 : resolve(inputSource));
  } else if (positional.length === 1 && positional[0]?.startsWith("@") && positional[0].length > 1) {
    rawJson = read(resolve(positional[0].slice(1)));
  } else if (positional.length) {
    rawJson = positional.join(" ");
  }
  if (!rawJson || !rawJson.trim()) return {};
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawJson);
  } catch {
    throw new InvalidRequestError(`Invalid JSON arguments for ${tool}`);
  }
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
    throw new InvalidRequestError(`Arguments for ${tool} must be a JSON object`);
  }
  return decoded as Record<string, unknown>;
}

function formatQuotaRow(row: QuotaRow, verbose: boolean): string {
  if (!row.ok && row.masked === "<unresolved>" && row.slot === null) return `${row.provider}  error: ${row.error}`;
  const who = [row.tier, row.label].filter(Boolean).join(" ");
  const source = row.account ? `account ${row.account}` : row.slot === null
    ? "billing account"
    : `slot ${row.slot} ${row.masked}${who ? ` [${who}]` : ""}`;
  const fields = Object.entries(row.quota ?? {}).map(([field, value]) => `${field}=${value}`).join(" ");
  if (!row.ok) {
    return `${row.provider} ${source}  error: ${row.error ?? "unknown error"}`;
  }
  const parts: string[] = [];
  if (row.displayRemaining !== undefined && row.displayUnit) {
    parts.push(`remaining=${row.displayRemaining} ${row.displayUnit}`);
  } else if (row.remaining !== undefined) {
    parts.push(`remaining=${row.remaining}${row.unit ? ` ${row.unit}` : ""}`);
  }
  if (row.planLimit !== undefined) parts.push(`limit=${row.planLimit}`);
  if (row.billingMode === "invoice") parts.push("billing=invoice");
  if (row.billingPeriodEnd) parts.push(`resets=${row.billingPeriodEnd}`);
  if (row.lowBalance) parts.push("[LOW]");
  if (row.cached) parts.push("(cached)");
  if (verbose && fields) parts.push(fields);
  const detail = parts.join("  ").trim() || fields || "(no balance fields)";
  return `${row.provider} ${source}  ${detail}`;
}

/** Print what a model would read; --json prints the complete structured result instead. */
function show(output: unknown, options: Flags): void {
  const record = output as { content?: Array<{ type: string; text?: string }>; isError?: boolean } | undefined;
  const blocks = Array.isArray(record?.content) ? record.content : [];
  const rendered = blocks.map((block) => block.type === "text" ? block.text ?? "" : `[${block.type} content]`).join("\n\n");
  if (record?.isError) throw new Error(redact(rendered || "Tool call failed"));
  console.log(options.has("json") ? JSON.stringify(output, null, 2) : rendered);
}

async function migrate(options: Flags): Promise<void> {
  const path = options.string("config") ?? defaultConfigPath();
  const baseDir = dirname(resolve(path));
  let migration: ReturnType<typeof migrateConfig>;
  let plaintextBackupWarning: boolean;
  try {
    migration = migrateConfig(readConfigFile(path), baseDir);
    const { config } = normalizeConfig(migration.document, baseDir, { resolveSecrets: false });
    plaintextBackupWarning = Object.values(config.providers).some((provider) =>
      provider.keys.some((key, slot) => key && !provider.keyRefs?.[slot]));
  } catch (error) {
    throw configError(error);
  }
  const { document, changes } = migration;
  if (!changes.length) {
    if (options.has("json")) {
      console.log(JSON.stringify({ ok: true, path, dryRun: !options.has("write"), changes: [] }, null, 2));
    } else {
      console.log(`${path} is already a clean v2 config; nothing to change.`);
    }
    return;
  }
  if (!options.has("write")) {
    if (options.has("json")) {
      console.log(JSON.stringify({ ok: true, path, dryRun: true, changes }, null, 2));
    } else {
      for (const change of changes) console.log(`- ${change}`);
      console.log("\nDry run. Re-run with --write to back up the file and apply these changes.");
    }
    return;
  }
  const backup = `${path}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  copyFileSync(path, backup);
  const tempPath = `${path}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tempPath, `${JSON.stringify(document, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    for (let retries = 0; ; retries++) {
      try {
        renameSync(tempPath, path);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== "win32" || retries >= 5 || !["EPERM", "EBUSY", "EACCES"].includes(code ?? "")) throw error;
        await delay(50);
      }
    }
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }
  if (options.has("json")) {
    console.log(JSON.stringify({ ok: true, path, dryRun: false, changes, backup, plaintextBackupWarning }, null, 2));
  } else {
    for (const change of changes) console.log(`- ${change}`);
    console.log(`\nWrote ${path} (backup: ${backup}). Keys were not printed.`);
    if (plaintextBackupWarning) console.log("Warning: the .bak-* backup contains plaintext keys. Delete it after verifying the new config.");
  }
}

function optional(name: string, value: string | number | boolean | undefined): Record<string, unknown> {
  return value === undefined ? {} : { [name]: value };
}

interface Flags {
  has(name: string): boolean;
  boolean(name: string): boolean | undefined;
  csv(name: string): string[];
  string(name: string): string | undefined;
  number(name: string): number | undefined;
}

function parseBooleanLiteral(flagName: string, raw: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") return true;
  if (normalized === "false" || normalized === "0" || normalized === "no") return false;
  throw new InvalidRequestError(`--${flagName} expects true or false, got "${raw}"`);
}

function parseCliArgv(rawArgv: string[]): { command: string; explicitCommand: boolean; positional: string[]; flags: Flags } {
  // First pass: detect the command token (first non-flag positional before "--"), respecting global value flags.
  let command: string | undefined;
  const rest: string[] = [];
  let sawDoubleDash = false;
  for (let i = 0; i < rawArgv.length; i += 1) {
    const token = rawArgv[i] as string;
    if (sawDoubleDash) {
      rest.push(token);
      continue;
    }
    if (token === "--") {
      sawDoubleDash = true;
      rest.push(token);
      continue;
    }
    if (!command) {
      if (token === "-h" || token === "--help" || token === "-v" || token === "--version") {
        rest.push(token);
        continue;
      }
      if (token.startsWith("--")) {
        const eq = token.indexOf("=");
        const name = eq >= 0 ? token.slice(2, eq) : token.slice(2);
        rest.push(token);
        if (eq < 0 && GLOBAL_VALUE_FLAGS.has(name) && i + 1 < rawArgv.length) {
          rest.push(rawArgv[i + 1] as string);
          i += 1;
        }
        continue;
      }
      command = token;
      continue;
    }
    rest.push(token);
  }

  const resolvedCommand = command ?? "help";
  if (!Object.hasOwn(COMMAND_SPECS, resolvedCommand)) throw new InvalidRequestError(`Unknown command: ${resolvedCommand}`);
  const spec = COMMAND_SPECS[resolvedCommand]!;
  const allowVersionFlag = !command || command === "version";
  const allowedBooleans = new Set<string>([
    ...GLOBAL_BOOLEAN_FLAGS,
    ...(allowVersionFlag ? ["version"] : []),
    ...(spec.boolean ?? []),
  ]);
  const allowedValues = new Set<string>([...GLOBAL_VALUE_FLAGS, ...(spec.value ?? [])]);

  const booleans = new Map<string, boolean>();
  const values = new Map<string, string[]>();
  const positional: string[] = [];

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] as string;
    if (arg === "--") {
      positional.push(...rest.slice(i + 1));
      break;
    }
    if (arg === "-h") {
      booleans.set("help", true);
      continue;
    }
    if (arg === "-v") {
      if (!allowVersionFlag) throw new InvalidRequestError(`Unknown option -v for "${resolvedCommand}"`);
      booleans.set("version", true);
      continue;
    }
    if (!arg.startsWith("--")) {
      if (/^-[a-z]/i.test(arg)) throw new InvalidRequestError(`Unknown option ${arg} for "${resolvedCommand}"`);
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
    if (!name) {
      throw new InvalidRequestError(`Invalid flag: ${arg}`);
    }
    if (allowedBooleans.has(name)) {
      const parsed = eq < 0 || parseBooleanLiteral(name, arg.slice(eq + 1));
      if (booleans.has(name) && booleans.get(name) !== parsed) throw new InvalidRequestError(`Conflicting values for --${name}`);
      booleans.set(name, parsed);
      continue;
    }
    if (allowedValues.has(name)) {
      const value = eq >= 0 ? arg.slice(eq + 1) : rest[++i];
      if (!value?.trim() || (eq < 0 && value.startsWith("--"))) {
        throw new InvalidRequestError(`--${name} requires a value`);
      }
      const collected = values.get(name) ?? [];
      if (collected.length && name !== "domains" && name !== "exclude-domains") {
        throw new InvalidRequestError(`Duplicate option --${name}`);
      }
      collected.push(value);
      values.set(name, collected);
      continue;
    }
    const validForCommand = [...(spec.boolean ?? []), ...(spec.value ?? []), ...GLOBAL_BOOLEAN_FLAGS, ...GLOBAL_VALUE_FLAGS]
      .filter((flag) => flag !== "version")
      .map((flag) => `--${flag}`)
      .join(", ");
    throw new InvalidRequestError(`Unknown option --${name} for "${resolvedCommand}". Allowed options: ${validForCommand}`);
  }

  return {
    command: resolvedCommand,
    explicitCommand: command !== undefined,
    positional,
    flags: {
      has: (name) => booleans.get(name) === true,
      boolean: (name) => booleans.get(name),
      csv: (name) => (values.get(name) ?? []).flatMap((value) => value.split(",")).map((item) => item.trim()).filter(Boolean),
      string: (name) => values.get(name)?.[0],
      number: (name) => {
        const value = values.get(name)?.[0];
        if (value === undefined) return undefined;
        const parsed = Number(value);
        if (!Number.isFinite(parsed)) {
          throw new InvalidRequestError(`--${name} must be a finite number, got "${value}"`);
        }
        return parsed;
      },
    },
  };
}

function commandHelp(command: string): string {
  const spec = COMMAND_SPECS[command];
  return `${spec?.usage ?? `search-toolkit ${command}`}\n\nGlobal options:\n  --config <path>   Override SEARCH_TOOLKIT_CONFIG\n  --profile <p>     Override SEARCH_TOOLKIT_PROFILE (full, curated, lean)\n  --json            Print structured JSON output\n  --no-cache        Skip the result cache for this run (or set SEARCH_TOOLKIT_CACHE=off)\n  -h, --help        Show help\n`;
}

function helpText(): string {
  return `Search Toolkit ${PACKAGE_VERSION}

Commands:
  ${COMMAND_SPECS.search!.usage}
                                               --domains and --exclude-domains may be repeated
  search-toolkit images <query | image-url> [--query text | --image-url url] [--limit n] [--language code] [--safesearch strict|off]
                                               an image URL searches by image (Google Lens)
  ${COMMAND_SPECS.fetch!.usage}
  ${COMMAND_SPECS.tools!.usage}
  search-toolkit call <tool> ['{"query":"..."}' | @file.json] [--input - | <file.json>] [--json]
  search-toolkit status [--verbose] [--refresh-quota]
  ${COMMAND_SPECS.reset!.usage}
                                               clear key cool-downs and exhaustion
  ${COMMAND_SPECS.quota!.usage}
                                               remaining balance per key or configured billingAccounts (Exa, Parallel);
                                               empty keys are marked exhausted unless the provider keeps a free tier (TinyFish, Vercel)
  search-toolkit config                        sanitized config summary
  search-toolkit config validate [--strict] [--json]
                                               offline validation (--strict fails on warnings)
  ${COMMAND_SPECS.doctor!.usage}
                                               offline runtime, config, credentials and database checks
  ${COMMAND_SPECS.state!.usage}
                                               remove obsolete provider rows and expired fetch cursors
  ${COMMAND_SPECS.monid!.usage}
                                               check pending Monid runs without resubmitting them
  search-toolkit cache-clear [--json]          drop cached search and fetch results
  search-toolkit migrate-config [--write] [--json]
                                               upgrade a v1 config (dry run by default; atomic backup+write)
  search-toolkit probe <provider> <query> [--slot n] [--calls n] [--tool name] [--json]
                                               one live call per key slot; consumes quota
  search-toolkit version                       print package version
  search-toolkit help [command]                show help

Options:
  --config <path>   Override SEARCH_TOOLKIT_CONFIG
  --profile <p>     Override SEARCH_TOOLKIT_PROFILE (full, curated, lean)
  --json            Print the complete structured JSON result instead of model-readable text
  --verbose         Include detailed per-slot / billing fields (status, quota)
  --no-cache        Skip the result cache for this run (or set SEARCH_TOOLKIT_CACHE=off)
  -v, --version     Print package version
  -h, --help        Show help (works at any position; pass after a command for command usage)

Exit codes:
  0  success
  1  runtime or upstream error, including failed quota or probe entries
  2  invalid arguments, configuration or failed doctor checks
  3  rate limit, exhausted pool or quota
  4  blocked target or policy
  5  authentication or secret resolution error
`;
}
