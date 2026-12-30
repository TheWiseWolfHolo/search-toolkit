import { lookup } from "node:dns/promises";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { abortError, InvalidRequestError, TargetPageError } from "../../errors.js";
import { fetchFailureStatus, isUsableFetchText } from "../../fetching.js";
import type { ProviderConfig } from "../../types.js";
import { PACKAGE_VERSION } from "../../version.js";
import {
  MAX_FETCH_URL_LENGTH, READ_ONLY_OPEN, readLimitedText, type RestAdapter, type RestAdapterContext,
} from "../base.js";
import { stringArg } from "../normalize.js";

const DEFAULT_TIMEOUT_MS = 4_000;
const MAX_REDIRECTS = 3;
const MAX_BODY_BYTES = 1_000_000;
const MAX_RAW_BODY_BYTES = 2 * MAX_BODY_BYTES;
const MARKDOWN_CONTENT_TYPE = /^text\/(?:x-)?markdown(?:\s*;|$)/i;
const DEFAULT_ALLOWED_PORTS = new Set(["", "80", "443"]);
const NON_MARKDOWN_EXTENSION_RE = /\.(pdf|png|jpe?g|webp|gif|zip|tar|gz|mp4|mp3)$/i;
const SUPPORTED_CONTENT_ENCODINGS = new Set(["", "identity", "gzip", "x-gzip", "br", "deflate"]);

const DEFAULT_HOST_CACHE_MAX_ENTRIES = 512;
const DEFAULT_NEGATIVE_HOST_TTL_MS = 30 * 60_000;
const DEFAULT_POSITIVE_HOST_TTL_MS = 24 * 60 * 60_000;

// Dedicated non-keepalive agents isolate pinned sockets from Node's shared globalAgent pool,
// preventing keep-alive connection reuse from bypassing pinnedLookup.
const defaultHttpAgent = new HttpAgent({ keepAlive: false });
const defaultHttpsAgent = new HttpsAgent({ keepAlive: false });

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string }>>;

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export interface ResolvedPublicTarget {
  url: URL;
  addresses: ResolvedAddress[];
}

export interface PublicUrlOptions {
  allowedPorts?: ReadonlySet<string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface PinnedHttpGetOptions {
  httpAgent?: HttpAgent;
  httpsAgent?: HttpsAgent;
}

export interface DirectHttpResponse {
  status: number;
  headers: Headers;
  bodyText: (onTruncated?: () => void) => Promise<string>;
  discard: () => Promise<void>;
}

export type DirectMarkdownTransport = (
  target: ResolvedPublicTarget,
  headers: Record<string, string>,
  signal: AbortSignal,
) => Promise<DirectHttpResponse>;

export type HostMarkdownCapability = "positive" | "negative";

interface HostCacheEntry {
  kind: HostMarkdownCapability;
  expiresAt: number;
}

export interface HostMarkdownCacheOptions {
  maxEntries?: number;
  negativeTtlMs?: number;
  positiveTtlMs?: number;
}

/**
 * Bounded LRU host capability cache for native `text/markdown` support.
 * Negatively caches non-markdown hosts (default 30 min) to skip wasted probes and
 * positively caches native-markdown hosts (default 24 h) so isolated HTML subpages do not poison the host.
 */
export class HostMarkdownCache {
  private readonly entries = new Map<string, HostCacheEntry>();
  private readonly maxEntries: number;
  private readonly negativeTtlMs: number;
  private readonly positiveTtlMs: number;

  constructor(options: HostMarkdownCacheOptions = {}) {
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_HOST_CACHE_MAX_ENTRIES));
    this.negativeTtlMs = Math.max(1, Math.floor(options.negativeTtlMs ?? DEFAULT_NEGATIVE_HOST_TTL_MS));
    this.positiveTtlMs = Math.max(1, Math.floor(options.positiveTtlMs ?? DEFAULT_POSITIVE_HOST_TTL_MS));
  }

  get size(): number {
    return this.entries.size;
  }

  get(host: string, now = Date.now()): HostMarkdownCapability | undefined {
    const key = host.trim().toLowerCase();
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (now >= entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    // Refresh LRU recency.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.kind;
  }

  private setEntry(host: string, kind: HostMarkdownCapability, ttlMs: number, now: number): void {
    const key = host.trim().toLowerCase();
    if (!key) return;
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      this.pruneExpired(now);
      while (this.entries.size >= this.maxEntries) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        this.entries.delete(oldest);
      }
    }
    this.entries.set(key, { kind, expiresAt: now + ttlMs });
  }

  markPositive(host: string, now = Date.now()): void {
    this.setEntry(host, "positive", this.positiveTtlMs, now);
  }

  markNegative(host: string, now = Date.now()): void {
    if (this.get(host, now) === "positive") return;
    this.setEntry(host, "negative", this.negativeTtlMs, now);
  }

  clear(): void {
    this.entries.clear();
  }

  private pruneExpired(now: number): void {
    for (const [key, entry] of this.entries) {
      if (now >= entry.expiresAt) this.entries.delete(key);
    }
  }
}

export interface DirectMarkdownAdapterOptions {
  httpAgent?: HttpAgent;
  httpsAgent?: HttpsAgent;
  /** Custom host capability cache, or `false` to disable host caching (useful for isolated tests). */
  hostCache?: HostMarkdownCache | false;
}

const defaultLookup: DnsLookupFn = (hostname) => lookup(hostname, { all: true });

const DIRECT_MARKDOWN_TOOL: Tool = {
  name: "direct_markdown_fetch",
  title: "Direct Markdown Fetch",
  description: "Zero-cost HTTP GET with `Accept: text/markdown` for sites (such as Cloudflare Markdown for Agents, Vercel Docs, Stripe, Mintlify) that natively serve clean Markdown. Fails over cleanly when the server responds with HTML.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", minLength: 1, maxLength: MAX_FETCH_URL_LENGTH, description: "Public http(s) URL to probe for native text/markdown" },
    },
    required: ["url"],
    additionalProperties: false,
  },
  annotations: READ_ONLY_OPEN,
};

function expandIpv6(ip: string): number[] | undefined {
  const withoutZone = ip.split("%")[0] ?? ip;
  const halves = withoutZone.split("::");
  if (halves.length > 2) return undefined;
  const parseSide = (side: string): number[] | undefined => {
    if (!side) return [];
    const parts = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i] ?? "";
      if (part.includes(".") && i === parts.length - 1 && isIP(part) === 4) {
        const octets = part.split(".").map(Number);
        if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return undefined;
        groups.push(((octets[0] ?? 0) << 8) | (octets[1] ?? 0), ((octets[2] ?? 0) << 8) | (octets[3] ?? 0));
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(part)) return undefined;
        groups.push(Number.parseInt(part, 16));
      }
    }
    return groups;
  };
  const left = parseSide(halves[0] ?? "");
  const right = halves.length === 2 ? parseSide(halves[1] ?? "") : [];
  if (!left || !right) return undefined;
  if (halves.length === 1) return left.length === 8 ? left : undefined;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return undefined;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function isPrivateIpv4Octets(a: number, b: number, c: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 6to4 relay anycast 192.88.99.0/24
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark / TUN fake-ip 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast / reserved
  return false;
}

/** True for any IPv6 address inside deprecated IPv4-compatible `::/96` (RFC 4291 §2.5.5.1). */
export function isDeprecatedIpv4CompatibleIpv6(address: string): boolean {
  const ip = address.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(ip) !== 6) return false;
  const groups = expandIpv6(ip);
  if (!groups) return false;
  return groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0;
}

/**
 * Reject loopback, link-local, RFC1918, CGNAT, cloud-metadata, NAT64/6to4/Teredo,
 * RFC 9637 documentation (`3fff::/20`), site-local, and ULA IPv4/IPv6 addresses.
 */
export function isPrivateIp(address: string): boolean {
  const ip = address.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const version = isIP(ip);
  if (version === 4) {
    const parts = ip.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    return isPrivateIpv4Octets(parts[0]!, parts[1]!, parts[2]!);
  }
  if (version === 6) {
    const groups = expandIpv6(ip);
    if (!groups) return true;
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [number, number, number, number, number, number, number, number];
    const allZeroPrefix = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
    // :: (unspecified), ::1 (loopback), ::/96 (IPv4-compatible), ::ffff:0:0/96 (IPv4-mapped)
    // NOTE: resolvePublicFetchTarget rejects all of deprecated ::/96; isPrivateIp keeps IPv4-embedded
    // checks here while read-only tests/property.test.ts:331 asserts ::<publicIpv4> === false.
    if (allZeroPrefix && g5 === 0) {
      if (g6 === 0 && (g7 === 0 || g7 === 1)) return true;
      return isPrivateIpv4Octets(g6 >> 8, g6 & 0xff, g7 >> 8);
    }
    if (allZeroPrefix && g5 === 0xffff) {
      return isPrivateIpv4Octets(g6 >> 8, g6 & 0xff, g7 >> 8);
    }
    // RFC 2765 IPv4-translated ::ffff:0:0:0/96
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return true;
    // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48)
    if (g0 === 0x0064 && g1 === 0xff9b) return true;
    // Discard-only 100::/64
    if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
    // 6to4 2002::/16 (embeds IPv4 in g1:g2)
    if (g0 === 0x2002) return isPrivateIpv4Octets(g1 >> 8, g1 & 0xff, g2 >> 8);
    // Teredo 2001:0000::/32, documentation 2001:db8::/32, benchmarking 2001:2::/48, ORCHID(v2) 2001:10::/28 & 2001:20::/28
    if (g0 === 0x2001) {
      if (g1 === 0x0000 || g1 === 0x0db8) return true;
      if (g1 === 0x0002 && g2 === 0x0000) return true;
      if ((g1 & 0xfff0) === 0x0010 || (g1 & 0xfff0) === 0x0020) return true;
    }
    // RFC 9637 IPv6 documentation prefix 3fff::/20 (3fff:0000:: - 3fff:0fff:ffff:...)
    if (g0 === 0x3fff && (g1 & 0xf000) === 0x0000) return true;
    // Unique local fc00::/7, link-local fe80::/10, deprecated site-local fec0::/10, multicast ff00::/8
    if ((g0 & 0xfe00) === 0xfc00) return true;
    if ((g0 & 0xffc0) === 0xfe80) return true;
    if ((g0 & 0xffc0) === 0xfec0) return true;
    if ((g0 & 0xff00) === 0xff00) return true;
    return false;
  }
  return true;
}

function isDisallowedPublicIp(address: string): boolean {
  return isPrivateIp(address) || isDeprecatedIpv4CompatibleIpv6(address);
}

async function lookupWithBudget(
  bareHost: string,
  lookupFn: DnsLookupFn,
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<Array<{ address: string }>> {
  if (signal?.aborted) throw new Error("DNS lookup aborted");
  const hasTimeout = timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0;
  if (!hasTimeout && !signal) return lookupFn(bareHost);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<Array<{ address: string }>>((resolve, reject) => {
      if (hasTimeout) {
        timer = setTimeout(() => reject(new Error("DNS lookup timed out")), Math.max(1, Math.round(timeoutMs)));
      }
      if (signal) {
        onAbort = () => reject(new Error("DNS lookup aborted"));
        signal.addEventListener("abort", onAbort, { once: true });
      }
      lookupFn(bareHost).then(resolve, reject);
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function parseAndValidateStaticUrl(
  rawUrl: string,
  allowedPorts: ReadonlySet<string>,
): { parsed: URL; bareHost: string; literalVersion: 0 | 4 | 6 } {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new InvalidRequestError("direct_markdown_fetch requires an absolute http(s) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new InvalidRequestError("direct_markdown_fetch requires an http(s) URL");
  }
  if (parsed.username || parsed.password) {
    throw new InvalidRequestError("direct_markdown_fetch rejects URLs with embedded credentials");
  }
  if (trimmed.length > MAX_FETCH_URL_LENGTH) {
    throw new InvalidRequestError(`direct_markdown_fetch URL exceeds ${MAX_FETCH_URL_LENGTH} characters`);
  }
  const bareHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (
    !bareHost
    || bareHost === "localhost"
    || bareHost.endsWith(".localhost")
    || bareHost.endsWith(".local")
    || bareHost.endsWith(".internal")
    || bareHost.endsWith(".home.arpa")
    || (!bareHost.includes(".") && isIP(bareHost) === 0)
  ) {
    throw new InvalidRequestError(`direct_markdown_fetch refused private or local host: ${bareHost || rawUrl}`);
  }
  const literalVersion = isIP(bareHost) as 0 | 4 | 6;
  if (literalVersion !== 0 && isDisallowedPublicIp(bareHost)) {
    throw new InvalidRequestError(`direct_markdown_fetch refused private IP: ${bareHost}`);
  }
  if (!allowedPorts.has(parsed.port)) {
    throw new InvalidRequestError(`direct_markdown_fetch refused disallowed port: ${parsed.port}`);
  }
  return { parsed, bareHost, literalVersion };
}

/** Validate a URL and resolve its verified public IP addresses once so callers can pin the socket connection. */
export async function resolvePublicFetchTarget(
  rawUrl: string,
  lookupFn: DnsLookupFn = defaultLookup,
  options: PublicUrlOptions = {},
): Promise<ResolvedPublicTarget> {
  const allowedPorts = options.allowedPorts ?? DEFAULT_ALLOWED_PORTS;
  const { parsed, bareHost, literalVersion } = parseAndValidateStaticUrl(rawUrl, allowedPorts);
  if (literalVersion !== 0) {
    return { url: parsed, addresses: [{ address: bareHost, family: literalVersion }] };
  }
  let records: Array<{ address: string }>;
  try {
    records = await lookupWithBudget(bareHost, lookupFn, options.timeoutMs, options.signal);
  } catch {
    // Fail closed so proxy/split-horizon internal hosts never bypass SSRF checks,
    // while using TargetPageError so fetch_auto still fails over cleanly to remote readers.
    throw new TargetPageError(`direct_markdown_fetch could not resolve public IP for host: ${bareHost}`);
  }
  if (!records.length || records.some((record) => isDisallowedPublicIp(record.address))) {
    // Fail closed locally (never connect to private, deprecated ::/96, or TUN fake-ip addresses),
    // while throwing TargetPageError so fetch_auto still fails over cleanly to remote cloud readers.
    throw new TargetPageError(`direct_markdown_fetch refused host resolving to non-public IP: ${bareHost}`);
  }
  const addresses: ResolvedAddress[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    const clean = record.address.trim().toLowerCase().replace(/^\[|\]$/g, "");
    const family = isIP(clean);
    if ((family === 4 || family === 6) && !seen.has(clean)) {
      seen.add(clean);
      addresses.push({ address: clean, family });
    }
  }
  if (!addresses.length) {
    throw new TargetPageError(`direct_markdown_fetch refused host resolving to non-public IP: ${bareHost}`);
  }
  return { url: parsed, addresses };
}

function toHeaders(raw: Record<string, string | string[] | undefined>): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (Array.isArray(value)) {
      for (const entry of value) headers.append(key, entry);
    } else if (typeof value === "string") {
      headers.set(key, value);
    }
  }
  return headers;
}

function isSupportedContentEncoding(encoding: string): boolean {
  return SUPPORTED_CONTENT_ENCODINGS.has(encoding.toLowerCase().trim());
}

function readStreamLimited(
  rawStream: Readable,
  encoding: string,
  maxBytes: number,
  signal: AbortSignal,
  onTruncated?: () => void,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const normalized = encoding.toLowerCase().trim();
    if (!isSupportedContentEncoding(normalized)) {
      rawStream.on("error", () => undefined);
      rawStream.destroy();
      reject(new TargetPageError(`direct_markdown_fetch skipped unsupported content-encoding: ${normalized}`));
      return;
    }
    const maxOutputLength = maxBytes + 1;
    const decompressor = normalized === "gzip" || normalized === "x-gzip"
      ? createGunzip({ maxOutputLength })
      : normalized === "br"
        ? createBrotliDecompress({ maxOutputLength })
        : normalized === "deflate"
          ? createInflate({ maxOutputLength })
          : undefined;
    const output: Readable = decompressor ? rawStream.pipe(decompressor) : rawStream;
    const decoder = new TextDecoder();
    let rawBytes = 0;
    let decodedBytes = 0;
    let text = "";
    let settled = false;

    const noop = () => undefined;
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
      rawStream.removeListener("data", onRawData);
      output.removeListener("data", onOutputData);
      output.removeListener("end", onEnd);
      // Keep inert error handlers attached so deferred post-destroy stream errors never go unhandled.
      rawStream.removeListener("error", onError);
      rawStream.on("error", noop);
      if (decompressor) {
        decompressor.removeListener("error", onError);
        decompressor.on("error", noop);
      }
      output.removeListener("error", onError);
      output.on("error", noop);
    };

    const destroyStreams = () => {
      if (decompressor) rawStream.unpipe(decompressor);
      rawStream.destroy();
      decompressor?.destroy();
    };

    const finish = (value: string, shouldDestroy = false) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (shouldDestroy) {
        destroyStreams();
        onTruncated?.();
      }
      resolve(value);
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      destroyStreams();
      const code = err && typeof err === "object" ? (err as { code?: unknown }).code : undefined;
      if (code === "ERR_BUFFER_TOO_LARGE") {
        reject(new TargetPageError("direct_markdown_fetch rejected oversized compressed response"));
        return;
      }
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const onAbort = () => fail(new Error("direct_markdown_fetch aborted while reading body"));
    const onError = (err: Error) => fail(err);
    const onRawData = (chunk: Buffer) => {
      if (settled) return;
      rawBytes += chunk.byteLength;
      if (rawBytes > MAX_RAW_BODY_BYTES) {
        finish(text, true);
      }
    };
    const onOutputData = (chunk: Buffer) => {
      if (settled) return;
      decodedBytes += chunk.byteLength;
      if (decodedBytes > maxBytes) {
        const overflow = decodedBytes - maxBytes;
        const kept = chunk.subarray(0, Math.max(0, chunk.byteLength - overflow));
        // A cut in the middle of a multibyte character is not part of the page.
        text += decoder.decode(kept, { stream: true });
        finish(text, true);
        return;
      }
      text += decoder.decode(chunk, { stream: true });
    };
    const onEnd = () => {
      text += decoder.decode();
      finish(text);
    };

    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    if (decompressor) {
      rawStream.on("data", onRawData);
      rawStream.on("error", onError);
      decompressor.on("error", onError);
    }
    output.on("data", onOutputData);
    output.on("end", onEnd);
    output.on("error", onError);
  });
}

/**
 * Perform a single HTTP(S) GET pinned directly to the already-validated IP addresses
 * using isolated non-keepalive agents (eliminating DNS rebinding TOCTOU and globalAgent socket reuse
 * while keeping TLS SNI and Host verification intact).
 */
export function pinnedHttpGet(
  target: ResolvedPublicTarget,
  headers: Record<string, string>,
  signal: AbortSignal,
  options?: PinnedHttpGetOptions,
): Promise<DirectHttpResponse> {
  return new Promise<DirectHttpResponse>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("direct_markdown_fetch aborted"));
      return;
    }
    const bareHost = target.url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const first = target.addresses[0];
    if (!first) {
      reject(new TargetPageError(`direct_markdown_fetch has no resolved IP for host: ${bareHost}`));
      return;
    }
    const pinnedLookup = (
      _hostname: string,
      lookupOptions: unknown,
      callback?: (err: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) => void,
    ) => {
      const cb = typeof lookupOptions === "function"
        ? (lookupOptions as (err: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) => void)
        : callback;
      if (!cb) return;
      const all = typeof lookupOptions === "object" && lookupOptions !== null && (lookupOptions as { all?: boolean }).all === true;
      // Preserve dns.lookup's async callback contract so http.Agent/ClientRequest finishes attaching
      // socket error listeners before internalConnect runs (Node 22 can emit uncaught ENETUNREACH/EHOSTUNREACH otherwise).
      setImmediate(() => {
        if (all) {
          cb(null, target.addresses.map((entry) => ({ address: entry.address, family: entry.family })));
        } else {
          cb(null, first.address, first.family);
        }
      });
    };

    const requestHeaders: Record<string, string> = {
      ...headers,
      "Accept-Encoding": "gzip, br, deflate",
    };
    const isHttps = target.url.protocol === "https:";
    const req = isHttps
      ? httpsRequest(target.url, {
          method: "GET",
          headers: requestHeaders,
          signal,
          agent: options?.httpsAgent ?? defaultHttpsAgent,
          lookup: pinnedLookup as never,
          ...(isIP(bareHost) === 0 ? { servername: bareHost } : {}),
        })
      : httpRequest(target.url, {
          method: "GET",
          headers: requestHeaders,
          signal,
          agent: options?.httpAgent ?? defaultHttpAgent,
          lookup: pinnedLookup as never,
        });

    let settled = false;
    const noop = () => undefined;
    req.once("response", (res) => {
      if (settled) {
        res.on("error", noop);
        res.destroy();
        return;
      }
      settled = true;
      const respHeaders = toHeaders(res.headers);
      resolve({
        status: res.statusCode ?? 0,
        headers: respHeaders,
        bodyText: (onTruncated) => readStreamLimited(res, respHeaders.get("content-encoding") ?? "", MAX_BODY_BYTES, signal, onTruncated),
        discard: async () => {
          res.on("error", noop);
          res.destroy();
        },
      });
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    req.end();
  });
}

/** Wrap a Fetch-compatible function into an explicit DirectMarkdownTransport (for offline unit tests). */
export function createFetchTransport(fetchFn: typeof fetch = globalThis.fetch): DirectMarkdownTransport {
  return async (target, headers, signal) => {
    const response = await fetchFn(target.url.toString(), {
      method: "GET",
      headers,
      redirect: "manual",
      signal,
    });
    return {
      status: response.status,
      headers: response.headers,
      bodyText: (onTruncated) => readLimitedText(response, MAX_BODY_BYTES, { throwOnLimit: false, onTruncated }),
      discard: async () => {
        await response.body?.cancel().catch(() => undefined);
      },
    };
  };
}

function allowedPortsFromConfig(config: ProviderConfig | undefined): ReadonlySet<string> {
  const configured = config?.options?.allowedPorts;
  if (!Array.isArray(configured) || !configured.length) return DEFAULT_ALLOWED_PORTS;
  const set = new Set<string>(DEFAULT_ALLOWED_PORTS);
  for (const entry of configured) {
    const port = String(entry ?? "").trim();
    if (/^\d+$/.test(port)) {
      const n = Number(port);
      if (n >= 1 && n <= 65_535) set.add(port);
    }
  }
  return set;
}

export class DirectMarkdownAdapter implements RestAdapter {
  private readonly hostCache: HostMarkdownCache | undefined;
  private readonly pinnedOptions: PinnedHttpGetOptions | undefined;

  constructor(
    private readonly lookupFn: DnsLookupFn = defaultLookup,
    private readonly transport?: DirectMarkdownTransport,
    options?: DirectMarkdownAdapterOptions,
  ) {
    this.hostCache = options?.hostCache === false ? undefined : (options?.hostCache ?? new HostMarkdownCache());
    if (options?.httpAgent || options?.httpsAgent) {
      this.pinnedOptions = {
        ...(options.httpAgent ? { httpAgent: options.httpAgent } : {}),
        ...(options.httpsAgent ? { httpsAgent: options.httpsAgent } : {}),
      };
    }
  }

  /** Clear cached host Markdown capabilities (useful for test isolation). */
  clearHostCache(): void {
    this.hostCache?.clear();
  }

  /** Inspect cached capability for a hostname (undefined if uncached or expired). */
  cachedHostCapability(host: string): HostMarkdownCapability | undefined {
    return this.hostCache?.get(host);
  }

  tools(): Tool[] {
    return [DIRECT_MARKDOWN_TOOL];
  }

  async call(
    _tool: string,
    args: Record<string, unknown>,
    _key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const signal = context?.signal;
    if (signal?.aborted) throw abortError(signal.reason);
    try {
      const result = await this.fetchMarkdown(args, config, signal);
      if (signal?.aborted) throw abortError(signal.reason);
      return result;
    } catch (error) {
      if (signal?.aborted) throw abortError(signal.reason);
      throw error;
    }
  }

  private async fetchMarkdown(args: Record<string, unknown>, config: ProviderConfig, signal?: AbortSignal): Promise<unknown> {
    const optionTimeout = typeof config.options?.timeoutMs === "number" && Number.isFinite(config.options.timeoutMs)
      ? config.options.timeoutMs
      : undefined;
    const integrationTimeout = config.integration.kind === "rest" && typeof config.integration.timeoutMs === "number" && Number.isFinite(config.integration.timeoutMs)
      ? config.integration.timeoutMs
      : undefined;
    const timeoutMs = Math.min(15_000, Math.max(1_000, Math.round(optionTimeout ?? integrationTimeout ?? DEFAULT_TIMEOUT_MS)));
    const allowedPorts = allowedPortsFromConfig(config);
    const rawUrl = stringArg(args, "url");

    // Validate URL syntax, scheme, credentials, local/private literal IP, and port BEFORE any pre-skip check.
    const staticCheck = parseAndValidateStaticUrl(rawUrl, allowedPorts);
    const extMatch = NON_MARKDOWN_EXTENSION_RE.exec(staticCheck.parsed.pathname);
    if (extMatch?.[1]) {
      throw new TargetPageError(`direct_markdown_fetch skipped non-markdown extension: .${extMatch[1].toLowerCase()}`);
    }
    if (staticCheck.literalVersion === 0 && this.hostCache?.get(staticCheck.bareHost) === "negative") {
      throw new TargetPageError(`direct_markdown_fetch skipped cached non-markdown host: ${staticCheck.bareHost}`);
    }

    const deadlineAt = Date.now() + timeoutMs;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const totalSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const remainingMs = () => Math.max(1, deadlineAt - Date.now());

    const activeTransport: DirectMarkdownTransport = this.transport
      ?? ((target, headers, sig) => pinnedHttpGet(target, headers, sig, this.pinnedOptions));

    let current = await resolvePublicFetchTarget(rawUrl, this.lookupFn, {
      allowedPorts,
      timeoutMs: remainingMs(),
      signal: totalSignal,
    });

    const requestHeaders = {
      Accept: "text/markdown, text/html;q=0.9",
      "User-Agent": `search-toolkit/${PACKAGE_VERSION}`,
    };

    let response: DirectHttpResponse | undefined;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (totalSignal.aborted || Date.now() >= deadlineAt) {
        throw new TargetPageError("direct_markdown_fetch network failure: request timed out");
      }
      try {
        response = await activeTransport(current, requestHeaders, totalSignal);
      } catch (error) {
        if (error instanceof TargetPageError || error instanceof InvalidRequestError) throw error;
        throw new TargetPageError(`direct_markdown_fetch network failure: ${error instanceof Error ? error.message : String(error)}`);
      }
      // Inspect cf-mitigated and Content-Signal BEFORE status >= 400 so 503/403 challenges and origin
      // Content-Signal restrictions always stop terminally without failing over to bypass them.
      const cfMitigated = (response.headers.get("cf-mitigated") ?? "").trim().toLowerCase();
      if (cfMitigated === "challenge") {
        await response.discard();
        throw new TargetPageError("The site requires browser verification", 403);
      }
      const directives = parseContentSignal(response.headers.get("content-signal"));
      if (directives["ai-input"] === "no" || directives.search === "no") {
        await response.discard();
        throw new TargetPageError("Origin Content-Signal forbids this use", 403);
      }
      if (response.status < 200 || response.status >= 400) {
        await response.discard();
        throw new TargetPageError(`direct_markdown_fetch got HTTP ${response.status}`, response.status);
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.discard();
        if (!location) {
          throw new TargetPageError(`direct_markdown_fetch received HTTP ${response.status} without Location header`);
        }
        if (hop === MAX_REDIRECTS) {
          throw new TargetPageError("direct_markdown_fetch exceeded redirect limit");
        }
        let nextUrl: string;
        try {
          nextUrl = new URL(location, current.url).toString();
        } catch {
          throw new TargetPageError("direct_markdown_fetch received malformed redirect URL");
        }
        current = await resolvePublicFetchTarget(nextUrl, this.lookupFn, {
          allowedPorts,
          timeoutMs: remainingMs(),
          signal: totalSignal,
        });
        continue;
      }
      break;
    }

    if (!response) throw new TargetPageError("direct_markdown_fetch received no response");
    const finalHost = current.url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
    const cacheableHost = isIP(finalHost) === 0 ? finalHost : undefined;
    const contentType = (response.headers.get("content-type") ?? "").trim();
    if (!MARKDOWN_CONTENT_TYPE.test(contentType)) {
      await response.discard();
      if (cacheableHost) this.hostCache?.markNegative(cacheableHost);
      throw new TargetPageError(`direct_markdown_fetch skipped non-markdown content-type: ${contentType || "unknown"}`);
    }
    const contentEncoding = (response.headers.get("content-encoding") ?? "").trim();
    if (!isSupportedContentEncoding(contentEncoding)) {
      await response.discard();
      throw new TargetPageError(`direct_markdown_fetch skipped unsupported content-encoding: ${contentEncoding.toLowerCase()}`);
    }
    let body: string;
    let truncated = response.status === 206;
    try {
      body = (await response.bodyText(() => { truncated = true; })).trim();
    } catch (error) {
      if (error instanceof TargetPageError) throw error;
      throw new TargetPageError(`direct_markdown_fetch body read failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (body.includes("\0")) {
      throw new TargetPageError("direct_markdown_fetch returned binary content");
    }
    if (!isUsableFetchText(body)) {
      throw new TargetPageError("direct_markdown_fetch returned thin or challenge markdown", fetchFailureStatus(body));
    }
    if (cacheableHost) this.hostCache?.markPositive(cacheableHost);
    // Cloudflare Markdown for Agents stopped emitting x-markdown-tokens on 2026-10-09
    // when it switched to in-process streaming conversion; keep opportunistic parsing for other hosts.
    const tokensHeader = response.headers.get("x-markdown-tokens");
    const markdownTokens = tokensHeader && /^\d+$/.test(tokensHeader.trim()) ? Number(tokensHeader.trim()) : undefined;
    const contentSignal = response.headers.get("content-signal")?.trim();
    const signalDirectives = parseContentSignal(contentSignal);
    const finalUrl = current.url.toString();
    return {
      text: `URL: ${finalUrl}\n\n${body}`,
      url: finalUrl,
      ...(markdownTokens !== undefined ? { markdownTokens } : {}),
      ...(contentSignal ? { contentSignal } : {}),
      ...(Object.keys(signalDirectives).length ? { contentSignalDirectives: signalDirectives } : {}),
      ...(truncated ? { truncated: true, warnings: ["Partial Markdown. The reader returned a prefix of the document."] } : {}),
    };
  }
}

/** Parse comma-separated Content-Signal directives (e.g. "ai-train=yes, search=yes, ai-input=no"). */
export function parseContentSignal(header: string | null | undefined): Record<string, string> {
  const directives: Record<string, string> = {};
  if (!header) return directives;
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    const value = part.slice(eq + 1).trim().toLowerCase();
    if (key && value && directives[key] !== "no") directives[key] = value;
  }
  return directives;
}
