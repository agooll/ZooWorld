import type {
  BotInfo,
  MessageInfo,
  RoomInfo,
  RoomMemberInfo,
  RoomSmartDecision,
} from "../../../packages/protocol/src/index.ts";

const ACK_TOKEN_RE =
  /^(?:ok+|okay|yes|no|thx|thanks|ty|好|好的|好滴|好嘞|收到|嗯|嗯嗯|明白|了解|知道了|谢谢|感谢|多谢|辛苦|辛苦了|辛苦啦|太好了|可以|行|行的|赞|👍+|👌+|👏+|🙏+|哈哈+)$/i;

const FOLLOWUP_HINT_RE = /^(?:那|所以|还有|继续|详细|具体|展开|为什么|怎么|如果|再|对了|另外)/;

export interface SmartDecisionResult {
  action: "respond" | "silence";
  botIds: string[];
  reason: string;
  source: "llm" | "heuristic";
}

/** 识别无需成员抢答的纯礼貌确认、应答或表情消息（带问号或明确任务请求的不静默）。 */
export function isStandaloneAckMessage(text: string): boolean {
  const clean = text.trim();
  if (!clean || clean.length > 24) return false;
  if (/[?？]/.test(clean)) return false;
  const parts = clean.split(/[,，、\s!！。.~～]+/).filter(Boolean);
  return parts.length > 0 && parts.every((part) => ACK_TOKEN_RE.test(part));
}

/** 严格解析并白名单过滤 Decision Model 返回的 JSON，绝不接受未在候选中或已静音的机器人。 */
export function parseDecisionResponseJson(
  raw: string,
  allowedBotIds: Set<string>,
): RoomSmartDecision | null {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(match[0]) as Record<string, unknown>;
  } catch {
    return null;
  }
  const action = parsed.action === "silence" ? "silence" : "respond";
  const reason = typeof parsed.reason === "string" && parsed.reason.trim()
    ? parsed.reason.trim().slice(0, 140)
    : undefined;
  if (action === "silence") {
    return { action: "silence", botIds: [], ...(reason ? { reason } : {}) };
  }
  const rawIds = Array.isArray(parsed.botIds) ? parsed.botIds : [];
  const botIds = [...new Set(rawIds.filter((id): id is string => typeof id === "string" && allowedBotIds.has(id)))].slice(0, 2);
  if (botIds.length === 0) return null;
  return { action: "respond", botIds, ...(reason ? { reason } : {}) };
}

function activeEligibleCandidates(
  room: RoomInfo,
  bots: BotInfo[],
): Array<{ bot: BotInfo; member: RoomMemberInfo }> {
  const botMap = new Map(bots.map((bot) => [bot.id, bot]));
  const result: Array<{ bot: BotInfo; member: RoomMemberInfo }> = [];
  for (const member of room.members) {
    if (member.removedAt || member.muted) continue;
    const bot = botMap.get(member.botId);
    if (bot) result.push({ bot, member });
  }
  return result;
}

function tokenizeKeywords(text: string): string[] {
  const lower = text.toLowerCase();
  const ascii = lower.match(/[a-z0-9_+#.-]{2,24}/g) ?? [];
  const cjkRuns = lower.match(/[\u4e00-\u9fa5]{2,}/g) ?? [];
  const bigrams: string[] = [];
  for (const run of cjkRuns) {
    bigrams.push(run);
    for (let i = 0; i < run.length - 1; i += 1) {
      bigrams.push(run.slice(i, i + 2));
    }
  }
  return [...new Set([...ascii, ...bigrams])];
}

function scoreCandidateAffinity(
  text: string,
  textTokens: string[],
  bot: BotInfo,
  member: RoomMemberInfo,
  lastSpeakerBotId: string | undefined,
): number {
  const profileText = [
    bot.name,
    bot.roleDescription ?? "",
    bot.instructions ?? "",
    ...(bot.skills ?? []).map((skill) => `${skill.name} ${skill.description ?? ""}`),
  ].join(" ").toLowerCase();

  let score = 0;
  const trimmedName = bot.name.trim();
  if (trimmedName.length >= 2 && text.toLowerCase().includes(trimmedName.toLowerCase())) {
    score += 12;
  }
  for (const token of textTokens) {
    if (token.length >= 2 && profileText.includes(token)) {
      score += token.length >= 4 ? 3 : 2;
    }
  }
  if (lastSpeakerBotId && bot.id === lastSpeakerBotId && FOLLOWUP_HINT_RE.test(text.trim())) {
    score += 3;
  }
  if (member.toolAccess === "readonly" && /(?:修改|重构|写入|执行命令|修复代码|新建文件)/.test(text)) {
    score -= 2;
  }
  return score;
}

export function buildRoomDecisionPrompt(input: {
  text: string;
  room: RoomInfo;
  candidates: Array<{ bot: BotInfo; member: RoomMemberInfo }>;
  recentMessages: MessageInfo[];
}): string {
  const botMap = new Map(input.candidates.map((c) => [c.bot.id, c.bot.name]));
  const candidateLines = input.candidates.map(({ bot, member }) => {
    const roleLabel = member.botId === input.room.coordinatorBotId ? "协调者" : "成员";
    const desc = (bot.roleDescription || bot.instructions || "").replace(/\s+/g, " ").trim().slice(0, 120);
    return `- id="${bot.id}", name="${bot.name}", role=${roleLabel}, spec="${desc || "未填写专项职责"}"`;
  });
  const historyLines = input.recentMessages
    .slice(-6)
    .map((m) => {
      const speaker = m.role === "user" ? "用户" : ((m.botId ? botMap.get(m.botId) : undefined) ?? "成员");
      return `[${speaker}]: ${m.text.replace(/\s+/g, " ").trim().slice(0, 160)}`;
    });

  return [
    `房间名称：${input.room.title}`,
    ...(input.room.settings?.announcement ? [`房间公告：${input.room.settings.announcement.slice(0, 200)}`] : []),
    "可发言候选（未静音且仍在群内的成员）：",
    ...candidateLines,
    ...(historyLines.length > 0 ? ["近期对话摘录（仅作上下文参考）：", ...historyLines] : []),
    `用户最新消息（未写 @ 提及）：${input.text.slice(0, 600)}`,
  ].join("\n");
}

export function heuristicRoomDecision(input: {
  text: string;
  room: RoomInfo;
  bots: BotInfo[];
  recentMessages: MessageInfo[];
}): SmartDecisionResult {
  const candidates = activeEligibleCandidates(input.room, input.bots);
  if (candidates.length === 0) {
    return {
      action: "silence",
      botIds: [],
      reason: "当前群内可用成员均已静音，已保持沉默（可用 @ 点名指定）",
      source: "heuristic",
    };
  }
  if (isStandaloneAckMessage(input.text)) {
    return {
      action: "silence",
      botIds: [],
      reason: "识别为简短确认或礼貌回复，保持沉默避免刷屏",
      source: "heuristic",
    };
  }
  const lastAssistant = [...input.recentMessages]
    .reverse()
    .find((msg) => msg.role === "assistant" && msg.botId && candidates.some((c) => c.bot.id === msg.botId));
  const lastSpeakerBotId = lastAssistant?.botId;
  const textTokens = tokenizeKeywords(input.text);

  let best: { bot: BotInfo; score: number } | null = null;
  for (const { bot, member } of candidates) {
    const score = scoreCandidateAffinity(input.text, textTokens, bot, member, lastSpeakerBotId);
    if (!best || score > best.score) best = { bot, score };
  }
  if (best && best.score > 0) {
    return {
      action: "respond",
      botIds: [best.bot.id],
      reason: `结合成员职责与上下文匹配由「${best.bot.name}」回应`,
      source: "heuristic",
    };
  }
  const fallback = candidates.find((c) => c.bot.id === input.room.coordinatorBotId) ?? candidates[0]!;
  return {
    action: "respond",
    botIds: [fallback.bot.id],
    reason: fallback.bot.id === input.room.coordinatorBotId
      ? `由群统筹「${fallback.bot.name}」接收处理`
      : `由活跃成员「${fallback.bot.name}」回应`,
    source: "heuristic",
  };
}

export async function resolveSmartRoomDecision(input: {
  text: string;
  room: RoomInfo;
  bots: BotInfo[];
  recentMessages: MessageInfo[];
  requestDecision?: (prompt: string, modelHint?: string) => Promise<RoomSmartDecision | null>;
  coordinatorModelHint?: string;
}): Promise<SmartDecisionResult> {
  const heuristic = heuristicRoomDecision(input);
  const candidates = activeEligibleCandidates(input.room, input.bots);
  if (candidates.length === 0 || isStandaloneAckMessage(input.text) || !input.requestDecision) {
    return heuristic;
  }

  const allowedIds = new Set(candidates.map((c) => c.bot.id));
  const prompt = buildRoomDecisionPrompt({
    text: input.text,
    room: input.room,
    candidates,
    recentMessages: input.recentMessages,
  });
  const modelDecision = await input.requestDecision(prompt, input.coordinatorModelHint).catch(() => null);
  if (!modelDecision) return heuristic;

  if (modelDecision.action === "silence") {
    return {
      action: "silence",
      botIds: [],
      reason: modelDecision.reason || "决策模型评估：当前无需成员插话，保持沉默",
      source: "llm",
    };
  }
  const validBotIds = modelDecision.botIds.filter((id) => allowedIds.has(id)).slice(0, 2);
  if (validBotIds.length === 0) return heuristic;
  const firstBot = candidates.find((c) => c.bot.id === validBotIds[0])?.bot;
  return {
    action: "respond",
    botIds: validBotIds,
    reason: modelDecision.reason || (firstBot ? `决策模型指派「${firstBot.name}」回应` : "决策模型指派回应"),
    source: "llm",
  };
}
