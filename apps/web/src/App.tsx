import { countRender } from "./shared/performance";
import { isolatedPanel } from "./components/isolatedPanel";
import { useSyncExternalStore, type ComponentProps } from "react";
import type { Channel } from "./hooks/workspaceChannel";
import { CircleAlert, LoaderCircle, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, readableError } from "./shared/api";
import { isOngoing, upsertThread, type ToastState, type ToastTone } from "./shared/storeHelpers";
import { useAsterStore } from "./hooks/useAsterStore";
import { useThreadActions } from "./hooks/useThreadActions";
import { createComposerDraft } from "./hooks/composerDraft";
import { useTurnActions } from "./hooks/useTurnActions";
import { AsterMark } from "./components/AsterMark";
import { ChatView } from "./components/ChatView";
import type { ComposerSlashAction } from "./components/Composer";
import { CommandPalette } from "./components/CommandPalette";
import { OverviewHubModal } from "./components/OverviewHubModal";
import { AboutAndDreamModal } from "./components/AboutAndDreamModal";
import { PinnedAppsModal } from "./components/PinnedAppsModal";
import { collectAttentionItems } from "./components/chat/chatStatus";
import { botMood } from "./components/BotFace";
import { BotRail } from "./components/BotRail";
import { ArtifactPreviewDrawer, type RightDrawerTab } from "./components/ArtifactPreviewDrawer";
import type { BrowserHitlAction } from "./components/BrowserPreviewPane";
import { extractArtifactsFromMessages, type ArtifactItem } from "./components/artifacts";
import type { RoomDrawerTab } from "./components/RoomMembersDrawer";
import { type SectionId } from "./components/SettingsDialog";
import { isOnboardingDone } from "./components/OnboardingWizard";
import { applyAppearancePrefs, loadAppearancePrefs, resolveEffectiveTheme, saveAppearancePrefs } from "./components/settingsPrefs";
import { Sidebar } from "./components/Sidebar";
import { PaneDivider } from "./components/PaneDivider";
import { useWorkspaceLayout } from "./hooks/useWorkspaceLayout";
import { usePinnedRailBots } from "./hooks/usePinnedRailBots";
import { WorkspaceModals } from "./components/WorkspaceModals";
import { SourceBadge } from "./components/SourceBadge";
import { activeGoalCount, contextBrowserEnabled } from "./components/uiLayout";
import type { Bootstrap, BrowserConfig, BrowserRemoteInputAction, EngineUsageInfo, TurnMode } from "./shared/types";

const RailPanel = isolatedPanel(BotRail);
const ChatPanel = isolatedPanel(ChatView);
const ThreadPanel = isolatedPanel(function ThreadPanel({ feed, ...props }: Omit<ComponentProps<typeof Sidebar>, "threads"> & {
  feed: Channel<ComponentProps<typeof Sidebar>["threads"]>;
}) {
  const threads = useSyncExternalStore(feed.subscribe, feed.get, feed.get);
  return <Sidebar {...props} threads={threads} />;
});
type ModalProps = ComponentProps<typeof WorkspaceModals>;
const TaskPanels = isolatedPanel(function TaskPanels({ goalsFeed, routinesFeed, ...props }: Omit<ModalProps, "goals" | "routines"> & {
  goalsFeed: Channel<ModalProps["goals"]>;
  routinesFeed: Channel<ModalProps["routines"]>;
}) {
  const goals = useSyncExternalStore(goalsFeed.subscribe, goalsFeed.get, goalsFeed.get);
  const routines = useSyncExternalStore(routinesFeed.subscribe, routinesFeed.get, routinesFeed.get);
  return <WorkspaceModals {...props} goals={goals} routines={routines} />;
});

export default function App() {
  countRender("App");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SectionId | null>(null);
  const [engineUsage, setEngineUsage] = useState<EngineUsageInfo | null | undefined>(undefined);
  const [engineUsageLoading, setEngineUsageLoading] = useState(false);
  const [engineUsageError, setEngineUsageError] = useState("");
  const usageRequestPending = useRef(false);
  const [traceTurnId, setTraceTurnId] = useState<string | null>(null);
  const [goalsOpen, setGoalsOpen] = useState(false);
  const [focusedGoalId, setFocusedGoalId] = useState<string | null>(null);
  const [memoriesOpen, setMemoriesOpen] = useState(false);
  const [routinesOpen, setRoutinesOpen] = useState(false);
  const [inboxOpen, setInboxOpen] = useState(false);
  const [changesState, setChangesState] = useState<{ open: boolean; initialFile?: string | null }>({ open: false });
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [externalSessionsOpen, setExternalSessionsOpen] = useState(false);
  const [cmdPaletteOpen, setCmdPaletteOpen] = useState(false);
  const [overviewHubState, setOverviewHubState] = useState<{ open: boolean; tab: "overview" | "digest" }>({ open: false, tab: "overview" });
  const [aboutDreamState, setAboutDreamState] = useState<{ open: boolean; tab: "profile" | "dream" }>({ open: false, tab: "profile" });
  const [pinnedAppsOpen, setPinnedAppsOpen] = useState(false);
  const [turnMode, setTurnMode] = useState<TurnMode>("execute");
  const [turboScope, setTurboScope] = useState("");
  const [newRoomOpen, setNewRoomOpen] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const [membersTab, setMembersTab] = useState<RoomDrawerTab>("群资料");
  const [botsOpen, setBotsOpen] = useState(false);
  const [focusedBotId, setFocusedBotId] = useState<string | null>(null);
  const [focusedMemoryBotId, setFocusedMemoryBotId] = useState<string | null>(null);
  const [setupModal, setSetupModal] = useState<{ open: boolean; botId?: string | null; seed?: string; name?: string }>({ open: false });
  const [preferredBotId, setPreferredBotId] = useState("");
  const [railBotId, setRailBotId] = useState("");
  const [contextOpen, setContextOpen] = useState(false);
  const [rightTab, setRightTab] = useState<RightDrawerTab>("context");
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(null);
  const [rightExpanded, setRightExpanded] = useState(false);
  const workspaceLayout = useWorkspaceLayout(contextOpen);
  const [loginToken, setLoginToken] = useState("");
  const [draft] = useState(createComposerDraft);
  const setDraft = draft.set;
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [toast, setToast] = useState<ToastState | null>(null);

  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const onResetComposerRef = useRef<() => void>(() => {});
  const onFirstBootstrapRef = useRef<(data: Bootstrap) => void>((data) => {
    if (!isOnboardingDone() && (!data.engine.available || !data.daemon.online)) {
      setOnboardingOpen(true);
    }
  });

  const notify = useCallback((message: string, tone?: ToastTone) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ id: Date.now(), message, tone });
    toastTimerRef.current = setTimeout(() => setToast(null), 4500);
  }, []);

  useEffect(() => () => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
  }, []);

  const store = useAsterStore({ notify, onResetComposerRef, onFirstBootstrapRef });
  const {
    bot, setBot, bots, setBots, rooms, setRooms, engine, desktopInfo, daemon,
    threads, setThreads, activeThreadId, messages, setMessages, messageFeed, approvalFeed, setApprovals, threadsFeed, goalsFeed, routinesFeed,
    approvalGrants, setApprovalGrants, approvalAudits, setApprovalAudits,
    activeTurn, setActiveTurn, queuedTurns, setQueuedTurns, queueBlockedTurn, setQueueBlockedTurn,
    turnsById, setTurnsById, setRoutines, settings, goals, setGoals, memories, setMemories,
    savedPlans, setSavedPlans, questions, setQuestions, pinnedApps, setPinnedApps, userProfile, setUserProfile,
    teamChanges, setTeamChanges, browserSessions,
    traces, traceErrors, setTraceErrors, inboxSummary, pendingApprovalsAll, attentionTurns, deletedMemoryIds, setDeletedMemoryIds, autonomyVersion,
    needsLogin, bootstrapLoading, bootstrapError, setBootstrapError, history, historyLoading, historyError,
    activeThreadIdRef, composerEpochRef, pendingSendRef, queuedTurnsRef, turnsByIdRef,
    loadTrace, applySettings, loadBootstrap, selectThread, clearActiveThread,
  } = store;

  const activeThread = useMemo(
    () => threads.find((thread) => thread.id === activeThreadId),
    [threads, activeThreadId],
  );
  const focusedBot = useMemo(
    () => (!activeThread && railBotId ? bots.find((item) => item.id === railBotId) : undefined),
    [activeThread, railBotId, bots],
  );
  const activeBot = useMemo(() => {
    if (activeThread) {
      return bots.find((item) => item.id === activeThread.botId)
        ?? (bot && bot.id === activeThread.botId ? bot : undefined)
        ?? { id: activeThread.botId, name: "未知机器人", instructions: "", model: engine?.defaultModel ?? "" };
    }
    if (railBotId) {
      const target = bots.find((item) => item.id === railBotId);
      if (target) return target;
    }
    return bots.find((item) => item.system) ?? bots[0] ?? bot;
  }, [activeThread, bots, bot, railBotId, engine?.defaultModel]);

  const effectiveModel = activeThread?.followsBotModel === false
    ? (activeThread.modelOverride || activeThread.effectiveModel || activeThread.model || engine?.defaultModel || "")
    : (activeBot?.model || activeThread?.effectiveModel || engine?.defaultModel || "");

  const threadActions = useThreadActions({
    activeThread,
    activeBot,
    effectiveModel,
    engine,
    rooms,
    threads,
    activeThreadIdRef,
    composerEpochRef,
    selectThread,
    loadBootstrap,
    setThreads,
    setBots,
    setBot,
    setGoals,
    setSidebarOpen,
    notify,
  });

  const currentTurboScope = activeThread && JSON.stringify([
    activeThread.id, activeThread.cwd, effectiveModel, daemon.deviceId, daemon.cwd,
  ]);
  const turbo = Boolean(currentTurboScope && currentTurboScope === turboScope);
  useEffect(() => {
    setTurboScope((selected) => selected === currentTurboScope ? selected : "");
  }, [currentTurboScope]);
  const turnActions = useTurnActions({
    activeThread,
    activeBot,
    effectiveModel,
    engine,
    turnMode,
    turbo,
    draft,
    composerAttachments: threadActions.composerAttachments,
    setComposerAttachments: threadActions.setComposerAttachments,
    messages,
    goals,
    activeThreadIdRef,
    composerEpochRef,
    pendingSendRef,
    queuedTurnsRef,
    turnsByIdRef,
    setMessages,
    setTurnsById,
    setQueuedTurns,
    setActiveTurn,
    setQueueBlockedTurn,
    setThreads,
    setGoals,
    setApprovals,
    setApprovalGrants,
    setApprovalAudits,
    ensureDirectThread: async () => {
      const targetBotId = railBotId || preferredBotId || activeBot?.id;
      const created = await threadActions.createThread(targetBotId || undefined);
      return created?.id;
    },
    loadBootstrap,
    notify,
  });

  const turnActionsRef = useRef(turnActions);
  turnActionsRef.current = turnActions;
  onResetComposerRef.current = () => {
    setTurboScope("");
    setDraft("");
    setTraceTurnId(null);
    threadActions.resetThreadAttachments();
    turnActions.setSending(false);
  };

  useEffect(() => {
    const syncTheme = () => applyAppearancePrefs(loadAppearancePrefs());
    syncTheme();
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia("(prefers-color-scheme: light)");
    mql.addEventListener("change", syncTheme);
    return () => mql.removeEventListener("change", syncTheme);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setCmdPaletteOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // 手机/窄屏支持左边缘右滑打开侧栏、侧栏内左滑关闭，贴近原生 App 抽屉体验。
  useEffect(() => {
    if (typeof window === "undefined") return;
    let startX = 0;
    let startY = 0;
    let tracking = false;
    const onTouchStart = (ev: TouchEvent) => {
      if (window.innerWidth > 900 || ev.touches.length !== 1) return;
      const touch = ev.touches[0]!;
      startX = touch.clientX;
      startY = touch.clientY;
      tracking = sidebarOpen || startX <= 28;
    };
    const onTouchEnd = (ev: TouchEvent) => {
      if (!tracking || ev.changedTouches.length === 0) return;
      tracking = false;
      const touch = ev.changedTouches[0]!;
      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;
      if (Math.abs(dx) < 56 || Math.abs(dx) < Math.abs(dy) * 1.4) return;
      if (!sidebarOpen && startX <= 28 && dx > 0) setSidebarOpen(true);
      else if (sidebarOpen && dx < 0) setSidebarOpen(false);
    };
    window.addEventListener("touchstart", onTouchStart, { passive: true });
    window.addEventListener("touchend", onTouchEnd, { passive: true });
    return () => {
      window.removeEventListener("touchstart", onTouchStart);
      window.removeEventListener("touchend", onTouchEnd);
    };
  }, [sidebarOpen]);

  const handleAnswerQuestion = useCallback(async (
    questionId: string,
    payload: { selectedOptions?: string[]; customText?: string; dismiss?: boolean },
  ) => {
    const res = await api.answerQuestion(questionId, payload);
    setQuestions((cur) => cur.map((q) => (q.id === res.question.id ? res.question : q)));
    notify(payload.dismiss ? "已跳过提问，伙伴将按推荐方案继续" : "已提交你的选择");
  }, [notify, setQuestions]);

  const handlePinApp = useCallback(async (artifact: ArtifactItem, threadId?: string) => {
    const appKind = artifact.language === "svg"
      ? "svg"
      : artifact.language === "mermaid"
        ? "mermaid"
        : artifact.kind === "markdown"
          ? "markdown"
          : "html";
    const res = await api.createPinnedApp({
      title: artifact.title.slice(0, 80),
      kind: appKind,
      code: artifact.content,
      ...(threadId ? { sourceThreadId: threadId } : {}),
      sourceMessageId: artifact.messageId,
    });
    setPinnedApps((cur) => [res.app, ...cur.filter((a) => a.id !== res.app.id)]);
    notify(`已固定为小应用「${res.app.title}」`);
  }, [notify, setPinnedApps]);

  const handleToggleTheme = useCallback(() => {
    const prefs = loadAppearancePrefs();
    const prefersLight = typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: light)").matches
      : true;
    const effective = resolveEffectiveTheme(prefs.theme, prefersLight);
    const next = { ...prefs, theme: effective === "dark" ? "light" as const : "dark" as const };
    saveAppearancePrefs(next);
    applyAppearancePrefs(next);
  }, []);

  useEffect(() => {
    if (preferredBotId && !bots.some((item) => item.id === preferredBotId)) setPreferredBotId("");
    if (railBotId && !bots.some((item) => item.id === railBotId)) setRailBotId("");
  }, [bots, preferredBotId, railBotId]);

  const openMembersDrawer = useCallback((initialTab: RoomDrawerTab = "群资料") => {
    setMembersTab(initialTab);
    setMembersOpen(true);
  }, []);

  useEffect(() => {
    setMembersOpen(false);
    setMembersTab("群资料");
  }, [activeThreadId]);

  const closeContext = useCallback(() => setContextOpen(false), []);
  const toggleContextTab = useCallback(() => {
    setContextOpen((open) => {
      if (open && rightTab !== "context") {
        setRightTab("context");
        return true;
      }
      setRightTab("context");
      return !open;
    });
  }, [rightTab]);
  const openArtifactPreview = useCallback((artifactId?: string) => {
    if (artifactId) setSelectedArtifactId(artifactId);
    setRightTab("preview");
    setContextOpen(true);
  }, []);
  const handleBrowserHitlAction = useCallback(async (
    pauseId: string,
    turnId: string,
    action: BrowserHitlAction,
  ) => {
    try {
      await api.decideBrowserHitl(pauseId, turnId, action);
      if (action === "open_visible") {
        notify("已在本机打开可见浏览器窗口，请完成登录或验证后点击「接管完成，继续」");
      } else if (action === "resume") {
        notify("已通知受控浏览器继续执行");
      } else {
        notify("已停止受控浏览器任务");
      }
    } catch (reason) {
      notify(readableError(reason));
    }
  }, [notify]);
  const openSettings = useCallback((section?: SectionId) => {
    setSettingsSection(section ?? null);
    setSettingsOpen(true);
    setSidebarOpen(false);
  }, []);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);

  const loadEngineUsage = useCallback(async () => {
    if (usageRequestPending.current) return;
    usageRequestPending.current = true;
    setEngineUsageLoading(true);
    setEngineUsageError("");
    try {
      const { usage } = await api.engineUsage();
      setEngineUsage(usage);
    } catch (error) {
      setEngineUsageError(readableError(error, "无法读取用量，请重试。"));
    } finally {
      usageRequestPending.current = false;
      setEngineUsageLoading(false);
    }
  }, []);

  const pickRailBot = useCallback((botId: string, threadId?: string) => {
    setRailBotId(botId);
    setPreferredBotId(botId);
    if (threadId) {
      void selectThread(threadId);
    } else {
      const cur = activeThreadIdRef.current ? threads.find((item) => item.id === activeThreadIdRef.current) : undefined;
      if (!cur || cur.kind !== "direct" || cur.botId !== botId) {
        clearActiveThread();
      }
    }
  }, [activeThreadIdRef, clearActiveThread, selectThread, threads]);

  const clearBotScope = useCallback(() => {
    setRailBotId("");
    setPreferredBotId("");
  }, []);

  const executePlanFromMessage = useCallback((planText: string, messageId: string) => {
    setTurnMode("execute");
    setTurboScope("");
    setDraft(`请执行以下方案（来源消息：${messageId}）：\n\n${planText}`);
    requestAnimationFrame(() => composerRef.current?.focus());
  }, []);

  const fillPrompt = useCallback((prompt: string) => {
    setDraft(prompt);
    requestAnimationFrame(() => {
      composerRef.current?.focus();
      const length = composerRef.current?.value.length ?? 0;
      composerRef.current?.setSelectionRange(length, length);
    });
  }, []);

  const appendMention = useCallback((name: string) => {
    setDraft((current) => {
      const prefix = current && !/\s$/.test(current) ? `${current} ` : current;
      return `${prefix}@${name} `;
    });
    requestAnimationFrame(() => composerRef.current?.focus());
  }, []);

  const openTrace = useCallback((turnId: string) => {
    setTraceTurnId(turnId);
    setTraceErrors((current) => {
      if (!(turnId in current)) return current;
      const next = { ...current };
      delete next[turnId];
      return next;
    });
    const threadId = activeThreadIdRef.current;
    if (threadId) void loadTrace(threadId, turnId);
  }, [activeThreadIdRef, loadTrace, setTraceErrors]);

  const closeTrace = useCallback(() => setTraceTurnId(null), []);
  const retryTrace = useCallback(() => {
    if (traceTurnId && activeThreadId) void loadTrace(activeThreadId, traceTurnId);
  }, [activeThreadId, loadTrace, traceTurnId]);
  const openChanges = useCallback((filePath?: string) => {
    setChangesState({ open: true, initialFile: filePath ?? null });
  }, []);
  const recoverTurn = useCallback((turnId: string) => {
    void turnActionsRef.current.recoverTurn(turnId);
  }, []);

  const activeRoom = useMemo(
    () => (activeThread?.roomId ? rooms.find((room) => room.id === activeThread.roomId) : undefined),
    [rooms, activeThread?.roomId],
  );
  const roomMentions = useMemo(() => {
    if (!activeRoom) return [];
    const botMap = new Map(bots.map((item) => [item.id, item]));
    const seen = new Set<string>();
    return activeRoom.members
      .filter((member) => {
        if (member.removedAt || seen.has(member.botId)) return false;
        seen.add(member.botId);
        return true;
      })
      .map((member) => {
        const latest = botMap.get(member.botId);
        return latest ? { ...member, name: latest.name, model: latest.model } : member;
      });
  }, [activeRoom, bots]);

  const activeGoal = useMemo(
    () => goals.find((goal) => goal.threadId === activeThreadId && !["completed", "failed", "cancelled"].includes(goal.status))
      ?? goals.find((goal) => goal.threadId === activeThreadId),
    [goals, activeThreadId],
  );
  const threadArtifacts = useMemo(() => extractArtifactsFromMessages(messages), [messages]);
  const sidebarAttentionItems = useMemo(() => collectAttentionItems({
    pendingApprovals: pendingApprovalsAll,
    attentionTurns,
    rooms,
    threads,
    goals,
    bots,
  }), [pendingApprovalsAll, attentionTurns, rooms, threads, goals, bots]);
  const browserScopeId = activeThreadId ?? "__default__";
  const activeBrowserSession = browserSessions[browserScopeId];
  const lastBrowserPauseRef = useRef<string | null>(null);
  const lastBrowserTurnRef = useRef<string | null>(null);
  const handleBrowserRemoteInteract = useCallback(async (input: BrowserRemoteInputAction) => {
    try {
      await api.interactBrowserSession({
        ...(activeBrowserSession?.turnId ? { turnId: activeBrowserSession.turnId } : {}),
        threadId: browserScopeId,
        input,
      });
      if (input.kind === "open_visible") {
        notify("已在本机弹出可见浏览器窗口，可直接继续操作或登录");
      }
    } catch (reason) {
      const silent =
        input.kind === "resize" || (input.kind === "pointer" && input.action === "move");
      if (!silent) {
        notify(readableError(reason));
      }
    }
  }, [activeBrowserSession?.turnId, browserScopeId, notify]);
  const handleUpdateBrowserConfig = useCallback(async (cfg: BrowserConfig) => {
    const res = await api.updateBrowserConfig(cfg);
    applySettings(res.settings, res.engine);
    notify(
      cfg.profileMode === "space"
        ? `已切换到持久登录空间 Space(${cfg.spaceId || "default"})`
        : cfg.profileMode === "cdp"
          ? `已切换为外接本机 CDP (${cfg.cdpUrl})`
          : "已切换为无痕隔离浏览模式",
    );
  }, [applySettings, notify]);

  useEffect(() => {
    if (!activeBrowserSession) return;
    if (activeBrowserSession.status === "waiting_human" && activeBrowserSession.pauseId) {
      if (lastBrowserPauseRef.current !== activeBrowserSession.pauseId) {
        lastBrowserPauseRef.current = activeBrowserSession.pauseId;
        setRightTab("browser");
        setContextOpen(true);
      }
      return;
    }
    if (activeBrowserSession.status === "running" && lastBrowserTurnRef.current !== activeBrowserSession.turnId) {
      lastBrowserTurnRef.current = activeBrowserSession.turnId;
      setRightTab("browser");
      setContextOpen(true);
    }
  }, [activeBrowserSession]);

  const railPins = usePinnedRailBots({
    bots,
    threads,
    activeThreadId,
    focusedBotId: railBotId || undefined,
    preferredBotId,
  });

  const effortState = threadActions.effortsByModel[effectiveModel];
  const effortCatalog = engine?.models.find((item) => item.id === effectiveModel);
  const effortOptions = effortCatalog?.efforts ?? effortState?.options ?? [];
  const effortCurrent = effortState?.current ?? effortCatalog?.effortDefault;
  const effortLoading = effortState?.loading === true;
  const effortNote = effortState?.error ?? (effortOptions.length === 0 ? "该模型未提供推理档位，或首次探测尚未完成。" : undefined);
  const running = isOngoing(activeTurn) || queuedTurns.length > 0 || Boolean(activeThread?.activeTurnId);

  if (bootstrapLoading && !engine) {
    return (
      <div className="startup-screen">
        <div className="startup-source"><SourceBadge desktop={desktopInfo} /></div>
        <AsterMark size={52} />
        <div className="startup-wordmark">Zoo World</div>
        <div className="startup-status"><LoaderCircle className="spin" size={17} /> 正在连接你的多智能体世界…</div>
      </div>
    );
  }

  if (!engine || !bot) {
    if (needsLogin) return (
      <div className="startup-screen">
        <div className="startup-source"><SourceBadge desktop={desktopInfo} /></div>
        <AsterMark size={48} /><h1>登录 Zoo World</h1>
        <form className="login-form" onSubmit={(event) => {
          event.preventDefault();
          void api.login(loginToken).then(() => { setLoginToken(""); return loadBootstrap(); }).catch((error) => setBootstrapError(readableError(error)));
        }}>
          <label>个人访问口令<input type="password" autoComplete="current-password" value={loginToken} onChange={(event) => setLoginToken(event.target.value)} required /></label>
          {bootstrapError && <p role="alert">{bootstrapError}</p>}
          <button type="submit">登录</button>
        </form>
      </div>
    );
    return (
      <div className="startup-screen startup-error">
        <div className="startup-source"><SourceBadge desktop={desktopInfo} /></div>
        <AsterMark size={48} />
        <CircleAlert size={23} />
        <h1>暂时无法连接 Zoo World</h1>
        <p>{bootstrapError || "初始化数据不完整，请重试。"}</p>
        <button type="button" onClick={() => void loadBootstrap()} aria-label="重新连接 Zoo World" title="重试连接">
          <RefreshCw size={16} /> 重新连接
        </button>
      </div>
    );
  }

  const displayBotName = activeBot?.name ?? bot.name;

  return (
    <div className={`app-shell ${workspaceLayout.contextDocked ? "has-context" : ""}`} style={workspaceLayout.style}>
      <RailPanel
        activeBotId={activeTurn?.botId ?? activeThread?.botId}
        activeBotMood={botMood(activeTurn?.status, Boolean(activeTurn && messages.some((item) => item.role === "assistant" && item.turnId === activeTurn.id && item.text.trim())))}
        bots={bots}
        threads={threads}
        activeThreadId={activeThreadId}
        preferredBotId={preferredBotId}
        focusedBotId={railBotId || undefined}
        engineModels={engine?.models}
        pinnedBotIds={railPins.pinnedIds}
        onToggleRailPin={railPins.togglePin}
        onPickBot={(item, threadId) => pickRailBot(item.id, threadId)}
        onNewThreadWithBot={(item) => void threadActions.createThread(item.id)}
        onEditBot={(item) => {
          setFocusedBotId(item.id);
          setBotsOpen(true);
        }}
        onSetupBot={(item) => setSetupModal({ open: true, botId: item.id })}
        onDeleteBot={(item) => void threadActions.deleteBot(item)}
        onResetPreferred={clearBotScope}
        onManageBots={() => setBotsOpen(true)}
      />
      <ThreadPanel
        botName={displayBotName}
        bots={bots}
        rooms={rooms}
        feed={threadsFeed}
        activeThreadId={activeThreadId}
        daemon={daemon}
        desktop={desktopInfo}
        open={sidebarOpen}
        creating={threadActions.creating}
        preferredBotId={preferredBotId}
        scopedBotId={railBotId || undefined}
        onClearScope={clearBotScope}
        attentionGoals={activeGoalCount(goals)}
        attentionItems={sidebarAttentionItems}
        inboxCount={inboxSummary.pendingApprovals + inboxSummary.proposedMemories + inboxSummary.attentionGoals}
        onClose={() => setSidebarOpen(false)}
        onPreferredBot={(nextId) => {
          setPreferredBotId(nextId);
          setRailBotId(nextId);
        }}
        onNew={(botId) => void threadActions.createThread(botId)}
        onSelect={(threadId) => void selectThread(threadId)}
        onNewRoom={() => { setNewRoomOpen(true); setSidebarOpen(false); }}
        onOpenInbox={() => { setInboxOpen(true); setSidebarOpen(false); }}
        onRoutines={() => { setRoutinesOpen(true); setSidebarOpen(false); }}
        onGoals={() => { setFocusedGoalId(null); setGoalsOpen(true); setSidebarOpen(false); }}
        onMemories={() => { setDeletedMemoryIds([]); setMemoriesOpen(true); setSidebarOpen(false); }}
        onBots={() => { setBotsOpen(true); setSidebarOpen(false); }}
        onArchiveThread={(thread, archived) => void threadActions.archiveThread(thread, archived)}
        onDeleteThread={(thread) => void threadActions.deleteThread(thread)}
        onSettings={openSettings}
        onImportExternalSessions={() => { setExternalSessionsOpen(true); setSidebarOpen(false); }}
        onOpenOverviewHub={() => setOverviewHubState({ open: true, tab: "overview" })}
        onOpenAboutDream={() => setAboutDreamState({ open: true, tab: "profile" })}
        onOpenPinnedApps={() => setPinnedAppsOpen(true)}
        onOpenCommandPalette={() => setCmdPaletteOpen(true)}
        pinnedAppsCount={pinnedApps.length}
      />
      {workspaceLayout.sidebarDocked && (
        <PaneDivider side="left" {...workspaceLayout.left} onResize={(width) => workspaceLayout.resize("left", width)}
          onReset={() => workspaceLayout.reset("left")} />
      )}
      <ChatPanel
        history={history}
        thread={activeThread}
        messageFeed={messageFeed}
        approvalFeed={approvalFeed}
        bots={bots}
        roomMentions={roomMentions}
        room={activeRoom}
        onMention={appendMention}
        engine={engine}
        daemon={daemon}
        desktop={desktopInfo}
        activeTurn={activeTurn}
        turnsById={turnsById}
        queuedTurns={queuedTurns}
        queueBlockedTurn={queueBlockedTurn}
        queueResuming={turnActions.queueResuming}
        historyLoading={historyLoading}
        historyError={historyError}
        sending={turnActions.sending}
        running={running}
        interrupting={turnActions.interrupting}
        draft={draft}
        composerRef={composerRef}
        composerAttachments={threadActions.composerAttachments}
        attaching={threadActions.attaching}
        onAttachFiles={(files) => void threadActions.attachFiles(files)}
        onRemoveAttachment={threadActions.removeAttachment}
        onPrompt={fillPrompt}
        onSend={() => void turnActions.sendMessage()}
        onInterrupt={() => void turnActions.interrupt()}
        onResumeQueue={() => void turnActions.resumeQueue()}
        onRetryHistory={() => {
          if (activeThreadIdRef.current) void selectThread(activeThreadIdRef.current);
        }}
        sidebarOpen={sidebarOpen}
        onOpenSidebar={() => setSidebarOpen(true)}
        onOpenGoals={(goalId) => { setFocusedGoalId(goalId ?? null); setGoalsOpen(true); }}
        onOpenSettings={openSettings}
        onOpenMembers={openMembersDrawer}
        contextOpen={contextOpen}
        onToggleContext={toggleContextTab}
        artifactCount={threadArtifacts.length}
        previewOpen={contextOpen && rightTab === "preview"}
        onOpenPreview={openArtifactPreview}
        browserSession={activeBrowserSession}
        onBrowserHitlAction={handleBrowserHitlAction}
        onOpenBrowserPreview={() => {
          setRightTab("browser");
          setContextOpen(true);
        }}
        focusedBot={focusedBot}
        browserEnabled={contextBrowserEnabled({
          room: activeRoom,
          bot: focusedBot ?? activeBot,
          globalPermissions: settings?.globalPermissions,
        })}
        onCreateBotThread={(botId) => void threadActions.createThread(botId)}
        goal={activeGoal}
        onModelChange={threadActions.changeModel}
        onFollowBotModel={threadActions.followBotModel}
        engineUsage={engineUsage}
        engineUsageLoading={engineUsageLoading}
        engineUsageError={engineUsageError}
        onLoadEngineUsage={() => void loadEngineUsage()}
        onOpenProviders={() => openSettings("providers")}
        onOpenApiKeys={() => openSettings("providers")}
        effortOptions={effortOptions}
        effortValue={activeThread?.effort}
        effortCurrent={effortCurrent}
        effortLoading={effortLoading}
        effortNote={effortNote}
        effortError={effortState?.error}
        onEffortChange={threadActions.changeEffort}
        onEffortRetry={threadActions.retryEffort}
        onOpenGrants={() => void turnActions.openGrants()}
        onApprovalDecision={turnActions.decideApproval}
        traces={traces}
        onOpenTrace={openTrace}
        turnMode={turnMode}
        onTurnModeChange={(mode) => {
          setTurnMode(mode);
          if (mode !== "execute") setTurboScope("");
        }}
        turbo={turbo}
        onTurboChange={(enabled) => {
          if (enabled) setTurnMode("execute");
          setTurboScope(enabled ? currentTurboScope || "" : "");
        }}
        boost={Boolean(activeRoom ? (activeRoom.settings?.boostMode || activeRoom.settings?.autoReplies === -1) : activeThread?.boostMode)}
        onBoostChange={(enabled) => {
          if (activeRoom) {
            void api.setRoomBoost(activeRoom.id, enabled)
              .then(({ room: updated }) => {
                setRooms((cur) => cur.map((r) => (r.id === updated.id ? updated : r)));
                notify(enabled ? "已开启群聊 ⚡ Boost 无限推进模式" : "已恢复群聊固定轮次限制");
              })
              .catch((reason) => notify(readableError(reason)));
            return;
          }
          if (activeThread) {
            void api.setThreadBoost(activeThread.id, enabled)
              .then(({ thread: updated }) => {
                setThreads((cur) => upsertThread(cur, updated));
                notify(enabled ? "已开启会话 ⚡ Boost 长程推进模式" : "已恢复常规推进模式");
              })
              .catch((reason) => notify(readableError(reason)));
          }
        }}
        onUpdateThreadCwd={threadActions.updateThreadCwd}
        onUpdateThreadRefDirs={threadActions.updateThreadRefDirs}
        onExecutePlan={executePlanFromMessage}
        onEditAndFork={threadActions.editAndForkMessage}
        onSteer={turnActions.steerExecution}
        onInterruptAndSend={turnActions.interruptAndSend}
        autonomyVersion={autonomyVersion}
        onPrioritizeThread={() => {
          if (!activeThread) return;
          void api.prioritizeThread(activeThread.id)
            .then((res) => {
              notify(res.preempted ? "已优先切入你的消息并暂停后台任务" : "已将你的消息置顶优先处理");
            })
            .catch((reason) => notify(readableError(reason)));
        }}
        onAddGoalInstruction={turnActions.addGoalInstruction}
        onOpenChanges={openChanges}
        onRecoverTurn={recoverTurn}
        recoveringTurnId={turnActions.recoveringTurnId}
        activeGoalCount={activeGoalCount(goals)}
        approvalMode={settings.approvalMode ?? "ask"}
        onChangeApprovalMode={async (mode) => {
          const res = await api.updateApprovalMode(mode);
          applySettings(res.settings, res.engine);
        }}
        onSelectTopic={(topicId) => void selectThread(topicId)}
        onRoomUpdated={(updatedRoom, updatedThread) => {
          setRooms((current) => current.map((item) => (item.id === updatedRoom.id ? updatedRoom : item)));
          if (updatedThread) setThreads((current) => upsertThread(current, updatedThread));
        }}
        onThreadUpdated={(updatedThread) => {
          setThreads((current) => upsertThread(current, updatedThread));
        }}
        onOpenSetupWizard={(opts) => setSetupModal({ open: true, botId: opts?.botId ?? null, seed: opts?.seed })}
        onConfigureBot={(targetBotId) => {
          setFocusedBotId(targetBotId);
          setBotsOpen(true);
        }}
        onOpenBotMemories={(targetBotId) => {
          setFocusedMemoryBotId(targetBotId);
          setDeletedMemoryIds([]);
          setMemoriesOpen(true);
        }}
        onToggleMemberMute={async (targetBotId, nextMuted) => {
          if (!activeRoom) return;
          try {
            const { room: updated } = await api.updateRoomSettings(activeRoom.id, {
              expectedVersion: activeRoom.version,
              memberMuted: { botId: targetBotId, muted: nextMuted },
            });
            setRooms((current) => current.map((item) => (item.id === updated.id ? updated : item)));
            notify(nextMuted ? "已静音该成员（仅 @ 时回应）" : "已恢复该成员智能响应");
          } catch (reason) {
            notify(readableError(reason));
          }
        }}
        onMakeCoordinator={async (targetBotId) => {
          if (!activeRoom) return;
          try {
            const { room: updated, thread } = await api.changeRoomCoordinator(activeRoom.id, {
              coordinatorBotId: targetBotId,
              expectedVersion: activeRoom.version ?? 0,
            });
            setRooms((current) => current.map((item) => (item.id === updated.id ? updated : item)));
            if (thread) setThreads((current) => upsertThread(current, thread));
            notify("已设为本群默认统筹");
          } catch (reason) {
            notify(readableError(reason));
          }
        }}
        teamChanges={teamChanges}
        onUndoTeamChange={async (receiptId) => {
          try {
            const res = await api.undoTeamChange(receiptId);
            setTeamChanges((cur) => cur.map((r) => (r.id === res.receipt.id ? res.receipt : r)));
            void loadBootstrap();
            notify("已撤销该项团队变更");
          } catch (reason) {
            notify(readableError(reason));
          }
        }}
        onReactMessage={async (messageId, emoji) => {
          try {
            const res = await api.reactMessage(messageId, emoji);
            setMessages((cur) => cur.map((m) => (m.id === res.message.id ? res.message : m)));
            if (res.resolvedApprovalId) {
              notify(res.resolvedDecision === "allow" ? "👍 已赞并放行当前待审批操作" : "👎 已拒绝当前待审批操作");
            }
          } catch (reason) {
            notify(readableError(reason));
          }
        }}
        onPinMessage={async (messageId, pinned) => {
          try {
            const res = await api.pinMessage(messageId, pinned);
            setMessages((cur) => cur.map((m) => (m.id === res.message.id ? res.message : m)));
          } catch (reason) {
            notify(readableError(reason));
          }
        }}
        onSelectThread={(tid) => void selectThread(tid)}
        questions={questions}
        onAnswerQuestion={handleAnswerQuestion}
        {...(settings?.voiceConfig ? { voiceConfig: settings.voiceConfig } : {})}
        onSlashAction={(action: ComposerSlashAction) => {
          if (action === "new_chat") void threadActions.createThread(preferredBotId || undefined);
          else if (action === "new_room") setNewRoomOpen(true);
          else if (action === "hub") setOverviewHubState({ open: true, tab: "overview" });
          else if (action === "apps") setPinnedAppsOpen(true);
          else if (action === "dream") setAboutDreamState({ open: true, tab: "dream" });
          else if (action === "boost") {
            const nextBoost = !(activeRoom ? (activeRoom.settings?.boostMode || activeRoom.settings?.autoReplies === -1) : activeThread?.boostMode);
            if (activeRoom) {
              void api.setRoomBoost(activeRoom.id, nextBoost)
                .then(({ room: updated }) => {
                  setRooms((cur) => cur.map((r) => (r.id === updated.id ? updated : r)));
                  notify(nextBoost ? "已开启群聊 ⚡ Boost 无限推进模式" : "已恢复群聊固定轮次限制");
                })
                .catch((reason) => notify(readableError(reason)));
            } else if (activeThread) {
              void api.setThreadBoost(activeThread.id, nextBoost)
                .then(({ thread: updated }) => {
                  setThreads((cur) => upsertThread(cur, updated));
                  notify(nextBoost ? "已开启会话 ⚡ Boost 长程推进模式" : "已恢复常规推进模式");
                })
                .catch((reason) => notify(readableError(reason)));
            }
          }
          else if (action === "compact" && activeThread) {
            notify("正在压缩整理当前会话上下文…");
            void api.compactThread(activeThread.id)
              .then((res) => {
                if (res.ok) notify("上下文已完成结构化压缩，后续轮次将沿用紧凑摘要");
                else notify(res.error ?? "当前上下文无需压缩或暂时无法压缩");
              })
              .catch((reason) => notify(readableError(reason)));
          }
          else if ((action === "stop_all" || action === "resume_all") && activeRoom) {
            const paused = action === "stop_all";
            void api.updateRoomSettings(activeRoom.id, { expectedVersion: activeRoom.version, paused })
              .then(({ room: updated }) => {
                setRooms((cur) => cur.map((r) => (r.id === updated.id ? updated : r)));
                notify(paused ? "已暂停本群所有成员自动发言" : "已恢复本群成员发言");
              })
              .catch((reason) => notify(readableError(reason)));
          }
        }}
      />

      {workspaceLayout.contextDocked && (
        <PaneDivider side="right" {...workspaceLayout.right} onResize={(width) => workspaceLayout.resize("right", width)}
          onReset={() => workspaceLayout.reset("right")} />
      )}
      {contextOpen && (
        <ArtifactPreviewDrawer
          key={browserScopeId}
          activeTab={rightTab}
          onTabChange={setRightTab}
          artifacts={threadArtifacts}
          selectedArtifactId={selectedArtifactId}
          onSelectArtifact={setSelectedArtifactId}
          initialDiffFile={changesState.initialFile}
          browserSession={activeBrowserSession}
          onBrowserAction={handleBrowserHitlAction}
          onBrowserInteract={handleBrowserRemoteInteract}
          browserEnabled={contextBrowserEnabled({
            room: activeRoom,
            bot: focusedBot ?? activeBot,
            globalPermissions: settings?.globalPermissions,
          })}
          daemonOnline={daemon.online}
          browserScopeName={activeRoom?.title ?? (focusedBot ?? activeBot).name}
          turnMode={turnMode}
          {...(settings?.browserConfig ? { browserConfig: settings.browserConfig } : {})}
          onUpdateBrowserConfig={handleUpdateBrowserConfig}
          onConfigureBrowser={() => {
            if (activeRoom) {
              openMembersDrawer("权限");
              return;
            }
            setFocusedBotId((focusedBot ?? activeBot).id);
            setBotsOpen(true);
          }}
          onSwitchExecuteMode={() => setTurnMode("execute")}
          expanded={rightExpanded}
          onToggleExpand={() => setRightExpanded((v) => !v)}
          onOpenChangesModal={openChanges}
          onPinApp={handlePinApp}
          thread={activeThread}
          engine={engine}
          messages={messages}
          activeTurn={activeTurn}
          historyLoading={historyLoading}
          historyError={historyError}
          bots={bots}
          room={activeRoom}
          onClose={closeContext}
        />
      )}

      <TaskPanels
        activeThreadId={activeThreadId}
        activeThreadIdRef={activeThreadIdRef}
        activeThread={activeThread}
        activeRoom={activeRoom}
        effectiveModel={effectiveModel}
        displayBotName={displayBotName}
        engine={engine}
        daemon={daemon}
        desktopInfo={desktopInfo}
        settings={settings}
        bots={bots}
        rooms={rooms}
        threads={threads}
        pinnedBotIds={railPins.pinnedIds}
        onToggleRailPin={railPins.togglePin}
        goalsFeed={goalsFeed}
        memories={memories}
        routinesFeed={routinesFeed}
        savedPlans={savedPlans}
        deletedMemoryIds={deletedMemoryIds}
        approvalGrants={approvalGrants}
        approvalAudits={approvalAudits}
        traces={traces}
        traceErrors={traceErrors}
        latestPlanText={messages.slice().reverse().find((msg) => msg.role === "assistant" && msg.turnId && turnsById[msg.turnId]?.mode === "plan" && msg.text.trim())?.text}
        turnActions={turnActions}
        traceTurnId={traceTurnId}
        closeTrace={closeTrace}
        retryTrace={retryTrace}
        changesState={changesState}
        setChangesState={setChangesState}
        onSendChangeAnnotations={(prompt) => {
          setDraft(prompt);
          composerRef.current?.focus();
          notify("已将 Diff 修改批注填入输入框");
        }}
        externalSessionsOpen={externalSessionsOpen}
        setExternalSessionsOpen={setExternalSessionsOpen}
        routinesOpen={routinesOpen}
        setRoutinesOpen={setRoutinesOpen}
        goalsOpen={goalsOpen}
        setGoalsOpen={setGoalsOpen}
        focusedGoalId={focusedGoalId}
        setFocusedGoalId={setFocusedGoalId}
        memoriesOpen={memoriesOpen}
        setMemoriesOpen={setMemoriesOpen}
        focusedMemoryBotId={focusedMemoryBotId}
        setFocusedMemoryBotId={setFocusedMemoryBotId}
        setDeletedMemoryIds={setDeletedMemoryIds}
        newRoomOpen={newRoomOpen}
        setNewRoomOpen={setNewRoomOpen}
        membersOpen={membersOpen}
        membersTab={membersTab}
        setMembersOpen={setMembersOpen}
        botsOpen={botsOpen}
        setBotsOpen={setBotsOpen}
        focusedBotId={focusedBotId}
        setFocusedBotId={setFocusedBotId}
        setupModal={setupModal}
        setSetupModal={setSetupModal}
        onCreateBotChat={(targetBotId) => {
          setBotsOpen(false);
          setFocusedBotId(null);
          void threadActions.createThread(targetBotId);
        }}
        onDeleteBot={threadActions.deleteBot}
        inboxOpen={inboxOpen}
        setInboxOpen={setInboxOpen}
        onboardingOpen={onboardingOpen}
        setOnboardingOpen={setOnboardingOpen}
        settingsOpen={settingsOpen}
        settingsSection={settingsSection}
        openSettings={openSettings}
        closeSettings={closeSettings}
        selectThread={selectThread}
        loadBootstrap={loadBootstrap}
        applySettings={applySettings}
        setThreads={setThreads}
        setBots={setBots}
        setBot={setBot}
        setRooms={setRooms}
        setGoals={setGoals}
        setMemories={setMemories}
        setRoutines={setRoutines}
        setSavedPlans={setSavedPlans}
        toast={toast}
        setToast={setToast}
        notify={notify}
      />

      <CommandPalette
        open={cmdPaletteOpen}
        onClose={() => setCmdPaletteOpen(false)}
        threads={threads}
        rooms={rooms}
        bots={bots}
        theme={resolveEffectiveTheme(
          loadAppearancePrefs().theme,
          typeof window !== "undefined" && typeof window.matchMedia === "function"
            ? window.matchMedia("(prefers-color-scheme: light)").matches
            : true,
        )}
        onSelectThread={(tid) => void selectThread(tid)}
        onStartBotChat={(bid) => void threadActions.createThread(bid)}
        onNewChat={() => void threadActions.createThread(preferredBotId || undefined)}
        onNewRoom={() => setNewRoomOpen(true)}
        onOpenOverviewHub={() => setOverviewHubState({ open: true, tab: "overview" })}
        onOpenAboutDream={() => setAboutDreamState({ open: true, tab: "profile" })}
        onOpenPinnedApps={() => setPinnedAppsOpen(true)}
        onOpenExternalImport={() => setExternalSessionsOpen(true)}
        onOpenSettings={() => openSettings()}
        onOpenChanges={() => openChanges()}
        onOpenPreview={() => openArtifactPreview()}
        onToggleTheme={handleToggleTheme}
      />

      <OverviewHubModal
        open={overviewHubState.open}
        initialTab={overviewHubState.tab}
        onClose={() => setOverviewHubState((s) => ({ ...s, open: false }))}
        onSelectThread={(tid) => void selectThread(tid)}
        onOpenAboutDream={() => setAboutDreamState({ open: true, tab: "dream" })}
        onOpenPinnedApps={() => setPinnedAppsOpen(true)}
        onNotify={(msg) => notify(msg)}
      />

      <AboutAndDreamModal
        open={aboutDreamState.open}
        initialTab={aboutDreamState.tab}
        initialProfile={userProfile}
        defaultModel={effectiveModel}
        onProfileSaved={(p) => setUserProfile(p)}
        onClose={() => setAboutDreamState((s) => ({ ...s, open: false }))}
        onNotify={(msg) => notify(msg)}
      />

      <PinnedAppsModal
        open={pinnedAppsOpen}
        apps={pinnedApps}
        onAppsChange={setPinnedApps}
        onSelectThread={(tid) => void selectThread(tid)}
        onClose={() => setPinnedAppsOpen(false)}
        onNotify={(msg) => notify(msg)}
      />
    </div>
  );
}
