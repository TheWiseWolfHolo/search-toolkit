# Security model

## Secrets and redaction

- Raw keys live outside the repository: either in a standalone `providers.json`, or referenced via `"env:VAR_NAME"`, `"file:/path/to/secret"` (supporting `~/` expansion and config-relative paths), or `"hushkey:SECRET_NAME"` (resolved lazily per provider in batched HushKey sessions over a loopback HTTP MCP transport with a Bearer token file or a local STDIO CLI transport, transferring secrets via an authenticated named pipe / `0700`-scoped Unix socket with a 32-byte timing-safe proof and allowlisted stdio env). Disabled providers skip secret resolution so unresolved references are never read or transmitted, and `migrate-config` preserves secret references (`keyRefs`) rather than writing resolved values back to disk.
- UTF-8 BOMs (`U+FEFF`) are stripped safely when reading `providers.json`, `file:` secrets, `hushkeyTokenFile`, and `SEARCH_TOOLKIT_HTTP_TOKENS_FILE` so Windows editors never break JSON parsing or corrupt tokens.
- The repository ignores `.env`, `providers.json`, SQLite state, logs, and package archives. `config.example.json` ships with all keyed providers disabled (`enabled: false`) and `env:`/`file:`/`hushkey:` references instead of placeholder key literals.
- MCP and CLI output expose only masked key slots. Startup and lazy secret hydration register configured key literals, their URL-encoded forms, and **case-insensitive hex/UUID forms** with `redact()`. `redact()` masks exact configured secrets, `Bearer` headers, `Basic` auth headers, JWTs (`eyJ...`), header/JSON credential assignments, secret query parameters, known provider key prefixes (including `jina_`), and high-entropy token runs while preserving lowercase `snake_case` error codes, non-configured UUIDs, and tool names.
- **`redactSnippet()` always redacts BEFORE truncating** so secrets straddling slice boundaries cannot leak partial prefixes or suffixes. `scripts/check-invariants.ts` statically enforces across `src/rest/` that no error path slices before calling `redact()`.
- Key health is stored by a truncated SHA-256 fingerprint, never the raw key.
- `migrate-config` prints only the list of changes and writes a backup beside the original atomically; it never prints key values.
- STDIO MCP children receive an explicit minimal allowlist of OS/runtime/proxy environment variables plus their own `envKey` and `integration.env`; ambient host secrets (such as `SEARCH_TOOLKIT_HTTP_TOKENS` or other providers' API keys) are not inherited.
- The tool-catalog cache in `state.db` (`tool_catalog` table) holds each upstream's public tool metadata and a hash of its integration settings. It contains no keys.
- Official upstream `_meta` is stripped at the MCP boundary except for `searchToolkit`, so provider session or analytics tokens are never forwarded to models.
- Outbound REST and quota requests disable redirects (`redirect: "error"`) and enforce response byte caps so API key headers are never forwarded across redirect hops and oversized responses cannot exhaust memory.

## Rotation and failure isolation

- Rotation state is coordinated through atomic SQLite transactions shared with the result cache, pagination cursors and tool catalog on a single WAL connection.
- Key-auth `401` and `403` bench only the selected key for 1, 6, then 24 hours. When a cooldown expires, a 30-second single-canary half-open lease (`probe_until`) serializes recovery probing so concurrent callers do not stampede recovering slots. Policy and safety `403` responses never bench keys or trigger failover.
- `402` and Tavily `432`/`433` (and explicit out-of-credit wording under statusless/400/401/403/429) mark a key exhausted for 30 minutes, then 6 and 24 hours. When `account_exhausted` or an account-scoped quota/workspace fault occurs, sibling slots sharing the same `account` are updated in one atomic SQLite transaction without inflating sibling request/failure counters. Per-vertical limits with `benchScope: "none"` (e.g. Firecrawl `INDEX_DAILY_LIMIT`) leave key health untouched. Per-key `429` responses bench for 1, 5, then 15 minutes, or for the provider's `Retry-After` / `X-RateLimit-Reset`. Tavily `434` is classified as a shared rate limit (`shared_rate_limit`): it does not bench the key, and eligible idempotent calls may fail over to another provider.
- Network and `5xx` failures can retry the next healthy key once on idempotent calls, do not bench the key, and never reset an already-benched or exhausted key back to healthy.
- Local validation errors (`InvalidRequestError`, 422) and `400`/`404`/`422` request-shape errors stop immediately without burning through the key pool or failing over. Upstream adapter contract drift (`ProviderRejectedError` / `adapter_contract`) never retries keys on the same provider and permits at most one cross-provider failover on idempotent routes.
- Provider health (`recentFailure`, latency EWMA and hedge losses) is tracked per capability (`search`, `images`, `fetch`), so fetch hiccups never demote search on dual-capability providers.
- An upstream MCP tool's own error is returned as the tool's result. It is treated as a key fault only when the text is clearly about the key (and fetch-intent tools require explicit provider/key qualifiers before attributing 401/429 to an API key), so a scraped page answering 403 cannot disable the key that fetched it.
- When every key is benched, selection fails closed and reports when the first key recovers.

## Open-world tools and Direct Markdown SSRF hardening

Search, crawl, scrape, and remote MCP tools interact with the public internet. MCP annotations are hints rather than an authorization boundary, but Search Toolkit classifies upstream tools deterministically in `safeToolAnnotations()` (`src/upstream.ts`) in this precedence order:

1. **Destructive (`readOnlyHint: false, destructiveHint: true`)**: tool names matching `delete`, `remove`, `destroy`, or `revoke`.
2. **Explicit writes (`readOnlyHint: false, destructiveHint: false`)**: tool names matching `create`, `update`, `patch`, `set`, `run`, `start`, `stop`, `feedback`, or `interact`.
3. **Read-only retrieval (`readOnlyHint: true, destructiveHint: false`)**: tool names matching `search`, `fetch`, `scrape`, `extract`, `map`, `list`, `get`, `status`, `check`, `read`, `inspect`, or `related`. Because retrieval is checked before job keywords, read-only status/search tools such as `firecrawl_check_crawl_status` and `firecrawl_research_search_papers` remain read-only.
4. **Background/costly jobs (`readOnlyHint: false, destructiveHint: false`)**: tool names matching `agent`, `crawl`, `parse`, or `research` (when not already matched by retrieval).

Additional tool-surface guardrails:

- Firecrawl monitor, interaction, feedback, and agent tools are not exposed by the default focused allowlist (for both local STDIO `firecrawl-mcp` and hosted remote MCP `https://mcp.firecrawl.dev/v2/mcp`). Set `toolPolicy.allow` to `["*"]` only when the full catalog and its approval surface are intentional. `remote_mcp` also supports keyless `auth: { kind: "none" }` endpoints.
- In `lean` and `curated` profiles, `provider_call` can reach any provider tool, so it is annotated as a non-read-only tool and clients prompt for approval according to their own policy. It validates arguments against the target tool's schema and cannot call the unified management tools.
- `fetch_auto` accepts only `http` and `https` URLs without embedded credentials. By default all configured readers are third-party services; nothing is fetched from the machine running the server unless the opt-in keyless `direct_markdown` provider (`direct_markdown_fetch`) is enabled.
- When `direct_markdown_fetch` is enabled, it enforces strict host-side SSRF, content-policy, and resource guards:
  - **URL & IP validation**: public `http(s)` URLs on standard ports (`80`/`443`, or explicitly configured `options.allowedPorts`) only; embedded credentials rejected; local/private hostnames (`localhost`, `*.localhost`, `*.local`, `*.internal`, `*.home.arpa`, single-label hosts) rejected; IPv4/IPv6 literals and DNS-resolved addresses blocked across loopback, RFC1918, link-local, CGNAT, cloud metadata, TUN fake-ip (`198.18.0.0/15`), NAT64, 6to4, Teredo, ULA, **RFC 9637 IPv6 documentation (`3fff::/20`)**, and the **entire deprecated IPv4-compatible `::/96` range** (plus RFC 2765 `::ffff:0:0:0/96`).
  - **Socket pinning & isolated agents**: connects using dedicated **non-keep-alive HTTP/HTTPS agents (`keepAlive: false`)** with a pinned `lookup` callback, eliminating both DNS-rebinding TOCTOU and `globalAgent` keep-alive socket reuse across hosts. Every redirect hop (max 3) is re-validated under one total deadline (1–15 s).
  - **Origin policy before status check**: `cf-mitigated: challenge` and `Content-Signal` (`ai-input=no` or `search=no`) are checked **before** evaluating HTTP status `>= 400`, ensuring 403/503 challenges and origin opt-outs always terminate cleanly without failing over to bypass them.
  - **Decompression-bomb protection**: `direct-markdown.ts` enforces a 2 MiB raw stream cap and streaming decompressed byte counting (`1 MiB + 1` byte limit, plus `maxOutputLength` on zlib streams), rejecting oversized or unknown/chained-encoding responses before exhausting memory.
  - **Bounded host capability cache**: `HostMarkdownCache` uses a bounded LRU cache (max 512 hosts; 30-minute negative TTL for non-Markdown hosts, 24-hour positive TTL) to prevent unbounded memory growth and avoid redundant HTML probes.
  - Leave `direct_markdown` disabled if strict third-party-only fetching is required.

Codex should use `default_tools_approval_mode = "writes"` so non-read-only tools prompt. Agents and users should still review URLs, fetched content, and upstream annotations as untrusted input.

## Pagination cursors

Short pagination cursors (`fetch_auto` `cursor`) are issued by `FetchCursorStore` (`src/fetch-cursors.ts`):

- Each cursor is a **128-bit random opaque token** (`c_<22 base64url chars>`) carrying zero URL, path, provider, or credential data.
- Only the **SHA-256 digest** (`token_hash`) is persisted in SQLite (`fetch_cursors` table, default 30-minute TTL, bounded to 2,000 rows).
- Resolution enforces **constant-time equality** on `principalScope` (HTTP token scope or local) and `policyDigest` (caller policy, profile, preset, quality, `includeLinks`), plus canonical `url`, `section`, and expiry. Missing, expired, malformed, or cross-principal cursors return the same uniform rejection so callers cannot probe another principal's cursors.

## HTTP transport

Streamable HTTP authenticates with a Bearer token whose SHA-256 hash is compared in constant time **before** checking the per-IP failed-authentication 429 bucket, so an attacker flooding invalid tokens from a shared NAT or reverse proxy cannot lock out legitimate callers holding valid tokens.

- **Strict fail-closed token policies**: unknown keys in token policy objects are rejected at startup/reload. `SEARCH_TOOLKIT_HTTP_TOKENS` and `SEARCH_TOOLKIT_HTTP_TOKENS_FILE` are mutually exclusive (setting both fails fast). Duplicate token hashes are rejected case-insensitively. Policies should set explicit `role: "owner" | "client"`; omitting `role` grants implicit owner access only when zero restrictions or overrides exist — any configured restriction (`profile`, `routingPreset`, `tools`, `allowedArgumentValues`, `allowedToolArguments`, `requestsPerMinute`, `httpRequestsPerMinute`, `maxSessions`, `maxConcurrentCalls`) fails closed to `"client"`.
- **Hardened argument allowlists (`src/http/arg-guard.ts`)**: `allowedArgumentValues` and `allowedToolArguments` apply after schema defaults and routing presets resolve effective values (including inside `provider_call` and `search_rotation_probe`). Traversal uses `Object.hasOwn`, rejects `__proto__`, `constructor`, and `prototype` segments, trims scalar strings, distinguishes schema-declared scalar vs array fields to block `["fast"]` or `{ toString }` coercion bypasses, and validates every array element. Tool patterns accept an exact name or a nonempty prefix with a single trailing `*`.
- **Rate limits & concurrency bulkheads**: per-token `requestsPerMinute`, `httpRequestsPerMinute`, `maxSessions`, and `maxConcurrentCalls` plus global `SEARCH_TOOLKIT_HTTP_MAX_CONCURRENT_CALLS` and `SEARCH_TOOLKIT_HTTP_MAX_SESSIONS` protect the daemon against request and session floods.
- **Privilege boundaries**: non-owner clients cannot invoke `search_rotation_probe`, `search_pool_status({ refreshQuota: true })`, `*_credit_usage` tools, or `GET /metrics`. Stored upstream error text, startup warnings, and account billing details are restricted to owners.
- **Admin & proxy controls**: `POST /admin/reload` and `POST /admin/shutdown` require an owner token and mount only on loopback listeners (`127.0.0.1`, `::1`, `localhost`) when `SEARCH_TOOLKIT_HTTP_ALLOWED_HOSTS` is unset or loopback-only. `SEARCH_TOOLKIT_HTTP_TRUST_PROXY` rejects bare `true`/`on`/`yes` to prevent `X-Forwarded-For` spoofing.
- **Transport boundaries**: requests are capped at 100 KiB, 10,000 JSON argument elements, and nesting depth 64 before AJV validation; `X-Powered-By` is disabled; duplicate or malformed `Host` headers are rejected with fixed error replies; cross-origin requests are rejected unless in `SEARCH_TOOLKIT_HTTP_ALLOWED_ORIGINS`; client disconnects and per-request timeouts abort active `AbortSignal`s. Provider keys never leave the server.
