import { isDirectModelReference, probeSha256Hex } from "../../../packages/protocol/src/index.ts";
import type {
  DaemonEvent,
  DaemonToCloud,
  ResultReceipt,
  ResultReceiptStatus,
  TurnInfo,
} from "../../../packages/protocol/src/index.ts";
import { validateResultReceipt, validateTaskContext, type ContextExpectation } from "./contracts.ts";
import { notifyChannelTurnFinished } from "./channels-service.ts";
import { ACTIVE_TURNS, TERMINAL_GOALS, asNumber, asString, type FinishTurnOptions, type Row, type TurnCommitEvidenceSource } from "./do-utils.ts";
import { advanceBoostGuard, readRoomBoostGuard, readThreadBoostGuard } from "./boost-guard.ts";
import { maybeAutoContinueThread, scheduleLimitResetCheckBack, type AutonomyHost } from "./autonomy-service.ts";
import { resolveWindowForModel } from "./context-budget.ts";
import { compactThreadContext, shouldProactivelyCompact } from "./context-compaction.ts";
import { finalizeHandoffTurn } from "./handoff-store.ts";
import { computeNextStepSuggestion } from "./message-social.ts";
import {
  enqueueUserCorrectionExtractionIfApplicable,
  enqueueUserProfileExtractionIfApplicable,
  processMemoryExtractionJobs,
} from "./memory-extractor.ts";
import { redactText } from "./trace.ts";
import { parseMemorySelectionJson } from "./context-visibility.ts";
import { bufferTurnForLlmMemoryCapture, flushLlmMemoryCapture } from "./memory-llm.ts";
import { maybeEnqueueRoomAutoHandoff } from "./turn-context.ts";
import { tryDeferTurnForAutoRetry, wakeLeaseConflictRetriesOnTurnEnd } from "./turn-retry.ts";
import {
  draft,
  flushDraft,
  hasQueuedTurns,
  messageFromRow,
  promptWasSubmitted,
  recordTrace,
  scheduleDraftSave,
  toolListLength,
  turnById,
  turnFromRow,
  turnMode,
} from "./turn-queries.ts";
import type { TurnCommitEvidence, TurnHost } from "./turn-types.ts";

/**
 * 处理执行端 turn.end：先校验持久化任务上下文与回执绑定，再决定是否推进状态。
 */
export function validateTurnBindingAndContext(
  host: TurnHost,
  row: Row,
  binding?: { daemonId: string; connectionEpoch: number },
  receiptMeta?: { daemonId?: string; connectionEpoch?: number; leaseEpoch?: number },
):
  | { ok: true; turn: TurnInfo; expectation: ContextExpectation; context: Extract<ReturnType<typeof validateTaskContext>, { ok: true }>["value"] }
  | { ok: false; traceKey: string; traceKind: string; code: string; reason: string; detail?: Record<string, unknown> } {
  const turnId = asString(row.id);
  if (binding) {
    const rowDaemon = row.daemon_id ? asString(row.daemon_id) : "";
    if ((rowDaemon && rowDaemon !== binding.daemonId) || (typeof receiptMeta?.daemonId === "string" && receiptMeta.daemonId !== binding.daemonId)) {
      return {
        ok: false,
        traceKey: `receipt:${turnId}:foreign_daemon`,
        traceKind: "receipt",
        code: "FOREIGN_DAEMON",
        reason: "foreign_daemon",
        detail: { reason: "foreign_daemon", daemonId: binding.daemonId },
      };
    }
    const hasRowEpoch = row.daemon_generation !== null && row.daemon_generation !== undefined;
    const rowEpoch = hasRowEpoch ? asNumber(row.daemon_generation) : undefined;
    if ((rowEpoch !== undefined && rowEpoch !== binding.connectionEpoch)
      || (typeof receiptMeta?.connectionEpoch === "number" && receiptMeta.connectionEpoch !== binding.connectionEpoch)) {
      return {
        ok: false,
        traceKey: `receipt:${turnId}:stale_connection`,
        traceKind: "receipt",
        code: "STALE_CONNECTION_EPOCH",
        reason: "stale_connection_epoch",
        detail: { reason: "stale_connection_epoch", connectionEpoch: binding.connectionEpoch },
      };
    }
    const hasLease = row.lease_epoch !== null && row.lease_epoch !== undefined;
    const lease = hasLease ? asNumber(row.lease_epoch) : undefined;
    if (typeof receiptMeta?.leaseEpoch === "number" && lease !== undefined && (receiptMeta.leaseEpoch < lease || (lease > 0 && receiptMeta.leaseEpoch !== lease))) {
      return {
        ok: false,
        traceKey: `receipt:${turnId}:stale_lease`,
        traceKind: "receipt",
        code: "STALE_LEASE_EPOCH",
        reason: "stale_lease_epoch",
        detail: { reason: "stale_lease_epoch", receiptLeaseEpoch: receiptMeta.leaseEpoch, currentLeaseEpoch: lease },
      };
    }
  }
  const turn = turnFromRow(host, row);
  if (!host.botById(asString(row.bot_id))) {
    return {
      ok: false,
      traceKey: `receipt:${turn.id}:rejected`,
      traceKind: "receipt",
      code: "CONTEXT_OWNER_MISSING",
      reason: "轮次绑定的机器人不存在或已被删除",
    };
  }
  const turnThread = host.thread(turn.threadId);
  if (turnThread?.roomId && !host.isRoomMember(turnThread.roomId, asString(row.bot_id))) {
    return {
      ok: false,
      traceKey: `receipt:${turn.id}:rejected`,
      traceKind: "receipt",
      code: "ROOM_MEMBER_REMOVED",
      reason: "执行机器人已被移出房间，迟到回执不再可信",
    };
  }
  const expectation: ContextExpectation = {
    turnId: turn.id,
    threadId: turn.threadId,
    botId: asString(row.bot_id),
    ...(turn.goalId === undefined ? {} : { goalId: turn.goalId }),
    ...(turn.stepId === undefined ? {} : { stepId: turn.stepId }),
    ...(turn.attempt === undefined ? {} : { attempt: turn.attempt }),
    ...(row.daemon_id ? { daemonId: asString(row.daemon_id) } : {}),
    ...(row.daemon_generation === null || row.daemon_generation === undefined
      ? {}
      : { connectionEpoch: asNumber(row.daemon_generation) }),
    ...(row.lease_epoch === null || row.lease_epoch === undefined || asNumber(row.lease_epoch) <= 0
      ? {}
      : { leaseEpoch: asNumber(row.lease_epoch) }),
  };
  let rawContext: unknown;
  try {
    rawContext = row.context_json ? JSON.parse(asString(row.context_json)) : undefined;
  } catch {
    rawContext = undefined;
  }
  const contextCheck = validateTaskContext(rawContext, expectation);
  if (!contextCheck.ok) {
    return {
      ok: false,
      traceKey: `receipt:${turn.id}:rejected`,
      traceKind: "receipt",
      code: contextCheck.code,
      reason: contextCheck.reason,
    };
  }
  return { ok: true, turn, expectation, context: contextCheck.value };
}

/**
 * P3-2：终态重复回执只做脱敏审计。出现 prompt/输出/工具风险证据时留下 trace，
 * 但不回滚已经发生的恢复、不新建任务、不重复派发——恢复仍是一次性语义。
 * 这里只记录布尔与计数，不落 prompt、错误文本或工具参数。
 */
export function auditLateTerminalEvidence(
  host: TurnHost,
  turnId: string,
  message: Extract<DaemonToCloud, { type: "turn.end" }>,
): void {
  const promptSubmitted = message.promptSubmitted === true;
  const producedOutput = message.producedOutput === true;
  const toolEvents = Math.max(0, Math.trunc(asNumber(message.toolEvents, 0)));
  if (!promptSubmitted && !producedOutput && toolEvents === 0) return;
  recordTrace(host, turnId, `receipt:${message.turnId}:late_evidence`, "receipt", {
    reason: "late_evidence_after_terminal",
    promptSubmitted,
    producedOutput,
    toolEvents,
    claimedStatus: message.status,
    usageReported: message.usage !== undefined,
    stopReasonReported: Boolean(message.stopReason),
    sessionLoadFailed: message.sessionLoadFailed === true,
    sessionRebuilt: message.sessionRebuilt === true,
  }, true);
}

/**
 * B4：把本轮的实际提交证据落盘。daemon 的 before_accept 只是标签，
 * 刷新后仍要能从库里证明“prompt 未提交、无输出、无工具、无审批”。
 */
export function persistTurnCommitEvidence(
  host: TurnHost,
  turnId: string,
  source: TurnCommitEvidenceSource,
  options: FinishTurnOptions,
  endedAt: number,
): TurnCommitEvidence {
  const row = host.one<Row>("SELECT * FROM turns WHERE id = ?", turnId);
  let assistantText = false;
  let assistantThought = false;
  let assistantTools = 0;
  for (const assistant of host.query<Row>(
    "SELECT text, thought, tools FROM messages WHERE turn_id = ? AND role = 'assistant'",
    turnId,
  )) {
    if (asString(assistant.text).trim()) assistantText = true;
    if (asString(assistant.thought).trim()) assistantThought = true;
    assistantTools += toolListLength(assistant.tools);
  }
  const promptSubmitted = promptWasSubmitted(row, options);
  const producedOutput = options.producedOutput === true || asNumber(row?.produced_output, 0) === 1;
  const evidence: TurnCommitEvidence = {
    schemaVersion: 1,
    source,
    at: endedAt,
    promptSubmitted,
    producedOutput,
    toolEvents: asNumber(row?.tool_events, 0),
    assistantText,
    assistantThought,
    assistantTools,
    approvals: asNumber(host.one<Row>("SELECT COUNT(*) AS count FROM approvals WHERE turn_id = ?", turnId)?.count, 0),
    usage: Boolean(row?.usage_json),
    stopReason: Boolean(row?.stop_reason),
    mode: asString(row?.mode, "execute") === "plan" ? "plan" : asString(row?.mode, "execute") === "learn" ? "learn" : "execute",
    goal: Boolean(row?.goal_id),
    step: Boolean(row?.step_id),
    attempt: row?.attempt === null || row?.attempt === undefined ? null : asNumber(row.attempt),
    idempotencyKey: Boolean(row?.idempotency_key),
  };
  host.sql.exec(
    "UPDATE turns SET prompt_submitted = ?, produced_output = ?, recovery_evidence_json = ? WHERE id = ?",
    evidence.promptSubmitted ? 1 : 0,
    evidence.producedOutput ? 1 : 0,
    JSON.stringify(evidence),
    turnId,
  );
  return evidence;
}

/** 回执绑定失败时不应用执行端声称的结果，按未知副作用结束本轮。 */
export function rejectTurnReceipt(host: TurnHost, turnId: string, code: string, reason: string): void {
  recordTrace(host, turnId, `receipt:${turnId}:rejected`, "receipt", { code, reason }, true);
  finishTurn(host, turnId, "failed", `执行回执绑定校验失败（${code}）：${reason}`, undefined, { failureClass: "unknown" });
}

const WORKER_DSML_CALLS_RE = /<\s*[|｜]\s*DSML\s*[|｜]\s*(?:function_)?calls\b[\s\S]*?(?:<\/\s*[|｜]\s*DSML\s*[|｜]\s*(?:function_)?calls\s*>|$)/gi;
const WORKER_DSML_INVOKE_RE = /<\s*[|｜]\s*DSML\s*[|｜]\s*invoke\b[\s\S]*?(?:<\/\s*[|｜]\s*DSML\s*[|｜]\s*invoke\s*>|$)/gi;

export function stripWorkerDsmlMarkup(raw: string): { text: string; stripped: boolean } {
  if (!raw || !/<\s*[|｜]\s*DSML\s*[|｜]\s*(?:function_)?(?:calls|invoke)\b/i.test(raw)) {
    return { text: raw, stripped: false };
  }
  const text = raw.replace(WORKER_DSML_CALLS_RE, "").replace(WORKER_DSML_INVOKE_RE, "").trim();
  return { text, stripped: true };
}

function guardAssistantDsmlOnFinish(
  host: TurnHost,
  turnId: string,
  status: "completed" | "failed" | "cancelled",
  error: string | undefined,
): { status: "completed" | "failed" | "cancelled"; error: string | undefined } {
  const msgRow = host.one<Row>("SELECT id, text FROM messages WHERE turn_id = ? AND role = 'assistant'", turnId);
  if (!msgRow) return { status, error };
  const msgId = asString(msgRow.id);
  const entry = draft(host, msgId);
  const rawText = entry ? entry.message.text : asString(msgRow.text);
  const cleaned = stripWorkerDsmlMarkup(rawText);
  if (!cleaned.stripped) return { status, error };
  if (entry) entry.message.text = cleaned.text;
  host.sql.exec("UPDATE messages SET text = ? WHERE id = ?", cleaned.text, msgId);
  const updatedRow = host.one<Row>("SELECT * FROM messages WHERE id = ?", msgId);
  if (updatedRow) host.publish("message.upsert", { message: messageFromRow(updatedRow) });
  if (status === "completed" && !cleaned.text) {
    return {
      status: "failed",
      error: "模型输出了未解析的原始 DSML 工具标记且无有效正文（已拦截）。「仅规划」模式已禁用所有工具，请关闭「仅规划」后重试或切换其他模型。",
    };
  }
  return { status, error };
}

export function finishTurn(
  host: TurnHost,
  turnId: string,
  status: "completed" | "failed" | "cancelled",
  error?: string,
  sessionId?: string,
  options: FinishTurnOptions = {},
  dispatchNext = true,
): void {
  const turnRow = host.one<Row>("SELECT * FROM turns WHERE id = ?", turnId);
  if (!turnRow) return;
  const turn = turnFromRow(host, turnRow);
  if (["completed", "failed", "cancelled"].includes(turn.status)) return;
  const dsmlChecked = guardAssistantDsmlOnFinish(host, turnId, status, error);
  status = dsmlChecked.status;
  error = dsmlChecked.error;
  const wasQueued = turn.status === "queued";
  const now = Date.now();
  host.sql.exec(
    `UPDATE turns SET status = ?, error = ?, ended_at = ?, failure_class = ?, usage_json = ?, stop_reason = ?
     WHERE id = ?`,
    status,
    error ?? null,
    now,
    options.failureClass ?? null,
    options.usage ? JSON.stringify(options.usage) : null,
    options.stopReason ?? null,
    turnId,
  );
  const currentThread = host.thread(turn.threadId);
  // P0：只有本轮 prompt 确实提交过，才允许把会话写回线程。daemon 在“会话已建、
  // 提交前失败”时也会回传 sessionId；若照单落库，下一轮会静默复用从未注入身份的会话。
  const promptSubmitted = promptWasSubmitted(turnRow, options);
  const nextSessionId = isDirectModelReference(turn.model) || !promptSubmitted ? null : (sessionId ?? null);

  if (currentThread?.kind === "room") {
    const shouldUpdateCoordThreadSession =
      !turn.goalId && nextSessionId && turn.botId === currentThread.botId;
    host.sql.exec(
      shouldUpdateCoordThreadSession
        ? "UPDATE threads SET active_turn_id = CASE WHEN active_turn_id = ? THEN NULL ELSE active_turn_id END, acp_session_id = COALESCE(?, acp_session_id), updated_at = ? WHERE id = ?"
        : "UPDATE threads SET active_turn_id = CASE WHEN active_turn_id = ? THEN NULL ELSE active_turn_id END, updated_at = ? WHERE id = ?",
      ...(shouldUpdateCoordThreadSession
        ? [turnId, nextSessionId, now, turn.threadId]
        : [turnId, now, turn.threadId]),
    );
  } else {
    host.sql.exec(
      "UPDATE threads SET active_turn_id = CASE WHEN active_turn_id = ? THEN NULL ELSE active_turn_id END, acp_session_id = COALESCE(?, acp_session_id), updated_at = ? WHERE id = ?",
      turnId,
      nextSessionId,
      now,
      turn.threadId,
    );
  }

  // R-B：把本轮实际装配的身份版本记到对应会话上；下一轮据此判断是否需要轮换。
  // 房间会话在 room_bot_sessions 里单独记录（见下方 upsert）。
  const turnIdentityVersion = turnRow.identity_version ? asString(turnRow.identity_version) : "";
  const turnMemoryVersion = turnRow.memory_version ? asString(turnRow.memory_version) : "";
  if (nextSessionId && turnIdentityVersion && currentThread?.kind !== "room") {
    host.sql.exec(
      "UPDATE threads SET acp_identity_version = ? WHERE id = ? AND acp_session_id = ?",
      turnIdentityVersion,
      turn.threadId,
      nextSessionId,
    );
  }
  // C1：记忆版本与身份版本一样，只在本轮 prompt 已提交且会话确实保存时回写。
  if (nextSessionId && turnMemoryVersion && currentThread?.kind !== "room") {
    host.sql.exec(
      "UPDATE threads SET acp_memory_version = ?, last_memory_synced_at = ? WHERE id = ? AND acp_session_id = ?",
      turnMemoryVersion,
      now,
      turn.threadId,
      nextSessionId,
    );
  }
  if (currentThread && options.usage?.inputTokens && options.usage.inputTokens > 200 && turnRow.context_budget_json) {
    try {
      const budgetTrace = JSON.parse(asString(turnRow.context_budget_json, "{}")) as { usedPromptTokens?: number; reusedSessionTokens?: number };
      const estTotal = Math.max(0, (budgetTrace.usedPromptTokens ?? 0) + (budgetTrace.reusedSessionTokens ?? 0));
      if (estTotal > 200) {
        const ratio = Math.min(4.0, Math.max(1.0, options.usage.inputTokens / estTotal));
        const prevScale = currentThread.estimateScale ?? 1.0;
        const nextScale = Number((prevScale * 0.7 + ratio * 0.3).toFixed(3));
        host.sql.exec("UPDATE threads SET estimate_scale = ? WHERE id = ?", nextScale, currentThread.id);
      }
    } catch { /* ignore malformed context_budget_json */ }
  }
  if (options.toolEvents) {
    host.sql.exec("UPDATE turns SET tool_events = tool_events + ? WHERE id = ?", options.toolEvents, turnId);
  }
  const row = host.one<Row>("SELECT * FROM messages WHERE turn_id = ? AND role = 'assistant'", turnId);
  if (row) {
    const entry = draft(host, asString(row.id));
    if (entry) entry.message.streaming = false;
    flushDraft(host, asString(row.id));
  }
  const pendingSteers = host.query<Row>(
    "SELECT id FROM messages WHERE turn_id = ? AND role = 'user' AND steer_status = 'submitted'",
    turnId,
  );
  if (pendingSteers.length > 0) {
    const steerFailReason = "当前回复已结束，该实时引导未注入到本轮";
    host.sql.exec(
      "UPDATE messages SET steer_status = 'failed', steer_error = ? WHERE turn_id = ? AND role = 'user' AND steer_status = 'submitted'",
      steerFailReason,
      turnId,
    );
    for (const steerRow of pendingSteers) {
      const fresh = host.one<Row>("SELECT * FROM messages WHERE id = ?", asString(steerRow.id));
      if (fresh) host.publish("message.upsert", { message: messageFromRow(fresh) });
    }
  }
  // B4：先落盘本轮真实提交证据，再发布状态；刷新/重开后恢复资格不再依赖内存或 daemon 标签。
  persistTurnCommitEvidence(host, turnId, options.evidenceSource ?? "worker", options, now);

  if (
    currentThread?.kind === "room"
    && !turn.goalId
    && status === "completed"
    && turn.botId
    && nextSessionId
  ) {
    host.sql.exec(
      `INSERT INTO room_bot_sessions(thread_id, bot_id, acp_session_id, model, daemon_id, identity_version, memory_version, last_memory_synced_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(thread_id, bot_id) DO UPDATE SET
         acp_session_id = excluded.acp_session_id,
         model = excluded.model,
         daemon_id = excluded.daemon_id,
         identity_version = excluded.identity_version,
         memory_version = excluded.memory_version,
         last_memory_synced_at = excluded.last_memory_synced_at,
         updated_at = excluded.updated_at`,
      turn.threadId,
      turn.botId,
      nextSessionId,
      turn.model ?? null,
      turn.daemonId ?? null,
      turnRow.identity_version ? asString(turnRow.identity_version) : null,
      turnMemoryVersion || null,
      now,
      now,
    );
    const seenToRecord = new Set<string>();
    if (turnRow.pending_seen_ids_json) {
      try {
        const parsed = JSON.parse(asString(turnRow.pending_seen_ids_json, "[]")) as unknown;
        if (Array.isArray(parsed)) {
          for (const id of parsed) {
            if (typeof id === "string" && id) seenToRecord.add(id);
          }
        }
      } catch {
        // ignore malformed pending_seen_ids_json
      }
    }
    if (turn.sourceMessageId) seenToRecord.add(turn.sourceMessageId);
    if (row) seenToRecord.add(asString(row.id));
    for (const msgId of seenToRecord) {
      host.sql.exec(
        `INSERT OR IGNORE INTO room_bot_session_messages(thread_id, bot_id, acp_session_id, message_id)
         VALUES (?, ?, ?, ?)`,
        turn.threadId,
        turn.botId,
        nextSessionId,
        msgId,
      );
    }
  }

  const flushedReplyRow = row ? host.one<Row>("SELECT * FROM messages WHERE id = ?", asString(row.id)) : undefined;
  finalizeHandoffTurn(
    {
      sql: host.sql,
      one: host.one,
      recordTrace: (tId, key, kind, payload, allow) => recordTrace(host, tId, key, kind, payload, allow),
    },
    {
      turnId,
      status,
      sessionId: nextSessionId || asString(turnRow.session_id) || undefined,
      promptSubmitted: promptWasSubmitted(turnRow, options),
      replyMessageId: flushedReplyRow ? asString(flushedReplyRow.id) : undefined,
      replyText: flushedReplyRow ? asString(flushedReplyRow.text) : "",
    },
  );

  const isUnknownResult = !turn.goalId && status === "failed" && options.failureClass === "unknown";
  const hasDownstreamHandoff = !turn.goalId && status === "failed" && Boolean(
    host.one<Row>(
      `SELECT h.id FROM room_handoffs h
       JOIN turns t ON t.id = h.turn_id
       WHERE h.upstream_turn_id = ? AND t.status = 'queued' LIMIT 1`,
      turnId,
    ),
  );
  if ((isUnknownResult || hasDownstreamHandoff) && hasQueuedTurns(host, turn.threadId)) {
    host.sql.exec(
      "UPDATE threads SET queue_blocked_turn_id = ?, queue_blocked_reason = ?, updated_at = ? WHERE id = ?",
      turnId,
      error ?? (hasDownstreamHandoff ? "上游交接轮次执行失败，已暂停下游交接队列" : "上一轮次执行结果未知（result_unknown），后续排队已暂停"),
      now,
      turn.threadId,
    );
  }

  if (!turn.goalId && currentThread && currentThread.kind !== "lane") {
    const room = currentThread.roomId ? host.room(currentThread.roomId) : undefined;
    const bot = turn.botId ? host.botById(turn.botId) : undefined;
    const limits = room?.settings?.executionLimits ?? bot?.executionLimits;
    const boostActive = Boolean(currentThread.boostMode || room?.settings?.boostMode || room?.settings?.autoReplies === -1);
    const prevGuard = room ? readRoomBoostGuard(host.one, room.id) : readThreadBoostGuard(host.one, currentThread.id);
    const { next: nextGuard, trippedReason } = advanceBoostGuard(prevGuard, {
      botId: turn.botId,
      status,
      toolEvents: asNumber(options.toolEvents, asNumber(turnRow.tool_events, 0)),
      text: flushedReplyRow ? asString(flushedReplyRow.text) : "",
      error,
      usage: options.usage,
      limits,
      boostMode: boostActive,
      isAutoHop: turnRow.auto_room_version != null,
    }, now);
    if (room) {
      host.sql.exec("UPDATE rooms SET boost_guard_json = ? WHERE id = ?", JSON.stringify(nextGuard), room.id);
      if (trippedReason) {
        host.sql.exec("UPDATE rooms SET paused = 1, round_limited = 1, updated_at = ? WHERE id = ?", now, room.id);
        host.publish("room.upsert", { room: host.room(room.id)! });
        host.publish("attention.notify", {
          threadId: turn.threadId,
          title: `群聊动态熔断 · ${room.title}`,
          body: trippedReason,
          level: "attention",
        });
      }
    } else {
      host.sql.exec("UPDATE threads SET boost_guard_json = ? WHERE id = ?", JSON.stringify(nextGuard), currentThread.id);
      if (trippedReason) {
        host.publish("attention.notify", {
          threadId: turn.threadId,
          title: `长程运行保护暂停 · ${currentThread.title}`,
          body: trippedReason,
          level: "attention",
        });
      }
    }
  }

  const isRoutineTurn = asNumber(turnRow.is_routine, 0) === 1 || Boolean(currentThread?.title?.startsWith("定时 ·"));
  if (status === "completed" && !turn.goalId && !wasQueued && !isRoutineTurn && flushedReplyRow) {
    let flushedTools: import("../../../packages/protocol/src/index.ts").ToolActivity[] = [];
    try {
      const parsed = JSON.parse(asString(flushedReplyRow.tools, "[]")) as unknown;
      if (Array.isArray(parsed)) flushedTools = parsed as import("../../../packages/protocol/src/index.ts").ToolActivity[];
    } catch {
      flushedTools = [];
    }
    const nextSuggestion = computeNextStepSuggestion({
      mode: asString(turnRow.mode, "execute"),
      assistantText: asString(flushedReplyRow.text),
      tools: flushedTools,
      isRoom: currentThread?.kind === "room",
    });
    if (nextSuggestion) {
      host.sql.exec("UPDATE turns SET next_suggestion = ? WHERE id = ?", nextSuggestion, turnId);
    }
  }

  host.publish("turn.status", { turn: turnById(host, turnId)! });
  if (currentThread) host.publish("thread.upsert", { thread: host.thread(turn.threadId)! });
  for (const approvalRow of host.query<Row>("SELECT * FROM approvals WHERE turn_id = ? AND status IN ('pending','dispatching')", turnId)) {
    const approval = host.approvalById(asString(approvalRow.id));
    if (!approval) continue;
    host.cancelApprovalBestEffort(approval, "turn_ended");
    if (approval.status === "dispatching") {
      host.sql.exec(
        "UPDATE approvals SET status = 'unknown', decided_at = ?, version = version + 1 WHERE id = ? AND status = 'dispatching'",
        now,
        approval.id,
      );
      host.publish("approval.upsert", { approval: host.approvalById(approval.id) });
      recordTrace(host, turnId, `approval:${approval.id}:resolved`, "approval", { approvalId: approval.id, status: "unknown", decision: approval.decision, reason: "turn_ended_without_ack" }, true);
      continue;
    }
    const expired = approval.expiresAt !== undefined && approval.expiresAt <= now;
    const nextStatus = expired ? "expired" : "denied";
    const decision = expired ? "expired" : "cancelled";
    host.sql.exec(
      "UPDATE approvals SET status = ?, decision = ?, decided_at = ?, version = version + 1 WHERE id = ? AND status = 'pending'",
      nextStatus,
      decision,
      now,
      approval.id,
    );
    host.publish("approval.upsert", { approval: host.approvalById(approval.id)! });
    recordTrace(host, turnId, `approval:${approval.id}:resolved`, "approval", { approvalId: approval.id, status: nextStatus, decision }, true);
  }
  recordTrace(host, turnId, "turn:end", "turn", {
    status,
    ...(error ? { error: redactText(error, 800) } : {}),
    ...(options.failureClass ? { failureClass: options.failureClass } : {}),
    ...(options.stopReason ? { stopReason: redactText(options.stopReason, 800) } : {}),
    ...(options.promptSubmitted === undefined ? {} : { promptSubmitted: options.promptSubmitted }),
    ...(options.producedOutput === undefined ? {} : { producedOutput: options.producedOutput }),
    ...(options.toolEvents === undefined ? {} : { toolEvents: options.toolEvents }),
  }, true);
  const routine = host.one<Row>("SELECT * FROM routines WHERE pending_turn_id = ?", turnId);
  if (routine) {
    const assistantRow = host.one<Row>(
      "SELECT text FROM messages WHERE turn_id = ? AND role = 'assistant' ORDER BY created_at DESC LIMIT 1",
      turnId,
    );
    const rawSummary = assistantRow ? asString(assistantRow.text).replace(/\s+/g, " ").trim() : "";
    const summary = rawSummary ? rawSummary.slice(0, 240) : (error ? redactText(error, 200) : status);
    const nextContentHash = probeSha256Hex(rawSummary || status);
    const prevContentHash = routine.last_content_hash ? asString(routine.last_content_hash) : "";
    const hasMeaningfulChange = !prevContentHash || prevContentHash !== nextContentHash;
    const nextFailures = status === "completed" ? 0 : asNumber(routine.consecutive_failures, 0) + 1;
    host.sql.exec(
      `UPDATE routines
       SET source_hash = CASE WHEN ? = 'completed' THEN pending_hash ELSE source_hash END,
           pending_hash = NULL,
           pending_turn_id = NULL,
           status = ?,
           error = ?,
           last_summary = ?,
           last_content_hash = ?,
           consecutive_failures = ?,
           missed_due_at = NULL
       WHERE id = ?`,
      status, status, error ?? null, summary || null, nextContentHash, nextFailures, routine.id as string,
    );
    host.sql.exec(
      "UPDATE routine_runs SET status = ?, summary = ?, error = ?, ended_at = ? WHERE turn_id = ? AND routine_id = ?",
      status, summary || null, error ?? null, now, turnId, routine.id as string,
    );
    const updatedRoutine = host.routineFromRow(host.one<Row>("SELECT * FROM routines WHERE id = ?", routine.id as string)!);
    host.publish("routine.upsert", { routine: updatedRoutine });
    const notifyMode = updatedRoutine.notifyMode ?? "on_change";
    const shouldNotify =
      notifyMode === "always"
      || (notifyMode === "on_change" && (status !== "completed" || hasMeaningfulChange))
      || (notifyMode === "on_attention" && status !== "completed");
    if (shouldNotify) {
      host.publish("attention.notify", {
        threadId: turn.threadId,
        routineId: updatedRoutine.id,
        title: status === "completed" ? `定时完成 · ${updatedRoutine.name}` : `定时异常 · ${updatedRoutine.name}`,
        body: summary || updatedRoutine.name,
        level: status === "completed" ? "info" : "attention",
      });
    }
  }
  if (status === "completed" && !turn.goalId && turn.sourceMessageId && turn.botId) {
    // 闭环召回率归因：当助手回复明显引用了本轮注入记忆时，递增 use_count / last_used_at
    const replyTextLower = row ? asString(row.text).toLowerCase() : "";
    const memSel = parseMemorySelectionJson(turnRow.memory_selection_json);
    if (replyTextLower && memSel && memSel.items.length > 0) {
      const memIds = memSel.items.map((item) => item.memoryId).filter(Boolean);
      if (memIds.length > 0) {
        const ph = memIds.map(() => "?").join(",");
        for (const memRow of host.query<Row>(`SELECT id, key, value FROM memories WHERE id IN (${ph})`, ...memIds)) {
          const keyWords = asString(memRow.key).toLowerCase().split(/[\s,，。；;:/_-]+/).filter((w) => w.length >= 2);
          const valWords = asString(memRow.value).toLowerCase().split(/[\s,，。；;:/_-]+/).filter((w) => w.length >= 2).slice(0, 6);
          const used = [...keyWords, ...valWords].some((w) => replyTextLower.includes(w));
          if (used) {
            host.sql.exec("UPDATE memories SET use_count = use_count + 1, last_used_at = ? WHERE id = ?", now, asString(memRow.id));
          }
        }
      }
    }
    const srcMsgRow = host.one<Row>("SELECT text FROM messages WHERE id = ?", turn.sourceMessageId);
    if (srcMsgRow) {
      const extractorHost = {
        sql: host.sql,
        query: host.query,
        one: host.one,
        runTx: (fn: () => any) => host.runTx(fn),
        publish: (k: any, p: any) => host.publish(k, p),
        thread: host.thread,
        botById: host.botById,
        room: host.room,
        scheduleAlarm: () => host.scheduleAlarm(),
      };
      const userText = asString(srcMsgRow.text);
      enqueueUserCorrectionExtractionIfApplicable(extractorHost, {
        sourceEventId: `msg_correction:${turn.sourceMessageId}`,
        threadId: turn.threadId,
        botId: turn.botId,
        userText,
      });
      enqueueUserProfileExtractionIfApplicable(extractorHost, {
        sourceEventId: `msg_profile:${turn.sourceMessageId}`,
        threadId: turn.threadId,
        botId: turn.botId,
        userText,
      });
      try {
        processMemoryExtractionJobs(extractorHost, { maxJobs: 5 });
      } catch {
        // 即时提取失败时不阻塞轮次完成；保留 alarm 重试兜底。
      }
      if (!isRoutineTurn && host.metaGet && host.metaSet && host.autonomyWaits) {
        const queuedLen = bufferTurnForLlmMemoryCapture(
          { metaGet: host.metaGet, metaSet: host.metaSet, scheduleAlarm: host.scheduleAlarm },
          {
            threadId: turn.threadId,
            botId: turn.botId,
            ...(currentThread?.roomId ? { roomId: currentThread.roomId } : {}),
            userText,
            assistantText: row ? asString(row.text) : "",
            createdAt: now,
          },
        );
        if (queuedLen >= 4) {
          void flushLlmMemoryCapture({
            sql: host.sql,
            query: host.query,
            one: host.one,
            runTx: (fn) => host.runTx(fn),
            metaGet: host.metaGet,
            metaSet: host.metaSet,
            publish: host.publish,
            thread: host.thread,
            daemonStatus: host.daemonStatus,
            sendToDaemon: (m) => host.sendToDaemon(m),
            autonomyWaits: host.autonomyWaits,
            scheduleAlarm: host.scheduleAlarm,
          }).catch(() => {});
        }
      }
    }
  }
  host.onGoalTurnFinished(turnId, status, error, options);
  void notifyChannelTurnFinished(host, turnId, status, error).catch(() => {});
  if (
    dispatchNext
    && status === "completed"
    && !turn.goalId
    && !wasQueued
    && currentThread?.kind === "room"
    && currentThread.roomId
    && asString(turnRow.mode, "execute") === "execute"
  ) {
    const assistantText = row ? asString(row.text) : "";
    maybeEnqueueRoomAutoHandoff(host, currentThread, turn, turnRow, assistantText);
  }
  if (dispatchNext && !turn.goalId && !wasQueued && currentThread && host.startTurn && host.autonomyWaits) {
    const aHost: AutonomyHost = {
      sql: host.sql,
      query: host.query,
      one: host.one,
      publish: host.publish,
      thread: host.thread,
      hasQueuedTurns: (id) => hasQueuedTurns(host, id),
      daemonStatus: host.daemonStatus,
      primaryDaemonId: host.primaryDaemonId,
      sendToDaemon: host.sendToDaemon,
      startTurn: host.startTurn,
      scheduleAlarm: host.scheduleAlarm,
      autonomyWaits: host.autonomyWaits,
    };
    if (status === "failed" && error) {
      scheduleLimitResetCheckBack(aHost, currentThread, turn, error, now);
    } else if (status === "completed") {
      const hasPendingQ = Boolean(host.one<Row>("SELECT id FROM user_questions WHERE thread_id = ? AND status = 'pending' LIMIT 1", currentThread.id));
      const toolEventsCount = asNumber(options.toolEvents, asNumber(turnRow.tool_events, 0));
      maybeAutoContinueThread(aHost, currentThread, turn, row ? asString(row.text) : "", toolEventsCount, {
        wasQueued,
        hadPendingQuestion: hasPendingQ,
      });
    }
  }
  if (dispatchNext && !turn.goalId && !wasQueued) {
    host.dispatchNextQueuedTurn(turn.threadId);
  }
  // C3：父轮结束（完成/失败/取消）不级联子任务，但同一父线程的 queued 子任务要开始串行派发。
  if (dispatchNext && currentThread?.kind === "room") {
    host.dispatchNextBotTask(turn.threadId);
  }
  host.onTurnCompletedExtras?.(turnId, status, row ? asString(row.text) : "", error);
  if (currentThread && !turn.goalId && host.autonomyWaits && typeof host.runTx === "function") {
    const usedInput = options.usage?.inputTokens ?? 0;
    const win = resolveWindowForModel(host, turn.model || currentThread.model);
    const hitOverflow = status === "failed" && typeof error === "string" && /\b(413|context_length_exceeded|maximum context length|too many tokens)\b/i.test(error);
    if (hitOverflow || (status === "completed" && shouldProactivelyCompact(usedInput, win.contextWindow))) {
      void compactThreadContext({
        sql: host.sql,
        query: host.query,
        one: host.one,
        runTx: host.runTx,
        publish: host.publish,
        thread: host.thread,
        botById: host.botById,
        room: host.room,
        daemonStatus: host.daemonStatus,
        sendToDaemon: host.sendToDaemon,
        autonomyWaits: host.autonomyWaits,
        scheduleAlarm: host.scheduleAlarm,
      }, currentThread.id, hitOverflow ? "overflow" : "proactive").catch(() => {});
    }
  }
  wakeLeaseConflictRetriesOnTurnEnd(host, turnId);
  void host.scheduleAlarm();
}

export function handleTurnEnd(
  host: TurnHost,
  message: Extract<DaemonToCloud, { type: "turn.end" }>,
  binding?: { daemonId: string; connectionEpoch: number },
): void {
  const row = host.one<Row>("SELECT * FROM turns WHERE id = ?", message.turnId);
  if (!row) return;
  const rawTurn = turnFromRow(host, row);
  const isTerminalTurn = ["completed", "failed", "cancelled"].includes(rawTurn.status);
  const check = validateTurnBindingAndContext(host, row, binding, {
    daemonId: message.daemonId,
    connectionEpoch: message.connectionEpoch,
    leaseEpoch: message.leaseEpoch,
  });
  if (!check.ok) {
    if (["FOREIGN_DAEMON", "STALE_CONNECTION_EPOCH", "STALE_LEASE_EPOCH"].includes(check.code)) {
      recordTrace(host, message.turnId, check.traceKey, check.traceKind, check.detail ?? { reason: check.reason }, true);
      return;
    }
    if (isTerminalTurn) {
      recordTrace(host, message.turnId, check.traceKey, check.traceKind, { code: check.code, reason: check.reason, terminal: true }, true);
      return;
    }
    const goalForActive = rawTurn.goalId ? host.goal(rawTurn.goalId) : undefined;
    if ((rawTurn.goalId && !goalForActive) || (goalForActive && TERMINAL_GOALS.includes(goalForActive.status))) {
      recordTrace(host, rawTurn.id, `receipt:${message.turnId}:expired`, "receipt", {
        reason: goalForActive ? "goal_already_terminal" : "goal_deleted",
        ...(goalForActive ? { goalStatus: goalForActive.status } : {}),
      }, true);
      finishTurn(host, message.turnId, message.status, message.error, message.sessionId, {
        failureClass: message.failureClass,
        usage: message.usage,
        stopReason: message.stopReason,
        promptSubmitted: message.promptSubmitted,
        producedOutput: message.producedOutput,
        toolEvents: message.toolEvents,
        evidenceSource: "turn.end",
      });
      return;
    }
    rejectTurnReceipt(host, rawTurn.id, check.code, check.reason);
    return;
  }
  const { turn, expectation, context } = check;
  // 终态保护必须先于任何元数据写入：迟到的重复回执不能把已结束轮次改写成“可恢复”，
  // 也不能补写 session_load_failed / session_rebuilt / effort。只做脱敏审计与既有的目标迟到风险处理。
  if (isTerminalTurn) {
    const goalForTerminal = turn.goalId ? host.goal(turn.goalId) : undefined;
    if (turn.goalId && (!goalForTerminal || TERMINAL_GOALS.includes(goalForTerminal.status))) {
      recordTrace(host, turn.id, `receipt:${message.turnId}:expired`, "receipt", {
        reason: goalForTerminal ? "goal_already_terminal" : "goal_deleted",
        ...(goalForTerminal ? { goalStatus: goalForTerminal.status } : {}),
      }, true);
    } else {
      recordTrace(host, turn.id, `receipt:${message.turnId}:duplicate`, "receipt", {
        reason: "duplicate_terminal_receipt",
        status: turn.status,
      }, true);
    }
    auditLateTerminalEvidence(host, turn.id, message);
    if (goalForTerminal && turn.stepId) {
      host.handleLateGoalTurnEndRisk(goalForTerminal, turn, message);
    }
    return;
  }
  // B4：恢复上次会话失败是“从未提交 prompt”的失败，先持久化再进入终态分支。
  if (message.sessionLoadFailed === true) {
    host.sql.exec("UPDATE turns SET session_load_failed = 1 WHERE id = ?", message.turnId);
    recordTrace(host, message.turnId, `session:load_failed:${message.turnId}`, "config", {
      reason: "session_load_failed",
      status: message.status,
    });
  }
  // I6：重建会话等同于丢弃旧 ACP 上下文；先持久化再进入任何终态分支（成功或失败），
  // 刷新/重开后历史消息仍能显示提示，不能只在成功终态或 trace 里保留。
  if (message.sessionRebuilt === true) {
    host.sql.exec("UPDATE turns SET session_rebuilt = 1 WHERE id = ?", message.turnId);
    recordTrace(host, message.turnId, `effort:rebuild:${message.turnId}`, "config", {
      reason: "effort_residual_without_default",
      sessionId: message.sessionId ?? null,
      status: message.status,
    });
  }
  // M3：只有绑定与上下文校验通过后，才允许 turn.end 的 effort 写入档位展示与回读字段。
  if (message.effort) {
    host.sql.exec(
      "UPDATE turns SET effort = COALESCE(effort, ?), effort_confirmed = ? WHERE id = ?",
      message.effort,
      message.effortConfirmed === true ? message.effort : null,
      message.turnId,
    );
  }
  if (message.effortResetApplied === true) {
    // I6 证据：daemon 明确报告本轮已处理“清空档位后的恢复”（可能是无需操作的确认或会话重建）。
    recordTrace(host, message.turnId, `effort:reset:${message.turnId}`, "config", {
      effort: message.effort ?? null,
      confirmed: message.effortConfirmed === true,
    });
  }
  const goal = turn.goalId ? host.goal(turn.goalId) : undefined;
  if (turn.goalId && (!goal || TERMINAL_GOALS.includes(goal.status))) {
    recordTrace(host, turn.id, `receipt:${message.turnId}:expired`, "receipt", {
      reason: goal ? "goal_already_terminal" : "goal_deleted",
      ...(goal ? { goalStatus: goal.status } : {}),
    }, true);
    if (ACTIVE_TURNS.includes(turn.status)) {
      finishTurn(host, message.turnId, message.status, message.error, message.sessionId, {
        failureClass: message.failureClass,
        usage: message.usage,
        stopReason: message.stopReason,
        promptSubmitted: message.promptSubmitted,
        producedOutput: message.producedOutput,
        toolEvents: message.toolEvents,
        evidenceSource: "turn.end",
      });
    }
    return;
  }
  if (isTerminalTurn) {
    // 已在上方终态保护中返回；保留防御性分支，避免未来调整顺序时重复应用元数据。
    recordTrace(host, turn.id, `receipt:${message.turnId}:duplicate`, "receipt", {
      reason: "duplicate_terminal_receipt",
      status: turn.status,
    }, true);
    if (goal && turn.stepId) {
      host.handleLateGoalTurnEndRisk(goal, turn, message);
    }
    return;
  }
  const status: ResultReceiptStatus = message.status === "failed" && message.failureClass === "unknown"
    ? "result_unknown"
    : message.status;
  const receipt: ResultReceipt = {
    schemaVersion: 1,
    receiptId: `turn-end:${turn.id}`,
    contextVersion: context.contextVersion,
    ...(turn.goalId === undefined ? {} : { goalId: turn.goalId }),
    ...(turn.stepId === undefined ? {} : { stepId: turn.stepId }),
    turnId: turn.id,
    threadId: turn.threadId,
    ...(turn.attempt === undefined ? {} : { attempt: turn.attempt }),
    botId: context.botId,
    ...(row.slot_id === null || row.slot_id === undefined ? {} : { slotId: asString(row.slot_id) }),
    ...(expectation.leaseEpoch === undefined ? {} : { leaseEpoch: expectation.leaseEpoch }),
    status,
    summary: (message.error ?? message.stopReason ?? message.status).slice(0, 8_000),
    artifactRefs: [],
    evidenceRefs: [],
    unverified: message.failureClass === "unknown" ? ["执行端未确认副作用是否已发生"] : [],
    ...(message.usage === undefined ? {} : { usage: message.usage }),
    completedAt: Date.now(),
  };
  const receiptCheck = validateResultReceipt(receipt, { ...expectation, status, scope: context.scope });
  if (!receiptCheck.ok) {
    rejectTurnReceipt(host, turn.id, receiptCheck.code, receiptCheck.reason);
    return;
  }
  if (message.status === "failed" && tryDeferTurnForAutoRetry(host, row, message)) {
    return;
  }
  finishTurn(host, message.turnId, message.status, message.error, message.sessionId, {
    failureClass: message.failureClass,
    usage: message.usage,
    stopReason: message.stopReason,
    promptSubmitted: message.promptSubmitted,
    producedOutput: message.producedOutput,
    toolEvents: message.toolEvents,
    evidenceSource: "turn.end",
  });
}

export function applyDaemonEvent(
  host: TurnHost,
  turnId: string,
  event: DaemonEvent,
  binding?: { daemonId: string; connectionEpoch: number },
): void {
  const turnRow = host.one<Row>("SELECT * FROM turns WHERE id = ?", turnId);
  if (!turnRow) return;
  if (binding) {
    const rowDaemon = turnRow.daemon_id ? asString(turnRow.daemon_id) : "";
    if (rowDaemon && rowDaemon !== binding.daemonId) {
      recordTrace(host, turnId, `event:${turnId}:foreign_daemon:${binding.daemonId}`, "turn", {
        reason: "foreign_daemon",
        daemonId: binding.daemonId,
        eventType: event.type,
      }, true);
      return;
    }
    if (turnRow.daemon_generation !== null && turnRow.daemon_generation !== undefined) {
      const rowEpoch = asNumber(turnRow.daemon_generation);
      if (rowEpoch !== binding.connectionEpoch) {
        recordTrace(host, turnId, `event:${turnId}:stale_connection:${binding.connectionEpoch}`, "turn", {
          reason: "stale_connection_epoch",
          connectionEpoch: binding.connectionEpoch,
          eventType: event.type,
        }, true);
        return;
      }
    }
  }
  const turn = turnFromRow(host, turnRow);
  if (!["running", "waiting_approval"].includes(turn.status)) {
    if (event.type !== "tool.upsert" || !turn.goalId || !turn.stepId) return;
    const goal = host.goal(turn.goalId);
    const step = host.goalStep(turn.stepId);
    if (!goal || !step || TERMINAL_GOALS.includes(goal.status)) return;
    const check = validateTurnBindingAndContext(host, turnRow, binding);
    if (!check.ok) return;
    const targetAttempt = typeof turn.attempt === "number" && Number.isInteger(turn.attempt) && turn.attempt >= 1
      ? turn.attempt
      : Math.max(1, step.attempt);
    const toolKey = event.tool.id && event.tool.id.trim()
      ? `tool:${turnId}:${event.tool.id}`
      : `tool:${turnId}:anon:${event.tool.kind}:${event.tool.title}`;
    const recorded = host.recordAttemptRisk(goal.id, step.id, targetAttempt, turnId, ["tool_invoked"], {
      evidenceKeys: [toolKey],
    });
    if (!recorded) return;
    const refreshedGoal = host.goal(goal.id);
    if (refreshedGoal && ["running", "waiting_approval", "waiting_verification", "waiting_review", "waiting_retry", "waiting_daemon"].includes(refreshedGoal.status)) {
      const reason = "历史或已取消轮次收到迟到工具执行证据，已拦截后续派发，需人工确认";
      host.updateGoalFields(goal.id, {
        status: "blocked",
        next_action_at: null,
        recommended_action: "retry",
        block_reason: reason,
      });
      host.haltSiblings(refreshedGoal, reason, undefined);
    }
    host.recordGoalEvent(goal.id, step.id, "step.late_tool_event", {
      turnId,
      attempt: targetAttempt,
      toolId: event.tool.id,
      toolStatus: event.tool.status,
    });
    host.publishGoal(goal.id);
    return;
  }
  if (event.type === "tool.upsert" && turnMode(host, turnId) === "plan") {
    host.sql.exec("UPDATE turns SET tool_events = tool_events + 1 WHERE id = ?", turnId);
  }
  if (event.type === "config.options") {
    recordTrace(host, turnId, `config:${Date.now()}`, "config", {
      ...(event.efforts ? { efforts: event.efforts } : {}),
      ...(event.current ? { current: event.current } : {}),
    });
    return;
  }
  if (event.type === "steer.status") {
    const steerRow = host.one<Row>(
      "SELECT * FROM messages WHERE turn_id = ? AND steer_id = ? AND role = 'user'",
      turnId,
      event.steerId,
    );
    if (!steerRow) return;
    host.sql.exec(
      "UPDATE messages SET steer_status = ?, steer_error = ? WHERE id = ?",
      event.status,
      event.status === "failed" ? (event.error ?? "实时引导未生效") : null,
      asString(steerRow.id),
    );
    const updatedSteer = host.one<Row>("SELECT * FROM messages WHERE id = ?", asString(steerRow.id));
    if (updatedSteer) host.publish("message.upsert", { message: messageFromRow(updatedSteer) });
    recordTrace(host, turnId, `steer:${event.steerId}:${event.status}`, "phase", {
      steerId: event.steerId,
      status: event.status,
      ...(event.error ? { error: redactText(event.error, 300) } : {}),
    });
    return;
  }
  const row = host.one<Row>("SELECT * FROM messages WHERE turn_id = ? AND role = 'assistant'", turnId);
  if (!row) return;
  const messageId = asString(row.id);
  const threadId = asString(row.thread_id);
  const entry = draft(host, messageId);
  if (!entry) return;
  if (event.type === "phase") {
    recordTrace(host, turnId, `phase:${event.phase}`, "phase", { phase: event.phase });
    return;
  }
  if (event.type === "text.delta" || event.type === "thought.delta") {
    const field = event.type === "text.delta" ? "text" : "thought";
    entry.message[field] += event.delta;
    host.publish("message.delta", { threadId, messageId, field, delta: event.delta }, false);
  } else {
    const tools = entry.message.tools;
    const index = tools.findIndex((tool) => tool.id === event.tool.id);
    const previous = index >= 0 ? tools[index]! : undefined;
    // 已到终态的工具统一冻结：失败后的迟到 completed、成功后的迟到 failed 都不得改写。
    const frozen = previous !== undefined && (previous.status === "completed" || previous.status === "failed");
    let updatedTool = event.tool;
    if (frozen) {
      updatedTool = previous!;
    } else if (previous) {
      updatedTool = {
        ...previous,
        ...event.tool,
        input: event.tool.input ?? previous.input,
        output: event.tool.output ?? previous.output,
        error: event.tool.error ?? previous.error,
        startedAt: previous.startedAt ?? event.tool.startedAt,
        endedAt: previous.endedAt ?? event.tool.endedAt,
      };
      tools[index] = updatedTool;
    } else {
      tools.push(updatedTool);
      if (turnMode(host, turnId) !== "plan") {
        host.sql.exec("UPDATE turns SET tool_events = tool_events + 1 WHERE id = ?", turnId);
      }
    }
    // 即使事件被冻结，也把已存储的状态发回去，保证消息 SSE 与诊断视图一致。
    host.publish("message.tool", { threadId, messageId, tool: updatedTool }, false);
    const startKey = `tool:${event.tool.id}:start`;
    if (!frozen && !host.one<Row>("SELECT id FROM trace_events WHERE turn_id = ? AND key = ?", turnId, startKey)) {
      recordTrace(host, turnId, startKey, "tool", { toolId: event.tool.id, name: redactText(event.tool.title, 300), kind: redactText(event.tool.kind, 100) });
    }
    if (!frozen && (updatedTool.status === "completed" || updatedTool.status === "failed")) {
      // 只在本次真正转为终态时记录结束；迟到事件不会把结束时间或状态改写。
      recordTrace(host, turnId, `tool:${event.tool.id}:end`, "tool", {
        toolId: event.tool.id,
        name: redactText(updatedTool.title, 300),
        kind: redactText(updatedTool.kind, 100),
        status: updatedTool.status,
        ...(updatedTool.error ? { error: redactText(updatedTool.error, 800) } : {}),
      });
    }
  }
  scheduleDraftSave(host, messageId);
}

export function reconcileOrphanedWork(host: TurnHost, daemonId: string, connectionEpoch?: number): void {
  const rows = host.query<Row>(
    `SELECT id, mode, daemon_generation FROM turns WHERE status IN (${ACTIVE_TURNS.map(() => "?").join(",")})
       AND daemon_generation IS NOT NULL AND (daemon_id = ? OR daemon_id IS NULL)`,
    ...ACTIVE_TURNS,
    daemonId,
  );
  for (const row of rows) {
    // 只收敛该执行机上的旧代次轮次；其他执行机的健康任务绝不受影响。
    // 连接已关闭时没有活动代次，该执行机的所有活动轮次都成为孤儿。
    if (connectionEpoch !== undefined && asNumber(row.daemon_generation) === connectionEpoch) continue;
    const turnId = asString(row.id);
    const botTask = host.botTaskByChildTurn(turnId);
    if (botTask) {
      // C3：ask 子轮不走普通 finishTurn；按已提交证据收敛任务，且绝不自动重试。
      const now = Date.now();
      const submitted = asNumber(botTask.prompt_submitted) === 1;
      host.sql.exec(
        submitted
          ? "UPDATE bot_tasks SET status = 'result_unknown', error_code = 'CHILD_RESULT_UNKNOWN', error_text = ?, ended_at = ?, updated_at = ? WHERE id = ? AND status IN ('running','cancelling')"
          : "UPDATE bot_tasks SET status = 'failed', error_code = 'TARGET_RESTART_BEFORE_PROMPT', error_text = ?, ended_at = ?, updated_at = ? WHERE id = ? AND status IN ('running','cancelling')",
        submitted ? "执行机连接代次变化，子轮结果未知；不会自动重试" : "执行机连接代次变化，子轮未提交提示词",
        now,
        now,
        asString(botTask.id),
      );
      host.sql.exec("UPDATE turns SET status = 'failed', error = ?, ended_at = ? WHERE id = ? AND status IN ('queued','running')", "执行机连接代次变化", now, turnId);
      if (botTask.child_thread_id) host.sql.exec("UPDATE threads SET active_turn_id = NULL WHERE active_turn_id = ?", turnId);
      host.publishBotTask(asString(botTask.id));
      continue;
    }
    if (asString(row.mode, "execute") === "plan") {
      finishTurn(host, asString(row.id), "failed", "规划轮次执行端连接已变更，候选计划作废（预算已保留）", undefined, { failureClass: "before_accept" });
    } else {
      finishTurn(host, asString(row.id), "failed", "执行端连接代次已变更，结果未知，需人工核查", undefined, { failureClass: "unknown" });
    }
  }
}
