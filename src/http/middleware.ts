import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type { NextFunction, Request, Response } from "express";
import { normalizeAllowedHostname } from "../http-settings.js";

const STRICT_HOST_HEADER_RE = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/i;
const VALID_REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const EXPOSED_CORS_HEADERS = "MCP-Session-Id, Retry-After, X-Request-Id";
const ALLOWED_CORS_HEADERS = "Authorization, Content-Type, Accept, MCP-Session-Id, MCP-Protocol-Version, Last-Event-ID, X-Request-Id";

export function protocolError(code: number, message: string) {
  return { jsonrpc: "2.0", error: { code, message }, id: null };
}

/** Validate and normalize startup `allowedOrigins` using canonical `new URL(origin).origin`. */
export function normalizeAllowedOrigins(origins: readonly string[] | undefined): Set<string> {
  const result = new Set<string>();
  for (const raw of origins ?? []) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`Invalid allowedOrigin "${raw}": expected an absolute http(s) origin`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Invalid allowedOrigin "${raw}": only http and https origins are allowed`);
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== "/") {
      throw new Error(`Invalid allowedOrigin "${raw}": must be a bare origin without credentials, path, query, or hash`);
    }
    if (parsed.origin === "null") {
      throw new Error(`Invalid allowedOrigin "${raw}"`);
    }
    result.add(parsed.origin);
  }
  return result;
}

/** Generate or forward a sanitized `X-Request-Id` on every HTTP request/response. */
export function requestIdMiddleware(request: Request, response: Response, next: NextFunction): void {
  const incoming = request.get("x-request-id")?.trim();
  const requestId = incoming && VALID_REQUEST_ID_RE.test(incoming) ? incoming : randomUUID();
  response.locals.requestId = requestId;
  response.set("X-Request-Id", requestId);
  next();
}

function hasDuplicateHostHeader(request: Request): boolean {
  const rawHeaders = request.rawHeaders;
  if (!Array.isArray(rawHeaders)) return false;
  let count = 0;
  for (let index = 0; index < rawHeaders.length; index += 2) {
    if (rawHeaders[index]?.toLowerCase() === "host") {
      count += 1;
      if (count > 1) return true;
    }
  }
  return false;
}

function parseStrictHostHeader(hostHeader: string): string | undefined {
  const match = STRICT_HOST_HEADER_RE.exec(hostHeader);
  if (!match?.[1]) return undefined;
  const hostPart = match[1].toLowerCase();
  const portRaw = match[2];
  if (portRaw !== undefined) {
    const port = Number(portRaw);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined;
  }
  if (hostPart.startsWith("[")) {
    const bare = hostPart.slice(1, -1);
    if (isIP(bare) !== 6) return undefined;
    return hostPart;
  }
  if (hostPart.startsWith(".") || hostPart.endsWith(".") || hostPart.includes("..")) return undefined;
  return hostPart;
}

/**
 * DNS-rebinding Host header protection using a strict grammar regex, duplicate-header check,
 * and fixed error replies that never echo untrusted input.
 */
export function hostHeaderValidationMiddleware(allowedHostnames: readonly string[]) {
  const allowed = new Set(allowedHostnames.map(normalizeAllowedHostname));
  return (request: Request, response: Response, next: NextFunction): void => {
    if (hasDuplicateHostHeader(request)) {
      response.status(403).json(protocolError(-32_000, "Invalid Host header"));
      return;
    }
    const hostHeader = request.headers.host;
    if (!hostHeader) {
      response.status(403).json(protocolError(-32_000, "Missing Host header"));
      return;
    }
    const hostname = parseStrictHostHeader(hostHeader);
    if (!hostname || !allowed.has(hostname)) {
      response.status(403).json(protocolError(-32_000, "Invalid Host header"));
      return;
    }
    next();
  };
}

export function handleOriginAndCors(
  request: Request,
  response: Response,
  allowedOrigins: ReadonlySet<string>,
  allowedMethods: string,
): boolean {
  const origin = request.get("origin");
  if (origin) {
    if (!allowedOrigins.has(origin)) {
      response.status(403).json(protocolError(-32_000, "Origin is not allowed"));
      return false;
    }
    response.set("Access-Control-Allow-Origin", origin);
    response.set("Vary", "Origin");
    response.set("Access-Control-Expose-Headers", EXPOSED_CORS_HEADERS);
    if (request.method === "OPTIONS") {
      response.set("Access-Control-Allow-Methods", allowedMethods);
      response.set("Access-Control-Allow-Headers", ALLOWED_CORS_HEADERS);
      response.set("Access-Control-Max-Age", "600");
      response.status(204).end();
      return false;
    }
  } else if (request.method === "OPTIONS") {
    response.set("Allow", allowedMethods);
    response.status(405).json(protocolError(-32_000, "Method Not Allowed"));
    return false;
  }
  return true;
}
