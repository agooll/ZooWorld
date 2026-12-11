import test from "node:test";
import assert from "node:assert/strict";
import {
  APPEARANCE_PALETTE_VERSION,
  SETTINGS_EXPORT_KIND,
  SETTINGS_EXPORT_VERSION,
  buildSettingsExportPayload,
  exportFileName,
  normalizeAppearancePrefs,
  parseSettingsImport,
  resolveEffectiveTheme,
} from "./settingsPrefs.ts";

const now = new Date("2026-11-20T03:00:00.000Z");

test("导出载荷包含默认模型、档案元数据与机器人模型", () => {
  const payload = buildSettingsExportPayload({
    preferredModel: "google/gemini-2.5-flash",
    profiles: [
      {
        name: "团队 OpenAI",
        protocol: "openai",
        baseUrl: "https://api.openai.com/v1",
        enabled: true,
        models: [{ id: "gpt-5", label: "GPT-5" }],
      },
    ],
    bots: [{ name: "Aster", model: "google/gemini-2.5-flash" }],
    now,
  });
  assert.equal(payload.kind, SETTINGS_EXPORT_KIND);
  assert.equal(payload.version, SETTINGS_EXPORT_VERSION);
  assert.equal(payload.exportedAt, now.toISOString());
  assert.equal(payload.settings.userPreferredDefaultModel, "google/gemini-2.5-flash");
  assert.deepEqual(payload.profiles[0]?.models, ["gpt-5"]);
  assert.equal(payload.bots[0]?.model, "google/gemini-2.5-flash");
});

test("导出内容不包含任何密钥字段", () => {
  const payload = buildSettingsExportPayload({
    profiles: [
      { name: "本地", protocol: "openai", baseUrl: "http://localhost:1/v1", enabled: true, models: [{ id: "m" }] },
    ],
    bots: [],
    now,
  });
  const text = JSON.stringify(payload).toLowerCase();
  for (const word of ["apikey", "api_key", "secret", "token", "password"]) {
    assert.equal(text.includes(word), false, `导出中不应出现 ${word}`);
  }
});

test("重新导入导出的文件得到同一份设置", () => {
  const payload = buildSettingsExportPayload({
    preferredModel: "opencode-go/crouton-alpha-free",
    profiles: [],
    bots: [{ name: "Aster", model: "opencode-go/crouton-alpha-free" }],
    now,
  });
  const roundTrip = parseSettingsImport(JSON.stringify(payload));
  assert.deepEqual(roundTrip, payload);
});

test("导入会拒绝非 Zoo World 文件和坏 JSON", () => {
  assert.throws(() => parseSettingsImport("{"), /有效的 JSON/);
  assert.throws(() => parseSettingsImport(JSON.stringify({ kind: "other" })), /Zoo World 导出/);
  assert.throws(
    () => parseSettingsImport(JSON.stringify({ kind: SETTINGS_EXPORT_KIND, version: 99, settings: {} })),
    /不支持的文件版本/,
  );
  assert.throws(
    () => parseSettingsImport(JSON.stringify({ kind: SETTINGS_EXPORT_KIND, version: SETTINGS_EXPORT_VERSION })),
    /缺少 settings/,
  );
});

test("导入会丢弃结构不合法的档案与机器人条目", () => {
  const payload = parseSettingsImport(
    JSON.stringify({
      kind: SETTINGS_EXPORT_KIND,
      version: SETTINGS_EXPORT_VERSION,
      exportedAt: "2026-11-20T03:00:00.000Z",
      settings: { userPreferredDefaultModel: "x/y" },
      profiles: [{ name: "ok", models: ["a"] }, { name: "bad" }, null],
      bots: [{ name: "Aster", model: "x/y" }, { model: "no-name" }],
    }),
  );
  assert.equal(payload.profiles.length, 1);
  assert.equal(payload.profiles[0]?.name, "ok");
  assert.equal(payload.bots.length, 1);
  assert.equal(payload.settings.userPreferredDefaultModel, "x/y");
});

test("旧调色板偏好升级后回到新的浅色主题，保留密度与减少动画", () => {
  const migrated = normalizeAppearancePrefs({ theme: "dark", density: "compact", reduceMotion: true, paletteVersion: 2 });
  assert.deepEqual(migrated, { theme: "light", density: "compact", reduceMotion: true });
  const untouched = normalizeAppearancePrefs({ theme: "dark", density: "comfortable", reduceMotion: false });
  assert.deepEqual(untouched, { theme: "light", density: "comfortable", reduceMotion: false });
});

test("当前调色板版本下保留用户选过的主题", () => {
  assert.equal(normalizeAppearancePrefs({ theme: "dark", paletteVersion: APPEARANCE_PALETTE_VERSION }).theme, "dark");
  assert.equal(normalizeAppearancePrefs({ theme: "system", paletteVersion: APPEARANCE_PALETTE_VERSION }).theme, "system");
  assert.equal(normalizeAppearancePrefs({ theme: "bogus", paletteVersion: APPEARANCE_PALETTE_VERSION }).theme, "light");
  assert.deepEqual(normalizeAppearancePrefs(null), { theme: "light", density: "comfortable", reduceMotion: false });
});

test("导出文件名带日期", () => {
  assert.equal(exportFileName(now), "aster-settings-2026-11-20.json");
});

test("主题解析支持浅色、深色与跟随系统", () => {
  assert.equal(resolveEffectiveTheme("dark", true), "dark");
  assert.equal(resolveEffectiveTheme("light", false), "light");
  assert.equal(resolveEffectiveTheme("system", true), "light");
  assert.equal(resolveEffectiveTheme("system", false), "dark");
});

test("完整导出与导入保留非秘密档案和机器人扩展元数据", () => {
  const payload = buildSettingsExportPayload({
    preferredModel: "pi:p1/m1",
    profiles: [
      {
        name: "自定义接口",
        protocol: "openai-compatible",
        baseUrl: "https://example.com/v1",
        enabled: true,
        authMode: "env",
        envVarName: "ASTER_CUSTOM_KEY",
        models: [{ id: "m1" }],
      },
    ],
    bots: [
      {
        name: "架构师",
        model: "pi:p1/m1",
        instructions: "先给出方案再写代码",
        avatar: "建",
        roleDescription: "系统设计助手",
      },
    ],
    now,
  });
  const roundTrip = parseSettingsImport(JSON.stringify(payload));
  assert.equal(roundTrip.profiles[0]?.authMode, "env");
  assert.equal(roundTrip.profiles[0]?.envVarName, "ASTER_CUSTOM_KEY");
  assert.equal(roundTrip.bots[0]?.instructions, "先给出方案再写代码");
  assert.equal(roundTrip.bots[0]?.roleDescription, "系统设计助手");
});
