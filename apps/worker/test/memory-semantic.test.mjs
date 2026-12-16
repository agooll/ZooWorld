import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createMemory, deleteMemory, updateMemory } from "../src/memory-commands.ts";
import { searchVisibleMemoriesForThread, searchVisibleMemoriesHybrid } from "../src/memory-index.ts";
import { cosineSimilarity, memoryContentHash, upsertMemoryEmbedding } from "../src/memory-semantic.ts";
import { migratePersonalAgentSchema } from "../src/schema.ts";

function createSemanticHarness() {
  const db = new DatabaseSync(":memory:");
  const hasColumn = (table, col) =>
    db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === col);
  const addColumn = (table, col, def) => {
    if (!hasColumn(table, col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
  };
  const sql = {
    exec(query, ...bindings) {
      if (bindings.length === 0) {
        if (/^\s*SELECT\b/i.test(query)) return { toArray: () => db.prepare(query).all() };
        db.exec(query);
        return { toArray: () => [], rowsWritten: 0 };
      }
      const stmt = db.prepare(query);
      if (/^\s*SELECT\b/i.test(query)) return { toArray: () => stmt.all(...bindings) };
      const info = stmt.run(...bindings);
      return { toArray: () => [], rowsWritten: info.changes ?? 0 };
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
  migratePersonalAgentSchema({
    sql,
    addColumn,
    query,
    one,
    metaGet,
    metaSet,
    defaultBotId: () => one("SELECT id FROM bots ORDER BY rowid LIMIT 1")?.id,
  });

  const now = 1_700_000_000_000;
  sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES (?, ?, ?, ?, ?)", "bot-a", "A", "A", "m", now);
  sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES (?, ?, ?, ?, ?)", "bot-b", "B", "B", "m", now);
  sql.exec(
    "INSERT INTO threads(id, bot_id, title, model, kind, created_at, updated_at) VALUES (?, ?, ?, ?, 'direct', ?, ?)",
    "t-a", "bot-a", "A Thread", "m", now, now,
  );
  sql.exec(
    "INSERT INTO threads(id, bot_id, title, model, kind, created_at, updated_at) VALUES (?, ?, ?, ?, 'direct', ?, ?)",
    "t-b", "bot-b", "B Thread", "m", now, now,
  );

  const threadFn = (id) => {
    const r = one("SELECT * FROM threads WHERE id = ?", id);
    if (!r) return undefined;
    return { id: r.id, title: r.title, botId: r.bot_id, model: r.model, kind: r.kind, roomId: r.room_id ?? undefined, createdAt: r.created_at, updatedAt: r.updated_at, version: 1 };
  };
  const botByIdFn = (id) => {
    const r = one("SELECT * FROM bots WHERE id = ?", id);
    if (!r) return undefined;
    return { id: r.id, name: r.name, instructions: r.instructions, model: r.model, createdAt: r.created_at, updatedAt: r.created_at };
  };
  const host = {
    sql, query, one, runTx, metaGet, metaSet,
    thread: threadFn,
    botById: botByIdFn,
    isRoomMember: () => false,
    publish: () => {},
    defaultBotId: () => "bot-a",
    room: () => undefined,
  };
  return { db, sql, query, one, host };
}

// 确定性语义映射：让“报销/差旅/费用结算”共享维度 0，“数据库备份/PostgreSQL 快照”共享维度 1，“健身/跑步”共享维度 2
function mockSemanticVector(text) {
  const s = String(text).toLowerCase();
  const v = [0.01, 0.01, 0.01, 0.01];
  if (/报销|差旅|费用|结算|发票/.test(s)) v[0] += 1;
  if (/backup|database|postgres|snapshot|快照|备份/.test(s)) v[1] += 1;
  if (/跑步|健身|锻炼/.test(s)) v[2] += 1;
  if (/部署|发布|prod/.test(s)) v[3] += 1;
  return v;
}

async function insertMemory(host, payload) {
  const res = createMemory(host, payload);
  assert.equal(res.status, 201);
  const data = await res.json();
  return data.memory;
}

test("hybrid memory retrieval recalls paraphrase with zero lexical overlap while respecting scope isolation", async () => {
  const { host } = createSemanticHarness();
  const financeMem = await insertMemory(host, {
    scope: "global",
    botId: "bot-a",
    key: "出差费用结算规范",
    value: "机票与酒店发票须在月底前提交财务系统审批",
  });
  const backupMem = await insertMemory(host, {
    scope: "global",
    botId: "bot-a",
    key: "PostgreSQL nightly snapshot",
    value: "Retain compressed dumps for 14 days in cold storage",
  });
  // bot-b 的私有记忆内容完全匹配同一语义维度，绝不能跨 Bot 泄漏给 bot-a
  const otherBotMem = await insertMemory(host, {
    scope: "global",
    botId: "bot-b",
    key: "报销内部机密",
    value: "外人私密报销数据",
  });

  // 1) 纯词法检索：对零重合改写词召回不到目标记忆
  const lexicalOnly = searchVisibleMemoriesForThread(host, {
    threadId: "t-a",
    executingBotId: "bot-a",
    query: "报销怎么走",
    entry: "memory_search",
  });
  assert.equal(lexicalOnly.retrievalMode, "lexical");
  assert.equal(lexicalOnly.selected.some((m) => m.id === financeMem.id), false);

  // 2) 混合语义检索（Ollama /api/embed 格式 mock）：自动增量回填可见记忆向量并召回 Top-1
  const mockFetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    const inputs = Array.isArray(body.input) ? body.input : [body.input];
    return new Response(
      JSON.stringify({ embeddings: inputs.map((t) => mockSemanticVector(t)) }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const hybridZh = await searchVisibleMemoriesHybrid(host, {
    threadId: "t-a",
    executingBotId: "bot-a",
    query: "报销怎么走",
    entry: "memory_search",
    embeddingConfig: {
      endpointUrl: "http://127.0.0.1:11434/api/embed",
      model: "bge-m3",
      fetchImpl: mockFetch,
    },
  });
  assert.equal(hybridZh.retrievalMode, "hybrid");
  assert.equal(hybridZh.selected[0]?.id, financeMem.id);
  assert.ok(hybridZh.reasonsById[financeMem.id]?.includes("semantic_match"));
  // 严格作用域隔离：绝不泄漏 bot-b 的私有记忆
  assert.equal(hybridZh.selected.some((m) => m.id === otherBotMem.id), false);

  // 3) 英文改写召回（"database backup policy" -> "PostgreSQL nightly snapshot"）
  const hybridEn = await searchVisibleMemoriesHybrid(host, {
    threadId: "t-a",
    executingBotId: "bot-a",
    query: "database backup policy",
    entry: "memory_search",
    embeddingConfig: {
      endpointUrl: "http://127.0.0.1:11434/api/embed",
      model: "bge-m3",
      fetchImpl: mockFetch,
    },
  });
  assert.equal(hybridEn.selected[0]?.id, backupMem.id);
  assert.ok(hybridEn.reasonsById[backupMem.id]?.includes("semantic_match"));
});

test("exact key matches stay ahead of semantic matches, updates invalidate stale vectors, and offline degrades cleanly", async () => {
  const { host, one } = createSemanticHarness();
  const exactMem = await insertMemory(host, {
    scope: "global",
    botId: "bot-a",
    key: "deploy_prod",
    value: "Run smoke checks before production rollout",
  });
  const semanticMem = await insertMemory(host, {
    scope: "global",
    botId: "bot-a",
    key: "上线节奏",
    value: "每周三晚间执行常规发布窗口",
  });

  upsertMemoryEmbedding(host.sql, {
    memoryId: exactMem.id,
    model: "test-embed",
    contentHash: memoryContentHash(exactMem.key, exactMem.value, exactMem.tags),
    vector: [0, 0, 0, 1],
  });
  upsertMemoryEmbedding(host.sql, {
    memoryId: semanticMem.id,
    model: "test-embed",
    contentHash: memoryContentHash(semanticMem.key, semanticMem.value, semanticMem.tags),
    vector: [0, 0, 0, 1],
  });

  const ranked = searchVisibleMemoriesForThread(host, {
    threadId: "t-a",
    executingBotId: "bot-a",
    query: "deploy_prod",
    entry: "memory_search",
    queryEmbedding: { model: "test-embed", vector: [0, 0, 0, 1] },
  });
  assert.equal(ranked.selected[0]?.id, exactMem.id);
  assert.ok(ranked.reasonsById[exactMem.id]?.includes("exact_key"));
  assert.equal(ranked.selected[1]?.id, semanticMem.id);
  assert.ok(ranked.reasonsById[semanticMem.id]?.includes("semantic_match"));

  // 修改记忆正文后，旧向量立即失效
  updateMemory(host, semanticMem.id, { value: "改为每周五下午执行发布窗口" });
  const staleRow = one("SELECT * FROM memory_embeddings WHERE memory_id = ?", semanticMem.id);
  assert.equal(staleRow, undefined);

  // 删除记忆后，向量同步清理
  deleteMemory(host, exactMem.id);
  const deletedRow = one("SELECT * FROM memory_embeddings WHERE memory_id = ?", exactMem.id);
  assert.equal(deletedRow, undefined);

  // Embedding 服务不可达时零报错降级回词法检索
  const degraded = await searchVisibleMemoriesHybrid(host, {
    threadId: "t-a",
    executingBotId: "bot-a",
    query: "上线节奏",
    entry: "memory_search",
    embeddingConfig: {
      endpointUrl: "http://127.0.0.1:11434/api/embed",
      model: "bge-m3",
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED");
      },
    },
  });
  assert.equal(degraded.retrievalMode, "lexical");
  assert.equal(degraded.selected[0]?.id, semanticMem.id);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
});
