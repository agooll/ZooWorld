import {
  isDirectModelReference,
  isPiSupportedCTool,
} from "../../../packages/protocol/src/index.ts";
import {
  parseQueuedCapabilitySnapshot,
  resolveHostEngineCapabilities,
  resolveHostTurnIntersection,
  revalidateQueuedTurnCapabilities,
} from "./engine-capabilities.ts";
import type {
  AttachmentInfo,
  BotInfo,
  CToolName,
  DiscoveredMcpServer,
  GoalInfo,
  GoalStepInfo,
  MessageInfo,
  ThreadInfo,
  TurnExecutionMode,
  TurnInfo,
  TurnMode,
} from "../../../packages/protocol/src/index.ts";
import { buildTaskContext } from "./contracts.ts";
import { chatWorkspace, storedChatWorkspace } from "./chat-workspace.ts";
import { ACTIVE_TURNS, asNumber, asString, jsonResponse, type Row } from "./do-utils.ts";
import { evaluateExecutionLimits, readRoomBoostGuard, readThreadBoostGuard, resetRoomBoostGuard } from "./boost-guard.ts";
import { buildTaskBudgetSnapshot, getGoalBudgetSummary } from "./goal-budget.ts";
import { resolveEffectivePermissions } from "./permissions-policy.ts";
import { roomError } from "./room-queries.ts";
import { DEFAULT_ROOM_CONNECTORS, parseRoomSettings } from "./room-settings.ts";
import {
  buildTurnExecutionPayload,
  buildTurnPayloadWithAutoCompaction,
  enqueueAutoHandoffTurns,
  modelForTurn,
  resolveAutoHandoffTargets,
  resolveRoomTurnBot,
  shouldResetEffort,
  type TurnPayloadResult,
} from "./turn-context.ts";
import { finishTurn } from "./turn-lifecycle.ts";
import {
  hasQueuedTurns,
  messageFromRow,
  normalizeTurnMode,
  queueBlockedTurn,
  queuedTurns,
  recordTrace,
  saveMessage,
  turnById,
} from "./turn-queries.ts";
import type { StartTurnOptions, StartTurnResult, TurnHost } from "./turn-types.ts";

const MAX_TURN_MCP_SERVERS = 50;

export function resolveTurnMcpServers(
  host: TurnHost,
  input: {
    mode: TurnExecutionMode;
    readonly: boolean;
    isGoalTurn: boolean;
    connectorLevel: string;
  },
): DiscoveredMcpServer[] | undefined {
  if ((input.mode !== "execute" && input.mode !== "learn") || input.readonly || input.isGoalTurn || input.connectorLevel === "never") {
    return undefined;
  }
  const servers = host.importedMcpServers?.() ?? [];
  return servers.length > 0 ? servers.slice(0, MAX_TURN_MCP_SERVERS) : undefined;
}

function parseAttachmentJson(raw: unknown): AttachmentInfo[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(asString(raw)) as unknown;
    return Array.isArray(parsed) ? parsed as AttachmentInfo[] : undefined;
  } catch {
    return undefined;
  }
}

function resolveQueuedTurnSource(host: TurnHost, thread: ThreadInfo, turnRow: Row) {
  const turnId = asString(turnRow.id);
  const botId = turnRow.bot_id ? asString(turnRow.bot_id) : thread.botId;
  const bot = host.botById(botId);
  if (!bot) {
    finishTurn(host, turnId, "failed", "执行机器人不存在或已被删除，跳过本轮排队", undefined, { failureClass: "before_accept" }, false);
    return { ok: false as const };
  }
  if (thread.kind === "room" && thread.roomId && !host.isRoomMember(thread.roomId, bot.id)) {
    finishTurn(host, turnId, "failed", `${bot.name} 已被移出当前房间，跳过本轮排队`, undefined, { failureClass: "before_accept" }, false);
    return { ok: false as const };
  }
  const sourceMessageId = turnRow.source_message_id ? asString(turnRow.source_message_id) : undefined;
  const sourceMsgRow = sourceMessageId
    ? host.one<Row>("SELECT * FROM messages WHERE id = ?", sourceMessageId)
    : host.one<Row>("SELECT * FROM messages WHERE turn_id = ? AND role = 'user'", turnId);
  const displayText = sourceMsgRow ? asString(sourceMsgRow.text).trim() : "";
  if (!displayText) {
    finishTurn(host, turnId, "failed", "排队消息正文缺失，跳过本轮", undefined, { failureClass: "before_accept" }, false);
    return { ok: false as const };
  }
  const room = thread.roomId ? host.room(thread.roomId) : undefined;
  const automatic = turnRow.auto_room_version != null;
  if (automatic && (room?.paused || !room?.settings?.autoReplies)) {
    finishTurn(host, turnId, "cancelled", "群自动对话已暂停", undefined, {}, false);
    return { ok: false as const };
  }
  const readonly = room?.members.some((member) => !member.removedAt && member.botId === bot.id && member.toolAccess === "readonly") === true;
  const refDirs = [...new Set([...(room?.settings?.folders ?? []), ...(thread.refDirs ?? [])])].slice(0, 8);
  const { cwd: effectiveCwd } = chatWorkspace(thread, room);
  return {
    ok: true as const,
    turnId,
    bot,
    room,
    sourceMessageId,
    displayText,
    automatic,
    readonly,
    refDirs,
    effectiveCwd,
    cutoffCreatedAt: sourceMsgRow ? asNumber(sourceMsgRow.created_at) : asNumber(turnRow.created_at),
    attachments: parseAttachmentJson(sourceMsgRow?.attachments_json),
  };
}

export function resolveTurnCTools(
  host: TurnHost,
  thread: ThreadInfo,
  bot: BotInfo,
  mode: TurnMode,
  readonly: boolean,
  model: string,
  isGoalTurn: boolean,
  room: ReturnType<TurnHost["room"]>,
) {
  const { engineCaps, effectivePerms, intersection } = resolveHostTurnIntersection(host, {
    thread,
    bot,
    model,
    mode,
    readonly,
    isGoalTurn,
    room,
  });
  return { engineCaps, effectivePerms, cToolNames: intersection.allowedCTools };
}

function buildDaemonTurnStartPayload(params: {
  routedPi: boolean;
  turnId: string;
  threadId: string;
  model: string;
  prompt: string;
  mode: TurnMode;
  daemonId: string;
  connectionEpoch: number;
  leaseEpoch: number;
  apiTarget?: ReturnType<TurnHost["validateTurnExecutionTarget"]> extends infer R
    ? R extends { ok: true; apiTarget?: infer A } ? A : never : never;
  sessionId?: string;
  identityPrompt?: string;
  recoveryPrompt?: string;
  piContextKey?: string;
  readonly?: boolean;
  slotId?: string;
  cwd?: string;
  roomId?: string;
  refDirs?: string[];
  attachments?: AttachmentInfo[];
  inputArtifacts?: StartTurnOptions["inputArtifacts"];
  cTools?: CToolName[];
  mcpServers?: DiscoveredMcpServer[];
  boundSkills?: Extract<ReturnType<typeof buildTurnExecutionPayload>, { ok: true }>["boundSkills"];
  effort?: string;
  resetEffort?: boolean;
  goalId?: string;
  stepId?: string;
  attempt?: number;
}) {
  const shared = {
    type: "turn.start" as const,
    turnId: params.turnId,
    threadId: params.threadId,
    model: params.model,
    prompt: params.prompt,
    mode: params.mode,
    daemonId: params.daemonId,
    connectionEpoch: params.connectionEpoch,
    leaseEpoch: params.leaseEpoch,
    ...(params.goalId === undefined ? {} : { goalId: params.goalId }),
    ...(params.stepId === undefined ? {} : { stepId: params.stepId }),
    ...(params.attempt === undefined ? {} : { attempt: params.attempt }),
    ...(params.readonly === undefined ? {} : { readonly: params.readonly }),
    ...(params.cwd === undefined ? {} : { cwd: params.cwd }),
    ...(params.roomId === undefined ? {} : { roomId: params.roomId }),
    ...(params.refDirs && params.refDirs.length > 0 ? { refDirs: params.refDirs } : {}),
    ...(params.attachments && params.attachments.length > 0 ? { attachments: params.attachments } : {}),
    ...(params.inputArtifacts && params.inputArtifacts.length > 0 ? { inputArtifacts: params.inputArtifacts } : {}),
    ...(params.mcpServers ? { mcpServers: params.mcpServers } : {}),
    ...(params.boundSkills && params.boundSkills.length > 0 ? { boundSkills: params.boundSkills } : {}),
  };
  if (params.routedPi) {
    const piCTools = params.cTools?.filter(isPiSupportedCTool);
    return {
      ...shared,
      engine: "pi" as const,
      apiTarget: params.apiTarget,
      ...(params.slotId === undefined ? {} : { slotId: params.slotId }),
      ...(params.piContextKey ? { piContextKey: params.piContextKey } : {}),
      ...(piCTools && piCTools.length > 0 ? { cTools: piCTools } : {}),
    };
  }
  return {
    ...shared,
    sessionId: params.sessionId,
    ...(params.identityPrompt ? { identityPrompt: params.identityPrompt } : {}),
    ...(params.recoveryPrompt ? { recoveryPrompt: params.recoveryPrompt } : {}),
    engine: "acp" as const,
    ...(params.slotId === undefined ? {} : { slotId: params.slotId }),
    ...(params.effort ? { effort: params.effort } : params.resetEffort ? { resetEffort: true } : {}),
    ...(params.cTools && params.cTools.length > 0 ? { cTools: params.cTools } : {}),
  };
}

function persistAndPublishQueuedTurn(params: {
  host: TurnHost;
  thread: ThreadInfo;
  turnId: string;
  model: string;
  now: number;
  daemonId: string;
  connectionEpoch: number;
  contextVersion: number;
  contextJson: string;
  pendingSeenIds: string[];
  memorySelection: unknown;
  effectiveAcpSessionId?: string;
  cToolNames: CToolName[];
  memoryVersion?: string | number | null;
}) {
  const { host, thread, turnId, model, now } = params;
  const assistantRow = host.one<Row>("SELECT * FROM messages WHERE turn_id = ? AND role = 'assistant'", turnId);
  host.runTx(() => {
    host.sql.exec(
      `UPDATE turns
       SET status = 'running', model = ?, context_version = ?, context_json = ?,
           daemon_id = ?, daemon_generation = ?, connection_epoch = ?,
           pending_seen_ids_json = ?, memory_selection_json = ?,
           session_id = ?, c_tools_json = ?, memory_version = ?,
           retry_after = NULL, error = NULL
       WHERE id = ? AND status = 'queued'`,
      model,
      params.contextVersion,
      params.contextJson,
      params.daemonId,
      params.connectionEpoch,
      params.connectionEpoch,
      params.pendingSeenIds.length > 0 ? JSON.stringify(params.pendingSeenIds) : null,
      JSON.stringify(params.memorySelection),
      params.effectiveAcpSessionId ?? null,
      params.cToolNames.length > 0 ? JSON.stringify(params.cToolNames) : null,
      params.memoryVersion ?? null,
      turnId,
    );
    host.sql.exec("UPDATE threads SET active_turn_id = ?, updated_at = ? WHERE id = ?", turnId, now, thread.id);
    if (assistantRow) {
      const assistantId = asString(assistantRow.id);
      host.sql.exec("UPDATE messages SET streaming = 1, model = ? WHERE id = ?", model, assistantId);
      const entry = host.drafts.get(assistantId);
      if (entry) {
        entry.message.streaming = true;
        entry.message.model = model;
      }
    }
  });
  if (assistantRow) {
    const updatedMsgRow = host.one<Row>("SELECT * FROM messages WHERE id = ?", asString(assistantRow.id));
    if (updatedMsgRow) host.publish("message.upsert", { message: messageFromRow(updatedMsgRow) });
  }
  host.publish("thread.upsert", { thread: host.thread(thread.id)! });
  host.publish("turn.status", { turn: turnById(host, turnId)! });
}

function sendQueuedTurnPacket(params: {
  host: TurnHost;
  thread: ThreadInfo;
  bot: BotInfo;
  turnId: string;
  turnRow: Row;
  mode: TurnMode;
  readonly: boolean;
  refDirs: string[];
  effectiveCwd?: string;
  attachments?: AttachmentInfo[];
  connectorLevel: ReturnType<typeof resolveEffectivePermissions>["connector"];
  cToolNames: CToolName[];
  targetCheck: Extract<ReturnType<TurnHost["validateTurnExecutionTarget"]>, { ok: true }>;
  payloadResult: Extract<ReturnType<typeof buildTurnExecutionPayload>, { ok: true }>;
}): { ok: true } | { ok: false; skipToNext: boolean } {
  const { host, thread, bot, turnId, turnRow, mode, readonly, targetCheck, payloadResult, cToolNames } = params;
  const routedPi = Boolean(targetCheck.isPiModel && targetCheck.apiTarget);
  if (isDirectModelReference(targetCheck.model) && !routedPi) {
    finishTurn(host, turnId, "failed", "该模型需要本机执行机授权（Pi 运行时与 API 密钥），当前未就绪；请前往设置检查后再发送", undefined, { failureClass: "before_accept" }, false);
    return { ok: false, skipToNext: false };
  }
  const turnMcpServers = resolveTurnMcpServers(host, {
    mode,
    readonly,
    isGoalTurn: Boolean(turnRow.goal_id || turnRow.step_id),
    connectorLevel: params.connectorLevel,
  });
  const acpSlotId = !routedPi && readonly && mode === "execute" ? `room:${thread.id}:${bot.id}` : undefined;
  const effort = turnRow.effort ? asString(turnRow.effort) : undefined;
  const resetEffort = !effort && shouldResetEffort(host, thread.id, turnId, undefined);
  const piRolloverSalt = (payloadResult as { autoRolledOver?: boolean }).autoRolledOver ? turnId : undefined;
  const sent = host.sendToDaemon(
    buildDaemonTurnStartPayload({
      routedPi,
      turnId,
      threadId: thread.id,
      model: targetCheck.model,
      prompt: payloadResult.prompt,
      mode,
      daemonId: targetCheck.daemonId,
      connectionEpoch: targetCheck.connectionEpoch,
      leaseEpoch: 0,
      apiTarget: targetCheck.apiTarget,
      sessionId: payloadResult.effectiveAcpSessionId,
      identityPrompt: payloadResult.identityPrompt,
      recoveryPrompt: payloadResult.recoveryPrompt,
      piContextKey: JSON.stringify([
        bot.id,
        payloadResult.identityVersion,
        readonly,
        mode,
        params.effectiveCwd ?? null,
        ...(piRolloverSalt ? [piRolloverSalt] : []),
      ]),
      readonly: readonly || undefined,
      slotId: acpSlotId,
      cwd: params.effectiveCwd,
      roomId: thread.kind === "room" ? thread.roomId : undefined,
      refDirs: params.refDirs,
      attachments: params.attachments,
      cTools: cToolNames,
      mcpServers: turnMcpServers,
      boundSkills: payloadResult.boundSkills,
      effort,
      resetEffort,
    }),
    { daemonId: targetCheck.daemonId, connectionEpoch: targetCheck.connectionEpoch },
  );
  if (!sent) {
    finishTurn(host, turnId, "failed", "无法发送任务到本地 daemon", undefined, { failureClass: "before_accept" }, false);
    return { ok: false, skipToNext: false };
  }
  recordTrace(host, turnId, "phase:sent", "phase", { phase: "sent" });
  return { ok: true };
}

function rebindTurnDaemonIfNeeded(
  host: TurnHost,
  thread: ThreadInfo,
  turnId: string,
  preferredDaemonId: string | undefined,
  targetCheck: { daemonId: string; connectionEpoch: number; rebound?: boolean },
): void {
  if (!targetCheck.rebound) return;
  host.sql.exec("UPDATE threads SET daemon_id = ?, updated_at = ? WHERE id = ?", targetCheck.daemonId, Date.now(), thread.id);
  host.sql.exec(
    "UPDATE turns SET daemon_id = ?, connection_epoch = ?, daemon_generation = ? WHERE id = ?",
    targetCheck.daemonId,
    targetCheck.connectionEpoch,
    targetCheck.connectionEpoch,
    turnId,
  );
  const reboundThread = host.thread(thread.id);
  if (reboundThread) host.publish("thread.upsert", { thread: reboundThread });
  recordTrace(host, turnId, "daemon:rebound", "config", { from: preferredDaemonId ?? null, to: targetCheck.daemonId });
}

function recordPayloadTraces(
  host: TurnHost,
  turnId: string,
  payloadResult: Extract<TurnPayloadResult, { ok: true }>,
): void {
  if (payloadResult.rolloverTrace) {
    recordTrace(host, turnId, `context:auto_compact:${turnId}`, "config", payloadResult.rolloverTrace);
  }
  if (payloadResult.memoryRecallTrace) recordTrace(host, turnId, `memory:recall:${turnId}`, "memory", payloadResult.memoryRecallTrace);
  if (payloadResult.checkpointTrace) recordTrace(host, turnId, `checkpoint:recovery:${turnId}`, "config", payloadResult.checkpointTrace);
  if (payloadResult.contextBudgetTrace) {
    recordTrace(host, turnId, `context:budget:${turnId}`, "config", payloadResult.contextBudgetTrace as unknown as Record<string, unknown>);
  }
  if (payloadResult.skillBindingTrace) recordTrace(host, turnId, `skills:binding:${turnId}`, "config", payloadResult.skillBindingTrace);
}

export function dispatchQueuedTurnRow(
  host: TurnHost,
  thread: ThreadInfo,
  turnRow: Row,
  options: { newSession?: boolean; memoryQuery?: string } = {},
): { ok: true } | { ok: false; skipToNext: boolean } {
  const source = resolveQueuedTurnSource(host, thread, turnRow);
  if (!source.ok) return { ok: false, skipToNext: true };
  const { turnId, bot, room, sourceMessageId, displayText, automatic, readonly, refDirs, effectiveCwd, cutoffCreatedAt, attachments } = source;

  const preferredDaemonId = turnRow.daemon_id ? asString(turnRow.daemon_id) : undefined;
  const model = modelForTurn(host, thread, bot);
  const mode: TurnMode = normalizeTurnMode(turnRow.mode);
  const memoryQuery = options.memoryQuery ?? displayText;
  const { engineCaps, effectivePerms, cToolNames } = resolveTurnCTools(
    host,
    thread,
    bot,
    mode,
    readonly,
    model,
    Boolean(turnRow.goal_id || turnRow.step_id),
    room,
  );
  const queuedSnap = parseQueuedCapabilitySnapshot(turnRow.queued_caps_json);
  const capRevalidate = revalidateQueuedTurnCapabilities(engineCaps, queuedSnap);
  if (!capRevalidate.ok) {
    recordTrace(host, turnId, `capability:revalidate:${turnId}`, "config", {
      ok: false,
      code: capRevalidate.code,
      reason: capRevalidate.reason,
      queued: queuedSnap ?? null,
      live: engineCaps,
    }, true);
    finishTurn(host, turnId, "failed", capRevalidate.reason, undefined, { failureClass: "before_accept" }, false);
    return { ok: false, skipToNext: true };
  }

  const targetCheck = host.validateTurnExecutionTarget(thread, bot, model, {
    daemonId: preferredDaemonId,
    mode,
    attachments,
    displayText,
    memoryQuery,
  });
  if (!targetCheck.ok) {
    if (targetCheck.offlineOrTransient) return { ok: false, skipToNext: false };
    finishTurn(host, turnId, "failed", targetCheck.error, undefined, { failureClass: "before_accept" }, false);
    return { ok: false, skipToNext: true };
  }
  rebindTurnDaemonIfNeeded(host, thread, turnId, preferredDaemonId, targetCheck);

  const promptText = automatic
    ? `群内上一位成员在公开回复中点名请你接力跟进。请结合 [房间近期公开对话] 中最新进展完成你负责的部分；若还需下一位成员继续协作，请在回复中明确 @对方名称，若任务已闭环则直接给出结论。\n\n用户原始任务：${displayText}`
    : displayText;
  const mcpCount = resolveTurnMcpServers(host, {
    mode,
    readonly,
    isGoalTurn: false,
    connectorLevel: effectivePerms.connector,
  })?.length ?? 0;
  const payloadResult = buildTurnPayloadWithAutoCompaction(host, {
    thread,
    bot,
    model: targetCheck.model,
    daemonId: targetCheck.daemonId,
    turnId,
    sourceMessageId,
    cutoffCreatedAt,
    displayText: promptText,
    memoryQuery,
    newSession: Boolean(options.newSession || asNumber(turnRow.new_session) === 1),
    mode,
    isGoalTurn: false,
    hasBrowserControl: cToolNames.includes("browser_control"),
    hasMemoryTools: cToolNames.includes("memory_search") || cToolNames.includes("memory_propose"),
    hasDocumentTools: cToolNames.includes("document_create"),
    hasTeamTools: cToolNames.includes("list_bots") || cToolNames.includes("manage_room") || cToolNames.includes("create_bot") || cToolNames.includes("delete_bot") || cToolNames.includes("ask_model"),
    hasReadHandoffTool: cToolNames.includes("read_handoff"),
    toolCount: cToolNames.length + mcpCount,
  });
  if (!payloadResult.ok) {
    if (payloadResult.contextBudgetTrace) {
      recordTrace(host, turnId, `context:budget:${turnId}`, "config", payloadResult.contextBudgetTrace as unknown as Record<string, unknown>, true);
    }
    finishTurn(host, turnId, "failed", payloadResult.error, undefined, { failureClass: "before_accept" }, false);
    return { ok: false, skipToNext: true };
  }
  host.sql.exec(
    "UPDATE turns SET identity_version = ?, new_session = CASE WHEN ? = 1 THEN 1 ELSE new_session END WHERE id = ?",
    payloadResult.identityVersion ?? null,
    payloadResult.autoRolledOver ? 1 : 0,
    turnId,
  );

  const now = Date.now();
  const contextResult = buildTaskContext({
    turnId,
    threadId: thread.id,
    botId: bot.id,
    daemonId: targetCheck.daemonId,
    connectionEpoch: targetCheck.connectionEpoch,
    scope: thread.roomId ? { kind: "room", id: thread.roomId } : { kind: "personal" },
    createdAt: now,
  });
  if (!contextResult.ok) {
    finishTurn(host, turnId, "failed", `任务上下文无效（${contextResult.code}）：${contextResult.reason}`, undefined, { failureClass: "before_accept" }, false);
    return { ok: false, skipToNext: true };
  }

  persistAndPublishQueuedTurn({
    host,
    thread,
    turnId,
    model: targetCheck.model,
    now,
    daemonId: targetCheck.daemonId,
    connectionEpoch: targetCheck.connectionEpoch,
    contextVersion: contextResult.value.contextVersion,
    contextJson: JSON.stringify(contextResult.value),
    pendingSeenIds: payloadResult.pendingSeenIds,
    memorySelection: payloadResult.memorySelection,
    effectiveAcpSessionId: payloadResult.effectiveAcpSessionId,
    cToolNames,
    memoryVersion: payloadResult.memoryVersion,
  });
  recordPayloadTraces(host, turnId, payloadResult);
  return sendQueuedTurnPacket({
    host,
    thread,
    bot,
    turnId,
    turnRow,
    mode,
    readonly,
    refDirs,
    effectiveCwd,
    attachments,
    connectorLevel: effectivePerms.connector,
    cToolNames,
    targetCheck,
    payloadResult,
  });
}

export function dispatchNextQueuedTurn(
  host: TurnHost,
  threadId: string,
  options: { newSession?: boolean; memoryQuery?: string } = {},
): void {
  if (host.dispatchingThreads.has(threadId)) return;
  host.dispatchingThreads.add(threadId);
  try {
    let firstIteration = true;
    while (true) {
      const thread = host.thread(threadId);
      if (!thread) break;
      if (thread.activeTurnId && ACTIVE_TURNS.includes(turnById(host, thread.activeTurnId)?.status ?? "failed")) {
        break;
      }
      if (queueBlockedTurn(host, threadId)) break;
      if (host.one<Row>(
        "SELECT id FROM goals WHERE thread_id = ? AND status NOT IN ('completed','failed','cancelled') LIMIT 1",
        threadId,
      )) {
        break;
      }
      const now = Date.now();
      const nextRow = host.one<Row>(
        `SELECT * FROM turns
         WHERE thread_id = ? AND goal_id IS NULL AND status = 'queued'
           AND (retry_after IS NULL OR retry_after <= ?)
         ORDER BY COALESCE(queue_order, 0) ASC, created_at ASC, id ASC LIMIT 1`,
        threadId,
        now,
      );
      if (!nextRow) break;
      const result = dispatchQueuedTurnRow(host, thread, nextRow, firstIteration ? options : {});
      firstIteration = false;
      if (result.ok || !result.skipToNext) break;
    }
  } finally {
    host.dispatchingThreads.delete(threadId);
  }
}

export function interruptThread(host: TurnHost, threadId: string): Response {
  const thread = host.thread(threadId);
  if (!thread) return jsonResponse({ error: "会话不存在" }, 404);
  const now = Date.now();
  host.sql.exec(
    "UPDATE threads SET queue_blocked_turn_id = NULL, queue_blocked_reason = NULL, updated_at = ? WHERE id = ?",
    now,
    threadId,
  );
  const rows = host.query<Row>(
    `SELECT id, status, daemon_id, daemon_generation, connection_epoch FROM turns
     WHERE thread_id = ?
       AND status IN ('queued', 'running', 'waiting_approval', 'waiting_daemon')
     ORDER BY CASE WHEN status = 'queued' THEN 0 ELSE 1 END ASC, COALESCE(queue_order, 0) ASC, created_at ASC, id ASC`,
    threadId,
  );
  const cancelledTurnIds: string[] = [];
  for (const row of rows) {
    const turnId = asString(row.id);
    const isQueued = asString(row.status) === "queued";
    if (!isQueued) {
      const targetDaemonId = row.daemon_id ? asString(row.daemon_id) : host.primaryDaemonId();
      const targetEpoch = typeof row.connection_epoch === "number"
        ? row.connection_epoch
        : (typeof row.daemon_generation === "number" ? row.daemon_generation : undefined);
      if (targetDaemonId) {
        host.sendToDaemon(
          { type: "turn.cancel", turnId },
          { daemonId: targetDaemonId, ...(targetEpoch === undefined ? {} : { connectionEpoch: targetEpoch }) },
        );
      }
    }
    finishTurn(
      host,
      turnId,
      "cancelled",
      isQueued ? "用户已停止并清空排队" : "用户已中断当前任务",
      undefined,
      { failureClass: "none" },
      false,
    );
    cancelledTurnIds.push(turnId);
  }
  const updatedThread = host.thread(threadId)!;
  host.publish("thread.upsert", { thread: updatedThread });
  return jsonResponse({ ok: true, cancelledTurnIds, thread: updatedThread });
}

function validateSteerTarget(
  host: TurnHost,
  threadId: string,
  body: unknown,
): { ok: true; activeTurn: TurnInfo; text: string } | { ok: false; response: Response } {
  const thread = host.thread(threadId);
  if (!thread) return { ok: false, response: jsonResponse({ error: "会话不存在" }, 404) };
  if (thread.archivedAt) {
    return {
      ok: false,
      response: roomError(409, thread.kind === "room" ? "TOPIC_ARCHIVED" : "THREAD_ARCHIVED", "已归档会话不能发送引导"),
    };
  }
  const owningRoom = thread.roomId ? host.room(thread.roomId) : undefined;
  if (owningRoom?.archivedAt) {
    return { ok: false, response: roomError(409, "ROOM_ARCHIVED", "该群聊已归档，恢复后可以发送引导") };
  }
  const record = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const text = typeof record.text === "string" ? record.text.trim() : "";
  if (!text) return { ok: false, response: jsonResponse({ error: "引导内容不能为空" }, 400) };
  if (text.length > 20_000) return { ok: false, response: jsonResponse({ error: "引导内容过长" }, 400) };

  const activeTurn = thread.activeTurnId ? turnById(host, thread.activeTurnId) : undefined;
  if (!activeTurn || !["running", "waiting_daemon"].includes(activeTurn.status)) {
    return {
      ok: false,
      response: jsonResponse({
        error: "当前没有运行中的回复（等待审批或已结束时请使用排队发送或重发）",
        code: "TURN_NOT_ACTIVE",
      }, 409),
    };
  }
  if (activeTurn.goalId) {
    return {
      ok: false,
      response: jsonResponse({ error: "目标执行中请使用步骤补充要求", code: "GOAL_STEER_USE_STEP_INSTRUCTION" }, 409),
    };
  }
  const caps = resolveHostEngineCapabilities(host, activeTurn.model || "");
  if (!caps.midTurnSteer) {
    return {
      ok: false,
      response: jsonResponse({
        error: "当前引擎或模型不支持运行中实时引导，请使用「排队发送」或「中断当前并改道」",
        code: "STEER_UNSUPPORTED",
      }, 409),
    };
  }
  if (!activeTurn.daemonId || activeTurn.connectionEpoch === undefined) {
    return { ok: false, response: jsonResponse({ error: "当前回复未绑定在线执行端", code: "DAEMON_OFFLINE" }, 503) };
  }
  return { ok: true, activeTurn, text };
}

export function steerThread(host: TurnHost, threadId: string, body: unknown): Response {
  const checked = validateSteerTarget(host, threadId, body);
  if (!checked.ok) return checked.response;
  const { activeTurn, text } = checked;

  const steerId = crypto.randomUUID();
  const steerMessage: MessageInfo = {
    id: steerId,
    threadId,
    turnId: activeTurn.id,
    role: "user",
    text,
    thought: "",
    tools: [],
    ...(activeTurn.botId ? { botId: activeTurn.botId } : {}),
    ...(activeTurn.roundId ? { roundId: activeTurn.roundId } : {}),
    ...(activeTurn.sourceMessageId ? { sourceMessageId: activeTurn.sourceMessageId } : {}),
    ...(activeTurn.routeKind ? { routeKind: activeTurn.routeKind } : {}),
    deliveryMode: "steer",
    steerStatus: "submitted",
    createdAt: Date.now(),
  };
  saveMessage(host, steerMessage);
  host.publish("message.upsert", { message: steerMessage });
  recordTrace(host, activeTurn.id, `steer:${steerId}:requested`, "phase", { steerId });

  const sent = host.sendToDaemon(
    { type: "turn.steer", turnId: activeTurn.id, steerId, text },
    { daemonId: activeTurn.daemonId!, connectionEpoch: activeTurn.connectionEpoch! },
  );
  if (!sent) {
    const failedMessage: MessageInfo = {
      ...steerMessage,
      steerStatus: "failed",
      steerError: "本地执行端当前未连接，实时引导未能送达",
    };
    saveMessage(host, failedMessage);
    host.publish("message.upsert", { message: failedMessage });
    return jsonResponse({ error: failedMessage.steerError, code: "DAEMON_OFFLINE", message: failedMessage }, 503);
  }
  return jsonResponse({ ok: true, turnId: activeTurn.id, message: steerMessage }, 201);
}

export function resumeBlockedQueue(host: TurnHost, threadId: string): Response {
  const thread = host.thread(threadId);
  if (!thread) return jsonResponse({ error: "会话不存在" }, 404);
  host.sql.exec(
    "UPDATE threads SET queue_blocked_turn_id = NULL, queue_blocked_reason = NULL, updated_at = ? WHERE id = ?",
    Date.now(),
    threadId,
  );
  const updatedThread = host.thread(threadId)!;
  host.publish("thread.upsert", { thread: updatedThread });
  dispatchNextQueuedTurn(host, threadId);
  return jsonResponse({
    ok: true,
    thread: host.thread(threadId)!,
    queuedTurns: queuedTurns(host, threadId),
  });
}

export function recoverOrphanedChatTurnsOnColdStart(host: TurnHost): void {
  const rows = host.query<Row>(
    `SELECT id, mode FROM turns
     WHERE goal_id IS NULL AND status IN ('running', 'waiting_approval', 'waiting_daemon')
     ORDER BY created_at ASC, id ASC`,
  );
  for (const row of rows) {
    const turnId = asString(row.id);
    const isPlan = asString(row.mode, "execute") === "plan";
    finishTurn(
      host,
      turnId,
      "failed",
      isPlan ? "规划轮次因 Worker 重启终止，候选计划作废" : "Worker 重启或执行连接丢失，结果未知，需人工核查",
      undefined,
      { failureClass: isPlan ? "before_accept" : "unknown" },
      false,
    );
  }
}

export function dispatchUnblockedQueuedThreads(host: TurnHost): void {
  const now = Date.now();
  const rows = host.query<Row>(
    `SELECT DISTINCT t.thread_id
     FROM turns t
     JOIN threads th ON th.id = t.thread_id
     WHERE t.goal_id IS NULL
       AND t.status = 'queued'
       AND (t.retry_after IS NULL OR t.retry_after <= ?)
       AND th.active_turn_id IS NULL
       AND th.queue_blocked_turn_id IS NULL`,
    now,
  );
  for (const row of rows) {
    const tid = asString(row.thread_id);
    if (tid) dispatchNextQueuedTurn(host, tid);
  }
}

function validateCreateTurnEntry(host: TurnHost, threadId: string, text: string, options: StartTurnOptions) {
  const thread = host.thread(threadId);
  if (!thread) return { ok: false as const, status: 404, error: "会话不存在" };
  const threadBot = host.botForThread(thread);
  if (!threadBot) return { ok: false as const, status: 409, error: "会话绑定的机器人不存在或已被删除，拒绝派发" };
  if (options.scope && options.scope.kind !== "project") {
    const matches = options.scope.kind === "personal"
      ? thread.roomId === undefined && options.scope.id === undefined
      : thread.roomId !== undefined && options.scope.id === thread.roomId;
    if (!matches) {
      return { ok: false as const, status: 409, code: "SCOPE_MISMATCH", error: "任务上下文无效（SCOPE_MISMATCH）：授权范围与会话所属范围不一致" };
    }
  }
  const displayText = text.trim();
  if (!displayText) return { ok: false as const, status: 400, error: "消息不能为空" };
  if (!options.goalId && host.one<Row>("SELECT id FROM goals WHERE thread_id = ? AND status NOT IN ('completed','failed','cancelled')", threadId)) {
    return { ok: false as const, status: 409, error: "当前会话有进行中的目标，请先完成或取消目标，或新建会话" };
  }
  if (options.idempotencyKey && host.one<Row>("SELECT id FROM turns WHERE idempotency_key = ?", options.idempotencyKey)) {
    return { ok: false as const, status: 409, error: "该任务尝试已经启动，请勿重复派发" };
  }
  if (thread.activeTurnId && ACTIVE_TURNS.includes(turnById(host, thread.activeTurnId)?.status ?? "failed")) {
    return { ok: false as const, status: 409, error: "上一条回复还没有结束" };
  }
  return { ok: true as const, thread, threadBot, displayText };
}

function validateTurnGoalBinding(host: TurnHost, threadId: string, defaultBotId: string, options: StartTurnOptions) {
  if (!options.goalId) return { ok: true as const, boundGoal: undefined, boundStep: undefined };
  const boundGoal = host.goal(options.goalId);
  if (!boundGoal) return { ok: false as const, status: 409, error: "目标不存在，拒绝派发" };
  if (!options.stepId) {
    if (boundGoal.threadId !== threadId) return { ok: false as const, status: 409, error: "目标与会话不匹配，拒绝派发" };
    if (boundGoal.botId && boundGoal.botId !== defaultBotId) return { ok: false as const, status: 409, error: "目标所属机器人与会话不一致，拒绝派发" };
    return { ok: true as const, boundGoal, boundStep: undefined };
  }
  const boundStep = host.goalStep(options.stepId);
  if (!boundStep || boundStep.goalId !== boundGoal.id) return { ok: false as const, status: 409, error: "步骤与目标不匹配，拒绝派发" };
  if (boundGoal.threadId !== threadId && boundStep.laneThreadId !== threadId) {
    return { ok: false as const, status: 409, error: "目标与会话不匹配，拒绝派发" };
  }
  if (options.turnId && boundStep.turnId !== options.turnId) return { ok: false as const, status: 409, error: "步骤未绑定该轮次，拒绝派发" };
  if (options.attempt !== undefined && boundStep.attempt !== options.attempt) return { ok: false as const, status: 409, error: "步骤尝试次数已变化，拒绝派发" };
  return { ok: true as const, boundGoal, boundStep };
}

function resolveCreateTurnBot(
  host: TurnHost,
  thread: ThreadInfo,
  threadBot: BotInfo,
  displayText: string,
  options: StartTurnOptions,
  boundGoal: GoalInfo | undefined,
  boundStep: GoalStepInfo | undefined,
) {
  let bot: BotInfo = threadBot;
  if (thread.kind === "room" && thread.roomId) {
    if (boundStep || boundGoal) {
      const ownerId = boundStep ? (boundStep.ownerBotId ?? boundGoal?.botId ?? thread.botId) : boundGoal?.botId;
      const owner = ownerId ? host.botById(ownerId) : undefined;
      if (!owner || !host.isRoomMember(thread.roomId, owner.id)) {
        return {
          ok: false as const,
          status: 409,
          code: "ROOM_MEMBER_REMOVED",
          error: boundStep ? "步骤负责机器人已被移出房间，拒绝派发" : "目标所属机器人已被移出房间，拒绝派发",
        };
      }
      bot = owner;
    } else {
      const resolved = resolveRoomTurnBot(host, thread, displayText, options.targetBotId);
      if (!resolved.ok) return { ok: false as const, status: resolved.status, code: resolved.code, error: resolved.error };
      bot = resolved.bot;
    }
  } else if (options.targetBotId && options.targetBotId !== bot.id) {
    return { ok: false as const, status: 400, code: "TARGET_BOT_NOT_ALLOWED", error: "只有房间会话可以指定其他执行机器人" };
  }
  if (boundStep?.ownerBotId && boundStep.ownerBotId !== bot.id) return { ok: false as const, status: 409, error: "步骤负责机器人与会话不一致，拒绝派发" };
  if (boundGoal && !boundStep && boundGoal.botId && boundGoal.botId !== bot.id) {
    return { ok: false as const, status: 409, error: "目标所属机器人与会话不一致，拒绝派发" };
  }
  return { ok: true as const, bot };
}

function persistCreatedTurn(params: {
  host: TurnHost;
  thread: ThreadInfo;
  bot: BotInfo;
  turnId: string;
  model: string;
  mode: TurnMode;
  displayText: string;
  now: number;
  daemonId: string;
  connectionEpoch: number;
  contextVersion: number;
  contextJson: string;
  pendingSeenIds: string[];
  memorySelection: unknown;
  identityVersion?: string | number | null;
  memoryVersion?: string | number | null;
  cToolNames: CToolName[];
  options: StartTurnOptions;
}) {
  const { host, thread, bot, turnId, model, mode, displayText, now, options } = params;
  const user: MessageInfo = {
    id: crypto.randomUUID(),
    threadId: thread.id,
    turnId,
    role: "user",
    text: displayText,
    thought: "",
    tools: [],
    botId: bot.id,
    createdAt: now,
    ...(options.attachments && options.attachments.length > 0 ? { attachments: options.attachments } : {}),
  };
  const assistant: MessageInfo = {
    id: crypto.randomUUID(),
    threadId: thread.id,
    turnId,
    role: "assistant",
    text: "",
    thought: "",
    tools: [],
    botId: bot.id,
    model,
    createdAt: now + 1,
    streaming: true,
  };
  saveMessage(host, user);
  saveMessage(host, assistant);
  host.sql.exec(
    `INSERT INTO turns(id, thread_id, bot_id, context_version, context_json, status, goal_id, step_id, attempt, idempotency_key, model, mode, daemon_id, daemon_generation, connection_epoch, lease_epoch, slot_id, pending_seen_ids_json, c_tools_json, effort, memory_selection_json, identity_version, memory_version, is_routine, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    turnId,
    thread.id,
    bot.id,
    params.contextVersion,
    params.contextJson,
    "running",
    options.goalId ?? null,
    options.stepId ?? null,
    options.attempt ?? null,
    options.idempotencyKey ?? null,
    model,
    mode,
    params.daemonId,
    params.connectionEpoch,
    params.connectionEpoch,
    options.leaseEpoch ?? 0,
    options.slotId ?? null,
    params.pendingSeenIds.length > 0 ? JSON.stringify(params.pendingSeenIds) : null,
    params.cToolNames.length > 0 ? JSON.stringify(params.cToolNames) : null,
    thread.effort ?? null,
    JSON.stringify(params.memorySelection),
    params.identityVersion ?? null,
    params.memoryVersion ?? null,
    options.isRoutine ? 1 : 0,
    now,
  );
  const title = thread.kind === "direct" && thread.title === "新对话"
    ? displayText.replace(/\s+/g, " ").slice(0, 32)
    : thread.title;
  host.sql.exec("UPDATE threads SET active_turn_id = ?, title = ?, updated_at = ? WHERE id = ?", turnId, title, now, thread.id);
  recordTrace(host, turnId, "phase:queued", "phase", { phase: "queued" });
  host.publish("message.upsert", { message: user });
  host.publish("message.upsert", { message: assistant });
  host.publish("thread.upsert", { thread: host.thread(thread.id)! });
  host.publish("turn.status", { turn: turnById(host, turnId)! });
  return { user, assistant };
}

function dispatchDirectTurnToDaemon(params: {
  host: TurnHost;
  thread: ThreadInfo;
  bot: BotInfo;
  turnId: string;
  model: string;
  mode: TurnMode;
  user: MessageInfo;
  assistant: MessageInfo;
  targetCheck: Extract<ReturnType<TurnHost["validateTurnExecutionTarget"]>, { ok: true }>;
  payloadResult: Extract<TurnPayloadResult, { ok: true }>;
  cToolNames: CToolName[];
  directPerms: ReturnType<typeof resolveEffectivePermissions>;
  options: StartTurnOptions;
}): StartTurnResult {
  const { host, thread, bot, turnId, model, mode, user, assistant, targetCheck, payloadResult, cToolNames, directPerms, options } = params;
  const routedPi = Boolean(targetCheck.isPiModel && targetCheck.apiTarget);
  if (isDirectModelReference(targetCheck.model) && !routedPi) {
    const reason = "该模型需要本机执行机授权（Pi 运行时与 API 密钥），当前未就绪；请前往设置检查后再发送";
    finishTurn(host, turnId, "failed", reason, undefined, { failureClass: "before_accept" }, false);
    return { ok: false, status: 503, code: "MODEL_TARGET_UNRESOLVED", error: reason };
  }
  const directMcpServers = resolveTurnMcpServers(host, {
    mode,
    readonly: options.readonly === true,
    isGoalTurn: Boolean(options.goalId || options.stepId),
    connectorLevel: directPerms.connector,
  });
  const piCwd = options.cwd === undefined ? thread.cwd : options.cwd;
  const parent = !options.goalId && !options.stepId && thread.kind === "lane" && thread.parentThreadId
    ? host.thread(thread.parentThreadId)
    : undefined;
  const roomThread = !options.goalId && !options.stepId && !thread.goalId && !thread.stepId
    ? (thread.kind === "room" ? thread : parent?.kind === "room" ? parent : undefined)
    : undefined;
  const roomWorkspace = roomThread ? storedChatWorkspace(host, roomThread) : undefined;
  const cwd = options.cwd ?? roomWorkspace?.cwd ?? (routedPi ? piCwd : undefined);
  const resetEffort = !thread.effort && shouldResetEffort(host, thread.id, turnId, undefined);
  const piRolloverSalt = payloadResult.autoRolledOver ? turnId : undefined;
  const sent = host.sendToDaemon(
    buildDaemonTurnStartPayload({
      routedPi,
      turnId,
      threadId: thread.id,
      model,
      prompt: payloadResult.prompt,
      mode,
      daemonId: targetCheck.daemonId,
      connectionEpoch: targetCheck.connectionEpoch,
      leaseEpoch: options.leaseEpoch ?? 0,
      apiTarget: targetCheck.apiTarget,
      sessionId: payloadResult.effectiveAcpSessionId,
      identityPrompt: payloadResult.identityPrompt,
      recoveryPrompt: payloadResult.recoveryPrompt,
      piContextKey: JSON.stringify([
        bot.id,
        payloadResult.identityVersion,
        options.readonly === true,
        mode,
        ...(roomWorkspace ? [cwd ?? null] : []),
        ...(piRolloverSalt ? [piRolloverSalt] : []),
      ]),
      goalId: options.goalId,
      stepId: options.stepId,
      attempt: options.attempt,
      slotId: options.slotId ?? (roomWorkspace && options.readonly ? `room:${thread.id}` : undefined),
      readonly: options.readonly,
      cwd,
      roomId: roomWorkspace?.roomId,
      refDirs: thread.refDirs,
      attachments: options.attachments,
      inputArtifacts: options.inputArtifacts,
      cTools: cToolNames,
      mcpServers: directMcpServers,
      boundSkills: payloadResult.boundSkills,
      effort: thread.effort,
      resetEffort,
    }),
    { daemonId: targetCheck.daemonId, connectionEpoch: targetCheck.connectionEpoch },
  );
  if (!sent) finishTurn(host, turnId, "failed", "无法发送任务到本地 daemon", undefined, { failureClass: "before_accept" });
  else recordTrace(host, turnId, "phase:sent", "phase", { phase: "sent" });
  return { ok: true, turnId, user, assistant };
}

export function createTurn(host: TurnHost, threadId: string, text: string, options: StartTurnOptions = {}): StartTurnResult {
  const entry = validateCreateTurnEntry(host, threadId, text, options);
  if (!entry.ok) return entry;
  const { thread, threadBot, displayText } = entry;
  const goalBinding = validateTurnGoalBinding(host, threadId, threadBot.id, options);
  if (!goalBinding.ok) return goalBinding;
  const { boundGoal, boundStep } = goalBinding;
  const botCheck = resolveCreateTurnBot(host, thread, threadBot, displayText, options, boundGoal, boundStep);
  if (!botCheck.ok) return botCheck;
  const bot = botCheck.bot;

  const model = modelForTurn(host, thread, bot);
  const mode = options.mode ?? "execute";
  const memoryQuery = options.memoryQuery ?? displayText;
  const directRoom = thread.roomId ? host.room(thread.roomId) : undefined;
  if (!options.goalId && thread.kind !== "lane") {
    const activeLimits = directRoom?.settings?.executionLimits ?? bot.executionLimits;
    const isBoost = Boolean(options.boostMode || thread.boostMode || directRoom?.settings?.boostMode || directRoom?.settings?.autoReplies === -1);
    const guard = directRoom ? readRoomBoostGuard(host.one, directRoom.id) : readThreadBoostGuard(host.one, thread.id);
    const limitVerdict = evaluateExecutionLimits(activeLimits, guard, isBoost);
    if (!limitVerdict.ok) {
      return { ok: false, status: 409, code: limitVerdict.code, error: limitVerdict.reason };
    }
  }
  const { effectivePerms: directPerms, cToolNames } = resolveTurnCTools(
    host,
    thread,
    bot,
    mode,
    options.readonly === true,
    model,
    Boolean(options.goalId || options.stepId),
    directRoom,
  );
  const targetCheck = host.validateTurnExecutionTarget(thread, bot, model, {
    daemonId: options.daemonId,
    connectionEpoch: options.connectionEpoch,
    mode,
    goalId: options.goalId,
    attachments: options.attachments,
    displayText,
    memoryQuery,
  });
  if (!targetCheck.ok) return { ok: false, status: targetCheck.status, code: targetCheck.code, error: targetCheck.error };

  const now = Date.now();
  const turnId = options.turnId ?? crypto.randomUUID();
  const budgetSnapshot = options.budget ?? (boundGoal ? buildTaskBudgetSnapshot(boundGoal) : undefined);
  const contextResult = buildTaskContext({
    turnId,
    threadId,
    botId: bot.id,
    daemonId: targetCheck.daemonId,
    ...(options.goalId === undefined ? {} : { goalId: options.goalId }),
    ...(options.stepId === undefined ? {} : { stepId: options.stepId }),
    ...(options.attempt === undefined ? {} : { attempt: options.attempt }),
    connectionEpoch: targetCheck.connectionEpoch,
    ...(options.leaseEpoch === undefined ? {} : { leaseEpoch: options.leaseEpoch }),
    scope: options.scope ?? (thread.roomId ? { kind: "room", id: thread.roomId } : { kind: "personal" }),
    ...(boundGoal ? { objective: boundGoal.objective, acceptance: boundGoal.acceptance } : {}),
    ...(options.dependencyResults === undefined ? {} : { dependencyResults: options.dependencyResults }),
    ...(options.inputArtifacts === undefined ? {} : { inputArtifacts: options.inputArtifacts }),
    ...(budgetSnapshot === undefined ? {} : { budget: budgetSnapshot }),
    createdAt: now,
  });
  if (!contextResult.ok) return { ok: false, status: 409, error: `任务上下文无效（${contextResult.code}）：${contextResult.reason}` };

  const directMcpCount = resolveTurnMcpServers(host, {
    mode,
    readonly: options.readonly === true,
    isGoalTurn: Boolean(options.goalId || options.stepId),
    connectorLevel: directPerms.connector,
  })?.length ?? 0;
  const payloadResult = buildTurnPayloadWithAutoCompaction(host, {
    thread,
    bot,
    model,
    daemonId: targetCheck.daemonId,
    turnId,
    cutoffCreatedAt: now,
    displayText,
    memoryQuery,
    overridePrompt: options.prompt,
    newSession: options.newSession,
    mode,
    isGoalTurn: Boolean(options.goalId),
    hasBrowserControl: cToolNames.includes("browser_control"),
    hasMemoryTools: cToolNames.includes("memory_search") || cToolNames.includes("memory_propose"),
    hasDocumentTools: cToolNames.includes("document_create"),
    hasTeamTools: cToolNames.includes("list_bots") || cToolNames.includes("manage_room") || cToolNames.includes("create_bot") || cToolNames.includes("delete_bot") || cToolNames.includes("ask_model"),
    hasReadHandoffTool: cToolNames.includes("read_handoff"),
    toolCount: cToolNames.length + directMcpCount,
    ...(options.memorySelection ? { memorySelection: options.memorySelection } : {}),
  });
  if (!payloadResult.ok) return { ok: false, status: payloadResult.status, code: payloadResult.code, error: payloadResult.error };
  host.sql.exec(
    "UPDATE turns SET identity_version = ?, new_session = CASE WHEN ? = 1 THEN 1 ELSE new_session END WHERE id = ?",
    payloadResult.identityVersion ?? null,
    payloadResult.autoRolledOver ? 1 : 0,
    turnId,
  );

  const { user, assistant } = persistCreatedTurn({
    host,
    thread,
    bot,
    turnId,
    model,
    mode,
    displayText,
    now,
    daemonId: targetCheck.daemonId,
    connectionEpoch: targetCheck.connectionEpoch,
    contextVersion: contextResult.value.contextVersion,
    contextJson: JSON.stringify(contextResult.value),
    pendingSeenIds: payloadResult.pendingSeenIds,
    memorySelection: payloadResult.memorySelection,
    identityVersion: payloadResult.identityVersion,
    memoryVersion: payloadResult.memoryVersion,
    cToolNames,
    options,
  });
  recordPayloadTraces(host, turnId, payloadResult);
  if (boundGoal) {
    recordTrace(host, turnId, `budget:ledger:${turnId}`, "config", {
      goalId: boundGoal.id,
      stepId: options.stepId ?? null,
      attempt: options.attempt ?? 0,
      kind: mode === "plan" ? "plan" : "step",
      ...(budgetSnapshot === undefined ? {} : { budget: budgetSnapshot }),
      summary: getGoalBudgetSummary(host, boundGoal.id),
    });
  }

  return dispatchDirectTurnToDaemon({
    host,
    thread,
    bot,
    turnId,
    model,
    mode,
    user,
    assistant,
    targetCheck,
    payloadResult,
    cToolNames,
    directPerms,
    options,
  });
}

export function startTurn(host: TurnHost, threadId: string, text: string, options: StartTurnOptions = {}): Response {
  const result = createTurn(host, threadId, text, options);
  if (!result.ok) {
    return jsonResponse({ error: result.error, ...("code" in result ? { code: result.code } : {}) }, result.status);
  }
  return jsonResponse({ message: result.user, assistant: result.assistant, turn: turnById(host, result.turnId) }, 201);
}

export async function continueRoomRounds(host: TurnHost, roomId: string, body: unknown): Promise<Response> {
  const room = host.room(roomId);
  if (!room) return roomError(404, "ROOM_NOT_FOUND", "房间不存在");
  const thread = host.thread(room.threadId);
  if (!thread) return roomError(404, "TOPIC_NOT_FOUND", "当前话题不存在");
  if (thread.activeTurnId || hasQueuedTurns(host, thread.id)) {
    return roomError(409, "TOPIC_BUSY", "当前话题正在运行，请等待完成");
  }
  const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
  let nextSettings = room.settings ?? parseRoomSettings(room, {})!;
  if (record.enableBoost === true) {
    nextSettings = { ...nextSettings, boostMode: true, autoReplies: nextSettings.autoReplies <= 0 ? -1 : nextSettings.autoReplies };
  } else if (typeof record.raiseLimitTo === "number" && Number.isInteger(record.raiseLimitTo)) {
    const clamped = record.raiseLimitTo === -1 ? -1 : Math.max(1, Math.min(100, record.raiseLimitTo));
    nextSettings = { ...nextSettings, autoReplies: clamped, ...(clamped === -1 ? { boostMode: true } : {}) };
  } else if (!nextSettings.boostMode && (nextSettings.autoReplies ?? 0) <= 0) {
    nextSettings = { ...nextSettings, autoReplies: 1 };
  }

  const lastAssistantRow = host.one<Row>(
    `SELECT m.*, t.source_message_id AS turn_source_msg_id, t.round_id AS turn_round_id
     FROM messages m
     LEFT JOIN turns t ON t.id = m.turn_id
     WHERE m.thread_id = ? AND m.role = 'assistant'
     ORDER BY m.created_at DESC, m.id DESC LIMIT 1`,
    thread.id,
  );
  const activeMembers = room.members.filter((m) => !m.removedAt);
  const mentioned = lastAssistantRow
    ? resolveAutoHandoffTargets(host, room, thread, asString(lastAssistantRow.text), asString(lastAssistantRow.bot_id))
    : [];
  const targets = mentioned.length > 0
    ? mentioned
    : (() => {
        const coord = host.botById(room.coordinatorBotId);
        return coord && activeMembers.some((m) => m.botId === coord.id) ? [coord] : [];
      })();
  if (targets.length === 0) {
    return roomError(409, "NO_CONTINUE_TARGET", "未找到可继续交接的在场成员");
  }

  const sourceMessageId =
    (lastAssistantRow?.source_message_id ? asString(lastAssistantRow.source_message_id) : "") ||
    (lastAssistantRow?.turn_source_msg_id ? asString(lastAssistantRow.turn_source_msg_id) : "") ||
    asString(
      host.one<Row>("SELECT id FROM messages WHERE thread_id = ? AND role = 'user' ORDER BY created_at DESC LIMIT 1", thread.id)?.id,
    );
  if (!sourceMessageId) {
    return roomError(409, "NO_SOURCE_MESSAGE", "当前话题还没有可继续的用户提问");
  }
  const roundId = (lastAssistantRow?.round_id ? asString(lastAssistantRow.round_id) : "") || crypto.randomUUID();
  const now = Date.now();
  resetRoomBoostGuard(host.sql, roomId);
  host.sql.exec(
    "UPDATE rooms SET settings_json = ?, paused = 0, auto_rounds_used = 1, round_limited = 0, updated_at = ?, version = version + 1 WHERE id = ?",
    JSON.stringify(nextSettings),
    now,
    roomId,
  );
  const updatedRoom = host.room(roomId)!;
  enqueueAutoHandoffTurns(host, updatedRoom, thread, targets, sourceMessageId, roundId, lastAssistantRow ? {
    upstreamMessageId: asString(lastAssistantRow.id),
    upstreamTurnId: lastAssistantRow.turn_id ? asString(lastAssistantRow.turn_id) : undefined,
    fromBotId: lastAssistantRow.bot_id ? asString(lastAssistantRow.bot_id) : updatedRoom.coordinatorBotId,
  } : undefined);
  host.publish("room.upsert", { room: host.room(roomId)! });
  dispatchNextQueuedTurn(host, thread.id);
  return jsonResponse({ ok: true, room: host.room(roomId)! });
}
