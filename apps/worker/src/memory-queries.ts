import { memoryOrigin, SAFE_SHARED_MEMORY_SQL } from "./memory-scope.ts";
import type { BotInfo, MemoryInfo, ThreadInfo } from "../../../packages/protocol/src/index.ts";
import { asNumber, type Row } from "./do-utils.ts";
import { memoryFromRow } from "./memory-mapping.ts";

export interface MemoryQueryHost {
  sql: SqlStorage;
  query<T extends Row>(sql: string, ...args: unknown[]): T[];
  one<T extends Row>(sql: string, ...args: unknown[]): T | undefined;
  thread(id: string): ThreadInfo | undefined;
  botById(id: string): BotInfo | undefined;
  isRoomMember(roomId: string, botId: string): boolean;
}

/**
 * 执行 prompt 的可见范围：
 * - user 范围记忆：已采纳后对所有机器人（含新建机器人）共享。
 * - 个人记忆：严格按当前执行机器人 + global/thread 绑定。
 * - 团队事实：房间内已确认（accepted）且当前执行机器人仍在房间成员中才共享。
 * - proposed/rejected 永远不进入执行 prompt。
 */
export function memoriesForThread(host: MemoryQueryHost, threadId: string, executingBotId?: string): MemoryInfo[] {
  const thread = host.thread(threadId);
  if (!thread) return [];
  const botId = executingBotId ?? thread.botId;
  if (!host.botById(botId)) return [];
  const origin=memoryOrigin(host.thread,threadId);if(!origin)return [];
  const roomId = origin.roomId;
  const roomVisible = roomId ? host.isRoomMember(roomId, botId) : false;
  const now = Date.now();
  return host.query<Row>(
    `SELECT * FROM memories
     WHERE status = 'accepted'
       AND archived_at IS NULL
       AND (expires_at IS NULL OR expires_at > ?)
       AND (
       (scope = 'user' AND ${SAFE_SHARED_MEMORY_SQL})
       OR (bot_id = ? AND ((scope = 'global' AND ${SAFE_SHARED_MEMORY_SQL}) OR (scope = 'thread' AND thread_id = ?)))
       OR (scope = 'room' AND room_id = ? AND ? = 1)
     )
     ORDER BY updated_at DESC LIMIT ?`,
    now,
    botId,
    threadId,
    roomId ?? "",
    roomVisible ? 1 : 0,
    100,
  ).map((row) => memoryFromRow(row));
}

/** 管理视图范围：可按 bot 过滤（含 user 共享记忆）；不传 bot 时返回全部。管理视图可见不等于执行 prompt 可见。 */
export function listMemories(host: MemoryQueryHost, botId?: string, limit = 100): MemoryInfo[] {
  const rows = botId
    ? host.query<Row>("SELECT * FROM memories WHERE (archived_at IS NULL OR tags LIKE '%scope_quarantine%') AND (bot_id = ? OR scope = 'user') ORDER BY updated_at DESC LIMIT ?", botId, limit)
    : host.query<Row>("SELECT * FROM memories WHERE (archived_at IS NULL OR tags LIKE '%scope_quarantine%') ORDER BY updated_at DESC LIMIT ?", limit);
  return rows.map((row) => memoryFromRow(row));
}

/** 管理视图：待确认的记忆提议（含 user 共享提议），只用于确认界面，绝不进入执行 prompt。 */
export function proposedMemories(host: MemoryQueryHost, botId?: string, limit = 100): MemoryInfo[] {
  const capped = Math.max(1, Math.min(200, limit));
  const rows = botId
    ? host.query<Row>(
        "SELECT * FROM memories WHERE status = 'proposed' AND archived_at IS NULL AND (bot_id = ? OR scope = 'user') ORDER BY updated_at DESC LIMIT ?",
        botId,
        capped,
      )
    : host.query<Row>(
        "SELECT * FROM memories WHERE status = 'proposed' AND archived_at IS NULL ORDER BY updated_at DESC LIMIT ?",
        capped,
      );
  return rows.map((row) => memoryFromRow(row));
}

export function memoryById(host: Pick<MemoryQueryHost, "one">, id: string): MemoryInfo | undefined {
  const row = host.one<Row>("SELECT * FROM memories WHERE id = ?", id);
  return row ? memoryFromRow(row) : undefined;
}

/**
 * C1：只有 accepted 记忆被删除、修改或替代时才递增作用域版本。
 * 删除/拒绝待确认提议、或首次采纳新记忆都不触发会话轮换。
 */
export function bumpMemoryVersionFor(host: Pick<MemoryQueryHost, "sql">, memory: MemoryInfo): void {
  if (memory.status !== "accepted") return;
  if (memory.scope === "user") {
    host.sql.exec("UPDATE bots SET memory_version = memory_version + 1");
    return;
  }
  if (memory.scope === "global") {
    host.sql.exec("UPDATE bots SET memory_version = memory_version + 1 WHERE id = ?", memory.botId);
    return;
  }
  if (memory.scope === "thread") {
    if (!memory.threadId) return;
    host.sql.exec("UPDATE threads SET memory_version = memory_version + 1 WHERE id = ?", memory.threadId);
    return;
  }
  if (!memory.roomId) return;
  host.sql.exec("UPDATE rooms SET memory_version = memory_version + 1 WHERE id = ?", memory.roomId);
}

/** 会话装配用的记忆版本：m1:<bot>:<thread>:<room>（含共享 user 记忆版本号）。 */
export function expectedMemoryVersion(host: MemoryQueryHost, thread: ThreadInfo, botId: string): string {
  const botVersion = asNumber(host.one<Row>("SELECT memory_version FROM bots WHERE id = ?", botId)?.memory_version, 0);
  const threadVersion = asNumber(host.one<Row>("SELECT memory_version FROM threads WHERE id = ?", thread.id)?.memory_version, 0);
  const roomVersion = thread.kind === "room" && thread.roomId
    ? asNumber(host.one<Row>("SELECT memory_version FROM rooms WHERE id = ?", thread.roomId)?.memory_version, 0)
    : 0;
  const userRow = host.one<Row>(
    "SELECT COUNT(*) AS count, COALESCE(MAX(updated_at), 0) AS max_updated FROM memories WHERE scope = 'user' AND status = 'accepted'",
  );
  const userCount = asNumber(userRow?.count, 0);
  const userMaxUpdated = asNumber(userRow?.max_updated, 0);
  const userSuffix = userCount > 0 || userMaxUpdated > 0 ? `:u${userCount}.${userMaxUpdated}` : "";
  return `m1:${botVersion}:${threadVersion}:${roomVersion}${userSuffix}`;
}
