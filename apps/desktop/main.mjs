import { installWorkbench } from "./workbench.mjs";
import { createQuickCaptureController } from "./quick-capture.mjs";
import { app, BrowserWindow, clipboard, dialog, globalShortcut, ipcMain, Menu, nativeImage, nativeTheme, Notification, powerMonitor, powerSaveBlocker, safeStorage, screen, session, shell, Tray, utilityProcess } from "electron";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createDesktopApiKeyStore } from "./api-keys.mjs";
import { createDesktopDueTicker } from "./due-ticker.mjs";
import { createLiveIslandController } from "./live-island.mjs";
import { createDesktopUpdater } from "./updater.mjs";
import { grantRoomWorkspace, isRoomWorkspaceId } from "./room-workspaces.mjs";
import {
  DesktopConfigError,
  daemonUrl,
  isAllowedLocalPage,
  isTrustedPage,
  isTrustedSender,
  parseDesktopPreferences,
  parseDesktopSettings,
  preflightRemote,
  requireDaemonToken,
  resolveRemoteOrigin,
  writeDesktopPreferences,
  writeWorkspaceSetting,
} from "./remote-config.mjs";

app.setName("Zoo World");
app.setAppUserModelId("com.zooworld.personal-agent");
const smokeDirectory = process.env.ASTER_DESKTOP_SMOKE_DIR;
if (smokeDirectory) { mkdirSync(smokeDirectory, { recursive: true }); app.setPath("userData", resolve(smokeDirectory)); }
const dataDirectory = app.getPath("userData");
mkdirSync(dataDirectory, { recursive: true });
if (!smokeDirectory && !existsSync(join(dataDirectory, "state")) && !existsSync(join(dataDirectory, "settings.json"))) {
  for (const legacyName of ["Asterisk", "Aster"]) {
    const legacyDataDirectory = join(app.getPath("appData"), legacyName);
    if (!existsSync(legacyDataDirectory)) continue;
    for (const entry of ["settings.json", "api-keys.v1.json", "state", "workspace"]) {
      const from = join(legacyDataDirectory, entry);
      const to = join(dataDirectory, entry);
      if (existsSync(from) && !existsSync(to)) {
        try { cpSync(from, to, { recursive: true, force: false }); } catch { /* 保留兼容，忽略只读或占用失败 */ }
      }
    }
    if (existsSync(join(dataDirectory, "state")) || existsSync(join(dataDirectory, "settings.json"))) break;
  }
}
const settingsPath = join(dataDirectory, "settings.json");
const here = dirname(fileURLToPath(import.meta.url));
const bundleDirectory = join(app.getAppPath(), "dist-desktop");
const allowLoopbackHttp = process.env.ASTER_REMOTE_ALLOW_LOOPBACK_HTTP === "1";
const apiKeyStore = createDesktopApiKeyStore({ dataDirectory, safeStorage });

let window;
let mainWindowIcon = null;
let tray = null;
let mode = "local";
let workspace = join(dataDirectory, "workspace");
let desktopPrefs = { minimizeToTray: true, autoStart: false, floatingIsland: true };
let liveIsland = null;
let dueTicker = null;
let remoteOrigin = null;
let expectedOrigin = null;
let configError = null;
let legacySecretPaths = [];
let service;
let daemon;
let daemonReady = false;
let localSessionCookie = null;
let localStateKey = null;
let stopping = false;
let quitting = false;
let restarting = false;
let updateInstalling = false;
let desktopUpdater;
let tunnelProcess = null;
let tunnelStopRequested = false;
let tunnelStatus = { status: "idle", provider: "cloudflared", available: false };
const secretValues = new Set();
// windowOpenRequests/windowOpenExternal 记录弹窗策略实际执行与放行次数；
// 冒烟测试据此证明策略没有被跳过，而不是只看最终零动作。
const actionCounts = {
  chooseWorkspace: 0,
  openDataDirectory: 0,
  restart: 0,
  openExternal: 0,
  windowOpenRequests: 0,
  windowOpenExternal: 0,
};

function redact(value) {
  let text = String(value ?? "");
  for (const secret of secretValues) {
    if (secret) text = text.split(secret).join("[redacted]");
  }
  return text;
}
function log(line) { appendFileSync(join(dataDirectory, "desktop.log"), `[${new Date().toISOString()}] ${redact(line)}\n`); }
function hostOf(origin) {
  try { return new URL(origin).host; } catch { return "配置错误"; }
}
function windowTitle(failed = false) {
  if (mode === "remote") return `Zoo World — 远端 ${hostOf(remoteOrigin)}`;
  if (failed && !expectedOrigin) return "Zoo World — 配置错误";
  return "Zoo World — 本地";
}

async function fetchLocalApiProfiles() {
  if (mode !== "local" || !expectedOrigin || !localSessionCookie) {
    throw new Error("本地会话尚未就绪，无法读取 API 配置");
  }
  const response = await fetch(`${expectedOrigin}/api/api-profiles`, {
    method: "GET",
    headers: {
      accept: "application/json",
      cookie: `aster_session=${localSessionCookie}`,
    },
    redirect: "error",
  });
  if (!response.ok) {
    throw new Error(`读取本地 API 配置失败（HTTP ${response.status}）`);
  }
  const payload = await response.json();
  if (!payload || typeof payload.workerInstanceId !== "string" || !Array.isArray(payload.profiles)) {
    throw new Error("本地 API 配置响应格式无效");
  }
  return {
    workerInstanceId: payload.workerInstanceId,
    profiles: payload.profiles,
  };
}

async function syncDesktopApiKeysToDaemon() {
  if (mode !== "local" || !expectedOrigin || !localSessionCookie || !localStateKey) {
    return apiKeyStore.getStatus({ stateKey: localStateKey ?? "", workerInstanceId: "", profiles: [] });
  }
  const { workerInstanceId, profiles } = await fetchLocalApiProfiles();
  const payload = await apiKeyStore.buildSyncPayload({
    stateKey: localStateKey,
    workerInstanceId,
    profiles,
  });
  if (daemon && daemonReady) {
    daemon.postMessage({
      type: "api.keys.sync",
      stateKey: localStateKey,
      workerInstanceId,
      bindings: payload.bindings,
    });
  }
  return {
    available: payload.available,
    ...(payload.unavailableReason ? { unavailableReason: payload.unavailableReason } : {}),
    statusByProfile: payload.statusByProfile,
  };
}

function reloadConfig() {
  configError = null;
  legacySecretPaths = [];
  let parsed = {};
  try {
    const raw = existsSync(settingsPath) ? readFileSync(settingsPath, "utf8") : "{}";
    try { parsed = JSON.parse(raw); }
    catch { throw new DesktopConfigError("SETTINGS_INVALID", "settings.json 无法解析，请修复后再启动。"); }
    const settings = parseDesktopSettings(parsed);
    desktopPrefs = parseDesktopPreferences(parsed);
    mode = settings.mode;
    workspace = settings.workspace ?? join(dataDirectory, "workspace");
    legacySecretPaths = settings.legacySecretPaths;
    if (legacySecretPaths.length > 0) {
      log(`settings.json 含有不支持的秘密字段（${legacySecretPaths.join("、")}）；不会读取、输出或再次写回，请人工清理并轮换相关密钥。`);
    }
    remoteOrigin = null;
    if (mode === "remote") {
      remoteOrigin = resolveRemoteOrigin(settings, process.env, { allowLoopbackHttp });
    }
  } catch (error) {
    configError = error instanceof DesktopConfigError
      ? error
      : new DesktopConfigError("SETTINGS_INVALID", "读取桌面配置失败。");
    remoteOrigin = null;
  }
  window?.setTitle(windowTitle());
}

function childEnvironment(extra, strip = []) {
  const environment = { ...process.env, ...extra };
  for (const key of ["ASTER_DESKTOP_SMOKE_DIR", "ASTER_REMOTE_DAEMON_TOKEN", "ASTER_REMOTE_ORIGIN", "ASTER_REMOTE_ALLOW_LOOPBACK_HTTP", ...strip]) {
    delete environment[key];
  }
  return environment;
}
function launch(file, env, strip) {
  const child = utilityProcess.fork(file, [], { env: childEnvironment(env, strip), stdio: "pipe", serviceName: file.endsWith("daemon.mjs") ? "Zoo World Agent" : "Zoo World Storage" });
  // Runtime output never includes pairing tokens. Do not log process environment or ACP stderr.
  child.stdout?.on("data", (chunk) => log(String(chunk).trim()));
  child.stderr?.on("data", () => log("子服务报告错误；请检查 OpenCode 安装与运行时版本。"));
  child.on("exit", (code) => {
    if (!stopping && !quitting) {
      log(`${mode === "remote" ? "执行端" : "本地服务"}已退出：${code}`);
      if (!smokeDirectory) void dialog.showMessageBox(window, {
        type: "error",
        title: mode === "remote" ? "Zoo World 执行端已停止" : "Zoo World 本地服务已停止",
        message: mode === "remote" ? "远端执行端已断开，请使用菜单重新连接。" : "本地服务意外退出，请使用菜单或侧栏重启本地服务。",
      });
    }
  });
  return child;
}
async function stopChild(child, requireExit = false) {
  if (!child?.pid) return;
  await new Promise((resolveExit, reject) => {
    let timer;
    const exited = () => { clearTimeout(timer); resolveExit(); };
    child.once("exit", exited);
    timer = setTimeout(() => {
      if (!requireExit) { child.kill(); resolveExit(); return; }
      // During an upgrade prefer failing closed over overwriting files held by a live daemon.
      child.removeListener("exit", exited);
      reject(new Error("执行端未确认退出"));
    }, 6000);
    try { child.postMessage({ type: "shutdown" }); }
    catch (error) { clearTimeout(timer); child.removeListener("exit", exited); reject(error); }
  });
}
function proxyEnvOverrides() {
  const overrides = {};
  if (desktopPrefs.httpProxy) {
    overrides.HTTP_PROXY = desktopPrefs.httpProxy;
    overrides.http_proxy = desktopPrefs.httpProxy;
  }
  if (desktopPrefs.httpsProxy) {
    overrides.HTTPS_PROXY = desktopPrefs.httpsProxy;
    overrides.https_proxy = desktopPrefs.httpsProxy;
  }
  if (desktopPrefs.noProxy) {
    overrides.NO_PROXY = desktopPrefs.noProxy;
    overrides.no_proxy = desktopPrefs.noProxy;
  }
  return overrides;
}

let cloudflaredAvailableCache = null;

function probeCliVersion(command, args, timeoutMs = 3000) {
  return new Promise((resolveProbe) => {
    let settled = false;
    let out = "";
    let child;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveProbe({ ok, version: ok ? (out.trim().split(/\r?\n/)[0] ?? "") : "" });
    };
    const timer = setTimeout(() => {
      try { child?.kill(); } catch { /* ignore timeout cleanup */ }
      finish(false);
    }, timeoutMs);
    try {
      child = spawn(command, args, {
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      finish(false);
      return;
    }
    child.stdout?.on("data", (chunk) => {
      if (out.length < 1024) out += String(chunk ?? "");
    });
    child.on("error", () => finish(false));
    child.on("exit", (code) => finish(code === 0));
  });
}

async function probeCloudflared(force = false) {
  if (!force && cloudflaredAvailableCache !== null) return cloudflaredAvailableCache;
  const { ok } = await probeCliVersion("cloudflared", ["--version"], 2500);
  cloudflaredAvailableCache = ok;
  return ok;
}

function stopQuickTunnel() {
  tunnelStopRequested = true;
  if (tunnelProcess && !tunnelProcess.killed) {
    try { tunnelProcess.kill(); } catch { /* 忽略结束异常 */ }
  }
  tunnelProcess = null;
  tunnelStatus = {
    status: "idle",
    provider: "cloudflared",
    available: Boolean(cloudflaredAvailableCache),
  };
  return tunnelStatus;
}

async function startQuickTunnel() {
  if (mode !== "local" || !expectedOrigin) {
    return {
      status: "error",
      provider: "cloudflared",
      available: await probeCloudflared(),
      error: "仅桌面本地模式支持发起内网快速隧道。",
    };
  }
  if (tunnelProcess && tunnelStatus.status === "running" && tunnelStatus.publicUrl) {
    return tunnelStatus;
  }
  const available = await probeCloudflared();
  if (!available) {
    tunnelStatus = {
      status: "error",
      provider: "cloudflared",
      available: false,
      error: "本机未检测到 cloudflared。请先安装：winget install Cloudflare.cloudflared（Windows）或 brew install cloudflared（macOS），然后重试。",
    };
    return tunnelStatus;
  }
  stopQuickTunnel();
  tunnelStopRequested = false;
  tunnelStatus = { status: "starting", provider: "cloudflared", available: true };
  return new Promise((resolveTunnel) => {
    let settled = false;
    let outputTail = "";
    const finish = (nextStatus) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      tunnelStatus = nextStatus;
      resolveTunnel(nextStatus);
    };
    let child;
    try {
      child = spawn("cloudflared", ["tunnel", "--no-autoupdate", "--url", expectedOrigin], {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, ...proxyEnvOverrides() },
      });
    } catch (error) {
      finish({
        status: "error",
        provider: "cloudflared",
        available: true,
        error: `无法启动 cloudflared：${error instanceof Error ? error.message : String(error)}`,
      });
      return;
    }
    tunnelProcess = child;
    const onChunk = (chunk) => {
      const text = String(chunk ?? "");
      outputTail = `${outputTail}${text}`.slice(-4000);
      const match = outputTail.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
      if (match && !settled) {
        finish({
          status: "running",
          provider: "cloudflared",
          available: true,
          publicUrl: match[0].toLowerCase(),
          startedAt: Date.now(),
        });
      }
    };
    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);
    child.on("error", (error) => {
      if (tunnelProcess === child) tunnelProcess = null;
      finish({
        status: "error",
        provider: "cloudflared",
        available: true,
        error: `隧道启动失败：${error.message}`,
      });
    });
    child.on("exit", (code) => {
      if (tunnelProcess === child) tunnelProcess = null;
      const reason = outputTail.trim().split(/\r?\n/).slice(-2).join(" ").slice(0, 200);
      if (!settled) {
        finish({
          status: tunnelStopRequested ? "idle" : "error",
          provider: "cloudflared",
          available: true,
          ...(tunnelStopRequested ? {} : { error: `cloudflared 已退出（code ${code ?? "null"}）${reason ? `：${reason}` : ""}` }),
        });
      } else if (!tunnelStopRequested) {
        tunnelStatus = {
          status: "error",
          provider: "cloudflared",
          available: true,
          error: `隧道连接已断开（code ${code ?? "null"}）`,
        };
      }
    });
    const timer = setTimeout(() => {
      if (!settled) {
        stopQuickTunnel();
        finish({
          status: "error",
          provider: "cloudflared",
          available: true,
          error: "等待 trycloudflare.com 临时域名超时（15 秒），请检查代理或网络连通性。",
        });
      }
    }, 15_000);
    timer.unref();
  });
}

async function stopServices({ requireExit = false } = {}) {
  stopping = true;
  daemonReady = false;
  dueTicker?.stop();
  localSessionCookie = null;
  localStateKey = null;
  liveIsland?.stopStream();
  stopQuickTunnel();
  await stopChild(daemon, requireExit); daemon = undefined;
  await stopChild(service, requireExit); service = undefined;
  expectedOrigin = null;
}

async function startLocal() {
  stopping = false;
  daemonReady = false;
  mkdirSync(workspace, { recursive: true });
  if (!existsSync(join(bundleDirectory, "worker.mjs"))) throw new DesktopConfigError("BUILD_MISSING", "缺少桌面构建产物，请先运行 npm run build:desktop。");
  const userToken = randomBytes(32).toString("hex");
  const daemonToken = randomBytes(32).toString("hex");
  secretValues.add(userToken); secretValues.add(daemonToken);
  const workspaceKey = createHash("sha256").update(process.platform === "win32" ? workspace.toLowerCase() : workspace).digest("hex").slice(0, 24);
  const legacyStateDir = join(dataDirectory, "state", workspaceKey);
  const defaultStateDir = join(dataDirectory, "state", "default");
  if (!existsSync(defaultStateDir) && existsSync(legacyStateDir)) {
    try {
      cpSync(legacyStateDir, defaultStateDir, { recursive: true });
    } catch (error) {
      log(`迁移旧工作区状态目录失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  localStateKey = "default";
  service = launch(join(here, "service.mjs"), {
    ...proxyEnvOverrides(),
    ASTER_BUNDLE_DIR: bundleDirectory,
    ASTER_DATA_DIR: dataDirectory,
    ASTER_STATE_DIR: defaultStateDir,
    ASTER_USER_TOKEN: userToken,
    DAEMON_TOKEN: daemonToken,
  });
  const localOrigin = await new Promise((resolveOrigin, rejectOrigin) => {
    const timer = setTimeout(() => rejectOrigin(new Error("本地存储服务启动超时")), 30000);
    const onExit = () => { clearTimeout(timer); rejectOrigin(new Error("本地存储服务启动失败")); };
    service.once("exit", onExit);
    service.on("message", (message) => {
      if (message?.type === "ready") {
        clearTimeout(timer);
        service?.off("exit", onExit);
        resolveOrigin(message.origin);
      }
    });
  });
  const login = await fetch(`${localOrigin}/api/session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: userToken }) });
  if (!login.ok) throw new Error(`无法建立本地登录会话（HTTP ${login.status}）：${(await login.text()).slice(0, 200)}`);
  const value = login.headers.get("set-cookie")?.match(/^aster_session=([^;]+)/)?.[1];
  if (!value) throw new Error("本地登录会话缺失");
  secretValues.add(value);
  localSessionCookie = value;
  expectedOrigin = localOrigin;
  await session.defaultSession.cookies.set({ url: localOrigin, name: "aster_session", value, httpOnly: true, sameSite: "strict", expirationDate: Date.now() / 1000 + 604800 });
  // Only opaque pairing credentials go to local child processes; OpenCode auth remains local.
  daemon = launch(join(bundleDirectory, "daemon.mjs"), {
    ...proxyEnvOverrides(),
    ASTER_WORKSPACE: workspace,
    ASTER_DATA_DIR: dataDirectory,
    CLOUD_URL: `${localOrigin.replace("http:", "ws:")}/api/daemon/connect`,
    DAEMON_TOKEN: daemonToken,
    ASTER_DESKTOP_CHILD: "1",
  });
  daemon.on("message", (message) => {
    if (message?.type === "daemon.ready") {
      daemonReady = true;
      void dueTicker?.triggerCatchup("daemon_ready");
      void syncDesktopApiKeysToDaemon().catch((error) => {
        log(`同步本地 API 密钥到执行端失败：${error instanceof Error ? error.message : String(error)}`);
      });
    }
  });
  window.setTitle(windowTitle());
  liveIsland?.bindWorker({ origin: localOrigin, cookie: value });
  dueTicker?.start();
  if (!smokeDirectory && desktopPrefs.floatingIsland !== false) {
    liveIsland?.show();
  }
  await window.loadURL(localOrigin);
}

async function loadHealthContract() {
  const contractUrl = new URL("../../dist-desktop/protocol-health.mjs", import.meta.url);
  if (!existsSync(fileURLToPath(contractUrl))) {
    throw new DesktopConfigError("BUILD_MISSING", "缺少桌面健康协议合同，请先运行 npm run build:desktop。");
  }
  return import(contractUrl.href);
}

async function startRemote() {
  stopping = false;
  daemonReady = false;
  localSessionCookie = null;
  localStateKey = null;
  const contract = await loadHealthContract();
  // 先从本机环境取密钥；不写入 settings、URL、DOM 或日志。
  const daemonToken = requireDaemonToken(process.env.ASTER_REMOTE_DAEMON_TOKEN);
  secretValues.add(daemonToken);
  if (!remoteOrigin) throw new DesktopConfigError("REMOTE_ORIGIN_MISSING", "远端模式缺少 remoteOrigin 配置。");
  const timeoutMs = Number(process.env.ASTER_REMOTE_HEALTH_TIMEOUT_MS);
  await preflightRemote(remoteOrigin, { contract, timeoutMs: Number.isFinite(timeoutMs) && timeoutMs >= 100 && timeoutMs <= 30000 ? timeoutMs : 5000 });
  mkdirSync(workspace, { recursive: true });
  if (!existsSync(join(bundleDirectory, "daemon.mjs"))) throw new DesktopConfigError("BUILD_MISSING", "缺少桌面执行端构建产物，请先运行 npm run build:desktop。");
  // 远端模式不启动本地 Worker、不写本地 state、不建立本地自动登录 Cookie。
  daemon = launch(join(bundleDirectory, "daemon.mjs"), {
    ...proxyEnvOverrides(),
    ASTER_WORKSPACE: workspace,
    ASTER_DATA_DIR: dataDirectory,
    CLOUD_URL: daemonUrl(remoteOrigin),
    DAEMON_TOKEN: daemonToken,
    ASTER_DESKTOP_CHILD: "1",
  });
  expectedOrigin = remoteOrigin;
  window.setTitle(windowTitle());
  await window.loadURL(remoteOrigin);
}

function trustedIslandSender(event) {
  const frame = event.senderFrame;
  const trusted = Boolean(
    liveIsland?.isIslandSender(event.sender) &&
    frame &&
    frame === event.sender.mainFrame &&
    !frame.isDestroyed?.() &&
    isAllowedLocalPage(frame.url, here),
  );
  if (!trusted) throw new Error("不允许的悬浮窗请求");
}

function trustedSender(event, sensitive) {
  if (sensitive && mode === "remote") throw new Error("远端模式不允许本机敏感操作");
  const frame = event.senderFrame;
  const trusted = isTrustedSender({
    senderIsWindow: Boolean(window && event.sender === window.webContents),
    frameIsMainFrame: Boolean(window && frame && frame === window.webContents.mainFrame),
    frameDestroyed: Boolean(!frame || frame.isDestroyed?.()),
    frameUrl: frame?.url,
    expectedOrigin,
  });
  if (!trusted) throw new Error("不允许的桌面请求");
}
function desktopInfo() {
  if (mode === "remote") return { mode, origin: remoteOrigin ?? undefined, version: app.getVersion() };
  return { mode, origin: expectedOrigin ?? undefined, workspace, dataDirectory, version: app.getVersion(), roomDirectoryPicker: true };
}

function getNetworkInfo() {
  const lanAddresses = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const addr of entries ?? []) {
      if (addr.family === "IPv4" && !addr.internal && addr.address) {
        lanAddresses.push(addr.address);
      }
    }
  }
  lanAddresses.sort();
  return {
    mode,
    origin: expectedOrigin ?? remoteOrigin ?? "",
    stateDirectory: join(dataDirectory, "state", "default"),
    lanAddresses,
  };
}

async function runPreflight() {
  const [opencodeProbe, gitProbe] = await Promise.all([
    probeCliVersion("opencode", ["--version"], 3000),
    probeCliVersion("git", ["--version"], 3000),
  ]);
  const opencodeAvailable = opencodeProbe.ok;
  const opencodeVersion = opencodeProbe.version;
  const gitAvailable = gitProbe.ok;
  const gitVersion = gitProbe.version;
  const proxyConfigured = Boolean(
    desktopPrefs.httpProxy
      || desktopPrefs.httpsProxy
      || process.env.HTTPS_PROXY
      || process.env.HTTP_PROXY
      || process.env.https_proxy
      || process.env.http_proxy,
  );
  return {
    mode,
    workspace,
    dataDirectory,
    opencodeAvailable,
    ...(opencodeVersion ? { opencodeVersion } : {}),
    gitAvailable,
    ...(gitVersion ? { gitVersion } : {}),
    proxyConfigured,
    ...(desktopPrefs.httpProxy ? { httpProxy: desktopPrefs.httpProxy } : {}),
    ...(desktopPrefs.httpsProxy ? { httpsProxy: desktopPrefs.httpsProxy } : {}),
    ...(desktopPrefs.noProxy ? { noProxy: desktopPrefs.noProxy } : {}),
  };
}

async function restart() {
  if (restarting || quitting) return;
  restarting = true;
  actionCounts.restart += 1;
  try {
    await window.loadFile(join(here, "start.html"));
    await stopServices();
    reloadConfig();
    if (configError) { await showErrorPage(configError.message, configError.code); return; }
    if (mode === "remote") await startRemote(); else await startLocal();
  } catch (error) {
    await handleStartupFailure(error);
  } finally {
    restarting = false;
  }
}

async function openDataDirectory() {
  actionCounts.openDataDirectory += 1;
  const error = await shell.openPath(dataDirectory);
  if (error) throw new Error("无法打开本机数据目录，请检查目录是否存在或当前用户是否有访问权限。");
}

async function chooseWorkspace(suggestedPath) {
  actionCounts.chooseWorkspace += 1;
  const selected = await dialog.showOpenDialog(window, {
    title: mode === "remote" ? "选择本机工具目录" : "选择 Agent 工作目录",
    defaultPath: typeof suggestedPath === "string" && suggestedPath.trim() && suggestedPath.length <= 1000 && !/[\r\n\0]/.test(suggestedPath)
      ? resolve(workspace, suggestedPath.trim())
      : workspace,
    properties: ["openDirectory", "createDirectory"],
  });
  if (selected.canceled || !selected.filePaths[0]) return false;
  const answer = await dialog.showMessageBox(window, {
    type: "question",
    buttons: ["切换目录", "取消"],
    defaultId: 0,
    cancelId: 1,
    message: mode === "remote" ? "切换本机工具目录会停止并重启本机执行端。" : "切换工作目录会停止当前任务。",
    detail: mode === "remote"
      ? "这个目录只决定本机工具可以访问的位置，不会切换远端会话历史。原目录文件保留。"
      : "这会更改本机执行端的授权范围并重启服务。聊天记录会保留。",
  });
  if (answer.response !== 0) return false;
  const selectedWorkspace = resolve(selected.filePaths[0]);
  try {
    writeWorkspaceSetting(settingsPath, selectedWorkspace);
  } catch (error) {
    await dialog.showMessageBox(window, { type: "error", title: "无法保存工作目录", message: error.message });
    return false;
  }
  workspace = selectedWorkspace;
  await restart();
  return true;
}

function setupNavigation() {
  const allowed = (url) => isTrustedPage(url, expectedOrigin, here);
  // 处理器在 reloadConfig 之前注册，必须在实际弹窗发生时读取当前模式；缺失时按 local 兼容。
  const windowMode = () => (typeof mode === "string" ? mode : "local");
  window.webContents.setWindowOpenHandler(({ url }) => {
    actionCounts.windowOpenRequests += 1;
    // 远端页面不受信任：所有弹窗一律拒绝，且不产生任何宿主打开动作。
    // 本地模式保留既有行为，仅把显式 http(s) 弹窗交给系统浏览器；计数发生在策略之后、副作用之前，
    // 冒烟测试仍走同一条决策路径，只在 shell 边界替换真实调用。
    if (windowMode() !== "remote" && /^https?:/i.test(url)) {
      actionCounts.windowOpenExternal += 1;
      actionCounts.openExternal += 1;
      if (!smokeDirectory) void shell.openExternal(url);
    }
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    const target = typeof url === "string" ? url : event?.url;
    if (!allowed(target)) { event.preventDefault(); log("已阻止离开固定来源的窗口导航。"); }
  });
  window.webContents.on("will-redirect", (event, url, _isInPlace, isMainFrame) => {
    const target = typeof url === "string" ? url : event?.url;
    const mainFrame = typeof isMainFrame === "boolean" ? isMainFrame : event?.isMainFrame;
    if (!allowed(target)) {
      event.preventDefault();
      log(`已阻止${mainFrame === false ? "子 frame" : "主窗口"}的跨源重定向：${String(target)}；期望 ${expectedOrigin ?? "无"}。`);
    }
  });
  window.webContents.on("will-frame-navigate", (event, legacyUrl) => {
    // Electron 45 的首参是带 url/isMainFrame 的事件对象；旧签名的第二个参数仅作兼容。
    const url = event?.url ?? (typeof legacyUrl === "string" ? legacyUrl : "");
    if (!allowed(url)) { event.preventDefault(); log("已阻止跨源子 frame 导航。"); }
  });
  window.webContents.on("did-navigate", (_event, url) => {
    if (!allowed(url)) void showErrorPage("页面被导航到不受信任的来源，已停止加载。", "UNTRUSTED_NAVIGATION");
  });
  // A local microphone request needs an explicit, per-use native confirmation.
  let microphoneGranted = false;
  const ownPage = (contents, url) => {
    try { return mode === "local" && contents === window?.webContents && new URL(url).origin === expectedOrigin && new URL(contents.getURL()).origin === expectedOrigin; }
    catch { return false; }
  };
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    if (permission !== "media" || !details.isMainFrame || !ownPage(contents, details.requestingUrl) ||
        details.mediaTypes?.length !== 1 || details.mediaTypes[0] !== "audio") return callback(false);
    void dialog.showMessageBox(window, { type: "question", message: "允许 Zoo World 使用麦克风录音？", buttons: ["取消", "允许"], defaultId: 0, cancelId: 0 })
      .then(({ response }) => {
        microphoneGranted = response === 1 && ownPage(contents, details.requestingUrl);
        callback(microphoneGranted);
      }, () => callback(false));
  });
  session.defaultSession.setPermissionCheckHandler((contents, permission, origin, details) =>
    microphoneGranted && permission === "media" && details.mediaType === "audio" && ownPage(contents, origin));
}

async function showErrorPage(message, code = "STARTUP_FAILED") {
  const safe = redact(message);
  log(`启动失败 ${code}：${safe}`);
  window.setTitle(windowTitle(true));
  try {
    await window.loadFile(join(here, "error.html"), { query: { message: safe, code } });
  } catch (error) {
    log(`错误页加载失败：${error.message}`);
  }
}
function writeSmokeFailure(error) {
  if (!smokeDirectory) return;
  const message = redact(error?.message ?? "启动失败");
  writeFileSync(join(dataDirectory, "result.json"), JSON.stringify({
    ok: false,
    error: message,
    code: error?.code ?? "STARTUP_FAILED",
    mode,
    origin: remoteOrigin ?? undefined,
    pids: { main: process.pid, service: service?.pid ?? null, daemon: daemon?.pid ?? null },
    actionCounts,
  }, null, 2));
}
async function handleStartupFailure(error) {
  const safe = redact(error?.message ?? "启动失败");
  const code = error?.code ?? "STARTUP_FAILED";
  await stopServices();
  if (smokeDirectory) { writeSmokeFailure(error); app.quit(); return; }
  if (mode === "remote" || configError) { await showErrorPage(safe, code); return; }
  log(safe);
  await dialog.showMessageBox(window, {
    type: "error",
    title: "Zoo World 启动失败",
    message: "无法启动本地工作空间",
    detail: `${safe}\n请确认已安装 OpenCode CLI。日志位于：${dataDirectory}`,
  });
  app.quit();
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  function applyAutoStartSetting(enabled) {
    if (smokeDirectory) return;
    try {
      app.setLoginItemSettings({
        openAtLogin: Boolean(enabled),
        args: enabled ? ["--hidden"] : [],
      });
    } catch {
      // 部分 Linux/开发构建环境不支持登录项设置，忽略即可。
    }
  }

  function resolveAssetIcon(candidates) {
    for (const filename of candidates) {
      const candidatePath = join(here, "assets", filename);
      if (!existsSync(candidatePath)) continue;
      const image = nativeImage.createFromPath(candidatePath);
      if (!image.isEmpty()) return image;
    }
    return null;
  }

  function createTrayIcon() {
    const trayImage = resolveAssetIcon(["tray.png", "icon.png"]);
    if (trayImage) return trayImage;
    const size = 16;
    const buffer = Buffer.alloc(size * size * 4);
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const dx = x - 7.5;
        const dy = y - 7.5;
        const dist = Math.sqrt(dx * dx + dy * dy);
        const idx = (y * size + x) * 4;
        if (dist <= 6.8) {
          // BGRA fallback: warm amber badge with cream inner core
          buffer[idx] = dist <= 2.8 ? 248 : 11;
          buffer[idx + 1] = dist <= 2.8 ? 253 : 158;
          buffer[idx + 2] = dist <= 2.8 ? 255 : 245;
          buffer[idx + 3] = 255;
        }
      }
    }
    return nativeImage.createFromBitmap(buffer, { width: size, height: size });
  }

  function showMainWindow() {
    if (!window) return;
    if (mainWindowIcon && process.platform === "win32") window.setIcon(mainWindowIcon);
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  }

  async function confirmUpdateInstall(version) {
    if (restarting || quitting || stopping) return false;
    const active = mode === "local" && ((liveIsland?.getState()?.activeCount ?? 0) > 0 || (liveIsland?.getState()?.pendingApprovals ?? 0) > 0);
    if (active) {
      await dialog.showMessageBox(window, { type: "info", title: "稍后更新", message: "仍有任务运行或等待审批，请处理完毕后再更新。" });
      return false;
    }
    const result = await dialog.showMessageBox(window, {
      type: "question", title: "安装 Zoo World 更新", message: `立即安装 v${version}？`,
      detail: "客户端将停止本机执行服务并重启。请先确认所有会话任务已完成，未保存的执行进度可能中断。聊天、设置与记忆数据不会由安装程序清除。",
      buttons: ["稍后", "安装并重启"], defaultId: 0, cancelId: 0,
    });
    return result.response === 1;
  }

  async function showUpdateDialog() {
    if (!desktopUpdater || quitting) return;
    let state = desktopUpdater.status();
    if (!["available", "downloading", "downloaded", "installing"].includes(state.phase)) state = await desktopUpdater.check();
    if (state.phase === "downloaded") { await desktopUpdater.install(confirmUpdateInstall); return; }
    if (state.phase === "available") {
      const answer = await dialog.showMessageBox(window, {
        type: "info", title: "发现 Zoo World 新版本", message: `v${state.version} 已发布（当前 v${state.currentVersion}）`,
        detail: "仅下载更新，不会立即重启。下载完成后可以在此菜单安装。",
        buttons: ["稍后", "下载更新"], defaultId: 1, cancelId: 0,
      });
      if (answer.response === 1) {
        const result = await desktopUpdater.download();
        if (result.phase === "downloaded") await desktopUpdater.install(confirmUpdateInstall);
        else if (result.error) await dialog.showMessageBox(window, { type: "warning", message: result.error });
      }
      return;
    }
    const message = state.phase === "current" ? `当前 v${state.currentVersion} 已是最新版本。`
      : state.phase === "unsupported" ? "当前为源码或不含更新配置的免安装版，请先安装正式 Windows 安装包。"
      : state.phase === "downloading" ? `正在下载更新（${Math.round(state.percent ?? 0)}%）`
      : state.error ?? "更新检查正在进行。";
    await dialog.showMessageBox(window, { title: "Zoo World 软件更新", message });
  }

  function setupTray() {
    if (smokeDirectory || tray) return;
    try {
      tray = new Tray(createTrayIcon());
      tray.setToolTip("Zoo World");
      tray.setContextMenu(Menu.buildFromTemplate([
        { label: "打开 Zoo World", click: () => showMainWindow() },
        { label: "显示 / 隐藏灵动悬浮窗", click: () => { if (mode === "local") liveIsland?.toggle(); } },
        { label: "重启本地服务", click: () => void restart() },
        { label: "检查软件更新…", click: () => void showUpdateDialog() },
        { type: "separator" },
        { label: "退出 Zoo World", click: () => { quitting = true; app.quit(); } },
      ]));
      tray.on("click", () => showMainWindow());
      tray.on("double-click", () => showMainWindow());
    } catch (error) {
      log(`初始化系统托盘失败：${error instanceof Error ? error.message : String(error)}`);
      tray = null;
    }
  }

  app.on("second-instance", () => showMainWindow());
  app.whenReady().then(async () => {
    nativeTheme.themeSource = "system";
    const startHidden = process.argv.includes("--hidden");
    const windowIcon = resolveAssetIcon(process.platform === "win32" ? ["icon.ico", "icon.png"] : ["icon.png", "icon.ico"]);
    mainWindowIcon = windowIcon;
    window = new BrowserWindow({
      width: 1280, height: 860, minWidth: 760, minHeight: 560,
      title: "Zoo World", backgroundColor: "#fff9e9", show: false, autoHideMenuBar: true,
      ...(windowIcon ? { icon: windowIcon } : {}),
      webPreferences: { preload: join(here, "preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
    });
    desktopUpdater = createDesktopUpdater({
      currentVersion: app.getVersion(),
      supported: !smokeDirectory && app.isPackaged && process.platform === "win32" && existsSync(join(process.resourcesPath, "app-update.yml")),
      load: async () => {
        const mod = await import("electron-updater");
        return mod.autoUpdater ?? mod.default.autoUpdater;
      },
      notify: (version) => {
        if (!Notification.isSupported()) return;
        const notice = new Notification({ title: "Zoo World 有新版本", body: `v${version} 已发布，点击查看更新。` });
        notice.on("click", () => { showMainWindow(); void showUpdateDialog(); });
        notice.show();
      },
      prepareInstall: async () => {
        if (restarting || quitting || stopping || (mode === "local" && ((liveIsland?.getState()?.activeCount ?? 0) > 0 || (liveIsland?.getState()?.pendingApprovals ?? 0) > 0))) return false;
        try {
          await stopServices({ requireExit: true });
          quitting = true;
          updateInstalling = true;
          return true;
        } catch (error) {
          log(`Update shutdown blocked: ${error.message}`);
          await restart();
          return false;
        }
      },
      recoverInstall: async () => { updateInstalling = false; quitting = false; await restart(); },
      log,
    });
    dueTicker = createDesktopDueTicker({
      getOrigin: () => expectedOrigin,
      getCookie: () => localSessionCookie,
      powerSaveBlocker,
      NotificationCtor: smokeDirectory ? null : Notification,
      onOpenThread: (threadId) => {
        showMainWindow();
        if (threadId && window && !window.isDestroyed()) {
          window.webContents.send("aster:open-thread", { threadId });
        }
      },
      log,
    });
    liveIsland = createLiveIslandController({
      BrowserWindow,
      screen,
      here,
      icon: windowIcon,
      onOpenMain: () => showMainWindow(),
      onBootstrapSummary: (summary) => {
        dueTicker?.updateKeepAwake({ activeCount: summary.activeCount, nextDueAt: summary.nextDueAt });
      },
      onAttentionNotify: (payload) => {
        if (window && !window.isDestroyed() && window.isFocused() && payload?.level === "info") return;
        dueTicker?.notifyAttention({
          key: payload?.key || `${payload?.routineId || payload?.threadId || ""}:${payload?.title || ""}`,
          title: payload?.title || "Zoo World",
          body: payload?.body || "",
          threadId: payload?.threadId,
        });
      },
      log,
    });
    setupNavigation();
    window.once("ready-to-show", () => { if (!smokeDirectory && !startHidden) window.show(); });
    window.on("close", (event) => {
      if (!quitting && !smokeDirectory && desktopPrefs.minimizeToTray && tray) {
        event.preventDefault();
        window.hide();
      }
    });
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      {
        label: "Zoo World",
        submenu: [
          { label: "选择本机工具目录…", click: () => void chooseWorkspace() },
          { label: "打开本机数据目录", click: () => {
            void openDataDirectory().catch(() => dialog.showErrorBox("无法打开本机数据目录", "请检查目录是否存在，以及当前用户是否有访问权限。"));
          } },
          { type: "separator" },
          { label: "重新连接或重启服务", click: () => void restart() },
          { label: "检查软件更新…", click: () => void showUpdateDialog() },
          { role: "quit", label: "退出 Zoo World" },
        ],
      },
      { label: "编辑", submenu: [{ role: "undo" }, { role: "redo" }, { type: "separator" }, { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }] },
      { label: "显示", submenu: [{ role: "resetZoom" , label: "实际大小" }, { role: "zoomIn", label: "放大" }, { role: "zoomOut", label: "缩小" }, { role: "togglefullscreen", label: "全屏" }] },
    ]));
    installWorkbench({ipcMain, trustedSender, dialog, getMode: () => mode, Notification});
    const quickCapture = createQuickCaptureController({
      globalShortcut,
      clipboard,
      showMainWindow: () => {
        if (!window || window.isDestroyed()) return;
        if (window.isMinimized()) window.restore();
        window.show();
        window.focus();
      },
      onCapture: (payload) => {
        if (window && !window.isDestroyed()) window.webContents.send("aster:quick-capture", payload);
      },
    });
    if (!smokeDirectory) quickCapture.register();
    ipcMain.handle("aster:quick-capture:status", (event) => { trustedSender(event, false); return quickCapture.status(); });
    ipcMain.handle("aster:quick-capture:trigger", (event, input = {}) => {
      trustedSender(event, true);
      return quickCapture.triggerCapture(input?.intent, input?.text);
    });
    ipcMain.handle("aster:quick-capture:set-shortcut", (event, input = {}) => {
      trustedSender(event, true);
      return quickCapture.register(input?.shortcut);
    });
    ipcMain.handle("aster:quick-capture:consume", (event) => { trustedSender(event, false); return quickCapture.consumePending(); });
    ipcMain.handle("aster:info", (event) => { trustedSender(event, false); return desktopInfo(); });
    ipcMain.handle("aster:update:status", (event) => { trustedSender(event, false); return desktopUpdater.status(); });
    ipcMain.handle("aster:update:check", (event) => { trustedSender(event, false); return desktopUpdater.check(); });
    ipcMain.handle("aster:update:download", (event) => { trustedSender(event, true); return desktopUpdater.download(); });
    ipcMain.handle("aster:update:install", (event) => { trustedSender(event, true); return desktopUpdater.install(confirmUpdateInstall); });
    ipcMain.handle("aster:network-info", (event) => { trustedSender(event, false); return getNetworkInfo(); });
    ipcMain.handle("aster:preflight", async (event) => { trustedSender(event, false); return runPreflight(); });
    ipcMain.handle("aster:pick-directory", async (event, defaultPath) => {
      trustedSender(event, true);
      const selected = await dialog.showOpenDialog(window, {
        title: "选择会话工作目录",
        defaultPath: typeof defaultPath === "string" && defaultPath ? defaultPath : workspace,
        properties: ["openDirectory", "createDirectory"],
      });
      if (selected.canceled || !selected.filePaths[0]) return { canceled: true };
      return { canceled: false, path: resolve(selected.filePaths[0]) };
    });
    ipcMain.handle("aster:pick-room-directory", async (event, roomId, defaultPath) => {
      trustedSender(event, true);
      if (!isRoomWorkspaceId(roomId)) throw new Error("群聊标识无效。");
      const selected = await dialog.showOpenDialog(window, {
        title: "选择此群的工作文件夹",
        defaultPath: typeof defaultPath === "string" && defaultPath
          ? resolve(workspace, defaultPath)
          : workspace,
        properties: ["openDirectory", "createDirectory"],
      });
      if (selected.canceled || !selected.filePaths[0]) return { canceled: true };
      trustedSender(event, true);
      return { canceled: false, path: grantRoomWorkspace(dataDirectory, roomId, selected.filePaths[0]) };
    });
    ipcMain.handle("aster:choose-workspace", (event, suggestedPath) => { trustedSender(event, true); return chooseWorkspace(suggestedPath); });
    ipcMain.handle("aster:open-data", async (event) => { trustedSender(event, true); await openDataDirectory(); });
    ipcMain.handle("aster:restart", async (event) => { trustedSender(event, true); await restart(); });
    ipcMain.handle("aster:acp:set-enabled", async (event, id, enabled) => {
      trustedSender(event, true);
      const engines = ["claude", "codex", "gemini", "copilot", "goose", "qwen", "kimi"];
      if (mode !== "local" || !engines.includes(id) || typeof enabled !== "boolean") throw new Error("无效的本机 ACP 设置");
      if (enabled) {
        const answer = await dialog.showMessageBox(window, {
          type: "warning",
          buttons: ["取消", "启用"],
          defaultId: 0,
          cancelId: 0,
          title: "启用本机 ACP 适配器",
          message: `启用 ${id}？`,
          detail: "适配器使用当前系统账户启动，并读取其自身配置。请仅启用已安装且已设置工具审批策略的可信适配器。",
        });
        if (answer.response !== 1) return false;
        trustedSender(event, true);
      }
      const location = join(dataDirectory, "acp-engines.local.json");
      const stored = existsSync(location) ? JSON.parse(readFileSync(location, "utf8")) : { engines: [] };
      const entries = Array.isArray(stored) ? stored : stored?.engines;
      if (!Array.isArray(entries)) throw new Error("本机 ACP 配置文件格式无效");
      const previous = entries.find((entry) => entry?.id === id);
      const next = [...entries.filter((entry) => entry?.id !== id), { ...previous, id, enabled }];
      const temporary = `${location}.${randomBytes(8).toString("hex")}.tmp`;
      writeFileSync(temporary, JSON.stringify({ version: 1, engines: next }, null, 2), { flag: "wx" });
      renameSync(temporary, location);
      return true;
    });
    ipcMain.handle("aster:preferences:get", (event) => {
      trustedSender(event, false);
      return desktopPrefs;
    });
    ipcMain.handle("aster:preferences:set", (event, patch) => {
      trustedSender(event, true);
      const next = writeDesktopPreferences(settingsPath, patch);
      desktopPrefs = next;
      applyAutoStartSetting(next.autoStart);
      if (mode === "local" && !smokeDirectory) {
        if (next.floatingIsland === false) liveIsland?.hide();
        else if (patch && "floatingIsland" in patch) liveIsland?.show();
      }
      return desktopPrefs;
    });
    ipcMain.handle("aster:island:status", (event) => {
      trustedSender(event, false);
      if (mode !== "local") return { visible: false, expanded: false, daemonOnline: false, activeCount: 0, pendingApprovals: 0 };
      return liveIsland?.getState() ?? { visible: false };
    });
    ipcMain.handle("aster:island:toggle", (event) => {
      trustedSender(event, true);
      return liveIsland?.toggle() ?? false;
    });
    ipcMain.handle("aster:island:set-visible", (event, visible) => {
      trustedSender(event, true);
      if (visible) liveIsland?.show();
      else liveIsland?.hide();
      return Boolean(visible);
    });
    ipcMain.handle("aster:island:state", (event) => {
      trustedIslandSender(event);
      return liveIsland?.getState();
    });
    ipcMain.handle("aster:island:expand", (event, nextExpanded) => {
      trustedIslandSender(event);
      liveIsland?.setExpanded(nextExpanded);
      return Boolean(nextExpanded);
    });
    ipcMain.handle("aster:island:send-prompt", async (event, payload) => {
      trustedIslandSender(event);
      return liveIsland?.sendPrompt(payload);
    });
    ipcMain.handle("aster:island:decide-approval", async (event, payload) => {
      trustedIslandSender(event);
      return liveIsland?.decideApproval(payload);
    });
    ipcMain.handle("aster:island:interrupt", async (event, payload) => {
      trustedIslandSender(event);
      return liveIsland?.interruptTurn(payload);
    });
    ipcMain.handle("aster:island:open-main", (event) => {
      trustedIslandSender(event);
      liveIsland?.openMain();
    });
    ipcMain.handle("aster:island:hide", (event) => {
      trustedIslandSender(event);
      liveIsland?.hide();
    });
    ipcMain.handle("aster:tunnel:status", async (event) => {
      trustedSender(event, false);
      const available = tunnelStatus.available || (await probeCloudflared());
      return { ...tunnelStatus, available };
    });
    ipcMain.handle("aster:tunnel:start", async (event) => {
      trustedSender(event, true);
      return startQuickTunnel();
    });
    ipcMain.handle("aster:tunnel:stop", (event) => {
      trustedSender(event, true);
      return stopQuickTunnel();
    });
    ipcMain.handle("aster:api-keys:list", async (event) => {
      trustedSender(event, true);
      if (mode !== "local") throw new Error("仅桌面本地模式支持本机 API 密钥管理");
      return syncDesktopApiKeysToDaemon();
    });
    ipcMain.handle("aster:api-keys:set", async (event, payload) => {
      trustedSender(event, true);
      if (mode !== "local") throw new Error("仅桌面本地模式支持本机 API 密钥管理");
      if (!localStateKey) throw new Error("本地工作区尚未就绪");
      const profileId = typeof payload?.profileId === "string" ? payload.profileId.trim() : "";
      const apiKey = typeof payload?.apiKey === "string" ? payload.apiKey : "";
      const { workerInstanceId, profiles } = await fetchLocalApiProfiles();
      const profile = profiles.find((item) => item?.id === profileId);
      if (!profile) throw new Error("找不到目标 API 配置");
      await apiKeyStore.setApiKey({
        stateKey: localStateKey,
        workerInstanceId,
        profile,
        apiKey,
      });
      return syncDesktopApiKeysToDaemon();
    });
    ipcMain.handle("aster:api-keys:delete", async (event, payload) => {
      trustedSender(event, true);
      if (mode !== "local") throw new Error("仅桌面本地模式支持本机 API 密钥管理");
      const profileId = typeof payload?.profileId === "string" ? payload.profileId.trim() : "";
      if (!profileId) throw new Error("缺少 profileId");
      apiKeyStore.deleteApiKey(profileId);
      return syncDesktopApiKeysToDaemon();
    });
    app.on("before-quit", (event) => {
      quickCapture?.dispose();
      desktopUpdater?.dispose();
      if (updateInstalling) return; // installer owns the exit after both services have stopped
      if (quitting && !stopping) return;
      if (!quitting) {
        event.preventDefault();
        quitting = true;
      }
      if (tray) {
        try { tray.destroy(); } catch { /* 忽略托盘销毁异常。 */ }
        tray = null;
      }
      if (!stopping) {
        event.preventDefault();
        liveIsland?.dispose();
        void stopServices().finally(() => app.exit(0));
      }
    });
    app.on("window-all-closed", () => {
      if (quitting || smokeDirectory || !desktopPrefs.minimizeToTray || !tray) app.quit();
    });
    if (!smokeDirectory) {
      powerMonitor.on("resume", () => {
        if (mode === "local") {
          void dueTicker?.triggerCatchup("resume");
        }
      });
    }
    await window.loadFile(join(here, "start.html"));
    reloadConfig();
    setupTray();
    desktopUpdater.start();
    applyAutoStartSetting(desktopPrefs.autoStart);
    if (configError) {
      await showErrorPage(configError.message, configError.code);
      if (smokeDirectory) { writeSmokeFailure(configError); app.quit(); }
      return;
    }
    try {
      if (mode === "remote") await startRemote(); else await startLocal();
      if (smokeDirectory) {
        const { smoke } = await import("./smoke.mjs");
        await smoke({ window, app, directory: dataDirectory, pids: { main: process.pid, service: service?.pid ?? null, daemon: daemon?.pid ?? null }, mode, origin: expectedOrigin, workspace, actionCounts, secretValues: [...secretValues] });
      }
    } catch (error) {
      await handleStartupFailure(error);
    }
  }).catch((error) => { log(`Desktop startup failed: ${error.message}`); app.quit(); });
}
