import type { ProviderConfig } from "../types.js";

export const DEFAULT_HOST_MODEL = "nvidia/nemotron-3.5-lightning-free";
const PARALLEL_PROMO_END = Date.UTC(2027, 1, 1);

export function isVercelParallelFree(config: ProviderConfig | undefined): boolean {
  const model = config?.options?.model;
  const fallbackModels = config?.options?.fallbackModels;
  return isVercelParallelPromotionActive()
    && (typeof model !== "string" || !model.trim() || model.trim() === DEFAULT_HOST_MODEL)
    && (!Array.isArray(fallbackModels) || fallbackModels.every((entry) => !String(entry ?? "").trim()));
}

export function isVercelParallelPromotionActive(): boolean {
  return Date.now() < PARALLEL_PROMO_END;
}
