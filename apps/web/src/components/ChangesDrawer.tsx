import { CircleAlert, FileCode2, FileDiff, FolderGit2, GitCommitHorizontal, LoaderCircle, MessageSquarePlus, RefreshCw, RotateCcw, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, readableError } from "../shared/api";
import { useOverlayLayer } from "../hooks/useOverlayLayer";
import type { BotInfo, ThreadChangesResponse, WorkspaceChangeFile } from "../shared/types";
import { ChangesActionBar, type DiffAnnotation } from "./ChangesActionBar";

const statusBadge: Record<WorkspaceChangeFile["status"], { label: string; cls: string }> = {
  added: { label: "新增 A", cls: "is-add" },
  modified: { label: "修改 M", cls: "is-mod" },
  deleted: { label: "删除 D", cls: "is-del" },
  renamed: { label: "重命名 R", cls: "is-mod" },
  untracked: { label: "新文件 ?", cls: "is-add" },
};

function matchesFilePath(candidate: string, target?: string | null): boolean {
  if (!target) return false;
  const normCandidate = candidate.replaceAll("\\", "/").toLowerCase();
  const normTarget = target.replaceAll("\\", "/").toLowerCase();
  return normCandidate === normTarget || normTarget.endsWith(`/${normCandidate}`) || normCandidate.endsWith(`/${normTarget}`);
}

export function ChangesDrawer({
  threadId,
  initialFile,
  bots = [],
  currentBotId,
  onSendAnnotations,
  onOpenThread,
  onClose,
}: {
  threadId: string;
  initialFile?: string | null;
  bots?: BotInfo[];
  currentBotId?: string;
  onSendAnnotations?: (prompt: string) => void;
  onOpenThread?: (threadId: string) => void;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [data, setData] = useState<ThreadChangesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [selectedPath, setSelectedPath] = useState<string>("");
  const [confirmUndoPath, setConfirmUndoPath] = useState<string | null>(null);
  const [undoing, setUndoing] = useState(false);
  const [annotations, setAnnotations] = useState<DiffAnnotation[]>([]);
  const [draftNote, setDraftNote] = useState<{ line: number; endLine?: number; text: string } | null>(null);
  const [activeTab, setActiveTab] = useState<"working" | "commits">("working");
  const [expandDiffView, setExpandDiffView] = useState(false);

  useOverlayLayer({
    active: true,
    priority: 30,
    containerRef: panelRef,
    initialFocusRef: closeRef,
    trapFocus: true,
    restoreFocus: true,
    fallbackRestoreSelectors: [".changes-trigger-button", ".mobile-menu-button"],
    onEscape: onClose,
  });

  const loadChanges = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const next = await api.threadChanges(threadId);
      setData(next);
      setSelectedPath((current) => {
        if (initialFile) {
          const hit = next.files.find((item) => matchesFilePath(item.path, initialFile));
          if (hit) return hit.path;
        }
        if (current && next.files.some((item) => item.path === current)) return current;
        return next.files[0]?.path ?? "";
      });
    } catch (err) {
      setError(readableError(err, "读取工作区变更失败"));
    } finally {
      setLoading(false);
    }
  }, [initialFile, threadId]);

  useEffect(() => {
    void loadChanges();
  }, [loadChanges]);

  const activeFile = useMemo(
    () => data?.files.find((item) => item.path === selectedPath) ?? data?.files[0],
    [data?.files, selectedPath],
  );

  const diffLines = useMemo(
    () => (activeFile ? activeFile.diff.split(/\r?\n/) : []),
    [activeFile],
  );

  const hunkRanges = useMemo(() => {
    const map = new Map<number, string>();
    if (!activeFile) return map;
    for (let i = 0; i < diffLines.length; i += 1) {
      if (!diffLines[i]!.startsWith("@@")) continue;
      let end = i + 1;
      while (end < diffLines.length && !diffLines[end]!.startsWith("@@") && !diffLines[end]!.startsWith("diff ")) {
        end += 1;
      }
      map.set(i, [`--- a/${activeFile.path}`, `+++ b/${activeFile.path}`, ...diffLines.slice(i, end)].join("\n"));
    }
    return map;
  }, [activeFile, diffLines]);

  const handleRevertFile = async (filePath: string, hunkPatch?: string) => {
    setUndoing(true);
    setError("");
    try {
      await api.revertThreadChange(threadId, filePath, hunkPatch);
      setConfirmUndoPath(null);
      await loadChanges();
    } catch (err) {
      setError(readableError(err, hunkPatch ? "撤销该段改动失败" : "撤销文件修改失败"));
    } finally {
      setUndoing(false);
    }
  };

  return (
    <div className="changes-overlay" onClick={onClose}>
      <section
        ref={panelRef}
        className="changes-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="工作区变更与交付 Diff"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="changes-drawer-header">
          <div className="changes-drawer-title">
            <FileDiff size={18} />
            <div>
              <h2>变更与交付产物</h2>
              {data?.cwd && <small title={data.cwd}>{data.cwd}</small>}
            </div>
          </div>
          <div className="changes-drawer-actions">
            {data?.commits && data.commits.length > 0 && (
              <div className="changes-tabs" role="tablist" aria-label="变更视图切换">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "working"}
                  className={`settings-inline-button ${activeTab === "working" ? "is-primary" : ""}`}
                  onClick={() => setActiveTab("working")}
                >
                  未提交 ({data.files.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "commits"}
                  className={`settings-inline-button ${activeTab === "commits" ? "is-primary" : ""}`}
                  onClick={() => setActiveTab("commits")}
                >
                  <GitCommitHorizontal size={12} /> 提交记录 ({data.commits.length})
                </button>
              </div>
            )}
            <button type="button" className="settings-inline-button" onClick={() => void loadChanges()} disabled={loading}>
              <RefreshCw size={13} className={loading ? "spin" : ""} /> 刷新
            </button>
            <button ref={closeRef} type="button" className="icon-button" onClick={onClose} aria-label="关闭变更面板">
              <X size={19} />
            </button>
          </div>
        </header>

        {(error || data?.error) && (
          <div className="changes-banner" role="status">
            <CircleAlert size={15} />
            <span>{error || data?.error}</span>
          </div>
        )}

        <div className="changes-body">
          {loading && !data ? (
            <div className="changes-empty">
              <LoaderCircle size={20} className="spin" />
              <span>正在检查工作区 Git 变更…</span>
            </div>
          ) : activeTab === "commits" && data?.commits ? (
            <div className="changes-commit-history" aria-label="最近 Git 提交记录">
              {data.commits.map((c) => (
                <div key={c.hash} className="changes-commit-history-row">
                  <code className="changes-commit-hash">{c.hash}</code>
                  <div className="changes-commit-history-copy">
                    <strong>{c.summary}</strong>
                    <small>{c.author} · {new Date(c.timestamp).toLocaleString()}</small>
                  </div>
                </div>
              ))}
            </div>
          ) : data && data.files.length === 0 ? (
            <div className="changes-empty">
              <FolderGit2 size={24} />
              <strong>{data.isGitRepo ? "工作区干净，暂无未提交改动" : "当前目录不是 Git 仓库或无法读取 Git 变更"}</strong>
              <span>{data.goalChangesets.length > 0 ? "下方保留了本会话目标步骤的冻结变更记录。" : "对代码或文档做出修改后，可在此逐行对比 diff。"}</span>
            </div>
          ) : data ? (
            <div className="changes-split">
              <aside className="changes-file-list" aria-label="变更文件列表">
                {data.files.map((file) => {
                  const badge = statusBadge[file.status];
                  const isActive = activeFile?.path === file.path;
                  return (
                    <button
                      type="button"
                      key={file.path}
                      className={`changes-file-item ${isActive ? "is-active" : ""}`}
                      onClick={() => {
                        setSelectedPath(file.path);
                        setConfirmUndoPath(null);
                      }}
                      title={file.path}
                    >
                      <span className={`changes-status-badge ${badge.cls}`}>{badge.label}</span>
                      <span className="changes-file-path">{file.path}</span>
                      <span className="changes-file-stat">
                        {file.additions > 0 && <em className="is-add">+{file.additions}</em>}
                        {file.deletions > 0 && <em className="is-del">-{file.deletions}</em>}
                      </span>
                    </button>
                  );
                })}
              </aside>
              <div className="diff-viewer" aria-label="文件行级 diff">
                {activeFile && (
                  <>
                    <div className="diff-viewer-head">
                      <FileCode2 size={14} />
                      <code>{activeFile.path}</code>
                      {activeFile.truncated && <span className="settings-pill">已截断大文件</span>}
                      <div className="diff-viewer-undo">
                        <button
                          type="button"
                          className="settings-inline-button"
                          onClick={() => setDraftNote({
                            line: 0,
                            text: annotations.find((a) => a.filePath === activeFile.path && a.line === 0)?.text ?? "",
                          })}
                          title="对整个文件添加一条批注"
                        >
                          <MessageSquarePlus size={12} /> 批注整文件
                        </button>
                        <button
                          type="button"
                          className={`settings-inline-button ${expandDiffView ? "is-primary" : ""}`}
                          onClick={() => setExpandDiffView((v) => !v)}
                          title="展开完整 diff 高度与自动折行"
                        >
                          {expandDiffView ? "收起视图" : "展开全部"}
                        </button>
                        {confirmUndoPath === activeFile.path ? (
                          <>
                            <span className="diff-undo-warn">将丢弃该文件未提交修改，是否继续？</span>
                            <button
                              type="button"
                              className="settings-inline-button is-danger"
                              disabled={undoing}
                              onClick={() => void handleRevertFile(activeFile.path)}
                            >
                              {undoing ? "撤销中…" : "确认撤销"}
                            </button>
                            <button
                              type="button"
                              className="settings-inline-button"
                              disabled={undoing}
                              onClick={() => setConfirmUndoPath(null)}
                            >
                              取消
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="settings-inline-button"
                            disabled={undoing}
                            onClick={() => setConfirmUndoPath(activeFile.path)}
                            title="撤销此文件在当前工作区中的未提交变更"
                          >
                            <RotateCcw size={12} /> 撤销修改
                          </button>
                        )}
                      </div>
                    </div>
                    {draftNote?.line === 0 && (
                      <div className="diff-annotation-editor">
                        <MessageSquarePlus size={13} />
                        <input
                          type="text"
                          value={draftNote.text}
                          autoFocus
                          placeholder={`对 ${activeFile.path}（整文件）添加修改意见…`}
                          onChange={(e) => setDraftNote({ line: 0, text: e.target.value })}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && draftNote.text.trim()) {
                              const txt = draftNote.text.trim();
                              setAnnotations((cur) => [
                                ...cur.filter((a) => !(a.filePath === activeFile.path && a.line === 0)),
                                { filePath: activeFile.path, line: 0, text: txt },
                              ]);
                              setDraftNote(null);
                            } else if (e.key === "Escape") setDraftNote(null);
                          }}
                        />
                        <button
                          type="button"
                          className="settings-inline-button is-primary"
                          onClick={() => {
                            const txt = draftNote.text.trim();
                            if (txt) {
                              setAnnotations((cur) => [
                                ...cur.filter((a) => !(a.filePath === activeFile.path && a.line === 0)),
                                { filePath: activeFile.path, line: 0, text: txt },
                              ]);
                            }
                            setDraftNote(null);
                          }}
                        >
                          保存
                        </button>
                        <button type="button" className="settings-inline-button" onClick={() => setDraftNote(null)}>取消</button>
                      </div>
                    )}
                    {draftNote?.line !== 0 && annotations.some((a) => a.filePath === activeFile.path && a.line === 0) && (
                      <div className="diff-annotation-pill">
                        <MessageSquarePlus size={12} />
                        <span>[整文件] {annotations.find((a) => a.filePath === activeFile.path && a.line === 0)?.text}</span>
                      </div>
                    )}
                    <pre className={`diff-code ${expandDiffView ? "is-expanded" : ""}`}>
                      {diffLines.map((line, index) => {
                        const cls = line.startsWith("+") && !line.startsWith("+++")
                          ? "diff-line-add"
                          : line.startsWith("-") && !line.startsWith("---")
                            ? "diff-line-del"
                            : line.startsWith("@@")
                              ? "diff-line-hunk"
                              : line.startsWith("---") || line.startsWith("+++") || line.startsWith("diff ")
                                ? "diff-line-meta"
                                : "diff-line-ctx";
                        const lineNum = index + 1;
                        const hunkPatch = hunkRanges.get(index);
                        const inRange = Boolean(
                          draftNote && draftNote.line > 0
                          && lineNum >= draftNote.line
                          && lineNum <= (draftNote.endLine ?? draftNote.line),
                        );
                        const existingNote = annotations.find((a) => a.filePath === activeFile.path && a.line === lineNum);
                        return (
                          <div key={index}>
                            <div
                              className={`diff-line ${cls} ${inRange ? "is-annotating" : ""}`}
                              onClick={(e) => {
                                if (e.shiftKey && draftNote && draftNote.line > 0) {
                                  const start = Math.min(draftNote.line, lineNum);
                                  const end = Math.max(draftNote.line, lineNum);
                                  setDraftNote({ line: start, ...(end > start ? { endLine: end } : {}), text: draftNote.text });
                                } else {
                                  setDraftNote({
                                    line: lineNum,
                                    text: existingNote?.text ?? "",
                                  });
                                }
                              }}
                              title="点击为这一行添加修改批注（Shift+点击另一行可选中多行范围）"
                            >
                              <span className="diff-ln">{lineNum}</span>
                              <span className="diff-text">{line || " "}</span>
                              {hunkPatch && activeFile.status === "modified" && (
                                <button
                                  type="button"
                                  className="diff-hunk-revert-btn"
                                  disabled={undoing}
                                  onClick={(ev) => {
                                    ev.stopPropagation();
                                    void handleRevertFile(activeFile.path, hunkPatch);
                                  }}
                                  title="仅撤销这一个 Diff 片段的修改"
                                >
                                  撤回此段
                                </button>
                              )}
                            </div>
                            {draftNote && draftNote.line > 0 && lineNum === (draftNote.endLine ?? draftNote.line) && (
                              <div className="diff-annotation-editor">
                                <MessageSquarePlus size={13} />
                                <input
                                  type="text"
                                  value={draftNote.text}
                                  autoFocus
                                  placeholder={`对 ${activeFile.path}#L${draftNote.line}${draftNote.endLine ? `-L${draftNote.endLine}` : ""} 添加修改意见…`}
                                  onChange={(e) => setDraftNote({ ...draftNote, text: e.target.value })}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter" && draftNote.text.trim()) {
                                      const txt = draftNote.text.trim();
                                      setAnnotations((cur) => [
                                        ...cur.filter((a) => !(a.filePath === activeFile.path && a.line === draftNote.line)),
                                        {
                                          filePath: activeFile.path,
                                          line: draftNote.line,
                                          ...(draftNote.endLine ? { endLine: draftNote.endLine } : {}),
                                          text: txt,
                                        },
                                      ]);
                                      setDraftNote(null);
                                    } else if (e.key === "Escape") {
                                      setDraftNote(null);
                                    }
                                  }}
                                />
                                <button
                                  type="button"
                                  className="settings-inline-button is-primary"
                                  onClick={() => {
                                    const txt = draftNote.text.trim();
                                    if (txt) {
                                      setAnnotations((cur) => [
                                        ...cur.filter((a) => !(a.filePath === activeFile.path && a.line === draftNote.line)),
                                        {
                                          filePath: activeFile.path,
                                          line: draftNote.line,
                                          ...(draftNote.endLine ? { endLine: draftNote.endLine } : {}),
                                          text: txt,
                                        },
                                      ]);
                                    }
                                    setDraftNote(null);
                                  }}
                                >
                                  保存
                                </button>
                                <button type="button" className="settings-inline-button" onClick={() => setDraftNote(null)}>取消</button>
                              </div>
                            )}
                            {!(draftNote && draftNote.line > 0 && lineNum === (draftNote.endLine ?? draftNote.line)) && existingNote && (
                              <div className="diff-annotation-pill">
                                <MessageSquarePlus size={12} />
                                <span>{existingNote.endLine ? `[#L${existingNote.line}-L${existingNote.endLine}] ` : ""}{existingNote.text}</span>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </pre>
                  </>
                )}
              </div>
            </div>
          ) : null}

          {data && data.files.length > 0 && (
            <ChangesActionBar
              threadId={threadId}
              filePaths={data.files.map((f) => f.path)}
              bots={bots}
              currentBotId={currentBotId}
              annotations={annotations}
              onClearAnnotations={() => setAnnotations([])}
              onSendAnnotations={(prompt) => {
                onSendAnnotations?.(prompt);
                onClose();
              }}
              onCommitted={loadChanges}
              onOpenThread={(tid) => {
                onOpenThread?.(tid);
                onClose();
              }}
              onError={setError}
            />
          )}

          {data && data.goalChangesets.length > 0 && (
            <section className="changes-goal-section">
              <h3>目标步骤冻结变更集（{data.goalChangesets.length} 步）</h3>
              <div className="changes-goal-list">
                {data.goalChangesets.map((item) => (
                  <details key={item.stepId} className="changes-goal-card">
                    <summary>
                      <strong>{item.goalTitle} · 第 {item.stepSeq} 步 {item.stepTitle}</strong>
                      <span>{item.entries.length} 项文件变动</span>
                    </summary>
                    <ul>
                      {item.entries.map((entry) => (
                        <li key={`${item.stepId}:${entry.path}`}>
                          <span className={`changes-status-badge ${entry.action === "delete" ? "is-del" : entry.action === "modify" ? "is-mod" : "is-add"}`}>{entry.action}</span>
                          <code>{entry.path}</code>
                        </li>
                      ))}
                    </ul>
                  </details>
                ))}
              </div>
            </section>
          )}
        </div>
      </section>
    </div>
  );
}
