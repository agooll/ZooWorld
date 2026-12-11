import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  sanitizeBrowserSpaceId,
  validateLoopbackCdpUrl,
} from "../../../packages/protocol/src/index.ts";
import { browserSpaceDir, detectSystemBrowsers } from "./cdp-browser.ts";
import {
  ControlledBrowserManager,
  detectHumanChallenge,
  isValidBrowserArgs,
  validateBrowserUrl,
  type BrowserPageLike,
} from "./controlled-browser.ts";
import { probeBitwardenVaultStatus } from "./vault-bridge.ts";
import {
  createIsolatedWorktree,
  listWorktrees,
  managedWorktreeRoot,
  removeIsolatedWorktree,
} from "./worktree-sandbox.ts";

test("validateBrowserUrl 仅放行安全 http/https URL 并阻断 file 与元数据地址", () => {
  assert.equal(validateBrowserUrl("https://example.com/path?a=1").ok, true);
  assert.equal(validateBrowserUrl("http://localhost:5173/").ok, true);
  assert.equal(validateBrowserUrl("file:///C:/Windows/win.ini").ok, false);
  assert.equal(validateBrowserUrl("javascript:alert(1)").ok, false);
  assert.equal(validateBrowserUrl("http://169.254.169.254/latest/meta-data").ok, false);
  assert.equal(validateBrowserUrl("http://metadata.google.internal/").ok, false);
});

test("detectHumanChallenge 准确识别登录墙、MFA 与人机验证码", () => {
  assert.equal(
    detectHumanChallenge({
      url: "https://example.com/docs",
      title: "Docs",
      bodyText: "API specification",
      hasPasswordInput: false,
      hasCaptchaMarker: false,
    }),
    null,
  );
  assert.equal(
    detectHumanChallenge({
      url: "https://example.com/check",
      title: "Security",
      bodyText: "Please verify you are human",
      hasPasswordInput: false,
      hasCaptchaMarker: true,
    })?.kind,
    "captcha",
  );
  assert.equal(
    detectHumanChallenge({
      url: "https://example.com/2fa",
      title: "Two-Factor",
      bodyText: "请输入动态口令与双因素验证码",
      hasPasswordInput: false,
      hasCaptchaMarker: false,
    })?.kind,
    "mfa",
  );
  assert.equal(
    detectHumanChallenge({
      url: "https://example.com/login",
      title: "Sign in",
      bodyText: "请输入密码登录",
      hasPasswordInput: true,
      hasCaptchaMarker: false,
    })?.kind,
    "login",
  );
});

test("isValidBrowserArgs 严格校验操作参数并拒绝越界键", () => {
  assert.equal(isValidBrowserArgs({ action: "navigate", url: "https://example.com" }), true);
  assert.equal(isValidBrowserArgs({ action: "snapshot" }), true);
  assert.equal(isValidBrowserArgs({ action: "click", ref: "@e1" }), true);
  assert.equal(isValidBrowserArgs({ action: "click", x: 120, y: 240 }), true);
  assert.equal(isValidBrowserArgs({ action: "fill", ref: "@e2", value: "hello" }), true);
  assert.equal(isValidBrowserArgs({ action: "scroll", deltaY: 360 }), true);
  assert.equal(isValidBrowserArgs({ action: "press_key", key: "Enter" }), true);
  assert.equal(isValidBrowserArgs({ action: "back" }), true);
  assert.equal(isValidBrowserArgs({ action: "click" }), false);
  assert.equal(isValidBrowserArgs({ action: "click", x: -1, y: 10 }), false);
  assert.equal(isValidBrowserArgs({ action: "press_key" }), false);
  assert.equal(isValidBrowserArgs({ action: "navigate" }), false);
  assert.equal(isValidBrowserArgs({ action: "extract", botId: "evil" }), false);
});

test("CDP 安全策略仅允许本机回环调试端口并规范化 Space ID", () => {
  assert.equal(validateLoopbackCdpUrl("http://127.0.0.1:9222/").ok, true);
  assert.equal(validateLoopbackCdpUrl("ws://localhost:9333/devtools/browser/1").ok, true);
  assert.equal(validateLoopbackCdpUrl("http://192.168.1.10:9222").ok, false);
  assert.equal(validateLoopbackCdpUrl("https://evil.example.com:9222").ok, false);
  assert.equal(sanitizeBrowserSpaceId("  work / github* "), "work-github");
  assert.match(browserSpaceDir("work"), /browser-spaces[\\/]work$/);
  assert.equal(Array.isArray(detectSystemBrowsers()), true);
});

test("ControlledBrowserManager 隔离上下文、发送实时帧并在 HITL 接管恢复后继续与清理", async () => {
  const states: Array<{ status: string; pauseId?: string; frameDataUrl?: string }> = [];
  let ctxClosed = 0;
  let browserClosed = 0;
  let currentUrl = "about:blank";
  let passMode = true;

  const fakeLauncher = () => ({
    async launch() {
      return {
        async newContext() {
          return {
            async newPage() {
              return {
                url: () => currentUrl,
                title: async () => (passMode ? "Sign in" : "Dashboard"),
                goto: async (u: string) => { currentUrl = u; },
                locator: () => ({ first: () => ({ click: async () => {}, fill: async () => {}, innerText: async () => "inner" }) }),
                evaluate: async () => ({
                  bodyText: passMode ? "请登录后访问" : "欢迎回到控制台",
                  hasPasswordInput: passMode,
                  hasCaptchaMarker: false,
                }),
                screenshot: async () => Buffer.from("fake-jpeg"),
                close: async () => {},
              };
            },
            pages: () => [],
            storageState: async () => ({ cookies: [], origins: [] }),
            close: async () => { ctxClosed += 1; },
          };
        },
        async close() { browserClosed += 1; },
      };
    },
  });

  const manager = new ControlledBrowserManager({
    launcher: fakeLauncher,
    onSessionUpdate: (_turnId, session) => {
      states.push({ status: session.status, pauseId: session.pauseId, frameDataUrl: session.frameDataUrl });
    },
  });

  const navPromise = manager.executeAction("turn-1", { action: "navigate", url: "https://app.example.com/login" });
  await new Promise((r) => setTimeout(r, 20));
  const pausedState = states.find((s) => s.status === "waiting_human");
  assert.ok(pausedState?.pauseId);
  assert.match(pausedState.frameDataUrl ?? "", /^data:image\/jpeg;base64,/);

  passMode = false;
  const resumed = await manager.handleHitlAction({ pauseId: pausedState.pauseId!, turnId: "turn-1", action: "resume" });
  assert.equal(resumed, true);

  const outcome = await navPromise;
  assert.equal(outcome.ok, true);
  if (outcome.ok) {
    assert.equal(outcome.result.title, "Dashboard");
    assert.equal(outcome.result.humanTakeoverCompleted, true);
  }

  await manager.disposeSession("turn-1", "completed");
  assert.equal(ctxClosed, 1);

  // 回合结束后，用户在预览面板直接点击坐标 (320, 180) 仍可通过缓存 URL 恢复交互控制
  const remoteClickRes = await manager.handleRemoteInput({
    turnId: "turn-1",
    input: { kind: "click", x: 320, y: 180 },
  });
  assert.equal(remoteClickRes.ok, true);
  assert.equal(states.some((s) => s.status === "running"), true);

  await manager.disposeAll();
  assert.equal(browserClosed, 1);
});

test("ControlledBrowserManager 支持多标签页新建/切换/关闭与 screencast 生命周期", async () => {
  const snapshots: Array<{ tabs?: Array<{ id: string; active: boolean; url: string }>; screencastActive?: boolean }> = [];
  let pageSeq = 0;
  let screencastStarted = 0;
  let screencastStopped = 0;
  const openPages: BrowserPageLike[] = [];

  const makePage = (): BrowserPageLike => {
    const id = `p-${++pageSeq}`;
    let pageUrl = "about:blank";
    const page: BrowserPageLike = {
      tabId: id,
      url: () => pageUrl,
      title: async () => `Tab ${id}`,
      goto: async (u: string) => { pageUrl = u; },
      locator: () => ({ first: () => ({ click: async () => {}, fill: async () => {}, innerText: async () => "" }) }),
      evaluate: async () => ({ bodyText: "ok", hasPasswordInput: false, hasCaptchaMarker: false }),
      screenshot: async () => Buffer.from("jpeg-frame"),
      startScreencast: async (onFrame: (dataUrl: string) => void) => {
        screencastStarted += 1;
        onFrame("data:image/jpeg;base64,c3RyZWFt");
      },
      stopScreencast: async () => { screencastStopped += 1; },
      close: async () => {
        const idx = openPages.indexOf(page);
        if (idx >= 0) openPages.splice(idx, 1);
      },
    };
    openPages.push(page);
    return page;
  };

  const manager = new ControlledBrowserManager({
    launcher: () => ({
      async launch() {
        return {
          async newContext() {
            return {
              newPage: async () => makePage(),
              pages: () => openPages,
              storageState: async () => ({ cookies: [], origins: [] }),
              close: async () => {},
            };
          },
          close: async () => {},
        };
      },
    }),
    onSessionUpdate: (_turnId, session) => {
      snapshots.push({ tabs: session.tabs, screencastActive: session.screencastActive });
    },
  });

  await manager.setConfig({ profileMode: "ephemeral", screencast: true });
  await manager.executeAction("turn-tabs", { action: "navigate", url: "https://one.example.com" });
  assert.ok(screencastStarted >= 1);

  const newTabRes = await manager.handleRemoteInput({
    turnId: "turn-tabs",
    input: { kind: "new_tab", url: "https://two.example.com" },
  });
  assert.equal(newTabRes.ok, true);
  const latestWithTwo = snapshots[snapshots.length - 1];
  assert.equal(latestWithTwo?.tabs?.length, 2);

  const firstTab = latestWithTwo?.tabs?.[0];
  const secondTab = latestWithTwo?.tabs?.[1];
  assert.ok(firstTab && secondTab);
  assert.equal(secondTab.active, true);

  const swRes = await manager.handleRemoteInput({
    turnId: "turn-tabs",
    input: { kind: "switch_tab", tabId: firstTab.id },
  });
  assert.equal(swRes.ok, true);
  assert.equal(snapshots[snapshots.length - 1]?.tabs?.find((t) => t.id === firstTab.id)?.active, true);

  const closeRes = await manager.handleRemoteInput({
    turnId: "turn-tabs",
    input: { kind: "close_tab", tabId: secondTab.id },
  });
  assert.equal(closeRes.ok, true);
  assert.equal(snapshots[snapshots.length - 1]?.tabs?.length, 1);

  await manager.disposeAll();
  assert.ok(screencastStopped >= 1);
});

test("ControlledBrowserManager 支持空白标签启动、forward/pointer/key_event/resize/takeover 与 close 重置", async () => {
  const snapshots: Array<{
    status: string;
    url?: string;
    viewportWidth?: number;
    viewportHeight?: number;
    canGoBack?: boolean;
    canGoForward?: boolean;
    userTakeover?: boolean;
    frameDataUrl?: string;
    tabs?: Array<{ id: string; active: boolean; url: string }>;
  }> = [];
  const pointerCalls: Array<{ action: string; x: number; y: number }> = [];
  const keyCalls: Array<{ action: string; key: string; modifiers?: number }> = [];
  const viewportCalls: Array<{ width: number; height: number; deviceScaleFactor?: number; mobile?: boolean }> = [];
  let forwardCalls = 0;
  let screenshotCalls = 0;
  const setContents: string[] = [];
  const openPages: BrowserPageLike[] = [];

  const makePage = (): BrowserPageLike => {
    let pageUrl = "about:blank";
    const page: BrowserPageLike = {
      tabId: "p-chrome",
      url: () => pageUrl,
      title: async () => (pageUrl === "about:blank" ? "新标签页" : "Example"),
      goto: async (u: string) => { pageUrl = u; },
      setContent: async (html: string) => { setContents.push(html); },
      locator: () => ({ first: () => ({ click: async () => {}, fill: async () => {}, innerText: async () => "" }) }),
      evaluate: async () => ({ bodyText: "ok", hasPasswordInput: false, hasCaptchaMarker: false }),
      screenshot: async () => {
        screenshotCalls += 1;
        return Buffer.from("jpeg-frame");
      },
      pointerEvent: async (action, x, y) => {
        pointerCalls.push({ action, x, y });
      },
      keyEvent: async (action, opts) => {
        keyCalls.push({ action, key: opts.key, modifiers: opts.modifiers });
      },
      getNavigationState: async () => ({ canGoBack: pageUrl !== "about:blank", canGoForward: true }),
      goForward: async () => { forwardCalls += 1; },
      setViewport: async (width, height, opts) => { viewportCalls.push({ width, height, ...opts }); },
      startScreencast: async (onFrame) => {
        onFrame("data:image/jpeg;base64,c3RyZWFt");
      },
      stopScreencast: async () => {},
      close: async () => {
        const idx = openPages.indexOf(page);
        if (idx >= 0) openPages.splice(idx, 1);
      },
    };
    openPages.push(page);
    return page;
  };

  const manager = new ControlledBrowserManager({
    launcher: () => ({
      async launch() {
        return {
          async newContext() {
            return {
              newPage: async () => makePage(),
              pages: () => openPages,
              storageState: async () => ({ cookies: [], origins: [] }),
              close: async () => {},
            };
          },
          close: async () => {},
        };
      },
    }),
    onSessionUpdate: (_turnId, session) => {
      snapshots.push({
        status: session.status,
        url: session.url,
        viewportWidth: session.viewportWidth,
        viewportHeight: session.viewportHeight,
        canGoBack: session.canGoBack,
        canGoForward: session.canGoForward,
        userTakeover: session.userTakeover,
        frameDataUrl: session.frameDataUrl,
        tabs: session.tabs,
      });
    },
  });

  await manager.setConfig({ profileMode: "ephemeral", screencast: true });

  // 1. 尚无活跃会话时，直接打开新标签页即注入可交互启动页（常用站点+搜索框）
  const blankRes = await manager.handleRemoteInput({
    threadId: "th-chrome",
    input: { kind: "new_tab" },
  });
  assert.equal(blankRes.ok, true);
  assert.equal(snapshots[snapshots.length - 1]?.url, "about:blank");
  assert.equal(snapshots[snapshots.length - 1]?.tabs?.length, 1);
  assert.equal(setContents[0]?.includes("实时浏览器已就绪"), true);
  assert.equal(setContents[0]?.includes("https://www.baidu.com"), true);

  // 2. 在地址栏输入裸域名或关键词无需手输 https://
  const navBareDomain = await manager.handleRemoteInput({
    threadId: "th-chrome",
    input: { kind: "navigate", url: "baidu.com" },
  });
  assert.equal(navBareDomain.ok, true);
  assert.equal(snapshots[snapshots.length - 1]?.url, "https://baidu.com/");

  const navKeyword = await manager.handleRemoteInput({
    threadId: "th-chrome",
    input: { kind: "navigate", url: "baidu" },
  });
  assert.equal(navKeyword.ok, true);
  assert.equal(snapshots[snapshots.length - 1]?.url, "https://www.baidu.com/s?wd=baidu");

  const navRes = await manager.handleRemoteInput({
    threadId: "th-chrome",
    input: { kind: "navigate", url: "https://example.com" },
  });
  assert.equal(navRes.ok, true);
  assert.equal(snapshots[snapshots.length - 1]?.url, "https://example.com/");

  const shotsBeforeInteractive = screenshotCalls;

  // 3. screencast 开启时 pointer / key_event 不阻塞额外 screenshot 轮询
  await manager.handleRemoteInput({
    threadId: "th-chrome",
    input: { kind: "pointer", action: "down", x: 120, y: 240, button: "left", clickCount: 1 },
  });
  await manager.handleRemoteInput({
    threadId: "th-chrome",
    input: { kind: "pointer", action: "up", x: 120, y: 240, button: "left", clickCount: 1 },
  });
  await manager.handleRemoteInput({
    threadId: "th-chrome",
    input: { kind: "key_event", action: "down", key: "a", modifiers: 2 },
  });
  assert.equal(screenshotCalls, shotsBeforeInteractive);
  assert.deepEqual(pointerCalls, [
    { action: "down", x: 120, y: 240 },
    { action: "up", x: 120, y: 240 },
  ]);
  assert.deepEqual(keyCalls, [{ action: "down", key: "a", modifiers: 2 }]);

  // 4. 自适应视口 resize（含缩放与移动端预设） / forward / takeover / close
  const resizeRes = await manager.handleRemoteInput({
    threadId: "th-chrome",
    input: { kind: "resize", width: 1280, height: 1723, deviceScaleFactor: 1, mobile: false },
  });
  assert.equal(resizeRes.ok, true);
  assert.deepEqual(viewportCalls[viewportCalls.length - 1], { width: 1280, height: 1723, deviceScaleFactor: 1, mobile: false });
  assert.equal(snapshots[snapshots.length - 1]?.viewportWidth, 1280);
  assert.equal(snapshots[snapshots.length - 1]?.viewportHeight, 1723);

  const phoneResizeRes = await manager.handleRemoteInput({
    threadId: "th-chrome",
    input: { kind: "resize", width: 390, height: 844, deviceScaleFactor: 0.75, mobile: true },
  });
  assert.equal(phoneResizeRes.ok, true);
  assert.deepEqual(viewportCalls[viewportCalls.length - 1], { width: 390, height: 844, deviceScaleFactor: 0.75, mobile: true });

  await manager.handleRemoteInput({ threadId: "th-chrome", input: { kind: "forward" } });
  assert.equal(forwardCalls, 1);

  await manager.handleRemoteInput({ threadId: "th-chrome", input: { kind: "takeover", active: true } });
  assert.equal(snapshots[snapshots.length - 1]?.userTakeover, true);

  const closeAllRes = await manager.handleRemoteInput({ threadId: "th-chrome", input: { kind: "close" } });
  assert.equal(closeAllRes.ok, true);
  const closedSnap = snapshots[snapshots.length - 1];
  assert.equal(closedSnap?.status, "cancelled");
  assert.equal(closedSnap?.tabs?.length, 0);
  assert.equal(closedSnap?.frameDataUrl, undefined);

  await manager.disposeAll();
});

test("worktree-sandbox 可创建、列举、移除隔离 Git Worktree 并拒绝非法名称", () => {
  const base = mkdtempSync(join(tmpdir(), "aster-wt-test-"));
  const repo = join(base, "demo-repo");
  try {
    execFileSync("git", ["init", repo], { windowsHide: true, stdio: "ignore" });
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"], { windowsHide: true });
    execFileSync("git", ["-C", repo, "config", "user.name", "Tester"], { windowsHide: true });
    writeFileSync(join(repo, "README.md"), "# demo\n", "utf8");
    execFileSync("git", ["-C", repo, "add", "."], { windowsHide: true });
    execFileSync("git", ["-C", repo, "commit", "-m", "init"], { windowsHide: true, stdio: "ignore" });

    assert.equal(createIsolatedWorktree(repo, "!!!").ok, false);
    const created = createIsolatedWorktree(repo, "alpha");
    assert.equal(created.ok, true);
    assert.ok(created.worktree?.managed);

    const listed = listWorktrees(repo);
    assert.equal(listed.ok, true);
    assert.equal(listed.worktrees.some((w) => w.managed && w.branch === "aster/lane-alpha"), true);

    assert.equal(removeIsolatedWorktree(repo, repo).ok, false);
    const removed = removeIsolatedWorktree(repo, created.worktree!.path);
    assert.equal(removed.ok, true);
  } finally {
    try { rmSync(managedWorktreeRoot(repo), { recursive: true, force: true }); } catch { /* ignore */ }
    rmSync(base, { recursive: true, force: true });
  }
});

test("vault-bridge 仅只读探测 Bitwarden CLI 状态，不导出任何明文密钥", () => {
  assert.equal(probeBitwardenVaultStatus(() => '{"status":"unlocked"}').status, "unlocked");
  assert.equal(probeBitwardenVaultStatus(() => '{"status":"locked"}').status, "locked");
  assert.equal(probeBitwardenVaultStatus(() => '{"status":"unauthenticated"}').status, "unauthenticated");
  const missing = probeBitwardenVaultStatus(() => {
    const err = new Error("spawn bw ENOENT") as Error & { code?: string };
    err.code = "ENOENT";
    throw err;
  });
  assert.equal(missing.installed, false);
  assert.equal(missing.status, "uninstalled");
});
