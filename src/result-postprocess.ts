import { dedupeItems, isCitationUrl, scopeRank } from "./merge.js";
import { bodyText } from "./fetching.js";
import { isRouteContentBlock, isToolErrorResult } from "./provenance.js";
import { renderPayload } from "./render.js";
import { objectRecord, stringValue } from "./rest/normalize.js";
import type { SearchItem } from "./types.js";

/** A routed answer whose last attempt succeeded and is not an error result; thin fetch fallbacks and failures are not reused. */
export function succeeded(output: unknown): boolean {
  if (isToolErrorResult(output)) return false;
  const structured = (output as { structuredContent?: { route?: unknown; searchAuto?: { attempts?: unknown } } })?.structuredContent;
  if (!structured?.route) return false;
  const attempts = structured.searchAuto?.attempts;
  return !Array.isArray(attempts) || (attempts.at(-1) as { outcome?: string } | undefined)?.outcome === "success";
}

export function itemsOf(output: unknown): unknown[] | undefined {
  if (!output || typeof output !== "object") return undefined;
  const structured = (output as {
    structuredContent?: { data?: { items?: unknown }; result?: { data?: { items?: unknown }; items?: unknown } };
  }).structuredContent;
  const items = structured?.data?.items ?? structured?.result?.data?.items ?? structured?.result?.items;
  return Array.isArray(items) ? items : undefined;
}

export function hasCitableSearchItems(output: unknown): boolean {
  return itemsOf(output)?.some((item) => isCitationUrl(objectRecord(item).url)) ?? false;
}

export function hasCitableImageItems(output: unknown): boolean {
  return itemsOf(output)?.some((item) => isCitationUrl(objectRecord(item).imageUrl)) ?? false;
}

export function payloadRecordOf(output: unknown): Record<string, unknown> | undefined {
  if (!output || typeof output !== "object") return undefined;
  const structured = (output as {
    structuredContent?: { data?: Record<string, unknown>; result?: { data?: Record<string, unknown> } & Record<string, unknown> };
  }).structuredContent;
  if (structured?.data && typeof structured.data === "object") return structured.data;
  if (structured?.result?.data && typeof structured.result.data === "object") return structured.result.data;
  if (structured?.result && typeof structured.result === "object") return structured.result;
  return undefined;
}

function normalizePath(path: string): string {
  return path.replace(/\/+$/, "").replace(/%[0-9a-f]{2}/gi, (escaped) => escaped.toUpperCase());
}

export function matchesDomainRule(urlString: string, rule: string): boolean {
  if (!isCitationUrl(urlString)) return false;
  const parsed = new URL(urlString);
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const slash = rule.indexOf("/");
  const rawRuleHost = (slash >= 0 ? rule.slice(0, slash) : rule).toLowerCase();
  if (rawRuleHost.startsWith("*.")) {
    const base = rawRuleHost.slice(2).replace(/^www\./, "");
    if (!base || (host !== base && !host.endsWith(`.${base}`))) return false;
  } else if (rawRuleHost.startsWith(".")) {
    if (rawRuleHost.length < 2 || !host.endsWith(rawRuleHost)) return false;
  } else {
    const ruleHost = rawRuleHost.replace(/^www\./, "");
    if (host !== ruleHost && !host.endsWith(`.${ruleHost}`)) return false;
  }
  if (slash < 0) return true;
  const path = normalizePath(parsed.pathname);
  // Apply URL encoding to Unicode path rules without turning escaped slashes into separators.
  parsed.pathname = rule.slice(slash);
  const rulePath = normalizePath(parsed.pathname);
  if (!rulePath) return true;
  return path === rulePath || path.startsWith(`${rulePath}/`);
}

export function matchesDomainFilters(url: string | undefined, includeDomains: string[], excludeDomains: string[]): boolean {
  if (!url) return includeDomains.length === 0 && excludeDomains.length === 0;
  return (includeDomains.length === 0 || includeDomains.some((rule) => matchesDomainRule(url, rule)))
    && !excludeDomains.some((rule) => matchesDomainRule(url, rule));
}

export function filterItemsByDomains<T extends SearchItem>(items: T[], includeDomains: string[], excludeDomains: string[]): T[] {
  return items.filter((item) => matchesDomainFilters(item?.url, includeDomains, excludeDomains));
}

/**
 * Replace structured items AND rebuild rendered text content when content blocks are present,
 * so fallback evaluators (e.g. `isBetterFallback`) never inspect stale unfiltered text.
 */
export function replaceStructuredItems(output: unknown, nextItems: SearchItem[], options: { renderContent?: boolean } = {}): unknown {
  if (!output || typeof output !== "object") return output;
  const record = output as Record<string, unknown>;
  const structured = record.structuredContent && typeof record.structuredContent === "object"
    ? record.structuredContent as Record<string, unknown>
    : undefined;
  if (!structured) return output;

  let nextStructured: Record<string, unknown> | undefined;
  let renderTarget: Record<string, unknown> | undefined;
  if (structured.data && typeof structured.data === "object" && Array.isArray((structured.data as { items?: unknown }).items)) {
    const nextData = { ...(structured.data as Record<string, unknown>), items: nextItems };
    nextStructured = { ...structured, data: nextData };
    renderTarget = nextData;
  } else if (structured.result && typeof structured.result === "object") {
    const res = structured.result as Record<string, unknown>;
    if (res.data && typeof res.data === "object" && Array.isArray((res.data as { items?: unknown }).items)) {
      const nextData = { ...(res.data as Record<string, unknown>), items: nextItems };
      nextStructured = { ...structured, result: { ...res, data: nextData } };
      renderTarget = nextData;
    } else if (Array.isArray(res.items)) {
      const nextRes = { ...res, items: nextItems };
      nextStructured = { ...structured, result: nextRes };
      renderTarget = nextRes;
    }
  }
  if (!nextStructured) return output;

  if (options.renderContent === false || !Array.isArray(record.content)) {
    return { ...record, structuredContent: nextStructured };
  }
  const route = isRouteContentBlock(record.content[0]) ? [record.content[0]] : [];
  return {
    ...record,
    content: [
      ...route,
      { type: "text", text: renderPayload(renderTarget ?? { items: nextItems }, { dedupe: false }) },
    ],
    structuredContent: nextStructured,
  };
}

export function filterOutputByDomains(output: unknown, includeDomains: string[], excludeDomains: string[]): unknown {
  const items = itemsOf(output);
  if (items) return replaceStructuredItems(output, filterItemsByDomains(items as SearchItem[], includeDomains, excludeDomains));

  const record = objectRecord(output);
  const structured = objectRecord(record.structuredContent);
  const data = objectRecord(structured.data);
  const firstBlock = Array.isArray(record.content) ? record.content[0] : undefined;
  const route = isRouteContentBlock(firstBlock) ? [firstBlock] : [];
  if (!data.grounding || typeof data.grounding !== "object") {
    return {
      ...record,
      content: [...route, { type: "text", text: "No results with verifiable URLs." }],
      structuredContent: { ...structured, data: { items: [] } },
    };
  }

  const grounding = objectRecord(data.grounding);
  const urls = new Set<string>();
  const allowSource = (source: unknown): boolean => {
    const url = stringValue(objectRecord(source).url);
    if (!url || !matchesDomainFilters(url, includeDomains, excludeDomains)) return false;
    urls.add(url);
    return true;
  };
  const filtered = {
    ...(Array.isArray(grounding.generic) ? { generic: grounding.generic.filter(allowSource) } : {}),
    ...(Array.isArray(grounding.map) ? { map: grounding.map.filter(allowSource) } : {}),
    ...(allowSource(grounding.poi) ? { poi: grounding.poi } : {}),
  };
  const filteredData = {
    ...data,
    grounding: filtered,
    sources: Object.fromEntries(Object.entries(objectRecord(data.sources)).filter(([url]) => urls.has(url))),
  };
  return {
    ...record,
    content: [
      ...route,
      { type: "text", text: renderPayload(filteredData) },
    ],
    structuredContent: { ...structured, data: filteredData },
  };
}

function normalizePhrase(text: string): string {
  return text.normalize("NFC").toLowerCase().replace(/\s+/gu, " ").trim();
}

type DateWindow = { since: string; today: string };

function checkDate(date: string | undefined, window: DateWindow): NonNullable<SearchItem["dateWindow"]> {
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return "unknown";
  const time = Date.parse(date);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date) return "unknown";
  // The provider may supply a page age or update date. A day alone cannot resolve the cutoff hour.
  if (date === window.since) return "unknown";
  return date < window.since || date > window.today ? "outside" : "within";
}

export function assessSearchScope(
  output: unknown, phrases: readonly string[], window?: DateWindow, requireMatch = false,
): unknown {
  const items = itemsOf(output) as SearchItem[] | undefined;
  if (!items) return output;
  const normalized = phrases.map(normalizePhrase);
  const assessed: SearchItem[] = [];
  for (const item of items) {
    const hit = { ...item };
    if (normalized.length) {
      const title = normalizePhrase(item.title ?? "");
      // Two nonadjacent upstream passages must never satisfy one quoted phrase.
      const passages = item.highlights?.length
        ? (item.text ?? "").split(/\r?\n/).map(normalizePhrase) : [normalizePhrase(item.text ?? "")];
      const matched = normalized.every((phrase) => title.includes(phrase) || passages.some((text) => text.includes(phrase)));
      if (!matched && requireMatch) continue;
      hit.quoteMatch = matched ? "matched" : "unverified";
    }
    if (window) hit.dateWindow = checkDate(item.date, window);
    assessed.push(hit);
  }
  return replaceStructuredItems(output, assessed.sort((a, b) => scopeRank(a) - scopeRank(b)));
}

export function hasContextContent(output: unknown): boolean {
  const items = itemsOf(output);
  if (items !== undefined) return items.length > 0;
  const payload = payloadRecordOf(output);
  if (payload && Object.hasOwn(payload, "grounding")) {
    const grounding = objectRecord(payload.grounding);
    const usableSource = (source: unknown) => {
      const group = objectRecord(source);
      return Boolean(stringValue(group.url)?.trim())
        || (Array.isArray(group.snippets) && group.snippets.some((snippet) => Boolean(stringValue(snippet)?.trim())));
    };
    return (Array.isArray(grounding.generic) && grounding.generic.some(usableSource))
      || (Array.isArray(grounding.map) && grounding.map.some(usableSource))
      || usableSource(grounding.poi);
  }
  return bodyText(output).trim().length > 0 || Boolean(stringValue(payload?.answer)?.trim());
}

export function capSearchOutput(output: unknown, maxCharsPerItem: number | undefined, limit: number, query: string): unknown {
  const items = itemsOf(output);
  if (!items || !output || typeof output !== "object") return output;
  const record = output as { content?: unknown };
  if (!Array.isArray(record.content)) return output;
  const citable = (items as SearchItem[]).filter((item) => {
    const image = objectRecord(item).imageUrl;
    return image === undefined ? isCitationUrl(item?.url) : isCitationUrl(image);
  });
  const deduped = dedupeItems(citable, limit);
  const updated = replaceStructuredItems(output, deduped, { renderContent: false }) as Record<string, unknown>;
  const payload = payloadRecordOf(updated);
  const renderTarget = payload ? { ...payload, items: deduped } : { items: deduped };
  const route = isRouteContentBlock(record.content[0]) ? [record.content[0]] : [];
  return {
    ...updated,
    content: [
      ...route,
      {
        type: "text",
        text: renderPayload(renderTarget, {
          ...(maxCharsPerItem !== undefined ? { maxCharsPerItem } : {}),
          dedupe: false,
          query,
        }),
      },
    ],
  };
}
