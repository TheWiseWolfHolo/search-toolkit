# Search Toolkit

一套供 Agent 使用的网页搜索、图片检索和正文读取工具，支持 MCP 和 CLI。每次检索都会标明实际渠道，保留可追溯的原文链接。

[English](README.md) | [客户端接入](docs/agent-setup.md) | [运维手册](docs/operator-guide.md) | [安全模型](docs/security.md) | [检索评测](docs/search-eval-2026-10.md)

## 从三个工具开始

| 任务 | 调用示例 |
| --- | --- |
| 找资料 | `search_auto({"query":"SQLite WAL checkpoints","mode":"official","includeDomains":["sqlite.org"]})` |
| 查看长文结构或小节 | `fetch_auto({"url":"https://sqlite.org/wal.html","view":"outline"})`，或用 `section` / `find` 精确定位 |
| 找图片 | `search_images({"query":"黄山 云海"})`。传入公开的 `imageUrl` 可通过 Google Lens 反查来源 |

省略 `mode` 时，工具根据引号、报错、论文、代码仓库、新闻和官网等线索判断意图。明确指定模式时以你的选择为准。需要可供模型引用的段落时用 `context`。可传 `language`（BCP-47 标签，如 `zh-Hans`、`zh-Hant`、`en`）覆盖自动语种识别，或传 `noCache: true` 跳过本地缓存。中文查询会区分简繁与香港地区线索，并在支持的渠道设置对应地区。

| 检索任务 | 考虑免 Key 渠道、健康状态和套餐余量前的主要候选 |
| --- | --- |
| 普通查询，`balanced` 质量 | 英文优先 Keenable、Parallel、Octen，中文优先 Brave、Octen、Keenable，比较类问题优先 Octen |
| 精确字符串、官方资料 | 查原句先用 Brave、You.com，找官网先用原生 Exa、Keenable |
| 新闻 | 英文优先 You.com、Keenable、Exa News，中文优先 Exa News、Keenable、You.com。默认查最近一周 |
| 代码、学术 | 找代码优先 Parallel、Firecrawl Developer、Brave，查论文优先 Parallel、Octen、Firecrawl Papers、Serper Scholar |
| 图片 | 中文优先 Serper，其他文本优先 Parallel，指定 `language` 或 `safesearch` 时优先 Brave，并支持 Octen 搜图/以图搜图兜底 |
| 已知网址 | 开启 Direct Markdown 时先协商 Markdown；常规读取随后优先 Keenable、Parallel、You.com（多 URL 走原生单次批量接口），高质量读取优先 Firecrawl、Parallel Advanced、TinyFish |

路由会过滤权限、域名和时间条件不符的候选，参考近期错误和延迟。对选定的同级候选还会参考最近记录的月度套餐余量和剩余天数。调整顺序不会额外发出请求。完整顺序、免 Key 条件和例外见[路由参考](skills/search-toolkit/references/provider-routing.md)。[十月评测记录](docs/search-eval-2026-10.md)用于回顾当时的选择。

## 供应商

| 能力 | 已有接入 |
| --- | --- |
| 搜索与可引用段落 | Keenable、Exa、Perplexity、Parallel、Brave、You.com、Octen、Tavily、DeepSeek、TinyFish、Serper、Querit、Jina（均提供原生 REST，同时兼容历史 MCP 配置） |
| 网页读取与垂直检索 | Direct Markdown、Firecrawl、LinkUp（原生 REST），AnySearch（远程 MCP），以及支持原生批量读取的服务 |
| 其他渠道 | Vercel AI Gateway 中的 DeepSeek 和 Parallel Fast；可选免 Key 的 Keenable、Parallel、You.com、Tavily、Firecrawl |
| Monid | 提供 TinyFish、Keenable、YouTube 和 X 的六个固定操作，只有 TinyFish 的搜索和读取可参加自动路由 |
| 需点名授权 | Grok 网页及 X 检索、豆包、综合问答工具、研究、爬取和异步任务 |

REST、远程 MCP 和本地 STDIO 共享权限、健康状态和结果处理。实际可用工具取决于上游目录和本地配置。

## 安装

```powershell
git clone https://github.com/TheWiseWolfHolo/search-toolkit
cd search-toolkit
npm install
npm run build
```

需要 Node.js 22.13 及以上的 22.x 版本，或 23.4 及更新版本，推荐 24。Key 健康、结果缓存、分页游标、工具目录缓存和 Provider 健康度都通过内置的 [`node:sqlite`](https://nodejs.org/docs/latest-v24.x/api/sqlite.html) 存在同一个 SQLite 文件里。

## 配置

把 [config.example.json](config.example.json) 复制到仓库外的私有目录。示例模板默认采用 `profile: "curated"`、`routing.preset: "balanced"`、`routing.refreshAllowances: false` 与 `cache.enabled: true`，且所有需要密钥的供应商默认处于禁用状态（`enabled: false`）并使用 `env:`、`file:` 或 `hushkey:` 引用而非占位符 Key，避免原样复制后带着假 Key 启动并触发 1 小时封禁。按需启用已配置凭据的供应商，并把 `statePath` 指向私有、可写的 SQLite 文件。Windows 默认读取 `%USERPROFILE%/.config/search-toolkit/providers.json`，其他系统默认使用 `$XDG_CONFIG_HOME/search-toolkit` 或 `~/.config/search-toolkit` 下的 `providers.json`。也可通过 `--config` 或 `SEARCH_TOOLKIT_CONFIG` 指定路径。

下面这个 `providers` 条目从服务进程的环境变量读取凭据。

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

`auto` 可选 `search`、`images` 和 `fetch`，空数组只允许手动调用。用 `toolPolicy.allow` 和 `toolPolicy.deny` 限制工具。`profile` 控制工具列表的长度，HTTP 令牌策略控制每个调用方能做什么。

### 全局 HushKey 与 Monid

任意供应商的 `keys[]` 和 `billingAccounts` 均可使用 `hushkey:<SECRET_NAME>`（与 `env:`、`file:` 并列）。Search Toolkit 同时支持**共享本地 HTTP 模式**（`secrets.hushkeyUrl` 仅限回环地址 `127.0.0.1`/`localhost`/`[::1]`，配合 `secrets.hushkeyTokenFile`，对应环境变量 `SEARCH_TOOLKIT_HUSHKEY_URL` / `SEARCH_TOOLKIT_HUSHKEY_TOKEN_FILE`）以及**本地 STDIO CLI 模式**（`secrets.hushkeyCli` 或 `SEARCH_TOOLKIT_HUSHKEY_CLI`）。`hushkeyUrl` 优先于 `hushkeyCli`，并支持通过 `hushkeyFallback: "stdio"` 在连接被拒时回退本地 CLI。凭据会在供应商首次使用时通过本地双向校验管道/套接字按批惰性解析。完整配置、环境变量优先级与运行记录见[运维手册](docs/operator-guide.md#universal-hushkey-and-monid)。

Monid 固定使用官方 HTTPS 地址和 `drain` 策略。把主 Key 的引用放在备用 Key 前面，主 Key 恢复后重新优先。适配器先核对端点和零价报价，再以 `maxCost: 0` 发起运行。通过 Monid 调用 Keenable 仅作零价促销（已有 Keenable Key 时优先原生 `keenable` REST）。工作区限制会终止本次请求，已受理或受理状态不明的任务不会自动重投。`quota monid` 查询钱包，余额为零仍可使用免费端点。

## CLI

```powershell
node dist/src/cli.js search "MCP 会话管理" --mode official --domains modelcontextprotocol.io
node dist/src/cli.js search "台风预警" --mode current --freshness day --language zh-Hans --cross=false
node dist/src/cli.js images "黄山 云海"
node dist/src/cli.js fetch https://sqlite.org/wal.html --view outline
node dist/src/cli.js fetch https://sqlite.org/wal.html --find "checkpoint"
node dist/src/cli.js fetch https://sqlite.org/wal.html --section "Checkpointing"
node dist/src/cli.js fetch https://sqlite.org/wal.html --cursor c_exampleToken12345678
node dist/src/cli.js tools --provider monid
node dist/src/cli.js tools --describe monid_youtube_search
node dist/src/cli.js call monid_youtube_search '{"query":"SQLite write ahead logging","limit":5}'
node dist/src/cli.js status --verbose
node dist/src/cli.js quota monid --slot 0
node dist/src/cli.js reset --all --include-health
node dist/src/cli.js config validate --strict
node dist/src/cli.js doctor
node dist/src/cli.js state gc
node dist/src/cli.js monid reconcile
```

复杂参数可用 `--input -` 从标准输入读取，或把 `'@args.json'` 作为文件参数传入。`--json` 输出结构化结果。`migrate-config` 预览 v1 转换，`migrate-config --write` 备份后写入 v2。`probe` 会消耗真实额度。

## MCP

把 `node /absolute/path/to/dist/src/mcp-server.js --config /private/providers.json --profile curated`（或 `--profile lean`）注册到客户端。Antigravity、Codex、Claude Code、Cursor 和 Gemini CLI 的配置见[客户端接入](docs/agent-setup.md)。MCP 将正文放在 `content`，诊断信息放在 `_meta`。

### 模型读到什么

每次结果以单行紧凑路由头开头，随后是单行元信息与带例外标签的正文：

```text
[route parallel+exa | general | cross-check complete (1 corroborated)]

1. 页面标题
   https://example.com/page · Example Press · 2026-10-15 [corroborated: parallel, exa]
   摘录，过长时保留提到查询词的句子……
```

路由头在发生回退（`tried ...`）、缓存命中（`cached ...`、`stale cached ...`）、交叉检索、目录/片段视图或分页状态异常时给出简短标记，完整尝试明细保留在 `_meta.searchToolkit`（CLI `--json` 保留在 `structuredContent`）。`cancelled` 只表示本地停止等待，上游可能已经计费。`attempts` 记录供应商调用，单次调用也可能动用多把 Key，不能从 `attempts` 推算实际计费和 HTTP 请求数。缓存结果保留原始路由历史。行内标签仅在例外或交叉命中时出现：`[corroborated: ...]` 表示双索引共同命中，`[outside window]` / `[undated]` 标注时间窗外或无日期条目，`[quote unverified]` 标注精确模式未在摘录中核实引号原句，`[PDF]` 标注 PDF 链接。图片结果列出原图、缩略图、来源页和发布方。

`crossCheck: true` 会查询两个不同的检索索引，按 URL 合并。Parallel 直连、MCP 与 Vercel 算一个索引。`complete` 表示两边都返回了可用结果。`corroborated` 统计两个索引共同找到的链接数，同一篇报道仍只算一份证据。CLI 的 JSON 保留 `hits` 以及摘录所属的 `excerptProvider`。核对原句、发布日期和事件日期时应打开原文。

`fetch_auto` 支持 `view: "outline"`（返回标题目录、字数和 `@offset` 位置）、`section`（按标题匹配并含子节，未命中返回 `section-not-found` 及相近标题建议）、`find`（按关键词返回最多 8 段带标题路径和偏移的片段）、`includeLinks: true`（长页仍保留最多 50 条去重尾部链接）以及 `noCache: true`。读到足量正文的页面标为 `readable`，只有片段的页面标为 `partial`。批量结果的 `succeeded` 只统计前者，`failed` 列出读取失败的 URL。偏移到达或超过已返回文本末尾时返回 `end`。

续读被截断的单页时，优先把截断提示里的短游标 `cursor`（`c_...`，CLI 用 `--cursor`）直接传回，无需手动携带 `offset` 和 64 位 `continuation`。游标在服务端与调用主体、策略摘要、URL 和小节强绑定。历史 `offset`（`page.nextOffset`）与 `continuation`（`page.continuation`）仍兼容。返回 `changed` 时去掉分页参数从头读取。

### 路由预设

使用 `routing.preset`、`SEARCH_TOOLKIT_ROUTING_PRESET` 或令牌的 `routingPreset` 选择预设。未指定时使用 `balanced`，示例文件也选用 `balanced`。`economy` 优先考虑免 Key 渠道与免费档可再生额度（`economy` 仅作服务端预设，不能作为工具的 `quality` 参数传入）。`quality` 默认将搜索质量设为 `max`，允许慢请求延迟发起第二路检索。`thorough` 还会将读取质量设为 `max`，并自动交叉搜索。第二路可能产生额外费用。Monid 不参与并发对冲和交叉搜索。

开启 `routing.refreshAllowances: true` 后，自动请求遇到可优先使用月额度的 Keenable、Tavily 或 Firecrawl 时，服务会在后台按需读取套餐，检索无需等待。每个候选槽位以每 12 小时最多刷新一次为目标，读数最多参与 24 小时的排序。

### 缓存

普通搜索默认缓存 15 分钟，新闻 5 分钟，正文 30 分钟，以压缩格式存于 SQLite 的 `result_cache_v2` 表中，并在上游瞬时故障时支持 stale-if-error 降级复用。使用 `noCache: true`、`--no-cache`、`cache.enabled: false` 或 `SEARCH_TOOLKIT_CACHE=off` 绕过本地结果缓存。`cache-clear` 删除结果缓存。上游读取器仍可能使用旧副本。请保护状态文件，按供应商的存储条款决定是否缓存。

### 上下文成本

| Profile | 工具列表 |
| --- | --- |
| `full`（默认） | 三个统一工具、诊断工具及全部已启用的供应商工具 |
| `curated` | 统一工具、诊断工具、按需调用入口和最多 16 个专长工具（`anysearch_batch_search`、`brave_answer`、`brave_llm_context`、`brave_video_search`、`doubao_search`、`exa_answer`、`firecrawl_gov_search`、`firecrawl_map`、`grok_web_x_search`、`grok_x_search`、`keenable_time_machine_search`、`monid_x_search`、`monid_youtube_search`、`octen_broad_search`、`serper_patents`、`you_answer`） |
| `lean` | 令牌过滤前共七项，可按需用 `provider_tools` 查看参数、用 `provider_call` 调用 |

`npm run measure -- --profile lean` 可测量当前配置的启动时间和工具数，估算工具描述消耗的 token。

## Streamable HTTP

将 `SEARCH_TOOLKIT_HTTP_TOKENS_FILE` 设为只包含令牌 SHA-256 哈希和策略的私有文件，用 `node dist/src/http-server.js --config /private/providers.json` 启动。客户端携带 Bearer 令牌访问 `/mcp`。多客户端共享本地实例时可设 `SEARCH_TOOLKIT_HTTP_STATELESS=1`，远程连接使用 HTTPS。详见[令牌权限与热重载](docs/operator-guide.md#http-token-policies--admin-controls)。

## Key 轮询

`round_robin` 依次选择健康且有权限的 Key，`sticky` 持续使用当前 Key，`drain` 始终优先第一把可用 Key。不同进程通过 SQLite 共享健康状态。新鲜的额度读数只在选定候选间影响排序，绝不会提高共享工作区的实际限额。

### 套餐和单把 Key 的规则

每把 Key 可指定 `tier`、`renewable`、`account`、`allowTools` 和 `denyTools`。`paidTools` 只允许显式标为已付费的槽位。账单凭据与检索凭据分开配置。余额和失败分类见[运维手册](docs/operator-guide.md)。

## Skill

将[技能目录](skills/search-toolkit/)连同引用文件复制到客户端支持的路径。日常查询只需加载 [SKILL.md](skills/search-toolkit/SKILL.md)。

## 开发

```powershell
npm test
npm run check:invariants
npm run smoke:mcp
npm run measure
npm run eval:search -- --variants auto          # 会消耗额度
npm run smoke:http -- https://search-mcp.example.com/mcp C:/private/client-token.txt
npm pack --dry-run
```

## License

MIT
