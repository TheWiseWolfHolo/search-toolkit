import { isIP } from "node:net";

export type TrustProxySetting = boolean | number | string;

const TRUST_PROXY_PRESETS = new Set(["loopback", "linklocal", "uniquelocal"]);

export function isLoopbackHost(value: string): boolean {
  const normalized = normalizeAllowedHostname(value);
  return normalized === "127.0.0.1" || normalized === "[::1]" || normalized === "localhost";
}

export function normalizeAllowedHostname(value: string): string {
  const trimmed = value.trim().toLowerCase();
  if (isIP(trimmed) === 6) return `[${trimmed}]`;
  const withPort = /^(\[[^\]]+\]|[^:[\]/@?#\s]+):\d+$/.exec(trimmed);
  return withPort?.[1] ?? trimmed;
}

function isValidTrustProxyToken(token: string): boolean {
  if (TRUST_PROXY_PRESETS.has(token)) return true;
  const slash = token.indexOf("/");
  if (slash < 0) return isIP(token) !== 0;
  const host = token.slice(0, slash);
  const prefixRaw = token.slice(slash + 1);
  const ipVersion = isIP(host);
  if (ipVersion === 0 || !/^\d+$/.test(prefixRaw)) return false;
  const prefix = Number(prefixRaw);
  return ipVersion === 4 ? prefix >= 0 && prefix <= 32 : prefix >= 0 && prefix <= 128;
}

export function parseTrustProxy(raw: string | undefined): TrustProxySetting | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower === "0" || lower === "false" || lower === "off" || lower === "no") return false;
  if (lower === "true" || lower === "on" || lower === "yes") {
    throw new Error(
      `SEARCH_TOOLKIT_HTTP_TRUST_PROXY="${raw}" is unsafe because trusting all proxies allows X-Forwarded-For spoofing; `
      + "specify a hop count (1-16), loopback/linklocal/uniquelocal, or explicit IP/CIDR list",
    );
  }
  if (/^\d+$/.test(lower)) {
    const hops = Number(lower);
    if (!Number.isSafeInteger(hops) || hops < 1 || hops > 16) {
      throw new Error(`SEARCH_TOOLKIT_HTTP_TRUST_PROXY hop count must be an integer from 1 to 16, got "${raw}"`);
    }
    return hops;
  }
  const items = lower.split(",").map((item) => item.trim()).filter(Boolean);
  if (items.length > 0 && items.every(isValidTrustProxyToken)) {
    return items.join(", ");
  }
  throw new Error(
    `SEARCH_TOOLKIT_HTTP_TRUST_PROXY must be false/0/off, hop count (1-16), loopback/linklocal/uniquelocal, or IP/CIDR list, got "${raw}"`,
  );
}

export function boundedInteger(value: number | undefined, fallback: number, minimum: number, maximum: number): number {
  return value !== undefined && Number.isFinite(value) && Number.isInteger(value) && value >= minimum && value <= maximum
    ? value
    : fallback;
}
