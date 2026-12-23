import type { RestAdapter } from "./base.js";
import type { REST_ADAPTER_NAMES } from "./adapter-names.js";
import { BraveAdapter } from "./providers/brave.js";
import { DeepSeekAdapter } from "./providers/deepseek.js";
import { DirectMarkdownAdapter } from "./providers/direct-markdown.js";
import { DoubaoAdapter } from "./providers/doubao.js";
import { ExaAdapter } from "./providers/exa.js";
import { FirecrawlAdapter } from "./providers/firecrawl.js";
import { GrokAdapter } from "./providers/grok.js";
import { JinaAdapter } from "./providers/jina.js";
import { KeenableAdapter } from "./providers/keenable.js";
import { LinkupAdapter } from "./providers/linkup.js";
import { MonidAdapter } from "./providers/monid.js";
import { OctenAdapter } from "./providers/octen.js";
import { ParallelAdapter } from "./providers/parallel.js";
import { PerplexityAdapter } from "./providers/perplexity.js";
import { QueritAdapter } from "./providers/querit.js";
import { SerperAdapter } from "./providers/serper.js";
import { TavilyAdapter } from "./providers/tavily.js";
import { TavilyKeylessAdapter } from "./providers/tavily-keyless.js";
import { TinyfishAdapter } from "./providers/tinyfish.js";
import { VercelGatewayAdapter } from "./providers/vercel-gateway.js";
import { YouAdapter } from "./providers/you.js";

export {
  BraveAdapter, DeepSeekAdapter, DirectMarkdownAdapter, DoubaoAdapter, ExaAdapter, FirecrawlAdapter,
  GrokAdapter, JinaAdapter, KeenableAdapter, LinkupAdapter, MonidAdapter, OctenAdapter, ParallelAdapter,
  PerplexityAdapter, QueritAdapter, SerperAdapter, TavilyAdapter, TavilyKeylessAdapter, TinyfishAdapter,
  VercelGatewayAdapter, YouAdapter,
};

const ADAPTERS = {
  keenable: () => new KeenableAdapter(),
  exa: () => new ExaAdapter(),
  tavily: () => new TavilyAdapter(),
  firecrawl: () => new FirecrawlAdapter(),
  linkup: () => new LinkupAdapter(),
  perplexity: () => new PerplexityAdapter(),
  monid: () => new MonidAdapter(),
  querit: () => new QueritAdapter(),
  serper: () => new SerperAdapter(),
  tavily_keyless: () => new TavilyKeylessAdapter(),
  doubao: () => new DoubaoAdapter(),
  jina: () => new JinaAdapter(),
  tinyfish: () => new TinyfishAdapter(),
  brave: () => new BraveAdapter(),
  you: () => new YouAdapter(),
  parallel: () => new ParallelAdapter(),
  grok: () => new GrokAdapter(),
  octen: () => new OctenAdapter(),
  deepseek: () => new DeepSeekAdapter(),
  vercel_gateway: () => new VercelGatewayAdapter(),
  direct_markdown: () => new DirectMarkdownAdapter(),
} satisfies Record<(typeof REST_ADAPTER_NAMES)[number], () => RestAdapter>;

export { REST_ADAPTER_NAMES } from "./adapter-names.js";

export function adapterFor(name: string): RestAdapter {
  if (!Object.hasOwn(ADAPTERS, name)) throw new Error(`Unknown REST adapter: ${name}`);
  const factory = ADAPTERS[name as keyof typeof ADAPTERS];
  return factory();
}
