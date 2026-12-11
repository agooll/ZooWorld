import type {
  AcpEngineInfo,
  ApiProfileInfo,
  ApprovalInfo,
  ArtifactRef,
  AttachmentInfo,
  BotInfo,
  CloudToDaemon,
  ContextScope,
  DaemonInfo,
  DaemonEmailPollRule,
  DaemonStatus,
  DaemonToCloud,
  DependencyResultRef,
  DiscoveredMcpServer,
  EngineInfo,
  GoalInfo,
  GoalStepInfo,
  MemoryInfo,
  MessageInfo,
  ModelOption,
  RoomInfo,
  RoomSmartDecision,
  RoutineInfo,
  ServerEvent,
  TaskBudget,
  ThreadInfo,
  TurnMode,
  UserSettings,
} from "../../../packages/protocol/src/index.ts";
import type { AutonomyWaits } from "./autonomy-waits.ts";
import type { FinishTurnOptions, Row, TurnCommitEvidenceSource } from "./do-utils.ts";

export type StartTurnOptions = {
  turnId?: string;
  prompt?: string;
  goalId?: string;
  stepId?: string;
  attempt?: number;
  idempotencyKey?: string;
  memoryQuery?: string;
  mode?: TurnMode;
  newSession?: boolean;
  /** P4：房间会话由受控 Router 选定的执行机器人；必须仍是房间成员。 */
  targetBotId?: string;
  /** P2：执行槽与只读策略；目标步骤始终显式带槽。 */
  slotId?: string;
  readonly?: boolean;
  /** P2：该轮授权的执行目录；省略使用 daemon 默认 workspace。 */
  cwd?: string;
  /**
   * 仅内部/隔离测试使用：P0 只支持 personal。HTTP 入口不暴露该字段，
   * 避免外部请求用 scope 覆盖线程与机器人的可信绑定。
   */
  scope?: ContextScope;
  /** P1：只允许来自已验收依赖的摘要、证据与产物引用。 */
  dependencyResults?: DependencyResultRef[];
  inputArtifacts?: ArtifactRef[];
  /** P5：定向执行机与逻辑租约；目标步骤由调度器显式指定，普通对话省略。 */
  daemonId?: string;
  connectionEpoch?: number;
  leaseEpoch?: number;
  /** P5：用户消息附件；只携带元数据，文件本体在附件存储中。 */
  attachments?: AttachmentInfo[];
  /** B1：目标步骤已选好的记忆，供同一轮 prompt 与 trace 元数据复用。 */
  memorySelection?: { selected: MemoryInfo[]; recallTrace?: Record<string, unknown> };
  /** 09：调度器注入并经过 TaskContext 校验的预算约束。 */
  budget?: TaskBudget;
  /** 定时任务或自动续跑标记（跳过交互式 nextSuggestion）。 */
  isRoutine?: boolean;
  /** 本轮是否强制开启 Boost 长程模式。 */
  boostMode?: boolean;
};

export type StartTurnResult =
  | { ok: true; turnId: string; user: MessageInfo; assistant: MessageInfo }
  | { ok: false; status: number; error: string; code?: string };

/** B4：本轮提交证据快照；恢复资格只依据这些已落盘的“未提交/无输出/无工具”事实。 */
export type TurnCommitEvidence = {
  schemaVersion: 1;
  source: TurnCommitEvidenceSource;
  at: number;
  promptSubmitted: boolean;
  producedOutput: boolean;
  toolEvents: number;
  assistantText: boolean;
  assistantThought: boolean;
  assistantTools: number;
  approvals: number;
  usage: boolean;
  stopReason: boolean;
  mode: TurnMode;
  goal: boolean;
  step: boolean;
  attempt: number | null;
  idempotencyKey: boolean;
};

/** B4：恢复资格裁决；reason 是机器可读的细分原因，供测试与 UI 提示。 */
export type RecoveryVerdict =
  | { ok: true }
  | {
      ok: false;
      code: "TURN_NOT_RECOVERABLE" | "TURN_ALREADY_RECOVERED";
      reason: string;
      error: string;
    };

export interface TurnHost {
  sql: SqlStorage;
  query<T extends Row>(sql: string, ...args: unknown[]): T[];
  one<T extends Row>(sql: string, ...args: unknown[]): T | undefined;
  runTx<T>(fn: () => T): T;
  publish(kind: ServerEvent["kind"], payload: Record<string, unknown>, persist?: boolean): void;
  sendToDaemon(message: CloudToDaemon, target?: number | { daemonId?: string; connectionEpoch?: number }): boolean;
  scheduleAlarm(): Promise<void>;
  drafts: Map<string, { message: MessageInfo; timer?: ReturnType<typeof setTimeout> }>;
  dispatchingThreads: Set<string>;
  thread(id: string): ThreadInfo | undefined;
  allBots(): BotInfo[];
  botById(botId: string): BotInfo | undefined;
  botForThread(thread: ThreadInfo): BotInfo | undefined;
  room(roomId: string): RoomInfo | undefined;
  roomMemberRows(roomId: string): Row[];
  isRoomMember(roomId: string, botId: string): boolean;
  memoriesForThread(threadId: string, botId?: string): MemoryInfo[];
  expectedMemoryVersion(thread: ThreadInfo, botId: string): string;
  requestRoomDecision?: (prompt: string, modelHint?: string) => Promise<RoomSmartDecision | null>;
  userSettings(): UserSettings;
  importedMcpServers?: () => DiscoveredMcpServer[];
  sendEmailReply?: (payload: {
    deliveryId: string;
    channelId: string;
    to: string;
    subject: string;
    text: string;
    inReplyTo?: string;
    config: Pick<DaemonEmailPollRule, "emailAddress" | "password" | "smtpHost" | "smtpPort" | "smtpTls">;
  }) => boolean;
  engine(): EngineInfo;
  availableModels(): ModelOption[];
  listAcpEngines?(): AcpEngineInfo[];
  apiProfile(profileId: string): ApiProfileInfo | undefined;
  readyDaemonsForProfile(profileId: string, configFingerprint: string): Array<{ daemonId: string; connectionEpoch: number }>;
  daemonStatus(): DaemonStatus;
  primaryDaemonId(): string | undefined;
  daemonRow(daemonId: string): Row | undefined;
  daemonInfo(daemonId: string): DaemonInfo | undefined;
  daemonSupports(capability: string, daemonId?: string): boolean;
  resolveAttachments(value: unknown): { ok: true; attachments: AttachmentInfo[] } | { ok: false; error: string; code: string };
  approvalById(approvalId: string): ApprovalInfo | undefined;
  cancelApprovalBestEffort(approval: ApprovalInfo, reason: string): void;
  routineFromRow(row: Row): RoutineInfo;
  goal(id: string): GoalInfo | undefined;
  goalStep(id: string): GoalStepInfo | undefined;
  updateGoalFields(goalId: string, fields: Record<string, string | number | null>): void;
  recordGoalEvent(goalId: string, stepId: string | undefined, kind: string, detail?: unknown): void;
  publishGoal(goalId: string): void;
  haltSiblings(goal: GoalInfo, reason: string, keepStepId?: string): void;
  recordAttemptRisk(
    goalId: string,
    stepId: string,
    attempt: number,
    turnId: string | undefined,
    reasons: string[],
    options?: { evidenceKeys?: string[]; bumpGoalVersion?: boolean },
  ): boolean;
  handleLateGoalTurnEndRisk(goal: GoalInfo, turn: import("../../../packages/protocol/src/index.ts").TurnInfo, message: Extract<DaemonToCloud, { type: "turn.end" }>): void;
  onGoalTurnFinished(turnId: string, status: "completed" | "failed" | "cancelled", error: string | undefined, options: FinishTurnOptions): void;
  onTurnCompletedExtras?(turnId: string, status: "completed" | "failed" | "cancelled", assistantText: string, error?: string): void;
  botTaskByChildTurn(turnId: string): Row | undefined;
  publishBotTask(taskId: string): void;
  dispatchNextBotTask(parentThreadId: string): void;
  dispatchNextQueuedTurn(threadId: string, options?: { newSession?: boolean; memoryQuery?: string }): void;
  dispatchUnblockedQueuedThreads?: () => void;
  startTurn?: (threadId: string, text: string, options?: StartTurnOptions) => Response;
  autonomyWaits?: AutonomyWaits;
  metaGet?: (key: string) => unknown;
  metaSet?: (key: string, value: unknown) => void;
  validateTurnExecutionTarget(
    thread: ThreadInfo,
    bot: BotInfo,
    model: string,
    options: {
      daemonId?: string;
      connectionEpoch?: number;
      mode?: TurnMode;
      goalId?: string;
      attachments?: AttachmentInfo[];
      displayText: string;
      memoryQuery?: string;
    },
  ):
    | {
        ok: true;
        model: string;
        isPiModel: boolean;
        daemonId: string;
        connectionEpoch: number;
        apiTarget?: { profileId: string; modelId: string; configFingerprint: string };
        /** 原绑定的执行机已离线，本轮已改派到在线执行机。 */
        rebound?: boolean;
      }
    | { ok: false; status: number; code?: string; error: string; offlineOrTransient?: boolean };
}
