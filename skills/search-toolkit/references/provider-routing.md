# Search Toolkit routing reference

## Reading a result

The first text block gives the route. Readable text follows. For example,

```json
{"searchToolkitRoute":{"provider":"parallel","tool":"parallel_search"},"searchToolkitAuto":{"mode":"general","quality":"balanced"}}
```

| Field under `searchToolkitAuto` | Interpretation |
| --- | --- |
| `attempts`, `hedged` | Other tools tried and their outcomes. A cancelled request may still count against upstream quota. |
| `cached` | Age of the local answer. The publisher or reader may have a different copy. |
| `crossCheck` | `complete`, `partial` or `unavailable`. `corroborated` counts displayed URLs found by both indexes. A quoted passage belongs to the source shown for that result. |
| `page` | Read `status`, `nextOffset` and `continuation` before asking for more text. |
| `batch` | Count only `succeeded` as readable. Review `partial`, `notices` and `failed` individually. |

`_meta.searchToolkit` contains diagnostics such as attempt details. Use the original URLs for citations. A matching title, a second index, a knowledge card or an excerpt alone does not establish an independent witness.

## Automatic search

`search_auto` takes a query and defaults to six results. Omit `mode` to use query clues, or pass it explicitly. The table describes candidate order before health, permissions and monthly allowances. Only enabled providers with `search` in `auto` can run. The toolkit tries up to three providers. Empty or unusable results can advance the chain. Invalid input, explicit refusals and uncertain Monid execution stop it.

### Mode Order

| Mode | Intent | English | Chinese |
| --- | --- | --- | --- |
| `general` | Everyday lookup | (Parallel MCP*) -> Keenable -> Parallel Fast -> Octen -> Brave -> Exa Lite -> Perplexity -> Serper -> You -> (You.com MCP*) -> (Tavily Keyless*) -> Tavily -> Firecrawl -> Linkup -> DeepSeek -> Vercel DeepSeek -> Querit -> Vercel Parallel Fast -> TinyFish -> Monid TinyFish | Brave -> Octen -> Keenable -> Serper -> (Exa Auto, max only) -> Perplexity -> DeepSeek -> Vercel DeepSeek -> You -> Parallel -> Vercel Parallel Fast -> Tavily -> Firecrawl -> Linkup -> Querit -> TinyFish -> Monid TinyFish |
| `exact` | Quoted strings and errors | Brave -> You -> Serper -> Keenable -> Parallel -> Exa Auto (quoted only) -> Perplexity -> Tavily -> Linkup -> DeepSeek -> Vercel DeepSeek -> TinyFish -> Monid TinyFish | Brave -> You -> Serper -> Keenable -> Parallel -> Perplexity -> Linkup -> DeepSeek -> Vercel DeepSeek -> TinyFish -> Monid TinyFish |
| `official` | Publisher or agency | Exa Lite -> Keenable -> Parallel -> Brave -> Perplexity -> Serper -> You -> (Octen, max only) -> Firecrawl -> Linkup -> DeepSeek -> Vercel DeepSeek -> Vercel Parallel Fast -> TinyFish -> Monid TinyFish | Exa Lite -> Keenable -> Parallel -> Brave -> Serper -> Perplexity -> DeepSeek -> Vercel DeepSeek -> (Octen, max only) -> Firecrawl -> Linkup -> TinyFish -> Monid TinyFish |
| `current` | News, last week by default | You -> Keenable -> Exa Lite news -> Octen News -> Perplexity -> Serper News -> Brave News -> Tavily news -> Firecrawl -> Linkup -> DeepSeek -> Vercel DeepSeek -> TinyFish -> Monid TinyFish | Exa Lite news -> Keenable -> You -> Octen News -> Perplexity -> Serper News -> Brave News -> Tavily news -> Firecrawl -> Linkup -> DeepSeek -> Vercel DeepSeek -> TinyFish -> Monid TinyFish |
| `scholar` | Papers and reviews | Parallel -> Octen -> Firecrawl Papers -> Serper Scholar -> Keenable -> Exa Lite -> Perplexity -> You -> Vercel Parallel Fast -> TinyFish -> Monid TinyFish | Same |
| `code` | Repositories and examples | Parallel -> Firecrawl Developer -> Brave -> Keenable -> Exa Lite -> Tavily -> Perplexity -> Serper -> Querit -> DeepSeek -> Vercel DeepSeek -> Vercel Parallel Fast | Same |
| `context` | Grounding passages | Brave LLM Context -> Keenable -> Parallel Basic -> Perplexity -> You highlights -> Tavily Basic -> DeepSeek -> Vercel DeepSeek | Same |

The table uses balanced quality and notes candidates unique to max. Starred keyless options apply to clean, non-Chinese general queries of 3–6 words, at most 200 characters and at most 10 results, without domain or freshness filters. Economy and quality presets use wider eligibility and different insertion points. A gateway and a direct route can share one index.

### What changes the order

- Comparisons in general mode prefer Octen, then Exa when available and Parallel. With max quality, ordinary English general search starts with Exa Auto. Context starts with Parallel Advanced at max and Brave LLM Context at balanced. Set `maximumNumberOfTokens` only for Brave's context tool.
- Outside economy mode, a fresh included monthly allowance can promote a comparable candidate. Eligible cases include Brave for ordinary non-Chinese general searches without filters, Tavily for code or news without domain restrictions, and Firecrawl for selected balanced reads. `selection: "renewable-allowance"` signals this promotion. Stale or missing readings give no preference.
- `includeDomains` and `excludeDomains` accept hosts or case-sensitive paths. Use `github.com/org` to scope a known project. Mixed path rules favor native support. Locale selection distinguishes Simplified Chinese and Traditional Chinese, including Hong Kong cues. Long queries can exceed provider limits after operators are added.
- Use `freshness` of `day`, `week`, `month` or `year`. Check dates in the original. A query window can contain undated hits. In exact mode, `quoteMatch` checks supplied title and passage text before display clipping. Time-filtered scholar searches prefer Exa, Parallel and Octen.
- `crossCheck: true` combines two distinct item-producing indexes using reciprocal rank fusion. A third eligible index may replace a failed or empty leg. Context ignores cross-check. Monid is excluded from hedging and cross-check. Parallel REST, MCP and Vercel share one index.
- Ordinary results use a default excerpt budget of 700 characters in balanced quality and 1,800 in max. Use `maxCharsPerResult` when a different cap helps. Max can consume extra quota. It does not start multi-step research.

## Reading public pages

Use `fetch_auto` for one URL or up to five. The default 12,000-character budget is shared across the batch. Use `section` on long pages. Continue one URL with the same section, `offset` from `page.nextOffset` and the matching `continuation`. Discard earlier fragments on `changed`. Missing sections and end notices have no next page. A partial page can omit important rows, code or footnotes. Stop on explicit denial or verification.

When enabled, Direct Markdown negotiates `text/markdown` first. Balanced quality normally follows with Parallel and You.com. Economy can try keyless Parallel, Firecrawl, Tavily and You.com first. Max prioritizes Firecrawl and TinyFish for rendered pages. A local cache miss does not ensure an upstream live fetch. Never assume a PDF is complete just because the first page is readable.

## Images

Use `query` for text or `imageUrl` for reverse lookup. Without language or safety arguments, Chinese text prefers Serper Images and other text prefers Parallel Images. Explicit language or SafeSearch puts Brave first. Only Brave receives the SafeSearch setting. Parallel MCP is eligible for short queries without a language filter. Two provider attempts are available. Google Lens requires a public URL. Follow the source page for publication date and attribution.

## Specialist calls

`lean` exposes seven management and retrieval tools before token restrictions. `curated` adds up to 25 specialist tools, including Keenable, native Exa/Perplexity/Firecrawl vertical indexes, Brave/You answers, Octen broad/image search, and public YouTube/X search through Monid. `full` exposes provider tools directly and hides the gateway.

Use `provider_tools` with `provider` to list a family or `name` to inspect one schema. For example, after inspecting the schema,

```json
{"name":"monid_youtube_search","arguments":{"query":"SQLite write ahead logging","limit":5}}
```

| Need | Suggested call |
| --- | --- |
| Original citation or source context | `serper_scholar` for citation counts, `parallel_search` with a full goal plus 1–3 short `searchQueries`, or `brave_llm_context` with a token cap |
| Web plus passages | `you_search` with `contentLevel: "highlights"`. Reserve `extractionSource` for `full_page`. Use `you_contents` with `parseEffort: "lite"` for embedded PDF text. |
| News or code | `octen_news_search` for news, `querit_search` with `vertical: "code"` for a software vertical. Verify repository identity and fork history with local Git or GitHub. |
| Public platform search | `monid_youtube_search` and `monid_x_search` accept 1–10 results. X uses Google keywords and `after:YYYY-MM-DD` or `before:YYYY-MM-DD`. Native X operators are unreliable here. `grok_x_search` is a separate synthesis tool with its own charges. |
| TinyFish via Monid | `monid_tinyfish_search` accepts `domainType` of `web`, `news` or `research_paper`. Use `recencyMinutes` for web/news and year bounds for papers. `monid_tinyfish_fetch` takes a single `url` and optional `ttl` in seconds. |
| Keenable via Monid | `monid_keenable_search` accepts `site`, `mode`, `publishedAfter` and `publishedBefore`. `monid_keenable_fetch` accepts `live` and `maxChars`. Manual only while the promotion is zero-priced. Check for truncation. |
| Direct conditional reads | `tinyfish_fetch` accepts validators and returns `notModified` when the origin reports no change. Reuse only the matching previous document. |
| Other verticals | Inspect `anysearch_get_sub_domains` before an AnySearch vertical. Inspect Exa and Firecrawl paper tools before use. Doubao requires explicit permission. |

Only the two TinyFish operations can join Monid auto routing. Search requires no domain filters, ≤400 characters and ≤10 results, and excludes code, context and time-filtered scholar modes. A Monid error or interrupted run means stop. Changing gateways, keys or providers can duplicate a request.

## CLI without MCP

```text
search-toolkit search "<query>" [--mode general|exact|current|official|scholar|code|context] [--quality balanced|max] [--limit 6] [--freshness day|week|month|year] [--domains a.com,b.com] [--exclude-domains x.com] [--max-chars 700] [--max-tokens 4096] [--cross] [--no-cache] [--json]
search-toolkit images "<query | image-url>" [--query "..."] [--image-url "https://..."] [--limit 10] [--language code] [--safesearch strict|off] [--no-cache] [--json]
search-toolkit fetch <url...> [--quality balanced|max] [--max-chars 12000] [--offset n] [--continuation hash] [--section "Heading"] [--no-cache] [--json]
search-toolkit tools [--profile full|curated|lean] [--provider <name>] [--describe <tool>] [--json]
search-toolkit call <tool> '<json>' [--input - | @args.json] [--no-cache] [--json]
search-toolkit status [--verbose]
```

Quote `'@args.json'` in PowerShell or pipe JSON to `--input -`. `--no-cache` bypasses local result reuse. Reserve `quota`, `reset`, `config`, `cache-clear`, `migrate-config` and `probe` for operator work. Never change interfaces to defeat a permission denial.
