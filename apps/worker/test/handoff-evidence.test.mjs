import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { handleCToolCall } from "../src/c-tools-handler.ts";
import { buildHandoffPromptTranscript, finalizeHandoffTurn, readHandoffMessageSegment, recordRoomHandoff } from "../src/handoff-store.ts";
import { migratePersonalAgentSchema } from "../src/schema.ts";
import { enqueueAutoHandoffTurns, selectSharedRoomHistory } from "../src/turn-context.ts";

function createHandoffHarness() {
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
  sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES (?, ?, ?, ?, ?)", "bot-dev", "开发Bot", "Dev", "opencode/claude-sonnet", now);
  sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES (?, ?, ?, ?, ?)", "bot-rev", "评审Bot", "Review", "opencode/claude-sonnet", now);
  sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES (?, ?, ?, ?, ?)", "bot-txt", "文本Bot", "Text", "acp:claude/sonnet", now);
  sql.exec("INSERT INTO rooms(id, title, coordinator_bot_id, thread_id, version, created_at, updated_at) VALUES ('room-1', '协作群', 'bot-dev', 't-room', 1, ?, ?)", now, now);
  sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, room_id, created_at, updated_at) VALUES ('t-room', 'bot-dev', '话题1', 'opencode/claude-sonnet', 'room', 'room-1', ?, ?)", now, now);
  sql.exec("INSERT INTO room_members(room_id, bot_id, role, joined_at, removed_at) VALUES ('room-1', 'bot-dev', 'coordinator', ?, NULL)", now);
  sql.exec("INSERT INTO room_members(room_id, bot_id, role, joined_at, removed_at) VALUES ('room-1', 'bot-rev', 'member', ?, NULL)", now);
  sql.exec("INSERT INTO room_members(room_id, bot_id, role, joined_at, removed_at) VALUES ('room-1', 'bot-txt', 'member', ?, NULL)", now);

  // Add artifact & verification linked to thread
  sql.exec(
    `INSERT INTO artifacts(artifact_id, version, sha256, media_type, bytes, storage, scope_kind, scope_id, uri, content, created_at)
     VALUES ('art-report-1', 1, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'text/plain', 120, 'worker', 'thread', 't-room', 'worker://art-report-1', 'report artifact', ?)`,
    now,
  );

  const traces = [];
  const toolReplies = [];
  const isRoomMemberFn = (roomId, botId) => Boolean(one("SELECT 1 FROM room_members WHERE room_id = ? AND bot_id = ? AND removed_at IS NULL", roomId, botId));
  const threadFn = (id) => {
    const r = one("SELECT * FROM threads WHERE id = ?", id);
    if (!r) return undefined;
    return { id: r.id, title: r.title, botId: r.bot_id, model: r.model, kind: r.kind, roomId: r.room_id, createdAt: r.created_at, updatedAt: r.updated_at, version: 1 };
  };
  const botByIdFn = (id) => {
    const r = one("SELECT * FROM bots WHERE id = ?", id);
    return r ? { id: r.id, name: r.name, instructions: r.instructions, model: r.model, createdAt: r.created_at, updatedAt: r.created_at } : undefined;
  };
  const roomObj = {
    id: "room-1",
    title: "协作群",
    coordinatorBotId: "bot-dev",
    threadId: "t-room",
    members: [
      { botId: "bot-dev", name: "开发Bot", model: "opencode/claude-sonnet", role: "coordinator", joinedAt: now },
      { botId: "bot-rev", name: "评审Bot", model: "opencode/claude-sonnet", role: "member", joinedAt: now },
      { botId: "bot-txt", name: "文本Bot", model: "acp:claude/sonnet", role: "member", joinedAt: now },
    ],
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
  const turnHost = {
    sql,
    query,
    one,
    runTx,
    publish: () => {},
    drafts: new Map(),
    dispatchingThreads: new Set(),
    thread: threadFn,
    allBots: () => ["bot-dev", "bot-rev", "bot-txt"].map(botByIdFn),
    botById: botByIdFn,
    room: (id) => (id === "room-1" ? roomObj : undefined),
    isRoomMember: isRoomMemberFn,
    availableModels: () => [],
  };

  return { db, sql, query, one, runTx, traces, toolReplies, isRoomMemberFn, threadFn, botByIdFn, turnHost, roomObj, now };
}

test("Item 02: 30,000-char handoff preserves user/upstream IDs, serves middle failure via read_handoff, blocks removed member, and handles text-only missing_input", () => {
  const h = createHandoffHarness();
  const baseTs = h.now + 1000;

  // User original task message + Upstream completed turn + 30,000-char report with failure ONLY at midpoint
  h.sql.exec("INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, created_at) VALUES ('msg-user-1', 't-room', 'turn-user-1', 'user', '请研发完成构建后交给评审核对日志', '', '[]', 'bot-dev', ?)", baseTs);
  h.sql.exec("INSERT INTO turns(id, thread_id, bot_id, status, model, source_message_id, created_at) VALUES ('turn-dev-1', 't-room', 'bot-dev', 'completed', 'opencode/claude-sonnet', 'msg-user-1', ?)", baseTs + 1);

  const head = `HEAD: 开始构建模块\n${"a".repeat(14_800)}\n`;
  const middleEvidence = "[失败编号 FAIL-9942] 失败原因：worker shard OOM at step compile-web";
  const tail = `\n${"b".repeat(15_200 - middleEvidence.length)}\n请 @评审Bot 核对结论。`;
  const fullReport = head + middleEvidence + tail;
  assert.ok(fullReport.length >= 30_000);

  h.sql.exec(
    "INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, source_message_id, created_at) VALUES ('msg-up-1', 't-room', 'turn-dev-1', 'assistant', ?, '', '[]', 'bot-dev', 'msg-user-1', ?)",
    fullReport, baseTs + 2,
  );

  // 1) Engine WITH read_handoff tool
  h.sql.exec("INSERT INTO turns(id, thread_id, bot_id, status, model, daemon_id, daemon_generation, session_id, c_tools_json, created_at) VALUES ('turn-rev-1', 't-room', 'bot-rev', 'running', 'opencode/claude-sonnet', 'd1', 1, 's-rev', '[\"read_handoff\"]', ?)", baseTs + 3);
  const handoffId = recordRoomHandoff(h.turnHost, {
    roomId: "room-1",
    threadId: "t-room",
    turnId: "turn-rev-1",
    userMessageId: "msg-user-1",
    upstreamMessageId: "msg-up-1",
    upstreamTurnId: "turn-dev-1",
    fromBotId: "bot-dev",
    toBotId: "bot-rev",
  });
  const stored = h.one("SELECT * FROM room_handoffs WHERE id = ?", handoffId);
  assert.equal(stored.user_message_id, "msg-user-1");
  assert.equal(stored.upstream_message_id, "msg-up-1");
  assert.equal(stored.room_id, "room-1");
  assert.equal(stored.thread_id, "t-room");
  assert.equal(stored.submitted, 0);

  const selectedWithTool = selectSharedRoomHistory(h.turnHost, h.threadFn("t-room"), h.botByIdFn("bot-rev"), undefined, "msg-user-1", "turn-rev-1", baseTs + 5, {
    turnId: "turn-rev-1",
    hasReadHandoffTool: true,
  });
  assert.match(selectedWithTool.text, /msg:msg-up-1/);
  assert.match(selectedWithTool.text, /原文长度=\d+/);
  assert.match(selectedWithTool.text, /read_handoff/);
  assert.match(selectedWithTool.text, /art-report-1/);
  assert.equal(h.one("SELECT delivery_mode, missing_input FROM room_handoffs WHERE id = ?", handoffId).delivery_mode, "excerpt");
  assert.equal(h.one("SELECT missing_input FROM room_handoffs WHERE id = ?", handoffId).missing_input, 0);

  // Simulate read_handoff segment read retrieving middle chunk
  const segArgs = { messageId: "msg-up-1", offset: head.length - 50, length: 500 };
  const digest = createHash("sha256").update(JSON.stringify({ length: 500, messageId: "msg-up-1", offset: head.length - 50 })).digest("hex");
  h.sql.exec("INSERT INTO approvals(id, turn_id, thread_id, tool, summary, options_json, status, decision, args_digest, daemon_id, daemon_generation, created_at) VALUES ('app-rh-1', 'turn-rev-1', 't-room', 'read_handoff', 'read', '[]', 'allowed', 'allow', ?, 'd1', 1, ?)", digest, baseTs + 4);
  const cToolHost = {
    sql: h.sql,
    one: h.one,
    query: h.query,
    runTx: h.runTx,
    turnFromRow: (r) => ({ id: r.id, threadId: r.thread_id, status: r.status, botId: r.bot_id, mode: "execute" }),
    thread: h.threadFn,
    cToolNamesForRow: () => ["read_handoff"],
    isRoomMember: h.isRoomMemberFn,
    roomMemberRows: () => [],
    approvalById: () => undefined,
    memoriesForThread: () => [],
    memory: () => undefined,
    botTaskByChildTurn: () => undefined,
    botById: h.botByIdFn,
    allBots: () => [],
    engine: () => ({ defaultModel: "opencode/claude-sonnet", available: true, models: [] }),
    daemonStatus: () => ({ online: true }),
    replyToolCall: (_reqId, _b, payload) => h.toolReplies.push(payload),
    rejectToolCall: (_msg, _b, code, error) => h.toolReplies.push({ ok: false, code, error }),
    recordTrace: (tid, key, kind, payload) => { h.traces.push({ tid, key, kind, payload }); return true; },
    publish: () => {},
    publishBotTask: () => {},
    scheduleAlarm: async () => {},
  };
  handleCToolCall(cToolHost, { type: "tool.call", requestId: "req-rh-1", turnId: "turn-rev-1", tool: "read_handoff", args: segArgs, sessionId: "s-rev" }, { daemonId: "d1", connectionEpoch: 1 });
  assert.equal(h.toolReplies[0]?.ok, true);
  assert.match(h.toolReplies[0]?.result?.segmentText, /FAIL-9942/);
  assert.equal(h.one("SELECT delivery_mode FROM room_handoffs WHERE id = ?", handoffId).delivery_mode, "segments");

  // Failure before submission does NOT mark submitted = 1
  finalizeHandoffTurn(
    { sql: h.sql, one: h.one, recordTrace: (tid, key, kind, payload) => { h.traces.push({ tid, key, kind, payload }); return true; } },
    { turnId: "turn-rev-1", status: "failed", promptSubmitted: false, replyText: "" },
  );
  assert.equal(h.one("SELECT submitted FROM room_handoffs WHERE id = ?", handoffId).submitted, 0);

  // Deduplication: re-enqueueing for same upstream & target reuses/skips duplicate when active/submitted
  h.sql.exec("UPDATE room_handoffs SET submitted = 1 WHERE id = ?", handoffId);
  enqueueAutoHandoffTurns(h.turnHost, h.roomObj, h.threadFn("t-room"), [h.botByIdFn("bot-rev")], "msg-user-1", "round-1", {
    upstreamMessageId: "msg-up-1",
    upstreamTurnId: "turn-dev-1",
    fromBotId: "bot-dev",
  });
  assert.equal(h.query("SELECT id FROM room_handoffs WHERE upstream_message_id = 'msg-up-1' AND to_bot_id = 'bot-rev'").length, 1);

  // Removed member cannot read segment
  h.sql.exec("UPDATE room_members SET removed_at = ? WHERE room_id = 'room-1' AND bot_id = 'bot-rev'", baseTs + 10);
  const removedRes = readHandoffMessageSegment({ sql: h.sql, one: h.one, isRoomMember: h.isRoomMemberFn }, { roomId: "room-1", botId: "bot-rev", messageId: "msg-up-1", offset: 0, length: 500 });
  assert.equal(removedRes.ok, false);
  assert.equal(removedRes.code, "ROOM_MEMBER_REMOVED");

  // 2) Text-only engine WITHOUT read_handoff: host assembles middle failure segment and flags missing_input = 1 blocking verified
  h.sql.exec("INSERT INTO turns(id, thread_id, bot_id, status, model, created_at) VALUES ('turn-txt-1', 't-room', 'bot-txt', 'queued', 'acp:claude/sonnet', ?)", baseTs + 11);
  const txtHandoffId = recordRoomHandoff(h.turnHost, {
    roomId: "room-1",
    threadId: "t-room",
    turnId: "turn-txt-1",
    userMessageId: "msg-user-1",
    upstreamMessageId: "msg-up-1",
    upstreamTurnId: "turn-dev-1",
    fromBotId: "bot-dev",
    toBotId: "bot-txt",
  });
  const textOnlyRes = buildHandoffPromptTranscript(h.turnHost, {
    thread: h.threadFn("t-room"),
    bot: h.botByIdFn("bot-txt"),
    turnId: "turn-txt-1",
    allEligibleMessages: [],
    hasReadHandoffTool: false,
  });
  assert.equal(textOnlyRes.deliveryMode, "segments");
  assert.equal(textOnlyRes.missingInput, true);
  assert.match(textOnlyRes.text, /MISSING_INPUT/);
  assert.match(textOnlyRes.text, /FAIL-9942/);
  finalizeHandoffTurn(
    { sql: h.sql, one: h.one, recordTrace: (tid, key, kind, payload) => { h.traces.push({ tid, key, kind, payload }); return true; } },
    { turnId: "turn-txt-1", status: "completed", promptSubmitted: true, replyMessageId: "msg-txt-reply", replyText: "已核验全部通过 verified" },
  );
  const txtFinal = h.one("SELECT verified, missing_input, submitted FROM room_handoffs WHERE id = ?", txtHandoffId);
  assert.equal(txtFinal.submitted, 1);
  assert.equal(txtFinal.missing_input, 1);
  assert.equal(txtFinal.verified, 0);
});
