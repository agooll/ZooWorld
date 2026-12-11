import { findSecretFieldPaths } from "../../../packages/protocol/src/index.ts";
import type {
  DiscoveredMcpServer,
  DiscoveredSkill,
  EcosystemSource,
  ImportedEcosystemConfig,
} from "../../../packages/protocol/src/index.ts";

const META_KEY = "ecosystem_imported_v1";
const SOURCES = new Set<EcosystemSource>(["claude", "codex", "cursor", "manual"]);

function validHttpEndpoint(raw: string): string | undefined {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function safeEndpointForServer(transport: "stdio" | "http", rawCmd: unknown, rawUrl: unknown): { ok: true; command?: string; url?: string } | { ok: false } {
  if (transport === "stdio") {
    const command = typeof rawCmd === "string" ? rawCmd.trim().slice(0, 300) : "";
    return command ? { ok: true, command } : { ok: false };
  }
  const url = typeof rawUrl === "string" ? validHttpEndpoint(rawUrl.trim().slice(0, 500)) : undefined;
  return url ? { ok: true, url } : { ok: false };
}

function pickBoundedStrings(raw: unknown, maxItems: number, maxLen = 400): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string" && item.length <= maxLen).slice(0, maxItems);
}

function sanitizeMcpServer(raw: unknown): DiscoveredMcpServer | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const source = typeof obj.source === "string" && SOURCES.has(obj.source as EcosystemSource)
    ? (obj.source as EcosystemSource)
    : null;
  const name = typeof obj.name === "string" ? obj.name.trim().slice(0, 120) : "";
  const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim().slice(0, 160) : (source && name ? `${source}:${name}` : "");
  const transport = obj.transport === "http" ? "http" : "stdio";
  if (!source || !name || !id) return null;
  const endpoint = safeEndpointForServer(transport, obj.command, obj.url);
  if (!endpoint.ok) return null;
  const configPath = typeof obj.configPath === "string" ? obj.configPath.trim().slice(0, 500) : (source === "manual" ? "Zoo World 设置" : "");
  const args = pickBoundedStrings(obj.args, 40);
  const envKeys = pickBoundedStrings(obj.envKeys, 30, 100);
  return {
    id,
    source,
    name,
    transport,
    ...(endpoint.command ? { command: endpoint.command } : {}),
    ...(args.length > 0 ? { args } : {}),
    ...(endpoint.url ? { url: endpoint.url } : {}),
    envKeys,
    configPath,
  };
}

function optTrimmedStr(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : undefined;
}

function optSha256(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  return /^[a-f0-9]{64}$/.test(trimmed) ? trimmed : undefined;
}

function sanitizeSkill(raw: unknown): DiscoveredSkill | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const source = typeof obj.source === "string" && SOURCES.has(obj.source as EcosystemSource) ? (obj.source as EcosystemSource) : null;
  const name = optTrimmedStr(obj.name, 120) ?? "";
  const path = optTrimmedStr(obj.path, 500) ?? "";
  const id = optTrimmedStr(obj.id, 160) ?? (source && name ? `${source}:${name}` : "");
  if (!source || !name || !path || !id) return null;

  const description = optTrimmedStr(obj.description, 300);
  const version = optTrimmedStr(obj.version, 64);
  const contentSha256 = optSha256(obj.contentSha256);
  const resourceDir = optTrimmedStr(obj.resourceDir, 500);
  const readError = optTrimmedStr(obj.readError, 240);
  const relativeRefs = pickBoundedStrings(obj.relativeRefs, 24, 200);
  const readStatus = obj.readStatus === "ready" || obj.readStatus === "missing" || obj.readStatus === "unreadable" ? obj.readStatus : undefined;
  const body = typeof obj.body === "string" ? obj.body.slice(0, 60_000) : undefined;
  const charCount = typeof obj.charCount === "number" && Number.isFinite(obj.charCount) ? obj.charCount : undefined;

  return {
    id, source, name, path,
    ...(description ? { description } : {}),
    ...(version ? { version } : {}),
    ...(contentSha256 ? { contentSha256 } : {}),
    ...(body !== undefined ? { body } : {}),
    ...(resourceDir ? { resourceDir } : {}),
    ...(relativeRefs.length > 0 ? { relativeRefs } : {}),
    ...(charCount !== undefined ? { charCount } : {}),
    ...(readStatus ? { readStatus } : {}),
    ...(readError ? { readError } : {}),
  };
}

export function readImportedEcosystem(metaGet: (key: string) => unknown): ImportedEcosystemConfig {
  const raw = metaGet(META_KEY);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { mcpServers: [], skills: [], updatedAt: 0 };
  }
  const obj = raw as Record<string, unknown>;
  return {
    mcpServers: Array.isArray(obj.mcpServers)
      ? obj.mcpServers.map(sanitizeMcpServer).filter((item): item is DiscoveredMcpServer => item !== null)
      : [],
    skills: Array.isArray(obj.skills)
      ? obj.skills.map(sanitizeSkill).filter((item): item is DiscoveredSkill => item !== null)
      : [],
    updatedAt: typeof obj.updatedAt === "number" ? obj.updatedAt : 0,
  };
}

export function mergeImportedEcosystem(
  metaGet: (key: string) => unknown,
  metaSet: (key: string, value: unknown) => void,
  input: unknown,
): { ok: true; imported: ImportedEcosystemConfig } | { ok: false; error: string } {
  const secretPaths = findSecretFieldPaths(input);
  if (secretPaths.length > 0) {
    return { ok: false, error: `导入数据包含敏感字段（${secretPaths[0]}），已拒绝保存；仅支持导入环境键名列表。` };
  }
  const body = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const current = readImportedEcosystem(metaGet);

  const serverMap = new Map(current.mcpServers.map((item) => [item.id, item]));
  if (Array.isArray(body.mcpServers)) {
    for (const raw of body.mcpServers) {
      const clean = sanitizeMcpServer(raw);
      if (clean && serverMap.size < 100) serverMap.set(clean.id, clean);
    }
  }

  const skillMap = new Map(current.skills.map((item) => [item.id, item]));
  if (Array.isArray(body.skills)) {
    for (const raw of body.skills) {
      const clean = sanitizeSkill(raw);
      if (clean && skillMap.size < 100) skillMap.set(clean.id, clean);
    }
  }

  const imported: ImportedEcosystemConfig = {
    mcpServers: [...serverMap.values()],
    skills: [...skillMap.values()],
    updatedAt: Date.now(),
  };
  metaSet(META_KEY, imported);
  return { ok: true, imported };
}

export function removeImportedEcosystemItem(
  metaGet: (key: string) => unknown,
  metaSet: (key: string, value: unknown) => void,
  kind: "mcp" | "skill",
  id: string,
): ImportedEcosystemConfig {
  const current = readImportedEcosystem(metaGet);
  const imported: ImportedEcosystemConfig = {
    mcpServers: kind === "mcp" ? current.mcpServers.filter((item) => item.id !== id) : current.mcpServers,
    skills: kind === "skill" ? current.skills.filter((item) => item.id !== id) : current.skills,
    updatedAt: Date.now(),
  };
  metaSet(META_KEY, imported);
  return imported;
}
