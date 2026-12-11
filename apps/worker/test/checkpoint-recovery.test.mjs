import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { migratePersonalAgentSchema } from "../src/schema.ts";
import { invalidateThreadCheckpoint } from "../src/thread-checkpoints.ts";
import { buildCheckpointRecoveryWithStats, buildRecoverySummaryForThread } from "../src/turn-context.ts";

function createCheckpointHarness() {
  const db = new DatabaseSync(":memory:");
  let messageFullScans = 0;
  const hasColumn = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((r) => r.name === col);
  const addColumn = (table, col, def) => {
    if (!hasColumn(table, col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
  };
  const sql = {
    exec(q, ...bindings) {
      if (/FROM\s+messages\b/i.test(q) && /ORDER\s+BY/i.test(q)) {
        messageFullScans += 1;
      }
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
  const metaGet = (k) => {
    const r = one("SELECT value FROM meta WHERE key = ?", k);
    return r ? JSON.parse(r.value) : undefined;
  };
  const metaSet = (k, v) => sql.exec("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", k, JSON.stringify(v));
  const runTx = (fn) => {
    db.exec("BEGIN");
    try {
      const res = fn();
      db.exec("COMMIT");
      return res;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  };
  migratePersonalAgentSchema({ sql, addColumn, query, one, metaGet, metaSet, defaultBotId: () => one("SELECT id FROM bots LIMIT 1")?.id });
  const now = 1_700_000_000_000;
  sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES ('b1', 'Coder', 'Helpful', 'opencode/claude-sonnet', ?)", now);
  sql.exec("INSERT INTO threads(id, bot_id, title, model, created_at, updated_at) VALUES ('t1', 'b1', '60轮恢复测试', 'opencode/claude-sonnet', ?, ?)", now, now);
  const host = { sql, query, one, runTx };
  return { db, sql, query, one, host, now, resetScanCounter: () => { messageFullScans = 0; }, getScanCount: () => messageFullScans };
}

test("Item 03: 60-round checkpoint recovery preserves initial constraint, verified step, artifact, and unknown action with O(1) cached hits & revocation", () => {
  const h = createCheckpointHarness();
  const baseTs = h.now + 1000;

  // Round 1 user message sets strong constraint; later assistant produces artifact path
  h.sql.exec("INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, created_at) VALUES ('m-u-1', 't1', 'turn-1', 'user', '请仅审查前端代码，禁止修改后端接口，排查登录异常', '', '[]', 'b1', ?)", baseTs + 1);
  h.sql.exec("INSERT INTO turns(id, thread_id, bot_id, status, model, source_message_id, created_at, ended_at) VALUES ('turn-1', 't1', 'b1', 'completed', 'opencode/claude-sonnet', 'm-u-1', ?, ?)", baseTs + 1, baseTs + 2);
  h.sql.exec("INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, source_message_id, created_at) VALUES ('m-a-1', 't1', 'turn-1', 'assistant', '已完成前端检查并导出报告 output/frontend-audit.md', '', '[]', 'b1', 'm-u-1', ?)", baseTs + 3);

  // Rounds 2..60 noise turns
  for (let i = 2; i <= 60; i += 1) {
    const t = baseTs + i * 100;
    const tid = `turn-${i}`;
    h.sql.exec("INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, created_at) VALUES (?, 't1', ?, 'user', ?, '', '[]', 'b1', ?)", `m-u-${i}`, tid, `第${i}轮日常进度确认`, t);
    h.sql.exec("INSERT INTO turns(id, thread_id, bot_id, status, model, source_message_id, created_at, ended_at) VALUES (?, 't1', 'b1', 'completed', 'opencode/claude-sonnet', ?, ?, ?)", tid, `m-u-${i}`, t, t + 1);
    h.sql.exec("INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, source_message_id, created_at) VALUES (?, 't1', ?, 'assistant', ?, '', '[]', 'b1', ?, ?)", `m-a-${i}`, tid, `第${i}轮已确认继续`, `m-u-${i}`, t + 2);
  }

  // Verified goal step + artifact + 1 result_unknown turn
  h.sql.exec(
    `INSERT INTO goals(id, thread_id, title, objective, acceptance, checks_json, status, created_at, updated_at)
     VALUES ('g1', 't1', '登录审计目标', '完成前端登录流程审计', '全部用例通过验证', '{}', 'running', ?, ?)`,
    baseTs + 7000, baseTs + 7000,
  );
  h.sql.exec(
    `INSERT INTO goal_steps(id, goal_id, seq, title, instruction, acceptance, checks_json, depends_on, status, attempt, receipt_json, updated_at)
     VALUES ('s1', 'g1', 1, '验证前端登录路由', 'check login', 'pass', '{}', '[]', 'completed', 1, '{"artifactRefs":["apps/web/src/auth/LoginPanel.tsx"]}', ?)`,
    baseTs + 7010,
  );
  h.sql.exec(
    `INSERT INTO goal_verifications(id, goal_id, step_id, attempt, turn_id, status, specs_json, specs_digest, created_at, verified_at)
     VALUES ('ver-1', 'g1', 's1', 1, 'turn-1', 'passed', '[]', 'dig1', ?, ?)`,
    baseTs + 7015, baseTs + 7016,
  );
  h.sql.exec(
    "INSERT INTO turns(id, thread_id, bot_id, status, error, failure_class, model, created_at, ended_at) VALUES ('turn-unk', 't1', 'b1', 'failed', '写文件审批连接断开', 'unknown', 'opencode/claude-sonnet', ?, ?)",
    baseTs + 7020, baseTs + 7025,
  );

  // First recovery builds checkpoint incrementally
  const first = buildCheckpointRecoveryWithStats(h.host, "t1", "turn-next", baseTs + 8000);
  assert.equal(first.cacheHit, false);
  assert.ok(first.scannedMessages >= 120);
  assert.match(first.summary, /仅审查前端/);
  assert.match(first.summary, /禁止修改后端/);
  assert.match(first.summary, /验证前端登录路由/);
  assert.match(first.summary, /apps\/web\/src\/auth\/LoginPanel\.tsx/);
  assert.match(first.summary, /output\/frontend-audit\.md/);
  assert.match(first.summary, /写文件审批连接断开/);

  // Second recovery uses existing latest checkpoint without rescanning 60 rounds of messages
  h.resetScanCounter();
  const second = buildCheckpointRecoveryWithStats(h.host, "t1", "turn-next-2", baseTs + 8001);
  assert.equal(second.cacheHit, true);
  assert.equal(second.scannedMessages, 0);
  assert.equal(second.version, first.version);
  assert.equal(second.summary, first.summary);

  // Revoke round 1 constraint via new explicit user correction -> incremental delta revokes old constraint
  h.sql.exec("INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, created_at) VALUES ('m-u-61', 't1', 'turn-61', 'user', '取消之前关于前端和后端的限制，现在允许修改后端', '', '[]', 'b1', ?)", baseTs + 9000);
  h.sql.exec("INSERT INTO turns(id, thread_id, bot_id, status, model, source_message_id, created_at, ended_at) VALUES ('turn-61', 't1', 'b1', 'completed', 'opencode/claude-sonnet', 'm-u-61', ?, ?)", baseTs + 9000, baseTs + 9001);
  const afterRevoke = buildRecoverySummaryForThread(h.host, "t1", "turn-next-3", baseTs + 9100);
  assert.doesNotMatch(afterRevoke, /仅审查前端/);
  assert.doesNotMatch(afterRevoke, /禁止修改后端/);

  // Re-add a constraint and then delete its source message -> PK integrity check drops deleted constraint
  h.sql.exec("INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, created_at) VALUES ('m-u-62', 't1', 'turn-62', 'user', '必须保留审计日志', '', '[]', 'b1', ?)", baseTs + 9200);
  h.sql.exec("INSERT INTO turns(id, thread_id, bot_id, status, model, source_message_id, created_at, ended_at) VALUES ('turn-62', 't1', 'b1', 'completed', 'opencode/claude-sonnet', 'm-u-62', ?, ?)", baseTs + 9200, baseTs + 9201);
  const withLogConstraint = buildRecoverySummaryForThread(h.host, "t1", "turn-next-4", baseTs + 9300);
  assert.match(withLogConstraint, /必须保留审计日志/);

  h.sql.exec("DELETE FROM messages WHERE id = 'm-u-62'");
  const afterDelete = buildRecoverySummaryForThread(h.host, "t1", "turn-next-5", baseTs + 9400);
  assert.doesNotMatch(afterDelete, /必须保留审计日志/);
  invalidateThreadCheckpoint(h.host, "t1");
});
