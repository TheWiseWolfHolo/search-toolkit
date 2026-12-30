import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ScopedArgumentRule } from "./policy.js";

const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

export interface EnforceArgumentOptions {
  /** Optional JSON Schema for the tool input so scalar vs array fields are strictly distinguished. */
  schema?: Tool["inputSchema"] | Record<string, unknown>;
}

/** Validate a top-level or dot-separated nested argument path, rejecting prototype segments and empty parts. */
export function isValidArgumentPath(path: string): boolean {
  if (!path) return false;
  const segments = path.split(".");
  return segments.every((segment) => segment.length > 0 && !FORBIDDEN_PATH_SEGMENTS.has(segment));
}

function resolveSchemaNode(schema: Record<string, unknown> | undefined, segments: readonly string[]): Record<string, unknown> | undefined {
  let current: Record<string, unknown> | undefined = schema;
  for (const segment of segments) {
    if (!current || typeof current !== "object") return undefined;
    const properties = current.properties;
    if (!properties || typeof properties !== "object" || !Object.hasOwn(properties, segment)) {
      return undefined;
    }
    const next = (properties as Record<string, unknown>)[segment];
    if (!next || typeof next !== "object") return undefined;
    current = next as Record<string, unknown>;
  }
  return current;
}

function schemaPropertyKind(node: Record<string, unknown> | undefined): "array" | "scalar" | "unknown" {
  if (!node) return "unknown";
  const type = node.type;
  if (type === "array") return "array";
  if (Array.isArray(type)) {
    return type.includes("array") ? "array" : "scalar";
  }
  if (type === "string" || type === "number" || type === "integer" || type === "boolean") {
    return "scalar";
  }
  for (const combinator of ["anyOf", "oneOf"] as const) {
    const branches = node[combinator];
    if (Array.isArray(branches) && branches.length > 0) {
      const hasArray = branches.some((branch) => branch && typeof branch === "object" && schemaPropertyKind(branch as Record<string, unknown>) === "array");
      return hasArray ? "array" : "scalar";
    }
  }
  return "unknown";
}

function normalizeScalar(value: unknown): { ok: true; text: string } | { ok: false; display: string } {
  if (typeof value === "string") return { ok: true, text: value.trim() };
  if (typeof value === "boolean") return { ok: true, text: String(value) };
  if (typeof value === "number" && Number.isFinite(value)) return { ok: true, text: String(value) };
  if (value === null) return { ok: false, display: "null" };
  if (Array.isArray(value)) return { ok: false, display: "[array]" };
  if (typeof value === "object") return { ok: false, display: "[object]" };
  return { ok: false, display: typeof value };
}

function assertValueAllowed(
  toolName: string,
  path: string,
  value: unknown,
  allowed: Set<string>,
  expectedKind: "array" | "scalar" | "unknown",
): void {
  if (value === undefined) return;

  const allowedList = () => Array.from(allowed).join(", ");

  if (Array.isArray(value)) {
    // Reject array coercion into scalar fields (e.g. ["fast"] -> "fast") and reject ambiguous untyped arrays
    // unless schema declares an array parameter OR multi-element/array context is explicitly typed.
    if (expectedKind === "scalar") {
      throw new Error(`${toolName}: ${path}=[array] is not allowed for this token (allowed: ${allowedList()})`);
    }
    if (expectedKind === "unknown" && value.length === 1) {
      // Fail closed against single-element array string-coercion bypasses when no array schema is provided.
      throw new Error(`${toolName}: ${path}=[array] is not allowed for this token (allowed: ${allowedList()})`);
    }
    for (let index = 0; index < value.length; index += 1) {
      const element = value[index];
      const scalar = normalizeScalar(element);
      if (!scalar.ok || !allowed.has(scalar.text)) {
        const shown = scalar.ok ? scalar.text : scalar.display;
        throw new Error(`${toolName}: ${path}[${index}]=${shown} is not allowed for this token (allowed: ${allowedList()})`);
      }
    }
    return;
  }

  const scalar = normalizeScalar(value);
  if (!scalar.ok) {
    throw new Error(`${toolName}: ${path}=${scalar.display} is not allowed for this token (allowed: ${allowedList()})`);
  }
  if (!allowed.has(scalar.text)) {
    throw new Error(`${toolName}: ${path}=${scalar.text} is not allowed for this token (allowed: ${allowedList()})`);
  }
}

function collectPathValues(
  root: Record<string, unknown>,
  segments: readonly string[],
  index: number,
  out: unknown[],
): void {
  const segment = segments[index]!;
  if (FORBIDDEN_PATH_SEGMENTS.has(segment)) return;
  if (!Object.hasOwn(root, segment)) return;
  const value = root[segment];
  if (value === undefined) return;
  if (index === segments.length - 1) {
    out.push(value);
    return;
  }
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        collectPathValues(item as Record<string, unknown>, segments, index + 1, out);
      }
    }
    return;
  }
  collectPathValues(value as Record<string, unknown>, segments, index + 1, out);
}

/**
 * Strictly enforce argument value allowlists using `Object.hasOwn`, dot-separated nested paths,
 * string trimming, scalar type checks (blocking `["fast"]` / `{ toString }` coercion bypasses),
 * and per-element array validation.
 */
export function enforceArgumentValues(
  toolName: string,
  arguments_: Record<string, unknown>,
  allowed: Map<string, Set<string>>,
  options?: EnforceArgumentOptions,
): void {
  const schema = options?.schema as Record<string, unknown> | undefined;
  for (const [path, values] of allowed) {
    const segments = path.split(".");
    if (segments.some((segment) => !segment || FORBIDDEN_PATH_SEGMENTS.has(segment))) continue;
    const found: unknown[] = [];
    collectPathValues(arguments_, segments, 0, found);
    if (found.length === 0) continue;
    const expectedKind = schemaPropertyKind(resolveSchemaNode(schema, segments));
    for (const value of found) {
      assertValueAllowed(toolName, path, value, values, expectedKind);
    }
  }
}

export function enforceScopedArgumentValues(
  toolName: string,
  arguments_: Record<string, unknown>,
  rules: readonly ScopedArgumentRule[],
  options?: EnforceArgumentOptions,
): void {
  for (const rule of rules) {
    const matches = rule.prefix !== undefined ? toolName.startsWith(rule.prefix) : toolName === rule.pattern;
    if (matches) enforceArgumentValues(toolName, arguments_, rule.args, options);
  }
}
