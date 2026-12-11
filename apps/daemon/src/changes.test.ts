import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { commitWorkspaceChanges, inspectWorkspaceChanges, revertWorkspaceFile, runWorkspaceCheckCommands } from "./changes.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(args: string[], cwd: string): void {
  execFileSync("git", args, { cwd, windowsHide: true, encoding: "utf8" });
}

test.after(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })));
});

test("非 Git 目录优雅降级返回 isGitRepo=false", () => {
  const dir = makeTempDir("aster-changes-nongit-");
  writeFileSync(join(dir, "note.txt"), "hello", "utf8");
  const result = inspectWorkspaceChanges(dir);
  assert.equal(result.isGitRepo, false);
  assert.deepEqual(result.files, []);
  assert.equal(result.error, undefined);
});

test("只授权仓库中的子目录时，不加载上级仓库的 Git 变更", () => {
  const repo = makeTempDir("aster-changes-parent-");
  git(["init"], repo);
  const scoped = join(repo, "selected");
  mkdirSync(scoped);
  writeFileSync(join(repo, "outside.txt"), "fixture");
  const result = inspectWorkspaceChanges(scoped);
  assert.deepEqual(result.files, []);
  assert.ok(result.error);
});

test("Git 仓库准确返回已修改、已暂存和未跟踪文件的行级 diff", () => {
  const repo = makeTempDir("aster-changes-git-");
  git(["init"], repo);
  git(["config", "user.email", "test@example.com"], repo);
  git(["config", "user.name", "Aster Test"], repo);
  writeFileSync(join(repo, "README.md"), "line1\nline2\n", "utf8");
  git(["add", "README.md"], repo);
  git(["commit", "-m", "init"], repo);

  writeFileSync(join(repo, "README.md"), "line1\nline2-updated\nline3\n", "utf8");
  writeFileSync(join(repo, "fresh.ts"), "export const x = 1;\n", "utf8");
  mkdirSync(join(repo, "sub"), { recursive: true });
  writeFileSync(join(repo, "sub", "staged.txt"), "staged line\n", "utf8");
  git(["add", "sub/staged.txt"], repo);

  const result = inspectWorkspaceChanges(repo);
  assert.equal(result.isGitRepo, true);
  assert.equal(result.error, undefined);
  const byPath = new Map(result.files.map((item) => [item.path, item]));
  const readme = byPath.get("README.md");
  assert.ok(readme);
  assert.equal(readme.status, "modified");
  assert.equal(readme.additions, 2);
  assert.equal(readme.deletions, 1);
  assert.match(readme.diff, /\+line2-updated/);

  const fresh = byPath.get("fresh.ts");
  assert.ok(fresh);
  assert.equal(fresh.status, "untracked");
  assert.equal(fresh.additions, 1);
  assert.match(fresh.diff, /\+export const x = 1;/);

  const staged = byPath.get("sub/staged.txt");
  assert.ok(staged);
  assert.equal(staged.status, "added");
  assert.equal(staged.additions, 1);
});

test("拒绝越界 scopedCwd 路径", () => {
  const root = makeTempDir("aster-changes-root-");
  const outside = makeTempDir("aster-changes-outside-");
  const escape = inspectWorkspaceChanges(root, outside);
  assert.equal(escape.isGitRepo, false);
  assert.ok(escape.error);
});

test("revertWorkspaceFile：回退已修改文件、删除未跟踪文件并拒绝路径逃逸和 .git", () => {
  const repo = makeTempDir("aster-changes-revert-");
  git(["init"], repo);
  git(["config", "user.email", "test@example.com"], repo);
  git(["config", "user.name", "Aster Test"], repo);
  writeFileSync(join(repo, "app.txt"), "original\n", "utf8");
  git(["add", "app.txt"], repo);
  git(["commit", "-m", "init"], repo);

  writeFileSync(join(repo, "app.txt"), "modified\n", "utf8");
  writeFileSync(join(repo, "untracked.tmp"), "temp\n", "utf8");

  const esc = revertWorkspaceFile(repo, undefined, "../outside.txt");
  assert.equal(esc.ok, false);
  const gitReject = revertWorkspaceFile(repo, undefined, ".git/config");
  assert.equal(gitReject.ok, false);

  const revertedMod = revertWorkspaceFile(repo, undefined, "app.txt");
  assert.equal(revertedMod.ok, true);
  assert.equal(readFileSync(join(repo, "app.txt"), "utf8").replace(/\r\n/g, "\n"), "original\n");

  const revertedUntracked = revertWorkspaceFile(repo, undefined, "untracked.tmp");
  assert.equal(revertedUntracked.ok, true);
  assert.equal(existsSync(join(repo, "untracked.tmp")), false);
});

test("commitWorkspaceChanges 与 runWorkspaceCheckCommands 正常提交并拦截越界目录", () => {
  const repo = makeTempDir("aster-changes-commit-");
  git(["init"], repo);
  git(["config", "user.email", "test@example.com"], repo);
  git(["config", "user.name", "Aster Test"], repo);
  writeFileSync(join(repo, "a.txt"), "hello\n", "utf8");
  git(["add", "a.txt"], repo);
  git(["commit", "-m", "init"], repo);

  writeFileSync(join(repo, "a.txt"), "hello v2\n", "utf8");
  writeFileSync(join(repo, "b.txt"), "keep dirty\n", "utf8");

  const emptyCommit = commitWorkspaceChanges(repo, undefined, "  ");
  assert.equal(emptyCommit.ok, false);

  const partialCommit = commitWorkspaceChanges(repo, undefined, "feat: update a.txt", ["a.txt"]);
  assert.equal(partialCommit.ok, true);
  assert.ok(partialCommit.hash);
  const remaining = inspectWorkspaceChanges(repo);
  assert.deepEqual(remaining.files.map((f) => f.path), ["b.txt"]);

  const checkOk = runWorkspaceCheckCommands(repo, undefined, ['node -e "process.exit(0)"', 'node -e "process.exit(1)"']);
  assert.equal(checkOk.ok, true);
  assert.equal(checkOk.passed, false);
  assert.equal(checkOk.results.length, 2);
  assert.equal(checkOk.results[0].ok, true);
  assert.equal(checkOk.results[1].ok, false);
});

test("inspectWorkspaceChanges 返回近期提交列表，revertWorkspaceFile 支持单 hunk 精准撤回", () => {
  const repo = makeTempDir("aster-changes-hunk-");
  git(["init"], repo);
  git(["config", "user.email", "test@example.com"], repo);
  git(["config", "user.name", "Aster Test"], repo);
  const originalLines = Array.from({ length: 24 }, (_, idx) => `line-${idx + 1}`);
  writeFileSync(join(repo, "multi.txt"), `${originalLines.join("\n")}\n`, "utf8");
  git(["add", "multi.txt"], repo);
  git(["commit", "-m", "chore: initial multi-line file"], repo);

  const modifiedLines = [...originalLines];
  modifiedLines[1] = "line-2-changed";
  modifiedLines[21] = "line-22-changed";
  writeFileSync(join(repo, "multi.txt"), `${modifiedLines.join("\n")}\n`, "utf8");

  const inspected = inspectWorkspaceChanges(repo);
  assert.equal(inspected.isGitRepo, true);
  assert.ok(Array.isArray(inspected.commits) && inspected.commits.length >= 1);
  assert.equal(inspected.commits[0]?.summary, "chore: initial multi-line file");

  const fileDiff = inspected.files.find((f) => f.path === "multi.txt")?.diff ?? "";
  const hunkStarts = [...fileDiff.matchAll(/^@@ .*$/gm)];
  assert.equal(hunkStarts.length, 2);
  const splitIdx = hunkStarts[1]!.index!;
  const firstHunkPatch = fileDiff.slice(0, splitIdx);

  // 路径不匹配的单 hunk 补丁必须被拦截
  const badHunk = revertWorkspaceFile(repo, undefined, "other.txt", firstHunkPatch);
  assert.equal(badHunk.ok, false);

  // 仅撤回第 1 个 hunk，第 2 个 hunk 的改动保留
  const revertedHunk = revertWorkspaceFile(repo, undefined, "multi.txt", firstHunkPatch);
  assert.equal(revertedHunk.ok, true);
  const afterContent = readFileSync(join(repo, "multi.txt"), "utf8").replace(/\r\n/g, "\n");
  assert.equal(afterContent.includes("line-2\n"), true);
  assert.equal(afterContent.includes("line-22-changed\n"), true);
});
