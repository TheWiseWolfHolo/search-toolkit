---
name: search-toolkit
description: Find public web sources or images and read known URLs through Search Toolkit MCP or CLI. Respect user-selected tools and dedicated documentation connectors. Doubao requires explicit authorization.
---

# Search Toolkit

Use MCP first. Choose a tool by the missing information.

| Need | First call |
| --- | --- |
| Public sources | `search_auto` with `query` in the target language. Six results is the default. Pass `language` (BCP-47 like `zh-Hans`, `zh-Hant`, `en`) to override script detection, or `noCache: true` to force a fresh search. |
| Specific document | `fetch_auto` with `url` (or `urls`, up to 5). On long pages start with `view: "outline"`, or narrow directly with `section` or `find`. Use `includeLinks: true` when trailing links matter, or `noCache: true` to bypass cache. |
| Images or provenance | `search_images` with a text `query` or a public `imageUrl` for reverse lookup. Omit `safesearch` to let the server decide; `language` takes ISO 639-1 / BCP-47 (e.g. `en`, `zh`). Passing `language` or `safesearch` puts Brave first. A local file or chat upload is not a public URL. |

For ambiguous queries, set `mode`: `exact` for quoted errors, `official` with `includeDomains` for primary publishers, `current` with `freshness` for news, `code` for repositories, `scholar` for papers, or `context` for grounding passages. Prefer local `rg` or GitHub search for code origin. Valid `quality` values are only `balanced` and `max` — `economy` is a server-side `routing.preset`, never a `quality` argument.

## Decide when to stop

- Each result starts with a compact route header (`[route provider/tool | ...]`) and compact item metadata (`URL · site · date`) with exception tags only (`[outside window]`, `[undated]`, `[quote unverified]`, `[corroborated: ...]`, `[PDF]`).
- Read titles, dates and excerpts. If they already answer the question, cite the original sources beside the claims. If an exact fact or quote is missing, open the best source with `fetch_auto` before running another search. Check the event date separately from the publication date.
- For consequential claims, use `crossCheck: true` when appropriate. `complete` means two indexes returned items. Count the same URL and syndicated copies once, and verify actual agreement on the original pages.
- On a clipped single-URL `fetch_auto` result, resume with the short `cursor` (`c_...`) from the truncation hint and omit `offset` and `continuation` (legacy `offset` + `continuation` remains supported). On `changed`, discard previous fragments and restart from zero. `partial` means incomplete text. Stop on `end`, `section-not-found` (check the suggested nearby headings) or an access refusal. Review batch failures individually.
- A cached answer retains the original route. Mention a fallback, stale copy or missing source only when it affects the answer. Do not append a routine route footer.

## Specialists and permissions

`provider_tools` and `provider_call` exist only in `lean` and `curated` profiles. When they are absent from the tool list, the server is in `full` profile and specialist tools can be called directly. When a specialist is hidden by `lean` or `curated`, inspect `provider_tools({name})` before `provider_call({name, arguments})`. Send only public inputs and never read or paste credentials into tool arguments.

- Use exposed specialists directly when their capability is needed (for example `brave_llm_context` for token-bounded grounding, `keenable_time_machine_search` for historical snapshots, `serper_patents`, `firecrawl_map`, or `monid_youtube_search` / `monid_x_search` for requested public platforms — note `monid_x_search` uses Google ranking and can miss recent posts).
- Monid accepts only verified zero-price operations. Stop on wallet, policy, or workspace limits. An interrupted or accepted run may already have executed; never resubmit it through another key or provider.
- Use `search_pool_status` for masked health only when troubleshooting. Live `refreshQuota` and `search_rotation_probe` require explicit operator authorization; probes spend real quota.
- Ordinary retrieval must stay within the user's request. Doubao, paid research, browser automation, crawls, async jobs and feedback require explicit permission. Never work around a denied request.

If MCP is unavailable, use `search-toolkit search`, `fetch`, `images`, `tools` or `call`, leaving management commands to the operator. See [references/provider-routing.md](references/provider-routing.md) for mode order, argument rules and result details.
