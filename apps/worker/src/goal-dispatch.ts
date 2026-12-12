import {
  resourceKeysIntersect,
} from "../../../packages/protocol/src/index.ts";
import type {
  DaemonToCloud,
  FailureClass,
  GoalInfo,
  GoalStepInfo,
  TurnInfo,
} from "../../../packages/protocol/src/index.ts";
import { TERMINAL_GOALS, asNumber, asString, jsonResponse, type Row } from "./do-utils.ts";
import { parseTaskBudget } from "./contracts.ts";
import { buildTaskBudgetSnapshot, reserveGoalBudgetTurnInTx, settleGoalBudgetTurn } from "./goal-budget.ts";
import type { GoalEngineContext } from "./goal-engine.ts";
import {
  blockingDependency,
  buildStepPrompt,
  decideFailure,
  parseGoalInput,
  readySteps,
  retryDelayMs,
  slotOccupyingSteps,
} from "./goals.ts";
import { resolveHostEngineCapabilities } from "./engine-capabilities.ts";
import { searchVisibleMemoriesForThread } from "./memory-index.ts";
import { buildRoomAnnouncementBlock } from "./identity.ts";
import {
  blockStepForArtifact,
  dependencyPackageFor,
  ensureLaneThread,
  haltSiblings,
  markGoalBlocked,
  persistStepReceipt,
  prepareWriteStepWorkspace,
} from "./goal-artifacts.ts";
import {
  onPlanTurnFinished,
  plannerUnavailableReason,
  startPlannerTurn,
} from "./goal-planning.ts";
import {
  assistantMessage,
  checkpointFor,
  goalById,
  goalError,
  goalFromRow,
  goalNonManualVerification,
  goalStepById,
  nearestWriteDependencies,
  hasWriteDescendant,
  latestVerification,
  publishGoal,
  recordGoalEvent,
  updateGoalFields,
  updateStepFields,
  validateGoalExecutionContext,
  validateStepCompletionEvidence,
} from "./goal-queries.ts";
import {
  collectTurnRiskEvidence,
  hasTurnToolEvidence,
  recordAttemptRisk,
  turnEndEvidenceKey,
  unresolvedRisksForGoal,
} from "./goal-risks.ts";
import {
  MAX_EXECUTION_SLOTS,
  MAX_EXECUTION_SLOTS_PER_BOT,
  VERIFICATION_TIMEOUT_MS,
  type GoalHost,
} from "./goal-types.ts";
import {
  beginProbeVerification,
  expirePendingVerifications,
  finalizeGoal,
  reconcileGoalReviewOrDispatch,
  retryPendingVerifications,
  retryPendingWritebacks,
} from "./goal-verification.ts";

export function createGoal(host: GoalHost, body: unknown): Response {
  try {
    const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
    const threadId = asString(record.threadId);
    const thread = host.thread(threadId);
    if (!thread) return jsonResponse({ error: "目标必须绑定一个有效会话" }, 404);
    if (thread.kind === "lane") {
      return goalError(400, "LANE_THREAD_FORBIDDEN", "协作泳道会话不能直接创建目标，请在主会话中创建");
    }
    const ownerBot = host.botForThread(thread);
    if (!ownerBot) return goalError(409, "UNKNOWN_OWNER_BOT", "会话绑定的机器人不存在或已被删除，拒绝创建目标");
    if (host.query<Row>("SELECT id FROM goals WHERE thread_id = ? AND status NOT IN ('completed','failed','cancelled')", threadId).length > 0) {
      return jsonResponse({ error: "当前会话已有未完成目标，请先完成或取消" }, 409);
    }
    if (thread.activeTurnId || host.hasQueuedTurns(threadId)) {
      return jsonResponse({ error: "当前会话有任务正在运行或排队，请先等待或停止" }, 409);
    }
    const budgetCheck = parseTaskBudget(record.budget);
    if (!budgetCheck.ok) {
      return goalError(400, budgetCheck.code, budgetCheck.reason);
    }
    const reqBudget = budgetCheck.value;
    let draft;
    try {
      const normalizedInput = reqBudget?.maxAttempts !== undefined
        ? { ...record, maxAttempts: reqBudget.maxAttempts }
        : body;
      draft = parseGoalInput(normalizedInput);
    } catch (error) {
      return goalError(400, "INVALID_STEPS", error instanceof Error ? error.message : String(error));
    }
    const ctxCheck = validateGoalExecutionContext(host, { threadId: thread.id, botId: ownerBot.id }, draft.steps);
    if (!ctxCheck.ok) {
      return goalError(ctxCheck.status, ctxCheck.code, ctxCheck.reason);
    }
    const boostMode = record.boostMode === true;
    const maxReplans = reqBudget?.maxReplans ?? Math.min(boostMode ? 20 : 5, Math.max(0, Math.floor(asNumber(record.maxReplans, boostMode ? 10 : 1))));
    const maxPlanTurns = Math.min(boostMode ? 20 : 5, Math.max(0, Math.floor(asNumber(record.maxPlanTurns, boostMode ? 10 : 1))));
    const maxTotalAttempts = reqBudget?.maxTotalAttempts ?? Math.min(boostMode ? 500 : 50, Math.max(1, Math.floor(asNumber(record.maxTotalAttempts, boostMode ? 100 : 6))));
    const rawMaxModelTurns = reqBudget?.maxModelTurns ?? record.maxModelTurns;
    let maxModelTurns: number | null = null;
    if (rawMaxModelTurns !== undefined && rawMaxModelTurns !== null) {
      const parsedModelTurns = Number(rawMaxModelTurns);
      if (!Number.isInteger(parsedModelTurns) || parsedModelTurns < 1 || parsedModelTurns > 10_000) {
        return goalError(400, "INVALID_BUDGET", "maxModelTurns 必须是 1..10000 的整数");
      }
      maxModelTurns = parsedModelTurns;
    }
    const now = Date.now();
    const goalId = crypto.randomUUID();
    host.sql.exec(
      `INSERT INTO goals(id, thread_id, owner_bot_id, title, objective, acceptance, checks_json, status, current_attempt, max_attempts,
         max_replans, replan_count, max_plan_turns, plan_turns_used, max_total_attempts, total_attempts, max_model_turns, boost_mode, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'running', 0, ?, ?, 0, ?, 0, ?, 0, ?, ?, ?, ?)`,
      goalId,
      threadId,
      ownerBot.id,
      draft.title,
      draft.objective,
      draft.acceptance,
      JSON.stringify(draft.checks),
      draft.maxAttempts,
      maxReplans,
      maxPlanTurns,
      maxTotalAttempts,
      maxModelTurns,
      boostMode ? 1 : 0,
      now,
      now,
    );
    draft.steps.forEach((step, index) => {
      host.sql.exec(
        `INSERT INTO goal_steps(id, goal_id, owner_bot_id, workspace, access_mode, resources_json, required_capabilities_json, seq, title, instruction, acceptance, checks_json, depends_on, status, attempt, max_attempts, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
        crypto.randomUUID(),
        goalId,
        step.ownerBotId ?? ownerBot.id,
        step.workspace ?? null,
        step.accessMode === "write" ? "write" : "readonly",
        step.resources && step.resources.length > 0 ? JSON.stringify(step.resources) : null,
        step.requiredCapabilities && step.requiredCapabilities.length > 0 ? JSON.stringify(step.requiredCapabilities) : null,
        index + 1,
        step.title,
        step.instruction,
        step.acceptance,
        JSON.stringify(step.checks),
        JSON.stringify(step.dependsOn),
        step.maxAttempts,
        now,
      );
    });
    recordGoalEvent(host, goalId, undefined, "goal.created", { title: draft.title, steps: draft.steps.length });
    publishGoal(host, goalId);
    void dispatchGoal(host, goalId);
    return jsonResponse({ goal: goalById(host, goalId) }, 201);
  } catch (error) {
    return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400);
  }
}

/**
 * P2：在同一个同步事务内领取步骤并扣减目标生命周期预算。
 * 预算不足或步骤已被领取时 rowsWritten 为 0，调用方不得派发。
 */
export function claimStepDispatch(
  host: GoalHost,
  input: {
    goalId: string;
    stepId: string;
    attempt: number;
    turnId: string;
    laneThreadId: string;
    slotId: string;
    inputVersion: number;
    inputJson: string;
    workspace?: string;
    accessMode: "readonly" | "write";
    resources?: string[];
    workspaceBase?: string;
    daemonId: string;
    leaseEpoch: number;
    now: number;
  },
): { ok: true } | { ok: false; code: string; reason: string } {
  let outcome: { ok: true } | { ok: false; code: string; reason: string } = {
    ok: false,
    code: "CLAIM_FAILED",
    reason: "步骤领取事务未完成",
  };
  host.transactionSync(() => {
    const goalRow = host.one<Row>("SELECT total_attempts, max_total_attempts FROM goals WHERE id = ?", input.goalId);
    if (!goalRow) {
      outcome = { ok: false, code: "GOAL_MISSING", reason: "目标不存在" };
      return;
    }
    const riskRow = host.one<Row>(
      "SELECT 1 AS hit FROM goal_attempt_risks WHERE goal_id = ? AND revision > confirmed_revision LIMIT 1",
      input.goalId,
    );
    if (riskRow) {
      outcome = { ok: false, code: "UNCONFIRMED_SIDE_EFFECT_RISKS", reason: "存在未确认的潜在副作用风险，拒绝派发新轮次" };
      return;
    }
    const total = asNumber(goalRow.total_attempts);
    const max = asNumber(goalRow.max_total_attempts, 6);
    if (total >= max) {
      outcome = {
        ok: false,
        code: "ATTEMPT_BUDGET_EXHAUSTED",
        reason: `目标总执行尝试预算已耗尽（${total}/${max}），剩余步骤保持未开始`,
      };
      return;
    }
    const budgetReserve = reserveGoalBudgetTurnInTx(host.sql, {
      goalId: input.goalId,
      stepId: input.stepId,
      turnId: input.turnId,
      attempt: input.attempt,
      kind: "step",
      reason: "step_dispatch",
      now: input.now,
    });
    if (!budgetReserve.ok) {
      outcome = { ok: false, code: budgetReserve.code, reason: budgetReserve.reason };
      return;
    }
    const claimed = host.sql.exec(
      `UPDATE goal_steps SET status = 'running', attempt = ?, turn_id = ?, lane_thread_id = ?, slot_id = ?, input_version = ?,
         input_json = ?, workspace = COALESCE(?, workspace), workspace_base = COALESCE(?, workspace_base),
         access_mode = ?, resources_json = ?, daemon_id = ?, lease_epoch = ?,
         writeback_state = NULL, reviewed_attempt = NULL, review_decision = NULL, reviewed_at = NULL, reviewed_specs_digest = NULL,
         started_at = ?, ended_at = NULL,
         error = NULL, failure_class = NULL, result = NULL
       WHERE id = ? AND status = 'pending'`,
      input.attempt,
      input.turnId,
      input.laneThreadId,
      input.slotId,
      input.inputVersion,
      input.inputJson,
      input.workspace ?? null,
      input.workspaceBase ?? null,
      input.accessMode,
      input.resources && input.resources.length > 0 ? JSON.stringify(input.resources) : null,
      input.daemonId,
      input.leaseEpoch,
      input.now,
      input.stepId,
    );
    if (claimed.rowsWritten === 0) {
      outcome = { ok: false, code: "STEP_NOT_CLAIMABLE", reason: "步骤已不在待执行状态" };
      return;
    }
    host.sql.exec(
      `UPDATE goals SET total_attempts = total_attempts + 1, review_decision = NULL, reviewed_at = NULL, reviewed_evidence_digest = NULL,
         version = version + 1, updated_at = ? WHERE id = ?`,
      input.now,
      input.goalId,
    );
    outcome = { ok: true };
  });
  return outcome;
}

export async function startGoalStep(host: GoalHost, goal: GoalInfo, step: GoalStepInfo): Promise<boolean> {
  const attempt = step.attempt + 1;
  if (goal.totalAttempts >= goal.maxTotalAttempts) {
    markGoalBlocked(host, goal, step, `目标总执行尝试预算已耗尽（${goal.totalAttempts}/${goal.maxTotalAttempts}），等待人工处理`, "replan");
    return false;
  }
  if (attempt > step.maxAttempts) {
    markGoalBlocked(host, goal, step, "步骤重试预算已用尽，需要重新规划", "replan");
    return false;
  }
  if (goal.budgetSummary?.remaining !== null && goal.budgetSummary?.remaining !== undefined && goal.budgetSummary.remaining <= 0) {
    markGoalBlocked(host, goal, step, `目标模型轮次预算已耗尽（${goal.budgetSummary.used}/${goal.budgetSummary.maxModelTurns}），等待人工处理`, "replan");
    return false;
  }
  // P1：派发前解析负责 bot 与独立工作线程；任何一项不可信都不写轮次。
  const goalThread = host.thread(goal.threadId);
  const ownerBotId = step.ownerBotId ?? goal.botId ?? goalThread?.botId;
  const ownerBot = ownerBotId ? host.botById(ownerBotId) : undefined;
  if (!ownerBot) {
    markGoalBlocked(host, goal, step, "步骤负责机器人不存在或已被删除，拒绝派发", "replan");
    recordGoalEvent(host, goal.id, step.id, "step.owner_rejected", { reason: "owner_missing" });
    return false;
  }
  // P4：成员被移出房间后，后续派发立即拒绝；不启动任何 ACP 轮次。
  if (goalThread?.roomId && !host.isRoomMember(goalThread.roomId, ownerBot.id)) {
    markGoalBlocked(host, goal, step, "步骤负责机器人已被移出房间（ROOM_MEMBER_REMOVED），拒绝派发", "replan");
    recordGoalEvent(host, goal.id, step.id, "step.owner_rejected", { reason: "room_member_removed" });
    return false;
  }
  const lane = ensureLaneThread(host, goal, step, ownerBot);
  if (!lane.ok) {
    markGoalBlocked(host, goal, step, `步骤工作线程不可用（${lane.code}）：${lane.reason}`, "replan");
    recordGoalEvent(host, goal.id, step.id, "step.lane_rejected", { code: lane.code });
    return false;
  }
  // 只有已验收回执与可重算哈希的产物才能进入下一步；失败时目标阻塞且不派发。
  const dependency = dependencyPackageFor(host, goal, step);
  if (!dependency.ok) {
    // P5：跨机产物哈希/引用核验失败是明确终端，单独标记，不能和普通阻塞混在一起。
    if (dependency.code.startsWith("ARTIFACT_")) {
      blockStepForArtifact(host, goal, step, dependency.code, dependency.reason);
      return false;
    }
    markGoalBlocked(host, goal, step, `依赖结果未通过校验（${dependency.code}）：${dependency.reason}`, "replan");
    recordGoalEvent(host, goal.id, step.id, "step.dependency_rejected", { code: dependency.code });
    return false;
  }
  const accessMode = step.accessMode === "write" ? "write" : "readonly";
  const roomForAccess = goalThread?.roomId ? host.room(goalThread.roomId) : undefined;
  if (accessMode === "write" && roomForAccess?.members.some((member) => member.botId === ownerBot.id && member.toolAccess === "readonly")) {
    markGoalBlocked(host, goal, step, "该成员在群内为只读，无法执行写入步骤", "replan");
    return false;
  }
  // P5：按步骤能力要求选定执行机；无匹配时保持 pending 并明确阻塞原因，绝不硬塞给主执行机。
  const target = host.resolveDaemonForStep(step.requiredCapabilities);
  if (!target) {
    markGoalBlocked(host, goal, step, `没有满足能力要求的在线执行机（${(step.requiredCapabilities ?? []).join("、") || "任意"}）`, "review");
    recordGoalEvent(host, goal.id, step.id, "step.daemon_unavailable", {
      requiredCapabilities: step.requiredCapabilities ?? [],
    });
    return false;
  }
  let dispatchWorkspace = step.workspace;
  let workspaceBase = step.workspaceBase;
  const reviewMerged = accessMode === "readonly" && nearestWriteDependencies(goal, step).some(parent => parent.writebackState !== "applied");
  if (accessMode === "write" || reviewMerged) {
    // P3：写步骤必须先拿到独立隔离工作区；准备/合并失败时保持 pending 不派发。
    const prepared = await prepareWriteStepWorkspace(host, goal, step, attempt, target);
    if (!prepared.ok) {
      markGoalBlocked(host, goal, step, `步骤隔离工作区未就绪（${prepared.code}）：${prepared.reason}`, "replan");
      recordGoalEvent(host, goal.id, step.id, "step.workspace_rejected", { code: prepared.code, reason: prepared.reason });
      return false;
    }
    dispatchWorkspace = prepared.workspace;
    workspaceBase = prepared.workspaceBase;
  }
  const turnId = crypto.randomUUID();
  const idempotencyKey = `${goal.id}:${step.id}:${attempt}`;
  const inputVersion = (step.inputVersion ?? 0) + 1;
  const now = Date.now();
  const leaseEpoch = (step.leaseEpoch ?? 0) + 1;
  // 新尝试开始后，旧尝试的 pending 探针回执一律作废，不能推进当前步骤。
  host.sql.exec(
    "UPDATE goal_verifications SET status = 'unverifiable', code = 'SUPERSEDED', verified_at = ? WHERE goal_id = ? AND step_id = ? AND status = 'pending'",
    now, goal.id, step.id,
  );
  // P2：领取步骤与扣减 totalAttempts 在同一同步事务内完成；预算只够一步时另一个保持未开始。
  const slotId = `lane:${lane.thread.id}`;
  const claim = claimStepDispatch(host, {
    goalId: goal.id,
    stepId: step.id,
    attempt,
    turnId,
    laneThreadId: lane.thread.id,
    slotId,
    inputVersion,
    inputJson: JSON.stringify(dependency.refs),
    workspace: dispatchWorkspace,
    accessMode,
    resources: step.resources,
    workspaceBase,
    daemonId: target.daemonId,
    leaseEpoch,
    now,
  });
  if (!claim.ok) {
    if (claim.code === "ATTEMPT_BUDGET_EXHAUSTED" || claim.code === "MODEL_TURN_BUDGET_EXHAUSTED") {
      markGoalBlocked(host, goal, step, claim.reason, "replan");
    } else if (claim.code === "UNCONFIRMED_SIDE_EFFECT_RISKS") {
      markGoalBlocked(host, goal, step, claim.reason, "retry");
    } else {
      recordGoalEvent(host, goal.id, step.id, "step.claim_rejected", { code: claim.code, reason: claim.reason });
    }
    return false;
  }
  updateGoalFields(host, goal.id, {
    status: "running",
    current_step_id: step.id,
    current_attempt: attempt,
    next_action_at: null,
    block_reason: null,
    recommended_action: null,
    last_error: null,
  });
  recordGoalEvent(host, goal.id, step.id, "step.dispatched", {
    attempt,
    ownerBotId: ownerBot.id,
    laneThreadId: lane.thread.id,
    slotId,
    readonly: accessMode !== "write",
    accessMode,
    resources: step.resources ?? [],
    workspace: dispatchWorkspace ?? null,
    inputVersion,
    dependencies: dependency.refs.map((item) => item.stepId),
  });
  publishGoal(host, goal.id);
  // 记忆只取该 lane thread 所属 bot 的 global + 该线程记忆，绝不带入其他 bot。
  const searchOutcome = searchVisibleMemoriesForThread(host, {
    threadId: lane.thread.id,
    executingBotId: ownerBot.id,
    query: `${goal.objective}\n${step.instruction}`,
    entry: "goal_step",
  });
  const memories = searchOutcome.selected;
  const stepBasePrompt = buildStepPrompt(goal, step, goal.steps.length, memories, step.checkpoint, dependency.prompt);
  const roomAnnouncement = roomForAccess?.settings?.announcement
    ? buildRoomAnnouncementBlock({
        id: roomForAccess.id,
        title: roomForAccess.title,
        role: ownerBot.id === roomForAccess.coordinatorBotId ? "coordinator" : "member",
        announcement: roomForAccess.settings.announcement,
        visibleMembers: [],
      })
    : "";
  const ownerCaps = resolveHostEngineCapabilities(host, ownerBot.model);
  const externalStepCtx =
    roomForAccess?.settings?.externalAgentStepContext &&
    !ownerCaps.memorySearch
      ? `[任务全局背景]\n所属群聊：${roomForAccess.title}\n总目标：${goal.title}\n验收要求：${goal.acceptance}`
      : "";
  const prompt = [roomAnnouncement, externalStepCtx, stepBasePrompt].filter(Boolean).join("\n\n");
  const display = `【目标：${goal.title}】步骤 ${step.seq}/${goal.steps.length}：${step.title}（执行：${ownerBot.name}）\n${step.instruction}`;
  const result = host.createTurn(lane.thread.id, display, {
    turnId,
    prompt,
    goalId: goal.id,
    stepId: step.id,
    attempt,
    idempotencyKey,
    memoryQuery: goal.objective,
    memorySelection: { selected: memories, recallTrace: searchOutcome.recallTrace },
    slotId,
    readonly: accessMode !== "write",
    daemonId: target.daemonId,
    connectionEpoch: target.connectionEpoch,
    leaseEpoch,
    ...(dispatchWorkspace === undefined ? {} : { cwd: dispatchWorkspace }),
    ...(dependency.refs.length === 0 ? {} : { dependencyResults: dependency.refs }),
    ...(dependency.artifacts.length === 0 ? {} : { inputArtifacts: dependency.artifacts }),
    budget: buildTaskBudgetSnapshot(goal),
  });
  if (!result.ok) {
    settleGoalBudgetTurn(host, {
      goalId: goal.id,
      turnId,
      attempt,
      kind: "step",
      nextState: "released",
      reason: `create_turn_failed:${result.code ?? "error"}`,
      now: Date.now(),
    });
    updateStepFields(host, step.id, { status: "failed", error: result.error, failure_class: "before_accept", ended_at: Date.now() });
    const refreshed = goalById(host, goal.id);
    const failedStep = goalStepById(host, step.id);
    if (refreshed && failedStep) handleGoalFailure(host, refreshed, failedStep, "before_accept", result.error);
    return false;
  }
  return true;
}

export async function dispatchGoal(host: GoalHost, goalId: string): Promise<void> {
  const goal = goalById(host, goalId);
  if (!goal || TERMINAL_GOALS.includes(goal.status)) return;
  if (["result_unknown", "blocked", "waiting_review", "planning"].includes(goal.status)) return;
  if (unresolvedRisksForGoal(host, goalId).length > 0) {
    updateGoalFields(host, goalId, {
      status: "blocked", current_step_id: null, next_action_at: null,
      block_reason: "目标存在未确认的潜在副作用风险，需人工确认后才能继续派发", recommended_action: "retry",
    });
    recordGoalEvent(host, goalId, undefined, "goal.blocked", { reason: "unconfirmed_side_effect_risks" });
    publishGoal(host, goalId);
    return;
  }
  const goalThread = host.thread(goal.threadId);
  const goalBot = goalThread ? host.botForThread(goalThread) : undefined;
  const roomRevoked = Boolean(goalThread?.roomId && goalBot && !host.isRoomMember(goalThread.roomId, goalBot.id));
  if (!goalThread || !goalBot || roomRevoked || (goal.botId && goal.botId !== goalBot.id)) {
    updateGoalFields(host, goalId, {
      status: "blocked",
      current_step_id: null,
      next_action_at: null,
      block_reason: roomRevoked
        ? "目标所属机器人已被移出房间（ROOM_MEMBER_REMOVED），拒绝派发"
        : "目标绑定的机器人不存在或与会话不一致，拒绝派发",
      recommended_action: "cancel",
    });
    recordGoalEvent(host, goalId, undefined, "goal.blocked", { reason: roomRevoked ? "room_member_removed" : "bot_unresolved" });
    publishGoal(host, goalId);
    return;
  }
  const steps = goal.steps;
  if (steps.length === 0) {
    updateGoalFields(host, goalId, { status: "blocked", block_reason: "目标没有可执行步骤", recommended_action: "replan" });
    publishGoal(host, goalId);
    return;
  }
  if (steps.every((step) => step.status === "completed" || step.status === "skipped")) {
    finalizeGoal(host, goalId);
    return;
  }
  const blocking = blockingDependency(steps);
  if (blocking) {
    markGoalBlocked(host, goal, blocking.step, blocking.reason, "replan");
    recordGoalEvent(host, goalId, blocking.step.id, "goal.blocked", { reason: blocking.reason });
    return;
  }
  const ready = readySteps(steps);
  const executing = slotOccupyingSteps(steps);
  if (ready.length === 0) {
    if (executing.length > 0) return;
    if (steps.some((step) => step.status === "verifying")) return;
    const reviewStep = steps.find((step) => step.status === "waiting_review");
    if (reviewStep) {
      if (goal.status !== "waiting_review") {
        updateGoalFields(host, goalId, {
          status: "waiting_review", current_step_id: reviewStep.id, next_action_at: null,
          block_reason: "步骤已完成，等待人工验收", recommended_action: "review",
        });
        publishGoal(host, goalId);
      }
      return;
    }
    updateGoalFields(host, goalId, {
      status: "blocked",
      current_step_id: null,
      next_action_at: null,
      block_reason: "没有可执行的下一步，可能是依赖关系阻塞",
      recommended_action: "replan",
    });
    recordGoalEvent(host, goalId, undefined, "goal.blocked", { reason: "no_ready_step" });
    publishGoal(host, goalId);
    return;
  }
  if (!host.daemonStatus().online) {
    if (executing.length > 0) return;
    updateGoalFields(host, goalId, {
      status: "waiting_daemon",
      current_step_id: ready[0]!.id,
      next_action_at: Date.now() + 5000,
      block_reason: "本地 daemon 离线，目标已排队等待上线",
      recommended_action: null,
    });
    publishGoal(host, goalId);
    await host.scheduleAlarm();
    return;
  }
  // P2：按槽位容量派发所有依赖已满足、且互不依赖的步骤；currentStepId 不再充当单活动步骤权威。
  let dispatched = 0;
  for (const candidate of ready) {
    const current = goalById(host, goalId);
    if (!current || TERMINAL_GOALS.includes(current.status)) return;
    if (["result_unknown", "blocked", "waiting_review", "planning"].includes(current.status)) return;
    const active = slotOccupyingSteps(current.steps);
    if (active.length >= MAX_EXECUTION_SLOTS) break;
    // P3：资源互斥；任一活动步骤占用相同规整键时，候选保持 pending，不并发派发。
    const candidateResources = candidate.resources ?? [];
    if (candidateResources.length > 0 && active.some((item) =>
      resourceKeysIntersect(item.resources ?? [], candidateResources))) {
      recordGoalEvent(host, goalId, candidate.id, "step.resource_wait", { resources: candidateResources });
      continue;
    }
    const ownerId = candidate.ownerBotId ?? current.botId ?? goalThread.botId;
    const ownerActive = active.filter((step) => (step.ownerBotId ?? current.botId ?? goalThread.botId) === ownerId);
    if (ownerActive.length >= MAX_EXECUTION_SLOTS_PER_BOT) continue;
    if (current.totalAttempts >= current.maxTotalAttempts) break;
    if (current.budgetSummary?.remaining !== null && current.budgetSummary?.remaining !== undefined && current.budgetSummary.remaining <= 0) break;
    const fresh = current.steps.find((step) => step.id === candidate.id);
    if (!fresh || fresh.status !== "pending") continue;
    if (!(await startGoalStep(host, current, fresh))) return;
    dispatched += 1;
  }
  if (dispatched === 0) {
    const current = goalById(host, goalId);
    if (!current || TERMINAL_GOALS.includes(current.status)) return;
    const stillActive = slotOccupyingSteps(current.steps);
    const waiting = current.steps.some((step) =>
      ["running", "waiting_approval", "verifying", "waiting_review"].includes(step.status));
    if (!waiting && stillActive.length === 0) {
      const attemptExhausted = current.totalAttempts >= current.maxTotalAttempts;
      const modelExhausted = current.budgetSummary?.remaining !== null && current.budgetSummary?.remaining !== undefined && current.budgetSummary.remaining <= 0;
      const budgetExhausted = attemptExhausted || modelExhausted;
      updateGoalFields(host, goalId, {
        status: "blocked",
        current_step_id: null,
        next_action_at: null,
        block_reason: modelExhausted
          ? `目标模型轮次预算已耗尽（${current.budgetSummary!.used}/${current.budgetSummary!.maxModelTurns}），剩余步骤保持未开始`
          : attemptExhausted
            ? `目标总执行尝试预算已耗尽（${current.totalAttempts}/${current.maxTotalAttempts}），剩余步骤保持未开始`
            : "没有可执行的下一步，可能是依赖关系阻塞",
        recommended_action: "replan",
      });
      recordGoalEvent(host, goalId, undefined, "goal.blocked", {
        reason: modelExhausted ? "model_turn_budget_exhausted" : attemptExhausted ? "attempt_budget_exhausted" : "no_ready_step",
      });
      publishGoal(host, goalId);
    }
  }
}

export function handleGoalFailure(
  host: GoalHost,
  goal: GoalInfo,
  step: GoalStepInfo,
  failureClass: FailureClass,
  error: string,
  hasSideEffectsHint = false,
): void {
  const turnHasTools = step.turnId ? hasTurnToolEvidence(host, step.turnId, step) : false;
  const mayMutateTools = step.accessMode === "write" && turnHasTools;
  const hasSideEffects = hasSideEffectsHint || failureClass === "after_accept" || failureClass === "unknown" || mayMutateTools;
  const action = decideFailure({
    failureClass,
    attempt: step.attempt,
    maxAttempts: step.maxAttempts,
    hasSideEffects,
  });
  if (action === "retry") {
    if (unresolvedRisksForGoal(host, goal.id).length > 0) {
      markGoalBlocked(host, goal, step, `目标存在未确认的潜在副作用风险，拒绝自动重试：${error}`, "retry");
      return;
    }
    if (goal.totalAttempts >= goal.maxTotalAttempts) {
      markGoalBlocked(host, goal, step, `目标总执行尝试预算已耗尽（${goal.totalAttempts}/${goal.maxTotalAttempts}），等待人工处理`, "replan");
      return;
    }
    if (goal.budgetSummary?.remaining !== null && goal.budgetSummary?.remaining !== undefined && goal.budgetSummary.remaining <= 0) {
      markGoalBlocked(host, goal, step, `目标模型轮次预算已耗尽（${goal.budgetSummary.used}/${goal.budgetSummary.maxModelTurns}），等待人工处理`, "replan");
      return;
    }
    const delay = retryDelayMs(step.attempt);
    updateStepFields(host, step.id, {
      status: "pending",
      error,
      failure_class: failureClass,
      ended_at: Date.now(),
    });
    updateGoalFields(host, goal.id, {
      status: "waiting_retry",
      current_step_id: step.id,
      next_action_at: Date.now() + delay,
      block_reason: `第 ${step.attempt} 次尝试失败，${Math.round(delay / 1000)} 秒后重试`,
      recommended_action: "retry",
      last_error: error,
    });
    recordGoalEvent(host, goal.id, step.id, "step.retry_scheduled", { attempt: step.attempt, failureClass, delay });
    publishGoal(host, goal.id);
    void host.scheduleAlarm();
    return;
  }
  if (action === "replan") {
    const safeBranch = failureClass === "before_accept" || (failureClass === "verification_failed" && !hasSideEffects);
    const plannerUnavailable = safeBranch ? plannerUnavailableReason(host, goal) : undefined;
    if (safeBranch && !plannerUnavailable) {
      startPlannerTurn(host, goal, step, error, failureClass);
    } else {
      const reason = safeBranch
        ? `步骤失败且重试预算用尽；${plannerUnavailable ?? "自动重规划不可用"}：${error}`
        : `步骤失败且重试预算用尽：${error}`;
      markGoalBlocked(host, goal, step, reason, "replan");
    }
    return;
  }
  // review: the step may have produced side effects. Never auto-retry a result we cannot prove.
  const isUncertain = failureClass === "after_accept" || failureClass === "unknown";
  updateStepFields(host, step.id, {
    status: isUncertain ? "result_unknown" : "failed",
    error,
    failure_class: failureClass,
    reviewed_attempt: null,
    review_decision: null,
    reviewed_at: null,
    reviewed_specs_digest: null,
    ended_at: Date.now(),
  });
  updateGoalFields(host, goal.id, {
    status: isUncertain ? "result_unknown" : "blocked",
    current_step_id: step.id,
    next_action_at: null,
    block_reason: isUncertain ? `步骤结果不确定，需人工确认后重试或重规划：${error}` : `步骤验收未通过且可能已产生副作用，需人工确认后处理：${error}`,
    recommended_action: isUncertain ? "replan" : "review",
    last_error: error,
  });
  recordGoalEvent(host, goal.id, step.id, "step.result_unknown", { failureClass, error });
  haltSiblings(host, goal, error, step.id);
  publishGoal(host, goal.id);
}

export function handleLateGoalTurnEndRisk(
  host: GoalHost,
  goal: GoalInfo,
  turn: TurnInfo,
  message: Extract<DaemonToCloud, { type: "turn.end" }>,
): void {
  if (!turn.stepId || TERMINAL_GOALS.includes(goal.status)) return;
  const step = goalStepById(host, turn.stepId);
  if (!step) return;
  if (turn.status === "completed") {
    const endTraceRow = host.one<Row>(
      "SELECT payload_json FROM trace_events WHERE turn_id = ? AND key = 'turn:end' LIMIT 1",
      turn.id,
    );
    let recordedToolEvents = 0;
    if (endTraceRow?.payload_json) {
      try {
        const parsed = JSON.parse(asString(endTraceRow.payload_json)) as Record<string, unknown>;
        if (typeof parsed.toolEvents === "number" && Number.isFinite(parsed.toolEvents)) {
          recordedToolEvents = parsed.toolEvents;
        }
      } catch { /* ignore */ }
    }
    if (
      message.status === "completed"
      && (!message.failureClass || message.failureClass === "none")
      && (message.toolEvents ?? 0) <= recordedToolEvents
    ) {
      return;
    }
  }
  const turnAttempt = turn.attempt;
  const targetAttempt = typeof turnAttempt === "number" && Number.isInteger(turnAttempt) && turnAttempt >= 1
    ? turnAttempt
    : Math.max(1, step.attempt);
  const turnEvidence = collectTurnRiskEvidence(host, turn.id, {
    failureClass: message.failureClass,
    toolEvents: message.toolEvents,
  });
  const lateRisks = new Set<string>(turnEvidence.reasons);
  if (typeof turnAttempt !== "number" || !Number.isInteger(turnAttempt) || turnAttempt < 1) {
    lateRisks.add("turn_attempt_missing");
  }
  if (message.status === "failed") {
    if (message.failureClass === "after_accept") lateRisks.add("late_failure_after_accept");
    else if (message.failureClass === "unknown" || !message.failureClass) lateRisks.add("late_failure_unknown");
    else if (message.failureClass === "before_accept" && !(message.promptSubmitted === false && message.producedOutput === false && turnEvidence.reasons.length === 0)) {
      lateRisks.add("late_failure_uncertain");
    }
  } else if (message.status === "cancelled") {
    if (!(message.promptSubmitted === false && message.producedOutput === false && turnEvidence.reasons.length === 0)) {
      lateRisks.add("late_cancelled_uncertain");
    }
  } else if (message.status === "completed") {
    if (turnEvidence.reasons.length > 0 || !(message.promptSubmitted === false && message.producedOutput === false)) {
      lateRisks.add("late_completion_unaccepted");
    }
  }
  if (lateRisks.size === 0) return;
  const evidenceKeys = new Set<string>(turnEvidence.evidenceKeys);
  if (typeof turnAttempt !== "number" || !Number.isInteger(turnAttempt) || turnAttempt < 1) {
    evidenceKeys.add(`turn_attempt_missing:${turn.id}`);
  }
  evidenceKeys.add(turnEndEvidenceKey(turn.id, message.status, message));
  const recorded = recordAttemptRisk(host, goal.id, step.id, targetAttempt, turn.id, [...lateRisks], {
    evidenceKeys: [...evidenceKeys],
  });
  if (!recorded) return;
  const refreshedGoal = goalById(host, goal.id);
  if (refreshedGoal && ["running", "waiting_approval", "waiting_verification", "waiting_review", "waiting_retry", "waiting_daemon"].includes(refreshedGoal.status)) {
    const reason = "历史或已取消轮次收到迟到副作用风险证据，已拦截后续派发，需人工确认";
    updateGoalFields(host, goal.id, {
      status: "blocked",
      next_action_at: null,
      recommended_action: "retry",
      block_reason: reason,
    });
    haltSiblings(host, refreshedGoal, reason, undefined);
  }
  const eventKind = goal.status === "result_unknown" || goal.status === "blocked"
    ? "step.sibling_late_result_after_halt"
    : "step.late_attempt_result";
  recordGoalEvent(host, goal.id, step.id, eventKind, {
    turnId: turn.id,
    attempt: targetAttempt,
    status: message.status,
    failureClass: message.failureClass ?? null,
    risks: [...lateRisks],
    lateAfterTerminalTurn: true,
  });
  publishGoal(host, goal.id);
}

export async function resumeGoals(host: GoalHost): Promise<void> {
  retryPendingVerifications(host);
  retryPendingWritebacks(host);
  host.processApprovalDeadlines();
  const rows = host.query<Row>("SELECT id FROM goals WHERE status = 'waiting_daemon'");
  for (const row of rows) {
    updateGoalFields(host, asString(row.id), { next_action_at: Date.now() });
    void dispatchGoal(host, asString(row.id));
  }
  // P2：重启后可能还有未派发的就绪步骤（例如两个槽中一个已完成）；按当前槽位容量续派。
  const runningRows = host.query<Row>("SELECT id FROM goals WHERE status = 'running'");
  for (const row of runningRows) {
    void dispatchGoal(host, asString(row.id));
  }
  const planning = host.query<Row>("SELECT id FROM goals WHERE status = 'planning' AND plan_turn_id IS NULL");
  for (const row of planning) {
    updateGoalFields(host, asString(row.id), {
      status: "blocked",
      next_action_at: null,
      block_reason: "规划轮次已中断，规划预算已消耗，请人工重规划",
      recommended_action: "replan",
    });
    publishGoal(host, asString(row.id));
  }
  if (rows.length > 0 || planning.length > 0) await host.scheduleAlarm();
}

export async function processDueGoals(host: GoalHost): Promise<void> {
  const now = Date.now();
  host.processApprovalDeadlines(now);
  expirePendingVerifications(host);
  retryPendingWritebacks(host);
  const rows = host.query<Row>(
    "SELECT * FROM goals WHERE status IN ('waiting_retry','waiting_daemon') AND next_action_at IS NOT NULL AND next_action_at <= ? LIMIT 20",
    now,
  );
  for (const row of rows) {
    const goal = goalFromRow(host, row);
    if (!host.daemonStatus().online) {
      updateGoalFields(host, goal.id, { next_action_at: now + 5000 });
      publishGoal(host, goal.id);
      continue;
    }
    await dispatchGoal(host, goal.id);
  }
  const verifying = host.query<Row>(
    "SELECT id FROM goals WHERE status = 'waiting_verification' AND next_action_at IS NOT NULL AND next_action_at <= ? LIMIT 20",
    now,
  );
  for (const row of verifying) {
    const goal = goalById(host, asString(row.id));
    if (!goal) continue;
    const pending = host.one<Row>("SELECT id FROM goal_verifications WHERE goal_id = ? AND status = 'pending' LIMIT 1", goal.id);
    if (pending) {
      updateGoalFields(host, goal.id, { next_action_at: now + VERIFICATION_TIMEOUT_MS });
      publishGoal(host, goal.id);
    }
  }
  const stalePlans = host.query<Row>(
    "SELECT id, plan_turn_id FROM goals WHERE status = 'planning' AND next_action_at IS NOT NULL AND next_action_at <= ? LIMIT 20",
    now,
  );
  for (const row of stalePlans) {
    const turnId = row.plan_turn_id ? asString(row.plan_turn_id) : "";
    if (turnId) {
      host.sendToDaemon({ type: "turn.cancel", turnId });
      host.finishTurn(turnId, "failed", "规划轮次超时，候选计划作废（预算已保留）", undefined, { failureClass: "before_accept" });
    } else {
      updateGoalFields(host, asString(row.id), {
        status: "blocked",
        next_action_at: null,
        block_reason: "规划轮次已中断，规划预算已消耗，请人工重规划",
        recommended_action: "replan",
      });
      publishGoal(host, asString(row.id));
    }
  }
}

export function buildGoalEngineContext(host: GoalHost): GoalEngineContext {
  return {
    sql: host.sql,
    one: (q, ...b) => host.one(q, ...b),
    runTx: (fn) => host.runTx(fn),
    turn: (id) => host.turn(id),
    goal: (id) => goalById(host, id),
    goalStep: (id) => goalStepById(host, id),
    onPlanTurnFinished: (tId, s, err, opts) => onPlanTurnFinished(host, tId, s, err, opts),
    collectTurnRiskEvidence: (tId, extra) => collectTurnRiskEvidence(host, tId, extra),
    recordAttemptRisk: (gId, sId, a, tId, r, o) => recordAttemptRisk(host, gId, sId, a, tId, r, o),
    turnEndEvidenceKey: (tId, s, o) => turnEndEvidenceKey(tId, s, o),
    markGoalBlocked: (g, s, r, a) => markGoalBlocked(host, g, s, r, a),
    updateGoalFields: (gId, f) => updateGoalFields(host, gId, f),
    updateStepFields: (sId, f) => updateStepFields(host, sId, f),
    haltSiblings: (g, r, k) => haltSiblings(host, g, r, k),
    publishGoal: (gId) => publishGoal(host, gId),
    recordGoalEvent: (gId, sId, k, d) => recordGoalEvent(host, gId, sId, k, d),
    assistantMessage: (tId) => assistantMessage(host, tId),
    checkpointFor: (m, s, e) => checkpointFor(m, s, e),
    persistStepReceipt: (g, s, tId, st, m, cp) => persistStepReceipt(host, g, s, tId, st, m, cp),
    handleGoalFailure: (g, s, fc, err, h) => handleGoalFailure(host, g, s, fc, err, h),
    beginProbeVerification: (g, s, tId, a, p, sc) => beginProbeVerification(host, g, s, tId, a, p, sc),
    reconcileGoalReviewOrDispatch: (gId, pref) => reconcileGoalReviewOrDispatch(host, gId, pref),
    goalError: (st, c, e, ex) => goalError(st, c, e, ex),
    unresolvedRisksForGoal: (gId) => unresolvedRisksForGoal(host, gId),
    latestVerification: (gId, sId, a) => latestVerification(host, gId, sId, a),
    hasWriteDescendant: (g, s) => hasWriteDescendant(g, s),
    hasTurnToolEvidence: (tId, s, ex) => hasTurnToolEvidence(host, tId, s, ex),
    validateStepCompletionEvidence: (g) => validateStepCompletionEvidence(host, g),
    goalNonManualVerification: (g) => goalNonManualVerification(g),
    finalizeGoal: (gId) => finalizeGoal(host, gId),
  };
}
