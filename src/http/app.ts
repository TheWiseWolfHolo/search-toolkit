import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import express, { type NextFunction, type Request, type Response } from "express";
import { HttpError } from "../errors.js";
import { boundedInteger, isLoopbackHost, type TrustProxySetting } from "../http-settings.js";
import { cleanError, redact } from "../provenance.js";
import { createProtocolServer } from "../server-factory.js";
import type { SearchToolkit } from "../toolkit.js";
import { enforceArgumentValues, enforceScopedArgumentValues } from "./arg-guard.js";
import {
  handleOriginAndCors, hostHeaderValidationMiddleware, normalizeAllowedOrigins, protocolError, requestIdMiddleware,
} from "./middleware.js";
import { HttpMetrics, StructuredLogger, type LogLevel } from "./observability.js";
import {
  authenticateBearer, isOwnerPolicy, parseDistinctTokens, type HttpTokenPolicy, type ParsedTokenPolicy,
} from "./policy.js";
import { ConcurrencyBulkhead, TwoWindowRateLimiter } from "./rate-limit.js";

const MAX_HTTP_REQUEST_BYTES = 100 * 1024;
const MAX_HTTP_TOOL_INPUT_ELEMENTS = 10_000;
const DEFAULT_MAX_TOTAL_SESSIONS = 256;
const DEFAULT_AUTH_FAILURES_PER_MINUTE = 30;
const DEFAULT_INITS_PER_MINUTE = 60;
const DEFAULT_CLIENT_MAX_CONCURRENT_CALLS = 16;
const DEFAULT_OWNER_MAX_CONCURRENT_CALLS = 64;
const DEFAULT_MAX_GLOBAL_CONCURRENT_CALLS = 64;
const DEFAULT_CLIENT_STATELESS_HTTP_RPM = 300;
const DEFAULT_OWNER_STATELESS_HTTP_RPM = 1_200;
const DEFAULT_REQUEST_TIMEOUT_MS = 360_000;
const MAX_TRACKED_AUTH_IPS = 10_000;
const MAX_RETIRED_TOOLKITS = 8;

export interface HttpOptions {
  tokens: HttpTokenPolicy[];
  host?: string;
  allowedHosts?: string[];
  allowedOrigins?: string[];
  sessionTtlMs?: number;
  /** Hard global limit on concurrent stateful MCP sessions across all tokens (default 256). */
  maxTotalSessions?: number;
  /** Failed Bearer authentication attempts per minute per client IP before returning 429 (default 30). */
  authFailuresPerMinute?: number;
  /** Stateful MCP initialize calls per minute per token before returning 429 (default 60). */
  initsPerMinute?: number;
  /** Global maximum concurrent in-flight tool calls across all tokens (default 64). */
  maxGlobalConcurrentCalls?: number;
  /** Default HTTP /mcp requests per minute in stateless mode when token omits httpRequestsPerMinute. */
  statelessRequestsPerMinute?: number;
  /** Hard deadline in ms for a single MCP POST request (default 360000). */
  requestTimeoutMs?: number;
  /** Graceful shutdown drain period in ms before aborting residual active requests (default 0 programmatically; http-server uses 10000). */
  shutdownGraceMs?: number;
  /** Serve each HTTP request with a fresh stateless MCP transport (no session expiry or restart 404s). */
  stateless?: boolean;
  /** Opt-in Express trust proxy setting for deployments behind a reverse proxy (default disabled; bare true is rejected). */
  trustProxy?: TrustProxySetting;
  /** Mount HTTP /admin/reload and /admin/shutdown routes when callbacks are supplied (default true). */
  enableAdminRoutes?: boolean;
  /** Structured JSON log verbosity ("silent"|"error"|"warn"|"info"|"debug"). */
  logLevel?: LogLevel;
  /** Optional sink for structured JSON logs (primarily for tests). */
  logSink?: (line: string) => void;
  /** Optional owner-only hook for POST /admin/reload and programmatic reload(); returns a freshly initialized SearchToolkit. */
  onReload?: () => Promise<SearchToolkit>;
  /** Optional hook to reload HTTP token policies atomically during reload. */
  onReloadTokens?: () => HttpTokenPolicy[] | Promise<HttpTokenPolicy[]>;
  /** Optional owner-only hook for POST /admin/shutdown; runs graceful process exit after replying 200. */
  onShutdown?: () => Promise<void>;
}

interface ActiveRequest {
  response: Response;
  controller: AbortController;
  pending: Map<string | number, AbortController>;
  transport?: StreamableHTTPServerTransport;
  closeProtocol?: () => Promise<void>;
}

interface Session {
  tokenHash: string;
  isOwner: boolean;
  toolkit: SearchToolkit;
  transport: StreamableHTTPServerTransport;
  server: Server;
  lastSeenAt: number;
  inFlight: number;
  activeRequests: Set<ActiveRequest>;
  retired?: boolean;
  closePromise?: Promise<void>;
}

function extractCancelledRequestIds(body: unknown): Array<string | number> {
  const messages: unknown[] = Array.isArray(body) ? body : [body];
  const ids: Array<string | number> = [];
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const rec = message as { method?: unknown; params?: { requestId?: unknown } };
    if (rec.method !== "notifications/cancelled") continue;
    const requestId = rec.params?.requestId;
    if (typeof requestId === "string" || typeof requestId === "number") {
      ids.push(requestId);
    }
  }
  return ids;
}

export function createSearchToolkitHttpApp(toolkit: SearchToolkit, options: HttpOptions) {
  let activeTokens = parseDistinctTokens(options.tokens);
  if (!activeTokens.length) throw new Error("At least one Search Toolkit HTTP token policy is required");
  if (options.trustProxy === true) {
    throw new Error(
      'trustProxy=true is unsafe because trusting all proxies allows X-Forwarded-For spoofing; '
      + 'specify a hop count (1-16), "loopback"/"linklocal"/"uniquelocal", or an explicit IP/CIDR list',
    );
  }
  if (activeTokens.some((policy) => policy.role === undefined && isOwnerPolicy(policy))) {
    console.warn("Warning: HTTP token policy grants implicit owner access. Set role explicitly.");
  }

  const host = options.host ?? "127.0.0.1";
  const normalizedAllowedHosts = options.allowedHosts
    ? options.allowedHosts.map((item) => item.trim().toLowerCase()).filter(Boolean)
    : undefined;
  const allowedOrigins = normalizeAllowedOrigins(options.allowedOrigins);
  const logger = new StructuredLogger(options.logLevel, options.logSink);
  const metrics = new HttpMetrics();

  const app = express();
  app.disable("x-powered-by");
  if (options.trustProxy !== undefined) {
    app.set("trust proxy", options.trustProxy);
  }

  const hasNonLoopbackBind = host === "0.0.0.0" || host === "::";
  const hasNonLoopbackAllowedHost = Boolean(normalizedAllowedHosts?.some((entry) => !isLoopbackHost(entry)));
  if (options.trustProxy === undefined && (hasNonLoopbackBind || hasNonLoopbackAllowedHost)) {
    console.warn(
      "Warning: Server is exposed on a non-loopback address or allowedHost without trustProxy configured. "
      + "Set SEARCH_TOOLKIT_HTTP_TRUST_PROXY (for example loopback or 1) when running behind a reverse proxy.",
    );
  }

  // Request ID + response status metrics / structured access log.
  app.use(requestIdMiddleware);
  app.use((request: Request, response: Response, next: NextFunction) => {
    const startedAt = Date.now();
    response.once("finish", () => {
      metrics.recordRequest(response.statusCode);
      logger.info("http.request", {
        requestId: response.locals.requestId,
        method: request.method,
        path: request.path,
        status: response.statusCode,
        durationMs: Date.now() - startedAt,
        principal: typeof response.locals.principalScope === "string" ? response.locals.principalScope : undefined,
      });
    });
    next();
  });

  // Host header DNS-rebinding protection (strict grammar + case-insensitive hostname match).
  if (normalizedAllowedHosts && normalizedAllowedHosts.length > 0) {
    app.use(hostHeaderValidationMiddleware(normalizedAllowedHosts));
  } else if (isLoopbackHost(host.toLowerCase())) {
    app.use(hostHeaderValidationMiddleware(["localhost", "127.0.0.1", "[::1]"]));
  } else if (hasNonLoopbackBind) {
    console.warn(
      `Warning: Server is binding to ${host} without DNS rebinding protection. `
      + "Consider setting SEARCH_TOOLKIT_HTTP_ALLOWED_HOSTS to restrict allowed hosts.",
    );
  }

  const sessions = new Map<string, Session>();
  const retiredSessions = new Set<Session>();
  const activeRequests = new Set<ActiveRequest>();
  const drainWaiters = new Set<() => void>();
  const requestContext = new AsyncLocalStorage<ActiveRequest>();
  const pendingInits = new Map<string, number>();
  const pendingClientInits = { count: 0 };

  const sessionTtlMs = boundedInteger(options.sessionTtlMs, 30 * 60_000, 1_000, 24 * 60 * 60_000);
  const maxTotalSessions = boundedInteger(options.maxTotalSessions, DEFAULT_MAX_TOTAL_SESSIONS, 1, 10_000);
  const authFailuresPerMinute = boundedInteger(options.authFailuresPerMinute, DEFAULT_AUTH_FAILURES_PER_MINUTE, 1, 10_000);
  const initsPerMinute = boundedInteger(options.initsPerMinute, DEFAULT_INITS_PER_MINUTE, 1, 10_000);
  const maxGlobalConcurrentCalls = boundedInteger(options.maxGlobalConcurrentCalls, DEFAULT_MAX_GLOBAL_CONCURRENT_CALLS, 1, 10_000);
  const requestTimeoutMs = boundedInteger(options.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, 100, 3_600_000);
  const defaultShutdownGraceMs = boundedInteger(options.shutdownGraceMs, 0, 0, 60_000);
  const stateless = options.stateless === true;
  const enableAdminRoutes = options.enableAdminRoutes !== false;

  const toolRateLimiter = new TwoWindowRateLimiter<string>(60_000);
  const httpRateLimiter = new TwoWindowRateLimiter<string>(60_000);
  const initRateLimiter = new TwoWindowRateLimiter<string>(60_000);
  const authFailureLimiter = new TwoWindowRateLimiter<string>(60_000, MAX_TRACKED_AUTH_IPS);
  const concurrencyBulkhead = new ConcurrencyBulkhead(maxGlobalConcurrentCalls);

  let currentToolkit = toolkit;
  let reloadEpoch = 0;
  let draining = false;
  let appClosed = false;
  let inFlightToolCalls = 0;
  const activeCalls = new WeakMap<SearchToolkit, number>();
  const retiredToolkits = new Map<SearchToolkit, number>();
  let reloadInFlight: Promise<{ tools: number; warnings: string[] }> | undefined;
  let trailingReload: typeof reloadInFlight;
  let closePromise: Promise<void> | undefined;

  const notifyDrainIfEmpty = (): void => {
    if (activeRequests.size === 0 && drainWaiters.size > 0) {
      for (const resolve of drainWaiters) resolve();
      drainWaiters.clear();
    }
  };

  const removeActiveRequest = (tracked: ActiveRequest, session?: Session): void => {
    activeRequests.delete(tracked);
    session?.activeRequests.delete(tracked);
    notifyDrainIfEmpty();
  };

  // The SDK closes a batch SSE stream only after it receives a response for every ID.
  // Claim each response synchronously, including errors sent by cancellation or shutdown.
  class TrackedTransport extends StreamableHTTPServerTransport {
    override send(...args: Parameters<StreamableHTTPServerTransport["send"]>): Promise<void> {
      const [message] = args;
      const tracked = requestContext.getStore();
      if (tracked?.transport === this && !("method" in message) && message.id != null
        && !tracked.pending.delete(message.id)) return Promise.resolve();
      return super.send(...args);
    }
  }

  const finishWithError = async (tracked: ActiveRequest, id: string | number, message: string): Promise<void> => {
    const transport = tracked.transport;
    if (!transport || !tracked.pending.has(id)) return;
    try {
      await requestContext.run(tracked, () => transport.send({ jsonrpc: "2.0", id, error: { code: -32_001, message } }));
    } catch (error) {
      if (!tracked.response.destroyed) logger.warn("http.response_failed", { error: cleanError(error) });
      if (!tracked.pending.size) transport.closeSSEStream(id);
    }
  };

  const handleTransport = (
    transport: StreamableHTTPServerTransport,
    request: Request,
    response: Response,
    tracked?: ActiveRequest,
  ): Promise<void> => {
    if (!tracked) return transport.handleRequest(request, response, request.body);
    tracked.transport = transport;
    let deadlineTimer: NodeJS.Timeout | undefined;
    if (request.method === "POST") {
      deadlineTimer = setTimeout(() => {
        if (tracked.controller.signal.aborted) return;
        tracked.controller.abort("HTTP request timed out");
        logger.warn("http.request_timeout", {
          requestId: response.locals.requestId,
          ids: [...tracked.pending.keys()],
          timeoutMs: requestTimeoutMs,
        });
        for (const id of tracked.pending.keys()) void finishWithError(tracked, id, "Request timed out");
        if (stateless) {
          void tracked.closeProtocol?.();
        }
      }, requestTimeoutMs);
      deadlineTimer.unref();
    }
    return requestContext
      .run(tracked, () => transport.handleRequest(request, response, request.body))
      .finally(() => {
        if (deadlineTimer) clearTimeout(deadlineTimer);
      });
  };

  const trackRequest = (request: Request, response: Response, session?: Session): ActiveRequest => {
    const messages: unknown[] = Array.isArray(request.body) ? request.body : [request.body];
    const ids = messages.flatMap((message) => {
      if (!message || typeof message !== "object" || !("id" in message) || !("method" in message)) return [];
      return typeof message.id === "string" || typeof message.id === "number" ? [message.id] : [];
    });
    const pending = new Map(ids.map((id) => [id, new AbortController()]));
    const tracked: ActiveRequest = { response, pending, controller: new AbortController() };
    if (response.closed || response.destroyed) {
      if (!response.writableEnded) tracked.controller.abort("HTTP client disconnected");
      return tracked;
    }
    activeRequests.add(tracked);
    session?.activeRequests.add(tracked);
    response.once("close", () => {
      removeActiveRequest(tracked, session);
      if (!response.writableEnded) tracked.controller.abort("HTTP client disconnected");
    });
    return tracked;
  };

  const cancelSessionRequest = (session: Session | undefined, requestId: string | number): void => {
    if (!session) return;
    for (const tracked of session.activeRequests) {
      const controller = tracked.pending.get(requestId);
      if (!controller) continue;
      controller.abort("MCP request cancelled");
      void finishWithError(tracked, requestId, "MCP request cancelled");
      return;
    }
  };

  const acquireToolkitInstance = (tk: SearchToolkit): SearchToolkit => {
    activeCalls.set(tk, (activeCalls.get(tk) ?? 0) + 1);
    return tk;
  };

  const acquireToolkit = (): SearchToolkit => acquireToolkitInstance(currentToolkit);

  const releaseToolkit = (tk: SearchToolkit): void => {
    const remaining = Math.max(0, (activeCalls.get(tk) ?? 1) - 1);
    activeCalls.set(tk, remaining);
    if (remaining === 0 && retiredToolkits.delete(tk)) {
      void tk.close().catch(() => undefined);
    }
  };

  const sweepRetiredToolkits = (forceCap = false): void => {
    const now = Date.now();
    const maxAgeMs = requestTimeoutMs + 60_000;
    for (const [tk, retiredAt] of retiredToolkits) {
      if ((activeCalls.get(tk) ?? 0) === 0 || now - retiredAt > maxAgeMs) {
        retiredToolkits.delete(tk);
        void tk.close().catch(() => undefined);
      }
    }
    if (forceCap && retiredToolkits.size > MAX_RETIRED_TOOLKITS) {
      const sorted = Array.from(retiredToolkits.entries()).sort(([, a], [, b]) => a - b);
      while (retiredToolkits.size > MAX_RETIRED_TOOLKITS && sorted.length > 0) {
        const [oldest] = sorted.shift()!;
        retiredToolkits.delete(oldest);
        logger.warn("http.retired_toolkit_evicted", { maxRetiredToolkits: MAX_RETIRED_TOOLKITS });
        void oldest.close().catch(() => undefined);
      }
    }
  };

  const retireToolkit = (previous: SearchToolkit): void => {
    if ((activeCalls.get(previous) ?? 0) === 0) {
      void previous.close().catch(() => undefined);
      return;
    }
    // Keep in-flight calls working across reload, bounded by MAX_RETIRED_TOOLKITS and age sweep.
    retiredToolkits.set(previous, Date.now());
    sweepRetiredToolkits(true);
  };

  const closeSession = (session: Session): Promise<void> => {
    session.closePromise ??= (async () => {
      await session.transport.close().catch(() => undefined);
      await session.server.close().catch(() => undefined);
      retiredSessions.delete(session);
    })();
    return session.closePromise;
  };

  const drainAndCloseSession = (session: Session): Promise<void> => {
    session.retired = true;
    if (session.inFlight <= 0) {
      return closeSession(session);
    }
    retiredSessions.add(session);
    return Promise.resolve();
  };

  const finishSessionActivity = (session: Session): void => {
    session.inFlight = Math.max(0, session.inFlight - 1);
    session.lastSeenAt = Date.now();
    if (session.retired && session.inFlight === 0) {
      void closeSession(session);
    }
  };

  const evictLruIdleSessionForToken = (tokenHash: string): boolean => {
    let victimId: string | undefined;
    let victimSession: Session | undefined;
    for (const [id, session] of sessions) {
      if (session.tokenHash !== tokenHash || session.inFlight > 0 || session.retired) continue;
      if (!victimSession || session.lastSeenAt < victimSession.lastSeenAt) {
        victimId = id;
        victimSession = session;
      }
    }
    if (!victimId || !victimSession) return false;
    sessions.delete(victimId);
    void closeSession(victimSession);
    return true;
  };

  const tokenConcurrencyLimit = (policy: ParsedTokenPolicy): number =>
    policy.maxConcurrentCalls ?? (isOwnerPolicy(policy) ? DEFAULT_OWNER_MAX_CONCURRENT_CALLS : DEFAULT_CLIENT_MAX_CONCURRENT_CALLS);

  const protocolOptionsFor = (
    policy: ParsedTokenPolicy,
    activeTk: SearchToolkit,
    extra: {
      listChanged?: boolean;
      includeInstructions?: boolean;
      onCallStart?: () => void;
      onCallEnd?: () => void;
      onRequestCancelled?: (requestId: string | number) => void;
    } = {},
  ) => {
    const owner = isOwnerPolicy(policy);
    return {
      ...extra,
      requestSignal: (id: string | number) => {
        const tracked = requestContext.getStore();
        const signal = tracked?.pending.get(id)?.signal;
        return tracked && signal ? AbortSignal.any([tracked.controller.signal, signal]) : tracked?.controller.signal;
      },
      maxToolInputElements: MAX_HTTP_TOOL_INPUT_ELEMENTS,
      isOwner: owner,
      principalScope: policy.principalScope,
      policyDigest: policy.policyDigest,
      policyCacheKey: policy.policyDigest,
      ...(policy.profile ? { profile: policy.profile } : {}),
      ...(policy.routingPreset ? { routingPreset: policy.routingPreset } : {}),
      ...(policy.tools || !owner
        ? {
          allowTool: (tool: { name: string }) => {
            if (!owner && (tool.name === "search_rotation_probe" || tool.name.endsWith("_credit_usage"))) return false;
            return !policy.tools || policy.tools.has(tool.name);
          },
        }
        : {}),
      ...(policy.allowedArgumentValues || policy.allowedToolArguments
        ? {
          assertEffectiveArguments: (toolName: string, arguments_: Record<string, unknown>) => {
            const schema = (activeTk.getTool(toolName, "full") ?? activeTk.getTool(toolName, "lean"))?.inputSchema;
            const guardOptions = schema ? { schema } : undefined;
            if (policy.allowedArgumentValues) {
              enforceArgumentValues(toolName, arguments_, policy.allowedArgumentValues, guardOptions);
            }
            if (policy.allowedToolArguments) {
              enforceScopedArgumentValues(toolName, arguments_, policy.allowedToolArguments, guardOptions);
            }
          },
        }
        : {}),
      acquireCallPermit: () => {
        const limit = tokenConcurrencyLimit(policy);
        const acquired = concurrencyBulkhead.tryAcquire(policy.hashHex, limit, policy.role === "owner");
        if (!acquired.ok) {
          metrics.recordRateLimit("concurrency");
          const message = acquired.scope === "token"
            ? `Concurrency limit exceeded for this token (max ${acquired.limit} concurrent calls)`
            : `Server concurrency limit exceeded (max ${acquired.limit} concurrent calls)`;
          throw new HttpError(message, 429, 1_000);
        }
        return acquired.release;
      },
      onCallStart: () => {
        inFlightToolCalls += 1;
        extra.onCallStart?.();
      },
      onCallEnd: () => {
        inFlightToolCalls = Math.max(0, inFlightToolCalls - 1);
        extra.onCallEnd?.();
      },
      onCallFinish: ({ toolName, durationMs, isError }: { toolName: string; durationMs: number; isError: boolean }) => {
        metrics.recordToolCall(toolName, durationMs, isError);
      },
      ...(policy.tools || policy.requestsPerMinute
        ? {
          beforeCall: (toolName: string, arguments_: Record<string, unknown>) => {
            if (policy.requestsPerMinute) {
              const retrySec = toolRateLimiter.check(policy.hashHex, policy.requestsPerMinute);
              if (retrySec !== undefined) {
                metrics.recordRateLimit("tool");
                throw new HttpError(
                  `Rate limit exceeded for this token (${policy.requestsPerMinute} tool calls per minute; retry in ${retrySec}s)`,
                  429,
                  retrySec * 1_000,
                );
              }
            }
            if (toolName === "provider_call") {
              const target = typeof arguments_.name === "string" ? arguments_.name : "";
              if (policy.tools && !policy.tools.has(target)) {
                throw new Error(`Tool ${target || "(missing)"} is not available for this token`);
              }
            }
            if (toolName === "provider_tools" && policy.tools && typeof arguments_.provider === "string"
              && activeTk.isDiscoveryPending(arguments_.provider)
              && ![...policy.tools].some((name) => name.startsWith(`${arguments_.provider}_`))) {
              throw new Error("Provider is not available for this token");
            }
            if (toolName === "search_rotation_probe" && policy.tools && typeof arguments_.tool === "string" && !policy.tools.has(arguments_.tool)) {
              throw new Error(`Tool ${arguments_.tool} is not available for this token`);
            }
          },
        }
        : {}),
    };
  };

  /**
   * Verify Bearer SHA-256 token in constant time FIRST so valid tokens are never locked out
   * by an attacker exhausting the IP failure bucket on a shared proxy/NAT gateway.
   */
  const authenticateRequest = (request: Request, response: Response): ParsedTokenPolicy | undefined => {
    const policy = authenticateBearer(request.get("authorization"), activeTokens);
    if (policy) {
      response.locals.principalScope = policy.principalScope;
      return policy;
    }
    const ip = request.ip || request.socket.remoteAddress || "unknown";
    const blockedRetry = authFailureLimiter.check(ip, authFailuresPerMinute, false);
    if (blockedRetry !== undefined) {
      metrics.recordRateLimit("auth");
      response.set("Retry-After", String(blockedRetry));
      response.status(429).json(protocolError(-32_000, `Too many failed authentication attempts; retry in ${blockedRetry}s`));
      return undefined;
    }
    authFailureLimiter.record(ip);
    metrics.recordAuthFailure();
    response.set("WWW-Authenticate", "Bearer");
    response.status(401).json(protocolError(-32_001, "Unauthorized"));
    return undefined;
  };

  const checkHttpRequestRateLimit = (policy: ParsedTokenPolicy, response: Response): boolean => {
    const configured = policy.httpRequestsPerMinute
      ?? (stateless
        ? options.statelessRequestsPerMinute ?? (isOwnerPolicy(policy) ? DEFAULT_OWNER_STATELESS_HTTP_RPM : DEFAULT_CLIENT_STATELESS_HTTP_RPM)
        : undefined);
    if (configured === undefined) return true;
    const retrySec = httpRateLimiter.check(policy.hashHex, configured);
    if (retrySec !== undefined) {
      metrics.recordRateLimit("http");
      response.set("Retry-After", String(retrySec));
      response.status(429).json(protocolError(-32_000, `Too many HTTP requests for this token; retry in ${retrySec}s`));
      return false;
    }
    return true;
  };

  const liveGauges = () => ({
    mode: (stateless ? "stateless" : "stateful") as "stateless" | "stateful",
    draining,
    closed: appClosed,
    toolsCount: currentToolkit.listTools().length,
    reloadEpoch,
    activeSessions: sessions.size,
    retiredSessions: retiredSessions.size,
    activeRequests: activeRequests.size,
    inFlightToolCalls,
    globalConcurrentCalls: concurrencyBulkhead.activeGlobal,
    retiredToolkits: retiredToolkits.size,
  });

  const jsonBodyParser = express.json({ limit: MAX_HTTP_REQUEST_BYTES });

  app.get("/healthz", (_request: Request, response: Response) => {
    response.set("Cache-Control", "no-store");
    response.json({ ok: true, mode: stateless ? "stateless" : "stateful" });
  });

  app.get("/readyz", (_request: Request, response: Response) => {
    response.set("Cache-Control", "no-store");
    const toolsCount = currentToolkit.listTools().length;
    if (appClosed || draining || toolsCount <= 0 || currentToolkit.providerAvailability === "unavailable") {
      const reason = appClosed ? "closed" : draining ? "draining" : toolsCount <= 0 ? "no_tools" : "no_provider_tools";
      response.status(503).json({ ok: false, ready: false, reason });
      return;
    }
    response.json({
      ok: true,
      ready: true,
      mode: stateless ? "stateless" : "stateful",
      tools: toolsCount,
      reloadEpoch,
    });
  });

  app.all("/metrics", (request: Request, response: Response) => {
    if (!handleOriginAndCors(request, response, allowedOrigins, "GET, OPTIONS")) return;
    if (request.method !== "GET") {
      response.set("Allow", "GET");
      response.status(405).json(protocolError(-32_000, "Method Not Allowed"));
      return;
    }
    const policy = authenticateRequest(request, response);
    if (!policy) return;
    if (!isOwnerPolicy(policy)) {
      response.status(403).json(protocolError(-32_001, "Owner token required"));
      return;
    }
    response.set("Cache-Control", "no-store");
    const gauges = liveGauges();
    const formatQuery = typeof request.query.format === "string" ? request.query.format.toLowerCase() : "";
    const accept = request.get("accept") ?? "";
    if (formatQuery === "prometheus" || (accept.includes("text/plain") && !accept.includes("application/json"))) {
      response.type("text/plain; version=0.0.4; charset=utf-8").send(metrics.toPrometheus(gauges));
      return;
    }
    response.json(metrics.snapshot(gauges));
  });

  let runCoalescedReload: (() => Promise<{ tools: number; warnings: string[] }>) | undefined;
  if (options.onReload) {
    const reloadHandler = options.onReload;
    const reloadTokensHandler = options.onReloadTokens;
    const reload = async () => {
      if (appClosed || draining) throw new Error("Server is shutting down");
      const nextTokens = reloadTokensHandler ? parseDistinctTokens(await reloadTokensHandler()) : undefined;
      if (nextTokens?.length === 0) throw new Error("At least one Search Toolkit HTTP token policy is required");
      const nextToolkit = await reloadHandler();
      if (appClosed || draining) {
        if (nextToolkit !== currentToolkit) await nextToolkit.close().catch(() => undefined);
        throw new Error("Server is shutting down");
      }
      const previous = currentToolkit;
      const availability = nextToolkit.providerAvailability;
      if (previous.providerAvailability === "ready" && availability !== "ready" && availability !== "pending") {
        await nextToolkit.close();
        throw new Error("Reload refused because no provider tools are available");
      }
      if (nextTokens) activeTokens = nextTokens;
      currentToolkit = nextToolkit;
      reloadEpoch += 1;
      const oldSessions = Array.from(sessions.values());
      sessions.clear();
      await Promise.allSettled(oldSessions.map(drainAndCloseSession));
      if (previous !== nextToolkit) retireToolkit(previous);
      metrics.recordReload(true);
      logger.info("http.reload", {
        reloadEpoch,
        tools: currentToolkit.listTools().length,
        warnings: currentToolkit.warnings.length,
      });
      return { tools: currentToolkit.listTools().length, warnings: [...currentToolkit.warnings] };
    };
    const startReload = () => {
      reloadInFlight = reload()
        .catch((error) => {
          metrics.recordReload(false);
          logger.error("http.reload_failed", { error: cleanError(error) });
          throw error;
        })
        .finally(() => { reloadInFlight = undefined; });
      return reloadInFlight;
    };
    runCoalescedReload = () => {
      // Requests that overlap the same run share one follow-up generation.
      return reloadInFlight
        ? trailingReload ??= reloadInFlight.then(() => undefined, () => undefined).then(() => {
          trailingReload = undefined;
          return startReload();
        })
        : startReload();
    };

    if (enableAdminRoutes) {
      app.all("/admin/reload", async (request: Request, response: Response) => {
        if (!handleOriginAndCors(request, response, allowedOrigins, "POST, OPTIONS")) return;
        if (request.method !== "POST") {
          response.set("Allow", "POST");
          response.status(405).json(protocolError(-32_000, "Method Not Allowed"));
          return;
        }
        const policy = authenticateRequest(request, response);
        if (!policy) return;
        if (!isOwnerPolicy(policy)) {
          response.status(403).json(protocolError(-32_001, "Owner token required"));
          return;
        }
        try {
          const summary = await runCoalescedReload!();
          response.json({ ok: true, ...summary });
        } catch (error) {
          response.status(500).json({ ok: false, error: redact(error instanceof Error ? error.message : String(error)) });
        }
      });
    }
  }

  if (options.onShutdown && enableAdminRoutes) {
    const shutdownHandler = options.onShutdown;
    app.all("/admin/shutdown", (request: Request, response: Response) => {
      if (!handleOriginAndCors(request, response, allowedOrigins, "POST, OPTIONS")) return;
      if (request.method !== "POST") {
        response.set("Allow", "POST");
        response.status(405).json(protocolError(-32_000, "Method Not Allowed"));
        return;
      }
      const policy = authenticateRequest(request, response);
      if (!policy) return;
      if (!isOwnerPolicy(policy)) {
        response.status(403).json(protocolError(-32_001, "Owner token required"));
        return;
      }
      response.json({ ok: true });
      setTimeout(() => { void shutdownHandler().catch(() => undefined); }, 50).unref();
    });
  }

  // Enforce Origin/CORS and Bearer auth BEFORE parsing the JSON body so unauthenticated
  // clients cannot trigger JSON parsing CPU work, and MAX_HTTP_REQUEST_BYTES is enforced directly.
  app.all("/mcp", (request: Request, response: Response, next: NextFunction) => {
    const allowedMethods = stateless ? "POST, DELETE, OPTIONS" : "GET, POST, DELETE, OPTIONS";
    if (!handleOriginAndCors(request, response, allowedOrigins, allowedMethods)) return;
    if (draining || appClosed) {
      response.set("Retry-After", "5");
      response.status(503).json(protocolError(-32_001, "Server is shutting down"));
      return;
    }
    const policy = authenticateRequest(request, response);
    if (!policy) return;
    if (!checkHttpRequestRateLimit(policy, response)) return;
    response.locals.tokenPolicy = policy;
    response.locals.tokenEpoch = reloadEpoch;
    if (request.method === "POST") {
      jsonBodyParser(request, response, next);
      return;
    }
    next();
  }, async (request: Request, response: Response) => {
    if (draining || appClosed) {
      response.set("Retry-After", "5");
      response.status(503).json(protocolError(-32_001, "Server is shutting down"));
      return;
    }
    // A reload can replace token policies while the JSON body is still arriving.
    const policy = response.locals.tokenEpoch === reloadEpoch
      ? response.locals.tokenPolicy as ParsedTokenPolicy
      : authenticateRequest(request, response);
    if (!policy) return;

    if (stateless) {
      if (request.method === "GET") {
        response.set("Allow", "POST, DELETE");
        response.status(405).json(protocolError(-32_000, "Method Not Allowed"));
        return;
      }
      if (request.method === "DELETE") {
        response.status(200).json({ ok: true });
        return;
      }
      if (request.method !== "POST") {
        response.set("Allow", "POST, DELETE");
        response.status(405).json(protocolError(-32_000, "Method Not Allowed"));
        return;
      }
      const tracked = trackRequest(request, response);
      const active = acquireToolkit();
      const server = createProtocolServer(active, protocolOptionsFor(policy, active, {
        listChanged: false,
        includeInstructions: isInitializeRequest(request.body),
        onCallStart: () => { acquireToolkitInstance(active); },
        onCallEnd: () => { releaseToolkit(active); },
      }));
      const transport = new TrackedTransport({
        maxRequestBodySize: MAX_HTTP_REQUEST_BYTES,
      });
      let statelessClosePromise: Promise<void> | undefined;
      const closeProtocol = (): Promise<void> => statelessClosePromise ??= (async () => {
        await transport.close().catch(() => undefined);
        await server.close().catch(() => undefined);
      })();
      tracked.closeProtocol = closeProtocol;
      const onClose = (): void => { void closeProtocol(); };
      response.once("close", onClose);
      try {
        await server.connect(transport);
        await handleTransport(transport, request, response, tracked);
      } catch (error) {
        logger.error("http.stateless_request_failed", { requestId: response.locals.requestId, error: cleanError(error) });
        if (!response.headersSent) response.status(500).json(protocolError(-32_603, "Internal server error"));
      } finally {
        removeActiveRequest(tracked);
        response.off("close", onClose);
        await closeProtocol();
        releaseToolkit(active);
      }
      return;
    }

    const sessionId = request.get("mcp-session-id");
    const existing = sessionId ? sessions.get(sessionId) : undefined;
    if (existing) {
      if (existing.tokenHash !== policy.hashHex) {
        // Uniform 404 prevents cross-token session existence probing.
        response.status(404).json(protocolError(-32_001, "Session not found"));
        return;
      }
      // Passive standalone GET SSE streams stay open while idle and must not block TTL eviction or toolkit retirement.
      const isPassiveStream = request.method === "GET";
      const tracked = request.method === "POST" ? trackRequest(request, response, existing) : undefined;
      const cancelledIds = request.method === "POST" ? extractCancelledRequestIds(request.body) : [];
      existing.lastSeenAt = Date.now();
      if (!isPassiveStream) {
        existing.inFlight += 1;
        acquireToolkitInstance(existing.toolkit);
      }
      try {
        await handleTransport(existing.transport, request, response, tracked);
        if (cancelledIds.length > 0) {
          // Allow Protocol._onnotification microtask to abort the request controller before closing its SSE stream.
          await new Promise<void>((resolve) => setImmediate(resolve));
          for (const cancelledId of cancelledIds) {
            cancelSessionRequest(existing, cancelledId);
          }
        }
      } catch (error) {
        logger.error("http.session_request_failed", { requestId: response.locals.requestId, error: cleanError(error) });
        if (!response.headersSent) response.status(500).json(protocolError(-32_603, "Internal server error"));
      } finally {
        if (tracked) removeActiveRequest(tracked, existing);
        if (!isPassiveStream) {
          finishSessionActivity(existing);
          releaseToolkit(existing.toolkit);
        }
      }
      return;
    }
    if (sessionId) {
      response.status(404).json(protocolError(-32_001, "Session not found"));
      return;
    }
    if (request.method !== "POST" || !isInitializeRequest(request.body)) {
      response.status(400).json(protocolError(-32_600, "An initialize request is required"));
      return;
    }

    const tokenHash = policy.hashHex;
    const owner = isOwnerPolicy(policy);
    const initRetrySec = initRateLimiter.check(tokenHash, initsPerMinute);
    if (initRetrySec !== undefined) {
      metrics.recordRateLimit("init");
      response.set("Retry-After", String(initRetrySec));
      response.status(429).json(protocolError(-32_000, `Too many session initializations; retry in ${initRetrySec}s`));
      return;
    }

    // Per-token session cap: evict LRU idle (inFlight === 0) sessions owned by this token before returning 429.
    if (policy.maxSessions !== undefined) {
      const countForToken = () => {
        let count = pendingInits.get(tokenHash) ?? 0;
        for (const session of sessions.values()) {
          if (session.tokenHash === tokenHash) count += 1;
        }
        return count;
      };
      while (countForToken() >= policy.maxSessions) {
        if (!evictLruIdleSessionForToken(tokenHash)) {
          metrics.recordRateLimit("sessions");
          response.status(429).json(protocolError(-32_000, "Too many active sessions for this token"));
          return;
        }
      }
    }

    // Reserve dedicated session headroom for owner tokens so clients cannot starve owners.
    const hasOwnerPolicies = activeTokens.some(isOwnerPolicy);
    const ownerReserved = hasOwnerPolicies && maxTotalSessions >= 2
      ? Math.min(16, Math.max(1, Math.floor(maxTotalSessions / 8)))
      : 0;
    const clientGlobalCap = Math.max(1, maxTotalSessions - ownerReserved);
    const totalPendingCount = () => {
      let total = 0;
      for (const count of pendingInits.values()) total += count;
      return total;
    };
    const countClientSessions = () => {
      let count = pendingClientInits.count;
      for (const session of sessions.values()) {
        if (!session.isOwner) count += 1;
      }
      return count;
    };
    if (!owner && countClientSessions() >= clientGlobalCap) {
      metrics.recordRateLimit("sessions");
      response.status(429).json(protocolError(-32_000, "Too many active sessions on this server"));
      return;
    }
    if (sessions.size + totalPendingCount() >= maxTotalSessions) {
      if (!owner || !evictLruIdleSessionForToken(tokenHash)) {
        metrics.recordRateLimit("sessions");
        response.status(429).json(protocolError(-32_000, "Too many active sessions on this server"));
        return;
      }
    }

    pendingInits.set(tokenHash, (pendingInits.get(tokenHash) ?? 0) + 1);
    if (!owner) pendingClientInits.count += 1;
    const initEpoch = reloadEpoch;
    const active = acquireToolkit();
    let registeredSession: Session | undefined;
    const server = createProtocolServer(active, protocolOptionsFor(policy, active, {
      onCallStart: () => {
        acquireToolkitInstance(active);
        if (registeredSession) {
          registeredSession.inFlight += 1;
          registeredSession.lastSeenAt = Date.now();
        }
      },
      onCallEnd: () => {
        if (registeredSession) {
          finishSessionActivity(registeredSession);
        }
        releaseToolkit(active);
      },
      onRequestCancelled: (requestId) => {
        cancelSessionRequest(registeredSession, requestId);
      },
    }));
    const transport = new TrackedTransport({
      maxRequestBodySize: MAX_HTTP_REQUEST_BYTES,
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (id) => {
        if (appClosed || draining || initEpoch !== reloadEpoch) {
          void transport.close().catch(() => undefined);
          void server.close().catch(() => undefined);
          return;
        }
        registeredSession = {
          tokenHash,
          isOwner: owner,
          toolkit: active,
          transport,
          server,
          lastSeenAt: Date.now(),
          inFlight: 1,
          activeRequests: new Set(),
        };
        sessions.set(id, registeredSession);
      },
    });
    transport.onclose = () => {
      const id = transport.sessionId;
      if (id) sessions.delete(id);
    };
    const tracked = trackRequest(request, response);
    let closePending: Promise<void> | undefined;
    tracked.closeProtocol = () => {
      if (registeredSession) return closeSession(registeredSession);
      return closePending ??= server.close().catch(() => undefined);
    };
    try {
      await server.connect(transport);
      await handleTransport(transport, request, response, tracked);
      const deliveryFailed = !transport.sessionId
        || appClosed
        || draining
        || initEpoch !== reloadEpoch
        || tracked.controller.signal.aborted
        || !response.writableEnded
        || response.destroyed;
      if (deliveryFailed) {
        if (registeredSession) {
          if (transport.sessionId) sessions.delete(transport.sessionId);
          await closeSession(registeredSession);
        } else {
          await transport.close().catch(() => undefined);
          await server.close().catch(() => undefined);
        }
      } else if (registeredSession && !response.writableFinished) {
        // Guard against the socket dropping before the queued initialize response finishes flushing.
        const sessionRef = registeredSession;
        const sid = transport.sessionId;
        const onDropBeforeFinish = (): void => {
          if (!response.writableFinished) {
            if (sid) sessions.delete(sid);
            void closeSession(sessionRef);
          }
        };
        response.once("close", onDropBeforeFinish);
        response.once("finish", () => { response.off("close", onDropBeforeFinish); });
      }
    } catch (error) {
      logger.error("http.initialize_failed", { requestId: response.locals.requestId, error: cleanError(error) });
      if (registeredSession) {
        if (transport.sessionId) sessions.delete(transport.sessionId);
        await closeSession(registeredSession);
      } else {
        await transport.close().catch(() => undefined);
        await server.close().catch(() => undefined);
      }
      if (!response.headersSent) response.status(500).json(protocolError(-32_603, "Internal server error"));
    } finally {
      removeActiveRequest(tracked, registeredSession);
      if (registeredSession) {
        finishSessionActivity(registeredSession);
      }
      const remaining = (pendingInits.get(tokenHash) ?? 1) - 1;
      if (remaining > 0) pendingInits.set(tokenHash, remaining);
      else pendingInits.delete(tokenHash);
      if (!owner) pendingClientInits.count = Math.max(0, pendingClientInits.count - 1);
      releaseToolkit(active);
    }
  });

  app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
    if (response.headersSent) return;
    const status = typeof (error as { status?: unknown })?.status === "number"
      ? (error as { status: number }).status
      : typeof (error as { statusCode?: unknown })?.statusCode === "number"
        ? (error as { statusCode: number }).statusCode
        : 500;
    if (status === 413) {
      response.status(413).json(protocolError(-32_600, "Request body exceeds limit"));
      return;
    }
    if (status >= 400 && status < 500) {
      response.status(status).json(protocolError(-32_700, "Invalid request body"));
      return;
    }
    response.status(500).json(protocolError(-32_603, "Internal server error"));
  });

  const maintenanceIntervalMs = Math.min(sessionTtlMs, 60_000);
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    if (!stateless) {
      const cutoff = now - sessionTtlMs;
      for (const [id, session] of sessions) {
        if (session.inFlight === 0 && session.lastSeenAt < cutoff) {
          sessions.delete(id);
          void closeSession(session);
        }
      }
    }
    toolRateLimiter.prune(now);
    httpRateLimiter.prune(now);
    initRateLimiter.prune(now);
    authFailureLimiter.prune(now);
    sweepRetiredToolkits(false);
  }, maintenanceIntervalMs);
  cleanupTimer.unref();

  const beginDrain = (): void => {
    if (draining) return;
    draining = true;
    logger.info("http.drain_started", { activeRequests: activeRequests.size, activeSessions: sessions.size });
  };

  const waitForActiveRequestsToDrain = (graceMs: number): Promise<void> => {
    if (graceMs <= 0 || activeRequests.size === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const onDrained = () => {
        clearTimeout(timer);
        drainWaiters.delete(onDrained);
        resolve();
      };
      const timer = setTimeout(() => {
        drainWaiters.delete(onDrained);
        resolve();
      }, graceMs);
      timer.unref();
      drainWaiters.add(onDrained);
    });
  };

  return {
    app,
    currentToolkit: () => currentToolkit,
    ...(runCoalescedReload ? { reload: runCoalescedReload } : {}),
    beginDrain,
    close: (closeOpts?: { graceMs?: number }) => closePromise ??= (async () => {
      beginDrain();
      reloadEpoch += 1;
      clearInterval(cleanupTimer);

      const graceMs = boundedInteger(closeOpts?.graceMs, defaultShutdownGraceMs, 0, 60_000);
      await waitForActiveRequestsToDrain(graceMs);

      appClosed = true;
      const requests = Array.from(activeRequests);
      await Promise.allSettled(requests.map(async (tracked) => {
        const { controller, pending, response, transport } = tracked;
        controller.abort("Server is shutting down");
        if (response.writableEnded || response.destroyed) return;
        const error = protocolError(-32_001, "Server is shutting down");
        if (!response.headersSent) {
          response.status(503).json({ ...error, id: pending.keys().next().value ?? null });
          return;
        }
        // Always terminate streaming responses via the MCP transport (never raw response.end()
        // bypassing Hono's stream adapter, which can trigger ERR_STREAM_WRITE_AFTER_END).
        if (transport) {
          transport.onerror = () => undefined;
          for (const id of pending.keys()) await finishWithError(tracked, id, "Server is shutting down");
          await transport.close().catch(() => undefined);
        }
      }));

      const activeSessionsList = Array.from(sessions.values());
      sessions.clear();
      const drainingSessions = Array.from(retiredSessions);
      retiredSessions.clear();
      await Promise.allSettled([
        ...[...activeSessionsList, ...drainingSessions].map(closeSession),
        ...requests.map((request) => request.closeProtocol?.()),
        reloadInFlight,
        trailingReload,
      ]);
      const retired = Array.from(retiredToolkits.keys());
      retiredToolkits.clear();
      await Promise.allSettled(retired.map((tk) => tk.close()));
    })(),
  };
}
