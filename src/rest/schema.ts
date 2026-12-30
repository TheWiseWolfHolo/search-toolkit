import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { InvalidRequestError } from "../errors.js";
import { ACTION_OPEN } from "./async-job.js";
import { READ_ONLY_OPEN } from "./base.js";

export { ACTION_OPEN, READ_ONLY_OPEN };

export const ISO_DATE_PROP = (description: string) => ({
  type: "string",
  pattern: "^\\d{4}-\\d{2}-\\d{2}$",
  description,
});

export const DOMAIN_FILTER_PROPS = {
  includeDomains: {
    type: "array",
    maxItems: 20,
    items: { type: "string", minLength: 1 },
    description: "Restrict results to these domains or paths",
  },
  excludeDomains: {
    type: "array",
    maxItems: 20,
    items: { type: "string", minLength: 1 },
    description: "Exclude results from these domains or paths",
  },
} as const;

export function batchUrlsTool(
  name: string,
  title: string,
  description: string,
  maxUrls: number,
  extra: Record<string, object> = {},
): Tool {
  return {
    name,
    title,
    description,
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", minLength: 1, description: "Single http(s) URL to read" },
        urls: {
          type: "array",
          minItems: 1,
          maxItems: maxUrls,
          items: { type: "string", minLength: 1 },
          description: `Up to ${maxUrls} http(s) URLs to read`,
        },
        ...extra,
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_OPEN,
  };
}

export function jobStatusTool(
  name: string,
  title: string,
  description: string,
  idField = "id",
  extra: Record<string, object> = {},
): Tool {
  return {
    name,
    title,
    description,
    inputSchema: {
      type: "object",
      properties: {
        [idField]: { type: "string", minLength: 1, description: "Job identifier returned when starting the task" },
        ...extra,
      },
      required: [idField],
      additionalProperties: false,
    },
    annotations: READ_ONLY_OPEN,
  };
}

/** Validate a real calendar YYYY-MM-DD date (rejects 2026-02-30, 2026-99-99, etc.). */
export function validateIsoCalendarDate(raw: unknown, fieldName: string): string {
  if (typeof raw !== "string") throw new InvalidRequestError(`${fieldName} must be a YYYY-MM-DD date string`);
  const value = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new InvalidRequestError(`${fieldName} must match YYYY-MM-DD`);
  }
  const parsed = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== value) {
    throw new InvalidRequestError(`${fieldName} is not a valid calendar date: ${value}`);
  }
  return value;
}

/** Validate an ISO-8601 / RFC 3339 timestamp with explicit timezone offset or Z. */
export function validateRfc3339(raw: unknown, fieldName: string): string {
  if (typeof raw !== "string") throw new InvalidRequestError(`${fieldName} must be an RFC 3339 timestamp`);
  const value = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/i.test(value)) {
    throw new InvalidRequestError(`${fieldName} must be an RFC 3339 timestamp with timezone (e.g. 2026-01-01T00:00:00Z)`);
  }
  const datePart = value.slice(0, 10);
  validateIsoCalendarDate(datePart, fieldName);
  if (!Number.isFinite(Date.parse(value))) {
    throw new InvalidRequestError(`${fieldName} is not a valid timestamp`);
  }
  return value;
}

/** Assert chronological ordering when both start and end dates are provided. */
export function assertDateRange(
  start: string | undefined,
  end: string | undefined,
  startName: string,
  endName: string,
): void {
  if (start && end && start > end) {
    throw new InvalidRequestError(`${startName} (${start}) must not be after ${endName} (${end})`);
  }
}

/** Require a non-blank query string (rejects whitespace-only queries that slip past minLength: 1). */
export function requireNonBlankQuery(args: Record<string, unknown>, fieldName = "query", toolName = "search"): string {
  const raw = args[fieldName];
  if (typeof raw !== "string" || !raw.trim()) {
    throw new InvalidRequestError(`${toolName} requires a non-empty ${fieldName}`);
  }
  return raw.trim();
}

/** Extract and deduplicate warning messages from heterogeneous upstream warning fields. */
export function collectWarnings(...sources: unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const source of sources) {
    if (!source) continue;
    const list = Array.isArray(source) ? source : [source];
    for (const entry of list) {
      let text = "";
      if (typeof entry === "string") {
        text = entry.trim();
      } else if (entry && typeof entry === "object") {
        const rec = entry as Record<string, unknown>;
        const code = typeof rec.code === "string" ? rec.code.trim() : "";
        const msg = typeof rec.message === "string" ? rec.message.trim()
          : typeof rec.warning === "string" ? rec.warning.trim()
            : typeof rec.detail === "string" ? rec.detail.trim()
              : "";
        text = code && msg && !msg.startsWith(code) ? `${code}: ${msg}` : msg || code || JSON.stringify(entry);
      }
      if (text && !seen.has(text)) {
        seen.add(text);
        out.push(text);
      }
    }
  }
  return out;
}

/**
 * Round-robin interleave items from multiple vertical buckets (e.g. web + news + papers)
 * so the first full bucket cannot starve secondary verticals when slicing to `limit`.
 */
export function interleaveBuckets<T>(
  buckets: readonly (readonly T[])[],
  limit: number,
  dedupeKey?: (item: T) => string | undefined,
): T[] {
  const out: T[] = [];
  const seen = new Set<string>();
  const cursors = buckets.map(() => 0);
  while (out.length < limit) {
    let progressed = false;
    for (let b = 0; b < buckets.length && out.length < limit; b += 1) {
      const bucket = buckets[b]!;
      while (cursors[b]! < bucket.length) {
        const item = bucket[cursors[b]!]!;
        cursors[b] = cursors[b]! + 1;
        if (dedupeKey) {
          const key = dedupeKey(item);
          if (key) {
            if (seen.has(key)) continue;
            seen.add(key);
          }
        }
        out.push(item);
        progressed = true;
        break;
      }
    }
    if (!progressed) break;
  }
  return out;
}
