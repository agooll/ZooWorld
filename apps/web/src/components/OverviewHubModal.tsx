import {
  Activity,
  AlertTriangle,
  Brain,
  CheckCircle2,
  Clock,
  LayoutGrid,
  LoaderCircle,
  PauseCircle,
  RefreshCw,
  Sparkles,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useOverlayLayer } from "../hooks/useOverlayLayer";
import { api, readableError } from "../shared/api";
import { confirmAction } from "../shared/confirmDialog";
import type { AwayDigestReport, OverviewHubSnapshot } from "../shared/types";

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

export interface OverviewHubModalProps {
  open: boolean;
  initialTab?: "overview" | "digest";
  onClose: () => void;
  onSelectThread: (threadId: string) => void;
  onOpenAboutDream?: () => void;
  onOpenPinnedApps?: () => void;
  onNotify?: (msg: string) => void;
}

export function OverviewHubModal({
  open,
  initialTab = "overview",
  onClose,
  onSelectThread,
  onOpenAboutDream,
  onOpenPinnedApps,
  onNotify,
}: OverviewHubModalProps) {
  const panelRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [tab, setTab] = useState<"overview" | "digest">(initialTab);
  const [overview, setOverview] = useState<OverviewHubSnapshot | null>(null);
  const [digests, setDigests] = useState<AwayDigestReport[]>([]);
  const [dailyBrief, setDailyBrief] = useState<{ title: string; generatedAt: number; summary: string; markdown: string; isEmpty: boolean } | null>(null);
  const [hours, setHours] = useState(24);
  const [loading, setLoading] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [sendingBrief, setSendingBrief] = useState(false);
  const [pausing, setPausing] = useState(false);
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

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [ov, dg, db] = await Promise.all([
        api.overviewHub(),
        api.awayDigests(),
        api.getDailyBrief(hours).catch(() => ({ brief: null })),
      ]);
      setOverview(ov.overview);
      setDigests(dg.digests ?? []);
      setDailyBrief(db.brief);
    } catch (err) {
      setError(readableError(err, "加载总览数据失败"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  if (!open) return null;

  const handleGenerateDigest = async () => {
    setGenerating(true);
    setError("");
    try {
      const res = await api.generateAwayDigest(hours);
      setDigests((cur) => [res.digest, ...cur.filter((d) => d.id !== res.digest.id)].slice(0, 12));
      setOverview((cur) => (cur ? { ...cur, latestDigest: res.digest } : cur));
      setTab("digest");
      onNotify?.("已生成最新离开摘要");
    } catch (err) {
      setError(readableError(err, "生成离开摘要失败"));
    } finally {
      setGenerating(false);
    }
  };

  const handleSendDailyBrief = async () => {
    setSendingBrief(true);
    setError("");
    try {
      const res = await api.sendDailyBrief();
      const refreshed = await api.getDailyBrief(hours).catch(() => ({ brief: dailyBrief }));
      if (refreshed.brief) setDailyBrief(refreshed.brief);
      const ch = res.deliveredChannels?.length ? `（已同步投递：${res.deliveredChannels.join("、")}）` : "（已推送到桌面通知）";
      onNotify?.(`每日简报已发送${ch}`);
    } catch (err) {
      setError(readableError(err, "推送每日简报失败"));
    } finally {
      setSendingBrief(false);
    }
  };

  const handlePauseAll = async () => {
    const ok = await confirmAction({
      title: "一键暂停全部后台任务",
      message: "确认暂停所有已启用的定时任务与群聊自动协作？",
      detail: "你可以随时在定时任务或群聊顶部重新恢复。",
      confirmLabel: "全部暂停",
      tone: "danger",
    });
    if (!ok) return;
    setPausing(true);
    setError("");
    try {
      const res = await api.pauseAllBackground();
      onNotify?.(
        `已暂停 ${res.routinesPaused ?? 0} 个定时任务、${res.roomsPaused ?? 0} 个群聊`,
      );
      await load();
    } catch (err) {
      setError(readableError(err, "暂停后台任务失败"));
    } finally {
      setPausing(false);
    }
  };

  const jumpThread = (threadId: string) => {
    onClose();
    onSelectThread(threadId);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <section
        ref={panelRef}
        className="modal-card extras-modal overview-hub-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Always-On 总览中心与离开摘要"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="modal-head">
          <div className="modal-title-row">
            <Activity size={18} />
            <div>
              <h2>总览中心</h2>
              <small>实时查看活跃伙伴、24 小时消耗、待处理事项与离开摘要</small>
            </div>
          </div>
          <div className="modal-head-actions">
            <button type="button" className="settings-inline-button" disabled={loading} onClick={() => void load()}>
              <RefreshCw size={13} className={loading ? "spin" : ""} /> 刷新
            </button>
            <button ref={closeRef} type="button" className="icon-button" aria-label="关闭" onClick={onClose}>
              <X size={18} />
            </button>
          </div>
        </header>

        <div className="extras-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "overview"}
            className={`extras-tab-btn ${tab === "overview" ? "is-active" : ""}`}
            onClick={() => setTab("overview")}
          >
            <Activity size={13} /> 运行总览
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "digest"}
            className={`extras-tab-btn ${tab === "digest" ? "is-active" : ""}`}
            onClick={() => setTab("digest")}
          >
            <Sparkles size={13} /> 离开摘要 ({digests.length})
          </button>
        </div>

        {error && <div className="extras-error" role="alert">{error}</div>}

        <div className="extras-modal-body">
          {loading && !overview ? (
            <div className="extras-empty"><LoaderCircle size={20} className="spin" /> <span>正在汇总工作区状态…</span></div>
          ) : tab === "overview" && overview ? (
            <div className="hub-sections">
              <div className="hub-top-bar">
                <span className={`hub-daemon-pill ${overview.onlineDaemons > 0 ? "is-online" : "is-offline"}`}>
                  <span className="hub-dot" />
                  {overview.onlineDaemons > 0 ? `${overview.onlineDaemons} 台执行端在线` : "本地执行端离线"}
                </span>
                <div className="hub-top-actions">
                  <button
                    type="button"
                    className="settings-inline-button"
                    disabled={generating}
                    onClick={() => void handleGenerateDigest()}
                  >
                    {generating ? <LoaderCircle size={13} className="spin" /> : <Sparkles size={13} />}
                    生成离开摘要
                  </button>
                  <button
                    type="button"
                    className="settings-inline-button is-danger"
                    disabled={pausing}
                    onClick={() => void handlePauseAll()}
                  >
                    {pausing ? <LoaderCircle size={13} className="spin" /> : <PauseCircle size={13} />}
                    一键暂停全部后台任务
                  </button>
                </div>
              </div>

              <div className="hub-kpi-grid">
                <div className="hub-kpi-card">
                  <span>24h 完成轮次</span>
                  <strong>{overview.stats24h.completedTurns}</strong>
                </div>
                <div className="hub-kpi-card">
                  <span>24h 失败 / 兜底</span>
                  <strong>{overview.stats24h.failedTurns} / {overview.stats24h.fallbackTurns}</strong>
                </div>
                <div className="hub-kpi-card">
                  <span>24h 定时执行</span>
                  <strong>{overview.stats24h.routineRuns}</strong>
                </div>
                <div className="hub-kpi-card">
                  <span>24h Tokens (入/出)</span>
                  <strong>{formatTokens(overview.stats24h.inputTokens)} / {formatTokens(overview.stats24h.outputTokens)}</strong>
                </div>
              </div>

              <div className="hub-pending-strip">
                <span className={`hub-chip ${overview.pending.approvals > 0 ? "is-warn" : ""}`}>
                  待审批 {overview.pending.approvals}
                </span>
                <span className={`hub-chip ${overview.pending.questions > 0 ? "is-warn" : ""}`}>
                  待答提问卡 {overview.pending.questions}
                </span>
                <span className={`hub-chip ${overview.pending.proposedMemories > 0 ? "is-info" : ""}`}>
                  待审记忆 {overview.pending.proposedMemories}
                </span>
                <button
                  type="button"
                  className={`hub-chip is-btn ${overview.pending.memoryDreams > 0 ? "is-info" : ""}`}
                  onClick={() => { onClose(); onOpenAboutDream?.(); }}
                >
                  <Brain size={12} /> 记忆整理 {overview.pending.memoryDreams}
                </button>
                <span className={`hub-chip ${overview.pending.attentionGoals > 0 ? "is-warn" : ""}`}>
                  关注目标 {overview.pending.attentionGoals}
                </span>
                <button
                  type="button"
                  className="hub-chip is-btn"
                  onClick={() => { onClose(); onOpenPinnedApps?.(); }}
                >
                  <LayoutGrid size={12} /> 小应用 {overview.pinnedAppsCount}
                </button>
                <span className="hub-chip">定时任务 {overview.activeRoutines}</span>
                <span className="hub-chip">活跃群聊 {overview.activeRooms}</span>
              </div>

              <section className="hub-block">
                <h3>进行中 / 排队任务 ({overview.activeTurns.length})</h3>
                {overview.activeTurns.length === 0 ? (
                  <p className="hub-muted">当前没有正在运行的伙伴轮次。</p>
                ) : (
                  <div className="hub-turn-list">
                    {overview.activeTurns.map((t) => (
                      <button
                        key={t.turnId}
                        type="button"
                        className="hub-turn-row"
                        onClick={() => jumpThread(t.threadId)}
                      >
                        <div className="hub-turn-main">
                          <strong>{t.threadTitle || "未命名会话"}</strong>
                          <small>{t.botName}{t.model ? ` · ${t.model}` : ""}</small>
                        </div>
                        <span className={`hub-turn-status is-${t.status}`}>{t.status}</span>
                      </button>
                    ))}
                  </div>
                )}
              </section>

              {overview.latestDigest && (
                <section className="hub-block">
                  <div className="hub-block-head">
                    <h3>最近一次离开摘要</h3>
                    <small>{formatTime(overview.latestDigest.generatedAt)}</small>
                  </div>
                  <p className="hub-digest-summary">{overview.latestDigest.summaryText}</p>
                </section>
              )}
            </div>
          ) : (
            <div className="digest-sections">
              {dailyBrief && (
                <section className="dream-run-card" aria-label="今日工作简报">
                  <header>
                    <strong>{dailyBrief.title}</strong>
                    <button
                      type="button"
                      className="settings-inline-button is-primary"
                      disabled={sendingBrief}
                      onClick={() => void handleSendDailyBrief()}
                    >
                      {sendingBrief ? <LoaderCircle size={12} className="spin" /> : <Sparkles size={12} />}
                      立即推送每日简报（桌面/IM）
                    </button>
                  </header>
                  <p>{dailyBrief.summary}</p>
                  {dailyBrief.markdown && (
                    <details className="context-compaction-history">
                      <summary>展开今日简报明细</summary>
                      <pre>{dailyBrief.markdown}</pre>
                    </details>
                  )}
                </section>
              )}
              <div className="digest-toolbar">
                <label className="digest-range-label">
                  <Clock size={13} /> 统计范围：
                  <select value={hours} onChange={(e) => setHours(Number(e.target.value))}>
                    <option value={6}>最近 6 小时</option>
                    <option value={12}>最近 12 小时</option>
                    <option value={24}>最近 24 小时</option>
                    <option value={72}>最近 3 天</option>
                  </select>
                </label>
                <button
                  type="button"
                  className="settings-inline-button is-primary"
                  disabled={generating}
                  onClick={() => void handleGenerateDigest()}
                >
                  {generating ? <LoaderCircle size={13} className="spin" /> : <Sparkles size={13} />}
                  立即生成离开摘要
                </button>
              </div>
              {digests.length === 0 ? (
                <div className="extras-empty">
                  <Sparkles size={22} />
                  <span>还没有生成过离开摘要，点击右上角即可汇总近期进展与待办。</span>
                </div>
              ) : (
                <div className="digest-list">
                  {digests.map((d) => (
                    <article key={d.id} className="digest-card">
                      <header className="digest-card-head">
                        <strong>{formatTime(d.generatedAt)} 生成</strong>
                        <span>
                          完成 {d.completedTurns} · 失败 {d.failedTurns} · 定时 {d.routineRuns} · 待审 {d.pendingApprovals}
                        </span>
                      </header>
                      <p className="hub-digest-summary">{d.summaryText}</p>
                      {d.highlights.length > 0 && (
                        <div className="digest-highlights">
                          {d.highlights.map((h, i) => (
                            <div key={i} className={`digest-hl is-${h.kind}`}>
                              {h.kind === "failed" || h.kind === "approval"
                                ? <AlertTriangle size={12} />
                                : <CheckCircle2 size={12} />}
                              <span className="digest-hl-body">
                                <strong>{h.title}</strong>
                                {h.detail && <small>{h.detail}</small>}
                              </span>
                              {h.threadId && (
                                <button
                                  type="button"
                                  className="settings-inline-button"
                                  onClick={() => jumpThread(h.threadId!)}
                                >
                                  查看
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </article>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
