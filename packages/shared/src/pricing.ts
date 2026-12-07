export interface ModelPricingEntry {
  pattern: string;
  provider: string;
  inputPer1M: number;
  cachedInputPer1M: number;
  outputPer1M: number;
}

export const DEFAULT_FALLBACK_PRICING: ModelPricingEntry = {
  pattern: "default",
  provider: "openai-compatible",
  inputPer1M: 1.0,
  cachedInputPer1M: 0.25,
  outputPer1M: 4.0
};

/**
 * Reference USD pricing per 1M tokens (most-specific patterns ordered first).
 */
export const MODEL_PRICING_REGISTRY: readonly ModelPricingEntry[] = [
  { pattern: "gpt-4.1-mini", provider: "openai", inputPer1M: 0.4, cachedInputPer1M: 0.1, outputPer1M: 1.6 },
  { pattern: "gpt-4.1-nano", provider: "openai", inputPer1M: 0.1, cachedInputPer1M: 0.025, outputPer1M: 0.4 },
  { pattern: "gpt-4.1", provider: "openai", inputPer1M: 2.0, cachedInputPer1M: 0.5, outputPer1M: 8.0 },
  { pattern: "gpt-4o-mini", provider: "openai", inputPer1M: 0.15, cachedInputPer1M: 0.075, outputPer1M: 0.6 },
  { pattern: "gpt-4o", provider: "openai", inputPer1M: 2.5, cachedInputPer1M: 1.25, outputPer1M: 10.0 },
  { pattern: "o4-mini", provider: "openai", inputPer1M: 1.1, cachedInputPer1M: 0.275, outputPer1M: 4.4 },
  { pattern: "o3-mini", provider: "openai", inputPer1M: 1.1, cachedInputPer1M: 0.55, outputPer1M: 4.4 },
  { pattern: "claude-sonnet-4", provider: "anthropic", inputPer1M: 3.0, cachedInputPer1M: 0.3, outputPer1M: 15.0 },
  { pattern: "claude-3-7-sonnet", provider: "anthropic", inputPer1M: 3.0, cachedInputPer1M: 0.3, outputPer1M: 15.0 },
  { pattern: "claude-3-5-haiku", provider: "anthropic", inputPer1M: 0.8, cachedInputPer1M: 0.08, outputPer1M: 4.0 },
  { pattern: "deepseek-reasoner", provider: "deepseek", inputPer1M: 0.55, cachedInputPer1M: 0.14, outputPer1M: 2.19 },
  { pattern: "deepseek-chat", provider: "deepseek", inputPer1M: 0.27, cachedInputPer1M: 0.07, outputPer1M: 1.1 },
  { pattern: "qwen3-coder", provider: "qwen", inputPer1M: 1.0, cachedInputPer1M: 0.2, outputPer1M: 4.0 },
  { pattern: "qwen-plus", provider: "qwen", inputPer1M: 0.4, cachedInputPer1M: 0.1, outputPer1M: 1.2 },
  { pattern: "gemini-2.5-pro", provider: "google", inputPer1M: 1.25, cachedInputPer1M: 0.3125, outputPer1M: 10.0 },
  { pattern: "gemini-2.5-flash", provider: "google", inputPer1M: 0.3, cachedInputPer1M: 0.075, outputPer1M: 2.5 }
];

export interface ModelPricingLookup {
  entry: ModelPricingEntry;
  matched: boolean;
}

/** Looks up token pricing for a model ID, stripping optional provider prefixes. */
export function lookupModelPricing(model: string): ModelPricingLookup {
  const normalized = model.trim().toLowerCase();
  const shortName = normalized.includes("/") ? normalized.split("/").pop() ?? normalized : normalized;
  for (const entry of MODEL_PRICING_REGISTRY) {
    if (shortName.includes(entry.pattern) || normalized.includes(entry.pattern)) {
      return { entry, matched: true };
    }
  }
  return { entry: DEFAULT_FALLBACK_PRICING, matched: false };
}

export interface EstimateCostInput {
  model: string;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
}

export interface EstimatedCallCost {
  totalCostUsd: number;
  uncachedCostUsd: number;
  cacheSavingsUsd: number;
  pricingMatched: boolean;
}

function roundUsd(value: number): number {
  return Number(value.toFixed(6));
}

/**
 * Estimates USD cost and KV-cache savings for one LLM turn without double-billing cached tokens.
 */
export function estimateCallCostUsd(input: EstimateCostInput): EstimatedCallCost {
  const { entry, matched } = lookupModelPricing(input.model);
  const promptTokens = Math.max(0, Number.isFinite(input.promptTokens) ? input.promptTokens : 0);
  const cachedTokens = Math.min(promptTokens, Math.max(0, Number.isFinite(input.cachedTokens) ? input.cachedTokens : 0));
  const completionTokens = Math.max(0, Number.isFinite(input.completionTokens) ? input.completionTokens : 0);
  const uncachedInput = Math.max(0, promptTokens - cachedTokens);

  const uncachedCostUsd = (uncachedInput * entry.inputPer1M) / 1_000_000;
  const cachedCostUsd = (cachedTokens * entry.cachedInputPer1M) / 1_000_000;
  const outputCostUsd = (completionTokens * entry.outputPer1M) / 1_000_000;
  const cacheSavingsUsd = (cachedTokens * Math.max(0, entry.inputPer1M - entry.cachedInputPer1M)) / 1_000_000;

  return {
    totalCostUsd: roundUsd(uncachedCostUsd + cachedCostUsd + outputCostUsd),
    uncachedCostUsd: roundUsd(uncachedCostUsd),
    cacheSavingsUsd: roundUsd(cacheSavingsUsd),
    pricingMatched: matched
  };
}

/** Formats a USD monetary amount concisely for telemetry badges and eval reports. */
export function formatUsd(usd: number | undefined): string {
  if (usd === undefined || !Number.isFinite(usd) || usd <= 0) return "$0.0000";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 1) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}
