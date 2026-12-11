import { PanelLeft } from "lucide-react";
import { useMemo, useState, type RefObject } from "react";
import { api, readableError } from "../../shared/api";
import type { BotInfo, DaemonStatus, EffortOption, EngineInfo, EngineUsageInfo, RoomInfo, ThreadInfo } from "../../shared/types";
import type { ModelScope } from "../ModelPicker";
import type { BotMood } from "../BotFace";
import { roomAvatarStack } from "../uiLayout";
import {
  ChatHeaderActions,
  CwdConfigPopover,
  DirectHeaderIdentity,
  MoreActionsPopover,
  RoomHeaderIdentity,
  RoomTopicsPopover,
  RunConfigPopover,
} from "./ChatHeaderSections";

export type HeaderMenuKind = "run" | "more" | "cwd" | "topics" | null;

export interface ChatHeaderProps {
  headerRef: RefObject<HTMLElement | null>;
  thread: ThreadInfo | undefined;
  room?: RoomInfo;
  bots?: BotInfo[];
  roomStack: ReturnType<typeof roomAvatarStack> | null;
  threadBot?: BotInfo;
  headerBotName: string;
  headerBotSubtitle: string;
  headerAvatar: string;
  activeBotId?: string;
  activeBotMood: BotMood;
  activeStatusLabel?: string;
  desktop?: DesktopInfo | null;
  daemon: DaemonStatus;
  onlineDaemonCount: number;
  activeSlots: number;
  executionLabel: string;
  sidebarOpen?: boolean;
  contextOpen: boolean;
  running: boolean;
  historyLoading: boolean;
  activeGoalCount?: number;
  headerMenu: HeaderMenuKind;
  setHeaderMenu: (updater: (current: HeaderMenuKind) => HeaderMenuKind) => void;
  runTriggerRef: RefObject<HTMLButtonElement | null>;
  moreTriggerRef: RefObject<HTMLButtonElement | null>;
  cwdTriggerRef: RefObject<HTMLButtonElement | null>;
  cwdDraft: string;
  setCwdDraft: (value: string) => void;
  cwdSaving: boolean;
  setCwdSaving: (value: boolean) => void;
  engine: EngineInfo;
  effectiveModel: string;
  modelLabel: string;
  providerLabel: string;
  modelOverridden: boolean;
  botDefaultModel: string;
  botDefaultLabel: string;
  modelUnavailableReason?: string;
  engineUsage?: EngineUsageInfo | null;
  engineUsageLoading?: boolean;
  engineUsageError?: string;
  onLoadEngineUsage?: () => void;
  effortOptions: EffortOption[];
  effortValue?: string;
  effortCurrent?: string;
  effortLoading?: boolean;
  effortNote?: string;
  effortError?: string;
  onOpenSidebar: () => void;
  onOpenMembers: (initialTab?: "群资料" | "话题" | "技能" | "权限") => void;
  onOpenGoals?: (goalId?: string) => void;
  onOpenChanges?: (filePath?: string) => void;
  onToggleContext: () => void;
  artifactCount?: number;
  previewOpen?: boolean;
  onOpenPreview?: (artifactId?: string) => void;
  onModelChange: (model: string, scope: ModelScope) => Promise<void>;
  onFollowBotModel: () => Promise<void>;
  onOpenProviders?: () => void;
  onOpenApiKeys?: () => void;
  onEffortChange: (effort: string | null) => Promise<void>;
  onEffortRetry?: () => void;
  onOpenSettings: () => void;
  onOpenGrants: () => void;
  onUpdateThreadCwd?: (threadId: string, cwd: string | null) => Promise<void>;
  onUpdateThreadRefDirs?: (threadId: string, refDirs: string[]) => Promise<void>;
  onSelectTopic?: (topicId: string) => void;
  approvalMode?: "full" | "ask";
  onChangeApprovalMode?: (mode: "full" | "ask") => Promise<void>;
  onRoomUpdated?: (room: RoomInfo, thread?: ThreadInfo) => void;
  onThreadUpdated?: (thread: ThreadInfo) => void;
  onSelectThread?: (threadId: string) => void;
}

function filterRoomTopics(
  topics: RoomInfo["topics"],
  filter: "active" | "archived",
  search: string,
) {
  const list = topics ?? [];
  const q = search.trim().toLowerCase();
  return list.filter((item) => {
    const archived = Boolean(item.archivedAt);
    if (filter === "active" && archived) return false;
    if (filter === "archived" && !archived) return false;
    return !q || item.title.toLowerCase().includes(q);
  });
}

function validateNewRefDir(currentRefDirs: string[], candidate: string): { ok: true; path: string } | { ok: false; error?: string } {
  const trimmed = candidate.trim();
  if (!trimmed) return { ok: false };
  const dirKey = (dir: string) => (/^[a-z]:|^\\/i.test(dir)
    ? dir.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
    : dir.replace(/\/+$/, ""));
  if (currentRefDirs.some((dir) => dirKey(dir) === dirKey(trimmed))) {
    return { ok: false, error: "这个参考目录已经存在。" };
  }
  if (currentRefDirs.length >= 8) {
    return { ok: false, error: "最多可添加 8 个参考目录。" };
  }
  return { ok: true, path: trimmed };
}

function resolveRoomFolderLabel(room: RoomInfo | undefined, thread: ThreadInfo | undefined): string {
  if (thread?.cwd) return thread.cwd.split(/[\\/]/).filter(Boolean).pop() || thread.cwd;
  if (room?.settings?.folderMode === "home") return "群自己的文件夹";
  const primary = room?.settings?.primaryFolder;
  return primary ? (primary.split(/[\\/]/).filter(Boolean).pop() || primary) : "默认工作区";
}

export function ChatHeader(props: ChatHeaderProps) {
  const {
    headerRef,
    thread,
    room,
    bots = [],
    roomStack,
    threadBot,
    headerBotName,
    headerBotSubtitle,
    headerAvatar,
    activeBotId,
    activeBotMood,
    activeStatusLabel,
    desktop,
    daemon,
    onlineDaemonCount,
    activeSlots,
    executionLabel,
    sidebarOpen,
    contextOpen,
    running,
    historyLoading,
    activeGoalCount = 0,
    headerMenu,
    setHeaderMenu,
    runTriggerRef,
    moreTriggerRef,
    cwdTriggerRef,
    cwdDraft,
    setCwdDraft,
    cwdSaving,
    setCwdSaving,
    engine,
    effectiveModel,
    modelLabel,
    providerLabel,
    modelOverridden,
    botDefaultModel,
    botDefaultLabel,
    modelUnavailableReason,
    engineUsage,
    engineUsageLoading,
    engineUsageError,
    onLoadEngineUsage,
    effortOptions,
    effortValue,
    effortCurrent,
    effortLoading,
    effortNote,
    effortError,
    onOpenSidebar,
    onOpenMembers,
    onOpenGoals,
    onOpenChanges,
    onToggleContext,
    artifactCount,
    previewOpen,
    onOpenPreview,
    onModelChange,
    onFollowBotModel,
    onOpenProviders,
    onOpenApiKeys,
    onEffortChange,
    onEffortRetry,
    onOpenSettings,
    onOpenGrants,
    onUpdateThreadCwd,
    onUpdateThreadRefDirs,
    onSelectTopic,
    approvalMode = "ask",
    onChangeApprovalMode,
    onRoomUpdated,
    onThreadUpdated,
    onSelectThread,
  } = props;

  const [refDirDraft, setRefDirDraft] = useState("");
  const [refDirError, setRefDirError] = useState("");
  const [topicFilter, setTopicFilter] = useState<"active" | "archived">("active");
  const [topicSearch, setTopicSearch] = useState("");
  const [topicBusy, setTopicBusy] = useState(false);
  const [topicError, setTopicError] = useState("");
  const [autoApproveBusy, setAutoApproveBusy] = useState(false);
  const [approvalModeBusy, setApprovalModeBusy] = useState(false);
  const currentRefDirs = thread?.refDirs ?? [];

  const handleToggleGlobalFullAccess = async () => {
    if (!onChangeApprovalMode || approvalModeBusy) return;
    setApprovalModeBusy(true);
    try {
      await onChangeApprovalMode(approvalMode === "full" ? "ask" : "full");
    } finally {
      setApprovalModeBusy(false);
    }
  };

  const isRoomView = Boolean(room && thread?.kind === "room");

  const filteredTopics = useMemo(
    () => filterRoomTopics(room?.topics, topicFilter, topicSearch),
    [room?.topics, topicFilter, topicSearch],
  );

  const handleAddRefDir = (candidate: string) => {
    if (!thread || !onUpdateThreadRefDirs) return;
    const check = validateNewRefDir(currentRefDirs, candidate);
    if (!check.ok) {
      if (check.error) setRefDirError(check.error);
      return;
    }
    setRefDirError("");
    setCwdSaving(true);
    void onUpdateThreadRefDirs(thread.id, [...currentRefDirs, check.path])
      .then(() => setRefDirDraft(""))
      .catch(() => setRefDirError("无法添加参考目录，请检查路径后重试。"))
      .finally(() => setCwdSaving(false));
  };

  const handleRemoveRefDir = (target: string) => {
    if (!thread || !onUpdateThreadRefDirs) return;
    setRefDirError("");
    setCwdSaving(true);
    void onUpdateThreadRefDirs(thread.id, currentRefDirs.filter((item) => item !== target))
      .catch(() => setRefDirError("无法移除参考目录，请重试。"))
      .finally(() => setCwdSaving(false));
  };

  const handleCreateTopic = async () => {
    if (!room || topicBusy || running) return;
    setTopicBusy(true);
    setTopicError("");
    try {
      const res = await api.createRoomTopic(room.id, "新话题", true);
      onRoomUpdated?.(res.room, res.thread);
      onSelectTopic?.(res.thread.id);
      setHeaderMenu(() => null);
    } catch (reason) {
      setTopicError(readableError(reason));
    } finally {
      setTopicBusy(false);
    }
  };

  const handleSwitchTopic = async (topicId: string) => {
    if (!room || topicBusy) return;
    setTopicBusy(true);
    setTopicError("");
    try {
      const res = await api.updateRoomTopic(room.id, topicId, { activate: true });
      onRoomUpdated?.(res.room, res.thread);
      onSelectTopic?.(topicId);
      setHeaderMenu(() => null);
    } catch (reason) {
      setTopicError(readableError(reason));
    } finally {
      setTopicBusy(false);
    }
  };

  const handleArchiveTopic = async (topicId: string, archived: boolean) => {
    if (!room || topicBusy) return;
    setTopicBusy(true);
    setTopicError("");
    try {
      const res = await api.updateRoomTopic(room.id, topicId, { archived });
      onRoomUpdated?.(res.room, res.thread);
      if (archived && topicId === thread?.id && res.room.threadId && res.room.threadId !== topicId) {
        onSelectTopic?.(res.room.threadId);
      }
    } catch (reason) {
      setTopicError(readableError(reason));
    } finally {
      setTopicBusy(false);
    }
  };

  const handleToggleAutoApprove = async (nextValue: boolean) => {
    if (!thread || autoApproveBusy) return;
    setAutoApproveBusy(true);
    try {
      const res = await api.updateThreadAutoApprove(thread.id, nextValue);
      onThreadUpdated?.(res.thread);
      setHeaderMenu(() => null);
    } catch {
      // ignore; error toast can surface on retry
    } finally {
      setAutoApproveBusy(false);
    }
  };

  const handleRoomWorkspace = async (cwd: string | null, mode: "home" | "custom") => {
    if (!room) return;
    const { room: updated } = await api.setRoomWorkspace(room.id, cwd, mode);
    onRoomUpdated?.(updated);
  };

  const roomFolderLabel = resolveRoomFolderLabel(room, thread);

  return (
    <header className={`chat-header ${isRoomView ? "is-room-header" : ""}`} ref={headerRef}>
      <div className="chat-header-left">
        <button
          type="button"
          className="icon-button mobile-menu-button"
          onClick={onOpenSidebar}
          aria-label="打开会话侧栏"
          aria-expanded={Boolean(sidebarOpen)}
          aria-controls="aster-sidebar"
          title="打开侧栏"
        >
          <PanelLeft size={19} />
        </button>

        {isRoomView && room ? (
          <RoomHeaderIdentity
            room={room}
            bots={bots}
            thread={thread}
            running={running}
            headerMenu={headerMenu}
            setHeaderMenu={setHeaderMenu}
            cwdTriggerRef={cwdTriggerRef}
            runTriggerRef={runTriggerRef}
            roomFolderLabel={roomFolderLabel}
            currentRefDirs={currentRefDirs}
            modelOverridden={modelOverridden}
            modelLabel={modelLabel}
            providerLabel={providerLabel}
            onOpenMembers={() => onOpenMembers("群资料")}
          />
        ) : (
          <DirectHeaderIdentity
            thread={thread}
            threadBot={threadBot}
            headerBotName={headerBotName}
            headerBotSubtitle={headerBotSubtitle}
            headerAvatar={headerAvatar}
            activeBotId={activeBotId}
            activeBotMood={activeBotMood}
            activeStatusLabel={activeStatusLabel}
            desktop={desktop}
            daemon={daemon}
            onlineDaemonCount={onlineDaemonCount}
            activeSlots={activeSlots}
            executionLabel={executionLabel}
            running={running}
            cwdSaving={cwdSaving}
            headerMenu={headerMenu}
            setHeaderMenu={setHeaderMenu}
            cwdTriggerRef={cwdTriggerRef}
            currentRefDirs={currentRefDirs}
            onUpdateThreadCwd={onUpdateThreadCwd}
            onUpdateThreadRefDirs={onUpdateThreadRefDirs}
            onRemoveRefDir={handleRemoveRefDir}
            onSelectThread={onSelectThread}
          />
        )}
      </div>

      <ChatHeaderActions
        isRoomView={isRoomView}
        thread={thread}
        approvalMode={approvalMode}
        approvalModeBusy={approvalModeBusy}
        autoApproveBusy={autoApproveBusy}
        topicBusy={topicBusy}
        running={running}
        contextOpen={contextOpen}
        activeGoalCount={activeGoalCount}
        headerMenu={headerMenu}
        setHeaderMenu={setHeaderMenu}
        runTriggerRef={runTriggerRef}
        moreTriggerRef={moreTriggerRef}
        modelLabel={modelLabel}
        providerLabel={providerLabel}
        modelOverridden={modelOverridden}
        onChangeApprovalMode={onChangeApprovalMode}
        onToggleGlobalFullAccess={handleToggleGlobalFullAccess}
        onToggleAutoApprove={handleToggleAutoApprove}
        onOpenGoals={onOpenGoals}
        onCreateTopic={handleCreateTopic}
        onOpenChanges={onOpenChanges}
        onToggleContext={onToggleContext}
        artifactCount={artifactCount}
        previewOpen={previewOpen}
        onOpenPreview={onOpenPreview}
      />

      {headerMenu === "topics" && room && (
        <RoomTopicsPopover
          room={room}
          threadId={thread?.id}
          running={running}
          topicFilter={topicFilter}
          setTopicFilter={setTopicFilter}
          topicSearch={topicSearch}
          setTopicSearch={setTopicSearch}
          filteredTopics={filteredTopics}
          topicBusy={topicBusy}
          topicError={topicError}
          onSwitchTopic={handleSwitchTopic}
          onArchiveTopic={handleArchiveTopic}
          onCreateTopic={handleCreateTopic}
          onManageAllTopics={() => { setHeaderMenu(() => null); onOpenMembers("话题"); }}
        />
      )}

      {headerMenu === "run" && (
        <RunConfigPopover
          thread={thread}
          threadBot={threadBot}
          historyLoading={historyLoading}
          running={running}
          engine={engine}
          effectiveModel={effectiveModel}
          providerLabel={providerLabel}
          executionLabel={executionLabel}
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
          onModelChange={onModelChange}
          onFollowBotModel={onFollowBotModel}
          onEffortChange={onEffortChange}
          onEffortRetry={onEffortRetry}
          onOpenProvidersPage={() => { setHeaderMenu(() => null); (onOpenProviders ?? onOpenSettings)(); }}
          onOpenApiKeysPage={() => { setHeaderMenu(() => null); onOpenApiKeys?.(); }}
        />
      )}

      {headerMenu === "more" && (
        <MoreActionsPopover
          isRoomView={isRoomView}
          thread={thread}
          room={room}
          roomStack={roomStack}
          approvalMode={approvalMode}
          approvalModeBusy={approvalModeBusy}
          autoApproveBusy={autoApproveBusy}
          topicBusy={topicBusy}
          running={running}
          contextOpen={contextOpen}
          artifactCount={artifactCount}
          activeGoalCount={activeGoalCount}
          {...(onChangeApprovalMode ? { onToggleGlobalFullAccess: handleToggleGlobalFullAccess } : {})}
          onToggleAutoApprove={handleToggleAutoApprove}
          onArchiveTopic={handleArchiveTopic}
          onCreateTopic={handleCreateTopic}
          {...(onOpenGoals ? { onOpenGoals: () => onOpenGoals() } : {})}
          onOpenRunConfig={() => setHeaderMenu(() => "run")}
          {...(thread && onUpdateThreadCwd ? { onOpenCwd: () => setHeaderMenu(() => "cwd") } : {})}
          {...(onOpenPreview ? { onOpenPreview: () => onOpenPreview() } : {})}
          onOpenChanges={onOpenChanges}
          onToggleContext={onToggleContext}
          onOpenMembers={() => onOpenMembers("群资料")}
          onOpenGrants={onOpenGrants}
          onOpenSettings={onOpenSettings}
          closeMenu={() => setHeaderMenu(() => null)}
        />
      )}

      {headerMenu === "cwd" && thread && onUpdateThreadCwd && (
        <CwdConfigPopover
          key={thread.id}
          isRoomView={isRoomView}
          room={room}
          thread={thread}
          desktop={desktop}
          cwdDraft={cwdDraft}
          setCwdDraft={setCwdDraft}
          cwdSaving={cwdSaving}
          setCwdSaving={setCwdSaving}
          refDirDraft={refDirDraft}
          setRefDirDraft={setRefDirDraft}
          refDirError={refDirError}
          setRefDirError={setRefDirError}
          currentRefDirs={currentRefDirs}
          onUpdateRoomWorkspace={handleRoomWorkspace}
          onUpdateThreadCwd={onUpdateThreadCwd}
          onUpdateThreadRefDirs={onUpdateThreadRefDirs}
          onAddRefDir={handleAddRefDir}
          onRemoveRefDir={handleRemoveRefDir}
          closeMenu={() => setHeaderMenu(() => null)}
        />
      )}
    </header>
  );
}
