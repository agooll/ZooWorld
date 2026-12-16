import { Bot, Home, LayoutGrid } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { BotInfo, ThreadInfo } from "../shared/types";
import { selectRailBots } from "../hooks/usePinnedRailBots";
import { BotContextMenu, type BotContextMenuAnchor } from "./BotContextMenu";
import { BotFace, type BotMood } from "./BotFace";
import { BotRailSwitcher } from "./BotRailSwitcher";
import { botRailBotActive, botRailStatus, formatBotHoverSummary, recentActiveDirectThreadForBot } from "./uiLayout";

interface BotRailProps {
  bots: BotInfo[];
  threads: ThreadInfo[];
  activeThreadId: string | null;
  preferredBotId: string;
  focusedBotId?: string;
  activeBotId?: string;
  activeBotMood: BotMood;
  engineModels?: Array<{ id: string; executable?: boolean }>;
  pinnedBotIds?: string[] | null;
  onToggleRailPin?: (botId: string) => void;
  /** 跳转到该 bot 的对话列表并进入最近会话；无直聊会话时进入该 bot 的待新建对话页。 */
  onPickBot: (bot: BotInfo, threadId?: string) => void;
  /** 右键菜单：新建与该 bot 的直聊会话。 */
  onNewThreadWithBot?: (bot: BotInfo) => void;
  /** 右键菜单：打开该 bot 的资料与配置抽屉。 */
  onEditBot?: (bot: BotInfo) => void;
  /** 右键菜单：打开 /setup 人设向导。 */
  onSetupBot?: (bot: BotInfo) => void;
  /** 右键菜单：弹出确认框后删除 bot。 */
  onDeleteBot?: (bot: BotInfo) => void;
  /** 返回全部工作空间与群聊并复位默认新建目标。 */
  onResetPreferred: () => void;
  onManageBots: () => void;
}

interface BotRailTooltipState {
  title: string;
  roleTitle: string;
  roleDetail: string;
  stateLabel: string;
  top: number;
  left: number;
}

function useNarrowViewport(): boolean {
  const [narrow, setNarrow] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(max-width: 900px)").matches
      : false,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia("(max-width: 900px)");
    const update = () => setNarrow(mql.matches);
    update();
    mql.addEventListener("change", update);
    return () => mql.removeEventListener("change", update);
  }, []);
  return narrow;
}

function BotRailTooltip({ tip }: { tip: BotRailTooltipState | null }) {
  if (!tip || typeof document === "undefined") return null;
  return createPortal(
    <div className="bot-rail-tip" role="tooltip" style={{ top: tip.top, left: tip.left }}>
      <div className="bot-rail-tip-head">
        <strong className="bot-rail-tip-name">{tip.title}</strong>
        {tip.roleTitle && <span className="bot-rail-tip-role">{tip.roleTitle}</span>}
        {tip.stateLabel && <span className="bot-rail-tip-state">{tip.stateLabel}</span>}
      </div>
      {tip.roleDetail && <p className="bot-rail-tip-desc">{tip.roleDetail}</p>}
    </div>,
    document.body,
  );
}

function BotRailItem({
  bot,
  active,
  isPreferred,
  status,
  mood,
  latestThread,
  onShowTip,
  onHideTip,
  onContextMenu,
  onPickBot,
}: {
  bot: BotInfo;
  active: boolean;
  isPreferred: boolean;
  status: "ready" | "unready" | "unknown";
  mood: BotMood;
  latestThread: ThreadInfo | undefined;
  onShowTip: (element: HTMLElement) => void;
  onHideTip: () => void;
  onContextMenu: (x: number, y: number) => void;
  onPickBot: () => void;
}) {
  const hoverSummary = formatBotHoverSummary(bot, { active, isPreferred });
  return (
    <button
      type="button"
      role="listitem"
      className={`bot-rail-item ${active ? "is-active" : ""} ${isPreferred ? "is-preferred" : ""}`}
      aria-current={active ? "page" : undefined}
      aria-label={`${hoverSummary.text}${latestThread ? "，点击打开对话列表与最近会话" : "，点击查看该机器人对话列表"}；右键打开操作菜单`}
      onMouseEnter={(event) => onShowTip(event.currentTarget)}
      onMouseLeave={onHideTip}
      onFocus={(event) => onShowTip(event.currentTarget)}
      onBlur={onHideTip}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onContextMenu(event.clientX, event.clientY);
      }}
      onClick={onPickBot}
    >
      <span className="bot-rail-avatar" aria-hidden="true">
        <BotFace avatar={bot.avatar} seed={bot.id} mood={mood} />
      </span>
      {status !== "unknown" && (
        <span
          className={`bot-rail-status ${status === "ready" ? "is-ready" : "is-unready"}`}
          title={status === "ready" ? "模型可用" : "模型未就绪"}
          aria-label={status === "ready" ? "模型可用" : "模型未就绪"}
        />
      )}
      {latestThread?.activeTurnId && <span className="bot-rail-running" title="有任务运行中" aria-hidden="true" />}
    </button>
  );
}

/**
 * 宽屏机器人竖栏：彩色稳定头像、选中底块、悬停名字与职责卡、右键操作菜单。
 * 只负责切换机器人与快捷操作；新建房间与完整设置入口统一在侧栏或面板。
 */
export function BotRail({
  bots,
  threads,
  activeThreadId,
  preferredBotId,
  focusedBotId,
  engineModels,
  pinnedBotIds = null,
  onToggleRailPin,
  activeBotId,
  activeBotMood,
  onPickBot,
  onNewThreadWithBot,
  onEditBot,
  onSetupBot,
  onDeleteBot,
  onResetPreferred,
  onManageBots,
}: BotRailProps) {
  const narrow = useNarrowViewport();
  // 悬停/聚焦名称与职责挂到 body 的固定定位提示：rail 自身 overflow 会裁切内部提示。
  const [tip, setTip] = useState<BotRailTooltipState | null>(null);
  const [contextMenu, setContextMenu] = useState<BotContextMenuAnchor | null>(null);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [switcherAnchor, setSwitcherAnchor] = useState<DOMRect | null>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);

  const railSelection = useMemo(
    () => selectRailBots({ bots, threads, activeThreadId, focusedBotId, preferredBotId, pinnedIds: pinnedBotIds }),
    [bots, threads, activeThreadId, focusedBotId, preferredBotId, pinnedBotIds],
  );

  if (narrow) return null;

  const activeThread = threads.find((thread) => thread.id === activeThreadId);
  const showTip = (bot: BotInfo, options: { active: boolean; isPreferred: boolean }, element: HTMLElement) => {
    if (contextMenu || switcherOpen) return;
    const rect = element.getBoundingClientRect();
    const top = Math.min(Math.max(rect.top + rect.height / 2, 28), window.innerHeight - 28);
    const summary = formatBotHoverSummary(bot, options);
    setTip({ ...summary, top, left: rect.right + 10 });
  };
  const hideTip = () => setTip(null);
  const showSwitcherTrigger = railSelection.overflowBots.length > 0 || railSelection.activeBots.length > 6;

  return (
    <>
      <aside className="bot-rail" aria-label="机器人与管理导航">
        <div className="bot-rail-top">
          <button
            type="button"
            className={`bot-rail-new ${focusedBotId ? "" : "is-active"}`}
            onClick={onResetPreferred}
            disabled={!focusedBotId && !preferredBotId}
            aria-label={focusedBotId || preferredBotId ? "返回全部工作空间与群聊" : "正在显示全部工作空间"}
            title={focusedBotId || preferredBotId ? "返回全部工作空间（显示全部群聊与会话）" : "正在显示全部工作空间"}
            aria-pressed={!focusedBotId}
          >
            <Home size={17} />
          </button>
        </div>

        <div className="bot-rail-section" role="list" aria-label="常用机器人">
          {railSelection.visibleBots.map((bot) => {
            const active = botRailBotActive(activeThread, bot.id, focusedBotId);
            const isPreferred = !active && bot.id === preferredBotId;
            const latest = recentActiveDirectThreadForBot(threads, bot.id);
            const mood: BotMood = bot.id === activeBotId ? activeBotMood : latest?.activeTurnId ? "thinking" : "idle";
            return (
              <BotRailItem
                key={bot.id}
                bot={bot}
                active={active}
                isPreferred={isPreferred}
                status={botRailStatus(bot, engineModels)}
                mood={mood}
                latestThread={latest}
                onShowTip={(el) => showTip(bot, { active, isPreferred }, el)}
                onHideTip={hideTip}
                onContextMenu={(x, y) => {
                  hideTip();
                  setSwitcherOpen(false);
                  setContextMenu({ bot, x, y });
                }}
                onPickBot={() => onPickBot(bot, latest?.id)}
              />
            );
          })}
        </div>

        <div className="bot-rail-bottom">
          {showSwitcherTrigger && (
            <button
              ref={moreBtnRef}
              type="button"
              className={`bot-rail-more ${switcherOpen ? "is-open" : ""} ${railSelection.overflowBots.length > 0 ? "has-overflow" : ""}`}
              aria-haspopup="dialog"
              aria-expanded={switcherOpen}
              aria-label={
                railSelection.overflowBots.length > 0
                  ? `展开其余 ${railSelection.overflowBots.length} 个伙伴并搜索切换`
                  : `搜索全部 ${railSelection.activeBots.length} 个伙伴`
              }
              title={
                railSelection.overflowBots.length > 0
                  ? `还有 ${railSelection.overflowBots.length} 个伙伴（点击搜索切换或固定到侧栏）`
                  : `搜索全部 ${railSelection.activeBots.length} 个伙伴`
              }
              onClick={() => {
                hideTip();
                setContextMenu(null);
                setSwitcherAnchor(moreBtnRef.current?.getBoundingClientRect() ?? null);
                setSwitcherOpen((prev) => !prev);
              }}
            >
              {railSelection.overflowBots.length > 0 ? (
                <span>+{railSelection.overflowBots.length}</span>
              ) : (
                <LayoutGrid size={16} />
              )}
            </button>
          )}
          <button type="button" className="bot-rail-tool" onClick={onManageBots} aria-label="机器人管理" title="机器人管理">
            <Bot size={18} />
          </button>
        </div>
      </aside>
      <BotRailTooltip tip={contextMenu || switcherOpen ? null : tip} />
      <BotRailSwitcher
        open={switcherOpen}
        anchorRect={switcherAnchor}
        activeBots={railSelection.activeBots}
        overflowBots={railSelection.overflowBots}
        pinnedSet={railSelection.pinnedSet}
        activeBotId={focusedBotId || activeBotId}
        threads={threads}
        engineModels={engineModels}
        onPickBot={onPickBot}
        onTogglePin={onToggleRailPin}
        onManageBots={onManageBots}
        onClose={() => setSwitcherOpen(false)}
      />
      <BotContextMenu
        anchor={contextMenu}
        onClose={() => setContextMenu(null)}
        onNewThread={onNewThreadWithBot}
        onOpenThreads={(target) => onPickBot(target, recentActiveDirectThreadForBot(threads, target.id)?.id)}
        pinnedOnRail={contextMenu ? railSelection.pinnedSet.has(contextMenu.bot.id) : false}
        onToggleRailPin={onToggleRailPin ? (target) => onToggleRailPin(target.id) : undefined}
        onEditBot={(target) => (onEditBot ? onEditBot(target) : onManageBots())}
        onSetupBot={onSetupBot}
        onDeleteBot={(target) => onDeleteBot?.(target)}
      />
    </>
  );
}
