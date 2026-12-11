import { Clock3, History, LoaderCircle, ShieldCheck, Trash2, X } from "lucide-react";
import { useState } from "react";
import type { ApprovalAuditInfo, ApprovalGrantInfo } from "../shared/types";

interface ApprovalsPanelProps {
  grants: ApprovalGrantInfo[];
  audits?: ApprovalAuditInfo[];
  auditsLoading?: boolean;
  loading?: boolean;
  onRevoke: (grantId: string) => Promise<void>;
  onClose: () => void;
}

const kindLabels: Record<string, string> = {
  read: "读取",
  edit: "修改",
  shell: "命令",
  glob: "搜索",
  external: "外部目录",
  other: "工具",
};

const auditActionLabels: Record<ApprovalAuditInfo["action"], string> = {
  created: "创建授权",
  used: "自动放行",
  revoked: "撤销授权",
};

function scopeLabel(grant: ApprovalGrantInfo): string {
  if (grant.scopeLabel) return grant.scopeLabel;
  return grant.scopeKind === "task" ? "当前任务/对话" : "此机器人";
}

export function ApprovalsPanel({ grants, audits = [], auditsLoading, loading, onRevoke, onClose }: ApprovalsPanelProps) {
  const [revoking, setRevoking] = useState<string | null>(null);
  const active = grants.filter((grant) => !grant.revokedAt);
  const revoked = grants.filter((grant) => grant.revokedAt);
  const recentAudits = audits.slice(0, 20);

  const revoke = async (grantId: string) => {
    if (revoking) return;
    setRevoking(grantId);
    try {
      await onRevoke(grantId);
    } finally {
      setRevoking(null);
    }
  };

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <section className="approvals-panel" role="dialog" aria-modal="true" aria-label="授权管理">
        <header className="approvals-heading">
          <div>
            <span className="approval-eyebrow">授权范围</span>
            <h2><ShieldCheck size={18} /> 已记住的授权</h2>
            <p>只记住规范路径、执行机和范围；撤销后下一次调用会重新询问。已发出的操作不能撤回。</p>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="关闭授权管理"><X size={18} /></button>
        </header>
        {loading ? (
          <div className="approvals-empty"><LoaderCircle className="spin" size={18} /> 正在读取授权…</div>
        ) : active.length === 0 ? (
          <div className="approvals-empty">还没有可复用的授权。你在审批卡选择“本任务内允许”或“始终允许”后会出现在这里。</div>
        ) : (
          <ul className="approvals-list">
            {active.map((grant) => (
              <li key={grant.id} className="approvals-item">
                <div className="approvals-item-main">
                  <div className="approvals-item-title">
                    <span>{kindLabels[grant.tool] ?? grant.tool}</span>
                    <span className={`approvals-scope approvals-scope-${grant.scopeKind}`}>{scopeLabel(grant)}</span>
                  </div>
                  <code title={grant.value}>{grant.value}</code>
                  <span className="approvals-meta">
                    工作区 {grant.workspace} · 使用 {grant.useCount} 次
                    {grant.lastUsedAt ? ` · 最近 ${new Date(grant.lastUsedAt).toLocaleString()}` : ""}
                  </span>
                </div>
                <button
                  type="button"
                  className="approval-button approval-deny approvals-revoke"
                  disabled={revoking !== null}
                  onClick={() => void revoke(grant.id)}
                  aria-label={`撤销授权：${grant.value}`}
                  title="撤销后下一次调用重新询问"
                >
                  {revoking === grant.id ? <LoaderCircle className="spin" size={14} /> : <Trash2 size={14} />}
                  撤销
                </button>
              </li>
            ))}
          </ul>
        )}

        <section className="approvals-audit" aria-label="授权审计记录">
          <h3><History size={15} /> 审计记录</h3>
          {auditsLoading ? (
            <div className="approvals-empty"><LoaderCircle className="spin" size={16} /> 正在读取审计…</div>
          ) : recentAudits.length === 0 ? (
            <div className="approvals-empty">暂无授权审计记录。</div>
          ) : (
            <ol className="approvals-audit-list">
              {recentAudits.map((audit) => (
                <li key={audit.id} className={`approvals-audit-item audit-${audit.action}`}>
                  <span className="approvals-audit-action">{auditActionLabels[audit.action]}</span>
                  <code title={audit.value}>{audit.value}</code>
                  <span className="approvals-audit-meta">
                    {kindLabels[audit.tool] ?? audit.tool}
                    {audit.matcher === "pattern" ? " · 旧参数模式（已停用）" : ""}
                    {audit.actor === "system" ? " · 系统自动" : " · 你"}
                    {" · "}{new Date(audit.at).toLocaleString()}
                  </span>
                </li>
              ))}
            </ol>
          )}
          {revoked.length > 0 && (
            <details className="approvals-revoked">
              <summary><Clock3 size={14} /> 已撤销 {revoked.length} 条</summary>
              <ul className="approvals-list">
                {revoked.map((grant) => (
                  <li key={grant.id} className="approvals-item is-revoked">
                    <div className="approvals-item-main">
                      <div className="approvals-item-title">
                        <span>{kindLabels[grant.tool] ?? grant.tool}</span>
                        <span className={`approvals-scope approvals-scope-${grant.scopeKind}`}>{scopeLabel(grant)}</span>
                      </div>
                      <code title={grant.value}>{grant.value}</code>
                      <span className="approvals-meta">
                        已撤销 {grant.revokedAt ? new Date(grant.revokedAt).toLocaleString() : ""} · 撤销前使用 {grant.useCount} 次
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </section>
      </section>
    </div>
  );
}
