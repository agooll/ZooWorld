import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { migratePersonalAgentSchema } from "../src/schema.ts";
import { buildExecutionReplay, forkGoalFromStep, forkThreadFromMessage } from "../src/trajectory-fork.ts";
import { checkBudgetAllowance, recordUsageLedgerEntry, summarizeBillingLedger, upsertBudgetPolicy } from "../src/billing-ledger.ts";

function createWorkerSqlHarness() {
  const db = new DatabaseSync(":memory:");
  const hasColumn = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((r) => r.name === col);
  const addColumn = (table, col, def) => {
    if (!hasColumn(table, col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
  };
  const sql = {
    exec(q, ...bindings) {
      if (bindings.length === 0) {
        if (/^\s*SELECT\b/i.test(q)) return { toArray: () => db.prepare(q).all() };
        db.exec(q);
        return { toArray: () => [], rowsWritten: 0 };
      }
      const stmt = db.prepare(q);
      if (/^\s*SELECT\b/i.test(q)) return { toArray: () => stmt.all(...bindings) };
      const info = stmt.run(...bindings);
      return { toArray: () => [], rowsWritten: info.changes ?? 0 };
    },
  };
  const query = (q, ...b) => sql.exec(q, ...b).toArray();
  const one = (q, ...b) => query(q, ...b)[0];
  const metaGet = (key) => { const r = one("SELECT value FROM meta WHERE key = ?", key); return r ? JSON.parse(r.value) : undefined; };
  const metaSet = (key, value) => sql.exec("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", key, JSON.stringify(value));
  const runTx = (fn) => {
    db.exec("BEGIN");
    try { const res = fn(); db.exec("COMMIT"); return res; }
    catch (err) { db.exec("ROLLBACK"); throw err; }
  };
  migratePersonalAgentSchema({ sql, addColumn, query, one, metaGet, metaSet, defaultBotId: () => one("SELECT id FROM bots LIMIT 1")?.id });
  return { sql, query, one, runTx };
}

test("W2-3 execution replay, thread fork, and goal step fork isolate branches without mutating source", () => {
  const host = createWorkerSqlHarness();
  const now = 1_700_000_000_000;
  host.sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES ('b1', 'Dev', 'i', 'openai/gpt-5', ?)", now);
  host.sql.exec("INSERT INTO threads(id, bot_id, title, model, created_at, updated_at) VALUES ('th-1', 'b1', '主线会话', 'openai/gpt-5', ?, ?)", now, now);
  host.sql.exec("INSERT INTO turns(id, thread_id, status, model, created_at, ended_at) VALUES ('turn-1', 'th-1', 'completed', 'openai/gpt-5', ?, ?)", now, now + 500);
  host.sql.exec("INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, created_at) VALUES ('m1', 'th-1', 'turn-1', 'user', '原始需求', '', '[]', ?)", now);
  host.sql.exec("INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, created_at) VALUES ('m2', 'th-1', 'turn-1', 'assistant', '原始回复', '', '[]', ?)", now + 100);
  host.sql.exec("INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, created_at) VALUES ('m3', 'th-1', NULL, 'user', '后续跑偏指令', '', '[]', ?)", now + 200);
  host.sql.exec(
    "INSERT INTO trace_events(turn_id, thread_id, kind, key, at, payload_json) VALUES ('turn-1', 'th-1', 'memory', 'memory:recall:1', ?, ?)",
    now + 50,
    JSON.stringify({ memoryIds: ["mem-1", "mem-2"] }),
  );

  // 1. 回放轨迹提取召回记忆与消息
  const replay = buildExecutionReplay(host, "th-1");
  assert.equal(replay.length, 1);
  assert.deepEqual(replay[0]?.recalledMemoryIds, ["mem-1", "mem-2"]);
  assert.equal(replay[0]?.userMessage?.text, "原始需求");

  // 2. 从 m1 分叉并修改指令 + 换模型，主线 th-1 保持原样
  const forked = forkThreadFromMessage(host, {
    sourceThreadId: "th-1",
    upToMessageId: "m1",
    modifiedInstruction: "修正后的需求",
    overrideModel: "anthropic/claude-sonnet-4",
    now: now + 1000,
  });
  assert.equal(forked.copiedMessages, 1);
  assert.equal(forked.model, "anthropic/claude-sonnet-4");
  const forkMsgs = host.query("SELECT role, text FROM messages WHERE thread_id = ?", forked.forkThreadId);
  assert.equal(forkMsgs.length, 1);
  assert.equal(forkMsgs[0]?.text, "修正后的需求");
  assert.equal(host.query("SELECT id FROM messages WHERE thread_id = 'th-1'").length, 3);

  // 3. Goal 从步骤 2 分叉：保留步骤 1 成果，重置步骤 2、3
  host.sql.exec(
    "INSERT INTO goals(id, thread_id, title, objective, acceptance, checks_json, status, created_at, updated_at) VALUES ('g1', 'th-1', '重构', 'obj', 'acc', '[]', 'running', ?, ?)",
    now, now,
  );
  host.sql.exec(
    "INSERT INTO goal_steps(id, goal_id, seq, title, instruction, acceptance, checks_json, depends_on, status, result, updated_at) VALUES ('s1', 'g1', 1, '设计', 'old1', 'a', '[]', '[]', 'completed', '设计稿OK', ?)",
    now,
  );
  host.sql.exec(
    "INSERT INTO goal_steps(id, goal_id, seq, title, instruction, acceptance, checks_json, depends_on, status, result, updated_at) VALUES ('s2', 'g1', 2, '编码', 'old2', 'a', '[]', '[]', 'failed', '报错', ?)",
    now,
  );
  const gFork = forkGoalFromStep(host, {
    sourceGoalId: "g1",
    fromStepSeq: 2,
    modifiedStepInstruction: "改用模块化编码方案",
    now: now + 2000,
  });
  assert.equal(gFork.preservedSteps, 1);
  assert.equal(gFork.resetSteps, 1);
  const forkedSteps = host.query("SELECT seq, status, instruction, result FROM goal_steps WHERE goal_id = ? ORDER BY seq ASC", gFork.forkGoalId);
  assert.equal(forkedSteps[0]?.status, "completed");
  assert.equal(forkedSteps[0]?.result, "设计稿OK");
  assert.equal(forkedSteps[1]?.status, "pending");
  assert.equal(forkedSteps[1]?.instruction, "改用模块化编码方案");
  // 源目标步骤未被篡改
  assert.equal(host.one("SELECT instruction FROM goal_steps WHERE id = 's2'")?.instruction, "old2");
});

test("W2-4 billing ledger separates reported vs estimated costs, enforces hard caps, and alerts on spikes", () => {
  const host = createWorkerSqlHarness();
  const baseDay = Date.UTC(2026, 11, 14, 10, 0, 0);

  recordUsageLedgerEntry(host, {
    turnId: "t1", threadId: "th-1", botId: "bot-1", provider: "openai", model: "gpt-5",
    inputTokens: 1000, outputTokens: 500, costUsd: 0.02, costSource: "reported", createdAt: baseDay,
  });
  recordUsageLedgerEntry(host, {
    turnId: "t2", threadId: "th-1", botId: "bot-1", provider: "openai", model: "gpt-5",
    inputTokens: 1000, outputTokens: 500, costUsd: 0.02, costSource: "reported", createdAt: baseDay + 1000,
  });
  recordUsageLedgerEntry(host, {
    turnId: "t3", threadId: "th-1", botId: "bot-1", provider: "deepseek", model: "v4",
    inputTokens: 800, outputTokens: 200, costUsd: 0.01, costSource: "estimated", createdAt: baseDay + 2000,
  });

  const summary = summarizeBillingLedger(host, { sinceMs: Date.UTC(2026, 11, 14, 0, 0, 0) });
  assert.equal(summary.turnCount, 3);
  assert.equal(summary.reportedCostUsd, 0.04);
  assert.equal(summary.estimatedCostUsd, 0.01);
  assert.equal(summary.totalCostUsd, 0.05);
  assert.equal(summary.byProvider.openai?.reportedCostUsd, 0.04);
  assert.equal(summary.byProvider.deepseek?.estimatedCostUsd, 0.01);

  // 配置日预算硬上限 $0.10 与异常倍数 3x
  upsertBudgetPolicy(host, {
    scopeKind: "bot",
    scopeId: "bot-1",
    dailyLimitUsd: 0.10,
    monthlyLimitUsd: 1.00,
    anomalyMultiplier: 3,
  });

  // 正常未超限但触发异常消耗预警（均值 ~$0.0167，单轮 $0.05 >= 3x）
  const spike = checkBudgetAllowance(host, {
    botId: "bot-1", threadId: "th-1", estimatedNextCostUsd: 0.05, now: baseDay + 3000,
  });
  assert.equal(spike.allowed, true);
  assert.ok(spike.anomalyAlert?.message.includes("超过近期均值"));

  // 超出日预算硬上限时拦截新轮次
  const blocked = checkBudgetAllowance(host, {
    botId: "bot-1", threadId: "th-1", estimatedNextCostUsd: 0.06, now: baseDay + 3000,
  });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.blockedBy?.window, "daily");
  assert.match(blocked.blockedBy?.message ?? "", /日预算硬上限/);
});
