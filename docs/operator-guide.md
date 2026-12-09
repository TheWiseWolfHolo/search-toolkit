# Operator Guide

This guide covers configuration details, key rotation mechanics, billing quota endpoints, tool policies, and historical provider observations moved out of the agent skill so agent prompts stay compact.

## Configuration & Secret Indirection

Default config path:
- Windows: `%USERPROFILE%/.config/search-toolkit/providers.json` (kept outside `AppData/Local` so MSIX-packaged apps and ordinary CLI processes read the same physical file).
- macOS / Linux: `${XDG_CONFIG_HOME:-~/.config}/search-toolkit/providers.json`.
- Override with `--config <path>` or `SEARCH_TOOLKIT_CONFIG`.

`statePath` supports `~/` expansion and paths relative to the directory containing the config file.

### Secret References

Keys in `providers.<name>.keys` may be plain strings, `"env:VAR_NAME"`, or `"file:/path/to/secret"` (with `~/` expansion), or objects `{ key, tier?, label?, allowTools?, denyTools? }`. Disabled providers skip env/file resolution so paused or example entries stay valid. `search-toolkit migrate-config` preserves secret references (`keyRefs`) rather than writing resolved values back to disk.

### Provider Options

Only these `options` keys are read by adapters (unrecognized option keys produce startup warnings):

| Adapter | Supported `options` |
| --- | --- |
| `grok` | `model` (default `grok-4.20-0309-non-reasoning`; `grok-4.7*` defaults `reasoningEffort` to `"low"`), `multiAgentModel` (default `grok-4.20-multi-agent-0309`), `reasoningEffort`, `systemPrompt`, `customUrl`, `store` (optional response-storage override) |
| `deepseek` | `localization` (optional IPv4/IPv6 for regional localization) |
| `vercel_gateway` | `model` (default `nvidia/nemotron-3.5-lightning-free`), `reasoning` (default `"none"`), `enableParallelFast` (default `true`), `localization`, `fallbackModels`, `authMethod` (`"api-key"` or `"oidc"`) |
| `direct_markdown` | `timeoutMs` (1000-15000, default 4000), `allowedPorts` (optional array of integer ports 1-65535) |
| `tinyfish` | `searchBaseUrl`, `fetchBaseUrl` (optional http(s) endpoint overrides for Search and Fetch) |

### Tool Policies & Profiles

- `shaping`: `maxDescriptionChars` (default 700), `maxParamDescriptionChars` (default 220); `0` preserves upstream text.
- `toolPolicy.allow`, `toolPolicy.deny`, `toolPolicy.descriptions` (keyed by upstream tool name).
- **Firecrawl default allowlist**: exposes 10 core tools (`firecrawl_scrape`, `firecrawl_parse`, `firecrawl_map`, `firecrawl_search`, `firecrawl_crawl`, `firecrawl_check_crawl_status`, `firecrawl_developer_search`, `firecrawl_research_search_papers`, `firecrawl_gov_search`, `firecrawl_credit_usage`) for both local STDIO (`firecrawl-mcp@3.42.0`) and hosted remote MCP (`https://mcp.firecrawl.dev/v2/mcp`, Bearer auth). Set `toolPolicy.allow: ["*"]` to expose the full upstream catalog.
- **AnySearch default deny**: hides `score` (feedback tool whose upstream description asks to be called after every search).
- **Idle STDIO shutdown**: local `stdio_mcp` child processes close after 10 minutes of inactivity (`integration.idleTimeoutMs`, `0` disables) and respawn transparently on the next call.
- **Tool catalog cache**: stored inside `state.db` (`tool_catalog` WAL table, automatically migrated from legacy `tool-catalog.json`) and refreshed in the background after 12 hours (`notifications/tools/list_changed`).
- **MCP request cancellation**: client cancellations (`extra.signal`) propagate end to end through `SearchToolkit`, key rotation, REST adapters, and upstream MCP calls so cancelled long-running calls abort cleanly without penalizing healthy keys or providers.

## Key Rotation & Health Internals

Keys are tracked in SQLite (`state.db`) by truncated SHA-256 fingerprint, so reordering a pool preserves per-key history.

### Strategies

- `round_robin` (default): advances to the next healthy key after each call. Suits monthly free allowances and per-key QPS caps (Serper, Tavily, Exa).
- `sticky`: stays on one key until it fails, minimizing upstream MCP sessions/subprocesses (AnySearch).
- `drain`: always uses the first healthy key in configured order so older prepaid or resetting monthly balances are spent before top-ups (Parallel, Firecrawl).

For a primary and backup key, put the primary first and set `strategy: "drain"`. The backup is eligible when the primary cannot serve the request. The primary takes precedence again when its cooldown ends.

### Failure Classification & Backoff

| Failure | Key penalty | Key retries | Provider failover |
| --- | --- | --- | --- |
| Success | Clears strikes; restores exhausted key | - | - |
| Out of credit (`402`, Tavily `432`/`433`, or out-of-credit text such as `Insufficient balance`, `spend_cap_exceeded`, `free_allowance_exhausted`, `index_daily_limit` under statusless/400/401/403/429) | `exhausted`: benched 30m, 6h, 24h; afterwards waits behind healthy keys (`drain` retries once per window) | Up to 3 keys | Yes |
| Plan limit (`not allowed for free accounts`, `Payment method required`) | Not benched | Up to 3 keys not marked `free` | Yes |
| `401` / `403` (auth/key) | `disabled`: benched 1h, 6h, 24h | Up to 3 keys | Yes |
| Policy or safety `403` | Never benched | None | No |
| `429` / Tavily `434` (Flex Tier Capacity) | `cooldown`: benched 1m, 5m, 15m, or `Retry-After` / `X-RateLimit-Reset` | Up to 3 keys | Yes |
| `5xx` or dropped connection | Not benched | 1 more key for idempotent calls | Yes |
| Timeout | Not benched | None | Yes |
| `400` / `404` / `422`, upstream tool error, or `TargetPageError` (page status) | Not benched | None | Only `TargetPageError` (excluding 404/410; HTTP 451 geo-blocks fail over) in `fetch_auto` |

Strike counts decay after 24 hours without errors, and half-open probe leasing prevents thundering-herd retries when a benched key's cooldown expires.

### Provider Health (`recentFailure`)

Automatic-route failures update a per-capability (`search`, `images`, `fetch`) EWMA score with a 15-minute half-life so fetch hiccups never demote search. Two consecutive failures move a provider behind healthy peers until one success or a quiet half hour. `search_pool_status` reports each provider's worst active score as `recentFailure`.

## Billing & Quota Endpoints (`search-toolkit quota`)

`search-toolkit quota [provider] [--verbose] [--json]` queries providers concurrently (sequentially per provider's keys) and skips disabled providers so unresolved secret references are never sent over the network.

| Provider | Billing endpoint | Unit | Special handling |
| --- | --- | --- | --- |
| Serper | `GET /account` | `credits` | Standard |
| Tavily | `GET /usage` | `credits` | Accounts for plan + PAYGO and per-key cap; enforces >= 65s cooldown when `!force` to stay under Tavily's 10 req/10 min usage API limit |
| Firecrawl | `GET /v2/team/credit-usage` | `credits` | Checks `success !== false` |
| LinkUp | `GET /v1/credits/balance` | `USD` | Standard |
| You.com | `GET /v1/billing/account_balance` | `cents` | Converts to `displayRemaining` in `USD` while keeping raw cents; sets `preserveStatusOnPositive: true` so a positive account balance does not prematurely clear a key-specific spending cap |
| TinyFish | `GET /v1/wallet` | `USD` | `exhaustOnZero: false` and `preserveStatusOnPositive: true`: a `$0` paid wallet never benches the separate free 1,000 URLs/day Fetch tier, and a `$10` wallet does not clear `free_allowance_exhausted` |
| DeepSeek | `GET /user/balance` | `USD` / currency | Preserves per-currency fields without summing different currencies |
| Vercel AI Gateway | `GET /v1/credits` | `USD` | `exhaustOnZero: false`: a `$0` balance still allows `$0` promo tools such as `vercel_parallel_fast`. A fresh positive balance restores `exhausted` keys to healthy. Hosted DeepSeek draws `$0.75/1k` from gateway credits on the default `$0` host model; quota reads also report `token_pass` remaining/reset metadata when present. |
| Exa | `GET /team-management/credits` | `USD` | Team Management service key |
| Parallel | `GET /account/service/v1/balance` | `cents` | Account API OAuth access token. Invoice organizations are shown as invoiced. |
| Brave | Passive header tracking | requests | Shows monthly request limits separately from balances. A zero monthly limit is displayed as unlimited. |

Set `billingAccounts` on Exa and Parallel to map account labels to `file:` or `env:` references. For example, `"billingAccounts": {"workspace": "file:secrets/exa-billing.key"}`. Billing credentials are read at refresh time. Exa uses a Team Management service key. Parallel uses a current Account API OAuth access token. Account readings are kept separately from search-key health and are visible to the owner. The CLI reports each account separately.

A key balance at or below zero marks the key `exhausted` for six hours unless the provider has a separate free allowance. The status response marks readings that predate an exhaustion error as stale and reports each slot's balance in its own unit. Calling `search_pool_status` with `refreshQuota: true` triggers live reads for owner callers only.

### Keyless providers and specialist retrieval

`config.example.json` includes disabled examples for `parallel_mcp`, `you_mcp` (`you-search`, `you-extract`, `you-discover`), `tavily_keyless`, and `firecrawl_mcp` (`firecrawl_scrape`, `firecrawl_parse`). Enable the providers to use their keyless tools. Balanced web search uses anonymous routes for short queries without domain or time filters. You.com tries its paid pool first when it is eligible. Balanced fetch can try Direct Markdown, Parallel MCP, and Firecrawl MCP keyless before billed readers without exhausting the billed reader budget, and keyless 429/432 faults apply provider cooldowns honoring `Retry-After`. Text-to-image search can use Parallel MCP Fast when a language filter is absent. Tavily keyless uses the published REST access mode (`X-Tavily-Access-Mode: keyless`). Upstream free limits apply. The unified search counts both access routes to the same index as one source. Vercel Parallel Fast leaves automatic routing when the promotion ends on January 31, 2027 and remains available as a specialist tool.

Quoted English queries in `exact` mode can use Exa Auto and keep results whose returned titles or passages contain every quoted phrase. News retrieval uses Octen's article search (`octen_news_search`) when that route is selected. Parallel Search and Extract accept `asOf` for separately provisioned Lookback accounts and combine `includeDomains` + `excludeDomains` (case-sensitive path prefixes; `turbo` rejects path prefixes). You.com `/v1/extract` (`you_contents`) uses `parseEffort: lite|standard` and `crawlTimeout` 2-100s (default 30s), and `you_search` supports `knowledge` `pro` mode. TinyFish Fetch supports `includeValidators`, `ifNoneMatch`, `ifModifiedSince` (emitting a `Cache validators` text block over MCP for `markdown` when requested), `imageLinks`, and `iframeLinks`; TinyFish Search supports `page` and `pubYearMin`/`pubYearMax` (for `research_paper`). Querit Search uses camelCase `needContent`, `filters.vertical`, `highlights`, and `/v1/contents` enables `extrasMeta` by default. Doubao Custom edition accepts up to 20 `sites`, and LinkUp `fetch_auto(quality="max")` uses `mode: "pro"` with `renderJs: true`. Tavily Chinese fallback routes pass `language` (`zh-cn`/`zh-tw`), and `config.example.json` configures Exa with `agent_tools` (exposing `exa_agent_run_status`).

## HTTP Token Policies & Admin Controls

Token policies live in `SEARCH_TOOLKIT_HTTP_TOKENS` or `SEARCH_TOOLKIT_HTTP_TOKENS_FILE` as JSON objects with SHA-256 hex `hash`:

```json
[
  { "hash": "<owner-sha256-hex>", "role": "owner" },
  {
    "hash": "<shared-sha256-hex>",
    "role": "client",
    "profile": "lean",
    "tools": ["search_auto", "search_images", "fetch_auto", "provider_tools", "provider_call", "grok_x_search"],
    "allowedToolArguments": { "grok_*": { "depth": ["fast", "deep"] } },
    "requestsPerMinute": 30,
    "maxSessions": 16
  }
]
```

- Prefer explicit `role: "owner" | "client"` (legacy tokens omitting `role` are treated as owner only when `tools`, `allowedArgumentValues`, `allowedToolArguments`, `requestsPerMinute`, and `maxSessions` are all unset).
- Prefer `allowedToolArguments` (keyed by exact tool name or `"prefix_*"` glob) over global `allowedArgumentValues` so restricting `grok_*` `depth` does not block unrelated tools such as `linkup_linkup_search` (`depth: "standard"`).
- `POST /admin/reload` and `POST /admin/shutdown` are enabled only when listening on loopback (`127.0.0.1`, `::1`, `localhost`) and `SEARCH_TOOLKIT_HTTP_ALLOWED_HOSTS` is unset or contains only loopback hosts, and require an owner token. When `SEARCH_TOOLKIT_HTTP_TOKENS_FILE` is used (without `SEARCH_TOOLKIT_HTTP_TOKENS` overriding it), `POST /admin/reload` atomically reloads token policies alongside `providers.json`, keeping the previous token policies and toolkit intact if the token file is unreadable or invalid.
- Reload requests that arrive during an active reload share one follow-up reload that rereads the files. An HTTP client disconnect cancels its in-flight MCP request and propagates cancellation to upstream work.
- Set `SEARCH_TOOLKIT_HTTP_TRUST_PROXY` (`0`/`false`/`off`, `true`, hop count `1`-`16`, `loopback`/`linklocal`/`uniquelocal`, or comma-separated IP/CIDR list) when deployed behind a reverse proxy such as Caddy or nginx so per-IP authentication failure rate limiting tracks the real caller IP rather than the proxy address. Default is disabled.

## Historical Provider Notes

- **AnySearch (live checks, Aug 2026)**: strong English official docs, detailed `security.vuln`, useful finance quotes, accurate React `code.doc`, isolated `batch_search` error handling; noisy Chinese general results, weak `academic.search`, and slow repo-constrained `code.snippet`. Free plan advertised 1,000 req/day and 20 QPS; terms permit service logs with truncated query content.
- **Octen (live check, Nov 2026)**: some gift-credit keys intermittently answered `403 Payment method required` on `octen_extract` while succeeding on other calls; leave tier unset or mark paid keys explicitly so plan-limit retry handles it cleanly.
- **Grok via `grok2api` Console**: Console gateway drops `allowedDomains` / `allowedXHandles` API fields, so the adapter appends filter hints into the prompt text; concurrency `429` retries once after 3 seconds.
