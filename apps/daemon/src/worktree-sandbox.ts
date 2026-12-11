import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { WorktreeInfo } from "../../../packages/protocol/src/index.ts";

const WORKTREE_LABEL_RE = /^[a-zA-Z0-9_-]{1,48}$/;

function runGit(args: string[], cwd: string): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, stdout, stderr: "" };
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? e.message ?? "") };
  }
}

function normPathKey(rawPath: string): string {
  const resolved = resolve(rawPath);
  try {
    return (existsSync(resolved) ? realpathSync(resolved) : resolved).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  } catch {
    return resolved.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  }
}

function isInsideRoot(targetPath: string, rootPath: string): boolean {
  const t = normPathKey(targetPath);
  const r = normPathKey(rootPath);
  return t.startsWith(`${r}/`);
}

export function managedWorktreeRoot(repoRoot: string): string {
  const realRepo = realpathSync(resolve(repoRoot));
  return join(dirname(realRepo), `.aster-worktrees-${basename(realRepo)}`);
}

export function listWorktrees(repoRoot: string): { ok: boolean; worktrees: WorktreeInfo[]; error?: string } {
  const top = runGit(["rev-parse", "--show-toplevel"], repoRoot);
  if (!top.ok) return { ok: false, worktrees: [], error: "当前目录不是 Git 仓库" };
  const managedRoot = managedWorktreeRoot(top.stdout.trim());
  const res = runGit(["worktree", "list", "--porcelain"], top.stdout.trim());
  if (!res.ok) return { ok: false, worktrees: [], error: res.stderr.trim() || "读取 worktree 列表失败" };

  const out: WorktreeInfo[] = [];
  let current: Partial<WorktreeInfo> | null = null;
  const flush = () => {
    if (!current?.path) return;
    out.push({
      path: current.path,
      ...(current.branch ? { branch: current.branch } : {}),
      ...(current.head ? { head: current.head } : {}),
      managed: isInsideRoot(current.path, managedRoot),
    });
    current = null;
  };
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) {
      current = { path: line.slice("worktree ".length).trim() };
    } else if (current && line.startsWith("HEAD ")) {
      current.head = line.slice(5).trim().slice(0, 12);
    } else if (current && line.startsWith("branch ")) {
      current.branch = line.slice(7).trim().replace(/^refs\/heads\//, "");
    }
  }
  flush();
  return { ok: true, worktrees: out };
}

/** 为并行 lane / 群聊代码修改创建隔离 Git Worktree（严防路径逃逸与污染主分支）。 */
export function createIsolatedWorktree(
  repoRoot: string,
  label: string,
): { ok: boolean; worktree?: WorktreeInfo; error?: string } {
  const cleanLabel = label.trim().replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  if (!WORKTREE_LABEL_RE.test(cleanLabel)) {
    return { ok: false, error: "Worktree 名称无效，仅支持字母、数字、-、_" };
  }
  const top = runGit(["rev-parse", "--show-toplevel"], repoRoot);
  if (!top.ok) return { ok: false, error: "当前目录不是 Git 仓库，无法创建隔离 Worktree" };
  const realRepo = top.stdout.trim();
  const root = managedWorktreeRoot(realRepo);
  mkdirSync(root, { recursive: true });
  const targetPath = resolve(root, cleanLabel);
  if (!isInsideRoot(targetPath, root)) {
    return { ok: false, error: "Worktree 目标路径越界" };
  }
  const branchName = `aster/lane-${cleanLabel}`;
  if (existsSync(targetPath)) {
    return { ok: true, worktree: { path: targetPath, branch: branchName, managed: true } };
  }
  const add = runGit(["worktree", "add", "-b", branchName, targetPath, "HEAD"], realRepo);
  if (!add.ok) {
    const retry = runGit(["worktree", "add", targetPath, "HEAD", "--detach"], realRepo);
    if (!retry.ok) return { ok: false, error: retry.stderr.trim() || add.stderr.trim() || "创建隔离 Worktree 失败" };
    return { ok: true, worktree: { path: targetPath, managed: true } };
  }
  return { ok: true, worktree: { path: targetPath, branch: branchName, managed: true } };
}

export function removeIsolatedWorktree(repoRoot: string, worktreePath: string): { ok: boolean; error?: string } {
  const top = runGit(["rev-parse", "--show-toplevel"], repoRoot);
  if (!top.ok) return { ok: false, error: "当前目录不是 Git 仓库" };
  const realRepo = top.stdout.trim();
  const root = managedWorktreeRoot(realRepo);
  const target = resolve(worktreePath);
  if (!isInsideRoot(target, root)) {
    return { ok: false, error: "仅允许删除由 Zoo World 管理的隔离 Worktree 目录" };
  }
  const res = runGit(["worktree", "remove", "--force", target], realRepo);
  if (!res.ok) return { ok: false, error: res.stderr.trim() || "移除 Worktree 失败" };
  return { ok: true };
}
