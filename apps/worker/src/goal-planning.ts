import type {
  FailureClass,
  GoalCandidatePlan,
  GoalDraftResponse,
  GoalInfo,
  GoalStatus,
  GoalStepInfo,
  GoalStepStatus,
} from "../../../packages/protocol/src/index.ts";
import { ACTIVE_TURNS, TERMINAL_GOALS, asNumber, asString, jsonResponse, type FinishTurnOptions, type Row } from "./do-utils.ts";
import { parseGoalDraftFromPrompt } from "./goal-draft.ts";
import {
  draftsToPlanSteps,
  normalizeStepWorkspaceScope,
  parseCandidatePlan,
  parseSteps,
  planStepsToDrafts,
  reconcileReplanProbeObligations,
  scopedProbeObligations,
  type GoalStepDraft,
} from "./goals.ts";
import { haltSiblings, markGoalBlocked } from "./goal-artifacts.ts";
import {
  assistantMessage,
  defaultGoalOwnerBotId,
  goalById,
  goalError,
  goalFromRow,
  goalStepById,
  publishGoal,
  recordGoalEvent,
  updateGoalFields,
  updateStepFields,
  validateGoalExecutionContext,
} from "./goal-queries.ts";
import { unresolvedRisksForGoal } from "./goal-risks.ts";
import {
  buildTaskBudgetSnapshot,
  reconcileHeldGoalBudgetInTx,
  reserveGoalBudgetTurnInTx,
  settleGoalBudgetTurn,
} from "./goal-budget.ts";
import { AUTO_PLANNER_PRODUCT_ENABLED, type GoalHost } from "./goal-types.ts";

function goalHasUnverifiedWriteRisk(host: GoalHost, goal: GoalInfo): boolean {
  if (goal.status === "result_unknown") return true;
  if (goal.steps.some((item) => item.status === "result_unknown" || item.failureClass === "unknown")) return true;
  return unresolvedRisksForGoal(host, goal.id).length > 0;
}

export function verifyFirstPlanViolation(host: GoalHost, goal: GoalInfo, drafts: GoalStepDraft[]): string | undefined {
  if (drafts.length === 0 || !goalHasUnverifiedWriteRisk(host, goal)) return undefined;
  const rootSteps = drafts.filter((draft) => draft.dependsOn.length === 0);
  if (rootSteps.length === 0 || rootSteps.some((draft) => draft.accessMode === "write")) {
    return "存在未验证写入或 result_unknown 状态，候选方案第一批根步骤必须全部为只读核对（accessMode: readonly），禁止直接重放写步骤";
  }
  return undefined;
}

/** 返回自动规划不可派发的原因；undefined 表示允许派发。 */
export function plannerUnavailableReason(host: GoalHost, goal: GoalInfo): string | undefined {
  if (!AUTO_PLANNER_PRODUCT_ENABLED && !host.autoPlannerTestEnabled()) {
    return "自动规划在产品中默认关闭（宿主隔离能力未验收），请人工重规划";
  }
  if (!host.daemonStatus().online || !host.daemonSupports("planner.v1")) {
    return "自动规划不可用：本地 daemon 离线或未声明规划能力，请人工重规划";
  }
  if (goal.status === "planning" || host.one<Row>("SELECT plan_turn_id FROM goals WHERE id = ?", goal.id)?.plan_turn_id) {
    return "规划轮次正在进行中";
  }
  if (goal.candidatePlan) return "已有待审批的候选方案，请先处理";
  if (goal.replanCount >= goal.maxReplans) return `重规划预算已耗尽（${goal.replanCount}/${goal.maxReplans}），请人工处理`;
  if (goal.planTurnsUsed >= goal.maxPlanTurns) return `规划轮预算已耗尽（${goal.planTurnsUsed}/${goal.maxPlanTurns}），请人工处理`;
  if (goal.totalAttempts >= goal.maxTotalAttempts) return `目标总执行尝试预算已耗尽（${goal.totalAttempts}/${goal.maxTotalAttempts}），请人工处理`;
  if (goal.budgetSummary?.remaining !== null && goal.budgetSummary?.remaining !== undefined && goal.budgetSummary.remaining <= 0) {
    return `目标模型轮次预算已耗尽（${goal.budgetSummary.used}/${goal.budgetSummary.maxModelTurns}），请人工处理`;
  }
  return undefined;
}

export function buildPlannerPrompt(
  host: GoalHost,
  goal: GoalInfo,
  step: GoalStepInfo,
  error: string,
  failureClass: FailureClass,
): string {
  const defaultOwner = defaultGoalOwnerBotId(host, goal);
  const remaining = goal.steps
    .filter((item) => !["completed", "skipped", "cancelled"].includes(item.status))
    .map((item) => JSON.stringify({
      seq: item.seq,
      title: item.title,
      instruction: item.instruction.slice(0, 800),
      acceptance: item.acceptance.slice(0, 400),
      ownerBotId: item.ownerBotId ?? defaultOwner,
      workspace: normalizeStepWorkspaceScope(item.workspace, item.workspaceBase) || undefined,
      accessMode: item.accessMode ?? "readonly",
      dependsOn: item.dependsOn,
      resources: item.resources,
      requiredCapabilities: item.requiredCapabilities,
      checks: item.checks,
    }))
    .join("\n");
  const obligations = scopedProbeObligations(goal.steps, defaultOwner);
  const completedSummary = goal.steps
    .filter((item) => item.status === "completed")
    .map((item) => `${item.seq}. ${item.title}（已完成）`)
    .join("；");
  const unverifiedWrite = goalHasUnverifiedWriteRisk(host, goal);
  const risks = unresolvedRisksForGoal(host, goal.id);
  const riskLine = unverifiedWrite
    ? [
        "【未验证副作用与结果未知提醒】当前目标存在 result_unknown 或未确认外部写入风险。",
        risks.length > 0 ? `未确认风险：${risks.map((r) => `${r.stepId}#${r.attempt}(${r.reasons.join(",")})`).join("；")}` : "",
        "强制要求：候选方案第一批可执行根步骤（dependsOn: []）必须全部为 accessMode: \"readonly\" 的核对/验证步骤，用来确认回执或目标外部状态；禁止在核对完成前直接重复执行 write 步骤。",
      ].filter(Boolean).join("\n")
    : "";
  const checkpointLine = goal.checkpoint ? `已知检查点：${JSON.stringify(goal.checkpoint).slice(0, 600)}` : "";
  const modelBudgetLine = goal.budgetSummary?.maxModelTurns != null
    ? `，模型轮次 ${goal.budgetSummary.used}/${goal.budgetSummary.maxModelTurns}（剩余 ${goal.budgetSummary.remaining ?? 0}）`
    : "";
  return [
    "你是 Zoo World 的候选重规划器。你只生成候选步骤，不会执行任何操作；用户必须人工批准后才会执行。",
    "严格禁止调用任何工具（包括 read、glob、grep、bash、edit、write、webfetch、websearch）。任何工具调用都会让候选计划立即作废。",
    "",
    `目标：${goal.title}`,
    `目标说明：${goal.objective}`,
    `目标验收：${goal.acceptance}`,
    completedSummary ? `已验收完成步骤（不得重复派发）：${completedSummary.slice(0, 800)}` : "",
    checkpointLine,
    `当前失败步骤：${step.seq}. ${step.title}`,
    `执行要求：${step.instruction}`,
    `步骤验收：${step.acceptance}`,
    `失败分类：${failureClass}`,
    `失败原因：${error.slice(0, 1500)}`,
    riskLine,
    "",
    "未完成步骤（含负责人、基线工作目录、访问模式、依赖与检查配置）：",
    remaining || "（无）",
    "",
    obligations.length
      ? `未完成步骤的独立验收义务（必须按相同 ownerBotId 与 workspace 完整保留到新步骤的 checks.probes，不能删除或跨上下文抵消）：\n${JSON.stringify(obligations).slice(0, 4000)}`
      : "当前没有未完成步骤的独立验收探针义务。",
    "",
    `生命周期预算：重规划 ${goal.replanCount}/${goal.maxReplans}，规划轮 ${goal.planTurnsUsed}/${goal.maxPlanTurns}，执行尝试 ${goal.totalAttempts}/${goal.maxTotalAttempts}${modelBudgetLine}。`,
    "不得修改目标说明、目标验收、目标级检查；新步骤总数必须让目标总步骤不超过 20；dependsOn 使用本批步骤的 1-based 序号（并行请显式传 []）。",
    "",
    "只输出候选计划 JSON，最后一行使用以下格式：",
    'ASTER_PLAN: {"reason":"为什么这样重规划","steps":[{"title":"步骤标题","instruction":"执行要求","acceptance":"步骤验收","ownerBotId":"可选botId","workspace":"可选相对目录","accessMode":"readonly","resources":["可选资源键"],"requiredCapabilities":["可选能力标签"],"dependsOn":[],"maxAttempts":2,"checks":{"probes":[{"id":"probe-1","kind":"file_exists","path":"relative/file.txt"}]}}]}',
    "如果没有把握，输出空 steps 数组；不要编造已完成的检查结果。",
  ].filter(Boolean).join("\n");
}

export function startPlannerTurn(
  host: GoalHost,
  goal: GoalInfo,
  step: GoalStepInfo,
  error: string,
  failureClass: FailureClass,
): void {
  const unavailable = plannerUnavailableReason(host, goal);
  if (unavailable) {
    markGoalBlocked(host, goal, step, `${unavailable}：${error}`, "replan");
    return;
  }
  const turnId = crypto.randomUUID();
  const now = Date.now();
  let blockedReason: string | undefined;
  host.runTx(() => {
    const reserve = reserveGoalBudgetTurnInTx(host.sql, {
      goalId: goal.id,
      stepId: step.id,
      turnId,
      attempt: 0,
      kind: "plan",
      reason: `plan_dispatch:${failureClass}`,
      now,
    });
    if (!reserve.ok) {
      blockedReason = reserve.reason;
      return;
    }
    updateStepFields(host, step.id, {
      status: step.status === "result_unknown" ? "result_unknown" : "failed",
      error,
      failure_class: failureClass,
      reviewed_attempt: null,
      review_decision: null,
      reviewed_at: null,
      reviewed_specs_digest: null,
      ended_at: now,
    });
    updateGoalFields(host, goal.id, {
      status: "planning",
      current_step_id: step.id,
      plan_turn_id: turnId,
      plan_turns_used: goal.planTurnsUsed + 1,
      next_action_at: now + 120_000,
      block_reason: "正在生成候选重规划方案",
      recommended_action: null,
      last_error: error,
    });
    recordGoalEvent(host, goal.id, step.id, "plan.dispatched", {
      turnId,
      failureClass,
      planTurnsUsed: goal.planTurnsUsed + 1,
    });
  });
  if (blockedReason) {
    markGoalBlocked(host, goal, step, `${blockedReason}：${error}`, "replan");
    return;
  }
  haltSiblings(host, goal, `进入重规划：${error}`, step.id);
  publishGoal(host, goal.id);
  void host.scheduleAlarm();
  const prompt = buildPlannerPrompt(host, goal, step, error, failureClass);
  const result = host.createTurn(goal.threadId, `【目标重规划：${goal.title}】`, {
    turnId,
    prompt,
    goalId: goal.id,
    mode: "plan",
    newSession: true,
    memoryQuery: goal.objective,
    budget: buildTaskBudgetSnapshot(goal),
  });
  if (!result.ok) {
    settleGoalBudgetTurn(host, {
      goalId: goal.id,
      turnId,
      attempt: 0,
      kind: "plan",
      nextState: "released",
      reason: `plan_create_turn_failed:${result.code ?? "error"}`,
      now: Date.now(),
    });
    updateGoalFields(host, goal.id, {
      status: "blocked",
      plan_turn_id: null,
      next_action_at: null,
      block_reason: `规划轮次无法派发：${result.error}`,
      recommended_action: "replan",
      last_error: result.error,
    });
    recordGoalEvent(host, goal.id, step.id, "plan.dispatch_failed", { error: result.error });
    publishGoal(host, goal.id);
  }
}

export function onPlanTurnFinished(
  host: GoalHost,
  turnId: string,
  status: "completed" | "failed" | "cancelled",
  error: string | undefined,
  options: FinishTurnOptions,
): void {
  const turn = host.turn(turnId);
  if (!turn?.goalId) return;
  const row = host.one<Row>("SELECT * FROM goals WHERE id = ?", turn.goalId);
  if (!row || asString(row.plan_turn_id) !== turnId) return;
  const goal = goalFromRow(host, row);
  const safePlanPreAccept = (
    (status === "failed" && options.failureClass === "before_accept")
    || status === "cancelled"
  ) && options.promptSubmitted === false && options.producedOutput === false;
  settleGoalBudgetTurn(host, {
    goalId: goal.id,
    turnId,
    attempt: 0,
    kind: "plan",
    nextState: safePlanPreAccept ? "released" : "committed",
    reason: `plan_finished:${status}`,
    now: Date.now(),
  });
  if (TERMINAL_GOALS.includes(goal.status)) {
    // 取消/结束后迟到的规划回执：清掉派发绑定即可，不能把目标改回 blocked。
    updateGoalFields(host, goal.id, { plan_turn_id: null, next_action_at: null });
    recordGoalEvent(host, goal.id, undefined, "plan.late_result_after_cancel", { turnId, status });
    return;
  }
  const toolEvents = asNumber(host.one<Row>("SELECT tool_events FROM turns WHERE id = ?", turnId)?.tool_events) + (options.toolEvents ?? 0);
  updateGoalFields(host, goal.id, { plan_turn_id: null, next_action_at: null });
  const invalid = (reason: string) => {
    updateGoalFields(host, goal.id, {
      status: "blocked",
      current_step_id: goal.currentStepId ?? null,
      next_action_at: null,
      block_reason: reason,
      recommended_action: "replan",
      last_error: reason,
    });
    recordGoalEvent(host, goal.id, goal.currentStepId, "plan.invalid", { turnId, reason, toolEvents });
    publishGoal(host, goal.id);
  };
  if (status !== "completed") {
    invalid(`规划轮次未完成（${status}）：${error ?? "未知原因"}；请人工重规划`);
    return;
  }
  if (toolEvents > 0) {
    invalid("规划轮次出现工具调用，候选计划已作废；请人工重规划");
    return;
  }
  const message = assistantMessage(host, turnId);
  let parsed;
  try {
    parsed = parseCandidatePlan(message.text, goal.maxAttempts);
  } catch (planError) {
    invalid(`候选计划格式无效：${planError instanceof Error ? planError.message : String(planError)}`);
    return;
  }
  const maxSeq = goal.steps.reduce((max, step) => Math.max(max, step.seq), 0);
  if (maxSeq + parsed.steps.length > 20) {
    invalid("候选计划超过目标最多 20 个步骤的限制");
    return;
  }
  const defaultOwner = defaultGoalOwnerBotId(host, goal);
  const obligationCheck = reconcileReplanProbeObligations(goal.steps, parsed.steps, defaultOwner);
  if (!obligationCheck.ok) {
    invalid(obligationCheck.reason);
    return;
  }
  const ctxCheck = validateGoalExecutionContext(host, goal, parsed.steps);
  if (!ctxCheck.ok) {
    invalid(ctxCheck.reason);
    return;
  }
  const verifyFirstViolation = verifyFirstPlanViolation(host, goal, parsed.steps);
  if (verifyFirstViolation) {
    invalid(verifyFirstViolation);
    return;
  }
  const notes: string[] = [];
  if (obligationCheck.inheritedCount > 0) {
    notes.push(`已自动继承 ${obligationCheck.inheritedCount} 项未完成步骤的验收探针`);
  }
  const plan: GoalCandidatePlan = {
    id: crypto.randomUUID(),
    createdAt: Date.now(),
    reason: parsed.reason,
    steps: draftsToPlanSteps(parsed.steps),
    notes: notes.length ? notes : undefined,
  };
  updateGoalFields(host, goal.id, {
    status: "waiting_review",
    current_step_id: goal.currentStepId ?? null,
    next_action_at: null,
    candidate_plan_json: JSON.stringify(plan),
    block_reason: "已生成候选重规划方案，等待人工确认后应用",
    recommended_action: "review",
    last_error: error ?? null,
  });
  recordGoalEvent(host, goal.id, goal.currentStepId, "plan.candidate_created", { planId: plan.id, steps: plan.steps.length, notes });
  const latestGoal = goalById(host, goal.id);
  if (latestGoal?.boostMode && unresolvedRisksForGoal(host, goal.id).length === 0) {
    const applied = applyReplan(host, latestGoal, parsed.steps, latestGoal.version, "candidate", plan.id, false);
    if (applied.ok) return;
  }
  publishGoal(host, goal.id);
}

export function insertReplacementSteps(host: GoalHost, goal: GoalInfo, drafts: GoalStepDraft[]): void {
  const now = Date.now();
  const maxSeq = goal.steps.reduce((max, step) => Math.max(max, step.seq), 0);
  for (const step of goal.steps) {
    if (!["completed", "skipped", "cancelled"].includes(step.status)) {
      host.sql.exec(
        "UPDATE goal_steps SET status = 'skipped', ended_at = ?, updated_at = ? WHERE id = ?",
        now,
        now,
        step.id,
      );
    }
  }
  drafts.forEach((step, index) => {
    const seq = maxSeq + index + 1;
    const shifted = step.dependsOn.map((value) => value + maxSeq);
    host.sql.exec(
      `INSERT INTO goal_steps(id, goal_id, owner_bot_id, workspace, access_mode, resources_json, required_capabilities_json, seq, title, instruction, acceptance, checks_json, depends_on, status, attempt, max_attempts, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
      crypto.randomUUID(),
      goal.id,
      step.ownerBotId ?? goal.botId ?? null,
      step.workspace ?? null,
      step.accessMode === "write" ? "write" : "readonly",
      step.resources && step.resources.length > 0 ? JSON.stringify(step.resources) : null,
      step.requiredCapabilities && step.requiredCapabilities.length > 0 ? JSON.stringify(step.requiredCapabilities) : null,
      seq,
      step.title,
      step.instruction,
      step.acceptance,
      JSON.stringify(step.checks),
      JSON.stringify(shifted),
      step.maxAttempts,
      now,
    );
  });
  host.sql.exec(
    "UPDATE goal_verifications SET status = 'unverifiable', code = 'SUPERSEDED', message = '重规划已替换步骤，旧目标级验收请求失效', verified_at = ?, superseded = 1 WHERE goal_id = ? AND step_id IS NULL AND status = 'pending'",
    now,
    goal.id,
  );
  host.sql.exec(
    "UPDATE goal_verifications SET superseded = 1 WHERE goal_id = ? AND step_id IS NULL AND status IN ('fail','unverifiable','pass')",
    goal.id,
  );
}

export function applyReplan(
  host: GoalHost,
  goal: GoalInfo,
  drafts: GoalStepDraft[],
  expectedVersion: number,
  source: "manual" | "candidate",
  candidatePlanId?: string,
  confirmSideEffects = false,
): { ok: true } | { ok: false; status: number; code: string; reason: string } {
  const now = Date.now();
  const outcome = host.runTx((): { ok: true } | { ok: false; status: number; code: string; reason: string } => {
    const gRow = host.one<Row>(
      "SELECT version, status, replan_count, max_replans, total_attempts, max_total_attempts, candidate_plan_json FROM goals WHERE id = ?",
      goal.id,
    );
    if (!gRow) return { ok: false, status: 404, code: "GOAL_NOT_FOUND", reason: "目标不存在" };
    if (asNumber(gRow.version) !== expectedVersion) {
      return { ok: false, status: 409, code: "VERSION_CONFLICT", reason: "目标已被其他操作更新，请刷新后重试" };
    }
    if (TERMINAL_GOALS.includes(asString(gRow.status) as GoalStatus)) {
      return { ok: false, status: 409, code: "TASK_FINISHED", reason: "目标已结束" };
    }
    if (["running", "waiting_approval", "waiting_verification", "planning"].includes(asString(gRow.status))
      || host.one<Row>("SELECT 1 AS hit FROM goal_steps WHERE goal_id = ? AND status IN ('running','waiting_approval','verifying') LIMIT 1", goal.id)) {
      return { ok: false, status: 409, code: "TASK_RUNNING", reason: "仍有步骤在执行或验收，不能重规划" };
    }
    if (asNumber(gRow.replan_count) >= asNumber(gRow.max_replans, 1)) {
      return { ok: false, status: 409, code: "BUDGET_EXHAUSTED", reason: "重规划预算已耗尽" };
    }
    if (asNumber(gRow.total_attempts) >= asNumber(gRow.max_total_attempts, 6)) {
      return { ok: false, status: 409, code: "BUDGET_EXHAUSTED", reason: "目标总执行尝试预算已耗尽" };
    }
    if (source === "candidate" && !gRow.candidate_plan_json) {
      return { ok: false, status: 409, code: "NO_CANDIDATE_PLAN", reason: "当前没有候选重规划方案" };
    }
    const currentRisks = unresolvedRisksForGoal(host, goal.id);
    if (currentRisks.length > 0) {
      if (!confirmSideEffects) {
        return { ok: false, status: 409, code: "SIDE_EFFECTS_CONFIRMATION_REQUIRED", reason: "存在未确认的潜在副作用风险" };
      }
      host.sql.exec(
        "UPDATE goal_attempt_risks SET confirmed_revision = revision, confirmed_at = ?, updated_at = ? WHERE goal_id = ? AND revision > confirmed_revision",
        now, now, goal.id,
      );
      reconcileHeldGoalBudgetInTx(host.sql, goal.id, "committed", `${source}_side_effects_confirmed`, now);
      recordGoalEvent(host, goal.id, undefined, "side_effects.confirmed", {
        action: source === "candidate" ? "plan_approve" : "replan",
        expectedVersion,
        risks: currentRisks.map((r) => ({ stepId: r.stepId, attempt: r.attempt, revision: r.revision, reasons: r.reasons })),
      });
    }
    const updated = host.sql.exec(
      `UPDATE goals SET status = 'waiting_retry', current_step_id = NULL, next_action_at = ?,
         candidate_plan_json = NULL, replan_count = replan_count + 1, block_reason = NULL,
         recommended_action = NULL, last_error = NULL,
         review_decision = NULL, reviewed_at = NULL, reviewed_evidence_digest = NULL,
         updated_at = ?, version = version + 1 WHERE id = ? AND version = ?`,
      now, now, goal.id, expectedVersion,
    );
    if (updated.rowsWritten === 0) {
      return { ok: false, status: 409, code: "VERSION_CONFLICT", reason: "目标已被其他操作更新，请刷新后重试" };
    }
    const freshGoal = goalById(host, goal.id) ?? goal;
    insertReplacementSteps(host, freshGoal, drafts);
    if (source === "candidate" && candidatePlanId) {
      recordGoalEvent(host, goal.id, undefined, "plan.approved", { planId: candidatePlanId, steps: drafts.length });
    }
    recordGoalEvent(host, goal.id, undefined, "goal.replanned", {
      added: drafts.length,
      source,
      confirmedRisks: currentRisks.length,
      ...(candidatePlanId ? { planId: candidatePlanId } : {}),
    });
    return { ok: true };
  });
  if (!outcome.ok) return outcome;
  publishGoal(host, goal.id);
  void host.dispatchGoal(goal.id);
  return { ok: true };
}

export function planDecision(host: GoalHost, goalId: string, body: unknown): Response {
  const record = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const expectedVersion = record.expectedVersion;
  if (typeof expectedVersion !== "number" || !Number.isInteger(expectedVersion) || expectedVersion < 0) {
    return goalError(400, "CLIENT_OUTDATED", "页面版本过旧，请刷新后重试");
  }
  const goal = goalById(host, goalId);
  if (!goal) return goalError(404, "GOAL_NOT_FOUND", "目标不存在");
  if (goal.version !== expectedVersion) {
    return goalError(409, "VERSION_CONFLICT", "目标已被其他操作更新，请刷新后重试", { currentVersion: goal.version, goal });
  }
  if (TERMINAL_GOALS.includes(goal.status)) return goalError(409, "TASK_FINISHED", "目标已结束", { goal });
  if (goal.steps.some((step) => ["running", "waiting_approval", "verifying"].includes(step.status))) {
    return goalError(409, "TASK_RUNNING", "仍有步骤在执行或验收，请先停止当前步骤", { goal });
  }
  const decision = asString(record.decision);
  if (decision === "generate") {
    if (goal.candidatePlan) return goalError(409, "CANDIDATE_PLAN_EXISTS", "当前已有待处理的候选重规划方案", { goal });
    if (goal.status !== "blocked" && goal.status !== "result_unknown") {
      return goalError(409, "TASK_STATE_CONFLICT", "仅阻塞或结果未知状态可请求生成候选重规划", { goal });
    }
    const unavailable = plannerUnavailableReason(host, goal);
    if (unavailable) return goalError(409, "PLANNER_UNAVAILABLE", unavailable, { goal });
    const targetStep = (goal.currentStepId ? goalStepById(host, goal.currentStepId) : undefined)
      ?? goal.steps.find((s) => ["result_unknown", "failed", "blocked"].includes(s.status))
      ?? goal.steps[0];
    if (!targetStep) return goalError(409, "STEP_NOT_FOUND", "目标没有可规划的步骤", { goal });
    const reason = asString(record.reason, goal.lastError ?? goal.blockReason ?? "请求受控重规划").slice(0, 1500);
    const fc: FailureClass = targetStep.status === "result_unknown" ? "unknown" : (targetStep.failureClass ?? "unknown");
    startPlannerTurn(host, goal, targetStep, reason, fc);
    return jsonResponse({ goal: goalById(host, goalId) });
  }
  if (!goal.candidatePlan) return goalError(409, "NO_CANDIDATE_PLAN", "当前没有候选重规划方案", { goal });
  if (goal.status !== "waiting_review") return goalError(409, "TASK_STATE_CONFLICT", "目标不在等待候选方案的状态", { goal });
  if (decision === "reject") {
    const note = asString(record.note, "用户拒绝了候选重规划方案");
    const candidatePlanId = goal.candidatePlan.id;
    const now = Date.now();
    const committed = host.runTx(() => {
      const rejected = host.sql.exec(
        `UPDATE goals SET status = 'blocked', next_action_at = NULL, candidate_plan_json = NULL,
           review_decision = NULL, reviewed_at = NULL, reviewed_evidence_digest = NULL,
           block_reason = ?, recommended_action = 'replan', last_error = ?, updated_at = ?, version = version + 1
         WHERE id = ? AND version = ? AND candidate_plan_json IS NOT NULL`,
        note, note, now, goal.id, expectedVersion,
      );
      if (rejected.rowsWritten === 0) return false;
      recordGoalEvent(host, goal.id, undefined, "plan.rejected", { planId: candidatePlanId });
      return true;
    });
    if (!committed) {
      const current = goalById(host, goalId);
      return goalError(409, "VERSION_CONFLICT", "目标已被其他操作更新，请刷新后重试", { currentVersion: current?.version, goal: current });
    }
    publishGoal(host, goal.id);
    return jsonResponse({ goal: goalById(host, goal.id) });
  }
  if (decision !== "approve") return goalError(400, "INVALID_DECISION", "请提交 approve、reject 或 generate");
  if (goal.replanCount >= goal.maxReplans) {
    return goalError(409, "BUDGET_EXHAUSTED", `重规划预算已耗尽（${goal.replanCount}/${goal.maxReplans}）`, { goal });
  }
  if (goal.totalAttempts >= goal.maxTotalAttempts) {
    return goalError(409, "BUDGET_EXHAUSTED", `目标总执行尝试预算已耗尽（${goal.totalAttempts}/${goal.maxTotalAttempts}）`, { goal });
  }
  if (goal.budgetSummary?.remaining !== null && goal.budgetSummary?.remaining !== undefined && goal.budgetSummary.remaining <= 0) {
    return goalError(409, "BUDGET_EXHAUSTED", `目标模型轮次预算已耗尽（${goal.budgetSummary.used}/${goal.budgetSummary.maxModelTurns}）`, { goal });
  }
  let drafts: GoalStepDraft[];
  try {
    drafts = planStepsToDrafts(goal.candidatePlan.steps);
  } catch (error) {
    return goalError(409, "INVALID_STEPS", error instanceof Error ? error.message : String(error), { goal });
  }
  if (drafts.length === 0) {
    return goalError(409, "INVALID_STEPS", "候选计划缺少可执行步骤", { goal });
  }
  const maxSeq = goal.steps.reduce((max, step) => Math.max(max, step.seq), 0);
  if (maxSeq + drafts.length > 20) return goalError(409, "TOO_MANY_STEPS", "应用后目标步骤超过 20 个", { goal });
  const obligationCheck = reconcileReplanProbeObligations(goal.steps, drafts, defaultGoalOwnerBotId(host, goal));
  if (!obligationCheck.ok) {
    return goalError(409, obligationCheck.code, obligationCheck.reason, { goal });
  }
  const ctxCheck = validateGoalExecutionContext(host, goal, drafts);
  if (!ctxCheck.ok) {
    return goalError(409, ctxCheck.code, ctxCheck.reason, { goal });
  }
  const verifyFirst = verifyFirstPlanViolation(host, goal, drafts);
  if (verifyFirst) {
    return goalError(409, "VERIFY_FIRST_REQUIRED", verifyFirst, { goal });
  }
  const risks = unresolvedRisksForGoal(host, goal.id);
  if (risks.length > 0 && record.confirmSideEffects !== true) {
    return goalError(
      409,
      "SIDE_EFFECTS_CONFIRMATION_REQUIRED",
      "存在未确认的潜在副作用风险，确认知悉可能重复外部操作后才能批准重规划",
      { currentVersion: goal.version, goal, risks },
    );
  }
  const applied = applyReplan(host, goal, drafts, expectedVersion, "candidate", goal.candidatePlan.id, record.confirmSideEffects === true);
  if (!applied.ok) {
    const current = goalById(host, goalId);
    return goalError(applied.status, applied.code, applied.reason, {
      ...(current ? { currentVersion: current.version, goal: current } : {}),
      ...(applied.code === "SIDE_EFFECTS_CONFIRMATION_REQUIRED" && current?.unresolvedRisks ? { risks: current.unresolvedRisks } : {}),
    });
  }
  return jsonResponse({ goal: goalById(host, goalId) });
}

export function retryGoal(host: GoalHost, goalId: string, body: unknown): Response {
  const record = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const expectedVersion = record.expectedVersion;
  if (typeof expectedVersion !== "number" || !Number.isInteger(expectedVersion) || expectedVersion < 0) {
    return goalError(400, "CLIENT_OUTDATED", "页面版本过旧，请刷新后重试");
  }
  const goal = goalById(host, goalId);
  if (!goal) return goalError(404, "GOAL_NOT_FOUND", "目标不存在");
  if (goal.version !== expectedVersion) {
    return goalError(409, "VERSION_CONFLICT", "目标已被其他操作更新，请刷新后重试", { currentVersion: goal.version, goal });
  }
  if (TERMINAL_GOALS.includes(goal.status)) return goalError(409, "TASK_FINISHED", "目标已结束", { goal });
  if (["running", "waiting_approval", "waiting_verification", "waiting_review", "planning"].includes(goal.status)
    || goal.steps.some((candidate) => ["running", "waiting_approval", "verifying"].includes(candidate.status))) {
    return goalError(409, "TASK_RUNNING", "目标正在执行、验收或等待审批，不能手动重试", { goal });
  }
  const explicitStepId = typeof record.stepId === "string" && record.stepId.trim() ? record.stepId.trim() : undefined;
  const retryableStatuses: GoalStepStatus[] = ["failed", "blocked", "result_unknown", "cancelled", "artifact_verification_failed"];
  const stepId = explicitStepId ?? goal.currentStepId ?? goal.steps.find((item) => retryableStatuses.includes(item.status))?.id;
  const step = stepId ? goalStepById(host, stepId) : undefined;
  if (!step || step.goalId !== goal.id) return goalError(404, "STEP_NOT_FOUND", "找不到可重试的步骤", { goal });
  if (!retryableStatuses.includes(step.status)) {
    return goalError(409, "TASK_STATE_CONFLICT", `步骤当前状态（${step.status}）不允许重试`, { goal });
  }
  if (step.attempt >= step.maxAttempts) {
    return goalError(409, "BUDGET_EXHAUSTED", "该步骤重试预算已用尽，请重新规划", { goal });
  }
  if (goal.totalAttempts >= goal.maxTotalAttempts) {
    return goalError(409, "BUDGET_EXHAUSTED", `目标总执行尝试预算已耗尽（${goal.totalAttempts}/${goal.maxTotalAttempts}）`, { goal });
  }
  const ctxCheck = validateGoalExecutionContext(host, goal, [step]);
  if (!ctxCheck.ok) return goalError(ctxCheck.status, ctxCheck.code, ctxCheck.reason, { goal });
  const risks = unresolvedRisksForGoal(host, goal.id);
  if (risks.length > 0 && record.confirmSideEffects !== true) {
    return goalError(
      409,
      "SIDE_EFFECTS_CONFIRMATION_REQUIRED",
      "存在未确认的潜在副作用风险，确认知悉可能重复外部操作后才能继续重试",
      { currentVersion: goal.version, goal, risks },
    );
  }
  const confirmRequested = record.confirmSideEffects === true;
  const now = Date.now();
  const txOutcome = host.runTx((): { ok: true } | { ok: false; status: number; code: string; reason: string } => {
    const gRow = host.one<Row>("SELECT version, status, total_attempts, max_total_attempts FROM goals WHERE id = ?", goal.id);
    if (!gRow) return { ok: false, status: 404, code: "GOAL_NOT_FOUND", reason: "目标不存在" };
    if (asNumber(gRow.version) !== expectedVersion) {
      return { ok: false, status: 409, code: "VERSION_CONFLICT", reason: "目标已被其他操作更新，请刷新后重试" };
    }
    if (TERMINAL_GOALS.includes(asString(gRow.status) as GoalStatus)) {
      return { ok: false, status: 409, code: "TASK_FINISHED", reason: "目标已结束" };
    }
    if (["running", "waiting_approval", "waiting_verification", "waiting_review", "planning"].includes(asString(gRow.status))
      || host.one<Row>("SELECT 1 AS hit FROM goal_steps WHERE goal_id = ? AND status IN ('running','waiting_approval','verifying') LIMIT 1", goal.id)) {
      return { ok: false, status: 409, code: "TASK_RUNNING", reason: "目标正在执行、验收或等待审批，不能手动重试" };
    }
    if (asNumber(gRow.total_attempts) >= asNumber(gRow.max_total_attempts, 6)) {
      return { ok: false, status: 409, code: "BUDGET_EXHAUSTED", reason: "目标总执行尝试预算已耗尽" };
    }
    const sRow = host.one<Row>("SELECT status, attempt, max_attempts FROM goal_steps WHERE id = ?", step.id);
    if (!sRow || !retryableStatuses.includes(asString(sRow.status) as GoalStepStatus)) {
      return { ok: false, status: 409, code: "TASK_STATE_CONFLICT", reason: "步骤状态已变化，无法重试" };
    }
    if (asNumber(sRow.attempt) >= asNumber(sRow.max_attempts, 2)) {
      return { ok: false, status: 409, code: "BUDGET_EXHAUSTED", reason: "该步骤重试预算已用尽，请重新规划" };
    }
    const currentRisks = unresolvedRisksForGoal(host, goal.id);
    if (currentRisks.length > 0) {
      if (!confirmRequested) {
        return { ok: false, status: 409, code: "SIDE_EFFECTS_CONFIRMATION_REQUIRED", reason: "存在未确认的潜在副作用风险" };
      }
      host.sql.exec(
        "UPDATE goal_attempt_risks SET confirmed_revision = revision, confirmed_at = ?, updated_at = ? WHERE goal_id = ? AND revision > confirmed_revision",
        now, now, goal.id,
      );
      reconcileHeldGoalBudgetInTx(host.sql, goal.id, "committed", "retry_side_effects_confirmed", now);
      recordGoalEvent(host, goal.id, undefined, "side_effects.confirmed", {
        action: "retry",
        expectedVersion,
        risks: currentRisks.map((r) => ({ stepId: r.stepId, attempt: r.attempt, revision: r.revision, reasons: r.reasons })),
      });
    }
    host.sql.exec(
      `UPDATE goal_steps SET status = 'pending', error = NULL, failure_class = NULL, turn_id = NULL, writeback_state = NULL,
         reviewed_attempt = NULL, review_decision = NULL, reviewed_at = NULL, reviewed_specs_digest = NULL,
         ended_at = NULL, started_at = NULL, updated_at = ? WHERE id = ?`,
      now, step.id,
    );
    const updated = host.sql.exec(
      `UPDATE goals SET status = 'waiting_retry', current_step_id = ?, next_action_at = ?, block_reason = NULL,
         recommended_action = NULL, last_error = NULL, review_decision = NULL, reviewed_at = NULL, reviewed_evidence_digest = NULL,
         updated_at = ?, version = version + 1 WHERE id = ? AND version = ?`,
      step.id, now, now, goal.id, expectedVersion,
    );
    if (updated.rowsWritten === 0) {
      return { ok: false, status: 409, code: "VERSION_CONFLICT", reason: "目标已被其他操作更新，请刷新后重试" };
    }
    recordGoalEvent(host, goal.id, step.id, "step.manual_retry", { attempt: step.attempt, confirmedRisks: currentRisks.length });
    return { ok: true };
  });
  if (!txOutcome.ok) {
    const current = goalById(host, goalId);
    return goalError(txOutcome.status, txOutcome.code, txOutcome.reason, {
      ...(current ? { currentVersion: current.version, goal: current } : {}),
      ...(txOutcome.code === "SIDE_EFFECTS_CONFIRMATION_REQUIRED" && current?.unresolvedRisks ? { risks: current.unresolvedRisks } : {}),
    });
  }
  publishGoal(host, goal.id);
  void host.dispatchGoal(goal.id);
  return jsonResponse({ goal: goalById(host, goal.id) });
}

export function replanGoal(host: GoalHost, goalId: string, body: unknown): Response {
  const record = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const expectedVersion = record.expectedVersion;
  if (typeof expectedVersion !== "number" || !Number.isInteger(expectedVersion) || expectedVersion < 0) {
    return goalError(400, "CLIENT_OUTDATED", "页面版本过旧，请刷新后重试");
  }
  const goal = goalById(host, goalId);
  if (!goal) return goalError(404, "GOAL_NOT_FOUND", "目标不存在");
  if (goal.version !== expectedVersion) {
    return goalError(409, "VERSION_CONFLICT", "目标已被其他操作更新，请刷新后重试", { currentVersion: goal.version, goal });
  }
  if (TERMINAL_GOALS.includes(goal.status)) return goalError(409, "TASK_FINISHED", "目标已结束", { goal });
  if (["running", "waiting_approval", "waiting_verification", "planning"].includes(goal.status)
    || goal.steps.some((step) => ["running", "waiting_approval", "verifying"].includes(step.status))) {
    return goalError(409, "TASK_RUNNING", "目标正在执行或验收，不能重规划；请先停止当前步骤", { goal });
  }
  if (goal.replanCount >= goal.maxReplans) {
    return goalError(409, "BUDGET_EXHAUSTED", `重规划预算已耗尽（${goal.replanCount}/${goal.maxReplans}）`, { goal });
  }
  if (goal.totalAttempts >= goal.maxTotalAttempts) {
    return goalError(409, "BUDGET_EXHAUSTED", `目标总执行尝试预算已耗尽（${goal.totalAttempts}/${goal.maxTotalAttempts}）`, { goal });
  }
  let drafts: GoalStepDraft[];
  try { drafts = parseSteps(record.steps, goal.maxAttempts); } catch (error) {
    return goalError(400, "INVALID_STEPS", error instanceof Error ? error.message : String(error));
  }
  if (drafts.length === 0) return goalError(400, "INVALID_STEPS", "请提供至少一个新的执行步骤");
  const maxSeq = goal.steps.reduce((max, step) => Math.max(max, step.seq), 0);
  if (maxSeq + drafts.length > 20) return goalError(400, "TOO_MANY_STEPS", "目标最多支持20个步骤");
  const obligationCheck = reconcileReplanProbeObligations(goal.steps, drafts, defaultGoalOwnerBotId(host, goal));
  if (!obligationCheck.ok) {
    return goalError(400, obligationCheck.code, obligationCheck.reason, { goal });
  }
  const ctxCheck = validateGoalExecutionContext(host, goal, drafts);
  if (!ctxCheck.ok) return goalError(ctxCheck.status, ctxCheck.code, ctxCheck.reason, { goal });
  const risks = unresolvedRisksForGoal(host, goal.id);
  if (risks.length > 0 && record.confirmSideEffects !== true) {
    return goalError(
      409,
      "SIDE_EFFECTS_CONFIRMATION_REQUIRED",
      "存在未确认的潜在副作用风险，确认知悉可能重复外部操作后才能重新规划",
      { currentVersion: goal.version, goal, risks },
    );
  }
  const applied = applyReplan(host, goal, drafts, expectedVersion, "manual", undefined, record.confirmSideEffects === true);
  if (!applied.ok) {
    const current = goalById(host, goalId);
    return goalError(applied.status, applied.code, applied.reason, {
      ...(current ? { currentVersion: current.version, goal: current } : {}),
      ...(applied.code === "SIDE_EFFECTS_CONFIRMATION_REQUIRED" && current?.unresolvedRisks ? { risks: current.unresolvedRisks } : {}),
    });
  }
  return jsonResponse({ goal: goalById(host, goalId) });
}

export function cancelGoal(host: GoalHost, goalId: string): Response {
  const goal = goalById(host, goalId);
  if (!goal) return jsonResponse({ error: "目标不存在" }, 404);
  if (TERMINAL_GOALS.includes(goal.status)) return jsonResponse({ goal });
  const now = Date.now();
  updateGoalFields(host, goal.id, {
    status: "cancelled",
    current_step_id: null,
    next_action_at: null,
    block_reason: null,
    recommended_action: null,
    completed_at: now,
  });
  // 目标会话只承载规划轮；取消时尽力停止，终态保护由 onPlanTurnFinished 负责。
  const thread = host.thread(goal.threadId);
  if (thread?.activeTurnId) {
    const turn = host.turn(thread.activeTurnId);
    if (turn?.goalId === goal.id && ACTIVE_TURNS.includes(turn.status)) {
      host.sendToDaemon({ type: "turn.cancel", turnId: turn.id });
      host.finishTurn(turn.id, "cancelled", "用户取消目标", undefined, { failureClass: "none" });
    }
  }
  for (const step of goal.steps) {
    if (["completed", "skipped", "cancelled"].includes(step.status)) continue;
    const stepTurn = step.turnId ? host.turn(step.turnId) : undefined;
    if (stepTurn && ACTIVE_TURNS.includes(stepTurn.status) && ["running", "waiting_approval"].includes(step.status)) {
      // 正在运行的步骤：记录取消意图、请求取消并等待回执；不能假装已经停止。
      const generationRow = host.one<Row>("SELECT daemon_generation FROM turns WHERE id = ?", stepTurn.id);
      const sent = host.sendToDaemon(
        { type: "turn.cancel", turnId: stepTurn.id },
        generationRow?.daemon_generation === null || generationRow?.daemon_generation === undefined
          ? undefined
          : asNumber(generationRow.daemon_generation),
      );
      recordGoalEvent(host, goal.id, step.id, "step.cancel_requested", { turnId: stepTurn.id, sent });
      continue;
    }
    updateStepFields(host, step.id, { status: "cancelled", ended_at: now });
  }
  host.sql.exec(
    "UPDATE goal_verifications SET status = 'unverifiable', code = 'GOAL_CANCELLED', verified_at = ? WHERE goal_id = ? AND status = 'pending'",
    now, goal.id,
  );
  recordGoalEvent(host, goal.id, undefined, "goal.cancelled");
  publishGoal(host, goal.id);
  return jsonResponse({ goal: goalById(host, goal.id) });
}

export async function draftGoalWithAi(host: GoalHost, prompt: string, threadId?: string): Promise<Response> {
  const thread = threadId ? host.thread(threadId) : undefined;
  const heuristic = parseGoalDraftFromPrompt(prompt);
  const daemon = host.onlineDaemonRows().find((row) => asString(row.daemon_id) === host.primaryDaemonId())
    ?? host.onlineDaemonRows()[0];
  const daemonId = daemon ? asString(daemon.daemon_id) : "";
  const connectionEpoch = daemon ? asNumber(daemon.connection_epoch) : 0;
  if (!daemonId || !connectionEpoch) {
    return jsonResponse({ draft: heuristic, source: "heuristic", fallbackReason: "本地执行端离线，已使用规则拆解草案" });
  }
  const requestId = crypto.randomUUID();
  const sent = host.sendToDaemon(
    {
      type: "goal.draft.request",
      requestId,
      prompt,
      ...(thread?.cwd ? { cwd: thread.cwd } : {}),
      ...(thread?.model ? { model: thread.model } : {}),
    },
    { daemonId, connectionEpoch },
  );
  if (!sent) {
    return jsonResponse({ draft: heuristic, source: "heuristic", fallbackReason: "未能联系执行端模型，已使用规则拆解草案" });
  }
  const reply = await new Promise<{ ok: boolean; source: "llm" | "heuristic"; draft?: GoalDraftResponse; error?: string }>((resolve) => {
    const timer = setTimeout(() => {
      host.goalDraftWaits.delete(requestId);
      resolve({ ok: false, source: "heuristic", error: "AI 拆解超时（18 秒），已回退规则拆解" });
    }, 18_000);
    host.goalDraftWaits.set(requestId, { resolve, timer });
  });
  host.goalDraftWaits.delete(requestId);
  if (reply.ok && reply.draft) {
    return jsonResponse({ draft: reply.draft, source: "llm" });
  }
  return jsonResponse({
    draft: heuristic,
    source: "heuristic",
    ...(reply.error ? { fallbackReason: reply.error } : {}),
  });
}
