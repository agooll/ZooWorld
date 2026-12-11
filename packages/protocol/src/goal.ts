import type { FailureClass, JsonObject } from "./core.ts";
import type { StepChangesetEntry } from "./workspace.ts";

export type GoalStatus =
  | "planning"
  | "running"
  | "waiting_approval"
  | "waiting_verification"
  | "waiting_review"
  | "waiting_daemon"
  | "waiting_retry"
  | "result_unknown"
  | "blocked"
  | "completed"
  | "failed"
  | "cancelled";

export type GoalStepStatus =
  | "pending"
  | "running"
  | "waiting_approval"
  | "verifying"
  | "waiting_review"
  | "completed"
  | "failed"
  | "result_unknown"
  | "blocked"
  /** P5：跨机产物哈希核验失败；阻塞后续步骤，需人工处理。 */
  | "artifact_verification_failed"
  | "skipped"
  | "cancelled";

/** 独立验收探针：只做声明式文件检查，禁止执行命令或脚本。 */
export type GoalProbeKind = "file_exists" | "file_contains" | "json_path_equals";

export interface GoalProbeSpec {
  id: string;
  kind: GoalProbeKind;
  /** 相对 daemon 固定 workspace 的路径。 */
  path: string;
  /** file_contains：必须全部出现的文本。 */
  contains?: string[];
  /** json_path_equals：点分字段路径，可带数组下标，如 scripts.build 或 items[0].ok。 */
  jsonPath?: string;
  /** json_path_equals：期望的 JSON 原始值。 */
  expected?: string | number | boolean | null;
}

export type GoalProbeStatus = "pass" | "fail" | "unverifiable";

export interface GoalProbeResult {
  id: string;
  kind: GoalProbeKind;
  path: string;
  status: GoalProbeStatus;
  /** 稳定错误枚举，避免回传文件内容或期望值。 */
  code?: string;
  message?: string;
}

/** 独立验收只由 daemon 探针给出结论；模型文本和人工验收都不能替代。 */
export interface GoalVerificationInfo {
  id: string;
  goalId: string;
  stepId?: string;
  attempt: number;
  turnId?: string;
  status: "pending" | GoalProbeStatus;
  specs: GoalProbeSpec[];
  specsDigest: string;
  results: GoalProbeResult[];
  daemonGeneration?: number;
  workspace?: string;
  /** P3：写步骤验收通过时冻结的变更集；只读步骤没有。 */
  changeset?: StepChangesetEntry[];
  code?: string;
  message?: string;
  createdAt: number;
  verifiedAt?: number;
}

export type GoalVerificationMode = "probe" | "legacy_text" | "manual";

/** 自动生成、但必须人工批准后才会应用的候选重规划方案。 */
export interface GoalPlanStep {
  title: string;
  instruction: string;
  acceptance: string;
  checks: GoalChecks;
  dependsOn: number[];
  maxAttempts: number;
  /** Phase C：完整保留步骤执行负责人、目录、访问模式、资源与能力约束。 */
  ownerBotId?: string;
  workspace?: string;
  /** P3：候选方案也保留访问模式与资源声明。 */
  accessMode?: "readonly" | "write";
  resources?: string[];
  requiredCapabilities?: string[];
}

export interface GoalCandidatePlan {
  id: string;
  createdAt: number;
  reason?: string;
  steps: GoalPlanStep[];
  /** 生成时的风险提示；首阶段所有候选都必须人工批准。 */
  notes?: string[];
}

export type GoalAction = "continue" | "retry" | "replan" | "review" | "wait" | "complete" | "fail";

export interface GoalChecks {
  requireText?: boolean;
  requireTool?: boolean;
  contains?: string[];
  regex?: string;
  manual?: boolean;
  probes?: GoalProbeSpec[];
}

/** P4：绑定到单个步骤的追加说明；仅在该步骤下一次构造 prompt 时注入。 */
export interface StepInstructionInfo {
  id: string;
  text: string;
  createdAt: number;
}

/** Phase A：按 (goalId, stepId, attempt) 维度的未确认副作用/失败风险记录。 */
export interface GoalAttemptRiskInfo {
  goalId: string;
  stepId: string;
  stepSeq?: number;
  stepTitle?: string;
  attempt: number;
  turnId?: string;
  reasons: string[];
  revision: number;
  confirmedRevision: number;
  confirmedAt?: number;
  updatedAt: number;
}

export interface GoalStepInfo {
  id: string;
  goalId: string;
  /** 该步骤的负责机器人；创建目标时显式指定或继承目标所属 bot；派发前必须仍存在。 */
  ownerBotId?: string;
  /** P2：该步骤领取的执行槽标识；重试会使用新的 lane 线程与槽。 */
  slotId?: string;
  /** 该步骤首次派发时创建的独立工作线程；重试复用，不占用用户原会话。 */
  laneThreadId?: string;
  /** 该步骤授权的执行目录（相对或绝对）；省略表示 daemon 默认 workspace。 */
  workspace?: string;
  /** P3：write 步骤的基线来源目录；隔离工作区路径写回 workspace，原目录保留在这里。 */
  workspaceBase?: string;
  /** P3：访问模式；默认 readonly，完全兼容 P2。write 必须使用独立隔离工作区。 */
  accessMode?: "readonly" | "write";
  /** P3：声明式互斥资源键（已规整为小写、去空白、去重排序）。 */
  resources?: string[];
  /** P5：该步骤要求的执行机能力（如 os:linux、platform:win32）；为空表示任意在线执行机。 */
  requiredCapabilities?: string[];
  /** P5：当前绑定的执行机与逻辑租约代次；首次分配、跨机迁移和重试都会推进租约。 */
  daemonId?: string;
  leaseEpoch?: number;
  /** P3：write 步骤冻结的增删改变更集；只作为审计与下游输入，不替代回执校验。 */
  changeset?: StepChangesetEntry[];
  /** P4：用户针对该步骤的追加说明；只在本步骤执行/重试 prompt 中注入，不串入兄弟步骤。 */
  instructions?: StepInstructionInfo[];
  /** 该步骤输入包的单调版本；重试或延迟派发会推进，用于审计实际使用的依赖快照。 */
  inputVersion?: number;
  /** 已验收回执 id；只有校验通过的完成回执才能成为下游依赖。 */
  receiptId?: string;
  seq: number;
  title: string;
  instruction: string;
  acceptance: string;
  checks: GoalChecks;
  dependsOn: number[];
  status: GoalStepStatus;
  attempt: number;
  maxAttempts: number;
  turnId?: string;
  checkpoint?: JsonObject;
  result?: string;
  error?: string;
  failureClass?: FailureClass;
  verificationMode?: GoalVerificationMode;
  verification?: GoalVerificationInfo;
  writebackState?: "pending" | "applied" | "conflict" | "error";
  reviewedAttempt?: number;
  reviewDecision?: "accept" | "reject";
  reviewedAt?: number;
  reviewedSpecsDigest?: string;
  startedAt?: number;
  endedAt?: number;
  updatedAt: number;
}

export interface GoalInfo {
  id: string;
  threadId: string;
  /** 目标所属机器人；从线程解析，旧记录迁移时回填。 */
  botId?: string;
  title: string;
  objective: string;
  acceptance: string;
  checks?: GoalChecks;
  status: GoalStatus;
  /** 目标控制状态的单调版本号；人工重规划用它做 CAS，纯展示字段不应单独推进。 */
  version: number;
  currentStepId?: string;
  currentAttempt: number;
  maxAttempts: number;
  nextActionAt?: number;
  blockReason?: string;
  recommendedAction?: "retry" | "replan" | "review" | "cancel";
  lastError?: string;
  checkpoint?: JsonObject;
  steps: GoalStepInfo[];
  /** 生命周期预算；任何失败、取消、重启或手动重规划都不会清零。 */
  maxReplans: number;
  replanCount: number;
  maxPlanTurns: number;
  planTurnsUsed: number;
  maxTotalAttempts: number;
  totalAttempts: number;
  maxModelTurns?: number;
  budgetSummary?: {
    maxModelTurns: number | null;
    reserved: number;
    committed: number;
    held: number;
    released: number;
    used: number;
    remaining: number | null;
  };
  /** 等待人工批准的候选重规划方案。 */
  candidatePlan?: GoalCandidatePlan;
  /** 目标级独立验收结果（存在目标级 probes 时）。 */
  reviewDecision?: "accept" | "reject";
  reviewedAt?: number;
  reviewedEvidenceDigest?: string;
  /** Phase A：当前目标尚未确认的潜在副作用风险集合（跨步骤与历史 attempt）。 */
  unresolvedRisks?: GoalAttemptRiskInfo[];
  goalVerification?: GoalVerificationInfo;
  boostMode?: boolean;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
}

export type MemoryCategory = "about_you" | "how_to" | "prohibition" | "project" | "fact" | "ephemeral";

export interface MemoryDreamIdea {
  title: string;
  prompt: string;
  cron?: string;
  rationale: string;
}

export interface MemoryDreamRunInfo {
  id: string;
  status: "running" | "completed" | "failed";
  startedAt: number;
  endedAt?: number;
  scannedMemories: number;
  scannedMessages: number;
  learnedCount: number;
  outdatedCount: number;
  archivedCount: number;
  ideas: MemoryDreamIdea[];
  summary?: string;
  error?: string;
}

export interface MemoryInfo {
  id: string;
  /** 记忆来源机器人；global/thread 仅所属机器人可见，user 跨所有机器人共享，room 仅所属房间共享。 */
  botId: string;
  scope: "user" | "global" | "thread" | "room";
  threadId?: string;
  /** P4：room 范围记忆所属房间；个人记忆为空。 */
  roomId?: string;
  /** P4：团队事实必须先 proposed，用户确认后才 accepted；个人记忆默认 accepted。 */
  status: "proposed" | "accepted" | "rejected" | "superseded";
  /** 被替代的旧记忆指向新版本；仅 superseded 状态有意义。 */
  supersededBy?: string;
  /** 新版本记忆指向被替代的旧版本。 */
  supersedesId?: string;
  proposedByBotId?: string;
  confirmedBy?: string;
  confirmedAt?: number;
  key: string;
  value: string;
  source: string;
  sourceRef?: string;
  confidence: number;
  tags: string[];
  category?: MemoryCategory;
  expiresAt?: number;
  useCount?: number;
  lastUsedAt?: number;
  evidenceQuote?: string;
  archivedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface GoalMetrics {
  totalGoals: number;
  completed: number;
  failed: number;
  cancelled: number;
  blocked: number;
  resultUnknown: number;
  completionRate: number;
  humanInterventions: number;
  retries: number;
  replans: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
  averageDurationMs: number;
}

export interface GoalDraftResponse {
  title: string;
  objective: string;
  acceptance: string;
  steps: Array<{
    title: string;
    instruction: string;
    acceptance: string;
    accessMode: "read" | "write";
    dependsOnSeqs: number[];
  }>;
  probes: GoalProbeSpec[];
}
