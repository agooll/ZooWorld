import { readSkills, reviseSkills } from "./thread-skills.ts";
import { messagePage } from "./turn-queries.ts";
import { isDirectModelReference, isValidBrowserRemoteInput, normalizeLegacyModelId } from "../../../packages/protocol/src/index.ts";
import type {
  AcpEngineInfo,
  ApiProfileInfo,
  ApprovalAuditInfo,
  ApprovalGrantInfo,
  ApprovalGrantScope,
  ApprovalInfo,
  Bootstrap,
  BotInfo,
  BotTaskInfo,
  BrowserSessionState,
  ChannelBridgeInfo,
  ChannelKind,
  DaemonStatus,
  DaemonToCloud,
  EcosystemDiscoveryResult,
  EngineInfo,
  EngineUsageInfo,
  GoalDraftResponse,
  GoalInfo,
  GoalMetrics,
  InboxData,
  MemoryInfo,
  MessageInfo,
  RoomInfo,
  RoutineInfo,
  RoutineRunInfo,
  SavedPlanInfo,
  ServerEvent,
  TeamChangeReceiptInfo,
  ThreadInfo,
  ThreadSearchHit,
  TurnInfo,
  TurnTraceInfo,
  UserSettings,
  CloudToDaemon,
} from "../../../packages/protocol/src/index.ts";
import { asNumber, asString, jsonResponse, type Row } from "./do-utils.ts";
import { mergeImportedEcosystem, readImportedEcosystem, removeImportedEcosystemItem } from "./ecosystem-store.ts";
import { parseGoalDraftFromPrompt } from "./goal-draft.ts";
import { routeAutonomyRequests } from "./http-router-autonomy.ts";
import { routeAgentExtras } from "./http-router-extras.ts";
import { nextFlexibleRunAt } from "./routines.ts";
import type { UserQuestionWaitEntry } from "./user-questions.ts";

export interface HttpRouterContext {
  sql: SqlStorage;
  one(query: string, ...bindings: unknown[]): Row | undefined;
  query(query: string, ...bindings: unknown[]): Row[];
  parseJsonBody(request: Request): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }>;
  publish(kind: ServerEvent["kind"], payload: Record<string, unknown>, persist?: boolean): void;
  metaGet(key: string): unknown;
  metaSet(key: string, value: unknown): void;

  connectDaemon(request: Request): Response;
  sseResponse(request: Request): Response;
  bootstrap(threadId?: string, paged?: boolean): Bootstrap;
  userSettings(): UserSettings;
  engine(): EngineInfo;
  engineUsage(windowDays?: number): EngineUsageInfo;
  saveUserSettings(body: unknown): Response;
  workerInstanceId(): string;
  allApiProfiles(): ApiProfileInfo[];
  createApiProfile(body: unknown): Response;
  testApiProfile(profileId: string, body: unknown): Promise<Response>;
  discoverApiProfileModels(profileId: string): Promise<Response>;
  updateApiProfile(profileId: string, body: unknown): Response;
  deleteApiProfile(profileId: string, expectedVersion?: number): Response;
  listAcpEngines(): AcpEngineInfo[];
  refreshAcpEngines(): Response;

  allBots(): BotInfo[];
  createBot(body: unknown): Response;
  updateBot(botId: string, body: unknown): Response;
  deleteBot(botId: string): Response;
  deliverDocument(request: Request): Promise<Response>;
  uploadAttachment(body: unknown): Promise<Response>;
  serveAttachment(request: Request, attachmentId: string): Response;

  goals(threadId?: string): GoalInfo[];
  createGoal(body: unknown): Response;
  addStepInstruction(goalId: string, stepId: string, body: unknown): Response;
  goal(goalId: string): GoalInfo | undefined;
  cancelGoal(goalId: string): Response;
  retryGoal(goalId: string, body: unknown): Response;
  replanGoal(goalId: string, body: unknown): Response;
  reviewGoal(goalId: string, body: unknown): Response;
  planDecision(goalId: string, body: unknown): Response;

  botById(botId: string): BotInfo | undefined;
  thread(id: string): ThreadInfo | undefined;
  proposedMemories(botId?: string, limit?: number): MemoryInfo[];
  memoriesForThread(threadId: string, executingBotId?: string): MemoryInfo[];
  memories(botId?: string, limit?: number): MemoryInfo[];
  createMemory(body: unknown): Response;
  supersedeMemory(memoryId: string, body: unknown): Response;
  decideMemory(memoryId: string, body: unknown): Response;
  updateMemory(memoryId: string, body: unknown): Response;
  deleteMemory(memoryId: string): Response;
  goalMetrics(): GoalMetrics;

  routines(): RoutineInfo[];
  createRoutine(body: unknown): Promise<Response>;
  runRoutineNow(routineId: string): Promise<RoutineInfo | null>;
  alarm(): Promise<void>;
  routineRuns(routineId: string): RoutineRunInfo[];
  routineFromRow(row: Row): RoutineInfo;
  triggerFolderRoutine(routineId: string): RoutineInfo | null;
  syncFolderWatchers(): void;
  scheduleAlarm(): Promise<void>;

  channels(): ChannelBridgeInfo[];
  createChannel(body: unknown): Response;
  updateChannel(channelId: string, body: unknown): Response;
  deleteChannel(channelId: string): Response;
  testChannelBridge(channelId: string, body: unknown): Promise<Response>;
  handleChannelWebhook(kind: ChannelKind, channelId: string, request: Request): Promise<Response>;

  rooms(): RoomInfo[];
  createRoom(body: unknown): Response;
  deleteRoom(roomId: string): Response;
  updateRoomSettings(id: string, body: unknown): Response;
  continueRoomRounds(roomId: string, body: unknown): Promise<Response>;
  createRoomTopic(id: string, body: unknown): Response;
  updateRoomTopic(id: string, threadId: string, body: unknown): Response;
  roomError(status: number, code: string, error: string): Response;
  changeRoomCoordinator(roomId: string, body: unknown): Response;
  removeRoomMember(roomId: string, botId: string): Response;
  addRoomMember(roomId: string, body: unknown): Response;
  readRoomMessageSegment(roomId: string, botId: string, messageId: string, offset?: number, length?: number): Response;
  savedPlans(scope?: { roomId?: string; botId?: string }): SavedPlanInfo[];
  createSavedPlan(body: unknown): Response;
  updateSavedPlan(planId: string, body: unknown): Response;
  deleteSavedPlan(planId: string): Response;

  createThread(botId?: string, options?: { cwd?: string }): ThreadInfo | undefined;
  inboxData(): InboxData;
  searchThreads(rawQuery: string, includeArchived: boolean): ThreadSearchHit[];
  deleteThread(threadId: string): Response;
  forkThread(threadId: string, body: unknown): Promise<Response>;
  threadChanges(threadId: string): Promise<Response>;
  validateRoomWorkspace(cwd: string): Promise<Response | undefined>;
  setRoomWorkspace(roomId: string, body: unknown): Promise<Response>;
  revertThreadChange(threadId: string, body: unknown): Promise<Response>;
  commitThreadChanges(threadId: string, body: unknown): Promise<Response>;
  draftThreadCommitMessage(threadId: string, body: unknown): Promise<Response>;
  reviewThreadChanges(threadId: string, body: unknown): Promise<Response>;
  teamChanges(threadId: string): TeamChangeReceiptInfo[];
  undoTeamChange(receiptId: string): Promise<Response>;
  reactToMessage(messageId: string, body: unknown): Response;
  pinMessage(messageId: string, body: unknown): Response;
  getWorkspaceChecks(cwd: string): Response;
  saveWorkspaceChecks(body: unknown): Response;
  listExternalSessions(): Promise<Response>;
  importExternalSession(body: unknown): Promise<Response>;
  importExternalSessionArchive(body: unknown): Promise<Response>;
  draftGoalWithAi(prompt: string, threadId?: string): Promise<Response>;
  exportSnapshotResponse(): Response;
  importSnapshotResponse(request: Request): Promise<Response>;
  botTasksForThread(threadId: string): BotTaskInfo[];
  turnFromRow(row: Row): TurnInfo;
  hasQueuedTurns(threadId: string): boolean;
  botModelForThread(botId: string): string;
  defaultModelFallback(): string;
  isSelectableModel(modelId: string, allowUnchanged?: string): boolean;
  messages(threadId: string): MessageInfo[];
  approvals(threadId: string): ApprovalInfo[];
  turn(id: string): TurnInfo | undefined;
  latestTurn(threadId: string): TurnInfo | undefined;
  turns(threadId: string): TurnInfo[];
  queuedTurns(threadId: string): TurnInfo[];
  queueBlockedTurn(threadId: string): TurnInfo | undefined;
  traces(threadId: string): TurnTraceInfo[];
  traceForTurn(turnId: string): TurnTraceInfo | undefined;
  handlePostThreadMessage(threadId: string, body: unknown): Promise<Response>;
  resumeBlockedQueue(threadId: string): Response;
  interruptThread(threadId: string): Response;
  steerThread(threadId: string, body: unknown): Response;
  prioritizeThread?: (threadId: string) => { ok: boolean; error?: string; preempted?: boolean; cancelledTurnId?: string; promotedTurnId?: string };
  broadcastBrief?: (text: string) => Promise<string[]>;

  cancelBotTask(taskId: string, reason?: string): BotTaskInfo | undefined;
  answerApproval(approvalId: string, decision: "allow" | "always" | "deny", expectedVersion: number, grantScope?: ApprovalGrantScope): Response;
  approvalGrants(botId?: string, roomId?: string): ApprovalGrantInfo[];
  approvalAudits(limit?: number): ApprovalAuditInfo[];
  revokeApprovalGrant(grantId: string): Response;
  onlineDaemonRows(): Row[];
  primaryDaemonId(): string | undefined;
  sendToDaemon(message: CloudToDaemon, target?: number | { daemonId?: string; connectionEpoch?: number }): boolean;
  daemonStatus(): DaemonStatus;
  browserSessionForThread(threadId: string): BrowserSessionState | undefined;
  archiveBot?(botId: string, archived: boolean): Response;
  questionWaits?: Map<string, UserQuestionWaitEntry>;
  modelConfigWaits: Map<string, { resolve: (value: Extract<DaemonToCloud, { type: "model.config.response" }>) => void; timer: ReturnType<typeof setTimeout> }>;
  ecosystemDiscoverWaits: Map<string, { resolve: (value: { result: EcosystemDiscoveryResult; error?: string }) => void; timer: ReturnType<typeof setTimeout> }>;
  autonomyWaits?: import("./autonomy-waits.ts").AutonomyWaits;
  primaryThreadId?: string;
}

async function routeSettingsAndProfiles(ctx: HttpRouterContext, url: URL, request: Request): Promise<Response | null> {
  if (url.pathname === "/api/bootstrap" && request.method === "GET") {
    return jsonResponse(ctx.bootstrap(url.searchParams.get("thread") ?? undefined, url.searchParams.get("page") === "1"));
  }
  if (url.pathname === "/api/settings" && request.method === "GET") {
    return jsonResponse({ settings: ctx.userSettings(), engine: ctx.engine() });
  }
  if (url.pathname === "/api/engine-usage" && request.method === "GET") {
    return jsonResponse({ usage: ctx.engineUsage() });
  }
  if (url.pathname === "/api/settings" && (request.method === "PATCH" || request.method === "PUT")) {
    let body: unknown;
    try { body = await request.json(); } catch { return jsonResponse({ error: "设置内容无效", code: "INVALID_SETTINGS" }, 400); }
    const res = ctx.saveUserSettings(body);
    if (res.ok) {
      const cfg = ctx.userSettings().browserConfig ?? { profileMode: "ephemeral", spaceId: "default" };
      for (const row of ctx.onlineDaemonRows()) {
        ctx.sendToDaemon(
          { type: "browser.config.sync", config: cfg },
          { daemonId: asString(row.daemon_id), connectionEpoch: asNumber(row.connection_epoch) },
        );
      }
    }
    return res;
  }
  if (url.pathname === "/api/saved-plans" && request.method === "GET") {
    return jsonResponse({
      savedPlans: ctx.savedPlans({
        roomId: url.searchParams.get("room") ?? undefined,
        botId: url.searchParams.get("bot") ?? undefined,
      }),
    });
  }
  if (url.pathname === "/api/saved-plans" && request.method === "POST") {
    const parsed = await ctx.parseJsonBody(request);
    return parsed.ok ? ctx.createSavedPlan(parsed.value) : parsed.response;
  }
  const savedPlanMatch = url.pathname.match(/^\/api\/saved-plans\/([^/]+)$/);
  if (savedPlanMatch) {
    const planId = decodeURIComponent(savedPlanMatch[1]!);
    if (request.method === "PATCH") {
      const parsed = await ctx.parseJsonBody(request);
      return parsed.ok ? ctx.updateSavedPlan(planId, parsed.value) : parsed.response;
    }
    if (request.method === "DELETE") return ctx.deleteSavedPlan(planId);
  }
  if (url.pathname === "/api/api-profiles" && request.method === "GET") {
    return jsonResponse({ workerInstanceId: ctx.workerInstanceId(), profiles: ctx.allApiProfiles() });
  }
  if (url.pathname === "/api/api-profiles" && request.method === "POST") {
    let body: unknown;
    try { body = await request.json(); } catch { return jsonResponse({ error: "API 配置格式无效", code: "INVALID_API_PROFILE" }, 400); }
    return ctx.createApiProfile(body);
  }
  const apiProfileTestMatch = url.pathname.match(/^\/api\/api-profiles\/([^/]+)\/test$/);
  if (apiProfileTestMatch && request.method === "POST") {
    let body: unknown;
    try {
      const raw = await request.text();
      body = raw.trim() ? JSON.parse(raw) : undefined;
    } catch {
      return jsonResponse({ error: "测试请求格式无效", code: "INVALID_API_PROFILE_TEST" }, 400);
    }
    return ctx.testApiProfile(decodeURIComponent(apiProfileTestMatch[1]!), body);
  }
  const apiProfileDiscoverMatch = url.pathname.match(/^\/api\/api-profiles\/([^/]+)\/discover-models$/);
  if (apiProfileDiscoverMatch && request.method === "POST") {
    return ctx.discoverApiProfileModels(decodeURIComponent(apiProfileDiscoverMatch[1]!));
  }
  if (url.pathname === "/api/acp-engines" && request.method === "GET") {
    return jsonResponse({ engines: ctx.listAcpEngines() });
  }
  if (url.pathname === "/api/acp-engines/refresh" && request.method === "POST") {
    return ctx.refreshAcpEngines();
  }
  const apiProfileMatch = url.pathname.match(/^\/api\/api-profiles\/([^/]+)$/);
  if (apiProfileMatch) {
    const profileId = decodeURIComponent(apiProfileMatch[1]!);
    if (request.method === "PATCH") {
      let body: unknown;
      try { body = await request.json(); } catch { return jsonResponse({ error: "API 配置格式无效", code: "INVALID_API_PROFILE" }, 400); }
      return ctx.updateApiProfile(profileId, body);
    }
    if (request.method === "DELETE") {
      const expectedParam = url.searchParams.get("expectedVersion");
      let expectedVersion: number | undefined;
      if (expectedParam !== null) {
        const parsedVersion = Number(expectedParam);
        if (!Number.isInteger(parsedVersion) || parsedVersion < 1) {
          return jsonResponse({ error: "expectedVersion 无效", code: "CLIENT_OUTDATED" }, 400);
        }
        expectedVersion = parsedVersion;
      } else {
        try {
          const rawText = await request.text();
          if (rawText.trim()) {
            const parsedBody = JSON.parse(rawText) as { expectedVersion?: unknown };
            if (parsedBody.expectedVersion !== undefined) {
              if (typeof parsedBody.expectedVersion !== "number" || !Number.isInteger(parsedBody.expectedVersion) || parsedBody.expectedVersion < 1) {
                return jsonResponse({ error: "expectedVersion 无效", code: "CLIENT_OUTDATED" }, 400);
              }
              expectedVersion = parsedBody.expectedVersion;
            }
          }
        } catch {
          return jsonResponse({ error: "请求体格式无效", code: "INVALID_API_PROFILE" }, 400);
        }
      }
      return ctx.deleteApiProfile(profileId, expectedVersion);
    }
  }
  if (url.pathname === "/api/sync/export" && request.method === "GET") {
    return ctx.exportSnapshotResponse();
  }
  if (url.pathname === "/api/sync/import" && request.method === "POST") {
    return ctx.importSnapshotResponse(request);
  }
  return null;
}

async function routeBotsAndAttachments(ctx: HttpRouterContext, url: URL, request: Request): Promise<Response | null> {
  if (url.pathname === "/api/bots" && request.method === "GET") return jsonResponse({ bots: ctx.allBots() });
  if (url.pathname === "/api/bots" && request.method === "POST") return ctx.createBot(await request.json());
  const botMatch = url.pathname.match(/^\/api\/bots\/([^/]+)$/);
  if (botMatch) {
    const botId = decodeURIComponent(botMatch[1]!);
    if (request.method === "PATCH") return ctx.updateBot(botId, await request.json());
    if (request.method === "DELETE") return ctx.deleteBot(botId);
  }
  if(url.pathname==="/api/workbench/skills" && ["POST","GET"].includes(request.method)){
    if(request.headers.get("x-aster-auth")!=="user")return jsonResponse({error:"请先登录"},401);
    const id=url.searchParams.get("thread")??"";
    if(!id||ctx.thread(id)?.kind!=="direct")return jsonResponse({error:"只支持当前个人会话"},400);
    const key="learned-skills:"+id;
    if(request.method==="GET")return jsonResponse({skills:readSkills(ctx.metaGet(key))});
    try{
      const body=await request.json() as Parameters<typeof reviseSkills>[1];
      const skills=reviseSkills(ctx.metaGet(key),body);
      ctx.metaSet(key,skills);
      return jsonResponse({skills});
    }catch(e){return jsonResponse({error:e instanceof Error?e.message:"技能无效"},400);}
  }
  if (url.pathname === "/api/workbench" && request.method === "GET") {
    if (request.headers.get("x-aster-auth") !== "user") return jsonResponse({ error: "请先登录" }, 401);
    const thread = url.searchParams.get("thread") ?? "";
    const before = Number(url.searchParams.get("before") || Number.MAX_SAFE_INTEGER);
    const files = ctx.query("SELECT m.id, m.thread_id, m.bot_id, m.created_at, m.attachments_json FROM messages m WHERE m.role='assistant' AND m.attachments_json IS NOT NULL AND m.created_at < ? ORDER BY m.created_at DESC LIMIT 60", before);
    const history = ctx.query("SELECT id, role, substr(text,1,1600) AS text, created_at, EXISTS(SELECT 1 FROM turns t WHERE t.id=messages.turn_id AND t.status='completed') AS successful FROM messages WHERE thread_id=? AND role IN ('user','assistant') AND streaming=0 ORDER BY created_at DESC LIMIT 160", thread);
    const stats = ctx.query("SELECT model, avg(ended_at-created_at) AS ms, avg(CASE WHEN json_valid(usage_json) THEN json_extract(usage_json,'$.costUsd') END) AS cost FROM (SELECT model, ended_at, created_at, usage_json FROM turns WHERE status='completed' AND model IS NOT NULL AND ended_at>=created_at ORDER BY ended_at DESC LIMIT 500) GROUP BY model");
    return jsonResponse({ files:files.map(row=>({...row,bot:row.bot_id?ctx.botById(String(row.bot_id))?.name:""})), history, stats: Object.fromEntries(stats.map(row=>[String(row.model), {ms:row.ms,cost:row.cost}])) });
  }
  if (url.pathname === "/api/documents/deliver" && request.method === "POST") return ctx.deliverDocument(request);
  if (url.pathname === "/api/attachments/upload" && request.method === "POST") return ctx.uploadAttachment(await request.json());
  const attachmentMatch = url.pathname.match(/^\/api\/attachments\/([^/]+)$/);
  if (attachmentMatch && request.method === "GET") return ctx.serveAttachment(request, decodeURIComponent(attachmentMatch[1]!));
  return null;
}

async function routeGoalsAndMemories(ctx: HttpRouterContext, url: URL, request: Request): Promise<Response | null> {
  if (url.pathname === "/api/goals/draft" && request.method === "POST") {
    const parsed = await ctx.parseJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const body = (parsed.value && typeof parsed.value === "object" && !Array.isArray(parsed.value))
      ? (parsed.value as Record<string, unknown>) : {};
    const prompt = asString(body.prompt).trim();
    if (!prompt) return jsonResponse({ error: "请输入目标描述后再生成计划草案" }, 400);
    const threadId = typeof body.threadId === "string" && body.threadId.trim() ? body.threadId.trim() : undefined;
    if (threadId) {
      return ctx.draftGoalWithAi(prompt, threadId);
    }
    const draft: GoalDraftResponse = parseGoalDraftFromPrompt(prompt);
    return jsonResponse({ draft, source: "heuristic" });
  }
  if (url.pathname === "/api/goals" && request.method === "GET") {
    return jsonResponse({ goals: ctx.goals(url.searchParams.get("thread") ?? undefined) });
  }
  if (url.pathname === "/api/goals" && request.method === "POST") {
    const parsed = await ctx.parseJsonBody(request);
    return parsed.ok ? ctx.createGoal(parsed.value) : parsed.response;
  }
  const stepInstructionMatch = url.pathname.match(/^\/api\/goals\/([^/]+)\/steps\/([^/]+)\/instructions$/);
  if (stepInstructionMatch && request.method === "POST") {
    const parsed = await ctx.parseJsonBody(request);
    if (!parsed.ok) return parsed.response;
    return ctx.addStepInstruction(decodeURIComponent(stepInstructionMatch[1]!), decodeURIComponent(stepInstructionMatch[2]!), parsed.value);
  }
  const goalMatch = url.pathname.match(/^\/api\/goals\/([^/]+)(?:\/(retry|replan|cancel|review|plan))?$/);
  if (goalMatch) {
    const goalId = decodeURIComponent(goalMatch[1]!);
    const action = goalMatch[2];
    if (!action && request.method === "GET") {
      const goal = ctx.goal(goalId);
      return goal ? jsonResponse({ goal }) : jsonResponse({ error: "目标不存在" }, 404);
    }
    if (request.method === "POST") {
      if (action === "cancel") return ctx.cancelGoal(goalId);
      if (action === "retry" || action === "replan" || action === "review" || action === "plan") {
        const parsed = await ctx.parseJsonBody(request);
        if (!parsed.ok) return parsed.response;
        if (action === "retry") return ctx.retryGoal(goalId, parsed.value);
        if (action === "replan") return ctx.replanGoal(goalId, parsed.value);
        if (action === "review") return ctx.reviewGoal(goalId, parsed.value);
        if (action === "plan") return ctx.planDecision(goalId, parsed.value);
      }
    }
  }
  if (url.pathname === "/api/memories" && request.method === "GET") {
    const threadId = url.searchParams.get("thread");
    const botId = url.searchParams.get("bot");
    if (url.searchParams.get("proposed") === "1") {
      if (botId && !ctx.botById(botId)) return jsonResponse({ error: "机器人不存在" }, 404);
      return jsonResponse({ memories: ctx.proposedMemories(botId ?? undefined) });
    }
    if (threadId) {
      if (!ctx.thread(threadId)) return jsonResponse({ error: "会话不存在" }, 404);
      return jsonResponse({ memories: ctx.memoriesForThread(threadId) });
    }
    if (botId && !ctx.botById(botId)) return jsonResponse({ error: "机器人不存在" }, 404);
    return jsonResponse({ memories: ctx.memories(botId ?? undefined) });
  }
  if (url.pathname === "/api/memories" && request.method === "POST") return ctx.createMemory(await request.json());
  const memorySupersedeMatch = url.pathname.match(/^\/api\/memories\/([^/]+)\/supersede$/);
  if (memorySupersedeMatch && request.method === "POST") {
    return ctx.supersedeMemory(decodeURIComponent(memorySupersedeMatch[1]!), await request.json());
  }
  const memoryDecisionMatch = url.pathname.match(/^\/api\/memories\/([^/]+)\/decision$/);
  if (memoryDecisionMatch && request.method === "POST") {
    return ctx.decideMemory(decodeURIComponent(memoryDecisionMatch[1]!), await request.json());
  }
  const memoryMatch = url.pathname.match(/^\/api\/memories\/([^/]+)$/);
  if (memoryMatch) {
    const memoryId = decodeURIComponent(memoryMatch[1]!);
    if (request.method === "PATCH") return ctx.updateMemory(memoryId, await request.json());
    if (request.method === "DELETE") return ctx.deleteMemory(memoryId);
  }
  if (url.pathname === "/api/metrics" && request.method === "GET") return jsonResponse({ metrics: ctx.goalMetrics() });
  return null;
}

async function routeRoutinesAndRooms(ctx: HttpRouterContext, url: URL, request: Request): Promise<Response | null> {
  if (url.pathname === "/api/routines" && request.method === "GET") return jsonResponse({ routines: ctx.routines() });
  if (url.pathname === "/api/routines" && request.method === "POST") return ctx.createRoutine(await request.json());
  if (url.pathname === "/api/routines/catchup" && request.method === "POST") {
    await ctx.alarm();
    return jsonResponse({ ok: true });
  }
  const routineActionMatch = url.pathname.match(/^\/api\/routines\/([^/]+)\/(runs|run)$/);
  if (routineActionMatch) {
    const id = decodeURIComponent(routineActionMatch[1]!);
    const action = routineActionMatch[2];
    const row = ctx.one("SELECT * FROM routines WHERE id = ?", id);
    if (!row) return jsonResponse({ error: "定时任务不存在" }, 404);
    if (action === "runs" && request.method === "GET") return jsonResponse({ runs: ctx.routineRuns(id) });
    if (action === "run" && request.method === "POST") {
      const updated = await ctx.runRoutineNow(id);
      return jsonResponse({ routine: updated ?? ctx.routineFromRow(row) });
    }
  }
  const routineMatch = url.pathname.match(/^\/api\/routines\/([^/]+)$/);
  if (routineMatch && request.method === "DELETE") {
    const id = decodeURIComponent(routineMatch[1]!);
    const row = ctx.one("SELECT * FROM routines WHERE id = ?", id);
    if (!row) return jsonResponse({ error: "定时任务不存在" }, 404);
    ctx.sql.exec("DELETE FROM routine_runs WHERE routine_id = ?", id);
    ctx.sql.exec("DELETE FROM routines WHERE id = ?", id);
    await ctx.scheduleAlarm();
    ctx.syncFolderWatchers();
    ctx.publish("routine.deleted", { routineId: id });
    return jsonResponse({ deleted: id });
  }
  if (routineMatch && request.method === "PATCH") {
    const body = await request.json() as { enabled?: boolean; runAt?: number };
    const id = decodeURIComponent(routineMatch[1]!);
    const row = ctx.one("SELECT * FROM routines WHERE id = ?", id);
    if (!row) return jsonResponse({ error: "定时任务不存在" }, 404);
    if (typeof body.enabled !== "boolean") return jsonResponse({ error: "enabled 必须为布尔值" }, 400);
    const isFolder = row.trigger_type === "folder";
    const scheduleMode = row.schedule_mode === "once" ? "once" : "cron";
    let next = 0;
    if (body.enabled && !isFolder) {
      if (scheduleMode === "once") {
        const candidate = typeof body.runAt === "number" && Number.isFinite(body.runAt) ? body.runAt : asNumber(row.run_at);
        if (!candidate || candidate <= Date.now()) {
          return jsonResponse({ error: "单次任务预设时间已过，请重新设定时间或点击「立即运行」" }, 400);
        }
        next = candidate;
      } else {
        next = nextFlexibleRunAt(asString(row.cron), asString(row.timezone), Date.now());
      }
    } else if (!isFolder) {
      next = asNumber(row.next_run_at);
    }
    ctx.sql.exec("UPDATE routines SET enabled = ?, next_run_at = ? WHERE id = ?", body.enabled ? 1 : 0, next, id);
    await ctx.scheduleAlarm();
    ctx.syncFolderWatchers();
    const routine = ctx.routineFromRow(ctx.one("SELECT * FROM routines WHERE id = ?", id)!);
    ctx.publish("routine.upsert", { routine });
    return jsonResponse({ routine });
  }
  if (url.pathname === "/api/rooms" && request.method === "GET") return jsonResponse({ rooms: ctx.rooms() });
  if (url.pathname === "/api/rooms" && request.method === "POST") return ctx.createRoom(await request.json());
  const roomDeleteMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)$/);
  if (roomDeleteMatch && request.method === "DELETE") {
    return ctx.deleteRoom(decodeURIComponent(roomDeleteMatch[1]!));
  }
  const roomContinueMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/rounds\/continue$/);
  if (roomContinueMatch && request.method === "POST") {
    const parsed = await ctx.parseJsonBody(request);
    if (!parsed.ok) return parsed.response;
    return ctx.continueRoomRounds(decodeURIComponent(roomContinueMatch[1]!), parsed.value);
  }
  const topicMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/topics\/([^/]+)$/);
  if (topicMatch && request.method === "PATCH") {
    const parsed = await ctx.parseJsonBody(request);
    if (!parsed.ok) return parsed.response;
    return ctx.updateRoomTopic(decodeURIComponent(topicMatch[1]!), decodeURIComponent(topicMatch[2]!), parsed.value);
  }
  const roomSegmentMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/messages\/([^/]+)\/segment$/);
  if (roomSegmentMatch && request.method === "GET") {
    const roomId = decodeURIComponent(roomSegmentMatch[1]!);
    const messageId = decodeURIComponent(roomSegmentMatch[2]!);
    const botId = url.searchParams.get("botId") ?? "";
    const offsetRaw = url.searchParams.get("offset");
    const lengthRaw = url.searchParams.get("length");
    return ctx.readRoomMessageSegment(
      roomId,
      botId,
      messageId,
      offsetRaw === null ? undefined : Number(offsetRaw),
      lengthRaw === null ? undefined : Number(lengthRaw),
    );
  }
  const roomSettingsMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/(settings|topics|workspace)$/);
  if (roomSettingsMatch) {
    const [, encodedId, action] = roomSettingsMatch;
    const id = decodeURIComponent(encodedId!);
    const expectedMethod = action === "topics" ? "POST" : "PATCH";
    if (request.method === expectedMethod) {
      const parsed = await ctx.parseJsonBody(request);
      if (!parsed.ok) return parsed.response;
      if (action === "workspace") return ctx.setRoomWorkspace(id, parsed.value);
      return action === "settings" ? ctx.updateRoomSettings(id, parsed.value) : ctx.createRoomTopic(id, parsed.value);
    }
  }
  const roomCoordinatorMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/coordinator$/);
  if (roomCoordinatorMatch && request.method === "PATCH") {
    let body: unknown;
    try { body = await request.json(); } catch { return ctx.roomError(400, "INVALID_COORDINATOR", "请求体格式无效"); }
    return ctx.changeRoomCoordinator(decodeURIComponent(roomCoordinatorMatch[1]!), body);
  }
  const roomMemberMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/members(?:\/([^/]+))?$/);
  if (roomMemberMatch) {
    const roomId = decodeURIComponent(roomMemberMatch[1]!);
    const botId = roomMemberMatch[2] ? decodeURIComponent(roomMemberMatch[2]) : undefined;
    if (botId && request.method === "DELETE") return ctx.removeRoomMember(roomId, botId);
    if (!botId && request.method === "POST") return ctx.addRoomMember(roomId, await request.json());
  }
  return null;
}

async function handlePatchThread(ctx: HttpRouterContext, threadId: string, request: Request): Promise<Response> {
  const body = await request.json() as {
    model?: string; title?: string; effort?: string | null;
    followsBotModel?: boolean; modelOverride?: string | null;
    updateBotDefault?: boolean; archived?: boolean; cwd?: string | null;
    refDirs?: unknown; autoApprove?: boolean; quickStarts?: unknown;
  };
  const current = ctx.thread(threadId);
  if (!current) return jsonResponse({ error: "会话不存在" }, 404);
  if (current.activeTurnId || ctx.hasQueuedTurns(threadId)) {
    const onlyToggleAutoApprove =
      body.autoApprove !== undefined &&
      body.model === undefined &&
      body.modelOverride === undefined &&
      body.followsBotModel === undefined &&
      body.archived === undefined &&
      body.cwd === undefined &&
      body.refDirs === undefined &&
      body.title === undefined &&
      body.effort === undefined;
    if (!onlyToggleAutoApprove) {
      return jsonResponse({ error: "任务运行或排队中，暂不能修改会话" }, 409);
    }
  }
  if (body.archived !== undefined && typeof body.archived !== "boolean") return jsonResponse({ error: "archived 必须是布尔值" }, 400);
  if (body.autoApprove !== undefined && typeof body.autoApprove !== "boolean") return jsonResponse({ error: "autoApprove 必须是布尔值" }, 400);
  if (body.archived !== undefined && current.kind === "lane") return jsonResponse({ error: "协作泳道会话不能归档" }, 400);
  if (body.cwd !== undefined && body.cwd !== null && (typeof body.cwd !== "string" || body.cwd.trim().length > 500)) {
    return jsonResponse({ error: "会话工作目录格式无效" }, 400);
  }
  let nextQuickStarts: string[] | undefined;
  if (body.quickStarts !== undefined) {
    if (body.quickStarts === null) nextQuickStarts = [];
    else if (Array.isArray(body.quickStarts)) {
      nextQuickStarts = body.quickStarts
        .filter((q): q is string => typeof q === "string" && Boolean(q.trim()))
        .slice(0, 6)
        .map((q) => q.trim().slice(0, 120));
    } else return jsonResponse({ error: "quickStarts 格式无效" }, 400);
  }
  let nextRefDirs: string[] | undefined;
  if (body.refDirs !== undefined) {
    if (!Array.isArray(body.refDirs)) return jsonResponse({ error: "refDirs 必须是目录数组" }, 400);
    const dedup = new Set<string>();
    for (const item of body.refDirs) {
      if (typeof item !== "string" || item.includes("\0")) return jsonResponse({ error: "参考目录格式无效" }, 400);
      const trimmed = item.trim();
      if (!trimmed) continue;
      if (trimmed.length > 1000) return jsonResponse({ error: "参考目录路径过长" }, 400);
      dedup.add(trimmed);
      if (dedup.size > 8) return jsonResponse({ error: "单个会话最多绑定 8 个只读参考目录" }, 400);
    }
    nextRefDirs = [...dedup];
  }
  const nextCwd = body.cwd === undefined ? current.cwd : (body.cwd === null || !body.cwd.trim() ? undefined : body.cwd.trim());
  const cwdChanged = body.cwd !== undefined && (nextCwd ?? "") !== (current.cwd ?? "");
  if (current.kind === "room" && body.cwd !== undefined && nextCwd) {
    const rejected = await ctx.validateRoomWorkspace(nextCwd);
    if (rejected) return rejected;
    const latest = ctx.thread(threadId);
    if (!latest) return jsonResponse({ error: "会话不存在" }, 404);
    if (latest.updatedAt !== current.updatedAt || latest.cwd !== current.cwd || latest.activeTurnId || ctx.hasQueuedTurns(threadId)) {
      return jsonResponse({ error: "验证期间群话题状态发生变化，请重新应用目录。" }, 409);
    }
  }
  if (
    (body.archived !== undefined || body.cwd !== undefined || body.refDirs !== undefined || body.autoApprove !== undefined || nextQuickStarts !== undefined)
    && body.model === undefined && body.modelOverride === undefined && body.followsBotModel === undefined
    && body.updateBotDefault === undefined && body.title === undefined && body.effort === undefined
  ) {
    const now = Date.now();
    const sets: string[] = ["updated_at = ?"];
    const params: unknown[] = [now];
    if (body.archived !== undefined) { sets.push("archived_at = ?"); params.push(body.archived ? now : null); }
    if (body.autoApprove !== undefined) { sets.push("auto_approve = ?"); params.push(body.autoApprove ? 1 : 0); }
    if (nextQuickStarts !== undefined) {
      sets.push("quick_starts_json = ?");
      params.push(nextQuickStarts.length > 0 ? JSON.stringify(nextQuickStarts) : null);
    }
    if (body.cwd !== undefined) {
      sets.push("cwd = ?");
      params.push(nextCwd ?? null);
      if (cwdChanged) sets.push("acp_session_id = NULL");
    }
    if (nextRefDirs !== undefined) {
      sets.push("ref_dirs_json = ?");
      params.push(nextRefDirs.length > 0 ? JSON.stringify(nextRefDirs) : null);
    }
    params.push(threadId);
    ctx.sql.exec(`UPDATE threads SET ${sets.join(", ")} WHERE id = ?`, ...params);
    const thread = ctx.thread(threadId)!;
    ctx.publish("thread.upsert", { thread });
    if (thread.roomId) {
      const room = ctx.rooms().find((r) => r.id === thread.roomId);
      if (room) ctx.publish("room.upsert", { room });
    }
    return jsonResponse({ thread });
  }
  if (body.followsBotModel !== undefined && typeof body.followsBotModel !== "boolean") {
    return jsonResponse({ error: "followsBotModel 必须是布尔值", code: "INVALID_SCOPE" }, 400);
  }
  if (body.effort !== undefined && body.effort !== null && (typeof body.effort !== "string" || !body.effort.trim() || body.effort.length > 40)) {
    return jsonResponse({ error: "推理档位无效", code: "INVALID_EFFORT" }, 400);
  }
  const requestedModel = typeof body.model === "string" ? normalizeLegacyModelId(body.model.trim()) : undefined;
  const requestedOverride = body.modelOverride === null ? "" : typeof body.modelOverride === "string" ? normalizeLegacyModelId(body.modelOverride.trim()) : undefined;
  const updateBotDefault = body.updateBotDefault === true;
  let wantFollow = body.followsBotModel === true
    || updateBotDefault
    || (body.followsBotModel === undefined && requestedModel === undefined && requestedOverride === undefined && current.followsBotModel !== false);
  let candidate = wantFollow ? "" : (requestedModel ?? requestedOverride ?? current.modelOverride ?? "");
  if (!wantFollow && requestedModel !== undefined) {
    const botModel = ctx.botModelForThread(current.botId) || "";
    const effortSame = body.effort === undefined || (body.effort ?? null) === (current.effort ?? null);
    if (botModel && normalizeLegacyModelId(requestedModel) === normalizeLegacyModelId(botModel) && effortSame) {
      wantFollow = true;
      candidate = "";
    }
  }
  let updatedBot: BotInfo | undefined;
  if (updateBotDefault) {
    const target = (requestedModel ?? requestedOverride ?? current.modelOverride ?? "").trim();
    if (!target) return jsonResponse({ error: "缺少要提升为机器人默认的模型", code: "INVALID_SCOPE" }, 400);
    const botRecord = ctx.botById(current.botId);
    if (!botRecord) return jsonResponse({ error: "会话绑定的机器人不存在", code: "BOT_NOT_FOUND" }, 404);
    if (target !== botRecord.model && !ctx.isSelectableModel(target)) return jsonResponse({ error: "模型不在当前可用目录里" }, 400);
    ctx.sql.exec("UPDATE bots SET model = ? WHERE id = ?", target, botRecord.id);
    updatedBot = ctx.botById(botRecord.id);
    if (updatedBot) {
      ctx.publish("bot.upsert", { bot: updatedBot });
      for (const row of ctx.query(
        "SELECT id FROM threads WHERE bot_id = ? AND id <> ? AND (follows_bot_model = 1 OR follows_bot_model IS NULL)",
        botRecord.id, threadId,
      )) {
        const followed = ctx.thread(asString(row.id));
        if (followed) ctx.publish("thread.upsert", { thread: followed });
      }
    }
  }
  if (!wantFollow && !candidate) return jsonResponse({ error: "缺少要覆盖的模型", code: "INVALID_SCOPE" }, 400);
  if (candidate && candidate !== current.model && !ctx.isSelectableModel(candidate)) return jsonResponse({ error: "模型不在当前可用列表中" }, 400);
  const nextModel = wantFollow ? (ctx.botModelForThread(current.botId) || ctx.defaultModelFallback()) : candidate;
  const modelChanged = nextModel !== current.model;
  const catalogEfforts = ctx.engine().models.find((model) => model.id === nextModel)?.efforts;
  const requestedEffort = body.effort === null
    ? undefined
    : typeof body.effort === "string" ? body.effort.trim() : modelChanged ? undefined : current.effort;
  if (requestedEffort && catalogEfforts && catalogEfforts.length > 0 && !catalogEfforts.some((option) => option.value === requestedEffort)) {
    return jsonResponse({ error: `模型 ${nextModel} 不支持档位 ${requestedEffort}，请重新选择`, code: "EFFORT_UNSUPPORTED", efforts: catalogEfforts }, 409);
  }
  const clearAcpSession = cwdChanged || (modelChanged && (isDirectModelReference(current.model) || isDirectModelReference(nextModel)));
  const archivedSql = body.archived === undefined ? "" : ", archived_at = ?";
  const archivedParams = body.archived === undefined ? [] : [body.archived ? Date.now() : null];
  const cwdSql = body.cwd === undefined ? "" : ", cwd = ?";
  const cwdParams = body.cwd === undefined ? [] : [nextCwd ?? null];
  ctx.sql.exec(
    clearAcpSession
      ? `UPDATE threads SET model = ?, follows_bot_model = ?, model_override = ?, title = ?, effort = ?, acp_session_id = NULL${archivedSql}${cwdSql}, updated_at = ? WHERE id = ?`
      : `UPDATE threads SET model = ?, follows_bot_model = ?, model_override = ?, title = ?, effort = ?${archivedSql}${cwdSql}, updated_at = ? WHERE id = ?`,
    nextModel, wantFollow ? 1 : 0, wantFollow ? null : nextModel, body.title?.trim() || current.title,
    requestedEffort ?? null, ...archivedParams, ...cwdParams, Date.now(), threadId,
  );
  const thread = ctx.thread(threadId)!;
  ctx.publish("thread.upsert", { thread });
  return jsonResponse({ thread, ...(updatedBot ? { bot: updatedBot } : {}) });
}

async function routeThreads(ctx: HttpRouterContext, url: URL, request: Request): Promise<Response | null> {
  if (url.pathname === "/api/threads" && request.method === "POST") {
    let body: Record<string, unknown> = {};
    try {
      const parsed = await request.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
    } catch {
      // 空请求体沿用默认 bot，兼容旧客户端。
    }
    if (body.botId !== undefined && (typeof body.botId !== "string" || !body.botId)) return jsonResponse({ error: "机器人 ID 无效" }, 400);
    if (body.cwd !== undefined && (typeof body.cwd !== "string" || body.cwd.trim().length > 500)) return jsonResponse({ error: "工作目录格式无效" }, 400);
    const cwd = typeof body.cwd === "string" && body.cwd.trim() ? body.cwd.trim() : undefined;
    const thread = ctx.createThread(body.botId as string | undefined, cwd ? { cwd } : undefined);
    if (!thread) return jsonResponse({ error: "机器人不存在，拒绝创建会话" }, 404);
    return jsonResponse({ thread }, 201);
  }
  if (url.pathname === "/api/inbox" && request.method === "GET") return jsonResponse(ctx.inboxData());
  if (url.pathname === "/api/threads/search" && request.method === "GET") {
    const q = url.searchParams.get("q") ?? "";
    const includeArchived = url.searchParams.get("includeArchived") === "1" || url.searchParams.get("includeArchived") === "true";
    return jsonResponse({ hits: ctx.searchThreads(q, includeArchived) });
  }
  const threadMatch = url.pathname.match(/^\/api\/threads\/([^/]+)(\/messages|\/interrupt|\/steer|\/queue\/resume|\/context|\/trace|\/bot-tasks|\/fork|\/changes\/revert|\/changes\/commit|\/changes\/draft-commit|\/changes|\/review-changes|\/team-changes)?$/);
  if (!threadMatch) return null;
  const threadId = decodeURIComponent(threadMatch[1]!);
  const action = threadMatch[2];
  if (!action && request.method === "DELETE") return ctx.deleteThread(threadId);
  if (action === "/fork" && request.method === "POST") {
    const parsedBody = await ctx.parseJsonBody(request);
    return parsedBody.ok ? ctx.forkThread(threadId, parsedBody.value) : parsedBody.response;
  }
  if (action === "/changes" && request.method === "GET") return ctx.threadChanges(threadId);
  if (action === "/changes/revert" && request.method === "POST") {
    const parsedBody = await ctx.parseJsonBody(request);
    return parsedBody.ok ? ctx.revertThreadChange(threadId, parsedBody.value) : parsedBody.response;
  }
  if (action === "/changes/commit" && request.method === "POST") {
    const parsedBody = await ctx.parseJsonBody(request);
    return parsedBody.ok ? ctx.commitThreadChanges(threadId, parsedBody.value) : parsedBody.response;
  }
  if (action === "/changes/draft-commit" && request.method === "POST") {
    const parsedBody = await ctx.parseJsonBody(request);
    return parsedBody.ok ? ctx.draftThreadCommitMessage(threadId, parsedBody.value) : parsedBody.response;
  }
  if (action === "/review-changes" && request.method === "POST") {
    const parsedBody = await ctx.parseJsonBody(request);
    return parsedBody.ok ? ctx.reviewThreadChanges(threadId, parsedBody.value) : parsedBody.response;
  }
  if (action === "/team-changes" && request.method === "GET") {
    return jsonResponse({ receipts: ctx.teamChanges(threadId) });
  }
  if (action === "/bot-tasks" && request.method === "GET") return jsonResponse({ tasks: ctx.botTasksForThread(threadId) });
  if (action === "/context" && request.method === "GET") {
    const thread = ctx.thread(threadId);
    if (!thread) return jsonResponse({ error: "会话不存在" }, 404);
    const turns = ctx.query("SELECT * FROM turns WHERE thread_id = ? ORDER BY created_at, id", threadId).map((row) => ctx.turnFromRow(row));
    return jsonResponse({ thread, turns });
  }
  if (!action && request.method === "PATCH") return handlePatchThread(ctx, threadId, request);
  if (action === "/messages" && request.method === "GET") {
    const thread = ctx.thread(threadId);
    if (!thread) return jsonResponse({ error: "会话不存在" }, 404);
    const paged = url.searchParams.get("page") === "1";
    if (paged && url.searchParams.has("before")) {
      const id = url.searchParams.get("before");
      const time = Number(url.searchParams.get("time"));
      if (!id || !url.searchParams.has("time") || !Number.isSafeInteger(time)) {
        return jsonResponse({ error: "Invalid history cursor" }, 400);
      }
      return jsonResponse(messagePage(ctx, threadId, { time, id }));
    }
    const blockedTurn = ctx.queueBlockedTurn(threadId);
    const browserSession = ctx.browserSessionForThread(threadId);
    return jsonResponse({
      ...(paged ? messagePage(ctx, threadId) : { messages: ctx.messages(threadId) }),
      approvals: ctx.approvals(threadId),
      activeTurn: thread.activeTurnId ? ctx.turn(thread.activeTurnId) : undefined,
      latestTurn: ctx.latestTurn(threadId),
      turns: ctx.turns(threadId),
      queuedTurns: ctx.queuedTurns(threadId),
      ...(blockedTurn ? { queueBlockedTurn: blockedTurn } : {}),
      ...(browserSession ? { browserSession } : {}),
      teamChanges: ctx.teamChanges(threadId),
      traces: ctx.traces(threadId),
    });
  }
  if (action === "/trace" && request.method === "GET") {
    const thread = ctx.thread(threadId);
    if (!thread) return jsonResponse({ error: "会话不存在" }, 404);
    const turnId = url.searchParams.get("turn");
    if (turnId) {
      const trace = ctx.traceForTurn(turnId);
      if (!trace || trace.threadId !== threadId) return jsonResponse({ error: "执行记录不存在" }, 404);
      return jsonResponse({ trace });
    }
    return jsonResponse({ traces: ctx.traces(threadId) });
  }
  if (action === "/messages" && request.method === "POST") {
    const parsedBody = await ctx.parseJsonBody(request);
    return parsedBody.ok ? ctx.handlePostThreadMessage(threadId, parsedBody.value) : parsedBody.response;
  }
  if (action === "/queue/resume" && request.method === "POST") return ctx.resumeBlockedQueue(threadId);
  if (action === "/interrupt" && request.method === "POST") return ctx.interruptThread(threadId);
  if (action === "/steer" && request.method === "POST") {
    const parsedBody = await ctx.parseJsonBody(request);
    return parsedBody.ok ? ctx.steerThread(threadId, parsedBody.value) : parsedBody.response;
  }
  return null;
}

async function routeApprovalsModelsAndEcosystem(ctx: HttpRouterContext, url: URL, request: Request): Promise<Response | null> {
  const botTaskCancelMatch = url.pathname.match(/^\/api\/bot-tasks\/([^/]+)\/cancel$/);
  if (botTaskCancelMatch && request.method === "POST") {
    const task = ctx.cancelBotTask(decodeURIComponent(botTaskCancelMatch[1]!));
    return task ? jsonResponse({ task }) : jsonResponse({ error: "异步任务不存在", code: "BOT_TASK_NOT_FOUND" }, 404);
  }
  if (url.pathname === "/api/browser-sessions/interact" && request.method === "POST") {
    const parsed = await ctx.parseJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const record = parsed.value && typeof parsed.value === "object" && !Array.isArray(parsed.value)
      ? parsed.value as Record<string, unknown>
      : {};
    const turnId = asString(record.turnId).trim();
    const threadId = asString(record.threadId).trim();
    if ((!turnId && !threadId) || !isValidBrowserRemoteInput(record.input)) {
      return jsonResponse({ error: "受控浏览器交互参数无效", code: "INVALID_BROWSER_INTERACT" }, 400);
    }
    const turn = turnId ? ctx.turn(turnId) : undefined;
    const primaryId = ctx.primaryDaemonId();
    const target = turn?.daemonId && turn.connectionEpoch !== undefined
      ? { daemonId: turn.daemonId, connectionEpoch: turn.connectionEpoch }
      : primaryId
        ? { daemonId: primaryId }
        : undefined;
    const resolvedTurnId = turnId || `preview:${threadId}`;
    let sent = target
      ? ctx.sendToDaemon(
        { type: "browser.interact", turnId: resolvedTurnId, ...(threadId ? { threadId } : {}), input: record.input },
        target,
      )
      : false;
    if (!sent && primaryId && target?.daemonId !== primaryId) {
      sent = ctx.sendToDaemon(
        { type: "browser.interact", turnId: resolvedTurnId, ...(threadId ? { threadId } : {}), input: record.input },
        { daemonId: primaryId },
      );
    }
    if (!sent) return jsonResponse({ error: "执行端离线，无法操作受控浏览器", code: "DAEMON_UNAVAILABLE" }, 503);
    return jsonResponse({ ok: true, turnId: resolvedTurnId });
  }
  const browserHitlMatch = url.pathname.match(/^\/api\/browser-sessions\/([^/]+)\/decision$/);
  if (browserHitlMatch && request.method === "POST") {
    const pauseId = decodeURIComponent(browserHitlMatch[1]!);
    const parsed = await ctx.parseJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const record = parsed.value && typeof parsed.value === "object" && !Array.isArray(parsed.value)
      ? parsed.value as Record<string, unknown>
      : {};
    const turnId = asString(record.turnId).trim();
    const action = record.action === "resume" || record.action === "cancel" || record.action === "open_visible" ? record.action : undefined;
    if (!turnId || !action) return jsonResponse({ error: "受控浏览器接管参数无效", code: "INVALID_BROWSER_HITL" }, 400);
    const turn = ctx.turn(turnId);
    const target = turn?.daemonId && turn.connectionEpoch !== undefined
      ? { daemonId: turn.daemonId, connectionEpoch: turn.connectionEpoch }
      : (action === "open_visible" && ctx.primaryDaemonId() ? { daemonId: ctx.primaryDaemonId()! } : undefined);
    if (!target) {
      return jsonResponse({ error: "目标受控浏览器轮次不存在或未绑定执行端", code: "BROWSER_TURN_UNAVAILABLE" }, 409);
    }
    const sent = ctx.sendToDaemon(
      { type: "browser.hitl.action", pauseId, turnId, action },
      target,
    );
    if (!sent) return jsonResponse({ error: "执行端连接已断开，无法通知受控浏览器继续", code: "DAEMON_UNAVAILABLE" }, 503);
    return jsonResponse({ ok: true });
  }
  const approvalMatch = url.pathname.match(/^\/api\/approvals\/([^/]+)$/);
  if (approvalMatch && request.method === "POST") {
    const body = await request.json() as { decision?: "allow" | "always" | "deny"; expectedVersion?: unknown; grantScope?: unknown };
    if (!body.decision || !["allow", "always", "deny"].includes(body.decision)) {
      return jsonResponse({ error: "无效审批决定", code: "INVALID_DECISION" }, 400);
    }
    if (typeof body.expectedVersion !== "number" || !Number.isInteger(body.expectedVersion) || body.expectedVersion < 0) {
      return jsonResponse({ error: "页面版本过旧，请刷新后重试", code: "CLIENT_OUTDATED" }, 400);
    }
    const grantScope = body.grantScope === "task" || body.grantScope === "bot" || body.grantScope === "room" ? body.grantScope : undefined;
    if (body.grantScope !== undefined && grantScope === undefined) {
      return jsonResponse({ error: "授权范围无效", code: "INVALID_GRANT_SCOPE" }, 400);
    }
    return ctx.answerApproval(decodeURIComponent(approvalMatch[1]!), body.decision, body.expectedVersion, grantScope);
  }
  if (url.pathname === "/api/approval-grants" && request.method === "GET") {
    return jsonResponse({
      grants: ctx.approvalGrants(
        url.searchParams.get("bot") ?? undefined,
        url.searchParams.get("room") ?? undefined,
      ),
    });
  }
  if (url.pathname === "/api/approval-audit" && request.method === "GET") {
    const limit = Number(url.searchParams.get("limit") ?? "100");
    return jsonResponse({ audits: ctx.approvalAudits(Number.isFinite(limit) ? limit : 100) });
  }
  const grantMatch = url.pathname.match(/^\/api\/approval-grants\/([^/]+)$/);
  if (grantMatch && request.method === "DELETE") return ctx.revokeApprovalGrant(decodeURIComponent(grantMatch[1]!));

  if (url.pathname === "/api/models/effort" && request.method === "POST") {
    let body: { model?: unknown };
    try { body = await request.json() as { model?: unknown }; } catch { return jsonResponse({ error: "请求内容无效" }, 400); }
    const model = typeof body.model === "string" ? body.model.trim() : "";
    if (!model || model.length > 300) return jsonResponse({ error: "模型标识无效", code: "INVALID_MODEL" }, 400);
    if (isDirectModelReference(model)) return jsonResponse({ model, status: "unsupported", error: "API 模型不提供 ACP 推理档位" });
    const daemon = ctx.onlineDaemonRows().find((row) => asString(row.daemon_id) === ctx.primaryDaemonId()) ?? ctx.onlineDaemonRows()[0];
    const daemonId = daemon ? asString(daemon.daemon_id) : "";
    const connectionEpoch = daemon ? asNumber(daemon.connection_epoch) : 0;
    if (!daemonId || !connectionEpoch) return jsonResponse({ error: "本地执行机离线，暂时无法探测模型档位", code: "DAEMON_OFFLINE" }, 503);
    const requestId = crypto.randomUUID();
    const sent = ctx.sendToDaemon({ type: "model.config.request", requestId, model }, { daemonId, connectionEpoch });
    if (!sent) return jsonResponse({ error: "模型档位探测未能送达本地执行机", code: "DAEMON_UNAVAILABLE" }, 503);
    const reply = await new Promise<Extract<DaemonToCloud, { type: "model.config.response" }>>((resolve) => {
      const timer = setTimeout(() => {
        ctx.modelConfigWaits.delete(requestId);
        resolve({ type: "model.config.response", requestId, model, status: "error", error: "模型档位探测超时（12 秒）" });
      }, 12_000);
      ctx.modelConfigWaits.set(requestId, { resolve, timer });
    });
    ctx.modelConfigWaits.delete(requestId);
    return jsonResponse({
      model: reply.model,
      status: reply.status,
      ...(reply.efforts ? { efforts: reply.efforts } : {}),
      ...(reply.current ? { current: reply.current } : {}),
      ...(reply.confirmedModel ? { confirmedModel: reply.confirmedModel } : {}),
      ...(reply.error ? { error: reply.error } : {}),
    });
  }
  if (url.pathname === "/api/daemon/status" && request.method === "GET") {
    return jsonResponse({ daemon: ctx.daemonStatus(), engine: ctx.engine() });
  }
  if (url.pathname === "/api/ecosystem" && request.method === "GET") {
    return jsonResponse({ imported: readImportedEcosystem((key) => ctx.metaGet(key)) });
  }
  if (url.pathname === "/api/ecosystem/discover" && request.method === "POST") {
    const daemon = ctx.onlineDaemonRows().find((row) => asString(row.daemon_id) === ctx.primaryDaemonId()) ?? ctx.onlineDaemonRows()[0];
    const daemonId = daemon ? asString(daemon.daemon_id) : "";
    const connectionEpoch = daemon ? asNumber(daemon.connection_epoch) : 0;
    if (!daemonId || !connectionEpoch) return jsonResponse({ error: "本地执行机离线，无法扫描本机 MCP 与 Skills", code: "DAEMON_OFFLINE" }, 503);
    const requestId = crypto.randomUUID();
    const sent = ctx.sendToDaemon({ type: "ecosystem.discover.request", requestId }, { daemonId, connectionEpoch });
    if (!sent) return jsonResponse({ error: "生态扫描请求未能送达本地执行机", code: "DAEMON_UNAVAILABLE" }, 503);
    const reply = await new Promise<{ result: EcosystemDiscoveryResult; error?: string }>((resolve) => {
      const timer = setTimeout(() => {
        ctx.ecosystemDiscoverWaits.delete(requestId);
        resolve({
          result: { scannedAt: Date.now(), sourcesChecked: ["claude", "codex", "cursor"], mcpServers: [], skills: [] },
          error: "扫描本机配置超时（8 秒）",
        });
      }, 8_000);
      ctx.ecosystemDiscoverWaits.set(requestId, { resolve, timer });
    });
    ctx.ecosystemDiscoverWaits.delete(requestId);
    return jsonResponse({ discovery: reply.result, ...(reply.error ? { error: reply.error } : {}) });
  }
  if (url.pathname === "/api/ecosystem/import" && request.method === "POST") {
    const parsed = await ctx.parseJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const merged = mergeImportedEcosystem((key) => ctx.metaGet(key), (key, value) => ctx.metaSet(key, value), parsed.value);
    return merged.ok ? jsonResponse({ imported: merged.imported }) : jsonResponse({ error: merged.error }, 400);
  }
  const ecosystemDeleteMatch = url.pathname.match(/^\/api\/ecosystem\/(mcp|skill)\/([^/]+)$/);
  if (ecosystemDeleteMatch && request.method === "DELETE") {
    const kind = ecosystemDeleteMatch[1] as "mcp" | "skill";
    const id = decodeURIComponent(ecosystemDeleteMatch[2]!);
    const imported = removeImportedEcosystemItem((key) => ctx.metaGet(key), (key, value) => ctx.metaSet(key, value), kind, id);
    return jsonResponse({ imported });
  }
  const msgReactMatch = url.pathname.match(/^\/api\/messages\/([^/]+)\/react$/);
  if (msgReactMatch && request.method === "POST") {
    const parsed = await ctx.parseJsonBody(request);
    return parsed.ok ? ctx.reactToMessage(decodeURIComponent(msgReactMatch[1]!), parsed.value) : parsed.response;
  }
  const msgPinMatch = url.pathname.match(/^\/api\/messages\/([^/]+)\/pin$/);
  if (msgPinMatch && request.method === "POST") {
    const parsed = await ctx.parseJsonBody(request);
    return parsed.ok ? ctx.pinMessage(decodeURIComponent(msgPinMatch[1]!), parsed.value) : parsed.response;
  }
  const teamUndoMatch = url.pathname.match(/^\/api\/team-changes\/([^/]+)\/undo$/);
  if (teamUndoMatch && request.method === "POST") {
    return ctx.undoTeamChange(decodeURIComponent(teamUndoMatch[1]!));
  }
  if (url.pathname === "/api/workspace-checks" && request.method === "GET") {
    return ctx.getWorkspaceChecks(url.searchParams.get("cwd") ?? "");
  }
  if (url.pathname === "/api/workspace-checks" && (request.method === "PUT" || request.method === "PATCH")) {
    const parsed = await ctx.parseJsonBody(request);
    return parsed.ok ? ctx.saveWorkspaceChecks(parsed.value) : parsed.response;
  }
  if (url.pathname === "/api/ecosystem/sessions" && request.method === "GET") {
    return ctx.listExternalSessions();
  }
  if (url.pathname === "/api/ecosystem/sessions/import" && request.method === "POST") {
    const parsed = await ctx.parseJsonBody(request);
    return parsed.ok ? ctx.importExternalSession(parsed.value) : parsed.response;
  }
  if (url.pathname === "/api/ecosystem/sessions/import-archive" && request.method === "POST") {
    const parsed = await ctx.parseJsonBody(request);
    return parsed.ok ? ctx.importExternalSessionArchive(parsed.value) : parsed.response;
  }
  return null;
}

async function routeWebhooksOnly(ctx: HttpRouterContext, url: URL, request: Request): Promise<Response | null> {
  const webhookMatch = url.pathname.match(/^\/api\/webhooks\/(telegram|feishu|dingtalk|wecom)\/([^/]+)$/);
  if (webhookMatch && (request.method === "POST" || (webhookMatch[1] === "wecom" && request.method === "GET"))) {
    return ctx.handleChannelWebhook(webhookMatch[1] as ChannelKind, decodeURIComponent(webhookMatch[2]!), request);
  }
  return null;
}

async function routeChannels(ctx: HttpRouterContext, url: URL, request: Request): Promise<Response | null> {
  if (url.pathname === "/api/channels" && request.method === "GET") {
    return jsonResponse({ channels: ctx.channels() });
  }
  if (url.pathname === "/api/channels" && request.method === "POST") {
    const parsed = await ctx.parseJsonBody(request);
    return parsed.ok ? ctx.createChannel(parsed.value) : parsed.response;
  }
  const channelTestMatch = url.pathname.match(/^\/api\/channels\/([^/]+)\/test$/);
  if (channelTestMatch && request.method === "POST") {
    const raw = await request.text();
    let parsed: unknown = {};
    if (raw.trim()) {
      try { parsed = JSON.parse(raw); } catch { return jsonResponse({ error: "无效的 JSON 请求体" }, 400); }
    }
    return ctx.testChannelBridge(decodeURIComponent(channelTestMatch[1]!), parsed);
  }
  const channelMatch = url.pathname.match(/^\/api\/channels\/([^/]+)$/);
  if (channelMatch && request.method === "PATCH") {
    const parsed = await ctx.parseJsonBody(request);
    return parsed.ok ? ctx.updateChannel(decodeURIComponent(channelMatch[1]!), parsed.value) : parsed.response;
  }
  if (channelMatch && request.method === "DELETE") {
    return ctx.deleteChannel(decodeURIComponent(channelMatch[1]!));
  }
  return null;
}

export async function dispatchHttpRequest(ctx: HttpRouterContext, request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "OPTIONS") {
    return new Response(null, {
      headers: {
        "access-control-allow-methods": "GET,POST,PATCH,DELETE,OPTIONS",
        "access-control-allow-headers": "content-type,authorization",
      },
    });
  }
  if (url.pathname === "/api/daemon/connect") return ctx.connectDaemon(request);
  if (url.pathname === "/api/events") return ctx.sseResponse(request);
  if (request.headers.get("x-aster-auth") === "webhook") {
    return (await routeWebhooksOnly(ctx, url, request))
      ?? jsonResponse({ error: "外部 Webhook 凭证无权访问此接口" }, 403);
  }
  try {
    return (await routeWebhooksOnly(ctx, url, request))
      ?? (await routeSettingsAndProfiles(ctx, url, request))
      ?? (await routeBotsAndAttachments(ctx, url, request))
      ?? (await routeGoalsAndMemories(ctx, url, request))
      ?? (await routeRoutinesAndRooms(ctx, url, request))
      ?? (await routeChannels(ctx, url, request))
      ?? (await routeThreads(ctx, url, request))
      ?? (await routeApprovalsModelsAndEcosystem(ctx, url, request))
      ?? (await routeAutonomyRequests(ctx, url, request))
      ?? (await routeAgentExtras(ctx, url, request))
      ?? jsonResponse({ error: "Not found" }, 404);
  } catch (error) {
    return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
}
