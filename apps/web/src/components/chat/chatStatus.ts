import { parseMentions } from "../../../../../packages/protocol/src/index.ts";
import type { ApprovalInfo, BotInfo, GoalInfo, MessageInfo, RoomInfo, ThreadInfo, TurnInfo } from "../../shared/types";
import type { BotMood } from "../BotFace";

export type ComposerBusyMode = "queue" | "steer" | "interrupt" | "goal_instruction";

/** 手动群聊（autoReplies === 0）空闲时即使存在 paused 状态也不渲染 0/0 自动回合区。 */
export function shouldShowRoomAutoStatusBar(params: {
  running: boolean;
  paused: boolean;
  limit: number;
  used: number;
  roundLimited: boolean;
}): boolean {
  const { running, paused, limit, used, roundLimited } = params;
  if (running) return true;
  if (limit <= 0) return false;
  return paused || (used > 0 && !roundLimited);
}

/** 根据当前发送模式生成仅文字限制提示：目标步骤备注无“排队发送”选项，不误导用户。 */
export function getTextOnlyAttachmentWarning(busyMode: ComposerBusyMode): string {
  if (busyMode === "goal_instruction") {
    return "当前步骤备注只支持文字，请移除附件后发送";
  }
  return "实时引导仅发送文字，请先移除待发送附件或改选「排队发送」。";
}

export interface LiveBotActivity {
  label: string;
  mood: BotMood;
  phase: "approval" | "daemon" | "queued" | "tool" | "responding" | "thinking" | "idle";
}

function shortApprovalAction(approval: ApprovalInfo): string {
  const kind = approval.operation?.kind;
  if (kind === "edit") return "修改文件";
  if (kind === "shell") return "执行命令";
  if (kind === "read") return "读取路径";
  if (kind === "glob") return "检索文件";
  if (approval.tool === "browser_control" || approval.tool.includes("browser_control")) return "操作浏览器";
  if (approval.tool === "memory_propose") return "写入记忆";
  return approval.tool || "工具调用";
}

/** 根据真实运行事件、在途工具与待审批记录派生头像情绪与状态文案。 */
function compactToolTitle(title: string): string {
  const compact = title.replace(/\s+/g, " ").trim();
  if (!compact) return "工具";
  if (compact.length <= 32) return compact;
  return `${compact.slice(0, 31).trimEnd()}…`;
}

export function describeLiveBotActivity(params: {
  turn?: TurnInfo | null;
  message?: MessageInfo;
  pendingApprovals?: ApprovalInfo[];
}): LiveBotActivity {
  const { turn, message, pendingApprovals = [] } = params;
  const relevantApprovals = turn
    ? pendingApprovals.filter((item) => item.turnId === turn.id)
    : pendingApprovals;
  if (turn?.status === "waiting_approval" || relevantApprovals.length > 0) {
    const first = relevantApprovals[0];
    return {
      label: first ? `等你审批 · ${shortApprovalAction(first)}` : "等你审批",
      mood: "waiting",
      phase: "approval",
    };
  }
  if (turn?.status === "waiting_daemon") {
    return { label: "等待本地执行端", mood: "thinking", phase: "daemon" };
  }
  if (turn?.status === "queued") {
    return { label: "排队等待中", mood: "idle", phase: "queued" };
  }
  if (turn?.status === "running" || message?.streaming) {
    const tools = message?.tools ?? [];
    for (let i = tools.length - 1; i >= 0; i -= 1) {
      const tool = tools[i]!;
      if (tool.status === "running" || tool.status === "pending") {
        return { label: `正在调用 ${compactToolTitle(tool.title)}`, mood: "thinking", phase: "tool" };
      }
    }
    if (message?.text.trim()) {
      return { label: "正在回复", mood: "speaking", phase: "responding" };
    }
    if (message?.thought.trim()) {
      return { label: "正在思考", mood: "thinking", phase: "thinking" };
    }
    return { label: "等待模型", mood: "thinking", phase: "thinking" };
  }
  return { label: "", mood: "rest", phase: "idle" };
}

/** 诚实计算停止按钮的排队口径：区分单聊/多条排队消息与群聊同消息多成员待回应。 */
export function summarizeQueuedWork(
  queuedTurns: TurnInfo[],
  activeTurn: TurnInfo | null | undefined,
  threadKind?: ThreadInfo["kind"],
): {
  queuedTurnCount: number;
  queuedMessageCount: number;
  stopLabel: string;
} {
  if (queuedTurns.length === 0) {
    return { queuedTurnCount: 0, queuedMessageCount: 0, stopLabel: "停止" };
  }
  const activeSourceId = activeTurn?.sourceMessageId;
  const followUpSources = new Set<string>();
  for (const turn of queuedTurns) {
    if (activeSourceId && turn.sourceMessageId === activeSourceId) continue;
    followUpSources.add(turn.sourceMessageId ?? turn.id);
  }
  const queuedMessageCount = followUpSources.size;
  const queuedTurnCount = queuedTurns.length;
  if (threadKind !== "room" || (queuedMessageCount > 0 && queuedMessageCount === queuedTurnCount)) {
    return {
      queuedTurnCount,
      queuedMessageCount,
      stopLabel: `停止并清空 ${queuedTurnCount} 条排队消息`,
    };
  }
  if (queuedMessageCount > 0) {
    return {
      queuedTurnCount,
      queuedMessageCount,
      stopLabel: `停止并清空 ${queuedMessageCount} 条排队（共 ${queuedTurnCount} 个待执行回复）`,
    };
  }
  return {
    queuedTurnCount,
    queuedMessageCount: 0,
    stopLabel: `停止并取消 ${queuedTurnCount} 个待执行回复`,
  };
}

/** 检查用户消息是否仍全部处于排队等待中（尚未开始执行或结束）。 */
export function getUserMessageQueueState(
  message: MessageInfo,
  turnsById: Record<string, TurnInfo>,
  queuedTurns: TurnInfo[],
): { queued: boolean; count: number } {
  return indexMessageQueue(turnsById, queuedTurns)(message);
}

export function indexMessageQueue(turnsById: Record<string, TurnInfo>, queuedTurns: TurnInfo[]) {
  const bySource = new Map<string, TurnInfo[]>();
  const queued = new Map<string, TurnInfo>();
  for (const turn of [...Object.values(turnsById), ...queuedTurns]) {
    if (!turn.sourceMessageId) continue;
    const group = bySource.get(turn.sourceMessageId) ?? [];
    group.push(turn);
    bySource.set(turn.sourceMessageId, group);
  }
  for (const turn of queuedTurns) queued.set(turn.id, turn);
  return (message: MessageInfo) => {
    if (message.role !== "user" || message.deliveryMode === "steer") return { queued: false, count: 0 };
    const matched = new Map<string, TurnInfo>();
    if (message.turnId && turnsById[message.turnId]) matched.set(message.turnId, turnsById[message.turnId]!);
    for (const turn of bySource.get(message.id) ?? []) matched.set(turn.id, turn);
    if (message.turnId && queued.has(message.turnId)) matched.set(message.turnId, queued.get(message.turnId)!);
    if (matched.size === 0) return { queued: false, count: 0 };
    const allQueued = [...matched.values()].every((turn) => turn.status === "queued");
    return { queued: allQueued, count: allQueued ? matched.size : 0 };
  };
}

/**
 * 群聊中明确 @ 了某个机器人，但实际首轮响应者却不同：直接在回复头部露出提示，便于排查调度。
 * 自动接力回合（roomAutoReply）由上一位成员点名交接，不视为与用户原始 @ 冲突。
 */
export function detectMentionMismatch(params: {
  threadKind?: string;
  sourceMessage?: MessageInfo;
  assistantMessage: MessageInfo;
  turn?: TurnInfo;
  bots?: BotInfo[];
}): { expectedNames: string[]; actualName: string } | null {
  const { threadKind, sourceMessage, assistantMessage, turn, bots = [] } = params;
  if (threadKind !== "room" || assistantMessage.role !== "assistant") return null;
  if (turn?.roomAutoReply || !sourceMessage || sourceMessage.role !== "user") return null;
  const mentions = parseMentions(sourceMessage.text);
  if (mentions.length === 0) return null;
  const mentionedBots: BotInfo[] = [];
  for (const mention of mentions) {
    const lower = mention.toLowerCase();
    const matched = bots.find((bot) => bot.name.toLowerCase() === lower || bot.id.toLowerCase() === lower);
    if (matched && !mentionedBots.some((item) => item.id === matched.id)) {
      mentionedBots.push(matched);
    }
  }
  if (mentionedBots.length === 0) return null;
  if (assistantMessage.botId && mentionedBots.some((bot) => bot.id === assistantMessage.botId)) {
    return null;
  }
  const actualBot = assistantMessage.botId ? bots.find((bot) => bot.id === assistantMessage.botId) : undefined;
  return {
    expectedNames: mentionedBots.map((bot) => bot.name),
    actualName: actualBot?.name ?? "其他成员",
  };
}

export interface SidebarAttentionItem {
  id: string;
  kind: "approval" | "goal" | "round_limit" | "failed";
  threadId: string;
  title: string;
  subtitle: string;
  priority: number;
  updatedAt: number;
}

const ATTENTION_GOAL_LABELS: Record<string, string> = {
  blocked: "目标已阻塞",
  waiting_approval: "目标待审批",
  waiting_review: "目标待验收",
  waiting_daemon: "等待执行端",
};

function labelForAttentionThread(
  threadId: string,
  threadMap: Map<string, ThreadInfo>,
  roomByThreadId: Map<string, RoomInfo>,
): string {
  const room = roomByThreadId.get(threadId);
  const thread = threadMap.get(threadId);
  if (room) return thread?.title && thread.title !== "新话题" ? `${room.title} · ${thread.title}` : room.title;
  return thread?.title || "未命名会话";
}

function collectApprovalAttention(
  pendingApprovals: ApprovalInfo[],
  botMap: Map<string, BotInfo>,
  threadMap: Map<string, ThreadInfo>,
  roomByThreadId: Map<string, RoomInfo>,
  coveredApprovalThreads: Set<string>,
): SidebarAttentionItem[] {
  const items: SidebarAttentionItem[] = [];
  for (const approval of pendingApprovals) {
    if (approval.status !== "pending") continue;
    const targetThreadId = approval.parentThreadId ?? approval.threadId;
    coveredApprovalThreads.add(targetThreadId);
    const botName = approval.botId ? botMap.get(approval.botId)?.name : undefined;
    items.push({
      id: `approval:${approval.id}`,
      kind: "approval",
      threadId: targetThreadId,
      title: labelForAttentionThread(targetThreadId, threadMap, roomByThreadId),
      subtitle: `${botName ? `${botName} · ` : ""}待审批：${approval.summary}`,
      priority: 1,
      updatedAt: approval.createdAt,
    });
  }
  return items;
}

function collectGoalAttention(
  goals: GoalInfo[],
  threadMap: Map<string, ThreadInfo>,
  roomByThreadId: Map<string, RoomInfo>,
  coveredGoalThreads: Set<string>,
): SidebarAttentionItem[] {
  const items: SidebarAttentionItem[] = [];
  for (const goal of goals) {
    const needsAttention = ["blocked", "waiting_approval", "waiting_review", "waiting_daemon"].includes(goal.status)
      || Boolean(goal.candidatePlan);
    if (!needsAttention) continue;
    const thread = threadMap.get(goal.threadId);
    if (thread?.archivedAt) continue;
    coveredGoalThreads.add(goal.threadId);
    const statusText = goal.candidatePlan ? "重规划待确认" : (ATTENTION_GOAL_LABELS[goal.status] ?? "需处理");
    const label = labelForAttentionThread(goal.threadId, threadMap, roomByThreadId);
    items.push({
      id: `goal:${goal.id}`,
      kind: "goal",
      threadId: goal.threadId,
      title: goal.title || label,
      subtitle: `${statusText} · ${label}`,
      priority: 2,
      updatedAt: goal.updatedAt,
    });
  }
  return items;
}

function collectRoomLimitAttention(rooms: RoomInfo[]): SidebarAttentionItem[] {
  return rooms
    .filter((room) => !room.archivedAt && Boolean(room.roundLimited))
    .map((room) => ({
      id: `round:${room.id}`,
      kind: "round_limit" as const,
      threadId: room.threadId,
      title: room.title || "未命名群聊",
      subtitle: `已完成 ${room.settings?.autoReplies ?? 0} 个自动回合 · 等待决定`,
      priority: 3,
      updatedAt: room.updatedAt,
    }));
}

function collectFailedTurnAttention(
  attentionTurns: TurnInfo[],
  threadMap: Map<string, ThreadInfo>,
  roomByThreadId: Map<string, RoomInfo>,
  botMap: Map<string, BotInfo>,
  coveredApprovalThreads: Set<string>,
  coveredGoalThreads: Set<string>,
): SidebarAttentionItem[] {
  const items: SidebarAttentionItem[] = [];
  for (const turn of attentionTurns) {
    if (turn.status !== "failed") continue;
    const thread = threadMap.get(turn.threadId);
    if (!thread || thread.archivedAt) continue;
    if (coveredApprovalThreads.has(turn.threadId) || coveredGoalThreads.has(turn.threadId)) continue;
    const botName = turn.botId ? botMap.get(turn.botId)?.name : undefined;
    const prefix = turn.failureClass === "unknown" ? "结果未知" : "执行失败";
    items.push({
      id: `failed:${turn.id}`,
      kind: "failed",
      threadId: turn.threadId,
      title: labelForAttentionThread(turn.threadId, threadMap, roomByThreadId),
      subtitle: `${botName ? `${botName} · ` : ""}${prefix}${turn.error ? `：${turn.error}` : ""}`,
      priority: 4,
      updatedAt: turn.endedAt ?? turn.createdAt ?? 0,
    });
  }
  return items;
}

/** 聚合跨会话待关注事项：待审批、异常/待验收目标、达到回合上限的群聊、最近失败轮次。 */
export function collectAttentionItems(params: {
  pendingApprovals: ApprovalInfo[];
  attentionTurns: TurnInfo[];
  rooms: RoomInfo[];
  threads: ThreadInfo[];
  goals: GoalInfo[];
  bots: BotInfo[];
}): SidebarAttentionItem[] {
  const { pendingApprovals, attentionTurns, rooms, threads, goals, bots } = params;
  const threadMap = new Map(threads.map((item) => [item.id, item]));
  const roomByThreadId = new Map<string, RoomInfo>();
  for (const room of rooms) {
    roomByThreadId.set(room.threadId, room);
    for (const topic of room.topics ?? []) roomByThreadId.set(topic.id, room);
  }
  const botMap = new Map(bots.map((item) => [item.id, item]));
  const coveredApprovalThreads = new Set<string>();
  const coveredGoalThreads = new Set<string>();

  return [
    ...collectApprovalAttention(pendingApprovals, botMap, threadMap, roomByThreadId, coveredApprovalThreads),
    ...collectGoalAttention(goals, threadMap, roomByThreadId, coveredGoalThreads),
    ...collectRoomLimitAttention(rooms),
    ...collectFailedTurnAttention(attentionTurns, threadMap, roomByThreadId, botMap, coveredApprovalThreads, coveredGoalThreads),
  ].sort((a, b) => a.priority - b.priority || b.updatedAt - a.updatedAt);
}
