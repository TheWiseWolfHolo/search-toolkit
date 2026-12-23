---
name: search-toolkit
description: Find public web sources or images and read known URLs through Search Toolkit MCP or CLI. Respect user-selected tools and dedicated documentation connectors. Doubao requires explicit authorization.
---

# Search Toolkit

Use MCP first. Choose a tool by the missing information.

| Need | First call |
| --- | --- |
| Public sources | `search_auto` with `query` in the target language. Six results is the default. |
| Specific document | `fetch_auto` with `url`, or `urls` for up to five public pages. Use `section` for one heading. |
| Images or provenance | `search_images` with a text `query` or a public `imageUrl` for Lens. A local file or chat upload is not a public URL. |

For ambiguous queries, set `mode`. Use `exact` with quoted errors, `official` with `includeDomains` for a publisher, `current` with `freshness` for news, `code` for repositories, `scholar` for papers, or `context` for grounding passages. Prefer local `rg` or GitHub search for code origin.

## Decide when to stop

- Read titles, dates and excerpts. If they already answer the question, cite the original sources beside the claims. If a crucial fact or quote is missing, open the best source before issuing another search. Check the event date separately from the publication date.
- For consequential claims, use `crossCheck: true` when appropriate. `complete` means two indexes returned items. Count the same URL and syndicated copies once. Verify actual agreement in the sources.
- Continue a clipped page with the same URL and section, `offset: page.nextOffset` and `continuation: page.continuation`. On `changed` discard previous fragments and restart at zero. `partial` indicates incomplete text. Stop on `end`, `section-not-found` or an access refusal. Check individual batch failures.
- A cached answer retains the original route. Mention a fallback, missing source or stale copy only when it affects the answer. Do not append a routine route footer.

## Specialists and permissions

Use an exposed specialist directly. If it is hidden by `lean` or `curated`, inspect `provider_tools({name})` before `provider_call({name, arguments})`. Only send public inputs. Never read credentials or paste them into tool arguments.

- Use `parallel_search` for an objective plus short `searchQueries` and `serper_scholar` for citation counts. For a requested public platform use `monid_youtube_search` or `monid_x_search` when available. The X tool uses Google ranking and can miss recent posts.
- Monid accepts only selected zero-price operations. Stop on wallet, policy, or workspace limits. An interrupted or accepted run may already have executed. Do not resubmit it through a different key or provider.
- Use `search_pool_status` for masked health only when troubleshooting. Live `refreshQuota` and `search_rotation_probe` require explicit operator authorization. Probes use real quota.
- Ordinary retrieval must stay within the user’s request. Doubao, paid research, browser automation, crawls, jobs and feedback require explicit permission. Never work around a denied request.

If MCP is unavailable, use `search-toolkit search`, `fetch`, `images`, `tools` or `call`. Keep management commands with the operator. See the [routing and CLI reference](references/provider-routing.md) for arguments, specialist capabilities and result fields.
