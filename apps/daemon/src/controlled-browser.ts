import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import {
  normalizeBrowserConfig,
  resolveBrowserAddressInput,
  type BrowserActionKind as ProtocolBrowserActionKind,
  type BrowserChallengeKind,
  type BrowserConfig,
  type BrowserInteractiveElement,
  type BrowserRemoteInputAction,
  type BrowserSessionState,
} from "../../../packages/protocol/src/index.ts";
import { createSystemCdpLauncher } from "./cdp-browser.ts";

export type BrowserActionKind =
  | ProtocolBrowserActionKind
  | "navigate"
  | "snapshot"
  | "click"
  | "fill"
  | "scroll"
  | "press_key"
  | "hover"
  | "wait_for"
  | "back"
  | "extract"
  | "screenshot"
  | "close";

export interface BrowserControlArgs {
  action: BrowserActionKind;
  url?: string;
  selector?: string;
  ref?: string;
  x?: number;
  y?: number;
  value?: string;
  deltaY?: number;
  key?: string;
  ms?: number;
  maxChars?: number;
}

export interface BrowserPageSnapshot {
  url: string;
  title: string;
  bodyText: string;
  hasPasswordInput: boolean;
  hasCaptchaMarker: boolean;
  elements?: BrowserInteractiveElement[];
}

export interface BrowserPageLike {
  tabId?: string;
  url(): string;
  title(): Promise<string>;
  goto(url: string, options?: { waitUntil?: "domcontentloaded" | "load"; timeout?: number }): Promise<unknown>;
  setContent?(html: string): Promise<void>;
  locator(selector: string): {
    first(): {
      click(options?: { timeout?: number }): Promise<unknown>;
      fill(value: string, options?: { timeout?: number }): Promise<unknown>;
      innerText(options?: { timeout?: number }): Promise<string>;
    };
  };
  evaluate<R = unknown>(fn: (() => R) | ((arg: never) => R), arg?: unknown): Promise<unknown>;
  screenshot(options?: { type?: "jpeg" | "png"; quality?: number; fullPage?: boolean }): Promise<Buffer>;
  close(): Promise<void>;
  clickAt?(x: number, y: number, opts?: { button?: "left" | "right"; doubleClick?: boolean }): Promise<void>;
  hoverAt?(x: number, y: number): Promise<void>;
  pointerEvent?(action: "move" | "down" | "up", x: number, y: number, opts?: { button?: "left" | "middle" | "right" | "none"; clickCount?: number; modifiers?: number }): Promise<void>;
  scrollBy?(deltaX: number, deltaY: number, opts?: { x?: number; y?: number; modifiers?: number }): Promise<void>;
  keyEvent?(action: "down" | "up", opts: { key: string; code?: string; keyCode?: number; text?: string; modifiers?: number }): Promise<void>;
  pressKey?(key: string): Promise<void>;
  typeText?(text: string): Promise<void>;
  getNavigationState?(): Promise<{ canGoBack: boolean; canGoForward: boolean }>;
  goBack?(): Promise<void>;
  goForward?(): Promise<void>;
  reload?(): Promise<void>;
  setViewport?(width: number, height: number, opts?: { deviceScaleFactor?: number; mobile?: boolean }): Promise<void>;
  bringToFront?(): Promise<void>;
  startScreencast?(onFrame: (dataUrl: string) => void, options?: { maxWidth?: number; maxHeight?: number }): Promise<void>;
  stopScreencast?(): Promise<void>;
  mouse?: {
    click(x: number, y: number, options?: { button?: "left" | "right"; clickCount?: number }): Promise<void>;
    move(x: number, y: number): Promise<void>;
    down?(options?: { button?: "left" | "middle" | "right"; clickCount?: number }): Promise<void>;
    up?(options?: { button?: "left" | "middle" | "right"; clickCount?: number }): Promise<void>;
    wheel(deltaX: number, deltaY: number): Promise<void>;
  };
  keyboard?: {
    press(key: string): Promise<void>;
    down?(key: string): Promise<void>;
    up?(key: string): Promise<void>;
    insertText(text: string): Promise<void>;
  };
}

export interface BrowserContextLike {
  newPage(): Promise<BrowserPageLike>;
  pages(): BrowserPageLike[];
  storageState(): Promise<unknown>;
  addCookies?(cookies: unknown[]): Promise<void>;
  close(): Promise<void>;
}

export interface BrowserLike {
  engineLabel?: string;
  newContext(options?: Record<string, unknown>): Promise<BrowserContextLike>;
  close(): Promise<void>;
}

export interface BrowserLauncherLike {
  launch(options?: { headless?: boolean; args?: string[]; userDataDir?: string }): Promise<BrowserLike>;
}

const VALID_ACTIONS = new Set<BrowserActionKind>([
  "navigate",
  "snapshot",
  "click",
  "fill",
  "scroll",
  "press_key",
  "hover",
  "wait_for",
  "back",
  "extract",
  "screenshot",
  "close",
]);
const BLOCKED_HOSTNAMES = new Set(["metadata.google.internal", "metadata.goog", "0.0.0.0"]);
const DEFAULT_VIEWPORT = { width: 1280, height: 800 };

const BROWSER_START_PAGE_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>新标签页</title><style>
*{box-sizing:border-box}html,body{margin:0;height:100%;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#0f172a;color:#f1f5f9;display:flex;align-items:center;justify-content:center}
main{width:min(560px,92vw);display:grid;gap:22px;justify-items:center;padding:24px 16px}
h1{margin:0;font-size:20px;font-weight:600;letter-spacing:.3px;color:#e2e8f0}
form{width:100%;display:flex;gap:8px;background:#1e293b;border:1px solid #334155;border-radius:999px;padding:6px 8px 6px 16px}
form:focus-within{border-color:#60a5fa;box-shadow:0 0 0 2px rgba(96,165,250,.22)}
input{flex:1;min-width:0;border:0;outline:0;background:transparent;color:#f8fafc;font-size:14px}
button{border:0;border-radius:999px;padding:7px 16px;background:#3b82f6;color:#fff;font-size:13px;font-weight:500;cursor:pointer}
button:hover{background:#2563eb}
.grid{width:100%;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
a{display:flex;flex-direction:column;gap:4px;padding:12px 14px;border-radius:12px;background:#1e293b;border:1px solid #334155;color:#f1f5f9;text-decoration:none;transition:border-color .15s,background .15s}
a:hover{background:#273549;border-color:#60a5fa}
a strong{font-size:13.5px}a span{font-size:11px;color:#94a3b8;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
</style></head><body><main><h1>实时浏览器已就绪</h1><form onsubmit="event.preventDefault();var v=document.getElementById('q').value.trim();if(!v)return;var u=/^https?:\\/\\//i.test(v)?v:(/^[^\\s]+\\.[^\\s]+/.test(v)||/^localhost(:\\d+)?/i.test(v)?(/^localhost/i.test(v)?'http://':'https://')+v:'https://www.baidu.com/s?wd='+encodeURIComponent(v));location.href=u"><input id="q" placeholder="搜索百度，或直接点击下方站点" autocomplete="off"><button type="submit">前往</button></form><section class="grid"><a href="https://www.baidu.com"><strong>百度</strong><span>baidu.com</span></a><a href="https://cn.bing.com"><strong>Bing 必应</strong><span>cn.bing.com</span></a><a href="https://github.com"><strong>GitHub</strong><span>github.com</span></a><a href="https://www.bilibili.com"><strong>Bilibili</strong><span>bilibili.com</span></a><a href="https://www.zhihu.com"><strong>知乎</strong><span>zhihu.com</span></a><a href="https://www.google.com"><strong>Google</strong><span>google.com</span></a></section></main></body></html>`;

function isBlockedIpHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (BLOCKED_HOSTNAMES.has(lower)) return true;
  if (lower === "::" || lower.startsWith("fe80:") || lower.startsWith("fc00:") || lower.startsWith("fd")) return true;
  return /^169\.254\./.test(lower) || /^100\.100\.100\.200$/.test(lower);
}

/** 严格校验受控浏览器访问的 URL，仅放行 http/https 且阻断内网云元数据与危险 scheme。 */
export function validateBrowserUrl(raw: unknown): { ok: true; url: string } | { ok: false; code: string; error: string } {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 2048) {
    return { ok: false, code: "INVALID_URL", error: "网页地址无效或过长" };
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return { ok: false, code: "INVALID_URL", error: "网页地址格式错误" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, code: "BLOCKED_URL_SCHEME", error: `受控浏览器禁止访问 ${parsed.protocol} 协议` };
  }
  if (isBlockedIpHostname(parsed.hostname)) {
    return { ok: false, code: "BLOCKED_URL_HOST", error: `受控浏览器禁止访问受限主机 ${parsed.hostname}` };
  }
  return { ok: true, url: parsed.toString() };
}

function isOptionalString(value: unknown, maxLen: number): boolean {
  return value === undefined || (typeof value === "string" && value.length <= maxLen);
}

function isNonEmptyString(value: unknown, maxLen: number): boolean {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maxLen;
}

function isCoord(value: unknown, max: number): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max;
}

const BROWSER_ARG_KEYS = new Set([
  "action",
  "url",
  "selector",
  "ref",
  "x",
  "y",
  "value",
  "deltaY",
  "key",
  "ms",
  "maxChars",
]);

export function isValidBrowserArgs(args: unknown): args is BrowserControlArgs {
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  const record = args as Record<string, unknown>;
  if (Object.keys(record).some((key) => !BROWSER_ARG_KEYS.has(key))) return false;
  if (typeof record.action !== "string" || !VALID_ACTIONS.has(record.action as BrowserActionKind)) return false;
  if (!isOptionalString(record.selector, 400) || !isOptionalString(record.ref, 32) || !isOptionalString(record.value, 4000)) {
    return false;
  }
  if (!isOptionalString(record.key, 32)) return false;
  if (record.x !== undefined && !isCoord(record.x, 4096)) return false;
  if (record.y !== undefined && !isCoord(record.y, 4096)) return false;
  if (record.deltaY !== undefined && (typeof record.deltaY !== "number" || !Number.isFinite(record.deltaY) || record.deltaY < -4000 || record.deltaY > 4000)) {
    return false;
  }
  if (record.ms !== undefined && (typeof record.ms !== "number" || !Number.isInteger(record.ms) || record.ms < 100 || record.ms > 10_000)) {
    return false;
  }
  if (record.maxChars !== undefined) {
    if (typeof record.maxChars !== "number" || !Number.isInteger(record.maxChars)) return false;
    if (record.maxChars < 100 || record.maxChars > 8000) return false;
  }
  if (record.action === "navigate") return typeof record.url === "string";
  if (record.action === "click" || record.action === "hover") {
    return isNonEmptyString(record.ref, 32) || isNonEmptyString(record.selector, 400) || (isCoord(record.x, 4096) && isCoord(record.y, 4096));
  }
  if (record.action === "fill") {
    return (isNonEmptyString(record.ref, 32) || isNonEmptyString(record.selector, 400)) && typeof record.value === "string";
  }
  if (record.action === "press_key") return isNonEmptyString(record.key, 32);
  return true;
}

/** 识别登录墙、MFA/2FA 与人机验证码（绝不自动绕过验证码，而是暂停等待人工接管）。 */
export function detectHumanChallenge(snapshot: BrowserPageSnapshot): { kind: BrowserChallengeKind; reason: string } | null {
  const combined = `${snapshot.url}\n${snapshot.title}\n${snapshot.bodyText.slice(0, 3000)}`;
  if (
    snapshot.hasCaptchaMarker ||
    /\b(?:recaptcha|hcaptcha|turnstile|cf-challenge|verify you are human|i am not a robot)\b|(?:人机验证|滑块验证|请完成安全验证|点选验证码)/i.test(combined)
  ) {
    return { kind: "captcha", reason: "检测到人机验证 / 验证码，已暂停等待你在可见窗口手动完成验证" };
  }
  if (
    /\b(?:two-factor|2fa|mfa|authenticator code|one-time password|verification code)\b|(?:双因素|二次验证|短信验证码|动态口令|扫码登录)/i.test(combined)
  ) {
    return { kind: "mfa", reason: "检测到多因素认证或扫码验证，已暂停等待你手动确认" };
  }
  const isAuthPath = /\/(?:login|signin|sign-in|auth|sso|oauth)(?:[/?#]|$)/i.test(snapshot.url);
  if (snapshot.hasPasswordInput && (isAuthPath || /(?:登录|sign in|log in|password|密码)/i.test(`${snapshot.title}\n${snapshot.bodyText.slice(0, 800)}`))) {
    return { kind: "login", reason: "检测到账号密码登录界面，已暂停等待你亲自登录后继续" };
  }
  return null;
}

function resolvePlaywrightLauncher(): BrowserLauncherLike | null {
  try {
    const req = createRequire(import.meta.url);
    const pkgName = "playwright-core";
    const resolved = req.resolve(pkgName);
    const mod = req(resolved) as { chromium?: BrowserLauncherLike };
    return mod.chromium ?? null;
  } catch {
    return null;
  }
}

function normalizeElementRef(raw?: string): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().replace(/^@+/, "");
  return cleaned || undefined;
}

interface ManagedSession {
  turnId: string;
  threadId?: string;
  context: BrowserContextLike;
  page: BrowserPageLike;
  pages: Array<{ id: string; page: BrowserPageLike; title: string }>;
  activeTabId: string;
  screencastActive?: boolean;
  engineLabel?: string;
  lastFrameUrl?: string;
  viewportWidth: number;
  viewportHeight: number;
  deviceScaleFactor?: number;
  mobile?: boolean;
  canGoBack?: boolean;
  canGoForward?: boolean;
  loading?: boolean;
  userTakeover?: boolean;
  elements: BrowserInteractiveElement[];
  isInteractivePreview?: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
  metaTimer?: ReturnType<typeof setTimeout>;
}

interface PendingHitlWait {
  pauseId: string;
  turnId: string;
  session: ManagedSession;
  resolve: (outcome: "resume" | "cancel") => void;
  timer: ReturnType<typeof setTimeout>;
  visibleBrowser?: BrowserLike;
  visibleContext?: BrowserContextLike;
}

export class ControlledBrowserManager {
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly pendingHitl = new Map<string, PendingHitlWait>();
  private readonly lastUrlsByKey = new Map<string, string>();
  private sharedBrowserPromise?: Promise<BrowserLike>;
  private readonly onSessionUpdate: (turnId: string, session: BrowserSessionState) => void;
  private readonly customLauncher?: () => BrowserLauncherLike | null;
  private readonly hitlTimeoutMs: number;
  private config: BrowserConfig = { profileMode: "ephemeral", spaceId: "default" };
  private closed = false;

  constructor(options: {
    onSessionUpdate: (turnId: string, session: BrowserSessionState) => void;
    launcher?: () => BrowserLauncherLike | null;
    hitlTimeoutMs?: number;
    initialConfig?: BrowserConfig;
  }) {
    this.onSessionUpdate = options.onSessionUpdate;
    this.customLauncher = options.launcher;
    this.hitlTimeoutMs = options.hitlTimeoutMs ?? 180_000;
    if (options.initialConfig) this.config = normalizeBrowserConfig(options.initialConfig);
  }

  getConfig(): BrowserConfig {
    return { ...this.config };
  }

  async setConfig(rawConfig: unknown): Promise<void> {
    const next = normalizeBrowserConfig(rawConfig);
    const changed = next.profileMode !== this.config.profileMode
      || next.spaceId !== this.config.spaceId
      || next.cdpUrl !== this.config.cdpUrl;
    this.config = next;
    if (changed && this.sessions.size === 0 && this.sharedBrowserPromise) {
      const old = this.sharedBrowserPromise;
      this.sharedBrowserPromise = undefined;
      const browser = await old.catch(() => null);
      if (browser) await browser.close().catch(() => {});
    }
  }

  private createActiveLauncher(): BrowserLauncherLike | null {
    if (this.customLauncher) return this.customLauncher();
    if (this.config.profileMode === "ephemeral") {
      const pw = resolvePlaywrightLauncher();
      if (pw) {
        return {
          launch: async (opts) => {
            try {
              return await pw.launch(opts);
            } catch {
              const fallback = createSystemCdpLauncher(() => this.config);
              if (!fallback) throw new Error("BROWSER_UNAVAILABLE：当前执行机未检测到可用的 Chromium / playwright-core 运行时");
              return fallback.launch(opts);
            }
          },
        };
      }
    }
    return createSystemCdpLauncher(() => this.config);
  }

  private async ensureBrowser(): Promise<BrowserLike> {
    if (this.closed) throw new Error("受控浏览器运行时已关闭");
    if (!this.sharedBrowserPromise) {
      const launcher = this.createActiveLauncher();
      if (!launcher) {
        throw new Error("BROWSER_UNAVAILABLE：当前执行机未检测到可用的 Chromium / Edge / Chrome 或 playwright-core 运行时");
      }
      const pending = launcher.launch({ headless: true }).catch((err) => {
        if (this.sharedBrowserPromise === pending) this.sharedBrowserPromise = undefined;
        throw err;
      });
      this.sharedBrowserPromise = pending;
    }
    return this.sharedBrowserPromise;
  }

  private async ensureSession(turnId: string, threadId?: string): Promise<ManagedSession> {
    const existing = this.sessions.get(turnId);
    if (existing) {
      if (threadId && !existing.threadId) existing.threadId = threadId;
      return existing;
    }
    let browser = await this.ensureBrowser();
    let context: BrowserContextLike;
    try {
      context = await browser.newContext({ viewport: DEFAULT_VIEWPORT, acceptDownloads: false });
    } catch {
      this.sharedBrowserPromise = undefined;
      browser = await this.ensureBrowser();
      context = await browser.newContext({ viewport: DEFAULT_VIEWPORT, acceptDownloads: false });
    }
    const page = await context.newPage();
    const firstTabId = page.tabId || `tab-1`;
    const session: ManagedSession = {
      turnId,
      ...(threadId ? { threadId } : {}),
      context,
      page,
      pages: [{ id: firstTabId, page, title: "新标签页" }],
      activeTabId: firstTabId,
      ...(browser.engineLabel ? { engineLabel: browser.engineLabel } : {}),
      viewportWidth: DEFAULT_VIEWPORT.width,
      viewportHeight: DEFAULT_VIEWPORT.height,
      elements: [],
    };
    this.sessions.set(turnId, session);
    void this.attachScreencastIfEnabled(session);
    return session;
  }

  private async attachScreencastIfEnabled(session: ManagedSession): Promise<void> {
    if (this.config.screencast === false || typeof session.page.startScreencast !== "function") return;
    session.screencastActive = true;
    await session.page.startScreencast((dataUrl) => {
      if (!this.sessions.has(session.turnId) || session.page.tabId && session.page.tabId !== session.activeTabId) return;
      session.lastFrameUrl = dataUrl;
      const isPaused = [...this.pendingHitl.values()].some((p) => p.turnId === session.turnId);
      this.emitState(session.turnId, isPaused ? "waiting_human" : "running", {
        url: session.page.url(),
        frameDataUrl: dataUrl,
        lastAction: "screencast_frame",
      }, session);
    }, { maxWidth: session.viewportWidth, maxHeight: session.viewportHeight }).catch(() => { session.screencastActive = false; });
  }

  private serializeTabs(session?: ManagedSession) {
    if (!session || session.pages.length === 0) return undefined;
    return session.pages.map((entry) => ({
      id: entry.id,
      title: entry.title || entry.page.url() || "标签页",
      url: entry.page.url() || "about:blank",
      active: entry.id === session.activeTabId,
    }));
  }

  private async readSnapshot(page: BrowserPageLike): Promise<BrowserPageSnapshot> {
    const title = await page.title().catch(() => "");
    const evaluated = await page.evaluate(() => {
      type DomElement = {
        tagName: string;
        innerText?: string;
        textContent?: string | null;
        placeholder?: string;
        type?: string;
        getAttribute(name: string): string | null;
        setAttribute(name: string, val: string): void;
        getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number };
      };
      const g = globalThis as unknown as {
        document?: {
          body?: { innerText?: string };
          querySelector?(s: string): unknown;
          querySelectorAll?(s: string): ArrayLike<DomElement>;
        };
        window?: {
          innerHeight?: number;
          getComputedStyle?(el: DomElement): { display?: string; visibility?: string; opacity?: string };
        };
      };
      const doc = g.document;
      const win = g.window;
      const bodyText = doc?.body?.innerText ? String(doc.body.innerText) : "";
      const hasPasswordInput = Boolean(doc?.querySelector?.('input[type="password"]'));
      const hasCaptchaMarker = Boolean(
        doc?.querySelector?.('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], .g-recaptcha, .cf-turnstile'),
      );

      const candidates = doc?.querySelectorAll?.(
        'a[href], button, input:not([type="hidden"]), textarea, select, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [contenteditable="true"]',
      );
      const elements: BrowserInteractiveElement[] = [];
      if (candidates && win) {
        for (let i = 0; i < candidates.length && elements.length < 55; i += 1) {
          const el = candidates[i];
          if (!el || typeof el.getBoundingClientRect !== "function") continue;
          const style = win.getComputedStyle?.(el);
          if (style && (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0)) continue;
          const rect = el.getBoundingClientRect();
          if (rect.width < 4 || rect.height < 4) continue;
          if (rect.bottom < -120 || rect.top > (win.innerHeight || 800) + 600) continue;

          const ref = `@e${elements.length + 1}`;
          try { el.setAttribute("data-aster-ref", ref.slice(1)); } catch { /* ignore */ }
          const tag = el.tagName.toLowerCase();
          const role = el.getAttribute("role") || (tag === "a" ? "link" : tag === "input" ? "input" : tag === "textarea" ? "textarea" : tag === "select" ? "select" : "button");
          const rawLabel = el.getAttribute("aria-label")
            || el.getAttribute("title")
            || el.placeholder
            || el.innerText
            || el.textContent
            || el.getAttribute("name")
            || "";
          const label = String(rawLabel).replace(/\s+/g, " ").trim().slice(0, 64) || role;
          const inputType = tag === "input" ? (el.type || "text") : undefined;
          elements.push({
            ref,
            role,
            label,
            tag,
            x: Math.round(rect.left + rect.width / 2),
            y: Math.round(rect.top + rect.height / 2),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            ...(inputType ? { inputType } : {}),
          });
        }
      }
      return { bodyText: bodyText.slice(0, 6000), hasPasswordInput, hasCaptchaMarker, elements };
    }).catch(() => ({
      bodyText: "",
      hasPasswordInput: false,
      hasCaptchaMarker: false,
      elements: [] as BrowserInteractiveElement[],
    })) as {
      bodyText: string;
      hasPasswordInput: boolean;
      hasCaptchaMarker: boolean;
      elements?: BrowserInteractiveElement[];
    };
    return {
      url: page.url(),
      title,
      bodyText: evaluated.bodyText,
      hasPasswordInput: evaluated.hasPasswordInput,
      hasCaptchaMarker: evaluated.hasCaptchaMarker,
      elements: Array.isArray(evaluated.elements) ? evaluated.elements : [],
    };
  }

  private async captureFrame(session: ManagedSession): Promise<string | undefined> {
    try {
      const buf = await session.page.screenshot({ type: "jpeg", quality: 62, fullPage: false });
      const dataUrl = `data:image/jpeg;base64,${buf.toString("base64")}`;
      session.lastFrameUrl = dataUrl;
      return dataUrl;
    } catch {
      return session.lastFrameUrl;
    }
  }

  private emitState(
    turnId: string,
    status: BrowserSessionState["status"],
    extra: Partial<BrowserSessionState> = {},
    session?: ManagedSession,
  ): void {
    const url = extra.url ?? session?.page.url();
    if (url && url !== "about:blank") {
      this.lastUrlsByKey.set(turnId, url);
      if (session?.threadId) this.lastUrlsByKey.set(session.threadId, url);
    }
    const tabs = this.serializeTabs(session);
    if (session && typeof extra.title === "string" && extra.title) {
      const activeEntry = session.pages.find((p) => p.id === session.activeTabId);
      if (activeEntry) activeEntry.title = extra.title.slice(0, 60);
    }
    this.onSessionUpdate(turnId, {
      turnId,
      ...(session?.threadId ? { threadId: session.threadId } : {}),
      status,
      viewportWidth: session?.viewportWidth ?? DEFAULT_VIEWPORT.width,
      viewportHeight: session?.viewportHeight ?? DEFAULT_VIEWPORT.height,
      profileMode: this.config.profileMode,
      ...(this.config.profileMode === "space" ? { spaceId: this.config.spaceId || "default" } : {}),
      ...(session?.engineLabel ? { engineLabel: session.engineLabel } : {}),
      ...(session?.screencastActive ? { screencastActive: true } : {}),
      ...(session?.canGoBack !== undefined ? { canGoBack: session.canGoBack } : {}),
      ...(session?.canGoForward !== undefined ? { canGoForward: session.canGoForward } : {}),
      ...(session?.loading !== undefined ? { loading: session.loading } : {}),
      ...(session?.userTakeover !== undefined ? { userTakeover: session.userTakeover } : {}),
      ...(tabs ? { tabs } : {}),
      ...(session?.elements ? { interactiveElements: session.elements.slice(0, 30) } : {}),
      updatedAt: Date.now(),
      ...extra,
    });
  }

  private async syncNavMeta(session: ManagedSession): Promise<void> {
    if (typeof session.page.getNavigationState === "function") {
      const nav = await session.page.getNavigationState().catch(() => undefined);
      if (nav) {
        session.canGoBack = nav.canGoBack;
        session.canGoForward = nav.canGoForward;
      }
    }
  }

  private scheduleMetadataSync(session: ManagedSession): void {
    if (session.metaTimer) clearTimeout(session.metaTimer);
    session.metaTimer = setTimeout(() => {
      session.metaTimer = undefined;
      if (!this.sessions.has(session.turnId)) return;
      void (async () => {
        const title = await session.page.title().catch(() => "");
        await this.syncNavMeta(session);
        const isPaused = [...this.pendingHitl.values()].some((p) => p.turnId === session.turnId);
        this.emitState(session.turnId, isPaused ? "waiting_human" : "running", {
          url: session.page.url(),
          ...(title ? { title } : {}),
          ...(session.lastFrameUrl ? { frameDataUrl: session.lastFrameUrl } : {}),
          lastAction: "remote_meta_sync",
        }, session);
      })();
    }, 220);
    session.metaTimer.unref?.();
  }

  private async dispatchClickAt(page: BrowserPageLike, x: number, y: number, opts?: { button?: "left" | "right"; doubleClick?: boolean }): Promise<void> {
    if (typeof page.clickAt === "function") {
      await page.clickAt(x, y, opts);
      return;
    }
    if (page.mouse) {
      await page.mouse.click(x, y, { button: opts?.button, clickCount: opts?.doubleClick ? 2 : 1 });
      return;
    }
    await page.evaluate((coords: { px: number; py: number }) => {
      const g = globalThis as unknown as { document?: { elementFromPoint?(x: number, y: number): { click?(): void } | null } };
      g.document?.elementFromPoint?.(coords.px, coords.py)?.click?.();
    }, { px: x, py: y } as never);
  }

  private async dispatchPointer(
    page: BrowserPageLike,
    action: "move" | "down" | "up",
    x: number,
    y: number,
    opts?: { button?: "left" | "middle" | "right" | "none"; clickCount?: number; modifiers?: number },
  ): Promise<void> {
    if (typeof page.pointerEvent === "function") {
      await page.pointerEvent(action, x, y, opts);
      return;
    }
    if (page.mouse) {
      await page.mouse.move(x, y);
      const btn = opts?.button === "right" ? "right" : opts?.button === "middle" ? "middle" : "left";
      if (action === "down") await page.mouse.down?.({ button: btn, clickCount: opts?.clickCount ?? 1 });
      else if (action === "up") await page.mouse.up?.({ button: btn, clickCount: opts?.clickCount ?? 1 });
      return;
    }
    if (action === "up") await this.dispatchClickAt(page, x, y, { button: opts?.button === "right" ? "right" : "left" });
  }

  private async dispatchScroll(
    page: BrowserPageLike,
    deltaX: number,
    deltaY: number,
    opts?: { x?: number; y?: number; modifiers?: number },
  ): Promise<void> {
    if (typeof page.scrollBy === "function") {
      await page.scrollBy(deltaX, deltaY, opts);
      return;
    }
    if (page.mouse) {
      await page.mouse.wheel(deltaX, deltaY);
      return;
    }
    await page.evaluate((delta: { dx: number; dy: number }) => {
      const g = globalThis as unknown as { window?: { scrollBy?(x: number, y: number): void } };
      g.window?.scrollBy?.(delta.dx, delta.dy);
    }, { dx: deltaX, dy: deltaY } as never);
  }

  private async dispatchKeyEvent(
    page: BrowserPageLike,
    action: "down" | "up",
    opts: { key: string; code?: string; keyCode?: number; text?: string; modifiers?: number },
  ): Promise<void> {
    if (typeof page.keyEvent === "function") {
      await page.keyEvent(action, opts);
      return;
    }
    if (action === "down") await this.dispatchKey(page, opts.key);
  }

  private async dispatchKey(page: BrowserPageLike, key: string): Promise<void> {
    if (typeof page.pressKey === "function") {
      await page.pressKey(key);
      return;
    }
    if (page.keyboard) {
      await page.keyboard.press(key);
      return;
    }
    await page.evaluate((k: string) => {
      const g = globalThis as unknown as {
        document?: { activeElement?: { dispatchEvent?(ev: unknown): void }; body?: { dispatchEvent?(ev: unknown): void } };
        KeyboardEvent?: new (type: string, init: Record<string, unknown>) => unknown;
      };
      const target = g.document?.activeElement || g.document?.body;
      if (target && g.KeyboardEvent) {
        target.dispatchEvent?.(new g.KeyboardEvent("keydown", { key: k, bubbles: true }));
        target.dispatchEvent?.(new g.KeyboardEvent("keyup", { key: k, bubbles: true }));
      }
    }, key as never);
  }

  private async dispatchTypeText(page: BrowserPageLike, text: string): Promise<void> {
    if (typeof page.typeText === "function") {
      await page.typeText(text);
      return;
    }
    if (page.keyboard) {
      await page.keyboard.insertText(text);
      return;
    }
    await page.evaluate((val: string) => {
      const g = globalThis as unknown as {
        document?: { activeElement?: { value?: string; textContent?: string | null; isContentEditable?: boolean; dispatchEvent?(ev: unknown): void } | null };
        Event?: new (type: string, init: Record<string, unknown>) => unknown;
      };
      const el = g.document?.activeElement;
      if (!el) return;
      if ("value" in el && typeof el.value === "string") {
        el.value = `${el.value}${val}`;
      } else if (el.isContentEditable) {
        el.textContent = `${el.textContent ?? ""}${val}`;
      }
      if (g.Event) el.dispatchEvent?.(new g.Event("input", { bubbles: true }));
    }, text as never);
  }

  private resolveTargetSelector(session: ManagedSession, args: { ref?: string; selector?: string }): {
    selector?: string;
    element?: BrowserInteractiveElement;
  } {
    const cleanRef = normalizeElementRef(args.ref);
    if (cleanRef) {
      const matched = session.elements.find((item) => item.ref === `@${cleanRef}` || item.ref === cleanRef);
      return {
        selector: `[data-aster-ref="${cleanRef}"]`,
        ...(matched ? { element: matched } : {}),
      };
    }
    return { ...(args.selector ? { selector: args.selector } : {}) };
  }

  private async performPageAction(
    session: ManagedSession,
    args: BrowserControlArgs,
  ): Promise<{ ok: true; extraExtract?: string } | { ok: false; code: string; error: string }> {
    if (args.action === "navigate") {
      const checked = validateBrowserUrl(args.url);
      if (!checked.ok) return checked;
      await session.page.goto(checked.url, { waitUntil: "domcontentloaded", timeout: 20_000 });
      return { ok: true };
    }
    if (args.action === "click") {
      if (typeof args.x === "number" && typeof args.y === "number") {
        await this.dispatchClickAt(session.page, args.x, args.y);
        return { ok: true };
      }
      const target = this.resolveTargetSelector(session, args);
      if (target.selector) {
        try {
          await session.page.locator(target.selector).first().click({ timeout: 6_000 });
          return { ok: true };
        } catch (err) {
          if (target.element) {
            await this.dispatchClickAt(session.page, target.element.x, target.element.y);
            return { ok: true };
          }
          throw err;
        }
      }
      return { ok: false, code: "INVALID_ARGS", error: "点击需要提供 ref、selector 或 x/y 坐标" };
    }
    if (args.action === "hover") {
      if (typeof args.x === "number" && typeof args.y === "number") {
        if (typeof session.page.hoverAt === "function") await session.page.hoverAt(args.x, args.y);
        else await session.page.mouse?.move(args.x, args.y);
        return { ok: true };
      }
      const target = this.resolveTargetSelector(session, args);
      if (target.element) {
        if (typeof session.page.hoverAt === "function") await session.page.hoverAt(target.element.x, target.element.y);
        else await session.page.mouse?.move(target.element.x, target.element.y);
        return { ok: true };
      }
      return { ok: true };
    }
    if (args.action === "fill") {
      const target = this.resolveTargetSelector(session, args);
      if (!target.selector) return { ok: false, code: "INVALID_ARGS", error: "fill 需要 ref 或 selector" };
      await session.page.locator(target.selector).first().fill(args.value ?? "", { timeout: 8_000 });
      return { ok: true };
    }
    if (args.action === "scroll") {
      await this.dispatchScroll(session.page, 0, args.deltaY ?? 480);
      return { ok: true };
    }
    if (args.action === "press_key") {
      await this.dispatchKey(session.page, args.key!);
      return { ok: true };
    }
    if (args.action === "wait_for") {
      if (args.selector) {
        await session.page.locator(args.selector).first().innerText({ timeout: args.ms ?? 6_000 }).catch(() => "");
      } else {
        await new Promise((r) => setTimeout(r, args.ms ?? 1_200));
      }
      return { ok: true };
    }
    if (args.action === "back") {
      if (typeof session.page.goBack === "function") await session.page.goBack();
      else await session.page.evaluate(() => (globalThis as unknown as { history?: { back?(): void } }).history?.back?.());
      return { ok: true };
    }
    if (args.action === "extract" && args.selector) {
      const text = await session.page.locator(args.selector).first().innerText({ timeout: 6_000 }).catch(() => "");
      return { ok: true, extraExtract: text };
    }
    return { ok: true };
  }

  private async waitForHumanTakeover(
    session: ManagedSession,
    snapshot: BrowserPageSnapshot,
    frameDataUrl: string | undefined,
    challenge: { kind: BrowserChallengeKind; reason: string },
    lastAction: string,
  ): Promise<"resume" | "cancel"> {
    const pauseId = `hitl-${randomUUID()}`;
    session.elements = snapshot.elements ?? [];
    this.emitState(session.turnId, "waiting_human", {
      pauseId,
      url: snapshot.url,
      title: snapshot.title,
      frameDataUrl,
      challengeKind: challenge.kind,
      challengeReason: challenge.reason,
      lastAction,
    }, session);
    return new Promise<"resume" | "cancel">((resolve) => {
      const timer = setTimeout(() => {
        const entry = this.pendingHitl.get(pauseId);
        if (!entry) return;
        this.pendingHitl.delete(pauseId);
        void this.closeVisibleWindow(entry);
        resolve("cancel");
      }, this.hitlTimeoutMs);
      timer.unref?.();
      this.pendingHitl.set(pauseId, { pauseId, turnId: session.turnId, session, resolve, timer });
    });
  }

  private async closeVisibleWindow(entry: PendingHitlWait): Promise<void> {
    const ctx = entry.visibleContext;
    const browser = entry.visibleBrowser;
    entry.visibleContext = undefined;
    entry.visibleBrowser = undefined;
    if (ctx) await ctx.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }

  private async syncStorageFromVisibleWindow(entry: PendingHitlWait): Promise<void> {
    if (!entry.visibleContext) return;
    try {
      const state = await entry.visibleContext.storageState() as { cookies?: unknown[] } | undefined;
      if (state && Array.isArray(state.cookies) && entry.session.context.addCookies) {
        await entry.session.context.addCookies(state.cookies);
      }
    } catch {
      // ignore storage merge failures when window closed early
    }
    await this.closeVisibleWindow(entry);
  }

  private async launchVisibleWindowForUrl(
    targetUrl: string,
    seedContext?: BrowserContextLike,
    entry?: PendingHitlWait,
  ): Promise<boolean> {
    const launcher = this.customLauncher ? this.customLauncher() : (resolvePlaywrightLauncher() ?? createSystemCdpLauncher(() => this.config));
    if (!launcher) return false;
    try {
      const state = seedContext ? await seedContext.storageState().catch(() => undefined) : undefined;
      const visibleBrowser = await launcher.launch({ headless: false });
      const visibleContext = await visibleBrowser.newContext({
        viewport: { width: 1280, height: 820 },
        ...(state ? { storageState: state } : {}),
      });
      const visiblePage = await visibleContext.newPage();
      if (entry) {
        entry.visibleBrowser = visibleBrowser;
        entry.visibleContext = visibleContext;
      }
      if (targetUrl && targetUrl !== "about:blank") {
        await visiblePage.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => {});
      }
      return true;
    } catch {
      if (entry) await this.closeVisibleWindow(entry);
      return false;
    }
  }

  async handleHitlAction(message: {
    pauseId: string;
    turnId: string;
    action: "resume" | "cancel" | "open_visible";
  }): Promise<boolean> {
    const entry = this.pendingHitl.get(message.pauseId);
    if (!entry) {
      if (message.action === "open_visible") {
        const session = this.sessions.get(message.turnId);
        const url = session?.page.url() || this.lastUrlsByKey.get(message.turnId);
        if (this.config.profileMode === "cdp" && typeof session?.page.bringToFront === "function") {
          await session.page.bringToFront();
          return true;
        }
        if (url) return this.launchVisibleWindowForUrl(url, session?.context);
      }
      return false;
    }
    if (entry.turnId !== message.turnId) return false;

    if (message.action === "open_visible") {
      if (entry.visibleContext) return true;
      if (this.config.profileMode === "cdp" && typeof entry.session.page.bringToFront === "function") {
        await entry.session.page.bringToFront();
        return true;
      }
      await this.launchVisibleWindowForUrl(entry.session.page.url(), entry.session.context, entry);
      return true;
    }

    this.pendingHitl.delete(message.pauseId);
    clearTimeout(entry.timer);
    if (message.action === "resume") {
      await this.syncStorageFromVisibleWindow(entry);
      entry.resolve("resume");
      return true;
    }
    await this.closeVisibleWindow(entry);
    entry.resolve("cancel");
    return true;
  }

  private findSessionForRemote(turnId?: string, threadId?: string): ManagedSession | undefined {
    if (turnId) {
      const direct = this.sessions.get(turnId);
      if (direct) return direct;
    }
    if (threadId) {
      for (const s of this.sessions.values()) {
        if (s.threadId === threadId) return s;
      }
    }
    return undefined;
  }

  /** 支持用户直接在预览面板点击、拖拽、滚轮、直接键盘/IME输入、自适应分辨率与标签页导航。 */
  async handleRemoteInput(params: {
    turnId?: string;
    threadId?: string;
    input: BrowserRemoteInputAction;
  }): Promise<{ ok: boolean; error?: string }> {
    const { threadId, input } = params;
    const turnId = (params.turnId && params.turnId.trim()) || (threadId && threadId.trim()) || "remote-browser";
    let session = this.findSessionForRemote(turnId, threadId);

    if (input.kind === "close") {
      this.lastUrlsByKey.delete(turnId);
      if (threadId) this.lastUrlsByKey.delete(threadId);
      if (session) await this.disposeSession(session.turnId, "cancelled");
      this.onSessionUpdate(turnId, {
        turnId,
        ...(threadId ? { threadId } : {}),
        status: "cancelled",
        tabs: [],
        viewportWidth: DEFAULT_VIEWPORT.width,
        viewportHeight: DEFAULT_VIEWPORT.height,
        userTakeover: false,
        lastAction: "remote_close",
        updatedAt: Date.now(),
      });
      return { ok: true };
    }

    try {
      if (!session) {
        if (input.kind === "resize" || input.kind === "takeover" || (input.kind === "pointer" && input.action === "move")) {
          return { ok: true };
        }
        if (input.kind === "new_tab") {
          let initialUrl: string | undefined;
          if (input.url && input.url.trim()) {
            const resolved = resolveBrowserAddressInput(input.url) ?? input.url;
            const checked = validateBrowserUrl(resolved);
            if (!checked.ok) return { ok: false, error: checked.error };
            initialUrl = checked.url;
          }
          session = await this.ensureSession(turnId, threadId);
          session.isInteractivePreview = true;
          session.userTakeover = true;
          if (session.idleTimer) clearTimeout(session.idleTimer);
          session.idleTimer = setTimeout(() => {
            void this.disposeSession(session!.turnId, "completed");
          }, 10 * 60_000);
          session.idleTimer.unref?.();
          if (initialUrl) {
            await session.page.goto(initialUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
          } else {
            await session.page.setContent?.(BROWSER_START_PAGE_HTML).catch(() => {});
          }
          const snapshot = await this.readSnapshot(session.page);
          session.elements = snapshot.elements ?? [];
          await this.syncNavMeta(session);
          const frameDataUrl = await this.captureFrame(session);
          this.emitState(session.turnId, "running", {
            url: snapshot.url,
            title: snapshot.title || "新标签页",
            frameDataUrl,
            lastAction: "remote_new_tab",
          }, session);
          return { ok: true };
        }
        const resumeUrl = input.kind === "navigate"
          ? (resolveBrowserAddressInput(input.url) ?? input.url)
          : (this.lastUrlsByKey.get(turnId) ?? (threadId ? this.lastUrlsByKey.get(threadId) : undefined));
        if (!resumeUrl) {
          return { ok: false, error: "当前浏览器会话尚未打开页面" };
        }
        const checked = validateBrowserUrl(resumeUrl);
        if (!checked.ok) return { ok: false, error: checked.error };

        if (input.kind === "open_visible") {
          const opened = await this.launchVisibleWindowForUrl(checked.url);
          return opened ? { ok: true } : { ok: false, error: "未检测到可启动的本地桌面浏览器" };
        }
        session = await this.ensureSession(turnId, threadId);
        session.isInteractivePreview = true;
        session.userTakeover = true;
        await session.page.goto(checked.url, { waitUntil: "domcontentloaded", timeout: 20_000 });
      }

      if (session.idleTimer) clearTimeout(session.idleTimer);
      if (session.isInteractivePreview) {
        session.idleTimer = setTimeout(() => {
          void this.disposeSession(session!.turnId, "completed");
        }, 10 * 60_000);
        session.idleTimer.unref?.();
      }

      let needsFullRefresh = !session.screencastActive;
      let scheduleMetaOnly = false;

      if (input.kind === "open_visible") {
        if (this.config.profileMode === "cdp" && typeof session.page.bringToFront === "function") {
          await session.page.bringToFront();
          return { ok: true };
        }
        const activePause = [...this.pendingHitl.values()].find((p) => p.turnId === session!.turnId);
        const opened = await this.launchVisibleWindowForUrl(session.page.url(), session.context, activePause);
        return opened ? { ok: true } : { ok: false, error: "无法打开可见浏览器窗口" };
      }
      if (input.kind === "takeover") {
        session.userTakeover = input.active;
        const isPaused = [...this.pendingHitl.values()].some((p) => p.turnId === session!.turnId);
        if (!isPaused) {
          this.emitState(session.turnId, "running", {
            url: session.page.url(),
            ...(session.lastFrameUrl ? { frameDataUrl: session.lastFrameUrl } : {}),
            lastAction: "remote_takeover",
          }, session);
        }
        return { ok: true };
      }
      if (input.kind === "resize") {
        const w = Math.max(200, Math.min(3840, Math.round(input.width)));
        const h = Math.max(200, Math.min(3840, Math.round(input.height)));
        const dpr = typeof input.deviceScaleFactor === "number" && Number.isFinite(input.deviceScaleFactor)
          ? Math.max(0.25, Math.min(5, input.deviceScaleFactor))
          : (session.deviceScaleFactor ?? 1);
        const mobile = typeof input.mobile === "boolean" ? input.mobile : (session.mobile ?? false);
        if (w !== session.viewportWidth || h !== session.viewportHeight || dpr !== (session.deviceScaleFactor ?? 1) || mobile !== (session.mobile ?? false)) {
          session.viewportWidth = w;
          session.viewportHeight = h;
          session.deviceScaleFactor = dpr;
          session.mobile = mobile;
          await session.page.setViewport?.(w, h, { deviceScaleFactor: dpr, mobile });
          const frameDataUrl = session.screencastActive
            ? session.lastFrameUrl
            : await this.captureFrame(session);
          const isPaused = [...this.pendingHitl.values()].some((p) => p.turnId === session!.turnId);
          if (!isPaused) {
            this.emitState(session.turnId, "running", {
              url: session.page.url(),
              ...(frameDataUrl ? { frameDataUrl } : {}),
              lastAction: "remote_resize",
            }, session);
          }
        }
        return { ok: true };
      }
      if (input.kind === "pointer") {
        if (input.action === "down") session.userTakeover = true;
        await this.dispatchPointer(session.page, input.action, input.x, input.y, {
          ...(input.button !== undefined ? { button: input.button } : {}),
          ...(input.clickCount !== undefined ? { clickCount: input.clickCount } : {}),
          ...(input.modifiers !== undefined ? { modifiers: input.modifiers } : {}),
        });
        if (input.action === "move") return { ok: true };
        if (input.action === "up") scheduleMetaOnly = true;
        else if (session.screencastActive) return { ok: true };
      } else if (input.kind === "click") {
        session.userTakeover = true;
        await this.dispatchClickAt(session.page, input.x, input.y, {
          button: input.button,
          doubleClick: input.doubleClick,
        });
        scheduleMetaOnly = true;
      } else if (input.kind === "scroll") {
        await this.dispatchScroll(session.page, input.deltaX ?? 0, input.deltaY, {
          ...(input.x !== undefined ? { x: input.x } : {}),
          ...(input.y !== undefined ? { y: input.y } : {}),
          ...(input.modifiers !== undefined ? { modifiers: input.modifiers } : {}),
        });
        if (session.screencastActive) return { ok: true };
      } else if (input.kind === "type") {
        session.userTakeover = true;
        await this.dispatchTypeText(session.page, input.text);
        if (input.submit) {
          await this.dispatchKey(session.page, "Enter");
          scheduleMetaOnly = true;
        } else if (session.screencastActive) {
          return { ok: true };
        }
      } else if (input.kind === "key") {
        session.userTakeover = true;
        await this.dispatchKey(session.page, input.key);
        if (input.key === "Enter") scheduleMetaOnly = true;
        else if (session.screencastActive) return { ok: true };
      } else if (input.kind === "key_event") {
        session.userTakeover = true;
        await this.dispatchKeyEvent(session.page, input.action, {
          key: input.key,
          ...(input.code ? { code: input.code } : {}),
          ...(input.keyCode !== undefined ? { keyCode: input.keyCode } : {}),
          ...(input.text !== undefined ? { text: input.text } : {}),
          ...(input.modifiers !== undefined ? { modifiers: input.modifiers } : {}),
        });
        if (input.action === "down" && input.key === "Enter") scheduleMetaOnly = true;
        else if (session.screencastActive) return { ok: true };
      } else if (input.kind === "navigate") {
        const resolved = resolveBrowserAddressInput(input.url) ?? input.url;
        const checked = validateBrowserUrl(resolved);
        if (!checked.ok) return { ok: false, error: checked.error };
        await session.page.goto(checked.url, { waitUntil: "domcontentloaded", timeout: 20_000 });
        needsFullRefresh = true;
      } else if (input.kind === "back") {
        if (typeof session.page.goBack === "function") await session.page.goBack();
        else await session.page.evaluate(() => (globalThis as unknown as { history?: { back?(): void } }).history?.back?.());
        needsFullRefresh = true;
      } else if (input.kind === "forward") {
        if (typeof session.page.goForward === "function") await session.page.goForward();
        else await session.page.evaluate(() => (globalThis as unknown as { history?: { forward?(): void } }).history?.forward?.());
        needsFullRefresh = true;
      } else if (input.kind === "reload") {
        if (typeof session.page.reload === "function") await session.page.reload();
        else await session.page.evaluate(() => (globalThis as unknown as { location?: { reload?(): void } }).location?.reload?.());
        needsFullRefresh = true;
      } else if (input.kind === "refresh_frame") {
        needsFullRefresh = true;
      } else if (input.kind === "new_tab") {
        await session.page.stopScreencast?.().catch(() => {});
        const nextPage = await session.context.newPage();
        await nextPage.setViewport?.(session.viewportWidth, session.viewportHeight, {
          ...(session.deviceScaleFactor !== undefined ? { deviceScaleFactor: session.deviceScaleFactor } : {}),
          ...(session.mobile !== undefined ? { mobile: session.mobile } : {}),
        });
        const tabId = nextPage.tabId || `tab-${session.pages.length + 1}-${Date.now().toString(36)}`;
        session.pages.push({ id: tabId, page: nextPage, title: "新标签页" });
        session.page = nextPage;
        session.activeTabId = tabId;
        if (input.url && input.url.trim()) {
          const resolved = resolveBrowserAddressInput(input.url) ?? input.url;
          const checked = validateBrowserUrl(resolved);
          if (checked.ok) await nextPage.goto(checked.url, { waitUntil: "domcontentloaded", timeout: 20_000 });
        } else {
          await nextPage.setContent?.(BROWSER_START_PAGE_HTML).catch(() => {});
        }
        void this.attachScreencastIfEnabled(session);
        needsFullRefresh = true;
      } else if (input.kind === "switch_tab") {
        const target = session.pages.find((p) => p.id === input.tabId);
        if (target && target.id !== session.activeTabId) {
          await session.page.stopScreencast?.().catch(() => {});
          session.page = target.page;
          session.activeTabId = target.id;
          await target.page.setViewport?.(session.viewportWidth, session.viewportHeight, {
            ...(session.deviceScaleFactor !== undefined ? { deviceScaleFactor: session.deviceScaleFactor } : {}),
            ...(session.mobile !== undefined ? { mobile: session.mobile } : {}),
          });
          await target.page.bringToFront?.().catch(() => {});
          void this.attachScreencastIfEnabled(session);
          needsFullRefresh = true;
        }
      } else if (input.kind === "close_tab") {
        if (session.pages.length <= 1) {
          this.lastUrlsByKey.delete(turnId);
          if (threadId) this.lastUrlsByKey.delete(threadId);
          await this.disposeSession(session.turnId, "cancelled");
          this.onSessionUpdate(turnId, {
            turnId,
            ...(threadId ? { threadId } : {}),
            status: "cancelled",
            tabs: [],
            viewportWidth: DEFAULT_VIEWPORT.width,
            viewportHeight: DEFAULT_VIEWPORT.height,
            userTakeover: false,
            lastAction: "remote_close_tab",
            updatedAt: Date.now(),
          });
          return { ok: true };
        }
        const idx = session.pages.findIndex((p) => p.id === input.tabId);
        if (idx >= 0) {
          const [removed] = session.pages.splice(idx, 1);
          await removed?.page.stopScreencast?.().catch(() => {});
          await removed?.page.close().catch(() => {});
          if (session.activeTabId === input.tabId) {
            const fallback = session.pages[Math.max(0, idx - 1)]!;
            session.page = fallback.page;
            session.activeTabId = fallback.id;
            await fallback.page.setViewport?.(session.viewportWidth, session.viewportHeight);
            void this.attachScreencastIfEnabled(session);
          }
          needsFullRefresh = true;
        }
      }

      if (!needsFullRefresh) {
        if (scheduleMetaOnly) this.scheduleMetadataSync(session);
        return { ok: true };
      }

      const snapshot = await this.readSnapshot(session.page);
      session.elements = snapshot.elements ?? [];
      await this.syncNavMeta(session);
      const frameDataUrl = await this.captureFrame(session);
      const isPaused = [...this.pendingHitl.values()].some((p) => p.turnId === session!.turnId);
      if (!isPaused) {
        this.emitState(session.turnId, "running", {
          url: snapshot.url,
          title: snapshot.title,
          frameDataUrl,
          lastAction: `remote_${input.kind}`,
        }, session);
      }
      return { ok: true };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (!session || input.kind === "new_tab" || input.kind === "navigate") {
        this.onSessionUpdate(turnId, {
          turnId,
          ...(threadId ? { threadId } : {}),
          status: "failed",
          challengeReason: errorMessage,
          lastAction: "remote_error",
          updatedAt: Date.now(),
        });
      }
      return { ok: false, error: errorMessage };
    }
  }

  async executeAction(turnId: string, args: BrowserControlArgs): Promise<{
    ok: true;
    result: {
      action: BrowserActionKind;
      url?: string;
      title?: string;
      excerpt?: string;
      elements?: BrowserInteractiveElement[];
      viewport?: { width: number; height: number };
      screenshotCaptured?: boolean;
      humanTakeoverCompleted?: boolean;
      closed?: boolean;
    };
  } | { ok: false; code: string; error: string }> {
    if (args.action === "close") {
      await this.disposeSession(turnId, "completed");
      return { ok: true, result: { action: "close", closed: true } };
    }
    let session: ManagedSession;
    try {
      session = await this.ensureSession(turnId);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.emitState(turnId, "failed", { challengeReason: msg, lastAction: args.action });
      return { ok: false, code: msg.startsWith("BROWSER_UNAVAILABLE") ? "BROWSER_UNAVAILABLE" : "BROWSER_LAUNCH_FAILED", error: msg };
    }

    this.emitState(turnId, "running", { url: session.page.url(), lastAction: args.action, frameDataUrl: session.lastFrameUrl }, session);
    try {
      const actionOutcome = await this.performPageAction(session, args);
      if (!actionOutcome.ok) return actionOutcome;

      let snapshot = await this.readSnapshot(session.page);
      session.elements = snapshot.elements ?? [];
      let frameDataUrl = await this.captureFrame(session);
      let takeoverCompleted = false;

      if (args.action !== "screenshot" && args.action !== "extract" && args.action !== "snapshot") {
        const challenge = detectHumanChallenge(snapshot);
        if (challenge) {
          const verdict = await this.waitForHumanTakeover(session, snapshot, frameDataUrl, challenge, args.action);
          if (verdict !== "resume" || !this.sessions.has(turnId)) {
            await this.disposeSession(turnId, "cancelled");
            return { ok: false, code: "HUMAN_TAKEOVER_CANCELLED", error: "已取消或人工接管超时，受控浏览器已安全关闭" };
          }
          takeoverCompleted = true;
          const reloadTarget = validateBrowserUrl(session.page.url());
          if (reloadTarget.ok) {
            await session.page.goto(reloadTarget.url, { waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => {});
          }
          snapshot = await this.readSnapshot(session.page);
          session.elements = snapshot.elements ?? [];
          frameDataUrl = await this.captureFrame(session);
        }
      }

      this.emitState(turnId, "running", {
        url: snapshot.url,
        title: snapshot.title,
        frameDataUrl,
        lastAction: args.action,
      }, session);

      const maxChars = args.maxChars ?? 3000;
      const rawText = actionOutcome.extraExtract !== undefined ? actionOutcome.extraExtract : snapshot.bodyText;
      const compactElements = session.elements.slice(0, 40);
      return {
        ok: true,
        result: {
          action: args.action,
          url: snapshot.url,
          title: snapshot.title,
          excerpt: rawText.slice(0, maxChars),
          ...(compactElements.length > 0 ? { elements: compactElements } : {}),
          viewport: DEFAULT_VIEWPORT,
          screenshotCaptured: Boolean(frameDataUrl),
          ...(takeoverCompleted ? { humanTakeoverCompleted: true } : {}),
        },
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.emitState(turnId, "failed", { url: session.page.url(), challengeReason: msg, lastAction: args.action }, session);
      return { ok: false, code: "BROWSER_ACTION_FAILED", error: `受控浏览器操作失败：${msg}` };
    }
  }

  async disposeSession(turnId: string, finalStatus: "completed" | "cancelled" = "completed"): Promise<void> {
    for (const [pauseId, entry] of this.pendingHitl.entries()) {
      if (entry.turnId === turnId) {
        this.pendingHitl.delete(pauseId);
        clearTimeout(entry.timer);
        await this.closeVisibleWindow(entry);
        entry.resolve("cancel");
      }
    }
    const session = this.sessions.get(turnId);
    if (!session) return;
    if (session.idleTimer) clearTimeout(session.idleTimer);
    if (session.metaTimer) clearTimeout(session.metaTimer);
    session.screencastActive = false;
    await session.page.stopScreencast?.().catch(() => {});
    this.sessions.delete(turnId);
    this.emitState(turnId, finalStatus, { url: session.page.url(), frameDataUrl: session.lastFrameUrl }, session);
    await session.context.close().catch(() => {});
  }

  async disposeAllSessions(reasonStatus: "completed" | "cancelled" = "cancelled"): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((turnId) => this.disposeSession(turnId, reasonStatus)));
  }

  async disposeAll(): Promise<void> {
    this.closed = true;
    await this.disposeAllSessions("cancelled");
    const browserPromise = this.sharedBrowserPromise;
    this.sharedBrowserPromise = undefined;
    if (browserPromise) {
      const browser = await browserPromise.catch(() => null);
      if (browser) await browser.close().catch(() => {});
    }
  }
}
