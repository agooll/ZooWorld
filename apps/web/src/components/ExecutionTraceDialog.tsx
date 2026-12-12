import { Activity, BookOpen, ChevronDown, CircleAlert, Clock3, Cpu, Gauge, Layers, LoaderCircle, ShieldCheck, Wrench, X } from "lucide-react";
import { memo, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ModelOption, TraceMemorySelection, TraceOutcome, TraceToolInfo, TurnTraceInfo } from "../shared/types";
import { approvalWaitLabel, formatDuration, liveOutcome, timelineRows, traceFreezeAt } from "./traceTimeline.ts";
import { displayModelLabel, formatModelCodeTag } from "./uiLayout.ts";

const outcomeLabels: Record<TraceOutcome, string> = {
  completed: "已完成",
  failed: "执行失败",
  result_unknown: "结果未知",
  cancelled: "已停止",
  waiting_approval: "等待审批",
  waiting_daemon: "等待本地 daemon",
  running: "执行中",
  queued: "排队中",
};

const toolStatusLabels: Record<TraceToolInfo["status"], string> = {
  pending: "等待中",
  running: "运行中",
  completed: "已完成",
  failed: "失败",
};

function scopeLabel(scope: TraceMemorySelection["items"][number]["scope"]): string {
  return scope === "thread" ? "会话记忆" : scope === "room" ? "团队事实" : scope === "user" ? "用户共享记忆" : "全局记忆";
}

function sourceLabel(source: TraceMemorySelection["items"][number]["source"]): string {
  return source === "manual" ? "手动录入" : source === "room_proposal" ? "房间提议" : source === "goal" ? "目标完成" : source === "import" ? "导入" : "其他来源";
}

function formatTokens(value: number): string {
  return value.toLocaleString("zh-CN");
}

function formatCost(value: number): string {
  return `$${value.toFixed(value > 0 && value < 0.01 ? 4 : 2)}`;
}

function tokenSummary(trace: TurnTraceInfo): { value: string; hint: string } {
  const usage = trace.usage;
  if (trace.usageStatus === "unavailable" || !usage) {
    return { value: "未提供", hint: "ACP 本轮没有上报 Token 用量，未按 0 计。" };
  }
  const total = usage.totalTokens ?? (
    usage.inputTokens !== undefined && usage.outputTokens !== undefined
      ? usage.inputTokens + usage.outputTokens
      : undefined
  );
  const star = trace.usageStatus === "partial" ? "*" : "";
  const parts = [
    usage.inputTokens !== undefined ? `输入 ${formatTokens(usage.inputTokens)}` : "输入未提供",
    usage.outputTokens !== undefined ? `输出 ${formatTokens(usage.outputTokens)}` : "输出未提供",
    total !== undefined ? `合计 ${formatTokens(total)}` : "合计未提供",
    usage.cachedReadTokens !== undefined ? `缓存读取 ${formatTokens(usage.cachedReadTokens)}` : "缓存读取未提供",
    usage.costUsd !== undefined ? `费用 ${formatCost(usage.costUsd)}` : "费用未提供",
  ];
  return {
    value: total !== undefined ? `${formatTokens(total)}${star}` : `${trace.usageStatus === "partial" ? "部分" : "未提供"}${star}`,
    hint: parts.join(" · ") + (star ? "（部分字段缺失）" : ""),
  };
}

function Timeline({ trace, now }: { trace: TurnTraceInfo; now: number }) {
  const rows = timelineRows(trace, now);
  if (rows.length === 0) {
    return <p className="trace-empty">没有可绘制的阶段时间。本轮只保留了轮次起止时间，工具与模型阶段未记录。</p>;
  }
  const origin = Math.min(trace.startedAt, ...rows.map((row) => row.start));
  const end = Math.max((trace.endedAt ?? now), ...rows.map((row) => row.end), origin + 1);
  const span = Math.max(1, end - origin);
  const pct = (at: number) => Math.max(0, Math.min(100, ((at - origin) / span) * 100));
  const untimed = trace.tools.filter((tool) => tool.startedAt === undefined);

  return (
    <>
      <div className="trace-axis" aria-hidden="true">
        <span>0</span>
        <span>{formatDuration(Math.round(span / 2))}</span>
        <span>{formatDuration(span)}</span>
      </div>
      <div className="trace-waterfall" role="list" aria-label="执行时间轴">
        {rows.map((row) => {
          const left = pct(row.start);
          const width = Math.max(0.4, pct(row.end) - left);
          return (
            <div className={`trace-row tone-${row.tone}`} role="listitem" key={row.id}>
              <div className="trace-row-label" title={row.detail ? `${row.label} · ${row.detail}` : row.label}>
                <span className="trace-row-name">{row.label}</span>
                {row.detail && <span className="trace-row-detail">{row.detail}</span>}
              </div>
              <div className="trace-row-track">
                <span className="trace-row-bar" style={{ left: `${left}%`, width: `${width}%` }} />
              </div>
              <div className="trace-row-time">{row.status}</div>
            </div>
          );
        })}
      </div>
      {untimed.length > 0 && (
        <p className="trace-untimed">另有 {untimed.length} 个工具没有起止时间（旧记录或 ACP 未提供），仅列在下方工具明细中。</p>
      )}
    </>
  );
}

function StatStrip({ trace, now }: { trace: TurnTraceInfo; now: number }) {
  const tokens = tokenSummary(trace);
  const duration = trace.durationMs ?? (liveOutcome(trace.outcome)
    ? Math.max(0, now - trace.startedAt)
    : Math.max(0, traceFreezeAt(trace, now) - trace.startedAt));
  const approvals = trace.counts.approvals > 0
    ? [
        `${trace.counts.approvalsAllowed} 允许`,
        `${trace.counts.approvalsDenied} 拒绝`,
        ...(trace.counts.approvalsDispatching ? [`${trace.counts.approvalsDispatching} 确认中`] : []),
        ...(trace.counts.approvalsPending ? [`${trace.counts.approvalsPending} 待处理`] : []),
        ...(trace.counts.approvalsExpired ? [`${trace.counts.approvalsExpired} 已过期`] : []),
        ...(trace.counts.approvalsUnknown ? [`${trace.counts.approvalsUnknown} 结果未知`] : []),
      ].join(" / ")
    : "无";
  return (
    <dl className="trace-stats">
      <div><dt>总耗时</dt><dd>{formatDuration(duration)}</dd></div>
      <div><dt>工具</dt><dd>{trace.counts.tools}</dd></div>
      <div className={trace.counts.errors > 0 ? "is-error" : ""}><dt>错误</dt><dd>{trace.counts.errors}</dd></div>
      <div title={tokens.hint}><dt>Token</dt><dd>{tokens.value}</dd></div>
      <div title={trace.usage?.costUsd === undefined ? "本轮未上报费用" : "OpenCode 上报的费用"}><dt>费用</dt><dd>{trace.usage?.costUsd !== undefined ? formatCost(trace.usage.costUsd) : "—"}</dd></div>
      <div><dt>审批</dt><dd>{approvals}</dd></div>
    </dl>
  );
}

function toolTone(tool: TraceToolInfo): string {
  if (tool.denied) return "is-denied";
  if (tool.status === "failed") return "is-failed";
  if (tool.status === "completed") return "is-completed";
  return "is-running";
}

function toolDuration(tool: TraceToolInfo, live: boolean, now: number): string {
  if (tool.startedAt === undefined) return "时间未记录";
  if (tool.endedAt !== undefined) return formatDuration(tool.endedAt - tool.startedAt);
  return live ? `已运行 ${formatDuration(Math.max(0, now - tool.startedAt))}` : "结束时间未回报";
}

const ToolDetail = memo(function ToolDetail({ tool, live, now }: { tool: TraceToolInfo; live: boolean; now: number }) {
  // 轮次已结束却仍停在 running 的工具：结果是未知，不能按运行中或成功展示。
  const unreported = tool.status === "running" && !live;
  const status = tool.denied ? "已拒绝" : unreported ? "结果未回报" : toolStatusLabels[tool.status];
  return (
    <details className={`trace-tool ${unreported ? "is-unknown" : toolTone(tool)}`}>
      <summary>
        <span className="trace-tool-icon"><Wrench size={14} /></span>
        <span className="trace-tool-name">{tool.name}</span>
        <span className="trace-tool-kind">{tool.kind}</span>
        <span className="trace-tool-duration">{toolDuration(tool, live, now)}</span>
        <span className="trace-tool-status">{status}</span>
        <ChevronDown className="details-chevron" size={14} />
      </summary>
      <div className="trace-tool-body">
        {unreported && (
          <p className="trace-tool-approval approval-pending">
            <CircleAlert size={13} />
            轮次已结束，但没有收到这个工具的结果；状态未知，不能视为成功或失败。
          </p>
        )}
        {tool.approvalStatus && (
          <p className={`trace-tool-approval approval-${tool.approvalStatus}`}>
            <ShieldCheck size={13} />
            审批：{tool.approvalStatus === "allowed" ? "已允许" : tool.approvalStatus === "denied" ? "已拒绝" : "待处理"}
            {tool.approvalStatus === "allowed" && tool.status !== "completed" ? "（允许不代表执行成功）" : ""}
          </p>
        )}
        {tool.error && (
          <div className="trace-detail-block is-error">
            <div className="trace-detail-label">错误</div>
            <pre>{tool.error}</pre>
          </div>
        )}
        {tool.inputSummary !== undefined && (
          <div className="trace-detail-block">
            <div className="trace-detail-label">输入摘要（已脱敏）</div>
            <pre>{tool.inputSummary || "（空）"}</pre>
          </div>
        )}
        {tool.outputSummary !== undefined && (
          <div className="trace-detail-block">
            <div className="trace-detail-label">输出摘要（已脱敏）</div>
            <pre>{tool.outputSummary || "（空）"}</pre>
          </div>
        )}
        {tool.error === undefined && tool.inputSummary === undefined && tool.outputSummary === undefined && (
          <p className="trace-empty">ACP 没有提供输入或输出摘要。</p>
        )}
      </div>
    </details>
  );
});

function ExecutionTraceView({
  trace,
  now,
  speaker,
  engineModels,
  routeLabel,
}: {
  trace: TurnTraceInfo;
  now: number;
  speaker?: string;
  engineModels?: readonly ModelOption[];
  routeLabel?: string;
}) {
  const live = liveOutcome(trace.outcome);
  const token = tokenSummary(trace);
  const modelText = trace.model ? displayModelLabel(trace.model, engineModels) : "模型未记录";
  const modelTitle = trace.model ? formatModelCodeTag(trace.model) : undefined;
  return (
    <div className="trace-view" data-testid="execution-trace">
      <div className="trace-summary">
        <span className={`trace-outcome outcome-${trace.outcome}`}>
          {live && <span className="mini-pulse" />}
          {outcomeLabels[trace.outcome]}
        </span>
        {speaker && <span className="trace-model">{speaker}</span>}
        {routeLabel && <span className="trace-model">{routeLabel}</span>}
        <span className="trace-model" title={modelTitle}><Cpu size={13} />{modelText}</span>
        {trace.effort && (
          <span className="trace-model" title="请求值与引擎回读确认值分开显示">
            <Gauge size={13} />
            {trace.effortConfirmed
              ? `档位 ${trace.effortConfirmed}（已确认）`
              : `档位 ${trace.effort}（未确认，沿用提供方默认）`}
          </span>
        )}
        {live && <span className="trace-live">实时更新</span>}
      </div>

      <StatStrip trace={trace} now={now} />

      <section className="trace-section">
        <h3><Clock3 size={15} />时间轴<span>相对本轮开始</span></h3>
        <Timeline trace={trace} now={now} />
      </section>

      <section className="trace-section">
        <h3><Wrench size={15} />工具调用<span>{trace.tools.length} 个</span></h3>
        {trace.tools.length === 0 ? (
          <p className="trace-empty">本轮没有工具调用记录。</p>
        ) : (
          <div className="trace-tool-list">
            {trace.tools.map((tool) => <ToolDetail tool={tool} live={live} now={tool.endedAt === undefined && tool.startedAt !== undefined ? now : 0} key={tool.id} />)}
          </div>
        )}
      </section>

      <section className="trace-section">
        <h3><ShieldCheck size={15} />审批与结果<span>{trace.counts.approvals} 次</span></h3>
        <p className="trace-caption">允许只表示你批准了操作，不代表工具执行成功；拒绝单独计数，不算执行失败。</p>
        {trace.approvals.length === 0 ? (
          <p className="trace-empty">本轮没有审批请求。</p>
        ) : (
          <ul className="trace-approval-list">
            {trace.approvals.map((approval) => (
              <li key={approval.id}>
                <div className="trace-approval-head">
                  <strong>{approval.tool}</strong>
                  <span className={`trace-approval-status status-${approval.status}`}>
                    {approval.status === "allowed" ? "已允许" : approval.status === "denied" ? "已拒绝" : "待处理"}
                  </span>
                </div>
                <pre>{approval.summary}</pre>
                <small>
                  {approvalWaitLabel(approval, trace, now)}
                  {approval.autoReason === "turbo_workspace_edit" ? " · Turbo 自动批准文件编辑"
                    : approval.autoReason === "turbo_read" ? " · Turbo 自动批准读取"
                      : approval.autoReason === "safe_readonly_shell" ? " · 只读命令自动放行"
                        : approval.autoReason === "safe_read" ? " · 安全读取自动放行" : approval.auto ? " · 按已有授权自动放行" : ""}
                  {approval.decision ? ` · 选择：${approval.decision}` : ""}
                </small>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="trace-section">
        <h3><BookOpen size={15} />长期记忆<span>{trace.memorySelection ? `${trace.memorySelection.count} 条` : "未记录"}</span></h3>
        {!trace.memorySelection ? (
          <p className="trace-empty">该轮是旧记录，没有保存记忆选择。</p>
        ) : trace.memorySelection.count === 0 ? (
          <p className="trace-empty">本轮未选择记忆。</p>
        ) : (
          <ul className="trace-memory-list">
            {trace.memorySelection.items.map((item) => (
              <li key={`${item.memoryId}:${item.keyDigest}`}>
                <div className="trace-memory-head">
                  <strong>{scopeLabel(item.scope)}</strong>
                  <span>{sourceLabel(item.source)}</span>
                </div>
                <small>
                  标识 {item.memoryId.slice(0, 8)} · 键摘要 {item.keyDigest} · 更新 {new Date(item.updatedAt).toLocaleString("zh-CN", { hour12: false })}
                </small>
              </li>
            ))}
          </ul>
        )}
        <p className="trace-caption">只记录本轮选择结果（标识、范围、来源、时间、键摘要），不含记忆内容。</p>
      </section>

      <section className="trace-section">
        <h3><Activity size={15} />运行信息</h3>
        <dl className="trace-facts">
          <div><dt>轮次</dt><dd className="trace-mono">{trace.turnId}</dd></div>
          <div><dt>开始</dt><dd>{new Date(trace.startedAt).toLocaleString("zh-CN", { hour12: false })}</dd></div>
          <div><dt>结束</dt><dd>{trace.endedAt ? new Date(trace.endedAt).toLocaleString("zh-CN", { hour12: false }) : "未结束"}</dd></div>
          <div><dt>Token 明细</dt><dd>{token.hint}</dd></div>
          <div><dt>结果分类</dt><dd>{trace.failureClass ? `${trace.failureClass}${trace.stopReason ? ` · ${trace.stopReason}` : ""}` : trace.stopReason || "—"}</dd></div>
        </dl>
        {trace.error && (
          <div className="trace-detail-block is-error">
            <div className="trace-detail-label">错误详情</div>
            <pre>{trace.error}</pre>
          </div>
        )}
      </section>

      <section className="trace-notes" aria-label="观测边界">
        <div className="trace-notes-title"><CircleAlert size={14} />观测边界</div>
        <ul>{trace.notes.map((note) => <li key={note}>{note}</li>)}</ul>
      </section>
    </div>
  );
}

export function ExecutionTraceDialog({
  turnId,
  trace,
  speaker,
  engineModels,
  routeLabel,
  error,
  onClose,
  onRetry,
}: {
  turnId: string;
  trace?: TurnTraceInfo;
  speaker?: string;
  engineModels?: readonly ModelOption[];
  routeLabel?: string;
  error?: string;
  onClose: () => void;
  onRetry: () => void;
}) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const live = trace ? liveOutcome(trace.outcome) : false;
  const [now, setNow] = useState(() => Date.now());
  // 父组件每次 SSE 刷新都会重新渲染；用 ref 保存最新回调，避免监听器反复重建并抢走焦点。
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const timer = live ? setInterval(() => setNow(Date.now()), 1000) : null;
    return () => { if (timer) clearInterval(timer); };
  }, [live]);

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusable = [...dialog.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])',
      )].filter((element) => element.offsetParent !== null);
      if (focusable.length === 0) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (opener?.isConnected) opener.focus();
    };
    // 只在打开时绑定一次；实时刷新不应重建监听器或重置焦点。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return createPortal(
    <div className="trace-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="trace-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} ref={dialogRef}>
        <header className="trace-header">
          <div>
            <div className="trace-eyebrow">本轮诊断</div>
            <h2 id={titleId}>执行详情</h2>
          </div>
          <div className="trace-header-actions">
            {live && <span className="trace-live"><Activity size={13} />运行中</span>}
            <button ref={closeRef} type="button" className="icon-button" onClick={onClose} aria-label="关闭执行详情" title="关闭">
              <X size={18} />
            </button>
          </div>
        </header>
        <div className="trace-body">
          {error ? (
            <div className="trace-error" role="alert">
              <CircleAlert size={18} />
              <span>{error}</span>
              <button type="button" onClick={onRetry}>重试</button>
            </div>
          ) : trace ? (
            <ExecutionTraceView trace={trace} now={now} speaker={speaker} engineModels={engineModels} routeLabel={routeLabel} />
          ) : (
            <div className="trace-loading" role="status" aria-live="polite">
              <LoaderCircle className="spin" size={18} />
              <span>正在载入第 {turnId.slice(0, 8)} 轮的执行详情…</span>
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
