import { isolatedPanel } from "./isolatedPanel";
import { countRender } from "../shared/performance";
import type { Channel } from "../hooks/workspaceChannel";
import { useSyncExternalStore } from "react";
import { useVirtualMessages } from "../hooks/useVirtualMessages";
import type { MessageHistory } from "../hooks/messageHistory";
import { useStableHandler } from "../hooks/useStableHandler";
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
  indexMessageQueue,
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
import type { ComposerDraft } from "../hooks/composerDraft";
import { DraftComposer, type ComposerSlashAction } from "./Composer";
import { MessageItem } from "./MessageItem";
import { type ModelScope } from "./ModelPicker";
import { attributeToolHistory } from "./toolHistoryTurns";
import { roomAvatarStack, groupPendingApprovals, routeLabelForMessage } from "./uiLayout";

const ComposerPanel = isolatedPanel(DraftComposer);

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
  history: MessageHistory;
  thread: ThreadInfo | undefined;
  messageFeed: Channel<MessageInfo[]>;
  approvalFeed: Channel<ApprovalInfo[]>;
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
  draft: ComposerDraft;
  composerRef: RefObject<HTMLTextAreaElement | null>;
  composerAttachments: AttachmentInfo[];
  attaching: boolean;
  onAttachFiles: (files: File[]) => void;
  onRemoveAttachment: (attachmentId: string) => void;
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
  history,
  thread,
  messageFeed,
  approvalFeed,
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
  onOpenPreview: onOpenPreviewHandler,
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
  onApprovalDecision: onApprovalDecisionHandler,
  traces,
  onOpenTrace: onOpenTraceHandler,
  turnMode = "execute",
  onTurnModeChange,
  turbo,
  onTurboChange,
  boost,
  onBoostChange,
  onUpdateThreadCwd,
  onUpdateThreadRefDirs,
  onExecutePlan: onExecutePlanHandler,
  onEditAndFork: onEditAndForkHandler,
  onSteer,
  onInterruptAndSend,
  onAddGoalInstruction,
  onOpenChanges: onOpenChangesHandler,
  onRecoverTurn: onRecoverTurnHandler,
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
  onUndoTeamChange: onUndoTeamChangeHandler,
  onReactMessage: onReactMessageHandler,
  onPinMessage: onPinMessageHandler,
  onSelectThread: onSelectThreadHandler,
  questions = [],
  onAnswerQuestion,
  voiceConfig,
  onSlashAction,
  autonomyVersion = 0,
  onPrioritizeThread,
}: ChatViewProps) {
  countRender("ChatView");
  const messages = useSyncExternalStore(messageFeed.subscribe, messageFeed.get, messageFeed.get);
  const snapshot = useSyncExternalStore(messageFeed.subscribeSnapshot, messageFeed.getSnapshot, messageFeed.getSnapshot);
  // A stream may create a new placeholder before its first persisted snapshot.
  const structure = messages.length === snapshot.length ? snapshot : messages;
  const approvals = useSyncExternalStore(approvalFeed.subscribe, approvalFeed.get, approvalFeed.get);
  const onOpenPreview = useStableHandler(onOpenPreviewHandler);
  const onApprovalDecision = useStableHandler(onApprovalDecisionHandler);
  const onOpenTrace = useStableHandler(onOpenTraceHandler);
  const onExecutePlan = useStableHandler(onExecutePlanHandler);
  const onEditAndFork = useStableHandler(onEditAndForkHandler);
  const onOpenChanges = useStableHandler(onOpenChangesHandler);
  const onRecoverTurn = useStableHandler(onRecoverTurnHandler);
  const onUndoTeamChange = useStableHandler(onUndoTeamChangeHandler);
  const onReactMessage = useStableHandler(onReactMessageHandler);
  const onPinMessage = useStableHandler(onPinMessageHandler);
  const onSelectThread = useStableHandler(onSelectThreadHandler);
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
  const historyStatus = useSyncExternalStore(history.subscribe, history.get, history.get);
  const pinSummaries = useSyncExternalStore(history.subscribe, history.pins, history.pins);
  const pins = useMemo(() => {
    const index = new Map(pinSummaries.map(pin => [pin.id, pin]));
    for (const message of structure) {
      if (message.pinned) index.set(message.id, message);
      else index.delete(message.id);
    }
    return [...index.values()];
  }, [structure, pinSummaries]);
  const [pinTarget, setPinTarget] = useState<string | null>(null);
  const historyStateKey = (turnId: string) => `${historyThreadKey}:${turnId}`;

  useEffect(() => {
    stickToBottomRef.current = true;
    setPinTarget(null);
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

  // Observe geometry, not every token. A same-line edit needs no scroll work.
  useEffect(() => {
    const viewport = scrollRef.current;
    const column = viewport?.firstElementChild;
    if (!viewport || !column || typeof ResizeObserver === "undefined") return;
    let frame: number | undefined;
    const follow = () => {
      if (!stickToBottomRef.current || frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        if (stickToBottomRef.current) viewport.scrollTop = viewport.scrollHeight;
      });
    };
    const observer = new ResizeObserver(follow);
    observer.observe(column);
    observer.observe(viewport);
    follow();
    return () => {
      observer.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [thread?.id, historyLoading, historyError]);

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
  const assistantByTurn = useMemo(() => {
    const index = new Map<string, MessageInfo>();
    for (const row of messages) {
      if (row.role === "assistant" && row.turnId && !index.has(row.turnId)) index.set(row.turnId, row);
    }
    return index;
  }, [messages]);
  const pendingApprovals = useMemo(() => approvals.filter((approval) => approval.status === "pending"), [approvals]);
  const approvalById = useMemo(() => new Map(pendingApprovals.map(a => [a.id, a])), [pendingApprovals]);
  const { byTurn: pendingByTurn, inlineIds: inlineApprovalIds } = useMemo(
    () => groupPendingApprovals(pendingApprovals, structure),
    [pendingApprovals, structure],
  );
  const toolHistory = useMemo(() => attributeToolHistory(structure, approvals), [structure, approvals]);
  const meta = computeChatHeaderMeta({ thread, room, focusedBot, bots, engine, daemon, goal });
  const {
    threadBot, effectiveModel, selectedModelMeta, directModel, extraAcp,
    modelUnavailable, modelUnavailableReason, modelOverridden, botDefaultModel, botDefaultLabel,
    headerBotName, headerBotSubtitle, headerAvatar, modelLabel, providerLabel,
    onlineDaemonCount, activeSlots, executionLabel,
  } = meta;

  const promptHistory = useMemo(
    () => structure.filter((item) => item.role === "user" && item.text.trim()).map((item) => item.text),
    [structure],
  );
  const userMessageById = useMemo(
    () => new Map(structure.filter((item) => item.role === "user").map((item) => [item.id, item])),
    [structure],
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
  const activeMessage = activeTurn ? assistantByTurn.get(activeTurn.id) : undefined;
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
      void onAddGoalInstruction?.(draft.get().trim());
      return;
    }
    if (modeToRun === "steer") {
      void onSteer?.(draft.get().trim());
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

  const displayRows = useMemo(() => messages.filter(message => {
    const turn = message.turnId ? turnsById[message.turnId] : undefined;
    return !shouldHideQueuedPlaceholder(message, turn, activeTurn, queuedTurnIdSet,
      toolHistory.byAnchorMessageId.get(message.id)?.records.length ?? 0,
      message.role === "assistant" && message.turnId ? pendingByTurn.get(message.turnId)?.length ?? 0 : 0);
  }), [messages, turnsById, activeTurn, queuedTurnIdSet, toolHistory, pendingByTurn]);
  const virtual = useVirtualMessages(displayRows, historyThreadKey, scrollRef, stickToBottomRef);
  const findRow = (selector: string, id?: string) => {
    const find = () => scrollRef.current?.querySelector<HTMLElement>(selector);
    if (!find() && id) virtual.mount(id);
    return find();
  };
  useEffect(() => {
    if (!pinTarget || historyStatus === "loading") return;
    if (!displayRows.some(row => row.id === pinTarget)) {
      if (historyStatus === "ready") void history.previous();
      else setPinTarget(null);
      return;
    }
    const frame = requestAnimationFrame(() => {
      const el = findRow('[data-message-id="' + CSS.escape(pinTarget) + '"]', pinTarget);
      if (el) {
        stickToBottomRef.current = false;
        el.scrollIntoView({ block: "center" });
      }
      setPinTarget(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [pinTarget, historyStatus, history, displayRows]);
  const jumpToApproval = (approvalId: string) => {
    const turn = approvalById.get(approvalId)?.turnId;
    const el = findRow('[data-approval-id="' + CSS.escape(approvalId) + '"]', turn ? assistantByTurn.get(turn)?.id : undefined);
    if (el) {
      stickToBottomRef.current = false;
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  };
  const jumpToFailure = (turnId: string) => {
    const el = findRow('[data-turn-id="' + CSS.escape(turnId) + '"]', assistantByTurn.get(turnId)?.id);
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
  const routePending = useRef(false);
  const fileKey=composerAttachments.map(file=>file.id).join(",");
  const sendState = useRef({ thread: historyThreadKey, onSend, running, sending, fileKey, attaching, effectiveModel });
  sendState.current = {thread:historyThreadKey,onSend,running,sending,fileKey,attaching,effectiveModel};
  useEffect(()=>{sendState.current.thread=historyThreadKey;return ()=>{sendState.current.thread="";};},[historyThreadKey]);
  const sendRouted = useStableHandler(async () => {
    if (routePending.current) return;
    const key = "zoo.route."+historyThreadKey;
    if (!historyThreadKey || running || sending || sessionStorage.getItem(key)!=="yes") return onSend();
    routePending.current=true;
    const text=draft.get();
    const valid=()=>sendState.current.thread===historyThreadKey && !sendState.current.running && !sendState.current.sending && !sendState.current.attaching && sendState.current.fileKey===fileKey && text===draft.get();
    try {
      const {chooseModel}=await import("../shared/workbench");
      const stats=JSON.parse(sessionStorage.getItem(key+".stats")??"{}");
      const current=engine.models.find(m=>m.id===effectiveModel);
      const pool=engine.models.filter(m=>current && m.provider===current.provider && m.apiProfileId===current.apiProfileId && m.engine===current.engine);
      const best=chooseModel(pool,text,composerAttachments.length>0,stats);
      if(!valid())return;
      if(best && best.id!==effectiveModel){
        await onModelChange(best.id,"thread");
        for(let i=0;valid()&&sendState.current.effectiveModel!==best.id&&i<25;i++) await new Promise(resolve=>setTimeout(resolve,40));
        if(sendState.current.effectiveModel!==best.id)return;
      }
      if(valid())sendState.current.onSend();
    }catch(err){console.warn("模型路由未完成，草稿已保留",err);}
    finally {routePending.current=false;}
  });
  const changeBenchModel = useStableHandler(onModelChange);
  const bench = useMemo(() => ({ latest: () => messageFeed.get().slice().reverse().find(m=>m.role==="assistant" && !m.streaming)?.text, thread: historyThreadKey, models: engine.models, select: onSelectThread, change: changeBenchModel }), [historyThreadKey, engine.models, onSelectThread, changeBenchModel, messageFeed]);
  const composerModelSettings = useMemo(() => effectiveModel ? ({
    models: engine.models, value: effectiveModel, defaultModel: engine.defaultModel, unavailableGroups: engine.unavailableModelGroups,
    effortOptions, effortValue, effortCurrent, effortLoading, effortNote, effortError, onModelChange, onEffortChange, onEffortRetry, onOpenProviders,
  }) : undefined, [engine.models, engine.defaultModel, engine.unavailableModelGroups, effectiveModel, effortOptions, effortValue, effortCurrent, effortLoading, effortNote, effortError, onModelChange, onEffortChange, onEffortRetry, onOpenProviders]);
  const composer = <ComposerPanel modelSettings={composerModelSettings} bench={bench} ref={composerRef} draft={draft} disabled={historyLoading || (goalActive && !goalSteerAvailable)}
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
    onAttachFiles={onAttachFiles} onRemoveAttachment={onRemoveAttachment}
    onOpenSetupWizard={(seed) => onOpenSetupWizard?.({ seed })}
    {...(onSlashAction ? { onSlashAction } : {})}
    isRoom={thread?.kind === "room"}
    voiceEnabled={voiceConfig?.sttEnabled !== false}
    {...(voiceConfig?.language ? { voiceLang: voiceConfig.language } : {})}
    onSend={sendRouted} />;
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
  const queueFor = useMemo(() => indexMessageQueue(turnsById, queuedTurns), [turnsById, queuedTurns]);
  const receiptsByTurn = useMemo(() => {
    const map = new Map<string, TeamChangeReceiptInfo[]>();
    for (const receipt of teamChanges ?? []) {
      if (!receipt.turnId) continue;
      const group = map.get(receipt.turnId) ?? [];
      group.push(receipt);
      map.set(receipt.turnId, group);
    }
    return map;
  }, [teamChanges]);
  const renderedMessageList = useMemo(
    () => (
      <div>
        {historyStatus !== "idle" && (
          <button type="button" className="history-more" disabled={historyStatus === "loading"} onClick={() => void history.previous()}>
            {historyStatus === "loading" ? "\u52a0\u8f7d\u4e2d..." : historyStatus === "error" ? "\u91cd\u8bd5" : "\u67e5\u770b\u66f4\u65e9\u6d88\u606f"}
          </button>
        )}
        <div ref={virtual.list} className="message-list virtual-rows" style={{ paddingTop: virtual.before, paddingBottom: virtual.after }}>
        {displayRows.slice(virtual.start, virtual.end).map((message) => {
          const group = toolHistory.byAnchorMessageId.get(message.id);
          const turn = message.turnId ? turnsById[message.turnId] : undefined;
          const turnApprovals = message.role === "assistant" && message.turnId
            ? pendingByTurn.get(message.turnId) ?? []
            : [];
          const sourceUserMsg = message.sourceMessageId ? userMessageById.get(message.sourceMessageId) : undefined;
          const userQueueState = message.role === "user"
            ? queueFor(message)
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
              turnReceipts={message.turnId ? receiptsByTurn.get(message.turnId) : undefined}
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
          return <div key={message.id} data-row={message.id}>{rows}</div>;
        })}
        </div>
      </div>
    ),
    [
      messages,
      displayRows, history, historyStatus, virtual.list, virtual.start, virtual.end, virtual.before, virtual.after,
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
      receiptsByTurn,
      queueFor,
      onUndoTeamChange,
      onReactMessage,
      onPinMessage,
      onSelectThread,
      voiceConfig?.language,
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
          const nearBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 96;
          stickToBottomRef.current = nearBottom;
          virtual.schedule();
          if (!nearBottom && element.scrollTop < 60 && historyStatus === "ready") void history.previous();
        }}
      >
        <div className="chat-column">
          {!historyLoading && !historyError && pins.length > 0 && (
            <div className="pinned-banner" aria-label="置顶消息列表">
              <Pin size={13} />
              <span>置顶重点</span>
              <div className="pinned-banner-chips">
                {pins.map((m) => (
                  <span key={m.id} className="pinned-chip-group">
                    <button
                      type="button"
                      className="pinned-jump-chip"
                      onClick={() => setPinTarget(m.id)}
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
          {!historyLoading && !historyError && historyStatus === "idle" && toolHistory.orphan.length > 0 && (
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
