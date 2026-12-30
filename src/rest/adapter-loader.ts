import type { RestAdapterName } from "./adapter-names.js";
import type { RestAdapter } from "./base.js";

const ADAPTER_LOADERS = {
  keenable: async () => new (await import("./providers/keenable.js")).KeenableAdapter(),
  exa: async () => new (await import("./providers/exa.js")).ExaAdapter(),
  tavily: async () => new (await import("./providers/tavily.js")).TavilyAdapter(),
  firecrawl: async () => new (await import("./providers/firecrawl.js")).FirecrawlAdapter(),
  linkup: async () => new (await import("./providers/linkup.js")).LinkupAdapter(),
  perplexity: async () => new (await import("./providers/perplexity.js")).PerplexityAdapter(),
  monid: async () => new (await import("./providers/monid.js")).MonidAdapter(),
  querit: async () => new (await import("./providers/querit.js")).QueritAdapter(),
  serper: async () => new (await import("./providers/serper.js")).SerperAdapter(),
  tavily_keyless: async () => new (await import("./providers/tavily-keyless.js")).TavilyKeylessAdapter(),
  doubao: async () => new (await import("./providers/doubao.js")).DoubaoAdapter(),
  jina: async () => new (await import("./providers/jina.js")).JinaAdapter(),
  tinyfish: async () => new (await import("./providers/tinyfish.js")).TinyfishAdapter(),
  brave: async () => new (await import("./providers/brave.js")).BraveAdapter(),
  you: async () => new (await import("./providers/you.js")).YouAdapter(),
  parallel: async () => new (await import("./providers/parallel.js")).ParallelAdapter(),
  grok: async () => new (await import("./providers/grok.js")).GrokAdapter(),
  octen: async () => new (await import("./providers/octen.js")).OctenAdapter(),
  deepseek: async () => new (await import("./providers/deepseek.js")).DeepSeekAdapter(),
  vercel_gateway: async () => new (await import("./providers/vercel-gateway.js")).VercelGatewayAdapter(),
  direct_markdown: async () => new (await import("./providers/direct-markdown.js")).DirectMarkdownAdapter(),
} satisfies Record<RestAdapterName, () => Promise<RestAdapter>>;

export async function loadAdapter(name: string): Promise<RestAdapter> {
  if (!Object.hasOwn(ADAPTER_LOADERS, name)) throw new Error(`Unknown REST adapter: ${name}`);
  const loader = ADAPTER_LOADERS[name as RestAdapterName];
  return loader();
}
