import { ROOM_TEMPLATES } from "../../../packages/protocol/src/index.ts";
import type { BotInfo, DaemonToCloud, RoomInfo } from "../../../packages/protocol/src/index.ts";
import type { CToolBinding, CToolHostContext, ValidatedCToolContext } from "./c-tools-handler.ts";
import { asNumber, asString } from "./do-utils.ts";

const MAX_CREATED_ROOMS_PER_TURN = 4;
const MAX_CREATED_BOTS_PER_TURN = 4;
const MAX_ASK_MODEL_PER_TURN = 3;

type RoomMutationOutcome =
  | { ok: true; data: Record<string, unknown>; receiptDetail?: Record<string, unknown>; targetId?: string }
  | { ok: false; code: string; error: string };

async function readRoomResponse(res: Response): Promise<RoomMutationOutcome> {
  let body: Record<string, unknown> = {};
  try {
    const parsed = await res.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>;
    }
  } catch {
    body = {};
  }
  if (!res.ok) {
    return {
      ok: false,
      code: asString(body.code, `HTTP_${res.status}`),
      error: asString(body.error, "群聊操作失败"),
    };
  }
  return { ok: true, data: body };
}

function resolveBotByRef(bots: readonly BotInfo[], rawRef: string): { bot?: BotInfo; error?: string } {
  const clean = rawRef.trim().replace(/^@+/, "");
  if (!clean) return { error: "伙伴标识不能为空" };
  const exactId = bots.find((bot) => bot.id === clean);
  if (exactId) return { bot: exactId };
  const lower = clean.toLowerCase();
  const byName = bots.filter((bot) => bot.name.trim().toLowerCase() === lower);
  if (byName.length === 1) return { bot: byName[0] };
  if (byName.length > 1) return { error: `存在多个同名伙伴「${clean}」，请改传 exact botId` };
  return { error: `找不到伙伴「${clean}」，请先调用 list_bots 核对名称或 ID` };
}

function resolveRoomByRef(rooms: readonly RoomInfo[], rawRef: string): { room?: RoomInfo; error?: string } {
  const clean = rawRef.trim();
  if (!clean) return { error: "请提供群聊 ID 或完整群名称" };
  const byId = rooms.find((room) => room.id === clean);
  if (byId) return { room: byId };
  const lower = clean.toLowerCase();
  const byTitle = rooms.filter((room) => room.title.trim().toLowerCase() === lower);
  if (byTitle.length === 1) return { room: byTitle[0] };
  if (byTitle.length > 1) return { error: `存在多个同名群聊「${clean}」，请传入 exact roomId` };
  return { error: `找不到群聊「${clean}」，请先调用 list_bots 核对现有群聊` };
}

function activeMemberSummary(room: RoomInfo) {
  return room.members
    .filter((member) => !member.removedAt)
    .map((member) => ({ botId: member.botId, name: member.name, role: member.role }));
}

export function executeListBots(
  ctx: CToolHostContext,
  message: Extract<DaemonToCloud, { type: "tool.call" }>,
  binding: CToolBinding,
  claimed: ValidatedCToolContext,
): void {
  const { args, approvalId, startedAt, finishCall } = claimed;
  if (Object.keys(args).length > 0) {
    finishCall("failed", "UNKNOWN_ARGUMENT", undefined);
    ctx.rejectToolCall(message, binding, "UNKNOWN_ARGUMENT", "list_bots 不接受任何参数");
    return;
  }
  const bots = ctx.allBots().map((bot) => ({
    id: bot.id,
    name: bot.name,
    roleDescription: bot.roleDescription ?? "",
    system: bot.system === true,
    model: bot.model,
  }));
  const rooms = (ctx.rooms?.() ?? []).map((room) => ({
    id: room.id,
    title: room.title,
    coordinatorBotId: room.coordinatorBotId,
    members: activeMemberSummary(room),
    announcement: room.settings?.announcement ?? "",
    autoReplies: room.settings?.autoReplies ?? 0,
    ...(room.archivedAt ? { archivedAt: room.archivedAt } : {}),
  }));
  const templates = ROOM_TEMPLATES.map((tpl) => ({
    id: tpl.id,
    title: tpl.title,
    summary: tpl.summary,
    autoRoundLimit: tpl.autoRoundLimit,
    announcement: tpl.announcement,
    roles: tpl.roles.map((role) => ({ name: role.name, role: role.role, roleDescription: role.roleDescription })),
  }));
  const models = (ctx.availableModels?.() ?? [])
    .filter((m) => m.executable !== false)
    .map((m) => ({ id: m.id, label: m.label }));
  const result = { bots, rooms, templates, models };
  finishCall("completed", null, { botCount: bots.length, roomCount: rooms.length });
  ctx.recordTrace(message.turnId, `ctool:${message.requestId}:list_bots`, "tool", {
    tool: "list_bots", approvalId, botCount: bots.length, roomCount: rooms.length, durationMs: Date.now() - startedAt,
  });
  ctx.replyToolCall(message.requestId, binding, { ok: true, result }, message.turnId);
}

async function handleCreateRoomAction(
  ctx: CToolHostContext,
  message: Extract<DaemonToCloud, { type: "tool.call" }>,
  claimed: ValidatedCToolContext,
): Promise<RoomMutationOutcome> {
  const { thread, args } = claimed;
  if (thread.kind !== "direct") {
    return { ok: false, code: "DIRECT_CHAT_ONLY", error: "请在直聊或主对话中组建新群聊，不能在群聊内嵌套建群" };
  }
  if (!ctx.createRoom) {
    return { ok: false, code: "ROOM_UNAVAILABLE", error: "当前环境不支持在对话中创建群聊" };
  }
  const createdSoFar = asNumber(
    ctx.one(
      `SELECT COUNT(*) AS count FROM tool_calls
       WHERE turn_id = ? AND tool = 'manage_room' AND status = 'completed' AND response_json LIKE '%"action":"create"%'`,
      message.turnId,
    )?.count,
    0,
  );
  if (createdSoFar >= MAX_CREATED_ROOMS_PER_TURN) {
    return { ok: false, code: "TURN_BUDGET_EXCEEDED", error: `单轮最多创建 ${MAX_CREATED_ROOMS_PER_TURN} 个群聊` };
  }

  const templateId = typeof args.templateId === "string" ? args.templateId.trim() : "";
  const name = typeof args.name === "string" ? args.name.trim() : "";
  const announcement = typeof args.announcement === "string" ? args.announcement : undefined;
  const autoRoundLimit = typeof args.autoReplies === "number" ? args.autoReplies : undefined;
  const routingMode = args.routingMode === "coordinator" || args.routingMode === "smart" ? args.routingMode : undefined;

  if (templateId) {
    return readRoomResponse(ctx.createRoom({
      templateId,
      ...(name ? { title: name } : {}),
      ...(announcement !== undefined ? { announcement } : {}),
      ...(autoRoundLimit !== undefined ? { autoRoundLimit } : {}),
      ...(routingMode ? { routingMode } : {}),
    }));
  }

  if (!name || name.length > 100) {
    return { ok: false, code: "INVALID_ROOM", error: "新建群聊必须提供 1–100 字的名称 name" };
  }
  const allBots = ctx.allBots();
  const memberIds: string[] = [];
  if (Array.isArray(args.members)) {
    for (const raw of args.members) {
      if (typeof raw !== "string") return { ok: false, code: "INVALID_ARGS", error: "members 必须是伙伴名称或 ID 数组" };
      const matched = resolveBotByRef(allBots, raw);
      if (!matched.bot) return { ok: false, code: "UNKNOWN_ROOM_MEMBER", error: matched.error! };
      if (!memberIds.includes(matched.bot.id)) memberIds.push(matched.bot.id);
    }
  }
  let coordinatorId: string | undefined;
  if (typeof args.coordinator === "string" && args.coordinator.trim()) {
    const matchedCoord = resolveBotByRef(allBots, args.coordinator);
    if (!matchedCoord.bot) return { ok: false, code: "UNKNOWN_ROOM_MEMBER", error: matchedCoord.error! };
    coordinatorId = matchedCoord.bot.id;
    if (!memberIds.includes(coordinatorId)) memberIds.unshift(coordinatorId);
  }
  if (memberIds.length === 0) {
    return { ok: false, code: "MISSING_MEMBERS", error: "新建自定义群聊需至少指定 1 位成员（members 或 templateId）" };
  }
  if (!coordinatorId) {
    coordinatorId = memberIds.includes(claimed.turnBotId) ? claimed.turnBotId : memberIds[0]!;
  }
  return readRoomResponse(ctx.createRoom({
    title: name,
    coordinatorBotId: coordinatorId,
    memberIds,
    ...(announcement !== undefined ? { announcement } : {}),
    ...(autoRoundLimit !== undefined ? { autoRoundLimit } : {}),
    ...(routingMode ? { routingMode } : {}),
  }));
}

async function handleExistingRoomAction(
  ctx: CToolHostContext,
  claimed: ValidatedCToolContext,
  action: "rename" | "set_announcement" | "add_members" | "remove_members" | "new_topic",
): Promise<RoomMutationOutcome> {
  const { thread, roomId, turnBotId, args } = claimed;
  const caller = ctx.botById(turnBotId);
  const rooms = ctx.rooms?.() ?? [];
  let targetRoom: RoomInfo | undefined;
  if (thread.kind === "room") {
    targetRoom = roomId ? (ctx.room?.(roomId) ?? rooms.find((r) => r.id === roomId)) : undefined;
    if (!targetRoom) return { ok: false, code: "ROOM_NOT_FOUND", error: "当前群聊不存在" };
    if (typeof args.room === "string" && args.room.trim()) {
      const ref = args.room.trim();
      if (ref !== targetRoom.id && ref.toLowerCase() !== targetRoom.title.trim().toLowerCase()) {
        return { ok: false, code: "ROOM_SCOPE_FORBIDDEN", error: "在群聊内只能修改当前群聊" };
      }
    }
  } else {
    const rawRef = typeof args.room === "string" ? args.room : "";
    const resolved = resolveRoomByRef(rooms, rawRef);
    if (!resolved.room) return { ok: false, code: "ROOM_NOT_FOUND", error: resolved.error! };
    targetRoom = resolved.room;
    const isCallerMember = targetRoom.members.some((m) => !m.removedAt && m.botId === turnBotId);
    if (!caller?.system && !isCallerMember) {
      return { ok: false, code: "ROOM_PERMISSION_DENIED", error: "非主助手仅能管理自己所在的群聊" };
    }
  }

  if (action === "rename") {
    const name = typeof args.name === "string" ? args.name.trim() : "";
    if (!name || name.length > 100) return { ok: false, code: "INVALID_ROOM", error: "rename 需要 1–100 字的 name" };
    if (!ctx.updateRoomSettings) return { ok: false, code: "ROOM_UNAVAILABLE", error: "无法更新群设置" };
    const out = await readRoomResponse(ctx.updateRoomSettings(targetRoom.id, { expectedVersion: targetRoom.version, title: name }));
    return out.ok ? { ...out, targetId: targetRoom.id, receiptDetail: { roomId: targetRoom.id, prevTitle: targetRoom.title } } : out;
  }
  if (action === "set_announcement") {
    if (typeof args.announcement !== "string" || args.announcement.length > 4000) {
      return { ok: false, code: "INVALID_ANNOUNCEMENT", error: "set_announcement 需要字符串格式、4000 字以内的 announcement" };
    }
    if (!ctx.updateRoomSettings) return { ok: false, code: "ROOM_UNAVAILABLE", error: "无法更新群公告" };
    const prevAnnouncement = targetRoom.settings?.announcement ?? "";
    const out = await readRoomResponse(ctx.updateRoomSettings(targetRoom.id, {
      expectedVersion: targetRoom.version,
      announcement: args.announcement.trim(),
    }));
    return out.ok ? { ...out, targetId: targetRoom.id, receiptDetail: { roomId: targetRoom.id, prevAnnouncement } } : out;
  }
  if (action === "new_topic") {
    if (!ctx.createRoomTopic) return { ok: false, code: "ROOM_UNAVAILABLE", error: "无法新建群话题" };
    const title = typeof args.name === "string" && args.name.trim() ? args.name.trim() : "新话题";
    const out = await readRoomResponse(ctx.createRoomTopic(targetRoom.id, { title }));
    const createdThread = out.ok && out.data.thread && typeof out.data.thread === "object"
      ? (out.data.thread as { id?: string })
      : undefined;
    return out.ok
      ? { ...out, targetId: targetRoom.id, receiptDetail: { roomId: targetRoom.id, topicThreadId: createdThread?.id ?? "" } }
      : out;
  }

  const rawMembers = Array.isArray(args.members) ? args.members : [];
  if (rawMembers.length === 0) {
    return { ok: false, code: "MISSING_MEMBERS", error: `${action} 需要非空的 members 列表` };
  }
  const allBots = ctx.allBots();
  const botIds: string[] = [];
  for (const raw of rawMembers) {
    if (typeof raw !== "string") return { ok: false, code: "INVALID_ARGS", error: "members 必须是伙伴名称或 ID 数组" };
    const matched = resolveBotByRef(allBots, raw);
    if (!matched.bot) return { ok: false, code: "UNKNOWN_ROOM_MEMBER", error: matched.error! };
    if (!botIds.includes(matched.bot.id)) botIds.push(matched.bot.id);
  }
  const existingActiveIds = new Set(targetRoom.members.filter((m) => !m.removedAt).map((m) => m.botId));
  let lastData: Record<string, unknown> = { room: targetRoom };
  for (const botId of botIds) {
    const res = action === "add_members"
      ? ctx.addRoomMember?.(targetRoom.id, { botId })
      : ctx.removeRoomMember?.(targetRoom.id, botId);
    if (!res) return { ok: false, code: "ROOM_UNAVAILABLE", error: "当前环境不支持调整群成员" };
    const out = await readRoomResponse(res);
    if (!out.ok) return out;
    lastData = out.data;
  }
  const receiptDetail = action === "add_members"
    ? { roomId: targetRoom.id, addedBotIds: botIds.filter((id) => !existingActiveIds.has(id)) }
    : { roomId: targetRoom.id, removedBotIds: botIds.filter((id) => existingActiveIds.has(id)) };
  return { ok: true, data: lastData, targetId: targetRoom.id, receiptDetail };
}

export async function executeManageRoom(
  ctx: CToolHostContext,
  message: Extract<DaemonToCloud, { type: "tool.call" }>,
  binding: CToolBinding,
  claimed: ValidatedCToolContext,
): Promise<void> {
  const { args, approvalId, startedAt, finishCall } = claimed;
  const allowedKeys = new Set(["action", "room", "name", "templateId", "members", "coordinator", "announcement", "autoReplies", "routingMode"]);
  if (Object.keys(args).some((key) => !allowedKeys.has(key))) {
    finishCall("failed", "UNKNOWN_ARGUMENT", undefined);
    ctx.rejectToolCall(message, binding, "UNKNOWN_ARGUMENT", "manage_room 包含不支持的参数字段");
    return;
  }
  const action = typeof args.action === "string" ? args.action : "";
  if (!["create", "rename", "set_announcement", "add_members", "remove_members", "new_topic"].includes(action)) {
    finishCall("failed", "INVALID_ACTION", undefined);
    ctx.rejectToolCall(message, binding, "INVALID_ACTION", "action 必须是 create/rename/set_announcement/add_members/remove_members/new_topic 之一");
    return;
  }

  const outcome = action === "create"
    ? await handleCreateRoomAction(ctx, message, claimed)
    : await handleExistingRoomAction(
        ctx,
        claimed,
        action as "rename" | "set_announcement" | "add_members" | "remove_members" | "new_topic",
      );

  if (!outcome.ok) {
    finishCall("failed", outcome.code, undefined);
    ctx.recordTrace(message.turnId, `ctool:${message.requestId}:manage_room`, "tool", {
      tool: "manage_room", approvalId, action, code: outcome.code, durationMs: Date.now() - startedAt,
    });
    ctx.replyToolCall(message.requestId, binding, { ok: false, code: outcome.code, error: outcome.error }, message.turnId);
    return;
  }

  const room = outcome.data.room as RoomInfo | undefined;
  const active = room ? activeMemberSummary(room) : [];
  const summary = !room
    ? `群聊操作 ${action} 已完成`
    : action === "create"
      ? `已创建群聊「${room.title}」（${active.length} 位成员）`
      : action === "set_announcement"
        ? (room.settings?.announcement ? `已更新群「${room.title}」公告（${room.settings.announcement.length} 字）` : `已清空群「${room.title}」公告`)
        : action === "new_topic"
          ? `已在群「${room.title}」开启新话题`
          : `已更新群聊「${room.title}」（${active.length} 位成员）`;
  const receipt = room && ctx.recordTeamChange
    ? ctx.recordTeamChange({
        threadId: claimed.thread.id,
        turnId: message.turnId,
        kind: "manage_room",
        action,
        targetId: outcome.targetId ?? room.id,
        summary,
        undoable: true,
        detail: outcome.receiptDetail ?? { roomId: room.id },
      })
    : undefined;
  const result = {
    action,
    ...(room ? {
      roomId: room.id,
      title: room.title,
      threadId: room.threadId,
      coordinatorBotId: room.coordinatorBotId,
      members: active,
      announcement: room.settings?.announcement ?? "",
    } : {}),
    ...(receipt ? { receiptId: receipt.id, undoable: true } : {}),
    summary,
  };
  finishCall("completed", null, result);
  ctx.recordTrace(message.turnId, `ctool:${message.requestId}:manage_room`, "tool", {
    tool: "manage_room",
    approvalId,
    action,
    ...(room ? { roomId: room.id } : {}),
    durationMs: Date.now() - startedAt,
  });
  ctx.replyToolCall(message.requestId, binding, { ok: true, result }, message.turnId);
}

export async function executeCreateBot(
  ctx: CToolHostContext,
  message: Extract<DaemonToCloud, { type: "tool.call" }>,
  binding: CToolBinding,
  claimed: ValidatedCToolContext,
): Promise<void> {
  const { args, approvalId, startedAt, finishCall } = claimed;
  const allowedKeys = new Set(["name", "roleDescription", "instructions", "model", "avatar"]);
  if (Object.keys(args).some((key) => !allowedKeys.has(key))) {
    finishCall("failed", "UNKNOWN_ARGUMENT", undefined);
    ctx.rejectToolCall(message, binding, "UNKNOWN_ARGUMENT", "create_bot 包含不支持的参数字段");
    return;
  }
  if (!ctx.createBot) {
    finishCall("failed", "BOT_UNAVAILABLE", undefined);
    ctx.rejectToolCall(message, binding, "BOT_UNAVAILABLE", "当前环境不支持创建伙伴");
    return;
  }
  const createdSoFar = asNumber(
    ctx.one("SELECT COUNT(*) AS count FROM tool_calls WHERE turn_id = ? AND tool = 'create_bot' AND status = 'completed'", message.turnId)?.count,
    0,
  );
  if (createdSoFar >= MAX_CREATED_BOTS_PER_TURN) {
    finishCall("failed", "TURN_BUDGET_EXCEEDED", undefined);
    ctx.rejectToolCall(message, binding, "TURN_BUDGET_EXCEEDED", `单轮最多创建 ${MAX_CREATED_BOTS_PER_TURN} 个新伙伴`);
    return;
  }
  const name = typeof args.name === "string" ? args.name.trim() : "";
  const roleDescription = typeof args.roleDescription === "string" ? args.roleDescription.trim() : "";
  const instructions = typeof args.instructions === "string" ? args.instructions.trim() : "";
  if (!name || name.length > 60 || !roleDescription || roleDescription.length > 240 || !instructions || instructions.length > 4000) {
    finishCall("failed", "INVALID_BOT", undefined);
    ctx.rejectToolCall(message, binding, "INVALID_BOT", "create_bot 需要有效的 name(1-60)、roleDescription(1-240) 与 instructions(1-4000)");
    return;
  }
  const duplicate = ctx.allBots().find((b) => b.name.trim().toLowerCase() === name.toLowerCase());
  if (duplicate) {
    const result = { botId: duplicate.id, name: duplicate.name, model: duplicate.model, reused: true, summary: `伙伴「${duplicate.name}」已存在，直接复用 (${duplicate.id})` };
    finishCall("completed", null, result);
    ctx.replyToolCall(message.requestId, binding, { ok: true, result }, message.turnId);
    return;
  }
  const models = ctx.availableModels?.() ?? [];
  const requestedModel = typeof args.model === "string" ? args.model.trim() : "";
  const matchedModel = requestedModel
    ? models.find((m) => m.id === requestedModel || m.label.toLowerCase() === requestedModel.toLowerCase())
    : undefined;
  const fallbackModel = models.find((m) => m.executable !== false)?.id ?? ctx.engine().defaultModel;
  const chosenModel = matchedModel?.id ?? fallbackModel;
  const avatar = typeof args.avatar === "string" && args.avatar.trim() ? args.avatar.trim().slice(0, 160) : "🤖";

  const out = await readRoomResponse(ctx.createBot({
    name,
    roleDescription,
    instructions,
    model: chosenModel,
    avatar,
  }));
  if (!out.ok || !out.data.bot || typeof out.data.bot !== "object") {
    finishCall("failed", out.ok ? "BOT_CREATE_FAILED" : out.code, undefined);
    ctx.replyToolCall(message.requestId, binding, { ok: false, code: out.ok ? "BOT_CREATE_FAILED" : out.code, error: out.ok ? "创建伙伴失败" : out.error }, message.turnId);
    return;
  }
  const bot = out.data.bot as BotInfo;
  const summary = `已新建伙伴「${bot.name}」（${roleDescription.slice(0, 40)}）`;
  const receipt = ctx.recordTeamChange?.({
    threadId: claimed.thread.id,
    turnId: message.turnId,
    kind: "create_bot",
    action: "create",
    targetId: bot.id,
    summary,
    undoable: true,
    detail: { botId: bot.id, botName: bot.name },
  });
  const result = {
    botId: bot.id,
    name: bot.name,
    model: bot.model,
    roleDescription: bot.roleDescription ?? roleDescription,
    ...(receipt ? { receiptId: receipt.id, undoable: true } : {}),
    summary,
  };
  finishCall("completed", null, result);
  ctx.recordTrace(message.turnId, `ctool:${message.requestId}:create_bot`, "tool", {
    tool: "create_bot", approvalId, botId: bot.id, durationMs: Date.now() - startedAt,
  });
  ctx.replyToolCall(message.requestId, binding, { ok: true, result }, message.turnId);
}

export async function executeAskModel(
  ctx: CToolHostContext,
  message: Extract<DaemonToCloud, { type: "tool.call" }>,
  binding: CToolBinding,
  claimed: ValidatedCToolContext,
): Promise<void> {
  const { args, approvalId, startedAt, finishCall } = claimed;
  const allowedKeys = new Set(["model", "question"]);
  if (Object.keys(args).some((key) => !allowedKeys.has(key))) {
    finishCall("failed", "UNKNOWN_ARGUMENT", undefined);
    ctx.rejectToolCall(message, binding, "UNKNOWN_ARGUMENT", "ask_model 只接受 model 与 question");
    return;
  }
  if (claimed.thread.kind === "lane" || ctx.botTaskByChildTurn(message.turnId)) {
    finishCall("failed", "RECURSION_FORBIDDEN", undefined);
    ctx.rejectToolCall(message, binding, "RECURSION_FORBIDDEN", "子工作线程不能再次调用 ask_model");
    return;
  }
  const askedSoFar = asNumber(
    ctx.one("SELECT COUNT(*) AS count FROM tool_calls WHERE turn_id = ? AND tool = 'ask_model' AND status = 'completed'", message.turnId)?.count,
    0,
  );
  if (askedSoFar >= MAX_ASK_MODEL_PER_TURN) {
    finishCall("failed", "TURN_BUDGET_EXCEEDED", undefined);
    ctx.rejectToolCall(message, binding, "TURN_BUDGET_EXCEEDED", `单轮最多跨模型复核 ${MAX_ASK_MODEL_PER_TURN} 次`);
    return;
  }
  const rawModel = typeof args.model === "string" ? args.model.trim() : "";
  const question = typeof args.question === "string" ? args.question.trim() : "";
  if (!rawModel || !question || question.length > 4000) {
    finishCall("failed", "INVALID_ARGS", undefined);
    ctx.rejectToolCall(message, binding, "INVALID_ARGS", "ask_model 需要有效的 model 与 question(1-4000)");
    return;
  }
  const executableModels = (ctx.availableModels?.() ?? []).filter((m) => m.executable !== false);
  const lower = rawModel.toLowerCase();
  const chosen = executableModels.find((m) => m.id === rawModel)
    ?? executableModels.find((m) => m.id.toLowerCase() === lower || m.label.toLowerCase() === lower)
    ?? executableModels.find((m) => m.id.toLowerCase().includes(lower) || m.label.toLowerCase().includes(lower));
  if (!chosen) {
    const sample = executableModels.slice(0, 6).map((m) => `${m.label}(${m.id})`).join("、");
    finishCall("failed", "MODEL_NOT_FOUND", undefined);
    ctx.replyToolCall(message.requestId, binding, { ok: false, code: "MODEL_NOT_FOUND", error: `未找到可用模型「${rawModel}」。可选模型：${sample || "无"}` }, message.turnId);
    return;
  }
  if (!ctx.createThread || !ctx.startTurn) {
    finishCall("failed", "THREAD_UNAVAILABLE", undefined);
    ctx.rejectToolCall(message, binding, "THREAD_UNAVAILABLE", "当前环境不支持发起跨模型复核");
    return;
  }

  const childThread = ctx.createThread(claimed.turnBotId, {
    kind: "lane",
    parentThreadId: claimed.thread.id,
    title: `复核 · ${chosen.label}`.slice(0, 80),
    model: chosen.id,
    ...(claimed.thread.cwd ? { cwd: claimed.thread.cwd } : {}),
  });
  if (!childThread) {
    finishCall("failed", "THREAD_CREATE_FAILED", undefined);
    ctx.rejectToolCall(message, binding, "THREAD_CREATE_FAILED", "创建跨模型复核子会话失败");
    return;
  }
  const prompt = `你正在执行一次独立的第二意见/复核请求（只读上下文，不修改文件，请直接给出客观结论与依据）：\n\n${question}`;
  const turnRes = ctx.startTurn(childThread.id, prompt, {
    mode: "execute",
    readonly: true,
    ...(claimed.thread.cwd ? { cwd: claimed.thread.cwd } : {}),
  });
  const turnData = await readRoomResponse(turnRes);
  if (!turnData.ok || !turnData.data.turn || typeof turnData.data.turn !== "object") {
    finishCall("failed", turnData.ok ? "TURN_START_FAILED" : turnData.code, undefined);
    ctx.replyToolCall(message.requestId, binding, { ok: false, code: turnData.ok ? "TURN_START_FAILED" : turnData.code, error: turnData.ok ? "启动复核失败" : turnData.error }, message.turnId);
    return;
  }
  const childTurnId = asString((turnData.data.turn as { id?: string }).id);
  const completion = childTurnId && ctx.awaitTurnCompletion
    ? await ctx.awaitTurnCompletion(childTurnId, 75_000)
    : { status: "running", text: "" };

  const summary = completion.status === "completed"
    ? `模型 ${chosen.label} 已完成独立复核`
    : completion.status === "running"
      ? `模型 ${chosen.label} 仍在运行中，可在子会话查看完整结论`
      : `模型 ${chosen.label} 复核结束（${completion.status}）`;
  const result = {
    childThreadId: childThread.id,
    childTurnId,
    model: chosen.id,
    modelLabel: chosen.label,
    status: completion.status,
    answer: completion.text || completion.error || "子会话仍在后台推理，请点击查看详情。",
    summary,
  };
  finishCall("completed", null, result);
  ctx.recordTrace(message.turnId, `ctool:${message.requestId}:ask_model`, "tool", {
    tool: "ask_model", approvalId, model: chosen.id, childThreadId: childThread.id, durationMs: Date.now() - startedAt,
  });
  ctx.replyToolCall(message.requestId, binding, { ok: true, result }, message.turnId);
}
