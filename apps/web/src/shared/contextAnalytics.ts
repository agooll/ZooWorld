import type { BotInfo, MessageInfo, ModelOption, RoomInfo, ToolActivity, TurnInfo, UsageInfo } from "./types";

export type ContextCategoryId =
  | "thinking"
  | "files"
  | "images"
  | "shell"
  | "code"
  | "messages"
  | "setup";

export type TimelineBarMode = "added" | "total" | "cache";

export interface ContextCategoryStat {
  id: ContextCategoryId;
  label: string;
  tokens: number;
  pct: number;
  color: string;
  tint: string;
  meta?: string;
}

export interface ContextSetupItem {
  id: string;
  label: string;
  tokens: number;
  pct: number;
  color: string;
}

export interface ContextTimelineBar {
  index: number;
  turnId: string;
  addedTokens: number;
  totalTokens: number;
  cachedTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  costUsd?: number;
  dominantCategory: ContextCategoryId;
  color: string;
}

export interface ContextVisualSnapshot {
  contextWindow: number;
  usedTokens: number;
  usagePct: number;
  compactionThresholdPct: number;
  cacheHitRate?: number;
  totalCachedRead: number;
  totalCachedWrite: number;
  totalReasoning: number;
  totalCostUsd?: number;
  isApiAnchored: boolean;
  sessionTotalTokens: number;
  setupTotalTokens: number;
  categories: ContextCategoryStat[];
  sessionItems: ContextCategoryStat[];
  setupItems: ContextSetupItem[];
  timeline: ContextTimelineBar[];
  peakAddedTokens: number;
}

export const CATEGORY_STYLE: Record<ContextCategoryId, { label: string; color: string; tint: string }> = {
  thinking: { label: "Thinking", color: "#c29b48", tint: "rgba(194, 155, 72, 0.14)" },
  files: { label: "Files", color: "#4e74d9", tint: "rgba(78, 116, 217, 0.13)" },
  images: { label: "Images", color: "#de7c49", tint: "rgba(222, 124, 73, 0.14)" },
  shell: { label: "Shell", color: "#2d9555", tint: "rgba(45, 149, 85, 0.13)" },
  code: { label: "Code Mode", color: "#4a5d7c", tint: "rgba(74, 93, 124, 0.12)" },
  messages: { label: "Messages", color: "#3d414b", tint: "rgba(61, 65, 75, 0.10)" },
  setup: { label: "Setup & rules", color: "#8c61c2", tint: "rgba(140, 97, 194, 0.11)" },
};

export function formatCompactTokens(tokens: number): string {
  const n = Math.max(0, Math.round(Number.isFinite(tokens) ? tokens : 0));
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${m >= 10 || Number.isInteger(m) ? Math.round(m) : m.toFixed(1)}M`;
  }
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1_000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

export function formatPctLabel(pct: number): string {
  if (pct <= 0) return "0%";
  if (pct < 0.1) return "<0.1%";
  if (pct < 1) return `${pct.toFixed(1)}%`;
  return `${Math.round(pct)}%`;
}

function estimateTokensFromText(text?: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 0x2e80) cjk += 1;
  }
  const nonCjk = text.length - cjk;
  return Math.max(1, Math.ceil(cjk * 0.72 + nonCjk * 0.28));
}

function classifyToolCategory(tool: ToolActivity): "files" | "shell" | "code" {
  const probe = `${tool.kind ?? ""} ${tool.title ?? ""}`.toLowerCase();
  if (/(bash|shell|powershell|terminal|exec|cmd|command|run_command)/.test(probe)) return "shell";
  if (/(read|write|edit|file|glob|grep|search|diff|ls|dir|document|vault|office|pdf)/.test(probe)) return "files";
  return "code";
}

/**
 * 计算单轮 API 实际消耗的上下文总输入量：
 * - Anthropic / Pi 风格通常把未命中 input 与 cacheRead 分开上报（cacheRead 可能远大于 input）；
 * - OpenAI 风格 prompt_tokens 已包含 cached_tokens（cachedRead <= input）。
 * 这里按通用不变量精准还原单轮上下文窗口占用。
 */
export function resolveTurnContextTokens(usage?: UsageInfo): number {
  if (!usage) return 0;
  const input = usage.inputTokens ?? 0;
  const cacheRead = usage.cachedReadTokens ?? 0;
  const cacheWrite = usage.cachedWriteTokens ?? 0;
  if (input <= 0 && cacheRead <= 0 && cacheWrite <= 0) {
    return usage.totalTokens ?? 0;
  }
  // 当 cacheRead > input 或存在 cacheWrite 时，通常为 Anthropic/Pi 分离计法
  if (cacheWrite > 0 || cacheRead > input) {
    return input + cacheRead + cacheWrite;
  }
  return Math.max(input, cacheRead);
}

export function computeTurnCacheHitRate(usage?: UsageInfo): number | undefined {
  if (!usage || usage.cachedReadTokens === undefined) return undefined;
  const totalCtx = resolveTurnContextTokens(usage);
  if (totalCtx <= 0) return undefined;
  return Math.min(100, Math.max(0, (usage.cachedReadTokens / totalCtx) * 100));
}

export function buildContextVisualSnapshot(params: {
  turns: readonly TurnInfo[];
  messages: readonly MessageInfo[];
  contextWindow: number;
  setupHints?: {
    systemTokens?: number;
    toolCatalogTokens?: number;
    skillsTokens?: number;
    rulesTokens?: number;
    mcpTokens?: number;
  };
}): ContextVisualSnapshot {
  const contextWindow = Math.max(1024, params.contextWindow || 128_000);
  const compactionThresholdPct = Math.min(95, Math.round((Math.min(contextWindow * 0.75, 160_000) / contextWindow) * 100));

  // 1) 从消息与工具记录估算各会话类别的原始负载权重
  const raw: Record<Exclude<ContextCategoryId, "setup">, number> = {
    thinking: 0,
    files: 0,
    images: 0,
    shell: 0,
    code: 0,
    messages: 0,
  };
  let imageCount = 0;
  let imageBytes = 0;
  let codeInTokens = 0;
  let codeOutTokens = 0;

  const turnDominantRaw = new Map<string, Record<Exclude<ContextCategoryId, "setup">, number>>();
  const ensureTurnBucket = (turnId: string) => {
    let bucket = turnDominantRaw.get(turnId);
    if (!bucket) {
      bucket = { thinking: 0, files: 0, images: 0, shell: 0, code: 0, messages: 0 };
      turnDominantRaw.set(turnId, bucket);
    }
    return bucket;
  };

  for (const msg of params.messages) {
    const bucket = msg.turnId ? ensureTurnBucket(msg.turnId) : null;
    if (msg.thought) {
      const t = estimateTokensFromText(msg.thought);
      raw.thinking += t;
      if (bucket) bucket.thinking += t;
    }
    if (msg.text) {
      const t = estimateTokensFromText(msg.text);
      raw.messages += t;
      if (bucket) bucket.messages += t;
    }
    for (const att of msg.attachments ?? []) {
      if (att.mimeType?.startsWith("image/")) {
        imageCount += 1;
        imageBytes += att.size ?? 0;
        const imgTok = Math.max(800, Math.min(2400, Math.round((att.size ?? 150_000) / 160)));
        raw.images += imgTok;
        if (bucket) bucket.images += imgTok;
      } else {
        const docTok = estimateTokensFromText(att.preview || att.name);
        raw.files += docTok;
        if (bucket) bucket.files += docTok;
      }
    }
    for (const tool of msg.tools ?? []) {
      const cat = classifyToolCategory(tool);
      const inTok = estimateTokensFromText(tool.input);
      const outTok = estimateTokensFromText(tool.output);
      const tok = Math.max(24, inTok + outTok);
      raw[cat] += tok;
      if (cat === "code") {
        codeInTokens += inTok;
        codeOutTokens += outTok;
      }
      if (bucket) bucket[cat] += tok;
    }
  }

  // 2) Setup & rules 分区（来自系统提示/工具目录/技能/规则/MCP）
  const setupSeeds = [
    { id: "tool_catalog", label: "Tool catalog", tokens: params.setupHints?.toolCatalogTokens ?? 2400, color: "#4e74d9" },
    { id: "skills", label: "Skills", tokens: params.setupHints?.skillsTokens ?? 1200, color: "#c05689" },
    { id: "system", label: "System", tokens: params.setupHints?.systemTokens ?? 780, color: "#8c61c2" },
    { id: "rules", label: "AGENTS.md (project)", tokens: params.setupHints?.rulesTokens ?? 120, color: "#6b7280" },
    { id: "mcp", label: "MCP instructions", tokens: params.setupHints?.mcpTokens ?? 90, color: "#3b8ea5" },
  ];
  const hasAnyMessages = params.messages.length > 0 || params.turns.length > 0;
  const setupRawTotal = hasAnyMessages ? setupSeeds.reduce((s, item) => s + item.tokens, 0) : 0;

  // 3) 汇总 API 真实上报用量（完全不依赖 ACP）
  let totalCachedRead = 0;
  let totalCachedWrite = 0;
  let totalReasoning = 0;
  let totalCost = 0;
  let hasCost = false;
  let hasCacheRead = false;
  let totalApiContextSamples = 0;
  let totalApiCachedSamples = 0;

  const timeline: ContextTimelineBar[] = [];
  let runningEstTotal = setupRawTotal;
  let prevTotal = 0;
  let latestApiContext = 0;

  params.turns.forEach((turn, idx) => {
    const u = turn.usage;
    const ctxTokens = resolveTurnContextTokens(u);
    const outTokens = u?.outputTokens ?? 0;
    const reasonTokens = u?.reasoningTokens ?? 0;
    const cacheRead = u?.cachedReadTokens ?? 0;
    const cacheWrite = u?.cachedWriteTokens ?? 0;
    if (u?.cachedReadTokens !== undefined) {
      hasCacheRead = true;
      totalCachedRead += cacheRead;
      totalApiCachedSamples += cacheRead;
      totalApiContextSamples += ctxTokens;
    }
    if (u?.cachedWriteTokens !== undefined) totalCachedWrite += cacheWrite;
    if (u?.reasoningTokens !== undefined) totalReasoning += reasonTokens;
    if (u?.costUsd !== undefined) {
      hasCost = true;
      totalCost += u.costUsd;
    }

    const bucket = turnDominantRaw.get(turn.id);
    const bucketSum = bucket
      ? bucket.thinking + bucket.files + bucket.images + bucket.shell + bucket.code + bucket.messages
      : 0;
    if (bucket && reasonTokens > bucket.thinking) bucket.thinking = reasonTokens;

    let dominantCategory: ContextCategoryId = "messages";
    if (bucket) {
      let bestVal = -1;
      for (const key of ["thinking", "files", "images", "shell", "code", "messages"] as const) {
        if (bucket[key] > bestVal) {
          bestVal = bucket[key];
          dominantCategory = key;
        }
      }
      if (bestVal <= 0) dominantCategory = idx === 0 ? "setup" : "messages";
    } else if (reasonTokens > 0) {
      dominantCategory = "thinking";
    } else if (idx === 0) {
      dominantCategory = "setup";
    }

    let currentTotal: number;
    let addedTokens: number;
    if (ctxTokens > 0) {
      currentTotal = ctxTokens + outTokens;
      latestApiContext = currentTotal;
      addedTokens = idx === 0 ? currentTotal : Math.max(outTokens, currentTotal - prevTotal);
    } else {
      const estDelta = Math.max(bucketSum, outTokens);
      runningEstTotal += estDelta;
      currentTotal = runningEstTotal;
      addedTokens = idx === 0 ? currentTotal : estDelta;
    }
    prevTotal = currentTotal;

    timeline.push({
      index: idx + 1,
      turnId: turn.id,
      addedTokens,
      totalTokens: currentTotal,
      cachedTokens: cacheRead,
      outputTokens: outTokens,
      reasoningTokens: reasonTokens,
      costUsd: u?.costUsd,
      dominantCategory,
      color: CATEGORY_STYLE[dominantCategory].color,
    });
  });

  // 如果 API 明确上报了 reasoningTokens，优先用 API 实测推理词元锚定 Thinking
  if (totalReasoning > raw.thinking) {
    raw.thinking = totalReasoning;
  }

  const rawSessionTotal = raw.thinking + raw.files + raw.images + raw.shell + raw.code + raw.messages;
  const isApiAnchored = latestApiContext > 0;
  const usedTokens = isApiAnchored ? latestApiContext : (rawSessionTotal + setupRawTotal);
  const effectiveSetupTotal = usedTokens > 0 ? Math.min(setupRawTotal, Math.round(usedTokens * 0.35)) : 0;
  const targetSessionTotal = Math.max(0, usedTokens - effectiveSetupTotal);
  const scale = rawSessionTotal > 0 ? targetSessionTotal / rawSessionTotal : 1;

  const sessionOrder: Array<Exclude<ContextCategoryId, "setup">> = [
    "thinking",
    "files",
    "images",
    "shell",
    "code",
    "messages",
  ];

  const sessionItems: ContextCategoryStat[] = sessionOrder
    .map((id) => {
      const scaled = Math.round(raw[id] * scale);
      const pct = usedTokens > 0 ? (scaled / usedTokens) * 100 : 0;
      let meta: string | undefined;
      if (id === "images" && imageCount > 0) {
        const mb = imageBytes >= 1024 * 1024
          ? `${(imageBytes / (1024 * 1024)).toFixed(1)} MB`
          : `${Math.max(1, Math.round(imageBytes / 1024))} KB`;
        meta = `${imageCount} · ${mb}`;
      } else if (id === "code" && (codeInTokens + codeOutTokens) > 0) {
        meta = `${Math.round((codeInTokens / (codeInTokens + codeOutTokens)) * 100)}% in`;
      }
      return {
        id,
        label: CATEGORY_STYLE[id].label,
        tokens: scaled,
        pct,
        color: CATEGORY_STYLE[id].color,
        tint: CATEGORY_STYLE[id].tint,
        ...(meta ? { meta } : {}),
      };
    })
    .sort((a, b) => b.tokens - a.tokens);

  const setupScale = setupRawTotal > 0 ? effectiveSetupTotal / setupRawTotal : 0;
  const setupItems: ContextSetupItem[] = setupSeeds.map((item) => {
    const tokens = Math.round(item.tokens * setupScale);
    return {
      ...item,
      tokens,
      pct: usedTokens > 0 ? (tokens / usedTokens) * 100 : 0,
    };
  });

  const categories: ContextCategoryStat[] = [
    ...sessionItems.filter((item) => item.tokens > 0),
    ...(effectiveSetupTotal > 0
      ? [{
          id: "setup" as const,
          label: CATEGORY_STYLE.setup.label,
          tokens: effectiveSetupTotal,
          pct: usedTokens > 0 ? (effectiveSetupTotal / usedTokens) * 100 : 0,
          color: CATEGORY_STYLE.setup.color,
          tint: CATEGORY_STYLE.setup.tint,
        }]
      : []),
  ];

  const cacheHitRate = hasCacheRead && totalApiContextSamples > 0
    ? Number(Math.min(100, (totalApiCachedSamples / totalApiContextSamples) * 100).toFixed(2))
    : undefined;

  const peakAddedTokens = timeline.reduce((max, bar) => Math.max(max, bar.addedTokens), 0);

  return {
    contextWindow,
    usedTokens,
    usagePct: Math.min(100, Math.round((usedTokens / contextWindow) * 100)),
    compactionThresholdPct,
    cacheHitRate,
    totalCachedRead,
    totalCachedWrite,
    totalReasoning,
    totalCostUsd: hasCost ? totalCost : undefined,
    isApiAnchored,
    sessionTotalTokens: targetSessionTotal,
    setupTotalTokens: effectiveSetupTotal,
    categories,
    sessionItems,
    setupItems,
    timeline,
    peakAddedTokens,
  };
}

export interface RoomBotContextSummary {
  botId: string;
  botName: string;
  modelId: string;
  modelLabel: string;
  contextWindow: number;
  turnCount: number;
  isNearLimit: boolean;
  snapshot: ContextVisualSnapshot;
}

/**
 * 群聊按每个 Bot 独立计算上下文水位：
 * 每个 Bot 使用自身实际模型的 contextWindow 与自身轮次，避免大模型分母掩盖小模型快爆的风险。
 */
export function buildRoomBotContextSummaries(params: {
  turns: readonly TurnInfo[];
  messages: readonly MessageInfo[];
  bots: readonly BotInfo[];
  room?: RoomInfo;
  engineModels: readonly ModelOption[];
  defaultModel?: string;
}): RoomBotContextSummary[] {
  const botById = new Map(params.bots.map((b) => [b.id, b]));
  const ids = new Set<string>();
  for (const m of params.room?.members ?? []) {
    if (!m.removedAt && m.botId) ids.add(m.botId);
  }
  for (const t of params.turns) {
    if (t.botId) ids.add(t.botId);
  }
  for (const msg of params.messages) {
    if (msg.botId) ids.add(msg.botId);
  }

  const summaries: RoomBotContextSummary[] = [];
  for (const botId of ids) {
    const bot = botById.get(botId);
    const botTurns = params.turns.filter((t) => t.botId === botId);
    const botTurnIds = new Set(botTurns.map((t) => t.id));
    const latestTurnModel = [...botTurns].reverse().find((t) => t.model)?.model;
    const modelId = latestTurnModel || bot?.model || params.defaultModel || "";
    const modelMeta = params.engineModels.find((m) => m.id === modelId);
    const contextWindow = modelMeta?.contextWindow ?? 128_000;
    const botMessages = params.messages.filter(
      (msg) => msg.botId === botId || (msg.turnId ? botTurnIds.has(msg.turnId) : msg.role === "user"),
    );
    const snapshot = buildContextVisualSnapshot({
      turns: botTurns,
      messages: botMessages,
      contextWindow,
    });
    summaries.push({
      botId,
      botName: bot?.name || botId,
      modelId,
      modelLabel: modelMeta?.label || modelId || "未指定模型",
      contextWindow,
      turnCount: botTurns.length,
      isNearLimit: snapshot.usagePct >= 75,
      snapshot,
    });
  }

  return summaries.sort(
    (a, b) =>
      Number(b.isNearLimit) - Number(a.isNearLimit) ||
      b.snapshot.usagePct - a.snapshot.usagePct ||
      b.turnCount - a.turnCount ||
      a.botName.localeCompare(b.botName),
  );
}
