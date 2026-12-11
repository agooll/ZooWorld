import { CircleAlert, Clock, Pin, Route, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { resolveEngineCapabilities } from "../../../../packages/protocol/src/index.ts";
import { api } from "../shared/api";
import { confirmAction } from "../shared/confirmDialog";
import { catalogModelFor } from "../shared/storeHelpers";
import type {
  ApprovalDecision,
  ApprovalGrantScope,
  ApprovalInfo,
  AttachmentInfo,
  BotInfo,
  BrowserSessionState,
  CheckBackInfo,
  ConditionWaitInfo,
  DaemonStatus,
  EffortOption,
  EngineInfo,
  EngineUsageInfo,
  GoalInfo,
  GoalStatus,
  MessageInfo,
  RoomInfo,
  RoomMemberInfo,
  TeamChangeReceiptInfo,
  ThreadInfo,
  ThreadTodoItem,
  TurnInfo,
  TurnMode,
  TurnTraceInfo,
  UserQuestionInfo,
  VoiceConfig,
} from "../shared/types";
import { ApprovalCard } from "./ApprovalCard";
import { AskCard } from "./AskCard";
import { BrowserHitlInlineBar, type BrowserHitlAction } from "./BrowserPreviewPane";
import { RoomChatControls } from "./chat/RoomChatControls";
import {
  describeLiveBotActivity,
  getUserMessageQueueState,
  summarizeQueuedWork,
  type ComposerBusyMode,
} from "./chat/chatStatus";
import { RoomMemberQuickMenu, type QuickMenuAnchor } from "./RoomMemberQuickMenu";
import { ChatHeader, type HeaderMenuKind } from "./chat/ChatHeader";
import {
  ChatEmptyState,
  ChatHistoryLoadState,
  ChatScrollStatusBanners,
  computeChatHeaderMeta,
  computeQueuedTurnSummary,
} from "./chat/ChatViewSections";
import { RunControlStrip } from "./chat/RunControlStrip";
import { ToolHistory } from "./chat/ToolHistory";
import { Composer, type ComposerSlashAction } from "./Composer";
import { MessageItem } from "./MessageItem";
import { type ModelScope } from "./ModelPicker";
import { attributeToolHistory } from "./toolHistoryTurns";
import { roomAvatarStack, groupPendingApprovals, routeLabelForMessage } from "./uiLayout";

function shouldHideQueuedPlaceholder(
  message: MessageInfo,
  turn: TurnInfo | undefined,
  activeTurn: TurnInfo | null,
  queuedTurnIdSet: Set<string>,
  groupRecordsCount: number,
  turnApprovalsCount: number,
): boolean {
  if (message.role !== "assistant") return false;
  const hasPayload = Boolean(
    message.streaming
    || message.text.trim()
    || message.thought.trim()
    || message.tools.length > 0
    || groupRecordsCount > 0
    || turnApprovalsCount > 0,
  );
  if (hasPayload) return false;
  const isQueued = Boolean(message.turnId && (queuedTurnIdSet.has(message.turnId) || turn?.status === "queued"));
  const cancelledBeforeStart = Boolean(turn?.status === "cancelled" && !turn.connectionEpoch && !turn.slotId);
  const pendingBehindActive = Boolean(!turn && message.turnId && activeTurn && activeTurn.id !== message.turnId);
  return isQueued || cancelledBeforeStart || pendingBehindActive;
}

const goalLabels: Record<GoalStatus, string> = {
  planning: "规划中",
  running: "目标执行中",
  waiting_approval: "等待工具审批",
  waiting_verification: "等待独立验收",
  waiting_review: "等待人工确认",
  waiting_daemon: "等待本地上线",
  waiting_retry: "等待重试",
  result_unknown: "结果未知",
  blocked: "目标已阻塞",
  completed: "目标已完成",
  failed: "目标失败",
  cancelled: "目标已取消",
};

interface ChatViewProps {
  thread: ThreadInfo | undefined;
  messages: MessageInfo[];
  approvals: ApprovalInfo[];
  bots: BotInfo[];
  roomMentions: RoomMemberInfo[];
  room?: RoomInfo;
  onMention: (name: string) => void;
  engine: EngineInfo;
  daemon: DaemonStatus;
  desktop?: DesktopInfo | null;
  activeTurn: TurnInfo | null;
  turnsById: Record<string, TurnInfo>;
  queuedTurns: TurnInfo[];
  queueBlockedTurn: TurnInfo | null;
  queueResuming: boolean;
  historyLoading: boolean;
  historyError: string | null;
  sending: boolean;
  running: boolean;
  interrupting: boolean;
  draft: string;
  composerRef: RefObject<HTMLTextAreaElement | null>;
  composerAttachments: AttachmentInfo[];
  attaching: boolean;
  onAttachFiles: (files: File[]) => void;
  onRemoveAttachment: (attachmentId: string) => void;
  onDraftChange: (value: string) => void;
  onPrompt: (prompt: string) => void;
  onSend: () => void;
  onInterrupt: () => void;
  onResumeQueue: () => void;
  onRetryHistory: () => void;
  sidebarOpen?: boolean;
  onOpenSidebar: () => void;
  onOpenGoals: (goalId?: string) => void;
  onOpenSettings: () => void;
  onOpenMembers: (initialTab?: "群资料" | "话题" | "技能" | "权限") => void;
  contextOpen: boolean;
  onToggleContext: () => void;
  artifactCount?: number;
  previewOpen?: boolean;
  onOpenPreview?: (artifactId?: string) => void;
  goal?: GoalInfo;
  onModelChange: (model: string, scope: ModelScope) => Promise<void>;
  /** 恢复跟随机器人默认模型。 */
  onFollowBotModel: () => Promise<void>;
  /** 2A：引擎用量与设置页深链。 */
  engineUsage?: EngineUsageInfo | null;
  engineUsageLoading?: boolean;
  engineUsageError?: string;
  onLoadEngineUsage?: () => void;
  onOpenProviders?: () => void;
  onOpenApiKeys?: () => void;
  effortOptions: EffortOption[];
  effortValue?: string;
  effortCurrent?: string;
  effortLoading?: boolean;
  effortNote?: string;
  effortError?: string;
  onEffortChange: (effort: string | null) => Promise<void>;
  onEffortRetry?: () => void;
  onOpenGrants: () => void;
  onApprovalDecision: (
    approvalId: string,
    decision: ApprovalDecision,
    expectedVersion: number,
    grantScope?: ApprovalGrantScope,
  ) => Promise<void>;
  traces: Record<string, TurnTraceInfo>;
  onOpenTrace: (turnId: string) => void;
  turnMode?: TurnMode;
  turbo?: boolean;
  onTurboChange?: (enabled: boolean) => void;
  boost?: boolean;
  onBoostChange?: (enabled: boolean) => void;
  onTurnModeChange?: (mode: TurnMode) => void;
  onUpdateThreadCwd?: (threadId: string, cwd: string | null) => Promise<void>;
  onUpdateThreadRefDirs?: (threadId: string, refDirs: string[]) => Promise<void>;
  onExecutePlan?: (planText: string, messageId: string) => void;
  onEditAndFork?: (messageId: string, editedText: string) => Promise<void>;
  onSteer?: (guidance: string) => Promise<void>;
  onInterruptAndSend?: () => Promise<void>;
  onAddGoalInstruction?: (guidance: string) => Promise<void>;
  onOpenChanges?: (filePath?: string) => void;
  onRecoverTurn: (turnId: string) => void;
  recoveringTurnId: string | null;
  activeGoalCount?: number;
  approvalMode?: "full" | "ask";
  onChangeApprovalMode?: (mode: "full" | "ask") => Promise<void>;
  onSelectTopic?: (topicId: string) => void;
  onRoomUpdated?: (room: RoomInfo, thread?: ThreadInfo) => void;
  onThreadUpdated?: (thread: ThreadInfo) => void;
  onOpenSetupWizard?: (options?: { botId?: string | null; seed?: string }) => void;
  onConfigureBot?: (botId: string) => void;
  onOpenBotMemories?: (botId: string) => void;
  onToggleMemberMute?: (botId: string, nextMuted: boolean) => void;
  onMakeCoordinator?: (botId: string) => void;
  browserSession?: BrowserSessionState;
  onBrowserHitlAction?: (pauseId: string, turnId: string, action: BrowserHitlAction) => Promise<void>;
  onOpenBrowserPreview?: () => void;
  focusedBot?: BotInfo;
  browserEnabled?: boolean;
  onCreateBotThread?: (botId: string) => void;
  teamChanges?: TeamChangeReceiptInfo[];
  onUndoTeamChange?: (receiptId: string) => void;
  onReactMessage?: (messageId: string, emoji: string) => void;
  onPinMessage?: (messageId: string, pinned: boolean) => void;
  onSelectThread?: (threadId: string) => void;
  questions?: UserQuestionInfo[];
  onAnswerQuestion?: (
    questionId: string,
    payload: { selectedOptions?: string[]; customText?: string; dismiss?: boolean },
  ) => Promise<void>;
  voiceConfig?: VoiceConfig;
  onSlashAction?: (action: ComposerSlashAction) => void;
  autonomyVersion?: number;
  onPrioritizeThread?: () => void;
}

export function ChatView({
  thread,
  messages,
  approvals,
  bots,
  roomMentions,
  room,
  onMention,
  engine,
  daemon,
  desktop,
  activeTurn,
  turnsById,
  queuedTurns,
  queueBlockedTurn,
  queueResuming,
  historyLoading,
  historyError,
  sending,
  running,
  interrupting,
  draft,
  composerRef,
  composerAttachments,
  attaching,
  onAttachFiles,
  onRemoveAttachment,
  onDraftChange,
  onPrompt,
  onSend,
  onInterrupt,
  onResumeQueue,
  onRetryHistory,
  sidebarOpen,
  onOpenSidebar,
  onOpenGoals,
  onOpenSettings,
  onOpenMembers,
  contextOpen,
  onToggleContext,
  artifactCount = 0,
  previewOpen = false,
  onOpenPreview,
  goal,
  onModelChange,
  onFollowBotModel,
  engineUsage,
  engineUsageLoading,
  engineUsageError,
  onLoadEngineUsage,
  onOpenProviders,
  onOpenApiKeys,
  effortOptions,
  effortValue,
  effortCurrent,
  effortLoading,
  effortNote,
  effortError,
  onEffortChange,
  onEffortRetry,
  onOpenGrants,
  onApprovalDecision,
  traces,
  onOpenTrace,
  turnMode = "execute",
  onTurnModeChange,
  turbo,
  onTurboChange,
  boost,
  onBoostChange,
  onUpdateThreadCwd,
  onUpdateThreadRefDirs,
  onExecutePlan,
  onEditAndFork,
  onSteer,
  onInterruptAndSend,
  onAddGoalInstruction,
  onOpenChanges,
  onRecoverTurn,
  recoveringTurnId,
  activeGoalCount,
  approvalMode = "ask",
  onChangeApprovalMode,
  onSelectTopic,
  onRoomUpdated,
  onThreadUpdated,
  onOpenSetupWizard,
  onConfigureBot,
  onOpenBotMemories,
  onToggleMemberMute,
  onMakeCoordinator,
  browserSession,
  onBrowserHitlAction,
  onOpenBrowserPreview,
  focusedBot,
  browserEnabled,
  onCreateBotThread,
  teamChanges,
  onUndoTeamChange,
  onReactMessage,
  onPinMessage,
  onSelectThread,
  questions = [],
  onAnswerQuestion,
  voiceConfig,
  onSlashAction,
  autonomyVersion = 0,
  onPrioritizeThread,
}: ChatViewProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const headerRef = useRef<HTMLElement>(null);
  const [expandedHistory, setExpandedHistory] = useState<Set<string>>(() => new Set());
  const [headerMenu, setHeaderMenu] = useState<HeaderMenuKind>(null);
  const [quickMenu, setQuickMenu] = useState<QuickMenuAnchor | null>(null);
  const [cwdDraft, setCwdDraft] = useState("");
  const [cwdSaving, setCwdSaving] = useState(false);
  const [busyMode, setBusyMode] = useState<"queue" | "steer" | "interrupt" | "goal_instruction">("queue");
  const [autonomyData, setAutonomyData] = useState<{
    checkBacks: CheckBackInfo[];
    waits: ConditionWaitInfo[];
    todos: ThreadTodoItem[];
  }>({ checkBacks: [], waits: [], todos: [] });

  useEffect(() => {
    let cancelled = false;
    if (!thread?.id) {
      setAutonomyData({ checkBacks: [], waits: [], todos: [] });
      return;
    }
    void api.getAutonomyState(thread.id)
      .then((res) => {
        if (!cancelled) {
          setAutonomyData({
            checkBacks: res.checkBacks ?? [],
            waits: res.waits ?? [],
            todos: res.todos?.items ?? [],
          });
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [thread?.id, autonomyVersion, activeTurn?.id]);
  const runTriggerRef = useRef<HTMLButtonElement>(null);
  const moreTriggerRef = useRef<HTMLButtonElement>(null);
  const cwdTriggerRef = useRef<HTMLButtonElement>(null);
  const historyThreadKey = thread?.id ?? "";
  const historyStateKey = (turnId: string) => `${historyThreadKey}:${turnId}`;

  useEffect(() => {
    stickToBottomRef.current = true;
  }, [thread?.id]);

  // 切会话重新默认收起；键里也带会话 id，避免切换瞬间串用旧展开状态。
  useEffect(() => {
    setExpandedHistory(new Set());
    setHeaderMenu(null);
    setCwdDraft(thread?.cwd ?? (room?.settings?.folderMode === "custom" ? room.settings.primaryFolder : undefined) ?? "");
  }, [thread?.id, thread?.cwd, room?.settings?.folderMode, room?.settings?.primaryFolder]);

  useEffect(() => {
    setBusyMode("queue");
  }, [thread?.id]);

  useEffect(() => {
    if (!headerMenu) return;
    const current = headerMenu;
    const onPointerDown = (event: PointerEvent) => {
      if (!headerRef.current?.contains(event.target as Node)) setHeaderMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // 内层弹层（如模型选择器）已在捕获阶段处理并阻止冒泡时，只关最内层。
      if (event.defaultPrevented) return;
      setHeaderMenu(null);
      const trigger = current === "run"
        ? runTriggerRef.current
        : current === "cwd"
          ? cwdTriggerRef.current
          : moreTriggerRef.current;
      requestAnimationFrame(() => trigger?.focus());
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [headerMenu]);

  const toggleHistory = (turnId: string) => {
    const key = historyStateKey(turnId);
    if (!expandedHistory.has(key)) {
      // 正在翻阅历史记录时，后续流式输出不应把视图拉回底部。
      stickToBottomRef.current = false;
    }
    setExpandedHistory((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  useEffect(() => {
    if (!stickToBottomRef.current) return;
    const frame = requestAnimationFrame(() => {
      const element = scrollRef.current;
      if (element) element.scrollTop = element.scrollHeight;
    });
    return () => cancelAnimationFrame(frame);
  }, [messages, approvals, activeTurn, queuedTurns, queueBlockedTurn, historyLoading]);

  const turnStatus = activeTurn?.status ?? (thread?.activeTurnId ? "running" : undefined);
  const activeSpeaker = activeTurn?.botId
    ? (bots.find((item) => item.id === activeTurn.botId)?.name ?? "Zoo World")
    : "Zoo World";
  const queuedSummary = useMemo(
    () => computeQueuedTurnSummary(queuedTurns, thread?.kind, bots),
    [queuedTurns, thread?.kind, bots],
  );
  const withQueue = (base: string) => (queuedSummary ? `${base} · ${queuedSummary}` : base);
  const turnLabels: Record<string, string> = {
    queued: queuedSummary ? (thread?.kind === "room" ? `排队等待 · ${queuedSummary}` : `任务排队中 · ${queuedSummary}`) : "任务排队中",
    running: withQueue(`${activeSpeaker} 正在工作`),
    waiting_approval: withQueue("等待你的审批"),
    waiting_daemon: withQueue("等待本地 daemon"),
  };
  const queuedTurnIdSet = useMemo(() => new Set(queuedTurns.map((item) => item.id)), [queuedTurns]);
  const activeTurnHasMessage = Boolean(
    activeTurn?.id && messages.some((item) => item.role === "assistant" && item.turnId === activeTurn.id),
  );
  const empty = !historyLoading && !historyError && messages.length === 0;
  const pendingApprovals = useMemo(() => approvals.filter((approval) => approval.status === "pending"), [approvals]);
  const { byTurn: pendingByTurn, inlineIds: inlineApprovalIds } = useMemo(
    () => groupPendingApprovals(pendingApprovals, messages),
    [pendingApprovals, messages],
  );
  const toolHistory = useMemo(() => attributeToolHistory(messages, approvals), [messages, approvals]);
  const meta = computeChatHeaderMeta({ thread, room, focusedBot, bots, engine, daemon, goal });
  const {
    threadBot, effectiveModel, selectedModelMeta, directModel, extraAcp,
    modelUnavailable, modelUnavailableReason, modelOverridden, botDefaultModel, botDefaultLabel,
    headerBotName, headerBotSubtitle, headerAvatar, modelLabel, providerLabel,
    onlineDaemonCount, activeSlots, executionLabel,
  } = meta;

  const promptHistory = useMemo(
    () => messages.filter((item) => item.role === "user" && item.text.trim()).map((item) => item.text),
    [messages],
  );
  const userMessageById = useMemo(
    () => new Map(messages.filter((item) => item.role === "user").map((item) => [item.id, item])),
    [messages],
  );
  const goalActive = Boolean(goal && !["completed", "failed", "cancelled"].includes(goal.status));
  const goalSteerAvailable = Boolean(goalActive && goal?.currentStepId && goal?.status === "running" && onAddGoalInstruction);
  const activeRunModel = activeTurn?.model || effectiveModel;
  const activeRunCaps = useMemo(
    () => resolveEngineCapabilities({
      model: activeRunModel,
      acpEngines: engine.acpEngines,
      catalogModel: catalogModelFor(activeRunModel, engine.models),
    }),
    [activeRunModel, engine.acpEngines, engine.models],
  );
  const canMidTurnSteer = Boolean(
    running
    && !goalActive
    && !queueBlockedTurn
    && activeTurn
    && ["running", "waiting_daemon"].includes(activeTurn.status)
    && activeRunCaps.midTurnSteer
    && onSteer,
  );
  const canInterruptAndRedirect = Boolean(running && !goalActive && !queueBlockedTurn && onInterruptAndSend);
  const queueSummary = useMemo(
    () => summarizeQueuedWork(queuedTurns, activeTurn, thread?.kind),
    [queuedTurns, activeTurn, thread?.kind],
  );
  const activeMessage = useMemo(
    () => (activeTurn ? messages.find((item) => item.role === "assistant" && item.turnId === activeTurn.id) : undefined),
    [activeTurn, messages],
  );
  const liveActivity = useMemo(
    () => describeLiveBotActivity({ turn: activeTurn, message: activeMessage, pendingApprovals }),
    [activeTurn, activeMessage, pendingApprovals],
  );
  const liveStatusText = useMemo(() => {
    if (!running) return undefined;
    const base = liveActivity.label ? `${activeSpeaker} · ${liveActivity.label}` : (turnLabels[turnStatus ?? "running"] ?? "任务进行中");
    return queuedSummary ? `${base} · ${queuedSummary}` : base;
  }, [activeSpeaker, liveActivity.label, queuedSummary, running, turnLabels, turnStatus]);
  const latestThreadTurn = useMemo(() => {
    if (activeTurn) return activeTurn;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i]!;
      if (msg.role === "assistant" && msg.turnId && turnsById[msg.turnId]) {
        return turnsById[msg.turnId];
      }
    }
    return undefined;
  }, [activeTurn, messages, turnsById]);

  const confirmInterrupt = async () => {
    if (queuedTurns.length === 0) {
      onInterrupt();
      return;
    }
    const ok = await confirmAction({
      title: queueSummary.stopLabel,
      message: `确定立即中止当前正在执行的任务，并取消尚未执行的 ${queuedTurns.length} 个排队轮次？`,
      detail: "已完成部分仍会保留在会话消息中，排队中的草稿不会继续执行。",
      confirmLabel: queueSummary.stopLabel,
      tone: "warning",
    });
    if (ok) onInterrupt();
  };

  const runControls = goalActive && goal ? (
    <RunControlStrip
      running={running && !queueBlockedTurn}
      goal={goal}
      goalLabels={goalLabels}
      interrupting={interrupting}
      onInterrupt={() => void confirmInterrupt()}
      onOpenGoal={() => onOpenGoals(goal.id)}
    />
  ) : null;

  const handleBusySend = (modeToRun: ComposerBusyMode) => {
    if (modeToRun === "goal_instruction") {
      void onAddGoalInstruction?.(draft.trim());
      return;
    }
    if (modeToRun === "steer") {
      void onSteer?.(draft.trim());
      return;
    }
    if (modeToRun === "interrupt") {
      if (queuedTurns.length > 0) {
        void confirmAction({
          title: "中断当前回复并改发新消息",
          message: `当前还有 ${queuedTurns.length} 个排队轮次，改道发送会中止当前任务并清空这些排队。`,
          confirmLabel: "中断并改道",
          tone: "warning",
        }).then((ok) => { if (ok) void onInterruptAndSend?.(); });
      } else {
        void onInterruptAndSend?.();
      }
      return;
    }
    onSend();
  };

  const jumpToApproval = (approvalId: string) => {
    const el = scrollRef.current?.querySelector<HTMLElement>(`[data-approval-id="${CSS.escape(approvalId)}"]`);
    if (el) {
      stickToBottomRef.current = false;
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  };
  const jumpToFailure = (turnId: string) => {
    const el = scrollRef.current?.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(turnId)}"]`);
    if (el) {
      stickToBottomRef.current = false;
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    } else {
      onOpenTrace(turnId);
    }
  };

  const defaultAutoBot = focusedBot ?? bots.find((bot) => bot.system) ?? bots[0];
  const isAutonomousRoutineThread = Boolean(
    thread?.title?.startsWith("定时 ·") || thread?.title?.startsWith("监听 ·"),
  );
  const composer = <Composer ref={composerRef} value={draft} disabled={historyLoading || (goalActive && !goalSteerAvailable)}
    mode={extraAcp && turnMode === "plan" ? "execute" : turnMode}
    turbo={turbo}
    onTurboChange={!extraAcp && thread?.kind === "direct" ? onTurboChange : undefined}
    boost={boost}
    onBoostChange={thread ? onBoostChange : undefined}
    planModeDisabled={extraAcp}
    planModeDisabledReason="当前模型只支持普通聊天，请切换到支持规划的模型"
    onModeChange={onTurnModeChange}
    attachments={composerAttachments} uploading={attaching}
    attachmentsDisabled={selectedModelMeta ? selectedModelMeta.supportsAttachments === false : false}
    attachmentsDisabledReason="当前模型不支持附件"
    placeholder={
      goalSteerAvailable
        ? "补充当前步骤要求…"
        : turnMode === "learn"
          ? "输入要总结沉淀的主题，或直接发送提取本对话关键经验…"
          : thread?.kind === "room"
            ? "@ 成员接力，或直接给协调者发消息…"
            : thread
              ? `给 ${threadBot?.name ?? "Zoo World"} 发消息…`
              : defaultAutoBot
                ? `给 ${defaultAutoBot.name} 发消息（自动新建会话）…`
                : "输入消息开始新对话…"
    }
    sending={sending} running={running} queuedCount={queuedTurns.length}
    busyMode={busyMode}
    onBusyModeChange={setBusyMode}
    canMidTurnSteer={canMidTurnSteer}
    canInterruptAndRedirect={canInterruptAndRedirect}
    goalSteerAvailable={goalSteerAvailable}
    stopLabel={queueSummary.stopLabel}
    interrupting={interrupting}
    liveStatusText={liveStatusText}
    onInterrupt={() => void confirmInterrupt()}
    {...(onPrioritizeThread ? { onPrioritizeThread } : {})}
    onBusySend={handleBusySend}
    history={promptHistory}
    threadKey={thread?.id}
    nextSuggestion={!running && !isAutonomousRoutineThread && latestThreadTurn?.status === "completed" ? latestThreadTurn.nextSuggestion : undefined}
    onChange={onDraftChange}
    onAttachFiles={onAttachFiles} onRemoveAttachment={onRemoveAttachment}
    onOpenSetupWizard={(seed) => onOpenSetupWizard?.({ seed })}
    {...(onSlashAction ? { onSlashAction } : {})}
    isRoom={thread?.kind === "room"}
    voiceEnabled={voiceConfig?.sttEnabled !== false}
    {...(voiceConfig?.language ? { voiceLang: voiceConfig.language } : {})}
    onSend={onSend} />;
  const mentionBar = roomMentions.length > 0 ? (
    <div className="mention-bar" aria-label="插入成员提及">
      <span>提及成员</span>
      {roomMentions.map((member) => {
        const bot = bots.find((b) => b.id === member.botId);
        return (
          <button
            type="button"
            key={member.botId}
            className={`mention-chip ${member.muted ? "is-muted" : ""}`}
            onClick={() => onMention(member.name)}
            onContextMenu={(event) => {
              if (!bot) return;
              event.preventDefault();
              setQuickMenu({ bot, member, x: event.clientX, y: event.clientY });
            }}
            title={`点击插入 @${member.name}${bot?.roleDescription ? ` · ${bot.roleDescription}` : ""}；右键打开静音/人设/记忆菜单`}
          >
            @{member.name}{member.muted ? (member.holdBacklogCount ? ` · 挂起(${member.holdBacklogCount})` : " · 挂起") : ""}
          </button>
        );
      })}
    </div>
  ) : null;
  const roomStack = useMemo(
    () => (room ? roomAvatarStack(room.members, bots, 4) : null),
    [room, bots],
  );
  const renderedMessageList = useMemo(
    () => (
      <div className="message-list">
        {messages.flatMap((message) => {
          const group = toolHistory.byAnchorMessageId.get(message.id);
          const turn = message.turnId ? turnsById[message.turnId] : undefined;
          const turnApprovals = message.role === "assistant" && message.turnId
            ? pendingByTurn.get(message.turnId) ?? []
            : [];
          if (shouldHideQueuedPlaceholder(message, turn, activeTurn, queuedTurnIdSet, group?.records.length ?? 0, turnApprovals.length)) {
            return [];
          }
          const sourceUserMsg = message.sourceMessageId ? userMessageById.get(message.sourceMessageId) : undefined;
          const userQueueState = message.role === "user"
            ? getUserMessageQueueState(message, turnsById, queuedTurns)
            : { queued: false, count: 0 };
          const rows = [
            <MessageItem
              message={message}
              sourceMessage={sourceUserMsg}
              bots={bots}
              engineModels={engine.models}
              key={`message-${message.id}`}
              trace={message.turnId ? traces[message.turnId] : undefined}
              turn={turn}
              approvalRecords={group?.records}
              pendingApprovals={turnApprovals}
              queued={Boolean((message.turnId && queuedTurnIdSet.has(message.turnId)) || userQueueState.queued)}
              queuedReplyCount={userQueueState.count}
              routeLabel={routeLabelForMessage(thread?.kind, message)}
              onOpenTrace={onOpenTrace}
              onExecutePlan={onExecutePlan}
              canEditFork={thread?.kind === "direct" && !running}
              onEditAndFork={onEditAndFork}
              onOpenChanges={onOpenChanges}
              onPreviewArtifact={onOpenPreview}
              threadKind={thread?.kind}
              onRecoverTurn={onRecoverTurn}
              recoveringTurnId={recoveringTurnId}
              turnReceipts={message.turnId && teamChanges ? teamChanges.filter((r) => r.turnId === message.turnId) : undefined}
              onUndoTeamChange={onUndoTeamChange}
              onReactMessage={onReactMessage}
              onPinMessage={onPinMessage}
              onSelectThread={onSelectThread}
              {...(voiceConfig?.language ? { voiceLang: voiceConfig.language } : {})}
            />,
          ];
          if (turnApprovals.length > 0) {
            rows.push(
              <div className="approval-list approval-list-inline" key={`approvals-${message.turnId}`}>
                {turnApprovals.map((approval) => (
                  <ApprovalCard approval={approval} key={approval.id} onDecision={onApprovalDecision} />
                ))}
              </div>,
            );
          }
          return rows;
        })}
      </div>
    ),
    [
      messages,
      bots,
      engine.models,
      traces,
      turnsById,
      toolHistory,
      pendingByTurn,
      queuedTurnIdSet,
      activeTurn,
      thread?.kind,
      running,
      recoveringTurnId,
      userMessageById,
      queuedTurns,
      onOpenTrace,
      onExecutePlan,
      onEditAndFork,
      onOpenChanges,
      onOpenPreview,
      onRecoverTurn,
      onApprovalDecision,
      teamChanges,
      onUndoTeamChange,
      onReactMessage,
      onPinMessage,
      onSelectThread,
    ],
  );

  const pendingTodos = autonomyData.todos.filter((item) => item.status === "pending" || item.status === "in_progress");
  const doneTodosCount = autonomyData.todos.filter((item) => item.status === "done").length;
  const directBudgetTripped = Boolean(
    thread
    && thread.kind !== "room"
    && !running
    && latestThreadTurn?.status === "failed"
    && latestThreadTurn.error
    && /(上限|熔断|TOKEN_BUDGET|COST_BUDGET|TOOL_CALL_LIMIT|MODEL_REQUEST_LIMIT)/i.test(latestThreadTurn.error),
  );
  const calmAutonomyStrip = (directBudgetTripped || pendingTodos.length > 0 || autonomyData.checkBacks.length > 0 || autonomyData.waits.length > 0) ? (
    <div className="calm-autonomy-strip" aria-label="后台自主跟踪状态">
      {directBudgetTripped && thread && (
        <span className="calm-autonomy-chip is-todo">
          <span>触发运行/预算保护</span>
          <button
            type="button"
            className="calm-chip-x"
            onClick={() => void api.raiseThreadBudget(thread.id).then(({ thread: updated }) => onThreadUpdated?.(updated))}
            title="追加当前机器人/会话额度并重置保护计数"
          >
            追加额度继续
          </button>
        </span>
      )}
      {pendingTodos.length > 0 && (
        <span
          className="calm-autonomy-chip is-todo"
          title={pendingTodos.map((t, i) => `${i + 1}. [${t.status}] ${t.text}`).join("\n")}
        >
          清单 {doneTodosCount}/{autonomyData.todos.length}
        </span>
      )}
      {autonomyData.checkBacks.map((cb) => (
        <span key={cb.id} className="calm-autonomy-chip">
          <Clock size={11} />
          <span>{new Date(cb.fireAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })} · {cb.reason.slice(0, 18)}</span>
          <button
            type="button"
            className="calm-chip-x"
            aria-label="取消预约回查"
            onClick={() => void api.cancelCheckBack(cb.id).then(() => {
              setAutonomyData((cur) => ({ ...cur, checkBacks: cur.checkBacks.filter((item) => item.id !== cb.id) }));
            })}
          >
            <X size={10} />
          </button>
        </span>
      ))}
      {autonomyData.waits.map((w) => (
        <span key={w.id} className="calm-autonomy-chip">
          <span>监听({w.kind}) · {w.prompt.slice(0, 16)}</span>
          <button
            type="button"
            className="calm-chip-x"
            aria-label="取消条件监听"
            onClick={() => void api.cancelWait(w.id).then(() => {
              setAutonomyData((cur) => ({ ...cur, waits: cur.waits.filter((item) => item.id !== w.id) }));
            })}
          >
            <X size={10} />
          </button>
        </span>
      ))}
    </div>
  ) : null;

  return (
    <main className={`chat-view ${empty ? "is-empty" : ""}`}>
      <ChatHeader
        headerRef={headerRef}
        thread={thread}
        room={room}
        bots={bots}
        roomStack={roomStack}
        threadBot={threadBot}
        headerBotName={headerBotName}
        headerBotSubtitle={headerBotSubtitle}
        headerAvatar={headerAvatar}
        activeBotId={activeTurn?.botId ?? threadBot?.id}
        activeBotMood={liveActivity.mood}
        activeStatusLabel={running ? liveActivity.label : undefined}
        desktop={desktop}
        daemon={daemon}
        onlineDaemonCount={onlineDaemonCount}
        activeSlots={activeSlots}
        executionLabel={executionLabel}
        sidebarOpen={sidebarOpen}
        contextOpen={contextOpen}
        running={running}
        historyLoading={historyLoading}
        activeGoalCount={activeGoalCount}
        approvalMode={approvalMode}
        onChangeApprovalMode={onChangeApprovalMode}
        headerMenu={headerMenu}
        setHeaderMenu={setHeaderMenu}
        runTriggerRef={runTriggerRef}
        moreTriggerRef={moreTriggerRef}
        cwdTriggerRef={cwdTriggerRef}
        cwdDraft={cwdDraft}
        setCwdDraft={setCwdDraft}
        cwdSaving={cwdSaving}
        setCwdSaving={setCwdSaving}
        engine={engine}
        effectiveModel={effectiveModel}
        modelLabel={modelLabel}
        providerLabel={providerLabel}
        modelOverridden={modelOverridden}
        botDefaultModel={botDefaultModel}
        botDefaultLabel={botDefaultLabel}
        modelUnavailableReason={modelUnavailableReason}
        engineUsage={engineUsage}
        engineUsageLoading={engineUsageLoading}
        engineUsageError={engineUsageError}
        onLoadEngineUsage={onLoadEngineUsage}
        effortOptions={effortOptions}
        effortValue={effortValue}
        effortCurrent={effortCurrent}
        effortLoading={effortLoading}
        effortNote={effortNote}
        effortError={effortError}
        onOpenSidebar={onOpenSidebar}
        onOpenMembers={onOpenMembers}
        onOpenGoals={onOpenGoals}
        onOpenChanges={onOpenChanges}
        onToggleContext={onToggleContext}
        artifactCount={artifactCount}
        previewOpen={previewOpen}
        onOpenPreview={onOpenPreview}
        onModelChange={onModelChange}
        onFollowBotModel={onFollowBotModel}
        onOpenProviders={onOpenProviders}
        onOpenApiKeys={onOpenApiKeys}
        onEffortChange={onEffortChange}
        onEffortRetry={onEffortRetry}
        onOpenSettings={onOpenSettings}
        onOpenGrants={onOpenGrants}
        onUpdateThreadCwd={onUpdateThreadCwd}
        onUpdateThreadRefDirs={onUpdateThreadRefDirs}
        onSelectTopic={onSelectTopic}
        onRoomUpdated={onRoomUpdated}
        onThreadUpdated={onThreadUpdated}
        onSelectThread={onSelectThread}
      />

      {room && thread?.kind === "room" && (
        <RoomChatControls
          key={room.id}
          room={room}
          bots={bots}
          activeTurn={activeTurn}
          latestTurn={latestThreadTurn}
          activeMessage={activeMessage}
          queuedTurns={queuedTurns}
          turnsById={turnsById}
          pendingApprovals={pendingApprovals}
          onRoomChange={(nextRoom) => onRoomUpdated?.(nextRoom)}
          onEditAnnouncement={() => onOpenMembers("群资料")}
          onJumpToApproval={jumpToApproval}
          onJumpToFailure={jumpToFailure}
        />
      )}

      {!engine.available && !directModel && !extraAcp && (
        <div className="engine-banner" role="status">
          <CircleAlert size={16} />
          <span>{engine.displayName} 引擎不可用{engine.reason ? `：${engine.reason}` : "。"}</span>
        </div>
      )}

      {modelUnavailable && (
        <div className="engine-banner engine-banner-api" role="status">
          <CircleAlert size={16} />
          <span>{modelUnavailableReason}</span>
          <button type="button" className="engine-banner-action" onClick={onOpenProviders ?? onOpenSettings}>前往设置</button>
        </div>
      )}

      {goal && (
        <button type="button" className={`goal-banner goal-banner-${goal.status}`} onClick={() => onOpenGoals(goal.id)} title="打开目标推进面板">
          <Route size={16} />
          <span className="goal-banner-title">{goal.title}</span>
          <span className="goal-banner-status">{goalLabels[goal.status]}</span>
          <span className="goal-banner-progress">
            {goal.steps.filter((step) => step.status === "completed").length}/{goal.steps.length} 步
          </span>
          {goal.blockReason && <span className="goal-banner-reason">{goal.blockReason}</span>}
        </button>
      )}

      <div
        className="chat-scroll"
        ref={scrollRef}
        onScroll={(event) => {
          const element = event.currentTarget;
          stickToBottomRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 96;
        }}
      >
        <div className="chat-column">
          {!historyLoading && !historyError && messages.some((m) => m.pinned) && (
            <div className="pinned-banner" aria-label="置顶消息列表">
              <Pin size={13} />
              <span>置顶重点</span>
              <div className="pinned-banner-chips">
                {messages.filter((m) => m.pinned).map((m) => (
                  <span key={m.id} className="pinned-chip-group">
                    <button
                      type="button"
                      className="pinned-jump-chip"
                      onClick={() => {
                        const el = scrollRef.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(m.id)}"]`);
                        if (el) { stickToBottomRef.current = false; el.scrollIntoView({ behavior: "smooth", block: "center" }); }
                      }}
                      title="跳转到该条置顶消息"
                    >
                      {m.text.replace(/\s+/g, " ").trim().slice(0, 36) || "消息片段"}
                    </button>
                    {onPinMessage && (
                      <button
                        type="button"
                        className="pinned-unpin-x"
                        aria-label="取消置顶该条消息"
                        title="取消置顶"
                        onClick={() => onPinMessage(m.id, false)}
                      >
                        <X size={11} />
                      </button>
                    )}
                  </span>
                ))}
              </div>
            </div>
          )}
          {!historyLoading && !historyError && toolHistory.orphan.length > 0 && (
            <ToolHistory
              records={toolHistory.orphan}
              expanded={expandedHistory.has(historyStateKey("__orphan__"))}
              onToggle={() => toggleHistory("__orphan__")}
              title="历史未归属工具记录"
              orphan
            />
          )}

          {historyLoading || historyError ? (
            <ChatHistoryLoadState historyLoading={historyLoading} historyError={historyError} onRetryHistory={onRetryHistory} />
          ) : messages.length === 0 ? (
            <ChatEmptyState
              threadKind={thread?.kind}
              focusedBot={focusedBot}
              engineModels={engine.models}
              browserEnabled={browserEnabled}
              onCreateBotThread={onCreateBotThread}
              onConfigureBot={onConfigureBot}
              mentionBar={mentionBar}
              runControls={runControls}
              composer={composer}
              onPrompt={onPrompt}
            />
          ) : (
            <>
              {renderedMessageList}
              {!running && thread?.quickStarts && thread.quickStarts.length > 0 && (
                <div className="room-quickstart-pills" aria-label="快捷起步建议">
                  {thread.quickStarts.map((item) => (
                    <button type="button" key={item} className="room-quickstart-pill" onClick={() => onPrompt(item)}>
                      {item}
                    </button>
                  ))}
                </div>
              )}
            </>
          )}

          {!historyLoading && !historyError && browserSession && onBrowserHitlAction && (
            <BrowserHitlInlineBar
              session={browserSession}
              onAction={onBrowserHitlAction}
              onOpenPreview={onOpenBrowserPreview}
            />
          )}
          {!historyLoading && !historyError && onAnswerQuestion && questions.length > 0 && (() => {
            const pendingQ = questions.filter((q) => q.status === "pending");
            const recentResolvedQ = questions.filter((q) => q.status !== "pending").slice(-1);
            const visibleQ = [...pendingQ, ...recentResolvedQ];
            if (visibleQ.length === 0) return null;
            return (
              <div className="ask-card-stack" aria-label="交互提问卡">
                {visibleQ.map((q) => {
                  const qBot = q.botId ? bots.find((b) => b.id === q.botId) : undefined;
                  return (
                    <AskCard
                      key={q.id}
                      question={q}
                      {...(qBot ? { bot: qBot } : {})}
                      onAnswer={onAnswerQuestion}
                    />
                  );
                })}
              </div>
            );
          })()}
          {!historyLoading && !historyError && (
            <ChatScrollStatusBanners
              queueBlockedTurn={queueBlockedTurn}
              queueResuming={queueResuming}
              interrupting={interrupting}
              onResumeQueue={onResumeQueue}
              onConfirmInterrupt={confirmInterrupt}
              showTurnStatus={false}
              turnStatus={turnStatus}
              turnLabel={turnLabels[turnStatus!]}
              activeTurn={activeTurn}
              activeTurnHasMessage={activeTurnHasMessage}
              pendingApprovals={pendingApprovals}
              inlineApprovalIds={inlineApprovalIds}
              onApprovalDecision={onApprovalDecision}
            />
          )}
        </div>
      </div>

      {!empty && <div className="composer-area">
        <div className="composer-inner">
          {runControls}
          {calmAutonomyStrip}
          {mentionBar}
          {composer}
        </div>
      </div>}
      {room && (
        <RoomMemberQuickMenu
          anchor={quickMenu}
          room={room}
          onClose={() => setQuickMenu(null)}
          onMention={onMention}
          onConfigureBot={(id) => onConfigureBot?.(id)}
          onSetupPersona={(id) => onOpenSetupWizard?.({ botId: id })}
          onToggleMute={(id, nextMuted) => onToggleMemberMute?.(id, nextMuted)}
          onOpenMemories={(id) => onOpenBotMemories?.(id)}
          onMakeCoordinator={onMakeCoordinator}
        />
      )}
    </main>
  );
}
