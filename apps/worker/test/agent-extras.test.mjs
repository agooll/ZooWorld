import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { isFailoverEligibleError, pickNextBackupModel, sanitizeBackupModels } from "../src/backup-failover.ts";
import { archiveBot, createBot } from "../src/bots-store.ts";
import { resolveEmailRoutingBridge } from "../src/channels-service.ts";
import {
  formatUserProfilePrompt,
  getUserProfile,
  listMemoryDreams,
  resolveMemoryDream,
  runMemoryDreamConsolidation,
  saveUserProfile,
} from "../src/memory-dream.ts";
import {
  buildOverviewHubSnapshot,
  generateAwayDigest,
  listAwayDigests,
  pauseAllBackgroundWork,
} from "../src/overview-and-digest.ts";
import { detectSentinelRedline, evaluateApprovalPolicy } from "../src/permissions-policy.ts";
import {
  createPinnedApp,
  deletePinnedApp,
  listExternalImports,
  listPinnedApps,
  recordExternalImport,
  undoExternalImport,
} from "../src/pinned-apps.ts";
import { migratePersonalAgentSchema } from "../src/schema.ts";
import {
  answerUserQuestion,
  createUserQuestionRecord,
  dismissPendingQuestionsForTurn,
  listThreadQuestions,
  waitForUserQuestionAnswer,
} from "../src/user-questions.ts";

function makeDb() {
  const db = new DatabaseSync(":memory:");
  const events = [];
  const query = (q, ...b) => (/^\s*SELECT\b/i.test(q) ? db.prepare(q).all(...b) : (b.length ? db.prepare(q).run(...b) : db.exec(q), []));
  const one = (q, ...b) => query(q, ...b)[0];
  const sql = {
    exec: (q, ...b) => (/^\s*SELECT\b/i.test(q)
      ? { toArray: () => (b.length ? db.prepare(q).all(...b) : db.prepare(q).all()) }
      : { toArray: () => [], rowsWritten: b.length ? (db.prepare(q).run(...b).changes ?? 0) : (db.exec(q), 0) }),
  };
  const metaGet = (k) => { const row = one("SELECT value FROM meta WHERE key = ?", k); return row ? JSON.parse(row.value) : undefined; };
  const metaSet = (k, v) => sql.exec("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", k, JSON.stringify(v));
  const addColumn = (t, c, d) => {
    if (!db.prepare(`PRAGMA table_info(${t})`).all().some((r) => r.name === c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${d}`);
  };
  migratePersonalAgentSchema({ sql, addColumn, query, one, metaGet, metaSet, defaultBotId: () => one("SELECT id FROM bots LIMIT 1")?.id });
  const publish = (kind, payload) => events.push({ kind, payload });
  return { db, sql, query, one, metaGet, metaSet, publish, events };
}

test("Sentinel 高危红线护栏在 full 模式下拦截外发、破坏命令与支付关键词，同时自动放行 ask_user", () => {
  const guard = { enabled: true, blockExternalSend: true, blockDestructiveShell: true, blockPaymentKeywords: true };
  assert.ok(detectSentinelRedline({ category: "send_out", tool: "shell", summary: "send webhook", sentinelGuard: guard }));
  assert.ok(detectSentinelRedline({ category: "execute", tool: "shell", summary: "git push --force origin main", sentinelGuard: guard }));
  assert.ok(detectSentinelRedline({ category: "execute", tool: "browser_control", summary: "点击确认付款转账", sentinelGuard: guard }));
  assert.equal(detectSentinelRedline({ category: "send_out", tool: "shell", summary: "send", sentinelGuard: { enabled: false } }), null);

  const blocked = evaluateApprovalPolicy({
    tool: "shell",
    summary: "git push --force origin main",
    approvalMode: "full",
    sentinelGuard: guard,
  });
  assert.equal(blocked.action, "ask");

  const allowedWhenOff = evaluateApprovalPolicy({
    tool: "shell",
    summary: "git push --force origin main",
    approvalMode: "full",
  });
  assert.equal(allowedWhenOff.action, "auto_allow");

  const askUserAllowed = evaluateApprovalPolicy({
    tool: "ask_user",
    cTool: "ask_user",
    summary: "确认部署方案",
    approvalMode: "ask",
  });
  assert.equal(askUserAllowed.action, "auto_allow");
  assert.equal(askUserAllowed.autoReason, "safe_read");
});

test("user-questions：创建提问卡、异步等待用户回答、跳过与轮次结束自动清理", async () => {
  const h = makeDb();
  const host = { ...h, questionWaits: new Map() };

  const q = createUserQuestionRecord(host, {
    threadId: "th-1",
    turnId: "turn-1",
    botId: "bot-a",
    question: "请选择打包目标平台？",
    options: [
      { label: "Windows NSIS", recommended: true },
      { label: "Portable ZIP" },
    ],
    multiSelect: false,
  });
  assert.equal(q.status, "pending");

  const waitPromise = waitForUserQuestionAnswer(host, q.id, 10_000);
  const resp = answerUserQuestion(host, q.id, {
    selectedOptions: ["Windows NSIS"],
    customText: "顺便保留源码映射",
  });
  assert.equal(resp.status, 200);
  const resolved = await waitPromise;
  assert.equal(resolved.status, "answered");
  assert.match(resolved.answerText, /Windows NSIS/);
  assert.match(resolved.answerText, /源码映射/);

  const q2 = createUserQuestionRecord(host, {
    threadId: "th-1",
    turnId: "turn-2",
    question: "第二个问题",
    options: [{ label: "A" }],
  });
  const wait2 = waitForUserQuestionAnswer(host, q2.id, 10_000);
  dismissPendingQuestionsForTurn(host, "turn-2");
  const dismissed = await wait2;
  assert.equal(dismissed.status, "dismissed");
  assert.equal(listThreadQuestions(host, "th-1").length, 2);
});

test("backup-failover：仅对无输出且非目标轮的临时故障切换备用模型", () => {
  assert.equal(isFailoverEligibleError({ error: "HTTP 429 rate limit exceeded", producedOutput: false, toolEvents: 0 }), true);
  assert.equal(isFailoverEligibleError({ error: "HTTP 429", producedOutput: true }), false);
  assert.equal(isFailoverEligibleError({ error: "HTTP 429", toolEvents: 1 }), false);
  assert.equal(isFailoverEligibleError({ error: "HTTP 429", isGoalTurn: true }), false);
  assert.equal(isFailoverEligibleError({ error: "cancelled by user" }), false);

  const catalog = [
    { id: "m-main", label: "Main", executable: true },
    { id: "m-bot-bk", label: "BotBK", executable: true },
    { id: "m-off", label: "Off", executable: false },
    { id: "m-glob-bk", label: "GlobBK", executable: true },
  ];
  const next0 = pickNextBackupModel({
    currentModel: "m-main",
    originalModel: "m-main",
    attempt: 0,
    bot: { id: "b1", name: "B", instructions: "", model: "m-main", backupModels: ["m-off", "m-bot-bk"] },
    settings: { schemaVersion: 1, backupModels: ["m-glob-bk"] },
    availableModels: catalog,
  });
  assert.equal(next0, "m-bot-bk");
  const nextCap = pickNextBackupModel({
    currentModel: "m-bot-bk",
    originalModel: "m-main",
    attempt: 3,
    settings: { schemaVersion: 1, backupModels: ["m-glob-bk"] },
    availableModels: catalog,
  });
  assert.equal(nextCap, undefined);
  assert.deepEqual(sanitizeBackupModels([" m-a ", "m-a", "m-b", ""]), ["m-a", "m-b"]);
});

test("memory-dream：统一用户画像读写注入与记忆去重/冲突/过期整理", async () => {
  const h = makeDb();
  const saveRes = saveUserProfile(h, {
    displayName: "Eu",
    role: "全栈开发者",
    techStack: "TypeScript, React",
    communicationStyle: "中文简洁",
    preferences: "变更后必跑测试",
    boundaries: "禁止未经确认外发邮件",
  });
  assert.equal(saveRes.status, 200);
  const profile = getUserProfile(h);
  assert.equal(profile?.displayName, "Eu");
  const prompt = formatUserProfilePrompt(profile);
  assert.match(prompt, /\[关于用户 · 统一画像\]/);
  assert.match(prompt, /TypeScript, React/);

  const oldTs = Date.now() - 40 * 86400_000;
  const now = Date.now();
  h.sql.exec(
    `INSERT INTO memories(id, bot_id, scope, key, value, source, status, created_at, updated_at) VALUES
     ('m1', NULL, 'user', 'editor', '使用 VS Code 进行开发', 'user', 'accepted', ?, ?),
     ('m2', NULL, 'user', 'editor_dup', '使用 VS Code 进行开发！', 'user', 'accepted', ?, ?),
     ('m3', NULL, 'user', 'package_mgr', 'pnpm', 'user', 'accepted', ?, ?),
     ('m4', NULL, 'user', 'package_mgr', 'npm', 'user', 'accepted', ?, ?),
     ('m5', NULL, 'user', 'temp_note', '今天临时记一下买咖啡', 'user', 'accepted', ?, ?)`,
    now, now, now - 10, now - 10, now, now, now - 20, now - 20, oldTs, oldTs,
  );
  const scan = runMemoryDreamConsolidation(h, now);
  assert.ok(scan.created.length >= 2);
  const kinds = new Set(scan.created.map((d) => d.kind));
  assert.equal(kinds.has("dedupe") || kinds.has("conflict"), true);

  const first = listMemoryDreams(h, "pending")[0];
  assert.ok(first);
  const resolved = resolveMemoryDream(h, first.id, "accept", "统一保留值");
  assert.equal(resolved.status, 200);
});

test("overview-and-digest：总览快照、离开摘要生成与一键暂停后台任务", async () => {
  const h = makeDb();
  const now = Date.now();
  h.sql.exec("INSERT INTO bots(id, name, instructions, model) VALUES ('b1', 'Lion', '', 'm1')");
  h.sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, created_at, updated_at) VALUES ('th1', 'b1', '日常任务', 'm1', 'direct', ?, ?)", now, now);
  h.sql.exec("INSERT INTO turns(id, thread_id, bot_id, status, model, fallback_from_model, usage_json, created_at) VALUES ('t1', 'th1', 'b1', 'completed', 'm2', 'm1', '{\"inputTokens\":1200,\"outputTokens\":300}', ?)", now);
  h.sql.exec("INSERT INTO routines(id, name, source_url, prompt, cron, timezone, model, enabled, next_run_at, status) VALUES ('r1', '晨报', '', '汇总', '0 9 * * *', 'Asia/Shanghai', 'm1', 1, ?, 'idle')", now + 60_000);

  const host = {
    ...h,
    allBots: () => [{ id: "b1", name: "Lion", instructions: "", model: "m1", system: true }],
    onlineDaemonRows: () => [{ daemon_id: "d1" }],
  };
  const digest = generateAwayDigest(host, { hours: 24 });
  assert.equal(digest.completedTurns, 1);
  assert.equal(listAwayDigests(host).length, 1);

  const snap = buildOverviewHubSnapshot(host);
  assert.equal(snap.onlineDaemons, 1);
  assert.equal(snap.stats24h.completedTurns, 1);
  assert.equal(snap.stats24h.fallbackTurns, 1);
  assert.equal(snap.stats24h.inputTokens, 1200);
  assert.equal(snap.activeRoutines, 1);

  const pausedResp = pauseAllBackgroundWork(host);
  assert.equal(pausedResp.status, 200);
  assert.equal(h.one("SELECT enabled FROM routines WHERE id = 'r1'")?.enabled, 0);
});

test("pinned-apps、external import 一键撤销、Dotmail 邮件路由与 Bot 软归档", async () => {
  const h = makeDb();
  const now = Date.now();

  const createRes = createPinnedApp(h, { title: "番茄钟", kind: "html", code: "<h1>25:00</h1>", sourceThreadId: "th-x" });
  assert.equal(createRes.status, 201);
  const apps = listPinnedApps(h);
  assert.equal(apps.length, 1);
  assert.equal(apps[0]?.title, "番茄钟");
  assert.equal(deletePinnedApp(h, apps[0].id).status, 200);
  assert.equal(listPinnedApps(h).length, 0);

  h.sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, created_at, updated_at) VALUES ('th-imp', 'b1', '导入会话', 'm1', 'direct', ?, ?)", now, now);
  h.sql.exec("INSERT INTO messages(id, thread_id, role, text, thought, tools, created_at, streaming) VALUES ('m-imp', 'th-imp', 'user', 'hi', '', '[]', ?, 0)", now);
  const impId = recordExternalImport(h, { threadId: "th-imp", source: "cursor", title: "导入会话", messageCount: 1 });
  assert.equal(listExternalImports(h).length, 1);
  assert.equal(undoExternalImport(h, impId).status, 200);
  assert.equal(h.one("SELECT id FROM threads WHERE id = 'th-imp'"), undefined);
  assert.ok(listExternalImports(h)[0]?.undoneAt);

  // Dotmail 路由规则匹配
  h.sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, created_at, updated_at) VALUES ('th-dev', 'bot-dev', '开发线', 'm1', 'direct', ?, ?)", now, now);
  const baseBridge = {
    id: "ch1",
    kind: "email",
    name: "我的邮箱",
    enabled: true,
    targetKind: "thread",
    targetId: "th-default",
    allowedSenders: [],
    webhookPath: "/w",
    secretConfigured: {},
    emailConfig: {
      preset: "qq",
      emailAddress: "me@qq.com",
      imapHost: "imap.qq.com",
      imapPort: 993,
      imapTls: true,
      smtpHost: "smtp.qq.com",
      smtpPort: 465,
      smtpTls: true,
      pollIntervalSec: 60,
      autoReply: false,
      routingRules: [
        { id: "r-room", match: "[周报]", targetKind: "room", targetId: "room-weekly" },
        { id: "r-bot", match: "+dev", targetKind: "bot", targetId: "bot-dev" },
      ],
    },
    createdAt: now,
    updatedAt: now,
  };
  const routedRoom = resolveEmailRoutingBridge(
    { one: h.one, room: (id) => (id === "room-weekly" ? { id } : undefined), thread: () => undefined },
    baseBridge,
    { subject: "[周报] 本周进展", text: "详情如下", fromAddress: "a@b.com" },
  );
  assert.deepEqual({ k: routedRoom.targetKind, id: routedRoom.targetId }, { k: "room", id: "room-weekly" });

  const routedBot = resolveEmailRoutingBridge(
    { one: h.one, room: () => undefined, thread: () => undefined },
    baseBridge,
    { subject: "me+dev 修复 bug", text: "请看", fromAddress: "a@b.com" },
  );
  assert.deepEqual({ k: routedBot.targetKind, id: routedBot.targetId }, { k: "thread", id: "th-dev" });

  // Bot 软归档与系统 Bot 保护
  h.sql.exec("INSERT INTO bots(id, name, instructions, model) VALUES ('bot-sys', 'Zoo World', '', 'm1')");
  h.metaSet("default_bot_id_v1", "bot-sys");
  const botHost = {
    sql: h.sql,
    one: h.one,
    query: h.query,
    metaGet: h.metaGet,
    publish: h.publish,
    thread: () => undefined,
    room: () => undefined,
    engine: () => ({ displayName: "Test", defaultModel: "m1", models: [{ id: "m1", label: "M1", executable: true }], available: true }),
    isSelectableModel: () => true,
    cancelBotTasksForTarget: () => {},
  };
  const createdResp = createBot(botHost, { name: "研究员", model: "m1" });
  const { bot: researcher } = await createdResp.json();
  assert.equal(archiveBot(botHost, "bot-sys", true).status, 409);
  const archivedResp = archiveBot(botHost, researcher.id, true);
  assert.equal(archivedResp.status, 200);
  assert.ok((await archivedResp.json()).bot.archivedAt);
  const restoredResp = archiveBot(botHost, researcher.id, false);
  assert.equal(restoredResp.status, 200);
  assert.equal((await restoredResp.json()).bot.archivedAt, undefined);
});
