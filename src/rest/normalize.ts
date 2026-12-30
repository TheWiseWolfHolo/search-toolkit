import type { ImageSearchItem, SearchItem } from "../types.js";
import { safeSlice } from "../shape.js";

export const DEFAULT_ITEM_TEXT_CHARS = 16_000;

export const numberArg = (args: Record<string, unknown>, name: string, fallback: number) => {
  const value = args[name];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
};

export function optionalIntArg(args: Record<string, unknown>, name: string, minimum: number, maximum: number): number | undefined {
  const value = numberValue(args[name]);
  return value === undefined ? undefined : Math.min(maximum, Math.max(minimum, Math.round(value)));
}

export function intArg(args: Record<string, unknown>, name: string, fallback: number, minimum: number, maximum: number): number {
  return optionalIntArg(args, name, minimum, maximum) ?? fallback;
}

export const stringArg = (args: Record<string, unknown>, name: string, fallback = "") =>
  typeof args[name] === "string" ? args[name] : fallback;

export function arrayArg(args: Record<string, unknown>, name: string): string[] {
  return Array.isArray(args[name]) ? args[name].map(String).map((value) => value.trim()).filter(Boolean) : [];
}

export function objectValue(value: unknown, key: string): string {
  if (!value || typeof value !== "object") return "";
  const field = (value as Record<string, unknown>)[key];
  if (typeof field === "string") return field;
  if (typeof field === "number" || typeof field === "boolean") return String(field);
  return "";
}

export function objectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

export function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

const DATE_KEYS = [
  "publish_date", "published_date", "publishedDate", "publishedAt", "published_at", "publishedTime",
  "published", "page_time", "date", "page_age", "age",
];
const PLACEHOLDER_DATE = /^(?:n\/a|null|none|unknown|undefined|-+)$/i;
const RFC2822_OR_NAMED_DATE = /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),?\s+)?\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{4}\b|^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+\d{4}\b/i;
const ISO_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T\sZ+\-])/;
const SLASH_DATE_RE = /^(\d{4})\/(\d{1,2})\/(\d{1,2})(?:$|[T\s])/;
const ZH_DATE_RE = /^(\d{4})年(\d{1,2})月(\d{1,2})日/;
const EN_RELATIVE_RE = /^(\d+|an?|one)\s+(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|wks?|w|months?|mos?|years?|yrs?|y)\s+ago$/i;
const ZH_RELATIVE_RE = /^(\d+)\s*(秒|分钟|小时|天|日|周|星期|个月|年)前$/;
// Keep default false while legacy assertions in tests/output.test.ts:230,246 (outside Wave 2B's writable list)
// still assert raw relative strings ("2 days ago", "2 hours ago"). Flip to true when updating tests/output.test.ts.
const DEFAULT_RESOLVE_RELATIVE = false;

export interface PickDateOptions {
  /** Convert common relative phrases ("3 hours ago", "2 days ago", "yesterday", "1 week ago") to YYYY-MM-DD. */
  resolveRelative?: boolean;
  /** Reference epoch ms for relative date conversion (defaults to Date.now()). */
  now?: number;
}

/** Validate a real Gregorian calendar date (1900..2100) and format as YYYY-MM-DD. */
function validCalendarDate(year: number, month: number, day: number): string | undefined {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return undefined;
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year
    || date.getUTCMonth() !== month - 1
    || date.getUTCDate() !== day
  ) {
    return undefined;
  }
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Convert common relative time strings ("3 hours ago", "2 days ago", "yesterday", "1 week ago", "2天前") to UTC YYYY-MM-DD. */
export function parseRelativeDate(raw: string, now = Date.now()): string | undefined {
  if (!Number.isFinite(now)) return undefined;
  const text = raw.replace(/[\r\n]+/g, " ").trim();
  if (!text) return undefined;
  const lower = text.toLowerCase();
  const base = new Date(now);
  const toIsoDay = (ms: number): string | undefined => {
    const d = new Date(ms);
    const y = d.getUTCFullYear();
    return Number.isFinite(d.getTime()) && y >= 1970 && y <= 2100 ? d.toISOString().slice(0, 10) : undefined;
  };
  if (lower === "just now" || lower === "today" || text === "刚刚" || text === "今天") {
    return toIsoDay(now);
  }
  if (lower === "yesterday" || text === "昨天") {
    return toIsoDay(now - 86_400_000);
  }
  if (text === "前天") {
    return toIsoDay(now - 2 * 86_400_000);
  }

  let amount: number | undefined;
  let unit: string | undefined;
  const enMatch = text.match(EN_RELATIVE_RE);
  if (enMatch) {
    const countToken = enMatch[1]!.toLowerCase();
    amount = countToken === "a" || countToken === "an" || countToken === "one" ? 1 : Number(countToken);
    unit = enMatch[2]!.toLowerCase();
  } else {
    const zhMatch = text.match(ZH_RELATIVE_RE);
    if (zhMatch) {
      amount = Number(zhMatch[1]);
      unit = zhMatch[2]!;
    }
  }
  if (amount === undefined || !Number.isFinite(amount) || amount < 0 || amount > 10_000 || !unit) {
    return undefined;
  }

  if (unit === "s" || unit.startsWith("sec") || unit === "秒") return toIsoDay(now - amount * 1_000);
  if (unit === "m" || unit.startsWith("min") || unit === "分钟") return toIsoDay(now - amount * 60_000);
  if (unit === "h" || unit.startsWith("hr") || unit.startsWith("hour") || unit === "小时") return toIsoDay(now - amount * 3_600_000);
  if (unit === "d" || unit.startsWith("day") || unit === "天" || unit === "日") return toIsoDay(now - amount * 86_400_000);
  if (unit === "w" || unit.startsWith("wk") || unit.startsWith("week") || unit === "周" || unit === "星期") {
    return toIsoDay(now - amount * 7 * 86_400_000);
  }
  if (unit.startsWith("mo") || unit === "个月") {
    const targetMonthIndex = base.getUTCFullYear() * 12 + base.getUTCMonth() - amount;
    const targetYear = Math.floor(targetMonthIndex / 12);
    const targetMonth = ((targetMonthIndex % 12) + 12) % 12;
    const lastDayOfMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
    const clampedDay = Math.min(base.getUTCDate(), lastDayOfMonth);
    return validCalendarDate(targetYear, targetMonth + 1, clampedDay);
  }
  if (unit === "y" || unit.startsWith("yr") || unit.startsWith("year") || unit === "年") {
    const targetYear = base.getUTCFullYear() - amount;
    const targetMonth = base.getUTCMonth();
    const lastDayOfMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
    const clampedDay = Math.min(base.getUTCDate(), lastDayOfMonth);
    return validCalendarDate(targetYear, targetMonth + 1, clampedDay);
  }
  return undefined;
}

/** Safely convert a numeric Unix epoch (seconds, ms, us, or ns) to YYYY-MM-DD, returning undefined when out of bounds. */
export function formatEpochDate(raw: number): string | undefined {
  if (!Number.isFinite(raw) || raw <= 1e8) return undefined;
  let ms = raw;
  if (ms < 1e11) ms = raw * 1000;
  else if (ms >= 1e17) ms = raw / 1e6;
  else if (ms >= 1e14) ms = raw / 1e3;
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return undefined;
  const date = new Date(ms);
  const time = date.getTime();
  if (!Number.isFinite(time)) return undefined;
  const year = date.getUTCFullYear();
  if (year < 1970 || year > 2100) return undefined;
  return date.toISOString().slice(0, 10);
}

/** First usable date-like field; ISO/slash/Chinese/RFC2822 dates and Unix epochs are validated and normalized to YYYY-MM-DD. */
export function pickDate(
  item: Record<string, unknown>,
  keys: readonly string[] = DATE_KEYS,
  options: PickDateOptions = {},
): string | undefined {
  const resolveRelative = options.resolveRelative ?? DEFAULT_RESOLVE_RELATIVE;
  for (const key of keys) {
    const value = item[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      if (Number.isInteger(value) && value >= 1900 && value <= 2100) return String(value);
      const epoch = formatEpochDate(value);
      if (epoch) return epoch;
      continue;
    }
    if (typeof value !== "string") continue;
    const text = value.replace(/[\r\n]+/g, " ").trim();
    if (!text || PLACEHOLDER_DATE.test(text)) continue;

    // 10 (s), 13 (ms), 16 (us), 19 (ns) digit string timestamps; slice first 13 digits for us/ns to avoid float rounding.
    if (/^\d{10}$|^\d{13}$|^\d{16}$|^\d{19}$/.test(text)) {
      const msValue = text.length >= 16 ? Number(text.slice(0, 13)) : Number(text);
      const epoch = formatEpochDate(msValue);
      if (epoch) return epoch;
      continue;
    }

    const isoMatch = text.match(ISO_PREFIX_RE);
    if (isoMatch) {
      const valid = validCalendarDate(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
      if (valid) return valid;
      continue;
    }

    const slashMatch = text.match(SLASH_DATE_RE);
    if (slashMatch) {
      const valid = validCalendarDate(Number(slashMatch[1]), Number(slashMatch[2]), Number(slashMatch[3]));
      if (valid) return valid;
      continue;
    }

    const zhMatch = text.match(ZH_DATE_RE);
    if (zhMatch) {
      const valid = validCalendarDate(Number(zhMatch[1]), Number(zhMatch[2]), Number(zhMatch[3]));
      if (valid) return valid;
      continue;
    }

    if (RFC2822_OR_NAMED_DATE.test(text)) {
      const hasZone = /(?:GMT|UTC|[+-]\d{2}:?\d{2}|Z)\s*$/i.test(text);
      const parsedMs = Date.parse(hasZone ? text : `${text} UTC`);
      if (Number.isFinite(parsedMs)) {
        const parsedDate = new Date(parsedMs);
        const year = parsedDate.getUTCFullYear();
        if (year >= 1970 && year <= 2100) return parsedDate.toISOString().slice(0, 10);
      }
      continue;
    }

    if (resolveRelative) {
      const relative = parseRelativeDate(text, options.now);
      if (relative) return relative;
    }

    return safeSlice(text, 0, 40);
  }
  return undefined;
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  shy: "",
  zwj: "",
  zwnj: "",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  sbquo: "‚",
  bdquo: "„",
  laquo: "«",
  raquo: "»",
  lsaquo: "‹",
  rsaquo: "›",
  middot: "·",
  bull: "•",
  copy: "©",
  reg: "®",
  trade: "™",
  euro: "€",
  pound: "£",
  yen: "¥",
  cent: "¢",
  curren: "¤",
  times: "×",
  divide: "÷",
  plusmn: "±",
  minus: "−",
  deg: "°",
  micro: "µ",
  para: "¶",
  sect: "§",
  frac12: "½",
  frac14: "¼",
  frac34: "¾",
  sup1: "¹",
  sup2: "²",
  sup3: "³",
  larr: "←",
  rarr: "→",
  uarr: "↑",
  darr: "↓",
  harr: "↔",
  le: "≤",
  ge: "≥",
  ne: "≠",
  approx: "≈",
  infin: "∞",
  sol: "/",
  bsol: "\\",
  colon: ":",
  semi: ";",
  comma: ",",
  period: ".",
  excl: "!",
  quest: "?",
  num: "#",
  percnt: "%",
  commat: "@",
  lpar: "(",
  rpar: ")",
  lsqb: "[",
  rsqb: "]",
  lcub: "{",
  rcub: "}",
  verbar: "|",
  equals: "=",
  plus: "+",
  ast: "*",
  lowbar: "_",
  hat: "^",
  tilde: "~",
  grave: "`",
};

// WHATWG HTML5 §13.2.5.73 numeric character reference Windows-1252 replacement table for 0x80–0x9F.
const WIN1252_C1_MAP: Readonly<Record<number, number>> = {
  0x80: 0x20ac,
  0x82: 0x201a,
  0x83: 0x0192,
  0x84: 0x201e,
  0x85: 0x2026,
  0x86: 0x2020,
  0x87: 0x2021,
  0x88: 0x02c6,
  0x89: 0x2030,
  0x8a: 0x0160,
  0x8b: 0x2039,
  0x8c: 0x0152,
  0x8e: 0x017d,
  0x91: 0x2018,
  0x92: 0x2019,
  0x93: 0x201c,
  0x94: 0x201d,
  0x95: 0x2022,
  0x96: 0x2013,
  0x97: 0x2014,
  0x98: 0x02dc,
  0x99: 0x2122,
  0x9a: 0x0161,
  0x9b: 0x203a,
  0x9c: 0x0153,
  0x9e: 0x017e,
  0x9f: 0x0178,
};

function decodeNumericCodePoint(cp: number, rawMatch: string): string {
  if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    return rawMatch;
  }
  // Drop NUL and non-printable C0/DEL controls (preserve tab 0x09, LF 0x0A, CR 0x0D).
  if (
    cp === 0
    || (cp >= 0x01 && cp <= 0x08)
    || cp === 0x0b
    || cp === 0x0c
    || (cp >= 0x0e && cp <= 0x1f)
    || cp === 0x7f
  ) {
    return "";
  }
  if (cp >= 0x80 && cp <= 0x9f) {
    const mapped = WIN1252_C1_MAP[cp];
    return mapped !== undefined ? String.fromCodePoint(mapped) : "";
  }
  return String.fromCodePoint(cp);
}

/** Remove search-highlight markup and safely decode HTML5/numeric entities without NUL or C0/C1 control injection. */
export function cleanHighlightText(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?(?:strong|b|em|i|mark|span)(?:\s[^>]*)?>/gi, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (match, entity: string) => {
      if (entity.startsWith("#x") || entity.startsWith("#X")) {
        return decodeNumericCodePoint(Number.parseInt(entity.slice(2), 16), match);
      }
      if (entity.startsWith("#")) {
        return decodeNumericCodePoint(Number.parseInt(entity.slice(1), 10), match);
      }
      return ENTITIES[entity.toLowerCase()] ?? match;
    });
}

export interface NormalizeOptions {
  dateKeys?: readonly string[];
  /** Strip highlight tags and decode entities (Brave). */
  html?: boolean;
  /** Maximum characters to retain in `item.text` (defaults to DEFAULT_ITEM_TEXT_CHARS). */
  maxChars?: number;
  /** Convert relative date phrases ("2 days ago", "yesterday") into YYYY-MM-DD. */
  resolveRelative?: boolean;
  /** Reference epoch ms for relative date conversion. */
  now?: number;
}

function firstNonEmptyString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string" && entry.trim()) out.push(entry.trim());
  }
  return out;
}

function extractAuthor(item: Record<string, unknown>, clean: (text: string) => string): string | undefined {
  const raw = item.author ?? item.authors;
  if (typeof raw === "string") {
    const cleaned = clean(raw).trim();
    return cleaned || undefined;
  }
  if (Array.isArray(raw)) {
    const names: string[] = [];
    for (const entry of raw) {
      if (typeof entry === "string" && entry.trim()) {
        names.push(clean(entry).trim());
      } else if (entry && typeof entry === "object") {
        const name = firstNonEmptyString((entry as Record<string, unknown>).name, (entry as Record<string, unknown>).fullName);
        if (name) names.push(clean(name));
      }
    }
    const joined = names.filter(Boolean).join(", ");
    return joined || undefined;
  }
  return undefined;
}

function extractItemLinks(item: Record<string, unknown>): string[] {
  const rawLinks = Array.isArray(item.links)
    ? item.links
    : Array.isArray(objectRecord(item.extras).links)
      ? objectRecord(item.extras).links as unknown[]
      : [];
  if (!rawLinks.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of rawLinks) {
    let href = "";
    if (typeof entry === "string") {
      href = entry.trim();
    } else if (entry && typeof entry === "object") {
      const rec = entry as Record<string, unknown>;
      href = firstNonEmptyString(rec.url, rec.href);
    }
    if (href && !seen.has(href)) {
      seen.add(href);
      out.push(href);
      if (out.length >= 50) break;
    }
  }
  return out;
}

export function normalizeItem(value: unknown, options: NormalizeOptions = {}): SearchItem {
  const item = objectRecord(value);
  const clean = options.html ? cleanHighlightText : (text: string) => text;
  const maxChars = options.maxChars ?? DEFAULT_ITEM_TEXT_CHARS;
  const date = pickDate(item, options.dateKeys, {
    ...(options.resolveRelative !== undefined ? { resolveRelative: options.resolveRelative } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  // Exa highlights belong to the containing result, even when nearby hits share a title or canonical URL.
  const highlights = stringList(item.highlights);
  const primaryNonSummary = firstNonEmptyString(item.text, highlights.join("\n"), item.snippet, item.description, item.content);
  const rawSummary = firstNonEmptyString(item.summary, item.Summary);
  const primaryText = primaryNonSummary || rawSummary;
  const extraSnippets = stringList(item.extra_snippets);
  const scholarMeta = [
    typeof item.publicationInfo === "string" ? item.publicationInfo.trim() : "",
    typeof item.citedBy === "number" ? `Cited by ${item.citedBy}` : "",
    // Serper Scholar names an open-access copy when one exists.
    typeof item.pdfUrl === "string" && item.pdfUrl.trim() ? `PDF: ${item.pdfUrl.trim()}` : "",
  ].filter(Boolean).join(" · ");
  const combined = [scholarMeta, primaryText, ...extraSnippets].filter(Boolean).join("\n");

  const author = extractAuthor(item, clean);
  const rawSiteName = firstNonEmptyString(item.site_name, item.siteName, item.source, item.publisher);
  const siteName = rawSiteName ? clean(rawSiteName) : undefined;
  const score = numberValue(item.score) ?? numberValue(item.rerankScore) ?? numberValue(item.rerank_score);
  const authority = numberValue(item.authority) ?? numberValue(item.authority_score);
  const summary = rawSummary && primaryNonSummary && rawSummary !== primaryNonSummary
    ? safeSlice(clean(rawSummary), 0, maxChars)
    : undefined;
  const links = extractItemLinks(item);

  return {
    title: clean(firstNonEmptyString(item.title, item.name, item.Title, item.url, item.link, item.Url)),
    url: firstNonEmptyString(item.url, item.link, item.Url),
    text: safeSlice(clean(combined), 0, maxChars),
    ...(highlights.length ? { highlights } : {}),
    ...(date ? { date } : {}),
    ...(author ? { author } : {}),
    ...(siteName ? { siteName } : {}),
    ...(score !== undefined ? { score } : {}),
    ...(authority !== undefined ? { authority } : {}),
    ...(summary ? { summary } : {}),
    ...(links.length ? { links } : {}),
  };
}

export function normalizeYouSection(
  value: unknown,
  section: "web" | "news",
  maxChars = DEFAULT_ITEM_TEXT_CHARS,
): Array<SearchItem & { section: string }> {
  if (!Array.isArray(value)) return [];
  return value.map((row) => {
    const item = objectRecord(row);
    const contents = objectRecord(item.contents);
    const highlights = stringList(contents.highlights);
    const markdown = typeof contents.markdown === "string" && contents.markdown.trim() ? [contents.markdown.trim()] : [];
    const snippets = stringList(item.snippets);
    const date = pickDate(item, ["page_age", "publish_date", "date"]);
    const description = firstNonEmptyString(item.description);
    const body = highlights.length
      ? highlights
      : markdown.length
        ? markdown
        : snippets.length
          ? snippets
          : description
            ? [description]
            : [];
    const itemHighlights = highlights.length ? highlights : (!markdown.length && snippets.length > 1 ? snippets : []);
    const url = firstNonEmptyString(item.url);
    return {
      section,
      title: firstNonEmptyString(item.title, url),
      url,
      text: safeSlice(body.join("\n"), 0, maxChars),
      ...(itemHighlights.length ? { highlights: itemHighlights } : {}),
      ...(date ? { date } : {}),
    };
  });
}

export function normalizeYouKnowledge(
  value: unknown,
  maxChars = DEFAULT_ITEM_TEXT_CHARS,
): Array<SearchItem & { section: string }> {
  if (!Array.isArray(value)) return [];
  return value.map((row) => {
    const item = objectRecord(row);
    const attributions = Array.isArray(item.attribution)
      ? item.attribution
          .map((entry) => stringValue(objectRecord(entry).name))
          .filter((name): name is string => Boolean(name))
      : [];
    const credit = attributions.length ? ` (Source: ${attributions.join(", ")})` : "";
    const date = pickDate(item, ["as_of", "date"]);
    const baseDesc = firstNonEmptyString(item.description, item.summary, item.subtitle);
    const facts: string[] = [];
    if (Array.isArray(item.facts)) {
      for (const entry of item.facts.slice(0, 8)) {
        const fact = objectRecord(entry);
        const k = firstNonEmptyString(fact.label, fact.name, fact.key);
        const v = firstNonEmptyString(fact.value, fact.text);
        if (k && v) facts.push(`${k}: ${v}`);
        else if (v) facts.push(v);
      }
    }
    const listSummary = Array.isArray(item.items)
      ? item.items.slice(0, 8).map((entry) => {
          const obj = objectRecord(entry);
          const name = firstNonEmptyString(obj.title, obj.name, obj.label);
          const desc = firstNonEmptyString(obj.description, obj.value, obj.subtitle);
          return name && desc ? `${name}: ${desc}` : name || desc;
        }).filter(Boolean)
      : [];
    const body = [baseDesc, ...facts, ...listSummary].filter(Boolean).join("\n");
    return {
      section: "knowledge",
      title: firstNonEmptyString(item.title, item.name) || "Knowledge",
      url: firstNonEmptyString(item.url),
      text: safeSlice(`${body}${credit}`, 0, maxChars),
      ...(date ? { date } : {}),
    };
  });
}

export function normalizeParallelItem(value: unknown, maxChars = DEFAULT_ITEM_TEXT_CHARS): SearchItem {
  const item = objectRecord(value);
  const excerpts = stringList(item.excerpts);
  const date = pickDate(item, ["publish_date", "published_date", "date"]);
  const url = firstNonEmptyString(item.url);
  return {
    title: firstNonEmptyString(item.title, url),
    url,
    text: safeSlice(excerpts.join("\n"), 0, maxChars),
    // Populate highlights for multi-excerpt items so assessSearchScope checks each passage independently
    // without distorting mergeItems single-excerpt richness scoring against longer descriptions.
    ...(excerpts.length > 1 ? { highlights: excerpts } : {}),
    ...(date ? { date } : {}),
  };
}

function extractProviderSearchItems(
  provider: string | undefined,
  upstreamTool: string,
  payload: unknown,
): SearchItem[] | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const obj = payload as Record<string, unknown>;
  if (provider === "parallel_mcp" && Array.isArray(obj.results)) {
    return upstreamTool === "image_search"
      ? obj.results.map(normalizeParallelImage).filter((item) => Boolean(item.imageUrl))
      : obj.results.map((item) => normalizeParallelItem(item)).filter((item) => Boolean(item.url));
  }
  if (provider === "you_mcp" && obj.results && typeof obj.results === "object" && !Array.isArray(obj.results)) {
    const results = objectRecord(obj.results);
    return [
      ...normalizeYouKnowledge(results.knowledge),
      ...normalizeYouSection(results.web, "web"),
      ...normalizeYouSection(results.news, "news"),
    ];
  }
  return undefined;
}

/**
 * Parse search results from an upstream MCP tool response (Exa text blocks,
 * Tavily/Firecrawl/AnySearch JSON or structuredContent) into normalized SearchItems.
 */
export function extractUpstreamSearchItems(upstreamTool: string, output: unknown, provider?: string): SearchItem[] | undefined {
  if (!/search/i.test(upstreamTool) || /(?:fetch|extract|scrape|crawl|map)/i.test(upstreamTool)) return undefined;
  const record = objectRecord(output);
  if (record.isError === true) return undefined;

  const providerStructured = extractProviderSearchItems(provider, upstreamTool, record.structuredContent);
  if (providerStructured !== undefined) return providerStructured;

  const fromStructured = itemsFromObject(record.structuredContent);
  if (fromStructured?.length) return fromStructured;
  let foundEmptyList = fromStructured?.length === 0;

  const content = Array.isArray(record.content) ? record.content : [];
  const texts = content
    .map((block) => objectRecord(block))
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => String(block.text).trim())
    .filter(Boolean);
  if (!texts.length) return fromStructured;

  for (const text of texts) {
    if (text.startsWith("{") || text.startsWith("[")) {
      try {
        const parsed = JSON.parse(text) as unknown;
        if (parsed && typeof parsed === "object" && "searchToolkitRoute" in (parsed as Record<string, unknown>)) continue;
        const providerParsed = extractProviderSearchItems(provider, upstreamTool, parsed);
        if (providerParsed !== undefined) return providerParsed;
        const items = itemsFromObject(parsed);
        if (items?.length) return items;
        if (items?.length === 0) foundEmptyList = true;
      } catch {
        // Not JSON; try structured text parsing below.
      }
    }
  }

  const combined = texts
    .filter((text) => !text.startsWith('{"searchToolkitRoute"'))
    .join("\n\n");
  return parseTitleUrlBlocks(combined) ?? parseMarkdownResultBlocks(combined) ?? (foundEmptyList ? [] : undefined);
}

/** AnySearch-style Markdown: `### 1. Title`, then `- **URL**: …`, then bullet text ending in `date: …`. */
function parseMarkdownResultBlocks(text: string): SearchItem[] | undefined {
  const blocks = text.split(/\r?\n(?=###\s+\d+\.\s)/).filter((block) => /^###\s+\d+\.\s/.test(block.trim()));
  const items: SearchItem[] = [];
  for (const block of blocks) {
    const match = block.trim().match(/^###\s+\d+\.\s+([^\r\n]+)\r?\n-\s+\*\*URL\*\*:\s*(https?:\/\/\S+)([\s\S]*)$/);
    if (!match) continue;
    let body = (match[3] ?? "").split(/\r?\n/).map((line) => line.replace(/^\s*-\s+/, "").trim()).filter(Boolean).join("\n");
    let date: string | undefined;
    const dated = body.match(/^(?:\*\*)?(?:published|date)(?:\*\*)?:[ \t]*([^\n]+)$/im)
      ?? body.match(/[ \t]+date:[ \t]*([^\n]+)$/i);
    if (dated?.[1]) {
      const rawDate = dated[1].trim();
      if (rawDate && !PLACEHOLDER_DATE.test(rawDate)) {
        const isoMatch = rawDate.match(ISO_PREFIX_RE);
        date = isoMatch
          ? validCalendarDate(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]))
          : safeSlice(rawDate, 0, 40);
      }
      body = body.replace(dated[0], "").replace(/\n{2,}/g, "\n").trim();
    }
    items.push({
      title: (match[1] ?? "").trim(),
      url: (match[2] ?? "").trim(),
      text: safeSlice(body, 0, DEFAULT_ITEM_TEXT_CHARS),
      ...(date ? { date } : {}),
    });
  }
  return items.length ? items : undefined;
}

const ITEM_LIST_KEYS = ["results", "result", "items", "data", "organic", "web", "news"] as const;

function itemsFromObject(value: unknown, depth = 0): SearchItem[] | undefined {
  if (depth > 2) return undefined;
  if (Array.isArray(value)) {
    if (!value.length) return [];
    const items = value.map((entry) => normalizeItem(entry)).filter((item) => Boolean(item.url));
    return items.length ? items : undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const obj = value as Record<string, unknown>;
  let foundEmptyList = false;
  for (const key of ITEM_LIST_KEYS) {
    const candidate = obj[key];
    if (Array.isArray(candidate)) {
      if (!candidate.length) foundEmptyList = true;
      const items = candidate.map((entry) => normalizeItem(entry)).filter((item) => Boolean(item.url));
      if (items.length) return items;
    } else if (candidate && typeof candidate === "object") {
      const nested = itemsFromObject(candidate, depth + 1);
      if (nested?.length) return nested;
      if (nested?.length === 0) foundEmptyList = true;
    }
  }
  return foundEmptyList ? [] : undefined;
}

function parseTitleUrlBlocks(text: string): SearchItem[] | undefined {
  if (!/(?:^|\n)Title:\s*.+\r?\nURL:\s*https?:\/\//i.test(text)) return undefined;
  const chunks = text
    .split(/(?:^|\r?\n(?:---\r?\n\s*)?)(?=Title:\s*[^\r\n]+\r?\nURL:\s*https?:\/\/)/i)
    .map((chunk) => chunk.trim())
    .filter(Boolean);
  const items: SearchItem[] = [];
  for (const chunk of chunks) {
    const match = chunk.match(/^Title:\s*([^\r\n]+)\r?\nURL:\s*(https?:\/\/[^\s\r\n]+)([\s\S]*)$/i);
    if (!match) continue;
    const title = (match[1] ?? "").trim();
    const url = (match[2] ?? "").trim();
    let rest = (match[3] ?? "").trim();
    let date: string | undefined;
    const headerLines = rest.split(/\r?\n/);
    let bodyStart = 0;
    for (; bodyStart < headerLines.length; bodyStart += 1) {
      const line = (headerLines[bodyStart] ?? "").trim();
      if (!line) continue;
      const pubMatch = line.match(/^(?:Published(?:\s+Date)?|Date):\s*(.*)$/i);
      if (pubMatch) {
        const rawDate = (pubMatch[1] ?? "").trim();
        if (rawDate && !PLACEHOLDER_DATE.test(rawDate)) {
          const isoMatch = rawDate.match(ISO_PREFIX_RE);
          date = isoMatch
            ? validCalendarDate(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]))
            : safeSlice(rawDate, 0, 40);
        }
        continue;
      }
      if (/^(?:Author|Score|ID|Favicon|Image):\s*/i.test(line)) continue;
      if (/^(?:Highlights|Text|Content|Snippet|Summary):\s*$/i.test(line)) {
        bodyStart += 1;
        break;
      }
      const inlineBody = line.match(/^(?:Highlights|Text|Content|Snippet|Summary):\s+(.+)$/i);
      if (inlineBody) {
        headerLines[bodyStart] = inlineBody[1] ?? "";
        break;
      }
      break;
    }
    rest = headerLines.slice(bodyStart).join("\n").replace(/\r?\n---\s*$/, "").trim();
    items.push({
      title: title || url,
      url,
      text: safeSlice(rest, 0, DEFAULT_ITEM_TEXT_CHARS),
      ...(date ? { date } : {}),
    });
  }
  return items.length ? items : undefined;
}

/** True when `raw` is a syntactically valid http(s) URL suitable for an image source. */
export function isValidImageUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** Normalize one image search result, returning undefined when imageUrl is missing or not a valid http(s) URL. */
export function normalizeImageItem(raw: {
  title?: string | undefined;
  url?: string | undefined;
  text?: string | undefined;
  imageUrl?: string | undefined;
  thumbnailUrl?: string | undefined;
  width?: number | undefined;
  height?: number | undefined;
  thumbnailWidth?: number | undefined;
  thumbnailHeight?: number | undefined;
  source?: string | undefined;
  domain?: string | undefined;
  position?: number | undefined;
}): ImageSearchItem | undefined {
  const imageUrl = raw.imageUrl?.trim() ?? "";
  if (!isValidImageUrl(imageUrl)) return undefined;
  const thumbnailUrl = raw.thumbnailUrl?.trim();
  return compactImageItem({
    title: raw.title?.trim() || imageUrl,
    url: raw.url?.trim() ?? "",
    text: raw.text?.trim() ?? "",
    imageUrl,
    thumbnailUrl: thumbnailUrl && isValidImageUrl(thumbnailUrl) ? thumbnailUrl : undefined,
    width: raw.width,
    height: raw.height,
    thumbnailWidth: raw.thumbnailWidth,
    thumbnailHeight: raw.thumbnailHeight,
    source: raw.source?.trim() || undefined,
    domain: raw.domain?.trim() || undefined,
    position: raw.position,
  });
}

export function normalizeSerperImage(value: unknown): ImageSearchItem {
  const item = objectRecord(value);
  const rawImage = firstNonEmptyString(item.imageUrl);
  const rawThumb = firstNonEmptyString(item.thumbnailUrl);
  const thumbnailUrl = isValidImageUrl(rawThumb) ? rawThumb : undefined;
  const imageUrl = isValidImageUrl(rawImage)
    ? rawImage
    : rawImage.startsWith("x-raw-image:")
      ? (thumbnailUrl ?? "")
      : "";
  return compactImageItem({
    title: firstNonEmptyString(item.title, imageUrl),
    url: firstNonEmptyString(item.link, item.url),
    text: firstNonEmptyString(item.source, item.domain),
    imageUrl,
    thumbnailUrl,
    width: numberValue(item.imageWidth),
    height: numberValue(item.imageHeight),
    thumbnailWidth: numberValue(item.thumbnailWidth),
    thumbnailHeight: numberValue(item.thumbnailHeight),
    source: firstNonEmptyString(item.source) || undefined,
    domain: firstNonEmptyString(item.domain) || undefined,
    position: numberValue(item.position),
  });
}

export function normalizeBraveImage(value: unknown): ImageSearchItem {
  const item = objectRecord(value);
  const properties = objectRecord(item.properties);
  const thumbnail = objectRecord(item.thumbnail);
  const rawImage = firstNonEmptyString(properties.url, thumbnail.original);
  const imageUrl = isValidImageUrl(rawImage) ? rawImage : "";
  const rawThumb = firstNonEmptyString(thumbnail.src, properties.placeholder);
  return compactImageItem({
    title: cleanHighlightText(firstNonEmptyString(item.title, properties.url, thumbnail.original)),
    url: firstNonEmptyString(item.url),
    text: cleanHighlightText(firstNonEmptyString(item.description, item.source)),
    imageUrl,
    thumbnailUrl: isValidImageUrl(rawThumb) ? rawThumb : undefined,
    width: numberValue(properties.width),
    height: numberValue(properties.height),
    source: firstNonEmptyString(item.source) || undefined,
  });
}

export function normalizeParallelImage(value: unknown): ImageSearchItem {
  const item = objectRecord(value);
  const rawImage = firstNonEmptyString(item.image_url);
  const imageUrl = isValidImageUrl(rawImage) ? rawImage : "";
  return compactImageItem({
    title: firstNonEmptyString(item.title, imageUrl),
    url: firstNonEmptyString(item.source_page_url, item.url),
    text: firstNonEmptyString(item.title),
    imageUrl,
    width: numberValue(item.width),
    height: numberValue(item.height),
  });
}

const REQUIRED_IMAGE_KEYS = new Set(["title", "url", "text", "imageUrl"]);

function compactImageItem(item: Record<string, unknown>): ImageSearchItem {
  return Object.fromEntries(
    Object.entries(item).filter(([key, value]) => REQUIRED_IMAGE_KEYS.has(key) || (value !== undefined && value !== "")),
  ) as unknown as ImageSearchItem;
}

export function extractResponseText(data: Record<string, unknown>): string {
  if (typeof data.output_text === "string" && data.output_text.trim()) return data.output_text;
  if (!Array.isArray(data.output)) return "";
  const parts: string[] = [];
  for (const rawItem of data.output) {
    const item = objectRecord(rawItem);
    const itemType = stringValue(item.type);
    if (itemType && itemType !== "message") continue;
    const content = item.content;
    if (!Array.isArray(content)) continue;
    for (const rawBlock of content) {
      const block = objectRecord(rawBlock);
      const blockType = stringValue(block.type);
      if (blockType && blockType !== "output_text" && blockType !== "text") continue;
      const text = block.text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.join("\n");
}

export function collectCitations(data: Record<string, unknown>): unknown[] {
  const found: unknown[] = [];
  if (Array.isArray(data.citations)) found.push(...data.citations);
  if (!Array.isArray(data.output)) return found;
  for (const item of data.output) {
    const content = objectRecord(item).content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const annotations = objectRecord(block).annotations;
      if (Array.isArray(annotations)) found.push(...annotations);
    }
  }
  return found;
}
