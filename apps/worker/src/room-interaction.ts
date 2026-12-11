import { sha256Hex } from "../../../packages/protocol/src/index.ts";
import type { AttachmentInfo, BotInfo, MessageInfo, RoomInfo } from "../../../packages/protocol/src/index.ts";
import type { PromptRoomContext } from "./identity.ts";

export const MAX_ROOM_SHARED_MESSAGES = 20;
export const MAX_ROOM_SHARED_CHARS = 16_000;

export function buildRoomPromptContext(
  room: RoomInfo,
  bots: BotInfo[],
  speakingBotId: string,
): PromptRoomContext {
  const botMap = new Map(bots.map((bot) => [bot.id, bot]));
  const activeMembers = room.members.filter((member) => !member.removedAt);
  const selfMember = activeMembers.find((member) => member.botId === speakingBotId);
  const role: "coordinator" | "member" =
    room.coordinatorBotId === speakingBotId || selfMember?.role === "coordinator"
      ? "coordinator"
      : "member";

  const announcement = room.settings?.announcement?.trim();
  return {
    id: room.id,
    title: room.title,
    role,
    ...(announcement ? { announcement } : {}),
    visibleMembers: activeMembers.map((member) => {
      const bot = botMap.get(member.botId);
      const roleDescription = bot?.roleDescription?.trim();
      return {
        botId: member.botId,
        name: bot?.name ?? member.name,
        role: member.botId === room.coordinatorBotId || member.role === "coordinator" ? "coordinator" : "member",
        ...(roleDescription ? { roleDescription } : {}),
      };
    }),
  };
}

export interface SharedTranscriptSelection {
  text: string;
  includedMessageIds: string[];
}

export function formatSharedRoomTranscript(
  messages: MessageInfo[],
  bots: BotInfo[],
  options: { maxMessages?: number; maxChars?: number } = {},
): SharedTranscriptSelection {
  const maxMessages = options.maxMessages ?? MAX_ROOM_SHARED_MESSAGES;
  const maxChars = options.maxChars ?? MAX_ROOM_SHARED_CHARS;
  const botMap = new Map(bots.map((bot) => [bot.id, bot]));

  if (!(maxMessages > 0) || !(maxChars > 0)) {
    return { text: "", includedMessageIds: [] };
  }

  const formatted: Array<{ id: string; block: string }> = [];
  for (const message of messages) {
    const cleanText = message.text.trim();
    if (!cleanText) continue;
    if (message.role === "user") {
      formatted.push({
        id: message.id,
        block: `[用户 (msg:${message.id})]:\n${cleanText}`,
      });
    } else {
      const botName = (message.botId ? botMap.get(message.botId)?.name : undefined) ?? "成员";
      formatted.push({
        id: message.id,
        block: `[成员 ${botName} (msg:${message.id})]:\n${cleanText}`,
      });
    }
  }

  const kept: Array<{ id: string; block: string }> = [];
  let totalChars = 0;
  for (let index = formatted.length - 1; index >= 0; index -= 1) {
    if (kept.length >= maxMessages) break;
    const item = formatted[index]!;
    const separatorChars = kept.length > 0 ? 2 : 0;
    const nextTotalChars = totalChars + separatorChars + item.block.length;
    if (nextTotalChars > maxChars) {
      continue;
    }
    kept.unshift(item);
    totalChars = nextTotalChars;
  }

  return {
    text: kept.map((item) => item.block).join("\n\n"),
    includedMessageIds: kept.map((item) => item.id),
  };
}

export async function computeSendFingerprint(input: {
  text: string;
  targetBotId?: string;
  attachments?: AttachmentInfo[];
  /** B4：显式恢复必须与原失败轮绑定，避免同文重发与恢复共用指纹。 */
  recoverTurnId?: string;
  turbo?: boolean;
}): Promise<string> {
  const payload = JSON.stringify({
    text: input.text.trim(),
    targetBotId: input.targetBotId ?? null,
    attachments: (input.attachments ?? []).map((item) => `${item.id}:${item.sha256}`),
    recoverTurnId: input.recoverTurnId ?? null,
    ...(input.turbo ? { turbo: true } : {}),
  });
  return sha256Hex(payload);
}
