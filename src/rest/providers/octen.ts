import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { HttpError, TargetPageError } from "../../errors.js";
import { redact } from "../../provenance.js";
import type { ProviderConfig } from "../../types.js";
import {
  cleanHosts, collectValidatedUrls, endpointOf, formatExtractedPage, READ_ONLY_OPEN, requestJson, searchTool, timeoutOf,
  type RestAdapter, type RestAdapterContext,
} from "../base.js";
import {
  arrayArg, DEFAULT_ITEM_TEXT_CHARS, normalizeItem, numberArg, objectRecord, stringArg, stringValue,
} from "../normalize.js";

const FRESHNESS = ["day", "week", "month", "year"];
const TIME_BASIS = new Set(["auto", "published", "crawled"]);
const RESULT_TYPES = new Set(["standard", "dynamic"]);
const FORMATS = new Set(["text", "markdown"]);
const SAFESEARCH = new Set(["strict", "off"]);
const LINK_SCOPES = new Set(["prefer_internal", "prefer_external"]);
const FULL_CONTENT_MAX_CHARS = 32_000;

const SENTENCE_STARTERS = new Set([
  "The", "It", "Its", "In", "He", "She", "They", "We", "This", "That", "These", "Those",
  "There", "Here", "However", "Also", "After", "Before", "When", "While", "Since",
  "Although", "Though", "Because", "During", "But", "And", "Or", "Yet", "If", "Once",
  "Then", "Now", "Today", "Later", "Earlier", "Many", "Some", "Most", "All", "Both",
  "Each", "Such", "According", "Following", "Despite", "Between", "Under", "Over",
  "Through", "His", "Her", "Their", "Our", "No", "Not", "Only", "Still", "Even", "Just",
  "An", "One", "Two", "Three", "New", "Other", "Another", "Afterward", "Meanwhile",
]);

const EXTRACT_TOOL: Tool = {
  name: "octen_extract",
  title: "Octen Extract",
  description: "Read 1-20 known URLs through Octen's Extract API as clean Markdown, or only the passages relevant to a query. mode=advanced tries harder on difficult pages; failed URLs are not billed.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", minLength: 1, description: "Single public http(s) URL" },
      urls: { type: "array", minItems: 1, maxItems: 20, items: { type: "string", minLength: 1, maxLength: 2048 } },
      mode: { type: "string", enum: ["standard", "advanced", "auto"], default: "standard" },
      query: { type: "string", maxLength: 500, description: "Return only passages relevant to this instead of the whole page" },
      format: { type: "string", enum: ["markdown", "text"], default: "markdown" },
      maxAgeSeconds: { type: "integer", minimum: 300, maximum: 31_536_000, description: "Re-fetch pages cached longer than this" },
      timeout: { type: "integer", minimum: 1, maximum: 60, description: "Per-URL timeout in seconds" },
      includeLinks: { type: "boolean", default: false, description: "Return deduplicated page links alongside extracted content" },
      includeLinksScope: { type: "string", enum: ["prefer_internal", "prefer_external"], description: "Link prioritization when includeLinks is enabled" },
      includeLinksMax: { type: "integer", minimum: 1, maximum: 1_000, description: "Max links per URL when includeLinks is enabled (default 200)" },
    },
    additionalProperties: false,
  },
  annotations: READ_ONLY_OPEN,
};

const PROTECTED_SPAN = /(https?:\/\/[^\s)>"']+|`[^`]+`)/g;

function spaceSegment(segment: string, afterProtected: boolean): string {
  const leadingFixed = afterProtected
    ? segment
        .replace(/^([,;])([A-Za-z(])/, "$1 $2")
        .replace(/^([!?])([A-Z][a-z])/, "$1 $2")
        .replace(/^\.([A-Z][a-z]+)(?![.\w(/<:[_$-])/, ". $1")
    : segment;
  return leadingFixed
    .replace(/([A-Za-z)])([,;])([A-Za-z(])/g, "$1$2 $3")
    .replace(/([a-z0-9)])([!?])([A-Z][a-z])/g, "$1$2 $3")
    .replace(
      /(?<![.\w/])([A-Za-z0-9)]+)\.([A-Z][a-z]+)(?![.\w(/<:[_$-])/g,
      (match, left: string, right: string) => {
        if (left.endsWith(")") || /^(?:19|20)\d\d$/.test(left) || SENTENCE_STARTERS.has(right)) {
          return `${left}. ${right}`;
        }
        return match;
      },
    );
}

// Octen highlights drop the space after commas and sentence ends ("Shorncliffe,Brisbane", "2016.The").
// URLs, inline code spans, multi-dot domains (docs.Python.org), dotted identifiers (React.Component),
// numbers (1,000), and abbreviations (U.S.) are left intact.
export function spaced(text: string): string {
  const parts = text.split(PROTECTED_SPAN);
  return parts.map((part, index) => (index % 2 === 1 ? part : spaceSegment(part, index > 0))).join("");
}

export class OctenAdapter implements RestAdapter {
  tools(): Tool[] {
    const search = searchTool(
      "octen_search",
      "Octen Search",
      "Search Octen's live web index; each result carries a query-relevant highlight. Fast per call.",
      {
        includeDomains: { type: "array", items: { type: "string" }, maxItems: 1200 },
        excludeDomains: { type: "array", items: { type: "string" }, maxItems: 1200 },
        includeText: { type: "array", maxItems: 5, items: { type: "string", maxLength: 30 }, description: "Strings that must appear in result page text" },
        excludeText: { type: "array", maxItems: 5, items: { type: "string", maxLength: 30 }, description: "Strings that must not appear in result page text" },
        freshness: { type: "string", enum: FRESHNESS },
        timeBasis: { type: "string", enum: ["auto", "published", "crawled"], description: "Timestamp field used for time filtering" },
        startTime: { type: "string", description: "Start time filter (ISO 8601; overrides freshness)" },
        endTime: { type: "string", description: "End time filter (ISO 8601; overrides freshness)" },
        language: { type: "array", items: { type: "string", minLength: 2, maxLength: 2 }, description: "ISO 639-1 codes, such as [\"zh\"]" },
        resultType: { type: "string", enum: ["standard", "dynamic"], default: "standard", description: "standard returns up to count; dynamic returns only relevant results with adaptive highlights" },
        highlightMaxTokens: { type: "integer", minimum: 100, maximum: 20_000, description: "Max tokens per highlight snippet" },
        format: { type: "string", enum: ["text", "markdown"], description: "Highlight formatting mode" },
        safesearch: { type: "string", enum: ["strict", "off"], description: "Explicit content filter" },
        fullContent: { type: "boolean", default: false, description: "Return each page's full content instead of a highlight" },
        fullContentMaxTokens: { type: "integer", minimum: 100, maximum: 100_000, description: "Token cap per page when fullContent is on" },
        premier: { type: "boolean", default: false, description: "Use Octen's /search-premier endpoint for higher-precision ranking" },
      },
    );
    const news = searchTool("octen_news_search", "Octen News Search",
      "Search live news articles by publication time with optional subject grouping and full content.", {
        query: { type: "string", minLength: 1, maxLength: 500 },
        includeDomains: { type: "array", items: { type: "string", maxLength: 60 }, maxItems: 1200 },
        excludeDomains: { type: "array", items: { type: "string", maxLength: 60 }, maxItems: 1200 },
        freshness: { type: "string", enum: FRESHNESS },
        startTime: { type: "string", description: "Start time filter (ISO 8601; overrides freshness)" },
        endTime: { type: "string", description: "End time filter (ISO 8601; overrides freshness)" },
        language: { type: "array", items: { type: "string", minLength: 2, maxLength: 2 } },
        highlightMaxTokens: { type: "integer", minimum: 100, maximum: 20_000, description: "Max tokens per highlight snippet" },
        fullContent: { type: "boolean", default: false, description: "Return each article's full content instead of a highlight" },
        fullContentMaxTokens: { type: "integer", minimum: 100, maximum: 100_000, description: "Token cap per article when fullContent is on" },
        subjects: { type: "boolean", default: false, description: "Group related coverage into subjects with summaries and timelines" },
        subjectsCount: { type: "integer", minimum: 1, maximum: 10, description: "Max subject groups when subjects=true" },
        subjectsMaxSubNews: { type: "integer", minimum: 1, maximum: 20, description: "Max sub-articles per subject group when subjects=true" },
      });
    return [search, news, EXTRACT_TOOL];
  }

  async call(
    tool: string,
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    if (tool === "octen_extract") return this.extract(args, key, config, context);
    const news = tool === "octen_news_search";
    const limit = Math.min(100, Math.max(1, Math.round(numberArg(args, "limit", 6))));
    const body: Record<string, unknown> = { query: stringArg(args, "query"), count: limit };
    const includeDomains = cleanHosts(arrayArg(args, "includeDomains"));
    const excludeDomains = cleanHosts(arrayArg(args, "excludeDomains"));
    const language = arrayArg(args, "language");
    if (includeDomains.length) body.include_domains = includeDomains;
    if (excludeDomains.length) body.exclude_domains = excludeDomains;
    if (language.length) body.language = language;
    const includeText = arrayArg(args, "includeText").slice(0, 5);
    const excludeText = arrayArg(args, "excludeText").slice(0, 5);
    if (!news && includeText.length) body.include_text = includeText;
    if (!news && excludeText.length) body.exclude_text = excludeText;
    const startTime = stringArg(args, "startTime").trim();
    const endTime = stringArg(args, "endTime").trim();
    const freshness = stringArg(args, "freshness");
    const explicitBasis = stringArg(args, "timeBasis").trim().toLowerCase();
    if (startTime) body.start_time = startTime;
    if (endTime) body.end_time = endTime;
    if (!startTime && !endTime && FRESHNESS.includes(freshness)) {
      body.time_range = freshness;
    }
    if (TIME_BASIS.has(explicitBasis)) {
      body.time_basis = explicitBasis;
    } else if (news && (startTime || endTime || FRESHNESS.includes(freshness))) {
      body.time_basis = "published";
    }
    const resultType = stringArg(args, "resultType").trim().toLowerCase();
    if (!news && RESULT_TYPES.has(resultType) && resultType !== "standard") body.result_type = resultType;
    const format = stringArg(args, "format").trim().toLowerCase();
    if (!news && FORMATS.has(format)) body.format = format;
    const safesearch = stringArg(args, "safesearch").trim().toLowerCase();
    if (!news && SAFESEARCH.has(safesearch)) body.safesearch = safesearch;
    if (typeof args.highlightMaxTokens === "number" && Number.isFinite(args.highlightMaxTokens)) {
      body.highlight = {
        enable: true,
        max_tokens: Math.min(20_000, Math.max(100, Math.round(args.highlightMaxTokens))),
      };
    }
    const fullContent = args.fullContent === true;
    const premier = !news && args.premier === true;
    if (fullContent) {
      body.full_content = {
        enable: true,
        ...(typeof args.fullContentMaxTokens === "number" && Number.isFinite(args.fullContentMaxTokens)
          ? { max_tokens: Math.min(100_000, Math.max(100, Math.round(args.fullContentMaxTokens))) }
          : {}),
      };
    }
    const wantsSubjects = news && (
      args.subjects === true
      || typeof args.subjectsCount === "number"
      || typeof args.subjectsMaxSubNews === "number"
    );
    if (wantsSubjects) {
      body.subjects = {
        enable: true,
        ...(typeof args.subjectsCount === "number" && Number.isFinite(args.subjectsCount)
          ? { count: Math.min(10, Math.max(1, Math.round(args.subjectsCount))) }
          : {}),
        ...(typeof args.subjectsMaxSubNews === "number" && Number.isFinite(args.subjectsMaxSubNews)
          ? { max_sub_news: Math.min(20, Math.max(1, Math.round(args.subjectsMaxSubNews))) }
          : {}),
      };
    }
    const path = news ? "/news-search" : premier ? "/search-premier" : "/search";
    const data = checked(await requestJson(endpointOf(config, "https://api.octen.ai", path), {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Api-Key": key },
      body: JSON.stringify(body),
    }, {
      timeoutMs: timeoutOf(config, fullContent || premier ? 35_000 : 15_000),
      ...(context?.signal ? { signal: context.signal } : {}),
    }));
    const payload = objectRecord(data.data);
    const results = payload.results;
    const subjects = news && Array.isArray(payload.subjects) && payload.subjects.length ? payload.subjects : undefined;
    const maxChars = fullContent ? FULL_CONTENT_MAX_CHARS : DEFAULT_ITEM_TEXT_CHARS;
    return {
      items: Array.isArray(results)
        ? results.slice(0, limit).map((row) => {
            const record = objectRecord(row);
            const text = fullContent && typeof record.full_content === "string" && record.full_content.trim()
              ? record.full_content
              : spaced(String(record.highlight ?? ""));
            return normalizeItem({ ...record, text }, { dateKeys: ["time_published"], maxChars });
          })
        : [],
      ...(subjects ? { subjects } : {}),
    };
  }

  private async extract(
    args: Record<string, unknown>,
    key: string,
    config: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const urls = collectValidatedUrls(args, "octen_extract", 20);
    const body: Record<string, unknown> = { urls };
    for (const [source, target] of [["mode", "mode"], ["query", "query"], ["format", "format"]] as const) {
      if (stringArg(args, source).trim()) body[target] = stringArg(args, source).trim();
    }
    if (typeof args.maxAgeSeconds === "number" && Number.isFinite(args.maxAgeSeconds)) body.max_age_seconds = args.maxAgeSeconds;
    const perUrlTimeout = typeof args.timeout === "number" && Number.isFinite(args.timeout) ? args.timeout : undefined;
    if (perUrlTimeout !== undefined) body.timeout = perUrlTimeout;
    const linkScope = stringArg(args, "includeLinksScope").trim().toLowerCase();
    const linkMax = typeof args.includeLinksMax === "number" && Number.isFinite(args.includeLinksMax)
      ? Math.min(1_000, Math.max(1, Math.round(args.includeLinksMax)))
      : undefined;
    if (args.includeLinks === true || LINK_SCOPES.has(linkScope) || linkMax !== undefined) {
      body.include_links = {
        ...(LINK_SCOPES.has(linkScope) ? { scope: linkScope } : {}),
        ...(linkMax !== undefined ? { max_links: linkMax } : {}),
      };
    }
    const defaultTimeoutMs = Math.max(70_000, (perUrlTimeout ?? 30) * 1000 + 15_000);
    const data = checked(await requestJson(endpointOf(config, "https://api.octen.ai", "/extract"), {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Api-Key": key },
      body: JSON.stringify(body),
    }, {
      timeoutMs: timeoutOf(config, defaultTimeoutMs),
      ...(context?.signal ? { signal: context.signal } : {}),
    }));
    const rows = ((data.data as { results?: unknown } | undefined)?.results ?? []) as unknown[];
    const pages = Array.isArray(rows) ? rows.map(objectRecord) : [];
    const succeeded: Array<{ page: Record<string, unknown>; text: string }> = [];
    const failed: Array<{ url: unknown; error: unknown }> = [];
    for (const page of pages) {
      const content = pageText(page);
      if (page.status === "success" && content) {
        succeeded.push({ page, text: content });
      } else {
        failed.push({
          url: page.url,
          error: stringValue(page.error_message) ?? (page.status === "success" ? "empty content" : "extract failed"),
        });
      }
    }
    if (!succeeded.length) {
      // A batch answers 200 while every URL failed; the failure belongs to the page.
      const reason = stringValue(pages.find((page) => page.status === "failed")?.error_message) ?? "no content";
      const statusMatch = reason.match(/\b(404|410|451)\b/);
      const pageStatus = statusMatch ? Number(statusMatch[1]) : /page[\s_]+not[\s_]+found|404[\s_]+not[\s_]+found/i.test(reason) ? 404 : undefined;
      throw new TargetPageError(`Octen extract failed: ${reason}`, pageStatus);
    }
    const text = succeeded.map(({ page, text: bodyText }) => {
      const title = stringValue(page.title);
      const url = stringValue(page.url);
      const date = stringValue(page.time_published);
      const links = Array.isArray(page.links) ? page.links.map(objectRecord) : [];
      const linkLines = links
        .map((link) => {
          const href = stringValue(link.url);
          if (!href) return "";
          const anchor = stringValue(link.anchor_text);
          return anchor ? `- ${anchor}: ${href}` : `- ${href}`;
        })
        .filter(Boolean);
      const fullBody = linkLines.length ? `${bodyText}\n\nLinks:\n${linkLines.join("\n")}` : bodyText;
      return formatExtractedPage({
        ...(title ? { title } : {}),
        ...(url ? { url } : {}),
        ...(date ? { date } : {}),
        body: fullBody,
      });
    }).join("\n\n---\n\n");
    return { text, ...(failed.length ? { failed } : {}) };
  }
}

/** Octen reports some failures (balance, rate limit) as a business code inside a 200 body. */
function checked(data: Record<string, unknown>): Record<string, unknown> {
  if (data.code === 0) return data;
  const raw = typeof data.code === "number" ? data.code : Number(data.code);
  let code = 502;
  if (Number.isInteger(raw)) {
    if (raw >= 400 && raw < 600) code = raw;
    else if (raw >= 4_000) {
      const prefix = Number(String(raw).slice(0, 3));
      if (prefix >= 400 && prefix < 600) code = prefix;
    }
  }
  const safeMsg = redact(String(data.msg ?? "Octen error")).slice(0, 500);
  // Octen uses code 403 for insufficient account balance; map it to 402 so rotation marks the slot exhausted.
  if (code === 403 && /balance|credit|quota|insufficient|余额/i.test(safeMsg)) {
    code = 402;
  }
  throw new HttpError(`HTTP ${code}: ${safeMsg}`, code);
}

function pageText(page: Record<string, unknown>): string {
  if (typeof page.full_content === "string" && page.full_content.trim()) return page.full_content.trim();
  return Array.isArray(page.highlights)
    ? page.highlights.map((item) => (typeof item === "string" ? spaced(item) : "")).filter(Boolean).join("\n\n")
    : "";
}
