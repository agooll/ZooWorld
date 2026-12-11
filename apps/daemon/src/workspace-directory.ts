import { accessSync, constants, mkdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { WorkspaceDirectoryValidation } from "../../../packages/protocol/src/index.ts";
import { assertWorkspacePathSafe } from "./workspaces.ts";

type DirectoryResult = { ok: true; workspace: string } | Extract<WorkspaceDirectoryValidation, { ok: false }>;

function isOutside(pathFromRoot: string): boolean {
  return pathFromRoot === ".." || pathFromRoot.startsWith(`..${sep}`) || isAbsolute(pathFromRoot);
}

export function resolveWorkspaceDirectory(
  root: string,
  requested: unknown,
  options: { configuredRoot?: string; createRoomFolder?: boolean } = {},
): DirectoryResult {
  if (typeof requested !== "string" || !requested.trim() || requested.length > 1000 || /[\r\n\0]/.test(requested)) {
    return { ok: false, code: "WORKSPACE_INVALID", error: "工作目录格式无效。" };
  }
  const target = resolve(root, requested.trim());
  let pathFromRoot = relative(root, target);
  if (isOutside(pathFromRoot) && options.configuredRoot) {
    pathFromRoot = relative(options.configuredRoot, target);
  }
  if (isOutside(pathFromRoot)) {
    return { ok: false, code: "WORKSPACE_ESCAPE", error: "所选目录超出执行端授权范围。请选择已授权工作区内的文件夹，或在桌面端更改工作目录。" };
  }

  try {
    if (options.createRoomFolder && /^\.aster-rooms[\\/][a-zA-Z0-9_-]{1,80}$/.test(pathFromRoot)) {
      const check = assertWorkspacePathSafe(root, target, { allowMissing: true, requireDirectory: true });
      if (check.ok && check.missing) mkdirSync(check.realPath, { recursive: true });
    }
    const real = realpathSync.native(target);
    if (isOutside(relative(root, real))) {
      return { ok: false, code: "WORKSPACE_LINK", error: "所选目录经过链接后指向已授权工作区之外。请选择工作区内的实际文件夹。" };
    }
    if (statSync(real).isDirectory()) {
      accessSync(real, constants.R_OK | constants.X_OK);
      return { ok: true, workspace: real };
    }
  } catch {
    // A directory may have moved or become unreadable between selection and use.
  }
  return { ok: false, code: "WORKSPACE_UNAVAILABLE", error: "选中的路径无法作为工作目录。请确认文件夹仍存在且执行端可以访问。" };
}
