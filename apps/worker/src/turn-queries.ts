import type {
  AttachmentInfo,
  FailureClass,
  MessageInfo,
  MessageReactionInfo,
  RoomRouteKind,
  ToolActivity,
  TurnInfo,
  TurnMode,
  TurnStatus,
  TurnTraceInfo,
  UsageInfo,
} from "../../../packages/protocol/src/index.ts";
import { approvalFromRow } from "./approval-queries.ts";
import { parseMemorySelectionJson } from "./context-visibility.ts";
import { asNumber, asString, type FinishTurnOptions, type Row } from "./do-utils.ts";
import { buildTurnTrace, redactValue, type TraceEvent } from "./trace.ts";
import type { RecoveryVerdict, TurnHost } from "./turn-types.ts";

export function parseRouteKind(raw: unknown): RoomRouteKind | undefined {
  return raw === "mention" || raw === "coordinator" || raw === "decision" ? raw : undefined;
}

export function parseDeliveryMode(raw: unknown): MessageInfo["deliveryMode"] {
  return raw === "queue" || raw === "steer" || raw === "interrupt" ? raw : undefined;
}

export function parseSteerStatus(raw: unknown): MessageInfo["steerStatus"] {
  return raw === "submitted" || raw === "applied" || raw === "failed" ? raw : undefined;
}

/** 工具清单长度；损坏或非数组时按 0 处理，tool_events 计数器仍作为兜底证据。 */
export function toolListLength(raw: unknown): number {
  if (!raw) return 0;
  try {
    const parsed = JSON.parse(asString(raw, "[]")) as unknown;
    return Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    return 0;
  }
}

/**
 * 本轮 prompt 是否真的提交过。只认 daemon 回执或已落盘的提交证据；
 * 缺失一律按“未提交”处理，宁可下轮重建会话，也不能把无身份会话标记成已注入。
 */
export function promptWasSubmitted(row: Row | undefined, options: Pick<FinishTurnOptions, "promptSubmitted">): boolean {
  return options.promptSubmitted === true || asNumber(row?.prompt_submitted, 0) === 1;
}

export function messageFromRow(row: Row): MessageInfo {
  let tools: ToolActivity[] = [];
  try {
    tools = JSON.parse(asString(row.tools, "[]")) as ToolActivity[];
  } catch {
    tools = [];
  }
  let attachments: AttachmentInfo[] | undefined;
  if (row.attachments_json) {
    try {
      const parsed = JSON.parse(asString(row.attachments_json)) as unknown;
      if (Array.isArray(parsed)) attachments = parsed as AttachmentInfo[];
    } catch { attachments = undefined; }
  }
  let reactions: MessageReactionInfo[] | undefined;
  if (row.reactions_json) {
    try {
      const parsed = JSON.parse(asString(row.reactions_json)) as unknown;
      if (Array.isArray(parsed) && parsed.length > 0) reactions = parsed as MessageReactionInfo[];
    } catch { reactions = undefined; }
  }
  return {
    id: asString(row.id),
    threadId: asString(row.thread_id),
    turnId: row.turn_id ? asString(row.turn_id) : undefined,
    role: row.role === "user" ? "user" : "assistant",
    text: asString(row.text),
    thought: asString(row.thought),
    tools,
    botId: row.bot_id ? asString(row.bot_id) : undefined,
    model: row.model ? asString(row.model) : undefined,
    ...(row.round_id ? { roundId: asString(row.round_id) } : {}),
    ...(row.source_message_id ? { sourceMessageId: asString(row.source_message_id) } : {}),
    ...(parseRouteKind(row.route_kind) ? { routeKind: parseRouteKind(row.route_kind) } : {}),
    ...(parseDeliveryMode(row.delivery_mode) ? { deliveryMode: parseDeliveryMode(row.delivery_mode) } : {}),
    ...(parseSteerStatus(row.steer_status) ? { steerStatus: parseSteerStatus(row.steer_status) } : {}),
    ...(row.steer_error ? { steerError: asString(row.steer_error) } : {}),
    ...(attachments && attachments.length > 0 ? { attachments } : {}),
    ...(asNumber(row.pinned, 0) === 1 ? { pinned: true } : {}),
    ...(reactions ? { reactions } : {}),
    createdAt: asNumber(row.created_at),
    streaming: row.streaming === 1 || row.streaming === true,
  };
}

export function listMessages(host: TurnHost, threadId: string): MessageInfo[] {
  return host.query<Row>("SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at, id", threadId)
    .map((row) => messageFromRow(row));
}

export function messagePage(host: { query(sql: string, ...args: unknown[]): Row[] }, threadId: string, before?: { time: number; id: string }) {
  const limit = 60;
  const rows = host.query(
    "SELECT * FROM messages WHERE thread_id = ?" + (before ? " AND (created_at, id) < (?, ?)" : "")
      + " ORDER BY created_at DESC, id DESC LIMIT ?",
    threadId, ...(before ? [before.time, before.id] : []), limit + 1,
  );
  const messages = rows.slice(0, limit).reverse().map(messageFromRow);
  const first = messages[0];
  const pinSummaries = !before && rows.length > limit
    ? host.query("SELECT id, substr(text, 1, 96) AS text FROM messages WHERE thread_id = ? AND pinned = 1 ORDER BY created_at, id", threadId)
      .map(row => ({ id: asString(row.id), text: asString(row.text) }))
    : undefined;
  return { messages, ...(pinSummaries ? { pinSummaries } : {}), ...(rows.length > limit && first ? { older: { time: first.createdAt, id: first.id } } : {}) };
}

export function recentRoutingMessages(host: TurnHost, threadId: string): MessageInfo[] {
  return host.query<Row>("SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at DESC, id DESC LIMIT 8", threadId)
    .reverse().map(messageFromRow);
}

export function saveMessage(host: TurnHost, message: MessageInfo): void {
  const steerId = message.deliveryMode === "steer" ? message.id : null;
  host.sql.exec(
    `INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, model, round_id, source_message_id, route_kind, delivery_mode, steer_status, steer_error, steer_id, attachments_json, created_at, streaming)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET text = excluded.text, thought = excluded.thought,
       tools = excluded.tools, bot_id = COALESCE(messages.bot_id, excluded.bot_id),
       model = excluded.model,
       round_id = COALESCE(messages.round_id, excluded.round_id),
       source_message_id = COALESCE(messages.source_message_id, excluded.source_message_id),
       route_kind = COALESCE(messages.route_kind, excluded.route_kind),
       delivery_mode = COALESCE(excluded.delivery_mode, messages.delivery_mode),
       steer_status = COALESCE(excluded.steer_status, messages.steer_status),
       steer_error = excluded.steer_error,
       steer_id = COALESCE(excluded.steer_id, messages.steer_id),
       attachments_json = CASE WHEN messages.role = 'assistant' THEN COALESCE(excluded.attachments_json, messages.attachments_json) ELSE COALESCE(messages.attachments_json, excluded.attachments_json) END,
       streaming = excluded.streaming`,
    message.id,
    message.threadId,
    message.turnId ?? null,
    message.role,
    message.text,
    message.thought,
    JSON.stringify(message.tools),
    message.botId ?? null,
    message.model ?? null,
    message.roundId ?? null,
    message.sourceMessageId ?? null,
    message.routeKind ?? null,
    message.deliveryMode ?? null,
    message.steerStatus ?? null,
    message.steerError ?? null,
    steerId,
    message.attachments && message.attachments.length > 0 ? JSON.stringify(message.attachments) : null,
    message.createdAt,
    message.streaming ? 1 : 0,
  );
}

export function draft(host: TurnHost, messageId: string): { message: MessageInfo; timer?: ReturnType<typeof setTimeout> } | undefined {
  const existing = host.drafts.get(messageId);
  if (existing) return existing;
  const row = host.one<Row>("SELECT * FROM messages WHERE id = ?", messageId);
  if (!row) return undefined;
  const created = { message: messageFromRow(row) };
  host.drafts.set(messageId, created);
  return created;
}

// The drafts map only contains in-flight replies and is cleared by flushDraft.
export function assistantDraft(host: TurnHost, turnId: string) {
  for (const entry of host.drafts.values()) {
    if (entry.message.turnId === turnId && entry.message.role === "assistant") return entry;
  }
  const row = host.one<Row>("SELECT * FROM messages WHERE turn_id = ? AND role = 'assistant'", turnId);
  if (!row) return undefined;
  const entry = { message: messageFromRow(row) };
  host.drafts.set(entry.message.id, entry);
  return entry;
}

export function scheduleDraftSave(host: TurnHost, messageId: string): void {
  const entry = host.drafts.get(messageId);
  if (!entry || entry.timer) return;
  entry.timer = setTimeout(() => {
    const current = host.drafts.get(messageId);
    if (!current) return;
    current.timer = undefined;
    saveMessage(host, current.message);
    host.publish("message.upsert", { message: current.message });
  }, 500);
}

export function flushDraft(host: TurnHost, messageId: string): MessageInfo | undefined {
  const entry = host.drafts.get(messageId);
  if (!entry) {
    const row = host.one<Row>("SELECT * FROM messages WHERE id = ?", messageId);
    return row ? messageFromRow(row) : undefined;
  }
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = undefined;
  saveMessage(host, entry.message);
  host.drafts.delete(messageId);
  host.publish("message.upsert", { message: entry.message });
  return entry.message;
}

/**
 * P2-2：权威恢复资格必须自己排除房间轮与目标工作线程，不能只靠 Web 隐藏按钮；
 * 线程已被删除时同样拒绝，避免用缺失路由做普通重发。
 */
export function recoveryThreadBlocker(host: TurnHost, row: Row): string | undefined {
  const thread = host.thread(asString(row.thread_id));
  if (!thread) return "thread_missing";
  if (thread.kind === "room") return "room_thread";
  if (thread.kind === "lane") return "lane_thread";
  return undefined;
}

/** 从 turn 行读取到的阻塞原因；空数组表示行内证据全部满足恢复前提。 */
export function recoveryEvidenceBlockers(row: Row): string[] {
  const blockers: string[] = [];
  if (asNumber(row.session_load_failed, 0) !== 1) blockers.push("not_session_load_failure");
  if (asString(row.status) !== "failed") blockers.push("not_failed");
  if (asString(row.failure_class) !== "before_accept") blockers.push("failure_class");
  if (asString(row.mode, "execute") === "plan") blockers.push("plan_turn");
  if (row.goal_id || row.step_id || row.idempotency_key) blockers.push("goal_turn");
  if (asNumber(row.prompt_submitted, 0) === 1) blockers.push("prompt_submitted");
  if (asNumber(row.produced_output, 0) === 1) blockers.push("produced_output");
  if (asNumber(row.tool_events, 0) > 0) blockers.push("tool_events");
  if (row.recovered_by_turn_id) blockers.push("already_recovered");
  if (row.usage_json) blockers.push("usage_present");
  if (row.stop_reason) blockers.push("stop_reason_present");
  return blockers;
}

/**
 * B4：仅凭持久化证据判定“是否可显式用新会话重试”。
 * 只有普通用户轮、从未提交 prompt、无输出/思考/工具/审批/用量时才成立；
 * 目标步骤轮、规划轮、已消费轮一律排除，避免普通重发绕过目标预算。
 * 消息与审批证据与请求时的裁决共用同一套规则，UI 不会出现“有按钮但点了被拒”。
 */
export function recoveryEligibleFromRow(host: TurnHost, row: Row): boolean {
  if (recoveryThreadBlocker(host, row)) return false;
  if (recoveryEvidenceBlockers(row).length > 0) return false;
  const turnId = asString(row.id);
  for (const assistant of host.query<Row>(
    "SELECT text, thought, tools FROM messages WHERE turn_id = ? AND role = 'assistant'",
    turnId,
  )) {
    if (asString(assistant.text).trim() || asString(assistant.thought).trim()) return false;
    if (toolListLength(assistant.tools) > 0) return false;
  }
  return !host.one<Row>("SELECT id FROM approvals WHERE turn_id = ? LIMIT 1", turnId);
}

export function recoveryBlockerMessage(reason: string): string {
  switch (reason) {
    case "not_session_load_failure":
      return "该轮不是恢复上次会话失败，不能使用新会话重试";
    case "not_failed":
      return "该轮尚未结束，不能使用新会话重试";
    case "failure_class":
      return "该轮可能已产生输出或副作用，不能自动改用新会话";
    case "plan_turn":
      return "规划轮的候选计划必须人工批准，不能改用新会话重试";
    case "goal_turn":
      return "目标或步骤轮受步骤预算和重试规则约束，不能用普通重发绕过";
    case "prompt_submitted":
      return "该轮已经把提示词提交给模型，不能再用新会话重发";
    case "produced_output":
      return "该轮已经产生输出，不能再用新会话重发";
    case "tool_events":
      return "该轮已经调用过工具，可能已产生副作用，不能自动改用新会话";
    case "approvals_present":
      return "该轮已经发起过工具审批，可能已执行，不能自动改用新会话";
    case "usage_present":
      return "该轮已收到引擎用量回执，说明提示词已提交，不能再用新会话重发";
    case "stop_reason_present":
      return "该轮已收到引擎停止原因，说明提示词已提交，不能再用新会话重发";
    case "output_present":
      return "该轮已经产生输出或思考内容，不能自动改用新会话";
    case "evidence_changed":
      return "该轮在恢复校验期间出现了新的提交或输出证据，已拒绝本次恢复";
    case "room_thread":
      return "房间轮次涉及共享路由与发言人顺序，本版本不提供“用新会话重试”；请确认后重新发送消息";
    case "lane_thread":
      return "目标步骤的工作线程不支持用新会话重试；请回到原目标里人工处理";
    case "thread_missing":
      return "该轮所属会话已不存在，不能用新会话重试";
    default:
      return "该轮不具备用新会话恢复的条件";
  }
}

/**
 * B4：请求时的权威恢复资格。行内持久证据之外，再实时核对消息与审批记录，
 * 任何一处显示“已提交/已输出/已执行工具”都拒绝；目标与规划轮不进入普通重发。
 */
export function sessionRecoveryVerdict(host: TurnHost, row: Row): RecoveryVerdict {
  const threadBlocker = recoveryThreadBlocker(host, row);
  if (threadBlocker) {
    return {
      ok: false,
      code: "TURN_NOT_RECOVERABLE",
      reason: threadBlocker,
      error: recoveryBlockerMessage(threadBlocker),
    };
  }
  if (row.recovered_by_turn_id) {
    return {
      ok: false,
      code: "TURN_ALREADY_RECOVERED",
      reason: "already_recovered",
      error: "该轮已经用新会话重试过，不会重复派发",
    };
  }
  const blockers = recoveryEvidenceBlockers(row);
  if (blockers.length > 0) {
    const reason = blockers[0]!;
    return { ok: false, code: "TURN_NOT_RECOVERABLE", reason, error: recoveryBlockerMessage(reason) };
  }
  const turnId = asString(row.id);
  for (const assistant of host.query<Row>(
    "SELECT text, thought, tools FROM messages WHERE turn_id = ? AND role = 'assistant'",
    turnId,
  )) {
    if (asString(assistant.text).trim() || asString(assistant.thought).trim()) {
      return {
        ok: false,
        code: "TURN_NOT_RECOVERABLE",
        reason: "output_present",
        error: recoveryBlockerMessage("output_present"),
      };
    }
    if (toolListLength(assistant.tools) > 0) {
      return {
        ok: false,
        code: "TURN_NOT_RECOVERABLE",
        reason: "tool_events",
        error: recoveryBlockerMessage("tool_events"),
      };
    }
  }
  if (host.one<Row>("SELECT id FROM approvals WHERE turn_id = ? LIMIT 1", turnId)) {
    return {
      ok: false,
      code: "TURN_NOT_RECOVERABLE",
      reason: "approvals_present",
      error: recoveryBlockerMessage("approvals_present"),
    };
  }
  return { ok: true };
}

export function turnFromRow(host: TurnHost, row: Row): TurnInfo {
  let usage: UsageInfo | undefined;
  if (row.usage_json) {
    try { usage = JSON.parse(asString(row.usage_json)) as UsageInfo; } catch { usage = undefined; }
  }
  let autoCheckSummary: TurnInfo["autoCheckSummary"];
  if (row.auto_check_json) {
    try { autoCheckSummary = JSON.parse(asString(row.auto_check_json)) as TurnInfo["autoCheckSummary"]; } catch { autoCheckSummary = undefined; }
  }
  return {
    id: asString(row.id),
    threadId: asString(row.thread_id),
    botId: row.bot_id ? asString(row.bot_id) : undefined,
    contextVersion: row.context_version === null || row.context_version === undefined ? undefined : asNumber(row.context_version),
    status: asString(row.status, "failed") as TurnStatus,
    error: row.error ? asString(row.error) : undefined,
    goalId: row.goal_id ? asString(row.goal_id) : undefined,
    stepId: row.step_id ? asString(row.step_id) : undefined,
    attempt: row.attempt ? asNumber(row.attempt) : undefined,
    failureClass: row.failure_class ? asString(row.failure_class) as FailureClass : undefined,
    usage,
    stopReason: row.stop_reason ? asString(row.stop_reason) : undefined,
    model: row.model ? asString(row.model) : undefined,
    ...(row.mode === "plan" || row.mode === "learn" ? { mode: row.mode } : {}),
    ...(row.turbo_binding ? { turbo: true } : {}),
    ...(row.auto_room_version != null ? { roomAutoReply: true } : {}),
    ...(row.effort ? { effort: asString(row.effort) } : {}),
    ...(row.effort_confirmed ? { effortConfirmed: asString(row.effort_confirmed) } : {}),
    ...(row.session_rebuilt ? { sessionRebuilt: true } : {}),
    ...(row.session_load_failed ? { sessionLoadFailed: true } : {}),
    ...(row.session_load_failed ? { recoveryEligible: recoveryEligibleFromRow(host, row) } : {}),
    ...(row.recovered_by_turn_id ? { recoveredByTurnId: asString(row.recovered_by_turn_id) } : {}),
    ...(row.recovered_from_turn_id ? { recoveredFromTurnId: asString(row.recovered_from_turn_id) } : {}),
    slotId: row.slot_id ? asString(row.slot_id) : undefined,
    ...(row.daemon_id ? { daemonId: asString(row.daemon_id) } : {}),
    ...(row.daemon_generation === null || row.daemon_generation === undefined ? {} : { connectionEpoch: asNumber(row.daemon_generation) }),
    ...(row.lease_epoch === null || row.lease_epoch === undefined ? {} : { leaseEpoch: asNumber(row.lease_epoch) }),
    ...(row.round_id ? { roundId: asString(row.round_id) } : {}),
    ...(row.source_message_id ? { sourceMessageId: asString(row.source_message_id) } : {}),
    ...(parseRouteKind(row.route_kind) ? { routeKind: parseRouteKind(row.route_kind) } : {}),
    ...(row.queue_order === null || row.queue_order === undefined ? {} : { queueOrder: asNumber(row.queue_order) }),
    ...(row.next_suggestion ? { nextSuggestion: asString(row.next_suggestion) } : {}),
    ...(autoCheckSummary ? { autoCheckSummary } : {}),
    ...(row.fallback_from_model ? { fallbackFromModel: asString(row.fallback_from_model) } : {}),
    ...(asNumber(row.fallback_attempt, 0) > 0 ? { fallbackAttempt: asNumber(row.fallback_attempt, 0) } : {}),
    createdAt: asNumber(row.created_at),
    endedAt: row.ended_at ? asNumber(row.ended_at) : undefined,
  };
}

export function turnById(host: TurnHost, id: string): TurnInfo | undefined {
  const row = host.one<Row>("SELECT * FROM turns WHERE id = ?", id);
  return row ? turnFromRow(host, row) : undefined;
}

export function normalizeTurnMode(raw: unknown): TurnMode {
  if (raw === "plan") return "plan";
  if (raw === "learn") return "learn";
  return "execute";
}

export function turnMode(host: TurnHost, turnId: string): TurnMode {
  const row = host.one<Row>("SELECT mode FROM turns WHERE id = ?", turnId);
  return normalizeTurnMode(row?.mode);
}

export function latestTurn(host: TurnHost, threadId: string): TurnInfo | undefined {
  const row = host.one<Row>("SELECT * FROM turns WHERE thread_id = ? ORDER BY created_at DESC, id DESC LIMIT 1", threadId);
  return row ? turnFromRow(host, row) : undefined;
}

/**
 * 会话最近若干轮（按时间升序）：bootstrap/历史加载用它恢复每一轮的持久标记
 * （例如 sessionRebuilt），避免刷新后只剩 latestTurn 而丢失历史提示。
 */
export function listTurns(host: TurnHost, threadId: string, limit = 200): TurnInfo[] {
  if (!threadId) return [];
  const rows = host.query<Row>(
    "SELECT * FROM turns WHERE thread_id = ? ORDER BY created_at DESC, id DESC LIMIT ?",
    threadId,
    Math.max(1, Math.min(1000, limit)),
  );
  return rows.reverse().map((row) => turnFromRow(host, row));
}

export function queuedTurns(host: TurnHost, threadId: string): TurnInfo[] {
  return host.query<Row>(
    "SELECT * FROM turns WHERE thread_id = ? AND goal_id IS NULL AND status = 'queued' ORDER BY COALESCE(queue_order, 0) ASC, created_at ASC, id ASC",
    threadId,
  ).map((row) => turnFromRow(host, row));
}

export function hasQueuedTurns(host: TurnHost, threadId: string): boolean {
  return Boolean(host.one<Row>("SELECT id FROM turns WHERE thread_id = ? AND goal_id IS NULL AND status = 'queued' LIMIT 1", threadId));
}

export function queueBlockedTurn(host: TurnHost, threadId: string): TurnInfo | undefined {
  const row = host.one<Row>("SELECT queue_blocked_turn_id FROM threads WHERE id = ?", threadId);
  const turnId = row?.queue_blocked_turn_id ? asString(row.queue_blocked_turn_id) : "";
  return turnId ? turnById(host, turnId) : undefined;
}

export function traceEvents(host: TurnHost, turnId: string): TraceEvent[] {
  return host.query<Row>("SELECT * FROM trace_events WHERE turn_id = ? ORDER BY at, id", turnId)
    .map((row) => {
      let payload: Record<string, unknown> = {};
      try { payload = JSON.parse(asString(row.payload_json, "{}")) as Record<string, unknown>; } catch { payload = {}; }
      return { kind: asString(row.kind), key: asString(row.key), at: asNumber(row.at), payload };
    });
}

export function traceForTurn(host: TurnHost, turnId: string): TurnTraceInfo | undefined {
  const turn = turnById(host, turnId);
  if (!turn) return undefined;
  const metadataRow = host.one<Row>("SELECT memory_selection_json FROM turns WHERE id = ?", turnId);
  const memorySelection = parseMemorySelectionJson(metadataRow?.memory_selection_json);
  const messageRow = host.one<Row>("SELECT * FROM messages WHERE turn_id = ? AND role = 'assistant'", turnId);
  const entry = messageRow ? host.drafts.get(asString(messageRow.id)) : undefined;
  const messageTools = entry?.message.tools ?? (messageRow ? messageFromRow(messageRow).tools : []);
  const approvals = host.query<Row>("SELECT * FROM approvals WHERE turn_id = ? ORDER BY created_at", turnId)
    .map((row) => approvalFromRow(row));
  return buildTurnTrace({
    turn: {
      id: turn.id,
      threadId: turn.threadId,
      status: turn.status,
      createdAt: turn.createdAt ?? Date.now(),
      ...(turn.endedAt !== undefined ? { endedAt: turn.endedAt } : {}),
      ...(turn.model ? { model: turn.model } : {}),
      ...(turn.effort ? { effort: turn.effort } : {}),
      ...(turn.effortConfirmed ? { effortConfirmed: turn.effortConfirmed } : {}),
      ...(turn.error ? { error: turn.error } : {}),
      ...(turn.failureClass ? { failureClass: turn.failureClass } : {}),
      ...(turn.stopReason ? { stopReason: turn.stopReason } : {}),
      ...(turn.usage ? { usage: turn.usage } : {}),
    },
    events: traceEvents(host, turnId),
    messageTools,
    approvals,
    ...(memorySelection ? { memorySelection } : {}),
    now: Date.now(),
  });
}

export function listTraces(host: TurnHost, threadId: string, limit = 20): TurnTraceInfo[] {
  const rows = host.query<Row>(
    "SELECT id FROM turns WHERE thread_id = ? ORDER BY created_at DESC, id DESC LIMIT ?",
    threadId,
    limit,
  );
  return rows
    .map((row) => traceForTurn(host, asString(row.id)))
    .filter((trace): trace is TurnTraceInfo => trace !== undefined)
    .reverse();
}

/** 每个 (turn, key) 只写一次；终态后的事件默认丢弃，避免迟到事件改写已结束的轮次。 */
export function recordTrace(
  host: TurnHost,
  turnId: string,
  key: string,
  kind: string,
  payload: Record<string, unknown>,
  allowTerminal = false,
): boolean {
  const turn = turnById(host, turnId);
  if (!turn) return false;
  if (!allowTerminal && !["queued", "running", "waiting_approval", "waiting_daemon"].includes(turn.status)) return false;
  const at = Date.now();
  // 持久化边界统一递归脱敏：调用点即使漏了一处原始文本，也不会把凭据写进诊断库。
  const safePayload = redactValue({ ...payload, at }) as Record<string, unknown>;
  const result = host.sql.exec(
    "INSERT OR IGNORE INTO trace_events(turn_id, thread_id, kind, key, at, payload_json) VALUES (?, ?, ?, ?, ?, ?)",
    turnId,
    turn.threadId,
    kind,
    key,
    at,
    JSON.stringify(safePayload),
  );
  if (result.rowsWritten === 0) return false;
  host.publish("trace.updated", { threadId: turn.threadId, turnId });
  return true;
}
