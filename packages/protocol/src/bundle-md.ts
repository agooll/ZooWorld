import { findSecretFieldPaths } from "../api-profile-contract.mjs";
import {
  ALL_PERMISSION_CATEGORIES,
  type PermissionCategory,
  type PermissionLevel,
  type PermissionOverrides,
  type SkillItem,
} from "./permissions.ts";
import type { BotInfo, RoomInfo } from "./thread.ts";

export interface BotBundleSpec {
  name: string;
  avatar?: string;
  roleDescription?: string;
  model?: string;
  instructions: string;
  skills?: SkillItem[];
  requiredMcps: string[];
  recommendedPermissions?: PermissionOverrides;
}

export interface TeamBundleMemberSpec {
  name: string;
  avatar?: string;
  role: "coordinator" | "member";
  roleDescription?: string;
  model?: string;
  toolAccess: "approval" | "readonly";
  muted: boolean;
  instructions: string;
}

export interface TeamBundleSpec {
  title: string;
  coordinatorName?: string;
  routingMode: "smart" | "coordinator";
  announcement?: string;
  members: TeamBundleMemberSpec[];
  requiredMcps: string[];
  recommendedPermissions?: PermissionOverrides;
}

export type ParsedConfigBundle =
  | { kind: "bot"; bot: BotBundleSpec; warnings: string[] }
  | { kind: "team"; team: TeamBundleSpec; warnings: string[] };

const MAX_BUNDLE_CHARS = 256 * 1024;
const VALID_CATEGORIES = new Set<string>(ALL_PERMISSION_CATEGORIES);
const VALID_LEVELS = new Set<string>(["never", "ask", "always"]);
const RAW_SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/,
  /\bAIza[0-9A-Za-z_-]{24,}\b/,
  /\bghp_[0-9A-Za-z]{20,}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

function yamlScalar(value: unknown): string {
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  const str = String(value ?? "");
  if (!str) return '""';
  if (/^[a-zA-Z0-9_.\-/: ]+$/.test(str) && !["true", "false", "null"].includes(str.toLowerCase()) && !str.startsWith(" ")) {
    return str;
  }
  return JSON.stringify(str);
}

function parseScalar(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '""' || trimmed === "''" || trimmed === "null" || trimmed === "~") return "";
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+$/.test(trimmed)) return Number(trimmed);
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    if (trimmed.startsWith('"')) {
      try { return JSON.parse(trimmed); } catch { /* fallback below */ }
    }
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function permissionEntries(overrides?: PermissionOverrides): Array<[PermissionCategory, PermissionLevel]> {
  if (!overrides) return [];
  const entries: Array<[PermissionCategory, PermissionLevel]> = [];
  for (const cat of ALL_PERMISSION_CATEGORIES) {
    const val = overrides[cat];
    if (typeof val === "string" && VALID_LEVELS.has(val)) {
      entries.push([cat, val as PermissionLevel]);
    }
  }
  return entries;
}

function appendYamlPerms(lines: string[], overrides?: PermissionOverrides): void {
  const entries = permissionEntries(overrides);
  if (entries.length === 0) return;
  lines.push("recommendedPermissions:");
  for (const [cat, level] of entries) {
    lines.push(`  ${cat}: ${level}`);
  }
}

function appendYamlStringList(lines: string[], key: string, items: string[]): void {
  if (items.length === 0) return;
  lines.push(`${key}:`);
  for (const item of items) {
    lines.push(`  - ${yamlScalar(item)}`);
  }
}

function sanitizeNamesList(names?: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of names ?? []) {
    const clean = String(raw ?? "").trim().slice(0, 80);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function serializeBotBundleMarkdown(input: {
  bot: Pick<BotInfo, "name" | "avatar" | "roleDescription" | "model" | "instructions" | "skills" | "permissionOverrides">;
  requiredMcps?: string[];
  recommendedPermissions?: PermissionOverrides;
}): string {
  const lines = [
    "---",
    "kind: aster-bot",
    "version: 1",
    `name: ${yamlScalar(input.bot.name)}`,
    ...(input.bot.avatar ? [`avatar: ${yamlScalar(input.bot.avatar)}`] : []),
    ...(input.bot.roleDescription ? [`roleDescription: ${yamlScalar(input.bot.roleDescription)}`] : []),
    ...(input.bot.model ? [`model: ${yamlScalar(input.bot.model)}`] : []),
  ];
  appendYamlStringList(lines, "requiredMcps", sanitizeNamesList(input.requiredMcps));
  appendYamlPerms(lines, input.recommendedPermissions ?? input.bot.permissionOverrides);
  const skills = (input.bot.skills ?? []).filter((s) => s?.name).map((s) => `${s.name}${s.enabled === false ? " [off]" : ""}`);
  appendYamlStringList(lines, "skills", skills);
  lines.push("---", "", "## System Prompt", "", (input.bot.instructions ?? "").trim(), "");
  return lines.join("\n");
}

export function serializeTeamBundleMarkdown(input: {
  room: Pick<RoomInfo, "title" | "coordinatorBotId" | "members" | "settings">;
  bots: BotInfo[];
  requiredMcps?: string[];
}): string {
  const botMap = new Map(input.bots.map((b) => [b.id, b]));
  const activeMembers = input.room.members.filter((m) => !m.removedAt);
  const coordBot = botMap.get(input.room.coordinatorBotId);
  const routingMode = input.room.settings?.routingMode === "coordinator" ? "coordinator" : "smart";
  const lines = [
    "---",
    "kind: aster-team",
    "version: 1",
    `title: ${yamlScalar(input.room.title)}`,
    ...(coordBot?.name ? [`coordinatorName: ${yamlScalar(coordBot.name)}`] : []),
    `routingMode: ${routingMode}`,
    ...(input.room.settings?.announcement ? [`announcement: ${yamlScalar(input.room.settings.announcement)}`] : []),
  ];
  appendYamlStringList(lines, "requiredMcps", sanitizeNamesList(input.requiredMcps));
  appendYamlPerms(lines, input.room.settings?.permissionOverrides);
  lines.push("members:");
  const promptBlocks: string[] = [];
  for (const member of activeMembers) {
    const bot = botMap.get(member.botId);
    const name = bot?.name ?? member.name;
    lines.push(`  - name: ${yamlScalar(name)}`);
    if (bot?.avatar) lines.push(`    avatar: ${yamlScalar(bot.avatar)}`);
    lines.push(`    role: ${member.role === "coordinator" ? "coordinator" : "member"}`);
    if (bot?.roleDescription) lines.push(`    roleDescription: ${yamlScalar(bot.roleDescription)}`);
    if (bot?.model) lines.push(`    model: ${yamlScalar(bot.model)}`);
    lines.push(`    toolAccess: ${member.toolAccess === "readonly" ? "readonly" : "approval"}`);
    lines.push(`    muted: ${Boolean(member.muted)}`);
    promptBlocks.push(`## Member: ${name}\n\n${(bot?.instructions ?? "").trim()}`);
  }
  lines.push("---", "", promptBlocks.join("\n\n").trim(), "");
  return lines.join("\n");
}

function splitFrontmatterAndBody(rawMd: string): { frontmatter: string; body: string } {
  const normalized = rawMd.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    throw new Error("配置包缺少标准 YAML Frontmatter（必须以 --- 开头）");
  }
  const endIdx = normalized.indexOf("\n---\n", 4);
  const trailingIdx = endIdx >= 0 ? endIdx : (normalized.endsWith("\n---") ? normalized.length - 4 : -1);
  if (trailingIdx < 0) {
    throw new Error("配置包 Frontmatter 缺少结束分隔符 ---");
  }
  return {
    frontmatter: normalized.slice(4, trailingIdx),
    body: normalized.slice(trailingIdx + 5).trim(),
  };
}

function applyIndentedYamlEntry(
  root: Record<string, unknown>,
  key: string,
  line: string,
  state: { listItem: Record<string, unknown> | null },
): void {
  const itemField = line.match(/^\s{4,}([a-zA-Z0-9_]+)\s*:\s*(.*)$/);
  if (itemField && state.listItem) {
    state.listItem[itemField[1]!] = parseScalar(itemField[2]!);
    return;
  }
  const listObjStart = line.match(/^\s{2}-\s+([a-zA-Z0-9_]+)\s*:\s*(.*)$/);
  if (listObjStart) {
    const arr = Array.isArray(root[key]) ? (root[key] as unknown[]) : [];
    const obj: Record<string, unknown> = { [listObjStart[1]!]: parseScalar(listObjStart[2]!) };
    arr.push(obj);
    root[key] = arr;
    state.listItem = obj;
    return;
  }
  const listScalar = line.match(/^\s{2}-\s+(.+)$/);
  if (listScalar) {
    const arr = Array.isArray(root[key]) ? (root[key] as unknown[]) : [];
    arr.push(parseScalar(listScalar[1]!));
    root[key] = arr;
    state.listItem = null;
    return;
  }
  const mapField = line.match(/^\s{2,}([a-zA-Z0-9_]+)\s*:\s*(.*)$/);
  if (mapField) {
    const existing = root[key];
    const obj = existing && typeof existing === "object" && !Array.isArray(existing)
      ? (existing as Record<string, unknown>)
      : {};
    obj[mapField[1]!] = parseScalar(mapField[2]!);
    root[key] = obj;
    state.listItem = null;
  }
}

function parseSimpleYaml(yamlText: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let currentKey = "";
  const state: { listItem: Record<string, unknown> | null } = { listItem: null };
  for (const rawLine of yamlText.split("\n")) {
    if (!rawLine.trim() || rawLine.trim().startsWith("#")) continue;
    const topMatch = rawLine.match(/^([a-zA-Z0-9_]+)\s*:\s*(.*)$/);
    if (topMatch) {
      currentKey = topMatch[1]!;
      state.listItem = null;
      const rest = topMatch[2]!.trim();
      if (rest) root[currentKey] = parseScalar(rest);
      else root[currentKey] = root[currentKey] ?? [];
      continue;
    }
    if (currentKey && /^\s+/.test(rawLine)) {
      applyIndentedYamlEntry(root, currentKey, rawLine, state);
    }
  }
  return root;
}

function extractPermissionOverrides(raw: unknown): PermissionOverrides | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: PermissionOverrides = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!VALID_CATEGORIES.has(k) || typeof v !== "string" || !VALID_LEVELS.has(v)) continue;
    out[k as PermissionCategory] = v as PermissionLevel;
    count += 1;
  }
  return count > 0 ? out : undefined;
}

function assertBundleIsSecretFree(meta: Record<string, unknown>, body: string): void {
  const secretPaths = findSecretFieldPaths(meta);
  if (secretPaths.length > 0) {
    throw new Error(`配置包包含禁止写入的敏感字段：${secretPaths.join("、")}`);
  }
  const combined = `${JSON.stringify(meta)}\n${body}`;
  for (const pattern of RAW_SECRET_PATTERNS) {
    if (pattern.test(combined)) {
      throw new Error("配置包检测到疑似真实密钥或私钥文本，已拒绝导入");
    }
  }
}

function parseMemberPromptSections(body: string): Map<string, string> {
  const map = new Map<string, string>();
  const sections = body.split(/^##\s+Member:\s*/m);
  for (let i = 1; i < sections.length; i += 1) {
    const chunk = sections[i]!;
    const nl = chunk.indexOf("\n");
    if (nl < 0) continue;
    const name = chunk.slice(0, nl).trim();
    const prompt = chunk.slice(nl + 1).trim();
    if (name) map.set(name, prompt);
  }
  return map;
}

function parseBotPromptBody(body: string): string {
  const cleaned = body.replace(/^##\s+System\s+Prompt\s*\n+/i, "").trim();
  return cleaned;
}

function optMetaText(value: unknown, maxLen: number): string | undefined {
  if (!value) return undefined;
  const trimmed = String(value).trim();
  return trimmed ? trimmed.slice(0, maxLen) : undefined;
}

function parseBotBundleFromMeta(
  meta: Record<string, unknown>,
  body: string,
  requiredMcps: string[],
  recommendedPermissions: PermissionOverrides | undefined,
  warnings: string[],
): ParsedConfigBundle {
  const name = optMetaText(meta.name, 40);
  if (!name) throw new Error("单机器人配置包缺少 name 字段");
  const avatar = optMetaText(meta.avatar, 128);
  const roleDescription = optMetaText(meta.roleDescription, 200);
  const model = optMetaText(meta.model, 200);
  return {
    kind: "bot",
    warnings,
    bot: {
      name,
      ...(avatar ? { avatar } : {}),
      ...(roleDescription ? { roleDescription } : {}),
      ...(model ? { model } : {}),
      instructions: parseBotPromptBody(body),
      requiredMcps,
      ...(recommendedPermissions ? { recommendedPermissions } : {}),
    },
  };
}

function parseTeamMemberEntry(entry: unknown, promptMap: Map<string, string>): TeamBundleMemberSpec | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const rec = entry as Record<string, unknown>;
  const name = optMetaText(rec.name, 40);
  if (!name) return null;
  const avatar = optMetaText(rec.avatar, 128);
  const roleDescription = optMetaText(rec.roleDescription, 200);
  const model = optMetaText(rec.model, 200);
  return {
    name,
    ...(avatar ? { avatar } : {}),
    role: rec.role === "coordinator" ? "coordinator" : "member",
    ...(roleDescription ? { roleDescription } : {}),
    ...(model ? { model } : {}),
    toolAccess: rec.toolAccess === "readonly" ? "readonly" : "approval",
    muted: Boolean(rec.muted),
    instructions: promptMap.get(name) ?? "",
  };
}

function parseTeamBundleFromMeta(
  meta: Record<string, unknown>,
  body: string,
  requiredMcps: string[],
  recommendedPermissions: PermissionOverrides | undefined,
  warnings: string[],
): ParsedConfigBundle {
  const title = optMetaText(meta.title, 80);
  if (!title) throw new Error("团队配置包缺少 title 字段");
  const promptMap = parseMemberPromptSections(body);
  const rawMembers = Array.isArray(meta.members) ? meta.members : [];
  const members = rawMembers
    .map((entry) => parseTeamMemberEntry(entry, promptMap))
    .filter((entry): entry is TeamBundleMemberSpec => entry !== null);
  if (members.length === 0) throw new Error("团队配置包至少包含 1 个有效成员（members）");
  const coordinatorName = optMetaText(meta.coordinatorName, 40);
  const announcement = optMetaText(meta.announcement, 500);
  return {
    kind: "team",
    warnings,
    team: {
      title,
      ...(coordinatorName ? { coordinatorName } : {}),
      routingMode: meta.routingMode === "coordinator" ? "coordinator" : "smart",
      ...(announcement ? { announcement } : {}),
      members,
      requiredMcps,
      ...(recommendedPermissions ? { recommendedPermissions } : {}),
    },
  };
}

export function parseConfigBundleMarkdown(rawMd: string): ParsedConfigBundle {
  if (typeof rawMd !== "string" || !rawMd.trim()) {
    throw new Error("配置包内容为空");
  }
  if (rawMd.length > MAX_BUNDLE_CHARS) {
    throw new Error("配置包体积超过 256 KB 上限");
  }
  const { frontmatter, body } = splitFrontmatterAndBody(rawMd);
  const meta = parseSimpleYaml(frontmatter);
  assertBundleIsSecretFree(meta, body);

  const kind = String(meta.kind ?? "").trim();
  const requiredMcps = sanitizeNamesList(Array.isArray(meta.requiredMcps) ? meta.requiredMcps.map(String) : []);
  const recommendedPermissions = extractPermissionOverrides(meta.recommendedPermissions);
  const warnings: string[] = [];

  if (kind === "aster-bot") {
    return parseBotBundleFromMeta(meta, body, requiredMcps, recommendedPermissions, warnings);
  }
  if (kind === "aster-team") {
    return parseTeamBundleFromMeta(meta, body, requiredMcps, recommendedPermissions, warnings);
  }
  throw new Error(`不支持的配置包类型：${kind || "未知"}（需为 aster-bot 或 aster-team）`);
}
