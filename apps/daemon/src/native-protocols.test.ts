import assert from "node:assert/strict";
import test from "node:test";
import { anthropicApiBaseUrl, geminiApiBaseUrl, readApiModelDirectory } from "./api-model-directory.ts";
import { probeApiProfileConnection } from "./api-llm.ts";

test("anthropic and gemini base url normalizers handle bare and versioned URLs", () => {
  assert.equal(anthropicApiBaseUrl("https://api.anthropic.com/v1/"), "https://api.anthropic.com");
  assert.equal(anthropicApiBaseUrl("https://api.anthropic.com/v1/messages"), "https://api.anthropic.com");
  assert.equal(geminiApiBaseUrl("https://generativelanguage.googleapis.com"), "https://generativelanguage.googleapis.com/v1beta");
  assert.equal(geminiApiBaseUrl("https://generativelanguage.googleapis.com/v1beta/"), "https://generativelanguage.googleapis.com/v1beta");
  assert.equal(geminiApiBaseUrl("https://generativelanguage.googleapis.com/v1"), "https://generativelanguage.googleapis.com/v1");
});

test("readApiModelDirectory sends protocol headers and parses Anthropic and Gemini catalogs", async () => {
  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  const fakeFetch: typeof fetch = async (url, init) => {
    const rawHeaders = (init?.headers ?? {}) as Record<string, string>;
    seen.push({ url: String(url), headers: rawHeaders });
    if (String(url).includes("anthropic.com")) {
      return new Response(JSON.stringify({
        data: [{ id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5" }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      models: [
        { name: "models/embedding-001", supportedGenerationMethods: ["embedContent"] },
        { name: "models/gemini-2.5-pro", displayName: "Gemini 2.5 Pro", outputTokenLimit: 65536, supportedGenerationMethods: ["generateContent"] },
      ],
    }), { status: 200 });
  };

  const anth = await readApiModelDirectory("https://api.anthropic.com/v1", "sk-ant-test", "anthropic-messages", fakeFetch);
  assert.deepEqual(anth, [{ id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", supportsVision: true }]);
  assert.equal(seen[0]!.url, "https://api.anthropic.com/v1/models");
  assert.equal(seen[0]!.headers["x-api-key"], "sk-ant-test");
  assert.equal(seen[0]!.headers["anthropic-version"], "2023-06-01");

  const gem = await readApiModelDirectory("https://generativelanguage.googleapis.com", "gem-key", "google-generative-ai", fakeFetch);
  assert.deepEqual(gem, [{ id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", maxOutputTokens: 65536, supportsVision: true }]);
  assert.equal(seen[1]!.url, "https://generativelanguage.googleapis.com/v1beta/models");
  assert.equal(seen[1]!.headers["x-goog-api-key"], "gem-key");
});

test("probeApiProfileConnection verifies native Anthropic and Gemini generate payloads", async () => {
  const anthOk = await probeApiProfileConnection({
    protocol: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    apiKey: "sk-ant-secret-key",
    model: "claude-sonnet-4-5",
    fetchImpl: async (url, init) => {
      assert.equal(String(url), "https://api.anthropic.com/v1/messages");
      const headers = (init?.headers ?? {}) as Record<string, string>;
      assert.equal(headers["x-api-key"], "sk-ant-secret-key");
      assert.equal(headers["anthropic-version"], "2023-06-01");
      return new Response(JSON.stringify({ id: "msg_1", type: "message", content: [{ type: "text", text: "pong" }] }), { status: 200 });
    },
  });
  assert.equal(anthOk.ok, true);

  const gemOk = await probeApiProfileConnection({
    protocol: "google-generative-ai",
    baseUrl: "https://generativelanguage.googleapis.com",
    apiKey: "gemini-secret-key",
    model: "gemini-2.5-flash",
    fetchImpl: async (url, init) => {
      assert.equal(String(url), "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent");
      const headers = (init?.headers ?? {}) as Record<string, string>;
      assert.equal(headers["x-goog-api-key"], "gemini-secret-key");
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }), { status: 200 });
    },
  });
  assert.equal(gemOk.ok, true);

  const gemBadShape = await probeApiProfileConnection({
    protocol: "google-generative-ai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    apiKey: "gemini-secret-key",
    model: "gemini-2.5-flash",
    fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
  });
  assert.equal(gemBadShape.ok, false);
  assert.equal(gemBadShape.errorCategory, "upstream_error");
});
