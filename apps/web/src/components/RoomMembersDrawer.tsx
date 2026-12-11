import { Archive, Download, Ellipsis, FileText, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { serializeTeamBundleMarkdown } from "../../../../packages/protocol/src/index.ts";
import { ApiError, api, readableError } from "../shared/api";
import { confirmAction } from "../shared/confirmDialog";
import { useOverlayLayer } from "../hooks/useOverlayLayer";
import type {
  ApprovalGrantInfo,
  BotInfo,
  EngineInfo,
  GlobalPermissionConfig,
  GoalInfo,
  MemoryInfo,
  PermissionOverrides,
  RoomInfo,
  SavedPlanInfo,
  ThreadInfo,
} from "../shared/types";
import { PermissionsMatrix } from "./PermissionsMatrix";
import { RoomAvatarCollage } from "./RoomAvatarCollage";
import { RoomProfileTab, RoomSkillsTab, RoomTopicsTab, type RoomSettingsPatch } from "./RoomSettingsSections";

const TABS = ["群资料", "话题", "技能", "权限"] as const;
export type RoomDrawerTab = (typeof TABS)[number];

export function RoomMembersDrawer({
  room,
  bots,
  engine,
  goals = [],
  memories = [],
  savedPlans = [],
  globalPermissions,
  activeThreadId,
  initialTab = "群资料",
  onSelectTopic,
  onOpenBotProfile,
  onOpenBotMemories,
  onOpenBotSetup,
  onOpenAudit,
  onRunSavedPlan,
  onChange,
  onDeleted,
  onRefresh,
  onClose,
}: {
  room: RoomInfo;
  bots: BotInfo[];
  engine?: EngineInfo;
  goals?: GoalInfo[];
  memories?: MemoryInfo[];
  savedPlans?: SavedPlanInfo[];
  globalPermissions?: GlobalPermissionConfig;
  activeThreadId?: string;
  initialTab?: RoomDrawerTab;
  onSelectTopic: (id: string) => void;
  onBotChange?: (bot: BotInfo) => void;
  onOpenBotProfile?: (botId: string) => void;
  onOpenBotMemories?: (botId: string) => void;
  onOpenBotSetup?: (botId: string) => void;
  onOpenAudit?: () => void;
  onRunSavedPlan?: (plan: SavedPlanInfo) => Promise<void>;
  onChange: (room: RoomInfo, thread?: ThreadInfo | null) => void;
  onDeleted?: (roomId: string) => void;
  onRefresh?: () => Promise<void>;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<RoomDrawerTab>(initialTab);
  const [moreOpen, setMoreOpen] = useState(false);
  const [roomGrants, setRoomGrants] = useState<ApprovalGrantInfo[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const drawerRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setError("");
    setMoreOpen(false);
  }, [room.id]);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab, room.id]);

  useEffect(() => {
    let cancelled = false;
    void api.approvalGrants(undefined, room.id)
      .then((res) => { if (!cancelled) setRoomGrants(res.grants ?? []); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [room.id, tab]);

  const botMap = useMemo(() => new Map(bots.map((bot) => [bot.id, bot])), [bots]);
  const activeMembers = useMemo(() => room.members.filter((m) => !m.removedAt), [room.members]);
  const coordName = botMap.get(room.coordinatorBotId)?.name
    ?? activeMembers.find((m) => m.botId === room.coordinatorBotId)?.name
    ?? "统筹";

  const closeSafely = () => {
    if (busy) return;
    onClose();
  };

  useOverlayLayer({
    active: true,
    priority: 30,
    containerRef: drawerRef,
    initialFocusRef: closeRef,
    trapFocus: true,
    restoreFocus: true,
    fallbackRestoreSelectors: [".room-header-avatar-btn", ".room-header-title-btn", ".mobile-menu-button"],
    onEscape: closeSafely,
  });

  const save = async (patch: RoomSettingsPatch) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const { room: updated } = await api.updateRoomSettings(room.id, { ...patch, expectedVersion: room.version });
      if (mountedRef.current) onChange(updated);
    } catch (reason) {
      if (mountedRef.current) setError(readableError(reason));
      if (reason instanceof ApiError && reason.status === 409) await onRefresh?.();
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handlePermissionOverride = async (patch: PermissionOverrides) => {
    await save({ permissionOverrides: patch });
  };

  const handleChangeCoordinator = async (coordinatorBotId: string) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const { room: updated, thread } = await api.changeRoomCoordinator(room.id, {
        coordinatorBotId,
        expectedVersion: room.version ?? 0,
      });
      if (mountedRef.current) onChange(updated, thread);
    } catch (reason) {
      if (mountedRef.current) setError(readableError(reason));
      if (reason instanceof ApiError && reason.status === 409) await onRefresh?.();
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleAddMember = async (botId: string) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const { room: updated } = await api.addRoomMember(room.id, botId);
      if (mountedRef.current) onChange(updated);
    } catch (reason) {
      if (mountedRef.current) setError(readableError(reason));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleRemoveMember = async (botId: string) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const { room: updated } = await api.removeRoomMember(room.id, botId);
      if (mountedRef.current) onChange(updated);
    } catch (reason) {
      if (mountedRef.current) setError(readableError(reason));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleCreateTopic = async (title: string) => {
    if (busy || !title) return false;
    setBusy(true);
    setError("");
    try {
      const { room: updated, thread } = await api.createRoomTopic(room.id, title, true);
      if (mountedRef.current) {
        onChange(updated, thread);
        onSelectTopic(thread.id);
      }
      return true;
    } catch (reason) {
      if (mountedRef.current) setError(readableError(reason));
      return false;
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleUpdateTopic = async (id: string, patch: { title?: string; archived?: boolean; activate?: boolean }) => {
    if (busy) return false;
    setBusy(true);
    setError("");
    try {
      const { room: updated, thread } = await api.updateRoomTopic(room.id, id, patch);
      if (mountedRef.current) onChange(updated, thread);
      return true;
    } catch (reason) {
      if (mountedRef.current) setError(readableError(reason));
      return false;
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleExportRoom = () => {
    const payload = {
      exportedAt: new Date().toISOString(),
      room: {
        title: room.title,
        settings: room.settings,
        members: activeMembers.map((m) => ({
          name: botMap.get(m.botId)?.name ?? m.name,
          role: m.role,
          toolAccess: m.toolAccess,
          model: botMap.get(m.botId)?.model ?? m.model,
          roleDescription: botMap.get(m.botId)?.roleDescription,
        })),
      },
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${room.title.replace(/[\\/:*?"<>|]/g, "_")}-config.json`;
    a.click();
    URL.revokeObjectURL(url);
    setMoreOpen(false);
  };

  const handleExportTeamMd = async () => {
    let requiredMcps: string[] = [];
    try {
      const eco = await api.ecosystem();
      requiredMcps = (eco.imported?.mcpServers ?? []).map((s) => s.name);
    } catch {
      requiredMcps = [];
    }
    const markdown = serializeTeamBundleMarkdown({ room, bots, requiredMcps });
    const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${room.title.replace(/[\\/:*?"<>|]/g, "_")}.team.aster.md`;
    a.click();
    URL.revokeObjectURL(url);
    setMoreOpen(false);
  };

  const handleDeleteRoom = async () => {
    if (busy) return;
    const ok = await confirmAction({
      title: "解散群聊",
      message: `确定解散群聊「${room.title}」？`,
      detail: "所有群话题与历史对话记录将被清除，成员机器人本身仍会保留。",
      confirmLabel: "解散群聊",
      tone: "danger",
    });
    if (!ok) return;
    setBusy(true);
    setError("");
    try {
      await api.deleteRoom(room.id);
      if (mountedRef.current) {
        onDeleted?.(room.id);
        onClose();
      }
    } catch (reason) {
      if (mountedRef.current) setError(readableError(reason));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleRevokeGrant = async (grantId: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await api.revokeApprovalGrant(grantId);
      setRoomGrants((current) => current.filter((g) => g.id !== grantId));
    } catch (reason) {
      setError(readableError(reason));
    } finally {
      setBusy(false);
    }
  };

  const tabIndex = TABS.indexOf(tab);

  return (
    <div
      className="room-members-overlay"
      onPointerDown={(event) => { if (!busy && event.target === event.currentTarget) onClose(); }}
    >
      <aside
        ref={drawerRef}
        className="room-members-drawer pibot-room-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={`${room.title} 群设置`}
        aria-busy={busy}
      >
        <div className="pibot-drawer-top-actions">
          <div className="pibot-drawer-more-wrap">
            <button
              type="button"
              className="room-header-circle-btn"
              aria-label="群更多操作"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((v) => !v)}
            >
              <Ellipsis size={16} />
            </button>
            {moreOpen && (
              <div className="pibot-drawer-menu" role="menu">
                <button type="button" role="menuitem" onClick={() => void handleExportTeamMd()}>
                  <FileText size={14} /> 导出团队 .md 包
                </button>
                <button type="button" role="menuitem" onClick={handleExportRoom}>
                  <Download size={14} /> 导出群配置 JSON
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setMoreOpen(false); void save({ archived: !room.archivedAt }); }}
                >
                  <Archive size={14} /> {room.archivedAt ? "恢复群聊" : "归档群聊"}
                </button>
                <button type="button" role="menuitem" className="is-danger" onClick={() => { setMoreOpen(false); void handleDeleteRoom(); }}>
                  <Trash2 size={14} /> 解散群聊
                </button>
              </div>
            )}
          </div>
          <button
            ref={closeRef}
            type="button"
            className="room-header-circle-btn"
            onClick={closeSafely}
            disabled={busy}
            aria-label="关闭群设置"
            title="关闭"
          >
            <X size={16} />
          </button>
        </div>

        <header className="pibot-drawer-hero">
          <RoomAvatarCollage members={room.members} bots={bots} size="lg" />
          <h2>{room.title}</h2>
          <p>{activeMembers.length} 个 Bot · {coordName} 统筹</p>
        </header>

        <nav
          className="room-settings-tabs"
          aria-label="群设置分区"
          style={{ "--room-tab-shift": `${tabIndex * 100}%` } as CSSProperties}
        >
          {TABS.map((label) => (
            <button
              type="button"
              key={label}
              aria-pressed={tab === label}
              onClick={() => { setTab(label); setError(""); }}
            >
              {label}
            </button>
          ))}
        </nav>

        <div className="room-members-body" key={tab}>
          {error && <div className="room-members-error" role="alert">{error}</div>}

          {tab === "群资料" && (
            <RoomProfileTab
              room={room}
              bots={bots}
              engine={engine}
              goals={goals}
              memories={memories}
              busy={busy}
              onSave={save}
              onChangeCoordinator={handleChangeCoordinator}
              onAddMember={handleAddMember}
              onRemoveMember={handleRemoveMember}
              onOpenBotProfile={onOpenBotProfile}
              onOpenBotMemories={onOpenBotMemories}
              onOpenBotSetup={onOpenBotSetup}
              onArchiveRoom={(archived) => save({ archived })}
              onDeleteRoom={handleDeleteRoom}
            />
          )}

          {tab === "话题" && (
            <RoomTopicsTab
              room={room}
              activeThreadId={activeThreadId}
              onSelect={onSelectTopic}
              onCreate={handleCreateTopic}
              onUpdate={handleUpdateTopic}
              busy={busy}
            />
          )}

          {tab === "技能" && (
            <RoomSkillsTab
              room={room}
              bots={bots}
              savedPlans={savedPlans}
              memories={memories}
              activeThreadId={activeThreadId}
              busy={busy}
              onSave={save}
              onRunSavedPlan={onRunSavedPlan}
              onPlansChanged={() => void onRefresh?.()}
              onMemoriesChanged={() => void onRefresh?.()}
            />
          )}

          {tab === "权限" && (
            <PermissionsMatrix
              scope="room"
              globalPermissions={globalPermissions}
              overrides={room.settings?.permissionOverrides}
              grants={roomGrants}
              busy={busy}
              onChangeOverride={handlePermissionOverride}
              onRevokeGrant={handleRevokeGrant}
              onOpenAudit={onOpenAudit}
            />
          )}
        </div>
      </aside>
    </div>
  );
}
