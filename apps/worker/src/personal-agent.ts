import { deliverDocument } from "./document-delivery.ts";
import { DurableObject } from "cloudflare:workers";
import type {
  ArtifactRef,
  AttachmentInfo,
  BotInfo,
  BrowserSessionState,
  DaemonEmailInboundItem,
  DaemonEmailPollRule,
  DaemonToCloud,
  DiscoveredMcpServer,
  EcosystemDiscoveryResult,
  EngineInfo,
  ExternalSessionSummary,
  GoalDraftResponse,
  GoalInfo,
  GoalStepInfo,
  MemoryInfo,
  MessageInfo,
  RoomSmartDecision,
  ServerEvent,
  ThreadInfo,
  WorkspaceChangeFile,
  WorkspaceCheckItemResult,
  WorkspaceCommitSummary,
} from "../../../packages/protocol/src/index.ts";
import { parseConfiguredApiProfiles } from "./api-profile-mapping.ts";
import { listTeamChanges, recordTeamChange, undoTeamChange, type TeamChangeHost } from "./team-change-receipts.ts";
import { consumeMemberHoldBacklogForRoom, pinMessage, reactToMessage } from "./message-social.ts";
import {
  commitThreadChanges,
  draftThreadCommitMessage,
  getWorkspaceChecks,
  importExternalSession,
  importExternalSessionArchive,
  listExternalSessions,
  reviewThreadChanges,
  runPostTurnWorkspaceChecks,
  saveWorkspaceChecks,
  validateWorkspaceDirectory,
  type WorkspaceDirectoryWait,
  type WorkspaceExtrasHost,
} from "./workspace-extras.ts";
import {
  apiProfileById,
  createApiProfile,
  deleteApiProfile,
  listApiProfiles,
  listOnlineDaemonRows,
  readyDaemonsForProfile,
  updateApiProfile,
  type ApiProfileStoreHost,
} from "./api-profile-store.ts";
import { discoverApiProfileModels, testApiProfile, type ApiProfileProbeHost } from "./api-profile-probe.ts";
import {
  broadcastBriefToEnabledChannels,
  createChannel,
  deleteChannel,
  emailPollRules,
  handleChannelWebhook,
  handleDaemonEmailInbound,
  handleDaemonEmailSendResult,
  listChannels,
  testChannelBridge,
  updateChannel,
  type ChannelsHost,
} from "./channels-service.ts";
import {
  findMatchingGrants,
  listApprovalAudits,
  recordGrantAudit,
  revokeApprovalGrant,
  type ApprovalGrantHost,
} from "./approval-grants.ts";
import {
  answerApproval,
  cancelApprovalBestEffort,
  expirePendingApproval,
  handleApprovalAck,
  processApprovalDeadlines,
  recoverInterruptedApprovals,
  type ApprovalLifecycleHost,
} from "./approval-lifecycle.ts";
import {
  approvalById,
  listApprovalGrants,
  listApprovals,
  listPendingApprovals,
  type ApprovalQueryHost,
} from "./approval-queries.ts";
import {
  botTaskByChildTurn,
  botTasksForThread,
  cToolNamesForRow,
  cancelBotTask,
  cancelBotTasksForTarget,
  cancelBotTasksForThread,
  dispatchNextBotTask,
  handleBotTaskDaemonEvent,
  handleBotTaskTurnEnd,
  publishBotTask,
  recoverBotTasksOnColdStart,
  rejectToolCall,
  replyToolCall,
  sweepBotTasks,
  type BotTaskHost,
} from "./bot-task-runner.ts";
import {
  allBots,
  archiveBot,
  botById,
  botForThread,
  createBot,
  defaultBot,
  defaultBotId,
  deleteBot,
  updateBot,
  type BotStoreHost,
} from "./bots-store.ts";
import { attemptTurnBackupFailover } from "./backup-failover.ts";
import { prioritizeUserInThread } from "./autonomy-service.ts";
import { createAutonomyWaits } from "./autonomy-waits.ts";
import { dismissPendingQuestionsForTurn, type UserQuestionWaitEntry } from "./user-questions.ts";
import { handleCToolCall, type CToolHostContext } from "./c-tools-handler.ts";
import {
  anyOnlineDaemonSupports,
  connectDaemon,
  currentDaemonGeneration,
  daemonInfo,
  daemonRow,
  daemonStatus,
  daemonSupports,
  listAcpEngines,
  markDaemonOffline,
  normalizeCapabilityTags,
  primaryDaemonId,
  refreshAcpEngines,
  resolveDaemonForStep,
  sendToDaemon,
  socketAttachment,
  socketGeneration,
  socketsForDaemon,
  sweepDaemonHeartbeats,
  touchDaemon,
  type DaemonRegistryHost,
} from "./daemon-registry.ts";
import { asNumber, asString, jsonResponse, type Row } from "./do-utils.ts";
import { readImportedEcosystem } from "./ecosystem-store.ts";
import { readHandoffMessageSegment } from "./handoff-store.ts";
import { handleGoalTurnFinished, handleReviewGoal } from "./goal-engine.ts";
import {
  blockStepForArtifact,
  haltSiblings,
  handleWorkspaceResponse,
  markGoalBlocked,
  readArtifact,
} from "./goal-artifacts.ts";
import {
  buildGoalEngineContext,
  createGoal,
  dispatchGoal,
  handleGoalFailure,
  handleLateGoalTurnEndRisk,
  processDueGoals,
  resumeGoals,
} from "./goal-dispatch.ts";
import {
  cancelGoal,
  draftGoalWithAi,
  planDecision,
  replanGoal,
  retryGoal,
} from "./goal-planning.ts";
import {
  addStepInstruction,
  goalById,
  goalError,
  goalMetrics,
  goalStepById,
  listGoals,
  publishGoal,
  recordGoalEvent,
  setGoalTurnState,
  updateGoalFields,
} from "./goal-queries.ts";
import {
  backfillAttemptRiskEvidenceKeys,
  backfillLegacyAttemptRisks,
  collectTurnRiskEvidence,
  recordAttemptRisk,
} from "./goal-risks.ts";
import type { GoalHost } from "./goal-types.ts";
import { handleVerifyResponse } from "./goal-verification.ts";
import { dispatchHttpRequest, type HttpRouterContext } from "./http-router.ts";
import { searchThreadsInSql } from "./inbox-search.ts";
import type { Env } from "./index.ts";
import {
  createMemory,
  decideMemory,
  deleteMemory,
  supersedeMemory,
  updateMemory,
  upsertGoalMemory,
  type MemoryCommandHost,
} from "./memory-commands.ts";
import {
  expectedMemoryVersion,
  listMemories,
  memoriesForThread,
  memoryById,
  proposedMemories,
} from "./memory-queries.ts";
import {
  createRoom,
  createRoomTopic,
  deleteRoom,
  setRoomWorkspace,
  updateRoomSettings,
  updateRoomTopic,
  type RoomCommandHost,
} from "./room-commands.ts";
import {
  addRoomMember,
  changeRoomCoordinator,
  removeRoomMember,
  type RoomMemberHost,
} from "./room-members.ts";
import {
  isRoomMember,
  listRooms,
  roomById,
  roomError,
  roomMemberRows,
  type RoomQueryHost,
} from "./room-queries.ts";
import {
  createRoutine,
  folderWatchRules,
  replayWaitingDaemonRoutines,
  routineFromRow,
  routineRuns,
  routines,
  runAlarm,
  runRoutineNow,
  scheduleAlarm,
  syncFolderWatchers,
  triggerFolderRoutine,
  type RoutinesHost,
} from "./routines-service.ts";
import { migratePersonalAgentSchema } from "./schema.ts";
import {
  createThread,
  deleteThread,
  forkThread,
  resolveAttachments,
  revertThreadChange,
  serveAttachment,
  threadById,
  threadChanges,
  threadFromRow,
  uploadAttachment,
  type CreateThreadOptions,
  type ThreadStoreHost,
} from "./threads-store.ts";
import {
  buildRecoverySummaryForThread,
  scopeForThread,
  validateTurnExecutionTarget,
} from "./turn-context.ts";
import {
  continueRoomRounds,
  createTurn,
  dispatchNextQueuedTurn,
  dispatchUnblockedQueuedThreads,
  interruptThread,
  recoverOrphanedChatTurnsOnColdStart,
  resumeBlockedQueue,
  startTurn,
  steerThread,
} from "./turn-dispatch.ts";
import { handlePostThreadMessage } from "./turn-ingress.ts";
import {
  applyDaemonEvent,
  finishTurn,
  handleTurnEnd,
  reconcileOrphanedWork,
} from "./turn-lifecycle.ts";
import {
  draft,
  flushDraft,
  hasQueuedTurns,
  latestTurn,
  listMessages,
  listTraces,
  listTurns,
  messageFromRow,
  queueBlockedTurn,
  queuedTurns,
  recordTrace,
  saveMessage,
  traceForTurn,
  turnById,
  turnFromRow,
  turnMode,
} from "./turn-queries.ts";
import type { StartTurnOptions, StartTurnResult, TurnHost } from "./turn-types.ts";
import {
  availableModels,
  bootstrap,
  botModelForThread,
  createSavedPlan,
  defaultModelFallback,
  deleteSavedPlan,
  engine,
  engineUsage,
  inboxData,
  isSelectableModel,
  saveUserSettings,
  savedPlans,
  syncDefaultBotsToApiModel,
  updateSavedPlan,
  userSettings,
  type WorkspaceHost,
} from "./workspace-service.ts";
import { dispatchDaemonWebSocketMessage, type WsDispatcherContext } from "./ws-dispatcher.ts";
import {
  buildSnapshotExportResponse,
  createSseStreamResponse,
  handleSnapshotImportResponse,
  publishEventToSse,
  type SseClient,
} from "./personal-agent-transport.ts";

export class PersonalAgentDO extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private readonly sseClients = new Map<number, SseClient>();
  private readonly drafts = new Map<string, { message: MessageInfo; timer?: ReturnType<typeof setTimeout> }>();
  /** P3：等待 daemon 回执的受控工作区请求；超时会拒绝，不能无限占用调度。 */
  private readonly workspaceRequests = new Map<string, {
    resolve: (value: Extract<DaemonToCloud, { type: "goal.workspace.response" }>) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    generation: number;
    daemonId: string;
    expected: { action: string; goalId: string; stepId?: string; attempt: number };
  }>();
  /** P3：避免 alarm 重复发送同一写回请求；只按 stepId 去重，不缓存结果。 */
  private readonly writebackInFlight = new Set<string>();
  /** P1：首次选模型时的短生命周期档位探测等待。 */
  private readonly modelConfigWaits = new Map<string, {
    resolve: (value: Extract<DaemonToCloud, { type: "model.config.response" }>) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  /** 显式测试连接：按 requestId 等待 daemon 的脱敏结果。 */
  private readonly apiProfileTestWaits = new Map<string, {
    resolve: (value: Extract<DaemonToCloud, { type: "api.profile.test.response" }>) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private readonly apiProfileModelsWaits = new Map<string, {
    daemonId: string;
    connectionEpoch: number;
    resolve: (value: Extract<DaemonToCloud, { type: "api.profile.models.response" }>) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  /** P1：按 requestId 等待 daemon 的工作区 Git 行级 diff。 */
  private readonly workspaceDiffWaits = new Map<string, {
    resolve: (value: { cwd: string; isGitRepo: boolean; files: WorkspaceChangeFile[]; commits?: WorkspaceCommitSummary[]; error?: string }) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private readonly workspaceDirectoryWaits = new Map<string, WorkspaceDirectoryWait>();
  private readonly workspaceRevertWaits = new Map<string, { resolve: (value: { ok: boolean; filePath: string; error?: string }) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly workspaceCommitWaits = new Map<string, { resolve: (value: { ok: boolean; hash?: string; summary?: string; error?: string }) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly workspaceChecksWaits = new Map<string, { resolve: (value: { cwd: string; ok: boolean; passed: boolean; results: WorkspaceCheckItemResult[]; error?: string }) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly externalSessionsWaits = new Map<string, { resolve: (value: { sessions: ExternalSessionSummary[]; error?: string }) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly externalSessionReadWaits = new Map<string, { resolve: (value: { ok: boolean; title?: string; source?: string; cwd?: string; messages?: Array<{ role: "user" | "assistant"; text: string; createdAt?: number }>; error?: string }) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly turnCompletionWaits = new Map<string, (summary: { status: string; text: string; error?: string }) => void>();
  private readonly questionWaits = new Map<string, UserQuestionWaitEntry>();
  private readonly goalDraftWaits = new Map<string, {
    resolve: (value: { ok: boolean; source: "llm" | "heuristic"; draft?: GoalDraftResponse; error?: string }) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private readonly roomDecideWaits = new Map<string, {
    resolve: (value: RoomSmartDecision | null) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private readonly browserSessions = new Map<string, BrowserSessionState>();
  /** P2：按 requestId 等待 daemon 的本机 Claude / Codex / Cursor 只读扫描结果。 */
  private readonly ecosystemDiscoverWaits = new Map<string, {
    resolve: (value: { result: EcosystemDiscoveryResult; error?: string }) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private readonly emailTestWaits = new Map<string, {
    resolve: (value: { ok: boolean; message: string; error?: string }) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private nextSseClient = 1;
  private cursor = 0;
  private autoPlannerTestEnabled = false;
  private inTransaction = false;
  private readonly dispatchingThreads = new Set<string>();
  /** C3：同一父线程的子任务派发串行化；任务本身仍在 SQLite 排队。 */
  private readonly dispatchingBotThreads = new Set<string>();
  /** C3：子轮文本先内存缓冲，只在终态 CAS 时落库；Worker 重启后按未知结果收敛。 */
  private readonly botTaskBuffers = new Map<string, string>();
  private readonly autonomyWaits = createAutonomyWaits();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.migrate();
    // 进程重启后没有存活 Socket：持久化的 online 状态一律失效，等 hello/心跳重新登记。
    if (this.ctx.getWebSockets("daemon").length === 0) {
      this.sql.exec("UPDATE daemons SET status = 'offline', configured_api_profiles_json = NULL, updated_at = ? WHERE status <> 'offline' OR configured_api_profiles_json IS NOT NULL", Date.now());
    }
    this.cursor = asNumber(this.metaGet("cursor"), 0);
    // 数据库迁移只改状态；恢复必须同时结束关联 turn，否则同代次连接保留时会永久挂住。
    this.recoverInterruptedApprovals();
    if (this.ctx.getWebSockets("daemon").length === 0) {
      recoverOrphanedChatTurnsOnColdStart(this.turnHost());
      this.recoverBotTasksOnColdStart();
    }
    void scheduleAlarm(this.routinesHost()).catch(() => {});
  }

  /**
   * 仅供隔离测试 bundle 显式打开模拟自动规划路径。
   * 产品 API、环境变量和界面都不暴露此入口；默认实例始终关闭自动规划。
   */
  enableAutoPlannerForTest(): void {
    this.autoPlannerTestEnabled = true;
  }

  private runTx<T>(fn: () => T): T {
    if (this.inTransaction) return fn();
    this.inTransaction = true;
    try {
      return this.ctx.storage.transactionSync(fn);
    } finally {
      this.inTransaction = false;
    }
  }

  private async parseJsonBody(request: Request): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
    try {
      return { ok: true, value: await request.json() };
    } catch {
      return { ok: false, response: goalError(400, "INVALID_JSON", "请求体不是有效的 JSON") };
    }
  }

  private migrate(): void {
    migratePersonalAgentSchema({
      sql: this.sql,
      addColumn: (table, column, definition) => this.addColumn(table, column, definition),
      query: (text, ...values) => this.query(text, ...values),
      one: (text, ...values) => this.one(text, ...values),
      metaGet: (key) => this.metaGet(key),
      metaSet: (key, value) => this.metaSet(key, value),
      defaultBotId: () => defaultBotId(this.botStoreHost()),
    });
    backfillLegacyAttemptRisks(this.goalHost());
    backfillAttemptRiskEvidenceKeys(this.goalHost());
  }

  private addColumn(table: string, column: string, definition: string): void {
    const columns = this.sql.exec(`PRAGMA table_info(${table})`).toArray() as unknown as Row[];
    if (!columns.some((item) => asString(item.name) === column)) {
      this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  private query<T extends Row>(text: string, ...values: unknown[]): T[] {
    return this.sql.exec(text, ...(values as SqlStorageValue[])).toArray() as unknown as T[];
  }

  private one<T extends Row>(text: string, ...values: unknown[]): T | undefined {
    return this.query<T>(text, ...values)[0];
  }

  private metaGet(key: string): unknown {
    const row = this.one<Row>("SELECT value FROM meta WHERE key = ?", key);
    if (!row) return undefined;
    try {
      return JSON.parse(asString(row.value));
    } catch {
      return undefined;
    }
  }

  private metaSet(key: string, value: unknown): void {
    this.sql.exec(
      "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      JSON.stringify(value),
    );
  }

  private workerInstanceId(): string {
    const stored = this.metaGet("worker_instance_id");
    if (typeof stored === "string" && stored.length > 0) return stored;
    const id = crypto.randomUUID();
    this.metaSet("worker_instance_id", id);
    return id;
  }

  private publish(kind: ServerEvent["kind"], payload: Record<string, unknown>, persist = true): void {
    publishEventToSse({
      sql: this.sql,
      metaSet: (k, v) => this.metaSet(k, v),
      sseClients: this.sseClients,
      getCursor: () => this.cursor,
      setCursor: (next) => { this.cursor = next; },
      kind,
      payload,
      persist,
    });
  }

  private sseResponse(request: Request): Response {
    return createSseStreamResponse({
      request,
      sseClients: this.sseClients,
      allocateClientId: () => this.nextSseClient++,
      getCursor: () => this.cursor,
      one: (q, ...b) => this.one(q, ...b),
      query: (q, ...b) => this.query(q, ...b),
      flushAllDrafts: () => { for (const [id] of this.drafts) flushDraft(this.turnHost(), id); },
      buildBootstrap: (tid, paged) => bootstrap(this.workspaceHost(), tid, paged),
    });
  }

  private snapshotHost() {
    return {
      sql: this.sql,
      one: <T extends Row>(q: string, ...b: unknown[]) => this.one<T>(q, ...b),
      query: <T extends Row>(q: string, ...b: unknown[]) => this.query<T>(q, ...b),
      runTx: <T>(fn: () => T) => this.runTx(fn),
      workerInstanceId: () => this.workerInstanceId(),
    };
  }

  private exportSnapshotResponse(): Response {
    return buildSnapshotExportResponse(this.snapshotHost());
  }

  private importSnapshotResponse(request: Request): Promise<Response> {
    return handleSnapshotImportResponse(this.snapshotHost(), request);
  }

  // --- Test-subclass compatibility & core domain facades ---

  private thread(id: string): ThreadInfo | undefined {
    return threadById(this.threadStoreHost(), id);
  }

  private createThread(botId?: string, options: CreateThreadOptions = {}): ThreadInfo | undefined {
    return createThread(this.threadStoreHost(), botId, options);
  }

  private createTurn(threadId: string, text: string, options: StartTurnOptions = {}): StartTurnResult {
    return createTurn(this.turnHost(), threadId, text, options);
  }

  private saveMessage(message: MessageInfo): void {
    saveMessage(this.turnHost(), message);
  }

  private buildRecoverySummaryForThread(
    threadId: string,
    turnId: string,
    cutoffCreatedAt: number,
    sourceMessageId?: string,
  ): string {
    return buildRecoverySummaryForThread(this.turnHost(), threadId, turnId, cutoffCreatedAt, sourceMessageId);
  }

  private validateTurnExecutionTarget(
    thread: ThreadInfo,
    bot: BotInfo,
    model: string,
    options: {
      daemonId?: string;
      connectionEpoch?: number;
      mode?: import("../../../packages/protocol/src/index.ts").TurnMode;
      goalId?: string;
      attachments?: AttachmentInfo[];
      displayText: string;
      memoryQuery?: string;
    },
  ) {
    return validateTurnExecutionTarget(this.turnHost(), thread, bot, model, options);
  }

  private engine(): EngineInfo {
    return engine(this.workspaceHost());
  }

  private daemonRow(daemonId: string): Row | undefined {
    return daemonRow(this.daemonRegistryHost(), daemonId);
  }

  private primaryDaemonId(): string | undefined {
    return primaryDaemonId(this.daemonRegistryHost());
  }

  private sweepDaemonHeartbeats(now = Date.now()): void {
    sweepDaemonHeartbeats(this.daemonRegistryHost(), now);
  }

  private goal(id: string): GoalInfo | undefined {
    return goalById(this.goalHost(), id);
  }

  private goalStep(id: string): GoalStepInfo | undefined {
    return goalStepById(this.goalHost(), id);
  }

  private readArtifact(ref: ArtifactRef) {
    return readArtifact(this.goalHost(), ref);
  }

  private blockStepForArtifact(goal: GoalInfo, step: GoalStepInfo, code: string, reason: string): void {
    blockStepForArtifact(this.goalHost(), goal, step, code, reason);
  }

  private memoriesForThread(threadId: string, executingBotId?: string): MemoryInfo[] {
    return memoriesForThread(this.memoryHost(), threadId, executingBotId);
  }

  private recoverInterruptedApprovals(): void {
    recoverInterruptedApprovals(this.approvalLifecycleHost());
  }

  private recoverBotTasksOnColdStart(): void {
    recoverBotTasksOnColdStart(this.botTaskHost());
  }

  // --- Domain host factories ---

  private botStoreHost(): BotStoreHost {
    return {
      sql: this.sql,
      query: this.query.bind(this),
      one: this.one.bind(this),
      metaGet: this.metaGet.bind(this),
      publish: this.publish.bind(this),
      thread: this.thread.bind(this),
      room: (id) => roomById(this.roomHost(), id),
      engine: this.engine.bind(this),
      isSelectableModel: (m, a) => isSelectableModel(this.workspaceHost(), m, a),
      cancelBotTasksForTarget: (rId, bId, code) => cancelBotTasksForTarget(this.botTaskHost(), rId, bId, code),
    };
  }

  private threadStoreHost(): ThreadStoreHost {
    return {
      sql: this.sql,
      query: this.query.bind(this),
      one: this.one.bind(this),
      transactionSync: <T>(fn: () => T) => this.ctx.storage.transactionSync(fn),
      publish: this.publish.bind(this),
      sendToDaemon: (m, t) => sendToDaemon(this.daemonRegistryHost(), m, t),
      defaultBot: () => defaultBot(this.botStoreHost()),
      botById: (id) => botById(this.botStoreHost(), id),
      botModelForThread: (bId) => botModelForThread(this.workspaceHost(), bId),
      defaultModelFallback: () => defaultModelFallback(this.workspaceHost()),
      turn: (id) => turnById(this.turnHost(), id),
      primaryDaemonId: this.primaryDaemonId.bind(this),
      onlineDaemonRows: () => listOnlineDaemonRows(this.apiProfileHost()),
      cancelBotTasksForThread: (tId) => cancelBotTasksForThread(this.botTaskHost(), tId),
      startTurn: (tId, text, opts) => startTurn(this.turnHost(), tId, text, opts),
      workspaceDiffWaits: this.workspaceDiffWaits,
      workspaceRevertWaits: this.workspaceRevertWaits,
    };
  }

  private daemonRegistryHost(): DaemonRegistryHost {
    return {
      ctx: this.ctx,
      env: this.env,
      sql: this.sql,
      query: this.query.bind(this),
      one: this.one.bind(this),
      runTx: this.runTx.bind(this),
      metaGet: this.metaGet.bind(this),
      publish: this.publish.bind(this),
      onlineDaemonRows: () => listOnlineDaemonRows(this.apiProfileHost()),
      parseConfiguredApiProfiles,
      publishBotTask: (tId) => publishBotTask(this.botTaskHost(), tId),
      goal: this.goal.bind(this),
      goalStep: this.goalStep.bind(this),
      collectTurnRiskEvidence: (tId, opts) => collectTurnRiskEvidence(this.goalHost(), tId, opts),
      recordAttemptRisk: (gId, sId, att, tId, reasons, opts) => recordAttemptRisk(this.goalHost(), gId, sId, att, tId, reasons, opts),
      updateGoalFields: (gId, fields) => updateGoalFields(this.goalHost(), gId, fields),
      recordGoalEvent: (gId, sId, kind, payload) => recordGoalEvent(this.goalHost(), gId, sId, kind, payload),
      publishGoal: (gId) => publishGoal(this.goalHost(), gId),
      turn: (id) => turnById(this.turnHost(), id),
      finishTurn: (tId, st, err, sid, opts, dn) => finishTurn(this.turnHost(), tId, st, err, sid, opts, dn),
    };
  }

  private workspaceHost(): WorkspaceHost {
    return {
      env: this.env,
      sql: this.sql,
      query: this.query.bind(this),
      one: this.one.bind(this),
      metaGet: this.metaGet.bind(this),
      metaSet: this.metaSet.bind(this),
      publish: this.publish.bind(this),
      workerInstanceId: this.workerInstanceId.bind(this),
      allApiProfiles: () => listApiProfiles(this.apiProfileHost()),
      apiProfile: (id) => apiProfileById(this.apiProfileHost(), id),
      onlineDaemonRows: () => listOnlineDaemonRows(this.apiProfileHost()),
      readyDaemonsForProfile: (pId, fp) => readyDaemonsForProfile(this.apiProfileHost(), pId, fp),
      listAcpEngines: () => listAcpEngines(this.daemonRegistryHost()),
      daemonSupports: (cap, dId) => daemonSupports(this.daemonRegistryHost(), cap, dId),
      anyOnlineDaemonSupports: (cap) => anyOnlineDaemonSupports(this.daemonRegistryHost(), cap),
      daemonStatus: () => daemonStatus(this.daemonRegistryHost()),
      allBots: () => allBots(this.botStoreHost()),
      botById: (id) => botById(this.botStoreHost(), id),
      defaultBot: () => defaultBot(this.botStoreHost()),
      defaultBotId: () => defaultBotId(this.botStoreHost()),
      botForThread: (t) => botForThread(this.botStoreHost(), t),
      rooms: () => listRooms(this.roomHost()),
      room: (id) => roomById(this.roomHost(), id),
      threadFromRow: (row) => threadFromRow(this.threadStoreHost(), row),
      thread: this.thread.bind(this),
      messages: (tId) => listMessages(this.turnHost(), tId),
      approvals: (tId) => listApprovals(this.approvalHost(), tId),
      allPendingApprovals: (limit) => listPendingApprovals(this.approvalHost(), limit),
      approvalGrants: (bId, rId) => listApprovalGrants(this.approvalHost(), bId, rId),
      answerApproval: (id, d, v, g, o) => answerApproval(this.approvalLifecycleHost(), id, d, v, g, o),
      recordTrace: (tId, k, kind, p, allow) => recordTrace(this.turnHost(), tId, k, kind, p, allow),
      turn: (id) => turnById(this.turnHost(), id),
      latestTurn: (tId) => latestTurn(this.turnHost(), tId),
      turns: (tId) => listTurns(this.turnHost(), tId),
      queuedTurns: (tId) => queuedTurns(this.turnHost(), tId),
      queueBlockedTurn: (tId) => queueBlockedTurn(this.turnHost(), tId),
      routines: () => routines(this.routinesHost()),
      goals: (tId) => listGoals(this.goalHost(), tId),
      memoriesForThread: this.memoriesForThread.bind(this),
      memories: (bId, limit) => listMemories(this.memoryHost(), bId, limit),
      proposedMemories: (bId, limit) => proposedMemories(this.memoryHost(), bId, limit),
      traces: (tId) => listTraces(this.turnHost(), tId),
    };
  }

  private routinesHost(): RoutinesHost {
    return {
      ctx: this.ctx,
      env: this.env,
      sql: this.sql,
      query: this.query.bind(this),
      one: this.one.bind(this),
      runTx: this.runTx.bind(this),
      metaGet: this.metaGet.bind(this),
      metaSet: this.metaSet.bind(this),
      publish: this.publish.bind(this),
      engine: this.engine.bind(this),
      daemonStatus: () => daemonStatus(this.daemonRegistryHost()),
      thread: this.thread.bind(this),
      createThread: () => this.createThread(),
      startTurn: (tId, text, opts) => startTurn(this.turnHost(), tId, text, opts),
      sendToDaemon: (m) => sendToDaemon(this.daemonRegistryHost(), m),
      sweepDaemonHeartbeats: () => this.sweepDaemonHeartbeats(),
      sweepBotTasks: () => sweepBotTasks(this.botTaskHost()),
      processDueGoals: () => processDueGoals(this.goalHost()),
      dispatchDelayedTurns: () => dispatchUnblockedQueuedThreads(this.turnHost()),
      broadcastBrief: (text) => broadcastBriefToEnabledChannels(this.channelsHost(), text),
      autonomyHost: () => ({ sql: this.sql, query: this.query.bind(this), one: this.one.bind(this), publish: this.publish.bind(this), thread: this.thread.bind(this), hasQueuedTurns: (id) => hasQueuedTurns(this.turnHost(), id), daemonStatus: () => daemonStatus(this.daemonRegistryHost()), primaryDaemonId: this.primaryDaemonId.bind(this), sendToDaemon: (m, t) => sendToDaemon(this.daemonRegistryHost(), m, t), startTurn: (tId, txt, o) => startTurn(this.turnHost(), tId, txt, o), finishTurn: (tId, st, err, sid, o, dn) => finishTurn(this.turnHost(), tId, st, err, sid, o, dn), dispatchNextQueuedTurn: (tId) => dispatchNextQueuedTurn(this.turnHost(), tId), scheduleAlarm: () => scheduleAlarm(this.routinesHost()), autonomyWaits: this.autonomyWaits }),
    };
  }

  private roomHost(): RoomQueryHost {
    return {
      query: this.query.bind(this),
      one: this.one.bind(this),
      botById: (id) => botById(this.botStoreHost(), id),
    };
  }

  private roomCommandHost(): RoomCommandHost {
    return {
      ...this.roomHost(),
      sql: this.sql,
      runTx: this.runTx.bind(this),
      publish: this.publish.bind(this),
      allBots: () => allBots(this.botStoreHost()),
      isSelectableModel: (m, a) => isSelectableModel(this.workspaceHost(), m, a),
      engine: this.engine.bind(this),
      syncDefaultBotsToApiModel: () => { syncDefaultBotsToApiModel(this.workspaceHost()); },
      thread: this.thread.bind(this),
      hasQueuedTurns: (tId) => hasQueuedTurns(this.turnHost(), tId),
      createThread: this.createThread.bind(this),
      saveMessage: this.saveMessage.bind(this),
      onMemberUnmuted: (rm, bId) => {
        const bot = botById(this.botStoreHost(), bId);
        if (bot) {
          const tHost = this.turnHost();
          consumeMemberHoldBacklogForRoom(
            { ...tHost, startTurn: (tId, txt, o) => startTurn(tHost, tId, txt, o) },
            rm.threadId,
            rm,
            bot,
            { postNotice: true },
          );
        }
      },
      finishTurn: (tId, st, err, sid, opts, dn) => finishTurn(this.turnHost(), tId, st, err, sid, opts, dn),
    };
  }

  private roomMemberHost(): RoomMemberHost {
    return {
      ...this.roomHost(),
      sql: this.sql,
      transactionSync: <T>(fn: () => T) => this.ctx.storage.transactionSync(fn),
      publish: this.publish.bind(this),
      thread: this.thread.bind(this),
      goal: this.goal.bind(this),
      availableModels: () => availableModels(this.workspaceHost()),
      sendToDaemon: (m, t) => sendToDaemon(this.daemonRegistryHost(), m, t),
      finishTurn: (tId, st, err, sid, opts, dn) => finishTurn(this.turnHost(), tId, st, err, sid, opts, dn),
      cancelBotTasksForTarget: (rId, bId, code) => cancelBotTasksForTarget(this.botTaskHost(), rId, bId, code),
      markGoalBlocked: (g, s, r, a) => markGoalBlocked(this.goalHost(), g, s, r, a),
      recordGoalEvent: (gId, sId, k, p) => recordGoalEvent(this.goalHost(), gId, sId, k, p),
    };
  }

  private approvalHost(): ApprovalQueryHost {
    return { query: this.query.bind(this), one: this.one.bind(this) };
  }

  private grantHost(): ApprovalGrantHost {
    return {
      query: this.query.bind(this),
      one: this.one.bind(this),
      sql: this.sql,
      thread: this.thread.bind(this),
      runTx: this.runTx.bind(this),
      publish: this.publish.bind(this),
    };
  }

  private approvalLifecycleHost(): ApprovalLifecycleHost {
    return {
      ...this.grantHost(),
      turn: (id) => turnById(this.turnHost(), id),
      goalStep: this.goalStep.bind(this),
      isRoomMember: (rId, bId) => isRoomMember(this.roomHost(), rId, bId),
      primaryDaemonId: this.primaryDaemonId.bind(this),
      daemonRow: this.daemonRow.bind(this),
      metaGet: this.metaGet.bind(this),
      socketsForDaemon: (dId) => socketsForDaemon(this.daemonRegistryHost(), dId),
      socketGeneration,
      daemonSupports: (cap, dId) => daemonSupports(this.daemonRegistryHost(), cap, dId),
      sendToDaemon: (m, t) => sendToDaemon(this.daemonRegistryHost(), m, t),
      recordTrace: (tId, k, kind, p, allow) => recordTrace(this.turnHost(), tId, k, kind, p, allow),
      finishTurn: (tId, st, err, sid, opts, dn) => finishTurn(this.turnHost(), tId, st, err, sid, opts, dn),
      setGoalTurnState: (tId, gs, ss, r) => setGoalTurnState(this.goalHost(), tId, gs, ss, r),
      scheduleAlarm: () => scheduleAlarm(this.routinesHost()),
    };
  }

  private apiProfileHost(): ApiProfileStoreHost {
    return {
      sql: this.sql,
      query: this.query.bind(this),
      one: this.one.bind(this),
      publish: this.publish.bind(this),
      sendToDaemon: (m, t) => sendToDaemon(this.daemonRegistryHost(), m, t),
      workerInstanceId: this.workerInstanceId.bind(this),
      engine: this.engine.bind(this),
      syncDefaultBotsToApiModel: () => { syncDefaultBotsToApiModel(this.workspaceHost()); },
    };
  }

  private apiProfileProbeHost(): ApiProfileProbeHost {
    return {
      ...this.apiProfileHost(),
      sendToDaemon: (m, t) => sendToDaemon(this.daemonRegistryHost(), m, t),
      primaryDaemonId: this.primaryDaemonId.bind(this),
      apiProfileTestWaits: this.apiProfileTestWaits,
      apiProfileModelsWaits: this.apiProfileModelsWaits,
    };
  }

  private sendToPrimaryDaemon(message: import("../../../packages/protocol/src/index.ts").CloudToDaemon): boolean {
    const online = listOnlineDaemonRows(this.apiProfileHost());
    const daemon = online.find((row) => asString(row.daemon_id) === this.primaryDaemonId()) ?? online[0];
    const daemonId = daemon ? asString(daemon.daemon_id) : "";
    const connectionEpoch = daemon ? asNumber(daemon.connection_epoch) : 0;
    if (!daemonId || !connectionEpoch) return false;
    return sendToDaemon(this.daemonRegistryHost(), message, { daemonId, connectionEpoch });
  }

  private channelsHost(): ChannelsHost {
    return {
      sql: this.sql,
      one: this.one.bind(this),
      query: this.query.bind(this),
      runTx: this.runTx.bind(this),
      publish: this.publish.bind(this),
      thread: this.thread.bind(this),
      room: (id) => roomById(this.roomHost(), id),
      dispatchMessage: (threadId, body) => handlePostThreadMessage(this.turnHost(), threadId, body),
      syncEmailRules: (rules) => {
        this.sendToPrimaryDaemon({ type: "email.sync", rules });
      },
      testEmailConnection: async (config) => {
        const requestId = crypto.randomUUID();
        const sent = this.sendToPrimaryDaemon({ type: "email.test.request", requestId, config });
        if (!sent) return { ok: false, message: "本地执行机离线，无法检测邮箱连接", error: "本地执行机离线，无法检测邮箱连接" };
        return new Promise((resolve) => {
          const timer = setTimeout(() => {
            this.emailTestWaits.delete(requestId);
            resolve({ ok: false, message: "邮箱连接检测超时（10 秒）", error: "邮箱连接检测超时（10 秒）" });
          }, 10_000);
          this.emailTestWaits.set(requestId, { resolve, timer });
        });
      },
      sendEmailReply: (payload) => this.sendToPrimaryDaemon({ type: "email.send.request", ...payload }),
    };
  }

  private memoryHost(): MemoryCommandHost {
    return {
      sql: this.sql,
      query: this.query.bind(this),
      one: this.one.bind(this),
      thread: this.thread.bind(this),
      botById: (id) => botById(this.botStoreHost(), id),
      isRoomMember: (rId, bId) => isRoomMember(this.roomHost(), rId, bId),
      room: (id) => roomById(this.roomHost(), id),
      defaultBotId: () => defaultBotId(this.botStoreHost()),
      runTx: this.runTx.bind(this),
      publish: this.publish.bind(this),
    };
  }

  private async requestRoomDecision(prompt: string, modelHint?: string): Promise<RoomSmartDecision | null> {
    const online = listOnlineDaemonRows(this.apiProfileHost());
    const daemon = online.find((row) => asString(row.daemon_id) === this.primaryDaemonId()) ?? online[0];
    const daemonId = daemon ? asString(daemon.daemon_id) : "";
    const connectionEpoch = daemon ? asNumber(daemon.connection_epoch) : 0;
    if (!daemonId || !connectionEpoch) return null;
    const requestId = crypto.randomUUID();
    const sent = sendToDaemon(
      this.daemonRegistryHost(),
      { type: "room.decide.request", requestId, prompt, ...(modelHint ? { model: modelHint } : {}) },
      { daemonId, connectionEpoch },
    );
    if (!sent) return null;
    const reply = await new Promise<RoomSmartDecision | null>((resolve) => {
      const timer = setTimeout(() => {
        this.roomDecideWaits.delete(requestId);
        resolve(null);
      }, 5_000);
      this.roomDecideWaits.set(requestId, { resolve, timer });
    });
    this.roomDecideWaits.delete(requestId);
    return reply;
  }

  private turnHost(): TurnHost {
    return {
      sql: this.sql,
      query: this.query.bind(this),
      one: this.one.bind(this),
      runTx: this.runTx.bind(this),
      publish: this.publish.bind(this),
      sendToDaemon: (m, t) => sendToDaemon(this.daemonRegistryHost(), m, t),
      scheduleAlarm: () => scheduleAlarm(this.routinesHost()),
      drafts: this.drafts,
      dispatchingThreads: this.dispatchingThreads,
      thread: this.thread.bind(this),
      allBots: () => allBots(this.botStoreHost()),
      botById: (id) => botById(this.botStoreHost(), id),
      botForThread: (t) => botForThread(this.botStoreHost(), t),
      room: (id) => roomById(this.roomHost(), id),
      roomMemberRows: (rId) => roomMemberRows(this.roomHost(), rId),
      isRoomMember: (rId, bId) => isRoomMember(this.roomHost(), rId, bId),
      memoriesForThread: this.memoriesForThread.bind(this),
      expectedMemoryVersion: (scope, scopeId) => expectedMemoryVersion(this.memoryHost(), scope, scopeId),
      requestRoomDecision: (p, m) => this.requestRoomDecision(p, m),
      userSettings: () => userSettings(this.workspaceHost()),
      importedMcpServers: () => readImportedEcosystem((key) => this.metaGet(key)).mcpServers,
      sendEmailReply: (payload) => this.sendToPrimaryDaemon({ type: "email.send.request", ...payload }),
      engine: this.engine.bind(this),
      availableModels: () => availableModels(this.workspaceHost()),
      listAcpEngines: () => listAcpEngines(this.daemonRegistryHost()),
      apiProfile: (id) => apiProfileById(this.apiProfileHost(), id),
      readyDaemonsForProfile: (pId, fp) => readyDaemonsForProfile(this.apiProfileHost(), pId, fp),
      daemonStatus: () => daemonStatus(this.daemonRegistryHost()),
      primaryDaemonId: this.primaryDaemonId.bind(this),
      daemonRow: this.daemonRow.bind(this),
      daemonInfo: (dId) => daemonInfo(this.daemonRegistryHost(), dId),
      daemonSupports: (cap, dId) => daemonSupports(this.daemonRegistryHost(), cap, dId),
      resolveAttachments: (v) => resolveAttachments(this.threadStoreHost(), v),
      approvalById: (id) => approvalById(this.approvalHost(), id),
      cancelApprovalBestEffort: (a, r) => cancelApprovalBestEffort(this.approvalLifecycleHost(), a, r),
      routineFromRow,
      goal: this.goal.bind(this),
      goalStep: this.goalStep.bind(this),
      updateGoalFields: (gId, fields) => updateGoalFields(this.goalHost(), gId, fields),
      recordGoalEvent: (gId, sId, k, p) => recordGoalEvent(this.goalHost(), gId, sId, k, p),
      publishGoal: (gId) => publishGoal(this.goalHost(), gId),
      haltSiblings: (g, r, keep) => haltSiblings(this.goalHost(), g, r, keep),
      recordAttemptRisk: (gId, sId, att, tId, reasons, opts) => recordAttemptRisk(this.goalHost(), gId, sId, att, tId, reasons, opts),
      handleLateGoalTurnEndRisk: (g, t, m) => handleLateGoalTurnEndRisk(this.goalHost(), g, t, m),
      onGoalTurnFinished: (tId, st, err, opts) => handleGoalTurnFinished(buildGoalEngineContext(this.goalHost()), tId, st, err, opts),
      onTurnCompletedExtras: (tId, st, text, err) => {
        dismissPendingQuestionsForTurn({ sql: this.sql, one: this.one.bind(this), query: this.query.bind(this), publish: this.publish.bind(this), questionWaits: this.questionWaits }, tId);
        const waiter = this.turnCompletionWaits.get(tId);
        if (waiter) {
          this.turnCompletionWaits.delete(tId);
          waiter({ status: st, text, ...(err ? { error: err } : {}) });
        }
        if (st === "completed") void runPostTurnWorkspaceChecks(this.workspaceExtrasHost(), tId).catch(() => {});
        if (st === "failed") {
          attemptTurnBackupFailover({
            sql: this.sql,
            one: (q, ...b) => this.one(q, ...b),
            botById: (id) => botById(this.botStoreHost(), id),
            userSettings: () => userSettings(this.workspaceHost()),
            availableModels: () => availableModels(this.workspaceHost()),
            startTurn: (thId, txt, opts) => startTurn(this.turnHost(), thId, txt, opts),
          }, tId, err);
        }
      },
      botTaskByChildTurn: (tId) => botTaskByChildTurn(this.botTaskHost(), tId),
      publishBotTask: (tId) => publishBotTask(this.botTaskHost(), tId),
      dispatchNextBotTask: (pId) => dispatchNextBotTask(this.botTaskHost(), pId),
      dispatchNextQueuedTurn: (tId, opts) => dispatchNextQueuedTurn(this.turnHost(), tId, opts),
      dispatchUnblockedQueuedThreads: () => dispatchUnblockedQueuedThreads(this.turnHost()),
      startTurn: (tId, txt, opts) => startTurn(this.turnHost(), tId, txt, opts),
      autonomyWaits: this.autonomyWaits,
      metaGet: this.metaGet.bind(this),
      metaSet: this.metaSet.bind(this),
      validateTurnExecutionTarget: this.validateTurnExecutionTarget.bind(this),
    };
  }

  private goalHost(): GoalHost {
    return {
      sql: this.sql,
      query: this.query.bind(this),
      one: this.one.bind(this),
      runTx: this.runTx.bind(this),
      transactionSync: <T>(fn: () => T) => this.ctx.storage.transactionSync(fn),
      metaGet: this.metaGet.bind(this),
      metaSet: this.metaSet.bind(this),
      publish: this.publish.bind(this),
      sendToDaemon: (m, t) => sendToDaemon(this.daemonRegistryHost(), m, t),
      scheduleAlarm: () => scheduleAlarm(this.routinesHost()),
      autoPlannerTestEnabled: () => this.autoPlannerTestEnabled,
      draft: (id) => draft(this.turnHost(), id),
      messageFromRow,
      thread: this.thread.bind(this),
      turn: (id) => turnById(this.turnHost(), id),
      hasQueuedTurns: (tId) => hasQueuedTurns(this.turnHost(), tId),
      botById: (id) => botById(this.botStoreHost(), id),
      botForThread: (t) => botForThread(this.botStoreHost(), t),
      room: (id) => roomById(this.roomHost(), id),
      isRoomMember: (rId, bId) => isRoomMember(this.roomHost(), rId, bId),
      scopeForThread: (t) => scopeForThread(this.turnHost(), t),
      memoriesForThread: this.memoriesForThread.bind(this),
      upsertGoalMemory: (g) => upsertGoalMemory(this.memoryHost(), g),
      availableModels: () => availableModels(this.workspaceHost()),
      listAcpEngines: () => listAcpEngines(this.daemonRegistryHost()),
      engine: this.engine.bind(this),
      daemonStatus: () => daemonStatus(this.daemonRegistryHost()),
      primaryDaemonId: this.primaryDaemonId.bind(this),
      currentDaemonGeneration: () => currentDaemonGeneration(this.daemonRegistryHost()),
      daemonRow: this.daemonRow.bind(this),
      daemonInfo: (dId) => daemonInfo(this.daemonRegistryHost(), dId),
      daemonSupports: (cap, dId) => daemonSupports(this.daemonRegistryHost(), cap, dId),
      onlineDaemonRows: () => listOnlineDaemonRows(this.apiProfileHost()),
      socketAttachment,
      resolveDaemonForStep: (req) => resolveDaemonForStep(this.daemonRegistryHost(), req),
      createThread: this.createThread.bind(this),
      createTurn: this.createTurn.bind(this),
      finishTurn: (tId, st, err, sid, opts, dn) => finishTurn(this.turnHost(), tId, st, err, sid, opts, dn),
      processApprovalDeadlines: (now) => processApprovalDeadlines(this.approvalLifecycleHost(), now),
      workspaceRequests: this.workspaceRequests,
      writebackInFlight: this.writebackInFlight,
      goalDraftWaits: this.goalDraftWaits,
      dispatchGoal: (gId) => dispatchGoal(this.goalHost(), gId),
      handleGoalFailure: (g, s, fc, err, h) => handleGoalFailure(this.goalHost(), g, s, fc, err, h),
    };
  }

  private botTaskHost(): BotTaskHost {
    return {
      sql: this.sql,
      query: this.query.bind(this),
      one: this.one.bind(this),
      runTx: this.runTx.bind(this),
      publish: this.publish.bind(this),
      sendToDaemon: (m, t) => sendToDaemon(this.daemonRegistryHost(), m, t),
      recordTrace: (tId, k, kind, p, allow) => recordTrace(this.turnHost(), tId, k, kind, p, allow),
      scheduleAlarm: () => scheduleAlarm(this.routinesHost()),
      botById: (id) => botById(this.botStoreHost(), id),
      thread: this.thread.bind(this),
      room: (id) => roomById(this.roomHost(), id),
      isRoomMember: (rId, bId) => isRoomMember(this.roomHost(), rId, bId),
      engine: this.engine.bind(this),
      daemonStatus: () => daemonStatus(this.daemonRegistryHost()),
      primaryDaemonId: this.primaryDaemonId.bind(this),
      daemonRow: this.daemonRow.bind(this),
      daemonSupports: (cap, dId) => daemonSupports(this.daemonRegistryHost(), cap, dId),
      apiProfile: (id) => apiProfileById(this.apiProfileHost(), id),
      readyDaemonsForProfile: (pId, fp) => readyDaemonsForProfile(this.apiProfileHost(), pId, fp),
      createThread: this.createThread.bind(this),
      startTurn: (tId, txt, opts) => startTurn(this.turnHost(), tId, txt, opts),
      dispatchingBotThreads: this.dispatchingBotThreads,
      botTaskBuffers: this.botTaskBuffers,
    };
  }

  private cToolHostContext(): CToolHostContext {
    return {
      sql: this.sql,
      one: (q, ...b) => this.one(q, ...b),
      query: (q, ...b) => this.query(q, ...b),
      runTx: (fn) => this.runTx(fn),
      turnFromRow: (r) => turnFromRow(this.turnHost(), r),
      thread: this.thread.bind(this),
      cToolNamesForRow,
      isRoomMember: (rId, bId) => isRoomMember(this.roomHost(), rId, bId),
      roomMemberRows: (rId) => roomMemberRows(this.roomHost(), rId),
      approvalById: (id) => approvalById(this.approvalHost(), id),
      memoriesForThread: this.memoriesForThread.bind(this),
      memory: (id) => memoryById(this.memoryHost(), id),
      botTaskByChildTurn: (tId) => botTaskByChildTurn(this.botTaskHost(), tId),
      botById: (id) => botById(this.botStoreHost(), id),
      allBots: () => allBots(this.botStoreHost()),
      rooms: () => listRooms(this.roomHost()),
      room: (id) => roomById(this.roomHost(), id),
      createRoutine: (b) => createRoutine(this.routinesHost(), b),
      runRoutineNow: (id) => runRoutineNow(this.routinesHost(),id),
      syncFolderWatchers: () => syncFolderWatchers(this.routinesHost()),
      createRoom: (b) => createRoom(this.roomCommandHost(), b),
      updateRoomSettings: (id, b) => updateRoomSettings(this.roomCommandHost(), id, b),
      createRoomTopic: (id, b) => createRoomTopic(this.roomCommandHost(), id, b),
      addRoomMember: (id, b) => addRoomMember(this.roomMemberHost(), id, b),
      removeRoomMember: (rId, bId) => removeRoomMember(this.roomMemberHost(), rId, bId),
      createBot: (b) => createBot(this.botStoreHost(), b),
      updateBot: (id, b) => updateBot(this.botStoreHost(), id, b),
      deleteBot: (id) => deleteBot(this.botStoreHost(), id),
      deleteRoom: (id) => deleteRoom(this.roomCommandHost(), id),
      changeRoomCoordinator: (id,b) => changeRoomCoordinator(this.roomMemberHost(),id,b),
      createThread: (bId, opts) => this.createThread(bId, opts),
      startTurn: (tId, text, opts) => startTurn(this.turnHost(), tId, text, opts),
      availableModels: () => availableModels(this.workspaceHost()),
      recordTeamChange: (input) => recordTeamChange(this.teamChangeHost(), input),
      questionWaits: this.questionWaits,
      awaitTurnCompletion: (tId, timeoutMs = 75_000) => {
        const current = turnById(this.turnHost(), tId);
        if (current && ["completed", "failed", "cancelled"].includes(current.status)) {
          const msg = this.one<Row>("SELECT text FROM messages WHERE turn_id = ? AND role = 'assistant' ORDER BY created_at DESC LIMIT 1", tId);
          return Promise.resolve({ status: current.status, text: msg ? asString(msg.text) : "", ...(current.error ? { error: current.error } : {}) });
        }
        return new Promise((resolve) => {
          const timer = setTimeout(() => { this.turnCompletionWaits.delete(tId); resolve({ status: "running", text: "" }); }, timeoutMs);
          this.turnCompletionWaits.set(tId, (res) => { clearTimeout(timer); resolve(res); });
        });
      },
      engine: this.engine.bind(this),
      daemonStatus: () => daemonStatus(this.daemonRegistryHost()),
      replyToolCall: (reqId, binding, payload, turnId) => replyToolCall(this.botTaskHost(), reqId, binding, payload, turnId),
      rejectToolCall: (msg, binding, code, err, detail) => rejectToolCall(this.botTaskHost(), msg, binding, code, err, detail),
      recordTrace: (tId, k, kind, p, allow) => recordTrace(this.turnHost(), tId, k, kind, p, allow),
      publish: (k, p, persist) => this.publish(k, p, persist),
      publishBotTask: (tId) => publishBotTask(this.botTaskHost(), tId),
      scheduleAlarm: () => scheduleAlarm(this.routinesHost()),
    };
  }

  private httpRouterContext(): HttpRouterContext {
    return {
      sql: this.sql,
      one: (q, ...b) => this.one(q, ...b),
      query: (q, ...b) => this.query(q, ...b),
      parseJsonBody: (req) => this.parseJsonBody(req),
      publish: (k, p, persist) => this.publish(k, p, persist),
      metaGet: (k) => this.metaGet(k),
      metaSet: (k, v) => this.metaSet(k, v),
      connectDaemon: (req) => connectDaemon(this.daemonRegistryHost(), req),
      sseResponse: (req) => this.sseResponse(req),
      bootstrap: (tId, paged) => bootstrap(this.workspaceHost(), tId, paged),
      userSettings: () => userSettings(this.workspaceHost()),
      engine: () => this.engine(),
      engineUsage: (w) => engineUsage(this.workspaceHost(), w),
      saveUserSettings: (b) => saveUserSettings(this.workspaceHost(), b),
      workerInstanceId: () => this.workerInstanceId(),
      allApiProfiles: () => listApiProfiles(this.apiProfileHost()),
      createApiProfile: (b) => createApiProfile(this.apiProfileHost(), b),
      testApiProfile: (id, b) => testApiProfile(this.apiProfileProbeHost(), id, b),
      discoverApiProfileModels: (id) => discoverApiProfileModels(this.apiProfileProbeHost(), id),
      updateApiProfile: (id, b) => updateApiProfile(this.apiProfileHost(), id, b),
      deleteApiProfile: (id, v) => deleteApiProfile(this.apiProfileHost(), id, v),
      listAcpEngines: () => listAcpEngines(this.daemonRegistryHost()),
      refreshAcpEngines: () => refreshAcpEngines(this.daemonRegistryHost()),
      allBots: () => allBots(this.botStoreHost()),
      createBot: (b) => createBot(this.botStoreHost(), b),
      updateBot: (id, b) => updateBot(this.botStoreHost(), id, b),
      archiveBot: (id, archived) => archiveBot(this.botStoreHost(), id, archived),
      deleteBot: (id) => deleteBot(this.botStoreHost(), id),
      questionWaits: this.questionWaits,
      deliverDocument: (request) => deliverDocument(this.turnHost(), request, body => uploadAttachment(this.threadStoreHost(), body)),
      uploadAttachment: (b) => uploadAttachment(this.threadStoreHost(), b),
      serveAttachment: (req, id) => serveAttachment(this.threadStoreHost(), req, id),
      goals: (tId) => listGoals(this.goalHost(), tId),
      createGoal: (b) => createGoal(this.goalHost(), b),
      addStepInstruction: (gId, sId, b) => addStepInstruction(this.goalHost(), gId, sId, b),
      goal: (id) => this.goal(id),
      cancelGoal: (id) => cancelGoal(this.goalHost(), id),
      retryGoal: (id, b) => retryGoal(this.goalHost(), id, b),
      replanGoal: (id, b) => replanGoal(this.goalHost(), id, b),
      reviewGoal: (id, b) => handleReviewGoal(buildGoalEngineContext(this.goalHost()), id, b),
      planDecision: (id, b) => planDecision(this.goalHost(), id, b),
      botById: (id) => botById(this.botStoreHost(), id),
      thread: (id) => this.thread(id),
      proposedMemories: (bId, l) => proposedMemories(this.memoryHost(), bId, l),
      memoriesForThread: (tId, bId) => this.memoriesForThread(tId, bId),
      memories: (bId, l) => listMemories(this.memoryHost(), bId, l),
      createMemory: (b) => createMemory(this.memoryHost(), b),
      supersedeMemory: (id, b) => supersedeMemory(this.memoryHost(), id, b),
      decideMemory: (id, b) => decideMemory(this.memoryHost(), id, b),
      updateMemory: (id, b) => updateMemory(this.memoryHost(), id, b),
      deleteMemory: (id) => deleteMemory(this.memoryHost(), id),
      goalMetrics: () => goalMetrics(this.goalHost()),
      routines: () => routines(this.routinesHost()),
      createRoutine: (b) => createRoutine(this.routinesHost(), b),
      runRoutineNow: (id) => runRoutineNow(this.routinesHost(), id),
      alarm: () => this.alarm(),
      routineRuns: (id) => routineRuns(this.routinesHost(), id),
      routineFromRow,
      triggerFolderRoutine: (id) => {
        const row = this.one<Row>("SELECT watch_path FROM routines WHERE id = ?", id);
        return triggerFolderRoutine(this.routinesHost(), { routineId: id, watchPath: row ? asString(row.watch_path) : "", events: [] }, { manual: true });
      },
      syncFolderWatchers: () => syncFolderWatchers(this.routinesHost()),
      scheduleAlarm: () => scheduleAlarm(this.routinesHost()),
      channels: () => listChannels(this.channelsHost()),
      createChannel: (b) => createChannel(this.channelsHost(), b),
      updateChannel: (id, b) => updateChannel(this.channelsHost(), id, b),
      deleteChannel: (id) => deleteChannel(this.channelsHost(), id),
      testChannelBridge: (id, b) => testChannelBridge(this.channelsHost(), id, b),
      handleChannelWebhook: (kind, id, req) => handleChannelWebhook(this.channelsHost(), kind, id, req),
      rooms: () => listRooms(this.roomHost()),
      createRoom: (b) => createRoom(this.roomCommandHost(), b),
      deleteRoom: (id) => deleteRoom(this.roomCommandHost(), id),
      updateRoomSettings: (id, b) => updateRoomSettings(this.roomCommandHost(), id, b),
      continueRoomRounds: (id, b) => continueRoomRounds(this.turnHost(), id, b),
      setRoomWorkspace: (id, b) => setRoomWorkspace(this.roomCommandHost(), id, b, (cwd, roomId) => this.validateWorkspaceDirectory(cwd, roomId)),
      createRoomTopic: (id, b) => createRoomTopic(this.roomCommandHost(), id, b),
      updateRoomTopic: (id, threadId, b) => updateRoomTopic(this.roomCommandHost(), id, threadId, b),
      roomError,
      changeRoomCoordinator: (rId, b) => changeRoomCoordinator(this.roomMemberHost(), rId, b),
      removeRoomMember: (rId, bId) => removeRoomMember(this.roomMemberHost(), rId, bId),
      addRoomMember: (rId, b) => addRoomMember(this.roomMemberHost(), rId, b),
      readRoomMessageSegment: (rId, bId, mId, offset, length) => {
        const res = readHandoffMessageSegment(
          {
            sql: this.sql,
            one: this.one.bind(this),
            isRoomMember: (roomId, botId) => isRoomMember(this.roomHost(), roomId, botId),
          },
          { roomId: rId, botId: bId, messageId: mId, offset, length },
        );
        if (!res.ok) return roomError(res.code === "MESSAGE_NOT_FOUND" ? 404 : 403, res.code, res.error);
        return jsonResponse(res.result);
      },
      savedPlans: (sc) => savedPlans(this.workspaceHost(), sc),
      createSavedPlan: (b) => createSavedPlan(this.workspaceHost(), b),
      updateSavedPlan: (id, b) => updateSavedPlan(this.workspaceHost(), id, b),
      deleteSavedPlan: (id) => deleteSavedPlan(this.workspaceHost(), id),
      createThread: (bId, o) => this.createThread(bId, o),
      inboxData: () => inboxData(this.workspaceHost()),
      searchThreads: (q, inc) => searchThreadsInSql((text, ...values) => this.query(text, ...values), q, inc),
      deleteThread: (id) => deleteThread(this.threadStoreHost(), id),
      forkThread: (id, b) => forkThread(this.threadStoreHost(), id, b),
      threadChanges: (id) => threadChanges(this.threadStoreHost(), id),
      validateRoomWorkspace: (cwd) => this.validateWorkspaceDirectory(cwd),
      revertThreadChange: (id, b) => revertThreadChange(this.threadStoreHost(), id, b),
      commitThreadChanges: (id, b) => commitThreadChanges(this.workspaceExtrasHost(), id, b),
      draftThreadCommitMessage: (id, b) => draftThreadCommitMessage(this.workspaceExtrasHost(), id, b),
      reviewThreadChanges: (id, b) => reviewThreadChanges(this.workspaceExtrasHost(), id, b),
      teamChanges: (id) => listTeamChanges(this.teamChangeHost(), id),
      undoTeamChange: (id) => undoTeamChange(this.teamChangeHost(), id),
      reactToMessage: (id, b) => reactToMessage({ sql: this.sql, query: this.query.bind(this), one: this.one.bind(this), publish: this.publish.bind(this), thread: this.thread.bind(this), answerApproval: (aId, d, v, g) => answerApproval(this.approvalLifecycleHost(), aId, d, v, g) }, id, b),
      pinMessage: (id, b) => pinMessage({ sql: this.sql, one: this.one.bind(this), publish: this.publish.bind(this) }, id, b),
      getWorkspaceChecks: (cwd) => getWorkspaceChecks(this.workspaceExtrasHost(), cwd),
      saveWorkspaceChecks: (b) => saveWorkspaceChecks(this.workspaceExtrasHost(), b),
      listExternalSessions: () => listExternalSessions(this.workspaceExtrasHost()),
      importExternalSession: (b) => importExternalSession(this.workspaceExtrasHost(), b),
      importExternalSessionArchive: (b) => importExternalSessionArchive(this.workspaceExtrasHost(), b),
      draftGoalWithAi: (p, t) => draftGoalWithAi(this.goalHost(), p, t),
      exportSnapshotResponse: () => this.exportSnapshotResponse(),
      importSnapshotResponse: (req) => this.importSnapshotResponse(req),
      botTasksForThread: (id) => botTasksForThread(this.botTaskHost(), id),
      turnFromRow: (r) => turnFromRow(this.turnHost(), r),
      hasQueuedTurns: (id) => hasQueuedTurns(this.turnHost(), id),
      botModelForThread: (id) => botModelForThread(this.workspaceHost(), id),
      defaultModelFallback: () => defaultModelFallback(this.workspaceHost()),
      isSelectableModel: (m, a) => isSelectableModel(this.workspaceHost(), m, a),
      messages: (id) => listMessages(this.turnHost(), id),
      approvals: (id) => listApprovals(this.approvalHost(), id),
      turn: (id) => turnById(this.turnHost(), id),
      latestTurn: (id) => latestTurn(this.turnHost(), id),
      turns: (id) => listTurns(this.turnHost(), id),
      queuedTurns: (id) => queuedTurns(this.turnHost(), id),
      queueBlockedTurn: (id) => queueBlockedTurn(this.turnHost(), id),
      traces: (id) => listTraces(this.turnHost(), id),
      traceForTurn: (id) => traceForTurn(this.turnHost(), id),
      handlePostThreadMessage: (id, b) => handlePostThreadMessage(this.turnHost(), id, b),
      resumeBlockedQueue: (id) => resumeBlockedQueue(this.turnHost(), id),
      interruptThread: (id) => interruptThread(this.turnHost(), id),
      steerThread: (id, b) => steerThread(this.turnHost(), id, b),
      prioritizeThread: (id) => prioritizeUserInThread(this.routinesHost().autonomyHost!(), id),
      broadcastBrief: (text) => broadcastBriefToEnabledChannels(this.channelsHost(), text),
      cancelBotTask: (id, r) => cancelBotTask(this.botTaskHost(), id, r),
      answerApproval: (id, d, v, g) => answerApproval(this.approvalLifecycleHost(), id, d, v, g),
      approvalGrants: (bId, rId) => listApprovalGrants(this.approvalHost(), bId, rId),
      approvalAudits: (l) => listApprovalAudits(this.grantHost(), l),
      revokeApprovalGrant: (id) => revokeApprovalGrant(this.grantHost(), id),
      onlineDaemonRows: () => listOnlineDaemonRows(this.apiProfileHost()),
      primaryDaemonId: () => this.primaryDaemonId(),
      sendToDaemon: (m, t) => sendToDaemon(this.daemonRegistryHost(), m, t),
      daemonStatus: () => daemonStatus(this.daemonRegistryHost()),
      browserSessionForThread: (id) => this.browserSessions.get(id),
      modelConfigWaits: this.modelConfigWaits,
      ecosystemDiscoverWaits: this.ecosystemDiscoverWaits,
      autonomyWaits: this.autonomyWaits,
    };
  }

  private wsDispatcherContext(): WsDispatcherContext {
    return {
      sql: this.sql,
      one: (q, ...b) => this.one(q, ...b),
      query: (q, ...b) => this.query(q, ...b),
      socketAttachment,
      daemonRow: (id) => this.daemonRow(id),
      touchDaemon: (id, opts) => touchDaemon(this.daemonRegistryHost(), id, opts),
      metaGet: (k) => this.metaGet(k),
      metaSet: (k, v) => this.metaSet(k, v),
      normalizeCapabilityTags,
      allApiProfiles: () => listApiProfiles(this.apiProfileHost()),
      folderWatchRules: () => folderWatchRules(this.routinesHost()),
      triggerFolderRoutine: (p) => triggerFolderRoutine(this.routinesHost(), p),
      emailPollRules: () => emailPollRules(this.channelsHost()),
      handleDaemonEmailInbound: (p: { channelId: string; emails: DaemonEmailInboundItem[]; maxUid: number }) =>
        handleDaemonEmailInbound(this.channelsHost(), p),
      handleDaemonEmailSendResult: (p: { deliveryId: string; channelId: string; ok: boolean; error?: string }) =>
        handleDaemonEmailSendResult(this.channelsHost(), p),
      primaryDaemonId: () => this.primaryDaemonId(),
      engine: () => this.engine(),
      daemonStatus: () => daemonStatus(this.daemonRegistryHost()),
      daemonInfo: (id) => daemonInfo(this.daemonRegistryHost(), id),
      publish: (k, p, persist) => this.publish(k, p, persist),
      sendToDaemon: (m, t) => sendToDaemon(this.daemonRegistryHost(), m, t),
      reconcileOrphanedWork: (d, e) => reconcileOrphanedWork(this.turnHost(), d, e),
      dispatchUnblockedQueuedThreads: () => dispatchUnblockedQueuedThreads(this.turnHost()),
      resumeGoals: () => resumeGoals(this.goalHost()),
      replayWaitingDaemonRoutines: () => replayWaitingDaemonRoutines(this.routinesHost()),
      parseConfiguredApiProfiles,
      handleBotTaskDaemonEvent: (t, e, b) => handleBotTaskDaemonEvent(this.botTaskHost(), t, e, b),
      applyDaemonEvent: (t, e, b) => applyDaemonEvent(this.turnHost(), t, e, b),
      turn: (id) => turnById(this.turnHost(), id),
      turnMode: (id) => turnMode(this.turnHost(), id),
      daemonSupports: (cap, id) => daemonSupports(this.daemonRegistryHost(), cap, id),
      recordTrace: (t, k, kind, p, f) => recordTrace(this.turnHost(), t, k, kind, p, f),
      finishTurn: (t, s, err, sid, opts) => finishTurn(this.turnHost(), t, s, err, sid, opts),
      setGoalTurnState: (t, ss, gs, r) => setGoalTurnState(this.goalHost(), t, ss, gs, r),
      approvalById: (id) => approvalById(this.approvalHost(), id),
      cToolNamesForRow,
      thread: (id) => this.thread(id),
      room: (id) => roomById(this.roomHost(), id),
      botById: (id) => botById(this.botStoreHost(), id),
      userSettings: () => userSettings(this.workspaceHost()),
      syncDefaultBotsToApiModel: () => { syncDefaultBotsToApiModel(this.workspaceHost()); },
      isRoomMember: (r, b) => isRoomMember(this.roomHost(), r, b),
      expirePendingApproval: (id, r) => expirePendingApproval(this.approvalLifecycleHost(), id, r),
      findMatchingGrants: (tr, d, did, ws) => findMatchingGrants(this.grantHost(), tr, d, did, ws),
      answerApproval: (id, d, v, g, opts) => answerApproval(this.approvalLifecycleHost(), id, d, v, g, opts),
      recordGrantAudit: (input) => recordGrantAudit(this.grantHost(), input),
      scheduleAlarm: () => scheduleAlarm(this.routinesHost()),
      handleApprovalAck: (m, d) => handleApprovalAck(this.approvalLifecycleHost(), m, d),
      handleToolCall: (m, b) => handleCToolCall(this.cToolHostContext(), m, b),
      handleBotTaskTurnEnd: (m, b) => handleBotTaskTurnEnd(this.botTaskHost(), m, b),
      handleTurnEnd: (m, b) => handleTurnEnd(this.turnHost(), m, b),
      handleVerifyResponse: (m, s) => handleVerifyResponse(this.goalHost(), m, s),
      handleWorkspaceResponse: (m, s) => handleWorkspaceResponse(this.goalHost(), m, s),
      modelConfigWaits: this.modelConfigWaits,
      apiProfileTestWaits: this.apiProfileTestWaits,
      apiProfileModelsWaits: this.apiProfileModelsWaits,
      workspaceDiffWaits: this.workspaceDiffWaits,
      workspaceDirectoryWaits: this.workspaceDirectoryWaits,
      workspaceRevertWaits: this.workspaceRevertWaits,
      workspaceCommitWaits: this.workspaceCommitWaits,
      workspaceChecksWaits: this.workspaceChecksWaits,
      externalSessionsWaits: this.externalSessionsWaits,
      externalSessionReadWaits: this.externalSessionReadWaits,
      goalDraftWaits: this.goalDraftWaits,
      roomDecideWaits: this.roomDecideWaits,
      browserSessions: this.browserSessions,
      ecosystemDiscoverWaits: this.ecosystemDiscoverWaits,
      emailTestWaits: this.emailTestWaits,
      autonomyWaits: this.autonomyWaits,
      workerInstanceId: () => this.workerInstanceId(),
    };
  }

  // --- Durable Object entry points ---

  private teamChangeHost(): TeamChangeHost {
    return {
      sql: this.sql, query: this.query.bind(this), one: this.one.bind(this), publish: this.publish.bind(this),
      botById: (id) => botById(this.botStoreHost(), id), deleteBot: (id) => deleteBot(this.botStoreHost(), id),
      room: (id) => roomById(this.roomHost(), id), deleteRoom: (id) => deleteRoom(this.roomCommandHost(), id),
      changeRoomCoordinator: (id,b) => changeRoomCoordinator(this.roomMemberHost(),id,b),
      updateRoomSettings: (id, b) => updateRoomSettings(this.roomCommandHost(), id, b),
      addRoomMember: (id, b) => addRoomMember(this.roomMemberHost(), id, b),
      removeRoomMember: (rId, bId) => removeRoomMember(this.roomMemberHost(), rId, bId),
    };
  }

  private validateWorkspaceDirectory(cwd: string, roomId?: string): Promise<Response | undefined> {
    return validateWorkspaceDirectory({
      onlineDaemonRows: () => listOnlineDaemonRows(this.apiProfileHost()),
      primaryDaemonId: () => this.primaryDaemonId(),
      daemonSupports: (capability, id) => daemonSupports(this.daemonRegistryHost(), capability, id),
      sendToDaemon: (message, target) => sendToDaemon(this.daemonRegistryHost(), message, target),
    }, this.workspaceDirectoryWaits, cwd, roomId);
  }

  private workspaceExtrasHost(): WorkspaceExtrasHost {
    return {
      sql: this.sql, query: this.query.bind(this), one: this.one.bind(this), publish: this.publish.bind(this),
      metaGet: this.metaGet.bind(this), metaSet: this.metaSet.bind(this),
      thread: this.thread.bind(this), createThread: (bId, o) => this.createThread(bId, o),
      botById: (id) => botById(this.botStoreHost(), id), allBots: () => allBots(this.botStoreHost()),
      availableModels: () => availableModels(this.workspaceHost()),
      turn: (id) => turnById(this.turnHost(), id), turns: (id) => listTurns(this.turnHost(), id),
      startTurn: (tId, text, o) => startTurn(this.turnHost(), tId, text, o),
      onlineDaemonRows: () => listOnlineDaemonRows(this.apiProfileHost()),
      primaryDaemonId: this.primaryDaemonId.bind(this), sendToDaemon: (m, t) => sendToDaemon(this.daemonRegistryHost(), m, t),
      workspaceDiffWaits: this.workspaceDiffWaits, workspaceCommitWaits: this.workspaceCommitWaits,
      workspaceChecksWaits: this.workspaceChecksWaits, externalSessionsWaits: this.externalSessionsWaits,
      externalSessionReadWaits: this.externalSessionReadWaits,
    };
  }

  async fetch(request: Request): Promise<Response> {
    return dispatchHttpRequest(this.httpRouterContext(), request);
  }

  async alarm(): Promise<void> {
    return runAlarm(this.routinesHost());
  }

  async webSocketMessage(socket: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    dispatchDaemonWebSocketMessage(this.wsDispatcherContext(), socket, raw);
  }

  async webSocketClose(socket: WebSocket, code = 1000, reason = ""): Promise<void> {
    const attachment = socketAttachment(socket);
    try { socket.close(code === 1006 ? 1011 : code, reason); } catch { /* Already closed. */ }
    if (!attachment) return;
    const { daemonId, connectionEpoch } = attachment;
    const daemon = this.daemonRow(daemonId);
    if (!daemon || asNumber(daemon.connection_epoch) !== connectionEpoch) return;
    // 同一代次还有其他活跃连接（例如休眠唤醒后的重复事件）时，不处理离线与孤儿。
    // 该执行机仍有活跃连接（例如重连后的新代次）时，不处理离线与孤儿。
    const sameEpochOpen = socketsForDaemon(this.daemonRegistryHost(), daemonId).some((other) =>
      other !== socket && other.readyState === WebSocket.OPEN);
    if (sameEpochOpen) return;
    markDaemonOffline(this.daemonRegistryHost(), daemonId);
    this.publish("daemon.status", { daemon: daemonStatus(this.daemonRegistryHost()) });
    this.publish("engine.updated", { engine: this.engine() });
    // 连接关闭时没有活动代次：该执行机的所有活动轮次都是孤儿。
    reconcileOrphanedWork(this.turnHost(), daemonId);
  }

  async webSocketError(socket: WebSocket): Promise<void> {
    await this.webSocketClose(socket, 1011, "Daemon socket error");
  }
}
