import type { ApprovalStatus, FailureClass, UsageInfo } from "./core.ts";
import type { ExecutionLimits, PermissionOverrides, SkillItem } from "./permissions.ts";
import type { StepChangesetEntry } from "./workspace.ts";

export type TurnMode = "execute" | "plan" | "learn";
export type TurnExecutionMode = TurnMode | "ask";

/**
 * P5：消息附件元数据。文件本体存放在附件存储中，消息只保存引用；
 * 禁止把 Base64 原图写进 messages.text 或事件流。
 */
export interface AttachmentInfo {
  preview?: string;
  id: string;
  name: string;
  mimeType: string;
  size: number;
  /** 附件存储引用；由 Worker 生成，前端不得自行拼装。 */
  storageRef: string;
  sha256: string;
  width?: number;
  height?: number;
}

export interface BotInfo {
  id: string;
  name: string;
  instructions: string;
  model: string;
  /** P5：头像（emoji 或 data-less 文本标识）。 */
  avatar?: string;
  /** P5：专长职责，用于机器人管理与路由展示。 */
  roleDescription?: string;
  createdAt?: number;
  /** P5：系统默认机器人不可删除。 */
  system?: boolean;
  /** 单聊独立权限覆盖（未单独设置的项跟随全局默认；不影响任何群聊）。 */
  permissionOverrides?: PermissionOverrides;
  /** 单聊 Bot 自身的技能开关与自定义技能。 */
  skills?: SkillItem[];
  /** 单聊下次运行上限。 */
  executionLimits?: ExecutionLimits;
  /** Bot 专属备用推理模型链（主模型限流/异常时按序故障转移）。 */
  backupModels?: string[];
  /** 软归档时间戳；归档后默认从日常列表隐藏，可随时恢复。 */
  archivedAt?: number;
}

export interface ThreadInfo {
  id: string;
  /**
   * 线程默认机器人。房间主线程固定为协调者；lane 线程为步骤负责机器人。
   * 房间内某一轮的实际执行机器人由 Router 决定并写入 turns/messages.botId。
   */
  botId: string;
  title: string;
  /** 该会话实际生效的模型（等于 effectiveModel，保留旧字段名供既有调用方使用）。 */
  model: string;
  /** 是否跟随机器人的默认模型；缺省（旧记录）按解析规则推断。 */
  followsBotModel?: boolean;
  /** 仅当 followsBotModel === false 时存在的本会话覆盖模型。 */
  modelOverride?: string;
  /** 只读解析结果：本会话最终使用的模型。 */
  effectiveModel?: string;
  acpSessionId?: string;
  activeTurnId?: string;
  /** P4：所属房间；lane 线程继承父线程的房间。 */
  roomId?: string;
  /** P4：direct 普通会话、room 房间主线程、lane 步骤工作线程。 */
  kind: "direct" | "room" | "lane";
  /** P4：lane 线程的父线程。 */
  parentThreadId?: string;
  /** P4：lane 线程绑定的目标与步骤。 */
  goalId?: string;
  stepId?: string;
  /** 用户为当前会话明确选择的推理档位；未选择时省略，沿用引擎当前值。 */
  effort?: string;
  /** P0-D：会话绑定的工作目录（相对或授权子路径）；未指定时使用执行端默认目录。 */
  cwd?: string;
  /** 单会话额外授权的只读参考目录（不赋予写权限）。 */
  refDirs?: string[];
  /** 话题级自动批准模式（新话题默认 false；禁止项与安全边界仍生效）。 */
  autoApprove?: boolean;
  /** 新建模板话题下的快捷起步提示词。 */
  quickStarts?: string[];
  /** Boost 长程模式：取消固定轮次上限，改由进展驱动动态熔断保护。 */
  boostMode?: boolean;
  /** 在线校准后的 token 估算倍率（1.0..4.0）。 */
  estimateScale?: number;
  /** 会话归档时间戳；未归档时省略。 */
  archivedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface ThreadSearchHit {
  threadId: string;
  threadTitle: string;
  botId: string;
  kind: "direct" | "room" | "lane";
  archivedAt?: number;
  matchedIn: "title" | "message";
  snippet: string;
  updatedAt: number;
}

/**
 * 会话模型真值解析：覆盖优先，其次机器人默认，最后兜底默认。
 *
 * 旧记录没有 followsBotModel 字段时按保守规则推断：存的模型为空、等于机器人模型
 * 或等于兜底默认，视为跟随；否则视为该会话自己的覆盖，避免静默切走老会话的模型。
 */
export function resolveThreadModel(input: {
  followsBotModel?: boolean;
  modelOverride?: string | null;
  botModel?: string;
  storedModel?: string;
  fallback: string;
}): { followsBotModel: boolean; modelOverride?: string; effectiveModel: string } {
  const botModel = input.botModel?.trim() || "";
  const storedModel = input.storedModel?.trim() || "";
  const fallback = input.fallback.trim();
  const explicitOverride = input.modelOverride?.trim() || "";
  if (input.followsBotModel === false) {
    const modelOverride = explicitOverride || storedModel || botModel || fallback;
    return { followsBotModel: false, modelOverride, effectiveModel: modelOverride };
  }
  if (input.followsBotModel === true) {
    return { followsBotModel: true, effectiveModel: botModel || storedModel || fallback };
  }
  if (!storedModel || storedModel === botModel || storedModel === fallback) {
    return { followsBotModel: true, effectiveModel: botModel || storedModel || fallback };
  }
  return { followsBotModel: false, modelOverride: storedModel, effectiveModel: storedModel };
}

/** P4：房间成员。removedAt 存在表示已移出，用于区分 ROOM_MEMBER_REMOVED 与未知成员。 */
export type RoomToolAccess = "approval" | "readonly";

export interface RoomSkill {
  name: string;
  instructions: string;
  botIds: string[];
}

export interface RoomSettings {
  announcement: string;
  autoReplies: number;
  /** Boost 长程无限模式：为 true 时取消固定轮次上限，仅受进展熔断与可选预算约束。 */
  boostMode?: boolean;
  /** 未明确 @ 成员时的群路由模式：smart 使用决策模型，coordinator 固定交给统筹。 */
  routingMode?: "smart" | "coordinator";
  defaultMemberAccess?: RoomToolAccess;
  skills: RoomSkill[];
  folders: string[];
  /** 把步骤背景发给外部 Agent（存在外部 ACP/Pi 成员时使用）。 */
  externalAgentStepContext?: boolean;
  /** home 使用内置群文件夹，custom 使用本群选择的工作目录。 */
  folderMode?: "home" | "custom";
  /** custom 模式下全群话题共享的工作目录。 */
  primaryFolder?: string;
  /** 下次运行的上限（含费用上限）。 */
  executionLimits?: ExecutionLimits;
  /** 群级统一权限覆盖（仅用于本群所有成员及任务线程，未设置项跟随全局默认）。 */
  permissionOverrides?: PermissionOverrides;
  /** 群成员技能按需定制（copy-on-customize：未出现在此表中的成员沿用其自身技能）。 */
  memberSkillCustomizations?: Record<string, SkillItem[]>;
  /** 本群允许使用的连接器标识（如 memory_search、memory_propose、ask_bot）。 */
  enabledConnectors?: string[];
  /** 创建本群时使用的内置模板 ID。 */
  templateId?: string;
  /** 欢迎消息下方的快捷起步建议。 */
  quickStarts?: string[];
}

export interface RoomTopicInfo {
  id: string;
  title: string;
  archivedAt?: number;
  updatedAt?: number;
  messageCount?: number;
  folder?: string;
  activeTurnId?: string;
}

export interface RoomMemberInfo {
  toolAccess?: RoomToolAccess;
  botId: string;
  name: string;
  model: string;
  role: "coordinator" | "member";
  /** 是否在当前群聊中静音/挂起（暂停响应路由与自动接力，恢复时可补投待处理消息）。 */
  muted?: boolean;
  /** 挂起期间暂存的 @ 提及条数。 */
  holdBacklogCount?: number;
  joinedAt: number;
  removedAt?: number;
}

export interface RoomInfo {
  id: string;
  title: string;
  coordinatorBotId: string;
  /** 房间当前活动话题线程 id；所有普通聊天都在这条线程内按单活动轮次执行。 */
  threadId: string;
  members: RoomMemberInfo[];
  topics?: RoomTopicInfo[];
  settings?: RoomSettings;
  /** 是否暂停自动对话（开启后保留 autoReplies 上限值但暂停自动点名交接）。 */
  paused?: boolean;
  /** 当前用户发起轮已消耗的自动来回次数。 */
  autoRoundsUsed?: number;
  /** 是否因达到自动来回上限而暂停等待用户确认继续。 */
  roundLimited?: boolean;
  /** 群聊归档时间戳；未归档时省略。 */
  archivedAt?: number;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export type ToolStatus = "pending" | "running" | "completed" | "failed";

export interface ToolActivity {
  id: string;
  title: string;
  kind: string;
  status: ToolStatus;
  input?: string;
  output?: string;
  /** daemon 首次看到该工具调用的时间；旧记录没有。 */
  startedAt?: number;
  /** daemon 首次看到终态的时间；未结束或旧记录没有。 */
  endedAt?: number;
  /** 失败时 ACP 返回的错误摘要；仅失败时存在。 */
  error?: string;
}

export interface MessageReactionInfo {
  emoji: string;
  count: number;
  mine?: boolean;
}

export interface WorkspaceCheckItemResult {
  command: string;
  exitCode: number;
  ok: boolean;
  durationMs: number;
  output: string;
}

export interface TeamChangeReceiptInfo {
  id: string;
  turnId?: string;
  threadId: string;
  kind: "create_bot" | "manage_room";
  action: string;
  targetId: string;
  summary: string;
  undoneAt?: number;
  createdAt: number;
}

export interface ExternalSessionSummary {
  id: string;
  source: "claude" | "codex" | "opencode" | "antigravity" | "cursor" | "chatgpt" | "gemini";
  title: string;
  cwd?: string;
  updatedAt: number;
  messageCount: number;
  preview: string;
  filePath: string;
}

export interface MessageInfo {
  id: string;
  threadId: string;
  turnId?: string;
  role: "user" | "assistant";
  text: string;
  thought: string;
  tools: ToolActivity[];
  /** P4：房间/跨机器人会话中这条助手消息的真实发言机器人。 */
  botId?: string;
  /** P4：该条助手消息实际使用的模型。 */
  model?: string;
  /** P5：图片等附件元数据；不含文件内容。 */
  roundId?: string;
  sourceMessageId?: string;
  routeKind?: "mention" | "coordinator" | "decision";
  /** 用户消息发送模式与实时引导确认状态。 */
  deliveryMode?: "queue" | "steer" | "interrupt";
  steerStatus?: "submitted" | "applied" | "failed";
  steerError?: string;
  attachments?: AttachmentInfo[];
  pinned?: boolean;
  reactions?: MessageReactionInfo[];
  createdAt: number;
  streaming?: boolean;
}

export type TurnStatus = "queued" | "running" | "waiting_approval" | "waiting_daemon" | "completed" | "failed" | "cancelled";

/** 一轮执行的结果分类。与 TurnStatus 不同，它把「结果未知」和「执行失败」分开。 */
export type TraceOutcome =
  | "completed"
  | "failed"
  | "result_unknown"
  | "cancelled"
  | "waiting_approval"
  | "waiting_daemon"
  | "running"
  | "queued";

/** complete：输入、输出都有；partial：只有部分字段；unavailable：完全没有来源。缺失值永远不按 0 显示。 */
export type TraceUsageStatus = "complete" | "partial" | "unavailable";

export type TracePhaseKind = "queued" | "daemon_wait" | "prepare" | "response";

export interface TracePhase {
  kind: TracePhaseKind;
  startedAt: number;
  endedAt?: number;
}

export interface TraceToolInfo {
  id: string;
  name: string;
  kind: string;
  status: ToolStatus;
  startedAt?: number;
  endedAt?: number;
  /** 这两个开始/结束时间是否来自本次执行的真实观测事件。 */
  timed: boolean;
  error?: string;
  inputSummary?: string;
  outputSummary?: string;
  /** 与该工具调用关联的审批；仅当 ACP 提供 toolCallId 时存在。 */
  approvalId?: string;
  approvalStatus?: ApprovalStatus;
  approvalDecision?: string;
  /** 被拒绝的工具调用不算执行失败。 */
  denied?: boolean;
}

export type ApprovalAutoReason =
  | "safe_read"
  | "safe_readonly_shell"
  | "grant"
  | "turbo_workspace_edit"
  | "turbo_read"
  | "policy_always"
  | "room_auto_approve"
  | "full_access";

export interface TraceApprovalInfo {
  id: string;
  tool: string;
  toolCallId?: string;
  summary: string;
  status: ApprovalStatus;
  decision?: string;
  requestedAt: number;
  decidedAt?: number;
  /** 该审批由已有授权或安全读取规则自动放行，不是用户此刻点击。 */
  auto?: boolean;
  /** 自动放行来源；没有自动放行时省略。 */
  autoReason?: ApprovalAutoReason;
}

export interface TraceCounts {
  tools: number;
  toolErrors: number;
  errors: number;
  approvals: number;
  approvalsAllowed: number;
  approvalsDenied: number;
  approvalsPending: number;
  approvalsDispatching: number;
  approvalsExpired: number;
  approvalsUnknown: number;
}

/** B1：记忆来源只允许受控分类；原始 source 文本可能含路径或 URL，不进入 trace。 */
export type TraceMemorySource = "manual" | "room_proposal" | "personal_proposal" | "goal" | "import" | "other";

/** B1：本轮实际注入 prompt 的记忆标识；只记录定位信息，不含 key/value 原文。 */
export interface TraceMemorySelectionItem {
  memoryId: string;
  scope: "user" | "global" | "thread" | "room";
  source: TraceMemorySource;
  updatedAt: number;
  /** 键名摘要（sha256 前 12 位），不存原文。 */
  keyDigest: string;
}

export interface TraceMemorySelection {
  count: number;
  items: TraceMemorySelectionItem[];
}

export interface TurnTraceInfo {
  turnId: string;
  threadId: string;
  model?: string;
  /** 本轮请求的推理档位；未请求时省略。 */
  effort?: string;
  /** 引擎回读确认的实际档位；未确认时省略。 */
  effortConfirmed?: string;
  status: TurnStatus;
  outcome: TraceOutcome;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  /** 是否有本轮新采集的执行事件；旧记录为 false。 */
  observed: boolean;
  /** 是否有可用于时间轴的真实起止时间。 */
  timed: boolean;
  phases: TracePhase[];
  tools: TraceToolInfo[];
  approvals: TraceApprovalInfo[];
  error?: string;
  failureClass?: FailureClass;
  stopReason?: string;
  usage?: UsageInfo;
  usageStatus: TraceUsageStatus;
  counts: TraceCounts;
  /** B1：本轮实际选择的长期记忆（脱敏元数据）；旧记录没有该字段。 */
  memorySelection?: TraceMemorySelection;
  /** 观测边界说明，直接展示给用户。 */
  notes: string[];
}

export interface TurnInfo {
  roomAutoReply?: boolean;
  /** 本轮由用户显式选择了 Turbo 工具模式。 */
  turbo?: boolean;
  id: string;
  threadId: string;
  /** 该轮绑定的机器人；旧记录在迁移时从线程回填，缺失表示无法证明归属。 */
  botId?: string;
  /** 创建该轮时写入的任务上下文版本；旧记录没有。 */
  contextVersion?: number;
  status: TurnStatus;
  error?: string;
  goalId?: string;
  stepId?: string;
  attempt?: number;
  failureClass?: FailureClass;
  usage?: UsageInfo;
  stopReason?: string;
  model?: string;
  /** 本轮请求的推理档位；未请求时省略。 */
  effort?: string;
  /** 引擎回读确认后的实际档位；未确认时不写。 */
  effortConfirmed?: string;
  /** I6：本轮因残留档位且模型没有 default 选项而重建了 ACP 会话；之前的上下文不会自动恢复。 */
  sessionRebuilt?: boolean;
  /** B4：本轮在 session/load 阶段失败（prompt 未提交、无输出/工具），可用新会话显式重试。 */
  sessionLoadFailed?: boolean;
  /** B4：Worker 依据持久化提交证据判定的“可用新会话一次性重试”资格；缺省表示旧记录未判定。 */
  recoveryEligible?: boolean;
  /** B4：本轮失败后已被一次显式“新会话重试”消费；刷新后不再显示按钮。 */
  recoveredByTurnId?: string;
  /** B4：该轮是由哪一轮失败后的显式恢复产生的。 */
  recoveredFromTurnId?: string;
  /** B4：规划/学习轮标记；规划候选必须人工批准，不能走普通重发。 */
  mode?: TurnMode;
  /** P2：执行该轮的执行槽标识；旧记录没有。 */
  slotId?: string;
  /** P5：该轮绑定的执行机、物理连接代次与步骤租约代次。 */
  daemonId?: string;
  connectionEpoch?: number;
  leaseEpoch?: number;
  roundId?: string;
  sourceMessageId?: string;
  routeKind?: "mention" | "coordinator" | "decision";
  queueOrder?: number;
  /** 轮次结束后给用户的下一步建议（Tab 一键填入）。 */
  nextSuggestion?: string;
  /** 写操作后文件夹自动检查命令的执行结果摘要。 */
  autoCheckSummary?: { passed: boolean; total: number; failedCount: number; ranAt: number; detail?: string };
  /** 备用模型自动兜底时记录的原始失败模型 ID。 */
  fallbackFromModel?: string;
  /** 本轮已发生的故障转移次数。 */
  fallbackAttempt?: number;
  createdAt?: number;
  endedAt?: number;
}

export interface ThreadContext {
  thread: ThreadInfo;
  turns: TurnInfo[];
}

export interface WorkspaceChangeFile {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed" | "untracked";
  additions: number;
  deletions: number;
  diff: string;
  truncated?: boolean;
}

export interface ThreadGoalChangesetSummary {
  goalId: string;
  goalTitle: string;
  stepId: string;
  stepSeq: number;
  stepTitle: string;
  entries: StepChangesetEntry[];
}

export interface WorkspaceCommitSummary {
  hash: string;
  author: string;
  timestamp: number;
  summary: string;
}

export interface ThreadChangesResponse {
  cwd?: string;
  isGitRepo: boolean;
  files: WorkspaceChangeFile[];
  commits?: WorkspaceCommitSummary[];
  goalChangesets: ThreadGoalChangesetSummary[];
  error?: string;
}

export const DOCUMENT_TOOLS = ["document_read","document_create","document_edit","document_convert","document_ocr","document_export"] as const;
export function isDocumentTool(value: unknown): value is typeof DOCUMENT_TOOLS[number] {
  return DOCUMENT_TOOLS.some(name => name === value);
}

export const C_TOOL_NAMES = [
  "memory_search",
  "memory_propose",
  "ask_bot",
  "ask_model",
  "browser_control",
  "read_handoff",
  "list_bots",
  "manage_room",
  "create_bot",
  "ask_user",
  "check_back",
  "wait_until",
  "schedule_routine",
  "todo_update",
  ...DOCUMENT_TOOLS,
] as const;

/** C v1 暴露给模型的本机工具；ask_bot/read_handoff 只在房间可用，browser_control 受 computer 权限约束。 */
export type CToolName = (typeof C_TOOL_NAMES)[number];

export const PI_SUPPORTED_C_TOOLS: readonly CToolName[] = [
  "memory_search",
  "memory_propose",
  "list_bots",
  "manage_room",
  "create_bot",
  "ask_model",
  "ask_user",
  "read_handoff",
  "browser_control",
  "check_back",
  "wait_until",
  "schedule_routine",
  "todo_update",
  ...DOCUMENT_TOOLS,
];

export interface CheckBackInfo {
  id: string;
  threadId: string;
  roomId?: string;
  botId: string;
  fireAt: number;
  reason: string;
  prompt: string;
  kind: "check_back" | "limit_reset";
  status: "pending" | "firing" | "fired" | "failed" | "cancelled";
  attempts: number;
  maxAttempts: number;
  createdAt: number;
  firedAt?: number;
  error?: string;
}

export type ConditionWaitKind =
  | "url_contains"
  | "url_missing"
  | "file_exists"
  | "file_missing"
  | "file_changed"
  | "process_gone"
  | "bot_idle";

export interface ConditionWaitInfo {
  id: string;
  threadId: string;
  roomId?: string;
  botId: string;
  kind: ConditionWaitKind;
  target: Record<string, unknown>;
  intervalMs: number;
  expiresAt: number;
  nextCheckAt: number;
  sawPositive: boolean;
  prompt: string;
  status: "waiting" | "triggered" | "expired" | "cancelled" | "failed";
  createdAt: number;
  triggeredAt?: number;
  lastCheckedAt?: number;
  lastError?: string;
}

export interface ThreadTodoItem {
  id: string;
  text: string;
  status: "pending" | "in_progress" | "done" | "blocked";
}

export interface ThreadCompactionInfo {
  id: string;
  threadId: string;
  botId: string;
  summary: string;
  firstKeptMessageId?: string;
  tokensBefore?: number;
  tokensAfter?: number;
  trigger: "proactive" | "manual" | "overflow";
  createdAt: number;
}

export function isPiSupportedCTool(tool: unknown): tool is CToolName {
  return typeof tool === "string" && (PI_SUPPORTED_C_TOOLS as readonly string[]).includes(tool);
}

export function isValidCToolName(value: unknown): value is CToolName {
  return typeof value === "string" && (C_TOOL_NAMES as readonly string[]).includes(value);
}

export type BrowserActionKind =
  | "navigate"
  | "snapshot"
  | "click"
  | "fill"
  | "scroll"
  | "press_key"
  | "hover"
  | "wait_for"
  | "back"
  | "extract"
  | "screenshot"
  | "close";

export type BrowserSessionStatus = "idle" | "running" | "waiting_human" | "completed" | "cancelled" | "failed";
export type BrowserChallengeKind = "login" | "mfa" | "captcha" | "confirmation";
export type BrowserProfileMode = "ephemeral" | "space" | "cdp";

const BROWSER_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

export function sanitizeBrowserSpaceId(raw: unknown): string {
  const cleaned = typeof raw === "string" ? raw.trim().replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") : "";
  return (cleaned || "default").slice(0, 48);
}

/** 严格限定只连接本机回环 CDP 调试端口，避免 SSRF 或误控远端主机。 */
export function validateLoopbackCdpUrl(raw: unknown): { ok: true; url: string } | { ok: false; error: string } {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 512) {
    return { ok: false, error: "CDP 调试地址不能为空且不得超过 512 字符" };
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return { ok: false, error: "CDP 调试地址格式无效，请填写如 http://127.0.0.1:9222" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "ws:") {
    return { ok: false, error: "CDP 地址仅支持 http:// 或 ws:// 本地回环协议" };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!BROWSER_LOOPBACK_HOSTS.has(host)) {
    return { ok: false, error: "出于安全限制，外接 CDP 仅允许连接 localhost / 127.0.0.1 本机端口" };
  }
  return { ok: true, url: parsed.toString().replace(/\/$/, "") };
}

export function normalizeBrowserConfig(raw: unknown): BrowserConfig {
  const rec = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const profileMode: BrowserProfileMode = rec.profileMode === "space" || rec.profileMode === "cdp" ? rec.profileMode : "ephemeral";
  const spaceId = rec.spaceId ? sanitizeBrowserSpaceId(rec.spaceId) : "default";
  const cdpCheck = validateLoopbackCdpUrl(rec.cdpUrl);
  return {
    profileMode,
    spaceId,
    ...(typeof rec.autoIsolateSpace === "boolean" ? { autoIsolateSpace: rec.autoIsolateSpace } : {}),
    ...(typeof rec.screencast === "boolean" ? { screencast: rec.screencast } : {}),
    ...(cdpCheck.ok ? { cdpUrl: cdpCheck.url } : {}),
  };
}

const NON_WEB_URL_SCHEMES = new Set([
  "about:", "blob:", "chrome:", "data:", "file:", "ftp:", "javascript:", "mailto:", "sms:", "ssh:", "tel:", "view-source:", "ws:", "wss:",
]);
const LOOPBACK_URL_PREFIX = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::|\/|$)/i;
const IPV4_OR_HOST_PREFIX = /^(?:localhost|\d{1,3}(?:\.\d{1,3}){3}|\[[\da-f:.]+\])$/i;
const BARE_HOST_PORT_PATTERN = /^[^/?#:@\s]+:\d+(?:[/?#]|$)/;

export interface BrowserAddressClassification {
  kind: "web-url" | "domain-auto" | "search" | "blocked-scheme";
  url: string;
  autoScheme?: "http" | "https";
  directComUrl?: string;
}

/** Chrome Omnibox 风格地址规范化：自动补全 http/https，裸词自动转搜索或 Ctrl+Enter 直达 .com。 */
export function classifyBrowserAddressInput(raw: string): BrowserAddressClassification | null {
  const text = raw.trim();
  if (!text) return null;

  if (/^https?:\/\//i.test(text)) {
    try {
      const parsed = new URL(text);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return { kind: "web-url", url: parsed.toString() };
      }
    } catch {
      // fall through to search if malformed after http://
    }
  }

  if (!/\s/.test(text)) {
    const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(text);
    const scheme = schemeMatch ? `${schemeMatch[1]!.toLowerCase()}:` : undefined;
    if (scheme && NON_WEB_URL_SCHEMES.has(scheme)) {
      return { kind: "blocked-scheme", url: text };
    }
    if (scheme && scheme !== "http:" && scheme !== "https:" && !BARE_HOST_PORT_PATTERN.test(text)) {
      return { kind: "blocked-scheme", url: text };
    }

    const authority = (text.split(/[/?#]/, 1)[0] ?? "").replace(/^[^@]*@/, "");
    const host = authority.replace(/:\d+$/, "");
    const hasPort = host.length < authority.length;
    const isIpv4 = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
    const isDottedDomain = /^[^.\s]+(?:\.[^.\s]+)+\.?$/.test(host) && !/^\d+(?:\.\d+)?$/.test(host);

    if (hasPort || IPV4_OR_HOST_PREFIX.test(host) || isDottedDomain) {
      const autoScheme: "http" | "https" = LOOPBACK_URL_PREFIX.test(text) || isIpv4 ? "http" : "https";
      try {
        const parsed = new URL(`${autoScheme}://${text}`);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          return { kind: "domain-auto", url: parsed.toString(), autoScheme };
        }
      } catch {
        // fallback to search
      }
    }

    if (/^[a-z0-9-]+$/i.test(text) && !/^\d+$/.test(text)) {
      return {
        kind: "search",
        url: `https://www.baidu.com/s?wd=${encodeURIComponent(text)}`,
        directComUrl: `https://www.${text.toLowerCase()}.com/`,
      };
    }
  }

  return {
    kind: "search",
    url: `https://www.baidu.com/s?wd=${encodeURIComponent(text)}`,
  };
}

export function resolveBrowserAddressInput(raw: string, opts?: { directCom?: boolean }): string | null {
  const classified = classifyBrowserAddressInput(raw);
  if (!classified) return null;
  if (opts?.directCom && classified.directComUrl) return classified.directComUrl;
  return classified.url;
}

export function isValidBrowserRemoteInput(raw: unknown): raw is BrowserRemoteInputAction {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  const k = r.kind;
  if (k === "click") {
    return typeof r.x === "number" && Number.isFinite(r.x) && r.x >= 0 && r.x <= 4096
      && typeof r.y === "number" && Number.isFinite(r.y) && r.y >= 0 && r.y <= 4096;
  }
  if (k === "pointer") {
    const act = r.action;
    if (act !== "move" && act !== "down" && act !== "up") return false;
    return typeof r.x === "number" && Number.isFinite(r.x) && r.x >= 0 && r.x <= 4096
      && typeof r.y === "number" && Number.isFinite(r.y) && r.y >= 0 && r.y <= 4096;
  }
  if (k === "scroll") {
    return typeof r.deltaY === "number" && Number.isFinite(r.deltaY) && Math.abs(r.deltaY) <= 10000
      && (r.deltaX === undefined || (typeof r.deltaX === "number" && Number.isFinite(r.deltaX) && Math.abs(r.deltaX) <= 10000));
  }
  if (k === "type") return typeof r.text === "string" && r.text.length <= 4000;
  if (k === "key") return typeof r.key === "string" && r.key.trim().length > 0 && r.key.length <= 32;
  if (k === "key_event") {
    if (r.action !== "down" && r.action !== "up") return false;
    return typeof r.key === "string" && r.key.length > 0 && r.key.length <= 32;
  }
  if (k === "resize") {
    return typeof r.width === "number" && Number.isFinite(r.width) && r.width >= 200 && r.width <= 3840
      && typeof r.height === "number" && Number.isFinite(r.height) && r.height >= 200 && r.height <= 3840
      && (r.deviceScaleFactor === undefined || (typeof r.deviceScaleFactor === "number" && Number.isFinite(r.deviceScaleFactor) && r.deviceScaleFactor >= 0.25 && r.deviceScaleFactor <= 5))
      && (r.mobile === undefined || typeof r.mobile === "boolean");
  }
  if (k === "takeover") return typeof r.active === "boolean";
  if (k === "navigate") return typeof r.url === "string" && r.url.trim().length > 0 && r.url.length <= 2048;
  if (k === "new_tab") return r.url === undefined || (typeof r.url === "string" && r.url.length <= 2048);
  if (k === "switch_tab" || k === "close_tab") return typeof r.tabId === "string" && r.tabId.trim().length > 0 && r.tabId.length <= 128;
  return k === "back" || k === "forward" || k === "reload" || k === "open_visible" || k === "refresh_frame" || k === "close";
}

export interface BrowserInteractiveElement {
  ref: string;
  role: string;
  label: string;
  tag: string;
  x: number;
  y: number;
  width: number;
  height: number;
  inputType?: string;
}

export interface BrowserConfig {
  profileMode: BrowserProfileMode;
  /** 持久化空间名称（profileMode === "space" 时生效，默认 default） */
  spaceId?: string;
  /** 按 Bot / 群聊自动分配独立隔离 Space 目录（复刻 Ego Lite Isolated Spaces） */
  autoIsolateSpace?: boolean;
  /** 开启 CDP Page.startScreencast 低延迟实时帧流推送 */
  screencast?: boolean;
  /** 本机 Chrome / Edge / Ego Lite 的回环调试地址，如 http://127.0.0.1:9222 */
  cdpUrl?: string;
}

export type BrowserRemoteInputAction =
  | { kind: "click"; x: number; y: number; button?: "left" | "right"; doubleClick?: boolean }
  | { kind: "pointer"; action: "move" | "down" | "up"; x: number; y: number; button?: "left" | "middle" | "right" | "none"; clickCount?: number; modifiers?: number }
  | { kind: "scroll"; deltaY: number; deltaX?: number; x?: number; y?: number; modifiers?: number }
  | { kind: "type"; text: string; submit?: boolean }
  | { kind: "key"; key: string }
  | { kind: "key_event"; action: "down" | "up"; key: string; code?: string; keyCode?: number; text?: string; modifiers?: number }
  | { kind: "resize"; width: number; height: number; deviceScaleFactor?: number; mobile?: boolean }
  | { kind: "takeover"; active: boolean }
  | { kind: "navigate"; url: string }
  | { kind: "new_tab"; url?: string }
  | { kind: "switch_tab" | "close_tab"; tabId: string }
  | { kind: "back" | "forward" | "reload" | "open_visible" | "refresh_frame" | "close" };

export interface BrowserSessionState {
  turnId: string;
  threadId?: string;
  status: BrowserSessionStatus;
  url?: string;
  title?: string;
  frameDataUrl?: string;
  viewportWidth?: number;
  viewportHeight?: number;
  profileMode?: BrowserProfileMode;
  spaceId?: string;
  engineLabel?: string;
  screencastActive?: boolean;
  canGoBack?: boolean;
  canGoForward?: boolean;
  loading?: boolean;
  userTakeover?: boolean;
  tabs?: Array<{ id: string; title: string; url: string; active: boolean }>;
  interactiveElements?: BrowserInteractiveElement[];
  pauseId?: string;
  challengeKind?: BrowserChallengeKind;
  challengeReason?: string;
  lastAction?: string;
  updatedAt: number;
}

/** C3：父线程任务卡的数据来源；任务不是 message，不进入房间消息历史。 */
export type BotTaskStatus =
  | "queued"
  | "running"
  | "cancelling"
  | "completed"
  | "failed"
  | "cancelled"
  | "blocked"
  | "result_unknown";

export interface BotTaskInfo {
  id: string;
  roomId: string;
  parentThreadId: string;
  parentTurnId: string;
  requesterBotId: string;
  targetBotId: string;
  targetName: string;
  /** 只读预览；完整问题只出现在审批卡与受控记录中。 */
  questionPreview: string;
  status: BotTaskStatus;
  resultText?: string;
  errorCode?: string;
  errorText?: string;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  cancelRequested: boolean;
}
