import {
  normalizeChangeset,
  normalizeProbeSpecs,
  normalizeResourceKeys,
  probeSpecsDigest,
} from "../../../packages/protocol/src/index.ts";
import { resolveHostEngineCapabilities } from "./engine-capabilities.ts";
import type {
  FailureClass,
  GoalCandidatePlan,
  GoalInfo,
  GoalMetrics,
  GoalProbeResult,
  GoalProbeSpec,
  GoalStatus,
  GoalStepInfo,
  GoalStepStatus,
  GoalVerificationInfo,
  JsonObject,
  MessageInfo,
  StepChangesetEntry,
  StepInstructionInfo,
  ToolActivity,
  UsageInfo,
} from "../../../packages/protocol/src/index.ts";
import { TERMINAL_GOALS, asNumber, asString, jsonResponse, type Row } from "./do-utils.ts";
import {
  computeGoalMetrics,
  goalEvidenceDigest,
  normalizeChecks,
  parseCheckpoint,
  stepChecksDigest,
  verificationModeFor,
  verifyStepResult,
} from "./goals.ts";
import { sanitizeProbeMessage, sanitizeProbeResults, sanitizeVerificationCode } from "./probe-diagnostics.ts";
import { redactValue } from "./trace.ts";
import { ensureAttemptRisksBackfilled, unresolvedRisksForGoal } from "./goal-risks.ts";
import { getGoalBudgetSummary, resolveGoalMaxModelTurns } from "./goal-budget.ts";
import { DEFAULT_STEP_ACCESS_MODE, redactDiagnosticField, type GoalHost } from "./goal-types.ts";

export function goalError(
  status: number,
  code: string,
  error: string,
  extra: Record<string, unknown> = {},
): Response {
  return jsonResponse({ error, code, ...extra }, status);
}

export function verificationFromRow(row: Row): GoalVerificationInfo {
  let specs: GoalProbeSpec[] = [];
  let results: GoalProbeResult[] = [];
  try {
    specs = normalizeProbeSpecs(JSON.parse(asString(row.specs_json, "[]")));
  } catch { specs = []; }
  try {
    const parsed = JSON.parse(asString(row.results_json, "[]")) as unknown;
    if (Array.isArray(parsed)) results = sanitizeProbeResults(parsed as GoalProbeResult[]);
  } catch { results = []; }
  let changeset: StepChangesetEntry[] | undefined;
  if (row.changeset_json) {
    try {
      const parsed = normalizeChangeset(JSON.parse(asString(row.changeset_json)));
      // 详情接口不返回冻结内容；applyVerification 会直接从数据库读取完整变更集。
      changeset = parsed.length > 0 ? parsed.map(({ content: _content, ...rest }) => rest) : undefined;
    } catch { changeset = undefined; }
  }
  return {
    id: asString(row.id),
    goalId: asString(row.goal_id),
    stepId: row.step_id ? asString(row.step_id) : undefined,
    attempt: asNumber(row.attempt),
    turnId: row.turn_id ? asString(row.turn_id) : undefined,
    status: asString(row.status, "unverifiable") as GoalVerificationInfo["status"],
    specs,
    specsDigest: asString(row.specs_digest),
    results,
    daemonGeneration: row.daemon_generation === null || row.daemon_generation === undefined ? undefined : asNumber(row.daemon_generation),
    workspace: row.workspace ? asString(row.workspace) : undefined,
    ...(changeset === undefined ? {} : { changeset }),
    code: row.code ? sanitizeVerificationCode(asString(row.code)) : undefined,
    message: row.message ? sanitizeProbeMessage(asString(row.message), 500) : undefined,
    createdAt: asNumber(row.created_at),
    verifiedAt: row.verified_at ? asNumber(row.verified_at) : undefined,
  };
}

export function latestVerification(
  host: GoalHost,
  goalId: string,
  stepId: string | undefined,
  attempt?: number,
): GoalVerificationInfo | undefined {
  const row = stepId
    ? host.one<Row>(
      "SELECT * FROM goal_verifications WHERE goal_id = ? AND step_id = ? AND attempt = ? AND superseded = 0 ORDER BY created_at DESC, rowid DESC LIMIT 1",
      goalId, stepId, attempt ?? 0,
    )
    : host.one<Row>(
      "SELECT * FROM goal_verifications WHERE goal_id = ? AND step_id IS NULL AND superseded = 0 ORDER BY created_at DESC, rowid DESC LIMIT 1",
      goalId,
    );
  return row ? verificationFromRow(row) : undefined;
}

export function goalStepFromRow(host: GoalHost, row: Row): GoalStepInfo {
  let checks: GoalStepInfo["checks"] = { requireText: true };
  try { checks = JSON.parse(asString(row.checks_json, "{}")) as GoalStepInfo["checks"]; } catch { /* keep default */ }
  let dependsOn: number[] = [];
  try {
    const parsed = JSON.parse(asString(row.depends_on, "[]")) as unknown;
    if (Array.isArray(parsed)) dependsOn = parsed.filter((item): item is number => typeof item === "number");
  } catch { dependsOn = []; }
  let checkpoint: JsonObject | undefined;
  if (row.checkpoint_json) {
    try { checkpoint = JSON.parse(asString(row.checkpoint_json)) as JsonObject; } catch { checkpoint = undefined; }
  }
  let resources: string[] | undefined;
  if (row.resources_json) {
    try {
      const parsed = normalizeResourceKeys(JSON.parse(asString(row.resources_json)));
      resources = parsed.length > 0 ? parsed : undefined;
    } catch { resources = undefined; }
  }
  let changeset: StepChangesetEntry[] | undefined;
  if (row.changeset_json) {
    try {
      const parsed = normalizeChangeset(JSON.parse(asString(row.changeset_json)));
      // 列表/详情接口只回传路径与哈希；冻结内容保留在 Worker 产物里，避免 bootstrap 被大文件撑爆。
      changeset = parsed.length > 0 ? parsed.map(({ content: _content, ...rest }) => rest) : undefined;
    } catch { changeset = undefined; }
  }
  let instructions: StepInstructionInfo[] | undefined;
  if (row.instructions_json) {
    try {
      const parsed = JSON.parse(asString(row.instructions_json)) as unknown;
      if (Array.isArray(parsed)) {
        instructions = parsed.filter((item): item is StepInstructionInfo =>
          Boolean(item) && typeof item === "object"
          && typeof (item as StepInstructionInfo).id === "string"
          && typeof (item as StepInstructionInfo).text === "string"
          && typeof (item as StepInstructionInfo).createdAt === "number").slice(0, 20);
        if (instructions.length === 0) instructions = undefined;
      }
    } catch { instructions = undefined; }
  }
  let requiredCapabilities: string[] | undefined;
  if (row.required_capabilities_json) {
    try {
      const parsed = JSON.parse(asString(row.required_capabilities_json)) as unknown;
      if (Array.isArray(parsed) && parsed.length > 0) {
        requiredCapabilities = parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
      }
    } catch { requiredCapabilities = undefined; }
  }
  return {
    id: asString(row.id),
    goalId: asString(row.goal_id),
    ownerBotId: row.owner_bot_id ? asString(row.owner_bot_id) : undefined,
    slotId: row.slot_id ? asString(row.slot_id) : undefined,
    laneThreadId: row.lane_thread_id ? asString(row.lane_thread_id) : undefined,
    workspace: row.workspace ? asString(row.workspace) : undefined,
    workspaceBase: row.workspace_base === null || row.workspace_base === undefined ? undefined : asString(row.workspace_base),
    accessMode: row.access_mode === "write" ? "write" : DEFAULT_STEP_ACCESS_MODE,
    resources,
    ...(requiredCapabilities === undefined ? {} : { requiredCapabilities }),
    ...(row.daemon_id ? { daemonId: asString(row.daemon_id) } : {}),
    leaseEpoch: asNumber(row.lease_epoch, 0),
    writebackState: row.writeback_state ? asString(row.writeback_state) as GoalStepInfo["writebackState"] : undefined,
    changeset,
    instructions,
    inputVersion: row.input_version === null || row.input_version === undefined ? undefined : asNumber(row.input_version),
    receiptId: row.receipt_id ? asString(row.receipt_id) : undefined,
    seq: asNumber(row.seq),
    title: asString(row.title),
    instruction: asString(row.instruction),
    acceptance: asString(row.acceptance),
    checks,
    dependsOn,
    status: asString(row.status, "pending") as GoalStepStatus,
    attempt: asNumber(row.attempt),
    maxAttempts: asNumber(row.max_attempts, 2),
    turnId: row.turn_id ? asString(row.turn_id) : undefined,
    checkpoint,
    result: row.result ? asString(row.result) : undefined,
    error: row.error ? asString(row.error) : undefined,
    failureClass: row.failure_class ? asString(row.failure_class) as FailureClass : undefined,
    verificationMode: verificationModeFor(checks),
    verification: latestVerification(host, asString(row.goal_id), asString(row.id), asNumber(row.attempt)),
    reviewedAttempt: row.reviewed_attempt === null || row.reviewed_attempt === undefined ? undefined : asNumber(row.reviewed_attempt),
    reviewDecision: row.review_decision === "accept" || row.review_decision === "reject" ? row.review_decision : undefined,
    reviewedAt: row.reviewed_at === null || row.reviewed_at === undefined ? undefined : asNumber(row.reviewed_at),
    reviewedSpecsDigest: row.reviewed_specs_digest ? asString(row.reviewed_specs_digest) : undefined,
    startedAt: row.started_at ? asNumber(row.started_at) : undefined,
    endedAt: row.ended_at ? asNumber(row.ended_at) : undefined,
    updatedAt: asNumber(row.updated_at),
  };
}

export function goalSteps(host: GoalHost, goalId: string): GoalStepInfo[] {
  return host.query<Row>("SELECT * FROM goal_steps WHERE goal_id = ? ORDER BY seq", goalId)
    .map((row) => goalStepFromRow(host, row));
}

export function goalFromRow(host: GoalHost, row: Row, steps?: GoalStepInfo[]): GoalInfo {
  ensureAttemptRisksBackfilled(host);
  const unresolvedRisks = unresolvedRisksForGoal(host, asString(row.id));
  let checks: GoalInfo["checks"];
  try { checks = JSON.parse(asString(row.checks_json, "{}")) as GoalInfo["checks"]; } catch { checks = undefined; }
  let checkpoint: JsonObject | undefined;
  if (row.checkpoint_json) {
    try { checkpoint = JSON.parse(asString(row.checkpoint_json)) as JsonObject; } catch { checkpoint = undefined; }
  }
  let candidatePlan: GoalCandidatePlan | undefined;
  if (row.candidate_plan_json) {
    try {
      const parsed = JSON.parse(asString(row.candidate_plan_json)) as GoalCandidatePlan;
      if (parsed && typeof parsed.id === "string" && Array.isArray(parsed.steps)) candidatePlan = parsed;
    } catch { candidatePlan = undefined; }
  }
  const maxModelTurns = resolveGoalMaxModelTurns(row);
  const budgetSummary = getGoalBudgetSummary({ sql: host.sql }, asString(row.id), maxModelTurns);
  return {
    id: asString(row.id),
    threadId: asString(row.thread_id),
    botId: row.owner_bot_id ? asString(row.owner_bot_id) : undefined,
    title: asString(row.title),
    objective: asString(row.objective),
    acceptance: asString(row.acceptance),
    checks,
    status: asString(row.status, "blocked") as GoalStatus,
    version: asNumber(row.version),
    currentStepId: row.current_step_id ? asString(row.current_step_id) : undefined,
    currentAttempt: asNumber(row.current_attempt),
    maxAttempts: asNumber(row.max_attempts, 2),
    nextActionAt: row.next_action_at ? asNumber(row.next_action_at) : undefined,
    blockReason: row.block_reason ? asString(row.block_reason) : undefined,
    recommendedAction: row.recommended_action ? asString(row.recommended_action) as GoalInfo["recommendedAction"] : undefined,
    lastError: row.last_error ? asString(row.last_error) : undefined,
    checkpoint,
    steps: steps ?? goalSteps(host, asString(row.id)),
    maxReplans: asNumber(row.max_replans, 1),
    replanCount: asNumber(row.replan_count),
    maxPlanTurns: asNumber(row.max_plan_turns, 1),
    planTurnsUsed: asNumber(row.plan_turns_used),
    maxTotalAttempts: asNumber(row.max_total_attempts, 6),
    totalAttempts: asNumber(row.total_attempts),
    ...(maxModelTurns === null ? {} : { maxModelTurns }),
    budgetSummary,
    candidatePlan,
    goalVerification: latestVerification(host, asString(row.id), undefined),
    reviewDecision: row.review_decision === "accept" || row.review_decision === "reject" ? row.review_decision : undefined,
    reviewedAt: row.reviewed_at === null || row.reviewed_at === undefined ? undefined : asNumber(row.reviewed_at),
    reviewedEvidenceDigest: row.reviewed_evidence_digest ? asString(row.reviewed_evidence_digest) : undefined,
    ...(unresolvedRisks.length > 0 ? { unresolvedRisks } : {}),
    ...(asNumber(row.boost_mode, 0) === 1 ? { boostMode: true } : {}),
    createdAt: asNumber(row.created_at),
    updatedAt: asNumber(row.updated_at),
    completedAt: row.completed_at ? asNumber(row.completed_at) : undefined,
  };
}

export function goalById(host: GoalHost, id: string): GoalInfo | undefined {
  const row = host.one<Row>("SELECT * FROM goals WHERE id = ?", id);
  return row ? goalFromRow(host, row) : undefined;
}

export function listGoals(host: GoalHost, threadId?: string): GoalInfo[] {
  const rows = threadId
    ? host.query<Row>("SELECT * FROM goals WHERE thread_id = ? ORDER BY updated_at DESC LIMIT 50", threadId)
    : host.query<Row>("SELECT * FROM goals ORDER BY updated_at DESC LIMIT 50");
  return rows.map((row) => goalFromRow(host, row));
}

export function goalStepById(host: GoalHost, id: string): GoalStepInfo | undefined {
  const row = host.one<Row>("SELECT * FROM goal_steps WHERE id = ?", id);
  return row ? goalStepFromRow(host, row) : undefined;
}

export function defaultGoalOwnerBotId(host: GoalHost, goal: Pick<GoalInfo, "botId" | "threadId">): string {
  if (goal.botId) return goal.botId;
  const thread = host.thread(goal.threadId);
  return (thread ? host.botForThread(thread)?.id : undefined) ?? thread?.botId ?? "";
}

export function recordGoalEvent(
  host: GoalHost,
  goalId: string,
  stepId: string | undefined,
  kind: string,
  detail?: unknown,
): void {
  host.sql.exec(
    "INSERT INTO goal_events(goal_id, step_id, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)",
    goalId,
    stepId ?? null,
    kind,
    detail === undefined ? null : JSON.stringify(redactValue(detail)).slice(0, 4000),
    Date.now(),
  );
}

export function publishGoal(host: GoalHost, goalId: string): void {
  const goal = goalById(host, goalId);
  if (goal) host.publish("goal.upsert", { goal });
}

export function updateGoalFields(host: GoalHost, goalId: string, fields: Record<string, string | number | null>): void {
  const nextFields: Record<string, string | number | null> = { ...fields };
  if (nextFields.status !== undefined && nextFields.status !== "completed" && !("review_decision" in nextFields)) {
    nextFields.review_decision = null;
    nextFields.reviewed_at = null;
    nextFields.reviewed_evidence_digest = null;
  }
  const entries = Object.entries(nextFields).filter(([, value]) => value !== undefined);
  entries.push(["updated_at", Date.now()]);
  // 任何目标控制字段变更都推进版本；客户端拿旧版本提交人工重规划会被 CAS 拒绝。
  host.sql.exec(
    `UPDATE goals SET ${entries.map(([key]) => `${key} = ?`).join(", ")}, version = version + 1 WHERE id = ?`,
    ...entries.map(([key, value]) => redactDiagnosticField(key, value)),
    goalId,
  );
}

export function updateStepFields(host: GoalHost, stepId: string, fields: Record<string, string | number | null>): void {
  const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
  const now = Date.now();
  entries.push(["updated_at", now]);
  const controlChange = entries.some(([key]) =>
    ["status", "failure_class", "writeback_state", "reviewed_attempt", "review_decision", "reviewed_specs_digest", "turn_id", "receipt_id"].includes(key));
  host.runTx(() => {
    host.sql.exec(
      `UPDATE goal_steps SET ${entries.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ?`,
      ...entries.map(([key, value]) => redactDiagnosticField(key, value)),
      stepId,
    );
    if (controlChange) {
      const stepRow = host.one<Row>("SELECT goal_id FROM goal_steps WHERE id = ?", stepId);
      if (stepRow?.goal_id) {
        host.sql.exec(
          "UPDATE goals SET version = version + 1, review_decision = NULL, reviewed_at = NULL, reviewed_evidence_digest = NULL, updated_at = ? WHERE id = ? AND status NOT IN ('completed','failed','cancelled')",
          now,
          asString(stepRow.goal_id),
        );
      }
    }
  });
}

export function checkpointFor(message: MessageInfo, status: string, extra: JsonObject = {}): JsonObject {
  const parsed = parseCheckpoint(message.text);
  return {
    status,
    summary: asString(parsed?.summary, message.text.trim().slice(0, 1200)),
    evidence: parsed?.evidence ?? [],
    tools: message.tools.map((tool) => ({ id: tool.id, title: tool.title, kind: tool.kind, status: tool.status })).slice(0, 30),
    ...(parsed?.reason ? { reason: parsed.reason } : {}),
    ...extra,
  };
}

export function assistantMessage(host: GoalHost, turnId: string): MessageInfo {
  const row = host.one<Row>("SELECT * FROM messages WHERE turn_id = ? AND role = 'assistant'", turnId);
  return row ? host.messageFromRow(row) : {
    id: crypto.randomUUID(), threadId: "", turnId, role: "assistant", text: "", thought: "", tools: [], createdAt: Date.now(),
  };
}

/** 步骤的全部写入型祖先（传递闭包），用于三路集成取上游变更。 */
export function writeAncestors(goal: GoalInfo, step: GoalStepInfo): GoalStepInfo[] {
  const bySeq = new Map(goal.steps.map((item) => [item.seq, item]));
  const seen = new Set<string>();
  const queue = [...step.dependsOn];
  const result: GoalStepInfo[] = [];
  while (queue.length > 0) {
    const seq = queue.shift()!;
    const dependency = bySeq.get(seq);
    if (!dependency || seen.has(dependency.id)) continue;
    seen.add(dependency.id);
    queue.push(...dependency.dependsOn);
    if (dependency.accessMode === "write") result.push(dependency);
  }
  return result.sort((left, right) => left.seq - right.seq);
}

/** 只取“最近的”写入祖先：链式 A→B 只合并 B，避免把 A 的改动重复应用。 */
export function nearestWriteDependencies(goal: GoalInfo, step: GoalStepInfo): GoalStepInfo[] {
  const ancestors = writeAncestors(goal, step);
  const ancestorIds = new Set(ancestors.map((item) => item.id));
  return ancestors.filter((candidate) => {
    const candidateAncestors = writeAncestors(goal, candidate);
    return !candidateAncestors.some((item) => ancestorIds.has(item.id));
  });
}

/** 是否存在下游写步骤依赖本步骤：有则不能在这里直接回写主工作区。 */
export function hasWriteDescendant(goal: GoalInfo, step: GoalStepInfo): boolean {
  return goal.steps.some((candidate) =>
    candidate.id !== step.id
    && candidate.accessMode === "write"
    && writeAncestors(goal, candidate).some((item) => item.id === step.id));
}

export function validateGoalExecutionContext(
  host: GoalHost,
  goal: Pick<GoalInfo, "threadId" | "botId">,
  stepsToCheck: { ownerBotId?: string; accessMode?: string }[],
): { ok: true } | { ok: false; status: number; code: string; reason: string } {
  const goalThread = host.thread(goal.threadId);
  if (!goalThread) return { ok: false, status: 409, code: "CONTEXT_THREAD_MISSING", reason: "目标绑定的会话不存在" };
  if (goalThread.kind === "lane") {
    return { ok: false, status: 400, code: "LANE_THREAD_FORBIDDEN", reason: "协作泳道会话不能直接创建或执行目标，请在主会话中发起" };
  }
  const threadBot = host.botForThread(goalThread);
  if (!threadBot) return { ok: false, status: 409, code: "UNKNOWN_OWNER_BOT", reason: "目标所属会话的机器人不存在或已被删除" };
  if (goalThread.roomId && !host.isRoomMember(goalThread.roomId, threadBot.id)) {
    return { ok: false, status: 409, code: "ROOM_MEMBER_REMOVED", reason: "目标所属机器人已被移出房间" };
  }
  const room = goalThread.roomId ? host.room(goalThread.roomId) : undefined;
  for (const item of stepsToCheck) {
    const ownerId = item.ownerBotId ?? goal.botId ?? goalThread.botId;
    const ownerBot = host.botById(ownerId);
    if (!ownerBot) return { ok: false, status: 400, code: "UNKNOWN_OWNER_BOT", reason: "步骤指定的负责机器人不存在" };
    if (goalThread.roomId && !host.isRoomMember(goalThread.roomId, ownerBot.id)) {
      const removed = Boolean(host.one<Row>("SELECT room_id FROM room_members WHERE room_id = ? AND bot_id = ?", goalThread.roomId, ownerBot.id));
      return {
        ok: false,
        status: 409,
        code: removed ? "ROOM_MEMBER_REMOVED" : "UNKNOWN_ROOM_MEMBER",
        reason: removed ? "步骤负责机器人已被移出房间" : "步骤负责机器人不在房间成员中",
      };
    }
    const ownerCaps = resolveHostEngineCapabilities(host, ownerBot.model);
    if (!ownerCaps.goalSteps) {
      return { ok: false, status: 400, code: "MODEL_CAPABILITY_UNSUPPORTED", reason: "当前引擎不支持目标任务步骤执行，请切换支持目标执行的引擎" };
    }
    if (item.accessMode === "write" && room?.members.some((member) => member.botId === ownerId && member.toolAccess === "readonly")) {
      return { ok: false, status: 409, code: "ROOM_MEMBER_READONLY", reason: "步骤负责人在群内为只读" };
    }
  }
  return { ok: true };
}

export function validateStepCompletionEvidence(
  host: GoalHost,
  goal: GoalInfo,
): { ok: true } | { ok: false; code: string; reason: string; recommendedAction: "retry" | "replan" | "review" } {
  if (unresolvedRisksForGoal(host, goal.id).length > 0) {
    return { ok: false, code: "UNCONFIRMED_SIDE_EFFECT_RISKS", reason: "目标存在未确认的潜在副作用风险，不能标记完成", recommendedAction: "retry" };
  }
  if (goal.steps.length === 0) return { ok: false, code: "NO_STEPS", reason: "目标没有可执行步骤", recommendedAction: "replan" };
  if (!goal.steps.every((step) => step.status === "completed" || step.status === "skipped")) {
    return { ok: false, code: "INCOMPLETE_STEPS", reason: "仍有步骤未完成", recommendedAction: "replan" };
  }
  const completedSteps = goal.steps.filter((step) => step.status === "completed");
  if (completedSteps.length === 0) {
    return { ok: false, code: "NO_COMPLETED_STEPS", reason: "目标没有任何已完成的步骤，不能凭全跳过标记完成", recommendedAction: "replan" };
  }
  for (const step of completedSteps) {
    if (!Number.isInteger(step.attempt) || step.attempt < 1) {
      return { ok: false, code: "VERIFICATION_EVIDENCE_MISSING", reason: `步骤 ${step.seq} 缺少有效执行轮次与验收凭据`, recommendedAction: "replan" };
    }
    if (step.accessMode === "write") {
      if (!step.checks.probes?.length) {
        return { ok: false, code: "VERIFICATION_EVIDENCE_MISSING", reason: `写步骤 ${step.seq} 缺少独立文件探针配置`, recommendedAction: "replan" };
      }
      if (["pending", "conflict", "error"].includes(step.writebackState ?? "")) {
        return { ok: false, code: "WRITEBACK_NOT_READY", reason: `写步骤 ${step.seq} 主工作区回写尚未成功（${step.writebackState}）`, recommendedAction: "replan" };
      }
      const csRow = host.one<Row>("SELECT changeset_json FROM goal_steps WHERE id = ?", step.id);
      if (!csRow?.changeset_json) {
        return { ok: false, code: "VERIFICATION_EVIDENCE_MISSING", reason: `写步骤 ${step.seq} 缺少冻结变更集凭据`, recommendedAction: "replan" };
      }
      if (!hasWriteDescendant(goal, step) && (step.changeset?.length ?? 0) > 0 && step.writebackState !== "applied") {
        return { ok: false, code: "WRITEBACK_NOT_READY", reason: `写步骤 ${step.seq} 尚未完成主工作区回写`, recommendedAction: "replan" };
      }
    }
    if (step.checks.probes?.length) {
      const expectedDigest = probeSpecsDigest(normalizeChecks(step.checks).probes ?? []);
      const latest = latestVerification(host, goal.id, step.id, step.attempt);
      if (!latest || latest.status !== "pass" || latest.specsDigest !== expectedDigest || (step.turnId && latest.turnId !== step.turnId)) {
        return { ok: false, code: "VERIFICATION_EVIDENCE_MISSING", reason: `步骤 ${step.seq} 缺少当前 attempt 的有效独立探针通过凭据`, recommendedAction: "replan" };
      }
      if (step.checks.manual) {
        const expectedChecks = stepChecksDigest(step.checks);
        if (step.reviewDecision !== "accept" || step.reviewedAttempt !== step.attempt || step.reviewedSpecsDigest !== expectedChecks) {
          return { ok: false, code: "MANUAL_REVIEW_REQUIRED", reason: `步骤 ${step.seq} 探针通过后仍缺少当前检查规格的人工验收凭据`, recommendedAction: "review" };
        }
      }
    } else {
      const expectedChecks = stepChecksDigest(step.checks);
      if (step.reviewDecision !== "accept" || step.reviewedAttempt !== step.attempt || step.reviewedSpecsDigest !== expectedChecks) {
        return { ok: false, code: "MANUAL_REVIEW_REQUIRED", reason: `步骤 ${step.seq} 未配置独立探针，缺少当前检查规格的人工验收凭据`, recommendedAction: "review" };
      }
    }
  }
  return { ok: true };
}

export function goalNonManualVerification(goal: GoalInfo): { ok: true } | { ok: false; reason: string } {
  if (!goal.checks) return { ok: true };
  const completedSteps = goal.steps.filter((step) => step.status === "completed");
  const combined = completedSteps.map((step) => step.result ?? "").join("\n\n");
  const checkpointTools = completedSteps.flatMap((step) => {
    const tools = step.checkpoint && Array.isArray((step.checkpoint as JsonObject).tools) ? (step.checkpoint as JsonObject).tools as unknown[] : [];
    return tools.flatMap((tool) => {
      if (!tool || typeof tool !== "object") return [];
      const value = tool as Record<string, unknown>;
      return [{ id: String(value.id ?? ""), title: String(value.title ?? ""), kind: String(value.kind ?? ""), status: String(value.status ?? "completed") as ToolActivity["status"] }];
    });
  });
  const verification = verifyStepResult({ checks: { ...normalizeChecks(goal.checks), manual: false } }, { text: combined, tools: checkpointTools });
  if (!verification.ok) return { ok: false, reason: verification.reason ?? "目标级基础验收未通过" };
  return { ok: true };
}

export function validateGoalCompletionEvidence(
  host: GoalHost,
  goal: GoalInfo,
): { ok: true } | { ok: false; code: string; reason: string; recommendedAction: "retry" | "replan" | "review" } {
  const stepCheck = validateStepCompletionEvidence(host, goal);
  if (!stepCheck.ok) return stepCheck;
  const baseCheck = goalNonManualVerification(goal);
  if (!baseCheck.ok) {
    return { ok: false, code: "GOAL_VERIFICATION_FAILED", reason: `目标验收未通过：${baseCheck.reason}`, recommendedAction: "replan" };
  }
  const probes = goal.checks?.probes ?? [];
  if (probes.length > 0) {
    const expectedDigest = probeSpecsDigest(normalizeChecks(goal.checks).probes ?? []);
    const latest = latestVerification(host, goal.id, undefined);
    if (!latest || latest.status !== "pass" || latest.specsDigest !== expectedDigest) {
      return { ok: false, code: "GOAL_PROBE_EVIDENCE_MISSING", reason: "目标级独立文件探针尚未通过或摘要不匹配", recommendedAction: "replan" };
    }
  }
  if (goal.checks?.manual) {
    const expectedEvidence = goalEvidenceDigest(goal);
    if (goal.reviewDecision !== "accept" || goal.reviewedEvidenceDigest !== expectedEvidence) {
      return { ok: false, code: "GOAL_MANUAL_REVIEW_REQUIRED", reason: "目标缺少当前证据摘要对应的人工验收凭据", recommendedAction: "review" };
    }
  }
  return { ok: true };
}

export function goalMetrics(host: GoalHost): GoalMetrics {
  const goals = host.query<Row>("SELECT * FROM goals").map((row) => goalFromRow(host, row));
  const turns = host.query<Row>("SELECT * FROM turns WHERE goal_id IS NOT NULL").map((row) => {
    let usage: UsageInfo | undefined;
    if (row.usage_json) {
      try { usage = JSON.parse(asString(row.usage_json)) as UsageInfo; } catch { usage = undefined; }
    }
    return {
      goalId: asString(row.goal_id),
      status: asString(row.status),
      usage,
      createdAt: asNumber(row.created_at),
      endedAt: row.ended_at ? asNumber(row.ended_at) : undefined,
    };
  });
  const approvals = host.one<Row>(
    `SELECT COUNT(*) AS count FROM approvals a
     JOIN turns t ON t.id = a.turn_id
     WHERE t.goal_id IS NOT NULL AND a.status IN ('allowed','denied') AND COALESCE(a.decision, '') <> 'cancelled'`,
  );
  const manual = host.one<Row>("SELECT COUNT(*) AS count FROM goal_events WHERE kind IN ('step.manual_retry','goal.replanned','step.reviewed','goal.reviewed')");
  const replans = host.one<Row>("SELECT COUNT(*) AS count FROM goal_events WHERE kind = 'goal.replanned'");
  return computeGoalMetrics(
    goals,
    turns,
    asNumber(approvals?.count) + asNumber(manual?.count),
    asNumber(replans?.count),
  );
}

/** P4：把追加说明持久化到指定步骤；不向运行中的 ACP 轮次动态注词。 */
export function addStepInstruction(host: GoalHost, goalId: string, stepId: string, body: unknown): Response {
  const goal = goalById(host, goalId);
  if (!goal) return goalError(404, "GOAL_NOT_FOUND", "目标不存在");
  const step = goalStepById(host, stepId);
  if (!step || step.goalId !== goalId) return goalError(404, "STEP_NOT_FOUND", "步骤不存在或不属于该目标");
  if (TERMINAL_GOALS.includes(goal.status)) return goalError(409, "TASK_FINISHED", "目标已经结束，不能再追加说明");
  if (["completed", "skipped", "cancelled"].includes(step.status)) {
    return goalError(409, "STEP_FINISHED", "步骤已经结束，不能再追加说明");
  }
  const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const text = asString(record.text).trim();
  if (!text || text.length > 2000) return goalError(400, "INVALID_INSTRUCTION", "追加说明必须为 1–2000 字");
  const instruction: StepInstructionInfo = { id: crypto.randomUUID(), text, createdAt: Date.now() };
  const instructions = [...(step.instructions ?? []), instruction].slice(-20);
  const now = Date.now();
  host.runTx(() => {
    host.sql.exec("UPDATE goal_steps SET instructions_json = ?, updated_at = ? WHERE id = ?", JSON.stringify(instructions), now, stepId);
    host.sql.exec("UPDATE goals SET version = version + 1, updated_at = ? WHERE id = ?", now, goalId);
    recordGoalEvent(host, goalId, stepId, "step.instruction_added", { instructionId: instruction.id, chars: text.length });
  });
  const updated = goalById(host, goalId)!;
  publishGoal(host, goalId);
  return jsonResponse({ goal: updated, step: updated.steps.find((item) => item.id === stepId) ?? null }, 201);
}

export function setGoalTurnState(
  host: GoalHost,
  turnId: string,
  goalStatus: GoalStatus,
  stepStatus: GoalStepStatus,
  blockReason: string | null = null,
): void {
  const turn = host.turn(turnId);
  if (!turn?.goalId || !turn.stepId) return;
  updateStepFields(host, turn.stepId, { status: stepStatus });
  const goal = goalById(host, turn.goalId);
  if (!goal) return;
  // P2：一个步骤等待审批/验收时，其他已派发的独立步骤继续执行；
  // 目标整体状态保持 running，不能被单个步骤的等待状态覆盖。
  const siblingActive = goal.steps.some((step) =>
    step.id !== turn.stepId && ["running", "waiting_approval", "verifying"].includes(step.status));
  updateGoalFields(host, turn.goalId, {
    status: siblingActive ? "running" : goalStatus,
    current_step_id: turn.stepId,
    next_action_at: null,
    block_reason: siblingActive ? null : blockReason,
    recommended_action: null,
  });
  publishGoal(host, turn.goalId);
}
