import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { handleCToolCall } from "../src/c-tools-handler.ts";
import { createMemory, decideMemory, deleteMemory, supersedeMemory, updateMemory } from "../src/memory-commands.ts";
import { backfillMemoryIndexStep, searchVisibleMemoriesForThread } from "../src/memory-index.ts";
import { memoriesForThread } from "../src/memory-queries.ts";
import { migratePersonalAgentSchema } from "../src/schema.ts";
import { buildTurnExecutionPayload } from "../src/turn-context.ts";

function createMemoryHarness() {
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
  sql.exec(
    "INSERT INTO bots(id, name, instructions, model, created_at) VALUES (?, ?, ?, ?, ?)",
    "bot-dev", "开发", "Dev", "opencode/claude-sonnet", now,
  );
  sql.exec(
    "INSERT INTO bots(id, name, instructions, model, created_at) VALUES (?, ?, ?, ?, ?)",
    "bot-other", "外人", "Other", "opencode/claude-sonnet", now,
  );
  sql.exec(
    "INSERT INTO threads(id, bot_id, title, model, kind, created_at, updated_at) VALUES (?, ?, ?, ?, 'direct', ?, ?)",
    "t-dev", "bot-dev", "Dev Thread", "opencode/claude-sonnet", now, now,
  );
  sql.exec(
    "INSERT INTO threads(id, bot_id, title, model, kind, created_at, updated_at) VALUES (?, ?, ?, ?, 'direct', ?, ?)",
    "t-other", "bot-other", "Other Thread", "opencode/claude-sonnet", now, now,
  );
  sql.exec(
    "INSERT INTO rooms(id, title, coordinator_bot_id, thread_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    "room-1", "研发室", "bot-dev", "t-room-1", now, now,
  );
  sql.exec(
    "INSERT INTO threads(id, bot_id, title, model, kind, room_id, created_at, updated_at) VALUES (?, ?, ?, ?, 'room', ?, ?, ?)",
    "t-room-1", "bot-dev", "研发话题", "opencode/claude-sonnet", "room-1", now, now,
  );
  sql.exec(
    "INSERT INTO room_members(room_id, bot_id, role, joined_at, removed_at) VALUES (?, ?, 'coordinator', ?, NULL)",
    "room-1", "bot-dev", now,
  );

  const traces = [];
  const toolReplies = [];

  const threadFn = (id) => {
    const r = one("SELECT * FROM threads WHERE id = ?", id);
    if (!r) return undefined;
    return {
      id: r.id,
      title: r.title,
      botId: r.bot_id,
      model: r.model,
      kind: r.kind,
      roomId: r.room_id ?? undefined,
      acpSessionId: r.acp_session_id ?? undefined,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      version: 1,
    };
  };
  const botByIdFn = (id) => {
    const r = one("SELECT * FROM bots WHERE id = ?", id);
    if (!r) return undefined;
    return { id: r.id, name: r.name, instructions: r.instructions, model: r.model, createdAt: r.created_at, updatedAt: r.created_at };
  };
  const isRoomMemberFn = (roomId, botId) => Boolean(
    one("SELECT 1 FROM room_members WHERE room_id = ? AND bot_id = ? AND removed_at IS NULL", roomId, botId),
  );
  const memHost = {
    sql, query, one, runTx, metaGet, metaSet,
    thread: threadFn,
    botById: botByIdFn,
    isRoomMember: isRoomMemberFn,
    publish: () => {},
    defaultBotId: () => "bot-dev",
    room: (id) => (id === "room-1" ? { id: "room-1", coordinatorBotId: "bot-dev", threadId: "t-room-1" } : undefined),
  };

  return {
    db,
    sql,
    query,
    one,
    runTx,
    metaGet,
    metaSet,
    traces,
    toolReplies,
    memHost,
    threadFn,
    botByIdFn,
    isRoomMemberFn,
    recordTrace(turnId, key, kind, payload) {
      traces.push({ turnId, key, kind, payload });
      return true;
    },
    turnHost() {
      return {
        sql,
        query,
        one,
        runTx,
        publish: () => {},
        thread: threadFn,
        allBots: () => [botByIdFn("bot-dev"), botByIdFn("bot-other")].filter(Boolean),
        botById: botByIdFn,
        isRoomMember: isRoomMemberFn,
        memoriesForThread: (tid, bid) => memoriesForThread(memHost, tid, bid),
        expectedMemoryVersion: () => "m1:0:0:0",
        room: () => undefined,
      };
    },
    cToolHost(turnId, threadId, botId, sessionId = "s-1") {
      return {
        sql,
        one,
        query,
        runTx,
        turnFromRow: (row) => ({ id: row.id, threadId: row.thread_id, status: row.status, botId: row.bot_id, mode: row.mode ?? "execute" }),
        thread: threadFn,
        cToolNamesForRow: () => ["memory_search", "memory_propose"],
        isRoomMember: isRoomMemberFn,
        roomMemberRows: () => [],
        approvalById: () => undefined,
        memoriesForThread: (tid, bid) => memoriesForThread(memHost, tid, bid),
        memory: () => undefined,
        botTaskByChildTurn: () => undefined,
        botById: botByIdFn,
        allBots: () => [],
        engine: () => ({ defaultModel: "opencode/claude-sonnet", available: true, models: [] }),
        daemonStatus: () => ({ online: true }),
        replyToolCall: (_reqId, _b, payload) => { toolReplies.push(payload); },
        rejectToolCall: (_msg, _b, code, error) => { toolReplies.push({ ok: false, code, error }); },
        recordTrace: (tid, key, kind, payload) => { traces.push({ turnId: tid, key, kind, payload }); return true; },
        publish: () => {},
        publishBotTask: () => {},
        scheduleAlarm: async () => {},
      };
    },
  };
}

test("Item 01: finds old release_check_command behind 1000 newer memories across all 3 entrypoints before, during, and after incremental backfill", () => {
  const h = createMemoryHarness();
  const oldTs = 1_600_000_000_000;

  // Simulate legacy unindexed table (indexed_at IS NULL, key_norm IS NULL)
  h.sql.exec(
    `INSERT INTO memories(id, bot_id, scope, status, key, value, source, confidence, tags, created_at, updated_at)
     VALUES (?, 'bot-dev', 'global', 'accepted', 'release_check_command', 'npm run check:release-v1', 'manual', 0.9, '["release","deploy"]', ?, ?)`,
    "mem-target", oldTs, oldTs,
  );
  h.sql.exec(
    `INSERT INTO memories(id, bot_id, scope, status, key, value, source, confidence, tags, created_at, updated_at)
     VALUES (?, 'bot-dev', 'global', 'accepted', 'config_endpoint', 'https://config.internal/v2', 'manual', 0.9, '["config"]', ?, ?)`,
    "mem-syn", oldTs + 10, oldTs + 10,
  );
  h.sql.exec(
    `INSERT INTO memories(id, bot_id, scope, room_id, status, key, value, source, confidence, tags, created_at, updated_at)
     VALUES (?, 'bot-dev', 'room', 'room-1', 'accepted', 'room_deploy_rule', '仅研发室成员可见', 'room_proposal', 1.0, '["deploy"]', ?, ?)`,
    "mem-room", oldTs + 20, oldTs + 20,
  );

  // Insert 1000 newer unrelated records pushing target far past top-100 LIMIT
  h.runTx(() => {
    for (let i = 0; i < 1000; i += 1) {
      const ts = 1_700_000_000_000 + i;
      h.sql.exec(
        `INSERT INTO memories(id, bot_id, scope, status, key, value, source, confidence, tags, created_at, updated_at)
         VALUES (?, 'bot-dev', 'global', 'accepted', ?, ?, 'manual', 1.0, '["noise"]', ?, ?)`,
        `noise-${i}`, `unrelated_note_${i}`, `Daily log entry number ${i}`, ts, ts,
      );
    }
  });

  // Helper calling all 3 entrypoints
  const verifyAllThree = (phaseLabel) => {
    // 1. Chat entrypoint
    const chatPayload = buildTurnExecutionPayload(h.turnHost(), {
      thread: h.threadFn("t-dev"),
      bot: h.botByIdFn("bot-dev"),
      model: "opencode/claude-sonnet",
      daemonId: "d1",
      turnId: `turn-chat-${phaseLabel}`,
      cutoffCreatedAt: Date.now(),
      displayText: "请执行 release_check_command",
      memoryQuery: "请执行 release_check_command",
    });
    assert.equal(chatPayload.ok, true);
    assert.equal(chatPayload.memorySelection.items[0]?.memoryId, "mem-target", `${phaseLabel}: chat should rank mem-target #1`);
    assert.match(chatPayload.prompt, /npm run check:release-v1/);
    assert.equal(JSON.stringify(chatPayload.memoryRecallTrace).includes("npm run check:release-v1"), false);
    assert.equal(JSON.stringify(chatPayload.memoryRecallTrace).includes("release_check_command"), false);

    // 2. Goal step entrypoint
    const goalRes = searchVisibleMemoriesForThread(h.memHost, {
      threadId: "t-dev",
      executingBotId: "bot-dev",
      query: "Goal objective: check release_check_command",
      entry: "goal_step",
      turnId: `turn-goal-${phaseLabel}`,
    });
    assert.equal(goalRes.selected[0]?.id, "mem-target", `${phaseLabel}: goal step should rank mem-target #1`);

    // 3. Active memory_search tool entrypoint
    const args = { query: "release_check_command", scope: "auto", limit: 5 };
    const digest = createHash("sha256").update(JSON.stringify({ limit: 5, query: "release_check_command", scope: "auto" })).digest("hex");
    const toolTurnId = `turn-tool-${phaseLabel}`;
    h.sql.exec("INSERT OR REPLACE INTO turns(id, thread_id, bot_id, status, model, daemon_id, daemon_generation, session_id, c_tools_json, created_at) VALUES (?, 't-dev', 'bot-dev', 'running', 'opencode/claude-sonnet', 'd1', 1, 's-1', '[\"memory_search\"]', 1)", toolTurnId);
    h.sql.exec("INSERT OR REPLACE INTO approvals(id, turn_id, thread_id, tool, summary, options_json, status, decision, args_digest, daemon_id, daemon_generation, created_at) VALUES (?, ?, 't-dev', 'memory_search', 'search', '[]', 'allowed', 'allow', ?, 'd1', 1, 1)", `app-${phaseLabel}`, toolTurnId, digest);
    h.toolReplies.length = 0;
    handleCToolCall(
      { ...h.cToolHost(toolTurnId, "t-dev", "bot-dev"), recordTrace: h.recordTrace.bind(h) },
      { type: "tool.call", requestId: `req-${phaseLabel}`, turnId: toolTurnId, tool: "memory_search", args, sessionId: "s-1" },
      { daemonId: "d1", connectionEpoch: 1 },
    );
    assert.equal(h.toolReplies[0]?.ok, true);
    assert.equal(h.toolReplies[0]?.result?.memories?.[0]?.key, "release_check_command");

    // Unauthorized bot gets zero hits
    const otherRes = searchVisibleMemoriesForThread(h.memHost, {
      threadId: "t-other",
      executingBotId: "bot-other",
      query: "release_check_command",
      entry: "chat",
    });
    assert.equal(otherRes.selected.length, 0);

    // Synonym query still matches
    const synRes = searchVisibleMemoriesForThread(h.memHost, {
      threadId: "t-dev",
      executingBotId: "bot-dev",
      query: "查找系统配置",
      entry: "chat",
    });
    assert.equal(synRes.selected[0]?.id, "mem-syn");
  };

  // Phase 1: Before any backfill runs
  verifyAllThree("before-backfill");

  // Phase 2: Partial backfill (simulate interruption / restart after 400 rows, mem-target still unindexed)
  for (let i = 0; i < 4; i += 1) {
    const step = backfillMemoryIndexStep(h.memHost, 100);
    assert.equal(step.processed, 100);
  }
  const midRow = h.one("SELECT indexed_at FROM memories WHERE id = 'mem-target'");
  assert.equal(midRow.indexed_at, null);
  verifyAllThree("mid-backfill");

  // Phase 3: Finish remaining backfill across restart
  let safety = 0;
  while (safety++ < 20) {
    const step = backfillMemoryIndexStep(h.memHost, 100);
    if (step.remaining === 0) break;
  }
  assert.equal(h.one("SELECT COUNT(*) AS cnt FROM memories WHERE indexed_at IS NULL").cnt, 0);
  verifyAllThree("after-backfill");

  // Update, supersede, delete & room membership revocation
  updateMemory(h.memHost, "mem-target", { value: "npm run check:release-v2" });
  const afterUpdate = searchVisibleMemoriesForThread(h.memHost, { threadId: "t-dev", executingBotId: "bot-dev", query: "release_check_command" });
  assert.equal(afterUpdate.selected[0]?.value, "npm run check:release-v2");

  supersedeMemory(h.memHost, "mem-target", { value: "npm run check:release-v3" });
  const afterSupersede = searchVisibleMemoriesForThread(h.memHost, { threadId: "t-dev", executingBotId: "bot-dev", query: "release_check_command" });
  assert.equal(afterSupersede.selected.length, 1);
  assert.equal(afterSupersede.selected[0]?.value, "npm run check:release-v3");

  // Delete supersedes target -> 0 hits
  deleteMemory(h.memHost, afterSupersede.selected[0].id);
  const afterDelete = searchVisibleMemoriesForThread(h.memHost, { threadId: "t-dev", executingBotId: "bot-dev", query: "release_check_command" });
  assert.equal(afterDelete.selected.length, 0);

  // Room visibility & removal check
  const inRoom = searchVisibleMemoriesForThread(h.memHost, { threadId: "t-room-1", executingBotId: "bot-dev", query: "room_deploy_rule" });
  assert.equal(inRoom.selected[0]?.id, "mem-room");
  h.sql.exec("UPDATE room_members SET removed_at = ? WHERE room_id = 'room-1' AND bot_id = 'bot-dev'", Date.now());
  const outRoom = searchVisibleMemoriesForThread(h.memHost, { threadId: "t-room-1", executingBotId: "bot-dev", query: "room_deploy_rule" });
  assert.equal(outRoom.selected.length, 0);

  // Check manual create + propose + accept immediately indexes
  const createdRes = createMemory(h.memHost, { botId: "bot-dev", scope: "global", key: "hotfix_script", value: "./scripts/hotfix.sh" });
  assert.equal(createdRes.status, 201);
  assert.equal(
    searchVisibleMemoriesForThread(h.memHost, { threadId: "t-dev", executingBotId: "bot-dev", query: "hotfix_script" }).selected[0]?.key,
    "hotfix_script",
  );
  h.sql.exec("UPDATE room_members SET removed_at = NULL WHERE room_id = 'room-1' AND bot_id = 'bot-dev'");
  const proposedRes = createMemory(h.memHost, { threadId: "t-room-1", botId: "bot-dev", scope: "room", key: "qa_gate", value: "must run light+dark" });
  assert.equal(proposedRes.status, 201);
  const proposedId = JSON.parse(JSON.stringify(h.one("SELECT id FROM memories WHERE key = 'qa_gate'"))).id;
  assert.equal(searchVisibleMemoriesForThread(h.memHost, { threadId: "t-room-1", executingBotId: "bot-dev", query: "qa_gate" }).selected.length, 0);
  decideMemory(h.memHost, proposedId, { decision: "accept" });
  assert.equal(searchVisibleMemoriesForThread(h.memHost, { threadId: "t-room-1", executingBotId: "bot-dev", query: "qa_gate" }).selected[0]?.key, "qa_gate");
});
