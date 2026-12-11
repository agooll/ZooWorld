import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRoomReviewWorkspace, needsRoomReviewWorkspace } from "./room-review-workspace.ts";
import { assertReadonlyWorkspaceUsable } from "./workspaces.ts";

test("群评审复制实际源码，避开扫描超限的产物及其越界链接", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "zoo-review-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const source = join(home, "repo");
  const artifacts = join(source, ".codex-artifacts");
  await mkdir(artifacts, { recursive: true });
  const git = (args: string[]) => execFileSync("git", args, { cwd: source, windowsHide: true });
  git(["init", "-q"]);
  await writeFile(join(source, "main.ts"), "original");
  git(["add", "main.ts"]);
  await writeFile(join(source, "main.ts"), "edited");
  await writeFile(join(source, "未跟踪.ts"), "new code");
  await writeFile(join(source, ".gitignore"), ".venv/\n");
  await mkdir(join(source, ".venv"));
  await writeFile(join(source, ".venv", "dependency"), "dependency");
  for (let i = 0; i < 12; i++) await writeFile(join(artifacts, `artifact-${i}`), "generated");
  const outside = join(home, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "external"), "outside the project");
  await symlink(outside, join(artifacts, "node_modules"), "junction");
  await symlink(outside, join(source, "linked-directory"), "junction");

  const canonical = await realpath(source);
  assert.equal(needsRoomReviewWorkspace(canonical), true);
  assert.equal((await assertReadonlyWorkspaceUsable(canonical, canonical, { maxEntries: 5 })).ok, false);
  const view = await createRoomReviewWorkspace(canonical);
  t.after(() => rm(view, { recursive: true, force: true }));
  assert.equal((await assertReadonlyWorkspaceUsable(view, view, { maxEntries: 5 })).ok, true);
  assert.equal(await readFile(join(view, "main.ts"), "utf8"), "edited");
  assert.equal(await readFile(join(view, "未跟踪.ts"), "utf8"), "new code");
  for (const path of [".codex-artifacts", ".venv", ".git", "linked-directory"]) {
    await assert.rejects(readFile(join(view, path)), { code: "ENOENT" });
  }
});
