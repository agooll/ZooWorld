import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { api, readableError } from "../shared/api";
import { confirmAction } from "../shared/confirmDialog";
import {
  botProtected,
  catalogModelFor,
  isDirectModelId,
  prepareAttachment,
  upsertThread,
  type ModelScope,
} from "../shared/storeHelpers";
import type {
  AttachmentInfo,
  BotInfo,
  EffortOption,
  EngineInfo,
  GoalInfo,
  RoomInfo,
  ThreadInfo,
} from "../shared/types";

export interface ThreadActionsOptions {
  activeThread: ThreadInfo | undefined;
  activeBot: BotInfo | null | undefined;
  effectiveModel: string;
  engine: EngineInfo | null;
  rooms: RoomInfo[];
  threads: ThreadInfo[];
  activeThreadIdRef: MutableRefObject<string | null>;
  composerEpochRef: MutableRefObject<number>;
  selectThread: (threadId: string) => Promise<void>;
  loadBootstrap: () => Promise<void>;
  setThreads: Dispatch<SetStateAction<ThreadInfo[]>>;
  setBots: Dispatch<SetStateAction<BotInfo[]>>;
  setBot: Dispatch<SetStateAction<BotInfo | null>>;
  setGoals: Dispatch<SetStateAction<GoalInfo[]>>;
  setSidebarOpen: Dispatch<SetStateAction<boolean>>;
  notify: (message: string, tone?: "error" | "success" | "info") => void;
}

async function performDeleteBot(
  targetBot: BotInfo,
  deps: Pick<
    ThreadActionsOptions,
    "rooms" | "threads" | "activeThreadIdRef" | "selectThread" | "loadBootstrap" | "setThreads" | "setBots" | "setBot" | "setGoals" | "notify"
  >,
): Promise<boolean> {
  const { rooms, threads, activeThreadIdRef, selectThread, loadBootstrap, setThreads, setBots, setBot, setGoals, notify } = deps;
  if (botProtected(targetBot)) {
    notify("默认系统机器人不可删除");
    return false;
  }
  const coordRooms = rooms.filter((room) => room.coordinatorBotId === targetBot.id);
  if (coordRooms.length > 0) {
    notify(`「${targetBot.name}」目前担任房间「${coordRooms.map((room) => room.title).join("、")}」的协调者，请先更换房间协调者后再删除。`);
    return false;
  }
  const directThreads = threads.filter(
    (item) => item.botId === targetBot.id && item.kind !== "room" && !item.parentThreadId,
  );
  const ok = await confirmAction({
    title: "删除机器人",
    message: directThreads.length > 0
      ? `确定删除机器人「${targetBot.name}」及其 ${directThreads.length} 段关联会话？`
      : `确定删除机器人「${targetBot.name}」？`,
    detail: directThreads.length > 0
      ? "删除后，该机器人的模型配置、专属技能、权限覆盖以及这些直聊记录将一并清理，无法撤销。"
      : "该机器人的模型配置、专属技能与权限覆盖将被移除，无法撤销。",
    confirmLabel: "删除机器人",
    tone: "danger",
  });
  if (!ok) return false;
  try {
    const removedIds = new Set<string>();
    for (const th of directThreads) {
      await api.deleteThread(th.id);
      removedIds.add(th.id);
    }
    if (removedIds.size > 0) {
      setThreads((current) => current.filter((item) => !removedIds.has(item.id) && !removedIds.has(item.parentThreadId ?? "")));
      setGoals((current) => current.filter((item) => !removedIds.has(item.threadId)));
    }
    await api.deleteBot(targetBot.id);
    setBots((current) => current.filter((item) => item.id !== targetBot.id));
    setBot((current) => (current?.id === targetBot.id ? null : current));
    if (activeThreadIdRef.current && removedIds.has(activeThreadIdRef.current)) {
      const next = threads.find((item) => !removedIds.has(item.id) && item.kind !== "lane");
      if (next) await selectThread(next.id);
      else await loadBootstrap();
    }
    notify(`已删除机器人「${targetBot.name}」`, "success");
    return true;
  } catch (error) {
    notify(readableError(error, "删除机器人失败。"));
    return false;
  }
}

export function useThreadActions(opts: ThreadActionsOptions) {
  const {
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
  } = opts;

  const [effortsByModel, setEffortsByModel] = useState<Record<string, { options: EffortOption[]; current?: string; loading?: boolean; error?: string }>>({});
  const effortProbesInFlight = useRef<Set<string>>(new Set());
  const effortProbeAttempts = useRef<Map<string, number>>(new Map());
  const [creating, setCreating] = useState(false);
  const [composerAttachments, setComposerAttachments] = useState<AttachmentInfo[]>([]);
  const [attaching, setAttaching] = useState(false);
  const uploadOpRef = useRef(0);

  const resetThreadAttachments = useCallback(() => {
    setComposerAttachments([]);
    setAttaching(false);
  }, []);

  const createThread = useCallback(async (botId?: string): Promise<ThreadInfo | undefined> => {
    if (creating) return undefined;
    setCreating(true);
    try {
      const { thread } = await api.createThread(botId);
      setThreads((current) => upsertThread(current, thread));
      await selectThread(thread.id);
      setSidebarOpen(false);
      return thread;
    } catch (error) {
      notify(readableError(error, "新会话创建失败。"));
      return undefined;
    } finally {
      setCreating(false);
    }
  }, [creating, notify, selectThread, setSidebarOpen, setThreads]);

  const deleteThread = useCallback(async (thread: ThreadInfo) => {
    const ok = await confirmAction({
      title: "删除会话",
      message: `确定删除会话「${thread.title || "未命名会话"}」？`,
      detail: "该会话中的消息历史、排队任务与关联记录将一并清理，无法撤销。",
      confirmLabel: "删除会话",
      tone: "danger",
    });
    if (!ok) return;
    try {
      await api.deleteThread(thread.id);
      setThreads((current) => current.filter((item) => item.id !== thread.id));
      setGoals((current) => current.filter((item) => item.threadId !== thread.id));
      if (activeThreadIdRef.current === thread.id) {
        const next = threads.find((item) => item.id !== thread.id && item.kind !== "lane");
        if (next) await selectThread(next.id);
        else await loadBootstrap();
      }
    } catch (error) {
      notify(readableError(error, "会话删除失败。"));
    }
  }, [activeThreadIdRef, loadBootstrap, notify, selectThread, setGoals, setThreads, threads]);

  const deleteBot = useCallback(
    (targetBot: BotInfo) => performDeleteBot(targetBot, {
      rooms,
      threads,
      activeThreadIdRef,
      selectThread,
      loadBootstrap,
      setThreads,
      setBots,
      setBot,
      setGoals,
      notify,
    }),
    [activeThreadIdRef, loadBootstrap, notify, rooms, selectThread, setBot, setBots, setGoals, setThreads, threads],
  );

  const archiveThread = useCallback(async (thread: ThreadInfo, archived: boolean) => {
    try {
      const { thread: updated } = await api.archiveThread(thread.id, archived);
      setThreads((current) => upsertThread(current, updated));
      notify(archived ? `已归档会话「${thread.title || "未命名会话"}」` : `已恢复会话「${thread.title || "未命名会话"}」`);
      if (archived && activeThreadIdRef.current === thread.id) {
        const next = threads.find((item) => item.id !== thread.id && item.kind !== "lane" && !item.archivedAt);
        if (next) await selectThread(next.id);
      }
    } catch (error) {
      notify(readableError(error, archived ? "归档会话失败。" : "取消归档失败。"));
    }
  }, [activeThreadIdRef, notify, selectThread, setThreads, threads]);

  const updateThreadCwd = useCallback(async (threadId: string, cwd: string | null) => {
    try {
      const { thread: updated } = await api.updateThreadCwd(threadId, cwd);
      setThreads((current) => upsertThread(current, updated));
      notify(updated.cwd ? `本会话工作目录已绑定为：${updated.cwd}` : "已恢复使用默认工作区目录");
    } catch (error) {
      notify(readableError(error, "更新会话工作目录失败。"));
      throw error;
    }
  }, [notify, setThreads]);

  const updateThreadRefDirs = useCallback(async (threadId: string, refDirs: string[]) => {
    try {
      const { thread: updated } = await api.updateThreadRefDirs(threadId, refDirs);
      setThreads((current) => upsertThread(current, updated));
      notify(updated.refDirs?.length ? `已更新 ${updated.refDirs.length} 个只读参考目录` : "已清空本会话只读参考目录");
    } catch (error) {
      notify(readableError(error, "更新只读参考目录失败。"));
      throw error;
    }
  }, [notify, setThreads]);

  const editAndForkMessage = useCallback(async (messageId: string, editedText: string) => {
    const threadId = activeThreadIdRef.current;
    if (!threadId) return;
    try {
      const { thread: forked } = await api.forkThread(threadId, messageId, editedText);
      setThreads((current) => upsertThread(current, forked));
      await selectThread(forked.id);
      notify("已创建分支会话并重新发送");
    } catch (error) {
      notify(readableError(error, "编辑分叉失败，请重试。"));
      throw error;
    }
  }, [activeThreadIdRef, notify, selectThread, setThreads]);

  const attachFiles = useCallback(async (files: File[]) => {
    const startThreadId = activeThreadIdRef.current;
    if (files.length === 0) return;
    const attachedMeta = catalogModelFor(effectiveModel, engine?.models ?? []);
    if (attachedMeta?.supportsAttachments === false) {
      notify("当前模型不支持图片或文件附件，请切换模型后再添加。");
      return;
    }
    const epoch = composerEpochRef.current;
    const opId = ++uploadOpRef.current;
    setAttaching(true);
    try {
      const uploaded: AttachmentInfo[] = [];
      for (const file of files.slice(0, 4)) {
        if (composerEpochRef.current !== epoch || activeThreadIdRef.current !== startThreadId) return;
        const prepared = await prepareAttachment(file);
        if (!prepared) continue;
        if (composerEpochRef.current !== epoch || activeThreadIdRef.current !== startThreadId) return;
        const { attachment } = await api.uploadAttachment(prepared);
        if (composerEpochRef.current !== epoch || activeThreadIdRef.current !== startThreadId) return;
        uploaded.push(attachment);
      }
      if (composerEpochRef.current !== epoch || activeThreadIdRef.current !== startThreadId) return;
      if (uploaded.length > 0) setComposerAttachments((current) => [...current, ...uploaded].slice(0, 4));
      else notify("暂不支持该文件格式，请选择图片、文本、Markdown、JSON、CSV、YAML、代码、PDF 或 docx/xlsx/pptx 文档。");
    } catch (error) {
      if (composerEpochRef.current === epoch && activeThreadIdRef.current === startThreadId) {
        notify(readableError(error, "附件上传失败，请重试。"));
      }
    } finally {
      if (composerEpochRef.current === epoch && uploadOpRef.current === opId) {
        setAttaching(false);
      }
    }
  }, [activeThreadIdRef, composerEpochRef, effectiveModel, engine?.models, notify]);

  const removeAttachment = useCallback((attachmentId: string) => {
    setComposerAttachments((current) => current.filter((attachment) => attachment.id !== attachmentId));
  }, []);

  const loadModelEfforts = useCallback(
    async (model: string) => {
      if (!model) return;
      const info = engine?.models.find((item) => item.id === model);
      const catalog = info?.efforts;
      if (catalog && catalog.length > 0) {
        setEffortsByModel((current) => ({ ...current, [model]: { options: catalog, current: info?.effortDefault } }));
        return;
      }
      if (isDirectModelId(model)) return;
      if (effortsByModel[model]?.options?.length) return;
      if (effortProbesInFlight.current.has(model)) return;
      effortProbesInFlight.current.add(model);
      setEffortsByModel((current) => ({
        ...current,
        [model]: { ...(current[model] ?? { options: [] }), loading: true, error: undefined },
      }));
      try {
        const result = await api.modelEffort(model);
        setEffortsByModel((current) => ({
          ...current,
          [model]: {
            options: result.efforts ?? [],
            ...(result.current ? { current: result.current } : {}),
            ...(result.status === "error" ? { error: result.error ?? "档位探测失败" } : {}),
          },
        }));
      } catch (error) {
        setEffortsByModel((current) => ({
          ...current,
          [model]: { options: [], error: readableError(error, "档位探测失败，可重试或先发一轮后再选") },
        }));
      } finally {
        effortProbesInFlight.current.delete(model);
      }
    },
    [effortsByModel, engine],
  );

  const ensureActiveThreadId = useCallback(async (): Promise<string | undefined> => {
    if (activeThreadIdRef.current) return activeThreadIdRef.current;
    try {
      const { thread } = await api.createThread(activeBot?.id);
      setThreads((current) => upsertThread(current, thread));
      activeThreadIdRef.current = thread.id;
      await selectThread(thread.id);
      return thread.id;
    } catch (error) {
      notify(readableError(error, "新会话创建失败，无法保存配置。"));
      return undefined;
    }
  }, [activeBot?.id, activeThreadIdRef, notify, selectThread, setThreads]);

  const changeModel = useCallback(
    async (model: string, scope: ModelScope = "thread") => {
      const threadId = await ensureActiveThreadId();
      if (!threadId) return;
      try {
        const hadEffort = Boolean(activeThread?.effort);
        const { thread, bot: updatedBot } = await api.updateModel(threadId, model, { scope });
        setThreads((current) => upsertThread(current, thread));
        if (updatedBot) {
          setBots((current) => current.map((item) => (item.id === updatedBot.id ? updatedBot : item)));
          setBot((current) => (current?.id === updatedBot.id ? updatedBot : current));
        }
        if (scope === "bot") {
          const botLabel = (engine?.models ?? []).find((item) => item.id === model)?.label || model;
          notify(`已把「${updatedBot?.name ?? activeBot?.name ?? "机器人"}」的默认模型改为 ${botLabel}，跟随中的会话已同步。`);
        } else if (hadEffort && !thread.effort) {
          notify("已切换模型，原推理档位已清空；请按新模型重新选择档位。");
        }
        void loadModelEfforts(model);
      } catch (error) {
        notify(readableError(error, "模型切换失败。"));
        throw error;
      }
    },
    [activeBot?.name, activeThread?.effort, engine?.models, ensureActiveThreadId, loadModelEfforts, notify, setBot, setBots, setThreads],
  );

  const followBotModel = useCallback(async () => {
    const threadId = activeThreadIdRef.current;
    if (!threadId) return;
    try {
      const { thread } = await api.followBotModel(threadId);
      setThreads((current) => upsertThread(current, thread));
      notify("已恢复跟随机器人默认模型。");
    } catch (error) {
      notify(readableError(error, "恢复跟随失败。"));
      throw error;
    }
  }, [activeThreadIdRef, notify, setThreads]);

  const changeEffort = useCallback(async (effort: string | null) => {
    const threadId = await ensureActiveThreadId();
    if (!threadId) return;
    try {
      const { thread } = await api.updateEffort(threadId, effort);
      setThreads((current) => upsertThread(current, thread));
    } catch (error) {
      notify(readableError(error, "推理档位切换失败。"));
      throw error;
    }
  }, [ensureActiveThreadId, notify, setThreads]);

  useEffect(() => {
    if (!effectiveModel) return;
    if (effortsByModel[effectiveModel]) return;
    void loadModelEfforts(effectiveModel);
  }, [effectiveModel, effortsByModel, loadModelEfforts]);

  useEffect(() => {
    if (!effectiveModel || isDirectModelId(effectiveModel)) return;
    const entry = effortsByModel[effectiveModel];
    if (!entry?.error || effortProbesInFlight.current.has(effectiveModel)) return;
    const attempts = effortProbeAttempts.current.get(effectiveModel) ?? 0;
    if (attempts >= 1) return;
    effortProbeAttempts.current.set(effectiveModel, attempts + 1);
    const model = effectiveModel;
    const timer = setTimeout(() => {
      setEffortsByModel((current) => {
        if (!current[model]) return current;
        const next = { ...current };
        delete next[model];
        return next;
      });
    }, 500);
    return () => clearTimeout(timer);
  }, [effectiveModel, effortsByModel]);

  const retryEffort = useCallback(() => {
    const model = effectiveModel;
    if (!model) return;
    effortProbeAttempts.current.delete(model);
    setEffortsByModel((current) => {
      const next = { ...current };
      delete next[model];
      return next;
    });
    void loadModelEfforts(model);
  }, [effectiveModel, loadModelEfforts]);

  return {
    creating,
    attaching,
    composerAttachments,
    setComposerAttachments,
    effortsByModel,
    resetThreadAttachments,
    createThread,
    deleteBot,
    deleteThread,
    archiveThread,
    updateThreadCwd,
    updateThreadRefDirs,
    editAndForkMessage,
    attachFiles,
    removeAttachment,
    changeModel,
    followBotModel,
    changeEffort,
    retryEffort,
  };
}
