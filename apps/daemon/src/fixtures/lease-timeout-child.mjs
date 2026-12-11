// N1 回归：验证“没有其他活跃句柄”的真实子进程也能让有界等待按时结算。
// 本进程不创建服务器、不挂 keepalive，只保留一个写租约并等待读租约超时。
// 若 waitForWorkspaceLeaseChange 的计时器被 unref()，进程会在 Promise 结算前退出
// （Node 打印 unsettled top-level await，退出码 13），拿不到任何失败结果。
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireWorkspaceLease,
  acquireWorkspaceLeasesWithWait,
  activeWorkspaceLeaseSnapshot,
  resetWorkspaceLeasesForTest,
} from "../workspaces.ts";

const TIMEOUT_MS = 300;
const root = mkdtempSync(join(tmpdir(), "aster-lease-timeout-child-"));
let exitCode = 1;

try {
  resetWorkspaceLeasesForTest();
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });

  const writer = acquireWorkspaceLease(project, "write", "子进程回归写者");
  if (!writer.ok) throw new Error(writer.error);

  const startedAt = Date.now();
  const result = await acquireWorkspaceLeasesWithWait(
    [{ target: project, mode: "read", label: "子进程回归来源" }],
    TIMEOUT_MS,
  );
  const elapsed = Date.now() - startedAt;

  writer.lease.release();
  const pass = result.ok === false
    && result.waited === true
    && result.retained === false
    && elapsed >= TIMEOUT_MS - 50
    && /超时/.test(result.error)
    && activeWorkspaceLeaseSnapshot().length === 0;

  console.log(
    `${pass ? "PASS" : "FAIL"} lease-timeout-child`
    + ` ok=${result.ok} waited=${result.waited} retained=${result.retained}`
    + ` elapsed=${elapsed}ms snapshot=${activeWorkspaceLeaseSnapshot().length}`
    + ` error=${JSON.stringify(result.error)}`,
  );
  exitCode = pass ? 0 : 1;
} catch (error) {
  console.error(`FAIL lease-timeout-child ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  exitCode = 1;
} finally {
  resetWorkspaceLeasesForTest();
  try { rmSync(root, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
}

process.exit(exitCode);
