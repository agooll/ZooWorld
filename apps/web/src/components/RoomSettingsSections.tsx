import {
  Archive,
  ArchiveRestore,
  BrainCircuit,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Folder,
  Home,
  Monitor,
  Pencil,
  Play,
  Plug,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  DEFAULT_EXECUTION_LIMITS,
  resolveEffectiveMemberSkills,
  resolveEngineCapabilities,
  type ExecutionLimits,
  type RoomSettings,
  type RoomToolAccess,
  type SkillItem,
} from "../../../../packages/protocol/src/index.ts";
import { api, readableError } from "../shared/api";
import type { BotInfo, EngineInfo, GoalInfo, MemoryInfo, RoomInfo, SavedPlanInfo } from "../shared/types";
import { BotFace } from "./BotFace";
import { SkillsEditorSection } from "./SkillsEditorSection";
import { displayModelLabel } from "./uiLayout";

export type RoomSettingsPatch = Partial<RoomSettings> & {
  title?: string;
  paused?: boolean;
  archived?: boolean;
  autoRoundLimit?: number;
  memberAccess?: { botId: string; mode: RoomToolAccess };
  memberMuted?: { botId: string; muted: boolean };
};

const ROOM_CONNECTORS = [
  { id: "memory_search", label: "群记忆检索（memory_search）", desc: "允许成员按需检索本群已采纳的共享记忆与事实" },
  { id: "memory_propose", label: "群记忆提议（memory_propose）", desc: "允许成员提交新团队记忆草案，经你人工确认后生效" },
  { id: "ask_bot", label: "成员跨槽协作（ask_bot）", desc: "允许成员异步向同群另一位成员发起只读技术咨询" },
] as const;

export function RoomProfileTab({
  room,
  bots,
  engine,
  goals,
  memories,
  busy,
  onSave,
  onChangeCoordinator,
  onAddMember,
  onRemoveMember,
  onOpenBotProfile,
  onOpenBotMemories,
  onOpenBotSetup,
  onArchiveRoom,
  onDeleteRoom,
}: {
  room: RoomInfo;
  bots: BotInfo[];
  engine?: EngineInfo;
  goals: GoalInfo[];
  memories: MemoryInfo[];
  busy: boolean;
  onSave: (patch: RoomSettingsPatch) => Promise<void>;
  onChangeCoordinator: (botId: string) => Promise<void>;
  onAddMember: (botId: string) => Promise<void>;
  onRemoveMember: (botId: string, name: string) => Promise<void>;
  onOpenBotProfile?: (botId: string) => void;
  onOpenBotMemories?: (botId: string) => void;
  onOpenBotSetup?: (botId: string) => void;
  onArchiveRoom: (archived: boolean) => Promise<void>;
  onDeleteRoom: () => Promise<void>;
}) {
  const [title, setTitle] = useState(room.title);
  const [announcement, setAnnouncement] = useState(room.settings?.announcement ?? "");
  const [autoReplies, setAutoReplies] = useState(room.settings?.autoReplies ?? 0);
  const [addingMember, setAddingMember] = useState(false);
  const [newMemberId, setNewMemberId] = useState("");
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [selectedMemberId, setSelectedMemberId] = useState<string | null>(null);
  const [limitsOpen, setLimitsOpen] = useState(false);
  const [folderDraft, setFolderDraft] = useState("");
  const [limits, setLimits] = useState<ExecutionLimits>(room.settings?.executionLimits ?? DEFAULT_EXECUTION_LIMITS);

  useEffect(() => {
    setTitle(room.title);
    setAnnouncement(room.settings?.announcement ?? "");
    setAutoReplies(room.settings?.autoReplies ?? 0);
    setLimits(room.settings?.executionLimits ?? DEFAULT_EXECUTION_LIMITS);
  }, [room.id, room.version, room.title, room.settings]);

  const botMap = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const activeMembers = useMemo(() => room.members.filter((m) => !m.removedAt), [room.members]);
  const availableBots = useMemo(() => {
    const activeSet = new Set(activeMembers.map((m) => m.botId));
    return bots.filter((b) => !activeSet.has(b.id));
  }, [bots, activeMembers]);

  const hasExternalMember = activeMembers.some((m) => {
    const model = botMap.get(m.botId)?.model ?? m.model;
    return !resolveEngineCapabilities({ model }).memorySearch;
  });

  const selectedMember = selectedMemberId ? activeMembers.find((m) => m.botId === selectedMemberId) : undefined;
  const selectedBot = selectedMember ? botMap.get(selectedMember.botId) : undefined;

  if (selectedMember && selectedBot) {
    const roomGoalCount = goals.filter((g) => g.steps.some((s) => (s.ownerBotId ?? g.botId) === selectedBot.id)).length;
    const botMemoryCount = memories.filter((m) => m.botId === selectedBot.id && m.status === "accepted").length;
    const botOverrideCount = Object.keys(selectedBot.permissionOverrides ?? {}).length;

    return (
      <div className="room-member-overview">
        <button type="button" className="bot-secondary-button" onClick={() => setSelectedMemberId(null)}>
          ← 返回成员列表
        </button>
        <div className="member-overview-hero">
          <span className="member-overview-avatar"><BotFace avatar={selectedBot.avatar} seed={selectedBot.id} mood="rest" /></span>
          <div>
            <h3>{selectedBot.name}</h3>
            <p>{selectedBot.roleDescription || (selectedMember.botId === room.coordinatorBotId ? "本群统筹" : "群成员")}</p>
          </div>
        </div>
        <dl className="member-overview-facts">
          <div><dt>绑定模型</dt><dd>{displayModelLabel(selectedBot.model, engine?.models)}</dd></div>
          <div><dt>群工作文件夹</dt><dd>{room.settings?.folderMode === "home" ? "群自己的文件夹" : (room.settings?.primaryFolder || "默认工作区")}</dd></div>
          <div><dt>单聊权限摘要</dt><dd>{botOverrideCount > 0 ? `${botOverrideCount} 项单独设置（不影响本群）` : "跟随全局默认"}</dd></div>
          <div><dt>成员写入保护</dt><dd>{selectedMember.toolAccess === "readonly" ? "仅只读" : "跟随本群权限矩阵"}</dd></div>
          <div><dt>智能响应</dt><dd>{selectedMember.muted ? "已静音（仅 @ 点名回应）" : "正常参与"}</dd></div>
          <div><dt>记忆条数</dt><dd>{botMemoryCount} 条</dd></div>
          <div><dt>在本群任务</dt><dd>{roomGoalCount} 个</dd></div>
        </dl>
        <div className="member-overview-access">
          <span>成员静音保护</span>
          <div className="perm-segmented is-two-way">
            <button
              type="button"
              disabled={busy}
              className={`perm-seg-btn ${!selectedMember.muted ? "is-active" : ""}`}
              onClick={() => void onSave({ memberMuted: { botId: selectedMember.botId, muted: false } })}
            >
              正常发言
            </button>
            <button
              type="button"
              disabled={busy}
              className={`perm-seg-btn ${selectedMember.muted ? "is-active" : ""}`}
              onClick={() => void onSave({ memberMuted: { botId: selectedMember.botId, muted: true } })}
            >
              挂起（仅 @ 触发/入队列）{selectedMember.muted && selectedMember.holdBacklogCount ? ` · 待收 ${selectedMember.holdBacklogCount}` : ""}
            </button>
          </div>
        </div>
        <div className="member-overview-access">
          <span>成员写入保护</span>
          <div className="perm-segmented is-two-way">
            <button
              type="button"
              disabled={busy}
              className={`perm-seg-btn ${selectedMember.toolAccess !== "readonly" ? "is-active" : ""}`}
              onClick={() => void onSave({ memberAccess: { botId: selectedMember.botId, mode: "approval" } })}
            >
              按群权限执行
            </button>
            <button
              type="button"
              disabled={busy}
              className={`perm-seg-btn ${selectedMember.toolAccess === "readonly" ? "is-active" : ""}`}
              onClick={() => void onSave({ memberAccess: { botId: selectedMember.botId, mode: "readonly" } })}
            >
              强制只读
            </button>
          </div>
        </div>
        {onOpenBotProfile && (
          <button
            type="button"
            className="member-overview-link"
            onClick={() => onOpenBotProfile(selectedBot.id)}
          >
            <span>去「{selectedBot.name}」的资料里修改</span>
            <ChevronRight size={15} />
          </button>
        )}
        {onOpenBotSetup && (
          <button
            type="button"
            className="member-overview-link"
            onClick={() => onOpenBotSetup(selectedBot.id)}
          >
            <span>用 /setup 向导优化人设与边界</span>
            <ChevronRight size={15} />
          </button>
        )}
        {onOpenBotMemories && (
          <button
            type="button"
            className="member-overview-link"
            onClick={() => onOpenBotMemories(selectedBot.id)}
          >
            <span>查看「{selectedBot.name}」的记忆</span>
            <ChevronRight size={15} />
          </button>
        )}
      </div>
    );
  }

  const usedFolders = [
    ...(room.settings?.folderMode === "home" ? ["群自己的文件夹"] : []),
    ...(room.settings?.folders ?? []),
  ];

  const handleAddFolder = () => {
    const next = folderDraft.trim();
    if (!next || busy) return;
    setFolderDraft("");
    void onSave({ folders: [...new Set([...(room.settings?.folders ?? []), next])] });
  };

  return (
    <div className="room-profile-tab">
      <section className="room-settings-fields">
        <label>
          群名
          <input
            value={title}
            maxLength={100}
            disabled={busy}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={() => {
              if (title.trim() && title.trim() !== room.title) {
                void onSave({ title: title.trim() });
              }
            }}
          />
        </label>

        <label>
          统筹（未 @ 指定成员时负责接收与拆解）
          <select
            value={room.coordinatorBotId}
            disabled={busy}
            onChange={(e) => {
              const nextId = e.target.value;
              if (nextId && nextId !== room.coordinatorBotId) {
                void onChangeCoordinator(nextId);
              }
            }}
          >
            {activeMembers.map((member) => (
              <option key={member.botId} value={member.botId}>
                {member.name}（{displayModelLabel(botMap.get(member.botId)?.model ?? member.model, engine?.models)}）
              </option>
            ))}
          </select>
        </label>

        {hasExternalMember && (
          <div className="room-inline-switch-row">
            <div>
              <strong>把步骤背景发给外部 Agent</strong>
              <small>执行目标步骤时向外部 ACP / Pi 成员补充所属群聊与验收目标摘要</small>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={Boolean(room.settings?.externalAgentStepContext)}
              disabled={busy}
              className={`aster-switch ${room.settings?.externalAgentStepContext ? "is-on" : ""}`}
              onClick={() => void onSave({ externalAgentStepContext: !room.settings?.externalAgentStepContext })}
            >
              <span className="aster-switch-thumb" />
            </button>
          </div>
        )}

        <label>
          未 @ 成员时的路由模式
          <select
            value={room.settings?.routingMode ?? "smart"}
            disabled={busy}
            onChange={(e) => void onSave({ routingMode: e.target.value === "coordinator" ? "coordinator" : "smart" })}
          >
            <option value="smart">智能决策路由（结合职责与上下文点名或保持沉默）</option>
            <option value="coordinator">固定统筹模式（统一交由统筹回应）</option>
          </select>
        </label>

        <div className="room-inline-switch-row">
          <div>
            <strong>⚡ Boost 无限自主推进模式</strong>
            <small>取消群聊 8 轮接力上限，由进展/重复/报错熔断器与费用预算保障安全；适合长程无人值守协作</small>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={Boolean(room.settings?.boostMode) || autoReplies === -1}
            disabled={busy}
            className={`aster-switch ${Boolean(room.settings?.boostMode) || autoReplies === -1 ? "is-on" : ""}`}
            onClick={() => {
              const nextBoost = !(Boolean(room.settings?.boostMode) || autoReplies === -1);
              setAutoReplies(nextBoost ? -1 : 8);
              void onSave({ boostMode: nextBoost, autoReplies: nextBoost ? -1 : 8 });
            }}
          >
            <span className="aster-switch-thumb" />
          </button>
        </div>

        <label>
          自动来回上限（成员在回复中 @ 其他成员时按需交接，支持 Boost 无限推进）
          <select
            value={autoReplies}
            disabled={busy}
            onChange={(e) => {
              const next = Number(e.target.value);
              setAutoReplies(next);
              void onSave({ autoReplies: next, ...(next === -1 ? { boostMode: true } : {}) });
            }}
          >
            <option value={0}>关闭（仅人工 @ 触发）</option>
            {[2, 4, 6, 8, 10, 20, 50].map((n) => (
              <option key={n} value={n}>{n} 次</option>
            ))}
            <option value={-1}>无限（Boost 动态熔断）</option>
          </select>
        </label>

        <label>
          群公告（每次群聊回复与任务步骤都会注入为协作规范）
          <textarea
            value={announcement}
            maxLength={4000}
            rows={4}
            disabled={busy}
            placeholder="写下本群的分工约定、交接规则与注意事项…"
            onChange={(e) => setAnnouncement(e.target.value)}
            onBlur={() => {
              if (announcement !== (room.settings?.announcement ?? "")) {
                void onSave({ announcement });
              }
            }}
          />
        </label>
      </section>

      <section className="room-settings-fields">
        <div className="room-section-header-row">
          <h3>成员 · {activeMembers.length}</h3>
          {availableBots.length > 0 && activeMembers.length < 20 && (
            <button
              type="button"
              className="settings-inline-button"
              disabled={busy}
              onClick={() => setAddingMember((v) => !v)}
            >
              <Plus size={13} /> 添加成员
            </button>
          )}
        </div>

        {addingMember && availableBots.length > 0 && (
          <div className="room-add-member-inline">
            <select value={newMemberId} onChange={(e) => setNewMemberId(e.target.value)} disabled={busy}>
              <option value="">选择要拉入本群的机器人…</option>
              {availableBots.map((b) => (
                <option key={b.id} value={b.id}>{b.name}（{displayModelLabel(b.model, engine?.models)}）</option>
              ))}
            </select>
            <button
              type="button"
              className="bot-primary-button"
              disabled={busy || !newMemberId}
              onClick={() => {
                if (!newMemberId) return;
                void onAddMember(newMemberId).then(() => {
                  setNewMemberId("");
                  setAddingMember(false);
                });
              }}
            >
              拉入
            </button>
          </div>
        )}

        <div className="room-member-cards">
          {activeMembers.map((member) => {
            const bot = botMap.get(member.botId);
            const isCoord = member.botId === room.coordinatorBotId;
            const confirming = confirmRemoveId === member.botId;
            return (
              <div key={member.botId} className="room-member-card">
                <button
                  type="button"
                  className="room-member-card-main"
                  onClick={() => setSelectedMemberId(member.botId)}
                >
                  <span className="room-member-face"><BotFace avatar={bot?.avatar} seed={bot?.id ?? member.botId} mood="rest" /></span>
                  <div className="room-member-info">
                    <div className="room-member-name-row">
                      <strong>{bot?.name ?? member.name}</strong>
                      {isCoord && <span className="room-coord-tag">统筹</span>}
                      {member.muted && <span className="room-muted-tag">已静音</span>}
                      {member.toolAccess === "readonly" && <span className="room-ro-tag">只读</span>}
                    </div>
                    <small>{bot?.roleDescription || displayModelLabel(bot?.model ?? member.model, engine?.models)}</small>
                  </div>
                  <ChevronRight size={14} className="room-member-chevron" />
                </button>
                {!isCoord && (
                  confirming ? (
                    <div className="room-member-confirm">
                      <button
                        type="button"
                        className="bot-danger-button"
                        disabled={busy}
                        onClick={() => {
                          setConfirmRemoveId(null);
                          void onRemoveMember(member.botId, bot?.name ?? member.name);
                        }}
                      >
                        确认移出
                      </button>
                      <button type="button" className="bot-secondary-button" onClick={() => setConfirmRemoveId(null)}>
                        取消
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="icon-button"
                      disabled={busy}
                      title="移出本群"
                      aria-label={`移出 ${member.name}`}
                      onClick={() => setConfirmRemoveId(member.botId)}
                    >
                      <X size={14} />
                    </button>
                  )
                )}
              </div>
            );
          })}
        </div>
      </section>

      <section className="room-settings-fields">
        <h3>用过的文件夹</h3>
        <div className="room-used-folders">
          {usedFolders.length === 0 ? (
            <small className="room-members-note">尚未绑定额外目录，当前使用默认工作区。</small>
          ) : usedFolders.map((folder) => (
            <div key={folder} className="room-folder-chip">
              {folder === "群自己的文件夹" ? <Home size={13} /> : <Folder size={13} />}
              <span>{folder}</span>
              {folder !== "群自己的文件夹" && (
                <button
                  type="button"
                  disabled={busy}
                  aria-label={`移除目录 ${folder}`}
                  onClick={() => void onSave({ folders: (room.settings?.folders ?? []).filter((f) => f !== folder) })}
                >
                  <X size={12} />
                </button>
              )}
            </div>
          ))}
        </div>
        <div className="room-folder-add-row">
          <input
            value={folderDraft}
            disabled={busy}
            placeholder="添加只读参考目录子路径（如 docs）"
            onChange={(e) => setFolderDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                handleAddFolder();
              }
            }}
          />
          <button type="button" className="bot-secondary-button" disabled={busy || !folderDraft.trim()} onClick={handleAddFolder}>
            添加
          </button>
        </div>
      </section>

      <section className="room-settings-fields">
        <button
          type="button"
          className="room-collapse-trigger"
          aria-expanded={limitsOpen}
          onClick={() => setLimitsOpen((v) => !v)}
        >
          <span>运行时安全护栏（主动执行与费用上限）</span>
          {limitsOpen ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
        </button>
        {limitsOpen && (
          <div className="room-limits-grid">
            <label>工具调用上限<input type="number" min={1} max={1000} value={limits.toolCalls}
              onChange={(e) => setLimits((c) => ({ ...c, toolCalls: Number(e.target.value) || 80 }))} /></label>
            <label>模型请求上限<input type="number" min={1} max={500} value={limits.modelRequests}
              onChange={(e) => setLimits((c) => ({ ...c, modelRequests: Number(e.target.value) || 40 }))} /></label>
            <label>单次活跃分钟<input type="number" min={1} max={480} value={limits.activeMinutes}
              onChange={(e) => setLimits((c) => ({ ...c, activeMinutes: Number(e.target.value) || 30 }))} /></label>
            <label>子任务并发数<input type="number" min={1} max={10} value={limits.childConcurrency}
              onChange={(e) => setLimits((c) => ({ ...c, childConcurrency: Number(e.target.value) || 3 }))} /></label>
            <label>子任务总数<input type="number" min={1} max={100} value={limits.childTasks}
              onChange={(e) => setLimits((c) => ({ ...c, childTasks: Number(e.target.value) || 12 }))} /></label>
            <label>最大嵌套深度<input type="number" min={1} max={5} value={limits.childDepth}
              onChange={(e) => setLimits((c) => ({ ...c, childDepth: Number(e.target.value) || 2 }))} /></label>
            <label>Token 上限（可选）<input type="number" min={1000} step={1000} placeholder="不限" value={limits.tokens ?? ""}
              onChange={(e) => setLimits((c) => ({ ...c, tokens: e.target.value ? Number(e.target.value) : null }))} /></label>
            <label>费用上限 USD（可选）<input type="number" min={0.01} step={0.1} placeholder="不限" value={limits.costUsd ?? ""}
              onChange={(e) => setLimits((c) => ({ ...c, costUsd: e.target.value ? Number(e.target.value) : null }))} /></label>
            <div className="room-limits-actions">
              <button
                type="button"
                className="bot-secondary-button"
                disabled={busy}
                onClick={() => {
                  setLimits({ ...DEFAULT_EXECUTION_LIMITS });
                  void onSave({ executionLimits: { ...DEFAULT_EXECUTION_LIMITS } });
                }}
              >
                恢复默认
              </button>
              <button
                type="button"
                className="bot-primary-button"
                disabled={busy}
                onClick={() => void onSave({ executionLimits: limits })}
              >
                保存上限
              </button>
            </div>
          </div>
        )}
      </section>

      <section className="room-danger-zone">
        <button
          type="button"
          className="bot-secondary-button"
          disabled={busy}
          onClick={() => void onArchiveRoom(!room.archivedAt)}
        >
          {room.archivedAt ? <ArchiveRestore size={14} /> : <Archive size={14} />}
          {room.archivedAt ? "恢复群聊" : "归档群聊"}
        </button>
        <button
          type="button"
          className="bot-danger-button"
          disabled={busy}
          onClick={() => void onDeleteRoom()}
        >
          <Trash2 size={14} /> 解散群聊
        </button>
      </section>
    </div>
  );
}

function topicBucket(ts?: number): "今天" | "本周" | "更早" {
  if (!ts) return "更早";
  const now = Date.now();
  const diff = now - ts;
  if (diff < 24 * 3600_000) return "今天";
  if (diff < 7 * 24 * 3600_000) return "本周";
  return "更早";
}

export function RoomTopicsTab({
  room,
  activeThreadId,
  onSelect,
  onCreate,
  onUpdate,
  busy,
}: {
  room: RoomInfo;
  activeThreadId?: string;
  onSelect: (id: string) => void;
  onCreate: (title: string) => Promise<boolean>;
  onUpdate: (id: string, patch: { title?: string; archived?: boolean; activate?: boolean }) => Promise<boolean>;
  busy: boolean;
}) {
  const [filter, setFilter] = useState<"active" | "archived">("active");
  const [search, setSearch] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [editing, setEditing] = useState<{ id: string; title: string }>();

  const topics = useMemo(() => {
    const raw = room.topics ?? [{ id: room.threadId, title: room.title }];
    const q = search.trim().toLowerCase();
    return raw.filter((topic) => {
      const isArchived = Boolean(topic.archivedAt);
      if (filter === "active" && isArchived) return false;
      if (filter === "archived" && !isArchived) return false;
      if (q && !topic.title.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [room.topics, room.threadId, room.title, filter, search]);

  const buckets = useMemo(() => {
    const groups: Record<"今天" | "本周" | "更早", typeof topics> = { 今天: [], 本周: [], 更早: [] };
    for (const t of topics) {
      groups[topicBucket(t.updatedAt)].push(t);
    }
    return groups;
  }, [topics]);

  return (
    <div className="room-topics-tab">
      <div className="room-topics-toolbar">
        <div className="room-topic-filter-pills">
          <button type="button" className={filter === "active" ? "is-active" : ""} onClick={() => setFilter("active")}>
            进行中
          </button>
          <button type="button" className={filter === "archived" ? "is-active" : ""} onClick={() => setFilter("archived")}>
            已归档
          </button>
        </div>
        <button
          type="button"
          className="bot-primary-button"
          disabled={busy}
          onClick={() => void onCreate(newTitle.trim() || "新话题").then((ok) => { if (ok) setNewTitle(""); })}
        >
          <Plus size={13} /> 新话题
        </button>
      </div>

      <label className="room-topic-search">
        <Search size={13} />
        <input
          type="search"
          value={search}
          placeholder="搜索话题名称…"
          onChange={(e) => setSearch(e.target.value)}
        />
      </label>

      {editing && (
        <form
          className="room-settings-fields"
          onSubmit={async (event) => {
            event.preventDefault();
            if (await onUpdate(editing.id, { title: editing.title })) setEditing(undefined);
          }}
        >
          <label>
            重命名话题
            <input
              required
              maxLength={100}
              value={editing.title}
              onChange={(event) => setEditing({ id: editing.id, title: event.target.value })}
            />
          </label>
          <div className="room-settings-actions">
            <button type="button" className="bot-secondary-button" onClick={() => setEditing(undefined)}>取消</button>
            <button className="bot-primary-button" disabled={busy || !editing.title.trim()}>保存名称</button>
          </div>
        </form>
      )}

      {topics.length === 0 ? (
        <div className="room-topic-empty">暂无{filter === "active" ? "进行中" : "已归档"}话题</div>
      ) : (
        (["今天", "本周", "更早"] as const).map((bucket) => {
          const list = buckets[bucket];
          if (list.length === 0) return null;
          return (
            <div key={bucket} className="room-topic-bucket">
              <h4 className="room-topic-bucket-title">{bucket}</h4>
              <div className="room-topic-bucket-list">
                {list.map((topic) => {
                  const isCurrent = topic.id === activeThreadId || topic.id === room.threadId;
                  return (
                    <div key={topic.id} className={`room-topic-card ${isCurrent ? "is-current" : ""}`}>
                      <button
                        type="button"
                        className="room-topic-card-main"
                        disabled={busy || Boolean(topic.archivedAt)}
                        onClick={() => {
                          if (!topic.archivedAt) {
                            void onUpdate(topic.id, { activate: true }).then(() => onSelect(topic.id));
                          }
                        }}
                      >
                        <div className="room-topic-card-head">
                          <strong>{topic.title || "新话题"}</strong>
                          {isCurrent && <span className="room-coord-tag">当前</span>}
                          {topic.activeTurnId && <span className="room-live-tag">进行中</span>}
                        </div>
                        <small>
                          {topic.messageCount ?? 0} 条消息
                          {topic.folder ? ` · ${topic.folder}` : ""}
                        </small>
                      </button>
                      <div className="room-topic-card-actions">
                        <button
                          type="button"
                          className="icon-button"
                          disabled={busy}
                          title="重命名话题"
                          onClick={() => setEditing({ id: topic.id, title: topic.title })}
                        >
                          <Pencil size={13} />
                        </button>
                        <button
                          type="button"
                          className="icon-button"
                          disabled={busy || Boolean(topic.activeTurnId)}
                          title={topic.archivedAt ? "恢复话题" : "归档话题"}
                          onClick={() => void onUpdate(topic.id, { archived: !topic.archivedAt })}
                        >
                          {topic.archivedAt ? <ArchiveRestore size={13} /> : <Archive size={13} />}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })
      )}
    </div>
  );
}

export function RoomSkillsTab({
  room,
  bots,
  savedPlans,
  memories,
  activeThreadId,
  busy,
  onSave,
  onRunSavedPlan,
  onPlansChanged,
  onMemoriesChanged,
}: {
  room: RoomInfo;
  bots: BotInfo[];
  savedPlans: SavedPlanInfo[];
  memories: MemoryInfo[];
  activeThreadId?: string;
  busy: boolean;
  onSave: (patch: RoomSettingsPatch) => Promise<void>;
  onRunSavedPlan?: (plan: SavedPlanInfo) => Promise<void>;
  onPlansChanged?: () => void;
  onMemoriesChanged?: () => void;
}) {
  const activeMembers = useMemo(() => room.members.filter((m) => !m.removedAt), [room.members]);
  const [selectedBotId, setSelectedBotId] = useState<string>(activeMembers[0]?.botId ?? "");
  const [addingPlan, setAddingPlan] = useState(false);
  const [planTitle, setPlanTitle] = useState("");
  const [planObjective, setPlanObjective] = useState("");
  const [addingMemory, setAddingMemory] = useState(false);
  const [memKey, setMemKey] = useState("");
  const [memValue, setMemValue] = useState("");
  const [localBusy, setLocalBusy] = useState(false);
  const [localError, setLocalError] = useState("");

  useEffect(() => {
    if (!activeMembers.some((m) => m.botId === selectedBotId)) {
      setSelectedBotId(activeMembers[0]?.botId ?? "");
    }
  }, [activeMembers, selectedBotId]);

  const selectedBot = bots.find((b) => b.id === selectedBotId);
  const customizations = room.settings?.memberSkillCustomizations ?? {};
  const isCustomized = Boolean(selectedBotId && Array.isArray(customizations[selectedBotId]));
  const roomPlans = savedPlans.filter((p) => p.roomId === room.id);
  const roomMemories = memories.filter((m) => m.scope === "room" && m.roomId === room.id);
  const enabledConnectors = room.settings?.enabledConnectors ?? ROOM_CONNECTORS.map((c) => c.id);

  const handleSaveMemberSkills = async (nextItems: SkillItem[]) => {
    if (!selectedBotId) return;
    await onSave({
      memberSkillCustomizations: {
        ...customizations,
        [selectedBotId]: nextItems,
      },
    });
  };

  const handleResetMemberSkills = async () => {
    if (!selectedBotId) return;
    await onSave({
      memberSkillCustomizations: {
        ...customizations,
        [selectedBotId]: null as unknown as SkillItem[],
      },
    });
  };

  const toggleConnector = (connectorId: string) => {
    const exists = enabledConnectors.includes(connectorId);
    const next = exists
      ? enabledConnectors.filter((id) => id !== connectorId)
      : [...enabledConnectors, connectorId];
    void onSave({ enabledConnectors: next });
  };

  const handleCreatePlan = async () => {
    if (!planTitle.trim() || !planObjective.trim() || localBusy) return;
    setLocalBusy(true);
    setLocalError("");
    try {
      await api.createSavedPlan({
        roomId: room.id,
        title: planTitle.trim(),
        objective: planObjective.trim(),
        acceptance: "按目标完成并验证结果",
        steps: [{ title: planTitle.trim(), instruction: planObjective.trim(), acceptance: "验证通过" }],
      });
      setPlanTitle("");
      setPlanObjective("");
      setAddingPlan(false);
      onPlansChanged?.();
    } catch (reason) {
      setLocalError(readableError(reason));
    } finally {
      setLocalBusy(false);
    }
  };

  const handleAddRoomMemory = async () => {
    if (!memKey.trim() || !memValue.trim() || localBusy) return;
    setLocalBusy(true);
    setLocalError("");
    try {
      await api.createMemory({
        scope: "room",
        roomId: room.id,
        threadId: activeThreadId || room.threadId,
        key: memKey.trim(),
        value: memValue.trim(),
      });
      setMemKey("");
      setMemValue("");
      setAddingMemory(false);
      onMemoriesChanged?.();
    } catch (reason) {
      setLocalError(readableError(reason));
    } finally {
      setLocalBusy(false);
    }
  };

  const handleDecideMemory = async (id: string, decision: "accept" | "reject") => {
    setLocalBusy(true);
    setLocalError("");
    try {
      await api.decideMemory(id, decision);
      onMemoriesChanged?.();
    } catch (reason) {
      setLocalError(readableError(reason));
    } finally {
      setLocalBusy(false);
    }
  };

  return (
    <div className="room-skills-tab">
      <p className="perm-matrix-note">这里的记忆和技能仅用于当前群，不影响成员单聊或其他群。</p>
      {localError && <p className="room-members-error" role="alert">{localError}</p>}

      <section className="room-settings-fields">
        <div className="room-section-header-row">
          <h3><Sparkles size={14} /> 群成员技能</h3>
        </div>
        <div className="room-member-selector-pills">
          {activeMembers.map((member) => {
            const b = bots.find((item) => item.id === member.botId);
            const resolved = resolveEffectiveMemberSkills(b?.skills, customizations, member.botId);
            const activeCount = resolved.items.filter((s) => s.enabled).length;
            return (
              <button
                type="button"
                key={member.botId}
                className={`room-member-pill ${selectedBotId === member.botId ? "is-active" : ""}`}
                onClick={() => setSelectedBotId(member.botId)}
              >
                <BotFace avatar={b?.avatar} seed={b?.id ?? member.botId} mood="rest" />
                <span>{b?.name ?? member.name}</span>
                <small>{activeCount}</small>
              </button>
            );
          })}
        </div>
        {selectedBot && (
          <SkillsEditorSection
            botName={selectedBot.name}
            botSkills={selectedBot.skills}
            roomCustomized={isCustomized}
            customizedItems={customizations[selectedBot.id]}
            busy={busy}
            onSave={handleSaveMemberSkills}
            onResetToBot={handleResetMemberSkills}
          />
        )}
      </section>

      <section className="room-settings-fields">
        <div className="room-section-header-row">
          <h3>常用计划 · {roomPlans.length}</h3>
          <button type="button" className="settings-inline-button" onClick={() => setAddingPlan((v) => !v)}>
            <Plus size={13} /> 新建计划
          </button>
        </div>
        {addingPlan && (
          <div className="custom-skill-form">
            <label>计划名称<input value={planTitle} placeholder="例如：版本发布前检查" onChange={(e) => setPlanTitle(e.target.value)} /></label>
            <label>执行说明<textarea rows={3} value={planObjective} placeholder="描述目标和交付要求…" onChange={(e) => setPlanObjective(e.target.value)} /></label>
            <div className="room-settings-actions">
              <button type="button" className="bot-secondary-button" onClick={() => setAddingPlan(false)}>取消</button>
              <button type="button" className="bot-primary-button" disabled={localBusy || !planTitle.trim() || !planObjective.trim()} onClick={() => void handleCreatePlan()}>
                保存计划
              </button>
            </div>
          </div>
        )}
        {roomPlans.length === 0 ? (
          <p className="room-members-note">可以把经常重复执行的多角色协作流程存为常用计划，一键发起。</p>
        ) : (
          <div className="room-saved-plans-list">
            {roomPlans.map((plan) => (
              <div key={plan.id} className="room-saved-plan-row">
                <div className="room-saved-plan-copy">
                  <strong>{plan.title}</strong>
                  <small>{plan.objective}</small>
                </div>
                <div className="room-saved-plan-actions">
                  {onRunSavedPlan && (
                    <button
                      type="button"
                      className="bot-secondary-button"
                      disabled={busy || localBusy}
                      onClick={() => void onRunSavedPlan(plan)}
                    >
                      <Play size={12} /> 运行
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-button"
                    disabled={localBusy}
                    title="删除计划"
                    onClick={() => void api.deleteSavedPlan(plan.id).then(() => onPlansChanged?.())}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="room-settings-fields">
        <h3><Plug size={14} /> 能用的连接</h3>
        <div className="room-connectors-list">
          {(() => {
            const browserAllowed = (room.settings?.permissionOverrides?.computer ?? "ask") !== "never";
            return (
              <div className="room-inline-switch-row">
                <div>
                  <strong><Monitor size={13} style={{ verticalAlign: "-2px", marginRight: 5 }} />受控浏览器（browser_control）</strong>
                  <small>允许本群全部可写成员按需调用 Zoo World 受控浏览器（仅只读成员与纯规划轮次除外）</small>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-label="本群受控浏览器开关"
                  aria-checked={browserAllowed}
                  disabled={busy}
                  className={`aster-switch ${browserAllowed ? "is-on" : ""}`}
                  onClick={() => void onSave({ permissionOverrides: { computer: browserAllowed ? "never" : "ask" } })}
                >
                  <span className="aster-switch-thumb" />
                </button>
              </div>
            );
          })()}
          {ROOM_CONNECTORS.map((conn) => {
            const on = enabledConnectors.includes(conn.id);
            return (
              <div key={conn.id} className="room-inline-switch-row">
                <div>
                  <strong>{conn.label}</strong>
                  <small>{conn.desc}</small>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={on}
                  disabled={busy}
                  className={`aster-switch ${on ? "is-on" : ""}`}
                  onClick={() => toggleConnector(conn.id)}
                >
                  <span className="aster-switch-thumb" />
                </button>
              </div>
            );
          })}
        </div>
      </section>

      <section className="room-settings-fields">
        <div className="room-section-header-row">
          <h3><BrainCircuit size={14} /> 群共享记忆 · {roomMemories.length}</h3>
          <button type="button" className="settings-inline-button" onClick={() => setAddingMemory((v) => !v)}>
            <Plus size={13} /> 添加记忆
          </button>
        </div>
        {addingMemory && (
          <div className="custom-skill-form">
            <label>记忆标题<input value={memKey} placeholder="例如：发布分支规范" onChange={(e) => setMemKey(e.target.value)} /></label>
            <label>记忆内容<textarea rows={2} value={memValue} placeholder="所有成员可检索的团队事实或约定…" onChange={(e) => setMemValue(e.target.value)} /></label>
            <div className="room-settings-actions">
              <button type="button" className="bot-secondary-button" onClick={() => setAddingMemory(false)}>取消</button>
              <button type="button" className="bot-primary-button" disabled={localBusy || !memKey.trim() || !memValue.trim()} onClick={() => void handleAddRoomMemory()}>
                保存记忆
              </button>
            </div>
          </div>
        )}
        {roomMemories.length === 0 ? (
          <p className="room-members-note">还没有本群共享记忆。成员通过 memory_propose 提议后也会出现在这里等你审核。</p>
        ) : (
          <div className="room-memories-list">
            {roomMemories.map((mem) => (
              <div key={mem.id} className={`room-memory-row ${mem.status === "proposed" ? "is-proposed" : ""}`}>
                <div className="room-memory-copy">
                  <div className="room-memory-head">
                    <strong>{mem.key}</strong>
                    {mem.status === "proposed" && <span className="perm-override-chip">待确认</span>}
                  </div>
                  <small>{mem.value}</small>
                </div>
                <div className="room-memory-actions">
                  {mem.status === "proposed" ? (
                    <>
                      <button
                        type="button"
                        className="bot-primary-button"
                        disabled={localBusy}
                        onClick={() => void handleDecideMemory(mem.id, "accept")}
                      >
                        <Check size={12} /> 采纳
                      </button>
                      <button
                        type="button"
                        className="bot-secondary-button"
                        disabled={localBusy}
                        onClick={() => void handleDecideMemory(mem.id, "reject")}
                      >
                        拒绝
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="icon-button"
                      disabled={localBusy}
                      title="删除记忆"
                      onClick={() => void api.deleteMemory(mem.id).then(() => onMemoriesChanged?.())}
                    >
                      <Trash2 size={13} />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
