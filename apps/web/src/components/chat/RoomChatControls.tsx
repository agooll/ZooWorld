import { AlertTriangle, ChevronDown, CircleAlert, Pin, RotateCw, ShieldAlert, X } from "lucide-react";
import { useState } from "react";
import { api, readableError } from "../../shared/api";
import type { ApprovalInfo, BotInfo, MessageInfo, RoomInfo, TurnInfo } from "../../shared/types";
import { BotFace } from "../BotFace";
import { describeLiveBotActivity, shouldShowRoomAutoStatusBar, type LiveBotActivity } from "./chatStatus";
import { computeQueuedTurnSummary } from "./ChatViewSections";

const USAGE_BANNER_STORAGE_KEY = "aster.room.usage.dismissed";

function readBannerDismissed(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(USAGE_BANNER_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function botDisplayName(bots: BotInfo[], botId: string | undefined, fallback = "成员"): string {
  return (botId ? bots.find((item) => item.id === botId)?.name : undefined) ?? fallback;
}

function RoomAttentionBar({
  firstApproval,
  failedTurn,
  bots,
  activeBotName,
  onJumpToApproval,
  onJumpToFailure,
}: {
  firstApproval: ApprovalInfo | undefined;
  failedTurn: TurnInfo | undefined;
  bots: BotInfo[];
  activeBotName: string;
  onJumpToApproval?: (approvalId: string) => void;
  onJumpToFailure?: (turnId: string) => void;
}) {
  if (firstApproval) {
    const speaker = botDisplayName(bots, firstApproval.botId, activeBotName);
    return (
      <div className="room-attention-bar is-approval" role="status">
        <ShieldAlert size={15} />
        <span className="room-attention-text">
          <strong>{speaker}</strong> 等待审批：{firstApproval.summary}
        </span>
        {onJumpToApproval && (
          <button type="button" className="room-attention-action" onClick={() => onJumpToApproval(firstApproval.id)}>
            处理审批
          </button>
        )}
      </div>
    );
  }
  if (!failedTurn) return null;
  const failedSpeaker = botDisplayName(bots, failedTurn.botId);
  const failedLabel = failedTurn.failureClass === "unknown" ? "执行结果未知" : "执行失败";
  return (
    <div className="room-attention-bar is-error" role="status">
      <CircleAlert size={15} />
      <span className="room-attention-text">
        <strong>{failedSpeaker}</strong> {failedLabel}{failedTurn.error ? `：${failedTurn.error}` : ""}
      </span>
      {onJumpToFailure && (
        <button type="button" className="room-attention-action" onClick={() => onJumpToFailure(failedTurn.id)}>
          查看失败原因
        </button>
      )}
    </div>
  );
}

function RoomAutoStatusBar({
  running,
  paused,
  boostMode,
  pending,
  limit,
  used,
  activeBot,
  activeBotName,
  activity,
  queuedSummary,
  onTogglePaused,
}: {
  running: boolean;
  paused: boolean;
  boostMode: boolean;
  pending: boolean;
  limit: number;
  used: number;
  activeBot: BotInfo | undefined;
  activeBotName: string;
  activity: LiveBotActivity;
  queuedSummary: string;
  onTogglePaused: () => void;
}) {
  const isUnlimited = boostMode || limit === -1;
  const progressRatio = limit > 0 ? Math.min(1, used / limit) : 0;
  return (
    <div className="room-auto-bar" data-running={running} data-paused={paused}>
      {running ? (
        <div className="room-live-actor">
          <span className="room-live-avatar" aria-hidden="true">
            <BotFace avatar={activeBot?.avatar} seed={activeBot?.id} mood={activity.mood} />
          </span>
          <span className="room-auto-counter" title={activity.label || undefined}>
            <strong>{activeBotName}</strong>
            <span className="room-live-activity">{activity.label || "正在处理"}</span>
            {isUnlimited
              ? <span className="room-live-turn">· ⚡ Boost 无限推进（已 {used} 轮）</span>
              : limit > 0 && <span className="room-live-turn">· {Math.min(used + 1, limit)}/{limit}</span>}
            {queuedSummary && <span className="room-live-queued"> · {queuedSummary}</span>}
            {(limit > 0 || isUnlimited) && paused && <em className="room-auto-paused-tag">已暂停</em>}
          </span>
        </div>
      ) : (
        <span className="room-auto-counter">
          {isUnlimited ? (
            <>⚡ Boost 无限推进 · 已协作 <strong>{used}</strong> 轮</>
          ) : (
            <>自动来回 <strong>{used} / {limit}</strong> 次</>
          )}
          {(limit > 0 || isUnlimited) && paused && <em className="room-auto-paused-tag">已暂停</em>}
        </span>
      )}
      {(limit > 0 || isUnlimited) && (
        <>
          {!isUnlimited && (
            <div
              className="room-auto-track"
              role="progressbar"
              aria-label="自动来回进度"
              aria-valuemin={0}
              aria-valuemax={Math.max(limit, 1)}
              aria-valuenow={used}
            >
              <span style={{ transform: `scaleX(${progressRatio})` }} />
            </div>
          )}
          <label className="room-pause-switch" title="暂停或恢复成员间自动接力">
            <span>暂停接力</span>
            <button
              type="button"
              role="switch"
              aria-checked={paused}
              disabled={pending}
              className={`aster-switch ${paused ? "is-on" : ""}`}
              onClick={onTogglePaused}
            >
              <span className="aster-switch-thumb" />
            </button>
          </label>
        </>
      )}
    </div>
  );
}

function RoomLimitBanner({
  limit,
  pending,
  onContinue,
}: {
  limit: number;
  pending: boolean;
  onContinue: (opts?: { raiseLimitTo?: number; enableBoost?: boolean }) => void;
}) {
  const limitOptions = limit < 20
    ? [...new Set([limit + 5, limit + 10, 20].filter((n) => n > limit && n <= 50))]
    : [];
  return (
    <div className="room-limit-banner" role="status">
      <AlertTriangle size={15} />
      <span>已完成 {limit} 个自动回合，等待你决定。</span>
      <div className="room-limit-actions">
        <button type="button" className="bot-primary-button" disabled={pending} onClick={() => onContinue()}>
          <RotateCw size={13} /> 继续
        </button>
        <button type="button" className="bot-secondary-button" disabled={pending} onClick={() => onContinue({ enableBoost: true })}>
          ⚡ 开启 Boost 无限推进
        </button>
        {limitOptions.length > 0 && (
          <details className="room-limit-more">
            <summary>调整上限 <ChevronDown size={12} /></summary>
            <div className="room-limit-more-menu" role="menu">
              {limitOptions.map((nextLimit) => (
                <button key={nextLimit} type="button" role="menuitem" disabled={pending} onClick={() => onContinue({ raiseLimitTo: nextLimit })}>
                  调高到 {nextLimit} 回合并继续
                </button>
              ))}
              <button key="unlimited" type="button" role="menuitem" disabled={pending} onClick={() => onContinue({ enableBoost: true })}>
                设为无限（Boost）并继续
              </button>
            </div>
          </details>
        )}
      </div>
    </div>
  );
}

export function RoomChatControls({
  room,
  bots = [],
  activeTurn,
  latestTurn,
  activeMessage,
  queuedTurns = [],
  pendingApprovals = [],
  onRoomChange,
  onEditAnnouncement,
  onJumpToApproval,
  onJumpToFailure,
}: {
  room: RoomInfo;
  bots?: BotInfo[];
  activeTurn?: TurnInfo | null;
  latestTurn?: TurnInfo | null;
  activeMessage?: MessageInfo;
  queuedTurns?: TurnInfo[];
  turnsById?: Record<string, TurnInfo>;
  pendingApprovals?: ApprovalInfo[];
  onRoomChange?: (room: RoomInfo) => void;
  onEditAnnouncement?: () => void;
  onJumpToApproval?: (approvalId: string) => void;
  onJumpToFailure?: (turnId: string) => void;
}) {
  const [bannerDismissed, setBannerDismissed] = useState<boolean>(readBannerDismissed);
  const [announcementExpanded, setAnnouncementExpanded] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  const limit = room.settings?.autoReplies ?? 0;
  const boostMode = Boolean(room.settings?.boostMode) || limit === -1;
  const used = room.autoRoundsUsed ?? 0;
  const paused = Boolean(room.paused);
  const roundLimited = Boolean(room.roundLimited) && !boostMode;
  const announcementText = room.settings?.announcement?.trim() ?? "";
  const isTurnLive = Boolean(activeTurn && ["queued", "running", "waiting_approval", "waiting_daemon"].includes(activeTurn.status));
  const running = isTurnLive || queuedTurns.length > 0;
  const activeBot = activeTurn?.botId ? bots.find((item) => item.id === activeTurn.botId) : undefined;
  const activeBotName = activeBot?.name ?? "成员";
  const activity = describeLiveBotActivity({ turn: activeTurn, message: activeMessage, pendingApprovals });
  const queuedSummary = computeQueuedTurnSummary(queuedTurns, "room", bots);
  const firstApproval = pendingApprovals[0];
  const failedTurn = !running && latestTurn?.status === "failed" ? latestTurn : undefined;
  const isBudgetTripped = Boolean(
    failedTurn?.error && /(上限|熔断|TOKEN_BUDGET|COST_BUDGET|TOOL_CALL_LIMIT|MODEL_REQUEST_LIMIT)/i.test(failedTurn.error),
  );
  const canRaiseRoomBudget = !roundLimited && (paused || isBudgetTripped);
  const showStatusBar = shouldShowRoomAutoStatusBar({ running, paused, limit: boostMode ? 1 : limit, used, roundLimited });
  const hasVisibleContent = !bannerDismissed || Boolean(announcementText) || Boolean(firstApproval) || Boolean(failedTurn) || roundLimited || canRaiseRoomBudget || showStatusBar || Boolean(error);
  if (!hasVisibleContent) return null;

  const dismissBanner = () => {
    setBannerDismissed(true);
    try { localStorage.setItem(USAGE_BANNER_STORAGE_KEY, "1"); } catch { /* ignore storage errors */ }
  };

  const runRoomMutation = async (action: () => Promise<{ room: RoomInfo }>) => {
    if (pending) return;
    setPending(true);
    setError("");
    try {
      const res = await action();
      onRoomChange?.(res.room);
    } catch (reason) {
      setError(readableError(reason));
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="room-chat-controls">
      {!bannerDismissed && (
        <div className="room-cost-banner" role="note">
          <span>群聊更费用量：每条消息会由几个 Bot 分别处理。大多数事情和单个 Bot 聊就够了。</span>
          <button type="button" className="room-cost-banner-close" onClick={dismissBanner} aria-label="关闭用量提醒" title="不再提醒">
            <X size={14} />
          </button>
        </div>
      )}

      {announcementText && (
        <div className={`room-announcement ${announcementExpanded ? "is-expanded" : ""}`} role="note" aria-label="群共同职责与公告约束">
          <Pin size={13} />
          <span className="room-announcement-label">群约束</span>
          <button
            type="button"
            className="room-announcement-body"
            onClick={() => setAnnouncementExpanded((v) => !v)}
            aria-expanded={announcementExpanded}
            title={announcementExpanded ? "点击收起完整群约束" : "点击展开完整群约束"}
          >
            {announcementText}
          </button>
          {onEditAnnouncement && (
            <button type="button" className="room-announcement-edit" onClick={onEditAnnouncement}>
              编辑
            </button>
          )}
        </div>
      )}

      <RoomAttentionBar
        firstApproval={firstApproval}
        failedTurn={failedTurn}
        bots={bots}
        activeBotName={activeBotName}
        onJumpToApproval={onJumpToApproval}
        onJumpToFailure={onJumpToFailure}
      />

      {showStatusBar && (
        <RoomAutoStatusBar
          running={running}
          paused={paused}
          boostMode={boostMode}
          pending={pending}
          limit={limit}
          used={used}
          activeBot={activeBot}
          activeBotName={activeBotName}
          activity={activity}
          queuedSummary={queuedSummary}
          onTogglePaused={() => void runRoomMutation(() => api.updateRoomSettings(room.id, { paused: !paused }))}
        />
      )}

      {roundLimited && (
        <RoomLimitBanner
          limit={limit}
          pending={pending}
          onContinue={(opts) => void runRoomMutation(() => api.continueRoomRounds(room.id, opts ?? {}))}
        />
      )}

      {canRaiseRoomBudget && (
        <div className="room-limit-banner" role="status">
          <AlertTriangle size={15} />
          <span>{paused ? "当前群聊已暂停，可一键重置异常保护或追加预算继续。" : "已触发安全/预算上限暂停。"}</span>
          <div className="room-limit-actions">
            <button type="button" className="bot-primary-button" disabled={pending} onClick={() => void runRoomMutation(() => api.raiseRoomBudget(room.id))}>
              <RotateCw size={13} /> 追加预算 / 解除暂停继续
            </button>
          </div>
        </div>
      )}

      {error && <span role="alert" className="room-members-error">{error}</span>}
    </div>
  );
}
