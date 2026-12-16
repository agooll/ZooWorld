import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { nextFlexibleRunAt } from "../src/routines.ts";
import {
  createRoutine,
  replayWaitingDaemonRoutines,
  routineFromRow,
  runAlarm,
  runRoutineNow,
} from "../src/routines-service.ts";
import { migratePersonalAgentSchema } from "../src/schema.ts";
import { finishTurn } from "../src/turn-lifecycle.ts";
import { turnFromRow } from "../src/turn-queries.ts";

function setupRoutineTestDb(initialOnline = true) {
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

  migratePersonalAgentSchema({ sql, addColumn: addCol, query, one, metaGet, metaSet, defaultBotId: () => one("SELECT id FROM bots LIMIT 1")?.id });

  const now = Date.now();
  sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES ('b1', 'Zoo World', '', 'opencode/claude-sonnet', ?)", now);
  if (initialOnline) {
    sql.exec("INSERT INTO daemons(daemon_id, name, capabilities_json, capability_tags, status, connection_epoch, updated_at) VALUES ('d1', 'Local', '{}', '[]', 'online', 1, ?)", now);
  }

  let online = initialOnline;
  let alarmSetAt = null;
  let turnCounter = 0;
  const published = [];
  const drafts = new Map();

  const routinesHost = {
    ctx: {
      storage: {
        setAlarm: async (ts) => { alarmSetAt = ts; },
        deleteAlarm: async () => { alarmSetAt = null; },
      },
    },
    env: { ROUTINE_ALLOWED_ORIGINS: "" },
    sql,
    query,
    one,
    runTx,
    metaGet,
    metaSet,
    publish: (kind, payload) => published.push({ kind, payload }),
    engine: () => ({ models: [{ id: "opencode/claude-sonnet", label: "Claude", provider: "opencode", executable: true }] }),
    daemonStatus: () => ({ online }),
    thread: (id) => {
      const r = one("SELECT * FROM threads WHERE id = ?", id);
      return r ? {
        id: r.id, title: r.title, botId: r.bot_id, model: r.model, kind: r.kind,
        activeTurnId: r.active_turn_id || undefined, boostMode: r.boost_mode === 1,
        createdAt: r.created_at, updatedAt: r.updated_at,
      } : undefined;
    },
    createThread: () => {
      const id = `th-${++turnCounter}`;
      const ts = Date.now();
      sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, created_at, updated_at) VALUES (?, 'b1', '新对话', 'opencode/claude-sonnet', 'direct', ?, ?)", id, ts, ts);
      return routinesHost.thread(id);
    },
    startTurn: (threadId, text, opts = {}) => {
      const turnId = `turn-${++turnCounter}`;
      const ts = Date.now();
      sql.exec(
        "INSERT INTO turns(id, thread_id, bot_id, status, mode, model, is_routine, created_at) VALUES (?, ?, 'b1', 'running', 'execute', 'opencode/claude-sonnet', ?, ?)",
        turnId, threadId, opts.isRoutine ? 1 : 0, ts,
      );
      sql.exec("UPDATE threads SET active_turn_id = ?, updated_at = ? WHERE id = ?", turnId, ts, threadId);
      return new Response(JSON.stringify({ ok: true, turn: { id: turnId } }), { status: 201 });
    },
    sendToDaemon: () => true,
    sweepDaemonHeartbeats: () => {},
    sweepBotTasks: () => {},
    processDueGoals: async () => {},
  };

  const turnHost = {
    sql, query, one, runTx, drafts, draftFlushTimers: new Map(), traceSequences: new Map(),
    publish: (type, payload) => published.push({ kind: type, payload }),
    sendToDaemon: () => true,
    availableModels: () => [{ id: "opencode/claude-sonnet", label: "Claude", provider: "opencode", executable: true }],
    listAcpEngines: () => [],
    thread: routinesHost.thread,
    turn: (id) => { const r = one("SELECT * FROM turns WHERE id = ?", id); return r ? turnFromRow(turnHost, r) : undefined; },
    room: () => undefined,
    roomByThreadId: () => undefined,
    isRoomMember: () => true,
    botById: () => ({ id: "b1", name: "Zoo World", instructions: "", model: "opencode/claude-sonnet" }),
    goal: () => undefined, goalStep: () => undefined, goalByTurnId: () => undefined,
    scheduleGoalDispatch: () => {}, updateGoalFields: () => {}, recordGoalEvent: () => {}, publishGoal: () => {},
    finalizeGoalStepTurn: () => {}, onGoalTurnFinished: () => {}, dispatchNextQueuedTurn: () => {}, dispatchNextBotTask: () => {},
    scheduleAlarm: async () => {}, handleLateGoalTurnEndRisk: () => {}, recordAttemptRisk: () => false, haltSiblings: () => {},
    cancelActiveTurnForThread: () => {}, markPendingApprovalsFailed: () => {}, clearThreadRetryTimer: () => {},
    hasPendingHandoff: () => false, resolveGoalTurnCwd: () => ({}), dispatchPayload: () => {}, metaGet, metaSet,
    ensureRuntime: () => {}, effectiveThreadModel: () => "opencode/claude-sonnet",
    routineFromRow,
  };

  return {
    db, sql, query, one, routinesHost, turnHost, published,
    setOnline: (v) => { online = v; },
    getAlarm: () => alarmSetAt,
  };
}

test("runRoutineNow preserves future next_run_at for cron routines instead of zeroing it", async () => {
  const h = setupRoutineTestDb(true);
  const res = await createRoutine(h.routinesHost, {
    name: "十分钟巡检",
    prompt: "检查构建状态",
    cron: "*/10 * * * *",
    timezone: "Asia/Shanghai",
    model: "opencode/claude-sonnet",
  });
  assert.equal(res.status, 201);
  const { routine } = await res.json();
  assert.ok(routine.nextRunAt > Date.now(), "initial cron routine must schedule future nextRunAt");

  const updated = await runRoutineNow(h.routinesHost, routine.id);
  assert.ok(updated);
  assert.ok(updated.nextRunAt > Date.now(), "manual runRoutineNow must NOT wipe nextRunAt to 0");
  assert.equal(updated.status, "running");
});

test("offline routine transitions to waiting_daemon and replayWaitingDaemonRoutines replays within 12h and folds >12h", async () => {
  const h = setupRoutineTestDb(false);
  const r1Id = "r-recent";
  const r2Id = "r-stale";
  const now = Date.now();
  h.sql.exec(
    `INSERT INTO routines(id, name, source_url, prompt, cron, timezone, model, enabled, next_run_at, status, schedule_mode, notify_mode)
     VALUES (?, '近期补跑', '', '汇报进展', '*/10 * * * *', 'Asia/Shanghai', 'opencode/claude-sonnet', 1, ?, 'waiting', 'cron', 'on_change')`,
    r1Id, now - 5_000,
  );
  await runAlarm(h.routinesHost);
  const offlineRow = h.one("SELECT status, missed_due_at FROM routines WHERE id = ?", r1Id);
  assert.equal(offlineRow.status, "waiting_daemon");
  assert.ok(offlineRow.missed_due_at > 0);

  // Add a >12h stale waiting_daemon routine
  h.sql.exec(
    `INSERT INTO routines(id, name, source_url, prompt, cron, timezone, model, enabled, next_run_at, missed_due_at, status, schedule_mode, notify_mode)
     VALUES (?, '陈旧过期', '', '旧任务', '0 9 * * *', 'Asia/Shanghai', 'opencode/claude-sonnet', 1, ?, ?, 'waiting_daemon', 'cron', 'on_change')`,
    r2Id, now + 3600_000, now - 13 * 3600_000,
  );

  h.setOnline(true);
  const replayed = await replayWaitingDaemonRoutines(h.routinesHost);
  assert.equal(replayed, 1);
  assert.equal(h.one("SELECT status FROM routines WHERE id = ?", r1Id).status, "running");
  assert.equal(h.one("SELECT status FROM routines WHERE id = ?", r2Id).status, "waiting");
  const missedRun = h.one("SELECT status FROM routine_runs WHERE routine_id = ? ORDER BY ended_at DESC LIMIT 1", r2Id);
  assert.equal(missedRun.status, "missed");
});

test("routine completion enforces notify_mode (on_change dedupe, always, never) and suppresses nextSuggestion", async () => {
  const h = setupRoutineTestDb(true);
  const res = await createRoutine(h.routinesHost, {
    name: "仅变化通知任务",
    prompt: "检查状态",
    cron: "*/10 * * * *",
    timezone: "Asia/Shanghai",
    model: "opencode/claude-sonnet",
    notifyMode: "on_change",
  });
  const { routine } = await res.json();
  const r1 = await runRoutineNow(h.routinesHost, routine.id);
  const t1 = h.one("SELECT active_turn_id FROM threads WHERE id = ?", r1.threadId).active_turn_id;
  h.sql.exec(
    "INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, created_at) VALUES (?, ?, ?, 'assistant', '系统状态正常，无异常变更，建议后续可观察日志。', '', '[]', ?)",
    "m1", r1.threadId, t1, Date.now(),
  );
  h.published.length = 0;
  finishTurn(h.turnHost, t1, "completed");

  // First completion publishes attention.notify and sets NO nextSuggestion
  const firstNotifies = h.published.filter((e) => e.kind === "attention.notify");
  assert.equal(firstNotifies.length, 1);
  assert.equal(h.one("SELECT next_suggestion FROM turns WHERE id = ?", t1).next_suggestion, null);

  // Second completion with identical output suppresses attention.notify under on_change
  await runRoutineNow(h.routinesHost, routine.id);
  const t2 = h.one("SELECT active_turn_id FROM threads WHERE id = ?", r1.threadId).active_turn_id;
  h.sql.exec(
    "INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, created_at) VALUES (?, ?, ?, 'assistant', '系统状态正常，无异常变更，建议后续可观察日志。', '', '[]', ?)",
    "m2", r1.threadId, t2, Date.now(),
  );
  h.published.length = 0;
  finishTurn(h.turnHost, t2, "completed");
  const duplicateNotifies = h.published.filter((e) => e.kind === "attention.notify");
  assert.equal(duplicateNotifies.length, 0);

  // notifyMode = never never emits attention.notify even on failure
  h.sql.exec("UPDATE routines SET notify_mode = 'never' WHERE id = ?", routine.id);
  await runRoutineNow(h.routinesHost, routine.id);
  const t3 = h.one("SELECT active_turn_id FROM threads WHERE id = ?", r1.threadId).active_turn_id;
  h.published.length = 0;
  finishTurn(h.turnHost, t3, "failed", "模拟网络错误");
  assert.equal(h.published.filter((e) => e.kind === "attention.notify").length, 0);
  assert.equal(h.one("SELECT consecutive_failures FROM routines WHERE id = ?", routine.id).consecutive_failures, 1);
  assert.ok(nextFlexibleRunAt("*/10 * * * *", "Asia/Shanghai", Date.now()) > Date.now());
});

test("conversational scheduling uses the shared task service, publishes state, restores one-shot times and protects running/deletion",async()=>{
  const {executeScheduleRoutine}=await import("../src/c-tools-autonomy.ts");
  const {scheduleAlarm}=await import("../src/routines-service.ts");
  const h=setupRoutineTestDb(true);
  try{
    let reply,auto=false;
    const ctx={...h.routinesHost,createRoutine:b=>createRoutine(h.routinesHost,b),runRoutineNow:id=>runRoutineNow(h.routinesHost,id),scheduleAlarm:()=>scheduleAlarm(h.routinesHost),syncFolderWatchers:()=>{},replyToolCall:(_id,_binding,p)=>{reply=p;},recordTrace:()=>true,approvalById:()=>({decision:"allow",auto})};
    const call=async args=>{reply=undefined;await executeScheduleRoutine(ctx,{requestId:"test",turnId:"test",tool:"schedule_routine"},{daemonId:"test",connectionEpoch:1},{args,turn:{id:"test",model:"opencode/claude-sonnet"},approvalId:"ap",finishCall:()=>{}});return reply;};
    const created=await call({action:"create",name:"单次回查",prompt:"检查结果",scheduleMode:"once",runAt:Date.now()+60000,timezone:"Asia/Shanghai"});
    assert.equal(created.ok,true);const id=created.result.routine.id;
    assert.equal(h.published.at(-1).kind,"routine.upsert");
    assert.equal((await call({action:"pause",id})).result.routine.enabled,false);
    const time=Date.now()+120000;
    const resumed=await call({action:"resume",id,runAt:time});
    assert.equal(resumed.result.routine.nextRunAt,time);
    assert.equal(resumed.result.routine.runAt,time);
    assert.equal(h.published.at(-1).payload.routine.id,id);
    auto=true;assert.equal((await call({action:"delete",id})).code,"MANUAL_APPROVAL_REQUIRED");
    auto=false;assert.equal((await call({action:"run_now",id})).ok,true);
    assert.equal((await call({action:"delete",id})).code,"ROUTINE_BUSY");
    h.sql.exec("UPDATE routines SET status='waiting',pending_turn_id=NULL WHERE id=?",id);
    assert.equal((await call({action:"delete",id})).ok,true);
    assert.equal(h.published.at(-1).kind,"routine.deleted");
  }finally{h.db.close();}
});
