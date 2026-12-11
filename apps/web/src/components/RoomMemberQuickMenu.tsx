import { AtSign, BrainCircuit, CheckCircle2, Crown, Settings2, Sparkles, Volume2, VolumeX } from "lucide-react";
import { useEffect, useRef } from "react";
import type { BotInfo, RoomInfo, RoomMemberInfo } from "../shared/types";

export interface QuickMenuAnchor {
  bot: BotInfo;
  member: RoomMemberInfo;
  x: number;
  y: number;
}

export function RoomMemberQuickMenu({
  anchor,
  room,
  onClose,
  onMention,
  onConfigureBot,
  onSetupPersona,
  onToggleMute,
  onOpenMemories,
  onMakeCoordinator,
}: {
  anchor: QuickMenuAnchor | null;
  room: RoomInfo;
  onClose: () => void;
  onMention: (name: string) => void;
  onConfigureBot: (botId: string) => void;
  onSetupPersona: (botId: string) => void;
  onToggleMute: (botId: string, nextMuted: boolean) => void;
  onOpenMemories: (botId: string) => void;
  onMakeCoordinator?: (botId: string) => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!anchor) return;
    const handlePointer = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) onClose();
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("mousedown", handlePointer);
    window.addEventListener("keydown", handleKey);
    return () => {
      window.removeEventListener("mousedown", handlePointer);
      window.removeEventListener("keydown", handleKey);
    };
  }, [anchor, onClose]);

  if (!anchor) return null;
  const { bot, member, x, y } = anchor;
  const isCoord = bot.id === room.coordinatorBotId;
  const isMuted = Boolean(member.muted);
  const left = typeof window !== "undefined" ? Math.min(Math.max(8, x), window.innerWidth - 244) : x;
  const top = typeof window !== "undefined" ? Math.min(Math.max(8, y), window.innerHeight - 280) : y;

  return (
    <div
      ref={menuRef}
      className="member-quick-menu"
      role="menu"
      aria-label={`${bot.name} 快捷菜单`}
      style={{ left: `${left}px`, top: `${top}px` }}
    >
      <div className="member-quick-menu-head">
        <strong>{bot.name}</strong>
        <span className="member-quick-menu-tags">
          {isCoord && <span className="room-coord-tag">统筹</span>}
          {isMuted && <span className="room-muted-tag">已静音</span>}
        </span>
      </div>

      <button type="button" role="menuitem" className="member-quick-menu-item" onClick={() => { onMention(bot.name); onClose(); }}>
        <AtSign size={14} /><span>@提及 {bot.name}</span>
      </button>

      <button type="button" role="menuitem" className="member-quick-menu-item" onClick={() => { onToggleMute(bot.id, !isMuted); onClose(); }}>
        {isMuted ? <Volume2 size={14} /> : <VolumeX size={14} />}
        <span>{isMuted ? "取消静音（恢复智能回应）" : "静音（仅 @ 时回应）"}</span>
      </button>

      <button type="button" role="menuitem" className="member-quick-menu-item" onClick={() => { onOpenMemories(bot.id); onClose(); }}>
        <BrainCircuit size={14} /><span>查看 TA 的记忆</span>
      </button>

      <button type="button" role="menuitem" className="member-quick-menu-item" onClick={() => { onConfigureBot(bot.id); onClose(); }}>
        <Settings2 size={14} /><span>快速配置职责与模型</span>
      </button>

      <button type="button" role="menuitem" className="member-quick-menu-item" onClick={() => { onSetupPersona(bot.id); onClose(); }}>
        <Sparkles size={14} /><span>用 /setup 向导优化人设</span>
      </button>

      {!isCoord && onMakeCoordinator && (
        <button type="button" role="menuitem" className="member-quick-menu-item" onClick={() => { onMakeCoordinator(bot.id); onClose(); }}>
          <Crown size={14} /><span>设为本群统筹</span>
        </button>
      )}
      {isCoord && (
        <div className="member-quick-menu-note">
          <CheckCircle2 size={12} /><span>当前担任本群默认统筹</span>
        </div>
      )}
    </div>
  );
}
