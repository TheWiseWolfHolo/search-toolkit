import { createHash, timingSafeEqual } from "node:crypto";
import { ROUTING_PRESETS } from "../config.js";
import type { RoutingPreset, ToolkitProfile } from "../types.js";
import { isValidArgumentPath } from "./arg-guard.js";

const PROFILES: readonly ToolkitProfile[] = ["full", "curated", "lean"];
const ROLES = new Set(["owner", "client"]);
const ALLOWED_POLICY_KEYS = new Set([
  "hash",
  "role",
  "profile",
  "routingPreset",
  "tools",
  "requestsPerMinute",
  "httpRequestsPerMinute",
  "maxSessions",
  "maxConcurrentCalls",
  "allowedArgumentValues",
  "allowedToolArguments",
]);

export interface HttpTokenPolicy {
  hash: string;
  /** Explicit access role; "owner" grants admin endpoints, /metrics, and live quota refresh. */
  role?: "owner" | "client";
  /** Optional profile override for this token ("full", "curated", or "lean"). */
  profile?: ToolkitProfile;
  /** Optional routing preset override for this token ("economy", "balanced", "quality", or "thorough"). */
  routingPreset?: RoutingPreset;
  tools?: string[];
  requestsPerMinute?: number;
  /** Maximum HTTP /mcp requests per minute for this token (protects stateless transport setup and non-tool RPCs). */
  httpRequestsPerMinute?: number;
  maxSessions?: number;
  /** Maximum concurrent in-flight tool calls allowed for this token. */
  maxConcurrentCalls?: number;
  /** Allowed values per argument name or dot-path, for any tool; an omitted argument is allowed. Example: {"depth": ["fast", "deep"], "contents.livecrawl": ["never", "fallback"]}. */
  allowedArgumentValues?: Record<string, string[]>;
  /** Allowed argument values scoped to an exact tool name or "prefix_*" glob. Example: {"grok_*": {"depth": ["fast", "deep"]}}. */
  allowedToolArguments?: Record<string, Record<string, readonly string[]>>;
}

export interface ScopedArgumentRule {
  pattern: string;
  prefix?: string;
  args: Map<string, Set<string>>;
}

export interface ParsedTokenPolicy {
  hash: Buffer;
  hashHex: string;
  principalScope: string;
  policyDigest: string;
  role?: "owner" | "client";
  profile?: ToolkitProfile;
  routingPreset?: RoutingPreset;
  tools?: Set<string>;
  requestsPerMinute?: number;
  httpRequestsPerMinute?: number;
  maxSessions?: number;
  maxConcurrentCalls?: number;
  allowedArgumentValues?: Map<string, Set<string>>;
  allowedToolArguments?: ScopedArgumentRule[];
}

export function isToolPattern(pattern: string): boolean {
  return /^[^*]+\*?$/.test(pattern.trim());
}

function parseTokenHash(value: string): Buffer {
  if (!/^[a-f0-9]{64}$/i.test(value)) throw new Error("HTTP token hashes must be SHA-256 hex strings");
  return Buffer.from(value, "hex");
}

function assertKnownPolicyKeys(record: Record<string, unknown>, label: string): void {
  for (const key of Object.keys(record)) {
    if (!ALLOWED_POLICY_KEYS.has(key)) {
      throw new Error(`${label} contains unknown field "${key}"`);
    }
  }
}

function validateArgumentAllowlistMap(map: Record<string, readonly string[]>, label: string): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  for (const [name, values] of Object.entries(map)) {
    const trimmedName = name.trim();
    if (!isValidArgumentPath(trimmedName)) {
      throw new Error(`${label} contains invalid argument path "${name}"`);
    }
    if (!Array.isArray(values) || values.some((item) => typeof item !== "string")) {
      throw new Error(`${label} argument "${name}" must map to a string array`);
    }
    result.set(trimmedName, new Set(values.map((item) => item.trim())));
  }
  return result;
}

function computePolicyDigest(policy: Omit<ParsedTokenPolicy, "hash" | "principalScope" | "policyDigest">, isOwner: boolean): string {
  const canonical = {
    role: isOwner ? "owner" : "client",
    profile: policy.profile ?? null,
    routingPreset: policy.routingPreset ?? null,
    tools: policy.tools ? Array.from(policy.tools).sort() : null,
    allowedArgumentValues: policy.allowedArgumentValues
      ? Array.from(policy.allowedArgumentValues.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, Array.from(v).sort()])
      : null,
    allowedToolArguments: policy.allowedToolArguments
      ? policy.allowedToolArguments
        .map((rule) => [
          rule.pattern,
          Array.from(rule.args.entries())
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, v]) => [k, Array.from(v).sort()]),
        ])
        .sort(([a], [b]) => String(a).localeCompare(String(b)))
      : null,
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 32);
}

/**
 * Determine whether a token policy has owner privileges.
 * Any configured restriction or override without an explicit `role` fails closed to `"client"`.
 * Only bare legacy `{ hash }` policies without any restrictions grant implicit owner access (with a startup warning).
 */
export function isOwnerPolicy(policy: Pick<
  ParsedTokenPolicy,
  | "role"
  | "profile"
  | "routingPreset"
  | "tools"
  | "allowedArgumentValues"
  | "allowedToolArguments"
  | "requestsPerMinute"
  | "httpRequestsPerMinute"
  | "maxSessions"
  | "maxConcurrentCalls"
>): boolean {
  if (policy.role !== undefined) return policy.role === "owner";
  return !policy.profile
    && !policy.routingPreset
    && !policy.tools
    && !policy.allowedArgumentValues
    && !policy.allowedToolArguments
    && policy.requestsPerMinute === undefined
    && policy.httpRequestsPerMinute === undefined
    && policy.maxSessions === undefined
    && policy.maxConcurrentCalls === undefined;
}

export function parseTokenPolicy(policy: HttpTokenPolicy): ParsedTokenPolicy {
  assertKnownPolicyKeys(policy as unknown as Record<string, unknown>, "HTTP token policy");
  const role = policy.role;
  if (role !== undefined && !ROLES.has(role)) {
    throw new Error('HTTP token role must be "owner" or "client"');
  }
  const profile = policy.profile;
  if (profile !== undefined && !PROFILES.includes(profile)) {
    throw new Error('HTTP token profile must be "full", "curated", or "lean"');
  }
  const routingPreset = policy.routingPreset;
  if (routingPreset !== undefined && !ROUTING_PRESETS.includes(routingPreset)) {
    throw new Error(`HTTP token routingPreset must be one of ${ROUTING_PRESETS.join(", ")}`);
  }
  const tools = policy.tools ? new Set(policy.tools) : undefined;
  const requestsPerMinute = policy.requestsPerMinute;
  const httpRequestsPerMinute = policy.httpRequestsPerMinute;
  const maxSessions = policy.maxSessions;
  const maxConcurrentCalls = policy.maxConcurrentCalls;
  if (requestsPerMinute !== undefined && (!Number.isInteger(requestsPerMinute) || requestsPerMinute < 1)) {
    throw new Error("HTTP token requestsPerMinute must be a positive integer");
  }
  if (httpRequestsPerMinute !== undefined && (!Number.isInteger(httpRequestsPerMinute) || httpRequestsPerMinute < 1)) {
    throw new Error("HTTP token httpRequestsPerMinute must be a positive integer");
  }
  if (maxSessions !== undefined && (!Number.isInteger(maxSessions) || maxSessions < 1)) {
    throw new Error("HTTP token maxSessions must be a positive integer");
  }
  if (maxConcurrentCalls !== undefined && (!Number.isInteger(maxConcurrentCalls) || maxConcurrentCalls < 1)) {
    throw new Error("HTTP token maxConcurrentCalls must be a positive integer");
  }
  const allowedArgumentValues = policy.allowedArgumentValues
    ? validateArgumentAllowlistMap(policy.allowedArgumentValues, "HTTP token allowedArgumentValues")
    : undefined;
  const allowedToolArguments = policy.allowedToolArguments
    ? Object.entries(policy.allowedToolArguments).map(([pattern, rules]): ScopedArgumentRule => {
      const trimmed = pattern.trim();
      if (!isToolPattern(trimmed)) throw new Error("HTTP token allowedToolArguments patterns require a name or a single trailing *");
      const prefix = trimmed.endsWith("*") ? trimmed.slice(0, -1) : undefined;
      return {
        pattern: trimmed,
        ...(prefix !== undefined ? { prefix } : {}),
        args: validateArgumentAllowlistMap(rules, `HTTP token allowedToolArguments["${trimmed}"]`),
      };
    })
    : undefined;
  const hash = parseTokenHash(policy.hash);
  const hashHex = hash.toString("hex");
  const base = {
    hashHex,
    ...(role ? { role } : {}),
    ...(profile ? { profile } : {}),
    ...(routingPreset ? { routingPreset } : {}),
    ...(tools ? { tools } : {}),
    ...(requestsPerMinute !== undefined ? { requestsPerMinute } : {}),
    ...(httpRequestsPerMinute !== undefined ? { httpRequestsPerMinute } : {}),
    ...(maxSessions !== undefined ? { maxSessions } : {}),
    ...(maxConcurrentCalls !== undefined ? { maxConcurrentCalls } : {}),
    ...(allowedArgumentValues ? { allowedArgumentValues } : {}),
    ...(allowedToolArguments ? { allowedToolArguments } : {}),
  };
  const owner = isOwnerPolicy(base);
  return {
    hash,
    principalScope: `http:${hashHex.slice(0, 16)}`,
    policyDigest: computePolicyDigest(base, owner),
    ...base,
  };
}

export function parseDistinctTokens(tokens: HttpTokenPolicy[]): ParsedTokenPolicy[] {
  const hashes = new Set<string>();
  return tokens.map((token) => {
    const parsed = parseTokenPolicy(token);
    if (hashes.has(parsed.hashHex)) throw new Error("Duplicate HTTP token hash");
    hashes.add(parsed.hashHex);
    return parsed;
  });
}

/** Constant-time SHA-256 Bearer token lookup across all active token policies. */
export function authenticateBearer(value: string | undefined, policies: readonly ParsedTokenPolicy[]): ParsedTokenPolicy | undefined {
  const match = value?.match(/^Bearer\s+(\S+)\s*$/i);
  if (!match?.[1]) return undefined;
  const digest = createHash("sha256").update(match[1]).digest();
  let matched: ParsedTokenPolicy | undefined;
  for (let index = 0; index < policies.length; index += 1) {
    const policy = policies[index]!;
    if (policy.hash.length === digest.length && timingSafeEqual(policy.hash, digest)) {
      matched = policy;
    }
  }
  return matched;
}

function isStringArrayMap(value: unknown): value is Record<string, string[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value).every(([key, items]) =>
    isValidArgumentPath(key.trim())
    && Array.isArray(items)
    && items.every((item) => typeof item === "string"),
  );
}

/** Strip a leading UTF-8 BOM (U+FEFF) if present, then parse and strictly validate HTTP token policies. */
export function parseHttpTokenPolicies(value: string | undefined): HttpTokenPolicy[] {
  if (!value) throw new Error("SEARCH_TOOLKIT_HTTP_TOKENS is required");
  const cleanJson = value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
  const parsed = JSON.parse(cleanJson) as unknown;
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("SEARCH_TOOLKIT_HTTP_TOKENS must be a non-empty JSON array");
  }
  const policies: HttpTokenPolicy[] = parsed.map((value_, index) => {
    if (!value_ || typeof value_ !== "object" || Array.isArray(value_)) {
      throw new Error(`HTTP token policy ${index} must be an object`);
    }
    const record = value_ as Record<string, unknown>;
    assertKnownPolicyKeys(record, `HTTP token policy ${index}`);
    if (typeof record.hash !== "string") throw new Error(`HTTP token policy ${index} requires hash`);
    if (record.role !== undefined && (typeof record.role !== "string" || !ROLES.has(record.role))) {
      throw new Error(`HTTP token policy ${index} role must be "owner" or "client"`);
    }
    if (record.profile !== undefined && !PROFILES.includes(record.profile as ToolkitProfile)) {
      throw new Error(`HTTP token policy ${index} profile must be "full", "curated", or "lean"`);
    }
    if (record.routingPreset !== undefined && !ROUTING_PRESETS.includes(record.routingPreset as RoutingPreset)) {
      throw new Error(`HTTP token policy ${index} routingPreset must be one of ${ROUTING_PRESETS.join(", ")}`);
    }
    if (record.tools !== undefined && (!Array.isArray(record.tools) || record.tools.some((tool) => typeof tool !== "string"))) {
      throw new Error(`HTTP token policy ${index} tools must be a string array`);
    }
    if (record.requestsPerMinute !== undefined && (!Number.isInteger(record.requestsPerMinute) || Number(record.requestsPerMinute) < 1)) {
      throw new Error(`HTTP token policy ${index} requestsPerMinute must be a positive integer`);
    }
    if (record.httpRequestsPerMinute !== undefined && (!Number.isInteger(record.httpRequestsPerMinute) || Number(record.httpRequestsPerMinute) < 1)) {
      throw new Error(`HTTP token policy ${index} httpRequestsPerMinute must be a positive integer`);
    }
    if (record.maxSessions !== undefined && (!Number.isInteger(record.maxSessions) || Number(record.maxSessions) < 1)) {
      throw new Error(`HTTP token policy ${index} maxSessions must be a positive integer`);
    }
    if (record.maxConcurrentCalls !== undefined && (!Number.isInteger(record.maxConcurrentCalls) || Number(record.maxConcurrentCalls) < 1)) {
      throw new Error(`HTTP token policy ${index} maxConcurrentCalls must be a positive integer`);
    }
    const argumentValues = record.allowedArgumentValues;
    if (argumentValues !== undefined && !isStringArrayMap(argumentValues)) {
      throw new Error(`HTTP token policy ${index} allowedArgumentValues must map argument names to string arrays`);
    }
    const toolArguments = record.allowedToolArguments;
    if (toolArguments !== undefined) {
      if (
        !toolArguments || typeof toolArguments !== "object" || Array.isArray(toolArguments)
        || Object.entries(toolArguments).some(([pattern, map]) => !isToolPattern(pattern) || !isStringArrayMap(map))
      ) {
        throw new Error(`HTTP token policy ${index} allowedToolArguments must map tool patterns to argument allowlists`);
      }
    }
    return {
      hash: record.hash,
      ...(record.role !== undefined ? { role: record.role as "owner" | "client" } : {}),
      ...(record.profile !== undefined ? { profile: record.profile as ToolkitProfile } : {}),
      ...(record.routingPreset !== undefined ? { routingPreset: record.routingPreset as RoutingPreset } : {}),
      ...(record.tools !== undefined ? { tools: record.tools as string[] } : {}),
      ...(record.requestsPerMinute !== undefined ? { requestsPerMinute: Number(record.requestsPerMinute) } : {}),
      ...(record.httpRequestsPerMinute !== undefined ? { httpRequestsPerMinute: Number(record.httpRequestsPerMinute) } : {}),
      ...(record.maxSessions !== undefined ? { maxSessions: Number(record.maxSessions) } : {}),
      ...(record.maxConcurrentCalls !== undefined ? { maxConcurrentCalls: Number(record.maxConcurrentCalls) } : {}),
      ...(argumentValues !== undefined ? { allowedArgumentValues: argumentValues } : {}),
      ...(toolArguments !== undefined ? { allowedToolArguments: toolArguments as Record<string, Record<string, readonly string[]>> } : {}),
    };
  });
  parseDistinctTokens(policies);
  return policies;
}
