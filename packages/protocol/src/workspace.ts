/**
 * P3 受控写工作区与结构化变更集的共享契约。
 *
 * 这里只做纯数据校验与规整，不读写文件、不执行命令。
 * Worker 与 daemon 必须使用同一份实现，避免两侧对“同一路径/同一资源”判断不一致。
 */

export type GoalStepAccessMode = "readonly" | "write";
export type ChangesetAction = "add" | "modify" | "delete";

/** 相对基线的单文件变更；content 只在 Worker 产物中冻结，daemon 合并时重新校验。 */
export interface StepChangesetEntry {
  /** 相对基线根目录的路径，统一使用正斜杠，不允许绝对路径或 `..`。 */
  path: string;
  action: ChangesetAction;
  /** add/modify 的最终内容摘要。 */
  sha256?: string;
  /** modify/delete 的基线内容摘要；add 为空。 */
  baseSha256?: string;
  /** add/modify 的冻结内容；utf8 文本或 base64 字节。 */
  content?: string;
  encoding?: "utf8" | "base64";
  bytes?: number;
}

export interface WorkspaceConflict {
  path: string;
  reason: string;
}

export const MAX_RESOURCE_KEYS = 16;
export const MAX_RESOURCE_KEY_LENGTH = 120;
export const MAX_CHANGESET_FILES = 200;
export const MAX_CHANGESET_CONTENT_BYTES = 256 * 1024;
export const MAX_BASELINE_FILES = 2_000;
export const MAX_BASELINE_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_BASELINE_TOTAL_BYTES = 64 * 1024 * 1024;
export const WORKSPACE_ROOT_TOKEN = ".aster-workspaces";

/** 硬性排除：既防止递归自拷贝，也避免把依赖目录和构建产物当成用户源码。 */
export const WORKSPACE_EXCLUDED_NAMES: readonly string[] = [
  ".aster-workspaces",
  ".aster-models.json",
  "node_modules",
  ".git",
  "dist",
  ".next",
  ".wrangler",
  ".turbo",
];

const SHA256_HEX = /^[a-f0-9]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * 声明式资源互斥键的统一规整器。
 * `" Shared:DB-Migration "` 与 `"shared:db-migration"` 必须得到同一个键。
 */
export function normalizeResourceKeys(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("resources 必须是字符串数组");
  if (value.length > MAX_RESOURCE_KEYS * 2) throw new Error(`resources 最多 ${MAX_RESOURCE_KEYS} 项`);
  const keys = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") throw new Error("resources 只能包含字符串");
    const key = item.trim().toLowerCase();
    if (!key) continue;
    if (key.length > MAX_RESOURCE_KEY_LENGTH) throw new Error(`资源键长度不能超过 ${MAX_RESOURCE_KEY_LENGTH}`);
    keys.add(key);
  }
  return [...keys].sort().slice(0, MAX_RESOURCE_KEYS);
}

/** 资源集合是否有交集；调用方只传已规整的键。 */
export function resourceKeysIntersect(left: readonly string[], right: readonly string[]): boolean {
  if (left.length === 0 || right.length === 0) return false;
  const set = new Set(left);
  return right.some((key) => set.has(key));
}

/** 相对路径规整：统一正斜杠、去掉 `./`，拒绝绝对路径、盘符、`..` 和 Windows 保留字符。 */
export function normalizeWorkspacePath(value: string): string {
  let path = value.trim().replace(/\\/g, "/");
  while (path.startsWith("./")) path = path.slice(2);
  if (!path) throw new Error("路径不能为空");
  if (path.length > 400) throw new Error("路径过长");
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) throw new Error("只允许相对路径");
  if (path.includes("\0") || path.includes(":")) throw new Error("路径包含非法字符");
  const segments = path.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error("路径包含非法片段");
  }
  return segments.join("/");
}

/**
 * 校验并规整结构化变更集。
 * 规则：每个路径最多一条；add/modify 必须有 sha256 与 content；modify/delete 必须有 baseSha256。
 */
export function normalizeChangeset(value: unknown): StepChangesetEntry[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("变更集必须是数组");
  if (value.length > MAX_CHANGESET_FILES) throw new Error(`变更集最多 ${MAX_CHANGESET_FILES} 个文件`);
  const seen = new Set<string>();
  let totalBytes = 0;
  const entries: StepChangesetEntry[] = [];
  for (const raw of value) {
    if (!isRecord(raw)) throw new Error("变更集条目必须是对象");
    const path = normalizeWorkspacePath(textOf(raw.path));
    if (path.split("/").some((segment) => WORKSPACE_EXCLUDED_NAMES.includes(segment))) {
      throw new Error(`变更集不能操作被排除的路径：${path}`);
    }
    if (seen.has(path)) throw new Error(`变更集路径重复：${path}`);
    seen.add(path);
    const action = textOf(raw.action) as ChangesetAction;
    if (action !== "add" && action !== "modify" && action !== "delete") {
      throw new Error(`变更集动作无效：${path}`);
    }
    const entry: StepChangesetEntry = { path, action };
    if (action === "add" || action === "modify") {
      const sha256 = textOf(raw.sha256);
      if (!SHA256_HEX.test(sha256)) throw new Error(`变更集缺少有效 sha256：${path}`);
      const content = textOf(raw.content);
      if (!content && raw.content !== "") throw new Error(`变更集缺少文件内容：${path}`);
      const encoding = raw.encoding === "base64" ? "base64" : "utf8";
      const bytes = typeof raw.bytes === "number" && Number.isFinite(raw.bytes) && raw.bytes >= 0
        ? Math.floor(raw.bytes)
        : encoding === "utf8"
          ? new TextEncoder().encode(content).length
          : Math.floor(content.length * 3 / 4);
      totalBytes += bytes;
      if (totalBytes > MAX_CHANGESET_CONTENT_BYTES) throw new Error("变更集内容超过总大小上限");
      entry.sha256 = sha256;
      entry.content = content;
      entry.encoding = encoding;
      entry.bytes = bytes;
    }
    if (action === "modify" || action === "delete") {
      const baseSha256 = textOf(raw.baseSha256);
      if (!SHA256_HEX.test(baseSha256)) throw new Error(`变更集缺少有效 baseSha256：${path}`);
      entry.baseSha256 = baseSha256;
    }
    entries.push(entry);
  }
  return entries.sort((left, right) => left.path.localeCompare(right.path));
}

/** 供测试与审计使用的稳定摘要输入：去掉易变字段，只保留内容身份。 */
export function changesetIdentity(entries: StepChangesetEntry[]): string {
  return JSON.stringify(entries
    .map((entry) => ({ path: entry.path, action: entry.action, sha256: entry.sha256 ?? null, baseSha256: entry.baseSha256 ?? null }))
    .sort((left, right) => left.path.localeCompare(right.path)));
}
