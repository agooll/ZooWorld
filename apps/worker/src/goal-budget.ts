import type { GoalInfo, TaskBudget } from "../../../packages/protocol/src/index.ts";
import { asNumber, asString, type Row } from "./do-utils.ts";

export type BudgetLedgerState = "reserved" | "committed" | "released" | "held";
export type BudgetLedgerKind = "step" | "plan";

export type GoalBudgetSummary = NonNullable<GoalInfo["budgetSummary"]>;

export interface GoalBudgetHost {
  sql: SqlStorage;
  one<T extends Row>(sql: string, ...args: unknown[]): T | undefined;
  query<T extends Row>(sql: string, ...args: unknown[]): T[];
  runTx<T>(fn: () => T): T;
}

function queryRows<T extends Row>(sql: SqlStorage, queryText: string, ...args: unknown[]): T[] {
  return sql.exec(queryText, ...args).toArray() as T[];
}

function queryOne<T extends Row>(sql: SqlStorage, queryText: string, ...args: unknown[]): T | undefined {
  return queryRows<T>(sql, queryText, ...args)[0];
}

export function resolveGoalMaxModelTurns(goalRow: Row): number | null {
  const explicit = goalRow.max_model_turns;
  if (explicit !== null && explicit !== undefined && Number.isFinite(Number(explicit))) {
    return Math.max(1, Math.floor(Number(explicit)));
  }
  return null;
}

export function summarizeGoalBudgetSql(
  sql: SqlStorage,
  goalId: string,
  maxModelTurnsHint?: number | null,
): GoalBudgetSummary {
  let rows: Row[] = [];
  try {
    rows = queryRows<Row>(
      sql,
      "SELECT state, COALESCE(SUM(units), 0) AS total FROM goal_budget_ledger WHERE goal_id = ? GROUP BY state",
      goalId,
    );
  } catch (error) {
    if (!(error instanceof Error && /no such table/i.test(error.message))) throw error;
  }
  let reserved = 0;
  let committed = 0;
  let held = 0;
  let released = 0;
  for (const row of rows) {
    const state = asString(row.state);
    const total = Math.max(0, asNumber(row.total, 0));
    if (state === "reserved") reserved = total;
    else if (state === "committed") committed = total;
    else if (state === "held") held = total;
    else if (state === "released") released = total;
  }
  let maxModelTurns = maxModelTurnsHint;
  if (maxModelTurns === undefined) {
    const goalRow = queryOne<Row>(
      sql,
      "SELECT max_model_turns FROM goals WHERE id = ?",
      goalId,
    );
    maxModelTurns = goalRow ? resolveGoalMaxModelTurns(goalRow) : null;
  }
  const used = reserved + committed + held;
  return {
    maxModelTurns: maxModelTurns ?? null,
    reserved,
    committed,
    held,
    released,
    used,
    remaining: maxModelTurns === null || maxModelTurns === undefined ? null : Math.max(0, maxModelTurns - used),
  };
}

export function getGoalBudgetSummary(
  host: Pick<GoalBudgetHost, "sql">,
  goalId: string,
  maxModelTurnsHint?: number | null,
): GoalBudgetSummary {
  return summarizeGoalBudgetSql(host.sql, goalId, maxModelTurnsHint);
}

export function buildTaskBudgetSnapshot(goal: Pick<GoalInfo, "maxAttempts" | "maxTotalAttempts" | "maxReplans" | "maxModelTurns">): TaskBudget {
  return {
    maxAttempts: goal.maxAttempts,
    maxTotalAttempts: goal.maxTotalAttempts,
    maxReplans: goal.maxReplans,
    ...(goal.maxModelTurns !== undefined ? { maxModelTurns: goal.maxModelTurns } : {}),
  };
}

/**
 * 在已有同步/并发安全事务内部预扣 1 个模型轮次预算；
 * 通过 UNIQUE(goal_id, turn_id, attempt, kind) 保证同一轮次重复派发绝对幂等。
 */
export function reserveGoalBudgetTurnInTx(
  sql: SqlStorage,
  input: {
    goalId: string;
    stepId?: string;
    turnId: string;
    attempt: number;
    kind: BudgetLedgerKind;
    units?: number;
    reason?: string;
    now: number;
  },
): { ok: true; idempotent: boolean; summary: GoalBudgetSummary } | { ok: false; code: string; reason: string; summary: GoalBudgetSummary } {
  const units = Math.max(1, Math.floor(input.units ?? 1));
  const goalRow = queryOne<Row>(
    sql,
    "SELECT max_model_turns, max_total_attempts, max_plan_turns FROM goals WHERE id = ?",
    input.goalId,
  );
  if (!goalRow) {
    return {
      ok: false,
      code: "GOAL_MISSING",
      reason: "目标不存在",
      summary: { maxModelTurns: null, reserved: 0, committed: 0, held: 0, released: 0, used: 0, remaining: null },
    };
  }
  const maxModelTurns = resolveGoalMaxModelTurns(goalRow);
  const existing = queryOne<Row>(
    sql,
    "SELECT id, state FROM goal_budget_ledger WHERE goal_id = ? AND turn_id = ? AND attempt = ? AND kind = ? LIMIT 1",
    input.goalId,
    input.turnId,
    input.attempt,
    input.kind,
  );
  if (existing && asString(existing.state) !== "released") {
    return {
      ok: true,
      idempotent: true,
      summary: summarizeGoalBudgetSql(sql, input.goalId, maxModelTurns),
    };
  }

  const summary = summarizeGoalBudgetSql(sql, input.goalId, maxModelTurns);
  if (maxModelTurns !== null && summary.used + units > maxModelTurns) {
    return {
      ok: false,
      code: "MODEL_TURN_BUDGET_EXHAUSTED",
      reason: `目标模型轮次预算已耗尽（${summary.used}/${maxModelTurns}，含进行中/待确认轮次）`,
      summary,
    };
  }

  if (existing) {
    sql.exec(
      "UPDATE goal_budget_ledger SET state = 'reserved', step_id = ?, units = ?, reason = ?, updated_at = ? WHERE id = ?",
      input.stepId ?? null,
      units,
      input.reason ?? null,
      input.now,
      asString(existing.id),
    );
  } else {
    sql.exec(
      `INSERT INTO goal_budget_ledger(id, goal_id, step_id, turn_id, attempt, kind, units, state, reason, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?, ?)`,
      crypto.randomUUID(),
      input.goalId,
      input.stepId ?? null,
      input.turnId,
      input.attempt,
      input.kind,
      units,
      input.reason ?? null,
      input.now,
      input.now,
    );
  }

  return {
    ok: true,
    idempotent: false,
    summary: summarizeGoalBudgetSql(sql, input.goalId, maxModelTurns),
  };
}

export function settleGoalBudgetTurn(
  host: Pick<GoalBudgetHost, "sql" | "runTx">,
  input: {
    goalId: string;
    turnId: string;
    attempt?: number;
    kind?: BudgetLedgerKind;
    nextState: "committed" | "released" | "held";
    reason?: string;
    now: number;
  },
): number {
  return host.runTx(() => settleGoalBudgetTurnInTx(host.sql, input));
}

export function settleGoalBudgetTurnInTx(
  sql: SqlStorage,
  input: {
    goalId: string;
    turnId: string;
    attempt?: number;
    kind?: BudgetLedgerKind;
    nextState: "committed" | "released" | "held";
    reason?: string;
    now: number;
  },
): number {
  const allowedFrom = input.nextState === "committed" ? "('reserved', 'held')" : "('reserved')";
  const whereExtra: string[] = [];
  const params: unknown[] = [input.nextState, input.reason ?? null, input.now, input.goalId, input.turnId];
  if (input.attempt !== undefined) {
    whereExtra.push("AND attempt = ?");
    params.push(input.attempt);
  }
  if (input.kind !== undefined) {
    whereExtra.push("AND kind = ?");
    params.push(input.kind);
  }
  const result = sql.exec(
    `UPDATE goal_budget_ledger
     SET state = ?, reason = COALESCE(?, reason), updated_at = ?
     WHERE goal_id = ? AND turn_id = ? AND state IN ${allowedFrom} ${whereExtra.join(" ")}`,
    ...params,
  );
  return result.rowsWritten;
}

export function reconcileHeldGoalBudgetInTx(
  sql: SqlStorage,
  goalId: string,
  resolution: "committed" | "released",
  reason: string,
  now: number,
): number {
  return sql.exec(
    "UPDATE goal_budget_ledger SET state = ?, reason = ?, updated_at = ? WHERE goal_id = ? AND state = 'held'",
    resolution,
    reason,
    now,
    goalId,
  ).rowsWritten;
}

export function deleteGoalBudgetLedgerForThreads(sql: SqlStorage, threadIds: string[]): void {
  if (threadIds.length === 0) return;
  const placeholders = threadIds.map(() => "?").join(", ");
  sql.exec(
    `DELETE FROM goal_budget_ledger WHERE goal_id IN (SELECT id FROM goals WHERE thread_id IN (${placeholders}))`,
    ...threadIds,
  );
}
