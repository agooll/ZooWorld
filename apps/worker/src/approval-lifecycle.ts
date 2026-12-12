import { isDocumentTool } from "../../../packages/protocol/src/index.ts";
import type {
  ApprovalGrantInfo,
  ApprovalGrantScope,
  ApprovalInfo,
  ApprovalOption,
  CloudToDaemon,
  DaemonToCloud,
  GoalStatus,
  GoalStepInfo,
  GoalStepStatus,
  TurnInfo,
  TurnStatus,
} from "../../../packages/protocol/src/index.ts";
import { ACTIVE_TURNS, asNumber, asString, jsonResponse, type FinishTurnOptions, type Row } from "./do-utils.ts";
import { approvalById, approvalFromRow } from "./approval-queries.ts";
import { createApprovalGrant, revokeGrantsAtomically, type ApprovalGrantHost } from "./approval-grants.ts";

export const APPROVAL_ACK_TIMEOUT_MS = 30_000;

export interface ApprovalLifecycleHost extends ApprovalGrantHost {
  turn(id: string): TurnInfo | undefined;
  goalStep(id: string): GoalStepInfo | undefined;
  isRoomMember(roomId: string, botId: string): boolean;
  primaryDaemonId(): string | undefined;
  daemonRow(daemonId: string): Row | undefined;
  metaGet(key: string): unknown;
  socketsForDaemon(daemonId: string): WebSocket[];
  socketGeneration(socket: WebSocket): number | undefined;
  daemonSupports(capability: string, daemonId?: string): boolean;
  sendToDaemon(message: CloudToDaemon, target?: number | { daemonId?: string; connectionEpoch?: number }): boolean;
  recordTrace(turnId: string, key: string, kind: string, payload: Record<string, unknown>, allowTerminal?: boolean): boolean;
  finishTurn(
    turnId: string,
    status: "completed" | "failed" | "cancelled",
    error?: string,
    sessionId?: string,
    options?: FinishTurnOptions,
    dispatchNext?: boolean,
  ): void;
  setGoalTurnState(
    turnId: string,
    goalStatus: GoalStatus,
    stepStatus: GoalStepStatus,
    blockReason?: string | null,
  ): void;
  scheduleAlarm(): Promise<void>;
}

export function approvalError(
  status: number,
  code: string,
  error: string,
  extra: Record<string, unknown> = {},
): Response {
  return jsonResponse({ error, code, ...extra }, status);
}

/**
 * 尽力通知执行端释放某个审批对应的本地许可。
 * 只按审批持久化的连接代次发送；取消永远不会产生 allow，也不能证明工具未执行。
 */
export function cancelApprovalBestEffort(
  host: ApprovalLifecycleHost,
  approval: ApprovalInfo,
  reason: string,
): void {
  const generation = approval.daemonGeneration;
  if (generation === undefined || !Number.isInteger(generation) || generation < 1) return;
  host.sendToDaemon({
    type: "approval.cancel",
    requestId: approval.id,
    turnId: approval.turnId,
    reason,
  }, { ...(approval.daemonId ? { daemonId: approval.daemonId } : {}), connectionEpoch: generation });
}

/** pending 过期只可能发生在“从未派发”的情况，因此可以安全地标记为 expired。 */
export function expirePendingApproval(
  host: ApprovalLifecycleHost,
  approvalId: string,
  reason: string,
): void {
  const now = Date.now();
  const result = host.sql.exec(
    "UPDATE approvals SET status = 'expired', decision = COALESCE(decision, 'expired'), decided_at = ?, version = version + 1 WHERE id = ? AND status = 'pending'",
    now,
    approvalId,
  );
  if (result.rowsWritten === 0) return;
  const approval = approvalById(host, approvalId);
  if (!approval) return;
  // pending 从未派发过 allow，取消只是释放执行端等待中的许可。
  cancelApprovalBestEffort(host, approval, reason);
  host.publish("approval.upsert", { approval });
  host.recordTrace(approval.turnId, `approval:${approvalId}:resolved`, "approval", { approvalId, status: "expired", decision: approval.decision, reason }, true);
  const turn = host.turn(approval.turnId);
  if (turn && ACTIVE_TURNS.includes(turn.status)) {
    host.finishTurn(approval.turnId, "failed", `审批已过期，未执行该操作（${reason}）`, undefined, { failureClass: "after_accept" });
  }
}

/**
 * 任何“可能已经发送/执行”的异常都进入 unknown：不回 pending、不自动重发，
 * 并把仍活跃的 turn 以 unknown 结束，交给目标控制器进入 result_unknown。
 */
export function markApprovalUnknown(
  host: ApprovalLifecycleHost,
  approvalId: string,
  reason: string,
): void {
  const now = Date.now();
  const result = host.sql.exec(
    "UPDATE approvals SET status = 'unknown', decided_at = ?, version = version + 1 WHERE id = ? AND status IN ('pending','dispatching')",
    now,
    approvalId,
  );
  if (result.rowsWritten === 0) return;
  const approval = approvalById(host, approvalId);
  if (!approval) return;
  // 状态已经不可逆地进入 unknown；此时再尽力释放执行端许可，绝不改写为 denied。
  cancelApprovalBestEffort(host, approval, reason);
  host.publish("approval.upsert", { approval });
  host.recordTrace(approval.turnId, `approval:${approvalId}:resolved`, "approval", { approvalId, status: "unknown", decision: approval.decision, reason }, true);
  const turn = host.turn(approval.turnId);
  if (turn && ACTIVE_TURNS.includes(turn.status)) {
    host.finishTurn(approval.turnId, "failed", `审批结果未知，需人工核查：${reason}`, undefined, { failureClass: "unknown" });
  }
}

/**
 * 判断 dispatching 审批是否能在恢复后继续等待原 ACK。
 * 只有同代次连接仍 OPEN、hello 身份匹配、绑定完整、turn 活跃且两个期限都未过才保留；
 * 任一条件不满足都按 unknown 收敛，绝不重发或延长 deadline。
 */
export function canPreserveDispatchingApproval(
  host: ApprovalLifecycleHost,
  approval: ApprovalInfo,
  now: number,
): boolean {
  if (approval.status !== "dispatching") return false;
  const generation = approval.daemonGeneration;
  if (generation === undefined || !Number.isInteger(generation) || generation < 1) return false;
  if (!approval.dispatchId || !approval.daemonInstanceId || !approval.connectionNonce) return false;
  if (approval.expiresAt === undefined || !Number.isFinite(approval.expiresAt) || approval.expiresAt <= now) return false;
  if (approval.ackDeadline === undefined || !Number.isFinite(approval.ackDeadline) || approval.ackDeadline <= now) return false;
  // P5：按审批绑定的执行机核验代次与连接身份，不再读全局单例元数据。
  const daemonId = approval.daemonId ?? host.primaryDaemonId();
  if (!daemonId) return false;
  const daemonRow = host.daemonRow(daemonId);
  if (!daemonRow || asString(daemonRow.status) === "offline") return false;
  if (asNumber(daemonRow.connection_epoch) !== generation) return false;
  if (asNumber(host.metaGet(`daemon:${daemonId}:helloEpoch`), -1) !== generation) return false;
  if (asString(host.metaGet(`daemon:${daemonId}:instanceId`)) !== approval.daemonInstanceId) return false;
  if (asString(host.metaGet(`daemon:${daemonId}:connectionNonce`)) !== approval.connectionNonce) return false;
  const socketOpen = host.socketsForDaemon(daemonId).some((socket) =>
    socket.readyState === WebSocket.OPEN && host.socketGeneration(socket) === generation);
  if (!socketOpen) return false;
  const turnRow = host.one<Row>("SELECT status, daemon_generation FROM turns WHERE id = ?", approval.turnId);
  if (!turnRow || !ACTIVE_TURNS.includes(asString(turnRow.status) as TurnStatus)) return false;
  if (turnRow.daemon_generation === null || turnRow.daemon_generation === undefined) return false;
  if (asNumber(turnRow.daemon_generation) !== generation) return false;
  const thread = host.thread(approval.threadId);
  if (!thread || thread.activeTurnId !== approval.turnId) return false;
  return true;
}

/**
 * Durable Object 重建或休眠唤醒后的审批恢复。
 *
 * 迁移只负责把状态改成保守值；这里补上状态收敛：
 * 1. 已派发未回执：只有同代次连接仍存活、身份/绑定完整、turn 活跃且两个期限都未过，
 *    才保留 dispatching 继续等待原 ACK；其余一律 unknown，绝不重发或延长期限；
 * 2. 历史 pending 被安全失效后 turn 仍停在等待审批：结束 turn，避免永久挂起。
 *
 * 该路径不依赖 daemon 重新连接，因此同代次 WebSocket 被保留（休眠唤醒）时同样生效。
 */
export function recoverInterruptedApprovals(host: ApprovalLifecycleHost): void {
  const now = Date.now();
  for (const row of host.query<Row>("SELECT * FROM approvals WHERE status = 'dispatching'")) {
    const approval = approvalFromRow(row);
    if (canPreserveDispatchingApproval(host, approval, now)) {
      // 正常休眠唤醒会保留 WebSocket 并重跑 constructor：原派发仍然有效，
      // 必须继续等待原 ACK，不能新建 response、改 dispatchId 或延长 deadline。
      host.recordTrace(approval.turnId, `approval:${approval.id}:preserved`, "approval", {
        approvalId: approval.id,
        status: "dispatching",
        dispatchId: approval.dispatchId,
        reason: "wake_recovery",
      });
      continue;
    }
    markApprovalUnknown(host, approval.id, "recovered_after_restart");
  }
  const stuck = host.query<Row>(
    `SELECT t.id AS turn_id
       FROM turns t
      WHERE t.status = 'waiting_approval'
        AND EXISTS (SELECT 1 FROM approvals a WHERE a.turn_id = t.id)
        AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.turn_id = t.id AND a.status IN ('pending','dispatching'))`,
  );
  for (const row of stuck) {
    const turnId = asString(row.turn_id);
    const unknown = host.query<Row>(
      "SELECT 1 AS hit FROM approvals WHERE turn_id = ? AND status = 'unknown' LIMIT 1",
      turnId,
    ).length > 0;
    host.finishTurn(
      turnId,
      "failed",
      unknown ? "审批结果未知，需人工核查（服务恢复时未收到回执）" : "审批已失效，未执行该操作（服务恢复）",
      undefined,
      { failureClass: unknown ? "unknown" : "after_accept" },
    );
  }
}

/** alarm 和重连恢复共用的审批到期处理；只处理已经到期的记录。 */
export function processApprovalDeadlines(host: ApprovalLifecycleHost, now = Date.now()): void {
  const dispatching = host.query<Row>(
    "SELECT id FROM approvals WHERE status = 'dispatching' AND ack_deadline IS NOT NULL AND ack_deadline <= ?",
    now,
  );
  for (const row of dispatching) markApprovalUnknown(host, asString(row.id), "ack_timeout");
  const pending = host.query<Row>(
    "SELECT id FROM approvals WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?",
    now,
  );
  for (const row of pending) expirePendingApproval(host, asString(row.id), "expired");
}

export function answerApproval(
  host: ApprovalLifecycleHost,
  approvalId: string,
  decision: "allow" | "always" | "deny",
  expectedVersion: number,
  grantScope?: ApprovalGrantScope,
  answerOptions?: { fullAccess?: boolean },
): Response {
  const approval = approvalById(host, approvalId);
  if (!approval) return approvalError(404, "APPROVAL_NOT_FOUND", "审批不存在");
  // C1/C2：记忆工具与异步提问没有长期授权；旧 UI 的 always/授权范围一律降级为本次 allow_once。
  const isCTool = isDocumentTool(approval.tool) || approval.tool === "memory_search"
    || approval.tool === "memory_propose"
    || approval.tool === "ask_bot"
    || approval.tool === "list_bots"
    || approval.tool === "manage_room"
    || approval.tool === "create_bot"
    || approval.tool === "ask_model"
    || approval.tool === "ask_user"
    || approval.tool === "check_back"
    || approval.tool === "wait_until"
    || approval.tool === "schedule_routine"
    || approval.tool === "todo_update";
  if (isCTool) {
    if (decision === "always") decision = "allow";
    grantScope = undefined;
  }
  if (approval.status === "expired") {
    return approvalError(409, "APPROVAL_EXPIRED", "审批已过期，未执行该操作", { approval });
  }
  if (approval.status === "unknown") {
    return approvalError(409, "APPROVAL_UNKNOWN", "审批结果未知，需人工核查", { approval });
  }
  if (approval.status !== "pending") {
    if (approval.decision === decision) {
      return jsonResponse({ approval, idempotent: true });
    }
    return approvalError(409, "DECISION_CONFLICT", "该审批已处理，不能提交相反决定", { approval });
  }
  if (approval.version !== expectedVersion) {
    return approvalError(409, "VERSION_CONFLICT", "审批已被其他操作更新，请刷新后重试", { currentVersion: approval.version, approval });
  }
  const now = Date.now();
  if (!approval.expiresAt || approval.expiresAt <= now) {
    expirePendingApproval(host, approval.id, "expired");
    return approvalError(409, "APPROVAL_EXPIRED", "审批已过期，未执行该操作", { approval: approvalById(host, approvalId) });
  }
  const turn = host.turn(approval.turnId);
  if (!turn || ["completed", "failed", "cancelled"].includes(turn.status)) {
    expirePendingApproval(host, approval.id, "turn_ended");
    return approvalError(409, "APPROVAL_STALE", "任务已不在等待审批状态，审批已失效", { approval: approvalById(host, approvalId) });
  }
  if (isCTool) {
    // 审批等待后成员可能被移出；旧卡不能越过当前成员校验。
    const approvalThread = host.thread(turn.threadId);
    const approvalBotId = turn.botId ?? "";
    if (approvalThread?.kind === "room"
      && (!approvalThread.roomId || !approvalBotId || !host.isRoomMember(approvalThread.roomId, approvalBotId))) {
      expirePendingApproval(host, approval.id, "membership_revoked");
      return approvalError(409, "MEMBERSHIP_REVOKED", "机器人已不在当前房间，记忆工具审批失效", { approval: approvalById(host, approvalId) });
    }
  }
  // 同一轮可能有多个并行工具审批：第一个回执后 turn 会回到 running，但其他审批仍可决策。
  if (!["running", "waiting_approval"].includes(turn.status)) {
    markApprovalUnknown(host, approval.id, "turn_not_waiting");
    return approvalError(409, "APPROVAL_STALE", "任务已不在等待审批状态，审批已失效", { approval: approvalById(host, approvalId) });
  }
  // P5：步骤已进入终态（超时/取消/失联/完成）时，延迟到达的审批一律拒绝。
  if (approval.stepId) {
    const step = host.goalStep(approval.stepId);
    if (step && ["completed", "failed", "cancelled", "skipped", "blocked", "result_unknown", "artifact_verification_failed"].includes(step.status)) {
      markApprovalUnknown(host, approval.id, "step_terminated");
      return approvalError(409, "STEP_ALREADY_TERMINATED", "步骤已经结束，审批不再生效", { approval: approvalById(host, approvalId) });
    }
  }
  // P5：审批只在它绑定的执行机上核验连接代次与身份；其他执行机重连不影响本审批。
  const daemonId = approval.daemonId ?? host.primaryDaemonId();
  const daemonRow = daemonId ? host.daemonRow(daemonId) : undefined;
  const currentGeneration = daemonRow ? asNumber(daemonRow.connection_epoch) : undefined;
  const currentInstance = daemonId ? asString(host.metaGet(`daemon:${daemonId}:instanceId`)) : "";
  const currentNonce = daemonId ? asString(host.metaGet(`daemon:${daemonId}:connectionNonce`)) : "";
  if (!daemonId
    || !daemonRow
    || approval.daemonGeneration === undefined
    || approval.daemonGeneration !== currentGeneration
    || !approval.daemonInstanceId
    || approval.daemonInstanceId !== currentInstance
    || !approval.connectionNonce
    || approval.connectionNonce !== currentNonce) {
    markApprovalUnknown(host, approval.id, "stale_connection");
    return approvalError(409, "APPROVAL_STALE", "执行端连接已变化，审批失效", { approval: approvalById(host, approvalId) });
  }
  if (asString(daemonRow.status) === "offline") {
    return approvalError(503, "DAEMON_OFFLINE", "执行端离线，审批暂不可用");
  }
  if (!host.daemonSupports("approval.ack.v1", daemonId)) {
    return approvalError(409, "DAEMON_OUTDATED", "本地执行端版本过旧，无法安全确认审批；请更新并重启本地 daemon");
  }
  const options = approval.options;
  const pick = (kinds: string[]): ApprovalOption | undefined =>
    kinds.flatMap((kind) => options.filter((option) => option.kind === kind))[0]
    ?? options.find((option) => kinds.some((kind) => option.kind.startsWith(kind)));
  const option = decision === "deny"
    ? pick(["reject_once", "reject_always", "reject"])
    : answerOptions?.fullAccess && !isCTool
      ? pick(["allow_once", "allow_always", "allow"])
      : pick(["allow_once"]);
  if (decision !== "deny" && !option) {
    return approvalError(400, "INVALID_OPTION", "本地 Agent 未提供对应许可选项");
  }
  const dispatchId = crypto.randomUUID();
  const dispatchStartedAt = now;
  const ackDeadline = now + APPROVAL_ACK_TIMEOUT_MS;
  const effectiveGrantScope = decision !== "deny" && (grantScope === "task" || grantScope === "bot") ? grantScope : null;
  const cas = host.sql.exec(
    `UPDATE approvals SET status = 'dispatching', decision = ?, dispatch_id = ?, dispatch_started_at = ?, ack_deadline = ?,
       grant_scope = ?, grant_error = NULL, version = version + 1
     WHERE id = ? AND status = 'pending' AND version = ?`,
    decision,
    dispatchId,
    dispatchStartedAt,
    ackDeadline,
    effectiveGrantScope,
    approvalId,
    expectedVersion,
  );
  if (cas.rowsWritten === 0) {
    const current = approvalById(host, approvalId);
    if (!current) return approvalError(404, "APPROVAL_NOT_FOUND", "审批不存在");
    if (current.decision === decision) return jsonResponse({ approval: current, idempotent: true });
    return approvalError(
      409,
      current.status === "pending" ? "VERSION_CONFLICT" : "DECISION_CONFLICT",
      "审批状态已变化，请刷新后重试",
      { currentVersion: current.version, approval: current },
    );
  }
  const dispatching = approvalById(host, approvalId)!;
  let createdGrantIds: string[] = [];
  let createdGrants: ApprovalGrantInfo[] = [];
  let grantError: string | undefined;
  if (effectiveGrantScope) {
    try {
      const created = createApprovalGrant(host, dispatching, effectiveGrantScope);
      createdGrantIds = created.grantIds;
      createdGrants = created.grants;
      if (createdGrantIds.length === 0) {
        const operation = dispatching.operation;
        grantError = operation && Array.isArray(operation.paths) && operation.paths.length > 1
          ? "本次操作涉及多个路径，按规则每次都需确认，未保存复用授权；本次允许仍有效。"
          : "目标缺少可验证的完整路径或工作区，未保存复用授权；本次允许仍有效，下次会重新询问。";
      }
    } catch (error) {
      // 授权写入失败不能阻断本次已批准的调用；不建立授权，后续会重新询问。
      grantError = `保存授权失败：${error instanceof Error ? error.message : String(error)}；本次允许仍有效，下次会重新询问。`;
      host.recordTrace(approval.turnId, `approval:${approvalId}:grant_error`, "approval", {
        approvalId,
        reason: error instanceof Error ? error.message : String(error),
      }, true);
      createdGrantIds = [];
    }
    if (createdGrantIds.length > 0) {
      host.sql.exec("UPDATE approvals SET grant_id = ? WHERE id = ? AND status = 'dispatching'", createdGrantIds[0], approvalId);
    } else if (grantError) {
      host.sql.exec("UPDATE approvals SET grant_error = ? WHERE id = ? AND status = 'dispatching'", grantError.slice(0, 800), approvalId);
    }
  }
  host.publish("approval.upsert", { approval: approvalById(host, approvalId)! });
  // 事务提交后才发布授权事件，避免回滚后仍广播“授权已保存”。
  for (const grant of createdGrants) host.publish("approval.grant.upsert", { grant });
  host.recordTrace(approval.turnId, `approval:${approvalId}:dispatching`, "approval", {
    approvalId,
    status: "dispatching",
    decision,
    dispatchId,
    ...(createdGrantIds.length > 0 ? { grantId: createdGrantIds[0], grantIds: createdGrantIds } : {}),
    ...(grantError ? { grantError } : {}),
  });
  const sent = host.sendToDaemon({
    type: "approval.response",
    requestId: approvalId,
    optionId: option?.id,
    decision,
    dispatchId,
    turnId: approval.turnId,
    ...(approval.toolCallId ? { toolCallId: approval.toolCallId } : {}),
    generation: approval.daemonGeneration!,
    daemonInstanceId: approval.daemonInstanceId,
    connectionNonce: approval.connectionNonce,
    expiresAt: approval.expiresAt,
  }, { daemonId, connectionEpoch: approval.daemonGeneration });
  if (!sent) {
    // sendToDaemon 返回 false 不能证明消息绝对未交付，按 unknown 保守处理。
    markApprovalUnknown(host, approvalId, "dispatch_send_failed");
    // 没有可靠派发时，不能保留刚建立的复用授权，否则后续调用会被错误自动放行。
    if (createdGrantIds.length > 0) {
      try {
        const revoked = revokeGrantsAtomically(host, createdGrantIds, {
          detail: "dispatch_send_failed",
          actor: "system",
          approvalId,
        });
        for (const grant of revoked) host.publish("approval.grant.upsert", { grant });
      } catch (error) {
        // 撤销失败属于异常路径；记录 trace 便于人工审计，但不得因此伪造成功。
        host.recordTrace(approval.turnId, `approval:${approvalId}:grant_revoke_error`, "approval", {
          approvalId,
          reason: error instanceof Error ? error.message : String(error),
        }, true);
      }
    }
    void host.scheduleAlarm();
    return approvalError(503, "DISPATCH_UNCERTAIN", "审批可能未送达执行端，结果未知，不会自动重发", { approval: approvalById(host, approvalId) });
  }
  void host.scheduleAlarm();
  return jsonResponse({ approval: approvalById(host, approvalId) }, 202);
}

export function handleApprovalAck(
  host: ApprovalLifecycleHost,
  message: Extract<DaemonToCloud, { type: "approval.ack" }>,
  daemonId?: string,
): void {
  const approval = approvalById(host, message.requestId);
  if (!approval || approval.status !== "dispatching") return;
  // P5：回执必须来自审批绑定的执行机。
  if (daemonId && approval.daemonId && approval.daemonId !== daemonId) return;
  if (!approval.dispatchId || message.dispatchId !== approval.dispatchId) return;
  if (message.turnId !== approval.turnId) return;
  if ((message.toolCallId ?? "") !== (approval.toolCallId ?? "")) return;
  if (message.generation !== approval.daemonGeneration) return;
  if ((message.daemonInstanceId ?? "") !== (approval.daemonInstanceId ?? "")) return;
  if ((message.connectionNonce ?? "") !== (approval.connectionNonce ?? "")) return;
  const now = Date.now();
  // 决策边界必须自己检查持久化截止时间：不能依赖 alarm 先运行。
  // 截止后到达的 answered 仍可能已写入 ACP，按 unknown 失败关闭且不重发。
  if (message.status === "answered" && (approval.ackDeadline === undefined || approval.ackDeadline <= now)) {
    markApprovalUnknown(host, approval.id, "ack_deadline_passed");
    return;
  }
  if (message.status === "answered") {
    if (message.decision !== approval.decision) {
      markApprovalUnknown(host, approval.id, "ack_decision_mismatch");
      return;
    }
    const status = message.decision === "deny" ? "denied" : "allowed";
    const result = host.sql.exec(
      "UPDATE approvals SET status = ?, decided_at = ?, version = version + 1 WHERE id = ? AND status = 'dispatching' AND dispatch_id = ?",
      status,
      now,
      approval.id,
      approval.dispatchId,
    );
    if (result.rowsWritten === 0) return;
    host.sql.exec("UPDATE turns SET status = 'running' WHERE id = ? AND status = 'waiting_approval'", approval.turnId);
    host.setGoalTurnState(approval.turnId, "running", "running");
    host.publish("approval.upsert", { approval: approvalById(host, approval.id)! });
    host.publish("turn.status", { turn: host.turn(approval.turnId)! });
    host.recordTrace(approval.turnId, `approval:${approval.id}:resolved`, "approval", { approvalId: approval.id, status, decision: message.decision, dispatchId: approval.dispatchId });
    return;
  }
  if (message.status === "expired" || message.status === "mismatch") {
    // 这两种回执可证明本次许可没有写入 ACP；仍按“不自动重试”处理。
    const result = host.sql.exec(
      "UPDATE approvals SET status = 'expired', decided_at = ?, version = version + 1 WHERE id = ? AND status = 'dispatching' AND dispatch_id = ?",
      now,
      approval.id,
      approval.dispatchId,
    );
    if (result.rowsWritten === 0) return;
    host.publish("approval.upsert", { approval: approvalById(host, approval.id)! });
    host.recordTrace(approval.turnId, `approval:${approval.id}:resolved`, "approval", { approvalId: approval.id, status: "expired", decision: approval.decision, reason: message.status }, true);
    const turn = host.turn(approval.turnId);
    if (turn && ACTIVE_TURNS.includes(turn.status)) {
      host.finishTurn(approval.turnId, "failed", `审批未执行（${message.status}${message.reason ? `：${message.reason}` : ""}）`, undefined, { failureClass: "after_accept" });
    }
    return;
  }
  // not_found / send_failed：无法证明旧进程没有执行，进入 unknown，绝不重发。
  markApprovalUnknown(host, approval.id, message.status);
}
