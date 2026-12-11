import type { ConditionWaitKind, DaemonToCloud, ThreadTodoItem } from "../../../packages/protocol/src/index.ts";
import { asString, type Row } from "./do-utils.ts";
import {
  checkBackFromRow,
  conditionWaitFromRow,
  parseTodoItems,
  validateConditionUrl,
} from "./autonomy-service.ts";
import type { CToolBinding, CToolHostContext, ValidatedCToolContext } from "./c-tools-handler.ts";
import { isSupportedTimezone, nextFlexibleRunAt } from "./routines.ts";

export function executeCheckBack(
  ctx: CToolHostContext,
  message: Extract<DaemonToCloud, { type: "tool.call" }>,
  binding: CToolBinding,
  claimed: ValidatedCToolContext,
): void {
  const { turn, thread, roomId, turnBotId, args, finishCall } = claimed;
  const action = typeof args.action === "string" ? args.action : "create";
  if (action === "list") {
    const rows = ctx.query(
      "SELECT * FROM check_backs WHERE thread_id = ? AND status IN ('pending','firing') ORDER BY fire_at ASC LIMIT 20",
      thread.id,
    );
    const items = rows.map((row) => checkBackFromRow(row));
    finishCall("completed", null, { items });
    ctx.replyToolCall(message.requestId, binding, { ok: true, result: { items } }, message.turnId);
    return;
  }
  if (action === "cancel") {
    const id = typeof args.id === "string" ? args.id.trim() : "";
    if (!id) {
      finishCall("failed", "INVALID_ARGS", undefined);
      ctx.rejectToolCall(message, binding, "INVALID_ARGS", "取消预约回查需要提供 id");
      return;
    }
    ctx.sql.exec("UPDATE check_backs SET status = 'cancelled' WHERE id = ? AND thread_id = ? AND status = 'pending'", id, thread.id);
    ctx.publish("checkback.deleted", { checkBackId: id });
    finishCall("completed", null, { cancelled: id });
    ctx.replyToolCall(message.requestId, binding, { ok: true, result: { cancelled: id } }, message.turnId);
    return;
  }

  const reason = typeof args.reason === "string" ? args.reason.trim().slice(0, 240) : "";
  const prompt = typeof args.prompt === "string" ? args.prompt.trim().slice(0, 2000) : reason;
  if (!reason || !prompt) {
    finishCall("failed", "INVALID_ARGS", undefined);
    ctx.rejectToolCall(message, binding, "INVALID_ARGS", "check_back 需要提供 reason 与 prompt");
    return;
  }
  const now = Date.now();
  let fireAt = now + 300_000;
  if (typeof args.fireAt === "number" && Number.isFinite(args.fireAt)) {
    fireAt = Math.round(args.fireAt);
  } else if (typeof args.delaySeconds === "number" && Number.isFinite(args.delaySeconds)) {
    const clampedSec = Math.min(30 * 86_400, Math.max(30, Math.round(args.delaySeconds)));
    fireAt = now + clampedSec * 1000;
  }
  fireAt = Math.min(now + 30 * 86_400_000, Math.max(now + 10_000, fireAt));

  const id = crypto.randomUUID();
  ctx.sql.exec(
    `INSERT INTO check_backs(id, thread_id, room_id, bot_id, fire_at, reason, prompt, kind, status, attempts, max_attempts, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'check_back', 'pending', 0, 60, ?)`,
    id,
    thread.id,
    roomId ?? null,
    turnBotId || thread.botId,
    fireAt,
    reason,
    prompt,
    now,
  );
  const checkBack = checkBackFromRow(ctx.one("SELECT * FROM check_backs WHERE id = ?", id)!);
  ctx.publish("checkback.upsert", { checkBack });
  void ctx.scheduleAlarm();
  ctx.recordTrace(turn.id, `ctool:${message.requestId}:check_back`, "tool", { id, fireAt, reason });
  finishCall("completed", null, { checkBack });
  ctx.replyToolCall(message.requestId, binding, { ok: true, result: { checkBack, fireAtIso: new Date(fireAt).toISOString() } }, message.turnId);
}

const VALID_WAIT_KINDS = new Set<ConditionWaitKind>([
  "url_contains",
  "url_missing",
  "file_exists",
  "file_missing",
  "file_changed",
  "process_gone",
  "bot_idle",
]);

export function executeWaitUntil(
  ctx: CToolHostContext,
  message: Extract<DaemonToCloud, { type: "tool.call" }>,
  binding: CToolBinding,
  claimed: ValidatedCToolContext,
): void {
  const { turn, thread, roomId, turnBotId, args, finishCall } = claimed;
  const action = typeof args.action === "string" ? args.action : "create";
  if (action === "list") {
    const rows = ctx.query(
      "SELECT * FROM condition_waits WHERE thread_id = ? AND status = 'waiting' ORDER BY next_check_at ASC LIMIT 20",
      thread.id,
    );
    const items = rows.map((row) => conditionWaitFromRow(row));
    finishCall("completed", null, { items });
    ctx.replyToolCall(message.requestId, binding, { ok: true, result: { items } }, message.turnId);
    return;
  }
  if (action === "cancel") {
    const id = typeof args.id === "string" ? args.id.trim() : "";
    if (!id) {
      finishCall("failed", "INVALID_ARGS", undefined);
      ctx.rejectToolCall(message, binding, "INVALID_ARGS", "取消条件监听需要提供 id");
      return;
    }
    ctx.sql.exec("UPDATE condition_waits SET status = 'cancelled' WHERE id = ? AND thread_id = ? AND status = 'waiting'", id, thread.id);
    const updated = ctx.one("SELECT * FROM condition_waits WHERE id = ?", id);
    if (updated) ctx.publish("wait.upsert", { wait: conditionWaitFromRow(updated) });
    finishCall("completed", null, { cancelled: id });
    ctx.replyToolCall(message.requestId, binding, { ok: true, result: { cancelled: id } }, message.turnId);
    return;
  }

  const kind = typeof args.kind === "string" ? args.kind as ConditionWaitKind : undefined;
  const prompt = typeof args.prompt === "string" ? args.prompt.trim().slice(0, 2000) : "";
  const target = args.target && typeof args.target === "object" && !Array.isArray(args.target)
    ? args.target as Record<string, unknown>
    : {};
  if (!kind || !VALID_WAIT_KINDS.has(kind) || !prompt) {
    finishCall("failed", "INVALID_ARGS", undefined);
    ctx.rejectToolCall(message, binding, "INVALID_ARGS", "wait_until 需要有效 kind 与唤醒 prompt");
    return;
  }
  if (kind === "url_contains" || kind === "url_missing") {
    const check = validateConditionUrl(target.url);
    if (!check.ok) {
      finishCall("failed", "INVALID_URL", undefined);
      ctx.rejectToolCall(message, binding, "INVALID_URL", check.error);
      return;
    }
    if (typeof target.substring !== "string" || !target.substring.trim()) {
      finishCall("failed", "INVALID_ARGS", undefined);
      ctx.rejectToolCall(message, binding, "INVALID_ARGS", "URL 监听需要提供 target.substring");
      return;
    }
  } else if ((kind === "file_exists" || kind === "file_missing" || kind === "file_changed") && (typeof target.path !== "string" || !target.path.trim())) {
    finishCall("failed", "INVALID_ARGS", undefined);
    ctx.rejectToolCall(message, binding, "INVALID_ARGS", "文件监听需要提供 target.path");
    return;
  } else if (kind === "process_gone" && typeof target.pid !== "number" && (typeof target.processName !== "string" || !target.processName.trim())) {
    finishCall("failed", "INVALID_ARGS", undefined);
    ctx.rejectToolCall(message, binding, "INVALID_ARGS", "进程监听需要提供 target.pid 或 target.processName");
    return;
  }

  const now = Date.now();
  const intervalSec = typeof args.intervalSeconds === "number" && Number.isFinite(args.intervalSeconds)
    ? Math.min(3600, Math.max(15, Math.round(args.intervalSeconds)))
    : 60;
  const timeoutSec = typeof args.timeoutSeconds === "number" && Number.isFinite(args.timeoutSeconds)
    ? Math.min(7 * 86_400, Math.max(60, Math.round(args.timeoutSeconds)))
    : 24 * 3600;
  const intervalMs = intervalSec * 1000;
  const expiresAt = now + timeoutSec * 1000;
  const nextCheckAt = now + intervalMs;
  const id = crypto.randomUUID();
  ctx.sql.exec(
    `INSERT INTO condition_waits(id, thread_id, room_id, bot_id, kind, target_json, interval_ms, expires_at, next_check_at, saw_positive, prompt, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'waiting', ?)`,
    id,
    thread.id,
    roomId ?? null,
    turnBotId || thread.botId,
    kind,
    JSON.stringify({ ...target, ...(thread.cwd && !target.cwd ? { cwd: thread.cwd } : {}) }),
    intervalMs,
    expiresAt,
    nextCheckAt,
    prompt,
    now,
  );
  const wait = conditionWaitFromRow(ctx.one("SELECT * FROM condition_waits WHERE id = ?", id)!);
  ctx.publish("wait.upsert", { wait });
  void ctx.scheduleAlarm();
  ctx.recordTrace(turn.id, `ctool:${message.requestId}:wait_until`, "tool", { id, kind, intervalMs });
  finishCall("completed", null, { wait });
  ctx.replyToolCall(message.requestId, binding, { ok: true, result: { wait } }, message.turnId);
}

export function executeScheduleRoutine(
  ctx: CToolHostContext,
  message: Extract<DaemonToCloud, { type: "tool.call" }>,
  binding: CToolBinding,
  claimed: ValidatedCToolContext,
): void {
  const { turn, args, finishCall } = claimed;
  const action = typeof args.action === "string" ? args.action : "list";
  if (action === "list") {
    const items = ctx.query("SELECT id, name, cron, timezone, enabled, status, next_run_at, notify_mode FROM routines ORDER BY name LIMIT 30");
    finishCall("completed", null, { items });
    ctx.replyToolCall(message.requestId, binding, { ok: true, result: { items } }, message.turnId);
    return;
  }
  if (action === "pause" || action === "resume" || action === "delete") {
    const id = typeof args.id === "string" ? args.id.trim() : "";
    const row = id ? ctx.one("SELECT * FROM routines WHERE id = ?", id) : undefined;
    if (!row) {
      finishCall("failed", "ROUTINE_NOT_FOUND", undefined);
      ctx.rejectToolCall(message, binding, "ROUTINE_NOT_FOUND", "定时任务不存在");
      return;
    }
    if (action === "delete") {
      ctx.sql.exec("DELETE FROM routine_runs WHERE routine_id = ?", id);
      ctx.sql.exec("DELETE FROM routines WHERE id = ?", id);
      ctx.publish("routine.deleted", { routineId: id });
      void ctx.scheduleAlarm();
      finishCall("completed", null, { deleted: id });
      ctx.replyToolCall(message.requestId, binding, { ok: true, result: { deleted: id } }, message.turnId);
      return;
    }
    const enable = action === "resume";
    const nextRun = enable && row.schedule_mode !== "once"
      ? nextFlexibleRunAt(asString(row.cron), asString(row.timezone, "Asia/Shanghai"), Date.now())
      : (row.next_run_at ?? 0);
    ctx.sql.exec("UPDATE routines SET enabled = ?, next_run_at = ? WHERE id = ?", enable ? 1 : 0, nextRun, id);
    void ctx.scheduleAlarm();
    finishCall("completed", null, { id, enabled: enable, nextRunAt: nextRun });
    ctx.replyToolCall(message.requestId, binding, { ok: true, result: { id, enabled: enable, nextRunAt: nextRun } }, message.turnId);
    return;
  }

  // create
  const name = typeof args.name === "string" ? args.name.trim().slice(0, 100) : "";
  const prompt = typeof args.prompt === "string" ? args.prompt.trim().slice(0, 4000) : "";
  const cron = typeof args.cron === "string" ? args.cron.trim() : "0 9 * * *";
  const timezone = typeof args.timezone === "string" && isSupportedTimezone(args.timezone) ? args.timezone : "Asia/Shanghai";
  const notifyMode = args.notifyMode === "always" || args.notifyMode === "on_attention" || args.notifyMode === "never" ? args.notifyMode : "on_change";
  if (!name || !prompt) {
    finishCall("failed", "INVALID_ARGS", undefined);
    ctx.rejectToolCall(message, binding, "INVALID_ARGS", "创建定时任务需要 name 与 prompt");
    return;
  }
  let nextRunAt = 0;
  try {
    nextRunAt = nextFlexibleRunAt(cron, timezone, Date.now());
  } catch (err) {
    finishCall("failed", "INVALID_CRON", undefined);
    ctx.rejectToolCall(message, binding, "INVALID_CRON", err instanceof Error ? err.message : String(err));
    return;
  }
  const id = crypto.randomUUID();
  const model = ctx.engine().defaultModel;
  ctx.sql.exec(
    `INSERT INTO routines(id, name, source_url, prompt, cron, timezone, model, enabled, next_run_at, status, schedule_mode, trigger_type, notify_mode, boost_mode)
     VALUES (?, ?, '', ?, ?, ?, ?, 1, ?, 'waiting', 'cron', 'schedule', ?, 1)`,
    id,
    name,
    prompt,
    cron,
    timezone,
    model,
    nextRunAt,
    notifyMode,
  );
  void ctx.scheduleAlarm();
  ctx.recordTrace(turn.id, `ctool:${message.requestId}:schedule_routine`, "tool", { id, name, cron, nextRunAt });
  finishCall("completed", null, { routineId: id, name, cron, nextRunAt });
  ctx.replyToolCall(message.requestId, binding, {
    ok: true,
    result: { routineId: id, name, cron, timezone, nextRunAt, nextRunIso: new Date(nextRunAt).toISOString(), undoHint: `可调用 schedule_routine(action="delete", id="${id}") 撤销` },
  }, message.turnId);
}

export function executeTodoUpdate(
  ctx: CToolHostContext,
  message: Extract<DaemonToCloud, { type: "tool.call" }>,
  binding: CToolBinding,
  claimed: ValidatedCToolContext,
): void {
  const { thread, args, finishCall } = claimed;
  const items: ThreadTodoItem[] = parseTodoItems(JSON.stringify(args.items ?? []));
  const now = Date.now();
  ctx.sql.exec(
    `INSERT INTO thread_todos(id, thread_id, items_json, auto_continue_count, updated_at)
     VALUES (?, ?, ?, 0, ?)
     ON CONFLICT(id) DO UPDATE SET items_json = excluded.items_json, auto_continue_count = 0, updated_at = excluded.updated_at`,
    thread.id,
    thread.id,
    JSON.stringify(items),
    now,
  );
  ctx.publish("todo.upsert", { threadId: thread.id, items, autoContinueCount: 0 });
  finishCall("completed", null, { count: items.length, items });
  ctx.replyToolCall(message.requestId, binding, { ok: true, result: { count: items.length, items } }, message.turnId);
}
