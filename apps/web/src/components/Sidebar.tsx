import { countRender } from "../shared/performance";
import {
  Activity,
  AlertTriangle,
  Archive,
  ArchiveRestore,
  BrainCircuit,
  Bot,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Download,
  Folder,
  Gauge,
  History,
  Home,
  Inbox,
  LayoutGrid,
  LoaderCircle,
  MessageSquare,
  PanelLeftClose,
  Plus,
  Route,
  Search,
  Settings,
  ShieldAlert,
  Sparkles,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { api } from "../shared/api";
import { useOverlayLayer } from "../hooks/useOverlayLayer";
import { usePwaInstall } from "../hooks/usePwaInstall";
import type { BotInfo, DaemonStatus, RoomInfo, ThreadInfo, ThreadSearchHit } from "../shared/types";
import { AsterMark } from "./AsterMark";
import { BotFace } from "./BotFace";
import type { SidebarAttentionItem } from "./chat/chatStatus";
import { DesktopControls } from "./DesktopControls";
import { RoomAvatarCollage } from "./RoomAvatarCollage";
import { SelectMenu } from "./SelectMenu";
import { filterRoomsForBot, filterThreadsForBot, splitBotRoleDisplay } from "./uiLayout";

interface SidebarProps {
  botName: string;
  bots: BotInfo[];
  rooms: RoomInfo[];
  threads: ThreadInfo[];
  activeThreadId: string | null;
  daemon: DaemonStatus;
  desktop?: DesktopInfo | null;
  open: boolean;
  creating: boolean;
  /** 与机器人竖栏共享的“下一次新建”偏好；空字符串表示默认机器人。 */
  preferredBotId: string;
  /** 从左侧竖栏进入特定 bot 对话空间时的筛选 ID；为空表示显示全部工作空间。 */
  scopedBotId?: string;
  onClearScope?: () => void;
  /** 侧栏底部工具按钮的注意力徽标：进行中的目标数量。 */
  attentionGoals: number;
  /** 侧栏顶部「待关注」聚合事项。 */
  attentionItems?: SidebarAttentionItem[];
  /** 全局收件箱待办数量。 */
  inboxCount: number;
  onClose: () => void;
  onPreferredBot: (botId: string) => void;
  onNew: (botId?: string) => void;
  onSelect: (threadId: string) => void;
  onNewRoom: () => void;
  onOpenInbox: () => void;
  onRoutines: () => void;
  onGoals: () => void;
  onMemories: () => void;
  onBots: () => void;
  onArchiveThread: (thread: ThreadInfo, archived: boolean) => void;
  onDeleteThread: (thread: ThreadInfo) => void;
  onSettings: () => void;
  onImportExternalSessions?: () => void;
  onOpenOverviewHub?: () => void;
  onOpenAboutDream?: () => void;
  onOpenPinnedApps?: () => void;
  onOpenCommandPalette?: () => void;
  pinnedAppsCount?: number;
}

function useThreadSearch(searchQuery: string, showArchived: boolean) {
  const [searchHits, setSearchHits] = useState<ThreadSearchHit[]>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      setSearchHits([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(() => {
      void api.searchThreads(trimmed, showArchived)
        .then((res) => { if (!cancelled) setSearchHits(res.hits); })
        .catch(() => { if (!cancelled) setSearchHits([]); })
        .finally(() => { if (!cancelled) setSearching(false); });
    }, 200);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [searchQuery, showArchived]);

  return { searchHits, searching };
}

function useSidebarResponsive(
  open: boolean,
  onClose: () => void,
  sidebarRef: RefObject<HTMLElement | null>,
  scrimRef: RefObject<HTMLButtonElement | null>,
  closeRef: RefObject<HTMLButtonElement | null>,
) {
  const [narrow, setNarrow] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia("(max-width: 900px)").matches : false,
  );

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia("(max-width: 900px)");
    const update = () => setNarrow(mql.matches);
    update();
    mql.addEventListener("change", update);
    return () => mql.removeEventListener("change", update);
  }, []);

  const hiddenOnNarrow = narrow && !open;
  useLayoutEffect(() => {
    if (sidebarRef.current) sidebarRef.current.inert = hiddenOnNarrow;
    if (scrimRef.current) scrimRef.current.inert = !(narrow && open);
  }, [hiddenOnNarrow, narrow, open, sidebarRef, scrimRef]);

  useOverlayLayer({
    active: narrow && open,
    priority: 20,
    containerRef: sidebarRef,
    initialFocusRef: closeRef,
    trapFocus: true,
    restoreFocus: true,
    fallbackRestoreSelectors: [".bot-rail-tool", "#aster-sidebar .new-thread-button", ".mobile-menu-button"],
    onEscape: onClose,
  });

  useEffect(() => {
    if (!narrow && open) onClose();
  }, [narrow, open, onClose]);

  return { narrow, hiddenOnNarrow };
}

function SidebarRoomsSection({
  rooms,
  bots,
  activeThreadId,
  activeRoom,
  sectionLabel = "群聊房间",
  onSelect,
  onNewRoom,
  onClose,
}: {
  rooms: RoomInfo[];
  bots: BotInfo[];
  activeThreadId: string | null;
  activeRoom?: RoomInfo;
  sectionLabel?: string;
  onSelect: (threadId: string) => void;
  onNewRoom: () => void;
  onClose: () => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  return (
    <section className="sidebar-section-block">
      <div className="thread-section-head">
        <button
          type="button"
          className="section-collapse-toggle"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((v) => !v)}
          title={collapsed ? "展开群聊列表" : "收起群聊列表"}
        >
          {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
          <span className="thread-section-label">{sectionLabel}</span>
          <span className="section-count-tag">{rooms.length}</span>
        </button>
        <button
          type="button"
          className="section-add-button"
          onClick={onNewRoom}
          aria-label="开小组"
          title="开小组 / 新建群聊"
        >
          <Plus size={12} />
          <span>开小组</span>
        </button>
      </div>
      {!collapsed && (
        <nav className="thread-list room-list-nav" aria-label="房间列表">
          {rooms.length === 0 ? (
            <div className="thread-list-empty">
              <Users size={18} />
              <span>还没有群聊</span>
              <button type="button" className="sidebar-empty-start" onClick={onNewRoom}>
                <Plus size={13} />
                <span>开小组</span>
              </button>
            </div>
          ) : rooms.map((room) => {
            const active = room.threadId === activeThreadId || activeRoom?.id === room.id;
            const members = room.members.filter((member) => !member.removedAt);
            return (
              <button
                type="button"
                key={room.id}
                className={`thread-item room-item ${active ? "is-active" : ""}`}
                aria-label={`切换到群聊：${room.title}`}
                aria-current={active ? "page" : undefined}
                title={`${room.title} · ${members.map((member) => member.name).join("、")}`}
                onClick={() => { onSelect(room.threadId); onClose(); }}
              >
                <RoomAvatarCollage members={room.members} bots={bots} size="sm" />
                <span className="thread-title">{room.title || "未命名群聊"}</span>
                <span className="room-member-count">{members.length}</span>
              </button>
            );
          })}
        </nav>
      )}
    </section>
  );
}

function SidebarThreadsSection({
  bots,
  scopedBot,
  activeThreadId,
  activeThreads,
  archivedThreads,
  showArchived,
  setShowArchived,
  onSelect,
  onNewScoped,
  onArchiveThread,
  onDeleteThread,
  onClose,
}: {
  bots: BotInfo[];
  scopedBot?: BotInfo;
  activeThreadId: string | null;
  activeThreads: ThreadInfo[];
  archivedThreads: ThreadInfo[];
  showArchived: boolean;
  setShowArchived: (updater: (v: boolean) => boolean) => void;
  onSelect: (threadId: string) => void;
  onNewScoped?: () => void;
  onArchiveThread: (thread: ThreadInfo, archived: boolean) => void;
  onDeleteThread: (thread: ThreadInfo) => void;
  onClose: () => void;
}) {
  const botsById = useMemo(() => new Map(bots.map(bot => [bot.id, bot])), [bots]);
  const sectionLabel = scopedBot
    ? `与「${scopedBot.name}」的对话 (${activeThreads.length})`
    : "最近会话";
  return (
    <>
      <div className="thread-section-label">{sectionLabel}</div>
      <nav className="thread-list" aria-label={sectionLabel}>
        {activeThreads.length === 0 ? (
          <div className="thread-list-empty">
            <MessageSquare size={20} />
            <span>{scopedBot ? `还没有与「${scopedBot.name}」的对话` : "还没有会话"}</span>
            {scopedBot && onNewScoped && (
              <button type="button" className="sidebar-empty-start" onClick={onNewScoped}>
                <Plus size={13} /> 和 {scopedBot.name} 开始对话
              </button>
            )}
          </div>
        ) : activeThreads.map((thread) => {
          const active = thread.id === activeThreadId;
          const bot = thread.botId ? botsById.get(thread.botId) : undefined;
          return (
            <div key={thread.id} className={`thread-item-row ${active ? "is-active" : ""}`}>
              <button
                type="button"
                className="thread-item thread-item-main"
                aria-label={`切换到会话：${thread.title}`}
                aria-current={active ? "page" : undefined}
                title={`${thread.title}${bot ? ` · ${bot.name}` : ""}`}
                onClick={() => { onSelect(thread.id); onClose(); }}
              >
                <MessageSquare size={16} />
                <span className="thread-title">{thread.title || "未命名会话"}</span>
                {thread.activeTurnId && <span className="thread-running-dot" title="任务运行中" />}
              </button>
              <button type="button" className="thread-archive" aria-label={`归档会话：${thread.title}`} title="归档会话" onClick={() => onArchiveThread(thread, true)}>
                <Archive size={14} />
              </button>
              <button type="button" className="thread-delete" aria-label={`删除会话：${thread.title}`} title="删除会话" onClick={() => onDeleteThread(thread)}>
                <Trash2 size={14} />
              </button>
            </div>
          );
        })}

        {archivedThreads.length > 0 && (
          <div className="sidebar-archived-section">
            <button type="button" className="sidebar-archived-toggle" aria-expanded={showArchived} onClick={() => setShowArchived((value) => !value)}>
              {showArchived ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              <span>已归档会话 ({archivedThreads.length})</span>
            </button>
            {showArchived && archivedThreads.map((thread) => {
              const active = thread.id === activeThreadId;
              return (
                <div key={thread.id} className={`thread-item-row is-archived ${active ? "is-active" : ""}`}>
                  <button type="button" className="thread-item thread-item-main" aria-label={`切换到已归档会话：${thread.title}`} aria-current={active ? "page" : undefined} onClick={() => { onSelect(thread.id); onClose(); }}>
                    <Archive size={15} />
                    <span className="thread-title">{thread.title || "未命名会话"}</span>
                  </button>
                  <button type="button" className="thread-archive" aria-label={`恢复会话：${thread.title}`} title="取消归档" onClick={() => onArchiveThread(thread, false)}>
                    <ArchiveRestore size={14} />
                  </button>
                  <button type="button" className="thread-delete" aria-label={`删除会话：${thread.title}`} title="删除会话" onClick={() => onDeleteThread(thread)}>
                    <Trash2 size={14} />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </nav>
    </>
  );
}

function SidebarSearchResults({
  searchHits,
  searching,
  activeThreadId,
  onSelect,
  onClose,
}: {
  searchHits: ThreadSearchHit[];
  searching: boolean;
  activeThreadId: string | null;
  onSelect: (threadId: string) => void;
  onClose: () => void;
}) {
  return (
    <>
      <div className="thread-section-label">搜索结果{searching ? " · 搜索中…" : ` · ${searchHits.length}`}</div>
      <nav className="thread-list" aria-label="会话搜索结果">
        {searchHits.length === 0 && !searching ? (
          <div className="thread-list-empty"><Search size={20} /><span>没有找到匹配会话</span></div>
        ) : searchHits.map((hit) => (
          <button
            type="button"
            key={hit.threadId}
            className={`thread-item sidebar-search-hit ${hit.threadId === activeThreadId ? "is-active" : ""}`}
            onClick={() => { onSelect(hit.threadId); onClose(); }}
          >
            <MessageSquare size={15} />
            <span className="sidebar-search-copy">
              <span className="thread-title">
                {hit.threadTitle || "未命名会话"}
                {hit.archivedAt ? " · 已归档" : ""}
              </span>
              <small>{hit.snippet}</small>
            </span>
          </button>
        ))}
      </nav>
    </>
  );
}

function SidebarFooter({
  daemon,
  desktop,
  attentionGoals,
  onGoals,
  onBots,
  onMemories,
  onRoutines,
  onSettings,
}: {
  daemon: DaemonStatus;
  desktop?: DesktopInfo | null;
  attentionGoals: number;
  onGoals: () => void;
  onBots: () => void;
  onMemories: () => void;
  onRoutines: () => void;
  onSettings: () => void;
}) {
  const onlineDaemons = (daemon.daemons ?? []).filter((item) => item.status !== "offline");
  const onlineCount = onlineDaemons.length || (daemon.online ? 1 : 0);
  const statusLabel = daemon.online ? `执行端在线${onlineCount > 1 ? ` · ${onlineCount} 台` : ""}` : "执行端离线";
  const pwa = usePwaInstall();

  return (
    <footer className="sidebar-footer">
      {!desktop && pwa.canPrompt && !pwa.installed && (
        <button
          type="button"
          className="sidebar-pwa-install"
          onClick={() => void pwa.triggerInstall()}
        >
          <Download size={14} />
          <span>安装到手机桌面 (App)</span>
        </button>
      )}
      <nav className="sidebar-toolnav" aria-label="工作区工具">
        <button type="button" className="sidebar-tool" onClick={onGoals} aria-label={attentionGoals > 0 ? `目标推进，${attentionGoals} 个进行中` : "目标推进"} title="目标推进">
          <Route size={19} />
          {attentionGoals > 0 && <span className="sidebar-tool-badge" aria-hidden="true">{attentionGoals > 99 ? "99+" : attentionGoals}</span>}
        </button>
        <button type="button" className="sidebar-tool sidebar-tool-bots" onClick={onBots} aria-label="机器人" title="机器人"><Bot size={19} /></button>
        <button type="button" className="sidebar-tool" onClick={onMemories} aria-label="长期记忆" title="长期记忆"><BrainCircuit size={19} /></button>
        <button type="button" className="sidebar-tool" onClick={onRoutines} aria-label="定时任务" title="定时任务"><CalendarClock size={19} /></button>
        <button type="button" className="sidebar-tool" onClick={onSettings} aria-label="设置" title="设置"><Settings size={19} /></button>
      </nav>

      <details className="sidebar-status">
        <summary className="sidebar-status-pill" title={`${statusLabel}${daemon.cwd ? ` · ${daemon.cwd}` : ""}`}>
          <span className={`status-dot ${daemon.online ? "is-online" : "is-offline"}`} />
          <span className="sidebar-status-text">{statusLabel}</span>
          {daemon.cwd && <span className="sidebar-status-path"><Folder size={12} /><span>{daemon.cwd}</span></span>}
        </summary>
        <div className="sidebar-status-popover">
          <DesktopControls desktop={desktop} />
          <div className="sidebar-daemon-list">
            <div className="sidebar-popover-title">执行端</div>
            {onlineDaemons.length === 0 ? (
              <p className="sidebar-popover-empty">本机执行端尚未连接。</p>
            ) : onlineDaemons.map((item) => (
              <div className="sidebar-daemon-row" key={item.daemonId}>
                <span className={`status-dot ${item.status !== "offline" ? "is-online" : "is-offline"}`} />
                <span>{item.deviceId || item.daemonId}</span>
                <small>{item.status === "online" ? "在线" : item.status}</small>
              </div>
            ))}
          </div>
          <div className="sidebar-status-cwd"><Folder size={13} /><code>{daemon.cwd || "等待本机连接"}</code></div>
        </div>
      </details>
    </footer>
  );
}

function SidebarActionArea({
  bots,
  creating,
  preferredBotId,
  searchQuery,
  setSearchQuery,
  onNew,
  onPreferredBot,
  onImportExternalSessions,
  onOpenOverviewHub,
  onOpenAboutDream,
  onOpenPinnedApps,
  onOpenCommandPalette,
  pinnedAppsCount = 0,
}: {
  bots: BotInfo[];
  creating: boolean;
  preferredBotId: string;
  searchQuery: string;
  setSearchQuery: (q: string) => void;
  onNew: (botId?: string) => void;
  onPreferredBot: (botId: string) => void;
  onImportExternalSessions?: () => void;
  onOpenOverviewHub?: () => void;
  onOpenAboutDream?: () => void;
  onOpenPinnedApps?: () => void;
  onOpenCommandPalette?: () => void;
  pinnedAppsCount?: number;
}) {
  const activeBots = bots.filter((bot) => !bot.archivedAt);
  const preferredBotName = preferredBotId ? (activeBots.find((bot) => bot.id === preferredBotId)?.name ?? "机器人") : "";
  const newThreadLabel = preferredBotName ? `新建会话 · ${preferredBotName}` : "新建会话";

  return (
    <div className="sidebar-action">
      <div className="new-thread-row">
        <button type="button" className="new-thread-button" onClick={() => onNew(preferredBotId || undefined)} disabled={creating} aria-label={newThreadLabel} title={newThreadLabel}>
          {creating ? <LoaderCircle className="spin" size={17} /> : <Plus size={17} />}
          <span>{creating ? "正在创建…" : newThreadLabel}</span>
        </button>
        <SelectMenu
          className="new-thread-bot"
          triggerClassName="new-thread-bot-trigger"
          ariaLabel="选择新会话的机器人"
          title="选择新会话的机器人"
          value={preferredBotId}
          onChange={onPreferredBot}
          options={[
            { value: "", label: "默认机器人" },
            ...activeBots.map((bot) => ({ value: bot.id, label: bot.name, hint: bot.system ? "系统" : (splitBotRoleDisplay(bot).roleTitle || undefined) })),
          ]}
        />
        {onImportExternalSessions && (
          <button
            type="button"
            className="icon-button sidebar-import-sessions"
            onClick={onImportExternalSessions}
            aria-label="导入本机其他 AI 对话"
            title="导入本机 Claude Code / Codex / OpenCode 对话"
          >
            <History size={16} />
          </button>
        )}
      </div>
      <label className="sidebar-search">
        <Search size={14} />
        <input type="search" value={searchQuery} onChange={(event) => setSearchQuery(event.target.value)} placeholder="搜索会话或消息…" aria-label="搜索会话或消息" />
        {searchQuery && (
          <button type="button" onClick={() => setSearchQuery("")} aria-label="清除搜索" title="清除搜索"><X size={13} /></button>
        )}
        {!searchQuery && onOpenCommandPalette && (
          <button
            type="button"
            className="sidebar-cmdk-btn"
            onClick={(e) => { e.preventDefault(); onOpenCommandPalette(); }}
            title="打开全局命令面板 (Ctrl+K)"
            aria-label="打开全局命令面板"
          >
            Ctrl+K
          </button>
        )}
      </label>
      {(onOpenOverviewHub || onOpenAboutDream || onOpenPinnedApps) && (
        <div className="sidebar-quick-strip" role="navigation" aria-label="快捷入口">
          {onOpenOverviewHub && (
            <button type="button" className="sidebar-quick-chip" onClick={onOpenOverviewHub} title="总览中心 & 离开摘要 (/hub)">
              <Activity size={12} /><span>总览</span>
            </button>
          )}
          {onOpenAboutDream && (
            <button type="button" className="sidebar-quick-chip" onClick={onOpenAboutDream} title="关于我统一画像 & 记忆整理 (/dream)">
              <Sparkles size={12} /><span>画像</span>
            </button>
          )}
          {onOpenPinnedApps && (
            <button type="button" className="sidebar-quick-chip" onClick={onOpenPinnedApps} title="我的小应用 (/apps)">
              <LayoutGrid size={12} /><span>应用{pinnedAppsCount > 0 ? ` ${pinnedAppsCount}` : ""}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function SidebarBrandHeader({
  botName,
  scopedBot,
  inboxCount,
  onOpenInbox,
  onClearScope,
  closeRef,
  onClose,
}: {
  botName: string;
  scopedBot?: BotInfo;
  inboxCount: number;
  onOpenInbox: () => void;
  onClearScope?: () => void;
  closeRef: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}) {
  return (
    <div className="sidebar-brand">
      {scopedBot ? (
        <span className="sidebar-scoped-avatar" aria-hidden="true">
          <BotFace avatar={scopedBot.avatar} seed={scopedBot.id} mood="rest" />
        </span>
      ) : (
        <AsterMark size={28} />
      )}
      <div className="sidebar-brand-copy">
        <div className="brand-name">{scopedBot ? scopedBot.name : "Zoo World"}</div>
        <div className="brand-subtitle">
          {scopedBot ? (scopedBot.roleDescription || "专属对话") : (botName && botName !== "Zoo World" && botName !== "Asterisk" && botName !== "Aster" ? botName : "多智能体协作")}
        </div>
      </div>
      <div className="sidebar-header-actions">
        <button
          type="button"
          className="sidebar-header-inbox"
          onClick={() => { onOpenInbox(); onClose(); }}
          aria-label={inboxCount > 0 ? `全局收件箱，${inboxCount} 项待处理` : "全局收件箱"}
          title="全局收件箱"
        >
          <Inbox size={15} />
          {inboxCount > 0 && <span className="sidebar-inbox-badge">{inboxCount > 99 ? "99+" : inboxCount}</span>}
        </button>
        {scopedBot && onClearScope && (
          <button type="button" className="sidebar-scope-back" onClick={onClearScope} aria-label="返回全部工作空间" title="返回全部会话与群聊">
            全部
          </button>
        )}
        <button ref={closeRef} type="button" className="icon-button sidebar-close" aria-label="关闭会话侧栏" title="关闭侧栏" onClick={onClose}>
          <PanelLeftClose size={18} />
        </button>
      </div>
    </div>
  );
}

function SidebarAttentionIcon({ kind }: { kind: SidebarAttentionItem["kind"] }) {
  if (kind === "approval") return <ShieldAlert size={14} />;
  if (kind === "round_limit") return <Gauge size={14} />;
  if (kind === "goal") return <AlertTriangle size={14} />;
  return <CircleAlert size={14} />;
}

function SidebarAttentionSection({
  items,
  activeThreadId,
  onSelect,
  onClose,
}: {
  items: SidebarAttentionItem[];
  activeThreadId: string | null;
  onSelect: (threadId: string) => void;
  onClose: () => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  if (items.length === 0) return null;

  return (
    <section className="sidebar-attention-section" aria-label="待关注事项">
      <button
        type="button"
        className="sidebar-attention-toggle"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed((prev) => !prev)}
      >
        <span className="sidebar-attention-toggle-left">
          {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
          <span>待关注</span>
        </span>
        <span className="sidebar-attention-count">{items.length}</span>
      </button>
      {!collapsed && (
        <div className="sidebar-attention-list">
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`sidebar-attention-item is-${item.kind} ${item.threadId === activeThreadId ? "is-active" : ""}`}
              onClick={() => { onSelect(item.threadId); onClose(); }}
              title={`${item.title} — ${item.subtitle}`}
            >
              <span className="sidebar-attention-icon" aria-hidden="true">
                <SidebarAttentionIcon kind={item.kind} />
              </span>
              <span className="sidebar-attention-copy">
                <strong>{item.title}</strong>
                <small>{item.subtitle}</small>
              </span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

export function Sidebar({
  botName,
  bots,
  rooms,
  threads,
  activeThreadId,
  daemon,
  desktop,
  open,
  creating,
  preferredBotId,
  scopedBotId,
  onClearScope,
  attentionGoals,
  attentionItems = [],
  inboxCount,
  onClose,
  onPreferredBot,
  onNew,
  onSelect,
  onNewRoom,
  onOpenInbox,
  onRoutines,
  onGoals,
  onMemories,
  onBots,
  onArchiveThread,
  onDeleteThread,
  onSettings,
  onImportExternalSessions,
  onOpenOverviewHub,
  onOpenAboutDream,
  onOpenPinnedApps,
  onOpenCommandPalette,
  pinnedAppsCount = 0,
}: SidebarProps) {
  countRender("Sidebar");
  const [searchQuery, setSearchQuery] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const sidebarRef = useRef<HTMLElement>(null);
  const scrimRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  const { narrow, hiddenOnNarrow } = useSidebarResponsive(open, onClose, sidebarRef, scrimRef, closeRef);
  const { searchHits, searching } = useThreadSearch(searchQuery, showArchived);
  const activeRoom = rooms.find((room) => room.threadId === activeThreadId || room.topics?.some((topic) => topic.id === activeThreadId));
  const scopedBot = scopedBotId ? bots.find((item) => item.id === scopedBotId) : undefined;
  const visibleThreads = filterThreadsForBot(threads, scopedBot?.id ?? "");
  const visibleRooms = filterRoomsForBot(rooms, scopedBot?.id ?? "");
  const activeThreads = visibleThreads.filter((thread) => !thread.archivedAt);
  const archivedThreads = visibleThreads.filter((thread) => Boolean(thread.archivedAt));

  return (
    <>
      <button
        ref={scrimRef}
        type="button"
        className={`sidebar-scrim ${open ? "is-visible" : ""}`}
        aria-label="关闭会话侧栏"
        aria-hidden={!(narrow && open) || undefined}
        title="关闭侧栏"
        onClick={onClose}
        tabIndex={narrow && open ? 0 : -1}
      />
      <aside
        ref={sidebarRef}
        id="aster-sidebar"
        className={`sidebar ${open ? "is-open" : ""}`}
        aria-label="会话侧栏"
        aria-hidden={hiddenOnNarrow || undefined}
        role={narrow && open ? "dialog" : undefined}
        aria-modal={narrow && open ? true : undefined}
      >
        <SidebarBrandHeader
          botName={botName}
          scopedBot={scopedBot}
          inboxCount={inboxCount}
          onOpenInbox={onOpenInbox}
          onClearScope={onClearScope}
          closeRef={closeRef}
          onClose={onClose}
        />

        <div className="mobile-bot-strip" role="navigation" aria-label="快速切换伙伴空间">
          <button
            type="button"
            className={`mobile-bot-pill ${!scopedBotId ? "is-active" : ""}`}
            onClick={() => { onClearScope ? onClearScope() : onPreferredBot(""); }}
          >
            <Home size={13} />
            <span>全部</span>
          </button>
          {bots.filter((item) => !item.archivedAt).map((item) => (
            <button
              key={item.id}
              type="button"
              className={`mobile-bot-pill ${scopedBotId === item.id ? "is-active" : ""}`}
              onClick={() => onPreferredBot(item.id)}
              title={item.roleDescription ? `${item.name} · ${item.roleDescription}` : item.name}
            >
              <span className="mobile-bot-pill-avatar" aria-hidden="true">
                <BotFace avatar={item.avatar} seed={item.id} mood="rest" />
              </span>
              <span>{item.name}</span>
            </button>
          ))}
        </div>

        <SidebarActionArea
          bots={bots}
          creating={creating}
          preferredBotId={preferredBotId}
          searchQuery={searchQuery}
          setSearchQuery={setSearchQuery}
          onNew={onNew}
          onPreferredBot={onPreferredBot}
          onImportExternalSessions={onImportExternalSessions}
          {...(onOpenOverviewHub ? { onOpenOverviewHub: () => { onOpenOverviewHub(); onClose(); } } : {})}
          {...(onOpenAboutDream ? { onOpenAboutDream: () => { onOpenAboutDream(); onClose(); } } : {})}
          {...(onOpenPinnedApps ? { onOpenPinnedApps: () => { onOpenPinnedApps(); onClose(); } } : {})}
          {...(onOpenCommandPalette ? { onOpenCommandPalette: () => { onOpenCommandPalette(); onClose(); } } : {})}
          pinnedAppsCount={pinnedAppsCount}
        />

        <div className="sidebar-scroll-body">
          {scopedBot && !searchQuery.trim() && (
            <SidebarThreadsSection
              bots={bots}
              scopedBot={scopedBot}
              activeThreadId={activeThreadId}
              activeThreads={activeThreads}
              archivedThreads={archivedThreads}
              showArchived={showArchived}
              setShowArchived={setShowArchived}
              onSelect={onSelect}
              onNewScoped={() => onNew(scopedBot.id)}
              onArchiveThread={onArchiveThread}
              onDeleteThread={onDeleteThread}
              onClose={onClose}
            />
          )}

          {!searchQuery.trim() && attentionItems.length > 0 && (
            <SidebarAttentionSection
              items={attentionItems}
              activeThreadId={activeThreadId}
              onSelect={onSelect}
              onClose={onClose}
            />
          )}

          <SidebarRoomsSection
            rooms={visibleRooms}
            bots={bots}
            activeThreadId={activeThreadId}
            sectionLabel={scopedBot ? `参与的群聊` : "群聊房间"}
            onSelect={onSelect}
            onNewRoom={onNewRoom}
            onClose={onClose}
            {...(activeRoom ? { activeRoom } : {})}
          />

          {searchQuery.trim() ? (
            <SidebarSearchResults searchHits={searchHits} searching={searching} activeThreadId={activeThreadId} onSelect={onSelect} onClose={onClose} />
          ) : !scopedBot ? (
            <SidebarThreadsSection
              bots={bots}
              activeThreadId={activeThreadId}
              activeThreads={activeThreads}
              archivedThreads={archivedThreads}
              showArchived={showArchived}
              setShowArchived={setShowArchived}
              onSelect={onSelect}
              onArchiveThread={onArchiveThread}
              onDeleteThread={onDeleteThread}
              onClose={onClose}
            />
          ) : null}
        </div>

        <SidebarFooter
          daemon={daemon}
          desktop={desktop}
          attentionGoals={attentionGoals}
          onGoals={onGoals}
          onBots={onBots}
          onMemories={onMemories}
          onRoutines={onRoutines}
          onSettings={onSettings}
        />
      </aside>
    </>
  );
}
