import { createHash } from "node:crypto";
import { accessSync, constants, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

export function isRoomWorkspaceId(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,120}$/.test(value);
}

function pathKey(folder) {
  const absolute = resolve(folder);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

function grantFile(dataDirectory, roomId, folder) {
  const hash = createHash("sha256").update(JSON.stringify([roomId, pathKey(folder)])).digest("hex");
  return join(dataDirectory, "room-workspaces", hash);
}

export function grantRoomWorkspace(dataDirectory, roomId, selectedFolder) {
  if (!isRoomWorkspaceId(roomId)) throw new Error("群聊标识无效。");
  const folder = realpathSync.native(selectedFolder);
  if (!statSync(folder).isDirectory()) throw new Error("请选择文件夹。");
  accessSync(folder, constants.R_OK | constants.X_OK);
  const file = grantFile(dataDirectory, roomId, folder);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(file, pathKey(folder), { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch (error) {
    if (error?.code !== "EEXIST" || readFileSync(file, "utf8") !== pathKey(folder)) throw error;
  }
  return folder;
}

export function authorizedRoomWorkspace(dataDirectory, roomId, requested) {
  if (!dataDirectory || !isRoomWorkspaceId(roomId) || typeof requested !== "string" ||
      !isAbsolute(requested) || requested.length > 1000 || /[\r\n\0]/.test(requested)) return undefined;
  try {
    const expected = pathKey(requested);
    if (readFileSync(grantFile(dataDirectory, roomId, requested), "utf8") !== expected) return undefined;
    const real = realpathSync.native(requested);
    if (pathKey(real) !== expected || !statSync(real).isDirectory()) return undefined;
    accessSync(real, constants.R_OK | constants.X_OK);
    return real;
  } catch {
    return undefined;
  }
}
