import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { migratePersonalAgentSchema } from "../src/schema.ts";
import { steerThread } from "../src/turn-dispatch.ts";
import { applyDaemonEvent, finishTurn } from "../src/turn-lifecycle.ts";
import { messageFromRow, turnFromRow } from "../src/turn-queries.ts";
import { attentionTurns } from "../src/workspace-service.ts";

function setupSteerDb(now = 1_700_000_000_000) {
  const db = new DatabaseSync(":memory:");
  const hasCol = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === col);
  const addCol = (table, col, def) => { if (!hasCol(table, col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`); };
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
  migratePersonalAgentSchema({
    sql,
    addColumn: addCol,
    query,
    one,
    metaGet: (k) => { const r = one("SELECT value FROM meta WHERE key = ?", k); return r ? JSON.parse(r.value) : undefined; },
    metaSet: (k, v) => sql.exec("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", k, JSON.stringify(v)),
    defaultBotId: () => one("SELECT id FROM bots LIMIT 1")?.id,
  });

  sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES ('b-pi', 'AsterPi', '', 'pi:cfg-1/deepseek-v4.1-flash', ?)", now);
  sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES ('b-oc', 'OpenCodeBot', '', 'opencode/claude-sonnet', ?)", now);
  sql.exec("INSERT INTO daemons(daemon_id, name, capabilities_json, capability_tags, status, connection_epoch, updated_at) VALUES ('d1', 'Local', '{}', '[]', 'online', 7, ?)", now);

  const sentPackets = [];
  const published = [];
  const drafts = new Map();

  const host = {
    sql,
    drafts,
    draftFlushTimers: new Map(),
    traceSequences: new Map(),
    query,
    one,
    runTx(fn) {
      db.exec("BEGIN");
      try { const res = fn(); db.exec("COMMIT"); return res; }
      catch (err) { db.exec("ROLLBACK"); throw err; }
    },
    publish(type, payload) { published.push({ type, payload }); },
    sendToDaemon(packet, target) { sentPackets.push({ packet, target }); return true; },
    availableModels: () => [
      { id: "pi:cfg-1/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash", provider: "deepseek", executable: true },
      { id: "opencode/claude-sonnet", label: "Claude Sonnet", provider: "opencode", executable: true },
    ],
    listAcpEngines: () => [],
    thread(id) {
      const r = one("SELECT * FROM threads WHERE id = ?", id);
      if (!r) return undefined;
      return {
        id: r.id, botId: r.bot_id, title: r.title, model: r.model,
        kind: r.kind, activeTurnId: r.active_turn_id || undefined,
        archivedAt: r.archived_at ?? undefined,
        createdAt: r.created_at, updatedAt: r.updated_at,
      };
    },
    turn: (id) => {
      const r = one("SELECT * FROM turns WHERE id = ?", id);
      return r ? turnFromRow(host, r) : undefined;
    },
    room: () => undefined,
    roomByThreadId: () => undefined,
    isRoomMember: () => true,
    botById(id) {
      const r = one("SELECT * FROM bots WHERE id = ?", id);
      return r ? { id: r.id, name: r.name, instructions: r.instructions, model: r.model } : undefined;
    },
    goal: () => undefined,
    goalStep: () => undefined,
    goalByTurnId: () => undefined,
    scheduleGoalDispatch: () => {},
    updateGoalFields: () => {},
    recordGoalEvent: () => {},
    publishGoal: () => {},
    finalizeGoalStepTurn: () => {},
    onGoalTurnFinished: () => {},
    dispatchNextQueuedTurn: () => {},
    dispatchNextBotTask: () => {},
    scheduleAlarm: () => Promise.resolve(),
    handleLateGoalTurnEndRisk: () => {},
    recordAttemptRisk: () => false,
    haltSiblings: () => {},
    cancelActiveTurnForThread: () => {},
    markPendingApprovalsFailed: () => {},
    clearThreadRetryTimer: () => {},
    hasPendingHandoff: () => false,
    resolveGoalTurnCwd: () => ({}),
    dispatchPayload: () => {},
    metaSet: () => {},
    ensureRuntime: () => {},
    effectiveThreadModel: (_t, bot) => bot?.model ?? "pi:cfg-1/deepseek-v4.1-flash",
  };

  return { db, sql, one, host, sentPackets, published };
}

test("steerThread accepts Pi RPC running turn, tracks applied & unapplied lifecycle, and rejects ACP/OpenCode", async () => {
  const { sql, one, host, sentPackets, published } = setupSteerDb();
  const now = 1_700_000_000_000;

  sql.exec(
    "INSERT INTO threads(id, bot_id, title, model, kind, active_turn_id, created_at, updated_at) VALUES ('t-pi', 'b-pi', 'Pi聊', 'pi:cfg-1/deepseek-v4.1-flash', 'direct', 'turn-pi', ?, ?)",
    now, now,
  );
  sql.exec(
    "INSERT INTO turns(id, thread_id, bot_id, model, status, daemon_id, daemon_generation, created_at) VALUES ('turn-pi', 't-pi', 'b-pi', 'pi:cfg-1/deepseek-v4.1-flash', 'running', 'd1', 7, ?)",
    now,
  );
  sql.exec(
    "INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, model, created_at, streaming) VALUES ('m-ast-pi', 't-pi', 'turn-pi', 'assistant', 'working', '', '[]', 'b-pi', 'pi:cfg-1/deepseek-v4.1-flash', ?, 1)",
    now,
  );

  // 1) Pi RPC 实时引导成功并发送 turn.steer
  const okRes = steerThread(host, "t-pi", { text: "只检查 unit tests" });
  assert.equal(okRes.status, 201);
  const okBody = await okRes.json();
  assert.equal(okBody.message.deliveryMode, "steer");
  assert.equal(okBody.message.steerStatus, "submitted");
  assert.equal(sentPackets.length, 1);
  assert.deepEqual(sentPackets[0].packet, {
    type: "turn.steer",
    turnId: "turn-pi",
    steerId: okBody.message.id,
    text: "只检查 unit tests",
  });

  // 2) Pi 注入后回报 steer.status=applied
  applyDaemonEvent(host, "turn-pi", { type: "steer.status", steerId: okBody.message.id, status: "applied" });
  const appliedRow = one("SELECT * FROM messages WHERE id = ?", okBody.message.id);
  assert.equal(messageFromRow(appliedRow).steerStatus, "applied");
  assert.equal(published.some((e) => e.type === "message.upsert" && e.payload.message.steerStatus === "applied"), true);

  // 3) 另一条尚未注入的 steer 在 finishTurn 时应被收敛为 failed，避免悬空停留在 submitted
  const res2 = steerThread(host, "t-pi", { text: "迟了一步的纠偏" });
  assert.equal(res2.status, 201);
  const steer2 = (await res2.json()).message;
  finishTurn(host, "turn-pi", "completed", undefined, undefined, { producedOutput: true }, false);
  const endedSteer2 = messageFromRow(one("SELECT * FROM messages WHERE id = ?", steer2.id));
  assert.equal(endedSteer2.steerStatus, "failed");
  assert.ok(endedSteer2.steerError);

  // 4) 非 Pi RPC 模型（OpenCode/ACP）诚实返回 409 STEER_UNSUPPORTED
  sql.exec(
    "INSERT INTO threads(id, bot_id, title, model, kind, active_turn_id, created_at, updated_at) VALUES ('t-oc', 'b-oc', 'OC聊', 'opencode/claude-sonnet', 'direct', 'turn-oc', ?, ?)",
    now, now,
  );
  sql.exec(
    "INSERT INTO turns(id, thread_id, bot_id, model, status, daemon_id, daemon_generation, created_at) VALUES ('turn-oc', 't-oc', 'b-oc', 'opencode/claude-sonnet', 'running', 'd1', 7, ?)",
    now,
  );
  const ocRes = steerThread(host, "t-oc", { text: "尝试实时插话" });
  assert.equal(ocRes.status, 409);
  const ocErr = await ocRes.json();
  assert.equal(ocErr.code, "STEER_UNSUPPORTED");

  // 5) Goal 执⾏中的 turn 引导走步骤补充提示
  sql.exec(
    "INSERT INTO threads(id, bot_id, title, model, kind, active_turn_id, created_at, updated_at) VALUES ('t-goal', 'b-pi', 'Goal聊', 'pi:cfg-1/deepseek-v4.1-flash', 'direct', 'turn-goal', ?, ?)",
    now, now,
  );
  sql.exec(
    "INSERT INTO turns(id, thread_id, bot_id, model, goal_id, status, daemon_id, daemon_generation, created_at) VALUES ('turn-goal', 't-goal', 'b-pi', 'pi:cfg-1/deepseek-v4.1-flash', 'g-1', 'running', 'd1', 7, ?)",
    now,
  );
  const goalRes = steerThread(host, "t-goal", { text: "加一个限制" });
  assert.equal(goalRes.status, 409);
  assert.equal((await goalRes.json()).code, "GOAL_STEER_USE_STEP_INSTRUCTION");
});

test("attentionTurns surfaces only latest unrecovered failed turns on active non-lane threads", () => {
  const { sql, host } = setupSteerDb();
  const t = 1_700_000_000_000;

  // Thread A: latest turn failed -> should appear
  sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, created_at, updated_at) VALUES ('th-fail', 'b-pi', '失败会话', 'pi:cfg-1/deepseek-v4.1-flash', 'direct', ?, ?)", t, t);
  sql.exec("INSERT INTO turns(id, thread_id, bot_id, status, error, created_at) VALUES ('tu-a', 'th-fail', 'b-pi', 'failed', '超时', ?)", t + 10);

  // Thread B: earlier failed then newer completed -> should NOT appear
  sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, created_at, updated_at) VALUES ('th-ok', 'b-pi', '已恢复', 'pi:cfg-1/deepseek-v4.1-flash', 'direct', ?, ?)", t, t);
  sql.exec("INSERT INTO turns(id, thread_id, bot_id, status, error, created_at) VALUES ('tu-b1', 'th-ok', 'b-pi', 'failed', '旧失败', ?)", t + 5);
  sql.exec("INSERT INTO turns(id, thread_id, bot_id, status, created_at) VALUES ('tu-b2', 'th-ok', 'b-pi', 'completed', ?)", t + 20);

  // Thread C: lane background thread failed -> should NOT appear
  sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, created_at, updated_at) VALUES ('th-lane', 'b-pi', 'lane', 'pi:cfg-1/deepseek-v4.1-flash', 'lane', ?, ?)", t, t);
  sql.exec("INSERT INTO turns(id, thread_id, bot_id, status, error, created_at) VALUES ('tu-c', 'th-lane', 'b-pi', 'failed', '后台错误', ?)", t + 30);

  const list = attentionTurns(host);
  assert.deepEqual(list.map((item) => item.id), ["tu-a"]);
});
