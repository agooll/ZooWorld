import { Archive, ArchiveRestore, ArrowLeft, Bot, ChevronDown, ChevronRight, Download, FileText, LoaderCircle, MessageSquare, Monitor, Pencil, Pin, PinOff, Plus, Search, ShieldCheck, Sparkles, Trash2, Upload, Users, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_GLOBAL_PERMISSIONS,
  isUnassignedOrLegacyAvatar,
  pickUniqueBotAnimalAvatar,
  resolveBotAvatarTone,
  serializeBotBundleMarkdown,
} from "../../../../packages/protocol/src/index.ts";
import { api, readableError } from "../shared/api";
import { confirmAction } from "../shared/confirmDialog";
import { useOverlayLayer } from "../hooks/useOverlayLayer";
import { selectRailBots } from "../hooks/usePinnedRailBots";
import type {
  ApprovalGrantInfo,
  BotInfo,
  EngineInfo,
  GlobalPermissionConfig,
  PermissionOverrides,
  RoomInfo,
  SkillItem,
  ThreadInfo,
  UserSettings,
} from "../shared/types";
import { BotAvatarPicker } from "./BotAvatarPicker";
import { BotContextMenu, type BotContextMenuAnchor } from "./BotContextMenu";
import { BotFace } from "./BotFace";
import { BotRolePicker, roles as botRolePresets, type BotRolePreset } from "./BotRolePicker";
import { BundleImportModal } from "./BundleImportModal";
import { PermissionsMatrix } from "./PermissionsMatrix";
import { SkillsEditorSection } from "./SkillsEditorSection";
import { botBrowserEnabled, botProtected, displayModelLabel, formatModelCodeTag, pickAvailableBotName, shortModelName } from "./uiLayout";

const BOT_TABS = ["资料", "话题", "技能", "权限"] as const;
type BotDrawerTab = (typeof BOT_TABS)[number];

interface BotDraft {
  name: string;
  avatar: string;
  roleDescription: string;
  instructions: string;
  model: string;
}

/**
 * P5 机器人管理：创建、编辑与删除 Bot。
 * 这里的 SOUL 只是配置；真正的执行权限仍由 Worker 与 daemon 控制。
 */
export function BotPanel({
  bots,
  rooms = [],
  engine,
  initialBotId,
  globalPermissions,
  threads = [],
  pinnedBotIds = null,
  onToggleRailPin,
  onSelectThread,
  onCreateAndChat,
  onOpenAudit,
  onOpenSetupWizard,
  onRoomCreated,
  onChange,
  onDelete,
  onDeleteBot,
  onSettingsUpdated,
  onClose,
}: {
  bots: BotInfo[];
  rooms?: RoomInfo[];
  engine: EngineInfo;
  initialBotId?: string | null;
  globalPermissions?: GlobalPermissionConfig;
  threads?: ThreadInfo[];
  pinnedBotIds?: string[] | null;
  onToggleRailPin?: (botId: string) => void;
  onSelectThread?: (threadId: string) => void;
  onCreateAndChat?: (botId: string) => void;
  onOpenAudit?: () => void;
  onOpenSetupWizard?: (opts?: { botId?: string | null; seed?: string; name?: string }) => void;
  onRoomCreated?: (room: RoomInfo, thread?: ThreadInfo) => void;
  onChange: (bot: BotInfo) => void;
  onDelete: (botId: string) => void;
  onDeleteBot?: (bot: BotInfo) => Promise<boolean>;
  onSettingsUpdated?: (settings: UserSettings, engine: EngineInfo) => void;
  onClose: () => void;
}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [botTab, setBotTab] = useState<BotDrawerTab>("资料");
  const [botGrants, setBotGrants] = useState<ApprovalGrantInfo[]>([]);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [bundleImportOpen, setBundleImportOpen] = useState(false);
  const [bundleImportSeed, setBundleImportSeed] = useState("");
  const [choosingRole, setChoosingRole] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [filterMode, setFilterMode] = useState<"all" | "pinned" | "room" | "unready" | "archived">("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedPresetName, setSelectedPresetName] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<BotContextMenuAnchor | null>(null);
  const [draft, setDraft] = useState<BotDraft>(() => ({
    name: "",
    avatar: pickUniqueBotAnimalAvatar(bots.map((item) => item.avatar)),
    roleDescription: "",
    instructions: "",
    model: engine.defaultModel,
  }));

  const workspaceRef = useRef<HTMLElement>(null);
  const drawerRef = useRef<HTMLElement>(null);
  const roleSearchRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const modelSelectRef = useRef<HTMLSelectElement>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const editingBot = editing ? bots.find((bot) => bot.id === editing) : undefined;
  const deleteProtected = botProtected(editingBot);
  const hasCatalog = engine.models.length > 0;
  const activeBots = bots.filter((bot) => !bot.archivedAt);
  const archivedBots = bots.filter((bot) => Boolean(bot.archivedAt));
  const railPinnedSet = useMemo(
    () => selectRailBots({ bots, threads, activeThreadId: null, pinnedIds: pinnedBotIds }).pinnedSet,
    [bots, threads, pinnedBotIds],
  );
  const roomCountByBot = useMemo(() => {
    const counts = new Map<string, number>();
    for (const room of rooms) {
      for (const member of room.members) {
        if (!member.removedAt) counts.set(member.botId, (counts.get(member.botId) ?? 0) + 1);
      }
    }
    return counts;
  }, [rooms]);
  const isBotModelUnready = (bot: BotInfo) => {
    const meta = engine.models.find((model) => model.id === bot.model);
    return (hasCatalog && !meta) || meta?.executable === false;
  };
  const pinnedActiveCount = activeBots.filter((bot) => railPinnedSet.has(bot.id)).length;
  const roomActiveCount = activeBots.filter((bot) => (roomCountByBot.get(bot.id) ?? 0) > 0).length;
  const unreadyActiveCount = activeBots.filter(isBotModelUnready).length;
  const effectiveFilter = filterMode === "archived" && archivedBots.length === 0 ? "all" : filterMode;
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const visibleBots = (effectiveFilter === "archived" ? archivedBots : activeBots).filter((bot) => {
    if (effectiveFilter === "pinned" && !railPinnedSet.has(bot.id)) return false;
    if (effectiveFilter === "room" && (roomCountByBot.get(bot.id) ?? 0) === 0) return false;
    if (effectiveFilter === "unready" && !isBotModelUnready(bot)) return false;
    if (!normalizedQuery) return true;
    const haystack = `${bot.name} ${bot.roleDescription ?? ""} ${bot.model ?? ""} ${displayModelLabel(bot.model, engine.models)}`.toLowerCase();
    return haystack.includes(normalizedQuery);
  });
  const botsWithoutBrowser = activeBots.filter((bot) => !botBrowserEnabled(bot, globalPermissions));
  const draftModelMeta = draft.model ? engine.models.find((model) => model.id === draft.model) : undefined;
  const draftModelInCatalog = Boolean(draftModelMeta);
  const missingStoredModel = hasCatalog && !draftModelInCatalog;
  const unreadyDraftModel = Boolean(draftModelMeta && draftModelMeta.executable === false);

  const pickDefaultReadyModel = () => {
    const ready = engine.models.filter((model) => model.executable !== false);
    if (ready.some((model) => model.id === engine.defaultModel)) return engine.defaultModel;
    if (ready.length > 0) return ready[0]!.id;
    if (engine.models.length === 0 || engine.models.some((model) => model.id === engine.defaultModel)) {
      return engine.defaultModel;
    }
    return engine.models[0]?.id ?? engine.defaultModel;
  };

  const resetDraft = () => {
    setEditing(null);
    setSelectedPresetName(null);
    setDraft({
      name: "",
      avatar: pickUniqueBotAnimalAvatar(bots.map((item) => item.avatar)),
      roleDescription: "",
      instructions: "",
      model: pickDefaultReadyModel(),
    });
  };

  const closePanelSafely = () => {
    if (busy) return;
    onClose();
  };

  const closeDrawer = () => {
    if (busy) return;
    setDrawerOpen(false);
    resetDraft();
    setError("");
  };

  useOverlayLayer({
    active: true,
    priority: 30,
    containerRef: workspaceRef,
    trapFocus: true,
    restoreFocus: true,
    fallbackRestoreSelectors: [".bot-rail-tool", "#aster-sidebar .sidebar-tool[aria-label=\"机器人\"]", ".mobile-menu-button"],
    onEscape: closePanelSafely,
  });

  useOverlayLayer({
    active: drawerOpen,
    priority: 40,
    containerRef: drawerRef,
    initialFocusRef: choosingRole ? roleSearchRef : nameRef,
    trapFocus: true,
    restoreFocus: true,
    onEscape: closeDrawer,
  });

  useEffect(() => {
    if (drawerOpen) (choosingRole ? roleSearchRef : nameRef).current?.focus();
  }, [drawerOpen, choosingRole]);

  useEffect(() => {
    if (!initialBotId) return;
    const target = bots.find((b) => b.id === initialBotId);
    if (!target) return;
    startEdit(target);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialBotId]);

  useEffect(() => {
    if (!editing || !drawerOpen) {
      setBotGrants([]);
      return;
    }
    let cancelled = false;
    void api.approvalGrants(editing)
      .then((res) => { if (!cancelled) setBotGrants(res.grants ?? []); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [editing, drawerOpen, botTab]);

  const patchBotExtra = async (patch: { permissionOverrides?: PermissionOverrides; skills?: SkillItem[] }) => {
    if (!editing || busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await api.updateBot(editing, patch);
      if (mountedRef.current) onChange(res.bot);
    } catch (reason) {
      if (mountedRef.current) setError(readableError(reason));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const revokeBotGrant = async (grantId: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await api.revokeApprovalGrant(grantId);
      setBotGrants((cur) => cur.filter((g) => g.id !== grantId));
    } catch (reason) {
      setError(readableError(reason));
    } finally {
      setBusy(false);
    }
  };

  const startCreate = () => {
    if (busy) return;
    resetDraft();
    setError("");
    setChoosingRole(false);
    setAdvancedOpen(false);
    setDrawerOpen(true);
  };

  const startEdit = (bot: BotInfo) => {
    if (busy) return;
    setChoosingRole(false);
    setAdvancedOpen(true);
    setSelectedPresetName(null);
    setEditing(bot.id);
    setBotTab("资料");
    setDraft({
      name: bot.name,
      avatar: bot.avatar && !isUnassignedOrLegacyAvatar(bot.avatar)
        ? bot.avatar
        : `role:${resolveBotAvatarTone(bot.avatar, bot.id)}`,
      roleDescription: bot.roleDescription ?? "",
      instructions: bot.instructions,
      model: bot.model,
    });
    setError("");
    setDrawerOpen(true);
  };

  const selectRole = (role?: BotRolePreset) => {
    if (role) {
      setSelectedPresetName(role.botName);
      setDraft((current) => ({
        ...current,
        name: pickAvailableBotName(role.botName, bots),
        avatar: pickUniqueBotAnimalAvatar(bots.map((item) => item.avatar), role.avatar),
        roleDescription: `${role.name} · ${role.description}`,
        instructions: role.instructions,
      }));
    } else {
      setSelectedPresetName(null);
      resetDraft();
    }
    setChoosingRole(false);
  };

  const submit = async (startChat = false) => {
    if (busy) return;
    const trimmedName = draft.name.trim();
    if (!trimmedName) {
      setError("请先填写机器人叫什么");
      nameRef.current?.focus();
      return;
    }
    if (engine.models.length > 0 && (!draft.model || !engine.models.some((model) => model.id === draft.model))) {
      setError("原模型不可用，请先从可用列表中重新选择模型");
      setAdvancedOpen(true);
      modelSelectRef.current?.focus();
      return;
    }
    setBusy(true);
    setError("");
    try {
      const roleDesc = draft.roleDescription.trim();
      const instructions = draft.instructions.trim()
        || (!editing && roleDesc ? `你是${trimmedName}。主要负责：${roleDesc}。` : "");
      const body = {
        name: trimmedName,
        avatar: draft.avatar.trim(),
        roleDescription: roleDesc,
        instructions,
        ...(draft.model ? { model: draft.model } : {}),
      };
      const result = editing
        ? await api.updateBot(editing, body)
        : await api.createBot(body);
      if (!mountedRef.current) return;
      onChange(result.bot);
      setDrawerOpen(false);
      resetDraft();
      setError("");
      if (!editing && startChat && onCreateAndChat) {
        onCreateAndChat(result.bot.id);
      }
    } catch (reason) {
      if (!mountedRef.current) return;
      setError(readableError(reason));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const toggleArchive = async (bot: BotInfo) => {
    if (botProtected(bot) || busy) return;
    setBusy(true);
    setError("");
    try {
      const res = bot.archivedAt ? await api.restoreBot(bot.id) : await api.archiveBot(bot.id);
      if (mountedRef.current) onChange(res.bot);
    } catch (reason) {
      if (mountedRef.current) setError(readableError(reason));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const remove = async (bot: BotInfo) => {
    if (botProtected(bot) || busy) return;
    if (onDeleteBot) {
      setBusy(true);
      setError("");
      try {
        const deleted = await onDeleteBot(bot);
        if (deleted && mountedRef.current && editing === bot.id) {
          setDrawerOpen(false);
          resetDraft();
          setError("");
        }
      } finally {
        if (mountedRef.current) setBusy(false);
      }
      return;
    }
    const ok = await confirmAction({
      title: "删除机器人",
      message: `确定删除机器人「${bot.name}」？`,
      detail: "该机器人的模型配置、专属技能与权限覆盖将被移除，无法撤销。",
      confirmLabel: "删除机器人",
      tone: "danger",
    });
    if (!ok) return;
    setBusy(true);
    setError("");
    try {
      await api.deleteBot(bot.id);
      if (!mountedRef.current) return;
      onDelete(bot.id);
      if (editing === bot.id) {
        setDrawerOpen(false);
        resetDraft();
        setError("");
      }
    } catch (reason) {
      if (!mountedRef.current) return;
      setError(readableError(reason));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const exportBotBundle = async (targetBot: BotInfo) => {
    let requiredMcps: string[] = [];
    try {
      const eco = await api.ecosystem();
      requiredMcps = (eco.imported?.mcpServers ?? []).map((s) => s.name);
    } catch {
      requiredMcps = [];
    }
    const markdown = serializeBotBundleMarkdown({ bot: targetBot, requiredMcps });
    const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${targetBot.name.replace(/[\\/:*?"<>|]/g, "_")}.asterisk.md`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const enableAllBrowsers = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const baseGlobal = globalPermissions ?? DEFAULT_GLOBAL_PERMISSIONS;
      if (baseGlobal.computer === "never") {
        const res = await api.updateGlobalPermissions({ ...baseGlobal, computer: "ask" });
        if (!mountedRef.current) return;
        onSettingsUpdated?.(res.settings, res.engine);
      }
      const targets = bots.filter((item) => item.permissionOverrides?.computer === "never");
      for (const target of targets) {
        const res = await api.updateBot(target.id, { permissionOverrides: { computer: null } });
        if (!mountedRef.current) return;
        onChange(res.bot);
      }
    } catch (reason) {
      if (!mountedRef.current) return;
      setError(readableError(reason));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  return (
    <div
      className="bot-overlay"
      onPointerDown={(event) => { if (!busy && !drawerOpen && !bundleImportOpen && event.target === event.currentTarget) onClose(); }}
    >
      <section
        ref={workspaceRef}
        className="bot-workspace"
        role="dialog"
        aria-modal="true"
        aria-label="机器人管理"
        aria-busy={busy}
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          const file = event.dataTransfer?.files?.[0];
          if (file && /\.(md|markdown|txt)$/i.test(file.name)) {
            void file.text().then((txt) => {
              setBundleImportSeed(txt);
              setBundleImportOpen(true);
            });
          }
        }}
      >
        <header className="bot-workspace-header">
          <div>
            <h2><Bot size={19} /> 机器人</h2>
            <p>管理机器人的职责、指令和默认模型，也可拖入 .md 配置包直接导入。</p>
          </div>
          <div className="bot-header-actions">
            {botsWithoutBrowser.length > 0 ? (
              <button
                type="button"
                className="bot-secondary-button"
                onClick={() => void enableAllBrowsers()}
                disabled={busy}
                title={`当前有 ${botsWithoutBrowser.length} 个机器人未开通受控浏览器，点击一键全员开通`}
              >
                <Monitor size={14} /> 全员开通浏览器 ({botsWithoutBrowser.length})
              </button>
            ) : bots.length > 0 && (
              <span className="bot-browser-all-pill" title="已为全部机器人开通受控浏览器">
                <Monitor size={13} /> 全员浏览器已通
              </span>
            )}
            <button type="button" className="bot-secondary-button" onClick={() => { setBundleImportSeed(""); setBundleImportOpen(true); }} disabled={busy} title="导入单机器人或团队 .md 配置包">
              <Upload size={14} /> 导入 .md
            </button>
            {onOpenSetupWizard && (
              <button type="button" className="bot-secondary-button" onClick={() => onOpenSetupWizard({ botId: null })} disabled={busy} title="引导式创建/完善机器人人设与边界">
                /setup 人设向导
              </button>
            )}
            <button type="button" className="bot-create-button" onClick={startCreate} disabled={busy}>
              <Plus size={16} /> 新建机器人
            </button>
            <button
              type="button"
              className="icon-button"
              onClick={closePanelSafely}
              disabled={busy}
              aria-label="关闭机器人面板"
              title={busy ? "正在处理，请稍候" : "关闭"}
            >
              <X size={19} />
            </button>
          </div>
        </header>

        {error && !drawerOpen && <div className="bot-error" role="alert">{error}</div>}

        <div className="bot-panel-toolbar" role="search" aria-label="筛选机器人">
          <label className="bot-panel-search">
            <Search size={14} />
            <input
              type="search"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder="搜索伙伴名字、职责或模型…"
              aria-label="搜索机器人"
            />
            {searchQuery && (
              <button type="button" aria-label="清除搜索" onClick={() => setSearchQuery("")}>
                <X size={13} />
              </button>
            )}
          </label>
          <div className="bot-panel-filters" role="group" aria-label="按状态筛选机器人">
            <button
              type="button"
              className={`bot-filter-chip ${effectiveFilter === "all" ? "is-active" : ""}`}
              aria-pressed={effectiveFilter === "all"}
              onClick={() => setFilterMode("all")}
            >
              全部 ({activeBots.length})
            </button>
            {onToggleRailPin && (
              <button
                type="button"
                className={`bot-filter-chip ${effectiveFilter === "pinned" ? "is-active" : ""}`}
                aria-pressed={effectiveFilter === "pinned"}
                onClick={() => setFilterMode("pinned")}
              >
                <Pin size={11} /> 侧栏固定 ({pinnedActiveCount})
              </button>
            )}
            {roomActiveCount > 0 && (
              <button
                type="button"
                className={`bot-filter-chip ${effectiveFilter === "room" ? "is-active" : ""}`}
                aria-pressed={effectiveFilter === "room"}
                onClick={() => setFilterMode("room")}
              >
                <Users size={11} /> 群聊成员 ({roomActiveCount})
              </button>
            )}
            {unreadyActiveCount > 0 && (
              <button
                type="button"
                className={`bot-filter-chip ${effectiveFilter === "unready" ? "is-active" : ""}`}
                aria-pressed={effectiveFilter === "unready"}
                onClick={() => setFilterMode("unready")}
              >
                未就绪 ({unreadyActiveCount})
              </button>
            )}
            {archivedBots.length > 0 && (
              <button
                type="button"
                className={`bot-filter-chip ${effectiveFilter === "archived" ? "is-active" : ""}`}
                aria-pressed={effectiveFilter === "archived"}
                onClick={() => setFilterMode("archived")}
              >
                <Archive size={11} /> 已归档 ({archivedBots.length})
              </button>
            )}
          </div>
        </div>

        <div className="bot-gallery" aria-label="机器人列表">
          {visibleBots.map((bot) => {
            const botModelMeta = engine.models.find((model) => model.id === bot.model);
            const botModelMissing = hasCatalog && !botModelMeta;
            const botModelUnready = botModelMissing || botModelMeta?.executable === false;
            const browserOn = botBrowserEnabled(bot, globalPermissions);
            const isPinnedOnRail = !bot.archivedAt && railPinnedSet.has(bot.id);
            const roomCount = roomCountByBot.get(bot.id) ?? 0;
            return (
              <article
                key={bot.id}
                className="bot-tile"
                title={`${bot.name}${bot.roleDescription ? ` · ${bot.roleDescription}` : ""}`}
                onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  setContextMenu({ bot, x: event.clientX, y: event.clientY });
                }}
              >
                <div className="bot-tile-top">
                  <span className="bot-tile-avatar" aria-hidden="true"><BotFace avatar={bot.avatar} seed={bot.id} /></span>
                  <div className="bot-tile-copy">
                    <div className="bot-tile-name">
                      {bot.name}
                      {bot.system && <span className="bot-badge"><ShieldCheck size={11} /> 默认</span>}
                    </div>
                    <p className="bot-tile-role">{bot.roleDescription || "未填写职责"}</p>
                  </div>
                </div>
                <div className="bot-tile-footer">
                  <div className="bot-tile-model">
                    <span className="bot-model-chip" title={displayModelLabel(bot.model, engine.models)}>{shortModelName(bot.model)}</span>
                    <span
                      className={`bot-browser-chip ${browserOn ? "is-on" : "is-off"}`}
                      title={browserOn ? "受控浏览器（browser_control）已开通" : "受控浏览器未开通，可点击右上角全员开通或进入权限标签调整"}
                    >
                      <Monitor size={10} /> {browserOn ? "浏览器已开" : "浏览器关闭"}
                    </span>
                    {roomCount > 0 && (
                      <span className="bot-room-chip" title={`已加入 ${roomCount} 个群聊房间`}>
                        <Users size={10} /> 群聊 {roomCount}
                      </span>
                    )}
                    {botModelUnready && (
                      <span
                        className="model-tag model-tag-unready"
                        title={botModelMeta?.unavailableReason || "该模型当前不在可用目录或尚未完成本机授权"}
                      >
                        {botModelMissing ? "已失效" : "未就绪"}
                      </span>
                    )}
                  </div>
                  <div className="bot-tile-actions">
                    {onToggleRailPin && !bot.archivedAt && (
                      <button
                        type="button"
                        className={`icon-button bot-pin-btn ${isPinnedOnRail ? "is-pinned" : ""}`}
                        onClick={() => onToggleRailPin(bot.id)}
                        disabled={Boolean(bot.system) || busy}
                        aria-pressed={isPinnedOnRail}
                        aria-label={bot.system ? `${bot.name} 始终固定在左侧栏` : isPinnedOnRail ? `将 ${bot.name} 从左侧栏移出` : `将 ${bot.name} 固定到左侧栏`}
                        title={bot.system ? "默认主控始终固定在左侧栏" : isPinnedOnRail ? "已固定在左侧栏，点击移出（不影响群聊与搜索）" : "固定到左侧栏快捷区"}
                      >
                        {isPinnedOnRail ? <Pin size={14} /> : <PinOff size={14} />}
                      </button>
                    )}
                    <button
                      type="button"
                      className="icon-button"
                      onClick={() => void exportBotBundle(bot)}
                      disabled={busy}
                      aria-label={`导出 ${bot.name} .md 配置包`}
                      title="导出 .md 配置包"
                    >
                      <FileText size={15} />
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      onClick={() => startEdit(bot)}
                      disabled={busy}
                      aria-label={`编辑机器人 ${bot.name}`}
                      title="编辑"
                    >
                      <Pencil size={15} />
                    </button>
                    {!botProtected(bot) && (
                      <button
                        type="button"
                        className="icon-button"
                        onClick={() => void toggleArchive(bot)}
                        disabled={busy}
                        aria-label={bot.archivedAt ? `恢复机器人 ${bot.name}` : `归档机器人 ${bot.name}`}
                        title={bot.archivedAt ? "恢复到活跃列表" : "软归档（保留历史对话与记忆，随时可恢复）"}
                      >
                        {bot.archivedAt ? <ArchiveRestore size={15} /> : <Archive size={15} />}
                      </button>
                    )}
                    <button
                      type="button"
                      className="icon-button"
                      onClick={() => void remove(bot)}
                      disabled={botProtected(bot) || busy}
                      aria-label={`删除机器人 ${bot.name}`}
                      title={botProtected(bot) ? "默认机器人不可删除" : "删除"}
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
          {visibleBots.length === 0 && (searchQuery || effectiveFilter !== "all") ? (
            <div className="bot-gallery-empty">
              <p>当前筛选条件下没有匹配的伙伴。</p>
              <button
                type="button"
                className="bot-secondary-button"
                onClick={() => {
                  setSearchQuery("");
                  setFilterMode("all");
                }}
              >
                清除筛选
              </button>
            </div>
          ) : (
            <button type="button" className="bot-tile bot-tile-add" onClick={startCreate} disabled={busy}>
              <Plus size={20} />
              <span>新建机器人</span>
            </button>
          )}
        </div>
      </section>

      {drawerOpen && (
        <div
          className="bot-drawer-backdrop"
          onPointerDown={(event) => { if (!busy && event.target === event.currentTarget) closeDrawer(); }}
        >
          <aside
            ref={drawerRef}
            className={choosingRole ? "bot-drawer bot-role-dialog" : "bot-drawer bot-profile-dialog"}
            role="dialog"
            aria-modal="true"
            aria-label={editingBot ? `编辑机器人 ${editingBot.name}` : choosingRole ? "选择机器人角色" : "新建机器人"}
            aria-busy={busy}
          >
            <header className="bot-drawer-header">
              <div>
                <h3>{editingBot ? "编辑机器人" : choosingRole ? "选择角色模板" : "新建机器人"}</h3>
                <p>
                  {editingBot
                    ? (deleteProtected
                        ? "默认系统机器人不可删除，可手动修改显示名称与配置；修改不影响原有历史归属。"
                        : "修改会立即影响之后的新任务。")
                    : choosingRole
                      ? "挑选一个起始角色，再微调名字与职责即可开始对话。"
                      : "起个名字、写一句主要职责即可创建，系统已为你选好就绪模型。"}
                </p>
              </div>
              <button
                type="button"
                className="icon-button"
                onClick={closeDrawer}
                disabled={busy}
                aria-label="关闭编辑抽屉"
                title={busy ? "正在保存，请稍候" : "关闭"}
              >
                <X size={18} />
              </button>
            </header>

            {choosingRole ? <BotRolePicker searchRef={roleSearchRef} onSelect={selectRole} /> : <>
            {editingBot && (
              <nav className="bot-drawer-tabs" aria-label="机器人设置分区">
                {BOT_TABS.map((t) => (
                  <button
                    type="button"
                    key={t}
                    className={botTab === t ? "is-active" : ""}
                    onClick={() => { setBotTab(t); setError(""); }}
                  >
                    {t}
                  </button>
                ))}
              </nav>
            )}

            {editingBot && botTab === "话题" ? (
              <div className="bot-drawer-body">
                {error && <div className="bot-error" role="alert">{error}</div>}
                <div className="room-topic-bucket-list">
                  {threads.filter((th) => th.kind === "direct" && th.botId === editingBot.id && !th.roomId).length === 0 ? (
                    <div className="room-topic-empty">还没有与「{editingBot.name}」的单聊会话</div>
                  ) : (
                    threads
                      .filter((th) => th.kind === "direct" && th.botId === editingBot.id && !th.roomId)
                      .map((th) => (
                        <button
                          type="button"
                          key={th.id}
                          className="room-topic-card"
                          onClick={() => onSelectThread?.(th.id)}
                        >
                          <div className="room-topic-card-main">
                            <div className="room-topic-card-head">
                              <MessageSquare size={13} />
                              <strong>{th.title || "新对话"}</strong>
                              {th.archivedAt && <span className="room-ro-tag">已归档</span>}
                            </div>
                            <small>{new Date(th.updatedAt).toLocaleString("zh-CN")}</small>
                          </div>
                        </button>
                      ))
                  )}
                </div>
              </div>
            ) : editingBot && botTab === "技能" ? (
              <div className="bot-drawer-body">
                {error && <div className="bot-error" role="alert">{error}</div>}
                <SkillsEditorSection
                  title={`${editingBot.name} 的单聊与默认技能`}
                  botSkills={editingBot.skills}
                  busy={busy}
                  onSave={(skills) => patchBotExtra({ skills })}
                />
              </div>
            ) : editingBot && botTab === "权限" ? (
              <div className="bot-drawer-body">
                {error && <div className="bot-error" role="alert">{error}</div>}
                <PermissionsMatrix
                  scope="bot"
                  globalPermissions={globalPermissions}
                  overrides={editingBot.permissionOverrides}
                  grants={botGrants}
                  busy={busy}
                  onChangeOverride={(patch) => patchBotExtra({ permissionOverrides: patch })}
                  onRevokeGrant={revokeBotGrant}
                  onOpenAudit={onOpenAudit}
                />
              </div>
            ) : (
            <div className="bot-drawer-body">
              {!editingBot && (
                <section className="bot-form-section">
                  <h4>常用模版</h4>
                  <div className="bot-quick-templates" role="group" aria-label="快速角色模板">
                    {botRolePresets.slice(0, 8).map((role) => (
                      <button
                        key={`${role.botName}-${role.name}`}
                        type="button"
                        className={`bot-quick-chip ${selectedPresetName === role.botName ? "is-active" : ""}`}
                        onClick={() => selectRole(role)}
                        disabled={busy}
                        title={role.description}
                      >
                        <BotFace avatar={role.avatar} mood="rest" />
                        <span>{role.botName} · {role.name}</span>
                      </button>
                    ))}
                    <button
                      type="button"
                      className={`bot-quick-chip ${selectedPresetName === null ? "is-active" : ""}`}
                      onClick={() => selectRole()}
                      disabled={busy}
                    >
                      空白自定义
                    </button>
                    <button
                      type="button"
                      className="bot-quick-chip is-more"
                      onClick={() => setChoosingRole(true)}
                      disabled={busy}
                    >
                      全部模板…
                    </button>
                  </div>
                </section>
              )}

              <section className="bot-form-section">
                <h4>{editingBot ? "基本信息" : "快速设定"}</h4>
                <BotAvatarPicker
                  value={draft.avatar}
                  existingBots={bots}
                  editingBotId={editing}
                  busy={busy}
                  onChange={(nextAvatar) => setDraft((current) => ({ ...current, avatar: nextAvatar }))}
                />
                <label>
                  {editingBot ? "名称" : "叫什么 *"}
                  <input
                    ref={nameRef}
                    value={draft.name}
                    maxLength={40}
                    placeholder={editingBot ? "例如：架构师-Argon" : "例如：代码评审员、周报助手"}
                    disabled={busy}
                    onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))}
                    aria-label="机器人名称"
                  />
                </label>
                {editingBot && (
                  <p className="bot-field-hint">支持 1–40 位中英文、数字、下划线或连字符，不能包含空格或 @，且不能与其他机器人重名。</p>
                )}
                <label>
                  {editingBot ? "专长职责" : "主要负责什么"}
                  <input
                    value={draft.roleDescription}
                    maxLength={200}
                    placeholder={editingBot ? "例如：负责架构评审与风险边界" : "例如：帮我看 PR、梳理风险边界与测试遗漏"}
                    disabled={busy}
                    onChange={(event) => setDraft((current) => ({ ...current, roleDescription: event.target.value }))}
                    aria-label="机器人专长职责"
                  />
                </label>
              </section>

              {!editingBot && (
                <section className="bot-form-section bot-quick-model-row">
                  <div className="bot-quick-model-meta">
                    <span className="bot-quick-model-label">默认模型</span>
                    <strong title={draft.model ? formatModelCodeTag(draft.model) : undefined}>
                      {draft.model ? displayModelLabel(draft.model, engine.models) : "跟随系统默认"}
                    </strong>
                    {!missingStoredModel && !unreadyDraftModel && draft.model && (
                      <span className="bot-quick-ready-pill">已就绪</span>
                    )}
                  </div>
                  <button
                    type="button"
                    className="bot-advanced-toggle"
                    aria-expanded={advancedOpen || missingStoredModel || unreadyDraftModel}
                    onClick={() => setAdvancedOpen((prev) => !prev)}
                  >
                    {advancedOpen || missingStoredModel || unreadyDraftModel ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    <span>{(advancedOpen || missingStoredModel || unreadyDraftModel) ? "收起高级配置" : "展开高级配置"}</span>
                  </button>
                </section>
              )}

              {(editingBot || advancedOpen || missingStoredModel || unreadyDraftModel) && (
                <>
                  <section className="bot-form-section">
                    <h4>绑定模型</h4>
                    <label>
                      默认模型
                      <select
                        ref={modelSelectRef}
                        value={draft.model}
                        disabled={busy}
                        aria-invalid={missingStoredModel || undefined}
                        onChange={(event) => {
                          setDraft((current) => ({ ...current, model: event.target.value }));
                          setError("");
                        }}
                        aria-label="机器人默认模型"
                      >
                        {!hasCatalog && <option value={draft.model}>{draft.model ? displayModelLabel(draft.model, engine.models) : "未绑定模型"}</option>}
                        {missingStoredModel && (
                          <option value={draft.model} disabled>
                            {draft.model ? `原模型不可用：${displayModelLabel(draft.model, engine.models)}（请重选）` : "请选择可用模型"}
                          </option>
                        )}
                        {engine.models.map((model) => {
                          const suffix = model.executable === false ? " [未就绪]" : "";
                          return (
                            <option key={model.id} value={model.id}>{model.label}（{model.groupLabel || model.provider}）{suffix}</option>
                          );
                        })}
                      </select>
                    </label>
                    {missingStoredModel && (
                      <p className="bot-model-warning" role="status">
                        {draft.model
                          ? `原绑定模型「${displayModelLabel(draft.model, engine.models)}」不在当前可用列表中（可能对应 API 接口已停用或删除），请重新选择可用模型后再保存。`
                          : "请先从可用列表中选择一个模型。"}
                      </p>
                    )}
                    {!missingStoredModel && unreadyDraftModel && (
                      <p className="bot-model-warning" role="status">
                        {draftModelMeta?.unavailableReason || "该 API 模型尚未在在线执行端完成授权，仍可保存绑定，授权后即可执行。"}
                      </p>
                    )}
                  </section>

                  <section className="bot-form-section">
                    <h4>系统提示词 SOUL</h4>
                    <textarea
                      value={draft.instructions}
                      rows={editingBot ? 6 : 4}
                      disabled={busy}
                      placeholder="描述这个机器人的身份、风格与权限边界；留空则按名字与职责自动生成。"
                      onChange={(event) => setDraft((current) => ({ ...current, instructions: event.target.value }))}
                      aria-label="机器人系统提示词"
                    />
                  </section>
                </>
              )}

              {error && <div className="bot-error" role="alert">{error}</div>}
            </div>
            )}

            {choosingRole && (
              <footer className="bot-drawer-footer">
                <button type="button" className="bot-secondary-button bot-back-to-roles" disabled={busy} onClick={() => setChoosingRole(false)}>
                  <ArrowLeft size={15} /> 返回快速创建
                </button>
              </footer>
            )}

            {(!choosingRole && (!editingBot || botTab === "资料")) && (
            <footer className="bot-drawer-footer">
              {editingBot && (
                <button type="button" className="bot-secondary-button" disabled={busy} onClick={() => void exportBotBundle(editingBot)}>
                  <Download size={14} /> 导出 .md
                </button>
              )}
              {!editingBot && onOpenSetupWizard && (
                <button
                  type="button"
                  className="bot-secondary-button"
                  disabled={busy}
                  onClick={() => onOpenSetupWizard({
                    botId: null,
                    seed: draft.roleDescription.trim() || draft.name.trim(),
                    name: draft.name.trim(),
                  })}
                  title="进入 3 步人设向导，精细定义语气与行为边界"
                >
                  <Sparkles size={14} /> 自定义人设与边界
                </button>
              )}
              <button type="button" className="bot-secondary-button" onClick={closeDrawer} disabled={busy}>取消</button>
              {!editingBot && onCreateAndChat && (
                <button type="button" className="bot-secondary-button" onClick={() => void submit(false)} disabled={busy || !draft.name.trim()}>
                  仅创建
                </button>
              )}
              <button
                type="button"
                className="bot-primary-button"
                onClick={() => void submit(!editingBot && Boolean(onCreateAndChat))}
                disabled={busy || !draft.name.trim()}
              >
                {busy ? <LoaderCircle className="spin" size={16} /> : <Plus size={16} />}
                {busy
                  ? (editingBot ? "保存中…" : "创建中…")
                  : (editingBot ? "保存修改" : (onCreateAndChat ? "创建并开始对话" : "创建机器人"))}
              </button>
            </footer>
            )}
            </>}
          </aside>
        </div>
      )}
      {bundleImportOpen && (
        <BundleImportModal
          initialMarkdown={bundleImportSeed}
          bots={bots}
          engine={engine}
          onBotSaved={onChange}
          onRoomCreated={onRoomCreated}
          onClose={() => { setBundleImportOpen(false); setBundleImportSeed(""); }}
        />
      )}
      <BotContextMenu
        anchor={contextMenu}
        onClose={() => setContextMenu(null)}
        onNewThread={onCreateAndChat ? (target) => {
          onClose();
          onCreateAndChat(target.id);
        } : undefined}
        pinnedOnRail={contextMenu ? railPinnedSet.has(contextMenu.bot.id) : false}
        onToggleRailPin={onToggleRailPin ? (target) => onToggleRailPin(target.id) : undefined}
        onEditBot={(target) => startEdit(target)}
        onSetupBot={onOpenSetupWizard ? (target) => {
          onOpenSetupWizard({ botId: target.id });
        } : undefined}
        onDeleteBot={(target) => void remove(target)}
      />
    </div>
  );
}
