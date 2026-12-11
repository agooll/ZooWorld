import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { migratePersonalAgentSchema } from "../src/schema.ts";
import { exportStateSnapshot, findSnapshotSecretPaths, importStateSnapshot } from "../src/sync-store.ts";

function makeMemoryStore() {
  const db = new DatabaseSync(":memory:");
  const hasColumn = (table, col) =>
    db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === col);
  const addColumn = (table, col, def) => {
    if (!hasColumn(table, col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
  };
  const sql = {
    exec(query, ...bindings) {
      if (bindings.length === 0) {
        if (/^\s*SELECT\b/i.test(query)) {
          return { toArray: () => db.prepare(query).all() };
        }
        db.exec(query);
        return { toArray: () => [] };
      }
      const stmt = db.prepare(query);
      if (/^\s*SELECT\b/i.test(query)) {
        return { toArray: () => stmt.all(...bindings) };
      }
      stmt.run(...bindings);
      return { toArray: () => [] };
    },
  };
  const query = (q, ...b) => sql.exec(q, ...b).toArray();
  const one = (q, ...b) => query(q, ...b)[0];
  const metaGet = (key) => {
    const row = one("SELECT value FROM meta WHERE key = ?", key);
    return row ? JSON.parse(row.value) : undefined;
  };
  const metaSet = (key, value) => {
    sql.exec("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", key, JSON.stringify(value));
  };

  migratePersonalAgentSchema({
    sql,
    addColumn,
    query,
    one,
    metaGet,
    metaSet,
    defaultBotId: () => one("SELECT id FROM bots ORDER BY rowid LIMIT 1")?.id,
  });

  const ctx = /** @type {SyncStoreContext} */ ({
    sql,
    one,
    query,
    runTx(fn) {
      db.exec("BEGIN");
      try {
        const res = fn();
        db.exec("COMMIT");
        return res;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
    workerInstanceId: () => String(metaGet("worker_instance_id") ?? "test-worker"),
  });
  return { db, ctx };
}

test("sync-store: exports non-secret snapshot, blocks secret injection, merges idempotently by updated_at", () => {
  const a = makeMemoryStore();
  const b = makeMemoryStore();

  const bot = a.ctx.one("SELECT id FROM bots LIMIT 1");
  const baseThread = a.ctx.one("SELECT id FROM threads LIMIT 1");
  a.ctx.sql.exec("UPDATE threads SET title = ?, updated_at = ? WHERE id = ?", "来自本地A", 5000, baseThread.id);
  a.ctx.sql.exec(
    "INSERT INTO messages(id, thread_id, role, text, thought, tools, created_at) VALUES (?, ?, 'user', ?, '', '[]', ?)",
    "msg-sync-1",
    baseThread.id,
    "你好同步快照",
    5001,
  );
  a.ctx.sql.exec(
    "INSERT INTO memories(id, scope, thread_id, bot_id, key, value, source, created_at, updated_at) VALUES (?, 'thread', ?, ?, 'pref', 'dark', 'user', 5000, 5000)",
    "mem-1",
    baseThread.id,
    bot.id,
  );

  const snapshot = exportStateSnapshot(a.ctx);
  assert.equal(snapshot.version, 1);
  assert.deepEqual(findSnapshotSecretPaths(snapshot), []);

  // 注入 token/apiKey 字段必须被拒绝
  assert.throws(
    () => importStateSnapshot(b.ctx, { ...snapshot, bots: [{ id: "bad", name: "Bad", apiKey: "sk-123" }] }),
    /敏感字段/,
  );

  const firstImport = importStateSnapshot(b.ctx, snapshot);
  assert.equal(firstImport.ok, true);
  assert.equal(firstImport.merged.threads, 1);
  assert.equal(firstImport.merged.messages, 1);
  assert.equal(firstImport.merged.memories, 1);

  // 幂等再导：全部跳过
  const secondImport = importStateSnapshot(b.ctx, snapshot);
  assert.equal(secondImport.merged.threads, 0);
  assert.equal(secondImport.merged.messages, 0);
  assert.equal(secondImport.merged.memories, 0);

  // B 端记忆更新时间更大时不会被旧快照倒退覆盖
  b.ctx.sql.exec("UPDATE memories SET value = ?, updated_at = ? WHERE id = ?", "light", 9000, "mem-1");
  importStateSnapshot(b.ctx, snapshot);
  assert.equal(b.ctx.one("SELECT value FROM memories WHERE id = ?", "mem-1")?.value, "light");

  // 快照更新时覆盖旧记录
  const newerSnapshot = {
    ...snapshot,
    memories: snapshot.memories.map((m) => ({ ...m, value: "solarized", updated_at: 9999 })),
  };
  importStateSnapshot(b.ctx, newerSnapshot);
  assert.equal(b.ctx.one("SELECT value FROM memories WHERE id = ?", "mem-1")?.value, "solarized");
});
