import {
  SUPPORTED_CONTEXT_SCOPES,
  TASK_CONTEXT_VERSION,
} from "../../../packages/protocol/src/index.ts";
import type {
  ArtifactRef,
  ContextScope,
  DependencyResultRef,
  ResultReceipt,
  ResultReceiptStatus,
  TaskBudget,
  TaskContext,
  UsageInfo,
} from "../../../packages/protocol/src/index.ts";

/**
 * P0/P1/09 任务上下文与结果回执的运行时校验。
 *
 * 设计边界：
 * - 这里只接受结构化字段，不解析自然语言；自然语言摘要不能替代绑定校验。
 * - 校验失败一律返回稳定错误码，调用方不得继续推进目标/步骤。
 * - room/project 范围在 P0 未实现成员校验，即使结构合法也必须 fail closed。
 * - P4：room 范围已具备成员校验入口；project 仍 fail closed。
 * - 09：budget 已接入 SQLite 事务化账本（goal_budget_ledger），按协议结构校验。
 */

export type ContractResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: string; reason: string };

export interface ContextExpectation {
  turnId: string;
  threadId: string;
  botId: string;
  goalId?: string;
  stepId?: string;
  attempt?: number;
  leaseEpoch?: number;
  /** P5：该轮绑定的执行机与物理连接代次。 */
  daemonId?: string;
  connectionEpoch?: number;
}

export interface BuildTaskContextInput {
  turnId: string;
  threadId: string;
  botId: string;
  goalId?: string;
  stepId?: string;
  attempt?: number;
  leaseEpoch?: number;
  daemonId?: string;
  connectionEpoch?: number;
  scope: ContextScope;
  objective?: string;
  constraints?: string[];
  acceptance?: string;
  dependencyResults?: DependencyResultRef[];
  inputArtifacts?: ArtifactRef[];
  budget?: TaskBudget;
  createdAt: number;
}

const RESULT_STATUSES: readonly ResultReceiptStatus[] = ["completed", "failed", "cancelled", "result_unknown"];
const ARTIFACT_STORAGES = ["workspace", "upload", "external", "worker"] as const;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const MAX_TEXT = 8_000;
const MAX_LIST = 100;

function invalid<T>(code: string, reason: string): ContractResult<T> {
  return { ok: false, code, reason };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function sameOptional<T>(actual: T | undefined, expected: T | undefined): boolean {
  return actual === expected;
}

/** 只接受已实现成员校验的范围；P4 支持 personal 与 room。 */
export function isSupportedScope(scope: ContextScope): boolean {
  return (SUPPORTED_CONTEXT_SCOPES as readonly string[]).includes(scope.kind);
}

function parseScope(value: unknown): ContractResult<ContextScope> {
  if (!isRecord(value)) return invalid("SCOPE_INVALID", "授权范围必须是对象");
  const kind = value.kind;
  if (kind !== "personal" && kind !== "room" && kind !== "project") {
    return invalid("SCOPE_INVALID", "未知的授权范围类型");
  }
  if (value.id !== undefined && !isNonEmptyString(value.id)) {
    return invalid("SCOPE_INVALID", "范围 id 必须是非空字符串");
  }
  const scope: ContextScope = {
    kind,
    ...(value.id === undefined ? {} : { id: value.id }),
  };
  if (!isSupportedScope(scope)) {
    return invalid("SCOPE_UNSUPPORTED", `当前版本未实现 ${scope.kind} 范围的成员校验，拒绝执行`);
  }
  if (scope.kind === "personal" && scope.id !== undefined) {
    return invalid("SCOPE_INVALID", "personal 范围不能携带外部 id");
  }
  if (scope.kind === "room" && !scope.id) {
    return invalid("SCOPE_INVALID", "room 范围必须携带房间 id");
  }
  return { ok: true, value: scope };
}

function parseStringList(value: unknown, field: string): ContractResult<string[]> {
  if (value === undefined) return { ok: true, value: [] };
  if (!Array.isArray(value) || value.length > MAX_LIST) {
    return invalid("CONTEXT_INVALID", `${field} 必须是最多 ${MAX_LIST} 项的字符串数组`);
  }
  if (!value.every((item) => typeof item === "string" && item.length <= MAX_TEXT)) {
    return invalid("CONTEXT_INVALID", `${field} 含无效字符串`);
  }
  return { ok: true, value: value as string[] };
}

function parseUsage(value: unknown): ContractResult<UsageInfo | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (!isRecord(value)) return invalid("RECEIPT_INVALID", "usage 必须是对象");
  const usage: UsageInfo = {};
  for (const key of ["inputTokens", "outputTokens", "totalTokens"] as const) {
    if (value[key] !== undefined) {
      if (!isNonNegativeInt(value[key])) return invalid("RECEIPT_INVALID", `usage.${key} 必须是非负整数`);
      usage[key] = value[key];
    }
  }
  if (value.costUsd !== undefined) {
    if (typeof value.costUsd !== "number" || !Number.isFinite(value.costUsd) || value.costUsd < 0) {
      return invalid("RECEIPT_INVALID", "usage.costUsd 必须是非负有限数字");
    }
    usage.costUsd = value.costUsd;
  }
  return { ok: true, value: usage };
}

function parseArtifact(value: unknown, expectedScope: ContextScope): ContractResult<ArtifactRef> {
  if (!isRecord(value)) return invalid("ARTIFACT_INVALID", "产物引用必须是对象");
  if (!isNonEmptyString(value.artifactId) || value.artifactId.length > 200) {
    return invalid("ARTIFACT_INVALID", "artifactId 必须是非空字符串");
  }
  if (!isPositiveInt(value.version)) return invalid("ARTIFACT_INVALID", "产物 version 必须是正整数");
  if (typeof value.sha256 !== "string" || !SHA256_HEX.test(value.sha256)) {
    return invalid("ARTIFACT_INVALID", "产物 sha256 必须是 64 位小写十六进制");
  }
  if (!ARTIFACT_STORAGES.includes(value.storage as (typeof ARTIFACT_STORAGES)[number])) {
    return invalid("ARTIFACT_INVALID", "未知的产物存储端");
  }
  if (!isNonEmptyString(value.uri) || value.uri.length > 2_000) {
    return invalid("ARTIFACT_INVALID", "产物 uri 必须是非空字符串");
  }
  if (value.bytes !== undefined && !isNonNegativeInt(value.bytes)) {
    return invalid("ARTIFACT_INVALID", "产物 bytes 必须是非负整数");
  }
  if (value.mediaType !== undefined && (typeof value.mediaType !== "string" || value.mediaType.length > 200)) {
    return invalid("ARTIFACT_INVALID", "产物 mediaType 无效");
  }
  const scope = parseScope(value.accessScope);
  if (!scope.ok) return invalid("ARTIFACT_SCOPE_INVALID", scope.reason);
  if (scope.value.kind !== expectedScope.kind || scope.value.id !== expectedScope.id) {
    return invalid("ARTIFACT_SCOPE_MISMATCH", "产物访问范围与任务授权范围不一致");
  }
  return {
    ok: true,
    value: {
      artifactId: value.artifactId,
      version: value.version,
      sha256: value.sha256,
      ...(value.mediaType === undefined ? {} : { mediaType: value.mediaType }),
      ...(value.bytes === undefined ? {} : { bytes: value.bytes }),
      storage: value.storage as ArtifactRef["storage"],
      uri: value.uri,
      accessScope: scope.value,
    },
  };
}

function parseArtifactList(value: unknown, expectedScope: ContextScope): ContractResult<ArtifactRef[]> {
  if (value === undefined) return { ok: true, value: [] };
  if (!Array.isArray(value) || value.length > MAX_LIST) {
    return invalid("ARTIFACT_INVALID", `artifactRefs 必须是最多 ${MAX_LIST} 项的数组`);
  }
  const artifacts: ArtifactRef[] = [];
  for (const item of value) {
    const parsed = parseArtifact(item, expectedScope);
    if (!parsed.ok) return parsed;
    artifacts.push(parsed.value);
  }
  return { ok: true, value: artifacts };
}

/** 产物身份键：同一 id + 版本 + 哈希才视为同一份不可变产物。 */
export function artifactKey(ref: Pick<ArtifactRef, "artifactId" | "version" | "sha256">): string {
  return `${ref.artifactId}\u0000${ref.version}\u0000${ref.sha256}`;
}

/**
 * P1 依赖结果：只接受已验收步骤的结构化摘要、证据与产物引用。
 * 同一 goal/step/attempt 只允许出现一次，避免上下文里混入互相矛盾的两个版本。
 */
function parseDependencyResultList(
  value: unknown,
  expectedScope: ContextScope,
): ContractResult<DependencyResultRef[]> {
  if (value === undefined) return { ok: true, value: [] };
  if (!Array.isArray(value) || value.length > MAX_LIST) {
    return invalid("DEPENDENCY_INVALID", `dependencyResults 必须是最多 ${MAX_LIST} 项的数组`);
  }
  const seen = new Set<string>();
  const results: DependencyResultRef[] = [];
  for (const item of value) {
    if (!isRecord(item)) return invalid("DEPENDENCY_INVALID", "依赖结果必须是对象");
    if (!isNonEmptyString(item.goalId) || item.goalId.length > 200) {
      return invalid("DEPENDENCY_INVALID", "依赖结果的 goalId 无效");
    }
    if (!isNonEmptyString(item.stepId) || item.stepId.length > 200) {
      return invalid("DEPENDENCY_INVALID", "依赖结果的 stepId 无效");
    }
    if (!isPositiveInt(item.attempt)) return invalid("DEPENDENCY_INVALID", "依赖结果的 attempt 必须是正整数");
    if (!isNonEmptyString(item.receiptId) || item.receiptId.length > 200) {
      return invalid("DEPENDENCY_INVALID", "依赖结果的 receiptId 无效");
    }
    if (typeof item.summary !== "string" || item.summary.length > MAX_TEXT) {
      return invalid("DEPENDENCY_INVALID", "依赖结果的 summary 无效");
    }
    const artifacts = parseArtifactList(item.artifactRefs, expectedScope);
    if (!artifacts.ok) return invalid("DEPENDENCY_ARTIFACT_INVALID", artifacts.reason);
    const evidence = parseStringList(item.evidenceRefs, "evidenceRefs");
    if (!evidence.ok) return invalid("DEPENDENCY_INVALID", evidence.reason);
    const key = `${item.goalId}\u0000${item.stepId}\u0000${item.attempt}`;
    if (seen.has(key)) return invalid("DEPENDENCY_DUPLICATE", "依赖结果存在重复的步骤尝试");
    seen.add(key);
    results.push({
      goalId: item.goalId,
      stepId: item.stepId,
      attempt: item.attempt,
      receiptId: item.receiptId,
      summary: item.summary,
      artifactRefs: artifacts.value,
      ...(item.evidenceRefs === undefined ? {} : { evidenceRefs: evidence.value }),
    });
  }
  return { ok: true, value: results };
}

/** 输入产物必须都能在依赖结果的产物集合中找到，避免声明未经验证的产物。 */
function validateArtifactSubset(inputArtifacts: ArtifactRef[], dependencies: DependencyResultRef[]): ContractResult<true> {
  if (inputArtifacts.length === 0) return { ok: true, value: true };
  if (dependencies.length === 0) {
    return invalid("ARTIFACT_SCOPE_MISMATCH", "inputArtifacts 必须来自已校验的依赖结果");
  }
  const allowed = new Set(dependencies.flatMap((item) => item.artifactRefs.map(artifactKey)));
  for (const artifact of inputArtifacts) {
    if (!allowed.has(artifactKey(artifact))) {
      return invalid("ARTIFACT_SCOPE_MISMATCH", "inputArtifacts 含未在依赖结果中声明或哈希不一致的产物");
    }
  }
  return { ok: true, value: true };
}

function validateDependencyBinding(
  dependencies: DependencyResultRef[],
  goalId: string | undefined,
  stepId: string | undefined,
): ContractResult<true> {
  if (dependencies.length === 0) return { ok: true, value: true };
  if (!stepId) return invalid("CONTEXT_INVALID", "依赖结果必须绑定到具体步骤");
  if (!goalId) return invalid("CONTEXT_INVALID", "依赖结果必须绑定到具体目标");
  for (const dependency of dependencies) {
    if (dependency.goalId !== goalId) {
      return invalid("DEPENDENCY_GOAL_MISMATCH", "依赖结果来自其他目标");
    }
  }
  return { ok: true, value: true };
}

const BUDGET_FIELDS = new Set(["maxAttempts", "maxTotalAttempts", "maxReplans", "maxModelTurns"]);

export function parseTaskBudget(value: unknown): ContractResult<TaskBudget | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (!isRecord(value)) return invalid("CONTEXT_INVALID", "budget 必须是对象");
  for (const key of Object.keys(value)) {
    if (!BUDGET_FIELDS.has(key)) {
      return invalid("CONTEXT_INVALID", `budget 包含不支持的字段：${key}`);
    }
  }
  const budget: TaskBudget = {};
  if (value.maxAttempts !== undefined) {
    if (!isPositiveInt(value.maxAttempts) || value.maxAttempts > 100) {
      return invalid("CONTEXT_INVALID", "budget.maxAttempts 必须是 1..100 的整数");
    }
    budget.maxAttempts = value.maxAttempts;
  }
  if (value.maxTotalAttempts !== undefined) {
    if (!isPositiveInt(value.maxTotalAttempts) || value.maxTotalAttempts > 1000) {
      return invalid("CONTEXT_INVALID", "budget.maxTotalAttempts 必须是 1..1000 的整数");
    }
    budget.maxTotalAttempts = value.maxTotalAttempts;
  }
  if (value.maxReplans !== undefined) {
    if (!isNonNegativeInt(value.maxReplans) || value.maxReplans > 100) {
      return invalid("CONTEXT_INVALID", "budget.maxReplans 必须是 0..100 的整数");
    }
    budget.maxReplans = value.maxReplans;
  }
  if (value.maxModelTurns !== undefined) {
    if (!isPositiveInt(value.maxModelTurns) || value.maxModelTurns > 10_000) {
      return invalid("CONTEXT_INVALID", "budget.maxModelTurns 必须是 1..10000 的整数");
    }
    budget.maxModelTurns = value.maxModelTurns;
  }
  return Object.keys(budget).length === 0
    ? invalid("CONTEXT_INVALID", "budget 不能为空对象")
    : { ok: true, value: budget };
}

/** 构造并校验任务上下文；任何失败都发生在写消息/轮次之前。 */
export function buildTaskContext(input: BuildTaskContextInput): ContractResult<TaskContext> {
  if (!isNonEmptyString(input.turnId) || !isNonEmptyString(input.threadId) || !isNonEmptyString(input.botId)) {
    return invalid("CONTEXT_INVALID", "turnId、threadId、botId 必须是非空字符串");
  }
  if (input.goalId !== undefined && !isNonEmptyString(input.goalId)) {
    return invalid("CONTEXT_INVALID", "goalId 必须是非空字符串");
  }
  if (input.stepId !== undefined) {
    if (!isNonEmptyString(input.stepId)) return invalid("CONTEXT_INVALID", "stepId 必须是非空字符串");
    if (input.goalId === undefined) return invalid("CONTEXT_INVALID", "stepId 必须同时绑定 goalId");
  }
  if (input.attempt !== undefined) {
    if (!isPositiveInt(input.attempt)) return invalid("CONTEXT_INVALID", "attempt 必须是正整数");
    if (input.stepId === undefined) return invalid("CONTEXT_INVALID", "attempt 必须同时绑定 stepId");
  }
  if (input.leaseEpoch !== undefined && !isPositiveInt(input.leaseEpoch)) {
    return invalid("CONTEXT_INVALID", "leaseEpoch 必须是正整数");
  }
  if (input.daemonId !== undefined && !isNonEmptyString(input.daemonId)) {
    return invalid("CONTEXT_INVALID", "daemonId 必须是非空字符串");
  }
  if (input.connectionEpoch !== undefined && !isPositiveInt(input.connectionEpoch)) {
    return invalid("CONTEXT_INVALID", "connectionEpoch 必须是正整数");
  }
  if (!Number.isFinite(input.createdAt) || input.createdAt <= 0) {
    return invalid("CONTEXT_INVALID", "createdAt 必须是有效时间戳");
  }
  const scope = parseScope(input.scope);
  if (!scope.ok) return invalid(scope.code, scope.reason);
  if (input.objective !== undefined && (typeof input.objective !== "string" || input.objective.length > MAX_TEXT)) {
    return invalid("CONTEXT_INVALID", "objective 无效");
  }
  if (input.acceptance !== undefined && (typeof input.acceptance !== "string" || input.acceptance.length > MAX_TEXT)) {
    return invalid("CONTEXT_INVALID", "acceptance 无效");
  }
  const constraints = parseStringList(input.constraints, "constraints");
  if (!constraints.ok) return invalid(constraints.code, constraints.reason);
  const dependencyResults = parseDependencyResultList(input.dependencyResults, scope.value);
  if (!dependencyResults.ok) return invalid(dependencyResults.code, dependencyResults.reason);
  const binding = validateDependencyBinding(dependencyResults.value, input.goalId, input.stepId);
  if (!binding.ok) return invalid(binding.code, binding.reason);
  const inputArtifacts = parseArtifactList(input.inputArtifacts, scope.value);
  if (!inputArtifacts.ok) return invalid(inputArtifacts.code, inputArtifacts.reason);
  const subset = validateArtifactSubset(inputArtifacts.value, dependencyResults.value);
  if (!subset.ok) return invalid(subset.code, subset.reason);
  const budget = parseTaskBudget(input.budget);
  if (!budget.ok) return invalid(budget.code, budget.reason);
  return {
    ok: true,
    value: {
      schemaVersion: 1,
      contextVersion: TASK_CONTEXT_VERSION,
      ...(input.goalId === undefined ? {} : { goalId: input.goalId }),
      ...(input.stepId === undefined ? {} : { stepId: input.stepId }),
      turnId: input.turnId,
      threadId: input.threadId,
      ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
      botId: input.botId,
      ...(input.leaseEpoch === undefined ? {} : { leaseEpoch: input.leaseEpoch }),
      ...(input.daemonId === undefined ? {} : { daemonId: input.daemonId }),
      ...(input.connectionEpoch === undefined ? {} : { connectionEpoch: input.connectionEpoch }),
      scope: scope.value,
      ...(input.objective === undefined ? {} : { objective: input.objective }),
      ...(input.constraints === undefined ? {} : { constraints: constraints.value }),
      ...(input.acceptance === undefined ? {} : { acceptance: input.acceptance }),
      ...(dependencyResults.value.length === 0 ? {} : { dependencyResults: dependencyResults.value }),
      ...(inputArtifacts.value.length === 0 ? {} : { inputArtifacts: inputArtifacts.value }),
      ...(budget.value === undefined ? {} : { budget: budget.value }),
      createdAt: input.createdAt,
    },
  };
}

function parseCommonBinding(
  raw: Record<string, unknown>,
  expected: ContextExpectation,
): ContractResult<ContextScope> {
  if (raw.schemaVersion !== 1) return invalid("CONTEXT_VERSION_UNSUPPORTED", "schemaVersion 不是 1");
  if (raw.contextVersion !== TASK_CONTEXT_VERSION) {
    return invalid("CONTEXT_VERSION_UNSUPPORTED", `contextVersion 不是当前版本 ${TASK_CONTEXT_VERSION}`);
  }
  if (!isNonEmptyString(raw.turnId) || raw.turnId !== expected.turnId) {
    return invalid("CONTEXT_TURN_MISMATCH", "回执绑定的轮次与持久化记录不一致");
  }
  if (!isNonEmptyString(raw.threadId) || raw.threadId !== expected.threadId) {
    return invalid("CONTEXT_THREAD_MISMATCH", "回执绑定的会话与持久化记录不一致");
  }
  if (!isNonEmptyString(raw.botId) || raw.botId !== expected.botId) {
    return invalid("CONTEXT_OWNER_MISMATCH", "回执绑定的机器人与持久化记录不一致");
  }
  if (!sameOptional(raw.goalId as string | undefined, expected.goalId)) {
    return invalid("CONTEXT_GOAL_MISMATCH", "回执绑定的目标与持久化记录不一致");
  }
  if (!sameOptional(raw.stepId as string | undefined, expected.stepId)) {
    return invalid("CONTEXT_STEP_MISMATCH", "回执绑定的步骤与持久化记录不一致");
  }
  if (!sameOptional(raw.attempt as number | undefined, expected.attempt)) {
    return invalid("CONTEXT_ATTEMPT_MISMATCH", "回执绑定的尝试次数与持久化记录不一致");
  }
  if (!sameOptional(raw.leaseEpoch as number | undefined, expected.leaseEpoch)) {
    return invalid("CONTEXT_LEASE_EXPIRED", "回执来自已过期的执行连接代次");
  }
  if (!sameOptional(raw.daemonId as string | undefined, expected.daemonId)) {
    return invalid("CONTEXT_DAEMON_MISMATCH", "回执绑定的执行机与持久化记录不一致");
  }
  if (!sameOptional(raw.connectionEpoch as number | undefined, expected.connectionEpoch)) {
    return invalid("CONTEXT_CONNECTION_STALE", "回执来自已过期的执行机连接代次");
  }
  if (!Number.isFinite(raw.createdAt) || (raw.createdAt as number) <= 0) {
    return invalid("CONTEXT_INVALID", "上下文 createdAt 无效");
  }
  const scope = parseScope(raw.scope);
  if (!scope.ok) return invalid(scope.code, scope.reason);
  return scope;
}

/** 校验持久化上下文与当前 turn/step/bot/代次是否仍一致。 */
export function validateTaskContext(raw: unknown, expected: ContextExpectation): ContractResult<TaskContext> {
  if (!isRecord(raw)) return invalid("CONTEXT_MISSING", "任务上下文缺失");
  const scope = parseCommonBinding(raw, expected);
  if (!scope.ok) return invalid(scope.code, scope.reason);
  const constraints = parseStringList(raw.constraints, "constraints");
  if (!constraints.ok) return invalid(constraints.code, constraints.reason);
  if (raw.objective !== undefined && (typeof raw.objective !== "string" || raw.objective.length > MAX_TEXT)) {
    return invalid("CONTEXT_INVALID", "objective 无效");
  }
  if (raw.acceptance !== undefined && (typeof raw.acceptance !== "string" || raw.acceptance.length > MAX_TEXT)) {
    return invalid("CONTEXT_INVALID", "acceptance 无效");
  }
  if (raw.executorId !== undefined && !isNonEmptyString(raw.executorId)) {
    return invalid("CONTEXT_INVALID", "executorId 无效");
  }
  const budget = parseTaskBudget(raw.budget);
  if (!budget.ok) return invalid(budget.code, budget.reason);
  const dependencyResults = parseDependencyResultList(raw.dependencyResults, scope.value);
  if (!dependencyResults.ok) return invalid(dependencyResults.code, dependencyResults.reason);
  const dependencyBinding = validateDependencyBinding(
    dependencyResults.value,
    raw.goalId === undefined ? undefined : raw.goalId as string,
    raw.stepId === undefined ? undefined : raw.stepId as string,
  );
  if (!dependencyBinding.ok) return invalid(dependencyBinding.code, dependencyBinding.reason);
  const artifacts = parseArtifactList(raw.inputArtifacts, scope.value);
  if (!artifacts.ok) return invalid(artifacts.code, artifacts.reason);
  const subset = validateArtifactSubset(artifacts.value, dependencyResults.value);
  if (!subset.ok) return invalid(subset.code, subset.reason);
  return {
    ok: true,
    value: {
      schemaVersion: 1,
      contextVersion: TASK_CONTEXT_VERSION,
      ...(raw.goalId === undefined ? {} : { goalId: raw.goalId as string }),
      ...(raw.stepId === undefined ? {} : { stepId: raw.stepId as string }),
      turnId: raw.turnId as string,
      threadId: raw.threadId as string,
      ...(raw.attempt === undefined ? {} : { attempt: raw.attempt as number }),
      botId: raw.botId as string,
      ...(raw.executorId === undefined ? {} : { executorId: raw.executorId as string }),
      ...(raw.leaseEpoch === undefined ? {} : { leaseEpoch: raw.leaseEpoch as number }),
      scope: scope.value,
      ...(raw.objective === undefined ? {} : { objective: raw.objective as string }),
      ...(raw.constraints === undefined ? {} : { constraints: constraints.value }),
      ...(raw.acceptance === undefined ? {} : { acceptance: raw.acceptance as string }),
      ...(dependencyResults.value.length === 0 ? {} : { dependencyResults: dependencyResults.value }),
      ...(raw.inputArtifacts === undefined ? {} : { inputArtifacts: artifacts.value }),
      ...(budget.value === undefined ? {} : { budget: budget.value }),
      createdAt: raw.createdAt as number,
    },
  };
}

export interface ReceiptExpectation extends ContextExpectation {
  status?: ResultReceiptStatus;
  /** 任务授权范围；回执本身不带 scope，产物引用按该范围校验。 */
  scope: ContextScope;
}

/** 回执绑定校验：与任务上下文共用身份/任务/步骤/轮次/尝试/代次字段，但不含 scope/createdAt。 */
function parseReceiptBinding(raw: Record<string, unknown>, expected: ContextExpectation): ContractResult<true> {
  if (raw.schemaVersion !== 1) return invalid("CONTEXT_VERSION_UNSUPPORTED", "schemaVersion 不是 1");
  if (raw.contextVersion !== TASK_CONTEXT_VERSION) {
    return invalid("CONTEXT_VERSION_UNSUPPORTED", `contextVersion 不是当前版本 ${TASK_CONTEXT_VERSION}`);
  }
  if (!isNonEmptyString(raw.turnId) || raw.turnId !== expected.turnId) {
    return invalid("CONTEXT_TURN_MISMATCH", "回执绑定的轮次与持久化记录不一致");
  }
  if (!isNonEmptyString(raw.threadId) || raw.threadId !== expected.threadId) {
    return invalid("CONTEXT_THREAD_MISMATCH", "回执绑定的会话与持久化记录不一致");
  }
  if (!isNonEmptyString(raw.botId) || raw.botId !== expected.botId) {
    return invalid("CONTEXT_OWNER_MISMATCH", "回执绑定的机器人与持久化记录不一致");
  }
  if (!sameOptional(raw.goalId as string | undefined, expected.goalId)) {
    return invalid("CONTEXT_GOAL_MISMATCH", "回执绑定的目标与持久化记录不一致");
  }
  if (!sameOptional(raw.stepId as string | undefined, expected.stepId)) {
    return invalid("CONTEXT_STEP_MISMATCH", "回执绑定的步骤与持久化记录不一致");
  }
  if (!sameOptional(raw.attempt as number | undefined, expected.attempt)) {
    return invalid("CONTEXT_ATTEMPT_MISMATCH", "回执绑定的尝试次数与持久化记录不一致");
  }
  if (!sameOptional(raw.leaseEpoch as number | undefined, expected.leaseEpoch)) {
    return invalid("CONTEXT_LEASE_EXPIRED", "回执来自已过期的执行连接代次");
  }
  return { ok: true, value: true };
}

/** 校验结果回执；重复/终态结果由调用方在进入本函数前按持久化状态拒绝。 */
export function validateResultReceipt(raw: unknown, expected: ReceiptExpectation): ContractResult<ResultReceipt> {
  if (!isRecord(raw)) return invalid("RECEIPT_MISSING", "结果回执缺失");
  if (!isNonEmptyString(raw.receiptId) || raw.receiptId.length > 200) {
    return invalid("RECEIPT_INVALID", "receiptId 无效");
  }
  const binding = parseReceiptBinding(raw, expected);
  if (!binding.ok) return invalid(binding.code, binding.reason);
  if (typeof raw.status !== "string" || !RESULT_STATUSES.includes(raw.status as ResultReceiptStatus)) {
    return invalid("RECEIPT_INVALID", "未知的回执状态");
  }
  if (expected.status !== undefined && raw.status !== expected.status) {
    return invalid("RECEIPT_STATUS_MISMATCH", "回执状态与执行端上报不一致");
  }
  if (typeof raw.summary !== "string" || raw.summary.length > MAX_TEXT) {
    return invalid("RECEIPT_INVALID", "summary 无效");
  }
  if (raw.executorId !== undefined && !isNonEmptyString(raw.executorId)) {
    return invalid("RECEIPT_INVALID", "executorId 无效");
  }
  if (raw.slotId !== undefined && !isNonEmptyString(raw.slotId)) {
    return invalid("RECEIPT_INVALID", "slotId 无效");
  }
  const artifacts = parseArtifactList(raw.artifactRefs, expected.scope);
  if (!artifacts.ok) return invalid(artifacts.code, artifacts.reason);
  const evidence = parseStringList(raw.evidenceRefs, "evidenceRefs");
  if (!evidence.ok) return invalid(evidence.code, evidence.reason);
  const unverified = parseStringList(raw.unverified, "unverified");
  if (!unverified.ok) return invalid(unverified.code, unverified.reason);
  const usage = parseUsage(raw.usage);
  if (!usage.ok) return invalid(usage.code, usage.reason);
  if (!Number.isFinite(raw.completedAt) || (raw.completedAt as number) <= 0) {
    return invalid("RECEIPT_INVALID", "completedAt 无效");
  }
  if ((raw.completedAt as number) > Date.now() + 5 * 60_000) {
    return invalid("RECEIPT_FROM_FUTURE", "回执时间超出允许的时钟偏差");
  }
  return {
    ok: true,
    value: {
      schemaVersion: 1,
      receiptId: raw.receiptId,
      contextVersion: TASK_CONTEXT_VERSION,
      ...(raw.goalId === undefined ? {} : { goalId: raw.goalId as string }),
      ...(raw.stepId === undefined ? {} : { stepId: raw.stepId as string }),
      turnId: raw.turnId as string,
      threadId: raw.threadId as string,
      ...(raw.attempt === undefined ? {} : { attempt: raw.attempt as number }),
      botId: raw.botId as string,
      ...(raw.executorId === undefined ? {} : { executorId: raw.executorId as string }),
      ...(raw.slotId === undefined ? {} : { slotId: raw.slotId as string }),
      ...(raw.leaseEpoch === undefined ? {} : { leaseEpoch: raw.leaseEpoch as number }),
      status: raw.status as ResultReceiptStatus,
      summary: raw.summary,
      artifactRefs: artifacts.value,
      evidenceRefs: evidence.value,
      unverified: unverified.value,
      ...(usage.value === undefined ? {} : { usage: usage.value }),
      completedAt: raw.completedAt as number,
    },
  };
}
