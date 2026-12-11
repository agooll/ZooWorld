export const UPDATE_FEED = Object.freeze({ provider: "github", owner: "agooll", repo: "ZooWorld" });
export const FIRST_CHECK_MS = 60_000;
export const CHECK_INTERVAL_MS = 4 * 60 * 60_000;

// Update actions are serialized; the renderer never supplies a feed or executable path.
export function createDesktopUpdater({ currentVersion, supported, load, prepareInstall = async () => true, recoverInstall = async () => {},
  notify = () => {}, log = () => {}, firstCheckMs = FIRST_CHECK_MS, intervalMs = CHECK_INTERVAL_MS }) {
  let state = { phase: supported ? "idle" : "unsupported", currentVersion, installable: Boolean(supported) };
  let engine, init, operation, firstTimer, intervalTimer, disposed = false, notifiedVersion, downloadedVersion;
  const listeners = [];
  const status = () => ({ ...state });
  const set = (patch) => { if (!disposed) state = { ...state, ...patch }; };
  const fail = (error) => {
    log(`Update failed: ${error instanceof Error ? error.message : String(error)}`);
    if (state.phase === "installing") {
      set({ phase: "downloaded", error: "无法启动安装程序，正在恢复本机服务。" });
      void recoverInstall().catch((error) => log(String(error)));
    } else if (state.phase !== "downloaded") set({ phase: "error", error: "更新失败，请检查网络或 GitHub Releases 后重试。", percent: undefined });
  };
  const listen = (event, handler) => { engine.on(event, handler); listeners.push([event, handler]); };
  async function getEngine() {
    if (engine) return engine;
    if (!init) init = (async () => {
      engine = await load();
      if (disposed) throw new Error("Updater disposed");
      engine.logger = null;
      engine.autoDownload = false;
      engine.autoInstallOnAppQuit = false;
      engine.autoRunAppAfterInstall = true;
      engine.allowDowngrade = false;
      engine.allowPrerelease = false;
      engine.disableWebInstaller = true;
      engine.setFeedURL({ ...UPDATE_FEED });
      listen("update-available", (info) => {
        if (state.phase !== "checking") return;
        const version = String(info.version);
        set({ phase: "available", version, percent: undefined, error: undefined });
        if (notifiedVersion !== version) { notifiedVersion = version; try { notify(version); } catch {} }
      });
      listen("update-not-available", () => {
        if (state.phase === "checking") set({ phase: "current", version: undefined, error: undefined });
      });
      listen("download-progress", (progress) => {
        if (state.phase === "downloading" && Number.isFinite(progress.percent)) set({ percent: Math.max(0, Math.min(100, progress.percent)) });
      });
      listen("update-downloaded", (info) => {
        if (state.phase !== "downloading" || String(info.version) !== state.version) return;
        downloadedVersion = String(info.version);
        set({ phase: "downloaded", percent: 100, error: undefined });
      });
      listen("error", fail);
      return engine;
    })().catch((error) => { init = undefined; engine = undefined; throw error; });
    return init;
  }
  function exclusive(action) {
    if (!supported || disposed) return Promise.resolve(status());
    if (operation) return operation;
    operation = Promise.resolve().then(action).catch(fail).finally(() => { operation = undefined; }).then(status);
    return operation;
  }
  function check() {
    if (["downloaded", "downloading", "installing"].includes(state.phase)) return Promise.resolve(status());
    return exclusive(async () => {
      set({ phase: "checking", error: undefined, percent: undefined, version: undefined });
      const updater = await getEngine();
      const result = await updater.checkForUpdates();
      if (state.phase === "checking") {
        if (!result) throw new Error("No update check result");
        set({ phase: "current" });
      }
    });
  }
  function download() {
    if (state.phase !== "available") return Promise.resolve(status());
    return exclusive(async () => {
      set({ phase: "downloading", percent: 0, error: undefined });
      const updater = await getEngine();
      await updater.downloadUpdate();
      if (state.phase === "downloading") throw new Error("No verified download event");
    });
  }
  function install(confirm) {
    if (state.phase !== "downloaded" || !downloadedVersion || downloadedVersion !== state.version) return Promise.resolve(status());
    return exclusive(async () => {
      if (!(await confirm?.(downloadedVersion))) return;
      if (!(await prepareInstall())) {
        set({ phase: "downloaded", error: "无法安全停止执行端，请结束运行中的任务后重试。" });
        return;
      }
      set({ phase: "installing", error: undefined });
      try { engine.quitAndInstall(false, true); }
      catch (error) { fail(error); }
    });
  }
  function start() {
    if (!supported || disposed || firstTimer || intervalTimer) return;
    firstTimer = setTimeout(() => { firstTimer = undefined; void check(); }, firstCheckMs);
    intervalTimer = setInterval(() => { void check(); }, intervalMs);
    firstTimer.unref?.(); intervalTimer.unref?.();
  }
  function dispose() {
    disposed = true; clearTimeout(firstTimer); clearInterval(intervalTimer);
    for (const [event, handler] of listeners) engine?.removeListener(event, handler);
  }
  return { status, start, check, download, install, dispose };
}
