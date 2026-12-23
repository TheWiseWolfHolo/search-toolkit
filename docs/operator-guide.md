# Operator Guide

## Configuration and credentials

Set `--config` or `SEARCH_TOOLKIT_CONFIG` to the private JSON file. Windows defaults to `%USERPROFILE%/.config/search-toolkit/providers.json`. On Unix the file is `search-toolkit/providers.json` under `XDG_CONFIG_HOME` or `~/.config`. A relative `statePath` resolves from the configuration directory. Protect this database as it may contain cached public-page content, query results and billing records.

Use `env:NAME`, `file:/absolute/path`, or `hushkey:SECRET_NAME` entries in `providers.<name>.keys` and `billingAccounts`. Annotate an entry with `{ key, tier?, label?, account?, allowTools?, denyTools? }` when needed. Keys sharing `account` deduplicate account-scoped balance reads, share passive balance/allowance updates, and skip exhausted sibling slots without conflating key-specific auth errors. Disabled providers skip secret resolution. `migrate-config` preserves references and hoists legacy `monid.options.hushkeyCli` into top-level `secrets.hushkeyCli`.

### Universal HushKey and Monid

Any provider key or `billingAccounts` entry may reference `hushkey:<SECRET_NAME>`. Configure top-level `secrets.hushkeyCli` (or `SEARCH_TOOLKIT_HUSHKEY_CLI`) to the absolute path of HushKey's installed MCP `cli.js`, and optionally set `secrets.hushkeyMode` (`"auto"` default: use launcher-injected env when present, else batch-resolve via one HushKey MCP bridge call at startup/reload; `"mcp"`: always batch-resolve via HushKey MCP; `"env"`: launcher env only) and `secrets.hushkeyTimeoutMs`. Resolved values live only in process memory (identical to `env:`/`file:`), are registered with `redact()`, and use value-based fingerprints so replacing a revoked key in HushKey and calling `/admin/reload` starts fresh.

For Monid, use the reserved provider and adapter name `monid`.

```json
{
  "secrets": {
    "hushkeyCli": "C:/path/to/hushkey/dist/src/cli.js",
    "hushkeyMode": "auto"
  },
  "providers": {
    "keenable": {
      "enabled": true,
      "auto": ["search", "fetch"],
      "defaultTier": "free",
      "keys": [
        { "key": "hushkey:KEENABLE_API_KEY_1", "account": "org-1", "label": "org-1" }
      ],
      "integration": { "kind": "rest", "adapter": "keenable" }
    },
    "monid": {
      "enabled": true,
      "strategy": "drain",
      "auto": ["search", "fetch"],
      "keys": [
        { "key": "hushkey:MONID_API_KEY_PRIMARY", "label": "primary" },
        { "key": "hushkey:MONID_API_KEY_BACKUP", "label": "backup" }
      ],
      "integration": { "kind": "rest", "adapter": "monid" }
    }
  }
}
```

- At startup or `/admin/reload`, Search Toolkit resolves all enabled `hushkey:` references in one batched HushKey MCP `list_secrets` + `run_with_secrets` call through a short-lived private local IPC bridge (`\\.\pipe\...` on Windows, `0700`-scoped Unix socket on POSIX), adding zero per-request HushKey overhead.
- For Linux services using `hushkey run` or systemd injection, set `"secrets": { "hushkeyMode": "env" }` (or use `env:` / `file:` references) and omit `hushkeyCli`. Legacy `monid.options.hushkeyCli` remains accepted as a fallback. Monid rejects inline keys and custom API origins.
- The first healthy, authorized slot wins. A confirmed key rejection before acceptance can move the request to the backup. Recovery restores primary priority. Never switch workspaces to evade rate, budget or access restrictions.
- Only `monid_tinyfish_search` and `monid_tinyfish_fetch` can run automatically. Set `auto: []` to keep all six tools manual. `monid_keenable_search` and `monid_keenable_fetch` require an active zero-price promotion. `monid_youtube_search` and `monid_x_search` use SFT. REST policy entries use complete tool names. An HTTP client with a tool allowlist also needs the specific Monid tool listed, even when called through unified retrieval.
- `search-toolkit tools --provider monid` shows available operations. `search-toolkit quota monid` reads the live wallet subject to quota caching. A zero wallet allows verified free calls. The reported available balance already accounts for held funds. Operator probes require a single explicit slot and `--tool monid_tinyfish_search`. They consume quota.

#### Run safety

The adapter checks the current authenticated offer, route, input fields and pricing with [Inspect](https://monid.ai/docs/api-reference/inspect/get-full-endpoint-details.md). It submits one [Run](https://monid.ai/docs/api-reference/runs/start-an-endpoint-run.md) with a random tag, idempotency key and `maxCost: 0`. This platform cap covers the estimate. The adapter separately verifies the zero-price contract and the reported charge. A completed run still needs a successful downstream status and usable output. No generic paid endpoint or automatic switch to the regular offer is exposed.

The private SQLite `monid_runs` table stores an operation ID, key fingerprint, keyed request digest, tool, state, optional run ID, reported microdollars and timestamps. Settled rows are pruned on later submissions after seven days. `monid_limits` records rate-limit windows separately from key health. Treat `SUBMITTING` after an interruption, `UNKNOWN`, and an unfinished run as unresolved. Reconcile with the original workspace using the run ID or `search-<operation>` tag. Never recreate the job under a new key. Cancellation stops waiting locally. The adapter can request a remote stop after checking identity and `stoppable`. Only the upstream terminal state confirms the result.

### Provider Options

The server warns about unrecognized `options` keys.

| Adapter | Supported `options` |
| --- | --- |
| `grok` | `model`, `multiAgentModel`, `reasoningEffort`, `systemPrompt`, `customUrl`, `store` (optional response-storage override) |
| `deepseek` | `localization` (optional IPv4/IPv6 for regional localization) |
| `vercel_gateway` | `model` (default `nvidia/nemotron-3.5-lightning-free`), `reasoning` (default `"none"`), `enableParallelFast` (default `true`), `localization`, `fallbackModels`, `authMethod` (`"api-key"` or `"oidc"`) |
| `direct_markdown` | `timeoutMs` (1000-15000, default 4000), `allowedPorts` (optional array of integer ports 1-65535) |
| `serper` | `scrapeBaseUrl` (optional http(s) endpoint override for `serper_scrape`) |
| `tinyfish` | `searchBaseUrl`, `fetchBaseUrl` (optional http(s) endpoint overrides for Search and Fetch) |
| `monid` | `hushkeyCli` (legacy fallback for top-level `secrets.hushkeyCli`, absolute path to HushKey MCP `cli.js`) |

### Tool Policies & Profiles

Use `auto` to opt into search, images or fetch. `toolPolicy.allow`, `toolPolicy.deny` and `toolPolicy.descriptions` are keyed by upstream tool name. An explicit denial takes precedence. `paidTools` requires a paid slot. The default Firecrawl list limits retrieval and management tools. AnySearch hides the feedback tool `score` unless explicitly allowed. Review the upstream catalog before granting `*`.

`full` lists all enabled provider tools. `curated` and `lean` expose `provider_tools` for schemas and `provider_call` for individual calls. `curated` also lists selected specialists directly. Tool profiles change visibility, so use token and provider policies to enforce access. `shaping.maxDescriptionChars` and `shaping.maxParamDescriptionChars` default to 700 and 220. Use 0 for untrimmed descriptions.

Upstream catalogs are cached in SQLite and refreshed in the background after 12 hours. Idle STDIO children close after 10 minutes. Set `integration.idleTimeoutMs` to 0 to disable idle shutdown.

## Routing and monthly allowances

The [routing reference](../skills/search-toolkit/references/provider-routing.md) lists candidate order by task. Explicit `mode`, `quality` and `crossCheck` take precedence over inference and preset defaults. Per-token `routingPreset` chooses the preset without inheriting operator overrides.

| Preset | Default search / fetch | Keyless policy | Parallel work |
| --- | --- | --- | --- |
| `economy` | balanced / balanced | Prefer eligible anonymous routes | None by default |
| `balanced` | balanced / balanced | Standard eligibility | None by default |
| `quality` | max / balanced | Fallback | Hedge eligible search after 2.5 s and fetch after 4.5 s |
| `thorough` | max / max | Fallback | Same hedge settings and automatic cross-check outside context |

Override `defaultSearchQuality`, `defaultFetchQuality`, `autoCrossCheck`, `searchHedgeMs` and `fetchHedgeMs` inside `routing`. A zero hedge delay disables that hedge. Monid is excluded from concurrent attempts. Local cancellation cannot guarantee an upstream refund.

Outside economy mode, only designated healthy peers can move up. Brave qualifies for ordinary non-Chinese general queries without filters. Tavily qualifies for news and code without domain filters. Firecrawl qualifies for selected balanced reads after Direct Markdown. Images keep their own routing. A promotion is marked `selection: "renewable-allowance"`.

Set `routing.refreshAllowances` to `true` to refresh the relevant Tavily or Firecrawl plan asynchronously on a relevant automatic cache miss. Retrieval uses existing readings without waiting. The target is at most one refresh per eligible slot every 12 hours. Concurrent processes can start reads before the first snapshot is persisted. With refresh disabled, use `quota tavily` or `quota firecrawl` for operator-initiated observations.

- The next eligible healthy key needs a positive included balance and capacity observed within 24 hours. Stale, expired or missing observations do not qualify. Brave provides monthly headers. Tavily and Firecrawl supply observed plan credits through quota refreshes.
- A remaining fraction of at least one half qualifies throughout the period. With a smaller fraction, a known renewal within five days, at least five units and a fraction above `daysRemaining / 30` are required. Shared accounts can report the same allowance through several keys. Never sum their readings.
- The router does not use top-up balances, PAYGO headroom or limited-time price promotions as recurring credits. The preset controls preference and concurrency. It does not impose a universal spending cap.

## Key rotation and health

SQLite tracks per-key fingerprints across reorderings and shares the rotation cursor across clients. `round_robin` cycles through eligible slots. `sticky` reuses the active slot until unavailable. `drain` prefers the first healthy slot and allows a recovery probe after cooldown. Monid requires `drain`. A per-key lease limits concurrent recovery probes. Key-only rate limits can use `Retry-After` or reset headers.

| Failure | Standard handling outside Monid |
| --- | --- |
| Credential rejection | Temporary disablement for 1 h, 6 h, then 24 h |
| Key-level rate limit | Cooldown for 1, 5, then 15 minutes or the provider's reset window |
| Key exhaustion | A 30-minute, 6-hour or 24-hour penalty. Recovered exhausted keys wait behind healthy alternatives except under `drain`. |
| Shared rate limit, including Tavily 434 | Leave key health unchanged. An eligible idempotent operation may move to another provider. |
| Spending cap, shared budget, Tavily 433 or ambiguous 432 | Stop the chain. Only a clear key-specific 432 can rotate. |
| Target 401, 403, 404, 410, 429, 451 or an access challenge | Stop reading the URL. Do not penalize credentials. |
| Invalid request or caller cancellation | No new dispatch. A cancelled request may already have reached the provider. |

A normal pool call can use up to three slots for key faults, subject to tool and tier rules. A transient connection failure on an idempotent call can try one additional key. Failure and latency history is tracked separately for search, images and fetch. Recent failures decay with a 15-minute half-life. Persistently slow providers move behind healthy alternatives.

## Billing and quota

`search-toolkit quota [provider] [--verbose] [--force] [--json]` reads enabled providers. `--force` bypasses local freshness limits and may consume upstream rate limits. `search_pool_status` with `refreshQuota: true` is owner-only. Unknown balances stay unknown. Some credentials have a free operation or a spending cap independent of their wallet.

| Provider | Billing endpoint | Unit | Special handling |
| --- | --- | --- | --- |
| Keenable | `GET /v1/billing` + passive response `usage.balance` | USD | Free organizations receive $400/month renewable allowance; passive balance/allowance updates propagate within matching `account`. |
| Serper | `GET /account` | `credits` | Standard |
| Monid | `GET /v1/wallet/balance` | USD | Available and held balances are separate. Zero does not disable free routes. |
| Tavily | `GET /usage` | credits | Plan, key and PAYGO constraints. Avoid repeated refreshes across keys sharing an account. |
| Firecrawl | `GET /v2/team/credit-usage` | credits | Team balance and billing period. |
| LinkUp | `GET /v1/credits/balance` | USD | Shared account balance. |
| You.com | `GET /v1/billing/account_balance` | cents | Display in USD. A positive balance cannot clear a key-specific spending cap. |
| TinyFish | `GET /v1/wallet` | USD | Free limits can differ from the wallet. |
| DeepSeek | `GET /user/balance` | per currency | Keep currencies separate. |
| Vercel AI Gateway | `GET /v1/credits` | USD | A zero balance may still permit eligible zero-price operations. |
| Exa | `GET /team-management/credits` | `USD` | Team Management service key |
| Parallel | `GET /account/service/v1/balance` | `cents` | Account API OAuth access token. Invoice organizations are shown as invoiced. |
| Brave | Passive header tracking | requests | Shows monthly request limits separately from balances. A zero monthly limit is displayed as unlimited. |

Set `billingAccounts` on Exa and Parallel to map account labels to `file:` or `env:` references. For example, `"billingAccounts": {"workspace": "file:secrets/exa-billing.key"}`. Billing credentials are read at refresh time. Exa uses a Team Management service key. Parallel uses a current Account API OAuth access token. Account readings are kept separately from search-key health and are visible to the owner. The CLI reports each account separately.

## HTTP Token Policies & Admin Controls

Store JSON policies in `SEARCH_TOOLKIT_HTTP_TOKENS_FILE` or `SEARCH_TOOLKIT_HTTP_TOKENS`. The inline setting takes precedence. Each `hash` is a SHA-256 hex digest of the client's bearer token.

```json
[
  { "hash": "<owner-sha256-hex>", "role": "owner" },
  {
    "hash": "<shared-sha256-hex>",
    "role": "client",
    "profile": "lean",
    "tools": ["search_auto", "search_images", "fetch_auto", "provider_tools", "provider_call", "monid_tinyfish_search", "monid_tinyfish_fetch"],
    "allowedToolArguments": { "search_auto": { "quality": ["balanced"] } },
    "requestsPerMinute": 30,
    "maxSessions": 16
  }
]
```

Use an explicit `owner` or `client` role. For shared clients, list permitted tools, set `requestsPerMinute` and `maxSessions`, and constrain arguments via `allowedToolArguments`. Rules accept exact names and prefix globs. A provider gateway call requires permission for both the gateway and its target. HTTP clients without owner privileges cannot run rotation probes, request a live quota refresh or call credit-usage tools.

Owner-only `POST /admin/reload` and `POST /admin/shutdown` require a loopback listener and loopback-only allowed hosts. A file-based reload checks token policies and provider configuration together. Invalid files leave the active instance intact. An additional reload during an active swap schedules one follow-up read. A disconnect signals cancellation to the active call.

For a trusted reverse proxy set `SEARCH_TOOLKIT_HTTP_TRUST_PROXY` to the actual proxy address, network or trusted hop count. Use HTTPS for remote access. Keep tokens, provider keys and all state files on their designated hosts.
