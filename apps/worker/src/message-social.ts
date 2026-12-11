import {
  parseMentions,
  type ApprovalGrantScope,
  type BotInfo,
  type MessageInfo,
  type MessageReactionInfo,
  type RoomInfo,
  type ServerEvent,
  type ThreadInfo,
  type ToolActivity,
  type TurnMode,
  type WorkspaceCheckItemResult,
} from "../../../packages/protocol/src/index.ts";
import { ACTIVE_TURNS, asNumber, asString, jsonResponse, type FinishTurnOptions, type Row } from "./do-utils.ts";
import { messageFromRow } from "./turn-queries.ts";

export interface SocialHost {
  sql: SqlStorage;
  query<T extends Row>(sql: string, ...args: unknown[]): T[];
  one<T extends Row>(sql: string, ...args: unknown[]): T | undefined;
  publish(kind: ServerEvent["kind"], payload: Record<string, unknown>, persist?: boolean): void;
  thread(id: string): ThreadInfo | undefined;
  room(roomId: string): RoomInfo | undefined;
  allBots(): BotInfo[];
  botById(botId: string): BotInfo | undefined;
  answerApproval(
    approvalId: string,
    decision: "allow" | "always" | "deny",
    expectedVersion: number,
    grantScope?: ApprovalGrantScope,
  ): Response;
  finishTurn(
    turnId: string,
    status: "completed" | "failed" | "cancelled",
    error?: string,
    sessionId?: string,
    options?: FinishTurnOptions,
    dispatchNext?: boolean,
  ): void;
  startTurn(threadId: string, text: string, options?: { targetBotId?: string; mode?: TurnMode }): Response;
}

export type ReactionHost = Pick<SocialHost, "sql" | "query" | "one" | "publish" | "thread" | "answerApproval">;

export type PinHost = Pick<SocialHost, "sql" | "one" | "publish">;

export type HoldHost = Pick<
  SocialHost,
  "sql" | "query" | "one" | "publish" | "thread" | "room" | "allBots" | "finishTurn" | "startTurn"
>;

export type BacklogHost = Pick<SocialHost, "sql" | "room" | "allBots" | "publish">;

const ALLOWED_REACTION_RE = /^[\p{Emoji}\p{Extended_Pictographic}\u2600-\u27bf+\-!?]{1,8}$/u;

export function reactToMessage(host: ReactionHost, messageId: string, body: unknown): Response {
  const msgRow = host.one<Row>("SELECT * FROM messages WHERE id = ?", messageId);
  if (!msgRow) return jsonResponse({ error: "消息不存在", code: "MESSAGE_NOT_FOUND" }, 404);
  const input = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const emoji = typeof input.emoji === "string" ? input.emoji.trim() : "";
  if (!emoji || !ALLOWED_REACTION_RE.test(emoji)) {
    return jsonResponse({ error: "无效的表情回应", code: "INVALID_EMOJI" }, 400);
  }
  const now = Date.now();
  const existing = host.one<Row>(
    "SELECT count FROM message_reactions WHERE message_id = ? AND emoji = ?",
    messageId,
    emoji,
  );
  const forceActive = typeof input.active === "boolean" ? input.active : undefined;
  const shouldAdd = forceActive !== undefined ? forceActive : !existing;

  if (shouldAdd) {
    host.sql.exec(
      `INSERT INTO message_reactions(message_id, emoji, count, updated_at)
       VALUES (?, ?, 1, ?)
       ON CONFLICT(message_id, emoji) DO UPDATE SET count = 1, updated_at = excluded.updated_at`,
      messageId,
      emoji,
      now,
    );
  } else {
    host.sql.exec("DELETE FROM message_reactions WHERE message_id = ? AND emoji = ?", messageId, emoji);
  }

  const rows = host.query<Row>(
    "SELECT emoji, count, updated_at FROM message_reactions WHERE message_id = ? ORDER BY updated_at ASC",
    messageId,
  );
  const reactions: MessageReactionInfo[] = rows.map((row) => ({
    emoji: asString(row.emoji),
    count: asNumber(row.count, 1),
    byMe: true,
    updatedAt: asNumber(row.updated_at, now),
  }));
  host.sql.exec(
    "UPDATE messages SET reactions_json = ? WHERE id = ?",
    reactions.length > 0 ? JSON.stringify(reactions) : null,
    messageId,
  );
  const updated = messageFromRow(host.one<Row>("SELECT * FROM messages WHERE id = ?", messageId)!);
  host.publish("message.upsert", { message: updated });

  let resolvedApprovalId: string | undefined;
  let resolvedDecision: "allow" | "deny" | undefined;
  if (shouldAdd && (emoji === "👍" || emoji === "👎")) {
    const turnId = updated.turnId || host.thread(updated.threadId)?.activeTurnId;
    const pendingRow = turnId
      ? host.one<Row>(
          "SELECT id, version FROM approvals WHERE turn_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1",
          turnId,
        )
      : host.one<Row>(
          "SELECT id, version FROM approvals WHERE thread_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1",
          updated.threadId,
        );
    if (pendingRow) {
      const decision: "allow" | "deny" = emoji === "👍" ? "allow" : "deny";
      const approvalRes = host.answerApproval(asString(pendingRow.id), decision, asNumber(pendingRow.version, 0));
      if (approvalRes.ok) {
        resolvedApprovalId = asString(pendingRow.id);
        resolvedDecision = decision;
      }
    }
  }

  return jsonResponse({
    ok: true,
    message: updated,
    ...(resolvedApprovalId ? { resolvedApprovalId, resolvedDecision } : {}),
  });
}

export function pinMessage(host: PinHost, messageId: string, body: unknown): Response {
  const msgRow = host.one<Row>("SELECT * FROM messages WHERE id = ?", messageId);
  if (!msgRow) return jsonResponse({ error: "消息不存在", code: "MESSAGE_NOT_FOUND" }, 404);
  const input = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const nextPinned = typeof input.pinned === "boolean" ? input.pinned : asNumber(msgRow.pinned, 0) === 0;
  host.sql.exec("UPDATE messages SET pinned = ? WHERE id = ?", nextPinned ? 1 : 0, messageId);
  const updated = messageFromRow(host.one<Row>("SELECT * FROM messages WHERE id = ?", messageId)!);
  host.publish("message.upsert", { message: updated });
  return jsonResponse({ ok: true, message: updated });
}

export type ParsedHoldCommand =
  | { kind: "hold" | "resume"; targetAll: false; bot: BotInfo }
  | { kind: "hold" | "resume"; targetAll: true; bots: BotInfo[] };

const EVERYONE_TARGETS = new Set(["everyone", "all", "所有人", "全体", "全部"]);

export function parseMemberHoldCommand(
  text: string,
  bots: readonly BotInfo[],
  room: RoomInfo,
): ParsedHoldCommand | undefined {
  const match = /^(?:\/)?(stop|hold|暂停|resume|恢复)\s+@([^\s，。！？!?,]+)\s*[。！!]?$/i.exec(text.trim());
  if (!match) return undefined;
  const verb = match[1]!.toLowerCase();
  const kind: "hold" | "resume" = verb === "resume" || verb === "恢复" ? "resume" : "hold";
  const targetRef = match[2]!.trim().toLowerCase();
  const activeIds = new Set(room.members.filter((m) => !m.removedAt).map((m) => m.botId));
  const activeBots = bots.filter((b) => activeIds.has(b.id));
  const matched = activeBots.filter(
    (b) => b.name.trim().toLowerCase() === targetRef || b.id.toLowerCase() === targetRef,
  );
  if (matched.length === 1) return { kind, targetAll: false, bot: matched[0]! };
  if (matched.length === 0 && EVERYONE_TARGETS.has(targetRef) && activeBots.length > 0) {
    return { kind, targetAll: true, bots: activeBots };
  }
  return undefined;
}

export function consumeMemberHoldBacklogForRoom(
  host: Pick<HoldHost, "sql" | "query" | "publish" | "startTurn">,
  threadId: string,
  room: RoomInfo,
  bot: Pick<BotInfo, "id" | "name">,
  options: { postNotice?: boolean } = {},
): { backlogCount: number; catchUpTurnStarted: boolean } {
  const now = Date.now();
  const backlogRows = host.query<Row>(
    `SELECT id, from_label, preview FROM room_hold_backlog
     WHERE room_id = ? AND bot_id = ? AND consumed_at IS NULL
     ORDER BY created_at ASC LIMIT 10`,
    room.id,
    bot.id,
  );
  const backlogCount = backlogRows.length;
  if (backlogCount === 0) return { backlogCount: 0, catchUpTurnStarted: false };

  for (const bRow of backlogRows) {
    host.sql.exec("UPDATE room_hold_backlog SET consumed_at = ? WHERE id = ?", now, asString(bRow.id));
  }
  const digest = backlogRows
    .map((r, i) => `${i + 1}. [${asString(r.from_label)}] ${asString(r.preview)}`)
    .join("\n");
  const catchUpPrompt = `你已恢复参与群聊，以下是挂起期间错过的 ${backlogCount} 条提及你的内容，请简要回应或衔接处理：\n${digest}`;
  const turnRes = host.startTurn(threadId, catchUpPrompt, { targetBotId: bot.id, mode: "execute" });
  const catchUpTurnStarted = turnRes.ok;

  if (options.postNotice) {
    const ackMsg: MessageInfo = {
      id: crypto.randomUUID(),
      threadId,
      role: "assistant",
      botId: room.coordinatorBotId,
      text: `已恢复 @${bot.name} 参与群聊（已整理 ${backlogCount} 条挂起期间消息${catchUpTurnStarted ? "并唤醒回应" : ""}）。`,
      thought: "",
      tools: [],
      createdAt: now + 1,
      streaming: false,
    };
    host.sql.exec(
      `INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, created_at, streaming)
       VALUES (?, ?, NULL, 'assistant', ?, '', '[]', ?, ?, 0)`,
      ackMsg.id,
      threadId,
      ackMsg.text,
      ackMsg.botId ?? null,
      ackMsg.createdAt,
    );
    host.publish("message.upsert", { message: ackMsg });
  }
  return { backlogCount, catchUpTurnStarted };
}

export function recordMutedMentionsToBacklog(
  host: BacklogHost,
  thread: ThreadInfo,
  room: RoomInfo,
  text: string,
  sourceMessageId: string,
  fromLabel: string,
): number {
  const tokens = parseMentions(text);
  if (tokens.length === 0) return 0;
  const mutedIds = new Set(room.members.filter((m) => !m.removedAt && m.muted).map((m) => m.botId));
  if (mutedIds.size === 0) return 0;
  const mutedBots = host.allBots().filter((b) => mutedIds.has(b.id));
  const now = Date.now();
  const preview = text.replace(/\s+/g, " ").trim().slice(0, 180);
  const recorded = new Set<string>();

  for (const token of tokens) {
    const lower = token.toLowerCase();
    const match = mutedBots.find((b) => b.name.trim().toLowerCase() === lower || b.id.toLowerCase() === lower);
    if (!match || recorded.has(match.id)) continue;
    recorded.add(match.id);
    host.sql.exec(
      `INSERT INTO room_hold_backlog(id, room_id, thread_id, bot_id, source_message_id, from_label, preview, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      crypto.randomUUID(),
      room.id,
      thread.id,
      match.id,
      sourceMessageId,
      fromLabel.slice(0, 80),
      preview,
      now,
    );
  }
  if (recorded.size > 0) {
    const updatedRoom = host.room(room.id);
    if (updatedRoom) host.publish("room.upsert", { room: updatedRoom });
  }
  return recorded.size;
}

export function executeMemberHoldCommand(
  host: HoldHost,
  thread: ThreadInfo,
  room: RoomInfo,
  cmd: ParsedHoldCommand,
  rawUserText: string,
): Response {
  const now = Date.now();
  const isHold = cmd.kind === "hold";
  const userMsg: MessageInfo = {
    id: crypto.randomUUID(),
    threadId: thread.id,
    role: "user",
    text: rawUserText,
    thought: "",
    tools: [],
    createdAt: now,
  };
  host.sql.exec(
    `INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, created_at, streaming)
     VALUES (?, ?, NULL, 'user', ?, '', '[]', NULL, ?, 0)`,
    userMsg.id,
    thread.id,
    userMsg.text,
    now,
  );
  host.publish("message.upsert", { message: userMsg });

  const targets = cmd.targetAll ? cmd.bots : [cmd.bot];
  for (const b of targets) {
    host.sql.exec(
      "UPDATE room_members SET muted = ? WHERE room_id = ? AND bot_id = ?",
      isHold ? 1 : 0,
      room.id,
      b.id,
    );
  }
  host.sql.exec("UPDATE rooms SET updated_at = ?, version = version + 1 WHERE id = ?", now, room.id);

  let cancelledTurns = 0;
  let resumedBacklogCount = 0;
  let catchUpTurnStarted = false;

  if (isHold) {
    for (const b of targets) {
      const activeRows = host.query<Row>(
        `SELECT id FROM turns
         WHERE thread_id = ? AND bot_id = ? AND status IN (${ACTIVE_TURNS.map(() => "?").join(",")})`,
        thread.id,
        b.id,
        ...ACTIVE_TURNS,
      );
      for (const r of activeRows) {
        host.finishTurn(asString(r.id), "cancelled", `用户已挂起 @${b.name}`, undefined, { failureClass: "none" }, false);
        cancelledTurns += 1;
      }
    }
  } else {
    for (const b of targets) {
      const res = consumeMemberHoldBacklogForRoom(host, thread.id, room, b);
      resumedBacklogCount += res.backlogCount;
      if (res.catchUpTurnStarted) catchUpTurnStarted = true;
    }
  }

  const targetLabel = cmd.targetAll ? "全体成员" : `@${cmd.bot.name}`;
  const noticeText = isHold
    ? `已将${targetLabel}设为临时挂起状态${cancelledTurns > 0 ? `（并停止 ${cancelledTurns} 条待执行回复）` : ""}；后续 @${cmd.targetAll ? "成员" : cmd.bot.name} 将先记录到待收队列。`
    : `已恢复${targetLabel}参与群聊${resumedBacklogCount > 0 ? `（已整理 ${resumedBacklogCount} 条挂起期间消息${catchUpTurnStarted ? "并唤醒回应" : ""}）` : ""}。`;
  const ackMsg: MessageInfo = {
    id: crypto.randomUUID(),
    threadId: thread.id,
    role: "assistant",
    botId: room.coordinatorBotId,
    text: noticeText,
    thought: "",
    tools: [],
    createdAt: now + 1,
    streaming: false,
  };
  host.sql.exec(
    `INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, created_at, streaming)
     VALUES (?, ?, NULL, 'assistant', ?, '', '[]', ?, ?, 0)`,
    ackMsg.id,
    thread.id,
    ackMsg.text,
    ackMsg.botId ?? null,
    ackMsg.createdAt,
  );
  host.publish("message.upsert", { message: ackMsg });

  const updatedRoom = host.room(room.id)!;
  host.publish("room.upsert", { room: updatedRoom });
  return jsonResponse({
    ok: true,
    handledCommand: cmd.kind,
    botId: cmd.targetAll ? undefined : cmd.bot.id,
    targetAll: cmd.targetAll,
    message: userMsg,
    noticeMessage: ackMsg,
    room: updatedRoom,
  }, 201);
}

export function computeNextStepSuggestion(input: {
  mode: string;
  assistantText: string;
  tools: ToolActivity[];
  autoCheckResults?: WorkspaceCheckItemResult[];
  isRoom?: boolean;
}): string | undefined {
  const { mode, assistantText, tools, autoCheckResults, isRoom } = input;
  const cleanText = assistantText.trim();
  if (!cleanText && tools.length === 0) return undefined;

  if (autoCheckResults && autoCheckResults.some((item) => !item.ok)) {
    return "请修复上面自动检查报错的命令并重新验证";
  }
  if (mode === "plan") {
    return "按以上方案开始执行第一步，修改前先确认涉及的文件";
  }
  if (mode === "learn") {
    return "把刚才学的重点整理成一份可运行示例或实战练习";
  }
  const hasMutationTool = tools.some((t) =>
    ["edit", "write", "write_file", "edit_file", "patch", "apply_patch"].some((k) => `${t.title ?? ""} ${t.kind ?? ""}`.toLowerCase().includes(k)),
  );
  if (hasMutationTool) {
    return isRoom ? "@成员 交叉检查刚刚的改动并运行测试" : "检查刚刚修改的文件 diff，或运行测试验证";
  }
  const hasReadOrShell = tools.some((t) =>
    ["read", "grep", "glob", "search", "shell", "bash", "run_command"].some((k) => `${t.title ?? ""} ${t.kind ?? ""}`.toLowerCase().includes(k)),
  );
  if (hasReadOrShell) {
    return "基于以上排查结果直接给出具体修改并验证";
  }
  const tail = cleanText.slice(-160);
  if (/(?:要|需要|是否|可以).{0,24}[？?]/.test(tail)) {
    return "可以，按你推荐的方案继续推进";
  }
  if (cleanText.length >= 120) {
    return "继续推进下一步，并总结关键变更或风险点";
  }
  return undefined;
}
