import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { CONSERVATIVE_DEFAULT_CONTEXT_WINDOW, resolveModelContextWindow } from "../../../packages/protocol/src/index.ts";
import { assembleBudgetedPrompt, computeReusedSessionTokens, estimateTextTokens } from "../src/context-budget.ts";
import { migratePersonalAgentSchema } from "../src/schema.ts";
import { buildTurnExecutionPayload, buildTurnPayloadWithAutoCompaction } from "../src/turn-context.ts";

test("Item 04: resolveModelContextWindow avoids 128k fallback and annotates conservative default", () => {
  const configured = resolveModelContextWindow({ profileSpec: { contextWindow: 8192, maxOutputTokens: 2048 } });
  assert.equal(configured.contextWindow, 8192);
  assert.equal(configured.source, "configured");
  assert.equal(configured.estimated, false);

  const catalog = resolveModelContextWindow({ catalogOption: { contextWindow: 200000 } });
  assert.equal(catalog.contextWindow, 200000);
  assert.equal(catalog.source, "catalog");
  assert.equal(catalog.estimated, false);

  const est = resolveModelContextWindow({});
  assert.equal(est.contextWindow, CONSERVATIVE_DEFAULT_CONTEXT_WINDOW);
  assert.equal(est.source, "conservative_default");
  assert.equal(est.estimated, true);
  assert.notEqual(est.contextWindow, 128000);
});

test("Item 04: priority trimming between 8k and 200k windows, reused session accounting, and required over-budget refusal", () => {
  const memories = Array.from({ length: 16 }, (_, idx) => ({
    id: `mem-${idx + 1}`,
    botId: "b1",
    scope: "global",
    key: `规则-${idx + 1}`,
    value: `重要记忆详细说明条目_${idx + 1}：${"内容细节 ".repeat(80)}`,
    source: "manual",
    confidence: 1,
    tags: [],
    createdAt: 1000,
    updatedAt: 1000,
  }));

  const common = {
    toolCount: 2,
    isPiModel: false,
    identityHeader: "[身份与边界]\nYou are Aster.",
    modelLine: "[模型路由] test",
    roomMembersBlock: "",
    roomAnnouncementBlock: "",
    instructionsBlock: "[用户自定义指令]\n只修改前端视图层",
    skillSections: [],
    browserHint: "",
    planGuard: "",
    userBodyText: "请审查登录页面状态同步逻辑",
    loadCheckpointSummary: (maxChars) => `[新会话续接摘要]\n${"历史轮次状态。".repeat(80)}`.slice(0, maxChars),
    selectedMemories: memories,
    loadNormalHistory: (maxChars) => ({
      text: Array.from({ length: 15 }, (_, i) => `[用户]: 历史记录 ${i + 1} ${"说明 ".repeat(20)}`).join("\n\n").slice(-maxChars),
      dropped: true,
    }),
    wrapSharedBlock: (raw) => (raw ? `[房间近期公开对话]\n${raw}` : ""),
  };

  // Small 4096-token window trims normal history & lower-rank memories before ever cutting task/constraints
  const smallWin = resolveModelContextWindow({ profileSpec: { contextWindow: 4096, maxOutputTokens: 1024 } });
  const smallRes = assembleBudgetedPrompt({
    ...common,
    model: "pi:p1/small-4k",
    window: smallWin,
    reusedSessionTokens: 0,
  });
  assert.equal(smallRes.ok, true);
  assert.match(smallRes.prompt, /只修改前端视图层/);
  assert.match(smallRes.prompt, /请审查登录页面状态同步逻辑/);
  assert.ok(smallRes.trace.usedPromptTokens <= smallRes.trace.availablePromptTokens);
  assert.ok(smallRes.trace.sections.memories.droppedCount > 0);
  assert.ok(smallRes.trace.trimReasons.includes("memories_trimmed"));

  // Large 200k window keeps all memories cleanly with zero memory drop
  const largeWin = resolveModelContextWindow({ catalogOption: { contextWindow: 200_000 } });
  const largeRes = assembleBudgetedPrompt({
    ...common,
    model: "opencode/large-200k",
    window: largeWin,
    reusedSessionTokens: 0,
  });
  assert.equal(largeRes.ok, true);
  assert.equal(largeRes.trace.sections.memories.droppedCount, 0);
  assert.equal(largeRes.trace.sections.memories.keptCount, 16);
  assert.equal(largeRes.trace.windowSource, "catalog");
  assert.equal(largeRes.trace.estimated, false);

  // Over-budget required input rejects explicitly rather than silently slicing the task
  const overRes = assembleBudgetedPrompt({
    ...common,
    model: "pi:p1/small-4k",
    window: smallWin,
    reusedSessionTokens: 1500,
    userBodyText: "关键约束不可截断。".repeat(900),
  });
  assert.equal(overRes.ok, false);
  assert.equal(overRes.code, "CONTEXT_REQUIRED_OVER_BUDGET");
  assert.equal(overRes.status, 413);
  assert.ok(overRes.trace.trimReasons.includes("required_over_budget"));
});

test("Item 04: reused Pi/ACP session deducts accumulated usage tokens in buildTurnExecutionPayload", () => {
  const db = new DatabaseSync(":memory:");
  const hasColumn = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((r) => r.name === col);
  const addColumn = (t, c, d) => { if (!hasColumn(t, c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${d}`); };
  const sql = {
    exec(q, ...b) {
      if (b.length === 0) {
        if (/^\s*SELECT\b/i.test(q)) return { toArray: () => db.prepare(q).all() };
        db.exec(q);
        return { toArray: () => [], rowsWritten: 0 };
      }
      const s = db.prepare(q);
      if (/^\s*SELECT\b/i.test(q)) return { toArray: () => s.all(...b) };
      const info = s.run(...b);
      return { toArray: () => [], rowsWritten: info.changes ?? 0 };
    },
  };
  const query = (q, ...b) => sql.exec(q, ...b).toArray();
  const one = (q, ...b) => query(q, ...b)[0];
  const metaGet = (k) => { const r = one("SELECT value FROM meta WHERE key = ?", k); return r ? JSON.parse(r.value) : undefined; };
  const metaSet = (k, v) => sql.exec("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", k, JSON.stringify(v));
  const runTx = (fn) => { db.exec("BEGIN"); try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } };
  migratePersonalAgentSchema({ sql, addColumn, query, one, metaGet, metaSet, defaultBotId: () => one("SELECT id FROM bots LIMIT 1")?.id });

  const now = 1_700_000_000_000;
  sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES ('b1', 'Coder', 'Helpful', 'opencode/m1', ?)", now);
  sql.exec("INSERT INTO threads(id, bot_id, title, model, acp_session_id, created_at, updated_at) VALUES ('t1', 'b1', 'Session', 'opencode/m1', 'ses-live', ?, ?)", now, now);

  const testHost = {
    sql,
    query,
    one,
    runTx,
    thread: () => {
      const r = one("SELECT * FROM threads WHERE id = 't1'");
      return r ? { id: r.id, botId: r.bot_id, title: r.title, model: r.model, acpSessionId: r.acp_session_id, kind: "direct", createdAt: r.created_at, updatedAt: r.updated_at, version: 1 } : undefined;
    },
    botById: () => ({ id: "b1", name: "Coder", instructions: "Helpful", model: "opencode/m1", createdAt: now, updatedAt: now }),
    room: () => undefined,
    allBots: () => [],
    isRoomMember: () => true,
    memoriesForThread: () => [],
    expectedMemoryVersion: () => "mv-1",
    availableModels: () => [{ id: "opencode/m1", label: "M1", provider: "opencode", contextWindow: 8000 }],
    apiProfile: () => undefined,
  };
  // First turn establishes identity_version and memory_version cleanly so second turn reuses ses-live
  const firstPayload = buildTurnExecutionPayload(testHost, {
    thread: testHost.thread(),
    bot: testHost.botById(),
    model: "opencode/m1",
    daemonId: "d1",
    turnId: "turn-prev",
    cutoffCreatedAt: now + 1,
    displayText: "你好",
    memoryQuery: "你好",
  });
  assert.equal(firstPayload.ok, true);
  sql.exec(
    "UPDATE threads SET acp_session_id = 'ses-live', acp_identity_version = ?, acp_memory_version = ? WHERE id = 't1'",
    firstPayload.identityVersion,
    firstPayload.memoryVersion,
  );
  sql.exec("INSERT INTO turns(id, thread_id, bot_id, status, model, session_id, usage_json, created_at, ended_at) VALUES ('turn-prev', 't1', 'b1', 'completed', 'opencode/m1', 'ses-live', '{\"inputTokens\":5200,\"outputTokens\":800}', ?, ?)", now, now + 5);

  const reused = computeReusedSessionTokens({ query, one }, {
    threadId: "t1",
    model: "opencode/m1",
    daemonId: "d1",
    botId: "b1",
    effectiveAcpSessionId: "ses-live",
  });
  assert.equal(reused, 6000);

  const payload = buildTurnExecutionPayload(testHost, {
    thread: testHost.thread(),
    bot: testHost.botById(),
    model: "opencode/m1",
    daemonId: "d1",
    turnId: "turn-new",
    cutoffCreatedAt: now + 10,
    displayText: "短需求".repeat(900),
    memoryQuery: "短需求",
  });
  assert.equal(payload.ok, false);
  assert.equal(payload.code, "CONTEXT_REQUIRED_OVER_BUDGET");
  assert.ok(payload.contextBudgetTrace);
  assert.equal(payload.contextBudgetTrace.reusedSessionTokens, 6000);

  // 图1 修复回归：当复用历史超过模型上下文上限时，buildTurnPayloadWithAutoCompaction 自动清空旧绑定并轮换为 compact_summary 新会话
  sql.exec("DELETE FROM turns");
  sql.exec(
    "INSERT INTO turns(id, thread_id, bot_id, status, model, session_id, usage_json, created_at, ended_at) VALUES ('turn-huge', 't1', 'b1', 'completed', 'opencode/m1', 'ses-live', '{\"inputTokens\":59000,\"outputTokens\":1218}', ?, ?)",
    now,
    now + 5,
  );
  sql.exec("INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, created_at, streaming) VALUES ('m-u1', 't1', 'turn-huge', 'user', '回消息到哪里了', '', '[]', NULL, ?, 0)", now + 1);
  sql.exec("INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, created_at, streaming) VALUES ('m-a1', 't1', 'turn-huge', 'assistant', '之前总结已完成', '', '[]', 'b1', ?, 0)", now + 2);

  const rolledPayload = buildTurnPayloadWithAutoCompaction(testHost, {
    thread: testHost.thread(),
    bot: testHost.botById(),
    model: "opencode/m1",
    daemonId: "d1",
    turnId: "turn-after-overflow",
    cutoffCreatedAt: now + 20,
    displayText: "回消息到哪里了",
    memoryQuery: "回消息到哪里了",
  });
  assert.equal(rolledPayload.ok, true);
  assert.equal(rolledPayload.autoRolledOver, true);
  assert.equal(rolledPayload.rolloverTrace?.reason, "reused_session_over_budget");
  assert.equal(rolledPayload.rolloverTrace?.previousReusedTokens, 60218);
  assert.equal(rolledPayload.acpSessionId, undefined);
  assert.equal(rolledPayload.contextBudgetTrace?.reusedSessionTokens, 0);
  const refreshedThread = one("SELECT acp_session_id FROM threads WHERE id = 't1'");
  assert.equal(refreshedThread?.acp_session_id, null);
});
