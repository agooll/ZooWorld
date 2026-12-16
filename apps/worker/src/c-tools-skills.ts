/**
 * 对话式技能开关管理工具（manage_skill）：
 * 允许当前对话中的机器人列出、创建/更新、开关或删除自己的自定义技能（或在群内保存群专属技能），
 * 写入后通过既有 bot.upsert / room.upsert SSE 实时同步到前端「技能」开关页。
 */
import { resolveEffectiveMemberSkills, type DaemonToCloud, type SkillItem } from "../../../packages/protocol/src/index.ts";
import type { CToolBinding, CToolHostContext, ValidatedCToolContext } from "./c-tools-handler.ts";

const ALLOWED_KEYS = new Set(["action", "name", "description", "instructions", "enabled", "skillId", "scope", "targetBot"]);
const ALLOWED_ACTIONS = new Set(["list", "create", "update", "toggle", "delete"]);

function cleanOneLine(raw: unknown, maxLen: number): string {
  return typeof raw === "string" ? raw.replace(/[\r\n]+/g, " ").trim().slice(0, maxLen) : "";
}

function findMatchingSkillIndex(items: readonly SkillItem[], skillId: string, name: string): number {
  if (skillId) {
    const byId = items.findIndex((item) => item.id === skillId);
    if (byId >= 0) return byId;
  }
  if (name) {
    const lower = name.toLowerCase();
    return items.findIndex((item) => item.name.trim().toLowerCase() === lower);
  }
  return -1;
}

export async function executeManageSkill(
  ctx: CToolHostContext,
  message: Extract<DaemonToCloud, { type: "tool.call" }>,
  binding: CToolBinding,
  claimed: ValidatedCToolContext,
): Promise<void> {
  const { args, approvalId, startedAt, finishCall, thread, roomId, turnBotId } = claimed;
  if (Object.keys(args).some((key) => !ALLOWED_KEYS.has(key))) {
    finishCall("failed", "UNKNOWN_ARGUMENT", undefined);
    ctx.rejectToolCall(message, binding, "UNKNOWN_ARGUMENT", "manage_skill 包含不支持的参数字段");
    return;
  }
  const action = typeof args.action === "string" ? args.action.trim() : "";
  if (!ALLOWED_ACTIONS.has(action)) {
    finishCall("failed", "INVALID_ACTION", undefined);
    ctx.rejectToolCall(message, binding, "INVALID_ACTION", "manage_skill 的 action 必须是 list / create / update / toggle / delete");
    return;
  }

  const speakingBot = ctx.botById(turnBotId);
  if (!speakingBot) {
    finishCall("failed", "BOT_NOT_FOUND", undefined);
    ctx.rejectToolCall(message, binding, "BOT_NOT_FOUND", "当前发言伙伴不存在");
    return;
  }

  const rawTargetBot = cleanOneLine(args.targetBot, 80);
  let targetBot = speakingBot;
  if (rawTargetBot && rawTargetBot !== speakingBot.id && rawTargetBot.toLowerCase() !== speakingBot.name.toLowerCase()) {
    if (thread.kind !== "direct" || !speakingBot.system) {
      finishCall("failed", "FORBIDDEN_TARGET_BOT", undefined);
      ctx.rejectToolCall(message, binding, "FORBIDDEN_TARGET_BOT", "仅默认主控在单聊中可为其他伙伴配置技能；当前对话只能管理自己的技能");
      return;
    }
    const found = ctx.allBots().find(
      (b) => !b.archivedAt && (b.id === rawTargetBot || b.name.toLowerCase() === rawTargetBot.toLowerCase()),
    );
    if (!found) {
      finishCall("failed", "BOT_NOT_FOUND", undefined);
      ctx.rejectToolCall(message, binding, "BOT_NOT_FOUND", `未找到伙伴「${rawTargetBot}」`);
      return;
    }
    targetBot = found;
  }

  const scope = args.scope === "room" ? "room" : "bot";
  const room = scope === "room" && roomId ? ctx.room?.(roomId) : undefined;
  if (scope === "room" && (!roomId || thread.kind !== "room" || !room)) {
    finishCall("failed", "INVALID_SCOPE", undefined);
    ctx.rejectToolCall(message, binding, "INVALID_SCOPE", "scope=\"room\" 只能在群聊会话中使用");
    return;
  }

  const resolved = scope === "room" && room
    ? resolveEffectiveMemberSkills(targetBot.skills, room.settings?.memberSkillCustomizations, targetBot.id)
    : resolveEffectiveMemberSkills(targetBot.skills);
  const currentItems = resolved.items.map((item) => ({ ...item }));

  const respondOk = (result: Record<string, unknown>) => {
    finishCall("completed", null, result);
    ctx.recordTrace(message.turnId, `ctool:${message.requestId}:manage_skill`, "tool", {
      tool: "manage_skill",
      action,
      scope,
      botId: targetBot.id,
      approvalId,
      durationMs: Date.now() - startedAt,
    });
    ctx.replyToolCall(message.requestId, binding, { ok: true, result }, message.turnId);
  };

  if (action === "list") {
    respondOk({
      scope,
      botId: targetBot.id,
      botName: targetBot.name,
      summary: `共 ${currentItems.length} 项技能（已启用 ${currentItems.filter((s) => s.enabled).length} 项）`,
      skills: currentItems.map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description ?? "",
        source: s.source,
        enabled: s.enabled,
      })),
    });
    return;
  }

  const persist = async (nextItems: SkillItem[]): Promise<{ ok: true } | { ok: false; error: string }> => {
    if (nextItems.length > 60) {
      return { ok: false, error: "单个伙伴最多保留 60 项技能，请先删除不再使用的旧技能" };
    }
    if (scope === "room" && roomId) {
      if (!ctx.updateRoomSettings) return { ok: false, error: "当前环境不支持更新群技能配置" };
      const res = ctx.updateRoomSettings(roomId, {
        memberSkillCustomizations: { [targetBot.id]: nextItems },
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { error?: string };
        return { ok: false, error: body.error || `保存群技能失败（HTTP ${res.status}）` };
      }
      return { ok: true };
    }
    if (!ctx.updateBot) return { ok: false, error: "当前环境不支持更新伙伴技能配置" };
    const res = ctx.updateBot(targetBot.id, { skills: nextItems });
    if (!res.ok) {
      const body = await res.json().catch(() => ({})) as { error?: string };
      return { ok: false, error: body.error || `保存伙伴技能失败（HTTP ${res.status}）` };
    }
    return { ok: true };
  };

  const skillId = cleanOneLine(args.skillId, 120);
  const name = cleanOneLine(args.name, 80);
  const description = cleanOneLine(args.description, 220);
  const instructions = typeof args.instructions === "string" ? args.instructions.trim() : "";

  if (action === "create" || action === "update") {
    const existingIdx = findMatchingSkillIndex(currentItems, skillId, name);
    if (action === "update" && existingIdx < 0) {
      finishCall("failed", "SKILL_NOT_FOUND", undefined);
      ctx.rejectToolCall(message, binding, "SKILL_NOT_FOUND", `未找到要更新的技能「${name || skillId}」`);
      return;
    }

    if (existingIdx >= 0) {
      const existing = currentItems[existingIdx]!;
      if (existing.source === "builtin" && (instructions || description || (name && name !== existing.name))) {
        finishCall("failed", "BUILTIN_IMMUTABLE", undefined);
        ctx.rejectToolCall(message, binding, "BUILTIN_IMMUTABLE", `内置技能「${existing.name}」不可改写正文，如需新版本请使用新的技能名称创建自定义技能，或使用 action="toggle" 开关`);
        return;
      }
      if (instructions.length > 8000) {
        finishCall("failed", "INVALID_INSTRUCTIONS", undefined);
        ctx.rejectToolCall(message, binding, "INVALID_INSTRUCTIONS", "技能执行指令不能超过 8000 字");
        return;
      }
      const updated: SkillItem = {
        ...existing,
        ...(name && existing.source !== "builtin" ? { name } : {}),
        ...(description ? { description } : {}),
        ...(instructions && existing.source !== "builtin" ? { instructions } : {}),
        ...(typeof args.enabled === "boolean" ? { enabled: args.enabled } : {}),
      };
      const nextItems = currentItems.map((item, idx) => (idx === existingIdx ? updated : item));
      const saved = await persist(nextItems);
      if (!saved.ok) {
        finishCall("failed", "SAVE_FAILED", undefined);
        ctx.rejectToolCall(message, binding, "SAVE_FAILED", saved.error);
        return;
      }
      respondOk({
        action: "updated",
        scope,
        botId: targetBot.id,
        botName: targetBot.name,
        skill: { id: updated.id, name: updated.name, description: updated.description ?? "", enabled: updated.enabled, source: updated.source },
        summary: `已更新技能「${updated.name}」（${updated.enabled ? "已开启" : "已关闭"}）`,
      });
      return;
    }

    if (!name || !instructions || instructions.length > 8000) {
      finishCall("failed", "INVALID_SKILL", undefined);
      ctx.rejectToolCall(message, binding, "INVALID_SKILL", "创建技能需要非空 name(1-80字) 与 instructions(1-8000字)");
      return;
    }
    const created: SkillItem = {
      id: `custom:${crypto.randomUUID().slice(0, 8)}`,
      name,
      ...(description ? { description } : {}),
      instructions,
      source: "custom",
      enabled: typeof args.enabled === "boolean" ? args.enabled : true,
    };
    const saved = await persist([...currentItems, created]);
    if (!saved.ok) {
      finishCall("failed", "SAVE_FAILED", undefined);
      ctx.rejectToolCall(message, binding, "SAVE_FAILED", saved.error);
      return;
    }
    respondOk({
      action: "created",
      scope,
      botId: targetBot.id,
      botName: targetBot.name,
      skill: { id: created.id, name: created.name, description: created.description ?? "", enabled: created.enabled, source: created.source },
      summary: `已生成并保存技能「${created.name}」（已${created.enabled ? "开启" : "关闭"}，显示在「${targetBot.name}」的技能开关页）`,
    });
    return;
  }

  const idx = findMatchingSkillIndex(currentItems, skillId, name);
  if (idx < 0) {
    finishCall("failed", "SKILL_NOT_FOUND", undefined);
    ctx.rejectToolCall(message, binding, "SKILL_NOT_FOUND", `未找到技能「${name || skillId}」`);
    return;
  }
  const targetSkill = currentItems[idx]!;

  if (action === "toggle") {
    const nextEnabled = typeof args.enabled === "boolean" ? args.enabled : !targetSkill.enabled;
    const nextItems = currentItems.map((item, i) => (i === idx ? { ...item, enabled: nextEnabled } : item));
    const saved = await persist(nextItems);
    if (!saved.ok) {
      finishCall("failed", "SAVE_FAILED", undefined);
      ctx.rejectToolCall(message, binding, "SAVE_FAILED", saved.error);
      return;
    }
    respondOk({
      action: "toggled",
      scope,
      botId: targetBot.id,
      botName: targetBot.name,
      skill: { id: targetSkill.id, name: targetSkill.name, enabled: nextEnabled, source: targetSkill.source },
      summary: `已${nextEnabled ? "开启" : "关闭"}技能「${targetSkill.name}」`,
    });
    return;
  }

  // delete
  if (targetSkill.source === "builtin") {
    finishCall("failed", "BUILTIN_IMMUTABLE", undefined);
    ctx.rejectToolCall(message, binding, "BUILTIN_IMMUTABLE", `内置技能「${targetSkill.name}」不可删除，请使用 action="toggle" 将其关闭`);
    return;
  }
  const nextItems = currentItems.filter((_, i) => i !== idx);
  const saved = await persist(nextItems);
  if (!saved.ok) {
    finishCall("failed", "SAVE_FAILED", undefined);
    ctx.rejectToolCall(message, binding, "SAVE_FAILED", saved.error);
    return;
  }
  respondOk({
    action: "deleted",
    scope,
    botId: targetBot.id,
    botName: targetBot.name,
    deletedId: targetSkill.id,
    summary: `已删除自定义技能「${targetSkill.name}」`,
  });
}
