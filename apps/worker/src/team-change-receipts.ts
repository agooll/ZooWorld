import type { BotInfo, RoomInfo, ServerEvent, TeamChangeReceiptInfo } from "../../../packages/protocol/src/index.ts";
import { asNumber, asString, jsonResponse, type Row } from "./do-utils.ts";

export interface TeamChangeHost {
  sql: SqlStorage;
  query<T extends Row>(sql: string, ...args: unknown[]): T[];
  one<T extends Row>(sql: string, ...args: unknown[]): T | undefined;
  publish(kind: ServerEvent["kind"], payload: Record<string, unknown>, persist?: boolean): void;
  botById(botId: string): BotInfo | undefined;
  deleteBot(botId: string): Response;
  room(roomId: string): RoomInfo | undefined;
  deleteRoom(roomId: string): Response;
  updateRoomSettings(roomId: string, body: unknown): Response;
  addRoomMember(roomId: string, body: unknown): Response;
  removeRoomMember(roomId: string, botId: string): Response;
  changeRoomCoordinator?(roomId:string, body:unknown):Response;
}

export function receiptFromRow(row: Row): TeamChangeReceiptInfo {
  return {
    id: asString(row.id),
    threadId: asString(row.thread_id),
    ...(row.turn_id ? { turnId: asString(row.turn_id) } : {}),
    kind: asString(row.tool) === "delete_bot" ? "delete_bot" : asString(row.tool) === "create_bot" ? "create_bot" : "manage_room",
    undoable: asNumber(row.undoable,1)===1,
    action: asString(row.action),
    targetId: asString(row.target_id, asString(row.thread_id)),
    summary: asString(row.summary),
    ...(row.undone_at ? { undoneAt: asNumber(row.undone_at) } : {}),
    createdAt: asNumber(row.created_at),
  };
}

export function recordTeamChange(
  host: TeamChangeHost,
  input: {
    threadId: string;
    turnId?: string;
    kind: "create_bot" | "delete_bot" | "manage_room";
    action: string;
    targetId: string;
    summary: string;
    undoable?: boolean;
    detail: Record<string, unknown>;
  },
): TeamChangeReceiptInfo {
  const id = crypto.randomUUID();
  const now = Date.now();
  const undoable = input.undoable !== false;
  const payload = JSON.stringify({ ...input.detail, targetId: input.targetId });
  host.sql.exec(
    `INSERT INTO team_change_receipts(id, thread_id, turn_id, tool, action, summary, undoable, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    input.threadId,
    input.turnId ?? null,
    input.kind,
    input.action,
    input.summary.slice(0, 240),
    undoable ? 1 : 0,
    payload,
    now,
  );
  const receipt: TeamChangeReceiptInfo = {
    id,
    threadId: input.threadId,
    ...(input.turnId ? { turnId: input.turnId } : {}),
    kind: input.kind,
    action: input.action,
    targetId: input.targetId,
    summary: input.summary.slice(0, 240),
    undoable,
    createdAt: now,
  };
  host.publish("team.change.upsert", { receipt });
  return receipt;
}

export function listTeamChanges(host: TeamChangeHost, threadId: string): TeamChangeReceiptInfo[] {
  return host.query<Row>(
    "SELECT * FROM team_change_receipts WHERE thread_id = ? ORDER BY created_at DESC LIMIT 50",
    threadId,
  ).map((row) => {
    let targetId = asString(row.thread_id);
    if (row.payload_json) {
      try {
        const parsed = JSON.parse(asString(row.payload_json)) as Record<string, unknown>;
        targetId = asString(parsed.targetId ?? parsed.botId ?? parsed.roomId, targetId);
      } catch {
        // ignore
      }
    }
    return { ...receiptFromRow(row), targetId };
  });
}

async function readUndoResponse(res: Response): Promise<{ ok: true } | { ok: false; error: string }> {
  if (res.ok) return { ok: true };
  try {
    const body = await res.json() as { error?: unknown };
    return { ok: false, error: typeof body.error === "string" ? body.error : `撤销失败 (${res.status})` };
  } catch {
    return { ok: false, error: `撤销失败 (${res.status})` };
  }
}

export async function undoTeamChange(host: TeamChangeHost, receiptId: string): Promise<Response> {
  const row = host.one<Row>("SELECT * FROM team_change_receipts WHERE id = ?", receiptId);
  if (!row) return jsonResponse({ error: "变更回执不存在", code: "RECEIPT_NOT_FOUND" }, 404);
  let detail: Record<string, unknown> = {};
  if (row.payload_json) {
    try {
      const parsed = JSON.parse(asString(row.payload_json)) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) detail = parsed as Record<string, unknown>;
    } catch { detail = {}; }
  }
  const receipt: TeamChangeReceiptInfo = {
    ...receiptFromRow(row),
    targetId: asString(detail.targetId ?? detail.botId ?? detail.roomId, asString(row.thread_id)),
  };
  if (receipt.undoneAt) {
    return jsonResponse({ ok: true, idempotent: true, receipt });
  }
  if (asNumber(row.undoable, 1) !== 1) {
    return jsonResponse({ error: "该团队变更不支持撤销", code: "NOT_UNDOABLE" }, 409);
  }
  let outcome: { ok: true } | { ok: false; error: string } = { ok: false, error: "无法识别该变更的撤销动作" };

  if (receipt.kind === "create_bot" && receipt.action === "create") {
    const botId = asString(detail.botId || receipt.targetId);
    if (!botId) {
      outcome = { ok: false, error: "缺少新建伙伴 ID" };
    } else if (!host.botById(botId)) {
      outcome = { ok: true };
    } else {
      outcome = await readUndoResponse(host.deleteBot(botId));
    }
  } else if (receipt.kind === "manage_room") {
    const roomId = asString(detail.roomId || receipt.targetId);
    const room = roomId ? host.room(roomId) : undefined;
    if (receipt.action === "create") {
      if (!room) outcome = { ok: true };
      else outcome = await readUndoResponse(host.deleteRoom(roomId));
    } else if (!room) {
      outcome = { ok: false, error: "原群聊已不存在，无法撤销" };
    } else if (receipt.action === "set_coordinator") {
      const previous=asString(detail.prevCoordinatorBotId);
      if(previous && host.changeRoomCoordinator)outcome=await readUndoResponse(host.changeRoomCoordinator(roomId,{coordinatorBotId:previous,expectedVersion:room.version}));
    } else if (receipt.action === "archive" || receipt.action === "restore") {
      outcome=await readUndoResponse(host.updateRoomSettings(roomId,{expectedVersion:room.version,archived:detail.prevArchived===true}));
    } else if (receipt.action === "rename") {
      const prevTitle = asString(detail.prevTitle).trim();
      if (!prevTitle) outcome = { ok: false, error: "缺少原群名称快照" };
      else outcome = await readUndoResponse(host.updateRoomSettings(roomId, { expectedVersion: room.version, title: prevTitle }));
    } else if (receipt.action === "set_announcement") {
      const prevAnnouncement = typeof detail.prevAnnouncement === "string" ? detail.prevAnnouncement : "";
      outcome = await readUndoResponse(host.updateRoomSettings(roomId, { expectedVersion: room.version, announcement: prevAnnouncement }));
    } else if (receipt.action === "add_members") {
      const addedBotIds = Array.isArray(detail.addedBotIds) ? detail.addedBotIds.map((v) => asString(v)).filter(Boolean) : [];
      let err = "";
      for (const bId of addedBotIds) {
        if (bId === room.coordinatorBotId) continue;
        const r = await readUndoResponse(host.removeRoomMember(roomId, bId));
        if (!r.ok) {
          err = r.error;
          break;
        }
      }
      outcome = err ? { ok: false, error: err } : { ok: true };
    } else if (receipt.action === "remove_members") {
      const removedBotIds = Array.isArray(detail.removedBotIds) ? detail.removedBotIds.map((v) => asString(v)).filter(Boolean) : [];
      let err = "";
      for (const bId of removedBotIds) {
        const r = await readUndoResponse(host.addRoomMember(roomId, { botId: bId }));
        if (!r.ok) {
          err = r.error;
          break;
        }
      }
      outcome = err ? { ok: false, error: err } : { ok: true };
    } else if (receipt.action === "new_topic") {
      const topicThreadId = asString(detail.topicThreadId);
      if (topicThreadId) {
        host.sql.exec("UPDATE threads SET archived_at = ?, updated_at = ? WHERE id = ?", Date.now(), Date.now(), topicThreadId);
        const updatedRoom = host.room(roomId);
        if (updatedRoom) host.publish("room.upsert", { room: updatedRoom });
      }
      outcome = { ok: true };
    }
  }

  if (!outcome.ok) {
    host.sql.exec("UPDATE team_change_receipts SET undo_error = ? WHERE id = ?", outcome.error, receiptId);
    return jsonResponse({ error: outcome.error, receipt }, 409);
  }

  const undoneAt = Date.now();
  host.sql.exec("UPDATE team_change_receipts SET undone_at = ?, undo_error = NULL WHERE id = ?", undoneAt, receiptId);
  const updated: TeamChangeReceiptInfo = { ...receipt, undoneAt };
  host.publish("team.change.upsert", { receipt: updated });
  return jsonResponse({ ok: true, receipt: updated });
}
