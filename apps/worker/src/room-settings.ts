import {
  DEFAULT_EXECUTION_LIMITS,
  sanitizeExecutionLimits,
  sanitizePermissionOverrides,
  sanitizeSkillItems,
  type BotInfo,
  type ExecutionLimits,
  type PermissionOverrides,
  type RoomInfo,
  type RoomSettings,
  type SkillItem,
} from "../../../packages/protocol/src/index.ts";

export const DEFAULT_ROOM_CONNECTORS = ["memory_search", "memory_propose", "ask_bot", "browser_control"] as const;

export function defaultRoomSettings(): RoomSettings {
  return {
    announcement: "",
    autoReplies: 0,
    routingMode: "smart",
    skills: [],
    folders: [],
    folderMode: "custom",
    enabledConnectors: [...DEFAULT_ROOM_CONNECTORS],
  };
}

export interface BotSettingsPayload {
  permissionOverrides?: PermissionOverrides;
  skills?: SkillItem[];
  executionLimits?: ExecutionLimits;
}

export function parseBotSettings(
  current: Pick<BotInfo, "permissionOverrides" | "skills" | "executionLimits"> | undefined,
  body: Record<string, unknown>,
): BotSettingsPayload | undefined {
  const next: BotSettingsPayload = {
    ...(current?.permissionOverrides ? { permissionOverrides: current.permissionOverrides } : {}),
    ...(current?.skills ? { skills: current.skills } : {}),
    ...(current?.executionLimits ? { executionLimits: current.executionLimits } : {}),
  };

  if ("permissionOverrides" in body && body.permissionOverrides !== undefined) {
    const ov = sanitizePermissionOverrides(body.permissionOverrides, current?.permissionOverrides);
    if (!ov) return undefined;
    next.permissionOverrides = ov;
  }
  if ("skills" in body && body.skills !== undefined) {
    if (body.skills === null) {
      delete next.skills;
    } else {
      const items = sanitizeSkillItems(body.skills);
      if (!items) return undefined;
      next.skills = items;
    }
  }
  if ("executionLimits" in body && body.executionLimits !== undefined) {
    const limits = sanitizeExecutionLimits(body.executionLimits, current?.executionLimits ?? DEFAULT_EXECUTION_LIMITS);
    if (!limits) return undefined;
    next.executionLimits = limits;
  }
  return next;
}

export function parseRoomSettings(
  room: Pick<RoomInfo, "members" | "settings">,
  body: Record<string, unknown>,
): RoomSettings | undefined {
  const current = room.settings ?? defaultRoomSettings();
  const announcement = body.announcement === undefined ? current.announcement : body.announcement;
  const rawAuto = body.autoReplies !== undefined ? body.autoReplies : body.autoRoundLimit;
  const autoReplies = rawAuto === undefined ? current.autoReplies : rawAuto;
  const boostMode = body.boostMode === undefined ? Boolean(current.boostMode) : body.boostMode;
  const defaultMemberAccess =
    body.defaultMemberAccess === undefined ? (current.defaultMemberAccess ?? "approval") : body.defaultMemberAccess;
  const folders = body.folders === undefined ? current.folders : body.folders;
  const skills = body.skills === undefined ? current.skills : body.skills;

  if (
    typeof announcement !== "string" ||
    announcement.length > 4000 ||
    typeof boostMode !== "boolean" ||
    typeof autoReplies !== "number" ||
    !Number.isInteger(autoReplies) ||
    autoReplies < -1 ||
    autoReplies > 100 ||
    (defaultMemberAccess !== "approval" && defaultMemberAccess !== "readonly") ||
    !Array.isArray(folders) ||
    folders.length > 16 ||
    folders.some((folder) => typeof folder !== "string" || !folder.trim() || folder.length > 500 || /[\r\n\0]/.test(folder)) ||
    !Array.isArray(skills) ||
    skills.length > 24
  ) {
    return undefined;
  }

  const active = new Set(room.members.filter((member) => !member.removedAt).map((member) => member.botId));
  const result: RoomSettings = {
    announcement,
    autoReplies,
    ...(boostMode ? { boostMode: true } : {}),
    defaultMemberAccess,
    folders: [...new Set(folders.map((folder) => folder.trim()))],
    skills: [],
  };

  for (const item of skills) {
    if (
      !item ||
      typeof item.name !== "string" ||
      !item.name.trim() ||
      item.name.length > 80 ||
      /[\r\n]/.test(item.name) ||
      typeof item.instructions !== "string" ||
      !item.instructions.trim() ||
      item.instructions.length > 4000 ||
      !Array.isArray(item.botIds) ||
      item.botIds.length > 20 ||
      item.botIds.some((id: unknown) => typeof id !== "string" || (body.skills !== undefined && !active.has(id)))
    ) {
      return undefined;
    }
    result.skills.push({
      name: item.name.trim(),
      instructions: item.instructions.trim(),
      botIds: [...new Set<string>(item.botIds)].filter((id) => active.has(id)),
    });
  }

  const extCtx = body.externalAgentStepContext === undefined ? current.externalAgentStepContext : body.externalAgentStepContext;
  if (extCtx !== undefined) {
    if (typeof extCtx !== "boolean") return undefined;
    result.externalAgentStepContext = extCtx;
  }

  const folderMode = body.folderMode === undefined ? (current.folderMode ?? "custom") : body.folderMode;
  if (folderMode !== "home" && folderMode !== "custom") return undefined;
  result.folderMode = folderMode;

  const primaryFolder = body.primaryFolder === undefined ? current.primaryFolder : body.primaryFolder;
  if (primaryFolder !== undefined && primaryFolder !== null && primaryFolder !== "") {
    if (typeof primaryFolder !== "string" || primaryFolder.length > 500 || /[\r\n\0]/.test(primaryFolder)) return undefined;
    result.primaryFolder = primaryFolder.trim();
    if (result.primaryFolder && !result.folders.includes(result.primaryFolder)) {
      result.folders.unshift(result.primaryFolder);
    }
  }

  if ("executionLimits" in body && body.executionLimits !== undefined) {
    const limits = sanitizeExecutionLimits(body.executionLimits, current.executionLimits ?? DEFAULT_EXECUTION_LIMITS);
    if (!limits) return undefined;
    result.executionLimits = limits;
  } else if (current.executionLimits) {
    result.executionLimits = current.executionLimits;
  }

  if ("permissionOverrides" in body && body.permissionOverrides !== undefined) {
    const ov = sanitizePermissionOverrides(body.permissionOverrides, current.permissionOverrides);
    if (!ov) return undefined;
    result.permissionOverrides = ov;
  } else if (current.permissionOverrides) {
    result.permissionOverrides = current.permissionOverrides;
  }

  if ("memberSkillCustomizations" in body && body.memberSkillCustomizations !== undefined) {
    if (body.memberSkillCustomizations === null) {
      result.memberSkillCustomizations = {};
    } else if (typeof body.memberSkillCustomizations === "object" && !Array.isArray(body.memberSkillCustomizations)) {
      const nextMap: Record<string, SkillItem[]> = { ...(current.memberSkillCustomizations ?? {}) };
      for (const [botId, rawList] of Object.entries(body.memberSkillCustomizations as Record<string, unknown>)) {
        if (rawList === null || rawList === undefined) {
          delete nextMap[botId];
          continue;
        }
        const parsedList = sanitizeSkillItems(rawList);
        if (!parsedList) return undefined;
        nextMap[botId] = parsedList;
      }
      result.memberSkillCustomizations = nextMap;
    } else {
      return undefined;
    }
  } else if (current.memberSkillCustomizations) {
    const filtered: Record<string, SkillItem[]> = {};
    for (const [botId, items] of Object.entries(current.memberSkillCustomizations)) {
      if (active.has(botId)) filtered[botId] = items;
    }
    if (Object.keys(filtered).length > 0) result.memberSkillCustomizations = filtered;
  }

  if ("enabledConnectors" in body && body.enabledConnectors !== undefined) {
    if (!Array.isArray(body.enabledConnectors) || body.enabledConnectors.length > 32) return undefined;
    const allowed: string[] = [];
    for (const item of body.enabledConnectors) {
      if (typeof item !== "string" || !item.trim() || item.length > 64) return undefined;
      allowed.push(item.trim());
    }
    result.enabledConnectors = [...new Set(allowed)];
  } else {
    result.enabledConnectors = current.enabledConnectors ?? [...DEFAULT_ROOM_CONNECTORS];
  }

  const templateId = body.templateId === undefined ? current.templateId : body.templateId;
  if (typeof templateId === "string" && templateId.trim()) result.templateId = templateId.trim().slice(0, 64);

  const rawRouting = body.routingMode === undefined ? (current.routingMode ?? "smart") : body.routingMode;
  if (rawRouting !== "smart" && rawRouting !== "coordinator") return undefined;
  result.routingMode = rawRouting;

  const quickStarts = body.quickStarts === undefined ? current.quickStarts : body.quickStarts;
  if (Array.isArray(quickStarts)) {
    result.quickStarts = quickStarts
      .filter((q): q is string => typeof q === "string" && Boolean(q.trim()))
      .slice(0, 6)
      .map((q) => q.trim().slice(0, 120));
  }

  return result;
}
