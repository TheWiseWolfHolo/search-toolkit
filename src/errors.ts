import type { NormalizedFetchPageError } from "./types.js";

/** An HTTP-level failure from a provider API. */
export class HttpError extends Error {
  public readonly noKeyRetry: boolean;
  constructor(
    message: string,
    public readonly status: number,
    public readonly retryAfterMs?: number,
    options?: { noKeyRetry?: boolean },
  ) {
    super(message);
    this.name = "HttpError";
    this.noKeyRetry = options?.noKeyRetry === true;
  }
}

export type FaultScope =
  | "key"
  | "workspace"
  | "provider"
  | "gateway"
  | "request"
  | "target"
  | "policy"
  | "cancelled"
  | "unknown";

export type ExecutionAcceptance = "not_accepted" | "accepted" | "unknown";
export type KeyFaultKind = "auth" | "rate_limit" | "exhausted";

export interface ProviderFaultOptions {
  readonly scope: FaultScope;
  readonly acceptance: ExecutionAcceptance;
  readonly status?: number | undefined;
  readonly retryAfterMs?: number | undefined;
  readonly keyFault?: KeyFaultKind | undefined;
  /** When true, stops provider failover & avoids EWMA penalty (default: acceptance !== "not_accepted"). */
  readonly stopProviderFailover?: boolean | undefined;
  /** Cap key retries on a confirmed pre-acceptance key fault (default 1 when stopProviderFailover, else 2). */
  readonly maxKeyRetries?: number | undefined;
  /** True when a key-level exhaustion fault applies to every sibling slot sharing the same `account`. */
  readonly accountScoped?: boolean | undefined;
}

/**
 * Structured provider/gateway fault carrying scope, execution acceptance, and
 * explicit key-fault attribution so rotation and routing never guess from raw status codes.
 */
export class ProviderFaultError extends Error {
  readonly scope: FaultScope;
  readonly acceptance: ExecutionAcceptance;
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly keyFault?: KeyFaultKind;
  readonly stopProviderFailover: boolean;
  readonly maxKeyRetries?: number;
  readonly accountScoped?: boolean;

  constructor(message: string, options: ProviderFaultOptions) {
    super(message);
    this.name = "ProviderFaultError";
    this.scope = options.scope;
    this.acceptance = options.acceptance;
    if (options.status !== undefined) this.status = options.status;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
    if (options.keyFault !== undefined) this.keyFault = options.keyFault;
    this.stopProviderFailover = options.stopProviderFailover ?? (options.acceptance !== "not_accepted");
    if (options.maxKeyRetries !== undefined) this.maxKeyRetries = options.maxKeyRetries;
    if (options.accountScoped !== undefined) this.accountScoped = options.accountScoped;
  }

  get rejectedKeyFault(): KeyFaultKind | undefined {
    return this.scope === "key" && this.acceptance === "not_accepted" ? this.keyFault : undefined;
  }
}

/** A gateway status is not enough to tell who rejected a run or whether it was billed. */
export class MonidError extends ProviderFaultError {
  constructor(
    message: string,
    scope: FaultScope,
    acceptance: ExecutionAcceptance,
    status?: number,
    retryAfterMs?: number,
    keyFault?: KeyFaultKind,
  ) {
    super(message, {
      scope,
      acceptance,
      status,
      retryAfterMs,
      keyFault,
      stopProviderFailover: true,
      maxKeyRetries: 1,
    });
    this.name = "MonidError";
  }
}

export function retryAfterMsFromError(error: unknown): number | undefined {
  if (error instanceof HttpError || error instanceof ProviderFaultError) return error.retryAfterMs;
  return undefined;
}

/**
 * An upstream MCP tool answered with `isError: true`. The key worked and the
 * transport worked; the tool refused or failed the request itself, so this is
 * never counted against the key unless `status` was recognised as a key fault.
 */
export class ToolResultError extends Error {
  constructor(
    message: string,
    public readonly content: unknown[],
    public readonly status?: number,
    public readonly rejectedBeforeExecution = false,
  ) {
    super(message);
    this.name = "ToolResultError";
  }
}

/**
 * The provider API worked, but the page it was asked to read failed (blocked,
 * missing, or unreachable). The page's HTTP status says nothing about the key,
 * so this never benches a key or rotates to another one. Only extraction
 * failures may try another reader. Explicit access restrictions are final.
 */
export class TargetPageError extends Error {
  constructor(
    message: string,
    public readonly pageStatus?: number,
    public readonly pageErrors?: readonly NormalizedFetchPageError[],
  ) {
    super(message);
    this.name = "TargetPageError";
  }
}

/**
 * The key's subscription plan does not cover this request ("not allowed for
 * free accounts"). The key is fine for other calls, so it is not benched; a
 * paid key, or another provider, may still answer.
 */
export class PlanLimitError extends Error {
  constructor(readonly original: unknown) {
    super(`plan limit: ${original instanceof Error ? original.message : String(original)}`);
    this.name = "PlanLimitError";
  }
}

/** No key slot in this provider's pool may run the tool (tier or per-key tool rules). */
export class CapabilityGateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CapabilityGateError";
  }
}

/** Caller passed invalid or contradictory arguments; never retry keys or fail over providers. */
export class InvalidRequestError extends Error {
  readonly status = 422;
  constructor(message: string) {
    super(message);
    this.name = "InvalidRequestError";
  }
}

/**
 * On-demand secret hydration (e.g. Hushkey / Windows Hello) failed, timed out, or is cooling down.
 * Safe to fail over to other providers without benching keys or tainting persistent EWMA health.
 */
export class SecretUnavailableError extends ProviderFaultError {
  constructor(message: string, retryAfterMs?: number) {
    super(message, {
      scope: "provider",
      acceptance: "not_accepted",
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      stopProviderFailover: false,
    });
    this.name = "SecretUnavailableError";
  }
}

export type ToolIntent = "search" | "fetch" | "other";

// Octen answers 403 "Payment method required" on endpoints a credit-only (gift) account may not use: a plan limit.
// Out of credit or quota, in the words providers use: Parallel and Firecrawl 402, Octen 403
// "Insufficient balance in account", You.com 429 spend_cap_exceeded, Tavily "exceeds your plan's set usage limit",
// TinyFish 429 free_allowance_exhausted, Firecrawl index_daily_limit.
const QUOTA_PATTERN = /insufficient[\s_-]+(?:credits?|balance|funds|quota)|out[\s_-]+of[\s_-]+credits?|credits?[\s_-]+(?:exhausted|depleted)|no[\s_-]+more[\s_-]+credits|spend[\s_-]?cap|free[\s_-]+allowance[\s_-]+exhausted|index[\s_-]+daily[\s_-]+limit|payment[\s_-]+required|(?:quota|usage[\s_-]+limit|plan[\s_-]+limit|monthly[\s_-]+limit|credit[\s_-]+limit)[\s_-]+(?:exceeded|reached|exhausted)|exceed(?:s|ed)?\s+(?:your\s+)?(?:plan(?:'s)?\s+(?:set\s+)?(?:usage|quota|credit|monthly|request)?\s*(?:limit|allowance|cap)|quota|usage\s+limit|credits?|monthly)|balance\s+(?:is\s+)?(?:insufficient|too\s+low|exhausted)/i;

const PLAN_LIMIT_PATTERN = /not\s+(?:allowed|available|supported|included|permitted)\s+(?:for|on|in|with)\s+(?:the\s+)?(?:free|your|this|current)\s+(?:accounts?|plans?|tier|subscription)|(?:requires?|needs?|only\s+(?:available|supported)\s+(?:on|for|with))\s+(?:a\s+)?(?:paid|higher|upgraded|pro|premium|business|enterprise)\s+(?:plan|tier|subscription|account)|plan\s+does\s+not\s+(?:include|support|allow)|payment\s+method\s+(?:is\s+)?required|(?:add|bind|binding|attach)\s+(?:a\s+)?payment\s+method|feature\s+(?:is\s+)?not\s+(?:available|enabled)\s+(?:for|on)|no\s+active\s+\w+\s+subscription/i;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A limit has been reached. Only classifyFailure can attribute that limit to a particular key. */
export function isQuotaExhausted(error: unknown): boolean {
  if (error instanceof ProviderFaultError) return error.rejectedKeyFault === "exhausted";
  if (error instanceof TargetPageError || error instanceof PlanLimitError || error instanceof CapabilityGateError || error instanceof InvalidRequestError) return false;
  const status = statusFromError(error);
  // Tavily answers 432 (plan limit reached) and 433 (pay-as-you-go limit reached).
  if (status === 402 || status === 432 || status === 433) return true;
  if (status !== undefined && ![400, 401, 403, 429].includes(status)) return false;
  return QUOTA_PATTERN.test(errorText(error));
}

/** The request needs a plan this key does not have. */
export function isPlanLimit(error: unknown): boolean {
  if (error instanceof ProviderFaultError) return false;
  if (error instanceof PlanLimitError) return true;
  if (error instanceof TargetPageError || error instanceof CapabilityGateError || error instanceof InvalidRequestError || isQuotaExhausted(error)) return false;
  const status = statusFromError(error);
  if (status !== undefined && ![400, 401, 403, 422].includes(status)) return false;
  return PLAN_LIMIT_PATTERN.test(errorText(error));
}

const REQUEST_SHAPE_PATTERN = /validation error|unexpected keyword argument|invalid (?:request|argument|parameter)|unsupported parameter/i;

// JSON-RPC "method not found" / "invalid params" from an upstream MCP server.
const REQUEST_SHAPE_RPC_CODES = new Set([-32_601, -32_602]);

export function statusFromError(error: unknown): number | undefined {
  if (error instanceof ProviderFaultError) {
    // Use a key-specific status for the rotation store, never a downstream status.
    switch (error.rejectedKeyFault) {
      case "auth": return error.status === 403 ? 403 : 401;
      case "exhausted": return 402;
      case "rate_limit": return 429;
      default: return error.status;
    }
  }
  if (error instanceof InvalidRequestError) return error.status;
  if (error instanceof HttpError) return error.status;
  if (error instanceof ToolResultError) return error.status;
  if (error instanceof TargetPageError || error instanceof CapabilityGateError) return undefined;
  if (error instanceof PlanLimitError) return statusFromError(error.original);
  const text = error instanceof Error ? error.message : String(error);
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    // StreamableHTTPError carries the real HTTP status in `code`.
    if (typeof code === "number" && Number.isInteger(code) && code >= 400 && code <= 599) return code;
    if (typeof code === "number" && REQUEST_SHAPE_RPC_CODES.has(code)) return 422;
    // Any other JSON-RPC error came from inside the upstream tool. A status
    // number in its text usually belongs to the page being read, so only
    // wording that names the key counts.
    if (typeof code === "number" && code < 0) {
      return keyFaultStatusFromToolText(text) ?? (REQUEST_SHAPE_PATTERN.test(text) ? 422 : undefined);
    }
  }
  const match = text.match(/(?:HTTP|status)\s*:?\s*([45]\d{2})\b/i);
  if (match?.[1]) return Number(match[1]);
  if (REQUEST_SHAPE_PATTERN.test(text)) return 422;
  return undefined;
}

const EXPLICIT_KEY_AUTH_FAULT = /(?:invalid|missing|incorrect|expired|revoked|unknown|bad)\s+(?:api[\s_-]?key|access[\s_-]?token|credentials?)|api[\s_-]?key\s+(?:is\s+)?(?:invalid|missing|not\s+(?:valid|found))/i;
const QUALIFIED_PROVIDER_AUTH_FAULT = /(?:exa|tavily|firecrawl|linkup|anysearch|parallel|you\.com|octen|tinyfish|deepseek|vercel|ai[\s_-]?gateway|api[\s_-]?key|api|account|subscription|plan|token)[\s\S]{0,60}(?:unauthori[sz]ed|authentication\s+(?:failed|required))|(?:unauthori[sz]ed|authentication\s+(?:failed|required))[\s\S]{0,60}(?:api[\s_-]?key|account|subscription|token|exa|tavily|firecrawl|linkup|anysearch)/i;
const QUALIFIED_PROVIDER_RATE_FAULT = /(?:exa|tavily|firecrawl|linkup|anysearch|parallel|you\.com|octen|tinyfish|deepseek|vercel|ai[\s_-]?gateway|api[\s_-]?key|api|account|subscription|plan|quota)[\s\S]{0,60}(?:rate[\s_-]?limit(?:ed)?|too\s+many\s+requests)|(?:rate[\s_-]?limit(?:ed)?|too\s+many\s+requests)[\s\S]{0,60}(?:api[\s_-]?key|account|subscription|plan|quota|exa|tavily|firecrawl|linkup|anysearch)/i;

/**
 * Recognise key-attributable failures in the text of an upstream tool error.
 * Deliberately narrow: a scraped page answering "403 Forbidden" (or 401/429 on
 * a fetch/scrape tool) must not disable the API key that fetched it.
 */
export function keyFaultStatusFromToolText(text: string, intent: ToolIntent = "search"): number | undefined {
  if (EXPLICIT_KEY_AUTH_FAULT.test(text)) return 401;
  if (intent === "fetch") {
    if (QUALIFIED_PROVIDER_AUTH_FAULT.test(text)) return 401;
    if (QUOTA_PATTERN.test(text)) return 402;
    if (QUALIFIED_PROVIDER_RATE_FAULT.test(text)) return 429;
    return undefined;
  }
  if (/unauthori[sz]ed|authentication\s+(?:failed|required)/i.test(text)) return 401;
  if (QUOTA_PATTERN.test(text)) return 402;
  if (/rate[\s_-]?limit(?:ed)?|too\s+many\s+requests/i.test(text)) return 429;
  return undefined;
}

export function textOfContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string"
      ? (block as { text: string }).text
      : "")
    .filter(Boolean)
    .join("\n");
}

export function shouldRetryWithNextKey(status: number | undefined): boolean {
  if (status === undefined) return true;
  if (status === 400 || status === 404 || status === 422) return false;
  return isKeyFaultStatus(status) || status >= 500;
}

/** Statuses that describe the key itself: another key can fix them. */
export function isKeyFaultStatus(status: number | undefined): boolean {
  return status === 401 || status === 402 || status === 403 || status === 429;
}

/** Return a standard AbortError for caller-initiated cancellation. */
export function abortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  const message = reason instanceof Error ? reason.message : typeof reason === "string" && reason.trim() ? reason.trim() : "Request aborted";
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

/** True when an error represents an explicit caller abort (or the provided AbortSignal is aborted). */
export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (error instanceof ProviderFaultError && error.scope === "cancelled") return true;
  if (signal) return signal.aborted;
  return error instanceof Error && error.name === "AbortError";
}

/** The request ran out of time. Another key would wait just as long. */
export function isTimeout(error: unknown): boolean {
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return true;
  if (error && typeof error === "object" && (error as { code?: unknown }).code === -32_001) return true; // MCP RequestTimeout
  const text = error instanceof Error ? error.message : String(error);
  return /timed out|timeout/i.test(text);
}

export function isPolicyBlock(error: unknown): boolean {
  if (error instanceof ProviderFaultError) {
    return error.scope === "policy" || (error.scope === "workspace" && error.stopProviderFailover);
  }
  if (error instanceof TargetPageError) return false;
  if (error instanceof ToolResultError && error.status === undefined && pageAccessDenied(error.message)) return true;
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  const status = statusFromError(error);
  return isSpendRestriction(status, text) || status === 451
    || (status === 403 && /policy|safety|legal|robots|content block|blocked by|restricted content/i.test(text));
}

// Only explicit key-level 432 rejections may rotate. PAYGO limits and spending controls
// are final even when the gateway labels the response as an ordinary quota error.
const SHARED_SCOPE = /(?:^|[^a-z])(?:workspace|org(?:ani[sz]ation)?|team|tenant|account|project)(?:[^a-z]|$)|工作区|组织|团队|租户|账户|账号/i;
const BUDGET_LIMIT = /spend(?:ing)?[ _-]*(?:cap|limit)|quota[ _-]for[ _-]entity[ _-]exceeded|free[ _-]*allowance[ _-]*exhausted|max[ _-]*cost[ _-]*(?:exceeded|reached)|(?:budget[ _-]*(?:cap|limit|exceeded|exhausted|reached)|(?:exceed(?:s|ed)?|over|out[ _-]of)[ _-]+(?:your[ _-]+)?budget)|pay[ _-]?(?:go|as[ _-]you[ _-]go)[ _-]limit|预算(?:上限|超限|已满|用尽|不足)|费用上限/i;
const KEY_OR_PLAN_432_QUOTA = /(?:api[ _-]?)?key[ _-]+(?:usage[ _-]+)?(?:limit|quota|cap)|exceed(?:s|ed)?\s+(?:your\s+)?plan(?:'s)?\s+(?:set\s+)?(?:usage|quota|credit|monthly)?\s*(?:limit|allowance|cap)/i;
const SPEND_RESTRICTION_STATUSES = new Set([400, 402, 403, 429, 432, 433]);

function isSpendRestriction(status: number | undefined, text: string): boolean {
  if (status === 433) return true;
  if (status !== undefined && !SPEND_RESTRICTION_STATUSES.has(status)) return false;
  if (BUDGET_LIMIT.test(text)) return true;
  if (status === 432) return SHARED_SCOPE.test(text) || !KEY_OR_PLAN_432_QUOTA.test(text);
  return SHARED_SCOPE.test(text) && /(?:quota|credits?|usage[ _-]limit)[ _-]+(?:reached|exceeded|exhausted)/i.test(text);
}

export function isSharedRateLimit(error: unknown): boolean {
  if (error instanceof ProviderFaultError) {
    return !error.stopProviderFailover && error.scope === "workspace" && error.status === 429;
  }
  if (error instanceof TargetPageError) return false;
  const status = statusFromError(error);
  if (status === 434) return true;
  const text = errorText(error);
  if (/index[ _-]*daily[ _-]*limit/i.test(text)) return true;
  return SHARED_SCOPE.test(text) && (status === 429 || /rate[ _-]*limit|too many requests|限流/i.test(text));
}

const TERMINAL_PAGE_STATUSES = new Set([401, 403, 404, 410, 429, 451]);

function pageAccessDenied(text: string): boolean {
  return /(?:^|\b(?:http|status(?:[ _-]+code)?|crawl_http|scrape_http)[ _:-]*)(?:401|403|404|410|429|451)(?!\d)|unauthori[sz]ed|forbidden|access denied|blocked|captcha|verify you are human|robots\.txt|login[ _-]required|unavailable for legal reasons|需要登录|禁止访问|安全验证/i.test(text);
}

export function isTerminalPageError(error: unknown): boolean {
  if (error instanceof TargetPageError) {
    return TERMINAL_PAGE_STATUSES.has(error.pageStatus ?? 0) || pageAccessDenied(error.message)
      || /too many requests|rate[ _-]*limit/i.test(error.message);
  }
  return error instanceof ToolResultError && error.status === undefined && (
    pageAccessDenied(error.message) || /page_not_found/i.test(error.message)
  );
}

function canFailoverProvider(error: unknown, status: number | undefined): boolean {
  if (isTerminalPageError(error)) return false;
  if (error instanceof TargetPageError) return true;
  // This provider cannot serve the request with the keys it has; the next one may.
  if (error instanceof PlanLimitError || error instanceof CapabilityGateError || isQuotaExhausted(error)) return true;
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  if (status !== undefined) {
    if ([400, 404, 405, 409, 415, 422].includes(status)) return false;
    if (status === 403) return true;
    return status === 401 || status === 402 || status === 408 || status === 425 || status === 429 || status === 432 || status === 433 || status === 434 || status >= 500;
  }
  if (REQUEST_SHAPE_PATTERN.test(text)) return false;
  return /abort|timeout|timed out|fetch failed|econnreset|econnrefused|enotfound|connection reset|connection closed|rate limit|too many requests|temporar(?:y|ily) unavailable|service unavailable|overloaded|please retry|try again|no healthy key slots|crawl_not_found|crawl_failed|extract_failed|scrape_failed/i.test(text);
}

type FailureKind = "caller_abort" | "invalid_request" | "policy_block" | "target_page" | "plan_limit" | "shared_rate_limit"
  | "quota_exhausted" | "key_auth" | "rate_limit" | "timeout" | "transient_upstream" | "tool_error";

export function classifyFailure(error: unknown, ctx?: { intent?: ToolIntent; signal?: AbortSignal; idempotent?: boolean; rejectionOnly?: boolean }): {
  kind: FailureKind;
  status?: number;
  retryNextKey: boolean;
  maxKeyRetries: number;
  benchKey: boolean;
  failoverProvider: boolean;
  penalizeProvider: boolean;
  providerWide: boolean;
} {
  const status = statusFromError(error)
    ?? (ctx?.intent && error instanceof ToolResultError ? keyFaultStatusFromToolText(error.message, ctx.intent) : undefined);
  let kind: FailureKind;
  if (error instanceof ProviderFaultError) {
    if (isAbortError(error, ctx?.signal)) kind = "caller_abort";
    else if (error.rejectedKeyFault === "auth") kind = "key_auth";
    else if (error.rejectedKeyFault === "rate_limit") kind = "rate_limit";
    else if (error.rejectedKeyFault === "exhausted") kind = "quota_exhausted";
    else if (!error.stopProviderFailover && error.scope === "workspace" && error.status === 429) kind = "shared_rate_limit";
    else if (!error.stopProviderFailover && error.scope === "workspace" && error.status === 402) kind = "quota_exhausted";
    else if (isPolicyBlock(error)) kind = "policy_block";
    else if (error.scope === "target") kind = "target_page";
    else if (error.scope === "request") kind = "invalid_request";
    else if (!error.stopProviderFailover && (error.scope === "gateway" || error.scope === "provider")) kind = "transient_upstream";
    else kind = "tool_error";
    const benchKey = error.rejectedKeyFault !== undefined && kind !== "caller_abort";
    const maxKeyRetries = benchKey ? (error.maxKeyRetries ?? (error.stopProviderFailover ? 1 : 2)) : 0;
    const failoverProvider = !error.stopProviderFailover && ctx?.idempotent !== false
      && kind !== "caller_abort" && kind !== "invalid_request" && kind !== "policy_block"
      && (benchKey || kind === "shared_rate_limit" || kind === "quota_exhausted" || kind === "transient_upstream"
        || (kind === "target_page" && !isTerminalPageError(error)));
    const penalizeProvider = failoverProvider && kind !== "target_page" && !(error instanceof SecretUnavailableError);
    return {
      kind, ...(status !== undefined ? { status } : {}),
      retryNextKey: maxKeyRetries > 0, maxKeyRetries, benchKey,
      failoverProvider,
      penalizeProvider,
      providerWide: failoverProvider && kind !== "quota_exhausted" && kind !== "target_page"
        && (kind === "shared_rate_limit" || kind === "transient_upstream" || kind === "rate_limit" || status === 401 || (status !== undefined && status >= 500)),
    };
  }
  if (isAbortError(error, ctx?.signal)) kind = "caller_abort";
  else if (error instanceof TargetPageError || isTerminalPageError(error)) kind = "target_page";
  else if (error instanceof InvalidRequestError) kind = "invalid_request";
  else if (isSpendRestriction(status, errorText(error))) kind = "policy_block";
  else if (isSharedRateLimit(error)) kind = "shared_rate_limit";
  else if (isQuotaExhausted(error)) kind = "quota_exhausted";
  else if (error instanceof CapabilityGateError || isPlanLimit(error)) kind = "plan_limit";
  else if (isPolicyBlock(error)) kind = "policy_block";
  else if (isPageFailure(error) && status === undefined) kind = "target_page";
  else if (status === 402) kind = "quota_exhausted";
  else if (status === 401 || status === 403) kind = "key_auth";
  else if (status === 429) kind = "rate_limit";
  else if ([400, 404, 405, 409, 415, 422].includes(status ?? 0) && !isConnectionFailure(error)) kind = "invalid_request";
  else if (status === 408 || isTimeout(error)) kind = "timeout";
  else if (!(error instanceof ToolResultError) || (status !== undefined && status >= 500)) kind = "transient_upstream";
  else kind = "tool_error";

  const benchKey = kind === "quota_exhausted" || kind === "key_auth" || kind === "rate_limit";
  let maxKeyRetries = 0;
  if (benchKey || (kind === "plan_limit" && !(error instanceof CapabilityGateError))) {
    maxKeyRetries = 2;
  } else if (kind === "transient_upstream" && ctx?.idempotent !== false
    && !(error instanceof HttpError && error.noKeyRetry)
    && (shouldRetryWithNextKey(status) || isConnectionFailure(error))) {
    maxKeyRetries = 1;
  }
  if (ctx?.idempotent === false) {
    const rejected = (error instanceof HttpError && !error.noKeyRetry)
      || (ctx.rejectionOnly && error instanceof ToolResultError && error.rejectedBeforeExecution);
    if (!rejected || !benchKey) maxKeyRetries = 0;
  }
  const failoverProvider = ctx?.idempotent !== false && kind !== "caller_abort" && kind !== "invalid_request" && kind !== "policy_block"
    && (kind === "timeout" || kind === "shared_rate_limit" || canFailoverProvider(error, status) || isConnectionFailure(error));
  const penalizeProvider = failoverProvider && kind !== "plan_limit" && kind !== "target_page" && !isLocalNoHealthySlotsError(error);
  return {
    kind,
    ...(status !== undefined ? { status } : {}),
    retryNextKey: maxKeyRetries > 0,
    maxKeyRetries,
    benchKey,
    failoverProvider,
    penalizeProvider,
    providerWide: failoverProvider && kind !== "quota_exhausted" && kind !== "target_page" && kind !== "plan_limit"
      && (kind === "timeout" || status === undefined || status === 401 || kind === "rate_limit" || kind === "shared_rate_limit" || status >= 500),
  };
}

export function shouldFailoverProvider(error: unknown): boolean {
  return classifyFailure(error).failoverProvider;
}

export function isLocalNoHealthySlotsError(error: unknown): boolean {
  return /has no healthy key slots available/i.test(errorText(error));
}

/**
 * A retryable extraction failure. Refusals, access limits and missing pages
 * must stop the chain even when the reader returned a text-only MCP error.
 */
export function isPageFailure(error: unknown): boolean {
  if (isTerminalPageError(error)) return false;
  if (error instanceof TargetPageError) return true;
  if (!(error instanceof ToolResultError)) return false;
  const text = error.message;
  // Reader error codes join words with underscores (Exa CRAWL_HTTP_403), so no \b around the digits.
  if (/status(?:\s+code)?:?\s*(?:404|410)(?!\d)|crawl_http_(?:404|410)(?!\d)|page_not_found|not found/i.test(text)) return false;
  return /status(?:\s+code)?:?\s*5\d\d(?!\d)|timed?\s?out/i.test(text)
    // Exa CRAWL_*, Firecrawl SCRAPE_* and unsupported_site, TinyFish per-URL codes.
    || /(?:crawl|scrape)_[a-z0-9_]+|unsupported[\s_]site|empty[\s_]content|target_unreachable|target_http_error/i.test(text);
}

/** Transport-level failures where the cached upstream client should be rebuilt. */
export function isConnectionFailure(error: unknown): boolean {
  if (error instanceof ProviderFaultError || error instanceof ToolResultError || error instanceof HttpError || error instanceof TargetPageError || error instanceof InvalidRequestError) return false;
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (code === -32_000) return true; // MCP ConnectionClosed
    if (code === 404) return true; // Streamable HTTP session expired
  }
  const text = error instanceof Error ? error.message : String(error);
  return /not connected|connection closed|fetch failed|econnreset|econnrefused|epipe|socket hang up|terminated|session (?:not found|expired)/i.test(text);
}

export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}
