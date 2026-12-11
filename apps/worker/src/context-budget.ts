import {
  isPiModelReference,
  parsePiModelId,
  resolveModelContextWindow,
  type ResolvedContextWindow,
} from "../../../packages/protocol/src/index.ts";
import type { MemoryInfo } from "../../../packages/protocol/src/index.ts";
import { asNumber, asString, type Row } from "./do-utils.ts";
import { buildMemoryContext } from "./goals.ts";
import { formatThreeTierMemoryPrompt } from "./memory-index.ts";
import type { TurnHost } from "./turn-types.ts";

export interface ContextBudgetTrace {
  model: string;
  contextWindow: number;
  windowSource: ResolvedContextWindow["source"];
  estimated: boolean;
  outputReserveTokens: number;
  protocolOverheadTokens: number;
  reusedSessionTokens: number;
  availablePromptTokens: number;
  usedPromptTokens: number;
  sections: {
    requiredTaskAndConstraints: { tokens: number; chars: number };
    requiredEvidence: { tokens: number; chars: number };
    checkpoint: { tokens: number; chars: number };
    memories: { tokens: number; keptCount: number; droppedCount: number };
    normalHistory: { tokens: number; chars: number; trimmed: boolean };
  };
  trimReasons: string[];
}

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  let lineBreaks = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 10) lineBreaks += 1;
    if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3000 && code <= 0x303f) || (code >= 0xff00 && code <= 0xffef)) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  const est = Math.ceil(cjk * 0.72 + other / 3.6 + lineBreaks * 0.5);
  return text.trim().length > 0 ? Math.max(1, est) : 0;
}

export function tokensToSafeCharBudget(tokens: number): number {
  if (tokens <= 0) return 0;
  // 按混合中英文 1.4 字符/token 保守换算，避免中文高密度文本超窗。
  return Math.max(120, Math.floor(tokens * 1.4));
}

export function resolveWindowForModel(host: Pick<Partial<TurnHost>, "availableModels" | "apiProfile">, model: string): ResolvedContextWindow {
  const catalogOption = typeof host.availableModels === "function"
    ? host.availableModels().find((item) => item.id === model)
    : undefined;
  let profileSpec: { contextWindow?: number; maxOutputTokens?: number } | undefined;
  if (isPiModelReference(model) && typeof host.apiProfile === "function") {
    const parsed = parsePiModelId(model);
    const profile = parsed ? host.apiProfile(parsed.profileId) : undefined;
    const spec = parsed ? profile?.models.find((m) => m.id === parsed.modelId) : undefined;
    if (spec) {
      profileSpec = { contextWindow: spec.contextWindow, maxOutputTokens: spec.maxOutputTokens };
    }
  }
  return resolveModelContextWindow({ profileSpec, catalogOption });
}

function parseUsageTokens(raw: unknown): number {
  if (typeof raw !== "string" || !raw.trim()) return 0;
  try {
    const u = JSON.parse(raw) as { inputTokens?: unknown; outputTokens?: unknown; totalTokens?: unknown };
    const inTok = typeof u.inputTokens === "number" && Number.isFinite(u.inputTokens) ? u.inputTokens : 0;
    const outTok = typeof u.outputTokens === "number" && Number.isFinite(u.outputTokens) ? u.outputTokens : 0;
    if (inTok > 0 || outTok > 0) return Math.ceil(inTok + outTok);
    return typeof u.totalTokens === "number" && Number.isFinite(u.totalTokens) ? Math.ceil(u.totalTokens) : 0;
  } catch {
    return 0;
  }
}

export function computeReusedSessionTokens(
  host: Pick<Partial<TurnHost>, "query" | "one">,
  params: {
    threadId: string;
    model: string;
    daemonId?: string;
    botId: string;
    effectiveAcpSessionId?: string;
    newSession?: boolean;
    mode?: string;
    identityVersion?: string;
    memoryVersion?: string;
  },
): number {
  if (typeof host.query !== "function") return 0;
  const isPi = isPiModelReference(params.model);
  if (params.effectiveAcpSessionId) {
    const rows = host.query<Row>(
      `SELECT id, usage_json FROM turns
       WHERE thread_id = ? AND session_id = ? AND status = 'completed'
       ORDER BY created_at DESC LIMIT 6`,
      params.threadId,
      params.effectiveAcpSessionId,
    );
    return sumOrEstimateSessionRows(host, rows);
  }
  if (isPi && !params.newSession && params.daemonId) {
    const rows = host.query<Row>(
      `SELECT id, usage_json, identity_version, memory_version, mode, new_session FROM turns
       WHERE thread_id = ? AND model = ? AND daemon_id = ? AND bot_id = ? AND status = 'completed'
       ORDER BY created_at DESC LIMIT 8`,
      params.threadId,
      params.model,
      params.daemonId,
      params.botId,
    );
    const matching: Row[] = [];
    for (const r of rows) {
      if (params.identityVersion && r.identity_version && asString(r.identity_version) !== params.identityVersion) break;
      if (params.mode && r.mode && asString(r.mode) !== params.mode) break;
      matching.push(r);
      if (asNumber(r.new_session, 0) === 1) break;
    }
    return sumOrEstimateSessionRows(host, matching);
  }
  return 0;
}

function sumOrEstimateSessionRows(host: Pick<Partial<TurnHost>, "query">, rows: Row[]): number {
  if (rows.length === 0) return 0;
  for (const row of rows) {
    const reported = parseUsageTokens(row.usage_json);
    if (reported > 0) return reported;
  }
  if (typeof host.query !== "function") return 0;
  const turnIds = rows.map((r) => asString(r.id)).filter(Boolean);
  if (turnIds.length === 0) return 0;
  const ph = turnIds.map(() => "?").join(",");
  const msgRows = host.query<Row>(
    `SELECT text FROM messages WHERE turn_id IN (${ph})`,
    ...turnIds,
  );
  let total = 0;
  for (const m of msgRows) total += estimateTextTokens(asString(m.text));
  return total;
}

function selectMemoriesWithinBudget(
  memories: MemoryInfo[],
  budgetTokens: number,
  allVisibleMemories?: MemoryInfo[],
): { kept: MemoryInfo[]; block: string; droppedCount: number } {
  if (allVisibleMemories && allVisibleMemories.length > 0 && budgetTokens > 0) {
    return formatThreeTierMemoryPrompt(allVisibleMemories, memories, budgetTokens);
  }
  if (memories.length === 0 || budgetTokens <= 0) {
    return { kept: [], block: "", droppedCount: memories.length };
  }
  const kept: MemoryInfo[] = [];
  for (const mem of memories) {
    const candidate = [...kept, mem];
    const block = buildMemoryContext(candidate);
    if (estimateTextTokens(block) <= budgetTokens) {
      kept.push(mem);
    }
  }
  return {
    kept,
    block: buildMemoryContext(kept),
    droppedCount: memories.length - kept.length,
  };
}

function trimTextToTokenBudget(text: string, maxTokens: number): { text: string; trimmed: boolean } {
  if (!text) return { text: "", trimmed: false };
  if (maxTokens <= 0) return { text: "", trimmed: true };
  if (estimateTextTokens(text) <= maxTokens) return { text, trimmed: false };

  const lines = text.split("\n");
  while (lines.length > 1 && estimateTextTokens(lines.join("\n")) > maxTokens) {
    lines.shift();
  }
  const joined = lines.join("\n");
  if (estimateTextTokens(joined) <= maxTokens) {
    return { text: joined, trimmed: true };
  }
  const charCap = Math.max(0, Math.floor(maxTokens * 1.3));
  return { text: charCap > 0 ? joined.slice(-charCap) : "", trimmed: true };
}

export interface BudgetedAssemblyInput {
  model: string;
  window: ResolvedContextWindow;
  reusedSessionTokens: number;
  toolCount: number;
  isPiModel: boolean;
  effectiveAcpSessionId?: string;
  estimateScale?: number;
  /** Tier 1: 当前任务、用户指令、技能、身份头（不可静默裁断）。 */
  identityHeader: string;
  modelLine: string;
  roomMembersBlock: string;
  roomAnnouncementBlock: string;
  instructionsBlock: string;
  skillSections: string[];
  browserHint: string;
  planGuard: string;
  userBodyText: string;
  /** Tier 2: 本轮必需证据/超长交接定位或分段。 */
  loadEvidence?: (maxChars: number) => { text: string; truncated?: boolean };
  /** Tier 3: 检查点续接摘要。 */
  loadCheckpointSummary?: (maxChars: number) => string;
  /** Tier 4: 长期记忆候选列表（已按相关性排序）。 */
  selectedMemories: MemoryInfo[];
  /** 可选全量可见长期记忆（用于三层缓存友好注入）。 */
  allVisibleMemories?: MemoryInfo[];
  /** Tier 5: 普通历史或群近期历史。 */
  loadNormalHistory?: (maxChars: number) => { text: string; dropped?: boolean };
  /** 包裹已装配 shared/evidence block 的函数（例如 buildSharedTranscriptBlock）。 */
  wrapSharedBlock: (rawText: string) => string;
}

export type BudgetedAssemblyResult =
  | {
      ok: true;
      prompt: string;
      recoveryPrompt?: string;
      selectedMemories: MemoryInfo[];
      trace: ContextBudgetTrace;
    }
  | {
      ok: false;
      status: 413;
      code: "CONTEXT_REQUIRED_OVER_BUDGET";
      error: string;
      trace: ContextBudgetTrace;
    };

function trimFinalPromptToBudget(params: {
  availablePromptTokens: number;
  buildPrompt: (memBlock: string, hist: string, rec: string) => string;
  memPick: { kept: MemoryInfo[]; block: string; droppedCount: number };
  historyWrapped: string;
  historyTrimmed: boolean;
  inlineRecovery: string;
  trimReasons: string[];
}): {
  prompt: string;
  usedPromptTokens: number;
  memPick: { kept: MemoryInfo[]; block: string; droppedCount: number };
  historyWrapped: string;
  historyTrimmed: boolean;
  inlineRecovery: string;
} {
  let { memPick, historyWrapped, historyTrimmed, inlineRecovery } = params;
  const { availablePromptTokens, buildPrompt, trimReasons } = params;
  let prompt = buildPrompt(memPick.block, historyWrapped, inlineRecovery);
  let usedPromptTokens = estimateTextTokens(prompt);
  if (usedPromptTokens > availablePromptTokens && historyWrapped) {
    const excess = usedPromptTokens - availablePromptTokens;
    historyWrapped = trimTextToTokenBudget(historyWrapped, Math.max(0, estimateTextTokens(historyWrapped) - excess - 4)).text;
    historyTrimmed = true;
    if (!trimReasons.includes("history_trimmed")) trimReasons.push("history_trimmed");
    prompt = buildPrompt(memPick.block, historyWrapped, inlineRecovery);
    usedPromptTokens = estimateTextTokens(prompt);
  }
  while (usedPromptTokens > availablePromptTokens && memPick.kept.length > 0) {
    const nextKept = memPick.kept.slice(0, -1);
    memPick = { kept: nextKept, block: buildMemoryContext(nextKept), droppedCount: memPick.droppedCount + 1 };
    if (!trimReasons.includes("memories_trimmed")) trimReasons.push("memories_trimmed");
    prompt = buildPrompt(memPick.block, historyWrapped, inlineRecovery);
    usedPromptTokens = estimateTextTokens(prompt);
  }
  if (usedPromptTokens > availablePromptTokens && inlineRecovery) {
    const excess = usedPromptTokens - availablePromptTokens;
    inlineRecovery = trimTextToTokenBudget(inlineRecovery, Math.max(0, estimateTextTokens(inlineRecovery) - excess - 4)).text;
    if (!trimReasons.includes("checkpoint_trimmed")) trimReasons.push("checkpoint_trimmed");
    prompt = buildPrompt(memPick.block, historyWrapped, inlineRecovery);
    usedPromptTokens = estimateTextTokens(prompt);
  }
  return { prompt, usedPromptTokens, memPick, historyWrapped, historyTrimmed, inlineRecovery };
}

export function assembleBudgetedPrompt(input: BudgetedAssemblyInput): BudgetedAssemblyResult {
  const scale = typeof input.estimateScale === "number" && Number.isFinite(input.estimateScale)
    ? Math.min(4.0, Math.max(1.0, input.estimateScale))
    : 1.0;
  const outputReserveTokens = input.window.maxOutputTokens;
  const protocolOverheadTokens = 200 + Math.max(0, input.toolCount) * 85;
  const scaledReusedTokens = Math.ceil(input.reusedSessionTokens * (scale > 1 ? 1 + (scale - 1) * 0.5 : 1));
  const availablePromptTokens = input.window.contextWindow - outputReserveTokens - protocolOverheadTokens - scaledReusedTokens;

  const taskSection = `[本轮任务]\n${input.userBodyText}`;
  const requiredParts = [
    input.isPiModel ? input.identityHeader : "",
    input.modelLine,
    input.roomMembersBlock,
    input.roomAnnouncementBlock,
    input.instructionsBlock,
    ...input.skillSections,
    input.browserHint,
    input.planGuard,
    taskSection,
  ].filter(Boolean);

  const requiredTokens = Math.ceil(estimateTextTokens(requiredParts.join("\n\n")) * scale);
  const requiredChars = requiredParts.join("\n\n").length;

  const baseTrace = (partial: Partial<ContextBudgetTrace> = {}): ContextBudgetTrace => ({
    model: input.model,
    contextWindow: input.window.contextWindow,
    windowSource: input.window.source,
    estimated: input.window.estimated,
    outputReserveTokens,
    protocolOverheadTokens,
    reusedSessionTokens: input.reusedSessionTokens,
    availablePromptTokens,
    usedPromptTokens: requiredTokens,
    sections: {
      requiredTaskAndConstraints: { tokens: requiredTokens, chars: requiredChars },
      requiredEvidence: { tokens: 0, chars: 0 },
      checkpoint: { tokens: 0, chars: 0 },
      memories: { tokens: 0, keptCount: 0, droppedCount: input.selectedMemories.length },
      normalHistory: { tokens: 0, chars: 0, trimmed: false },
    },
    trimReasons: [],
    ...partial,
  });

  if (availablePromptTokens <= 0 || requiredTokens > availablePromptTokens) {
    return {
      ok: false,
      status: 413,
      code: "CONTEXT_REQUIRED_OVER_BUDGET",
      error: `当前模型上下文窗口不足：需要 ${requiredTokens} tokens（已扣除输出预留 ${outputReserveTokens}、协议工具开销 ${protocolOverheadTokens}、已复用会话历史 ${input.reusedSessionTokens}），超出可用上限 ${Math.max(0, availablePromptTokens)} / ${input.window.contextWindow} tokens。请新开会话或缩短本轮输入后重试。`,
      trace: baseTrace({ trimReasons: ["required_over_budget"] }),
    };
  }

  const margin = 12;
  let remaining = Math.max(0, availablePromptTokens - requiredTokens - margin);
  const trimReasons: string[] = [];

  // Tier 2: 本轮必需证据/群交接定位或分段
  let evidenceRaw = "";
  let evidenceWrapped = "";
  let evidenceTokens = 0;
  if (input.loadEvidence) {
    const res = input.loadEvidence(tokensToSafeCharBudget(remaining));
    evidenceRaw = res.text;
    evidenceWrapped = input.wrapSharedBlock(evidenceRaw);
    evidenceTokens = estimateTextTokens(evidenceWrapped);
    if (evidenceTokens > availablePromptTokens - requiredTokens) {
      return {
        ok: false,
        status: 413,
        code: "CONTEXT_REQUIRED_OVER_BUDGET",
        error: `本轮必需交接证据与任务约束合计超出可用窗口（证据 ${evidenceTokens} tokens > 剩余 ${availablePromptTokens - requiredTokens} tokens / 窗口 ${input.window.contextWindow}），已拒绝发送未完整装配请求。`,
        trace: baseTrace({
          usedPromptTokens: requiredTokens + evidenceTokens,
          sections: {
            requiredTaskAndConstraints: { tokens: requiredTokens, chars: requiredChars },
            requiredEvidence: { tokens: evidenceTokens, chars: evidenceWrapped.length },
            checkpoint: { tokens: 0, chars: 0 },
            memories: { tokens: 0, keptCount: 0, droppedCount: input.selectedMemories.length },
            normalHistory: { tokens: 0, chars: 0, trimmed: false },
          },
          trimReasons: ["required_evidence_over_budget"],
        }),
      };
    }
    remaining = Math.max(0, remaining - evidenceTokens);
    if (res.truncated) trimReasons.push("evidence_paged_by_budget");
  }

  // Tier 3: 检查点摘要（仅新会话内联进 prompt，复用会话生成兜底 recoveryPrompt）
  let inlineRecovery = "";
  let fallbackRecovery: string | undefined;
  let recoveryTokens = 0;
  if (input.loadCheckpointSummary) {
    if (!input.effectiveAcpSessionId) {
      if (remaining >= 280) {
        const cap = Math.min(3500, Math.floor(remaining * 0.85));
        const rawSummary = input.loadCheckpointSummary(tokensToSafeCharBudget(cap));
        const bounded = trimTextToTokenBudget(rawSummary, remaining);
        inlineRecovery = bounded.text;
        recoveryTokens = estimateTextTokens(inlineRecovery);
        remaining = Math.max(0, remaining - recoveryTokens);
        if (bounded.trimmed) trimReasons.push("checkpoint_trimmed");
      } else {
        trimReasons.push("checkpoint_skipped_budget");
      }
    } else {
      const rec = input.loadCheckpointSummary(2400);
      if (rec) fallbackRecovery = rec;
    }
  }

  // Tier 4: 长期记忆（按排序优先级逐条放入，超预算裁剪低分条目）
  let memPick = selectMemoriesWithinBudget(input.selectedMemories, remaining, input.allVisibleMemories);
  let memoriesTokens = estimateTextTokens(memPick.block);
  remaining = Math.max(0, remaining - memoriesTokens);
  if (memPick.droppedCount > 0) trimReasons.push("memories_trimmed");

  // Tier 5: 普通历史（仅当未使用 evidence loader 时使用剩余全部窗口装配）
  let historyWrapped = "";
  let historyTokens = 0;
  let historyTrimmed = false;
  if (!input.loadEvidence && input.loadNormalHistory) {
    const budgetChars = tokensToSafeCharBudget(remaining);
    if (budgetChars >= 120 && remaining >= 80) {
      const histRes = input.loadNormalHistory(budgetChars);
      const rawWrapped = input.wrapSharedBlock(histRes.text);
      const bounded = trimTextToTokenBudget(rawWrapped, remaining);
      historyWrapped = bounded.text;
      historyTokens = estimateTextTokens(historyWrapped);
      remaining = Math.max(0, remaining - historyTokens);
      historyTrimmed = Boolean(histRes.dropped || bounded.trimmed);
      if (historyTrimmed) trimReasons.push("history_trimmed");
    } else {
      historyTrimmed = true;
      trimReasons.push("history_skipped_budget");
    }
  }

  const buildFinalPrompt = (memBlock: string, hist: string, rec: string) => {
    const taskBody = memBlock && !input.userBodyText.includes(memBlock)
      ? `${memBlock}\n\n${input.userBodyText}`
      : input.userBodyText;
    return [
      input.isPiModel ? input.identityHeader : "",
      rec,
      input.modelLine,
      input.roomMembersBlock,
      input.roomAnnouncementBlock,
      evidenceWrapped || hist,
      input.instructionsBlock,
      ...input.skillSections,
      input.browserHint,
      input.planGuard,
      `[本轮任务]\n${taskBody}`,
    ].filter(Boolean).join("\n\n");
  };

  const trimmed = trimFinalPromptToBudget({
    availablePromptTokens,
    buildPrompt: buildFinalPrompt,
    memPick,
    historyWrapped,
    historyTrimmed,
    inlineRecovery,
    trimReasons,
  });
  const prompt = trimmed.prompt;
  const usedPromptTokens = trimmed.usedPromptTokens;
  memPick = trimmed.memPick;
  historyWrapped = trimmed.historyWrapped;
  historyTrimmed = trimmed.historyTrimmed;
  inlineRecovery = trimmed.inlineRecovery;
  historyTokens = estimateTextTokens(historyWrapped);
  memoriesTokens = estimateTextTokens(memPick.block);
  recoveryTokens = estimateTextTokens(inlineRecovery);
  return {
    ok: true,
    prompt,
    ...(fallbackRecovery ? { recoveryPrompt: fallbackRecovery } : {}),
    selectedMemories: memPick.kept,
    trace: {
      model: input.model,
      contextWindow: input.window.contextWindow,
      windowSource: input.window.source,
      estimated: input.window.estimated,
      outputReserveTokens,
      protocolOverheadTokens,
      reusedSessionTokens: input.reusedSessionTokens,
      availablePromptTokens,
      usedPromptTokens,
      sections: {
        requiredTaskAndConstraints: { tokens: requiredTokens, chars: requiredChars },
        requiredEvidence: { tokens: evidenceTokens, chars: evidenceWrapped.length },
        checkpoint: { tokens: recoveryTokens, chars: inlineRecovery.length },
        memories: { tokens: memoriesTokens, keptCount: memPick.kept.length, droppedCount: memPick.droppedCount },
        normalHistory: { tokens: historyTokens, chars: historyWrapped.length, trimmed: historyTrimmed },
      },
      trimReasons,
    },
  };
}
