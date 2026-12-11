import { Code2, ExternalLink, Eye, LayoutGrid, LoaderCircle, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useOverlayLayer } from "../hooks/useOverlayLayer";
import { api, readableError } from "../shared/api";
import { confirmAction } from "../shared/confirmDialog";
import type { PinnedAppInfo } from "../shared/types";
import { buildSandboxedHtmlDoc, openArtifactStandalone, type ArtifactItem } from "./artifacts";

const mdPlugins = [remarkGfm];

function toArtifactItem(app: PinnedAppInfo): ArtifactItem {
  const isHtmlLike = app.kind === "html" || app.kind === "svg";
  return {
    id: app.id,
    messageId: app.sourceMessageId ?? app.id,
    kind: isHtmlLike ? "html" : app.kind === "markdown" ? "markdown" : "code",
    title: app.title,
    language: app.kind,
    content: app.code,
    lineCount: app.code.split(/\r?\n/).length,
    createdAt: app.createdAt,
  };
}

export interface PinnedAppsModalProps {
  open: boolean;
  apps: PinnedAppInfo[];
  onAppsChange?: (next: PinnedAppInfo[]) => void;
  onSelectThread?: (threadId: string) => void;
  onClose: () => void;
  onNotify?: (msg: string) => void;
}

export function PinnedAppsModal({
  open,
  apps,
  onAppsChange,
  onSelectThread,
  onClose,
  onNotify,
}: PinnedAppsModalProps) {
  const panelRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showSource, setShowSource] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [error, setError] = useState("");

  useOverlayLayer({
    active: open,
    priority: 40,
    containerRef: panelRef,
    initialFocusRef: closeRef,
    trapFocus: true,
    restoreFocus: true,
    onEscape: onClose,
  });

  useEffect(() => {
    if (!open) return;
    setShowSource(false);
    setError("");
    void api.pinnedApps().then((res) => {
      onAppsChange?.(res.apps ?? []);
    }).catch(() => {});
  }, [open, onAppsChange]);

  if (!open) return null;

  const active = apps.find((a) => a.id === selectedId) ?? apps[0] ?? null;

  const handleDelete = async (app: PinnedAppInfo) => {
    const ok = await confirmAction({
      title: "删除小应用",
      message: `确定移除「${app.title}」？`,
      detail: "移除后原对话消息中的代码仍会保留。",
      confirmLabel: "移除",
      tone: "danger",
    });
    if (!ok) return;
    setDeletingId(app.id);
    setError("");
    try {
      await api.deletePinnedApp(app.id);
      onAppsChange?.(apps.filter((a) => a.id !== app.id));
      if (selectedId === app.id) setSelectedId(null);
      onNotify?.(`已移除小应用「${app.title}」`);
    } catch (err) {
      setError(readableError(err, "删除小应用失败"));
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <section
        ref={panelRef}
        className="modal-card extras-modal pinned-apps-modal"
        role="dialog"
        aria-modal="true"
        aria-label="我的小应用"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="modal-head">
          <div className="modal-title-row">
            <LayoutGrid size={18} />
            <div>
              <h2>我的小应用 ({apps.length})</h2>
              <small>在对话产物预览中点击「固定为小应用」，即可把 HTML / SVG / Markdown 工具常驻此处</small>
            </div>
          </div>
          <button ref={closeRef} type="button" className="icon-button" aria-label="关闭" onClick={onClose}>
            <X size={18} />
          </button>
        </header>

        {error && <div className="extras-error" role="alert">{error}</div>}

        {apps.length === 0 ? (
          <div className="extras-empty">
            <LayoutGrid size={26} />
            <span>还没有固定的小应用</span>
            <small>让助手生成一个 HTML 小工具、SVG 图示或 Markdown 看板，然后在右侧预览栏点击「固定为小应用」。</small>
          </div>
        ) : (
          <div className="pinned-apps-layout">
            <nav className="pinned-apps-sidebar" aria-label="已固定小应用列表">
              {apps.map((app) => (
                <button
                  key={app.id}
                  type="button"
                  className={`pinned-app-item ${active?.id === app.id ? "is-active" : ""}`}
                  onClick={() => { setSelectedId(app.id); setShowSource(false); }}
                >
                  <strong>{app.title}</strong>
                  <small>{app.kind.toUpperCase()} · {new Date(app.updatedAt).toLocaleDateString("zh-CN")}</small>
                </button>
              ))}
            </nav>
            {active && (
              <div className="pinned-app-stage-wrap">
                <div className="pinned-app-toolbar">
                  <div className="pinned-app-title">
                    <strong>{active.title}</strong>
                    {active.description && <small>{active.description}</small>}
                  </div>
                  <div className="pinned-app-actions">
                    <button
                      type="button"
                      className={`settings-inline-button ${showSource ? "is-active" : ""}`}
                      onClick={() => setShowSource((v) => !v)}
                    >
                      {showSource ? <Eye size={12} /> : <Code2 size={12} />}
                      {showSource ? "运行视图" : "源码"}
                    </button>
                    <button
                      type="button"
                      className="settings-inline-button"
                      onClick={() => openArtifactStandalone(toArtifactItem(active))}
                    >
                      <ExternalLink size={12} /> 独立打开
                    </button>
                    {active.sourceThreadId && onSelectThread && (
                      <button
                        type="button"
                        className="settings-inline-button"
                        onClick={() => { onClose(); onSelectThread(active.sourceThreadId!); }}
                      >
                        原对话
                      </button>
                    )}
                    <button
                      type="button"
                      className="settings-inline-button is-danger"
                      disabled={deletingId === active.id}
                      onClick={() => void handleDelete(active)}
                    >
                      {deletingId === active.id ? <LoaderCircle size={12} className="spin" /> : <Trash2 size={12} />}
                      移除
                    </button>
                  </div>
                </div>
                <div className="pinned-app-stage">
                  {showSource || active.kind === "mermaid" ? (
                    <pre className="pinned-app-source">{active.code}</pre>
                  ) : active.kind === "markdown" ? (
                    <div className="artifact-markdown-wrap markdown">
                      <ReactMarkdown remarkPlugins={mdPlugins}>{active.code}</ReactMarkdown>
                    </div>
                  ) : (
                    <iframe
                      className="pinned-app-frame"
                      sandbox="allow-scripts"
                      title={active.title}
                      srcDoc={buildSandboxedHtmlDoc(toArtifactItem(active))}
                    />
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
