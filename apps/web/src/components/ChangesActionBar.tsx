import { Bot, Check, FileCode2, FolderGit2, GitCommitHorizontal, LoaderCircle, MessageSquarePlus, ShieldCheck, Sparkles } from "lucide-react";
import { useEffect, useState } from "react";
import { api, readableError } from "../shared/api";
import type { BotInfo } from "../shared/types";

export interface DiffAnnotation {
  filePath: string;
  line: number;
  endLine?: number;
  text: string;
}

export function ChangesActionBar(props: {
  threadId: string;
  filePaths: string[];
  bots: BotInfo[];
  currentBotId?: string;
  annotations: DiffAnnotation[];
  onClearAnnotations: () => void;
  onSendAnnotations?: (prompt: string) => void;
  onCommitted: () => Promise<void>;
  onOpenThread?: (threadId: string) => void;
  onError: (msg: string) => void;
}) {
  const {
    threadId, filePaths, bots, currentBotId, annotations,
    onClearAnnotations, onSendAnnotations, onCommitted, onOpenThread, onError,
  } = props;
  const [selectedFiles, setSelectedFiles] = useState<string[]>(() => filePaths);
  const [commitMsg, setCommitMsg] = useState("");
  const [draftingMsg, setDraftingMsg] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [commitResult, setCommitResult] = useState("");
  const [reviewerId, setReviewerId] = useState<string>(
    () => bots.find((b) => b.id !== currentBotId && /review|audit|qa|审|测/i.test(`${b.name} ${b.roleDescription ?? ""}`))?.id
      ?? bots.find((b) => b.id !== currentBotId)?.id
      ?? bots[0]?.id
      ?? "",
  );
  const [rememberReviewer, setRememberReviewer] = useState(true);
  const [reviewing, setReviewing] = useState(false);

  useEffect(() => {
    setSelectedFiles((cur) => {
      const kept = cur.filter((p) => filePaths.includes(p));
      return kept.length > 0 ? kept : filePaths;
    });
  }, [filePaths]);

  const toggleFile = (path: string) => {
    setSelectedFiles((cur) => (cur.includes(path) ? cur.filter((p) => p !== path) : [...cur, path]));
  };

  const handleDraftCommitMsg = async () => {
    setDraftingMsg(true);
    onError("");
    try {
      const targetFiles = selectedFiles.length > 0 && selectedFiles.length < filePaths.length ? selectedFiles : undefined;
      const res = await api.draftThreadCommitMessage(threadId, targetFiles);
      if (res.message) setCommitMsg(res.message);
    } catch (err) {
      onError(readableError(err, "生成提交说明失败"));
    } finally {
      setDraftingMsg(false);
    }
  };

  const handleCommit = async () => {
    const msg = commitMsg.trim() || `chore: update ${selectedFiles.length || filePaths.length} files`;
    setCommitting(true);
    onError("");
    setCommitResult("");
    try {
      const targetFiles = selectedFiles.length > 0 && selectedFiles.length < filePaths.length ? selectedFiles : undefined;
      const res = await api.commitThreadChanges(threadId, { message: msg, ...(targetFiles ? { files: targetFiles } : {}) });
      if (!res.ok) {
        onError(res.error || "Git 提交失败");
        return;
      }
      setCommitMsg("");
      setCommitResult(res.summary || (res.hash ? `已提交 (${res.hash.slice(0, 7)})` : "已提交"));
      await onCommitted();
    } catch (err) {
      onError(readableError(err, "Git 提交失败"));
    } finally {
      setCommitting(false);
    }
  };

  const handleReview = async () => {
    setReviewing(true);
    onError("");
    try {
      const res = await api.reviewThreadChanges(threadId, {
        ...(reviewerId ? { reviewerBotId: reviewerId } : {}),
        remember: rememberReviewer,
      });
      if (res.thread?.id) {
        onOpenThread?.(res.thread.id);
      }
    } catch (err) {
      onError(readableError(err, "发起独立审查失败"));
    } finally {
      setReviewing(false);
    }
  };

  const handleSendAnnotations = () => {
    if (annotations.length === 0 || !onSendAnnotations) return;
    const lines = annotations.map((a) => {
      const ref = a.line <= 0 ? `${a.filePath}（整文件）` : (a.endLine && a.endLine > a.line ? `${a.filePath}#L${a.line}-L${a.endLine}` : `${a.filePath}#L${a.line}`);
      return `- \`${ref}\`: ${a.text}`;
    });
    onSendAnnotations(`请根据以下变更批注修改对应代码：\n${lines.join("\n")}`);
    onClearAnnotations();
  };

  return (
    <div className="changes-action-bar">
      {annotations.length > 0 && onSendAnnotations && (
        <div className="changes-action-group is-highlight">
          <span>
            <MessageSquarePlus size={14} /> 已标 {annotations.length} 条行批注
          </span>
          <button type="button" className="settings-inline-button is-primary" onClick={handleSendAnnotations}>
            发回助手修改
          </button>
          <button type="button" className="settings-inline-button" onClick={onClearAnnotations}>
            清空
          </button>
        </div>
      )}

      {filePaths.length > 0 && (
        <>
          <div className="changes-action-group">
            <label className="changes-inline-label" title="选择由另一位伙伴做只读独立评审">
              <ShieldCheck size={14} />
              <span>独立审查</span>
            </label>
            <select
              className="changes-select"
              value={reviewerId}
              disabled={reviewing}
              onChange={(e) => setReviewerId(e.target.value)}
              aria-label="选择代码审查伙伴"
            >
              {bots.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}{b.id === currentBotId ? "（当前）" : ""}
                </option>
              ))}
            </select>
            <label className="changes-checkbox-label">
              <input type="checkbox" checked={rememberReviewer} onChange={(e) => setRememberReviewer(e.target.checked)} />
              <span>记住</span>
            </label>
            <button type="button" className="settings-inline-button" disabled={reviewing || bots.length === 0} onClick={() => void handleReview()}>
              {reviewing ? <LoaderCircle size={13} className="spin" /> : <Bot size={13} />} 只读审查
            </button>
          </div>

          <div className="changes-commit-box">
            <div className="changes-commit-files" title="勾选要纳入本次提交的文件">
              <FolderGit2 size={13} />
              {filePaths.slice(0, 8).map((path) => (
                <label key={path} className="changes-file-check">
                  <input
                    type="checkbox"
                    checked={selectedFiles.includes(path)}
                    onChange={() => toggleFile(path)}
                  />
                  <span>{path.split("/").pop() || path}</span>
                </label>
              ))}
              {filePaths.length > 8 && <span className="changes-more-hint">共 {filePaths.length} 个</span>}
            </div>
            <div className="changes-commit-row">
              <input
                type="text"
                className="changes-commit-input"
                value={commitMsg}
                disabled={committing || draftingMsg}
                onChange={(e) => setCommitMsg(e.target.value)}
                placeholder={`Commit 说明（留空默认：chore: update ${filePaths.length} files）`}
              />
              <button
                type="button"
                className="settings-inline-button"
                disabled={committing || draftingMsg}
                onClick={() => void handleDraftCommitMsg()}
                title="根据当前改动自动起草 Git 提交说明"
              >
                {draftingMsg ? <LoaderCircle size={13} className="spin" /> : <Sparkles size={13} />}
                起草说明
              </button>
              <button
                type="button"
                className="settings-inline-button is-primary"
                disabled={committing || draftingMsg}
                onClick={() => void handleCommit()}
              >
                {committing ? <LoaderCircle size={13} className="spin" /> : <GitCommitHorizontal size={13} />}
                {committing ? "提交中…" : "提交 Git"}
              </button>
            </div>
            {commitResult && (
              <div className="changes-commit-ok">
                <Check size={13} /> <FileCode2 size={12} /> <span>{commitResult}</span>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
