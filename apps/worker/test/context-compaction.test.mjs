import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createAutonomyWaits } from "../src/autonomy-waits.ts";
import {
  buildIncrementalMemoryDeltaBlock,
  compactThreadContext,
  extractRetainedProhibitions,
  listThreadCompactions,
  shouldProactivelyCompact,
} from "../src/context-compaction.ts";
import { migratePersonalAgentSchema } from "../src/schema.ts";

function setupCompactionDb() {
  const db = new DatabaseSync(":memory:");
  const hasCol = (t, c) => db.prepare(`PRAGMA table_info(${t})`).all().some((r) => r.name === c);
  const addCol = (t, c, d) => { if (!hasCol(t, c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${d}`); };
  const query = (q, ...args) => (/^\s*SELECT\b/i.test(q) ? db.prepare(q).all(...args) : (args.length ? db.prepare(q).run(...args) : db.exec(q), []));
  const one = (q, ...args) => query(q, ...args)[0];
  const sql = {
    exec(q, ...args) {
      if (args.length === 0) {
        if (/^\s*SELECT\b/i.test(q)) return { toArray: () => db.prepare(q).all() };
        db.exec(q);
        return { toArray: () => [], rowsWritten: 0 };
      }
      const stmt = db.prepare(q);
      if (/^\s*SELECT\b/i.test(q)) return { toArray: () => stmt.all(...args) };
      const res = stmt.run(...args);
      return { toArray: () => [], rowsWritten: res.changes ?? 0 };
    },
  };
  const metaGet = (k) => { const r = one("SELECT value FROM meta WHERE key = ?", k); return r ? JSON.parse(r.value) : undefined; };
  const metaSet = (k, v) => sql.exec("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", k, JSON.stringify(v));
  const runTx = (fn) => { db.exec("BEGIN"); try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } };
  migratePersonalAgentSchema({ sql, addColumn: addCol, query, one, metaGet, metaSet, defaultBotId: () => "b1" });

  const now = 1_700_000_000_000;
  sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES ('b1', 'Coder', '', 'opencode/claude-sonnet', ?)", now);
  sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, acp_session_id, created_at, updated_at) VALUES ('t1', 'b1', '重型重构', 'opencode/claude-sonnet', 'direct', 'sess-old', ?, ?)", now, now);
  return { db, sql, query, one, runTx };
}

test("shouldProactivelyCompact applies min(75%, 160k) ceiling cleanly", () => {
  assert.equal(shouldProactivelyCompact(74_999, 100_000), false);
  assert.equal(shouldProactivelyCompact(75_000, 100_000), true);
  assert.equal(shouldProactivelyCompact(159_999, 1_000_000), false);
  assert.equal(shouldProactivelyCompact(160_000, 1_000_000), true);
});

test("extractRetainedProhibitions preserves user red lines verbatim", () => {
  const prohibitions = extractRetainedProhibitions([
    { role: "user", text: "请不要自动执行 git push 到远程；另外以后绝不修改数据库迁移历史文件。" },
    { role: "assistant", text: "不要在回答里忽略这条" },
  ]);
  assert.equal(prohibitions.length, 2);
  assert.match(prohibitions[0], /不要自动执行 git push/);
  assert.match(prohibitions[1], /绝不修改数据库迁移历史文件/);
});

test("buildIncrementalMemoryDeltaBlock appends delta after lastSyncedAt without full wipe", () => {
  const h = setupCompactionDb();
  const t = { id: "t1", botId: "b1", title: "重构", model: "opencode/claude-sonnet", kind: "direct", createdAt: 1000, updatedAt: 1000 };
  h.sql.exec(
    "INSERT INTO memories(id, scope, bot_id, key, value, source, status, created_at, updated_at) VALUES ('m-new', 'user', 'b1', '打包命令', '使用 npm run build:desktop', 'manual', 'accepted', 2000, 5000)",
  );
  h.sql.exec(
    "INSERT INTO memories(id, scope, bot_id, key, value, source, status, created_at, updated_at) VALUES ('m-old', 'user', 'b1', '旧打包脚本', 'sh pack.sh', 'manual', 'superseded', 1000, 5500)",
  );
  const delta = buildIncrementalMemoryDeltaBlock({
    query: h.query,
    one: h.one,
    thread: () => t,
    memoriesForThread: () => [{
      id: "m-new", botId: "b1", scope: "user", key: "打包命令", value: "使用 npm run build:desktop",
      source: "manual", confidence: 1, tags: [], createdAt: 2000, updatedAt: 5000,
    }],
  }, t, "b1", 3000);
  assert.match(delta, /\[记忆增量同步/);
  assert.match(delta, /\+ \[user\] 打包命令/);
  assert.match(delta, /- \[已失效\/superseded\] 旧打包脚本/);
});

test("compactThreadContext persists summary with verbatim prohibitions and rotates session id", async () => {
  const h = setupCompactionDb();
  const base = 1_700_000_000_000;
  for (let i = 1; i <= 6; i += 1) {
    const role = i % 2 === 1 ? "user" : "assistant";
    const text = i === 1
      ? "以后千万别用 npm run db:reset，生产表会丢失"
      : `第 ${i} 条工程讨论记录，确认 module-${i} 编译通过。`;
    h.sql.exec(
      "INSERT INTO messages(id, thread_id, role, text, thought, tools, created_at) VALUES (?, 't1', ?, ?, '', '[]', ?)",
      `msg-${i}`, role, text, base + i * 1000,
    );
  }
  const host = {
    sql: h.sql, query: h.query, one: h.one, runTx: h.runTx,
    publish: () => {},
    thread: (id) => {
      const r = h.one("SELECT * FROM threads WHERE id = ?", id);
      return r ? { id: r.id, title: r.title, botId: r.bot_id, model: r.model, kind: r.kind, acpSessionId: r.acp_session_id ?? undefined, createdAt: r.created_at, updatedAt: r.updated_at } : undefined;
    },
    botById: () => ({ id: "b1", name: "Coder", instructions: "", model: "opencode/claude-sonnet" }),
    room: () => undefined,
    daemonStatus: () => ({ online: false }),
    sendToDaemon: () => false,
    autonomyWaits: createAutonomyWaits(),
    scheduleAlarm: async () => {},
  };

  const result = await compactThreadContext(host, "t1", "manual");
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.compaction.trigger, "manual");
  assert.match(result.compaction.summary, /千万别用 npm run db:reset/);
  assert.equal(h.one("SELECT acp_session_id FROM threads WHERE id = 't1'").acp_session_id, null);
  const listed = listThreadCompactions(h.query, "t1");
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, result.compaction.id);
});
