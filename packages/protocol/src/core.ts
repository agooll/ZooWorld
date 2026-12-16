export type JsonObject = Record<string, unknown>;
export const DEFAULT_MODEL = "opencode-go/crouton-alpha-free";

/**
 * 任务上下文契约版本。
 *
 * 版本号只随字段语义的破坏性变更递增；新增可选字段不递增。
 * 运行时必须拒绝缺失或与当前版本不一致的上下文，不能按“尽力解析”继续执行。
 */
export const TASK_CONTEXT_VERSION = 1;

/** P4 起支持个人与房间范围；project 仍未实现，运行时一律 fail closed。 */
export const SUPPORTED_CONTEXT_SCOPES = ["personal", "room"] as const;

export type ContextScopeKind = "personal" | "room" | "project";

/**
 * 任务授权范围。id 只在 room/project 下有意义；personal 不使用外部 id。
 * 该结构是数据边界声明，不是访问授权本身；读取方仍须校验成员关系。
 */
export interface ContextScope {
  kind: ContextScopeKind;
  id?: string;
}

/**
 * 版本化产物引用。哈希只证明内容完整，不证明产物正确或访问获准。
 * storage 是存储端说明；uri 是引用，不是可直接信任的本地路径。
 * worker：P1 Worker 自己的不可变结果存储，可按 artifactId + version 读取并重算 SHA256。
 */
export interface ArtifactRef {
  artifactId: string;
  version: number;
  sha256: string;
  mediaType?: string;
  bytes?: number;
  storage: "workspace" | "upload" | "external" | "worker";
  uri: string;
  accessScope: ContextScope;
}

/**
 * 依赖步骤结果的引用；只携带已验收摘要、证据和产物，不携带对方完整会话。
 * P1 起由 Worker 在派发下一步骤前从已校验回执中构造，并经产物哈希复核。
 */
export interface DependencyResultRef {
  goalId: string;
  stepId: string;
  attempt: number;
  receiptId: string;
  summary: string;
  artifactRefs: ArtifactRef[];
  /** 上游回执中的证据引用；仍只是引用，不是授权。 */
  evidenceRefs?: string[];
}

/** 事务化任务预算；调度以 SQLite 中的 goal_budget_ledger 账本为真值。 */
export interface TaskBudget {
  maxAttempts?: number;
  maxTotalAttempts?: number;
  maxReplans?: number;
  maxModelTurns?: number;
}

/**
 * 版本化任务上下文（P0 已接线到 Worker 的 turn 创建与回执校验）。
 *
 * 身份、任务/步骤/轮次/尝试、连接代次、授权范围和 contextVersion 必须同时绑定；
 * 任一字段与持久化事实不一致时，回执不得推进目标或步骤。
 */
export interface TaskContext {
  schemaVersion: 1;
  contextVersion: typeof TASK_CONTEXT_VERSION;
  goalId?: string;
  stepId?: string;
  turnId: string;
  threadId: string;
  attempt?: number;
  /** 该轮实际使用配置的机器人；不是模型标识，也不能由外部请求覆盖。 */
  botId: string;
  /** P5：实际承接该轮的执行机标识；旧记录没有。 */
  daemonId?: string;
  /** 预留：未来执行槽/执行机标识；P0 不写入。 */
  executorId?: string;
  /** P5：派发时该执行机的物理连接代次；只用于拒绝旧连接的迟到回执。 */
  connectionEpoch?: number;
  /** P5：步骤逻辑租约代次；由 goal_steps 维护，与物理连接代次解耦。 */
  leaseEpoch?: number;
  scope: ContextScope;
  objective?: string;
  constraints?: string[];
  acceptance?: string;
  /** P1：已验收依赖步骤的摘要、证据与产物引用；不包含对方完整对话或私有记忆。 */
  dependencyResults?: DependencyResultRef[];
  /** P1：本步骤可读取的产物引用；必须与 dependencyResults 中的产物一致。 */
  inputArtifacts?: ArtifactRef[];
  /** 预留：P1 预算快照；P0 不写入。 */
  budget?: TaskBudget;
  createdAt: number;
}

export type ResultReceiptStatus = "completed" | "failed" | "cancelled" | "result_unknown";

export type FailureClass = "none" | "before_accept" | "after_accept" | "verification_failed" | "unknown";

export interface UsageInfo {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  /** B2：引擎/API 实际回报的缓存读取词元；不在上报中时省略，绝不按 0 计。 */
  cachedReadTokens?: number;
  /** API 实际回报的缓存写入词元（如 Anthropic cache_creation_input_tokens / Pi cacheWrite）。 */
  cachedWriteTokens?: number;
  /** API 实际回报的推理/思考词元（如 OpenAI reasoning_tokens / Gemini thoughtsTokenCount）。 */
  reasoningTokens?: number;
}

/**
 * 版本化结果回执。
 *
 * P1 把内部 turn.end 回执持久化为步骤绑定的完成凭证，并只允许校验通过的完成回执
 * 作为下游依赖。当前仍没有接受外部 bot 任意回执的 HTTP/WebSocket 入口。
 */
export interface ResultReceipt {
  schemaVersion: 1;
  receiptId: string;
  contextVersion: typeof TASK_CONTEXT_VERSION;
  goalId?: string;
  stepId?: string;
  turnId: string;
  threadId: string;
  attempt?: number;
  botId: string;
  /** 预留：P1 执行槽标识。 */
  executorId?: string;
  slotId?: string;
  leaseEpoch?: number;
  status: ResultReceiptStatus;
  summary: string;
  artifactRefs: ArtifactRef[];
  evidenceRefs: string[];
  unverified: string[];
  usage?: UsageInfo;
  completedAt: number;
}

export type ApprovalStatus = "pending" | "dispatching" | "allowed" | "denied" | "expired" | "unknown";
