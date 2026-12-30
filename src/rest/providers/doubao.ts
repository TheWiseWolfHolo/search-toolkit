import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { HttpError, InvalidRequestError } from "../../errors.js";
import { redact } from "../../provenance.js";
import type { ProviderConfig } from "../../types.js";
import {
  baseUrlOf, cleanHosts, searchTool, timeoutOf,
  type RestAdapter, type RestAdapterContext,
} from "../base.js";
import { postProviderJson } from "../http.js";
import {
  arrayArg, DEFAULT_ITEM_TEXT_CHARS, formatEpochDate, intArg, normalizeItem, objectRecord, objectValue, optionalIntArg, stringArg,
} from "../normalize.js";
import { requireNonBlankQuery } from "../schema.js";

const NEED_CONTENT_MAX_CHARS = 32_000;
const MAX_RESULTS = 50;
const INDUSTRIES = new Set(["finance", "game", "health", "gov"]);

const DOUBAO_CODE_STATUS: Record<number, number> = {
  10400: 422,
  10402: 422,
  10403: 403,
  10406: 402,
  10408: 402,
  10409: 403,
  10412: 402,
  10500: 502,
  10501: 503,
  700429: 429,
  700901: 401,
  700902: 401,
};

function checkDoubaoBusinessError(data: Record<string, unknown>): Error | undefined {
  const metaError = objectRecord(objectRecord(data.ResponseMetadata).Error);
  if (!metaError.Code && !metaError.CodeN && !metaError.Message) return undefined;
  const codeN = typeof metaError.CodeN === "number" ? metaError.CodeN : Number(metaError.CodeN);
  const code = String(metaError.Code ?? "").trim();
  const rawMessage = String(metaError.Message ?? code ?? "Doubao error");
  const safeMessage = redact(rawMessage).slice(0, 500);
  const combined = `${code} ${safeMessage}`;
  const mapped = Number.isInteger(codeN) ? DOUBAO_CODE_STATUS[codeN] : undefined;
  const status = mapped !== undefined
    ? mapped
    : /balance|quota|arrears|insufficient|renew|reactivate|余额不足|欠费|配额/i.test(combined)
      ? 402
      : /rate[\s_-]?limit|qps|throttl|too[\s_-]?many[\s_-]?requests|concurrency|限流|并发|频率/i.test(combined)
        ? 429
        : /auth|token|signature|forbidden|invalid[\s_-]?api[\s_-]?key|access[\s_-]?denied|unauthorized|鉴权|密钥无效/i.test(combined)
          ? 401
          : /invalid[\s_-]?param(?:eter)?|missing[\s_-]?param(?:eter)?|bad[\s_-]?request|参数(?:错误|无效|缺失)/i.test(combined)
            ? 422
            : 502;
  return new HttpError(`HTTP ${status}: ${safeMessage}${code ? ` (${code})` : ""}`, status);
}

export class DoubaoAdapter implements RestAdapter {
  tools(): Tool[] {
    return [searchTool(
      "doubao_search",
      "Doubao Web Search (manual only)",
      "Search the Chinese web through Doubao Search Custom Edition (Volcengine). Manual-only to preserve the monthly free quota (500 calls/month).",
      {
        limit: { type: "integer", minimum: 1, maximum: MAX_RESULTS, default: 6 },
        timeRange: { type: "string", description: "Time window: OneDay, OneWeek, OneMonth, OneYear, or YYYY-MM-DD..YYYY-MM-DD" },
        sites: { type: "array", maxItems: 20, items: { type: "string" }, description: "Restrict to up to 20 hostnames" },
        blockHosts: { type: "array", maxItems: 5, items: { type: "string" }, description: "Exclude up to 5 hostnames" },
        needContent: { type: "boolean", default: false, description: "Require results with full extracted body content (Filter.NeedContent)" },
        contentFormat: { type: "string", enum: ["text", "markdown"], description: "Format for returned body content (sent as ContentFormats)" },
        authInfoLevel: { type: "integer", enum: [0, 1], description: "Source authority filter: 0 = unlimited (default), 1 = highly authoritative only" },
        icpHostOnly: { type: "boolean", default: false, description: "Restrict results to ICP-licensed mainland China domains" },
        industry: { type: "string", enum: ["finance", "game", "health", "gov"], description: "Industry vertical filter" },
        queryRewrite: { type: "boolean", default: false, description: "Enable server-side QueryRewrite (increases latency)" },
        enableWaiting: { type: "boolean", default: false, description: "Queue requests instead of rejecting on QPS limit (700429)" },
        maxWaitTime: { type: "integer", minimum: 100, maximum: 10_000, description: "Max queue wait in ms when enableWaiting=true (default 5000, max 10000)" },
      },
    )];
  }

  async call(
    tool: string,
    args: Record<string, unknown>,
    key: string,
    config?: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    if (tool !== "doubao_search") {
      throw new InvalidRequestError(`Unsupported Doubao tool: ${tool}`);
    }
    const query = requireNonBlankQuery(args, "query", "doubao_search");
    const filter: Record<string, unknown> = { NeedUrl: true };
    const sites = cleanHosts(arrayArg(args, "sites")).slice(0, 20);
    const blockHosts = cleanHosts(arrayArg(args, "blockHosts")).slice(0, 5);
    if (sites.length) filter.Sites = sites.join("|");
    if (blockHosts.length) filter.BlockHosts = blockHosts.join("|");
    const preferContent = args.needContent === true;
    if (preferContent) filter.NeedContent = true;
    if (args.authInfoLevel === 0 || args.authInfoLevel === 1) filter.AuthInfoLevel = args.authInfoLevel;
    if (args.icpHostOnly === true) filter.IcpHostOnly = true;

    const limit = intArg(args, "limit", 6, 1, MAX_RESULTS);
    const body: Record<string, unknown> = {
      Query: query,
      SearchType: "web",
      Count: limit,
      Filter: filter,
    };
    const timeRange = stringArg(args, "timeRange").trim();
    if (timeRange) body.TimeRange = timeRange;
    const contentFormat = stringArg(args, "contentFormat").trim().toLowerCase();
    if (contentFormat) body.ContentFormats = contentFormat;
    const industry = stringArg(args, "industry").trim().toLowerCase();
    if (INDUSTRIES.has(industry)) body.Industry = industry;
    if (args.queryRewrite === true) body.QueryControl = { QueryRewrite: true };
    const enableWaiting = args.enableWaiting === true;
    const maxWaitTime = optionalIntArg(args, "maxWaitTime", 100, 10_000);
    if (enableWaiting) body.EnableWaiting = true;
    if (maxWaitTime !== undefined) body.MaxWaitTime = maxWaitTime;

    const defaultTimeoutMs = enableWaiting ? 15_000 + (maxWaitTime ?? 5_000) : 15_000;
    const data = await postProviderJson(
      baseUrlOf(config, "https://open.feedcoopapi.com/search_api/web_search"),
      { Authorization: `Bearer ${key}`, "Content-Type": "application/json; charset=utf-8" },
      body,
      {
        timeoutMs: timeoutOf(config, defaultTimeoutMs),
        signal: context?.signal,
        providerLabel: "Doubao",
        checkBusinessError: checkDoubaoBusinessError,
      },
    );
    const result = data.Result as Record<string, unknown> | undefined;
    const rows = result?.WebResults;
    const maxChars = preferContent ? NEED_CONTENT_MAX_CHARS : DEFAULT_ITEM_TEXT_CHARS;
    return {
      items: Array.isArray(rows)
        ? rows.slice(0, limit).map((item) => normalizeItem({
            title: objectValue(item, "Title"),
            url: objectValue(item, "Url"),
            text: preferContent
              ? (objectValue(item, "Content") || objectValue(item, "Summary") || objectValue(item, "Snippet"))
              : (objectValue(item, "Summary") || objectValue(item, "Content") || objectValue(item, "Snippet")),
            date: formatDoubaoDate(item),
          }, { maxChars }))
        : [],
    };
  }
}

function formatDoubaoDate(item: unknown): string {
  const record = objectRecord(item);
  const raw = record.PublishTime ?? record.PublishDate;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return formatEpochDate(raw) ?? "";
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d{10,19}$/.test(trimmed)) return formatEpochDate(Number(trimmed)) ?? "";
    return trimmed;
  }
  return "";
}
