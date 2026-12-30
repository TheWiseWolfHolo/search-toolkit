# Search Toolkit routing reference

## Reading a result

Every tool result starts with a single compact route header, followed by readable text:

```text
[route parallel+exa | general | cross-check complete (1 corroborated)]

1. Page title
   https://example.com/page · Example Press · 2026-10-15 [corroborated: parallel, exa]
   Excerpt with the sentences that mention the query…
```

| Marker | Interpretation |
| --- | --- |
| `tried ...` | Fallback providers attempted and their status/outcome (cancelled parallel hedges are recorded in `_meta.searchToolkit.auto.attempts` and may still count against upstream quota). |
| `cached <age>` / `stale cached <age>` | Local cache reuse age (`stale` served on transient upstream error). The publisher may have updated the page. |
| `cross-check complete/partial (N corroborated)` | Two indexes queried; `corroborated` counts displayed URLs found by both indexes without verifying claims. |
| `outline` / `find="..."` | Structured document view rather than full sequential prose. |
| `partial`, `changed`, `end`, `section-not-found` | Page status in `fetch_auto`; batch headers summarize `N/M readable`, `partial` and `error` counts. |
| `[outside window]` / `[undated]` / `[quote unverified]` / `[PDF]` | Inline item exception tags on search hits. |

Full diagnostics (attempt arrays, exact `page` / `batch` metadata) stay in `_meta.searchToolkit` (and `structuredContent` in CLI `--json`). Cite original URLs; a title, second index or excerpt alone does not establish an independent witness.

## Automatic search

`search_auto` takes `query` and defaults to six results. Omit `mode` to infer intent from query clues, or pass it explicitly. Pass `language` (BCP-47 such as `zh-Hans`, `zh-Hant`, `zh-TW`, `en`, `ja`) to override script/language detection, and `noCache: true` to bypass local cache reads and writes. `quality` accepts only `balanced` or `max`; `economy` is a server-side `routing.preset` only and is invalid as a `quality` argument.

The table shows candidate order before health, permissions and monthly allowances. Only enabled providers with `search` in `auto` participate. Up to three providers are tried; empty or unusable results advance the chain, while invalid input, explicit refusals and uncertain Monid runs stop it.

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

Table shows `balanced` quality and notes `max`-only entries. Starred keyless options apply to clean English general queries of 3–6 words, ≤200 chars, ≤10 results, with no domain, freshness or `language` filters.

### Order modifiers

- Comparisons in `general` promote Octen, then Keenable, Exa and Parallel. At `max`, English `general` starts with Exa Auto, and `context` starts with Parallel Advanced (`maximumNumberOfTokens` applies only to `brave_llm_context`).
- Fresh included monthly allowances can swap consecutive same-tier peers when the candidate has at least 15% more remaining share (`quality: "max"` disables allowance promotion; `economy` considers only free-tier slots).
- `includeDomains` and `excludeDomains` accept hosts or case-sensitive path prefixes (e.g. `github.com/org`); path or mixed rules stably prioritize natively capable providers.
- `freshness` accepts `day`, `week`, `month` or `year`. Time-filtered `scholar` skips `serper_scholar` and prefers Exa, Keenable, Parallel and Octen.
- `crossCheck: true` merges two distinct item-producing indexes via reciprocal rank fusion (ignored in `context`; Monid excluded; Parallel REST/MCP/Vercel share one index). Default excerpt budget is 700 chars (`balanced`) or 1,800 (`max`); override with `maxCharsPerResult`.

## Reading public pages

Use `fetch_auto` for one URL or up to five (`urls`). The default 12,000-character budget is shared across a batch (unused shares from short pages redistribute).

- **`view: "outline"`**: returns numbered headings with character counts and `@offset` positions. Cannot combine with `section`, `find`, `offset`, `continuation` or `cursor`.
- **`section`**: selects the best matching heading and its subsections (exact -> word-boundary -> substring -> token coverage, then keyword paragraph context). Lists `otherMatches` when multiple headings match, and suggests closest headings on `section-not-found`.
- **`find`**: returns up to 8 matching passages with heading breadcrumbs and `@offset..end` spans. Cannot combine with `section` or pagination.
- **Pagination**: on a clipped single URL, prefer passing the short opaque `cursor` (`c_...`) from the truncation hint and omit `offset` and `continuation`. Legacy `offset` (`page.nextOffset`) + `continuation` (`page.continuation`) remains supported. On `changed`, discard prior fragments and restart at zero.
- **`includeLinks: true`**: retains up to 50 unique trailing links on long pages. **`noCache: true`**: bypasses local cache reads and writes.
- Stop on explicit access denial, verification challenge, `end` or `section-not-found`. A `partial` response may omit tables, code or footnotes.

Direct Markdown negotiates `text/markdown` first when enabled, followed in `balanced` by Keenable, Parallel and You.com (native multi-URL batching where supported). `max` prioritizes Firecrawl, Parallel Advanced and TinyFish for JS-rendered pages.

## Images

Pass exactly one of `query` or public `imageUrl` (plus optional `noCache: true`). Omit `safesearch` to let the server/provider decide (`strict` or `off` applies on Brave and Octen). `language` accepts ISO 639-1 / BCP-47 tags (e.g. `en`, `zh`, `zh-TW`). Passing `language` or `safesearch` puts Brave first and skips keyless Parallel MCP. Without `language` or `safesearch`, Chinese queries start with Serper Images and other text queries start with Parallel Images. Up to two providers are tried.

## Specialist calls

`lean` exposes seven management and retrieval tools before token restrictions. `curated` adds up to 16 specialist tools not covered by the unified tools (`anysearch_batch_search`, `brave_answer`, `brave_llm_context`, `brave_video_search`, `doubao_search`, `exa_answer`, `firecrawl_gov_search`, `firecrawl_map`, `grok_web_x_search`, `grok_x_search`, `keenable_time_machine_search`, `monid_x_search`, `monid_youtube_search`, `octen_broad_search`, `serper_patents`, `you_answer`). `full` exposes all enabled provider tools directly and hides `provider_tools` and `provider_call` — if those two gateway tools are absent, call provider tools directly by name.

In `lean` or `curated`, inspect hidden schemas with `provider_tools({provider})` or `provider_tools({name})` before calling `provider_call({name, arguments})`:

```json
{"name":"monid_youtube_search","arguments":{"query":"SQLite write ahead logging","limit":5}}
```

| Need | Tool |
| --- | --- |
| Token-bounded grounding / grounded answers | `brave_llm_context`, `brave_answer`, `exa_answer`, `you_answer` |
| Historical web snapshots | `keenable_time_machine_search` (and `keenable_time_machine_versions` / `keenable_time_machine_fetch` via gateway) |
| Patents, video, site URL maps, broad multi-query | `serper_patents`, `brave_video_search`, `firecrawl_map`, `firecrawl_gov_search`, `octen_broad_search`, `anysearch_batch_search` |
| Public social platforms | `monid_youtube_search` and `monid_x_search` (1–10 results; X uses Google keywords + `after:`/`before:`). `grok_x_search` and `grok_web_x_search` are paid synthesis tools. |
| Gateway-accessible provider specialties | `parallel_search` (objective + `searchQueries`), `serper_scholar` (citation counts), `you_search` (`contentLevel: "highlights"`), `you_contents` (`parseEffort: "lite"` for PDFs), `tinyfish_fetch` (conditional validators), `anysearch_get_sub_domains` (required before AnySearch verticals). |
| Explicit permission required | `doubao_search`, async research (`exa_agent_run`, `tavily_research`, `linkup_research`), crawls (`firecrawl_crawl`, `tavily_crawl`). |

Only `monid_tinyfish_search` and `monid_tinyfish_fetch` join automatic routing (no domain filters, ≤400 chars, ≤10 results, excluding `code`, `context` and time-filtered `scholar`). A Monid error or interrupted run means stop — never resubmit under another key or provider.

## CLI without MCP

```text
search-toolkit search "<query>" [--mode general|exact|current|official|scholar|code|context] [--quality balanced|max] [--limit 6] [--freshness day|week|month|year] [--language tag] [--domains a.com,b.com] [--exclude-domains x.com] [--max-chars 700] [--max-tokens 4096] [--cross|--cross=false] [--no-cache] [--json]
search-toolkit images "<query | image-url>" [--query "..."] [--image-url "https://..."] [--limit 10] [--language code] [--safesearch strict|off] [--no-cache] [--json]
search-toolkit fetch <url...> [--quality balanced|max] [--max-chars 12000] [--view content|outline] [--section "Heading"] [--find "query"] [--cursor c_...] [--offset n] [--continuation hash] [--include-links] [--no-cache] [--json]
search-toolkit tools [--profile full|curated|lean] [--provider <name>] [--describe <tool>] [--json]
search-toolkit call <tool> ['<json>' | @args.json] [--input - | <file.json>] [--no-cache] [--json]
search-toolkit status [--verbose]
```

Quote `'@args.json'` in PowerShell or pipe JSON to `--input -`. Reserve `quota`, `reset`, `config`, `doctor`, `state`, `monid`, `cache-clear`, `migrate-config` and `probe` for operator work. Never change interfaces to defeat a permission denial.
