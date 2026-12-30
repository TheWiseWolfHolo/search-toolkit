import { DERIVED_KEY_PREFIX_PATTERNS } from "./providers/definitions.js";
import { safeSlice } from "./shape.js";
import type { ToolBinding } from "./types.js";

export interface Route {
  provider: string;
  tool: string;
  upstreamTool: string;
}

const ROUTE_PREFIX = '{"searchToolkitRoute":';
const COMPACT_ROUTE_RE = /^\[route [a-z0-9_+.-]+(?:\/[a-z0-9_.-]+)?(?: \| [^\r\n]+)?\]$/;

export function result(value: unknown): unknown {
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
}

const KNOWN_SECRETS = new Set<string>();
const KNOWN_CASE_INSENSITIVE_SECRETS = new Set<string>();
let sortedKnownSecrets: string[] | undefined;
let sortedCaseInsensitiveSecrets: string[] | undefined;
const KNOWN_KEY_PREFIX = new RegExp(`\\b(?:${DERIVED_KEY_PREFIX_PATTERNS.join("|")}|jina_[A-Za-z0-9_-]{12,})`, "g");
const BEARER_HEADER = /\b(Bearer\s+)[^\s"'`<>]+/gi;
const BASIC_HEADER = /\b(Basic\s+)[A-Za-z0-9+/=]{12,}/gi;
const JWT_TOKEN = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const HEADER_OR_JSON_SECRET = /((?:x-api-key|api[_-]?key|authorization|access[_-]?token)["']?\s*[:=]\s*["']?)(?!<redacted>)[A-Za-z0-9._:/+=-]{10,}(["']?)/gi;
const SECRET_QUERY_PARAM = /([?&][a-z0-9_-]*(?:api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|key)=)[^&\s"'`<>]+/gi;
const PLAIN_SNAKE_IDENTIFIER = /^[a-z]+(?:_[a-z]+)+$/;
const SCREAMING_SNAKE_IDENTIFIER = /^[A-Z]{2,}(?:_[A-Z]{2,})+(?:_[0-9]{1,4})?$/;
const PLAIN_KEBAB_SLUG = /^[a-z]+(?:-[a-z]+){2,}$/;
const UUID_TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_SECRET = /^[0-9a-f]{16,}$/i;

function isSafeNonSecretToken(token: string): boolean {
  if (PLAIN_SNAKE_IDENTIFIER.test(token)) return true;
  if (SCREAMING_SNAKE_IDENTIFIER.test(token)) return true;
  if (PLAIN_KEBAB_SLUG.test(token)) return true;
  if (UUID_TOKEN.test(token)) return true;
  // Preserve long PascalCase/camelCase identifiers (letters only, lowercase word runs, not random mixed-case base62).
  if (/^[A-Za-z]+$/.test(token) && /[a-z]{3,}/.test(token)) {
    const uppers = token.match(/[A-Z]/g)?.length ?? 0;
    if (uppers > 0 && uppers / token.length < 0.4) return true;
  }
  return false;
}

/** Register configured key literals (and URL-encoded / case-insensitive hex/UUID forms) so `redact()` always masks them. */
export function registerKnownSecrets(keys: Iterable<string>): void {
  let changed = false;
  let ciChanged = false;
  for (const raw of keys) {
    const value = raw.trim();
    if (value.length >= 6 && !/^(?:env|file|hushkey):/i.test(value)) {
      if (!KNOWN_SECRETS.has(value)) {
        KNOWN_SECRETS.add(value);
        changed = true;
      }
      const encoded = encodeURIComponent(value);
      if (encoded !== value && !KNOWN_SECRETS.has(encoded)) {
        KNOWN_SECRETS.add(encoded);
        changed = true;
      }
      if (UUID_TOKEN.test(value) || HEX_SECRET.test(value)) {
        const lower = value.toLowerCase();
        if (!KNOWN_CASE_INSENSITIVE_SECRETS.has(lower)) {
          KNOWN_CASE_INSENSITIVE_SECRETS.add(lower);
          ciChanged = true;
        }
      }
    }
  }
  if (changed) sortedKnownSecrets = undefined;
  if (ciChanged) sortedCaseInsensitiveSecrets = undefined;
}

/** Reset process-global known secrets (for isolated tests). */
export function clearKnownSecretsForTest(): void {
  KNOWN_SECRETS.clear();
  KNOWN_CASE_INSENSITIVE_SECRETS.clear();
  sortedKnownSecrets = undefined;
  sortedCaseInsensitiveSecrets = undefined;
}

function replaceCaseInsensitiveLiteral(text: string, lowerNeedle: string, replacement: string): string {
  const lower = text.toLowerCase();
  let start = 0;
  let index = lower.indexOf(lowerNeedle, start);
  if (index === -1) return text;
  let resultText = "";
  while (index !== -1) {
    resultText += text.slice(start, index) + replacement;
    start = index + lowerNeedle.length;
    index = lower.indexOf(lowerNeedle, start);
  }
  return resultText + text.slice(start);
}

/**
 * Hide configured secrets, bearer/basic/JWT tokens, secret query parameters,
 * header/JSON credential values, known key prefixes, and high-entropy runs
 * while preserving plain identifiers, URL slugs, and non-configured UUID request IDs.
 */
export function redact(text: string): string {
  let out = text;
  if (KNOWN_SECRETS.size > 0) {
    sortedKnownSecrets ??= Array.from(KNOWN_SECRETS).sort((a, b) => b.length - a.length);
    for (const secret of sortedKnownSecrets) {
      if (out.includes(secret)) out = out.split(secret).join("<redacted>");
    }
  }
  if (KNOWN_CASE_INSENSITIVE_SECRETS.size > 0) {
    sortedCaseInsensitiveSecrets ??= Array.from(KNOWN_CASE_INSENSITIVE_SECRETS).sort((a, b) => b.length - a.length);
    for (const secret of sortedCaseInsensitiveSecrets) {
      out = replaceCaseInsensitiveLiteral(out, secret, "<redacted>");
    }
  }
  return out
    .replace(BEARER_HEADER, "$1<redacted>")
    .replace(BASIC_HEADER, "$1<redacted>")
    .replace(JWT_TOKEN, "<redacted>")
    .replace(HEADER_OR_JSON_SECRET, "$1<redacted>$2")
    .replace(SECRET_QUERY_PARAM, "$1<redacted>")
    .replace(KNOWN_KEY_PREFIX, "<redacted>")
    .replace(/[A-Za-z0-9_-]{24,}/g, (token) => (isSafeNonSecretToken(token) ? token : "<redacted>"));
}

/** Redact BEFORE truncating so secrets split across the slice boundary are never exposed. */
export function redactSnippet(text: string, maxChars = 500): string {
  const safe = redact(text);
  return safe.length <= maxChars ? safe : safeSlice(safe, 0, maxChars);
}

export function cleanError(error: unknown): string {
  return redactSnippet(error instanceof Error ? error.message : String(error), 500);
}

/** Format a compact single-line text route header (used for compact rendering and parsing). */
export function formatCompactRouteLine(route: Route, auto?: Record<string, unknown>): string {
  const segments: string[] = [];
  if (auto?.batch && typeof auto.batch === "object") {
    const batch = auto.batch as { total?: number; succeeded?: number; partial?: string[]; failed?: unknown[] };
    segments.push("route batch");
    if (typeof auto.mode === "string") segments.push(auto.mode);
    if (typeof auto.quality === "string" && auto.quality !== "balanced") segments.push(auto.quality);
    const total = Number(batch.total ?? 0);
    const ok = Number(batch.succeeded ?? 0);
    const errCount = Array.isArray(batch.failed) ? batch.failed.length : 0;
    const partialCount = Array.isArray(batch.partial) ? batch.partial.length : 0;
    const parts = [`${ok}/${total} readable`];
    if (partialCount) parts.push(`${partialCount} partial`);
    if (errCount) parts.push(`${errCount} error`);
    segments.push(parts.join(", "));
  } else if (auto?.crossCheck && typeof auto.crossCheck === "object") {
    const cc = auto.crossCheck as { routes?: Array<{ provider?: string }>; status?: string; corroborated?: number };
    const providers = (cc.routes ?? []).map((r) => r.provider).filter(Boolean);
    const head = providers.length >= 2 ? `route ${providers.join("+")}` : `route ${route.provider}/${route.tool}`;
    segments.push(head);
    if (typeof auto.mode === "string") {
      segments.push(auto.modeInferred === true && auto.mode !== "general" ? `${auto.mode}(inferred)` : auto.mode);
    }
    if (typeof auto.quality === "string" && auto.quality !== "balanced") segments.push(auto.quality);
    if (typeof auto.freshness === "string") segments.push(`freshness=${auto.freshness}`);
    segments.push(`cross-check ${cc.status ?? "partial"} (${Number(cc.corroborated ?? 0)} corroborated)`);
  } else {
    segments.push(`route ${route.provider}/${route.tool}`);
    if (typeof auto?.mode === "string") {
      segments.push(auto.modeInferred === true && auto.mode !== "general" ? `${auto.mode}(inferred)` : auto.mode);
    }
    if (typeof auto?.quality === "string" && auto.quality !== "balanced") segments.push(auto.quality);
    if (typeof auto?.freshness === "string") segments.push(`freshness=${auto.freshness}`);
    if (typeof auto?.view === "string" && auto.view !== "content") segments.push(auto.view);
    if (typeof auto?.find === "string" && auto.find) segments.push(`find="${auto.find.slice(0, 40)}"`);
    if (auto?.page && typeof auto.page === "object") {
      const page = auto.page as { status?: string; nextOffset?: number };
      if (page.status && page.status !== "readable") segments.push(page.status);
    }
  }
  if (typeof auto?.summaryNote === "string" && auto.summaryNote) segments.push(auto.summaryNote);
  if (typeof auto?.cached === "string" && auto.cached) {
    segments.push(auto.stale === true ? `stale cached ${auto.cached}` : `cached ${auto.cached}`);
  }
  if (Array.isArray(auto?.attempts)) {
    const failed = (auto.attempts as Array<{ provider?: string; tool?: string; outcome?: string; status?: number }>)
      .filter((a) => a.outcome && a.outcome !== "success" && a.outcome !== "skipped" && a.outcome !== "cancelled");
    if (failed.length) {
      segments.push(`tried ${failed.map((a) => `${a.provider ?? a.tool}:${a.status ?? a.outcome}`).join(",")}`);
    }
  }
  return `[${segments.join(" | ")}]`;
}

/** Parse either compact `[route provider/tool | ...]` or legacy JSON route blocks into a Route. */
export function parseRouteHeader(text: string): { provider: string; tool?: string } | undefined {
  const trimmed = text.trim();
  if (trimmed.startsWith(ROUTE_PREFIX)) {
    try {
      const parsed = JSON.parse(trimmed) as { searchToolkitRoute?: { provider?: unknown; tool?: unknown } };
      const provider = typeof parsed.searchToolkitRoute?.provider === "string" ? parsed.searchToolkitRoute.provider : undefined;
      const tool = typeof parsed.searchToolkitRoute?.tool === "string" ? parsed.searchToolkitRoute.tool : undefined;
      return provider ? { provider, ...(tool ? { tool } : {}) } : undefined;
    } catch {
      return undefined;
    }
  }
  if (COMPACT_ROUTE_RE.test(trimmed)) {
    const first = trimmed.slice(7, -1).split(" | ", 1)[0]?.trim() ?? "";
    if (!first) return undefined;
    const slash = first.indexOf("/");
    if (slash > 0) return { provider: first.slice(0, slash), tool: first.slice(slash + 1) };
    return { provider: first };
  }
  return undefined;
}

/**
 * The single leading text block that tells the model which route answered.
 * It carries only what the model can act on; the full route and attempt
 * details stay in structuredContent and _meta.
 */
export function routeBlock(route: Route, auto?: Record<string, unknown>): { type: "text"; text: string } {
  const visible: Record<string, unknown> = { searchToolkitRoute: { provider: route.provider, tool: route.tool } };
  if (auto) visible.searchToolkitAuto = modelVisibleAuto(auto);
  return { type: "text", text: JSON.stringify(visible) };
}

function modelVisibleAuto(auto: Record<string, unknown>): Record<string, unknown> {
  const { candidateRank: _rank, providerAttempt: _attempt, attempts, crossCheck, batch, ...rest } = auto;
  const visible: Record<string, unknown> = { ...rest };
  if (Array.isArray(attempts)) {
    const list = (attempts as Array<{ tool?: string; outcome?: string; status?: number }>)
      .filter((attempt) => attempt.outcome !== "skipped");
    // A first-try success (ignoring zero-cost optional probes) says nothing the route does not already say.
    const summarized = crossCheck && auto.providerAttempt === undefined;
    if (!summarized && (list.length > 1 || list.some((attempt) => attempt.outcome !== "success"))) {
      visible.attempts = list.map((attempt) => `${attempt.tool}:${attempt.status ?? attempt.outcome}`);
    }
  }
  if (crossCheck && typeof crossCheck === "object") {
    const check = crossCheck as {
      routes?: Array<{ provider?: string }>; failed?: unknown; empty?: unknown; status?: unknown; corroborated?: unknown;
    };
    visible.crossCheck = {
      providers: (check.routes ?? []).map((item) => item.provider),
      ...(Array.isArray(check.failed) && check.failed.length ? { failed: check.failed } : {}),
      ...(Array.isArray(check.empty) && check.empty.length ? { empty: check.empty } : {}),
      status: check.status,
      corroborated: check.corroborated,
    };
  }
  if (batch && typeof batch === "object") {
    const summary = batch as {
      total?: number; succeeded?: number; partial?: string[]; failed?: Array<{ url?: string }>;
      pages?: Array<{ url: string; status: string }>;
    };
    const notices = summary.pages?.filter(({ status }) => status !== "readable" && status !== "partial");
    visible.batch = {
      total: summary.total,
      succeeded: summary.succeeded,
      ...(summary.partial?.length ? { partial: summary.partial } : {}),
      ...(notices?.length ? { notices } : {}),
      ...(summary.failed?.length ? { failed: summary.failed.map((item) => item.url) } : {}),
    };
  }
  return visible;
}

/** Update the same route metadata in the text, structured result, and MCP _meta. */
export function updateAutoMetadata(output: unknown, fields: Record<string, unknown>): unknown {
  const record = output as {
    content?: unknown[];
    structuredContent?: { route?: Route; searchAuto?: Record<string, unknown> };
    _meta?: { searchToolkit?: Record<string, unknown> };
  } | undefined;
  const route = record?.structuredContent?.route;
  if (!route || !Array.isArray(record?.content)) return output;
  const auto = { ...record.structuredContent?.searchAuto, ...fields };
  for (const [name, value] of Object.entries(fields)) {
    if (value === undefined) delete auto[name];
  }
  const body = isRouteContentBlock(record.content[0]) ? record.content.slice(1) : record.content;
  return {
    ...record,
    content: [routeBlock(route, auto), ...body],
    structuredContent: { ...record.structuredContent, searchAuto: auto },
    _meta: { ...record._meta, searchToolkit: { ...record._meta?.searchToolkit, auto } },
  };
}

export function attachRouteMetadata(
  binding: ToolBinding,
  output: unknown,
  auto?: Record<string, unknown>,
): unknown {
  const route: Route = {
    provider: binding.provider,
    tool: binding.exposed.name,
    upstreamTool: binding.upstreamName,
  };
  if (!output || typeof output !== "object") return result({ route, result: output });
  const record = output as Record<string, unknown>;
  const content = Array.isArray(record.content) ? record.content : [];
  const resultContent = isRouteContentBlock(content[0]) ? content.slice(1) : content;
  const meta = record._meta && typeof record._meta === "object"
    ? record._meta as Record<string, unknown>
    : {};
  const searchToolkitMeta = meta.searchToolkit && typeof meta.searchToolkit === "object"
    ? meta.searchToolkit as Record<string, unknown>
    : {};
  return {
    ...record,
    content: [routeBlock(route, auto), ...resultContent],
    structuredContent: { route, ...(auto ? { searchAuto: auto } : {}), result: record.structuredContent ?? null },
    _meta: { ...meta, searchToolkit: { ...searchToolkitMeta, route, ...(auto ? { auto } : {}) } },
  };
}

export function isRouteContentBlock(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const block = value as Record<string, unknown>;
  if (block.type !== "text" || typeof block.text !== "string") return false;
  if (COMPACT_ROUTE_RE.test(block.text)) return true;
  // Checking the prefix first avoids parsing a large JSON body on every call.
  if (!block.text.startsWith(ROUTE_PREFIX)) return false;
  try {
    const parsed = JSON.parse(block.text) as Record<string, unknown>;
    return Boolean(parsed.searchToolkitRoute && typeof parsed.searchToolkitRoute === "object");
  } catch {
    return false;
  }
}

/** Content blocks of a tool result after the leading route block. */
export function bodyBlocks(output: unknown): Array<{ type: string; text?: string }> {
  const content = output && typeof output === "object" ? (output as { content?: unknown }).content : undefined;
  if (!Array.isArray(content)) return [];
  return (isRouteContentBlock(content[0]) ? content.slice(1) : content) as Array<{ type: string; text?: string }>;
}

export function isToolErrorResult(output: unknown): boolean {
  return Boolean(output && typeof output === "object" && (output as { isError?: unknown }).isError === true);
}
