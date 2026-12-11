import type {
  ApprovalDescriptor,
  ApprovalGrantInfo,
  ApprovalGrantScope,
  ApprovalInfo,
  ApprovalOption,
} from "../../../packages/protocol/src/index.ts";
import { asNumber, asString, type Row } from "./do-utils.ts";

export interface ApprovalQueryHost {
  query<T extends Row>(sql: string, ...args: unknown[]): T[];
  one<T extends Row>(sql: string, ...args: unknown[]): T | undefined;
}

export function approvalFromRow(row: Row): ApprovalInfo {
  let options: ApprovalOption[] = [];
  try {
    options = JSON.parse(asString(row.options_json, "[]")) as ApprovalOption[];
  } catch {
    options = [];
  }
  let operation: ApprovalDescriptor | undefined;
  if (row.operation_json) {
    try {
      const parsed = JSON.parse(asString(row.operation_json)) as ApprovalDescriptor;
      if (parsed && typeof parsed === "object" && typeof parsed.kind === "string") operation = parsed;
    } catch { operation = undefined; }
  }
  const rawStatus = asString(row.status, "pending");
  const status: ApprovalInfo["status"] = ["pending", "dispatching", "allowed", "denied", "expired", "unknown"].includes(rawStatus)
    ? rawStatus as ApprovalInfo["status"]
    : "unknown";
  return {
    id: asString(row.id),
    turnId: asString(row.turn_id),
    threadId: asString(row.thread_id),
    tool: asString(row.tool),
    summary: asString(row.summary),
    options,
    status,
    decision: row.decision ? asString(row.decision) : undefined,
    createdAt: asNumber(row.created_at),
    decidedAt: row.decided_at ? asNumber(row.decided_at) : undefined,
    toolCallId: row.tool_call_id ? asString(row.tool_call_id) : undefined,
    version: asNumber(row.version),
    expiresAt: row.expires_at ? asNumber(row.expires_at) : undefined,
    ...(row.reason ? { reason: asString(row.reason) } : {}),
    daemonGeneration: row.daemon_generation === null || row.daemon_generation === undefined ? undefined : asNumber(row.daemon_generation),
    ...(row.daemon_id ? { daemonId: asString(row.daemon_id) } : {}),
    daemonInstanceId: row.daemon_instance_id ? asString(row.daemon_instance_id) : undefined,
    connectionNonce: row.connection_nonce ? asString(row.connection_nonce) : undefined,
    dispatchId: row.dispatch_id ? asString(row.dispatch_id) : undefined,
    dispatchStartedAt: row.dispatch_started_at ? asNumber(row.dispatch_started_at) : undefined,
    ackDeadline: row.ack_deadline ? asNumber(row.ack_deadline) : undefined,
    ...(row._thread_kind === "lane" && row._parent_thread_id ? { parentThreadId: asString(row._parent_thread_id) } : {}),
    ...(row._room_id ? { roomId: asString(row._room_id) } : {}),
    ...(row._turn_bot_id ? { botId: asString(row._turn_bot_id) } : {}),
    ...(row._goal_id ? { goalId: asString(row._goal_id) } : {}),
    ...(row._step_id ? { stepId: asString(row._step_id) } : {}),
    ...(operation ? { operation } : {}),
    ...(row.auto === 1 ? { auto: true } : {}),
    ...(row.auto_reason === "safe_read" || row.auto_reason === "safe_readonly_shell" || row.auto_reason === "grant" || row.auto_reason === "turbo_workspace_edit" || row.auto_reason === "turbo_read"
      ? { autoReason: row.auto_reason } : {}),
    ...(row.grant_id ? { grantId: asString(row.grant_id) } : {}),
    ...(row.grant_scope === "task" || row.grant_scope === "bot" ? { grantScope: row.grant_scope as ApprovalGrantScope } : {}),
    ...(row.grant_error ? { grantError: asString(row.grant_error) } : {}),
    ...(row.workspace_real ? { workspace: asString(row.workspace_real) } : {}),
  };
}

export function approvalById(host: ApprovalQueryHost, approvalId: string): ApprovalInfo | undefined {
  const row = host.one<Row>(
    `SELECT a.*, th.parent_thread_id AS _parent_thread_id, th.room_id AS _room_id, th.kind AS _thread_kind,
            tn.bot_id AS _turn_bot_id, tn.goal_id AS _goal_id, tn.step_id AS _step_id
     FROM approvals a
     LEFT JOIN threads th ON th.id = a.thread_id
     LEFT JOIN turns tn ON tn.id = a.turn_id
     WHERE a.id = ?`,
    approvalId,
  );
  return row ? approvalFromRow(row) : undefined;
}

/** P4：父会话聚合其所有 lane 子线程的审批；M1：始终返回全部 pending，再补最近 30 条历史。 */
export function listApprovals(host: ApprovalQueryHost, threadId: string): ApprovalInfo[] {
  return host.query<Row>(
    `SELECT a.*, th.parent_thread_id AS _parent_thread_id, th.room_id AS _room_id, th.kind AS _thread_kind,
            tn.bot_id AS _turn_bot_id, tn.goal_id AS _goal_id, tn.step_id AS _step_id
     FROM approvals a
     LEFT JOIN threads th ON th.id = a.thread_id
     LEFT JOIN turns tn ON tn.id = a.turn_id
     WHERE (a.thread_id = ? OR a.thread_id IN (SELECT id FROM threads WHERE parent_thread_id = ?))
       AND (
         a.status = 'pending'
         OR a.id IN (
           SELECT id FROM approvals
           WHERE thread_id = ? OR thread_id IN (SELECT id FROM threads WHERE parent_thread_id = ?)
           ORDER BY created_at DESC LIMIT 30
         )
       )
     ORDER BY a.created_at DESC`,
    threadId,
    threadId,
    threadId,
    threadId,
  ).map((row) => approvalFromRow(row));
}

export function listPendingApprovals(host: ApprovalQueryHost, limit = 100): ApprovalInfo[] {
  const capped = Math.max(1, Math.min(200, limit));
  return host.query<Row>(
    `SELECT a.*, th.parent_thread_id AS _parent_thread_id, th.room_id AS _room_id, th.kind AS _thread_kind,
            tn.bot_id AS _turn_bot_id, tn.goal_id AS _goal_id, tn.step_id AS _step_id
     FROM approvals a
     LEFT JOIN threads th ON th.id = a.thread_id
     LEFT JOIN turns tn ON tn.id = a.turn_id
     WHERE a.status = 'pending'
     ORDER BY a.created_at DESC
     LIMIT ?`,
    capped,
  ).map((row) => approvalFromRow(row));
}

export function approvalGrantFromRow(host: ApprovalQueryHost, row: Row): ApprovalGrantInfo {
  const turn = host.one<Row>(
    `SELECT t.goal_id, g.title AS goal_title, th.title AS thread_title, b.name AS bot_name
     FROM turns t
     LEFT JOIN goals g ON g.id = t.goal_id
     LEFT JOIN threads th ON th.id = t.thread_id
     LEFT JOIN bots b ON b.id = t.bot_id
     WHERE t.id = (SELECT turn_id FROM approvals WHERE id = ?)`,
    asString(row.source_approval_id),
  );
  const rawScopeKind = asString(row.scope_kind);
  const scopeKind: ApprovalGrantScope = rawScopeKind === "bot" ? "bot" : rawScopeKind === "room" ? "room" : "task";
  const roomId = row.room_id ? asString(row.room_id) : (scopeKind === "room" ? asString(row.scope_id) : undefined);
  const roomTitle = roomId ? host.one<Row>("SELECT title FROM rooms WHERE id = ?", roomId)?.title : undefined;
  const scopeLabel = scopeKind === "task"
    ? (turn?.goal_title ? `任务：${asString(turn.goal_title)}` : `对话：${asString(turn?.thread_title, "当前对话")}`)
    : scopeKind === "room"
      ? `本群：${roomTitle ? asString(roomTitle) : (roomId ?? "当前群聊")}`
      : `此机器人：${asString(turn?.bot_name, asString(row.bot_id))}`;
  return {
    id: asString(row.id),
    scopeKind,
    scopeId: asString(row.scope_id),
    scopeLabel,
    botId: asString(row.bot_id),
    ...(roomId ? { roomId } : {}),
    daemonId: asString(row.daemon_id),
    workspace: asString(row.workspace_real),
    tool: asString(row.tool) as ApprovalGrantInfo["tool"],
    matcher: "path",
    value: asString(row.value),
    createdAt: asNumber(row.created_at),
    sourceApprovalId: asString(row.source_approval_id),
    lastUsedAt: row.last_used_at ? asNumber(row.last_used_at) : undefined,
    useCount: asNumber(row.use_count),
    revokedAt: row.revoked_at ? asNumber(row.revoked_at) : undefined,
  };
}

/** 只列出本轮合同内的 task/bot/room 路径授权；群聊与单聊授权严格隔离。 */
export function listApprovalGrants(host: ApprovalQueryHost, botId?: string, roomId?: string): ApprovalGrantInfo[] {
  if (roomId) {
    const rows = host.query<Row>(
      `SELECT * FROM approval_grants
       WHERE matcher = 'path' AND (room_id = ? OR (scope_kind = 'room' AND scope_id = ?))
       ORDER BY created_at DESC LIMIT 200`,
      roomId,
      roomId,
    );
    return rows.map((row) => approvalGrantFromRow(host, row));
  }
  const clauses = "scope_kind IN ('task','bot') AND room_id IS NULL AND matcher = 'path'";
  const rows = botId
    ? host.query<Row>(`SELECT * FROM approval_grants WHERE ${clauses} AND bot_id = ? ORDER BY created_at DESC LIMIT 200`, botId)
    : host.query<Row>(`SELECT * FROM approval_grants WHERE ${clauses} ORDER BY created_at DESC LIMIT 200`);
  return rows.map((row) => approvalGrantFromRow(host, row));
}

/** 防御纵深：只有文件读取/修改允许建立复用授权；没有 pathKey 一律回到人工。 */
export function approvalGrantTargets(descriptor: ApprovalDescriptor): Array<{ value: string; key: string }> {
  if (descriptor.kind !== "read" && descriptor.kind !== "edit") return [];
  if (!descriptor.reusable || !descriptor.verified) return [];
  if (Array.isArray(descriptor.paths) && descriptor.paths.length > 1) return [];
  if (Array.isArray(descriptor.paths) && descriptor.paths.length === 1) {
    const only = descriptor.paths[0];
    if (!only || typeof only.path !== "string" || !only.path
      || typeof only.pathKey !== "string" || !only.pathKey) return [];
    return [{ value: only.path, key: only.pathKey }];
  }
  if (!descriptor.path || !descriptor.pathKey) return [];
  return [{ value: descriptor.path, key: descriptor.pathKey }];
}
