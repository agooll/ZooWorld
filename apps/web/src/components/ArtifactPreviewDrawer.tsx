import {
  Check,
  Code2,
  Copy,
  ExternalLink,
  Eye,
  FileDiff,
  FolderGit2,
  LoaderCircle,
  Maximize2,
  Minimize2,
  MonitorPlay,
  Pin,
  RefreshCw,
  ScanText,
  Table2,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useOverlayLayer } from "../hooks/useOverlayLayer";
import { api, readableError } from "../shared/api";
import type {
  BrowserConfig,
  BrowserRemoteInputAction,
  BrowserSessionState,
  EngineInfo,
  MessageInfo,
  ThreadChangesResponse,
  ThreadInfo,
  TurnInfo,
  TurnMode,
} from "../shared/types";
import {
  buildSandboxedHtmlDoc,
  openArtifactStandalone,
  parseCsvTable,
  type ArtifactItem,
} from "./artifacts";
import { BrowserPreviewPane, type BrowserHitlAction } from "./BrowserPreviewPane";
import { ContextPanelBody } from "./ContextPanel";

export type RightDrawerTab = "preview" | "diff" | "browser" | "context";

const mdPlugins = [remarkGfm];

function ArtifactCsvTableView({ content, zoom }: { content: string; zoom: number }) {
  const [filter, setFilter] = useState("");
  const table = useMemo(() => parseCsvTable(content, 200), [content]);
  const filteredRows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return table.rows;
    return table.rows.filter((row) => row.some((cell) => cell.toLowerCase().includes(q)));
  }, [filter, table.rows]);

  if (table.headers.length === 0) {
    return <p className="artifact-empty-hint">未检测到有效表格行。</p>;
  }

  return (
    <div className="artifact-csv-wrap">
      <div className="artifact-csv-meta">
        <span>{table.totalRows} 行 × {table.headers.length} 列{table.truncated ? "（展示前 200 行）" : ""}</span>
        <input
          type="search"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          placeholder="过滤表格内容…"
          aria-label="过滤表格行"
        />
      </div>
      <div className="artifact-csv-scroll" style={{ fontSize: `${Math.round(12.5 * zoom * 10) / 10}px` }}>
        <table className="artifact-csv-table">
          <thead>
            <tr>
              <th className="artifact-csv-rn">#</th>
              {table.headers.map((header, idx) => (
                <th key={idx}>{header || `列 ${idx + 1}`}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {filteredRows.map((row, rowIndex) => (
              <tr key={rowIndex}>
                <td className="artifact-csv-rn">{rowIndex + 1}</td>
                {row.map((cell, cellIdx) => (
                  <td key={cellIdx}>{cell}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function ArtifactCodeLinesView({ content, zoom, diffMode }: { content: string; zoom: number; diffMode: boolean }) {
  const [wrap, setWrap] = useState(false);
  const lines = useMemo(() => content.split(/\r?\n/), [content]);

  return (
    <div className="artifact-code-shell">
      <div className="artifact-code-meta">
        <span>{lines.length} 行 · {content.length.toLocaleString("zh-CN")} 字符</span>
        <button type="button" className={`artifact-mini-btn ${wrap ? "is-active" : ""}`} onClick={() => setWrap((v) => !v)}>
          {wrap ? "取消折行" : "自动折行"}
        </button>
      </div>
      <pre
        className={`artifact-code-pre ${wrap ? "is-wrapped" : ""}`}
        style={{ fontSize: `${Math.round(12.5 * zoom * 10) / 10}px` }}
      >
        {lines.map((line, idx) => {
          const lineCls = diffMode
            ? (line.startsWith("+") && !line.startsWith("+++")
              ? "diff-line-add"
              : line.startsWith("-") && !line.startsWith("---")
                ? "diff-line-del"
                : line.startsWith("@@") ? "diff-line-hunk" : "diff-line-ctx")
            : "";
          return (
            <div key={idx} className={`artifact-code-line ${lineCls}`}>
              <span className="artifact-ln">{idx + 1}</span>
              <span className="artifact-lt">{line || " "}</span>
            </div>
          );
        })}
      </pre>
    </div>
  );
}

function ArtifactDiffView({
  threadId,
  initialFile,
  zoom,
  onOpenChangesModal,
}: {
  threadId?: string;
  initialFile?: string | null;
  zoom: number;
  onOpenChangesModal?: (filePath?: string) => void;
}) {
  const [data, setData] = useState<ThreadChangesResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [selectedPath, setSelectedPath] = useState("");

  const loadDiff = useCallback(async () => {
    if (!threadId) { setData(null); return; }
    setLoading(true);
    setError("");
    try {
      const next = await api.threadChanges(threadId);
      setData(next);
      setSelectedPath((cur) => {
        if (initialFile && next.files.some((f) => f.path === initialFile)) return initialFile;
        if (cur && next.files.some((f) => f.path === cur)) return cur;
        return next.files[0]?.path ?? "";
      });
    } catch (reason) {
      setError(readableError(reason, "读取工作区变更失败"));
    } finally {
      setLoading(false);
    }
  }, [initialFile, threadId]);

  useEffect(() => {
    void loadDiff();
  }, [loadDiff]);

  const activeFile = useMemo(
    () => data?.files.find((item) => item.path === selectedPath) ?? data?.files[0],
    [data?.files, selectedPath],
  );

  if (!threadId) return <p className="artifact-empty-hint">请先选择一个会话查看变更差异。</p>;
  if (loading && !data) return <div className="context-empty"><LoaderCircle size={16} className="spin" /> 正在扫描工作区变更…</div>;
  if (error || data?.error) return <p className="context-error" role="alert">{error || data?.error}</p>;
  if (!data || data.files.length === 0) {
    return (
      <div className="artifact-empty-panel">
        <FolderGit2 size={22} />
        <strong>{data?.isGitRepo ? "当前工作区无未提交变动" : "当前目录未检测到 Git 仓库"}</strong>
        <span>当模型修改文件后，可在此实时预览行级 Diff。</span>
      </div>
    );
  }

  return (
    <div className="artifact-diff-pane">
      <div className="artifact-diff-bar">
        <select
          aria-label="选择变更文件"
          value={activeFile?.path ?? ""}
          onChange={(event) => setSelectedPath(event.target.value)}
        >
          {data.files.map((file) => (
            <option key={file.path} value={file.path}>
              {file.path} (+{file.additions} / -{file.deletions})
            </option>
          ))}
        </select>
        <button type="button" className="artifact-mini-btn" onClick={() => void loadDiff()} title="刷新变更">
          <RefreshCw size={12} className={loading ? "spin" : ""} />
        </button>
        {onOpenChangesModal && activeFile && (
          <button type="button" className="artifact-mini-btn" onClick={() => onOpenChangesModal(activeFile.path)}>
            独立对比
          </button>
        )}
      </div>
      {activeFile && <ArtifactCodeLinesView content={activeFile.diff} zoom={zoom} diffMode />}
    </div>
  );
}

function ArtifactContentArea({
  artifact,
  viewMode,
  zoom,
}: {
  artifact: ArtifactItem;
  viewMode: "rendered" | "source";
  zoom: number;
}) {
  if (viewMode === "source" || artifact.kind === "code" || artifact.kind === "diff") {
    return <ArtifactCodeLinesView content={artifact.content} zoom={zoom} diffMode={artifact.kind === "diff"} />;
  }
  if (artifact.kind === "html") {
    return (
      <div className="artifact-html-wrap">
        <iframe
          className="artifact-html-frame"
          sandbox="allow-scripts"
          title={artifact.title}
          srcDoc={buildSandboxedHtmlDoc(artifact)}
          style={zoom !== 1 ? { transform: `scale(${zoom})`, transformOrigin: "top left", width: `${100 / zoom}%`, height: `${100 / zoom}%` } : undefined}
        />
      </div>
    );
  }
  if (artifact.kind === "csv") {
    return <ArtifactCsvTableView content={artifact.content} zoom={zoom} />;
  }
  return (
    <div className="artifact-markdown-wrap markdown" style={{ fontSize: `${Math.round(14 * zoom * 10) / 10}px` }}>
      <ReactMarkdown remarkPlugins={mdPlugins} components={{ a: ({ node: _n, ...props }) => <a {...props} target="_blank" rel="noreferrer" /> }}>
        {artifact.content}
      </ReactMarkdown>
    </div>
  );
}

function ArtifactPreviewPane({
  artifacts,
  activeArtifact,
  selectedArtifactId,
  onSelectArtifact,
  zoom,
  onZoomChange,
  threadId,
  onPinApp,
}: {
  artifacts: ArtifactItem[];
  activeArtifact: ArtifactItem | undefined;
  selectedArtifactId: string | null;
  onSelectArtifact: (id: string) => void;
  zoom: number;
  onZoomChange: (next: number) => void;
  threadId?: string;
  onPinApp?: (artifact: ArtifactItem, threadId?: string) => Promise<void>;
}) {
  const [viewMode, setViewMode] = useState<"rendered" | "source">("rendered");
  const [copied, setCopied] = useState(false);
  const [pinning, setPinning] = useState(false);
  const [pinned, setPinned] = useState(false);

  useEffect(() => {
    setViewMode("rendered");
    setPinned(false);
  }, [activeArtifact?.id]);

  if (!activeArtifact) {
    return (
      <div className="artifact-pane-body">
        <div className="artifact-empty-panel">
          <Code2 size={24} />
          <strong>暂无可预览产物</strong>
          <span>当助手回复包含 HTML 页面、Markdown 文档、CSV 表格、Diff 或长代码段时，可在此分屏渲染预览、缩放与独立打开。</span>
        </div>
      </div>
    );
  }

  const canRenderToggle = ["html", "markdown", "csv"].includes(activeArtifact.kind);
  const canPinApp = activeArtifact.kind === "html"
    || activeArtifact.kind === "markdown"
    || activeArtifact.language === "svg"
    || activeArtifact.language === "mermaid";
  const handlePinApp = async () => {
    if (pinning || !canPinApp) return;
    setPinning(true);
    try {
      if (onPinApp) {
        await onPinApp(activeArtifact, threadId);
      } else {
        const appKind = activeArtifact.language === "svg"
          ? "svg"
          : activeArtifact.language === "mermaid"
            ? "mermaid"
            : activeArtifact.kind === "markdown"
              ? "markdown"
              : "html";
        await api.createPinnedApp({
          title: activeArtifact.title.slice(0, 80),
          kind: appKind,
          code: activeArtifact.content,
          ...(threadId ? { sourceThreadId: threadId } : {}),
          sourceMessageId: activeArtifact.messageId,
        });
      }
      setPinned(true);
      setTimeout(() => setPinned(false), 2200);
    } catch { /* error handled upstream */ } finally {
      setPinning(false);
    }
  };
  const handleCopy = async () => {
    await navigator.clipboard.writeText(activeArtifact.content).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="artifact-pane-body">
      <div className="artifact-toolbar">
        <select
          className="artifact-picker"
          aria-label="选择预览产物"
          value={selectedArtifactId ?? activeArtifact.id}
          onChange={(event) => onSelectArtifact(event.target.value)}
        >
          {artifacts.map((item, idx) => (
            <option key={item.id} value={item.id}>
              {idx + 1}. {item.title}（{item.language}）
            </option>
          ))}
        </select>
        <div className="artifact-toolbar-btns">
          {canRenderToggle && (
            <button
              type="button"
              className={`artifact-mini-btn ${viewMode === "source" ? "is-active" : ""}`}
              onClick={() => setViewMode((m) => (m === "rendered" ? "source" : "rendered"))}
              title={viewMode === "rendered" ? "查看源码" : "查看渲染视图"}
            >
              {activeArtifact.kind === "csv" ? <Table2 size={12} /> : <Code2 size={12} />}
              <span>{viewMode === "rendered" ? "源码" : (activeArtifact.kind === "csv" ? "表格" : "渲染")}</span>
            </button>
          )}
          <button type="button" className="artifact-mini-btn" disabled={zoom <= 0.75} onClick={() => onZoomChange(Math.max(0.75, Math.round((zoom - 0.1) * 10) / 10))} aria-label="缩小" title="缩小">
            <ZoomOut size={12} />
          </button>
          <span className="artifact-zoom-label">{Math.round(zoom * 100)}%</span>
          <button type="button" className="artifact-mini-btn" disabled={zoom >= 1.5} onClick={() => onZoomChange(Math.min(1.5, Math.round((zoom + 0.1) * 10) / 10))} aria-label="放大" title="放大">
            <ZoomIn size={12} />
          </button>
          <button type="button" className="artifact-mini-btn" onClick={() => void handleCopy()} title="复制内容">
            {copied ? <Check size={12} /> : <Copy size={12} />}
          </button>
          {canPinApp && (
            <button
              type="button"
              className={`artifact-mini-btn ${pinned ? "is-active" : ""}`}
              disabled={pinning}
              onClick={() => void handlePinApp()}
              title="保存到「我的小应用」随时独立运行"
            >
              {pinning ? <LoaderCircle size={12} className="spin" /> : pinned ? <Check size={12} /> : <Pin size={12} />}
              <span>{pinned ? "已固定" : "固定为小应用"}</span>
            </button>
          )}
          <button type="button" className="artifact-mini-btn" onClick={() => openArtifactStandalone(activeArtifact)} title="在新窗口独立打开 / 导出 HTML">
            <ExternalLink size={12} /><span>打开</span>
          </button>
        </div>
      </div>
      <div className="artifact-stage">
        <ArtifactContentArea artifact={activeArtifact} viewMode={viewMode} zoom={zoom} />
      </div>
    </div>
  );
}

export function ArtifactPreviewDrawer(props: {
  activeTab: RightDrawerTab;
  onTabChange: (tab: RightDrawerTab) => void;
  artifacts: ArtifactItem[];
  selectedArtifactId: string | null;
  onSelectArtifact: (id: string) => void;
  initialDiffFile?: string | null;
  browserSession?: BrowserSessionState;
  onBrowserAction?: (pauseId: string, turnId: string, action: BrowserHitlAction) => Promise<void>;
  onBrowserInteract?: (input: BrowserRemoteInputAction) => Promise<void>;
  browserEnabled?: boolean;
  daemonOnline?: boolean;
  browserScopeName?: string;
  turnMode?: TurnMode;
  browserConfig?: BrowserConfig;
  onUpdateBrowserConfig?: (cfg: BrowserConfig) => Promise<void>;
  onConfigureBrowser?: () => void;
  onSwitchExecuteMode?: () => void;
  expanded: boolean;
  onToggleExpand: () => void;
  onOpenChangesModal?: (filePath?: string) => void;
  onPinApp?: (artifact: ArtifactItem, threadId?: string) => Promise<void>;
  thread?: ThreadInfo;
  engine: EngineInfo;
  messages: MessageInfo[];
  activeTurn: TurnInfo | null;
  historyLoading: boolean;
  historyError: string | null;
  bots?: import("../shared/types").BotInfo[];
  room?: import("../shared/types").RoomInfo;
  onClose: () => void;
}) {
  const {
    activeTab, onTabChange, artifacts, selectedArtifactId, onSelectArtifact,
    initialDiffFile, browserSession, onBrowserAction, onBrowserInteract, browserEnabled, daemonOnline, browserScopeName, turnMode, browserConfig, onUpdateBrowserConfig, onConfigureBrowser, onSwitchExecuteMode, expanded, onToggleExpand, onOpenChangesModal, onPinApp,
    thread, engine, messages, activeTurn, historyLoading, historyError, bots, room, onClose,
  } = props;
  const panelRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [zoom, setZoom] = useState(1);

  useOverlayLayer({
    active: true,
    priority: 10,
    containerRef: panelRef,
    initialFocusRef: closeRef,
    trapFocus: false,
    restoreFocus: true,
    onEscape: onClose,
  });

  const activeArtifact = useMemo(
    () => artifacts.find((item) => item.id === selectedArtifactId) ?? artifacts[artifacts.length - 1],
    [artifacts, selectedArtifactId],
  );

  return (
    <aside
      ref={panelRef}
      className={`context-panel artifact-drawer ${expanded ? "is-expanded" : ""}`}
      id="context-panel"
      aria-label="右侧工作抽屉"
    >
      <header className="context-header artifact-drawer-header">
        <div className="artifact-tabs" role="tablist" aria-label="右侧面板切换">
          <button type="button" role="tab" aria-selected={activeTab === "preview"} className={`artifact-tab-btn ${activeTab === "preview" ? "is-active" : ""}`} onClick={() => onTabChange("preview")}>
            <Eye size={14} /><span>预览</span>
            {artifacts.length > 0 && <em className="artifact-tab-count">{artifacts.length}</em>}
          </button>
          <button type="button" role="tab" aria-selected={activeTab === "diff"} className={`artifact-tab-btn ${activeTab === "diff" ? "is-active" : ""}`} onClick={() => onTabChange("diff")}>
            <FileDiff size={14} /><span>差异</span>
          </button>
          <button type="button" role="tab" aria-selected={activeTab === "browser"} className={`artifact-tab-btn ${activeTab === "browser" ? "is-active" : ""}`} onClick={() => onTabChange("browser")}>
            <MonitorPlay size={14} /><span>浏览器</span>
            {(browserSession?.status === "running" || browserSession?.status === "waiting_human") && (
              <em className={`browser-live-dot ${browserSession.status === "waiting_human" ? "is-paused" : ""}`} />
            )}
          </button>
          <button type="button" role="tab" aria-selected={activeTab === "context"} className={`artifact-tab-btn ${activeTab === "context" ? "is-active" : ""}`} onClick={() => onTabChange("context")}>
            <ScanText size={14} /><span>上下文</span>
          </button>
        </div>
        <div className="context-header-actions">
          <button type="button" className="icon-button artifact-expand-btn" onClick={onToggleExpand} aria-label={expanded ? "还原抽屉宽度" : "加宽抽屉"} title={expanded ? "还原宽度" : "加宽抽屉"}>
            {expanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
          </button>
          <button type="button" className="icon-button" ref={closeRef} onClick={onClose} aria-label="关闭右侧抽屉" title="关闭">
            <X size={17} />
          </button>
        </div>
      </header>

      {activeTab === "preview" && (
        <ArtifactPreviewPane
          artifacts={artifacts}
          activeArtifact={activeArtifact}
          selectedArtifactId={selectedArtifactId}
          onSelectArtifact={onSelectArtifact}
          zoom={zoom}
          onZoomChange={setZoom}
          {...(thread?.id ? { threadId: thread.id } : {})}
          {...(onPinApp ? { onPinApp } : {})}
        />
      )}

      {activeTab === "diff" && (
        <div className="artifact-pane-body">
          <div className="artifact-toolbar">
            <span className="artifact-diff-heading">工作区变更差异</span>
            <div className="artifact-toolbar-btns">
              <button type="button" className="artifact-mini-btn" disabled={zoom <= 0.75} onClick={() => setZoom((z) => Math.max(0.75, Math.round((z - 0.1) * 10) / 10))} aria-label="缩小"><ZoomOut size={12} /></button>
              <span className="artifact-zoom-label">{Math.round(zoom * 100)}%</span>
              <button type="button" className="artifact-mini-btn" disabled={zoom >= 1.5} onClick={() => setZoom((z) => Math.min(1.5, Math.round((z + 0.1) * 10) / 10))} aria-label="放大"><ZoomIn size={12} /></button>
            </div>
          </div>
          <div className="artifact-stage">
            <ArtifactDiffView threadId={thread?.id} initialFile={initialDiffFile} zoom={zoom} onOpenChangesModal={onOpenChangesModal} />
          </div>
        </div>
      )}

      {activeTab === "browser" && (
        <BrowserPreviewPane
          session={browserSession}
          sessionKey={thread?.id ?? "__default__"}
          onAction={onBrowserAction}
          {...(onBrowserInteract ? { onInteract: onBrowserInteract } : {})}
          browserEnabled={browserEnabled}
          daemonOnline={daemonOnline}
          scopeName={browserScopeName}
          turnMode={turnMode}
          {...(browserConfig ? { browserConfig } : {})}
          {...(onUpdateBrowserConfig ? { onUpdateBrowserConfig } : {})}
          onConfigureBrowser={onConfigureBrowser}
          onSwitchExecuteMode={onSwitchExecuteMode}
        />
      )}

      {activeTab === "context" && (
        <ContextPanelBody
          thread={thread}
          engine={engine}
          messages={messages}
          activeTurn={activeTurn}
          historyLoading={historyLoading}
          historyError={historyError}
          bots={bots}
          room={room}
        />
      )}
    </aside>
  );
}
