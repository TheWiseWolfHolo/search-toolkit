# Agent setup

Use one STDIO process per client or a shared Streamable HTTP server. Build the local checkout with `npm install` and `npm run build`. Place [the provider configuration](../config.example.json) outside the repository. Pass `--config` explicitly so every process uses the intended file.

Start with `--profile lean` to expose the three retrieval tools, diagnostics and on-demand provider calls. `curated` adds selected specialists. `full` lists all enabled provider tools directly. HTTP clients can each use a different `profile` and `routingPreset`.

## Credentials and Monid

The process running Search Toolkit needs access to the configured references. A client using a remote HTTP server needs only its HTTP token.

- Windows can resolve `hushkey:MONID_API_KEY_PRIMARY` and `hushkey:MONID_API_KEY_BACKUP` (or any provider's `hushkey:<NAME>` refs) through the installed Hushkey MCP entry point. Set top-level `secrets.hushkeyCli` to the absolute path of its `cli.js`. Keep `statePath` on a writable local volume. See [the operator example](operator-guide.md#monid-and-hushkey).
- For Linux and other service hosts, use `env:` or `file:` references. Inject credentials into the actual server process. Restart it after environment changes. Do not pass secret values in MCP arguments.
- The example keeps Monid disabled. Set `enabled: true` and keep the primary first under `drain`. Use `auto: []` for manual-only access. The only automatic Monid tools are TinyFish Search and Fetch. Keenable, YouTube and X remain manual.

## Shared Streamable HTTP

A stateless loopback server can serve several clients. Store only SHA-256 token hashes in the policy file. Use a separate client token for each permission set.

```powershell
$env:SEARCH_TOOLKIT_HTTP_STATELESS = "1"
$env:SEARCH_TOOLKIT_HTTP_TOKENS_FILE = "D:/ProgramData/SearchToolkit/tokens.json"
node "D:/Program Files/SearchToolkit/dist/src/http-server.js" --config C:/Users/you/.config/search-toolkit/providers.json
```

```json
[
  { "hash": "<owner-sha256-hex>", "role": "owner", "profile": "full" },
  {
    "hash": "<client-sha256-hex>",
    "role": "client",
    "profile": "lean",
    "routingPreset": "balanced",
    "tools": ["search_auto", "search_images", "fetch_auto", "provider_tools", "provider_call",
              "monid_tinyfish_search", "monid_tinyfish_fetch", "monid_youtube_search", "monid_x_search"],
    "requestsPerMinute": 30,
    "maxSessions": 16
  }
]
```

Connect to `http://127.0.0.1:18473/mcp` with `Authorization: Bearer <token>`. For remote deployments, use HTTPS and set the reverse proxy trust policy. To restrict a shared client, remove provider names it does not need. The gateway checks the target tool as well. See [access policies](operator-guide.md#http-token-policies--admin-controls).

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

Register a STDIO server with the CLI.

```powershell
codex mcp add searchToolkit -- node C:/path/to/search-toolkit/dist/src/mcp-server.js --config C:/Users/you/.config/search-toolkit/providers.json --profile lean
```

Alternatively, add the entry to `~/.codex/config.toml`.

```toml
[mcp_servers.searchToolkit]
command = "node"
args = ["C:/path/to/search-toolkit/dist/src/mcp-server.js", "--config", "C:/Users/you/.config/search-toolkit/providers.json", "--profile", "lean"]
startup_timeout_sec = 60
tool_timeout_sec = 120
enabled = true
default_tools_approval_mode = "writes"
```

## Claude Code

```powershell
claude mcp add searchToolkit --scope user -- node C:/path/to/search-toolkit/dist/src/mcp-server.js --config C:/Users/you/.config/search-toolkit/providers.json
```

## Cursor or Claude Desktop

```json
{
  "mcpServers": {
    "searchToolkit": {
      "command": "node",
      "args": ["C:/path/to/search-toolkit/dist/src/mcp-server.js", "--config", "C:/Users/you/.config/search-toolkit/providers.json"]
    }
  }
}
```

## Gemini CLI

Add an STDIO MCP server running `node` with `dist/src/mcp-server.js`, passing `--config <path>` explicitly and optionally `--profile curated` or `--profile lean` (same `args` array as Cursor/Claude Desktop above).


## Agent Skill

Install [the complete skill directory](../skills/search-toolkit/) in the client's skill location. Keep `references/provider-routing.md` beside `SKILL.md` in its original subdirectory.

If MCP is unavailable, use `search-toolkit` or `node /absolute/path/to/dist/src/cli.js` with the same private configuration. Inspect a provider schema with `tools --describe monid_youtube_search`. In lean MCP, inspect it with `provider_tools({"name":"monid_youtube_search"})`, then call `provider_call` with `name` and `arguments`. Curated includes the two Monid social searches directly when enabled and permitted. A live call uses quota. A listing alone does not establish that the upstream credential is valid.
