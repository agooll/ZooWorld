import test from "node:test";
import assert from "node:assert/strict";
import { chatApiBaseUrl, readApiModelDirectory } from "./api-model-directory.ts";

test("OpenCode Go separates catalog and Chat Completions URLs, retaining every returned chat model", async () => {
  assert.equal(chatApiBaseUrl("https://opencode.ai/zen/go/v1"), "https://opencode.ai/inference/go/openai/v1");
  assert.equal(chatApiBaseUrl("https://opencode.ai/inference/openai/v1/chat/completions"), "https://opencode.ai/inference/openai/v1");
  assert.equal(chatApiBaseUrl("https://other.example/v1/"), "https://other.example/v1");
  const rows = Array.from({ length: 251 }, (_, index) => ({
    id: `model-${index}`, name: `Model ${index}`, type: "chat", limit: { output: 2000 },
  }));
  const models = await readApiModelDirectory("https://opencode.ai/inference/go/openai/v1", "fixture", async (endpoint, init) => {
    assert.equal(endpoint, "https://opencode.ai/inference/go/v1/models");
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture");
    return Response.json({ data: [...rows, rows[0], { id: "embedding", type: "embedding" }] });
  });
  assert.equal(models.length, rows.length);
  assert.deepEqual(models.at(-1), { id: "model-250", label: "Model 250", maxOutputTokens: 2000 });
});

test("Local loopback OpenAI-compatible endpoints (Ollama/LM Studio) support no-key discovery and fallback IDs", async () => {
  const models = await readApiModelDirectory("http://localhost:11434/v1/", "", async (endpoint, init) => {
    assert.equal(endpoint, "http://localhost:11434/v1/models");
    assert.equal(new Headers(init?.headers).get("authorization"), null);
    return Response.json({
      object: "list",
      data: [{ id: "qwen3:8b", owned_by: "library" }, { model: "deepseek-r1:8b" }],
    });
  });
  assert.deepEqual(models, [
    { id: "qwen3:8b", label: "qwen3:8b" },
    { id: "deepseek-r1:8b", label: "deepseek-r1:8b" },
  ]);
});

test("OpenCode Go filters -free models while OpenCode Zen keeps them", async () => {
  const goModels = await readApiModelDirectory("https://opencode.ai/inference/go/openai/v1", "fixture", async () =>
    Response.json({
      data: [
        { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", type: "chat" },
        { id: "deepseek-v4.1-flash-free", name: "DeepSeek V4.1 Flash Free", type: "chat" },
      ],
    }),
  );
  assert.deepEqual(goModels.map((m) => m.id), ["deepseek-v4.1-flash"]);

  const zenModels = await readApiModelDirectory("https://opencode.ai/inference/openai/v1", "fixture", async () =>
    Response.json({
      data: [
        { id: "deepseek-v4.1-flash-free", name: "DeepSeek V4.1 Flash Free", type: "chat" },
        { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", type: "chat" },
      ],
    }),
  );
  assert.deepEqual(zenModels.map((m) => m.id), ["deepseek-v4.1-flash-free", "claude-sonnet-5-5"]);
});

test("readApiModelDirectory detects vision capability and parses max_tokens / max_completion_tokens", async () => {
  const models = await readApiModelDirectory(
    "https://api.example.com/v1",
    "sk-test",
    "openai-compatible",
    async () => new Response(JSON.stringify({
      data: [
        { id: "deepseek-chat", max_tokens: 8192 },
        { id: "qwen-omni", capabilities: { image: true }, max_completion_tokens: 16384 },
        { id: "custom-multimodal", modalities: { input: ["text", "image"] }, max_output_tokens: 32768 },
      ],
    }), { status: 200 }),
  );
  assert.deepEqual(models, [
    { id: "deepseek-chat", label: "deepseek-chat", maxOutputTokens: 8192 },
    { id: "qwen-omni", label: "qwen-omni", maxOutputTokens: 16384, supportsVision: true },
    { id: "custom-multimodal", label: "custom-multimodal", maxOutputTokens: 32768, supportsVision: true },
  ]);
});
