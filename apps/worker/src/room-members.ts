import type {
  CloudToDaemon,
  GoalInfo,
  GoalStepInfo,
  ModelOption,
  RoomInfo,
  ServerEvent,
  ThreadInfo,
} from "../../../packages/protocol/src/index.ts";
import { ACTIVE_TURNS, asString, jsonResponse, type FinishTurnOptions, type Row } from "./do-utils.ts";
import { cancelBotWakeups } from "./autonomy-service.ts";
import { roomById, roomError, roomMembers, type RoomQueryHost } from "./room-queries.ts";

export interface RoomMemberHost extends RoomQueryHost {
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  publish(kind: ServerEvent["kind"], payload: Record<string, unknown>, persist?: boolean): void;
  thread(id: string): ThreadInfo | undefined;
  goal(id: string): GoalInfo | undefined;
  availableModels(): ModelOption[];
  sendToDaemon(message: CloudToDaemon, target?: number | { daemonId?: string; connectionEpoch?: number }): boolean;
  finishTurn(
    turnId: string,
    status: "completed" | "failed" | "cancelled",
    error?: string,
    sessionId?: string,
    options?: FinishTurnOptions,
    dispatchNext?: boolean,
  ): void;
  cancelBotTasksForTarget(roomId: string, botId: string, code: "MEMBERSHIP_REVOKED" | "TARGET_UNAVAILABLE"): void;
  markGoalBlocked(goal: GoalInfo, step: GoalStepInfo, reason: string, action: "retry" | "replan" | "review" | "cancel"): void;
  recordGoalEvent(goalId: string, stepId: string | undefined, kind: string, detail?: unknown): void;
}

export function addRoomMember(host: RoomMemberHost, roomId: string, body: unknown): Response {
  const room = roomById(host, roomId);
  if (!room) return roomError(404, "ROOM_NOT_FOUND", "房间不存在");
  const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const botId = asString(record.botId);
  const bot = host.botById(botId);
  if (!bot) return roomError(404, "UNKNOWN_ROOM_MEMBER", "机器人不存在");
  const now = Date.now();
  const existing = host.one<Row>("SELECT * FROM room_members WHERE room_id = ? AND bot_id = ?", roomId, botId);
  if (existing) {
    if (existing.removed_at === null || existing.removed_at === undefined) {
      return jsonResponse({ room: roomById(host, roomId) });
    }
    if (roomMembers(host, roomId, false).length >= 20) {
      return roomError(400, "ROOM_MEMBER_LIMIT", "一个房间最多 20 个成员");
    }
    host.sql.exec(
      "UPDATE room_members SET removed_at = NULL, joined_at = ?, role = ? WHERE room_id = ? AND bot_id = ?",
      now, botId === room.coordinatorBotId ? "coordinator" : "member", roomId, botId,
    );
  } else {
    if (roomMembers(host, roomId, false).length >= 20) {
      return roomError(400, "ROOM_MEMBER_LIMIT", "一个房间最多 20 个成员");
    }
    host.sql.exec(
      "INSERT INTO room_members(room_id, bot_id, role, joined_at, tool_access) VALUES (?, ?, ?, ?, ?)",
      roomId, botId, botId === room.coordinatorBotId ? "coordinator" : "member", now, room.settings?.defaultMemberAccess ?? "approval",
    );
  }
  host.sql.exec("UPDATE rooms SET updated_at = ?, version = version + 1 WHERE id = ?", now, roomId);
  const updated = roomById(host, roomId)!;
  host.publish("room.upsert", { room: updated });
  return jsonResponse({ room: updated }, 201);
}

export function removeRoomMember(host: RoomMemberHost, roomId: string, botId: string): Response {
  const room = roomById(host, roomId);
  if (!room) return roomError(404, "ROOM_NOT_FOUND", "房间不存在");
  if (botId === room.coordinatorBotId) {
    return roomError(409, "COORDINATOR_REQUIRED", "不能移出房间协调者；请先更换协调者");
  }
  const row = host.one<Row>(
    "SELECT * FROM room_members WHERE room_id = ? AND bot_id = ? AND removed_at IS NULL",
    roomId,
    botId,
  );
  if (!row) return roomError(404, "ROOM_MEMBER_NOT_FOUND", "该机器人不是当前房间成员");
  const removedBot = host.botById(botId);
  const now = Date.now();
  host.sql.exec("UPDATE room_members SET removed_at = ? WHERE room_id = ? AND bot_id = ?", now, roomId, botId);
  host.sql.exec("UPDATE rooms SET updated_at = ?, version = version + 1 WHERE id = ?", now, roomId);
  // C3：目标被移出房间后，未完成异步任务立即失败/停止，结果不投递。
  host.cancelBotTasksForTarget(roomId, botId, "MEMBERSHIP_REVOKED");
  cancelBotWakeups(host,botId,roomId);
  // 移出成员时收敛该房间全部话题下的活动普通聊天轮：按持久化 daemonId/connectionEpoch 定向取消并落终态，保留部分输出。
  const roomThreadRows = host.query<Row>(
    "SELECT id FROM threads WHERE room_id = ? OR id = ?",
    roomId,
    room.threadId,
  );
  const roomThreadIds = [...new Set(roomThreadRows.map((r) => asString(r.id)).filter(Boolean))];
  const activeChatTurns = roomThreadIds.length > 0
    ? host.query<Row>(
        `SELECT id, status, daemon_id, connection_epoch, daemon_generation FROM turns
         WHERE thread_id IN (${roomThreadIds.map(() => "?").join(",")}) AND bot_id = ? AND goal_id IS NULL
           AND status IN (${ACTIVE_TURNS.map(() => "?").join(",")})
         ORDER BY CASE WHEN status = 'queued' THEN 0 ELSE 1 END ASC, created_at ASC`,
        ...roomThreadIds,
        botId,
        ...ACTIVE_TURNS,
      )
    : [];
  for (const turnRow of activeChatTurns) {
    const turnId = asString(turnRow.id);
    const isQueued = asString(turnRow.status) === "queued";
    const targetDaemonId = turnRow.daemon_id ? asString(turnRow.daemon_id) : undefined;
    const targetEpoch = typeof turnRow.connection_epoch === "number"
      ? turnRow.connection_epoch
      : (typeof turnRow.daemon_generation === "number" ? turnRow.daemon_generation : undefined);
    if (!isQueued && targetDaemonId) {
      host.sendToDaemon(
        { type: "turn.cancel", turnId },
        { daemonId: targetDaemonId, ...(targetEpoch === undefined ? {} : { connectionEpoch: targetEpoch }) },
      );
    }
    host.finishTurn(
      turnId,
      "cancelled",
      `${removedBot?.name ?? botId} 已被移出当前房间，已发送取消请求；若本地操作已开始执行，不保证已撤销外部副作用`,
      undefined,
      { failureClass: "none" },
      !isQueued,
    );
  }
  // 已移出成员的未完成步骤（含本群任意话题上的 Goal）立即阻塞；正在运行的轮次先取消，不再接受后续读取或派发。
  const goalRows = roomThreadIds.length > 0
    ? host.query<Row>(
        `SELECT id FROM goals WHERE thread_id IN (${roomThreadIds.map(() => "?").join(",")}) AND status NOT IN ('completed','failed','cancelled')`,
        ...roomThreadIds,
      )
    : [];
  for (const goalRow of goalRows) {
    const goal = host.goal(asString(goalRow.id));
    if (!goal) continue;
    const affected = goal.steps.find((step) =>
      !["completed", "skipped", "cancelled"].includes(step.status)
      && (step.ownerBotId ?? goal.botId) === botId);
    if (!affected) continue;
    if (["running", "waiting_approval"].includes(affected.status) && affected.turnId) {
      const stepTurnRow = host.one<Row>(
        "SELECT daemon_id, connection_epoch, daemon_generation FROM turns WHERE id = ?",
        affected.turnId,
      );
      const targetDaemonId = stepTurnRow?.daemon_id ? asString(stepTurnRow.daemon_id) : undefined;
      const targetEpoch = typeof stepTurnRow?.connection_epoch === "number"
        ? stepTurnRow.connection_epoch
        : (typeof stepTurnRow?.daemon_generation === "number" ? stepTurnRow.daemon_generation : undefined);
      if (targetDaemonId) {
        host.sendToDaemon(
          { type: "turn.cancel", turnId: affected.turnId },
          { daemonId: targetDaemonId, ...(targetEpoch === undefined ? {} : { connectionEpoch: targetEpoch }) },
        );
      }
    }
    host.markGoalBlocked(goal, affected, "步骤负责机器人已被移出房间（ROOM_MEMBER_REMOVED），拒绝派发", "replan");
    host.recordGoalEvent(goal.id, affected.id, "step.member_removed", { botId });
  }
  const updated = roomById(host, roomId)!;
  host.publish("room.upsert", { room: updated });
  return jsonResponse({ room: updated });
}

export function changeRoomCoordinator(host: RoomMemberHost, roomId: string, body: unknown): Response {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return roomError(400, "INVALID_COORDINATOR", "请求体格式无效");
  }
  const record = body as Record<string, unknown>;
  const coordinatorBotId = typeof record.coordinatorBotId === "string" ? record.coordinatorBotId.trim() : "";
  if (!coordinatorBotId) {
    return roomError(400, "INVALID_COORDINATOR", "请指定目标协调者机器人");
  }
  const expectedVersion = record.expectedVersion;
  if (typeof expectedVersion !== "number" || !Number.isInteger(expectedVersion) || expectedVersion < 0) {
    return roomError(400, "CLIENT_OUTDATED", "页面版本过旧，请刷新后重试");
  }
  const outcome = host.transactionSync(():
    | { ok: true; changed: boolean; room: RoomInfo; thread: ThreadInfo | null }
    | { ok: false; response: Response } => {
    const room = roomById(host, roomId);
    if (!room) {
      return { ok: false, response: roomError(404, "ROOM_NOT_FOUND", "房间不存在") };
    }
    if (room.version !== expectedVersion) {
      return {
        ok: false,
        response: jsonResponse({
          error: "房间成员或协调者已被其他操作更新，请刷新后重试",
          code: "VERSION_CONFLICT",
          currentVersion: room.version,
          room,
        }, 409),
      };
    }
    const mainThread = room.threadId ? host.thread(room.threadId) : undefined;
    if (coordinatorBotId === room.coordinatorBotId) {
      return { ok: true, changed: false, room, thread: mainThread ?? null };
    }
    const candidate = host.botById(coordinatorBotId);
    if (!candidate) {
      return { ok: false, response: roomError(404, "UNKNOWN_ROOM_MEMBER", "指定的协调者机器人不存在") };
    }
    const memberRow = host.one<Row>(
      "SELECT * FROM room_members WHERE room_id = ? AND bot_id = ?",
      roomId,
      coordinatorBotId,
    );
    if (!memberRow) {
      return { ok: false, response: roomError(409, "UNKNOWN_ROOM_MEMBER", "该机器人不在当前房间成员中，请先将其拉入房间") };
    }
    if (memberRow.removed_at !== null && memberRow.removed_at !== undefined) {
      return { ok: false, response: roomError(409, "ROOM_MEMBER_REMOVED", "该机器人已被移出房间，请先重新拉入房间") };
    }
    if (!mainThread || mainThread.roomId !== roomId) {
      return { ok: false, response: roomError(409, "ROOM_THREAD_MISSING", "房间主会话不存在，无法更换协调者") };
    }
    const roomThreadRows = host.query<Row>(
      "SELECT id FROM threads WHERE room_id = ? OR id = ? OR parent_thread_id = ?",
      roomId,
      mainThread.id,
      mainThread.id,
    );
    const threadIds = [...new Set(roomThreadRows.map((item) => asString(item.id)).filter(Boolean))];
    if (threadIds.length > 0) {
      const threadPlaceholders = threadIds.map(() => "?").join(",");
      const activeTurnRow = host.one<Row>(
        `SELECT id FROM turns WHERE thread_id IN (${threadPlaceholders}) AND status IN (${ACTIVE_TURNS.map(() => "?").join(",")}) LIMIT 1`,
        ...threadIds,
        ...ACTIVE_TURNS,
      );
      if (activeTurnRow) {
        return {
          ok: false,
          response: roomError(409, "COORDINATOR_SWITCH_BLOCKED", "房间内有进行中的回复或任务轮次，请等待结束后再更换协调者"),
        };
      }
      const activeGoalRow = host.one<Row>(
        `SELECT id FROM goals WHERE thread_id IN (${threadPlaceholders}) AND status NOT IN ('completed','failed','cancelled') LIMIT 1`,
        ...threadIds,
      );
      if (activeGoalRow) {
        return {
          ok: false,
          response: roomError(409, "COORDINATOR_SWITCH_BLOCKED", "房间内有未结束的目标任务，请先完成或取消后再更换协调者"),
        };
      }
    }
    const models = host.availableModels();
    if (models.length === 0) {
      return { ok: false, response: roomError(409, "MODEL_CATALOG_EMPTY", "当前没有可用的模型目录，暂不能更换协调者") };
    }
    if (!candidate.model || !models.some((item) => item.id === candidate.model)) {
      return {
        ok: false,
        response: roomError(409, "MODEL_UNAVAILABLE", `新协调者「${candidate.name}」绑定的模型当前不可用，请先更新该机器人的模型`),
      };
    }
    const now = Date.now();
    host.sql.exec(
      "UPDATE rooms SET coordinator_bot_id = ?, updated_at = ?, version = version + 1 WHERE id = ? AND version = ?",
      candidate.id,
      now,
      roomId,
      expectedVersion,
    );
    host.sql.exec(
      "UPDATE room_members SET role = CASE WHEN bot_id = ? THEN 'coordinator' ELSE 'member' END WHERE room_id = ?",
      candidate.id,
      roomId,
    );
    host.sql.exec(
      "UPDATE threads SET bot_id = ?, model = ?, follows_bot_model = 1, model_override = NULL, acp_session_id = NULL, updated_at = ? WHERE room_id = ? AND kind = 'room'",
      candidate.id,
      "",
      now,
      roomId,
    );
    const updatedRoom = roomById(host, roomId)!;
    const updatedThread = host.thread(mainThread.id)!;
    return { ok: true, changed: true, room: updatedRoom, thread: updatedThread };
  });
  if (!outcome.ok) return outcome.response;
  if (outcome.changed) {
    host.publish("room.upsert", { room: outcome.room });
    for (const topic of outcome.room.topics ?? []) {
      const thread = host.thread(topic.id);
      if (thread) host.publish("thread.upsert", { thread });
    }
  }
  return jsonResponse({ room: outcome.room, thread: outcome.thread });
}
