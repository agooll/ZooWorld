import type { ApprovalStatus, ArtifactRef, FailureClass, UsageInfo } from "./core.ts";
import type {
  AwayDigestConfig,
  McpGovernanceConfig,
  PinnedAppInfo,
  SentinelGuardConfig,
  UserProfileInfo,
  UserQuestionInfo,
  VoiceConfig,
} from "./agent-extras.ts";
import type { DaemonEmailInboundItem, DaemonEmailPollRule } from "./channels.ts";
import type { DiscoveredMcpServer, EcosystemDiscoveryResult } from "./ecosystem.ts";
import type { GoalDraftResponse, GoalInfo, GoalProbeResult, GoalProbeSpec, GoalProbeStatus, MemoryInfo } from "./goal.ts";
import type { ApprovalMode, GlobalPermissionConfig, SavedPlanInfo } from "./permissions.ts";
import type { FolderWatchFileEvent, FolderWatchRule, RoutineInfo } from "./routine.ts";
import type {
  ApprovalAutoReason,
  AttachmentInfo,
  BotInfo,
  BotTaskInfo,
  BrowserChallengeKind,
  BrowserConfig,
  BrowserInteractiveElement,
  BrowserProfileMode,
  BrowserRemoteInputAction,
  BrowserSessionState,
  BrowserSessionStatus,
  CheckBackInfo,
  ConditionWaitInfo,
  CToolName,
  ExternalSessionSummary,
  MessageInfo,
  RoomInfo,
  TeamChangeReceiptInfo,
  ThreadInfo,
  ThreadTodoItem,
  ToolActivity,
  TurnExecutionMode,
  TurnInfo,
  TurnMode,
  TurnTraceInfo,
  WorkspaceChangeFile,
  WorkspaceCheckItemResult,
  WorkspaceCommitSummary,
} from "./thread.ts";
import type { StepChangesetEntry, WorkspaceConflict } from "./workspace.ts";

export interface RoomSmartDecision {
  action: "respond" | "silence";
  botIds: string[];
  reason?: string;
}

// P3 受控工作区与结构化变更集的唯一实现；Worker、daemon 和测试共用。
export * from "./workspace.ts";
// P4 受控确定性 Router（显式 @提及 + 协调者回退）；Web、Worker 与测试共用。
export * from "./router.ts";
// 独立验收探针的规范化、摘要与判定；统一经本入口对外，调用方不得再深层引用 probes.ts。
// 同步哈希以 probeSha256Hex 别名转出，保留原探针实现对 null 的字符串化语义与函数身份。
export {
  evaluateProbeResults,
  normalizeProbePath,
  normalizeProbeSpecs,
  probeSpecsDigest,
  sha256Hex as probeSha256Hex,
  stableStringify,
} from "./probes.ts";
export type { ProbeVerdict } from "./probes.ts";

// 按领域拆分的协议契约；对外仍统一经本入口重导出，不新增外部对内部子文件的耦合。
export * from "./core.ts";
export * from "./permissions.ts";
export * from "./thread.ts";
export * from "./goal.ts";
export * from "./routine.ts";
export * from "./ecosystem.ts";
import type { EngineCapabilityMatrix } from "./capabilities.ts";
export * from "./capabilities.ts";
export * from "./channels.ts";
export * from "./bundle-md.ts";
export * from "./bot-avatar.ts";
export * from "./context-window.ts";
export * from "./agent-extras.ts";
export * from "./dlp.ts";
import type { ChannelBridgeInfo } from "./channels.ts";

// 健康协议版本/能力由 packages/protocol/health-contract.mjs 单一维护，桌面入口与 Worker 共用。
export { HEALTH_CAPABILITIES, HEALTH_PROTOCOL_VERSION } from "../health-contract.mjs";
// API Profile 命名空间、URL 规范化、双层指纹与脱敏契约由 packages/protocol/api-profile-contract.mjs 单一维护。
export {
  API_AUTH_MODES,
  API_PROFILE_ID_PATTERN,
  API_PROTOCOLS,
  LLM_ENV_VAR_PATTERN,
  PI_MODEL_PREFIX,
  canonicalBindingPayload,
  canonicalProfileConfigPayload,
  computeBindingFingerprint,
  computeConfigFingerprint,
  findSecretFieldPaths,
  formatPiModelId,
  isDirectModelReference,
  isLoopbackHostname,
  isPiModelReference,
  isSecretFieldKey,
  normalizeApiBaseUrl,
  normalizeBindingScope,
  normalizeLegacyModelId,
  normalizeScopeOrigin,
  parsePiModelId,
  sanitizeApiErrorMessage,
  sha256Hex,
  sha256HexSync,
} from "../api-profile-contract.mjs";

export type ApiProtocol = "openai-compatible" | "anthropic-messages" | "google-generative-ai";
export type ApiAuthMode = "desktop_keychain" | "env";

export interface ApiProfileModelSpec {
  id: string;
  label?: string;
  maxOutputTokens?: number;
  contextWindow?: number;
  supportsVision?: boolean;
}

/** 严禁包含任何密钥明文或密钥片段的 API 接口配置。 */
export const MAX_API_PROFILE_MODELS = 1_000;

export interface ApiProfileInfo {
  id: string;
  name: string;
  protocol: ApiProtocol;
  baseUrl: string;
  models: ApiProfileModelSpec[];
  authMode: ApiAuthMode;
  envVarName?: string;
  enabled: boolean;
  version: number;
  configFingerprint: string;
  updatedAt: number;
}

/** 派发到 Daemon 的最小非敏感目标索引；不含 baseUrl / envVarName / apiKey。 */
export interface ApiTurnTarget {
  profileId: string;
  modelId: string;
  configFingerprint: string;
}

export interface ConfiguredApiProfileStatus {
  profileId: string;
  configFingerprint: string;
}

/**
 * 显式测试连接的错误分类。401/403/429 必须分开显示：
 * 403 常见于 OpenCode 免费档模型禁止 harness 直连，不应被误报成密钥无效。
 */
export type ApiProfileTestErrorCategory =
  | "unauthorized"
  | "forbidden_model"
  | "rate_limited"
  | "network"
  | "invalid_config"
  | "upstream_error";

export interface EffortOption {
  value: string;
  label: string;
}

export interface ModelOption {
  id: string;
  label: string;
  provider: string;
  free?: boolean;
  contextWindow?: number;
  engine?: "acp" | "pi";
  apiProfileId?: string;
  supportsTools?: boolean;
  supportsVision?: boolean;
  /** 该模型能否随消息携带图片/文件附件；缺省按 false 处理。 */
  supportsAttachments?: boolean;
  /** 目录分组：同一来源（ACP provider 或某个 API Profile）共享同一个 id。 */
  groupId?: string;
  /** 分组标题，如 `DeepSeek · API Key`。 */
  groupLabel?: string;
  /** 来源类型：本机 ACP 引擎，或用户配置的 API Key。 */
  sourceKind?: "acp" | "api_key";
  executable?: boolean;
  unavailableReason?: string;
  /** 由 ACP 配置探测得到的推理档位；仅当前引擎/模型实际返回时存在。 */
  efforts?: EffortOption[];
  /** 引擎返回的当前档位（可能为 default、medium 等）；未探测时省略。 */
  effortDefault?: string;
  /** 多引擎 ACP：归属的 ACP 引擎 ID（非 opencode 默认引擎时存在）。 */
  acpEngineId?: string;
  /** 该模型由 Daemon 上报的引擎能力矩阵快照。 */
  capabilities?: Partial<EngineCapabilityMatrix>;
}

export interface AcpEngineModelSpec {
  id: string;
  label?: string;
}

export interface AcpEngineInfo {
  id: string;
  name: string;
  enabled: boolean;
  builtIn?: boolean;
  detected?: boolean;
  version?: string;
  models?: AcpEngineModelSpec[];
  error?: string;
  capabilities?: Partial<EngineCapabilityMatrix>;
}

export interface AcpEngineInput {
  id: string;
  name: string;
  command: string;
  args: string[];
  enabled: boolean;
  models?: AcpEngineModelSpec[];
  capabilities?: Partial<EngineCapabilityMatrix>;
}

/** 一组当前不可用的模型来源：不进可选列表，只用于展示原因与设置引导。 */
export interface UnavailableModelGroup {
  id: string;
  label: string;
  sourceKind: "acp" | "api_key";
  reasonCode: "missing_key" | "pending_auth" | "missing_pi_runtime" | "daemon_offline";
  reason: string;
  action: "open_settings" | "none";
}

/**
 * 2A：单个引擎（ACP 提供方 / API Key Profile）的用量视图。
 * quotaWindows 只在执行端真的上报配额时才有；没有配额接口时由 quotaNote 说明，
 * 前端不得据此画估算进度条。
 */
export interface EngineUsageGroup {
  groupId: string;
  label: string;
  sourceKind: "acp" | "api_key";
  /** 本机统计窗口内的回合数与真实 token 数。 */
  turns: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd?: number;
  lastUsedAt?: number;
  /** 执行端上报的官方配额窗口；未接入配额接口时省略。 */
  quotaWindows?: Array<{ id: string; label: string; usedPercent: number; resetsAt?: string }>;
  /** 关于配额的诚实说明：可查或不可查、统计口径。 */
  quotaNote: string;
}

export interface EngineUsageInfo {
  /** 本机统计窗口天数。 */
  windowDays: number;
  checkedAt: number;
  /** 是否存在可查询的官方配额接口；false 时只展示本机真实统计。 */
  quotaSupported: boolean;
  note: string;
  groups: EngineUsageGroup[];
}

export interface EngineInfo {
  instanceId: "opencode";
  displayName: "OpenCode";
  available: boolean;
  reason?: string;
  /** 新会话实际采用的默认模型：用户偏好可用时优先，否则回退到执行端默认。 */
  defaultModel: string;
  /** 本机执行端上报的默认模型，仅用于回退说明。 */
  daemonDefaultModel?: string;
  /** 用户保存的默认模型偏好；模型暂时不可用时仍保留。 */
  preferredDefaultModel?: string;
  /** 偏好已保存但当前未生效时的中性说明。 */
  defaultModelFallbackReason?: string;
  workerInstanceId?: string;
  apiProfiles?: ApiProfileInfo[];
  models: ModelOption[];
  /** 当前不可用的模型来源；这些来源下的模型不会出现在 models 中。 */
  unavailableModelGroups?: UnavailableModelGroup[];
  /** 多引擎 ACP 注册与本机 CLI 探测状态列表。 */
  acpEngines?: AcpEngineInfo[];
}

/** 可持久化的非秘密用户偏好；秘密值不得进入此结构或云端。 */
export interface UserSettings {
  schemaVersion: 1;
  userPreferredDefaultModel?: string;
  /** 全局放行模式：full = 完全放行（不弹任何工具审批窗，对标 OpenMausBot Full access）；ask = 按细粒度权限策略与审批卡询问。 */
  approvalMode?: ApprovalMode;
  /** 全局默认操作权限；单聊与群聊未单独设置的项均跟随此配置。 */
  globalPermissions?: GlobalPermissionConfig;
  /** 受控浏览器运行策略与持久化空间 / 外接 CDP 配置。 */
  browserConfig?: BrowserConfig;
  /** 全局备用推理模型链（主模型限流/网络/服务故障时按序自动切换）。 */
  backupModels?: string[];
  /** Sentinel 高危红线护栏（即便 Full Access 也强制确认外发/强推/删库/付款）。 */
  sentinelGuard?: SentinelGuardConfig;
  /** MCP 调用超时与返回内容预算治理。 */
  mcpGovernance?: McpGovernanceConfig;
  /** 主动式「离开摘要」配置。 */
  awayDigest?: AwayDigestConfig;
  /** 语音听写（STT）与自动朗读（TTS）偏好。 */
  voiceConfig?: VoiceConfig;
  /** 是否跨伙伴共享 /learn 沉淀的可复用经验技能。 */
  shareLearnedSkills?: boolean;
}

export interface InboxSummary {
  pendingApprovals: number;
  proposedMemories: number;
  attentionGoals: number;
}

export interface InboxData {
  pendingApprovals: ApprovalInfo[];
  proposedMemories: MemoryInfo[];
  attentionGoals: GoalInfo[];
  attentionTurns?: TurnInfo[];
}

export interface ApprovalOption {
  id: string;
  name: string;
  kind: string;
}

/** 审批操作的结构化描述；禁止包含 diff、newString、content 等文件内容。 */
export type ApprovalOperationKind = "read" | "edit" | "shell" | "glob" | "external" | "other";

export interface ApprovalDescriptor {
  /** Aster 归一化后的操作类型，用于授权匹配和卡片展示。 */
  kind: ApprovalOperationKind;
  /** 引擎原始 kind（read/edit/execute/search/other），仅用于审计。 */
  engineKind: string;
  /** 规范绝对路径；只有通过真实路径检查时才存在。 */
  path?: string;
  /** 平台化路径比较键；由 daemon 按自己的平台生成，Worker 不自行猜平台。 */
  pathKey?: string;
  /** 多路径工具（move/copy/批量）的全部已验证目标；单路径时省略。 */
  paths?: Array<{ path: string; pathKey: string }>;
  /** daemon 的平台标识（win32/darwin/linux 等），用于审计与迁移判断。 */
  pathPlatform?: string;
  /** 引擎报出的原始路径；未通过检查时用于说明“不可验证”。 */
  rawPath?: string;
  /** shell 载荷中的命令；2.1.0 只提供可执行文件名，不含参数。 */
  command?: string;
  /** shell 的真实工作目录。 */
  cwd?: string;
  /** glob 的 pattern；没有搜索根时不建议自动复用。 */
  pattern?: string;
  /** 路径/命令是否已在本机完成真实路径/载荷校验。 */
  verified: boolean;
  /** 是否允许创建“本任务/此机器人以后”授权；false 时只展示允许一次。 */
  reusable: boolean;
  /** 经 daemon 校验为工作区内安全只读 shell 命令；仍保持 reusable=false，不生成永久授权。 */
  safeReadOnlyShell?: boolean;
  /** shell 调用本地脚本时绑定的路径与内容哈希；若审批后脚本正文变化则重新拦截。 */
  scriptPath?: string;
  scriptSha256?: string;
  /** 不可复用的具体原因，直接展示给用户。 */
  reason?: string;
}

/** 授权范围：本次任务/目标或当前对话、此机器人以后、本群以后。 */
export type ApprovalGrantScope = "task" | "bot" | "room";

/**
 * 授权匹配方式：规范路径（本轮唯一会新生成的类型）。
 * pattern 仅为读取历史合同外授权的兼容值，不再生成、不再参与匹配。
 */
export type ApprovalGrantMatcher = "path" | "pattern";

/** 可查看、可撤销的审批授权；不包含文件内容或命令输出。 */
export interface ApprovalGrantInfo {
  id: string;
  scopeKind: ApprovalGrantScope;
  scopeId: string;
  /** 用户可读的范围名称，例如任务标题、会话标题或“此机器人”。 */
  scopeLabel?: string;
  botId: string;
  roomId?: string;
  daemonId: string;
  workspace: string;
  /** Aster 操作类型：read/edit/search；本轮 shell 载荷不可验证，不会生成命令授权。 */
  tool: ApprovalOperationKind;
  matcher: ApprovalGrantMatcher;
  /** 规范路径或工具参数模式。 */
  value: string;
  createdAt: number;
  sourceApprovalId: string;
  lastUsedAt?: number;
  useCount: number;
  revokedAt?: number;
}

export type ApprovalAuditAction = "created" | "used" | "revoked";

/** 授权生命周期审计：创建、命中、撤销都留一条不可改写的记录。 */
export interface ApprovalAuditInfo {
  id: string;
  at: number;
  action: ApprovalAuditAction;
  grantId: string;
  approvalId?: string;
  threadId?: string;
  tool: ApprovalOperationKind;
  matcher: ApprovalGrantMatcher;
  value: string;
  scopeKind: ApprovalGrantScope;
  /** user 为人工点击；system 为自动放行命中。 */
  actor: "user" | "system";
  detail?: string;
}

export interface ApprovalInfo {
  id: string;
  turnId: string;
  threadId: string;
  tool: string;
  summary: string;
  options: ApprovalOption[];
  status: ApprovalStatus;
  decision?: string;
  createdAt: number;
  decidedAt?: number;
  /** ACP 的 toolCallId，用于把审批和具体工具调用对上。 */
  toolCallId?: string;
  /** 审批状态的单调版本号；客户端决策时必须回传 expectedVersion。 */
  version: number;
  /** 审批有效期（服务端与 daemon 各自取本地上限，只能提前失效）。 */
  expiresAt?: number;
  /** 创建该审批的 daemon 连接代次；worker 用它定向发送并拒绝跨代次。 */
  daemonGeneration?: number;
  /** P5：创建该审批的执行机；派发与代次校验都按它定向，不再使用全局单例。 */
  daemonId?: string;
  /** daemon 进程实例标识；daemon 用它自验连接身份。 */
  daemonInstanceId?: string;
  /** 本次 WebSocket 连接的一次性标识；daemon 用它自验当前连接。 */
  connectionNonce?: string;
  /** 决策已持久化、等待 daemon 回执时的一次性派发标识。 */
  dispatchId?: string;
  dispatchStartedAt?: number;
  /** 等待 daemon 回执的截止时间；到期转 unknown，不自动重发。 */
  ackDeadline?: number;
  /** P4：审批发生在 lane 线程时，其父线程 id；父会话据此展示审批卡片。 */
  parentThreadId?: string;
  /** P4：所属房间。 */
  roomId?: string;
  /** P4：该轮实际执行的机器人、目标与步骤，用于审批卡片归属展示。 */
  botId?: string;
  goalId?: string;
  stepId?: string;
  /** P0：结构化操作描述（路径/命令/是否可复用），不含文件内容。 */
  operation?: ApprovalDescriptor;
  /** 该审批由有效授权自动放行，不是用户此刻点击。 */
  auto?: boolean;
  /** 自动放行的来源：safe_read / safe_readonly_shell 为本机真实路径或只读命令校验后由 Worker 放行；grant 为命中已有授权。 */
  autoReason?: ApprovalAutoReason;
  /** 自动放行命中的授权 id。 */
  grantId?: string;
  /** 用户选择的可复用范围；单次审批为空。 */
  grantScope?: ApprovalGrantScope;
  /** 用户选择“记住”但授权写入失败时的可显示原因；本次允许仍有效。 */
  grantError?: string;
  /** 该轮执行工作区（daemon 提供的真实路径）；授权绑定使用。 */
  workspace?: string;
  /** 命中人工审批的策略依据（供界面“为什么要问”展开）。 */
  reason?: string;
}

export interface DaemonCapabilities {
  os?: string;
  platform?: string;
  arch?: string;
  toolsets?: string[];
  maxSlots?: number;
}

/** P5：单个执行机的注册与在线状态；元数据按 daemonId 独立持久化。 */
export interface DaemonInfo {
  daemonId: string;
  name: string;
  capabilities: DaemonCapabilities;
  status: "online" | "busy" | "offline";
  /** 物理连接代次：仅在该执行机重新握手时递增，不影响其他执行机。 */
  connectionEpoch: number;
  connectedAt?: number;
  lastHeartbeatAt?: number;
  lastSeenAt?: number;
  deviceId?: string;
  cwd?: string;
  instanceId?: string;
  clientInstanceId?: string;
  /** 当前连接代次内已完成本机密钥/环境变量绑定的 API Profile 列表。 */
  configuredApiProfiles?: ConfiguredApiProfileStatus[];
}

export interface DaemonStatus {
  online: boolean;
  deviceId?: string;
  cwd?: string;
  lastSeenAt?: number;
  /** P5：全部已注册执行机；旧客户端忽略该字段。 */
  daemons?: DaemonInfo[];
}

export interface Bootstrap {
  /** 当前活动会话绑定的机器人；没有会话时为默认机器人。 */
  bot: BotInfo;
  /** 全部机器人配置，供管理视图展示；不表示当前会话可使用其他机器人的记忆。 */
  bots: BotInfo[];
  /** P4：全部房间与成员；房间主线程在 threads 中以 kind=room 出现。 */
  rooms: RoomInfo[];
  threads: ThreadInfo[];
  activeThreadId: string;
  older?: { time: number; id: string };
  pinSummaries?: { id: string; text: string }[];
  messages: MessageInfo[];
  approvals: ApprovalInfo[];
  /** 当前机器人可见的持久授权；只包含路径元数据，不含文件内容。 */
  approvalGrants?: ApprovalGrantInfo[];
  engine: EngineInfo;
  settings: UserSettings;
  daemon: DaemonStatus;
  activeTurn?: TurnInfo;
  latestTurn?: TurnInfo;
  /** 当前会话最近若干轮（升序）；用于恢复 sessionRebuilt 等持久标记。 */
  turns?: TurnInfo[];
  queuedTurns?: TurnInfo[];
  queueBlockedTurn?: TurnInfo;
  routines: RoutineInfo[];
  goals: GoalInfo[];
  memories: MemoryInfo[];
  /** 常用计划模板（群或单聊复用）。 */
  savedPlans?: SavedPlanInfo[];
  /** 当前会话最近若干轮的执行过程；旧记录也会返回，但会标记为未观测。 */
  traces: TurnTraceInfo[];
  /** 全局收件箱待处理计数汇总。 */
  inboxSummary?: InboxSummary;
  /** 非归档会话中最新一轮失败或结果未知的轮次（用于侧栏待关注列表）。 */
  attentionTurns?: TurnInfo[];
  /** 当前会话待回答或最近回答的结构化交互提问卡（ask_user）。 */
  questions?: UserQuestionInfo[];
  /** 用户固定保存的微应用（Pin as App）。 */
  pinnedApps?: PinnedAppInfo[];
  /** 「关于我」统一用户画像。 */
  userProfile?: UserProfileInfo;
}

export type ServerEvent =
  | { kind: "hello"; cursor: string }
  | { kind: "ping"; cursor: string }
  | { kind: "sync"; cursor: string; bootstrap: Bootstrap }
  | { kind: "routine.upsert"; cursor: string; routine: RoutineInfo }
  | { kind: "routine.deleted"; cursor: string; routineId: string }
  | { kind: "room.upsert"; cursor: string; room: RoomInfo }
  | { kind: "room.deleted"; cursor: string; roomId: string }
  | { kind: "thread.upsert"; cursor: string; thread: ThreadInfo }
  /** P5：会话删除墓碑；前端必须移除本地状态，防止历史事件重放复活会话。 */
  | { kind: "thread.deleted"; cursor: string; threadId: string }
  | { kind: "bot.upsert"; cursor: string; bot: BotInfo }
  | { kind: "bot.deleted"; cursor: string; botId: string }
  | { kind: "daemon.upsert"; cursor: string; daemon: DaemonInfo }
  | { kind: "message.upsert"; cursor: string; message: MessageInfo }
  | { kind: "message.delta"; cursor: string; threadId: string; messageId: string; field: "text" | "thought"; delta: string }
  | { kind: "message.tool"; cursor: string; threadId: string; messageId: string; tool: ToolActivity }
  | { kind: "turn.status"; cursor: string; turn: TurnInfo }
  | { kind: "approval.upsert"; cursor: string; approval: ApprovalInfo }
  | { kind: "approval.grant.upsert"; cursor: string; grant: ApprovalGrantInfo }
  | { kind: "approval.grant.deleted"; cursor: string; grantId: string }
  | { kind: "goal.upsert"; cursor: string; goal: GoalInfo }
  | { kind: "trace.updated"; cursor: string; threadId: string; turnId: string }
  | { kind: "memory.upsert"; cursor: string; memory: MemoryInfo }
  | { kind: "memory.deleted"; cursor: string; memoryId: string }
  | { kind: "saved_plan.upsert"; cursor: string; plan: SavedPlanInfo }
  | { kind: "saved_plan.deleted"; cursor: string; planId: string }
  | { kind: "settings.updated"; cursor: string; settings: UserSettings }
  /** C3：异步机器人任务卡只属于父线程；不是房间消息，也不会触发 router。 */
  | { kind: "bot.task.upsert"; cursor: string; task: BotTaskInfo }
  | { kind: "browser.session.upsert"; cursor: string; session: BrowserSessionState }
  | { kind: "api_profile.upsert"; cursor: string; profile: ApiProfileInfo }
  | { kind: "api_profile.delete"; cursor: string; profileId: string }
  | { kind: "channel.upsert"; cursor: string; channel: ChannelBridgeInfo }
  | { kind: "channel.deleted"; cursor: string; channelId: string }
  | { kind: "engine.updated"; cursor: string; engine: EngineInfo }
  | { kind: "daemon.status"; cursor: string; daemon: DaemonStatus }
  | { kind: "team.change.upsert"; cursor: string; receipt: TeamChangeReceiptInfo }
  | { kind: "question.upsert"; cursor: string; question: UserQuestionInfo }
  | { kind: "pinned_app.upsert"; cursor: string; app: PinnedAppInfo }
  | { kind: "pinned_app.deleted"; cursor: string; appId: string }
  | {
      kind: "attention.notify";
      cursor: string;
      threadId?: string;
      routineId?: string;
      title: string;
      body: string;
      level: "info" | "attention" | "urgent";
    }
  | { kind: "checkback.upsert"; cursor: string; checkBack: CheckBackInfo }
  | { kind: "checkback.deleted"; cursor: string; checkBackId: string }
  | { kind: "wait.upsert"; cursor: string; wait: ConditionWaitInfo }
  | { kind: "todo.upsert"; cursor: string; threadId: string; items: ThreadTodoItem[]; autoContinueCount?: number }
  | { kind: "brief.ready"; cursor: string; title: string; summary: string; generatedAt: number }
  | { kind: "error"; cursor: string; message: string };

export type DaemonEvent =
  | { type: "text.delta"; delta: string }
  | { type: "thought.delta"; delta: string }
  | { type: "tool.upsert"; tool: ToolActivity }
  | { type: "phase"; phase: "accepted" | "prompt_sent" | "first_output"; at: number }
  | { type: "steer.status"; steerId: string; status: "submitted" | "applied" | "failed"; error?: string }
  /** 引擎主动推送的会话配置更新；只作为界面刷新依据，线程模型仍由 Worker 决定。 */
  | { type: "config.options"; efforts?: EffortOption[]; current?: string };

export type WorkspaceDirectoryValidation =
  | { ok: true }
  | { ok: false; code: "WORKSPACE_INVALID" | "WORKSPACE_ESCAPE" | "WORKSPACE_LINK" | "WORKSPACE_UNAVAILABLE"; error: string };

export type DaemonToCloud =
  | {
      type: "daemon.hello";
      deviceId: string;
      /** P5：执行机稳定标识；连接 URL 未携带时以此为注册键。 */
      daemonId?: string;
      /** P5：本次连接实例标识，与 daemonId 一起定位连接代次。 */
      clientInstanceId?: string;
      cwd: string;
      models: ModelOption[];
      defaultModel: string;
      capabilities?: string[];
      /** P5：结构化能力与容量，供步骤按 requiredCapabilities 匹配。 */
      daemonCapabilities?: DaemonCapabilities;
      /** daemon 进程启动时生成；用于审批回执的连接身份自验。 */
      instanceId?: string;
      /** 每次 WebSocket 连接生成；用于拒绝旧连接的迟到审批。 */
      connectionNonce?: string;
      /** 多引擎 ACP CLI 探测结果。 */
      acpEngines?: AcpEngineInfo[];
    }
  | { type: "daemon.heartbeat"; at: number; activeTurns?: string[] }
  | { type: "daemon.models"; models: ModelOption[]; defaultModel: string; acpEngines?: AcpEngineInfo[] }
  | {
      type: "model.config.response";
      requestId: string;
      model: string;
      status: "ok" | "unsupported" | "error";
      efforts?: EffortOption[];
      current?: string;
      /** 引擎回读确认的模型；与请求不一致时不得把档位当作已确认。 */
      confirmedModel?: string;
      error?: string;
    }
  | { type: "daemon.api_profiles"; workerInstanceId: string; profiles: ConfiguredApiProfileStatus[] }
  | {
      type: "api.profile.test.response";
      requestId: string;
      profileId: string;
      configFingerprint: string;
      ok: boolean;
      statusCode?: number;
      errorCategory?: ApiProfileTestErrorCategory;
      /** 已脱敏；不得包含密钥、请求头或上游原始敏感内容。 */
      message: string;
      modelId?: string;
      latencyMs?: number;
    }
  | {
      type: "api.profile.models.response";
      requestId: string;
      ok: boolean;
      models?: ApiProfileModelSpec[];
      error?: string;
    }
  | { type: "turn.event"; turnId: string; event: DaemonEvent }
  | {
      /** C1/C2：daemon 的本机工具网关向 Worker 请求执行；身份只由 Worker 的持久 turns 行决定。 */
      type: "tool.call";
      requestId: string;
      turnId: string;
      sessionId: string;
      tool: CToolName;
      args: unknown;
    }
  | {
      type: "browser.session.update";
      turnId: string;
      session: BrowserSessionState;
    }
  | {
      type: "turn.end";
      turnId: string;
      sessionId?: string;
      status: "completed" | "failed" | "cancelled";
      error?: string;
      failureClass?: FailureClass;
      usage?: UsageInfo;
      stopReason?: string;
      promptSubmitted?: boolean;
      producedOutput?: boolean;
      /** 规划轮次里是否出现过任何工具事件；出现即作废候选。 */
      toolEvents?: number;
      /** P5：执行机与代次回显；Worker 用它做分层校验，缺失时按旧 daemon 处理。 */
      daemonId?: string;
      connectionEpoch?: number;
      leaseEpoch?: number;
      attempt?: number;
      stepId?: string;
      /** P1：引擎回读确认的实际推理档位；未确认时省略。 */
      effort?: string;
      /** P1：本轮请求的档位是否已由引擎回读确认。 */
      effortConfirmed?: boolean;
      /** I6：本轮已处理“清空档位后的恢复”（含无需操作的确认或会话重建）。 */
      effortResetApplied?: boolean;
      /** I6：本轮为清除残留档位重建了 ACP 会话；旧会话上下文未恢复，必须告知用户。 */
      sessionRebuilt?: boolean;
      /** B4：恢复上次会话失败，prompt 未提交、无输出/工具；只能由用户显式选择新会话重试。 */
      sessionLoadFailed?: boolean;
    }
  | {
      type: "approval.request";
      requestId: string;
      turnId: string;
      tool: string;
      summary: string;
      options: ApprovalOption[];
      toolCallId?: string;
      /**
       * C1/C2：本轮工具参数的稳定摘要（sha256(stableStringify(rawInput))）。
       * 每次审批只允许消费一次，Worker 必须按轮次、工具与摘要原子占用，不能把剩余审批泛用于不同参数。
       */
      argsDigest?: string;
      /** daemon 本地许可的绝对到期时间；worker 不得把它延长。 */
      expiresAt?: number;
      /** P0：结构化操作描述，不含 diff/content。 */
      operation?: ApprovalDescriptor;
      /** 执行该轮的工作区（daemon 根内令牌或绝对路径）；授权按它绑定。 */
      workspace?: string;
      /** P5：所属执行机与步骤租约；Worker 绑定到审批记录。 */
      daemonId?: string;
      connectionEpoch?: number;
      leaseEpoch?: number;
    }
  | {
      type: "approval.ack";
      requestId: string;
      dispatchId: string;
      turnId: string;
      toolCallId?: string;
      generation: number;
      daemonInstanceId?: string;
      connectionNonce?: string;
      decision?: "allow" | "always" | "deny";
      /** answered 仅表示许可结果已写入 ACP 通道，不代表工具执行成功。 */
      status: "answered" | "expired" | "mismatch" | "not_found" | "send_failed";
      reason?: string;
    }
  | {
      type: "goal.verify.response";
      checkId: string;
      goalId: string;
      stepId?: string;
      attempt: number;
      turnId?: string;
      status: GoalProbeStatus;
      results: GoalProbeResult[];
      specsDigest: string;
      workspace: string;
      /** P3：写步骤验收通过后由 daemon 计算的结构化变更集；只读步骤没有。 */
      changeset?: StepChangesetEntry[];
      error?: string;
    }
  | {
      type: "goal.workspace.response";
      requestId: string;
      action: "prepare" | "snapshot" | "merge" | "writeback" | "cleanup";
      goalId: string;
      stepId?: string;
      attempt: number;
      status: "ok" | "conflict" | "error";
      /** 隔离工作区相对 daemon 根目录的令牌；可直接用于 turn.start.cwd 与探针 workspace。 */
      workspace?: string;
      /** snapshot/merge 返回的变更集；writeback 返回已回写路径摘要。 */
      changeset?: StepChangesetEntry[];
      conflicts?: WorkspaceConflict[];
      fileCount?: number;
      error?: string;
    }
  | ({ type: "workspace.validate.response"; requestId: string } & WorkspaceDirectoryValidation)
  | {
      type: "workspace.diff.response";
      requestId: string;
      cwd: string;
      isGitRepo: boolean;
      files: WorkspaceChangeFile[];
      commits?: WorkspaceCommitSummary[];
      error?: string;
    }
  | {
      type: "workspace.revert.response";
      requestId: string;
      ok: boolean;
      filePath: string;
      error?: string;
    }
  | {
      type: "workspace.commit.response";
      requestId: string;
      ok: boolean;
      hash?: string;
      summary?: string;
      error?: string;
    }
  | {
      type: "workspace.checks.response";
      requestId: string;
      cwd: string;
      ok: boolean;
      passed: boolean;
      results: WorkspaceCheckItemResult[];
      error?: string;
    }
  | {
      type: "external.sessions.response";
      requestId: string;
      sessions: ExternalSessionSummary[];
      error?: string;
    }
  | {
      type: "external.session.read.response";
      requestId: string;
      ok: boolean;
      title?: string;
      source?: string;
      cwd?: string;
      messages?: Array<{ role: "user" | "assistant"; text: string; createdAt?: number }>;
      error?: string;
    }
  | {
      type: "goal.draft.response";
      requestId: string;
      ok: boolean;
      source: "llm" | "heuristic";
      draft?: GoalDraftResponse;
      error?: string;
    }
  | {
      type: "room.decide.response";
      requestId: string;
      ok: boolean;
      source: "llm" | "heuristic";
      decision?: RoomSmartDecision;
      error?: string;
    }
  | {
      type: "ecosystem.discover.response";
      requestId: string;
      result: EcosystemDiscoveryResult;
      error?: string;
    }
  | {
      type: "routine.folder.triggered";
      routineId: string;
      watchPath: string;
      events: FolderWatchFileEvent[];
      triggeredAt: number;
    }
  | {
      type: "email.inbound";
      channelId: string;
      emails: DaemonEmailInboundItem[];
      maxUid: number;
    }
  | {
      type: "email.test.response";
      requestId: string;
      ok: boolean;
      message: string;
      inboxTotal?: number;
      unreadCount?: number;
      error?: string;
    }
  | {
      type: "email.send.result";
      deliveryId: string;
      channelId: string;
      ok: boolean;
      error?: string;
    }
  | {
      type: "wait.probe.response";
      requestId: string;
      ok: boolean;
      matched: boolean;
      positive?: boolean;
      baseline?: string;
      detail?: string;
      error?: string;
    }
  | {
      type: "context.compact.response";
      requestId: string;
      ok: boolean;
      structured?: {
        goal?: string;
        completed?: string[];
        constraints?: string[];
        decisions?: string[];
        openIssues?: string[];
        nextSteps?: string[];
        summary: string;
      };
      error?: string;
    }
  | {
      type: "memory.extract.response";
      requestId: string;
      ok: boolean;
      candidates: Array<{
        key: string;
        value: string;
        scope: "user" | "thread" | "global" | "room";
        category: "about_you" | "how_to" | "prohibition" | "project" | "fact" | "ephemeral";
        evidenceQuote: string;
        ttlDays?: number;
      }>;
      error?: string;
    }
  | {
      type: "memory.dream.response";
      requestId: string;
      ok: boolean;
      learned: Array<{
        key: string;
        value: string;
        scope?: "user" | "global" | "room";
        category?: "about_you" | "how_to" | "prohibition" | "project" | "fact" | "ephemeral";
        evidenceQuote: string;
      }>;
      outdated: Array<{ targetMemoryId: string; reason: string; replacementValue?: string }>;
      ideas: Array<{ title: string; prompt: string; cron?: string; rationale: string }>;
      error?: string;
    }
  | { type: "pong"; at: number };

export type CloudToDaemon =
  | {
      type: "turn.start";
      turnId: string;
      threadId: string;
      roomId?: string;
      sessionId?: string;
      /** Pi 会话绑定发言人和上下文版本。 */
      piContextKey?: string;
      model: string;
      prompt: string;
      /**
       * R-B：身份核心块。daemon 只在本轮实际新建 ACP 会话时随提示词提交一次；
       * 续用已有会话时不重复注入，避免引擎上下文堆叠多份身份文本。
       */
      identityPrompt?: string;
      /**
       * P0：续接摘要兜底。Worker 认为可以续用会话时，若 daemon 因档位残留等原因
       * 实际重建了 ACP 会话，必须把这份摘要与身份块一起注入新会话，避免有身份、无记忆。
       */
      recoveryPrompt?: string;
      cwd?: string;
      /** 单会话只读参考目录；注入执行上下文时仅供只读查阅。 */
      refDirs?: string[];
      /** plan：独立 ACP 进程、独立会话、deny-all，只生成候选计划；ask：C3 子 lane 只读问答。 */
      mode?: TurnExecutionMode;
      /**
       * P2：同一 daemon 连接内的执行槽。省略时沿用默认单槽，旧调用不受影响。
       * 每个槽独立 ACP 进程；槽位异常只影响该槽的活动轮。
       */
      slotId?: string;
      /**
       * P2：该槽以只读运行时权限执行（拒绝写入、编辑和 shell，读取放行）。
       * 只读槽必须显式提供 slotId，避免和默认执行槽混用。
       */
      readonly?: boolean;
      /** P5：目标/步骤绑定与逻辑租约回显；daemon 在回执中原样带回。 */
      goalId?: string;
      stepId?: string;
      attempt?: number;
      daemonId?: string;
      connectionEpoch?: number;
      leaseEpoch?: number;
      /** P5：图片等附件元数据；文件本体走附件存储，不进入 prompt 文本。 */
      attachments?: AttachmentInfo[];
      /** P5：本步骤可用的上游产物引用；daemon 消费前必须自行核验 sha256。 */
      inputArtifacts?: ArtifactRef[];
      /** 省略时默认按 acp 执行；pi 走 Pi RPC 工具模式。 */
      engine?: "acp" | "pi";
      apiTarget?: ApiTurnTarget;
      /** P1：本轮的推理档位；省略表示沿用引擎当前值。 */
      effort?: string;
      /** I6：用户显式清空档位后，要求在同一 ACP 会话上恢复模型默认值。 */
      resetEffort?: boolean;
      /**
       * C1/C2：本轮允许暴露的 Aster 本机工具。daemon 必须为此使用独立 ACP 进程与随机 cap；
       * 规划轮、目标步骤与 lane 轮不得携带该字段。
       */
      cTools?: CToolName[];
      /**
       * 已导入的外部 MCP 服务；仅普通/房间交互执行轮在 connector 权限非 never 时下发。
       * plan、ask、readonly 与目标步骤轮不得挂载外部 MCP。
       */
      mcpServers?: DiscoveredMcpServer[];
      /** 已绑定外部 Skill 引用，供 Daemon 实时读取 SKILL.md 正文与相对资源目录。 */
      boundSkills?: Array<{
        id: string;
        name: string;
        sourceTool?: string;
        sourcePath?: string;
        version?: string;
        contentSha256?: string;
        resourceDir?: string;
        relativeRefs?: string[];
        loadMode?: "inline" | "on_demand";
      }>;
    }
  | { type: "api.profiles.sync"; workerInstanceId: string; profiles: ApiProfileInfo[] }
  | {
      /**
       * 显式测试连接：Daemon 用已授权的本地 binding 向目标 /chat/completions
       * 发最小探测（max_tokens: 1），不以免鉴权的 /v1/models 冒充验证。
       * profileId 与 configFingerprint 必须与本地已验证绑定一致。
       */
      type: "api.profile.test";
      requestId: string;
      profileId: string;
      configFingerprint: string;
      modelId?: string;
    }
  | { type: "turn.cancel"; turnId: string }
  | { type: "turn.steer"; turnId: string; steerId: string; text: string }
  | {
      type: "approval.response";
      requestId: string;
      optionId?: string;
      decision?: "allow" | "always" | "deny";
      /** 以下绑定字段由 worker 从审批持久化记录回填；daemon 缺任一字段时拒绝执行。 */
      dispatchId: string;
      turnId: string;
      toolCallId?: string;
      generation: number;
      daemonInstanceId?: string;
      connectionNonce?: string;
      expiresAt?: number;
      /** P0：用户选择的可复用授权范围；daemon 不缓存，仅回执审计。 */
      grantScope?: ApprovalGrantScope;
    }
  | { type: "approval.cancel"; requestId: string; turnId: string; reason?: string }
  | {
      /** C1/C2：Worker 对 daemon 工具网关请求的应答；只带结果摘要，不回传身份。 */
      type: "tool.result";
      requestId: string;
      ok: boolean;
      result?: unknown;
      error?: string;
      code?: string;
    }
  | {
      /** P1：首次选择模型时无提示词的短生命周期配置探测。 */
      type: "model.config.request";
      requestId: string;
      model: string;
    }
  | {
      type: "api.profile.models.request";
      requestId: string;
      profileId: string;
      workerInstanceId: string;
    }
  | { type: "acp.engines.refresh" }
  | { type: "models.refresh" }
  | { type: "goal.verify.request"; checkId: string; goalId: string; stepId?: string; attempt: number; turnId?: string; specs: GoalProbeSpec[]; specsDigest: string; workspace?: string; /** P3：验收通过后同时冻结该工作区相对基线的变更集。 */ changeset?: boolean }
  | {
      /**
       * P3 受控工作区：基线副本、变更集快照、三路合并与安全回写。
       * 所有路径都由 daemon 重新解析并限制在授权根目录内，Worker 不能直接指定绝对路径。
       */
      type: "goal.workspace.request";
      requestId: string;
      action: "prepare" | "snapshot" | "merge" | "writeback" | "cleanup";
      goalId: string;
      stepId?: string;
      attempt: number;
      /** prepare/writeback 的基线来源目录（相对 daemon 根）；省略表示 daemon 根。 */
      sourceWorkspace?: string;
      /** snapshot/merge 的目标隔离工作区；cleanup 要删除的工作区。 */
      workspace?: string;
      /** merge 的上游已冻结变更集；每个元素对应一个上游步骤。 */
      changesets?: StepChangesetEntry[][];
      /** writeback 要回写到主工作区的变更集。 */
      entries?: StepChangesetEntry[];
    }
  | { type: "workspace.validate.request"; requestId: string; cwd: string; roomId?: string }
  | { type: "workspace.diff.request"; requestId: string; cwd?: string; roomId?: string }
  | { type: "workspace.revert.request"; requestId: string; cwd?: string; roomId?: string; filePath: string; hunkPatch?: string }
  | { type: "workspace.commit.request"; requestId: string; cwd?: string; roomId?: string; files?: string[]; message: string }
  | { type: "workspace.checks.request"; requestId: string; cwd?: string; roomId?: string; commands: string[] }
  | { type: "external.sessions.request"; requestId: string }
  | { type: "external.session.read.request"; requestId: string; source: string; filePath: string }
  | {
      type: "goal.draft.request";
      requestId: string;
      prompt: string;
      cwd?: string;
      model?: string;
      profileId?: string;
      modelId?: string;
    }
  | {
      type: "room.decide.request";
      requestId: string;
      prompt: string;
      model?: string;
    }
  | {
      type: "browser.hitl.action";
      pauseId: string;
      turnId: string;
      action: "resume" | "cancel" | "open_visible";
    }
  | {
      type: "browser.interact";
      turnId: string;
      threadId?: string;
      input: BrowserRemoteInputAction;
    }
  | {
      type: "browser.config.sync";
      config: BrowserConfig;
    }
  | { type: "routines.sync"; folders: FolderWatchRule[] }
  | { type: "email.sync"; rules: DaemonEmailPollRule[] }
  | {
      type: "email.test.request";
      requestId: string;
      config: Pick<DaemonEmailPollRule, "emailAddress" | "password" | "imapHost" | "imapPort" | "imapTls" | "smtpHost" | "smtpPort" | "smtpTls">;
    }
  | {
      type: "email.send.request";
      deliveryId: string;
      channelId: string;
      to: string;
      subject: string;
      text: string;
      inReplyTo?: string;
      config: Pick<DaemonEmailPollRule, "emailAddress" | "password" | "smtpHost" | "smtpPort" | "smtpTls">;
    }
  | { type: "ecosystem.discover.request"; requestId: string }
  | {
      type: "wait.probe.request";
      requestId: string;
      kind: "file_exists" | "file_missing" | "file_changed" | "process_gone";
      cwd?: string;
      path?: string;
      pid?: number;
      processName?: string;
      baseline?: string;
    }
  | {
      type: "context.compact.request";
      requestId: string;
      prompt: string;
      model?: string;
    }
  | {
      type: "memory.extract.request";
      requestId: string;
      prompt: string;
      model?: string;
    }
  | {
      type: "memory.dream.request";
      requestId: string;
      prompt: string;
      model?: string;
    }
  | { type: "ping"; at: number };
