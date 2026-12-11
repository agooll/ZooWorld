import type {
  ApprovalDescriptor,
  ApprovalGrantScope,
  BrowserSessionState,
  DaemonToCloud,
  RoomSmartDecision,
} from "../../../packages/protocol/src/index.ts";
import { asNumber, asString } from "./do-utils.ts";
import { evaluateApprovalPolicy } from "./permissions-policy.ts";
import { redactText } from "./trace.ts";
import { isTurboWorkspaceEdit, isTurboWorkspaceSearch } from "./turbo-tools.ts";
import type { WsEnvelope } from "./ws-context.ts";

const APPROVAL_TTL_MS = 10 * 60_000;

export function onDaemonHello(env: WsEnvelope, message: Extract<DaemonToCloud, { type: "daemon.hello" }>): void {
  const { ctx, daemonId, connectionEpoch } = env;
  const helloKey = `daemon:${daemonId}:helloEpoch`;
  const instanceKey = `daemon:${daemonId}:instanceId`;
  const nonceKey = `daemon:${daemonId}:connectionNonce`;
  const repeat = asNumber(ctx.metaGet(helloKey), -1) === connectionEpoch;
  const info = message.daemonCapabilities ?? {};
  const tags = ctx.normalizeCapabilityTags(message.capabilities ?? [], info);
  ctx.sql.exec(
    `UPDATE daemons SET name = COALESCE(?, name), capabilities_json = ?, capability_tags = ?, status = 'online',
       device_id = ?, cwd = ?, instance_id = ?, client_instance_id = ?, last_heartbeat_at = ?, last_seen_at = ?, updated_at = ?
     WHERE daemon_id = ?`,
    typeof message.daemonId === "string" && message.daemonId.trim() ? message.daemonId.trim().slice(0, 80) : null,
    JSON.stringify(info),
    JSON.stringify(tags),
    message.deviceId,
    message.cwd,
    message.instanceId ?? null,
    message.clientInstanceId ?? null,
    Date.now(),
    Date.now(),
    Date.now(),
    daemonId,
  );
  if (!repeat) {
    ctx.metaSet(instanceKey, message.instanceId ?? null);
    ctx.metaSet(nonceKey, message.connectionNonce ?? null);
    ctx.metaSet(helloKey, connectionEpoch);
    ctx.metaSet(`daemon:${daemonId}:capabilities`, message.capabilities ?? []);
    ctx.sql.exec("UPDATE daemons SET configured_api_profiles_json = NULL WHERE daemon_id = ?", daemonId);
  }
  ctx.sendToDaemon({
    type: "api.profiles.sync",
    workerInstanceId: ctx.workerInstanceId(),
    profiles: ctx.allApiProfiles(),
  }, { daemonId, connectionEpoch });
  if (daemonId === ctx.primaryDaemonId()) {
    ctx.sendToDaemon({
      type: "routines.sync",
      folders: ctx.folderWatchRules(),
    }, { daemonId, connectionEpoch });
    ctx.sendToDaemon({
      type: "email.sync",
      rules: ctx.emailPollRules(),
    }, { daemonId, connectionEpoch });
    ctx.sendToDaemon({
      type: "browser.config.sync",
      config: ctx.userSettings().browserConfig ?? { profileMode: "ephemeral", spaceId: "default" },
    }, { daemonId, connectionEpoch });
  }
  if (daemonId === ctx.primaryDaemonId()) {
    ctx.metaSet("models", message.models);
    ctx.metaSet("defaultModel", message.defaultModel);
    ctx.metaSet("acpModelsDaemonId", daemonId);
    ctx.metaSet("acpEngines", publicAcpRegistry(message.acpEngines));
    ctx.metaSet("daemon", { deviceId: message.deviceId, cwd: message.cwd, lastSeenAt: Date.now(), generation: connectionEpoch });
  }
  ctx.publish("engine.updated", { engine: ctx.engine() });
  ctx.publish("daemon.status", { daemon: ctx.daemonStatus() });
  const updated = ctx.daemonInfo(daemonId);
  if (updated) ctx.publish("daemon.upsert", { daemon: updated });
  if (!repeat) {
    ctx.reconcileOrphanedWork(daemonId, connectionEpoch);
    ctx.dispatchUnblockedQueuedThreads();
    void ctx.resumeGoals();
    void ctx.replayWaitingDaemonRoutines?.();
    void ctx.scheduleAlarm?.();
  }
}

export function onDaemonHeartbeat(env: WsEnvelope, _message: Extract<DaemonToCloud, { type: "daemon.heartbeat" }>): void {
  const { ctx, daemonId } = env;
  ctx.touchDaemon(daemonId, { heartbeat: true });
  const current = ctx.daemonRow(daemonId);
  if (current && asString(current.status) === "offline") {
    ctx.sql.exec("UPDATE daemons SET status = 'online', updated_at = ? WHERE daemon_id = ?", Date.now(), daemonId);
    const info = ctx.daemonInfo(daemonId);
    if (info) ctx.publish("daemon.upsert", { daemon: info });
  }
  ctx.publish("daemon.status", { daemon: ctx.daemonStatus() });
}

export function onDaemonModels(env: WsEnvelope, message: Extract<DaemonToCloud, { type: "daemon.models" }>): void {
  const { ctx, daemonId } = env;
  if (daemonId === ctx.primaryDaemonId()) {
    ctx.metaSet("models", message.models);
    ctx.metaSet("defaultModel", message.defaultModel);
    ctx.metaSet("acpModelsDaemonId", daemonId);
    ctx.metaSet("acpEngines", publicAcpRegistry(message.acpEngines));
    ctx.publish("engine.updated", { engine: ctx.engine() });
  }
}

export function onDaemonApiProfiles(env: WsEnvelope, message: Extract<DaemonToCloud, { type: "daemon.api_profiles" }>): void {
  const { ctx, daemonId, connectionEpoch } = env;
  if (message.workerInstanceId !== ctx.workerInstanceId()) return;
  const normalized = ctx.parseConfiguredApiProfiles(JSON.stringify(Array.isArray(message.profiles) ? message.profiles : []));
  ctx.sql.exec(
    "UPDATE daemons SET configured_api_profiles_json = ?, updated_at = ? WHERE daemon_id = ? AND connection_epoch = ?",
    JSON.stringify(normalized),
    Date.now(),
    daemonId,
    connectionEpoch,
  );
  ctx.syncDefaultBotsToApiModel?.();
  const info = ctx.daemonInfo(daemonId);
  if (info) ctx.publish("daemon.upsert", { daemon: info });
  ctx.publish("engine.updated", { engine: ctx.engine() });
}

export function onTurnEvent(env: WsEnvelope, message: Extract<DaemonToCloud, { type: "turn.event" }>): void {
  const { ctx, daemonId, connectionEpoch } = env;
  if (ctx.handleBotTaskDaemonEvent(message.turnId, message.event, { daemonId, connectionEpoch })) return;
  ctx.applyDaemonEvent(message.turnId, message.event, { daemonId, connectionEpoch });
}

export function onApprovalAck(env: WsEnvelope, message: Extract<DaemonToCloud, { type: "approval.ack" }>): void {
  env.ctx.handleApprovalAck(message, env.daemonId);
}

export function onToolCall(env: WsEnvelope, message: Extract<DaemonToCloud, { type: "tool.call" }>): void {
  env.ctx.handleToolCall(message, { daemonId: env.daemonId, connectionEpoch: env.connectionEpoch });
}

export function onModelConfigResponse(env: WsEnvelope, message: Extract<DaemonToCloud, { type: "model.config.response" }>): void {
  const pending = env.ctx.modelConfigWaits.get(message.requestId);
  if (!pending) return;
  env.ctx.modelConfigWaits.delete(message.requestId);
  clearTimeout(pending.timer);
  pending.resolve(message);
}

export function onApiProfileTestResponse(env: WsEnvelope, message: Extract<DaemonToCloud, { type: "api.profile.test.response" }>): void {
  const pending = env.ctx.apiProfileTestWaits.get(message.requestId);
  if (!pending) return;
  env.ctx.apiProfileTestWaits.delete(message.requestId);
  clearTimeout(pending.timer);
  pending.resolve(message);
}

export function onApiProfileModelsResponse(env: WsEnvelope, message: Extract<DaemonToCloud, { type: "api.profile.models.response" }>): void {
  const pending = env.ctx.apiProfileModelsWaits.get(message.requestId);
  if (!pending || pending.daemonId !== env.daemonId || pending.connectionEpoch !== env.connectionEpoch) return;
  env.ctx.apiProfileModelsWaits.delete(message.requestId);
  clearTimeout(pending.timer);
  pending.resolve(message);
}

export function onTurnEnd(env: WsEnvelope, message: Extract<DaemonToCloud, { type: "turn.end" }>): void {
  const binding = { daemonId: env.daemonId, connectionEpoch: env.connectionEpoch };
  if (env.ctx.handleBotTaskTurnEnd(message, binding)) return;
  env.ctx.handleTurnEnd(message, binding);
}

export function onGoalVerifyResponse(env: WsEnvelope, message: Extract<DaemonToCloud, { type: "goal.verify.response" }>): void {
  env.ctx.handleVerifyResponse(message, env.socket);
}

export function onGoalWorkspaceResponse(env: WsEnvelope, message: Extract<DaemonToCloud, { type: "goal.workspace.response" }>): void {
  env.ctx.handleWorkspaceResponse(message, env.socket);
}

export function onWorkspaceDiffResponse(env: WsEnvelope, message: Extract<DaemonToCloud, { type: "workspace.diff.response" }>): void {
  const pending = env.ctx.workspaceDiffWaits.get(message.requestId);
  if (!pending) return;
  env.ctx.workspaceDiffWaits.delete(message.requestId);
  clearTimeout(pending.timer);
  pending.resolve({
    cwd: message.cwd,
    isGitRepo: message.isGitRepo,
    files: Array.isArray(message.files) ? message.files : [],
    ...(Array.isArray(message.commits) ? { commits: message.commits } : {}),
    ...(message.error ? { error: message.error } : {}),
  });
}

export function onWorkspaceRevertResponse(env: WsEnvelope, message: Extract<DaemonToCloud, { type: "workspace.revert.response" }>): void {
  const pending = env.ctx.workspaceRevertWaits.get(message.requestId);
  if (!pending) return;
  env.ctx.workspaceRevertWaits.delete(message.requestId);
  clearTimeout(pending.timer);
  pending.resolve({
    ok: message.ok,
    filePath: message.filePath,
    ...(message.error ? { error: message.error } : {}),
  });
}

export function onWorkspaceCommitResponse(env: WsEnvelope, message: Extract<DaemonToCloud, { type: "workspace.commit.response" }>): void {
  const pending = env.ctx.workspaceCommitWaits.get(message.requestId);
  if (!pending) return;
  env.ctx.workspaceCommitWaits.delete(message.requestId);
  clearTimeout(pending.timer);
  pending.resolve({
    ok: message.ok,
    ...(message.hash ? { hash: message.hash } : {}),
    ...(message.summary ? { summary: message.summary } : {}),
    ...(message.error ? { error: message.error } : {}),
  });
}

export function onWorkspaceChecksResponse(env: WsEnvelope, message: Extract<DaemonToCloud, { type: "workspace.checks.response" }>): void {
  const pending = env.ctx.workspaceChecksWaits.get(message.requestId);
  if (!pending) return;
  env.ctx.workspaceChecksWaits.delete(message.requestId);
  clearTimeout(pending.timer);
  pending.resolve({
    cwd: message.cwd,
    ok: message.ok,
    passed: message.passed,
    results: Array.isArray(message.results) ? message.results : [],
    ...(message.error ? { error: message.error } : {}),
  });
}

export function onExternalSessionsResponse(env: WsEnvelope, message: Extract<DaemonToCloud, { type: "external.sessions.response" }>): void {
  const pending = env.ctx.externalSessionsWaits.get(message.requestId);
  if (!pending) return;
  env.ctx.externalSessionsWaits.delete(message.requestId);
  clearTimeout(pending.timer);
  pending.resolve({
    sessions: Array.isArray(message.sessions) ? message.sessions : [],
    ...(message.error ? { error: message.error } : {}),
  });
}

export function onExternalSessionReadResponse(env: WsEnvelope, message: Extract<DaemonToCloud, { type: "external.session.read.response" }>): void {
  const pending = env.ctx.externalSessionReadWaits.get(message.requestId);
  if (!pending) return;
  env.ctx.externalSessionReadWaits.delete(message.requestId);
  clearTimeout(pending.timer);
  pending.resolve({
    ok: message.ok,
    ...(message.title ? { title: message.title } : {}),
    ...(message.source ? { source: message.source } : {}),
    ...(message.cwd ? { cwd: message.cwd } : {}),
    ...(Array.isArray(message.messages) ? { messages: message.messages } : {}),
    ...(message.error ? { error: message.error } : {}),
  });
}

export function onGoalDraftResponse(env: WsEnvelope, message: Extract<DaemonToCloud, { type: "goal.draft.response" }>): void {
  const pending = env.ctx.goalDraftWaits.get(message.requestId);
  if (!pending) return;
  env.ctx.goalDraftWaits.delete(message.requestId);
  clearTimeout(pending.timer);
  pending.resolve({
    ok: message.ok,
    source: message.source,
    ...(message.draft ? { draft: message.draft } : {}),
    ...(message.error ? { error: message.error } : {}),
  });
}

export function onRoomDecideResponse(env: WsEnvelope, message: Extract<DaemonToCloud, { type: "room.decide.response" }>): void {
  const pending = env.ctx.roomDecideWaits.get(message.requestId);
  if (!pending) return;
  env.ctx.roomDecideWaits.delete(message.requestId);
  clearTimeout(pending.timer);
  pending.resolve(message.ok && message.decision ? (message.decision as RoomSmartDecision) : null);
}

export function onBrowserSessionUpdate(env: WsEnvelope, message: Extract<DaemonToCloud, { type: "browser.session.update" }>): void {
  const turn = env.ctx.turn(message.turnId);
  const rawThreadId = message.session.threadId;
  if (turn) {
    const isRemote = typeof message.session.lastAction === "string" && message.session.lastAction.startsWith("remote_");
    const exactMatch = turn.daemonId === env.daemonId && turn.connectionEpoch === env.connectionEpoch;
    const primaryRemote = isRemote && env.daemonId === env.ctx.primaryDaemonId();
    if (!exactMatch && !primaryRemote) return;
    const enriched: BrowserSessionState = {
      ...message.session,
      turnId: turn.id,
      threadId: turn.threadId,
    };
    env.ctx.browserSessions.set(turn.threadId, enriched);
    env.ctx.publish("browser.session.upsert", { session: enriched }, false);
    return;
  }
  if (!rawThreadId || env.daemonId !== env.ctx.primaryDaemonId()) return;
  const thread = env.ctx.thread(rawThreadId);
  const isPreviewScope = rawThreadId === "__default__" || (typeof message.turnId === "string" && message.turnId.startsWith("preview:"));
  if (!thread && !isPreviewScope) return;
  const scopeId = thread?.id ?? rawThreadId;
  const enriched: BrowserSessionState = {
    ...message.session,
    turnId: message.turnId,
    threadId: scopeId,
  };
  env.ctx.browserSessions.set(scopeId, enriched);
  env.ctx.publish("browser.session.upsert", { session: enriched }, false);
}

export function onEcosystemDiscoverResponse(env: WsEnvelope, message: Extract<DaemonToCloud, { type: "ecosystem.discover.response" }>): void {
  const pending = env.ctx.ecosystemDiscoverWaits.get(message.requestId);
  if (!pending) return;
  env.ctx.ecosystemDiscoverWaits.delete(message.requestId);
  clearTimeout(pending.timer);
  pending.resolve({
    result: message.result,
    ...(message.error ? { error: message.error } : {}),
  });
}

export function onEmailInbound(env: WsEnvelope, message: Extract<DaemonToCloud, { type: "email.inbound" }>): void {
  if (env.daemonId !== env.ctx.primaryDaemonId()) return;
  void env.ctx.handleDaemonEmailInbound({
    channelId: message.channelId,
    emails: Array.isArray(message.emails) ? message.emails : [],
    maxUid: message.maxUid,
  }).catch(() => {});
}

export function onEmailTestResponse(env: WsEnvelope, message: Extract<DaemonToCloud, { type: "email.test.response" }>): void {
  const pending = env.ctx.emailTestWaits.get(message.requestId);
  if (!pending) return;
  env.ctx.emailTestWaits.delete(message.requestId);
  clearTimeout(pending.timer);
  pending.resolve({
    ok: message.ok,
    message: message.message,
    ...(message.error ? { error: message.error } : {}),
  });
}

export function onEmailSendResult(env: WsEnvelope, message: Extract<DaemonToCloud, { type: "email.send.result" }>): void {
  env.ctx.handleDaemonEmailSendResult({
    deliveryId: message.deliveryId,
    channelId: message.channelId,
    ok: message.ok,
    ...(message.error ? { error: message.error } : {}),
  });
}

export function onRoutineFolderTriggered(
  env: WsEnvelope,
  message: Extract<DaemonToCloud, { type: "routine.folder.triggered" }>,
): void {
  if (env.daemonId !== env.ctx.primaryDaemonId()) return;
  env.ctx.triggerFolderRoutine({
    routineId: message.routineId,
    watchPath: message.watchPath,
    events: Array.isArray(message.events) ? message.events : [],
    triggeredAt: message.triggeredAt,
  });
}

export function onPong(): void {
  // heartbeat reply has no side effect beyond touchDaemon in the dispatcher
}

export function publicAcpRegistry(engines: import("../../../packages/protocol/src/index.ts").AcpEngineInfo[] | undefined) {
  if (!Array.isArray(engines)) return [];
  return engines.flatMap((engine) => {
    if (!engine || typeof engine.id !== "string" || typeof engine.name !== "string") return [];
    const { id, name, enabled, builtIn, detected, version, models, error, capabilities } = engine;
    return [{ id, name, enabled, builtIn, detected, version, models, error, ...(capabilities ? { capabilities } : {}) }];
  });
}
