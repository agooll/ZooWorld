import {
  BUILT_IN_SKILLS,
  DEFAULT_MODEL,
  ROOM_TEMPLATES,
  normalizeLegacyModelId,
  pickUniqueBotAvatar,
} from "../../../packages/protocol/src/index.ts";
import type {
  BotInfo,
  EngineInfo,
  MessageInfo,
  RoomSettings,
  ServerEvent,
  SkillItem,
  ThreadInfo,
} from "../../../packages/protocol/src/index.ts";
import { ACTIVE_TURNS, asString, jsonResponse, type FinishTurnOptions, type Row } from "./do-utils.ts";
import { deleteGoalBudgetLedgerForThreads } from "./goal-budget.ts";
import { deleteRoomMemoryTerms } from "./memory-index.ts";
import { isRoomMember, roomById, roomError, type RoomQueryHost } from "./room-queries.ts";
import { DEFAULT_ROOM_CONNECTORS, defaultRoomSettings, parseRoomSettings, type BotSettingsPayload } from "./room-settings.ts";

export interface RoomCommandHost extends RoomQueryHost {
  sql: SqlStorage;
  runTx<T>(fn: () => T): T;
  publish(kind: ServerEvent["kind"], payload: Record<string, unknown>, persist?: boolean): void;
  allBots(): BotInfo[];
  isSelectableModel(modelId: string, allowUnchanged?: string): boolean;
  engine(): EngineInfo;
  syncDefaultBotsToApiModel?: () => void;
  thread(id: string): ThreadInfo | undefined;
  hasQueuedTurns(threadId: string): boolean;
  createThread(
    botId?: string,
    options?: {
      title?: string;
      model?: string;
      kind?: "direct" | "room" | "lane";
      roomId?: string;
      parentThreadId?: string;
      goalId?: string;
      stepId?: string;
      cwd?: string;
      quickStarts?: string[];
    },
  ): ThreadInfo | undefined;
  saveMessage(message: MessageInfo): void;
  onMemberUnmuted?: (room: import("../../../packages/protocol/src/index.ts").RoomInfo, botId: string) => void;
  finishTurn(
    turnId: string,
    status: "completed" | "failed" | "cancelled",
    error?: string,
    sessionId?: string,
    options?: FinishTurnOptions,
    dispatchNext?: boolean,
  ): void;
}

export function createRoom(host: RoomCommandHost, body: unknown): Response {
  const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const templateId = typeof record.templateId === "string" && record.templateId.trim()
    ? record.templateId.trim()
    : undefined;
  const templateSpec = templateId ? ROOM_TEMPLATES.find((t) => t.id === templateId) : undefined;
  if (templateId && !templateSpec) {
    return roomError(400, "INVALID_ROOM_TEMPLATE", "内置群模板不存在");
  }

  const title = asString(record.title || templateSpec?.title).trim();
  if (!title || title.length > 100) return roomError(400, "INVALID_ROOM", "房间名称必须为 1–100 字");

  const now = Date.now();
  const createdBots: BotInfo[] = [];
  const roleAccessByBotId = new Map<string, "approval" | "readonly">();

  let coordinator: BotInfo | undefined;
  let memberIds: string[] = [];

  if (templateSpec && !record.coordinatorBotId) {
    host.syncDefaultBotsToApiModel?.();
    const preferredModelRaw = typeof record.model === "string" && record.model.trim()
      ? normalizeLegacyModelId(record.model.trim())
      : undefined;
    const defaultModel = (preferredModelRaw && host.isSelectableModel(preferredModelRaw))
      ? preferredModelRaw
      : (host.engine().defaultModel || DEFAULT_MODEL);
    const existingBots = host.allBots();
    const assignedAvatars = existingBots.map((item) => item.avatar);

    for (const roleSpec of templateSpec.roles) {
      let matched = existingBots.find((b) => b.name.trim().toLowerCase() === roleSpec.name.toLowerCase());
      if (!matched) {
        const newBotId = crypto.randomUUID();
        const assignedAvatar = pickUniqueBotAvatar(assignedAvatars, roleSpec.avatar);
        assignedAvatars.push(assignedAvatar);
        const defaultSkills: SkillItem[] = BUILT_IN_SKILLS.map((s) => ({
          ...s,
          enabled: roleSpec.defaultSkillIds.includes(s.id),
        }));
        const botSettings: BotSettingsPayload = { skills: defaultSkills };
        host.sql.exec(
          `INSERT INTO bots(id, name, instructions, model, avatar, role_description, settings_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          newBotId,
          roleSpec.name,
          roleSpec.instructions,
          defaultModel,
          assignedAvatar,
          roleSpec.roleDescription,
          JSON.stringify(botSettings),
          now,
        );
        matched = host.botById(newBotId)!;
        createdBots.push(matched);
      }
      memberIds.push(matched.id);
      if (roleSpec.role === "coordinator") coordinator = matched;
      if (roleSpec.toolAccess) roleAccessByBotId.set(matched.id, roleSpec.toolAccess);
    }
    if (!coordinator) coordinator = host.botById(memberIds[0]!);
  } else {
    const coordinatorBotId = asString(record.coordinatorBotId);
    coordinator = host.botById(coordinatorBotId);
    if (!coordinator) return roomError(400, "UNKNOWN_ROOM_MEMBER", "协调者机器人不存在");
    const rawMembers = Array.isArray(record.memberIds) ? record.memberIds : [];
    memberIds = [...new Set(rawMembers
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim()))];
    if (!memberIds.includes(coordinator.id)) memberIds.unshift(coordinator.id);
    if (memberIds.length > 20) return roomError(400, "ROOM_MEMBER_LIMIT", "一个房间最多 20 个成员");
    for (const memberId of memberIds) {
      if (!host.botById(memberId)) return roomError(400, "UNKNOWN_ROOM_MEMBER", "房间成员机器人不存在");
    }
  }
  if (!coordinator) return roomError(400, "UNKNOWN_ROOM_MEMBER", "协调者机器人不存在");

  const template = record.template ?? "blank";
  if (!templateSpec && template !== "blank" && template !== "discussion" && template !== "review") {
    return roomError(400, "INVALID_ROOM_TEMPLATE", "群模板无效");
  }

  const folderMode: "home" | "custom" = record.folderMode === "home" || templateSpec ? "home" : "custom";
  const routingMode: "smart" | "coordinator" = record.routingMode === "coordinator" ? "coordinator" : "smart";
  const boostMode = record.boostMode === true;
  const settings: RoomSettings = templateSpec
    ? {
        announcement: typeof record.announcement === "string" ? record.announcement.slice(0, 4000) : templateSpec.announcement,
        autoReplies: typeof record.autoRoundLimit === "number"
          ? (record.autoRoundLimit === -1 ? -1 : Math.max(0, Math.min(100, Math.round(record.autoRoundLimit))))
          : templateSpec.autoRoundLimit,
        ...(boostMode ? { boostMode: true } : {}),
        routingMode,
        defaultMemberAccess: "approval",
        skills: [],
        folders: [],
        folderMode,
        permissionOverrides: { ...templateSpec.permissionOverrides },
        enabledConnectors: [...DEFAULT_ROOM_CONNECTORS],
        templateId: templateSpec.id,
        quickStarts: [...templateSpec.quickStarts],
      }
    : {
        announcement: typeof record.announcement === "string" ? record.announcement.slice(0, 4000) : "",
        autoReplies: typeof record.autoRoundLimit === "number"
          ? (record.autoRoundLimit === -1 ? -1 : Math.max(0, Math.min(100, Math.round(record.autoRoundLimit))))
          : (template === "discussion" ? 2 : 0),
        ...(boostMode ? { boostMode: true } : {}),
        routingMode,
        defaultMemberAccess: template === "review" ? "readonly" : "approval",
        skills: [],
        folders: [],
        folderMode,
        enabledConnectors: [...DEFAULT_ROOM_CONNECTORS],
      };

  const roomId = crypto.randomUUID();
  host.sql.exec(
    "INSERT INTO rooms(id, title, coordinator_bot_id, created_at, updated_at, settings_json) VALUES (?, ?, ?, ?, ?, ?)",
    roomId, title, coordinator.id, now, now, JSON.stringify(settings),
  );
  for (const memberId of memberIds) {
    const access = roleAccessByBotId.get(memberId) ?? settings.defaultMemberAccess ?? "approval";
    host.sql.exec(
      "INSERT INTO room_members(room_id, bot_id, role, joined_at, tool_access) VALUES (?, ?, ?, ?, ?)",
      roomId, memberId, memberId === coordinator.id ? "coordinator" : "member", now, access,
    );
  }
  const initialTopicTitle = templateSpec ? "新话题" : title;
  const thread = host.createThread(coordinator.id, {
    title: initialTopicTitle,
    kind: "room",
    roomId,
    ...(templateSpec?.quickStarts?.length ? { quickStarts: templateSpec.quickStarts } : {}),
  });
  if (!thread) return roomError(409, "ROOM_THREAD_FAILED", "无法创建房间主会话");
  if (templateSpec?.welcomeMessage) {
    const welcomeMsg: MessageInfo = {
      id: crypto.randomUUID(),
      threadId: thread.id,
      role: "assistant",
      text: templateSpec.welcomeMessage,
      thought: "",
      tools: [],
      botId: coordinator.id,
      model: coordinator.model,
      createdAt: now,
      streaming: false,
    };
    host.saveMessage(welcomeMsg);
  }
  host.sql.exec("UPDATE rooms SET thread_id = ?, updated_at = ? WHERE id = ?", thread.id, now, roomId);
  for (const bot of createdBots) {
    host.publish("bot.upsert", { bot });
  }
  const room = roomById(host, roomId)!;
  const freshThread = host.thread(thread.id)!;
  host.publish("thread.upsert", { thread: freshThread });
  host.publish("room.upsert", { room });
  return jsonResponse({ room, thread: freshThread, createdBots }, 201);
}

export function updateRoomSettings(host: RoomCommandHost, roomId: string, body: unknown): Response {
  const room = roomById(host, roomId);
  if (!room) return roomError(404, "ROOM_NOT_FOUND", "房间不存在");
  const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const onlyQuickStateToggle =
    (record.paused !== undefined || record.archived !== undefined || record.memberMuted !== undefined) &&
    record.title === undefined &&
    record.announcement === undefined &&
    record.autoReplies === undefined &&
    record.autoRoundLimit === undefined &&
    record.routingMode === undefined &&
    record.skills === undefined &&
    record.folders === undefined &&
    record.permissionOverrides === undefined &&
    record.memberSkillCustomizations === undefined &&
    record.memberAccess === undefined &&
    record.executionLimits === undefined;

  if (!onlyQuickStateToggle && record.expectedVersion !== undefined && record.expectedVersion !== room.version) {
    return roomError(409, "VERSION_CONFLICT", "群设置已更新，请刷新后重试");
  }
  if (!onlyQuickStateToggle && record.expectedVersion === undefined) {
    return roomError(409, "VERSION_CONFLICT", "缺少版本号 expectedVersion，请刷新后重试");
  }
  if (record.paused !== undefined && typeof record.paused !== "boolean") {
    return roomError(400, "INVALID_ROOM_SETTINGS", "paused 必须为布尔值");
  }
  if (record.archived !== undefined && typeof record.archived !== "boolean") {
    return roomError(400, "INVALID_ROOM_SETTINGS", "archived 必须为布尔值");
  }

  const title = record.title === undefined ? room.title : asString(record.title).trim();
  const settings = parseRoomSettings(room, record);
  if (!title || title.length > 100 || !settings) {
    return roomError(400, "INVALID_ROOM_SETTINGS", "请检查群名称、公告、自动回复次数、目录、权限和技能配置");
  }
  const access = record.memberAccess as Record<string, unknown> | undefined;
  if (access !== undefined) {
    if (!access || !isRoomMember(host, roomId, asString(access.botId)) || (access.mode !== "readonly" && access.mode !== "approval")) {
      return roomError(400, "INVALID_MEMBER_ACCESS", "请选择在场成员和有效的工具权限");
    }
    const running = host.one<Row>(
      "SELECT 1 FROM turns t JOIN threads th ON th.id = t.thread_id WHERE th.room_id = ? AND t.bot_id = ? AND t.status IN ('running','waiting_approval','cancelling')",
      roomId, access.botId,
    );
    if (running) return roomError(409, "MEMBER_BUSY", "该成员有运行中的任务，结束后可修改权限");
  }
  const memberMuted = record.memberMuted as Record<string, unknown> | undefined;
  if (memberMuted !== undefined) {
    if (!memberMuted || !isRoomMember(host, roomId, asString(memberMuted.botId)) || typeof memberMuted.muted !== "boolean") {
      return roomError(400, "INVALID_MEMBER_MUTE", "请选择在场成员和有效的静音状态");
    }
  }
  const now = Date.now();
  const nextPaused = record.paused === undefined ? Boolean(room.paused) : record.paused;
  const nextArchivedAt = record.archived === undefined ? (room.archivedAt ?? null) : (record.archived ? now : null);
  const nextRoundLimited =
    !nextPaused && (settings.boostMode || settings.autoReplies === -1 || settings.autoReplies > (room.autoRoundsUsed ?? 0))
      ? 0
      : (room.roundLimited ? 1 : 0);

  const unmutedBotId = memberMuted && memberMuted.muted === false
    ? asString(memberMuted.botId)
    : undefined;
  const wasMutedBefore = unmutedBotId
    ? Boolean(room.members.find((m) => m.botId === unmutedBotId && m.muted))
    : false;

  host.runTx(() => {
    host.sql.exec(
      "UPDATE rooms SET title = ?, settings_json = ?, paused = ?, archived_at = ?, round_limited = ?, updated_at = ?, version = version + 1 WHERE id = ?",
      title,
      JSON.stringify(settings),
      nextPaused ? 1 : 0,
      nextArchivedAt,
      nextRoundLimited,
      now,
      roomId,
    );
    if (access) {
      host.sql.exec("UPDATE room_members SET tool_access = ? WHERE room_id = ? AND bot_id = ?", access.mode, roomId, access.botId);
    }
    if (memberMuted) {
      host.sql.exec(
        "UPDATE room_members SET muted = ? WHERE room_id = ? AND bot_id = ?",
        memberMuted.muted ? 1 : 0,
        roomId,
        asString(memberMuted.botId),
      );
    }
  });
  const updated = roomById(host, roomId)!;
  host.publish("room.upsert", { room: updated });
  if (unmutedBotId && wasMutedBefore) {
    host.onMemberUnmuted?.(updated, unmutedBotId);
  }
  if ((settings.autoReplies === 0 && (room.settings?.autoReplies ?? 0) > 0) || (nextPaused && !room.paused)) {
    for (const queued of host.query<Row>(
      "SELECT t.id FROM turns t JOIN threads th ON th.id = t.thread_id WHERE th.room_id = ? AND t.status = 'queued' AND t.auto_room_version IS NOT NULL",
      roomId,
    )) {
      host.finishTurn(asString(queued.id), "cancelled", "群自动对话已暂停", undefined, {}, false);
    }
  }
  return jsonResponse({ room: updated });
}

export async function setRoomWorkspace(
  host: RoomCommandHost,
  roomId: string,
  body: unknown,
  validate: (cwd: string, roomId: string) => Promise<Response | undefined>,
): Promise<Response> {
  const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const mode = record.mode;
  const raw = record.cwd;
  if ((mode !== "home" && mode !== "custom") ||
      (raw !== null && (typeof raw !== "string" || !raw.trim() || raw.length > 500 || /[\r\n\0]/.test(raw))) ||
      (mode === "home" && raw !== null)) {
    return roomError(400, "INVALID_ROOM_WORKSPACE", "请选择有效的群工作文件夹。");
  }
  const cwd = typeof raw === "string" ? raw.trim() : undefined;
  const previous = roomById(host, roomId);
  if (!previous) return roomError(404, "ROOM_NOT_FOUND", "房间不存在");
  if (cwd) {
    const rejected = await validate(cwd, roomId);
    if (rejected) return rejected;
  }
  const room = roomById(host, roomId);
  if (!room) return roomError(404, "ROOM_NOT_FOUND", "房间不存在");
  if (room.settings?.primaryFolder !== previous.settings?.primaryFolder || room.settings?.folderMode !== previous.settings?.folderMode) {
    return roomError(409, "ROOM_WORKSPACE_CHANGED", "群文件夹已被更新，请重试。");
  }
  const topics = room.topics ?? [];
  if (topics.some((topic) => topic.activeTurnId || host.hasQueuedTurns(topic.id))) {
    return roomError(409, "ROOM_WORKSPACE_BUSY", "群里还有任务在运行或排队。任务结束后可以切换文件夹。");
  }
  const settings = { ...(room.settings ?? defaultRoomSettings()), folderMode: mode };
  if (cwd) settings.primaryFolder = cwd;
  else delete settings.primaryFolder;
  host.runTx(() => {
    host.sql.exec("UPDATE rooms SET settings_json = ?, updated_at = ?, version = version + 1 WHERE id = ?", JSON.stringify(settings), Date.now(), roomId);
    for (const topic of topics) {
      host.sql.exec("UPDATE threads SET cwd = NULL, acp_session_id = NULL WHERE id = ?", topic.id);
      host.sql.exec("DELETE FROM room_bot_sessions WHERE thread_id = ?", topic.id);
      host.sql.exec("DELETE FROM room_bot_session_messages WHERE thread_id = ?", topic.id);
    }
  });
  const updated = roomById(host, roomId)!;
  for (const topic of topics) {
    const thread = host.thread(topic.id);
    if (thread) host.publish("thread.upsert", { thread });
  }
  host.publish("room.upsert", { room: updated });
  return jsonResponse({ room: updated });
}

export function deleteRoom(host: RoomCommandHost, roomId: string): Response {
  const room = roomById(host, roomId);
  if (!room) return roomError(404, "ROOM_NOT_FOUND", "房间不存在");
  const threadRows = host.query<Row>(
    "SELECT id FROM threads WHERE room_id = ? OR id = ? OR parent_thread_id IN (SELECT id FROM threads WHERE room_id = ?)",
    roomId,
    room.threadId,
    roomId,
  );
  const threadIds = [...new Set(threadRows.map((r) => asString(r.id)).filter(Boolean))];
  if (threadIds.length > 0) {
    const ph = threadIds.map(() => "?").join(",");
    const activeTurn = host.one<Row>(
      `SELECT id FROM turns WHERE thread_id IN (${ph}) AND status IN (${ACTIVE_TURNS.map(() => "?").join(",")}) LIMIT 1`,
      ...threadIds,
      ...ACTIVE_TURNS,
    );
    if (activeTurn) {
      return roomError(409, "ROOM_BUSY", "群内有进行中的回复或任务，请先停止后再解散");
    }
    const activeGoal = host.one<Row>(
      `SELECT id FROM goals WHERE thread_id IN (${ph}) AND status NOT IN ('completed','failed','cancelled') LIMIT 1`,
      ...threadIds,
    );
    if (activeGoal) {
      return roomError(409, "ROOM_HAS_ACTIVE_GOALS", "群内有进行中的目标任务，请先取消后再解散");
    }
  }
  host.runTx(() => {
    for (const tid of threadIds) {
      host.sql.exec("DELETE FROM send_receipts WHERE thread_id = ?", tid);
      host.sql.exec("DELETE FROM room_bot_session_messages WHERE thread_id = ?", tid);
      host.sql.exec("DELETE FROM room_bot_sessions WHERE thread_id = ?", tid);
      host.sql.exec("DELETE FROM trace_events WHERE turn_id IN (SELECT id FROM turns WHERE thread_id = ?)", tid);
      host.sql.exec("DELETE FROM approvals WHERE thread_id = ?", tid);
      host.sql.exec("DELETE FROM thread_checkpoints WHERE thread_id = ?", tid);
      host.sql.exec("DELETE FROM team_change_receipts WHERE thread_id = ?", tid);
      host.sql.exec("DELETE FROM message_reactions WHERE message_id IN (SELECT id FROM messages WHERE thread_id = ?)", tid);
      host.sql.exec("DELETE FROM messages WHERE thread_id = ?", tid);
      host.sql.exec("DELETE FROM turns WHERE thread_id = ?", tid);
      host.sql.exec("DELETE FROM threads WHERE id = ?", tid);
    }
    deleteGoalBudgetLedgerForThreads(host.sql, threadIds);
    deleteRoomMemoryTerms(host.sql, roomId);
    host.sql.exec("DELETE FROM memories WHERE room_id = ?", roomId);
    host.sql.exec("DELETE FROM saved_plans WHERE room_id = ?", roomId);
    host.sql.exec("DELETE FROM approval_grants WHERE room_id = ? OR (scope_kind = 'room' AND scope_id = ?)", roomId, roomId);
    host.sql.exec("DELETE FROM bot_tasks WHERE room_id = ?", roomId);
    host.sql.exec("DELETE FROM room_handoffs WHERE room_id = ?", roomId);
    host.sql.exec("DELETE FROM room_hold_backlog WHERE room_id = ?", roomId);
    host.sql.exec("DELETE FROM room_members WHERE room_id = ?", roomId);
    host.sql.exec("DELETE FROM rooms WHERE id = ?", roomId);
  });
  for (const tid of threadIds) {
    host.publish("thread.deleted", { threadId: tid });
  }
  host.publish("room.deleted", { roomId });
  return jsonResponse({ ok: true, deleted: roomId });
}

export function createRoomTopic(host: RoomCommandHost, roomId: string, body: unknown): Response {
  const room = roomById(host, roomId);
  if (!room) return roomError(404, "ROOM_NOT_FOUND", "房间不存在");
  const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const title = asString(record.title || "新话题").trim();
  if (!title || title.length > 100) return roomError(400, "INVALID_TOPIC", "话题名称必须为 1–100 字");
  if ((room.topics?.length ?? 0) >= 50) return roomError(409, "TOPIC_LIMIT", "每个群最多 50 个话题");
  const thread = host.createThread(room.coordinatorBotId, {
    title,
    kind: "room",
    roomId,
    ...(room.settings?.quickStarts?.length ? { quickStarts: room.settings.quickStarts } : {}),
  });
  if (!thread) return roomError(409, "ROOM_THREAD_FAILED", "无法创建话题");
  const currentMain = room.threadId ? host.thread(room.threadId) : undefined;
  const activate = record.activate !== false && (!currentMain || (!currentMain.activeTurnId && !host.hasQueuedTurns(currentMain.id)));
  if (activate) {
    host.sql.exec("UPDATE rooms SET thread_id = ?, auto_rounds_used = 0, round_limited = 0, updated_at = ? WHERE id = ?", thread.id, Date.now(), roomId);
  }
  const freshThread = host.thread(thread.id)!;
  const updated = roomById(host, roomId)!;
  host.publish("thread.upsert", { thread: freshThread });
  host.publish("room.upsert", { room: updated });
  return jsonResponse({ room: updated, thread: freshThread }, 201);
}

export function updateRoomTopic(host: RoomCommandHost, roomId: string, id: string, body: unknown): Response {
  const room = roomById(host, roomId);
  const topic = host.thread(id);
  if (!room || topic?.roomId !== roomId || topic.kind !== "room") return roomError(404, "TOPIC_NOT_FOUND", "话题不存在");
  const input = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const title = input.title === undefined ? topic.title : asString(input.title).trim();
  if (
    !title ||
    title.length > 100 ||
    (input.archived !== undefined && typeof input.archived !== "boolean") ||
    (input.activate !== undefined && typeof input.activate !== "boolean")
  ) {
    return roomError(400, "INVALID_TOPIC", "话题名称或归档状态无效");
  }
  if ((input.archived !== undefined || input.activate === true) && (topic.activeTurnId || host.hasQueuedTurns(id))) {
    return roomError(409, "TOPIC_BUSY", "话题有运行或排队中的回复");
  }
  const now = Date.now();
  const archivedAt = input.archived === undefined ? topic.archivedAt ?? null : input.archived ? now : null;
  if (input.activate === true && archivedAt !== null) {
    return roomError(409, "TOPIC_ARCHIVED", "已归档话题请先恢复后再切换为当前话题");
  }
  host.sql.exec("UPDATE threads SET title = ?, archived_at = ?, updated_at = ? WHERE id = ?", title, archivedAt, now, id);

  if (input.activate === true) {
    const prevMain = room.threadId ? host.thread(room.threadId) : undefined;
    if (prevMain && prevMain.id !== id && (prevMain.activeTurnId || host.hasQueuedTurns(prevMain.id))) {
      return roomError(409, "TOPIC_BUSY", "当前话题正在运行，请等待结束后切换");
    }
    host.sql.exec("UPDATE rooms SET thread_id = ?, auto_rounds_used = 0, round_limited = 0, updated_at = ? WHERE id = ?", id, now, roomId);
  } else if (input.archived === true && id === room.threadId) {
    const fallbackRow = host.one<Row>(
      "SELECT id FROM threads WHERE room_id = ? AND kind = 'room' AND archived_at IS NULL AND id <> ? ORDER BY updated_at DESC LIMIT 1",
      roomId,
      id,
    );
    if (fallbackRow) {
      host.sql.exec("UPDATE rooms SET thread_id = ?, auto_rounds_used = 0, round_limited = 0, updated_at = ? WHERE id = ?", asString(fallbackRow.id), now, roomId);
    } else {
      const replacement = host.createThread(room.coordinatorBotId, {
        title: "新话题",
        kind: "room",
        roomId,
        ...(room.settings?.quickStarts?.length ? { quickStarts: room.settings.quickStarts } : {}),
      });
      if (replacement) {
        host.sql.exec("UPDATE rooms SET thread_id = ?, auto_rounds_used = 0, round_limited = 0, updated_at = ? WHERE id = ?", replacement.id, now, roomId);
        host.publish("thread.upsert", { thread: replacement });
      }
    }
  }

  const thread = host.thread(id)!;
  const updated = roomById(host, roomId)!;
  host.publish("thread.upsert", { thread });
  host.publish("room.upsert", { room: updated });
  return jsonResponse({ room: updated, thread });
}
