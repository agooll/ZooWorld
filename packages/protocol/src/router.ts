/**
 * P4 受控确定性 Router 的唯一实现（多 @ 顺次回应 + 私聊拦截）。
 *
 * 只做显式 @提及解析，不做语义分类、不读取模型输出、不把助手消息当作用户指令。
 * 词边界/标点前缀与后缀续接校验避免把邮箱地址（如 dev@beta.com）或 URL 路径（/@bot）误判成提及，
 * 同时支持中文标点紧邻与括号（如 `(@mansss)`、`（@mansss）`、`【@mansss】`、`@mansss，@架构师`）。
 */

export const BOT_NAME_PATTERN = /^[a-zA-Z0-9_\-\u4e00-\u9fa5]{1,40}$/;

const MENTION_BOUNDARY_BEFORE =
  /[\s(*_~[{<'"\u2018\u201c\u3008\u300a\u300c\u300e\u3010\uff08,，、。；：！？;!?)\]}〉》」』\u2019\u201d\u3011\uff09]/u;
const MENTION_TOKEN_PATTERN = /@([a-zA-Z0-9_\-\u4e00-\u9fa5]+)/gu;

export const MENTION_PATTERN = MENTION_TOKEN_PATTERN;

export function isMentionBoundary(text: string, atIndex: number): boolean {
  if (atIndex === 0) return true;
  const before = text[atIndex - 1];
  return before !== undefined && MENTION_BOUNDARY_BEFORE.test(before);
}

/** 避免把前缀匹配截断更长标识符或邮箱域名（如 `@beta.com` / `@Boté`）。 */
export function isMentionNameContinuation(rest: string | undefined): boolean {
  if (!rest) return false;
  return /^[\p{L}\p{N}\p{M}_-]/u.test(rest) || /^\.[a-zA-Z0-9]/u.test(rest);
}

export function isValidBotName(name: string): boolean {
  return BOT_NAME_PATTERN.test(name.trim());
}

export interface MentionCandidateBot {
  id: string;
  name: string;
}

export type RoomRouteKind = "mention" | "coordinator" | "decision";

export type RoomMentionErrorCode =
  | "UNKNOWN_ROOM_MEMBER"
  | "ROOM_MEMBER_REMOVED"
  | "ROOM_COORDINATOR_MISSING"
  | "AMBIGUOUS_ROOM_MENTION";

export type RoomMentionResolution =
  | { ok: true; botId: string; mention?: string; viaCoordinator: boolean; routeKind: RoomRouteKind }
  | { ok: false; code: RoomMentionErrorCode; mention?: string; error: string };

export type RoomMentionsResolution =
  | {
      ok: true;
      botIds: string[];
      mentions: string[];
      viaCoordinator: boolean;
      routeKind: RoomRouteKind;
    }
  | {
      ok: false;
      code: RoomMentionErrorCode;
      mention?: string;
      error: string;
    };

export type DirectMentionResolution =
  | { ok: true }
  | {
      ok: false;
      code: "DIRECT_MENTION_NOT_SUPPORTED";
      mention: string;
      botId: string;
      error: string;
    };

/** 按出现顺序返回去重后的提及名称（不含 @）。 */
export function parseMentions(text: string): string[] {
  const mentions: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(MENTION_TOKEN_PATTERN)) {
    const atIndex = match.index ?? -1;
    const name = match[1];
    if (atIndex < 0 || !name) continue;
    if (!isMentionBoundary(text, atIndex)) continue;
    const rest = text.slice(atIndex + 1 + name.length);
    if (isMentionNameContinuation(rest)) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    mentions.push(name);
  }
  return mentions;
}

function matchBotsByNameOrId(
  bots: MentionCandidateBot[],
  mention: string,
): { kind: "none" } | { kind: "ambiguous"; matches: MentionCandidateBot[] } | { kind: "found"; bot: MentionCandidateBot } {
  const wanted = mention.trim().toLowerCase();
  const matches = new Map<string, MentionCandidateBot>();
  for (const bot of bots) {
    if (bot.name.trim().toLowerCase() === wanted || bot.id.toLowerCase() === wanted) {
      matches.set(bot.id, bot);
    }
  }
  if (matches.size === 0) return { kind: "none" };
  if (matches.size > 1) return { kind: "ambiguous", matches: [...matches.values()] };
  return { kind: "found", bot: matches.values().next().value! };
}

/**
 * 多人房间多 @ 解析（按出现顺序去重并全部依次回应）。
 *
 * 任何提及指向不存在、重名歧义或不在房间内的机器人时立即全部拒绝，绝不半落库或静默回退给协调者。
 * 未提及任何人时路由给仍在房间内的协调者（routeKind = "coordinator"）；
 * 即使显式 @ 了协调者本身，routeKind 也为 "mention" 且 viaCoordinator = false。
 */
export function resolveRoomMentions(input: {
  text: string;
  bots: MentionCandidateBot[];
  activeMemberIds: Iterable<string>;
  removedMemberIds?: Iterable<string>;
  coordinatorBotId: string;
}): RoomMentionsResolution {
  const active = new Set(input.activeMemberIds);
  const removed = new Set(input.removedMemberIds ?? []);
  const mentions = parseMentions(input.text);
  const botIds: string[] = [];
  const resolvedMentions: string[] = [];
  const seenBotIds = new Set<string>();

  for (const mention of mentions) {
    const match = matchBotsByNameOrId(input.bots, mention);
    if (match.kind === "ambiguous") {
      return {
        ok: false,
        code: "AMBIGUOUS_ROOM_MENTION",
        mention,
        error: `@${mention} 存在重名或名称与机器人 ID 冲突，请先修改名称消除歧义`,
      };
    }
    if (match.kind === "none") {
      return {
        ok: false,
        code: "UNKNOWN_ROOM_MEMBER",
        mention,
        error: `@${mention} 不是已存在的机器人`,
      };
    }
    const bot = match.bot;
    if (!active.has(bot.id)) {
      if (removed.has(bot.id)) {
        return {
          ok: false,
          code: "ROOM_MEMBER_REMOVED",
          mention,
          error: `@${mention} 已被移出当前房间，拒绝派发`,
        };
      }
      return {
        ok: false,
        code: "UNKNOWN_ROOM_MEMBER",
        mention,
        error: `@${mention} 不在当前房间成员中，拒绝派发`,
      };
    }
    if (!seenBotIds.has(bot.id)) {
      seenBotIds.add(bot.id);
      botIds.push(bot.id);
      resolvedMentions.push(mention);
    }
  }

  if (botIds.length > 0) {
    return {
      ok: true,
      botIds,
      mentions: resolvedMentions,
      viaCoordinator: false,
      routeKind: "mention",
    };
  }

  if (!input.coordinatorBotId || !active.has(input.coordinatorBotId)) {
    return {
      ok: false,
      code: "ROOM_COORDINATOR_MISSING",
      error: "房间协调者不在成员列表中，拒绝派发",
    };
  }
  return {
    ok: true,
    botIds: [input.coordinatorBotId],
    mentions: [],
    viaCoordinator: true,
    routeKind: "coordinator",
  };
}

/** 兼容单目标接口：底层复用 resolveRoomMentions。 */
export function resolveRoomMention(input: {
  text: string;
  bots: MentionCandidateBot[];
  activeMemberIds: Iterable<string>;
  removedMemberIds?: Iterable<string>;
  coordinatorBotId: string;
}): RoomMentionResolution {
  const res = resolveRoomMentions(input);
  if (!res.ok) return res;
  return {
    ok: true,
    botId: res.botIds[0]!,
    ...(res.mentions[0] ? { mention: res.mentions[0] } : {}),
    viaCoordinator: res.viaCoordinator,
    routeKind: res.routeKind,
  };
}

/**
 * 1 对 1 私聊确定性拦截：
 * 识别到其他已存在成员的显式 @ 时提交前拒绝，提示前往多人房间，不静默换 bot。
 * 自身 @（@currentBot）可正常对话；邮箱与未匹配任何已存在机器人的普通 @ 文本不误拦。
 */
export function resolveDirectMention(input: {
  text: string;
  currentBotId: string;
  bots: MentionCandidateBot[];
}): DirectMentionResolution {
  const mentions = parseMentions(input.text);
  for (const mention of mentions) {
    const match = matchBotsByNameOrId(input.bots, mention);
    if (match.kind === "found") {
      if (match.bot.id !== input.currentBotId) {
        return {
          ok: false,
          code: "DIRECT_MENTION_NOT_SUPPORTED",
          mention,
          botId: match.bot.id,
          error: `当前为 1 对 1 私聊，不支持 @其他成员（@${match.bot.name}），请前往多人房间；已保留输入内容`,
        };
      }
    } else if (match.kind === "ambiguous") {
      const other = match.matches.find((item) => item.id !== input.currentBotId);
      if (other) {
        return {
          ok: false,
          code: "DIRECT_MENTION_NOT_SUPPORTED",
          mention,
          botId: other.id,
          error: `当前为 1 对 1 私聊，不支持 @其他成员（@${mention}），请前往多人房间；已保留输入内容`,
        };
      }
    }
  }
  return { ok: true };
}
