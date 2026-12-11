import { isValidCToolName, type ApprovalDescriptor, type ApprovalGrantScope, type DaemonToCloud } from "../../../packages/protocol/src/index.ts";
import { asNumber, asString } from "./do-utils.ts";
import { evaluateApprovalPolicy } from "./permissions-policy.ts";
import { redactText } from "./trace.ts";
import { isTurboWorkspaceEdit, isTurboWorkspaceSearch } from "./turbo-tools.ts";
import type { WsEnvelope } from "./ws-context.ts";

const APPROVAL_TTL_MS = 10 * 60_000;

/**
 * 校验并落库一条 daemon 审批请求，按策略决定自动放行、自动拒绝或转人工。
 * 迁移自 ws-dispatcher 的 approval.request 分支，行为保持不变。
 */
export function onApprovalRequest(env: WsEnvelope, message: Extract<DaemonToCloud, { type: "approval.request" }>): void {
  const { ctx, daemonId, connectionEpoch } = env;
  const helloKey = `daemon:${daemonId}:helloEpoch`;
  const instanceKey = `daemon:${daemonId}:instanceId`;
  const nonceKey = `daemon:${daemonId}:connectionNonce`;

  const turn = ctx.turn(message.turnId);
  if (!turn || !["running", "waiting_approval"].includes(turn.status)) {
    ctx.sendToDaemon({ type: "approval.cancel", requestId: message.requestId, turnId: message.turnId, reason: "turn_not_active" }, { daemonId, connectionEpoch });
    return;
  }
  if (ctx.turnMode(message.turnId) === "plan") {
    ctx.sql.exec("UPDATE turns SET tool_events = tool_events + 1 WHERE id = ?", message.turnId);
    ctx.sendToDaemon({ type: "approval.cancel", requestId: message.requestId, turnId: message.turnId, reason: "plan_turn" }, { daemonId, connectionEpoch });
    return;
  }
  if (!ctx.daemonSupports("approval.ack.v1", daemonId)) {
    ctx.recordTrace(message.turnId, `approval:${message.requestId}:rejected`, "approval", { approvalId: message.requestId, reason: "daemon_outdated" }, true);
    ctx.sendToDaemon({ type: "turn.cancel", turnId: message.turnId }, { daemonId, connectionEpoch });
    ctx.finishTurn(message.turnId, "failed", "本地执行端版本过旧，无法安全审批工具调用", undefined, { failureClass: "after_accept" });
    return;
  }
  const existing = ctx.one("SELECT * FROM approvals WHERE id = ?", message.requestId);
  if (existing) {
    const same = asString(existing.turn_id) === message.turnId
      && asString(existing.tool_call_id ?? "") === (message.toolCallId ?? "")
      && asString(existing.args_digest ?? "") === (message.argsDigest ?? "");
    if (!same) {
      ctx.recordTrace(message.turnId, `approval:${message.requestId}:duplicate_mismatch`, "approval", { approvalId: message.requestId, reason: "duplicate_fields_mismatch" }, true);
    }
    return;
  }
  const turnBinding = ctx.one("SELECT * FROM turns WHERE id = ?", message.turnId);
  if (asNumber(turnBinding?.daemon_generation, -1) !== connectionEpoch
    || asString(turnBinding?.daemon_id, daemonId) !== daemonId) {
    ctx.sendToDaemon({ type: "approval.cancel", requestId: message.requestId, turnId: message.turnId, reason: "stale_generation" }, { daemonId, connectionEpoch });
    return;
  }
  const cTool = isValidCToolName(message.tool) ? message.tool : undefined;
  let effectiveOptions = message.options;
  if (cTool) {
    if (typeof message.argsDigest !== "string" || !/^[0-9a-f]{64}$/.test(message.argsDigest)) {
      ctx.recordTrace(message.turnId, `approval:${message.requestId}:rejected`, "approval", {
        approvalId: message.requestId,
        tool: cTool,
        reason: "missing_args_binding",
      }, true);
      ctx.sendToDaemon({ type: "approval.cancel", requestId: message.requestId, turnId: message.turnId, reason: "missing_args_binding" }, { daemonId, connectionEpoch });
      ctx.finishTurn(message.turnId, "failed", "记忆工具审批缺少参数绑定，本轮已停止；工具未执行", undefined, { failureClass: "after_accept" });
      return;
    }
    const allowed = turnBinding ? ctx.cToolNamesForRow(turnBinding) : [];
    const turnThread = turnBinding ? ctx.thread(asString(turnBinding.thread_id)) : undefined;
    const roomAlive = !turnThread || turnThread.kind !== "room" || Boolean(turnThread.roomId && ctx.isRoomMember(turnThread.roomId, asString(turnBinding?.bot_id)));
    const roomOnly = cTool === "ask_bot" || cTool === "read_handoff";
    if (!allowed.includes(cTool) || (roomOnly && (turnThread?.kind !== "room" || !turnThread.roomId)) || !roomAlive) {
      ctx.recordTrace(message.turnId, `approval:${message.requestId}:rejected`, "approval", {
        approvalId: message.requestId,
        tool: cTool,
        reason: "c_tool_not_allowed",
      }, true);
      ctx.sendToDaemon({ type: "approval.cancel", requestId: message.requestId, turnId: message.turnId, reason: "c_tool_not_allowed" }, { daemonId, connectionEpoch });
      return;
    }
    effectiveOptions = message.options.filter((option) => option.kind === "allow_once" || option.kind.startsWith("reject"));
    if (!effectiveOptions.some((option) => option.kind === "allow_once")) {
      ctx.sendToDaemon({ type: "approval.cancel", requestId: message.requestId, turnId: message.turnId, reason: "no_per_call_option" }, { daemonId, connectionEpoch });
      ctx.finishTurn(message.turnId, "failed", "记忆工具没有可用的单次允许选项，本轮已停止", undefined, { failureClass: "after_accept" });
      return;
    }
  }
  if (asNumber(ctx.metaGet(helloKey), -1) !== connectionEpoch) {
    ctx.sendToDaemon({ type: "approval.cancel", requestId: message.requestId, turnId: message.turnId, reason: "hello_not_processed" }, { daemonId, connectionEpoch });
    return;
  }
  const instanceId = asString(ctx.metaGet(instanceKey));
  const connectionNonce = asString(ctx.metaGet(nonceKey));
  if (!instanceId || !connectionNonce || typeof message.expiresAt !== "number" || !Number.isFinite(message.expiresAt)) {
    ctx.sendToDaemon({ type: "approval.cancel", requestId: message.requestId, turnId: message.turnId, reason: "missing_binding" }, { daemonId, connectionEpoch });
    return;
  }
  const now = Date.now();
  const expiresAt = Math.min(message.expiresAt, now + APPROVAL_TTL_MS);
  if (expiresAt <= now) {
    ctx.sendToDaemon({ type: "approval.cancel", requestId: message.requestId, turnId: message.turnId, reason: "already_expired" }, { daemonId, connectionEpoch });
    return;
  }
  const descriptor = buildApprovalDescriptor(message);
  const workspace = typeof message.workspace === "string" ? message.workspace.slice(0, 2000) : "";
  ctx.sql.exec(
    `INSERT INTO approvals(id, turn_id, thread_id, tool, summary, options_json, status, created_at, tool_call_id,
       args_digest, daemon_generation, daemon_instance_id, connection_nonce, expires_at, version, daemon_id,
       operation_json, workspace_real)
     SELECT ?, turns.id, turns.thread_id, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ? FROM turns WHERE turns.id = ?`,
    message.requestId,
    message.tool,
    message.summary,
    JSON.stringify(effectiveOptions),
    now,
    message.toolCallId ?? null,
    message.argsDigest ?? null,
    connectionEpoch,
    instanceId,
    connectionNonce,
    expiresAt,
    daemonId,
    descriptor ? JSON.stringify(descriptor) : null,
    workspace || null,
    message.turnId,
  );
  ctx.sql.exec("UPDATE turns SET status = 'waiting_approval' WHERE id = ?", message.turnId);
  ctx.setGoalTurnState(message.turnId, "waiting_approval", "waiting_approval", "等待工具审批");

  if (cTool) supersedePriorCToolApprovals(env, message, cTool, now);

  const policyThread = turnBinding ? ctx.thread(asString(turnBinding.thread_id)) : undefined;
  const policyRoom = policyThread?.roomId ? ctx.room(policyThread.roomId) : undefined;
  const policyBot = turnBinding?.bot_id ? ctx.botById(asString(turnBinding.bot_id)) : undefined;
  const memberReadonly = Boolean(
    policyRoom &&
      turnBinding?.bot_id &&
      policyRoom.members.some((m) => !m.removedAt && m.botId === asString(turnBinding.bot_id) && m.toolAccess === "readonly"),
  );
  const currentSettings = ctx.userSettings();
  const policyDecision = evaluateApprovalPolicy({
    tool: message.tool,
    summary: message.summary,
    descriptor,
    cTool,
    workspace,
    daemonWorkspace: ctx.daemonInfo(daemonId)?.cwd,
    approvalMode: currentSettings.approvalMode,
    sentinelGuard: currentSettings.sentinelGuard,
    globalPermissions: currentSettings.globalPermissions,
    room: policyRoom,
    thread: policyThread,
    bot: policyBot,
    memberReadonly,
  });

  if (policyDecision.action === "deny") {
    ctx.sql.exec(
      "UPDATE approvals SET status = 'denied', decision = 'policy_denied', decided_at = ?, reason = ?, version = version + 1 WHERE id = ? AND status = 'pending'",
      now,
      policyDecision.reason,
      message.requestId,
    );
    ctx.sql.exec("UPDATE turns SET status = 'running' WHERE id = ? AND status = 'waiting_approval'", message.turnId);
    ctx.setGoalTurnState(message.turnId, "running", "running", null);
    ctx.sendToDaemon(
      { type: "approval.cancel", requestId: message.requestId, turnId: message.turnId, reason: policyDecision.reason },
      { daemonId, connectionEpoch },
    );
    const deniedApproval = ctx.approvalById(message.requestId);
    if (deniedApproval) ctx.publish("approval.upsert", { approval: deniedApproval });
    ctx.recordTrace(message.turnId, `approval:${message.requestId}:policy-denied`, "approval", {
      approvalId: message.requestId,
      tool: redactText(message.tool, 300),
      category: policyDecision.category,
      reason: policyDecision.reason,
    }, true);
    const resumedTurn = ctx.turn(message.turnId);
    if (resumedTurn) ctx.publish("turn.status", { turn: resumedTurn });
    return;
  }

  if (policyDecision.action === "auto_allow") {
    ctx.sql.exec(
      "UPDATE approvals SET auto = 1, auto_reason = ? WHERE id = ? AND status = 'pending'",
      policyDecision.autoReason,
      message.requestId,
    );
    const policyAllowRes = ctx.answerApproval(
      message.requestId,
      "allow",
      0,
      undefined,
      policyDecision.autoReason === "full_access" ? { fullAccess: true } : undefined,
    );
    if (policyAllowRes.status === 202) {
      ctx.recordTrace(message.turnId, `approval:${message.requestId}:auto-policy`, "approval", {
        approvalId: message.requestId,
        tool: redactText(message.tool, 300),
        summary: redactText(message.summary, 800),
        category: policyDecision.category,
        reason: policyDecision.autoReason,
        auto: true,
      });
      const allowedTurn = ctx.turn(message.turnId);
      if (allowedTurn) ctx.publish("turn.status", { turn: allowedTurn });
      return;
    }
    ctx.expirePendingApproval(message.requestId, `${policyDecision.autoReason}_dispatch_failed`);
    ctx.sendToDaemon(
      { type: "approval.cancel", requestId: message.requestId, turnId: message.turnId, reason: `${policyDecision.autoReason}_dispatch_failed` },
      { daemonId, connectionEpoch },
    );
    ctx.finishTurn(message.turnId, "failed", "权限自动放行未能确认，本轮已停止，未执行该工具", undefined, { failureClass: "after_accept" });
    return;
  }

  if (policyDecision.action === "ask" && policyDecision.reason) {
    ctx.sql.exec(
      "UPDATE approvals SET reason = ? WHERE id = ? AND status = 'pending'",
      policyDecision.reason.slice(0, 500),
      message.requestId,
    );
  }

  if (tryAutoAllowSafeOperation(env, message, descriptor, turn, turnBinding, effectiveOptions, cTool)) return;

  const matchedGrants = !cTool && turnBinding && descriptor
    ? ctx.findMatchingGrants(turnBinding, descriptor, daemonId, workspace)
    : [];
  if (matchedGrants.length > 0) {
    const grantId = asString(matchedGrants[0]!.id);
    const grantIds = matchedGrants.map((grant) => asString(grant.id));
    ctx.sql.exec("UPDATE approvals SET auto = 1, auto_reason = 'grant', grant_id = ? WHERE id = ? AND status = 'pending'", grantId, message.requestId);
    const autoResult = ctx.answerApproval(message.requestId, "allow", 0);
    if (autoResult.status === 202) {
      for (const grant of matchedGrants) {
        const usedId = asString(grant.id);
        ctx.sql.exec(
          "UPDATE approval_grants SET last_used_at = ?, use_count = use_count + 1 WHERE id = ? AND revoked_at IS NULL",
          Date.now(),
          usedId,
        );
        ctx.recordGrantAudit({
          action: "used",
          grantId: usedId,
          approvalId: message.requestId,
          threadId: asString(turnBinding?.thread_id),
          tool: descriptor!.kind,
          matcher: "path",
          value: asString(grant.value),
          scopeKind: asString(grant.scope_kind) as ApprovalGrantScope,
          actor: "system",
          detail: "auto_dispatch",
        });
      }
      ctx.recordTrace(message.turnId, `approval:${message.requestId}:auto`, "approval", {
        approvalId: message.requestId,
        tool: redactText(message.tool, 300),
        summary: redactText(message.summary, 800),
        grantId,
        grantIds,
        scopeKind: asString(matchedGrants[0]!.scope_kind),
        auto: true,
      });
      const autoTurn = ctx.turn(message.turnId);
      if (autoTurn) ctx.publish("turn.status", { turn: autoTurn });
      return;
    }
    ctx.expirePendingApproval(message.requestId, "auto_dispatch_failed");
    ctx.sendToDaemon({ type: "approval.cancel", requestId: message.requestId, turnId: message.turnId, reason: "auto_dispatch_failed" }, { daemonId, connectionEpoch });
    ctx.finishTurn(message.turnId, "failed", "自动授权派发失败，本轮已停止，未执行该工具", undefined, { failureClass: "after_accept" });
    return;
  }

  const row = ctx.one("SELECT * FROM approvals WHERE id = ?", message.requestId);
  if (row) ctx.publish("approval.upsert", { approval: ctx.approvalById(message.requestId) });
  ctx.recordTrace(message.turnId, `approval:${message.requestId}:request`, "approval", {
    approvalId: message.requestId,
    tool: redactText(message.tool, 300),
    summary: redactText(message.summary, 800),
    ...(message.toolCallId ? { toolCallId: message.toolCallId } : {}),
    ...(descriptor ? { operation: descriptor } : {}),
    expiresAt,
  });
  const updatedTurn = ctx.turn(message.turnId);
  if (updatedTurn) ctx.publish("turn.status", { turn: updatedTurn });
  void ctx.scheduleAlarm();
}

function buildApprovalDescriptor(message: Extract<DaemonToCloud, { type: "approval.request" }>): ApprovalDescriptor | undefined {
  return message.operation && typeof message.operation === "object"
    ? {
        kind: message.operation.kind,
        engineKind: String(message.operation.engineKind ?? "tool").slice(0, 40),
        ...(typeof message.operation.path === "string" ? { path: message.operation.path.slice(0, 2000) } : {}),
        ...(typeof message.operation.pathKey === "string" ? { pathKey: message.operation.pathKey.slice(0, 2000) } : {}),
        ...(Array.isArray(message.operation.paths)
          ? {
              paths: message.operation.paths
                .filter((target) => target && typeof target.path === "string" && typeof target.pathKey === "string")
                .slice(0, 64)
                .map((target) => ({ path: target.path.slice(0, 2000), pathKey: target.pathKey.slice(0, 2000) })),
            }
          : {}),
        ...(typeof message.operation.pathPlatform === "string" ? { pathPlatform: message.operation.pathPlatform.slice(0, 40) } : {}),
        ...(typeof message.operation.rawPath === "string" ? { rawPath: message.operation.rawPath.slice(0, 2000) } : {}),
        ...(typeof message.operation.command === "string" ? { command: message.operation.command.slice(0, 1000) } : {}),
        ...(typeof message.operation.cwd === "string" ? { cwd: message.operation.cwd.slice(0, 2000) } : {}),
        ...(typeof message.operation.pattern === "string" ? { pattern: message.operation.pattern.slice(0, 500) } : {}),
        ...(typeof message.operation.scriptPath === "string" ? { scriptPath: message.operation.scriptPath.slice(0, 500) } : {}),
        ...(typeof message.operation.scriptSha256 === "string" ? { scriptSha256: message.operation.scriptSha256.slice(0, 128) } : {}),
        verified: message.operation.verified === true,
        reusable: message.operation.reusable === true,
        ...(message.operation.safeReadOnlyShell === true ? { safeReadOnlyShell: true } : {}),
        ...(typeof message.operation.reason === "string" ? {
          reason: message.operation.reason.slice(0, message.tool === "ask_bot" ? 2000 : 500),
        } : {}),
      }
    : undefined;
}

function supersedePriorCToolApprovals(
  env: WsEnvelope,
  message: Extract<DaemonToCloud, { type: "approval.request" }>,
  cTool: string,
  now: number,
): void {
  const { ctx } = env;
  const staleRows = ctx.query(
    `SELECT id, daemon_id, daemon_generation FROM approvals
     WHERE turn_id = ? AND tool = ? AND args_digest = ? AND consumed_at IS NULL
       AND status IN ('pending','dispatching','allowed') AND id <> ?`,
    message.turnId,
    cTool,
    message.argsDigest as string,
    message.requestId,
  );
  for (const row of staleRows) {
    const staleId = asString(row.id);
    const changed = ctx.sql.exec(
      `UPDATE approvals SET status = 'expired', decision = 'superseded', decided_at = ?, version = version + 1
       WHERE id = ? AND consumed_at IS NULL AND status IN ('pending','dispatching','allowed')`,
      now,
      staleId,
    );
    if (changed.rowsWritten === 0) continue;
    const staleGeneration = asNumber(row.daemon_generation, 0);
    const staleDaemonId = asString(row.daemon_id);
    if (staleGeneration >= 1) {
      ctx.sendToDaemon({
        type: "approval.cancel",
        requestId: staleId,
        turnId: message.turnId,
        reason: "superseded_by_new_request",
      }, { ...(staleDaemonId ? { daemonId: staleDaemonId } : {}), connectionEpoch: staleGeneration });
    }
    const stale = ctx.approvalById(staleId);
    if (stale) ctx.publish("approval.upsert", { approval: stale });
    ctx.recordTrace(message.turnId, `approval:${staleId}:superseded`, "approval", {
      approvalId: staleId,
      tool: cTool,
      reason: "superseded_by_new_request",
    }, true);
  }
}

function tryAutoAllowSafeOperation(
  env: WsEnvelope,
  message: Extract<DaemonToCloud, { type: "approval.request" }>,
  descriptor: ApprovalDescriptor | undefined,
  turn: NonNullable<ReturnType<WsEnvelope["ctx"]["turn"]>>,
  turnBinding: ReturnType<WsEnvelope["ctx"]["one"]>,
  effectiveOptions: Extract<DaemonToCloud, { type: "approval.request" }>["options"],
  cTool: string | undefined,
): boolean {
  const { ctx, daemonId, connectionEpoch } = env;
  const workspace = typeof message.workspace === "string" ? message.workspace.slice(0, 2000) : "";
  const isSafeRead = Boolean(descriptor && descriptor.kind === "read" && descriptor.verified === true && descriptor.reusable === true);
  const isSafeReadOnlyShell = Boolean(descriptor && descriptor.kind === "shell" && descriptor.verified === true && descriptor.safeReadOnlyShell === true);
  const turboThread = turnBinding?.turbo_binding && !turn.goalId && !turn.stepId ? ctx.thread(turn.threadId) : undefined;
  const turboDaemonWorkspace = turboThread ? ctx.daemonInfo(daemonId)?.cwd : undefined;
  const turboActive = turboThread?.kind === "direct"
    && turboDaemonWorkspace
    && turnBinding?.turbo_binding === JSON.stringify([
      daemonId, connectionEpoch, turboDaemonWorkspace, turboThread.cwd ?? null, turn.model,
    ])
    && effectiveOptions.some((option) => option.kind === "allow_once");
  const isTurboEdit = turboActive && isTurboWorkspaceEdit(descriptor, workspace, turboDaemonWorkspace, turboThread.cwd);
  const isTurboRead = turboActive && (cTool === "memory_search" || isTurboWorkspaceSearch(descriptor, workspace, turboDaemonWorkspace, turboThread.cwd));
  if (!descriptor || !((!cTool && (isSafeRead || isSafeReadOnlyShell || isTurboEdit)) || isTurboRead)) return false;

  const autoReason = isTurboEdit ? "turbo_workspace_edit" : isTurboRead ? "turbo_read" : isSafeReadOnlyShell ? "safe_readonly_shell" : "safe_read";
  ctx.sql.exec("UPDATE approvals SET auto = 1, auto_reason = ? WHERE id = ? AND status = 'pending'", autoReason, message.requestId);
  const readResult = ctx.answerApproval(message.requestId, "allow", 0);
  if (readResult.status === 202) {
    const traceSuffix = isTurboEdit ? "auto-turbo-edit" : isTurboRead ? "auto-turbo-read" : isSafeReadOnlyShell ? "auto-shell-ro" : "auto-read";
    ctx.recordTrace(message.turnId, `approval:${message.requestId}:${traceSuffix}`, "approval", {
      approvalId: message.requestId,
      tool: redactText(message.tool, 300),
      summary: redactText(message.summary, 800),
      ...(descriptor.path ? { path: redactText(descriptor.path, 1000) } : {}),
      reason: autoReason,
      auto: true,
    });
    const readTurn = ctx.turn(message.turnId);
    if (readTurn) ctx.publish("turn.status", { turn: readTurn });
    return true;
  }
  ctx.expirePendingApproval(message.requestId, `${autoReason}_dispatch_failed`);
  ctx.sendToDaemon({ type: "approval.cancel", requestId: message.requestId, turnId: message.turnId, reason: `${autoReason}_dispatch_failed` }, { daemonId, connectionEpoch });
  const operationLabel = isTurboEdit ? "Turbo 文件编辑" : isTurboRead ? "Turbo 读取" : isSafeReadOnlyShell ? "只读命令" : "安全读取";
  ctx.finishTurn(message.turnId, "failed", `${operationLabel}的自动放行未能确认，本轮已停止，未执行该工具`, undefined, { failureClass: "after_accept" });
  return true;
}
