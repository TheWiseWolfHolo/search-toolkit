import { PROVIDER_DEFINITIONS } from "../providers/definitions.js";

export const REST_ADAPTER_NAMES = [
  "keenable", "exa", "tavily", "firecrawl", "linkup", "perplexity",
  "querit", "serper", "tavily_keyless", "doubao", "jina", "tinyfish", "brave", "you",
  "parallel", "grok", "octen", "deepseek", "vercel_gateway", "direct_markdown", "monid",
] as const;

export type RestAdapterName = (typeof REST_ADAPTER_NAMES)[number];

/** True only for keyless-only REST adapters that forbid configured API keys. */
export function isKeylessRestAdapter(adapter: string): boolean {
  return PROVIDER_DEFINITIONS[adapter]?.pool?.isKeylessOnly === true;
}

/** True for REST adapters that can operate with an empty `keys` list (keyless-only or dual-mode). */
export function allowsEmptyKeysRestAdapter(adapter: string): boolean {
  const pool = PROVIDER_DEFINITIONS[adapter]?.pool;
  return pool?.isKeylessOnly === true || pool?.allowsEmptyKeys === true;
}
