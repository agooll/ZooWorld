import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const BRAND_SCHEMA_VERSION = 1;
const PRODUCT_NAME = "Zoo World";

export function resolveDesktopExecutable({
  rootDir = process.cwd(),
  platform = process.platform,
  existsFn = existsSync,
  resolveDefaultElectron,
} = {}) {
  const distDir = join(rootDir, "node_modules", "electron", "dist");
  if (platform === "win32") {
    const brandedExe = join(distDir, "ZooWorld.exe");
    if (existsFn(brandedExe)) return brandedExe;
    return join(distDir, "electron.exe");
  }
  if (resolveDefaultElectron) return resolveDefaultElectron();
  try {
    const req = createRequire(import.meta.url);
    return req("electron");
  } catch {
    return join(rootDir, "node_modules", ".bin", "electron");
  }
}

function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return {};
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) ?? {};
  } catch {
    return {};
  }
}

function stampWindowsExe({ rootDir, sourceExe, targetExe, rceditExe, iconIco, internalName, originalFilename, log }) {
  const tempExe = `${targetExe}.${process.pid}.tmp.exe`;
  try {
    copyFileSync(sourceExe, tempExe);
    const result = spawnSync(
      rceditExe,
      [
        relative(rootDir, tempExe),
        "--set-icon",
        relative(rootDir, iconIco),
        "--set-version-string",
        "ProductName",
        PRODUCT_NAME,
        "--set-version-string",
        "FileDescription",
        PRODUCT_NAME,
        "--set-version-string",
        "InternalName",
        internalName,
        "--set-version-string",
        "OriginalFilename",
        originalFilename,
      ],
      { cwd: rootDir, stdio: "pipe", encoding: "utf8", windowsHide: true },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) {
      const detail = `${result.stderr ?? ""}${result.stdout ?? ""}`.trim();
      throw new Error(`rcedit failed (${result.status})${detail ? `: ${detail}` : ""}`);
    }
    renameSync(tempExe, targetExe);
    return { updated: true, locked: false };
  } catch (error) {
    if (error && (error.code === "EPERM" || error.code === "EBUSY" || error.code === "EACCES")) {
      log?.(`[Zoo World] ${originalFilename} 正在运行中，暂跳过就地覆盖；将由 ZooWorld.exe 提供完整图标与名称。`);
      return { updated: false, locked: true };
    }
    throw error;
  } finally {
    rmSync(tempExe, { force: true });
  }
}

/**
 * Stamps Zoo World's .ico and version metadata into a local Windows runtime executable
 * (`node_modules/electron/dist/ZooWorld.exe`, plus `electron.exe` when unlocked) so Windows 11
 * taskbar grouping, class icons, and notifications never fall back to Electron's default icon.
 */
export function brandDesktopRuntime({ rootDir = process.cwd(), platform = process.platform, log = console.log } = {}) {
  if (platform !== "win32") return { skipped: true, reason: "non-win32" };

  const distDir = join(rootDir, "node_modules", "electron", "dist");
  const electronExe = join(distDir, "electron.exe");
  const brandedExe = join(distDir, "ZooWorld.exe");
  const rceditExe = join(rootDir, "node_modules", "electron-winstaller", "vendor", "rcedit.exe");
  const iconIco = join(rootDir, "apps", "desktop", "assets", "icon.ico");
  const stampPath = join(distDir, ".zoo-world-brand.json");

  if (!existsSync(electronExe) || !existsSync(rceditExe) || !existsSync(iconIco)) {
    return { skipped: true, reason: "missing-binary-or-icon" };
  }

  const iconSha256 = createHash("sha256").update(readFileSync(iconIco)).digest("hex");
  const electronPkg = readJsonSafe(join(rootDir, "node_modules", "electron", "package.json"));
  const electronVersion = typeof electronPkg.version === "string" ? electronPkg.version : "";
  const prev = readJsonSafe(stampPath);
  const currentElectronSize = statSync(electronExe).size;
  const electronWasReplaced =
    typeof prev.stampedElectronSize === "number" && prev.stampedElectronSize !== currentElectronSize;

  const needsBranded =
    !existsSync(brandedExe) ||
    electronWasReplaced ||
    prev.brandSchemaVersion !== BRAND_SCHEMA_VERSION ||
    prev.iconSha256 !== iconSha256 ||
    prev.electronVersion !== electronVersion ||
    prev.productName !== PRODUCT_NAME;

  const needsElectron =
    electronWasReplaced ||
    prev.brandSchemaVersion !== BRAND_SCHEMA_VERSION ||
    prev.electronStampedIconSha256 !== iconSha256 ||
    prev.electronVersion !== electronVersion;

  let brandedUpdated = false;
  let electronUpdated = false;

  if (needsBranded) {
    const res = stampWindowsExe({
      rootDir,
      sourceExe: electronExe,
      targetExe: brandedExe,
      rceditExe,
      iconIco,
      internalName: "ZooWorld",
      originalFilename: "ZooWorld.exe",
      log,
    });
    brandedUpdated = res.updated;
  }

  if (needsElectron) {
    const res = stampWindowsExe({
      rootDir,
      sourceExe: electronExe,
      targetExe: electronExe,
      rceditExe,
      iconIco,
      internalName: "ZooWorld",
      originalFilename: "electron.exe",
      log,
    });
    electronUpdated = res.updated;
  }

  if (brandedUpdated || electronUpdated) {
    const nextStamp = {
      brandSchemaVersion: BRAND_SCHEMA_VERSION,
      productName: PRODUCT_NAME,
      iconSha256,
      electronVersion,
      electronStampedIconSha256: electronUpdated ? iconSha256 : (prev.electronStampedIconSha256 ?? null),
      stampedElectronSize: electronUpdated ? statSync(electronExe).size : (prev.stampedElectronSize ?? null),
      updatedAt: new Date().toISOString(),
    };
    writeFileSync(stampPath, JSON.stringify(nextStamp, null, 2));
  }

  return { skipped: false, brandedExe, brandedUpdated, electronUpdated };
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  const result = brandDesktopRuntime();
  if (!result.skipped) {
    console.log(
      `Desktop branding ready (ZooWorld.exe: ${result.brandedUpdated ? "updated" : "current"}, electron.exe: ${result.electronUpdated ? "updated" : "unchanged"}).`,
    );
  }
}
