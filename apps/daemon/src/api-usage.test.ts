import assert from "node:assert/strict";
import test from "node:test";
import { extractApiUsage } from "./api-usage.ts";

test("extractApiUsage parses OpenCode/Pi, OpenAI-compatible, Anthropic, and Google native API usage", () => {
  const pi = extractApiUsage({
    input: 12000,
    output: 1800,
    cacheRead: 380000,
    cacheWrite: 10000,
    reasoning: 900,
    totalTokens: 403800,
    cost: { total: 0.042 },
  });
  assert.deepEqual(pi, {
    inputTokens: 12000,
    outputTokens: 1800,
    totalTokens: 403800,
    costUsd: 0.042,
    cachedReadTokens: 380000,
    cachedWriteTokens: 10000,
    reasoningTokens: 900,
  });

  const openai = extractApiUsage({
    usage: {
      prompt_tokens: 50000,
      completion_tokens: 2400,
      total_tokens: 52400,
      prompt_tokens_details: { cached_tokens: 46000 },
      completion_tokens_details: { reasoning_tokens: 1500 },
    },
  });
  assert.deepEqual(openai, {
    inputTokens: 50000,
    outputTokens: 2400,
    totalTokens: 52400,
    cachedReadTokens: 46000,
    reasoningTokens: 1500,
  });

  const anthropic = extractApiUsage({
    input_tokens: 4200,
    output_tokens: 950,
    cache_read_input_tokens: 120000,
    cache_creation_input_tokens: 8000,
  });
  assert.equal(anthropic?.cachedReadTokens, 120000);
  assert.equal(anthropic?.cachedWriteTokens, 8000);
  assert.equal(anthropic?.totalTokens, 133150);

  const google = extractApiUsage({
    usageMetadata: {
      promptTokenCount: 20000,
      candidatesTokenCount: 1200,
      totalTokenCount: 21200,
      cachedContentTokenCount: 18000,
      thoughtsTokenCount: 700,
    },
  });
  assert.equal(google?.cachedReadTokens, 18000);
  assert.equal(google?.reasoningTokens, 700);
  assert.equal(extractApiUsage({}), undefined);
});
