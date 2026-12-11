import { AlertTriangle, BrainCircuit, Check, Inbox, LoaderCircle, RefreshCw, ShieldAlert, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, readableError } from "../shared/api";
import { useOverlayLayer } from "../hooks/useOverlayLayer";
import type { ApprovalDecision, ApprovalGrantScope, ApprovalInfo, BotInfo, GoalInfo, InboxData, MemoryInfo, ThreadInfo } from "../shared/types";

interface InboxPanelProps {
  threads: ThreadInfo[];
  bots: BotInfo[];
  onSelectThread: (threadId: string) => void;
  onOpenGoals: (goal: GoalInfo) => void;
  onOpenMemories: () => void;
  onApprovalDecision: (approval: ApprovalInfo, decision: ApprovalDecision, grantScope?: ApprovalGrantScope) => Promise<void>;
  onChanged: () => void;
  onClose: () => void;
}

const goalStatusText: Record<string, string> = {
  blocked: "已阻塞",
  waiting_approval: "待审批",
  waiting_review: "待验收",
  waiting_daemon: "等待执行端",
  planning: "规划中",
  running: "运行中",
};

const scopeText: Record<string, string> = {
  user: "用户共享",
  global: "全局记忆",
  room: "房间共享",
  thread: "本会话",
};

export function InboxPanel({
  threads,
  bots,
  onSelectThread,
  onOpenGoals,
  onOpenMemories,
  onApprovalDecision,
  onChanged,
  onClose,
}: InboxPanelProps) {
  const panelRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(true);

  const [data, setData] = useState<InboxData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  useOverlayLayer({
    active: true,
    priority: 30,
    containerRef: panelRef,
    initialFocusRef: closeRef,
    trapFocus: true,
    restoreFocus: true,
    fallbackRestoreSelectors: [".sidebar-inbox-button", ".mobile-menu-button"],
    onEscape: onClose,
  });

  const refresh = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const next = await api.inbox();
      if (mountedRef.current) setData(next);
    } catch (err) {
      if (mountedRef.current) setError(readableError(err, "读取收件箱失败，请重试。"));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void refresh();
    return () => {
      mountedRef.current = false;
    };
  }, [refresh]);

  const threadTitle = (threadId: string | undefined) =>
    threads.find((item) => item.id === threadId)?.title || "关联会话";

  const botName = (botId: string | undefined) =>
    bots.find((item) => item.id === botId)?.name || "机器人";

  const handleApproval = async (approval: ApprovalInfo, decision: ApprovalDecision) => {
    if (busyId) return;
    setBusyId(approval.id);
    setError("");
    try {
      await onApprovalDecision(approval, decision);
      await refresh();
      onChanged();
    } catch (err) {
      if (mountedRef.current) setError(readableError(err, "处理审批失败。"));
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const handleMemory = async (memory: MemoryInfo, decision: "accept" | "reject") => {
    if (busyId) return;
    setBusyId(memory.id);
    setError("");
    try {
      await api.decideMemory(memory.id, decision);
      await refresh();
      onChanged();
    } catch (err) {
      if (mountedRef.current) setError(readableError(err, "处理记忆提议失败。"));
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const totalCount = data
    ? data.pendingApprovals.length + data.proposedMemories.length + data.attentionGoals.length
    : 0;

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section ref={panelRef} className="inbox-panel" role="dialog" aria-modal="true" aria-label="全局收件箱">
        <header className="inbox-heading">
          <div>
            <span className="approval-eyebrow">跨会话汇总</span>
            <h2><Inbox size={18} /> 全局收件箱{data ? ` · ${totalCount}` : ""}</h2>
            <p>集中处理待审批操作、待确认记忆提议与受阻/待验收目标。</p>
          </div>
          <div className="inbox-heading-actions">
            <button
              type="button"
              className="icon-button"
              onClick={() => void refresh()}
              disabled={loading || busyId !== null}
              aria-label="刷新收件箱"
              title="刷新收件箱"
            >
              <RefreshCw size={16} className={loading ? "spin" : ""} />
            </button>
            <button ref={closeRef} type="button" className="icon-button" onClick={onClose} aria-label="关闭收件箱">
              <X size={18} />
            </button>
          </div>
        </header>

        {error && (
          <div className="inbox-error" role="alert">
            <span>{error}</span>
            <button type="button" onClick={() => void refresh()}>重试</button>
          </div>
        )}

        <div className="inbox-body">
          {loading && !data ? (
            <div className="approvals-empty"><LoaderCircle className="spin" size={18} /> 正在汇总待办…</div>
          ) : data && totalCount === 0 ? (
            <div className="approvals-empty">当前没有跨会话待审批、待确认记忆或异常目标。</div>
          ) : data ? (
            <>
              <section className="inbox-section" aria-label="待审批">
                <h3><ShieldAlert size={15} /> 待审批 ({data.pendingApprovals.length})</h3>
                {data.pendingApprovals.length === 0 ? (
                  <p className="inbox-section-empty">暂无待审批操作。</p>
                ) : (
                  <ul className="inbox-list">
                    {data.pendingApprovals.map((approval) => (
                      <li key={approval.id} className="inbox-item">
                        <div className="inbox-item-main">
                          <div className="inbox-item-head">
                            <strong>{approval.tool}</strong>
                            <span className="inbox-pill">{threadTitle(approval.parentThreadId ?? approval.threadId)}</span>
                          </div>
                          <p className="inbox-item-summary">{approval.summary}</p>
                        </div>
                        <div className="inbox-item-actions">
                          <button
                            type="button"
                            className="inbox-btn-primary"
                            disabled={busyId !== null}
                            onClick={() => void handleApproval(approval, "allow")}
                          >
                            允许本次
                          </button>
                          <button
                            type="button"
                            className="inbox-btn-danger"
                            disabled={busyId !== null}
                            onClick={() => void handleApproval(approval, "deny")}
                          >
                            拒绝
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              onSelectThread(approval.parentThreadId ?? approval.threadId);
                              onClose();
                            }}
                          >
                            前往会话
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="inbox-section" aria-label="待确认记忆">
                <h3><BrainCircuit size={15} /> 待确认记忆 ({data.proposedMemories.length})</h3>
                {data.proposedMemories.length === 0 ? (
                  <p className="inbox-section-empty">暂无待确认记忆提议。</p>
                ) : (
                  <ul className="inbox-list">
                    {data.proposedMemories.map((memory) => (
                      <li key={memory.id} className="inbox-item">
                        <div className="inbox-item-main">
                          <div className="inbox-item-head">
                            <strong>{memory.key}</strong>
                            <span className="inbox-pill">{scopeText[memory.scope] ?? memory.scope}</span>
                            <span className="inbox-pill">{botName(memory.botId)}</span>
                          </div>
                          <p className="inbox-item-summary">{memory.value}</p>
                        </div>
                        <div className="inbox-item-actions">
                          <button
                            type="button"
                            className="inbox-btn-primary"
                            disabled={busyId !== null}
                            onClick={() => void handleMemory(memory, "accept")}
                          >
                            <Check size={13} /> 采纳
                          </button>
                          <button
                            type="button"
                            className="inbox-btn-danger"
                            disabled={busyId !== null}
                            onClick={() => void handleMemory(memory, "reject")}
                          >
                            拒绝
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              onClose();
                              onOpenMemories();
                            }}
                          >
                            记忆面板
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="inbox-section" aria-label="需关注目标">
                <h3><AlertTriangle size={15} /> 需关注目标 ({data.attentionGoals.length})</h3>
                {data.attentionGoals.length === 0 ? (
                  <p className="inbox-section-empty">暂无阻塞或待验收目标。</p>
                ) : (
                  <ul className="inbox-list">
                    {data.attentionGoals.map((goal: GoalInfo) => (
                      <li key={goal.id} className="inbox-item">
                        <div className="inbox-item-main">
                          <div className="inbox-item-head">
                            <strong>{goal.title}</strong>
                            <span className="inbox-pill is-warn">{goalStatusText[goal.status] ?? goal.status}</span>
                          </div>
                          <p className="inbox-item-summary">
                            {goal.blockReason || goal.lastError || (goal.candidatePlan ? "有待审批的候选重规划方案" : goal.objective)}
                          </p>
                        </div>
                        <div className="inbox-item-actions">
                          <button
                            type="button"
                            className="inbox-btn-primary"
                            onClick={() => {
                              onClose();
                              onOpenGoals(goal);
                            }}
                          >
                            打开目标
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              onSelectThread(goal.threadId);
                              onClose();
                            }}
                          >
                            前往会话
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </>
          ) : null}
        </div>
      </section>
    </div>
  );
}
