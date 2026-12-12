import {
  evaluateProbeResults,
  normalizeChangeset,
  normalizeProbeSpecs,
  probeSpecsDigest,
} from "../../../packages/protocol/src/index.ts";
import type {
  ContextScope,
  DaemonToCloud,
  GoalInfo,
  GoalProbeResult,
  GoalProbeSpec,
  GoalStepInfo,
  GoalVerificationInfo,
  StepChangesetEntry,
} from "../../../packages/protocol/src/index.ts";
import { TERMINAL_GOALS, asNumber, asString, type Row } from "./do-utils.ts";
import { enqueueGoalVerifiedExtraction } from "./memory-extractor.ts";
import { goalEvidenceDigest, normalizeChecks, readySteps } from "./goals.ts";
import { sanitizeProbeMessage, sanitizeProbeResults, sanitizeVerificationCode } from "./probe-diagnostics.ts";
import {
  validatedStepChangeset,
  attachChangesetToReceipt,
  cleanupStepWorkspace,
  haltSiblings,
  markGoalBlocked,
  requestWorkspace,
  storeChangesetArtifact,
} from "./goal-artifacts.ts";
import {
  goalById,
  goalNonManualVerification,
  goalStepById,
  goalStepFromRow,
  nearestWriteDependencies,
  hasWriteDescendant,
  latestVerification,
  publishGoal,
  recordGoalEvent,
  updateGoalFields,
  updateStepFields,
  validateGoalCompletionEvidence,
  validateStepCompletionEvidence,
  verificationFromRow,
} from "./goal-queries.ts";
import { collectTurnRiskEvidence, recordAttemptRisk, unresolvedRisksForGoal } from "./goal-risks.ts";
import { MAX_PROBE_SPECS, VERIFICATION_TIMEOUT_MS, type GoalHost } from "./goal-types.ts";

export function reconcileGoalReviewOrDispatch(host: GoalHost, goalId: string, preferredReviewStepId?: string): void {
  const goal = goalById(host, goalId);
  if (!goal || TERMINAL_GOALS.includes(goal.status)) return;
  if (["blocked", "result_unknown", "planning"].includes(goal.status)) return;
  if (unresolvedRisksForGoal(host, goalId).length > 0) {
    updateGoalFields(host, goalId, {
      status: "blocked", current_step_id: null, next_action_at: null,
      block_reason: "目标存在未确认的潜在副作用风险，需人工确认后才能继续", recommended_action: "retry",
    });
    publishGoal(host, goalId);
    return;
  }
  if (goal.steps.every((step) => step.status === "completed" || step.status === "skipped")) {
    finalizeGoal(host, goalId);
    return;
  }
  const executing = goal.steps.filter((step) => ["running", "waiting_approval", "verifying"].includes(step.status));
  const ready = readySteps(goal.steps);
  const waitingReviewSteps = goal.steps.filter((step) => step.status === "waiting_review");
  if (executing.length > 0 || ready.length > 0) {
    const keepReviewNotice = waitingReviewSteps.length > 0 && executing.length === 0;
    updateGoalFields(host, goalId, {
      status: "running",
      current_step_id: executing[0]?.id ?? ready[0]?.id ?? null,
      next_action_at: null,
      block_reason: keepReviewNotice ? goal.blockReason ?? null : null,
      recommended_action: keepReviewNotice ? goal.recommendedAction ?? null : null,
    });
    publishGoal(host, goalId);
    if (ready.length > 0) void host.dispatchGoal(goalId);
    return;
  }
  if (waitingReviewSteps.length > 0) {
    const targetStep = (preferredReviewStepId ? waitingReviewSteps.find((s) => s.id === preferredReviewStepId) : undefined) ?? waitingReviewSteps[0]!;
    updateGoalFields(host, goalId, {
      status: "waiting_review", current_step_id: targetStep.id, next_action_at: null,
      block_reason: "步骤已完成，等待人工验收", recommended_action: "review",
    });
    publishGoal(host, goalId);
    return;
  }
  publishGoal(host, goalId);
  void host.dispatchGoal(goalId);
}

export function blockWriteStep(
  host: GoalHost,
  goal: GoalInfo,
  step: GoalStepInfo,
  reason: string,
  kind: "conflict" | "error" = "error",
): void {
  host.runTx(() => {
    updateStepFields(host, step.id, {
      status: "blocked",
      error: reason,
      failure_class: kind === "conflict" ? "verification_failed" : "unknown",
      reviewed_attempt: null,
      review_decision: null,
      reviewed_at: null,
      reviewed_specs_digest: null,
      ended_at: Date.now(),
    });
    if (kind === "error") {
      const turnEvidence = step.turnId
        ? collectTurnRiskEvidence(host, step.turnId, { step })
        : { reasons: [] as string[], evidenceKeys: [] as string[] };
      const attempt = Math.max(1, step.attempt);
      recordAttemptRisk(host, goal.id, step.id, attempt, step.turnId, ["writeback_error", ...turnEvidence.reasons], {
        evidenceKeys: [`writeback_error:${step.id}:${attempt}`, ...turnEvidence.evidenceKeys],
        bumpGoalVersion: false,
      });
    }
    updateGoalFields(host, goal.id, {
      status: "blocked",
      current_step_id: step.id,
      next_action_at: null,
      block_reason: reason,
      recommended_action: "replan",
      last_error: reason,
    });
    recordGoalEvent(host, goal.id, step.id, "step.writeback_blocked", { reason, kind });
  });
  haltSiblings(host, goal, reason, step.id);
  publishGoal(host, goal.id);
}

export function completeWriteStep(host: GoalHost, goal: GoalInfo, step: GoalStepInfo): void {
  const current = goalStepById(host, step.id);
  if (!current || current.status !== "verifying") return;
  const needsWriteback = !hasWriteDescendant(goal, current) && (current.changeset?.length ?? 0) > 0;
  if (["pending", "conflict", "error"].includes(current.writebackState ?? "") || (needsWriteback && current.writebackState !== "applied")) {
    blockWriteStep(host, goal, current, "写步骤主工作区回写尚未成功，拒绝进入审核或完成", current.writebackState === "conflict" ? "conflict" : "error");
    return;
  }
  if (current.checks.manual) {
    updateStepFields(host, current.id, {
      status: "waiting_review",
      failure_class: "none",
      error: null,
      reviewed_attempt: null,
      review_decision: null,
      reviewed_at: null,
      reviewed_specs_digest: null,
      ended_at: Date.now(),
    });
    recordGoalEvent(host, goal.id, current.id, "step.review_requested", { attempt: current.attempt, accessMode: "write", manual: true });
    if (current.workspace) void cleanupStepWorkspace(host, goal, current);
    reconcileGoalReviewOrDispatch(host, goal.id, current.id);
    return;
  }
  updateStepFields(host, current.id, {
    status: "completed",
    failure_class: "none",
    error: null,
    reviewed_attempt: null,
    review_decision: null,
    reviewed_at: null,
    reviewed_specs_digest: null,
    ended_at: Date.now(),
  });
  recordGoalEvent(host, goal.id, current.id, "step.completed", { attempt: current.attempt, accessMode: "write" });
  if (current.workspace) void cleanupStepWorkspace(host, goal, current);
  reconcileGoalReviewOrDispatch(host, goal.id);
}

/** 主工作区安全回写；冲突整体拒绝并阻塞目标，成功后才标记步骤完成。 */
export async function performWriteback(
  host: GoalHost,
  goal: GoalInfo,
  step: GoalStepInfo,
  entries: StepChangesetEntry[],
): Promise<void> {
  if (host.writebackInFlight.has(step.id)) return;
  const fresh = goalStepById(host, step.id);
  if (!fresh || fresh.status !== "verifying") return;
  const generation = host.currentDaemonGeneration();
  if (generation === undefined || !host.daemonSupports("goal.workspace.v1")) {
    updateStepFields(host, fresh.id, { writeback_state: "error" });
    blockWriteStep(host, goal, fresh, "本地 daemon 离线或未声明受控工作区能力，无法安全回写主工作区", "error");
    return;
  }
  host.writebackInFlight.add(step.id);
  try {
    const response = await requestWorkspace(host, {
      action: "writeback",
      goalId: goal.id,
      stepId: step.id,
      attempt: step.attempt,
      ...(step.workspaceBase === undefined || step.workspaceBase === "" ? {} : { sourceWorkspace: step.workspaceBase }),
      entries,
    }, { connectionEpoch: generation });
    const current = goalStepById(host, step.id);
    if (!current || current.status !== "verifying") return;
    if (response.status === "ok") {
      updateStepFields(host, step.id, { writeback_state: "applied" });
      recordGoalEvent(host, goal.id, step.id, "step.writeback_applied", { files: response.changeset?.length ?? entries.length });
      completeWriteStep(host, goal, current);
      return;
    }
    if (response.status === "conflict") {
      updateStepFields(host, step.id, { writeback_state: "conflict" });
      const paths = (response.conflicts ?? []).map((item) => item.path).filter(Boolean).slice(0, 20);
      blockWriteStep(
        host,
        goal,
        current,
        `主工作区外部改动冲突，拒绝回写：${paths.length > 0 ? paths.join("、") : "未知路径"}`,
        "conflict",
      );
      return;
    }
    updateStepFields(host, step.id, { writeback_state: "error" });
    blockWriteStep(host, goal, current, `主工作区回写失败：${response.error ?? "本地 daemon 未返回原因"}`, "error");
  } catch (error) {
    const current = goalStepById(host, step.id);
    if (!current || current.status !== "verifying") return;
    updateStepFields(host, step.id, { writeback_state: "error" });
    blockWriteStep(host, goal, current, `主工作区回写结果未知：${error instanceof Error ? error.message : String(error)}`, "error");
  } finally {
    host.writebackInFlight.delete(step.id);
  }
}

export function sameReviewedFiles(reviewed:StepChangesetEntry[],current:StepChangesetEntry[]){
  const signature=(x:StepChangesetEntry)=>JSON.stringify([x.path,x.action,x.baseSha256,x.sha256]);
  const expected=new Set(reviewed.map(signature));
  return expected.size===current.length && new Set(current.map(signature)).size===current.length &&
    current.every(x=>expected.has(signature(x)));
}

export async function finalizeWriteStep(
  host: GoalHost,
  goal: GoalInfo,
  step: GoalStepInfo,
  entries: StepChangesetEntry[],
): Promise<void> {
  const fresh = goalStepById(host, step.id);
  if (!fresh || fresh.status !== "verifying") return;
  const scope: ContextScope = host.scopeForThread(goal.threadId);
  if (fresh.resources?.includes("integration:verified")) {
    const reviewed:StepChangesetEntry[]=[];
    for(const parent of nearestWriteDependencies(goal,fresh)){
      const frozen=validatedStepChangeset(host,goal,parent);
      if(!frozen.ok){blockWriteStep(host,goal,fresh,frozen.reason,"conflict");return;}
      reviewed.push(...frozen.entries);
    }
    if(!sameReviewedFiles(reviewed,entries)){
      blockWriteStep(host,goal,fresh,"交付内容与已审核的变更集不一致，请重新审查","conflict");
      return;
    }
  }
  const artifact = storeChangesetArtifact(host, fresh, entries, scope);
  if (!artifact.ok) {
    blockWriteStep(host, goal, fresh, `变更集无法冻结（${artifact.code}）：${artifact.reason}`, "conflict");
    return;
  }
  const attached = attachChangesetToReceipt(host, goal, fresh, artifact.value);
  if (!attached.ok) {
    blockWriteStep(host, goal, fresh, `变更集无法绑定回执（${attached.code}）：${attached.reason}`, "conflict");
    return;
  }
  updateStepFields(host, fresh.id, { changeset_json: JSON.stringify(entries) });
  recordGoalEvent(host, goal.id, fresh.id, "step.changeset_frozen", {
    files: entries.length,
    artifactId: artifact.value.artifactId,
    sha256: artifact.value.sha256,
  });
  if (hasWriteDescendant(goal, fresh) || entries.length === 0) {
    // 下游集成步骤会从冻结产物合并；无文件变化时也无需触碰主工作区。
    completeWriteStep(host, goal, fresh);
    return;
  }
  updateStepFields(host, fresh.id, { writeback_state: "pending" });
  await performWriteback(host, goal, fresh, entries);
}

/** P3：daemon 重连或 alarm 唤醒后，重发仍处于 pending 的写回请求；结果写入持久化状态。 */
export function retryPendingWritebacks(host: GoalHost): void {
  if (!host.daemonStatus().online) return;
  const rows = host.query<Row>(
    "SELECT * FROM goal_steps WHERE access_mode = 'write' AND status = 'verifying' AND writeback_state = 'pending' AND changeset_json IS NOT NULL LIMIT 10",
  );
  for (const row of rows) {
    const step = goalStepFromRow(host, row);
    const goal = goalById(host, step.goalId);
    if (!goal || TERMINAL_GOALS.includes(goal.status)) continue;
    if (host.writebackInFlight.has(step.id)) continue;
    let entries: StepChangesetEntry[];
    try {
      entries = normalizeChangeset(JSON.parse(asString(row.changeset_json)));
    } catch {
      blockWriteStep(host, goal, step, "已持久化的变更集无法解析，拒绝回写");
      continue;
    }
    void performWriteback(host, goal, step, entries);
  }
}

export function completeGoal(host: GoalHost, goal: GoalInfo): void {
  const fresh = goalById(host, goal.id);
  if (!fresh || TERMINAL_GOALS.includes(fresh.status)) return;
  const guard = validateGoalCompletionEvidence(host, fresh);
  if (!guard.ok) {
    updateGoalFields(host, fresh.id, {
      status: "blocked", current_step_id: null, next_action_at: null,
      block_reason: guard.reason, recommended_action: guard.recommendedAction, last_error: guard.reason,
    });
    recordGoalEvent(host, fresh.id, undefined, "goal.completion_rejected", { code: guard.code, reason: guard.reason });
    publishGoal(host, fresh.id);
    return;
  }
  const now = Date.now();
  updateGoalFields(host, fresh.id, {
    status: "completed", current_step_id: null, next_action_at: null,
    block_reason: null, recommended_action: null, last_error: null, completed_at: now,
  });
  recordGoalEvent(host, fresh.id, undefined, "goal.completed", { manualReviewed: Boolean(fresh.checks?.manual) });
  host.upsertGoalMemory(fresh);
  enqueueGoalVerifiedExtraction({
    sql: host.sql,
    query: host.query,
    one: host.one,
    runTx: (fn) => host.transactionSync(fn),
    publish: (k, p) => host.publish(k, p),
    thread: host.thread,
    botById: host.botById,
    room: host.room,
    scheduleAlarm: host.scheduleAlarm,
  }, fresh);
  publishGoal(host, fresh.id);
}

export function finalizeGoal(host: GoalHost, goalId: string): void {
  const goal = goalById(host, goalId);
  if (!goal || TERMINAL_GOALS.includes(goal.status)) return;
  if (!goal.steps.every((step) => step.status === "completed" || step.status === "skipped")) {
    void host.dispatchGoal(goalId);
    return;
  }
  const stepCheck = validateStepCompletionEvidence(host, goal);
  if (!stepCheck.ok) {
    updateGoalFields(host, goalId, {
      status: "blocked", current_step_id: null, next_action_at: null,
      block_reason: stepCheck.reason, recommended_action: stepCheck.recommendedAction, last_error: stepCheck.reason,
    });
    recordGoalEvent(host, goalId, undefined, "goal.completion_rejected", { code: stepCheck.code, reason: stepCheck.reason });
    publishGoal(host, goalId);
    return;
  }
  const baseCheck = goalNonManualVerification(goal);
  if (!baseCheck.ok) {
    updateGoalFields(host, goalId, {
      status: "blocked", current_step_id: null, next_action_at: null,
      block_reason: `目标验收未通过：${baseCheck.reason}`, recommended_action: "replan", last_error: baseCheck.reason,
    });
    recordGoalEvent(host, goalId, undefined, "goal.blocked", { reason: baseCheck.reason });
    publishGoal(host, goalId);
    return;
  }
  const probes = goal.checks?.probes ?? [];
  if (probes.length > 0) {
    const expectedDigest = probeSpecsDigest(normalizeChecks(goal.checks).probes ?? []);
    const latest = latestVerification(host, goalId, undefined);
    if (latest?.status === "pending" && goal.status === "waiting_verification") return;
    if (latest?.status === "fail" || latest?.status === "unverifiable") {
      const msg = `目标独立验收${latest.status === "fail" ? "未通过" : "无法确认"}：${latest.message ?? latest.results.find((item) => item.status !== "pass")?.message ?? "未知原因"}`;
      updateGoalFields(host, goalId, {
        status: "blocked", current_step_id: null, next_action_at: null,
        block_reason: msg, recommended_action: "replan", last_error: latest.message ?? null,
      });
      recordGoalEvent(host, goalId, undefined, "goal.verification_blocked", { status: latest.status });
      publishGoal(host, goalId);
      return;
    }
    if (latest?.status !== "pass" || latest.specsDigest !== expectedDigest) {
      beginProbeVerification(host, goal, undefined, undefined, 0, probes, "goal");
      return;
    }
  }
  if (goal.checks?.manual) {
    const expectedEvidence = goalEvidenceDigest(goal);
    if (goal.reviewDecision !== "accept" || goal.reviewedEvidenceDigest !== expectedEvidence) {
      updateGoalFields(host, goalId, {
        status: "waiting_review", current_step_id: null, next_action_at: null,
        block_reason: "所有步骤已完成，等待目标验收", recommended_action: "review",
      });
      recordGoalEvent(host, goalId, undefined, "goal.review_requested");
      publishGoal(host, goalId);
      return;
    }
  }
  completeGoal(host, goal);
}

export function applyVerification(host: GoalHost, verification: GoalVerificationInfo): void {
  const goal = goalById(host, verification.goalId);
  if (!goal || TERMINAL_GOALS.includes(goal.status)) return;
  if (verification.stepId) {
    if (!["running", "waiting_approval", "waiting_verification", "waiting_review"].includes(goal.status)) return;
    const step = goalStepById(host, verification.stepId);
    if (!step || step.turnId !== verification.turnId || step.attempt !== verification.attempt) return;
    if (step.status !== "verifying") return;
    const expectedDigest = step.checks.probes?.length ? probeSpecsDigest(normalizeChecks(step.checks).probes ?? []) : "";
    if (!expectedDigest || verification.specsDigest !== expectedDigest) return;
    const failedProbe = verification.results.find((item) => item.status !== "pass");
    if (verification.status === "pass") {
      if (step.accessMode === "write") {
        let entries: StepChangesetEntry[] = [];
        try {
          const changesetRow = host.one<Row>("SELECT changeset_json FROM goal_verifications WHERE id = ?", verification.id);
          entries = changesetRow?.changeset_json
            ? normalizeChangeset(JSON.parse(asString(changesetRow.changeset_json)))
            : [];
        } catch {
          blockWriteStep(host, goal, step, "已持久化的变更集无法校验，拒绝继续", "conflict");
          return;
        }
        void finalizeWriteStep(host, goal, step, entries);
        return;
      }
      if (step.checks.manual) {
        updateStepFields(host, step.id, {
          status: "waiting_review", failure_class: "none", error: null,
          reviewed_attempt: null, review_decision: null, reviewed_at: null, reviewed_specs_digest: null,
          ended_at: Date.now(),
        });
        recordGoalEvent(host, goal.id, step.id, "step.verification_passed", { checkId: verification.id, attempt: step.attempt, awaitingManualReview: true });
        recordGoalEvent(host, goal.id, step.id, "step.review_requested", { attempt: step.attempt, manual: true });
        reconcileGoalReviewOrDispatch(host, goal.id, step.id);
        return;
      }
      updateStepFields(host, step.id, {
        status: "completed", failure_class: "none", error: null,
        reviewed_attempt: null, review_decision: null, reviewed_at: null, reviewed_specs_digest: null,
        ended_at: Date.now(),
      });
      recordGoalEvent(host, goal.id, step.id, "step.verification_passed", { checkId: verification.id, attempt: step.attempt });
      reconcileGoalReviewOrDispatch(host, goal.id);
      return;
    }
    const turnEvidence = step.turnId
      ? collectTurnRiskEvidence(host, step.turnId, { step })
      : { reasons: [] as string[], evidenceKeys: [] as string[] };
    const attempt = Math.max(1, step.attempt);
    if (verification.status === "fail") {
      const detail = failedProbe?.message ?? verification.message ?? failedProbe?.code ?? "文件不满足验收条件";
      const reason = `独立验收未通过：${detail}`;
      if (turnEvidence.reasons.length > 0) {
        recordAttemptRisk(host, goal.id, step.id, attempt, step.turnId, [...turnEvidence.reasons, "probe_failed_after_tool"], {
          evidenceKeys: [...turnEvidence.evidenceKeys, `probe_failed:${verification.id}`],
          bumpGoalVersion: false,
        });
      }
      updateStepFields(host, step.id, {
        status: "failed", error: reason, failure_class: "verification_failed",
        reviewed_attempt: null, review_decision: null, reviewed_at: null, reviewed_specs_digest: null,
        ended_at: Date.now(),
      });
      recordGoalEvent(host, goal.id, step.id, "step.verification_failed", { checkId: verification.id, results: verification.results });
      const refreshedGoal = goalById(host, goal.id);
      const refreshedStep = goalStepById(host, step.id);
      if (refreshedGoal && refreshedStep) host.handleGoalFailure(refreshedGoal, refreshedStep, "verification_failed", reason, turnEvidence.reasons.length > 0);
      return;
    }
    const reason = `独立验收无法确认：${verification.message ?? "daemon 探针不可用"}`;
    recordAttemptRisk(host, goal.id, step.id, attempt, step.turnId, [...turnEvidence.reasons, "probe_unverifiable"], {
      evidenceKeys: [...turnEvidence.evidenceKeys, `probe_unverifiable:${verification.id}`],
      bumpGoalVersion: false,
    });
    updateStepFields(host, step.id, {
      status: "blocked", error: reason, failure_class: "unknown",
      reviewed_attempt: null, review_decision: null, reviewed_at: null, reviewed_specs_digest: null,
      ended_at: Date.now(),
    });
    updateGoalFields(host, goal.id, {
      status: "blocked", current_step_id: step.id, next_action_at: null,
      block_reason: reason, recommended_action: "replan", last_error: reason,
    });
    recordGoalEvent(host, goal.id, step.id, "step.verification_unknown", { checkId: verification.id });
    haltSiblings(host, goal, reason, step.id);
    publishGoal(host, goal.id);
    return;
  }
  if (goal.status !== "waiting_verification") return;
  const expectedGoalDigest = goal.checks?.probes?.length ? probeSpecsDigest(normalizeChecks(goal.checks).probes ?? []) : "";
  if (!expectedGoalDigest || verification.specsDigest !== expectedGoalDigest) return;
  if (verification.status === "pass") {
    recordGoalEvent(host, goal.id, undefined, "goal.verification_passed", { checkId: verification.id });
    finalizeGoal(host, goal.id);
    return;
  }
  const reason = verification.status === "fail"
    ? `目标独立验收未通过：${verification.message ?? verification.results.find((item) => item.status !== "pass")?.message ?? "文件不满足验收条件"}`
    : `目标独立验收无法确认：${verification.message ?? "daemon 探针不可用"}`;
  updateGoalFields(host, goal.id, {
    status: "blocked",
    current_step_id: null,
    next_action_at: null,
    block_reason: reason,
    recommended_action: "replan",
    last_error: reason,
  });
  recordGoalEvent(host, goal.id, undefined, "goal.verification_blocked", { checkId: verification.id, status: verification.status });
  publishGoal(host, goal.id);
}

/** 只允许 pending -> 终态一次；重复、迟到和伪造回执都不能改写状态或时间。 */
export function finishVerification(
  host: GoalHost,
  checkId: string,
  status: "pass" | "fail" | "unverifiable",
  results: GoalProbeResult[],
  code?: string,
  message?: string,
  rawChangeset?: unknown,
): void {
  const row = host.one<Row>("SELECT * FROM goal_verifications WHERE id = ?", checkId);
  if (!row || asString(row.status) !== "pending") return;
  const now = Date.now();
  // 写库边界先收敛诊断：诊断来自 daemon 回执，不能把任意 code/message 原样持久化。
  // id/kind/path/status 是规格身份与结论，sanitizeProbeResults 会原样保留。
  const safeResults = sanitizeProbeResults(results, MAX_PROBE_SPECS);
  const safeCode = sanitizeVerificationCode(code) ?? null;
  const safeMessage = sanitizeProbeMessage(message, 500) ?? null;
  let changesetJson: string | null = null;
  if (status === "pass" && rawChangeset !== undefined) {
    try {
      changesetJson = JSON.stringify(normalizeChangeset(rawChangeset));
    } catch (error) {
      // 变更集无法校验时不能把步骤判为通过：下游合并会基于不可信内容。
      host.sql.exec(
        "UPDATE goal_verifications SET status = 'unverifiable', results_json = ?, code = 'CHANGESET_INVALID', message = ?, verified_at = ? WHERE id = ? AND status = 'pending'",
        JSON.stringify(safeResults),
        `变更集无法校验：${error instanceof Error ? error.message : String(error)}`.slice(0, 500),
        now,
        checkId,
      );
      applyVerification(host, verificationFromRow(host.one<Row>("SELECT * FROM goal_verifications WHERE id = ?", checkId)!));
      return;
    }
  }
  host.sql.exec(
    "UPDATE goal_verifications SET status = ?, results_json = ?, code = ?, message = ?, changeset_json = COALESCE(?, changeset_json), verified_at = ? WHERE id = ? AND status = 'pending'",
    status,
    JSON.stringify(safeResults),
    safeCode,
    safeMessage,
    changesetJson,
    now,
    checkId,
  );
  applyVerification(host, verificationFromRow(host.one<Row>("SELECT * FROM goal_verifications WHERE id = ?", checkId)!));
}

export function beginProbeVerification(
  host: GoalHost,
  goal: GoalInfo,
  step: GoalStepInfo | undefined,
  turnId: string | undefined,
  attempt: number,
  rawSpecs: GoalProbeSpec[],
  _scope: "step" | "goal",
): void {
  let specs: GoalProbeSpec[];
  try {
    specs = normalizeProbeSpecs(rawSpecs, MAX_PROBE_SPECS);
  } catch (error) {
    const reason = `独立验收配置无效：${error instanceof Error ? error.message : String(error)}`;
    if (step) markGoalBlocked(host, goal, step, reason, "replan");
    else updateGoalFields(host, goal.id, { status: "blocked", block_reason: reason, recommended_action: "replan", last_error: reason });
    return;
  }
  if (specs.length === 0) {
    if (step) host.handleGoalFailure(goal, step, "verification_failed", "独立验收没有有效检查项");
    return;
  }
  const checkId = crypto.randomUUID();
  const digest = probeSpecsDigest(specs);
  // P5：验收必须在步骤绑定的执行机上执行，不能按全局主执行机代次发送。
  const daemonId = step?.daemonId ?? host.primaryDaemonId();
  const generation = daemonId ? asNumber(host.daemonRow(daemonId)?.connection_epoch) : undefined;
  const daemonWorkspace = daemonId ? host.daemonInfo(daemonId)?.cwd : undefined;
  const workspace = step?.workspace ?? daemonWorkspace;
  const now = Date.now();
  host.sql.exec(
    `INSERT INTO goal_verifications(id, goal_id, step_id, attempt, turn_id, status, specs_json, specs_digest, results_json, daemon_generation, workspace, created_at)
     VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, '[]', ?, ?, ?)`,
    checkId,
    goal.id,
    step?.id ?? null,
    attempt,
    turnId ?? null,
    JSON.stringify(specs),
    digest,
    generation ?? null,
    workspace || null,
    now,
  );
  if (step) {
    updateStepFields(host, step.id, {
      status: "verifying",
      failure_class: "none",
      error: null,
      ended_at: now,
    });
    const siblingActive = goal.steps.some((other) =>
      other.id !== step.id && ["running", "waiting_approval"].includes(other.status));
    updateGoalFields(host, goal.id, {
      status: siblingActive ? "running" : "waiting_verification",
      current_step_id: step.id,
      current_attempt: attempt,
      next_action_at: now + VERIFICATION_TIMEOUT_MS,
      block_reason: siblingActive ? null : "等待本地独立文件验收",
      recommended_action: null,
      last_error: null,
    });
    recordGoalEvent(host, goal.id, step.id, "step.verification_started", { checkId, probes: specs.length, attempt });
  } else {
    updateGoalFields(host, goal.id, {
      status: "waiting_verification",
      current_step_id: null,
      next_action_at: now + VERIFICATION_TIMEOUT_MS,
      block_reason: "等待目标级独立文件验收",
      recommended_action: null,
      last_error: null,
    });
    recordGoalEvent(host, goal.id, undefined, "goal.verification_started", { checkId, probes: specs.length });
  }
  publishGoal(host, goal.id);
  void host.scheduleAlarm();
  const online = host.daemonStatus().online;
  if (!online || generation === undefined || !daemonId || !host.daemonSupports("goal.verify.v1", daemonId) || !workspace) {
    finishVerification(host, checkId, "unverifiable", [], "VERIFY_UNAVAILABLE", "本地 daemon 离线或未声明独立验收能力");
    return;
  }
  const sent = host.sendToDaemon({
    type: "goal.verify.request",
    checkId,
    goalId: goal.id,
    stepId: step?.id,
    attempt,
    turnId,
    specs,
    specsDigest: digest,
    ...(workspace ? { workspace } : {}),
    ...(step?.accessMode === "write" ? { changeset: true } : {}),
  }, { daemonId, connectionEpoch: generation });
  if (!sent) finishVerification(host, checkId, "unverifiable", [], "VERIFY_SEND_FAILED", "独立验收请求未能发送到本地 daemon");
}

export function handleVerifyResponse(
  host: GoalHost,
  message: Extract<DaemonToCloud, { type: "goal.verify.response" }>,
  socket: WebSocket,
): void {
  const row = host.one<Row>("SELECT * FROM goal_verifications WHERE id = ?", message.checkId);
  if (!row || asString(row.status) !== "pending") return;
  const attachment = host.socketAttachment(socket);
  if (!attachment) return;
  // P5：只校验来源连接代次本身；执行机身份由 goal_verifications 的 daemon 绑定与代次决定。
  if (asNumber(row.daemon_generation) !== attachment.connectionEpoch) return;
  if (asString(row.goal_id) !== message.goalId) return;
  if ((row.step_id ? asString(row.step_id) : undefined) !== message.stepId) return;
  if (asNumber(row.attempt) !== message.attempt) return;
  if ((row.turn_id ? asString(row.turn_id) : undefined) !== message.turnId) return;
  if (asString(row.workspace) !== message.workspace) return;
  let specs: GoalProbeSpec[];
  try {
    specs = normalizeProbeSpecs(JSON.parse(asString(row.specs_json, "[]")));
  } catch {
    finishVerification(host, message.checkId, "unverifiable", [], "SPEC_INVALID", "已保存的验收规格无法解析");
    return;
  }
  const verdict = evaluateProbeResults(specs, message.results, message.specsDigest);
  const stepRow = message.stepId ? host.one<Row>("SELECT access_mode FROM goal_steps WHERE id = ?", message.stepId) : undefined;
  const writeStep = stepRow?.access_mode === "write";
  if (verdict.status === "pass" && writeStep && message.changeset === undefined) {
    finishVerification(host, message.checkId, "unverifiable", [], "CHANGESET_MISSING", "写步骤验收通过但 daemon 未返回冻结变更集");
    return;
  }
  finishVerification(
    host,
    message.checkId,
    verdict.status,
    verdict.results,
    verdict.status === "pass" ? undefined : verdict.status === "fail" ? "PROBE_FAILED" : "PROBE_UNVERIFIABLE",
    verdict.message,
    verdict.status === "pass" && writeStep ? message.changeset : undefined,
  );
}

export function expirePendingVerifications(host: GoalHost): void {
  const cutoff = Date.now() - VERIFICATION_TIMEOUT_MS;
  const rows = host.query<Row>("SELECT * FROM goal_verifications WHERE status = 'pending' AND created_at <= ? LIMIT 50", cutoff);
  for (const row of rows) {
    finishVerification(host, asString(row.id), "unverifiable", [], "VERIFY_TIMEOUT", "独立验收超时，无法确认结果");
  }
}

export function retryPendingVerifications(host: GoalHost): void {
  const rows = host.query<Row>("SELECT * FROM goal_verifications WHERE status = 'pending' LIMIT 50");
  for (const row of rows) {
    const goal = goalById(host, asString(row.goal_id));
    if (!goal || TERMINAL_GOALS.includes(goal.status)) {
      finishVerification(host, asString(row.id), "unverifiable", [], "GOAL_ENDED", "目标已结束，验收回执不再有效");
      continue;
    }
    const storedWorkspace = asString(row.workspace);
    if (!storedWorkspace) {
      finishVerification(host, asString(row.id), "unverifiable", [], "WORKSPACE_CHANGED", "验收缺少授权的 workspace，无法确认同一文件");
      continue;
    }
    const boundStep = row.step_id ? goalStepById(host, asString(row.step_id)) : undefined;
    const daemonId = boundStep?.daemonId ?? host.primaryDaemonId();
    const current = daemonId ? asNumber(host.daemonRow(daemonId)?.connection_epoch) : undefined;
    if (!daemonId || current === undefined || !host.daemonSupports("goal.verify.v1", daemonId)) continue;
    if (row.step_id) {
      const step = goalStepById(host, asString(row.step_id));
      if (!step || step.attempt !== asNumber(row.attempt) || step.status !== "verifying") {
        finishVerification(host, asString(row.id), "unverifiable", [], "STALE_ATTEMPT", "步骤尝试已变化，旧验收不再有效");
        continue;
      }
    }
    let specs: GoalProbeSpec[];
    try {
      specs = normalizeProbeSpecs(JSON.parse(asString(row.specs_json, "[]")));
    } catch {
      finishVerification(host, asString(row.id), "unverifiable", [], "SPEC_INVALID", "已保存的验收规格无法解析");
      continue;
    }
    host.sql.exec("UPDATE goal_verifications SET daemon_generation = ? WHERE id = ? AND status = 'pending'", current, asString(row.id));
    const sent = host.sendToDaemon({
      type: "goal.verify.request",
      checkId: asString(row.id),
      goalId: asString(row.goal_id),
      stepId: row.step_id ? asString(row.step_id) : undefined,
      attempt: asNumber(row.attempt),
      turnId: row.turn_id ? asString(row.turn_id) : undefined,
      specs,
      specsDigest: asString(row.specs_digest),
      workspace: storedWorkspace,
      ...(row.step_id && goalStepById(host, asString(row.step_id))?.accessMode === "write" ? { changeset: true } : {}),
    }, { daemonId, connectionEpoch: current });
    if (!sent) {
      finishVerification(host, asString(row.id), "unverifiable", [], "VERIFY_SEND_FAILED", "独立验收请求未能重新发送到本地 daemon");
    } else {
      recordGoalEvent(host, asString(row.goal_id), row.step_id ? asString(row.step_id) : undefined, "verification.resent", { checkId: asString(row.id) });
    }
  }
}
