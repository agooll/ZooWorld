import {
  Activity,
  Bot,
  Brain,
  FolderGit2,
  Globe,
  History,
  LayoutGrid,
  MessageSquare,
  Moon,
  Plus,
  Search,
  Settings,
  Sun,
  Users,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { BotInfo, RoomInfo, ThreadInfo } from "../shared/types";

export interface CommandPaletteAction {
  id: string;
  group: "快捷操作" | "群聊房间" | "伙伴" | "最近会话";
  title: string;
  subtitle?: string;
  keywords?: string;
  shortcut?: string;
  icon: ReactNode;
  run: () => void;
}

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  threads: ThreadInfo[];
  rooms: RoomInfo[];
  bots: BotInfo[];
  theme?: "light" | "dark";
  onSelectThread: (threadId: string) => void;
  onStartBotChat: (botId: string) => void;
  onNewChat: () => void;
  onNewRoom: () => void;
  onOpenOverviewHub: () => void;
  onOpenAboutDream: () => void;
  onOpenPinnedApps: () => void;
  onOpenExternalImport: () => void;
  onOpenSettings: () => void;
  onOpenChanges?: () => void;
  onOpenPreview?: () => void;
  onToggleTheme?: () => void;
}

function matchQuery(item: CommandPaletteAction, tokens: string[]): boolean {
  if (tokens.length === 0) return true;
  const hay = `${item.title} ${item.subtitle ?? ""} ${item.keywords ?? ""} ${item.group}`.toLowerCase();
  return tokens.every((tok) => hay.includes(tok));
}

export function CommandPalette({
  open,
  onClose,
  threads,
  rooms,
  bots,
  theme = "light",
  onSelectThread,
  onStartBotChat,
  onNewChat,
  onNewRoom,
  onOpenOverviewHub,
  onOpenAboutDream,
  onOpenPinnedApps,
  onOpenExternalImport,
  onOpenSettings,
  onOpenChanges,
  onOpenPreview,
  onToggleTheme,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIndex(0);
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open]);

  const allItems = useMemo<CommandPaletteAction[]>(() => {
    const actions: CommandPaletteAction[] = [
      {
        id: "act-new-chat",
        group: "快捷操作",
        title: "新建对话",
        subtitle: "与默认伙伴开启新会话",
        keywords: "new chat thread 对话",
        shortcut: "/new",
        icon: <Plus size={14} />,
        run: onNewChat,
      },
      {
        id: "act-new-room",
        group: "快捷操作",
        title: "创建群聊小队",
        subtitle: "拉多位伙伴协作并配置群公告",
        keywords: "team room group 小队 群聊",
        shortcut: "/team",
        icon: <Users size={14} />,
        run: onNewRoom,
      },
      {
        id: "act-hub",
        group: "快捷操作",
        title: "总览中心 & 离开摘要",
        subtitle: "查看活跃任务、24h 用量、一键暂停与离开简报",
        keywords: "overview hub digest always-on 总览 摘要 暂停",
        shortcut: "/hub",
        icon: <Activity size={14} />,
        run: onOpenOverviewHub,
      },
      {
        id: "act-dream",
        group: "快捷操作",
        title: "关于我 & 记忆整理 (Dream)",
        subtitle: "维护统一用户画像，去重/合并/清理长期记忆",
        keywords: "profile about me memory dream 画像 记忆 整理",
        shortcut: "/dream",
        icon: <Brain size={14} />,
        run: onOpenAboutDream,
      },
      {
        id: "act-apps",
        group: "快捷操作",
        title: "我的小应用",
        subtitle: "打开已固定的 HTML / SVG / 图表微应用",
        keywords: "pinned apps micro widget 小应用 预览",
        shortcut: "/apps",
        icon: <LayoutGrid size={14} />,
        run: onOpenPinnedApps,
      },
      {
        id: "act-import",
        group: "快捷操作",
        title: "导入外部历史会话",
        subtitle: "导入 Claude Code / Cursor / ChatGPT 等对话或撤销导入",
        keywords: "import undo external history 导入 撤销",
        icon: <History size={14} />,
        run: onOpenExternalImport,
      },
      {
        id: "act-settings",
        group: "快捷操作",
        title: "打开设置",
        subtitle: "模型、备用兜底、Sentinel 护栏、通道与移动端配对",
        keywords: "settings config 设置 备用 模型 语音 手机",
        icon: <Settings size={14} />,
        run: onOpenSettings,
      },
    ];
    if (onOpenPreview) {
      actions.push({
        id: "act-preview",
        group: "快捷操作",
        title: "打开预览 / 浏览器抽屉",
        subtitle: "查看实时浏览器画布与代码产物",
        keywords: "browser preview artifact 浏览器 预览",
        icon: <Globe size={14} />,
        run: onOpenPreview,
      });
    }
    if (onOpenChanges) {
      actions.push({
        id: "act-changes",
        group: "快捷操作",
        title: "查看工作区代码变更",
        subtitle: "检查 Git diff 与提交历史",
        keywords: "git diff changes 变更",
        icon: <FolderGit2 size={14} />,
        run: onOpenChanges,
      });
    }
    if (onToggleTheme) {
      actions.push({
        id: "act-theme",
        group: "快捷操作",
        title: theme === "dark" ? "切换到浅色主题" : "切换到深色主题",
        keywords: "theme dark light 主题 深色 浅色",
        icon: theme === "dark" ? <Sun size={14} /> : <Moon size={14} />,
        run: onToggleTheme,
      });
    }

    const roomItems: CommandPaletteAction[] = rooms
      .filter((r) => !r.archivedAt)
      .slice(0, 12)
      .map((room) => {
        const activeMembers = room.members.filter((m) => !m.removedAt);
        const memberNames = activeMembers.map((m) => m.name).join("、");
        return {
          id: `room-${room.id}`,
          group: "群聊房间",
          title: room.title,
          subtitle: `${activeMembers.length} 位成员${memberNames ? ` · ${memberNames.slice(0, 32)}` : ""}`,
          keywords: `room group ${memberNames}`,
          icon: <Users size={14} />,
          run: () => onSelectThread(room.threadId),
        };
      });

    const botItems: CommandPaletteAction[] = bots
      .filter((b) => !b.archivedAt)
      .slice(0, 15)
      .map((bot) => ({
        id: `bot-${bot.id}`,
        group: "伙伴",
        title: bot.name,
        ...(bot.roleDescription ? { subtitle: bot.roleDescription.slice(0, 48) } : {}),
        keywords: `bot agent ${bot.id}`,
        icon: <Bot size={14} />,
        run: () => onStartBotChat(bot.id),
      }));

    const threadItems: CommandPaletteAction[] = threads
      .filter((t) => t.kind === "direct")
      .slice(0, 18)
      .map((thread) => {
        const botName = bots.find((b) => b.id === thread.botId)?.name;
        return {
          id: `thread-${thread.id}`,
          group: "最近会话",
          title: thread.title || "未命名对话",
          ...(botName ? { subtitle: botName } : {}),
          keywords: `thread ${thread.cwd ?? ""}`,
          icon: <MessageSquare size={14} />,
          run: () => onSelectThread(thread.id),
        };
      });

    return [...actions, ...roomItems, ...botItems, ...threadItems];
  }, [
    bots,
    onNewChat,
    onNewRoom,
    onOpenAboutDream,
    onOpenChanges,
    onOpenExternalImport,
    onOpenOverviewHub,
    onOpenPinnedApps,
    onOpenPreview,
    onOpenSettings,
    onSelectThread,
    onStartBotChat,
    onToggleTheme,
    rooms,
    theme,
    threads,
  ]);

  const filtered = useMemo(() => {
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return allItems.filter((item) => matchQuery(item, tokens)).slice(0, 32);
  }, [allItems, query]);

  useEffect(() => {
    setActiveIndex((cur) => (filtered.length === 0 ? 0 : Math.min(cur, filtered.length - 1)));
  }, [filtered.length]);

  if (!open) return null;

  const execute = (item: CommandPaletteAction | undefined) => {
    if (!item) return;
    onClose();
    item.run();
  };

  let lastGroup = "";

  return (
    <div
      className="cmd-palette-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="cmd-palette-modal"
        role="dialog"
        aria-modal="true"
        aria-label="全局快捷命令面板"
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          } else if (e.key === "ArrowDown") {
            e.preventDefault();
            setActiveIndex((cur) => (filtered.length ? (cur + 1) % filtered.length : 0));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActiveIndex((cur) => (filtered.length ? (cur - 1 + filtered.length) % filtered.length : 0));
          } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            execute(filtered[activeIndex]);
          }
        }}
      >
        <div className="cmd-palette-search">
          <Search size={16} />
          <input
            ref={inputRef}
            type="text"
            value={query}
            placeholder="搜索会话、群聊、伙伴或输入快捷操作…"
            aria-label="搜索命令或会话"
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
          />
          <button type="button" className="icon-button" aria-label="关闭命令面板" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <div className="cmd-palette-list" role="listbox">
          {filtered.length === 0 ? (
            <div className="cmd-palette-empty">未找到匹配的会话或操作</div>
          ) : (
            filtered.map((item, idx) => {
              const showGroup = item.group !== lastGroup;
              lastGroup = item.group;
              return (
                <div key={item.id}>
                  {showGroup && <div className="cmd-palette-group">{item.group}</div>}
                  <button
                    type="button"
                    role="option"
                    aria-selected={idx === activeIndex}
                    className={`cmd-palette-item ${idx === activeIndex ? "is-active" : ""}`}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => execute(item)}
                  >
                    <span className="cmd-palette-item-icon">{item.icon}</span>
                    <span className="cmd-palette-item-text">
                      <strong>{item.title}</strong>
                      {item.subtitle && <small>{item.subtitle}</small>}
                    </span>
                    {item.shortcut && <kbd className="cmd-palette-kbd">{item.shortcut}</kbd>}
                  </button>
                </div>
              );
            })
          )}
        </div>
        <div className="cmd-palette-foot">
          <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
          <span><kbd>Enter</kbd> 执行</span>
          <span><kbd>Esc</kbd> 关闭</span>
        </div>
      </div>
    </div>
  );
}
