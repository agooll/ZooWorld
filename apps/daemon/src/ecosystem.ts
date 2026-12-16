import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type {
  DiscoveredMcpServer,
  DiscoveredSkill,
  EcosystemDiscoveryResult,
  EcosystemSource,
} from "../../../packages/protocol/src/index.ts";
import { readSkillDocumentDetails } from "./skill-binding.ts";

const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_SKILL_HEAD_BYTES = 8 * 1024;

function safeReadUtf8(filePath: string, maxBytes: number): string | null {
  try {
    if (!existsSync(filePath)) return null;
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function sanitizeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function extractEnvKeys(raw: unknown): string[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  return Object.keys(raw as Record<string, unknown>)
    .map((key) => key.trim())
    .filter((key) => Boolean(key) && key.length <= 100)
    .slice(0, 30);
}

function collectJsonMcpServers(
  source: EcosystemSource,
  configPath: string,
  out: Map<string, DiscoveredMcpServer>,
  warnings: string[],
): void {
  const raw = safeReadUtf8(configPath, MAX_CONFIG_BYTES);
  if (raw === null) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    warnings.push(`${source} 配置文件解析失败：${configPath}`);
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
  const mcpObj = (parsed as Record<string, unknown>).mcpServers;
  if (!mcpObj || typeof mcpObj !== "object" || Array.isArray(mcpObj)) return;

  for (const [name, entry] of Object.entries(mcpObj as Record<string, unknown>)) {
    const cleanName = name.trim();
    if (!cleanName || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const cleanUrl = sanitizeHttpUrl(rec.url ?? rec.serverUrl);
    const command = typeof rec.command === "string" ? rec.command.trim() : "";
    const args = Array.isArray(rec.args)
      ? rec.args.filter((item): item is string => typeof item === "string").slice(0, 40)
      : undefined;
    const transport: "stdio" | "http" = cleanUrl ? "http" : "stdio";
    if (transport === "stdio" && !command) continue;

    const id = `${source}:${cleanName}`;
    if (out.has(id)) continue;
    out.set(id, {
      id,
      source,
      name: cleanName,
      transport,
      ...(command ? { command } : {}),
      ...(args && args.length > 0 ? { args } : {}),
      ...(cleanUrl ? { url: cleanUrl } : {}),
      envKeys: extractEnvKeys(rec.env),
      configPath,
    });
  }
}

function unquoteTomlString(raw: string): string {
  const trimmed = raw.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseTomlStringArray(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return [];
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  return inner
    .split(",")
    .map((item) => unquoteTomlString(item))
    .filter(Boolean)
    .slice(0, 40);
}

/**
 * Lightweight Codex config.toml MCP parser: extracts command, args, sanitized url, and env KEY NAMES ONLY.
 */
function collectCodexTomlMcpServers(
  configPath: string,
  out: Map<string, DiscoveredMcpServer>,
  warnings: string[],
): void {
  const raw = safeReadUtf8(configPath, MAX_CONFIG_BYTES);
  if (raw === null) return;
  try {
    const acc = new Map<string, { command?: string; args?: string[]; url?: string; envKeys: string[] }>();
    let currentServer: string | null = null;
    let inEnv = false;

    for (const rawLine of raw.split(/\r?\n/)) {
      const noComment = rawLine.replace(/(^|\s)#.*$/, "").trim();
      if (!noComment) continue;
      const sectionMatch = noComment.match(/^\[([^\]]+)\]$/);
      if (sectionMatch) {
        const header = sectionMatch[1]!.trim();
        const envMatch = header.match(/^mcp_servers\.([^.]+)\.env$/);
        const srvMatch = header.match(/^mcp_servers\.([^.]+)$/);
        if (envMatch) {
          currentServer = unquoteTomlString(envMatch[1]!);
          inEnv = true;
          if (!acc.has(currentServer)) acc.set(currentServer, { envKeys: [] });
        } else if (srvMatch) {
          currentServer = unquoteTomlString(srvMatch[1]!);
          inEnv = false;
          if (!acc.has(currentServer)) acc.set(currentServer, { envKeys: [] });
        } else {
          currentServer = null;
          inEnv = false;
        }
        continue;
      }
      if (!currentServer) continue;
      const kv = noComment.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
      if (!kv) continue;
      const key = kv[1]!.trim();
      const val = kv[2]!.trim();
      const entry = acc.get(currentServer)!;
      if (inEnv) {
        if (key && entry.envKeys.length < 30 && !entry.envKeys.includes(key)) {
          entry.envKeys.push(key);
        }
      } else if (key === "command") {
        entry.command = unquoteTomlString(val);
      } else if (key === "args") {
        entry.args = parseTomlStringArray(val);
      } else if (key === "url") {
        entry.url = sanitizeHttpUrl(unquoteTomlString(val));
      }
    }

    for (const [name, entry] of acc.entries()) {
      const transport: "stdio" | "http" = entry.url ? "http" : "stdio";
      if (transport === "stdio" && !entry.command) continue;
      const id = `codex:${name}`;
      if (out.has(id)) continue;
      out.set(id, {
        id,
        source: "codex",
        name,
        transport,
        ...(entry.command ? { command: entry.command } : {}),
        ...(entry.args && entry.args.length > 0 ? { args: entry.args } : {}),
        ...(entry.url ? { url: entry.url } : {}),
        envKeys: entry.envKeys,
        configPath,
      });
    }
  } catch {
    warnings.push(`codex 配置解析失败：${configPath}`);
  }
}

function scanSkillDirs(source: EcosystemSource, rootDir: string, out: Map<string, DiscoveredSkill>): void {
  try {
    if (!existsSync(rootDir)) return;
    for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillFile = join(rootDir, entry.name, "SKILL.md");
      if (!existsSync(skillFile)) continue;
      const details = readSkillDocumentDetails(skillFile, entry.name);
      const id = `${source}:${details.name}`;
      if (out.has(id)) continue;
      out.set(id, {
        id,
        source,
        name: details.name,
        ...(details.description ? { description: details.description } : {}),
        path: skillFile,
        ...(details.version ? { version: details.version } : {}),
        ...(details.contentSha256 ? { contentSha256: details.contentSha256 } : {}),
        ...(details.body !== undefined ? { body: details.body } : {}),
        resourceDir: details.resourceDir,
        relativeRefs: details.relativeRefs,
        charCount: details.charCount,
        readStatus: details.readStatus,
        ...(details.readError ? { readError: details.readError } : {}),
      });
    }
  } catch {
    // ignore missing/unreadable skill folder
  }
}

function scanFlatMarkdownSkills(
  source: EcosystemSource,
  dirPath: string,
  extensions: string[],
  out: Map<string, DiscoveredSkill>,
): void {
  try {
    if (!existsSync(dirPath)) return;
    for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (!extensions.some((ext) => entry.name.toLowerCase().endsWith(ext))) continue;
      const fullPath = join(dirPath, entry.name);
      const stem = basename(entry.name).replace(/\.[^.]+$/, "");
      const details = readSkillDocumentDetails(fullPath, stem);
      const id = `${source}:${details.name}`;
      if (out.has(id)) continue;
      out.set(id, {
        id,
        source,
        name: details.name,
        ...(details.description ? { description: details.description } : {}),
        path: fullPath,
        ...(details.version ? { version: details.version } : {}),
        ...(details.contentSha256 ? { contentSha256: details.contentSha256 } : {}),
        ...(details.body !== undefined ? { body: details.body } : {}),
        resourceDir: details.resourceDir,
        relativeRefs: details.relativeRefs,
        charCount: details.charCount,
        readStatus: details.readStatus,
        ...(details.readError ? { readError: details.readError } : {}),
      });
    }
  } catch {
    // ignore unreadable directory
  }
}

/**
 * Read-only scan of local Claude, Codex, and Cursor MCP server & skill definitions.
 * Strictly strips credentials and env values — only env var names and sanitized origins leave the host.
 */
export function discoverLocalEcosystem(options: { homeDir?: string; workspaceDir?: string } = {}): EcosystemDiscoveryResult {
  const home = options.homeDir ?? homedir();
  const ws = options.workspaceDir;
  const mcpMap = new Map<string, DiscoveredMcpServer>();
  const skillMap = new Map<string, DiscoveredSkill>();
  const warnings: string[] = [];

  // Claude Code / Desktop
  collectJsonMcpServers("claude", join(home, ".claude.json"), mcpMap, warnings);
  collectJsonMcpServers("claude", join(home, ".claude", "settings.json"), mcpMap, warnings);
  if (ws) collectJsonMcpServers("claude", join(ws, ".mcp.json"), mcpMap, warnings);
  scanSkillDirs("claude", join(home, ".claude", "skills"), skillMap);
  if (ws) scanSkillDirs("claude", join(ws, ".claude", "skills"), skillMap);
  scanFlatMarkdownSkills("claude", join(home, ".claude", "commands"), [".md"], skillMap);

  // Codex / Open-standard agent skills (.codex, .agents, .gemini, opencode)
  collectCodexTomlMcpServers(join(home, ".codex", "config.toml"), mcpMap, warnings);
  scanSkillDirs("codex", join(home, ".codex", "skills"), skillMap);
  scanSkillDirs("codex", join(home, ".agents", "skills"), skillMap);
  scanSkillDirs("codex", join(home, ".gemini", "config", "skills"), skillMap);
  scanSkillDirs("codex", join(home, ".config", "opencode", "skills"), skillMap);
  if (ws) scanSkillDirs("codex", join(ws, ".agents", "skills"), skillMap);

  // Cursor
  collectJsonMcpServers("cursor", join(home, ".cursor", "mcp.json"), mcpMap, warnings);
  if (ws) collectJsonMcpServers("cursor", join(ws, ".cursor", "mcp.json"), mcpMap, warnings);
  scanSkillDirs("cursor", join(home, ".cursor", "skills"), skillMap);
  if (ws) scanFlatMarkdownSkills("cursor", join(ws, ".cursor", "rules"), [".mdc", ".md"], skillMap);

  return {
    scannedAt: Date.now(),
    sourcesChecked: ["claude", "codex", "cursor"],
    mcpServers: [...mcpMap.values()],
    skills: [...skillMap.values()],
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
