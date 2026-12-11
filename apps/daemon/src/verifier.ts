import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { GoalProbeResult, GoalProbeSpec } from "../../../packages/protocol/src/index.ts";
import { normalizeProbePath } from "../../../packages/protocol/src/index.ts";

/**
 * daemon 端独立验收探针。
 *
 * 只支持声明式规则，不执行命令或脚本。路径、符号链接和大小限制在应用层完成，
 * 这不是操作系统沙箱；并发替换 junction 的 TOCTOU 竞态无法在此彻底消除，
 * 但会在文档和验收记录中明确这条边界，不能宣称 OS 级隔离。
 */

const MAX_READ_BYTES = 256 * 1024;

function fail(spec: GoalProbeSpec, code: string, message: string): GoalProbeResult {
  return { id: spec.id, kind: spec.kind, path: spec.path, status: "fail", code, message };
}

function unknown(spec: GoalProbeSpec, code: string, message: string): GoalProbeResult {
  return { id: spec.id, kind: spec.kind, path: spec.path, status: "unverifiable", code, message };
}

function isAbsoluteLike(value: string): boolean {
  if (/^[a-zA-Z]:/.test(value)) return true;
  if (/^(?:\\\\|\/\/)/.test(value)) return true;
  return isAbsolute(value) || value.startsWith("/") || value.startsWith("\\");
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  if (!rel || rel === "") return false;
  if (rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../")) return false;
  return !isAbsolute(rel);
}

function insideOrEqual(root: string, target: string): boolean {
  const rel = relative(root, target);
  if (rel === "") return true;
  if (rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../")) return false;
  return !isAbsolute(rel);
}

type SafeFile = { ok: true; realPath: string; size: number; fd: number } | { ok: false; code: string; message: string };

function openRegularFile(root: string, spec: GoalProbeSpec): SafeFile {
  const raw = spec.path;
  if (!raw || raw.includes("\0")) return { ok: false, code: "INVALID_PATH", message: "路径为空或包含非法字符" };
  if (isAbsoluteLike(raw)) return { ok: false, code: "PATH_ESCAPE", message: "只允许 workspace 内的相对路径" };
  const resolved = resolve(root, raw);
  if (!inside(root, resolved)) return { ok: false, code: "PATH_ESCAPE", message: "路径超出 workspace 边界" };
  let stat;
  try {
    stat = lstatSync(resolved);
  } catch {
    return { ok: false, code: "NOT_FOUND", message: "文件不存在" };
  }
  if (stat.isSymbolicLink()) return { ok: false, code: "SYMLINK_REJECTED", message: "禁止符号链接或 junction" };
  if (!stat.isFile()) return { ok: false, code: "NOT_REGULAR_FILE", message: "只允许普通文件" };
  let realParent: string;
  let realTarget: string;
  try {
    realParent = realpathSync.native(dirname(resolved));
    realTarget = realpathSync.native(resolved);
  } catch {
    return { ok: false, code: "NOT_FOUND", message: "文件真实路径无法解析" };
  }
  // 父目录 realpath 之后必须仍在真实 workspace 内，封死父链软链逃逸。
  if (!inside(root, realTarget) || !insideOrEqual(root, realParent)) {
    return { ok: false, code: "PATH_ESCAPE", message: "真实路径超出 workspace 边界" };
  }
  let fd: number;
  try {
    fd = openSync(realTarget, "r");
  } catch {
    return { ok: false, code: "READ_FAILED", message: "文件无法读取" };
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) {
      closeSync(fd);
      return { ok: false, code: "NOT_REGULAR_FILE", message: "打开后不是普通文件" };
    }
    return { ok: true, realPath: realTarget, size: opened.size, fd };
  } catch {
    closeSync(fd);
    return { ok: false, code: "READ_FAILED", message: "文件状态无法读取" };
  }
}

function readBounded(fd: number, size: number): { ok: true; text: string } | { ok: false; code: string; message: string } {
  if (size > MAX_READ_BYTES) {
    return { ok: false, code: "FILE_TOO_LARGE", message: "文件超过 256KiB 验收读取上限" };
  }
  const length = Math.min(size + 1, MAX_READ_BYTES + 1);
  const buffer = Buffer.alloc(Math.max(1, length));
  try {
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    if (read > MAX_READ_BYTES) {
      return { ok: false, code: "FILE_TOO_LARGE", message: "读取时发现文件超过 256KiB 上限" };
    }
    return { ok: true, text: buffer.subarray(0, read).toString("utf8").replace(/^\uFEFF/, "") };
  } catch {
    return { ok: false, code: "READ_FAILED", message: "文件读取失败" };
  }
}

function jsonValueAt(value: unknown, path: string): { found: boolean; value?: unknown } {
  const segments: Array<string | number> = [];
  const pattern = /([^.[\]]+)|\[(\d+)\]/g;
  for (const match of path.matchAll(pattern)) {
    if (match[1] !== undefined) segments.push(match[1]);
    else if (match[2] !== undefined) segments.push(Number(match[2]));
  }
  if (segments.length === 0) return { found: false };
  let current: unknown = value;
  for (const segment of segments) {
    if (typeof segment === "number") {
      if (!Array.isArray(current) || segment >= current.length) return { found: false };
      current = current[segment];
    } else {
      if (!current || typeof current !== "object" || Array.isArray(current)) return { found: false };
      if (!Object.prototype.hasOwnProperty.call(current, segment)) return { found: false };
      current = (current as Record<string, unknown>)[segment];
    }
  }
  return { found: true, value: current };
}

export function verifyProbe(workspace: string, spec: GoalProbeSpec): GoalProbeResult {
  try {
    let root: string;
    try {
      root = realpathSync.native(workspace);
    } catch {
      return unknown(spec, "WORKSPACE_UNAVAILABLE", "workspace 不存在或无法解析");
    }
    const opened = openRegularFile(root, spec);
    if (!opened.ok) return fail(spec, opened.code, opened.message);
    try {
      if (opened.size > MAX_READ_BYTES) {
        return fail(spec, "FILE_TOO_LARGE", "文件超过 256KiB 验收上限");
      }
      if (spec.kind === "file_exists") return { id: spec.id, kind: spec.kind, path: spec.path, status: "pass" };
      const content = readBounded(opened.fd, opened.size);
      if (!content.ok) return fail(spec, content.code, content.message);
      if (spec.kind === "file_contains") {
        const missing = (spec.contains ?? []).filter((text) => !content.text.includes(text));
        return missing.length === 0
          ? { id: spec.id, kind: spec.kind, path: spec.path, status: "pass" }
          : fail(spec, "MISSING_TEXT", `文件缺少 ${missing.length}/${spec.contains?.length ?? 0} 项必需文本`);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(content.text) as unknown;
      } catch {
        return fail(spec, "JSON_INVALID", "文件不是有效 JSON");
      }
      const found = jsonValueAt(parsed, spec.jsonPath ?? "");
      if (!found.found) return fail(spec, "JSON_PATH_MISSING", "JSON 字段路径不存在");
      if (found.value !== spec.expected) return fail(spec, "JSON_VALUE_MISMATCH", "JSON 字段值与期望不一致");
      return { id: spec.id, kind: spec.kind, path: spec.path, status: "pass" };
    } finally {
      closeSync(opened.fd);
    }
  } catch {
    return unknown(spec, "PROBE_INTERNAL_ERROR", "验收探针执行失败");
  }
}

export function verifyProbes(workspace: string, specs: GoalProbeSpec[]): GoalProbeResult[] {
  return specs.map((spec) => verifyProbe(workspace, spec));
}

export function workspaceLabel(workspace: string): string {
  // 只返回稳定的短标识，避免回传本机绝对路径。
  const base = normalizeProbePath(workspace).split("/").filter(Boolean).pop();
  return base ? `<workspace:${base}>` : "<workspace>";
}
