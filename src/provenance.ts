import { DERIVED_KEY_PREFIX_PATTERNS } from "./providers/definitions.js";
import { safeSlice } from "./shape.js";
import type { ToolBinding } from "./types.js";

export interface Route {
  provider: string;
  tool: string;
  upstreamTool: string;
}

const ROUTE_PREFIX = '{"searchToolkitRoute":';
const COMPACT_ROUTE_RE = /^\[route [A-Za-z0-9_+.-]+(?:\/[A-Za-z0-9_.:-]+)?(?: \| [^\r\n\u2028\u2029]*\S[^\r\n\u2028\u2029]*)?\]$/;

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

function sanitizeProviderToken(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]/g, "");
}

function sanitizeToolToken(value: string): string {
  return value.replace(/[^A-Za-z0-9_.:-]/g, "");
}

function sanitizeSegmentToken(value: string): string {
  return value.replace(/[^A-Za-z0-9_.:+-]/g, "");
}

function sanitizeHeaderText(value: string, maxChars: number): string {
  const cleaned = redact(value)
    .replace(/[\r\n\u2028\u2029\x00-\x1f\x7f]+/g, " ")
    .replace(/\|/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length <= maxChars ? cleaned : safeSlice(cleaned, 0, maxChars).trimEnd();
}

function formatModeSegment(auto: Record<string, unknown>, includeGeneral: boolean): string | undefined {
  if (typeof auto.mode !== "string") return undefined;
  const mode = sanitizeSegmentToken(auto.mode);
  if (!mode) return undefined;
  if (mode === "general") return includeGeneral ? mode : undefined;
  return auto.modeInferred === true ? `${mode}(inferred)` : mode;
}

function formatPresetSegment(auto: Record<string, unknown>): string | undefined {
  if (typeof auto.preset !== "string") return undefined;
  const preset = sanitizeSegmentToken(auto.preset);
  if (!preset || preset === "balanced") return undefined;
  const quality = typeof auto.quality === "string" ? sanitizeSegmentToken(auto.quality) : undefined;
  // "quality" preset defaults to quality="max"; avoid repeating both "max" and "preset=quality".
  if (preset === "quality" && quality === "max") return undefined;
  return `preset=${preset}`;
}

/** Format a compact single-line text route header (used for compact rendering and parsing). */
export function formatCompactRouteLine(route: Route, auto?: Record<string, unknown>): string {
  const segments: string[] = [];
  const provider = sanitizeProviderToken(route.provider) || "unknown";
  const tool = sanitizeToolToken(route.tool);
  const singleHead = tool ? `route ${provider}/${tool}` : `route ${provider}`;
  const quality = typeof auto?.quality === "string" ? sanitizeSegmentToken(auto.quality) : undefined;
  const preset = auto ? formatPresetSegment(auto) : undefined;

  if (auto?.batch && typeof auto.batch === "object") {
    const batch = auto.batch as { total?: number; succeeded?: number; partial?: string[]; failed?: unknown[] };
    segments.push("route batch");
    const mode = typeof auto.mode === "string" ? sanitizeSegmentToken(auto.mode) : undefined;
    if (mode && mode !== "fetch" && mode !== "general") {
      segments.push(auto.modeInferred === true ? `${mode}(inferred)` : mode);
    }
    if (quality && quality !== "balanced") segments.push(quality);
    if (preset) segments.push(preset);
    const total = Math.max(0, Math.floor(Number(batch.total ?? 0) || 0));
    const ok = Math.max(0, Math.floor(Number(batch.succeeded ?? 0) || 0));
    const errCount = Array.isArray(batch.failed) ? batch.failed.length : 0;
    const partialCount = Array.isArray(batch.partial) ? batch.partial.length : 0;
    const parts = [`${ok}/${total} readable`];
    if (partialCount) parts.push(`${partialCount} partial`);
    if (errCount) parts.push(`${errCount} error`);
    segments.push(parts.join(", "));
  } else if (auto?.crossCheck && typeof auto.crossCheck === "object") {
    const cc = auto.crossCheck as {
      routes?: Array<{ provider?: string }>;
      providers?: string[];
      status?: string;
      corroborated?: number;
      failed?: unknown[];
      empty?: unknown[];
    };
    const providers = Array.isArray(cc.routes)
      ? cc.routes.map((r) => (typeof r?.provider === "string" ? sanitizeProviderToken(r.provider) : "")).filter(Boolean)
      : Array.isArray(cc.providers)
        ? cc.providers.map((p) => (typeof p === "string" ? sanitizeProviderToken(p) : "")).filter(Boolean)
        : [];
    segments.push(providers.length >= 2 ? `route ${providers.join("+")}` : singleHead);
    const mode = formatModeSegment(auto, true);
    if (mode) segments.push(mode);
    if (quality && quality !== "balanced") segments.push(quality);
    if (preset) segments.push(preset);
    if (typeof auto.freshness === "string") {
      const freshness = sanitizeSegmentToken(auto.freshness);
      if (freshness) segments.push(`freshness=${freshness}`);
    }
    const status = typeof cc.status === "string" ? sanitizeSegmentToken(cc.status) || "partial" : "partial";
    const corroborated = Math.max(0, Math.floor(Number(cc.corroborated ?? 0) || 0));
    const ccDetails = [`${corroborated} corroborated`];
    const ccFailed = Array.isArray(cc.failed)
      ? cc.failed.map((item) => (typeof item === "string" ? sanitizeProviderToken(item) : "")).filter(Boolean)
      : [];
    const ccEmpty = Array.isArray(cc.empty)
      ? cc.empty.map((item) => (typeof item === "string" ? sanitizeProviderToken(item) : "")).filter(Boolean)
      : [];
    if (ccFailed.length) ccDetails.push(`failed=${ccFailed.join(",")}`);
    if (ccEmpty.length) ccDetails.push(`empty=${ccEmpty.join(",")}`);
    segments.push(`cross-check ${status} (${ccDetails.join("; ")})`);
  } else {
    segments.push(singleHead);
    if (auto) {
      const mode = formatModeSegment(auto, false);
      if (mode) segments.push(mode);
      if (quality && quality !== "balanced") segments.push(quality);
      if (preset) segments.push(preset);
      if (typeof auto.freshness === "string") {
        const freshness = sanitizeSegmentToken(auto.freshness);
        if (freshness) segments.push(`freshness=${freshness}`);
      }
      if (typeof auto.view === "string" && auto.view !== "content") {
        const view = sanitizeSegmentToken(auto.view);
        if (view) segments.push(view);
      }
      if (typeof auto.find === "string" && auto.find) {
        const find = sanitizeHeaderText(auto.find, 40).replace(/"/g, "'");
        if (find) segments.push(`find="${find}"`);
      }
      if (auto.page && typeof auto.page === "object") {
        const page = auto.page as { status?: unknown; nextOffset?: unknown };
        if (typeof page.status === "string" && page.status && page.status !== "readable") {
          const pageStatus = sanitizeSegmentToken(page.status);
          if (pageStatus) segments.push(pageStatus);
        }
        if (typeof page.nextOffset === "number" && Number.isFinite(page.nextOffset) && page.nextOffset > 0) {
          segments.push(`next offset=${Math.floor(page.nextOffset)}`);
        }
      }
    }
  }

  if (typeof auto?.selection === "string" && auto.selection) {
    if (auto.selection === "renewable-allowance") segments.push("allowance");
    else {
      const sel = sanitizeSegmentToken(auto.selection);
      if (sel) segments.push(sel);
    }
  }
  if (typeof auto?.summaryNote === "string" && auto.summaryNote) {
    const note = sanitizeHeaderText(auto.summaryNote, 160);
    if (note) segments.push(note);
  }
  if (typeof auto?.cached === "string" && auto.cached) {
    const age = sanitizeSegmentToken(auto.cached);
    if (age) segments.push(auto.stale === true ? `stale cached ${age}` : `cached ${age}`);
  }
  if (Array.isArray(auto?.attempts)) {
    const failed = (auto.attempts as Array<{ provider?: string; tool?: string; outcome?: string; status?: number }>)
      .filter((a) => a && typeof a === "object" && a.outcome && a.outcome !== "success" && a.outcome !== "skipped" && a.outcome !== "cancelled")
      .map((a) => {
        const label = sanitizeToolToken(a.provider || a.tool || "");
        const detail = typeof a.status === "number" && Number.isFinite(a.status)
          ? String(Math.floor(a.status))
          : sanitizeSegmentToken(a.outcome ?? "");
        return label && detail ? `${label}:${detail}` : "";
      })
      .filter(Boolean);
    if (failed.length) {
      segments.push(`tried ${failed.join(",")}`);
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
 * It carries only what the model can act on as a compact single line; the full
 * route and attempt details stay in structuredContent and _meta.
 */
export function routeBlock(route: Route, auto?: Record<string, unknown>): { type: "text"; text: string } {
  return { type: "text", text: formatCompactRouteLine(route, auto) };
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
