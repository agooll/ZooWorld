import { execFile } from "node:child_process";

export const DEFAULT_TRUE_STALL_MS = 20 * 60_000;
export const DEFAULT_MAX_ACTIVE_MS = 4 * 3600_000;
export const SLEEP_GAP_THRESHOLD_MS = 60_000;

/** 查询指定 PID 的累计 CPU 时间（毫秒，best-effort；失败返回 null）。 */
export async function readProcessCpuMs(pid: number): Promise<number | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  return new Promise<number | null>((resolve) => {
    if (process.platform === "win32") {
      execFile(
        "powershell.exe",
        ["-NoProfile", "-Command", `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue | Select-Object -ExpandProperty CPU)`],
        { timeout: 2500, windowsHide: true },
        (err, stdout) => {
          if (err) { resolve(null); return; }
          const sec = Number.parseFloat(stdout.trim());
          resolve(Number.isFinite(sec) ? Math.round(sec * 1000) : null);
        },
      );
      return;
    }
    execFile("ps", ["-o", "time=", "-p", String(pid)], { timeout: 2500 }, (err, stdout) => {
      if (err) { resolve(null); return; }
      const raw = stdout.trim();
      const parts = raw.split(":").map((n) => Number.parseFloat(n));
      if (parts.some((n) => !Number.isFinite(n))) { resolve(null); return; }
      let sec = 0;
      if (parts.length === 3) sec = parts[0]! * 3600 + parts[1]! * 60 + parts[2]!;
      else if (parts.length === 2) sec = parts[0]! * 60 + parts[1]!;
      else if (parts.length === 1) sec = parts[0]!;
      resolve(Math.round(sec * 1000));
    });
  });
}

export interface WatchdogClockOptions {
  trueStallMs?: number;
  maxActiveMs?: number;
  sleepGapThresholdMs?: number;
  now?: () => number;
  readCpuMs?: (pid: number) => Promise<number | null>;
}

/**
 * 进程活跃看门狗（OpenMausBot / 休眠容错风格）：
 * 1. 若发生笔记本休眠（两次采样间墙钟跳跃 > sleepGapThresholdMs），顺延基线不误杀；
 * 2. 只要有输出更新或子进程 CPU 仍在推进，最长允许运行至 maxActiveMs（默认 4 小时）；
 * 3. 当连续 trueStallMs（默认 20 分钟）无输出且 CPU 无增量时判为真卡死并中止。
 */
export class ProcessWatchdog {
  private readonly trueStallMs: number;
  private readonly maxActiveMs: number;
  private readonly sleepGapThresholdMs: number;
  private readonly nowFn: () => number;
  private readonly readCpuMs: (pid: number) => Promise<number | null>;

  private startedAt: number;
  private lastActivityAt: number;
  private lastTickAt: number;
  private lastCpuMs: number | null = null;
  private stopped = false;

  constructor(options: WatchdogClockOptions = {}) {
    this.trueStallMs = options.trueStallMs ?? DEFAULT_TRUE_STALL_MS;
    this.maxActiveMs = options.maxActiveMs ?? DEFAULT_MAX_ACTIVE_MS;
    this.sleepGapThresholdMs = options.sleepGapThresholdMs ?? SLEEP_GAP_THRESHOLD_MS;
    this.nowFn = options.now ?? (() => Date.now());
    this.readCpuMs = options.readCpuMs ?? readProcessCpuMs;
    const t = this.nowFn();
    this.startedAt = t;
    this.lastActivityAt = t;
    this.lastTickAt = t;
  }

  touch(at = this.nowFn()): void {
    if (at > this.lastActivityAt) this.lastActivityAt = at;
    if (at > this.lastTickAt) this.lastTickAt = at;
  }

  stop(): void {
    this.stopped = true;
  }

  async step(pid?: number): Promise<{ status: "ok" | "stalled" | "max_active"; reason?: string }> {
    if (this.stopped) return { status: "ok" };
    const now = this.nowFn();
    const tickDelta = now - this.lastTickAt;
    if (tickDelta > this.sleepGapThresholdMs) {
      // 系统休眠/挂起恢复：扣除休眠时段，避免唤醒瞬间误判超时
      const shift = tickDelta - 5_000;
      this.startedAt += shift;
      this.lastActivityAt += shift;
    }
    this.lastTickAt = now;

    if (now - this.startedAt >= this.maxActiveMs) {
      return { status: "max_active", reason: `单轮运行已达最长活跃上限（${Math.round(this.maxActiveMs / 60_000)} 分钟）` };
    }

    if (now - this.lastActivityAt >= this.trueStallMs) {
      if (pid && pid > 0) {
        const cpu = await this.readCpuMs(pid).catch(() => null);
        if (cpu !== null && this.lastCpuMs !== null && cpu > this.lastCpuMs + 50) {
          this.lastCpuMs = cpu;
          this.lastActivityAt = now - Math.min(this.trueStallMs / 2, 60_000);
          return { status: "ok" };
        }
        if (cpu !== null && this.lastCpuMs === null) {
          this.lastCpuMs = cpu;
        }
      }
      return { status: "stalled", reason: `连续 ${Math.round(this.trueStallMs / 60_000)} 分钟无输出且子进程无 CPU 推进` };
    }

    if (pid && pid > 0 && now - this.lastActivityAt > 60_000) {
      const cpu = await this.readCpuMs(pid).catch(() => null);
      if (cpu !== null) {
        if (this.lastCpuMs !== null && cpu > this.lastCpuMs + 50) {
          this.lastActivityAt = now;
        }
        this.lastCpuMs = cpu;
      }
    }
    return { status: "ok" };
  }
}

export async function waitSettledWithWatchdog(params: {
  waitSettledSlice: (ms: number) => Promise<void>;
  isSettled: () => boolean;
  isCancelled: () => boolean;
  getLastActivityAt: () => number;
  getPid: () => number | undefined;
  onStall: (reason: string) => Promise<void> | void;
  sliceMs?: number;
  trueStallMs?: number;
  maxActiveMs?: number;
}): Promise<void> {
  const watchdog = new ProcessWatchdog({
    trueStallMs: params.trueStallMs,
    maxActiveMs: params.maxActiveMs,
  });
  const sliceMs = params.sliceMs ?? 30_000;
  try {
    while (!params.isSettled() && !params.isCancelled()) {
      await params.waitSettledSlice(sliceMs);
      if (params.isSettled() || params.isCancelled()) break;
      const activity = params.getLastActivityAt();
      if (activity > 0) watchdog.touch(activity);
      const verdict = await watchdog.step(params.getPid());
      if (verdict.status !== "ok") {
        await params.onStall(verdict.reason ?? "执行超时");
        break;
      }
    }
  } finally {
    watchdog.stop();
  }
}

export async function runWithAcpWatchdog<T>(params: {
  run: () => Promise<T>;
  isSettled: () => boolean;
  getLastActivityAt: () => number;
  getPid: () => number | undefined;
  onStall: (reason: string) => void;
}): Promise<T> {
  const watchdog = new ProcessWatchdog();
  const timer = setInterval(() => {
    if (params.isSettled()) return;
    const act = params.getLastActivityAt();
    if (act > 0) watchdog.touch(act);
    void watchdog.step(params.getPid()).then((verdict) => {
      if (verdict.status !== "ok") params.onStall(verdict.reason ?? "执行超时");
    });
  }, 30_000);
  timer.unref();
  try {
    return await params.run();
  } finally {
    clearInterval(timer);
    watchdog.stop();
  }
}
