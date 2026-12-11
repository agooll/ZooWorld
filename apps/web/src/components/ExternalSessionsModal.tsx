import { CircleAlert, Download, FileArchive, Folder, History, LoaderCircle, MessageSquare, RefreshCw, Undo2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useOverlayLayer } from "../hooks/useOverlayLayer";
import { api, readableError } from "../shared/api";
import type { BotInfo, ExternalImportRecord, ExternalSessionSummary, ThreadInfo } from "../shared/types";

const SOURCE_LABELS: Record<string, string> = {
  claude: "Claude Code / Claude",
  codex: "Codex CLI",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  cursor: "Cursor",
  chatgpt: "ChatGPT",
  gemini: "Gemini",
};

export function ExternalSessionsModal(props: {
  open: boolean;
  bots: BotInfo[];
  onClose: () => void;
  onImported: (thread: ThreadInfo) => void;
}) {
  const { open, bots, onClose, onImported } = props;
  const panelRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [sessions, setSessions] = useState<ExternalSessionSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [importingPath, setImportingPath] = useState<string | null>(null);
  const [botId, setBotId] = useState<string>("");
  const [filter, setFilter] = useState("");
  const [archiveFile, setArchiveFile] = useState<{ filename: string; contentBase64: string } | null>(null);
  const [archiveConvs, setArchiveConvs] = useState<Array<{ index: number; source: string; title: string; updatedAt: number; messageCount: number; preview: string }>>([]);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [importHistory, setImportHistory] = useState<ExternalImportRecord[]>([]);
  const [undoingId, setUndoingId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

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
      const [res, histRes] = await Promise.all([
        api.externalSessions(),
        api.externalImports().catch(() => ({ imports: [] as ExternalImportRecord[] })),
      ]);
      setSessions(res.sessions ?? []);
      setImportHistory(histRes.imports ?? []);
      if (res.error) setError(res.error);
    } catch (err) {
      setError(readableError(err, "读取本机外部 AI 对话列表失败"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  if (!open) return null;

  const q = filter.trim().toLowerCase();
  const visible = q
    ? sessions.filter((s) => `${s.title} ${s.source} ${s.cwd ?? ""} ${s.preview}`.toLowerCase().includes(q))
    : sessions;

  const handleImport = async (item: ExternalSessionSummary) => {
    setImportingPath(item.filePath);
    setError("");
    try {
      const res = await api.importExternalSession({
        source: item.source,
        filePath: item.filePath,
        ...(botId ? { botId } : {}),
      });
      onImported(res.thread);
      onClose();
    } catch (err) {
      setError(readableError(err, "导入会话失败"));
    } finally {
      setImportingPath(null);
    }
  };

  const handlePickArchive = async (file: File | undefined) => {
    if (!file) return;
    setArchiveBusy(true);
    setError("");
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      let binary = "";
      const chunk = 0x8000;
      for (let i = 0; i < buf.length; i += chunk) {
        binary += String.fromCharCode(...buf.subarray(i, i + chunk));
      }
      const contentBase64 = btoa(binary);
      const res = await api.importExternalSessionArchive({ filename: file.name, contentBase64, listOnly: true });
      const list = res.conversations ?? [];
      setArchiveFile({ filename: file.name, contentBase64 });
      setArchiveConvs(list);
      if (list.length === 1) {
        const imported = await api.importExternalSessionArchive({
          filename: file.name,
          contentBase64,
          conversationIndex: list[0]!.index,
          ...(botId ? { botId } : {}),
        });
        if (imported.thread) {
          onImported(imported.thread);
          onClose();
        }
      }
    } catch (err) {
      setError(readableError(err, "读取导出包失败，请确认是 ChatGPT / Claude / Gemini 官方导出的 ZIP 或 JSON 文件"));
    } finally {
      setArchiveBusy(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const handleImportArchiveConv = async (index: number) => {
    if (!archiveFile) return;
    setImportingPath(`archive:${index}`);
    setError("");
    try {
      const res = await api.importExternalSessionArchive({
        filename: archiveFile.filename,
        contentBase64: archiveFile.contentBase64,
        conversationIndex: index,
        ...(botId ? { botId } : {}),
      });
      if (res.thread) {
        onImported(res.thread);
        onClose();
      }
    } catch (err) {
      setError(readableError(err, "导入压缩包对话失败"));
    } finally {
      setImportingPath(null);
    }
  };

  const handleUndoImport = async (record: ExternalImportRecord) => {
    setUndoingId(record.id);
    setError("");
    try {
      await api.undoExternalImport(record.id);
      setImportHistory((cur) => cur.map((item) => (
        item.id === record.id ? { ...item, undoneAt: Date.now() } : item
      )));
    } catch (err) {
      setError(readableError(err, "撤销导入失败"));
    } finally {
      setUndoingId(null);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <section
        ref={panelRef}
        className="modal-card external-sessions-modal"
        role="dialog"
        aria-modal="true"
        aria-label="从本机其他 AI 客户端或导出包导入历史对话"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="modal-head">
          <div className="modal-title-row">
            <History size={18} />
            <div>
              <h2>导入外部 AI 对话</h2>
              <small>支持扫描本机 Claude / Codex / OpenCode / Antigravity / Cursor，或上传 ChatGPT / Claude / Gemini 导出包</small>
            </div>
          </div>
          <div className="modal-head-actions">
            <input
              ref={fileInputRef}
              type="file"
              accept=".zip,.json,.jsonl"
              hidden
              onChange={(e) => void handlePickArchive(e.target.files?.[0])}
            />
            <button
              type="button"
              className="settings-inline-button"
              disabled={archiveBusy}
              onClick={() => fileInputRef.current?.click()}
              title="上传 ChatGPT / Claude / Gemini 导出的 ZIP 或 conversations.json"
            >
              {archiveBusy ? <LoaderCircle size={13} className="spin" /> : <FileArchive size={13} />}
              上传 ZIP / JSON
            </button>
            <button type="button" className="settings-inline-button" disabled={loading} onClick={() => void load()}>
              <RefreshCw size={13} className={loading ? "spin" : ""} /> 刷新
            </button>
            <button ref={closeRef} type="button" className="icon-button" aria-label="关闭" onClick={onClose}>
              <X size={18} />
            </button>
          </div>
        </header>

        <div className="external-sessions-toolbar">
          <input
            type="search"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="按标题、目录或工具筛选…"
            aria-label="筛选外部会话"
          />
          <select value={botId} onChange={(e) => setBotId(e.target.value)} aria-label="导入后分配的伙伴">
            <option value="">默认助手</option>
            {bots.map((b) => (
              <option key={b.id} value={b.id}>{b.name}</option>
            ))}
          </select>
        </div>

        {error && (
          <div className="changes-banner" role="status">
            <CircleAlert size={15} />
            <span>{error}</span>
          </div>
        )}

        <div className="external-sessions-list">
          {importHistory.length > 0 && (
            <div className="external-archive-group external-import-history">
              <div className="external-archive-head">
                <strong><History size={13} /> 最近导入记录（支持一键撤销）</strong>
                <small>{importHistory.filter((i) => !i.undoneAt).length} 条可撤销</small>
              </div>
              {importHistory.slice(0, 6).map((rec) => (
                <div key={rec.id} className={`external-session-card is-history ${rec.undoneAt ? "is-undone" : ""}`}>
                  <div className="external-session-main">
                    <div className="external-session-meta">
                      <span className="settings-pill">{SOURCE_LABELS[rec.source] ?? rec.source}</span>
                      <strong>{rec.title}</strong>
                      <small>{rec.messageCount} 条 · {new Date(rec.importedAt).toLocaleString()}</small>
                    </div>
                  </div>
                  {rec.undoneAt ? (
                    <span className="receipt-undone-tag">已撤销</span>
                  ) : (
                    <button
                      type="button"
                      className="settings-inline-button is-danger"
                      disabled={undoingId === rec.id}
                      onClick={() => void handleUndoImport(rec)}
                      title="删除这次导入产生的会话与消息"
                    >
                      {undoingId === rec.id ? <LoaderCircle size={12} className="spin" /> : <Undo2 size={12} />}
                      撤销导入
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
          {archiveFile && archiveConvs.length > 0 && (
            <div className="external-archive-group">
              <div className="external-archive-head">
                <strong><FileArchive size={13} /> 已解析导出包：{archiveFile.filename}（{archiveConvs.length} 个会话）</strong>
                <button type="button" className="settings-inline-button" onClick={() => { setArchiveFile(null); setArchiveConvs([]); }}>清除</button>
              </div>
              {archiveConvs.map((conv) => (
                <div key={`arc:${conv.index}`} className="external-session-card">
                  <div className="external-session-main">
                    <div className="external-session-meta">
                      <span className="settings-pill">{SOURCE_LABELS[conv.source] ?? conv.source}</span>
                      <strong>{conv.title}</strong>
                      <small>{conv.messageCount} 条 · {new Date(conv.updatedAt).toLocaleString()}</small>
                    </div>
                    {conv.preview && <p className="external-session-preview">{conv.preview}</p>}
                  </div>
                  <button
                    type="button"
                    className="settings-inline-button is-primary"
                    disabled={Boolean(importingPath)}
                    onClick={() => void handleImportArchiveConv(conv.index)}
                  >
                    {importingPath === `archive:${conv.index}` ? <LoaderCircle size={13} className="spin" /> : <Download size={13} />}
                    导入
                  </button>
                </div>
              ))}
            </div>
          )}
          {loading && sessions.length === 0 ? (
            <div className="changes-empty"><LoaderCircle size={20} className="spin" /><span>正在扫描本机历史对话…</span></div>
          ) : visible.length === 0 ? (
            <div className="changes-empty"><MessageSquare size={22} /><span>未发现匹配的可导入历史对话。</span></div>
          ) : visible.map((item) => (
            <div key={`${item.source}:${item.filePath}`} className="external-session-card">
              <div className="external-session-main">
                <div className="external-session-meta">
                  <span className="settings-pill">{SOURCE_LABELS[item.source] ?? item.source}</span>
                  <strong>{item.title || "未命名对话"}</strong>
                  <small>{item.messageCount} 条 · {new Date(item.updatedAt).toLocaleString()}</small>
                </div>
                {item.cwd && (
                  <div className="external-session-cwd">
                    <Folder size={12} /> <code>{item.cwd}</code>
                  </div>
                )}
                {item.preview && <p className="external-session-preview">{item.preview}</p>}
              </div>
              <button
                type="button"
                className="settings-inline-button is-primary"
                disabled={Boolean(importingPath)}
                onClick={() => void handleImport(item)}
              >
                {importingPath === item.filePath ? <LoaderCircle size={13} className="spin" /> : <Download size={13} />}
                导入对话
              </button>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
