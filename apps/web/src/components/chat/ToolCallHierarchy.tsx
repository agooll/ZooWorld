import { Check, ChevronDown, CircleAlert, ShieldCheck, Sparkles, Wrench, X } from "lucide-react";
import type { ReactNode } from "react";
import type { ApprovalInfo, MessageInfo, ToolActivity, ToolStatus, TurnTraceInfo } from "../../shared/types";

const toolStatusLabels: Record<ToolStatus, string> = {
  pending: "等待中",
  running: "运行中",
  completed: "已完成",
  failed: "失败",
};

const toolKindLabels: Record<string, string> = {
  memory_search: "只读",
  memory_propose: "记忆保存",
};

export function approvalResultLabel(approval: ApprovalInfo): string {
  if (approval.autoReason === "full_access") return "完全放行";
  if (approval.autoReason === "room_auto_approve") return "群自动批准";
  if (approval.autoReason === "policy_always") return "策略自动允许";
  if (approval.autoReason === "turbo_workspace_edit") return "Turbo · 自动批准文件编辑";
  if (approval.autoReason === "turbo_read") return "Turbo · 自动批准读取";
  if (approval.autoReason === "safe_readonly_shell") return "只读命令 · 自动放行";
  if (approval.auto) return approval.autoReason === "safe_read" ? "安全读取 · 自动放行" : "按授权自动允许";
  switch (approval.status) {
    case "allowed": return "已允许";
    case "denied": return approval.decision === "cancelled" ? "已取消" : "已拒绝";
    case "dispatching": return "确认中";
    case "expired": return "已过期";
    case "unknown": return "结果未知";
    default: return "待处理";
  }
}

export function partitionTools(tools: ToolActivity[]): {
  failed: ToolActivity[];
  active: ToolActivity[];
  succeeded: ToolActivity[];
} {
  const failed: ToolActivity[] = [];
  const active: ToolActivity[] = [];
  const succeeded: ToolActivity[] = [];
  for (const tool of tools) {
    if (tool.status === "failed") failed.push(tool);
    else if (tool.status === "running" || tool.status === "pending") active.push(tool);
    else succeeded.push(tool);
  }
  return { failed, active, succeeded };
}

/**
 * Level 3: Single tool invocation card expanding into its exact INPUT & OUTPUT/ERROR payload.
 */
export function ToolCard({ tool }: { tool: ToolActivity }) {
  const compactTitle = tool.title.replace(/\s+/g, " ").trim() || tool.kind;
  return (
    <details className={`tool-card tool-${tool.status}`}>
      <summary title="展开查看调用参数与返回结果">
        <span className="tool-icon">
          {tool.status === "failed" ? (
            <X size={12} />
          ) : tool.status === "completed" ? (
            <Check size={12} />
          ) : (
            <Wrench size={12} />
          )}
        </span>
        <span className="tool-heading">
          <span className="tool-kind">{toolKindLabels[tool.kind] ?? tool.kind}</span>
          <span className="tool-title">{compactTitle}</span>
        </span>
        <span className={`tool-status status-${tool.status}`}>
          {tool.status === "running" && <span className="mini-pulse" />}
          {toolStatusLabels[tool.status]}
        </span>
        <ChevronDown className="details-chevron" size={13} />
      </summary>
      <div className="tool-details">
        {tool.input !== undefined && (
          <div className="tool-detail-block">
            <div className="tool-detail-label">INPUT</div>
            <pre>{tool.input || "（空）"}</pre>
          </div>
        )}
        {tool.output !== undefined && (
          <div className="tool-detail-block">
            <div className="tool-detail-label">{tool.status === "failed" ? "ERROR / OUTPUT" : "OUTPUT"}</div>
            <pre>{tool.output || "（空）"}</pre>
          </div>
        )}
        {tool.input === undefined && tool.output === undefined && (
          <div className="tool-no-details">暂无调用参数与输出</div>
        )}
      </div>
    </details>
  );
}

/**
 * Level 2: Collapsible tool bucket grouped by execution outcome (failed / running / succeeded).
 */
function ToolStatusGroup({
  tone,
  icon,
  label,
  tools,
}: {
  tone: "is-error" | "is-running" | "is-ok";
  icon: ReactNode;
  label: string;
  tools: ToolActivity[];
}) {
  if (tools.length === 0) return null;
  return (
    <details className={`tool-group ${tone}`}>
      <summary className="tool-group-summary">
        <span className={`tool-group-badge ${tone}`}>{icon}</span>
        <span className="tool-group-title">{label}</span>
        <span className="tool-group-count">{tools.length} 次</span>
        <ChevronDown className="details-chevron" size={13} />
      </summary>
      <div className="tool-group-body">
        <div className="tool-list">
          {tools.map((tool) => <ToolCard tool={tool} key={tool.id} />)}
        </div>
      </div>
    </details>
  );
}

/**
 * Level 1 -> Level 2 -> Level 3 multi-level collapsible execution hierarchy.
 * Stays collapsed at Level 1 by default (even while streaming) so reply content stays visible.
 */
export function TurnTimelineSection({
  message,
  approvalRecords,
  trace,
  onOpenTrace,
}: {
  message: MessageInfo;
  approvalRecords: ApprovalInfo[];
  trace?: TurnTraceInfo;
  onOpenTrace?: (turnId: string) => void;
}) {
  const { failed, active, succeeded } = partitionTools(message.tools);
  const deniedCount = approvalRecords.filter((item) => item.status === "denied").length;
  const hasAnyContent = Boolean(message.thought) || message.tools.length > 0 || approvalRecords.length > 0;
  if (!hasAnyContent) return null;

  const hasErrors = failed.length > 0 || deniedCount > 0;
  const leadLabel = message.tools.length > 0
    ? `工具调用 · ${message.tools.length} 次`
    : message.thought
      ? "思考过程"
      : `授权记录 · ${approvalRecords.length} 条`;

  return (
    <details className={hasErrors ? "turn-timeline has-errors" : "turn-timeline"}>
      <summary className="turn-timeline-summary" title="展开工具调用、错误/成功分组与详细结果">
        <Sparkles size={13} />
        <span className="turn-timeline-title">{leadLabel}</span>
        <span className="turn-timeline-pills">
          {failed.length > 0 && <span className="timeline-stat-pill is-error">错误 {failed.length}</span>}
          {active.length > 0 && (
            <span className="timeline-stat-pill is-running">
              <span className="mini-pulse" /> 进行中 {active.length}
            </span>
          )}
          {succeeded.length > 0 && <span className="timeline-stat-pill is-ok">成功 {succeeded.length}</span>}
          {message.thought && message.tools.length > 0 && <span className="timeline-stat-pill is-muted">思考</span>}
          {trace?.durationMs !== undefined && !message.streaming && (
            <span className="timeline-stat-duration">{(trace.durationMs / 1000).toFixed(1)}s</span>
          )}
        </span>
        <span className="turn-timeline-end">
          {message.turnId && onOpenTrace && (
            <button
              type="button"
              className="timeline-trace-btn"
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onOpenTrace(message.turnId!);
              }}
              title="查看这一轮的完整执行详情"
            >
              详情
            </button>
          )}
          <ChevronDown className="details-chevron" size={14} />
        </span>
      </summary>
      <div className="turn-timeline-body">
        <ToolStatusGroup tone="is-error" icon={<X size={12} />} label="错误调用" tools={failed} />
        <ToolStatusGroup tone="is-running" icon={<span className="mini-pulse" />} label="执行中" tools={active} />
        <ToolStatusGroup tone="is-ok" icon={<Check size={12} />} label="成功调用" tools={succeeded} />
        {message.thought && (
          <details className="tool-group is-thought">
            <summary className="tool-group-summary">
              <span className="tool-group-badge is-thought"><Sparkles size={12} /></span>
              <span className="tool-group-title">思考过程</span>
              <span className="tool-group-count">{message.thought.length} 字</span>
              <ChevronDown className="details-chevron" size={13} />
            </summary>
            <div className="tool-group-body">
              <div className="thought-content">{message.thought}</div>
            </div>
          </details>
        )}
        {approvalRecords.length > 0 && (
          <details className={deniedCount > 0 ? "tool-group is-audit is-error" : "tool-group is-audit"}>
            <summary className="tool-group-summary">
              <span className={`tool-group-badge ${deniedCount > 0 ? "is-error" : "is-audit"}`}>
                <ShieldCheck size={12} />
              </span>
              <span className="tool-group-title">授权审计</span>
              <span className="tool-group-count">
                {deniedCount > 0
                  ? `${approvalRecords.length} 项（${deniedCount} 拒绝）`
                  : `${approvalRecords.length} 项`}
              </span>
              <ChevronDown className="details-chevron" size={13} />
            </summary>
            <div className="tool-group-body">
              <ol className="turn-timeline-approvals" aria-label="本轮审批记录">
                {approvalRecords.map((record) => (
                  <li key={record.id} className="turn-timeline-approval-item">
                    <span className="tool-history-tool">{record.tool}</span>
                    <span className="turn-timeline-approval-summary">{record.summary}</span>
                    <span className={`approval-result result-${record.status}`}>
                      {record.status === "allowed" ? <Check size={12} /> : record.status === "denied" ? <X size={12} /> : <CircleAlert size={12} />}
                      {approvalResultLabel(record)}
                    </span>
                  </li>
                ))}
              </ol>
            </div>
          </details>
        )}
      </div>
    </details>
  );
}
