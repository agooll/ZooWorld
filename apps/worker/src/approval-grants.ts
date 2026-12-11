import type {
  ApprovalAuditAction,
  ApprovalAuditInfo,
  ApprovalDescriptor,
  ApprovalGrantInfo,
  ApprovalGrantScope,
  ApprovalInfo,
  ApprovalOperationKind,
  ServerEvent,
  ThreadInfo,
} from "../../../packages/protocol/src/index.ts";
import { asNumber, asString, jsonResponse, type Row } from "./do-utils.ts";
import { approvalGrantFromRow, approvalGrantTargets, type ApprovalQueryHost } from "./approval-queries.ts";

export interface ApprovalGrantHost extends ApprovalQueryHost {
  sql: SqlStorage;
  thread(id: string): ThreadInfo | undefined;
  runTx<T>(fn: () => T): T;
  publish(kind: ServerEvent["kind"], payload: Record<string, unknown>): void;
}

/** 多路径调用要求每一条路径都命中授权；任一路径缺失就回到人工卡片。 */
export function findMatchingGrants(
  host: ApprovalGrantHost,
  turnRow: Row,
  descriptor: ApprovalDescriptor,
  daemonId: string,
  workspace: string,
): Row[] {
  const targets = approvalGrantTargets(descriptor);
  if (targets.length === 0) return [];
  const botId = asString(turnRow.bot_id);
  if (!botId) return [];
  const goalId = turnRow.goal_id ? asString(turnRow.goal_id) : "";
  const threadId = asString(turnRow.thread_id);
  const turnThread = host.thread(threadId);
  const roomId = turnThread?.roomId;
  const taskScopeId = goalId || threadId;
  const rows: Row[] = [];
  const seen = new Set<string>();
  for (const target of targets) {
    const row = roomId
      ? host.one<Row>(
          `SELECT * FROM approval_grants
           WHERE revoked_at IS NULL
             AND daemon_id = ? AND workspace_real = ?
             AND tool = ? AND matcher = 'path' AND value_key = ? AND key_platform = ?
             AND ((scope_kind = 'task' AND scope_id = ? AND bot_id = ?) OR (scope_kind = 'room' AND scope_id = ?))
           ORDER BY CASE scope_kind WHEN 'task' THEN 0 ELSE 1 END, created_at ASC
           LIMIT 1`,
          daemonId,
          workspace,
          descriptor.kind,
          target.key,
          descriptor.pathPlatform ?? "unknown",
          taskScopeId,
          botId,
          roomId,
        )
      : host.one<Row>(
          `SELECT * FROM approval_grants
           WHERE revoked_at IS NULL
             AND bot_id = ? AND room_id IS NULL AND daemon_id = ? AND workspace_real = ?
             AND tool = ? AND matcher = 'path' AND value_key = ? AND key_platform = ?
             AND scope_kind IN ('task','bot')
             AND ((scope_kind = 'task' AND scope_id = ?) OR (scope_kind = 'bot' AND scope_id = ?))
           ORDER BY CASE scope_kind WHEN 'task' THEN 0 ELSE 1 END, created_at ASC
           LIMIT 1`,
          botId,
          daemonId,
          workspace,
          descriptor.kind,
          target.key,
          descriptor.pathPlatform ?? "unknown",
          taskScopeId,
          botId,
        );
    if (!row) return [];
    const id = asString(row.id);
    if (!seen.has(id)) {
      seen.add(id);
      rows.push(row);
    }
  }
  return rows;
}

/**
 * 用户明确选择任务/机器人范围后创建；每条路径独立一条授权，同一范围同一路径只保留一条。
 * grant 与 audit 必须原子提交：任何一步失败都回滚，不能留下「提示保存失败但仍会自动放行」的生效授权。
 * SSE 发布由调用方在事务提交后执行。
 */
export function createApprovalGrant(
  host: ApprovalGrantHost,
  approval: ApprovalInfo,
  scope: ApprovalGrantScope,
): { grantIds: string[]; grants: ApprovalGrantInfo[] } {
  const descriptor = approval.operation;
  if (!descriptor) return { grantIds: [], grants: [] };
  const targets = approvalGrantTargets(descriptor);
  if (targets.length === 0) return { grantIds: [], grants: [] };
  const turnRow = host.one<Row>("SELECT * FROM turns WHERE id = ?", approval.turnId);
  if (!turnRow) return { grantIds: [], grants: [] };
  const botId = asString(turnRow.bot_id);
  const daemonId = approval.daemonId ?? asString(turnRow.daemon_id);
  const workspace = approval.workspace ?? "";
  if (!botId || !daemonId || !workspace) return { grantIds: [], grants: [] };
  const turnThread = host.thread(asString(turnRow.thread_id));
  const roomId = approval.roomId ?? turnThread?.roomId;
  const effectiveScope: ApprovalGrantScope = scope === "room" && roomId
    ? "room"
    : scope === "bot" && roomId
      ? "room"
      : scope;
  const scopeId = effectiveScope === "room" && roomId
    ? roomId
    : effectiveScope === "bot"
      ? botId
      : (turnRow.goal_id ? asString(turnRow.goal_id) : asString(turnRow.thread_id));
  const now = Date.now();
  return host.runTx(() => {
    const written: string[] = [];
    for (const target of targets) {
      const id = crypto.randomUUID();
      host.sql.exec(
        `INSERT INTO approval_grants(id, scope_kind, scope_id, bot_id, room_id, daemon_id, workspace_real, tool, matcher, value, value_key, key_platform, created_at, source_approval_id, use_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'path', ?, ?, ?, ?, ?, 0)
         ON CONFLICT(scope_kind, scope_id, bot_id, daemon_id, workspace_real, tool, matcher, value_key) DO UPDATE SET
           revoked_at = NULL, room_id = excluded.room_id, source_approval_id = excluded.source_approval_id, key_platform = excluded.key_platform`,
        id,
        effectiveScope,
        scopeId,
        botId,
        roomId ?? null,
        daemonId,
        workspace,
        descriptor.kind,
        target.value,
        target.key,
        descriptor.pathPlatform ?? "unknown",
        now,
        approval.id,
      );
      const stored = host.one<Row>(
        `SELECT id FROM approval_grants WHERE scope_kind = ? AND scope_id = ? AND bot_id = ? AND daemon_id = ?
           AND workspace_real = ? AND tool = ? AND matcher = 'path' AND value_key = ?`,
        effectiveScope,
        scopeId,
        botId,
        daemonId,
        workspace,
        descriptor.kind,
        target.key,
      );
      const grantId = stored ? asString(stored.id) : "";
      if (!grantId) throw new Error("授权写入后无法读回，已回滚");
      recordGrantAudit(host, {
        action: "created",
        grantId,
        approvalId: approval.id,
        threadId: asString(turnRow.thread_id),
        tool: descriptor.kind,
        matcher: "path",
        value: target.value,
        scopeKind: effectiveScope,
        actor: "user",
        detail: `scope=${scopeId};platform=${descriptor.pathPlatform ?? "unknown"};targets=${targets.length}`,
      });
      written.push(grantId);
    }
    const grants = written.map((grantId) => {
      const grant = host.one<Row>("SELECT * FROM approval_grants WHERE id = ?", grantId);
      if (!grant) throw new Error("授权提交前无法读回，已回滚");
      return approvalGrantFromRow(host, grant);
    });
    return { grantIds: written, grants };
  });
}

export function recordGrantAudit(
  host: ApprovalGrantHost,
  entry: {
    action: ApprovalAuditAction;
    grantId: string;
    approvalId?: string;
    threadId?: string;
    tool: ApprovalOperationKind;
    matcher: "path" | "pattern";
    value: string;
    scopeKind: ApprovalGrantScope;
    actor: "user" | "system";
    detail?: string;
  },
): void {
  host.sql.exec(
    `INSERT INTO approval_audit(id, at, action, grant_id, approval_id, thread_id, tool, matcher, value, scope_kind, actor, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    crypto.randomUUID(),
    Date.now(),
    entry.action,
    entry.grantId,
    entry.approvalId ?? null,
    entry.threadId ?? null,
    entry.tool,
    entry.matcher,
    entry.value,
    entry.scopeKind,
    entry.actor,
    entry.detail ?? null,
  );
}

export function listApprovalAudits(host: ApprovalGrantHost, limit = 100): ApprovalAuditInfo[] {
  return host.query<Row>("SELECT * FROM approval_audit ORDER BY at DESC, id DESC LIMIT ?", Math.max(1, Math.min(500, limit)))
    .map((row) => ({
      id: asString(row.id),
      at: asNumber(row.at),
      action: asString(row.action) as ApprovalAuditInfo["action"],
      grantId: asString(row.grant_id),
      ...(row.approval_id ? { approvalId: asString(row.approval_id) } : {}),
      ...(row.thread_id ? { threadId: asString(row.thread_id) } : {}),
      tool: asString(row.tool) as ApprovalOperationKind,
      matcher: asString(row.matcher) === "pattern" ? "pattern" : "path",
      value: asString(row.value),
      scopeKind: asString(row.scope_kind) as ApprovalGrantScope,
      actor: asString(row.actor) === "system" ? "system" : "user",
      ...(row.detail ? { detail: asString(row.detail) } : {}),
    }));
}

/** 撤销授权：UPDATE 与审计必须原子提交；任一步失败都回滚，原授权保持有效（fail-closed）。 */
export function revokeGrantsAtomically(
  host: ApprovalGrantHost,
  grantIds: string[],
  options: { detail: string; actor: "user" | "system"; approvalId?: string },
): ApprovalGrantInfo[] {
  if (grantIds.length === 0) return [];
  return host.runTx(() => {
    const revoked: ApprovalGrantInfo[] = [];
    for (const grantId of grantIds) {
      const row = host.one<Row>("SELECT * FROM approval_grants WHERE id = ?", grantId);
      if (!row || row.revoked_at) continue;
      host.sql.exec("UPDATE approval_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", Date.now(), grantId);
      recordGrantAudit(host, {
        action: "revoked",
        grantId,
        approvalId: options.approvalId ?? asString(row.source_approval_id),
        tool: asString(row.tool) as ApprovalOperationKind,
        matcher: asString(row.matcher) === "pattern" ? "pattern" : "path",
        value: asString(row.value),
        scopeKind: asString(row.scope_kind) as ApprovalGrantScope,
        actor: options.actor,
        detail: options.detail,
      });
      const after = host.one<Row>("SELECT * FROM approval_grants WHERE id = ?", grantId);
      if (!after || !after.revoked_at) throw new Error("撤销授权后无法读回，已回滚");
      revoked.push(approvalGrantFromRow(host, after));
    }
    return revoked;
  });
}

export function revokeApprovalGrant(host: ApprovalGrantHost, grantId: string): Response {
  const row = host.one<Row>("SELECT * FROM approval_grants WHERE id = ?", grantId);
  if (!row) return jsonResponse({ error: "授权不存在", code: "GRANT_NOT_FOUND" }, 404);
  if (!row.revoked_at) {
    let revoked: ApprovalGrantInfo[];
    try {
      revoked = revokeGrantsAtomically(host, [grantId], { detail: "manual_revoke", actor: "user" });
    } catch (error) {
      // 审计失败会回滚撤销：授权仍有效，接口必须明确失败而不是假装已撤销。
      return jsonResponse({
        error: `撤销授权失败：${error instanceof Error ? error.message : String(error)}`,
        code: "GRANT_REVOKE_FAILED",
      }, 500);
    }
    // 只有事务提交后才广播撤销结果。
    for (const grant of revoked) host.publish("approval.grant.upsert", { grant });
  }
  return jsonResponse({ ok: true, grantId, revokedAt: asNumber(host.one<Row>("SELECT revoked_at FROM approval_grants WHERE id = ?", grantId)?.revoked_at) });
}
