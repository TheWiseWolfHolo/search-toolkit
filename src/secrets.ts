import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadBillingCredential, parseLoopbackHushkeyUrl, resolveHushkeyTokenFilePath } from "./config.js";
import { abortError } from "./errors.js";
import { cleanError, registerKnownSecrets } from "./provenance.js";
import { objectRecord } from "./rest/normalize.js";
import type { HushkeyResolutionMode, ProviderConfig, SecretsConfig, ToolkitConfig } from "./types.js";

export const HUSHKEY_REF_PATTERN = /^hushkey:([A-Za-z_][A-Za-z0-9_]*)$/;
const UNRESOLVED_SECRET_REF_PATTERN = /^(?:env|file|hushkey):/i;
export const DEFAULT_HUSHKEY_TIMEOUT_MS = 90_000;
const BRIDGE_SCRIPT = fileURLToPath(new URL("./hushkey-bridge.js", import.meta.url));
const HUSHKEY_ENV_ALLOWLIST = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "COMSPEC", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
  "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME",
  "TEMP", "TMP", "TMPDIR", "NODE_ENV", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
  "LANG", "LC_ALL", "TZ", "HUSHKEY_HOME",
]);

export interface SecretResolutionOptions {
  hushkeyCli?: string | undefined;
  hushkeyUrl?: string | undefined;
  hushkeyTokenFile?: string | undefined;
  hushkeyMode?: HushkeyResolutionMode | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

type HushkeyTransportTarget =
  | { kind: "http"; url: URL; tokenFile?: string | undefined }
  | { kind: "stdio"; cliPath: string };

export interface SecretResolutionTarget {
  /** Only resolve keys for these provider names (default: all enabled providers). */
  providers?: readonly string[] | undefined;
  /** When true, return per-provider resolution failures instead of aborting the whole batch. */
  continueOnError?: boolean | undefined;
}

export interface SecretResolutionOutcome {
  failedProviders: Map<string, string>;
}

const MAX_BRIDGE_SECRETS_PER_BATCH = 256;

export function parseHushkeyRef(raw: string): string | undefined {
  return HUSHKEY_REF_PATTERN.exec(raw.trim())?.[1];
}

export function isUnresolvedSecretRef(raw: string): boolean {
  return UNRESOLVED_SECRET_REF_PATTERN.test(raw.trim());
}

export function hasUnresolvedHushkeyRef(config: Pick<ProviderConfig, "keys"> | undefined): boolean {
  return Boolean(config?.keys.some((key) => parseHushkeyRef(key) !== undefined));
}

/** Resolve effective HushKey CLI path from secrets config, env var, or legacy monid.options.hushkeyCli. */
export function resolveHushkeyCli(config?: Pick<ToolkitConfig, "secrets" | "providers">): string | undefined {
  const configured = config?.secrets?.hushkeyCli?.trim();
  if (configured) return configured;
  const fromEnv = process.env.SEARCH_TOOLKIT_HUSHKEY_CLI?.trim();
  if (fromEnv) return fromEnv;
  const legacyMonid = config?.providers?.monid?.options?.hushkeyCli;
  if (typeof legacyMonid === "string" && legacyMonid.trim()) return legacyMonid.trim();
  return undefined;
}

/** Resolve effective loopback HushKey HTTP MCP URL from env override or secrets config. */
export function resolveHushkeyUrl(config?: Pick<ToolkitConfig, "secrets">): string | undefined {
  const fromEnv = process.env.SEARCH_TOOLKIT_HUSHKEY_URL?.trim();
  if (fromEnv) return fromEnv;
  const configured = config?.secrets?.hushkeyUrl?.trim();
  return configured || undefined;
}

/** Resolve effective HushKey HTTP Bearer token file path from env override or secrets config. */
export function resolveHushkeyTokenFile(config?: Pick<ToolkitConfig, "secrets">): string | undefined {
  const fromEnv = process.env.SEARCH_TOOLKIT_HUSHKEY_TOKEN_FILE?.trim();
  if (fromEnv) return fromEnv;
  const configured = config?.secrets?.hushkeyTokenFile?.trim();
  return configured || undefined;
}

export function resolveSecretsOptions(
  config?: Pick<ToolkitConfig, "secrets" | "providers">,
  signal?: AbortSignal,
): SecretResolutionOptions {
  const envMode = process.env.SEARCH_TOOLKIT_HUSHKEY_MODE?.trim();
  const mode: HushkeyResolutionMode = config?.secrets?.hushkeyMode
    ?? (envMode === "auto" || envMode === "mcp" || envMode === "env" ? envMode : "auto");
  return {
    hushkeyCli: resolveHushkeyCli(config),
    hushkeyUrl: resolveHushkeyUrl(config),
    hushkeyTokenFile: resolveHushkeyTokenFile(config),
    hushkeyMode: mode,
    timeoutMs: config?.secrets?.hushkeyTimeoutMs ?? DEFAULT_HUSHKEY_TIMEOUT_MS,
    signal,
  };
}

function resolveTransportTarget(
  options: SecretResolutionOptions,
  pending?: readonly string[],
): HushkeyTransportTarget {
  const rawUrl = options.hushkeyUrl?.trim();
  if (rawUrl) {
    const url = parseLoopbackHushkeyUrl(rawUrl, "secrets.hushkeyUrl");
    const rawTokenFile = options.hushkeyTokenFile?.trim();
    const tokenFile = rawTokenFile ? resolveHushkeyTokenFilePath(rawTokenFile, "secrets.hushkeyTokenFile") : undefined;
    return { kind: "http", url, ...(tokenFile ? { tokenFile } : {}) };
  }
  const cli = options.hushkeyCli?.trim();
  if (!cli || !isAbsolute(cli)) {
    const suffix = pending?.length ? ` for: ${pending.join(", ")}` : "";
    throw new Error(
      `Hushkey resolution requires secrets.hushkeyUrl (or SEARCH_TOOLKIT_HUSHKEY_URL) or an absolute secrets.hushkeyCli path (or SEARCH_TOOLKIT_HUSHKEY_CLI)${suffix}`,
    );
  }
  return { kind: "stdio", cliPath: cli };
}

function readHushkeyTokenFile(rawPath: string): { token: string; resolvedPath: string } {
  const resolvedPath = resolveHushkeyTokenFilePath(rawPath, "Hushkey token file");
  let raw: string;
  try {
    raw = readFileSync(resolvedPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      throw new Error("Hushkey token file not found");
    }
    throw new Error(`Failed to read Hushkey token file (${code ?? "read error"})`);
  }
  const token = raw.replace(/^\uFEFF/, "").trim();
  if (!token) {
    throw new Error("Hushkey token file is empty");
  }
  if (/[\r\n]/.test(token)) {
    throw new Error("Hushkey token file contains newline characters");
  }
  registerKnownSecrets([token]);
  return { token, resolvedPath };
}

function safeHushkeyEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && HUSHKEY_ENV_ALLOWLIST.has(name.toUpperCase())) {
      env[name] = value;
    }
  }
  return env;
}

function validateResolvedSecret(name: string, raw: string): string {
  const value = raw.trim();
  if (!value) throw new Error(`Hushkey secret ${name} is empty`);
  if (/[\r\n]/.test(value)) throw new Error(`Hushkey secret ${name} contains newline characters`);
  return value;
}

/**
 * Batch-resolve a set of HushKey secret names in AT MOST ONE HushKey MCP session + ONE bridge worker.
 * - `mode: "env"` reads only from launcher-injected `process.env[NAME]`.
 * - `mode: "auto"` (default) uses `process.env[NAME]` if present, and fetches remaining names in one batched MCP call.
 * - `mode: "mcp"` always fetches via HushKey MCP so `/admin/reload` picks up rotated secrets.
 */
export async function resolveHushkeySecrets(
  names: Iterable<string>,
  options: SecretResolutionOptions = {},
): Promise<Map<string, string>> {
  const unique = [...new Set(names)];
  const resolved = new Map<string, string>();
  if (!unique.length) return resolved;

  const signal = options.signal;
  if (signal?.aborted) throw abortError(signal.reason);

  const mode: HushkeyResolutionMode = options.hushkeyMode ?? "auto";
  const pending: string[] = [];

  for (const name of unique) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new Error(`Invalid Hushkey secret name: ${name}`);
    }
    if (mode !== "mcp") {
      const fromEnv = process.env[name]?.trim();
      if (fromEnv) {
        resolved.set(name, validateResolvedSecret(name, fromEnv));
        continue;
      }
    }
    pending.push(name);
  }

  if (!pending.length) {
    registerKnownSecrets(resolved.values());
    return resolved;
  }

  if (mode === "env") {
    throw new Error(`Hushkey secret(s) not present in environment (hushkeyMode=env): ${pending.join(", ")}`);
  }

  const target = resolveTransportTarget(options, pending);

  for (let start = 0; start < pending.length; start += MAX_BRIDGE_SECRETS_PER_BATCH) {
    const chunk = pending.slice(start, start + MAX_BRIDGE_SECRETS_PER_BATCH);
    const fetched = await fetchViaHushkeyBridge(chunk, target, options.timeoutMs ?? DEFAULT_HUSHKEY_TIMEOUT_MS, signal, false);
    for (const [name, value] of fetched.resolved) {
      resolved.set(name, validateResolvedSecret(name, value));
    }
  }
  registerKnownSecrets(resolved.values());
  return resolved;
}

/**
 * Partial-tolerant HushKey resolution used during toolkit startup so one missing/rejected secret
 * disables only its owning provider instead of failing the entire server.
 */
async function resolveHushkeySecretsPartial(
  names: Iterable<string>,
  options: SecretResolutionOptions = {},
): Promise<{ resolved: Map<string, string>; errors: Map<string, string> }> {
  const unique = [...new Set(names)];
  const resolved = new Map<string, string>();
  const errors = new Map<string, string>();
  if (!unique.length) return { resolved, errors };

  const signal = options.signal;
  if (signal?.aborted) throw abortError(signal.reason);

  const mode: HushkeyResolutionMode = options.hushkeyMode ?? "auto";
  const pending: string[] = [];

  for (const name of unique) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      errors.set(name, `Invalid Hushkey secret name: ${name}`);
      continue;
    }
    if (mode !== "mcp") {
      const fromEnv = process.env[name]?.trim();
      if (fromEnv) {
        try {
          resolved.set(name, validateResolvedSecret(name, fromEnv));
        } catch (err) {
          errors.set(name, cleanError(err));
        }
        continue;
      }
    }
    pending.push(name);
  }

  if (!pending.length) {
    registerKnownSecrets(resolved.values());
    return { resolved, errors };
  }

  if (mode === "env") {
    for (const name of pending) {
      errors.set(name, `Hushkey secret ${name} not present in environment (hushkeyMode=env)`);
    }
    registerKnownSecrets(resolved.values());
    return { resolved, errors };
  }

  let target: HushkeyTransportTarget;
  try {
    target = resolveTransportTarget(options);
  } catch (err) {
    const msg = cleanError(err);
    for (const name of pending) errors.set(name, msg);
    registerKnownSecrets(resolved.values());
    return { resolved, errors };
  }

  for (let start = 0; start < pending.length; start += MAX_BRIDGE_SECRETS_PER_BATCH) {
    const chunk = pending.slice(start, start + MAX_BRIDGE_SECRETS_PER_BATCH);
    try {
      const fetched = await fetchViaHushkeyBridge(chunk, target, options.timeoutMs ?? DEFAULT_HUSHKEY_TIMEOUT_MS, signal, true);
      for (const [name, value] of fetched.resolved) {
        try {
          resolved.set(name, validateResolvedSecret(name, value));
        } catch (err) {
          errors.set(name, cleanError(err));
        }
      }
      for (const [name, reason] of fetched.missing) {
        errors.set(name, reason);
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      const msg = cleanError(err);
      for (const name of chunk) {
        if (!resolved.has(name)) errors.set(name, msg);
      }
    }
  }
  registerKnownSecrets(resolved.values());
  return { resolved, errors };
}

async function fetchViaHushkeyBridge(
  names: readonly string[],
  target: HushkeyTransportTarget,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  allowPartialMissing: boolean,
): Promise<{ resolved: Map<string, string>; missing: Map<string, string> }> {
  if (signal?.aborted) throw abortError(signal.reason);
  let bearerToken: string | undefined;
  let tokenFilePath: string | undefined;
  if (target.kind === "http" && target.tokenFile) {
    const loaded = readHushkeyTokenFile(target.tokenFile);
    bearerToken = loaded.token;
    tokenFilePath = loaded.resolvedPath;
  }
  const cwd = dirname(BRIDGE_SCRIPT);
  const proof = randomBytes(32).toString("hex");
  const proofBuf = Buffer.from(proof, "utf8");
  let tempDir: string | undefined;
  let endpoint: string;
  if (process.platform === "win32") {
    endpoint = `\\\\.\\pipe\\search-toolkit-hk-${randomUUID()}`;
  } else {
    tempDir = mkdtempSync(join(tmpdir(), "st-hk-"));
    chmodSync(tempDir, 0o700);
    endpoint = join(tempDir, "ipc.sock");
  }

  let channel: Socket | undefined;
  let received = "";
  let authenticated = false;
  let authError: Error | undefined;
  let resolveTransfer: (() => void) | undefined;
  const transferDone = new Promise<void>((res) => {
    resolveTransfer = res;
  });
  const maxBytes = Math.max(64_000, names.length * 16_384);

  const server = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    socket.setTimeout(5_000, () => socket.destroy());
    socket.setEncoding("utf8");
    if (channel) {
      socket.destroy();
      return;
    }
    let buffer = "";
    let thisSocketAuthed = false;
    socket.on("data", (chunk: string) => {
      if (signal?.aborted) {
        socket.destroy();
        return;
      }
      if (!thisSocketAuthed) {
        if (authenticated) {
          socket.destroy();
          return;
        }
        buffer += chunk;
        const newline = buffer.indexOf("\n");
        if (newline === -1) {
          if (buffer.length > proof.length + 2) {
            authError = new Error("Invalid Hushkey bridge handshake");
            socket.destroy();
          }
          return;
        }
        const candidate = buffer.slice(0, newline);
        const candidateBuf = Buffer.from(candidate, "utf8");
        if (candidateBuf.length !== proofBuf.length || !timingSafeEqual(candidateBuf, proofBuf)) {
          authError = new Error("Hushkey bridge proof mismatch");
          socket.destroy();
          return;
        }
        thisSocketAuthed = true;
        authenticated = true;
        authError = undefined;
        channel = socket;
        socket.setTimeout(0);
        const rest = buffer.slice(newline + 1);
        buffer = "";
        if (Buffer.byteLength(rest, "utf8") > maxBytes) {
          socket.destroy();
          return;
        }
        received += rest;
        return;
      }
      if (Buffer.byteLength(received, "utf8") + Buffer.byteLength(chunk, "utf8") > maxBytes) {
        socket.destroy();
        return;
      }
      received += chunk;
    });
    socket.on("end", () => {
      if (thisSocketAuthed) resolveTransfer?.();
    });
    socket.on("close", () => {
      if (thisSocketAuthed) resolveTransfer?.();
    });
  });

  const [{ Client }, httpMod, stdioMod] = await Promise.all([
    import("@modelcontextprotocol/sdk/client/index.js"),
    target.kind === "http" ? import("@modelcontextprotocol/sdk/client/streamableHttp.js") : undefined,
    target.kind === "stdio" ? import("@modelcontextprotocol/sdk/client/stdio.js") : undefined,
  ]);
  const client = new Client({ name: "search-toolkit", version: "1" });
  let transport: StreamableHTTPClientTransport | StdioClientTransport | undefined;
  let httpTransport: StreamableHTTPClientTransport | undefined;
  let deadlineSignal: AbortSignal | undefined;
  let clientBound = false;
  try {
    await new Promise<void>((resolvePromise, reject) => {
      server.once("error", reject);
      server.listen(endpoint, () => {
        if (process.platform !== "win32") {
          try {
            chmodSync(endpoint, 0o600);
          } catch {
            // Best-effort socket tightening inside 0700 dir.
          }
        }
        resolvePromise();
      });
    });

    const deadline = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    deadlineSignal = deadline;
    if (target.kind === "http") {
      const headers: Record<string, string> = {
        "x-mcp-client": "search-toolkit",
      };
      if (bearerToken) {
        headers.Authorization = `Bearer ${bearerToken}`;
      }
      httpTransport = new httpMod!.StreamableHTTPClientTransport(target.url, {
        requestInit: { headers, redirect: "error" },
      });
      transport = httpTransport;
    } else {
      transport = new stdioMod!.StdioClientTransport({
        command: process.execPath,
        args: ["--disable-sigusr1", target.cliPath, "mcp"],
        cwd,
        env: safeHushkeyEnv(),
        stderr: "ignore",
      });
    }
    clientBound = true;
    await client.connect(
      transport,
      { timeout: Math.min(timeoutMs, 15_000), signal: deadline },
    );

    const invoke = async (toolName: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const reply = await client.callTool(
        { name: toolName, arguments: args },
        undefined,
        { timeout: timeoutMs, signal: deadline },
      );
      if (reply.isError || !Array.isArray(reply.content)) {
        throw new Error(`Hushkey ${toolName} failed`);
      }
      const text = objectRecord(reply.content[0]).text;
      if (typeof text !== "string") throw new Error(`Invalid Hushkey ${toolName} response`);
      return objectRecord(JSON.parse(text));
    };

    const listed = await invoke("list_secrets", { names: [...names], cwd });
    if (!Array.isArray(listed.secrets)) throw new Error("Invalid Hushkey secret metadata");
    const present = new Set(
      listed.secrets
        .map((entry) => objectRecord(entry).name)
        .filter((name): name is string => typeof name === "string"),
    );
    const missingMap = new Map<string, string>();
    const available: string[] = [];
    for (const name of names) {
      if (present.has(name)) available.push(name);
      else missingMap.set(name, `Configured secret missing from Hushkey: ${name}`);
    }
    if (missingMap.size && !allowPartialMissing) {
      throw new Error(`Configured secret(s) missing from Hushkey: ${[...missingMap.keys()].join(", ")}`);
    }
    if (!available.length) {
      return { resolved: new Map(), missing: missingMap };
    }

    const run = await invoke("run_with_secrets", {
      secrets: available.map((name, index) => `ST_HK_${index}=${name}`),
      argv: [process.execPath, "--disable-sigusr1", BRIDGE_SCRIPT],
      stdin: JSON.stringify({ endpoint, proof, count: available.length }),
      cwd,
      timeoutSeconds: Math.max(10, Math.ceil(timeoutMs / 1000)),
    });

    // Wait briefly for the server-side IPC socket to flush its buffered data + EOF even if
    // the child process exited just before Node processed the final pipe read callback.
    if (run.exitCode === 0) {
      await Promise.race([
        transferDone,
        new Promise<void>((res) => setTimeout(res, 2_000)),
      ]);
    }

    if (signal?.aborted) throw abortError(signal.reason);
    if (!authenticated && authError) throw authError;
    if (run.exitCode !== 0 || !authenticated || !received.trim()) {
      throw new Error("Hushkey bridge failed to transfer secrets");
    }
    const payload = JSON.parse(received.trim()) as { ok?: unknown; values?: unknown };
    if (payload.ok !== true || !Array.isArray(payload.values) || payload.values.length !== available.length) {
      throw new Error("Invalid Hushkey bridge payload");
    }
    const rawValues = payload.values as unknown[];
    const map = new Map<string, string>();
    available.forEach((name, index) => {
      const value = rawValues[index];
      if (typeof value !== "string") throw new Error(`Invalid secret value for ${name}`);
      map.set(name, value);
    });
    return { resolved: map, missing: missingMap };
  } catch (error) {
    if (signal?.aborted) throw abortError(signal.reason);
    let message = cleanError(error);
    if (bearerToken) {
      if (message.includes(bearerToken)) message = message.split(bearerToken).join("<redacted>");
      const encoded = encodeURIComponent(bearerToken);
      if (encoded !== bearerToken && message.includes(encoded)) {
        message = message.split(encoded).join("<redacted>");
      }
    }
    if (tokenFilePath && message.includes(tokenFilePath)) {
      message = message.split(tokenFilePath).join("<redacted>");
    }
    throw new Error(message);
  } finally {
    resolveTransfer?.();
    channel?.destroy();
    server.close();
    if (httpTransport?.sessionId && !signal?.aborted && !deadlineSignal?.aborted) {
      await Promise.race([
        httpTransport.terminateSession().catch(() => undefined),
        new Promise<void>((res) => setTimeout(res, 1_000).unref()),
      ]);
    }
    if (clientBound) {
      await client.close().catch(() => undefined);
    } else {
      await transport?.close().catch(() => undefined);
    }
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * Resolve all pending `hushkey:<NAME>` refs in enabled providers' `keys[]` in ONE batched pass.
 * - Zero-spawn no-op if no targeted provider has a `hushkey:` ref.
 * - Mutates `provider.keys[slot]` in memory while preserving `provider.keyRefs[slot]`.
 * - When `target.continueOnError` is true, records per-provider failures without aborting healthy providers.
 * - Re-checks duplicate resolved keys per enabled provider and registers all values with `redact()`.
 */
export async function resolveConfigHushkeySecrets(
  config: ToolkitConfig,
  target: SecretResolutionTarget = {},
  signal?: AbortSignal,
): Promise<SecretResolutionOutcome> {
  const failedProviders = new Map<string, string>();
  const providerSet = target.providers ? new Set(target.providers) : undefined;
  const pending: Array<{ provider: string; slot: number; secretName: string }> = [];

  for (const [name, provider] of Object.entries(config.providers)) {
    if (!provider.enabled) continue;
    if (providerSet && !providerSet.has(name)) continue;
    provider.keys.forEach((key, slot) => {
      const secretName = parseHushkeyRef(key);
      if (secretName) pending.push({ provider: name, slot, secretName });
    });
  }

  if (!pending.length) return { failedProviders };

  const opts = resolveSecretsOptions(config, signal);
  let resolved: Map<string, string>;
  let errors: Map<string, string>;
  if (target.continueOnError) {
    const partial = await resolveHushkeySecretsPartial(pending.map((item) => item.secretName), opts);
    resolved = partial.resolved;
    errors = partial.errors;
  } else {
    resolved = await resolveHushkeySecrets(pending.map((item) => item.secretName), opts);
    errors = new Map();
  }

  const pendingByProvider = new Map<string, Array<{ slot: number; secretName: string }>>();
  for (const item of pending) {
    const list = pendingByProvider.get(item.provider) ?? [];
    list.push({ slot: item.slot, secretName: item.secretName });
    pendingByProvider.set(item.provider, list);
  }

  for (const [name, items] of pendingByProvider) {
    const provider = config.providers[name]!;
    const staged = [...provider.keys];
    let providerError: string | undefined;
    for (const item of items) {
      const value = resolved.get(item.secretName);
      if (!value) {
        providerError = errors.get(item.secretName)
          ?? `${name}.keys[${item.slot}]: Hushkey secret ${item.secretName} was not resolved`;
        break;
      }
      staged[item.slot] = value;
    }
    if (!providerError) {
      const unique = new Set(staged.map((key) => key.trim()).filter(Boolean));
      if (unique.size !== staged.length) {
        providerError = `${name}.keys contains blanks or duplicate resolved secrets`;
      }
    }
    if (providerError) {
      if (!target.continueOnError) throw new Error(providerError);
      failedProviders.set(name, providerError);
      continue;
    }
    provider.keys.splice(0, provider.keys.length, ...staged);
    registerKnownSecrets(provider.keys);
  }
  return { failedProviders };
}

/**
 * Resolve billing account credentials (`env:`, `file:`, or `hushkey:`).
 * All `hushkey:` refs across all requested accounts are batched into ONE HushKey call.
 */
export async function resolveBillingCredentials(
  requests: ReadonlyArray<{
    provider: string;
    account: string;
    ref: string;
    baseDir?: string | undefined;
  }>,
  secretsConfig?: SecretsConfig,
  legacyMonidCli?: string,
  signal?: AbortSignal,
): Promise<Map<string, { ok: true; value: string } | { ok: false; error: string }>> {
  const results = new Map<string, { ok: true; value: string } | { ok: false; error: string }>();
  const hushkeyItems: Array<{ mapKey: string; secretName: string }> = [];

  for (const req of requests) {
    const mapKey = `${req.provider}:${req.account}`;
    const secretName = parseHushkeyRef(req.ref);
    if (secretName) {
      hushkeyItems.push({ mapKey, secretName });
      continue;
    }
    try {
      const value = loadBillingCredential(
        {
          enabled: true,
          auto: [],
          keys: [],
          integration: { kind: "rest", adapter: "parallel" },
          ...(req.baseDir ? { billingBaseDir: req.baseDir } : {}),
        },
        req.account,
        req.ref,
      );
      registerKnownSecrets([value]);
      results.set(mapKey, { ok: true, value });
    } catch (error) {
      results.set(mapKey, { ok: false, error: cleanError(error) });
    }
  }

  if (hushkeyItems.length) {
    const envMode = process.env.SEARCH_TOOLKIT_HUSHKEY_MODE?.trim();
    const effectiveMode: HushkeyResolutionMode = secretsConfig?.hushkeyMode
      ?? (envMode === "auto" || envMode === "mcp" || envMode === "env" ? envMode : "auto");
    const effectiveCli = secretsConfig?.hushkeyCli?.trim()
      || process.env.SEARCH_TOOLKIT_HUSHKEY_CLI?.trim()
      || legacyMonidCli?.trim()
      || undefined;
    const effectiveUrl = resolveHushkeyUrl(secretsConfig ? { secrets: secretsConfig } : undefined);
    const effectiveTokenFile = resolveHushkeyTokenFile(secretsConfig ? { secrets: secretsConfig } : undefined);
    try {
      const resolved = await resolveHushkeySecrets(
        hushkeyItems.map((item) => item.secretName),
        {
          hushkeyCli: effectiveCli,
          hushkeyUrl: effectiveUrl,
          hushkeyTokenFile: effectiveTokenFile,
          hushkeyMode: effectiveMode,
          timeoutMs: secretsConfig?.hushkeyTimeoutMs ?? DEFAULT_HUSHKEY_TIMEOUT_MS,
          signal,
        },
      );
      for (const item of hushkeyItems) {
        const value = resolved.get(item.secretName);
        if (value) results.set(item.mapKey, { ok: true, value });
        else results.set(item.mapKey, { ok: false, error: `Hushkey secret ${item.secretName} not found` });
      }
    } catch (error) {
      const message = cleanError(error);
      for (const item of hushkeyItems) {
        results.set(item.mapKey, { ok: false, error: message });
      }
    }
  }

  return results;
}
