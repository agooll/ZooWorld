import { useCallback, useMemo, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { ComposerDraft } from "./composerDraft";
import { api, ApiError, readableError } from "../shared/api";
import {
  upsertGoal,
  upsertMessage,
  upsertThread,
} from "../shared/storeHelpers";
import {
  applyReturnedTurnsForView,
  performInterruptAndSend,
  performInterruptOnThread,
  performSendToThread,
  type TurnSendDeps,
} from "./turnSendHelpers";
import type {
  ApprovalAuditInfo,
  ApprovalDecision,
  ApprovalGrantInfo,
  ApprovalGrantScope,
  ApprovalInfo,
  AttachmentInfo,
  BotInfo,
  EngineInfo,
  GoalInfo,
  MessageInfo,
  ThreadInfo,
  TurnInfo,
  TurnMode,
} from "../shared/types";

export interface TurnActionsOptions {
  activeThread: ThreadInfo | undefined;
  activeBot: BotInfo | null | undefined;
  effectiveModel: string;
  engine: EngineInfo | null;
  turnMode: TurnMode;
  turbo: boolean;
  draft: ComposerDraft;
  composerAttachments: AttachmentInfo[];
  setComposerAttachments: Dispatch<SetStateAction<AttachmentInfo[]>>;
  messages: MessageInfo[];
  goals: GoalInfo[];
  activeThreadIdRef: MutableRefObject<string | null>;
  composerEpochRef: MutableRefObject<number>;
  pendingSendRef: MutableRefObject<{ threadId: string; fingerprint: string; sendId: string } | null>;
  queuedTurnsRef: MutableRefObject<TurnInfo[]>;
  turnsByIdRef: MutableRefObject<Record<string, TurnInfo>>;
  setMessages: Dispatch<SetStateAction<MessageInfo[]>>;
  setTurnsById: Dispatch<SetStateAction<Record<string, TurnInfo>>>;
  setQueuedTurns: Dispatch<SetStateAction<TurnInfo[]>>;
  setActiveTurn: Dispatch<SetStateAction<TurnInfo | null>>;
  setQueueBlockedTurn: Dispatch<SetStateAction<TurnInfo | null>>;
  setThreads: Dispatch<SetStateAction<ThreadInfo[]>>;
  setGoals: Dispatch<SetStateAction<GoalInfo[]>>;
  setApprovals: Dispatch<SetStateAction<ApprovalInfo[]>>;
  setApprovalGrants: Dispatch<SetStateAction<ApprovalGrantInfo[]>>;
  setApprovalAudits: Dispatch<SetStateAction<ApprovalAuditInfo[]>>;
  ensureDirectThread?: () => Promise<string | undefined>;
  loadBootstrap: () => Promise<void>;
  notify: (message: string) => void;
}

export function useTurnActions(opts: TurnActionsOptions) {
  const setDraft = opts.draft.set;
  const {
    activeThread,
    activeBot,
    effectiveModel,
    engine,
    turnMode,
    turbo,
    draft,
    composerAttachments,
    setComposerAttachments,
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
    ensureDirectThread,
    loadBootstrap,
    notify,
  } = opts;

  const [sendingEpoch, setSendingEpoch] = useState<number | null>(null);
  const [recoveringTurnId, setRecoveringTurnId] = useState<string | null>(null);
  const [interruptEpoch, setInterruptEpoch] = useState<number | null>(null);
  const [queueResuming, setQueueResuming] = useState(false);
  const [grantsOpen, setGrantsOpen] = useState(false);
  const [grantsLoading, setGrantsLoading] = useState(false);
  const [auditsLoading, setAuditsLoading] = useState(false);

  const sending = sendingEpoch !== null && sendingEpoch === composerEpochRef.current;
  const interrupting = interruptEpoch !== null && interruptEpoch === composerEpochRef.current;

  const setSending = useCallback((active: boolean) => {
    setSendingEpoch(active ? composerEpochRef.current : null);
  }, [composerEpochRef]);

  const setSendingForEpoch = useCallback((active: boolean, epoch: number) => {
    setSendingEpoch((cur) => (active ? epoch : cur === epoch ? null : cur));
  }, []);

  const setInterruptingForEpoch = useCallback((active: boolean, epoch: number) => {
    setInterruptEpoch((cur) => (active ? epoch : cur === epoch ? null : cur));
  }, []);

  const sendDeps: TurnSendDeps = useMemo(() => ({
    api,
    activeThreadIdRef,
    composerEpochRef,
    pendingSendRef,
    queuedTurnsRef,
    turnsByIdRef,
    isClientConflictRetriable: (error) =>
      error instanceof ApiError && error.status >= 400 && error.status < 500 && error.code !== "SEND_ID_CONFLICT",
    readableError,
    ensureDirectThread,
    setSendingForEpoch,
    setInterruptingForEpoch,
    setDraft,
    setComposerAttachments,
    setMessages,
    setTurnsById,
    setQueuedTurns,
    setActiveTurn,
    setQueueBlockedTurn,
    setThreads,
    notify,
  }), [
    activeThreadIdRef, composerEpochRef, ensureDirectThread, notify, pendingSendRef, queuedTurnsRef,
    setActiveTurn, setComposerAttachments, setDraft, setInterruptingForEpoch, setMessages,
    setQueueBlockedTurn, setQueuedTurns, setSendingForEpoch, setThreads, setTurnsById, turnsByIdRef,
  ]);

  const applyReturnedTurns = useCallback((returnedTurns: TurnInfo[], primaryTurn: TurnInfo, trackQueued: boolean) => {
    applyReturnedTurnsForView(sendDeps, returnedTurns, primaryTurn, trackQueued);
  }, [sendDeps]);

  const sendMessage = useCallback(async () => {
    if (sending) return;
    await performSendToThread(sendDeps, {
      targetThreadId: activeThreadIdRef.current,
      text: draft.get().trim(),
      attachments: composerAttachments,
      effectiveModel,
      engine,
      turnMode,
      turbo,
      epoch: composerEpochRef.current,
    });
  }, [activeThreadIdRef, composerAttachments, composerEpochRef, draft, effectiveModel, engine, sendDeps, sending, turbo, turnMode]);

  const recoverTurn = useCallback(async (turnId: string) => {
    const threadId = activeThreadIdRef.current;
    if (!threadId || sending || recoveringTurnId) return;
    const turn = turnsByIdRef.current[turnId];
    if (!turn || turn.threadId !== threadId) return;
    const source = messages.find((message) =>
      message.role === "user" && (message.turnId === turnId || message.id === turn.sourceMessageId));
    if (!source || !source.text.trim()) {
      notify("原消息已不可用，无法用新会话重试；请重新发送。");
      return;
    }
    const epoch = composerEpochRef.current;
    setRecoveringTurnId(turnId);
    setSendingForEpoch(true, epoch);
    try {
      const result = await api.sendMessage(threadId, source.text, undefined, source.attachments ?? [], crypto.randomUUID(), turnId);
      const returnedAssistants = (result.assistants && result.assistants.length > 0
        ? result.assistants
        : [result.assistant]).filter((item): item is MessageInfo => Boolean(item));
      const returnedTurns = [
        ...(result.turns ?? [result.turn]).filter((item): item is TurnInfo => Boolean(item)),
        ...(result.recoveredTurn ? [result.recoveredTurn] : []),
      ];
      if (returnedTurns.length > 0) {
        applyReturnedTurns(returnedTurns, returnedTurns[0]!, false);
      }
      setMessages((current) => {
        let next = upsertMessage(current, result.message);
        for (const assistant of returnedAssistants) {
          if (!next.some((message) => message.id === assistant.id)) next = upsertMessage(next, assistant);
        }
        return next;
      });
    } catch (error) {
      notify(readableError(error, "用新会话重试失败，请稍后重试。"));
    } finally {
      setSendingForEpoch(false, epoch);
      setRecoveringTurnId(null);
    }
  }, [activeThreadIdRef, applyReturnedTurns, composerEpochRef, messages, notify, recoveringTurnId, sending, setMessages, setSendingForEpoch, turnsByIdRef]);

  const interrupt = useCallback(async () => {
    const threadId = activeThreadIdRef.current;
    if (!threadId || interrupting) return false;
    return performInterruptOnThread(sendDeps, threadId, composerEpochRef.current, activeThread?.activeTurnId);
  }, [activeThread?.activeTurnId, activeThreadIdRef, composerEpochRef, interrupting, sendDeps]);

  const steerExecution = useCallback(async (guidance: string) => {
    const threadId = activeThreadIdRef.current;
    const text = guidance.trim();
    if (!threadId || !text || sending) return;
    const epoch = composerEpochRef.current;
    setSendingForEpoch(true, epoch);
    try {
      const result = await api.steerThread(threadId, text);
      if (composerEpochRef.current === epoch && activeThreadIdRef.current === threadId) {
        setDraft("");
        setMessages((current) => upsertMessage(current, result.message));
      }
    } catch (error) {
      notify(readableError(error, "实时引导发送失败。"));
    } finally {
      setSendingForEpoch(false, epoch);
    }
  }, [activeThreadIdRef, composerEpochRef, notify, sending, setDraft, setMessages, setSendingForEpoch]);

  const interruptAndSend = useCallback(async () => {
    if (sending || interrupting) return;
    await performInterruptAndSend(
      sendDeps,
      {
        targetThreadId: activeThreadIdRef.current,
        text: draft.get().trim(),
        attachments: [...composerAttachments],
        effectiveModel,
        engine,
        turnMode,
        turbo,
        epoch: composerEpochRef.current,
      },
      activeThread?.activeTurnId,
    );
  }, [activeThread?.activeTurnId, activeThreadIdRef, composerAttachments, composerEpochRef, draft, effectiveModel, engine, interrupting, sendDeps, sending, turbo, turnMode]);

  const addGoalInstruction = useCallback(async (guidance: string) => {
    const threadId = activeThreadIdRef.current;
    const text = guidance.trim();
    if (!threadId || !text || sending) return;
    const threadGoal = goals.find((item) => item.threadId === threadId && !["completed", "failed", "cancelled"].includes(item.status));
    if (!threadGoal?.currentStepId) {
      notify("当前没有可补充要求的运行中步骤。");
      return;
    }
    const epoch = composerEpochRef.current;
    setSendingForEpoch(true, epoch);
    try {
      const { goal: updated } = await api.addStepInstruction(threadGoal.id, threadGoal.currentStepId, text);
      if (composerEpochRef.current === epoch && activeThreadIdRef.current === threadId) {
        setDraft("");
      }
      setGoals((current) => upsertGoal(current, updated));
      notify("已补充到当前目标步骤（将在下次执行或重试时生效）。");
    } catch (error) {
      notify(readableError(error, "补充步骤要求失败。"));
    } finally {
      setSendingForEpoch(false, epoch);
    }
  }, [activeThreadIdRef, composerEpochRef, goals, notify, sending, setDraft, setGoals, setSendingForEpoch]);

  const resumeQueue = useCallback(async () => {
    const threadId = activeThreadIdRef.current;
    if (!threadId || queueResuming) return;
    setQueueResuming(true);
    try {
      const result = await api.resumeQueue(threadId);
      setThreads((current) => upsertThread(current, result.thread));
      if (activeThreadIdRef.current === threadId) {
        setQueueBlockedTurn(null);
        const nextQueued = result.queuedTurns ?? [];
        queuedTurnsRef.current = nextQueued;
        setQueuedTurns(nextQueued);
        setTurnsById((current) => {
          const next = { ...current };
          for (const turn of nextQueued) next[turn.id] = turn;
          turnsByIdRef.current = next;
          return next;
        });
      }
    } catch (error) {
      notify(readableError(error, "无法继续排队，请稍后重试。"));
    } finally {
      setQueueResuming(false);
    }
  }, [activeThreadIdRef, notify, queueResuming, queuedTurnsRef, setQueueBlockedTurn, setQueuedTurns, setThreads, setTurnsById, turnsByIdRef]);

  const decideApproval = useCallback(
    async (approvalId: string, decision: ApprovalDecision, expectedVersion: number, grantScope?: ApprovalGrantScope) => {
      try {
        const result = await api.decideApproval(approvalId, decision, expectedVersion, grantScope);
        setApprovals((current) =>
          current.map((approval) => {
            if (approval.id !== approvalId) return approval;
            return (
              result?.approval ?? {
                ...approval,
                status: decision === "deny" ? "denied" : "dispatching",
                decision,
                version: approval.version + 1,
                ...(grantScope ? { grantScope } : {}),
              }
            );
          }),
        );
        if (result?.approval?.grantError) notify(result.approval.grantError);
      } catch (error) {
        notify(readableError(error, "审批选择提交失败，请重试。"));
        if (error instanceof ApiError && (error.status === 400 || error.status === 409 || error.status === 503)) {
          void loadBootstrap();
        }
        throw error;
      }
    },
    [loadBootstrap, notify, setApprovals],
  );

  const openGrants = useCallback(async () => {
    setGrantsOpen(true);
    setGrantsLoading(true);
    setAuditsLoading(true);
    try {
      const [{ grants }, auditResult] = await Promise.all([
        api.approvalGrants(activeBot?.id),
        api.approvalAudits(100).catch(() => ({ audits: [] as ApprovalAuditInfo[] })),
      ]);
      setApprovalGrants(grants);
      setApprovalAudits(auditResult.audits);
    } catch (error) {
      notify(readableError(error, "读取授权列表失败。"));
    } finally {
      setGrantsLoading(false);
      setAuditsLoading(false);
    }
  }, [activeBot?.id, notify, setApprovalAudits, setApprovalGrants]);

  const revokeGrant = useCallback(async (grantId: string) => {
    try {
      await api.revokeApprovalGrant(grantId);
      setApprovalGrants((current) => current.map((grant) => (
        grant.id === grantId ? { ...grant, revokedAt: Date.now() } : grant
      )));
      void api.approvalAudits(100)
        .then((result) => setApprovalAudits(result.audits))
        .catch(() => {});
    } catch (error) {
      notify(readableError(error, "撤销授权失败，请重试。"));
      throw error;
    }
  }, [notify, setApprovalAudits, setApprovalGrants]);

  return {
    sending,
    setSending,
    recoveringTurnId,
    interrupting,
    queueResuming,
    grantsOpen,
    setGrantsOpen,
    grantsLoading,
    auditsLoading,
    sendMessage,
    recoverTurn,
    interrupt,
    steerExecution,
    interruptAndSend,
    addGoalInstruction,
    resumeQueue,
    decideApproval,
    openGrants,
    revokeGrant,
  };
}
