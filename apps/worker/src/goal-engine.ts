import { probeSpecsDigest } from "../../../packages/protocol/src/index.ts";
import type {
  FailureClass,
  GoalAttemptRiskInfo,
  GoalInfo,
  GoalProbeSpec,
  GoalStatus,
  GoalStepInfo,
  GoalStepStatus,
  GoalVerificationInfo,
  JsonObject,
  MessageInfo,
  ResultReceiptStatus,
  TurnInfo,
} from "../../../packages/protocol/src/index.ts";
import { asNumber, asString, jsonResponse, TERMINAL_GOALS, type FinishTurnOptions, type Row } from "./do-utils.ts";
import { settleGoalBudgetTurn } from "./goal-budget.ts";
import { classifyDaemonFailure, goalEvidenceDigest, normalizeChecks, stepChecksDigest, verifyStepResult } from "./goals.ts";

function settleStepBudget(
  ctx: Pick<GoalEngineContext, "sql" | "runTx">,
  goalId: string,
  turnId: string,
  attempt: number | undefined,
  nextState: "committed" | "released" | "held",
  reason: string,
): void {
  settleGoalBudgetTurn(
    { sql: ctx.sql, runTx: ctx.runTx },
    { goalId, turnId, attempt, kind: "step", nextState, reason, now: Date.now() },
  );
}

export interface GoalEngineContext {
  sql: SqlStorage;
  one(query: string, ...bindings: unknown[]): Row | undefined;
  runTx<T>(fn: () => T): T;
  turn(id: string): TurnInfo | undefined;
  goal(id: string): GoalInfo | undefined;
  goalStep(id: string): GoalStepInfo | undefined;
  onPlanTurnFinished(turnId: string, status: "completed" | "failed" | "cancelled", error: string | undefined, options: FinishTurnOptions): void;
  collectTurnRiskEvidence(turnId: string, extra?: { failureClass?: FailureClass; toolEvents?: number; step?: Pick<GoalStepInfo, "id" | "checkpoint"> }): { reasons: string[]; evidenceKeys: string[] };
  recordAttemptRisk(goalId: string, stepId: string, attempt: number, turnId: string | undefined, reasons: string[], options?: { evidenceKeys?: string[]; bumpGoalVersion?: boolean }): boolean;
  turnEndEvidenceKey(turnId: string, status: string, options?: { failureClass?: FailureClass; promptSubmitted?: boolean; producedOutput?: boolean; toolEvents?: number }): string;
  markGoalBlocked(goal: GoalInfo, step: GoalStepInfo, reason: string, action: "retry" | "replan" | "review" | "cancel"): void;
  updateGoalFields(goalId: string, fields: Record<string, string | number | null>): void;
  updateStepFields(stepId: string, fields: Record<string, string | number | null>): void;
  haltSiblings(goal: GoalInfo, reason: string, keepStepId?: string): void;
  publishGoal(goalId: string): void;
  recordGoalEvent(goalId: string, stepId: string | undefined, kind: string, detail?: unknown): void;
  assistantMessage(turnId: string): MessageInfo;
  checkpointFor(message: MessageInfo, status: string, extra?: JsonObject): JsonObject;
  persistStepReceipt(goal: GoalInfo, step: GoalStepInfo, turnId: string, status: ResultReceiptStatus, message: MessageInfo, checkpoint: JsonObject): { ok: true } | { ok: false; code: string; reason: string };
  handleGoalFailure(goal: GoalInfo, step: GoalStepInfo, failureClass: FailureClass, error: string, hasSideEffectsHint?: boolean): void;
  beginProbeVerification(goal: GoalInfo, step: GoalStepInfo | undefined, turnId: string | undefined, attempt: number, rawSpecs: GoalProbeSpec[], scope: "step" | "goal"): void;
  reconcileGoalReviewOrDispatch(goalId: string, preferredReviewStepId?: string): void;
  goalError(status: number, code: string, error: string, extra?: Record<string, unknown>): Response;
  unresolvedRisksForGoal(goalId: string): GoalAttemptRiskInfo[];
  latestVerification(goalId: string, stepId: string | undefined, attempt?: number): GoalVerificationInfo | undefined;
  hasWriteDescendant(goal: GoalInfo, step: GoalStepInfo): boolean;
  hasTurnToolEvidence(turnId: string, step?: Pick<GoalStepInfo, "checkpoint">, extraToolEvents?: number): boolean;
  validateStepCompletionEvidence(goal: GoalInfo): { ok: true } | { ok: false; code: string; reason: string; recommendedAction: "retry" | "replan" | "review" };
  goalNonManualVerification(goal: GoalInfo): { ok: true } | { ok: false; reason: string };
  finalizeGoal(goalId: string): void;
}

function handleMissingAttemptAttribution(
  ctx: GoalEngineContext,
  goal: GoalInfo,
  step: GoalStepInfo,
  turnId: string,
  status: "completed" | "failed" | "cancelled",
  options: FinishTurnOptions,
): void {
  const turnEvidence = ctx.collectTurnRiskEvidence(turnId, { failureClass: options.failureClass, toolEvents: options.toolEvents });
  const attempt = Math.max(1, step.attempt);
  ctx.recordAttemptRisk(goal.id, step.id, attempt, turnId, ["turn_attempt_missing", ...turnEvidence.reasons], {
    evidenceKeys: [`turn_attempt_missing:${turnId}`, ctx.turnEndEvidenceKey(turnId, status, options), ...turnEvidence.evidenceKeys],
    bumpGoalVersion: false,
  });
  if (!TERMINAL_GOALS.includes(goal.status)) {
    if (step.turnId === turnId && ["running", "waiting_approval"].includes(step.status)) {
      ctx.markGoalBlocked(goal, step, "执行轮次缺少可信 attempt 归属，结果不可采信，需人工核查", "review");
    } else {
      ctx.updateGoalFields(goal.id, {
        status: "blocked", next_action_at: null, recommended_action: "review",
        block_reason: "执行轮次缺少可信 attempt 归属，结果不可采信，需人工核查",
      });
      ctx.haltSiblings(goal, "执行轮次缺少可信 attempt 归属", undefined);
      ctx.publishGoal(goal.id);
    }
  }
  settleStepBudget(ctx, goal.id, turnId, undefined, "held", "attempt_attribution_missing");
  ctx.recordGoalEvent(goal.id, step.id, "step.attempt_attribution_missing", { turnId, status });
}

function handleLateGoalTurnResult(
  ctx: GoalEngineContext,
  goal: GoalInfo,
  step: GoalStepInfo,
  turnId: string,
  turnAttempt: number,
  status: "completed" | "failed" | "cancelled",
  error: string | undefined,
  options: FinishTurnOptions,
): void {
  const turnEvidence = ctx.collectTurnRiskEvidence(turnId, { failureClass: options.failureClass, toolEvents: options.toolEvents });
  const lateRisks = new Set<string>(turnEvidence.reasons);
  if (status === "failed") {
    if (options.failureClass === "after_accept") lateRisks.add("late_failure_after_accept");
    else if (options.failureClass === "unknown" || !options.failureClass) lateRisks.add("late_failure_unknown");
    else if (options.failureClass === "before_accept" && !(options.promptSubmitted === false && options.producedOutput === false && turnEvidence.reasons.length === 0)) {
      lateRisks.add("late_failure_uncertain");
    }
  } else if (status === "cancelled") {
    if (!(options.promptSubmitted === false && options.producedOutput === false && turnEvidence.reasons.length === 0)) {
      lateRisks.add("late_cancelled_uncertain");
    }
  } else if (status === "completed") {
    if (!TERMINAL_GOALS.includes(goal.status) && (turnEvidence.reasons.length > 0 || !(options.promptSubmitted === false && options.producedOutput === false))) {
      lateRisks.add("late_completion_unaccepted");
    }
  }
  if (step.turnId === turnId && turnAttempt === step.attempt && ["running", "waiting_approval"].includes(step.status)) {
    const lateStatus: GoalStepStatus = status === "cancelled"
      ? "cancelled"
      : options.failureClass === "unknown" || options.failureClass === "after_accept"
        ? "result_unknown"
        : "cancelled";
    ctx.updateStepFields(step.id, {
      status: lateStatus,
      error: status === "completed"
        ? (TERMINAL_GOALS.includes(goal.status) ? "目标已取消或结束，迟到的完成回执只留审计，不采纳" : "目标已停止派发，迟到的完成回执只留审计，不采纳")
        : error ?? (TERMINAL_GOALS.includes(goal.status) ? "目标已取消或结束" : "目标已停止派发"),
      ...(status === "completed" ? { failure_class: "none" as FailureClass } : {}),
      reviewed_attempt: null, review_decision: null, reviewed_at: null, reviewed_specs_digest: null,
      ended_at: Date.now(),
    });
  }
  if (!TERMINAL_GOALS.includes(goal.status) && lateRisks.size > 0) {
    const evidenceKeys = new Set<string>(turnEvidence.evidenceKeys);
    evidenceKeys.add(ctx.turnEndEvidenceKey(turnId, status, options));
    const recorded = ctx.recordAttemptRisk(goal.id, step.id, turnAttempt, turnId, [...lateRisks], {
      evidenceKeys: [...evidenceKeys],
    });
    if (recorded && ["running", "waiting_approval", "waiting_verification", "waiting_review", "waiting_retry", "waiting_daemon"].includes(goal.status)) {
      const reason = "历史或已取消轮次收到迟到副作用风险证据，已拦截后续派发，需人工确认";
      ctx.updateGoalFields(goal.id, { status: "blocked", next_action_at: null, recommended_action: "retry", block_reason: reason });
      ctx.haltSiblings(goal, reason, undefined);
    }
  }
  const eventKind = TERMINAL_GOALS.includes(goal.status)
    ? (status === "completed" ? "step.late_completion_after_cancel" : "step.late_result_after_cancel")
    : (goal.status === "result_unknown" || goal.status === "blocked")
      ? "step.sibling_late_result_after_halt"
      : "step.late_attempt_result";
  const safeLatePreAccept = (
    (status === "failed" && options.failureClass === "before_accept")
    || status === "cancelled"
  ) && options.promptSubmitted === false && options.producedOutput === false && turnEvidence.reasons.length === 0;
  settleStepBudget(ctx, goal.id, turnId, turnAttempt, safeLatePreAccept ? "released" : "held", `late_${status}`);
  ctx.recordGoalEvent(goal.id, step.id, eventKind, {
    turnId, attempt: turnAttempt, status, failureClass: options.failureClass ?? null, risks: [...lateRisks],
  });
  if (!TERMINAL_GOALS.includes(goal.status)) ctx.publishGoal(goal.id);
}

function handleCompletedGoalTurn(
  ctx: GoalEngineContext,
  goal: GoalInfo,
  step: GoalStepInfo,
  turnId: string,
  turnAttempt: number,
  options: FinishTurnOptions,
  message: MessageInfo,
  checkpoint: JsonObject,
  turnEvidence: { reasons: string[]; evidenceKeys: string[] },
): void {
  const turnRisks = turnEvidence.reasons;
  const verification = verifyStepResult(step, message);
  if (!verification.ok && !verification.manual) {
    const fc = verification.failureClass ?? "verification_failed";
    const sideEffectRisks = step.accessMode === "write"
      ? turnRisks
      : turnRisks.filter((reason) => reason !== "tool_invoked");
    if (fc === "after_accept" || fc === "unknown" || sideEffectRisks.length > 0) {
      ctx.recordAttemptRisk(
        goal.id, step.id, turnAttempt, turnId,
        [...sideEffectRisks, ...(fc === "after_accept" ? ["failure_after_accept"] : fc === "unknown" ? ["failure_unknown"] : ["verification_failed_after_tool"])],
        {
          evidenceKeys: [`verify_failed:${step.id}:${turnAttempt}:${fc}`, ctx.turnEndEvidenceKey(turnId, "completed", options), ...turnEvidence.evidenceKeys],
          bumpGoalVersion: false,
        },
      );
    }
    ctx.updateStepFields(step.id, {
      result: message.text.slice(0, 4000),
      checkpoint_json: JSON.stringify(checkpoint),
      error: verification.reason ?? "步骤验收未通过",
      failure_class: fc,
      reviewed_attempt: null, review_decision: null, reviewed_at: null, reviewed_specs_digest: null,
      ended_at: Date.now(),
    });
    const refreshedGoal = ctx.goal(goal.id);
    const refreshedStep = ctx.goalStep(step.id);
    if (refreshedGoal && refreshedStep) {
      ctx.handleGoalFailure(refreshedGoal, refreshedStep, fc, verification.reason ?? "步骤验收未通过", sideEffectRisks.length > 0);
    }
    return;
  }
  ctx.updateStepFields(step.id, {
    result: verification.result ?? message.text.slice(0, 4000),
    checkpoint_json: JSON.stringify(checkpoint),
    failure_class: "none",
    error: null,
    reviewed_attempt: null, review_decision: null, reviewed_at: null, reviewed_specs_digest: null,
    ended_at: Date.now(),
  });
  if (step.checks.probes?.length) {
    ctx.recordGoalEvent(goal.id, step.id, "step.text_passed", { attempt: step.attempt, probes: step.checks.probes.length, manualPending: Boolean(step.checks.manual) });
    ctx.beginProbeVerification(goal, step, turnId, step.attempt, step.checks.probes, "step");
    return;
  }
  if (goal.boostMode && !step.checks.manual && step.accessMode !== "write" && ctx.unresolvedRisksForGoal(goal.id).length === 0) {
    ctx.updateStepFields(step.id, {
      status: "completed",
      result: verification.result ?? message.text.slice(0, 4000),
      checkpoint_json: JSON.stringify(checkpoint),
      failure_class: "none",
      error: null,
      reviewed_attempt: step.attempt,
      review_decision: "accepted",
      reviewed_at: Date.now(),
      ended_at: Date.now(),
    });
    ctx.recordGoalEvent(goal.id, step.id, "step.completed", {
      attempt: step.attempt,
      autoApprovedByBoost: true,
    });
    ctx.reconcileGoalReviewOrDispatch(goal.id, step.id);
    return;
  }
  ctx.updateStepFields(step.id, {
    status: "waiting_review",
    result: verification.result ?? message.text.slice(0, 4000),
    checkpoint_json: JSON.stringify(checkpoint),
    failure_class: "none",
    error: null,
    reviewed_attempt: null, review_decision: null, reviewed_at: null, reviewed_specs_digest: null,
    ended_at: Date.now(),
  });
  ctx.recordGoalEvent(goal.id, step.id, "step.review_requested", {
    attempt: step.attempt,
    manual: Boolean(step.checks.manual),
    reason: step.checks.manual ? "需要人工验收" : "无独立文件探针，等待人工验收",
  });
  ctx.reconcileGoalReviewOrDispatch(goal.id, step.id);
}

export function handleGoalTurnFinished(
  ctx: GoalEngineContext,
  turnId: string,
  status: "completed" | "failed" | "cancelled",
  error: string | undefined,
  options: FinishTurnOptions,
): void {
  const turn = ctx.turn(turnId);
  if (!turn?.goalId) return;
  if (!turn.stepId) {
    ctx.onPlanTurnFinished(turnId, status, error, options);
    return;
  }
  const goal = ctx.goal(turn.goalId);
  const step = ctx.goalStep(turn.stepId);
  if (!goal || !step) return;

  const turnAttempt = turn.attempt;
  if (typeof turnAttempt !== "number" || !Number.isInteger(turnAttempt) || turnAttempt < 1) {
    handleMissingAttemptAttribution(ctx, goal, step, turnId, status, options);
    return;
  }

  const isNormalActive = !TERMINAL_GOALS.includes(goal.status)
    && !["result_unknown", "blocked", "planning"].includes(goal.status)
    && step.turnId === turnId
    && turnAttempt === step.attempt
    && ["running", "waiting_approval"].includes(step.status);

  if (!isNormalActive) {
    handleLateGoalTurnResult(ctx, goal, step, turnId, turnAttempt, status, error, options);
    return;
  }

  const message = ctx.assistantMessage(turnId);
  const checkpoint = ctx.checkpointFor(message, status === "completed" ? "done" : status === "cancelled" ? "cancelled" : "failed", {
    turnId, attempt: step.attempt, at: Date.now(),
  });
  const receiptStatus: ResultReceiptStatus = status === "completed"
    ? "completed"
    : status === "cancelled" ? "cancelled" : options.failureClass === "unknown" ? "result_unknown" : "failed";
  const receipt = ctx.persistStepReceipt(goal, step, turnId, receiptStatus, message, checkpoint);
  const turnEvidence = ctx.collectTurnRiskEvidence(turnId, { failureClass: options.failureClass, toolEvents: options.toolEvents });
  const turnRisks = turnEvidence.reasons;
  if (!receipt.ok && status === "completed") {
    settleStepBudget(ctx, goal.id, turnId, turnAttempt, "held", "receipt_invalid");
    ctx.recordGoalEvent(goal.id, step.id, "step.receipt_invalid", { code: receipt.code });
    const reason = `结果回执无法持久化（${receipt.code}）：${receipt.reason}`;
    ctx.recordAttemptRisk(goal.id, step.id, turnAttempt, turnId, ["receipt_invalid", ...turnRisks], {
      evidenceKeys: [`receipt_invalid:${turnId}`, ctx.turnEndEvidenceKey(turnId, status, options), ...turnEvidence.evidenceKeys],
      bumpGoalVersion: false,
    });
    ctx.updateStepFields(step.id, {
      status: "result_unknown", error: reason, failure_class: "unknown",
      reviewed_attempt: null, review_decision: null, reviewed_at: null, reviewed_specs_digest: null, ended_at: Date.now(),
    });
    ctx.updateGoalFields(goal.id, {
      status: "result_unknown", current_step_id: step.id, next_action_at: null,
      block_reason: reason, recommended_action: "replan", last_error: reason,
    });
    ctx.publishGoal(goal.id);
    return;
  }
  if (!receipt.ok) {
    ctx.recordGoalEvent(goal.id, step.id, "step.receipt_invalid", { code: receipt.code });
  }
  ctx.updateGoalFields(goal.id, { checkpoint_json: JSON.stringify(checkpoint) });

  if (status === "completed") {
    settleStepBudget(ctx, goal.id, turnId, turnAttempt, "committed", "step_completed");
    handleCompletedGoalTurn(ctx, goal, step, turnId, turnAttempt, options, message, checkpoint, turnEvidence);
    return;
  }
  if (status === "cancelled") {
    const safePreAccept = options.promptSubmitted === false && options.producedOutput === false && turnRisks.length === 0;
    settleStepBudget(ctx, goal.id, turnId, turnAttempt, safePreAccept ? "released" : "held", "step_cancelled");
    if (!safePreAccept) {
      ctx.recordAttemptRisk(goal.id, step.id, turnAttempt, turnId, [...turnRisks, "cancelled_uncertain"], {
        evidenceKeys: [ctx.turnEndEvidenceKey(turnId, status, options), ...turnEvidence.evidenceKeys],
        bumpGoalVersion: false,
      });
    }
    ctx.updateStepFields(step.id, {
      status: "cancelled", checkpoint_json: JSON.stringify(checkpoint),
      error: error ?? "用户停止了当前尝试", failure_class: safePreAccept ? "before_accept" : "unknown",
      reviewed_attempt: null, review_decision: null, reviewed_at: null, reviewed_specs_digest: null, ended_at: Date.now(),
    });
    const current = ctx.goal(goal.id);
    if (current?.status !== "cancelled") {
      ctx.updateGoalFields(goal.id, {
        status: "blocked", current_step_id: step.id, next_action_at: null,
        block_reason: "用户停止了当前尝试，可重试或取消目标", recommended_action: "retry", last_error: error ?? "用户停止",
      });
      ctx.recordGoalEvent(goal.id, step.id, "step.cancelled", { safePreAccept });
      ctx.publishGoal(goal.id);
    }
    return;
  }

  const failureClass = options.failureClass ?? classifyDaemonFailure(options.promptSubmitted, options.producedOutput);
  const safePreAccept = failureClass === "before_accept" && options.promptSubmitted === false && options.producedOutput === false && turnRisks.length === 0;
  settleStepBudget(
    ctx,
    goal.id,
    turnId,
    turnAttempt,
    safePreAccept ? "released" : failureClass === "unknown" ? "held" : "committed",
    `step_failed:${failureClass}`,
  );
  if (!safePreAccept) {
    const reasons = [...turnRisks];
    if (failureClass === "after_accept") reasons.push("failure_after_accept");
    else if (failureClass === "unknown") reasons.push("failure_unknown");
    else if (reasons.length === 0) reasons.push("failure_uncertain");
    ctx.recordAttemptRisk(goal.id, step.id, turnAttempt, turnId, reasons, {
      evidenceKeys: [ctx.turnEndEvidenceKey(turnId, status, options), ...turnEvidence.evidenceKeys],
      bumpGoalVersion: false,
    });
  }
  ctx.updateStepFields(step.id, {
    error: error ?? "任务执行失败", checkpoint_json: JSON.stringify(checkpoint), failure_class: failureClass,
    reviewed_attempt: null, review_decision: null, reviewed_at: null, reviewed_specs_digest: null, ended_at: Date.now(),
  });
  ctx.recordGoalEvent(goal.id, step.id, "step.failed", { failureClass, error });
  const refreshedGoal = ctx.goal(goal.id);
  const refreshedStep = ctx.goalStep(step.id);
  if (refreshedGoal && refreshedStep) {
    ctx.handleGoalFailure(refreshedGoal, refreshedStep, failureClass, error ?? "任务执行失败", turnRisks.length > 0);
  }
}

function acceptStepReview(
  ctx: GoalEngineContext,
  goalId: string,
  goal: GoalInfo,
  step: GoalStepInfo,
  expectedVersion: number,
  note: string | undefined,
): Response {
  const specsDigest = stepChecksDigest(step.checks);
  if (ctx.unresolvedRisksForGoal(goal.id).length > 0) {
    return ctx.goalError(409, "UNCONFIRMED_SIDE_EFFECT_RISKS", "目标存在未确认的潜在副作用风险，不能人工通过步骤", { goal, risks: ctx.unresolvedRisksForGoal(goal.id) });
  }
  if (!Number.isInteger(step.attempt) || step.attempt < 1) {
    return ctx.goalError(409, "VERIFICATION_EVIDENCE_MISSING", "步骤缺少有效执行轮次", { goal });
  }
  if (step.checks.probes?.length) {
    const expectedProbeDigest = probeSpecsDigest(normalizeChecks(step.checks).probes ?? []);
    const latest = ctx.latestVerification(goal.id, step.id, step.attempt);
    if (!latest || latest.status === "pending") {
      return ctx.goalError(409, "VERIFICATION_PENDING", "独立验收尚未完成，人工确认不能替代探针结果", { goal });
    }
    if (latest.status !== "pass" || latest.specsDigest !== expectedProbeDigest || (step.turnId && latest.turnId !== step.turnId)) {
      return ctx.goalError(409, "VERIFICATION_FAILED", "独立验收未通过或无法确认，人工确认不能替代探针结果", { goal });
    }
  }
  if (step.accessMode === "write") {
    if (!step.checks.probes?.length) {
      return ctx.goalError(409, "VERIFICATION_EVIDENCE_MISSING", "写步骤缺少独立文件探针配置，人工确认不能绕过写回验证", { goal });
    }
    if (["pending", "conflict", "error"].includes(step.writebackState ?? "")) {
      return ctx.goalError(409, "WRITEBACK_NOT_READY", `写步骤主工作区回写状态无效（${step.writebackState}），拒绝验收通过`, { goal });
    }
    const csRow = ctx.one("SELECT changeset_json FROM goal_steps WHERE id = ?", step.id);
    if (!csRow?.changeset_json) {
      return ctx.goalError(409, "VERIFICATION_EVIDENCE_MISSING", "写步骤缺少冻结变更集凭据", { goal });
    }
    if (!ctx.hasWriteDescendant(goal, step) && (step.changeset?.length ?? 0) > 0 && step.writebackState !== "applied") {
      return ctx.goalError(409, "WRITEBACK_NOT_READY", "写步骤尚未完成主工作区回写，拒绝验收通过", { goal });
    }
  }

  const now = Date.now();
  const committed = ctx.runTx((): { ok: true } | { ok: false; status: number; code: string; reason: string } => {
    const gRow = ctx.one("SELECT version, status FROM goals WHERE id = ?", goal.id);
    if (!gRow || asNumber(gRow.version) !== expectedVersion) {
      return { ok: false, status: 409, code: "VERSION_CONFLICT", reason: "目标已被其他操作更新，请刷新后重试" };
    }
    if (TERMINAL_GOALS.includes(asString(gRow.status) as GoalStatus) || ["blocked", "result_unknown", "planning"].includes(asString(gRow.status))) {
      return { ok: false, status: 409, code: "TASK_STATE_CONFLICT", reason: "目标状态已变化，无法完成步骤审核" };
    }
    const sRow = ctx.one("SELECT status, attempt FROM goal_steps WHERE id = ?", step.id);
    if (!sRow || asString(sRow.status) !== "waiting_review" || asNumber(sRow.attempt) !== step.attempt) {
      return { ok: false, status: 409, code: "TASK_STATE_CONFLICT", reason: "步骤状态已变化，无法完成审核" };
    }
    if (ctx.unresolvedRisksForGoal(goal.id).length > 0) {
      return { ok: false, status: 409, code: "UNCONFIRMED_SIDE_EFFECT_RISKS", reason: "目标存在未确认的潜在副作用风险" };
    }
    const updatedStep = ctx.sql.exec(
      `UPDATE goal_steps SET status = 'completed', reviewed_attempt = ?, review_decision = 'accept',
         reviewed_at = ?, reviewed_specs_digest = ?, ended_at = COALESCE(ended_at, ?), updated_at = ?
       WHERE id = ? AND status = 'waiting_review' AND attempt = ?`,
      step.attempt, now, specsDigest, now, now, step.id, step.attempt,
    );
    if (updatedStep.rowsWritten === 0) return { ok: false, status: 409, code: "TASK_STATE_CONFLICT", reason: "步骤状态已变化，无法完成审核" };
    const updatedGoal = ctx.sql.exec(
      `UPDATE goals SET review_decision = NULL, reviewed_at = NULL, reviewed_evidence_digest = NULL,
         updated_at = ?, version = version + 1 WHERE id = ? AND version = ?`,
      now, goal.id, expectedVersion,
    );
    if (updatedGoal.rowsWritten === 0) return { ok: false, status: 409, code: "VERSION_CONFLICT", reason: "目标已被其他操作更新，请刷新后重试" };
    ctx.recordGoalEvent(goal.id, step.id, "step.reviewed", {
      decision: "accept", attempt: step.attempt, specsDigest, ...(note ? { note } : {}),
    });
    return { ok: true };
  });
  if (!committed.ok) {
    const current = ctx.goal(goalId);
    return ctx.goalError(committed.status, committed.code, committed.reason, current ? { currentVersion: current.version, goal: current } : undefined);
  }
  ctx.reconcileGoalReviewOrDispatch(goal.id);
  return jsonResponse({ goal: ctx.goal(goal.id) });
}

function rejectStepReview(
  ctx: GoalEngineContext,
  goalId: string,
  goal: GoalInfo,
  step: GoalStepInfo,
  expectedVersion: number,
  note: string | undefined,
): Response {
  const specsDigest = stepChecksDigest(step.checks);
  const reason = note ?? "人工验收未通过";
  const now = Date.now();
  const rejectTx = ctx.runTx((): { ok: true } | { ok: false; status: number; code: string; reason: string } => {
    const gRow = ctx.one("SELECT version, status FROM goals WHERE id = ?", goal.id);
    if (!gRow || asNumber(gRow.version) !== expectedVersion) {
      return { ok: false, status: 409, code: "VERSION_CONFLICT", reason: "目标已被其他操作更新，请刷新后重试" };
    }
    if (TERMINAL_GOALS.includes(asString(gRow.status) as GoalStatus)) {
      return { ok: false, status: 409, code: "TASK_FINISHED", reason: "目标已结束" };
    }
    const updatedStep = ctx.sql.exec(
      `UPDATE goal_steps SET status = 'failed', error = ?, failure_class = 'verification_failed',
         reviewed_attempt = ?, review_decision = 'reject', reviewed_at = ?, reviewed_specs_digest = ?,
         ended_at = ?, updated_at = ?
       WHERE id = ? AND status = 'waiting_review' AND attempt = ?`,
      reason, step.attempt, now, specsDigest, now, now, step.id, step.attempt,
    );
    if (updatedStep.rowsWritten === 0) return { ok: false, status: 409, code: "TASK_STATE_CONFLICT", reason: "步骤状态已变化，无法驳回" };
    if (step.turnId && ctx.hasTurnToolEvidence(step.turnId, step)) {
      const turnEvidence = ctx.collectTurnRiskEvidence(step.turnId, { step });
      const attempt = Math.max(1, step.attempt);
      ctx.recordAttemptRisk(goal.id, step.id, attempt, step.turnId, [...turnEvidence.reasons, "review_rejected_after_tool"], {
        evidenceKeys: [...turnEvidence.evidenceKeys, `review_rejected:${step.id}:${attempt}:${step.turnId}`],
        bumpGoalVersion: false,
      });
    }
    const updatedGoal = ctx.sql.exec(
      `UPDATE goals SET status = 'blocked', current_step_id = ?, next_action_at = NULL,
         block_reason = ?, recommended_action = 'replan', last_error = ?,
         review_decision = NULL, reviewed_at = NULL, reviewed_evidence_digest = NULL,
         updated_at = ?, version = version + 1 WHERE id = ? AND version = ?`,
      step.id, reason, reason, now, goal.id, expectedVersion,
    );
    if (updatedGoal.rowsWritten === 0) return { ok: false, status: 409, code: "VERSION_CONFLICT", reason: "目标已被其他操作更新，请刷新后重试" };
    ctx.recordGoalEvent(goal.id, step.id, "step.reviewed", { decision: "reject", attempt: step.attempt, specsDigest, note: reason });
    return { ok: true };
  });
  if (!rejectTx.ok) {
    const current = ctx.goal(goalId);
    return ctx.goalError(rejectTx.status, rejectTx.code, rejectTx.reason, current ? { currentVersion: current.version, goal: current } : undefined);
  }
  const afterReject = ctx.goal(goal.id);
  if (afterReject) ctx.haltSiblings(afterReject, reason, step.id);
  ctx.publishGoal(goal.id);
  return jsonResponse({ goal: ctx.goal(goal.id) });
}

function reviewGoalLevel(
  ctx: GoalEngineContext,
  goalId: string,
  goal: GoalInfo,
  decision: "accept" | "reject",
  expectedVersion: number,
  note: string | undefined,
): Response {
  if (goal.status !== "waiting_review") {
    return ctx.goalError(409, "TASK_STATE_CONFLICT", "目标当前不在等待目标级人工验收状态", { goal });
  }
  if (!goal.steps.every((step) => step.status === "completed" || step.status === "skipped")) {
    return ctx.goalError(409, "STEPS_NOT_TERMINAL", "仍有步骤未完成或待审核，请先完成步骤级验收", { goal });
  }
  if (decision === "accept") {
    const stepEvidence = ctx.validateStepCompletionEvidence(goal);
    if (!stepEvidence.ok) return ctx.goalError(409, stepEvidence.code, stepEvidence.reason, { goal });
    const baseCheck = ctx.goalNonManualVerification(goal);
    if (!baseCheck.ok) return ctx.goalError(409, "GOAL_VERIFICATION_FAILED", `目标验收未通过：${baseCheck.reason}`, { goal });
    if (goal.checks?.probes?.length) {
      const expectedProbeDigest = probeSpecsDigest(normalizeChecks(goal.checks).probes ?? []);
      const latest = ctx.latestVerification(goal.id, undefined);
      if (!latest || latest.status === "pending") return ctx.goalError(409, "VERIFICATION_PENDING", "目标独立验收尚未完成，人工确认不能替代探针结果", { goal });
      if (latest.status !== "pass" || latest.specsDigest !== expectedProbeDigest) {
        return ctx.goalError(409, "VERIFICATION_FAILED", "目标独立验收未通过或无法确认，人工确认不能替代探针结果", { goal });
      }
    }
    const evidenceDigest = goalEvidenceDigest(goal);
    const now = Date.now();
    const acceptTx = ctx.runTx((): { ok: true } | { ok: false; status: number; code: string; reason: string } => {
      const gRow = ctx.one("SELECT version, status FROM goals WHERE id = ?", goal.id);
      if (!gRow || asNumber(gRow.version) !== expectedVersion) {
        return { ok: false, status: 409, code: "VERSION_CONFLICT", reason: "目标已被其他操作更新，请刷新后重试" };
      }
      if (asString(gRow.status) !== "waiting_review") {
        return { ok: false, status: 409, code: "TASK_STATE_CONFLICT", reason: "目标状态已变化，无法完成目标审核" };
      }
      const updatedGoal = ctx.sql.exec(
        `UPDATE goals SET review_decision = 'accept', reviewed_at = ?, reviewed_evidence_digest = ?,
           updated_at = ?, version = version + 1 WHERE id = ? AND version = ? AND status = 'waiting_review'`,
        now, evidenceDigest, now, goal.id, expectedVersion,
      );
      if (updatedGoal.rowsWritten === 0) return { ok: false, status: 409, code: "VERSION_CONFLICT", reason: "目标已被其他操作更新，请刷新后重试" };
      ctx.recordGoalEvent(goal.id, undefined, "goal.reviewed", { decision: "accept", evidenceDigest, ...(note ? { note } : {}) });
      return { ok: true };
    });
    if (!acceptTx.ok) {
      const current = ctx.goal(goalId);
      return ctx.goalError(acceptTx.status, acceptTx.code, acceptTx.reason, current ? { currentVersion: current.version, goal: current } : undefined);
    }
    ctx.finalizeGoal(goal.id);
    return jsonResponse({ goal: ctx.goal(goal.id) });
  }

  const reason = note ?? "人工验收未通过";
  const evidenceDigest = goalEvidenceDigest(goal);
  const now = Date.now();
  const rejectGoalTx = ctx.runTx((): { ok: true } | { ok: false; status: number; code: string; reason: string } => {
    const gRow = ctx.one("SELECT version, status FROM goals WHERE id = ?", goal.id);
    if (!gRow || asNumber(gRow.version) !== expectedVersion) {
      return { ok: false, status: 409, code: "VERSION_CONFLICT", reason: "目标已被其他操作更新，请刷新后重试" };
    }
    if (asString(gRow.status) !== "waiting_review") {
      return { ok: false, status: 409, code: "TASK_STATE_CONFLICT", reason: "目标状态已变化，无法驳回" };
    }
    const updatedGoal = ctx.sql.exec(
      `UPDATE goals SET status = 'blocked', current_step_id = NULL, next_action_at = NULL,
         block_reason = ?, recommended_action = 'replan', last_error = ?,
         review_decision = NULL, reviewed_at = NULL, reviewed_evidence_digest = NULL,
         updated_at = ?, version = version + 1 WHERE id = ? AND version = ? AND status = 'waiting_review'`,
      reason, reason, now, goal.id, expectedVersion,
    );
    if (updatedGoal.rowsWritten === 0) return { ok: false, status: 409, code: "VERSION_CONFLICT", reason: "目标已被其他操作更新，请刷新后重试" };
    ctx.recordGoalEvent(goal.id, undefined, "goal.reviewed", { decision: "reject", evidenceDigest, note: reason });
    return { ok: true };
  });
  if (!rejectGoalTx.ok) {
    const current = ctx.goal(goalId);
    return ctx.goalError(rejectGoalTx.status, rejectGoalTx.code, rejectGoalTx.reason, current ? { currentVersion: current.version, goal: current } : undefined);
  }
  ctx.publishGoal(goal.id);
  return jsonResponse({ goal: ctx.goal(goal.id) });
}

export function handleReviewGoal(ctx: GoalEngineContext, goalId: string, body: unknown): Response {
  const record = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const expectedVersion = record.expectedVersion;
  if (typeof expectedVersion !== "number" || !Number.isInteger(expectedVersion) || expectedVersion < 0) {
    return ctx.goalError(400, "CLIENT_OUTDATED", "页面版本过旧，请刷新后重试");
  }
  const decision = record.decision === "reject" ? "reject" : record.decision === "accept" ? "accept" : "";
  if (!decision) return ctx.goalError(400, "INVALID_DECISION", "请提交 accept 或 reject");

  const stepIdRaw = typeof record.stepId === "string" && record.stepId.trim() ? record.stepId.trim() : undefined;
  const scopeRaw = record.scope;
  if (scopeRaw !== undefined && scopeRaw !== "step" && scopeRaw !== "goal") {
    return ctx.goalError(400, "REVIEW_TARGET_REQUIRED", "审核范围只支持 step 或 goal");
  }
  if (scopeRaw === "goal" && stepIdRaw) return ctx.goalError(400, "REVIEW_TARGET_AMBIGUOUS", "目标级审核不能同时指定 stepId");
  if (scopeRaw === "step" && !stepIdRaw) return ctx.goalError(400, "REVIEW_TARGET_REQUIRED", "步骤级审核必须显式指定 stepId");
  if (!scopeRaw && !stepIdRaw) return ctx.goalError(400, "REVIEW_TARGET_REQUIRED", "审核请求必须显式指定 stepId 或 scope: 'goal'");

  const goal = ctx.goal(goalId);
  if (!goal) return ctx.goalError(404, "GOAL_NOT_FOUND", "目标不存在");
  if (goal.version !== expectedVersion) {
    return ctx.goalError(409, "VERSION_CONFLICT", "目标已被其他操作更新，请刷新后重试", { currentVersion: goal.version, goal });
  }
  if (TERMINAL_GOALS.includes(goal.status)) return ctx.goalError(409, "TASK_FINISHED", "目标已结束", { goal });
  if (goal.candidatePlan) {
    return ctx.goalError(409, "CANDIDATE_PLAN_PENDING", "当前是候选重规划方案，请使用候选计划批准/拒绝接口", { goal });
  }

  const note = typeof record.note === "string" && record.note.trim() ? record.note.trim().slice(0, 500) : undefined;
  if (stepIdRaw) {
    const step = ctx.goalStep(stepIdRaw);
    if (!step || step.goalId !== goal.id) return ctx.goalError(404, "STEP_NOT_FOUND", "找不到要审核的步骤或归属不匹配", { goal });
    if (step.status !== "waiting_review") {
      return ctx.goalError(409, "TASK_STATE_CONFLICT", `步骤当前状态（${step.status}）不在等待人工验收`, { goal });
    }
    if (["blocked", "result_unknown", "planning"].includes(goal.status)) {
      return ctx.goalError(409, "TASK_STATE_CONFLICT", `目标当前状态（${goal.status}）不允许执行步骤验收`, { goal });
    }
    return decision === "accept"
      ? acceptStepReview(ctx, goalId, goal, step, expectedVersion, note)
      : rejectStepReview(ctx, goalId, goal, step, expectedVersion, note);
  }
  return reviewGoalLevel(ctx, goalId, goal, decision, expectedVersion, note);
}
