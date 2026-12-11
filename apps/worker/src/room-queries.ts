import type { BotInfo, RoomInfo, RoomMemberInfo, RoomSettings, ThreadInfo } from "../../../packages/protocol/src/index.ts";
import { DEFAULT_MODEL } from "../../../packages/protocol/src/index.ts";
import { asNumber, asString, jsonResponse, type Row } from "./do-utils.ts";

export interface RoomQueryHost {
  query<T extends Row>(sql: string, ...args: unknown[]): T[];
  one<T extends Row>(sql: string, ...args: unknown[]): T | undefined;
  botById(botId: string): BotInfo | undefined;
}

export function isRoomMember(host: RoomQueryHost, roomId: string, botId: string): boolean {
  if (!roomId || !botId) return false;
  return Boolean(host.one<Row>(
    "SELECT room_id FROM room_members WHERE room_id = ? AND bot_id = ? AND removed_at IS NULL",
    roomId,
    botId,
  ));
}

export function roomMemberRows(host: RoomQueryHost, roomId: string): Row[] {
  return host.query<Row>(
    `SELECT m.room_id, m.bot_id, m.role, m.joined_at, m.removed_at, m.tool_access, m.muted
     FROM room_members m WHERE m.room_id = ? ORDER BY m.joined_at, m.bot_id`,
    roomId,
  );
}

export function roomMembers(host: RoomQueryHost, roomId: string, includeRemoved = false): RoomMemberInfo[] {
  const backlogCounts = new Map<string, number>();
  for (const bRow of host.query<Row>(
    "SELECT bot_id, COUNT(*) AS cnt FROM room_hold_backlog WHERE room_id = ? AND consumed_at IS NULL GROUP BY bot_id",
    roomId,
  )) {
    backlogCounts.set(asString(bRow.bot_id), asNumber(bRow.cnt, 0));
  }
  return roomMemberRows(host, roomId)
    .filter((row) => includeRemoved || row.removed_at === null || row.removed_at === undefined)
    .map((row) => {
      const botId = asString(row.bot_id);
      const bot = host.botById(botId);
      const holdBacklogCount = backlogCounts.get(botId) ?? 0;
      return {
        botId,
        name: bot?.name ?? "未知机器人",
        model: bot?.model ?? DEFAULT_MODEL,
        role: asString(row.role, "member") === "coordinator" ? "coordinator" as const : "member" as const,
        toolAccess: row.tool_access === "readonly" ? "readonly" as const : "approval" as const,
        ...(asNumber(row.muted, 0) === 1 ? { muted: true } : {}),
        ...(holdBacklogCount > 0 ? { holdBacklogCount } : {}),
        joinedAt: asNumber(row.joined_at),
        ...(row.removed_at ? { removedAt: asNumber(row.removed_at) } : {}),
      };
    });
}

export function roomFromRow(host: RoomQueryHost, row: Row): RoomInfo {
  const roomId = asString(row.id);
  const topicRows = host.query<Row>(
    `SELECT th.id, th.title, th.archived_at, th.updated_at, th.cwd, th.active_turn_id,
            (SELECT COUNT(*) FROM messages m WHERE m.thread_id = th.id) AS message_count
     FROM threads th
     WHERE th.room_id = ? AND th.kind = 'room'
     ORDER BY th.updated_at DESC, th.created_at DESC, th.id ASC`,
    roomId,
  );
  let parsedSettings: RoomSettings | undefined;
  if (row.settings_json) {
    try {
      parsedSettings = JSON.parse(asString(row.settings_json)) as RoomSettings;
    } catch {
      parsedSettings = undefined;
    }
  }
  return {
    id: roomId,
    title: asString(row.title),
    coordinatorBotId: asString(row.coordinator_bot_id),
    threadId: row.thread_id ? asString(row.thread_id) : roomThreadId(host, roomId) ?? "",
    members: roomMembers(host, roomId, true),
    settings: parsedSettings,
    paused: asNumber(row.paused, 0) === 1,
    autoRoundsUsed: asNumber(row.auto_rounds_used, 0),
    roundLimited: asNumber(row.round_limited, 0) === 1,
    ...(row.archived_at ? { archivedAt: asNumber(row.archived_at) } : {}),
    topics: topicRows.map((topic) => ({
      id: asString(topic.id),
      title: asString(topic.title),
      updatedAt: asNumber(topic.updated_at),
      messageCount: asNumber(topic.message_count, 0),
      ...(topic.cwd ? { folder: asString(topic.cwd) } : {}),
      ...(topic.active_turn_id ? { activeTurnId: asString(topic.active_turn_id) } : {}),
      ...(topic.archived_at ? { archivedAt: asNumber(topic.archived_at) } : {}),
    })),
    version: asNumber(row.version, 0),
    createdAt: asNumber(row.created_at),
    updatedAt: asNumber(row.updated_at),
  };
}

export function roomThreadId(host: RoomQueryHost, roomId: string): string | undefined {
  const row = host.one<Row>(
    "SELECT id FROM threads WHERE room_id = ? AND kind = 'room' ORDER BY created_at LIMIT 1",
    roomId,
  );
  return row ? asString(row.id) : undefined;
}

export function roomById(host: RoomQueryHost, roomId: string): RoomInfo | undefined {
  const row = host.one<Row>("SELECT * FROM rooms WHERE id = ?", roomId);
  return row ? roomFromRow(host, row) : undefined;
}

export function listRooms(host: RoomQueryHost): RoomInfo[] {
  return host.query<Row>("SELECT * FROM rooms ORDER BY updated_at DESC").map((row) => roomFromRow(host, row));
}

/** 目标步骤所在房间（若目标线程或 lane 线程属于房间）。 */
export function roomIdForGoalThread(thread: ThreadInfo | undefined): string | undefined {
  return thread?.roomId;
}

export function roomError(status: number, code: string, error: string): Response {
  return jsonResponse({ error, code }, status);
}
