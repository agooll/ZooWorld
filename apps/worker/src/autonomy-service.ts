import type {
  CheckBackInfo,
  CloudToDaemon,
  ConditionWaitInfo,
  ConditionWaitKind,
  DaemonStatus,
  ServerEvent,
  ThreadInfo,
  ThreadTodoItem,
  TurnInfo,
} from "../../../packages/protocol/src/index.ts";
import { asNumber, asString, type Row } from "./do-utils.ts";
import { awaitAutonomyWait, type AutonomyWaits, type WaitProbeResult } from "./autonomy-waits.ts";
import { readThreadBoostGuard } from "./boost-guard.ts";
import type { StartTurnOptions } from "./turn-types.ts";

export interface AutonomyHost {
  sql: SqlStorage;
  query<T extends Row>(text: string, ...values: unknown[]): T[];
  one<T extends Row>(text: string, ...values: unknown[]): T | undefined;
  publish(kind: ServerEvent["kind"], payload: Record<string, unknown>, persist?: boolean): void;
  thread(id: string): ThreadInfo | undefined;
  hasQueuedTurns(threadId: string): boolean;
  daemonStatus(): DaemonStatus;
  primaryDaemonId(): string | undefined;
  sendToDaemon(message: CloudToDaemon, target?: number | { daemonId?: string; connectionEpoch?: number }): boolean;
  startTurn(threadId: string, text: string, options?: StartTurnOptions): Response;
  scheduleAlarm(): Promise<void>;
  autonomyWaits: AutonomyWaits;
  cancelTurn?: (threadId: string, reason?: string) => void;
  finishTurn?: (
    turnId: string,
    status: "cancelled",
    error?: string,
    sessionId?: string,
    options?: { failureClass?: "none" },
    dispatchNext?: boolean,
  ) => void;
  dispatchNextQueuedTurn?: (threadId: string) => void;
}

export function checkBackFromRow(row: Row): CheckBackInfo {
  const kind = asString(row.kind) === "limit_reset" ? "limit_reset" : "check_back";
  const rawStatus = asString(row.status, "pending");
  const status = (rawStatus === "firing" || rawStatus === "fired" || rawStatus === "failed" || rawStatus === "cancelled")
    ? rawStatus
    : "pending";
  return {
    id: asString(row.id),
    threadId: asString(row.thread_id),
    ...(row.room_id ? { roomId: asString(row.room_id) } : {}),
    botId: asString(row.bot_id),
    fireAt: asNumber(row.fire_at),
    reason: asString(row.reason),
    prompt: asString(row.prompt),
    kind,
    status,
    attempts: asNumber(row.attempts, 0),
    maxAttempts: asNumber(row.max_attempts, 60),
    createdAt: asNumber(row.created_at),
    ...(row.fired_at ? { firedAt: asNumber(row.fired_at) } : {}),
    ...(row.error ? { error: asString(row.error) } : {}),
  };
}

export function conditionWaitFromRow(row: Row): ConditionWaitInfo {
  let target: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(asString(row.target_json, "{}")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) target = parsed as Record<string, unknown>;
  } catch {
    target = {};
  }
  const rawStatus = asString(row.status, "waiting");
  const status = (rawStatus === "triggered" || rawStatus === "expired" || rawStatus === "cancelled" || rawStatus === "failed")
    ? rawStatus
    : "waiting";
  return {
    id: asString(row.id),
    threadId: asString(row.thread_id),
    ...(row.room_id ? { roomId: asString(row.room_id) } : {}),
    botId: asString(row.bot_id),
    kind: asString(row.kind, "url_contains") as ConditionWaitKind,
    target,
    intervalMs: asNumber(row.interval_ms, 60_000),
    expiresAt: asNumber(row.expires_at),
    nextCheckAt: asNumber(row.next_check_at),
    sawPositive: asNumber(row.saw_positive, 0) === 1,
    prompt: asString(row.prompt),
    status,
    createdAt: asNumber(row.created_at),
    ...(row.triggered_at ? { triggeredAt: asNumber(row.triggered_at) } : {}),
    ...(row.last_checked_at ? { lastCheckedAt: asNumber(row.last_checked_at) } : {}),
    ...(row.last_error ? { lastError: asString(row.last_error) } : {}),
  };
}

export function parseTodoItems(raw: unknown): ThreadTodoItem[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return [];
    return arr.flatMap((entry, index): ThreadTodoItem[] => {
      if (!entry || typeof entry !== "object") return [];
      const r = entry as Record<string, unknown>;
      const text = typeof r.text === "string" ? r.text.trim().slice(0, 300) : "";
      if (!text) return [];
      const st = r.status === "in_progress" || r.status === "done" || r.status === "blocked" ? r.status : "pending";
      const id = typeof r.id === "string" && r.id.trim() ? r.id.trim().slice(0, 64) : `todo-${index + 1}`;
      return [{ id, text, status: st }];
    }).slice(0, 30);
  } catch {
    return [];
  }
}

export function readThreadTodos(
  one: (query: string, ...bindings: unknown[]) => Row | undefined,
  threadId: string,
): { items: ThreadTodoItem[]; autoContinueCount: number; updatedAt: number } {
  const row = one("SELECT items_json, auto_continue_count, updated_at FROM thread_todos WHERE thread_id = ?", threadId);
  if (!row) return { items: [], autoContinueCount: 0, updatedAt: 0 };
  return {
    items: parseTodoItems(row.items_json),
    autoContinueCount: asNumber(row.auto_continue_count, 0),
    updatedAt: asNumber(row.updated_at, 0),
  };
}

export function validateConditionUrl(rawUrl: unknown): { ok: true; url: string } | { ok: false; error: string } {
  if (typeof rawUrl !== "string" || !rawUrl.trim() || rawUrl.length > 2048) {
    return { ok: false, error: "URL 不能为空且不超过 2048 字符" };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: "URL 格式无效" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "仅支持 http:// 或 https:// 协议" };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "169.254.169.254" || host.startsWith("169.254.") || host === "metadata.google.internal") {
    return { ok: false, error: "禁止访问云元数据等受限地址" };
  }
  return { ok: true, url: parsed.toString() };
}

export function earliestAutonomyAlarmAt(one: AutonomyHost["one"]): number | undefined {
  const nextCheckBack = one<Row>("SELECT MIN(fire_at) AS time FROM check_backs WHERE status = 'pending'");
  const nextWait = one<Row>("SELECT MIN(next_check_at) AS time FROM condition_waits WHERE status = 'waiting'");
  const times = [nextCheckBack?.time, nextWait?.time].map((v) => asNumber(v)).filter((v) => v > 0);
  return times.length > 0 ? Math.min(...times) : undefined;
}

/** At-most-once CAS 触发到期的预约回查；忙碌/离线时最多每 15s 重试 60 次。 */
export async function processDueCheckBacks(host: AutonomyHost, now = Date.now()): Promise<number> {
  // 冷启动或卡死保护：firing 超过 120 秒未确认，一律收敛为 failed，避免双发副作用
  for (const stale of host.query<Row>("SELECT * FROM check_backs WHERE status = 'firing' AND starting_at IS NOT NULL AND starting_at < ?", now - 120_000)) {
    const id = asString(stale.id);
    host.sql.exec("UPDATE check_backs SET status = 'failed', error = ? WHERE id = ? AND status = 'firing'", "回查触发超时未确认，已停止重试（防重复触发）", id);
    const updated = host.one<Row>("SELECT * FROM check_backs WHERE id = ?", id);
    if (updated) host.publish("checkback.upsert", { checkBack: checkBackFromRow(updated) });
  }

  const due = host.query<Row>(
    "SELECT * FROM check_backs WHERE status = 'pending' AND fire_at <= ? ORDER BY fire_at ASC LIMIT 10",
    now,
  );
  let fired = 0;
  for (const row of due) {
    const id = asString(row.id);
    const claim = host.sql.exec(
      "UPDATE check_backs SET status = 'firing', starting_at = ? WHERE id = ? AND status = 'pending'",
      now,
      id,
    );
    if (claim.rowsWritten === 0) continue;

    const threadId = asString(row.thread_id);
    const thread = host.thread(threadId);
    if (!thread) {
      host.sql.exec("UPDATE check_backs SET status = 'cancelled', starting_at = NULL, error = ? WHERE id = ?", "关联会话已删除", id);
      continue;
    }

    const busy = Boolean(thread.activeTurnId) || host.hasQueuedTurns(threadId) || !host.daemonStatus().online;
    if (busy) {
      const nextAttempts = asNumber(row.attempts, 0) + 1;
      const maxAttempts = asNumber(row.max_attempts, 60);
      if (nextAttempts >= maxAttempts) {
        host.sql.exec(
          "UPDATE check_backs SET status = 'failed', starting_at = NULL, attempts = ?, error = ? WHERE id = ?",
          nextAttempts,
          "目标会话长期忙碌或执行端离线，预约回查已放弃",
          id,
        );
      } else {
        host.sql.exec(
          "UPDATE check_backs SET status = 'pending', starting_at = NULL, fire_at = ?, attempts = ? WHERE id = ?",
          now + 15_000,
          nextAttempts,
          id,
        );
      }
      const updated = host.one<Row>("SELECT * FROM check_backs WHERE id = ?", id);
      if (updated) host.publish("checkback.upsert", { checkBack: checkBackFromRow(updated) });
      continue;
    }

    const promptText = [
      row.kind === "limit_reset" ? "[限流冷却恢复 · 自动继续执行]" : "[预约回查触发 · 到时自动续推]",
      `原因：${asString(row.reason)}`,
      asString(row.prompt),
    ].join("\n");
    const response = host.startTurn(threadId, promptText, {
      isRoutine: true,
      boostMode: Boolean(thread.boostMode),
      ...(row.bot_id && thread.kind === "room" ? { targetBotId: asString(row.bot_id) } : {}),
    });
    if (response.ok) {
      fired += 1;
      host.sql.exec("UPDATE check_backs SET status = 'fired', fired_at = ?, starting_at = NULL, error = NULL WHERE id = ?", now, id);
    } else {
      const nextAttempts = asNumber(row.attempts, 0) + 1;
      const maxAttempts = asNumber(row.max_attempts, 60);
      host.sql.exec(
        "UPDATE check_backs SET status = ?, starting_at = NULL, fire_at = ?, attempts = ?, error = ? WHERE id = ?",
        nextAttempts >= maxAttempts ? "failed" : "pending",
        now + 15_000,
        nextAttempts,
        "启动回查轮次失败",
        id,
      );
    }
    const updated = host.one<Row>("SELECT * FROM check_backs WHERE id = ?", id);
    if (updated) host.publish("checkback.upsert", { checkBack: checkBackFromRow(updated) });
  }
  return fired;
}

async function evaluateConditionOnce(
  host: AutonomyHost,
  row: Row,
): Promise<{ ok: boolean; matched: boolean; positive?: boolean; nextBaseline?: string; detail?: string; error?: string }> {
  const kind = asString(row.kind) as ConditionWaitKind;
  const info = conditionWaitFromRow(row);
  if (kind === "url_contains" || kind === "url_missing") {
    const urlCheck = validateConditionUrl(info.target.url);
    if (!urlCheck.ok) return { ok: false, matched: false, error: urlCheck.error };
    const needle = typeof info.target.substring === "string" ? info.target.substring : "";
    if (!needle) return { ok: false, matched: false, error: "缺少要匹配的目标文本 substring" };
    try {
      const res = await fetch(urlCheck.url, { signal: AbortSignal.timeout(8_000) });
      const text = (await res.text()).slice(0, 200_000);
      const contains = text.includes(needle);
      if (kind === "url_contains") {
        return { ok: true, matched: contains, positive: contains, detail: contains ? `页面已包含「${needle}」` : undefined };
      }
      const matched = info.sawPositive && !contains;
      return {
        ok: true,
        matched,
        positive: contains,
        detail: matched ? `目标「${needle}」此前存在且现已消失` : undefined,
      };
    } catch (err) {
      return { ok: false, matched: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
  if (kind === "bot_idle") {
    const targetBotId = typeof info.target.botId === "string" ? info.target.botId : asString(row.bot_id);
    const active = host.one<Row>(
      "SELECT id FROM turns WHERE bot_id = ? AND status IN ('queued','running','waiting_approval','cancelling') LIMIT 1",
      targetBotId,
    );
    const matched = !active;
    return { ok: true, matched, positive: matched, detail: matched ? `机器人 ${targetBotId} 当前已空闲` : undefined };
  }
  if (kind === "file_exists" || kind === "file_missing" || kind === "file_changed" || kind === "process_gone") {
    if (!host.daemonStatus().online) {
      return { ok: false, matched: false, error: "本地执行端离线，等待上线检测" };
    }
    const requestId = crypto.randomUUID();
    const res: WaitProbeResult = await awaitAutonomyWait(
      host.autonomyWaits.waitProbe,
      requestId,
      10_000,
      () => ({ ok: false, matched: false, error: "条件探针超时" }),
      () => host.sendToDaemon({
        type: "wait.probe.request",
        requestId,
        kind,
        ...(typeof info.target.cwd === "string" ? { cwd: info.target.cwd } : {}),
        ...(typeof info.target.path === "string" ? { path: info.target.path } : {}),
        ...(typeof info.target.pid === "number" ? { pid: info.target.pid } : {}),
        ...(typeof info.target.processName === "string" ? { processName: info.target.processName } : {}),
        ...(row.baseline_json ? { baseline: asString(row.baseline_json) } : {}),
      }),
    );
    return {
      ok: res.ok,
      matched: res.matched,
      positive: res.positive,
      nextBaseline: res.baseline,
      detail: res.detail,
      error: res.error,
    };
  }
  return { ok: false, matched: false, error: `未知监听类型：${kind}` };
}

/** 零 Token 条件轮询：条件满足或超时到期时才唤醒对应会话。 */
export async function processDueConditionWaits(host: AutonomyHost, now = Date.now()): Promise<number> {
  const rows = host.query<Row>(
    "SELECT * FROM condition_waits WHERE status = 'waiting' AND next_check_at <= ? ORDER BY next_check_at ASC LIMIT 10",
    now,
  );
  let triggered = 0;
  for (const row of rows) {
    const id = asString(row.id);
    const threadId = asString(row.thread_id);
    const thread = host.thread(threadId);
    if (!thread) {
      host.sql.exec("UPDATE condition_waits SET status = 'cancelled', last_error = ? WHERE id = ?", "关联会话已删除", id);
      continue;
    }
    const expiresAt = asNumber(row.expires_at);
    if (now >= expiresAt) {
      host.sql.exec("UPDATE condition_waits SET status = 'expired', last_checked_at = ? WHERE id = ?", now, id);
      const updated = host.one<Row>("SELECT * FROM condition_waits WHERE id = ?", id);
      if (updated) host.publish("wait.upsert", { wait: conditionWaitFromRow(updated) });
      host.publish("attention.notify", {
        threadId,
        title: "条件监听已过期",
        body: `等待条件（${asString(row.kind)}）在截止时间前未满足：${asString(row.prompt).slice(0, 120)}`,
        level: "attention",
      });
      continue;
    }

    const res = await evaluateConditionOnce(host, row);
    if(host.one<Row>("SELECT status FROM condition_waits WHERE id=?",id)?.status!=="waiting"||!host.thread(threadId))continue;
    const nextSawPositive = asNumber(row.saw_positive, 0) === 1 || res.positive === true ? 1 : 0;
    if (res.matched) {
      if (thread.activeTurnId || host.hasQueuedTurns(threadId) || !host.daemonStatus().online) {
        // 条件已满足但会话忙碌，短暂延后 15s 再触发
        host.sql.exec(
          "UPDATE condition_waits SET next_check_at = ?, last_checked_at = ?, saw_positive = ?, baseline_json = COALESCE(?, baseline_json) WHERE id = ?",
          now + 15_000,
          now,
          nextSawPositive,
          res.nextBaseline ?? null,
          id,
        );
        continue;
      }
      const promptText = [
        "[条件监听已满足 · 自动唤醒执行]",
        `条件类型：${asString(row.kind)}${res.detail ? `（${res.detail}）` : ""}`,
        asString(row.prompt),
      ].join("\n");
      const startRes = host.startTurn(threadId, promptText, {
        isRoutine: true,
        boostMode: Boolean(thread.boostMode),
        ...(row.bot_id && thread.kind === "room" ? { targetBotId: asString(row.bot_id) } : {}),
      });
      if (startRes.ok) {
        triggered += 1;
        host.sql.exec(
          "UPDATE condition_waits SET status = 'triggered', triggered_at = ?, last_checked_at = ?, saw_positive = ?, baseline_json = COALESCE(?, baseline_json), last_error = NULL WHERE id = ?",
          now,
          now,
          nextSawPositive,
          res.nextBaseline ?? null,
          id,
        );
      }
    } else {
      const interval = Math.max(15_000, asNumber(row.interval_ms, 60_000));
      host.sql.exec(
        "UPDATE condition_waits SET next_check_at = ?, last_checked_at = ?, saw_positive = ?, baseline_json = COALESCE(?, baseline_json), last_error = ? WHERE id = ?",
        Math.min(expiresAt, now + interval),
        now,
        nextSawPositive,
        res.nextBaseline ?? null,
        res.error ?? null,
        id,
      );
    }
    const updated = host.one<Row>("SELECT * FROM condition_waits WHERE id = ?", id);
    if (updated) host.publish("wait.upsert", { wait: conditionWaitFromRow(updated) });
  }
  return triggered;
}

const RATE_LIMIT_RE = /(429|rate[_\s-]?limit|too many requests|quota|usage[_\s-]?limit|cooldown|try again in)/i;

export function parseResetDelayMs(errorText: string): number {
  const m = errorText.match(/(\d+)\s*(hours?|hrs?|h|小时|minutes?|mins?|m|分钟|seconds?|secs?|s|秒)/i);
  if (m) {
    const val = Number(m[1]);
    const unit = (m[2] ?? "").toLowerCase();
    let ms = val * 1000;
    if (unit.startsWith("m") || unit === "分钟") ms = val * 60_000;
    else if (unit.startsWith("h") || unit === "小时") ms = val * 3600_000;
    return Math.min(6 * 3600_000, Math.max(60_000, ms));
  }
  return 15 * 60_000;
}

export function scheduleLimitResetCheckBack(
  host: AutonomyHost,
  thread: ThreadInfo,
  turn: TurnInfo,
  errorText: string,
  now = Date.now(),
): CheckBackInfo | null {
  if (!RATE_LIMIT_RE.test(errorText)) return null;
  if (!thread.boostMode && !thread.title.startsWith("定时 ·") && !thread.title.startsWith("监听 ·")) return null;
  const existing = host.one<Row>(
    "SELECT id FROM check_backs WHERE thread_id = ? AND kind = 'limit_reset' AND status = 'pending' LIMIT 1",
    thread.id,
  );
  if (existing) return null;
  const delayMs = parseResetDelayMs(errorText);
  const fireAt = now + delayMs;
  const id = crypto.randomUUID();
  const reason = `模型触发限流冷却（${Math.round(delayMs / 60_000)} 分钟后自动恢复重试）`;
  const prompt = "此前因接口限流暂停，现在已过冷却期，请从断点继续完成之前未竟的任务。";
  host.sql.exec(
    `INSERT INTO check_backs(id, thread_id, room_id, bot_id, fire_at, reason, prompt, kind, status, attempts, max_attempts, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'limit_reset', 'pending', 0, 60, ?)`,
    id,
    thread.id,
    thread.roomId ?? null,
    turn.botId ?? thread.botId,
    fireAt,
    reason,
    prompt,
    now,
  );
  const item = checkBackFromRow(host.one<Row>("SELECT * FROM check_backs WHERE id = ?", id)!);
  host.publish("checkback.upsert", { checkBack: item });
  host.publish("attention.notify", {
    threadId: thread.id,
    title: "限流冷却中 · 已自动预约续推",
    body: `${reason}，无需手动重试`,
    level: "info",
  });
  void host.scheduleAlarm();
  return item;
}

const PROMISE_WITHOUT_ACTION_RE = /(我现在开始|接下来我将|稍后我去|正在为你查询|让我先去|马上帮你查|下面我来帮你|现在就开始检查)/;

export function maybeAutoContinueThread(
  host: AutonomyHost,
  thread: ThreadInfo,
  turn: TurnInfo,
  assistantText: string,
  toolEvents: number,
  options: { wasQueued?: boolean; hadPendingQuestion?: boolean } = {},
): boolean {
  if (turn.goalId || options.wasQueued || options.hadPendingQuestion || thread.kind === "lane") return false;
  if (thread.activeTurnId || host.hasQueuedTurns(thread.id)) return false;
  const guard = readThreadBoostGuard(host.one, thread.id);
  if (guard.pausedReason) return false;

  const todoState = readThreadTodos(host.one, thread.id);
  const pendingItems = todoState.items.filter((item) => item.status === "pending" || item.status === "in_progress");
  if (pendingItems.length > 0) {
    const cap = thread.boostMode ? 500 : 8;
    if (todoState.autoContinueCount >= cap) return false;
    const nextCount = todoState.autoContinueCount + 1;
    host.sql.exec("UPDATE thread_todos SET auto_continue_count = ?, updated_at = ? WHERE thread_id = ?", nextCount, Date.now(), thread.id);
    const listText = pendingItems.slice(0, 8).map((item, idx) => `${idx + 1}. [${item.status}] ${item.text}`).join("\n");
    const res = host.startTurn(
      thread.id,
      `[自动继续推进清单 · 第 ${nextCount} 步]\n仍有未完成的步骤：\n${listText}\n\n请直接调用工具完成下一步并更新 todo_update（完成项标为 done）；全部完成后请直接给出最终汇总。`,
      {
        isRoutine: true,
        boostMode: Boolean(thread.boostMode),
        ...(turn.botId && thread.kind === "room" ? { targetBotId: turn.botId } : {}),
      },
    );
    return res.ok;
  }

  // Boost 模式防“空口承诺不调工具”：仅在上一轮 Prompt 本身不是系统提醒、且未调工具且正文较短有空口承诺词时补发一次提醒
  const turnRow = host.one<Row>("SELECT is_routine FROM turns WHERE id = ?", turn.id);
  if (
    thread.boostMode
    && toolEvents === 0
    && asNumber(turnRow?.is_routine, 0) === 0
    && assistantText.trim().length > 0
    && assistantText.trim().length < 360
    && PROMISE_WITHOUT_ACTION_RE.test(assistantText)
    && !/[？?]$/.test(assistantText.trim())
  ) {
    const res = host.startTurn(
      thread.id,
      "[无人值守推进提醒] 你刚才表示要“开始/去查询/去检查”，但本轮未实际调用任何工具或预约 check_back。请现在直接调用工具执行，或调用 check_back/wait_until 安排后台跟踪。",
      {
        isRoutine: true,
        boostMode: true,
        ...(turn.botId && thread.kind === "room" ? { targetBotId: turn.botId } : {}),
      },
    );
    return res.ok;
  }

  return false;
}

export function prioritizeUserInThread(
  host: Pick<AutonomyHost, "sql" | "query" | "one" | "publish" | "thread" | "primaryDaemonId" | "sendToDaemon" | "finishTurn" | "cancelTurn" | "dispatchNextQueuedTurn">,
  threadId: string,
  reason = "用户优先插队，已暂停当前后台任务",
): { ok: boolean; error?: string; preempted?: boolean; cancelledTurnId?: string; promotedTurnId?: string } {
  const thread = host.thread(threadId);
  if (!thread) return { ok: false, error: "会话不存在" };

  const now = Date.now();
  // 1) 将最早一条用户排队消息置顶，确保不会被后台自动续推覆盖顺序
  const queuedUser = host.one<Row>(
    `SELECT id FROM turns
     WHERE thread_id = ? AND status = 'queued' AND COALESCE(is_routine, 0) = 0 AND goal_id IS NULL
     ORDER BY COALESCE(queue_order, 0) ASC, created_at ASC, id ASC LIMIT 1`,
    threadId,
  );
  const promotedTurnId = queuedUser ? asString(queuedUser.id) : undefined;
  if (promotedTurnId) {
    host.sql.exec("UPDATE turns SET queue_order = -1000 WHERE id = ?", promotedTurnId);
  }

  // 2) 仅中断当前运行中的后台/等待轮次，保留已排队的用户消息
  const activeRow = host.one<Row>(
    `SELECT id, daemon_id, daemon_generation, connection_epoch FROM turns
     WHERE thread_id = ? AND status IN ('running', 'waiting_approval', 'waiting_daemon')
     ORDER BY created_at DESC LIMIT 1`,
    threadId,
  );
  let cancelledTurnId: string | undefined;
  if (activeRow) {
    cancelledTurnId = asString(activeRow.id);
    const targetDaemonId = activeRow.daemon_id ? asString(activeRow.daemon_id) : host.primaryDaemonId();
    const targetEpoch = typeof activeRow.connection_epoch === "number"
      ? activeRow.connection_epoch
      : (typeof activeRow.daemon_generation === "number" ? activeRow.daemon_generation : undefined);
    if (targetDaemonId) {
      host.sendToDaemon(
        { type: "turn.cancel", turnId: cancelledTurnId },
        { daemonId: targetDaemonId, ...(targetEpoch === undefined ? {} : { connectionEpoch: targetEpoch }) },
      );
    }
    if (host.finishTurn) {
      host.finishTurn(cancelledTurnId, "cancelled", reason, undefined, { failureClass: "none" }, false);
    } else if (host.cancelTurn) {
      host.cancelTurn(threadId, reason);
    } else {
      host.sql.exec("UPDATE turns SET status = 'cancelled', error = ?, ended_at = ? WHERE id = ?", reason, now, cancelledTurnId);
      host.sql.exec("UPDATE threads SET active_turn_id = NULL, updated_at = ? WHERE id = ? AND active_turn_id = ?", now, threadId, cancelledTurnId);
    }
  }

  // 如果存在排队中的用户消息，立即尝试派发
  host.dispatchNextQueuedTurn?.(threadId);
  const updated = host.thread(threadId);
  if (updated) host.publish("thread.upsert", { thread: updated });

  return {
    ok: true,
    preempted: Boolean(cancelledTurnId),
    ...(cancelledTurnId ? { cancelledTurnId } : {}),
    ...(promotedTurnId ? { promotedTurnId } : {}),
  };
}

export function preemptStuckBackgroundTurnsForUser(
  host: Pick<AutonomyHost, "sql" | "query" | "one" | "publish" | "thread" | "primaryDaemonId" | "sendToDaemon" | "finishTurn" | "cancelTurn" | "dispatchNextQueuedTurn">,
  now = Date.now(),
): number {
  const cutoff = now - 60_000;
  // 查找：用户消息已排队超过 60 秒，且当前正在占用会话的是后台/定时/自动续推轮次
  const stuckRows = host.query<Row>(
    `SELECT DISTINCT uq.thread_id AS thread_id
     FROM turns uq
     JOIN turns bg ON bg.thread_id = uq.thread_id
     WHERE uq.status = 'queued'
       AND COALESCE(uq.is_routine, 0) = 0
       AND uq.goal_id IS NULL
       AND uq.created_at <= ?
       AND bg.status IN ('running', 'waiting_daemon')
       AND COALESCE(bg.is_routine, 0) = 1
     LIMIT 10`,
    cutoff,
  );
  let count = 0;
  for (const row of stuckRows) {
    const threadId = asString(row.thread_id);
    const res = prioritizeUserInThread(
      host,
      threadId,
      "用户消息已等待超过 60 秒，已自动暂停后台任务并优先响应用户（长等待请改用 check_back 或 wait_until）",
    );
    if (res.preempted) {
      count += 1;
      host.publish("attention.notify", {
        threadId,
        title: "已优先切回你的对话",
        body: "检测到后台任务阻塞超过 60 秒，已自动暂停并将你的消息置顶执行。",
        level: "info",
      });
    }
  }
  return count;
}

/** Removing a member or bot revokes its pending future wakeups. */
export function cancelBotWakeups(host:Pick<AutonomyHost,"sql"|"query"|"one"|"publish">,botId:string,roomId?:string):void{
  const scope=roomId?" AND room_id=?":"";
  const args=roomId?[botId,roomId]:[botId];
  for(const row of host.query<Row>("SELECT id FROM check_backs WHERE bot_id=? AND status IN ('pending','firing')"+scope,...args)){
    const id=asString(row.id);
    host.sql.exec("UPDATE check_backs SET status='cancelled',starting_at=NULL,error='机器人已移除' WHERE id=?",id);
    const current=host.one<Row>("SELECT * FROM check_backs WHERE id=?",id);
    if(current)host.publish("checkback.upsert",{checkBack:checkBackFromRow(current)});
  }
  for(const row of host.query<Row>("SELECT id FROM condition_waits WHERE bot_id=? AND status='waiting'"+scope,...args)){
    const id=asString(row.id);
    host.sql.exec("UPDATE condition_waits SET status='cancelled',last_error='机器人已移除' WHERE id=?",id);
    const current=host.one<Row>("SELECT * FROM condition_waits WHERE id=?",id);
    if(current)host.publish("wait.upsert",{wait:conditionWaitFromRow(current)});
  }
}
