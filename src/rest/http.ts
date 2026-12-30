import {
  abortError, HttpError, isAbortError, ProviderFaultError, ProviderRejectedError,
} from "../errors.js";
import { redact } from "../provenance.js";
import type { ProviderConfig } from "../types.js";
import {
  baseUrlOf, DEFAULT_MAX_JSON_BYTES, parseRateLimitResetMs, readLimitedText,
  type RestAdapterContext,
} from "./base.js";

export interface HttpErrorContext {
  status: number;
  headers: Headers;
  rawText: string;
  parsed?: Record<string, unknown> | undefined;
  retryAfterMs?: number | undefined;
  url: string;
  method: string;
}

export interface ProviderHttpOptions {
  timeoutMs?: number;
  signal?: AbortSignal | undefined;
  maxBytes?: number;
  allowArray?: boolean;
  /** Allow 204 / empty body on HTTP 2xx, returning `{}`. */
  allowEmptyBody?: boolean;
  /** Classify non-2xx HTTP responses on the FULL untrimmed body before fallback to HttpError. Return `{ okValue }` to treat as a synthetic success (e.g. Linkup NO_RESULT). */
  classifyHttpError?: (ctx: HttpErrorContext) => Error | { okValue: Record<string, unknown> } | undefined;
  /** Inspect HTTP 2xx parsed JSON for business-level error envelopes. */
  checkBusinessError?: (data: Record<string, unknown>, headers: Headers, url: string) => Error | undefined;
  /** Called for every HTTP response (both 2xx and error responses) to record passive headers. */
  onHeaders?: (headers: Headers, status: number) => void;
  /** Called on HTTP 2xx parsed JSON before returning. */
  onSuccessBody?: (data: Record<string, unknown>, headers: Headers) => void;
  /**
   * When true, convert mid-flight network/timeout drops into unknown-acceptance ProviderFaultError
   * (prevents retrying another key on the same provider while still allowing idempotent provider failover
   * unless `stopProviderFailover: true` is passed).
   */
  guardNetworkDropAsUnknownAcceptance?: boolean | { stopProviderFailover?: boolean };
  /** Optional provider label for timeout/network error messages. */
  providerLabel?: string;
}

const CONTRACT_FIELD_REJECTION_RE = /\b(?:(?:unknown|unrecognized|unsupported|unexpected|deprecated|disallowed|extraneous)\s+(?:field|parameter|param|property|option|argument|key)s?|additional\s+properties\s+(?:are\s+)?not\s+(?:allowed|permitted)|extra\s+(?:inputs?|fields?)\s+(?:are\s+)?not\s+permitted|extra_forbidden)\b/i;
const USER_INPUT_REJECTION_RE = /\b(?:invalid[_ ]url|private[_ ]url|query[_ ]too[_ ]long|empty\s+query|blank\s+query|fromDate|toDate|startPublishedDate|endPublishedDate|afterDate|invalid\s+date|date\s+range)\b/i;

function maybeContractRejection(status: number, rawText: string, providerLabel?: string): ProviderRejectedError | undefined {
  if (status !== 400 && status !== 422) return undefined;
  if (!CONTRACT_FIELD_REJECTION_RE.test(rawText) || USER_INPUT_REJECTION_RE.test(rawText)) return undefined;
  const safe = redact(rawText).slice(0, 500);
  const label = providerLabel ? `${providerLabel} rejected adapter request schema` : "Upstream rejected adapter request schema";
  return new ProviderRejectedError(`${label} (HTTP ${status}): ${safe}`, {
    status,
    code: "adapter_contract",
  });
}

function tryParseObject(text: string): Record<string, unknown> | undefined {
  if (!text || !/^\s*\{/.test(text)) return undefined;
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function normalizeFetchSignalError(
  error: unknown,
  callerSignal: AbortSignal | undefined,
  timeoutSignal: AbortSignal,
  timeoutMs: number,
  providerLabel?: string,
  guardUnknownAcceptance?: boolean | { stopProviderFailover?: boolean },
): Error {
  if (callerSignal?.aborted || isAbortError(error, callerSignal)) {
    return abortError(callerSignal?.reason ?? error);
  }
  const guardEnabled = Boolean(guardUnknownAcceptance);
  const stopFailover = typeof guardUnknownAcceptance === "object"
    ? guardUnknownAcceptance.stopProviderFailover === true
    : false;
  if (timeoutSignal.aborted) {
    const label = providerLabel ? `${providerLabel} request` : "Request";
    if (guardEnabled) {
      return new ProviderFaultError(
        `${label} timed out after ${timeoutMs}ms; upstream acceptance is unknown`,
        { scope: "provider", acceptance: "unknown", status: 504, maxKeyRetries: 0, stopProviderFailover: stopFailover },
      );
    }
    const timeoutErr = new Error(`${label} timed out after ${timeoutMs}ms`);
    timeoutErr.name = "TimeoutError";
    return timeoutErr;
  }
  if (guardEnabled && !(error instanceof ProviderFaultError)) {
    const msg = error instanceof Error ? redact(error.message) : redact(String(error));
    return new ProviderFaultError(
      `${providerLabel ?? "Provider"} connection dropped (${msg}); upstream acceptance is unknown`,
      { scope: "gateway", acceptance: "unknown", maxKeyRetries: 0, stopProviderFailover: stopFailover },
    );
  }
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Resolve one endpoint URL under a provider's API root using the provider's own known suffixes,
 * avoiding drift in a giant global suffix regex while preserving reverse-proxy path prefixes.
 */
export function resolveProviderEndpoint(
  config: ProviderConfig | undefined,
  root: string,
  path: string,
  knownSuffixes: readonly string[] = [],
): string {
  let base = baseUrlOf(config, root).replace(/\/+$/, "");
  if (knownSuffixes.length) {
    const sorted = [...knownSuffixes].sort((a, b) => b.length - a.length);
    const lowerBase = base.toLowerCase();
    for (const suffix of sorted) {
      const norm = suffix.startsWith("/") ? suffix.toLowerCase() : `/${suffix.toLowerCase()}`;
      if (lowerBase.endsWith(norm)) {
        base = base.slice(0, base.length - norm.length);
        break;
      }
    }
  }
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  return `${base}${cleanPath}`;
}

/**
 * Unified JSON HTTP client with strict caller-abort vs timeout isolation,
 * full-body pre-truncation error classification, passive header hooks, and safe streaming caps.
 */
export async function requestProviderJson(
  url: string,
  init: RequestInit,
  options: ProviderHttpOptions = {},
): Promise<Record<string, unknown>> {
  const callerSignal = options.signal;
  if (callerSignal?.aborted) throw abortError(callerSignal.reason);
  const timeoutMs = options.timeoutMs ?? 15_000;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_JSON_BYTES;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
  const method = (init.method ?? "GET").toUpperCase();

  let response: Response;
  try {
    response = await fetch(url, { ...init, redirect: "error", signal: combinedSignal });
  } catch (error) {
    throw normalizeFetchSignalError(
      error,
      callerSignal,
      timeoutSignal,
      timeoutMs,
      options.providerLabel,
      options.guardNetworkDropAsUnknownAcceptance,
    );
  }

  if (options.onHeaders) {
    try {
      options.onHeaders(response.headers, response.status);
    } catch {
      // Advisory header observation must never break a live response.
    }
  }

  let text: string;
  try {
    text = await readLimitedText(response, maxBytes, { throwOnLimit: response.ok });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw normalizeFetchSignalError(
      error,
      callerSignal,
      timeoutSignal,
      timeoutMs,
      options.providerLabel,
      options.guardNetworkDropAsUnknownAcceptance,
    );
  }

  if (!response.ok) {
    const retryAfterMs = parseRateLimitResetMs(response.headers);
    const parsed = tryParseObject(text);
    if (options.classifyHttpError) {
      const classified = options.classifyHttpError({
        status: response.status,
        headers: response.headers,
        rawText: text,
        parsed,
        retryAfterMs,
        url,
        method,
      });
      if (classified instanceof Error) throw classified;
      if (classified && typeof classified === "object" && "okValue" in classified) {
        return classified.okValue;
      }
    }
    const contractRejection = maybeContractRejection(response.status, text, options.providerLabel);
    if (contractRejection) throw contractRejection;
    const safe = redact(text).slice(0, 500);
    throw new HttpError(`HTTP ${response.status}: ${safe}`, response.status, retryAfterMs);
  }

  if (options.allowEmptyBody && (!text.trim() || response.status === 204)) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new HttpError(
      `HTTP 502: non-JSON response (${redact(text).replace(/\s+/g, " ").slice(0, 120)})`,
      502,
      undefined,
      { noKeyRetry: true },
    );
  }
  if (parsed === null || typeof parsed !== "object" || (!options.allowArray && Array.isArray(parsed))) {
    throw new HttpError("HTTP 502: unexpected non-object JSON response", 502, undefined, { noKeyRetry: true });
  }

  const record = parsed as Record<string, unknown>;
  if (options.checkBusinessError) {
    const businessErr = options.checkBusinessError(record, response.headers, url);
    if (businessErr) throw businessErr;
  }
  if (options.onSuccessBody) {
    try {
      options.onSuccessBody(record, response.headers);
    } catch {
      // Advisory body observation must never fail a live response.
    }
  }
  return record;
}

export function postProviderJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  options: ProviderHttpOptions = {},
): Promise<Record<string, unknown>> {
  return requestProviderJson(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  }, options);
}

export function getProviderJson(
  url: string,
  headers: Record<string, string>,
  options: ProviderHttpOptions = {},
): Promise<Record<string, unknown>> {
  return requestProviderJson(url, { method: "GET", headers }, options);
}

export interface ProviderSseOptions extends ProviderHttpOptions {
  /** Maximum bytes accepted for a single SSE line (default 512 KiB). */
  maxLineBytes?: number;
  /** Called for each complete `data:` payload (excluding `[DONE]`). Return `true` to stop reading early. */
  onData: (data: string, eventType: string | undefined) => boolean | void;
}

/**
 * Unified Server-Sent Events streaming client with strict signal separation,
 * multi-line `data:` concatenation per SSE spec, line/total byte caps, and pre-truncation HTTP error handling.
 */
export async function postProviderSse(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  options: ProviderSseOptions,
): Promise<{ sawDone: boolean; eventCount: number }> {
  const callerSignal = options.signal;
  if (callerSignal?.aborted) throw abortError(callerSignal.reason);
  const timeoutMs = options.timeoutMs ?? 60_000;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_JSON_BYTES;
  const maxLineBytes = options.maxLineBytes ?? 512 * 1024;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        ...headers,
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal: combinedSignal,
    });
  } catch (error) {
    throw normalizeFetchSignalError(error, callerSignal, timeoutSignal, timeoutMs, options.providerLabel);
  }

  if (options.onHeaders) {
    try {
      options.onHeaders(response.headers, response.status);
    } catch {
      // Advisory header hook.
    }
  }

  if (!response.ok) {
    const rawText = await readLimitedText(response, Math.min(maxBytes, 1_048_576), { throwOnLimit: false });
    const retryAfterMs = parseRateLimitResetMs(response.headers);
    const parsed = tryParseObject(rawText);
    if (options.classifyHttpError) {
      const classified = options.classifyHttpError({
        status: response.status,
        headers: response.headers,
        rawText,
        parsed,
        retryAfterMs,
        url,
        method: "POST",
      });
      if (classified instanceof Error) throw classified;
    }
    const contractRejection = maybeContractRejection(response.status, rawText, options.providerLabel);
    if (contractRejection) throw contractRejection;
    throw new HttpError(`HTTP ${response.status}: ${redact(rawText).slice(0, 500)}`, response.status, retryAfterMs);
  }

  if (!response.body) {
    throw new HttpError("HTTP 502: empty SSE response body", 502, undefined, { noKeyRetry: true });
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let buffer = "";
  let currentEvent: string | undefined;
  let dataLines: string[] = [];
  let sawDone = false;
  let eventCount = 0;

  const flushEvent = (): boolean => {
    if (!dataLines.length) {
      currentEvent = undefined;
      return false;
    }
    const payload = dataLines.join("\n").trim();
    const eventType = currentEvent;
    dataLines = [];
    currentEvent = undefined;
    if (!payload) return false;
    if (payload === "[DONE]") {
      sawDone = true;
      return true;
    }
    eventCount += 1;
    return options.onData(payload, eventType) === true;
  };

  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (error) {
        throw normalizeFetchSignalError(error, callerSignal, timeoutSignal, timeoutMs, options.providerLabel);
      }
      if (chunk.done) break;
      totalBytes += chunk.value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new HttpError(
          `HTTP 502: SSE stream exceeded ${maxBytes}-byte limit`,
          502,
          undefined,
          { noKeyRetry: true },
        );
      }
      buffer += decoder.decode(chunk.value, { stream: true });
      for (;;) {
        const nl = buffer.indexOf("\n");
        if (nl === -1) {
          if (Buffer.byteLength(buffer, "utf8") > maxLineBytes) {
            await reader.cancel().catch(() => undefined);
            throw new HttpError(
              `HTTP 502: SSE line exceeded ${maxLineBytes}-byte limit`,
              502,
              undefined,
              { noKeyRetry: true },
            );
          }
          break;
        }
        const rawLine = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        if (Buffer.byteLength(rawLine, "utf8") > maxLineBytes) {
          await reader.cancel().catch(() => undefined);
          throw new HttpError(
            `HTTP 502: SSE line exceeded ${maxLineBytes}-byte limit`,
            502,
            undefined,
            { noKeyRetry: true },
          );
        }
        if (rawLine === "") {
          if (flushEvent()) {
            await reader.cancel().catch(() => undefined);
            return { sawDone, eventCount };
          }
          continue;
        }
        if (rawLine.startsWith(":")) continue;
        if (rawLine.startsWith("event:")) {
          currentEvent = rawLine.slice(6).trim() || undefined;
        } else if (rawLine.startsWith("data:")) {
          const piece = rawLine.slice(5);
          dataLines.push(piece.startsWith(" ") ? piece.slice(1) : piece);
        }
      }
    }
    const tail = buffer + decoder.decode();
    if (tail) {
      for (const rawLine of tail.split(/\r?\n/)) {
        if (rawLine.startsWith("event:")) currentEvent = rawLine.slice(6).trim() || undefined;
        else if (rawLine.startsWith("data:")) {
          const piece = rawLine.slice(5);
          dataLines.push(piece.startsWith(" ") ? piece.slice(1) : piece);
        }
      }
    }
    flushEvent();
    return { sawDone, eventCount };
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

/** Helper to attach RestAdapterContext optional headers/usage callbacks cleanly. */
export type AdapterHttpContext = Pick<RestAdapterContext, "signal" | "recordBalance" | "recordAllowance" | "recordMonthlyRequestQuota">;
