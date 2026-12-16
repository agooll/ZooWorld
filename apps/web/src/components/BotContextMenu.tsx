import { MessageSquare, MessageSquarePlus, Pencil, Pin, PinOff, ShieldCheck, Sparkles, Trash2 } from "lucide-react";
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import type { BotInfo } from "../shared/types";
import { BotFace } from "./BotFace";
import { botProtected, splitBotRoleDisplay } from "./uiLayout";

export interface BotContextMenuAnchor {
  bot: BotInfo;
  x: number;
  y: number;
}

/**
 * 机器人右键快捷菜单（参考 OpenMausBot 侧栏右键交互）：
 * 悬停/右击任意机器人弹出操作框，支持新建对话、打开对话、编辑资料、人设向导与删除确认。
 */
export function BotContextMenu({
  anchor,
  onClose,
  onNewThread,
  onOpenThreads,
  pinnedOnRail,
  onToggleRailPin,
  onEditBot,
  onSetupBot,
  onDeleteBot,
}: {
  anchor: BotContextMenuAnchor | null;
  onClose: () => void;
  onNewThread?: (bot: BotInfo) => void;
  onOpenThreads?: (bot: BotInfo) => void;
  pinnedOnRail?: boolean;
  onToggleRailPin?: (bot: BotInfo) => void;
  onEditBot: (bot: BotInfo) => void;
  onSetupBot?: (bot: BotInfo) => void;
  onDeleteBot: (bot: BotInfo) => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!anchor) return;
    const handlePointer = (event: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) onClose();
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    const handleDismiss = () => onClose();
    window.addEventListener("pointerdown", handlePointer, true);
    window.addEventListener("keydown", handleKey);
    window.addEventListener("blur", handleDismiss);
    window.addEventListener("resize", handleDismiss);
    return () => {
      window.removeEventListener("pointerdown", handlePointer, true);
      window.removeEventListener("keydown", handleKey);
      window.removeEventListener("blur", handleDismiss);
      window.removeEventListener("resize", handleDismiss);
    };
  }, [anchor, onClose]);

  if (!anchor || typeof document === "undefined") return null;

  const { bot, x, y } = anchor;
  const protectedBot = botProtected(bot);
  const { roleTitle, roleDetail } = splitBotRoleDisplay(bot);
  const menuWidth = 236;
  const menuHeight = 268;
  const left = typeof window !== "undefined" ? Math.min(Math.max(8, x), window.innerWidth - menuWidth - 8) : x;
  const top = typeof window !== "undefined" ? Math.min(Math.max(8, y), window.innerHeight - menuHeight - 8) : y;

  return createPortal(
    <div
      ref={menuRef}
      className="bot-context-menu"
      role="menu"
      aria-label={`${bot.name} 操作菜单`}
      style={{ left: `${left}px`, top: `${top}px` }}
      onContextMenu={(event) => event.preventDefault()}
    >
      <div className="bot-context-menu-head">
        <span className="bot-context-menu-avatar" aria-hidden="true">
          <BotFace avatar={bot.avatar} seed={bot.id} mood="rest" />
        </span>
        <div className="bot-context-menu-meta">
          <div className="bot-context-menu-title">
            <strong>{bot.name}</strong>
            {roleTitle && <span className="bot-context-role-badge">{roleTitle}</span>}
            {protectedBot && (
              <span className="bot-context-system-badge" title="默认系统机器人">
                <ShieldCheck size={11} /> 默认
              </span>
            )}
          </div>
          {roleDetail && <small>{roleDetail}</small>}
        </div>
      </div>

      {onNewThread && (
        <button
          type="button"
          role="menuitem"
          className="bot-context-menu-item"
          onClick={() => {
            onClose();
            onNewThread(bot);
          }}
        >
          <MessageSquarePlus size={14} />
          <span>新建对话</span>
        </button>
      )}

      {onOpenThreads && (
        <button
          type="button"
          role="menuitem"
          className="bot-context-menu-item"
          onClick={() => {
            onClose();
            onOpenThreads(bot);
          }}
        >
          <MessageSquare size={14} />
          <span>打开对话列表</span>
        </button>
      )}

      {onToggleRailPin && !bot.archivedAt && (
        <button
          type="button"
          role="menuitem"
          className="bot-context-menu-item"
          disabled={Boolean(bot.system)}
          title={bot.system ? "默认主控始终固定在左侧栏" : pinnedOnRail ? "移出左侧栏（群聊与搜索中仍可用）" : "固定到左侧栏常驻区"}
          onClick={() => {
            if (bot.system) return;
            onClose();
            onToggleRailPin(bot);
          }}
        >
          {pinnedOnRail ? <PinOff size={14} /> : <Pin size={14} />}
          <span>{bot.system ? "默认主控固定在侧栏" : pinnedOnRail ? "从左侧栏移出" : "固定到左侧栏"}</span>
        </button>
      )}

      <button
        type="button"
        role="menuitem"
        className="bot-context-menu-item"
        onClick={() => {
          onClose();
          onEditBot(bot);
        }}
      >
        <Pencil size={14} />
        <span>编辑资料与配置</span>
      </button>

      {onSetupBot && (
        <button
          type="button"
          role="menuitem"
          className="bot-context-menu-item"
          onClick={() => {
            onClose();
            onSetupBot(bot);
          }}
        >
          <Sparkles size={14} />
          <span>用 /setup 优化人设</span>
        </button>
      )}

      <div className="bot-context-menu-divider" role="separator" />

      <button
        type="button"
        role="menuitem"
        className="bot-context-menu-item is-danger"
        disabled={protectedBot}
        title={protectedBot ? "默认系统机器人不可删除" : `删除机器人「${bot.name}」`}
        onClick={() => {
          if (protectedBot) return;
          onClose();
          onDeleteBot(bot);
        }}
      >
        <Trash2 size={14} />
        <span>{protectedBot ? "默认机器人不可删除" : "删除机器人…"}</span>
      </button>
    </div>,
    document.body,
  );
}
