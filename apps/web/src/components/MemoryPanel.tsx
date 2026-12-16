import { useEffect, useState } from "react";
import { BrainCircuit, Check, Pencil, RefreshCw, Trash2, Users, X } from "lucide-react";
import { api, readableError } from "../shared/api";
import { confirmAction } from "../shared/confirmDialog";
import type { BotInfo, MemoryInfo, RoomInfo } from "../shared/types";
import { mergeProposedMemories } from "./uiLayout";

export function MemoryPanel({
  memories,
  threadId,
  botId,
  rooms,
  bots,
  activeRoomId,
  deletedMemoryIds,
  onChange,
  onDelete,
  onClose,
}: {
  memories: MemoryInfo[];
  threadId: string | null;
  botId: string;
  rooms: RoomInfo[];
  bots: BotInfo[];
  activeRoomId?: string;
  /** 跨标签经 SSE memory.deleted 删除的记忆；打开中的面板快照需立即剔除。 */
  deletedMemoryIds?: string[];
  onChange: (memory: MemoryInfo) => void;
  onDelete: (memoryId: string) => void;
  onClose: () => void;
}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [proposed, setProposed] = useState<MemoryInfo[]>([]);
  const [managed, setManaged] = useState<MemoryInfo[]>([]);
  const [proposedError, setProposedError] = useState("");
  const [editing, setEditing] = useState<MemoryInfo | null>(null);
  const [superseding, setSuperseding] = useState<MemoryInfo | null>(null);
  const [keyValue, setKeyValue] = useState("");
  const [content, setContent] = useState("");
  const [scope, setScope] = useState<"user" | "global" | "thread" | "room">(activeRoomId?"room":threadId?"thread":"global");
  const [roomId, setRoomId] = useState(activeRoomId ?? rooms[0]?.id ?? "");
  useEffect(()=>{setScope(activeRoomId?"room":threadId?"thread":"global");setRoomId(activeRoomId??rooms[0]?.id??"");},[activeRoomId,threadId]);
  const roomName = new Map(rooms.map((room) => [room.id, room.title]));
  const botName = new Map(bots.map((item) => [item.id, item.name]));
  /**
   * 管理视图必须能在刷新/重开面板后恢复待确认团队事实。
   * 之前只在创建当刻靠 SSE 出现；执行注入仍然只走 accepted（服务端 memoriesForThread）。
   */
  useEffect(() => {
    let alive = true;
    void Promise.all([api.proposedMemories(), api.memories()])
      .then(([proposedResponse, managedResponse]) => {
        if (!alive) return;
        setProposed(proposedResponse.memories);
        // 管理列表必须能看到已拒绝/已替代历史；执行注入仍只走 accepted。
        setManaged(managedResponse.memories);
        setProposedError("");
      })
      .catch((reason) => {
        if (alive) setProposedError(readableError(reason, "待确认记忆载入失败。"));
      });
    return () => { alive = false; };
  }, []);

  const reset = () => {
    setEditing(null);
    setSuperseding(null);
    setKeyValue("");
    setContent("");
    setScope(activeRoomId?"room":threadId?"thread":"global");
  };

  const save = async () => {
    if (!keyValue.trim() || !content.trim()) return;
    setBusy(true);
    setError("");
    try {
      if (superseding) {
        const { memory, superseded } = await api.supersedeMemory(superseding.id, { value: content.trim() });
        onChange(superseded);
        onChange(memory);
      } else if (editing) {
        const { memory } = await api.updateMemory(editing.id, { key: keyValue.trim(), value: content.trim() });
        onChange(memory);
      } else {
        if (scope === "thread" && !threadId) throw new Error("线程记忆需要先选择会话");
        if (scope === "room" && !roomId) throw new Error("团队事实需要先选择房间");
        const { memory } = await api.createMemory({
          scope,
          // 线程/房间记忆绑定当前会话；服务端会再次校验归属与成员关系。
          ...(threadId && (scope!=="room" || activeRoomId===roomId) ? { threadId } : {}),
          ...(scope === "room" ? { roomId } : {}),
          key: keyValue.trim(),
          value: content.trim(),
        });
        onChange(memory);
      }
      reset();
    } catch (reason) {
      setError(readableError(reason));
    } finally {
      setBusy(false);
    }
  };

  const decide = async (memory: MemoryInfo, decision: "accept" | "reject") => {
    setBusy(true);
    setError("");
    try {
      const { memory: updated } = await api.decideMemory(memory.id, decision);
      setProposed((current) => current.filter((item) => item.id !== memory.id));
      onChange(updated);
    } catch (reason) {
      setError(readableError(reason));
    } finally {
      setBusy(false);
    }
  };

  // 本地拉取的 proposed 与 SSE/父级状态合并：父级最新状态优先，别处确认/拒绝后不残留。
  const deletedIds = new Set(deletedMemoryIds ?? []);
  const proposedList = mergeProposedMemories(proposed, memories, deletedIds);
  // 管理面板不能借“全量管理”看到其他机器人的私有记忆；只展示当前上下文可归属的记忆。
  const visibleForContext = (memory: MemoryInfo): boolean => {
    if (memory.scope === "user") return true;
    if (memory.scope === "room") {
      if (activeRoomId) return memory.roomId === activeRoomId;
      return scope==="room" && memory.roomId===roomId && rooms.some(room=>room.id===roomId&&room.members.some(member=>member.botId===botId&&!member.removedAt));
    }
    if (memory.botId !== botId) return false;
    if (memory.scope === "thread") return Boolean(threadId) && memory.threadId === threadId;
    return memory.scope === "global";
  };
  const scopedProposals = proposedList.filter(visibleForContext);
  const personalProposals = scopedProposals.filter((memory) => memory.scope !== "room");
  const teamProposals = scopedProposals.filter((memory) => memory.scope === "room");
  const allMemories = (() => {
    const byId = new Map<string, MemoryInfo>();
    for (const memory of managed) {
      if (!deletedIds.has(memory.id) && visibleForContext(memory)) byId.set(memory.id, memory);
    }
    // 父级/SSE 的最新状态覆盖本地管理快照。
    for (const memory of memories) {
      if (!deletedIds.has(memory.id) && visibleForContext(memory)) byId.set(memory.id, memory);
    }
    return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  })();
  const statusLabel = (status: MemoryInfo["status"]): string =>
    status === "proposed" ? "待确认"
      : status === "rejected" ? "已拒绝"
        : status === "superseded" ? "已替代"
          : "已采纳";
  const renderProposal = (memory: MemoryInfo) => (
    <article key={memory.id} className="memory-proposal">
      <header>
        <strong>{memory.key}</strong>
        <span className="memory-scope">
          {memory.scope === "room"
            ? `房间 ${roomName.get(memory.roomId ?? "") ?? memory.roomId?.slice(0, 8)}`
            : memory.scope === "user"
              ? "用户共享（所有伙伴可见）"
              : memory.scope === "global"
                ? "当前伙伴全局"
                : "个人会话"}
        </span>
      </header>
      <p>{memory.value}</p>
      <small>
        {memory.scope === "room" ? "提议" : "归属"}：{botName.get(memory.proposedByBotId ?? "") ?? botName.get(memory.botId) ?? memory.botId.slice(0, 8)}
        {" · "}{new Date(memory.createdAt).toLocaleString("zh-CN")}
        {" · 仅管理视图可见，未确认不注入"}
      </small>
      <div className="goal-actions">
        <button type="button" disabled={busy} onClick={() => void decide(memory, "accept")}><Check size={13} /> 确认采纳</button>
        <button type="button" disabled={busy} onClick={() => void decide(memory, "reject")}><X size={13} /> 拒绝</button>
      </div>
    </article>
  );

  return (
    <div className="routine-overlay" onClick={onClose}>
      <section className="routine-panel memory-panel" role="dialog" aria-modal="true" aria-label="长期记忆" onClick={(event) => event.stopPropagation()}>
        <header>
          <div>
            <h2>长期记忆{botName.get(botId) ? ` · ${botName.get(botId)}` : ""}</h2>
            <p>无冲突的有效记忆自动采纳；冲突或缺少共享证据才需确认。群聊、会话、伙伴及用户共享记忆独立保存与召回。</p>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="关闭记忆面板" title="关闭"><X size={20} /></button>
        </header>

        {error && <p role="alert" className="routine-error">{error}</p>}
        {proposedError && <p role="status" className="memory-proposal-note">{proposedError}</p>}

        <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <h3>{superseding ? "替代记忆（保持同 key）" : editing ? "纠正记忆" : "新增记忆"}</h3>
          {!editing && !superseding && (
            <div className="routine-fields">
              <label>范围<select value={scope} onChange={(event) => setScope(event.target.value as "user" | "global" | "thread" | "room")}>
                {!activeRoomId && <option value="user">用户共享（所有伙伴可见）</option>}
                <option value="thread">当前会话</option>
                {!activeRoomId && <option value="global">仅当前伙伴</option>}
                <option value="room">团队事实（房间）</option>
              </select></label>
              {scope === "room" && (
                <label>房间<select value={roomId} onChange={(event) => setRoomId(event.target.value)}>
                  {rooms.filter(room=>!activeRoomId||room.id===activeRoomId).map((room) => <option key={room.id} value={room.id}>{room.title}</option>)}
                </select></label>
              )}
            </div>
          )}
          <label>标题<input value={keyValue} onChange={(event) => setKeyValue(event.target.value)} required maxLength={100} disabled={Boolean(superseding)} placeholder="例如：常用工作目录" /></label>
          <label>内容<textarea value={content} onChange={(event) => setContent(event.target.value)} required maxLength={4000} placeholder="例如：D:\work\project" /></label>
          <div className="goal-actions">
            <button type="submit" disabled={busy || !content.trim() || (!superseding && !keyValue.trim())}>{busy ? "保存中…" : superseding ? "保存替代" : editing ? "保存纠正" : "记住"}</button>
            {(editing || superseding) && <button type="button" onClick={reset}>取消</button>}
          </div>
        </form>

        {scopedProposals.length > 0 && (          <div className="memory-proposals">
            <h3><Users size={15} /> 待确认记忆冲突与共享提议</h3>
            <p>这些内容由机器人提出，未确认前不会进入任何机器人的执行上下文。</p>
            {personalProposals.length > 0 && <h4>个人与共享记忆提议</h4>}
            {personalProposals.map(renderProposal)}
            {teamProposals.length > 0 && <h4>团队事实提议（房间）</h4>}
            {teamProposals.map(renderProposal)}
          </div>
        )}

        <div className="memory-list">
          {allMemories.length === 0 && <p>还没有长期记忆。</p>}
          {allMemories.map((memory) => (
            <article key={memory.id}>
              <header>
                <strong><BrainCircuit size={14} /> {memory.key}</strong>
                <span className="memory-scope">
                  {memory.scope === "thread"
                    ? `会话 ${memory.threadId?.slice(0, 8) ?? ""}`
                    : memory.scope === "room"
                      ? `房间 ${roomName.get(memory.roomId ?? "") ?? memory.roomId?.slice(0, 8) ?? ""}`
                      : memory.scope === "user"
                        ? "用户共享"
                        : "伙伴全局"}
                  {" · "}{memory.archivedAt ? "已隔离（来源待确认）" : statusLabel(memory.status)}
                </span>
              </header>
              <p>{memory.value}</p>
              {memory.status === "superseded" && (
                <small>已被新版本替代{memory.supersededBy ? `（${memory.supersededBy.slice(0, 8)}）` : ""}；不会再注入执行上下文。</small>
              )}
              <small>来源：{memory.source} · 更新：{new Date(memory.updatedAt).toLocaleString("zh-CN")} · 置信度 {memory.confidence.toFixed(2)}</small>
              <div className="goal-actions">
                {memory.archivedAt && <small>旧版本可能跨作用域保存此记忆，原文已保留但不参与召回。确认来源后可手动在正确范围新建。</small>}
                {!memory.archivedAt && memory.status !== "superseded" && (
                  <button type="button" onClick={() => { setEditing(memory); setSuperseding(null); setKeyValue(memory.key); setContent(memory.value); }}><Pencil size={13} /> 编辑</button>
                )}
                {!memory.archivedAt && memory.status === "accepted" && (
                  <button type="button" onClick={() => { setSuperseding(memory); setEditing(null); setKeyValue(memory.key); setContent(memory.value); }}><RefreshCw size={13} /> 替代</button>
                )}
                <button type="button" onClick={() => {
                  void (async () => {
                    const ok = await confirmAction({
                      title: "删除记忆条目",
                      message: `确定删除长期记忆「${memory.key}」？`,
                      detail: "删除后该记忆将立即停止注入后续对话上下文。",
                      confirmLabel: "删除记忆",
                      tone: "danger",
                    });
                    if (!ok) return;
                    setBusy(true);
                    try {
                      await api.deleteMemory(memory.id);
                      setManaged((current) => current.filter((item) => item.id !== memory.id));
                      // 待确认提议也有删除入口；只清 managed 会让顶部卡片残留并在确认时 404。
                      setProposed((current) => current.filter((item) => item.id !== memory.id));
                      if (editing?.id === memory.id || superseding?.id === memory.id) reset();
                      onDelete(memory.id);
                    } catch (reason) {
                      setError(readableError(reason));
                    } finally {
                      setBusy(false);
                    }
                  })();
                }}><Trash2 size={13} /> 删除</button>
              </div>
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}
