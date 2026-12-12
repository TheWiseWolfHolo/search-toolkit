# Web Retrieval Routing Reference

Agent reference for routing orders, result metadata, and specialist parameters. For deployment, config schema, key rotation backoff, billing endpoints, and historical notes, see `docs/operator-guide.md` and `docs/search-eval-2026-10.md`.

## Reading a Result

Every result begins with one compact JSON route block followed by readable text:

```json
{"searchToolkitRoute":{"provider":"parallel","tool":"parallel_search"},"searchToolkitAuto":{"mode":"general","quality":"balanced"}}
```

| Field | Meaning |
| --- | --- |
| `searchToolkitAuto.attempts` | Fallback or hedged routes. `cancelled` indicates local cancellation. A single route can use multiple keys. Cached results retain their original routing history. |
| `searchToolkitAuto.preset` | Active non-default routing preset (`economy`, `quality`, `thorough`). Omitted under default `balanced`. |
| `searchToolkitAuto.hedged` | `true` when hedged failover launched a speculative backup after the primary exceeded `searchHedgeMs`/`fetchHedgeMs` (`hedgedAgainst` names the slower primary if the backup won). |
| `searchToolkitAuto.cached` | Reused recent answer (`"12s"`, `"4m"`). Default TTLs: 15m search (and direct Grok), 5m `mode: current`, 30m fetch. |
| `searchToolkitAuto.crossCheck` | `{ providers, failed?, empty?, status: "complete" \| "partial" \| "unavailable", corroborated }`. Items list `found by: ...`. |
| `searchToolkitAuto.page` | A single URL returns `readable`, `partial`, `end`, `section-not-found` or `changed`. Clipped readable text includes `nextOffset` and `continuation`. |
| `searchToolkitAuto.batch` | Multi-URL `fetch_auto` returns `{ total, succeeded, partial?, notices?, failed? }`. Only `readable` pages count in `succeeded`. Check `notices` for missing sections, ends and changed pages. |
| `_meta.searchToolkit` | Upstream tool name, candidate rank, latency, and full attempt records; model text lives in `content`. |

## CLI Reference (Without MCP)

```text
search-toolkit search "<query>" [--mode general|exact|current|official|scholar|code|context] [--quality balanced|max] [--limit 6] [--freshness day|week|month|year] [--domains a.com,b.com] [--exclude-domains x.com] [--max-chars 700] [--max-tokens 4096] [--cross] [--no-cache] [--json]
search-toolkit images "<query | image-url>" [--query "..."] [--image-url "https://..."] [--limit 10] [--language code] [--safesearch strict|off] [--no-cache] [--json]
search-toolkit fetch <url...> [--quality balanced|max] [--max-chars 12000] [--offset n] [--continuation hash] [--section "Heading"] [--no-cache] [--json]
search-toolkit tools [--profile full|curated|lean] [--provider <name>] [--describe <tool>] [--json]
search-toolkit call <tool> '<json>' [--input - | @args.json] [--no-cache] [--json]
search-toolkit status [--verbose]
```

On Windows PowerShell, prefer `--input -` (stdin) or `@args.json` for complex JSON in `call`. Operator commands (`reset`, `quota`, `config`, `cache-clear`, `migrate-config`, `probe`) are not for routine agent use.

## Automatic Search (`search_auto`)

Uses only providers configured with `auto: ["search"]`. Tries up to **3 providers** (first eligible plus up to 2 fallbacks), failing over on availability faults (401/402/non-policy 403, 408/425/429/434, Tavily 432/433, 5xx, timeouts, network errors, plan limits, exhausted pools) **and** on empty results (`0` items or empty grounding). Request-shape errors (400/422) and policy/safety blocks stop the chain.

### Mode Order (`balanced`)

| Mode | Use for | English order | Chinese order |
| --- | --- | --- | --- |
| `general` | Everyday lookup | (Parallel MCP*) -> Parallel Fast -> Serper -> Exa Lite -> You -> (You.com MCP*) -> Octen -> Brave -> (Tavily Keyless*) -> Tavily -> DeepSeek -> Vercel DeepSeek -> Querit -> Vercel Parallel Fast | Brave -> Serper -> (Exa Auto, max only) -> DeepSeek -> Vercel DeepSeek -> You -> Parallel -> (Octen, max only) -> Vercel Parallel Fast -> Tavily -> Querit |
| `exact` | Quoted strings, errors | Parallel -> Brave -> Exa Auto (quoted phrases only, verified) -> Serper -> You -> Tavily (`exact_match`) -> DeepSeek -> Vercel DeepSeek | Brave -> Serper -> DeepSeek -> Vercel DeepSeek -> You -> Parallel |
| `official` | Vendor/gov sites | Exa Lite -> Brave -> Serper -> You -> (Octen, max only) -> DeepSeek -> Vercel DeepSeek -> Vercel Parallel Fast | Exa Lite -> Serper -> DeepSeek -> Vercel DeepSeek -> Parallel -> Brave -> (Octen, max only) |
| `current` | News (default `week`) | You (`preferNews`) -> Exa Lite news -> Octen News (`octen_news_search`) -> Serper News -> Brave News -> Tavily news -> DeepSeek -> Vercel DeepSeek | Exa Lite news -> You (`preferNews`) -> Octen News (`octen_news_search`, `zh`) -> Serper News -> Brave News -> Tavily news -> DeepSeek -> Vercel DeepSeek |
| `scholar` | Papers, reviews | Exa Lite (`publication`) -> Parallel -> You -> Serper Scholar -> Vercel Parallel Fast | Same |
| `code` | Repos, API examples | Exa Lite (`github.com`) -> Parallel -> Serper -> Querit -> DeepSeek -> Vercel DeepSeek -> Vercel Parallel Fast | Same |
| `context` | Grounding chunks | Brave LLM Context (4096) -> Parallel Basic -> You highlights -> Tavily Basic -> DeepSeek -> Vercel DeepSeek | Same |

\* Opt-in keyless routes (`parallel_mcp_web_search`, `you_mcp_you_search`, `tavily_keyless_search`) join balanced English `general` only when enabled for short (3-6 word, <= 200 char) clean queries with `limit <= 10` and no domain or freshness filters.

### `quality: max`, Routing Presets & Query Translation

- **Routing presets (`routing.preset` / per-token `routingPreset`)**: `economy` (keyless-first, `balanced`, no hedging), `balanced` (default, standard keyless window, no hedging), `quality` (paid primaries first, default `search` quality `max`, `fetch` quality `balanced`, hedged failover at `2500ms`/`4500ms`), and `thorough` (default `max` for both search and fetch, automatic `crossCheck: true`, hedged failover). Explicit per-call `quality` or `crossCheck` arguments always override the preset.
- **`quality: max`**: English `general` leads with Exa Auto (`enableHighlights: true`) then Parallel Advanced; Chinese `general` adds Exa Auto after Brave and Serper, and Octen after Parallel. `official` adds Octen after You in English and after Brave in Chinese. `context` puts Parallel Advanced ahead of Brave LLM Context (default `8192` tokens vs `4096` in balanced); `scholar` uses Exa Search with a research-paper objective (or Exa Auto + `category: publication` when `freshness` is set); elsewhere switches Parallel `fast` -> `advanced`, Exa `lite` -> `auto`, DeepSeek `needContent: true`, You `highlights` + `knowledgeMode: "pro"`, Octen `premier: true` + `resultType: "dynamic"`, Brave `extraSnippets: true`, Tavily `advanced`, and Querit `highlights: true` (when opted into `auto`). Never escalates to Research, Crawl, or agent jobs.
- **Chinese locale**: >= 2 Han chars without kana/Hangul. Simplified sends `zh-hans`/`CN` (`gl: cn, hl: zh-cn` on Serper; `language: zh-cn` on Tavily fallback); Traditional sends `zh-hant`/`TW` or `HK` on Brave, Serper, You.com (`language: zh-tw` on Tavily fallback); Octen gets `language: ["zh"]`, DeepSeek gets `lang:zh`. Exa accepts no locale overrides.
- **Domains (`includeDomains`, `excludeDomains`)**: Exa Advanced, Parallel, Vercel Parallel Fast, and `site:`/`-site:` providers (Brave, Serper, Exa basic, DeepSeek) preserve case-sensitive path prefixes (`github.com/org`, `reddit.com/r/LocalLLaMA`). Parallel natively combines `includeDomains` and `excludeDomains` (up to 200 entries; path prefixes require `fast`/`basic`/`advanced`, never `turbo`). You.com, Octen, Tavily, and Querit take hostnames only. Path-scoped `excludeDomains` are never widened to whole-host exclusions; path-capable providers are preferred for path prefixes or mixed include+exclude lists.
- **Query length caps**: operator-expanded queries automatically skip providers past their limit (DeepSeek 128 Unicode code points, Serper 32 words, Brave Web/LLM 600 chars / 75 words, Brave News 400 / 50).
- **Freshness**: `day`/`week`/`month`/`year` maps to Brave `pd/pw/pm/py`, Serper `qdr:d/w/m/y`, You/Octen/Tavily/Querit native freshness, Parallel `afterDate`, DeepSeek `after:YYYY-MM-DD`, Exa `startPublishedDate`. `serper_scholar` ignores `freshness`.
- **Cross-check (`crossCheck: true`)**: runs the first two eligible distinct item-producing search indexes concurrently (skipping non-item grounding tools and deduping paid/keyless/gateway aliases of the same index), auto-refills from the 3rd distinct index if one leg fails or returns empty, and applies Reciprocal Rank Fusion (RRF) to distinct document URLs within the same scope rank. Separate releases and mirrors keep their own excerpts. `corroborated` counts displayed URLs found by both indexes. Ignored in `context` mode.

## Known-URL Reading (`fetch_auto`)

Accepts `url` (1) or `urls` (up to 5 concurrently; non-SPA `#fragments` stripped, `#/` and `#!` preserved).

- **`balanced`**: Direct Markdown (opt-in zero-cost `Accept: text/markdown`) -> (Parallel MCP `parallel_mcp_web_fetch`, Firecrawl MCP `firecrawl_mcp_firecrawl_scrape` when enabled) -> Exa -> DeepSeek -> Vercel DeepSeek -> (Tavily Keyless `tavily_keyless_fetch` when enabled) -> Tavily -> Parallel Extract -> TinyFish -> You.com Extract -> (You.com MCP `you_mcp_you_extract` when enabled) -> Octen -> Firecrawl -> LinkUp -> Querit (`querit_contents`) -> AnySearch.
- **`economy` preset**: Direct Markdown -> Parallel MCP -> Firecrawl MCP -> Tavily Keyless -> You.com MCP -> paid readers in the balanced order. With the `quality` preset's default `balanced` fetch, Direct Markdown still runs first and the other keyless readers move after the paid readers.
- **`quality: max`**: Direct Markdown (zero-cost fast-path) -> Firecrawl -> TinyFish -> Tavily (`advanced`) -> Parallel Extract -> Exa -> DeepSeek -> Vercel DeepSeek -> You.com Extract -> Octen (`mode: auto`) -> LinkUp (`mode: "pro"`, `renderJs: true`) -> Querit (`querit_contents`) -> AnySearch.
- **Notes**: `fetch_auto` sends `fullContent: true` to Parallel Extract in both `balanced` and `max`. Tries up to **3 standard/paid readers**; zero-cost `direct_markdown_fetch` skips and bounded keyless probes do **not** exhaust the billed reader budget. Fails over on site blocks (403/429/451 geo-blocks/5xx, captchas, Cloudflare/Vercel/SPA challenge shells, Exa `CRAWL_HTTP_403`, Firecrawl `unsupported_site`, DeepSeek 403/404, Tavily `failed_results`) or thin text (< 80 chars). Confirmed 404/410 or malformed URLs stop the chain.
- **Slicing**: `maxChars` defaults to `12000` (split across batch `urls`). `section` matches Markdown ATX (`#`) and Setext (`===`/`---`) headings (ignores `#` in fenced code, prefers exact > word-boundary > substring). Continue one URL with the same section, `offset` from `nextOffset`, and the matching `continuation`. If `changed`, restart without either argument.

## Image Discovery (`search_images`)

- **Text (`query`)**: Brave Images -> Serper Images -> (Parallel MCP `parallel_mcp_image_search` when enabled, no `language` filter, query <= 200 chars) -> Parallel Images, capped at **2 runtime provider attempts** (`maxProviders: 2`; Parallel is reached automatically when Brave or Serper is disabled/benched beforehand). Country hints are ignored; call `brave_image_search`, `serper_images`, or `parallel_image_search` directly for country targeting.
- **Reverse image (`imageUrl`)**: Google Lens (`serper_lens`, 3 Serper credits). Needs a public http(s) URL (no local files/chat uploads); some hosts (e.g. Wikimedia originals) block Google's fetcher, so a resized/re-hosted copy works better. Lens returns no dates; fetch candidate pages to establish earliest publication.

## Specialist Provider Quick Reference

| Provider / Tools | Direct use | Key parameters & limits |
| --- | --- | --- |
| **Exa** (`exa_web_search_advanced_exa`, `exa_web_fetch_exa`, `exa_agent_run`, `exa_agent_run_status`) | Semantic search, official sites, papers, GitHub code, quoted-phrase `exact` fallback | `category` (`news`, `publication`, `company`, `people`; `github`/`pdf` deprecated), `includeDomains` (path prefixes ok), `startPublishedDate`. `type: lite` rejects `contextMaxCharacters` and is weak on exact strings (`search_auto` uses `type: auto` + phrase verification for English quoted `exact`). `exa_agent_run` is billed multi-step research (explicit request only; poll via `exa_agent_run_status`). |
| **Brave** (`brave_web_search`, `brave_news_search`, `brave_llm_context`, `brave_image_search`) | Independent web/news, Goggles, grounding chunks | Direct `brave_llm_context` defaults to **8192** tokens (`search_auto context` uses **4096**); prefer `maximumNumberOfTokens`, `maximumNumberOfTokensPerUrl`, `maximumNumberOfUrls`, and `includeFetchMetadata`. `extraSnippets: true` adds up to 5 excerpts. |
| **You.com** (`you_search`, `you_contents`; keyless `you_mcp_you_search`, `you_mcp_you_extract`, `you_mcp_you_discover`) | Unified Web + News, live `knowledge` cards (`standard` or `pro` for people/companies), highlights, `/v1/extract` URL reading | `preferNews`, `contentLevel` (`snippets`/`highlights`/`full_page`), `extractionSource`, `knowledge` (`standard` or `pro` + count). `you_contents` uses `/v1/extract` (`parseEffort`: `lite`/`standard`, `crawlTimeout`: 2-100s default 30s, `maxAgeSeconds: 0` forces live fetch). |
| **Parallel** (`parallel_search`, `parallel_extract`, `parallel_image_search`; keyless `parallel_mcp_web_search`, `parallel_mcp_web_fetch`, `parallel_mcp_image_search`) | Broad semantic objectives, 1-20 URL extract, semantic images | Objective in `query` + 1-3 `searchQueries`; `mode`: `fast` (default), `turbo` (EN/JA, no path prefixes), `basic`, `advanced`. Combines `includeDomains` + `excludeDomains` (case-sensitive paths, max 200). Publish date is `afterDate`; `asOf` sets Lookback cutoff (mutually exclusive with `maxAgeSeconds`). `parallel_extract` supports `objective`, `fullContent`, `links: true`, `asOf`. |
| **Serper** (`serper_search`, `serper_news`, `serper_images`, `serper_scholar`, `serper_lens`) | Google SERP, Scholar (citations + `pdfUrl`), Lens | Free keys reject complex dorks (`inurl:`, `intitle:`, `filetype:`); use Brave/You for strict operators. `serper_scholar` has no `tbs` filter. >10 results doubles credits. |
| **DeepSeek** (`deepseek_search`, `deepseek_fetch`) | Chinese/bilingual search with `rerankScore`/`authority`, Markdown fetch | Strict **128 code-point** query cap (incl. operators); `needContent: true` for fuller text. |
| **Vercel Gateway** (`vercel_deepseek_search`, `vercel_deepseek_fetch`, `vercel_parallel_fast`) | Hosted DeepSeek search/fetch & Parallel Fast | 128-char cap on `vercel_deepseek_search`; `vercel_parallel_fast` pins `mode: fast` with domain/date/`maxCharsTotal` filters (promo auto-routing through 2027-01-31). |
| **Direct Markdown** (`direct_markdown_fetch`) | Zero-cost native `text/markdown` fetch | Public http(s) ports 80/443 only; non-Markdown HTML throws page error so `fetch_auto` falls through. Surfaces restrictive `Content-Signal` directives when present. |
| **Octen** (`octen_search`, `octen_news_search`, `octen_extract`) | Fast (~0.3s) highlights, dedicated news search, 1-20 URL extract | `octen_search`: `premier: true`, `resultType` (`standard`/`dynamic`), `includeText`/`excludeText`, `timeBasis`/`startTime`/`endTime`, up to 1,200 domains, `language: ["zh"]`, `fullContent: true`. `octen_news_search`: third in `current` (supports `fullContent`, `subjects`). `octen_extract`: `mode`, `includeLinks`. |
| **Firecrawl** (`firecrawl_firecrawl_*`; keyless `firecrawl_mcp_firecrawl_scrape`, `firecrawl_mcp_firecrawl_parse`) | JS scrape, document `firecrawl_firecrawl_parse`, JSON extract, `map`, `crawl`, developer/paper/gov search | Avoid `firecrawl_firecrawl_search` for routine lookup (narrow US queries can trigger Ultrasearch surcharges). Write/crawl/agent tools need explicit intent. |
| **Tavily & LinkUp** (`tavily_tavily_*`, `tavily_keyless_search`, `tavily_keyless_fetch`, `linkup_linkup_*`) | Managed & keyless extract/search, crawl/map, deep sourced research | Tavily supports Chinese `language` filters and keyless REST access (`tavily_keyless_*`). `fetch_auto(quality="max")` uses LinkUp `mode: "pro"` + `renderJs: true`. Reserve paid plain search for extraction, crawling, or explicit research jobs. |
| **AnySearch** (`anysearch_search`, `anysearch_batch_search`, `anysearch_extract`, `anysearch_get_sub_domains`) | Manual batch search, directory, verticals | Always call `anysearch_get_sub_domains` before vertical search and pass only returned schema fields; verify results. |
| **TinyFish & Jina** (`tinyfish_fetch`, `tinyfish_search`, `jina_search`) | Chromium fetch (1-10 URLs, selectors, `links`, cache validators), vertical search (`web`/`news`/`research_paper`), compact search | `tinyfish_fetch`: `includeValidators`, `ifNoneMatch`, `ifModifiedSince` (single URL; emits `Cache validators` text over MCP for `markdown`), `imageLinks`, `iframeLinks`, `perUrlTimeoutMs` <= 110,000. `tinyfish_search`: `page` (0-10), `pubYearMin`/`pubYearMax` (for `research_paper`). `jina_search`: `num` <= 20, `gl`/`hl`/`page`, defaults to `no-content`. Jina Reader & TinyFish Browser/Agent are not exposed. |
| **Querit** (`querit_search`, `querit_contents`) | Web lookup, `code`/`finance` verticals, 1-10 URL extract | `querit_search`: `highlights`, `contentMaxChars`, `resourceTags` (`github`/`qa`), `rankPreference` (`relevance`/`freshness`, not with `vertical: code`); `countries`/`languages` take lowercase full English names (`united states`, `english`). `querit_contents`: `extrasMeta` (default on), `format`, `crawlTimeout`, `highlights`. |
| **Grok** (`grok_x_search`, `grok_web_x_search`, `grok_web_search`) | X posts/threads, multimodal image/video, Web+X synthesis | Returns cited answer, not URL list. `depth`: `fast` (5-10s), `deep` (4 agents, 30-60s), `max` (16 agents, 1-5m, ~$2-3). `toDate` is exclusive (`[fromDate, toDate)` UTC). `[Grok no ... search was run]` = unsourced memory. Cached 15m. |
| **Doubao** (`doubao_search`) | Chinese local search (Custom edition: `sites` <= 20, `blockHosts` <= 5, `timeRange`, `industry`, `icpHostOnly`, `authInfoLevel`) | **Explicit user authorization only.** Never automatic or fallback. |

## Status, Profiles, and Origin Checks

- **Pool status**: `search_pool_status` reports the active `routing` policy, masked key health, per-capability `recentFailure` and EWMA `latencyMs` (persistently slow or flaky providers softly demote behind fast healthy peers without cross-capability bleed), and cached balances with units (`credits`, `USD`, `cents`, `CNY`) and age. `refreshQuota: true` performs live billing reads for owner callers only (local STDIO/CLI or owner HTTP tokens).
- **Profiles**: `full` exposes unified tools, status, probe, and all enabled provider tools (hides `provider_tools`/`provider_call`); `curated` exposes unified tools, status, probe, gateway, and 14 specialist tools; `lean` exposes only the 7 unified/status/probe/gateway tools.
- **Origin & verification**: check matched file, repo identity, commit date, and fork/rename history before saying a string "originates from" (出自) a project; use `rg` or `gh search code` for local/freshly pushed code.
