import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { InvalidRequestError, TargetPageError } from "../../errors.js";
import { extractPageStatus } from "../../fetching.js";
import { redact } from "../../provenance.js";
import type { ProviderConfig, SearchItem } from "../../types.js";
import {
  formatExtractedPage, READ_ONLY_OPEN, searchTool, timeoutOf, validateFetchTargetUrl,
  type RestAdapter, type RestAdapterContext,
} from "../base.js";
import { postProviderJson, resolveProviderEndpoint, type HttpErrorContext } from "../http.js";
import {
  intArg, normalizeItem, normalizeSerperImage, numberValue, objectRecord, pickDate, stringArg, stringValue,
} from "../normalize.js";
import { requireNonBlankQuery } from "../schema.js";

const SERPER_SEARCH_HOST = "https://google.serper.dev";
const SERPER_SCRAPE_HOST = "https://scrape.serper.dev";
const SERPER_SEARCH_SUFFIXES = [
  "/search",
  "/news",
  "/images",
  "/scholar",
  "/videos",
  "/places",
  "/patents",
  "/lens",
] as const;

const SERPER_SCRAPE_DATE_KEYS = [
  "publishedTime",
  "article:published_time",
  "og:article:published_time",
  "publish_date",
  "published_date",
  "publishedDate",
  "publishedAt",
  "published_at",
  "datePublished",
  "date",
] as const;

const SERPER_SCRAPE_PAGE_ERR_RE = /failed to scrape|unable to scrape|cannot scrape|blocked|unreachable|could not load|timed?\s*out|not found|invalid url|status code\s+[45]\d\d/i;

type SerperSearchKind = "search" | "news" | "images" | "scholar" | "videos" | "places" | "patents";

const SEARCH_KINDS: readonly SerperSearchKind[] = [
  "search",
  "news",
  "images",
  "scholar",
  "videos",
  "places",
  "patents",
];

const LENS_TOOL: Tool = {
  name: "serper_lens",
  title: "Serper Lens",
  description: "Reverse image search through Google Lens: pages showing the same or a visually similar image, with page link, publisher, and image URLs. Needs a publicly reachable image URL; costs 3 Serper credits.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", minLength: 1, description: "Public http(s) URL of the image" },
      limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
      gl: { type: "string", description: "Country code" },
      hl: { type: "string", description: "Language code" },
    },
    required: ["url"],
    additionalProperties: false,
  },
  annotations: READ_ONLY_OPEN,
};

const SCRAPE_TOOL: Tool = {
  name: "serper_scrape",
  title: "Serper Scrape",
  description: "Scrape a single public webpage through Serper's scrape.serper.dev endpoint, returning clean Markdown or plain text plus page metadata. Costs 2-10 Serper credits depending on page size.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", minLength: 1, description: "Public http(s) URL to scrape" },
      includeMarkdown: { type: "boolean", default: true, description: "Return Markdown alongside plain text (default true)" },
    },
    required: ["url"],
    additionalProperties: false,
  },
  annotations: READ_ONLY_OPEN,
};

export const LENS_NO_MATCHES = "Google Lens found no matches. Some image hosts, Wikimedia originals among them, do not serve Google's fetcher; a smaller or re-hosted copy of the same image usually works.";

function resolveSerperSearchUrl(config: ProviderConfig | undefined, path: string): string {
  const configuredBase = config?.integration.kind === "rest" && config.integration.baseUrl
    ? config.integration.baseUrl.trim()
    : undefined;
  if (configuredBase) {
    try {
      if (new URL(configuredBase).hostname.toLowerCase() === "scrape.serper.dev") {
        return `${SERPER_SEARCH_HOST}${path}`;
      }
    } catch {
      // Fall through to resolveProviderEndpoint.
    }
  }
  return resolveProviderEndpoint(config, SERPER_SEARCH_HOST, path, SERPER_SEARCH_SUFFIXES);
}

function resolveSerperScrapeUrl(config: ProviderConfig | undefined): string {
  const rawOption = config?.options?.scrapeBaseUrl;
  if (typeof rawOption === "string" && rawOption.trim()) {
    validateFetchTargetUrl(rawOption.trim(), "serper_scrape");
    return rawOption.trim();
  }
  const configuredBase = config?.integration.kind === "rest" && config.integration.baseUrl
    ? config.integration.baseUrl.trim()
    : undefined;
  if (!configuredBase) return SERPER_SCRAPE_HOST;
  // Scrape lives on scrape.serper.dev; do not route scrape calls onto google.serper.dev or a search-only proxy.
  try {
    const parsed = new URL(configuredBase);
    const host = parsed.hostname.toLowerCase();
    if (host === "scrape.serper.dev" || /\/scrape\/?$/i.test(parsed.pathname)) {
      return configuredBase;
    }
  } catch {
    // Fall back to default scrape host.
  }
  return SERPER_SCRAPE_HOST;
}

function descriptionFor(kind: SerperSearchKind): string {
  switch (kind) {
    case "images":
      return "Search Google Images through Serper. Returns original image and thumbnail URLs, dimensions, source page, publisher, and rank when available. This is text-to-image discovery, not reverse image search.";
    case "scholar":
      return "Search Google Scholar academic papers and citations through Serper. Returns paper title, URL, publication info, year, citation count, and snippet.";
    case "videos":
      return "Search Google Videos through Serper. Returns video title, URL, channel/source, duration, date, and snippet.";
    case "places":
      return "Search Google Places local business listings through Serper. Returns place title, address, phone number, coordinates, and CID.";
    case "patents":
      return "Search Google Patents through Serper. Returns patent title, URL, publication number, assignee, inventor, dates, PDF link, and snippet.";
    default:
      return `Query Google's ${kind} results through the official Serper REST API with concise snippets.`;
  }
}

function extraPropertiesFor(kind: SerperSearchKind): Record<string, unknown> {
  if (kind === "patents") {
    return {
      page: { type: "integer", minimum: 1, description: "1-based result page number" },
    };
  }
  const supportsLocation = kind === "search" || kind === "news" || kind === "places";
  const supportsTbs = kind === "search" || kind === "news" || kind === "images" || kind === "videos";
  return {
    gl: { type: "string", description: "Country code" },
    hl: { type: "string", description: "Language code" },
    ...(supportsLocation ? { location: { type: "string", description: "Canonical location string (e.g. \"New York, NY\")" } } : {}),
    ...(supportsTbs ? { tbs: { type: "string", description: "Google time filter" } } : {}),
    page: { type: "integer", minimum: 1, description: "1-based result page number" },
    autocorrect: { type: "boolean", description: "Enable Google query autocorrect" },
  };
}

function allowedStringParamsFor(kind: SerperSearchKind): readonly string[] {
  switch (kind) {
    case "patents":
      return [];
    case "scholar":
      return ["gl", "hl"];
    case "places":
      return ["gl", "hl", "location"];
    case "search":
    case "news":
      return ["gl", "hl", "tbs", "location"];
    case "images":
    case "videos":
      return ["gl", "hl", "tbs"];
  }
}

function extractSerperAnswer(data: Record<string, unknown>): string | undefined {
  const sections: string[] = [];

  if (data.answerBox && typeof data.answerBox === "object" && !Array.isArray(data.answerBox)) {
    const box = objectRecord(data.answerBox);
    const title = stringValue(box.title)?.trim();
    const highlighted = Array.isArray(box.snippetHighlighted)
      ? box.snippetHighlighted.map((part) => (typeof part === "string" ? part.trim() : "")).filter(Boolean).join(" ")
      : "";
    const body = stringValue(box.answer)?.trim() || stringValue(box.snippet)?.trim() || highlighted;
    if (body) {
      sections.push(title && !body.toLowerCase().startsWith(title.toLowerCase()) ? `${title}: ${body}` : body);
    }
  }

  if (data.knowledgeGraph && typeof data.knowledgeGraph === "object" && !Array.isArray(data.knowledgeGraph)) {
    const kg = objectRecord(data.knowledgeGraph);
    const title = stringValue(kg.title)?.trim();
    const type = stringValue(kg.type)?.trim();
    const desc = stringValue(kg.description)?.trim();
    const attrsObj = kg.attributes && typeof kg.attributes === "object" && !Array.isArray(kg.attributes)
      ? kg.attributes as Record<string, unknown>
      : undefined;
    const attrs = attrsObj
      ? Object.entries(attrsObj)
          .slice(0, 5)
          .map(([k, v]) => (typeof v === "string" || typeof v === "number" ? `${k}: ${String(v).trim()}` : ""))
          .filter(Boolean)
      : [];
    if (desc || attrs.length) {
      const header = title ? (type ? `${title} (${type})` : title) : "";
      sections.push([header, desc, attrs.join(" · ")].filter(Boolean).join("\n"));
    }
  }

  return sections.length ? sections.join("\n\n") : undefined;
}

/**
 * Classify Serper scrape failures on the full untrimmed body without letting numbers inside
 * scraped URL paths (e.g. `/error-404-guide`) masquerade as a terminal HTTP 404 status.
 */
function classifySerperScrapeHttpError(ctx: HttpErrorContext): Error | undefined {
  if (ctx.status !== 400 && ctx.status !== 422 && ctx.status !== 500 && ctx.status !== 502 && ctx.status !== 504) {
    return undefined;
  }
  const rawMessage = stringValue(ctx.parsed?.message)
    ?? (typeof ctx.parsed?.error === "string" ? ctx.parsed.error : undefined)
    ?? ctx.rawText;
  const messageWithoutUrls = rawMessage.replace(/https?:\/\/\S+/gi, " ");
  if (!SERPER_SCRAPE_PAGE_ERR_RE.test(messageWithoutUrls)) {
    return undefined;
  }
  const safe = redact(rawMessage).slice(0, 500);
  const pageStatus = extractPageStatus(undefined, messageWithoutUrls);
  return new TargetPageError(`Serper scrape could not read the page: HTTP ${ctx.status}: ${safe}`, pageStatus);
}

function normalizeSerperVideo(row: unknown): SearchItem {
  const item = objectRecord(row);
  const base = normalizeItem(item, { dateKeys: ["date"] });
  const channel = stringValue(item.channel)?.trim() ?? "";
  const source = stringValue(item.source)?.trim() ?? "";
  const duration = stringValue(item.duration)?.trim() ?? "";
  const metaParts: string[] = [];
  if (channel) metaParts.push(channel);
  if (source && source.toLowerCase() !== channel.toLowerCase()) metaParts.push(source);
  if (duration) metaParts.push(duration);
  const meta = metaParts.join(" · ");
  return meta ? { ...base, text: [meta, base.text].filter(Boolean).join("\n") } : base;
}

function normalizeSerperPlace(row: unknown): SearchItem {
  const item = objectRecord(row);
  const cid = stringValue(item.cid)?.trim();
  const url = stringValue(item.website)?.trim()
    || stringValue(item.link)?.trim()
    || stringValue(item.url)?.trim()
    || (cid ? `https://maps.google.com/?cid=${encodeURIComponent(cid)}` : "");
  const rating = numberValue(item.rating);
  const ratingCount = numberValue(item.ratingCount);
  const ratingText = rating !== undefined
    ? `Rating: ${rating}${ratingCount !== undefined ? ` (${ratingCount} reviews)` : ""}`
    : "";
  const lat = numberValue(item.latitude);
  const lng = numberValue(item.longitude);
  const coords = lat !== undefined && lng !== undefined ? `${lat}, ${lng}` : "";
  const meta = [
    stringValue(item.category)?.trim() || stringValue(item.type)?.trim() || "",
    stringValue(item.address)?.trim() || "",
    stringValue(item.phoneNumber)?.trim() || "",
    ratingText,
    coords ? `Coords: ${coords}` : "",
    cid ? `CID: ${cid}` : "",
  ].filter(Boolean).join(" · ");
  const base = normalizeItem({ ...item, ...(url ? { url } : {}) }, { dateKeys: ["date"] });
  return meta ? { ...base, text: [meta, base.text].filter(Boolean).join("\n") } : base;
}

function normalizeSerperPatent(row: unknown): SearchItem {
  const item = objectRecord(row);
  const base = normalizeItem(item, {
    dateKeys: ["publicationDate", "grantDate", "filingDate", "priorityDate", "date"],
  });
  const pubNumber = stringValue(item.publicationNumber)?.trim() ?? "";
  const assignee = stringValue(item.assignee)?.trim() ?? "";
  const inventor = stringValue(item.inventor)?.trim() ?? "";
  const meta = [
    pubNumber,
    assignee ? `Assignee: ${assignee}` : "",
    inventor ? `Inventor: ${inventor}` : "",
  ].filter(Boolean).join(" · ");
  return meta ? { ...base, text: [meta, base.text].filter(Boolean).join("\n") } : base;
}

export class SerperAdapter implements RestAdapter {
  tools(): Tool[] {
    return [
      ...SEARCH_KINDS.map((kind) => searchTool(
        `serper_${kind}`,
        `Serper ${kind[0]?.toUpperCase()}${kind.slice(1)}`,
        descriptionFor(kind),
        extraPropertiesFor(kind),
      )),
      LENS_TOOL,
      SCRAPE_TOOL,
    ];
  }

  async call(
    tool: string,
    args: Record<string, unknown>,
    key: string,
    config?: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    if (!tool.startsWith("serper_")) {
      throw new InvalidRequestError(`Unsupported Serper tool: ${tool}`);
    }
    const kind = tool.slice("serper_".length);
    if (kind === "lens") return this.lens(args, key, config, context);
    if (kind === "scrape") return this.scrape(args, key, config, context);
    if (!SEARCH_KINDS.includes(kind as SerperSearchKind)) {
      throw new InvalidRequestError(`Unsupported Serper tool: ${tool}`);
    }
    const searchKind = kind as SerperSearchKind;
    const query = requireNonBlankQuery(args, "query", tool);
    const limit = intArg(args, "limit", 6, 1, 20);
    const body: Record<string, unknown> = { q: query, num: limit };
    // Scholar, places, and patents omit unsupported filters such as tbs so Serper does not empty results.
    for (const name of allowedStringParamsFor(searchKind)) {
      const value = stringArg(args, name).trim();
      if (value) body[name] = value;
    }
    if (typeof args.page === "number" && Number.isFinite(args.page)) body.page = args.page;
    if (searchKind !== "patents" && typeof args.autocorrect === "boolean") body.autocorrect = args.autocorrect;
    const data = await postProviderJson(
      resolveSerperSearchUrl(config, `/${searchKind}`),
      { "X-API-KEY": key },
      body,
      {
        timeoutMs: timeoutOf(config, 15_000),
        signal: context?.signal,
        providerLabel: "Serper",
      },
    );
    const source = searchKind === "search" || searchKind === "scholar" || searchKind === "patents"
      ? data.organic
      : data[searchKind];
    if (searchKind === "images") {
      const items = Array.isArray(source)
        ? source.map(normalizeSerperImage).filter((item) => Boolean(item.imageUrl)).slice(0, limit)
        : [];
      return { items };
    }
    const normalize = searchKind === "videos"
      ? normalizeSerperVideo
      : searchKind === "places"
        ? normalizeSerperPlace
        : searchKind === "patents"
          ? normalizeSerperPatent
          : searchKind === "scholar"
            ? (row: unknown) => normalizeItem(row, { dateKeys: ["year", "date"] })
            : (row: unknown) => normalizeItem(row, { dateKeys: ["date"] });
    const items = Array.isArray(source) ? source.slice(0, limit).map(normalize) : [];
    const answer = searchKind === "search" ? extractSerperAnswer(data) : undefined;
    return {
      items,
      ...(answer ? { answer } : {}),
    };
  }

  private async lens(
    args: Record<string, unknown>,
    key: string,
    config?: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const rawUrl = stringArg(args, "url").trim();
    validateFetchTargetUrl(rawUrl, "serper_lens");
    const limit = intArg(args, "limit", 10, 1, 50);
    const body: Record<string, unknown> = { url: rawUrl };
    for (const name of ["gl", "hl"]) if (stringArg(args, name)) body[name] = stringArg(args, name);
    const data = await postProviderJson(
      resolveSerperSearchUrl(config, "/lens"),
      { "X-API-KEY": key },
      body,
      {
        timeoutMs: timeoutOf(config, 30_000),
        signal: context?.signal,
        providerLabel: "Serper",
      },
    );
    const rows = Array.isArray(data.organic) ? data.organic.slice(0, limit) : [];
    // Lens sometimes names the matched image with an internal x-raw-image:// reference; the thumbnail is the usable copy.
    const items = rows.map((row) => {
      const item = normalizeSerperImage(row);
      return item.imageUrl?.startsWith("x-raw-image:") ? { ...item, imageUrl: item.thumbnailUrl ?? "" } : item;
    });
    return items.length ? { items } : { items, warnings: [LENS_NO_MATCHES] };
  }

  private async scrape(
    args: Record<string, unknown>,
    key: string,
    config?: ProviderConfig,
    context?: RestAdapterContext,
  ): Promise<unknown> {
    const rawUrl = stringArg(args, "url").trim();
    validateFetchTargetUrl(rawUrl, "serper_scrape");
    const includeMarkdown = args.includeMarkdown !== false;
    const data = await postProviderJson(
      resolveSerperScrapeUrl(config),
      { "X-API-KEY": key },
      { url: rawUrl, includeMarkdown },
      {
        timeoutMs: timeoutOf(config, 30_000),
        signal: context?.signal,
        providerLabel: "Serper",
        classifyHttpError: classifySerperScrapeHttpError,
      },
    );
    const markdown = stringValue(data.markdown)?.trim() ?? "";
    const plain = stringValue(data.text)?.trim() ?? "";
    const pageBody = includeMarkdown ? (markdown || plain) : (plain || markdown);
    if (!pageBody) {
      throw new TargetPageError("Serper scrape returned no content for the page");
    }
    const metadata = data.metadata && typeof data.metadata === "object" && !Array.isArray(data.metadata)
      ? data.metadata as Record<string, unknown>
      : undefined;
    const title = stringValue(metadata?.title)?.trim() || stringValue(metadata?.["og:title"])?.trim();
    const date = (metadata ? pickDate(metadata, SERPER_SCRAPE_DATE_KEYS) : undefined)
      ?? pickDate(data, SERPER_SCRAPE_DATE_KEYS);
    const credits = numberValue(data.credits);
    const text = formatExtractedPage({
      ...(title ? { title } : {}),
      url: rawUrl,
      ...(date ? { date } : {}),
      body: pageBody,
    });
    return {
      text,
      ...(title ? { title } : {}),
      ...(date ? { date } : {}),
      ...(metadata ? { metadata } : {}),
      ...(data.jsonld !== undefined ? { jsonld: data.jsonld } : {}),
      ...(credits !== undefined ? { credits } : {}),
    };
  }
}
