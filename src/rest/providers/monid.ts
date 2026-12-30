import { isIP } from "node:net";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { MonidError } from "../../errors.js";
import { isUsableFetchText } from "../../fetching.js";
import { executeMonid, type MonidTool } from "../../monid-run.js";
import { isUnresolvedSecretRef } from "../../secrets.js";
import type { ProviderConfig, SearchItem } from "../../types.js";
import { stripPageAnchor } from "../../url-utils.js";
import {
  formatExtractedPage, MAX_FETCH_URL_LENGTH, READ_ONLY_OPEN, type RestAdapter, type RestAdapterContext,
  searchTool, timeoutOf, validateFetchTargetUrl,
} from "../base.js";
import { normalizeItem, objectRecord, pickDate, stringValue } from "../normalize.js";
import { assertDateRange, validateIsoCalendarDate } from "../schema.js";
import { isPrivateIp } from "./direct-markdown.js";

type Fields = Record<string, unknown>;
const ANNOTATIONS = { ...READ_ONLY_OPEN, idempotentHint: false };

function fetchTool(name: MonidTool, title: string, description: string, extra: Fields): Tool {
  return {
    name, title, description, annotations: ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", minLength: 1, maxLength: MAX_FETCH_URL_LENGTH, description: "One public HTTP(S) URL" },
        ...extra,
      },
      required: ["url"],
      additionalProperties: false,
    },
  };
}

function social(name: MonidTool, title: string, description: string, maxLength: number): Tool {
  return searchTool(name, title, description, {
    query: { type: "string", minLength: 1, maxLength },
    limit: { type: "integer", minimum: 1, maximum: 10, default: 5 },
  });
}

const TOOLS: Tool[] = [
  searchTool("monid_tinyfish_search", "TinyFish Search via Monid",
    "Free TinyFish web, news or paper search. Limit trims a single page locally.", {
      query: { type: "string", minLength: 1, maxLength: 2000 },
      domainType: { type: "string", enum: ["web", "news", "research_paper"] },
      language: { type: "string", minLength: 1, maxLength: 32, description: "Language code such as en or zh" },
      location: { type: "string", minLength: 2, maxLength: 2, description: "Country code" },
      recencyMinutes: { type: "integer", minimum: 1, maximum: 5_256_000, description: "Web and news only" },
      page: { type: "integer", minimum: 0, maximum: 10, description: "Zero-based results page" },
      pubYearMin: { type: "integer", minimum: 0, maximum: 9999, description: "Papers only" },
      pubYearMax: { type: "integer", minimum: 0, maximum: 9999, description: "Papers only" },
    }),
  fetchTool("monid_tinyfish_fetch", "TinyFish Fetch via Monid",
    "Read a public page as Markdown via the free TinyFish reader. No browser actions.", {
      ttl: { type: "integer", minimum: 0, maximum: 31_536_000, description: "Maximum cached age in seconds. Zero requests a live page." },
    }),
  searchTool("monid_keenable_search", "Keenable Search via Monid",
    "Manual Keenable search while its zero-price promotion is active. Shared workspace limits apply.", {
      site: { type: "string", minLength: 1, maxLength: 253, description: "Restrict results to one domain" },
      mode: { type: "string", enum: ["realtime", "pro"], default: "realtime" },
      publishedAfter: { type: "string", minLength: 1, maxLength: 40, description: "YYYY-MM-DD or relative age, e.g. 7d" },
      publishedBefore: { type: "string", minLength: 1, maxLength: 40, description: "YYYY-MM-DD or relative age, e.g. 7d" },
    }),
  fetchTool("monid_keenable_fetch", "Keenable Fetch via Monid",
    "Read a public page as Markdown during the zero-price promotion. No LLM extraction.", {
      live: { type: "boolean", default: false, description: "Read the current page instead of the indexed copy" },
      maxChars: { type: "integer", minimum: 1, maximum: 250_000, default: 50_000 },
    }),
  social("monid_youtube_search", "YouTube via Monid", "Find public videos by relevance via SFT. Returns original links and snippets.", 200),
  social("monid_x_search", "X via Monid", "Find public X posts via SFT and Google. Use after:YYYY-MM-DD and before:YYYY-MM-DD. X operators do not apply.", 300),
];

function invalid(message: string): never {
  throw new MonidError(message, "request", "not_accepted");
}

// The MCP schema is also enforced for direct invocations, without forwarding unknown fields.
function validate(tool: Tool, args: Fields): void {
  const properties = tool.inputSchema.properties ?? {};
  for (const field of Array.isArray(tool.inputSchema.required) ? tool.inputSchema.required : []) {
    if (!Object.hasOwn(args, field)) invalid(`Missing Monid input: ${field}`);
  }
  for (const [field, value] of Object.entries(args)) {
    if (value === undefined) continue;
    if (!Object.hasOwn(properties, field)) invalid("Unexpected Monid input");
    const rule = objectRecord(properties[field]);
    if ((rule.type === "boolean" && typeof value !== "boolean")
      || (rule.type === "integer" && (typeof value !== "number" || !Number.isInteger(value)
        || value < Number(rule.minimum) || value > Number(rule.maximum)))
      || (rule.type === "string" && (typeof value !== "string" || !value.trim()
        || value.trim().length < Number(rule.minLength)
        || (typeof rule.maxLength === "number" && Array.from(value).length > rule.maxLength)))
      || (Array.isArray(rule.enum) && !rule.enum.includes(value))) {
      invalid(`Invalid Monid input: ${field}`);
    }
  }
}

function publicUrl(value: unknown): URL | undefined {
  if (typeof value !== "string" || !value || /[\u0000-\u001f\u007f]/.test(value)) return undefined;
  let url: URL;
  try {
    url = validateFetchTargetUrl(value);
  } catch {
    return undefined;
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/g, "");
  if (isIP(host) ? isPrivateIp(host) : !host.includes(".") || /\.(?:local|localhost|internal|lan|home|arpa|onion)$/.test(host)) {
    return undefined;
  }
  for (const field of url.searchParams.keys()) {
    if (/^(?:api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|x-amz-signature|x-goog-signature)$/i.test(field)) return undefined;
  }
  return url;
}

function inputFor(tool: MonidTool, args: Fields): Fields {
  const query = String(args.query ?? "").trim();
  const url = String(args.url ?? "").trim();
  const limit = args.limit ?? 6;
  switch (tool) {
    case "monid_tinyfish_search": {
      const paper = args.domainType === "research_paper";
      if (paper && args.recencyMinutes !== undefined) invalid("recencyMinutes is not available for papers");
      if (!paper && (args.pubYearMin !== undefined || args.pubYearMax !== undefined)) invalid("Publication years require research_paper");
      if (typeof args.pubYearMin === "number" && typeof args.pubYearMax === "number"
        && args.pubYearMin > args.pubYearMax) invalid("pubYearMin must not exceed pubYearMax");
      const input: Fields = { query };
      for (const [source, target] of [
        ["language", "language"], ["location", "location"], ["domainType", "domain_type"],
        ["recencyMinutes", "recency_minutes"], ["page", "page"], ["pubYearMin", "pub_year_min"], ["pubYearMax", "pub_year_max"],
      ] as const) if (args[source] !== undefined) input[target] = args[source];
      return input;
    }
    case "monid_keenable_search": {
      if (/^https?:\/\//i.test(query)) invalid("Use monid_keenable_fetch for a URL");
      if (typeof args.site === "string" && !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(args.site)) invalid("site must be a hostname");
      const input: Fields = { query, max_results: limit, mode: args.mode ?? "realtime", snippet_max_length: 700 };
      if (args.site) input.site = args.site;
      for (const [source, target] of [["publishedAfter", "published_after"], ["publishedBefore", "published_before"]] as const) {
        if (args[source] === undefined) continue;
        if (!/^(?:\d{4}-\d\d-\d\d|\d+(?:min|h|d|w|mo|y))$/.test(String(args[source]))) invalid("Invalid publication date or period");
        const value = String(args[source]);
        input[target] = value.includes("-") ? validateIsoCalendarDate(value, source) : value;
      }
      const after = String(input.published_after ?? "");
      const before = String(input.published_before ?? "");
      if (after.includes("-") && before.includes("-")) assertDateRange(after, before, "publishedAfter", "publishedBefore");
      return input;
    }
    case "monid_youtube_search":
    case "monid_x_search":
      return { query, limit: args.limit ?? 5 };
    case "monid_tinyfish_fetch":
    case "monid_keenable_fetch":
      if (!publicUrl(url)) invalid("Monid requires a public HTTP(S) URL without embedded credentials");
      if (tool === "monid_tinyfish_fetch") {
        return { urls: [url], format: "markdown", ...(args.ttl !== undefined ? { ttl: args.ttl } : {}) };
      }
      return { url, max_chars: args.maxChars ?? 50_000, ...(args.live !== undefined ? { live: args.live } : {}) };
  }
}

function searchOutput(tool: MonidTool, output: Fields, limit: number): Fields {
  const youtube = tool === "monid_youtube_search";
  const x = tool === "monid_x_search";
  const rows = youtube ? output.videos : x ? output.posts : output.results;
  if (!Array.isArray(rows)) throw new MonidError("Unexpected Monid search result", "provider", "accepted");
  const items: SearchItem[] = [];
  for (const [rank, raw] of rows.entries()) {
    const item = objectRecord(raw);
    const url = publicUrl(item.url);
    if (!url) continue;
    if (youtube && !/(^|\.)(?:youtube\.com|youtu\.be)$/.test(url.hostname)) continue;
    if (x && !/(^|\.)(?:x\.com|twitter\.com)$/.test(url.hostname)) continue;
    let hit: SearchItem;
    if (youtube || x) {
      const author = objectRecord(item.author);
      const name = stringValue(objectRecord(item.channel).name) ?? stringValue(author.displayName);
      const handle = stringValue(author.handle);
      const attribution = [name, handle ? `@${handle}` : undefined].filter(Boolean).join(" ");
      const duration = typeof item.durationSeconds === "number" ? `${item.durationSeconds}s` : undefined;
      hit = normalizeItem({
        url: item.url,
        title: youtube ? item.title : attribution || "X post",
        postedAt: item.postedAt,
        text: [youtube && attribution, duration, stringValue(item.text)].filter(Boolean).join("\n"),
      }, { dateKeys: ["postedAt"] });
    } else {
      hit = normalizeItem({
        title: item.title, url: item.url, snippet: item.snippet, description: item.description,
        date: item.published_at ?? item.date ?? item.year, citedBy: item.cited_by_count,
        pdfUrl: publicUrl(item.pdf_url)?.href,
      });
      const authors = Array.isArray(item.authors) ? item.authors.filter((a) => typeof a === "string").slice(0, 5).join(", ") : "";
      const publication = [stringValue(item.publisher), authors, stringValue(item.venue)].filter(Boolean).join(" · ");
      if (publication) hit.text = [publication, hit.text].filter(Boolean).join("\n");
    }
    items.push({ ...hit, sourceRank: rank + 1 });
    if (items.length === limit) break;
  }
  if (rows.length && !items.length) throw new MonidError("Monid returned no public source links", "provider", "accepted");
  return { items };
}

function fetchOutput(tool: MonidTool, output: Fields, requested: string): Fields {
  let page = output;
  const tiny = tool === "monid_tinyfish_fetch";
  if (tiny) {
    if (!Array.isArray(output.results) || output.results.length !== 1
      || (output.errors != null && (!Array.isArray(output.errors) || output.errors.length > 0))) {
      const first = objectRecord(Array.isArray(output.errors) ? output.errors[0] : undefined);
      const status = typeof first.status === "number" ? first.status : undefined;
      throw new MonidError("TinyFish could not read the target page", "target", "accepted", status);
    }
    page = objectRecord(output.results[0]);
    const returnedUrl = publicUrl(page.url);
    const requestedUrl = publicUrl(requested);
    if (returnedUrl) stripPageAnchor(returnedUrl);
    if (requestedUrl) stripPageAnchor(requestedUrl);
    if (!returnedUrl || !requestedUrl || returnedUrl.href !== requestedUrl.href) {
      throw new MonidError("TinyFish result did not match the requested URL", "target", "accepted");
    }
  }
  const title = stringValue(page.title)?.trim();
  const url = publicUrl(tiny ? page.final_url ?? page.url : page.url);
  const text = stringValue(tiny ? page.text : page.content)?.trim();
  if (!url || !text || page.error != null || /^(?:robot or human\??|access denied|just a moment[. …]*)$/i.test(title ?? "")
    || !isUsableFetchText(text, requested)) {
    throw new MonidError("Monid returned an empty, incomplete or blocked page", "target", "accepted");
  }
  const date = pickDate(page, ["published_at", "published_date"]);
  return {
    text: formatExtractedPage({ url: url.href, body: text, ...(title ? { title } : {}), ...(date ? { date } : {}) }),
    ...(page.truncated === true ? {
      truncated: true,
      warnings: ["Keenable truncated the page. Increase maxChars to request a longer copy."],
      ...(typeof page.total_chars === "number" ? { totalChars: page.total_chars } : {}),
    } : {}),
  };
}

export class MonidAdapter implements RestAdapter {
  tools(): Tool[] {
    return TOOLS.map((tool) => ({ ...tool, annotations: ANNOTATIONS }));
  }

  async call(name: string, args: Fields, key: string, config: ProviderConfig, context?: RestAdapterContext): Promise<unknown> {
    const tool = TOOLS.find((item) => item.name === name);
    if (!tool) invalid("Unknown Monid operation");
    if (!context?.database) throw new MonidError("Monid requires a run journal", "policy", "not_accepted");
    if (!key.trim() || isUnresolvedSecretRef(key)) {
      throw new MonidError("Monid key unavailable", "key", "not_accepted", 401, undefined, "auth");
    }
    if (config.integration.kind !== "rest"
      || (config.integration.baseUrl && !/^https:\/\/api\.monid\.ai\/?$/.test(config.integration.baseUrl))) {
      throw new MonidError("Monid requires its official HTTPS origin", "policy", "not_accepted");
    }
    let accepted = false;
    try {
      args = { ...args };
      for (const field of ["language", "location", "site", "publishedAfter", "publishedBefore"]) {
        const value = args[field];
        if (typeof value === "string") args[field] = value.trim();
      }
      validate(tool, args);
      const operation = name as MonidTool;
      const fields = inputFor(operation, args);
      const reading = name.endsWith("_fetch");
      const deadline = timeoutOf(config, reading ? 60_000 : 35_000);
      const output = await executeMonid(context.database, key, operation, fields, deadline, context.signal);
      accepted = true;
      const data = reading ? fetchOutput(operation, output, String(args.url).trim())
        : searchOutput(operation, output, Number(args.limit ?? fields.limit ?? 6));
      // Only locally selected result fields may escape. Never expose the run, key, tenant or remote hints.
      const rendered = JSON.stringify(data);
      if (rendered.includes(key) || rendered.includes(encodeURIComponent(key))) {
        throw new MonidError("Monid response contained sensitive material", "policy", "accepted");
      }
      return { ...data, reportedCostMicros: 0 };
    } catch (error) {
      if (error instanceof MonidError) throw error;
      throw new MonidError(accepted ? "Invalid Monid provider result" : "Invalid Monid input",
        accepted ? "provider" : "request", accepted ? "accepted" : "not_accepted");
    }
  }
}
