---
name: search-toolkit
description: Retrieve current web sources, run web or reverse image search, and read known URLs through available Search Toolkit MCP or CLI tools. Use for general web lookup, image discovery, and URL extraction; dedicated official API documentation routes and user-selected tools take precedence. Doubao requires explicit authorization.
---

# Search Toolkit

## Workflow

1. Start with `search_auto` for web lookup or `search_images` for image discovery. Ask for about 5-8 results and inspect their dates and source independence before broadening the query. Use `mode: "exact"` for quoted strings and errors, and search Chinese topics in Chinese.
2. Use `fetch_auto` for 1 to 5 known URLs. Pass `section` for targeted reading. Continue one URL with the same section, `offset` from `page.nextOffset` and `continuation` from `page.continuation`. On `changed`, discard the earlier fragments and restart at zero. `end` and `section-not-found` have no next page. For `partial`, consider `quality: "max"` if the page matters. For official API questions, use a dedicated documentation connector when available.
3. Read the pages behind important claims and cite primary sources. Confirm image origins with page dates and code origins with repo identity and fork history. Use local `rg` or `gh search code` for local or freshly pushed code.

## Interface

Prefer MCP. Use `search_pool_status` for masked health. In `curated` or `lean`, inspect the provider schema with `provider_tools` before `provider_call`.

Without MCP, use the `search-toolkit` CLI (on Windows PowerShell, quote `'@args.json'` or pipe `--input -`):
- `search-toolkit search "<query>" --domains a.com,b.com`
- `search-toolkit fetch <url...> [--quality max] [--section "..."]`
- `search-toolkit images --image-url "https://example.com/image.png"`
- `search-toolkit call <tool> --input -` reads JSON from stdin; `search-toolkit call <tool> '@args.json'` reads a file.
- Leave operator commands such as `reset`, `quota`, `config`, `cache-clear`, and `probe` to the operator.

If neither interface has the capability, report the gap and use an available equivalent. A permission denial is not unavailability. Never inspect provider config or keys, invent tool names, or imply another provider answered. If a returned error says a paid tier is required and no eligible key can run the tool, switch to an eligible provider if the user allows it.

## Choosing a route

- For news, set `mode: "current"` and use `freshness` to match the time window the user asked about. For official sources, use `mode: "official"` and scope `includeDomains` to the relevant publisher or a case-sensitive path prefix like `github.com/org`. Check publication dates for the underlying announcement, since a recent article can quote older news.
- For reverse image search, `imageUrl` must be a publicly reachable http(s) URL. A chat upload or local file path won't work. Fetch the source pages to establish publication dates; reverse-image matches have no dates of their own.
- Escalate to deep research for multi-step synthesis or an exhaustive comparison. Use browser automation when interaction is required.

## Specialist triggers

- `brave_llm_context` for grounding with an explicit `maximumNumberOfTokens` budget; `you_search` for unified Web+News with `contentLevel: "highlights"`.
- `parallel_search` for a semantic objective in `query` plus 2-3 short `searchQueries`. For example, ask for the migration steps from a project’s old configuration and give separate keyword queries for its release notes and migration guide.
- `serper_scholar` directly for citation counts; omit `tbs`.
- `grok_x_search` when X posts matter. Use `allowedXHandles` (e.g. `["vercel"]`) instead of `@handle` in the query and keep `depth: "fast"` for quick checks. Deep and max spend multi-agent credits.
- For AnySearch verticals, call `anysearch_get_sub_domains` before `anysearch_search` and use only the returned fields.
- `firecrawl_firecrawl_map`, `firecrawl_firecrawl_crawl`, `exa_agent_run`, and `search_rotation_probe` require explicit intent. Respect approvals on tools that change state, interact, or start jobs. Keep ordinary lookup on `search_auto`; narrow US queries can incur extra credits on `firecrawl_firecrawl_search`.
- Use `doubao_search` only with explicit authorization; never as fallback.

## Evidence

- Set `crossCheck: true` for consequential claims. `complete` means two indexes returned results. `found by:` records index coverage. Even when both indexes list the same page, it counts as one source. Count syndicated copies of one report once. Verify quoted text on the original page.
- For breaking news, check the `cached` age and the publisher's timestamp. Use CLI `--no-cache` to repeat the same query without reuse.
- Cite evidence next to claims. Never add an unprompted route footer; mention a fallback or limitation inline only when it changes how the result should be read.

See [routing, result metadata, and CLI options](references/provider-routing.md).
