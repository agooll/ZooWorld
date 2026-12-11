import type { DaemonToCloud } from "../../../packages/protocol/src/index.ts";
import { pickNextBackupModel } from "./backup-failover.ts";
import { asNumber, asString, type Row } from "./do-utils.ts";
import { recordTrace, turnById } from "./turn-queries.ts";
import type { TurnHost } from "./turn-types.ts";

const LEASE_OR_SLOT_CONFLICT_RE = /(?:工作区租约冲突|范围重叠|执行槽.*(?:正忙|正在清理旧进程)|拒绝并发复用同一槽|正在清理旧进程，拒绝并发复用)/;
const RETAINED_LEASE_RE = /(?:需重启\s*daemon|退出未确认|已保留|retained|abnormal exit)/i;
const TRANSIENT_PROVIDER_RE =
  /(?:429|502|503|504|rate[\s_-]*limit|too many requests|quota|overloaded|service unavailable|bad gateway|gateway timeout|timed?\s*out|econnreset|econnrefused|etimedout|socket hang up|fetch failed|network error|upstream|temporarily unavailable|限流|超时|服务不可用|网关错误)/i;
const NON_RETRYABLE_RE =
  /(?:cancelled|canceled|CONTEXT_REQUIRED_OVER_BUDGET|HUMAN_TAKEOVER_CANCELLED|approval|denied|已取消|已拒绝|人工接管|拒绝派发|不再具备|余额不足|insufficient_quota|unauthorized|invalid_api_key)/i;

const CONFLICT_RETRY_DELAYS_MS = [4_000, 7_000, 12_000, 18_000, 25_000, 30_000];
const TRANSIENT_RETRY_DELAYS_MS = [4_000, 10_000];

export function isRetriableLeaseOrSlotConflict(error?: string): boolean {
  const err = (error ?? "").trim();
  if (!err || RETAINED_LEASE_RE.test(err)) return false;
  return LEASE_OR_SLOT_CONFLICT_RE.test(err);
}

export function isRetriableTransientProviderError(error?: string, failureClass?: string): boolean {
  const err = (error ?? "").trim();
  if (!err || isRetriableLeaseOrSlotConflict(err)) return false;
  if (NON_RETRYABLE_RE.test(err)) return false;
  if (failureClass === "unknown") return false;
  return TRANSIENT_PROVIDER_RE.test(err);
}

function hasZeroSideEffects(
  host: Pick<TurnHost, "one">,
  turnId: string,
  message: Pick<Extract<DaemonToCloud, { type: "turn.end" }>, "producedOutput" | "toolEvents">,
): boolean {
  if (message.producedOutput === true || (message.toolEvents ?? 0) > 0) return false;
  const approvals = asNumber(host.one<Row>("SELECT COUNT(*) AS cnt FROM approvals WHERE turn_id = ?", turnId)?.cnt, 0);
  if (approvals > 0) return false;
  const nonEmptyReply = host.one<Row>(
    "SELECT id FROM messages WHERE turn_id = ? AND role = 'assistant' AND TRIM(COALESCE(text, '')) != '' LIMIT 1",
    turnId,
  );
  return !nonEmptyReply;
}

/**
 * 面向“工作区租约冲突 / 执行槽忙碌 / 无备选模型的瞬态上游抖动”的无感自动重试：
 * 在写入 failed 终态前把零副作用轮次退回 queued 并设 retry_after，由闹钟或同工作区写者结束事件唤醒重跑。
 */
export function tryDeferTurnForAutoRetry(
  host: TurnHost,
  row: Row,
  message: Extract<DaemonToCloud, { type: "turn.end" }>,
  now = Date.now(),
): boolean {
  if (message.status !== "failed" || row.goal_id) return false;
  const turnId = asString(row.id);
  const threadId = asString(row.thread_id);
  if (!hasZeroSideEffects(host, turnId, message)) return false;

  const isConflict = isRetriableLeaseOrSlotConflict(message.error);
  const isTransient = !isConflict && isRetriableTransientProviderError(message.error, message.failureClass);
  if (!isConflict && !isTransient) return false;

  // 若配置了备选模型且属于模型/网络瞬态故障，交由 finishTurn -> attemptTurnBackupFailover 立即切换备选模型
  if (isTransient && typeof host.userSettings === "function" && typeof host.availableModels === "function") {
    const botId = row.bot_id ? asString(row.bot_id) : "";
    const curModel = row.model ? asString(row.model) : undefined;
    const origModel = row.fallback_from_model ? asString(row.fallback_from_model) : curModel;
    const backup = pickNextBackupModel({
      currentModel: curModel,
      originalModel: origModel,
      attempt: asNumber(row.fallback_attempt, 0),
      bot: botId ? host.botById(botId) : undefined,
      settings: host.userSettings(),
      availableModels: host.availableModels(),
    });
    if (backup) return false;
  }

  const prevRetry = asNumber(row.retry_count, 0);
  const delays = isConflict ? CONFLICT_RETRY_DELAYS_MS : TRANSIENT_RETRY_DELAYS_MS;
  if (prevRetry >= delays.length) return false;

  const nextRetry = prevRetry + 1;
  const delayMs = delays[prevRetry] ?? delays[delays.length - 1]!;
  const retryAfter = now + delayMs;
  const statusNote = isConflict
    ? `等待工作区占用释放，第 ${nextRetry}/${delays.length} 次自动重试中…`
    : `网络或模型瞬态异常，第 ${nextRetry}/${delays.length} 次自动重试中…`;

  host.runTx(() => {
    host.sql.exec(
      `UPDATE turns
       SET status = 'queued', retry_count = ?, retry_after = ?, error = ?,
           failure_class = NULL, daemon_id = NULL, connection_epoch = NULL
       WHERE id = ?`,
      nextRetry,
      retryAfter,
      statusNote,
      turnId,
    );
    host.sql.exec(
      "UPDATE threads SET active_turn_id = NULL, updated_at = ? WHERE id = ? AND active_turn_id = ?",
      now,
      threadId,
      turnId,
    );
    host.sql.exec("UPDATE messages SET streaming = 0 WHERE turn_id = ? AND role = 'assistant'", turnId);
  });

  recordTrace(host, turnId, `retry:${turnId}:${nextRetry}`, "turn", {
    reason: isConflict ? "workspace_lease_or_slot_conflict" : "transient_provider_error",
    attempt: nextRetry,
    maxRetries: delays.length,
    delayMs,
    originalError: (message.error ?? "").slice(0, 200),
  }, true);

  const deferredTurn = turnById(host, turnId);
  if (deferredTurn) host.publish("turn.status", { turn: deferredTurn });
  const freshThread = host.thread(threadId);
  if (freshThread) host.publish("thread.upsert", { thread: freshThread });
  void host.scheduleAlarm();
  return true;
}

/** 任意轮次结束并释放执行机租约后，立即唤醒因工作区占用而在排队重试的其他轮次。 */
export function wakeLeaseConflictRetriesOnTurnEnd(host: TurnHost, finishedTurnId: string): void {
  const waiting = host.one<Row>(
    `SELECT id FROM turns
     WHERE id != ? AND status = 'queued' AND retry_after IS NOT NULL AND error LIKE '等待工作区占用释放%'
     LIMIT 1`,
    finishedTurnId,
  );
  if (!waiting) return;
  host.sql.exec(
    `UPDATE turns SET retry_after = NULL
     WHERE id != ? AND status = 'queued' AND retry_after IS NOT NULL AND error LIKE '等待工作区占用释放%'`,
    finishedTurnId,
  );
  if (host.dispatchUnblockedQueuedThreads) {
    host.dispatchUnblockedQueuedThreads();
  } else {
    void host.scheduleAlarm();
  }
}
