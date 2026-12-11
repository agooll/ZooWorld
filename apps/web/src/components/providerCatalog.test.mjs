import test from "node:test";
import assert from "node:assert/strict";
import { isLoopbackHostname, parsePiModelId } from "../../../../packages/protocol/api-profile-contract.mjs";
import {
  PROVIDER_DOCS_CHECKED_ON,
  PROVIDER_PRESETS,
  cloneModels,
  defaultAuthMode,
  envVarConflict,
  groupProfilesByPreset,
  matchProviderPreset,
  modelReference,
  modelsFromDrafts,
  modelsToDrafts,
  nextEnvVarName,
} from "./providerCatalog.ts";

function profile(overrides = {}) {
  return {
    id: "prof_openai",
    name: "OpenAI",
    protocol: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    models: [{ id: "gpt-6.1-sol", label: "GPT-6.1 Sol" }],
    authMode: "env",
    envVarName: "ASTER_LLM_KEY_OPENAI",
    enabled: true,
    version: 1,
    configFingerprint: "fingerprint",
    updatedAt: 1,
    ...overrides,
  };
}

test("provider catalog includes OpenCode, cloud presets, and optional-key local presets", () => {
  assert.equal(PROVIDER_DOCS_CHECKED_ON, "2026-11-14");
  assert.deepEqual(
    PROVIDER_PRESETS.map((preset) => preset.id),
    ["openai", "anthropic", "gemini", "deepseek", "openrouter", "xai", "opencode-go", "opencode-zen", "ollama", "lmstudio"],
  );
  assert.equal(PROVIDER_PRESETS.find((preset) => preset.id === "anthropic").protocol, "anthropic-messages");
  assert.equal(PROVIDER_PRESETS.find((preset) => preset.id === "gemini").protocol, "google-generative-ai");
  for (const preset of PROVIDER_PRESETS) {
    if (preset.optionalKey) {
      const parsed = new URL(preset.baseUrl);
      assert.equal(isLoopbackHostname(parsed.hostname), true, `${preset.id} optional-key URL must stay loopback`);
      assert.ok(preset.defaultKey && preset.defaultKey.length > 0);
    } else {
      assert.ok(preset.baseUrl.startsWith("https://"), `${preset.id} must use HTTPS`);
    }
    assert.ok(preset.keyUrl.startsWith("https://"), `${preset.id} must link to an official key page`);
    assert.ok(preset.docsUrl.startsWith("https://"), `${preset.id} must link to official docs`);
    assert.match(preset.envVar, /^ASTER_LLM_KEY_[A-Z0-9_]+$/);
    assert.notEqual(preset.envVar, "ASTER_LLM_KEY_DEFAULT");
    assert.ok(preset.models.length > 0);
    assert.equal(new Set(preset.models.map((model) => model.id)).size, preset.models.length);
  }
  const envVars = PROVIDER_PRESETS.map((preset) => preset.envVar);
  assert.equal(new Set(envVars).size, envVars.length);
  // 官方文档核对结果：DeepSeek 使用 deepseek-flash / deepseek-v4-pro，不再使用旧占位符。
  const deepseek = PROVIDER_PRESETS.find((preset) => preset.id === "deepseek");
  assert.equal(deepseek.baseUrl, "https://api.deepseek.com");
  assert.deepEqual(deepseek.models.map((model) => model.id), ["deepseek-flash", "deepseek-v4-pro"]);
  // OpenRouter 推荐模型包含带斜杠的完整 ID。
  assert.ok(PROVIDER_PRESETS.find((preset) => preset.id === "openrouter").models.some((model) => model.id.includes("/")));
});

test("preset matching normalizes case, trailing slashes and documented aliases only", () => {
  assert.equal(matchProviderPreset("https://API.OpenAI.com/v1/").id, "openai");
  assert.equal(matchProviderPreset("https://api.anthropic.com/v1").id, "anthropic");
  assert.equal(matchProviderPreset("https://generativelanguage.googleapis.com").id, "gemini");
  assert.equal(matchProviderPreset("https://api.deepseek.com/v1").id, "deepseek");
  assert.equal(matchProviderPreset("https://api.deepseek.com").id, "deepseek");
  assert.equal(matchProviderPreset("https://openrouter.ai/api/v1").id, "openrouter");
  assert.equal(matchProviderPreset("https://api.x.ai/v1").id, "xai");
  assert.equal(matchProviderPreset("http://127.0.0.1:11434/v1/").id, "ollama");
  assert.equal(matchProviderPreset("http://localhost:1234/v1").id, "lmstudio");
  assert.equal(matchProviderPreset("https://example.com/v1"), null);
  assert.equal(matchProviderPreset(""), null);
});

test("grouping keeps every profile for one provider and isolates unknown endpoints", () => {
  const profiles = [
    profile({ id: "prof_openai_a" }),
    profile({ id: "prof_openai_b", name: "OpenAI 工作账号" }),
    profile({ id: "prof_custom", name: "自建服务", baseUrl: "https://llm.example.com/v1", envVarName: "ASTER_LLM_KEY_CUSTOM" }),
    profile({ id: "prof_ds", name: "DeepSeek", baseUrl: "https://api.deepseek.com", envVarName: "ASTER_LLM_KEY_DEEPSEEK" }),
  ];
  const { groups, other } = groupProfilesByPreset(profiles);
  assert.deepEqual(groups.find((group) => group.preset.id === "openai").profiles.map((item) => item.id), [
    "prof_openai_a",
    "prof_openai_b",
  ]);
  assert.deepEqual(groups.find((group) => group.preset.id === "deepseek").profiles.map((item) => item.id), ["prof_ds"]);
  assert.deepEqual(other.map((item) => item.id), ["prof_custom"]);
});

test("new env var names are unique, valid and never reuse DEFAULT", () => {
  const profiles = [
    profile({ id: "prof_a", envVarName: "ASTER_LLM_KEY_OPENAI" }),
    profile({ id: "prof_b", envVarName: "ASTER_LLM_KEY_OPENAI_2" }),
  ];
  assert.equal(nextEnvVarName(profiles, "ASTER_LLM_KEY_OPENAI"), "ASTER_LLM_KEY_OPENAI_3");
  assert.equal(nextEnvVarName(profiles, "ASTER_LLM_KEY_OPENAI", "prof_a"), "ASTER_LLM_KEY_OPENAI");
  assert.equal(nextEnvVarName(profiles, "ASTER_LLM_KEY_DEEPSEEK"), "ASTER_LLM_KEY_DEEPSEEK");
  assert.equal(nextEnvVarName([], "ASTER_LLM_KEY_DEFAULT"), "ASTER_LLM_KEY_DEFAULT");
  assert.equal(envVarConflict(profiles, "aster_llm_key_openai"), profiles[0]);
  assert.equal(envVarConflict(profiles, "ASTER_LLM_KEY_OPENAI", "prof_a"), null);
  assert.equal(envVarConflict(profiles, "ASTER_LLM_KEY_OPENAI_2", "prof_b"), null);
  assert.equal(envVarConflict(profiles, "ASTER_LLM_KEY_XAI"), null);
});

test("full model references encode slashes and round-trip through parsePiModelId", () => {
  const reference = modelReference("prof_openrouter", "anthropic/claude-sonnet-5.5");
  assert.equal(reference, "pi:prof_openrouter/anthropic%2Fclaude-sonnet-5.5");
  assert.deepEqual(parsePiModelId(reference), {
    profileId: "prof_openrouter",
    modelId: "anthropic/claude-sonnet-5.5",
  });
  assert.equal(modelReference("bad id", "model"), "pi:bad id/model");
});

test("editing only the profile name preserves maxOutputTokens and labels", () => {
  const models = [
    { id: "deepseek-flash", label: "DeepSeek V4.1 Flash", maxOutputTokens: 8192 },
    { id: "deepseek-v4-pro", maxOutputTokens: 4096 },
  ];
  const drafts = modelsToDrafts(models);
  assert.deepEqual(drafts, [
    { id: "deepseek-flash", label: "DeepSeek V4.1 Flash", maxOutputTokens: "8192" },
    { id: "deepseek-v4-pro", label: "", maxOutputTokens: "4096" },
  ]);
  const result = modelsFromDrafts(drafts);
  assert.equal(result.ok, true);
  assert.deepEqual(result.models, models);
});

test("model drafts validate duplicates, blanks and output limits instead of dropping them", () => {
  assert.deepEqual(modelsFromDrafts([{ id: "a", label: "", maxOutputTokens: "" }]), {
    ok: true,
    models: [{ id: "a" }],
  });
  assert.deepEqual(modelsFromDrafts([{ id: "m", label: "M", maxOutputTokens: "" }]).models, [{ id: "m", label: "M" }]);
  assert.equal(modelsFromDrafts([]).ok, false);
  assert.equal(modelsFromDrafts([{ id: "", label: "只有名称", maxOutputTokens: "" }]).ok, false);
  assert.equal(modelsFromDrafts([{ id: "a", label: "", maxOutputTokens: "" }, { id: "a", label: "", maxOutputTokens: "" }]).ok, false);
  assert.equal(modelsFromDrafts([{ id: "a b", label: "", maxOutputTokens: "" }]).ok, false);
  assert.equal(modelsFromDrafts([{ id: "a", label: "", maxOutputTokens: "0" }]).ok, false);
  assert.equal(modelsFromDrafts([{ id: "a", label: "", maxOutputTokens: "1.5" }]).ok, false);
  assert.equal(modelsFromDrafts([{ id: "a", label: "", maxOutputTokens: "1000001" }]).ok, false);
  assert.deepEqual(modelsFromDrafts([{ id: "a", label: "", maxOutputTokens: "1000000" }]).models, [
    { id: "a", maxOutputTokens: 1000000 },
  ]);
});

test("model cloning and default auth mode never alias caller state", () => {
  const models = [{ id: "a", maxOutputTokens: 10 }];
  const cloned = cloneModels(models);
  cloned[0].maxOutputTokens = 20;
  assert.equal(models[0].maxOutputTokens, 10);
  assert.equal(defaultAuthMode(true), "desktop_keychain");
  assert.equal(defaultAuthMode(false), "env");
});

test("OpenCode Go preset points at the verified API path and paid models only", () => {
  const preset = PROVIDER_PRESETS.find((item) => item.id === "opencode-go");
  assert.ok(preset);
  assert.equal(preset.baseUrl, "https://opencode.ai/inference/go/openai/v1");
  assert.equal(preset.envVar, "ASTER_LLM_KEY_OPENCODE_GO");
  assert.equal(preset.modelsUrl, "https://opencode.ai/inference/go/v1/models");
  assert.equal(preset.checkedOn, "2026-11-19");
  assert.ok(preset.note?.includes("ACP"));
  assert.ok(!preset.models.some((model) => /-free$/.test(model.id)));
  assert.deepEqual(preset.models.map((model) => model.id), [
    "deepseek-v4.1-flash",
    "glm-5.3",
    "glm-5.3-flash",
    "mimo-v2.6-flash",
  ]);
  assert.equal(matchProviderPreset("https://opencode.ai/inference/go/openai/v1/")?.id, "opencode-go");
  assert.equal(matchProviderPreset("https://opencode.ai/zen/go/v1")?.id, "opencode-go");
  assert.equal(matchProviderPreset("https://opencode.ai/inference/openai/v1/")?.id, "opencode-zen");
});
