import { redact } from "../provenance.js";

export type LogLevel = "silent" | "error" | "warn" | "info" | "debug";

const LOG_LEVEL_RANK: Record<LogLevel, number> = {
  silent: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
};

const LATENCY_BUCKETS_MS = [50, 200, 500, 1_000, 5_000] as const;

export function parseLogLevel(raw: string | undefined): LogLevel | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return undefined;
  if (trimmed === "silent" || trimmed === "error" || trimmed === "warn" || trimmed === "info" || trimmed === "debug") {
    return trimmed;
  }
  throw new Error(`SEARCH_TOOLKIT_LOG_LEVEL must be silent, error, warn, info, or debug, got "${raw}"`);
}

function isTestRuntime(): boolean {
  return process.env.NODE_ENV === "test"
    || process.env.NODE_TEST_CONTEXT !== undefined
    || process.execArgv.some((arg) => arg === "--test" || arg.startsWith("--test-"))
    || process.argv.some((arg) => /\.test\.[cm]?[jt]s$/i.test(arg));
}

export function resolveLogLevel(explicit?: LogLevel): LogLevel {
  if (explicit) return explicit;
  const envLevel = parseLogLevel(process.env.SEARCH_TOOLKIT_LOG_LEVEL);
  if (envLevel) return envLevel;
  return isTestRuntime() ? "silent" : "info";
}

function sanitizeValue(value: unknown): unknown {
  if (typeof value === "string") return redact(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) return value.map(sanitizeValue);
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) out[k] = sanitizeValue(v);
    }
    return out;
  }
  return redact(String(value));
}

export class StructuredLogger {
  private readonly rank: number;

  constructor(
    level?: LogLevel,
    private readonly sink: (line: string) => void = (line) => {
      process.stderr.write(`${line}\n`);
    },
  ) {
    this.rank = LOG_LEVEL_RANK[resolveLogLevel(level)];
  }

  log(level: Exclude<LogLevel, "silent">, event: string, fields: Record<string, unknown> = {}): void {
    if (LOG_LEVEL_RANK[level] > this.rank) return;
    const payload: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level,
      event,
    };
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) payload[key] = sanitizeValue(value);
    }
    this.sink(JSON.stringify(payload));
  }

  error(event: string, fields?: Record<string, unknown>): void {
    this.log("error", event, fields);
  }

  warn(event: string, fields?: Record<string, unknown>): void {
    this.log("warn", event, fields);
  }

  info(event: string, fields?: Record<string, unknown>): void {
    this.log("info", event, fields);
  }

  debug(event: string, fields?: Record<string, unknown>): void {
    this.log("debug", event, fields);
  }
}

export type RateLimitKind = "auth" | "http" | "init" | "tool" | "concurrency" | "sessions";

export interface LiveGaugeSnapshot {
  mode: "stateless" | "stateful";
  draining: boolean;
  closed: boolean;
  toolsCount: number;
  reloadEpoch: number;
  activeSessions: number;
  retiredSessions: number;
  activeRequests: number;
  inFlightToolCalls: number;
  globalConcurrentCalls: number;
  retiredToolkits: number;
}

interface ToolStats {
  calls: number;
  errors: number;
  totalDurationMs: number;
  maxDurationMs: number;
  buckets: number[];
}

export class HttpMetrics {
  private readonly startedAt = Date.now();
  private requestsTotal = 0;
  private readonly requestsByStatusClass: Record<string, number> = { "2xx": 0, "4xx": 0, "5xx": 0, other: 0 };
  private authFailuresTotal = 0;
  private reloadsTotal = 0;
  private reloadErrorsTotal = 0;
  private readonly rateLimitRejections: Record<RateLimitKind, number> = {
    auth: 0,
    http: 0,
    init: 0,
    tool: 0,
    concurrency: 0,
    sessions: 0,
  };
  private readonly tools = new Map<string, ToolStats>();

  recordRequest(statusCode: number): void {
    this.requestsTotal += 1;
    if (statusCode >= 200 && statusCode < 300) this.requestsByStatusClass["2xx"] = (this.requestsByStatusClass["2xx"] ?? 0) + 1;
    else if (statusCode >= 400 && statusCode < 500) this.requestsByStatusClass["4xx"] = (this.requestsByStatusClass["4xx"] ?? 0) + 1;
    else if (statusCode >= 500) this.requestsByStatusClass["5xx"] = (this.requestsByStatusClass["5xx"] ?? 0) + 1;
    else this.requestsByStatusClass.other = (this.requestsByStatusClass.other ?? 0) + 1;
  }

  recordAuthFailure(): void {
    this.authFailuresTotal += 1;
  }

  recordRateLimit(kind: RateLimitKind): void {
    this.rateLimitRejections[kind] += 1;
  }

  recordReload(ok: boolean): void {
    if (ok) this.reloadsTotal += 1;
    else this.reloadErrorsTotal += 1;
  }

  recordToolCall(toolName: string, durationMs: number, isError: boolean): void {
    const safeName = /^[A-Za-z0-9_.:-]{1,128}$/.test(toolName) ? toolName : "_other";
    let stats = this.tools.get(safeName);
    if (!stats) {
      if (this.tools.size >= 256) {
        stats = this.tools.get("_other");
      }
      if (!stats) {
        stats = {
          calls: 0,
          errors: 0,
          totalDurationMs: 0,
          maxDurationMs: 0,
          buckets: new Array<number>(LATENCY_BUCKETS_MS.length + 1).fill(0),
        };
        this.tools.set(this.tools.size >= 256 ? "_other" : safeName, stats);
      }
    }
    const clampedMs = Math.max(0, Number.isFinite(durationMs) ? durationMs : 0);
    stats.calls += 1;
    if (isError) stats.errors += 1;
    stats.totalDurationMs += clampedMs;
    if (clampedMs > stats.maxDurationMs) stats.maxDurationMs = clampedMs;
    for (let index = 0; index < LATENCY_BUCKETS_MS.length; index += 1) {
      if (clampedMs <= LATENCY_BUCKETS_MS[index]!) {
        stats.buckets[index] = (stats.buckets[index] ?? 0) + 1;
      }
    }
    stats.buckets[LATENCY_BUCKETS_MS.length] = (stats.buckets[LATENCY_BUCKETS_MS.length] ?? 0) + 1;
  }

  snapshot(gauges: LiveGaugeSnapshot): Record<string, unknown> {
    let toolCallsTotal = 0;
    let toolCallErrorsTotal = 0;
    const byTool: Record<string, { calls: number; errors: number; avgDurationMs: number; maxDurationMs: number }> = {};
    for (const [name, stats] of this.tools) {
      toolCallsTotal += stats.calls;
      toolCallErrorsTotal += stats.errors;
      byTool[name] = {
        calls: stats.calls,
        errors: stats.errors,
        avgDurationMs: stats.calls > 0 ? Math.round(stats.totalDurationMs / stats.calls) : 0,
        maxDurationMs: Math.round(stats.maxDurationMs),
      };
    }
    return {
      uptimeSeconds: Math.floor(Math.max(0, Date.now() - this.startedAt) / 1_000),
      mode: gauges.mode,
      draining: gauges.draining,
      closed: gauges.closed,
      toolsCount: gauges.toolsCount,
      reloadEpoch: gauges.reloadEpoch,
      reloadsTotal: this.reloadsTotal,
      reloadErrorsTotal: this.reloadErrorsTotal,
      requestsTotal: this.requestsTotal,
      requestsByStatusClass: { ...this.requestsByStatusClass },
      authFailuresTotal: this.authFailuresTotal,
      rateLimitRejections: { ...this.rateLimitRejections },
      activeSessions: gauges.activeSessions,
      retiredSessions: gauges.retiredSessions,
      activeRequests: gauges.activeRequests,
      inFlightToolCalls: gauges.inFlightToolCalls,
      globalConcurrentCalls: gauges.globalConcurrentCalls,
      retiredToolkits: gauges.retiredToolkits,
      toolCallsTotal,
      toolCallErrorsTotal,
      tools: byTool,
    };
  }

  toPrometheus(gauges: LiveGaugeSnapshot): string {
    const lines: string[] = [
      "# HELP search_toolkit_http_requests_total Total HTTP requests served.",
      "# TYPE search_toolkit_http_requests_total counter",
      `search_toolkit_http_requests_total ${this.requestsTotal}`,
      "# HELP search_toolkit_http_auth_failures_total Total failed Bearer auth attempts.",
      "# TYPE search_toolkit_http_auth_failures_total counter",
      `search_toolkit_http_auth_failures_total ${this.authFailuresTotal}`,
      "# HELP search_toolkit_http_rate_limit_rejections_total Rate and concurrency rejections by kind.",
      "# TYPE search_toolkit_http_rate_limit_rejections_total counter",
    ];
    for (const [kind, count] of Object.entries(this.rateLimitRejections)) {
      lines.push(`search_toolkit_http_rate_limit_rejections_total{kind="${kind}"} ${count}`);
    }
    lines.push(
      "# HELP search_toolkit_http_active_sessions Active stateful MCP sessions.",
      "# TYPE search_toolkit_http_active_sessions gauge",
      `search_toolkit_http_active_sessions ${gauges.activeSessions}`,
      "# HELP search_toolkit_http_active_requests Active in-flight HTTP MCP requests.",
      "# TYPE search_toolkit_http_active_requests gauge",
      `search_toolkit_http_active_requests ${gauges.activeRequests}`,
      "# HELP search_toolkit_http_inflight_tool_calls In-flight MCP tool calls.",
      "# TYPE search_toolkit_http_inflight_tool_calls gauge",
      `search_toolkit_http_inflight_tool_calls ${gauges.inFlightToolCalls}`,
      "# HELP search_toolkit_http_reload_epoch Current toolkit reload generation.",
      "# TYPE search_toolkit_http_reload_epoch gauge",
      `search_toolkit_http_reload_epoch ${gauges.reloadEpoch}`,
      "# HELP search_toolkit_http_tools_count Exposed tools in current toolkit.",
      "# TYPE search_toolkit_http_tools_count gauge",
      `search_toolkit_http_tools_count ${gauges.toolsCount}`,
    );
    if (this.tools.size > 0) {
      lines.push(
        "# HELP search_toolkit_http_tool_calls_total MCP tool calls by tool name and outcome.",
        "# TYPE search_toolkit_http_tool_calls_total counter",
      );
      for (const [name, stats] of this.tools) {
        const escaped = name.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        lines.push(`search_toolkit_http_tool_calls_total{tool="${escaped}",outcome="ok"} ${stats.calls - stats.errors}`);
        lines.push(`search_toolkit_http_tool_calls_total{tool="${escaped}",outcome="error"} ${stats.errors}`);
      }
      lines.push(
        "# HELP search_toolkit_http_tool_duration_ms_sum Cumulative tool call duration in ms.",
        "# TYPE search_toolkit_http_tool_duration_ms_sum counter",
      );
      for (const [name, stats] of this.tools) {
        const escaped = name.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        lines.push(`search_toolkit_http_tool_duration_ms_sum{tool="${escaped}"} ${Math.round(stats.totalDurationMs)}`);
      }
    }
    return `${lines.join("\n")}\n`;
  }
}
