import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Ellipsis,
  Eye,
  FileDiff,
  Folder,
  FolderOpen,
  FolderPlus,
  Gauge,
  Home,
  ListTodo,
  PanelRight,
  Plus,
  Search,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Users,
  X,
  Zap,
} from "lucide-react";
import { useEffect, useState, type RefObject } from "react";
import { api, ApiError, readableError } from "../../shared/api";
import type {
  BotInfo,
  DaemonStatus,
  EffortOption,
  EngineInfo,
  EngineUsageInfo,
  RoomInfo,
  RoomTopicInfo,
  ThreadInfo,
} from "../../shared/types";
import { BotFace, type BotMood } from "../BotFace";
import { EffortPicker } from "../EffortPicker";
import { ModelPicker, type ModelScope } from "../ModelPicker";
import { RoomAvatarCollage } from "../RoomAvatarCollage";
import { SourceBadge } from "../SourceBadge";
import { roomAvatarStack } from "../uiLayout";
import type { HeaderMenuKind } from "./ChatHeader";

export function RoomHeaderIdentity(props: {
  room: RoomInfo;
  bots: BotInfo[];
  thread: ThreadInfo | undefined;
  running: boolean;
  headerMenu: HeaderMenuKind;
  setHeaderMenu: (updater: (current: HeaderMenuKind) => HeaderMenuKind) => void;
  cwdTriggerRef: RefObject<HTMLButtonElement | null>;
  runTriggerRef: RefObject<HTMLButtonElement | null>;
  roomFolderLabel: string;
  currentRefDirs: string[];
  modelOverridden: boolean;
  modelLabel: string;
  providerLabel: string;
  onOpenMembers: () => void;
}) {
  const {
    room, bots, thread, running, headerMenu, setHeaderMenu,
    cwdTriggerRef, runTriggerRef, roomFolderLabel, currentRefDirs,
    modelOverridden, modelLabel, providerLabel, onOpenMembers,
  } = props;
  return (
    <div className="room-header-identity">
      <button
        type="button"
        className="room-header-avatar-btn"
        onClick={onOpenMembers}
        aria-label={`打开「${room.title}」群资料与设置`}
        title="查看群资料、话题、技能与权限"
      >
        <RoomAvatarCollage members={room.members} bots={bots} size="md" />
      </button>
      <div className="room-header-meta">
        <button
          type="button"
          className="room-header-title-btn"
          onClick={onOpenMembers}
          title="点击打开群设置"
        >
          <h1>{room.title}</h1>
        </button>
        <div className="room-header-subbar">
          <button
            type="button"
            className={`room-sub-trigger ${headerMenu === "topics" ? "is-open" : ""}`}
            aria-haspopup="dialog"
            aria-expanded={headerMenu === "topics"}
            onClick={() => setHeaderMenu((current) => current === "topics" ? null : "topics")}
            title="切换或管理群话题"
          >
            <span className="room-sub-text">{thread?.title || "新话题"}</span>
            <ChevronDown size={13} />
          </button>
          <span className="room-sub-dot" aria-hidden="true">·</span>
          <button
            ref={cwdTriggerRef}
            type="button"
            className={`room-sub-trigger ${headerMenu === "cwd" ? "is-open" : ""}`}
            disabled={running}
            aria-expanded={headerMenu === "cwd"}
            onClick={() => setHeaderMenu((current) => current === "cwd" ? null : "cwd")}
            title={thread?.cwd ?? (room.settings?.folderMode === "custom" ? room.settings.primaryFolder : undefined) ?? "切换群文件夹或只读参考目录"}
          >
            {room.settings?.folderMode === "home" && !thread?.cwd ? <Home size={12} /> : <Folder size={12} />}
            <span className="room-sub-text">
              {roomFolderLabel}
              {currentRefDirs.length > 0 ? ` (+${currentRefDirs.length})` : ""}
            </span>
            <ChevronDown size={13} />
          </button>
          <span className="room-sub-dot" aria-hidden="true">·</span>
          <button
            ref={runTriggerRef}
            type="button"
            className={`room-sub-trigger ${headerMenu === "run" ? "is-open" : ""}`}
            aria-haspopup="dialog"
            aria-expanded={headerMenu === "run"}
            onClick={() => setHeaderMenu((current) => current === "run" ? null : "run")}
            title={`当前模型：${modelLabel}（${providerLabel}）`}
          >
            <span className="room-sub-text">{modelOverridden ? modelLabel : "默认模型"}</span>
            <ChevronDown size={13} />
          </button>
        </div>
      </div>
    </div>
  );
}

export function DirectHeaderIdentity(props: {
  thread: ThreadInfo | undefined;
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
  running: boolean;
  cwdSaving: boolean;
  headerMenu: HeaderMenuKind;
  setHeaderMenu: (updater: (current: HeaderMenuKind) => HeaderMenuKind) => void;
  cwdTriggerRef: RefObject<HTMLButtonElement | null>;
  currentRefDirs: string[];
  onUpdateThreadCwd?: (threadId: string, cwd: string | null) => Promise<void>;
  onUpdateThreadRefDirs?: (threadId: string, refDirs: string[]) => Promise<void>;
  onRemoveRefDir: (dir: string) => void;
  onSelectThread?: (threadId: string) => void;
}) {
  const {
    thread, threadBot, headerBotName, headerBotSubtitle, headerAvatar,
    activeBotId, activeBotMood, activeStatusLabel, desktop, daemon, onlineDaemonCount,
    activeSlots, executionLabel, running, cwdSaving, headerMenu, setHeaderMenu,
    cwdTriggerRef, currentRefDirs, onUpdateThreadCwd, onUpdateThreadRefDirs, onRemoveRefDir, onSelectThread,
  } = props;
  return (
    <>
      <div
        className="chat-bot-switch is-readonly"
        role="group"
        aria-label={`当前身份：${headerBotName}`}
        title={headerBotName}
      >
        <span
          className="chat-bot-avatar"
          aria-hidden="true"
        >
          <BotFace avatar={threadBot?.avatar ?? headerAvatar} seed={threadBot?.id ?? "zoo"} mood={threadBot?.id === activeBotId ? activeBotMood : "idle"} />
        </span>
        <span className="chat-bot-copy">
          <strong title={headerBotName}>{headerBotName}</strong>
          <small title={activeStatusLabel || headerBotSubtitle}>
            {activeStatusLabel || headerBotSubtitle}
          </small>
        </span>
      </div>
      <div className="chat-heading">
        <h1 title={thread?.title ?? "Zoo World 新会话"}>{thread?.title ?? "Zoo World 新会话"}</h1>
        <div className="chat-subline">
          {thread?.kind === "lane" && thread.parentThreadId && onSelectThread && (
            <button
              type="button"
              className="lane-back-button"
              onClick={() => onSelectThread(thread.parentThreadId!)}
              title="返回发起本次复核/审查的原会话"
            >
              <ArrowLeft size={12} /> 返回原会话
            </button>
          )}
          <SourceBadge desktop={desktop} />
          <span
            className={`worker-status ${daemon.online ? "is-online" : "is-offline"}`}
            title="执行端与 Worker 调度状态"
            aria-label={`执行端 ${daemon.online ? "在线" : "离线"}，${onlineDaemonCount} 台可用，${activeSlots} 个步骤占用执行槽`}
          >
            <span className={`status-dot ${daemon.online ? "is-online" : "is-offline"}`} />
            <span className="worker-status-text">{executionLabel}</span>
          </span>
          {thread && onUpdateThreadCwd && (
            <button
              ref={cwdTriggerRef}
              type="button"
              className={`thread-cwd-button ${thread.cwd || currentRefDirs.length > 0 ? "is-custom" : ""}`}
              onClick={() => setHeaderMenu((current) => current === "cwd" ? null : "cwd")}
              disabled={running}
              aria-expanded={headerMenu === "cwd"}
              title={thread.cwd ? `本会话目录：${thread.cwd}（点击修改或添加只读参考目录）` : "默认工作区目录（点击绑定子目录或只读参考目录）"}
            >
              <Folder size={12} />
              <span>{thread.cwd || "默认工作区"}{currentRefDirs.length > 0 ? ` (+${currentRefDirs.length} 参考)` : ""}</span>
            </button>
          )}
          {currentRefDirs.length > 0 && (
            <span className="ref-dir-chips">
              {currentRefDirs.slice(0, 2).map((dir) => (
                <span key={dir} className="ref-dir-chip" title={`只读参考目录：${dir}`}>
                  <FolderPlus size={11} />
                  <span>{dir.split(/[\\/]/).filter(Boolean).pop() || dir}</span>
                  {onUpdateThreadRefDirs && !running && (
                    <button
                      type="button"
                      aria-label={`移除参考目录 ${dir}`}
                      disabled={cwdSaving}
                      onClick={() => onRemoveRefDir(dir)}
                    >
                      <X size={10} />
                    </button>
                  )}
                </span>
              ))}
            </span>
          )}
        </div>
      </div>
    </>
  );
}

export function ChatHeaderActions(props: {
  isRoomView: boolean;
  thread: ThreadInfo | undefined;
  approvalMode: "full" | "ask";
  approvalModeBusy: boolean;
  autoApproveBusy: boolean;
  topicBusy: boolean;
  running: boolean;
  contextOpen: boolean;
  activeGoalCount: number;
  headerMenu: HeaderMenuKind;
  setHeaderMenu: (updater: (current: HeaderMenuKind) => HeaderMenuKind) => void;
  runTriggerRef: RefObject<HTMLButtonElement | null>;
  moreTriggerRef: RefObject<HTMLButtonElement | null>;
  modelLabel: string;
  providerLabel: string;
  modelOverridden: boolean;
  onChangeApprovalMode?: (mode: "full" | "ask") => Promise<void>;
  onToggleGlobalFullAccess: () => Promise<void>;
  onToggleAutoApprove: (next: boolean) => Promise<void>;
  onOpenGoals?: (goalId?: string) => void;
  onCreateTopic: () => Promise<void>;
  onOpenChanges?: (filePath?: string) => void;
  onToggleContext: () => void;
  artifactCount?: number;
  previewOpen?: boolean;
  onOpenPreview?: (artifactId?: string) => void;
}) {
  const {
    isRoomView, thread, approvalMode, approvalModeBusy, autoApproveBusy,
    topicBusy, running, contextOpen, activeGoalCount, headerMenu, setHeaderMenu,
    runTriggerRef, moreTriggerRef, modelLabel, providerLabel, modelOverridden,
    onChangeApprovalMode, onToggleGlobalFullAccess, onToggleAutoApprove,
    onOpenGoals, onCreateTopic, onOpenChanges, onToggleContext,
    artifactCount = 0, previewOpen = false, onOpenPreview,
  } = props;
  return (
    <div className="chat-header-actions">
      {onChangeApprovalMode && (
        <button
          type="button"
          className={`approval-mode-pill ${approvalMode === "full" ? "is-full" : "is-ask"}`}
          disabled={approvalModeBusy}
          onClick={() => void onToggleGlobalFullAccess()}
          title={
            approvalMode === "full"
              ? "当前为完全放行（Full access）：所有工具、命令、文件与内置记忆/协作调用均自动同意，不弹权限窗。点击切换为按策略询问。"
              : "当前为按策略询问：点击立即切换为完全放行（不弹任何权限窗，即时生效）。"
          }
        >
          {approvalMode === "full" ? <Zap size={13} /> : <ShieldCheck size={13} />}
          <span>{approvalMode === "full" ? "完全放行" : "按策略询问"}</span>
        </button>
      )}
      {isRoomView && thread?.autoApprove && approvalMode !== "full" && (
        <span className="room-auto-approve-badge" title="当前话题已开启自动批准模式（禁止项与安全边界仍生效）">
          <ShieldAlert size={13} />
          <span>自动批准 · 不再询问</span>
          <button
            type="button"
            disabled={autoApproveBusy}
            aria-label="关闭自动批准模式"
            onClick={() => void onToggleAutoApprove(false)}
          >
            <X size={12} />
          </button>
        </span>
      )}
      {isRoomView ? (
        <>
          {onOpenGoals && (
            <button type="button" className="room-header-pill" onClick={() => onOpenGoals()} title="查看与管理群任务">
              <ListTodo size={15} />
              <span>任务</span>
              {activeGoalCount > 0 && <span className="room-pill-count">{activeGoalCount}</span>}
            </button>
          )}
          <button
            ref={moreTriggerRef}
            type="button"
            className={`room-header-circle-btn ${headerMenu === "more" ? "is-active" : ""}`}
            aria-label="更多群操作"
            aria-haspopup="menu"
            aria-expanded={headerMenu === "more"}
            title="自动批准、归档话题、变更与群设置"
            onClick={() => setHeaderMenu((current) => current === "more" ? null : "more")}
          >
            <Ellipsis size={17} />
          </button>
          <button
            type="button"
            className="room-header-pill room-new-topic-btn"
            disabled={topicBusy || running}
            onClick={() => void onCreateTopic()}
            title="在本群开启新话题"
          >
            <Plus size={15} />
            <span>新话题</span>
          </button>
        </>
      ) : (
        <>
          <button
            ref={runTriggerRef}
            type="button"
            className={`run-config-trigger ${headerMenu === "run" ? "is-open" : ""}`}
            aria-haspopup="dialog"
            aria-expanded={headerMenu === "run"}
            aria-label="运行配置"
            onClick={() => setHeaderMenu((current) => current === "run" ? null : "run")}
            title="运行配置：模型、推理档位、提供方与执行端"
          >
            <Gauge size={16} />
            <span className="run-config-summary" title={`${modelLabel} · ${providerLabel}`}>{modelLabel}</span>
            {modelOverridden && <span className="run-config-mode">已覆盖</span>}
            <ChevronDown size={14} className={headerMenu === "run" ? "is-rotated" : ""} />
          </button>
          {thread && onOpenChanges && (
            <button
              type="button"
              className="context-toggle changes-trigger-button"
              onClick={() => onOpenChanges()}
              aria-label="变更"
              title="查看工作区 Git Diff 与交付文件"
            >
              <FileDiff size={16} /><span>变更</span>
            </button>
          )}
          {onOpenPreview && (
            <button
              type="button"
              className={`context-toggle ${previewOpen ? "is-active" : ""}`}
              onClick={() => onOpenPreview()}
              aria-label="预览产物"
              title="在右侧预览 HTML、Markdown、CSV 表格与代码产物"
            >
              <Eye size={16} /><span>预览{artifactCount > 0 ? ` (${artifactCount})` : ""}</span>
            </button>
          )}
          <button
            type="button"
            className={`context-toggle ${contextOpen && !previewOpen ? "is-active" : ""}`}
            onClick={onToggleContext}
            aria-label="上下文"
            aria-expanded={contextOpen}
            aria-controls="context-panel"
            title="查看会话上下文"
          >
            <PanelRight size={17} /><span>上下文</span>
          </button>
          <button
            ref={moreTriggerRef}
            type="button"
            className={`icon-button header-more-button ${headerMenu === "more" ? "is-active" : ""}`}
            aria-label="更多操作"
            aria-haspopup="menu"
            aria-expanded={headerMenu === "more"}
            title="更多：授权与设置"
            onClick={() => setHeaderMenu((current) => current === "more" ? null : "more")}
          >
            <Ellipsis size={19} />
          </button>
        </>
      )}
    </div>
  );
}

export function RoomTopicsPopover(props: {
  room: RoomInfo;
  threadId?: string;
  running: boolean;
  topicFilter: "active" | "archived";
  setTopicFilter: (filter: "active" | "archived") => void;
  topicSearch: string;
  setTopicSearch: (q: string) => void;
  filteredTopics: RoomTopicInfo[];
  topicBusy: boolean;
  topicError: string;
  onSwitchTopic: (topicId: string) => Promise<void>;
  onArchiveTopic: (topicId: string, archived: boolean) => Promise<void>;
  onCreateTopic: () => Promise<void>;
  onManageAllTopics: () => void;
}) {
  const {
    room, threadId, running, topicFilter, setTopicFilter, topicSearch, setTopicSearch,
    filteredTopics, topicBusy, topicError, onSwitchTopic, onArchiveTopic, onCreateTopic, onManageAllTopics,
  } = props;
  return (
    <div className="header-popover room-topics-popover" role="dialog" aria-label="群话题列表">
      <div className="header-popover-head">
        <strong>{room.title} · 话题</strong>
        <div className="room-topic-filter-pills">
          <button type="button" className={topicFilter === "active" ? "is-active" : ""} onClick={() => setTopicFilter("active")}>进行中</button>
          <button type="button" className={topicFilter === "archived" ? "is-active" : ""} onClick={() => setTopicFilter("archived")}>已归档</button>
        </div>
      </div>
      <label className="room-topic-search">
        <Search size={13} />
        <input type="search" value={topicSearch} onChange={(event) => setTopicSearch(event.target.value)} placeholder="搜索话题…" />
      </label>
      <div className="room-topic-popover-list">
        {filteredTopics.length === 0 ? (
          <div className="room-topic-empty">没有匹配的话题</div>
        ) : filteredTopics.map((item) => {
          const isCurrent = item.id === threadId;
          return (
            <div key={item.id} className={`room-topic-row ${isCurrent ? "is-current" : ""}`}>
              <button
                type="button"
                className="room-topic-row-main"
                disabled={topicBusy || Boolean(item.archivedAt)}
                onClick={() => void onSwitchTopic(item.id)}
              >
                <strong>{item.title || "新话题"}</strong>
                <small>
                  {item.messageCount ?? 0} 条消息
                  {isCurrent ? " · 当前" : ""}
                  {item.activeTurnId ? " · 进行中" : ""}
                </small>
              </button>
              <button
                type="button"
                className="icon-button"
                disabled={topicBusy || Boolean(item.activeTurnId)}
                title={item.archivedAt ? "恢复话题" : "归档话题"}
                onClick={() => void onArchiveTopic(item.id, !item.archivedAt)}
              >
                {item.archivedAt ? <ArchiveRestore size={14} /> : <Archive size={14} />}
              </button>
            </div>
          );
        })}
      </div>
      {topicError && <p className="settings-error" role="alert">{topicError}</p>}
      <div className="room-topic-popover-footer">
        <button type="button" className="settings-inline-button" disabled={topicBusy || running} onClick={() => void onCreateTopic()}>
          <Plus size={13} /> 新建话题
        </button>
        <button type="button" className="settings-inline-button" onClick={onManageAllTopics}>管理全部话题</button>
      </div>
    </div>
  );
}

export function RunConfigPopover(props: {
  thread: ThreadInfo | undefined;
  threadBot?: BotInfo;
  historyLoading: boolean;
  running: boolean;
  engine: EngineInfo;
  effectiveModel: string;
  providerLabel: string;
  executionLabel: string;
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
  onModelChange: (model: string, scope: ModelScope) => Promise<void>;
  onFollowBotModel: () => Promise<void>;
  onEffortChange: (effort: string | null) => Promise<void>;
  onEffortRetry?: () => void;
  onOpenProvidersPage: () => void;
  onOpenApiKeysPage: () => void;
}) {
  return (
    <div className="header-popover run-config-popover" role="dialog" aria-label="运行配置">
      <div className="header-popover-head">
        <strong>运行配置</strong>
        <span>模型、推理档位与执行端</span>
      </div>
      <div className="run-config-field">
        <span className="run-config-field-label">模型</span>
        <ModelPicker
          models={props.engine.models}
          value={props.effectiveModel}
          disabled={props.historyLoading || props.running}
          onChange={props.onModelChange}
          defaultModel={props.engine.defaultModel}
          unavailableGroups={props.engine.unavailableModelGroups}
          overridden={props.modelOverridden}
          followLabel={`恢复跟随「${props.threadBot?.name ?? "机器人"}」默认（${props.botDefaultLabel}）`}
          onFollow={props.onFollowBotModel}
          botName={props.threadBot?.name ?? "机器人"}
          botModel={props.botDefaultModel}
          botModelLabel={props.botDefaultLabel}
          onOpenProviders={props.onOpenProvidersPage}
          onOpenApiKeys={props.onOpenApiKeysPage}
          unavailableReason={props.modelUnavailableReason}
          usage={props.engineUsage}
          usageLoading={props.engineUsageLoading}
          usageError={props.engineUsageError}
          onLoadUsage={props.onLoadEngineUsage}
          effortOptions={props.effortOptions}
          effortValue={props.effortValue}
          effortCurrent={props.effortCurrent}
          effortLoading={props.effortLoading}
          effortNote={props.effortNote}
          effortError={props.effortError}
          onEffortChange={props.onEffortChange}
          onEffortRetry={props.onEffortRetry}
        />
      </div>
      <div className="run-config-field">
        <span className="run-config-field-label">推理档位</span>
        <EffortPicker
          options={props.effortOptions}
          value={props.effortValue}
          current={props.effortCurrent}
          loading={props.effortLoading}
          note={props.effortNote}
          error={props.effortError}
          disabled={props.historyLoading || props.running}
          onRetry={props.onEffortRetry}
          onChange={props.onEffortChange}
        />
      </div>
      <dl className="run-config-facts">
        <div><dt>模型来源</dt><dd>{props.modelOverridden ? "本会话覆盖" : "跟随机器人默认"}</dd></div>
        <div><dt>提供方</dt><dd>{props.providerLabel}</dd></div>
        <div><dt>执行端</dt><dd>{props.executionLabel}</dd></div>
      </dl>
      <button type="button" className="settings-inline-button" onClick={props.onOpenProvidersPage}>
        <Settings size={13} /> 管理 API 提供方与模型
      </button>
    </div>
  );
}

export function MoreActionsPopover(props: {
  isRoomView: boolean;
  thread: ThreadInfo | undefined;
  room: RoomInfo | undefined;
  roomStack: ReturnType<typeof roomAvatarStack> | null;
  approvalMode?: "full" | "ask";
  approvalModeBusy?: boolean;
  autoApproveBusy: boolean;
  topicBusy: boolean;
  running: boolean;
  contextOpen: boolean;
  artifactCount?: number;
  activeGoalCount?: number;
  onToggleGlobalFullAccess?: () => Promise<void>;
  onToggleAutoApprove: (next: boolean) => Promise<void>;
  onArchiveTopic: (topicId: string, archived: boolean) => Promise<void>;
  onCreateTopic?: () => Promise<void>;
  onOpenGoals?: () => void;
  onOpenRunConfig?: () => void;
  onOpenCwd?: () => void;
  onOpenPreview?: () => void;
  onOpenChanges?: (filePath?: string) => void;
  onToggleContext: () => void;
  onOpenMembers: () => void;
  onOpenGrants: () => void;
  onOpenSettings: () => void;
  closeMenu: () => void;
}) {
  const {
    isRoomView, thread, room, roomStack, approvalMode = "ask", approvalModeBusy = false,
    autoApproveBusy, topicBusy, running, contextOpen, artifactCount = 0, activeGoalCount = 0,
    onToggleGlobalFullAccess, onToggleAutoApprove, onArchiveTopic, onCreateTopic, onOpenGoals,
    onOpenRunConfig, onOpenCwd, onOpenPreview, onOpenChanges, onToggleContext,
    onOpenMembers, onOpenGrants, onOpenSettings, closeMenu,
  } = props;
  const memberCount = roomStack?.total ?? room?.members.filter((m) => !m.removedAt).length ?? 0;
  return (
    <div className="header-popover more-popover" role="menu" aria-label="更多操作">
      <div className="mobile-only-menu-group">
        {onToggleGlobalFullAccess && (
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={approvalMode === "full"}
            disabled={approvalModeBusy}
            onClick={() => void onToggleGlobalFullAccess()}
          >
            {approvalMode === "full" ? <Zap size={15} /> : <ShieldCheck size={15} />}
            <span>{approvalMode === "full" ? "完全放行模式" : "按策略询问"}</span>
            <span className={`menu-switch-pill ${approvalMode === "full" ? "is-on" : ""}`}>
              {approvalMode === "full" ? "已开" : "关闭"}
            </span>
          </button>
        )}
        {isRoomView && onOpenRunConfig && (
          <button type="button" role="menuitem" onClick={onOpenRunConfig}>
            <Gauge size={15} /> 切换模型与推理档位
          </button>
        )}
        {isRoomView && onOpenGoals && (
          <button type="button" role="menuitem" onClick={() => { closeMenu(); onOpenGoals(); }}>
            <ListTodo size={15} /> 群任务推进{activeGoalCount > 0 ? ` (${activeGoalCount})` : ""}
          </button>
        )}
        {isRoomView && onCreateTopic && (
          <button type="button" role="menuitem" disabled={topicBusy || running} onClick={() => { closeMenu(); void onCreateTopic(); }}>
            <Plus size={15} /> 新建群话题
          </button>
        )}
        {thread && onOpenCwd && (
          <button type="button" role="menuitem" disabled={running} onClick={onOpenCwd}>
            <Folder size={15} /> 工作目录与参考目录
          </button>
        )}
        {onOpenPreview && (
          <button type="button" role="menuitem" onClick={() => { closeMenu(); onOpenPreview(); }}>
            <Eye size={15} /> 预览与受控浏览器{artifactCount > 0 ? ` (${artifactCount})` : ""}
          </button>
        )}
        {!isRoomView && thread && onOpenChanges && (
          <button type="button" role="menuitem" onClick={() => { closeMenu(); onOpenChanges(); }}>
            <FileDiff size={15} /> 工作区变更
          </button>
        )}
        {!isRoomView && (
          <button type="button" role="menuitem" onClick={() => { closeMenu(); onToggleContext(); }}>
            <PanelRight size={15} /> {contextOpen ? "隐藏上下文" : "查看上下文"}
          </button>
        )}
        <div className="more-popover-divider" />
      </div>
      {isRoomView && thread && (
        <>
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={Boolean(thread.autoApprove)}
            disabled={autoApproveBusy}
            onClick={() => void onToggleAutoApprove(!thread.autoApprove)}
          >
            <ShieldAlert size={15} />
            <span>本话题自动批准</span>
            <span className={`menu-switch-pill ${thread.autoApprove ? "is-on" : ""}`}>
              {thread.autoApprove ? "已开启" : "关闭"}
            </span>
          </button>
          <button type="button" role="menuitem" disabled={topicBusy || running} onClick={() => void onArchiveTopic(thread.id, true)}>
            <Archive size={15} /> 归档当前话题
          </button>
          {onOpenChanges && (
            <button type="button" role="menuitem" onClick={() => { closeMenu(); onOpenChanges(); }}>
              <FileDiff size={15} /> 工作区变更
            </button>
          )}
          <button type="button" role="menuitem" onClick={() => { closeMenu(); onToggleContext(); }}>
            <span>{contextOpen ? "隐藏上下文" : "查看上下文"}</span>
          </button>
          <div className="more-popover-divider" />
          <button type="button" role="menuitem" onClick={() => { closeMenu(); onOpenMembers(); }}>
            <Users size={15} /> 群资料与权限 ({memberCount})
          </button>
        </>
      )}
      <button type="button" role="menuitem" onClick={() => { closeMenu(); onOpenGrants(); }}>
        <ShieldCheck size={15} /> 授权与操作记录
      </button>
      <button type="button" role="menuitem" onClick={() => { closeMenu(); onOpenSettings(); }}>
        <Settings size={15} /> 全局设置
      </button>
    </div>
  );
}

function CwdRefDirsSection(props: {
  desktop?: DesktopInfo | null;
  cwdSaving: boolean;
  refDirDraft: string;
  setRefDirDraft: (value: string) => void;
  refDirError: string;
  setRefDirError: (value: string) => void;
  currentRefDirs: string[];
  onAddRefDir: (candidate: string) => void;
  onRemoveRefDir: (dir: string) => void;
}) {
  const { desktop, cwdSaving, refDirDraft, setRefDirDraft, refDirError, setRefDirError, currentRefDirs, onAddRefDir, onRemoveRefDir } = props;
  const atLimit = currentRefDirs.length >= 8;
  return (
    <div className="cwd-refdirs-section">
      <div className="cwd-section-head">
        <div className="cwd-section-title-row">
          <span className="cwd-field-label">只读参考目录</span>
          <span className="cwd-count-pill">{currentRefDirs.length} / 8</span>
        </div>
        <small className="cwd-section-hint">模型查阅时不授予写入权限</small>
      </div>
      {currentRefDirs.length > 0 && (
        <ul className="cwd-refdirs-list">
          {currentRefDirs.map((dir) => (
            <li key={dir}>
              <Folder size={12} className="cwd-refdir-icon" />
              <code title={dir}>{dir}</code>
              <button
                type="button"
                className="cwd-refdir-remove"
                disabled={cwdSaving}
                onClick={() => onRemoveRefDir(dir)}
                aria-label="删除参考目录"
                title="移除参考目录"
              >
                <X size={12} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="cwd-refdirs-add">
        <input
          type="text"
          value={refDirDraft}
          disabled={cwdSaving || atLimit}
          onChange={(event) => { setRefDirDraft(event.target.value); setRefDirError(""); }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && refDirDraft.trim() && !cwdSaving && !atLimit) {
              event.preventDefault();
              onAddRefDir(refDirDraft);
            }
          }}
          placeholder="添加只读参考目录路径…"
        />
        {typeof window !== "undefined" && window.asterDesktop?.pickDirectory && (
          <button
            type="button"
            className="settings-inline-button cwd-inline-btn"
            disabled={cwdSaving || atLimit}
            onClick={() => {
              void window.asterDesktop?.pickDirectory?.(desktop?.workspace).then((picked) => {
                if (!picked.canceled && picked.path) onAddRefDir(picked.path);
              }).catch(() => setRefDirError("无法打开目录选择器。"));
            }}
          >
            选择…
          </button>
        )}
        <button
          type="button"
          className="settings-inline-button is-primary cwd-inline-btn"
          disabled={cwdSaving || !refDirDraft.trim() || atLimit}
          onClick={() => onAddRefDir(refDirDraft)}
        >
          添加
        </button>
      </div>
      {refDirError && <p className="settings-error" role="alert">{refDirError}</p>}
    </div>
  );
}

export function CwdConfigPopover(props: {
  isRoomView: boolean;
  room: RoomInfo | undefined;
  thread: ThreadInfo;
  desktop?: DesktopInfo | null;
  cwdDraft: string;
  setCwdDraft: (value: string) => void;
  cwdSaving: boolean;
  setCwdSaving: (value: boolean) => void;
  refDirDraft: string;
  setRefDirDraft: (value: string) => void;
  refDirError: string;
  setRefDirError: (value: string) => void;
  currentRefDirs: string[];
  onUpdateRoomWorkspace: (cwd: string | null, mode: "home" | "custom") => Promise<void>;
  onUpdateThreadCwd: (threadId: string, cwd: string | null) => Promise<void>;
  onUpdateThreadRefDirs?: (threadId: string, refDirs: string[]) => Promise<void>;
  onAddRefDir: (candidate: string) => void;
  onRemoveRefDir: (dir: string) => void;
  closeMenu: () => void;
}) {
  const {
    isRoomView, room, thread, desktop, cwdDraft, setCwdDraft, cwdSaving, setCwdSaving,
    refDirDraft, setRefDirDraft, refDirError, setRefDirError, currentRefDirs,
    onUpdateRoomWorkspace, onUpdateThreadCwd, onUpdateThreadRefDirs, onAddRefDir, onRemoveRefDir, closeMenu,
  } = props;
  const [cwdError, setCwdError] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);
  const bridge = desktop?.mode === "local" && typeof window !== "undefined" ? window.asterDesktop : undefined;
  const groupFolder = isRoomView && room ? room : undefined;
  const pickRoomDirectory = desktop?.roomDirectoryPicker ? bridge?.pickRoomDirectory : undefined;
  const canBrowseGroupFolder = Boolean(groupFolder && (pickRoomDirectory || bridge?.pickDirectory));
  const currentFolder = thread.cwd
    ?? (groupFolder?.settings?.folderMode === "custom" ? groupFolder.settings.primaryFolder : undefined);
  const isHomeMode = Boolean(groupFolder && groupFolder.settings?.folderMode === "home" && !currentFolder);
  const displayPath = isHomeMode ? "" : (currentFolder || desktop?.workspace || "");

  useEffect(() => {
    if (!copiedPath) return;
    const timer = window.setTimeout(() => setCopiedPath(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copiedPath]);

  const copyActivePath = () => {
    if (!displayPath || !navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(displayPath).then(() => setCopiedPath(true)).catch(() => {});
  };

  const runFolderAction = async (action: () => Promise<void>) => {
    setCwdSaving(true);
    setCwdError(null);
    try {
      await action();
    } catch (error) {
      setCwdError(readableError(error, "无法应用目录，请重试。"));
    } finally {
      setCwdSaving(false);
    }
  };
  const saveDirectory = (cwd: string | null) => runFolderAction(async () => {
    if (groupFolder) await onUpdateRoomWorkspace(cwd, "custom");
    else await onUpdateThreadCwd(thread.id, cwd);
    closeMenu();
  });
  const browseGroupFolder = (roomId: string) => runFolderAction(async () => {
    const defaultPath = currentFolder || desktop?.workspace;
    const picked = pickRoomDirectory
      ? await pickRoomDirectory(roomId, defaultPath)
      : await bridge?.pickDirectory?.(defaultPath);
    if (!picked || picked.canceled || !picked.path) return;
    try {
      await onUpdateRoomWorkspace(picked.path, "custom");
    } catch (error) {
      if (!pickRoomDirectory && error instanceof ApiError && error.code === "WORKSPACE_ESCAPE") {
        throw new Error("请从系统托盘退出 Zoo World 后重新打开，再选择工作区外的文件夹。");
      }
      throw error;
    }
    closeMenu();
  });
  return (
    <div className="header-popover cwd-popover" role="dialog" aria-label="会话工作目录">
      <div className="header-popover-head cwd-popover-head">
        <div className="cwd-popover-head-copy">
          <strong>{isRoomView ? "群工作文件夹与只读参考目录" : "会话工作目录与只读参考目录"}</strong>
          <span>{isRoomView ? "此群的所有话题共用这个工作文件夹" : "目录设置只影响当前会话"}</span>
        </div>
        <button
          type="button"
          className="icon-button cwd-popover-close"
          onClick={closeMenu}
          aria-label="关闭目录设置"
          title="关闭"
        >
          <X size={14} />
        </button>
      </div>
      {groupFolder && (
        <div className="room-folder-mode-switch" role="tablist" aria-label="群工作文件夹模式">
          <button
            type="button"
            role="tab"
            aria-selected={isHomeMode}
            className={isHomeMode ? "is-active" : ""}
            disabled={cwdSaving}
            onClick={() => {
              if (isHomeMode) return;
              void runFolderAction(async () => {
                await onUpdateRoomWorkspace(null, "home");
              });
            }}
          >
            <Home size={13} />
            <span>群自己的文件夹</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={!isHomeMode}
            className={!isHomeMode ? "is-active" : ""}
            disabled={cwdSaving}
            onClick={() => {
              if (!isHomeMode) return;
              void runFolderAction(async () => {
                await onUpdateRoomWorkspace(null, "custom");
              });
            }}
          >
            <Folder size={13} />
            <span>指定工作目录</span>
          </button>
        </div>
      )}
      {(canBrowseGroupFolder || (groupFolder && isHomeMode)) ? (
        <div className="cwd-current-card">
          <div className="cwd-current-card-head">
            <span className="cwd-field-label">当前工作目录</span>
            <div className="cwd-current-card-meta">
              <span className={`cwd-mode-badge ${isHomeMode ? "is-home" : currentFolder ? "is-custom" : ""}`}>
                {isHomeMode ? "群专属隔离" : currentFolder ? "已绑定目录" : "默认工作区"}
              </span>
              {displayPath && (
                <button
                  type="button"
                  className="cwd-copy-btn"
                  onClick={copyActivePath}
                  title="复制完整路径"
                  aria-label="复制完整路径"
                >
                  {copiedPath ? <Check size={12} /> : <Copy size={12} />}
                  <span>{copiedPath ? "已复制" : "复制"}</span>
                </button>
              )}
            </div>
          </div>
          <div className={`cwd-path-box ${isHomeMode ? "is-home" : ""}`}>
            {isHomeMode ? <Home size={14} /> : currentFolder ? <FolderOpen size={14} /> : <Folder size={14} />}
            {isHomeMode ? (
              <span className="cwd-path-text">群自己的文件夹（与主工作区隔离，各群独立存放产物）</span>
            ) : (
              <code title={displayPath || "默认工作区"}>{displayPath || "默认工作区"}</code>
            )}
          </div>
          <div className="cwd-popover-actions">
            {(currentFolder || isHomeMode) && (
              <button
                type="button"
                className="settings-inline-button cwd-inline-btn"
                disabled={cwdSaving}
                onClick={() => void saveDirectory(null)}
              >
                恢复默认
              </button>
            )}
            {canBrowseGroupFolder && groupFolder && (
              <button
                type="button"
                className="settings-inline-button cwd-save-button cwd-inline-btn"
                disabled={cwdSaving}
                onClick={() => void browseGroupFolder(groupFolder.id)}
              >
                <FolderOpen size={13} />
                <span>{cwdSaving ? "处理中…" : currentFolder ? "更换文件夹…" : "选择文件夹…"}</span>
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="cwd-current-card">
          <label className="cwd-popover-field">
            <span className="cwd-field-label">
              {groupFolder ? "工作区子路径（如 apps/web，留空使用默认目录）" : "授权工作区内的子路径（如 apps/web，留空使用默认目录）"}
            </span>
            <input
              type="text"
              value={cwdDraft}
              disabled={cwdSaving}
              onChange={(event) => {
                setCwdError(null);
                setCwdDraft(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !cwdSaving) {
                  event.preventDefault();
                  void saveDirectory(cwdDraft.trim() || null);
                }
              }}
              placeholder="例如：packages/protocol"
            />
          </label>
          <div className="cwd-popover-actions">
            {bridge?.pickDirectory && !groupFolder && (
              <button
                type="button"
                className="settings-inline-button cwd-inline-btn"
                disabled={cwdSaving}
                onClick={() => void runFolderAction(async () => {
                  const picked = await bridge.pickDirectory?.(cwdDraft || desktop?.workspace);
                  if (picked && !picked.canceled && picked.path) setCwdDraft(picked.path);
                })}
              >
                浏览…
              </button>
            )}
            {(currentFolder || groupFolder?.settings?.folderMode === "home") && (
              <button
                type="button"
                className="settings-inline-button cwd-inline-btn"
                disabled={cwdSaving}
                onClick={() => void saveDirectory(null)}
              >
                恢复默认
              </button>
            )}
            <button
              type="button"
              className="settings-inline-button cwd-save-button cwd-inline-btn"
              disabled={cwdSaving}
              onClick={() => void saveDirectory(cwdDraft.trim() || null)}
            >
              {cwdSaving ? "保存中…" : "应用目录"}
            </button>
          </div>
        </div>
      )}
      {cwdError && <p className="settings-error" role="alert">{cwdError}</p>}
      {onUpdateThreadRefDirs && (
        <CwdRefDirsSection
          desktop={desktop}
          cwdSaving={cwdSaving}
          refDirDraft={refDirDraft}
          setRefDirDraft={setRefDirDraft}
          refDirError={refDirError}
          setRefDirError={setRefDirError}
          currentRefDirs={currentRefDirs}
          onAddRefDir={onAddRefDir}
          onRemoveRefDir={onRemoveRefDir}
        />
      )}
      <CwdAutoChecksSection cwd={currentFolder || (isHomeMode && groupFolder ? `.aster-rooms/${groupFolder.id}` : desktop?.workspace || "")} />
    </div>
  );
}

function CwdAutoChecksSection({ cwd }: { cwd: string }) {
  const [open, setOpen] = useState(false);
  const [commands, setCommands] = useState<[string, string, string]>(["", "", ""]);
  const [repairMode, setRepairMode] = useState<"auto" | "never">("auto");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState("");

  useEffect(() => {
    if (!open || !cwd) return;
    let cancelled = false;
    setLoading(true);
    setStatus("");
    void api.getWorkspaceChecks(cwd)
      .then((res) => {
        if (cancelled) return;
        const list = res.commands ?? [];
        setCommands([list[0] ?? "", list[1] ?? "", list[2] ?? ""]);
        setRepairMode(res.repairMode === "never" ? "never" : "auto");
      })
      .catch((err) => { if (!cancelled) setStatus(readableError(err, "加载自动检查配置失败")); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [open, cwd]);

  if (!cwd) return null;

  const save = async () => {
    setSaving(true);
    setStatus("");
    try {
      const cleaned = commands.map((c) => c.trim()).filter(Boolean).slice(0, 3);
      const res = await api.saveWorkspaceChecks({ cwd, commands: cleaned, repairMode });
      const list = res.commands ?? [];
      setCommands([list[0] ?? "", list[1] ?? "", list[2] ?? ""]);
      setStatus(`已保存 ${list.length} 条检查命令`);
    } catch (err) {
      setStatus(readableError(err, "保存失败"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <details className="cwd-checks-section" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="cwd-checks-summary">
        <ChevronRight size={13} className="cwd-checks-chevron" />
        <span>写操作后自动检查命令</span>
        <span className="cwd-count-pill">最多 3 条</span>
      </summary>
      <div className="cwd-checks-body">
        <small>当助手在当前目录修改文件后自动运行校验（如 typecheck / test）；失败时可自动修复最多 2 轮。</small>
        {[0, 1, 2].map((idx) => (
          <input
            key={idx}
            type="text"
            value={commands[idx]}
            disabled={loading || saving}
            onChange={(e) => {
              const next: [string, string, string] = [...commands];
              next[idx] = e.target.value;
              setCommands(next);
            }}
            placeholder={idx === 0 ? "例：npm run typecheck" : idx === 1 ? "例：npm test（选填）" : "选填第 3 条命令"}
          />
        ))}
        <div className="cwd-checks-foot">
          <label className="cwd-checks-repair">
            <input
              type="checkbox"
              checked={repairMode === "auto"}
              disabled={loading || saving}
              onChange={(e) => setRepairMode(e.target.checked ? "auto" : "never")}
            />
            <span>失败自动修复（最多 2 轮）</span>
          </label>
          <button type="button" className="settings-inline-button is-primary cwd-inline-btn" disabled={loading || saving} onClick={() => void save()}>
            {saving ? "保存中…" : "保存"}
          </button>
        </div>
        {status && <small className="cwd-checks-status">{status}</small>}
      </div>
    </details>
  );
}
