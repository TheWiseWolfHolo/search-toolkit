import { cleanExcerpt, compileQueryMatcher, focusExcerpt, type CompiledQueryMatcher } from "./excerpt.js";
import { canonicalUrl, dedupeItems, isCitationUrl } from "./merge.js";
import { objectRecord, stringValue } from "./rest/normalize.js";
import { trimText } from "./shape.js";
import type { SearchItem } from "./types.js";

export interface RenderOptions {
  maxCharsPerItem?: number | undefined;
  dedupe?: boolean | undefined;
  /** The search query; long excerpts keep the sentences that mention it. */
  query?: string | undefined;
  /** Optional item/grounding count cap during rendering. */
  limit?: number | undefined;
  /** Maximum characters when rendering structured `output` payloads (default 2000). */
  maxOutputChars?: number | undefined;
  /**
   * Place publication date on the single-line `URL · siteName/author · date` metadata line.
   * Defaults to false in Wave 1C so legacy direct-REST assertions remain intact until Wave 2 switches globally.
   */
  compactMeta?: boolean | undefined;
}

const DEFAULT_MAX_OUTPUT_CHARS = 2_000;
const MAX_INLINE_ITEM_IMAGES = 4;

/**
 * Turn a normalized provider payload into compact text for the model. The full
 * payload stays in structuredContent; this is only what the model reads, so it
 * avoids JSON escaping, repeated metadata, and fields the model cannot use.
 */
export function renderPayload(payload: unknown, options: RenderOptions = {}): string {
  const record = objectRecord(payload);
  const parts: string[] = [];
  if (Array.isArray(record.items)) {
    const answer = typeof record.answer === "string" ? record.answer.trim() : "";
    if (answer) parts.push(`Answer:\n${answer}`);
    parts.push(renderItems(record.items, options));
  } else if (record.grounding && typeof record.grounding === "object") {
    parts.push(renderGrounding(record, options));
  } else if (typeof record.text === "string") {
    parts.push(renderAnswer(record));
  } else if (record.output !== undefined) {
    const outputBlock = renderStructuredOutput(record.output, options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS);
    if (outputBlock) parts.push(outputBlock);
  } else {
    return JSON.stringify(payload);
  }

  if (Array.isArray(record.items) && record.output !== undefined) {
    const outputBlock = renderStructuredOutput(record.output, options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS);
    if (outputBlock) parts.push(outputBlock);
  }
  const topImages = renderCompactImages(record.images);
  if (topImages) parts.push(`Images:\n${topImages}`);

  const warnings = extractWarnings(record.warnings);
  if (warnings.length) parts.push(`Warnings: ${warnings.join("; ")}`);
  return parts.filter(Boolean).join("\n\n");
}

function renderStructuredOutput(value: unknown, maxChars: number): string {
  if (value === undefined || value === null) return "";
  const raw = typeof value === "string" ? value.trim() : JSON.stringify(value);
  if (!raw) return "";
  const body = maxChars > 0 && raw.length > maxChars ? trimText(raw, maxChars) : raw;
  return `Output:\n${body}`;
}

function renderCompactImages(raw: unknown): string {
  if (!Array.isArray(raw) || !raw.length) return "";
  const lines: string[] = [];
  for (const entry of raw.slice(0, MAX_INLINE_ITEM_IMAGES)) {
    if (typeof entry === "string" && isCitationUrl(entry)) {
      lines.push(`- ${entry}`);
      continue;
    }
    const obj = objectRecord(entry);
    const url = stringValue(obj.url) ?? stringValue(obj.imageUrl);
    if (!isCitationUrl(url)) continue;
    const desc = stringValue(obj.description) ?? stringValue(obj.title);
    lines.push(desc ? `- ${desc.replace(/\s+/g, " ").trim()}: ${url}` : `- ${url}`);
  }
  if (raw.length > MAX_INLINE_ITEM_IMAGES && lines.length) {
    lines.push(`- (+${raw.length - MAX_INLINE_ITEM_IMAGES} more)`);
  }
  return lines.join("\n");
}

function extractWarnings(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const text = typeof item === "string"
      ? item.trim()
      : (stringValue(objectRecord(item).message)?.trim() ?? (item !== null && item !== undefined ? JSON.stringify(item) : ""));
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

function isPdfItem(item: Record<string, unknown>, url: string | undefined): boolean {
  const contentType = stringValue(item.contentType)?.toLowerCase() ?? "";
  if (contentType === "pdf" || contentType.includes("application/pdf")) return true;
  if (!url) return false;
  return /\.pdf(?:[?#]|$)/i.test(url);
}

function isRedundantSiteName(siteName: string, title: string, url: string | undefined): boolean {
  const normSite = siteName.toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]/g, "");
  if (!normSite) return true;
  const normTitle = title.toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]/g, "");
  if (normTitle.includes(normSite)) return true;
  const siteTokens = siteName.toLowerCase().split(/[^a-z0-9\u3400-\u9fff]+/).filter(Boolean);
  const titleTokens = new Set(title.toLowerCase().split(/[^a-z0-9\u3400-\u9fff]+/).filter(Boolean));
  if (url) {
    const parsed = URL.parse(url);
    if (parsed) {
      const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
      const normHost = host.replace(/[^a-z0-9]/g, "");
      const hostTokens = new Set(host.split(/[.\-:]+/).filter(Boolean));
      const bareHost = host.split(".")[0]?.replace(/[^a-z0-9]/g, "") ?? "";
      if (normSite === normHost || normSite === bareHost || normHost.startsWith(normSite)) return true;
      if (siteTokens.length > 0 && siteTokens.every((tok) => hostTokens.has(tok) || titleTokens.has(tok))) return true;
    }
  }
  return siteTokens.length > 0 && siteTokens.every((tok) => titleTokens.has(tok));
}

function formatInlineFlags(item: Record<string, unknown>): string[] {
  const flags: string[] = [];
  if (item.dateWindow === "outside") flags.push("[outside window]");
  else if (item.dateWindow === "unknown") flags.push("[undated]");
  if (item.quoteMatch === "unverified") flags.push("[quote unverified]");
  if (Array.isArray(item.foundBy) && item.foundBy.length > 1) {
    const hits = Array.isArray(item.hits) ? item.hits : [];
    const labels = item.foundBy.map((provider, i) => indexLabel(provider, objectRecord(hits[i]).index));
    flags.push(`[corroborated: ${labels.join(", ")}]`);
  }
  return flags;
}

export function renderItems(items: unknown[], options: RenderOptions = {}): string {
  const baseList = options.dedupe === false ? items : dedupeItems(items as SearchItem[]);
  const list = options.limit && options.limit > 0 ? baseList.slice(0, options.limit) : baseList;
  if (!list.length) return "No results.";
  const maxChars = options.maxCharsPerItem && options.maxCharsPerItem > 0 ? options.maxCharsPerItem : 0;
  const compiledQuery: CompiledQueryMatcher | undefined = maxChars > 0 ? compileQueryMatcher(options.query) : undefined;
  const inlineDate = options.compactMeta === true;

  return list.map((value, index) => {
    const item = objectRecord(value);
    const url = stringValue(item.url);
    const rawTitle = String(item.title ?? "").replace(/\s+/g, " ").trim() || (url ?? "").trim() || "(untitled)";
    const pdfTag = isPdfItem(item, url) && !/\[pdf\]/i.test(rawTitle) ? " [PDF]" : "";
    const date = stringValue(item.date);
    const titleDate = !inlineDate && date ? ` (${date})` : "";
    const lines = [`${index + 1}. ${rawTitle}${pdfTag}${titleDate}`];

    const imageUrl = stringValue(item.imageUrl);
    if (imageUrl) {
      const size = typeof item.width === "number" && typeof item.height === "number" ? ` (${item.width}×${item.height})` : "";
      lines.push(`   image: ${imageUrl}${size}`);
      const thumbnail = stringValue(item.thumbnailUrl);
      if (thumbnail && thumbnail !== imageUrl && isCitationUrl(thumbnail)) lines.push(`   thumbnail: ${thumbnail}`);
      if (url && url !== imageUrl && isCitationUrl(url)) lines.push(`   page: ${url}`);
      const source = stringValue(item.source) ?? stringValue(item.domain);
      if (source) lines.push(`   source: ${source}`);
      return lines.join("\n");
    }

    const metaParts: string[] = [];
    if (url && url !== rawTitle) metaParts.push(url);
    const siteName = stringValue(item.siteName)?.replace(/\s+/g, " ").trim();
    if (siteName && !isRedundantSiteName(siteName, rawTitle, url)) {
      metaParts.push(siteName);
    }
    const author = stringValue(item.author)?.replace(/\s+/g, " ").trim();
    if (author && author.toLowerCase() !== siteName?.toLowerCase()) {
      metaParts.push(author);
    }
    if (inlineDate && date) {
      metaParts.push(date);
    }
    const flags = formatInlineFlags(item);
    if (metaParts.length || flags.length) {
      const metaText = metaParts.join(" · ");
      const flagText = flags.join(" ");
      lines.push(`   ${metaText && flagText ? `${metaText} ${flagText}` : metaText || flagText}`);
    }

    if (Array.isArray(item.also) && item.also.length) {
      const alsoParts = item.also
        .map((entry) => {
          const rec = objectRecord(entry);
          const alsoUrl = stringValue(rec.url);
          if (!alsoUrl) return "";
          const label = stringValue(rec.label)?.replace(/\s+/g, " ").trim();
          return label && label !== alsoUrl ? `${label} (${alsoUrl})` : alsoUrl;
        })
        .filter(Boolean);
      if (alsoParts.length) lines.push(`   also: ${alsoParts.join("; ")}`);
    }

    const cleaned = cleanExcerpt(stringValue(item.text) ?? "");
    const text = cleaned && maxChars > 0 ? focusExcerpt(cleaned, compiledQuery, maxChars) : cleaned;
    if (text && text !== rawTitle && text !== url) lines.push(indent(text));

    if (Array.isArray(item.images) && item.images.length) {
      const imgUrls = item.images
        .slice(0, MAX_INLINE_ITEM_IMAGES)
        .map((entry) => (typeof entry === "string" ? entry : stringValue(objectRecord(entry).url)))
        .filter((u): u is string => isCitationUrl(u));
      if (imgUrls.length) {
        const extra = item.images.length > imgUrls.length ? ` (+${item.images.length - imgUrls.length} more)` : "";
        lines.push(`   images: ${imgUrls.join(", ")}${extra}`);
      }
    }

    return lines.join("\n");
  }).join("\n");
}

function indexLabel(provider: unknown, index: unknown): string {
  return typeof index === "string" && index !== provider ? `${provider} [${index}]` : String(provider);
}

export function renderGrounding(data: Record<string, unknown>, options: RenderOptions = {}): string {
  const grounding = objectRecord(data.grounding);
  const sources = objectRecord(data.sources);
  const allGroups = [
    ...(Array.isArray(grounding.generic) ? grounding.generic : []),
    ...(Array.isArray(grounding.map) ? grounding.map : []),
    ...(grounding.poi && typeof grounding.poi === "object" ? [grounding.poi] : []),
  ];
  const groups = options.limit && options.limit > 0 ? allGroups.slice(0, options.limit) : allGroups;
  if (!groups.length) return "No grounding results.";

  const maxChars = options.maxCharsPerItem && options.maxCharsPerItem > 0 ? options.maxCharsPerItem : 0;
  const compiledQuery: CompiledQueryMatcher | undefined = maxChars > 0 ? compileQueryMatcher(options.query) : undefined;

  return groups.map((value, index) => {
    const group = objectRecord(value);
    const url = stringValue(group.url) ?? "";
    const source = Object.hasOwn(sources, url) ? objectRecord(sources[url]) : {};
    const title = (stringValue(group.title) ?? stringValue(group.name) ?? stringValue(source.title) ?? url).replace(/\s+/g, " ").trim() || "(untitled)";
    const host = stringValue(source.hostname);
    const rawAge = Array.isArray(source.age)
      ? source.age.map(String).find((entry) => /^\d{4}-\d{2}-\d{2}/.test(entry)) ?? source.age.map(String)[0]
      : undefined;
    const age = rawAge && /^\d{4}-\d{2}-\d{2}/.test(rawAge) ? rawAge.slice(0, 10) : rawAge;
    const metaParts = [url, host && !url.includes(host) ? host : undefined, age].filter(Boolean);

    const rawSnippets = Array.isArray(group.snippets)
      ? group.snippets.map((snippet) => cleanExcerpt(String(snippet ?? ""))).filter(Boolean)
      : [];

    const snippetLines: string[] = [];
    if (maxChars > 0 && rawSnippets.length) {
      let remaining = maxChars;
      for (const snippet of rawSnippets) {
        if (remaining <= 0) break;
        const fitted = snippet.length <= remaining ? snippet : focusExcerpt(snippet, compiledQuery, remaining);
        if (!fitted) break;
        snippetLines.push(`   - ${fitted.replace(/\n/g, "\n     ")}`);
        remaining -= fitted.length + 2;
      }
    } else {
      for (const snippet of rawSnippets) {
        snippetLines.push(`   - ${snippet.replace(/\n/g, "\n     ")}`);
      }
    }

    return [
      `${index + 1}. ${title}`,
      ...(metaParts.length ? [`   ${metaParts.join(" · ")}`] : []),
      ...snippetLines,
    ].join("\n");
  }).join("\n");
}

function renderAnswer(data: Record<string, unknown>): string {
  const text = String(data.text ?? "").trim() || "(empty answer)";
  const seen = new Map<string, { url: string; title?: string }>();
  for (const entry of Array.isArray(data.citations) ? data.citations : []) {
    const citation = typeof entry === "string" ? { url: entry } : objectRecord(entry);
    const url = stringValue(citation.url);
    if (!isCitationUrl(url)) continue;
    const key = canonicalUrl(url);
    const title = stringValue(citation.title);
    const existing = seen.get(key);
    if (!existing) {
      seen.set(key, title ? { url, title } : { url });
      continue;
    }
    if (!existing.title && title) seen.set(key, { url, title });
  }
  const sources = Array.from(seen.values()).map(
    (entry, index) => `${index + 1}. ${entry.title ? `${entry.title} — ` : ""}${entry.url}`,
  );
  return sources.length ? `${text}\n\nSources:\n${sources.join("\n")}` : text;
}

/** Compact single-screen summary of `search_pool_status` snapshots for low-token model consumption. */
export function renderStatusSummary(snapshot: unknown): string {
  const root = objectRecord(snapshot);
  const profile = stringValue(root.profile) ?? "unknown";
  const routing = objectRecord(root.routing);
  const preset = stringValue(routing.preset);
  const toolCount = typeof root.toolCount === "number" ? root.toolCount : undefined;
  const cache = objectRecord(root.cache);
  const cacheText = cache.enabled === false
    ? "cache=off"
    : typeof cache.entries === "number"
      ? `cache=${cache.entries} entries`
      : undefined;

  const headerParts = [
    `profile=${profile}`,
    ...(preset ? [`preset=${preset}`] : []),
    ...(toolCount !== undefined ? [`tools=${toolCount}`] : []),
    ...(cacheText ? [cacheText] : []),
  ];
  const lines = [`Status (${headerParts.join(", ")})`];

  const providers = Array.isArray(root.providers) ? root.providers : [];
  for (const raw of providers) {
    const p = objectRecord(raw);
    const name = stringValue(p.name) ?? "unknown";
    const enabled = p.enabled === true;
    const auto = Array.isArray(p.auto) && p.auto.length ? (p.auto as unknown[]).map(String).join(",") : "manual";
    const rot = objectRecord(p.rotation);
    const details: string[] = [];
    if (!enabled) {
      details.push("disabled");
    } else {
      details.push(`auto=[${auto}]`);
      const keyCount = typeof rot.keyCount === "number" ? rot.keyCount : 0;
      if (keyCount > 0) {
        const healthy = typeof rot.healthy === "number" ? rot.healthy : 0;
        const statusParts = [`keys=${healthy}/${keyCount} ok`];
        if (typeof rot.cooldown === "number" && rot.cooldown > 0) statusParts.push(`${rot.cooldown} cooldown`);
        if (typeof rot.exhausted === "number" && rot.exhausted > 0) statusParts.push(`${rot.exhausted} exhausted`);
        if (typeof rot.disabled === "number" && rot.disabled > 0) statusParts.push(`${rot.disabled} disabled`);
        details.push(statusParts.join(", "));
      } else {
        details.push("keyless");
      }
      if (typeof rot.remaining === "number") {
        const unit = stringValue(rot.quotaUnit) ?? "";
        details.push(`balance=${rot.remaining}${unit ? ` ${unit}` : ""}${rot.lowBalance === true ? " [low]" : ""}`);
      }
      if (typeof p.recentFailure === "number" && p.recentFailure > 0) {
        details.push(`fail=${p.recentFailure}`);
      }
      if (typeof p.latencyMs === "number") {
        details.push(`${p.latencyMs}ms`);
      }
    }
    lines.push(`- ${name}: ${details.join(" | ")}`);
  }

  const warnings = extractWarnings(root.warnings);
  if (warnings.length) lines.push(`Warnings: ${warnings.join("; ")}`);
  return lines.join("\n");
}

/** Compact summary of `search_rotation_probe` results. */
export function renderProbeSummary(snapshot: unknown): string {
  const root = objectRecord(snapshot);
  const provider = stringValue(root.provider) ?? "unknown";
  const tool = stringValue(root.tool) ?? "unknown";
  const attempts = Array.isArray(root.attempts) ? root.attempts : [];
  const okCount = attempts.filter((entry) => objectRecord(entry).ok === true).length;
  const lines = [`Probe ${provider}/${tool}: ${okCount}/${attempts.length} ok`];
  for (const raw of attempts) {
    const attempt = objectRecord(raw);
    const slot = attempt.slot !== undefined ? `slot=${String(attempt.slot)}` : "slot=?";
    const masked = stringValue(attempt.masked);
    const outcome = attempt.ok === true ? "ok" : "error";
    const status = typeof attempt.status === "number" ? ` (${attempt.status})` : "";
    const latency = typeof attempt.latencyMs === "number" ? ` ${attempt.latencyMs}ms` : "";
    const error = stringValue(attempt.error);
    lines.push(`- ${slot}${masked ? ` (${masked})` : ""}: ${outcome}${status}${latency}${error ? ` — ${error}` : ""}`);
  }
  return lines.join("\n");
}

function indent(text: string): string {
  return text.split("\n").map((line) => `   ${line}`).join("\n");
}
