import { Check, LoaderCircle, Plus, Sparkles, Users, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ROOM_TEMPLATES, type RoomTemplateSpec } from "../../../../packages/protocol/src/index.ts";
import { api, readableError } from "../shared/api";
import { useOverlayLayer } from "../hooks/useOverlayLayer";
import type { BotInfo, EngineInfo, RoomInfo, ThreadInfo } from "../shared/types";
import { BotFace } from "./BotFace";
import { displayModelLabel, ensureCoordinatorMember } from "./uiLayout";

export function NewRoomDialog({
  bots,
  engine,
  onCreated,
  onClose,
}: {
  bots: BotInfo[];
  engine?: EngineInfo;
  onCreated: (room: RoomInfo, thread: ThreadInfo, createdBots?: BotInfo[]) => void;
  onClose: () => void;
}) {
  const [mode, setMode] = useState<"template" | "custom">("template");
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(ROOM_TEMPLATES[0]?.id ?? "dev-lite");
  const [templateTitle, setTemplateTitle] = useState<string>(ROOM_TEMPLATES[0]?.title ?? "轻量开发组");
  const [template, setTemplate] = useState<"blank" | "discussion" | "review">("blank");
  const [title, setTitle] = useState("");
  const [coordinator, setCoordinator] = useState(bots[0]?.id ?? "");
  const [memberIds, setMemberIds] = useState<string[]>(bots[0] ? [bots[0].id] : []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dialogRef = useRef<HTMLElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);

  const selectedTemplate: RoomTemplateSpec | undefined = ROOM_TEMPLATES.find((t) => t.id === selectedTemplateId);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const closeSafely = () => {
    if (busy) return;
    onClose();
  };

  useOverlayLayer({
    active: true,
    priority: 30,
    containerRef: dialogRef,
    initialFocusRef: titleInputRef,
    trapFocus: true,
    restoreFocus: true,
    fallbackRestoreSelectors: ["#aster-sidebar .section-add-button", ".mobile-menu-button"],
    onEscape: closeSafely,
  });

  const toggleMember = (botId: string) => {
    setMemberIds((current) => current.includes(botId)
      ? current.filter((id) => id !== botId)
      : [...current, botId]);
  };

  const createFromTemplate = async () => {
    if (!selectedTemplate || busy) return;
    setBusy(true);
    setError("");
    try {
      const { room, thread, createdBots } = await api.createRoom({
        templateId: selectedTemplate.id,
        title: templateTitle.trim() || selectedTemplate.title,
      });
      if (!mountedRef.current) return;
      onCreated(room, thread, createdBots);
    } catch (reason) {
      if (!mountedRef.current) return;
      setError(readableError(reason));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const createCustom = async () => {
    if (!title.trim() || !coordinator || busy) return;
    setBusy(true);
    setError("");
    try {
      const { room, thread } = await api.createRoom({
        title: title.trim(),
        template,
        coordinatorBotId: coordinator,
        memberIds: ensureCoordinatorMember(memberIds, coordinator),
      });
      if (!mountedRef.current) return;
      onCreated(room, thread);
    } catch (reason) {
      if (!mountedRef.current) return;
      setError(readableError(reason));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  return (
    <div
      className="new-room-overlay"
      onPointerDown={(event) => { if (!busy && event.target === event.currentTarget) onClose(); }}
    >
      <section
        ref={dialogRef}
        className="new-room-dialog new-room-dialog-wide"
        role="dialog"
        aria-modal="true"
        aria-label="新建群聊"
        aria-busy={busy}
      >
        <header className="new-room-header">
          <div>
            <h2><Users size={18} /> 新建群聊</h2>
            <p>支持一键创建内置角色协作组（自动复用或补建角色 Bot 并预配权限与公告），或自由组合已有机器人。</p>
          </div>
          <button
            type="button"
            className="icon-button"
            onClick={closeSafely}
            disabled={busy}
            aria-label="关闭新建群聊"
            title={busy ? "正在创建，请稍候" : "关闭"}
          >
            <X size={19} />
          </button>
        </header>

        <div className="new-room-mode-tabs" role="tablist" aria-label="建群方式">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "template"}
            className={mode === "template" ? "is-active" : ""}
            onClick={() => { setMode("template"); setError(""); }}
          >
            <Sparkles size={14} /> 推荐协作模板
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "custom"}
            className={mode === "custom" ? "is-active" : ""}
            onClick={() => { setMode("custom"); setError(""); }}
          >
            <Users size={14} /> 自定义成员建群
          </button>
        </div>

        {mode === "template" ? (
          <form className="new-room-form" onSubmit={(event) => { event.preventDefault(); void createFromTemplate(); }}>
            <div className="room-template-grid">
              {ROOM_TEMPLATES.map((item) => {
                const active = item.id === selectedTemplateId;
                return (
                  <button
                    type="button"
                    key={item.id}
                    className={`room-template-card ${active ? "is-selected" : ""}`}
                    onClick={() => {
                      setSelectedTemplateId(item.id);
                      setTemplateTitle(item.title);
                      setError("");
                    }}
                  >
                    <div className="room-template-head">
                      <strong>{item.title}</strong>
                      <span className="room-template-badge">{item.badge}</span>
                      {active && <Check size={14} className="room-template-check" />}
                    </div>
                    <p>{item.summary}</p>
                    <div className="room-template-roles">
                      {item.roles.map((role) => (
                        <span key={role.key} className="room-template-role-pill">
                          <BotFace avatar={role.avatar} mood="rest" />
                          <span>{role.name}</span>
                          {role.role === "coordinator" && <small>统筹</small>}
                        </span>
                      ))}
                    </div>
                    <small className="room-template-meta">
                      自动来回上限 {item.autoRoundLimit} 次 · 群独立文件夹 · 独立权限矩阵
                    </small>
                  </button>
                );
              })}
            </div>

            <label>
              群名称
              <input
                ref={titleInputRef}
                value={templateTitle}
                onChange={(event) => setTemplateTitle(event.target.value)}
                disabled={busy}
                required
                maxLength={100}
                placeholder={selectedTemplate?.title ?? "轻量开发组"}
              />
            </label>

            {error && <div className="new-room-error" role="alert">{error}</div>}
            <footer className="new-room-actions">
              <button type="button" className="bot-secondary-button" onClick={closeSafely} disabled={busy}>取消</button>
              <button type="submit" className="bot-primary-button" disabled={busy || !selectedTemplate}>
                {busy ? <LoaderCircle className="spin" size={16} /> : <Plus size={16} />}
                {busy ? "创建中…" : `创建「${templateTitle.trim() || selectedTemplate?.title || "群聊"}」`}
              </button>
            </footer>
          </form>
        ) : bots.length === 0 ? (
          <div className="new-room-empty">
            <Users size={20} />
            <span>还没有机器人，先到「机器人」面板创建一个，或直接使用上方推荐协作模板。</span>
          </div>
        ) : (
          <form className="new-room-form" onSubmit={(event) => { event.preventDefault(); void createCustom(); }}>
            <label>预设模式<select value={template} disabled={busy} onChange={(event) => {
              const next = event.target.value;
              setTemplate(next === "discussion" || next === "review" ? next : "blank");
            }}>
              <option value="blank">空白群 · 仅人工 @ 触发</option>
              <option value="discussion">讨论群 · 默认 2 次自动来回</option>
              <option value="review">评审群 · 成员默认只读</option>
            </select></label>
            <label>
              群名称
              <input
                ref={titleInputRef}
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                disabled={busy}
                required
                maxLength={100}
                placeholder="例如：发布协作组"
              />
            </label>
            <label>
              统筹（协调者）
              <select
                value={coordinator}
                disabled={busy}
                onChange={(event) => {
                  const next = event.target.value;
                  setCoordinator(next);
                  setMemberIds((current) => current.includes(next) ? current : [next, ...current]);
                }}
              >
                {bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
              </select>
            </label>
            <fieldset className="new-room-members">
              <legend>初始成员（统筹自动加入）</legend>
              {bots.map((bot) => (
                <label key={bot.id} className="new-room-member">
                  <input
                    type="checkbox"
                    checked={memberIds.includes(bot.id) || bot.id === coordinator}
                    disabled={busy || bot.id === coordinator}
                    onChange={() => toggleMember(bot.id)}
                  />
                  <span className="new-room-member-avatar" aria-hidden="true">
                    <BotFace avatar={bot.avatar} mood="rest" />
                  </span>
                  <span className="new-room-member-copy">
                    <strong>{bot.name}</strong>
                    <small>{bot.roleDescription || displayModelLabel(bot.model, engine?.models)}</small>
                  </span>
                </label>
              ))}
            </fieldset>
            {error && <div className="new-room-error" role="alert">{error}</div>}
            <footer className="new-room-actions">
              <button type="button" className="bot-secondary-button" onClick={closeSafely} disabled={busy}>取消</button>
              <button type="submit" className="bot-primary-button" disabled={busy || !title.trim() || !coordinator}>
                {busy ? <LoaderCircle className="spin" size={16} /> : <Plus size={16} />}
                {busy ? "创建群聊" : "创建群聊"}
              </button>
            </footer>
          </form>
        )}
      </section>
    </div>
  );
}
