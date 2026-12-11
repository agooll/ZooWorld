import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { isMultiAcpModelReference, resolveEngineCapabilities } from "../../../../packages/protocol/src/index.ts";
import {
  catalogModelFor,
  isDirectModelId,
  isTurnActivelyRunning,
  sendFingerprint,
  upsertMessage,
  upsertQueuedTurn,
} from "../shared/storeHelpers.ts";
import type {
  AttachmentInfo,
  EngineInfo,
  MessageInfo,
  ThreadInfo,
  TurnInfo,
  TurnMode,
} from "../shared/types.ts";

const DEFAULT_LEARN_PROMPT = "请总结本次对话与项目中的关键经验，并沉淀到长期记忆。";
const DEFAULT_LEARN_WITH_ATTACHMENTS_PROMPT = "请总结附件与本轮对话中的关键经验，并沉淀到长期记忆。";

export interface TurnSendSnapshot {
  targetThreadId: string | null;
  text: string;
  attachments: AttachmentInfo[];
  effectiveModel: string;
  engine: EngineInfo | null;
  turnMode: TurnMode;
  turbo: boolean;
  epoch: number;
}

export interface SendMessageResponse {
  message: MessageInfo;
  assistant: MessageInfo | null;
  assistants?: MessageInfo[];
  turn: TurnInfo | null;
  turns?: TurnInfo[];
  decision?: { action: "respond" | "silence"; reason?: string; source?: string };
}

export interface InterruptResponse {
  ok?: boolean;
  cancelledTurnIds?: string[];
  thread?: ThreadInfo;
  turn?: TurnInfo;
}

export interface TurnSendDeps {
  api: {
    sendMessage: (
      threadId: string,
      text: string,
      targetBotId?: string,
      attachments?: AttachmentInfo[],
      sendId?: string,
      recoverTurnId?: string,
      mode?: TurnMode,
      turbo?: boolean,
    ) => Promise<SendMessageResponse>;
    interrupt: (threadId: string) => Promise<InterruptResponse | null>;
  };
  activeThreadIdRef: MutableRefObject<string | null>;
  composerEpochRef: MutableRefObject<number>;
  pendingSendRef: MutableRefObject<{ threadId: string; fingerprint: string; sendId: string } | null>;
  queuedTurnsRef: MutableRefObject<TurnInfo[]>;
  turnsByIdRef: MutableRefObject<Record<string, TurnInfo>>;
  isClientConflictRetriable?: (error: unknown) => boolean;
  readableError: (error: unknown, fallback: string) => string;
  createSendId?: () => string;
  ensureDirectThread?: () => Promise<string | undefined>;
  setSendingForEpoch: (active: boolean, epoch: number) => void;
  setInterruptingForEpoch: (active: boolean, epoch: number) => void;
  setDraft: Dispatch<SetStateAction<string>>;
  setComposerAttachments: Dispatch<SetStateAction<AttachmentInfo[]>>;
  setMessages: Dispatch<SetStateAction<MessageInfo[]>>;
  setTurnsById: Dispatch<SetStateAction<Record<string, TurnInfo>>>;
  setQueuedTurns: Dispatch<SetStateAction<TurnInfo[]>>;
  setActiveTurn: Dispatch<SetStateAction<TurnInfo | null>>;
  setQueueBlockedTurn: Dispatch<SetStateAction<TurnInfo | null>>;
  setThreads: Dispatch<SetStateAction<ThreadInfo[]>>;
  notify: (message: string) => void;
}

export function mergeSentMessages(
  current: MessageInfo[],
  userMessage: MessageInfo,
  returnedAssistants: MessageInfo[],
): MessageInfo[] {
  let next = upsertMessage(current, userMessage);
  for (const assistant of returnedAssistants) {
    const existingAssistant = next.find((message) => message.id === assistant.id);
    if (existingAssistant?.streaming || (existingAssistant && existingAssistant.text.length > assistant.text.length)) {
      next = upsertMessage(next, {
        ...assistant,
        text: existingAssistant.text || assistant.text,
        thought: existingAssistant.thought || assistant.thought,
        tools: existingAssistant.tools.length ? existingAssistant.tools : assistant.tools,
        streaming: existingAssistant.streaming,
      });
    } else {
      next = upsertMessage(next, assistant);
    }
  }
  return next;
}

export function applyReturnedTurnsForView(
  deps: Pick<TurnSendDeps, "queuedTurnsRef" | "turnsByIdRef" | "setTurnsById" | "setQueuedTurns" | "setActiveTurn">,
  returnedTurns: TurnInfo[],
  primaryTurn: TurnInfo,
  trackQueued: boolean,
): void {
  deps.setTurnsById((current) => {
    const next = { ...current };
    for (const turn of returnedTurns) {
      if (!trackQueued || !(turn.id in next)) next[turn.id] = turn;
    }
    deps.turnsByIdRef.current = next;
    return next;
  });
  if (trackQueued) {
    deps.setQueuedTurns((current) => {
      let next = [...current];
      for (const turn of returnedTurns) {
        const known = deps.turnsByIdRef.current[turn.id];
        if ((!known || known.status === "queued") && turn.status === "queued") {
          next = upsertQueuedTurn(next, turn);
        }
      }
      deps.queuedTurnsRef.current = next;
      return next;
    });
  }
  deps.setActiveTurn((current) => {
    if (current && isTurnActivelyRunning(current)) return current;
    return deps.turnsByIdRef.current[primaryTurn.id] ?? primaryTurn;
  });
}

export function validateSendSnapshot(
  snapshot: TurnSendSnapshot,
  notify: (message: string) => void,
): { ok: true; mode: TurnMode; turboEnabled: boolean; text: string } | { ok: false } {
  const slashLearn = /^\/learn(?:\s+([\s\S]+))?$/i.exec(snapshot.text);
  const requestedMode: TurnMode = slashLearn ? "learn" : snapshot.turnMode;
  const resolvedText = slashLearn
    ? (slashLearn[1]?.trim() || (snapshot.attachments.length > 0 ? DEFAULT_LEARN_WITH_ATTACHMENTS_PROMPT : DEFAULT_LEARN_PROMPT))
    : (!snapshot.text && requestedMode === "learn"
      ? (snapshot.attachments.length > 0 ? DEFAULT_LEARN_WITH_ATTACHMENTS_PROMPT : DEFAULT_LEARN_PROMPT)
      : snapshot.text);
  if (!resolvedText && snapshot.attachments.length === 0) return { ok: false };
  const modelMeta = catalogModelFor(snapshot.effectiveModel, snapshot.engine?.models ?? []);
  const extraAcp = isMultiAcpModelReference(snapshot.effectiveModel);
  const engineCaps = resolveEngineCapabilities({
    model: snapshot.effectiveModel,
    acpEngines: snapshot.engine?.acpEngines,
    catalogModel: modelMeta,
  });
  if ((isDirectModelId(snapshot.effectiveModel) || extraAcp) && (!modelMeta || modelMeta.executable === false)) {
    notify(modelMeta?.unavailableReason || "当前模型不可用，请切换模型或在设置中检查执行端。");
    return { ok: false };
  }
  if (snapshot.attachments.length > 0 && !engineCaps.attachments) {
    notify("当前模型不支持图片或文件附件，请先移除待发送附件或切换模型。");
    return { ok: false };
  }
  const mode = requestedMode === "plan" && !engineCaps.planMode ? "execute" : requestedMode;
  const turboEnabled = snapshot.turbo && mode === "execute";
  return { ok: true, mode, turboEnabled, text: resolvedText };
}

export async function performInterruptOnThread(
  deps: TurnSendDeps,
  targetThreadId: string,
  epoch: number,
  activeTurnIdFallback?: string,
): Promise<boolean> {
  deps.setInterruptingForEpoch(true, epoch);
  try {
    const result = await deps.api.interrupt(targetThreadId);
    deps.setThreads((current) =>
      current.map((thread) =>
        thread.id === targetThreadId ? (result?.thread ?? { ...thread, activeTurnId: undefined }) : thread,
      ),
    );
    if (deps.activeThreadIdRef.current === targetThreadId) {
      deps.queuedTurnsRef.current = [];
      deps.setQueuedTurns([]);
      deps.setQueueBlockedTurn(null);
      const cancelledIds = new Set(result?.cancelledTurnIds ?? []);
      deps.setTurnsById((current) => {
        const next = { ...current };
        for (const id of cancelledIds) {
          const existing = next[id];
          if (existing) next[id] = { ...existing, status: "cancelled" };
        }
        deps.turnsByIdRef.current = next;
        return next;
      });
      deps.setActiveTurn((current) =>
        result?.turn ?? (current ? { ...current, status: "cancelled" } : { id: activeTurnIdFallback ?? "current", threadId: targetThreadId, status: "cancelled" }),
      );
    }
    return true;
  } catch (error) {
    deps.notify(deps.readableError(error, "无法停止当前任务。"));
    return false;
  } finally {
    deps.setInterruptingForEpoch(false, epoch);
  }
}

async function resolveTargetThreadId(
  deps: TurnSendDeps,
  snapshot: TurnSendSnapshot,
): Promise<string | null> {
  if (snapshot.targetThreadId) return snapshot.targetThreadId;
  if (!deps.ensureDirectThread) return null;
  deps.setSendingForEpoch(true, snapshot.epoch);
  const created = (await deps.ensureDirectThread()) ?? null;
  if (!created) deps.setSendingForEpoch(false, snapshot.epoch);
  return created;
}

function resolveSendId(
  deps: TurnSendDeps,
  snapshot: TurnSendSnapshot,
  threadId: string,
  turboEnabled: boolean,
): { sendId: string; isCurrentEpoch: boolean } {
  const fingerprint = JSON.stringify([sendFingerprint(threadId, snapshot.text, snapshot.attachments), turboEnabled]);
  const isCurrentEpoch = deps.composerEpochRef.current === snapshot.epoch && deps.activeThreadIdRef.current === threadId;
  const cached = isCurrentEpoch
    && deps.pendingSendRef.current
    && deps.pendingSendRef.current.threadId === threadId
    && deps.pendingSendRef.current.fingerprint === fingerprint
    ? deps.pendingSendRef.current.sendId
    : undefined;
  const sendId = cached ?? (deps.createSendId ? deps.createSendId() : crypto.randomUUID());
  if (isCurrentEpoch) {
    deps.pendingSendRef.current = { threadId, fingerprint, sendId };
  }
  return { sendId, isCurrentEpoch };
}

function applySuccessfulSendToView(
  deps: TurnSendDeps,
  snapshot: TurnSendSnapshot,
  threadId: string,
  result: SendMessageResponse,
): void {
  if (deps.composerEpochRef.current !== snapshot.epoch || deps.activeThreadIdRef.current !== threadId) {
    return;
  }
  const returnedAssistants = (result.assistants && result.assistants.length > 0)
    ? result.assistants
    : (result.assistant ? [result.assistant] : []);
  const returnedTurns = (result.turns && result.turns.length > 0)
    ? result.turns
    : (result.turn ? [result.turn] : []);
  deps.setDraft("");
  deps.setComposerAttachments([]);
  if (returnedTurns.length > 0) {
    applyReturnedTurnsForView(deps, returnedTurns, returnedTurns[0]!, true);
  } else {
    deps.notify(result.decision?.reason || "当前消息无需机器人插话，已保持沉默（用 @ 可强制点名）");
  }
  deps.setMessages((current) => mergeSentMessages(current, result.message, returnedAssistants));
}

export async function performSendToThread(
  deps: TurnSendDeps,
  snapshot: TurnSendSnapshot,
): Promise<void> {
  const checked = validateSendSnapshot(snapshot, deps.notify);
  if (!checked.ok) return;

  const threadId = await resolveTargetThreadId(deps, snapshot);
  if (!threadId) return;
  // 从空状态首次发送会触发 ensureDirectThread -> selectThread 递增 epoch；此时应绑定新线程的新 epoch，避免发送结果被当作切走丢弃。
  const effectiveEpoch = !snapshot.targetThreadId && deps.activeThreadIdRef.current === threadId
    ? deps.composerEpochRef.current
    : snapshot.epoch;
  const effectiveSnapshot: TurnSendSnapshot = effectiveEpoch === snapshot.epoch
    ? snapshot
    : { ...snapshot, epoch: effectiveEpoch };

  const { mode, turboEnabled, text } = checked;
  const sendSnapshot: TurnSendSnapshot = text === effectiveSnapshot.text ? effectiveSnapshot : { ...effectiveSnapshot, text };
  const { sendId } = resolveSendId(deps, sendSnapshot, threadId, turboEnabled);
  deps.setSendingForEpoch(true, effectiveEpoch);
  try {
    const result = await deps.api.sendMessage(
      threadId,
      text,
      undefined,
      sendSnapshot.attachments,
      sendId,
      undefined,
      mode,
      turboEnabled,
    );
    if (deps.pendingSendRef.current?.sendId === sendId) {
      deps.pendingSendRef.current = null;
    }
    applySuccessfulSendToView(deps, effectiveSnapshot, threadId, result);
  } catch (error) {
    if (deps.pendingSendRef.current?.sendId === sendId && deps.isClientConflictRetriable?.(error)) {
      deps.pendingSendRef.current = null;
    }
    const message = deps.readableError(error, "消息发送失败，请重试。");
    const sameThread = deps.composerEpochRef.current === effectiveEpoch && deps.activeThreadIdRef.current === threadId;
    deps.notify(sameThread ? message : `原会话消息发送失败：${message}`);
  } finally {
    deps.setSendingForEpoch(false, effectiveEpoch);
  }
}

export async function performInterruptAndSend(
  deps: TurnSendDeps,
  snapshot: TurnSendSnapshot,
  activeTurnIdFallback?: string,
): Promise<boolean> {
  if (!snapshot.targetThreadId) return false;
  const checked = validateSendSnapshot(snapshot, deps.notify);
  if (!checked.ok) return false;

  deps.setSendingForEpoch(true, snapshot.epoch);
  try {
    const stopped = await performInterruptOnThread(deps, snapshot.targetThreadId, snapshot.epoch, activeTurnIdFallback);
    if (!stopped) return false;
    await performSendToThread(deps, snapshot);
    return true;
  } finally {
    deps.setSendingForEpoch(false, snapshot.epoch);
  }
}
