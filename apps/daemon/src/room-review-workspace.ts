import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { normalizeWorkspacePath, WORKSPACE_EXCLUDED_NAMES } from "../../../packages/protocol/src/index.ts";
import { inspectPermissionPath } from "./workspaces.ts";

const runGit = promisify(execFile);
const excluded = new Set([...WORKSPACE_EXCLUDED_NAMES, ".codex-artifacts", ".venv", "__pycache__", ".pytest_cache"]);
const MAX_REVIEW_BYTES = 256 * 1024 * 1024;

export function needsRoomReviewWorkspace(source: string): boolean {
  return existsSync(join(source, ".git")) && existsSync(join(source, ".codex-artifacts"));
}

export async function createRoomReviewWorkspace(source: string, signal?: AbortSignal): Promise<string> {
  // Use the live checkout, including modified and unignored new files.
  const { stdout } = await runGit("git", [
    "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ".",
    ...[...excluded].map((name) => `:(exclude,glob,icase)**/${name}/**`),
  ], { cwd: source, windowsHide: true, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 15_000, signal });
  signal?.throwIfAborted();
  const workspace = realpathSync.native(await mkdtemp(join(tmpdir(), "zoo-room-review-")));
  let bytes = 0;
  let files = 0;
  try {
    for (const relativePath of new Set(stdout.split("\0").filter(Boolean))) {
      signal?.throwIfAborted();
      if (relativePath.includes("\\") || relativePath.split("/").some((part) => excluded.has(part.toLowerCase()))) continue;
      const path = normalizeWorkspacePath(relativePath);
      if (path !== relativePath) continue;
      const checked = inspectPermissionPath(source, source, path);
      if (!checked.ok || !checked.existing || !checked.realPath) continue;
      const info = await stat(checked.realPath);
      if (!info.isFile() || info.nlink > 1) continue;
      bytes += info.size;
      if (bytes > MAX_REVIEW_BYTES) throw new Error("只读源码副本超过 256 MiB，请选择要评审的项目子目录。");
      const destination = join(workspace, path);
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(checked.realPath, destination);
      files++;
    }
    if (!files) throw new Error("没有找到可供评审的普通项目文件。");
    return workspace;
  } catch (error) {
    await rm(workspace, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
