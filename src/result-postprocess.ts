import { dedupeItems } from "./merge.js";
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

export function matchesDomainRule(urlString: string, rule: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const path = parsed.pathname.toLowerCase().replace(/\/+$/, "");
  const slash = rule.indexOf("/");
  const ruleHost = (slash >= 0 ? rule.slice(0, slash) : rule).toLowerCase().replace(/^www\./, "");
  const rulePath = slash >= 0 ? rule.slice(slash).toLowerCase().replace(/\/+$/, "") : "";
  if (host !== ruleHost && !host.endsWith(`.${ruleHost}`)) return false;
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

/** Keep only results whose title or excerpt contain every quoted exact phrase (avoiding literal "undefined" coercion). */
export function filterExactQuotedPhrases(output: unknown, phrases: readonly string[]): unknown {
  if (!phrases.length) return output;
  const items = itemsOf(output) as SearchItem[] | undefined;
  if (!items) return output;
  const normalizedPhrases = phrases.map((phrase) => phrase.toLowerCase().replace(/\s+/g, " "));
  return replaceStructuredItems(output, items.filter((item) => {
    const body = `${item.title ?? ""}\n${item.text ?? ""}`.toLowerCase().replace(/\s+/g, " ");
    return normalizedPhrases.every((phrase) => body.includes(phrase));
  }));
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
  const deduped = dedupeItems(items as SearchItem[], limit);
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
