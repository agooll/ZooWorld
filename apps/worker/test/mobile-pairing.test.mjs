import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { consumeMobilePairingCode, createMobilePairingCode } from "../src/mobile-pairing.ts";
import { migratePersonalAgentSchema } from "../src/schema.ts";

function createPairingHarness() {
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
  const metaGet = (k) => { const r = one("SELECT value FROM meta WHERE key = ?", k); return r ? JSON.parse(r.value) : undefined; };
  const metaSet = (k, v) => sql.exec("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", k, JSON.stringify(v));
  migratePersonalAgentSchema({ sql, addColumn, query, one, metaGet, metaSet, defaultBotId: () => one("SELECT id FROM bots LIMIT 1")?.id });
  return { sql, query, one };
}

test("mobile one-time QR pairing stores only hash, succeeds once, rejects replay and expiry", () => {
  const host = createPairingHarness();
  const now = 1_700_000_000_000;
  const created = createMobilePairingCode(host, { label: "iPhone", ttlMs: 300_000, now });
  assert.equal(created.ttlSeconds, 300);
  assert.ok(created.code.length >= 24);

  // 数据库绝不保存明文配对码
  const rows = host.query("SELECT code_hash FROM mobile_pair_codes");
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0]?.code_hash, created.code);

  // 首次兑换成功
  const first = consumeMobilePairingCode(host, created.code, now + 10_000);
  assert.equal(first.ok, true);

  // 二次重放被严格拒绝
  const replay = consumeMobilePairingCode(host, created.code, now + 11_000);
  assert.equal(replay.ok, false);

  // 过期配对码被严格拒绝
  const expiring = createMobilePairingCode(host, { ttlMs: 60_000, now });
  const expired = consumeMobilePairingCode(host, expiring.code, now + 61_000);
  assert.equal(expired.ok, false);
});
