import { countRender } from "../shared/performance";
import { markdownChunks, type MarkdownChunks } from "./chat/markdownChunks";
import { Activity, BookOpen, Check, CircleAlert, Compass, Eye, FileCode2, FileText, GitBranch, Pin, Play, RefreshCw, RotateCcw, Sparkles, ThumbsDown, ThumbsUp, Undo2, Volume2, VolumeX } from "lucide-react";
import { isValidElement, memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { isTtsSupported, speakText, stopSpeaking } from "../hooks/useVoiceInput";
import type { ApprovalInfo, BotInfo, MessageInfo, ModelOption, TeamChangeReceiptInfo, TurnInfo, TurnTraceInfo } from "../shared/types";
import { artifactIdForCodeBlock, findMessageDocArtifactId, isPreviewableCodeBlock, normalizeFenceLanguage } from "./artifacts";
import { BotFace, botMood } from "./BotFace";
import { describeLiveBotActivity, detectMentionMismatch } from "./chat/chatStatus.ts";
import { TurnTimelineSection } from "./chat/ToolCallHierarchy.tsx";
import { canRecoverSession, displayModelLabel, formatModelCodeTag } from "./uiLayout.ts";

const markdownPlugins = [remarkGfm];

interface MessageItemProps {
  message: MessageInfo;
  bots?: BotInfo[];
  engineModels?: readonly ModelOption[];
  trace?: TurnTraceInfo;
  turn?: TurnInfo;
  approvalRecords?: ApprovalInfo[];
  pendingApprovals?: ApprovalInfo[];
  sourceMessage?: MessageInfo;
  queued?: boolean;
  queuedReplyCount?: number;
  /** P5：群聊中本轮的路由来源标签，严格由持久化 routeKind 决定。 */
  routeLabel?: string;
  onOpenTrace?: (turnId: string) => void;
  onJumpToApproval?: (approvalId: string) => void;
  onExecutePlan?: (planText: string, messageId: string) => void;
  canEditFork?: boolean;
  onEditAndFork?: (messageId: string, editedText: string) => Promise<void>;
  onOpenChanges?: (filePath?: string) => void;
  onPreviewArtifact?: (artifactId: string) => void;
  /** B4：房间轮不提供“新会话重试”，由 Worker 明确拒绝并保持原路由。 */
  threadKind?: "direct" | "room" | "lane" | string;
  onRecoverTurn?: (turnId: string) => void;
  recoveringTurnId?: string | null;
  turnReceipts?: TeamChangeReceiptInfo[];
  onUndoTeamChange?: (receiptId: string) => void;
  onReactMessage?: (messageId: string, emoji: string) => void;
  onPinMessage?: (messageId: string, pinned: boolean) => void;
  onSelectThread?: (threadId: string) => void;
  voiceLang?: string;
}

function readCodeElementInfo(children: ReactNode): { language: string; codeText: string } | null {
  const first = Array.isArray(children) ? children[0] : children;
  if (!isValidElement(first)) return null;
  const childProps = first.props as { className?: unknown; children?: ReactNode };
  const className = typeof childProps.className === "string" ? childProps.className : "";
  const langMatch = /language-([^\s]+)/.exec(className);
  const language = normalizeFenceLanguage(langMatch?.[1] ?? "");
  const raw = Array.isArray(childProps.children)
    ? childProps.children.join("")
    : typeof childProps.children === "string" ? childProps.children : "";
  const codeText = raw.replace(/\r?\n$/, "");
  return codeText ? { language, codeText } : null;
}

function PreviewablePreBlock({
  messageId,
  children,
  onPreviewArtifact,
  ...rest
}: {
  messageId: string;
  children?: ReactNode;
  onPreviewArtifact?: (artifactId: string) => void;
  [key: string]: unknown;
}) {
  const info = readCodeElementInfo(children);
  if (!info || !onPreviewArtifact || !isPreviewableCodeBlock(info.language, info.codeText)) {
    return <pre {...(rest as any)}>{children}</pre>;
  }
  const artifactId = artifactIdForCodeBlock(messageId, info.language, info.codeText);
  return (
    <div className="code-block-shell">
      <div className="code-block-head">
        <span className="code-block-lang">{info.language || "code"}</span>
        <button
          type="button"
          className="code-preview-btn"
          onClick={() => onPreviewArtifact(artifactId)}
          title="在右侧预览抽屉打开此产物"
        >
          <Eye size={12} /><span>右侧预览</span>
        </button>
      </div>
      <pre {...(rest as any)}>{children}</pre>
    </div>
  );
}

function traceTone(trace: TurnTraceInfo | undefined): string {
  if (!trace) return "is-unknown";
  if (trace.outcome === "failed" || trace.outcome === "result_unknown") return "is-error";
  if (trace.outcome === "waiting_approval" || trace.outcome === "waiting_daemon") return "is-waiting";
  if (trace.outcome === "running" || trace.outcome === "queued") return "is-live";
  if (trace.outcome === "cancelled") return "is-muted";
  return "is-ok";
}

function collectReceiptFiles(tools: ToolActivityLike[], approvals: ApprovalInfo[]): string[] {
  const files = new Set<string>();
  for (const approval of approvals) {
    if (approval.operation?.path) files.add(approval.operation.path);
    for (const target of approval.operation?.paths ?? []) {
      if (target.path) files.add(target.path);
    }
  }
  for (const tool of tools) {
    if (tool.kind === "read" || tool.kind === "edit") {
      const candidate = tool.title.replace(/^(读取|修改|写入|编辑|read|edit|write)\s+/i, "").trim();
      if (candidate && candidate.length <= 140 && /[./\\]/.test(candidate)) files.add(candidate);
    }
  }
  return [...files].slice(0, 6);
}

function UserAttachments({ attachments }: { attachments: NonNullable<MessageInfo["attachments"]> }) {
  if (attachments.length === 0) return null;
  return (
    <div className="message-attachments">
      {attachments.map((attachment) => {
        const isImage = attachment.mimeType.startsWith("image/");
        return (
          <a
            key={attachment.id}
            className={isImage ? "message-attachment" : "message-attachment-file"}
            href={`/api/attachments/${encodeURIComponent(attachment.id)}`}
            target="_blank"
            rel="noreferrer"
            title={`${attachment.name} · ${Math.ceil(attachment.size / 1024)} KB`}
          >
            {isImage ? (
              <img src={`/api/attachments/${encodeURIComponent(attachment.id)}`} alt={attachment.name} loading="lazy" />
            ) : (
              <>
                <FileText size={14} />
                <span>{attachment.name}</span>
                <small>{Math.max(1, Math.ceil(attachment.size / 1024))} KB</small>
              </>
            )}
          </a>
        );
      })}
    </div>
  );
}

function UserDeliveryStatus({
  message,
  queued,
  queuedReplyCount,
}: {
  message: MessageInfo;
  queued?: boolean;
  queuedReplyCount?: number;
}) {
  if (message.deliveryMode === "steer") {
    if (message.steerStatus === "applied") {
      return (
        <span className="user-delivery-status is-applied" title="模型已收到这条插话并在当前轮内调整方向">
          <Check size={11} /> 引导已生效
        </span>
      );
    }
    if (message.steerStatus === "failed") {
      return (
        <span
          className="user-delivery-status is-failed"
          title={message.steerError || "当前轮次已结束或不支持插话，这条引导未能生效"}
        >
          <CircleAlert size={11} /> 引导未生效{message.steerError ? ` · ${message.steerError}` : ""}
        </span>
      );
    }
    return (
      <span className="user-delivery-status is-submitted" title="已提交给正在执行中的助手，等待本工具步骤后生效">
        <Sparkles size={11} /> 引导已提交
      </span>
    );
  }
  if (queued) {
    return (
      <span className="user-delivery-status is-queued" title="当前任务完成后将按顺序处理">
        <span className="mini-pulse" />
        已排队{queuedReplyCount && queuedReplyCount > 1 ? ` · ${queuedReplyCount} 项` : ""}
      </span>
    );
  }
  return null;
}

function UserMessageArticle({
  message,
  attachments,
  queued,
  queuedReplyCount,
  canEditFork,
  onEditAndFork,
  onPinMessage,
}: {
  message: MessageInfo;
  attachments: NonNullable<MessageInfo["attachments"]>;
  queued?: boolean;
  queuedReplyCount?: number;
  canEditFork?: boolean;
  onEditAndFork?: (messageId: string, editedText: string) => Promise<void>;
  onPinMessage?: (messageId: string, pinned: boolean) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState(message.text);
  const [forkBusy, setForkBusy] = useState(false);
  const showEditButton = Boolean(canEditFork && onEditAndFork && message.text.trim());

  return (
    <article className={`message message-user ${message.pinned ? "is-pinned" : ""}`} data-message-id={message.id} aria-label="你的消息">
      <div className="user-message-stack">
        <div className="user-bubble">
          {editing ? (
            <div className="message-edit-box">
              <textarea
                rows={3}
                value={editDraft}
                onChange={(event) => setEditDraft(event.target.value)}
                disabled={forkBusy}
                aria-label="编辑消息内容以创建分支会话"
              />
              <div className="message-edit-actions">
                <button
                  type="button"
                  className="message-edit-submit"
                  disabled={forkBusy || !editDraft.trim()}
                  onClick={() => {
                    if (!onEditAndFork || !editDraft.trim()) return;
                    setForkBusy(true);
                    void onEditAndFork(message.id, editDraft.trim())
                      .then(() => setEditing(false))
                      .finally(() => setForkBusy(false));
                  }}
                >
                  <GitBranch size={13} /> {forkBusy ? "正在分叉…" : "分叉并重发"}
                </button>
                <button type="button" className="message-edit-cancel" disabled={forkBusy} onClick={() => { setEditing(false); setEditDraft(message.text); }}>
                  取消
                </button>
              </div>
            </div>
          ) : (
            message.text && <div className="user-text">{message.text}</div>
          )}
          <UserAttachments attachments={attachments} />
          <UserDeliveryStatus message={message} queued={queued} queuedReplyCount={queuedReplyCount} />
        </div>
        {!editing && (showEditButton || onPinMessage) && (
          <div className="user-bubble-actions">
            {showEditButton && (
              <button
                type="button"
                className="user-edit-fork-btn"
                title="从此条消息修改并从新分支继续对话"
                onClick={() => { setEditDraft(message.text); setEditing(true); }}
              >
                <GitBranch size={12} /> 编辑重发
              </button>
            )}
            {onPinMessage && (
              <button
                type="button"
                className={`user-edit-fork-btn ${message.pinned ? "is-active" : ""}`}
                title={message.pinned ? "取消置顶" : "置顶为本会话重点"}
                onClick={() => onPinMessage(message.id, !message.pinned)}
              >
                <Pin size={12} /> {message.pinned ? "已置顶" : "置顶"}
              </button>
            )}
          </div>
        )}
      </div>
    </article>
  );
}

type ToolActivityLike = MessageInfo["tools"][number];

function WorkReceiptFooter({
  message,
  turn,
  trace,
  effectiveStatus,
  isUnknownResult,
  approvalRecords,
  hasTimeline,
  turnReceipts = [],
  onUndoTeamChange,
  onSelectThread,
  onOpenTrace,
  onOpenChanges,
}: {
  message: MessageInfo;
  turn: TurnInfo | undefined;
  trace: TurnTraceInfo | undefined;
  effectiveStatus: string | undefined;
  isUnknownResult: boolean;
  approvalRecords: ApprovalInfo[];
  hasTimeline: boolean;
  turnReceipts?: TeamChangeReceiptInfo[];
  onUndoTeamChange?: (receiptId: string) => void;
  onSelectThread?: (threadId: string) => void;
  onOpenTrace: ((turnId: string) => void) | undefined;
  onOpenChanges: ((filePath?: string) => void) | undefined;
}) {
  const receiptFiles = collectReceiptFiles(message.tools, approvalRecords);
  const deniedCount = approvalRecords.filter((item) => item.status === "denied").length;
  const hasException = effectiveStatus === "failed" || effectiveStatus === "cancelled" || isUnknownResult || deniedCount > 0;
  const childThreadIds = Array.from(new Set(
    message.tools
      .map((t) => /\[子会话:([a-zA-Z0-9-]+)\]/.exec(t.output ?? "")?.[1])
      .filter((id): id is string => Boolean(id)),
  ));
  const hasExtras = Boolean(turn?.autoCheckSummary) || turnReceipts.length > 0 || childThreadIds.length > 0;
  // TurnTimelineSection already shows tool counts, duration and the trace button.
  // Keep WorkReceiptFooter compact: show deliverable files or fallback trace row when no timeline is rendered.
  if (receiptFiles.length === 0 && !hasExtras && (hasTimeline || !hasException)) return null;

  const outcomeText = turn?.mode === "plan"
    ? "方案已生成"
    : turn?.mode === "learn"
      ? "经验已沉淀"
      : effectiveStatus === "failed"
        ? "执行未完成"
        : effectiveStatus === "cancelled"
          ? "已停止"
          : "已完成";

  return (
    <footer className="work-receipt" aria-label="本轮执行摘要">
      {(!hasTimeline || hasException) && (
        <div className="work-receipt-row">
          <span className={`work-receipt-outcome ${effectiveStatus === "failed" || isUnknownResult ? "is-error" : "is-ok"}`}>
            {outcomeText}
          </span>
          {deniedCount > 0 && <span>{deniedCount} 次已拒绝</span>}
          {trace?.durationMs !== undefined && !hasTimeline && <span>{(trace.durationMs / 1000).toFixed(1)}s</span>}
          {!hasTimeline && message.turnId && onOpenTrace && (
            <button type="button" className="work-receipt-trace-btn" onClick={() => onOpenTrace(message.turnId!)}>
              执行详情
              {trace && trace.counts.errors > 0 && <span className="trace-entry-dot" aria-label={`${trace.counts.errors} 个错误`} />}
            </button>
          )}
        </div>
      )}
      {receiptFiles.length > 0 && (
        <div className="work-receipt-files">
          <span>{effectiveStatus === "completed" && !isUnknownResult ? "交付文件" : "涉及文件"}</span>
          {receiptFiles.map((filePath) => (
            onOpenChanges ? (
              <button
                type="button"
                key={filePath}
                className="deliverable-file-card"
                onClick={() => onOpenChanges(filePath)}
                title={`打开变更抽屉对比 ${filePath}`}
              >
                <FileCode2 size={12} />
                <span>{filePath}</span>
              </button>
            ) : (
              <code key={filePath} title={filePath}>{filePath}</code>
            )
          ))}
        </div>
      )}
      {turn?.autoCheckSummary && (
        <details className={`work-receipt-checks ${turn.autoCheckSummary.passed ? "is-ok" : "is-error"}`}>
          <summary>
            {turn.autoCheckSummary.passed
              ? `✓ 自动检查通过（${turn.autoCheckSummary.total} 项）`
              : `✗ 自动检查失败（${turn.autoCheckSummary.failedCount}/${turn.autoCheckSummary.total} 项）`}
          </summary>
          {turn.autoCheckSummary.detail && <pre>{turn.autoCheckSummary.detail}</pre>}
        </details>
      )}
      {turnReceipts.length > 0 && (
        <div className="work-receipt-receipts">
          {turnReceipts.map((r) => (
            <div key={r.id} className="work-receipt-receipt-item">
              <span>{r.summary}</span>
              {r.undoneAt ? (
                <em className="receipt-undone-tag">已撤销</em>
              ) : r.undoable === false ? (
                <em className="receipt-undone-tag">不可撤销</em>
              ) : onUndoTeamChange ? (
                <button type="button" className="settings-inline-button" onClick={() => onUndoTeamChange(r.id)}>
                  <Undo2 size={12} /> 撤销
                </button>
              ) : null}
            </div>
          ))}
        </div>
      )}
      {childThreadIds.length > 0 && onSelectThread && (
        <div className="work-receipt-files">
          <span>跨模型复核</span>
          {childThreadIds.map((cid) => (
            <button key={cid} type="button" className="deliverable-file-card" onClick={() => onSelectThread(cid)}>
              <GitBranch size={12} /> 查看复核子会话
            </button>
          ))}
        </div>
      )}
    </footer>
  );
}

function AssistantNotices({
  message,
  visibleText,
  turn,
  showRecovery,
  onRecoverTurn,
  recoveringTurnId,
}: {
  message: MessageInfo;
  visibleText: string;
  turn: TurnInfo | undefined;
  showRecovery: boolean;
  onRecoverTurn: ((turnId: string) => void) | undefined;
  recoveringTurnId: string | null | undefined;
}) {
  return (
    <>
      {visibleText && visibleText !== message.text.trim() && (
        <div className="checkpoint-badge">已记录结构化检查点</div>
      )}
      {turn?.sessionRebuilt && (
        <div className="session-rebuilt-notice" role="status">
          <RefreshCw size={14} />
          <span>因推理档位残留且当前模型没有默认档位，已重建会话；之前会话的上下文不会自动恢复。</span>
        </div>
      )}
      {showRecovery && turn && (
        <div className="session-load-failed-notice" role="status">
          <div className="session-load-failed-text">
            <RotateCcw size={14} />
            <span>上次会话无法恢复，本轮没有提交给模型；新会话不会包含之前的上下文。</span>
          </div>
          <button
            type="button"
            className="session-recover-button"
            onClick={() => onRecoverTurn?.(turn.id)}
            disabled={recoveringTurnId === turn.id}
            title="用原消息新建一个干净的会话，只发送这一次；旧失败记录会保留"
          >
            {recoveringTurnId === turn.id ? "正在新建会话…" : "用新会话重试"}
          </button>
        </div>
      )}
    </>
  );
}

function AssistantStatusFooter({
  message,
  visibleText,
  effectiveStatus,
  isUnknownResult,
  turnError,
  turnMode,
  liveActivityLabel,
  pendingApprovalsForTurn,
  deniedCount,
  onExecutePlan,
  onJumpToApproval,
}: {
  message: MessageInfo;
  visibleText: string;
  effectiveStatus: string | undefined;
  isUnknownResult: boolean;
  turnError: string | undefined;
  turnMode: string | undefined;
  liveActivityLabel: string;
  pendingApprovalsForTurn: ApprovalInfo[];
  deniedCount: number;
  onExecutePlan: ((planText: string, messageId: string) => void) | undefined;
  onJumpToApproval: ((approvalId: string) => void) | undefined;
}) {
  const canExecutePlan = !message.streaming && turnMode === "plan" && effectiveStatus === "completed" && Boolean(visibleText) && Boolean(onExecutePlan);
  return (
    <>
      {canExecutePlan && (
        <div className="plan-execute-bar">
          <button type="button" className="plan-execute-button" onClick={() => onExecutePlan!(visibleText, message.id)}>
            <Play size={13} /> 将此方案填入执行草稿
          </button>
        </div>
      )}
      {message.streaming && (
        <div className="streaming-status" role="status">
          <span className="streaming-caret" />
          <span>{liveActivityLabel || (message.text ? "正在生成" : "正在思考")}</span>
        </div>
      )}
      {!message.streaming && pendingApprovalsForTurn.length > 0 && (
        <div className="message-turn-error is-approval" role="status">
          <CircleAlert size={14} />
          <span>等待审批：{pendingApprovalsForTurn[0]!.summary}</span>
          {onJumpToApproval && (
            <button type="button" className="message-jump-approval" onClick={() => onJumpToApproval(pendingApprovalsForTurn[0]!.id)}>
              去审批
            </button>
          )}
        </div>
      )}
      {!message.streaming && effectiveStatus === "queued" && !visibleText && pendingApprovalsForTurn.length === 0 && (
        <div className="queued-status" role="status"><span className="mini-pulse" /><span>{turnError || "排队中"}</span></div>
      )}
      {!message.streaming && (effectiveStatus === "failed" || isUnknownResult) && (
        <div className="message-turn-error" role="status">
          <CircleAlert size={14} />
          <span>{turnError || (isUnknownResult ? "执行结果未知，需核查后决定是否继续" : "本次回复未能完成")}</span>
        </div>
      )}
      {!message.streaming && deniedCount > 0 && effectiveStatus !== "failed" && (
        <div className="message-turn-error is-denied" role="status">
          <CircleAlert size={14} />
          <span>本轮有 {deniedCount} 项高风险操作被拒绝，仅在允许范围内继续完成</span>
        </div>
      )}
      {!message.streaming && effectiveStatus === "cancelled" && !visibleText && (
        <div className="queued-status is-cancelled" role="status"><span>{turnError || "已停止"}</span></div>
      )}
    </>
  );
}

function AssistantMessageHeader({
  speaker,
  routeLabel,
  planMode,
  learnMode,
  fallbackFromModel,
  model,
  modelTitle,
  mentionMismatch,
  showDebugMeta,
  showHeaderTrace,
  turnId,
  trace,
  docArtifactId,
  onOpenTrace,
  onPreviewArtifact,
}: {
  speaker: string;
  routeLabel: string | undefined;
  planMode: boolean;
  learnMode: boolean;
  fallbackFromModel?: string | undefined;
  model: string | undefined;
  modelTitle?: string | undefined;
  mentionMismatch: { expectedNames: string[]; actualName: string } | null;
  showDebugMeta: boolean;
  showHeaderTrace: boolean;
  turnId: string | undefined;
  trace: TurnTraceInfo | undefined;
  docArtifactId?: string | null;
  onOpenTrace: ((turnId: string) => void) | undefined;
  onPreviewArtifact: ((artifactId: string) => void) | undefined;
}) {
  return (
    <div className="assistant-meta">
      <div className="assistant-name">{speaker}</div>
      {mentionMismatch && (
        <span
          className="assistant-mismatch"
          title={`原消息 @ 了 ${mentionMismatch.expectedNames.join("、")}，实际由 ${mentionMismatch.actualName} 响应`}
        >
          原 @{mentionMismatch.expectedNames.join(" / ")} · 实际 {mentionMismatch.actualName} 响应
        </span>
      )}
      {showDebugMeta && routeLabel && <span className="assistant-route">{routeLabel}</span>}
      {planMode && <span className="assistant-mode-plan"><Compass size={11} /> 仅规划</span>}
      {learnMode && <span className="assistant-mode-learn"><BookOpen size={11} /> /learn 经验沉淀</span>}
      {fallbackFromModel && (
        <span
          className="assistant-fallback-badge"
          title={`主模型 ${fallbackFromModel} 临时异常，已自动切换备用模型兜底完成`}
        >
          <RotateCcw size={10} /> 已由备用模型兜底
        </span>
      )}
      {showDebugMeta && model && <span className="assistant-model" title={modelTitle}>{model}</span>}
      {docArtifactId && onPreviewArtifact && (
        <button type="button" className="code-preview-btn" onClick={() => onPreviewArtifact(docArtifactId)} title="在右侧预览抽屉打开整篇文档">
          <Eye size={12} /><span>文档预览</span>
        </button>
      )}
      {showHeaderTrace && turnId && onOpenTrace && (
        <button type="button" className={`trace-entry ${traceTone(trace)}`} onClick={() => onOpenTrace(turnId)} aria-haspopup="dialog" title="查看这一轮的执行详情">
          <Activity size={13} />
          <span>执行详情</span>
          {trace && trace.counts.errors > 0 && <span className="trace-entry-dot" aria-label={`${trace.counts.errors} 个错误`} />}
        </button>
      )}
    </div>
  );
}

function deriveAssistantStatus(message: MessageInfo, turn?: TurnInfo, queued?: boolean, trace?: TurnTraceInfo) {
  const effectiveStatus = message.streaming ? "running" : (turn?.status ?? (queued ? "queued" : undefined) ?? trace?.status);
  const turnError = turn?.error ?? trace?.error;
  const isUnknownResult = trace?.outcome === "result_unknown" || (effectiveStatus === "failed" && turn?.failureClass === "unknown");
  return { effectiveStatus, turnError, isUnknownResult };
}

interface BodyProps {
  messageId: string;
  visibleText: string;
  onPreviewArtifact?: (artifactId: string) => void;
}

const ReplyBody = memo(function ReplyBody({ streaming, visibleText, ...props }: BodyProps & { streaming: boolean }) {
  const previous = useRef<MarkdownChunks | undefined>(undefined);
  const chunks = streaming ? markdownChunks(visibleText, previous.current) : undefined;
  useLayoutEffect(() => { previous.current = chunks; }, [chunks]);
  if (!chunks) return <MarkdownBlock {...props} visibleText={visibleText} />;
  return <>
    {chunks.blocks.map((text, index) => <MarkdownBlock key={index} {...props} visibleText={text} />)}
    {chunks.tail && <MarkdownBlock key={chunks.blocks.length} {...props} visibleText={chunks.tail} />}
  </>;
});

const MarkdownBlock = memo(function MarkdownBlock({ messageId, visibleText, onPreviewArtifact }: BodyProps) {
  countRender("MarkdownBlock");
  return (
    <ReactMarkdown
      remarkPlugins={markdownPlugins}
      components={{
        a: ({ node: _node, ...linkProps }) => <a {...linkProps} target="_blank" rel="noreferrer" />,
        pre: ({ node: _node, children, ...preProps }) => (
          <PreviewablePreBlock messageId={messageId} onPreviewArtifact={onPreviewArtifact} {...preProps}>
            {children}
          </PreviewablePreBlock>
        ),
      }}
    >
      {visibleText}
    </ReactMarkdown>
  );
});

function AssistantMessageArticle(props: MessageItemProps) {
  const {
    message,
    bots,
    engineModels,
    trace,
    turn,
    approvalRecords = [],
    pendingApprovals = [],
    sourceMessage,
    queued,
    routeLabel,
    onOpenTrace,
    onJumpToApproval,
    onExecutePlan,
    onOpenChanges,
    onPreviewArtifact,
    threadKind,
    onRecoverTurn,
    recoveringTurnId,
    turnReceipts,
    onUndoTeamChange,
    onReactMessage,
    onPinMessage,
    onSelectThread,
    voiceLang,
  } = props;
  const [speaking, setSpeaking] = useState(false);
  useEffect(() => () => {
    if (speaking) stopSpeaking();
  }, [speaking]);
  const bot = message.botId ? bots?.find((item) => item.id === message.botId) : undefined;
  const speaker = bot?.name ?? "Zoo World";
  const modelDisplay = message.model ? displayModelLabel(message.model, engineModels) : undefined;
  const modelCodeTitle = message.model ? formatModelCodeTag(message.model) : undefined;
  const visibleText = message.text.replace(/\s*ASTER_CHECKPOINT:[\s\S]*$/, "").trim();
  const status = deriveAssistantStatus(message, turn, queued, trace);
  const pendingForTurn = pendingApprovals.filter((item) => item.status === "pending" && (!message.turnId || item.turnId === message.turnId));
  const deniedCount = approvalRecords.filter((item) => item.status === "denied").length;
  const mentionMismatch = detectMentionMismatch({ threadKind, sourceMessage, assistantMessage: message, turn, bots });
  const hasTimeline = Boolean(message.thought) || message.tools.length > 0 || approvalRecords.length > 0;
  const hasExceptionStatus = status.isUnknownResult
    || status.effectiveStatus === "failed"
    || status.effectiveStatus === "cancelled"
    || pendingForTurn.length > 0
    || deniedCount > 0;
  const showReceipt = !message.streaming && (hasTimeline || hasExceptionStatus || Boolean(turn?.autoCheckSummary) || Boolean(turnReceipts?.length) || message.tools.some((t) => /\[子会话:/.test(t.output ?? "")));
  const showDebugMeta = Boolean(
    mentionMismatch
    || hasExceptionStatus
    || (trace && trace.counts.errors > 0)
    || turn?.sessionRebuilt,
  );
  const showHeaderTrace = !hasTimeline && !hasExceptionStatus;
  const liveActivity = describeLiveBotActivity({ turn, message, pendingApprovals: pendingForTurn });
  const avatarMood = turn?.status === "waiting_approval" || pendingForTurn.length > 0
    ? "waiting"
    : (message.streaming || turn?.status === "running"
      ? (liveActivity.mood === "idle" ? botMood("running", Boolean(visibleText)) : liveActivity.mood)
      : "rest");

  return (
    <article className={`message message-assistant ${message.pinned ? "is-pinned" : ""}`} data-message-id={message.id} data-turn-id={message.turnId} aria-label={`${speaker} 的回复`}>
      <div className={`assistant-avatar ${bot?.avatar ? "has-emoji" : ""}`} aria-hidden="true">
        <BotFace avatar={bot?.avatar} seed={bot?.id} mood={avatarMood} />
      </div>
      <div className="assistant-body">
        <AssistantMessageHeader
          speaker={speaker}
          routeLabel={routeLabel}
          planMode={turn?.mode === "plan"}
          learnMode={turn?.mode === "learn"}
          fallbackFromModel={turn?.fallbackFromModel}
          model={modelDisplay}
          modelTitle={modelCodeTitle}
          mentionMismatch={mentionMismatch}
          showDebugMeta={showDebugMeta}
          showHeaderTrace={showHeaderTrace}
          turnId={message.turnId}
          trace={trace}
          docArtifactId={message.streaming ? null : findMessageDocArtifactId(visibleText, message.id)}
          onOpenTrace={onOpenTrace}
          onPreviewArtifact={onPreviewArtifact}
        />

        <AssistantNotices
          message={message}
          visibleText={visibleText}
          turn={turn}
          showRecovery={canRecoverSession(turn, { threadKind }) && Boolean(onRecoverTurn)}
          onRecoverTurn={onRecoverTurn}
          recoveringTurnId={recoveringTurnId}
        />

        {hasTimeline && (
          <TurnTimelineSection
            message={message}
            approvalRecords={approvalRecords}
            {...(trace ? { trace } : {})}
            {...(onOpenTrace ? { onOpenTrace } : {})}
          />
        )}

        {visibleText && (
          <div className="markdown">
            <ReplyBody messageId={message.id} visibleText={visibleText}
              streaming={!!message.streaming} onPreviewArtifact={onPreviewArtifact} />
          </div>
        )}

        {message.attachments?.map(file => (
          <section className="document-result" key={file.id}>
            <div>
              <strong>{file.name}</strong>
              <small>{Math.max(1, Math.ceil(file.size / 1024))} KB</small>
              <a href={`/api/attachments/${encodeURIComponent(file.id)}`} download={file.name}>下载文件</a>
            </div>
            {file.preview && <details>
              <summary>文字预览</summary>
              <pre>{file.preview}</pre>
            </details>}
          </section>
        ))}

        {showReceipt && (
          <WorkReceiptFooter
            message={message}
            turn={turn}
            trace={trace}
            effectiveStatus={status.effectiveStatus}
            isUnknownResult={status.isUnknownResult}
            approvalRecords={approvalRecords}
            hasTimeline={hasTimeline}
            turnReceipts={turnReceipts}
            onUndoTeamChange={onUndoTeamChange}
            onSelectThread={onSelectThread}
            onOpenTrace={onOpenTrace}
            onOpenChanges={onOpenChanges}
          />
        )}

        <AssistantStatusFooter
          message={message}
          visibleText={visibleText}
          effectiveStatus={status.effectiveStatus}
          isUnknownResult={status.isUnknownResult}
          turnError={status.turnError}
          turnMode={turn?.mode}
          liveActivityLabel={liveActivity.label}
          pendingApprovalsForTurn={pendingForTurn}
          deniedCount={deniedCount}
          onExecutePlan={onExecutePlan}
          onJumpToApproval={onJumpToApproval}
        />

        {!message.streaming && (onReactMessage || onPinMessage || (visibleText && isTtsSupported())) && (
          <div className="msg-social-bar" aria-label="消息快捷反馈、朗读与置顶">
            {onReactMessage && (
              <>
                <button
                  type="button"
                  className={`msg-social-btn ${message.reactions?.some((r) => r.emoji === "👍") ? "is-active" : ""}`}
                  onClick={() => onReactMessage(message.id, "👍")}
                  title={pendingForTurn.length > 0 ? "👍 赞并快速允许当前待审批操作" : "👍 认同/点赞"}
                >
                  <ThumbsUp size={12} />
                  {message.reactions?.find((r) => r.emoji === "👍")?.count ?? ""}
                </button>
                <button
                  type="button"
                  className={`msg-social-btn ${message.reactions?.some((r) => r.emoji === "👎") ? "is-active" : ""}`}
                  onClick={() => onReactMessage(message.id, "👎")}
                  title={pendingForTurn.length > 0 ? "👎 踩并拒绝当前待审批操作" : "👎 指出不妥（下轮会自动参考）"}
                >
                  <ThumbsDown size={12} />
                  {message.reactions?.find((r) => r.emoji === "👎")?.count ?? ""}
                </button>
              </>
            )}
            {onPinMessage && (
              <button
                type="button"
                className={`msg-social-btn ${message.pinned ? "is-active" : ""}`}
                onClick={() => onPinMessage(message.id, !message.pinned)}
                title={message.pinned ? "取消置顶" : "置顶为本会话重点（助手每轮自动参考）"}
              >
                <Pin size={12} />
                <span>{message.pinned ? "已置顶" : "置顶"}</span>
              </button>
            )}
            {visibleText && isTtsSupported() && (
              <button
                type="button"
                className={`msg-social-btn ${speaking ? "is-active" : ""}`}
                onClick={() => {
                  if (speaking) {
                    stopSpeaking();
                    setSpeaking(false);
                  } else {
                    const ok = speakText(visibleText, {
                      ...(voiceLang ? { lang: voiceLang } : {}),
                      onEnd: () => setSpeaking(false),
                    });
                    setSpeaking(ok);
                  }
                }}
                title={speaking ? "停止语音朗读" : "语音朗读这条回复"}
              >
                {speaking ? <VolumeX size={12} /> : <Volume2 size={12} />}
                <span>{speaking ? "停止" : "朗读"}</span>
              </button>
            )}
          </div>
        )}
      </div>
    </article>
  );
}

export const MessageItem = memo(function MessageItem(props: MessageItemProps) {
  countRender("MessageItem");
  const { message, queued, queuedReplyCount, canEditFork, onEditAndFork, onPinMessage } = props;
  if (message.role === "user") {
    return (
      <UserMessageArticle
        message={message}
        attachments={message.attachments ?? []}
        {...(queued !== undefined ? { queued } : {})}
        {...(queuedReplyCount !== undefined ? { queuedReplyCount } : {})}
        {...(canEditFork !== undefined ? { canEditFork } : {})}
        {...(onEditAndFork ? { onEditAndFork } : {})}
        {...(onPinMessage ? { onPinMessage } : {})}
      />
    );
  }
  return <AssistantMessageArticle {...props} />;
}, (previous, next) => {
  // Derived approval groups can be rebuilt even when their members did not change.
  const keys = Object.keys(previous) as (keyof MessageItemProps)[];
  return keys.length === Object.keys(next).length && keys.every((key) => {
    const a = previous[key];
    const b = next[key];
    return Object.is(a, b) || (Array.isArray(a) && Array.isArray(b)
      && a.length === b.length && a.every((item, i) => Object.is(item, b[i])));
  });
});
