import {
  normalizeChangeset,
  probeSha256Hex as sha256Hex,
} from "../../../packages/protocol/src/index.ts";
import type {
  ArtifactRef,
  BotInfo,
  CloudToDaemon,
  ContextScope,
  DaemonToCloud,
  DependencyResultRef,
  GoalInfo,
  GoalStepInfo,
  JsonObject,
  MessageInfo,
  ResultReceipt,
  ResultReceiptStatus,
  StepChangesetEntry,
  ThreadInfo,
} from "../../../packages/protocol/src/index.ts";
import {
  artifactKey,
  validateResultReceipt,
  validateTaskContext,
  type ContextExpectation,
} from "./contracts.ts";
import { ACTIVE_TURNS, asNumber, asString, type Row } from "./do-utils.ts";
import type { PromptDependency } from "./goals.ts";
import { collectTurnRiskEvidence, recordAttemptRisk } from "./goal-risks.ts";
import {
  nearestWriteDependencies,
  publishGoal,
  recordGoalEvent,
  updateGoalFields,
  updateStepFields,
} from "./goal-queries.ts";
import {
  MAX_ARTIFACT_CHARS,
  MAX_CHANGESET_ARTIFACT_CHARS,
  MAX_DEPENDENCY_SUMMARY,
  WORKSPACE_REQUEST_TIMEOUT_MS,
  type GoalHost,
} from "./goal-types.ts";

export function requestWorkspace(
  host: GoalHost,
  input: Omit<Extract<CloudToDaemon, { type: "goal.workspace.request" }>, "requestId" | "type">,
  target?: { daemonId?: string; connectionEpoch?: number },
): Promise<Extract<DaemonToCloud, { type: "goal.workspace.response" }>> {
  const daemonId = target?.daemonId ?? host.primaryDaemonId();
  const wanted = target?.connectionEpoch ?? (daemonId ? asNumber(host.daemonRow(daemonId)?.connection_epoch) : undefined);
  if (!daemonId || wanted === undefined) return Promise.reject(new Error("本地 daemon 未连接"));
  const requestId = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      host.workspaceRequests.delete(requestId);
      reject(new Error(`受控工作区请求超时（${input.action}）`));
    }, WORKSPACE_REQUEST_TIMEOUT_MS);
    host.workspaceRequests.set(requestId, {
      resolve,
      reject,
      timer,
      generation: wanted,
      daemonId,
      expected: {
        action: input.action,
        goalId: input.goalId,
        ...(input.stepId === undefined ? {} : { stepId: input.stepId }),
        attempt: input.attempt,
      },
    });
    const sent = host.sendToDaemon({ type: "goal.workspace.request", ...input, requestId }, { daemonId, connectionEpoch: wanted });
    if (!sent) {
      clearTimeout(timer);
      host.workspaceRequests.delete(requestId);
      reject(new Error("受控工作区请求未能发送到本地 daemon"));
    }
  });
}

export function handleWorkspaceResponse(
  host: GoalHost,
  message: Extract<DaemonToCloud, { type: "goal.workspace.response" }>,
  socket: WebSocket,
): void {
  const pending = host.workspaceRequests.get(message.requestId);
  if (!pending) return;
  const attachment = host.socketAttachment(socket);
  if (!attachment || attachment.connectionEpoch !== pending.generation) return;
  if (attachment.daemonId !== pending.daemonId) return;
  if (pending.expected.action !== message.action
    || pending.expected.goalId !== message.goalId
    || pending.expected.stepId !== message.stepId
    || pending.expected.attempt !== message.attempt) return;
  clearTimeout(pending.timer);
  host.workspaceRequests.delete(message.requestId);
  pending.resolve(message);
}

/** 每个步骤首次派发时创建其 owner bot 的 lane thread；同一步骤重试复用同一线程。 */
export function ensureLaneThread(
  host: GoalHost,
  goal: GoalInfo,
  step: GoalStepInfo,
  bot: BotInfo,
): { ok: true; thread: ThreadInfo } | { ok: false; code: string; reason: string } {
  if (step.laneThreadId) {
    const existing = host.thread(step.laneThreadId);
    if (!existing) return { ok: false, code: "LANE_THREAD_MISSING", reason: "已记录的步骤工作线程不存在" };
    if (existing.botId !== bot.id) {
      return { ok: false, code: "LANE_THREAD_BOT_MISMATCH", reason: "步骤工作线程所属机器人与负责机器人不一致" };
    }
    if (existing.kind !== "lane" || existing.parentThreadId !== goal.threadId) {
      return { ok: false, code: "LANE_THREAD_SCOPE_MISMATCH", reason: "步骤工作线程不属于当前目标会话" };
    }
    return { ok: true, thread: existing };
  }
  const goalThread = host.thread(goal.threadId);
  // 同一 bot 沿用目标会话当前模型；跨 bot 优先使用该 bot 的模型，再回退目标会话/执行端默认。
  const preferred = goalThread?.botId === bot.id
    ? [goalThread.model, bot.model]
    : [bot.model, goalThread?.model];
  const model = preferred.find((id) => id && host.availableModels().some((item) => item.id === id))
    ?? host.engine().defaultModel;
  const title = `步骤线程 · ${goal.title.slice(0, 40)} · ${step.seq}. ${step.title.slice(0, 40)}`;
  const thread = host.createThread(bot.id, {
    title,
    model,
    kind: "lane",
    parentThreadId: goal.threadId,
    ...(goalThread?.roomId ? { roomId: goalThread.roomId } : {}),
    goalId: goal.id,
    stepId: step.id,
  });
  if (!thread) return { ok: false, code: "LANE_THREAD_CREATE_FAILED", reason: "无法创建步骤工作线程" };
  updateStepFields(host, step.id, { lane_thread_id: thread.id });
  recordGoalEvent(host, goal.id, step.id, "step.lane_created", { threadId: thread.id, botId: bot.id });
  return { ok: true, thread };
}

/** 重新校验已持久化的步骤回执，并与当前步骤/轮次/连接代次逐项对上。 */
export function validatedStepReceipt(
  host: GoalHost,
  goal: GoalInfo,
  step: GoalStepInfo,
): { ok: true; value: ResultReceipt } | { ok: false; code: string; reason: string } {
  if (!step.turnId) return { ok: false, code: "DEPENDENCY_RECEIPT_MISSING", reason: "依赖步骤没有执行轮次" };
  const receiptRow = host.one<Row>("SELECT receipt_json FROM goal_steps WHERE id = ?", step.id);
  const receiptText = receiptRow ? asString(receiptRow.receipt_json) : "";
  if (!step.receiptId || !receiptText) {
    return { ok: false, code: "DEPENDENCY_RECEIPT_MISSING", reason: "依赖步骤没有已持久化的结果回执" };
  }
  const turnRow = host.one<Row>("SELECT * FROM turns WHERE id = ?", step.turnId);
  if (!turnRow) return { ok: false, code: "DEPENDENCY_TURN_MISSING", reason: "依赖步骤的执行轮次不存在" };
  let raw: unknown;
  try {
    raw = JSON.parse(receiptText);
  } catch {
    return { ok: false, code: "DEPENDENCY_RECEIPT_INVALID", reason: "依赖回执无法解析" };
  }
  const expectation: ContextExpectation = {
    turnId: step.turnId,
    threadId: asString(turnRow.thread_id),
    botId: asString(turnRow.bot_id),
    goalId: goal.id,
    stepId: step.id,
    attempt: step.attempt,
    ...(turnRow.daemon_id ? { daemonId: asString(turnRow.daemon_id) } : {}),
    ...(turnRow.daemon_generation === null || turnRow.daemon_generation === undefined
      ? {}
      : { connectionEpoch: asNumber(turnRow.daemon_generation) }),
    ...(turnRow.lease_epoch === null || turnRow.lease_epoch === undefined || asNumber(turnRow.lease_epoch) <= 0
      ? {}
      : { leaseEpoch: asNumber(turnRow.lease_epoch) }),
  };
  const parsed = validateResultReceipt(raw, { ...expectation, scope: host.scopeForThread(goal.threadId) });
  if (!parsed.ok) {
    return { ok: false, code: "DEPENDENCY_RECEIPT_INVALID", reason: `${parsed.code}：${parsed.reason}` };
  }
  if (parsed.value.receiptId !== step.receiptId) {
    return { ok: false, code: "DEPENDENCY_RECEIPT_INVALID", reason: "回执 id 与步骤持久化记录不一致" };
  }
  return { ok: true, value: parsed.value };
}

/** 把步骤结果冻结为 Worker 内不可变产物；同一 id/版本内容不一致时拒绝覆盖。 */
export function storeStepArtifact(
  host: GoalHost,
  step: GoalStepInfo,
  content: string,
  scope: ContextScope,
): { ok: true; value: ArtifactRef } | { ok: false; code: string; reason: string } {
  const text = content.slice(0, MAX_ARTIFACT_CHARS);
  const artifactId = `step-result:${step.id}`;
  const version = Math.max(1, step.attempt);
  const sha256 = sha256Hex(text);
  const uri = `artifact://worker/${encodeURIComponent(artifactId)}/${version}`;
  const ref: ArtifactRef = {
    artifactId,
    version,
    sha256,
    mediaType: "text/plain; charset=utf-8",
    bytes: new TextEncoder().encode(text).length,
    storage: "worker",
    uri,
    accessScope: scope,
  };
  const existing = host.one<Row>(
    "SELECT * FROM artifacts WHERE artifact_id = ? AND version = ?",
    artifactId,
    version,
  );
  if (existing) {
    if (asString(existing.sha256) !== sha256 || asString(existing.content) !== text) {
      return { ok: false, code: "ARTIFACT_CONFLICT", reason: "同一产物版本已存在且内容不一致" };
    }
    return { ok: true, value: ref };
  }
  host.sql.exec(
    `INSERT INTO artifacts(artifact_id, version, sha256, media_type, bytes, storage, scope_kind, scope_id, uri, content, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    artifactId,
    version,
    sha256,
    ref.mediaType ?? "text/plain",
    ref.bytes ?? 0,
    "worker",
    scope.kind,
    scope.id ?? null,
    uri,
    text,
    Date.now(),
  );
  return { ok: true, value: ref };
}

/** 按 artifactId + version 读取产物，并重新计算 SHA256 与授权范围。 */
export function readArtifact(
  host: GoalHost,
  ref: ArtifactRef,
): { ok: true; value: string } | { ok: false; code: string; reason: string } {
  const row = host.one<Row>(
    "SELECT * FROM artifacts WHERE artifact_id = ? AND version = ?",
    ref.artifactId,
    ref.version,
  );
  if (!row) return { ok: false, code: "ARTIFACT_NOT_FOUND", reason: `找不到产物 ${ref.artifactId} v${ref.version}` };
  if (asString(row.sha256) !== ref.sha256) {
    return { ok: false, code: "ARTIFACT_HASH_MISMATCH", reason: "产物哈希与回执不一致" };
  }
  if (asString(row.uri) !== ref.uri) {
    return { ok: false, code: "ARTIFACT_URI_MISMATCH", reason: "产物引用地址与存储记录不一致" };
  }
  if (asString(row.scope_kind) !== ref.accessScope.kind || asString(row.scope_id ?? "") !== (ref.accessScope.id ?? "")) {
    return { ok: false, code: "ARTIFACT_SCOPE_MISMATCH", reason: "产物授权范围不一致" };
  }
  const content = asString(row.content);
  if (sha256Hex(content) !== ref.sha256) {
    return { ok: false, code: "ARTIFACT_HASH_MISMATCH", reason: "产物内容无法通过哈希复核" };
  }
  return { ok: true, value: content };
}

/**
 * 从依赖步骤的已验收回执构造下一步输入包。
 * 任一依赖未完成、回执缺失/被篡改、产物缺失或哈希不符，都 fail closed。
 */
export function dependencyPackageFor(
  host: GoalHost,
  goal: GoalInfo,
  step: GoalStepInfo,
):
  | { ok: true; refs: DependencyResultRef[]; artifacts: ArtifactRef[]; prompt: PromptDependency[] }
  | { ok: false; code: string; reason: string } {
  const refs: DependencyResultRef[] = [];
  const artifacts = new Map<string, ArtifactRef>();
  const prompt: PromptDependency[] = [];
  for (const seq of step.dependsOn) {
    const dependency = goal.steps.find((candidate) => candidate.seq === seq);
    if (!dependency) return { ok: false, code: "DEPENDENCY_MISSING", reason: `依赖步骤 ${seq} 不存在` };
    if (dependency.status !== "completed") {
      return { ok: false, code: "DEPENDENCY_NOT_ACCEPTED", reason: `依赖步骤 ${seq} 尚未完成` };
    }
    const receipt = validatedStepReceipt(host, goal, dependency);
    if (!receipt.ok) return receipt;
    if (receipt.value.status !== "completed") {
      return { ok: false, code: "DEPENDENCY_NOT_ACCEPTED", reason: `依赖步骤 ${seq} 的回执状态不是已完成` };
    }
    if (!receipt.value.summary.trim() && receipt.value.artifactRefs.length === 0) {
      return { ok: false, code: "DEPENDENCY_EMPTY_RESULT", reason: `依赖步骤 ${seq} 没有可传递的摘要或产物` };
    }
    for (const artifact of receipt.value.artifactRefs) {
      const read = readArtifact(host, artifact);
      if (!read.ok) return { ok: false, code: read.code, reason: `依赖步骤 ${seq}：${read.reason}` };
      artifacts.set(artifactKey(artifact), artifact);
    }
    const summary = receipt.value.summary.slice(0, MAX_DEPENDENCY_SUMMARY);
    const evidenceRefs = receipt.value.evidenceRefs.slice(0, 20);
    const ref: DependencyResultRef = {
      goalId: goal.id,
      stepId: dependency.id,
      attempt: dependency.attempt,
      receiptId: receipt.value.receiptId,
      summary,
      artifactRefs: receipt.value.artifactRefs,
      ...(evidenceRefs.length === 0 ? {} : { evidenceRefs }),
    };
    refs.push(ref);
    prompt.push({
      seq,
      stepId: dependency.id,
      title: dependency.title,
      summary,
      receiptId: receipt.value.receiptId,
      ...(evidenceRefs.length === 0 ? {} : { evidenceRefs }),
      artifactRefs: receipt.value.artifactRefs,
    });
  }
  return { ok: true, refs, artifacts: [...artifacts.values()], prompt };
}

/**
 * 把一轮终态写成步骤级回执；完成回执同时把结果摘要冻结为不可变产物。
 * 该函数只写回执列，不改变步骤完成状态。
 */
export function persistStepReceipt(
  host: GoalHost,
  goal: GoalInfo,
  step: GoalStepInfo,
  turnId: string,
  status: ResultReceiptStatus,
  message: MessageInfo,
  checkpoint: JsonObject,
): { ok: true } | { ok: false; code: string; reason: string } {
  const turnRow = host.one<Row>("SELECT * FROM turns WHERE id = ?", turnId);
  if (!turnRow) return { ok: false, code: "RECEIPT_TURN_MISSING", reason: "轮次记录不存在" };
  let contextRaw: unknown;
  try {
    contextRaw = turnRow.context_json ? JSON.parse(asString(turnRow.context_json)) : undefined;
  } catch {
    contextRaw = undefined;
  }
  const expectation: ContextExpectation = {
    turnId,
    threadId: asString(turnRow.thread_id),
    botId: asString(turnRow.bot_id),
    goalId: goal.id,
    stepId: step.id,
    attempt: step.attempt,
    ...(turnRow.daemon_id ? { daemonId: asString(turnRow.daemon_id) } : {}),
    ...(turnRow.daemon_generation === null || turnRow.daemon_generation === undefined
      ? {}
      : { connectionEpoch: asNumber(turnRow.daemon_generation) }),
    ...(turnRow.lease_epoch === null || turnRow.lease_epoch === undefined || asNumber(turnRow.lease_epoch) <= 0
      ? {}
      : { leaseEpoch: asNumber(turnRow.lease_epoch) }),
  };
  const context = validateTaskContext(contextRaw, expectation);
  if (!context.ok) return { ok: false, code: context.code, reason: context.reason };
  let artifactRefs: ArtifactRef[] = [];
  if (status === "completed" && message.text.trim()) {
    const artifact = storeStepArtifact(host, step, message.text, context.value.scope);
    if (!artifact.ok) return artifact;
    artifactRefs = [artifact.value];
  }
  const evidence = Array.isArray(checkpoint.evidence)
    ? (checkpoint.evidence as unknown[]).filter((item): item is string => typeof item === "string").slice(0, 20)
    : [];
  const receipt: ResultReceipt = {
    schemaVersion: 1,
    receiptId: `turn-end:${turnId}`,
    contextVersion: context.value.contextVersion,
    goalId: goal.id,
    stepId: step.id,
    turnId,
    threadId: expectation.threadId,
    attempt: step.attempt,
    botId: expectation.botId,
    ...(turnRow.slot_id === null || turnRow.slot_id === undefined ? {} : { slotId: asString(turnRow.slot_id) }),
    ...(expectation.leaseEpoch === undefined ? {} : { leaseEpoch: expectation.leaseEpoch }),
    status,
    summary: (typeof checkpoint.summary === "string" ? checkpoint.summary : message.text).slice(0, 8_000),
    artifactRefs,
    evidenceRefs: evidence,
    unverified: status === "result_unknown" ? ["执行端未确认副作用是否已发生"] : [],
    completedAt: Date.now(),
  };
  const parsed = validateResultReceipt(receipt, { ...expectation, status, scope: context.value.scope });
  if (!parsed.ok) return { ok: false, code: parsed.code, reason: parsed.reason };
  updateStepFields(host, step.id, {
    receipt_id: parsed.value.receiptId,
    receipt_json: JSON.stringify(parsed.value),
  });
  return { ok: true };
}

/** P3：把结构化变更集冻结为不可变产物；同一 id/版本只允许同一内容。 */
export function storeChangesetArtifact(
  host: GoalHost,
  step: GoalStepInfo,
  entries: StepChangesetEntry[],
  scope: ContextScope,
): { ok: true; value: ArtifactRef } | { ok: false; code: string; reason: string } {
  let normalized: StepChangesetEntry[];
  try {
    normalized = normalizeChangeset(entries);
  } catch (error) {
    return { ok: false, code: "CHANGESET_INVALID", reason: error instanceof Error ? error.message : String(error) };
  }
  const text = JSON.stringify(normalized);
  if (text.length > MAX_CHANGESET_ARTIFACT_CHARS) {
    return { ok: false, code: "CHANGESET_TOO_LARGE", reason: "变更集超过产物大小上限" };
  }
  const artifactId = `step-changeset:${step.id}`;
  const version = Math.max(1, step.attempt);
  const sha256 = sha256Hex(text);
  const uri = `artifact://worker/${encodeURIComponent(artifactId)}/${version}`;
  const ref: ArtifactRef = {
    artifactId,
    version,
    sha256,
    mediaType: "application/json",
    bytes: new TextEncoder().encode(text).length,
    storage: "worker",
    uri,
    accessScope: scope,
  };
  const existing = host.one<Row>(
    "SELECT * FROM artifacts WHERE artifact_id = ? AND version = ?",
    artifactId,
    version,
  );
  if (existing) {
    if (asString(existing.sha256) !== sha256 || asString(existing.content) !== text) {
      return { ok: false, code: "ARTIFACT_CONFLICT", reason: "同一变更集版本已存在且内容不一致" };
    }
    return { ok: true, value: ref };
  }
  host.sql.exec(
    `INSERT INTO artifacts(artifact_id, version, sha256, media_type, bytes, storage, scope_kind, scope_id, uri, content, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    artifactId,
    version,
    sha256,
    ref.mediaType ?? "application/json",
    ref.bytes ?? 0,
    "worker",
    scope.kind,
    scope.id ?? null,
    uri,
    text,
    Date.now(),
  );
  return { ok: true, value: ref };
}

/** 把冻结变更集引用追加到已持久化回执；重复追加保持幂等，内容冲突则拒绝。 */
export function attachChangesetToReceipt(
  host: GoalHost,
  goal: GoalInfo,
  step: GoalStepInfo,
  ref: ArtifactRef,
): { ok: true } | { ok: false; code: string; reason: string } {
  const current = validatedStepReceipt(host, goal, step);
  if (!current.ok) return current;
  if (!current.value.turnId) return { ok: false, code: "RECEIPT_TURN_MISSING", reason: "回执缺少轮次" };
  const existing = current.value.artifactRefs.find((item) => artifactKey(item) === artifactKey(ref));
  const artifactRefs = existing ? current.value.artifactRefs : [...current.value.artifactRefs, ref];
  if (existing) return { ok: true };
  const receipt: ResultReceipt = {
    ...current.value,
    artifactRefs,
  };
  const turnRow = host.one<Row>("SELECT * FROM turns WHERE id = ?", current.value.turnId);
  if (!turnRow) return { ok: false, code: "RECEIPT_TURN_MISSING", reason: "轮次记录不存在" };
  const parsed = validateResultReceipt(receipt, {
    turnId: current.value.turnId,
    threadId: asString(turnRow.thread_id),
    botId: asString(turnRow.bot_id),
    goalId: goal.id,
    stepId: step.id,
    attempt: step.attempt,
    ...(turnRow.daemon_id ? { daemonId: asString(turnRow.daemon_id) } : {}),
    ...(turnRow.daemon_generation === null || turnRow.daemon_generation === undefined
      ? {}
      : { connectionEpoch: asNumber(turnRow.daemon_generation) }),
    ...(turnRow.lease_epoch === null || turnRow.lease_epoch === undefined || asNumber(turnRow.lease_epoch) <= 0
      ? {}
      : { leaseEpoch: asNumber(turnRow.lease_epoch) }),
    status: current.value.status,
    scope: host.scopeForThread(goal.threadId),
  });
  if (!parsed.ok) return { ok: false, code: parsed.code, reason: parsed.reason };
  updateStepFields(host, step.id, { receipt_json: JSON.stringify(parsed.value) });
  return { ok: true };
}

/** 从依赖步骤的回执产物中重新读取并校验冻结变更集；任何篡改都 fail closed。 */
export function validatedStepChangeset(
  host: GoalHost,
  goal: GoalInfo,
  dependency: GoalStepInfo,
): { ok: true; entries: StepChangesetEntry[] } | { ok: false; code: string; reason: string } {
  const receipt = validatedStepReceipt(host, goal, dependency);
  if (!receipt.ok) return receipt;
  const expectedId = `step-changeset:${dependency.id}`;
  const ref = receipt.value.artifactRefs.find((item) => item.artifactId === expectedId);
  if (!ref) return { ok: false, code: "DEPENDENCY_CHANGESET_MISSING", reason: "依赖步骤没有冻结变更集" };
  const read = readArtifact(host, ref);
  if (!read.ok) return read;
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.value);
  } catch {
    return { ok: false, code: "DEPENDENCY_CHANGESET_INVALID", reason: "依赖变更集无法解析" };
  }
  try {
    return { ok: true, entries: normalizeChangeset(parsed) };
  } catch (error) {
    return { ok: false, code: "DEPENDENCY_CHANGESET_INVALID", reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * P3：为写步骤准备共享基线的独立副本；有上游写步骤时先做三路合并。
 * 任何冲突都返回失败，由调用方阻塞目标，不派发集成轮次。
 */
export async function prepareWriteStepWorkspace(
  host: GoalHost,
  goal: GoalInfo,
  step: GoalStepInfo,
  attempt: number,
  target: { daemonId: string; connectionEpoch: number },
): Promise<{ ok: true; workspace: string; workspaceBase: string; merged: number } | { ok: false; code: string; reason: string }> {
  const daemonRow = host.daemonRow(target.daemonId);
  if (!daemonRow || asString(daemonRow.status) === "offline") {
    return { ok: false, code: "WORKSPACE_DAEMON_OFFLINE", reason: "本地 daemon 离线，写步骤不能安全派发" };
  }
  if (!host.daemonSupports("goal.workspace.v1", target.daemonId)) {
    return { ok: false, code: "WORKSPACE_UNSUPPORTED", reason: "本地 daemon 未声明受控工作区能力" };
  }
  // workspaceBase 是首次派发前的原始目录；空字符串表示 daemon 根目录。
  // 后续重试不能把隔离副本误当成基线来源。
  const source = step.workspaceBase !== undefined ? step.workspaceBase : (step.workspace ?? "");
  let prepared: Extract<DaemonToCloud, { type: "goal.workspace.response" }>;
  try {
    prepared = await requestWorkspace(host, {
      action: "prepare",
      goalId: goal.id,
      stepId: step.id,
      attempt,
      ...(source === "" ? {} : { sourceWorkspace: source }),
    }, target);
  } catch (error) {
    return { ok: false, code: "WORKSPACE_PREPARE_FAILED", reason: error instanceof Error ? error.message : String(error) };
  }
  if (prepared.status !== "ok" || !prepared.workspace) {
    return {
      ok: false,
      code: prepared.status === "conflict" ? "WORKSPACE_PREPARE_CONFLICT" : "WORKSPACE_PREPARE_FAILED",
      reason: prepared.error ?? ((prepared.conflicts ?? []).map((item) => `${item.path}：${item.reason}`).join("；") || "无法创建隔离工作区"),
    };
  }
  const dependencies = nearestWriteDependencies(goal, step);
  let merged = 0;
  if (dependencies.length > 0) {
    const changesets: StepChangesetEntry[][] = [];
    for (const dependencyStep of dependencies) {
      if ((dependencyStep.workspaceBase ?? "") !== source) {
        return { ok: false, code: "WORKSPACE_BASE_MISMATCH", reason: `上游步骤 ${dependencyStep.seq} 使用了不同的基线来源，不能自动合并` };
      }
      const changeset = validatedStepChangeset(host, goal, dependencyStep);
      if (!changeset.ok) {
        return { ok: false, code: changeset.code, reason: `上游步骤 ${dependencyStep.seq}：${changeset.reason}` };
      }
      changesets.push(changeset.entries);
    }
    let merge: Extract<DaemonToCloud, { type: "goal.workspace.response" }>;
    try {
      merge = await requestWorkspace(host, {
        action: "merge",
        goalId: goal.id,
        stepId: step.id,
        attempt,
        workspace: prepared.workspace,
        changesets,
      }, target);
    } catch (error) {
      return { ok: false, code: "WORKSPACE_MERGE_FAILED", reason: error instanceof Error ? error.message : String(error) };
    }
    if (merge.status !== "ok") {
      const paths = (merge.conflicts ?? []).map((item) => item.path).filter((path) => path && path !== ".").slice(0, 20);
      return {
        ok: false,
        code: merge.status === "conflict" ? "INTEGRATION_CONFLICT" : "WORKSPACE_MERGE_FAILED",
        reason: merge.error ?? (paths.length > 0
          ? `上游变更冲突：${paths.join("、")}`
          : "上游变更无法合并"),
      };
    }
    merged = merge.changeset?.length ?? 0;
  }
  return {
    ok: true,
    workspace: prepared.workspace,
    workspaceBase: source,
    merged,
  };
}

export async function cleanupStepWorkspace(host: GoalHost, goal: GoalInfo, step: GoalStepInfo): Promise<void> {
  if (!step.workspace) return;
  const daemonId = step.daemonId ?? host.primaryDaemonId();
  const generation = daemonId ? asNumber(host.daemonRow(daemonId)?.connection_epoch) : undefined;
  if (!daemonId || generation === undefined || !host.daemonSupports("goal.workspace.v1", daemonId)) return;
  try {
    const response = await requestWorkspace(host, {
      action: "cleanup",
      goalId: goal.id,
      stepId: step.id,
      attempt: step.attempt,
      workspace: step.workspace,
    }, { daemonId, connectionEpoch: generation });
    if (response.error) {
      recordGoalEvent(host, goal.id, step.id, "step.workspace_cleanup_deferred", { reason: response.error.slice(0, 300) });
    }
  } catch {
    // 清理是尽力而为：失败不能影响已完成状态，daemon 会登记延迟清理。
  }
}

/**
 * P2：目标进入 result_unknown / blocked 且不再自动重试时，停止后续派发并收敛兄弟步骤。
 * 运行中的兄弟发送取消并保留取消意图等待回执；排队/验收中的兄弟直接取消。
 */
export function haltSiblings(host: GoalHost, goal: GoalInfo, reason: string, keepStepId?: string): void {
  const now = Date.now();
  for (const step of goal.steps) {
    if (step.id === keepStepId) continue;
    if (!["running", "waiting_approval", "verifying", "waiting_review"].includes(step.status)) continue;
    const turn = step.turnId ? host.turn(step.turnId) : undefined;
    if ((step.status === "running" || step.status === "waiting_approval") && turn && ACTIVE_TURNS.includes(turn.status)) {
      const row = host.one<Row>("SELECT daemon_id, daemon_generation FROM turns WHERE id = ?", turn.id);
      const turnDaemonId = (row?.daemon_id ? asString(row.daemon_id) : turn.daemonId) ?? host.primaryDaemonId();
      const daemonEpochRaw = turnDaemonId ? host.daemonRow(turnDaemonId)?.connection_epoch : undefined;
      const daemonEpoch = daemonEpochRaw === null || daemonEpochRaw === undefined ? host.currentDaemonGeneration() : asNumber(daemonEpochRaw);
      const sameGeneration = daemonEpoch !== undefined
        && row?.daemon_generation !== null
        && row?.daemon_generation !== undefined
        && asNumber(row.daemon_generation) === daemonEpoch;
      if (sameGeneration) {
        host.sendToDaemon(
          { type: "turn.cancel", turnId: turn.id },
          turnDaemonId ? { daemonId: turnDaemonId, connectionEpoch: daemonEpoch } : { connectionEpoch: daemonEpoch },
        );
      }
      recordGoalEvent(host, goal.id, step.id, "step.sibling_cancel_requested", {
        turnId: turn.id,
        reason,
        sent: sameGeneration,
      });
      continue;
    }
    const turnEvidence = step.turnId
      ? collectTurnRiskEvidence(host, step.turnId, { step })
      : { reasons: [] as string[], evidenceKeys: [] as string[] };
    const attempt = Math.max(1, step.attempt);
    if (turnEvidence.reasons.length > 0) {
      recordAttemptRisk(host, goal.id, step.id, attempt, step.turnId, [...turnEvidence.reasons, "sibling_halted"], {
        evidenceKeys: [...turnEvidence.evidenceKeys, `sibling_halted:${step.id}:${attempt}:${step.turnId ?? ""}`],
        bumpGoalVersion: false,
      });
    }
    updateStepFields(host, step.id, {
      status: "cancelled",
      error: `兄弟步骤失败，已取消：${reason}`,
      reviewed_attempt: null,
      review_decision: null,
      reviewed_at: null,
      reviewed_specs_digest: null,
      ended_at: now,
    });
    recordGoalEvent(host, goal.id, step.id, "step.sibling_cancelled", { reason });
  }
}

export function markGoalBlocked(
  host: GoalHost,
  goal: GoalInfo,
  step: GoalStepInfo,
  reason: string,
  action: "retry" | "replan" | "review" | "cancel",
): void {
  updateStepFields(host, step.id, {
    status: "blocked",
    error: reason,
    failure_class: step.failureClass ?? "unknown",
    reviewed_attempt: null,
    review_decision: null,
    reviewed_at: null,
    reviewed_specs_digest: null,
    ended_at: Date.now(),
  });
  updateGoalFields(host, goal.id, {
    status: "blocked",
    current_step_id: step.id,
    next_action_at: null,
    block_reason: reason,
    recommended_action: action,
    last_error: reason,
  });
  recordGoalEvent(host, goal.id, step.id, "goal.blocked", { reason });
  haltSiblings(host, goal, reason, step.id);
  publishGoal(host, goal.id);
}

/**
 * P5：跨机产物核验失败的唯一收敛点。步骤进入独立终态，目标阻塞，
 * 后续依赖步骤不能再被自动派发，必须人工处理。
 */
export function blockStepForArtifact(host: GoalHost, goal: GoalInfo, step: GoalStepInfo, code: string, reason: string): void {
  const at = Date.now();
  host.runTx(() => {
    host.sql.exec(
      `UPDATE goal_steps SET status = 'artifact_verification_failed', error = ?, failure_class = 'verification_failed',
         reviewed_attempt = NULL, review_decision = NULL, reviewed_at = NULL, reviewed_specs_digest = NULL,
         ended_at = ?, updated_at = ? WHERE id = ?`,
      `${code}: ${reason}`,
      at,
      at,
      step.id,
    );
    updateGoalFields(host, goal.id, {
      status: "blocked",
      current_step_id: null,
      next_action_at: null,
      block_reason: `跨机产物核验失败（${code}）：${reason}，后续步骤已阻塞`,
      recommended_action: "review",
    });
    recordGoalEvent(host, goal.id, step.id, "step.artifact_verification_failed", { code });
  });
  publishGoal(host, goal.id);
}
