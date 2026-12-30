import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadBillingCredential, parseLoopbackHushkeyUrl, resolveHushkeyTokenFilePath } from "./config.js";
import { Singleflight } from "./singleflight.js";
import { abortError, SecretUnavailableError } from "./errors.js";
import { cleanError, redact, registerKnownSecrets } from "./provenance.js";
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
  hushkeyFallback?: "none" | "stdio" | undefined;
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
  coordinator?: SecretCoordinator;
  onResolved?: (provider: string, key: string, ref: string) => void;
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
  const fromEnv = process.env.SEARCH_TOOLKIT_HUSHKEY_CLI?.trim();
  if (fromEnv) return fromEnv;
  const configured = config?.secrets?.hushkeyCli?.trim();
  if (configured) return configured;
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
  const mode = envMode === "auto" || envMode === "mcp" || envMode === "env" ? envMode : config?.secrets?.hushkeyMode ?? "auto";
  return {
    hushkeyCli: resolveHushkeyCli(config),
    hushkeyUrl: resolveHushkeyUrl(config),
    hushkeyTokenFile: resolveHushkeyTokenFile(config),
    hushkeyMode: mode,
    hushkeyFallback: config?.secrets?.hushkeyFallback,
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
    if (url.search || url.hash) throw new Error("secrets.hushkeyUrl must not contain query parameters or a fragment");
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
  for (const name of HUSHKEY_ENV_ALLOWLIST) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function validateResolvedSecret(name: string, raw: string): string {
  const value = raw.trim();
  if (!value) throw new Error(`Hushkey secret ${name} is empty`);
  if (/[\r\n]/.test(value)) throw new Error(`Hushkey secret ${name} contains newline characters`);
  return value;
}

export type SecretFailureReason = "vault_locked" | "approval_denied" | "auth_failed" | "transport_unreachable" | "secret_missing";

export class HushkeyResolutionError extends Error {
  constructor(readonly reason: SecretFailureReason, message: string, readonly connectionRefused = false) {
    super(message);
    this.name = "HushkeyResolutionError";
  }
}

function classifySecretFailure(message: string): SecretFailureReason {
  if (/vault[ _-]*(?:is[ _-]*)?locked|unlock required|保险库.*锁定/i.test(message)) return "vault_locked";
  if (/denied|declined|approval|cancel(?:led|ed)|拒绝|取消/i.test(message)) return "approval_denied";
  if (/secret[ _-]*missing|missing from hushkey|secret.*(?:not found|not present|不存在)/i.test(message)) return "secret_missing";
  if (/401|403|auth|token|forbidden|凭据/i.test(message)) return "auth_failed";
  return "transport_unreachable";
}

function refused(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if ("code" in error && error.code === "ECONNREFUSED") return true;
  if (error instanceof AggregateError) return error.errors.length > 0 && error.errors.every(refused);
  return error.cause !== undefined && error.cause !== error && refused(error.cause);
}

interface ResolutionBatch {
  resolved: Map<string, string>;
  errors: Map<string, string>;
  reasons: Map<string, SecretFailureReason>;
}

export async function resolveHushkeySecrets(
  names: Iterable<string>, options: SecretResolutionOptions = {},
): Promise<Map<string, string>> {
  return (await resolveBatch(names, options, false)).resolved;
}

export function resolveHushkeySecretsPartial(
  names: Iterable<string>, options: SecretResolutionOptions = {},
): Promise<ResolutionBatch> {
  return resolveBatch(names, options, true);
}

async function resolveBatch(names: Iterable<string>, options: SecretResolutionOptions, partial: boolean): Promise<ResolutionBatch> {
  const resolved = new Map<string, string>();
  const errors = new Map<string, string>();
  const reasons = new Map<string, SecretFailureReason>();
  const { signal, hushkeyMode: mode = "auto", timeoutMs = DEFAULT_HUSHKEY_TIMEOUT_MS } = options;
  if (signal?.aborted) throw abortError(signal.reason);
  function fail(name: string, error: unknown, reason?: SecretFailureReason): void {
    const message = cleanError(error);
    const code = reason ?? (error instanceof HushkeyResolutionError ? error.reason : classifySecretFailure(message));
    if (!partial) throw new HushkeyResolutionError(code, message);
    errors.set(name, message);
    reasons.set(name, code);
  }
  function accept(name: string, raw: string): void {
    try {
      resolved.set(name, validateResolvedSecret(name, raw));
    } catch (error) {
      fail(name, error, "secret_missing");
    }
  }
  const pending: string[] = [];
  for (const name of new Set(names)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      fail(name, "Invalid Hushkey secret name", "secret_missing");
      continue;
    }
    const fromEnv = mode === "mcp" ? undefined : process.env[name]?.trim();
    if (fromEnv) accept(name, fromEnv);
    else if (mode === "env") fail(name, `Hushkey secret ${name} not present in environment (hushkeyMode=env)`, "secret_missing");
    else pending.push(name);
  }
  let target: HushkeyTransportTarget | undefined;
  for (let start = 0; start < pending.length; start += MAX_BRIDGE_SECRETS_PER_BATCH) {
    const chunk = pending.slice(start, start + MAX_BRIDGE_SECRETS_PER_BATCH);
    try {
      target ??= resolveTransportTarget(options);
      let fetched;
      try {
        fetched = await fetchViaHushkeyBridge(chunk, target, timeoutMs, signal, partial);
      } catch (error) {
        const cliPath = options.hushkeyCli?.trim();
        if (signal?.aborted || target.kind !== "http" || options.hushkeyFallback !== "stdio" || !cliPath
          || !isAbsolute(cliPath) || !(error instanceof HushkeyResolutionError && error.connectionRefused)) throw error;
        target = { kind: "stdio", cliPath };
        fetched = await fetchViaHushkeyBridge(chunk, target, timeoutMs, signal, partial);
      }
      for (const [name, value] of fetched.resolved) accept(name, value);
      for (const [name, message] of fetched.missing) fail(name, message, "secret_missing");
    } catch (error) {
      if (signal?.aborted) throw abortError(signal.reason);
      for (const name of chunk) if (!resolved.has(name)) fail(name, error);
    }
  }
  if (signal?.aborted) throw abortError(signal.reason);
  registerKnownSecrets(resolved.values());
  return { resolved, errors, reasons };
}

async function boundedWait(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([promise, new Promise<void>((resolve) => { timer = setTimeout(resolve, ms).unref(); })]);
  } finally {
    clearTimeout(timer);
  }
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
  let connected = false;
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

    connected = true;
    const invoke = async (toolName: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const reply = await client.callTool(
        { name: toolName, arguments: args },
        undefined,
        { timeout: timeoutMs, signal: deadline },
      );
      const text = Array.isArray(reply.content) ? objectRecord(reply.content[0]).text : undefined;
      if (reply.isError) {
        const detail = typeof text === "string" ? redact(text).slice(0, 240) : "";
        const reason = classifySecretFailure(detail);
        throw new HushkeyResolutionError(reason, `Hushkey ${toolName} failed (${reason}) ${detail}`.trim());
      }
      if (typeof text !== "string") throw new Error(`Invalid Hushkey ${toolName} response`);
      try {
        return objectRecord(JSON.parse(text));
      } catch {
        throw new Error(`Invalid Hushkey ${toolName} JSON`);
      }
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
      await boundedWait(transferDone, 2_000);
    }

    if (signal?.aborted) throw abortError(signal.reason);
    if (!authenticated && authError) throw authError;
    if (run.exitCode !== 0 || !authenticated || !received.trim()) {
      throw new Error("Hushkey bridge failed to transfer secrets");
    }
    let payload;
    try {
      payload = objectRecord(JSON.parse(received.trim()));
    } catch {
      throw new Error("Invalid Hushkey bridge payload");
    }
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
    const reason = error instanceof HushkeyResolutionError ? error.reason : classifySecretFailure(message);
    throw new HushkeyResolutionError(reason, message, target.kind === "http" && !connected && refused(error));
  } finally {
    resolveTransfer?.();
    channel?.destroy();
    server.close();
    if (httpTransport?.sessionId && !signal?.aborted && !deadlineSignal?.aborted) {
      await boundedWait(httpTransport.terminateSession().catch(() => undefined), 1_000);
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
  const snapshots = new Map<string, {
    provider: ProviderConfig; keys: string[]; values: string[]; refs: Array<string | undefined> | undefined;
  }>();
  const providerSet = target.providers ? new Set(target.providers) : undefined;
  const pending: Array<{ provider: string; slot: number; secretName: string }> = [];

  for (const [name, provider] of Object.entries(config.providers)) {
    if (!provider.enabled) continue;
    if (providerSet && !providerSet.has(name)) continue;
    if (!hasUnresolvedHushkeyRef(provider)) continue;
    snapshots.set(name, { provider, keys: provider.keys, values: [...provider.keys], refs: provider.keyRefs?.slice() });
    provider.keys.forEach((key, slot) => {
      const secretName = parseHushkeyRef(key);
      if (secretName) pending.push({ provider: name, slot, secretName });
    });
  }

  if (!pending.length) return { failedProviders };

  const generation = target.coordinator?.generation;
  const opts = resolveSecretsOptions(config, signal);
  let resolved: Map<string, string>;
  let errors: Map<string, string>;
  if (target.coordinator) {
    const batch = await target.coordinator.resolve(pending.map((item) => item.secretName), opts);
    resolved = batch.resolved;
    errors = batch.errors;
  } else if (target.continueOnError) {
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
    const { provider, keys, values, refs } = snapshots.get(name)!;
    const staged = [...values];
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
    if (signal?.aborted) throw abortError(signal.reason);
    if (generation?.aborted) throw abortError(generation.reason);
    if (refs?.length !== provider.keyRefs?.length || refs?.some((ref, slot) => provider.keyRefs?.[slot] !== ref)) {
      throw abortError("Hushkey references changed during resolution");
    }
    if (provider !== config.providers[name] || !provider.enabled || provider.keys !== keys
      || keys.length !== values.length || keys.some((key, slot) => values[slot] !== key)) {
      if (provider.keys.length === staged.length && provider === config.providers[name] && provider.enabled
        && provider.keys.every((key, slot) => staged[slot] === key)) continue;
      throw abortError("Hushkey configuration changed during resolution");
    }
    provider.keys.splice(0, provider.keys.length, ...staged);
    registerKnownSecrets(provider.keys);
    for (const { slot } of items) target.onResolved?.(name, staged[slot]!, values[slot]!);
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
    const options = resolveSecretsOptions({ providers: {}, ...(secretsConfig ? { secrets: secretsConfig } : {}) }, signal);
    options.hushkeyCli ??= legacyMonidCli?.trim();
    const { resolved, errors } = await resolveHushkeySecretsPartial(hushkeyItems.map((item) => item.secretName), options);
    for (const item of hushkeyItems) {
      const value = resolved.get(item.secretName);
      if (value) results.set(item.mapKey, { ok: true, value });
      else results.set(item.mapKey, { ok: false, error: errors.get(item.secretName) ?? "Hushkey secret not found" });
    }
  }

  return results;
}

interface SecretFlight {
  names: Set<string>;
  started: boolean;
  flight: Singleflight<ResolutionBatch>;
}

function transportId(options: SecretResolutionOptions): string {
  return JSON.stringify([options.hushkeyMode, options.hushkeyUrl, options.hushkeyTokenFile, options.hushkeyCli, options.hushkeyFallback]);
}

/** Share one coordinator for providers using the same vault. Resolved values live only for the flight. */
export class SecretCoordinator {
  private readonly flights = new Map<string, SecretFlight>();
  private readonly cooldowns = new Map<string, { reason: SecretFailureReason; until: number }>();
  private epoch = new AbortController();

  constructor(
    private readonly cooldownMs = 45_000,
    private readonly onWorkCreated?: (promise: Promise<unknown>) => void,
  ) {}

  get generation(): AbortSignal { return this.epoch.signal; }

  invalidate(): void {
    const old = this.epoch;
    this.epoch = new AbortController();
    this.cooldowns.clear();
    this.flights.clear();
    old.abort(abortError("Hushkey configuration replaced"));
  }

  cooldownUntil(config: ToolkitConfig, provider: string): number | undefined {
    const keys = config.providers[provider]?.keys ?? [];
    const id = transportId(resolveSecretsOptions(config));
    let until = 0;
    for (const key of keys) {
      const name = parseHushkeyRef(key);
      if (name) until = Math.max(until, this.cooling(id, name)?.until ?? 0);
    }
    return until || undefined;
  }

  private cooling(id: string, name: string) {
    for (const key of [id, `${id}:${name}`]) {
      const entry = this.cooldowns.get(key);
      if (entry && entry.until > Date.now()) return entry;
      if (entry) this.cooldowns.delete(key);
    }
    return undefined;
  }

  async ensureProviderSecrets(
    config: ToolkitConfig, provider: string, signal?: AbortSignal, onResolved?: SecretResolutionTarget["onResolved"],
  ): Promise<void> {
    const generation = this.generation;
    try {
      await resolveConfigHushkeySecrets(config, {
        providers: [provider], coordinator: this, ...(onResolved ? { onResolved } : {}),
      }, signal);
    } catch (error) {
      if (signal?.aborted || generation.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
      const until = this.cooldownUntil(config, provider);
      throw new SecretUnavailableError(`${provider}: ${cleanError(error)}`, until ? Math.max(0, until - Date.now()) : undefined);
    }
  }

  async resolve(names: Iterable<string>, options: SecretResolutionOptions): Promise<ResolutionBatch> {
    const generation = this.generation;
    const id = transportId(options);
    const wanted = new Set(names);
    const result: ResolutionBatch = { resolved: new Map(), errors: new Map(), reasons: new Map() };
    const signal = options.signal ? AbortSignal.any([generation, options.signal]) : generation;
    while (wanted.size) {
      if (signal.aborted) throw abortError(signal.reason);
      for (const name of wanted) {
        const cooldown = this.cooling(id, name);
        if (!cooldown) continue;
        result.reasons.set(name, cooldown.reason);
        result.errors.set(name, `Hushkey cooling down (${cooldown.reason})`);
        wanted.delete(name);
      }
      if (!wanted.size) break;
      let batch = this.flights.get(id);
      if (!batch) {
        const names = new Set<string>();
        const flight = new Singleflight(async (sharedSignal) => {
          created.started = true;
          const workSignal = AbortSignal.any([generation, sharedSignal]);
          const resolved = await resolveHushkeySecretsPartial(names, { ...options, signal: workSignal });
          if (workSignal.aborted) throw abortError(workSignal.reason);
          for (const [name, reason] of resolved.reasons) {
            const global = reason === "transport_unreachable" || reason === "vault_locked" || reason === "auth_failed";
            this.cooldowns.set(global ? id : `${id}:${name}`, { reason, until: Date.now() + this.cooldownMs });
          }
          return resolved;
        }, () => {
          if (this.flights.get(id) === created) this.flights.delete(id);
        }, this.onWorkCreated);
        const created: SecretFlight = { names, started: false, flight };
        this.flights.set(id, created);
        batch = created;
      }
      if (!batch.started) for (const name of wanted) batch.names.add(name);
      const data = await batch.flight.join(signal);
      if (signal.aborted) throw abortError(signal.reason);
      // A late caller may have joined after dispatch. Only resolve its remaining names on the next pass.
      for (const name of wanted) {
        if (!batch.names.has(name)) continue;
        const value = data.resolved.get(name);
        if (value) result.resolved.set(name, value);
        else {
          result.errors.set(name, data.errors.get(name) ?? "Hushkey secret missing");
          result.reasons.set(name, data.reasons.get(name) ?? "secret_missing");
        }
        wanted.delete(name);
      }
    }
    return result;
  }
}

export const secretCoordinator = new SecretCoordinator();
