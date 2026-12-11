import type { ExecutionLimits, UsageInfo } from "../../../packages/protocol/src/index.ts";
import { asNumber, asString, type Row } from "./do-utils.ts";

export const BOOST_NO_PROGRESS_STRIKES = 3;
export const BOOST_SAME_ERROR_STRIKES = 3;
export const BOOST_PING_PONG_LIMIT = 4;

export interface BoostGuardState {
  consecutiveNoProgress: number;
  lastTextSample: string;
  lastErrorSig: string;
  consecutiveSameError: number;
  speakerHistory: string[];
  totalAutoHops: number;
  totalToolCalls: number;
  totalModelRequests: number;
  totalTokens: number;
  totalCostUsd: number;
  startedAt: number;
  lastUpdatedAt: number;
  pausedReason?: string;
}

export function emptyBoostGuardState(now = Date.now()): BoostGuardState {
  return {
    consecutiveNoProgress: 0,
    lastTextSample: "",
    lastErrorSig: "",
    consecutiveSameError: 0,
    speakerHistory: [],
    totalAutoHops: 0,
    totalToolCalls: 0,
    totalModelRequests: 0,
    totalTokens: 0,
    totalCostUsd: 0,
    startedAt: now,
    lastUpdatedAt: now,
  };
}

export function parseBoostGuardState(raw: unknown): BoostGuardState {
  if (typeof raw !== "string" || !raw.trim()) return emptyBoostGuardState();
  try {
    const p = JSON.parse(raw) as Partial<BoostGuardState>;
    return {
      consecutiveNoProgress: typeof p.consecutiveNoProgress === "number" ? p.consecutiveNoProgress : 0,
      lastTextSample: typeof p.lastTextSample === "string" ? p.lastTextSample : "",
      lastErrorSig: typeof p.lastErrorSig === "string" ? p.lastErrorSig : "",
      consecutiveSameError: typeof p.consecutiveSameError === "number" ? p.consecutiveSameError : 0,
      speakerHistory: Array.isArray(p.speakerHistory) ? p.speakerHistory.filter((x): x is string => typeof x === "string").slice(-10) : [],
      totalAutoHops: typeof p.totalAutoHops === "number" ? p.totalAutoHops : 0,
      totalToolCalls: typeof p.totalToolCalls === "number" ? p.totalToolCalls : 0,
      totalModelRequests: typeof p.totalModelRequests === "number" ? p.totalModelRequests : 0,
      totalTokens: typeof p.totalTokens === "number" ? p.totalTokens : 0,
      totalCostUsd: typeof p.totalCostUsd === "number" ? p.totalCostUsd : 0,
      startedAt: typeof p.startedAt === "number" ? p.startedAt : Date.now(),
      lastUpdatedAt: typeof p.lastUpdatedAt === "number" ? p.lastUpdatedAt : (typeof p.startedAt === "number" ? p.startedAt : Date.now()),
      ...(typeof p.pausedReason === "string" && p.pausedReason ? { pausedReason: p.pausedReason } : {}),
    };
  } catch {
    return emptyBoostGuardState();
  }
}

function bigrams(text: string): Set<string> {
  const norm = text.toLowerCase().replace(/[\s\p{P}]+/gu, "").slice(0, 600);
  const out = new Set<string>();
  for (let i = 0; i < norm.length - 1; i += 1) out.add(norm.slice(i, i + 2));
  if (norm.length === 1) out.add(norm);
  return out;
}

export function textJaccardSimilarity(a: string, b: string): number {
  const sa = bigrams(a);
  const sb = bigrams(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let overlap = 0;
  for (const t of sa) if (sb.has(t)) overlap += 1;
  return overlap / (sa.size + sb.size - overlap);
}

function hasPingPongNoProgress(history: string[], noProgressCount: number): boolean {
  if (noProgressCount < BOOST_PING_PONG_LIMIT || history.length < BOOST_PING_PONG_LIMIT) return false;
  const tail = history.slice(-BOOST_PING_PONG_LIMIT);
  const distinct = new Set(tail);
  if (distinct.size !== 2) return false;
  for (let i = 1; i < tail.length; i += 1) {
    if (tail[i] === tail[i - 1]) return false;
  }
  return true;
}

export function evaluateExecutionLimits(
  limits: ExecutionLimits | undefined,
  guard: BoostGuardState,
  boostMode: boolean,
  now = Date.now(),
): { ok: true } | { ok: false; code: string; reason: string } {
  if (!limits) return { ok: true };
  if (typeof limits.tokens === "number" && limits.tokens > 0 && guard.totalTokens >= limits.tokens) {
    return {
      ok: false,
      code: "TOKEN_BUDGET_REACHED",
      reason: `已达到设置的 Token 上限（${guard.totalTokens.toLocaleString()} / ${limits.tokens.toLocaleString()}），已暂停等待确认或追加预算`,
    };
  }
  if (typeof limits.costUsd === "number" && limits.costUsd > 0 && guard.totalCostUsd >= limits.costUsd) {
    return {
      ok: false,
      code: "COST_BUDGET_REACHED",
      reason: `已达到设置的费用上限（$${guard.totalCostUsd.toFixed(3)} / $${limits.costUsd.toFixed(2)}），已暂停等待确认或追加预算`,
    };
  }
  if (boostMode) return { ok: true };
  if (guard.totalToolCalls >= limits.toolCalls) {
    return { ok: false, code: "TOOL_CALL_LIMIT_REACHED", reason: `工具调用已达运行上限（${guard.totalToolCalls}/${limits.toolCalls}）` };
  }
  if (guard.totalModelRequests >= limits.modelRequests) {
    return { ok: false, code: "MODEL_REQUEST_LIMIT_REACHED", reason: `模型轮次已达运行上限（${guard.totalModelRequests}/${limits.modelRequests}）` };
  }
  const idleMs = now - guard.lastUpdatedAt;
  if (guard.totalModelRequests > 0 && idleMs <= 30 * 60_000) {
    const elapsedMinutes = Math.floor((now - guard.startedAt) / 60_000);
    if (elapsedMinutes >= limits.activeMinutes) {
      return { ok: false, code: "ACTIVE_MINUTES_LIMIT_REACHED", reason: `连续运行时间已达上限（${elapsedMinutes}/${limits.activeMinutes} 分钟）` };
    }
  }
  return { ok: true };
}

export function advanceBoostGuard(
  prev: BoostGuardState,
  input: {
    botId?: string;
    status: "completed" | "failed" | "cancelled";
    toolEvents: number;
    text: string;
    error?: string;
    usage?: UsageInfo;
    limits?: ExecutionLimits;
    boostMode: boolean;
    isAutoHop?: boolean;
  },
  now = Date.now(),
): { next: BoostGuardState; trippedReason?: string } {
  const tokensDelta = (input.usage?.totalTokens ?? 0) || ((input.usage?.inputTokens ?? 0) + (input.usage?.outputTokens ?? 0));
  const costDelta = input.usage?.costUsd ?? 0;
  const next: BoostGuardState = {
    ...prev,
    totalAutoHops: prev.totalAutoHops + (input.isAutoHop ? 1 : 0),
    totalToolCalls: prev.totalToolCalls + Math.max(0, input.toolEvents),
    totalModelRequests: prev.totalModelRequests + 1,
    totalTokens: prev.totalTokens + Math.max(0, tokensDelta),
    totalCostUsd: prev.totalCostUsd + Math.max(0, costDelta),
    lastUpdatedAt: now,
    speakerHistory: input.botId ? [...prev.speakerHistory, input.botId].slice(-10) : prev.speakerHistory,
  };

  if (input.status === "failed") {
    const sig = (input.error ?? "failed").trim().slice(0, 120).toLowerCase();
    next.consecutiveSameError = sig && sig === prev.lastErrorSig ? prev.consecutiveSameError + 1 : 1;
    next.lastErrorSig = sig;
    if (next.consecutiveSameError >= BOOST_SAME_ERROR_STRIKES) {
      next.pausedReason = `连续 ${next.consecutiveSameError} 次出现相同错误（${sig}），已自动暂停`;
      return { next, trippedReason: next.pausedReason };
    }
  } else {
    next.consecutiveSameError = 0;
    next.lastErrorSig = "";
  }

  const madeToolProgress = input.status === "completed" && input.toolEvents > 0;
  const sample = input.text.trim().slice(0, 600);
  const repetitiveText = Boolean(prev.lastTextSample && sample && textJaccardSimilarity(prev.lastTextSample, sample) >= 0.75);
  if (madeToolProgress || (input.status === "completed" && !repetitiveText && !input.isAutoHop)) {
    next.consecutiveNoProgress = 0;
  } else if (input.status === "completed" && input.toolEvents === 0) {
    next.consecutiveNoProgress = prev.consecutiveNoProgress + (repetitiveText || input.isAutoHop ? 1 : 0);
  }
  if (sample) next.lastTextSample = sample;

  if (hasPingPongNoProgress(next.speakerHistory, next.consecutiveNoProgress)) {
    next.pausedReason = `检测到成员间连续 ${BOOST_PING_PONG_LIMIT} 轮往返但无新增工具推进，已自动熔断等待你拍板`;
    return { next, trippedReason: next.pausedReason };
  }
  if (next.consecutiveNoProgress >= BOOST_NO_PROGRESS_STRIKES) {
    next.pausedReason = `连续 ${next.consecutiveNoProgress} 轮无新增工具进展且内容高度重复，已自动熔断`;
    return { next, trippedReason: next.pausedReason };
  }

  const limitCheck = evaluateExecutionLimits(input.limits, next, input.boostMode, now);
  if (!limitCheck.ok) {
    next.pausedReason = limitCheck.reason;
    return { next, trippedReason: limitCheck.reason };
  }
  delete next.pausedReason;
  return { next };
}

export function resetThreadBoostGuard(sql: SqlStorage, threadId: string): void {
  sql.exec("UPDATE threads SET boost_guard_json = ? WHERE id = ?", JSON.stringify(emptyBoostGuardState()), threadId);
}

export function resetRoomBoostGuard(sql: SqlStorage, roomId: string): void {
  sql.exec("UPDATE rooms SET boost_guard_json = ? WHERE id = ?", JSON.stringify(emptyBoostGuardState()), roomId);
}

export function readRoomBoostGuard(one: (q: string, ...b: unknown[]) => Row | undefined, roomId: string): BoostGuardState {
  const row = one("SELECT boost_guard_json FROM rooms WHERE id = ?", roomId);
  const parsed = parseBoostGuardState(row?.boost_guard_json);
  if (!parsed.pausedReason && parsed.totalModelRequests > 0 && Date.now() - parsed.lastUpdatedAt > 30 * 60_000) {
    return emptyBoostGuardState();
  }
  return parsed;
}

export function readThreadBoostGuard(one: (q: string, ...b: unknown[]) => Row | undefined, threadId: string): BoostGuardState {
  const row = one("SELECT boost_guard_json FROM threads WHERE id = ?", threadId);
  const parsed = parseBoostGuardState(row?.boost_guard_json);
  if (!parsed.pausedReason && parsed.totalModelRequests > 0 && Date.now() - parsed.lastUpdatedAt > 30 * 60_000) {
    return emptyBoostGuardState();
  }
  return parsed;
}
