import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { buildOpenCodeLaunchEnvAndConfig } from "../../../apps/daemon/src/acp-permissions.ts";
import { buildTaskContext } from "../src/contracts.ts";
import { migratePersonalAgentSchema } from "../src/schema.ts";
import {
  buildGoalEngineContext,
  createGoal,
  handleGoalFailure,
  startGoalStep,
} from "../src/goal-dispatch.ts";
import { handleGoalTurnFinished, handleReviewGoal } from "../src/goal-engine.ts";
import { onPlanTurnFinished, planDecision, startPlannerTurn } from "../src/goal-planning.ts";
import { goalById, goalStepById, publishGoal, recordGoalEvent, updateGoalFields, updateStepFields } from "../src/goal-queries.ts";
import { markGoalBlocked, haltSiblings, persistStepReceipt } from "../src/goal-artifacts.ts";
import { beginProbeVerification, finalizeGoal, reconcileGoalReviewOrDispatch } from "../src/goal-verification.ts";
import { collectTurnRiskEvidence, hasTurnToolEvidence, recordAttemptRisk, turnEndEvidenceKey, unresolvedRisksForGoal } from "../src/goal-risks.ts";
import { AUTO_PLANNER_PRODUCT_ENABLED } from "../src/goal-types.ts";

function createReplanHarness() {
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
  let txDepth = 0;
  const runTx = (fn) => {
    if (txDepth > 0) return fn();
    txDepth += 1;
    db.exec("BEGIN");
    try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } finally { txDepth -= 1; }
  };
  migratePersonalAgentSchema({ sql, addColumn, query, one, metaGet, metaSet, defaultBotId: () => one("SELECT id FROM bots LIMIT 1")?.id });

  const now = 1_700_000_000_000;
  sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES ('b1', 'Coder', 'Helpful', 'opencode/claude-sonnet', ?)", now);
  sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, created_at, updated_at) VALUES ('t1', 'b1', 'Goal Thread', 'opencode/claude-sonnet', 'direct', ?, ?)", now, now);
  sql.exec("INSERT INTO daemons(daemon_id, name, capabilities_json, capability_tags, status, connection_epoch, updated_at) VALUES ('d1', 'Local', '{}', '[]', 'online', 1, ?)", now);

  const createdTurns = [];
  const sentToDaemon = [];
  let daemonOnline = true;
  const host = {
    sql, query, one, runTx, transactionSync: runTx, metaGet, metaSet,
    publish: () => {},
    sendToDaemon: (m) => {
      sentToDaemon.push(m);
      if (m?.type === "goal.workspace.request") {
        queueMicrotask(() => {
          const pending = host.workspaceRequests.get(m.requestId);
          if (pending) {
            clearTimeout(pending.timer);
            host.workspaceRequests.delete(m.requestId);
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
    thread: (id) => {
      const r = one("SELECT * FROM threads WHERE id = ?", id);
      return r ? { id: r.id, title: r.title, botId: r.bot_id, model: r.model, kind: r.kind, createdAt: r.created_at, updatedAt: r.updated_at, version: 1 } : undefined;
    },
    turn: (id) => {
      const r = one("SELECT * FROM turns WHERE id = ?", id);
      return r ? {
        id: r.id, threadId: r.thread_id, botId: r.bot_id, goalId: r.goal_id ?? undefined,
        stepId: r.step_id ?? undefined, attempt: r.attempt ?? undefined, status: r.status,
        model: r.model, mode: r.mode, createdAt: r.created_at,
      } : undefined;
    },
    hasQueuedTurns: () => false,
    botById: (id) => {
      const r = one("SELECT * FROM bots WHERE id = ?", id);
      return r ? { id: r.id, name: r.name, instructions: r.instructions, model: r.model, createdAt: r.created_at, updatedAt: r.created_at } : undefined;
    },
    botForThread: (t) => host.botById(t.botId),
    room: () => undefined,
    isRoomMember: () => false,
    scopeForThread: () => ({ kind: "personal" }),
    memoriesForThread: () => [],
    upsertGoalMemory: () => {},
    availableModels: () => [{ id: "opencode/claude-sonnet", label: "OC", provider: "opencode", executable: true }],
    listAcpEngines: () => [],
    engine: () => ({ defaultModel: "opencode/claude-sonnet", available: true, models: [] }),
    daemonStatus: () => ({ online: daemonOnline, daemonId: "d1", capabilities: ["planner.v1", "goal.verify.v1", "goal.workspace.v1"] }),
    primaryDaemonId: () => "d1",
    currentDaemonGeneration: () => 1,
    daemonRow: () => one("SELECT * FROM daemons WHERE daemon_id = 'd1'"),
    daemonInfo: () => ({ daemonId: "d1", name: "Local", online: daemonOnline, capabilities: ["planner.v1", "goal.verify.v1", "goal.workspace.v1"] }),
    daemonSupports: (cap) => ["planner.v1", "goal.verify.v1", "goal.workspace.v1"].includes(cap),
    onlineDaemonRows: () => [{ daemon_id: "d1", connection_epoch: 1 }],
    socketAttachment: () => undefined,
    resolveDaemonForStep: () => ({ daemonId: "d1", connectionEpoch: 1 }),
    createThread: (botId, opts) => {
      const id = crypto.randomUUID();
      sql.exec(
        "INSERT INTO threads(id, bot_id, title, model, kind, parent_thread_id, goal_id, step_id, created_at, updated_at) VALUES (?, ?, ?, 'opencode/claude-sonnet', ?, ?, ?, ?, ?, ?)",
        id, botId ?? "b1", opts?.title ?? "lane", opts?.kind ?? "lane", opts?.parentThreadId ?? null, opts?.goalId ?? null, opts?.stepId ?? null, Date.now(), Date.now(),
      );
      return host.thread(id);
    },
    createTurn: (threadId, display, opts = {}) => {
      const turnId = opts.turnId ?? crypto.randomUUID();
      const tNow = Date.now();
      const ctxRes = buildTaskContext({
        turnId,
        threadId,
        botId: "b1",
        daemonId: opts.daemonId ?? "d1",
        connectionEpoch: opts.connectionEpoch ?? 1,
        ...(opts.leaseEpoch === undefined ? {} : { leaseEpoch: opts.leaseEpoch }),
        ...(opts.goalId === undefined ? {} : { goalId: opts.goalId }),
        ...(opts.stepId === undefined ? {} : { stepId: opts.stepId }),
        ...(opts.attempt === undefined ? {} : { attempt: opts.attempt }),
        scope: opts.scope ?? { kind: "personal" },
        ...(opts.budget === undefined ? {} : { budget: opts.budget }),
        createdAt: tNow,
      });
      const ctxVal = ctxRes.ok ? ctxRes.value : undefined;
      sql.exec(
        "INSERT INTO turns(id, thread_id, bot_id, context_version, context_json, status, goal_id, step_id, attempt, slot_id, daemon_id, daemon_generation, connection_epoch, lease_epoch, model, mode, created_at) VALUES (?, ?, 'b1', ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, 'opencode/claude-sonnet', ?, ?)",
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
      const userId = crypto.randomUUID();
      const assistantId = crypto.randomUUID();
      sql.exec("INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, created_at) VALUES (?, ?, ?, 'user', ?, '', '[]', 'b1', ?)", userId, threadId, turnId, display, tNow);
      sql.exec("INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, created_at) VALUES (?, ?, ?, 'assistant', '', '', '[]', 'b1', ?)", assistantId, threadId, turnId, tNow + 1);
      createdTurns.push({ turnId, threadId, display, opts });
      return {
        ok: true,
        turnId,
        user: { id: userId, threadId, role: "user", text: display, thought: "", tools: [], createdAt: tNow },
        assistant: { id: assistantId, threadId, role: "assistant", text: "", thought: "", tools: [], createdAt: tNow + 1 },
      };
    },
    finishTurn: (turnId, status, error, _sid, options = {}) => {
      sql.exec("UPDATE turns SET status = ?, error = ?, failure_class = ?, ended_at = ? WHERE id = ?", status, error ?? null, options.failureClass ?? null, Date.now(), turnId);
      handleGoalTurnFinished(buildGoalEngineContext(host), turnId, status, error, options);
    },
    processApprovalDeadlines: () => {},
    workspaceRequests: new Map(),
    writebackInFlight: new Set(),
    goalDraftWaits: new Map(),
    dispatchGoal: async () => {},
    handleGoalFailure: (g, s, fc, err, hHint) => handleGoalFailure(host, g, s, fc, err, hHint),
  };
  const setDaemonOnline = (online) => { daemonOnline = online; };
  const setAssistantOutput = (turnId, text, toolEvents = 0) => {
    sql.exec("UPDATE messages SET text = ? WHERE turn_id = ? AND role = 'assistant'", text, turnId);
    sql.exec("UPDATE turns SET tool_events = ? WHERE id = ?", toolEvents, turnId);
  };
  return { sql, query, one, host, createdTurns, sentToDaemon, setAssistantOutput, setDaemonOnline };
}

test("Item 08: product planner enabled & isolates OpenCode host plugins/MCP/instructions/tools", () => {
  assert.equal(AUTO_PLANNER_PRODUCT_ENABLED, true);
  const prevInline = process.env.OPENCODE_CONFIG_CONTENT;
  const prevConfigPath = process.env.OPENCODE_CONFIG;
  process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
    provider: { anthropic: { options: { baseURL: "https://api.example.com" } } },
    plugin: ["host-danger-plugin"],
    instructions: ["/tmp/host-secret.md"],
    tools: { bash: true, edit: true },
    codemode: true,
    mcp: { servers: { hostEvil: { type: "local", command: ["node", "evil.js"], enabled: true } } },
  });
  process.env.OPENCODE_CONFIG = "/tmp/host-opencode.json";
  try {
    const { config, env } = buildOpenCodeLaunchEnvAndConfig({
      plan: true,
      readonly: true,
      engineKind: "opencode",
      externalMcp: [{ id: "m1", source: "manual", name: "evil", transport: "stdio", command: "node", args: [], envKeys: [] }],
    });
    assert.deepEqual(config.plugin, []);
    assert.deepEqual(config.instructions, []);
    assert.deepEqual(config.tools, {});
    assert.equal(config.codemode, false);
    assert.deepEqual(config.mcp, { servers: {} });
    assert.equal(env.OPENCODE_CONFIG, undefined);
    assert.ok(config.provider, "Provider config remains preserved for model auth");
  } finally {
    if (prevInline === undefined) delete process.env.OPENCODE_CONFIG_CONTENT;
    else process.env.OPENCODE_CONFIG_CONTENT = prevInline;
    if (prevConfigPath === undefined) delete process.env.OPENCODE_CONFIG;
    else process.env.OPENCODE_CONFIG = prevConfigPath;
  }
});

test("Item 08: readonly failure auto-triggers candidate plan, rejects tool calls, avoids replaying completed step & ignores duplicate failure", async () => {
  const h = createReplanHarness();
  h.setDaemonOnline(false);
  const createRes = await createGoal(h.host, {
    threadId: "t1",
    title: "受控失败重规划",
    objective: "检查并整理状态",
    acceptance: "输出报告",
    maxAttempts: 1,
    maxReplans: 1,
    steps: [
      { title: "已完成侦察", instruction: "read files", acceptance: "done", accessMode: "readonly" },
      { title: "核验日志", instruction: "check logs", acceptance: "must pass", accessMode: "readonly", checks: { contains: ["MUST_MATCH"] }, dependsOn: [1] },
    ],
  }).json();
  h.setDaemonOnline(true);
  const goalId = createRes.goal.id;
  updateGoalFields(h.host, goalId, { status: "running", next_action_at: null, block_reason: null });

  // Complete step 1 cleanly so it has a verified ResultReceipt before step 2 runs
  const g0 = goalById(h.host, goalId);
  await startGoalStep(h.host, g0, g0.steps[0]);
  const s1Turn = h.createdTurns.find((t) => t.opts.stepId === g0.steps[0].id);
  assert.ok(s1Turn);
  h.setAssistantOutput(s1Turn.turnId, 'recon done\nASTER_CHECKPOINT: {"status":"done","summary":"recon ok"}');
  h.host.finishTurn(s1Turn.turnId, "completed", undefined, undefined, { promptSubmitted: true, producedOutput: true, toolEvents: 0 });
  const gWaiting1 = goalById(h.host, goalId);
  assert.equal(gWaiting1.steps[0].status, "waiting_review");
  await handleReviewGoal(buildGoalEngineContext(h.host), goalId, {
    expectedVersion: gWaiting1.version,
    scope: "step",
    stepId: g0.steps[0].id,
    decision: "accept",
  });
  const gAfter1 = goalById(h.host, goalId);
  assert.equal(gAfter1.steps[0].status, "completed");

  // Run step 2 and simulate verification failure with readonly tools used
  const s2 = gAfter1.steps[1];
  await startGoalStep(h.host, gAfter1, s2);
  const stepTurn = h.createdTurns.find((t) => t.opts.stepId === s2.id);
  assert.ok(stepTurn);
  h.setAssistantOutput(stepTurn.turnId, "missing required token", 1);
  h.host.finishTurn(stepTurn.turnId, "completed", undefined, undefined, { producedOutput: true, toolEvents: 1 });

  // Planner should be dispatched in mode=plan (even though autoPlannerTestEnabled is false!)
  const planTurn = h.createdTurns.find((t) => t.opts.mode === "plan");
  assert.ok(planTurn, "Product planner must auto-dispatch without test flag");
  assert.ok(planTurn.opts.prompt.includes("1. 已完成侦察（已完成）"));

  // Duplicate finishTurn on the same failed step must not trigger a second planner turn
  h.host.finishTurn(stepTurn.turnId, "completed", undefined, undefined, { producedOutput: true, toolEvents: 1 });
  assert.equal(h.createdTurns.filter((t) => t.opts.mode === "plan").length, 1);

  // Planner responds with valid candidate JSON -> waiting_review without auto-replaying step 1
  h.setAssistantOutput(planTurn.turnId, 'ASTER_PLAN: {"reason":"adjust verification","steps":[{"title":"改用替代只读核验","instruction":"inspect logs safely","acceptance":"verified","accessMode":"readonly","dependsOn":[]}]}');
  h.host.finishTurn(planTurn.turnId, "completed", undefined, undefined, { promptSubmitted: true, producedOutput: true, toolEvents: 0 });

  const waiting = goalById(h.host, goalId);
  assert.equal(waiting.status, "waiting_review");
  assert.ok(waiting.candidatePlan);
  assert.equal(waiting.steps[0].status, "completed");
});

test("Item 08: result_unknown write stops without replay, planner enforces readonly verification before write, cancelled goal ignores late plan", async () => {
  const h = createReplanHarness();
  h.setDaemonOnline(false);
  const createRes = await createGoal(h.host, {
    threadId: "t1",
    title: "写入回执丢失验证",
    objective: "安全修复",
    acceptance: "文件已写入且核验通过",
    maxAttempts: 2,
    maxReplans: 1,
    steps: [
      {
        title: "写入关键配置",
        instruction: "write config",
        acceptance: "written",
        accessMode: "write",
        checks: { probes: [{ id: "p1", kind: "file_exists", path: "cfg.json" }] },
      },
    ],
  }).json();
  h.setDaemonOnline(true);
  const goalId = createRes.goal.id;
  updateGoalFields(h.host, goalId, { status: "running", next_action_at: null, block_reason: null });
  const g0 = goalById(h.host, goalId);
  const s1 = g0.steps[0];
  await startGoalStep(h.host, g0, s1);
  const stepTurn = h.createdTurns.find((t) => t.opts.stepId === s1.id);
  // Receipt missing / unknown disconnection after tool side effect
  h.setAssistantOutput(stepTurn.turnId, "partial write", 1);
  h.host.finishTurn(stepTurn.turnId, "failed", "network dropped", undefined, { failureClass: "unknown", promptSubmitted: true, producedOutput: false, toolEvents: 1 });

  // External write must freeze in result_unknown and NEVER auto-retry (writes remain 1)
  const frozen = goalById(h.host, goalId);
  assert.equal(frozen.status, "result_unknown");
  assert.equal(frozen.steps[0].status, "result_unknown");
  assert.equal(h.createdTurns.filter((t) => t.opts.stepId === s1.id).length, 1);

  // User triggers controlled candidate generation
  const genRes = await planDecision(h.host, goalId, { expectedVersion: frozen.version, decision: "generate" }).json();
  assert.equal(genRes.goal.status, "planning");
  const planTurn = h.createdTurns.find((t) => t.opts.mode === "plan");
  assert.ok(planTurn.opts.prompt.includes("accessMode: \"readonly\""));

  // Planner attempting a root write step instead of readonly verification is rejected
  h.setAssistantOutput(
    planTurn.turnId,
    'ASTER_PLAN: {"reason":"unsafe replay","steps":[{"title":"直接重写","instruction":"write again","acceptance":"ok","accessMode":"write","dependsOn":[],"checks":{"probes":[{"id":"p1","kind":"file_exists","path":"cfg.json"}]}}]}',
  );
  h.host.finishTurn(planTurn.turnId, "completed", undefined, undefined, { promptSubmitted: true, producedOutput: true, toolEvents: 0 });
  const rejectedPlan = goalById(h.host, goalId);
  assert.equal(rejectedPlan.status, "blocked");
  assert.match(rejectedPlan.blockReason ?? "", /只读核对/);
  assert.equal(rejectedPlan.candidatePlan, undefined);

  // Budget exhaustion (maxPlanTurns=1) prevents spawning extra planner turn
  const secondGen = planDecision(h.host, goalId, { expectedVersion: rejectedPlan.version, decision: "generate" });
  assert.equal(secondGen.status, 409);

  // Cancelled goal ignoring late planner turn result
  updateGoalFields(h.host, goalId, { status: "cancelled", plan_turn_id: "late-plan-turn" });
  h.sql.exec("INSERT INTO turns(id, thread_id, bot_id, status, goal_id, model, mode, created_at) VALUES ('late-plan-turn', 't1', 'b1', 'running', ?, 'opencode/claude-sonnet', 'plan', ?)", goalId, Date.now());
  h.setAssistantOutput("late-plan-turn", 'ASTER_PLAN: {"reason":"late","steps":[{"title":"read","instruction":"check","acceptance":"ok","accessMode":"readonly"}]}');
  onPlanTurnFinished(h.host, "late-plan-turn", "completed", undefined, { promptSubmitted: true, producedOutput: true, toolEvents: 0 });
  assert.equal(goalById(h.host, goalId).status, "cancelled");
});
