import type {
  AcpEngineInfo, ApiProfileInfo, ApprovalAuditAction, ApprovalDescriptor, ApprovalGrantScope, ApprovalInfo,
  ApprovalOperationKind, BotInfo, BrowserSessionState, CloudToDaemon, DaemonCapabilities, DaemonEvent, DaemonInfo, DaemonStatus, DaemonToCloud,
  ConfiguredApiProfileStatus, EcosystemDiscoveryResult, EngineInfo, ExternalSessionSummary, GoalDraftResponse, GoalStatus, GoalStepStatus, RoomInfo, ServerEvent,
  ThreadInfo, TurnExecutionMode, TurnInfo, UserSettings, WorkspaceChangeFile, WorkspaceCheckItemResult, WorkspaceCommitSummary,
} from "../../../packages/protocol/src/index.ts";
import type { FinishTurnOptions, Row } from "./do-utils.ts";
import type { WorkspaceDirectoryWait } from "./workspace-extras.ts";

export interface WsDispatcherContext {
  sql: SqlStorage;
  one(query: string, ...bindings: unknown[]): Row | undefined;
  query(query: string, ...bindings: unknown[]): Row[];
  socketAttachment(socket: WebSocket): { daemonId: string; connectionEpoch: number } | undefined;
  daemonRow(daemonId: string): Row | undefined;
  touchDaemon(daemonId: string, options?: { heartbeat?: boolean }): void;
  metaGet(key: string): unknown;
  metaSet(key: string, value: unknown): void;
  normalizeCapabilityTags(raw: string[], info: DaemonCapabilities): string[];
  allApiProfiles(): ApiProfileInfo[];
  folderWatchRules(): import("../../../packages/protocol/src/index.ts").FolderWatchRule[];
  emailPollRules(): import("../../../packages/protocol/src/index.ts").DaemonEmailPollRule[];
  handleDaemonEmailInbound(payload: {
    channelId: string;
    emails: import("../../../packages/protocol/src/index.ts").DaemonEmailInboundItem[];
    maxUid: number;
  }): Promise<void>;
  handleDaemonEmailSendResult(payload: { deliveryId: string; channelId: string; ok: boolean; error?: string }): void;
  triggerFolderRoutine(payload: {
    routineId: string;
    watchPath: string;
    events: import("../../../packages/protocol/src/index.ts").FolderWatchFileEvent[];
    triggeredAt: number;
  }): void;
  primaryDaemonId(): string | undefined;
  engine(): EngineInfo;
  daemonStatus(): DaemonStatus;
  daemonInfo(daemonId: string): DaemonInfo | undefined;
  publish(kind: ServerEvent["kind"], payload: Record<string, unknown>, persist?: boolean): void;
  sendToDaemon(message: CloudToDaemon, target?: number | { daemonId?: string; connectionEpoch?: number }): boolean;
  reconcileOrphanedWork(daemonId: string, connectionEpoch?: number): void;
  dispatchUnblockedQueuedThreads(): void;
  resumeGoals(): Promise<void>;
  replayWaitingDaemonRoutines?: () => Promise<number>;
  parseConfiguredApiProfiles(raw: string): ConfiguredApiProfileStatus[];
  handleBotTaskDaemonEvent(turnId: string, event: DaemonEvent, binding?: { daemonId: string; connectionEpoch: number }): boolean;
  applyDaemonEvent(turnId: string, event: DaemonEvent, binding?: { daemonId: string; connectionEpoch: number }): void;
  turn(turnId: string): TurnInfo | undefined;
  turnMode(turnId: string): TurnExecutionMode;
  daemonSupports(cap: string, daemonId?: string): boolean;
  recordTrace(turnId: string, key: string, kind: string, payload: Record<string, unknown>, force?: boolean): void;
  finishTurn(turnId: string, status: "completed" | "failed" | "cancelled", error?: string, sessionId?: string, options?: FinishTurnOptions): void;
  setGoalTurnState(turnId: string, goalStatus: GoalStatus, stepStatus: GoalStepStatus, blockReason?: string | null): void;
  approvalById(approvalId: string): ApprovalInfo | undefined;
  cToolNamesForRow(turnRow: Row): string[];
  thread(id: string): ThreadInfo | undefined;
  room(roomId: string): RoomInfo | undefined;
  botById(botId: string): BotInfo | undefined;
  userSettings(): UserSettings;
  syncDefaultBotsToApiModel?: () => void;
  isRoomMember(roomId: string, botId: string): boolean;
  expirePendingApproval(approvalId: string, reason: string): void;
  findMatchingGrants(turnRow: Row, descriptor: ApprovalDescriptor, daemonId: string, workspace: string): Row[];
  answerApproval(
    approvalId: string,
    decision: "allow" | "always" | "deny",
    expectedVersion: number,
    grantScope?: ApprovalGrantScope,
    options?: { fullAccess?: boolean },
  ): Response;
  recordGrantAudit(input: {
    action: ApprovalAuditAction;
    grantId: string;
    approvalId?: string;
    threadId?: string;
    tool: ApprovalOperationKind;
    matcher: "path" | "pattern";
    value: string;
    scopeKind: ApprovalGrantScope;
    actor: "user" | "system";
    detail?: string;
  }): void;
  scheduleAlarm(): Promise<void>;
  handleApprovalAck(message: Extract<DaemonToCloud, { type: "approval.ack" }>, daemonId: string): void;
  handleToolCall(message: Extract<DaemonToCloud, { type: "tool.call" }>, binding: { daemonId: string; connectionEpoch: number }): void;
  handleBotTaskTurnEnd(message: Extract<DaemonToCloud, { type: "turn.end" }>, binding?: { daemonId: string; connectionEpoch: number }): boolean;
  handleTurnEnd(message: Extract<DaemonToCloud, { type: "turn.end" }>, binding?: { daemonId: string; connectionEpoch: number }): void;
  handleVerifyResponse(message: Extract<DaemonToCloud, { type: "goal.verify.response" }>, socket: WebSocket): void;
  handleWorkspaceResponse(message: Extract<DaemonToCloud, { type: "goal.workspace.response" }>, socket: WebSocket): void;
  modelConfigWaits: Map<string, { resolve: (value: Extract<DaemonToCloud, { type: "model.config.response" }>) => void; timer: ReturnType<typeof setTimeout> }>;
  apiProfileTestWaits: Map<string, { resolve: (value: Extract<DaemonToCloud, { type: "api.profile.test.response" }>) => void; timer: ReturnType<typeof setTimeout> }>;
  apiProfileModelsWaits: Map<string, { daemonId: string; connectionEpoch: number; resolve: (value: Extract<DaemonToCloud, { type: "api.profile.models.response" }>) => void; timer: ReturnType<typeof setTimeout> }>;
  workspaceDiffWaits: Map<string, { resolve: (value: { cwd: string; isGitRepo: boolean; files: WorkspaceChangeFile[]; commits?: WorkspaceCommitSummary[]; error?: string }) => void; timer: ReturnType<typeof setTimeout> }>;
  workspaceDirectoryWaits: Map<string, WorkspaceDirectoryWait>;
  workspaceRevertWaits: Map<string, { resolve: (value: { ok: boolean; filePath: string; error?: string }) => void; timer: ReturnType<typeof setTimeout> }>;
  workspaceCommitWaits: Map<string, { resolve: (value: { ok: boolean; hash?: string; summary?: string; error?: string }) => void; timer: ReturnType<typeof setTimeout> }>;
  workspaceChecksWaits: Map<string, { resolve: (value: { cwd: string; ok: boolean; passed: boolean; results: WorkspaceCheckItemResult[]; error?: string }) => void; timer: ReturnType<typeof setTimeout> }>;
  externalSessionsWaits: Map<string, { resolve: (value: { sessions: ExternalSessionSummary[]; error?: string }) => void; timer: ReturnType<typeof setTimeout> }>;
  externalSessionReadWaits: Map<string, { resolve: (value: { ok: boolean; title?: string; source?: string; cwd?: string; messages?: Array<{ role: "user" | "assistant"; text: string; createdAt?: number }>; error?: string }) => void; timer: ReturnType<typeof setTimeout> }>;
  goalDraftWaits: Map<string, { resolve: (value: { ok: boolean; source: "llm" | "heuristic"; draft?: GoalDraftResponse; error?: string }) => void; timer: ReturnType<typeof setTimeout> }>;
  roomDecideWaits: Map<string, { resolve: (value: import("../../../packages/protocol/src/index.ts").RoomSmartDecision | null) => void; timer: ReturnType<typeof setTimeout> }>;
  browserSessions: Map<string, BrowserSessionState>;
  ecosystemDiscoverWaits: Map<string, { resolve: (value: { result: EcosystemDiscoveryResult; error?: string }) => void; timer: ReturnType<typeof setTimeout> }>;
  emailTestWaits: Map<string, { resolve: (value: { ok: boolean; message: string; error?: string }) => void; timer: ReturnType<typeof setTimeout> }>;
  autonomyWaits: import("./autonomy-waits.ts").AutonomyWaits;
  workerInstanceId(): string;
}

export interface WsEnvelope {
  ctx: WsDispatcherContext;
  socket: WebSocket;
  daemonId: string;
  connectionEpoch: number;
}
