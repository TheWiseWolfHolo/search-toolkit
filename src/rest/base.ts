import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { recordIncludedCredits } from "../allowance.js";
import {
  abortError, classifyFailure, HttpError, InvalidRequestError, isAbortError, parseRetryAfter, ProviderFaultError,
  retryAfterMsFromError, statusFromError, TargetPageError,
} from "../errors.js";
import { callWithRotation, failureFlags } from "../keys.js";
import { dedupeItems } from "../merge.js";
import { cleanError, redact, routeBlock } from "../provenance.js";
import { providerDefinitionFor } from "../providers/definitions.js";
import { renderPayload, type RenderOptions } from "../render.js";
import { keyFingerprint, maskKey, type PoolSelection, type RotationStore } from "../rotation.js";
import { hasUnresolvedHushkeyRef } from "../secrets.js";
import { safeSlice } from "../shape.js";
import type {
  CallOptions, KeySelection, MonthlyRequestQuota, PassiveAllowanceReport, PassiveBalanceReport,
  ProviderConfig, QuotaReportScope, SearchItem, ToolBinding,
} from "../types.js";
import { cleanDomains } from "../url-utils.js";
import { allowsEmptyKeysRestAdapter, isKeylessRestAdapter } from "./adapter-names.js";

export { allowsEmptyKeysRestAdapter, isKeylessRestAdapter } from "./adapter-names.js";
export { cleanDomains } from "../url-utils.js";

export const READ_ONLY_OPEN = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

export const KNOWN_ENDPOINT_SUFFIX = /\/(?:(?:res\/)?v\d+\/(?:web\/search|news\/search|images\/search|videos\/search|llm\/context|tools\/(?:search|fetch)|time-machine\/(?:search|fetch|versions)|search\/(?:developer|gov|public|research\/papers)|fetch\/public|batch\/scrape|search-premier|news-search|broad-search|image-search|search|extract|contents|scrape|fetch|map|crawl|agent|research|context|answer|billing|usage|chat\/completions|responses|ai\/language-model)|api\/v3\/contents\/search|web\/search|news\/search|images\/search|videos\/search|llm\/context|search-premier|news-search|broad-search|image-search|search|extract|contents|scrape|fetch|map|crawl|agent|research|context|answer|places|patents|videos|chat\/completions|responses|(?:res\/)?v\d+)$/i;

export const DEFAULT_MAX_JSON_BYTES = 10 * 1024 * 1024;
export const MAX_FETCH_URL_LENGTH = 8_192;
export const DIRECT_SEARCH_DEFAULT_ITEM_CHARS = 2_400;
export const DIRECT_SEARCH_TOTAL_CHARS = 24_000;
const DIRECT_SEARCH_EXPLICIT_TOTAL_CHARS = 48_000;
const DIRECT_SEARCH_MIN_ITEM_CHARS = 400;

export interface RestAdapterContext {
  signal?: AbortSignal;
  /** Borrow the rotation database for durable run receipts. The adapter must not close it. */
  database?: ReturnType<RotationStore["database"]>;
  /** Selected key slot index in config.keys, if keyed. */
  slot?: number;
  /** Selected key slot's configured org/account identifier, if any. */
  account?: string;
  /** Passively persist a live balance/credit reading observed on a normal API response. */
  recordBalance?: (report: PassiveBalanceReport) => void;
  /** Passively persist a live recurring included-allowance reading for renewable-allowance routing. */
  recordAllowance?: (report: PassiveAllowanceReport) => void;
  recordMonthlyRequestQuota?: (quota: MonthlyRequestQuota & { scope?: QuotaReportScope | undefined }) => void;
  recordFailure?: (error: unknown) => void;
}

export interface RestAdapter {
  tools(provider: string, config?: ProviderConfig): Tool[];
  call(
    tool: string,
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown>;
}

export class RestProvider {
  constructor(
    readonly name: string,
    private readonly config: ProviderConfig,
    private readonly rotation: RotationStore,
    private readonly adapter: RestAdapter,
    private readonly ensureSecrets?: (signal?: AbortSignal) => Promise<void>,
  ) {}

  bindings(): ToolBinding[] {
    return this.adapter.tools(this.name, this.config).map((tool) => {
      const idempotent = tool.annotations?.idempotentHint !== false && tool.annotations?.readOnlyHint !== false;
      return {
        provider: this.name,
        upstreamName: tool.name,
        exposed: tool,
        call: async (arguments_: Record<string, unknown>, options?: CallOptions) => this.call(tool.name, arguments_, options, idempotent),
      };
    });
  }

  private async call(
    tool: string,
    args: Record<string, unknown>,
    options: CallOptions & { signal?: AbortSignal } = {},
    idempotent = true,
  ): Promise<unknown> {
    if (options.signal?.aborted) {
      throw abortError(options.signal.reason);
    }
    if (this.config.keys.length === 0 && this.config.integration.kind === "rest" && allowsEmptyKeysRestAdapter(this.config.integration.adapter)) {
      return this.callWith({ provider: this.name, slot: 0, key: "", masked: "none", fingerprint: "keyless" }, tool, args, false, options.signal, false, idempotent);
    }
    if (this.ensureSecrets && hasUnresolvedHushkeyRef(this.config)) {
      await this.ensureSecrets(options.signal);
    }
    if (options.signal?.aborted) {
      throw abortError(options.signal.reason);
    }
    const allowExhausted = options.allowExhausted === true;
    return callWithRotation(
      this.rotation,
      this.name,
      this.config,
      {
        tools: [tool],
        idempotent,
        ...(options.slot !== undefined ? { pin: options.slot } : {}),
        ...(allowExhausted ? { allowExhausted: true } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      },
      (selection) => this.callWith(selection, tool, args, true, options.signal, allowExhausted, idempotent),
    );
  }

  private safeRecord(selection: KeySelection, outcome: Parameters<RotationStore["record"]>[1]): void {
    try {
      this.rotation.record(selection, outcome);
    } catch {
      // Rotation metrics are advisory; a busy or read-only SQLite file must never discard an upstream answer.
    }
  }

  private safeRecordWithPropagation(
    selection: KeySelection,
    outcome: Parameters<RotationStore["recordWithPropagation"]>[1],
    propagation?: Parameters<RotationStore["recordWithPropagation"]>[2],
  ): void {
    try {
      this.rotation.recordWithPropagation(selection, outcome, propagation);
    } catch {
      // Rotation metrics are advisory; a busy or read-only SQLite file must never discard an upstream answer.
    }
  }

  private recordError(selection: KeySelection, error: unknown, latencyMs: number, idempotent = true): void {
    const status = statusFromError(error);
    const retryAfterMs = retryAfterMsFromError(error);
    const ctx = { idempotent };
    const flags = failureFlags(error, ctx);
    const failure = classifyFailure(error, ctx);
    const outcome: Parameters<RotationStore["record"]>[1] = {
      ok: false,
      latencyMs,
      ...(status ? { httpStatus: status } : {}),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...flags,
      error: cleanError(error),
    };

    const benchScope = error instanceof ProviderFaultError ? error.benchScope : undefined;
    // Per-vertical/unscoped limits (e.g. Firecrawl INDEX_DAILY_LIMIT) must never bench the key or account siblings.
    if (benchScope === "none") {
      this.safeRecordWithPropagation(selection, { ...outcome, nonKeyError: true });
      return;
    }

    const account = selection.account ?? this.config.keyMeta?.[selection.slot]?.account;
    const effectiveSelection: KeySelection = account && !selection.account ? { ...selection, account } : selection;
    const siblingsForAccount = (): Array<{ key: string; keyRef?: string | undefined }> => {
      if (!account || benchScope === "slot") return [];
      return this.keysForScope(effectiveSelection, "account")
        .filter(({ slot }) => slot !== effectiveSelection.slot)
        .map(({ slot, key }) => ({
          key,
          ...(this.config.keyRefs?.[slot] ? { keyRef: this.config.keyRefs[slot] } : {}),
        }));
    };

    const workspaceQuotaOrRate = error instanceof ProviderFaultError
      && !error.stopProviderFailover
      && error.scope === "workspace"
      && (error.status === 402 || error.status === 429);

    if (workspaceQuotaOrRate) {
      // Single atomic transaction: records requests once on the triggering slot, benches it even without `account`,
      // and propagates cooldown/exhaustion to same-account siblings without polluting sibling request/failure counts.
      this.safeRecordWithPropagation(effectiveSelection, outcome, {
        siblings: siblingsForAccount(),
        status: error.status === 402 ? 402 : 429,
      });
      return;
    }

    const def = providerDefinitionFor(this.name, this.config);
    const isAccountScoped = (error instanceof ProviderFaultError && error.accountScoped === true)
      || (!(error instanceof ProviderFaultError) && def?.quota?.accountScopedBalance === true);
    const shouldPropagateAccount = failure.kind === "account_exhausted"
      || (failure.kind === "quota_exhausted" && isAccountScoped)
      || (benchScope === "account" && failure.benchKey);

    if (shouldPropagateAccount) {
      const siblings = siblingsForAccount();
      this.safeRecordWithPropagation(
        effectiveSelection,
        outcome,
        siblings.length ? { siblings } : undefined,
      );
      return;
    }

    this.safeRecordWithPropagation(effectiveSelection, outcome);
  }

  private keysForScope(selection: KeySelection, scope: QuotaReportScope): Array<{ slot: number; key: string }> {
    if (scope === "account" && selection.account) {
      const matched: Array<{ slot: number; key: string }> = [];
      this.config.keys.forEach((key, slot) => {
        if (this.config.keyMeta?.[slot]?.account === selection.account) {
          matched.push({ slot, key });
        }
      });
      if (matched.length) return matched;
    }
    return [{ slot: selection.slot, key: selection.key }];
  }

  private async callWith(
    selection: KeySelection,
    tool: string,
    args: Record<string, unknown>,
    trackRotation: boolean,
    signal?: AbortSignal,
    preserveExhausted = false,
    idempotent = true,
  ): Promise<unknown> {
    const started = performance.now();
    const callStartedAt = Date.now();
    let partialFatalError: unknown;
    const def = providerDefinitionFor(this.name, this.config);
    const account = selection.account ?? this.config.keyMeta?.[selection.slot]?.account;
    const effectiveSelection: KeySelection = account && !selection.account ? { ...selection, account } : selection;
    const context: RestAdapterContext = {
      ...(signal ? { signal } : {}),
      ...(def?.pool?.requiresJournal ? { database: this.rotation.database() } : {}),
      ...(trackRotation ? { slot: selection.slot } : {}),
      ...(account ? { account } : {}),
      recordBalance: (report) => {
        if (!trackRotation) return;
        const scope: QuotaReportScope = report.scope ?? "key";
        const observedAt = report.observedAt ?? callStartedAt;
        for (const { slot, key } of this.keysForScope(effectiveSelection, scope)) {
          try {
            this.rotation.recordQuota(this.name, key, report.remaining, {
              unit: report.unit,
              exhaustOnZero: report.exhaustOnZero ?? true,
              preserveStatusOnPositive: report.preserveStatusOnPositive ?? false,
              readStartedAt: observedAt,
              ...(this.config.keyRefs?.[slot] ? { keyRef: this.config.keyRefs[slot] } : {}),
              ...(report.planLimit !== undefined ? { planLimit: report.planLimit } : {}),
              ...(report.resetsAt !== undefined ? { resetsAt: report.resetsAt } : {}),
            });
          } catch {
            // Advisory passive balance; a busy or read-only DB must never abort a live HTTP 200 response.
          }
        }
      },
      recordAllowance: (report) => {
        if (!trackRotation) return;
        const scope: QuotaReportScope = report.scope ?? (account ? "account" : "key");
        const observedAt = report.observedAt ?? callStartedAt;
        for (const { key } of this.keysForScope(effectiveSelection, scope)) {
          try {
            recordIncludedCredits(
              this.rotation,
              this.name,
              key,
              report.remaining,
              report.capacity,
              observedAt,
              report.renewsAt,
              report.unit ?? "credits",
            );
          } catch {
            // Advisory allowance tracking; never fail a live response.
          }
        }
      },
      recordMonthlyRequestQuota: (quota) => {
        if (!trackRotation) return;
        const scope: QuotaReportScope = quota.scope ?? "key";
        const selectedAt = (selection as PoolSelection).selectedAt;
        for (const { slot, key } of this.keysForScope(effectiveSelection, scope)) {
          try {
            const target: PoolSelection = slot === effectiveSelection.slot
              ? effectiveSelection
              : {
                  provider: this.name,
                  slot,
                  key,
                  masked: maskKey(key),
                  fingerprint: keyFingerprint(key),
                  ...(account ? { account } : {}),
                  ...(this.config.keyRefs?.[slot] ? { keyRef: this.config.keyRefs[slot] } : {}),
                  ...(selectedAt !== undefined ? { selectedAt } : {}),
                };
            this.rotation.recordMonthlyRequestQuota(target, quota, selectedAt);
          } catch {
            // Advisory header quota; a busy or read-only DB must never abort a live HTTP 200 response.
          }
        }
      },
      recordFailure: (error) => {
        if (partialFatalError === undefined) partialFatalError = error;
      },
    };
    if (signal?.aborted) {
      throw abortError(signal.reason);
    }
    try {
      const rawPayload = await this.adapter.call(tool, args, selection.key, this.config, context);
      if (signal?.aborted) throw abortError(signal.reason);
      const payload = rawPayload && typeof rawPayload === "object" && Array.isArray((rawPayload as { items?: unknown }).items)
        ? { ...(rawPayload as Record<string, unknown>), items: dedupeItems((rawPayload as { items: SearchItem[] }).items) }
        : rawPayload;
      const latencyMs = Math.round(performance.now() - started);
      if (trackRotation) {
        if (partialFatalError === undefined) {
          this.safeRecord(selection, {
            ok: true,
            latencyMs,
            httpStatus: 200,
            ...(preserveExhausted ? { preserveExhausted: true } : {}),
          });
        } else if (isAbortError(partialFatalError, signal)) {
          try {
            this.rotation.releaseProbeLease(selection);
          } catch {
            // The lease expires on its own if the state file is unavailable.
          }
        } else {
          this.recordError(selection, partialFatalError, latencyMs, idempotent);
        }
      }
      const route = { provider: this.name, tool, upstreamTool: tool };
      const usage = extractPayloadUsage(payload);
      return {
        // Model-visible content: one compact route block, then readable text.
        content: [
          routeBlock(route),
          { type: "text", text: renderPayload(payload, directRenderOptions(payload, args)) },
        ],
        structuredContent: {
          provider: this.name,
          tool,
          route,
          keySlot: selection.masked,
          latencyMs,
          data: payload,
        },
        _meta: {
          searchToolkit: {
            provider: this.name,
            upstreamTool: tool,
            keySlot: selection.masked,
            latencyMs,
            route,
            ...(usage ? { usage } : {}),
          },
        },
      };
    } catch (error) {
      const latencyMs = Math.round(performance.now() - started);
      if (trackRotation) {
        if (isAbortError(error, signal) || error instanceof InvalidRequestError) {
          // Caller cancellation or local pre-request validation error: do not increment key failures or pollute key state.
        } else if (error instanceof TargetPageError) {
          // The upstream API worked, while the target page failed; record the call and last_error without counting a key failure.
          this.safeRecord(selection, {
            ok: true,
            latencyMs,
            httpStatus: 200,
            toolError: true,
            error: cleanError(error),
            ...(preserveExhausted ? { preserveExhausted: true } : {}),
          });
        } else {
          this.recordError(selection, error, latencyMs, idempotent);
        }
      }
      throw error;
    }
  }
}

export function baseUrlOf(config: ProviderConfig | undefined, fallback: string): string {
  return config?.integration.kind === "rest" && config.integration.baseUrl ? config.integration.baseUrl : fallback;
}

/**
 * Resolve effective timeout for a REST adapter call, honoring `config.integration.timeoutMs`
 * whenever configured and falling back to `defaultMs`.
 */
export function timeoutOf(
  config: ProviderConfig | undefined,
  defaultMs: number,
  bounds?: { minMs?: number; maxMs?: number },
): number {
  const minMs = bounds?.minMs ?? 1_000;
  const maxMs = bounds?.maxMs ?? 300_000;
  const configured = config?.integration.kind === "rest" && typeof config.integration.timeoutMs === "number" && Number.isFinite(config.integration.timeoutMs)
    ? config.integration.timeoutMs
    : undefined;
  const value = configured ?? defaultMs;
  return Math.min(maxMs, Math.max(minMs, Math.round(value)));
}

/**
 * Full URL of one endpoint under a provider's API root. A configured baseUrl may be the
 * root ("https://proxy.example/parallel") or, as older configs have it, a full
 * /v1/... endpoint; either way the endpoint path is appended to the root while keeping
 * any reverse-proxy path prefix intact.
 */
export function endpointOf(config: ProviderConfig | undefined, root: string, path: string): string {
  const base = baseUrlOf(config, root).replace(/\/+$/, "").replace(KNOWN_ENDPOINT_SUFFIX, "");
  return `${base}${path}`;
}

/** Validate that a target URL is an absolute http(s) URL without embedded credentials. */
export function validateFetchTargetUrl(raw: string, toolName = "fetch"): URL {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new InvalidRequestError(`${toolName} requires an absolute http(s) URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new InvalidRequestError(`${toolName} requires an http(s) URL`);
  }
  if (parsed.username || parsed.password) {
    throw new InvalidRequestError(`${toolName} rejects URLs with embedded credentials`);
  }
  if (trimmed.length > MAX_FETCH_URL_LENGTH) {
    throw new InvalidRequestError(`${toolName} URL exceeds ${MAX_FETCH_URL_LENGTH} characters`);
  }
  return parsed;
}

export interface CollectValidatedUrlsOptions {
  /** Reject input exceeding `maxUrls` with InvalidRequestError and validate every entry rather than silently truncating. */
  strictLimit?: boolean;
  /** Optional detail appended to the limit error message (e.g. "in keyless mode"). */
  limitDetail?: string;
}

/** Collect, validate, deduplicate, and cap `url` + `urls` arguments while preserving original trimmed URL strings. */
export function collectValidatedUrls(
  args: Record<string, unknown>,
  toolName: string,
  maxUrls: number,
  options?: CollectValidatedUrlsOptions,
): string[] {
  const raw: string[] = [];
  if (typeof args.url === "string" && args.url.trim()) raw.push(args.url.trim());
  if (Array.isArray(args.urls)) {
    for (const entry of args.urls) {
      const value = String(entry ?? "").trim();
      if (value) raw.push(value);
    }
  }
  if (!raw.length) throw new InvalidRequestError(`${toolName} requires url or urls`);
  const strictLimit = options?.strictLimit === true;
  const seen = new Set<string>();
  const valid: string[] = [];
  for (const candidate of raw) {
    validateFetchTargetUrl(candidate, toolName);
    if (!seen.has(candidate)) {
      seen.add(candidate);
      valid.push(candidate);
      if (!strictLimit && valid.length >= maxUrls) break;
    }
  }
  if (strictLimit && valid.length > maxUrls) {
    const suffix = options?.limitDetail ? ` ${options.limitDetail}` : "";
    throw new InvalidRequestError(`${toolName} accepts at most ${maxUrls} unique URLs${suffix}`);
  }
  return valid;
}

/** Strip scheme, path, query, fragment, and trailing slashes to bare hostnames. */
export function cleanHosts(values: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const domain of cleanDomains(values)) {
    const host = domain.replace(/\/.*$/, "");
    if (host && !seen.has(host)) {
      seen.add(host);
      out.push(host);
    }
  }
  return out;
}

/** Render one extracted page with a consistent Markdown heading, URL, optional date, and optional links list. */
export function formatExtractedPage(page: {
  title?: string;
  url?: string;
  date?: string;
  body: string;
  links?: readonly string[];
}): string {
  const title = page.title?.trim();
  const url = page.url?.trim();
  const rawDate = page.date?.trim();
  const date = rawDate ? (/^\d{4}-\d{2}-\d{2}/.test(rawDate) ? rawDate.slice(0, 10) : safeSlice(rawDate, 0, 40)) : undefined;
  const header = [
    title ? `# ${title}` : "",
    url ? `URL: ${url}${date ? ` (${date})` : ""}` : "",
  ].filter(Boolean).join("\n");
  const linksBlock = page.links && page.links.length
    ? `\n\nLinks:\n${page.links.join("\n")}`
    : "";
  return `${[header, page.body.trim()].filter(Boolean).join("\n\n")}${linksBlock}`;
}

/** Format one extracted link item (string or `{ url/href, text/title }`) as a Markdown bullet. */
export function formatExtractedLink(entry: unknown): string {
  if (typeof entry === "string") {
    const trimmed = entry.trim();
    return trimmed ? `- ${trimmed}` : "";
  }
  if (!entry || typeof entry !== "object") return "";
  const link = entry as Record<string, unknown>;
  const href = typeof link.url === "string" && link.url.trim()
    ? link.url.trim()
    : typeof link.href === "string" && link.href.trim()
      ? link.href.trim()
      : "";
  if (!href) return "";
  const label = typeof link.text === "string" && link.text.trim()
    ? link.text.trim()
    : typeof link.title === "string" && link.title.trim()
      ? link.title.trim()
      : "";
  return label ? `- ${label}: ${href}` : `- ${href}`;
}

export interface ReadLimitedTextOptions {
  /** When true (default), throw HttpError(502) if body exceeds maxBytes; when false, return the truncated prefix. */
  throwOnLimit?: boolean;
  /** Called only when returning a shortened response body. */
  onTruncated?: (() => void) | undefined;
}

/** Read a Response body as UTF-8 while enforcing a strict streaming byte cap. */
export async function readLimitedText(
  response: Response,
  maxBytes: number,
  options: ReadLimitedTextOptions = {},
): Promise<string> {
  const throwOnLimit = options.throwOnLimit !== false;
  const contentLengthHeader = response.headers.get("content-length");
  const contentEncoding = response.headers.get("content-encoding");
  if (throwOnLimit && contentLengthHeader && !contentEncoding) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new HttpError(`HTTP 502: response body exceeded ${maxBytes}-byte limit`, 502, undefined, { noKeyRetry: response.ok });
    }
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      if (throwOnLimit) throw new HttpError(`HTTP 502: response body exceeded ${maxBytes}-byte limit`, 502, undefined, { noKeyRetry: response.ok });
      options.onTruncated?.();
      // Stream-decode bounded bytes so multi-byte UTF-8 sequences cut at maxBytes never inject U+FFFD.
      const clipped = Buffer.from(text, "utf8").subarray(0, maxBytes);
      return new TextDecoder().decode(clipped, { stream: true });
    }
    return text;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        const overflow = totalBytes - maxBytes;
        const kept = value.subarray(0, Math.max(0, value.byteLength - overflow));
        await reader.cancel().catch(() => undefined);
        if (throwOnLimit) {
          throw new HttpError(`HTTP 502: response body exceeded ${maxBytes}-byte limit`, 502, undefined, { noKeyRetry: response.ok });
        }
        options.onTruncated?.();
        // Keep `{ stream: true }` so any split trailing UTF-8 byte sequence is discarded cleanly instead of U+FFFD.
        text += decoder.decode(kept, { stream: true });
        return text;
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    reader.releaseLock();
  }
}

/** Parse rate-limit reset duration from `Retry-After` or `X-RateLimit-Reset` / `RateLimit-Reset` headers. */
export function parseRateLimitResetMs(headers: Headers, now = Date.now()): number | undefined {
  const retryAfter = parseRetryAfter(headers.get("retry-after"), now);
  if (retryAfter !== undefined) return retryAfter;

  const rawReset = headers.get("x-ratelimit-reset")
    ?? headers.get("ratelimit-reset")
    ?? headers.get("x-ratelimit-reset-requests");
  if (!rawReset) return undefined;
  const trimmed = rawReset.trim();
  if (!trimmed) return undefined;

  if (trimmed.includes(",")) {
    const resets = rateLimitWindows(trimmed);
    const rawRem = headers.get("x-ratelimit-remaining") ?? headers.get("ratelimit-remaining");
    const rawLimit = headers.get("x-ratelimit-limit") ?? headers.get("ratelimit-limit");
    const remaining = rateLimitWindows(rawRem);
    const limits = rateLimitWindows(rawLimit);
    // Brave orders windows by subscription second, subscription month and optional organization second.
    // Exclude only explicit 0 (unlimited) windows; a missing X-RateLimit-Limit header must not hide an exhausted window.
    const exhausted = resets.filter((reset, index): reset is number =>
      reset !== undefined && remaining[index] === 0 && limits[index] !== 0);
    const seconds = exhausted.length ? Math.max(...exhausted) : resets[0];
    return seconds === undefined ? undefined : Math.round(seconds * 1000);
  }

  // OpenAI/xAI-style duration strings: "500ms", "2s", "1m30s", "2m".
  const durationMatch = trimmed.match(/^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/i);
  if (durationMatch && (durationMatch[1] || durationMatch[2] || durationMatch[3] || durationMatch[4])) {
    const hours = durationMatch[1] ? Number(durationMatch[1]) * 3_600_000 : 0;
    const minutes = durationMatch[2] ? Number(durationMatch[2]) * 60_000 : 0;
    const seconds = durationMatch[3] ? Number(durationMatch[3]) * 1_000 : 0;
    const millis = durationMatch[4] ? Number(durationMatch[4]) : 0;
    const total = hours + minutes + seconds + millis;
    if (Number.isFinite(total) && total >= 0) return Math.round(total);
  }

  const numeric = Number(trimmed);
  if (Number.isFinite(numeric) && numeric >= 0) {
    if (numeric > 1e12) return Math.max(0, Math.round(numeric - now));
    if (numeric > 1e9) return Math.max(0, Math.round(numeric * 1000 - now));
    return Math.round(numeric * 1000);
  }

  const parsedDate = Date.parse(trimmed);
  return Number.isFinite(parsedDate) ? Math.max(0, parsedDate - now) : undefined;
}

export function rateLimitWindows(value: string | null): Array<number | undefined> {
  return value?.split(",").map((part) => {
    const seconds = Number(part.trim());
    return part.trim() && Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
  }) ?? [];
}

export interface RequestJsonOptions {
  timeoutMs?: number;
  signal?: AbortSignal | undefined;
  maxBytes?: number;
  onHeaders?: (headers: Headers) => void;
  allowArray?: boolean;
}

export function postJson(url: string, headers: Record<string, string>, body: unknown, options: RequestJsonOptions): Promise<Record<string, unknown>> {
  return requestJson(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  }, options);
}

export function getJson(url: string, headers: Record<string, string>, options: RequestJsonOptions): Promise<Record<string, unknown>> {
  return requestJson(url, { headers }, options);
}

export async function requestJson(
  url: string,
  init: RequestInit,
  timeoutOrOptions: number | RequestJsonOptions = 15_000,
): Promise<Record<string, unknown>> {
  const opts: RequestJsonOptions = typeof timeoutOrOptions === "number"
    ? { timeoutMs: timeoutOrOptions }
    : timeoutOrOptions;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_JSON_BYTES;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;

  const response = await fetch(url, { ...init, redirect: "error", signal });
  if (opts.onHeaders) {
    try {
      opts.onHeaders(response.headers);
    } catch {
      // Advisory header hook must never abort a live response.
    }
  }
  const text = await readLimitedText(response, maxBytes, { throwOnLimit: response.ok });
  if (!response.ok) {
    const safe = redact(text).slice(0, 500);
    throw new HttpError(`HTTP ${response.status}: ${safe}`, response.status, parseRateLimitResetMs(response.headers));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    // A 200 with a non-JSON body is a gateway or captive-page problem, not a request error.
    // Redact before slicing so a secret split across the 120-char boundary is never leaked.
    throw new HttpError(
      `HTTP 502: non-JSON response (${redact(text).replace(/\s+/g, " ").slice(0, 120)})`,
      502,
      undefined,
      { noKeyRetry: true },
    );
  }
  if (parsed === null || typeof parsed !== "object" || (!opts.allowArray && Array.isArray(parsed))) {
    throw new HttpError("HTTP 502: unexpected non-object JSON response", 502, undefined, { noKeyRetry: true });
  }
  return parsed as Record<string, unknown>;
}

export function searchTool(name: string, title: string, description: string, extra: Record<string, unknown> = {}): Tool {
  return {
    name,
    title,
    description,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1, description: "Search query" },
        limit: { type: "integer", minimum: 1, maximum: 20, default: 6 },
        ...extra,
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: READ_ONLY_OPEN,
  };
}

function explicitItemBudget(args: Record<string, unknown>): { chars?: number; fullContent: boolean } {
  let chars: number | undefined;
  const pickPosInt = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
  for (const key of ["maxCharsPerResult", "contentMaxChars", "textMaxCharacters", "highlightsMaxCharacters", "maxCharacters", "snippetMaxLength"]) {
    const val = pickPosInt(args[key]);
    if (val !== undefined) chars = Math.max(chars ?? 0, val);
  }
  const contents = args.contents && typeof args.contents === "object" && !Array.isArray(args.contents)
    ? args.contents as Record<string, unknown>
    : undefined;
  if (contents) {
    for (const sub of [contents.text, contents.highlights]) {
      if (sub && typeof sub === "object" && !Array.isArray(sub)) {
        const val = pickPosInt((sub as Record<string, unknown>).maxCharacters);
        if (val !== undefined) chars = Math.max(chars ?? 0, val);
      }
    }
  }
  const fullContent = args.fullContent === true
    || args.needContent === true
    || args.contentLevel === "full_page"
    || (args.includeRawContent !== undefined && args.includeRawContent !== false)
    || args.text === true
    || contents?.text === true
    || (Boolean(args.scrapeOptions) && typeof args.scrapeOptions === "object" && !Array.isArray(args.scrapeOptions));
  return { ...(chars !== undefined ? { chars } : {}), fullContent };
}

function directRenderOptions(payload: unknown, args: Record<string, unknown>): RenderOptions {
  const base: RenderOptions = { dedupe: false };
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return base;
  const items = (payload as { items?: unknown }).items;
  if (!Array.isArray(items) || items.length === 0) return base;

  let totalTextChars = 0;
  let maxItemChars = 0;
  for (const entry of items) {
    const text = entry && typeof entry === "object" ? (entry as { text?: unknown }).text : undefined;
    if (typeof text === "string") {
      totalTextChars += text.length;
      if (text.length > maxItemChars) maxItemChars = text.length;
    }
  }

  const budget = explicitItemBudget(args);
  const query = typeof args.query === "string" && args.query.trim() ? args.query.trim() : undefined;

  if (!budget.fullContent && budget.chars === undefined) {
    if (maxItemChars <= DIRECT_SEARCH_DEFAULT_ITEM_CHARS && totalTextChars <= DIRECT_SEARCH_TOTAL_CHARS) {
      return base;
    }
    const perItem = totalTextChars > DIRECT_SEARCH_TOTAL_CHARS
      ? Math.min(
          DIRECT_SEARCH_DEFAULT_ITEM_CHARS,
          Math.max(DIRECT_SEARCH_MIN_ITEM_CHARS, Math.floor(DIRECT_SEARCH_TOTAL_CHARS / items.length)),
        )
      : DIRECT_SEARCH_DEFAULT_ITEM_CHARS;
    return { ...base, maxCharsPerItem: perItem, ...(query ? { query } : {}) };
  }

  const totalCeiling = DIRECT_SEARCH_EXPLICIT_TOTAL_CHARS;
  const requestedPerItem = budget.chars !== undefined
    ? Math.max(DIRECT_SEARCH_DEFAULT_ITEM_CHARS, Math.min(budget.chars, 16_000))
    : undefined;
  if (totalTextChars <= totalCeiling && (requestedPerItem === undefined || maxItemChars <= requestedPerItem)) {
    return base;
  }
  const converged = Math.max(DIRECT_SEARCH_MIN_ITEM_CHARS, Math.floor(totalCeiling / items.length));
  const perItem = requestedPerItem !== undefined ? Math.min(requestedPerItem, converged) : converged;
  return { ...base, maxCharsPerItem: perItem, ...(query ? { query } : {}) };
}

function extractPayloadUsage(payload: unknown): Record<string, unknown> | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const rec = payload as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (rec.usage !== undefined && rec.usage !== null) {
    if (typeof rec.usage === "object" && !Array.isArray(rec.usage)) {
      Object.assign(out, rec.usage as Record<string, unknown>);
    } else {
      out.usage = rec.usage;
    }
  }
  if (typeof rec.creditsUsed === "number" && Number.isFinite(rec.creditsUsed)) {
    out.creditsUsed = rec.creditsUsed;
  }
  if (rec.costDollars !== undefined && rec.costDollars !== null) {
    out.costDollars = rec.costDollars;
  }
  return Object.keys(out).length ? out : undefined;
}
