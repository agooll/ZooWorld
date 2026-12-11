import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";

function quote(value: string): string {
  return /^[a-zA-Z0-9_./:=\\-]+$/.test(value) ? value : `"${value.replaceAll('"', '\\"')}"`;
}

type ChildExitState = {
  exited: boolean;
  closed: boolean;
  promise: Promise<void>;
};

const childExitStates = new WeakMap<ChildProcess, ChildExitState>();

export function trackChildExit(child: ChildProcess): ChildExitState {
  const existing = childExitStates.get(child);
  if (existing) return existing;
  let resolvePromise!: () => void;
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve;
  });
  const alreadyEnded = child.exitCode !== null || child.signalCode !== null;
  const state: ChildExitState = {
    exited: alreadyEnded,
    closed: false,
    promise,
  };
  childExitStates.set(child, state);
  const finish = (closed: boolean) => {
    state.exited = true;
    if (closed) state.closed = true;
    resolvePromise();
  };
  child.once("exit", () => {
    state.exited = true;
  });
  child.once("close", () => finish(true));
  child.once("error", () => {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
      finish(true);
    }
  });
  if (alreadyEnded) {
    // 若调用时进程已退出但尚未观察到 close，仍等待 close 或下一微任务检查流状态。
    queueMicrotask(() => {
      if ((child.stdout?.destroyed ?? true) && (child.stderr?.destroyed ?? true)) {
        finish(true);
      }
    });
  }
  return state;
}

async function waitForChildClose(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  const state = trackChildExit(child);
  if (state.closed) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      state.promise.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(state.closed), Math.max(1, timeoutMs));
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function runTaskkill(
  pid: number,
  timeoutMs: number,
  spawnTaskkill?: (pid: number) => ChildProcess,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const boundedMs = Math.max(1, timeoutMs);
    let killer: ChildProcess;
    try {
      killer = spawnTaskkill
        ? spawnTaskkill(pid)
        : spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    let stderr = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const clearTimer = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const finishResolve = () => {
      if (settled) return;
      settled = true;
      clearTimer();
      resolve();
    };

    const finishReject = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimer();
      reject(error);
    };

    const onError = (error: Error) => {
      finishReject(error);
    };

    const onClose = (code: number | null) => {
      killer.removeListener("error", onError);
      if (code === 0) finishResolve();
      else finishReject(new Error(`taskkill 退出码 ${code}${stderr.trim() ? `: ${stderr.trim()}` : ""}`));
    };

    // 始终保持 error 监听直到 close，避免超时/结算后迟到 error 事件产生无监听窗口导致进程崩溃。
    killer.on("error", onError);
    killer.once("close", onClose);
    killer.stdout?.on("error", () => {});
    killer.stderr?.on("error", () => {});
    killer.stderr?.setEncoding("utf8");
    killer.stderr?.on("data", (chunk: string) => { stderr += chunk; });

    timer = setTimeout(() => {
      if (settled) return;
      // 先以首次超时原因收敛，防止同步触发的 killer.kill/destroy 事件覆盖原始超时原因。
      finishReject(new Error(`taskkill 超时（${boundedMs}ms）`));
      // taskkill/清理 helper 自身挂起时必须强制终止 helper，不能留下后台孤儿进程。
      try { killer.kill("SIGKILL"); } catch { /* ignore */ }
      try { killer.stdout?.destroy(); } catch { /* ignore */ }
      try { killer.stderr?.destroy(); } catch { /* ignore */ }
    }, boundedMs);
    timer.unref();
  });
}

async function runWithDeadline<T>(
  promiseFactory: () => Promise<T>,
  remainingMs: () => number,
  timeoutMessage: string,
): Promise<T> {
  const left = remainingMs();
  if (left <= 0) {
    throw new Error(timeoutMessage);
  }
  const promise = Promise.resolve().then(promiseFactory);
  // 防止超时后注入 promise 迟到拒绝产生未处理拒绝。
  void promise.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(timeoutMessage)), left);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface TerminateChildTreeOptions {
  timeoutMs?: number;
  posixGraceMs?: number;
  /** 仅用于测试：注入 Windows 进程树终止实现，以验证未退出时的故障处理。 */
  winKill?: (pid: number) => Promise<void>;
  /** 仅用于测试：注入自定义 taskkill helper 进程，以验证 helper 挂起时的强杀与收敛。 */
  spawnTaskkill?: (pid: number) => ChildProcess;
  /** 仅用于测试：注入 POSIX 进程组信号发送实现。 */
  posixSignal?: (pid: number, signal: NodeJS.Signals) => void;
  /** 仅用于测试：覆盖 POSIX process.kill 行为，以验证 -pid 的 ESRCH/非 ESRCH 传播。 */
  posixKill?: (pid: number, signal: NodeJS.Signals) => void;
  /** 仅用于测试：覆盖平台分支以单测 POSIX 分支逻辑（不代表真机跨平台验证）。 */
  platform?: NodeJS.Platform;
}

/**
 * 终止子进程及其整个后代进程树，并等待真实退出收敛。
 * 整个终止流程共享单一 deadline；树杀失败或超时即使根进程关闭也必须明确报错，绝不假报成功。
 */
export async function terminateChildTree(
  child: ChildProcess,
  options: TerminateChildTreeOptions = {},
): Promise<void> {
  const state = trackChildExit(child);
  if (state.closed) return;

  const timeoutMs = Math.max(1, options.timeoutMs ?? 5_000);
  const deadline = Date.now() + timeoutMs;
  const remainingMs = () => Math.max(0, deadline - Date.now());
  const posixGraceMs = Math.max(1, Math.min(timeoutMs, options.posixGraceMs ?? 500));
  const targetPlatform = options.platform ?? process.platform;

  if (targetPlatform === "win32") {
    let killError: Error | undefined;
    if (child.pid) {
      const pid = child.pid;
      if (options.winKill) {
        try {
          await runWithDeadline(
            () => options.winKill!(pid),
            remainingMs,
            `winKill 超时（${timeoutMs}ms）`,
          );
        } catch (error) {
          killError = error instanceof Error ? error : new Error(String(error));
          if (!state.closed) {
            try { child.kill("SIGKILL"); } catch { /* ignore fallback error */ }
          }
        }
      } else {
        try {
          await runTaskkill(pid, Math.max(1, remainingMs()), options.spawnTaskkill);
        } catch (error) {
          killError = error instanceof Error ? error : new Error(String(error));
          if (!state.closed) {
            try { child.kill("SIGKILL"); } catch { /* ignore fallback error */ }
          }
        }
      }
    } else if (!options.winKill) {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
    }

    const waitLeft = remainingMs();
    const closed = state.closed || (waitLeft > 0 ? await waitForChildClose(child, waitLeft) : false);
    if (killError) {
      if (closed) {
        throw new Error(
          `子进程树终止失败（根进程已关闭，但后代进程树未能确认退出${child.pid ? `，pid ${child.pid}` : ""}）：${killError.message}`,
        );
      }
      throw new Error(
        `子进程树未在 ${timeoutMs}ms 内确认退出${child.pid ? `（pid ${child.pid}）` : ""}：${killError.message}`,
      );
    }
    if (closed) return;
    throw new Error(
      `子进程树未在 ${timeoutMs}ms 内确认退出${child.pid ? `（pid ${child.pid}）` : ""}`,
    );
  }

  const sendPosixSignal = (signal: NodeJS.Signals) => {
    if (options.posixSignal && child.pid) {
      options.posixSignal(child.pid, signal);
      return;
    }
    const rawKill = options.posixKill ?? ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig));
    if (child.pid) {
      try {
        rawKill(-child.pid, signal);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === "ESRCH") {
          if (!state.closed) {
            try { child.kill(signal); } catch { /* ignore */ }
          }
          return;
        }
        // 非 ESRCH 错误说明进程组杀除失败：回退仅尽力清理根进程，仍必须把失败向上传播。
        if (!state.closed) {
          try { child.kill(signal); } catch { /* ignore */ }
        }
        throw error instanceof Error ? error : new Error(String(error));
      }
    }
    child.kill(signal);
  };

  let termError: Error | undefined;
  try {
    sendPosixSignal("SIGTERM");
  } catch (error) {
    termError = error instanceof Error ? error : new Error(String(error));
  }
  const termWait = Math.min(posixGraceMs, remainingMs());
  const exitedOnTerm = state.closed || (termWait > 0 ? await waitForChildClose(child, termWait) : false);
  if (exitedOnTerm) {
    if (termError) {
      throw new Error(
        `子进程树终止失败（根进程已关闭，但后代进程树未能确认退出${child.pid ? `，pid ${child.pid}` : ""}）：${termError.message}`,
      );
    }
    return;
  }

  let killError: Error | undefined;
  try {
    sendPosixSignal("SIGKILL");
  } catch (error) {
    killError = error instanceof Error ? error : new Error(String(error));
  }
  const killWait = remainingMs();
  const exitedOnKill = state.closed || (killWait > 0 ? await waitForChildClose(child, killWait) : false);
  const finalError = killError ?? termError;
  if (exitedOnKill) {
    if (finalError) {
      throw new Error(
        `子进程树终止失败（根进程已关闭，但后代进程树未能确认退出${child.pid ? `，pid ${child.pid}` : ""}）：${finalError.message}`,
      );
    }
    return;
  }

  throw new Error(
    `子进程树未在 ${timeoutMs}ms 内确认退出${child.pid ? `（pid ${child.pid}）` : ""}${finalError ? `：${finalError.message}` : ""}`,
  );
}

/** Windows 的全局 npm CLI 通常是 .cmd，不能直接作为 CreateProcess 的可执行文件。 */
export function spawnCommand(
  binary: string,
  args: string[],
  options: SpawnOptionsWithoutStdio,
): ChildProcessWithoutNullStreams {
  const child = process.platform === "win32" && !binary.toLowerCase().endsWith(".exe")
    ? spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", [binary, ...args].map(quote).join(" ")], options)
    : spawn(binary, args, {
        ...options,
        ...(process.platform !== "win32" ? { detached: options.detached ?? true } : {}),
      });
  trackChildExit(child);
  return child;
}

export function runCommand(binary: string, args: string[], timeoutMs: number, cwd?: string): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawnCommand(binary, args, { windowsHide: true, ...(cwd ? { cwd } : {}) });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;

    const finishResolve = (result: { stdout: string; stderr: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const finishReject = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };

    const timer = setTimeout(() => {
      if (settled || timedOut) return;
      timedOut = true;
      const timeoutError = new Error(`${binary} ${args.join(" ")} 执行超时`);
      void terminateChildTree(child).then(
        () => finishReject(timeoutError),
        (killError) => finishReject(
          new Error(`${timeoutError.message}（且终止进程树失败：${killError instanceof Error ? killError.message : String(killError)}）`),
        ),
      );
    }, Math.max(1, timeoutMs));
    timer.unref();

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => {
      if (timedOut) return;
      finishReject(error instanceof Error ? error : new Error(String(error)));
    });
    child.on("close", (code) => {
      if (timedOut) return;
      if (code === 0) finishResolve({ stdout, stderr });
      else finishReject(new Error(`${binary} 退出码 ${code}: ${stderr.slice(-1000)}`));
    });
  });
}