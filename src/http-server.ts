#!/usr/bin/env node
import { redact } from "./provenance.js";
import { parseServerArgs } from "./server-args.js";
import { PACKAGE_VERSION } from "./version.js";

function strictEnvInteger(name: string, fallback: number, minimum: number, maximum: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!trimmed) throw new Error(`${name} must not be empty; expected an integer from ${minimum} to ${maximum}`);
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}, got "${raw}"`);
  }
  return parsed;
}

function listEnv(name: string, lowercase = false): string[] {
  return (process.env[name] ?? "")
    .split(",")
    .map((item) => (lowercase ? item.trim().toLowerCase() : item.trim()))
    .filter(Boolean);
}

let parsed: ReturnType<typeof parseServerArgs>;
try {
  parsed = parseServerArgs(process.argv.slice(2));
} catch (error) {
  console.error(redact(error instanceof Error ? error.message : String(error)));
  process.exit(2);
}

if (parsed.version) {
  console.log(PACKAGE_VERSION);
  process.exit(0);
}
if (parsed.help) {
  console.log(`search-toolkit-http ${PACKAGE_VERSION}

Usage: search-toolkit-http [--config <path>] [--profile full|curated|lean] [-v|--version] [-h|--help]

Environment:
  SEARCH_TOOLKIT_HTTP_HOST                  Listen address (default: 127.0.0.1)
  SEARCH_TOOLKIT_HTTP_PORT                  Listen port 1..65535 (default: 18473)
  SEARCH_TOOLKIT_HTTP_TOKENS                JSON array of token policies (mutually exclusive with SEARCH_TOOLKIT_HTTP_TOKENS_FILE)
  SEARCH_TOOLKIT_HTTP_TOKENS_FILE           Path to UTF-8 JSON file of token policies (supports hot reload on SIGHUP / /admin/reload)
  SEARCH_TOOLKIT_HTTP_ALLOWED_HOSTS         Comma-separated Host allowlist (case-insensitive)
  SEARCH_TOOLKIT_HTTP_ALLOWED_ORIGINS       Comma-separated CORS/Origin allowlist
  SEARCH_TOOLKIT_HTTP_STATELESS             1|true|yes for stateless per-request Streamable HTTP
  SEARCH_TOOLKIT_HTTP_TRUST_PROXY           Opt-in Express trust proxy (0|false|off, 1..16, loopback/linklocal/uniquelocal, or IP/CIDR list)
  SEARCH_TOOLKIT_HTTP_SESSION_TTL_MS        Stateful idle session TTL in ms (default: 1800000)
  SEARCH_TOOLKIT_HTTP_MAX_SESSIONS          Global max concurrent stateful sessions (default: 256)
  SEARCH_TOOLKIT_HTTP_MAX_CONCURRENT_CALLS  Global max concurrent tool calls (default: 64)
  SEARCH_TOOLKIT_HTTP_KEEPALIVE_TIMEOUT_MS  HTTP keep-alive timeout in ms (default: 130000; exceeds Caddy 2m default)
  SEARCH_TOOLKIT_HTTP_HEADERS_TIMEOUT_MS    HTTP headers timeout in ms (default: 135000; must exceed keep-alive timeout)
  SEARCH_TOOLKIT_HTTP_REQUEST_TIMEOUT_MS    Per-request HTTP/MCP hard deadline in ms (default: 360000)
  SEARCH_TOOLKIT_HTTP_SHUTDOWN_GRACE_MS     Graceful shutdown drain period in ms (default: 10000)
  SEARCH_TOOLKIT_LOG_LEVEL                  Structured log level: silent|error|warn|info|debug`);
  process.exit(0);
}

try {
  const host = (process.env.SEARCH_TOOLKIT_HTTP_HOST ?? "127.0.0.1").trim() || "127.0.0.1";
  const port = strictEnvInteger("SEARCH_TOOLKIT_HTTP_PORT", 18_473, 1, 65_535);
  const sessionTtlMs = strictEnvInteger("SEARCH_TOOLKIT_HTTP_SESSION_TTL_MS", 30 * 60_000, 1_000, 24 * 60 * 60_000);
  const maxTotalSessions = strictEnvInteger("SEARCH_TOOLKIT_HTTP_MAX_SESSIONS", 256, 1, 10_000);
  const maxGlobalConcurrentCalls = strictEnvInteger("SEARCH_TOOLKIT_HTTP_MAX_CONCURRENT_CALLS", 64, 1, 10_000);
  const keepAliveTimeoutMs = strictEnvInteger("SEARCH_TOOLKIT_HTTP_KEEPALIVE_TIMEOUT_MS", 130_000, 1_000, 600_000);
  const defaultHeadersTimeout = Math.max(keepAliveTimeoutMs + 5_000, 135_000);
  const headersTimeoutMs = strictEnvInteger("SEARCH_TOOLKIT_HTTP_HEADERS_TIMEOUT_MS", defaultHeadersTimeout, 2_000, 605_000);
  if (headersTimeoutMs <= keepAliveTimeoutMs) {
    throw new Error(
      `SEARCH_TOOLKIT_HTTP_HEADERS_TIMEOUT_MS (${headersTimeoutMs}) must exceed SEARCH_TOOLKIT_HTTP_KEEPALIVE_TIMEOUT_MS (${keepAliveTimeoutMs})`,
    );
  }
  const requestTimeoutMs = strictEnvInteger("SEARCH_TOOLKIT_HTTP_REQUEST_TIMEOUT_MS", 360_000, 1_000, 3_600_000);
  const shutdownGraceMs = strictEnvInteger("SEARCH_TOOLKIT_HTTP_SHUTDOWN_GRACE_MS", 10_000, 0, 60_000);

  const rawTokensEnv = process.env.SEARCH_TOOLKIT_HTTP_TOKENS?.trim();
  const rawTokensFile = process.env.SEARCH_TOOLKIT_HTTP_TOKENS_FILE?.trim();
  if (rawTokensEnv && rawTokensFile) {
    throw new Error("SEARCH_TOOLKIT_HTTP_TOKENS and SEARCH_TOOLKIT_HTTP_TOKENS_FILE cannot both be set; configure only one");
  }

  const { isLoopbackHost, parseTrustProxy } = await import("./http-settings.js");
  const trustProxy = parseTrustProxy(process.env.SEARCH_TOOLKIT_HTTP_TRUST_PROXY);
  const [{ createSearchToolkitHttpApp, parseHttpTokenPolicies, parseLogLevel }, { SearchToolkit }, { createServer }, { readFileSync }] = await Promise.all([
    import("./http.js"),
    import("./toolkit.js"),
    import("node:http"),
    import("node:fs"),
  ]);
  const logLevel = parseLogLevel(process.env.SEARCH_TOOLKIT_LOG_LEVEL);
  const tokensFile = rawTokensFile || undefined;
  const loadTokensFromFile = () => parseHttpTokenPolicies(readFileSync(tokensFile!, "utf8"));
  const tokens = tokensFile
    ? loadTokensFromFile()
    : parseHttpTokenPolicies(process.env.SEARCH_TOOLKIT_HTTP_TOKENS);
  const allowedHosts = listEnv("SEARCH_TOOLKIT_HTTP_ALLOWED_HOSTS", true);
  const allowedOrigins = listEnv("SEARCH_TOOLKIT_HTTP_ALLOWED_ORIGINS");
  const stateless = /^(?:1|true|yes)$/i.test((process.env.SEARCH_TOOLKIT_HTTP_STATELESS ?? "").trim());
  const loopbackOnly = isLoopbackHost(host);
  const adminEnabled = loopbackOnly && allowedHosts.every(isLoopbackHost);

  const buildToolkit = async () => {
    const next = new SearchToolkit(parsed.configPath, parsed.profile ? { profile: parsed.profile } : {});
    await next.initialize();
    for (const warning of next.warnings) {
      console.error(`Search Toolkit warning: ${redact(warning)}`);
    }
    return next;
  };

  const initialToolkit = await buildToolkit();

  let shutdownPromise: Promise<void> | undefined;
  let httpServer: ReturnType<typeof createServer> | undefined;
  let runtime: ReturnType<typeof createSearchToolkitHttpApp> | undefined;

  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      runtime?.beginDrain();
      const activeServer = httpServer;
      const closed = activeServer && activeServer.listening
        ? new Promise<void>((resolve) => activeServer.close(() => resolve()))
        : Promise.resolve();
      await runtime?.close({ graceMs: shutdownGraceMs }).catch(() => undefined);
      activeServer?.closeIdleConnections?.();
      await Promise.race([
        closed,
        new Promise<void>((resolve) => setTimeout(() => {
          activeServer?.closeAllConnections?.();
          resolve();
        }, 2_000).unref()),
      ]);
      const activeToolkit = runtime?.currentToolkit() ?? initialToolkit;
      await activeToolkit.close().catch(() => undefined);
    })();
    return shutdownPromise;
  };

  runtime = createSearchToolkitHttpApp(initialToolkit, {
    tokens,
    host,
    ...(allowedHosts.length ? { allowedHosts } : {}),
    allowedOrigins,
    sessionTtlMs,
    maxTotalSessions,
    maxGlobalConcurrentCalls,
    requestTimeoutMs,
    shutdownGraceMs,
    stateless,
    enableAdminRoutes: adminEnabled,
    ...(trustProxy !== undefined ? { trustProxy } : {}),
    ...(logLevel !== undefined ? { logLevel } : {}),
    onReload: buildToolkit,
    ...(tokensFile ? { onReloadTokens: loadTokensFromFile } : {}),
    ...(adminEnabled
      ? {
        onShutdown: async () => {
          await shutdown();
          process.exit(0);
        },
      }
      : {}),
  });
  httpServer = createServer(runtime.app);
  httpServer.keepAliveTimeout = keepAliveTimeoutMs;
  httpServer.headersTimeout = headersTimeoutMs;
  // Exceed Grok depth=max (300s + concurrency retry) so Node does not abort long-running MCP calls.
  httpServer.requestTimeout = requestTimeoutMs;
  httpServer.on("error", (error) => {
    console.error(`Search Toolkit HTTP server error: ${redact(error instanceof Error ? error.message : String(error))}`);
    void shutdown().finally(() => process.exit(1));
  });
  httpServer.listen(port, host, () => {
    console.log(`Search Toolkit Streamable HTTP (${stateless ? "stateless" : "stateful"}) listening on http://${host}:${port}/mcp`);
  });

  if (process.platform !== "win32") {
    process.on("SIGHUP", () => {
      if (!runtime?.reload) return;
      void runtime.reload()
        .then((summary) => {
          console.error(`Search Toolkit reloaded on SIGHUP (${summary.tools} tools)`);
        })
        .catch((error) => {
          console.error(`Search Toolkit SIGHUP reload failed: ${redact(error instanceof Error ? error.message : String(error))}`);
        });
    });
  }

  process.once("SIGINT", () => void shutdown().finally(() => process.exit(0)));
  process.once("SIGTERM", () => void shutdown().finally(() => process.exit(0)));
} catch (error) {
  console.error(redact(error instanceof Error ? error.message : String(error)));
  process.exit(1);
}
