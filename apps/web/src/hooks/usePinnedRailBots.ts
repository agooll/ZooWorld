import { useCallback, useEffect, useState } from "react";
import type { BotInfo, ThreadInfo } from "../shared/types";
import { recentActiveDirectThreadForBot } from "../components/uiLayout";

const STORAGE_KEY = "aster.rail-pinned-bot-ids";
export const DEFAULT_RAIL_VISIBLE_LIMIT = 7;

export interface RailBotSelection {
  activeBots: BotInfo[];
  visibleBots: BotInfo[];
  overflowBots: BotInfo[];
  pinnedSet: Set<string>;
  transientIds: Set<string>;
}

/**
 * 计算左侧竖栏展示哪些机器人：
 * - 系统默认机器人始终固定在最前；
 * - 未自定义且活跃数超出上限时，自动保留系统 + 当前选中/运行中 + 最近聊过的伙伴，其余收入 +N 浮层；
 * - 已自定义固定集合时，仅展示固定伙伴 + 当前选中/运行中的临时伙伴，避免竖栏无限拉长。
 */
export function selectRailBots({
  bots,
  threads,
  activeThreadId,
  focusedBotId,
  preferredBotId,
  pinnedIds,
  maxDefaultVisible = DEFAULT_RAIL_VISIBLE_LIMIT,
}: {
  bots: BotInfo[];
  threads: ThreadInfo[];
  activeThreadId: string | null;
  focusedBotId?: string;
  preferredBotId?: string;
  pinnedIds: string[] | null;
  maxDefaultVisible?: number;
}): RailBotSelection {
  const activeBots = bots.filter((bot) => !bot.archivedAt);
  const activeThread = threads.find((thread) => thread.id === activeThreadId);
  const currentBotId = focusedBotId || (activeThread?.kind === "direct" ? activeThread.botId : undefined) || preferredBotId || undefined;

  const latestByBot = new Map<string, ThreadInfo | undefined>();
  const runningBotIds = new Set<string>();
  for (const bot of activeBots) {
    const latest = recentActiveDirectThreadForBot(threads, bot.id);
    latestByBot.set(bot.id, latest);
    if (latest?.activeTurnId) runningBotIds.add(bot.id);
  }

  const pinnedSet = new Set<string>();
  const transientIds = new Set<string>();

  if (pinnedIds !== null) {
    const explicit = new Set(pinnedIds);
    for (const bot of activeBots) {
      if (bot.system || explicit.has(bot.id)) pinnedSet.add(bot.id);
    }
    const visibleBots: BotInfo[] = [];
    const overflowBots: BotInfo[] = [];
    for (const bot of activeBots) {
      if (pinnedSet.has(bot.id)) {
        visibleBots.push(bot);
      } else if (bot.id === currentBotId || runningBotIds.has(bot.id)) {
        transientIds.add(bot.id);
        visibleBots.push(bot);
      } else {
        overflowBots.push(bot);
      }
    }
    return { activeBots, visibleBots, overflowBots, pinnedSet, transientIds };
  }

  // 未自定义：总数未超限时全部展示；超限时自动挑选常用前 N 个。
  if (activeBots.length <= maxDefaultVisible) {
    for (const bot of activeBots) pinnedSet.add(bot.id);
    return { activeBots, visibleBots: activeBots, overflowBots: [], pinnedSet, transientIds };
  }

  const ranked = [...activeBots].sort((a, b) => {
    const aSys = a.system ? 1 : 0;
    const bSys = b.system ? 1 : 0;
    if (aSys !== bSys) return bSys - aSys;
    const aLive = (a.id === currentBotId || runningBotIds.has(a.id)) ? 1 : 0;
    const bLive = (b.id === currentBotId || runningBotIds.has(b.id)) ? 1 : 0;
    if (aLive !== bLive) return bLive - aLive;
    const aTs = latestByBot.get(a.id)?.updatedAt ?? 0;
    const bTs = latestByBot.get(b.id)?.updatedAt ?? 0;
    if (aTs !== bTs) return bTs - aTs;
    return 0;
  });

  for (const bot of ranked.slice(0, maxDefaultVisible)) {
    pinnedSet.add(bot.id);
  }

  const visibleBots: BotInfo[] = [];
  const overflowBots: BotInfo[] = [];
  for (const bot of activeBots) {
    if (pinnedSet.has(bot.id)) {
      visibleBots.push(bot);
    } else if (bot.id === currentBotId || runningBotIds.has(bot.id)) {
      transientIds.add(bot.id);
      visibleBots.push(bot);
    } else {
      overflowBots.push(bot);
    }
  }
  return { activeBots, visibleBots, overflowBots, pinnedSet, transientIds };
}

function readStoredPinnedIds(): string[] | null {
  try {
    if (typeof window === "undefined") return null;
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
  } catch {
    return null;
  }
}

export function usePinnedRailBots({
  bots,
  threads,
  activeThreadId,
  focusedBotId,
  preferredBotId,
}: {
  bots: BotInfo[];
  threads: ThreadInfo[];
  activeThreadId: string | null;
  focusedBotId?: string;
  preferredBotId?: string;
}) {
  const [pinnedIds, setPinnedIds] = useState<string[] | null>(readStoredPinnedIds);

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      if (pinnedIds === null) window.localStorage.removeItem(STORAGE_KEY);
      else window.localStorage.setItem(STORAGE_KEY, JSON.stringify(pinnedIds));
    } catch {
      // Storage unavailable; keep in-memory state.
    }
  }, [pinnedIds]);

  const togglePin = useCallback((botId: string) => {
    const target = bots.find((item) => item.id === botId);
    if (!target || target.system) return;
    setPinnedIds((current) => {
      const base = current !== null
        ? new Set(current)
        : selectRailBots({ bots, threads, activeThreadId, focusedBotId, preferredBotId, pinnedIds: null }).pinnedSet;
      const next = new Set(base);
      if (next.has(botId)) next.delete(botId);
      else next.add(botId);
      // 过滤掉已不存在的旧 ID
      const validIds = new Set(bots.map((item) => item.id));
      return [...next].filter((id) => validIds.has(id));
    });
  }, [bots, threads, activeThreadId, focusedBotId, preferredBotId]);

  const resetPins = useCallback(() => {
    setPinnedIds(null);
  }, []);

  return { pinnedIds, togglePin, resetPins };
}
