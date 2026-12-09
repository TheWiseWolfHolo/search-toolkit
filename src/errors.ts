/** An HTTP-level failure from a provider API. */
export class HttpError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "HttpError";
  }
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
  ) {
    super(message);
    this.name = "ToolResultError";
  }
}

/**
 * The provider API worked, but the page it was asked to read failed (blocked,
 * missing, or unreachable). The page's HTTP status says nothing about the key,
 * so this never benches a key or rotates to another one; a different reader
 * may still get through, so automatic routes may fail over.
 */
export class TargetPageError extends Error {
  constructor(
    message: string,
    public readonly pageStatus?: number,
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

export type ToolIntent = "search" | "fetch" | "other";

// Octen answers 403 "Payment method required" on endpoints a credit-only (gift) account may not use: a plan limit.
// Out of credit or quota, in the words providers use: Parallel and Firecrawl 402, Octen 403
// "Insufficient balance in account", You.com 429 spend_cap_exceeded, Tavily "exceeds your plan's set usage limit",
// TinyFish 429 free_allowance_exhausted, Firecrawl index_daily_limit.
const QUOTA_PATTERN = /insufficient[\s_-]+(?:credits?|balance|funds|quota)|out[\s_-]+of[\s_-]+credits?|credits?[\s_-]+(?:exhausted|depleted)|no[\s_-]+more[\s_-]+credits|spend[\s_-]?cap|free[\s_-]+allowance[\s_-]+exhausted|index[\s_-]+daily[\s_-]+limit|payment[\s_-]+required|(?:quota|usage[\s_-]+limit|plan[\s_-]+limit|monthly[\s_-]+limit|credit[\s_-]+limit)[\s_-]+(?:exceeded|reached|exhausted)|exceed(?:s|ed)?\s+(?:your\s+)?(?:plan(?:'s)?\s+(?:set\s+)?(?:usage|quota|credit|monthly|request)?\s*(?:limit|allowance|cap)|quota|usage\s+limit|credits?|monthly)|balance\s+(?:is\s+)?(?:insufficient|too\s+low|exhausted)/i;

const PLAN_LIMIT_PATTERN = /not\s+(?:allowed|available|supported|included|permitted)\s+(?:for|on|in|with)\s+(?:the\s+)?(?:free|your|this|current)\s+(?:accounts?|plans?|tier|subscription)|(?:requires?|needs?|only\s+(?:available|supported)\s+(?:on|for|with))\s+(?:a\s+)?(?:paid|higher|upgraded|pro|premium|business|enterprise)\s+(?:plan|tier|subscription|account)|plan\s+does\s+not\s+(?:include|support|allow)|payment\s+method\s+(?:is\s+)?required|(?:add|bind|binding|attach)\s+(?:a\s+)?payment\s+method|feature\s+(?:is\s+)?not\s+(?:available|enabled)\s+(?:for|on)/i;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The key has run out of credit or quota. Recharging or a new billing period fixes it; waiting a minute does not. */
export function isQuotaExhausted(error: unknown): boolean {
  if (error instanceof TargetPageError || error instanceof PlanLimitError || error instanceof CapabilityGateError || error instanceof InvalidRequestError) return false;
  const status = statusFromError(error);
  // Tavily answers 432 (plan limit reached) and 433 (pay-as-you-go limit reached).
  if (status === 402 || status === 432 || status === 433) return true;
  if (status !== undefined && ![400, 401, 403, 429].includes(status)) return false;
  return QUOTA_PATTERN.test(errorText(error));
}

/** The request needs a plan this key does not have. */
export function isPlanLimit(error: unknown): boolean {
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
  return isKeyFaultStatus(status) || status === 432 || status === 433 || status === 434 || status >= 500;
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
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return statusFromError(error) === 403 && /policy|safety|legal|robots|content block|blocked by|restricted content/i.test(text);
}

function canFailoverProvider(error: unknown, status: number | undefined): boolean {
  // Another reader may get past a block, geo-fence (451), or render the page; a page that is gone stays gone.
  if (error instanceof TargetPageError) return ![404, 410].includes(error.pageStatus ?? 0);
  // This provider cannot serve the request with the keys it has; the next one may.
  if (error instanceof PlanLimitError || error instanceof CapabilityGateError || isQuotaExhausted(error)) return true;
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  if (status !== undefined) {
    if ([400, 404, 405, 409, 415, 422].includes(status)) return false;
    if (status === 403) return true;
    return status === 401 || status === 402 || status === 408 || status === 425 || status === 429 || status === 432 || status === 433 || status === 434 || status === 451 || status >= 500;
  }
  if (REQUEST_SHAPE_PATTERN.test(text)) return false;
  return /abort|timeout|timed out|fetch failed|econnreset|econnrefused|enotfound|connection reset|connection closed|rate limit|too many requests|temporar(?:y|ily) unavailable|service unavailable|overloaded|please retry|try again|no healthy key slots|crawl_not_found|crawl_failed|extract_failed|scrape_failed/i.test(text);
}

type FailureKind = "caller_abort" | "invalid_request" | "policy_block" | "target_page" | "plan_limit"
  | "quota_exhausted" | "key_auth" | "rate_limit" | "timeout" | "transient_upstream" | "tool_error";

export function classifyFailure(error: unknown, ctx?: { intent?: ToolIntent; signal?: AbortSignal; idempotent?: boolean }): {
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
  if (isAbortError(error, ctx?.signal)) kind = "caller_abort";
  else if (isQuotaExhausted(error)) kind = "quota_exhausted";
  else if (error instanceof CapabilityGateError || isPlanLimit(error)) kind = "plan_limit";
  else if (isPolicyBlock(error)) kind = "policy_block";
  else if (error instanceof TargetPageError || (isPageFailure(error) && status === undefined)) kind = "target_page";
  else if (status === 402) kind = "quota_exhausted";
  else if (status === 401 || status === 403) kind = "key_auth";
  else if (status === 429 || status === 434) kind = "rate_limit";
  else if ([400, 404, 405, 409, 415, 422].includes(status ?? 0) && !isConnectionFailure(error)) kind = "invalid_request";
  else if (status === 408 || isTimeout(error)) kind = "timeout";
  else if (!(error instanceof ToolResultError) || (status !== undefined && status >= 500)) kind = "transient_upstream";
  else kind = "tool_error";

  const benchKey = kind === "quota_exhausted" || kind === "key_auth" || kind === "rate_limit";
  let maxKeyRetries = 0;
  if ((benchKey && status !== 434) || (kind === "plan_limit" && !(error instanceof CapabilityGateError))) {
    maxKeyRetries = 2;
  } else if (kind === "rate_limit" || (kind === "transient_upstream" && ctx?.idempotent !== false
    && (shouldRetryWithNextKey(status) || isConnectionFailure(error)))) {
    maxKeyRetries = 1;
  }
  const failoverProvider = kind !== "caller_abort" && kind !== "invalid_request" && kind !== "policy_block"
    && (kind === "timeout" || canFailoverProvider(error, status) || isConnectionFailure(error));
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
      && (kind === "timeout" || status === undefined || status === 401 || kind === "rate_limit" || status >= 500),
  };
}

export function shouldFailoverProvider(error: unknown): boolean {
  return classifyFailure(error).failoverProvider;
}

export function isLocalNoHealthySlotsError(error: unknown): boolean {
  return /has no healthy key slots available/i.test(errorText(error));
}

/**
 * A reader could not get the page: blocked, geo-fenced (451), challenged, rate limited, or the
 * site errored. A different reader often can, so fetch chains move on. A page
 * that does not exist (404/410) does not count.
 */
export function isPageFailure(error: unknown): boolean {
  if (error instanceof TargetPageError) return ![404, 410].includes(error.pageStatus ?? 0);
  if (!(error instanceof ToolResultError)) return false;
  const text = error.message;
  // Reader error codes join words with underscores (Exa CRAWL_HTTP_403), so no \b around the digits.
  if (/status(?:\s+code)?:?\s*(?:404|410)(?!\d)|crawl_http_(?:404|410)(?!\d)|page_not_found|not found/i.test(text)) return false;
  return /status(?:\s+code)?:?\s*(?:401|403|429|451|5\d\d)(?!\d)|crawl_http_451(?!\d)|unauthori[sz]ed|forbidden|access denied|blocked|captcha|cloudflare|unavailable for legal reasons|timed?\s?out/i.test(text)
    // Exa CRAWL_*, Firecrawl SCRAPE_* and unsupported_site, TinyFish per-URL codes.
    || /(?:crawl|scrape)_[a-z0-9_]+|unsupported[\s_]site|empty[\s_]content|login_required|target_unreachable|target_http_error/i.test(text);
}

/** Transport-level failures where the cached upstream client should be rebuilt. */
export function isConnectionFailure(error: unknown): boolean {
  if (error instanceof ToolResultError || error instanceof HttpError || error instanceof TargetPageError || error instanceof InvalidRequestError) return false;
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
