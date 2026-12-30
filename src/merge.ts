import type { SearchItem } from "./types.js";
import { normalizeNonRootPath, normalizePercentEncoding, stripPageAnchor } from "./url-utils.js";

export interface SearchHit {
  provider: string;
  index: string;
  rank: number;
  url: string;
  date?: string;
}

export interface AlsoVersion {
  label: string;
  url: string;
}

export interface MergedItem extends SearchItem {
  foundBy: string[];
  hits: SearchHit[];
  excerptProvider: string;
  excerptIndex: string;
  /** Provider whose hit supplied a fallback publication date when the primary hit omitted one. */
  dateVia?: string;
  /** Soft-folded sibling versions on the same site (non-exact mode). */
  also?: AlsoVersion[];
}

const TRACKING_PARAM = /^(?:utm_|fbclid$|gclid$|gbraid$|wbraid$|msclkid$|twclid$|yclid$|mc_cid$|mc_eid$|ref_src$|spm$|spm_id_from$|vd_source$|share_source$|share_medium$|si$|igshid$|ved$|ei$|_hsenc$|_hsmi$|mkt_tok$)/i;
const RRF_K = 60;
const SCORE_EPSILON = 1e-12;
const ISO_DATE_PREFIX = /^\d{4}-\d{2}-\d{2}(?:$|[T\s])/;
const RICH_TEXT_CAP = 1_600;

/** Citation links must be absolute HTTP(S) URLs without embedded credentials. */
export function isCitationUrl(value: unknown): value is string {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value) || /[\u0000-\u0020\u007f]/.test(value)) return false;
  const parsed = URL.parse(value);
  return Boolean(parsed && parsed.hostname && !parsed.username && !parsed.password);
}

/**
 * Document identity for search and citations. Preserve the origin, exact path,
 * hash routes and the order of repeated parameters. Only the key is normalized.
 */
export function canonicalUrl(value: string): string {
  try {
    const url = new URL(value);
    stripPageAnchor(url);
    for (const key of new Set(url.searchParams.keys())) {
      if (TRACKING_PARAM.test(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    return url.href;
  } catch {
    return value.trim();
  }
}

/**
 * Deduplication and cross-source corroboration key:
 * - merges http:// into https:// for the same origin (keeping non-default ports distinct)
 * - strips trailing slashes on non-root paths
 * - removes tracking parameters and sorts remaining query keys
 * - uppercases percent-encoded hex octets without decoding reserved delimiters
 *
 * Displayed citation URLs still keep the original (preferably HTTPS) URL.
 */
export function dedupeUrlKey(value: string): string {
  try {
    const url = new URL(value);
    stripPageAnchor(url);
    if (url.protocol === "http:") {
      url.protocol = "https:";
    }
    url.pathname = normalizeNonRootPath(url.pathname);
    for (const key of new Set(url.searchParams.keys())) {
      if (TRACKING_PARAM.test(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    return normalizePercentEncoding(url.href);
  } catch {
    return value.trim();
  }
}

const RELEASE_VERSION = /\bv?(\d+)\.\d+\.\d+\b/gi;
const EXACT_RELEASE_VERSION = /\b(v?\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?)\b/i;
const PATH_MAJOR_VERSION = /\/(v\d+)(?:\.\d+)*(?:\/|$)/i;
const TITLE_HAS_VERSION = /\bv\d+(?:\.\d+)*\b/i;
const HAS_CJK = /[\u3400-\u9fff]/;

const GENERIC_TITLE_WORDS = new Set([
  "docs", "doc", "documentation", "api", "reference", "guide", "guides",
  "home", "homepage", "welcome", "overview", "index", "main", "page",
  "help", "support", "blog", "news", "forum", "community", "status",
  "portal", "console", "dashboard", "platform", "cloud", "developer", "developers",
  "pricing", "about", "contact", "search", "results", "login", "signin", "sign",
  "in", "log", "register", "signup", "account", "settings", "profile",
  "privacy", "terms", "legal", "changelog", "releases", "release", "notes",
  "untitled", "loading", "error", "not", "found", "web", "site", "official",
]);

function isGenericOrShortTitle(title: string, hostname: string): boolean {
  if (!title) return true;
  const cjk = HAS_CJK.test(title);
  if (title.length < (cjk ? 6 : 12)) return true;
  const hostTokens = new Set(
    hostname
      .toLowerCase()
      .replace(/^www\./, "")
      .split(/[.\-:]+/)
      .filter(Boolean),
  );
  let informativeChars = 0;
  for (const token of title.split(" ")) {
    if (!token) continue;
    const stripped = token.replace(/[^a-z0-9\u3400-\u9fff]/g, "");
    if (!stripped) continue;
    if (GENERIC_TITLE_WORDS.has(stripped) || hostTokens.has(stripped)) continue;
    informativeChars += stripped.length;
  }
  return informativeChars < (cjk ? 2 : 4);
}

/**
 * Family heuristic for evaluation and soft same-site version folding. Never merge evidence by this key.
 * Group the same site and non-generic title with x.y.z releases normalized to vX. Node's
 * v24.13.1 and v24.17.0 docs for one module collapse, while v20.x vs v24.x
 * stay distinct; two-part versions (V4.1 vs V4.2) and distinct pages sharing
 * generic site titles ("GitHub", "Stripe Docs") do not collapse.
 */
export function nearDuplicateKey(item: { title?: string | undefined; url?: string | undefined }): string {
  const url = item.url ?? "";
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return canonicalUrl(url);
  }
  const host = parsed.host.toLowerCase().replace(/^www\./, "");
  const title = (item.title ?? "")
    .toLowerCase()
    .replace(RELEASE_VERSION, "v$1")
    .replace(/[\s|·:_\-–—/]+/g, " ")
    .trim();
  if (isGenericOrShortTitle(title, parsed.hostname)) {
    return canonicalUrl(url);
  }
  // If the title omits a version string, preserve a major-version path segment (/v1/ vs /v2/).
  const pathVersion = !TITLE_HAS_VERSION.test(title) ? parsed.pathname.match(PATH_MAJOR_VERSION)?.[1]?.toLowerCase() : undefined;
  return pathVersion ? `${host}|${title}|${pathVersion}` : `${host}|${title}`;
}

/** Keep uncertain candidates available behind direct matches, with dated outliers last. */
export function scopeRank(item: SearchItem): number {
  const unverified = item.quoteMatch === "unverified";
  if (item.dateWindow === "outside") return unverified ? 5 : 4;
  return (unverified ? 2 : 0) + Number(item.dateWindow === "unknown");
}

function hitRichness(item: SearchItem): number {
  const textLen = item.text?.trim().length ?? 0;
  const cappedLen = Math.min(textLen, RICH_TEXT_CAP);
  const highlightsBonus = item.highlights?.length ? 200 : 0;
  const dateBonus = item.date ? (textLen >= 40 ? 40 : 5) : 0;
  const httpsBonus = /^https:\/\//i.test(item.url ?? "") ? 10 : 0;
  return cappedLen + highlightsBonus + dateBonus + httpsBonus;
}

/** Pick the strongest whole hit using scopeRank, highlights presence, capped text density, date, and HTTPS preference. */
function preferHit(candidate: SearchItem, current: SearchItem): boolean {
  const diff = scopeRank(candidate) - scopeRank(current);
  if (diff !== 0) return diff < 0;
  return hitRichness(candidate) > hitRichness(current);
}

function isHttpsUrl(url: string | undefined): boolean {
  return typeof url === "string" && /^https:\/\//i.test(url);
}

export function dedupeItems<T extends SearchItem>(items: T[], limit?: number): T[] {
  const seen = new Map<string, T>();
  for (const [position, item] of items.entries()) {
    const image = item && "imageUrl" in item && typeof item.imageUrl === "string" && item.imageUrl;
    const url = image || item?.url;
    if (!url) {
      seen.set(`anonymous:${position}`, item);
      continue;
    }
    const key = `${image ? "image" : "page"}:${dedupeUrlKey(url)}`;
    const existing = seen.get(key);
    if (!existing) {
      seen.set(key, { ...item, sourceRank: item.sourceRank ?? position + 1 });
      continue;
    }
    const best = preferHit(item, existing) ? item : existing;
    const other = best === item ? existing : item;
    // Prefer an original HTTPS citation URL when http:// and https:// collapse to the same document.
    const preferredUrl = !image && !isHttpsUrl(best.url) && isHttpsUrl(other.url) ? other.url : best.url;
    seen.set(key, {
      ...best,
      ...(preferredUrl !== best.url ? { url: preferredUrl } : {}),
      sourceRank: existing.sourceRank ?? item.sourceRank ?? position + 1,
    });
  }
  const result = Array.from(seen.values());
  return limit === undefined ? result : result.slice(0, limit);
}

interface MergeEntry {
  item: SearchItem;
  bestHttpsUrl?: string;
  excerptProvider: string;
  excerptIndex: string;
  hits: Map<string, SearchHit>;
  score: number;
  firstSeen: number;
}

function pickFallbackDate(hits: readonly SearchHit[]): { date: string; provider: string } | undefined {
  const withDate = hits.filter((hit): hit is SearchHit & { date: string } => Boolean(hit.date?.trim()));
  if (!withDate.length) return undefined;
  withDate.sort((a, b) => {
    const aIso = ISO_DATE_PREFIX.test(a.date) ? 1 : 0;
    const bIso = ISO_DATE_PREFIX.test(b.date) ? 1 : 0;
    if (bIso !== aIso) return bIso - aIso;
    return a.rank - b.rank;
  });
  const chosen = withDate[0]!;
  return { date: chosen.date, provider: chosen.provider };
}

/**
 * Reciprocal Rank Fusion (k=60) counting only the best rank per index for each document.
 * Deduplicates across http/https, trailing slashes, tracking params, and percent-case while
 * retaining the original HTTPS URL and backfilling missing publication dates from sibling hits.
 */
export function mergeItems(
  lists: Array<{ provider: string; index?: string; items: SearchItem[] }>,
  limit: number,
): MergedItem[] {
  const merged = new Map<string, MergeEntry>();
  const depth = Math.max(0, ...lists.map((list) => list.items.length));
  for (let position = 0; position < depth; position += 1) {
    for (const { provider, index = provider, items } of lists) {
      const item = items[position];
      if (!item || !isCitationUrl(item.url)) continue;
      const key = dedupeUrlKey(item.url);
      let entry = merged.get(key);
      if (!entry) {
        entry = {
          item,
          ...(isHttpsUrl(item.url) ? { bestHttpsUrl: item.url } : {}),
          excerptProvider: provider,
          excerptIndex: index,
          hits: new Map(),
          score: 0,
          firstSeen: merged.size,
        };
        merged.set(key, entry);
      } else if (!entry.bestHttpsUrl && isHttpsUrl(item.url)) {
        entry.bestHttpsUrl = item.url;
      }
      const rank = item.sourceRank ?? position + 1;
      const previous = entry.hits.get(index);
      if (!previous || rank < previous.rank) {
        entry.hits.set(index, { provider, index, rank, url: item.url, ...(item.date ? { date: item.date } : {}) });
      }
      if (preferHit(item, entry.item)) {
        entry.item = item;
        entry.excerptProvider = provider;
        entry.excerptIndex = index;
        if (isHttpsUrl(item.url)) entry.bestHttpsUrl = item.url;
      }
    }
  }
  const ranked = Array.from(merged.values());
  for (const entry of ranked) {
    for (const hit of entry.hits.values()) entry.score += 1 / (RRF_K + hit.rank);
  }
  return ranked.sort((a, b) => {
    const scope = scopeRank(a.item) - scopeRank(b.item);
    if (scope !== 0) return scope;
    const diff = b.score - a.score;
    if (Math.abs(diff) > SCORE_EPSILON) return diff;
    return (b.hits.size - a.hits.size) || (a.firstSeen - b.firstSeen);
  }).slice(0, limit).map((entry) => {
    const hits = Array.from(entry.hits.values());
    const url = !isHttpsUrl(entry.item.url) && entry.bestHttpsUrl ? entry.bestHttpsUrl : entry.item.url;
    const fallbackDate = !entry.item.date ? pickFallbackDate(hits) : undefined;
    return {
      ...entry.item,
      url,
      ...(fallbackDate ? { date: fallbackDate.date, dateVia: fallbackDate.provider } : {}),
      foundBy: hits.map((hit) => hit.provider),
      hits,
      excerptProvider: entry.excerptProvider,
      excerptIndex: entry.excerptIndex,
    };
  });
}

function versionLabelFor(item: { title?: string | undefined; url: string }): string {
  const fromUrl = item.url.match(EXACT_RELEASE_VERSION)?.[1];
  if (fromUrl) return fromUrl;
  const fromTitle = item.title?.match(EXACT_RELEASE_VERSION)?.[1];
  if (fromTitle) return fromTitle;
  try {
    const parsed = new URL(item.url);
    const segments = parsed.pathname.split("/").filter(Boolean);
    const tail = segments[segments.length - 1];
    if (tail) return tail;
  } catch {
    // Fall back to title or raw URL.
  }
  return item.title?.trim() || item.url;
}

/**
 * Soft-fold same-site patch versions / alternate formats (via `nearDuplicateKey`)
 * onto the primary result's `also` array without dropping any URL.
 * Skipped in `exact` mode so every release remains a top-level entry.
 */
export function foldNearDuplicates<T extends SearchItem>(
  items: readonly T[],
  options: { exact?: boolean } = {},
): Array<T & { also?: AlsoVersion[] }> {
  if (options.exact || items.length < 2) return items.map((item) => ({ ...item }));
  const groups = new Map<string, { primary: T & { also?: AlsoVersion[] }; seenUrls: Set<string> }>();
  const out: Array<T & { also?: AlsoVersion[] }> = [];

  for (const item of items) {
    if (!item?.url) {
      out.push({ ...item });
      continue;
    }
    const family = nearDuplicateKey(item);
    const urlKey = dedupeUrlKey(item.url);
    const existing = groups.get(family);
    if (!existing) {
      const clone: T & { also?: AlsoVersion[] } = { ...item };
      groups.set(family, { primary: clone, seenUrls: new Set([urlKey]) });
      out.push(clone);
      continue;
    }
    if (existing.seenUrls.has(urlKey)) continue;
    existing.seenUrls.add(urlKey);
    const also = existing.primary.also ?? [];
    also.push({ label: versionLabelFor(item), url: item.url });
    existing.primary.also = also;
  }
  return out;
}
