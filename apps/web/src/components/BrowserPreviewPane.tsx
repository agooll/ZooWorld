import { countRender } from "../shared/performance";
import { useSyncExternalStore } from "react";
import { frameChannel } from "../hooks/browserFrames";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ExternalLink,
  Globe,
  Hand,
  LoaderCircle,
  Lock,
  Minus,
  Monitor,
  MonitorPlay,
  MoreVertical,
  Play,
  Plus,
  RotateCcw,
  RotateCw,
  SlidersHorizontal,
  Smartphone,
  Square,
  X,
} from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type CompositionEvent,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  classifyBrowserAddressInput,
  resolveBrowserAddressInput,
} from "../../../../packages/protocol/src/index.ts";
import type {
  BrowserConfig,
  BrowserProfileMode,
  BrowserRemoteInputAction,
  BrowserSessionState,
  TurnMode,
} from "../shared/types";

const STATUS_LABELS: Record<BrowserSessionState["status"], string> = {
  idle: "就绪",
  running: "运行中",
  waiting_human: "等待接管",
  completed: "可交互",
  cancelled: "已关闭",
  failed: "异常",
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
  const label = params.scopeName ? `「${params.scopeName}」` : "当前会话";
  if (!params.daemonOnline) {
    return {
      ready: false,
      heading: "本地执行机未连接",
      desc: "连接本地执行机后，可在此直接打开网页并与助手协作浏览。",
    };
  }
  if (!params.browserEnabled) {
    return {
      ready: false,
      heading: `${label}已关闭浏览器权限`,
      desc: "当前权限策略设为「禁止」，开启权限后即可打开并操作网页。",
    };
  }
  if (params.turnMode === "plan") {
    return {
      ready: false,
      heading: `${label}当前处于仅规划模式`,
      desc: "切换到执行模式后让助手访问网页，或直接在上方地址栏输入网址。",
    };
  }
  return {
    ready: true,
    heading: `${label}正在启动实时浏览器`,
    desc: "支持直接点击、滚轮与键盘输入，无需手动补全 https://。",
  };
}

function getEventModifiers(e: { altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean }): number {
  return (
    (e.altKey ? 1 : 0)
    | (e.ctrlKey ? 2 : 0)
    | (e.metaKey ? 4 : 0)
    | (e.shiftKey ? 8 : 0)
  );
}

function mapPointerButton(button: number): "left" | "middle" | "right" | "none" {
  if (button === 0) return "left";
  if (button === 1) return "middle";
  if (button === 2) return "right";
  return "none";
}

type BrowserViewportPreset = "fill" | "fullHd" | "desktop" | "tablet" | "phone";

const VIEWPORT_PRESET_OPTIONS: ReadonlyArray<{
  id: BrowserViewportPreset;
  shortLabel: string;
  label: string;
  width?: number;
  height?: number;
  mobile?: boolean;
}> = [
  { id: "fill", shortLabel: "适配桌面", label: "填满面板（桌面布局）" },
  { id: "fullHd", shortLabel: "1080p", label: "全高清 · 1920×1080", width: 1920, height: 1080 },
  { id: "desktop", shortLabel: "桌面", label: "桌面 · 1280×800", width: 1280, height: 800 },
  { id: "tablet", shortLabel: "平板", label: "平板 · 820×1180", width: 820, height: 1180 },
  { id: "phone", shortLabel: "手机", label: "手机 · 390×844", width: 390, height: 844, mobile: true },
];

const ZOOM_LEVELS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const;

function stepZoom(current: number, direction: 1 | -1): number {
  if (direction > 0) return ZOOM_LEVELS.find((z) => z > current + 0.001) ?? ZOOM_LEVELS[ZOOM_LEVELS.length - 1]!;
  return [...ZOOM_LEVELS].reverse().find((z) => z < current - 0.001) ?? ZOOM_LEVELS[0]!;
}

/** OpenMausBot 风格自适应规则：面板窄于 1280px 时按比例放大画布逻辑宽高到桌面宽度，避免网页变成巨大手机版。 */
function computeFillViewport(panelW: number, panelH: number): { width: number; height: number } {
  const w = Math.max(Math.round(panelW), 1280);
  const h = Math.max(480, Math.min(Math.round((panelH * w) / Math.max(1, panelW)), 2 * w));
  return { width: w, height: h };
}

function BrowserSettingsMenu({
  open,
  hasActiveSession,
  canInteract,
  showElements,
  viewportPreset,
  zoom,
  onSelectViewport,
  onChangeZoom,
  onToggleElements,
  onCloseBrowser,
  onCloseMenu,
  onInteract,
  browserConfig,
  onUpdateBrowserConfig,
}: {
  open: boolean;
  hasActiveSession: boolean;
  canInteract: boolean;
  showElements: boolean;
  viewportPreset: BrowserViewportPreset;
  zoom: number;
  onSelectViewport: (preset: BrowserViewportPreset) => void;
  onChangeZoom: (nextZoom: number) => void;
  onToggleElements: () => void;
  onCloseBrowser: () => void;
  onCloseMenu: () => void;
  onInteract?: (input: BrowserRemoteInputAction) => Promise<void>;
  browserConfig?: BrowserConfig;
  onUpdateBrowserConfig?: (next: BrowserConfig) => Promise<void>;
}) {
  const [mode, setMode] = useState<BrowserProfileMode>(browserConfig?.profileMode ?? "ephemeral");
  const [spaceId, setSpaceId] = useState(browserConfig?.spaceId ?? "default");
  const [cdpUrl, setCdpUrl] = useState(browserConfig?.cdpUrl ?? "http://127.0.0.1:9222");
  const [screencast, setScreencast] = useState(browserConfig?.screencast ?? true);
  const [autoIsolateSpace, setAutoIsolateSpace] = useState(browserConfig?.autoIsolateSpace === true);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    setMode(browserConfig?.profileMode ?? "ephemeral");
    setSpaceId(browserConfig?.spaceId ?? "default");
    setScreencast(browserConfig?.screencast !== false);
    setAutoIsolateSpace(browserConfig?.autoIsolateSpace === true);
    if (browserConfig?.cdpUrl) setCdpUrl(browserConfig.cdpUrl);
  }, [
    browserConfig?.profileMode,
    browserConfig?.spaceId,
    browserConfig?.cdpUrl,
    browserConfig?.screencast,
    browserConfig?.autoIsolateSpace,
  ]);

  if (!open) return null;

  const applyConfig = async (
    nextMode: BrowserProfileMode,
    opts?: { screencast?: boolean; autoIsolateSpace?: boolean },
  ) => {
    if (!onUpdateBrowserConfig) return;
    const nextScreencast = opts?.screencast ?? screencast;
    const nextAutoIsolate = opts?.autoIsolateSpace ?? autoIsolateSpace;
    setSaving(true);
    setErr("");
    try {
      await onUpdateBrowserConfig({
        profileMode: nextMode,
        ...(nextMode === "space" ? { spaceId: spaceId.trim() || "default" } : {}),
        ...(nextMode === "cdp" ? { cdpUrl: cdpUrl.trim() } : {}),
        ...(nextScreencast ? { screencast: true } : { screencast: false }),
        ...(nextAutoIsolate ? { autoIsolateSpace: true } : {}),
      });
    } catch (e) {
      setErr(e instanceof Error ? e.message : "更新浏览器设置失败");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="browser-more-popover" role="menu" aria-label="浏览器设置与高级操作">
      <div className="browser-more-section browser-viewport-section">
        <div className="browser-more-title">页面尺寸</div>
        <div className="browser-more-actions">
          {VIEWPORT_PRESET_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              role="menuitemradio"
              aria-checked={viewportPreset === opt.id}
              className="browser-menu-item"
              disabled={!canInteract || !hasActiveSession}
              onClick={() => {
                onSelectViewport(opt.id);
                onCloseMenu();
              }}
            >
              <span className="browser-menu-check">{viewportPreset === opt.id ? <Check size={13} /> : null}</span>
              <span>{opt.label}</span>
            </button>
          ))}
        </div>
        <div className="browser-zoom-row">
          <span>页面缩放</span>
          <div className="browser-zoom-controls">
            <button
              type="button"
              className="browser-zoom-btn"
              title="缩小"
              aria-label="缩小"
              disabled={!canInteract || !hasActiveSession || zoom <= ZOOM_LEVELS[0]}
              onClick={() => onChangeZoom(stepZoom(zoom, -1))}
            >
              <Minus size={12} />
            </button>
            <span className="browser-zoom-value">{Math.round(zoom * 100)}%</span>
            <button
              type="button"
              className="browser-zoom-btn"
              title="放大"
              aria-label="放大"
              disabled={!canInteract || !hasActiveSession || zoom >= ZOOM_LEVELS[ZOOM_LEVELS.length - 1]!}
              onClick={() => onChangeZoom(stepZoom(zoom, 1))}
            >
              <Plus size={12} />
            </button>
            <button
              type="button"
              className="browser-zoom-btn"
              title="重置缩放"
              aria-label="重置缩放"
              disabled={!canInteract || !hasActiveSession || zoom === 1}
              onClick={() => onChangeZoom(1)}
            >
              <RotateCcw size={11} />
            </button>
          </div>
        </div>
      </div>

      <div className="browser-more-section">
        <div className="browser-more-actions">
          {hasActiveSession && (
            <button
              type="button"
              className="browser-menu-item"
              disabled={!canInteract}
              onClick={() => {
                onCloseMenu();
                if (onInteract) void onInteract({ kind: "open_visible" });
              }}
            >
              <ExternalLink size={14} />
              <span>弹出独立窗口</span>
            </button>
          )}
          <button
            type="button"
            className="browser-menu-item"
            onClick={() => {
              onToggleElements();
              onCloseMenu();
            }}
          >
            <SlidersHorizontal size={14} />
            <span>{showElements ? "隐藏元素标记" : "显示元素标记 (调试)"}</span>
          </button>
          {hasActiveSession && (
            <button
              type="button"
              className="browser-menu-item is-danger"
              disabled={!canInteract}
              onClick={() => {
                onCloseMenu();
                onCloseBrowser();
              }}
            >
              <X size={14} />
              <span>关闭当前浏览器</span>
            </button>
          )}
        </div>
      </div>

      {onUpdateBrowserConfig && (
        <div className="browser-more-section">
          <div className="browser-more-title">会话环境与流模式</div>
          <div className="browser-space-modes">
            <button
              type="button"
              className={`bot-chip-button ${mode === "ephemeral" ? "is-active" : ""}`}
              disabled={saving}
              onClick={() => {
                setMode("ephemeral");
                void applyConfig("ephemeral");
              }}
            >
              无痕隔离
            </button>
            <button
              type="button"
              className={`bot-chip-button ${mode === "space" ? "is-active" : ""}`}
              disabled={saving}
              onClick={() => {
                setMode("space");
                void applyConfig("space");
              }}
            >
              Space 持久登录
            </button>
            <button
              type="button"
              className={`bot-chip-button ${mode === "cdp" ? "is-active" : ""}`}
              disabled={saving}
              onClick={() => {
                setMode("cdp");
                void applyConfig("cdp");
              }}
            >
              外接 CDP
            </button>
          </div>
          {mode === "space" && (
            <div className="browser-space-fields">
              <input
                value={spaceId}
                onChange={(e) => setSpaceId(e.target.value)}
                placeholder="空间名，如 default"
                disabled={saving}
              />
              <button type="button" className="bot-secondary-button" disabled={saving} onClick={() => void applyConfig("space")}>
                应用
              </button>
            </div>
          )}
          {mode === "cdp" && (
            <div className="browser-space-fields">
              <input
                value={cdpUrl}
                onChange={(e) => setCdpUrl(e.target.value)}
                placeholder="http://127.0.0.1:9222"
                disabled={saving}
              />
              <button type="button" className="bot-secondary-button" disabled={saving} onClick={() => void applyConfig("cdp")}>
                连接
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
                  void applyConfig(mode, { screencast: next });
                }}
              />
              <span>高帧率实时视频流 (Screencast)</span>
            </label>
            <label>
              <input
                type="checkbox"
                checked={autoIsolateSpace}
                disabled={saving}
                onChange={(e) => {
                  const next = e.target.checked;
                  setAutoIsolateSpace(next);
                  void applyConfig(mode, { autoIsolateSpace: next });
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

const noFrames = () => () => {};

export function BrowserPreviewPane({
  session: snapshot,
  sessionKey,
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
  sessionKey?: string;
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
  countRender("BrowserPreview");
  const feed = frameChannel(snapshot);
  const read = feed?.get ?? (() => snapshot);
  const session = useSyncExternalStore(feed?.subscribe ?? noFrames, read, read);
  const hasTabs = (session?.tabs?.length ?? 0) > 0;
  const isFailed = session?.status === "failed";
  const hasLiveSession = Boolean(
    session && ((session.status !== "cancelled" && !isFailed) || session.frameDataUrl || hasTabs),
  );
  const hasFrame = Boolean(hasLiveSession && session?.frameDataUrl);
  const canInteract = Boolean(onInteract && daemonOnline);
  const isTakeover = Boolean(session?.userTakeover);
  const displayUrl = session?.url && session.url !== "about:blank" ? session.url : "";

  const [urlDraft, setUrlDraft] = useState(displayUrl);
  const [addressFocused, setAddressFocused] = useState(false);
  const [navBusy, setNavBusy] = useState(false);
  const [manuallyClosed, setManuallyClosed] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [showElements, setShowElements] = useState(false);
  const [viewportPreset, setViewportPreset] = useState<BrowserViewportPreset>("fill");
  const [zoom, setZoom] = useState(1);
  const [surfaceFocused, setSurfaceFocused] = useState(false);
  const [ripple, setRipple] = useState<{ leftPct: number; topPct: number; key: number } | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const addressInputRef = useRef<HTMLInputElement | null>(null);
  const inputSinkRef = useRef<HTMLTextAreaElement | null>(null);
  const moreWrapRef = useRef<HTMLDivElement | null>(null);
  const autoLaunchedKeyRef = useRef<string | null>(null);
  const panelSizeRef = useRef<{ width: number; height: number }>({ width: 1280, height: 800 });
  const viewportPresetRef = useRef<BrowserViewportPreset>(viewportPreset);
  viewportPresetRef.current = viewportPreset;
  const zoomRef = useRef<number>(zoom);
  zoomRef.current = zoom;

  const onInteractRef = useRef(onInteract);
  onInteractRef.current = onInteract;
  const sessionRef = useRef(session);
  sessionRef.current = session;

  const queueChainRef = useRef<Promise<void>>(Promise.resolve());
  const pendingMoveRef = useRef<Extract<BrowserRemoteInputAction, { kind: "pointer" }> | null>(null);
  const moveRafRef = useRef<number | null>(null);
  const lastMoveSentAtRef = useRef(0);
  const activeButtonsRef = useRef(0);
  const pendingWheelRef = useRef<{ deltaX: number; deltaY: number; x?: number; y?: number; modifiers: number } | null>(null);
  const wheelRafRef = useRef<number | null>(null);
  const composingRef = useRef(false);
  const suppressedInputRef = useRef(false);
  const handledDownKeysRef = useRef(new Set<string>());
  const lastResizeRef = useRef<{ width: number; height: number; zoom: number; preset: BrowserViewportPreset } | null>(null);
  const resizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const sendViewportResize = (preset: BrowserViewportPreset, nextZoom: number, force = false) => {
    const opt = VIEWPORT_PRESET_OPTIONS.find((item) => item.id === preset);
    const base = preset === "fill"
      ? computeFillViewport(panelSizeRef.current.width, panelSizeRef.current.height)
      : { width: opt?.width ?? 1280, height: opt?.height ?? 800 };
    const targetW = Math.max(200, Math.min(3840, Math.round(base.width / nextZoom)));
    const targetH = Math.max(200, Math.min(3840, Math.round(base.height / nextZoom)));
    const prev = lastResizeRef.current;
    if (
      !force
      && prev
      && prev.preset === preset
      && prev.zoom === nextZoom
      && Math.abs(targetW - prev.width) < 28
      && Math.abs(targetH - prev.height) < 28
    ) {
      return;
    }
    lastResizeRef.current = { width: targetW, height: targetH, zoom: nextZoom, preset };
    enqueueInteract({
      kind: "resize",
      width: targetW,
      height: targetH,
      deviceScaleFactor: nextZoom,
      mobile: Boolean(opt?.mobile),
    });
  };

  useEffect(() => {
    setManuallyClosed(false);
    autoLaunchedKeyRef.current = null;
  }, [sessionKey]);

  const scopeLaunchKey = sessionKey ?? "__default__";
  useEffect(() => {
    if (
      hasLiveSession
      || manuallyClosed
      || isFailed
      || !browserEnabled
      || !daemonOnline
      || turnMode === "plan"
      || !onInteract
    ) {
      return;
    }
    if (autoLaunchedKeyRef.current === scopeLaunchKey) return;
    autoLaunchedKeyRef.current = scopeLaunchKey;
    void onInteract({ kind: "new_tab" }).catch(() => {
      autoLaunchedKeyRef.current = null;
    });
  }, [scopeLaunchKey, hasLiveSession, manuallyClosed, isFailed, browserEnabled, daemonOnline, turnMode, onInteract]);

  useEffect(() => {
    if (!addressFocused) {
      setUrlDraft(displayUrl);
    }
  }, [displayUrl, addressFocused]);

  useEffect(() => {
    if (!moreOpen || typeof document === "undefined") return;
    const onDocPointerDown = (e: PointerEvent) => {
      if (moreWrapRef.current && !moreWrapRef.current.contains(e.target as Node)) {
        setMoreOpen(false);
      }
    };
    document.addEventListener("pointerdown", onDocPointerDown);
    return () => document.removeEventListener("pointerdown", onDocPointerDown);
  }, [moreOpen]);

  const enqueueInteract = (input: BrowserRemoteInputAction) => {
    const fn = onInteractRef.current;
    if (!fn) return;
    queueChainRef.current = queueChainRef.current
      .catch(() => {})
      .then(() => fn(input));
  };

  const flushPendingMove = () => {
    if (moveRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(moveRafRef.current);
      moveRafRef.current = null;
    }
    const next = pendingMoveRef.current;
    pendingMoveRef.current = null;
    if (next) {
      lastMoveSentAtRef.current = Date.now();
      enqueueInteract(next);
    }
  };

  const mapClientToPageCoords = (
    clientX: number,
    clientY: number,
    clampToBounds = false,
  ): { x: number; y: number; leftPct: number; topPct: number } | null => {
    const img = imgRef.current;
    const cur = sessionRef.current;
    if (!img) return null;
    const rect = img.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const naturalW = img.naturalWidth || cur?.viewportWidth || 1280;
    const naturalH = img.naturalHeight || cur?.viewportHeight || 800;
    if (naturalW <= 0 || naturalH <= 0) return null;

    const scale = Math.min(rect.width / naturalW, rect.height / naturalH);
    const drawnW = naturalW * scale;
    const drawnH = naturalH * scale;
    const left = rect.left + (rect.width - drawnW) / 2;
    const top = rect.top + (rect.height - drawnH) / 2;

    if (!clampToBounds && (clientX < left || clientX > left + drawnW || clientY < top || clientY > top + drawnH)) {
      return null;
    }
    const clampedX = Math.max(left, Math.min(left + drawnW, clientX));
    const clampedY = Math.max(top, Math.min(top + drawnH, clientY));
    const pageW = cur?.viewportWidth || naturalW;
    const pageH = cur?.viewportHeight || naturalH;
    return {
      x: Math.max(0, Math.min(pageW - 1, Math.round(((clampedX - left) / drawnW) * pageW))),
      y: Math.max(0, Math.min(pageH - 1, Math.round(((clampedY - top) / drawnH) * pageH))),
      leftPct: ((clampedX - rect.left) / rect.width) * 100,
      topPct: ((clampedY - rect.top) / rect.height) * 100,
    };
  };

  // Native non-passive wheel listener so rolling inside viewport scrolls remote page instead of drawer
  useEffect(() => {
    const el = stageRef.current;
    if (!el || !hasFrame || !canInteract) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const mapped = mapClientToPageCoords(e.clientX, e.clientY, true);
      const modifiers = getEventModifiers(e);
      const prev = pendingWheelRef.current;
      pendingWheelRef.current = {
        deltaX: (prev?.deltaX ?? 0) + Math.round(e.deltaX),
        deltaY: (prev?.deltaY ?? 0) + Math.round(e.deltaY),
        ...(mapped ? { x: mapped.x, y: mapped.y } : {}),
        modifiers,
      };
      if (wheelRafRef.current === null && typeof requestAnimationFrame === "function") {
        wheelRafRef.current = requestAnimationFrame(() => {
          wheelRafRef.current = null;
          const acc = pendingWheelRef.current;
          pendingWheelRef.current = null;
          if (!acc || (acc.deltaX === 0 && acc.deltaY === 0)) return;
          enqueueInteract({
            kind: "scroll",
            deltaY: Math.max(-4000, Math.min(4000, acc.deltaY)),
            ...(acc.deltaX !== 0 ? { deltaX: Math.max(-4000, Math.min(4000, acc.deltaX)) } : {}),
            ...(acc.x !== undefined && acc.y !== undefined ? { x: acc.x, y: acc.y } : {}),
            ...(acc.modifiers ? { modifiers: acc.modifiers } : {}),
          });
        });
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
      if (wheelRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(wheelRafRef.current);
        wheelRafRef.current = null;
      }
      pendingWheelRef.current = null;
    };
  }, [hasFrame, canInteract]);

  // Adaptive ResizeObserver: keeps sites at >= 1280px desktop width matching panel ratio, or fixed preset
  useEffect(() => {
    const el = stageRef.current;
    if (!el || !hasLiveSession || !canInteract || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const { width, height } = entry.contentRect;
      if (width < 200 || height < 200) return;
      panelSizeRef.current = { width, height };
      if (viewportPresetRef.current !== "fill") return;
      if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current);
      resizeTimerRef.current = setTimeout(() => {
        sendViewportResize("fill", zoomRef.current, lastResizeRef.current === null);
      }, 220);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      if (resizeTimerRef.current) {
        clearTimeout(resizeTimerRef.current);
        resizeTimerRef.current = null;
      }
    };
  }, [hasLiveSession, canInteract]);

  useEffect(() => () => {
    if (moveRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(moveRafRef.current);
    }
    if (wheelRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(wheelRafRef.current);
    }
    if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current);
  }, []);

  const focusPageSink = () => {
    try {
      inputSinkRef.current?.focus({ preventScroll: true });
    } catch {
      inputSinkRef.current?.focus();
    }
  };

  const focusAddressBar = (clear = false) => {
    if (clear) setUrlDraft("");
    setTimeout(() => {
      const input = addressInputRef.current;
      if (!input) return;
      input.focus();
      input.select();
    }, 0);
  };

  const navigateToUrl = async (targetUrl: string) => {
    if (!targetUrl || !canInteract || !onInteract) return;
    setManuallyClosed(false);
    setNavBusy(true);
    addressInputRef.current?.blur();
    focusPageSink();
    try {
      await onInteract({ kind: "navigate", url: targetUrl });
    } finally {
      setNavBusy(false);
    }
  };

  const submitAddress = async (e: FormEvent, directCom = false) => {
    e.preventDefault();
    const targetUrl = resolveBrowserAddressInput(urlDraft, { directCom });
    if (!targetUrl) return;
    await navigateToUrl(targetUrl);
  };

  const handleOpenBlankTab = () => {
    if (!canInteract) return;
    setManuallyClosed(false);
    enqueueInteract({ kind: "new_tab" });
    focusAddressBar(true);
  };

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!canInteract) return;
    focusPageSink();
    activeButtonsRef.current = e.buttons;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore synthetic events
    }
    const coords = mapClientToPageCoords(e.clientX, e.clientY, false);
    if (!coords) return;
    flushPendingMove();
    setRipple({ leftPct: coords.leftPct, topPct: coords.topPct, key: Date.now() });
    enqueueInteract({
      kind: "pointer",
      action: "down",
      x: coords.x,
      y: coords.y,
      button: mapPointerButton(e.button),
      clickCount: e.detail >= 2 ? 2 : 1,
      modifiers: getEventModifiers(e),
    });
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!canInteract) return;
    activeButtonsRef.current = e.buttons;
    const dragging = e.buttons !== 0;
    const minIntervalMs = dragging ? 16 : 48;
    const coords = mapClientToPageCoords(e.clientX, e.clientY, dragging);
    if (!coords) return;
    pendingMoveRef.current = {
      kind: "pointer",
      action: "move",
      x: coords.x,
      y: coords.y,
      button: dragging ? mapPointerButton(e.button) : "none",
      modifiers: getEventModifiers(e),
    };
    if (moveRafRef.current === null && typeof requestAnimationFrame === "function") {
      moveRafRef.current = requestAnimationFrame(() => {
        moveRafRef.current = null;
        if (!pendingMoveRef.current) return;
        const now = Date.now();
        if (now - lastMoveSentAtRef.current < minIntervalMs && activeButtonsRef.current === 0) {
          return;
        }
        flushPendingMove();
      });
    }
  };

  const handlePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!canInteract) return;
    const hadCapture = activeButtonsRef.current !== 0;
    activeButtonsRef.current = e.buttons;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
    const coords = mapClientToPageCoords(e.clientX, e.clientY, hadCapture);
    if (!coords) return;
    flushPendingMove();
    enqueueInteract({
      kind: "pointer",
      action: "up",
      x: coords.x,
      y: coords.y,
      button: mapPointerButton(e.button),
      clickCount: 1,
      modifiers: getEventModifiers(e),
    });
  };

  const handleSinkKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!canInteract) return;
    if (e.shiftKey && e.key === "Escape") {
      e.preventDefault();
      focusAddressBar(false);
      return;
    }
    if (composingRef.current || e.nativeEvent.isComposing || e.key === "Process" || e.key === "Dead") {
      return;
    }
    // Allow host clipboard paste event to fire so local clipboard text transfers to remote browser
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "v") {
      return;
    }
    // Let OS modifier-only keys pass without interrupting IME toggles
    if (e.key === "Shift" || e.key === "Control" || e.key === "Alt" || e.key === "Meta") {
      return;
    }
    e.preventDefault();
    suppressedInputRef.current = true;
    handledDownKeysRef.current.add(e.code || e.key);
    const modifiers = getEventModifiers(e);
    const isPrintableSingle = e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey;
    enqueueInteract({
      kind: "key_event",
      action: "down",
      key: e.key,
      ...(e.code ? { code: e.code } : {}),
      ...(e.keyCode ? { keyCode: e.keyCode } : {}),
      ...(isPrintableSingle ? { text: e.key } : {}),
      ...(modifiers ? { modifiers } : {}),
    });
  };

  const handleSinkKeyUp = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    suppressedInputRef.current = false;
    const token = e.code || e.key;
    if (!handledDownKeysRef.current.has(token)) return;
    handledDownKeysRef.current.delete(token);
    if (!canInteract) return;
    const modifiers = getEventModifiers(e);
    enqueueInteract({
      kind: "key_event",
      action: "up",
      key: e.key,
      ...(e.code ? { code: e.code } : {}),
      ...(e.keyCode ? { keyCode: e.keyCode } : {}),
      ...(modifiers ? { modifiers } : {}),
    });
  };

  const handleSinkCompositionStart = () => {
    composingRef.current = true;
  };

  const handleSinkCompositionEnd = (e: CompositionEvent<HTMLTextAreaElement>) => {
    composingRef.current = false;
    const text = e.data || e.currentTarget.value;
    e.currentTarget.value = "";
    if (text && canInteract) {
      enqueueInteract({ kind: "type", text });
    }
  };

  const handleSinkInput = (e: FormEvent<HTMLTextAreaElement>) => {
    if (composingRef.current) return;
    const el = e.currentTarget;
    if (suppressedInputRef.current) {
      suppressedInputRef.current = false;
      el.value = "";
      return;
    }
    const text = el.value;
    el.value = "";
    if (text && canInteract) {
      enqueueInteract({ kind: "type", text });
    }
  };

  const handleSinkPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = e.clipboardData?.getData("text");
    if (!pasted || !canInteract) return;
    e.preventDefault();
    e.currentTarget.value = "";
    enqueueInteract({ kind: "type", text: pasted });
  };

  const empty = resolveBrowserEmptyCopy({ browserEnabled, daemonOnline, scopeName, turnMode });
  const tabsToRender = hasLiveSession
    ? (session?.tabs && session.tabs.length > 0
      ? session.tabs
      : [{ id: "active-tab", title: session?.title || displayUrl || "新标签页", url: session?.url || "about:blank", active: true }])
    : [];
  const isHttps = (session?.url || urlDraft).trim().startsWith("https://");
  const isLoading = Boolean(navBusy || session?.loading);
  const canGoBack = Boolean(hasLiveSession && (session?.canGoBack ?? true));
  const canGoForward = Boolean(hasLiveSession && session?.canGoForward);

  const liveBadgeText = !hasLiveSession
    ? (daemonOnline ? "就绪" : "离线")
    : session?.status === "waiting_human"
      ? STATUS_LABELS.waiting_human
      : isTakeover
        ? "已接管"
        : session?.screencastActive
          ? "LIVE 实时流"
          : STATUS_LABELS[session?.status ?? "completed"];

  const liveBadgeClass = !hasLiveSession
    ? "is-idle"
    : session?.status === "waiting_human"
      ? "is-warn"
      : isTakeover
        ? "is-takeover"
        : session?.screencastActive || session?.status === "running"
          ? "is-live"
          : "is-connected";

  return (
    <div className="browser-shell">
      <header className="browser-chrome-header">
        <div className="browser-tab-strip" role="tablist" aria-label="浏览器标签页">
          {tabsToRender.map((tab) => {
            const realTab = Boolean(session?.tabs?.some((item) => item.id === tab.id));
            return (
              <div
                key={tab.id}
                className={`browser-tab-chip ${tab.active ? "is-active" : ""}`}
                role="tab"
                aria-selected={tab.active}
              >
                <button
                  type="button"
                  className="browser-tab-main"
                  disabled={!canInteract || !realTab}
                  title={tab.url || tab.title}
                  onClick={() => realTab && enqueueInteract({ kind: "switch_tab", tabId: tab.id })}
                >
                  {isLoading && tab.active ? <LoaderCircle size={12} className="spin" /> : <Globe size={12} />}
                  <span>{tab.title || tab.url || "新标签页"}</span>
                </button>
                {realTab && (
                  <button
                    type="button"
                    className="browser-tab-close"
                    aria-label="关闭标签页"
                    disabled={!canInteract}
                    onClick={() => {
                      if (tabsToRender.length <= 1) setManuallyClosed(true);
                      enqueueInteract({ kind: "close_tab", tabId: tab.id });
                    }}
                  >
                    <X size={11} />
                  </button>
                )}
              </div>
            );
          })}
          <button
            type="button"
            className="browser-tab-add"
            title="新建空白标签页"
            aria-label="新建空白标签页"
            disabled={!canInteract}
            onClick={handleOpenBlankTab}
          >
            <Plus size={14} />
          </button>

          <div className="browser-tab-tools" ref={moreWrapRef}>
            <button
              type="button"
              className={`browser-size-pill ${moreOpen ? "is-active" : ""}`}
              title="切换网页尺寸与缩放"
              aria-label="页面尺寸与缩放"
              onClick={() => setMoreOpen((prev) => !prev)}
            >
              {viewportPreset === "phone" ? <Smartphone size={12} /> : <Monitor size={12} />}
              <span>
                {VIEWPORT_PRESET_OPTIONS.find((item) => item.id === viewportPreset)?.shortLabel ?? "适配桌面"}
                {zoom !== 1 ? ` · ${Math.round(zoom * 100)}%` : ""}
              </span>
            </button>
            <span
              className={`browser-live-stream-pill ${liveBadgeClass}`}
              title={session?.engineLabel || liveBadgeText}
            >
              <span className="browser-pill-dot" aria-hidden="true" />
              <span>{liveBadgeText}</span>
            </span>
            <button
              type="button"
              className={`browser-icon-btn ${moreOpen ? "is-active" : ""}`}
              title="浏览器设置与操作"
              aria-label="更多操作"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((prev) => !prev)}
            >
              <MoreVertical size={15} />
            </button>
            <BrowserSettingsMenu
              open={moreOpen}
              hasActiveSession={hasLiveSession}
              canInteract={canInteract}
              showElements={showElements}
              viewportPreset={viewportPreset}
              zoom={zoom}
              onSelectViewport={(nextPreset) => {
                setViewportPreset(nextPreset);
                sendViewportResize(nextPreset, zoomRef.current, true);
              }}
              onChangeZoom={(nextZoom) => {
                setZoom(nextZoom);
                sendViewportResize(viewportPresetRef.current, nextZoom, true);
              }}
              onToggleElements={() => setShowElements((prev) => !prev)}
              onCloseBrowser={() => {
                setManuallyClosed(true);
                if (onInteract) void onInteract({ kind: "close" });
              }}
              onCloseMenu={() => setMoreOpen(false)}
              onInteract={onInteract}
              browserConfig={browserConfig}
              onUpdateBrowserConfig={onUpdateBrowserConfig}
            />
          </div>
        </div>

        <form className="browser-nav-bar" onSubmit={(e) => void submitAddress(e)}>
          <div className="browser-nav-controls">
            <button
              type="button"
              className="browser-icon-btn"
              title="后退"
              aria-label="后退"
              disabled={!canInteract || !canGoBack}
              onClick={() => enqueueInteract({ kind: "back" })}
            >
              <ArrowLeft size={14} />
            </button>
            <button
              type="button"
              className="browser-icon-btn"
              title="前进"
              aria-label="前进"
              disabled={!canInteract || !canGoForward}
              onClick={() => enqueueInteract({ kind: "forward" })}
            >
              <ArrowRight size={14} />
            </button>
            <button
              type="button"
              className="browser-icon-btn"
              title="刷新页面"
              aria-label="刷新页面"
              disabled={!canInteract || !hasLiveSession}
              onClick={() => enqueueInteract({ kind: "reload" })}
            >
              <RotateCw size={14} className={isLoading ? "spin" : undefined} />
            </button>
          </div>

          <div className={`browser-address-bar ${addressFocused ? "is-focused" : ""}`}>
            <span className={`browser-address-lock ${isHttps ? "is-secure" : ""}`} aria-hidden="true">
              {isHttps ? <Lock size={12} /> : <Globe size={12} />}
            </span>
            <input
              ref={addressInputRef}
              className="browser-url-input"
              value={urlDraft}
              disabled={!canInteract}
              onChange={(e) => setUrlDraft(e.target.value)}
              onFocus={(e) => {
                setAddressFocused(true);
                e.currentTarget.select();
              }}
              onBlur={() => setAddressFocused(false)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setUrlDraft(displayUrl);
                  e.currentTarget.blur();
                  focusPageSink();
                } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  void submitAddress(e, true);
                }
              }}
              placeholder="搜索或输入网址（如 baidu.com，自动补全 https://）"
              aria-label="浏览器地址栏"
            />
            {addressFocused && urlDraft.trim() && urlDraft.trim() !== displayUrl && (() => {
              const hint = classifyBrowserAddressInput(urlDraft);
              if (!hint) return null;
              if (hint.kind === "domain-auto" && hint.autoScheme) {
                return <span className="browser-omnibox-badge">{hint.autoScheme}://</span>;
              }
              if (hint.kind === "search") {
                return (
                  <div className="browser-omnibox-hints">
                    {hint.directComUrl && (
                      <button
                        type="button"
                        className="browser-omnibox-com"
                        onMouseDown={(ev) => {
                          ev.preventDefault();
                          void navigateToUrl(hint.directComUrl!);
                        }}
                      >
                        .com 直达
                      </button>
                    )}
                    <span className="browser-omnibox-badge">百度搜索</span>
                  </div>
                );
              }
              return null;
            })()}
          </div>

          {isLoading && <div className="browser-loading-bar" aria-hidden="true" />}
        </form>
      </header>

      {session?.status === "waiting_human" && session.pauseId && onAction && (
        <div className="browser-hitl-drawer-card">
          <strong>
            <Hand size={14} />
            {session.challengeReason || "检测到登录或人机验证步骤，请直接操作画面或打开可见窗口。"}
          </strong>
          <div className="browser-hitl-actions">
            <button type="button" className="bot-secondary-button" onClick={() => enqueueInteract({ kind: "open_visible" })}>
              <ExternalLink size={13} /><span>弹出窗口</span>
            </button>
            <button type="button" className="bot-primary-button" onClick={() => void onAction(session.pauseId!, session.turnId, "resume")}>
              <Play size={13} /><span>接管完成，继续</span>
            </button>
            <button type="button" className="bot-danger-button" onClick={() => void onAction(session.pauseId!, session.turnId, "cancel")}>
              <Square size={12} /><span>停止任务</span>
            </button>
          </div>
        </div>
      )}

      <div className="browser-viewport-stage">
        {!hasFrame ? (
          <div className="browser-empty-stage">
            {!isFailed && (hasLiveSession || (empty.ready && canInteract && !manuallyClosed)) ? (
              <div className="browser-empty-card">
                <LoaderCircle size={26} className="spin" />
                <h3>{hasLiveSession ? "正在准备浏览器画面..." : empty.heading}</h3>
                <p>{empty.desc}</p>
                {!hasLiveSession && (
                  <div className="browser-empty-actions">
                    <button type="button" className="bot-secondary-button" onClick={handleOpenBlankTab}>
                      <Plus size={14} /><span>立即打开浏览器</span>
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <div className="browser-empty-card">
                <div className="browser-empty-glyph">
                  <Globe size={26} />
                </div>
                <h3>{isFailed ? "实时浏览器启动失败" : manuallyClosed ? "已关闭浏览器" : empty.heading}</h3>
                <p>{isFailed ? (session?.challengeReason || "请确认本机已安装 Edge 或 Chrome 后重试。") : manuallyClosed ? "可随时重新打开浏览器或直接在上方输入网址。" : empty.desc}</p>
                <div className="browser-empty-actions">
                  {empty.ready && canInteract && (
                    <button type="button" className="bot-primary-button" onClick={handleOpenBlankTab}>
                      <Plus size={14} /><span>{isFailed ? "重试打开浏览器" : "重新打开浏览器"}</span>
                    </button>
                  )}
                  {!browserEnabled && onConfigureBrowser && (
                    <button type="button" className="bot-secondary-button" onClick={onConfigureBrowser}>
                      <SlidersHorizontal size={13} /><span>查看权限设置</span>
                    </button>
                  )}
                  {browserEnabled && turnMode === "plan" && onSwitchExecuteMode && (
                    <button type="button" className="bot-primary-button" onClick={onSwitchExecuteMode}>
                      <Play size={13} /><span>切换为执行模式</span>
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        ) : (
          <div
            ref={stageRef}
            className={`browser-frame-box ${canInteract ? "is-interactive" : ""} ${surfaceFocused ? "is-focused" : ""}`}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            onContextMenu={(e) => e.preventDefault()}
          >
            <img
              ref={imgRef}
              className="browser-frame-surface"
              src={session!.frameDataUrl}
              alt={session?.title || session?.url || "浏览器实时画面"}
              draggable={false}
            />
            <textarea
              ref={inputSinkRef}
              className="browser-input-sink"
              aria-label="网页键盘输入"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              onFocus={() => setSurfaceFocused(true)}
              onBlur={() => {
                setSurfaceFocused(false);
                handledDownKeysRef.current.clear();
              }}
              onKeyDown={handleSinkKeyDown}
              onKeyUp={handleSinkKeyUp}
              onCompositionStart={handleSinkCompositionStart}
              onCompositionEnd={handleSinkCompositionEnd}
              onInput={handleSinkInput}
              onPaste={handleSinkPaste}
            />
            {ripple && (
              <span
                key={ripple.key}
                className="browser-click-ripple"
                style={{ left: `${ripple.leftPct}%`, top: `${ripple.topPct}%` }}
              />
            )}
          </div>
        )}

        {showElements && hasLiveSession && Boolean(session?.interactiveElements?.length) && (
          <div className="browser-element-bar">
            <div className="browser-element-head">
              <span>页面可点击元素 ({session!.interactiveElements!.length})</span>
              <button type="button" className="bot-chip-button" onClick={() => setShowElements(false)}>
                收起
              </button>
            </div>
            <div className="browser-element-chips">
              {session!.interactiveElements!.map((el) => (
                <button
                  key={el.ref}
                  type="button"
                  className="browser-element-chip"
                  disabled={!canInteract}
                  title={`${el.ref} [${el.role}] ${el.label}`}
                  onClick={() => {
                    focusPageSink();
                    enqueueInteract({ kind: "click", x: el.x, y: el.y });
                  }}
                >
                  <em>{el.ref}</em>
                  <span>{el.label || el.role}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {hasLiveSession && (
        <footer className="browser-footer-bar">
          <span className="browser-footer-hint">
            {isTakeover
              ? "你已接管控制 · 直接点击、滚动或键盘输入（Shift+Esc 返回地址栏）"
              : "直接点击或滚动页面即可接管操作"}
          </span>
          <button
            type="button"
            className={isTakeover ? "bot-primary-button" : "bot-secondary-button"}
            disabled={!canInteract}
            onClick={() => {
              const nextActive = !isTakeover;
              enqueueInteract({ kind: "takeover", active: nextActive });
              if (nextActive) focusPageSink();
            }}
          >
            <Hand size={13} />
            <span>{isTakeover ? "交还给助手" : "接管"}</span>
          </button>
        </footer>
      )}
    </div>
  );
}
