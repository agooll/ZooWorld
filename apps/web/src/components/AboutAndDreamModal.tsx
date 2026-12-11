import {
  Brain,
  Check,
  LoaderCircle,
  Save,
  Sparkles,
  User,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useOverlayLayer } from "../hooks/useOverlayLayer";
import { api, readableError } from "../shared/api";
import type { MemoryDreamKind, MemoryDreamProposal, MemoryDreamRunInfo, UserProfileInfo } from "../shared/types";

const DREAM_KIND_LABEL: Record<MemoryDreamKind, string> = {
  dedupe: "重复去重",
  merge: "相似合并",
  conflict: "同键冲突",
  expire: "疑似过期",
};

const EMPTY_PROFILE: Omit<UserProfileInfo, "updatedAt"> = {
  displayName: "",
  role: "",
  techStack: "",
  communicationStyle: "",
  preferences: "",
  boundaries: "",
};

export interface AboutAndDreamModalProps {
  open: boolean;
  initialTab?: "profile" | "dream";
  initialProfile?: UserProfileInfo | null;
  defaultModel?: string;
  onProfileSaved?: (profile: UserProfileInfo) => void;
  onClose: () => void;
  onNotify?: (msg: string) => void;
}

export function AboutAndDreamModal({
  open,
  initialTab = "profile",
  initialProfile,
  defaultModel = "",
  onProfileSaved,
  onClose,
  onNotify,
}: AboutAndDreamModalProps) {
  const panelRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [tab, setTab] = useState<"profile" | "dream">(initialTab);
  const [form, setForm] = useState<Omit<UserProfileInfo, "updatedAt">>(EMPTY_PROFILE);
  const [updatedAt, setUpdatedAt] = useState(0);
  const [saving, setSaving] = useState(false);

  const [dreams, setDreams] = useState<MemoryDreamProposal[]>([]);
  const [dreamRuns, setDreamRuns] = useState<MemoryDreamRunInfo[]>([]);
  const [dreamFilter, setDreamFilter] = useState<"pending" | "all">("pending");
  const [draftValues, setDraftValues] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [deepDreaming, setDeepDreaming] = useState(false);
  const [creatingIdea, setCreatingIdea] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (open) setTab(initialTab);
  }, [open, initialTab]);

  useOverlayLayer({
    active: open,
    priority: 40,
    containerRef: panelRef,
    initialFocusRef: closeRef,
    trapFocus: true,
    restoreFocus: true,
    onEscape: onClose,
  });

  const loadAll = useCallback(async (filter: "pending" | "all") => {
    setLoading(true);
    setError("");
    try {
      const [profRes, dreamRes, runsRes] = await Promise.all([
        api.userProfile(),
        api.memoryDreams(filter),
        api.listDreamRuns().catch(() => ({ runs: [] })),
      ]);
      const p = profRes.profile ?? initialProfile;
      if (p) {
        setForm({
          displayName: p.displayName ?? "",
          role: p.role ?? "",
          techStack: p.techStack ?? "",
          communicationStyle: p.communicationStyle ?? "",
          preferences: p.preferences ?? "",
          boundaries: p.boundaries ?? "",
        });
        setUpdatedAt(p.updatedAt ?? 0);
      } else {
        setForm(EMPTY_PROFILE);
        setUpdatedAt(0);
      }
      setDreams(dreamRes.dreams ?? []);
      setDreamRuns(runsRes.runs ?? []);
    } catch (err) {
      setError(readableError(err, "加载画像或记忆整理记录失败"));
    } finally {
      setLoading(false);
    }
  }, [initialProfile]);

  useEffect(() => {
    if (open) void loadAll(dreamFilter);
  }, [open, dreamFilter, loadAll]);

  if (!open) return null;

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError("");
    try {
      const res = await api.saveUserProfile(form);
      setUpdatedAt(res.profile.updatedAt);
      onProfileSaved?.(res.profile);
      onNotify?.("「关于我」统一画像已保存，所有伙伴下轮生效");
    } catch (err) {
      setError(readableError(err, "保存画像失败"));
    } finally {
      setSaving(false);
    }
  };

  const handleRunScan = async () => {
    setScanning(true);
    setError("");
    try {
      const res = await api.runMemoryDreams();
      setDreamFilter("pending");
      setDreams(res.dreams ?? []);
      onNotify?.(res.created.length > 0 ? `新发现 ${res.created.length} 条可整理记忆建议` : "扫描完成，暂未发现新的重复或冲突记忆");
    } catch (err) {
      setError(readableError(err, "执行记忆整理扫描失败"));
    } finally {
      setScanning(false);
    }
  };

  const handleRunDeepDream = async () => {
    setDeepDreaming(true);
    setError("");
    try {
      const res = await api.runScheduledDream();
      await loadAll(dreamFilter);
      onNotify?.(res.run?.summary ?? "夜间深度记忆整理已完成");
    } catch (err) {
      setError(readableError(err, "深度记忆整理失败"));
    } finally {
      setDeepDreaming(false);
    }
  };

  const handleCreateRoutineFromIdea = async (idea: MemoryDreamRunInfo["ideas"][number]) => {
    if (!defaultModel) {
      onNotify?.("未检测到可用执行模型，请先在设置中配置模型");
      return;
    }
    setCreatingIdea(idea.title);
    try {
      await api.createRoutine({
        name: idea.title,
        triggerType: "schedule",
        prompt: idea.prompt,
        cron: idea.cron || "0 9 * * *",
        timezone: "Asia/Shanghai",
        model: defaultModel,
        notifyMode: "on_change",
      });
      onNotify?.(`已将「${idea.title}」创建为定时任务`);
    } catch (err) {
      setError(readableError(err, "创建定时任务失败"));
    } finally {
      setCreatingIdea(null);
    }
  };

  const handleResolve = async (item: MemoryDreamProposal, decision: "accept" | "reject") => {
    setBusyId(item.id);
    setError("");
    try {
      const editedValue = draftValues[item.id] ?? item.targetValue;
      await api.resolveMemoryDream(
        item.id,
        decision,
        decision === "accept" && item.kind !== "expire" ? editedValue : undefined,
      );
      setDreams((cur) => (
        dreamFilter === "pending"
          ? cur.filter((d) => d.id !== item.id)
          : cur.map((d) => (d.id === item.id ? { ...d, status: decision === "accept" ? "accepted" : "rejected" } : d))
      ));
      onNotify?.(decision === "accept" ? "已应用记忆整理建议" : "已忽略该建议");
    } catch (err) {
      setError(readableError(err, "处理记忆整理建议失败"));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <section
        ref={panelRef}
        className="modal-card extras-modal about-dream-modal"
        role="dialog"
        aria-modal="true"
        aria-label="关于我与记忆整理"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="modal-head">
          <div className="modal-title-row">
            <Brain size={18} />
            <div>
              <h2>关于我 & 记忆整理</h2>
              <small>统一维护个人画像（全伙伴共享），并定期去重、合并或清理长期记忆</small>
            </div>
          </div>
          <button ref={closeRef} type="button" className="icon-button" aria-label="关闭" onClick={onClose}>
            <X size={18} />
          </button>
        </header>

        <div className="extras-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "profile"}
            className={`extras-tab-btn ${tab === "profile" ? "is-active" : ""}`}
            onClick={() => setTab("profile")}
          >
            <User size={13} /> 关于我（统一画像）
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "dream"}
            className={`extras-tab-btn ${tab === "dream" ? "is-active" : ""}`}
            onClick={() => setTab("dream")}
          >
            <Sparkles size={13} /> 记忆整理 Dream ({dreams.filter((d) => d.status === "pending").length})
          </button>
        </div>

        {error && <div className="extras-error" role="alert">{error}</div>}

        <div className="extras-modal-body">
          {tab === "profile" ? (
            <form className="profile-form" onSubmit={(e) => void handleSaveProfile(e)}>
              <div className="profile-grid">
                <label>
                  <span>称呼</span>
                  <input
                    type="text"
                    value={form.displayName}
                    maxLength={80}
                    placeholder="例如：Eu / 小张"
                    onChange={(e) => setForm((f) => ({ ...f, displayName: e.target.value }))}
                  />
                </label>
                <label>
                  <span>角色 / 背景</span>
                  <input
                    type="text"
                    value={form.role}
                    maxLength={160}
                    placeholder="例如：全栈工程师 / 独立产品开发者"
                    onChange={(e) => setForm((f) => ({ ...f, role: e.target.value }))}
                  />
                </label>
              </div>
              <label>
                <span>常用技术栈与工具</span>
                <input
                  type="text"
                  value={form.techStack}
                  maxLength={400}
                  placeholder="例如：TypeScript, React, Node.js, Windows PowerShell, Obsidian"
                  onChange={(e) => setForm((f) => ({ ...f, techStack: e.target.value }))}
                />
              </label>
              <label>
                <span>沟通风格偏好</span>
                <input
                  type="text"
                  value={form.communicationStyle}
                  maxLength={400}
                  placeholder="例如：结论先行、中文简洁回复、先给方案再动手"
                  onChange={(e) => setForm((f) => ({ ...f, communicationStyle: e.target.value }))}
                />
              </label>
              <label>
                <span>长期习惯与偏好</span>
                <textarea
                  rows={3}
                  value={form.preferences}
                  maxLength={1000}
                  placeholder="例如：优先复用已有组件、代码变更后必跑 typecheck 和单测…"
                  onChange={(e) => setForm((f) => ({ ...f, preferences: e.target.value }))}
                />
              </label>
              <label>
                <span>禁忌与红线</span>
                <textarea
                  rows={2}
                  value={form.boundaries}
                  maxLength={800}
                  placeholder="例如：未经确认禁止发邮件/推送远程分支/删除数据…"
                  onChange={(e) => setForm((f) => ({ ...f, boundaries: e.target.value }))}
                />
              </label>
              <div className="profile-form-foot">
                <small>
                  {updatedAt > 0
                    ? `上次保存：${new Date(updatedAt).toLocaleString("zh-CN")}`
                    : "保存后将自动注入所有伙伴的每轮上下文"}
                </small>
                <button type="submit" className="settings-inline-button is-primary" disabled={saving}>
                  {saving ? <LoaderCircle size={13} className="spin" /> : <Save size={13} />}
                  保存画像
                </button>
              </div>
            </form>
          ) : (
            <div className="dream-sections">
              <div className="digest-toolbar">
                <div className="dream-filter-group">
                  <button
                    type="button"
                    className={`settings-inline-button ${dreamFilter === "pending" ? "is-active" : ""}`}
                    onClick={() => setDreamFilter("pending")}
                  >
                    待审核
                  </button>
                  <button
                    type="button"
                    className={`settings-inline-button ${dreamFilter === "all" ? "is-active" : ""}`}
                    onClick={() => setDreamFilter("all")}
                  >
                    全部历史
                  </button>
                </div>
                <div className="dream-run-actions">
                  <button
                    type="button"
                    className="settings-inline-button"
                    disabled={deepDreaming}
                    onClick={() => void handleRunDeepDream()}
                  >
                    {deepDreaming ? <LoaderCircle size={13} className="spin" /> : <Brain size={13} />}
                    立即整理记忆 (Dream)
                  </button>
                  <button
                    type="button"
                    className="settings-inline-button is-primary"
                    disabled={scanning}
                    onClick={() => void handleRunScan()}
                  >
                    {scanning ? <LoaderCircle size={13} className="spin" /> : <Sparkles size={13} />}
                    立即扫描整理记忆
                  </button>
                </div>
              </div>

              {dreamRuns[0] && (
                <section className="dream-run-card" aria-label="最近记忆整理报告">
                  <header>
                    <strong>最近一次整理报告</strong>
                    <small>{new Date(dreamRuns[0].startedAt).toLocaleString("zh-CN")}</small>
                  </header>
                  <p>{dreamRuns[0].summary ?? `扫描 ${dreamRuns[0].scannedMemories} 条记忆`}</p>
                  {dreamRuns[0].ideas.length > 0 && (
                    <div className="dream-ideas-list">
                      {dreamRuns[0].ideas.map((idea) => (
                        <div key={idea.title} className="dream-idea-row">
                          <div>
                            <strong>{idea.title}</strong>
                            <small>{idea.rationale}（{idea.cron || "0 9 * * *"}）</small>
                          </div>
                          <button
                            type="button"
                            className="settings-inline-button"
                            disabled={creatingIdea === idea.title || !defaultModel}
                            onClick={() => void handleCreateRoutineFromIdea(idea)}
                          >
                            创建为定时任务
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              )}

              {loading && dreams.length === 0 ? (
                <div className="extras-empty"><LoaderCircle size={20} className="spin" /> <span>载入记忆建议…</span></div>
              ) : dreams.length === 0 ? (
                <div className="extras-empty">
                  <Brain size={22} />
                  <span>{dreamFilter === "pending" ? "当前没有待处理的记忆整理建议，点击「立即扫描整理记忆」开始检测。" : "暂无记忆整理历史记录。"}</span>
                </div>
              ) : (
                <div className="dream-list">
                  {dreams.map((item) => {
                    const isPending = item.status === "pending";
                    const editVal = draftValues[item.id] ?? item.targetValue;
                    return (
                      <article key={item.id} className={`dream-card is-${item.kind} is-${item.status}`}>
                        <header className="dream-card-head">
                          <span className={`dream-kind-pill is-${item.kind}`}>{DREAM_KIND_LABEL[item.kind]}</span>
                          <strong>{item.title}</strong>
                          {!isPending && (
                            <span className="dream-status-tag">{item.status === "accepted" ? "已应用" : "已忽略"}</span>
                          )}
                        </header>
                        <p className="dream-reason">{item.reason}</p>
                        {item.sourcePreviews.length > 0 && (
                          <div className="dream-sources">
                            {item.sourcePreviews.map((src) => (
                              <div key={src.id} className="dream-source-row">
                                <code>{src.key}</code>
                                <span>{src.value}</span>
                              </div>
                            ))}
                          </div>
                        )}
                        {item.kind !== "expire" && (
                          <label className="dream-target-box">
                            <span>合并后保留内容（键：<code>{item.targetKey}</code>）</span>
                            <textarea
                              rows={2}
                              value={editVal}
                              disabled={!isPending || busyId === item.id}
                              onChange={(e) => setDraftValues((cur) => ({ ...cur, [item.id]: e.target.value }))}
                            />
                          </label>
                        )}
                        {isPending && (
                          <div className="dream-actions">
                            <button
                              type="button"
                              className="settings-inline-button"
                              disabled={busyId === item.id}
                              onClick={() => void handleResolve(item, "reject")}
                            >
                              <X size={12} /> 忽略
                            </button>
                            <button
                              type="button"
                              className="settings-inline-button is-primary"
                              disabled={busyId === item.id}
                              onClick={() => void handleResolve(item, "accept")}
                            >
                              {busyId === item.id ? <LoaderCircle size={12} className="spin" /> : <Check size={12} />}
                              {item.kind === "expire" ? "确认归档清理" : "批准应用"}
                            </button>
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
