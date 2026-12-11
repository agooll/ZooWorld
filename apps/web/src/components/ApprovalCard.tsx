import { Check, FolderCheck, LoaderCircle, ShieldCheck, ShieldOff, X } from "lucide-react";
import { useState } from "react";
import type { ApprovalDecision, ApprovalGrantScope, ApprovalInfo } from "../shared/types";
import { canRememberApproval } from "./uiLayout";

interface ApprovalCardProps {
  approval: ApprovalInfo;
  onDecision: (
    approvalId: string,
    decision: ApprovalDecision,
    expectedVersion: number,
    grantScope?: ApprovalGrantScope,
  ) => Promise<void>;
}

const kindLabels: Record<string, string> = {
  read: "读取文件",
  edit: "修改文件",
  shell: "运行命令",
  glob: "搜索文件",
  external: "访问工作区外目录",
  other: "工具调用",
  memory_search: "记忆搜索",
  memory_propose: "记忆提议",
  browser_control: "受控浏览器",
};

function defaultWhyAsking(operation: ApprovalInfo["operation"], tool: string): string {
  if (tool === "memory_propose" || tool === "memory_search") {
    return "记忆读写可能持久化或引用跨轮次信息，需要确认后才执行。";
  }
  if (tool === "browser_control" || tool.includes("browser_control")) {
    return "将在隔离浏览器上下文中访问或交互外部网页；遇到登录或验证码时会自动暂停交由你接管。";
  }
  switch (operation?.kind) {
    case "shell":
      return "该命令可能修改文件、环境状态或存在未识别的副作用，无法自动免审。";
    case "edit":
      return "该操作将创建、覆盖或修改工作区文件，需要确认后执行。";
    case "external":
      return "该操作试图访问授权工作区之外的路径，存在越界风险。";
    case "glob":
      return "该搜索未限定在单文件安全范围内，逐次确认以保护目录边界。";
    case "read":
      return "该读取未命中安全路径白名单（例如敏感文件或工作区外路径），需要人工确认。";
    default:
      return "该工具调用未进入只读免审白名单，需要你的确认后继续。";
  }
}

export function ApprovalCard({ approval, onDecision }: ApprovalCardProps) {
  const [submitting, setSubmitting] = useState<string | null>(null);
  const operation = approval.operation;
  // M4：只有 daemon 完成真实路径校验并给出平台路径键、且类型属于 read/edit 白名单时，
  // 才提供“记住”；多目标（含旧/伪造 reusable=true + 多路径）与 shell/glob 一律只允许一次/拒绝。
  const canRemember = canRememberApproval(operation);
  const isMemoryTool = approval.tool === "memory_search" || approval.tool === "memory_propose";
  const isBrowserTool = approval.tool === "browser_control" || approval.tool.includes("browser_control");
  const title = isMemoryTool
    ? kindLabels[approval.tool]!
    : isBrowserTool
      ? kindLabels.browser_control!
      : operation ? (kindLabels[operation.kind] ?? approval.tool) : approval.tool;
  // 多路径调用必须把每一个目标都展示出来，用户才能知道自己批准了什么。
  const pathList = operation?.paths?.length
    ? operation.paths.map((target) => target.path)
    : operation?.path
      ? [operation.path]
      : [];

  const decide = async (decision: ApprovalDecision, grantScope?: ApprovalGrantScope) => {
    if (submitting) return;
    setSubmitting(grantScope ?? decision);
    try {
      await onDecision(approval.id, decision, approval.version, grantScope);
    } catch {
      // 保留审批卡，上层会展示可重试的错误提示。
    } finally {
      setSubmitting(null);
    }
  };

  return (
    <section className="approval-card is-pending" data-approval-id={approval.id}>
      <div className="approval-heading">
        <span className="approval-icon">
          <ShieldCheck size={18} />
        </span>
        <div>
          <div className="approval-eyebrow">需要你的确认</div>
          <h3>{title}</h3>
        </div>
      </div>
      <p className="approval-summary">{approval.summary}</p>
      {pathList.map((item, index) => (
        <div className="approval-detail" key={`${index}:${item}`}>
          <span>{pathList.length > 1 ? `路径 ${index + 1}` : "路径"}</span>
          <code title={item}>{item}</code>
        </div>
      ))}
      {operation?.command && (
        <div className="approval-detail">
          <span>命令</span>
          <code title={operation.command}>{operation.command}</code>
        </div>
      )}
      {operation?.cwd && operation.kind === "shell" && (
        <div className="approval-detail">
          <span>目录</span>
          <code title={operation.cwd}>{operation.cwd}</code>
        </div>
      )}
      {operation?.pattern && (
        <div className="approval-detail">
          <span>搜索</span>
          <code title={operation.pattern}>{operation.pattern}</code>
        </div>
      )}
      <details className="approval-why" open>
        <summary>
          <strong>为何询问</strong>
          <span>{approval.reason || operation?.reason || defaultWhyAsking(operation, approval.tool)}</span>
        </summary>
        {(operation?.scriptSha256 || operation?.scriptPath) && (
          <div className="approval-script-guard">
            {operation.scriptPath && <code>脚本：{operation.scriptPath}</code>}
            {operation.scriptSha256 && (
              <span title={`SHA-256: ${operation.scriptSha256}`}>
                指纹 {operation.scriptSha256.slice(0, 12)}（放行后执行前将自动复验防篡改）
              </span>
            )}
          </div>
        )}
      </details>
      {approval.grantError && <p className="approval-note approval-grant-error">{approval.grantError}</p>}

      <div className="approval-actions">
        <button
          type="button"
          className="approval-button approval-allow"
          disabled={submitting !== null || !approval.options.some((option) => option.kind === "allow_once")}
          onClick={() => void decide("allow")}
          aria-label={`允许一次：${approval.summary}`}
          title="仅允许这一次操作"
        >
          {submitting === "allow" ? <LoaderCircle className="spin" size={15} /> : <Check size={15} />}
          允许一次
        </button>
        {canRemember && (
          <>
            <button
              type="button"
              className="approval-button"
              disabled={submitting !== null}
              onClick={() => void decide("allow", "task")}
              aria-label={`本任务内允许：${approval.summary}`}
              title="有目标时绑定当前目标，否则绑定当前对话；可在授权管理里撤销"
            >
              {submitting === "task" ? <LoaderCircle className="spin" size={15} /> : <FolderCheck size={15} />}
              本任务内允许
            </button>
            <button
              type="button"
              className="approval-button"
              disabled={submitting !== null}
              onClick={() => void decide("allow", "bot")}
              aria-label={`始终允许：${approval.summary}`}
              title="绑定此机器人、执行机与工作区，以后自动允许；可在授权管理里撤销"
            >
              {submitting === "bot" ? <LoaderCircle className="spin" size={15} /> : <ShieldOff size={15} />}
              始终允许
            </button>
          </>
        )}
        <button
          type="button"
          className="approval-button approval-deny"
          disabled={submitting !== null}
          onClick={() => void decide("deny")}
          aria-label={`拒绝操作：${approval.summary}`}
          title="拒绝这次操作"
        >
          {submitting === "deny" ? <LoaderCircle className="spin" size={15} /> : <X size={15} />}
          拒绝
        </button>
      </div>
      {isMemoryTool && (
        <p className="approval-note">
          记忆工具每次单独确认，不提供长期授权；搜索/提议的原文不会写入工具历史，提议必须在记忆面板由你确认。
        </p>
      )}
      {!canRemember && !isMemoryTool && !operation?.reason && (
        <p className="approval-note">
          {operation?.paths && operation.paths.length > 1
            ? "本次操作涉及多个路径，按规则每次都需确认。"
            : operation && (operation.kind === "shell" || operation.kind === "glob")
              ? "命令与搜索每次都需要确认，只提供一次允许。"
              : "本次操作无法安全绑定到路径，只提供一次允许。"}
        </p>
      )}
    </section>
  );
}
