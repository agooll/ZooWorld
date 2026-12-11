import {
  mergePermissionProfile,
  normalizeLegacyModelId,
  parseAcpModelId,
  parsePiModelId,
  type GlobalPermissionConfig,
} from "../../../../packages/protocol/src/index.ts";
import type { ApprovalDescriptor, ApprovalInfo, BotInfo, GoalInfo, MemoryInfo, MessageInfo, ModelOption, RoomInfo, RoomMemberInfo, ThreadInfo, TurnInfo } from "../shared/types";
import { botProtected, isTurnActivelyRunning } from "../shared/storeHelpers.ts";

export { botProtected, isTurnActivelyRunning };

export interface AvatarStackEntry {
  botId: string;
  name: string;
  avatar?: string;
}

/**
 * 房间头像堆叠：协调者排在最前，去重后只展示 limit 个头像，其余折叠为 +N。
 * 只读取未移出的成员，避免已移出成员继续出现在顶栏。
 */
export function roomAvatarStack(
  members: RoomMemberInfo[],
  bots: BotInfo[],
  limit = 4,
): { visible: AvatarStackEntry[]; overflow: number; total: number } {
  const seen = new Set<string>();
  const active = members
    .filter((member) => !member.removedAt)
    .filter((member) => {
      if (seen.has(member.botId)) return false;
      seen.add(member.botId);
      return true;
    })
    .sort((a, b) => Number(b.role === "coordinator") - Number(a.role === "coordinator"));
  const visible = active.slice(0, Math.max(1, limit)).map((member) => ({
    botId: member.botId,
    name: member.name,
    avatar: bots.find((bot) => bot.id === member.botId)?.avatar,
  }));
  return { visible, overflow: Math.max(0, active.length - visible.length), total: active.length };
}

/**
 * 房间助手消息的路由来源标签：严格读取持久化的 routeKind，
 * 绝不根据 coordinatorBotId 反推（显式 @协调者 仍为「@提及路由」，无 routeKind 的旧消息不猜测标签）。
 */
export function routeLabelForMessage(
  threadKind: ThreadInfo["kind"] | undefined,
  message: Pick<MessageInfo, "role" | "routeKind">,
): string | undefined {
  if (threadKind !== "room" || message.role !== "assistant") return undefined;
  if (message.routeKind === "decision") return "智能路由";
  if (message.routeKind === "coordinator") return "默认协调者";
  if (message.routeKind === "mention") return "@提及路由";
  return undefined;
}

/** 正在执行中的轮次状态（不含 queued）：从 shared/storeHelpers 导出以保持单源实现。 */

/** 输入框是否允许提交：支持忙碌/排队中继续提交到服务端队列。 */
export function canSubmitComposer(input: {
  value: string;
  attachmentsCount: number;
  mode?: string;
  disabled?: boolean;
  sending?: boolean;
  uploading?: boolean;
  attachmentsDisabled?: boolean;
}): boolean {
  const blockedByAttachments = Boolean(input.attachmentsDisabled) && input.attachmentsCount > 0;
  return Boolean(input.value.trim() || input.attachmentsCount > 0 || input.mode === "learn")
    && !input.disabled
    && !input.sending
    && !input.uploading
    && !blockedByAttachments;
}

/** 仅非系统机器人允许删除。 */
export function canDeleteBot(bot: BotInfo | undefined | null): boolean {
  return Boolean(bot) && !bot?.system;
}

/** 所有已存在机器人都允许编辑显示名称。 */
export function canRenameBot(bot: BotInfo | undefined | null): boolean {
  return Boolean(bot);
}

/** 协调者不能移出房间；已移出或不在房间里的成员也不能重复移出。 */
export function canRemoveRoomMember(room: RoomInfo, botId: string): boolean {
  const member = room.members.find((item) => item.botId === botId && !item.removedAt);
  return Boolean(member) && member?.role !== "coordinator" && member?.botId !== room.coordinatorBotId;
}

/** 只有仍在房间内的非当前协调者活动成员可以设为协调者。 */
export function canPromoteRoomCoordinator(room: RoomInfo, botId: string): boolean {
  if (!botId || botId === room.coordinatorBotId) return false;
  return room.members.some((item) => item.botId === botId && !item.removedAt);
}

/** 侧栏「目标推进」注意力：仍在推进、等待或阻塞的目标数量。 */
export function activeGoalCount(goals: GoalInfo[]): number {
  return goals.filter((goal) => !["completed", "failed", "cancelled"].includes(goal.status)).length;
}

/** 创建房间时协调者必须始终在成员列表中，且成员不重复。 */
export function ensureCoordinatorMember(memberIds: string[], coordinatorId: string): string[] {
  const unique = [...new Set(memberIds.filter((id) => id.trim().length > 0))];
  return coordinatorId && !unique.includes(coordinatorId) ? [coordinatorId, ...unique] : unique;
}

/** 去掉内部 pi:<uuid>/、acp:<engine>/ 等技术前缀，展示给人类的紧凑技术标识。 */
export function formatModelCodeTag(modelId: string | undefined): string {
  const raw = String(modelId ?? "").trim();
  if (!raw) return "无";
  const normalized = normalizeLegacyModelId(raw);
  const piRef = parsePiModelId(normalized);
  if (piRef) return `API · ${piRef.modelId}`;
  const acpRef = parseAcpModelId(normalized);
  if (acpRef) return `${acpRef.engineId}/${acpRef.modelId}`;
  return normalized;
}

/** 取模型 id 的最后一段作为紧凑标签，自动剥离 pi:<uuid>/ 与 acp:<engine>/ 技术前缀。 */
export function shortModelName(model: string): string {
  const normalized = normalizeLegacyModelId(String(model ?? "").trim());
  const piRef = parsePiModelId(normalized);
  if (piRef) return piRef.modelId.split("/").pop() || piRef.modelId;
  const acpRef = parseAcpModelId(normalized);
  if (acpRef) return acpRef.modelId.split("/").pop() || acpRef.modelId;
  const parts = normalized.split("/");
  return parts[parts.length - 1] || model;
}

/** 优先从可用模型目录解析人类可读名称；未命中目录时安全回退到短名称（绝不暴露 pi:UUID）。 */
export function displayModelLabel(
  modelId: string | undefined,
  models?: readonly Pick<ModelOption, "id" | "label" | "provider">[],
): string {
  const raw = String(modelId ?? "").trim();
  if (!raw) return "默认模型";
  const normalized = normalizeLegacyModelId(raw);
  const match = models?.find((item) => item.id === raw || item.id === normalized);
  if (match?.label) return match.label;
  return shortModelName(raw);
}

/** 机器人竖栏：该 bot 最近的一条普通直聊会话；没有则 undefined（只设新建偏好，不自动建会话）。 */
export function recentDirectThreadForBot(threads: ThreadInfo[], botId: string): ThreadInfo | undefined {
  if (!botId) return undefined;
  return threads
    .filter((thread) => thread.botId === botId && thread.kind === "direct" && !thread.roomId)
    .sort((a, b) => (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt))[0];
}

/** 机器人竖栏点击跳转：优先选择未归档的最新直聊会话。 */
export function recentActiveDirectThreadForBot(threads: ThreadInfo[], botId: string): ThreadInfo | undefined {
  if (!botId) return undefined;
  return threads
    .filter((thread) => thread.botId === botId && thread.kind === "direct" && !thread.roomId && !thread.archivedAt)
    .sort((a, b) => (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt))[0];
}

/** 按指定 bot 筛选左侧对话列表；为空时返回全部直聊会话。 */
export function filterThreadsForBot(threads: ThreadInfo[], botId: string): ThreadInfo[] {
  return threads.filter((thread) =>
    thread.kind !== "lane" && !thread.roomId && (!botId || thread.botId === botId),
  );
}

/** 按指定 bot 筛选参与中的未归档群聊房间；为空时返回全部未归档群聊。 */
export function filterRoomsForBot(rooms: RoomInfo[], botId: string): RoomInfo[] {
  return rooms.filter((room) =>
    !room.archivedAt && (!botId || room.members.some((member) => !member.removedAt && member.botId === botId)),
  );
}

/** 判定机器人在当前权限基线下是否开通了受控浏览器能力。 */
export function botBrowserEnabled(
  bot: Pick<BotInfo, "permissionOverrides"> | undefined,
  globalPermissions?: GlobalPermissionConfig,
): boolean {
  return mergePermissionProfile(globalPermissions, bot?.permissionOverrides).computer !== "never";
}

/** 判定当前直聊或群聊上下文下是否已开通受控浏览器能力。 */
export function contextBrowserEnabled(params: {
  room?: Pick<RoomInfo, "settings">;
  bot?: Pick<BotInfo, "permissionOverrides">;
  globalPermissions?: GlobalPermissionConfig;
}): boolean {
  if (params.room) {
    return mergePermissionProfile(params.globalPermissions, params.room.settings?.permissionOverrides).computer !== "never";
  }
  return botBrowserEnabled(params.bot, params.globalPermissions);
}

/** 机器人竖栏：由 bot.id 稳定派生的头像底色，不新增图片存储。 */
export function botAvatarStyle(botId: string, avatar?: string): { background: string; color: string } {
  let hash = 0;
  for (let index = 0; index < botId.length; index += 1) {
    hash = (hash * 31 + botId.charCodeAt(index)) >>> 0;
  }
  const hue = hash % 360;
  const from = `hsl(${hue} 62% 46%)`;
  const to = `hsl(${(hue + 38) % 360} 64% 38%)`;
  return {
    background: `linear-gradient(140deg, ${from}, ${to})`,
    color: avatar ? "#ffffff" : "#f4f5ff",
  };
}

export type BotRailStatus = "ready" | "unready" | "unknown";

/**
 * 机器人竖栏的真实状态角标：只看引擎模型目录是否可用，不虚构在线/未读。
 * 模型不在目录里时保持 unknown（不显示角标），避免把未知当成离线。
 */
export function botRailStatus(
  bot: Pick<BotInfo, "model">,
  models: Array<{ id: string; executable?: boolean }> | undefined,
): BotRailStatus {
  const model = models?.find((item) => item.id === bot.model);
  if (!model) return "unknown";
  return model.executable === false ? "unready" : "ready";
}

/** 机器人竖栏：当前会话或当前聚焦视角是否属于该 bot。 */
export function botRailBotActive(thread: ThreadInfo | undefined, botId: string, focusedBotId?: string): boolean {
  if (focusedBotId) return focusedBotId === botId;
  return Boolean(thread && thread.kind === "direct" && thread.botId === botId && !thread.roomId);
}

/** 从角色模板挑选名称时避开已有同名机器人，必要时自动追加 -2 / -3 后缀。 */
export function pickAvailableBotName(
  preferredName: string,
  existingBots: readonly Pick<BotInfo, "id" | "name">[],
  excludeBotId?: string,
): string {
  const base = preferredName.trim();
  if (!base) return "";
  const taken = new Set(
    existingBots
      .filter((item) => item.id !== excludeBotId)
      .map((item) => item.name.trim().toLowerCase()),
  );
  if (!taken.has(base.toLowerCase())) return base;
  let suffix = 2;
  while (taken.has(`${base}-${suffix}`.toLowerCase())) suffix += 1;
  return `${base}-${suffix}`;
}

/** 拆分 bot 的职责头衔与补充说明，供竖栏悬停卡与右键菜单展示（例如 Vega · 架构师）。 */
export function splitBotRoleDisplay(
  bot: Pick<BotInfo, "roleDescription" | "system">,
): { roleTitle: string; roleDetail: string } {
  const raw = (bot.roleDescription ?? "").trim();
  if (!raw) {
    return bot.system ? { roleTitle: "默认主控", roleDetail: "" } : { roleTitle: "", roleDetail: "" };
  }
  const dotIdx = raw.indexOf(" · ");
  if (dotIdx > 0) {
    return { roleTitle: raw.slice(0, dotIdx).trim(), roleDetail: raw.slice(dotIdx + 3).trim() };
  }
  const colonMatch = /^([^：:]{1,14})[：:]\s*(.+)$/.exec(raw);
  if (colonMatch) {
    return { roleTitle: colonMatch[1]!.trim(), roleDetail: colonMatch[2]!.trim() };
  }
  if (raw.length <= 16) {
    return { roleTitle: raw, roleDetail: "" };
  }
  return { roleTitle: "", roleDetail: raw };
}

/** 生成竖栏悬停提示所需结构化文本，兼顾读屏 aria-label 与视觉卡片。 */
export function formatBotHoverSummary(
  bot: Pick<BotInfo, "name" | "roleDescription" | "system">,
  options: { active?: boolean; isPreferred?: boolean } = {},
): {
  title: string;
  roleTitle: string;
  roleDetail: string;
  stateLabel: string;
  text: string;
} {
  const { roleTitle, roleDetail } = splitBotRoleDisplay(bot);
  const stateLabel = options.active ? "对话列表中" : options.isPreferred ? "下次新建" : "";
  const headline = roleTitle ? `${bot.name} · ${roleTitle}` : bot.name;
  const parts = [headline];
  if (roleDetail) parts.push(roleDetail);
  if (stateLabel) parts.push(stateLabel);
  return {
    title: bot.name,
    roleTitle,
    roleDetail,
    stateLabel,
    text: parts.join(" · "),
  };
}

/**
 * 待审批卡片是否提供“记住”：必须与 Worker 的授权白名单一致。
 * 只有 daemon 完成真实路径校验、类型为 read/edit、单目标且有平台路径键时才显示；
 * 旧/伪造 shell、glob、多路径或未验证载荷一律只给一次性允许。
 */
export function canRememberApproval(operation: ApprovalDescriptor | undefined): boolean {
  if (!operation?.reusable || !operation?.verified) return false;
  if (operation.kind !== "read" && operation.kind !== "edit") return false;
  if (operation.paths && operation.paths.length > 1) return false;
  return Boolean(operation.path && operation.pathKey);
}

/**
 * 待确认记忆提议列表：以父级/SSE 的最新状态为准。
 * 个人（global/thread）与团队（room）提议都要保留；本地拉取的快照只补充父级还没有的条目。
 */
export function mergeProposedMemories(
  local: MemoryInfo[],
  parent: MemoryInfo[],
  excludedIds: Iterable<string> = [],
): MemoryInfo[] {
  const excluded = new Set(excludedIds);
  const byId = new Map<string, MemoryInfo>();
  for (const memory of local) byId.set(memory.id, memory);
  for (const memory of parent) byId.set(memory.id, memory);
  // 跨标签删除只走 SSE memory.deleted，不会更新打开中面板的本地快照；这里必须排除已删 ID。
  return [...byId.values()].filter((memory) => memory.status === "proposed" && !excluded.has(memory.id));
}

/**
 * B4：只有“session/load 失败、从未提交 prompt、无输出/工具”的普通用户轮才显示
 * “用新会话重试”。房间轮保持原路由与发言人顺序，本版本明确不提供按钮。
 * 已消费、未知副作用、目标步骤轮与规划轮一律不给按钮，刷新后同样成立。
 * 有后端权威判定时以 recoveryEligible 为准；旧记录回退到与 Worker 一致的基础规则。
 */
export function canRecoverSession(
  turn: Pick<
    TurnInfo,
    "status" | "failureClass" | "sessionLoadFailed" | "recoveredByTurnId" | "recoveryEligible" | "goalId" | "stepId" | "mode"
  > | undefined,
  options: { threadKind?: "direct" | "room" | "lane" | string } = {},
): boolean {
  if (!turn) return false;
  if (options.threadKind === "room" || options.threadKind === "lane") return false;
  if (turn.recoveryEligible !== undefined) return turn.recoveryEligible === true;
  if (turn.status !== "failed") return false;
  if (turn.sessionLoadFailed !== true) return false;
  if (turn.failureClass !== "before_accept") return false;
  if (turn.recoveredByTurnId) return false;
  if (turn.goalId || turn.stepId) return false;
  if (turn.mode === "plan") return false;
  return true;
}

/**
 * 待审批卡片按轮次归位（交互对齐第一步）。
 * 只把能对应到当前会话助手消息的审批内联；找不到轮次或消息的审批仍留在底部，
 * 避免因历史截断或流式消息尚未落盘而把卡片藏起来。
 */
export function groupPendingApprovals(
  approvals: ApprovalInfo[],
  messages: Pick<MessageInfo, "role" | "turnId">[],
): { byTurn: Map<string, ApprovalInfo[]>; inlineIds: Set<string> } {
  const byTurn = new Map<string, ApprovalInfo[]>();
  for (const approval of approvals) {
    if (approval.status !== "pending") continue;
    const list = byTurn.get(approval.turnId) ?? [];
    list.push(approval);
    byTurn.set(approval.turnId, list);
  }
  const messageTurns = new Set(
    messages
      .filter((message) => message.role === "assistant" && typeof message.turnId === "string")
      .map((message) => message.turnId as string),
  );
  const inlineIds = new Set<string>();
  for (const [turnId, list] of byTurn) {
    if (!messageTurns.has(turnId)) continue;
    list.forEach((approval) => inlineIds.add(approval.id));
  }
  return { byTurn, inlineIds };
}
