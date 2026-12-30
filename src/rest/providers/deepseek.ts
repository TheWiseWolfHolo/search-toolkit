import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { InvalidRequestError, keyFaultStatusFromToolText, TargetPageError } from "../../errors.js";
import { redact } from "../../provenance.js";
import { safeSlice } from "../../shape.js";
import type { ProviderConfig, SearchItem } from "../../types.js";
import {
  cleanDomains, formatExtractedPage, searchTool, timeoutOf,
  validateFetchTargetUrl as validateBaseFetchTargetUrl,
  type RestAdapter, type RestAdapterContext,
} from "../base.js";
import { postProviderJson, resolveProviderEndpoint, type HttpErrorContext } from "../http.js";
import {
  arrayArg, DEFAULT_ITEM_TEXT_CHARS, numberArg, objectRecord, pickDate, stringArg, stringValue,
} from "../normalize.js";
import {
  assertDateRange, ISO_DATE_PROP, READ_ONLY_OPEN, requireNonBlankQuery, validateIsoCalendarDate,
} from "../schema.js";

const DEEPSEEK_ROOT = "https://api.deepseek.com";
const DEEPSEEK_KNOWN_SUFFIXES = ["/v1/tools/search", "/v1/tools/fetch", "/v1"] as const;

export const DEEPSEEK_MAX_QUERY_CODEPOINTS = 128;
const NEED_CONTENT_MAX_CHARS = 32_000;

const KEY_AUTH_OR_QUOTA_TEXT = /(?:invalid|missing|expired|revoked)\s+(?:api[\s_-]?key|access[\s_-]?token)|api[\s_-]?key\s+(?:is\s+)?(?:invalid|missing|not\s+(?:valid|found))|account\s+(?:suspended|disabled|banned)|authentication\s+(?:failed|required)|insufficient[\s_-]+(?:balance|credits?|funds)|balance\s+(?:is\s+)?(?:insufficient|too\s+low|exhausted)|out[\s_-]+of[\s_-]+credits?|payment[\s_-]+required/i;

export const DEEPSEEK_SEARCH_PROPERTIES: Record<string, unknown> = {
  limit: { type: "integer", minimum: 1, maximum: 50, default: 10, description: "Number of results (1-50)" },
  oriQuestion: { type: "string", maxLength: 128, description: "Optional original user question (<=128 chars) for reranking" },
  needContent: { type: "boolean", default: false, description: "Include fuller page text alongside summaries when available" },
  localization: { type: "string", description: "Optional IPv4/IPv6 address for regional search localization" },
  includeDomains: { type: "array", maxItems: 10, items: { type: "string" }, description: "Compiled into site: operators (within 128-char query limit)" },
  excludeDomains: { type: "array", maxItems: 10, items: { type: "string" }, description: "Compiled into -site: operators (within 128-char query limit)" },
  languages: { type: "array", maxItems: 5, items: { type: "string" }, description: "Compiled into lang: operators (e.g. [\"zh\"], [\"en\"])" },
  afterDate: { ...ISO_DATE_PROP("Compiled into after:YYYY-MM-DD"), format: "date" },
  beforeDate: { ...ISO_DATE_PROP("Compiled into before:YYYY-MM-DD"), format: "date" },
};

export interface DeepSeekSearchItem extends SearchItem {
  rerankScore?: number;
  authority?: number;
  siteName?: string;
}

export interface PreparedDeepSeekSearch {
  query: string;
  count: number;
  needContent: boolean;
  oriQuestion?: string;
  localization?: string;
}

const FETCH_TOOL: Tool = {
  name: "deepseek_fetch",
  title: "DeepSeek Fetch",
  description: "Read one public http(s) URL as clean Markdown through DeepSeek's official /v1/tools/fetch API.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", minLength: 1, maxLength: 8192, description: "Public http(s) URL without embedded credentials" },
    },
    required: ["url"],
    additionalProperties: false,
  },
  annotations: READ_ONLY_OPEN,
};

/** Count Unicode code points (DeepSeek enforces a 128 code-point limit on search queries). */
export function unicodeLength(text: string): number {
  return Array.from(text).length;
}

/** Build a DeepSeek search query with optional native site:/lang:/after:/before: operators. */
export function buildDeepSeekQuery(args: Record<string, unknown>): string {
  const parts = [stringArg(args, "query").trim()];
  const include = cleanDomains(arrayArg(args, "includeDomains"));
  const exclude = cleanDomains(arrayArg(args, "excludeDomains"));
  if (include.length === 1) parts.push(`site:${include[0]}`);
  else if (include.length > 1) parts.push(`(${include.map((d) => `site:${d}`).join(" OR ")})`);
  for (const domain of exclude) parts.push(`-site:${domain}`);
  const languages = arrayArg(args, "languages")
    .map((lang) => lang.replace(/\s+/g, "").toLowerCase())
    .filter(Boolean);
  if (languages.length) parts.push(`lang:${languages.join(",")}`);
  const rawAfter = stringArg(args, "afterDate").trim();
  const rawBefore = stringArg(args, "beforeDate").trim();
  const afterDate = rawAfter ? validateIsoCalendarDate(rawAfter, "afterDate") : undefined;
  const beforeDate = rawBefore ? validateIsoCalendarDate(rawBefore, "beforeDate") : undefined;
  assertDateRange(afterDate, beforeDate, "afterDate", "beforeDate");
  if (afterDate) parts.push(`after:${afterDate}`);
  if (beforeDate) parts.push(`before:${beforeDate}`);
  return parts.filter(Boolean).join(" ").trim();
}

/** Validate and normalize DeepSeek search arguments shared by direct DeepSeek and Vercel Gateway adapters. */
export function prepareDeepSeekSearch(
  args: Record<string, unknown>,
  config: ProviderConfig | undefined,
  toolName: string,
): PreparedDeepSeekSearch {
  requireNonBlankQuery(args, "query", toolName);
  const query = buildDeepSeekQuery(args);
  if (!query) throw new InvalidRequestError(`${toolName} requires a non-empty query`);
  if (unicodeLength(query) > DEEPSEEK_MAX_QUERY_CODEPOINTS) {
    throw new InvalidRequestError(
      `${toolName} query exceeds DeepSeek's ${DEEPSEEK_MAX_QUERY_CODEPOINTS}-character limit (${unicodeLength(query)} chars)`,
    );
  }
  const count = Math.min(50, Math.max(1, Math.round(numberArg(args, "limit", 10))));
  const needContent = args.needContent === true;
  const rawOri = stringArg(args, "oriQuestion").trim();
  const oriQuestion = rawOri ? Array.from(rawOri).slice(0, DEEPSEEK_MAX_QUERY_CODEPOINTS).join("") : undefined;
  const localization = stringArg(args, "localization").trim()
    || (typeof config?.options?.localization === "string" ? config.options.localization.trim() : "")
    || undefined;
  return {
    query,
    count,
    needContent,
    ...(oriQuestion ? { oriQuestion } : {}),
    ...(localization ? { localization } : {}),
  };
}

export function normalizeDeepSeekItems(
  results: unknown,
  needContent: boolean,
  maxChars = needContent ? NEED_CONTENT_MAX_CHARS : DEFAULT_ITEM_TEXT_CHARS,
): DeepSeekSearchItem[] {
  if (!Array.isArray(results)) return [];
  return results.map((row) => {
    const item = objectRecord(row);
    const content = stringValue(item.content)?.trim() ?? "";
    const summary = stringValue(item.summary)?.trim() ?? "";
    const snippet = stringValue(item.snippet)?.trim() ?? "";
    const rawBody = needContent && content ? content : summary || snippet || content;
    const text = safeSlice(rawBody, 0, maxChars);
    const url = stringValue(item.url)?.trim() ?? "";
    const siteName = stringValue(item.site_name)?.trim() ?? stringValue(item.siteName)?.trim();
    const title = stringValue(item.title)?.trim() || siteName || url;
    const date = pickDate(item, ["date", "publish_date", "published_date"]);
    const rawRerank = item.rerank_score ?? item.rerankScore;
    const rerankScore = typeof rawRerank === "number" && Number.isFinite(rawRerank)
      ? rawRerank
      : undefined;
    const authority = typeof item.authority === "number" && Number.isFinite(item.authority)
      ? item.authority
      : undefined;
    return {
      title,
      url,
      text,
      ...(date ? { date } : {}),
      ...(rerankScore !== undefined ? { score: rerankScore, rerankScore } : {}),
      ...(authority !== undefined ? { authority } : {}),
      ...(siteName ? { siteName } : {}),
    };
  }).filter((item) => Boolean(item.url));
}

export function validateFetchTargetUrl(rawUrl: string, toolName: string): string {
  return validateBaseFetchTargetUrl(rawUrl, toolName).toString();
}

export function formatDeepSeekFetchResult(
  url: string,
  data: Record<string, unknown>,
): { text: string; title?: string; date?: string; url: string } {
  const title = stringValue(data.title)?.trim();
  const date = pickDate(data);
  const content = stringValue(data.content)?.trim() ?? "";
  if (!content) {
    throw new TargetPageError("DeepSeek fetch returned no content for the page");
  }
  return {
    text: formatExtractedPage({
      ...(title ? { title } : {}),
      url,
      ...(date ? { date } : {}),
      body: content,
    }),
    ...(title ? { title } : {}),
    ...(date ? { date } : {}),
    url,
  };
}

function classifyDeepSeekFetchHttpError(ctx: HttpErrorContext): Error | undefined {
  const safe = redact(ctx.rawText).slice(0, 500);
  // DeepSeek /v1/tools/fetch returns 403 when target URL violates its security policy;
  // do NOT disable the API key unless the full body actually describes an auth/credit fault.
  if (ctx.status === 403) {
    const isKeyFault = KEY_AUTH_OR_QUOTA_TEXT.test(ctx.rawText)
      || keyFaultStatusFromToolText(ctx.rawText, "fetch") !== undefined;
    if (!isKeyFault) {
      return new TargetPageError(`DeepSeek fetch blocked target URL: HTTP 403: ${safe}`, 403);
    }
    return undefined;
  }
  // DeepSeek /v1/tools/fetch conflates 404 for both dead URLs and unextractable/SPA pages;
  // omit pageStatus and avoid bare "HTTP 404" wording so isTerminalPageError does not block failover.
  if (ctx.status === 404) {
    return new TargetPageError("DeepSeek content extraction unavailable (upstream code 404)");
  }
  return undefined;
}

export class DeepSeekAdapter implements RestAdapter {
  tools(): Tool[] {
    const search = searchTool(
      "deepseek_search",
      "DeepSeek Search",
      "Search the web through DeepSeek's official /v1/tools/search API. Strong on Chinese and bilingual queries with summaries, rerank scores, and native site:/lang:/after:/before: operators (max 128 characters).",
      DEEPSEEK_SEARCH_PROPERTIES,
    );
    return [search, FETCH_TOOL];
  }

  async call(
    tool: string,
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    if (tool === "deepseek_search") return this.callSearch(args, key, config, context);
    if (tool === "deepseek_fetch") return this.callFetch(args, key, config, context);
    throw new InvalidRequestError(`Unsupported DeepSeek tool: ${tool}`);
  }

  private async callSearch(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const prepared = prepareDeepSeekSearch(args, config, "deepseek_search");
    const body: Record<string, unknown> = {
      query: prepared.query,
      count: prepared.count,
      ...(prepared.needContent ? { need_content: true } : {}),
      ...(prepared.oriQuestion ? { ori_question: prepared.oriQuestion } : {}),
      ...(prepared.localization ? { localization: prepared.localization } : {}),
    };
    const data = await postProviderJson(
      resolveProviderEndpoint(config, DEEPSEEK_ROOT, "/v1/tools/search", DEEPSEEK_KNOWN_SUFFIXES),
      { Authorization: `Bearer ${key}` },
      body,
      {
        timeoutMs: timeoutOf(config, 20_000),
        signal: context?.signal,
        providerLabel: "DeepSeek",
      },
    );
    return { items: normalizeDeepSeekItems(data.results, prepared.needContent).slice(0, prepared.count) };
  }

  private async callFetch(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const url = validateBaseFetchTargetUrl(stringArg(args, "url"), "deepseek_fetch").toString();
    const data = await postProviderJson(
      resolveProviderEndpoint(config, DEEPSEEK_ROOT, "/v1/tools/fetch", DEEPSEEK_KNOWN_SUFFIXES),
      { Authorization: `Bearer ${key}` },
      { url },
      {
        timeoutMs: timeoutOf(config, 30_000),
        signal: context?.signal,
        providerLabel: "DeepSeek",
        classifyHttpError: classifyDeepSeekFetchHttpError,
      },
    );
    return formatDeepSeekFetchResult(url, data);
  }
}
