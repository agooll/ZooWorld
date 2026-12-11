import { existsSync, readdirSync, realpathSync, statSync, watch, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import type { FolderWatchEventKind, FolderWatchFileEvent, FolderWatchRule } from "../../../packages/protocol/src/index.ts";

const IGNORED_SEGMENT_RE = /(?:^|[\\/])(?:\.git|node_modules|\.aster|\.ssh|\.gnupg|\.aws|dist|dist-desktop)(?:$|[\\/])/i;
const IGNORED_TEMP_FILE_RE = /^(?:~\$|\.#)|(?:\.tmp|\.temp|\.part|\.crdownload|\.swp)$/i;
const SENSITIVE_DIR_RE = /[\\/](?:\.ssh|\.gnupg|\.aws|\.kube|\.docker|\.aster|\.config[\\/]gh)(?:$|[\\/])/i;

function expandUserHome(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function isProtectedSystemDir(dirPath: string): boolean {
  const normalized = dirPath.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  if (!normalized || /^[a-z]:$/.test(normalized) || normalized === "/") return true;
  if (SENSITIVE_DIR_RE.test(dirPath)) return true;
  const blockedPrefixes = [
    "/etc", "/usr", "/bin", "/sbin", "/var", "/proc", "/sys", "/dev", "/system", "/library",
    "c:/windows", "c:/program files", "c:/program files (x86)", "c:/programdata",
  ];
  return blockedPrefixes.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`));
}

export function resolveWatchDirectory(
  baseWorkspace: string,
  requestedPath: string,
): { ok: true; dir: string } | { ok: false; error: string } {
  const expanded = expandUserHome(requestedPath);
  if (!expanded || /[\0\r\n]/.test(expanded)) {
    return { ok: false, error: "监听目录路径无效" };
  }
  const candidate = isAbsolute(expanded) ? resolve(expanded) : resolve(baseWorkspace, expanded);
  if (isProtectedSystemDir(candidate)) {
    return { ok: false, error: `禁止监听受保护的系统或凭据目录：${candidate}` };
  }
  if (!existsSync(candidate)) {
    return { ok: false, error: `监听目录不存在：${candidate}` };
  }
  let real: string;
  try {
    real = realpathSync.native(candidate);
  } catch {
    real = candidate;
  }
  if (isProtectedSystemDir(real)) {
    return { ok: false, error: `禁止监听受保护的系统或凭据目录：${real}` };
  }
  try {
    if (!statSync(real).isDirectory()) {
      return { ok: false, error: `监听目标不是文件夹：${real}` };
    }
  } catch {
    return { ok: false, error: `无法访问监听目录：${real}` };
  }
  return { ok: true, dir: real };
}

function compileGlob(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

export function matchesWatchPattern(relativePath: string, pattern?: string): boolean {
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || IGNORED_SEGMENT_RE.test(normalized)) return false;
  const file = basename(normalized);
  if (!file || file.startsWith(".") || IGNORED_TEMP_FILE_RE.test(file)) return false;
  const trimmedPattern = (pattern ?? "").trim();
  if (!trimmedPattern) return true;
  const tokens = trimmedPattern
    .split(/[,;\n]/)
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 12);
  if (tokens.length === 0) return true;
  return tokens.some((token) => {
    const regex = compileGlob(token);
    return regex.test(file) || regex.test(normalized);
  });
}

function seedKnownFiles(dir: string, limit = 1500): Set<string> {
  const known = new Set<string>();
  const stack: Array<{ abs: string; rel: string }> = [{ abs: dir, rel: "" }];
  while (stack.length > 0 && known.size < limit) {
    const next = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(next.abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const rel = next.rel ? `${next.rel}/${entry.name}` : entry.name;
      if (IGNORED_SEGMENT_RE.test(rel) || entry.name.startsWith(".")) continue;
      if (entry.isDirectory()) {
        stack.push({ abs: join(next.abs, entry.name), rel });
      } else if (entry.isFile()) {
        known.add(rel.replace(/\\/g, "/"));
      }
      if (known.size >= limit) break;
    }
  }
  return known;
}

interface ActiveWatch {
  signature: string;
  rule: FolderWatchRule;
  dir: string;
  watcher: FSWatcher;
  knownFiles: Set<string>;
  pending: Map<string, FolderWatchFileEvent>;
  timer?: ReturnType<typeof setTimeout>;
}

export class FolderWatcherManager {
  private readonly workspace: string;
  private readonly debounceMs: number;
  private readonly watches = new Map<string, ActiveWatch>();
  private readonly onTriggered: (payload: {
    routineId: string;
    watchPath: string;
    events: FolderWatchFileEvent[];
    triggeredAt: number;
  }) => void;
  private readonly onError?: (routineId: string, error: string) => void;

  constructor(options: {
    workspace: string;
    debounceMs?: number;
    onTriggered: (payload: {
      routineId: string;
      watchPath: string;
      events: FolderWatchFileEvent[];
      triggeredAt: number;
    }) => void;
    onError?: (routineId: string, error: string) => void;
  }) {
    this.workspace = options.workspace;
    this.debounceMs = options.debounceMs ?? 1200;
    this.onTriggered = options.onTriggered;
    this.onError = options.onError;
  }

  private stopWatch(routineId: string): void {
    const active = this.watches.get(routineId);
    if (!active) return;
    if (active.timer) clearTimeout(active.timer);
    try { active.watcher.close(); } catch { /* 忽略关闭异常 */ }
    this.watches.delete(routineId);
  }

  private scheduleFlush(active: ActiveWatch): void {
    if (active.timer) clearTimeout(active.timer);
    active.timer = setTimeout(() => {
      active.timer = undefined;
      if (!this.watches.has(active.rule.routineId) || active.pending.size === 0) return;
      const events = Array.from(active.pending.values()).slice(0, 25);
      active.pending.clear();
      this.onTriggered({
        routineId: active.rule.routineId,
        watchPath: active.dir,
        events,
        triggeredAt: Date.now(),
      });
    }, this.debounceMs);
    active.timer.unref?.();
  }

  private recordFileEvent(active: ActiveWatch, rawFilename: string | Buffer | null): void {
    if (!rawFilename) return;
    const rel = String(rawFilename).replace(/\\/g, "/").replace(/^\/+/, "");
    if (!matchesWatchPattern(rel, active.rule.watchPattern)) return;
    const full = join(active.dir, rel);
    let stat;
    try {
      stat = statSync(full);
    } catch {
      return;
    }
    if (!stat.isFile()) return;
    const existed = active.knownFiles.has(rel);
    const kind: "create" | "modify" = existed ? "modify" : "create";
    active.knownFiles.add(rel);
    const wanted: FolderWatchEventKind = active.rule.watchEvent ?? "both";
    if (wanted !== "both" && wanted !== kind) return;
    active.pending.set(rel, { kind, relativePath: rel, bytes: stat.size });
    this.scheduleFlush(active);
  }

  sync(rules: FolderWatchRule[]): void {
    const desired = new Map<string, FolderWatchRule>();
    for (const rule of Array.isArray(rules) ? rules : []) {
      if (rule?.routineId && rule?.watchPath) desired.set(rule.routineId, rule);
    }
    for (const id of [...this.watches.keys()]) {
      if (!desired.has(id)) this.stopWatch(id);
    }
    for (const [id, rule] of desired) {
      const signature = JSON.stringify([rule.watchPath, rule.watchPattern ?? "", rule.watchEvent ?? "both"]);
      const current = this.watches.get(id);
      if (current && current.signature === signature) continue;
      this.stopWatch(id);
      const checked = resolveWatchDirectory(this.workspace, rule.watchPath);
      if (!checked.ok) {
        this.onError?.(id, checked.error);
        continue;
      }
      try {
        const knownFiles = seedKnownFiles(checked.dir);
        const active: ActiveWatch = {
          signature,
          rule,
          dir: checked.dir,
          knownFiles,
          pending: new Map(),
          watcher: null as unknown as FSWatcher,
        };
        active.watcher = watch(checked.dir, { recursive: true }, (_eventType, filename) => {
          this.recordFileEvent(active, filename);
        });
        active.watcher.on("error", (err) => {
          this.onError?.(id, err instanceof Error ? err.message : String(err));
        });
        this.watches.set(id, active);
      } catch (err) {
        this.onError?.(id, err instanceof Error ? err.message : String(err));
      }
    }
  }

  activeCount(): number {
    return this.watches.size;
  }

  disposeAll(): void {
    for (const id of [...this.watches.keys()]) {
      this.stopWatch(id);
    }
  }
}
