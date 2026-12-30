import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import ts from "typescript";
import { CONSUMED_OPTIONS, type KeylessPolicy } from "../src/config.js";
import { adapterFor, REST_ADAPTER_NAMES } from "../src/rest/adapters.js";
import {
  autoCandidates, fetchCandidates, SIMPLIFIED_ONLY_HAN_CHARS, TRADITIONAL_ONLY_HAN_CHARS,
  type AutoMode, type AutoQuality,
} from "../src/routes.js";
import {
  AUTO_TOOL, FETCH_TOOL, GATEWAY_CALL_TOOL, GATEWAY_LIST_TOOL, IMAGES_TOOL, PROBE_TOOL, STATUS_TOOL,
} from "../src/tools.js";
import type { ProviderConfig } from "../src/types.js";
import { PACKAGE_VERSION } from "../src/version.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (path: string) => readFileSync(join(root, path), "utf8");
const failures: string[] = [];
const counts: Record<string, number> = {};
const modes: AutoMode[] = ["general", "exact", "current", "official", "context", "scholar", "code"];
const qualities: AutoQuality[] = ["balanced", "max"];
const policies: KeylessPolicy[] = ["prefer", "standard", "fallback"];
const allKeyless = new Set(["direct_markdown", "parallel_mcp", "firecrawl_mcp", "tavily_keyless", "you_mcp"]);
const cases = [
  { query: "web platform release notes" },
  { query: "软件开发指南" },
  { query: "軟體開發指南" },
  { query: '"release notes"' },
  { query: "release notes", includeDomains: ["github.com/org"], excludeDomains: ["example.com"] },
  { query: "release notes", freshness: "day" },
];

function check(condition: unknown, detail: string): void {
  if (!condition) failures.push(detail);
}

function tableRows(doc: string, heading: string): string[][] {
  const start = doc.indexOf(heading);
  if (start === -1) {
    failures.push(`Missing Markdown heading: ${heading}`);
    return [];
  }
  return doc.slice(start + heading.length).split(/^#+ /m, 1)[0]!
    .split(/\r?\n/)
    .filter((line) => line.startsWith("|"))
    .slice(2)
    .map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim()));
}

function at(file: string, source: string, index: number): string {
  return `${file}:${source.slice(0, index).split("\n").length}`;
}

// Preserve offsets and newlines while hiding comments and literal text from the source scans.
function codeOnly(source: string): string {
  const file = ts.createSourceFile("source.ts", source, ts.ScriptTarget.Latest);
  // The parser tells the scanner which slashes and closing braces belong to literals.
  const regexStarts = new Set<number>();
  const templateContinuations = new Set<number>();
  const visit = (node: ts.Node): void => {
    if (ts.isRegularExpressionLiteral(node)) regexStarts.add(node.getStart(file));
    if (ts.isTemplateSpan(node)) templateContinuations.add(node.literal.getStart(file));
    ts.forEachChild(node, visit);
  };
  visit(file);

  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, source);
  const chunks: string[] = [];
  let cursor = 0;
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    const start = scanner.getTokenStart();
    if (regexStarts.has(start)) token = scanner.reScanSlashToken();
    if (templateContinuations.has(start)) token = scanner.reScanTemplateToken(false);
    const end = scanner.getTokenEnd();
    switch (token) {
      case ts.SyntaxKind.SingleLineCommentTrivia:
      case ts.SyntaxKind.MultiLineCommentTrivia:
      case ts.SyntaxKind.StringLiteral:
      case ts.SyntaxKind.RegularExpressionLiteral:
      case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
      case ts.SyntaxKind.TemplateHead:
      case ts.SyntaxKind.TemplateMiddle:
      case ts.SyntaxKind.TemplateTail: {
        // Keep the braces of ${...} so argument scans still see the interpolation nesting.
        const from = token === ts.SyntaxKind.TemplateMiddle || token === ts.SyntaxKind.TemplateTail ? start + 1 : start;
        const to = token === ts.SyntaxKind.TemplateHead || token === ts.SyntaxKind.TemplateMiddle ? end - 1 : end;
        chunks.push(source.slice(cursor, from), source.slice(from, to).replace(/[^\r\n]/g, " "));
        cursor = to;
        break;
      }
    }
  }
  return chunks.join("") + source.slice(cursor);
}

function checkSourceScanner(): void {
  const source = [
    "const pattern = /(https?:\\/\\/[^\\s)>\"']+|`[^`]+`|fetch\\(hidden\\))/g;",
    "const value = total / config.options.divisor;",
    "// fetch(hidden); config.options.hidden;",
    "/* fetch(hidden); config.options.hidden; */",
    "const text = 'fetch(hidden); config.options.hidden;';",
    "const template = `fetch(hidden) ${fetch(url, { signal })} config.options.hidden ${`nested ${config.options.visible}`} fetch(hidden)`;",
  ].join("\r\n");
  const code = codeOnly(source);
  check(code.length === source.length && code.split("\r\n").length === source.split("\r\n").length,
    "Source scanner must preserve offsets and line breaks");
  check(!code.includes("hidden"), "Source scanner must mask comments, strings, regexes, and template text");
  for (const expression of ["config.options.divisor", "fetch(url, { signal })", "config.options.visible"]) {
    check(code.indexOf(expression) === source.indexOf(expression), `Source scanner skipped executable code: ${expression}`);
  }
}

// Split call arguments or object properties, ignoring commas in nested expressions.
function topLevelParts(code: string, start: number): string[] {
  const parts: string[] = [];
  let depth = 0;
  let partStart = start;
  for (let index = start; index < code.length; index += 1) {
    const char = code[index]!;
    if (depth === 0 && (char === "," || ")]}".includes(char))) {
      parts.push(code.slice(partStart, index).trim());
      partStart = index + 1;
      if (char !== ",") return parts;
    } else if ("([{".includes(char)) {
      depth += 1;
    } else if (")]}".includes(char)) {
      depth -= 1;
    }
  }
  return parts;
}

function checkSources(): void {
  const providerDir = "src/rest/providers";
  const files = readdirSync(join(root, providerDir)).filter((name) => name.endsWith(".ts")).sort();
  const documentedOptions = new Map(
    tableRows(read("docs/operator-guide.md"), "### Provider Options").map(([adapter, options]) => [
      adapter?.replaceAll("`", ""),
      new Set(Array.from((options ?? "").replace(/\([^)]*\)/g, "").matchAll(/`(\w+)`/g), ([, name]) => name)),
    ]),
  );
  let optionReads = 0;
  let networkCalls = 0;
  for (const file of [...files.map((name) => `${providerDir}/${name}`), "src/quota.ts", "src/rest/base.ts",
    "src/rest/http.ts", "src/monid-run.ts"]) {
    const code = codeOnly(read(file));
    if (file.startsWith(providerDir)) {
      const adapter = file.slice(providerDir.length + 1, -3).replaceAll("-", "_");
      const providerOptions = String.raw`\bconfig\s*(?:\?\.|\.)\s*options\b`;
      const aliases = new Set(Array.from(
        code.matchAll(new RegExp(String.raw`\bconst\s+(\w+)\s*=\s*${providerOptions}(?!\s*(?:\?\.|\.|\[))`, "g")),
        ([, alias]) => alias!,
      ));
      const receiver = [providerOptions, ...Array.from(aliases, (alias) => String.raw`\b${alias}\b`)].join("|");
      const reads = new RegExp(String.raw`(?:${receiver})\s*(?:\?\.|\.)\s*([a-zA-Z_$][\w$]*)`, "g");
      for (const match of code.matchAll(reads)) {
        const key = match[1]!;
        const location = at(file, code, match.index);
        check(CONSUMED_OPTIONS[adapter]?.includes(key), `${location}: ${adapter}.${key} missing from CONSUMED_OPTIONS`);
        check(documentedOptions.get(adapter)?.has(key), `${location}: ${adapter}.${key} missing from the Provider Options table`);
        optionReads += 1;
      }
    }
    for (const call of code.matchAll(/(?<![\w$.])(?:globalThis\s*\.\s*)?fetch\s*\(/g)) {
      // An adapter method declaration named fetch is not the global network API.
      if (/\b(?:async|private|public|protected)\s*$/.test(code.slice(0, call.index))) continue;
      const [, init] = topLevelParts(code, call.index + call[0].length);
      const hasSignal = init?.startsWith("{")
        && topLevelParts(init, 1).some((property) => /^signal\s*(?::|$)/.test(property));
      check(hasSignal, `${at(file, code, call.index)}: fetch() requires a signal in its request options`);
      networkCalls += 1;
    }
  }
  const restRootFiles = readdirSync(join(root, "src/rest"))
    .filter((name) => name.endsWith(".ts"))
    .sort()
    .map((name) => `src/rest/${name}`);
  let redactOrderChecks = 0;
  for (const file of [...restRootFiles, ...files.map((name) => `${providerDir}/${name}`)]) {
    const code = codeOnly(read(file));
    for (const call of code.matchAll(/(?<![\w$.])redact\s*\(/g)) {
      const [firstArg = ""] = topLevelParts(code, call.index + call[0].length);
      const slicesBeforeRedact = /(?:\.(?:slice|substring|substr)|\bsafeSlice)\s*\(/.test(firstArg);
      check(!slicesBeforeRedact, `${at(file, code, call.index)}: redact() must be called before slicing`);
      redactOrderChecks += 1;
    }
  }
  for (const [adapter, keys] of Object.entries(CONSUMED_OPTIONS)) {
    for (const key of keys) {
      check(documentedOptions.get(adapter)?.has(key), `CONSUMED_OPTIONS[${adapter}]: ${key} missing from the Provider Options table`);
    }
  }
  counts.optionReads = optionReads;
  counts.rawFetchCalls = networkCalls;
  counts.redactOrderChecks = redactOrderChecks;
}

function checkToolSchemas(): void {
  const managementTools = [
    STATUS_TOOL, AUTO_TOOL, IMAGES_TOOL, FETCH_TOOL, PROBE_TOOL, GATEWAY_LIST_TOOL, GATEWAY_CALL_TOOL,
  ];
  const validator = new AjvJsonSchemaValidator();
  type AjvSchema = Parameters<AjvJsonSchemaValidator["getValidator"]>[0];
  let compiled = 0;
  for (const tool of managementTools) {
    check(
      tool.inputSchema.additionalProperties === false,
      `${tool.name}: unified/management tool inputSchema must set additionalProperties: false`,
    );
    try {
      validator.getValidator(tool.inputSchema as AjvSchema);
      compiled += 1;
    } catch (error) {
      failures.push(`${tool.name}: inputSchema failed AJV compilation: ${String(error)}`);
    }
  }
  for (const adapterName of REST_ADAPTER_NAMES) {
    const config: ProviderConfig = {
      enabled: true, auto: [], keys: [],
      integration: { kind: "rest", adapter: adapterName },
    };
    for (const tool of adapterFor(adapterName).tools(adapterName, config)) {
      try {
        validator.getValidator(tool.inputSchema as AjvSchema);
        compiled += 1;
      } catch (error) {
        failures.push(`${tool.name} (${adapterName}): inputSchema failed AJV compilation: ${String(error)}`);
      }
    }
  }
  counts.compiledToolSchemas = compiled;
}

function checkVersionSync(): void {
  const pkg = JSON.parse(read("package.json")) as { version?: string };
  check(
    typeof pkg.version === "string" && PACKAGE_VERSION === pkg.version,
    `PACKAGE_VERSION (${PACKAGE_VERSION}) must match package.json version (${String(pkg.version)})`,
  );
  const lock = JSON.parse(read("package-lock.json")) as {
    version?: string;
    packages?: Record<string, { version?: string }>;
  };
  check(
    lock.version === pkg.version && lock.packages?.[""]?.version === pkg.version,
    `package-lock.json version (${String(lock.version)} / ${String(lock.packages?.[""]?.version)}) must match package.json (${String(pkg.version)})`,
  );
}

function checkHttpEnvHelpSync(): void {
  const httpServerSrc = read("src/http-server.ts");
  const httpSettingsSrc = read("src/http-settings.ts");
  const helpMatch = httpServerSrc.match(/if\s*\(\s*parsed\.help\s*\)\s*\{[\s\S]*?console\.log\(`([\s\S]*?)`\)/);
  if (!helpMatch?.[1]) {
    failures.push("src/http-server.ts: could not locate --help output block");
    return;
  }
  const helpText = helpMatch[1];
  const nonHelpServer = httpServerSrc.slice(0, helpMatch.index!) + httpServerSrc.slice(helpMatch.index! + helpMatch[0].length);
  const readVars = new Set<string>();
  for (const src of [nonHelpServer, httpSettingsSrc]) {
    for (const match of src.matchAll(/\b(SEARCH_TOOLKIT_HTTP_[A-Z0-9_]+)\b/g)) {
      readVars.add(match[1]!);
    }
  }
  check(readVars.size > 0, "Expected SEARCH_TOOLKIT_HTTP_* env vars in src/http-server.ts / src/http-settings.ts");
  for (const envVar of Array.from(readVars).sort()) {
    check(helpText.includes(envVar), `src/http-server.ts --help text is missing ${envVar}`);
  }
  counts.httpEnvVars = readVars.size;
}

function checkHanDisjoint(): void {
  const trad = new Set(Array.from(TRADITIONAL_ONLY_HAN_CHARS));
  const simp = new Set(Array.from(SIMPLIFIED_ONLY_HAN_CHARS));
  check(trad.size > 0 && simp.size > 0, "TRADITIONAL_ONLY_HAN_CHARS and SIMPLIFIED_ONLY_HAN_CHARS must be non-empty");
  const overlap = Array.from(trad).filter((ch) => simp.has(ch));
  check(overlap.length === 0, `TRADITIONAL_ONLY_HAN and SIMPLIFIED_ONLY_HAN must be disjoint; overlap: ${overlap.join("")}`);
  counts.hanDiscriminators = trad.size + simp.size;
}

function checkAutoRouting(): void {
  let combinations = 0;
  for (const mode of modes) {
    for (const quality of qualities) {
      for (const keylessPolicy of policies) {
        for (const args of cases) {
          for (const { name } of autoCandidates(mode, quality, args, allKeyless, keylessPolicy)) {
            check(name !== "doubao_search" && !name.startsWith("grok_"),
              `Automatic route selected manual-only ${name}: ${JSON.stringify({ mode, quality, keylessPolicy, ...args })}`);
          }
          combinations += 1;
        }
      }
    }
  }
  const fetchers = fetchCandidates("balanced", { url: "https://example.com" }, allKeyless, "prefer").map(({ name }) => name);
  const keylessFetchers = new Set([
    "direct_markdown_fetch", "parallel_mcp_web_fetch", "firecrawl_mcp_firecrawl_scrape",
    "tavily_keyless_fetch", "you_mcp_you_extract",
  ]);
  const firstPaid = fetchers.findIndex((name) => !keylessFetchers.has(name));
  for (const name of keylessFetchers) {
    const index = fetchers.indexOf(name);
    check(index !== -1 && firstPaid !== -1 && index < firstPaid,
      `Balanced prefer fetch: ${name} is missing or follows a paid reader (${fetchers.join(", ")})`);
  }
  counts.searchRouteCombinations = combinations;
  counts.keylessFetchers = keylessFetchers.size;
}

type RestAdapterName = (typeof REST_ADAPTER_NAMES)[number];
const resultLimits: Partial<Record<RestAdapterName, Record<string, number>>> = {
  keenable: { keenable_search: 50, keenable_time_machine_search: 50 },
  exa: { exa_search: 100 },
  tavily: { tavily_search: 20 },
  firecrawl: {
    firecrawl_search: 100,
    firecrawl_developer_search: 100,
    firecrawl_research_search_papers: 500,
    firecrawl_gov_search: 100,
  },
  linkup: { linkup_search: 20 },
  perplexity: { perplexity_search: 50 },
  doubao: { doubao_search: 50 },
  octen: { octen_search: 100, octen_news_search: 100, octen_broad_search: 100, octen_image_search: 30 },
  deepseek: { deepseek_search: 50 },
  brave: { brave_web_search: 20, brave_news_search: 50, brave_image_search: 200, brave_video_search: 50 },
  serper: {
    serper_search: 20, serper_news: 20, serper_images: 20, serper_scholar: 20,
    serper_videos: 20, serper_places: 20, serper_patents: 20,
  },
  parallel: { parallel_search: 20, parallel_image_search: 20 },
  you: { you_search: 100 },
  querit: { querit_search: 20 },
  tinyfish: { tinyfish_search: 20 },
  monid: { monid_tinyfish_search: 20, monid_keenable_search: 20, monid_x_search: 10, monid_youtube_search: 10 },
  jina: { jina_search: 20 },
  tavily_keyless: { tavily_keyless_search: 20 },
  vercel_gateway: { vercel_deepseek_search: 50, vercel_parallel_fast: 20 },
};
const adaptersWithoutResultLimits = new Set<RestAdapterName>(["direct_markdown", "grok"]);
// URL-based lookups, sitemaps, and crawl jobs do not return query-search items.
const excludedResultLimitTools = new Set([
  "serper_lens",
  "firecrawl_map",
  "firecrawl_crawl",
  "tavily_map",
  "tavily_crawl",
]);

// Exercise the real adapter and journal against the two wire contracts used by a zero-price search.
function monidSearchFixture(name: string, rows: Array<{ title: string; url: string }>): typeof fetch {
  const tiny = name === "monid_tinyfish_search";
  const youtube = name === "monid_youtube_search";
  const x = name === "monid_x_search";
  const provider = tiny ? "tinyfish" : youtube || x ? "sft" : "keenable";
  const endpoint = tiny ? "/free/search" : youtube ? "/free/youtube/search" : x ? "/free/x/search" : "/promo/v1/search";
  const price = { type: "PER_CALL", amount: { currency: "USD", value: 0 } };
  const section = tiny ? "queryParams" : "body";
  const properties = tiny ? { query: {} } : youtube || x ? { query: {}, limit: {} }
    : { query: {}, mode: {}, max_results: {}, snippet_max_length: {} };
  const field = youtube ? "videos" : x ? "posts" : "results";
  const hits = rows.map((row, i) => ({
    ...row, url: youtube ? `https://www.youtube.com/watch?v=${i}` : x ? `https://x.com/example/status/${i}` : row.url,
  }));
  let inspected = false;
  let submitted = false;
  return async (url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    check(body.provider === provider && body.endpoint === endpoint && init?.method === "POST", `${name}: unexpected Monid route`);
    if (String(url) === "https://api.monid.ai/v1/inspect") {
      inspected = true;
      return Response.json({
        provider, endpoint, price, method: tiny ? "GET" : "POST",
        tags: [provider === "keenable" ? "promotion" : "free"],
        input: { [section]: { type: "object", properties, required: ["query"] } },
      });
    }
    check(inspected && !submitted && String(url) === "https://api.monid.ai/v1/run", `${name}: unexpected Monid dispatch`);
    submitted = true;
    check(body.maxCost === 0 && typeof body.tag === "string" && !!new Headers(init?.headers).get("Idempotency-Key"),
      `${name}: missing budget, tag or idempotency key`);
    const fields = (body.input as Record<string, Record<string, unknown>>)[section]!;
    check(fields.query === "invariant fixture" && (tiny ? !("limit" in fields) : (fields.limit ?? fields.max_results) === rows.length - 1),
      `${name}: incorrect provider limit or input`);
    return Response.json({
      provider, endpoint, price, tag: body.tag, tenantId: "main", runId: "01JGXYZABCDEFGHJKMNPQRSTVW",
      status: "COMPLETED", providerResponse: { httpStatus: 200 }, output: { [field]: hits },
      billing: { reportedCost: { currency: "USD", unit: "MICRO_DOLLAR", value: 0 } },
    });
  };
}

async function checkResultLimits(): Promise<void> {
  let limitFields = 0;
  const originalFetch = globalThis.fetch;
  try {
    for (const adapterName of REST_ADAPTER_NAMES) {
      const limits = resultLimits[adapterName] ?? {};
      check(Object.keys(limits).length > 0 || adaptersWithoutResultLimits.has(adapterName),
        `${adapterName}: declare its result limit contracts or mark it as having none`);
      const adapter = adapterFor(adapterName);
      const config: ProviderConfig = {
        enabled: true, auto: [], keys: [],
        integration: { kind: "rest", adapter: adapterName },
      };
      const tools = adapter.tools(adapterName, config);
      for (const [name, expected] of Object.entries(limits)) {
        const properties = tools.find((tool) => tool.name === name)?.inputSchema.properties;
        const fields = ["limit", "maxResults"].filter((field) => properties?.[field] !== undefined);
        check(fields.length > 0, `${name}: missing limit or maxResults schema property`);
        const rows = Array.from({ length: expected + 1 }, (_, index) => ({
          url: `https://example.com/${index}`,
          Url: `https://example.com/${index}`,
          imageUrl: `https://images.example.com/${index}.jpg`,
          image_url: `https://images.example.com/${index}.jpg`,
          source_url: `https://example.com/${index}`,
          title: `Result ${index}`,
          name: `Result ${index}`,
          type: "text",
          content: `Snippet ${index}`,
          passages: [{ text: `Passage ${index}` }],
          paperId: `paper-${index}`,
          primaryId: `arxiv:2601.${String(index).padStart(5, "0")}`,
          abstract: `Abstract ${index}`,
        }));
        const payloads: Partial<Record<RestAdapterName, unknown>> = {
          firecrawl: name === "firecrawl_search" || name === "firecrawl_gov_search"
            ? { success: true, data: { web: rows } }
            : { success: true, results: rows },
          doubao: { Result: { WebResults: rows } },
          octen: name === "octen_broad_search"
            ? { code: 0, data: { search_results: [{ query: "invariant fixture", results: rows }] } }
            : name === "octen_image_search"
              ? { code: 0, data: { results: rows.map((r, i) => ({ url: `https://img.example.com/${i}.jpg`, source_page: r.url, title: r.title })) } }
              : { code: 0, data: { results: rows } },
          you: { results: { web: rows } },
          querit: { results: { result: rows } },
          serper: { organic: rows, news: rows, images: rows, videos: rows, places: rows },
          vercel_gateway: { content: [{ type: "tool-result", output: { results: rows } }] },
        };
        const payload = payloads[adapterName] ?? { results: rows };
        const extraArgs: Record<string, unknown> = name === "keenable_time_machine_search"
          ? { asOf: "2026-10-01T00:00:00Z" }
          : name === "perplexity_search"
            ? { searchType: "people" }
            : {};
        for (const field of fields) {
          const maximum = (properties?.[field] as { maximum?: number })?.maximum;
          check(maximum === expected, `${name}.${field}: schema maximum ${maximum}, expected ${expected}`);
          const database = adapterName === "monid" ? new DatabaseSync(":memory:") : undefined;
          globalThis.fetch = database ? monidSearchFixture(name, rows) : async () => Response.json(payload);
          try {
            const output = await adapter.call(name, {
              query: "invariant fixture",
              ...extraArgs,
              [field]: expected,
            }, "offline-invariant-key", config, database ? { database } : undefined) as { items?: unknown[] };
            check(output.items?.length === expected,
              `${name}.${field}: runtime returned ${output.items?.length} items at contract maximum ${expected}`);
          } catch (error) {
            failures.push(`${name}.${field}: runtime rejected the contract maximum ${expected}: ${String(error)}`);
          } finally {
            database?.close();
          }
          limitFields += 1;
        }
      }
      for (const tool of tools) {
        const properties = tool.inputSchema.properties;
        if (properties && ("limit" in properties || "maxResults" in properties) && !excludedResultLimitTools.has(tool.name)) {
          check(Object.hasOwn(limits, tool.name), `${tool.name}: result limit contract missing from check-invariants.ts`);
        }
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
  counts.restAdapters = REST_ADAPTER_NAMES.length;
  counts.resultLimitFields = limitFields;
}

const routeLabels: Record<string, RegExp> = {
  brave_news_search: /^Brave News$/,
  brave_llm_context: /^Brave LLM Context$/,
  brave_web_search: /^Brave$/,
  deepseek_search: /^DeepSeek$/,
  exa_search: /^Exa (Lite|Auto)( news)?$/,
  exa_web_search_exa: /^Exa (Lite|Auto)$/,
  exa_web_search_advanced_exa: /^Exa (Lite|Auto)( news)?$/,
  firecrawl_search: /^Firecrawl$/,
  firecrawl_developer_search: /^Firecrawl Developer$/,
  firecrawl_research_search_papers: /^Firecrawl Papers$/,
  keenable_search: /^Keenable$/,
  linkup_search: /^Linkup$/,
  octen_search: /^Octen$/,
  octen_news_search: /^Octen News$/,
  perplexity_search: /^Perplexity$/,
  tinyfish_search: /^TinyFish$/,
  monid_tinyfish_search: /^Monid TinyFish$/,
  parallel_search: /^Parallel( Fast| Basic)?$/,
  parallel_mcp_web_search: /^Parallel MCP$/,
  querit_search: /^Querit$/,
  serper_search: /^Serper$/,
  serper_news: /^Serper News$/,
  serper_scholar: /^Serper Scholar$/,
  tavily_search: /^Tavily( Basic| news)?$/,
  tavily_tavily_search: /^Tavily( Basic| news)?$/,
  tavily_keyless_search: /^Tavily Keyless$/,
  vercel_deepseek_search: /^Vercel DeepSeek$/,
  vercel_parallel_fast: /^Vercel Parallel Fast$/,
  you_search: /^You( highlights)?$/,
  you_mcp_you_search: /^You\.com MCP$/,
};

function routingLabels(cell: string): string[] {
  return cell.split("->").map((entry) => entry.trim().replace(/^\(/, "").split(/\s*\(|,|\*|\)/, 1)[0]!.trim());
}

function checkRoutingReference(): void {
  const rows = tableRows(read("skills/search-toolkit/references/provider-routing.md"), "### Mode Order");
  let documentedRoutes = 0;
  for (const mode of modes) {
    const row = rows.find(([name]) => name === `\`${mode}\``);
    if (!row?.[2] || !row[3]) {
      failures.push(`provider-routing.md: missing English or Chinese Mode Order for ${mode}`);
      continue;
    }
    for (const [lang, cell, query] of [
      ["EN", row[2], mode === "exact" ? '"exact release note"' : cases[0]!.query],
      ["ZH", row[3] === "Same" ? row[2] : row[3], cases[1]!.query],
    ] as const) {
      const labels = routingLabels(cell);
      for (const quality of qualities) {
        for (const { name } of autoCandidates(mode, quality, { query }, allKeyless)) {
          check(labels.some((label) => routeLabels[name]?.test(label)),
            `provider-routing.md: ${mode} (${lang}, ${quality}) is missing automatic route ${name}`);
          documentedRoutes += 1;
        }
      }
    }
  }
  counts.documentedRouteChecks = documentedRoutes;
}

checkSourceScanner();
checkSources();
checkToolSchemas();
checkVersionSync();
checkHttpEnvHelpSync();
checkHanDisjoint();
checkAutoRouting();
await checkResultLimits();
checkRoutingReference();
console.log(JSON.stringify({ ok: failures.length === 0, ...counts, failures }));
process.exitCode = failures.length ? 1 : 0;
