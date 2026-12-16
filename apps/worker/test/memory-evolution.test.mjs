import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createAutonomyWaits } from "../src/autonomy-waits.ts";
import {
  classifyMemoryCategory,
  hasCompatibleQualifiers,
  isKeepWhenUnused,
  passesDreamGrounding,
  statedInConversation,
} from "../src/memory-gates.ts";
import { formatThreeTierMemoryPrompt } from "../src/memory-index.ts";
import { listMemoryDreamRuns, runScheduledMemoryDream } from "../src/memory-llm.ts";
import { migratePersonalAgentSchema } from "../src/schema.ts";

function setupMemoryEvolutionDb() {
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
  sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES ('b1', 'Zoo', '', 'opencode/claude-sonnet', ?)", now);
  return { sql, query, one, metaGet, metaSet, runTx };
}

test("memory-gates block hallucinations, hypotheticals, questions, and conflicting qualifiers", () => {
  const userTexts = ["我在 Windows 上用 PowerShell 5.1 开发，请用中文回答。"];
  assert.equal(statedInConversation(userTexts, "我在 Windows 上用 PowerShell 5.1 开发"), true);
  assert.equal(statedInConversation(userTexts, "我是不是在 Windows 上开发？"), false);
  assert.equal(statedInConversation(userTexts, "假如我在 Windows 上开发"), false);
  assert.equal(statedInConversation(userTexts, "用户偏好使用 macOS zsh"), false);

  assert.equal(hasCompatibleQualifiers("每 10 分钟检查一次", "每 30 分钟检查一次"), false);
  assert.equal(hasCompatibleQualifiers("不要使用 yarn 安装", "请使用 yarn 安装"), false);
  assert.equal(hasCompatibleQualifiers("输出简洁中文", "用简洁中文输出"), true);

  const corpus = "项目位于 d:\\Desktop\\repo，端口 8080，参考 https://docs.example.com/guide";
  assert.equal(passesDreamGrounding("服务端口 8080，文档 https://docs.example.com/guide", corpus), true);
  assert.equal(passesDreamGrounding("服务运行在 https://fake.evil.test/api", corpus), false);
  assert.equal(passesDreamGrounding("端口 9999 已启用", corpus), false);

  assert.equal(isKeepWhenUnused({ category: "prohibition", scope: "global", key: "k", value: "v" }), true);
  assert.equal(isKeepWhenUnused({ category: "ephemeral", scope: "global", key: "今日待办", value: "看日志" }), false);
  assert.equal(classifyMemoryCategory("红线", "严禁直接 push main"), "prohibition");
});

test("formatThreeTierMemoryPrompt injects small pool stably and tiers large pools", () => {
  const smallPool = [
    { id: "m2", botId: "b1", scope: "user", category: "about_you", key: "语言", value: "中文", source: "manual", status: "accepted", confidence: 1, tags: [], createdAt: 1, updatedAt: 1 },
    { id: "m1", botId: "b1", scope: "user", category: "prohibition", key: "禁令", value: "不删数据", source: "manual", status: "accepted", confidence: 1, tags: [], createdAt: 1, updatedAt: 1 },
  ];
  const smallOut = formatThreeTierMemoryPrompt(smallPool, [], 2000);
  assert.equal(smallOut.kept.map((m) => m.id).join(","), "m1,m2");
  assert.match(smallOut.block, /长期记忆/);

  const bigPool = Array.from({ length: 18 }, (_, i) => ({
    id: `m-${String(i).padStart(2, "0")}`,
    botId: "b1",
    scope: "global",
    category: i === 0 ? "prohibition" : "fact",
    key: `项目知识点-${i}`,
    value: "详细规范说明与注意事项 ".repeat(20),
    source: "manual",
    status: "accepted",
    confidence: 1,
    tags: [],
    createdAt: 1,
    updatedAt: 1,
  }));
  const tiered = formatThreeTierMemoryPrompt(bigPool, [bigPool[1]], 700);
  assert.match(tiered.block, /分层/);
  assert.ok(tiered.kept.some((m) => m.id === "m-00"));
});

test("runScheduledMemoryDream archives expired memories while keeping prohibitions and logs run", async () => {
  const h = setupMemoryEvolutionDb();
  const now = 1_700_000_000_000;
  h.sql.exec(
    "INSERT INTO memories(id, scope, bot_id, category, key, value, source, status, expires_at, created_at, updated_at) VALUES ('m-exp', 'global', 'b1', 'ephemeral', '临时提醒', '今天下班关灯', 'manual', 'accepted', ?, ?, ?)",
    now - 10_000, now - 50_000, now - 50_000,
  );
  h.sql.exec(
    "INSERT INTO memories(id, scope, bot_id, category, key, value, source, status, expires_at, created_at, updated_at) VALUES ('m-keep', 'global', 'b1', 'prohibition', '红线规则', '永远禁止删除生产库', 'manual', 'accepted', ?, ?, ?)",
    now - 10_000, now - 50_000, now - 50_000,
  );

  const run = await runScheduledMemoryDream({
    sql: h.sql, query: h.query, one: h.one, runTx: h.runTx, metaGet: h.metaGet, metaSet: h.metaSet,
    publish: () => {}, thread: () => undefined, daemonStatus: () => ({ online: false }),
    sendToDaemon: () => false, autonomyWaits: createAutonomyWaits(), scheduleAlarm: async () => {},
  }, { force: true, now });

  assert.ok(run);
  assert.equal(run.status, "completed");
  assert.equal(run.archivedCount, 1);
  assert.ok(h.one("SELECT archived_at FROM memories WHERE id = 'm-exp'").archived_at > 0);
  assert.equal(h.one("SELECT archived_at FROM memories WHERE id = 'm-keep'").archived_at, null);
  assert.equal(listMemoryDreamRuns(h.query, 5).length, 1);
});

test("dream consolidation never proposes merges across different room or bot ownership",async()=>{
  const h=setupMemoryEvolutionDb(),now=Date.now();
  const {runMemoryDreamConsolidation}=await import("../src/memory-dream.ts");
  for(const [id,room] of [["one","room-a"],["two","room-b"]])h.sql.exec("INSERT INTO memories(id,bot_id,scope,room_id,status,key,value,source,confidence,tags,created_at,updated_at) VALUES (?, 'b1','room',?,'accepted','项目规则','必须运行测试','manual',1,'[]',?,?)",id,room,now,now);
  const p=runMemoryDreamConsolidation({...h,publish:()=>{}},now);
  assert.equal(p.created.some(x=>x.sourceIds.includes("one")&&x.sourceIds.includes("two")),false);
});
