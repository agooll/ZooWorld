import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { WorkspaceChangeFile, WorkspaceCheckItemResult, WorkspaceCommitSummary } from "../../../packages/protocol/src/index.ts";

const MAX_FILES = 50;
const MAX_FILE_DIFF_BYTES = 16 * 1024;
const MAX_UNTRACKED_BYTES = 12 * 1024;
const MAX_TOTAL_DIFF_BYTES = 120 * 1024;

function runGit(args: string[], cwd: string): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync("git", args, {
      cwd,
      timeout: 6000,
      windowsHide: true,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    });
    return { ok: true, stdout, stderr: "" };
  } catch (error) {
    const err = error as { stdout?: string | Buffer; stderr?: string | Buffer; message?: string };
    return {
      ok: false,
      stdout: typeof err.stdout === "string" ? err.stdout : Buffer.isBuffer(err.stdout) ? err.stdout.toString("utf8") : "",
      stderr: typeof err.stderr === "string" ? err.stderr : Buffer.isBuffer(err.stderr) ? err.stderr.toString("utf8") : (err.message ?? ""),
    };
  }
}

function resolveContainedDir(rootWorkspace: string, scopedCwd?: string): { ok: true; dir: string } | { ok: false; error: string } {
  let realRoot: string;
  try {
    realRoot = realpathSync.native(resolve(rootWorkspace));
  } catch {
    return { ok: false, error: "daemon 根工作区不可用" };
  }
  if (!scopedCwd || !scopedCwd.trim()) {
    return { ok: true, dir: realRoot };
  }
  const candidate = resolve(realRoot, scopedCwd.trim());
  const rel = relative(realRoot, candidate);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    return { ok: false, error: "请求目录超出 daemon 授权 workspace" };
  }
  try {
    const realTarget = realpathSync.native(candidate);
    const realRel = relative(realRoot, realTarget);
    if (realRel.startsWith("..") || isAbsolute(realRel)) {
      return { ok: false, error: "请求目录的真实路径超出 daemon 授权 workspace（WORKSPACE_LINK）" };
    }
    return { ok: true, dir: realTarget };
  } catch {
    return { ok: false, error: "请求目录不存在或无法解析" };
  }
}

function mapPorcelainStatus(xy: string): WorkspaceChangeFile["status"] {
  if (xy === "??") return "untracked";
  if (xy.includes("R")) return "renamed";
  if (xy.includes("D")) return "deleted";
  if (xy.includes("A")) return "added";
  return "modified";
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return trimmed;
}

function countDiffLines(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
  }
  return { additions, deletions };
}

function truncateDiff(diff: string, maxBytes: number): { diff: string; truncated: boolean } {
  const byteLen = Buffer.byteLength(diff, "utf8");
  if (byteLen <= maxBytes) return { diff, truncated: false };
  const sliced = Buffer.from(diff, "utf8").subarray(0, maxBytes).toString("utf8");
  return { diff: `${sliced}\n... [diff 已截断，超过上限]`, truncated: true };
}

function buildUntrackedDiff(repoDir: string, relPath: string): { diff: string; truncated: boolean; additions: number } {
  try {
    const fullPath = resolveContainedDir(repoDir, relPath);
    if (!fullPath.ok) {
      return { diff: `--- /dev/null\n+++ b/${relPath}\n[无法读取未跟踪文件]`, truncated: false, additions: 0 };
    }
    const raw = readFileSync(fullPath.dir);
    const truncatedBySize = raw.length > MAX_UNTRACKED_BYTES;
    const sample = raw.subarray(0, MAX_UNTRACKED_BYTES);
    if (sample.includes(0)) {
      return {
        diff: `--- /dev/null\n+++ b/${relPath}\n[二进制文件，共 ${raw.length} 字节]`,
        truncated: false,
        additions: 0,
      };
    }
    const text = sample.toString("utf8").replace(/\r\n/g, "\n");
    const lines = text.length === 0 ? [] : text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
    const body = lines.map((line) => `+${line}`).join("\n");
    const header = `--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@`;
    const diff = body ? `${header}\n${body}${truncatedBySize ? "\n... [未跟踪文件内容已截断]" : ""}` : header;
    return { diff, truncated: truncatedBySize, additions: lines.length };
  } catch {
    return { diff: `--- /dev/null\n+++ b/${relPath}\n[读取文件失败]`, truncated: false, additions: 0 };
  }
}

function readRecentCommits(repoRoot: string): WorkspaceCommitSummary[] {
  const logRes = runGit(["log", "-n", "30", "--format=%h%x09%an%x09%ct%x09%s"], repoRoot);
  if (!logRes.ok || !logRes.stdout.trim()) return [];
  const commits: WorkspaceCommitSummary[] = [];
  for (const line of logRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [hash, author, ctRaw, ...summaryParts] = line.split("\t");
    if (!hash) continue;
    const tsSec = Number(ctRaw);
    commits.push({
      hash: hash.trim(),
      author: (author ?? "").trim() || "unknown",
      timestamp: Number.isFinite(tsSec) ? tsSec * 1000 : Date.now(),
      summary: summaryParts.join("\t").trim() || "(无提交说明)",
    });
  }
  return commits;
}

/**
 * Inspect tracked and untracked git changes inside a workspace-contained directory.
 * Always fails closed if the requested directory escapes `rootWorkspace`.
 */
export function inspectWorkspaceChanges(
  rootWorkspace: string,
  scopedCwd?: string,
): { cwd: string; isGitRepo: boolean; files: WorkspaceChangeFile[]; commits?: WorkspaceCommitSummary[]; error?: string } {
  const contained = resolveContainedDir(rootWorkspace, scopedCwd);
  if (!contained.ok) {
    return { cwd: rootWorkspace, isGitRepo: false, files: [], error: contained.error };
  }
  const targetDir = contained.dir;
  const check = runGit(["rev-parse", "--is-inside-work-tree"], targetDir);
  if (!check.ok || check.stdout.trim() !== "true") {
    return { cwd: targetDir, isGitRepo: false, files: [] };
  }
  const top = runGit(["rev-parse", "--show-toplevel"], targetDir);
  const repoRoot = top.ok && top.stdout.trim() ? resolve(top.stdout.trim()) : targetDir;
  const repo = resolveContainedDir(rootWorkspace, repoRoot);
  if (!repo.ok) return { cwd: targetDir, isGitRepo: true, files: [], error: repo.error };
  const hasHead = runGit(["rev-parse", "--verify", "HEAD"], repoRoot).ok;
  const commits = hasHead ? readRecentCommits(repoRoot) : [];

  const statusResult = runGit(["status", "--porcelain=v1", "-uall"], repoRoot);
  if (!statusResult.ok) {
    return { cwd: targetDir, isGitRepo: true, files: [], error: statusResult.stderr || "无法读取 git status" };
  }

  const lines = statusResult.stdout.split(/\r?\n/).filter((line) => line.length >= 4);
  const files: WorkspaceChangeFile[] = [];
  let totalBytes = 0;

  for (const line of lines.slice(0, MAX_FILES)) {
    const xy = line.slice(0, 2);
    let relPath = line.slice(3);
    if (xy.includes("R") && relPath.includes(" -> ")) {
      relPath = relPath.split(" -> ").pop() ?? relPath;
    }
    relPath = unquoteGitPath(relPath);
    if (!relPath) continue;

    const status = mapPorcelainStatus(xy);
    let diffText = "";
    let truncated = false;
    let additions = 0;
    let deletions = 0;

    if (status === "untracked") {
      const built = buildUntrackedDiff(repoRoot, relPath);
      diffText = built.diff;
      truncated = built.truncated;
      additions = built.additions;
    } else {
      const diffRes = hasHead
        ? runGit(["diff", "HEAD", "--no-color", "--unified=3", "--", relPath], repoRoot)
        : runGit(["diff", "--cached", "--no-color", "--unified=3", "--", relPath], repoRoot);
      let rawDiff = diffRes.ok ? diffRes.stdout : "";
      if (!hasHead) {
        const unstaged = runGit(["diff", "--no-color", "--unified=3", "--", relPath], repoRoot);
        if (unstaged.ok && unstaged.stdout.trim()) {
          rawDiff = rawDiff ? `${rawDiff}\n${unstaged.stdout}` : unstaged.stdout;
        }
      }
      diffText = rawDiff.trim() || `[${status}] ${relPath}（暂无文本 diff）`;
      const counts = countDiffLines(diffText);
      additions = counts.additions;
      deletions = counts.deletions;
    }

    const capped = truncateDiff(diffText, MAX_FILE_DIFF_BYTES);
    diffText = capped.diff;
    truncated = truncated || capped.truncated;

    const nextBytes = Buffer.byteLength(diffText, "utf8");
    if (totalBytes + nextBytes > MAX_TOTAL_DIFF_BYTES && files.length > 0) {
      files.push({
        path: relPath,
        status,
        additions,
        deletions,
        diff: "[总 diff 大小已达上限，请缩小工作目录范围或单独查看该文件]",
        truncated: true,
      });
      continue;
    }
    totalBytes += nextBytes;

    files.push({
      path: relPath,
      status,
      additions,
      deletions,
      diff: diffText,
      ...(truncated ? { truncated: true } : {}),
    });
  }

  return { cwd: targetDir, isGitRepo: true, files, commits };
}

function sanitizeHunkPatch(cleanRel: string, hunkPatch: string): { ok: true; patch: string } | { ok: false; error: string } {
  const normalized = hunkPatch.replace(/\r\n/g, "\n");
  if (!normalized.includes("@@") || normalized.length > 64 * 1024) {
    return { ok: false, error: "Diff 片段格式无效或过大，无法按段撤销" };
  }
  const headerTargets = new Set([`--- a/${cleanRel}`, `+++ b/${cleanRel}`, "--- /dev/null", "+++ /dev/null"]);
  const lines = normalized.split("\n");
  const patchedLines: string[] = [];
  let sawFrom = false;
  let sawTo = false;
  for (const line of lines) {
    if (line.startsWith("diff --git ") && line !== `diff --git a/${cleanRel} b/${cleanRel}`) {
      return { ok: false, error: "Diff 片段头路径与目标文件不匹配" };
    }
    if (
      line.startsWith("diff ")
      || line.startsWith("index ")
      || line.startsWith("old mode ")
      || line.startsWith("new mode ")
      || line.startsWith("new file mode ")
      || line.startsWith("deleted file mode ")
    ) {
      continue;
    }
    if (line.startsWith("--- ")) {
      if (!headerTargets.has(line)) return { ok: false, error: "Diff 片段头路径与目标文件不匹配" };
      sawFrom = true;
    } else if (line.startsWith("+++ ")) {
      if (!headerTargets.has(line)) return { ok: false, error: "Diff 片段头路径与目标文件不匹配" };
      sawTo = true;
    }
    patchedLines.push(line);
  }
  const joined = (sawFrom && sawTo
    ? patchedLines.join("\n")
    : `--- a/${cleanRel}\n+++ b/${cleanRel}\n${patchedLines.join("\n")}`).replace(/\n+$/, "");
  return { ok: true, patch: `${joined}\n` };
}

/**
 * Safely reverts a single modified/untracked file (or a single unified-diff hunk) inside a workspace-contained git repo.
 * Fails closed on relative path escapes (`..`), `.git` paths, or symlink escapes outside rootWorkspace.
 */
export function revertWorkspaceFile(
  rootWorkspace: string,
  scopedCwd: string | undefined,
  filePath: string,
  hunkPatch?: string,
): { ok: boolean; filePath: string; error?: string } {
  const contained = resolveContainedDir(rootWorkspace, scopedCwd);
  if (!contained.ok) {
    return { ok: false, filePath, error: contained.error };
  }
  const cleanRel = String(filePath ?? "").trim().replaceAll("\\", "/");
  if (
    !cleanRel
    || cleanRel.includes("\0")
    || cleanRel.startsWith("/")
    || /^[a-zA-Z]:/.test(cleanRel)
    || cleanRel.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
    || cleanRel === ".git"
    || cleanRel.startsWith(".git/")
  ) {
    return { ok: false, filePath, error: "文件路径无效或不允许回退系统目录" };
  }

  const targetDir = contained.dir;
  const check = runGit(["rev-parse", "--is-inside-work-tree"], targetDir);
  if (!check.ok || check.stdout.trim() !== "true") {
    return { ok: false, filePath: cleanRel, error: "当前目录不是 Git 仓库，无法撤销文件修改" };
  }
  const top = runGit(["rev-parse", "--show-toplevel"], targetDir);
  if (!top.ok || !top.stdout.trim()) {
    return { ok: false, filePath: cleanRel, error: "无法定位 Git 仓库根目录" };
  }

  let realRoot: string;
  let realRepoRoot: string;
  try {
    realRoot = realpathSync.native(resolve(rootWorkspace));
    realRepoRoot = realpathSync.native(resolve(top.stdout.trim()));
  } catch {
    return { ok: false, filePath: cleanRel, error: "无法解析真实工作区路径" };
  }
  const absTarget = resolve(realRepoRoot, cleanRel);
  const rootRel = relative(realRoot, absTarget);
  const repoRel = relative(realRepoRoot, absTarget);
  if (rootRel.startsWith("..") || isAbsolute(rootRel) || repoRel.startsWith("..") || isAbsolute(repoRel)) {
    return { ok: false, filePath: cleanRel, error: "目标文件超出授权工作区范围" };
  }

  try {
    const stat = lstatSync(absTarget);
    if (stat.isDirectory()) {
      return { ok: false, filePath: cleanRel, error: "暂不支持对整个目录执行一键撤销" };
    }
    if (!stat.isSymbolicLink()) {
      const realTarget = realpathSync.native(absTarget);
      const r1 = relative(realRoot, realTarget);
      const r2 = relative(realRepoRoot, realTarget);
      if (r1.startsWith("..") || isAbsolute(r1) || r2.startsWith("..") || isAbsolute(r2)) {
        return { ok: false, filePath: cleanRel, error: "文件真实路径超出授权工作区范围（WORKSPACE_LINK）" };
      }
    }
  } catch {
    // 已删除文件仍可通过 git checkout HEAD 恢复，继续由 git status 校验。
  }

  const preValidatedHunk = hunkPatch && hunkPatch.trim() ? sanitizeHunkPatch(cleanRel, hunkPatch) : undefined;
  if (preValidatedHunk && !preValidatedHunk.ok) {
    return { ok: false, filePath: cleanRel, error: preValidatedHunk.error };
  }

  const statusRes = runGit(["status", "--porcelain=v1", "--", cleanRel], realRepoRoot);
  if (!statusRes.ok) {
    return { ok: false, filePath: cleanRel, error: statusRes.stderr || "读取文件 Git 状态失败" };
  }
  const line = statusRes.stdout.split(/\r?\n/).find((item) => item.length >= 4);
  if (!line) {
    return { ok: true, filePath: cleanRel };
  }
  if (line.startsWith("??")) {
    try {
      unlinkSync(absTarget);
      return { ok: true, filePath: cleanRel };
    } catch (error) {
      return { ok: false, filePath: cleanRel, error: error instanceof Error ? error.message : "删除未跟踪文件失败" };
    }
  }

  const hasHead = runGit(["rev-parse", "--verify", "HEAD"], realRepoRoot).ok;
  if (!hasHead) {
    return { ok: false, filePath: cleanRel, error: "仓库尚未有初始提交，无法一键回退已暂存文件" };
  }
  if (preValidatedHunk?.ok) {
    const applyRes = spawnSync("git", ["apply", "-R", "--recount", "--whitespace=nowarn", "-"], {
      cwd: realRepoRoot,
      input: preValidatedHunk.patch,
      timeout: 6000,
      windowsHide: true,
      encoding: "utf8",
    });
    if (applyRes.status !== 0 || applyRes.error) {
      const msg = (applyRes.stderr || applyRes.error?.message || "").trim();
      return { ok: false, filePath: cleanRel, error: msg || "按段撤销未能匹配当前文件内容，请改用整文件撤销" };
    }
    return { ok: true, filePath: cleanRel };
  }
  runGit(["reset", "HEAD", "--", cleanRel], realRepoRoot);
  const checkoutRes = runGit(["checkout", "HEAD", "--", cleanRel], realRepoRoot);
  if (!checkoutRes.ok) {
    return { ok: false, filePath: cleanRel, error: checkoutRes.stderr || "撤销文件修改失败" };
  }
  return { ok: true, filePath: cleanRel };
}

export function commitWorkspaceChanges(
  rootWorkspace: string,
  scopedCwd: string | undefined,
  message: string,
  files?: string[],
): { ok: boolean; hash?: string; summary?: string; error?: string } {
  const cleanMsg = message.trim().slice(0, 500);
  if (!cleanMsg) return { ok: false, error: "提交说明不能为空" };
  const scoped = resolveContainedDir(rootWorkspace, scopedCwd);
  if (!scoped.ok) return { ok: false, error: scoped.error };
  const top = runGit(["rev-parse", "--show-toplevel"], scoped.dir);
  if (!top.ok) return { ok: false, error: "当前目录不是 Git 仓库，无法提交" };

  let realRoot: string;
  let realRepoRoot: string;
  try {
    realRoot = realpathSync.native(resolve(rootWorkspace));
    realRepoRoot = realpathSync.native(resolve(top.stdout.trim()));
  } catch {
    return { ok: false, error: "无法解析工作区路径" };
  }
  const cleanFiles = (files ?? [])
    .map((f) => f.trim().replaceAll("\\", "/"))
    .filter(Boolean);
  for (const relPath of cleanFiles) {
    if (relPath.startsWith("-")) return { ok: false, error: `非法文件路径：${relPath}` };
    const absTarget = resolve(realRepoRoot, relPath);
    const rootRel = relative(realRoot, absTarget);
    const repoRel = relative(realRepoRoot, absTarget);
    if (rootRel.startsWith("..") || isAbsolute(rootRel) || repoRel.startsWith("..") || isAbsolute(repoRel)) {
      return { ok: false, error: `提交路径超出授权工作区：${relPath}` };
    }
  }
  const stageArgs = cleanFiles.length > 0 ? ["add", "--", ...cleanFiles] : ["add", "-A", "--", "."];
  const addRes = runGit(stageArgs, realRepoRoot);
  if (!addRes.ok) return { ok: false, error: addRes.stderr || "暂存文件失败" };

  const diffCheck = runGit(["diff", "--cached", "--quiet"], realRepoRoot);
  if (diffCheck.ok) return { ok: false, error: "没有需要提交的已暂存改动" };

  const commitRes = runGit(["commit", "-m", cleanMsg, "--"], realRepoRoot);
  if (!commitRes.ok) return { ok: false, error: commitRes.stderr || commitRes.stdout || "Git 提交失败" };

  const hashRes = runGit(["rev-parse", "--short", "HEAD"], realRepoRoot);
  const hash = hashRes.ok ? hashRes.stdout.trim() : undefined;
  return {
    ok: true,
    ...(hash ? { hash } : {}),
    summary: `已提交 ${cleanFiles.length > 0 ? `${cleanFiles.length} 个文件` : "工作区改动"}${hash ? ` (${hash})` : ""}`,
  };
}

export function runWorkspaceCheckCommands(
  rootWorkspace: string,
  scopedCwd: string | undefined,
  commands: string[],
): { cwd: string; ok: boolean; passed: boolean; results: WorkspaceCheckItemResult[]; error?: string } {
  const cleanCmds = commands.map((c) => c.trim()).filter(Boolean).slice(0, 3);
  if (cleanCmds.length === 0) return { cwd: rootWorkspace, ok: false, passed: false, results: [], error: "未配置检查命令" };
  const scoped = resolveContainedDir(rootWorkspace, scopedCwd);
  if (!scoped.ok) return { cwd: rootWorkspace, ok: false, passed: false, results: [], error: scoped.error };

  const results: WorkspaceCheckItemResult[] = [];
  for (const command of cleanCmds) {
    if (command.length > 300) {
      results.push({ command, exitCode: 1, ok: false, durationMs: 0, output: "命令长度超过 300 字上限" });
      continue;
    }
    const startedAt = Date.now();
    const res = spawnSync(command, {
      cwd: scoped.dir,
      shell: true,
      timeout: 60_000,
      windowsHide: true,
      encoding: "utf8",
      maxBuffer: 2 * 1024 * 1024,
    });
    const combined = `${res.stdout ?? ""}${res.stderr ? `\n${res.stderr}` : ""}`.trim();
    const exitCode = typeof res.status === "number" ? res.status : 1;
    results.push({
      command,
      exitCode,
      ok: exitCode === 0 && !res.error,
      durationMs: Date.now() - startedAt,
      output: (res.error ? `${res.error.message}\n${combined}` : combined).slice(-2500),
    });
  }
  return {
    cwd: scoped.dir,
    ok: true,
    passed: results.every((item) => item.ok),
    results,
  };
}
