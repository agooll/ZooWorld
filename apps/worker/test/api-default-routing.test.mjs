import test from "node:test";
import assert from "node:assert/strict";
import {
  BOT_AVATAR_PRESETS,
  botAvatarLabel,
  isUnassignedOrLegacyAvatar,
  isValidBrowserRemoteInput,
  pickUniqueBotAvatar,
  resolveBotAvatarTone,
} from "../../../packages/protocol/src/index.ts";
import {
  availableModels,
  defaultModelFallback,
  engine,
  saveUserSettings,
  syncDefaultBotsToApiModel,
  userSettings,
} from "../src/workspace-service.ts";

function createFakeWorkspaceHost(options = {}) {
  const meta = new Map(Object.entries(options.meta ?? {}));
  const published = [];
  const bots = (options.bots ?? []).map((item) => ({ ...item }));
  const threads = (options.threads ?? []).map((item) => ({ ...item }));
  const profiles = options.profiles ?? [];
  const onlineDaemons = options.onlineDaemons ?? [{ id: "d1" }];

  return {
    published,
    bots,
    threads,
    meta,
    env: {},
    sql: {
      exec(sqlText, ...values) {
        if (sqlText.startsWith("UPDATE bots SET model = ? WHERE id = ?")) {
          const [model, botId] = values;
          const target = bots.find((b) => b.id === botId);
          if (target) target.model = model;
        } else if (sqlText.startsWith("UPDATE threads SET model = ? WHERE bot_id = ?")) {
          const [model, botId] = values;
          for (const thread of threads) {
            if (thread.botId === botId && thread.followsBotModel !== false) {
              thread.model = model;
            }
          }
        }
      },
    },
    query(sqlText, ...values) {
      if (sqlText.includes("FROM threads WHERE bot_id = ?")) {
        const [botId] = values;
        return threads.filter((t) => t.botId === botId && t.followsBotModel !== false);
      }
      return [];
    },
    one() { return undefined; },
    metaGet(key) { return meta.get(key); },
    metaSet(key, value) { meta.set(key, value); },
    publish(kind, payload) { published.push({ kind, payload }); },
    workerInstanceId() { return "worker-1"; },
    allApiProfiles() { return profiles; },
    apiProfile(id) { return profiles.find((p) => p.id === id); },
    onlineDaemonRows() { return onlineDaemons; },
    readyDaemonsForProfile(profileId) {
      return options.readyProfileIds?.includes(profileId)
        ? [{ daemonId: "d1", connectionEpoch: 1 }]
        : [];
    },
    listAcpEngines() { return []; },
    daemonSupports(cap) { return cap === "pi.rpc.v1"; },
    anyOnlineDaemonSupports(cap) { return cap === "pi.rpc.v1"; },
    daemonStatus() { return { online: onlineDaemons.length > 0, count: onlineDaemons.length, busy: false }; },
    allBots() { return bots; },
    botById(id) { return bots.find((b) => b.id === id); },
    defaultBot() { return bots[0]; },
    defaultBotId() { return bots[0]?.id; },
    botForThread(t) { return bots.find((b) => b.id === t.botId); },
    rooms() { return []; },
    room() { return undefined; },
    threadFromRow(row) { return row; },
    thread(id) { return threads.find((t) => t.id === id); },
    messages() { return []; },
    approvals() { return []; },
    allPendingApprovals() { return []; },
    approvalGrants() { return []; },
    answerApproval() { throw new Error("not implemented"); },
    recordTrace() {},
    turn() { return undefined; },
    latestTurn() { return undefined; },
    turns() { return []; },
    queuedTurns() { return []; },
    queueBlockedTurn() { return undefined; },
    routines() { return []; },
    goals() { return []; },
    memoriesForThread() { return []; },
    memories() { return []; },
    proposedMemories() { return []; },
    traces() { return []; },
  };
}

const OPENCODE_PROFILE = {
  id: "prof-opencode",
  name: "OpenCode Zen",
  protocol: "openai-compatible",
  baseUrl: "https://opencode.ai/zen/v1",
  enabled: true,
  authMode: "desktop_keychain",
  configFingerprint: "fp-1",
  version: 1,
  updatedAt: 1,
  models: [
    { id: "gpt-5.3", label: "GPT 5.3" },
    { id: "deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash" },
  ],
};

test("availableModels and engine prioritize ready OpenCode API models while keeping ACP available", () => {
  const host = createFakeWorkspaceHost({
    profiles: [OPENCODE_PROFILE],
    readyProfileIds: ["prof-opencode"],
    meta: {
      defaultModel: "opencode-go/deepseek-v4.1-flash",
      models: [
        { id: "opencode-go/deepseek-v4.1-flash", label: "ACP DeepSeek", provider: "opencode-go", executable: true },
      ],
    },
  });

  const models = availableModels(host);
  assert.equal(models.length, 3);
  assert.equal(models[0].engine, "pi");
  assert.equal(models[1].engine, "pi");
  assert.equal(models[2].engine, "acp");
  assert.equal(models[2].executable, true);

  const eng = engine(host);
  assert.equal(eng.defaultModel, "pi:prof-opencode/deepseek-v4.1-flash");
  assert.equal(defaultModelFallback(host), "pi:prof-opencode/deepseek-v4.1-flash");
});

test("syncDefaultBotsToApiModel upgrades untouched legacy ACP bots once and respects user preference", () => {
  const host = createFakeWorkspaceHost({
    profiles: [OPENCODE_PROFILE],
    readyProfileIds: ["prof-opencode"],
    bots: [
      { id: "b-starter", name: "Aster", model: "opencode-go/deepseek-v4.1-flash", instructions: "" },
      { id: "b-custom", name: "Custom", model: "opencode/claude-opus-4", instructions: "" },
    ],
    threads: [
      { id: "t-follow", botId: "b-starter", model: "opencode-go/deepseek-v4.1-flash", followsBotModel: true },
      { id: "t-pin", botId: "b-starter", model: "opencode-go/deepseek-v4.1-flash", followsBotModel: false },
    ],
  });

  assert.equal(syncDefaultBotsToApiModel(host), true);
  assert.equal(host.bots[0].model, "pi:prof-opencode/deepseek-v4.1-flash");
  assert.equal(host.bots[1].model, "opencode/claude-opus-4");
  assert.equal(host.threads[0].model, "pi:prof-opencode/deepseek-v4.1-flash");
  assert.equal(host.threads[1].model, "opencode-go/deepseek-v4.1-flash");
  // Second run must be an idempotent no-op
  assert.equal(syncDefaultBotsToApiModel(host), false);

  const prefHost = createFakeWorkspaceHost({
    profiles: [OPENCODE_PROFILE],
    readyProfileIds: ["prof-opencode"],
    meta: { userPreferredDefaultModel: "opencode-go/deepseek-v4.1-flash" },
    bots: [{ id: "b1", name: "Aster", model: "opencode-go/deepseek-v4.1-flash", instructions: "" }],
  });
  assert.equal(syncDefaultBotsToApiModel(prefHost), false);
});

test("syncDefaultBotsToApiModel migrates slug-matched ACP, new legacy bots, unavailable ACP, and orphaned pi profiles", () => {
  const host = createFakeWorkspaceHost({
    profiles: [OPENCODE_PROFILE],
    readyProfileIds: ["prof-opencode"],
    meta: {
      api_default_migrated_v1: "pi:prof-opencode/deepseek-v4.1-flash",
      models: [
        { id: "opencode/gpt-5.3", label: "GPT 5.3", provider: "opencode", executable: true },
        { id: "opencode/claude-opus-4", label: "Claude Opus", provider: "opencode", executable: true },
      ],
    },
    bots: [
      { id: "b-slug", name: "Cobalt", model: "opencode-go/gpt-5.3", instructions: "" },
      { id: "b-stale-acp", name: "Vega", model: "opencode-go/crouton-alpha-free", instructions: "" },
      { id: "b-orphaned-pi", name: "Nova", model: "pi:deleted-profile/gpt-5.3", instructions: "" },
      { id: "b-active-custom", name: "Orion", model: "opencode/claude-opus-4", instructions: "" },
    ],
    threads: [
      { id: "t-cobalt", botId: "b-slug", model: "opencode-go/gpt-5.3", followsBotModel: true },
    ],
  });

  assert.equal(syncDefaultBotsToApiModel(host), true);
  assert.equal(host.bots[0].model, "pi:prof-opencode/gpt-5.3");
  assert.equal(host.bots[1].model, "pi:prof-opencode/deepseek-v4.1-flash");
  assert.equal(host.bots[2].model, "pi:prof-opencode/gpt-5.3");
  assert.equal(host.bots[3].model, "opencode/claude-opus-4");
  assert.equal(host.threads[0].model, "pi:prof-opencode/gpt-5.3");
  assert.equal(syncDefaultBotsToApiModel(host), false);
});

test("pickUniqueBotAvatar allocates distinct non-repeating colors across the full Aster palette", () => {
  const assigned = [];
  for (let i = 0; i < BOT_AVATAR_PRESETS.length; i += 1) {
    const token = pickUniqueBotAvatar(assigned, i === 0 ? "role:indigo" : undefined, () => 0);
    assert.match(token, /^role:[a-z]+$/);
    assert.ok(!assigned.includes(token), `expected unused color, got duplicate ${token}`);
    assigned.push(token);
  }
  assert.equal(new Set(assigned).size, BOT_AVATAR_PRESETS.length);

  // Even 13th bot picks a least-used color deterministically
  const extra = pickUniqueBotAvatar(assigned, undefined, () => 0);
  assert.match(extra, /^role:[a-z]+$/);

  // Legacy avatars normalize cleanly without leaking role: prefixes in display labels
  assert.equal(isUnassignedOrLegacyAvatar(undefined), true);
  assert.equal(isUnassignedOrLegacyAvatar("🤖"), true);
  assert.equal(isUnassignedOrLegacyAvatar("role:slate"), false);
  assert.equal(resolveBotAvatarTone("🏛️"), "violet");
  assert.equal(botAvatarLabel("role:slate"), "曜石黑");
  assert.doesNotMatch(botAvatarLabel("role:slate"), /^role:/);
});

test("availableModels exposes supportsAttachments on verified pi API profiles and propagates supportsVision", () => {
  const host = createFakeWorkspaceHost({
    readyProfileIds: ["prof-api"],
    profiles: [
      {
        id: "prof-api",
        name: "OpenCode",
        enabled: true,
        protocol: "openai-compatible",
        baseUrl: "https://opencode.ai/zen/v1",
        configFingerprint: "fp-api",
        models: [
          { id: "deepseek-chat", label: "DeepSeek Chat" },
          { id: "gpt-4o", label: "GPT-4o", supportsVision: true },
        ],
      },
    ],
  });
  const list = availableModels(host);
  const deepseek = list.find((m) => m.id === "pi:prof-api/deepseek-chat");
  const gpt4o = list.find((m) => m.id === "pi:prof-api/gpt-4o");
  assert.equal(deepseek?.supportsAttachments, true);
  assert.equal(deepseek?.supportsVision, false);
  assert.equal(gpt4o?.supportsAttachments, true);
  assert.equal(gpt4o?.supportsVision, true);
});

test("saveUserSettings 持久化受控浏览器 Space/CDP 配置并阻断非本机回环调试地址", async () => {
  const host = createFakeWorkspaceHost({});
  const badCdp = saveUserSettings(host, {
    browserConfig: { profileMode: "cdp", cdpUrl: "http://10.0.0.5:9222" },
  });
  assert.equal(badCdp.status, 400);

  const okSpace = saveUserSettings(host, {
    browserConfig: { profileMode: "space", spaceId: "work-github" },
  });
  assert.equal(okSpace.status, 200);
  const bodySpace = await okSpace.json();
  assert.equal(bodySpace.settings.browserConfig?.profileMode, "space");
  assert.equal(bodySpace.settings.browserConfig?.spaceId, "work-github");
  assert.equal(userSettings(host).browserConfig?.spaceId, "work-github");

  const okCdp = saveUserSettings(host, {
    browserConfig: { profileMode: "cdp", cdpUrl: "http://127.0.0.1:9222" },
  });
  assert.equal(okCdp.status, 200);
  assert.equal(userSettings(host).browserConfig?.cdpUrl, "http://127.0.0.1:9222");

  assert.equal(isValidBrowserRemoteInput({ kind: "click", x: 100, y: 200 }), true);
  assert.equal(isValidBrowserRemoteInput({ kind: "scroll", deltaY: 240 }), true);
  assert.equal(isValidBrowserRemoteInput({ kind: "click", x: -5, y: 10 }), false);
});
