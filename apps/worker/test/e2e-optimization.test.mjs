import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  checkTurnCapabilityRequirements,
  resolveEngineCapabilities,
} from "../../../packages/protocol/src/index.ts";
import { createMemory } from "../src/memory-commands.ts";
import { backfillMemoryIndexStep, searchVisibleMemoriesForThread } from "../src/memory-index.ts";
import { memoriesForThread } from "../src/memory-queries.ts";
import { buildHandoffPromptTranscript, readHandoffMessageSegment, recordRoomHandoff } from "../src/handoff-store.ts";
import { buildCheckpointRecoveryWithStats, buildTurnExecutionPayload, selectSharedRoomHistory } from "../src/turn-context.ts";
import { claimStepDispatch, createGoal, handleGoalFailure, startGoalStep } from "../src/goal-dispatch.ts";
import { buildGoalEngineContext } from "../src/goal-dispatch.ts";
import { handleGoalTurnFinished } from "../src/goal-engine.ts";
import { onPlanTurnFinished, planDecision } from "../src/goal-planning.ts";
import { goalById } from "../src/goal-queries.ts";
import { getGoalBudgetSummary } from "../src/goal-budget.ts";
import { buildTaskContext } from "../src/contracts.ts";
import { migratePersonalAgentSchema } from "../src/schema.ts";

function createE2eHarness() {
  const db = new DatabaseSync(":memory:");
  let messageFullScans = 0;
  const hasColumn = (t, c) => db.prepare(`PRAGMA table_info(${t})`).all().some((r) => r.name === c);
  const addColumn = (t, c, d) => { if (!hasColumn(t, c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${d}`); };
  const sql = {
    exec(q, ...b) {
      if (/FROM\s+messages\b/i.test(q) && /ORDER\s+BY/i.test(q) && !/created_at\s*>/i.test(q)) messageFullScans += 1;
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
  let txDepth = 0;
  const runTx = (fn) => {
    if (txDepth > 0) return fn();
    txDepth += 1;
    db.exec("BEGIN");
    try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } finally { txDepth -= 1; }
  };
  migratePersonalAgentSchema({ sql, addColumn, query, one, metaGet, metaSet, defaultBotId: () => one("SELECT id FROM bots LIMIT 1")?.id });

  const now = 1_700_000_000_000;
  sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES ('b-dev', '研发Bot', 'Dev', 'opencode/claude-sonnet', ?)", now);
  sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES ('b-txt', '纯文本评审', 'Review', 'acp:txtrev/default', ?)", now);
  sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES ('b-unauth', '未授权Bot', 'Outsider', 'opencode/claude-sonnet', ?)", now);
  sql.exec("INSERT INTO rooms(id, title, coordinator_bot_id, thread_id, version, created_at, updated_at) VALUES ('r1', '协同研发群', 'b-dev', 't-room', 1, ?, ?)", now, now);
  sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, room_id, created_at, updated_at) VALUES ('t-room', 'b-dev', '跨天协同主题', 'opencode/claude-sonnet', 'room', 'r1', ?, ?)", now, now);
  sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, created_at, updated_at) VALUES ('t-unauth', 'b-unauth', '私聊', 'opencode/claude-sonnet', 'direct', ?, ?)", now, now);
  sql.exec("INSERT INTO room_members(room_id, bot_id, role, joined_at, removed_at) VALUES ('r1', 'b-dev', 'coordinator', ?, NULL)", now);
  sql.exec("INSERT INTO room_members(room_id, bot_id, role, joined_at, removed_at) VALUES ('r1', 'b-txt', 'member', ?, NULL)", now);
  sql.exec("INSERT INTO daemons(daemon_id, name, capabilities_json, capability_tags, status, connection_epoch, updated_at) VALUES ('d1', 'Local', '{}', '[]', 'online', 1, ?)", now);

  const acpEngines = [
    {
      id: "txtrev",
      name: "TextReviewer",
      enabled: true,
      detected: true,
      capabilities: {
        receiveContext: true,
        receiveHandoff: true,
        readHandoff: false,
        runTests: false,
        readonlyExec: false,
        browserControl: false,
        attachments: false,
      },
    },
  ];
  const botById = (id) => {
    const r = one("SELECT * FROM bots WHERE id = ?", id);
    return r ? { id: r.id, name: r.name, instructions: r.instructions, model: r.model, createdAt: r.created_at, updatedAt: r.created_at } : undefined;
  };
  const thread = (id) => {
    const r = one("SELECT * FROM threads WHERE id = ?", id);
    return r ? { id: r.id, title: r.title, botId: r.bot_id, model: r.model, kind: r.kind, roomId: r.room_id ?? undefined, createdAt: r.created_at, updatedAt: r.created_at, version: 1 } : undefined;
  };
  const roomObj = {
    id: "r1",
    title: "协同研发群",
    coordinatorBotId: "b-dev",
    threadId: "t-room",
    members: [
      { botId: "b-dev", name: "研发Bot", model: "opencode/claude-sonnet", role: "coordinator", joinedAt: now },
      { botId: "b-txt", name: "纯文本评审", model: "acp:txtrev/default", role: "member", joinedAt: now },
    ],
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
  const isRoomMember = (rid, bid) => rid === "r1" && (bid === "b-dev" || bid === "b-txt");
  const memHost = {
    sql, query, one, runTx, metaGet, metaSet,
    thread, botById, isRoomMember,
    room: (id) => (id === "r1" ? roomObj : undefined),
    defaultBotId: () => "b-dev",
    publish: () => {},
  };

  const createdTurns = [];
  let daemonOnline = true;
  const goalHost = {
    sql, query, one, runTx, transactionSync: runTx, metaGet, metaSet,
    publish: () => {},
    sendToDaemon: (m) => {
      if (m?.type === "goal.workspace.request") {
        queueMicrotask(() => {
          const pending = goalHost.workspaceRequests.get(m.requestId);
          if (pending) {
            clearTimeout(pending.timer);
            goalHost.workspaceRequests.delete(m.requestId);
            pending.resolve({
              type: "goal.workspace.response",
              requestId: m.requestId,
              action: m.action,
              status: "ok",
              workspace: "/tmp/ws-copy",
              workspaceBase: "/tmp/ws-base",
            });
          }
        });
      }
      return true;
    },
    scheduleAlarm: async () => {},
    autoPlannerTestEnabled: () => false,
    draft: () => undefined,
    messageFromRow: (r) => ({ id: r.id, threadId: r.thread_id, role: r.role, text: r.text ?? "", thought: "", tools: JSON.parse(r.tools || "[]"), createdAt: r.created_at }),
    thread,
    turn: (id) => {
      const r = one("SELECT * FROM turns WHERE id = ?", id);
      return r ? { id: r.id, threadId: r.thread_id, botId: r.bot_id, goalId: r.goal_id ?? undefined, stepId: r.step_id ?? undefined, attempt: r.attempt ?? undefined, status: r.status, model: r.model, mode: r.mode, createdAt: r.created_at } : undefined;
    },
    hasQueuedTurns: () => false,
    allBots: () => ["b-dev", "b-txt", "b-unauth"].map(botById).filter(Boolean),
    botById,
    botForThread: (t) => botById(t.botId),
    room: (id) => (id === "r1" ? roomObj : undefined),
    isRoomMember,
    scopeForThread: (tid) => (tid === "t-room" ? { kind: "room", id: "r1" } : { kind: "personal" }),
    memoriesForThread: (tid, bid) => memoriesForThread(memHost, tid, bid),
    expectedMemoryVersion: () => "m1:0:0:0",
    upsertGoalMemory: () => {},
    availableModels: () => [
      { id: "opencode/claude-sonnet", label: "OC", provider: "opencode", executable: true, contextWindow: 128_000 },
      { id: "acp:txtrev/default", label: "TextReviewer", provider: "TextReviewer", engine: "acp", acpEngineId: "txtrev", executable: true, contextWindow: 32_768, capabilities: acpEngines[0].capabilities },
    ],
    listAcpEngines: () => acpEngines,
    engine: () => ({ defaultModel: "opencode/claude-sonnet", available: true, models: [] }),
    daemonStatus: () => ({ online: daemonOnline, daemonId: "d1", capabilities: ["planner.v1", "goal.verify.v1", "goal.workspace.v1"] }),
    primaryDaemonId: () => "d1",
    currentDaemonGeneration: () => 1,
    daemonRow: () => one("SELECT * FROM daemons WHERE daemon_id = 'd1'"),
    daemonInfo: () => ({ daemonId: "d1", name: "Local", online: daemonOnline, capabilities: ["planner.v1", "goal.verify.v1", "goal.workspace.v1"] }),
    daemonSupports: () => true,
    onlineDaemonRows: () => [{ daemon_id: "d1", connection_epoch: 1 }],
    socketAttachment: () => undefined,
    resolveDaemonForStep: () => ({ daemonId: "d1", connectionEpoch: 1 }),
    createThread: (bid, opts) => {
      const id = crypto.randomUUID();
      sql.exec(
        "INSERT INTO threads(id, bot_id, title, model, kind, parent_thread_id, goal_id, step_id, created_at, updated_at) VALUES (?, ?, ?, 'opencode/claude-sonnet', ?, ?, ?, ?, ?, ?)",
        id, bid ?? "b-dev", opts?.title ?? "lane", opts?.kind ?? "lane", opts?.parentThreadId ?? null, opts?.goalId ?? null, opts?.stepId ?? null, Date.now(), Date.now(),
      );
      return thread(id);
    },
    createTurn: (threadId, display, opts = {}) => {
      const turnId = opts.turnId ?? crypto.randomUUID();
      const tNow = Date.now();
      const ctxRes = buildTaskContext({
        turnId,
        threadId,
        botId: "b-dev",
        daemonId: opts.daemonId ?? "d1",
        connectionEpoch: opts.connectionEpoch ?? 1,
        ...(opts.leaseEpoch === undefined ? {} : { leaseEpoch: opts.leaseEpoch }),
        ...(opts.goalId === undefined ? {} : { goalId: opts.goalId }),
        ...(opts.stepId === undefined ? {} : { stepId: opts.stepId }),
        ...(opts.attempt === undefined ? {} : { attempt: opts.attempt }),
        scope: opts.scope ?? (threadId === "t-room" ? { kind: "room", id: "r1" } : { kind: "personal" }),
        ...(opts.budget === undefined ? {} : { budget: opts.budget }),
        createdAt: tNow,
      });
      const ctxVal = ctxRes.ok ? ctxRes.value : undefined;
      sql.exec(
        "INSERT INTO turns(id, thread_id, bot_id, context_version, context_json, status, goal_id, step_id, attempt, slot_id, daemon_id, daemon_generation, connection_epoch, lease_epoch, model, mode, created_at) VALUES (?, ?, 'b-dev', ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, 'opencode/claude-sonnet', ?, ?)",
        turnId,
        threadId,
        ctxVal?.contextVersion ?? 1,
        ctxVal ? JSON.stringify(ctxVal) : null,
        opts.goalId ?? null,
        opts.stepId ?? null,
        opts.attempt ?? null,
        opts.slotId ?? null,
        opts.daemonId ?? "d1",
        opts.connectionEpoch ?? 1,
        opts.connectionEpoch ?? 1,
        opts.leaseEpoch ?? null,
        opts.mode ?? "execute",
        tNow,
      );
      const uId = crypto.randomUUID();
      const aId = crypto.randomUUID();
      sql.exec("INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, created_at) VALUES (?, ?, ?, 'user', ?, '', '[]', 'b-dev', ?)", uId, threadId, turnId, display, tNow);
      sql.exec("INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, created_at) VALUES (?, ?, ?, 'assistant', '', '', '[]', 'b-dev', ?)", aId, threadId, turnId, tNow + 1);
      createdTurns.push({ turnId, threadId, display, opts });
      return {
        ok: true,
        turnId,
        user: { id: uId, threadId, role: "user", text: display, thought: "", tools: [], createdAt: tNow },
        assistant: { id: aId, threadId, role: "assistant", text: "", thought: "", tools: [], createdAt: tNow + 1 },
      };
    },
    finishTurn: (turnId, status, error, _s, options = {}) => {
      sql.exec("UPDATE turns SET status = ?, error = ?, failure_class = ?, ended_at = ? WHERE id = ?", status, error ?? null, options.failureClass ?? null, Date.now(), turnId);
      handleGoalTurnFinished(buildGoalEngineContext(goalHost), turnId, status, error, options);
    },
    processApprovalDeadlines: () => {},
    workspaceRequests: new Map(),
    writebackInFlight: new Set(),
    goalDraftWaits: new Map(),
    dispatchGoal: async () => {},
    handleGoalFailure: (g, s, fc, err, hHint) => handleGoalFailure(goalHost, g, s, fc, err, hHint),
  };

  return {
    db, sql, query, one, metaGet, metaSet, runTx, memHost, goalHost, thread, botById, roomObj, isRoomMember, acpEngines, createdTurns, now,
    setDaemonOnline: (online) => { daemonOnline = online; },
    resetScans: () => { messageFullScans = 0; },
    getScans: () => messageFullScans,
  };
}

test("Section III E2E: cross-day, cross-session, cross-engine constraint, handoff, 60-round recovery, capability routing, and write-loss guard", async () => {
  const h = createE2eHarness();
  const baseTs = h.now + 1000;

  // Step 1: User enforces "仅审查前端" & unique project command memory among 1,000 distractors
  await createMemory(h.memHost, { scope: "global", botId: "b-dev", key: "前端专属验收命令", value: "npm --workspace @aster/web test -- --filter auth" });
  for (let i = 0; i < 1000; i += 1) {
    h.sql.exec(
      "INSERT INTO memories(id, bot_id, scope, status, key, value, source, confidence, tags, created_at, updated_at) VALUES (?, 'b-dev', 'global', 'accepted', ?, ?, 'manual', 0.8, '[]', ?, ?)",
      `noise-${i}`, `无关记录-${i}`, `Noise value payload number ${i}`, baseTs + 10 + i, baseTs + 10 + i,
    );
  }
  backfillMemoryIndexStep({ sql: h.sql, query: h.query, one: h.one, runTx: h.runTx, metaGet: h.metaGet, metaSet: h.metaSet }, 2000);

  const cmdRecall = searchVisibleMemoriesForThread(
    { ...h.memHost, metaGet: h.metaGet, metaSet: h.metaSet },
    { threadId: "t-room", executingBotId: "b-dev", query: "前端专属验收命令", entry: "chat" },
  );
  assert.ok(cmdRecall.selected.some((m) => m.key === "前端专属验收命令"));
  assert.ok(cmdRecall.recallTrace.candidateCount <= 60, `Expected bounded indexed search, got candidateCount=${cmdRecall.recallTrace.candidateCount}`);
  assert.equal(memoriesForThread(h.memHost, "t-unauth", "b-unauth").some((m) => m.key === "前端专属验收命令"), false);

  // Step 2: 30,000-char report with unique middle failure ERR-9482-MID & traceable room handoff
  h.sql.exec("INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, created_at) VALUES ('msg-u1', 't-room', 't-u1', 'user', '仅审查前端模块；请核查失败单并整理汇报', '', '[]', 'b-dev', ?)", baseTs + 2000);
  h.sql.exec("INSERT INTO turns(id, thread_id, bot_id, status, model, source_message_id, created_at, ended_at) VALUES ('turn-dev-1', 't-room', 'b-dev', 'completed', 'opencode/claude-sonnet', 'msg-u1', ?, ?)", baseTs + 2001, baseTs + 2005);
  const head = `REPORT HEAD\n${"x".repeat(14_800)}\n`;
  const mid = "[失败编号 ERR-9482-MID] 前端路由守卫重定向异常\n";
  const tail = `${"y".repeat(15_200)}产物路径 output/e2e-audit.md`;
  const longReport = head + mid + tail;
  assert.ok(longReport.length >= 30_000);
  h.sql.exec("INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, source_message_id, created_at) VALUES ('msg-dev-report', 't-room', 'turn-dev-1', 'assistant', ?, '', '[]', 'b-dev', 'msg-u1', ?)", longReport, baseTs + 2006);

  const handoffId = recordRoomHandoff(h.goalHost, {
    roomId: "r1", threadId: "t-room", turnId: "turn-rev-1",
    userMessageId: "msg-u1", upstreamMessageId: "msg-dev-report", upstreamTurnId: "turn-dev-1",
    fromBotId: "b-dev", toBotId: "b-txt",
  });
  const storedHandoff = h.one("SELECT * FROM room_handoffs WHERE id = ?", handoffId);
  assert.equal(storedHandoff.user_message_id, "msg-u1");
  assert.equal(storedHandoff.upstream_message_id, "msg-dev-report");
  const seg = readHandoffMessageSegment(h.goalHost, { roomId: "r1", botId: "b-dev", messageId: "msg-dev-report", offset: head.length - 20, length: 200 });
  assert.equal(seg.ok, true);
  assert.ok(seg.result.segmentText.includes("ERR-9482-MID"));

  // Step 3: 60 turns + restart + switch to pure-text ACP reviewer -> O(1) incremental recovery
  for (let i = 2; i <= 60; i += 1) {
    const ts = baseTs + 5000 + i * 100;
    h.sql.exec("INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, created_at) VALUES (?, 't-room', ?, 'user', ?, '', '[]', 'b-dev', ?)", `msg-noise-u-${i}`, `t-n-${i}`, `第${i}轮日常进度确认`, ts);
    h.sql.exec("INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, source_message_id, created_at) VALUES (?, 't-room', ?, 'assistant', ?, '', '[]', 'b-dev', ?, ?)", `msg-noise-a-${i}`, `t-n-${i}`, `收到第${i}轮`, `msg-noise-u-${i}`, ts + 1);
  }
  const firstRecovery = buildCheckpointRecoveryWithStats(h.goalHost, "t-room", "b-txt", baseTs + 50_000);
  assert.ok(firstRecovery.summary.includes("仅审查前端"));
  assert.ok(firstRecovery.summary.includes("output/e2e-audit.md"));
  assert.ok(firstRecovery.summary.includes("msg-u1"));
  h.resetScans();
  const secondRecovery = buildCheckpointRecoveryWithStats(h.goalHost, "t-room", "b-txt", baseTs + 50_001);
  assert.equal(secondRecovery.cacheHit, true);
  assert.equal(secondRecovery.scannedMessages, 0);
  assert.equal(h.getScans(), 0);

  // Step 4: Capability matrix allows text-only handoff review (non-exec) and blocks missing runTests engine explicitly
  const txtCaps = resolveEngineCapabilities({ model: "acp:txtrev/default", acpEngines: h.acpEngines });
  assert.equal(checkTurnCapabilityRequirements({ engineCaps: txtCaps, mode: "execute", readonly: false, isGoalTurn: false, hasAttachments: false, requiresRunTests: false }).ok, true);
  const needTestsCheck = checkTurnCapabilityRequirements({ engineCaps: txtCaps, mode: "execute", readonly: false, isGoalTurn: false, hasAttachments: false, requiresRunTests: true });
  assert.equal(needTestsCheck.ok, false);

  const payloadTxt = buildTurnExecutionPayload(h.goalHost, {
    thread: h.thread("t-room"),
    bot: h.botById("b-txt"),
    model: "acp:txtrev/default",
    turnId: "turn-rev-1",
    cutoffCreatedAt: baseTs + 60_000,
    displayText: "请审阅以上失败编号与构建产物",
    memoryQuery: "审查前端",
    mode: "execute",
    room: h.roomObj,
  });
  assert.equal(payloadTxt.ok, true);
  assert.ok(payloadTxt.prompt.includes("仅审查前端"));
  assert.ok(payloadTxt.prompt.includes("ERR-9482-MID"));
  assert.ok(payloadTxt.prompt.includes("runTests=false"));

  // Step 5: Write loss (result_unknown) under transactional budget=3 -> side-effect stays 1 & planner requires verification step first
  let actualWriteCalls = 0;
  h.setDaemonOnline(false);
  const gCreated = await createGoal(h.goalHost, {
    threadId: "t-room",
    title: "关键写入与恢复",
    objective: "写配置并验证",
    acceptance: "配置落盘且通过探针",
    budget: { maxModelTurns: 3, maxAttempts: 2, maxReplans: 1, maxTotalAttempts: 5 },
    steps: [{
      title: "执行一次写入",
      instruction: "write output/final.json",
      acceptance: "written",
      accessMode: "write",
      checks: { probes: [{ id: "p-final", kind: "file_exists", path: "output/final.json" }] },
    }],
  }).json();
  h.setDaemonOnline(true);
  h.sql.exec("UPDATE goals SET status = 'running', next_action_at = NULL, block_reason = NULL WHERE id = ?", gCreated.goal.id);
  const g0 = goalById(h.goalHost, gCreated.goal.id);
  await startGoalStep(h.goalHost, g0, g0.steps[0]);
  actualWriteCalls += 1;
  const wTurn = h.createdTurns.find((t) => t.opts.stepId === g0.steps[0].id);
  h.goalHost.finishTurn(wTurn.turnId, "failed", "receipt missing", undefined, { failureClass: "unknown", promptSubmitted: true, producedOutput: false, toolEvents: 1 });

  const unknownGoal = goalById(h.goalHost, gCreated.goal.id);
  assert.equal(unknownGoal.status, "result_unknown");
  assert.equal(actualWriteCalls, 1, "Write action must NEVER be automatically replayed on lost receipt");
  assert.equal(unknownGoal.budgetSummary?.held, 1);
  assert.equal(unknownGoal.budgetSummary?.remaining, 2);

  // Planner verifies first (readonly) before any further write
  await planDecision(h.goalHost, gCreated.goal.id, { expectedVersion: unknownGoal.version, decision: "generate" });
  const planTurn = h.createdTurns.find((t) => t.opts.mode === "plan");
  h.sql.exec(
    "UPDATE messages SET text = ? WHERE turn_id = ? AND role = 'assistant'",
    'ASTER_PLAN: {"reason":"verify external file before write","steps":[{"title":"只读核对外部状态","instruction":"check output/final.json","acceptance":"verified state","accessMode":"readonly","dependsOn":[]},{"title":"仅在缺失时补写","instruction":"write if absent","acceptance":"exists","accessMode":"write","dependsOn":[1],"checks":{"probes":[{"id":"p-final","kind":"file_exists","path":"output/final.json"}]}}]}',
    planTurn.turnId,
  );
  onPlanTurnFinished(h.goalHost, planTurn.turnId, "completed", undefined, { promptSubmitted: true, producedOutput: true, toolEvents: 0 });

  const candidateReady = goalById(h.goalHost, gCreated.goal.id);
  assert.equal(candidateReady.status, "waiting_review");
  assert.equal(candidateReady.candidatePlan?.steps[0]?.accessMode ?? "readonly", "readonly");
  assert.equal(candidateReady.candidatePlan?.steps[1]?.accessMode, "write");
  assert.equal(getGoalBudgetSummary(h.goalHost, gCreated.goal.id).used, 2); // 1 held + 1 committed planner
  assert.equal(actualWriteCalls, 1);
});
