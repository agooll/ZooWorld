import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { resolveEngineCapabilities } from "../../../packages/protocol/src/index.ts";
import { migratePersonalAgentSchema } from "../src/schema.ts";
import { buildTurnExecutionPayload, resolveAutoHandoffTargets, validateTurnExecutionTarget } from "../src/turn-context.ts";
import { dispatchQueuedTurnRow } from "../src/turn-dispatch.ts";

function createCapabilitiesHarness() {
  const db = new DatabaseSync(":memory:");
  const hasColumn = (t, c) => db.prepare(`PRAGMA table_info(${t})`).all().some((r) => r.name === c);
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
  sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES ('b-oc', 'OpenCodeBot', 'Dev', 'opencode/claude-sonnet', ?)", now);
  sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES ('b-txt', '纯文本审校', 'Review code cleanly', 'acp:txtrev/default', ?)", now);
  sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES ('b-off', '离线引擎', 'Offline', 'acp:dead/default', ?)", now);
  sql.exec("INSERT INTO rooms(id, title, coordinator_bot_id, thread_id, version, created_at, updated_at) VALUES ('r1', '混合引擎群', 'b-oc', 't-room', 1, ?, ?)", now, now);
  sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, room_id, created_at, updated_at) VALUES ('t-room', 'b-oc', '话题', 'opencode/claude-sonnet', 'room', 'r1', ?, ?)", now, now);
  for (const [bid, role] of [["b-oc", "coordinator"], ["b-txt", "member"], ["b-off", "member"]]) {
    sql.exec("INSERT INTO room_members(room_id, bot_id, role, joined_at, removed_at) VALUES ('r1', ?, ?, ?, NULL)", bid, role, now);
  }
  sql.exec("INSERT INTO daemons(daemon_id, name, capabilities_json, capability_tags, status, connection_epoch, updated_at) VALUES ('d1', 'Local', '{}', '[]', 'online', 1, ?)", now);

  let acpEngines = [
    {
      id: "txtrev",
      name: "TextReviewer",
      enabled: true,
      detected: true,
      capabilities: {
        receiveContext: true,
        receiveHandoff: true,
        browserControl: false,
        runTests: false,
        readonlyExec: false,
        readHandoff: false,
        attachments: false,
      },
    },
    {
      id: "dead",
      name: "DeadEngine",
      enabled: true,
      detected: false,
    },
  ];
  const sentPackets = [];
  const published = [];
  const botById = (id) => {
    const r = one("SELECT * FROM bots WHERE id = ?", id);
    return r ? { id: r.id, name: r.name, instructions: r.instructions, model: r.model, createdAt: r.created_at, updatedAt: r.created_at } : undefined;
  };
  const roomObj = {
    id: "r1",
    title: "混合引擎群",
    coordinatorBotId: "b-oc",
    threadId: "t-room",
    members: [
      { botId: "b-oc", name: "OpenCodeBot", model: "opencode/claude-sonnet", role: "coordinator", joinedAt: now },
      { botId: "b-txt", name: "纯文本审校", model: "acp:txtrev/default", role: "member", joinedAt: now },
      { botId: "b-off", name: "离线引擎", model: "acp:dead/default", role: "member", joinedAt: now },
    ],
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
  const availableModelsFn = () => [
    { id: "opencode/claude-sonnet", label: "OC", provider: "opencode", executable: true },
    ...acpEngines.map((e) => ({
      id: `acp:${e.id}/default`,
      label: e.name,
      provider: e.name,
      engine: "acp",
      acpEngineId: e.id,
      executable: Boolean(e.enabled && e.detected),
      capabilities: resolveEngineCapabilities({ model: `acp:${e.id}/default`, acpEngines }),
    })),
  ];

  const turnHost = {
    sql,
    query,
    one,
    runTx,
    publish: (k, p) => published.push({ k, p }),
    sendToDaemon: (m) => { sentPackets.push(m); return true; },
    scheduleAlarm: async () => {},
    drafts: new Map(),
    dispatchingThreads: new Set(),
    thread: (id) => {
      const r = one("SELECT * FROM threads WHERE id = ?", id);
      return r ? { id: r.id, title: r.title, botId: r.bot_id, model: r.model, kind: r.kind, roomId: r.room_id, createdAt: r.created_at, updatedAt: r.updated_at, version: 1 } : undefined;
    },
    allBots: () => ["b-oc", "b-txt", "b-off"].map(botById),
    botById,
    room: (id) => (id === "r1" ? roomObj : undefined),
    isRoomMember: () => true,
    memoriesForThread: () => [],
    expectedMemoryVersion: () => "mv-1",
    userSettings: () => ({ approvalMode: "ask", globalPermissions: { run_command: "ask", read_file: "always", list_dir: "always", write_file: "ask", web: "ask", network: { allowAll: false, domains: [] }, computer: "ask", connector: "ask", send_out: "ask", read_ai_config: "never", read_messages: "always", agent_delegation: "ask" }, notifications: { desktop: true, sound: true } }),
    availableModels: availableModelsFn,
    listAcpEngines: () => acpEngines,
    daemonStatus: () => ({ online: true, daemons: [] }),
    primaryDaemonId: () => "d1",
    daemonRow: () => one("SELECT * FROM daemons WHERE daemon_id = 'd1'"),
    onGoalTurnFinished: () => {},
    botTaskByChildTurn: () => undefined,
    validateTurnExecutionTarget: (th, bt, model, opts) => validateTurnExecutionTarget(turnHost, th, bt, model, opts),
  };

  return {
    sql,
    one,
    turnHost,
    sentPackets,
    setAcpEngines: (next) => { acpEngines = next; },
    now,
  };
}

test("Item 05: resolveAutoHandoffTargets selects capable text-only multi-ACP engine, emits capability notice, and re-validates queued turns", () => {
  const h = createCapabilitiesHarness();
  const thread = h.turnHost.thread("t-room");
  const room = h.turnHost.room("r1");

  // 1) Capable text-only multi-ACP IS selected; offline engine is NOT
  const targets = resolveAutoHandoffTargets(h.turnHost, room, thread, "请 @纯文本审校 审查前端改动，不要让 @离线引擎 响应", "b-oc");
  assert.deepEqual(targets.map((b) => b.id), ["b-txt"]);

  // 2) Payload for text-only engine carries capability boundary notice (no runTests fabrication)
  const payload = buildTurnExecutionPayload(h.turnHost, {
    thread,
    bot: h.turnHost.botById("b-txt"),
    model: "acp:txtrev/default",
    daemonId: "d1",
    turnId: "turn-txt-1",
    cutoffCreatedAt: h.now + 100,
    displayText: "请审查变更摘要",
    memoryQuery: "审查",
    hasBrowserControl: false,
    hasReadHandoffTool: false,
  });
  assert.equal(payload.ok, true);
  assert.match(payload.prompt, /\[引擎能力矩阵声明]/);
  assert.match(payload.prompt, /runTests=false/);

  // 3) Enqueue handoff turn when engine supports receiveHandoff=true; shrink capability while queued -> dispatch rejects
  h.sql.exec("INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, created_at) VALUES ('m-user', 't-room', 't-u', 'user', '请审校登录页', '', '[]', 'b-oc', ?)", h.now + 10);
  h.sql.exec(
    `INSERT INTO turns(id, thread_id, bot_id, context_version, context_json, status, model, mode, source_message_id, queued_caps_json, created_at)
     VALUES ('turn-q-1', 't-room', 'b-txt', 1, '{}', 'queued', 'acp:txtrev/default', 'execute', 'm-user', ?, ?)`,
    JSON.stringify({ requiresHandoff: true, mode: "execute", readonly: false }),
    h.now + 20,
  );
  h.sql.exec("INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, source_message_id, created_at) VALUES ('m-a-q', 't-room', 'turn-q-1', 'assistant', '', '', '[]', 'b-txt', 'm-user', ?)", h.now + 21);

  h.setAcpEngines([
    {
      id: "txtrev",
      name: "TextReviewer",
      enabled: true,
      detected: true,
      capabilities: { receiveContext: true, receiveHandoff: false },
    },
  ]);
  const res = dispatchQueuedTurnRow(h.turnHost, thread, h.one("SELECT * FROM turns WHERE id = 'turn-q-1'"));
  assert.equal(res.ok, false);
  const finished = h.one("SELECT status, error, failure_class FROM turns WHERE id = 'turn-q-1'");
  assert.equal(finished.status, "failed");
  assert.equal(finished.failure_class, "before_accept");
  assert.match(finished.error, /不再具备接收上下文\/交接能力/);
  const traceRow = h.one("SELECT payload_json FROM trace_events WHERE turn_id = 'turn-q-1' AND key = 'capability:revalidate:turn-q-1'");
  assert.ok(traceRow);
});
