import { Check, ChevronDown, CircleAlert, History, LoaderCircle, X } from "lucide-react";
import { useId } from "react";
import type { ApprovalInfo } from "../../shared/types";

export function approvalResultLabel(approval: ApprovalInfo): string {
  if (approval.auto) {
    if (approval.autoReason === "safe_read") return "安全读取，自动放行";
    if (approval.autoReason === "safe_readonly_shell") return "只读命令，自动放行";
    return "按授权自动允许";
  }
  switch (approval.status) {
    case "allowed":
      return approval.decision === "always" ? "已允许一次（旧版 Always）" : "已允许";
    case "denied":
      return approval.decision === "cancelled" ? "已取消（任务结束）" : "已拒绝";
    case "dispatching":
      return "已提交，等待执行端确认";
    case "expired":
      return "已过期，未执行";
    case "unknown":
      return "结果未知，需核查";
    default:
      return "待处理";
  }
}

export interface ToolHistoryProps {
  records: ApprovalInfo[];
  expanded: boolean;
  onToggle: () => void;
  title?: string;
  orphan?: boolean;
}

export function ToolHistory({ records, expanded, onToggle, title = "工具记录", orphan = false }: ToolHistoryProps) {
  const panelId = useId();

  const allowed = records.filter((record) => record.status === "allowed").length;
  const auto = records.filter((record) => record.auto).length;
  const denied = records.filter((record) => record.status === "denied").length;
  const dispatching = records.filter((record) => record.status === "dispatching").length;
  const uncertain = records.filter((record) => record.status === "expired" || record.status === "unknown").length;

  return (
    <section className={`tool-history ${orphan ? "tool-history-orphan" : ""}`} aria-label={orphan ? "历史未归属工具记录" : "已处理的工具记录"}>
      <button
        type="button"
        className={`tool-history-toggle ${expanded ? "is-open" : ""}`}
        onClick={onToggle}
        aria-expanded={expanded}
        aria-controls={panelId}
        title={expanded ? "收起工具记录" : "展开查看已处理的工具记录"}
      >
        <History size={15} />
        <span className="tool-history-label">{title} · {records.length} 条</span>
        {allowed > 0 && <span className="tool-history-tally tally-allowed">允许 {allowed}</span>}
        {auto > 0 && <span className="tool-history-tally tally-allowed">自动 {auto}</span>}
        {denied > 0 && <span className="tool-history-tally tally-denied">拒绝 {denied}</span>}
        {dispatching > 0 && <span className="tool-history-tally">确认中 {dispatching}</span>}
        {uncertain > 0 && <span className="tool-history-tally tally-denied">待核查 {uncertain}</span>}
        <ChevronDown className={`details-chevron ${expanded ? "is-open" : ""}`} size={14} />
      </button>

      {expanded && (
        <div
          className="tool-history-panel"
          id={panelId}
          role="region"
          aria-label="工具记录明细"
          tabIndex={0}
        >
          {orphan && (
            <p className="tool-history-note">这些记录找不到对应的消息轮次，按原始记录展示。</p>
          )}
          <ol className="tool-history-list">
            {records.map((record) => (
              <li className="tool-history-item" key={record.id}>
                <div className="tool-history-item-head">
                  <span className="tool-history-tool">{record.tool}</span>
                  <span className={`approval-result result-${record.status}`}>
                    {record.status === "allowed" ? <Check size={14} />
                      : record.status === "denied" ? <X size={14} />
                      : record.status === "dispatching" ? <LoaderCircle className="spin" size={14} />
                      : <CircleAlert size={14} />}
                    {approvalResultLabel(record)}
                  </span>
                </div>
                <pre className="tool-history-command">{record.summary}</pre>
                {record.auto
                  ? <div className="tool-history-decision">{record.autoReason === "safe_read"
                    ? "本机已验证真实路径的读取，经服务端校验后自动放行；敏感文件、工作区外和无路径的读取仍会询问。"
                    : record.autoReason === "safe_readonly_shell"
                      ? "本机已验证为工作区内的安全只读命令（如 git status/diff、ls、rg），自动放行且不生成永久授权。"
                      : "按已有授权自动允许，未再次询问。撤销授权后下一次会重新询问。"}</div>
                  : record.decision && record.status !== "expired" && <div className="tool-history-decision">你的选择：{record.decision}</div>}
              </li>
            ))}
          </ol>
        </div>
      )}
    </section>
  );
}
