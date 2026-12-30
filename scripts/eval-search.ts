// Compare search providers on real queries without an LLM judge.
// Usage: npm run eval:search [-- --config <path>] [--only id1,id2] [--variants a,b] [--limit 8]
// Spends real quota: every query runs on every variant that fits its kind.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { nearDuplicateKey } from "../src/merge.js";
import { SearchToolkit } from "../src/toolkit.js";

type Kind = "web" | "news" | "scholar" | "code";

interface Query {
  id: string;
  lang: "en" | "zh";
  kind: Kind;
  mode: string;
  query: string;
  gold: string[];
}

interface Variant {
  name: string;
  tool: string;
  kinds: Kind[];
  lang?: "zh";
  args(query: string, limit: number, spec: Query): Record<string, unknown>;
}

interface Item {
  title: string;
  url: string;
  date?: string;
}

function parseArgs(argv: string[]): { config?: string; only?: string[]; variants?: string[]; limit: number; help: boolean } {
  let config: string | undefined;
  let only: string[] | undefined;
  let variants: string[] | undefined;
  let limit = 8;
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === "-h" || arg === "--help") {
      help = true;
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq >= 0 ? arg.slice(0, eq) : arg;
    const takeValue = (): string => {
      if (eq >= 0) return arg.slice(eq + 1);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) throw new Error(`${name} requires a value`);
      i += 1;
      return next;
    };
    if (name === "--config") {
      config = takeValue();
    } else if (name === "--only") {
      only = takeValue().split(",").map((item) => item.trim()).filter(Boolean);
    } else if (name === "--variants") {
      variants = takeValue().split(",").map((item) => item.trim()).filter(Boolean);
    } else if (name === "--limit") {
      const raw = takeValue();
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 20) {
        throw new Error(`--limit must be an integer from 1 to 20, got "${raw}"`);
      }
      limit = parsed;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return {
    ...(config ? { config } : {}),
    ...(only ? { only } : {}),
    ...(variants ? { variants } : {}),
    limit,
    help,
  };
}

const parsedArgs = parseArgs(process.argv.slice(2));
if (parsedArgs.help) {
  console.log("Usage: npm run eval:search [-- --config <path>] [--only id1,id2] [--variants a,b] [--limit 8]");
  process.exit(0);
}

const limit = parsedArgs.limit;
const only = parsedArgs.only;
const onlyVariants = parsedArgs.variants;
const WEB: Kind[] = ["web", "code"];
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

const VARIANTS: Variant[] = [
  // The unified route as shipped, in the query's own mode. Run sequentially after single-provider workers to avoid 429 bursts.
  { name: "auto", tool: "search_auto", kinds: ["web", "news", "scholar", "code"], args: (query, n, spec) => ({ query, limit: n, mode: spec.mode }) },
  { name: "keenable", tool: "keenable_search", kinds: [...WEB, "news", "scholar"], args: (query, n, spec) => ({ query, limit: n, ...(spec.kind === "news" ? { mode: "realtime", publishedAfter: daysAgo(7) } : { mode: "pro" }) }) },
  { name: "keenable-zh", tool: "keenable_search", kinds: [...WEB, "news"], lang: "zh", args: (query, n, spec) => ({ query, limit: n, objective: "优先返回权威中文一手资料", ...(spec.kind === "news" ? { mode: "realtime", publishedAfter: daysAgo(7) } : { mode: "pro" }) }) },
  { name: "perplexity", tool: "perplexity_search", kinds: [...WEB, "news", "scholar"], args: (query, n, spec) => ({ query, limit: n, searchType: "fast", ...(spec.kind === "news" ? { recency: "week" } : {}), ...(spec.lang === "zh" ? { languages: ["zh"] } : {}) }) },
  { name: "parallel", tool: "parallel_search", kinds: [...WEB, "scholar"], args: (query, n) => ({ query, maxResults: n, mode: "fast" }) },
  { name: "parallel-news", tool: "parallel_search", kinds: ["news"], args: (query, n) => ({ query, maxResults: n, mode: "fast", afterDate: daysAgo(7) }) },
  { name: "you", tool: "you_search", kinds: [...WEB, "scholar"], args: (query, n) => ({ query, limit: n, contentLevel: "snippets" }) },
  { name: "you-news", tool: "you_search", kinds: ["news"], args: (query, n) => ({ query, limit: n, contentLevel: "snippets", freshness: "week", preferNews: true }) },
  { name: "you-news-zh", tool: "you_search", kinds: ["news"], lang: "zh", args: (query, n) => ({ query, limit: n, contentLevel: "snippets", freshness: "week", preferNews: true, language: "zh-hans", country: "CN" }) },
  { name: "brave", tool: "brave_web_search", kinds: WEB, args: (query, n) => ({ query, limit: n }) },
  { name: "brave-zh", tool: "brave_web_search", kinds: WEB, lang: "zh", args: (query, n) => ({ query, limit: n, searchLang: "zh-hans", country: "CN" }) },
  { name: "brave-news", tool: "brave_news_search", kinds: ["news"], args: (query, n) => ({ query, limit: n, freshness: "pw" }) },
  { name: "brave-news-zh", tool: "brave_news_search", kinds: ["news"], lang: "zh", args: (query, n) => ({ query, limit: n, freshness: "pw", searchLang: "zh-hans", country: "CN" }) },
  { name: "serper", tool: "serper_search", kinds: WEB, args: (query, n) => ({ query, limit: n }) },
  { name: "serper-zh", tool: "serper_search", kinds: WEB, lang: "zh", args: (query, n) => ({ query, limit: n, gl: "cn", hl: "zh-cn" }) },
  { name: "serper-news", tool: "serper_news", kinds: ["news"], args: (query, n) => ({ query, limit: n, tbs: "qdr:w" }) },
  { name: "serper-news-zh", tool: "serper_news", kinds: ["news"], lang: "zh", args: (query, n) => ({ query, limit: n, tbs: "qdr:w", gl: "cn", hl: "zh-cn" }) },
  { name: "serper-scholar", tool: "serper_scholar", kinds: ["scholar"], args: (query, n) => ({ query, limit: n }) },
  { name: "deepseek", tool: "deepseek_search", kinds: [...WEB, "news"], args: (query, n, spec) => ({ query, limit: n, ...(spec.kind === "news" ? { afterDate: daysAgo(7) } : {}) }) },
  { name: "vercel-deepseek", tool: "vercel_deepseek_search", kinds: [...WEB, "news"], args: (query, n, spec) => ({ query, limit: n, ...(spec.kind === "news" ? { afterDate: daysAgo(7) } : {}) }) },
  { name: "vercel-parallel-fast", tool: "vercel_parallel_fast", kinds: [...WEB, "scholar"], args: (query, n) => ({ query, maxResults: n }) },
  { name: "exa", tool: "exa_search", kinds: [...WEB, "scholar"], args: (query, n) => ({ query, limit: n, type: "auto", objective: query }) },
  // maxAgeHours is how stale a cached page may be (older ones are re-crawled live), not a publish-date filter.
  { name: "exa-news", tool: "exa_search", kinds: ["news"], args: (query, n) => ({ query, limit: n, type: "auto", category: "news", startPublishedDate: daysAgo(7) }) },
  { name: "exa-news-lite", tool: "exa_search", kinds: ["news"], args: (query, n) => ({ query, limit: n, type: "lite", category: "news", startPublishedDate: daysAgo(7) }) },
  { name: "exa-github-lite", tool: "exa_search", kinds: ["code"], args: (query, n) => ({ query, limit: n, type: "lite", includeDomains: ["github.com"] }) },
  { name: "exa-lite", tool: "exa_search", kinds: [...WEB, "scholar"], args: (query, n) => ({ query, limit: n, type: "lite" }) },
  { name: "exa-hl", tool: "exa_search", kinds: [...WEB, "scholar"], args: (query, n) => ({ query, limit: n, type: "auto", highlights: true }) },
  { name: "exa-publication", tool: "exa_search", kinds: ["scholar"], args: (query, n) => ({ query, limit: n, type: "lite", category: "publication" }) },
  { name: "exa-github", tool: "exa_search", kinds: ["code"], args: (query, n) => ({ query, limit: n, type: "auto", includeDomains: ["github.com"] }) },
  { name: "tavily", tool: "tavily_search", kinds: [...WEB, "scholar"], args: (query, n) => ({ query, limit: n, searchDepth: "basic" }) },
  { name: "tavily-news", tool: "tavily_search", kinds: ["news"], args: (query, n) => ({ query, limit: n, searchDepth: "basic", topic: "news", timeRange: "week" }) },
  { name: "querit", tool: "querit_search", kinds: WEB, args: (query, n) => ({ query, limit: n }) },
  { name: "jina", tool: "jina_search", kinds: WEB, args: (query, n) => ({ query, limit: n }) },
  { name: "tinyfish", tool: "tinyfish_search", kinds: WEB, args: (query, n) => ({ query, limit: n }) },
  { name: "octen", tool: "octen_search", kinds: WEB, args: (query, n) => ({ query, limit: n }) },
  { name: "octen-zh", tool: "octen_search", kinds: WEB, lang: "zh", args: (query, n) => ({ query, limit: n, language: ["zh"] }) },
  { name: "octen-news", tool: "octen_news_search", kinds: ["news"], args: (query, n) => ({ query, limit: n, freshness: "week" }) },
  { name: "octen-news-zh", tool: "octen_news_search", kinds: ["news"], lang: "zh", args: (query, n) => ({ query, limit: n, freshness: "week", language: ["zh"] }) },
  { name: "linkup", tool: "linkup_search", kinds: [...WEB, "news"], args: (query, n) => ({ query, limit: n, depth: "fast" }) },
  { name: "anysearch", tool: "anysearch_search", kinds: WEB, args: (query, n) => ({ query, max_results: n, domain: "general" }) },
  { name: "anysearch-academic", tool: "anysearch_search", kinds: ["scholar"], args: (query, n) => ({ query, max_results: n, domain: "academic" }) },
];

const CJK = /[㐀-鿿]/;

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

function matchesGold(url: string, gold: string[]): boolean {
  const host = hostOf(url);
  return Boolean(host) && gold.some((entry) => host === entry || host.endsWith(`.${entry}`));
}

/** Days since a provider-reported date, or undefined when it cannot be read. */
function ageDays(value: string | undefined, now: number): number | undefined {
  if (!value) return undefined;
  const relative = value.match(/(\d+)\s*(minute|hour|day|week|month|分钟|小时|天|周|月)/i);
  if (relative?.[1] && relative[2]) {
    const unit = relative[2].toLowerCase();
    const days = /minute|分钟/.test(unit) ? 0 : /hour|小时/.test(unit) ? 0 : /week|周/.test(unit) ? 7 : /month|月/.test(unit) ? 30 : 1;
    return Number(relative[1]) * days;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? Math.max(0, (now - parsed) / 86_400_000) : undefined;
}

function itemsOf(output: unknown): Item[] {
  const structured = (output as { structuredContent?: { data?: { items?: unknown }; result?: { data?: { items?: unknown }; items?: unknown } } })?.structuredContent;
  const items = structured?.data?.items ?? structured?.result?.data?.items ?? structured?.result?.items;
  return Array.isArray(items) ? items as Item[] : [];
}

function errorTextOf(output: unknown): string {
  const content = (output as { content?: Array<{ type?: string; text?: string }> })?.content;
  if (!Array.isArray(content)) return "tool returned isError=true";
  const text = content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join(" ").trim();
  return (text || "tool returned isError=true").slice(0, 200);
}

function score(query: Query, items: Item[], now: number) {
  const top = items.slice(0, limit);
  const count = Math.min(top.length / limit, 1);
  const gold3 = top.slice(0, 3).some((item) => matchesGold(item.url, query.gold)) ? 1 : 0;
  const goldShare = top.length ? top.filter((item) => matchesGold(item.url, query.gold)).length / top.length : 0;
  const lang = query.lang === "zh" && top.length ? top.filter((item) => CJK.test(item.title ?? "")).length / top.length : 1;
  const dated = top.length ? top.filter((item) => item.date).length / top.length : 0;
  const ages = top.map((item) => ageDays(item.date, now));
  const fresh = query.kind === "news" && top.length ? ages.filter((age) => age !== undefined && age <= 14).length / top.length : undefined;
  const keys = top.map((item) => nearDuplicateKey(item));
  const duplicates = top.length ? (top.length - new Set(keys).size) / top.length : 0;
  const composite = query.kind === "news"
    ? 0.3 * gold3 + 0.15 * goldShare + 0.3 * (fresh ?? 0) + 0.1 * lang + 0.15 * count
    : 0.4 * gold3 + 0.2 * goldShare + 0.15 * lang + 0.05 * dated + 0.2 * count - 0.1 * duplicates;
  return { count: top.length, gold3, goldShare, lang, dated, fresh, duplicates, composite };
}

interface Row {
  query: string;
  lang: string;
  kind: Kind;
  mode: string;
  variant: string;
  ok: boolean;
  latencyMs: number;
  error?: string;
  metrics?: ReturnType<typeof score>;
  items?: Item[];
}

const file = JSON.parse(readFileSync(resolve(process.cwd(), "evals/search-queries.json"), "utf8")) as { queries: Query[] };
const queries = file.queries.filter((query) => !only || only.includes(query.id));
// The cache would hide providers behind earlier answers; every call here must reach one.
const toolkit = new SearchToolkit(parsedArgs.config, { profile: "full", cache: false, lifecycle: "oneshot" });
const rows: Row[] = [];
const now = Date.now();

async function runGroup(group: Variant[]): Promise<void> {
  for (const query of queries) {
    for (const variant of group) {
      if (!variant.kinds.includes(query.kind) || (variant.lang && variant.lang !== query.lang)) continue;
      const started = performance.now();
      try {
        const output = await toolkit.callTool(variant.tool, variant.args(query.query, limit, query));
        const items = itemsOf(output);
        const isError = (output as { isError?: boolean }).isError === true;
        rows.push({
          query: query.id, lang: query.lang, kind: query.kind, mode: query.mode, variant: variant.name,
          ok: !isError, latencyMs: Math.round(performance.now() - started),
          ...(isError ? { error: errorTextOf(output) } : {}),
          metrics: score(query, items, now),
          items: items.slice(0, limit).map(({ title, url, date }) => ({ title, url, ...(date ? { date } : {}) })),
        });
      } catch (error) {
        rows.push({
          query: query.id, lang: query.lang, kind: query.kind, mode: query.mode, variant: variant.name,
          ok: false, latencyMs: Math.round(performance.now() - started),
          error: (error instanceof Error ? error.message : String(error)).slice(0, 200),
        });
      }
      process.stderr.write(".");
    }
  }
}

try {
  await toolkit.initialize();
  const available = new Set(toolkit.listTools().map((tool) => tool.name));
  if (onlyVariants) {
    const byName = new Map(VARIANTS.map((variant) => [variant.name, variant]));
    for (const requested of onlyVariants) {
      const matched = byName.get(requested);
      if (!matched) {
        console.error(`Warning: unknown variant "${requested}" (valid variants: ${VARIANTS.map((v) => v.name).join(", ")})`);
      } else if (!available.has(matched.tool)) {
        console.error(`Warning: variant "${requested}" skipped because tool "${matched.tool}" is not available in this config`);
      }
    }
  }
  const variants = VARIANTS.filter((variant) => available.has(variant.tool) && (!onlyVariants || onlyVariants.includes(variant.name)));

  const autoVariants = variants.filter((variant) => variant.tool === "search_auto");
  const providerVariants = variants.filter((variant) => variant.tool !== "search_auto");

  // One worker per provider keeps each provider at one request at a time.
  const byProvider = new Map<string, Variant[]>();
  for (const variant of providerVariants) {
    const provider = variant.tool.split("_")[0] as string;
    byProvider.set(provider, [...(byProvider.get(provider) ?? []), variant]);
  }
  await Promise.all(Array.from(byProvider.values(), (group) => runGroup(group)));

  // Run unified search_auto after single-provider workers finish so it never causes concurrent 429 bursts.
  if (autoVariants.length) {
    await runGroup(autoVariants);
  }
  process.stderr.write("\n");
} finally {
  await toolkit.close();
}

// A failed call scores zero: availability is part of quality.
function summarize(filter: (row: Row) => boolean) {
  const groups = new Map<string, Row[]>();
  for (const row of rows.filter(filter)) groups.set(row.variant, [...(groups.get(row.variant) ?? []), row]);
  const mean = (values: number[]) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
  return Array.from(groups, ([variant, list]) => {
    const okRows = list.filter((row) => row.ok && row.metrics);
    const metric = (pick: (metrics: NonNullable<Row["metrics"]>) => number | undefined) =>
      mean(list.map((row) => (row.ok && row.metrics ? pick(row.metrics) ?? 0 : 0)));
    const latencies = okRows.map((row) => row.latencyMs).sort((a, b) => a - b);
    return {
      variant,
      n: list.length,
      errors: list.length - okRows.length,
      score: Number(metric((m) => m.composite).toFixed(3)),
      gold3: Number(metric((m) => m.gold3).toFixed(2)),
      goldShare: Number(metric((m) => m.goldShare).toFixed(2)),
      lang: Number(metric((m) => m.lang).toFixed(2)),
      dated: Number(metric((m) => m.dated).toFixed(2)),
      fresh: Number(metric((m) => m.fresh).toFixed(2)),
      dup: Number(metric((m) => m.duplicates).toFixed(2)),
      count: Number(metric((m) => m.count).toFixed(1)),
      p50ms: latencies[Math.floor(latencies.length / 2)] ?? null,
    };
  }).sort((a, b) => b.score - a.score);
}

const buckets: Record<string, (row: Row) => boolean> = {};
for (const lang of ["en", "zh"]) {
  for (const kind of ["web", "news", "scholar", "code"]) buckets[`${lang}/${kind}`] = (row) => row.lang === lang && row.kind === kind;
  for (const mode of ["general", "official", "exact"]) buckets[`${lang}/web:${mode}`] = (row) => row.lang === lang && row.kind === "web" && row.mode === mode;
}
const summary = Object.fromEntries(Object.entries(buckets)
  .map(([name, filter]) => [name, summarize(filter)] as const)
  .filter(([, list]) => list.length));

const directory = resolve(process.cwd(), "evals/results");
mkdirSync(directory, { recursive: true });
const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
const path = resolve(directory, `search-eval-${stamp}.json`);
writeFileSync(path, JSON.stringify({ ranAt: new Date().toISOString(), limit, summary, rows }, null, 2));
for (const [name, list] of Object.entries(summary)) {
  console.log(`\n## ${name}`);
  console.table(list);
}
console.log(`\nFull results: ${path}`);
