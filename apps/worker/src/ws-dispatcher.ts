import type { DaemonToCloud } from "../../../packages/protocol/src/index.ts";
import { asNumber } from "./do-utils.ts";
import type { WsDispatcherContext, WsEnvelope } from "./ws-context.ts";
import { resolveAutonomyWait } from "./autonomy-waits.ts";
import {
  onApiProfileModelsResponse,
  onApiProfileTestResponse,
  onApprovalAck,
  onBrowserSessionUpdate,
  onDaemonApiProfiles,
  onDaemonHeartbeat,
  onDaemonHello,
  onDaemonModels,
  onEcosystemDiscoverResponse,
  onEmailInbound,
  onEmailSendResult,
  onEmailTestResponse,
  onGoalDraftResponse,
  onGoalVerifyResponse,
  onGoalWorkspaceResponse,
  onModelConfigResponse,
  onPong,
  onRoomDecideResponse,
  onRoutineFolderTriggered,
  onToolCall,
  onTurnEnd,
  onTurnEvent,
  onWorkspaceChecksResponse,
  onWorkspaceCommitResponse,
  onWorkspaceDiffResponse,
  onWorkspaceRevertResponse,
  onExternalSessionReadResponse,
  onExternalSessionsResponse,
} from "./ws-handlers.ts";
import { onApprovalRequest } from "./ws-approval.ts";

export type { WsDispatcherContext } from "./ws-context.ts";

/**
 * 调度 daemon WebSocket 入站消息；严格校验连接代次、审批绑定与安全只读自动放行策略。
 * 具体事件处理按事件族拆到 ws-handlers / ws-approval，本函数只做校验与分发。
 */
export function dispatchDaemonWebSocketMessage(
  ctx: WsDispatcherContext,
  socket: WebSocket,
  raw: string | ArrayBuffer,
): void {
  const attachment = ctx.socketAttachment(socket);
  if (!attachment) return;
  const daemonId = attachment.daemonId;
  const connectionEpoch = attachment.connectionEpoch;
  const daemon = ctx.daemonRow(daemonId);
  if (!daemon || asNumber(daemon.connection_epoch) !== connectionEpoch) return;
  if (typeof raw !== "string") return;
  ctx.touchDaemon(daemonId);
  let message: DaemonToCloud;
  try {
    message = JSON.parse(raw) as DaemonToCloud;
  } catch {
    return;
  }

  const envelope: WsEnvelope = { ctx, socket, daemonId, connectionEpoch };
  switch (message.type) {
    case "daemon.hello":
      return onDaemonHello(envelope, message);
    case "daemon.heartbeat":
      return onDaemonHeartbeat(envelope, message);
    case "daemon.models":
      return onDaemonModels(envelope, message);
    case "daemon.api_profiles":
      return onDaemonApiProfiles(envelope, message);
    case "turn.event":
      return onTurnEvent(envelope, message);
    case "approval.request":
      return onApprovalRequest(envelope, message);
    case "approval.ack":
      return onApprovalAck(envelope, message);
    case "tool.call":
      return onToolCall(envelope, message);
    case "model.config.response":
      return onModelConfigResponse(envelope, message);
    case "api.profile.test.response":
      return onApiProfileTestResponse(envelope, message);
    case "api.profile.models.response":
      return onApiProfileModelsResponse(envelope, message);
    case "turn.end":
      return onTurnEnd(envelope, message);
    case "goal.verify.response":
      return onGoalVerifyResponse(envelope, message);
    case "goal.workspace.response":
      return onGoalWorkspaceResponse(envelope, message);
    case "workspace.validate.response": {
      const pending = ctx.workspaceDirectoryWaits.get(message.requestId);
      if (!pending || pending.daemonId !== daemonId || pending.connectionEpoch !== connectionEpoch) return;
      ctx.workspaceDirectoryWaits.delete(message.requestId);
      clearTimeout(pending.timer);
      return pending.resolve(message);
    }
    case "workspace.diff.response":
      return onWorkspaceDiffResponse(envelope, message);
    case "workspace.revert.response":
      return onWorkspaceRevertResponse(envelope, message);
    case "workspace.commit.response":
      return onWorkspaceCommitResponse(envelope, message);
    case "workspace.checks.response":
      return onWorkspaceChecksResponse(envelope, message);
    case "external.sessions.response":
      return onExternalSessionsResponse(envelope, message);
    case "external.session.read.response":
      return onExternalSessionReadResponse(envelope, message);
    case "goal.draft.response":
      return onGoalDraftResponse(envelope, message);
    case "room.decide.response":
      return onRoomDecideResponse(envelope, message);
    case "browser.session.update":
      return onBrowserSessionUpdate(envelope, message);
    case "ecosystem.discover.response":
      return onEcosystemDiscoverResponse(envelope, message);
    case "routine.folder.triggered":
      return onRoutineFolderTriggered(envelope, message);
    case "email.inbound":
      return onEmailInbound(envelope, message);
    case "email.test.response":
      return onEmailTestResponse(envelope, message);
    case "email.send.result":
      return onEmailSendResult(envelope, message);
    case "wait.probe.response":
      resolveAutonomyWait(ctx.autonomyWaits.waitProbe, message.requestId, {
        ok: message.ok,
        matched: message.matched,
        ...(message.positive !== undefined ? { positive: message.positive } : {}),
        ...(message.baseline !== undefined ? { baseline: message.baseline } : {}),
        ...(message.detail !== undefined ? { detail: message.detail } : {}),
        ...(message.error !== undefined ? { error: message.error } : {}),
      });
      return;
    case "context.compact.response":
      resolveAutonomyWait(ctx.autonomyWaits.contextCompact, message.requestId, {
        ok: message.ok,
        ...(message.structured ? { structured: message.structured } : {}),
        ...(message.error ? { error: message.error } : {}),
      });
      return;
    case "memory.extract.response":
      resolveAutonomyWait(ctx.autonomyWaits.memoryExtract, message.requestId, {
        ok: message.ok,
        candidates: Array.isArray(message.candidates) ? message.candidates : [],
        ...(message.error ? { error: message.error } : {}),
      });
      return;
    case "memory.dream.response":
      resolveAutonomyWait(ctx.autonomyWaits.memoryDream, message.requestId, {
        ok: message.ok,
        learned: Array.isArray(message.learned) ? message.learned : [],
        outdated: Array.isArray(message.outdated) ? message.outdated : [],
        ideas: Array.isArray(message.ideas) ? message.ideas : [],
        ...(message.error ? { error: message.error } : {}),
      });
      return;
    case "pong":
      return onPong();
  }
}
