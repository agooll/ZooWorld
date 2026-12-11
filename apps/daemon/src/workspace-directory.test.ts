import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveWorkspaceDirectory } from "./workspace-directory.ts";
import { authorizedRoomWorkspace, grantRoomWorkspace } from "../../desktop/room-workspaces.mjs";

test("群文件夹验证接受工作区内的绝对和相对路径，拒绝普通文件与越界目录", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "zoo-room-workspace-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, "workspace");
  const folder = join(root, "群项目");
  const outside = join(temp, "workspace-other");
  await mkdir(folder, { recursive: true });
  await mkdir(outside);
  await writeFile(join(root, "说明.txt"), "fixture");
  const canonicalRoot = await realpath(root);
  const expected = { ok: true, workspace: await realpath(folder) };
  assert.deepEqual(resolveWorkspaceDirectory(canonicalRoot, folder), expected);
  assert.deepEqual(resolveWorkspaceDirectory(canonicalRoot, "群项目"), expected);
  assert.match(JSON.stringify(resolveWorkspaceDirectory(canonicalRoot, "说明.txt")), /WORKSPACE_UNAVAILABLE/);
  assert.match(JSON.stringify(resolveWorkspaceDirectory(canonicalRoot, "目录已移动")), /WORKSPACE_UNAVAILABLE/);
  assert.match(JSON.stringify(resolveWorkspaceDirectory(canonicalRoot, outside)), /WORKSPACE_ESCAPE/);
  assert.match(JSON.stringify(resolveWorkspaceDirectory(canonicalRoot, "../workspace-other")), /WORKSPACE_ESCAPE/);

  await symlink(outside, join(root, "外部目录链接"), "junction");
  assert.match(JSON.stringify(resolveWorkspaceDirectory(canonicalRoot, "外部目录链接")), /WORKSPACE_LINK/);
  const approvedAlias = join(temp, "已授权目录链接");
  await symlink(root, approvedAlias, "junction");
  assert.deepEqual(resolveWorkspaceDirectory(canonicalRoot, join(approvedAlias, "群项目"), { configuredRoot: approvedAlias }), expected);
  assert.match(JSON.stringify(resolveWorkspaceDirectory(canonicalRoot, join(approvedAlias, "外部目录链接"), { configuredRoot: approvedAlias })), /WORKSPACE_LINK/);
});

test("验证只检查目录，群自己的文件夹在首次执行时创建", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "zoo-room-home-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = await realpath(temp);
  const cwd = ".aster-rooms/room_1";
  assert.match(JSON.stringify(resolveWorkspaceDirectory(root, cwd)), /WORKSPACE_UNAVAILABLE/);
  await assert.rejects(access(join(root, cwd)), { code: "ENOENT" });
  assert.deepEqual(resolveWorkspaceDirectory(root, cwd, { createRoomFolder: true }), { ok: true, workspace: join(root, cwd) });
});

test("桌面选择器的项目目录授权按群保存，其他群和替换后的目录链接不能复用授权", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "zoo-room-grants-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const data = join(temp, "desktop");
  const project1 = join(temp, "第一个项目");
  const project2 = join(temp, "第二个项目");
  await mkdir(project1);
  await mkdir(project2);

  const first = grantRoomWorkspace(data, "room-a", project1);
  const second = grantRoomWorkspace(data, "room-b", project2);
  assert.equal(authorizedRoomWorkspace(data, "room-a", first), first);
  assert.equal(authorizedRoomWorkspace(data, "room-b", second), second);
  assert.equal(authorizedRoomWorkspace(data, "room-a", second), undefined);
  assert.equal(authorizedRoomWorkspace(data, "room-b", first), undefined);
  assert.equal(authorizedRoomWorkspace(data, undefined, first), undefined);
  await rename(project1, join(temp, "原目录"));
  await symlink(second, project1, "junction");
  assert.equal(authorizedRoomWorkspace(data, "room-a", first), undefined);
});
