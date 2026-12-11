import { ArrowUpRight, CircleAlert, Code2, ListTodo, LoaderCircle, Monitor, Plus, RefreshCw, Sparkles } from "lucide-react";
import type { ReactNode } from "react";
import { normalizeLegacyModelId, parseAcpModelId, parsePiModelId } from "../../../../../packages/protocol/src/index.ts";
import type { ApprovalDecision, ApprovalGrantScope, ApprovalInfo, BotInfo, DaemonStatus, EngineInfo, GoalInfo, ModelOption, RoomInfo, ThreadInfo, TurnInfo } from "../../shared/types";
import { ApprovalCard } from "../ApprovalCard";
import { AsterMark } from "../AsterMark";
import { BotFace } from "../BotFace";
import { catalogModelFor, isDirectModelId } from "../settingsModel";
import { displayModelLabel, formatModelCodeTag, roomAvatarStack, shortModelName } from "../uiLayout";

const EXAMPLES = [
  { title: "梳理工作重点", icon: ListTodo, prompt: "帮我梳理今天最重要的三件事，并给出清晰的执行顺序。" },
  { title: "理解项目代码", icon: Code2, prompt: "解释一下这个项目的代码结构，以及我应该从哪里开始阅读。" },
  { title: "拆解复杂任务", icon: Sparkles, prompt: "帮我拆解一个复杂任务，列出可执行步骤和需要确认的问题。" },
];

export function computeQueuedTurnSummary(queuedTurns: TurnInfo[], threadKind: ThreadInfo["kind"] | undefined, bots: BotInfo[]): string {
  if (queuedTurns.length === 0) return "";
  if (threadKind !== "room") return `待处理 ${queuedTurns.length} 条`;
  const names: string[] = [];
  for (const item of queuedTurns) {
    const botName = item.botId ? bots.find((b) => b.id === item.botId)?.name : undefined;
    const label = botName || "成员";
    if (!names.includes(label)) names.push(label);
  }
  if (names.length === 0) return "";
  const preview = names.slice(0, 3).join("、");
  return names.length > 3 ? `随后：${preview} 等 ${names.length} 位` : `随后：${preview}`;
}

function formatBotDefaultLabel(botDefaultModel: string, engine: EngineInfo): string {
  const botDefaultMeta = catalogModelFor(botDefaultModel, engine.models);
  if (!botDefaultMeta) return formatModelCodeTag(botDefaultModel) || "未指定";
  const prefix = botDefaultMeta.groupLabel;
  if (prefix && !botDefaultMeta.label.toLowerCase().startsWith(prefix.toLowerCase())) {
    return `${prefix} · ${botDefaultMeta.label}`;
  }
  return botDefaultMeta.label;
}

function resolveModelAvailability(
  effectiveModel: string,
  selectedModelMeta: EngineInfo["models"][number] | undefined,
  engine: EngineInfo,
) {
  const directModel = isDirectModelId(effectiveModel);
  const piRef = directModel ? parsePiModelId(normalizeLegacyModelId(effectiveModel)) : null;
  const apiProfile = piRef ? engine.apiProfiles?.find((entry) => entry.id === piRef.profileId) : undefined;
  const unavailableGroup = piRef ? engine.unavailableModelGroups?.find((group) => group.id === piRef.profileId) : undefined;
  const acpReference = parseAcpModelId(effectiveModel);
  const extraAcp = Boolean(acpReference && acpReference.engineId !== "opencode");
  const openCodeAcpCatalogLoaded = engine.models.some((item) => item.sourceKind === "acp" && (!item.acpEngineId || item.acpEngineId === "opencode"));
  const unreadyOpenCodeAcp = !directModel && !extraAcp && openCodeAcpCatalogLoaded && (!selectedModelMeta || selectedModelMeta.executable === false);
  const selectedAcp = engine.acpEngines?.find((entry) => entry.id === acpReference?.engineId);
  const modelUnavailable = ((directModel || extraAcp) && (!selectedModelMeta || selectedModelMeta.executable === false)) || unreadyOpenCodeAcp;
  const fallbackUnavailable = extraAcp
    ? (selectedAcp?.error || `${selectedAcp?.name || acpReference?.engineId} 的模型当前不可用，请在设置中检查执行端和适配器。`)
    : directModel
      ? (unavailableGroup?.reason
        || (!apiProfile
          ? "对应的 API 提供方配置不存在或已移除，请在「运行配置」重新选择可用模型。"
          : !apiProfile.enabled
            ? `「${apiProfile.name}」当前已停用，请在设置中启用或切换模型。`
            : "本机执行端尚未完成该模型的运行时或 API 密钥授权。"))
      : "该 OpenCode ACP 模型当前不可用；建议在「运行配置」切换为 OpenCode API 或其他可用模型。";
  return {
    directModel,
    piRef,
    apiProfile,
    extraAcp,
    selectedAcp,
    modelUnavailable,
    modelUnavailableReason: modelUnavailable ? (selectedModelMeta?.unavailableReason ?? fallbackUnavailable) : undefined,
  };
}

function resolveHeaderModelState(thread: ThreadInfo | undefined, threadBot: BotInfo | undefined, engine: EngineInfo) {
  const effectiveModel = thread?.followsBotModel === false
    ? (thread.modelOverride || thread.effectiveModel || thread.model || engine.defaultModel || "")
    : (threadBot?.model || thread?.effectiveModel || engine.defaultModel || "");
  const selectedModelMeta = catalogModelFor(effectiveModel, engine.models);
  const availability = resolveModelAvailability(effectiveModel, selectedModelMeta, engine);
  const botDefaultModel = threadBot?.model || engine.defaultModel || "";
  const apiModelLabel = availability.piRef
    ? availability.apiProfile?.models.find((item) => item.id === availability.piRef?.modelId)?.label
    : undefined;
  const fallbackDirectProvider = availability.directModel
    ? (availability.apiProfile ? `${availability.apiProfile.name} · API Key` : "API 配置（未就绪）")
    : undefined;
  return {
    effectiveModel,
    selectedModelMeta,
    directModel: availability.directModel,
    extraAcp: availability.extraAcp,
    modelUnavailable: availability.modelUnavailable,
    modelUnavailableReason: availability.modelUnavailableReason,
    modelOverridden: thread?.followsBotModel === false,
    botDefaultModel,
    botDefaultLabel: formatBotDefaultLabel(botDefaultModel, engine),
    modelLabel: selectedModelMeta?.label || apiModelLabel || shortModelName(effectiveModel) || "默认模型",
    providerLabel: selectedModelMeta?.groupLabel || selectedModelMeta?.provider || fallbackDirectProvider || availability.selectedAcp?.name || engine.displayName,
  };
}

export function computeChatHeaderMeta(params: {
  thread?: ThreadInfo;
  room?: RoomInfo;
  focusedBot?: BotInfo;
  bots: BotInfo[];
  engine: EngineInfo;
  daemon: DaemonStatus;
  goal?: GoalInfo;
}) {
  const { thread, room, focusedBot, bots, engine, daemon, goal } = params;
  const defaultBot = bots.find((bot) => bot.system) ?? bots[0];
  const threadBot = thread ? bots.find((bot) => bot.id === thread.botId) : (focusedBot ?? defaultBot);
  const modelState = resolveHeaderModelState(thread, threadBot, engine);
  const headerBotName = room ? (room.title || "未命名房间") : (threadBot?.name ?? "Zoo World");
  const headerBotSubtitle = room
    ? `${roomAvatarStack(room.members, bots, 4).total} 位成员 · 房间`
    : (threadBot?.roleDescription?.trim() || "个人机器人");
  const headerAvatar = room
    ? (roomAvatarStack(room.members, bots, 1).visible[0]?.avatar || "zoo:lion")
    : (threadBot?.avatar || "zoo:lion");
  const onlineDaemonCount = (daemon.daemons ?? []).filter((item) => item.status !== "offline").length;
  const activeSlots = goal ? goal.steps.filter((step) => step.status === "running" || step.status === "waiting_approval").length : 0;
  return {
    threadBot,
    ...modelState,
    headerBotName,
    headerBotSubtitle,
    headerAvatar,
    onlineDaemonCount,
    activeSlots,
    executionLabel: daemon.online ? `${onlineDaemonCount || 1} 台在线${activeSlots > 0 ? ` · 槽 ${activeSlots}` : ""}` : "执行端离线",
  };
}

export function ChatEmptyState({
  threadKind,
  focusedBot,
  engineModels,
  browserEnabled,
  onCreateBotThread,
  onConfigureBot,
  mentionBar,
  runControls,
  composer,
  onPrompt,
}: {
  threadKind?: string;
  focusedBot?: BotInfo;
  engineModels?: ModelOption[];
  browserEnabled?: boolean;
  onCreateBotThread?: (botId: string) => void;
  onConfigureBot?: (botId: string) => void;
  mentionBar: ReactNode;
  runControls: ReactNode;
  composer: ReactNode;
  onPrompt: (prompt: string) => void;
}) {
  const isScopedEmptyBot = !threadKind && Boolean(focusedBot);
  return (
    <div className="empty-state">
      <div className="empty-brand-mark">
        {isScopedEmptyBot && focusedBot ? (
          <span className="empty-bot-avatar"><BotFace avatar={focusedBot.avatar} seed={focusedBot.id} mood="rest" /></span>
        ) : (
          <AsterMark size={44} />
        )}
        <span>{isScopedEmptyBot && focusedBot ? `${focusedBot.name} · 专属直聊` : "多智能体协作空间"}</span>
      </div>
      <h2>{isScopedEmptyBot && focusedBot ? `和「${focusedBot.name}」开始新对话` : "今天，想和哪位伙伴一起完成？"}</h2>
      <p>
        {threadKind === "room"
          ? "@ 提及成员依次回应，或直接发消息给协调者统筹拆解。"
          : isScopedEmptyBot && focusedBot?.roleDescription
            ? focusedBot.roleDescription
            : "直接对话派活、改写当前工作区代码，或随时拉起多成员协作小队。"}
      </p>
      {isScopedEmptyBot && focusedBot && (
        <div className="empty-bot-meta-row">
          <span className="empty-bot-pill">{displayModelLabel(focusedBot.model, engineModels)}</span>
          <button
            type="button"
            className={`empty-bot-pill is-interactive ${browserEnabled ? "is-browser-on" : "is-browser-off"}`}
            onClick={() => onConfigureBot?.(focusedBot.id)}
            title="点击查看或调整该机器人的浏览器与工具权限"
          >
            <Monitor size={12} />
            <span>{browserEnabled ? "受控浏览器已开通" : "受控浏览器未开通 · 点击开启"}</span>
          </button>
          {onCreateBotThread && (
            <button type="button" className="empty-bot-start-btn" onClick={() => onCreateBotThread(focusedBot.id)}>
              <Plus size={13} /> 立即创建会话
            </button>
          )}
        </div>
      )}
      {mentionBar}
      <div className="composer-inline">{runControls}{composer}</div>
      <div className="example-grid" aria-label="试试这些任务">
        {EXAMPLES.map((example) => (
          <button
            type="button"
            className="example-card"
            key={example.title}
            onClick={() => onPrompt(example.prompt)}
            aria-label={`使用示例提示词：${example.title}`}
            title="填入输入框"
          >
            <example.icon size={17} /><span>{example.title}</span><ArrowUpRight size={14} />
          </button>
        ))}
      </div>
    </div>
  );
}

export function ChatHistoryLoadState({
  historyLoading,
  historyError,
  onRetryHistory,
}: {
  historyLoading: boolean;
  historyError: string | null;
  onRetryHistory: () => void;
}) {
  if (historyLoading) {
    return (
      <div className="history-state">
        <LoaderCircle className="spin" size={23} />
        <span>正在载入会话…</span>
      </div>
    );
  }
  if (!historyError) return null;
  return (
    <div className="history-state history-error">
      <CircleAlert size={24} />
      <strong>会话载入失败</strong>
      <span>{historyError}</span>
      <button type="button" onClick={onRetryHistory} aria-label="重新载入会话" title="重试">
        <RefreshCw size={15} /> 重新载入
      </button>
    </div>
  );
}

export function ChatScrollStatusBanners({
  queueBlockedTurn,
  queueResuming,
  interrupting,
  onResumeQueue,
  onConfirmInterrupt,
  showTurnStatus,
  turnStatus,
  turnLabel,
  activeTurn,
  activeTurnHasMessage,
  pendingApprovals,
  inlineApprovalIds,
  onApprovalDecision,
}: {
  queueBlockedTurn: TurnInfo | null;
  queueResuming: boolean;
  interrupting: boolean;
  onResumeQueue: () => void;
  onConfirmInterrupt: () => void;
  showTurnStatus: boolean;
  turnStatus?: string;
  turnLabel?: string;
  activeTurn: TurnInfo | null;
  activeTurnHasMessage: boolean;
  pendingApprovals: ApprovalInfo[];
  inlineApprovalIds: Set<string>;
  onApprovalDecision: (approvalId: string, decision: ApprovalDecision, expectedVersion: number, grantScope?: ApprovalGrantScope) => Promise<void>;
}) {
  const orphanApprovals = pendingApprovals.filter((approval) => !inlineApprovalIds.has(approval.id));
  return (
    <>
      {queueBlockedTurn && (
        <div className="queue-blocked-banner" role="alert">
          <CircleAlert size={16} />
          <div className="queue-blocked-copy">
            <strong>队列已暂停（上一轮执行结果未知）</strong>
            <span>{queueBlockedTurn.error || "系统不会自动重发可能已执行的步骤；请核查后决定继续排队或清空队列。"}</span>
          </div>
          <div className="queue-blocked-actions">
            <button type="button" className="queue-resume-button" disabled={queueResuming || interrupting} onClick={onResumeQueue}>
              {queueResuming ? "正在恢复…" : "继续排队"}
            </button>
            <button type="button" className="queue-clear-button" disabled={interrupting || queueResuming} onClick={onConfirmInterrupt}>
              {interrupting ? "正在停止…" : "停止并清空排队"}
            </button>
          </div>
        </div>
      )}

      {showTurnStatus && (
        <div className={`turn-status turn-${turnStatus}`} role="status">
          <span className="mini-pulse" />
          {turnLabel}
        </div>
      )}

      {activeTurn?.status === "failed" && !activeTurnHasMessage && (
        <div className="turn-error" role="status">
          <CircleAlert size={16} />
          <span>{activeTurn.error || "本次任务未能完成，请重试。"}</span>
        </div>
      )}

      {orphanApprovals.length > 0 && (
        <div className="approval-list">
          {orphanApprovals.map((approval) => (
            <ApprovalCard approval={approval} key={approval.id} onDecision={onApprovalDecision} />
          ))}
        </div>
      )}
    </>
  );
}
