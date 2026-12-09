export const REST_ADAPTER_NAMES = [
  "querit", "serper", "tavily_keyless", "doubao", "jina", "tinyfish", "brave", "you",
  "parallel", "grok", "octen", "deepseek", "vercel_gateway", "direct_markdown",
] as const;

export function isKeylessRestAdapter(adapter: string): boolean {
  return adapter === "direct_markdown" || adapter === "tavily_keyless";
}
