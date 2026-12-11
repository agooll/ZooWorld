export const DEFAULT_TICK_MS = 20_000;
export const KEEP_AWAKE_HORIZON_MS = 5 * 60_000;

export function createDesktopDueTicker({
  getOrigin,
  getCookie,
  fetchImpl = globalThis.fetch,
  powerSaveBlocker,
  NotificationCtor,
  onOpenThread,
  log,
  nowFn = () => Date.now(),
  tickMs = DEFAULT_TICK_MS,
} = {}) {
  let timer = null;
  let lastWallClock = nowFn();
  let lastCatchupAt = 0;
  let blockerId = null;
  let inFlightCatchup = false;
  const seenNoticeKeys = new Set();

  function updateKeepAwake({ activeCount = 0, nextDueAt = 0 } = {}) {
    const now = nowFn();
    const dueSoon = nextDueAt > 0 && nextDueAt - now <= KEEP_AWAKE_HORIZON_MS;
    const shouldHold = activeCount > 0 || dueSoon;
    if (!powerSaveBlocker) return false;
    if (shouldHold && blockerId === null) {
      try {
        blockerId = powerSaveBlocker.start("prevent-app-suspension");
      } catch {
        blockerId = null;
      }
    } else if (!shouldHold && blockerId !== null) {
      try {
        if (powerSaveBlocker.isStarted?.(blockerId) !== false) {
          powerSaveBlocker.stop(blockerId);
        }
      } catch {
        // 忽略释放异常
      }
      blockerId = null;
    }
    return blockerId !== null;
  }

  async function triggerCatchup(reason = "tick") {
    const origin = getOrigin?.();
    const cookie = getCookie?.();
    if (!origin || !cookie || inFlightCatchup) return { ok: false, skipped: true };
    const now = nowFn();
    if (reason === "tick" && now - lastCatchupAt < Math.max(5_000, tickMs - 1_000)) {
      return { ok: false, skipped: true };
    }
    inFlightCatchup = true;
    try {
      const response = await fetchImpl(`${origin}/api/routines/catchup`, {
        method: "POST",
        headers: { cookie: `aster_session=${cookie}` },
      });
      lastCatchupAt = nowFn();
      if (!response.ok) {
        log?.(`定时任务调度巡检返回 HTTP ${response.status}（${reason}）`);
        return { ok: false, status: response.status };
      }
      return { ok: true, status: response.status };
    } catch (error) {
      log?.(`定时任务调度巡检异常（${reason}）：${error instanceof Error ? error.message : String(error)}`);
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      inFlightCatchup = false;
    }
  }

  function notifyAttention({ key, title, body, threadId } = {}) {
    if (!NotificationCtor || !title) return false;
    if (typeof NotificationCtor.isSupported === "function" && !NotificationCtor.isSupported()) return false;
    if (key) {
      if (seenNoticeKeys.has(key)) return false;
      seenNoticeKeys.add(key);
      if (seenNoticeKeys.size > 200) {
        const first = seenNoticeKeys.values().next().value;
        if (first) seenNoticeKeys.delete(first);
      }
    }
    try {
      const notice = new NotificationCtor({ title, body: body || title, silent: false });
      notice.on?.("click", () => {
        onOpenThread?.(threadId);
      });
      notice.show?.();
      return true;
    } catch {
      return false;
    }
  }

  async function step() {
    const now = nowFn();
    const elapsed = now - lastWallClock;
    lastWallClock = now;
    const wokeFromSleep = elapsed > tickMs * 2.5;
    await triggerCatchup(wokeFromSleep ? "sleep_jump" : "tick");
  }

  function start() {
    stop();
    lastWallClock = nowFn();
    timer = setInterval(() => {
      void step();
    }, tickMs);
    timer.unref?.();
    void triggerCatchup("startup");
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    updateKeepAwake({ activeCount: 0, nextDueAt: 0 });
  }

  return {
    start,
    stop,
    step,
    triggerCatchup,
    updateKeepAwake,
    notifyAttention,
    hasKeepAwake: () => blockerId !== null,
  };
}
