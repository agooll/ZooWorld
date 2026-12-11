import {
  ArrowLeft,
  CornerDownLeft,
  ExternalLink,
  Globe,
  Hand,
  LoaderCircle,
  MonitorPlay,
  MousePointerClick,
  Play,
  Plus,
  Radio,
  RotateCw,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  Square,
  X,
  XCircle,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type {
  BrowserConfig,
  BrowserProfileMode,
  BrowserRemoteInputAction,
  BrowserSessionState,
  TurnMode,
} from "../shared/types";

const STATUS_LABELS: Record<BrowserSessionState["status"], string> = {
  idle: "就绪",
  running: "浏览中",
  waiting_human: "等待人工接管",
  completed: "可继续点击",
  cancelled: "已停止",
  failed: "执行失败",
};

export type BrowserHitlAction = "resume" | "cancel" | "open_visible";

export function BrowserHitlInlineBar({
  session,
  onAction,
  onOpenPreview,
}: {
  session: BrowserSessionState;
  onAction: (pauseId: string, turnId: string, action: BrowserHitlAction) => Promise<void>;
  onOpenPreview?: () => void;
}) {
  const [busy, setBusy] = useState<BrowserHitlAction | null>(null);
  if (session.status !== "waiting_human" || !session.pauseId) return null;

  const trigger = async (action: BrowserHitlAction) => {
    if (busy) return;
    setBusy(action);
    try {
      await onAction(session.pauseId!, session.turnId, action);
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="browser-hitl-banner" role="status" aria-label="受控浏览器等待人工接管">
      <div className="browser-hitl-head">
        <Hand size={16} />
        <div>
          <strong>受控浏览器已暂停 · 需要你亲自完成验证或登录</strong>
          <p>{session.challengeReason || "检测到安全检查或登录步骤，已暂停自动操作；完成操作后请点击继续。"}</p>
        </div>
      </div>
      {session.url && (
        <div className="browser-hitl-url" title={session.url}>
          <Globe size={12} /><span>{session.url}</span>
        </div>
      )}
      <div className="browser-hitl-actions">
        <button type="button" className="bot-secondary-button" disabled={Boolean(busy)} onClick={() => void trigger("open_visible")}>
          {busy === "open_visible" ? <LoaderCircle size={13} className="spin" /> : <ExternalLink size={13} />}
          <span>打开可见窗口接管</span>
        </button>
        {onOpenPreview && (
          <button type="button" className="bot-secondary-button" onClick={onOpenPreview}>
            <MonitorPlay size={13} /><span>查看并直接点击画面</span>
          </button>
        )}
        <button type="button" className="bot-primary-button" disabled={Boolean(busy)} onClick={() => void trigger("resume")}>
          {busy === "resume" ? <LoaderCircle size={13} className="spin" /> : <Play size={13} />}
          <span>接管完成，继续</span>
        </button>
        <button type="button" className="bot-danger-button" disabled={Boolean(busy)} onClick={() => void trigger("cancel")}>
          <Square size={12} /><span>停止任务</span>
        </button>
      </div>
    </section>
  );
}

function resolveBrowserEmptyCopy(params: {
  browserEnabled: boolean;
  daemonOnline: boolean;
  scopeName?: string;
  turnMode: TurnMode;
}) {
  const label = params.scopeName ? `「${params.scopeName}」` : "当前对话";
  if (!params.daemonOnline) {
    return {
      statusKind: "is-off",
      badgeText: "执行机离线",
      heading: "等待本地执行机上线",
      desc: "受控浏览器会在本机连接后自动探测 Edge / Chrome / Ego Lite 或 Playwright。",
    };
  }
  if (!params.browserEnabled) {
    return {
      statusKind: "is-off",
      badgeText: "受控浏览器已关闭",
      heading: `${label}暂未开启受控浏览器`,
      desc: "当前权限策略将受控浏览器设为「禁止」。如需自动访问网页或直接点击操作，请设为「询问」或「放行」。",
    };
  }
  if (params.turnMode === "plan") {
    return {
      statusKind: "is-plan",
      badgeText: "已开通 · 当前仅规划模式",
      heading: `${label}已开通受控浏览器`,
      desc: "当前处于「仅规划」模式。切回「执行」模式后让助手打开网页，或直接在上方输入网址体验交互预览。",
    };
  }
  return {
    statusKind: "is-ready",
    badgeText: "受控浏览器已就绪（自动匹配 Edge / Chrome / CDP）",
    heading: `${label}随时可打开并直接点击操作网页`,
    desc: "在对话中让助手打开网页，或直接在上方输入网址。支持直接点击实时画面、滚轮、文字输入、Space 持久登录与外接 Ego Lite CDP。",
  };
}

function BrowserEngineQuickBar({
  browserConfig,
  onUpdateBrowserConfig,
}: {
  browserConfig?: BrowserConfig;
  onUpdateBrowserConfig?: (next: BrowserConfig) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<BrowserProfileMode>(browserConfig?.profileMode ?? "ephemeral");
  const [spaceId, setSpaceId] = useState(browserConfig?.spaceId ?? "default");
  const [cdpUrl, setCdpUrl] = useState(browserConfig?.cdpUrl ?? "http://127.0.0.1:9222");
  const [screencast, setScreencast] = useState(browserConfig?.screencast === true);
  const [autoIsolateSpace, setAutoIsolateSpace] = useState(browserConfig?.autoIsolateSpace === true);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    setMode(browserConfig?.profileMode ?? "ephemeral");
    setSpaceId(browserConfig?.spaceId ?? "default");
    setScreencast(browserConfig?.screencast === true);
    setAutoIsolateSpace(browserConfig?.autoIsolateSpace === true);
    if (browserConfig?.cdpUrl) setCdpUrl(browserConfig.cdpUrl);
  }, [browserConfig?.profileMode, browserConfig?.spaceId, browserConfig?.cdpUrl, browserConfig?.screencast, browserConfig?.autoIsolateSpace]);

  if (!onUpdateBrowserConfig) return null;

  const currentLabel = mode === "space"
    ? `Space(${spaceId || "default"})`
    : mode === "cdp"
      ? "外接 CDP"
      : "无痕隔离";

  const apply = async (
    nextMode: BrowserProfileMode,
    opts?: { screencast?: boolean; autoIsolateSpace?: boolean },
  ) => {
    const nextScreencast = opts?.screencast ?? screencast;
    const nextAutoIsolate = opts?.autoIsolateSpace ?? autoIsolateSpace;
    setSaving(true);
    setErr("");
    try {
      await onUpdateBrowserConfig({
        profileMode: nextMode,
        ...(nextMode === "space" ? { spaceId: spaceId.trim() || "default" } : {}),
        ...(nextMode === "cdp" ? { cdpUrl: cdpUrl.trim() } : {}),
        ...(nextScreencast ? { screencast: true } : {}),
        ...(nextAutoIsolate ? { autoIsolateSpace: true } : {}),
      });
    } catch (e) {
      setErr(e instanceof Error ? e.message : "应用浏览器空间设置失败");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="browser-space-strip">
      <div className="browser-space-head">
        <button
          type="button"
          className={`artifact-mini-btn ${open ? "is-active" : ""}`}
          onClick={() => setOpen((v) => !v)}
          title="切换无痕隔离 / 持久化 Space（记住登录态） / 外接 Ego Lite & Chrome CDP"
        >
          <SlidersHorizontal size={12} />
          <span>空间：{currentLabel}</span>
        </button>
      </div>
      {open && (
        <div className="browser-space-popover">
          <div className="browser-space-modes">
            {(["ephemeral", "space", "cdp"] as const).map((m) => (
              <button
                key={m}
                type="button"
                className={`artifact-mini-btn ${mode === m ? "is-active" : ""}`}
                disabled={saving}
                onClick={() => {
                  setMode(m);
                  if (m !== "cdp") void apply(m);
                }}
              >
                {m === "ephemeral" ? "无痕隔离" : m === "space" ? "Space 持久登录" : "外接 Ego/Chrome CDP"}
              </button>
            ))}
          </div>
          {mode === "space" && (
            <div className="browser-space-fields">
              <input
                type="text"
                value={spaceId}
                onChange={(e) => setSpaceId(e.target.value)}
                placeholder="空间名（默认 default）"
                aria-label="浏览器 Space 名称"
              />
              <button type="button" className="artifact-mini-btn is-active" disabled={saving} onClick={() => void apply("space")}>
                保存空间
              </button>
            </div>
          )}
          {mode === "cdp" && (
            <div className="browser-space-fields">
              <input
                type="url"
                value={cdpUrl}
                onChange={(e) => setCdpUrl(e.target.value)}
                placeholder="http://127.0.0.1:9222"
                aria-label="本地 CDP 调试端口地址"
              />
              <button type="button" className="artifact-mini-btn is-active" disabled={saving} onClick={() => void apply("cdp")}>
                连接 CDP
              </button>
            </div>
          )}
          <div className="browser-space-toggles">
            <label>
              <input
                type="checkbox"
                checked={screencast}
                disabled={saving}
                onChange={(e) => {
                  const next = e.target.checked;
                  setScreencast(next);
                  void apply(mode, { screencast: next });
                }}
              />
              <span>CDP 实时帧流 (Screencast)</span>
            </label>
            <label>
              <input
                type="checkbox"
                checked={autoIsolateSpace}
                disabled={saving}
                onChange={(e) => {
                  const next = e.target.checked;
                  setAutoIsolateSpace(next);
                  void apply(mode, { autoIsolateSpace: next });
                }}
              />
              <span>按伙伴/群聊自动隔离 Space</span>
            </label>
          </div>
          {err && <p className="browser-space-err">{err}</p>}
        </div>
      )}
    </div>
  );
}

export function BrowserPreviewPane({
  session,
  onAction,
  onInteract,
  browserEnabled = true,
  daemonOnline = true,
  scopeName,
  turnMode = "execute",
  browserConfig,
  onUpdateBrowserConfig,
  onConfigureBrowser,
  onSwitchExecuteMode,
}: {
  session?: BrowserSessionState;
  onAction?: (pauseId: string, turnId: string, action: BrowserHitlAction) => Promise<void>;
  onInteract?: (input: BrowserRemoteInputAction) => Promise<void>;
  browserEnabled?: boolean;
  daemonOnline?: boolean;
  scopeName?: string;
  turnMode?: TurnMode;
  browserConfig?: BrowserConfig;
  onUpdateBrowserConfig?: (cfg: BrowserConfig) => Promise<void>;
  onConfigureBrowser?: () => void;
  onSwitchExecuteMode?: () => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [urlDraft, setUrlDraft] = useState(session?.url || "https://");
  const [typeDraft, setTypeDraft] = useState("");
  const [showAllElements, setShowAllElements] = useState(false);
  const [ripple, setRipple] = useState<{ leftPct: number; topPct: number; key: number } | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const wheelAccumRef = useRef(0);
  const wheelTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (session?.url && session.url !== "about:blank") {
      setUrlDraft(session.url);
    }
  }, [session?.url]);

  useEffect(() => () => {
    if (wheelTimerRef.current) clearTimeout(wheelTimerRef.current);
  }, []);

  const sendInteract = async (label: string, input: BrowserRemoteInputAction) => {
    if (!onInteract) return;
    setBusy(label);
    try {
      await onInteract(input);
    } finally {
      setBusy(null);
    }
  };

  const handleNavigateSubmit = (ev: React.FormEvent) => {
    ev.preventDefault();
    const trimmed = urlDraft.trim();
    if (!trimmed) return;
    const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    setUrlDraft(normalized);
    void sendInteract("navigate", { kind: "navigate", url: normalized });
  };

  const mapCanvasCoords = (ev: React.MouseEvent<HTMLDivElement>) => {
    if (!onInteract || !imgRef.current || !daemonOnline) return null;
    const rect = imgRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const relX = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
    const relY = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
    const vpW = session?.viewportWidth || 1280;
    const vpH = session?.viewportHeight || 800;
    setRipple({ leftPct: relX * 100, topPct: relY * 100, key: Date.now() });
    return { x: Math.round(relX * vpW), y: Math.round(relY * vpH) };
  };

  const handleCanvasClick = (ev: React.MouseEvent<HTMLDivElement>) => {
    const pos = mapCanvasCoords(ev);
    if (!pos) return;
    void sendInteract("click", { kind: "click", x: pos.x, y: pos.y });
  };

  const handleCanvasDoubleClick = (ev: React.MouseEvent<HTMLDivElement>) => {
    const pos = mapCanvasCoords(ev);
    if (!pos) return;
    void sendInteract("dblclick", { kind: "click", x: pos.x, y: pos.y, doubleClick: true });
  };

  const handleCanvasContextMenu = (ev: React.MouseEvent<HTMLDivElement>) => {
    const pos = mapCanvasCoords(ev);
    if (!pos) return;
    ev.preventDefault();
    void sendInteract("right-click", { kind: "click", x: pos.x, y: pos.y, button: "right" });
  };

  const handleCanvasWheel = (ev: React.WheelEvent<HTMLDivElement>) => {
    if (!onInteract || !daemonOnline) return;
    wheelAccumRef.current += ev.deltaY;
    if (wheelTimerRef.current) return;
    wheelTimerRef.current = setTimeout(() => {
      const deltaY = Math.max(-1800, Math.min(1800, Math.round(wheelAccumRef.current)));
      wheelAccumRef.current = 0;
      wheelTimerRef.current = null;
      if (Math.abs(deltaY) >= 10) {
        void sendInteract("scroll", { kind: "scroll", deltaY });
      }
    }, 140);
  };

  const runHitlAction = async (action: BrowserHitlAction) => {
    if (!session?.pauseId || !onAction || busy) return;
    setBusy(action);
    try {
      await onAction(session.pauseId, session.turnId, action);
    } finally {
      setBusy(null);
    }
  };

  if (!session) {
    const copy = resolveBrowserEmptyCopy({ browserEnabled, daemonOnline, scopeName, turnMode });
    const showSwitchExecute = daemonOnline && browserEnabled && turnMode === "plan" && onSwitchExecuteMode;
    return (
      <div className="artifact-pane-body">
        {daemonOnline && browserEnabled && onInteract && (
          <form className="browser-nav-bar" onSubmit={handleNavigateSubmit}>
            <input
              type="text"
              className="browser-url-input"
              value={urlDraft}
              onChange={(e) => setUrlDraft(e.target.value)}
              placeholder="输入网址直接打开预览与点击（如 https://github.com）"
              aria-label="打开网页地址"
            />
            <button type="submit" className="artifact-mini-btn is-active" disabled={Boolean(busy)}>
              {busy === "navigate" ? <LoaderCircle size={12} className="spin" /> : <Globe size={12} />}
              <span>打开</span>
            </button>
          </form>
        )}
        <BrowserEngineQuickBar browserConfig={browserConfig} onUpdateBrowserConfig={onUpdateBrowserConfig} />
        <div className="artifact-empty-panel">
          <MonitorPlay size={24} />
          <span className={`browser-readiness-badge ${copy.statusKind}`}>
            <span className="browser-readiness-dot" aria-hidden="true" />
            <span>{copy.badgeText}</span>
          </span>
          <strong>{copy.heading}</strong>
          <span>{copy.desc}</span>
          {(onConfigureBrowser || showSwitchExecute) && (
            <div className="browser-readiness-actions">
              {showSwitchExecute && (
                <button type="button" className="bot-primary-button" onClick={onSwitchExecuteMode}>
                  <Play size={12} /> 切换为执行模式
                </button>
              )}
              {onConfigureBrowser && (
                <button
                  type="button"
                  className={!browserEnabled ? "bot-primary-button" : "bot-secondary-button"}
                  onClick={onConfigureBrowser}
                >
                  <ShieldCheck size={13} /> {!browserEnabled ? "开启受控浏览器权限" : "查看权限设置"}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  const elements = session.interactiveElements ?? [];
  const visibleElements = showAllElements ? elements : elements.slice(0, 8);

  return (
    <div className="artifact-pane-body">
      <div className="artifact-toolbar browser-toolbar-wrap">
        <span className={`browser-status-pill status-${session.status}`}>{STATUS_LABELS[session.status]}</span>
        {session.screencastActive && (
          <span className="browser-live-stream-pill" title="已启用 CDP Page.startScreencast 低延迟帧流">
            <Radio size={11} /> LIVE 实时流
          </span>
        )}
        {session.engineLabel && <span className="browser-engine-chip">{session.engineLabel}</span>}
        <BrowserEngineQuickBar browserConfig={browserConfig} onUpdateBrowserConfig={onUpdateBrowserConfig} />
      </div>

      {onInteract && session.tabs && session.tabs.length > 0 && (
        <div className="browser-tab-strip" role="tablist" aria-label="浏览器标签页">
          {session.tabs.map((tab) => (
            <div key={tab.id} className={`browser-tab-chip ${tab.active ? "is-active" : ""}`}>
              <button
                type="button"
                role="tab"
                aria-selected={tab.active}
                className="browser-tab-main"
                disabled={Boolean(busy) || !daemonOnline}
                onClick={() => { if (!tab.active) void sendInteract("switch_tab", { kind: "switch_tab", tabId: tab.id }); }}
                title={`${tab.title || "新标签页"} (${tab.url})`}
              >
                <span>{tab.title || tab.url || "新标签页"}</span>
              </button>
              {session.tabs!.length > 1 && (
                <button
                  type="button"
                  className="browser-tab-close"
                  aria-label={`关闭标签页 ${tab.title || tab.id}`}
                  disabled={Boolean(busy) || !daemonOnline}
                  onClick={() => void sendInteract("close_tab", { kind: "close_tab", tabId: tab.id })}
                >
                  <X size={11} />
                </button>
              )}
            </div>
          ))}
          <button
            type="button"
            className="browser-tab-add"
            aria-label="新建浏览器标签页"
            title="新建标签页"
            disabled={Boolean(busy) || !daemonOnline}
            onClick={() => void sendInteract("new_tab", { kind: "new_tab" })}
          >
            <Plus size={12} />
          </button>
        </div>
      )}

      {onInteract && (
        <form className="browser-nav-bar" onSubmit={handleNavigateSubmit}>
          <button
            type="button"
            className="artifact-mini-btn"
            disabled={Boolean(busy) || !daemonOnline}
            onClick={() => void sendInteract("back", { kind: "back" })}
            title="后退"
            aria-label="后退"
          >
            <ArrowLeft size={13} />
          </button>
          <button
            type="button"
            className="artifact-mini-btn"
            disabled={Boolean(busy) || !daemonOnline}
            onClick={() => void sendInteract("reload", { kind: "reload" })}
            title="刷新页面并重抓画面"
            aria-label="刷新页面"
          >
            <RotateCw size={13} className={busy === "reload" ? "spin" : ""} />
          </button>
          <input
            type="text"
            className="browser-url-input"
            value={urlDraft}
            onChange={(e) => setUrlDraft(e.target.value)}
            placeholder="输入网址并回车打开"
            aria-label="浏览器地址栏"
          />
          <button
            type="button"
            className="artifact-mini-btn"
            disabled={Boolean(busy) || !daemonOnline}
            onClick={() => void sendInteract("open_visible", { kind: "open_visible" })}
            title="在本机弹出可见浏览器窗口直接接管/登录"
          >
            <ExternalLink size={12} /><span>弹出窗口</span>
          </button>
        </form>
      )}

      <div className="artifact-stage browser-stage">
        {session.status === "waiting_human" && session.pauseId && onAction && (
          <div className="browser-hitl-drawer-card">
            <strong><Hand size={14} /> {session.challengeReason || "需要人工接管完成当前步骤"}</strong>
            <div className="browser-hitl-actions">
              <button type="button" className="artifact-mini-btn" disabled={Boolean(busy)} onClick={() => void runHitlAction("open_visible")}>
                <ExternalLink size={12} /><span>打开可见窗口</span>
              </button>
              <button type="button" className="artifact-mini-btn is-active" disabled={Boolean(busy)} onClick={() => void runHitlAction("resume")}>
                {busy === "resume" ? <LoaderCircle size={12} className="spin" /> : <Play size={12} />}<span>继续执行</span>
              </button>
              <button type="button" className="artifact-mini-btn" disabled={Boolean(busy)} onClick={() => void runHitlAction("cancel")}>
                <XCircle size={12} /><span>终止</span>
              </button>
            </div>
          </div>
        )}

        {session.frameDataUrl ? (
          <div
            className={`browser-frame-box ${onInteract && daemonOnline ? "is-interactive" : ""}`}
            onClick={handleCanvasClick}
            onDoubleClick={handleCanvasDoubleClick}
            onContextMenu={handleCanvasContextMenu}
            onWheel={handleCanvasWheel}
            title={onInteract ? "左键点击 / 双击 / 右键 / 滚轮均可直接操作网页" : session.title || "受控浏览器实时画面"}
          >
            <img ref={imgRef} src={session.frameDataUrl} alt={session.title || "受控浏览器实时画面"} draggable={false} />
            {ripple && (
              <span
                key={ripple.key}
                className="browser-click-ripple"
                style={{ left: `${ripple.leftPct}%`, top: `${ripple.topPct}%` }}
                aria-hidden="true"
              />
            )}
            {onInteract && daemonOnline && (
              <span className="browser-interactive-hint">
                <MousePointerClick size={11} /> 可直接点击画面或滚轮操作{busy ? `（${busy}…）` : ""}
              </span>
            )}
          </div>
        ) : (
          <div className="artifact-empty-panel">
            <MonitorPlay size={22} />
            <strong>等待首帧渲染…</strong>
            <span>{session.title || "浏览器上下文已启动"}</span>
          </div>
        )}

        {onInteract && daemonOnline && session.frameDataUrl && (
          <div className="browser-input-bar">
            <input
              type="text"
              value={typeDraft}
              onChange={(e) => setTypeDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && typeDraft) {
                  e.preventDefault();
                  const text = typeDraft;
                  setTypeDraft("");
                  void sendInteract("type", { kind: "type", text, submit: true });
                }
              }}
              placeholder="先点击画面中的输入框，再在此输入文字或按回车发送…"
              aria-label="向受控浏览器当前焦点输入文字"
            />
            <button
              type="button"
              className="artifact-mini-btn is-active"
              disabled={!typeDraft || Boolean(busy)}
              onClick={() => {
                const text = typeDraft;
                setTypeDraft("");
                void sendInteract("type", { kind: "type", text, submit: true });
              }}
              title="发送文字并按回车"
            >
              <Send size={12} /><span>输入+回车</span>
            </button>
            <button
              type="button"
              className="artifact-mini-btn"
              disabled={Boolean(busy)}
              onClick={() => void sendInteract("key", { kind: "key", key: "Enter" })}
              title="发送 Enter 键"
            >
              <CornerDownLeft size={12} />
            </button>
            <button
              type="button"
              className="artifact-mini-btn"
              disabled={Boolean(busy)}
              onClick={() => void sendInteract("key", { kind: "key", key: "Escape" })}
              title="发送 Esc 键"
            >
              Esc
            </button>
          </div>
        )}

        {onInteract && elements.length > 0 && (
          <div className="browser-element-bar">
            <div className="browser-element-head">
              <span>可点击元素快照（{elements.length}）</span>
              {elements.length > 8 && (
                <button type="button" className="artifact-mini-btn" onClick={() => setShowAllElements((v) => !v)}>
                  {showAllElements ? "收起" : `展开全部 (${elements.length})`}
                </button>
              )}
            </div>
            <div className="browser-element-chips">
              {visibleElements.map((el) => (
                <button
                  key={el.ref}
                  type="button"
                  className="browser-element-chip"
                  disabled={Boolean(busy) || !daemonOnline}
                  onClick={() => void sendInteract(`click ${el.ref}`, { kind: "click", x: el.x, y: el.y })}
                  title={`${el.ref} [${el.role}] ${el.label} (${el.x}, ${el.y})`}
                >
                  <em>{el.ref}</em>
                  <span>{el.label}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
