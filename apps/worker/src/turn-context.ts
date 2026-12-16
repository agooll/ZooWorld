import {findSkill} from "./thread-skills.ts";
import {
  isDirectModelReference,
  isMultiAcpModelReference,
  isPiModelReference,
  normalizeLegacyModelId,
  parseMentions,
  parsePiModelId,
  resolveEffectiveMemberSkills,
  resolveRoomMention,
  resolveRoomMentions,
} from "../../../packages/protocol/src/index.ts";
import type {
  AttachmentInfo,
  BotInfo,
  ContextScope,
  MemoryInfo,
  MessageInfo,
  RoomInfo,
  RoomRouteKind,
  ThreadInfo,
  TraceMemorySelection,
  TurnInfo,
  TurnMode,
} from "../../../packages/protocol/src/index.ts";
import { memorySelectionTrace } from "./context-visibility.ts";
import { buildTaskContext } from "./contracts.ts";
import { buildIncrementalMemoryDeltaBlock, latestCompactionForThread } from "./context-compaction.ts";
import { asNumber, asString, type Row } from "./do-utils.ts";
import { readRoomBoostGuard } from "./boost-guard.ts";
import { buildMemoryContext, selectMemories } from "./goals.ts";
import { buildHandoffPromptTranscript, recordRoomHandoff } from "./handoff-store.ts";
import { formatUserProfilePrompt, getUserProfile } from "./memory-dream.ts";
import { searchVisibleMemoriesForThread } from "./memory-index.ts";
import {
  buildIdentityCore,
  buildModeGuard,
  buildRoomAnnouncementBlock,
  buildSharedTranscriptBlock,
  buildVisibleRoomMembersBlock,
  identityVersion,
  modelIdentityLine,
} from "./identity.ts";
import { buildRoomPromptContext, formatSharedRoomTranscript } from "./room-interaction.ts";
import { recordMutedMentionsToBacklog } from "./message-social.ts";
import { buildThreadRecoverySummary, type RecoverySummaryMessage } from "./thread-summary.ts";
import { syncAndBuildCheckpointRecovery } from "./thread-checkpoints.ts";
import {
  assembleBudgetedPrompt,
  computeReusedSessionTokens,
  resolveWindowForModel,
  type ContextBudgetTrace,
} from "./context-budget.ts";
import {
  formatEngineCapabilityNotice,
  resolveHostEngineCapabilities,
  resolveHostTurnIntersection,
  validateTurnRequirementAgainstMatrix,
} from "./engine-capabilities.ts";
import { hasQueuedTurns, messageFromRow, recordTrace, saveMessage, turnById } from "./turn-queries.ts";
import type { TurnHost } from "./turn-types.ts";

export function scopeForThread(host: TurnHost, threadId: string | undefined): ContextScope {
  const thread = threadId ? host.thread(threadId) : undefined;
  return thread?.roomId ? { kind: "room", id: thread.roomId } : { kind: "personal" };
}

/**
 * 本轮实际使用的模型：本会话覆盖 > 执行机器人默认 > 执行端兜底。
 *
 * 不再按「房间里换了个 bot」临时改道；统一真值链普通直聊与房间共用。
 */
export function modelForTurn(host: TurnHost, thread: ThreadInfo, bot: BotInfo): string {
  if (thread.followsBotModel === false && thread.modelOverride) return thread.modelOverride;
  const botModel = bot.model?.trim();
  if (botModel) return botModel;
  return thread.model || host.engine().defaultModel;
}

/**
 * P4 受控 Router：仅用于房间主线程的用户消息。
 * 显式 targetBotId 也必须通过成员校验；否则按首个有效提及/协调者回退解析。
 */
export function resolveRoomTurnBot(
  host: TurnHost,
  thread: ThreadInfo,
  text: string,
  targetBotId?: string,
): { ok: true; bot: BotInfo } | { ok: false; status: number; code: string; error: string } {
  const roomId = thread.roomId;
  if (!roomId) return { ok: false, status: 409, code: "ROOM_MISSING", error: "房间会话缺少房间绑定" };
  const room = host.room(roomId);
  if (!room) return { ok: false, status: 409, code: "ROOM_MISSING", error: "房间不存在，拒绝派发" };
  const memberRows = host.roomMemberRows(roomId);
  const activeIds = new Set(memberRows.filter((row) => !row.removed_at).map((row) => asString(row.bot_id)));
  const removedIds = new Set(memberRows.filter((row) => row.removed_at).map((row) => asString(row.bot_id)));
  if (targetBotId) {
    const target = host.botById(targetBotId);
    if (!target) return { ok: false, status: 400, code: "UNKNOWN_ROOM_MEMBER", error: "指定的机器人不存在" };
    if (!activeIds.has(target.id)) {
      return {
        ok: false,
        status: 409,
        code: removedIds.has(target.id) ? "ROOM_MEMBER_REMOVED" : "UNKNOWN_ROOM_MEMBER",
        error: removedIds.has(target.id) ? `${target.name} 已被移出当前房间` : `${target.name} 不在当前房间成员中`,
      };
    }
    return { ok: true, bot: target };
  }
  const resolution = resolveRoomMention({
    text,
    bots: host.allBots().map((bot) => ({ id: bot.id, name: bot.name })),
    activeMemberIds: activeIds,
    removedMemberIds: removedIds,
    coordinatorBotId: room.coordinatorBotId,
  });
  if (!resolution.ok) {
    return { ok: false, status: resolution.code === "UNKNOWN_ROOM_MEMBER" ? 400 : 409, code: resolution.code, error: resolution.error };
  }
  const bot = host.botById(resolution.botId);
  if (!bot) return { ok: false, status: 409, code: "ROOM_MEMBER_REMOVED", error: "房间执行机器人不存在" };
  return { ok: true, bot };
}

export function resolveRoomTurnTargets(
  host: TurnHost,
  thread: ThreadInfo,
  text: string,
  targetBotId?: string,
):
  | { ok: true; bots: BotInfo[]; routeKind: RoomRouteKind }
  | { ok: false; status: number; code: string; error: string } {
  const roomId = thread.roomId;
  if (!roomId) return { ok: false, status: 409, code: "ROOM_MISSING", error: "房间会话缺少房间绑定" };
  const room = host.room(roomId);
  if (!room) return { ok: false, status: 409, code: "ROOM_MISSING", error: "房间不存在，拒绝派发" };
  const memberRows = host.roomMemberRows(roomId);
  const activeIds = new Set(memberRows.filter((row) => !row.removed_at).map((row) => asString(row.bot_id)));
  const removedIds = new Set(memberRows.filter((row) => row.removed_at).map((row) => asString(row.bot_id)));
  if (targetBotId) {
    const target = host.botById(targetBotId);
    if (!target) return { ok: false, status: 400, code: "UNKNOWN_ROOM_MEMBER", error: "指定的机器人不存在" };
    if (!activeIds.has(target.id)) {
      return {
        ok: false,
        status: 409,
        code: removedIds.has(target.id) ? "ROOM_MEMBER_REMOVED" : "UNKNOWN_ROOM_MEMBER",
        error: removedIds.has(target.id) ? `${target.name} 已被移出当前房间` : `${target.name} 不在当前房间成员中`,
      };
    }
    return { ok: true, bots: [target], routeKind: "mention" };
  }
  const resolution = resolveRoomMentions({
    text,
    bots: host.allBots().map((bot) => ({ id: bot.id, name: bot.name })),
    activeMemberIds: activeIds,
    removedMemberIds: removedIds,
    coordinatorBotId: room.coordinatorBotId,
  });
  if (!resolution.ok) {
    const status = resolution.code === "UNKNOWN_ROOM_MEMBER" ? 400 : 409;
    return { ok: false, status, code: resolution.code, error: resolution.error };
  }
  const bots: BotInfo[] = [];
  for (const botId of resolution.botIds) {
    const bot = host.botById(botId);
    if (!bot) {
      return { ok: false, status: 409, code: "ROOM_MEMBER_REMOVED", error: "房间执行机器人不存在" };
    }
    bots.push(bot);
  }
  return { ok: true, bots, routeKind: resolution.routeKind };
}

export function resolveSessionForTurn(
  host: TurnHost,
  thread: ThreadInfo,
  bot: BotInfo,
  model: string,
  daemonId: string,
  options: { newSession?: boolean; isGoalTurn?: boolean; identityVersion?: string; memoryVersion?: string } = {},
): string | undefined {
  const isApiModel = isDirectModelReference(model);
  const expectedIdentityVersion = options.identityVersion ?? "";
  if (thread.kind === "room" && !options.isGoalTurn) {
    if (isApiModel || options.newSession) {
      host.sql.exec("DELETE FROM room_bot_session_messages WHERE thread_id = ? AND bot_id = ?", thread.id, bot.id);
      host.sql.exec("DELETE FROM room_bot_sessions WHERE thread_id = ? AND bot_id = ?", thread.id, bot.id);
      return undefined;
    }
    const sessionRow = host.one<Row>(
      "SELECT acp_session_id, model, daemon_id, identity_version FROM room_bot_sessions WHERE thread_id = ? AND bot_id = ?",
      thread.id,
      bot.id,
    );
    const identityMatches = expectedIdentityVersion
      ? asString(sessionRow?.identity_version) === expectedIdentityVersion
      : true;
    if (
      sessionRow
      && sessionRow.acp_session_id
      && identityMatches
      && asString(sessionRow.model) === model
      && asString(sessionRow.daemon_id) === daemonId
    ) {
      return asString(sessionRow.acp_session_id);
    }
    if (sessionRow) {
      // 身份或执行目标已变化：旧会话不能继续代表当前配置，主动轮换（记忆更新改为增量同步，不清理 KV 缓存）。
      host.sql.exec("DELETE FROM room_bot_session_messages WHERE thread_id = ? AND bot_id = ?", thread.id, bot.id);
      host.sql.exec("DELETE FROM room_bot_sessions WHERE thread_id = ? AND bot_id = ?", thread.id, bot.id);
    }
    return undefined;
  }

  let effectiveAcpSessionId = options.newSession || isApiModel ? undefined : thread.acpSessionId;
  if (thread.acpSessionId && isApiModel) {
    host.sql.exec("UPDATE threads SET acp_session_id = NULL, acp_identity_version = NULL, acp_memory_version = NULL WHERE id = ?", thread.id);
    effectiveAcpSessionId = undefined;
  }
  if (effectiveAcpSessionId && expectedIdentityVersion) {
    const stored = host.one<Row>("SELECT acp_identity_version FROM threads WHERE id = ?", thread.id);
    if (asString(stored?.acp_identity_version) !== expectedIdentityVersion) {
      // 旧会话里注入的是旧身份；配置已变，换新会话重新装配。
      host.sql.exec("UPDATE threads SET acp_session_id = NULL, acp_identity_version = NULL, acp_memory_version = NULL WHERE id = ?", thread.id);
      effectiveAcpSessionId = undefined;
    }
  }
  return effectiveAcpSessionId;
}

export function selectSharedRoomHistory(
  host: TurnHost,
  thread: ThreadInfo,
  bot: BotInfo,
  effectiveAcpSessionId: string | undefined,
  excludeSourceMessageId: string | undefined,
  excludeTurnId: string,
  cutoffCreatedAt: number,
  options: { turnId?: string; hasReadHandoffTool?: boolean; maxChars?: number; maxMessages?: number } = {},
): { text: string; includedMessageIds: string[]; totalEligible?: number; truncatedByBudget?: boolean } {
  if (thread.kind !== "room" || !thread.roomId) {
    return { text: "", includedMessageIds: [] };
  }
  const seenIds = new Set<string>();
  if (effectiveAcpSessionId) {
    const seenRows = host.query<Row>(
      "SELECT message_id FROM room_bot_session_messages WHERE thread_id = ? AND bot_id = ? AND acp_session_id = ?",
      thread.id,
      bot.id,
      effectiveAcpSessionId,
    );
    for (const row of seenRows) {
      const id = asString(row.message_id);
      if (id) seenIds.add(id);
    }
  }

  const msgRows = host.query<Row>(
    `SELECT * FROM messages WHERE thread_id = ? AND TRIM(text) <> '' ORDER BY created_at ASC, id ASC`,
    thread.id,
  );
  const msgCreatedById = new Map<string, number>();
  for (const row of msgRows) {
    msgCreatedById.set(asString(row.id), asNumber(row.created_at));
  }
  const turnsById = new Map<string, Row>();
  const turnsBySourceMsg = new Map<string, Row[]>();
  for (const tRow of host.query<Row>(
    "SELECT id, status, goal_id, source_message_id, created_at FROM turns WHERE thread_id = ?",
    thread.id,
  )) {
    const tid = asString(tRow.id);
    turnsById.set(tid, tRow);
    const srcId = tRow.source_message_id ? asString(tRow.source_message_id) : "";
    if (srcId) {
      const list = turnsBySourceMsg.get(srcId) ?? [];
      list.push(tRow);
      turnsBySourceMsg.set(srcId, list);
    }
  }

  const eligible: MessageInfo[] = [];
  for (const row of msgRows) {
    const msg = messageFromRow(row);
    if (!msg.text.trim()) continue;
    if (excludeSourceMessageId && msg.id === excludeSourceMessageId) {
      continue;
    }
    if (msg.turnId === excludeTurnId) continue;
    if (seenIds.has(msg.id)) continue;

    if (msg.role === "assistant") {
      if (!msg.turnId) continue;
      const tRow = turnsById.get(msg.turnId);
      if (!tRow || tRow.goal_id !== null || asString(tRow.status) !== "completed") continue;
      const srcId = msg.sourceMessageId ?? (tRow.source_message_id ? asString(tRow.source_message_id) : undefined);
      const anchorCreatedAt = srcId && msgCreatedById.has(srcId) ? msgCreatedById.get(srcId)! : msg.createdAt;
      if (anchorCreatedAt > cutoffCreatedAt) continue;
      eligible.push(msg);
      continue;
    }

    if (msg.createdAt > cutoffCreatedAt) continue;
    const linked = [...(turnsBySourceMsg.get(msg.id) ?? [])];
    if (msg.turnId) {
      const tRow = turnsById.get(msg.turnId);
      if (tRow && !linked.some((item) => asString(item.id) === asString(tRow.id))) {
        linked.push(tRow);
      }
    }
    if (linked.some((item) => item.goal_id !== null && item.goal_id !== undefined)) continue;
    if (linked.length > 0 && !linked.some((item) => ["completed", "failed", "cancelled"].includes(asString(item.status)))) {
      continue;
    }
    eligible.push(msg);
  }

  if (options.turnId && host.sql && typeof host.one === "function") {
    const handoffRes = buildHandoffPromptTranscript(
      {
        sql: host.sql,
        query: host.query,
        one: host.one,
        thread: host.thread,
        allBots: host.allBots,
        botById: host.botById,
        isRoomMember: host.isRoomMember,
        recordTrace: (tId, key, kind, payload, allow) => recordTrace(host, tId, key, kind, payload, allow),
      },
      {
        thread,
        bot,
        turnId: options.turnId,
        allEligibleMessages: eligible,
        ...(options.maxChars !== undefined ? { maxChars: options.maxChars } : {}),
        ...(options.maxMessages !== undefined ? { maxMessages: options.maxMessages } : {}),
        hasReadHandoffTool: Boolean(options.hasReadHandoffTool),
      },
    );
    if (handoffRes.handled) {
      return {
        text: handoffRes.text,
        includedMessageIds: handoffRes.includedMessageIds,
        totalEligible: eligible.length,
        truncatedByBudget: handoffRes.deliveryMode !== "full",
      };
    }
  }

  const formatted = formatSharedRoomTranscript(
    eligible,
    host.allBots(),
    options.maxChars !== undefined || options.maxMessages !== undefined
      ? { ...(options.maxChars !== undefined ? { maxChars: options.maxChars } : {}), ...(options.maxMessages !== undefined ? { maxMessages: options.maxMessages } : {}) }
      : undefined,
  );
  return {
    ...formatted,
    totalEligible: eligible.length,
    truncatedByBudget: formatted.includedMessageIds.length < eligible.length,
  };
}

export function validateTurnExecutionTarget(
  host: TurnHost,
  _thread: ThreadInfo,
  _bot: BotInfo,
  model: string,
  options: {
    daemonId?: string;
    connectionEpoch?: number;
    mode?: TurnMode;
    goalId?: string;
    attachments?: AttachmentInfo[];
    displayText: string;
    memoryQuery?: string;
    sharedTranscript?: string;
    roomContext?: ReturnType<typeof buildRoomPromptContext>;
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
  | { ok: false; status: number; code?: string; error: string; offlineOrTransient?: boolean } {
  const normalizedModel = normalizeLegacyModelId(model);
  const isPiModel = isPiModelReference(normalizedModel);
  const mode = options.mode ?? "execute";
  const extraAcp = isMultiAcpModelReference(normalizedModel);
  const matrixCheck = validateTurnRequirementAgainstMatrix(host, {
    model: normalizedModel,
    mode,
    isGoalTurn: Boolean(options.goalId),
    hasAttachments: Boolean(options.attachments?.length),
  });
  if (!matrixCheck.check.ok) {
    return { ok: false, status: 400, code: matrixCheck.check.code, error: matrixCheck.check.reason };
  }

  if (isPiModel) {
    const parsed = parsePiModelId(normalizedModel);
    if (!parsed) {
      return { ok: false, status: 400, code: "INVALID_MODEL", error: "本机模型标识格式无效" };
    }
    const profile = host.apiProfile(parsed.profileId);
    if (!profile || !profile.enabled || !profile.models.some((item) => item.id === parsed.modelId)) {
      return { ok: false, status: 400, code: "MODEL_UNAVAILABLE", error: "对应的 API 模型配置不存在或已禁用" };
    }
    const ready = host.readyDaemonsForProfile(profile.id, profile.configFingerprint)
      .filter((item) => host.daemonSupports("pi.rpc.v1", item.daemonId));
    let daemonId: string;
    if (options.daemonId) {
      const matched = ready.find((item) => item.daemonId === options.daemonId);
      if (!matched) {
        return {
          ok: false,
          status: 503,
          code: "API_DAEMON_NOT_READY",
          error: "指定的执行机未完成该 API 模型的本地授权或已离线",
          offlineOrTransient: !host.daemonStatus().online,
        };
      }
      daemonId = matched.daemonId;
    } else {
      const primary = host.primaryDaemonId();
      const chosen = (primary && ready.find((item) => item.daemonId === primary)) ?? ready[0];
      if (!chosen) {
        return {
          ok: false,
          status: 503,
          code: "API_DAEMON_NOT_READY",
          error: "没有已完成本地授权的在线执行机可执行该 API 模型",
          offlineOrTransient: !host.daemonStatus().online,
        };
      }
      daemonId = chosen.daemonId;
    }
    const connectionEpoch = options.connectionEpoch ?? host.daemonRow(daemonId)?.connection_epoch;
    if (typeof connectionEpoch !== "number") {
      return { ok: false, status: 503, error: "本地 daemon 连接尚未完成握手，请稍后重试", offlineOrTransient: true };
    }
    return {
      ok: true,
      model: normalizedModel,
      isPiModel,
      daemonId,
      connectionEpoch,
      apiTarget: {
        profileId: profile.id,
        modelId: parsed.modelId,
        configFingerprint: profile.configFingerprint,
      },
    };
  }

  if (!host.daemonStatus().online) {
    return { ok: false, status: 503, error: "本地 daemon 离线，请先启动 npm run dev:daemon", offlineOrTransient: true };
  }
  let daemonId = options.daemonId ?? host.primaryDaemonId();
  let rebound = false;
  // 原绑定的执行机可能已离线（例如从本机搬到服务器）：改派到当前在线的主执行机，
  // 否则每发一条消息都会立刻失败。
  if (daemonId) {
    const boundStatus = asString(host.daemonRow(daemonId)?.status, "");
    if (boundStatus !== "online") {
      const onlinePrimary = host.primaryDaemonId();
      if (onlinePrimary && onlinePrimary !== daemonId) {
        daemonId = onlinePrimary;
        rebound = true;
      }
    }
  }
  if (extraAcp && (daemonId !== host.primaryDaemonId() || !host.availableModels().some((entry) => entry.id === normalizedModel && entry.executable))) {
    return { ok: false, status: 400, code: "MODEL_UNAVAILABLE", error: "主执行端未启用该 ACP 模型，请切换模型或刷新执行端" };
  }
  if (!daemonId) {
    return { ok: false, status: 503, error: "本地 daemon 离线，请先启动 npm run dev:daemon", offlineOrTransient: true };
  }
  const connectionEpoch = options.connectionEpoch ?? host.daemonRow(daemonId)?.connection_epoch;
  if (typeof connectionEpoch !== "number") {
    return { ok: false, status: 503, error: "本地 daemon 连接尚未完成握手，请稍后重试", offlineOrTransient: true };
  }
  return { ok: true, model: normalizedModel, isPiModel: false, daemonId, connectionEpoch, ...(rebound ? { rebound: true } : {}) };
}

/**
 * R-A/P1：从 Aster 自己落盘的记录整理一份有预算的续接摘要。
 * 与共享房间历史使用同一套过滤：cutoff 之前的消息、assistant 必须来自已完成且
 * 非目标的轮次、目标轮整体剔除、目标轮本身不出现；未完成/未验证输出不得进入摘要。
 * 只读取本线程记录，不跨线程、不读机器人私有内容；摘要也不改变任何恢复/重试资格。
 */
export function buildCheckpointRecoveryWithStats(
  host: TurnHost,
  threadId: string,
  _turnId: string,
  cutoffCreatedAt: number,
  sourceMessageId?: string,
  maxChars?: number,
): { summary: string; cacheHit: boolean; scannedMessages: number; version: number } {
  if (!host.sql || typeof host.one !== "function" || typeof host.runTx !== "function") {
    return { summary: "", cacheHit: false, scannedMessages: 0, version: 0 };
  }
  const result = syncAndBuildCheckpointRecovery(
    {
      sql: host.sql,
      query: (sqlText, ...args) => host.query<Row>(sqlText, ...args),
      one: (sqlText, ...args) => host.one<Row>(sqlText, ...args),
      runTx: (fn) => host.runTx(fn),
    },
    {
      threadId,
      cutoffCreatedAt,
      sourceMessageId,
      maxChars,
    },
  );
  return {
    summary: result.summary,
    cacheHit: result.cacheHit,
    scannedMessages: result.scannedMessages,
    version: result.version,
  };
}

export function buildRecoverySummaryForThread(
  host: TurnHost,
  threadId: string,
  turnId: string,
  cutoffCreatedAt: number,
  sourceMessageId?: string,
): string {
  return buildCheckpointRecoveryWithStats(host, threadId, turnId, cutoffCreatedAt, sourceMessageId).summary;
}

export function buildTurnExecutionPayload(
  host: TurnHost,
  input: {
    thread: ThreadInfo;
    bot: BotInfo;
    model: string;
    daemonId: string;
    turnId: string;
    sourceMessageId?: string;
    cutoffCreatedAt: number;
    displayText: string;
    memoryQuery: string;
    overridePrompt?: string;
    newSession?: boolean;
    mode?: TurnMode;
    isGoalTurn?: boolean;
    hasBrowserControl?: boolean;
    hasMemoryTools?: boolean;
    hasDocumentTools?: boolean;
    hasTeamTools?: boolean;
    hasReadHandoffTool?: boolean;
    toolCount?: number;
    /** B1：调用方已经为同一轮选好记忆（目标步骤/重试）时复用，避免再次选择。 */
    memorySelection?: { selected: MemoryInfo[]; recallTrace?: Record<string, unknown> };
  },
):
  | {
      ok: true;
      effectiveAcpSessionId: string | undefined;
      prompt: string;
      /** R-B：只在新建 ACP 会话时注入的身份核心块。 */
      identityPrompt?: string;
      /**
       * P0：续用会话时下发的续接摘要兜底。daemon 只有在本次确实重建了会话
       * （档位残留等）而 Worker 仍以为可续用时，才把它和身份块一起注入。
       */
      recoveryPrompt?: string;
      /** R-B：本轮实际装配的身份版本，落库用于判断会话是否过期。 */
      identityVersion?: string;
      /** C1：本轮实际装配的记忆版本；与身份版本平行用于会话轮换判定。 */
      memoryVersion?: string;
      pendingSeenIds: string[];
      memorySelection: TraceMemorySelection;
      memoryRecallTrace?: Record<string, unknown>;
      checkpointTrace?: Record<string, unknown>;
      contextBudgetTrace?: ContextBudgetTrace;
      skillBindingTrace?: Record<string, unknown>;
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
  | { ok: false; status: number; code: string; error: string; contextBudgetTrace?: ContextBudgetTrace } {
  const { thread, bot, model, daemonId } = input;
  // B1：prompt 与持久化元数据必须来自同一次选择；overridePrompt 未包含记忆时不额外选择。
  const searchOutcome = !input.memorySelection && !input.overridePrompt && typeof host.thread === "function" && typeof host.query === "function"
    ? searchVisibleMemoriesForThread(host, {
        threadId: thread.id,
        executingBotId: bot.id,
        query: input.memoryQuery,
        entry: "chat",
      })
    : undefined;
  const fallbackMemories = !input.memorySelection && !input.overridePrompt && !searchOutcome
    ? selectMemories(host.memoriesForThread(thread.id, bot.id), input.memoryQuery)
    : [];
  const selectedMemories = input.memorySelection?.selected ?? searchOutcome?.selected ?? fallbackMemories;
  const memoryRecallTrace = input.memorySelection?.recallTrace ?? searchOutcome?.recallTrace;
  const room = thread.roomId ? host.room(thread.roomId) : undefined;
  const roomContext = room && thread.kind === "room" && !input.isGoalTurn ? buildRoomPromptContext(room, host.allBots(), bot.id) : undefined;
  const promptBot = { id: bot.id, name: bot.name, roleDescription: bot.roleDescription, system: bot.system };
  const memberReadonly = Boolean(room?.members.some((m) => !m.removedAt && m.botId === bot.id && m.toolAccess === "readonly"));
  const resolvedMemberSkills = room
    ? resolveEffectiveMemberSkills(bot.skills, room.settings?.memberSkillCustomizations, bot.id)
    : resolveEffectiveMemberSkills(bot.skills);
  const enabledSkillItems = resolvedMemberSkills.items.filter((s) => s.enabled);
  const legacyRoomSkills = (room?.settings?.skills ?? []).filter((skill) => skill.botIds.includes(bot.id));
  const skillSignature = [
    ...enabledSkillItems.map((s) => `${s.id}:${s.name}:${s.version ?? ""}:${s.contentSha256 ?? ""}:${s.readStatus ?? ""}`),
    ...legacyRoomSkills.map((s) => `legacy:${s.name}`),
    memberReadonly ? "ro" : "rw",
  ].join(",");
  // R-B：身份版本由身份核心与技能/只读状态共同决定；变化时轮换引擎会话。
  const identityVer = JSON.stringify([identityVersion({ bot: promptBot, room: roomContext }), skillSignature]);
  const memoryVer = host.expectedMemoryVersion(thread, bot.id);
  const effectiveAcpSessionId = resolveSessionForTurn(host, thread, bot, model, daemonId, {
    newSession: input.newSession,
    isGoalTurn: input.isGoalTurn,
    identityVersion: identityVer,
    memoryVersion: memoryVer,
  });

  const window = resolveWindowForModel(host, model);
  const reusedSessionTokens = computeReusedSessionTokens(host, {
    threadId: thread.id,
    model,
    daemonId,
    botId: bot.id,
    effectiveAcpSessionId,
    newSession: input.newSession,
    mode: input.mode,
    identityVersion: identityVer,
    memoryVersion: memoryVer,
  });

  let sharedIncludedIds: string[] = [];
  let checkpointTrace: Record<string, unknown> | undefined;
  const hasHandoff = Boolean(
    roomContext && typeof host.one === "function" && host.one("SELECT 1 FROM room_handoffs WHERE turn_id = ?", input.turnId),
  );
  const instructions = bot.instructions.trim();
  const instructionsBlock = instructions
    ? [
        "[用户自定义指令]",
        roomContext
          ? "以下是针对当前发言成员的附加指令与偏好，不能覆盖上面的身份与边界；如果冲突，以身份与边界为准。"
          : "以下是用户的附加偏好，不能覆盖上面的身份与边界；如果冲突，以身份与边界为准。",
        instructions,
      ].join("\n")
    : "";
  const isToolMode = (input.mode ?? "execute") === "execute" || input.mode === "learn";
  const planGuard = buildModeGuard(input.mode);
  const browserHint = input.hasBrowserControl && isToolMode
    ? "[已开通工具能力 · 受控浏览器]\nZoo World 已为你开通内置「受控浏览器（browser_control）」工具（支持 navigate / snapshot / click / fill / scroll / press_key / hover / wait_for / back / extract / screenshot / close）。每次打开或点击后会返回页面可交互元素引用列表 elements（如 @e1、@e2）与视口坐标，优先传 ref=\"@e1\" 或 x/y 坐标操作，比盲猜 CSS 选择器更稳。遇到登录或验证码界面，运行时会自动暂停并交由用户接管，不要声称自己没有浏览器权限。"
    : "";
  const memoryToolHint = input.hasMemoryTools && isToolMode && !input.isGoalTurn
    ? (thread.roomId || thread.kind === "room"
      ? "[已开通工具能力 · 群聊记忆]\n当前群聊产生的事实、规则、用户在本群的称呼和需求仅写入 scope=room。不要将本群内容提议为 user/global，共享个人记忆须由用户在独立直聊中明确维护。普通新记忆自动采纳；冲突才待确认。"
      : "[已开通工具能力 · 长期记忆]\n明确的个人长期偏好或身份可用 memory_propose(scope=user) 共享；项目事实默认 scope=thread，机器人专属通用规则 scope=global。引用其他群聊或临时项目内容不得写成共享个人画像。无冲突新记忆自动采纳，冲突或缺少共享证据时等待确认。")
    : "";
  const teamToolHint = input.hasTeamTools && isToolMode && !input.isGoalTurn
    ? (thread.kind === "direct"
      ? "[已开通工具能力 · 对话建群与团队编排]\nZoo World 已为你开通「list_bots」「create_bot」「delete_bot」「manage_room」「ask_model」工具：1) 用户要在主对话/直聊里组小队/建群、改群名或设群公告时，先用 list_bots 核对现有伙伴/模型/模板，若缺少合适专长角色可调用 create_bot 新建伙伴，再调用 manage_room（支持 create/rename/set_announcement/add_members/remove_members/new_topic/set_coordinator/archive/restore/delete）建群；更换协调者后可移出原成员；在主助手直聊可按明确要求删除指定群或伙伴，调用 manage_room(action=delete) 或 delete_bot(target)，永久删除须人工逐次审批，无撤销；归档可恢复。2) 需要不同模型的独立第二意见或深度复核时，可调用 ask_model(model, question) 开启隔离只读复核子会话。"
      : "[已开通工具能力 · 群务维护与跨模型复核]\nZoo World 已为你开通「list_bots」「manage_room」「create_bot」「ask_model」工具：群内只管理当前群；若要删除群或伙伴、切换有活动轮次的协调者，转到主助手直聊。若用户明确要求更新当前群的共同职责公告（action=\"set_announcement\"）、改群名、增减成员或新开群话题（new_topic），可直接调用 manage_room 处理；需要另一模型交叉核对结论时，可调用 ask_model。")
    : "";
  const pinnedNotes: string[] = [];
  if (input.hasDocumentTools && isToolMode && !input.isGoalTurn) {
    pinnedNotes.push("文档任务请优先使用 document_read、document_ocr（扫描件按页识别）、document_create、document_edit、document_convert、document_export。source 只填本轮文件名。生成或编辑成功会自动交付下载卡片，不要虚构路径或重复导出。转换为文字重排，需说明版式限制。");
  }

  const maybeMeta = (host as unknown as { metaGet?: (k: string) => unknown }).metaGet;
  if (typeof maybeMeta === "function") {
    if(thread.kind==="direct" && !input.isGoalTurn && !input.overridePrompt && isToolMode){
      const skill=findSkill(maybeMeta.call(host,"learned-skills:"+thread.id),input.displayText);
      if(skill)pinnedNotes.push("[本会话用户确认的技能 "+skill.trigger+" v"+skill.version+"] 仅按本轮要求使用，沿用当前工具权限和审批。\n"+skill.instructions);
    }
    const profileBlock = formatUserProfilePrompt(getUserProfile({ metaGet: (k) => maybeMeta.call(host, k) }));
    if (profileBlock) pinnedNotes.push(profileBlock);
  }
  if (!input.isGoalTurn && isToolMode) {
    pinnedNotes.push("[交互提问卡 · ask_user] 当需求存在关键歧义、需要用户在 2-8 个方案间拍板时，可调用 ask_user(question, options, multiSelect) 弹出可点选卡片，避免把多个问题堆在一段纯文字里。");
    pinnedNotes.push("[长程时间与进度工具 · check_back / wait_until / schedule_routine / todo_update] 需要延时跟进可调用 check_back(delaySeconds, reason, prompt)；等待网页/文件/进程/机器人空闲可用零消耗条件的 wait_until；设置长期定时任务用 schedule_routine；多步骤任务可用 todo_update 维护进度清单以便自动衔接。");
    pinnedNotes.push("[技能开关自主生成与管理 · manage_skill] 你已开通 manage_skill(action=\"list\"|\"create\"|\"update\"|\"toggle\"|\"delete\") 工具。当用户在对话中希望你新增技能、把聊出来的工作流/SOP沉淀为技能、或开关某个技能时，可直接调用 manage_skill(action=\"create\", name, description, instructions, enabled=true) 写入你的「技能」开关页（会实时显示为可切换开关并在后续轮次生效）；若在群聊中用户要求仅本群生效，传 scope=\"room\"。");
  }
  if (typeof host.query === "function" && typeof host.one === "function") {
    const pinnedRows = host.query<Row>(
      "SELECT role, text FROM messages WHERE thread_id = ? AND pinned = 1 ORDER BY created_at DESC LIMIT 5",
      thread.id,
    );
    if (pinnedRows.length > 0) {
      let rem = 900;
      const lines: string[] = [];
      for (const r of pinnedRows.reverse()) {
        const snippet = asString(r.text).replace(/\s+/g, " ").trim().slice(0, Math.min(260, rem));
        if (!snippet) continue;
        lines.push(`- [${asString(r.role) === "user" ? "用户" : "助手"}] ${snippet}`);
        rem -= snippet.length;
        if (rem <= 0) break;
      }
      if (lines.length > 0) pinnedNotes.push(`[本会话置顶重点]\n${lines.join("\n")}`);
    }
    const lastAssistantRow = host.one<Row>(
      "SELECT reactions_json FROM messages WHERE thread_id = ? AND role = 'assistant' ORDER BY created_at DESC LIMIT 1",
      thread.id,
    );
    if (lastAssistantRow?.reactions_json && asString(lastAssistantRow.reactions_json).includes("👎")) {
      pinnedNotes.push("[用户反馈信号] 用户对上一条回复表达了 👎（不满意），请核对前提、补充实证或换一种更直接的方案。");
    }
    if (!input.isGoalTurn && isToolMode) {
      const prevTurn = host.one<Row>(
        "SELECT id, status, error, stop_reason FROM turns WHERE thread_id = ? AND id <> ? ORDER BY created_at DESC, id DESC LIMIT 1",
        thread.id,
        input.turnId,
      );
      const prevStatus = prevTurn ? asString(prevTurn.status) : "";
      if (prevTurn && (prevStatus === "cancelled" || prevStatus === "failed")) {
        const prevMsg = host.one<Row>(
          "SELECT tools FROM messages WHERE turn_id = ? AND role = 'assistant' ORDER BY created_at DESC LIMIT 1",
          asString(prevTurn.id),
        );
        let toolsDesc = "";
        if (prevMsg?.tools) {
          try {
            const parsedTools = JSON.parse(asString(prevMsg.tools, "[]")) as Array<{ name?: string; title?: string; status?: string }>;
            if (Array.isArray(parsedTools) && parsedTools.length > 0) {
              const interrupted = parsedTools.filter((t) => t.status === "running");
              const tail = (interrupted.length > 0 ? interrupted : parsedTools.slice(-3))
                .map((t) => `${t.title || t.name || "工具"}(${t.status === "running" ? "中断时仍在运行" : t.status || "done"})`);
              toolsDesc = `；涉及工具：${tail.join("、")}`;
            }
          } catch {
            toolsDesc = "";
          }
        }
        const errNote = prevTurn.error ? `（原因：${asString(prevTurn.error).slice(0, 120)}）` : "";
        pinnedNotes.push(`[上次断点上下文] 上一轮次在执行中${prevStatus === "cancelled" ? "被中断" : "异常终止"}${errNote}${toolsDesc}。请先检查当前进度/工作区现状，从断点继续衔接处理，避免重复已完成的工作。`);
      }
    }
  }
  const capabilityHints = [browserHint, memoryToolHint, teamToolHint, ...pinnedNotes].filter(Boolean).join("\n\n");

  const identityHeader = buildIdentityCore({ bot: promptBot, room: roomContext });
  const engineCaps = resolveHostEngineCapabilities(host, model);
  const capabilityNotice = formatEngineCapabilityNotice(engineCaps);
  const formatSkillSection = (skill: (typeof enabledSkillItems)[number]): string => {
    if (skill.readStatus === "missing" || skill.readStatus === "unreadable") {
      return `[外部技能不可用 (${skill.readStatus})] ${skill.name}\n路径：${skill.sourcePath ?? ""}\n原因：${skill.readError ?? "文件不存在或不可读"}`;
    }
    const metaTag = [
      skill.version ? `v${skill.version}` : "",
      skill.contentSha256 ? `sha256:${skill.contentSha256.slice(0, 12)}` : "",
    ].filter(Boolean).join(" ");
    const refs = skill.relativeRefs?.length ? `\n相对引用：${skill.relativeRefs.join("、")}` : "";
    const dir = skill.resourceDir ? `\n资源目录：${skill.resourceDir}` : "";
    if (skill.source === "imported" && (skill.loadMode === "on_demand" || skill.instructions.length > 2400)) {
      return `[按需加载外部技能${metaTag ? ` · ${metaTag}` : ""}] ${skill.name}\n摘要：${skill.description || skill.instructions.slice(0, 280)}\n完整文件：${skill.sourcePath ?? ""}${dir}${refs}`;
    }
    return `[已启用技能${metaTag ? ` · ${metaTag}` : ""}] ${skill.name}${dir}${refs}\n${skill.instructions}`;
  };
  const boundSkillsPayload = enabledSkillItems
    .filter((skill) => skill.source === "imported" && Boolean(skill.sourcePath))
    .map((skill) => ({
      id: skill.id,
      name: skill.name,
      ...(skill.sourceTool ? { sourceTool: skill.sourceTool } : {}),
      ...(skill.sourcePath ? { sourcePath: skill.sourcePath } : {}),
      ...(skill.version ? { version: skill.version } : {}),
      ...(skill.contentSha256 ? { contentSha256: skill.contentSha256 } : {}),
      ...(skill.resourceDir ? { resourceDir: skill.resourceDir } : {}),
      ...(skill.relativeRefs ? { relativeRefs: skill.relativeRefs } : {}),
      ...(skill.loadMode ? { loadMode: skill.loadMode } : {}),
    }));
  const skillBindingTrace = enabledSkillItems.length > 0 || legacyRoomSkills.length > 0
    ? {
        boundCount: resolvedMemberSkills.items.length,
        enabledCount: enabledSkillItems.length + legacyRoomSkills.length,
        loadedSkills: enabledSkillItems.map((s) => ({
          id: s.id,
          name: s.name,
          source: s.source,
          version: s.version ?? null,
          contentSha256: s.contentSha256 ?? null,
          loadMode: s.loadMode ?? "inline",
          status: s.readStatus && s.readStatus !== "ready" ? s.readStatus : "loaded",
        })),
      }
    : undefined;
  let memoryDeltaBlock = "";
  if (typeof host.one === "function" && typeof host.query === "function" && !input.overridePrompt && !input.newSession) {
    let lastSyncedAt = 0;
    let storedMemVer = "";
    if (thread.kind === "room" && !input.isGoalTurn) {
      const sRow = host.one<Row>("SELECT memory_version, last_memory_synced_at FROM room_bot_sessions WHERE thread_id = ? AND bot_id = ?", thread.id, bot.id);
      storedMemVer = sRow?.memory_version ? asString(sRow.memory_version) : "";
      lastSyncedAt = asNumber(sRow?.last_memory_synced_at, 0);
    } else if (effectiveAcpSessionId) {
      const tRow = host.one<Row>("SELECT acp_memory_version, last_memory_synced_at FROM threads WHERE id = ?", thread.id);
      storedMemVer = tRow?.acp_memory_version ? asString(tRow.acp_memory_version) : "";
      lastSyncedAt = asNumber(tRow?.last_memory_synced_at, 0);
    }
    if (storedMemVer && storedMemVer !== memoryVer && lastSyncedAt > 0) {
      memoryDeltaBlock = buildIncrementalMemoryDeltaBlock(host, thread, bot.id, lastSyncedAt);
    }
  }
  const baseBodyText = input.overridePrompt ?? input.displayText;
  const userBodyWithDelta = memoryDeltaBlock ? `${memoryDeltaBlock}\n\n${baseBodyText}` : baseBodyText;
  const latestCompaction = typeof host.one === "function" ? latestCompactionForThread(host.one, thread.id) : undefined;
  const allVisibleMemories = !input.overridePrompt && typeof host.memoriesForThread === "function"
    ? host.memoriesForThread(thread.id, bot.id)
    : undefined;

  const budgeted = assembleBudgetedPrompt({
    model,
    window,
    reusedSessionTokens,
    estimateScale: thread.estimateScale,
    toolCount: input.toolCount ?? ((input.hasBrowserControl ? 1 : 0) + (input.hasMemoryTools ? 2 : 0) + (input.hasReadHandoffTool ? 1 : 0)),
    isPiModel: isPiModelReference(model),
    effectiveAcpSessionId,
    identityHeader,
    modelLine: modelIdentityLine(model),
    roomMembersBlock: buildVisibleRoomMembersBlock(roomContext),
    roomAnnouncementBlock: buildRoomAnnouncementBlock(roomContext),
    instructionsBlock,
    skillSections: [
      ...enabledSkillItems.map(formatSkillSection),
      ...legacyRoomSkills.map((skill) => `[房间技能] ${skill.name}\n${skill.instructions}`),
      ...(capabilityNotice ? [capabilityNotice] : []),
    ],
    browserHint: capabilityHints,
    planGuard,
    userBodyText: userBodyWithDelta,
    selectedMemories: input.overridePrompt ? [] : selectedMemories,
    ...(allVisibleMemories ? { allVisibleMemories } : {}),
    wrapSharedBlock: (raw) => buildSharedTranscriptBlock(raw),
    ...(hasHandoff ? {
      loadEvidence: (maxChars: number) => {
        const res = selectSharedRoomHistory(host, thread, bot, effectiveAcpSessionId, input.sourceMessageId, input.turnId, input.cutoffCreatedAt, {
          turnId: input.turnId,
          hasReadHandoffTool: input.hasReadHandoffTool,
          maxChars,
        });
        sharedIncludedIds = res.includedMessageIds;
        return { text: res.text, truncated: res.truncatedByBudget };
      },
    } : {}),
    ...(roomContext && !hasHandoff ? {
      loadNormalHistory: (maxChars: number) => {
        const res = selectSharedRoomHistory(host, thread, bot, effectiveAcpSessionId, input.sourceMessageId, input.turnId, input.cutoffCreatedAt, {
          turnId: input.turnId,
          hasReadHandoffTool: input.hasReadHandoffTool,
          maxChars,
        });
        sharedIncludedIds = res.includedMessageIds;
        return { text: res.text, dropped: res.truncatedByBudget };
      },
    } : {}),
    ...(host.sql ? {
      loadCheckpointSummary: (maxChars: number) => {
        const rec = buildCheckpointRecoveryWithStats(host, thread.id, input.turnId, input.cutoffCreatedAt, input.sourceMessageId, maxChars);
        if (rec.version > 0) {
          checkpointTrace = {
            version: rec.version,
            cacheHit: rec.cacheHit,
            scannedMessages: rec.scannedMessages,
            hasRecoverySummary: Boolean(rec.summary),
          };
        }
        const compactionPrefix = latestCompaction
          ? `[上下文结构化压缩摘要（${new Date(latestCompaction.createdAt).toLocaleString("zh-CN")}）]\n${latestCompaction.summary}\n\n`
          : "";
        return `${compactionPrefix}${rec.summary}`.slice(0, maxChars);
      },
    } : {}),
  });

  if (!budgeted.ok) {
    return { ok: false, status: budgeted.status, code: budgeted.code, error: budgeted.error, contextBudgetTrace: budgeted.trace };
  }

  return {
    ok: true,
    effectiveAcpSessionId,
    prompt: budgeted.prompt,
    identityPrompt: identityHeader,
    ...(budgeted.recoveryPrompt ? { recoveryPrompt: budgeted.recoveryPrompt } : {}),
    identityVersion: identityVer,
    memoryVersion: memoryVer,
    pendingSeenIds: sharedIncludedIds,
    memorySelection: memorySelectionTrace(budgeted.selectedMemories),
    ...(memoryRecallTrace ? { memoryRecallTrace } : {}),
    ...(checkpointTrace ? { checkpointTrace } : {}),
    contextBudgetTrace: budgeted.trace,
    ...(skillBindingTrace ? { skillBindingTrace } : {}),
    ...(boundSkillsPayload.length > 0 ? { boundSkills: boundSkillsPayload } : {}),
  };
}

export type TurnPayloadInput = Parameters<typeof buildTurnExecutionPayload>[1];
export type TurnPayloadResult =
  | (Extract<ReturnType<typeof buildTurnExecutionPayload>, { ok: true }> & {
      autoRolledOver?: boolean;
      rolloverTrace?: Record<string, unknown>;
    })
  | Extract<ReturnType<typeof buildTurnExecutionPayload>, { ok: false }>;

/**
 * 构建执行载荷并在复用会话超出当前模型窗口时自动轮换到压缩新会话，
 * 避免长对话或切换到小窗口模型后后续每轮都直接被 `CONTEXT_REQUIRED_OVER_BUDGET` 锁死。
 */
export function buildTurnPayloadWithAutoCompaction(host: TurnHost, input: TurnPayloadInput): TurnPayloadResult {
  const first = buildTurnExecutionPayload(host, input);
  if (first.ok) return first;
  const prevReused = first.contextBudgetTrace?.reusedSessionTokens ?? 0;
  if (first.code !== "CONTEXT_REQUIRED_OVER_BUDGET" || input.newSession || prevReused <= 0) {
    return first;
  }

  if (input.thread.kind === "room" && !input.isGoalTurn) {
    host.sql.exec("DELETE FROM room_bot_session_messages WHERE thread_id = ? AND bot_id = ?", input.thread.id, input.bot.id);
    host.sql.exec("DELETE FROM room_bot_sessions WHERE thread_id = ? AND bot_id = ?", input.thread.id, input.bot.id);
  } else {
    host.sql.exec("UPDATE threads SET acp_session_id = NULL, acp_identity_version = NULL, acp_memory_version = NULL WHERE id = ?", input.thread.id);
  }

  const freshThread = input.thread.kind === "room" ? input.thread : { ...input.thread, acpSessionId: undefined };
  const retried = buildTurnExecutionPayload(host, {
    ...input,
    thread: freshThread,
    newSession: true,
  });
  if (!retried.ok) return retried;
  return {
    ...retried,
    autoRolledOver: true,
    rolloverTrace: {
      reason: "reused_session_over_budget",
      previousReusedTokens: prevReused,
      contextWindow: first.contextBudgetTrace?.contextWindow,
      model: input.model,
    },
  };
}

/**
 * I6：用户显式清空档位后，只有在“最近一轮确实用过非默认档位、且仍是当前模型”时
 * 才要求 daemon 恢复默认。不能因为线程历史里曾出现过 high 就永久每轮 reset：
 * 无档位模型（切换后没有 thought_level）必须能正常提交，不能每轮在 prompt 前失败。
 * 引擎会话里是否还有残留档位由 daemon 按实际 config 回读判断。
 */
export function shouldResetEffort(host: TurnHost, threadId: string, turnId: string, currentEffort: string | undefined): boolean {
  if (currentEffort) return false;
  const previous = host.one<Row>(
    "SELECT effort, model FROM turns WHERE thread_id = ? AND id <> ? ORDER BY created_at DESC, id DESC LIMIT 1",
    threadId,
    turnId,
  );
  if (!previous) return false;
  const effort = previous.effort ? asString(previous.effort) : "";
  if (!effort || effort === "default") return false;
  const thread = host.thread(threadId);
  if (thread?.model && asString(previous.model) !== thread.model) return false;
  return true;
}

export function resolveAutoHandoffTargets(
  host: TurnHost,
  room: RoomInfo,
  thread: ThreadInfo,
  assistantText: string,
  speakerBotId: string,
): BotInfo[] {
  if (!assistantText.trim()) return [];
  const tokens = parseMentions(assistantText);
  if (tokens.length === 0) return [];
  const activeIds = new Set(room.members.filter((m) => !m.removedAt && !m.muted).map((m) => m.botId));
  const allRoomBots = host.allBots().filter((b) => activeIds.has(b.id));
  const selected: BotInfo[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const lower = token.toLowerCase();
    const matches = allRoomBots.filter((b) => b.name.trim().toLowerCase() === lower || b.id.toLowerCase() === lower);
    if (matches.length !== 1) continue;
    const target = matches[0]!;
    if (target.id === speakerBotId || seen.has(target.id)) continue;
    const targetModel = modelForTurn(host, thread, target);
    const caps = resolveHostEngineCapabilities(host, targetModel);
    if (!caps.receiveContext || !caps.receiveHandoff) continue;
    seen.add(target.id);
    selected.push(target);
  }
  return selected;
}

export function enqueueAutoHandoffTurns(
  host: TurnHost,
  room: RoomInfo,
  thread: ThreadInfo,
  targets: BotInfo[],
  sourceMessageId: string,
  roundId: string,
  handoffMeta?: { upstreamMessageId?: string; upstreamTurnId?: string; fromBotId?: string },
): void {
  const now = Date.now();
  const maxOrderRow = host.one<Row>("SELECT COALESCE(MAX(queue_order), 0) AS max_order FROM turns WHERE thread_id = ?", thread.id);
  const queueOrderBase = asNumber(maxOrderRow?.max_order, 0) + 1;
  const createdMessages: MessageInfo[] = [];
  const createdTurns: TurnInfo[] = [];

  host.runTx(() => {
    for (let i = 0; i < targets.length; i += 1) {
      const target = targets[i]!;
      if (handoffMeta?.upstreamMessageId) {
        const existingHandoff = host.one<Row>(
          `SELECT h.id, h.submitted, t.status AS turn_status
           FROM room_handoffs h
           LEFT JOIN turns t ON t.id = h.turn_id
           WHERE h.upstream_message_id = ? AND h.to_bot_id = ?
           ORDER BY h.created_at DESC LIMIT 1`,
          handoffMeta.upstreamMessageId,
          target.id,
        );
        if (
          existingHandoff &&
          (asNumber(existingHandoff.submitted, 0) === 1 ||
            ["queued", "running", "waiting_approval", "waiting_daemon"].includes(asString(existingHandoff.turn_status)))
        ) {
          continue;
        }
      }
      const turnId = crypto.randomUUID();
      const model = modelForTurn(host, thread, target);
      const assistant: MessageInfo = {
        id: crypto.randomUUID(),
        threadId: thread.id,
        turnId,
        role: "assistant",
        text: "",
        thought: "",
        tools: [],
        botId: target.id,
        model,
        roundId,
        sourceMessageId,
        routeKind: "mention",
        createdAt: now + i,
        streaming: false,
      };
      const ctxRes = buildTaskContext({
        turnId,
        threadId: thread.id,
        botId: target.id,
        scope: { kind: "room", id: room.id },
        createdAt: now + i,
      });
      saveMessage(host, assistant);
      const readonlyMember = Boolean(room.members.some((m) => !m.removedAt && m.botId === target.id && m.toolAccess === "readonly"));
      const { intersection } = resolveHostTurnIntersection(host, {
        thread,
        bot: target,
        model,
        mode: "execute",
        readonly: readonlyMember,
        isGoalTurn: false,
        room,
      });
      const queuedCapsJson = JSON.stringify({
        requiresHandoff: true,
        mode: "execute",
        readonly: readonlyMember,
        cToolsSnapshot: intersection.allowedCTools,
      });
      host.sql.exec(
        `INSERT INTO turns(
           id, thread_id, bot_id, context_version, context_json, status, goal_id, step_id, attempt,
           idempotency_key, model, mode, daemon_id, daemon_generation, connection_epoch, lease_epoch,
           slot_id, round_id, source_message_id, route_kind, queue_order, effort, auto_room_version, queued_caps_json, created_at
         ) VALUES (?, ?, ?, ?, ?, 'queued', NULL, NULL, NULL, NULL, ?, 'execute', NULL, NULL, NULL, NULL, NULL, ?, ?, 'mention', ?, ?, ?, ?, ?)`,
        turnId,
        thread.id,
        target.id,
        ctxRes.ok ? ctxRes.value.contextVersion : 1,
        ctxRes.ok ? JSON.stringify(ctxRes.value) : null,
        model,
        roundId,
        sourceMessageId,
        queueOrderBase + i,
        thread.effort ?? null,
        room.version,
        queuedCapsJson,
        now + i,
      );
      if (handoffMeta?.upstreamMessageId) {
        recordRoomHandoff(host, {
          roomId: room.id,
          threadId: thread.id,
          turnId,
          userMessageId: sourceMessageId,
          upstreamMessageId: handoffMeta.upstreamMessageId,
          upstreamTurnId: handoffMeta.upstreamTurnId,
          fromBotId: handoffMeta.fromBotId ?? room.coordinatorBotId,
          toBotId: target.id,
        });
      }
      createdMessages.push(assistant);
      const turn = turnById(host, turnId);
      if (turn) createdTurns.push(turn);
      recordTrace(host, turnId, "phase:queued", "phase", { phase: "queued", autoHandoff: true });
    }
  });

  for (const t of createdTurns) host.publish("turn.status", { turn: t });
  for (const msg of createdMessages) host.publish("message.upsert", { message: msg });
}

export function maybeEnqueueRoomAutoHandoff(
  host: TurnHost,
  thread: ThreadInfo,
  turn: TurnInfo,
  turnRow: Row,
  assistantText: string,
): void {
  if (!thread.roomId || hasQueuedTurns(host, thread.id)) return;
  const room = host.room(thread.roomId);
  if (!room) return;
  const limit = room.settings?.autoReplies ?? 0;
  const boostActive = Boolean(room.settings?.boostMode) || limit === -1 || Boolean(thread.boostMode);
  if ((!boostActive && limit <= 0) || room.paused) return;

  const targets = resolveAutoHandoffTargets(host, room, thread, assistantText, turn.botId ?? "");
  const upstreamForBacklog = host.one<Row>(
    "SELECT id FROM messages WHERE turn_id = ? AND role = 'assistant' ORDER BY created_at DESC LIMIT 1",
    turn.id,
  );
  if (upstreamForBacklog) {
    const speakerBot = turn.botId ? host.botById(turn.botId) : undefined;
    recordMutedMentionsToBacklog(
      host,
      thread,
      room,
      assistantText,
      asString(upstreamForBacklog.id),
      speakerBot ? `@${speakerBot.name}` : "群成员",
    );
  }
  if (targets.length === 0) return;

  const guard = readRoomBoostGuard(host.one, room.id);
  if (guard.pausedReason) {
    host.sql.exec("UPDATE rooms SET paused = 1, round_limited = 1, updated_at = ? WHERE id = ?", Date.now(), room.id);
    const limitedRoom = host.room(room.id);
    if (limitedRoom) host.publish("room.upsert", { room: limitedRoom });
    return;
  }

  const used = room.autoRoundsUsed ?? 0;
  const now = Date.now();
  if (!boostActive && used >= limit) {
    host.sql.exec("UPDATE rooms SET round_limited = 1, updated_at = ? WHERE id = ?", now, room.id);
    const limitedRoom = host.room(room.id);
    if (limitedRoom) host.publish("room.upsert", { room: limitedRoom });
    return;
  }

  const sourceMessageId =
    turn.sourceMessageId ||
    (turnRow.source_message_id ? asString(turnRow.source_message_id) : "") ||
    asString(host.one<Row>("SELECT id FROM messages WHERE thread_id = ? AND role = 'user' ORDER BY created_at DESC LIMIT 1", thread.id)?.id);
  if (!sourceMessageId) return;
  const roundId = (turnRow.round_id ? asString(turnRow.round_id) : "") || crypto.randomUUID();

  host.sql.exec(
    "UPDATE rooms SET auto_rounds_used = auto_rounds_used + 1, round_limited = 0, updated_at = ? WHERE id = ?",
    now,
    room.id,
  );
  const upstreamMsgRow = host.one<Row>(
    "SELECT id FROM messages WHERE turn_id = ? AND role = 'assistant' ORDER BY created_at DESC LIMIT 1",
    turn.id,
  );
  const freshRoom = host.room(room.id)!;
  enqueueAutoHandoffTurns(host, freshRoom, thread, targets, sourceMessageId, roundId, upstreamMsgRow ? {
    upstreamMessageId: asString(upstreamMsgRow.id),
    upstreamTurnId: turn.id,
    fromBotId: turn.botId ?? freshRoom.coordinatorBotId,
  } : undefined);
  host.publish("room.upsert", { room: freshRoom });
}
