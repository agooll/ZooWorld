import type { RoomInfo, ThreadInfo } from "../../../packages/protocol/src/index.ts";
import { roomById, type RoomQueryHost } from "./room-queries.ts";

export function chatWorkspace(thread: ThreadInfo, room?: RoomInfo): { cwd?: string; roomId?: string } {
  if (thread.kind !== "room" || !room) return thread.cwd ? { cwd: thread.cwd } : {};
  const cwd = thread.cwd ?? (room.settings?.folderMode === "home"
    ? `.aster-rooms/${room.id}`
    : room.settings?.primaryFolder);
  return { ...(cwd ? { cwd } : {}), roomId: room.id };
}

export function storedChatWorkspace(host: RoomQueryHost, thread: ThreadInfo) {
  return chatWorkspace(thread, thread.kind === "room" && thread.roomId ? roomById(host, thread.roomId) : undefined);
}
