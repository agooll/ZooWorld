import { createHash } from "node:crypto";
import type { DiscoveredMcpServer, EcosystemSource } from "../../../packages/protocol/src/index.ts";

export type SanitizedExternalMcpServer =
  | {
      id: string;
      source: EcosystemSource;
      name: string;
      transport: "stdio";
      command: string;
      args: string[];
      envKeys: string[];
    }
  | {
      id: string;
      source: EcosystemSource;
      name: string;
      transport: "http";
      url: string;
      envKeys: string[];
    };

const MAX_EXTERNAL_MCP_SERVERS = 50;
const MAX_ARGS = 40;
const MAX_ENV_KEYS = 30;
const MCP_SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
const CONTROL_CHAR_RE = /[\r\n\0]/;
const VALID_SOURCES = new Set<EcosystemSource>(["claude", "codex", "cursor", "manual"]);

const FORBIDDEN_ENV_KEYS = new Set([
  "DAEMON_TOKEN",
  "ASTER_TOKEN",
  "ASTER_MCP_CAP",
  "ASTER_MCP_GATEWAY_URL",
  "ASTER_MCP_EVENT_LOG",
  "ASTER_PI_API_KEY",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_PERMISSION",
  "NODE_OPTIONS",
  "ELECTRON_RUN_AS_NODE",
]);

const FORBIDDEN_ENV_PREFIX_RE = /^(?:ASTER_|OPENCODE_|DAEMON_|CF_|CLOUDFLARE_|ELECTRON_)/i;

/** 校验环境变量名是否属于禁止转发给外接 MCP 子进程的内部凭据/控制变量。 */
export function isForbiddenMcpEnvKey(key: string): boolean {
  const upper = key.trim().toUpperCase();
  return FORBIDDEN_ENV_KEYS.has(upper) || FORBIDDEN_ENV_PREFIX_RE.test(upper);
}

/** 规范化 MCP 名称用于去重与防碰撞（连字符与下划线视为等价）。 */
export function canonicalMcpServerKey(name: string): string {
  return name.trim().toLowerCase().replace(/-/g, "_");
}

function sanitizeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2000 || CONTROL_CHAR_RE.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function sanitizeServerName(
  rawName: unknown,
  usedKeys: Set<string>,
): string | undefined {
  if (typeof rawName !== "string") return undefined;
  const name = rawName.trim();
  if (!MCP_SERVER_NAME_RE.test(name)) return undefined;
  const canonical = canonicalMcpServerKey(name);
  if (usedKeys.has(canonical)) return undefined;
  usedKeys.add(canonical);
  return name;
}

function sanitizeEnvKeys(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const key = item.trim();
    if (!ENV_KEY_RE.test(key) || isForbiddenMcpEnvKey(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
    if (out.length >= MAX_ENV_KEYS) break;
  }
  return out;
}

function sanitizeSingleServer(
  raw: unknown,
  usedKeys: Set<string>,
): SanitizedExternalMcpServer | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const name = sanitizeServerName(rec.name, usedKeys);
  if (!name) return undefined;

  const source: EcosystemSource = VALID_SOURCES.has(rec.source as EcosystemSource)
    ? (rec.source as EcosystemSource)
    : "claude";
  const id = typeof rec.id === "string" && rec.id.trim() && rec.id.length <= 120 && !CONTROL_CHAR_RE.test(rec.id)
    ? rec.id.trim()
    : `${source}:${name}`;
  const envKeys = sanitizeEnvKeys(rec.envKeys);

  if (rec.transport === "http") {
    const url = sanitizeHttpUrl(rec.url);
    if (!url) return undefined;
    return { id, source, name, transport: "http", url, envKeys };
  }

  if (rec.transport === "stdio") {
    const command = typeof rec.command === "string" ? rec.command.trim() : "";
    if (!command || command.length > 500 || CONTROL_CHAR_RE.test(command)) return undefined;
    const args = Array.isArray(rec.args)
      ? rec.args
          .filter((arg): arg is string => typeof arg === "string" && arg.length <= 1000 && !CONTROL_CHAR_RE.test(arg))
          .slice(0, MAX_ARGS)
      : [];
    return { id, source, name, transport: "stdio", command, args, envKeys };
  }

  return undefined;
}

/**
 * 对来自 Worker / 用户导入列表的外部 MCP 服务配置进行清洗：
 * - 拒绝与内置 server（默认保留 "aster"）重名或等价碰撞；
 * - 严格过滤控制字符、非法 URL 及危险内部环境变量名。
 */
export function sanitizeExternalMcpServers(
  rawServers: unknown,
  options: { reservedNames?: ReadonlySet<string> } = {},
): SanitizedExternalMcpServer[] {
  if (!Array.isArray(rawServers) || rawServers.length === 0) return [];
  const usedKeys = new Set<string>(["aster"]);
  if (options.reservedNames) {
    for (const reserved of options.reservedNames) {
      usedKeys.add(canonicalMcpServerKey(reserved));
    }
  }
  const out: SanitizedExternalMcpServer[] = [];
  for (const item of rawServers) {
    const parsed = sanitizeSingleServer(item as DiscoveredMcpServer, usedKeys);
    if (parsed) out.push(parsed);
    if (out.length >= MAX_EXTERNAL_MCP_SERVERS) break;
  }
  return out;
}

/** 计算外部 MCP 集合的确定性指纹，用于区分不同工具配置对应的执行槽与 Pi 会话目录。 */
export function externalMcpSignature(servers: readonly SanitizedExternalMcpServer[]): string {
  if (servers.length === 0) return "";
  return createHash("sha256").update(JSON.stringify(servers)).digest("hex").slice(0, 16);
}

function collectClearedHostEnv(processEnv: NodeJS.ProcessEnv): Record<string, string> {
  const cleared: Record<string, string> = {};
  for (const [key, value] of Object.entries(processEnv)) {
    if (value !== undefined && isForbiddenMcpEnvKey(key)) {
      cleared[key] = "";
    }
  }
  return cleared;
}

/** 只提取当前宿主已存在且允许转发的安全环境变量，同时显式清空敏感宿主键。 */
export function resolveSafeMcpEnv(
  envKeys: readonly string[],
  processEnv: NodeJS.ProcessEnv = process.env,
): {
  allowedEnv: Record<string, string>;
  allowedKeysPresent: string[];
  clearedEnv: Record<string, string>;
} {
  const allowedEnv: Record<string, string> = {};
  const allowedKeysPresent: string[] = [];
  for (const key of envKeys) {
    if (!ENV_KEY_RE.test(key) || isForbiddenMcpEnvKey(key)) continue;
    const value = processEnv[key];
    if (typeof value === "string" && value.length > 0) {
      allowedEnv[key] = value;
      allowedKeysPresent.push(key);
    }
  }
  return {
    allowedEnv,
    allowedKeysPresent,
    clearedEnv: collectClearedHostEnv(processEnv),
  };
}

/** 转为 OpenCode `OPENCODE_CONFIG_CONTENT.mcp.servers` 结构。 */
export function toOpenCodeMcpEntries(
  servers: readonly SanitizedExternalMcpServer[],
  processEnv: NodeJS.ProcessEnv = process.env,
): Record<string, Record<string, unknown>> {
  const entries: Record<string, Record<string, unknown>> = {};
  for (const server of servers) {
    if (server.transport === "http") {
      entries[server.name] = { type: "remote", url: server.url, enabled: true };
      continue;
    }
    const { allowedEnv, clearedEnv } = resolveSafeMcpEnv(server.envKeys, processEnv);
    const environment = { ...clearedEnv, ...allowedEnv };
    entries[server.name] = {
      type: "local",
      command: [server.command, ...server.args],
      enabled: true,
      ...(Object.keys(environment).length > 0 ? { environment } : {}),
    };
  }
  return entries;
}

/** 转为标准 ACP `session/new` / `session/load` 参数中的 `mcpServers` 数组（供 generic 引擎使用）。 */
export function toAcpSessionMcpServers(
  servers: readonly SanitizedExternalMcpServer[],
  processEnv: NodeJS.ProcessEnv = process.env,
): Array<Record<string, unknown>> {
  return servers.map((server) => {
    if (server.transport === "http") {
      return { type: "http", name: server.name, url: server.url, headers: [] };
    }
    const { allowedEnv } = resolveSafeMcpEnv(server.envKeys, processEnv);
    return {
      name: server.name,
      command: server.command,
      args: [...server.args],
      env: Object.entries(allowedEnv).map(([name, value]) => ({ name, value })),
    };
  });
}

/** 转为 Pi `${PI_CODING_AGENT_DIR}/mcp.json` 配置（环境变量走 `${KEY}` 引用，密钥绝不落盘）。 */
export function toPiMcpConfig(
  servers: readonly SanitizedExternalMcpServer[],
  processEnv: NodeJS.ProcessEnv = process.env,
): { mcpServers: Record<string, Record<string, unknown>> } {
  const mcpServers: Record<string, Record<string, unknown>> = {};
  for (const server of servers) {
    if (server.transport === "http") {
      mcpServers[server.name] = {
        type: "http",
        url: server.url,
        exposure: "direct",
      };
      continue;
    }
    const { allowedKeysPresent, clearedEnv } = resolveSafeMcpEnv(server.envKeys, processEnv);
    const env: Record<string, string> = {
      ...clearedEnv,
      ASTER_PI_API_KEY: "",
    };
    for (const key of allowedKeysPresent) {
      env[key] = `\${${key}}`;
    }
    mcpServers[server.name] = {
      command: server.command,
      args: [...server.args],
      exposure: "direct",
      env,
    };
  }
  return { mcpServers };
}
