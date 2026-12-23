import assert from "node:assert/strict";
import test from "node:test";
import {
  abortError, classifyFailure, HttpError, InvalidRequestError, isAbortError, isConnectionFailure, isPageFailure, isPlanLimit,
  isQuotaExhausted, keyFaultStatusFromToolText, parseRetryAfter, shouldFailoverProvider, shouldRetryWithNextKey,
  MonidError, statusFromError, TargetPageError, ToolResultError,
} from "../src/errors.js";

test("request-shape errors do not rotate through good keys", () => {
  const status = statusFromError(new Error("validation error: Unexpected keyword argument limit"));
  assert.equal(status, 422);
  assert.equal(shouldRetryWithNextKey(status), false);
});

test("rate limits and server errors may retry another key", () => {
  assert.equal(shouldRetryWithNextKey(429), true);
  assert.equal(shouldRetryWithNextKey(503), true);
});

test("explicit HTTP status outranks request-error wording", () => {
  assert.equal(statusFromError(new Error("HTTP 500: invalid parameter in gateway")), 500);
  assert.equal(statusFromError(new Error("validation error: invalid parameter")), 422);
});

test("provider failover recognizes availability failures without hiding code or policy errors", () => {
  for (const error of [
    new HttpError("HTTP 401: unauthorized", 401),
    new HttpError("HTTP 402: balance unavailable", 402),
    new HttpError("HTTP 403: API key permission denied", 403),
    new HttpError("HTTP 503: unavailable", 503),
    new Error("exa upstream tool error: Rate limit exceeded, please retry"),
    new Error("tavily upstream tool error: Service temporarily unavailable"),
    new Error("parallel has no healthy key slots available"),
    new ToolResultError("Error fetching URL(s): CRAWL_NOT_FOUND", []),
  ]) assert.equal(shouldFailoverProvider(error), true, error.message);

  for (const error of [
    new HttpError("HTTP 422: invalid request", 422),
    new HttpError("HTTP 403: blocked by safety policy", 403),
    new TypeError("Cannot read properties of undefined"),
    new Error("unexpected adapter response structure"),
  ]) assert.equal(shouldFailoverProvider(error), false, error.message);
});

test("only key-attributable tool text is treated as a key fault", () => {
  assert.equal(keyFaultStatusFromToolText("Invalid API key provided"), 401);
  assert.equal(keyFaultStatusFromToolText("Error: Unauthorized"), 401);
  assert.equal(keyFaultStatusFromToolText("You have exceeded your quota for this month"), 402);
  assert.equal(keyFaultStatusFromToolText("Insufficient credits"), 402);
  assert.equal(keyFaultStatusFromToolText("Rate limit exceeded, please retry"), 429);
  // A scraped page answering 403/404 is the target's verdict, not the key's.
  assert.equal(keyFaultStatusFromToolText("Failed to scrape URL. Status code: 403 Forbidden"), undefined);
  assert.equal(keyFaultStatusFromToolText("Page not found (status 404)"), undefined);
  assert.equal(keyFaultStatusFromToolText("Timed out waiting for selector"), undefined);
});

test("statusFromError reads transport status codes and ignores tool-error text", () => {
  const transport = Object.assign(new Error("Streamable HTTP error: Error POSTing to endpoint"), { code: 401 });
  assert.equal(statusFromError(transport), 401);
  assert.equal(statusFromError(Object.assign(new Error("MCP error -32602: bad params"), { code: -32_602 })), 422);
  assert.equal(statusFromError(Object.assign(new Error("MCP error -32000: Connection closed"), { code: -32_000 })), undefined);
  assert.equal(statusFromError(new ToolResultError("scrape said status 403", [])), undefined);
  assert.equal(statusFromError(new ToolResultError("bad key", [], 401)), 401);
});

test("connection failures are told apart from request or key failures", () => {
  assert.equal(isConnectionFailure(Object.assign(new Error("MCP error -32000: Connection closed"), { code: -32_000 })), true);
  assert.equal(isConnectionFailure(Object.assign(new Error("session gone"), { code: 404 })), true);
  assert.equal(isConnectionFailure(new Error("Not connected")), true);
  assert.equal(isConnectionFailure(new HttpError("HTTP 401: nope", 401)), false);
  assert.equal(isConnectionFailure(new Error("validation error")), false);
});

test("Retry-After accepts seconds and HTTP dates", () => {
  assert.equal(parseRetryAfter("30"), 30_000);
  assert.equal(parseRetryAfter(null), undefined);
  assert.equal(parseRetryAfter("soon"), undefined);
  const now = Date.parse("2026-10-02T00:00:00Z");
  assert.equal(parseRetryAfter("Fri, 02 Oct 2026 00:01:00 GMT", now), 60_000);
});

test("InvalidRequestError carries status 422 and never retries, fails over, or counts as quota/plan/connection", () => {
  const err = new InvalidRequestError("contradictory arguments");
  assert.equal(err.status, 422);
  assert.equal(statusFromError(err), 422);
  assert.equal(shouldRetryWithNextKey(statusFromError(err)), false);
  assert.equal(shouldFailoverProvider(err), false);
  assert.equal(isQuotaExhausted(err), false);
  assert.equal(isPlanLimit(err), false);
  assert.equal(isConnectionFailure(err), false);
});

test("statusFromError restricts parsed HTTP/status codes to 4xx and 5xx", () => {
  assert.equal(statusFromError(new Error("HTTP 200 OK")), undefined);
  assert.equal(statusFromError(new Error("status 123 weird")), undefined);
  assert.equal(statusFromError(new Error("status: 302 redirect")), undefined);
  assert.equal(statusFromError(new Error("status: 503 unavailable")), 503);
  assert.equal(statusFromError(new Error("HTTP: 429 too many requests")), 429);
});

test("HTTP 403 fails over generically unless blocked by policy, safety, legal, or robots rules", () => {
  for (const error of [
    new HttpError("HTTP 403: Forbidden", 403),
    new HttpError("HTTP 403: Cloudflare WAF challenge", 403),
    new HttpError("HTTP 403: account suspended", 403),
  ]) assert.equal(shouldFailoverProvider(error), true, error.message);

  for (const error of [
    new HttpError("HTTP 403: blocked by safety policy", 403),
    new HttpError("HTTP 403: robots.txt disallow", 403),
    new HttpError("HTTP 403: legal restriction", 403),
    new HttpError("HTTP 403: restricted content", 403),
    new HttpError("HTTP 403: content block triggered", 403),
  ]) assert.equal(shouldFailoverProvider(error), false, error.message);
});

test("HTTP 403 billing quota and plan faults take precedence over policy wording", () => {
  const quota = classifyFailure(new HttpError("HTTP 403: insufficient balance (billing policy)", 403));
  assert.equal(quota.kind, "quota_exhausted");
  assert.equal(quota.benchKey, true);
  assert.equal(classifyFailure(new HttpError("HTTP 403: requires a paid plan (billing policy)", 403)).kind, "plan_limit");
  assert.equal(classifyFailure(new HttpError("HTTP 403: robots.txt disallow", 403)).kind, "policy_block");
});

test("fetch-intent tool errors require provider or key qualifiers for 401/429 while still catching explicit key/quota faults", () => {
  // Bare 401/429 wording on a fetch tool belongs to the target page, not the provider key.
  assert.equal(keyFaultStatusFromToolText("Error: Unauthorized", "fetch"), undefined);
  assert.equal(keyFaultStatusFromToolText("Authentication required to view this page", "fetch"), undefined);
  assert.equal(keyFaultStatusFromToolText("Rate limit exceeded by target website", "fetch"), undefined);
  assert.equal(keyFaultStatusFromToolText("Too many requests", "fetch"), undefined);

  // Explicit key, provider-qualified, and quota errors still trigger key faults on fetch tools.
  assert.equal(keyFaultStatusFromToolText("Invalid API key provided", "fetch"), 401);
  assert.equal(keyFaultStatusFromToolText("Firecrawl API key unauthorized", "fetch"), 401);
  assert.equal(keyFaultStatusFromToolText("Exa account rate limit exceeded", "fetch"), 429);
  assert.equal(keyFaultStatusFromToolText("Insufficient credits on account", "fetch"), 402);
  assert.equal(keyFaultStatusFromToolText("index_daily_limit reached", "fetch"), 402);
});

test("access refusal, target limits and missing pages stop all readers without disabling keys", () => {
  for (const error of [
    new ToolResultError("Failed to scrape URL. Status code: 401 Unauthorized", []),
    new ToolResultError("Unauthorized access to target URL", []),
    new ToolResultError("Status code: 410 Gone", []),
    new ToolResultError("Status code: 404 Not Found", []),
    new ToolResultError("Status code: 451 Unavailable For Legal Reasons", []),
    new ToolResultError("CRAWL_HTTP_403", []),
    new ToolResultError("SCRAPE_HTTP_429", []),
    new HttpError("HTTP 451: Unavailable For Legal Reasons", 451),
    ...[401, 403, 404, 410, 429, 451].map((code) => new TargetPageError("Page unavailable", code)),
  ]) {
    assert.equal(isPageFailure(error), false);
    assert.equal(shouldFailoverProvider(error), false);
    assert.equal(classifyFailure(error).retryNextKey, false);
    assert.equal(classifyFailure(error).benchKey, false);
  }
  assert.equal(isPageFailure(new TargetPageError("Unsupported format")), true);
  assert.equal(shouldFailoverProvider(new TargetPageError("Extraction failed", 503)), true);
});

test("abortError and isAbortError normalize caller cancellation consistently", () => {
  const plain = abortError("client disconnected");
  assert.equal(plain.name, "AbortError");
  assert.equal(plain.message, "client disconnected");
  assert.equal(isAbortError(plain), true);

  const wrapped = abortError(new Error("custom stop"));
  assert.equal(wrapped.name, "AbortError");
  assert.equal(wrapped.message, "custom stop");

  const controller = new AbortController();
  assert.equal(isAbortError(new Error("ordinary"), controller.signal), false);
  assert.equal(isAbortError(plain, controller.signal), false);
  const internalAbort = classifyFailure(plain, { signal: controller.signal });
  assert.equal(internalAbort.kind, "timeout");
  assert.equal(internalAbort.failoverProvider, true);
  controller.abort("cancelled");
  assert.equal(isAbortError(new Error("ordinary"), controller.signal), true);
});

test("policy 403 never retries, benches, fails over, or penalizes; unsafe calls only retry key rejections", () => {
  assert.deepEqual(classifyFailure(new HttpError("HTTP 403: blocked by safety policy", 403)), {
    kind: "policy_block",
    status: 403,
    retryNextKey: false,
    maxKeyRetries: 0,
    benchKey: false,
    failoverProvider: false,
    penalizeProvider: false,
    providerWide: false,
  });
  for (const error of [new HttpError("unavailable", 503), new TypeError("fetch failed")]) {
    assert.equal(classifyFailure(error, { idempotent: false }).retryNextKey, false);
    assert.equal(classifyFailure(error, { idempotent: false }).failoverProvider, false);
    assert.equal(classifyFailure(error, { idempotent: true }).maxKeyRetries, 1);
  }
  for (const status of [401, 402, 429]) {
    assert.equal(classifyFailure(new HttpError("key rejected", status), { idempotent: false }).retryNextKey, true);
  }
  for (const acceptance of ["not_accepted", "accepted", "unknown"] as const) {
    for (const scope of ["key", "workspace", "provider", "target", "gateway", "policy", "cancelled", "request", "unknown"] as const) {
      const error = new MonidError("Rate limit exceeded", scope, acceptance, 429, 20_000, "rate_limit");
      const failure = classifyFailure(error);
      const canRotate = scope === "key" && acceptance === "not_accepted";
      assert.equal(failure.benchKey, canRotate);
      assert.equal(failure.retryNextKey, canRotate);
      assert.equal(failure.failoverProvider, false);
      assert.equal(failure.penalizeProvider, false);
    }
  }
});
