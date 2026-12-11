import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import type { CloudToDaemon, DaemonToCloud } from "../../../packages/protocol/src/index.ts";
import { inspectPermissionPath } from "./workspaces.ts";

export async function isPidAlive(pid: number): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export async function isProcessNameRunning(processName: string): Promise<boolean> {
  const clean = processName.trim().replace(/[^a-zA-Z0-9._-]/g, "");
  if (!clean) return false;
  return new Promise<boolean>((resolve) => {
    if (process.platform === "win32") {
      execFile("tasklist", ["/NH", "/FI", `IMAGENAME eq ${clean}`], { timeout: 3000, windowsHide: true }, (err, stdout) => {
        if (err) { resolve(true); return; }
        resolve(stdout.toLowerCase().includes(clean.toLowerCase()));
      });
    } else {
      execFile("pgrep", ["-x", clean], { timeout: 3000 }, (err) => {
        resolve(!err);
      });
    }
  });
}

export async function runWaitProbe(
  msg: Extract<CloudToDaemon, { type: "wait.probe.request" }>,
  workspaceRoot: string,
  resolvedCwd: string,
): Promise<Omit<Extract<DaemonToCloud, { type: "wait.probe.response" }>, "type" | "requestId">> {
  if (msg.kind === "file_exists" || msg.kind === "file_missing" || msg.kind === "file_changed") {
    const inspected = inspectPermissionPath(workspaceRoot, resolvedCwd, msg.path, { allowMissing: true });
    if (!inspected.ok || !inspected.realPath) {
      return { ok: false, matched: false, error: inspected.ok ? "无法解析真实路径" : inspected.reason };
    }
    let exists = false;
    let sig = "";
    try {
      const st = statSync(inspected.realPath);
      exists = true;
      sig = `${Math.round(st.mtimeMs)}:${st.size}`;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        return { ok: false, matched: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
    if (msg.kind === "file_exists") {
      return {
        ok: true,
        matched: exists,
        positive: exists,
        ...(exists ? { detail: `文件已存在：${inspected.displayPath}` } : {}),
      };
    }
    if (msg.kind === "file_missing") {
      return {
        ok: true,
        matched: !exists,
        positive: exists,
        ...(!exists ? { detail: `文件已移除：${inspected.displayPath}` } : {}),
      };
    }
    // file_changed: 初次记录 baseline，之后 mtime/size 变化即触发
    const baseline = typeof msg.baseline === "string" ? msg.baseline : "";
    if (!baseline) {
      return { ok: true, matched: false, baseline: exists ? sig : "MISSING" };
    }
    const currentSig = exists ? sig : "MISSING";
    const changed = currentSig !== baseline;
    return {
      ok: true,
      matched: changed,
      baseline: currentSig,
      ...(changed ? { detail: `文件发生变更：${inspected.displayPath} (${baseline} -> ${currentSig})` } : {}),
    };
  }

  if (msg.kind === "process_gone") {
    if (typeof msg.pid === "number" && Number.isInteger(msg.pid) && msg.pid > 0) {
      const alive = await isPidAlive(msg.pid);
      return {
        ok: true,
        matched: !alive,
        positive: alive,
        ...(!alive ? { detail: `进程 PID ${msg.pid} 已退出` } : {}),
      };
    }
    if (typeof msg.processName === "string" && msg.processName.trim()) {
      const alive = await isProcessNameRunning(msg.processName);
      return {
        ok: true,
        matched: !alive,
        positive: alive,
        ...(!alive ? { detail: `进程 ${msg.processName.trim()} 已退出` } : {}),
      };
    }
    return { ok: false, matched: false, error: "process_gone 需要提供 pid 或 processName" };
  }

  return { ok: false, matched: false, error: `不支持的探针类型：${msg.kind}` };
}
