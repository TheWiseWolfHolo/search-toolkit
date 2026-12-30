# Operator Guide

## Configuration and credentials

Set `--config` or `SEARCH_TOOLKIT_CONFIG` to the private JSON file. Windows defaults to `%USERPROFILE%/.config/search-toolkit/providers.json`. On Unix the file is `search-toolkit/providers.json` under `XDG_CONFIG_HOME` or `~/.config`. A relative `statePath` resolves from the configuration directory. Protect this SQLite database because it may contain cached public-page content, pagination cursors, query results and billing records.

Use `env:NAME`, `file:/path/to/secret` (absolute, `~/...`, or relative to the config directory), or `hushkey:SECRET_NAME` entries in `providers.<name>.keys` and `billingAccounts`. Annotate a key entry with `{ key, tier?, renewable?, label?, account?, allowTools?, denyTools? }` when needed. Keys sharing `account` deduplicate account-scoped balance reads, share passive balance/allowance updates, and propagate account exhaustion/cooldowns atomically without conflating key-specific auth errors. Disabled providers skip secret resolution. `migrate-config` preserves references and hoists legacy `monid.options.hushkeyCli` into top-level `secrets.hushkeyCli`.

### Universal HushKey and Monid

Any provider key or `billingAccounts` entry may reference `hushkey:<SECRET_NAME>`. Search Toolkit supports two local HushKey transports:

1. **Shared local HTTP MCP transport** (preferred when running a shared HushKey daemon or McpHub route): set `secrets.hushkeyUrl` (or `SEARCH_TOOLKIT_HUSHKEY_URL`) to a loopback `http(s)` URL (`127.0.0.1`, `localhost`, or `[::1]` only; no inline credentials, query string or fragment) and `secrets.hushkeyTokenFile` (or `SEARCH_TOOLKIT_HUSHKEY_TOKEN_FILE`) to an absolute path (or `~/...`) containing the single-line UTF-8 Bearer token.
2. **Local STDIO CLI transport**: set `secrets.hushkeyCli` (or `SEARCH_TOOLKIT_HUSHKEY_CLI`) to the absolute path of HushKey's installed MCP `cli.js`.

Transport selection and options:

- **`hushkeyUrl` takes precedence over `hushkeyCli`.** Set `secrets.hushkeyFallback: "stdio"` (default `"none"`) to fall back to `hushkeyCli` when the HTTP endpoint refuses connections (`ECONNREFUSED`) before connecting.
- **`secrets.hushkeyMode`** (or `SEARCH_TOOLKIT_HUSHKEY_MODE`): `"auto"` (default: use launcher-injected env vars when present, else resolve via HushKey MCP), `"mcp"` (always resolve via HushKey MCP), or `"env"` (launcher env only, no MCP bridge).
- **`secrets.hushkeyTimeoutMs`**: integer `1000..120000`, default `90000` ms.
- **Lazy hydration and cooldown**: `hushkey:` references resolve on first use of a provider (deduplicated via Singleflight, up to 256 secrets per bridge batch) over a short-lived authenticated local IPC pipe/socket (`\\.\pipe\...` on Windows, `0700`-scoped Unix socket on POSIX). Resolved values live only in process memory, are registered with `redact()`, and use value-based fingerprints so rotating a key and reloading starts fresh. On transient failures (`vault_locked`, `auth_failed`, `transport_unreachable`, `approval_denied`, `secret_missing`), the coordinator enters a 45-second negative cooldown and raises `SecretUnavailableError` so automatic routing fails over to healthy peers without tainting persistent EWMA health.

For Monid, use the reserved provider and adapter name `monid`.

```json
{
  "secrets": {
    "hushkeyUrl": "http://127.0.0.1:18474/mcp",
    "hushkeyTokenFile": "D:/ProgramData/SearchToolkit/hushkey-token.txt",
    "hushkeyCli": "C:/path/to/hushkey/dist/src/cli.js",
    "hushkeyFallback": "stdio",
    "hushkeyMode": "auto",
    "hushkeyTimeoutMs": 90000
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

- For Linux services using `hushkey run` or systemd injection, set `"secrets": { "hushkeyMode": "env" }` (or use `env:` / `file:` references) and omit `hushkeyUrl`/`hushkeyCli`. Legacy `monid.options.hushkeyCli` remains accepted as a lowest-priority fallback. Monid rejects inline plaintext keys and custom API origins.
- The first healthy, authorized slot wins. A confirmed pre-acceptance key rejection can move the request to the backup; recovery restores primary priority. Never switch workspaces to evade rate, budget or access restrictions.
- Only `monid_tinyfish_search` and `monid_tinyfish_fetch` can run automatically. Set `auto: []` to keep all six tools manual. `monid_keenable_search` and `monid_keenable_fetch` require an active zero-price promotion. `monid_youtube_search` and `monid_x_search` use SFT. An HTTP client with a tool allowlist must explicitly list each Monid tool even for unified retrieval.
- `search-toolkit tools --provider monid` lists available operations. `search-toolkit quota monid` reads the live wallet. A zero wallet still allows verified free calls. Operator probes require an explicit `--slot` and `--tool monid_tinyfish_search`.

#### Run safety

The adapter verifies the authenticated offer, route, input fields and zero-price contract with [Inspect](https://monid.ai/docs/api-reference/inspect/get-full-endpoint-details.md), then submits one [Run](https://monid.ai/docs/api-reference/runs/start-an-endpoint-run.md) with a random tag, idempotency key and `maxCost: 0`. Reported cost and downstream status are verified separately.

The private SQLite `monid_runs` table stores operation ID, key fingerprint, request digest, tool, state, optional run ID, reported microdollars and timestamps; settled rows are pruned after seven days. `monid_limits` tracks rate-limit windows separately from key health. Treat `SUBMITTING` after an interruption, `UNKNOWN`, or unfinished runs as unresolved and reconcile them with `search-toolkit monid reconcile` under the original workspace. Never resubmit an ambiguous run under another key or provider.

### Environment Variables and Override Precedence

All runtime environment variables override `providers.json` consistently (`CLI flag / HTTP token > environment variable > providers.json > default`):

| Variable | Precedence & Default | Notes |
| --- | --- | --- |
| `SEARCH_TOOLKIT_CONFIG` | `--config` > env > OS default | Path to `providers.json` |
| `SEARCH_TOOLKIT_PROFILE` | `--profile` / token `profile` > env > `profile` > `full` | `full`, `curated`, or `lean` |
| `SEARCH_TOOLKIT_ROUTING_PRESET` | token `routingPreset` > env > `routing.preset` > `balanced` | `economy`, `balanced`, `quality`, `thorough` |
| `SEARCH_TOOLKIT_CACHE` | `--no-cache` / `noCache: true` > `env=off` > `cache.enabled` > `true` | Set `off` to disable local cache |
| `SEARCH_TOOLKIT_HUSHKEY_URL` | env > `secrets.hushkeyUrl` | Loopback `http(s)` URL; wins over `hushkeyCli` |
| `SEARCH_TOOLKIT_HUSHKEY_TOKEN_FILE` | env > `secrets.hushkeyTokenFile` | Absolute or `~/...` path to Bearer token file |
| `SEARCH_TOOLKIT_HUSHKEY_CLI` | env > `secrets.hushkeyCli` > `monid.options.hushkeyCli` | Absolute path to HushKey MCP `cli.js` |
| `SEARCH_TOOLKIT_HUSHKEY_MODE` | env > `secrets.hushkeyMode` > `auto` | `auto`, `mcp`, or `env` |
| `SEARCH_TOOLKIT_LOG_LEVEL` | env > `info` (`silent` under tests) | `silent`, `error`, `warn`, `info`, `debug` |
| `SEARCH_TOOLKIT_HTTP_HOST` | env > `127.0.0.1` | HTTP listener bind address |
| `SEARCH_TOOLKIT_HTTP_PORT` | env > `18473` | Integer `1..65535` |
| `SEARCH_TOOLKIT_HTTP_TOKENS` | env only (mutually exclusive with `TOKENS_FILE`) | Inline JSON array of token policies |
| `SEARCH_TOOLKIT_HTTP_TOKENS_FILE` | env only (mutually exclusive with `TOKENS`) | UTF-8 JSON policy file (hot-reloaded on `SIGHUP` / `/admin/reload`) |
| `SEARCH_TOOLKIT_HTTP_ALLOWED_HOSTS` | env > loopback when listening on loopback | Comma-separated Host allowlist |
| `SEARCH_TOOLKIT_HTTP_ALLOWED_ORIGINS` | env > empty | Comma-separated CORS/Origin allowlist |
| `SEARCH_TOOLKIT_HTTP_STATELESS` | env > `false` | `1\|true\|yes` for stateless per-request Streamable HTTP |
| `SEARCH_TOOLKIT_HTTP_TRUST_PROXY` | env > disabled | `0\|false\|off`, hop count `1..16`, `loopback`/`linklocal`/`uniquelocal`, or IP/CIDR list; bare `true` is rejected |
| `SEARCH_TOOLKIT_HTTP_SESSION_TTL_MS` | env > `1800000` | Stateful idle session TTL (`1000..86400000`) |
| `SEARCH_TOOLKIT_HTTP_MAX_SESSIONS` | env > `256` | Global max stateful sessions (`1..10000`) |
| `SEARCH_TOOLKIT_HTTP_MAX_CONCURRENT_CALLS` | env > `64` | Global max concurrent tool calls (`1..10000`) |
| `SEARCH_TOOLKIT_HTTP_KEEPALIVE_TIMEOUT_MS` | env > `130000` | Keep-alive timeout (`1000..600000`) |
| `SEARCH_TOOLKIT_HTTP_HEADERS_TIMEOUT_MS` | env > `max(keepAlive + 5000, 135000)` | Must exceed keep-alive timeout (`2000..605000`) |
| `SEARCH_TOOLKIT_HTTP_REQUEST_TIMEOUT_MS` | env > `360000` | Per-request HTTP/MCP hard deadline (`1000..3600000`) |
| `SEARCH_TOOLKIT_HTTP_SHUTDOWN_GRACE_MS` | env > `10000` | Graceful shutdown drain period (`0..60000`) |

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

Use `auto` to opt into `search`, `images` or `fetch`. `toolPolicy.allow`, `toolPolicy.deny` and `toolPolicy.descriptions` are keyed by upstream tool name. An explicit denial takes precedence. `paidTools` requires an explicitly paid slot. The default Firecrawl list limits retrieval and management tools. AnySearch hides the feedback tool `score` unless explicitly allowed. Review the upstream catalog before granting `*`.

`full` lists all enabled provider tools and hides `provider_tools`/`provider_call`. `curated` exposes unified tools, diagnostics, the gateway, and up to 16 non-overlapping specialist tools. `lean` exposes seven tools before token restrictions. Tool profiles control visibility, not authorization — enforce access via token and provider policies. `shaping.maxDescriptionChars` and `shaping.maxParamDescriptionChars` default to `700` and `220` (`0` disables trimming).

Upstream catalogs are cached in SQLite and refreshed in the background after 12 hours (`daemon` lifecycle only). Idle STDIO children close after 10 minutes (`integration.idleTimeoutMs: 0` disables idle shutdown).

## Cache

Configure local result caching under top-level `cache`:

| Field | Range | Default | Behavior |
| --- | --- | --- | --- |
| `cache.enabled` | boolean | `true` | Toggle SQLite result caching (`SEARCH_TOOLKIT_CACHE=off` or `--no-cache` overrides) |
| `cache.searchTtlSeconds` | `0..86400` | `900` (15 m) | Freshness TTL for general/vertical `search_auto` and `search_images` (`0` disables) |
| `cache.newsTtlSeconds` | `0..86400` | `300` (5 m) | Freshness TTL for `mode: "current"` news searches |
| `cache.fetchTtlSeconds` | `0..86400` | `1800` (30 m) | Freshness TTL for `fetch_auto` pages |
| `cache.maxEntries` | `0..100000` | `500` | LRU entry cap (`0` disables count cap) |
| `cache.maxTotalBytes` | `0..1073741824` | `33554432` (32 MiB) | Stored byte budget (`0` disables byte cap) |

- Entries are stored in SQLite table `result_cache_v2` (with read-only backward compatibility for legacy `result_cache`).
- Payloads larger than 8 KiB are compressed outside SQLite transactions with Brotli (`br`, default) or raw Deflate (`deflate`), bounded by a 4 MiB decompression limit. Corrupt or oversized entries are deleted automatically on read.
- LRU access timestamps are batched in memory and flushed periodically; evictions run in bounded batches.
- **Stale-if-error**: entries remain eligible past `fresh_until` until `stale_until` (default `max(ttl * 4, 1 hour)`). When every attempted upstream route fails transiently (timeout, 5xx, rate limit, or non-terminal target error), Search Toolkit serves the stale cached copy marked `stale`. Stale fallback is never used for `mode: "current"` news, terminal page blocks (401/403/404/410/429/451/challenges), caller aborts, `SecretUnavailableError`, or `noCache: true`.

## Routing and monthly allowances

The [routing reference](../skills/search-toolkit/references/provider-routing.md) lists candidate order by task. Explicit `mode`, `quality` and `crossCheck` take precedence over inference and preset defaults. Per-token `routingPreset` (or an env preset differing from `routing.preset`) chooses that preset cleanly without inheriting operator-level `routing` overrides.

| Preset | Default search / fetch | Keyless policy | Allowance policy | Parallel work |
| --- | --- | --- | --- | --- |
| `economy` | balanced / balanced | Prefer eligible anonymous routes | `aggressive` (free-tier only) | None by default |
| `balanced` | balanced / balanced | Standard eligibility | `balanced` | None by default |
| `quality` | max / balanced | Fallback | `balanced` | Hedge eligible search after 2.5 s and fetch after 4.5 s |
| `thorough` | max / max | Fallback | `balanced` | Same hedge settings and automatic cross-check outside `context` |

Override `defaultSearchQuality`, `defaultFetchQuality`, `autoCrossCheck`, `searchHedgeMs`, `fetchHedgeMs`, `refreshAllowances` and `allowancePolicy` (`"off" | "balanced" | "aggressive"`) inside `routing`. A zero hedge delay disables hedging. Monid is excluded from concurrent attempts. Local cancellation cannot guarantee an upstream refund.

Allowance promotion rules (`prioritizeRenewable`):

- Promotion operates only across **consecutive same-tier peers** sharing a `tierGroup` (starting at index 0, or index 1 after `direct_markdown_fetch`).
- A peer moves ahead of the current leader only when it has both higher allowance weight **and** a remaining fraction at least **15 percentage points (`>= 0.15`)** above the leader's remaining fraction.
- Promotion is **disabled at `quality: "max"`** (max-quality candidates are not marked as balanced peers) and for image searches.
- Under `economy` (`allowancePolicy: "aggressive"`), only slots with effective tier `"free"` and remaining fraction `> 10%` qualify; when keyless candidates are prepended in `economy`, paid-peer flags are cleared so keyless stays ahead.
- Under `balanced`, a remaining fraction `>= 50%` qualifies throughout the cycle; below 50%, end-of-cycle promotion requires renewal within 5 days, fraction above `daysRemaining / 30`, and minimum remaining balance (`>= 5` credits/requests, `>= $0.05` USD, or `>= ¥0.35` CNY).
- Set `keyMeta[slot].renewable: false` to opt a prepaid slot out of allowance promotion (and avoid daily recovery probes on spent prepaid keys under `drain`).
- Set `routing.refreshAllowances: true` to refresh eligible Keenable, Tavily or Firecrawl plans asynchronously on automatic cache misses (daemon lifecycle only; at most once per 12 hours per slot; readings expire after 24 hours). Brave supplies monthly headers passively. Top-up balances, PAYGO headroom and temporary promotions are never treated as recurring allowances.

## Key rotation, health, and failure handling

SQLite tracks per-key fingerprints across reorderings and shares rotation cursors across processes. `round_robin` cycles through eligible slots, `sticky` stays on the active slot until unavailable, and `drain` prefers the first healthy slot. Monid requires `drain`.

- **Single-canary recovery probe lease**: when a benched key's cooldown expires, a 30-second half-open lease (`probe_until`) allows only one caller to probe the recovering slot at a time so concurrent traffic cannot stampede it.
- **Single-transaction account exhaustion propagation**: when `account_exhausted` or an account-scoped `402`/`429` occurs, the triggering slot and all sibling slots sharing the same `account` are updated in one atomic SQLite transaction without inflating sibling request/failure counts. Per-vertical limits carrying `benchScope: "none"` (such as Firecrawl `INDEX_DAILY_LIMIT`) leave key and account health untouched.
- **Hedge-loss demotion**: when a speculative backup beats a slow primary in hedged routing or `crossCheck`, the losing primary records censored latency and hedge losses (`hedge_losses`) so persistently slow providers move behind faster healthy peers.
- **Local validation vs adapter contract drift**: local argument validation (`InvalidRequestError`, 422) stops immediately without retrying keys or failing over providers. Upstream contract rejection (`ProviderRejectedError` / `adapter_contract`, such as a deprecated wire parameter) never retries keys on the same provider, fails over **once** to another provider on idempotent routes, and temporarily demotes the offending tool; a second `adapter_contract` stops.

| Failure | Standard handling outside Monid |
| --- | --- |
| Credential rejection (`401`/`403`) | Temporary disablement for 1 h, 6 h, then 24 h (strikes decay after 24 h quiet) |
| Key-level rate limit (`429`) | Cooldown for 1, 5, then 15 minutes or provider `Retry-After`/`X-RateLimit-Reset` (clamped 5 s–6 h) |
| Key exhaustion (`402` / out-of-credit) | 30 m, 6 h, then 24 h penalty; recovered exhausted keys wait behind healthy peers except under `drain` |
| Shared rate limit (`434` / workspace `429`) | Account-scoped cooldown or unchanged key health; eligible idempotent calls may fail over to another provider |
| Spending cap / `account_exhausted` (`433` / ambiguous `432`) | Atomically benches the slot and same-`account` siblings; allows failover to another account or provider |
| Target `401`, `403`, `404`, `410`, `429`, `451`, `cf-mitigated`, `Content-Signal` | Terminal page error: stop reading the URL immediately without penalizing keys |
| Local `InvalidRequestError` (`422`) or caller abort | Stop immediately; no key retry or provider failover |
| Upstream `ProviderRejectedError` (`adapter_contract`) | Zero key retries on this provider; at most one cross-provider failover on idempotent routes |

A normal pool call tries up to three slots for key faults, subject to tool and tier rules. A transient connection/5xx failure on an idempotent call can try one additional key. Failure scores (15-minute half-life) and latency EWMA (30-minute window) are tracked separately per capability (`search`, `images`, `fetch`).

## Billing and quota

`search-toolkit quota [provider] [--slot n] [--verbose] [--force] [--json]` reads enabled providers. `--force` bypasses local freshness limits and may consume upstream rate limits. `search_pool_status` with `refreshQuota: true` is owner-only. Unknown balances stay unknown.

| Provider | Billing endpoint | Unit | Special handling |
| --- | --- | --- | --- |
| Keenable | `GET /v1/billing` + passive response `usage.balance` | USD | Free organizations receive $400/month renewable allowance; passive balance/allowance updates propagate within matching `account`. |
| Serper | `GET /account` | `credits` | Standard |
| Monid | `GET /v1/wallet/balance` | USD | Available and held balances are separate. Zero does not disable free routes. |
| Tavily | `GET /usage` | credits | Plan, key and PAYGO constraints. Deduplicates refreshes across keys sharing an account. |
| Firecrawl | `GET /v2/team/credit-usage` | credits | Team balance and billing period. |
| LinkUp | `GET /v1/credits/balance` | USD | Shared account balance. |
| You.com | `GET /v1/billing/account_balance` | cents | Display in USD. A positive balance cannot clear a key-specific spending cap. |
| TinyFish | `GET /v1/wallet` | USD | Free limits can differ from the wallet. |
| DeepSeek | `GET /user/balance` | per currency | Keep currencies separate. |
| Vercel AI Gateway | `GET /v1/credits` | USD | A zero balance may still permit eligible zero-price operations. |
| Exa | `GET /team-management/credits` | `USD` | Team Management service key |
| Parallel | `GET /account/service/v1/balance` | `cents` | Account API OAuth access token. Invoice organizations are shown as invoiced. |
| Brave | Passive header tracking | requests | Shows monthly request limits separately from balances. A zero monthly limit is displayed as unlimited. |

Set `billingAccounts` on Exa and Parallel to map account labels to `env:`, `file:` (absolute, `~/...`, or relative to the config directory), or `hushkey:` references (for example `"billingAccounts": { "workspace": "file:secrets/exa-billing.key" }` or `"hushkey:EXA_BILLING_KEY"`). Billing credentials are resolved at refresh time (with all `hushkey:` billing refs batched into a single HushKey call). Account readings are stored separately from search-key health and are visible only to owners.

## HTTP Token Policies & Admin Controls

Store JSON token policies in **either** `SEARCH_TOOLKIT_HTTP_TOKENS_FILE` **or** `SEARCH_TOOLKIT_HTTP_TOKENS` — setting both fails fast at startup. Unknown keys in any token policy object are rejected fail-fast. Each `hash` is a 64-character SHA-256 hex digest of the client's Bearer token (duplicate hashes are rejected case-insensitively).

```json
[
  { "hash": "<owner-sha256-hex>", "role": "owner", "maxConcurrentCalls": 64 },
  {
    "hash": "<shared-sha256-hex>",
    "role": "client",
    "profile": "lean",
    "routingPreset": "balanced",
    "tools": ["search_auto", "search_images", "fetch_auto", "provider_tools", "provider_call", "monid_tinyfish_search", "monid_tinyfish_fetch"],
    "allowedToolArguments": { "search_auto": { "quality": ["balanced"] } },
    "requestsPerMinute": 30,
    "httpRequestsPerMinute": 180,
    "maxSessions": 16,
    "maxConcurrentCalls": 8
  }
]
```

Supported policy fields (strict allowlist): `hash`, `role`, `profile`, `routingPreset`, `tools`, `requestsPerMinute`, `httpRequestsPerMinute`, `maxSessions`, `maxConcurrentCalls`, `allowedArgumentValues`, `allowedToolArguments`.

- **Explicit roles**: always set `role: "owner"` or `"client"`. Omitting `role` grants implicit owner access only when zero restrictions or overrides are configured; any configured field fails closed to `"client"`.
- **Rate & concurrency bulkheads**: `requestsPerMinute` caps MCP tool calls per minute; `httpRequestsPerMinute` caps raw HTTP `/mcp` requests per minute (defaults in stateless mode to `300` for clients, `1200` for owners); `maxConcurrentCalls` caps per-token in-flight tool calls (defaults to `16` for clients, `64` for owners, bounded globally by `SEARCH_TOOLKIT_HTTP_MAX_CONCURRENT_CALLS`, default `64`).
- **Argument and gateway enforcement**: `tools`, `allowedArgumentValues` and `allowedToolArguments` apply on direct calls, inside `provider_call`, and on `search_rotation_probe`. Non-owners cannot run `search_rotation_probe`, live `refreshQuota: true`, or `*_credit_usage` tools.
- **Health, readiness and metrics**:
  - `GET /healthz`: unauthenticated liveness probe (`{ ok: true, mode }`).
  - `GET /readyz`: unauthenticated readiness probe returning `200` (`{ ok: true, ready: true, mode, tools, reloadEpoch }`) when serving, or `503` (`reason: "draining" | "closed" | "no_tools"`) during shutdown/drain.
  - `GET /metrics`: **owner-only** observability endpoint returning JSON metrics by default, or Prometheus text exposition (`text/plain; version=0.0.4`) with `?format=prometheus` or `Accept: text/plain`.
- **Structured logs**: stderr emits redacted JSON lines with `X-Request-Id` correlation controlled by `SEARCH_TOOLKIT_LOG_LEVEL` (`silent | error | warn | info | debug`).
- **Hot reload and shutdown**: owner-only `POST /admin/reload` and `POST /admin/shutdown` mount only on loopback listeners with loopback-only allowed hosts. On Unix/POSIX, sending `SIGHUP` triggers the same coalesced atomic reload of `SEARCH_TOOLKIT_HTTP_TOKENS_FILE` and `providers.json` — invalid files keep the active instance intact, and overlapping reloads coalesce into one follow-up pass.
- **Proxy trust and stateless cancellation**: set `SEARCH_TOOLKIT_HTTP_TRUST_PROXY` to an explicit hop count (`1..16`), preset (`loopback`/`linklocal`/`uniquelocal`), or IP/CIDR list — bare `true`/`on`/`yes` is rejected to prevent `X-Forwarded-For` spoofing. In `SEARCH_TOOLKIT_HTTP_STATELESS=1` mode, each `POST /mcp` uses an isolated transport (`GET /mcp` returns 405; `DELETE /mcp` returns 200); an HTTP client disconnect or `SEARCH_TOOLKIT_HTTP_REQUEST_TIMEOUT_MS` deadline aborts the active `AbortSignal` and tears down the transport (stateful mode additionally honors MCP `notifications/cancelled` per `requestId`). Use HTTPS for remote access.

## Operator CLI commands and exit codes

| Command | Purpose |
| --- | --- |
| `search-toolkit config validate [--strict]` | Validate `providers.json` syntax, options, secret ref syntax and policy constraints (`--strict` turns warnings/notes into failure) |
| `search-toolkit doctor` | Offline/local diagnostic check of config, SQLite state, HushKey reachability and provider readiness |
| `search-toolkit state gc [--dry-run]` | Remove obsolete state rows for removed providers and expired `fetch_cursors` while preserving pending Monid records (supports `--dry-run`) |
| `search-toolkit monid reconcile` | Reconcile pending `monid_runs` rows that already have a recorded `run_id` under the original workspace (`SUBMITTING` entries without a `run_id` still require manual tag reconciliation) |
| `search-toolkit reset <provider> [slot]` / `reset --all --include-health` | Clear key cooldowns/exhaustion (and optionally reset provider EWMA health and hedge-loss state across all providers) |
| `search-toolkit quota [provider] [--slot n] [--verbose] [--force]` | Read balances per slot or billing account |
| `search-toolkit cache-clear` | Delete all cached search and fetch entries |
| `search-toolkit migrate-config [--write]` | Preview or atomically migrate a v1 config to v2 with a backup |

Consistent CLI exit codes:

| Exit code | Meaning |
| --- | --- |
| `0` | Success |
| `1` | Upstream or runtime error (`UPSTREAM_ERROR`), including partial failures in `quota`, `probe`, or `monid reconcile` |
| `2` | Invalid arguments, usage error, config validation failure, or failed `doctor` checks (`INVALID_ARGUMENT`, `CONFIG_ERROR`) |
| `3` | Rate limit, quota exhaustion, or pool exhausted (`RATE_LIMITED`, `QUOTA_EXHAUSTED`, `POOL_EXHAUSTED`) |
| `4` | Target page blocked or policy refusal (`TARGET_BLOCKED`, `POLICY_BLOCKED`) |
| `5` | Authentication or HushKey secret unavailability (`AUTH_OR_SECRET_ERROR`) |
