import type {
  ApiAuthMode,
  ApiProfileInfo,
  ApiProfileModelSpec,
  ApiProfileTestErrorCategory,
  ApiProtocol,
  ApprovalAuditInfo,
  ApprovalGrantInfo,
  ApprovalGrantScope,
  ApprovalInfo,
  AttachmentInfo,
  AwayDigestConfig,
  AwayDigestReport,
  Bootstrap,
  BotInfo,
  BotTaskInfo,
  BrowserConfig,
  BrowserRemoteInputAction,
  BrowserSessionState,
  ChannelBridgeInfo,
  ChannelInboundTestInput,
  ChannelInboundTestResult,
  CheckBackInfo,
  ConditionWaitInfo,
  CreateChannelBridgeInput,
  DiscoveredMcpServer,
  DiscoveredSkill,
  EcosystemDiscoveryResult,
  EffortOption,
  EngineInfo,
  EngineUsageInfo,
  ExecutionLimits,
  ExternalImportRecord,
  ExternalSessionSummary,
  GlobalPermissionConfig,
  GoalChecks,
  GoalDraftResponse,
  GoalInfo,
  GoalMetrics,
  GoalStepInfo,
  ImportedEcosystemConfig,
  InboxData,
  McpGovernanceConfig,
  MemoryDreamProposal,
  MemoryDreamRunInfo,
  MemoryInfo,
  MessageInfo,
  OverviewHubSnapshot,
  PermissionOverrides,
  PinnedAppInfo,
  RoomInfo,
  RoomSettings,
  RoomToolAccess,
  RoutineInfo,
  RoutineNotifyMode,
  RoutineRunInfo,
  SavedPlanInfo,
  SentinelGuardConfig,
  SkillItem,
  ThreadChangesResponse,
  ThreadCompactionInfo,
  ThreadInfo,
  ThreadContext,
  ThreadSearchHit,
  ThreadTodoItem,
  TurnInfo,
  TurnMode,
  TurnTraceInfo,
  TeamChangeReceiptInfo,
  UpdateChannelBridgeInput,
  UserProfileInfo,
  UserQuestionInfo,
  UserSettings,
  VoiceConfig,
} from "./types";
import type { ApprovalDecision } from "./types";

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
    public readonly currentVersion?: number,
    public readonly payload?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export function errorMessage(status: number, detail?: string, code?: string): string {
  switch (code) {
    case "CLIENT_OUTDATED":
      return "页面版本过旧，请刷新后重试。";
    case "VERSION_CONFLICT":
      return "这项内容已被其他操作更新，请刷新后重试。";
    case "DECISION_CONFLICT":
      return "该审批已由其他设备处理，请刷新查看最新状态。";
    case "APPROVAL_EXPIRED":
      return "审批已过期，未执行该操作。";
    case "APPROVAL_STALE":
      return "审批已失效（执行端连接已变化），请刷新后查看。";
    case "APPROVAL_UNKNOWN":
      return "审批结果未知，需要人工核查；系统不会自动重试。";
    case "SIDE_EFFECTS_CONFIRMATION_REQUIRED":
      return detail || "存在未确认的潜在副作用风险，请确认已知悉可能重复外部操作后再继续。";
    case "UNCONFIRMED_SIDE_EFFECT_RISKS":
      return detail || "目标存在未确认的潜在副作用风险，请先核查并确认风险后再操作。";
    case "REVIEW_TARGET_REQUIRED":
    case "REVIEW_TARGET_AMBIGUOUS":
      return detail || "验收请求缺少明确的审核目标（步骤或目标）。";
    case "STEPS_NOT_TERMINAL":
      return detail || "仍有步骤未完成或等待验收，请先完成步骤级处理。";
    case "VERIFICATION_PENDING":
      return detail || "独立验收尚未完成，人工确认不能替代探针结果。";
    case "VERIFICATION_FAILED":
    case "VERIFICATION_EVIDENCE_MISSING":
    case "GOAL_VERIFICATION_FAILED":
    case "GOAL_PROBE_EVIDENCE_MISSING":
    case "GOAL_MANUAL_REVIEW_REQUIRED":
    case "NO_COMPLETED_STEPS":
      return detail || "缺少有效的完成与验收凭据，不能标记完成。";
    case "WRITEBACK_NOT_READY":
      return detail || "写步骤主工作区回写尚未成功，不能通过验收。";
    case "CANDIDATE_PLAN_PENDING":
      return detail || "当前有待审批的候选重规划方案，请先批准或拒绝候选方案。";
    case "INVALID_JSON":
      return detail || "请求体不是有效的 JSON 格式。";
    case "TASK_RUNNING":
      return detail || "目标或兄弟步骤正在执行、验收或等待审批，暂时不能操作。";
    case "TASK_FINISHED":
      return "目标已经结束。";
    case "TASK_STATE_CONFLICT":
      return detail || "目标或步骤状态已变化，请刷新后重试。";
    case "BUDGET_EXHAUSTED":
      return detail || "生命周期预算已耗尽，需要人工处理。";
    case "PROBE_OBLIGATION_MISSING":
      return detail || "新计划缺少未完成步骤的验收探针，不能删除已有验收义务。";
    case "INVALID_STEPS":
      return detail || "步骤配置或依赖关系无效，请检查后重试。";
    case "TOO_MANY_STEPS":
      return detail || "目标总步骤不能超过 20 个。";
    case "LANE_THREAD_FORBIDDEN":
      return detail || "协作泳道会话不能直接创建或重规划目标，请切换到主会话。";
    case "UNKNOWN_OWNER_BOT":
      return detail || "步骤指定的负责机器人不存在。";
    case "DAEMON_OUTDATED":
      return "本地执行端版本过旧，请更新并重启本地 daemon。";
    case "DISPATCH_UNCERTAIN":
      return "审批可能未送达执行端，结果未知；系统不会自动重发，请稍后核查。";
    case "DAEMON_OFFLINE":
      return "本地 daemon 当前离线，请启动本地服务后重试。";
    case "API_DAEMON_NOT_READY":
      return detail || "当前 API 模型尚未在在线执行端完成本机密钥或环境变量授权。";
    case "MODEL_CAPABILITY_UNSUPPORTED":
      return detail || "当前模型不支持该操作（例如目标、规划或附件），请改用支持对应能力的模型。";
    case "PROMPT_TOO_LARGE":
      return detail || "当前对话上下文或输入超出长度上限，请精简后重试。";
    case "DIRECT_MENTION_NOT_SUPPORTED":
      return detail || "私聊暂不支持直接 @其他机器人，请创建或进入多人房间。";
    case "SEND_ID_CONFLICT":
      return detail || "发送请求与此前相同 sendId 提交的内容不一致，请修改后重试。";
    case "INVALID_SEND_ID":
      return detail || "发送标识无效，请重试。";
    case "UNKNOWN_ROOM_MEMBER":
      return detail || "该机器人不在当前房间成员中，本次操作未执行。";
    case "ROOM_MEMBER_REMOVED":
      return detail || "该机器人已被移出房间，无法继续派发或读取房间上下文。";
    case "ROOM_COORDINATOR_MISSING":
      return "房间协调者已不在成员列表中，请先调整房间成员。";
    case "ROOM_MEMBER_LIMIT":
      return detail || "一个房间最多 20 个成员。";
    case "AMBIGUOUS_ROOM_MENTION":
      return detail || "存在重名或名称与机器人 ID 冲突的成员，请先修改名称消除歧义。";
    case "COORDINATOR_SWITCH_BLOCKED":
      return detail || "房间内有进行中的回复或未结束的目标任务，暂不能更换协调者。";
    case "STEP_FINISHED":
      return "该步骤已经结束，不能再追加说明。";
    case "COORDINATOR_REQUIRED":
      return "不能移出房间协调者，请先更换协调者。";
    case "THREAD_HAS_ACTIVE_GOALS":
      return "会话内有正在运行的任务，请先终止任务再删除。";
    case "ROOM_THREAD_PROTECTED":
      return "房间主会话不能单独删除。";
    case "ATTACHMENT_TOO_LARGE":
      return "图片过大，请压缩后再上传。";
    case "ATTACHMENT_NOT_FOUND":
      return "附件已失效，请重新上传。";
    case "BOT_SYSTEM_PROTECTED":
      return detail || "默认系统机器人不可删除。";
    case "BOT_NAME_TAKEN":
      return detail || "该机器人名称已被使用，请换一个名称。";
    case "BOT_NAME_CONFLICT":
      return detail || "该机器人名称与已有机器人 ID 冲突，请换一个名称。";
    case "BOT_IN_USE":
      return "该机器人仍绑定会话，请先删除或改绑会话。";
    case "STEP_ALREADY_TERMINATED":
      return "该步骤已经结束，审批不再生效。";
    default:
      break;
  }
  if (status === 409) {
    return detail || "操作与当前状态冲突，请刷新后重试。";
  }
  if (status === 503) {
    return detail || "本地 daemon 当前离线，请启动本地服务后重试。";
  }
  return detail || `请求失败（HTTP ${status}），请稍后重试。`;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;

  try {
    response = await fetch(path, {
      ...init,
      headers: {
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
        ...init?.headers,
      },
    });
  } catch {
    throw new ApiError("无法连接 Zoo World 服务，请检查服务是否已启动。", 0);
  }

  const raw = await response.text();
  let payload: unknown = null;

  if (raw) {
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = raw;
    }
  }

  if (!response.ok) {
    const errorPayload =
      typeof payload === "object" && payload !== null
        ? payload as { error?: string; message?: string; code?: string; currentVersion?: number }
        : undefined;
    const detail = errorPayload?.error ?? errorPayload?.message
      ?? (typeof payload === "string" ? payload : undefined);
    throw new ApiError(
      errorMessage(response.status, detail, errorPayload?.code),
      response.status,
      errorPayload?.code,
      errorPayload?.currentVersion,
      payload,
    );
  }

  return payload as T;
}

export interface GoalStepPayload {
  title?: string;
  instruction: string;
  acceptance?: string;
  dependsOn?: number[];
  checks?: GoalChecks;
  maxAttempts?: number;
  ownerBotId?: string;
  workspace?: string;
  accessMode?: "readonly" | "write";
  resources?: string[];
  requiredCapabilities?: string[];
}

export const api = {
  threadContext: (threadId: string) => request<ThreadContext>(`/api/threads/${encodeURIComponent(threadId)}/context`),
  bootstrap: () => request<Bootstrap>("/api/bootstrap?page=1"),
  settings: () => request<{ settings: UserSettings; engine: EngineInfo }>("/api/settings"),
  updateSettings: (userPreferredDefaultModel: string | null) =>
    request<{ settings: UserSettings; engine: EngineInfo }>("/api/settings", {
      method: "PATCH",
      body: JSON.stringify({ userPreferredDefaultModel }),
    }),
  updateGlobalPermissions: (globalPermissions: GlobalPermissionConfig | null) =>
    request<{ settings: UserSettings; engine: EngineInfo }>("/api/settings", {
      method: "PATCH",
      body: JSON.stringify({ globalPermissions }),
    }),
  updateApprovalMode: (approvalMode: "full" | "ask" | null) =>
    request<{ settings: UserSettings; engine: EngineInfo }>("/api/settings", {
      method: "PATCH",
      body: JSON.stringify({ approvalMode }),
    }),
  updateBrowserConfig: (browserConfig: BrowserConfig | null) =>
    request<{ settings: UserSettings; engine: EngineInfo }>("/api/settings", {
      method: "PATCH",
      body: JSON.stringify({ browserConfig }),
    }),
  patchSettings: (patch: {
    backupModels?: string[] | null;
    sentinelGuard?: SentinelGuardConfig | null;
    mcpGovernance?: McpGovernanceConfig | null;
    awayDigest?: AwayDigestConfig | null;
    voiceConfig?: VoiceConfig | null;
    shareLearnedSkills?: boolean;
  }) =>
    request<{ settings: UserSettings; engine: EngineInfo }>("/api/settings", {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  savedPlans: (scope?: { roomId?: string; botId?: string }) => {
    const params = new URLSearchParams();
    if (scope?.roomId) params.set("room", scope.roomId);
    if (scope?.botId) params.set("bot", scope.botId);
    const qs = params.toString();
    return request<{ savedPlans: SavedPlanInfo[] }>(`/api/saved-plans${qs ? `?${qs}` : ""}`);
  },
  createSavedPlan: (body: {
    roomId?: string;
    botId?: string;
    title: string;
    objective: string;
    acceptance?: string;
    steps?: SavedPlanInfo["steps"];
  }) => request<{ plan: SavedPlanInfo }>("/api/saved-plans", { method: "POST", body: JSON.stringify(body) }),
  updateSavedPlan: (planId: string, body: { title?: string; objective?: string; acceptance?: string; enabled?: boolean }) =>
    request<{ plan: SavedPlanInfo }>(`/api/saved-plans/${encodeURIComponent(planId)}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteSavedPlan: (planId: string) =>
    request<{ deleted: string }>(`/api/saved-plans/${encodeURIComponent(planId)}`, { method: "DELETE" }),
  refreshAcpEngines: () => request<{ ok: boolean }>("/api/acp-engines/refresh", { method: "POST" }),
  discoverApiProfileModels: (profileId: string) => request<{ models: ApiProfileModelSpec[] }>(
    `/api/api-profiles/${encodeURIComponent(profileId)}/discover-models`, { method: "POST" },
  ),
  apiProfiles: () => request<{ workerInstanceId: string; profiles: ApiProfileInfo[] }>("/api/api-profiles"),
  createApiProfile: (body: {
    name: string;
    protocol: ApiProtocol;
    baseUrl: string;
    models: ApiProfileModelSpec[];
    authMode: ApiAuthMode;
    envVarName?: string;
    enabled?: boolean;
  }) =>
    request<{ workerInstanceId: string; profile: ApiProfileInfo }>("/api/api-profiles", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateApiProfile: (
    profileId: string,
    body: {
      expectedVersion: number;
      name?: string;
      protocol?: ApiProtocol;
      baseUrl?: string;
      models?: ApiProfileModelSpec[];
      authMode?: ApiAuthMode;
      envVarName?: string | null;
      enabled?: boolean;
    },
  ) =>
    request<{ workerInstanceId: string; profile: ApiProfileInfo }>(`/api/api-profiles/${encodeURIComponent(profileId)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteApiProfile: (profileId: string, expectedVersion?: number) =>
    request<{ ok: boolean; profileId: string }>(
      `/api/api-profiles/${encodeURIComponent(profileId)}${expectedVersion !== undefined ? `?expectedVersion=${expectedVersion}` : ""}`,
      { method: "DELETE" },
    ),
  testApiProfile: (profileId: string, modelId?: string) =>
    request<{
      profileId: string;
      modelId?: string;
      ok: boolean;
      statusCode?: number;
      errorCategory?: ApiProfileTestErrorCategory;
      message: string;
      latencyMs?: number;
    }>(`/api/api-profiles/${encodeURIComponent(profileId)}/test`, {
      method: "POST",
      body: JSON.stringify(modelId ? { modelId } : {}),
    }),
  login: (token: string) => request<{ ok: boolean }>("/api/session", { method: "POST", body: JSON.stringify({ token }) }),
  createMobilePairCode: (label = "mobile") =>
    request<{ code: string; expiresAt: number; ttlSeconds: number }>("/api/mobile/pair/create", {
      method: "POST",
      body: JSON.stringify({ label }),
    }),
  exchangeMobilePairCode: (code: string) =>
    request<{ ok: boolean; localDev?: boolean }>("/api/mobile/pair/exchange", {
      method: "POST",
      body: JSON.stringify({ code }),
    }),
  createRoutine: (body: {
    name: string;
    triggerType?: "schedule" | "folder";
    watchPath?: string;
    watchPattern?: string;
    watchEvent?: "create" | "modify" | "both";
    sourceUrl?: string;
    prompt: string;
    cron: string;
    timezone: RoutineInfo["timezone"];
    model: string;
    scheduleMode?: "cron" | "once";
    runAt?: number;
    notifyMode?: RoutineNotifyMode;
    boostMode?: boolean;
  }) => request<{ routine: RoutineInfo }>("/api/routines", { method: "POST", body: JSON.stringify(body) }),
  toggleRoutine: (id: string, enabled: boolean, runAt?: number) =>
    request<{ routine: RoutineInfo }>(`/api/routines/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled, ...(runAt !== undefined ? { runAt } : {}) }),
    }),
  runRoutineNow: (id: string) =>
    request<{ routine: RoutineInfo }>(`/api/routines/${encodeURIComponent(id)}/run`, { method: "POST" }),
  routineRuns: (id: string) =>
    request<{ runs: RoutineRunInfo[] }>(`/api/routines/${encodeURIComponent(id)}/runs`),
  deleteRoutine: (id: string) =>
    request<{ deleted: string }>(`/api/routines/${encodeURIComponent(id)}`, { method: "DELETE" }),

  ecosystem: () => request<{ imported: ImportedEcosystemConfig }>("/api/ecosystem"),
  discoverEcosystem: () => request<{ discovery: EcosystemDiscoveryResult; error?: string }>("/api/ecosystem/discover", { method: "POST" }),
  importEcosystem: (body: { mcpServers: DiscoveredMcpServer[]; skills: DiscoveredSkill[] }) =>
    request<{ imported: ImportedEcosystemConfig }>("/api/ecosystem/import", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  deleteEcosystemItem: (kind: "mcp" | "skill", id: string) =>
    request<{ imported: ImportedEcosystemConfig }>(`/api/ecosystem/${kind}/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  goals: (threadId?: string) =>
    request<{ goals: GoalInfo[] }>(`/api/goals${threadId ? `?thread=${encodeURIComponent(threadId)}` : ""}`),
  draftGoal: (prompt: string, threadId?: string) =>
    request<{ draft: GoalDraftResponse; source?: "llm" | "heuristic"; fallbackReason?: string }>("/api/goals/draft", {
      method: "POST",
      body: JSON.stringify({ prompt, ...(threadId ? { threadId } : {}) }),
    }),
  createGoal: (body: {
    threadId: string;
    title: string;
    objective: string;
    acceptance: string;
    steps?: GoalStepPayload[];
    checks?: GoalChecks;
    maxAttempts?: number;
    maxReplans?: number;
    maxPlanTurns?: number;
    maxTotalAttempts?: number;
    boostMode?: boolean;
  }) => request<{ goal: GoalInfo }>("/api/goals", { method: "POST", body: JSON.stringify(body) }),
  goal: (id: string) => request<{ goal: GoalInfo }>(`/api/goals/${encodeURIComponent(id)}`),
  retryGoal: (id: string, body: { expectedVersion: number; stepId?: string; confirmSideEffects?: boolean }) =>
    request<{ goal: GoalInfo }>(`/api/goals/${encodeURIComponent(id)}/retry`, { method: "POST", body: JSON.stringify(body) }),
  replanGoal: (id: string, body: { steps: GoalStepPayload[]; expectedVersion: number; confirmSideEffects?: boolean }) =>
    request<{ goal: GoalInfo }>(`/api/goals/${encodeURIComponent(id)}/replan`, { method: "POST", body: JSON.stringify(body) }),
  planDecision: (id: string, body: { decision: "approve" | "reject"; note?: string; expectedVersion: number; confirmSideEffects?: boolean }) =>
    request<{ goal: GoalInfo }>(`/api/goals/${encodeURIComponent(id)}/plan`, { method: "POST", body: JSON.stringify(body) }),
  cancelGoal: (id: string) =>
    request<{ goal: GoalInfo }>(`/api/goals/${encodeURIComponent(id)}/cancel`, { method: "POST", body: JSON.stringify({}) }),
  reviewGoal: (id: string, body: { expectedVersion: number; decision: "accept" | "reject"; stepId?: string; scope?: "step" | "goal"; note?: string }) =>
    request<{ goal: GoalInfo }>(`/api/goals/${encodeURIComponent(id)}/review`, { method: "POST", body: JSON.stringify(body) }),
  addStepInstruction: (goalId: string, stepId: string, text: string) =>
    request<{ goal: GoalInfo; step: GoalStepInfo | null }>(
      `/api/goals/${encodeURIComponent(goalId)}/steps/${encodeURIComponent(stepId)}/instructions`,
      { method: "POST", body: JSON.stringify({ text }) },
    ),
  metrics: () => request<{ metrics: GoalMetrics }>("/api/metrics"),

  rooms: () => request<{ rooms: RoomInfo[] }>("/api/rooms"),
  createRoom: (body: {
    title?: string;
    templateId?: string;
    coordinatorBotId?: string;
    memberIds?: string[];
    template?: "blank" | "discussion" | "review";
    model?: string;
    folderMode?: "home" | "custom";
    announcement?: string;
    autoRoundLimit?: number;
  }) =>
    request<{ room: RoomInfo; thread: ThreadInfo; createdBots?: BotInfo[] }>("/api/rooms", { method: "POST", body: JSON.stringify(body) }),
  deleteRoom: (roomId: string) =>
    request<{ ok: boolean; deleted: string }>(`/api/rooms/${encodeURIComponent(roomId)}`, { method: "DELETE" }),
  setRoomWorkspace: (roomId: string, cwd: string | null, mode: "home" | "custom" = "custom") =>
    request<{ room: RoomInfo }>(`/api/rooms/${encodeURIComponent(roomId)}/workspace`, {
      method: "PATCH",
      body: JSON.stringify({ cwd, mode }),
    }),
  updateRoomSettings: (roomId: string, body: Partial<RoomSettings> & {
    expectedVersion?: number;
    title?: string;
    paused?: boolean;
    archived?: boolean;
    autoRoundLimit?: number;
    memberAccess?: { botId: string; mode: RoomToolAccess };
    memberMuted?: { botId: string; muted: boolean };
  }) => request<{ room: RoomInfo }>(`/api/rooms/${encodeURIComponent(roomId)}/settings`, {
    method: "PATCH", body: JSON.stringify(body),
  }),
  continueRoomRounds: (roomId: string, body: { raiseLimitTo?: number; enableBoost?: boolean } = {}) =>
    request<{ ok: boolean; room: RoomInfo }>(`/api/rooms/${encodeURIComponent(roomId)}/rounds/continue`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  setThreadBoost: (threadId: string, boostMode: boolean) =>
    request<{ thread: ThreadInfo }>(`/api/threads/${encodeURIComponent(threadId)}/boost`, {
      method: "PATCH",
      body: JSON.stringify({ boostMode }),
    }),
  setRoomBoost: (roomId: string, boostMode: boolean) =>
    request<{ room: RoomInfo }>(`/api/rooms/${encodeURIComponent(roomId)}/boost`, {
      method: "POST",
      body: JSON.stringify({ boostMode }),
    }),
  raiseThreadBudget: (threadId: string) =>
    request<{ thread: ThreadInfo }>(`/api/threads/${encodeURIComponent(threadId)}/budget/raise`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  raiseRoomBudget: (roomId: string) =>
    request<{ room: RoomInfo }>(`/api/rooms/${encodeURIComponent(roomId)}/budget/raise`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  createRoomTopic: (roomId: string, title: string, activate = true) =>
    request<{ room: RoomInfo; thread: ThreadInfo }>(`/api/rooms/${encodeURIComponent(roomId)}/topics`, {
      method: "POST", body: JSON.stringify({ title, activate }),
    }),
  updateRoomTopic: (roomId: string, threadId: string, body: { title?: string; archived?: boolean; activate?: boolean }) =>
    request<{ room: RoomInfo; thread: ThreadInfo }>(`/api/rooms/${encodeURIComponent(roomId)}/topics/${encodeURIComponent(threadId)}`, {
      method: "PATCH", body: JSON.stringify(body),
    }),
  addRoomMember: (roomId: string, botId: string) =>
    request<{ room: RoomInfo }>(`/api/rooms/${encodeURIComponent(roomId)}/members`, {
      method: "POST",
      body: JSON.stringify({ botId }),
    }),
  removeRoomMember: (roomId: string, botId: string) =>
    request<{ room: RoomInfo }>(`/api/rooms/${encodeURIComponent(roomId)}/members/${encodeURIComponent(botId)}`, {
      method: "DELETE",
    }),
  changeRoomCoordinator: (roomId: string, body: { coordinatorBotId: string; expectedVersion: number }) =>
    request<{ room: RoomInfo; thread: ThreadInfo | null }>(`/api/rooms/${encodeURIComponent(roomId)}/coordinator`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),

  memories: (threadId?: string) =>
    request<{ memories: MemoryInfo[] }>(`/api/memories${threadId ? `?thread=${encodeURIComponent(threadId)}` : ""}`),
  /** 管理视图：待确认提议（个人 + 团队；不会进入执行 prompt）。 */
  proposedMemories: (botId?: string) =>
    request<{ memories: MemoryInfo[] }>(`/api/memories?proposed=1${botId ? `&bot=${encodeURIComponent(botId)}` : ""}`),
  createMemory: (body: {
    scope: "user" | "global" | "thread" | "room";
    threadId?: string;
    roomId?: string;
    botId?: string;
    key: string;
    value: string;
    tags?: string[];
  }) => request<{ memory: MemoryInfo }>("/api/memories", { method: "POST", body: JSON.stringify(body) }),
  decideMemory: (id: string, decision: "accept" | "reject") =>
    request<{ memory: MemoryInfo }>(`/api/memories/${encodeURIComponent(id)}/decision`, {
      method: "POST",
      body: JSON.stringify({ decision }),
    }),
  updateMemory: (id: string, body: { key?: string; value?: string; tags?: string[]; confidence?: number }) =>
    request<{ memory: MemoryInfo }>(`/api/memories/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(body) }),
  supersedeMemory: (id: string, body: { value: string; key?: string; tags?: string[]; confidence?: number }) =>
    request<{ memory: MemoryInfo; superseded: MemoryInfo }>(`/api/memories/${encodeURIComponent(id)}/supersede`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  deleteMemory: (id: string) =>
    request<{ ok: boolean }>(`/api/memories/${encodeURIComponent(id)}`, { method: "DELETE" }),

  createThread: (botId?: string, cwd?: string) =>
    request<{ thread: ThreadInfo }>("/api/threads", {
      method: "POST",
      body: JSON.stringify({
        ...(botId ? { botId } : {}),
        ...(cwd ? { cwd } : {}),
      }),
    }),

  updateThreadCwd: (threadId: string, cwd: string | null) =>
    request<{ thread: ThreadInfo }>(`/api/threads/${encodeURIComponent(threadId)}`, {
      method: "PATCH",
      body: JSON.stringify({ cwd }),
    }),

  updateThreadRefDirs: (threadId: string, refDirs: string[]) =>
    request<{ thread: ThreadInfo }>(`/api/threads/${encodeURIComponent(threadId)}`, {
      method: "PATCH",
      body: JSON.stringify({ refDirs }),
    }),

  updateThreadAutoApprove: (threadId: string, autoApprove: boolean) =>
    request<{ thread: ThreadInfo }>(`/api/threads/${encodeURIComponent(threadId)}`, {
      method: "PATCH",
      body: JSON.stringify({ autoApprove }),
    }),

  deleteThread: (threadId: string) =>
    request<{ ok: boolean; threadId: string }>(`/api/threads/${encodeURIComponent(threadId)}`, { method: "DELETE" }),

  archiveThread: (threadId: string, archived: boolean) =>
    request<{ thread: ThreadInfo }>(`/api/threads/${encodeURIComponent(threadId)}`, {
      method: "PATCH",
      body: JSON.stringify({ archived }),
    }),

  forkThread: (threadId: string, fromMessageId: string, editedText?: string) =>
    request<{ thread: ThreadInfo }>(`/api/threads/${encodeURIComponent(threadId)}/fork`, {
      method: "POST",
      body: JSON.stringify({ fromMessageId, ...(editedText ? { editedText } : {}) }),
    }),

  threadChanges: (threadId: string) =>
    request<ThreadChangesResponse>(`/api/threads/${encodeURIComponent(threadId)}/changes`),

  revertThreadChange: (threadId: string, filePath: string, hunkPatch?: string) =>
    request<{ ok: boolean; filePath: string; error?: string }>(`/api/threads/${encodeURIComponent(threadId)}/changes/revert`, {
      method: "POST",
      body: JSON.stringify({ filePath, ...(hunkPatch ? { hunkPatch } : {}) }),
    }),

  draftThreadCommitMessage: (threadId: string, files?: string[]) =>
    request<{ ok: boolean; message: string }>(`/api/threads/${encodeURIComponent(threadId)}/changes/draft-commit`, {
      method: "POST",
      body: JSON.stringify(files && files.length > 0 ? { files } : {}),
    }),

  commitThreadChanges: (threadId: string, body: { message: string; files?: string[] }) =>
    request<{ ok: boolean; hash?: string; summary?: string; error?: string }>(`/api/threads/${encodeURIComponent(threadId)}/changes/commit`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  reviewThreadChanges: (threadId: string, body: { reviewerBotId?: string; remember?: boolean; focus?: string }) =>
    request<{
      ok: boolean;
      thread: ThreadInfo;
      reviewerBot: { id: string; name: string };
      rememberedReviewerBotId?: string;
    }>(`/api/threads/${encodeURIComponent(threadId)}/review-changes`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  undoTeamChange: (receiptId: string) =>
    request<{ ok: boolean; receipt: TeamChangeReceiptInfo; error?: string }>(`/api/team-changes/${encodeURIComponent(receiptId)}/undo`, {
      method: "POST",
    }),

  reactMessage: (messageId: string, emoji: string, active?: boolean) =>
    request<{
      ok: boolean;
      message: MessageInfo;
      resolvedApprovalId?: string;
      resolvedDecision?: "allow" | "deny";
    }>(`/api/messages/${encodeURIComponent(messageId)}/react`, {
      method: "POST",
      body: JSON.stringify({ emoji, ...(active !== undefined ? { active } : {}) }),
    }),

  pinMessage: (messageId: string, pinned?: boolean) =>
    request<{ ok: boolean; message: MessageInfo }>(`/api/messages/${encodeURIComponent(messageId)}/pin`, {
      method: "POST",
      body: JSON.stringify(pinned === undefined ? {} : { pinned }),
    }),

  getWorkspaceChecks: (cwd: string) =>
    request<{ cwd: string; commands: string[]; repairMode: "auto" | "never" }>(
      `/api/workspace-checks?cwd=${encodeURIComponent(cwd)}`,
    ),

  saveWorkspaceChecks: (body: { cwd: string; commands: string[]; repairMode: "auto" | "never" }) =>
    request<{ ok: boolean; cwd: string; commands: string[]; repairMode: "auto" | "never" }>("/api/workspace-checks", {
      method: "PUT",
      body: JSON.stringify(body),
    }),

  externalSessions: () =>
    request<{ sessions: ExternalSessionSummary[]; error?: string }>("/api/ecosystem/sessions"),

  importExternalSession: (body: { source: string; filePath: string; botId?: string }) =>
    request<{ ok: boolean; thread: ThreadInfo; importedCount: number }>("/api/ecosystem/sessions/import", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  importExternalSessionArchive: (body: {
    filename: string;
    contentBase64: string;
    listOnly?: boolean;
    conversationIndex?: number;
    botId?: string;
  }) =>
    request<{
      ok: boolean;
      thread?: ThreadInfo;
      importedCount?: number;
      conversations?: Array<{ index: number; source: string; title: string; updatedAt: number; messageCount: number; preview: string }>;
    }>("/api/ecosystem/sessions/import-archive", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  exportStateSnapshot: () => request<Record<string, unknown>>("/api/sync/export"),

  importStateSnapshot: (snapshot: unknown) =>
    request<{ ok: boolean; merged: Record<string, number>; skipped: number }>("/api/sync/import", {
      method: "POST",
      body: JSON.stringify(snapshot),
    }),

  searchThreads: (query: string, includeArchived = false) =>
    request<{ hits: ThreadSearchHit[] }>(
      `/api/threads/search?q=${encodeURIComponent(query)}${includeArchived ? "&includeArchived=1" : ""}`,
    ),

  inbox: () => request<InboxData>("/api/inbox"),

  bots: () => request<{ bots: BotInfo[] }>("/api/bots"),
  createBot: (body: {
    name: string;
    instructions?: string;
    model?: string;
    avatar?: string;
    roleDescription?: string;
    permissionOverrides?: PermissionOverrides;
    skills?: SkillItem[];
    executionLimits?: ExecutionLimits;
  }) =>
    request<{ bot: BotInfo }>("/api/bots", { method: "POST", body: JSON.stringify(body) }),
  updateBot: (botId: string, body: {
    name?: string;
    instructions?: string;
    model?: string;
    avatar?: string;
    roleDescription?: string;
    permissionOverrides?: PermissionOverrides | null;
    skills?: SkillItem[] | null;
    executionLimits?: ExecutionLimits | null;
  }) =>
    request<{ bot: BotInfo }>(`/api/bots/${encodeURIComponent(botId)}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteBot: (botId: string) =>
    request<{ ok: boolean; botId: string }>(`/api/bots/${encodeURIComponent(botId)}`, { method: "DELETE" }),

  uploadAttachment: (body: { name: string; mimeType: string; dataUrl: string; width?: number; height?: number }) =>
    request<{ attachment: AttachmentInfo }>("/api/attachments/upload", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  olderMessages: (threadId: string, cursor: { time: number; id: string }) =>
    request<{ messages: MessageInfo[]; older?: { time: number; id: string } }>(
      "/api/threads/" + encodeURIComponent(threadId) + "/messages?page=1&time=" + cursor.time + "&before=" + encodeURIComponent(cursor.id),
    ),

  threadMessages: (threadId: string) =>
    request<{
      older?: { time: number; id: string };
      pinSummaries?: { id: string; text: string }[];
      messages: MessageInfo[];
      approvals: ApprovalInfo[];
      activeTurn?: TurnInfo;
      latestTurn?: TurnInfo;
      turns?: TurnInfo[];
      queuedTurns?: TurnInfo[];
      queueBlockedTurn?: TurnInfo;
      browserSession?: BrowserSessionState;
      teamChanges?: TeamChangeReceiptInfo[];
      traces: TurnTraceInfo[];
    }>(
      `/api/threads/${encodeURIComponent(threadId)}/messages?page=1`,
    ),

  traces: (threadId: string) =>
    request<{ traces: TurnTraceInfo[] }>(`/api/threads/${encodeURIComponent(threadId)}/trace`),

  trace: (threadId: string, turnId: string) =>
    request<{ trace: TurnTraceInfo }>(`/api/threads/${encodeURIComponent(threadId)}/trace?turn=${encodeURIComponent(turnId)}`),

  /**
   * 2A：切换模型。scope="thread" 只写本会话覆盖（与机器人默认相同时服务端自动归约回跟随）；
   * scope="bot" 在同一事务里更新机器人默认模型并复位本会话跟随，其他跟随会话同步生效。
   */
  updateModel: (threadId: string, model: string, options: { effort?: string | null; scope?: "thread" | "bot" } = {}) =>
    request<{ thread: ThreadInfo; bot?: BotInfo }>(
      `/api/threads/${encodeURIComponent(threadId)}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          model,
          updateBotDefault: options.scope === "bot",
          followsBotModel: options.scope === "bot",
          modelOverride: options.scope === "bot" ? null : model,
          ...(options.effort === undefined ? {} : { effort: options.effort }),
        }),
      },
    ),

  /** 2A：引擎用量（本机真实统计 + 配额能力说明）。 */
  engineUsage: () => request<{ usage: EngineUsageInfo }>("/api/engine-usage"),

  /** 恢复跟随机器人默认模型（清除本会话覆盖）。 */
  followBotModel: (threadId: string) =>
    request<{ thread: ThreadInfo }>(
      `/api/threads/${encodeURIComponent(threadId)}`,
      { method: "PATCH", body: JSON.stringify({ followsBotModel: true, modelOverride: null }) },
    ),

  updateEffort: (threadId: string, effort: string | null) =>
    request<{ thread: ThreadInfo }>(
      `/api/threads/${encodeURIComponent(threadId)}`,
      {
        method: "PATCH",
        body: JSON.stringify({ effort }),
      },
    ),

  modelEffort: (model: string) =>
    request<{ model: string; status: "ok" | "unsupported" | "error"; efforts?: EffortOption[]; current?: string; confirmedModel?: string; error?: string }>(
      "/api/models/effort",
      { method: "POST", body: JSON.stringify({ model }) },
    ),

  approvalGrants: (botId?: string, roomId?: string) => {
    const params = new URLSearchParams();
    if (botId) params.set("bot", botId);
    if (roomId) params.set("room", roomId);
    const qs = params.toString();
    return request<{ grants: ApprovalGrantInfo[] }>(`/api/approval-grants${qs ? `?${qs}` : ""}`);
  },

  approvalAudits: (limit = 100) =>
    request<{ audits: ApprovalAuditInfo[] }>(`/api/approval-audit?limit=${limit}`),

  revokeApprovalGrant: (grantId: string) =>
    request<{ ok: boolean; grantId: string; revokedAt?: number }>(
      `/api/approval-grants/${encodeURIComponent(grantId)}`,
      { method: "DELETE" },
    ),

  sendMessage: (
    threadId: string,
    text: string,
    targetBotId?: string,
    attachments?: AttachmentInfo[],
    sendId?: string,
    recoverTurnId?: string,
    mode?: TurnMode,
    turbo?: boolean,
  ) =>
    request<{
      message: MessageInfo;
      assistant: MessageInfo | null;
      assistants?: MessageInfo[];
      turn: TurnInfo | null;
      turns?: TurnInfo[];
      queued?: boolean;
      recoveredTurn?: TurnInfo;
      decision?: { action: "respond" | "silence"; reason?: string; source?: string };
    }>(
      `/api/threads/${encodeURIComponent(threadId)}/messages`,
      {
        method: "POST",
        body: JSON.stringify({
          text,
          ...(targetBotId ? { targetBotId } : {}),
          ...(attachments && attachments.length > 0 ? { attachments } : {}),
          ...(sendId ? { sendId } : {}),
          ...(recoverTurnId ? { recoverTurnId } : {}),
          ...(mode && mode !== "execute" ? { mode } : {}),
          ...(turbo ? { turbo: true } : {}),
        }),
      },
    ),

  resumeQueue: (threadId: string) =>
    request<{ ok: boolean; thread: ThreadInfo; queuedTurns: TurnInfo[] }>(
      `/api/threads/${encodeURIComponent(threadId)}/queue/resume`,
      { method: "POST" },
    ),

  interrupt: (threadId: string) =>
    request<{ ok?: boolean; cancelledTurnIds?: string[]; thread?: ThreadInfo; turn?: TurnInfo } | null>(
      `/api/threads/${encodeURIComponent(threadId)}/interrupt`,
      { method: "POST" },
    ),

  steerThread: (threadId: string, text: string) =>
    request<{ ok: boolean; turnId: string; message: MessageInfo }>(
      `/api/threads/${encodeURIComponent(threadId)}/steer`,
      { method: "POST", body: JSON.stringify({ text }) },
    ),

  decideApproval: (approvalId: string, decision: ApprovalDecision, expectedVersion: number, grantScope?: ApprovalGrantScope) =>
    request<{ approval?: ApprovalInfo } | null>(
      `/api/approvals/${encodeURIComponent(approvalId)}`,
      {
        method: "POST",
        body: JSON.stringify({ decision, expectedVersion, ...(grantScope ? { grantScope } : {}) }),
      },
    ),

  decideBrowserHitl: (pauseId: string, turnId: string, action: "resume" | "cancel" | "open_visible") =>
    request<{ ok: boolean }>(`/api/browser-sessions/${encodeURIComponent(pauseId)}/decision`, {
      method: "POST",
      body: JSON.stringify({ turnId, action }),
    }),

  interactBrowserSession: (payload: { turnId?: string; threadId?: string; input: BrowserRemoteInputAction }) =>
    request<{ ok: boolean; turnId: string }>("/api/browser-sessions/interact", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  channels: () => request<{ channels: ChannelBridgeInfo[] }>("/api/channels"),
  createChannel: (body: CreateChannelBridgeInput) =>
    request<{ channel: ChannelBridgeInfo }>("/api/channels", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateChannel: (channelId: string, body: UpdateChannelBridgeInput) =>
    request<{ channel: ChannelBridgeInfo }>(`/api/channels/${encodeURIComponent(channelId)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteChannel: (channelId: string) =>
    request<{ deleted: string }>(`/api/channels/${encodeURIComponent(channelId)}`, {
      method: "DELETE",
    }),
  testChannelBridge: (channelId: string, body?: ChannelInboundTestInput) =>
    request<ChannelInboundTestResult>(`/api/channels/${encodeURIComponent(channelId)}/test`, {
      method: "POST",
      body: JSON.stringify(body ?? {}),
    }),

  questions: (threadId: string) =>
    request<{ questions: UserQuestionInfo[] }>(`/api/questions?thread=${encodeURIComponent(threadId)}`),
  answerQuestion: (
    questionId: string,
    body: { selectedOptions?: string[]; customText?: string; dismiss?: boolean },
  ) =>
    request<{ ok?: boolean; question: UserQuestionInfo; alreadyResolved?: boolean }>(
      `/api/questions/${encodeURIComponent(questionId)}/answer`,
      { method: "POST", body: JSON.stringify(body) },
    ),

  userProfile: () => request<{ profile: UserProfileInfo | null }>("/api/profile"),
  saveUserProfile: (profile: Omit<UserProfileInfo, "updatedAt">) =>
    request<{ ok: boolean; profile: UserProfileInfo }>("/api/profile", {
      method: "PUT",
      body: JSON.stringify(profile),
    }),

  memoryDreams: (status: "pending" | "all" = "pending") =>
    request<{ dreams: MemoryDreamProposal[] }>(`/api/memories/dreams?status=${status}`),
  runMemoryDreams: () =>
    request<{ ok: boolean; created: MemoryDreamProposal[]; totalPending: number; dreams: MemoryDreamProposal[] }>(
      "/api/memories/dreams/run",
      { method: "POST" },
    ),
  resolveMemoryDream: (dreamId: string, decision: "accept" | "reject", editedValue?: string) =>
    request<{ ok: boolean; proposal?: MemoryDreamProposal }>(
      `/api/memories/dreams/${encodeURIComponent(dreamId)}/resolve`,
      {
        method: "POST",
        body: JSON.stringify({ decision, ...(editedValue !== undefined ? { editedValue } : {}) }),
      },
    ),

  overviewHub: () => request<{ overview: OverviewHubSnapshot }>("/api/overview"),
  pauseAllBackground: () =>
    request<{ ok: boolean; routinesPaused?: number; roomsPaused?: number }>(
      "/api/overview/pause-all",
      { method: "POST" },
    ),
  awayDigests: () => request<{ digests: AwayDigestReport[] }>("/api/digest"),
  generateAwayDigest: (hours?: number) =>
    request<{ ok: boolean; digest: AwayDigestReport }>("/api/digest/generate", {
      method: "POST",
      body: JSON.stringify(hours ? { hours } : {}),
    }),

  pinnedApps: () => request<{ apps: PinnedAppInfo[] }>("/api/pinned-apps"),
  createPinnedApp: (body: {
    title: string;
    description?: string;
    kind: PinnedAppInfo["kind"];
    code: string;
    sourceThreadId?: string;
    sourceMessageId?: string;
  }) =>
    request<{ ok: boolean; app: PinnedAppInfo }>("/api/pinned-apps", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  deletePinnedApp: (appId: string) =>
    request<{ ok: boolean; deleted: string }>(`/api/pinned-apps/${encodeURIComponent(appId)}`, {
      method: "DELETE",
    }),

  externalImports: () => request<{ imports: ExternalImportRecord[] }>("/api/ecosystem/imports"),
  undoExternalImport: (importId: string) =>
    request<{ ok: boolean; undoneId?: string; threadId?: string; alreadyUndone?: boolean }>(
      `/api/ecosystem/imports/${encodeURIComponent(importId)}/undo`,
      { method: "POST" },
    ),

  archiveBot: (botId: string) =>
    request<{ ok?: boolean; bot: BotInfo }>(`/api/bots/${encodeURIComponent(botId)}/archive`, {
      method: "POST",
    }),
  restoreBot: (botId: string) =>
    request<{ ok?: boolean; bot: BotInfo }>(`/api/bots/${encodeURIComponent(botId)}/restore`, {
      method: "POST",
    }),

  compactThread: (threadId: string) =>
    request<{ ok: boolean; compaction?: ThreadCompactionInfo; error?: string }>(
      `/api/threads/${encodeURIComponent(threadId)}/compact`,
      { method: "POST" },
    ),
  listCompactions: (threadId: string) =>
    request<{ compactions: ThreadCompactionInfo[] }>(
      `/api/threads/${encodeURIComponent(threadId)}/compactions`,
    ),
  getAutonomyState: (threadId?: string) =>
    request<{
      checkBacks: CheckBackInfo[];
      waits: ConditionWaitInfo[];
      todos: { items: ThreadTodoItem[]; autoContinueCount: number; updatedAt: number };
    }>(
      `/api/autonomy${threadId ? `?threadId=${encodeURIComponent(threadId)}` : ""}`,
    ),
  cancelCheckBack: (id: string) =>
    request<{ ok: boolean; id: string }>(`/api/check-backs/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  cancelWait: (id: string) =>
    request<{ ok: boolean; id: string }>(`/api/waits/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  prioritizeThread: (threadId: string) =>
    request<{ ok: boolean; preempted?: boolean; cancelledTurnId?: string; promotedTurnId?: string }>(
      `/api/threads/${encodeURIComponent(threadId)}/prioritize`,
      { method: "POST" },
    ),
  listDreamRuns: () =>
    request<{ runs: MemoryDreamRunInfo[] }>("/api/memories/dreams/runs"),
  runScheduledDream: () =>
    request<{ run: MemoryDreamRunInfo | null }>("/api/memories/dreams/run-scheduled", {
      method: "POST",
    }),
  getDailyBrief: (hours = 24) =>
    request<{ brief: { title: string; generatedAt: number; summary: string; markdown: string; isEmpty: boolean } }>(
      `/api/brief/daily?hours=${hours}`,
    ),
  sendDailyBrief: () =>
    request<{ sent: boolean; skippedEmpty?: boolean; deliveredChannels: string[] }>("/api/brief/daily/send", {
      method: "POST",
    }),
};

export function readableError(error: unknown, fallback = "操作未完成，请重试。"): string {
  return error instanceof Error && error.message ? error.message : fallback;
}
