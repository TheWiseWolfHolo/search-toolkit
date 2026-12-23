import { createHash } from "node:crypto";
import { InvalidRequestError, TargetPageError, textOfContent } from "./errors.js";
import { bodyBlocks, cleanError, isRouteContentBlock, routeBlock, updateAutoMetadata, type Route } from "./provenance.js";
import { escapeRegExp } from "./regex.js";
import { formatExtractedPage, validateFetchTargetUrl } from "./rest/base.js";
import type { AutoQuality } from "./routes.js";
import { safeSlice } from "./shape.js";
import type { NormalizedFetchPage, NormalizedFetchPageError, ToolBinding } from "./types.js";
import { stripPageAnchor } from "./url-utils.js";

export interface TruncateOptions {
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
}

interface FetchPage {
  status: "readable" | "partial" | "end" | "section-not-found" | "changed";
  nextOffset?: number;
  continuation?: string;
  truncated?: true;
}

const MIN_FETCH_CHARS = 80;
const INTERSTITIAL_SHORT_MAX_CHARS = 1_500;
const SCRIPT_SHELL = /you need to enable javascript to run this app|please enable javascript to view this (?:page|site)/i;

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
  const title = body.slice(0, 100).split(/\r?\n/, 1)[0]?.replace(/^#{1,6}\s*/, "").trim();
  const match = title?.match(/^(?:HTTP\s+)?(401 Unauthorized|403 Forbidden|404 (?:Page )?Not Found|410 Gone|429 Too Many Requests|451 Unavailable For Legal Reasons|50[0234] (?:Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout))[.!]?$/i);
  return match ? Number(match[1]?.slice(0, 3)) : undefined;
}

export function fetchFailureStatus(text: string): number | undefined {
  return failureStatus(pageBody(text));
}

function usableBody(body: string, pdf: boolean): boolean {
  if (!body || body.includes("\0") || /^%PDF-/i.test(body)) return false;
  if (SCRIPT_SHELL.test(body) && body.replace(/\s+/g, " ").length < INTERSTITIAL_SHORT_MAX_CHARS) return false;
  // Whitespace padding and a source URL do not add information to a short document.
  if (body.length >= MIN_FETCH_CHARS) {
    let length = 0;
    for (const word of body.matchAll(/\S+/g)) {
      length += (length ? 1 : 0) + word[0].length;
      if (length >= MIN_FETCH_CHARS) return true;
    }
  }
  const content = body.replace(/https?:\/\/\S+/gi, "").replace(/\s+/g, " ").trim();
  if (/^(?:#*\s*)?(?:error|not found|page not found|no (?:content|text)|loading|failed to|unable to|invalid pdf|empty (?:page|document)|暂无内容|页面不存在|[45]\d\d\b)/i.test(content)) return false;
  if (/^```[^\n]*\n[\s\S]{8,}\n```/m.test(body) || /^\|.*\|.*\|\r?\n\|[ :|-]+\|\r?\n\|.+\|/m.test(body)) return true;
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
  return failureStatus(body) === undefined && usableBody(body, isPdfUrl(url));
}

export function isUsableFetchResult(output: unknown, url?: string): boolean {
  const usable = (text: string) => {
    const body = pageBody(text);
    const status = failureStatus(body);
    if (status !== undefined) {
      throw new TargetPageError(status === 403 ? "The site denied access or requires verification" : `Page returned an HTTP ${status} error document`, status);
    }
    return usableBody(body, isPdfUrl(url));
  };
  const structured = (output as {
    structuredContent?: {
      provider?: string;
      data?: {
        excerptOnly?: boolean;
        results?: Array<{ full_content?: unknown }>;
        pages?: Array<{ contents?: { full_page?: { markdown?: unknown; html?: unknown } } }>;
      };
      result?: {
        data?: { excerptOnly?: boolean };
      };
      extract_id?: string;
      results?: Array<{ full_content?: unknown }>;
      contents?: { full_page?: { markdown?: unknown; html?: unknown } };
    };
  } | undefined)?.structuredContent;
  if (structured?.data?.excerptOnly === true || structured?.result?.data?.excerptOnly === true) {
    return false;
  }
  if (structured?.provider === "parallel" || typeof structured?.extract_id === "string") {
    // Extract returns excerpts separately; their length does not make them the page body.
    const body = (structured.data?.results ?? structured.results)?.[0]?.full_content;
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

function canonicalBatchUrlKey(raw: string): string {
  try {
    const parsed = new URL(raw.trim());
    stripPageAnchor(parsed);
    return parsed.toString();
  } catch {
    return raw.trim();
  }
}

function slashNormalizedUrlKey(raw: string): string {
  try {
    const parsed = new URL(raw.trim());
    stripPageAnchor(parsed);
    if (parsed.pathname.length > 1) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, "");
    }
    return parsed.toString();
  } catch {
    return raw.trim().replace(/\/+$/, "");
  }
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

  const byCanonical = new Map<string, string>();
  const bySlashNormalized = new Map<string, string | null>();
  for (const req of requestedUrls) {
    byCanonical.set(canonicalBatchUrlKey(req), req);
    const slashKey = slashNormalizedUrlKey(req);
    bySlashNormalized.set(slashKey, bySlashNormalized.has(slashKey) ? null : req);
  }
  const matchRequested = (candidateUrl: string | undefined): string | undefined => {
    if (!candidateUrl) return undefined;
    if (requestedUrls.includes(candidateUrl)) return candidateUrl;
    const exact = byCanonical.get(canonicalBatchUrlKey(candidateUrl));
    if (exact) return exact;
    const relaxed = bySlashNormalized.get(slashNormalizedUrlKey(candidateUrl));
    return relaxed ?? undefined;
  };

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
  settled.forEach((outcome, index) => {
    const url = urls[index] as string;
    if (outcome.status === "rejected") {
      failed.push({ url, error: cleanError(outcome.reason) });
      sections.push(`=== [${index + 1}/${urls.length}] ${url} [error] ===\n${cleanError(outcome.reason)}`);
      return;
    }
    const value = outcome.value as {
      content?: Array<{ type: string; text?: string }>;
      structuredContent?: { route?: Route; searchAuto?: { page?: FetchPage } };
    };
    const route: Route = value?.structuredContent?.route ?? { provider: "unknown", tool: "fetch_auto", upstreamTool: "fetch_auto" };
    routes.push({ url, ...route });
    const page = value.structuredContent?.searchAuto?.page ?? { status: "readable" };
    pages.push({ url, ...page });
    const text = bodyText(value);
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
      { type: "text", text: sections.join("\n\n") },
    ],
    structuredContent: { route: primaryRoute, searchAuto: auto, result: { urls, routes, pages, failed } },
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

interface MarkdownHeading {
  line: number;
  bodyStart: number;
  level: number;
  title: string;
}

function filterTextBySection(text: string, sectionQuery: string): string | undefined {
  const normalized = text.replace(/\r\n?/g, "\n");
  const needle = sectionQuery.trim().toLowerCase().replace(/\s+/g, " ");
  const lines = normalized.split("\n");
  // Track fenced code blocks (and YAML frontmatter) so comments or dashes inside them are never headings.
  const headings: MarkdownHeading[] = [];
  let fenceChar: string | undefined;
  let fenceLen = 0;
  let startLine = 0;
  if (lines[0]?.trim() === "---") {
    for (let k = 1; k < lines.length; k += 1) {
      if (lines[k]?.trim() === "---") {
        startLine = k + 1;
        break;
      }
    }
  }
  for (let i = startLine; i < lines.length; i += 1) {
    const raw = lines[i] ?? "";
    const fence = raw.match(/^\s*(`{3,}|~{3,})/);
    if (fence?.[1]) {
      const marker = fence[1];
      if (!fenceChar) {
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && /^\s*(?:`{3,}|~{3,})\s*$/.test(raw)) {
        fenceChar = undefined;
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar) continue;
    const atx = raw.match(/^\s{0,3}(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/);
    if (atx?.[1] && atx[2]) {
      headings.push({ line: i, bodyStart: i + 1, level: atx[1].length, title: atx[2] });
      continue;
    }
    const nextLine = lines[i + 1];
    if (nextLine !== undefined && isSetextTitleCandidate(raw)) {
      const setext = nextLine.match(/^\s{0,3}(={2,}|-{2,})\s*$/);
      if (setext?.[1]) {
        const level = setext[1][0] === "=" ? 1 : 2;
        headings.push({ line: i, bodyStart: i + 2, level, title: raw.trim() });
        i += 1;
      }
    }
  }

  const startsLatin = /^[a-z0-9]/.test(needle);
  const endsLatin = /[a-z0-9]$/.test(needle);
  const boundaryRe = needle && (startsLatin || endsLatin)
    ? new RegExp(`${startsLatin ? "(?<![a-z0-9])" : ""}${escapeRegExp(needle)}${endsLatin ? "(?![a-z0-9])" : ""}`, "i")
    : undefined;

  const matching = headings
    .map((heading, idx) => ({ heading, idx, tier: headingMatchTier(heading.title, needle, boundaryRe) }))
    .filter(({ tier }) => tier > 0);

  if (matching.length > 0) {
    const sectionBounds = (idx: number, includeSiblingTabs: boolean): { start: number; end: number; bodyChars: number } => {
      const start = headings[idx]!;
      let endLine = lines.length;
      let sawBody = false;
      for (let j = idx + 1; j < headings.length; j += 1) {
        const next = headings[j]!;
        const between = lines.slice(headings[j - 1]!.bodyStart, next.line).join("\n").trim();
        if (between.length > 0) sawBody = true;
        if (next.level <= start.level) {
          if (includeSiblingTabs && !sawBody && next.level === start.level && start.level >= 3) {
            continue;
          }
          endLine = next.line;
          break;
        }
      }
      const bodyChars = lines.slice(start.bodyStart, endLine).join("\n").trim().length;
      return { start: start.line, end: endLine, bodyChars };
    };
    const evaluated = matching.map(({ heading, idx, tier }) => ({
      heading,
      idx,
      tier,
      strict: sectionBounds(idx, false),
    }));
    // Prefer non-empty section, then higher match specificity (exact > word-boundary > substring),
    // then sub-headings (level >= 2) over H1 page titles, then document order.
    evaluated.sort((a, b) =>
      ((b.strict.bodyChars > 0 ? 1 : 0) - (a.strict.bodyChars > 0 ? 1 : 0))
      || (b.tier - a.tier)
      || ((b.heading.level >= 2 ? 1 : 0) - (a.heading.level >= 2 ? 1 : 0))
      || (a.idx - b.idx),
    );
    const chosen = evaluated[0]!;
    const bounds = chosen.strict.bodyChars > 0 ? chosen.strict : sectionBounds(chosen.idx, true);
    return lines.slice(bounds.start, bounds.end).join("\n").trim();
  }

  const blocks = normalized.split(/\n{2,}/);
  const matchingIndices: number[] = [];
  blocks.forEach((block, index) => {
    if (block.toLowerCase().includes(needle)) matchingIndices.push(index);
  });
  if (matchingIndices.length === 0) return undefined;
  const picked = new Set<number>();
  for (const hit of matchingIndices) {
    for (let idx = Math.max(0, hit - 1); idx <= Math.min(blocks.length - 1, hit + 3); idx += 1) {
      picked.add(idx);
    }
  }
  return Array.from(picked)
    .sort((a, b) => a - b)
    .map((idx) => blocks[idx])
    .join("\n\n");
}

export function selectedText(output: unknown, section?: string): string | undefined {
  const blocks = bodyBlocks(output).filter((block) => block?.type === "text" && typeof block.text === "string");
  const text = blocks.map((block) => block.text).join(section ? "\n\n" : "");
  return section ? filterTextBySection(text, section) : text;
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
): string {
  if (page.status === "partial" && !page.nextOffset) return `…[partial response trimmed by ${dropped} characters]`;
  const label = section ? ` in section "${section}"` : "";
  const prefix = `…[truncated: ${dropped} more characters${label}; `;
  if (page.nextOffset === undefined) return `${prefix}raise maxChars to read further]`;
  const action = isBatch ? "re-fetch this single URL with" : "pass";
  const selection = section ? `${isBatch ? " and" : " with"} section="${section}"` : "";
  const guard = page.continuation ? (isBatch ? ` and continuation=${page.continuation}` : " and page.continuation") : "";
  return `${prefix}${action} offset=${page.nextOffset}${selection}${guard} or raise maxChars to read further]`;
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
  const text = selectedText(output, section);
  let expected = options.continuation;
  if (!expected && baseOffset && hintContext.previous) {
    // Older clients pass only the offset. Compare the prior cached prefix when widening the read.
    const previous = selectedText(hintContext.previous, section);
    if (previous && previous.length >= baseOffset) {
      expected = pageDigest(hintContext.previous, hintContext, section, previous, baseOffset);
    }
  }
  if (expected && (status !== "readable" || text === undefined || text.length < baseOffset
    || pageDigest(output, hintContext, section, text, baseOffset) !== expected)) {
    return pageNotice(output, "changed", "Unable to verify the previous page. Restart at offset 0 without continuation.");
  }
  if (text === undefined) {
    if (hintContext.prefixOnly) return pageNotice(output, "partial", "Section not found in the available prefix. The reader truncated this document.");
    return pageNotice(output, status === "partial" ? "partial" : "section-not-found", "Section not found in the returned text.");
  }
  if (baseOffset >= text.length && baseOffset > 0 && status === "readable") {
    if (hintContext.prefixOnly) return pageNotice(output, "partial", "The requested offset is beyond the available prefix. The reader truncated this document.");
    return pageNotice(output, "end", "Offset reached the end of the returned text.");
  }

  const start = text.length - safeSlice(text, baseOffset).length;
  const slice = safeSlice(text, start, start + Math.max(0, Math.floor(maxChars)));
  const end = start + slice.length;
  const dropped = text.length - end;
  const page: FetchPage = hintContext.prefixOnly ? { status: "partial", truncated: true } : { status: status ?? "readable" };
  if (dropped > 0 && (status ?? "readable") === "readable" && slice.length > 0) {
    page.nextOffset = end;
    if (hintContext.url) page.continuation = pageDigest(output, hintContext, section, text, end);
  }

  const content: unknown[] = isRouteContentBlock(record.content[0]) ? [record.content[0]] : [];
  const blocks = bodyBlocks(output);
  if (section) {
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
  if (dropped > 0) {
    content.push({
      type: "text",
      text: buildTruncationHint(dropped, page, hintContext.isBatch === true, hintContext.section?.trim() || section),
    });
  }
  const clipped = { ...record, content };
  return status ? updateAutoMetadata(clipped, { page }) : clipped;
}
