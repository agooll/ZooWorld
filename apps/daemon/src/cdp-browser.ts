import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  normalizeBrowserConfig,
  sanitizeBrowserSpaceId,
  validateLoopbackCdpUrl,
  type BrowserConfig,
} from "../../../packages/protocol/src/index.ts";
import type { BrowserContextLike, BrowserLauncherLike, BrowserLike, BrowserPageLike } from "./controlled-browser.ts";

export interface DetectedSystemBrowser {
  id: "edge" | "chrome" | "chromium" | "brave" | "ego" | "custom";
  label: string;
  executablePath: string;
}

export function browserSpaceDir(spaceId?: string): string {
  const safeId = sanitizeBrowserSpaceId(spaceId);
  return join(homedir(), ".zoo-world", "browser-spaces", safeId);
}

export function detectSystemBrowsers(): DetectedSystemBrowser[] {
  const candidates: DetectedSystemBrowser[] = [];
  const envCustom = process.env.ASTER_BROWSER_EXECUTABLE?.trim();
  if (envCustom && existsSync(envCustom)) {
    candidates.push({ id: "custom", label: "自定义 Chromium", executablePath: envCustom });
  }

  if (process.platform === "win32") {
    const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const pf = process.env.ProgramFiles || "C:\\Program Files";
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
    const winPaths: Array<{ id: DetectedSystemBrowser["id"]; label: string; path: string }> = [
      { id: "ego", label: "Ego Lite / Chromium", path: join(localAppData, "Programs", "Ego", "Ego.exe") },
      { id: "ego", label: "Ego Lite / Chromium", path: join(localAppData, "Programs", "Ego Lite", "Ego Lite.exe") },
      { id: "edge", label: "Microsoft Edge", path: join(pf86, "Microsoft", "Edge", "Application", "msedge.exe") },
      { id: "edge", label: "Microsoft Edge", path: join(pf, "Microsoft", "Edge", "Application", "msedge.exe") },
      { id: "edge", label: "Microsoft Edge", path: join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe") },
      { id: "chrome", label: "Google Chrome", path: join(pf, "Google", "Chrome", "Application", "chrome.exe") },
      { id: "chrome", label: "Google Chrome", path: join(pf86, "Google", "Chrome", "Application", "chrome.exe") },
      { id: "chrome", label: "Google Chrome", path: join(localAppData, "Google", "Chrome", "Application", "chrome.exe") },
      { id: "brave", label: "Brave Browser", path: join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe") },
    ];
    for (const item of winPaths) {
      if (existsSync(item.path)) candidates.push({ id: item.id, label: item.label, executablePath: item.path });
    }
  } else if (process.platform === "darwin") {
    const macPaths: Array<{ id: DetectedSystemBrowser["id"]; label: string; path: string }> = [
      { id: "ego", label: "Ego Lite", path: "/Applications/Ego.app/Contents/MacOS/Ego" },
      { id: "chrome", label: "Google Chrome", path: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
      { id: "edge", label: "Microsoft Edge", path: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" },
      { id: "chromium", label: "Chromium", path: "/Applications/Chromium.app/Contents/MacOS/Chromium" },
    ];
    for (const item of macPaths) {
      if (existsSync(item.path)) candidates.push({ id: item.id, label: item.label, executablePath: item.path });
    }
  } else {
    const linuxPaths: Array<{ id: DetectedSystemBrowser["id"]; label: string; path: string }> = [
      { id: "chrome", label: "Google Chrome", path: "/usr/bin/google-chrome" },
      { id: "edge", label: "Microsoft Edge", path: "/usr/bin/microsoft-edge" },
      { id: "chromium", label: "Chromium", path: "/usr/bin/chromium" },
      { id: "chromium", label: "Chromium", path: "/usr/bin/chromium-browser" },
    ];
    for (const item of linuxPaths) {
      if (existsSync(item.path)) candidates.push({ id: item.id, label: item.label, executablePath: item.path });
    }
  }
  return candidates;
}

export function findPreferredSystemBrowser(preferEdgeOrChrome = true): DetectedSystemBrowser | null {
  const all = detectSystemBrowsers();
  if (all.length === 0) return null;
  if (!preferEdgeOrChrome) return all[0]!;
  return (
    all.find((b) => b.id === "custom")
    ?? all.find((b) => b.id === "edge" || b.id === "chrome" || b.id === "chromium")
    ?? all[0]!
  );
}

async function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      server.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error("无法分配本地调试端口"));
      });
    });
  });
}

async function resolveCdpWsEndpoint(baseOrWsUrl: string, timeoutMs = 8_000): Promise<string> {
  if (baseOrWsUrl.startsWith("ws://")) return baseOrWsUrl;
  const deadline = Date.now() + timeoutMs;
  let lastErr = "连接超限";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseOrWsUrl}/json/version`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        const json = await res.json() as { webSocketDebuggerUrl?: string };
        if (json.webSocketDebuggerUrl) return json.webSocketDebuggerUrl;
      }
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 140));
  }
  throw new Error(`无法连接本地浏览器调试接口 (${baseOrWsUrl})：${lastErr}`);
}

class CdpRpcConnection {
  private ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (val: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly eventListeners = new Map<string, Set<(params: Record<string, unknown>, sessionId?: string) => void>>();
  private closed = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          method?: string;
          params?: Record<string, unknown>;
          sessionId?: string;
          result?: unknown;
          error?: { message?: string };
        };
        if (typeof msg.id === "number") {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) entry.reject(new Error(msg.error.message || "CDP_ERROR"));
          else entry.resolve(msg.result);
        } else if (msg.method) {
          const listeners = this.eventListeners.get(msg.method);
          if (listeners) {
            for (const fn of listeners) fn(msg.params ?? {}, msg.sessionId);
          }
        }
      } catch {
        /* ignore malformed cdp packet */
      }
    });
    const failAll = () => {
      if (this.closed) return;
      this.closed = true;
      for (const [id, entry] of this.pending) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(new Error("CDP 连接已断开"));
      }
    };
    ws.addEventListener("close", failAll);
    ws.addEventListener("error", failAll);
  }

  static async connect(wsUrl: string): Promise<CdpRpcConnection> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        try { ws.close(); } catch { /* ignore */ }
        reject(new Error("连接 CDP WebSocket 超时"));
      }, 6_000);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(new CdpRpcConnection(ws));
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("无法打开 CDP WebSocket 连接"));
      });
    });
  }

  on(method: string, handler: (params: Record<string, unknown>, sessionId?: string) => void): () => void {
    let set = this.eventListeners.get(method);
    if (!set) {
      set = new Set();
      this.eventListeners.set(method, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 15_000): Promise<T> {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("CDP 连接未就绪"));
    }
    const id = this.nextId++;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 调用 ${method} 超时`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve: (val) => resolve(val as T), reject, timer });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  close(): void {
    this.closed = true;
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

const CDP_KEY_DEFINITIONS: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
};

class CdpPage implements BrowserPageLike {
  private readonly rpc: CdpRpcConnection;
  readonly targetId: string;
  readonly tabId: string;
  private readonly sessionId: string;
  private currentUrl = "about:blank";
  private readonly unsubscribe: () => void;
  private unsubScreencast?: () => void;
  private lastScreencastEmitAt = 0;

  constructor(rpc: CdpRpcConnection, targetId: string, sessionId: string) {
    this.rpc = rpc;
    this.targetId = targetId;
    this.tabId = targetId;
    this.sessionId = sessionId;
    this.unsubscribe = rpc.on("Page.frameNavigated", (params, sid) => {
      if (sid !== this.sessionId) return;
      const frame = params.frame as { parentId?: string; url?: string } | undefined;
      if (frame && !frame.parentId && typeof frame.url === "string") {
        this.currentUrl = frame.url;
      }
    });
  }

  url(): string {
    return this.currentUrl;
  }

  async title(): Promise<string> {
    const val = await this.evalExpr<string>("document.title || ''").catch(() => "");
    return typeof val === "string" ? val : "";
  }

  async evalExpr<R = unknown>(expression: string): Promise<R> {
    const res = await this.rpc.send<{
      result?: { value?: R; description?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    }, this.sessionId, 12_000);
    if (res?.exceptionDetails) {
      const msg = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "页面脚本执行异常";
      throw new Error(msg);
    }
    return res?.result?.value as R;
  }

  async goto(url: string, options?: { waitUntil?: "domcontentloaded" | "load"; timeout?: number }): Promise<unknown> {
    const waitMs = Math.min(25_000, Math.max(2_000, options?.timeout ?? 18_000));
    const loadPromise = new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        unsubLoad();
        unsubDom();
        clearTimeout(fallbackTimer);
        resolve();
      };
      const unsubLoad = this.rpc.on("Page.loadEventFired", (_p, sid) => { if (sid === this.sessionId) done(); });
      const unsubDom = this.rpc.on("Page.domContentEventFired", (_p, sid) => {
        if (sid === this.sessionId && options?.waitUntil !== "load") setTimeout(done, 150);
      });
      const fallbackTimer = setTimeout(done, waitMs);
    });
    const nav = await this.rpc.send<{ errorText?: string }>("Page.navigate", { url }, this.sessionId, waitMs);
    if (nav?.errorText) {
      throw new Error(nav.errorText);
    }
    this.currentUrl = url;
    await loadPromise;
    const realHref = await this.evalExpr<string>("location.href").catch(() => this.currentUrl);
    if (typeof realHref === "string" && realHref) this.currentUrl = realHref;
    return undefined;
  }

  async evaluate<R = unknown>(fn: (() => R) | ((arg: never) => R), arg?: unknown): Promise<unknown> {
    const expr = arg === undefined
      ? `(${fn.toString()})()`
      : `(${fn.toString()})(${JSON.stringify(arg)})`;
    return this.evalExpr(expr);
  }

  locator(selector: string) {
    return {
      first: () => ({
        click: async (_options?: { timeout?: number }) => {
          const box = await this.evalExpr<{ x: number; y: number; w: number; h: number } | null>(`(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) return null;
            el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            const rect = el.getBoundingClientRect();
            return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, w: rect.width, h: rect.height };
          })()`);
          if (!box || box.w <= 0 || box.h <= 0) {
            throw new Error(`未找到或元素不可见：${selector}`);
          }
          await this.clickAt(box.x, box.y);
        },
        fill: async (value: string, _options?: { timeout?: number }) => {
          const res = await this.evalExpr<{ ok: boolean }>(`(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) return { ok: false };
            el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            el.focus();
            const val = ${JSON.stringify(value)};
            const proto = el instanceof HTMLTextAreaElement
              ? HTMLTextAreaElement.prototype
              : el instanceof HTMLInputElement
                ? HTMLInputElement.prototype
                : undefined;
            const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : undefined;
            if (setter) setter.call(el, val);
            else if ('value' in el) el.value = val;
            else if (el.isContentEditable) el.textContent = val;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return { ok: true };
          })()`);
          if (!res?.ok) throw new Error(`未找到可输入控件：${selector}`);
        },
        innerText: async () => {
          const txt = await this.evalExpr<string>(`(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            return el ? (el.innerText || el.textContent || '') : '';
          })()`);
          return typeof txt === "string" ? txt : "";
        },
      }),
    };
  }

  async clickAt(x: number, y: number, opts?: { button?: "left" | "right"; doubleClick?: boolean }): Promise<void> {
    const button = opts?.button === "right" ? "right" : "left";
    const clickCount = opts?.doubleClick ? 2 : 1;
    await this.rpc.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, this.sessionId);
    await this.rpc.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount }, this.sessionId);
    await this.rpc.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount }, this.sessionId);
    if (clickCount === 2) {
      await this.rpc.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount: 2 }, this.sessionId);
      await this.rpc.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount: 2 }, this.sessionId);
    }
    await new Promise((r) => setTimeout(r, 120));
    const realHref = await this.evalExpr<string>("location.href").catch(() => this.currentUrl);
    if (typeof realHref === "string" && realHref) this.currentUrl = realHref;
  }

  async hoverAt(x: number, y: number): Promise<void> {
    await this.rpc.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, this.sessionId);
  }

  async scrollBy(deltaX: number, deltaY: number): Promise<void> {
    await this.rpc.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 640, y: 400, deltaX, deltaY }, this.sessionId);
    await new Promise((r) => setTimeout(r, 80));
  }

  async pressKey(key: string): Promise<void> {
    const def = CDP_KEY_DEFINITIONS[key] ?? { key, code: key, keyCode: key.length === 1 ? key.charCodeAt(0) : 0, ...(key.length === 1 ? { text: key } : {}) };
    await this.rpc.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      nativeVirtualKeyCode: def.keyCode,
      ...(def.text ? { text: def.text } : {}),
    }, this.sessionId);
    await this.rpc.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      nativeVirtualKeyCode: def.keyCode,
    }, this.sessionId);
    await new Promise((r) => setTimeout(r, 100));
  }

  async typeText(text: string): Promise<void> {
    if (!text) return;
    await this.rpc.send("Input.insertText", { text }, this.sessionId);
  }

  async goBack(): Promise<void> {
    const hist = await this.rpc.send<{ currentIndex?: number; entries?: Array<{ id: number; url: string }> }>(
      "Page.getNavigationHistory",
      {},
      this.sessionId,
    );
    const idx = typeof hist.currentIndex === "number" ? hist.currentIndex : 0;
    const prev = hist.entries?.[idx - 1];
    if (!prev) return;
    await this.rpc.send("Page.navigateToHistoryEntry", { entryId: prev.id }, this.sessionId);
    this.currentUrl = prev.url;
    await new Promise((r) => setTimeout(r, 250));
  }

  async reload(): Promise<void> {
    await this.rpc.send("Page.reload", {}, this.sessionId);
    await new Promise((r) => setTimeout(r, 350));
  }

  async bringToFront(): Promise<void> {
    await this.rpc.send("Page.bringToFront", {}, this.sessionId).catch(() => {});
  }

  async startScreencast(onFrame: (dataUrl: string) => void): Promise<void> {
    if (this.unsubScreencast) return;
    this.unsubScreencast = this.rpc.on("Page.screencastFrame", (params, sid) => {
      if (sid !== this.sessionId) return;
      const ackId = typeof params.sessionId === "number" ? params.sessionId : undefined;
      if (ackId !== undefined) {
        void this.rpc.send("Page.screencastFrameAck", { sessionId: ackId }, this.sessionId).catch(() => {});
      }
      const data = typeof params.data === "string" ? params.data : "";
      if (!data) return;
      const now = Date.now();
      if (now - this.lastScreencastEmitAt < 180) return;
      this.lastScreencastEmitAt = now;
      onFrame(`data:image/jpeg;base64,${data}`);
    });
    await this.rpc.send("Page.startScreencast", {
      format: "jpeg",
      quality: 56,
      maxWidth: 1280,
      maxHeight: 800,
      everyNthFrame: 2,
    }, this.sessionId).catch(() => {
      this.unsubScreencast?.();
      this.unsubScreencast = undefined;
    });
  }

  async stopScreencast(): Promise<void> {
    if (!this.unsubScreencast) return;
    this.unsubScreencast();
    this.unsubScreencast = undefined;
    await this.rpc.send("Page.stopScreencast", {}, this.sessionId).catch(() => {});
  }

  async screenshot(options?: { type?: "jpeg" | "png"; quality?: number }): Promise<Buffer> {
    const format = options?.type === "png" ? "png" : "jpeg";
    const res = await this.rpc.send<{ data?: string }>("Page.captureScreenshot", {
      format,
      ...(format === "jpeg" ? { quality: options?.quality ?? 65 } : {}),
    }, this.sessionId, 12_000);
    return Buffer.from(res?.data ?? "", "base64");
  }

  async close(): Promise<void> {
    await this.stopScreencast();
    this.unsubscribe();
    await this.rpc.send("Target.closeTarget", { targetId: this.targetId }).catch(() => {});
  }
}

class CdpContext implements BrowserContextLike {
  private readonly rpc: CdpRpcConnection;
  private readonly openPages: CdpPage[] = [];
  private readonly browserContextId?: string;
  private readonly viewport: { width: number; height: number };

  constructor(rpc: CdpRpcConnection, browserContextId?: string, viewport = { width: 1280, height: 800 }) {
    this.rpc = rpc;
    this.browserContextId = browserContextId;
    this.viewport = viewport;
  }

  async newPage(): Promise<BrowserPageLike> {
    const created = await this.rpc.send<{ targetId: string }>("Target.createTarget", {
      url: "about:blank",
      width: this.viewport.width,
      height: this.viewport.height,
      ...(this.browserContextId ? { browserContextId: this.browserContextId } : {}),
    });
    const attached = await this.rpc.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId: created.targetId,
      flatten: true,
    });
    await this.rpc.send("Page.enable", {}, attached.sessionId);
    await this.rpc.send("Runtime.enable", {}, attached.sessionId);
    await this.rpc.send("Emulation.setDeviceMetricsOverride", {
      width: this.viewport.width,
      height: this.viewport.height,
      deviceScaleFactor: 1,
      mobile: false,
    }, attached.sessionId).catch(() => {});
    const page = new CdpPage(this.rpc, created.targetId, attached.sessionId);
    this.openPages.push(page);
    return page;
  }

  pages(): BrowserPageLike[] {
    return this.openPages;
  }

  async storageState(): Promise<unknown> {
    const res = await this.rpc.send<{ cookies?: unknown[] }>(
      "Storage.getCookies",
      this.browserContextId ? { browserContextId: this.browserContextId } : {},
    ).catch(() => ({ cookies: [] }));
    return { cookies: Array.isArray(res?.cookies) ? res.cookies : [] };
  }

  async addCookies(cookies: unknown[]): Promise<void> {
    if (!Array.isArray(cookies) || cookies.length === 0) return;
    await this.rpc.send("Storage.setCookies", {
      cookies,
      ...(this.browserContextId ? { browserContextId: this.browserContextId } : {}),
    }).catch(() => {});
  }

  async close(): Promise<void> {
    await Promise.all(this.openPages.map((p) => p.close()));
    this.openPages.length = 0;
    if (this.browserContextId) {
      await this.rpc.send("Target.disposeBrowserContext", { browserContextId: this.browserContextId }).catch(() => {});
    }
  }
}

class CdpBrowser implements BrowserLike {
  private readonly rpc: CdpRpcConnection;
  private readonly child?: ChildProcess;
  private readonly ephemeralUserDataDir?: string;
  private readonly isExternal: boolean;
  private readonly activeContexts: CdpContext[] = [];
  readonly engineLabel: string;

  constructor(params: {
    rpc: CdpRpcConnection;
    engineLabel: string;
    child?: ChildProcess;
    ephemeralUserDataDir?: string;
    isExternal?: boolean;
  }) {
    this.rpc = params.rpc;
    this.engineLabel = params.engineLabel;
    this.child = params.child;
    this.ephemeralUserDataDir = params.ephemeralUserDataDir;
    this.isExternal = Boolean(params.isExternal);
  }

  async newContext(options?: Record<string, unknown>): Promise<BrowserContextLike> {
    const vpRaw = options?.viewport as { width?: number; height?: number } | undefined;
    const viewport = {
      width: typeof vpRaw?.width === "number" ? vpRaw.width : 1280,
      height: typeof vpRaw?.height === "number" ? vpRaw.height : 800,
    };
    let browserContextId: string | undefined;
    if (this.isExternal || options?.incognito) {
      const ctxRes = await this.rpc.send<{ browserContextId?: string }>("Target.createBrowserContext", {}).catch(() => null);
      browserContextId = ctxRes?.browserContextId;
    }
    const ctx = new CdpContext(this.rpc, browserContextId, viewport);
    const storageState = options?.storageState as { cookies?: unknown[] } | undefined;
    if (storageState?.cookies) await ctx.addCookies(storageState.cookies);
    this.activeContexts.push(ctx);
    return ctx;
  }

  async close(): Promise<void> {
    await Promise.all(this.activeContexts.map((ctx) => ctx.close()));
    this.activeContexts.length = 0;
    this.rpc.close();
    if (!this.isExternal && this.child && !this.child.killed) {
      try { this.child.kill(); } catch { /* ignore */ }
    }
    if (this.ephemeralUserDataDir) {
      setTimeout(() => {
        try { rmSync(this.ephemeralUserDataDir!, { recursive: true, force: true }); } catch { /* ignore */ }
      }, 400).unref?.();
    }
  }
}

export async function connectExternalCdpBrowser(cdpUrl: string): Promise<BrowserLike> {
  const checked = validateLoopbackCdpUrl(cdpUrl);
  if (!checked.ok) throw new Error(`BROWSER_UNAVAILABLE：${checked.error}`);
  const wsEndpoint = await resolveCdpWsEndpoint(checked.url, 6_000);
  const rpc = await CdpRpcConnection.connect(wsEndpoint);
  return new CdpBrowser({ rpc, engineLabel: "外接 CDP（Ego Lite / Chrome）", isExternal: true });
}

export function createSystemCdpLauncher(configResolver: () => BrowserConfig): BrowserLauncherLike | null {
  return {
    async launch(options?: { headless?: boolean; userDataDir?: string }): Promise<BrowserLike> {
      const config = configResolver();
      if (config.profileMode === "cdp" && config.cdpUrl && options?.headless !== false) {
        return connectExternalCdpBrowser(config.cdpUrl);
      }

      const detected = findPreferredSystemBrowser(true);
      if (!detected) {
        throw new Error("BROWSER_UNAVAILABLE：未检测到可用浏览器（未安装 playwright-core、Edge、Chrome 或 Ego Lite）");
      }

      const useSpace = config.profileMode === "space" && options?.headless !== false;
      const userDataDir = options?.userDataDir
        ?? (useSpace ? browserSpaceDir(config.spaceId) : join(tmpdir(), `aster-browser-${randomUUID()}`));
      mkdirSync(userDataDir, { recursive: true });
      const port = await allocateLoopbackPort();
      const args = [
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${userDataDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-features=Translate",
        "--window-size=1280,840",
        ...(options?.headless === false ? [] : ["--headless=new"]),
        "about:blank",
      ];
      const child = spawn(detected.executablePath, args, {
        windowsHide: options?.headless !== false,
        stdio: "ignore",
        detached: false,
      });
      try {
        const wsEndpoint = await resolveCdpWsEndpoint(`http://127.0.0.1:${port}`, 9_000);
        const rpc = await CdpRpcConnection.connect(wsEndpoint);
        const engineLabel = useSpace ? `${detected.label} · Space(${config.spaceId || "default"})` : `${detected.label} CDP`;
        return new CdpBrowser({
          rpc,
          engineLabel,
          child,
          ...(useSpace || options?.userDataDir ? {} : { ephemeralUserDataDir: userDataDir }),
        });
      } catch (err) {
        try { child.kill(); } catch { /* ignore */ }
        if (!useSpace && !options?.userDataDir) {
          try { rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
        }
        throw err;
      }
    },
  };
}
