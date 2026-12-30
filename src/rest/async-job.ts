import { InvalidRequestError } from "../errors.js";
import { safeSlice } from "../shape.js";

export const ACTION_OPEN = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const;

export const SAFE_JOB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const DEFAULT_MAX_JOB_JSON_CHARS = 32_000;

/** Strictly validate an async job/run/crawl ID before interpolating it into a REST URL path. */
export function validateJobId(raw: unknown, label = "jobId"): string {
  if (typeof raw !== "string") throw new InvalidRequestError(`${label} must be a non-empty string`);
  const value = raw.trim();
  if (!value || !SAFE_JOB_ID_RE.test(value) || value.includes("..")) {
    throw new InvalidRequestError(`${label} contains invalid characters`);
  }
  return value;
}

export function boundedJsonBlock(value: unknown, maxChars = DEFAULT_MAX_JOB_JSON_CHARS): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(value, null, 2);
  } catch {
    serialized = String(value);
  }
  if (serialized.length <= maxChars) return serialized;
  const kept = safeSlice(serialized, 0, Math.max(200, maxChars - 80)).trimEnd();
  return `${kept}\n... [truncated ${serialized.length - kept.length} more chars of JSON payload]`;
}

export function formatJobStarted(params: {
  label: string;
  id: string;
  statusTool: string;
  status?: string | undefined;
  extraLines?: readonly string[] | undefined;
}): string {
  const lines = [
    `${params.label} started.`,
    `ID: ${params.id}`,
    ...(params.status ? [`Status: ${params.status}`] : []),
    ...(params.extraLines ?? []),
    `Poll with ${params.statusTool}({ id: "${params.id}" }).`,
  ];
  return lines.join("\n");
}

export function formatJobStatus(params: {
  label: string;
  id: string;
  status: string;
  error?: string | undefined;
  summary?: string | undefined;
  progress?: string | undefined;
  creditsUsed?: number | undefined;
  data?: unknown;
  citations?: readonly { title?: string; url: string }[] | undefined;
  maxJsonChars?: number | undefined;
}): string {
  const parts: string[] = [];
  const header = [
    `${params.label} (${params.id}): ${params.status}`,
    ...(params.progress ? [`Progress: ${params.progress}`] : []),
    ...(params.creditsUsed !== undefined ? [`Credits used: ${params.creditsUsed}`] : []),
    ...(params.error ? [`Error: ${params.error}`] : []),
  ];
  parts.push(header.join("\n"));
  if (params.summary?.trim()) parts.push(params.summary.trim());
  if (params.data !== undefined && params.data !== null) {
    parts.push(typeof params.data === "string"
      ? safeSlice(params.data.trim(), 0, params.maxJsonChars ?? DEFAULT_MAX_JOB_JSON_CHARS)
      : boundedJsonBlock(params.data, params.maxJsonChars ?? DEFAULT_MAX_JOB_JSON_CHARS));
  }
  if (params.citations?.length) {
    const sources = params.citations.map((c, idx) => `${idx + 1}. ${c.title ? `${c.title} — ` : ""}${c.url}`);
    parts.push(`Sources:\n${sources.join("\n")}`);
  }
  return parts.filter(Boolean).join("\n\n");
}
