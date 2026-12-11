import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SETTINGS_LOCATION,
  SETTINGS_PAGES,
  buildAuthEnvGrantCommand,
  canRestoreDaemonDefault,
  canUseDesktopKeychain,
  classifyAccessOrigin,
  connectionCheckLabel,
  filterModelGroups,
  formatApiModelsText,
  groupModelsByProvider,
  hasPendingModelChoice,
  isPiModelId,
  isConnectionEpochCurrent,
  matchesSettingQuery,
  normalizeSectionId,
  parseApiModelsText,
  preferredModelValue,
  sameSettingsLocation,
  searchSettings,
  settingsTabLabel,
} from "./settingsModel.ts";

const models = [
  { id: "opencode-go/a", label: "A", provider: "opencode-go" },
  { id: "opencode-go/b", label: "B", provider: "opencode-go", free: true },
  { id: "zen/c", label: "C", provider: "opencode-zen" },
  { id: "custom/d", label: "D", provider: "custom-provider" },
  { id: "empty/e", label: "E", provider: "" },
];

test("provider groups keep real ids and model order", () => {
  const groups = groupModelsByProvider(models);
  assert.deepEqual(groups.map((group) => group.id), [
    "未标注",
    "custom-provider",
    "opencode-go",
    "opencode-zen",
  ]);
  assert.deepEqual(groups.find((group) => group.id === "opencode-go").models.map((model) => model.id), [
    "opencode-go/a",
    "opencode-go/b",
  ]);
  assert.equal(groups.find((group) => group.id === "custom-provider").models[0].id, "custom/d");
});

test("preferred model only wins while it is in the discovered catalog", () => {
  const base = {
    instanceId: "opencode",
    displayName: "OpenCode",
    available: true,
    defaultModel: "opencode-go/a",
    models,
  };
  assert.equal(preferredModelValue({ ...base, preferredDefaultModel: "opencode-go/b" }), "opencode-go/b");
  assert.equal(preferredModelValue({ ...base, preferredDefaultModel: "missing/model" }), "opencode-go/a");
  assert.equal(preferredModelValue(base), "opencode-go/a");
});

test("access origin stays pure and classifies loopback, LAN and public ranges", () => {
  const loopback = classifyAccessOrigin("http://localhost:5199/settings?token=secret#frag");
  assert.equal(loopback.kind, "loopback");
  assert.equal(loopback.origin, "http://localhost:5199");
  assert.ok(!loopback.origin.includes("secret"));
  assert.ok(!loopback.origin.includes("#"));

  assert.equal(classifyAccessOrigin("http://127.0.0.1:8787").kind, "loopback");
  assert.equal(classifyAccessOrigin("http://192.168.1.20:5199/").kind, "lan");
  assert.equal(classifyAccessOrigin("http://10.2.3.4/").kind, "lan");
  assert.equal(classifyAccessOrigin("http://172.20.0.1/").kind, "lan");
  assert.equal(classifyAccessOrigin("https://172.32.0.1/").kind, "public-https");
  assert.equal(classifyAccessOrigin("https://aster.example/app?x=1").kind, "public-https");
  assert.equal(classifyAccessOrigin("http://aster.example/").kind, "public-http");
  assert.equal(classifyAccessOrigin("file:///tmp/index.html").kind, "invalid");
  assert.equal(classifyAccessOrigin("not a url").kind, "invalid");
});

test("settings search matches labels and keywords, ignoring case and whitespace", () => {
  assert.equal(matchesSettingQuery("", "模型提供商", ["provider"]), true);
  assert.equal(matchesSettingQuery("  API ", "API 密钥", ["key"]), true);
  assert.equal(matchesSettingQuery("provider", "模型提供商", ["provider"]), true);
  assert.equal(matchesSettingQuery("执行端", "执行端与数据", ["daemon"]), true);
  assert.equal(matchesSettingQuery("不存在的分组", "通用", ["来源"]), false);
});

test("first pin of the current default is a pending choice", () => {
  // 没有已存偏好时，即使选中的就是执行端默认模型，也必须允许保存。
  assert.equal(hasPendingModelChoice(undefined, "opencode-go/a"), true);
  assert.equal(hasPendingModelChoice(undefined, ""), false);
  // 已存偏好与选择一致时没有待保存内容。
  assert.equal(hasPendingModelChoice("opencode-go/a", "opencode-go/a"), false);
  assert.equal(hasPendingModelChoice("opencode-go/a", "opencode-go/b"), true);
  // 偏好失效时，用当前回退值替换旧偏好也应视为待保存。
  assert.equal(hasPendingModelChoice("missing/model", "opencode-go/a"), true);
});

test("restore action depends on a stored preference, not the model catalog", () => {
  assert.equal(canRestoreDaemonDefault("opencode-go/a"), true);
  assert.equal(canRestoreDaemonDefault(undefined), false);
  assert.equal(canRestoreDaemonDefault(""), false);
});

test("model search filters by label, id and provider and drops empty groups", () => {
  const groups = groupModelsByProvider(models);
  const byLabel = filterModelGroups(groups, " zen ");
  assert.deepEqual(byLabel.map((group) => group.id), ["opencode-zen"]);
  assert.deepEqual(byLabel[0].models.map((model) => model.id), ["zen/c"]);

  const byProvider = filterModelGroups(groups, "OPENCODE-GO");
  assert.deepEqual(byProvider.map((group) => group.id), ["opencode-go"]);
  assert.equal(byProvider[0].models.length, 2);

  assert.deepEqual(filterModelGroups(groups, "no-such-model"), []);
  assert.equal(filterModelGroups(groups, "").length, groups.length);
});

test("desktop keychain is enabled strictly for local desktop with apiKeys bridge", () => {
  assert.equal(canUseDesktopKeychain(null, undefined), false);
  assert.equal(canUseDesktopKeychain({ mode: "remote" }, { apiKeys: {} }), false);
  assert.equal(canUseDesktopKeychain({ mode: "local" }, undefined), false);
  assert.equal(canUseDesktopKeychain({ mode: "local" }, {}), false);
  assert.equal(canUseDesktopKeychain({ mode: "local" }, { apiKeys: {} }), true);
});

test("API model parsing, identification and auth-env preview exclude secrets", () => {
  assert.equal(isPiModelId("pi:prof_1/deepseek-chat"), true);
  assert.equal(isPiModelId("pi:broken"), true);
  assert.equal(isPiModelId("opencode-go/a"), false);

  const specs = parseApiModelsText("deepseek-chat | DeepSeek V3\ndeepseek-chat\n  deepseek-reasoner  \n");
  assert.deepEqual(specs, [
    { id: "deepseek-chat", label: "DeepSeek V3" },
    { id: "deepseek-reasoner" },
  ]);
  assert.equal(formatApiModelsText(specs), "deepseek-chat | DeepSeek V3\ndeepseek-reasoner");

  const cmd = buildAuthEnvGrantCommand({
    profileId: "prof_1",
    origin: "https://aster.example",
    workerInstanceId: "worker-uuid-1",
    baseUrl: "https://api.deepseek.com/v1",
    envVarName: "ASTER_LLM_KEY_DEEPSEEK",
  });
  assert.ok(cmd.includes("auth-env grant"));
  assert.ok(cmd.includes("ASTER_LLM_KEY_DEEPSEEK"));
  assert.ok(!cmd.includes("sk-"));
});

test("settings navigation collapses 17 legacy entries into five pages with in-page tabs", () => {
  assert.deepEqual(SETTINGS_PAGES.map((page) => page.id), ["device", "ai", "usage", "transfer", "appearance"]);
  assert.deepEqual(SETTINGS_PAGES.map((page) => page.label), ["本机与设备", "AI 与机器人", "用量与数据", "导入与导出", "外观"]);
  // 只有单一子视图的页面不渲染页签条。
  assert.equal(SETTINGS_PAGES.find((page) => page.id === "transfer").tabs.length, 1);
  assert.equal(SETTINGS_PAGES.find((page) => page.id === "ai").tabs.length, 5);

  const expected = {
    computer: ["device", "control"],
    desktop: ["device", "control"],
    account: ["device", "access"],
    devices: ["device", "mobile"],
    mobile: ["device", "mobile"],
    ai: ["ai", "models"],
    models: ["ai", "models"],
    providers: ["ai", "providers"],
    vault: ["ai", "vault"],
    you: ["ai", "bots"],
    spend: ["usage", "usage"],
    billing: ["usage", "usage"],
    data: ["usage", "data"],
    runtime: ["usage", "data"],
    transfer: ["transfer", "transfer"],
    app: ["appearance", "appearance"],
    general: ["appearance", "appearance"],
  };
  // 17 个旧入口逐一断言，避免深链跳错页或落错子视图。
  assert.equal(Object.keys(expected).length, 17);
  for (const [id, pair] of Object.entries(expected)) {
    const location = normalizeSectionId(id);
    assert.deepEqual([location.page, location.tab], pair, `legacy id ${id}`);
    assert.equal(location.anchor, undefined, `legacy id ${id} 不带页内锚点`);
  }
  // 默认/未知入口落在普通设置页。
  assert.deepEqual(normalizeSectionId("channels"), { page: "ai", tab: "channels" });
  assert.deepEqual(normalizeSectionId(undefined), DEFAULT_SETTINGS_LOCATION);
  assert.deepEqual(normalizeSectionId("nope"), DEFAULT_SETTINGS_LOCATION);
  assert.deepEqual(DEFAULT_SETTINGS_LOCATION, { page: "appearance", tab: "appearance" });
  assert.equal(settingsTabLabel("ai", "providers"), "AI 提供方");
  assert.equal(sameSettingsLocation({ page: "ai", tab: "vault" }, { page: "ai", tab: "vault" }), true);
  assert.equal(sameSettingsLocation({ page: "ai", tab: "vault" }, { page: "ai", tab: "providers" }), false);
});

test("settings search targets real subviews, including two tabs of the same page", () => {
  const hit = (query) => {
    const hits = searchSettings(query);
    assert.ok(hits.length > 0, `「${query}」应有命中`);
    return hits[0];
  };

  // 关键词逐一落到承载事实的页内位置。
  assert.deepEqual([hit("密钥").page, hit("密钥").tab], ["ai", "providers"]);
  assert.equal(hit("密钥").anchor, "provider-keys");
  assert.deepEqual([hit("保险箱").page, hit("保险箱").tab], ["ai", "vault"]);
  assert.equal(hit("保险箱").anchor, "vault-status");
  assert.deepEqual([hit("机器人").page, hit("机器人").tab], ["ai", "bots"]);
  assert.equal(hit("机器人").anchor, "bot-models");
  assert.deepEqual([hit("手机").page, hit("手机").tab], ["device", "mobile"]);
  assert.equal(hit("手机").anchor, "mobile-access");
  assert.deepEqual([hit("账单").page, hit("账单").tab], ["usage", "usage"]);
  assert.equal(hit("账单").anchor, "usage-summary");
  assert.deepEqual([hit("更新").page, hit("更新").tab], ["device", "control"]);
  assert.equal(hit("更新").anchor, "device-update");
  assert.deepEqual([hit("账号").page, hit("账号").tab], ["device", "access"]);
  assert.equal(hit("账号").anchor, "device-access");

  // 同一主页面内不同子视图必须解析成不同目标，不能只切到页面默认子视图。
  const vault = searchSettings("保险箱");
  const bots = searchSettings("机器人");
  assert.equal(vault[0].page, bots[0].page);
  assert.notEqual(vault[0].tab, bots[0].tab);

  // 页面级与数据/用量同页不同子视图。
  const data = searchSettings("数据状态");
  assert.equal(data[0].page, "usage");
  assert.equal(data[0].tab, "data");
  assert.equal(searchSettings("导入").at(0).tab, "transfer");
  assert.equal(searchSettings("飞书").at(0).tab, "channels");
  assert.equal(searchSettings("QQ邮箱").at(0).tab, "channels");
  assert.equal(searchSettings("钉钉").at(0).tab, "channels");
  assert.equal(searchSettings("减少动画").at(0).page, "appearance");

  // 大小写与空白不影响命中；空查询与无匹配返回空数组，且搜索本身不产生写操作。
  assert.equal(searchSettings("  DEEPSEEK  ")[0].tab, "providers");
  assert.deepEqual(searchSettings(""), []);
  assert.deepEqual(searchSettings("   "), []);
  assert.deepEqual(searchSettings("不存在的设置项"), []);
  // 未提供的套餐/续费引导不得作为搜索入口。
  assert.deepEqual(searchSettings("套餐"), []);
  assert.deepEqual(searchSettings("续费"), []);
});

test("stale connection probe result is discarded after a key change", () => {
  const epochs = { profile: 0 };
  assert.equal(isConnectionEpochCurrent(epochs.profile, 0), true);
  // 保存新密钥会推进世代，旧密钥的在途回包必须作废。
  epochs.profile += 1;
  assert.equal(isConnectionEpochCurrent(epochs.profile, 0), false);
  assert.equal(isConnectionEpochCurrent(epochs.profile, 1), true);
  assert.equal(isConnectionEpochCurrent(undefined, 0), true);
});

test("connection check stays invalid after config change or daemon loss", () => {
  const profile = { configFingerprint: "fp-1" };
  const ok = { state: "ok", fingerprint: "fp-1", checkedAt: 1 };
  assert.equal(connectionCheckLabel(undefined, profile, true).text, "连接未验证");
  assert.equal(connectionCheckLabel(ok, profile, true).text, "连接已验证");
  assert.equal(connectionCheckLabel(ok, { configFingerprint: "fp-2" }, true).text, "连接未验证");
  assert.equal(connectionCheckLabel(ok, profile, false).text, "连接未验证");
  assert.equal(connectionCheckLabel({ state: "testing", fingerprint: "fp-1", checkedAt: 1 }, profile, true).text, "连接验证中…");
  assert.equal(
    connectionCheckLabel({ state: "error", fingerprint: "fp-1", category: "unauthorized", checkedAt: 1 }, profile, true).text,
    "连接失败 · 密钥无效",
  );
  assert.equal(
    connectionCheckLabel({ state: "error", fingerprint: "fp-1", category: "forbidden_model", checkedAt: 1 }, profile, true).text,
    "连接失败 · 该模型禁止 API 直连",
  );
  assert.equal(
    connectionCheckLabel({ state: "error", fingerprint: "fp-1", category: "upstream_error", checkedAt: 1 }, profile, true).text,
    "连接失败 · 响应不是有效结果",
  );
});
