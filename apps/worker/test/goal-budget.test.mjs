import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { migratePersonalAgentSchema } from "../src/schema.ts";
import { buildGoalEngineContext, claimStepDispatch, createGoal } from "../src/goal-dispatch.ts";
import { handleGoalTurnFinished } from "../src/goal-engine.ts";
import { buildTaskBudgetSnapshot, getGoalBudgetSummary, reconcileHeldGoalBudgetInTx, reserveGoalBudgetTurnInTx, settleGoalBudgetTurn } from "../src/goal-budget.ts";
import { goalById } from "../src/goal-queries.ts";

function createBudgetHarness() {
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
  sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES ('b1', 'Coder', 'Helpful', 'opencode/claude-sonnet', ?)", now);
  sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, created_at, updated_at) VALUES ('t1', 'b1', 'Budget Thread', 'opencode/claude-sonnet', 'direct', ?, ?)", now, now);

  const host = {
    sql, query, one, runTx, transactionSync: runTx, metaGet, metaSet,
    publish: () => {},
    sendToDaemon: () => true,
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
      return r ? { id: r.id, threadId: r.thread_id, botId: r.bot_id, goalId: r.goal_id ?? undefined, stepId: r.step_id ?? undefined, attempt: r.attempt ?? undefined, status: r.status, model: r.model, mode: r.mode, createdAt: r.created_at } : undefined;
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
    daemonStatus: () => ({ online: false }),
    primaryDaemonId: () => "d1",
    currentDaemonGeneration: () => 1,
    daemonRow: () => undefined,
    daemonInfo: () => undefined,
    daemonSupports: () => true,
    onlineDaemonRows: () => [],
    socketAttachment: () => undefined,
    resolveDaemonForStep: () => ({ daemonId: "d1", connectionEpoch: 1 }),
    createThread: () => undefined,
    createTurn: () => ({ ok: false, status: 500, error: "unused" }),
    finishTurn: () => {},
    processApprovalDeadlines: () => {},
    workspaceRequests: new Map(),
    writebackInFlight: new Set(),
    goalDraftWaits: new Map(),
    dispatchGoal: async () => {},
    handleGoalFailure: () => {},
  };
  return { sql, query, one, host, runTx, now };
}

test("Item 09: transactional reserve/commit/release/hold enforces budget=2 across 3 requests, idempotency, unknown holds, and Worker restart", async () => {
  const h = createBudgetHarness();
  const created = await createGoal(h.host, {
    threadId: "t1",
    title: "预算限制任务",
    objective: "仅允许最多 2 个模型轮次",
    acceptance: "预算绝不超支",
    budget: { maxModelTurns: 2, maxAttempts: 2, maxTotalAttempts: 6, maxReplans: 1 },
    steps: [
      { title: "步骤1", instruction: "do 1", acceptance: "done", dependsOn: [] },
      { title: "步骤2", instruction: "do 2", acceptance: "done", dependsOn: [] },
      { title: "步骤3", instruction: "do 3", acceptance: "done", dependsOn: [] },
    ],
  }).json();
  const goal = created.goal;
  assert.equal(goal.maxModelTurns, 2);
  assert.equal(goal.budgetSummary?.remaining, 2);
  assert.deepEqual(buildTaskBudgetSnapshot(goal), { maxAttempts: 2, maxTotalAttempts: 6, maxReplans: 1, maxModelTurns: 2 });

  const [s1, s2, s3] = goal.steps;
  // 1. Concurrent claims for 3 parallel steps: only 2 can reserve!
  const c1 = claimStepDispatch(h.host, {
    goalId: goal.id, stepId: s1.id, attempt: 1, turnId: "turn-1",
    laneThreadId: "t1", slotId: "lane:t1", inputVersion: 1, inputJson: "[]",
    accessMode: "readonly", daemonId: "d1", leaseEpoch: 1, now: h.now + 1,
  });
  const c2 = claimStepDispatch(h.host, {
    goalId: goal.id, stepId: s2.id, attempt: 1, turnId: "turn-2",
    laneThreadId: "t1", slotId: "lane:t1", inputVersion: 1, inputJson: "[]",
    accessMode: "readonly", daemonId: "d1", leaseEpoch: 1, now: h.now + 2,
  });
  const c3 = claimStepDispatch(h.host, {
    goalId: goal.id, stepId: s3.id, attempt: 1, turnId: "turn-3",
    laneThreadId: "t1", slotId: "lane:t1", inputVersion: 1, inputJson: "[]",
    accessMode: "readonly", daemonId: "d1", leaseEpoch: 1, now: h.now + 3,
  });
  assert.equal(c1.ok, true);
  assert.equal(c2.ok, true);
  assert.equal(c3.ok, false);
  assert.equal(c3.code, "MODEL_TURN_BUDGET_EXHAUSTED");

  // 2. Duplicate reserve with same (goalId, turnId, attempt, kind) is strictly idempotent
  const dup = reserveGoalBudgetTurnInTx(h.sql, {
    goalId: goal.id, stepId: s1.id, turnId: "turn-1", attempt: 1, kind: "step", now: h.now + 4,
  });
  assert.equal(dup.ok, true);
  assert.equal(dup.idempotent, true);
  assert.equal(getGoalBudgetSummary(h.host, goal.id).used, 2);

  // 3. Turn 1 fails pre-accept -> released (used drops to 1, remaining restores to 1)
  h.sql.exec("INSERT INTO turns(id, thread_id, bot_id, status, goal_id, step_id, attempt, model, mode, created_at) VALUES ('turn-1', 't1', 'b1', 'failed', ?, ?, 1, 'opencode/claude-sonnet', 'execute', ?)", goal.id, s1.id, h.now + 10);
  handleGoalTurnFinished(buildGoalEngineContext(h.host), "turn-1", "failed", "daemon unavailable", {
    failureClass: "before_accept", promptSubmitted: false, producedOutput: false, toolEvents: 0,
  });
  const afterPreAccept = getGoalBudgetSummary(h.host, goal.id);
  assert.equal(afterPreAccept.released, 1);
  assert.equal(afterPreAccept.reserved, 1);
  assert.equal(afterPreAccept.used, 1);
  assert.equal(afterPreAccept.remaining, 1);

  // 4. Step 3 claims the liberated 1 slot after Turn 1 pre-accept release
  const c3Retry = claimStepDispatch(h.host, {
    goalId: goal.id, stepId: s3.id, attempt: 1, turnId: "turn-3-ok",
    laneThreadId: "t1", slotId: "lane:t1", inputVersion: 1, inputJson: "[]",
    accessMode: "readonly", daemonId: "d1", leaseEpoch: 1, now: h.now + 20,
  });
  assert.equal(c3Retry.ok, true);
  settleGoalBudgetTurn(h.host, { goalId: goal.id, turnId: "turn-3-ok", attempt: 1, kind: "step", nextState: "committed", reason: "ok", now: h.now + 25 });

  // 5. Turn 2 disconnects unknown after accept -> held (NOT refunded, keeps used=2, remaining=0!)
  h.sql.exec("INSERT INTO turns(id, thread_id, bot_id, status, goal_id, step_id, attempt, model, mode, created_at) VALUES ('turn-2', 't1', 'b1', 'failed', ?, ?, 1, 'opencode/claude-sonnet', 'execute', ?)", goal.id, s2.id, h.now + 30);
  handleGoalTurnFinished(buildGoalEngineContext(h.host), "turn-2", "failed", "lost connection", {
    failureClass: "unknown", promptSubmitted: true, producedOutput: false, toolEvents: 1,
  });

  // Simulate Worker DO restart: re-query directly from SQLite ledger & verify held reconciliation
  const persisted = goalById(h.host, goal.id).budgetSummary;
  assert.deepEqual(persisted, { maxModelTurns: 2, reserved: 0, committed: 1, held: 1, released: 1, used: 2, remaining: 0 });

  const reconciled = reconcileHeldGoalBudgetInTx(h.sql, goal.id, "committed", "verified_side_effects", h.now + 40);
  assert.equal(reconciled, 1);
  assert.equal(getGoalBudgetSummary(h.host, goal.id).committed, 2);
});

test("Item 09: legacy goals without explicit maxModelTurns remain unlimited by model-turn ledger cap", async () => {
  const h = createBudgetHarness();
  const legacy = await createGoal(h.host, {
    threadId: "t1",
    title: "兼容旧目标",
    objective: "未设置 budget",
    acceptance: "按现有规则执行",
    steps: [{ title: "s1", instruction: "run", acceptance: "done" }],
  }).json();
  assert.equal(legacy.goal.maxModelTurns, undefined);
  assert.equal(legacy.goal.budgetSummary?.maxModelTurns, null);
  assert.equal(legacy.goal.budgetSummary?.remaining, null);
  const res = claimStepDispatch(h.host, {
    goalId: legacy.goal.id, stepId: legacy.goal.steps[0].id, attempt: 1, turnId: "legacy-t1",
    laneThreadId: "t1", slotId: "lane:t1", inputVersion: 1, inputJson: "[]",
    accessMode: "readonly", daemonId: "d1", leaseEpoch: 1, now: h.now,
  });
  assert.equal(res.ok, true);
});
