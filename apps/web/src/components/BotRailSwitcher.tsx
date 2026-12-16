import { Bot, Pin, PinOff, Search, Settings2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { BotInfo, ThreadInfo } from "../shared/types";
import { BotFace } from "./BotFace";
import { botRailStatus, recentActiveDirectThreadForBot, splitBotRoleDisplay } from "./uiLayout";

export function BotRailSwitcher({
  open,
  anchorRect,
  activeBots,
  overflowBots,
  pinnedSet,
  activeBotId,
  threads,
  engineModels,
  onPickBot,
  onTogglePin,
  onManageBots,
  onClose,
}: {
  open: boolean;
  anchorRect: DOMRect | null;
  activeBots: BotInfo[];
  overflowBots: BotInfo[];
  pinnedSet: Set<string>;
  activeBotId?: string;
  threads: ThreadInfo[];
  engineModels?: Array<{ id: string; executable?: boolean }>;
  onPickBot: (bot: BotInfo, threadId?: string) => void;
  onTogglePin?: (botId: string) => void;
  onManageBots: () => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const panelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    requestAnimationFrame(() => inputRef.current?.focus());
    const onPointerDown = (event: PointerEvent) => {
      if (panelRef.current && !panelRef.current.contains(event.target as Node)) onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onClose]);

  const trimmed = query.trim().toLowerCase();
  const filteredBots = useMemo(() => {
    if (!trimmed) return activeBots;
    return activeBots.filter((bot) => {
      const text = `${bot.name} ${bot.roleDescription ?? ""} ${bot.model ?? ""}`.toLowerCase();
      return text.includes(trimmed);
    });
  }, [activeBots, trimmed]);

  const pinnedBots = useMemo(
    () => activeBots.filter((bot) => pinnedSet.has(bot.id)),
    [activeBots, pinnedSet],
  );

  if (!open || typeof document === "undefined") return null;

  const panelWidth = 312;
  const left = anchorRect ? Math.min(anchorRect.right + 10, Math.max(8, window.innerWidth - panelWidth - 12)) : 66;
  const bottom = anchorRect ? Math.max(12, window.innerHeight - anchorRect.bottom) : 14;

  const renderRow = (bot: BotInfo) => {
    const latest = recentActiveDirectThreadForBot(threads, bot.id);
    const status = botRailStatus(bot, engineModels);
    const isPinned = pinnedSet.has(bot.id);
    const isActive = bot.id === activeBotId;
    const { roleTitle, roleDetail } = splitBotRoleDisplay(bot);
    return (
      <div key={bot.id} className={`bot-switcher-row ${isActive ? "is-active" : ""}`}>
        <button
          type="button"
          className="bot-switcher-pick"
          onClick={() => {
            onPickBot(bot, latest?.id);
            onClose();
          }}
        >
          <span className="bot-switcher-avatar" aria-hidden="true">
            <BotFace avatar={bot.avatar} seed={bot.id} mood={latest?.activeTurnId ? "thinking" : "rest"} />
            {status !== "unknown" && <span className={`bot-switcher-dot ${status === "ready" ? "is-ready" : "is-unready"}`} />}
          </span>
          <span className="bot-switcher-copy">
            <span className="bot-switcher-name">
              <strong>{bot.name}</strong>
              {roleTitle && <span className="bot-switcher-role">{roleTitle}</span>}
              {latest?.activeTurnId && <span className="bot-switcher-live">运行中</span>}
            </span>
            <small>{roleDetail || bot.roleDescription || "专属伙伴"}</small>
          </span>
        </button>
        {onTogglePin && (
          <button
            type="button"
            className={`bot-switcher-pin ${isPinned ? "is-pinned" : ""}`}
            disabled={Boolean(bot.system)}
            aria-label={bot.system ? "默认主控始终固定在侧栏" : isPinned ? `将 ${bot.name} 从左侧栏移出` : `将 ${bot.name} 固定到左侧栏`}
            title={bot.system ? "默认主控始终固定在侧栏" : isPinned ? "从左侧栏移出（群聊与搜索仍可用）" : "固定到左侧栏"}
            onClick={(event) => {
              event.stopPropagation();
              onTogglePin(bot.id);
            }}
          >
            {isPinned ? <Pin size={13} /> : <PinOff size={13} />}
          </button>
        )}
      </div>
    );
  };

  return createPortal(
    <div
      ref={panelRef}
      className="bot-rail-switcher"
      role="dialog"
      aria-label="全部伙伴快捷切换"
      style={{ left: `${left}px`, bottom: `${bottom}px` }}
    >
      <div className="bot-switcher-head">
        <span className="bot-switcher-title">
          <Bot size={14} />
          <span>全部伙伴 ({activeBots.length})</span>
        </span>
        <button type="button" className="icon-button bot-switcher-close" aria-label="关闭伙伴切换器" onClick={onClose}>
          <X size={14} />
        </button>
      </div>

      <label className="bot-switcher-search">
        <Search size={13} />
        <input
          ref={inputRef}
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="搜索名字、职责或模型…"
          aria-label="搜索机器人"
        />
        {query && (
          <button type="button" aria-label="清除搜索" onClick={() => setQuery("")}>
            <X size={12} />
          </button>
        )}
      </label>

      <div className="bot-switcher-list" role="list">
        {trimmed ? (
          filteredBots.length > 0 ? (
            filteredBots.map(renderRow)
          ) : (
            <div className="bot-switcher-empty">未找到匹配「{query}」的伙伴</div>
          )
        ) : (
          <>
            {overflowBots.length > 0 && (
              <div className="bot-switcher-group">
                <div className="bot-switcher-section-label">更多伙伴 ({overflowBots.length})</div>
                {overflowBots.map(renderRow)}
              </div>
            )}
            <div className="bot-switcher-group">
              <div className="bot-switcher-section-label">已固定在左侧栏 ({pinnedBots.length})</div>
              {pinnedBots.map(renderRow)}
            </div>
          </>
        )}
      </div>

      <div className="bot-switcher-foot">
        <button
          type="button"
          className="bot-switcher-manage"
          onClick={() => {
            onClose();
            onManageBots();
          }}
        >
          <Settings2 size={13} />
          <span>打开完整机器人管理面板</span>
        </button>
      </div>
    </div>,
    document.body,
  );
}
