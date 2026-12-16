import type { UsageInfo } from "../../../packages/protocol/src/index.ts";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function numberField(record: Record<string, unknown> | undefined, names: readonly string[]): number | undefined {
  if (!record) return undefined;
  for (const name of names) {
    const value = record[name];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

/**
 * 统一提取 OpenCode API / Pi RPC / OpenAI-compatible / Anthropic / Google 原生 API 的真实用量字段，
 * 包括 input/output/total、cache read/write、reasoning(thinking) 与 cost，无需经由 ACP。
 */
export function extractApiUsage(value: unknown): UsageInfo | undefined {
  const root = asRecord(value);
  if (!root) return undefined;
  const nested = asRecord(root.usage) ?? asRecord(root.usageMetadata) ?? root;
  const promptDetails = asRecord(nested.prompt_tokens_details) ?? asRecord(nested.input_tokens_details) ?? asRecord(nested.promptTokensDetails);
  const completionDetails = asRecord(nested.completion_tokens_details) ?? asRecord(nested.output_tokens_details) ?? asRecord(nested.completionTokensDetails);
  const cacheObj = asRecord(nested.cache);
  const costObj = asRecord(nested.cost);

  const inputTokens = numberField(nested, [
    "inputTokens",
    "input_tokens",
    "input",
    "promptTokens",
    "prompt_tokens",
    "promptTokenCount",
  ]);
  const outputTokens = numberField(nested, [
    "outputTokens",
    "output_tokens",
    "output",
    "completionTokens",
    "completion_tokens",
    "candidatesTokenCount",
  ]);
  const cachedReadTokens =
    numberField(nested, [
      "cachedReadTokens",
      "cached_read_tokens",
      "cacheReadTokens",
      "cacheRead",
      "cache_read",
      "cache_read_input_tokens",
      "cachedInputTokens",
      "cached_input_tokens",
      "cachedContentTokenCount",
    ]) ??
    numberField(cacheObj, ["read", "readTokens", "read_tokens"]) ??
    numberField(promptDetails, ["cached_tokens", "cachedTokens"]);

  const cachedWriteTokens =
    numberField(nested, [
      "cachedWriteTokens",
      "cached_write_tokens",
      "cacheWriteTokens",
      "cacheWrite",
      "cache_write",
      "cache_creation_input_tokens",
      "cacheCreationInputTokens",
    ]) ??
    numberField(cacheObj, ["write", "writeTokens", "write_tokens"]) ??
    numberField(promptDetails, ["cache_creation_tokens", "cacheCreationTokens"]);

  const reasoningTokens =
    numberField(nested, [
      "reasoningTokens",
      "reasoning_tokens",
      "reasoning",
      "thinkingTokens",
      "thinking_tokens",
      "thoughtsTokenCount",
    ]) ??
    numberField(completionDetails, ["reasoning_tokens", "reasoningTokens", "thinking_tokens", "thinkingTokens"]);

  const rawTotal = numberField(nested, ["totalTokens", "total_tokens", "total", "totalTokenCount"]);
  const totalTokens = rawTotal ?? (
    inputTokens !== undefined || outputTokens !== undefined
      ? (inputTokens ?? 0) + (outputTokens ?? 0) + (cachedReadTokens ?? 0) + (cachedWriteTokens ?? 0)
      : undefined
  );

  const costUsd =
    numberField(nested, ["costUsd", "cost_usd", "cost", "totalCost", "total_cost"]) ??
    numberField(costObj, ["total", "totalUsd", "usd"]);

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    totalTokens === undefined &&
    costUsd === undefined &&
    cachedReadTokens === undefined &&
    cachedWriteTokens === undefined &&
    reasoningTokens === undefined
  ) {
    return undefined;
  }

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}
