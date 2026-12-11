import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createAutonomyWaits } from "../src/autonomy-waits.ts";
import {
  maybeAutoContinueThread,
  preemptStuckBackgroundTurnsForUser,
  prioritizeUserInThread,
  processDueCheckBacks,
  processDueConditionWaits,
} from "../src/autonomy-service.ts";
import {
  advanceBoostGuard,
  emptyBoostGuardState,
  evaluateExecutionLimits,
} from "../src/boost-guard.ts";
import { generateDailyBrief, maybeSendScheduledDailyBrief } from "../src/overview-and-digest.ts";
import { migratePersonalAgentSchema } from "../src/schema.ts";
import { tryDeferTurnForAutoRetry, wakeLeaseConflictRetriesOnTurnEnd } from "../src/turn-retry.ts";

function setupAutonomyDb(now = 1_700_000_000_000) {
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

  sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES ('b1', 'Zoo', '', 'opencode/claude-sonnet', ?)", now);
  sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, boost_mode, created_at, updated_at) VALUES ('t1', 'b1', '长程线程', 'opencode/claude-sonnet', 'direct', 1, ?, ?)", now, now);

  const published = [];
  const daemonCancelled = [];
  const startedTurns = [];
  const drafts = new Map();
  let wokeCount = 0;
  let online = true;
  let turnSeq = 0;

  const host = {
    sql, query, one, runTx, metaGet, metaSet, drafts,
    dispatchingThreads: new Set(),
    publish: (kind, payload) => published.push({ kind, payload }),
    thread: (id) => {
      const r = one("SELECT * FROM threads WHERE id = ?", id);
      return r ? {
        id: r.id, title: r.title, botId: r.bot_id, model: r.model, kind: r.kind,
        activeTurnId: r.active_turn_id || undefined, boostMode: r.boost_mode === 1,
        createdAt: r.created_at, updatedAt: r.updated_at,
      } : undefined;
    },
    hasQueuedTurns: (id) => Boolean(one("SELECT id FROM turns WHERE thread_id = ? AND status = 'queued' LIMIT 1", id)),
    daemonStatus: () => ({ online }),
    primaryDaemonId: () => "d1",
    sendToDaemon: (msg) => { if (msg.type === "turn.cancel") daemonCancelled.push(msg.turnId); return true; },
    startTurn: (threadId, text, opts = {}) => {
      const id = `turn-auto-${++turnSeq}`;
      sql.exec(
        "INSERT INTO turns(id, thread_id, bot_id, status, is_routine, created_at) VALUES (?, ?, 'b1', 'queued', ?, ?)",
        id, threadId, opts.isRoutine ? 1 : 0, Date.now(),
      );
      startedTurns.push({ id, threadId, text, opts });
      return new Response(JSON.stringify({ ok: true, id }), { status: 201 });
    },
    scheduleAlarm: async () => {},
    autonomyWaits: createAutonomyWaits(),
    botById: () => ({ id: "b1", name: "Sirius", instructions: "", model: "pi:p1/deepseek" }),
    userSettings: () => ({ schemaVersion: 1 }),
    availableModels: () => [{ id: "pi:p1/deepseek", label: "DeepSeek", provider: "deepseek", executable: true }],
    dispatchUnblockedQueuedThreads: () => { wokeCount += 1; },
    getWokeCount: () => wokeCount,
    setOnline: (v) => { online = v; },
    dispatchNextQueuedTurn: (threadId) => {
      const next = one(
        "SELECT id FROM turns WHERE thread_id = ? AND status = 'queued' ORDER BY COALESCE(queue_order, 0) ASC, created_at ASC LIMIT 1",
        threadId,
      );
      if (next) {
        sql.exec("UPDATE turns SET status = 'running' WHERE id = ?", next.id);
        sql.exec("UPDATE threads SET active_turn_id = ? WHERE id = ?", next.id, threadId);
      }
    },
  };
  return { sql, query, one, host, published, daemonCancelled, startedTurns };
}

test("Boost guard enforces token/cost caps, ignores >30m idle time, and trips on no-progress / same-error", () => {
  const now = 1_700_000_000_000;
  let state = emptyBoostGuardState(now);
  state.totalToolCalls = 999;
  state.totalModelRequests = 999;
  const boostAllowed = evaluateExecutionLimits({ toolCalls: 10, modelRequests: 5, activeMinutes: 1, childConcurrency: 1, childTasks: 1, childDepth: 1, tokens: 10_000, costUsd: 5 }, state, true, now);
  assert.equal(boostAllowed.ok, true);

  // Idle > 30m skips activeMinutes even without boost
  const nonBoostIdle = evaluateExecutionLimits(
    { toolCalls: 80, modelRequests: 40, activeMinutes: 10, childConcurrency: 3, childTasks: 12, childDepth: 2, tokens: null, costUsd: null },
    { ...emptyBoostGuardState(now - 90 * 60_000), totalModelRequests: 1, lastUpdatedAt: now - 40 * 60_000 },
    false,
    now,
  );
  assert.equal(nonBoostIdle.ok, true);

  // Token cap trips regardless of boost
  const overTok = evaluateExecutionLimits({ toolCalls: 10, modelRequests: 5, activeMinutes: 30, childConcurrency: 1, childTasks: 1, childDepth: 1, tokens: 10_000, costUsd: null }, { ...state, totalTokens: 12_000 }, true, now);
  assert.equal(overTok.ok, false);
  assert.equal(overTok.code, "TOKEN_BUDGET_REACHED");

  // 3 consecutive identical failures trip Boost guard
  let g = emptyBoostGuardState(now);
  for (let i = 0; i < 3; i += 1) {
    const step = advanceBoostGuard(g, { status: "failed", toolEvents: 0, text: "", error: "ECONNREFUSED 127.0.0.1:8080", boostMode: true }, now + i * 1000);
    g = step.next;
    if (i === 2) assert.ok(step.trippedReason);
  }
});

test("check_backs, condition_waits (bot_idle / url_contains), and todo auto-continue", async () => {
  const h = setupAutonomyDb();
  const now = Date.now();
  h.sql.exec(
    "INSERT INTO check_backs(id, thread_id, bot_id, fire_at, reason, prompt, kind, status, attempts, max_attempts, created_at) VALUES ('cb-1', 't1', 'b1', ?, '等待 CI 构建', '检查 CI 是否通过', 'check_back', 'pending', 0, 10, ?)",
    now - 1000, now - 5000,
  );
  const fired = await processDueCheckBacks(h.host, now);
  assert.equal(fired, 1);
  assert.equal(h.one("SELECT status FROM check_backs WHERE id = 'cb-1'").status, "fired");
  assert.equal(h.startedTurns.length, 1);
  assert.match(h.startedTurns[0].text, /预约回查触发/);

  // Mark previous check_back turn completed before testing condition wait on idle thread
  h.sql.exec("UPDATE turns SET status = 'completed' WHERE thread_id = 't1'");

  // Condition wait with url_contains
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response("deploy status: READY_OK", { status: 200 });
    h.sql.exec(
      "INSERT INTO condition_waits(id, thread_id, bot_id, kind, target_json, interval_ms, expires_at, next_check_at, prompt, status, created_at) VALUES ('cw-1', 't1', 'b1', 'url_contains', ?, 15000, ?, ?, '通知部署已完成', 'waiting', ?)",
      JSON.stringify({ url: "https://example.com/status", substring: "READY_OK" }), now + 60_000, now - 100, now - 1000,
    );
    const matched = await processDueConditionWaits(h.host, now);
    assert.equal(matched, 1);
    assert.equal(h.one("SELECT status FROM condition_waits WHERE id = 'cw-1'").status, "triggered");
  } finally {
    globalThis.fetch = origFetch;
  }

  // Todo auto-continue pushes next step when unfinished items exist
  h.sql.exec("UPDATE turns SET status = 'completed' WHERE thread_id = 't1'");
  h.sql.exec(
    "INSERT INTO thread_todos(thread_id, items_json, auto_continue_count, updated_at) VALUES ('t1', ?, 0, ?)",
    JSON.stringify([{ id: "1", text: "补全单元测试", status: "in_progress" }]), now,
  );
  const continued = maybeAutoContinueThread(
    h.host,
    h.host.thread("t1"),
    { id: "turn-x", threadId: "t1", botId: "b1", status: "completed", createdAt: now },
    "正在推进",
    1,
  );
  assert.equal(continued, true);
  assert.match(h.startedTurns.at(-1).text, /自动继续推进清单/);
});

test("Person-First preemption cancels stuck background turn after >=60s user wait and promotes user turn", () => {
  const now = 1_700_000_100_000;
  const h = setupAutonomyDb(now);
  h.sql.exec("INSERT INTO turns(id, thread_id, bot_id, status, is_routine, created_at) VALUES ('bg-1', 't1', 'b1', 'running', 1, ?)", now - 120_000);
  h.sql.exec("UPDATE threads SET active_turn_id = 'bg-1' WHERE id = 't1'");
  h.sql.exec("INSERT INTO turns(id, thread_id, bot_id, status, is_routine, queue_order, created_at) VALUES ('usr-1', 't1', 'b1', 'queued', 0, 10, ?)", now - 70_000);

  const preemptedCount = preemptStuckBackgroundTurnsForUser(h.host, now);
  assert.equal(preemptedCount, 1);
  assert.deepEqual(h.daemonCancelled, ["bg-1"]);
  assert.equal(h.one("SELECT status FROM turns WHERE id = 'bg-1'").status, "cancelled");
  const userRow = h.one("SELECT status, queue_order FROM turns WHERE id = 'usr-1'");
  assert.equal(userRow.queue_order, -1000);
  assert.equal(userRow.status, "running");
  assert.ok(h.published.some((e) => e.kind === "attention.notify"));

  // Manual prioritize returns ok cleanly even when idle
  const manualRes = prioritizeUserInThread(h.host, "t1");
  assert.equal(manualRes.ok, true);
});

test("Daily Brief skips empty scheduled run and broadcasts when non-empty", async () => {
  const h = setupAutonomyDb();
  const morning9am = new Date(2026, 10, 8, 9, 15, 0).getTime();

  const emptyRes = await maybeSendScheduledDailyBrief(h.host, { now: morning9am });
  assert.equal(emptyRes.sent, false);
  assert.equal(emptyRes.skippedEmpty, true);

  h.sql.exec(
    "INSERT INTO check_backs(id, thread_id, bot_id, fire_at, reason, prompt, kind, status, attempts, max_attempts, created_at) VALUES ('cb-b', 't1', 'b1', ?, '待跟进事项', '跟进', 'check_back', 'pending', 0, 10, ?)",
    morning9am + 3600_000, morning9am,
  );
  const channelTexts = [];
  const brief = generateDailyBrief({ sql: h.sql, one: h.one, query: h.query }, { now: morning9am });
  assert.equal(brief.isEmpty, false);
  assert.equal(brief.pendingCheckBacks.length, 1);

  const sentRes = await maybeSendScheduledDailyBrief(h.host, {
    now: morning9am,
    deliverChannels: async (txt) => { channelTexts.push(txt); return ["Telegram"]; },
  });
  assert.equal(sentRes.sent, true);
  assert.deepEqual(sentRes.deliveredChannels, ["Telegram"]);
  assert.equal(channelTexts.length, 1);
  assert.ok(h.published.some((e) => e.kind === "brief.ready"));
});

test("Worker auto-retries workspace lease conflicts & pre-output 503s and wakes on writer completion", () => {
  const now = 1_700_000_500_000;
  const h = setupAutonomyDb(now);
  h.sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, created_at, updated_at) VALUES ('t2', 'b1', '轻量开发组', 'pi:p1/deepseek', 'room', ?, ?)", now, now);
  h.sql.exec("INSERT INTO turns(id, thread_id, bot_id, status, model, created_at) VALUES ('turn-sirius', 't2', 'b1', 'running', 'pi:p1/deepseek', ?)", now);
  h.sql.exec("UPDATE threads SET active_turn_id = 'turn-sirius' WHERE id = 't2'");
  h.sql.exec("INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, streaming, created_at) VALUES ('m-s', 't2', 'turn-sirius', 'assistant', '', '', '[]', 1, ?)", now);

  const row = h.one("SELECT * FROM turns WHERE id = 'turn-sirius'");
  const leaseErr = "工作区租约冲突：Pi 轮次 turn-sirius（只读）与正在运行的写入（写入轮次 ffd9c1e9（槽 default））范围重叠，拒绝派发";
  const deferred = tryDeferTurnForAutoRetry(h.host, row, {
    type: "turn.end",
    turnId: "turn-sirius",
    status: "failed",
    error: leaseErr,
    failureClass: "before_accept",
    promptSubmitted: false,
    producedOutput: false,
    toolEvents: 0,
  }, now);
  assert.equal(deferred, true);

  const after = h.one("SELECT status, retry_count, retry_after, error FROM turns WHERE id = 'turn-sirius'");
  assert.equal(after.status, "queued");
  assert.equal(after.retry_count, 1);
  assert.ok(after.retry_after > now);
  assert.match(after.error, /等待工作区占用释放/);
  assert.equal(h.one("SELECT active_turn_id FROM threads WHERE id = 't2'").active_turn_id, null);

  // Retained hung process lease must NOT retry (requires daemon restart)
  const retainedRejected = tryDeferTurnForAutoRetry(h.host, h.one("SELECT * FROM turns WHERE id = 'turn-sirius'"), {
    type: "turn.end",
    turnId: "turn-sirius",
    status: "failed",
    error: `${leaseErr}，上一轮次进程退出未确认（需重启 daemon 才会释放）`,
    failureClass: "before_accept",
    promptSubmitted: false,
    producedOutput: false,
    toolEvents: 0,
  }, now);
  assert.equal(retainedRejected, false);

  // Completing any other turn immediately clears retry_after and wakes queued lease retries
  wakeLeaseConflictRetriesOnTurnEnd(h.host, "other-writer-turn");
  assert.equal(h.one("SELECT retry_after FROM turns WHERE id = 'turn-sirius'").retry_after, null);
  assert.equal(h.host.getWokeCount(), 1);

  // Pre-output 503 with no backup model defers up to 2 times then stops
  h.sql.exec("UPDATE turns SET retry_count = 0, retry_after = NULL, error = NULL WHERE id = 'turn-sirius'");
  for (let i = 1; i <= 3; i += 1) {
    const cur = h.one("SELECT * FROM turns WHERE id = 'turn-sirius'");
    const ok = tryDeferTurnForAutoRetry(h.host, cur, {
      type: "turn.end",
      turnId: "turn-sirius",
      status: "failed",
      error: "HTTP 503 Service Unavailable",
      failureClass: "before_prompt",
      promptSubmitted: false,
      producedOutput: false,
      toolEvents: 0,
    }, now + i * 1000);
    assert.equal(ok, i <= 2, `attempt ${i} retry expectation`);
  }
});
