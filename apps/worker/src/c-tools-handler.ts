import { memoryOrigin, memoryScopeIdentity, isExplicitUserSharedStatement } from "./memory-scope.ts";
import { isDirectModelReference, isValidCToolName, probeSha256Hex as sha256Hex, stableStringify } from "../../../packages/protocol/src/index.ts";
import type {
  ApprovalInfo,
  BotInfo,
  CToolName,
  DaemonStatus,
  DaemonToCloud,
  EngineInfo,
  MemoryInfo,
  ModelOption,
  RoomInfo,
  ServerEvent,
  TeamChangeReceiptInfo,
  ThreadInfo,
  TurnInfo,
} from "../../../packages/protocol/src/index.ts";
import { executeCreateBot, executeDeleteBot, executeAskModel, executeListBots, executeManageRoom } from "./c-tools-rooms.ts";
import { executeCheckBack, executeScheduleRoutine, executeTodoUpdate, executeWaitUntil } from "./c-tools-autonomy.ts";
import { executeManageSkill } from "./c-tools-skills.ts";
import { redactText } from "./trace.ts";
import { asNumber, asString, type Row } from "./do-utils.ts";
import { readHandoffMessageSegment } from "./handoff-store.ts";
import { searchVisibleMemoriesForThread, syncMemorySearchIndex } from "./memory-index.ts";
import { createUserQuestionRecord, waitForUserQuestionAnswer, type UserQuestionWaitEntry } from "./user-questions.ts";

export interface CToolBinding {
  daemonId: string;
  connectionEpoch: number;
}

export interface CToolHostContext {
  sql: SqlStorage;
  one(query: string, ...bindings: unknown[]): Row | undefined;
  query(query: string, ...bindings: unknown[]): Row[];
  runTx<T>(fn: () => T): T;
  turnFromRow(row: Row): TurnInfo;
  thread(id: string): ThreadInfo | undefined;
  cToolNamesForRow(row: Row): CToolName[];
  isRoomMember(roomId: string, botId: string): boolean;
  roomMemberRows(roomId: string): Row[];
  approvalById(approvalId: string): ApprovalInfo | undefined;
  memoriesForThread(threadId: string, executingBotId?: string): MemoryInfo[];
  memory(id: string): MemoryInfo | undefined;
  botTaskByChildTurn(turnId: string): Row | undefined;
  botById(botId: string): BotInfo | undefined;
  allBots(): BotInfo[];
  rooms?: () => RoomInfo[];
  room?: (roomId: string) => RoomInfo | undefined;
  createRoutine?: (body:unknown)=>Promise<Response>;
  runRoutineNow?: (id:string)=>Promise<unknown>;
  syncFolderWatchers?:()=>void;
  createRoom?: (body: unknown) => Response;
  updateRoomSettings?: (roomId: string, body: unknown) => Response;
  createRoomTopic?: (roomId: string, body: unknown) => Response;
  addRoomMember?: (roomId: string, body: unknown) => Response;
  removeRoomMember?: (roomId: string, botId: string) => Response;
  createBot?: (body: unknown) => Response;
  updateBot?: (botId: string, body: unknown) => Response;
  deleteBot?: (botId: string) => Response;
  deleteRoom?: (roomId: string) => Response;
  changeRoomCoordinator?: (roomId:string,body:unknown)=>Response;
  createThread?: (botId?: string, options?: { title?: string; kind?: "direct" | "room" | "lane"; parentThreadId?: string; cwd?: string; model?: string }) => ThreadInfo | undefined;
  startTurn?: (threadId: string, text: string, options?: { mode?: "execute" | "plan" | "learn"; readonly?: boolean; cwd?: string; newSession?: boolean }) => Response;
  availableModels?: () => ModelOption[];
  recordTeamChange?: (input: {
    threadId: string;
    turnId?: string;
    kind: "create_bot" | "delete_bot" | "manage_room";
    action: string;
    targetId: string;
    summary: string;
    undoable?: boolean;
    detail: Record<string, unknown>;
  }) => TeamChangeReceiptInfo;
  awaitTurnCompletion?: (turnId: string, timeoutMs?: number) => Promise<{ status: string; text: string; error?: string }>;
  questionWaits?: Map<string, UserQuestionWaitEntry>;
  engine(): EngineInfo;
  daemonStatus(): DaemonStatus;
  replyToolCall(
    requestId: string,
    binding: CToolBinding,
    payload: { ok: true; result: unknown } | { ok: false; code: string; error: string },
    turnId?: string,
  ): void;
  rejectToolCall(
    message: Extract<DaemonToCloud, { type: "tool.call" }>,
    binding: CToolBinding,
    code: string,
    error: string,
    detail?: Record<string, unknown>,
  ): void;
  recordTrace(turnId: string, key: string, kind: string, payload: Record<string, unknown>, allowTerminal?: boolean): boolean;
  publish(kind: ServerEvent["kind"], payload: Record<string, unknown>, persist?: boolean): void;
  publishBotTask(taskId: string): void;
  scheduleAlarm(): Promise<void>;
}

export interface ValidatedCToolContext {
  turnRow: Row;
  turn: TurnInfo;
  thread: ThreadInfo;
  roomId: string | undefined;
  turnBotId: string;
  sessionId: string;
  args: Record<string, unknown>;
  argsDigest: string;
  startedAt: number;
  approvalId: string;
  finishCall: (status: "completed" | "failed", code: string | null, response: unknown) => void;
}

function replayExistingCall(
  ctx: CToolHostContext,
  message: Extract<DaemonToCloud, { type: "tool.call" }>,
  binding: CToolBinding,
  existingCall: Row,
): void {
  if (asString(existingCall.turn_id) !== message.turnId || asString(existingCall.tool) !== message.tool) {
    ctx.rejectToolCall(message, binding, "TOOL_REQUEST_CONFLICT", "同一工具请求标识不能用于不同调用");
    return;
  }
  const status = asString(existingCall.status);
  if (status === "running") {
    ctx.replyToolCall(message.requestId, binding, { ok: false, code: "TOOL_IN_PROGRESS", error: "同一工具请求正在执行，未重复调用" }, message.turnId);
    return;
  }
  if (status === "failed") {
    ctx.replyToolCall(message.requestId, binding, {
      ok: false,
      code: asString(existingCall.code, "TOOL_FAILED"),
      error: "同一工具请求此前已失败；不会自动重发，请重新发起",
    }, message.turnId);
    return;
  }
  if ((message.tool === "memory_propose" || message.tool === "ask_bot" || message.tool === "manage_room" || message.tool === "delete_bot" || message.tool === "create_bot" || message.tool === "check_back" || message.tool === "wait_until" || message.tool === "schedule_routine" || message.tool === "todo_update" || message.tool === "manage_skill") && existingCall.response_json) {
    let stored: unknown = null;
    try { stored = JSON.parse(asString(existingCall.response_json)); } catch { stored = null; }
    ctx.replyToolCall(message.requestId, binding, stored && typeof stored === "object"
      ? { ok: true, result: stored }
      : { ok: false, code: "TOOL_RESULT_LOST", error: "工具结果记录损坏，未重复执行" }, message.turnId);
    return;
  }
  if (status === "completed") {
    ctx.replyToolCall(message.requestId, binding, {
      ok: false,
      code: "TOOL_RESULT_EXPIRED",
      error: "该工具请求已完成；如需重新搜索，请重新发起并再次确认",
    }, message.turnId);
    return;
  }
  ctx.replyToolCall(message.requestId, binding, {
    ok: false,
    code: "TOOL_RESULT_LOST",
    error: "该工具请求已有记录但结果不可用；不会重复执行，请重新发起",
  }, message.turnId);
}

function claimCToolApproval(
  ctx: CToolHostContext,
  message: Extract<DaemonToCloud, { type: "tool.call" }>,
  binding: CToolBinding,
  threadId: string,
  sessionId: string,
  argsDigest: string,
  startedAt: number,
  hasExistingCall: boolean,
): { ok: true; approvalId: string; superseded: string[] } | { ok: false; code: string; error: string } {
  return ctx.runTx(() => {
    const now = Date.now();
    const allowed = ctx.one(
      `SELECT id FROM approvals
       WHERE turn_id = ? AND tool = ? AND decision = 'allow'
         AND status IN ('dispatching','allowed') AND consumed_at IS NULL AND args_digest = ?
         AND (expires_at IS NULL OR expires_at > ?)
         AND daemon_id = ? AND daemon_generation = ?
         AND EXISTS (SELECT 1 FROM turns t WHERE t.id = approvals.turn_id
           AND t.status IN ('running','waiting_approval') AND t.daemon_id = ? AND t.daemon_generation = ? AND t.session_id = ?)
       ORDER BY created_at DESC LIMIT 1`,
      message.turnId, message.tool, argsDigest, now,
      binding.daemonId, binding.connectionEpoch,
      binding.daemonId, binding.connectionEpoch, sessionId,
    );
    if (!allowed) {
      const sameDigest = ctx.one(
        `SELECT id, status, consumed_at, expires_at FROM approvals
         WHERE turn_id = ? AND tool = ? AND args_digest = ?
         ORDER BY created_at DESC LIMIT 1`,
        message.turnId, message.tool, argsDigest,
      );
      if (sameDigest) {
        if (asNumber(sameDigest.consumed_at, 0) > 0) {
          return { ok: false, code: "APPROVAL_CONSUMED", error: "该工具调用的单次审批已被使用，不会复用旧审批" };
        }
        if (asNumber(sameDigest.expires_at, 0) > 0 && asNumber(sameDigest.expires_at) <= now) {
          return { ok: false, code: "APPROVAL_EXPIRED", error: "该工具调用的单次审批已过期，不会执行" };
        }
        return { ok: false, code: "APPROVAL_REQUIRED", error: "该工具调用尚未获得单次允许，不会执行" };
      }
      const anyAllowed = ctx.one(
        `SELECT id FROM approvals
         WHERE turn_id = ? AND tool = ? AND decision = 'allow' AND status IN ('dispatching','allowed') AND consumed_at IS NULL
         ORDER BY created_at ASC LIMIT 1`,
        message.turnId, message.tool,
      );
      if (anyAllowed) return { ok: false, code: "APPROVAL_MISMATCH", error: "本次调用的参数与该轮的单次审批不一致，不会执行" };
      return { ok: false, code: "APPROVAL_REQUIRED", error: "该工具调用没有对应的单次审批，不会执行" };
    }

    const superseded = ctx.query(
      `SELECT id FROM approvals
       WHERE turn_id = ? AND tool = ? AND args_digest = ? AND id <> ? AND consumed_at IS NULL
         AND status IN ('dispatching','allowed')`,
      message.turnId, message.tool, argsDigest, asString(allowed.id),
    ).map((row) => asString(row.id));

    for (const id of superseded) {
      ctx.sql.exec(
        `UPDATE approvals SET status = 'expired', decision = 'superseded', decided_at = ?, version = version + 1
         WHERE id = ? AND consumed_at IS NULL AND status IN ('dispatching','allowed')`,
        now, id,
      );
    }

    const claimed = ctx.sql.exec(
      `UPDATE approvals SET consumed_at = ?, consumed_by_call_id = ?
       WHERE id = ? AND consumed_at IS NULL AND status IN ('dispatching','allowed')
         AND (expires_at IS NULL OR expires_at > ?)`,
      now, message.requestId, asString(allowed.id), now,
    );
    if (claimed.rowsWritten === 0) {
      return { ok: false, code: "APPROVAL_RACE", error: "单次审批已被另一调用占用，本次不会执行" };
    }

    if (!hasExistingCall) {
      ctx.sql.exec(
        `INSERT INTO tool_calls(id, turn_id, thread_id, tool, status, approval_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'running', ?, ?, ?)`,
        message.requestId, message.turnId, threadId, message.tool, asString(allowed.id), startedAt, startedAt,
      );
    }
    return { ok: true, approvalId: asString(allowed.id), superseded };
  });
}

function validateAndClaimCToolCall(
  ctx: CToolHostContext,
  message: Extract<DaemonToCloud, { type: "tool.call" }>,
  binding: CToolBinding,
): ValidatedCToolContext | null {
  if (typeof message.requestId !== "string" || !message.requestId || message.requestId.length > 128 || /[\r\n\0]/.test(message.requestId)) {
    ctx.replyToolCall(String(message.requestId ?? ""), binding, { ok: false, code: "INVALID_REQUEST_ID", error: "工具请求标识无效" });
    return null;
  }
  if (!isValidCToolName(message.tool)) {
    ctx.rejectToolCall(message, binding, "UNKNOWN_TOOL", "未知工具");
    return null;
  }
  const turnRow = ctx.one("SELECT * FROM turns WHERE id = ?", message.turnId);
  if (!turnRow) { ctx.rejectToolCall(message, binding, "TURN_NOT_FOUND", "工具所属轮次不存在"); return null; }
  const turn = ctx.turnFromRow(turnRow);
  if (!["running", "waiting_approval"].includes(turn.status)) {
    ctx.rejectToolCall(message, binding, "TURN_NOT_ACTIVE", "轮次已结束，工具不会执行");
    return null;
  }
  if (asString(turnRow.daemon_id) !== binding.daemonId || asNumber(turnRow.daemon_generation, -1) !== binding.connectionEpoch) {
    ctx.rejectToolCall(message, binding, "STALE_BINDING", "执行端连接代次已变化，工具不会执行");
    return null;
  }
  const thread = ctx.thread(turn.threadId);
  if (!thread) { ctx.rejectToolCall(message, binding, "THREAD_NOT_FOUND", "工具所属会话不存在"); return null; }
  if (thread.kind !== "direct" && thread.kind !== "room") {
    ctx.rejectToolCall(message, binding, "THREAD_UNSUPPORTED", "该会话类型不提供本机工具");
    return null;
  }
  if (turn.goalId || turn.stepId || !["execute", "learn"].includes(asString(turnRow.mode, "execute"))) {
    ctx.rejectToolCall(message, binding, "SCOPE_UNSUPPORTED", "规划轮或目标步骤不扩大工具授权");
    return null;
  }
  if (!ctx.cToolNamesForRow(turnRow).includes(message.tool)) {
    ctx.rejectToolCall(message, binding, "TOOL_NOT_ALLOWED", "本轮没有授权该工具");
    return null;
  }
  if (thread.kind !== "room" && (message.tool === "ask_bot" || message.tool === "read_handoff")) {
    ctx.rejectToolCall(message, binding, "ROOM_ONLY", "该工具只在房间会话可用");
    return null;
  }
  const roomId = thread.kind === "room" ? thread.roomId : undefined;
  const turnBotId = turn.botId ?? "";
  if (thread.kind === "room" && (!roomId || !turnBotId || !ctx.isRoomMember(roomId, turnBotId))) {
    ctx.rejectToolCall(message, binding, "MEMBERSHIP_REVOKED", "机器人已不在当前房间，工具不会执行");
    return null;
  }
  const sessionId = typeof message.sessionId === "string" ? message.sessionId : "";
  if (!sessionId || sessionId.length > 200) {
    ctx.rejectToolCall(message, binding, "SESSION_INVALID", "工具调用缺少有效会话");
    return null;
  }
  const boundSession = asString(turnRow.session_id);
  if (boundSession && boundSession !== sessionId) {
    ctx.rejectToolCall(message, binding, "SESSION_MISMATCH", "工具调用与当前轮次会话不一致");
    return null;
  }
  const args = message.args && typeof message.args === "object" && !Array.isArray(message.args)
    ? message.args as Record<string, unknown>
    : undefined;
  if (!args) { ctx.rejectToolCall(message, binding, "INVALID_ARGS", "工具参数必须是对象"); return null; }
  const identityKey = ["botId", "threadId", "roomId", "parentTurnId", "turnId", "sessionId"]
    .find((key) => Object.prototype.hasOwnProperty.call(args, key));
  if (identityKey) {
    ctx.rejectToolCall(message, binding, "IDENTITY_ARGUMENT", "工具参数不能指定身份字段", { identityKey });
    return null;
  }

  const existingCall = ctx.one("SELECT * FROM tool_calls WHERE id = ?", message.requestId);
  if (existingCall) {
    replayExistingCall(ctx, message, binding, existingCall);
    return null;
  }

  const argsDigest = sha256Hex(stableStringify(args));
  const startedAt = Date.now();
  const searchCount = asNumber(ctx.one("SELECT COUNT(*) AS count FROM tool_calls WHERE turn_id = ? AND tool = 'memory_search'", message.turnId)?.count, 0);
  if (message.tool === "memory_search" && searchCount >= 20) {
    ctx.rejectToolCall(message, binding, "TOOL_BUDGET_EXCEEDED", "本轮记忆搜索次数已达上限");
    return null;
  }
  if (!boundSession) {
    ctx.sql.exec("UPDATE turns SET session_id = ? WHERE id = ? AND session_id IS NULL", sessionId, message.turnId);
  }

  const claim = claimCToolApproval(ctx, message, binding, turn.threadId, sessionId, argsDigest, startedAt, Boolean(existingCall));
  if (!claim.ok) {
    ctx.rejectToolCall(message, binding, claim.code, claim.error, { argsDigest: argsDigest.slice(0, 12) });
    return null;
  }
  for (const id of claim.superseded) {
    const approval = ctx.approvalById(id);
    if (approval) ctx.publish("approval.upsert", { approval });
    ctx.recordTrace(message.turnId, `approval:${id}:superseded`, "approval", {
      approvalId: id,
      tool: message.tool,
      reason: "duplicate_same_args",
    }, true);
  }

  const finishCall = (status: "completed" | "failed", code: string | null, response: unknown): void => {
    ctx.sql.exec(
      "UPDATE tool_calls SET status = ?, code = ?, response_json = ?, updated_at = ? WHERE id = ?",
      status, code, response === undefined ? null : JSON.stringify(response), Date.now(), message.requestId,
    );
  };

  return { turnRow, turn, thread, roomId, turnBotId, sessionId, args, argsDigest, startedAt, approvalId: claim.approvalId, finishCall };
}

function executeMemorySearch(
  ctx: CToolHostContext,
  message: Extract<DaemonToCloud, { type: "tool.call" }>,
  binding: CToolBinding,
  claimed: ValidatedCToolContext,
): void {
  const { turn, args, approvalId, startedAt, finishCall } = claimed;
  const query = typeof args.query === "string" ? args.query.trim() : "";
  if (!query || query.length > 1000) {
    finishCall("failed", "INVALID_QUERY", undefined);
    ctx.rejectToolCall(message, binding, "INVALID_QUERY", "query 必须为 1–1000 字");
    return;
  }
  const scopeRaw = args.scope === undefined ? "auto" : args.scope;
  if (scopeRaw !== "auto" && scopeRaw !== "user" && scopeRaw !== "global" && scopeRaw !== "thread" && scopeRaw !== "room") {
    finishCall("failed", "INVALID_SCOPE", undefined);
    ctx.rejectToolCall(message, binding, "INVALID_SCOPE", "scope 只能是 auto/user/global/thread/room");
    return;
  }
  const limitRaw = args.limit === undefined ? 5 : args.limit;
  if (typeof limitRaw !== "number" || !Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 10) {
    finishCall("failed", "INVALID_LIMIT", undefined);
    ctx.rejectToolCall(message, binding, "INVALID_LIMIT", "limit 必须为 1–10 的整数");
    return;
  }
  const allowedKeys = new Set(["query", "scope", "limit"]);
  if (Object.keys(args).some((key) => !allowedKeys.has(key))) {
    finishCall("failed", "UNKNOWN_ARGUMENT", undefined);
    ctx.rejectToolCall(message, binding, "UNKNOWN_ARGUMENT", "memory_search 不接受额外参数");
    return;
  }
  const searchOutcome = searchVisibleMemoriesForThread(ctx, {
    threadId: turn.threadId,
    executingBotId: turn.botId,
    query,
    scope: scopeRaw,
    limit: limitRaw,
    entry: "memory_search",
  });
  const selected = searchOutcome.selected;
  let remainingChars = 12_000;
  const memories: Array<{ key: string; value: string; scope: string; source: string; updatedAt: number }> = [];
  for (const memory of selected) {
    if (remainingChars <= 0) break;
    const value = memory.value.length > remainingChars
      ? `${memory.value.slice(0, Math.max(0, remainingChars - 8))}…（已截断）`
      : memory.value;
    memories.push({ key: memory.key, value, scope: memory.scope, source: memory.source, updatedAt: memory.updatedAt });
    remainingChars -= value.length;
  }
  const result = { count: memories.length, memories };
  finishCall("completed", null, undefined);
  ctx.recordTrace(message.turnId, `ctool:${message.requestId}:search`, "memory", {
    tool: "memory_search",
    approvalId,
    scope: scopeRaw,
    count: memories.length,
    candidateCount: searchOutcome.candidateCount,
    exactHits: searchOutcome.exactHits,
    termHits: searchOutcome.termHits,
    fallbackHits: searchOutcome.fallbackHits,
    memoryIds: selected.slice(0, memories.length).map((memory) => memory.id),
    rankings: selected.slice(0, memories.length).map((memory) => ({
      memoryId: memory.id,
      reasons: searchOutcome.reasonsById[memory.id] ?? [],
      score: searchOutcome.scoresById[memory.id] ?? 0,
    })),
    durationMs: Date.now() - startedAt,
  });
  ctx.replyToolCall(message.requestId, binding, { ok: true, result }, message.turnId);
}

function executeAskBot(
  ctx: CToolHostContext,
  message: Extract<DaemonToCloud, { type: "tool.call" }>,
  binding: CToolBinding,
  claimed: ValidatedCToolContext,
): void {
  const { turnRow, turn, roomId, args, finishCall } = claimed;
  const allowedKeys = new Set(["target", "question", "reportBack"]);
  if (Object.keys(args).some((name) => !allowedKeys.has(name))) {
    finishCall("failed", "UNKNOWN_ARGUMENT", undefined);
    ctx.rejectToolCall(message, binding, "UNKNOWN_ARGUMENT", "ask_bot 只接受 target、question 与可选 reportBack");
    return;
  }
  const reportBack = args.reportBack !== false ? 1 : 0;
  if (asString(turnRow.mode, "execute") !== "execute" || ctx.botTaskByChildTurn(message.turnId)) {
    finishCall("failed", "TOOL_NOT_ALLOWED", undefined);
    ctx.rejectToolCall(message, binding, "TOOL_NOT_ALLOWED", "ask 子轮不能再次发起异步提问");
    return;
  }
  const targetRaw = typeof args.target === "string" ? args.target.trim() : "";
  const question = typeof args.question === "string" ? args.question.trim() : "";
  if (!targetRaw || targetRaw.length > 100 || !question || question.length > 1000) {
    finishCall("failed", "QUESTION_INVALID", undefined);
    ctx.rejectToolCall(message, binding, "QUESTION_INVALID", "target 必须为 1–100 字，question 必须为 1–1000 字");
    return;
  }
  if (!roomId) {
    finishCall("failed", "ROOM_ONLY", undefined);
    ctx.rejectToolCall(message, binding, "ROOM_ONLY", "ask_bot 只在房间会话可用");
    return;
  }
  const activeMemberIds = new Set(ctx.roomMemberRows(roomId).filter((row) => !row.removed_at).map((row) => asString(row.bot_id)));
  const byId = ctx.botById(targetRaw);
  let target = byId && activeMemberIds.has(byId.id) ? byId : undefined;
  if (!target) {
    const byName = ctx.allBots().find((bot) => bot.name.toLowerCase() === targetRaw.toLowerCase());
    if (byName && activeMemberIds.has(byName.id)) target = byName;
  }
  if (!target) {
    finishCall("failed", "TARGET_NOT_MEMBER", undefined);
    ctx.rejectToolCall(message, binding, "TARGET_NOT_MEMBER", "目标不是当前房间的有效成员");
    return;
  }
  if (target.id === turn.botId) {
    finishCall("failed", "TARGET_SELF", undefined);
    ctx.rejectToolCall(message, binding, "TARGET_SELF", "不能向自己发起异步提问");
    return;
  }
  if (target.system) {
    finishCall("failed", "TARGET_UNAVAILABLE", undefined);
    ctx.rejectToolCall(message, binding, "TARGET_UNAVAILABLE", "系统机器人不能作为异步目标");
    return;
  }
  const targetModel = target.model || ctx.engine().defaultModel;
  if (!targetModel) {
    finishCall("failed", "TARGET_UNAVAILABLE", undefined);
    ctx.rejectToolCall(message, binding, "TARGET_UNAVAILABLE", "目标机器人没有可用模型");
    return;
  }
  if (!ctx.daemonStatus().online) {
    finishCall("failed", "TARGET_UNAVAILABLE", undefined);
    ctx.rejectToolCall(message, binding, "TARGET_UNAVAILABLE", "本地执行端离线，无法派发异步任务");
    return;
  }

  const questionDigest = sha256Hex(stableStringify({ targetBotId: target.id, question }));
  const idempotencyKey = `${message.turnId}:${target.id}:${questionDigest}`;
  const tx = ctx.runTx((): { ok: true; taskId: string; status: string; duplicate: boolean; turnCount: number; roomCount: number } | { ok: false; code: string; error: string } => {
    const existing = ctx.one("SELECT * FROM bot_tasks WHERE idempotency_key = ?", idempotencyKey);
    if (existing) {
      return { ok: true, taskId: asString(existing.id), status: asString(existing.status), duplicate: true, turnCount: 0, roomCount: 0 };
    }
    const now = Date.now();
    const turnCount = asNumber(ctx.one("SELECT COUNT(*) AS count FROM bot_task_charges WHERE parent_turn_id = ?", message.turnId)?.count, 0);
    if (turnCount >= 5) return { ok: false, code: "TURN_BUDGET_EXCEEDED", error: "本轮最多创建 5 个异步机器人任务" };
    const roomCount = asNumber(ctx.one(
      "SELECT COUNT(*) AS count FROM bot_task_charges WHERE room_id = ? AND created_at >= ?",
      roomId, now - 60 * 60_000,
    )?.count, 0);
    if (roomCount >= 10) return { ok: false, code: "ROOM_BUDGET_EXCEEDED", error: "该房间每小时最多创建 10 个异步机器人任务" };
    const taskId = crypto.randomUUID();
    ctx.sql.exec(
      `INSERT INTO bot_tasks(id, room_id, parent_thread_id, parent_turn_id, requester_bot_id, target_bot_id,
         question, question_digest, status, idempotency_key, report_back, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
      taskId, roomId, turn.threadId, message.turnId, turn.botId ?? "", target.id, question, questionDigest, idempotencyKey, reportBack, now, now,
    );
    ctx.sql.exec(
      `INSERT INTO bot_task_charges(id, task_id, parent_turn_id, parent_thread_id, room_id, requester_bot_id,
         target_bot_id, request_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      crypto.randomUUID(), taskId, message.turnId, turn.threadId, roomId, turn.botId ?? "", target.id, message.requestId, now,
    );
    return { ok: true, taskId, status: "queued", duplicate: false, turnCount: turnCount + 1, roomCount: roomCount + 1 };
  });

  if (!tx.ok) {
    finishCall("failed", tx.code, undefined);
    ctx.recordTrace(message.turnId, `ctool:${message.requestId}:ask`, "bottask", {
      tool: "ask_bot", code: tx.code, targetBotId: target.id, questionDigest: questionDigest.slice(0, 12), questionLength: question.length,
    });
    ctx.replyToolCall(message.requestId, binding, { ok: false, code: tx.code, error: tx.error }, message.turnId);
    return;
  }

  finishCall("completed", null, { taskId: tx.taskId, status: tx.status, duplicate: tx.duplicate });
  ctx.recordTrace(message.turnId, `ctool:${message.requestId}:ask`, "bottask", {
    tool: "ask_bot", taskId: tx.taskId, targetBotId: target.id,
    questionDigest: questionDigest.slice(0, 12), questionLength: question.length,
    duplicate: tx.duplicate, turnCharges: tx.turnCount, roomCharges: tx.roomCount,
  });
  if (!tx.duplicate) {
    ctx.publishBotTask(tx.taskId);
    void ctx.scheduleAlarm();
  }
  ctx.replyToolCall(message.requestId, binding, { ok: true, result: { taskId: tx.taskId, status: tx.status, duplicate: tx.duplicate } }, message.turnId);
}

function executeMemoryPropose(
  ctx: CToolHostContext,
  message: Extract<DaemonToCloud, { type: "tool.call" }>,
  binding: CToolBinding,
  claimed: ValidatedCToolContext,
): void {
  const { turn, thread, roomId, turnBotId, args, approvalId, startedAt, finishCall } = claimed;
  const allowedKeys = new Set(["key", "value", "scope"]);
  if (Object.keys(args).some((name) => !allowedKeys.has(name))) {
    finishCall("failed", "UNKNOWN_ARGUMENT", undefined);
    ctx.rejectToolCall(message, binding, "UNKNOWN_ARGUMENT", "memory_propose 不接受额外参数");
    return;
  }
  const origin=memoryOrigin(ctx.thread,thread.id);
  if(!origin || (origin.roomId && !ctx.isRoomMember(origin.roomId,turnBotId))){
    finishCall("failed","INVALID_SCOPE",undefined);ctx.rejectToolCall(message,binding,"INVALID_SCOPE","无法确认记忆来源或群成员身份");return;
  }
  const scopeRaw=args.scope??(origin.roomId?"room":"thread");
  if(!["room","user","global","thread"].includes(String(scopeRaw))||(!origin.roomId&&scopeRaw==="room")){
    finishCall("failed","INVALID_SCOPE",undefined);ctx.rejectToolCall(message,binding,"INVALID_SCOPE","无效的记忆范围");return;
  }
  const scope:MemoryInfo["scope"]=origin.roomId?"room":origin.direct?scopeRaw as MemoryInfo["scope"]:"thread";
  const actualRoomId=origin.roomId;
  const key = typeof args.key === "string" ? args.key.trim() : "";
  const value = typeof args.value === "string" ? args.value.trim() : "";
  if (!key || key.length > 100 || !value || value.length > 4000) {
    finishCall("failed", "INVALID_MEMORY", undefined);
    ctx.rejectToolCall(message, binding, "INVALID_MEMORY", "key 必须为 1–100 字、value 必须为 1–4000 字");
    return;
  }

  // Explicit human-approved writes keep their existing behavior. Automatic account-wide writes require direct user evidence.
  const auto=ctx.approvalById(approvalId)?.auto===true;
  const source=turn.sourceMessageId?ctx.one("SELECT text FROM messages WHERE id=? AND thread_id=? AND role='user'",turn.sourceMessageId,thread.id):undefined;
  const userEvidence=isExplicitUserSharedStatement(asString(source?.text)) && asString(source?.text).normalize("NFKC").toLowerCase().includes(value.normalize("NFKC").toLowerCase());
  const now = Date.now();
  const tx = ctx.runTx((): { ok: true; memoryId: string; duplicate: boolean; status: MemoryInfo["status"] } | { ok: false; code: string; error: string } => {
    const owner=memoryScopeIdentity({scope,room_id:actualRoomId,thread_id:thread.id,bot_id:turnBotId});
    const sameRows=ctx.query("SELECT * FROM memories WHERE LOWER(TRIM(key))=LOWER(TRIM(?)) AND archived_at IS NULL ORDER BY updated_at DESC",key).filter(row=>memoryScopeIdentity(row)===owner);
    const exact=sameRows.find(row=>row.value===value&&["accepted","proposed","rejected"].includes(asString(row.status)));
    if(exact)return {ok:true,memoryId:asString(exact.id),duplicate:true,status:asString(exact.status) as MemoryInfo["status"]};
    const sameKey=sameRows.find(row=>row.status==="accepted")??sameRows.find(row=>row.status==="proposed");
    const pending=sameRows.find(row=>row.status==="proposed");
    if(pending)return {ok:false,code:"MEMORY_KEY_PENDING_CONFLICT",error:"同范围已有不同内容的冲突提议，需先处理该冲突"};
    const scopeLabel = scope === "room" ? "当前房间" : scope === "user" ? "用户共享记忆" : scope === "global" ? "该机器人" : "当前会话";
    if (sameKey && asString(sameKey.status) === "accepted" && asString(sameKey.value) === value) {
      return { ok: true, memoryId: asString(sameKey.id), duplicate: true, status: "accepted" };
    }
    const conflicting = sameKey && asString(sameKey.status)==="accepted" ? asString(sameKey.id):null;
    const targetStatus:MemoryInfo["status"] = conflicting || (scope==="user"&&auto&&!userEvidence) ? "proposed":"accepted";
    if (sameKey && asString(sameKey.status) === "proposed") {
      if (asString(sameKey.value) !== value) {
        return {
          ok: false,
          code: "MEMORY_KEY_PENDING_CONFLICT",
          error: `${scopeLabel}已有同名但内容不同的待确认提议；本次未保存，请换用其他 key 或等待人工确认`,
        };
      }
      return { ok: true, memoryId: asString(sameKey.id), duplicate: true, status: "proposed" };
    }
    const turnCount = asNumber(ctx.one("SELECT COUNT(*) AS count FROM memory_proposal_charges WHERE turn_id = ?", message.turnId)?.count, 0);
    if (turnCount >= 3) return { ok: false, code: "TURN_BUDGET_EXCEEDED", error: "本轮最多新增 3 条记忆提议" };
    const hourCount = scope === "room"
      ? asNumber(ctx.one("SELECT COUNT(*) AS count FROM memory_proposal_charges WHERE room_id = ? AND created_at >= ?", actualRoomId, now - 60 * 60_000)?.count, 0)
      : asNumber(ctx.one("SELECT COUNT(*) AS count FROM memory_proposal_charges WHERE room_id = '' AND bot_id = ? AND created_at >= ?", turnBotId, now - 60 * 60_000)?.count, 0);
    if (hourCount >= 20) {
      return scope === "room"
        ? { ok: false, code: "ROOM_BUDGET_EXCEEDED", error: "该房间每小时最多 20 条记忆提议" }
        : { ok: false, code: "BOT_BUDGET_EXCEEDED", error: "该机器人每小时最多 20 条个人记忆提议" };
    }
    const memoryId = crypto.randomUUID();
    const proposalTags = [scope === "room" ? "room_proposal" : scope === "user" ? "user_profile" : "personal_proposal", "c_tool"];
    ctx.sql.exec(
      `INSERT INTO memories(id, bot_id, scope, thread_id, room_id, status, proposed_by_bot_id, proposed_by_turn_id,
         key, value, source, confidence, tags, supersedes_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      memoryId, turnBotId, scope, scope === "thread" ? turn.threadId : null, scope === "room" ? actualRoomId : null,
      targetStatus, turnBotId, message.turnId, key, value, scope === "room" ? "room_proposal" : "personal_proposal",
      JSON.stringify(proposalTags), conflicting, now, now,
    );
    syncMemorySearchIndex(ctx.sql, { id: memoryId, key, value, tags: proposalTags, status: targetStatus }, now);
    if(targetStatus==="accepted"){
      if(scope==="user")ctx.sql.exec("UPDATE bots SET memory_version=memory_version+1");
      else if(scope==="global")ctx.sql.exec("UPDATE bots SET memory_version=memory_version+1 WHERE id=?",turnBotId);
      else if(scope==="room")ctx.sql.exec("UPDATE rooms SET memory_version=memory_version+1 WHERE id=?",actualRoomId);
      else ctx.sql.exec("UPDATE threads SET memory_version=memory_version+1 WHERE id=?",thread.id);
    }
    ctx.sql.exec(
      `INSERT INTO memory_proposal_charges(id, turn_id, thread_id, room_id, bot_id, memory_id, key_digest, request_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      crypto.randomUUID(), message.turnId, turn.threadId, scope === "room" ? actualRoomId! : "", turnBotId, memoryId,
      sha256Hex(key), message.requestId, now,
    );
    return { ok: true, memoryId, duplicate: false, status: targetStatus };
  });

  if (!tx.ok) {
    finishCall("failed", tx.code, undefined);
    ctx.recordTrace(message.turnId, `ctool:${message.requestId}:propose`, "memory", {
      tool: "memory_propose", code: tx.code, scope, durationMs: Date.now() - startedAt,
    });
    ctx.replyToolCall(message.requestId, binding, { ok: false, code: tx.code, error: tx.error }, message.turnId);
    return;
  }
  if (!tx.duplicate) {
    const created = ctx.memory(tx.memoryId);
    if (created) ctx.publish("memory.upsert", { memory: created });
  }
  const result = { memoryId: tx.memoryId, scope, status: tx.status, duplicate: tx.duplicate };
  finishCall("completed", null, result);
  ctx.recordTrace(message.turnId, `ctool:${message.requestId}:propose`, "memory", {
    tool: "memory_propose", approvalId, memoryId: tx.memoryId, scope, status: tx.status,
    duplicate: tx.duplicate, keyDigest: sha256Hex(key).slice(0, 12), durationMs: Date.now() - startedAt,
  });
  ctx.replyToolCall(message.requestId, binding, { ok: true, result }, message.turnId);
}

function executeBrowserControl(
  ctx: CToolHostContext,
  message: Extract<DaemonToCloud, { type: "tool.call" }>,
  binding: CToolBinding,
  claimed: ValidatedCToolContext,
): void {
  const { args, approvalId, startedAt, finishCall } = claimed;
  const allowedKeys = new Set(["action", "url", "selector", "ref", "x", "y", "value", "deltaY", "key", "ms", "maxChars"]);
  const action = typeof args.action === "string" ? args.action : "";
  if (
    Object.keys(args).some((name) => !allowedKeys.has(name)) ||
    !["navigate", "snapshot", "click", "fill", "scroll", "press_key", "hover", "wait_for", "back", "extract", "screenshot", "close"].includes(action)
  ) {
    finishCall("failed", "INVALID_BROWSER_ARGS", undefined);
    ctx.rejectToolCall(message, binding, "INVALID_BROWSER_ARGS", "受控浏览器参数无效");
    return;
  }
  const result = { authorized: true, approvalId, action };
  finishCall("completed", null, result);
  ctx.recordTrace(message.turnId, `ctool:${message.requestId}:browser`, "tool", {
    tool: "browser_control",
    approvalId,
    action,
    durationMs: Date.now() - startedAt,
  });
  ctx.replyToolCall(message.requestId, binding, { ok: true, result }, message.turnId);
}

function executeReadHandoff(
  ctx: CToolHostContext,
  message: Extract<DaemonToCloud, { type: "tool.call" }>,
  binding: CToolBinding,
  claimed: ValidatedCToolContext,
): void {
  const { turn, roomId, turnBotId, args, approvalId, startedAt, finishCall } = claimed;
  const allowedKeys = new Set(["messageId", "offset", "length"]);
  if (Object.keys(args).some((key) => !allowedKeys.has(key))) {
    finishCall("failed", "UNKNOWN_ARGUMENT", undefined);
    ctx.rejectToolCall(message, binding, "UNKNOWN_ARGUMENT", "read_handoff 只接受 messageId、offset、length");
    return;
  }
  const messageId = typeof args.messageId === "string" ? args.messageId.trim() : "";
  if (!messageId || messageId.length > 128) {
    finishCall("failed", "INVALID_MESSAGE_ID", undefined);
    ctx.rejectToolCall(message, binding, "INVALID_MESSAGE_ID", "messageId 必须为 1–128 字");
    return;
  }
  const offset = args.offset === undefined ? 0 : Number(args.offset);
  const length = args.length === undefined ? 4000 : Number(args.length);
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(length) || length < 1 || length > 8000) {
    finishCall("failed", "INVALID_RANGE", undefined);
    ctx.rejectToolCall(message, binding, "INVALID_RANGE", "offset 需 >= 0，length 需为 1–8000 整数");
    return;
  }
  const res = readHandoffMessageSegment(ctx, {
    roomId: roomId!,
    botId: turnBotId,
    turnId: turn.id,
    messageId,
    offset,
    length,
  });
  if (!res.ok) {
    finishCall("failed", res.code, undefined);
    ctx.replyToolCall(message.requestId, binding, res, message.turnId);
    return;
  }
  finishCall("completed", null, { messageId, offset: res.result.offset, length: res.result.length, totalChars: res.result.totalChars });
  ctx.recordTrace(message.turnId, `ctool:${message.requestId}:read_handoff`, "handoff", {
    tool: "read_handoff",
    approvalId,
    messageId,
    offset: res.result.offset,
    length: res.result.length,
    totalChars: res.result.totalChars,
    durationMs: Date.now() - startedAt,
  });
  ctx.replyToolCall(message.requestId, binding, { ok: true, result: res.result }, message.turnId);
}

async function executeAskUser(
  ctx: CToolHostContext,
  message: Extract<DaemonToCloud, { type: "tool.call" }>,
  binding: CToolBinding,
  claimed: ValidatedCToolContext,
): Promise<void> {
  const { turn, thread, turnBotId, args, approvalId, startedAt, finishCall } = claimed;
  const allowedKeys = new Set(["question", "options", "multiSelect", "allowCustom"]);
  if (Object.keys(args).some((k) => !allowedKeys.has(k))) {
    finishCall("failed", "UNKNOWN_ARGUMENT", undefined);
    ctx.rejectToolCall(message, binding, "UNKNOWN_ARGUMENT", "ask_user 只接受 question、options、multiSelect、allowCustom");
    return;
  }
  const question = typeof args.question === "string" ? args.question.trim() : "";
  const rawOptions = Array.isArray(args.options) ? args.options : [];
  const options = rawOptions
    .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object" && typeof (o as { label?: unknown }).label === "string"))
    .map((o) => ({
      label: String(o.label).trim().slice(0, 120),
      ...(typeof o.description === "string" && o.description.trim() ? { description: o.description.trim().slice(0, 240) } : {}),
      ...(o.recommended === true ? { recommended: true } : {}),
    }))
    .filter((o) => o.label.length > 0)
    .slice(0, 8);
  if (!question || question.length > 1200 || options.length < 2) {
    finishCall("failed", "INVALID_ASK_USER_ARGS", undefined);
    ctx.rejectToolCall(message, binding, "INVALID_ASK_USER_ARGS", "ask_user 需要有效的问题文本与至少 2 个选项");
    return;
  }
  const waits = ctx.questionWaits ?? new Map<string, UserQuestionWaitEntry>();
  const qHost = {
    sql: ctx.sql,
    one: <T extends Row>(q: string, ...b: unknown[]) => ctx.one(q, ...b) as T | undefined,
    query: <T extends Row>(q: string, ...b: unknown[]) => ctx.query(q, ...b) as T[],
    publish: ctx.publish,
    questionWaits: waits,
  };
  const created = createUserQuestionRecord(qHost, {
    threadId: thread.id,
    turnId: turn.id,
    botId: turnBotId,
    question,
    options,
    multiSelect: args.multiSelect === true,
    allowCustom: args.allowCustom !== false,
  });
  const answer = await waitForUserQuestionAnswer(qHost, created.id, 175_000);
  const result = {
    questionId: created.id,
    status: answer.status,
    selectedOptions: answer.selectedOptions,
    ...(answer.customText ? { customText: answer.customText } : {}),
    answerText: answer.answerText,
  };
  finishCall("completed", null, result);
  ctx.recordTrace(message.turnId, `ctool:${message.requestId}:ask_user`, "tool", {
    tool: "ask_user",
    approvalId,
    questionId: created.id,
    status: answer.status,
    durationMs: Date.now() - startedAt,
  });
  ctx.replyToolCall(message.requestId, binding, { ok: true, result }, message.turnId);
}

/**
 * C1/C2：Worker 端的权威工具入口。
 * 身份只来自 turns/thread/room 的持久行；session 首次调用即绑定；工具参数不接受身份字段。
 */
export function handleCToolCall(
  ctx: CToolHostContext,
  message: Extract<DaemonToCloud, { type: "tool.call" }>,
  binding: CToolBinding,
): void {
  const claimed = validateAndClaimCToolCall(ctx, message, binding);
  if (!claimed) return;
  const reportFailure=(err:unknown)=>{
    // A handler might have changed state before failing to deliver its receipt.
    // Persist an unknown outcome; never retry the same mutation automatically.
    const detail=err instanceof Error?err.message:String(err);
    claimed.finishCall("failed","TOOL_RESULT_UNKNOWN",undefined);
    ctx.recordTrace(message.turnId,"ctool:"+message.requestId+":exception","tool",{tool:message.tool,code:"TOOL_RESULT_UNKNOWN"});
    ctx.replyToolCall(message.requestId,binding,{ok:false,code:"TOOL_RESULT_UNKNOWN",error:"工具执行异常，请先核对目标状态再决定是否重试。"+redactText(detail,160)},message.turnId);
  };
  try { const result=CTOOL_HANDLERS[message.tool](ctx,message,binding,claimed); if(result)void result.catch(reportFailure); }
  catch(err){reportFailure(err);}
}

type CToolHandler=(ctx:CToolHostContext,message:Extract<DaemonToCloud,{type:"tool.call"}>,binding:CToolBinding,claimed:ValidatedCToolContext)=>void|Promise<void>;
const authorizeDocument:CToolHandler=(ctx,message,binding,claimed)=>{
  const result={authorized:true};
  claimed.finishCall("completed",null,result);
  ctx.replyToolCall(message.requestId,binding,{ok:true,result},message.turnId);
};
// The protocol union is exhaustive: adding a tool without a Worker handler fails typecheck.
const CTOOL_HANDLERS:Record<CToolName,CToolHandler>={
  memory_search:executeMemorySearch,memory_propose:executeMemoryPropose,ask_bot:executeAskBot,
  browser_control:executeBrowserControl,read_handoff:executeReadHandoff,list_bots:executeListBots,
  manage_room:executeManageRoom,create_bot:executeCreateBot,delete_bot:executeDeleteBot,ask_model:executeAskModel,
  ask_user:executeAskUser,check_back:executeCheckBack,wait_until:executeWaitUntil,schedule_routine:executeScheduleRoutine,todo_update:executeTodoUpdate,manage_skill:executeManageSkill,
  document_read:authorizeDocument,document_create:authorizeDocument,document_edit:authorizeDocument,
  document_convert:authorizeDocument,document_ocr:authorizeDocument,document_export:authorizeDocument,
};
