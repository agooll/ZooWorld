import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { opendir, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { StepChangesetEntry, WorkspaceConflict } from "../../../packages/protocol/src/index.ts";
import {
  MAX_BASELINE_FILES,
  MAX_BASELINE_FILE_BYTES,
  MAX_BASELINE_TOTAL_BYTES,
  MAX_CHANGESET_CONTENT_BYTES,
  WORKSPACE_EXCLUDED_NAMES,
  WORKSPACE_ROOT_TOKEN,
  normalizeChangeset,
  normalizeWorkspacePath,
} from "../../../packages/protocol/src/index.ts";

/**
 * P3 受控写工作区。
 *
 * 设计边界：
 * - 只操作 daemon 授权根目录内的路径，拒绝绝对路径、`..`、盘符和符号链接逃逸。
 * - 基线是 daemon 托管的一份真实副本：`.aster-workspaces/<goalId>/baseline/`，
 *   后续每个尝试都从基线复制，而不是再次扫描可能已被用户改动的主工作区。
 * - 主工作区只在 writeback 阶段被修改，并且逐个文件核对基线 SHA256。
 * - 清理失败只记录并延迟重试，绝不因为 Windows 句柄占用抛出未捕获异常。
 */

const EXCLUDED = new Set(WORKSPACE_EXCLUDED_NAMES);
const SHA256_HEX = /^[a-f0-9]{64}$/;
const MAX_ATTEMPT = 50;

export interface BaselineManifest {
  goalId: string;
  /** 基线来源相对令牌；空字符串表示 daemon 根目录。 */
  source: string;
  createdAt: number;
  digest: string;
  files: Array<{ path: string; sha256: string; bytes: number }>;
}

export interface PrepareResult {
  workspace: string;
  baselineDigest: string;
  fileCount: number;
}

export interface SnapshotResult {
  changeset: StepChangesetEntry[];
}

export interface MergeResult {
  changeset: StepChangesetEntry[];
  conflicts: WorkspaceConflict[];
}

export interface WritebackResult {
  changeset: StepChangesetEntry[];
  conflicts: WorkspaceConflict[];
}

const baselineLocks = new Map<string, Promise<BaselineManifest>>();
/**
 * 延迟清理队列：规范键（与路径锁同口径）→ 授权根、原始路径与条目代次。
 * 重试前重新做授权根与链接复核；代次用于区分“同路径被重建接管或重新登记”的旧条目。
 */
const deferredCleanup = new Map<string, { root: string; path: string; seq: number }>();
let deferredCleanupSeq = 0;
/** 同一路径的删除/重建互斥，避免延迟清理删掉刚重建的新副本。 */
const pathLocks = new Map<string, Promise<void>>();
/** 仅测试使用：模拟 Windows EBUSY/EPERM 句柄占用；生产始终为 undefined。 */
let cleanupFaultForTest: ((path: string) => boolean) | undefined;
/** 仅测试使用：在删除/接管前插入确定性同步点，验证两条操作确实交错；生产始终为 undefined。 */
let cleanupStepHookForTest: ((stage: string, path: string) => void | Promise<void>) | undefined;

function pathLockKey(target: string): string {
  // Windows 大小写与分隔符差异都指向同一实体，用规范化键串行化。
  const normalized = resolve(target);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

async function withPathLock<T>(target: string, task: () => Promise<T>): Promise<T> {
  const key = pathLockKey(target);
  const held = pathLocks.get(key);
  if (held) {
    // 仅测试使用：让交错用例显式得知自己已排在同目标路径锁之后，不靠固定等待时间推断排队。
    void cleanupStepHookForTest?.("path-lock-queued", target);
  }
  const previous = held ?? Promise.resolve();
  const run = previous.then(task, task);
  const settled: Promise<void> = run.then(() => undefined, () => undefined);
  pathLocks.set(key, settled);
  try {
    return await run;
  } finally {
    if (pathLocks.get(key) === settled) pathLocks.delete(key);
  }
}

/** 延迟清理条目与路径锁必须使用同一规范键，否则同目录不同大小写会形成互不可见的条目。 */
function deferredCleanupKey(target: string): string {
  return pathLockKey(target);
}

function registerDeferredCleanup(root: string, target: string): void {
  // 代次单调递增：同路径重新登记后，旧循环持有的快照不能再删除新目标。
  deferredCleanupSeq += 1;
  deferredCleanup.set(deferredCleanupKey(target), { root, path: target, seq: deferredCleanupSeq });
}

function forgetDeferredCleanup(target: string): void {
  deferredCleanup.delete(deferredCleanupKey(target));
}

/**
 * 删除单个普通文件：只把 ENOENT 当作“已删除”。
 * 本机 Node v24.12.0 在含非 ASCII 字符的路径上 `rmSync(file, { force: true })` 会静默不删除，
 * 因此单文件统一走 `unlinkSync`。
 */
function removeFileStrict(absolute: string): void {
  try {
    unlinkSync(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error;
  }
}

/** 删除目录：目录统一走异步 `rm`（同一 Node 版本下 `rmSync` 对目录会静默 no-op）。 */
async function removeDirRecursive(absolute: string): Promise<void> {
  await rm(absolute, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}

function sha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function tokenOf(value: unknown, label: string, max = 120): string {
  if (typeof value !== "string") throw new Error(`${label} 无效`);
  const token = value.trim();
  if (!token || token.length > max || !/^[A-Za-z0-9._-]+$/.test(token) || token === "." || token === "..") {
    throw new Error(`${label} 无效`);
  }
  return token;
}

function attemptOf(value: unknown): number {
  const attempt = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > MAX_ATTEMPT) throw new Error("尝试次数无效");
  return attempt;
}

/** 只允许根目录内的相对路径；越界直接拒绝，不做“尽力修正”。 */
function safeJoin(root: string, token: string): string {
  const normalized = normalizeWorkspacePath(token);
  const target = resolve(root, normalized);
  const rel = relative(root, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error("路径超出授权工作区");
  return target;
}

function excludeByName(name: string): boolean {
  return EXCLUDED.has(name.toLowerCase()) || EXCLUDED.has(name);
}

function walkFiles(
  root: string,
  onFile: (absolute: string, relativePath: string, size: number) => void,
  options: { rejectHardlinks?: boolean } = {},
): void {
  const stack: Array<{ absolute: string; relativePath: string }> = [{ absolute: root, relativePath: "" }];
  let seen = 0;
  while (stack.length > 0) {
    const current = stack.pop()!;
    let names: string[];
    try {
      names = readdirSync(current.absolute);
    } catch {
      continue;
    }
    names.sort();
    for (const name of names) {
      if (excludeByName(name)) continue;
      const absolute = resolve(current.absolute, name);
      const relativePath = current.relativePath ? `${current.relativePath}/${name}` : name;
      let stat;
      try {
        stat = lstatSync(absolute);
      } catch {
        continue;
      }
      // 符号链接不进入基线，避免把工作区外内容复制进来或在写回时逃逸。
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        stack.push({ absolute, relativePath });
        continue;
      }
      if (!stat.isFile()) continue;
      if (options.rejectHardlinks && stat.nlink > 1) {
        // 复制会把多硬链接洗成单链接普通文件，从而绕过 readonly 的 nlink 检查；准备阶段直接失败关闭。
        throw new Error(`基线来源包含多硬链接文件（nlink=${stat.nlink}）：${relativePath}`);
      }
      seen += 1;
      if (seen > MAX_BASELINE_FILES) throw new Error(`基线文件数超过上限 ${MAX_BASELINE_FILES}`);
      onFile(absolute, relativePath, stat.size);
    }
  }
}

function goalDir(root: string, goalId: string): string {
  return safeJoin(root, `${WORKSPACE_ROOT_TOKEN}/${goalId}`);
}

export interface WorkspacePathCheck {
  ok: true;
  /** 目标的真实路径；目标不存在时为最近已存在祖先的真实路径加上全部剩余分量。 */
  realPath: string;
  missing: boolean;
}

export type WorkspacePathFailure = {
  ok: false;
  code: ReadonlyWorkspaceFailureCode;
  path?: string;
  reason: string;
};

export interface WorkspacePathGuardOptions {
  /** 目标允许尚不存在：只逐级校验最近的已存在祖先，剩余尾部视为待创建。 */
  allowMissing?: boolean;
  /** 已存在的目标必须是目录（prepare/merge/cleanup/snapshot）。 */
  requireDirectory?: boolean;
}

/**
 * daemon 内部受控路径的静态边界检查，复用 readonly 的根/逐级/真实路径规则：
 * 1. root 自身不能是符号链接或 junction，且必须是目录；
 * 2. 目标词法上必须在 root 内；
 * 3. root 到目标（或最近已存在祖先）的每一级都不能是链接，中间分量必须是真实目录；
 * 4. 目标的真实路径仍必须在 root 的真实路径内。
 *
 * 只校验、不删除也不修复用户链接；任何异常都返回失败，由调用方失败关闭。
 * 不覆盖“扫描后、使用前”被外部进程替换的竞态。
 */
export function assertWorkspacePathSafe(
  root: string,
  target: string,
  options: WorkspacePathGuardOptions = {},
): WorkspacePathCheck | WorkspacePathFailure {
  const rootAbs = resolve(root);
  const targetAbs = resolve(target);

  let rootReal: string;
  try {
    const rootStat = lstatSync(rootAbs);
    if (rootStat.isSymbolicLink()) {
      return { ok: false, code: "WORKSPACE_LINK", path: ".", reason: "daemon 授权根目录本身是符号链接或 junction" };
    }
    if (!rootStat.isDirectory()) {
      return { ok: false, code: "WORKSPACE_NOT_DIR", path: ".", reason: "daemon 授权根目录不是目录" };
    }
    rootReal = realpathSync.native(rootAbs);
  } catch (error) {
    return { ok: false, code: "WORKSPACE_UNAVAILABLE", reason: `无法解析授权根目录真实路径：${error instanceof Error ? error.message : String(error)}` };
  }

  const relLexical = relative(rootAbs, targetAbs);
  if (relLexical === ".." || relLexical.startsWith(`..${sep}`) || isAbsolute(relLexical)) {
    return { ok: false, code: "WORKSPACE_ESCAPE", reason: "目标路径超出 daemon 授权根目录" };
  }
  if (relLexical === "") {
    return { ok: true, realPath: rootReal, missing: false };
  }

  const segments = relLexical.split(/[\\/]+/).filter((segment) => segment && segment !== ".");
  let current = rootAbs;
  for (let index = 0; index < segments.length; index += 1) {
    current = resolve(current, segments[index]);
    const last = index === segments.length - 1;
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" && options.allowMissing === true) {
        // B1：返回“最近的已存在祖先真实路径 + 全部剩余分量”，保留大小写；
        // 不能只返回第一个缺失分量（那会把目录当成目标文件）。
        const existingParent = index === 0 ? rootAbs : resolve(rootAbs, ...segments.slice(0, index));
        let parentReal: string;
        try {
          parentReal = realpathSync.native(existingParent);
        } catch {
          parentReal = existingParent;
        }
        const fullTarget = resolve(parentReal, ...segments.slice(index));
        if (!insideOrEqual(rootReal, fullTarget)) {
          return { ok: false, code: "WORKSPACE_ESCAPE", reason: "目标路径超出 daemon 授权根目录" };
        }
        return { ok: true, realPath: fullTarget, missing: true };
      }
      return {
        ok: false,
        code: "WORKSPACE_UNAVAILABLE",
        path: relativeDisplay(rootAbs, current),
        reason: `无法检查路径分量：${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (stat.isSymbolicLink()) {
      return {
        ok: false,
        code: "WORKSPACE_LINK",
        path: relativeDisplay(rootAbs, current),
        reason: "路径包含符号链接或 junction",
      };
    }
    if (!last && !stat.isDirectory()) {
      return {
        ok: false,
        code: "WORKSPACE_NOT_DIR",
        path: relativeDisplay(rootAbs, current),
        reason: "路径中间分量不是目录",
      };
    }
    if (last && options.requireDirectory === true && !stat.isDirectory()) {
      return {
        ok: false,
        code: "WORKSPACE_NOT_DIR",
        path: relativeDisplay(rootAbs, current),
        reason: "目标不是目录",
      };
    }
  }

  let targetReal: string;
  try {
    targetReal = realpathSync.native(targetAbs);
  } catch (error) {
    return {
      ok: false,
      code: "WORKSPACE_UNAVAILABLE",
      path: relativeDisplay(rootAbs, targetAbs),
      reason: `无法解析目标真实路径：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!insideOrEqual(rootReal, targetReal)) {
    return {
      ok: false,
      code: "WORKSPACE_ESCAPE",
      path: relativeDisplay(rootReal, targetReal),
      reason: "目标真实路径超出 daemon 授权根目录",
    };
  }
  return { ok: true, realPath: targetReal, missing: false };
}

/** 把路径检查失败转成统一的、可读的拒绝原因。 */
export function describeWorkspacePathFailure(check: WorkspacePathFailure, action: string): string {
  return `${action}被拒绝（${check.code}）${check.path ? `：${check.path}` : ""}；${check.reason}`;
}

export interface PermissionPathInspection {
  ok: boolean;
  /** 通过检查时的规范真实路径；失败时省略。 */
  realPath?: string;
  /** 平台化路径比较键；通过检查时由 daemon 生成，Worker 直接使用。 */
  pathKey?: string;
  /** 相对授权根目录的展示路径；失败时是原始输入。 */
  displayPath: string;
  /** 目标是否已存在；新建文件为 false。 */
  existing?: boolean;
  /** 失败代码：ESCAPE/LINK/HARDLINK/SENSITIVE/ADS/UNAVAILABLE/INVALID。 */
  code?: string;
  reason?: string;
}

/** 明确的敏感文件清单：命中时读取仍要人工确认，不自动进入模型上下文。 */
const SENSITIVE_BASENAMES = new Set([
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  ".gitconfig",
  ".htpasswd",
  ".pgpass",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "id_ecdsa_sk",
  "id_ed25519_sk",
  "known_hosts",
  "authorized_keys",
  "credentials",
]);
const SENSITIVE_EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".ppk", ".kdbx", ".asc", ".gpg", ".der"];
/** 这些目录下的任何文件都可能包含凭据；整段路径任一级命中就询问。 */
const SENSITIVE_DIR_SEGMENTS = new Set([".ssh", ".aws", ".azure", ".kube", ".gnupg", ".docker"]);

function isSensitivePermissionPath(relToRoot: string, baseName: string): boolean {
  const lowerBase = baseName.toLowerCase();
  if (
    lowerBase.includes(".env")
    || /^env~\d/.test(lowerBase)
    || lowerBase.includes("::$data")
    || lowerBase.includes(":")
    || SENSITIVE_BASENAMES.has(lowerBase)
    || SENSITIVE_EXTENSIONS.some((extension) => lowerBase.endsWith(extension))
  ) {
    return true;
  }
  const segments = relToRoot.split(/[\\/]+/).filter(Boolean).map((segment) => segment.toLowerCase());
  if (segments.slice(0, -1).some((segment) => SENSITIVE_DIR_SEGMENTS.has(segment))) return true;
  // .git/config 与 credential helper 配置可能内嵌 token；其余 .git 内容不整体拦截，避免无谓打扰。
  if (segments.includes(".git") && (lowerBase === "config" || lowerBase === "credentials")) return true;
  const joined = `/${segments.join("/")}`;
  return joined.includes("/.config/gh/") || joined.includes("/.config/gcloud/");
}

/**
 * 审批请求的单路径检查：把引擎给出的相对/绝对路径解析到真实路径，复用根/逐级/链接规则，
 * 并补最终文件硬链接、敏感文件名、NTFS ADS/8.3 短名检查。
 *
 * 只用于“是否允许把这次操作纳入可复用授权”的判定；不承诺消除外部进程 TOCTOU。
 */
export function inspectPermissionPath(
  root: string,
  cwd: string,
  rawPath: unknown,
  options: { allowMissing?: boolean } = {},
): PermissionPathInspection {
  if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
    return { ok: false, code: "INVALID", reason: "引擎没有提供可验证的路径", displayPath: "" };
  }
  const raw = rawPath.trim();
  const target = resolve(cwd, raw);
  const rel = relative(resolve(root), target);
  const display = rel === "" ? "." : rel.startsWith("..") ? raw : rel;
  const withinRootForDisplay = rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  if (isSensitivePermissionPath(withinRootForDisplay ? rel : raw, basename(target))) {
    return { ok: false, code: "SENSITIVE", reason: "目标属于敏感文件、凭据目录、ADS 数据流或 8.3 短名", displayPath: display };
  }
  let check: WorkspacePathCheck | WorkspacePathFailure;
  try {
    check = assertWorkspacePathSafe(root, target, { allowMissing: options.allowMissing === true });
  } catch (error) {
    return {
      ok: false,
      code: "UNAVAILABLE",
      reason: `路径检查异常：${error instanceof Error ? error.message : String(error)}`,
      displayPath: display,
    };
  }
  if (!check.ok) {
    return { ok: false, code: check.code, reason: check.reason, displayPath: check.path ?? display };
  }
  let existing = false;
  try {
    const stat = statSync(check.realPath);
    existing = true;
    // 硬链接可能把工作区内的名字指向外部文件；审批复用必须拒绝。
    if (stat.isFile() && stat.nlink !== undefined && stat.nlink > 1) {
      return { ok: false, code: "HARDLINK", reason: "目标文件存在多个硬链接，可能指向工作区外内容", displayPath: display };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
      return {
        ok: false,
        code: "UNAVAILABLE",
        reason: `无法读取目标文件状态：${error instanceof Error ? error.message : String(error)}`,
        displayPath: display,
      };
    }
  }
  return { ok: true, realPath: check.realPath, pathKey: workspacePathKey(check.realPath), displayPath: display, existing };
}

/**
 * 平台化路径比较键（B1/I3）：
 * - Windows：统一反斜杠、保留 UNC 前缀、忽略大小写；
 * - POSIX：只规范化 `/`，保留大小写，**不**把反斜杠当目录分隔符。
 * daemon 生成，Worker 直接存储/比较，避免云端猜错执行机平台。
 */
export function workspacePathKey(target: string, platform: string = process.platform): string {
  const value = target.trim();
  if (platform === "win32") {
    const withBackslashes = value.replace(/\//g, "\\");
    const unc = withBackslashes.startsWith("\\\\");
    const body = withBackslashes.replace(/\\+/g, "\\").replace(/\\+$/, "");
    const normalized = unc ? `\\\\${body.replace(/^\\+/, "")}` : body;
    return (normalized || "\\").toLowerCase();
  }
  const normalized = value.replace(/\/+/g, "/").replace(/\/+$/, "");
  return normalized || "/";
}

function readManifest(root: string, goalId: string): BaselineManifest | undefined {
  const file = resolve(goalDir(root, goalId), "manifest.json");
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as BaselineManifest;
    if (!parsed || parsed.goalId !== goalId || !Array.isArray(parsed.files)) return undefined;
    for (const entry of parsed.files) {
      if (typeof entry.path !== "string" || !SHA256_HEX.test(entry.sha256)) return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

function buildBaselineCopy(baselineDir: string, sourceRoot: string): BaselineManifest["files"] {
  const files: BaselineManifest["files"] = [];
  let totalBytes = 0;
  mkdirSync(baselineDir, { recursive: true });
  walkFiles(sourceRoot, (absolute, relativePath, size) => {
    if (size > MAX_BASELINE_FILE_BYTES) {
      throw new Error(`文件 ${relativePath} 超过基线单文件上限 ${MAX_BASELINE_FILE_BYTES} 字节`);
    }
    totalBytes += size;
    if (totalBytes > MAX_BASELINE_TOTAL_BYTES) {
      throw new Error(`基线总大小超过上限 ${MAX_BASELINE_TOTAL_BYTES} 字节`);
    }
    const buffer = readFileSync(absolute);
    const destination = resolve(baselineDir, relativePath);
    const rel = relative(baselineDir, destination);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error("基线路径越界");
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, buffer);
    files.push({ path: relativePath, sha256: sha256(buffer), bytes: buffer.length });
  }, { rejectHardlinks: true });
  return files.sort((left, right) => left.path.localeCompare(right.path));
}

/** 同一目标的基线只创建一次；并发 prepare 用进程内锁串行化。 */
async function ensureBaseline(root: string, goalId: string, sourceToken: string | undefined): Promise<BaselineManifest> {
  let source = "";
  if (sourceToken !== undefined && sourceToken !== "") {
    source = normalizeWorkspacePath(sourceToken);
    if (source === WORKSPACE_ROOT_TOKEN || source.startsWith(`${WORKSPACE_ROOT_TOKEN}/`)) {
      throw new Error("基线来源不能是 daemon 托管的隔离工作区");
    }
  }
  const sourceRoot = source ? safeJoin(root, source) : root;
  // 先校验来源和托管目录的静态边界，再读取已有 manifest 或复制任何文件：
  // 来源根/中间分量是链接时直接失败关闭，绝不把根外内容复制进 baseline。
  const sourceCheck = assertWorkspacePathSafe(root, sourceRoot, { requireDirectory: true });
  if (!sourceCheck.ok) throw new Error(describeWorkspacePathFailure(sourceCheck, "基线来源"));
  const managedRoot = resolve(root, WORKSPACE_ROOT_TOKEN);
  const managedCheck = assertWorkspacePathSafe(root, managedRoot, { allowMissing: true });
  if (!managedCheck.ok) throw new Error(describeWorkspacePathFailure(managedCheck, "托管工作区目录"));
  const dir = goalDir(root, goalId);
  const dirCheck = assertWorkspacePathSafe(root, dir, { allowMissing: true });
  if (!dirCheck.ok) throw new Error(describeWorkspacePathFailure(dirCheck, "目标基线目录"));
  const existing = readManifest(root, goalId);
  if (existing) {
    if ((existing.source ?? "") !== source) {
      throw new Error("目标已有不同来源的基线，拒绝混用两个工作区");
    }
    return existing;
  }
  const key = `${root}\u0000${goalId}`;
  const running = baselineLocks.get(key);
  if (running) return running;
  const task = (async () => {
    const again = readManifest(root, goalId);
    if (again) {
      if ((again.source ?? "") !== source) throw new Error("目标已有不同来源的基线，拒绝混用两个工作区");
      return again;
    }
    const dir = goalDir(root, goalId);
    mkdirSync(dir, { recursive: true });
    const temp = resolve(dir, `baseline.tmp-${crypto.randomUUID()}`);
    const target = resolve(dir, "baseline");
    // 托管目录可能已被替换成链接：在复制/改名之前按真实路径拒绝，而不是跟随。
    const baselineCheck = assertWorkspacePathSafe(root, target, { allowMissing: true, requireDirectory: true });
    if (!baselineCheck.ok) throw new Error(describeWorkspacePathFailure(baselineCheck, "托管基线目录"));
    let files: BaselineManifest["files"];
    try {
      files = buildBaselineCopy(temp, sourceRoot);
    } catch (error) {
      // 复制中途失败不留半成品临时目录，也不让下一次静默复用。
      await removeDirBestEffort(root, temp);
      throw error;
    }
    if (existsSync(target)) {
      // 另一个并发请求已经落盘：以磁盘上的 manifest 为准，丢弃本次临时副本。
      await removeDirBestEffort(root, temp);
      const disk = readManifest(root, goalId);
      if (disk) return disk;
    }
    try {
      renameSync(temp, target);
    } catch {
      await removeDirBestEffort(root, temp);
      const disk = readManifest(root, goalId);
      if (disk) return disk;
    }
    const digest = sha256Text(JSON.stringify(files));
    const manifest: BaselineManifest = { goalId, source, createdAt: Date.now(), digest, files };
    const manifestFile = resolve(dir, "manifest.json");
    const manifestTemp = `${manifestFile}.tmp-${crypto.randomUUID()}`;
    writeFileSync(manifestTemp, JSON.stringify(manifest), "utf8");
    renameSync(manifestTemp, manifestFile);
    return manifest;
  })().finally(() => baselineLocks.delete(key));
  baselineLocks.set(key, task);
  return task;
}

async function removeDirBestEffort(root: string, path: string): Promise<void> {
  // 回收临时目录同样遵守授权边界：排队/复制期间被替换成链接或越界时宁可不删。
  const check = assertWorkspacePathSafe(root, path, { allowMissing: true });
  if (!check.ok) return;
  try {
    await removeDirRecursive(path);
    forgetDeferredCleanup(path);
  } catch {
    // 仍被占用：登记延迟清理，重试前会重新核对授权根、链接与租约。
    registerDeferredCleanup(root, path);
  }
}

/** 清理失败不抛出：登记延迟清理，后续请求或下次启动继续尝试。 */
export async function cleanupWorkspace(
  root: string,
  workspaceToken: string,
): Promise<{ deferred: boolean; error?: string; invalid?: boolean }> {
  let target: string;
  try {
    target = safeJoin(root, workspaceToken);
  } catch (error) {
    // 越界路径绝不删除，也绝不回退成相对进程目录的路径。
    return { deferred: false, invalid: true, error: error instanceof Error ? error.message : "工作区路径无效" };
  }
  const targetCheck = assertWorkspacePathSafe(root, target, { allowMissing: true });
  if (!targetCheck.ok) {
    return { deferred: false, invalid: true, error: describeWorkspacePathFailure(targetCheck, "工作区清理") };
  }
  return withPathLock(target, async () => {
    // 排队期间目录可能被替换成链接：真正删除前按当前实体再核对一次。
    const recheck = assertWorkspacePathSafe(root, target, { allowMissing: true });
    if (!recheck.ok) {
      forgetDeferredCleanup(target);
      return { deferred: false, invalid: true, error: describeWorkspacePathFailure(recheck, "工作区清理") };
    }
    if (cleanupFaultForTest?.(target)) {
      registerDeferredCleanup(root, target);
      return { deferred: true, error: "EBUSY: fixture 模拟目录句柄仍被占用" };
    }
    try {
      await removeDirRecursive(target);
      forgetDeferredCleanup(target);
      return { deferred: false };
    } catch (error) {
      registerDeferredCleanup(root, target);
      return { deferred: true, error: error instanceof Error ? error.message : String(error) };
    }
  });
}

/**
 * 消费延迟清理队列：
 * - 逐目标取得写租约，活跃读租约期间绝不删除，冲突时保留条目等释放后续清；
 * - 每次持锁后复核条目代次，重建接管/重新登记过的旧条目一律作废；
 * - 删除前后都复核授权路径，链接或越界实体直接放弃（不删、不登记）。
 */
export async function retryDeferredCleanup(): Promise<void> {
  for (const [key, snapshot] of Array.from(deferredCleanup.entries())) {
    await withPathLock(snapshot.path, async () => {
      const current = deferredCleanup.get(key);
      // 等待锁期间可能被 prepare 重建接管、重新登记或被其他循环清掉。
      if (!current || current.seq !== snapshot.seq) return;
      const check = assertWorkspacePathSafe(snapshot.root, snapshot.path, { allowMissing: true });
      if (!check.ok) {
        // 路径已越界或被替换成链接：放弃删除，避免误伤范围外实体。
        deferredCleanup.delete(key);
        return;
      }
      const lease = acquireWorkspaceLease(snapshot.path, "write", "延迟工作区清理");
      if (!lease.ok) return; // 活跃读租约：保留条目，释放后下次继续。
      try {
        await cleanupStepHookForTest?.("retry-before-remove", snapshot.path);
        const again = assertWorkspacePathSafe(snapshot.root, snapshot.path, { allowMissing: true });
        if (!again.ok) {
          deferredCleanup.delete(key);
          return;
        }
        if (deferredCleanup.get(key)?.seq !== snapshot.seq) return;
        await removeDirRecursive(snapshot.path);
        if (deferredCleanup.get(key)?.seq === snapshot.seq) deferredCleanup.delete(key);
      } catch {
        // 仍被占用：保留在队列里，绝不升级为未捕获异常。
      } finally {
        lease.lease.release();
      }
    });
  }
}

export function deferredCleanupSize(): number {
  return deferredCleanup.size;
}

/** 从共享基线复制出一个尝试专用副本，返回可直接作为 cwd 的相对令牌。 */
export async function prepareWorkspace(
  root: string,
  input: { goalId: string; stepId: string; attempt: number; sourceWorkspace?: string },
): Promise<PrepareResult> {
  // 不在 prepare 内消费全局延迟清理：调用方可能已持有来源读租约，清理必须逐目标自取写租约，
  // 由请求入口在取得本轮租约之前调用 retryDeferredCleanup()。
  const goalId = tokenOf(input.goalId, "goalId", 80);
  const stepId = tokenOf(input.stepId, "stepId", 80);
  const attempt = attemptOf(input.attempt);
  const manifest = await ensureBaseline(root, goalId, input.sourceWorkspace);
  const token = `${WORKSPACE_ROOT_TOKEN}/${goalId}/${stepId}-a${attempt}`;
  const target = safeJoin(root, token);
  const targetCheck = assertWorkspacePathSafe(root, target, { allowMissing: true });
  if (!targetCheck.ok) throw new Error(describeWorkspacePathFailure(targetCheck, "隔离工作区目标"));
  const base = resolve(goalDir(root, goalId), "baseline");
  const baseCheck = assertWorkspacePathSafe(root, base, { requireDirectory: true });
  if (!baseCheck.ok) throw new Error(describeWorkspacePathFailure(baseCheck, "共享基线目录"));
  const temp = `${target}.tmp-${crypto.randomUUID()}`;
  mkdirSync(temp, { recursive: true });
  try {
    for (const file of manifest.files) {
      const from = resolve(base, file.path);
      const to = resolve(temp, file.path);
      const rel = relative(temp, to);
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error("隔离工作区路径越界");
      mkdirSync(dirname(to), { recursive: true });
      try {
        copyFileSync(from, to);
      } catch {
        throw new Error(`基线副本缺少文件：${file.path}`);
      }
    }
    await cleanupStepHookForTest?.("prepare-before-lock", target);
    await withPathLock(target, async () => {
      // 静态检查与排队之间目标可能被替换成链接：进入临界区后必须复核授权路径。
      const lockedCheck = assertWorkspacePathSafe(root, target, { allowMissing: true });
      if (!lockedCheck.ok) throw new Error(describeWorkspacePathFailure(lockedCheck, "隔离工作区目标"));
      const tempCheck = assertWorkspacePathSafe(root, temp, { requireDirectory: true });
      if (!tempCheck.ok) throw new Error(describeWorkspacePathFailure(tempCheck, "隔离工作区临时目录"));
      await cleanupStepHookForTest?.("prepare-before-takeover", target);
      // 新副本将接管该路径：先作废同规范键的旧延迟清理条目，再移除旧副本。
      forgetDeferredCleanup(target);
      const beforeRemove = assertWorkspacePathSafe(root, target, { allowMissing: true });
      if (!beforeRemove.ok) throw new Error(describeWorkspacePathFailure(beforeRemove, "隔离工作区目标"));
      if (existsSync(target)) {
        // 重试同一尝试时先移除旧副本；Windows 句柄占用会抛出明确错误，由 Worker 阻塞而不是继续用脏副本。
        await removeDirRecursive(target);
      }
      await cleanupStepHookForTest?.("prepare-before-publish", target);
      // rm 的 await 之后、rename 发布之前，目标与临时目录都可能被替换：两者都要再复核一次。
      const beforePublish = assertWorkspacePathSafe(root, target, { allowMissing: true });
      if (!beforePublish.ok) throw new Error(describeWorkspacePathFailure(beforePublish, "隔离工作区目标"));
      const beforePublishTemp = assertWorkspacePathSafe(root, temp, { requireDirectory: true });
      if (!beforePublishTemp.ok) throw new Error(describeWorkspacePathFailure(beforePublishTemp, "隔离工作区临时目录"));
      renameSync(temp, target);
    });
  } catch (error) {
    await removeDirBestEffort(root, temp);
    throw error;
  }
  return { workspace: token, baselineDigest: manifest.digest, fileCount: manifest.files.length };
}

function readEntryContent(absolute: string, relativePath: string): { content: string; encoding: "utf8" | "base64"; bytes: number } {
  const buffer = readFileSync(absolute);
  if (buffer.length > MAX_CHANGESET_CONTENT_BYTES) {
    throw new Error(`文件 ${relativePath} 超过变更集单文件上限`);
  }
  const binary = buffer.includes(0);
  return {
    content: binary ? buffer.toString("base64") : buffer.toString("utf8"),
    encoding: binary ? "base64" : "utf8",
    bytes: buffer.length,
  };
}

/** 计算隔离工作区相对共享基线的增删改；内容一并冻结，供下游合并与回写复核。 */
export async function snapshotWorkspace(
  root: string,
  input: { goalId: string; stepId: string; attempt: number; workspace: string },
): Promise<SnapshotResult> {
  const goalId = tokenOf(input.goalId, "goalId", 80);
  const workspaceToken = input.workspace;
  const manifest = readManifest(root, goalId);
  if (!manifest) throw new Error("目标基线不存在，无法计算变更集");
  const target = safeJoin(root, workspaceToken);
  if (!existsSync(target)) throw new Error("隔离工作区不存在");
  const targetCheck = assertWorkspacePathSafe(root, target, { requireDirectory: true });
  if (!targetCheck.ok) throw new Error(describeWorkspacePathFailure(targetCheck, "变更集工作区"));
  const base = new Map(manifest.files.map((file) => [file.path, file]));
  const seen = new Set<string>();
  const entries: StepChangesetEntry[] = [];
  let totalContent = 0;
  walkFiles(target, (absolute, relativePath) => {
    const file = base.get(relativePath);
    const buffer = readFileSync(absolute);
    const digest = sha256(buffer);
    seen.add(relativePath);
    if (file && file.sha256 === digest) return;
    if (buffer.length > MAX_CHANGESET_CONTENT_BYTES) throw new Error(`文件 ${relativePath} 超过变更集上限`);
    totalContent += buffer.length;
    if (totalContent > MAX_CHANGESET_CONTENT_BYTES) throw new Error("变更集内容超过总大小上限");
    const frozen = readEntryContent(absolute, relativePath);
    entries.push({
      path: normalizeWorkspacePath(relativePath),
      action: file ? "modify" : "add",
      sha256: digest,
      ...(file ? { baseSha256: file.sha256 } : {}),
      content: frozen.content,
      encoding: frozen.encoding,
      bytes: frozen.bytes,
    });
  });
  for (const file of manifest.files) {
    if (seen.has(file.path)) continue;
    entries.push({ path: file.path, action: "delete", baseSha256: file.sha256 });
  }
  return { changeset: normalizeChangeset(entries) };
}

function contentBuffer(entry: StepChangesetEntry): Buffer {
  if (entry.content === undefined) throw new Error(`变更集缺少内容：${entry.path}`);
  return entry.encoding === "base64" ? Buffer.from(entry.content, "base64") : Buffer.from(entry.content, "utf8");
}

function writeAtomically(absolute: string, buffer: Buffer): void {
  mkdirSync(dirname(absolute), { recursive: true });
  const temp = `${absolute}.tmp-${crypto.randomUUID()}`;
  writeFileSync(temp, buffer);
  try {
    renameSync(temp, absolute);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* best effort */ }
    throw error;
  }
}

/**
 * 三路合并：每个上游变更集都必须基于同一份基线；同一路径的最终效果必须一致。
 * 冲突时不写任何文件，直接把冲突路径返回给 Worker 阻塞目标。
 */
export async function mergeWorkspaces(
  root: string,
  input: { goalId: string; workspace: string; changesets: StepChangesetEntry[][] },
): Promise<MergeResult> {
  const goalId = tokenOf(input.goalId, "goalId", 80);
  const manifest = readManifest(root, goalId);
  if (!manifest) return { changeset: [], conflicts: [{ path: ".", reason: "基线不存在" }] };
  const target = safeJoin(root, input.workspace);
  if (!existsSync(target)) return { changeset: [], conflicts: [{ path: ".", reason: "集成工作区不存在" }] };
  const targetCheck = assertWorkspacePathSafe(root, target, { requireDirectory: true });
  if (!targetCheck.ok) {
    return { changeset: [], conflicts: [{ path: ".", reason: describeWorkspacePathFailure(targetCheck, "集成工作区") }] };
  }
  const base = new Map(manifest.files.map((file) => [file.path, file]));
  const conflicts: WorkspaceConflict[] = [];
  const resolved = new Map<string, StepChangesetEntry>();

  for (const raw of input.changesets) {
    let entries: StepChangesetEntry[];
    try {
      entries = normalizeChangeset(raw);
    } catch (error) {
      conflicts.push({ path: ".", reason: error instanceof Error ? error.message : String(error) });
      continue;
    }
    for (const entry of entries) {
      const baseline = base.get(entry.path);
      if (entry.action === "add") {
        if (baseline) conflicts.push({ path: entry.path, reason: "baseline_mismatch：基线下已存在该文件" });
      } else {
        if (!baseline) {
          conflicts.push({ path: entry.path, reason: "baseline_mismatch：基线中不存在该文件" });
        } else if (baseline.sha256 !== entry.baseSha256) {
          conflicts.push({ path: entry.path, reason: "baseline_mismatch：baseSha256 与共享基线不一致" });
        }
      }
      const existing = resolved.get(entry.path);
      if (!existing) {
        resolved.set(entry.path, entry);
        continue;
      }
      if (existing.action !== entry.action) {
        conflicts.push({ path: entry.path, reason: `conflict：上游分别执行 ${existing.action} 与 ${entry.action}` });
        continue;
      }
      if (entry.action === "delete") continue;
      if (existing.sha256 !== entry.sha256) {
        conflicts.push({ path: entry.path, reason: "conflict：上游修改为不同内容" });
      }
    }
  }
  if (conflicts.length > 0) return { changeset: [], conflicts };

  const ordered = [...resolved.values()].sort((left, right) => left.path.localeCompare(right.path));
  // 写入前先校验全部目标的静态边界：任何一级链接都整体拒绝，不做部分写入。
  const unsafe: WorkspaceConflict[] = [];
  for (const entry of ordered) {
    const absolute = resolve(target, entry.path);
    const rel = relative(target, absolute);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      unsafe.push({ path: entry.path, reason: "路径越界" });
      continue;
    }
    const pathCheck = assertWorkspacePathSafe(target, absolute, { allowMissing: true });
    if (!pathCheck.ok) unsafe.push({ path: entry.path, reason: `${pathCheck.code}：${pathCheck.reason}` });
  }
  if (unsafe.length > 0) return { changeset: [], conflicts: unsafe };

  const merged: StepChangesetEntry[] = [];
  for (const entry of ordered) {
    const absolute = resolve(target, entry.path);
    const rel = relative(target, absolute);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      conflicts.push({ path: entry.path, reason: "路径越界" });
      continue;
    }
    if (entry.action === "delete") {
      removeFileStrict(absolute);
      merged.push({ path: entry.path, action: "delete", ...(entry.baseSha256 ? { baseSha256: entry.baseSha256 } : {}) });
      continue;
    }
    const buffer = contentBuffer(entry);
    if (sha256(buffer) !== entry.sha256) {
      conflicts.push({ path: entry.path, reason: "内容哈希与变更集声明不一致" });
      continue;
    }
    writeAtomically(absolute, buffer);
    merged.push(entry);
  }
  return { changeset: conflicts.length === 0 ? merged : [], conflicts };
}

/**
 * 安全回写：全部先核对、再写；任一文件在主工作区偏离基线就整体拒绝。
 * add 只允许主工作区不存在同名文件，或已存在完全相同内容（幂等重放）。
 */
export async function writebackWorkspace(
  root: string,
  input: { goalId: string; sourceWorkspace?: string; entries: StepChangesetEntry[] },
): Promise<WritebackResult> {
  const goalId = tokenOf(input.goalId, "goalId", 80);
  const manifest = readManifest(root, goalId);
  if (!manifest) return { changeset: [], conflicts: [{ path: ".", reason: "基线不存在" }] };
  const base = new Map(manifest.files.map((file) => [file.path, file]));
  const targetRoot = input.sourceWorkspace ? safeJoin(root, input.sourceWorkspace) : root;
  const targetCheck = assertWorkspacePathSafe(root, targetRoot, { requireDirectory: true });
  if (!targetCheck.ok) {
    return { changeset: [], conflicts: [{ path: ".", reason: describeWorkspacePathFailure(targetCheck, "回写目标") }] };
  }
  let entries: StepChangesetEntry[];
  try {
    entries = normalizeChangeset(input.entries);
  } catch (error) {
    return { changeset: [], conflicts: [{ path: ".", reason: error instanceof Error ? error.message : String(error) }] };
  }
  const conflicts: WorkspaceConflict[] = [];
  for (const entry of entries) {
    const absolute = resolve(targetRoot, entry.path);
    const rel = relative(targetRoot, absolute);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      conflicts.push({ path: entry.path, reason: "路径越界" });
      continue;
    }
    const pathCheck = assertWorkspacePathSafe(targetRoot, absolute, { allowMissing: true });
    if (!pathCheck.ok) {
      conflicts.push({ path: entry.path, reason: `${pathCheck.code}：${pathCheck.reason}` });
      continue;
    }
    const baseline = base.get(entry.path);
    if (entry.action === "add") {
      if (baseline) {
        conflicts.push({ path: entry.path, reason: "baseline_mismatch：基线中已存在该文件" });
        continue;
      }
      if (existsSync(absolute)) {
        const current = readFileSync(absolute);
        // 幂等重放：上次回写已成功但回执丢失时，相同内容视为已应用。
        if (sha256(current) === entry.sha256) continue;
        conflicts.push({ path: entry.path, reason: "主工作区同名文件已被外部修改" });
      }
      continue;
    }
    if (!baseline || baseline.sha256 !== entry.baseSha256) {
      conflicts.push({ path: entry.path, reason: "baseline_mismatch：baseSha256 与共享基线不一致" });
      continue;
    }
    if (!existsSync(absolute)) {
      // 删除已生效的幂等重放；修改则说明文件被外部删除。
      if (entry.action === "delete") continue;
      conflicts.push({ path: entry.path, reason: "主工作区文件已被外部删除" });
      continue;
    }
    const current = readFileSync(absolute);
    const currentSha = sha256(current);
    if (currentSha === entry.baseSha256) continue;
    if (entry.action === "modify" && currentSha === entry.sha256) continue; // 已应用，可安全重放。
    conflicts.push({ path: entry.path, reason: "主工作区文件已被外部修改" });
  }
  if (conflicts.length > 0) return { changeset: [], conflicts };

  for (const entry of entries) {
    const absolute = resolve(targetRoot, entry.path);
    if (entry.action === "delete") {
      removeFileStrict(absolute);
      continue;
    }
    const buffer = contentBuffer(entry);
    if (sha256(buffer) !== entry.sha256) {
      return { changeset: [], conflicts: [{ path: entry.path, reason: "内容哈希与变更集声明不一致" }] };
    }
    writeAtomically(absolute, buffer);
  }
  return { changeset: entries, conflicts: [] };
}

/** 测试与审计使用：读取当前共享基线摘要；不存在时返回 undefined。 */
export function baselineInfo(root: string, goalId: string): { digest: string; fileCount: number } | undefined {
  const manifest = readManifest(root, goalId);
  return manifest ? { digest: manifest.digest, fileCount: manifest.files.length } : undefined;
}

/** 仅测试使用：模拟 Windows 句柄占用，验证清理失败不会打崩 daemon。 */
export function setCleanupFaultForTest(fault: ((path: string) => boolean) | undefined): void {
  cleanupFaultForTest = fault;
}

/** 仅测试使用：在删除/接管前插入确定性同步点，记录两条操作的先后顺序。 */
export function setCleanupStepHookForTest(hook: ((stage: string, path: string) => void | Promise<void>) | undefined): void {
  cleanupStepHookForTest = hook;
}

/** 仅测试使用：登记一个延迟清理条目，验证重建接管时的条目失效。 */
export function registerDeferredCleanupForTest(root: string, workspaceToken: string): void {
  const target = safeJoin(root, workspaceToken);
  registerDeferredCleanup(root, target);
}

/** 仅测试使用：直接查看指定路径是否仍在延迟清理队列。 */
export function isDeferredCleanup(path: string): boolean {
  return deferredCleanup.has(deferredCleanupKey(path));
}

// 兼容 Windows 路径分隔符的日志输出，不影响实际文件操作。
export function displayPath(root: string, token: string): string {
  return resolve(root, token).split(sep).join("/");
}

// ---------------------------------------------------------------------------
// readonly 工作目录校验与读写租约。
//
// 设计边界：
// - 只关闭“静态链接 / 多硬链接 / 特殊文件”逃逸，并在每轮派发前扫描；
// - 不删除、不改写用户链接，发现即拒绝该只读任务；
// - 外部编辑器/进程在轮次中途替换目录的竞态无法在应用层消除；
// - 这不是 OS 沙箱，也不能声称对任意外部进程做秘密隔离。
// ---------------------------------------------------------------------------

export const READONLY_SCAN_DEFAULT_MAX_ENTRIES = 50_000;
export const READONLY_SCAN_DEFAULT_MAX_MS = 10_000;

export type ReadonlyWorkspaceFailureCode =
  | "WORKSPACE_UNAVAILABLE"
  | "WORKSPACE_ESCAPE"
  | "WORKSPACE_LINK"
  | "WORKSPACE_NOT_DIR"
  | "WORKSPACE_HARDLINK"
  | "WORKSPACE_SPECIAL_FILE"
  | "WORKSPACE_SCAN_LIMIT"
  | "WORKSPACE_SCAN_ERROR";

export type ReadonlyWorkspaceCheck =
  | { ok: true; realWorkspace: string; scannedEntries: number; durationMs: number }
  | { ok: false; code: ReadonlyWorkspaceFailureCode; path?: string; reason: string };

export interface ReadonlyWorkspaceScanLimits {
  maxEntries?: number;
  maxMs?: number;
}

function lowerForCompare(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function insideOrEqual(parent: string, child: string): boolean {
  const rel = relative(lowerForCompare(parent), lowerForCompare(child));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function relativeDisplay(root: string, target: string): string {
  const rel = relative(root, target);
  return (rel || ".").split(sep).join("/");
}

/**
 * readonly 每轮派发前的静态校验：
 * 1. 根与目标都能解析真实路径，目标真实路径在根内；
 * 2. 根自身及从根到目标的每一级路径分量必须是真实目录（junction/symlink 即拒绝）；
 * 3. 目标内递归 lstat：拒绝符号链接/junction、多硬链接普通文件、特殊文件；
 * 4. 条目数/耗时超限或读取异常一律失败关闭，不返回“部分扫描通过”。
 */
export async function assertReadonlyWorkspaceUsable(
  root: string,
  requested: string,
  limits: ReadonlyWorkspaceScanLimits = {},
): Promise<ReadonlyWorkspaceCheck> {
  const maxEntries = Number.isFinite(limits.maxEntries) && (limits.maxEntries ?? 0) > 0
    ? Math.floor(limits.maxEntries!)
    : READONLY_SCAN_DEFAULT_MAX_ENTRIES;
  const maxMs = Number.isFinite(limits.maxMs) && (limits.maxMs ?? 0) > 0
    ? Math.floor(limits.maxMs!)
    : READONLY_SCAN_DEFAULT_MAX_MS;

  // 根路径本身：必须是真实目录，不能是链接（即使链接目标仍在根内，也拒绝 retarget 风险）。
  let rootReal: string;
  try {
    const rootStat = lstatSync(root);
    if (rootStat.isSymbolicLink()) {
      return { ok: false, code: "WORKSPACE_LINK", path: ".", reason: "daemon 授权根目录本身是符号链接或 junction" };
    }
    if (!rootStat.isDirectory()) {
      return { ok: false, code: "WORKSPACE_NOT_DIR", path: ".", reason: "daemon 授权根目录不是目录" };
    }
    rootReal = realpathSync.native(root);
  } catch (error) {
    return { ok: false, code: "WORKSPACE_UNAVAILABLE", reason: `无法解析授权根目录真实路径：${error instanceof Error ? error.message : String(error)}` };
  }

  let workspaceReal: string;
  try {
    workspaceReal = realpathSync.native(requested);
  } catch (error) {
    return { ok: false, code: "WORKSPACE_UNAVAILABLE", reason: `无法解析只读工作目录真实路径：${error instanceof Error ? error.message : String(error)}` };
  }

  if (!insideOrEqual(rootReal, workspaceReal)) {
    return { ok: false, code: "WORKSPACE_ESCAPE", path: relativeDisplay(rootReal, workspaceReal), reason: "只读工作目录真实路径超出 daemon 授权根目录" };
  }

  // 从根到 cwd 的每一级路径分量：任何链接（包括指向根内的链接）都拒绝。
  const relLexical = relative(root, requested);
  if (relLexical === ".." || relLexical.startsWith(`..${sep}`) || isAbsolute(relLexical)) {
    return { ok: false, code: "WORKSPACE_ESCAPE", reason: "只读工作目录超出 daemon 授权根目录" };
  }
  const segments = relLexical.split(/[\\/]+/).filter((segment) => segment && segment !== ".");
  let current = root;
  for (const segment of segments) {
    current = resolve(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      return { ok: false, code: "WORKSPACE_UNAVAILABLE", path: relativeDisplay(root, current), reason: `无法检查工作目录路径分量：${error instanceof Error ? error.message : String(error)}` };
    }
    if (stat.isSymbolicLink()) {
      return { ok: false, code: "WORKSPACE_LINK", path: relativeDisplay(root, current), reason: "只读工作目录路径包含符号链接或 junction" };
    }
    if (!stat.isDirectory()) {
      return { ok: false, code: "WORKSPACE_NOT_DIR", path: relativeDisplay(root, current), reason: "只读工作目录路径分量不是目录" };
    }
  }

  const started = Date.now();
  let scannedEntries = 0;
  const stack: string[] = [workspaceReal];
  while (stack.length > 0) {
    const dirPath = stack.pop()!;
    let dir;
    try {
      dir = await opendir(dirPath);
    } catch (error) {
      return {
        ok: false,
        code: "WORKSPACE_SCAN_ERROR",
        path: relativeDisplay(root, dirPath),
        reason: `扫描目录失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }
    try {
      for await (const entry of dir) {
        scannedEntries += 1;
        if (scannedEntries > maxEntries) {
          return {
            ok: false,
            code: "WORKSPACE_SCAN_LIMIT",
            path: relativeDisplay(root, dirPath),
            reason: `只读工作目录扫描超过条目上限 ${maxEntries}`,
          };
        }
        if (Date.now() - started > maxMs) {
          return {
            ok: false,
            code: "WORKSPACE_SCAN_LIMIT",
            path: relativeDisplay(root, dirPath),
            reason: `只读工作目录扫描超过耗时上限 ${maxMs}ms`,
          };
        }
        const absolute = resolve(dirPath, entry.name);
        let stat;
        try {
          stat = lstatSync(absolute);
        } catch (error) {
          return {
            ok: false,
            code: "WORKSPACE_SCAN_ERROR",
            path: relativeDisplay(root, absolute),
            reason: `无法检查工作目录条目：${error instanceof Error ? error.message : String(error)}`,
          };
        }
        const display = relativeDisplay(root, absolute);
        if (stat.isSymbolicLink()) {
          return { ok: false, code: "WORKSPACE_LINK", path: display, reason: "只读工作目录包含符号链接或 junction" };
        }
        if (stat.isDirectory()) {
          stack.push(absolute);
          continue;
        }
        if (!stat.isFile()) {
          return { ok: false, code: "WORKSPACE_SPECIAL_FILE", path: display, reason: "只读工作目录包含无法识别的特殊文件" };
        }
        if (stat.nlink > 1) {
          return { ok: false, code: "WORKSPACE_HARDLINK", path: display, reason: `只读工作目录包含多硬链接文件（nlink=${stat.nlink}）` };
        }
      }
    } finally {
      await dir.close().catch(() => {});
    }
  }

  return { ok: true, realWorkspace: workspaceReal, scannedEntries, durationMs: Date.now() - started };
}

export type WorkspaceLeaseMode = "read" | "write";

export interface WorkspaceLeaseHandle {
  readonly key: string;
  readonly mode: WorkspaceLeaseMode;
  readonly label: string;
  /**
   * 标记为“有意保留”：调用方确认无需再 release，直到占用进程退出被确认（当前需重启 daemon）。
   * 只在进程退出未确认且可能已执行工具时使用；保留原因会出现在后续冲突错误里。
   */
  retain(reason: string): void;
  release(): void;
}

type ActiveWorkspaceLease = {
  key: string;
  mode: WorkspaceLeaseMode;
  label: string;
  /** 保留原因；有值表示该租约不会被本轮正常释放。 */
  note?: string;
};

/** 冲突错误统一出口：带上双方标签与保留原因，便于判断是哪个轮次/操作占着目录。 */
function leaseConflictError(
  planLabel: string,
  mode: WorkspaceLeaseMode,
  active: ActiveWorkspaceLease,
): { error: string; retained: boolean } {
  const role = mode === "read" ? "只读" : "写入";
  const otherRole = active.mode === "read" ? "只读" : "写入";
  const retained = active.note ? `，${active.note}` : "";
  return {
    error: `工作区租约冲突：${planLabel}（${role}）与正在运行的${otherRole}（${active.label}${retained}）范围重叠，拒绝派发`,
    retained: Boolean(active.note),
  };
}

const activeWorkspaceLeases = new Set<ActiveWorkspaceLease>();
/** 租约释放通知：给 prepare 之类需要“等活跃写者退出确认”的入口做有界握手。 */
const leaseChangeWaiters = new Set<() => void>();

function notifyLeaseChange(): void {
  for (const waiter of [...leaseChangeWaiters]) {
    try {
      waiter();
    } catch {
      // 通知失败不影响释放本身。
    }
  }
}

/** 等待任意租约释放、AbortSignal 取消或有界超时；返回 true 表示期间有租约变化。 */
export function waitForWorkspaceLeaseChange(timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  if (timeoutMs <= 0 || signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (changed: boolean) => {
      if (settled) return;
      settled = true;
      leaseChangeWaiters.delete(onChange);
      signal?.removeEventListener("abort", onAbort);
      clearTimeout(timer);
      resolve(changed);
    };
    const onChange = () => finish(true);
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    leaseChangeWaiters.add(onChange);
  });
}

/**
 * 把路径规范化为租约比较键：解析最近存在祖先的真实路径，再拼回不存在的尾部。
 * Windows 上统一小写比较，避免同目录不同盘符大小写被当成两个键。
 */
export function canonicalWorkspacePath(target: string): string {
  let current = resolve(target);
  const suffix: string[] = [];
  for (;;) {
    try {
      const real = realpathSync.native(current);
      const combined = suffix.length > 0 ? resolve(real, ...suffix.slice().reverse()) : real;
      return lowerForCompare(combined);
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        return lowerForCompare(resolve(target));
      }
      suffix.push(basename(current));
      current = parent;
    }
  }
}

function leasePathsOverlap(left: string, right: string): boolean {
  return insideOrEqual(left, right) || insideOrEqual(right, left);
}

/**
 * 取得工作区读写租约：
 * - read/read 可并行；write/write 可并行；
 * - 读与写在同一真实路径或其祖先/后代范围重叠时互斥；
 * - 冲突在提交提示词前明确失败，不做隐式重试；
 * - 只覆盖本 daemon 进程内的入口，不覆盖外部编辑器/进程。
 */
export function acquireWorkspaceLease(
  target: string,
  mode: WorkspaceLeaseMode,
  label: string,
): { ok: true; lease: WorkspaceLeaseHandle } | { ok: false; error: string; retained?: boolean } {
  const key = canonicalWorkspacePath(target);
  for (const active of activeWorkspaceLeases) {
    if (!leasePathsOverlap(key, active.key)) continue;
    // 同模式并行：读读允许（只读不修改目录），写写允许（两个写者本来就有同等权限）。
    if (mode === active.mode) continue;
    return { ok: false, ...leaseConflictError(label, mode, active) };
  }
  const entry: ActiveWorkspaceLease = { key, mode, label };
  activeWorkspaceLeases.add(entry);
  let released = false;
  return {
    ok: true,
    lease: {
      key,
      mode,
      label,
      retain(reason: string) {
        if (released) return;
        entry.note = reason;
      },
      release() {
        if (released) return;
        released = true;
        activeWorkspaceLeases.delete(entry);
        notifyLeaseChange();
      },
    },
  };
}

export interface WorkspaceLeasePlan {
  target: string;
  mode: WorkspaceLeaseMode;
  label: string;
}

/**
 * 一次取得同一逻辑操作的多条租约（例如 prepare 读来源 + 写托管目录）：
 * - 先对现有租约逐条检查，再一起登记；任一冲突则一条都不登记，不会部分泄漏；
 * - 同一批请求之间的范围重叠视为同一次操作（调用方已知语义），允许；
 * - 全程不等待其他租约，冲突立即失败，因此不会形成锁顺序死锁。
 */
export function acquireWorkspaceLeases(
  plans: WorkspaceLeasePlan[],
): { ok: true; lease: WorkspaceLeaseHandle } | { ok: false; error: string; retained?: boolean } {
  if (plans.length === 0) throw new Error("租约请求为空");
  const entries: ActiveWorkspaceLease[] = [];
  for (const plan of plans) {
    const key = canonicalWorkspacePath(plan.target);
    for (const active of activeWorkspaceLeases) {
      if (!leasePathsOverlap(key, active.key)) continue;
      if (plan.mode === active.mode) continue;
      return { ok: false, ...leaseConflictError(plan.label, plan.mode, active) };
    }
    entries.push({ key, mode: plan.mode, label: plan.label });
  }
  for (const entry of entries) activeWorkspaceLeases.add(entry);
  let released = false;
  return {
    ok: true,
    lease: {
      key: entries[0].key,
      mode: entries[0].mode,
      label: entries[0].label,
      retain(reason: string) {
        if (released) return;
        for (const entry of entries) entry.note = reason;
      },
      release() {
        if (released) return;
        released = true;
        for (const entry of entries) activeWorkspaceLeases.delete(entry);
        notifyLeaseChange();
      },
    },
  };
}

/** 有界握手取得租约：等待活跃读/写者释放，保留租约不等待，超时或取消立即失败关闭。 */
export async function acquireWorkspaceLeasesWithWait(
  plans: WorkspaceLeasePlan[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<
  | { ok: true; lease: WorkspaceLeaseHandle; waited: boolean }
  | { ok: false; error: string; waited: boolean; retained: boolean; cancelled?: boolean }
> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let waited = false;
  for (;;) {
    if (signal?.aborted) {
      return { ok: false, error: "等待工作区租约期间轮次已取消", waited, retained: false, cancelled: true };
    }
    const attempt = acquireWorkspaceLeases(plans);
    if (attempt.ok) return { ok: true, lease: attempt.lease, waited };
    if (attempt.retained) {
      return { ok: false, error: `${attempt.error}（存在退出未确认的进程，不等待）`, waited, retained: true };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return {
        ok: false,
        error: `${attempt.error}${waited ? "（已等待活跃写者退出确认，超时）" : ""}`,
        waited,
        retained: false,
      };
    }
    waited = true;
    await waitForWorkspaceLeaseChange(remaining, signal);
  }
}

/** 测试与审计使用：当前持有的租约快照。 */
export function activeWorkspaceLeaseSnapshot(): Array<{ key: string; mode: WorkspaceLeaseMode; label: string; note?: string }> {
  return [...activeWorkspaceLeases].map((lease) => ({
    key: lease.key,
    mode: lease.mode,
    label: lease.label,
    ...(lease.note ? { note: lease.note } : {}),
  }));
}

/** 仅测试使用：清空租约注册表，避免跨用例污染。 */
export function resetWorkspaceLeasesForTest(): void {
  activeWorkspaceLeases.clear();
}
