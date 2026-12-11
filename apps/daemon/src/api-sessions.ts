import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { defaultDataDirectory } from "./api-authorizations.ts";

/**
 * OpenCode Go 要求带稳定的 `x-opencode-session`（`ses_<hex>`）。
 * 这里按 (bindingFingerprint, profileId, threadId) 的哈希保存，
 * 文件里不出现 threadId、聊天内容、本机路径或密钥。
 */
interface ApiSessionEntry {
  /** sha256(bindingFingerprint + profileId + threadId) 的 hex。 */
  key: string;
  sessionId: string;
  updatedAt: number;
}

interface ApiSessionStoreFile {
  version: 1;
  sessions: ApiSessionEntry[];
}

const MAX_SESSIONS = 2000;
const SESSION_ID_PATTERN = /^ses_[0-9a-f]{32}$/;

export function resolveApiSessionsFilePath(options: {
  dataDir?: string;
  sessionsFile?: string;
  authFile?: string;
} = {}): string {
  if (options.sessionsFile?.trim()) return resolve(options.sessionsFile.trim());
  if (options.dataDir?.trim()) return join(resolve(options.dataDir.trim()), "api-sessions.json");
  if (options.authFile?.trim()) return join(dirname(resolve(options.authFile.trim())), "api-sessions.json");
  return join(defaultDataDirectory(), "api-sessions.json");
}

/** 只在本机回环测试或访问 OpenCode 推理端点时需要会话头；其他供应商不发。 */
export function apiSessionHeaderRequired(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (host === "opencode.ai" || host.endsWith(".opencode.ai")) return true;
  const path = url.pathname.toLowerCase();
  return path.includes("/inference/go") || path.includes("/inference/openai");
}

/** 版本号来自根 package.json；读不到时退回固定标识，绝不把路径发出去。 */
function daemonVersion(): string {
  try {
    const raw = readFileSync(new URL("../../../package.json", import.meta.url), "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === "string" && /^\d+\.\d+\.\d+/.test(parsed.version)) return parsed.version;
  } catch {
    // 打包环境可能没有 package.json，使用固定版本。
  }
  return "0.1.0";
}

export const ASTER_USER_AGENT = `aster/${daemonVersion()}`;

function sessionKey(bindingFingerprint: string, profileId: string, threadId: string): string {
  return createHash("sha256")
    .update(bindingFingerprint)
    .update("\0")
    .update(profileId)
    .update("\0")
    .update(threadId)
    .digest("hex");
}

function validEntry(raw: unknown): ApiSessionEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.key !== "string" || !/^[0-9a-f]{64}$/.test(record.key)) return null;
  if (typeof record.sessionId !== "string" || !SESSION_ID_PATTERN.test(record.sessionId)) return null;
  const updatedAt = typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt) ? record.updatedAt : 0;
  return { key: record.key, sessionId: record.sessionId, updatedAt };
}

export class ApiSessionStore {
  private entries = new Map<string, ApiSessionEntry>();
  private loaded = false;
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!existsSync(this.filePath)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.filePath, "utf8"));
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const file = parsed as { version?: unknown; sessions?: unknown };
    if (file.version !== 1 || !Array.isArray(file.sessions)) return;
    for (const item of file.sessions) {
      const entry = validEntry(item);
      if (entry) this.entries.set(entry.key, entry);
    }
  }

  private persist(): void {
    const list = [...this.entries.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_SESSIONS);
    this.entries = new Map(list.map((entry) => [entry.key, entry]));
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const payload: ApiSessionStoreFile = { version: 1, sessions: list };
    const tempPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      renameSync(tempPath, this.filePath);
    } catch (error) {
      try {
        unlinkSync(tempPath);
      } catch {
        // 忽略临时文件清理失败
      }
      throw error;
    }
  }

  /** 同一执行机绑定 + 配置 + 会话线程得到稳定值；进程重启后从文件恢复。 */
  getOrCreate(bindingFingerprint: string, profileId: string, threadId: string): string {
    this.load();
    const key = sessionKey(bindingFingerprint, profileId, threadId);
    const existing = this.entries.get(key);
    if (existing) {
      existing.updatedAt = Date.now();
      this.persist();
      return existing.sessionId;
    }
    const sessionId = `ses_${randomBytes(16).toString("hex")}`;
    this.entries.set(key, { key, sessionId, updatedAt: Date.now() });
    this.persist();
    return sessionId;
  }

  /** 测试与运维排查用：只返回数量，不暴露内部键。 */
  size(): number {
    this.load();
    return this.entries.size;
  }
}

export interface ApiRequestHeaderInput {
  apiKey: string;
  endpoint: string;
  sessionId?: string;
}

/** 所有 API 请求统一使用可识别的 User-Agent；OpenCode 端点再附加稳定会话头。 */
export function buildApiRequestHeaders(input: ApiRequestHeaderInput): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "user-agent": ASTER_USER_AGENT,
    accept: "text/event-stream",
    ...(input.apiKey.trim() ? { authorization: `Bearer ${input.apiKey}` } : {}),
  };
  const sessionId = input.sessionId?.trim();
  if (sessionId && SESSION_ID_PATTERN.test(sessionId) && apiSessionHeaderRequired(input.endpoint)) {
    headers["x-opencode-session"] = sessionId;
  }
  return headers;
}
