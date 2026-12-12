import {
  isMultiAcpModelReference,
  parseMentions,
  resolveDirectMention,
} from "../../../packages/protocol/src/index.ts";
import { resolveHostEngineCapabilities } from "./engine-capabilities.ts";
import type {
  AttachmentInfo,
  BotInfo,
  MessageInfo,
  RoomInfo,
  RoomRouteKind,
  ThreadInfo,
  TurnInfo,
  TurnMode,
} from "../../../packages/protocol/src/index.ts";
import { buildTaskContext } from "./contracts.ts";
import { ACTIVE_TURNS, asNumber, asString, jsonResponse, type Row } from "./do-utils.ts";
import { resetRoomBoostGuard, resetThreadBoostGuard } from "./boost-guard.ts";
import { resolveSmartRoomDecision, type SmartDecisionResult } from "./room-decision.ts";
import { computeSendFingerprint } from "./room-interaction.ts";
import { roomError } from "./room-queries.ts";
import {
  modelForTurn,
  resolveRoomTurnTargets,
} from "./turn-context.ts";
import { executeMemberHoldCommand, parseMemberHoldCommand, recordMutedMentionsToBacklog } from "./message-social.ts";
import { dispatchNextQueuedTurn, startTurn } from "./turn-dispatch.ts";
import { finishTurn } from "./turn-lifecycle.ts";
import {
  hasQueuedTurns,
  recentRoutingMessages,
  messageFromRow,
  queueBlockedTurn,
  recordTrace,
  saveMessage,
  sessionRecoveryVerdict,
  turnById,
} from "./turn-queries.ts";
import type { TurnHost } from "./turn-types.ts";

function persistSilentRoomTurn(
  host: TurnHost,
  input: {
    thread: ThreadInfo;
    threadId: string;
    displayText: string;
    attachments: AttachmentInfo[];
    decision: SmartDecisionResult;
    sendId?: string;
    fingerprint: string;
  },
): Response {
  const { thread, threadId, displayText, attachments, decision, sendId, fingerprint } = input;
  const now = Date.now();
  const user: MessageInfo = {
    id: crypto.randomUUID(),
    threadId,
    role: "user",
    text: displayText,
    thought: "",
    tools: [],
    ...(attachments.length > 0 ? { attachments } : {}),
    createdAt: now,
  };
  const payload = {
    message: user,
    assistant: null,
    assistants: [],
    turn: null,
    turns: [],
    queued: false,
    decision: { action: "silence" as const, reason: decision.reason, source: decision.source },
  };
  host.runTx(() => {
    saveMessage(host, user);
    const title = thread.kind === "room" && thread.title === "新话题"
      ? displayText.replace(/\s+/g, " ").slice(0, 32)
      : thread.title;
    host.sql.exec("UPDATE threads SET title = ?, quick_starts_json = NULL, updated_at = ? WHERE id = ?", title, now, threadId);
    if (thread.roomId) {
      host.sql.exec("UPDATE rooms SET auto_rounds_used = 0, round_limited = 0, updated_at = ? WHERE id = ?", now, thread.roomId);
    }
    if (sendId) {
      host.sql.exec(
        `INSERT INTO send_receipts(thread_id, send_id, fingerprint, status_code, response_json, created_at)
         VALUES (?, ?, ?, 201, ?, ?)`,
        threadId,
        sendId,
        fingerprint,
        JSON.stringify(payload),
        now,
      );
    }
  });
  host.publish("message.upsert", { message: user });
  host.publish("thread.upsert", { thread: host.thread(threadId)! });
  if (thread.roomId) {
    const freshRoom = host.room(thread.roomId);
    if (freshRoom) host.publish("room.upsert", { room: freshRoom });
  }
  return jsonResponse(payload, 201);
}

async function resolveIngressTargets(
  host: TurnHost,
  input: {
    thread: ThreadInfo;
    threadBot: BotInfo;
    owningRoom?: RoomInfo;
    displayText: string;
    targetBotId?: string;
    recoverTurnId?: string;
  },
): Promise<
  | { ok: true; targets: BotInfo[]; routeKind?: RoomRouteKind; smartDecision?: SmartDecisionResult }
  | { ok: true; silence: SmartDecisionResult }
  | { ok: false; response: Response }
> {
  const { thread, threadBot, owningRoom, displayText, targetBotId, recoverTurnId } = input;
  if (thread.kind === "room" && thread.roomId) {
    if (!recoverTurnId && !targetBotId && parseMentions(displayText).length === 0 && owningRoom?.settings?.routingMode === "smart") {
      const recentMessages = recentRoutingMessages(host, thread.id);
      const coordBot = host.botById(owningRoom.coordinatorBotId);
      const decision = await resolveSmartRoomDecision({
        text: displayText,
        room: owningRoom,
        bots: host.allBots(),
        recentMessages,
        requestDecision: host.requestRoomDecision,
        coordinatorModelHint: coordBot?.model,
      });
      if (decision.action === "silence") {
        return { ok: true, silence: decision };
      }
      const chosenBots = decision.botIds
        .map((id) => host.botById(id))
        .filter((bot): bot is BotInfo => Boolean(bot));
      if (chosenBots.length > 0) {
        return { ok: true, targets: chosenBots, routeKind: "decision", smartDecision: decision };
      }
    }
    const resolved = resolveRoomTurnTargets(host, thread, displayText, targetBotId);
    if (!resolved.ok) {
      return { ok: false, response: jsonResponse({ error: resolved.error, code: resolved.code }, resolved.status) };
    }
    return { ok: true, targets: resolved.bots, routeKind: resolved.routeKind };
  }

  if (targetBotId && targetBotId !== threadBot.id) {
    return {
      ok: false,
      response: jsonResponse({ error: "只有房间会话可以指定其他执行机器人", code: "TARGET_BOT_NOT_ALLOWED" }, 400),
    };
  }
  const directCheck = resolveDirectMention({
    text: displayText,
    bots: host.allBots().map((bot) => ({ id: bot.id, name: bot.name })),
    currentBotId: threadBot.id,
  });
  if (!directCheck.ok) {
    return { ok: false, response: jsonResponse({ error: directCheck.error, code: directCheck.code }, 400) };
  }
  return { ok: true, targets: [threadBot] };
}

export async function handlePostThreadMessage(
  host: TurnHost,
  threadId: string,
  body: unknown,
): Promise<Response> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse({ error: "请求体格式无效", code: "INVALID_REQUEST" }, 400);
  }
  const record = body as Record<string, unknown>;
  let sendId: string | undefined;
  if (record.sendId !== undefined) {
    if (typeof record.sendId !== "string") {
      return jsonResponse({ error: "无效的 sendId", code: "INVALID_SEND_ID" }, 400);
    }
    const trimmedSendId = record.sendId.trim();
    if (!trimmedSendId || trimmedSendId.length > 120 || /[\r\n\0]/.test(trimmedSendId)) {
      return jsonResponse({ error: "无效的 sendId", code: "INVALID_SEND_ID" }, 400);
    }
    sendId = trimmedSendId;
  }

  const rawText = typeof record.text === "string" ? record.text.trim() : "";
  const slashLearn = /^\/learn(?:\s+([\s\S]*))?$/i.exec(rawText);
  const requestedMode: TurnMode = record.mode === "plan"
    ? "plan"
    : (record.mode === "learn" || Boolean(slashLearn))
      ? "learn"
      : "execute";
  const displayText = requestedMode === "learn"
    ? (slashLearn ? (slashLearn[1]?.trim() || "/learn") : (rawText || "/learn"))
    : rawText;
  if (!displayText) {
    return jsonResponse({ error: "消息不能为空" }, 400);
  }
  const targetBotId = typeof record.targetBotId === "string" && record.targetBotId.trim()
    ? record.targetBotId.trim()
    : undefined;
  const resolvedAttachments = host.resolveAttachments(record.attachments);
  if (!resolvedAttachments.ok) {
    return jsonResponse({ error: resolvedAttachments.error, code: resolvedAttachments.code }, 400);
  }
  const recoverTurnId = typeof record.recoverTurnId === "string" && record.recoverTurnId.trim()
    ? record.recoverTurnId.trim()
    : undefined;
  if (recoverTurnId && recoverTurnId.length > 120) {
    return jsonResponse({ error: "无效的恢复目标", code: "INVALID_RECOVER_TURN" }, 400);
  }

  const turbo = record.turbo === true;
  const fingerprint = await computeSendFingerprint({
    text: displayText,
    targetBotId,
    attachments: resolvedAttachments.attachments,
    ...(recoverTurnId ? { recoverTurnId } : {}),
    turbo,
  });
  if (sendId) {
    const receiptRow = host.one<Row>(
      "SELECT fingerprint, status_code, response_json FROM send_receipts WHERE thread_id = ? AND send_id = ?",
      threadId,
      sendId,
    );
    if (receiptRow) {
      if (asString(receiptRow.fingerprint) !== fingerprint) {
        return jsonResponse({ error: "同一 sendId 不能用于不同的消息内容", code: "SEND_ID_CONFLICT" }, 409);
      }
      return new Response(asString(receiptRow.response_json), {
        status: asNumber(receiptRow.status_code, 201),
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }
  }

  const thread = host.thread(threadId);
  if (!thread) return jsonResponse({ error: "会话不存在" }, 404);
  if (thread.archivedAt) {
    return roomError(
      409,
      thread.kind === "room" ? "TOPIC_ARCHIVED" : "THREAD_ARCHIVED",
      thread.kind === "room" ? "话题已归档，恢复后可以发送消息" : "会话已归档，恢复后可以发送消息",
    );
  }
  const owningRoom = thread.roomId ? host.room(thread.roomId) : undefined;
  if (owningRoom?.archivedAt) {
    return roomError(409, "ROOM_ARCHIVED", "该群聊已归档，恢复后可以发送消息");
  }
  const threadBot = host.botForThread(thread);
  if (!threadBot) return jsonResponse({ error: "会话绑定的机器人不存在或已被删除，拒绝派发" }, 409);

  if (thread.kind === "room" && owningRoom && !recoverTurnId && requestedMode === "execute") {
    const holdCmd = parseMemberHoldCommand(displayText, host.allBots(), owningRoom);
    if (holdCmd) {
      return executeMemberHoldCommand(
        {
          sql: host.sql,
          query: host.query.bind(host),
          one: host.one.bind(host),
          publish: host.publish.bind(host),
          thread: host.thread.bind(host),
          room: host.room.bind(host),
          allBots: host.allBots.bind(host),
          finishTurn: (tId, st, err, sId, opts, dn) => finishTurn(host, tId, st, err, sId, opts, dn),
          startTurn: (tId, text, opts) => startTurn(host, tId, text, opts),
        },
        thread,
        owningRoom,
        holdCmd,
        displayText,
      );
    }
  }

  if (host.one<Row>(
    "SELECT id FROM goals WHERE thread_id = ? AND status NOT IN ('completed','failed','cancelled')",
    threadId,
  )) {
    return jsonResponse({ error: "当前会话有进行中的目标，请先完成或取消目标，或新建会话" }, 409);
  }

  const mode: TurnMode = requestedMode;
  if (turbo && (mode !== "execute" || thread.kind !== "direct" || recoverTurnId)) {
    return jsonResponse({ error: "Turbo 仅用于私聊中的新执行消息。", code: "TURBO_UNSUPPORTED" }, 400);
  }
  if (recoverTurnId && mode === "plan") {
    // P3-3：规划候选必须人工批准，恢复入口不能改写为规划轮或复用规划预算。
    return jsonResponse({
      error: "规划候选必须人工批准，不能用“用新会话重试”重新生成",
      code: "RECOVERY_PLAN_UNSUPPORTED",
    }, 400);
  }
  const newSession = record.newSession === true;
  const daemonIdOpt = typeof record.daemonId === "string" && record.daemonId.trim() ? record.daemonId.trim() : undefined;
  const memoryQuery = typeof record.memoryQuery === "string" ? record.memoryQuery : displayText;

  const routeResolution = await resolveIngressTargets(host, {
    thread,
    threadBot,
    owningRoom,
    displayText,
    targetBotId,
    recoverTurnId,
  });
  if (!routeResolution.ok) return routeResolution.response;
  if ("silence" in routeResolution) {
    return persistSilentRoomTurn(host, {
      thread,
      threadId,
      displayText,
      attachments: resolvedAttachments.attachments,
      decision: routeResolution.silence,
      sendId,
      fingerprint,
    });
  }
  const targets = routeResolution.targets;
  const routeKind = routeResolution.routeKind;
  const smartDecision = routeResolution.smartDecision;

  if (recoverTurnId) {
    // B4：只允许“session/load 失败且从未提交 prompt”的普通用户轮做显式新会话恢复。
    // 资格由持久化提交证据 + 实时消息/审批复核判定，目标是普通重发不能绕过步骤预算。
    if (thread.kind === "room") {
      return jsonResponse({
        error: "房间轮次涉及共享路由与发言人顺序，本版本不提供“用新会话重试”；请确认后重新发送消息",
        code: "ROOM_RECOVERY_UNSUPPORTED",
      }, 409);
    }
    if (thread.kind === "lane") {
      return jsonResponse({
        error: "目标步骤的工作线程不支持用新会话重试；请回到原目标里人工处理",
        code: "LANE_RECOVERY_UNSUPPORTED",
      }, 409);
    }
    const original = turnById(host, recoverTurnId);
    if (!original || original.threadId !== threadId) {
      return jsonResponse({ error: "要恢复的轮次不存在或不属于当前会话", code: "RECOVER_TURN_NOT_FOUND" }, 404);
    }
    const originalRow = host.one<Row>("SELECT * FROM turns WHERE id = ?", recoverTurnId);
    const verdict = originalRow ? sessionRecoveryVerdict(host, originalRow) : undefined;
    if (!verdict) {
      return jsonResponse({ error: "要恢复的轮次不存在或不属于当前会话", code: "RECOVER_TURN_NOT_FOUND" }, 404);
    }
    if (!verdict.ok) {
      recordTrace(host, recoverTurnId, `recovery:rejected:${verdict.reason}`, "config", {
        reason: verdict.reason,
        code: verdict.code,
        mode: originalRow?.mode ?? null,
        goal: Boolean(originalRow?.goal_id),
        step: Boolean(originalRow?.step_id),
      }, true);
      return jsonResponse({ error: verdict.error, code: verdict.code, reason: verdict.reason }, 409);
    }
    const sourceRow = host.one<Row>(
      "SELECT * FROM messages WHERE turn_id = ? AND role = 'user' ORDER BY created_at ASC, id ASC LIMIT 1",
      recoverTurnId,
    );
    if (!sourceRow || asString(sourceRow.text).trim() !== displayText) {
      return jsonResponse({ error: "恢复内容必须与原消息完全一致", code: "RECOVERY_TEXT_MISMATCH" }, 400);
    }
    let originalAttachments: AttachmentInfo[] = [];
    if (sourceRow.attachments_json) {
      try {
        const parsed = JSON.parse(asString(sourceRow.attachments_json)) as unknown;
        if (Array.isArray(parsed)) originalAttachments = parsed as AttachmentInfo[];
      } catch { originalAttachments = []; }
    }
    const requested = resolvedAttachments.attachments;
    const sameAttachments = originalAttachments.length === requested.length
      && originalAttachments.every((item) => requested.some((next) => next.id === item.id && next.sha256 === item.sha256));
    if (!sameAttachments) {
      return jsonResponse({
        error: originalAttachments.length > 0
          ? "原消息的附件已不可用，无法恢复；请重新发送消息并重新选择附件"
          : "恢复请求不能新增附件",
        code: "RECOVERY_ATTACHMENT_MISMATCH",
      }, 400);
    }
  }

  const targetSpecs: Array<{
    bot: BotInfo;
    model: string;
    daemonId: string;
    connectionEpoch: number;
    apiTarget?: { profileId: string; modelId: string; configFingerprint: string };
    turboBinding?: string;
  }> = [];
  for (const bot of targets) {
    const model = modelForTurn(host, thread, bot);
    const check = host.validateTurnExecutionTarget(thread, bot, model, {
      daemonId: daemonIdOpt,
      mode,
      attachments: resolvedAttachments.attachments,
      displayText,
      memoryQuery,
    });
    if (!check.ok) {
      return jsonResponse({ error: check.error, ...(check.code ? { code: check.code } : {}) }, check.status);
    }
    const daemonWorkspace = turbo ? host.daemonInfo(check.daemonId)?.cwd : undefined;
    if (turbo && (!daemonWorkspace || isMultiAcpModelReference(check.model))) {
      return jsonResponse({ error: "Turbo 需要已连接的 OpenCode 或 Pi 执行端。", code: "TURBO_UNSUPPORTED" }, 409);
    }
    targetSpecs.push({
      bot,
      model: check.model,
      daemonId: check.daemonId,
      connectionEpoch: check.connectionEpoch,
      apiTarget: check.apiTarget,
      ...(daemonWorkspace ? {
        turboBinding: JSON.stringify([check.daemonId, check.connectionEpoch, daemonWorkspace, thread.cwd ?? null, check.model]),
      } : {}),
    });
  }

  const now = Date.now();
  const roundId = crypto.randomUUID();
  const sourceMessageId = crypto.randomUUID();
  const turnIds = targetSpecs.map(() => crypto.randomUUID());
  const hasActive = Boolean(thread.activeTurnId && ACTIVE_TURNS.includes(turnById(host, thread.activeTurnId)?.status ?? "failed"));
  const hasBlocked = Boolean(queueBlockedTurn(host, threadId));
  const hasQueued = hasQueuedTurns(host, threadId);
  const shouldQueueImmediately = hasActive || hasBlocked || hasQueued;

  const maxOrderRow = host.one<Row>(
    "SELECT COALESCE(MAX(queue_order), -1) AS max_order FROM turns WHERE thread_id = ? AND status = 'queued'",
    threadId,
  );
  const queueOrderBase = asNumber(maxOrderRow?.max_order, -1) + 1;

  const user: MessageInfo = {
    id: sourceMessageId,
    threadId,
    turnId: turnIds[0]!,
    role: "user",
    text: displayText,
    thought: "",
    tools: [],
    botId: targetSpecs[0]!.bot.id,
    roundId,
    sourceMessageId,
    ...(routeKind ? { routeKind } : {}),
    ...(resolvedAttachments.attachments.length > 0 ? { attachments: resolvedAttachments.attachments } : {}),
    createdAt: now,
  };

  const assistants: MessageInfo[] = targetSpecs.map((spec, index) => ({
    id: crypto.randomUUID(),
    threadId,
    turnId: turnIds[index]!,
    role: "assistant",
    text: "",
    thought: "",
    tools: [],
    botId: spec.bot.id,
    model: spec.model,
    roundId,
    sourceMessageId,
    ...(routeKind ? { routeKind } : {}),
    createdAt: now + 1 + index,
    streaming: false,
  }));

  const turns: TurnInfo[] = [];
  let responsePayload: Record<string, unknown> = {};

  const txOutcome = host.runTx((): { ok: true } | { ok: false; status: number; code: string; reason?: string; error: string } => {
    if (recoverTurnId) {
      // P3-1：事务内重新调用同一套权威裁决（含 assistant 消息与审批的实时证据）后再条件占用。
      // 预检与事务之间新增的任何证据都会阻止占用；拒绝时不建轮、不派发、不消费原轮。
      const current = host.one<Row>("SELECT * FROM turns WHERE id = ?", recoverTurnId);
      if (!current) {
        return { ok: false, status: 404, code: "RECOVER_TURN_NOT_FOUND", error: "要恢复的轮次不存在或不属于当前会话" };
      }
      const verdict = sessionRecoveryVerdict(host, current);
      if (!verdict.ok) {
        recordTrace(host, recoverTurnId, `recovery:rejected:${verdict.reason}`, "config", {
          reason: verdict.reason,
          code: verdict.code,
          phase: "transaction",
        }, true);
        return { ok: false, status: 409, code: verdict.code, reason: verdict.reason, error: verdict.error };
      }
      // 条件占用保证双击/并发/刷新重放只有第一个请求成功。
      const claimed = host.sql.exec(
        "UPDATE turns SET recovered_by_turn_id = ? WHERE id = ? AND recovered_by_turn_id IS NULL",
        turnIds[0]!,
        recoverTurnId,
      );
      if (claimed.rowsWritten !== 1) {
        return { ok: false, status: 409, code: "TURN_ALREADY_RECOVERED", error: "该轮已经用新会话重试过，不会重复派发" };
      }
      recordTrace(host, recoverTurnId, `recovery:accepted:${turnIds[0]!}`, "config", {
        recoveredByTurnId: turnIds[0]!,
      }, true);
    }
    saveMessage(host, user);
    for (let i = 0; i < targetSpecs.length; i += 1) {
      const spec = targetSpecs[i]!;
      const assistant = assistants[i]!;
      const turnId = turnIds[i]!;
      const contextResult = buildTaskContext({
        turnId,
        threadId,
        botId: spec.bot.id,
        daemonId: spec.daemonId,
        connectionEpoch: spec.connectionEpoch,
        scope: thread.roomId ? { kind: "room", id: thread.roomId } : { kind: "personal" },
        createdAt: now + i,
      });
      const queueOrder = queueOrderBase + i;
      saveMessage(host, assistant);
      const specCaps = resolveHostEngineCapabilities(host, spec.model);
      const memberReadonly = Boolean(thread.roomId && host.room(thread.roomId)?.members.some((m) => !m.removedAt && m.botId === spec.bot.id && m.toolAccess === "readonly"));
      const queuedCapsJson = JSON.stringify({
        requiresHandoff: false,
        hasAttachments: resolvedAttachments.attachments.length > 0,
        mode,
        readonly: memberReadonly,
        receiveHandoff: specCaps.receiveHandoff,
      });
      host.sql.exec(
        `INSERT INTO turns(
           id, thread_id, bot_id, context_version, context_json, status, goal_id, step_id, attempt,
           idempotency_key, model, mode, daemon_id, daemon_generation, connection_epoch, lease_epoch,
           slot_id, round_id, source_message_id, route_kind, queue_order, effort, recovered_from_turn_id, new_session, queued_caps_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        turnId,
        threadId,
        spec.bot.id,
        contextResult.ok ? contextResult.value.contextVersion : 1,
        contextResult.ok ? JSON.stringify(contextResult.value) : null,
        "queued",
        spec.model,
        mode,
        daemonIdOpt ?? null,
        roundId,
        sourceMessageId,
        routeKind ?? null,
        queueOrder,
        thread.effort ?? null,
        recoverTurnId ?? null,
        recoverTurnId ? 1 : 0,
        queuedCapsJson,
        now + i,
      );
      if (spec.turboBinding) {
        host.sql.exec("UPDATE turns SET turbo_binding = ? WHERE id = ?", spec.turboBinding, turnId);
      }
      const turn = turnById(host, turnId)!;
      turns.push(turn);
      recordTrace(host, turnId, "phase:queued", "phase", { phase: "queued" });
      if (smartDecision) {
        recordTrace(host, turnId, "room:decision", "config", { ...smartDecision }, true);
      }
    }
    const title =
      (thread.kind === "direct" && thread.title === "新对话") ||
      (thread.kind === "room" && thread.title === "新话题")
        ? displayText.replace(/\s+/g, " ").slice(0, 32)
        : thread.title;
    host.sql.exec("UPDATE threads SET title = ?, quick_starts_json = NULL, updated_at = ? WHERE id = ?", title, now, threadId);
    resetThreadBoostGuard(host.sql, threadId);
    if (record.boost === true) {
      host.sql.exec("UPDATE threads SET boost_mode = 1 WHERE id = ?", threadId);
    }
    if (thread.kind === "room" && thread.roomId) {
      resetRoomBoostGuard(host.sql, thread.roomId);
      host.sql.exec("UPDATE rooms SET auto_rounds_used = 0, round_limited = 0, updated_at = ? WHERE id = ?", now, thread.roomId);
    }

    responsePayload = {
      message: user,
      assistant: assistants[0]!,
      assistants,
      turn: turns[0]!,
      turns,
      queued: shouldQueueImmediately,
      ...(recoverTurnId ? { recoveredTurn: turnById(host, recoverTurnId) } : {}),
    };
    if (sendId) {
      host.sql.exec(
        `INSERT INTO send_receipts(thread_id, send_id, fingerprint, status_code, response_json, created_at)
         VALUES (?, ?, ?, 201, ?, ?)`,
        threadId,
        sendId,
        fingerprint,
        JSON.stringify(responsePayload),
        now,
      );
    }
    return { ok: true };
  });
  if (!txOutcome.ok) {
    return jsonResponse({
      error: txOutcome.error,
      code: txOutcome.code,
      ...(txOutcome.reason ? { reason: txOutcome.reason } : {}),
    }, txOutcome.status);
  }

  host.publish("message.upsert", { message: user });
  if (thread.kind === "room" && owningRoom) {
    recordMutedMentionsToBacklog(host, thread, owningRoom, displayText, user.id, "用户");
  }
  for (const turn of turns) {
    host.publish("turn.status", { turn });
  }
  for (const assistant of assistants) {
    host.publish("message.upsert", { message: assistant });
  }
  if (recoverTurnId) {
    const original = turnById(host, recoverTurnId);
    if (original) host.publish("turn.status", { turn: original });
  }
  host.publish("thread.upsert", { thread: host.thread(threadId)! });
  if (thread.kind === "room" && thread.roomId) {
    const freshRoom = host.room(thread.roomId);
    if (freshRoom) host.publish("room.upsert", { room: freshRoom });
  }

  if (!shouldQueueImmediately) {
    // 恢复轮必须自己获得新会话；不能把 newSession 赋给队首的普通轮。
    dispatchNextQueuedTurn(host, threadId, recoverTurnId ? { memoryQuery } : { newSession, memoryQuery });
    const firstTurn = turnById(host, turnIds[0]!) ?? turns[0]!;
    const firstAssistantRow = host.one<Row>("SELECT * FROM messages WHERE id = ?", assistants[0]!.id);
    const firstAssistant = firstAssistantRow ? messageFromRow(firstAssistantRow) : assistants[0]!;
    const updatedTurns = turns.map((item) => turnById(host, item.id) ?? item);
    const updatedAssistants = assistants.map((item) => {
      const r = host.one<Row>("SELECT * FROM messages WHERE id = ?", item.id);
      return r ? messageFromRow(r) : item;
    });
    responsePayload = {
      message: user,
      assistant: firstAssistant,
      assistants: updatedAssistants,
      turn: firstTurn,
      turns: updatedTurns,
      queued: false,
      ...(recoverTurnId ? { recoveredTurn: turnById(host, recoverTurnId) } : {}),
    };
    if (sendId) {
      host.sql.exec(
        "UPDATE send_receipts SET response_json = ? WHERE thread_id = ? AND send_id = ?",
        JSON.stringify(responsePayload),
        threadId,
        sendId,
      );
    }
  }

  return jsonResponse(responsePayload, 201);
}
