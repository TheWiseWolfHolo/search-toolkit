# Agent setup

Use one STDIO process per client or a shared Streamable HTTP server. Build the local checkout with `npm install` and `npm run build`. Place [the provider configuration](../config.example.json) outside the repository, enable only the providers you configured, and pass `--config` explicitly so every process uses the intended file.

Start with `--profile lean` (7 tools: unified retrieval, diagnostics and on-demand gateway) or `--profile curated` (adds 16 non-overlapping specialist tools such as `brave_llm_context`, `keenable_time_machine_search`, `serper_patents`, `firecrawl_map`, `grok_x_search`, `monid_youtube_search` and `monid_x_search`). `full` exposes all enabled provider tools directly and hides `provider_tools`/`provider_call`. HTTP clients can each use a different `profile` and `routingPreset`.

## Credentials, HushKey, and Monid

The process running Search Toolkit needs access to the configured references. A client connecting to a remote HTTP server needs only its HTTP Bearer token.

- **Shared local HTTP HushKey** (recommended on Windows with a local HushKey/McpHub daemon): set top-level `secrets.hushkeyUrl` (loopback `127.0.0.1`/`localhost`/`[::1]` only) and `secrets.hushkeyTokenFile` (or `SEARCH_TOOLKIT_HUSHKEY_URL` / `SEARCH_TOOLKIT_HUSHKEY_TOKEN_FILE`). Optionally keep `secrets.hushkeyCli` with `secrets.hushkeyFallback: "stdio"` for automatic fallback on connection refusal.
- **Local STDIO HushKey CLI**: set `secrets.hushkeyCli` (or `SEARCH_TOOLKIT_HUSHKEY_CLI`) to the absolute path of HushKey's installed `cli.js`. Keep `statePath` on a writable local volume. See [the operator guide](operator-guide.md#universal-hushkey-and-monid).
- **Linux and headless services**: use `env:` or `file:` references, or set `secrets.hushkeyMode: "env"` when launching under `hushkey run`. Inject credentials into the server process and reload or restart after changes. Never pass secret values in MCP arguments.
- **Monid**: `config.example.json` keeps Monid disabled. Set `enabled: true` and put the primary key first under `drain`. Use `auto: []` for manual-only access. Only `monid_tinyfish_search` and `monid_tinyfish_fetch` participate in automatic routing; Keenable, YouTube and X stay manual.

## Shared Streamable HTTP

A stateless loopback server can serve several local clients without session affinity. Store only SHA-256 token hashes in the policy file, set explicit roles, and bound concurrency per token and globally.

```powershell
$env:SEARCH_TOOLKIT_HTTP_STATELESS = "1"
$env:SEARCH_TOOLKIT_HTTP_MAX_CONCURRENT_CALLS = "64"
$env:SEARCH_TOOLKIT_HTTP_TOKENS_FILE = "D:/ProgramData/SearchToolkit/tokens.json"
node "D:/Program Files/SearchToolkit/dist/src/http-server.js" --config C:/Users/you/.config/search-toolkit/providers.json --profile curated
```

```json
[
  { "hash": "<owner-sha256-hex>", "role": "owner", "profile": "curated", "maxConcurrentCalls": 64 },
  {
    "hash": "<client-sha256-hex>",
    "role": "client",
    "profile": "lean",
    "routingPreset": "balanced",
    "tools": [
      "search_auto", "search_images", "fetch_auto", "provider_tools", "provider_call",
      "monid_tinyfish_search", "monid_tinyfish_fetch", "monid_youtube_search", "monid_x_search"
    ],
    "requestsPerMinute": 30,
    "httpRequestsPerMinute": 180,
    "maxConcurrentCalls": 8,
    "maxSessions": 16
  }
]
```

Connect to `http://127.0.0.1:18473/mcp` with `Authorization: Bearer <token>`. Check readiness at `GET /readyz`. For remote deployments, terminate HTTPS in front and set `SEARCH_TOOLKIT_HTTP_TRUST_PROXY` explicitly (for example `loopback` or `1`; bare `true` is rejected). To restrict a shared client, remove tool names it does not need — `provider_call` enforces the same allowlist on the target tool. See [access policies](operator-guide.md#http-token-policies--admin-controls).

## Antigravity CLI (`agy`)

Register either the shared local Streamable HTTP endpoint (preferred) or a STDIO entry in `~/.gemini/antigravity-cli/mcp_config.json`:

```json
{
  "mcpServers": {
    "searchToolkit": {
      "serverUrl": "http://127.0.0.1:18473/mcp",
      "headers": {
        "Authorization": "Bearer ${SEARCH_TOOLKIT_TOKEN}"
      }
    }
  }
}
```

## Codex

Register a STDIO server with `--profile lean` or `--profile curated`:

```powershell
codex mcp add searchToolkit -- node C:/path/to/search-toolkit/dist/src/mcp-server.js --config C:/Users/you/.config/search-toolkit/providers.json --profile curated
```

Alternatively, add the entry to `~/.codex/config.toml`:

```toml
[mcp_servers.searchToolkit]
command = "node"
args = ["C:/path/to/search-toolkit/dist/src/mcp-server.js", "--config", "C:/Users/you/.config/search-toolkit/providers.json", "--profile", "curated"]
startup_timeout_sec = 60
tool_timeout_sec = 120
enabled = true
default_tools_approval_mode = "writes"
```

## Claude Code

```powershell
claude mcp add searchToolkit --scope user -- node C:/path/to/search-toolkit/dist/src/mcp-server.js --config C:/Users/you/.config/search-toolkit/providers.json --profile curated
```

## Cursor or Claude Desktop

```json
{
  "mcpServers": {
    "searchToolkit": {
      "command": "node",
      "args": ["C:/path/to/search-toolkit/dist/src/mcp-server.js", "--config", "C:/Users/you/.config/search-toolkit/providers.json", "--profile", "lean"]
    }
  }
}
```

## Gemini CLI

Add an STDIO MCP server running `node` with `dist/src/mcp-server.js`, passing `--config <path>` explicitly and `--profile lean` or `--profile curated` (same `args` array as Cursor/Claude Desktop above).

## Agent Skill

Install [the complete skill directory](../skills/search-toolkit/) in the client's skill location. Keep `references/provider-routing.md` beside `SKILL.md` in its original subdirectory.

If MCP is unavailable, use `search-toolkit` or `node /absolute/path/to/dist/src/cli.js` with the same private configuration. Inspect a provider schema with `tools --describe monid_youtube_search`. In `lean` or `curated` MCP, inspect hidden tools with `provider_tools({"name":"parallel_search"})`, then invoke via `provider_call`. When `provider_tools` and `provider_call` are absent, the server is in `full` profile and provider tools are called directly. A live call uses quota; a listing alone does not establish that the upstream credential is valid.
