# Search Toolkit

Search the web, find images and read public pages from one MCP server or CLI. Each answer identifies the route used and preserves links to the source material.

[简体中文](README.zh-CN.md) | [Agent Setup](docs/agent-setup.md) | [Operator Guide](docs/operator-guide.md) | [Security Model](docs/security.md) | [Search Eval Notes](docs/search-eval-2026-10.md)

## Start with three tools

| Task | Example |
| --- | --- |
| Find a source | `search_auto({"query":"SQLite WAL checkpoints","mode":"official","includeDomains":["sqlite.org"]})` |
| Read a section | `fetch_auto({"url":"https://sqlite.org/wal.html","section":"Checkpointing"})` |
| Find an image | `search_images({"query":"Shorncliffe pier at sunset"})` or pass `imageUrl` for Google Lens |

Omit `mode` to infer intent from quoted strings, errors, papers, repositories, news and official-site queries. An explicit mode wins. `context` requests grounding passages. For Chinese queries, the router distinguishes Simplified and Traditional scripts and applies market settings where available.

| Query | First candidates before optional routes and health checks |
| --- | --- |
| General, balanced quality | English starts with Keenable, Parallel and Octen. Chinese starts with Brave, Octen and Keenable. Comparisons promote Octen. |
| Exact / official | Brave and You.com for quoted strings. Exa (native REST) and Keenable for official pages. |
| Current | You.com, Keenable and Exa News; Exa News leads for Chinese. The default window is one week. |
| Code / scholar | Parallel, Firecrawl Developer and Brave for code. Parallel, Octen, Firecrawl Papers and Serper Scholar for papers. |
| Images | Parallel for ordinary text, Serper for Chinese, Brave when language or SafeSearch is set, with Octen image/reverse-image fallback. |
| Known URL | Direct Markdown when enabled, then Keenable, Parallel and You.com (native multi-URL batching where supported). Max quality prioritizes Firecrawl, Parallel Advanced and TinyFish after Direct Markdown. |

The router applies tool permissions, domain and time constraints, recent failures and latency. For selected peers it also considers fresh included monthly credits and time until renewal. It spends no extra requests to use up an allowance. See the [routing reference](skills/search-toolkit/references/provider-routing.md) for the full list, including keyless alternatives. The [October evaluation](docs/search-eval-2026-10.md) records historical results.

## Providers

| Capability | Available integrations |
| --- | --- |
| Search and grounding | Keenable, Exa, Perplexity, Parallel, Brave, You.com, Octen, Tavily, DeepSeek, TinyFish, Serper, Querit and Jina (all native REST; legacy MCP remains supported) |
| Reading and verticals | Direct Markdown, Firecrawl, LinkUp and AnySearch (native REST), plus native batch readers above |
| Additional channels | Vercel AI Gateway for DeepSeek and Parallel Fast, optional keyless Keenable, Parallel, You.com, Tavily and Firecrawl |
| Monid | Six fixed operations for TinyFish, Keenable, YouTube and X. Only the two TinyFish operations are eligible for automatic selection. |
| Explicit requests | Grok Web/X, Doubao, answer/synthesis tools, research, crawl and job tools |

REST adapters, remote MCP and local STDIO providers share the same permission, health and result handling. The available tools depend on the actual upstream catalog and local configuration.

## Install

```powershell
git clone https://github.com/TheWiseWolfHolo/search-toolkit
cd search-toolkit
npm install
npm run build
```

Use Node.js 22.13+ on the 22.x line, or 23.4 and newer. Node.js 24 is recommended. The built-in [`node:sqlite`](https://nodejs.org/docs/latest-v24.x/api/sqlite.html) module stores key health, results, the tool catalog and provider health.

## Configure

Copy [config.example.json](config.example.json) outside the repository. Disable unused providers. Set `statePath` to a private, writable SQLite file. Windows reads `%USERPROFILE%/.config/search-toolkit/providers.json` by default. On Unix the default directory is `$XDG_CONFIG_HOME/search-toolkit` or `~/.config/search-toolkit`. Override the path with `--config` or `SEARCH_TOOLKIT_CONFIG`.

For example, this `providers` entry reads a key from the server environment.

```json
{
  "brave": {
    "enabled": true,
    "auto": ["search", "images"],
    "keys": ["env:BRAVE_API_KEY"],
    "integration": { "kind": "rest", "adapter": "brave" }
  }
}
```

`auto` can include `search`, `images` and `fetch`. An empty array permits manual calls only. Use `toolPolicy.allow` and `toolPolicy.deny` to restrict operations. Profiles control what appears in the tool list. Use HTTP token policies to restrict callers.

### Universal Hushkey and Monid

Any provider's `keys[]` and `billingAccounts` can reference `hushkey:<SECRET_NAME>` (alongside `env:` and `file:`). Configure top-level `secrets.hushkeyCli` (or `SEARCH_TOOLKIT_HUSHKEY_CLI`) once; startup resolves all configured `hushkey:` references in a single batched Hushkey session over a local authenticated pipe/socket.

Monid uses the official HTTPS origin and `drain` priority. Put primary and backup references in order. The adapter inspects the selected offer and sends `maxCost: 0` only for a verified zero-price operation. Keenable via Monid is promotional (prefer native `keenable` REST when you have Keenable keys). A workspace restriction stops the request. Accepted or ambiguous runs are never resubmitted automatically. `quota monid` reads the wallet. A zero wallet does not disable a free operation. See [the operator guide](docs/operator-guide.md#monid-and-hushkey) for a working configuration shape and journal semantics.

## CLI

```powershell
node dist/src/cli.js search "MCP session management" --mode official --domains modelcontextprotocol.io
node dist/src/cli.js search "最新消息" --mode current --freshness day
node dist/src/cli.js images "Shorncliffe pier at sunset"
node dist/src/cli.js fetch https://sqlite.org/wal.html --section "Checkpointing"
node dist/src/cli.js tools --provider monid
node dist/src/cli.js tools --describe monid_youtube_search
node dist/src/cli.js call monid_youtube_search '{"query":"SQLite write ahead logging","limit":5}'
node dist/src/cli.js status --verbose
node dist/src/cli.js quota monid
```

Pass JSON via `--input -` or a quoted `'@args.json'` for complex arguments. Use `--json` for structured output. `migrate-config` previews a v1 conversion. `migrate-config --write` backs up the file and writes v2. Probes issue live requests.

## MCP

Register `node /absolute/path/to/dist/src/mcp-server.js --config /private/providers.json --profile lean` with the client. See [agent setup](docs/agent-setup.md) for Codex, Claude Code and other clients. MCP returns readable `content` and toolkit diagnostics in `_meta`.

### What the model reads

Each result starts with one compact route block, then readable text:

```text
{"searchToolkitRoute":{"provider":"parallel","tool":"parallel_search"},"searchToolkitAuto":{"mode":"general","quality":"balanced"}}

1. Page title (2026-10-15)
   https://example.com/page
   Excerpt with the sentences that mention the query…
```

The route block shows `attempts` on fallback or hedging and `cached` on reuse. `cancelled` means the toolkit stopped waiting for that route. Attempts describe provider calls, which may each use several keys. Billing and HTTP request counts cannot be inferred from them. Cached results retain the original routing history. Excerpts are bounded and favor sentences matching the query. Image results list the image, thumbnail, source page, and publisher.

`crossCheck: true` searches distinct indexes and merges results by URL. Parallel REST, MCP and Vercel count as a single index. `complete` means two indexes returned usable items. `corroborated` counts shared URLs. Verify agreement on the original pages. CLI JSON exposes contributing `hits` and the selected `excerptProvider`. For exact matches and time windows, check the original page before quoting or dating an event.

`fetch_auto` marks substantial text as `readable` and fragments as `partial`. A batch counts only readable pages in `succeeded` and lists retrieval errors in `failed`. A missing section returns `section-not-found`, and an offset beyond the returned text gives `end`.

Continue a clipped page with the same URL and section, passing `page.nextOffset` as `offset` and `page.continuation` as `continuation` (CLI `--offset` and `--continuation`). The digest covers the reader and the whole selection, or the consumed prefix for capped readers. On `changed`, restart without either argument. Offset alone remains available for seeking, with no continuity guarantee after cache expiry.

### Routing presets

Choose `routing.preset`, `SEARCH_TOOLKIT_ROUTING_PRESET` or a per-token `routingPreset`. Without a preset the default is `balanced`. The example file selects `quality`. `economy` favors eligible keyless tools. `quality` defaults search to max and enables delayed parallel backups. `thorough` also sets fetch to max and enables cross-check. Backups can cost quota even if cancelled locally. Monid never joins a speculative backup or a cross-check.

Set `routing.refreshAllowances` to `true` for optional background plan reads when Tavily or Firecrawl is a comparable candidate. Search does not wait for the read. Refreshes target one eligible slot at most once per 12 hours, and readings influence routing for up to 24 hours.

### Cache

Default local lifetimes are 15 minutes for search, 5 minutes for current news and 30 minutes for pages. Use `--no-cache`, `cache.enabled: false` or `SEARCH_TOOLKIT_CACHE=off` to bypass local reuse. `cache-clear` deletes cached results. Reader caches can still affect freshness. Protect state files and apply the provider's storage terms.

### Context cost

| Profile | Tool list |
| --- | --- |
| `full` (default) | Unified tools, diagnostics and all enabled provider tools |
| `curated` | Unified tools, diagnostics, the provider gateway and up to 25 specialist tools (`anysearch_batch_search`, `brave_answer`, `brave_llm_context`, `deepseek_search`, `doubao_search`, `exa_answer`, `exa_search`, `exa_web_search_advanced_exa`, `firecrawl_developer_search`, `firecrawl_gov_search`, `firecrawl_research_search_papers`, `grok_web_x_search`, `grok_x_search`, `keenable_search`, `monid_x_search`, `monid_youtube_search`, `octen_broad_search`, `octen_image_search`, `parallel_search`, `perplexity_search`, `serper_scholar`, `vercel_deepseek_search`, `vercel_parallel_fast`, `you_answer`, `you_search`) |
| `lean` | Seven tools before token restrictions, including `provider_tools` and `provider_call` for on-demand discovery |

Run `npm run measure -- --profile lean` to measure startup and estimate schema costs for the current configuration.

## Streamable HTTP

Use `node dist/src/http-server.js --config /private/providers.json` with `SEARCH_TOOLKIT_HTTP_TOKENS_FILE` set to a private file containing SHA-256 token hashes. Clients send Bearer tokens to `/mcp`. For a shared local daemon, `SEARCH_TOOLKIT_HTTP_STATELESS=1` avoids session affinity. Use HTTPS for remote access. See [token policies and reload](docs/operator-guide.md#http-token-policies--admin-controls).

## Key rotation

`round_robin` distributes calls across eligible keys, `sticky` stays on the active key, and `drain` prefers the first healthy key. Pools share health through SQLite. A fresh quota observation can influence routing only among selected alternatives. It never increases a shared workspace limit.

### Plans and per-key rules

Set `tier`, `allowTools` and `denyTools` on each key as needed. `paidTools` requires an explicitly paid slot. Keep billing credentials separate from provider credentials. For balances and failure handling see the [operator guide](docs/operator-guide.md).

## Skill

Copy the [skill directory](skills/search-toolkit/) into the agent's skill location with its references. The short [SKILL.md](skills/search-toolkit/SKILL.md) covers everyday use.

## Development

```powershell
npm test
npm run check:invariants
npm run smoke:mcp
npm run measure
npm run eval:search -- --variants auto          # spends quota
npm run smoke:http -- https://search-mcp.example.com/mcp C:/private/client-token.txt
npm pack --dry-run
```

## License

MIT
