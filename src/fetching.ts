import { createHash } from "node:crypto";
import { InvalidRequestError, TargetPageError, textOfContent } from "./errors.js";
import { bodyBlocks, cleanError, isRouteContentBlock, routeBlock, updateAutoMetadata, type Route } from "./provenance.js";
import { createRequestedUrlMatcher } from "./rest/batch-fetch.js";
import { escapeRegExp } from "./regex.js";
import { formatExtractedPage, validateFetchTargetUrl } from "./rest/base.js";
import type { AutoQuality } from "./routes.js";
import { safeSlice } from "./shape.js";
import type { NormalizedFetchPage, NormalizedFetchPageError, ToolBinding } from "./types.js";
import { stripPageAnchor } from "./url-utils.js";

export interface TruncateOptions {
  view?: "content" | "outline";
  find?: string;
  includeLinks?: boolean;
  noCache?: boolean;
  offset?: number | undefined;
  section?: string | undefined;
  continuation?: string;
}

export interface TruncateHintContext {
  isBatch?: boolean | undefined;
  section?: string | undefined;
  url?: string;
  previous?: unknown;
  fullDocument?: boolean;
  prefixOnly?: boolean;
  readerCapped?: boolean;
  issueCursor?: (nextOffset: number, revision: string) => string | undefined;
}

interface FetchPage {
  status: "readable" | "partial" | "end" | "section-not-found" | "changed";
  nextOffset?: number;
  continuation?: string;
  truncated?: true;
  cursor?: string;
}

const MIN_FETCH_CHARS = 80;
const MAX_FETCH_CHARS = 200_000;

export function fetchBudget(maxChars: number, options: TruncateOptions, prefetch = 32_000): number {
  const minimum = Math.max(500, (options.offset ?? 0) + maxChars + 1);
  return Math.min(MAX_FETCH_CHARS, Math.max(minimum, options.section || options.find || options.view === "outline" ? 100_000 : prefetch));
}

const INTERSTITIAL_SHORT_MAX_CHARS = 1_500;
const SCRIPT_SHELL = /(?:enable|activate|turn on|requires?|needs?)\s+(?:your\s+)?(?:java\s*script|js\b)|java\s*script\s+(?:(?:is|must be|has been)\s+)?(?:disabled|required|enabled)|(?:javascript|js\b)\s+(?:is\s+)?(?:turned off|not enabled)|(?:启用|开启|打开|需要)\s*(?:javascript|js\b)/i;

const INTERSTITIAL_PAGE_PATTERN = new RegExp([
  "just a moment[\\s\\S]{0,160}enable javascript and cookies",
  "attention required!\\s*\\|\\s*cloudflare",
  "please enable js and disable any ad blocker",
  "verify you are human",
  "cf-browser-verification",
  "checking your browser before accessing",
  "vercel security checkpoint",
  "we(?:'|’)re verifying your browser",
  "access denied[\\s\\S]{0,120}(?:reference #|errors\\.edgesuite\\.net|akamai)",
  "px-captcha|datadome",
  "^(?:#+\\s*)?(?:access denied|login required|sign in to (?:continue|view)|请先登录|禁止访问)(?:\\s|[.!:。！：]|$)",
  "环境异常[\\s\\S]{0,80}(?:完成验证|继续访问|去验证)",
  "当前环境异常|百度安全验证|请完成安全验证",
].join("|"), "i");

const INTERSTITIAL_SECONDARY_SIGNALS: readonly RegExp[] = [
  /cloudflare\s+ray\s+id|\bray\s+id\s*:/i,
  /performance\s*(?:&|and)\s*security\s+by\s+cloudflare/i,
  /why\s+have\s+i\s+been\s+blocked/i,
  /security\s+service\s+to\s+protect\s+itself\s+from\s+online\s+attacks/i,
  /checking\s+if\s+the\s+site\s+connection\s+is\s+secure/i,
  /enable\s+javascript\s+and\s+cookies|javascript\s+is\s+required/i,
  /please\s+stand\s+by|ddos\s+protection|bot\s+protection/i,
  /reference\s*#[\da-f.]{6,}/i,
  /access\s+to\s+this\s+page\s+has\s+been\s+denied/i,
  /人机验证|安全验证|安全检测|请开启\s*javascript/i,
];

function substantiveProseChars(text: string): number {
  let total = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine
      .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/https?:\/\/\S+/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (line.length >= 60 && /[a-z\u4e00-\u9fff]{3,}/i.test(line)) {
      total += line.length;
    }
  }
  return total;
}

export function bodyText(output: unknown): string {
  return textOfContent(bodyBlocks(output));
}

function pageBody(text: string): string {
  // Some adapters prepend a Markdown title or `Title:` header and source URL. These are not page text.
  return text.trim().replace(/^(?:(?:#|Title:)\s*[^\n]*\n+)?URL:\s*[^\n]*(?:\n+|$)/i, "").trim();
}

function challengePage(text: string): boolean {
  if (!INTERSTITIAL_PAGE_PATTERN.test(text)) return false;
  const compact = text.replace(/\s+/g, " ");
  if (compact.length < INTERSTITIAL_SHORT_MAX_CHARS) return true;
  const secondaryHits = INTERSTITIAL_SECONDARY_SIGNALS.filter((re) => re.test(compact)).length;
  if (secondaryHits >= 2) return true;
  const prose = substantiveProseChars(text);
  return secondaryHits ? prose < 1_800 || prose / compact.length < 0.55 : prose < 1_200 || prose / compact.length < 0.45;
}

/** Restrict status detection to an error heading. Documentation often mentions response codes in the body. */
function failureStatus(body: string): number | undefined {
  if (challengePage(body)) return 403;
  const title = body.slice(0, 180).split(/\r?\n/, 1)[0]!.replace(/^#{1,6}\s*/, "").trim();
  if (/^(?:oops[!,. ]*)?(?:page not found|找不到(?:该)?页面|页面(?:不存在|未找到)|网页不存在)(?:[!！。 .:：|-]|$)/i.test(title)) return 404;
  const match = title.match(/^(?:oops[!,. ]*)?(?:(?:http|error|status|错误)\s*[:：-]?\s*)?(401|403|404|410|429|451|50[0234])(?:\s*(?:[-|:：–—]\s*)?(?:unauthorized|forbidden|(?:page )?not found|gone|too many requests|unavailable for legal reasons|internal server error|bad gateway|service unavailable|gateway timeout|找不到页面|页面不存在))?(?:\s*[.!！。]|(?:\s+[-|:：–—].*)?)$/i);
  return match ? Number(match[1]) : undefined;
}

export function fetchFailureStatus(text: string): number | undefined {
  return failureStatus(pageBody(text));
}

function usableBody(body: string, pdf: boolean, throwStatus = false): boolean {
  if (!body || body.includes("\0") || /^%PDF-/i.test(body)) return false;
  const status = failureStatus(body);
  if (status !== undefined) {
    if (throwStatus) throw new TargetPageError(status === 403 ? "The site denied access or requires verification" : `Page returned an HTTP ${status} error document`, status);
    return false;
  }
  const compact = body.replace(/\s+/g, " ").trim();
  if (/^(?:#*\s*)?(?:oops!?\s+)?(?:error(?:\s*[:!.\d]|$)|not found\b|no (?:content|text)\b|loading(?:\.{2,}|…|$)|failed to (?:load|fetch|extract)|unable to (?:load|fetch|extract)|invalid pdf|empty (?:page|document)|暂无内容|正在加载|页面加载失败)/i.test(compact)) return false;
  const structured = /^(?:```|~~~)[^\n]*\n[\s\S]{8,}\n(?:```|~~~)/m.test(body) || /^\|?.+\|.+\r?\n\|?[ :|-]*---[ :|-]*\r?\n.*\|/m.test(body);
  const content = compact.replace(/!?\[[^\]\n]{0,500}\]\([^)]*\)|https?:\/\/\S+/gi, " ").replace(/\s+/g, " ").trim();
  if (!structured && compact.length < 2500 && (SCRIPT_SHELL.test(compact) || content.length < compact.length * 0.12)) return false;
  if (structured || content.length >= MIN_FETCH_CHARS) return true;
  if ((content.match(/\p{Script=Han}/gu)?.length ?? 0) >= 8 && /[。！？]/.test(content)) return true;
  if (pdf && !/^(?:#|Title:|File:|Document:)/i.test(content)) {
    const words = content.match(/\p{L}{2,}/gu) ?? [];
    return words.length >= 3 && new Set(words).size >= 2 && words.join("").length >= 8;
  }
  return false;
}

function isPdfUrl(url?: string): boolean {
  return /\.pdf$/i.test(url?.split(/[?#]/, 1)[0] ?? "");
}

export function isUsableFetchText(text: string, url?: string): boolean {
  const body = pageBody(text);
  return usableBody(body, isPdfUrl(url));
}

export function isUsableFetchResult(output: unknown, url?: string): boolean {
  const usable = (text: string) => usableBody(pageBody(text), isPdfUrl(url), true);
  type Coverage = Pick<NormalizedFetchPage, "coverage" | "excerptOnly"> & { batchPages?: NormalizedFetchPage[] };
  const structured = (output as {
    structuredContent?: {
      provider?: string;
      data?: Coverage & {
        results?: Array<{ full_content?: unknown }>;
        pages?: Array<{ contents?: { full_page?: { markdown?: unknown; html?: unknown } } }>;
      };
      result?: {
        data?: Coverage;
      };
      extract_id?: string;
      results?: Array<{ full_content?: unknown }>;
      contents?: { full_page?: { markdown?: unknown; html?: unknown } };
    };
  } | undefined)?.structuredContent;
  const excerpts = (page?: Coverage) => page?.excerptOnly === true || page?.coverage === "excerpt";
  if ([structured?.data, structured?.result?.data, structured as Coverage, output as Coverage]
    .some((data) => excerpts(data) || excerpts(data?.batchPages?.[0]))) {
    return false;
  }
  if (structured?.provider === "parallel" || typeof structured?.extract_id === "string") {
    // Extract returns excerpts separately; their length does not make them the page body.
    const body = (structured.data?.results ?? structured.results)?.[0]?.full_content ?? structured.data?.batchPages?.[0]?.text;
    return typeof body === "string" && usable(body);
  }
  const directYouFullPage = structured?.contents?.full_page;
  const directYouBody = [directYouFullPage?.markdown, directYouFullPage?.html]
    .find((item): item is string => typeof item === "string" && Boolean(item.trim()));
  if (directYouBody !== undefined) return usable(directYouBody);
  const youPageFull = structured?.data?.pages?.[0]?.contents?.full_page;
  const youPageBody = [youPageFull?.markdown, youPageFull?.html]
    .find((item): item is string => typeof item === "string" && Boolean(item.trim()));
  return usable(youPageBody ?? bodyText(output));
}

/**
 * Some readers answer with their raw JSON envelope as text: Firecrawl's
 * `{"markdown": ...}`, Tavily's `{"results": [...], "failed_results": [...]}`.
 * Unwrap it into the page text so the model reads Markdown, not escaped JSON.
 * An envelope that holds only failures means the page was not read.
 */
export function readableFetchOutput(output: unknown): unknown {
  if (!output || typeof output !== "object" || !Array.isArray((output as { content?: unknown }).content)) return output;
  const record = output as { content: unknown[] };
  let changed = false;
  const content = record.content.map((block, index) => {
    if (index === 0 && isRouteContentBlock(block)) return block;
    const text = (block as { type?: string; text?: unknown })?.type === "text" ? (block as { text?: unknown }).text : undefined;
    if (typeof text !== "string" || !/^\s*[{[]/.test(text)) return block;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return block;
    }
    const unwrapped = envelopeText(parsed);
    if (unwrapped === undefined) return block;
    changed = true;
    return { ...(block as object), text: unwrapped };
  });
  return changed ? { ...record, content } : output;
}

const HTTP_STATUS_PREFIX = /(?:^|[\s([,])(?:http(?:\/\d(?:\.\d)?)?|status(?:[\s_-]?code)?|http[\s_-]?status(?:[\s_-]?code)?|crawl_http|scrape_http|error[\s_-]?code|returned|responded\s+with|failed\s+with)[\s_:=/-]+([45]\d\d)(?!\d)/i;
const LEADING_HTTP_STATUS = /^\s*([45]\d\d)(?=\s*(?:$|[:\-–—]|not\s+found|page\s+not\s+found|gone|forbidden|blocked|unauthorized|too\s+many|rate\s+limit|unavailable|bad\s+gateway|gateway|internal|server\s+error|service|client\s+error|access\s+denied|legal|error\b))/i;
const INLINE_HTTP_REASON = /\b(400\s+bad\s+request|401\s+unauthori[sz]ed|403\s+(?:forbidden|blocked|access\s+denied)|404\s+(?:page\s+)?not\s+found|408\s+request\s+timeout|410\s+gone|429\s+too\s+many\s+requests|451\s+unavailable|500\s+internal\s+server\s+error|502\s+bad\s+gateway|503\s+service\s+unavailable|504\s+gateway\s+timeout)\b/i;

function validErrorStatus(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599 ? value : undefined;
}

export function extractPageStatus(source: unknown, message: string): number | undefined {
  if (source && typeof source === "object") {
    const obj = source as Record<string, unknown>;
    const direct = validErrorStatus(obj.status)
      ?? validErrorStatus(obj.statusCode)
      ?? validErrorStatus(obj.status_code)
      ?? validErrorStatus(obj.http_status_code);
    if (direct !== undefined) return direct;
  }
  const prefixed = message.match(HTTP_STATUS_PREFIX)?.[1];
  if (prefixed) return Number(prefixed);
  const leading = message.match(LEADING_HTTP_STATUS)?.[1];
  if (leading) return Number(leading);
  const inline = message.match(INLINE_HTTP_REASON)?.[1]?.slice(0, 3);
  if (inline) return Number(inline);
  return undefined;
}

function envelopeText(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (record.success === false && record.error) {
    const err = record.error;
    const message = typeof err === "string"
      ? err
      : typeof (err as { message?: unknown })?.message === "string"
        ? (err as { message: string }).message
        : JSON.stringify(err);
    const status = extractPageStatus(err, message);
    throw new TargetPageError(`reader could not get the page: ${message}`, status);
  }
  const pages = Array.isArray(record.results) ? record.results : Array.isArray(value) ? value : undefined;
  if (pages) {
    const texts = pages.map((page) => pageText(page)).filter((text): text is string => Boolean(text));
    if (texts.length) return texts.join("\n\n---\n\n");
    const failed = Array.isArray(record.failed_results) ? record.failed_results : Array.isArray(record.errors) ? record.errors : [];
    if (failed.length) {
      const first = failed[0] as Record<string, unknown>;
      const reason = String(first?.error ?? first?.message ?? "no content");
      const status = extractPageStatus(first, reason);
      throw new TargetPageError(`reader could not get the page: ${reason}`, status);
    }
    return undefined;
  }
  return pageText(record.output ?? record.data ?? record);
}

function pageText(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const page = value as Record<string, unknown>;
  const metadata = page.metadata && typeof page.metadata === "object" ? page.metadata as Record<string, unknown> : {};
  const pageStatus = extractPageStatus(metadata, "") ?? extractPageStatus(page, "");
  if (pageStatus !== undefined) throw new TargetPageError(`Reader reported target HTTP ${pageStatus}`, pageStatus);
  const contents = page.contents && typeof page.contents === "object" ? page.contents as Record<string, unknown> : undefined;
  const fullPage = contents?.full_page && typeof contents.full_page === "object"
    ? contents.full_page as { markdown?: unknown; html?: unknown }
    : undefined;
  const body = [
    page.markdown,
    page.full_content,
    fullPage?.markdown,
    fullPage?.html,
    contents?.markdown,
    contents?.html,
    page.raw_content,
    page.content,
    page.text,
  ].find((item) => typeof item === "string" && item.trim()) as string | undefined;
  if (!body) return undefined;
  const title = typeof page.title === "string" ? page.title : typeof metadata.title === "string" ? metadata.title : undefined;
  const url = typeof page.url === "string" ? page.url : typeof metadata.sourceURL === "string" ? metadata.sourceURL : undefined;
  const header = [title ? `# ${title}` : "", url ? `URL: ${url}` : ""].filter(Boolean).join("\n");
  return [header, body.trim()].filter(Boolean).join("\n\n");
}

export function parseFetchUrls(args: Record<string, unknown>): string[] {
  if (args.url === undefined && args.urls === undefined) {
    throw new InvalidRequestError("fetch_auto requires either url or urls");
  }
  if (args.url !== undefined && args.urls !== undefined) {
    throw new InvalidRequestError("fetch_auto accepts either url or urls, not both");
  }
  const raw = Array.isArray(args.urls) ? args.urls : [args.url];
  if (!raw.length || raw.length > 5) throw new InvalidRequestError("fetch_auto requires 1 to 5 URLs");
  const normalized: string[] = [];
  for (const candidate of raw) {
    if (typeof candidate !== "string" || !candidate.trim()) {
      throw new InvalidRequestError("fetch_auto requires an absolute http(s) URL");
    }
    const parsed = validateFetchTargetUrl(candidate, "fetch_auto");
    stripPageAnchor(parsed);
    const href = parsed.toString();
    if (!normalized.includes(href)) normalized.push(href);
  }
  return normalized;
}

export interface ExtractedBatchResult {
  pages: Map<string, NormalizedFetchPage>;
  errors: Map<string, NormalizedFetchPageError>;
}

/**
 * Extract canonical per-URL pages and errors from a multi-URL native REST fetch response.
 * Returns undefined when the adapter did not provide structured `batchPages` / `batchErrors`.
 */
export function extractBatchPages(
  output: unknown,
  requestedUrls: readonly string[],
): ExtractedBatchResult | undefined {
  if (!output || typeof output !== "object") return undefined;
  const structured = (output as {
    structuredContent?: { data?: { batchPages?: unknown; batchErrors?: unknown } };
  }).structuredContent?.data;
  const rawPages = Array.isArray(structured?.batchPages) ? structured.batchPages as NormalizedFetchPage[] : undefined;
  const rawErrors = Array.isArray(structured?.batchErrors) ? structured.batchErrors as NormalizedFetchPageError[] : undefined;
  if (!rawPages && !rawErrors) return undefined;

  const { match: matchRequested } = createRequestedUrlMatcher(requestedUrls);
  const pages = new Map<string, NormalizedFetchPage>();
  const errors = new Map<string, NormalizedFetchPageError>();

  for (const page of rawPages ?? []) {
    if (!page || typeof page !== "object" || typeof page.text !== "string") continue;
    const matched = matchRequested(page.url) ?? matchRequested(page.finalUrl);
    if (matched && !pages.has(matched)) {
      pages.set(matched, page);
    }
  }
  for (const err of rawErrors ?? []) {
    if (!err || typeof err !== "object" || typeof err.error !== "string") continue;
    const matched = matchRequested(err.url);
    if (matched && !pages.has(matched) && !errors.has(matched)) {
      errors.set(matched, err);
    }
  }
  return { pages, errors };
}

/** Wrap one page extracted from a native batch call into the exact single-URL tool result shape. */
export function wrapBatchPageResult(
  binding: ToolBinding,
  page: NormalizedFetchPage,
  meta: Record<string, unknown>,
  rawBatchOutput?: unknown,
): unknown {
  const route: Route = {
    provider: binding.provider,
    tool: binding.exposed.name,
    upstreamTool: binding.upstreamName,
  };
  const formatted = formatExtractedPage({
    url: page.finalUrl ?? page.url,
    body: page.text,
    ...(page.title ? { title: page.title } : {}),
    ...(page.date ? { date: page.date } : {}),
    ...(page.links?.length ? { links: page.links } : {}),
  });
  const baseMeta = (rawBatchOutput as { _meta?: { searchToolkit?: Record<string, unknown> } } | undefined)?._meta?.searchToolkit;
  const data = {
    text: formatted,
    ...(page.truncated ? { truncated: true } : {}),
    ...(page.coverage ? { coverage: page.coverage } : {}),
    ...(page.excerptOnly ? { excerptOnly: true } : {}),
    ...(page.title ? { title: page.title } : {}),
    ...(page.date ? { date: page.date } : {}),
    url: page.finalUrl ?? page.url,
  };
  return {
    content: [
      routeBlock(route, meta),
      { type: "text", text: formatted },
    ],
    structuredContent: {
      route,
      searchAuto: meta,
      result: {
        provider: binding.provider,
        tool: binding.exposed.name,
        route,
        data,
      },
    },
    _meta: {
      searchToolkit: {
        ...(baseMeta ?? {}),
        route,
        auto: meta,
      },
    },
  };
}

export function combineBatchFetch(
  urls: string[],
  settled: PromiseSettledResult<unknown>[],
  quality: AutoQuality,
): unknown {
  const routes: Array<Route & { url: string }> = [];
  const failed: Array<{ url: string; error: string }> = [];
  const pages: Array<FetchPage & { url: string }> = [];
  const sections: string[] = [];
  const summary = ["Batch summary"];
  settled.forEach((outcome, index) => {
    const url = urls[index] as string;
    if (outcome.status === "rejected") {
      failed.push({ url, error: cleanError(outcome.reason) });
      summary.push(`${index + 1}. ${url} [error] ${safeSlice(cleanError(outcome.reason).replace(/\s+/g, " "), 0, 120)}`);
      sections.push(`=== [${index + 1}/${urls.length}] ${url} [error] ===\n${cleanError(outcome.reason)}`);
      return;
    }
    const value = outcome.value as {
      content?: Array<{ type: string; text?: string }>;
      structuredContent?: { route?: Route; searchAuto?: { page?: FetchPage; stale?: boolean; readChars?: number; totalChars?: number } };
    };
    const route: Route = value?.structuredContent?.route ?? { provider: "unknown", tool: "fetch_auto", upstreamTool: "fetch_auto" };
    routes.push({ url, ...route });
    const page = value.structuredContent?.searchAuto?.page ?? { status: "readable" };
    pages.push({ url, ...page });
    const text = bodyText(value);
    const meta = value.structuredContent?.searchAuto;
    const resume = page.cursor ? ` cursor="${page.cursor}"` : "";
    summary.push(`${index + 1}. ${url} [${page.status}${meta?.stale ? ", stale" : ""}] ${meta?.readChars ?? text.length}/${meta?.totalChars ?? text.length} chars${resume}`);
    sections.push(`=== [${index + 1}/${urls.length}] ${url} (${route.provider}, ${page.status}) ===\n${text}`);
  });
  if (routes.length === 0) {
    throw new Error(`fetch_auto failed for all ${urls.length} URLs: ${failed.map((f) => `${f.url}: ${f.error}`).join("; ")}`);
  }
  const primaryRoute = routes[0] as Route & { url: string };
  const partial = pages.filter((page) => page.status === "partial").map((page) => page.url);
  const succeeded = pages.filter((page) => page.status === "readable").length;
  const auto = { mode: "fetch", quality, batch: { total: urls.length, succeeded, partial, routes, pages, failed } };
  return {
    content: [
      routeBlock(primaryRoute, auto),
      { type: "text", text: [summary.join("\n"), ...sections].join("\n\n") },
    ],
    structuredContent: { route: primaryRoute, searchAuto: auto, result: { urls, routes, pages: pages.map(({ cursor: _cursor, ...legacy }) => legacy), failed } },
    _meta: { searchToolkit: { route: primaryRoute, auto } },
  };
}

function normalizeHeadingTitle(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~]/g, "")
    .replace(/\s+(?:#+|¶)\s*$/, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function headingMatchTier(rawTitle: string, needle: string, boundaryRe: RegExp | undefined): number {
  const title = normalizeHeadingTitle(rawTitle);
  if (!title) return 0;
  if (title === needle) return 3;
  if (boundaryRe && boundaryRe.test(title)) return 2;
  if (title.includes(needle)) return 1;
  return 0;
}

function isSetextTitleCandidate(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (/^(?:#{1,6}\s|>|[-*+]\s|\d+\.\s|\||(?:[-*_]\s*){3,}$)/.test(trimmed)) return false;
  return true;
}

export interface DocumentHeading {
  title: string;
  level: number;
  offset: number;
  bodyStart: number;
  chars: number;
}

interface Span { start: number; end: number }

/** Offsets refer to the original UTF-16 string, including CRLF. A section includes its descendants. */
function parseDocument(text: string) {
  const headings: DocumentHeading[] = [];
  const protectedSpans: Span[] = [];
  const stack: DocumentHeading[] = [];
  const lines = text.match(/[^\r\n]*(?:\r\n?|\n|$)/g) ?? [];
  let offset = 0;
  let fence: { marker: string; start: number } | undefined;
  let table: Span | undefined;
  const metadata = text.match(/^(?:(?:# [^\n]*\n)?URL:[^\n]*\n\s*)?\uFEFF?---[ \t]*\r?\n[\s\S]*?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/)?.[0];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const start = offset;
    offset += raw.length;
    const line = raw.trimEnd();
    if (metadata && start < metadata.length) continue;
    const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (fence) {
      if (marker?.startsWith(fence.marker) && line.trim() === marker) {
        protectedSpans.push({ start: fence.start, end: offset });
        fence = undefined;
      }
      continue;
    }
    if (marker) {
      fence = { start, marker };
      continue;
    }
    const next = lines[i + 1]?.trimEnd();
    if (table && line.includes("|")) {
      table.end = offset;
      continue;
    }
    table = undefined;
    if (line.includes("|") && next?.includes("|") && /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(next)) {
      table = { start, end: offset };
      protectedSpans.push(table);
      continue;
    }
    const atx = line.match(/^ {0,3}(#{1,6})\s+(.+?)(?:\s+#+)?$/);
    const setext = next && /^ {0,3}(={2,}|-{2,})$/.test(next) && isSetextTitleCandidate(line);
    const bold = line.match(/^ {0,3}(\*\*|__)(\S.{0,148}?)\1$/);
    const level = atx?.[1]?.length ?? (setext ? (next!.trimStart().startsWith("=") ? 1 : 2) : bold ? 3 : 0);
    if (!level) continue;
    const title = (atx?.[2] ?? bold?.[2] ?? line).trim();
    if (setext) offset += lines[++i]!.length;
    while (stack.length && stack.at(-1)!.level >= level) {
      const previous = stack.pop()!;
      previous.chars = start - previous.offset;
    }
    const heading = { title, level, offset: start, bodyStart: offset, chars: text.length - start };
    headings.push(heading);
    stack.push(heading);
  }
  if (fence) protectedSpans.push({ start: fence.start, end: text.length });
  return { headings, protectedSpans, introStart: metadata?.length ?? 0 };
}

export function extractDocumentOutline(text: string): DocumentHeading[] {
  return parseDocument(text).headings;
}

function outlineRows(headings: DocumentHeading[]): string {
  const levels: number[] = [];
  return headings.map(({ title, offset, chars, level }, i) => {
    while (levels.length && levels.at(-1)! >= level) levels.pop();
    levels.push(level);
    return `${"  ".repeat(levels.length - 1)}${i + 1}. ${safeSlice(title, 0, 120)} (${chars} chars, @${offset})`;
  }).join("\n");
}

function renderOutline(text: string, maxChars: number): string {
  const { headings, introStart } = parseDocument(text);
  const first = headings[0];
  const lead = text.slice(introStart, first?.offset).trim() || (first
    ? text.slice(first.bodyStart, headings[1]?.offset).trim() : "");
  const intro = safeSlice(lead, 0, Math.min(320, Math.floor(maxChars / 3)));
  const rows = headings.length ? outlineRows(headings) : 'No headings found. Use find with a keyword or view="content" to read the text.';
  return safeSlice([`Outline (${text.length} chars)`, intro, rows].filter(Boolean).join("\n\n"), 0, maxChars);
}

function tokens(value: string): Set<string> {
  const result = new Set<string>();
  for (const word of value.toLowerCase().match(/[a-z0-9]+|\p{Script=Han}+/gu) ?? []) {
    if (word.length < 2 || /^[a-z0-9]/.test(word)) result.add(word);
    else for (let i = 1; i < word.length; i++) result.add(word.slice(i - 1, i + 1));
  }
  return result;
}

function coverage(query: Set<string>, value: string): number {
  if (!query.size) return 0;
  const words = tokens(value);
  let matches = 0;
  for (const word of words) if (query.has(word)) matches++;
  return matches / query.size;
}

function rankedHeadings(headings: DocumentHeading[], needle: string) {
  const terms = tokens(needle);
  const boundary = new RegExp(`${/^[a-z0-9]/.test(needle) ? "(?<![a-z0-9])" : ""}${escapeRegExp(needle)}${/[a-z0-9]$/.test(needle) ? "(?![a-z0-9])" : ""}`, "i");
  return headings.map((heading, index) => {
    const tier = headingMatchTier(heading.title, needle, boundary);
    const score = tier || coverage(terms, heading.title) * 0.95;
    return { heading, index, score };
  }).sort((a, b) => b.score - a.score || Number(a.heading.level === 1) - Number(b.heading.level === 1) || a.index - b.index);
}

export interface SectionSelection {
  text: string;
  reachesDocumentEnd: boolean;
  matchKind: "heading" | "keyword";
  matchedHeading?: string;
  otherMatches?: string[];
  headings: DocumentHeading[];
}

export function filterTextBySection(text: string, sectionQuery: string): SectionSelection | undefined {
  const needle = sectionQuery.trim().toLowerCase().replace(/\s+/g, " ");
  if (!needle) return undefined;
  const headings = extractDocumentOutline(text);
  const matches = rankedHeadings(headings, needle).filter(({ score }) => score >= 0.6);
  if (matches.length) {
    const { heading, index } = matches.find(({ heading: h }) => text.slice(h.bodyStart, h.offset + h.chars).trim()) ?? matches[0]!;
    let end = heading.offset + heading.chars;
    // Some documentation generators emit empty sibling headings for tabs above the shared example.
    for (let i = index + 1; heading.level >= 3 && headings[i]?.level === heading.level; i++) {
      const tab = headings[i]!;
      if (text.slice(headings[i - 1]!.bodyStart, tab.offset).trim()) break;
      end = tab.offset + tab.chars;
    }
    const otherMatches = matches.filter((m) => m.index !== index).slice(0, 5).map((m) => m.heading.title);
    return { text: text.slice(heading.offset, end).trim(), reachesDocumentEnd: end === text.length,
      matchKind: "heading", matchedHeading: heading.title,
      ...(otherMatches.length ? { otherMatches } : {}), headings };
  }
  const blocks = text.split(/(?:\r?\n){2,}/);
  const picked = new Set<number>();
  blocks.forEach((block, i) => {
    if (!block.toLowerCase().includes(needle)) return;
    for (let j = Math.max(0, i - 1); j <= Math.min(blocks.length - 1, i + 3); j++) picked.add(j);
  });
  return picked.size ? { text: [...picked].map((i) => blocks[i]).join("\n\n"), reachesDocumentEnd: picked.has(blocks.length - 1),
    matchKind: "keyword", headings } : undefined;
}

function sectionMiss(text: string, section: string): string {
  const headings = extractDocumentOutline(text);
  const ranked = rankedHeadings(headings, section.trim().toLowerCase());
  const top = headings.filter((h) => h.level <= 2);
  const suggestions = ranked[0]?.score ? ranked.slice(0, 5).map((r) => r.heading)
    : (top.length ? top : headings).slice(0, 8);
  return `Section not found in the returned text.\nClosest headings\n${outlineRows(suggestions) || "(no headings)"}\nTry view="outline", find with a shorter keyword, or omit section.`;
}

export function findInDocument(text: string, query: string, maxChars: number): string {
  const needle = query.trim().toLowerCase();
  const terms = tokens(needle);
  const headings = extractDocumentOutline(text);
  const hits: number[] = [];
  const literal = needle ? new RegExp(escapeRegExp(needle), "giu") : undefined;
  const record = (pos: number) => {
    if (!hits.length || pos - hits.at(-1)! >= 320) hits.push(pos);
  };
  if (literal) {
    for (const match of text.matchAll(literal)) {
      record(match.index);
      if (hits.length === 8) break;
    }
  }
  // Try overlapping windows when a literal search misses, including phrases broken across lines.
  if (!hits.length && terms.size) {
    for (let start = 0; start < text.length; start += 120) {
      const chunk = text.slice(start, start + 240).toLowerCase();
      if (coverage(terms, chunk) < 0.65) continue;
      const first = Math.min(...[...tokens(chunk)].filter((word) => terms.has(word)).map((word) => chunk.indexOf(word)));
      record(start + first);
      if (hits.length === 8) break;
    }
  }
  if (!hits.length) return 'No matches found. Try a shorter keyword or view="outline".';
  const count = Math.min(hits.length, Math.max(1, Math.floor(maxChars / 180)));
  const budget = Math.floor((maxChars + 2) / count) - 2;
  const path: DocumentHeading[] = [];
  let index = 0;
  return hits.slice(0, count).map((pos, i) => {
    while (headings[index] && headings[index]!.offset <= pos) {
      const h = headings[index++]!;
      while (path.length && path.at(-1)!.level >= h.level) path.pop();
      path.push(h);
    }
    const breadcrumb = safeSlice(path.map((h) => h.title).join(" > ") || "Document", 0, Math.min(160, Math.floor(budget / 3)));
    const width = Math.min(900, Math.max(1, budget - breadcrumb.length - 48));
    const from = Math.max(0, pos - Math.floor(width / 3), i > 0 ? Math.ceil((hits[i - 1]! + pos) / 2) : 0);
    const start = text.length - safeSlice(text, from).length;
    const end = i + 1 < count ? Math.min(start + width, Math.floor((pos + hits[i + 1]!) / 2)) : start + width;
    const passage = safeSlice(text, start, end);
    return `[Match ${i + 1}/${count} | ${breadcrumb} | @${start}..${start + passage.length}]\n${passage}`;
  }).join("\n\n");
}

function documentText(output: unknown, section?: string): string {
  const blocks = bodyBlocks(output).filter((block) => block?.type === "text" && typeof block.text === "string");
  return blocks.map((block) => block.text).join(section ? "\n\n" : "");
}

export function selectedText(output: unknown, section?: string): string | undefined {
  const text = documentText(output, section);
  return section ? filterTextBySection(text, section)?.text : text;
}

/** Redistribute the unused share of every short page evenly across remaining pages within the total cap. */
export function allocatePageBudgets(lengths: number[], total: number): number[] {
  const budgets = lengths.map(() => 0);
  const sorted = lengths.map((length, i) => ({ length, i })).sort((a, b) => a.length - b.length);
  sorted.forEach(({ length, i }, index) => {
    const share = Math.floor(total / (sorted.length - index));
    budgets[i] = Math.min(length, share);
    total -= budgets[i]!;
  });
  return budgets;
}

function pageEnd(text: string, start: number, maxChars: number, spans: Span[]): number {
  let end = start + safeSlice(text, start, start + maxChars).length;
  if (end >= text.length) return end;
  const span = spans.find((s) => s.start < end && s.end > end);
  if (span && span.start >= start + Math.floor(maxChars * 0.35)) return span.start;
  if (span) {
    const line = text.lastIndexOf("\n", end - 1) + 1;
    return line > start ? line : end;
  }
  const paragraph = text.lastIndexOf("\n\n", end - 2) + 2;
  if (paragraph >= start + maxChars * 0.82 && !spans.some((s) => s.start < paragraph && s.end > paragraph)) end = paragraph;
  return end;
}

/** A capped reader may return a larger prefix next time. A full reader must reproduce the entire selection. */
function pageDigest(output: unknown, context: TruncateHintContext, section: string | undefined, text: string, offset: number): string {
  const route = (output as { structuredContent?: { route?: Route } }).structuredContent?.route;
  const identity = [context.url, route?.provider, route?.tool, section, offset, context.fullDocument === true];
  return createHash("sha256")
    .update(JSON.stringify(identity))
    .update(context.fullDocument ? text : text.slice(0, offset), "utf16le")
    .digest("hex");
}

function pageNotice(output: object, status: FetchPage["status"], message: string): unknown {
  const structured = (output as { structuredContent?: Record<string, unknown> }).structuredContent;
  const notice = {
    ...output,
    content: [{ type: "text", text: message }],
    ...(structured ? { structuredContent: { ...structured, result: null } } : {}),
  };
  return updateAutoMetadata(notice, { page: { status } });
}

function buildTruncationHint(
  dropped: number,
  page: FetchPage,
  isBatch: boolean,
  section: string | undefined,
  readerLimit: number | undefined,
): string {
  if (page.status === "partial" && !page.nextOffset) return `…[partial response trimmed by ${dropped} characters]`;
  const label = section ? ` in section "${section}"` : "";
  const count = readerLimit === undefined ? `${dropped} more characters`
    : dropped ? `at least ${dropped}+ more chars (reader capped)` : `reader capped at ${readerLimit} chars`;
  const prefix = `…[truncated: ${count}${label}; `;
  if (page.nextOffset === undefined) return `${prefix}raise maxChars to read further]`;
  const action = isBatch ? "re-fetch this single URL with" : "pass";
  const selection = section ? `${isBatch ? " and" : " with"} section="${section}"` : "";
  const guard = page.continuation ? ` and continuation=${page.continuation}` : "";
  const cursor = page.cursor ? ` or cursor="${page.cursor}"` : "";
  return `${prefix}${action} offset=${page.nextOffset}${selection}${guard}${cursor} or raise maxChars to read further]`;
}

function normalizeTrailingLinks(text: string | undefined, includeLinks: boolean, active: boolean): { text: string | undefined; stripped: boolean } {
  if (!text) return { text, stripped: false };
  const links = text.match(/\r?\n\r?\nLinks:\r?\n((?:(?:- )?(?:https?:\/\/|\[)[^\n]*(?:\n|$))+)$/i);
  if (!links || !active) return { text, stripped: false };
  const unique = new Map<string, string>();
  for (const line of includeLinks ? links[1]!.trim().split(/\r?\n/) : []) {
    const url = line.match(/https?:\/\/[^\s)]+/)?.[0] ?? line;
    if (!unique.has(url)) unique.set(url, line);
    if (unique.size >= 50) break;
  }
  return {
    text: text.slice(0, links.index) + (includeLinks ? `\n\nLinks:\n${[...unique.values()].join("\n")}` : ""),
    stripped: true,
  };
}

/** Apply continuation checks after sharing the raw read, separately for each caller. */
export function truncateBody(
  output: unknown,
  maxChars: number,
  options: TruncateOptions = {},
  status?: "readable" | "partial",
  hintContext: TruncateHintContext = {},
): unknown {
  if (!output || typeof output !== "object") return output;
  const record = output as { content?: unknown };
  if (!Array.isArray(record.content)) return output;
  const baseOffset = options.offset && options.offset > 0 ? Math.floor(options.offset) : 0;
  const section = options.section?.trim() || undefined;
  const document = documentText(output, section);
  const selected = section ? filterTextBySection(document, section) : undefined;
  let text = section ? selected?.text : document;
  if (text !== undefined && (options.view === "outline" || options.find)) {
    const rendered = options.find ? findInDocument(text, options.find, maxChars) : renderOutline(text, maxChars);
    const partial = hintContext.prefixOnly || hintContext.readerCapped || status === "partial";
    return updateAutoMetadata({ ...record, content: [{ type: "text", text: rendered }] }, {
      view: options.view, find: options.find, page: { status: partial ? "partial" : "readable" },
      ...(hintContext.isBatch ? { readChars: rendered.length, totalChars: text.length } : {}),
    });
  }
  const shouldNormalizeLinks = Boolean(options.includeLinks || baseOffset > 0 || (text !== undefined && text.length > maxChars));
  const normalizedLinks = normalizeTrailingLinks(text, options.includeLinks === true, shouldNormalizeLinks);
  text = normalizedLinks.text;
  const links = normalizedLinks.stripped;
  let expected = options.continuation;
  if (!expected && baseOffset && hintContext.previous) {
    // Older clients pass only the offset. Compare the prior cached prefix when widening the read.
    const previousRaw = selectedText(hintContext.previous, section);
    const previous = normalizeTrailingLinks(
      previousRaw,
      options.includeLinks === true,
      Boolean(options.includeLinks || baseOffset > 0 || (previousRaw !== undefined && previousRaw.length > maxChars)),
    ).text;
    if (previous && previous.length >= baseOffset) {
      expected = pageDigest(hintContext.previous, hintContext, section, previous, baseOffset);
    }
  }
  if (expected && (status !== "readable" || text === undefined || text.length < baseOffset
    || pageDigest(output, hintContext, section, text, baseOffset) !== expected)) {
    return pageNotice(output, "changed", "Unable to verify the previous page. Restart at offset 0 without continuation.");
  }
  if (text === undefined) {
    const partial = hintContext.prefixOnly || hintContext.readerCapped || status === "partial";
    return pageNotice(output, partial ? "partial" : "section-not-found",
      sectionMiss(document, section ?? "") + (partial ? "\nThe reader returned only part of the document." : ""));
  }
  const cappedSelection = hintContext.readerCapped && (!section || selected?.reachesDocumentEnd);
  // Offsets are relative to the selection, but the next reader request starts at the document's beginning.
  const readerCapped = cappedSelection && fetchBudget(maxChars, { ...options, offset: text.length }) > document.length;
  if (baseOffset >= text.length && baseOffset > 0 && status === "readable") {
    if (hintContext.prefixOnly || cappedSelection) return pageNotice(output, "partial", "The requested offset is beyond the available prefix. The reader truncated this document.");
    return pageNotice(output, "end", "Offset reached the end of the returned text.");
  }

  const start = text.length - safeSlice(text, baseOffset).length;
  const parsed = start + maxChars < text.length ? parseDocument(text) : undefined;
  const end = parsed ? pageEnd(text, start, Math.max(0, Math.floor(maxChars)), parsed.protectedSpans) : text.length;
  const slice = text.slice(start, end);
  const dropped = text.length - end;
  const exhausted = cappedSelection && !readerCapped && !dropped;
  const page: FetchPage = hintContext.prefixOnly || exhausted ? { status: "partial", truncated: true } : { status: status ?? "readable" };
  if ((dropped > 0 || readerCapped) && (status ?? "readable") === "readable" && slice.length > 0) {
    page.nextOffset = end;
    if (hintContext.url) page.continuation = pageDigest(output, hintContext, section, text, end);
    const issued = page.continuation && hintContext.issueCursor ? hintContext.issueCursor(end, page.continuation) : undefined;
    if (issued) page.cursor = issued;
  }

  const content: unknown[] = isRouteContentBlock(record.content[0]) ? [record.content[0]] : [];
  const blocks = bodyBlocks(output);
  if (section || links) {
    if (slice) content.push({ type: "text", text: slice });
    content.push(...blocks.filter((block) => block?.type !== "text"));
  } else {
    let position = 0;
    for (const block of blocks) {
      if (block?.type !== "text" || typeof block.text !== "string") {
        content.push(block);
        continue;
      }
      const kept = safeSlice(block.text, start - position, end - position);
      if (kept) content.push({ ...block, text: kept });
      position += block.text.length;
    }
  }
  if (selected && (selected.matchKind === "keyword" || selected.otherMatches?.length)) {
    const notes: string[] = [];
    if (selected.matchKind === "keyword") notes.push("Section matched via keyword fallback (no heading matched directly)");
    if (selected.otherMatches?.length) {
      notes.push(`Other matching headings: ${selected.otherMatches.map((heading) => `"${heading}"`).join(", ")}`);
    }
    content.push({ type: "text", text: `[${notes.join("; ")}]` });
  }
  if (exhausted) {
    content.push({ type: "text", text: `…[reader capped at ${document.length} chars. No further text available in this window.]` });
  } else if (dropped > 0 || readerCapped) {
    const unread = parsed?.headings.filter((h) => h.offset >= end).slice(0, 12);
    if (unread?.length) content.push({ type: "text", text: `Remaining outline\n${outlineRows(unread)}` });
    content.push({
      type: "text",
      text: buildTruncationHint(dropped, page, hintContext.isBatch === true, hintContext.section?.trim() || section, readerCapped ? document.length : undefined),
    });
  }
  const clipped = { ...record, content };
  return status ? updateAutoMetadata(clipped, {
    page,
    ...(hintContext.isBatch ? { readChars: slice.length, totalChars: text.length } : {}),
    ...(selected ? { matchKind: selected.matchKind, matchedHeading: selected.matchedHeading, otherMatches: selected.otherMatches } : {}),
  }) : clipped;
}
