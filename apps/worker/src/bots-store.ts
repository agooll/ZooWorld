import {
  DEFAULT_MODEL,
  isUnassignedOrLegacyAvatar,
  isValidBotName,
  normalizeLegacyModelId,
  parseAnimalAvatarId,
  parseCustomAvatarAttachmentId,
  parseRoleTone,
  pickUniqueBotAnimalAvatar,
} from "../../../packages/protocol/src/index.ts";
import type {
  BotInfo,
  EngineInfo,
  RoomInfo,
  ServerEvent,
  ThreadInfo,
} from "../../../packages/protocol/src/index.ts";
import { ACTIVE_TURNS, asNumber, asString, jsonResponse, type Row } from "./do-utils.ts";
import { cancelBotWakeups } from "./autonomy-service.ts";
import { parseBotSettings, type BotSettingsPayload } from "./room-settings.ts";

export interface BotStoreHost {
  sql: SqlStorage;
  query<T extends Row>(text: string, ...values: unknown[]): T[];
  one<T extends Row>(text: string, ...values: unknown[]): T | undefined;
  metaGet(key: string): unknown;
  publish(kind: ServerEvent["kind"], payload: Record<string, unknown>, persist?: boolean): void;
  thread(id: string): ThreadInfo | undefined;
  room(id: string): RoomInfo | undefined;
  engine(): EngineInfo;
  isSelectableModel(modelId: string, allowUnchanged?: string): boolean;
  cancelBotTasksForTarget(roomId: string, botId: string, code: "MEMBERSHIP_REVOKED" | "TARGET_UNAVAILABLE"): void;
}

export function botFromRow(host: BotStoreHost, row: Row): BotInfo {
  const id = asString(row.id);
  // 只读 meta 的判断，避免 defaultBotId() → botById() → botFromRow() 递归。
  const systemBotId = host.metaGet("default_bot_id_v1");
  let botSettings: BotSettingsPayload | undefined;
  if (typeof row.settings_json === "string" && row.settings_json.trim()) {
    try {
      botSettings = JSON.parse(row.settings_json) as BotSettingsPayload;
    } catch {
      botSettings = undefined;
    }
  }
  return {
    id,
    name: asString(row.name),
    instructions: asString(row.instructions),
    model: asString(row.model, DEFAULT_MODEL),
    ...(row.avatar ? { avatar: asString(row.avatar) } : {}),
    ...(row.role_description ? { roleDescription: asString(row.role_description) } : {}),
    ...(row.created_at === null || row.created_at === undefined ? {} : { createdAt: asNumber(row.created_at) }),
    system: typeof systemBotId === "string" && systemBotId === id,
    ...(botSettings?.permissionOverrides ? { permissionOverrides: botSettings.permissionOverrides } : {}),
    ...(botSettings?.skills ? { skills: botSettings.skills } : {}),
    ...(botSettings?.executionLimits ? { executionLimits: botSettings.executionLimits } : {}),
    ...(row.archived_at ? { archivedAt: asNumber(row.archived_at) } : {}),
    ...(() => {
      if (typeof row.backup_models_json !== "string" || !row.backup_models_json.trim()) return {};
      try {
        const parsed = JSON.parse(row.backup_models_json) as unknown;
        if (Array.isArray(parsed)) {
          const list = parsed.filter((m): m is string => typeof m === "string" && m.trim().length > 0).slice(0, 5);
          return list.length > 0 ? { backupModels: list } : {};
        }
      } catch { /* ignore */ }
      return {};
    })(),
  };
}

export function allBots(host: BotStoreHost): BotInfo[] {
  return host.query<Row>("SELECT * FROM bots ORDER BY rowid").map((row) => botFromRow(host, row));
}

export function botById(host: BotStoreHost, botId: string): BotInfo | undefined {
  if (!botId) return undefined;
  const row = host.one<Row>("SELECT * FROM bots WHERE id = ?", botId);
  return row ? botFromRow(host, row) : undefined;
}

/**
 * 默认 bot 只用于兼容未指定 bot 的旧入口（启动初始化、旧会话、旧定时任务）。
 * 已绑定 bot 的线程必须按 bot_id 解析；显式错误 ID 绝不能回退到默认 bot。
 */
export function defaultBotId(host: BotStoreHost): string | undefined {
  const stored = host.metaGet("default_bot_id_v1");
  if (typeof stored === "string" && botById(host, stored)) return stored;
  const row = host.one<Row>("SELECT id FROM bots ORDER BY rowid LIMIT 1");
  return row ? asString(row.id) : undefined;
}

export function defaultBot(host: BotStoreHost): BotInfo | undefined {
  const id = defaultBotId(host);
  return id ? botById(host, id) : undefined;
}

export function botForThread(host: BotStoreHost, thread: ThreadInfo): BotInfo | undefined {
  return botById(host, thread.botId);
}

/** P5：机器人 CRUD；系统默认机器人不可删除，被会话/房间引用的机器人先拒绝再提示。 */
export function createBot(host: BotStoreHost, body: unknown): Response {
  const parsed = parseBotInput(host, body, false);
  if ("error" in parsed) return parsed.error;
  const id = crypto.randomUUID();
  const now = Date.now();
  const existingAvatars = allBots(host).map((item) => item.avatar);
  const avatar = !parsed.value.avatar?.trim() || isUnassignedOrLegacyAvatar(parsed.value.avatar)
    ? pickUniqueBotAnimalAvatar(existingAvatars, parsed.value.avatar)
    : parsed.value.avatar;
  host.sql.exec(
    `INSERT INTO bots(id, name, instructions, model, avatar, role_description, settings_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    parsed.value.name,
    parsed.value.instructions,
    parsed.value.model,
    avatar,
    parsed.value.roleDescription ?? null,
    parsed.value.settings ? JSON.stringify(parsed.value.settings) : null,
    now,
  );
  const bot = botById(host, id);
  if (bot) host.publish("bot.upsert", { bot });
  return jsonResponse({ bot }, 201);
}

export function updateBot(host: BotStoreHost, botId: string, body: unknown): Response {
  const current = botById(host, botId);
  if (!current) return jsonResponse({ error: "机器人不存在", code: "BOT_NOT_FOUND" }, 404);
  const parsed = parseBotInput(host, body, true, current);
  if ("error" in parsed) return parsed.error;
  const next = parsed.value;
  const mergedSettings: BotSettingsPayload = next.settings ?? {
    ...(current.permissionOverrides ? { permissionOverrides: current.permissionOverrides } : {}),
    ...(current.skills ? { skills: current.skills } : {}),
    ...(current.executionLimits ? { executionLimits: current.executionLimits } : {}),
  };
  const hasSettings = Boolean(mergedSettings.permissionOverrides || mergedSettings.skills || mergedSettings.executionLimits);
  const rawBody = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const nextBackupModelsJson = "backupModels" in rawBody
    ? (Array.isArray(rawBody.backupModels)
      ? JSON.stringify(rawBody.backupModels.filter((m): m is string => typeof m === "string" && m.trim().length > 0).map((m) => m.trim()).slice(0, 5))
      : null)
    : undefined;
  host.sql.exec(
    `UPDATE bots SET name = ?, instructions = ?, model = ?, avatar = ?, role_description = ?, settings_json = ?${nextBackupModelsJson !== undefined ? ", backup_models_json = ?" : ""} WHERE id = ?`,
    next.name ?? current.name,
    next.instructions ?? current.instructions,
    next.model ?? current.model,
    next.avatar === undefined ? (current.avatar ?? null) : next.avatar,
    next.roleDescription === undefined ? (current.roleDescription ?? null) : next.roleDescription,
    hasSettings ? JSON.stringify(mergedSettings) : null,
    ...(nextBackupModelsJson !== undefined ? [nextBackupModelsJson] : []),
    botId,
  );
  const bot = botById(host, botId);
  if (bot) {
    host.publish("bot.upsert", { bot });
    // 跟随机器人默认模型的会话在机器人改模型后要立刻刷新（覆盖会话不受影响）。
    if ((next.model ?? current.model) !== current.model) {
      for (const row of host.query<Row>(
        "SELECT id FROM threads WHERE bot_id = ? AND (follows_bot_model = 1 OR follows_bot_model IS NULL)",
        botId,
      )) {
        const followed = host.thread(asString(row.id));
        if (followed) host.publish("thread.upsert", { thread: followed });
      }
    }
    const affectedRooms = host.query<Row>("SELECT DISTINCT room_id FROM room_members WHERE bot_id = ?", botId);
    for (const row of affectedRooms) {
      const room = host.room(asString(row.room_id));
      if (room) host.publish("room.upsert", { room });
    }
  }
  return jsonResponse({ bot });
}

export function archiveBot(host: BotStoreHost, botId: string, archived: boolean): Response {
  const bot = botById(host, botId);
  if (!bot) return jsonResponse({ error: "机器人不存在", code: "BOT_NOT_FOUND" }, 404);
  if (archived && bot.system) {
    return jsonResponse({ error: "默认系统机器人不可归档", code: "BOT_SYSTEM_PROTECTED" }, 409);
  }
  const ts = archived ? Date.now() : null;
  host.sql.exec("UPDATE bots SET archived_at = ? WHERE id = ?", ts, botId);
  const updated = botById(host, botId);
  if (updated) host.publish("bot.upsert", { bot: updated });
  return jsonResponse({ ok: true, bot: updated });
}

export function deleteBot(host: BotStoreHost, botId: string): Response {
  const bot = botById(host, botId);
  if (!bot) return jsonResponse({ error: "机器人不存在", code: "BOT_NOT_FOUND" }, 404);
  if (bot.system) return jsonResponse({ error: "默认系统机器人不可删除", code: "BOT_SYSTEM_PROTECTED" }, 409);
  const room = host.one<Row>("SELECT id FROM rooms WHERE coordinator_bot_id = ? LIMIT 1", botId);
  if (room) return jsonResponse({ error: "该机器人仍是房间协调者，请先更换协调者", code: "BOT_COORDINATOR" }, 409);
  const thread = host.one<Row>(
    "SELECT id FROM threads WHERE bot_id = ? AND (kind IS NULL OR kind != 'room') LIMIT 1",
    botId,
  );
  if (thread) return jsonResponse({ error: "该机器人仍绑定会话，请先删除或改绑会话", code: "BOT_IN_USE" }, 409);
  if(host.one<Row>(`SELECT id FROM turns WHERE bot_id=? AND status IN (${ACTIVE_TURNS.map(()=>"?").join(",")}) LIMIT 1`,botId,...ACTIVE_TURNS))return jsonResponse({error:"该伙伴仍有进行中的执行，请先结束或停止任务",code:"BOT_BUSY"},409);
  if(host.one<Row>("SELECT g.id FROM goals g WHERE g.status NOT IN ('completed','failed','cancelled') AND (g.owner_bot_id=? OR EXISTS(SELECT 1 FROM goal_steps gs WHERE gs.goal_id=g.id AND gs.owner_bot_id=? AND gs.status NOT IN ('completed','skipped','cancelled'))) LIMIT 1",botId,botId))return jsonResponse({error:"该伙伴仍负责未结束的目标任务，请先完成或重新分配",code:"BOT_IN_USE"},409);
  // 若房间曾经更换过协调者，其旧房间话题 threads.bot_id 可能仍指向前任协调者；删除前任前重绑到房间当前协调者。
  host.sql.exec(
    `UPDATE threads
        SET bot_id = COALESCE((SELECT coordinator_bot_id FROM rooms WHERE rooms.id = threads.room_id), bot_id)
      WHERE bot_id = ? AND kind = 'room' AND room_id IS NOT NULL`,
    botId,
  );
  // C3：删除目标机器人前先取消其未完成异步任务；queued 直接失败，running 请求停止。
  for (const row of host.query<Row>("SELECT DISTINCT room_id FROM bot_tasks WHERE target_bot_id = ? AND status IN ('queued','running','cancelling')", botId)) {
    host.cancelBotTasksForTarget(asString(row.room_id), botId, "TARGET_UNAVAILABLE");
  }
  host.sql.exec("DELETE FROM room_bot_session_messages WHERE bot_id = ?", botId);
  host.sql.exec("DELETE FROM room_bot_sessions WHERE bot_id = ?", botId);
  const affectedRooms=host.query<Row>("SELECT DISTINCT room_id FROM room_members WHERE bot_id=?",botId).map(row=>asString(row.room_id));
  cancelBotWakeups(host,botId);
  host.sql.exec("DELETE FROM room_members WHERE bot_id = ?", botId);
  for(const id of affectedRooms){
    host.sql.exec("UPDATE rooms SET version=version+1,updated_at=? WHERE id=?",Date.now(),id);
    const updated=host.room(id);if(updated)host.publish("room.upsert",{room:updated});
  }
  host.sql.exec("DELETE FROM approval_grants WHERE bot_id = ?", botId);
  host.sql.exec("DELETE FROM bots WHERE id = ?", botId);
  host.publish("bot.deleted", { botId });
  return jsonResponse({ ok: true, botId });
}

export function parseBotInput(
  host: BotStoreHost,
  body: unknown,
  partial: boolean,
  currentBot?: BotInfo,
):
  | {
      value: {
        name?: string;
        instructions?: string;
        model?: string;
        avatar?: string;
        roleDescription?: string;
        settings?: BotSettingsPayload;
      };
    }
  | { error: Response } {
  const invalid = (message: string, code = "INVALID_BOT") => ({ error: jsonResponse({ error: message, code }, 400) });
  if (typeof body !== "object" || body === null || Array.isArray(body)) return invalid("机器人内容无效");
  const record = body as Record<string, unknown>;
  const allowed = new Set([
    "name",
    "instructions",
    "model",
    "avatar",
    "roleDescription",
    "permissionOverrides",
    "skills",
    "executionLimits",
  ]);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) return invalid(`不支持的字段：${key}`);
  }
  const value: {
    name?: string;
    instructions?: string;
    model?: string;
    avatar?: string;
    roleDescription?: string;
    settings?: BotSettingsPayload;
  } = {};
  if (record.name !== undefined) {
    if (typeof record.name !== "string") return invalid("名称必须是文本");
    const name = record.name.trim();
    if (!name || name.length > 40) return invalid("名称需为 1-40 个字符");
    const isActualRename = !partial || !currentBot || name !== currentBot.name.trim();
    if (isActualRename) {
      if (!isValidBotName(name)) {
        return invalid("名称仅支持 1-40 位中英文、数字、下划线或连字符，不能包含空格或 @");
      }
      const lower = name.toLowerCase();
      for (const other of allBots(host)) {
        if (currentBot && other.id === currentBot.id) continue;
        if (other.name.trim().toLowerCase() === lower) {
          return { error: jsonResponse({ error: `机器人名称「${name}」已被使用，请换一个名称`, code: "BOT_NAME_TAKEN" }, 409) };
        }
        if (other.id.toLowerCase() === lower) {
          return { error: jsonResponse({ error: `机器人名称「${name}」与已有机器人 ID 冲突，请换一个名称`, code: "BOT_NAME_CONFLICT" }, 409) };
        }
      }
    }
    value.name = name;
  }
  if (record.instructions !== undefined) {
    if (typeof record.instructions !== "string") return invalid("系统提示词必须是文本");
    if (record.instructions.length > 20_000) return invalid("系统提示词过长");
    value.instructions = record.instructions.trim();
  }
  if (record.model !== undefined) {
    if (typeof record.model !== "string" || !record.model.trim()) return invalid("模型标识无效");
    const model = normalizeLegacyModelId(record.model.trim());
    if (!host.isSelectableModel(model, currentBot?.model)) {
      return invalid("该模型不在当前可用列表中", "MODEL_UNAVAILABLE");
    }
    value.model = model;
  }
  if (record.avatar !== undefined) {
    if (record.avatar === null) value.avatar = "";
    else if (typeof record.avatar !== "string") return invalid("头像标识必须是文本");
    else {
      const trimmed = record.avatar.trim();
      if (trimmed.length > 128) return invalid("头像标识过长");
      if (trimmed) {
        const validToken = Boolean(
          parseRoleTone(trimmed)
          || parseAnimalAvatarId(trimmed)
          || parseCustomAvatarAttachmentId(trimmed)
          || (!/:\/|<|>/.test(trimmed) && trimmed.length <= 40),
        );
        if (!validToken) return invalid("头像标识格式无效", "INVALID_AVATAR");
      }
      value.avatar = trimmed;
    }
  }
  if (record.roleDescription !== undefined) {
    if (record.roleDescription === null) value.roleDescription = "";
    else if (typeof record.roleDescription !== "string") return invalid("职责说明必须是文本");
    else if (record.roleDescription.length > 200) return invalid("职责说明最多 200 字");
    else value.roleDescription = record.roleDescription.trim();
  }
  if ("permissionOverrides" in record || "skills" in record || "executionLimits" in record) {
    const parsedSettings = parseBotSettings(currentBot, record);
    if (!parsedSettings) return invalid("机器人权限、技能或运行上限格式无效", "INVALID_BOT_SETTINGS");
    value.settings = parsedSettings;
  }
  if (!partial) {
    if (!value.name) return invalid("请填写机器人名称");
    if (value.instructions === undefined) value.instructions = "";
    if (!value.model) {
      const fallback = host.engine().defaultModel || DEFAULT_MODEL;
      value.model = fallback;
    }
  }
  return { value };
}
