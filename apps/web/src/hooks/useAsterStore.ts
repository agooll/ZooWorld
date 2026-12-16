import { useSyncExternalStore } from "react";
import { createChannel } from "./workspaceChannel";
import { createHistory, mergePage } from "./messageHistory";
import { createBrowserFeed } from "./browserFrames";
import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { api, ApiError, readableError } from "../shared/api";
import {
  byNewest,
  isTurnActivelyRunning,
  upsertApproval,
  upsertGoal,
  upsertMemory,
  indexedRow,
  upsertMessage,
  upsertQueuedTurn,
  upsertThread,
} from "../shared/storeHelpers";
import type {
  ApprovalAuditInfo,
  ApprovalGrantInfo,
  ApprovalInfo,
  Bootstrap,
  BotInfo,
  BrowserSessionState,
  DaemonStatus,
  EngineInfo,
  GoalInfo,
  InboxSummary,
  MemoryInfo,
  MessageInfo,
  PinnedAppInfo,
  RoomInfo,
  RoutineInfo,
  SavedPlanInfo,
  ServerEvent,
  TeamChangeReceiptInfo,
  ThreadInfo,
  TurnInfo,
  TurnTraceInfo,
  UserProfileInfo,
  UserQuestionInfo,
  UserSettings,
} from "../shared/types";
import { useEventStream } from "./useEventStream";

interface HydrateTurnsInput {
  activeTurn?: TurnInfo;
  latestTurn?: TurnInfo;
  turns?: TurnInfo[];
  queuedTurns?: TurnInfo[];
  queueBlockedTurn?: TurnInfo;
  teamChanges?: TeamChangeReceiptInfo[];
}

interface EntitySetters {
  setBot: Dispatch<SetStateAction<BotInfo | null>>;
  setBots: Dispatch<SetStateAction<BotInfo[]>>;
  setRooms: Dispatch<SetStateAction<RoomInfo[]>>;
  setEngine: Dispatch<SetStateAction<EngineInfo | null>>;
  setSettings: Dispatch<SetStateAction<UserSettings>>;
  setDaemon: Dispatch<SetStateAction<DaemonStatus>>;
  setThreads: Dispatch<SetStateAction<ThreadInfo[]>>;
  setRoutines: Dispatch<SetStateAction<RoutineInfo[]>>;
  setGoals: Dispatch<SetStateAction<GoalInfo[]>>;
  setMemories: Dispatch<SetStateAction<MemoryInfo[]>>;
  setSavedPlans: Dispatch<SetStateAction<SavedPlanInfo[]>>;
  setPinnedApps: Dispatch<SetStateAction<PinnedAppInfo[]>>;
  setDeletedMemoryIds: Dispatch<SetStateAction<string[]>>;
  setApprovalGrants: Dispatch<SetStateAction<ApprovalGrantInfo[]>>;
}

function applyEntityEvent(event: ServerEvent, s: EntitySetters): boolean {
  switch (event.kind) {
    case "routine.upsert":
      s.setRoutines((current) => [...current.filter((routine) => routine.id !== event.routine.id), event.routine]);
      return true;
    case "routine.deleted":
      s.setRoutines((current) => current.filter((routine) => routine.id !== event.routineId));
      return true;
    case "room.upsert":
      s.setRooms((current) => {
        const exists = current.some((room) => room.id === event.room.id);
        return exists ? current.map((room) => (room.id === event.room.id ? event.room : room)) : [event.room, ...current];
      });
      return true;
    case "room.deleted":
      s.setRooms((current) => current.filter((room) => room.id !== event.roomId));
      return true;
    case "bot.upsert":
      s.setBots((current) => {
        const exists = current.some((bot) => bot.id === event.bot.id);
        return exists ? current.map((bot) => (bot.id === event.bot.id ? event.bot : bot)) : [...current, event.bot];
      });
      s.setBot((current) => (current?.id === event.bot.id ? event.bot : current));
      return true;
    case "bot.deleted":
      s.setBots((current) => current.filter((bot) => bot.id !== event.botId));
      return true;
    case "daemon.upsert":
      s.setDaemon((current) => {
        const list = current.daemons ?? [];
        const exists = list.some((item) => item.daemonId === event.daemon.daemonId);
        return {
          ...current,
          online: current.online || event.daemon.status !== "offline",
          daemons: exists
            ? list.map((item) => (item.daemonId === event.daemon.daemonId ? event.daemon : item))
            : [...list, event.daemon],
        };
      });
      return true;
    case "api_profile.upsert":
      s.setEngine((current) => {
        if (!current) return current;
        const list = current.apiProfiles ?? [];
        const exists = list.some((item) => item.id === event.profile.id);
        return {
          ...current,
          apiProfiles: exists
            ? list.map((item) => (item.id === event.profile.id ? event.profile : item))
            : [...list, event.profile],
        };
      });
      return true;
    case "api_profile.delete":
      s.setEngine((current) => (!current
        ? current
        : { ...current, apiProfiles: (current.apiProfiles ?? []).filter((item) => item.id !== event.profileId) }));
      return true;
    case "thread.upsert":
      s.setThreads((current) => upsertThread(current, event.thread));
      return true;
    case "goal.upsert":
      s.setGoals((current) => upsertGoal(current, event.goal));
      return true;
    case "memory.upsert":
      s.setMemories((current) => upsertMemory(current, event.memory));
      return true;
    case "memory.deleted":
      s.setMemories((current) => current.filter((memory) => memory.id !== event.memoryId));
      s.setDeletedMemoryIds((current) => (current.includes(event.memoryId) ? current : [...current.slice(-199), event.memoryId]));
      return true;
    case "saved_plan.upsert":
      s.setSavedPlans((current) => {
        const exists = current.some((plan) => plan.id === event.plan.id);
        return exists ? current.map((plan) => (plan.id === event.plan.id ? event.plan : plan)) : [event.plan, ...current];
      });
      return true;
    case "saved_plan.deleted":
      s.setSavedPlans((current) => current.filter((plan) => plan.id !== event.planId));
      return true;
    case "pinned_app.upsert":
      s.setPinnedApps((current) => {
        const exists = current.some((app) => app.id === event.app.id);
        return exists ? current.map((app) => (app.id === event.app.id ? event.app : app)) : [event.app, ...current];
      });
      return true;
    case "pinned_app.deleted":
      s.setPinnedApps((current) => current.filter((app) => app.id !== event.appId));
      return true;
    case "settings.updated":
      s.setSettings(event.settings);
      return true;
    case "approval.grant.upsert":
      s.setApprovalGrants((current) => {
        const index = current.findIndex((grant) => grant.id === event.grant.id);
        if (index === -1) return [event.grant, ...current];
        const next = [...current];
        next[index] = event.grant;
        return next;
      });
      return true;
    case "approval.grant.deleted":
      s.setApprovalGrants((current) => current.filter((grant) => grant.id !== event.grantId));
      return true;
    case "engine.updated":
      s.setEngine(event.engine);
      s.setSettings((current) => ({
        ...current,
        schemaVersion: 1,
        ...(event.engine.preferredDefaultModel
          ? { userPreferredDefaultModel: event.engine.preferredDefaultModel }
          : { userPreferredDefaultModel: undefined }),
      }));
      return true;
    case "daemon.status":
      s.setDaemon(event.daemon);
      return true;
    default:
      return false;
  }
}

interface MessageTurnDeps {
  currentThreadId: string | null;
  queuedTurnsRef: MutableRefObject<TurnInfo[]>;
  turnsByIdRef: MutableRefObject<Record<string, TurnInfo>>;
  setMessages: Dispatch<SetStateAction<MessageInfo[]>>;
  setApprovals: Dispatch<SetStateAction<ApprovalInfo[]>>;
  setTurnsById: Dispatch<SetStateAction<Record<string, TurnInfo>>>;
  setQueuedTurns: Dispatch<SetStateAction<TurnInfo[]>>;
  setActiveTurn: Dispatch<SetStateAction<TurnInfo | null>>;
  setQueueBlockedTurn: Dispatch<SetStateAction<TurnInfo | null>>;
  setThreads: Dispatch<SetStateAction<ThreadInfo[]>>;
  setPendingApprovalsAll: Dispatch<SetStateAction<ApprovalInfo[]>>;
  setAttentionTurns: Dispatch<SetStateAction<TurnInfo[]>>;
  scheduleTraceRefresh: (threadId: string, turnId: string) => void;
}

function emptyStreamingMessage(threadId: string, messageId: string): MessageInfo {
  return {
    id: messageId,
    threadId,
    role: "assistant",
    text: "",
    thought: "",
    tools: [],
    createdAt: Date.now(),
    streaming: true,
  };
}

function applyMessageOrTurnEvent(event: ServerEvent, deps: MessageTurnDeps): boolean {
  const { currentThreadId } = deps;
  switch (event.kind) {
    case "trace.updated":
      if (event.threadId === currentThreadId) deps.scheduleTraceRefresh(event.threadId, event.turnId);
      return true;
    case "message.upsert":
      if (event.message.threadId === currentThreadId) deps.setMessages((c) => upsertMessage(c, event.message));
      return true;
    case "message.delta":
      if (event.threadId === currentThreadId) {
        deps.setMessages((current) => {
          const base = current[indexedRow(current, event.messageId)] ?? emptyStreamingMessage(event.threadId, event.messageId);
          return upsertMessage(current, { ...base, [event.field]: base[event.field] + event.delta, streaming: true });
        });
      }
      return true;
    case "message.tool":
      if (event.threadId === currentThreadId) {
        deps.setMessages((current) => {
          const base = current[indexedRow(current, event.messageId)] ?? emptyStreamingMessage(event.threadId, event.messageId);
          const idx = indexedRow(base.tools, event.tool.id);
          const tools = [...base.tools];
          if (idx === -1) tools.push(event.tool);
          else tools[idx] = event.tool;
          return upsertMessage(current, { ...base, tools, streaming: true });
        });
      }
      return true;
    case "turn.status":
      if (event.turn.threadId === currentThreadId) {
        deps.setTurnsById((current) => {
          const next = { ...current, [event.turn.id]: event.turn };
          deps.turnsByIdRef.current = next;
          return next;
        });
        if (event.turn.status === "queued") {
          deps.setQueuedTurns((current) => {
            const next = upsertQueuedTurn(current, event.turn);
            deps.queuedTurnsRef.current = next;
            return next;
          });
        } else {
          const remaining = deps.queuedTurnsRef.current.filter((item) => item.id !== event.turn.id);
          deps.queuedTurnsRef.current = remaining;
          deps.setQueuedTurns(remaining);
          if (isTurnActivelyRunning(event.turn)) {
            deps.setActiveTurn(event.turn);
            deps.setQueueBlockedTurn(null);
          } else {
            deps.setActiveTurn((current) => (!current || current.id === event.turn.id ? event.turn : current));
            if (!event.turn.goalId && event.turn.status === "failed" && event.turn.failureClass === "unknown" && remaining.length > 0) {
              deps.setQueueBlockedTurn(event.turn);
            }
          }
        }
      }
      deps.setAttentionTurns((current) => {
        if (event.turn.status === "failed") {
          return [event.turn, ...current.filter((item) => item.threadId !== event.turn.threadId && item.id !== event.turn.id)].slice(0, 20);
        }
        return current.filter((item) => item.threadId !== event.turn.threadId);
      });
      deps.setThreads((current) =>
        current.map((thread) =>
          thread.id === event.turn.threadId
            ? {
                ...thread,
                activeTurnId: isTurnActivelyRunning(event.turn)
                  ? event.turn.id
                  : thread.activeTurnId === event.turn.id
                    ? undefined
                    : thread.activeTurnId,
              }
            : thread,
        ),
      );
      return true;
    case "approval.upsert":
      if (event.approval.threadId === currentThreadId || event.approval.parentThreadId === currentThreadId) {
        deps.setApprovals((current) => upsertApproval(current, event.approval));
      }
      deps.setPendingApprovalsAll((current) => (
        event.approval.status === "pending"
          ? upsertApproval(current, event.approval)
          : current.filter((item) => item.id !== event.approval.id)
      ));
      return true;
    default:
      return false;
  }
}

export interface AsterStoreOptions {
  notify: (message: string) => void;
  onResetComposerRef: MutableRefObject<() => void>;
  onFirstBootstrapRef: MutableRefObject<(data: Bootstrap) => void>;
}

export function useAsterStore({ notify, onResetComposerRef, onFirstBootstrapRef }: AsterStoreOptions) {
  const [bot, setBot] = useState<BotInfo | null>(null);
  const [bots, setBots] = useState<BotInfo[]>([]);
  const [rooms, setRooms] = useState<RoomInfo[]>([]);
  const [engine, setEngine] = useState<EngineInfo | null>(null);
  const [desktopInfo, setDesktopInfo] = useState<DesktopInfo | null>(null);
  const [daemon, setDaemon] = useState<DaemonStatus>({ online: false });
  const [threadsFeed] = useState(() => createChannel<ThreadInfo[]>([]));
  const setThreads = threadsFeed.set;
  const threads = useSyncExternalStore(threadsFeed.subscribe, threadsFeed.get, threadsFeed.get);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [messageFeed] = useState(() => createChannel<MessageInfo[]>([]));
  const messages = useSyncExternalStore(messageFeed.subscribeSnapshot, messageFeed.getSnapshot, messageFeed.getSnapshot);
  const setMessages = messageFeed.set;
  const [history] = useState(() => createHistory(api.olderMessages,
    rows => setMessages(current => mergePage(rows, current)),
    error => notify(readableError(error, "\u52a0\u8f7d\u5386\u53f2\u5931\u8d25"))));
  const [approvalFeed] = useState(() => createChannel<ApprovalInfo[]>([]));
  const setApprovals = approvalFeed.set;
  const [approvalGrants, setApprovalGrants] = useState<ApprovalGrantInfo[]>([]);
  const [approvalAudits, setApprovalAudits] = useState<ApprovalAuditInfo[]>([]);
  const [activeTurn, setActiveTurn] = useState<TurnInfo | null>(null);
  const [queuedTurns, setQueuedTurns] = useState<TurnInfo[]>([]);
  const [queueBlockedTurn, setQueueBlockedTurn] = useState<TurnInfo | null>(null);
  const [turnsById, setTurnsById] = useState<Record<string, TurnInfo>>({});
  const [publishFrame] = useState(createBrowserFeed);
  const [browserSessions, setBrowserSessions] = useState<Record<string, BrowserSessionState>>({});
  const [routinesFeed] = useState(() => createChannel<RoutineInfo[]>([]));
  const setRoutines = routinesFeed.set;
  const [settings, setSettings] = useState<UserSettings>({ schemaVersion: 1 });
  const [goalsFeed] = useState(() => createChannel<GoalInfo[]>([]));
  const setGoals = goalsFeed.set;
  const goals = useSyncExternalStore(goalsFeed.subscribe, goalsFeed.get, goalsFeed.get);
  const [memories, setMemories] = useState<MemoryInfo[]>([]);
  const [savedPlans, setSavedPlans] = useState<SavedPlanInfo[]>([]);
  const [questions, setQuestions] = useState<UserQuestionInfo[]>([]);
  const [pinnedApps, setPinnedApps] = useState<PinnedAppInfo[]>([]);
  const [userProfile, setUserProfile] = useState<UserProfileInfo | null>(null);
  const [teamChanges, setTeamChanges] = useState<TeamChangeReceiptInfo[]>([]);
  const [traces, setTraces] = useState<Record<string, TurnTraceInfo>>({});
  const [traceErrors, setTraceErrors] = useState<Record<string, string>>({});
  const [inboxSummary, setInboxSummary] = useState<InboxSummary>({
    pendingApprovals: 0,
    proposedMemories: 0,
    attentionGoals: 0,
  });
  const [pendingApprovalsAll, setPendingApprovalsAll] = useState<ApprovalInfo[]>([]);
  const [attentionTurns, setAttentionTurns] = useState<TurnInfo[]>([]);
  const [deletedMemoryIds, setDeletedMemoryIds] = useState<string[]>([]);
  const [autonomyVersion, setAutonomyVersion] = useState(0);
  const [needsLogin, setNeedsLogin] = useState(false);
  const [bootstrapLoading, setBootstrapLoading] = useState(true);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const activeThreadIdRef = useRef<string | null>(null);
  const historyRequestRef = useRef(0);
  const composerEpochRef = useRef(0);
  const pendingSendRef = useRef<{ threadId: string; fingerprint: string; sendId: string } | null>(null);
  const queuedTurnsRef = useRef<TurnInfo[]>([]);
  const turnsByIdRef = useRef<Record<string, TurnInfo>>({});
  const traceTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const firstBootstrapCheckedRef = useRef(false);

  useEffect(() => {
    queuedTurnsRef.current = queuedTurns;
  }, [queuedTurns]);

  useEffect(() => {
    turnsByIdRef.current = turnsById;
  }, [turnsById]);

  useEffect(() => {
    return () => {
      for (const timer of traceTimersRef.current.values()) clearTimeout(timer);
      traceTimersRef.current.clear();
    };
  }, []);

  const mergeTraces = useCallback((list: TurnTraceInfo[]) => {
    if (list.length === 0) return;
    setTraces((current) => {
      const next = { ...current };
      for (const trace of list) next[trace.turnId] = trace;
      return next;
    });
  }, []);

  const hydrateTurnsState = useCallback((data: HydrateTurnsInput, reset = false) => {
    const queued = data.queuedTurns ?? [];
    const blocked = data.queueBlockedTurn ?? null;
    queuedTurnsRef.current = queued;
    setQueuedTurns(queued);
    setQueueBlockedTurn(blocked);
    setActiveTurn(data.activeTurn ?? data.latestTurn ?? null);
    setTurnsById((current) => {
      const next = reset ? {} : { ...current };
      for (const item of [...(data.turns ?? []), data.activeTurn, data.latestTurn, blocked, ...queued]) {
        if (item) next[item.id] = item;
      }
      turnsByIdRef.current = next;
      return next;
    });
  }, []);

  const loadTrace = useCallback(async (threadId: string, turnId: string) => {
    try {
      const { trace } = await api.trace(threadId, turnId);
      setTraces((current) => ({ ...current, [trace.turnId]: trace }));
      setTraceErrors((current) => {
        if (!(turnId in current)) return current;
        const next = { ...current };
        delete next[turnId];
        return next;
      });
    } catch (error) {
      setTraceErrors((current) => ({ ...current, [turnId]: readableError(error, "执行过程载入失败，请重试。") }));
    }
  }, []);

  const scheduleTraceRefresh = useCallback((threadId: string, turnId: string) => {
    const key = `${threadId}:${turnId}`;
    const timers = traceTimersRef.current;
    const pending = timers.get(key);
    if (pending !== undefined) clearTimeout(pending);
    timers.set(key, setTimeout(() => {
      timers.delete(key);
      void loadTrace(threadId, turnId);
    }, 160));
  }, [loadTrace]);

  const applySettings = useCallback((next: UserSettings, nextEngine: EngineInfo) => {
    setSettings(next);
    setEngine(nextEngine);
  }, []);

  const loadBootstrap = useCallback(async () => {
    setBootstrapLoading(true);
    setBootstrapError(null);
    try {
      const data = await api.bootstrap();
      const nextActiveId = data.activeThreadId || null;
      const switched = nextActiveId !== activeThreadIdRef.current;
      if (switched) {
        composerEpochRef.current += 1;
        pendingSendRef.current = null;
        onResetComposerRef.current();
      }
      activeThreadIdRef.current = nextActiveId;
      setBot(data.bot);
      setBots(data.bots ?? []);
      setRooms(data.rooms ?? []);
      setEngine(data.engine);
      setSettings(data.settings ?? { schemaVersion: 1 });
      setDaemon(data.daemon);
      setThreads([...data.threads].sort(byNewest));
      setActiveThreadId(nextActiveId);
      history.reset(nextActiveId ?? "", data.older, data.pinSummaries);
      setMessages(data.messages);
      setApprovals(data.approvals);
      setApprovalGrants(data.approvalGrants ?? []);
      hydrateTurnsState(data, switched);
      setRoutines(data.routines);
      setGoals(data.goals);
      setMemories(data.memories);
      if (data.savedPlans) setSavedPlans(data.savedPlans);
      setQuestions(data.questions ?? []);
      if (data.pinnedApps) setPinnedApps(data.pinnedApps);
      if (data.userProfile !== undefined) setUserProfile(data.userProfile ?? null);
      if (data.inboxSummary) setInboxSummary(data.inboxSummary);
      setAttentionTurns(data.attentionTurns ?? []);
      setPendingApprovalsAll(data.approvals.filter((item) => item.status === "pending"));
      if ((data.inboxSummary?.pendingApprovals ?? 0) > 0) {
        void api.inbox().then((inbox) => {
          setPendingApprovalsAll(inbox.pendingApprovals);
          if (inbox.attentionTurns) setAttentionTurns(inbox.attentionTurns);
        }).catch(() => {});
      }
      mergeTraces(data.traces);
      setNeedsLogin(false);
      setHistoryError(null);
      if (!firstBootstrapCheckedRef.current) {
        firstBootstrapCheckedRef.current = true;
        onFirstBootstrapRef.current(data);
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) setNeedsLogin(true);
      setBootstrapError(readableError(error, "Zoo World 初始化失败，请重试。"));
    } finally {
      setBootstrapLoading(false);
    }
  }, [hydrateTurnsState, mergeTraces, onFirstBootstrapRef, onResetComposerRef]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const pairCode = params.get("pair")?.trim();
    if (pairCode) {
      params.delete("pair");
      const nextSearch = params.toString();
      const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}${window.location.hash}`;
      window.history.replaceState(null, "", nextUrl);
      void api.exchangeMobilePairCode(pairCode).catch(() => {}).finally(() => { void loadBootstrap(); });
      return;
    }
    void loadBootstrap();
  }, [loadBootstrap]);

  useEffect(() => {
    const bridge = window.asterDesktop;
    if (!bridge) return;
    let cancelled = false;
    void bridge.getInfo()
      .then((info) => { if (!cancelled) setDesktopInfo(info); })
      .catch(() => { /* 桥不可用时保持中性来源文案。 */ });
    return () => { cancelled = true; };
  }, []);

  const clearActiveThread = useCallback(() => {
    historyRequestRef.current += 1;
    composerEpochRef.current += 1;
    pendingSendRef.current = null;
    history.reset("");
    activeThreadIdRef.current = null;
    setActiveThreadId(null);
    setMessages([]);
    setApprovals([]);
    setQuestions([]);
    setActiveTurn(null);
    queuedTurnsRef.current = [];
    setQueuedTurns([]);
    setQueueBlockedTurn(null);
    turnsByIdRef.current = {};
    setTurnsById({});
    setTeamChanges([]);
    onResetComposerRef.current();
    setHistoryLoading(false);
    setHistoryError(null);
  }, [onResetComposerRef]);

  const selectThread = useCallback(async (threadId: string) => {
    const requestId = ++historyRequestRef.current;
    history.reset(threadId);
    composerEpochRef.current += 1;
    pendingSendRef.current = null;
    activeThreadIdRef.current = threadId;
    setActiveThreadId(threadId);
    setMessages([]);
    setApprovals([]);
    setQuestions([]);
    setActiveTurn(null);
    queuedTurnsRef.current = [];
    setQueuedTurns([]);
    setQueueBlockedTurn(null);
    turnsByIdRef.current = {};
    setTurnsById({});
    setTeamChanges([]);
    onResetComposerRef.current();
    setHistoryLoading(true);
    setHistoryError(null);
    setTeamChanges([]);

    try {
      const data = await api.threadMessages(threadId);
      if (historyRequestRef.current !== requestId || activeThreadIdRef.current !== threadId) return;
      hydrateTurnsState(data, false);
      setTeamChanges(data.teamChanges ?? []);
      if (data.browserSession) {
        const session = publishFrame(threadId, data.browserSession);
        if (session) setBrowserSessions((current) => ({ ...current, [threadId]: session }));
      }
      setMessages((current) => {
        let merged = data.messages;
        for (const message of current) {
          if (message.threadId === threadId) merged = upsertMessage(merged, message);
        }
        return merged;
      });
      setApprovals((current) => {
        let merged = data.approvals;
        for (const approval of current) {
          if (approval.threadId === threadId || approval.parentThreadId === threadId) merged = upsertApproval(merged, approval);
        }
        return merged;
      });
      mergeTraces(data.traces ?? []);
      history.reset(threadId, data.older, data.pinSummaries);
      void api.questions(threadId).then((res) => {
        if (historyRequestRef.current === requestId && activeThreadIdRef.current === threadId) {
          setQuestions(res.questions ?? []);
        }
      }).catch(() => {});
    } catch (error) {
      if (historyRequestRef.current !== requestId || activeThreadIdRef.current !== threadId) return;
      setHistoryError(readableError(error, "无法载入这段会话。"));
    } finally {
      if (historyRequestRef.current === requestId) setHistoryLoading(false);
    }
  }, [hydrateTurnsState, mergeTraces, onResetComposerRef, notify, publishFrame]);

  const handleServerEvent = useCallback((event: ServerEvent) => {
    if ((event.kind === "turn.status" || event.kind === "goal.upsert") && typeof document !== "undefined" && document.hidden) {
      const task = event.kind === "turn.status" ? event.turn : event.goal;
      if ((task.status === "completed" || task.status === "failed") && !notifiedTasks.has(task.id)) {
        notifiedTasks.add(task.id);
        if (notifiedTasks.size > 300) notifiedTasks.delete(notifiedTasks.values().next().value!);
        const text = (event.kind === "goal.upsert" ? "目标" : "对话任务") + (task.status === "completed" ? "已完成" : "执行失败");
        const desktop = (window as unknown as {asterDesktop?:{workbench?: (action:string,input:{text:string})=>Promise<unknown>}}).asterDesktop;
        if (desktop?.workbench) void desktop.workbench("notify", {text}).catch(()=>{});
        else if (typeof Notification !== "undefined" && Notification.permission === "granted") new Notification("Zoo World", {body:text});
      }
    }
    const currentThreadId = activeThreadIdRef.current;
    if (event.kind === "hello" || event.kind === "ping") return;
    if (event.kind === "error") {
      notify(event.message);
      return;
    }
    if (event.kind === "sync") {
      const data = event.bootstrap;
      setBot(data.bot);
      setThreads([...data.threads].sort(byNewest));
      setBots(data.bots ?? []);
      setRooms(data.rooms ?? []);
      setEngine(data.engine);
      setSettings(data.settings ?? { schemaVersion: 1 });
      setDaemon(data.daemon);
      setRoutines(data.routines);
      setGoals(data.goals);
      setMemories(data.memories);
      if (data.savedPlans) setSavedPlans(data.savedPlans);
      if (data.pinnedApps) setPinnedApps(data.pinnedApps);
      if (data.userProfile !== undefined) setUserProfile(data.userProfile ?? null);
      if (data.inboxSummary) setInboxSummary(data.inboxSummary);
      if (data.attentionTurns) setAttentionTurns(data.attentionTurns);
      if (data.activeThreadId === currentThreadId) {
        const loaded = messageFeed.get();
        const overlaps = loaded.length && data.messages.some(row => indexedRow(loaded, row.id) >= 0);
        if (!data.older || !overlaps) history.reset(currentThreadId, data.older, data.pinSummaries);
        else history.setPins(data.pinSummaries ?? []);
        setMessages(data.older && overlaps ? mergePage(loaded, data.messages) : data.messages);
        setApprovals(data.approvals);
        setQuestions(data.questions ?? []);
        hydrateTurnsState(data, false);
        mergeTraces(data.traces ?? []);
      }
      if ((data.inboxSummary?.pendingApprovals ?? 0) > 0) {
        void api.inbox().then((inbox) => {
          setPendingApprovalsAll(inbox.pendingApprovals);
          if (inbox.attentionTurns) setAttentionTurns(inbox.attentionTurns);
        }).catch(() => {});
      } else {
        setPendingApprovalsAll([]);
      }
      return;
    }
    if (event.kind === "question.upsert") {
      if (event.question.threadId === currentThreadId) {
        setQuestions((current) => {
          const idx = current.findIndex((q) => q.id === event.question.id);
          if (idx === -1) return [...current, event.question];
          const next = [...current];
          next[idx] = event.question;
          return next;
        });
      }
      return;
    }
    if (event.kind === "team.change.upsert") {
      if (event.receipt.threadId === currentThreadId) {
        setTeamChanges((current) => {
          const idx = current.findIndex((item) => item.id === event.receipt.id);
          if (idx === -1) return [event.receipt, ...current];
          const next = [...current];
          next[idx] = event.receipt;
          return next;
        });
      }
      return;
    }
    if (event.kind === "browser.session.upsert") {
      const targetThreadId = event.session.threadId;
      if (targetThreadId) {
        const session = publishFrame(targetThreadId, event.session);
        if (session) setBrowserSessions((current) => ({ ...current, [targetThreadId]: session }));
      }
      return;
    }
    if (event.kind === "checkback.upsert" || event.kind === "checkback.deleted" || event.kind === "wait.upsert" || event.kind === "todo.upsert") {
      setAutonomyVersion((v) => v + 1);
      return;
    }
    if (event.kind === "brief.ready") {
      setAutonomyVersion((v) => v + 1);
      notify(`${event.title}：${event.summary}`);
      return;
    }
    if (event.kind === "thread.deleted") {
      setThreads((current) => current.filter((thread) => thread.id !== event.threadId));
      setGoals((current) => current.filter((goal) => goal.threadId !== event.threadId));
      setPendingApprovalsAll((current) => current.filter((item) => item.threadId !== event.threadId && item.parentThreadId !== event.threadId));
      setAttentionTurns((current) => current.filter((item) => item.threadId !== event.threadId));
      if (currentThreadId === event.threadId) {
        composerEpochRef.current += 1;
        pendingSendRef.current = null;
        activeThreadIdRef.current = null;
        setActiveThreadId(null);
        setMessages([]);
        setApprovals([]);
        setQuestions([]);
        setActiveTurn(null);
        queuedTurnsRef.current = [];
        setQueuedTurns([]);
        setQueueBlockedTurn(null);
        turnsByIdRef.current = {};
        setTurnsById({});
        onResetComposerRef.current();
        void loadBootstrap();
      }
      return;
    }
    if (applyEntityEvent(event, {
      setBot, setBots, setRooms, setEngine, setSettings, setDaemon,
      setThreads, setRoutines, setGoals, setMemories, setSavedPlans, setPinnedApps, setDeletedMemoryIds, setApprovalGrants,
    })) return;
    applyMessageOrTurnEvent(event, {
      currentThreadId, queuedTurnsRef, turnsByIdRef,
      setMessages: event.kind === "message.delta" || event.kind === "message.tool" ? messageFeed.stream : setMessages,
      setApprovals, setTurnsById, setQueuedTurns, setActiveTurn, setQueueBlockedTurn, setThreads,
      setPendingApprovalsAll, setAttentionTurns, scheduleTraceRefresh,
    });
  }, [hydrateTurnsState, loadBootstrap, mergeTraces, notify, onResetComposerRef, scheduleTraceRefresh]);

  useEventStream(handleServerEvent, activeThreadId, engine !== null && !needsLogin);

  return {
    bot, setBot,
    bots, setBots,
    rooms, setRooms,
    engine, setEngine,
    desktopInfo,
    daemon,
    threadsFeed, threads, setThreads,
    activeThreadId,
    messages, setMessages,
    messageFeed, approvalFeed, setApprovals,
    approvalGrants, setApprovalGrants,
    approvalAudits, setApprovalAudits,
    activeTurn, setActiveTurn,
    queuedTurns, setQueuedTurns,
    queueBlockedTurn, setQueueBlockedTurn,
    turnsById, setTurnsById,
    browserSessions, setBrowserSessions,
    routinesFeed, setRoutines,
    settings,
    goalsFeed, goals, setGoals,
    memories, setMemories,
    savedPlans, setSavedPlans,
    questions, setQuestions,
    pinnedApps, setPinnedApps,
    userProfile, setUserProfile,
    teamChanges, setTeamChanges,
    traces, traceErrors, setTraceErrors,
    inboxSummary,
    pendingApprovalsAll,
    attentionTurns,
    deletedMemoryIds, setDeletedMemoryIds,
    autonomyVersion,
    needsLogin,
    bootstrapLoading, bootstrapError, setBootstrapError,
    history, historyLoading, historyError,
    activeThreadIdRef, composerEpochRef, pendingSendRef, queuedTurnsRef, turnsByIdRef,
    loadTrace, applySettings, loadBootstrap, selectThread, clearActiveThread,
  };
}

const notifiedTasks = new Set<string>();
