import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  abortError,
  HttpError,
  isAbortError,
  isConnectionFailure,
  isPolicyBlock,
  isSharedRateLimit,
  keyFaultStatusFromToolText,
  statusFromError,
  TargetPageError,
  textOfContent,
  ToolResultError,
  type ToolIntent,
} from "./errors.js";
import { callWithRotation, failureFlags } from "./keys.js";
import { dedupeItems } from "./merge.js";
import { cleanError, routeBlock } from "./provenance.js";
import { DEFAULT_FIRECRAWL_TOOLS, providerDefinitionFor } from "./providers/definitions.js";
import { renderPayload } from "./render.js";
import { extractUpstreamSearchItems } from "./rest/normalize.js";
import { keyFingerprint, maskKey, type RotationStore } from "./rotation.js";
import { hasUnresolvedHushkeyRef } from "./secrets.js";
import type { CallOptions, KeySelection, ProviderConfig, ToolBinding } from "./types.js";
import { PACKAGE_VERSION } from "./version.js";

export { DEFAULT_FIRECRAWL_TOOLS } from "./providers/definitions.js";

const ANYSEARCH_SCRUBBED_402 = "anysearch HTTP 402: quota or credit exhausted (response body omitted for security)";
const SHARED_LIMIT_CODES = new Set([
  "index_daily_limit", "spend_cap_exceeded", "quota_for_entity_exceeded", "free_allowance_exhausted", "budget_exceeded",
]);

const DISCOVERY_TIMEOUT_MS = 25_000;
const DEFAULT_CALL_TIMEOUT_MS = 30_000;
const DEFAULT_JOB_TIMEOUT_MS = 120_000;
// Past this many keys, or after a timeout, another key will not help: the upstream itself is unreachable.
const DISCOVERY_MAX_KEYS = 3;
// Close idle local stdio_mcp child processes and remote_mcp transports after 10 minutes of inactivity;
// invoke() transparently reconnects / respawns them on the next call.
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000;
const STDIO_ENV_ALLOWLIST = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "COMSPEC", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
  "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME",
  "TEMP", "TMP", "TMPDIR", "NODE_ENV", "NODE_OPTIONS", "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
  "UV_CACHE_DIR", "NPM_CONFIG_CACHE", "LANG", "LC_ALL", "TZ",
]);

function safeStdioEnv(extra: Record<string, string> | undefined, envKey: string, keyValue: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && STDIO_ENV_ALLOWLIST.has(name.toUpperCase())) {
      env[name] = value;
    }
  }
  if (extra) Object.assign(env, extra);
  env[envKey] = keyValue;
  return env;
}

export function inferToolIntent(upstreamName: string): ToolIntent {
  const normalized = sanitizeName(upstreamName);
  if (/(?:^|_)(?:fetch|scrape|extract|contents|read)(?:_|$)/.test(normalized)) return "fetch";
  if (/(?:^|_)(?:search|lens|context|news|images|scholar)(?:_|$)/.test(normalized)) return "search";
  return "other";
}

function isLongRunningTool(upstreamName: string): boolean {
  const normalized = sanitizeName(upstreamName);
  return /(?:^|_)(?:agent|crawl|research|batch)(?:_|$)/.test(normalized);
}

interface ClientEntry {
  client: Client;
  inFlight: number;
  closing?: boolean;
  idleTimer?: NodeJS.Timeout;
  close(): Promise<void>;
}

export class UpstreamMcpProvider {
  private readonly clients = new Map<string, Promise<ClientEntry>>();
  private closed = false;

  constructor(
    readonly name: string,
    private readonly config: ProviderConfig,
    private readonly rotation: RotationStore,
    private readonly ensureSecrets?: (signal?: AbortSignal) => Promise<void>,
  ) {}

  /** Wrap discovered upstream tools as exposed bindings; descriptions are shaped later by the toolkit. */
  bindingsFor(discovered: Tool[]): ToolBinding[] {
    // outputSchema is dropped: results are rewritten into this server's own shape, which would not match it.
    return filterUpstreamTools(this.name, this.config, discovered).map(({ outputSchema: _upstreamShape, ...tool }) => {
      const annotations = safeToolAnnotations(tool);
      // Never let a positive hint override an explicit write, job or no-replay flag.
      const nonReplayable = tool.annotations?.readOnlyHint === false || tool.annotations?.destructiveHint === true
        || annotations?.readOnlyHint === false || annotations?.destructiveHint === true
        || annotations?.idempotentHint === false || isLongRunningTool(tool.name);
      const replay = nonReplayable ? "never"
        : annotations?.readOnlyHint === true || annotations?.idempotentHint === true ? "read" : "rejection-only";
      return {
        provider: this.name,
        upstreamName: tool.name,
        exposed: {
          ...tool,
          name: `${this.name}_${sanitizeName(tool.name)}`,
          title: tool.title ? `${this.name}: ${tool.title}` : `${this.name}: ${tool.name}`,
          description: tool.description ?? "",
          annotations: nonReplayable ? { ...annotations, idempotentHint: false } : annotations,
        },
        call: async (arguments_: Record<string, unknown>, options?: CallOptions) => this.call(tool.name, arguments_, replay, options),
      };
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    const entries = await Promise.allSettled(this.clients.values());
    this.clients.clear();
    await Promise.allSettled(entries.flatMap((entry) => entry.status === "fulfilled" ? [entry.value.close()] : []));
  }

  /** List the live upstream catalog, falling back across keys so one bad key cannot hide a provider. */
  async discover(): Promise<Tool[]> {
    const keylessRemote = this.config.integration.kind === "remote_mcp" && this.config.integration.auth.kind === "none" && this.config.keys.length === 0;
    if (keylessRemote) {
      const selection: KeySelection = { provider: this.name, slot: 0, key: "", masked: "none", fingerprint: "keyless" };
      const pending = this.clientFor(selection);
      try {
        const entry = await withTimeout(pending, this.connectTimeoutMs(), `${this.name} connect`);
        this.beginUse(entry);
        try {
          return await withTimeout(listAllTools(entry.client), this.connectTimeoutMs(), `${this.name} tools/list`);
        } finally {
          this.endUse(selection, pending, entry);
        }
      } catch (error) {
        await this.dropClient(selection, pending);
        throw error;
      }
    }
    if (this.ensureSecrets && hasUnresolvedHushkeyRef(this.config)) {
      await this.ensureSecrets();
    }
    const keys = this.config.keys;
    if (!keys.length) throw new Error(`${this.name} has no API key for MCP discovery`);
    const usable = this.rotation.usableSlots(this.name, keys);
    const order = usable.length ? usable : this.rotation.slotSummary(this.name, keys).sunk;
    if (!order.length) throw new Error(`${this.name}: all keys are cooling down, discovery deferred`);
    let lastError: unknown;
    for (const slot of order.slice(0, DISCOVERY_MAX_KEYS)) {
      const key = keys[slot] as string;
      const selection = selectionFor(this.name, slot, key);
      const pending = this.clientFor(selection);
      try {
        const entry = await withTimeout(pending, this.connectTimeoutMs(), `${this.name} connect`);
        this.beginUse(entry);
        try {
          return await withTimeout(listAllTools(entry.client), this.connectTimeoutMs(), `${this.name} tools/list`);
        } finally {
          this.endUse(selection, pending, entry);
        }
      } catch (error) {
        lastError = error;
        await this.dropClient(selection, pending);
        if (isPolicyBlock(error) || isSharedRateLimit(error)) throw error;
        const status = statusFromError(error);
        if (status === 401 || status === 402 || status === 403 || status === 429 || status === 432 || status === 433 || status === 434) {
          this.safeRecord(selection, {
            ok: false,
            latencyMs: 0,
            httpStatus: status,
            ...failureFlags(error),
            error: cleanError(error),
          });
        }
        if (error instanceof Error && /timed out after/.test(error.message)) break;
      }
    }
    throw lastError;
  }

  private async call(upstreamName: string, arguments_: Record<string, unknown>, replay: "never" | "read" | "rejection-only", options: CallOptions = {}): Promise<unknown> {
    if (options.signal?.aborted) throw abortError(options.signal.reason);
    if (this.config.keys.length === 0 && this.config.integration.kind === "remote_mcp" && this.config.integration.auth.kind === "none") {
      return this.callWith({ provider: this.name, slot: 0, key: "", masked: "none", fingerprint: "keyless" }, upstreamName, arguments_, false, replay === "read", options.signal);
    }
    if (this.ensureSecrets && hasUnresolvedHushkeyRef(this.config)) {
      await this.ensureSecrets(options.signal);
    }
    if (options.signal?.aborted) throw abortError(options.signal.reason);
    return callWithRotation(
      this.rotation,
      this.name,
      this.config,
      {
        tools: [upstreamName, `${this.name}_${sanitizeName(upstreamName)}`],
        idempotent: replay === "read",
        rejectionOnly: replay === "rejection-only",
        ...(options.slot !== undefined ? { pin: options.slot } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      },
      (selection) => this.callWith(selection, upstreamName, arguments_, true, replay === "read", options.signal),
    );
  }

  private safeRecord(selection: KeySelection, outcome: Parameters<RotationStore["record"]>[1]): void {
    try {
      this.rotation.record(selection, outcome);
    } catch {
      // Rotation state is advisory; a busy state file must not discard a completed upstream tool call.
    }
  }

  private async callWith(
    selection: KeySelection,
    upstreamName: string,
    arguments_: Record<string, unknown>,
    trackRotation: boolean,
    idempotent: boolean,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) throw abortError(signal.reason);
    const started = performance.now();
    const intent = inferToolIntent(upstreamName);
    try {
      const result = await this.invoke(selection, upstreamName, arguments_, idempotent, signal);
      if (signal?.aborted) throw abortError(signal.reason);
      const latencyMs = Math.round(performance.now() - started);
      if (result.isError) {
        const text = textOfContent(result.content);
        // Some servers put the scope only in structuredContent. A generic 402
        // would incorrectly mark a team-wide daily limit as a bad search key.
        const detail = (result.structuredContent as { error?: { code?: unknown; status?: unknown } } | undefined)?.error;
        const code = typeof detail?.code === "string" ? detail.code.toLowerCase() : "";
        if (SHARED_LIMIT_CODES.has(code)) {
          throw new ToolResultError(`${this.name} upstream limit: ${code}`, [], typeof detail?.status === "number" ? detail.status : 402);
        }
        if (detail?.status === 432 || detail?.status === 433 || detail?.status === 434) {
          throw new ToolResultError(`${this.name} upstream limit: ${text.slice(0, 500)}`, [], detail.status);
        }
        const keyFault = structuredKeyFault(result.structuredContent) ?? keyFaultStatusFromToolText(text, intent);
        if (keyFault) {
          if (providerDefinitionFor(this.name, this.config)?.security?.scrub402Body && keyFault === 402) {
            throw new ToolResultError(ANYSEARCH_SCRUBBED_402, [], 402);
          }
          const rejected = !result.structuredContent && !/\b(?:run|job|task|receipt|billed|charged|accepted|submitted|executed)\b/i.test(text)
            && ((keyFault === 401 && /invalid[ _-]+api[ _-]*key|api[ _-]*key[ _-]+(?:is )?(?:invalid|revoked|expired)/i.test(text))
              || (keyFault === 429 && /rate[ _-]*limit|too many requests/i.test(text) && /retry|try again/i.test(text)));
          throw new ToolResultError(`${this.name} upstream tool error: ${text.slice(0, 500)}`, result.content as unknown[], keyFault, rejected);
        }
        // The key and transport worked; the tool rejected this particular request or target page.
        if (trackRotation) this.safeRecord(selection, { ok: true, latencyMs, toolError: true, error: `tool error: ${cleanError(text)}` });
        return appendRotationMetadata(result, this.name, upstreamName, selection.masked, latencyMs);
      }
      if (trackRotation) this.safeRecord(selection, { ok: true, latencyMs });
      return appendRotationMetadata(result, this.name, upstreamName, selection.masked, latencyMs);
    } catch (rawError) {
      if (isAbortError(rawError, signal)) throw rawError;
      const latencyMs = Math.round(performance.now() - started);
      let error = isPolicyBlock(rawError) ? rawError : normalizeFetchRpcError(rawError, intent);
      const httpStatus = statusFromError(error);
      if (providerDefinitionFor(this.name, this.config)?.security?.scrub402Body && httpStatus === 402) {
        error = new HttpError(isPolicyBlock(error) ? `${this.name} HTTP 402: account budget limit` : ANYSEARCH_SCRUBBED_402, 402);
      }
      if (trackRotation) {
        this.safeRecord(selection, {
          ok: false,
          latencyMs,
          ...(httpStatus ? { httpStatus } : {}),
          ...failureFlags(error),
          error: cleanError(error),
        });
      }
      throw error;
    }
  }

  /** One tool call; a dead transport (closed stdio child, expired session) is rebuilt once on the same key. */
  private async invoke(
    selection: KeySelection,
    upstreamName: string,
    arguments_: Record<string, unknown>,
    idempotent: boolean,
    signal?: AbortSignal,
  ) {
    const connectTimeout = this.connectTimeoutMs();
    const rpcTimeout = this.callTimeoutMs(upstreamName);
    for (let attempt = 0; ; attempt += 1) {
      if (signal?.aborted) throw abortError(signal.reason);
      const pending = this.clientFor(selection);
      let entry: ClientEntry;
      try {
        entry = await withTimeout(pending, connectTimeout, `${this.name} connect`, signal);
      } catch (error) {
        if (isAbortError(error, signal)) throw error;
        await this.dropClient(selection, pending);
        if (attempt > 0 || !isConnectionFailure(error)) throw error;
        continue;
      }
      this.beginUse(entry);
      try {
        return await entry.client.callTool(
          { name: upstreamName, arguments: arguments_ },
          undefined,
          { timeout: rpcTimeout, ...(signal ? { signal } : {}) },
        );
      } catch (error) {
        if (isAbortError(error, signal)) throw error;
        if (!isConnectionFailure(error)) throw error;
        await this.dropClient(selection, pending);
        if (!idempotent || attempt > 0) throw error;
      } finally {
        this.endUse(selection, pending, entry);
      }
    }
  }

  private connectTimeoutMs(): number {
    if (this.config.integration.kind === "remote_mcp" || this.config.integration.kind === "stdio_mcp") {
      const configured = this.config.integration.timeoutMs;
      if (typeof configured === "number" && Number.isInteger(configured) && configured >= 1_000) {
        return Math.min(configured, DISCOVERY_TIMEOUT_MS);
      }
    }
    return DISCOVERY_TIMEOUT_MS;
  }

  private callTimeoutMs(upstreamName: string): number {
    if (this.config.integration.kind === "remote_mcp" || this.config.integration.kind === "stdio_mcp") {
      const configured = this.config.integration.timeoutMs;
      if (typeof configured === "number" && Number.isInteger(configured) && configured >= 1_000) {
        return configured;
      }
    }
    return isLongRunningTool(upstreamName) ? DEFAULT_JOB_TIMEOUT_MS : DEFAULT_CALL_TIMEOUT_MS;
  }

  private idleTimeoutMs(): number {
    if (this.config.integration.kind !== "stdio_mcp" && this.config.integration.kind !== "remote_mcp") return 0;
    const configured = this.config.integration.idleTimeoutMs;
    return typeof configured === "number" && Number.isInteger(configured) && configured >= 0
      ? configured
      : DEFAULT_IDLE_TIMEOUT_MS;
  }

  private beginUse(entry: ClientEntry): void {
    entry.inFlight += 1;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      delete entry.idleTimer;
    }
  }

  private endUse(selection: KeySelection, pending: Promise<ClientEntry>, entry: ClientEntry): void {
    entry.inFlight = Math.max(0, entry.inFlight - 1);
    if (entry.closing) {
      if (entry.inFlight === 0) void entry.close().catch(() => undefined);
      return;
    }
    const idleMs = this.idleTimeoutMs();
    if (entry.inFlight > 0 || this.closed || idleMs <= 0) return;
    if (this.clients.get(selection.fingerprint) !== pending) return;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      delete entry.idleTimer;
      if (entry.inFlight === 0) void this.dropClient(selection, pending);
    }, idleMs);
    entry.idleTimer.unref();
  }

  private clientFor(selection: KeySelection): Promise<ClientEntry> {
    if (this.closed) return Promise.reject(new Error(`${this.name} upstream is closed`));
    let pending = this.clients.get(selection.fingerprint);
    if (!pending) {
      const created = this.createClient(selection).then(async (entry) => {
        if (this.closed) {
          await entry.close().catch(() => undefined);
          throw new Error(`${this.name} upstream is closed`);
        }
        // A crashed child process or closed session must not stay cached.
        entry.client.onclose = () => {
          if (entry.idleTimer) {
            clearTimeout(entry.idleTimer);
            delete entry.idleTimer;
          }
          if (this.clients.get(selection.fingerprint) === created) this.clients.delete(selection.fingerprint);
        };
        return entry;
      });
      pending = created;
      this.clients.set(selection.fingerprint, created);
      // A failed connect must not poison the slot for the rest of the process.
      created.catch(() => {
        if (this.clients.get(selection.fingerprint) === created) this.clients.delete(selection.fingerprint);
      });
    }
    return pending;
  }

  private async dropClient(selection: KeySelection, expected?: Promise<ClientEntry>): Promise<void> {
    const pending = this.clients.get(selection.fingerprint);
    if (expected && pending !== expected) return;
    this.clients.delete(selection.fingerprint);
    if (!pending) return;
    // Unlist immediately so new calls build a fresh transport, but wait for healthy sibling calls to finish before closing.
    void pending.then((entry) => {
      entry.closing = true;
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        delete entry.idleTimer;
      }
      if (entry.inFlight === 0) return entry.close();
      return undefined;
    }).catch(() => undefined);
  }

  private async createClient(selection: KeySelection): Promise<ClientEntry> {
    const client = new Client(
      { name: `search-toolkit-${this.name}-${selection.slot}`, version: PACKAGE_VERSION },
      { capabilities: {} },
    );
    const integration = this.config.integration;
    if (integration.kind === "remote_mcp") {
      const url = new URL(integration.url);
      const headers = new Headers(integration.headers ?? {});
      const clientHeader = providerDefinitionFor(this.name, this.config)?.mcpPolicy?.clientHeader;
      if (clientHeader && new RegExp(`^(?:${clientHeader.prefix}[\\d.]+)?$`).test(headers.get(clientHeader.name) ?? "")) {
        headers.set(clientHeader.name, `${clientHeader.prefix}${PACKAGE_VERSION}`);
      }
      if (integration.auth.kind === "query") url.searchParams.set(integration.auth.name, selection.key);
      if (integration.auth.kind === "header") headers.set(integration.auth.name, selection.key);
      if (integration.auth.kind === "bearer") headers.set("Authorization", `Bearer ${selection.key}`);
      const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers } });
      try {
        await client.connect(transport, { timeout: this.connectTimeoutMs() });
      } catch (error) {
        await transport.close().catch(() => undefined);
        throw error;
      }
      let closed = false;
      const entry: ClientEntry = {
        client,
        inFlight: 0,
        close: async () => {
          if (closed) return;
          closed = true;
          if (entry.idleTimer) {
            clearTimeout(entry.idleTimer);
            delete entry.idleTimer;
          }
          await transport.close();
        },
      };
      return entry;
    }
    if (integration.kind === "stdio_mcp") {
      const command = process.platform === "win32" && integration.command === "npx" ? "npx.cmd" : integration.command;
      const transport = new StdioClientTransport({
        command,
        args: integration.args,
        env: safeStdioEnv(integration.env, integration.envKey, selection.key),
        stderr: "pipe",
      });
      // Drain stderr before connecting so a chatty startup cannot fill the OS pipe buffer and stall handshake.
      transport.stderr?.on("data", () => undefined);
      try {
        await client.connect(transport, { timeout: this.connectTimeoutMs() });
      } catch (error) {
        await transport.close().catch(() => undefined);
        throw error;
      }
      let closed = false;
      const entry: ClientEntry = {
        client,
        inFlight: 0,
        close: async () => {
          if (closed) return;
          closed = true;
          if (entry.idleTimer) {
            clearTimeout(entry.idleTimer);
            delete entry.idleTimer;
          }
          await transport.close();
        },
      };
      return entry;
    }
    throw new Error(`${this.name} is not an MCP integration`);
  }
}

/**
 * For fetch/scrape MCP tools, a negative JSON-RPC error whose message describes
 * a target-page 401/403/404/429 (not a qualified provider key/quota fault) must
 * become a TargetPageError so healthy API keys are never disabled.
 */
function normalizeFetchRpcError(error: unknown, intent: ToolIntent): unknown {
  if (intent !== "fetch" || !error || typeof error !== "object" || !("code" in error)) return error;
  const code = (error as { code?: unknown }).code;
  if (typeof code !== "number" || code >= 0) return error;
  // Preserve MCP transport/timeout/invalid-params codes.
  if (code === -32_000 || code === -32_001 || code === -32_601 || code === -32_602) return error;
  const text = error instanceof Error ? error.message : String(error);
  if (keyFaultStatusFromToolText(text, "fetch") !== undefined) return error;
  const pageMatch = text.match(/(?:status(?:\s+code)?|HTTP)\s*:?\s*(401|403|404|410|429|451|5\d{2})\b/i);
  const pageStatus = pageMatch?.[1] ? Number(pageMatch[1]) : undefined;
  if (pageStatus !== undefined || /unauthori[sz]ed|forbidden|too\s+many\s+requests|rate[\s_-]?limit|blocked|captcha|cloudflare|not\s+found/i.test(text)) {
    return new TargetPageError(text, pageStatus);
  }
  return error;
}

/**
 * Firecrawl 3.3x+ reports API failures as `{ success: false, error: { code, status } }`.
 * Only codes that describe the key count; a 403 there can be the target site refusing.
 */
export function structuredKeyFault(structured: unknown): number | undefined {
  const error = (structured as { error?: { code?: unknown; status?: unknown } } | undefined)?.error;
  if (!error || typeof error !== "object") return undefined;
  const code = typeof error.code === "string" ? error.code.toLowerCase() : "";
  if (SHARED_LIMIT_CODES.has(code)) return undefined;
  if (code === "insufficient_credits" || error.status === 402) return 402;
  if (code === "unauthorized" || error.status === 401) return 401;
  if (code === "rate_limited" || error.status === 429) return 429;
  return undefined;
}

export function selectionFor(provider: string, slot: number, key: string): KeySelection {
  return { provider, slot, key, masked: maskKey(key), fingerprint: keyFingerprint(key) };
}

async function listAllTools(client: Client): Promise<Tool[]> {
  const tools: Tool[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : {});
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor);
  return tools;
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw abortError(signal.reason);
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
        if (signal) {
          onAbort = () => reject(abortError(signal.reason));
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export function sanitizeName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
}

export function filterUpstreamTools(provider: string, config: ProviderConfig, tools: Tool[]): Tool[] {
  const mcpPolicy = providerDefinitionFor(provider, config)?.mcpPolicy;
  const defaultAllow = mcpPolicy?.defaultAllowTools ? [...mcpPolicy.defaultAllowTools] : undefined;
  const allow = config.toolPolicy?.allow ?? defaultAllow;
  const deny = new Set(config.toolPolicy?.deny ?? []);
  const explicitlyAllowed = new Set(config.toolPolicy?.allow ?? []);
  for (const name of mcpPolicy?.defaultDenyTools ?? []) if (!explicitlyAllowed.has(name)) deny.add(name);
  return tools.filter((tool) => {
    const allowed = !allow || allow.includes("*") || allow.includes(tool.name);
    return allowed && !deny.has(tool.name);
  });
}

export function safeToolAnnotations(tool: Tool): Tool["annotations"] {
  const annotations = { ...tool.annotations };
  const name = sanitizeName(tool.name);
  const destructive = /(?:^|_)(?:delete|remove|destroy|revoke)(?:_|$)/.test(name);
  const retrieval = /(?:^|_)(?:search|fetch|scrape|extract|map|list|get|status|check|read|inspect|related)(?:_|$)/.test(name);
  const explicitWrite = /(?:^|_)(?:create|update|patch|set|run|start|stop|feedback|interact)(?:_|$)/.test(name);
  const job = /(?:^|_)(?:agent|crawl|parse|research)(?:_|$)/.test(name);
  if (destructive) return { ...annotations, readOnlyHint: false, destructiveHint: true };
  if (explicitWrite) return { ...annotations, readOnlyHint: false, destructiveHint: false };
  if (retrieval) return { ...annotations, readOnlyHint: true, destructiveHint: false };
  if (job) return { ...annotations, readOnlyHint: false, destructiveHint: false };
  return annotations;
}

export function appendRotationMetadata(
  result: unknown,
  provider: string,
  upstreamTool: string,
  masked: string,
  latencyMs: number,
): unknown {
  if (!result || typeof result !== "object") return result;
  const record = result as Record<string, unknown>;
  const meta = record._meta && typeof record._meta === "object"
    ? record._meta as Record<string, unknown>
    : {};
  const searchToolkitMeta = meta.searchToolkit && typeof meta.searchToolkit === "object"
    ? meta.searchToolkit as Record<string, unknown>
    : {};
  const route = {
    provider,
    tool: `${provider}_${sanitizeName(upstreamTool)}`,
    upstreamTool,
  };
  const extracted = extractUpstreamSearchItems(upstreamTool, record, provider);
  const items = extracted ? dedupeItems(extracted) : undefined;
  const upstreamStructured = record.structuredContent && typeof record.structuredContent === "object"
    ? record.structuredContent as Record<string, unknown>
    : undefined;
  const upstreamAnswer = typeof upstreamStructured?.answer === "string" && upstreamStructured.answer.trim()
    ? upstreamStructured.answer
    : undefined;
  const rawWarnings = [
    ...(Array.isArray(upstreamStructured?.warnings) ? upstreamStructured.warnings : []),
    ...(Array.isArray(upstreamStructured?.notices) ? upstreamStructured.notices : []),
  ];
  const upstreamWarnings = rawWarnings.length ? rawWarnings : undefined;
  const data = items
    ? {
        items,
        ...(upstreamAnswer ? { answer: upstreamAnswer } : {}),
        ...(upstreamWarnings ? { warnings: upstreamWarnings } : {}),
      }
    : undefined;
  const content = data
    ? [{ type: "text", text: renderPayload(data, { dedupe: false }) }]
    : Array.isArray(record.content) ? record.content : [];
  return {
    ...record,
    content: [routeBlock(route), ...content],
    ...(data
      ? {
          structuredContent: {
            provider,
            tool: route.tool,
            route,
            keySlot: masked,
            latencyMs,
            data,
          },
        }
      : {}),
    _meta: {
      ...meta,
      searchToolkit: { ...searchToolkitMeta, provider, upstreamTool, keySlot: masked, latencyMs, route },
    },
  };
}
