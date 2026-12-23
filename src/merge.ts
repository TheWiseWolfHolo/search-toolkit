import type { SearchItem } from "./types.js";
import { stripPageAnchor } from "./url-utils.js";

interface SearchHit {
  provider: string;
  index: string;
  rank: number;
  url: string;
  date?: string;
}

export interface MergedItem extends SearchItem {
  foundBy: string[];
  hits: SearchHit[];
  excerptProvider: string;
  excerptIndex: string;
}

const TRACKING_PARAM = /^(?:utm_|fbclid$|gclid$|msclkid$|mc_cid$|mc_eid$|ref_src$|spm$|vd_source$|share_source$|share_medium$)/i;
const RRF_K = 20;
const SCORE_EPSILON = 1e-12;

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

const RELEASE_VERSION = /\bv?(\d+)\.\d+\.\d+\b/gi;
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
 * Family heuristic for evaluation only. Never merge evidence by this key.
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

/** Pick a whole hit so the excerpt, title, URL and date always have the same source. */
function preferHit(candidate: SearchItem, current: SearchItem): boolean {
  const diff = scopeRank(candidate) - scopeRank(current);
  if (diff !== 0) return diff < 0;
  return (candidate.text?.length ?? 0) > (current.text?.length ?? 0);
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
    const key = `${image ? "image" : "page"}:${canonicalUrl(url)}`;
    const existing = seen.get(key);
    if (!existing || preferHit(item, existing)) {
      seen.set(key, { ...item, sourceRank: existing?.sourceRank ?? item.sourceRank ?? position + 1 });
    }
  }
  const result = Array.from(seen.values());
  return limit === undefined ? result : result.slice(0, limit);
}

interface MergeEntry {
  item: SearchItem;
  excerptProvider: string;
  excerptIndex: string;
  hits: Map<string, SearchHit>;
  score: number;
  firstSeen: number;
}

/** Reciprocal Rank Fusion counts only the best rank per index for each document. */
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
      const key = canonicalUrl(item.url);
      let entry = merged.get(key);
      if (!entry) {
        entry = { item, excerptProvider: provider, excerptIndex: index, hits: new Map(), score: 0, firstSeen: merged.size };
        merged.set(key, entry);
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
    return {
      ...entry.item, foundBy: hits.map((hit) => hit.provider), hits,
      excerptProvider: entry.excerptProvider, excerptIndex: entry.excerptIndex,
    };
  });
}
