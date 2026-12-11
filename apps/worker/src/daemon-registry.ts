import type {
  AcpEngineInfo,
  CloudToDaemon,
  ConfiguredApiProfileStatus,
  DaemonCapabilities,
  DaemonInfo,
  DaemonStatus,
  GoalInfo,
  GoalStepInfo,
  ServerEvent,
  TurnInfo,
} from "../../../packages/protocol/src/index.ts";
import { ACTIVE_TURNS, TERMINAL_GOALS, asNumber, asString, jsonResponse, type FinishTurnOptions, type Row } from "./do-utils.ts";
import type { Env } from "./index.ts";

/** P5：执行机心跳容忍窗口；超时只标记离线并阻塞步骤，绝不自动跨机重派。 */
export const DAEMON_HEARTBEAT_TIMEOUT_MS = 30_000;
/** P5：超过该阈值视为未知副作用，进入人工介入。 */
export const DAEMON_LOST_REASON = "DAEMON_LOST_UNCERTAIN_STATE";

export interface DaemonRegistryHost {
  ctx: DurableObjectState;
  env: Env;
  sql: SqlStorage;
  query<T extends Row>(text: string, ...values: unknown[]): T[];
  one<T extends Row>(text: string, ...values: unknown[]): T | undefined;
  runTx<T>(fn: () => T): T;
  metaGet(key: string): unknown;
  publish(kind: ServerEvent["kind"], payload: Record<string, unknown>, persist?: boolean): void;
  onlineDaemonRows(): Row[];
  parseConfiguredApiProfiles(raw: unknown): ConfiguredApiProfileStatus[];
  publishBotTask(taskId: string): void;
  goal(id: string): GoalInfo | undefined;
  goalStep(id: string): GoalStepInfo | undefined;
  collectTurnRiskEvidence(turnId: string, options?: { step?: GoalStepInfo; receiptStatus?: string }): { reasons: string[]; evidenceKeys: string[] };
  recordAttemptRisk(
    goalId: string,
    stepId: string,
    attempt: number,
    turnId: string | undefined,
    reasons: string[],
    options?: { evidenceKeys?: string[]; bumpGoalVersion?: boolean },
  ): void;
  updateGoalFields(goalId: string, fields: Record<string, string | number | null>): void;
  recordGoalEvent(goalId: string, stepId: string | undefined, kind: string, payload: Record<string, unknown>): void;
  publishGoal(goalId: string): void;
  turn(turnId: string): TurnInfo | undefined;
  finishTurn(
    turnId: string,
    status: "completed" | "failed" | "cancelled",
    error?: string,
    sessionId?: string,
    options?: FinishTurnOptions,
    dispatchNext?: boolean,
  ): void;
}

export function daemonStatus(host: DaemonRegistryHost): DaemonStatus {
  const primaryId = primaryDaemonId(host);
  const primary = primaryId ? daemonInfo(host, primaryId) : undefined;
  const online = host.ctx.getWebSockets("daemon").some((socket) => socket.readyState === WebSocket.OPEN);
  return {
    online: online || Boolean(primary),
    ...(primary?.deviceId ? { deviceId: primary.deviceId } : {}),
    ...(primary?.cwd ? { cwd: primary.cwd } : {}),
    ...(primary?.lastSeenAt ? { lastSeenAt: primary.lastSeenAt } : {}),
    daemons: listDaemons(host),
  };
}

export function listAcpEngines(host: DaemonRegistryHost): AcpEngineInfo[] {
  const reported = host.metaGet("acpEngines");
  if (host.metaGet("acpModelsDaemonId") !== primaryDaemonId(host)) return [];
  return Array.isArray(reported) ? reported as AcpEngineInfo[] : [];
}

export function refreshAcpEngines(host: DaemonRegistryHost): Response {
  let delivered = false;
  for (const row of host.onlineDaemonRows()) {
    const daemonId = asString(row.daemon_id);
    const connectionEpoch = asNumber(row.connection_epoch);
    if (!daemonId || !connectionEpoch) continue;
    if (sendToDaemon(host, { type: "acp.engines.refresh" }, { daemonId, connectionEpoch })) {
      delivered = true;
    }
  }
  if (!delivered) {
    return jsonResponse({ error: "没有在线执行端，无法重新探测 ACP 与模型", code: "DAEMON_OFFLINE" }, 503);
  }
  return jsonResponse({ ok: true });
}

/**
 * P5：按执行机定向发送，绝不再取 sockets[0]。
 * 兼容旧调用：传入数字时按该连接代次反查执行机；省略目标时使用主执行机。
 */
export function sendToDaemon(
  host: DaemonRegistryHost,
  message: CloudToDaemon,
  target?: number | { daemonId?: string; connectionEpoch?: number },
): boolean {
  const wanted = typeof target === "number" ? { connectionEpoch: target } : target;
  const daemonId = wanted?.daemonId ?? (wanted?.connectionEpoch === undefined ? undefined : daemonIdForEpoch(host, wanted.connectionEpoch))
    ?? primaryDaemonId(host);
  if (!daemonId) return false;
  const epoch = wanted?.connectionEpoch;
  const sockets = socketsForDaemon(host, daemonId).filter((socket) => {
    if (socket.readyState !== WebSocket.OPEN) return false;
    const attachment = socketAttachment(socket);
    return attachment?.daemonId === daemonId && (epoch === undefined || attachment.connectionEpoch === epoch);
  });
  if (sockets.length === 0) return false;
  try {
    sockets[0]!.send(JSON.stringify(message));
    return true;
  } catch {
    return false;
  }
}

export function socketsForDaemon(host: DaemonRegistryHost, daemonId: string): WebSocket[] {
  const tagged = host.ctx.getWebSockets(`daemon:${daemonId}`);
  if (tagged.length > 0) return tagged;
  // 兼容迁移期：早期连接只打了 "daemon" 标签，用 attachment 再筛一次。
  return host.ctx.getWebSockets("daemon").filter((socket) => socketAttachment(socket)?.daemonId === daemonId);
}

export function daemonIdForEpoch(host: DaemonRegistryHost, connectionEpoch: number): string | undefined {
  const row = host.one<Row>("SELECT daemon_id FROM daemons WHERE connection_epoch = ? AND status <> 'offline' ORDER BY updated_at DESC", connectionEpoch);
  if (row) return asString(row.daemon_id);
  const primary = primaryDaemonId(host);
  return primary;
}

export function connectDaemon(host: DaemonRegistryHost, request: Request): Response {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    return jsonResponse({ error: "WebSocket required" }, 426);
  }
  const url = new URL(request.url);
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "")
    ?? "";
  if (token !== (host.env.DAEMON_TOKEN || "dev-token")) {
    return jsonResponse({ error: "Invalid daemon token" }, 401);
  }
  // P5：执行机身份来自握手参数；旧客户端没有时归入兼容的 local。
  const rawDaemonId = url.searchParams.get("daemonId") ?? request.headers.get("x-aster-daemon-id") ?? "local";
  const daemonId = rawDaemonId.trim().slice(0, 80);
  if (!/^[a-zA-Z0-9._:-]{1,80}$/.test(daemonId)) {
    return jsonResponse({ error: "daemonId 无效", code: "INVALID_DAEMON_ID" }, 400);
  }
  const clientInstanceId = (url.searchParams.get("clientInstanceId") ?? request.headers.get("x-aster-client-instance") ?? "").slice(0, 120);
  const existing = host.one<Row>("SELECT * FROM daemons WHERE daemon_id = ?", daemonId);
  const connectionEpoch = asNumber(existing?.connection_epoch, 0) + 1;
  const now = Date.now();
  // 只递增本执行机的连接代次；其他执行机的在线状态和代次不受影响。
  host.sql.exec(
    `INSERT INTO daemons(daemon_id, name, capabilities_json, capability_tags, status, connection_epoch,
       connected_at, last_heartbeat_at, last_seen_at, device_id, cwd, instance_id, client_instance_id, updated_at)
     VALUES (?, ?, '{}', '[]', 'online', ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)
     ON CONFLICT(daemon_id) DO UPDATE SET
       status = 'online', connection_epoch = excluded.connection_epoch,
       connected_at = excluded.connected_at, last_heartbeat_at = excluded.last_heartbeat_at,
       last_seen_at = excluded.last_seen_at, client_instance_id = excluded.client_instance_id,
       configured_api_profiles_json = NULL,
       updated_at = excluded.updated_at`,
    daemonId,
    asString(existing?.name, daemonId),
    connectionEpoch,
    now,
    now,
    now,
    clientInstanceId || null,
    now,
  );
  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair);
  host.ctx.acceptWebSocket(server, ["daemon", `daemon:${daemonId}`]);
  server.serializeAttachment({ daemonId, connectionEpoch, connectedAt: now });
  const info = daemonInfo(host, daemonId);
  if (info) host.publish("daemon.upsert", { daemon: info });
  host.publish("daemon.status", { daemon: daemonStatus(host) });
  return new Response(null, { status: 101, webSocket: client });
}

export function socketAttachment(socket: WebSocket): { daemonId: string; connectionEpoch: number } | undefined {
  try {
    const attachment = socket.deserializeAttachment() as { daemonId?: unknown; connectionEpoch?: unknown; generation?: unknown } | null;
    if (!attachment) return undefined;
    if (typeof attachment.daemonId === "string" && typeof attachment.connectionEpoch === "number") {
      return { daemonId: attachment.daemonId, connectionEpoch: attachment.connectionEpoch };
    }
    // 迁移期旧连接：只有 generation，归到 local。
    if (typeof attachment.generation === "number") {
      return { daemonId: "local", connectionEpoch: attachment.generation };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function socketGeneration(socket: WebSocket): number | undefined {
  return socketAttachment(socket)?.connectionEpoch;
}

export function daemonRow(host: DaemonRegistryHost, daemonId: string): Row | undefined {
  return host.one<Row>("SELECT * FROM daemons WHERE daemon_id = ?", daemonId);
}

export function daemonInfo(host: DaemonRegistryHost, daemonId: string): DaemonInfo | undefined {
  const row = daemonRow(host, daemonId);
  return row ? daemonInfoFromRow(host, row) : undefined;
}

export function daemonInfoFromRow(host: DaemonRegistryHost, row: Row): DaemonInfo {
  let capabilities: DaemonCapabilities = {};
  try {
    const parsed = JSON.parse(asString(row.capabilities_json, "{}")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) capabilities = parsed as DaemonCapabilities;
  } catch { /* 保留空能力 */ }
  return {
    daemonId: asString(row.daemon_id),
    name: asString(row.name, asString(row.daemon_id)),
    capabilities,
    status: asString(row.status, "offline") as DaemonInfo["status"],
    connectionEpoch: asNumber(row.connection_epoch),
    ...(row.connected_at === null || row.connected_at === undefined ? {} : { connectedAt: asNumber(row.connected_at) }),
    ...(row.last_heartbeat_at === null || row.last_heartbeat_at === undefined ? {} : { lastHeartbeatAt: asNumber(row.last_heartbeat_at) }),
    ...(row.last_seen_at === null || row.last_seen_at === undefined ? {} : { lastSeenAt: asNumber(row.last_seen_at) }),
    ...(row.device_id ? { deviceId: asString(row.device_id) } : {}),
    ...(row.cwd ? { cwd: asString(row.cwd) } : {}),
    ...(row.instance_id ? { instanceId: asString(row.instance_id) } : {}),
    ...(row.client_instance_id ? { clientInstanceId: asString(row.client_instance_id) } : {}),
    ...(asString(row.status, "offline") !== "offline" && row.configured_api_profiles_json
      ? { configuredApiProfiles: host.parseConfiguredApiProfiles(row.configured_api_profiles_json) }
      : {}),
  };
}

export function listDaemons(host: DaemonRegistryHost): DaemonInfo[] {
  return host.query<Row>(
    "SELECT * FROM daemons ORDER BY CASE WHEN daemon_id = 'local' THEN 0 ELSE 1 END, updated_at DESC",
  ).map((row) => daemonInfoFromRow(host, row));
}

/** 主执行机：优先 local，其次最早连接的在线执行机。 */
export function primaryDaemonId(host: DaemonRegistryHost): string | undefined {
  const row = host.one<Row>(
    `SELECT daemon_id FROM daemons WHERE status <> 'offline'
     ORDER BY CASE WHEN daemon_id = 'local' THEN 0 ELSE 1 END, connected_at ASC LIMIT 1`,
  );
  return row ? asString(row.daemon_id) : undefined;
}

export function currentDaemonGeneration(host: DaemonRegistryHost): number | undefined {
  const daemonId = primaryDaemonId(host);
  if (!daemonId) return undefined;
  const row = daemonRow(host, daemonId);
  return row ? asNumber(row.connection_epoch) : undefined;
}

export function activeDaemonGenerations(host: DaemonRegistryHost): number[] {
  return host.query<Row>("SELECT connection_epoch FROM daemons WHERE status <> 'offline'")
    .map((row) => asNumber(row.connection_epoch));
}

export function daemonCapabilities(host: DaemonRegistryHost, daemonId?: string): string[] {
  const target = daemonId ?? primaryDaemonId(host);
  if (!target) return [];
  const row = daemonRow(host, target);
  if (!row) return [];
  try {
    const parsed = JSON.parse(asString(row.capability_tags, "[]")) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export function daemonSupports(host: DaemonRegistryHost, capability: string, daemonId?: string): boolean {
  return daemonCapabilities(host, daemonId).includes(capability);
}

/** 是否有任一在线执行机声明该能力（用于模型目录里的可选后端标签）。 */
export function anyOnlineDaemonSupports(host: DaemonRegistryHost, capability: string): boolean {
  return host.onlineDaemonRows().some((row) => {
    try {
      const parsed = JSON.parse(asString(row.capability_tags, "[]")) as unknown;
      return Array.isArray(parsed) && parsed.includes(capability);
    } catch {
      return false;
    }
  });
}

/**
 * P5：按步骤能力要求选择执行机；required 为空时用主执行机。
 * 支持 "os:linux" / "platform:win32" 形式与任意自定义标签；无匹配返回 undefined。
 */
export function resolveDaemonForStep(
  host: DaemonRegistryHost,
  required: string[] | undefined,
): { daemonId: string; connectionEpoch: number } | undefined {
  const rows = host.query<Row>("SELECT * FROM daemons WHERE status <> 'offline' ORDER BY connected_at ASC");
  if (rows.length === 0) return undefined;
  const wanted = (required ?? []).map((item) => item.toLowerCase()).filter(Boolean);
  const matches = (row: Row): boolean => {
    if (wanted.length === 0) return true;
    const info = daemonInfoFromRow(host, row);
    let tags: string[] = [];
    try {
      const parsed = JSON.parse(asString(row.capability_tags, "[]")) as unknown;
      tags = Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
    } catch { tags = []; }
    const values = new Set<string>([
      ...tags.map((item) => item.toLowerCase()),
      ...(info.capabilities.os ? [`os:${String(info.capabilities.os).toLowerCase()}`] : []),
      ...(info.capabilities.platform ? [`platform:${String(info.capabilities.platform).toLowerCase()}`] : []),
      ...(info.capabilities.arch ? [`arch:${String(info.capabilities.arch).toLowerCase()}`] : []),
      ...(info.capabilities.toolsets ?? []).map((item) => `toolset:${item.toLowerCase()}`),
    ]);
    return wanted.every((item) => values.has(item));
  };
  const chosen = rows.find(matches);
  if (!chosen) return undefined;
  return { daemonId: asString(chosen.daemon_id), connectionEpoch: asNumber(chosen.connection_epoch) };
}

export function touchDaemon(host: DaemonRegistryHost, daemonId: string, patch: { heartbeat?: boolean } = {}): void {
  const now = Date.now();
  // 任何入站消息都证明连接仍然活着；心跳字段同时用于超时判定。
  host.sql.exec(
    "UPDATE daemons SET last_heartbeat_at = ?, last_seen_at = ?, updated_at = ? WHERE daemon_id = ?",
    now, now, now, daemonId,
  );
  void patch;
}

/** P5：心跳超时把执行机置为 offline；运行中的步骤交给调用方按未知副作用处理。 */
export function markDaemonOffline(host: DaemonRegistryHost, daemonId: string): void {
  const now = Date.now();
  host.sql.exec("UPDATE daemons SET status = 'offline', configured_api_profiles_json = NULL, updated_at = ? WHERE daemon_id = ?", now, daemonId);
  const info = daemonInfo(host, daemonId);
  if (info) host.publish("daemon.upsert", { daemon: info });
}

/**
 * P5：alarm 周期性扫描心跳。只能证明“连接与心跳消失”，不能证明执行已停止，
 * 因此步骤进入 blocked + cancellation_requested，绝不自动迁移到其他执行机。
 */
export function sweepDaemonHeartbeats(host: DaemonRegistryHost, now = Date.now()): void {
  const rows = host.query<Row>("SELECT * FROM daemons WHERE status <> 'offline'");
  for (const row of rows) {
    const daemonId = asString(row.daemon_id);
    const last = asNumber(row.last_heartbeat_at ?? row.last_seen_at ?? row.connected_at, 0);
    if (now - last <= DAEMON_HEARTBEAT_TIMEOUT_MS) continue;
    // 只有声明了应用层心跳能力的执行机才由心跳超时判离线；旧 daemon 仍按连接关闭处理。
    let tags: string[] = [];
    try {
      const parsed = JSON.parse(asString(row.capability_tags, "[]")) as unknown;
      tags = Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
    } catch { tags = []; }
    if (!tags.includes("daemon.heartbeat.v1")) continue;
    markDaemonOffline(host, daemonId);
    handleDaemonLost(host, daemonId);
    host.publish("daemon.status", { daemon: daemonStatus(host) });
  }
}

export function handleDaemonLost(host: DaemonRegistryHost, daemonId: string): void {
  // C3：执行机失联时子任务按“提示词是否已提交”收敛；queued 任务等待 10 分钟超时，不自动迁移。
  const nowBot = Date.now();
  for (const task of host.query<Row>(
    "SELECT * FROM bot_tasks WHERE daemon_id = ? AND status IN ('running','cancelling')",
    daemonId,
  )) {
    const taskId = asString(task.id);
    const submitted = asNumber(task.prompt_submitted) === 1;
    host.sql.exec(
      submitted
        ? "UPDATE bot_tasks SET status = 'result_unknown', error_code = 'CHILD_RESULT_UNKNOWN', error_text = ?, ended_at = ?, updated_at = ? WHERE id = ? AND status IN ('running','cancelling')"
        : "UPDATE bot_tasks SET status = 'failed', error_code = 'TARGET_RESTART_BEFORE_PROMPT', error_text = ?, ended_at = ?, updated_at = ? WHERE id = ? AND status IN ('running','cancelling')",
      submitted ? "执行机失联，子轮结果未知；不会自动重试" : "执行机失联，子轮未提交提示词；不会自动重试",
      nowBot,
      nowBot,
      taskId,
    );
    if (task.child_turn_id) {
      const childTurnId = asString(task.child_turn_id);
      host.sql.exec("UPDATE turns SET status = 'failed', error = ?, ended_at = ? WHERE id = ? AND status IN ('queued','running')", "执行机失联", nowBot, childTurnId);
      host.sql.exec("UPDATE threads SET active_turn_id = NULL WHERE active_turn_id = ?", childTurnId);
    }
    host.publishBotTask(taskId);
  }
  const rows = host.query<Row>(
    `SELECT id, goal_id, turn_id FROM goal_steps
     WHERE daemon_id = ? AND status IN ('running','waiting_approval','verifying')`,
    daemonId,
  );
  for (const row of rows) {
    const stepId = asString(row.id);
    const goalId = asString(row.goal_id);
    const goal = host.goal(goalId);
    const step = host.goalStep(stepId);
    if (!goal || !step || TERMINAL_GOALS.includes(goal.status)) continue;
    const now = Date.now();
    const turnEvidence = step.turnId
      ? host.collectTurnRiskEvidence(step.turnId, { step })
      : { reasons: [] as string[], evidenceKeys: [] as string[] };
    const lostAttempt = Math.max(1, step.attempt);
    host.runTx(() => {
      host.sql.exec(
        `UPDATE goal_steps SET cancellation_requested = 1, status = 'blocked', failure_class = 'unknown',
           error = ?, reviewed_attempt = NULL, review_decision = NULL, reviewed_at = NULL, reviewed_specs_digest = NULL,
           ended_at = ?, updated_at = ? WHERE id = ?`,
        `${DAEMON_LOST_REASON}: 执行机 ${daemonId} 心跳超时，结果未知，禁止自动跨机重派`,
        now, now, stepId,
      );
      host.recordAttemptRisk(
        goalId, stepId, lostAttempt, step.turnId,
        ["daemon_lost_uncertain_state", ...(step.turnId ? ["failure_unknown"] : []), ...turnEvidence.reasons],
        {
          evidenceKeys: [
            `daemon_lost:${stepId}:${lostAttempt}:${daemonId}`,
            ...(step.turnId ? [`failure_class:${step.turnId}:unknown`] : []),
            ...turnEvidence.evidenceKeys,
          ],
          bumpGoalVersion: false,
        },
      );
      host.updateGoalFields(goalId, {
        status: "blocked", current_step_id: null, next_action_at: null,
        block_reason: `${DAEMON_LOST_REASON}：执行机 ${daemonId} 心跳超时，结果未知；需人工确认原执行已停止后再重试`,
        recommended_action: "review",
      });
      host.recordGoalEvent(goalId, stepId, "step.daemon_lost", { daemonId, reason: DAEMON_LOST_REASON });
    });
    host.publishGoal(goalId);
    if (step.turnId) {
      // 尽力通知原执行机取消；发送失败不能当作已经停止。
      sendToDaemon(host, { type: "turn.cancel", turnId: step.turnId }, { daemonId });
      const turn = host.turn(step.turnId);
      if (turn && ACTIVE_TURNS.includes(turn.status)) {
        host.finishTurn(step.turnId, "failed", `${DAEMON_LOST_REASON}: 执行机失联，结果未知`, undefined, { failureClass: "unknown" });
      }
    }
  }
}

export function normalizeCapabilityTags(raw: string[], info: DaemonCapabilities): string[] {
  const tags = new Set<string>();
  for (const item of raw) {
    const value = item.trim().toLowerCase();
    if (value && value.length <= 64) tags.add(value);
  }
  if (info.os) tags.add(`os:${String(info.os).toLowerCase()}`);
  if (info.platform) tags.add(`platform:${String(info.platform).toLowerCase()}`);
  if (info.arch) tags.add(`arch:${String(info.arch).toLowerCase()}`);
  for (const toolset of info.toolsets ?? []) {
    if (toolset.trim()) tags.add(`toolset:${toolset.trim().toLowerCase()}`);
  }
  return [...tags].sort();
}
