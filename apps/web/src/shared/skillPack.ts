import type { SkillItem } from "../../../../packages/protocol/src/index.ts";

export interface ParsedSkillCandidate {
  key: string;
  name: string;
  description?: string;
  instructions: string;
  version?: string;
  sourcePath: string;
  enabledHint?: boolean;
  truncated?: boolean;
}

export interface SkillPackParseResult {
  items: ParsedSkillCandidate[];
  warnings: string[];
}

export interface SkillPackFileInput {
  path: string;
  text?: string;
  bytes?: Uint8Array;
}

export const MAX_CUSTOM_SKILL_CHARS = 8000;
export const MAX_BOT_SKILLS = 60;

const SKIP_PATH_SEGMENTS = new Set([
  ".git",
  "node_modules",
  "__macosx",
  "dist",
  "build",
  ".venv",
  "venv",
]);

const AUX_DOC_BASENAMES = new Set(["readme.md", "changelog.md", "license.md", "contributing.md"]);

function normalizeSlashes(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\/+/, "");
}

function shouldSkipPath(normPath: string): boolean {
  const parts = normPath.split("/").filter(Boolean);
  if (parts.length === 0) return true;
  if (parts.some((seg) => SKIP_PATH_SEGMENTS.has(seg.toLowerCase()))) return true;
  const base = parts[parts.length - 1]!.toLowerCase();
  if (base.startsWith(".") || base.startsWith("._")) return true;
  return false;
}

function parseYamlFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const text = raw.replace(/^\uFEFF/, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return { meta: {}, body: text };

  const yamlBlock = match[1] ?? "";
  const body = text.slice(match[0].length);
  const meta: Record<string, string> = {};
  const lines = yamlBlock.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    let val = kv[2]!.trim();
    if (val === ">" || val === "|" || val === ">-" || val === "|-") {
      const collected: string[] = [];
      while (i + 1 < lines.length && /^[ \t]+\S/.test(lines[i + 1]!)) {
        i += 1;
        collected.push(lines[i]!.trim());
      }
      val = collected.join(" ").trim();
    } else if ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1).trim();
    }
    if (val) meta[key] = val;
  }
  return { meta, body };
}

function deriveNameFromPath(normPath: string): string {
  const parts = normPath.split("/").filter(Boolean);
  const file = parts[parts.length - 1] ?? "skill";
  const lower = file.toLowerCase();
  if ((lower === "skill.md" || lower === "readme.md" || lower === "index.md") && parts.length >= 2) {
    return parts[parts.length - 2]!;
  }
  return file.replace(/\.[^.]+$/, "");
}

function cleanSingleLine(raw: string, maxLen: number): string {
  return raw.replace(/[\r\n]+/g, " ").trim().slice(0, maxLen);
}

function extractFirstSummaryLine(body: string): string | undefined {
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("```") || line.startsWith(">") || line === "---") continue;
    const stripped = line.replace(/^[-*]\s+/, "").replace(/`([^`]+)`/g, "$1").trim();
    if (stripped) return cleanSingleLine(stripped, 220);
  }
  return undefined;
}

export function parseSkillMarkdown(rawText: string, sourcePath: string): ParsedSkillCandidate | null {
  const normPath = normalizeSlashes(sourcePath);
  const { meta, body } = parseYamlFrontmatter(rawText);
  const trimmedBody = body.trim();
  if (!trimmedBody) return null;

  const headingMatch = /^#\s+(.+)$/m.exec(trimmedBody);
  const fallbackName = deriveNameFromPath(normPath);
  const rawName = meta.name || (fallbackName.toLowerCase() === "skill" && headingMatch ? headingMatch[1]! : fallbackName);
  const name = cleanSingleLine(rawName, 80);
  if (!name) return null;

  const description = meta.description
    ? cleanSingleLine(meta.description, 220)
    : extractFirstSummaryLine(trimmedBody);

  const truncated = trimmedBody.length > MAX_CUSTOM_SKILL_CHARS;
  const instructions = truncated
    ? `${trimmedBody.slice(0, MAX_CUSTOM_SKILL_CHARS - 20).trimEnd()}\n\n[已截断至 8000 字]`
    : trimmedBody;

  return {
    key: `${normPath}::${name.toLowerCase()}`,
    name,
    ...(description ? { description } : {}),
    instructions,
    ...(meta.version ? { version: cleanSingleLine(meta.version, 64) } : {}),
    sourcePath: normPath,
    ...(truncated ? { truncated: true } : {}),
  };
}

export function parseSkillJsonPack(rawText: string, sourcePath: string): SkillPackParseResult {
  const warnings: string[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText.replace(/^\uFEFF/, ""));
  } catch {
    return { items: [], warnings: [`${sourcePath} 不是有效的 JSON 文件，已跳过`] };
  }
  const list = Array.isArray(parsed)
    ? parsed
    : (parsed && typeof parsed === "object" && Array.isArray((parsed as { skills?: unknown }).skills))
      ? (parsed as { skills: unknown[] }).skills
      : null;
  if (!list) {
    return { items: [], warnings: [] };
  }

  const items: ParsedSkillCandidate[] = [];
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const name = typeof rec.name === "string" ? cleanSingleLine(rec.name, 80) : "";
    const rawInst = typeof rec.instructions === "string"
      ? rec.instructions.trim()
      : typeof rec.body === "string"
        ? rec.body.trim()
        : "";
    if (!name || !rawInst) {
      warnings.push(`${sourcePath} 第 ${i + 1} 项缺少 name 或 instructions，已跳过`);
      continue;
    }
    const truncated = rawInst.length > MAX_CUSTOM_SKILL_CHARS;
    const instructions = truncated
      ? `${rawInst.slice(0, MAX_CUSTOM_SKILL_CHARS - 20).trimEnd()}\n\n[已截断至 8000 字]`
      : rawInst;
    const description = typeof rec.description === "string" && rec.description.trim()
      ? cleanSingleLine(rec.description, 220)
      : undefined;
    items.push({
      key: `${sourcePath}#${i}::${name.toLowerCase()}`,
      name,
      ...(description ? { description } : {}),
      instructions,
      ...(typeof rec.version === "string" && rec.version.trim() ? { version: cleanSingleLine(rec.version, 64) } : {}),
      sourcePath,
      ...(typeof rec.enabled === "boolean" ? { enabledHint: rec.enabled } : {}),
      ...(truncated ? { truncated: true } : {}),
    });
  }
  return { items, warnings };
}

export async function parseSkillPackFiles(entries: SkillPackFileInput[]): Promise<SkillPackParseResult> {
  const warnings: string[] = [];
  const expanded: Array<{ path: string; text: string }> = [];
  const decoder = new TextDecoder("utf-8", { fatal: false });

  for (const entry of entries) {
    const norm = normalizeSlashes(entry.path);
    if (shouldSkipPath(norm)) continue;
    const lower = norm.toLowerCase();
    if (lower.endsWith(".zip")) {
      if (!entry.bytes) {
        warnings.push(`${norm} 缺少二进制内容，无法解压`);
        continue;
      }
      try {
        const { default: JSZip } = await import("jszip");
        const zip = await JSZip.loadAsync(entry.bytes);
        const zipFiles = Object.values(zip.files).filter((f) => !f.dir);
        for (const zf of zipFiles) {
          const zNorm = normalizeSlashes(zf.name);
          if (shouldSkipPath(zNorm)) continue;
          const zLower = zNorm.toLowerCase();
          if (zLower.endsWith(".md") || zLower.endsWith(".markdown") || zLower.endsWith(".mdc") || zLower.endsWith(".json")) {
            const text = await zf.async("string");
            expanded.push({ path: zNorm, text });
          }
        }
      } catch (err) {
        warnings.push(`解压 ${norm} 失败：${err instanceof Error ? err.message : String(err)}`);
      }
      continue;
    }
    if (lower.endsWith(".md") || lower.endsWith(".markdown") || lower.endsWith(".mdc") || lower.endsWith(".json")) {
      const text = entry.text !== undefined ? entry.text : (entry.bytes ? decoder.decode(entry.bytes) : "");
      expanded.push({ path: norm, text });
    }
  }

  // 如果某目录含 SKILL.md，则同目录的 README/CHANGELOG/LICENSE 辅助说明不再重复当成技能。
  const dirsWithSkillMd = new Set<string>();
  let hasAnySkillMd = false;
  for (const file of expanded) {
    const parts = file.path.split("/");
    const base = (parts[parts.length - 1] ?? "").toLowerCase();
    if (base === "skill.md") {
      hasAnySkillMd = true;
      dirsWithSkillMd.add(parts.slice(0, -1).join("/").toLowerCase());
    }
  }

  const items: ParsedSkillCandidate[] = [];
  const seenNames = new Set<string>();

  for (const file of expanded) {
    const lower = file.path.toLowerCase();
    if (lower.endsWith(".json")) {
      const jsonRes = parseSkillJsonPack(file.text, file.path);
      warnings.push(...jsonRes.warnings);
      for (const item of jsonRes.items) {
        const nameKey = item.name.toLowerCase();
        if (seenNames.has(nameKey)) {
          warnings.push(`跳过重复技能「${item.name}」（${file.path}）`);
          continue;
        }
        seenNames.add(nameKey);
        items.push(item);
      }
      continue;
    }

    const parts = file.path.split("/");
    const base = (parts[parts.length - 1] ?? "").toLowerCase();
    const dirKey = parts.slice(0, -1).join("/").toLowerCase();
    if (AUX_DOC_BASENAMES.has(base) && (dirsWithSkillMd.has(dirKey) || hasAnySkillMd)) {
      continue;
    }

    const parsed = parseSkillMarkdown(file.text, file.path);
    if (!parsed) {
      warnings.push(`${file.path} 内容为空，已跳过`);
      continue;
    }
    const nameKey = parsed.name.toLowerCase();
    if (seenNames.has(nameKey)) {
      warnings.push(`跳过重复技能「${parsed.name}」（${file.path}）`);
      continue;
    }
    seenNames.add(nameKey);
    items.push(parsed);
  }

  return { items, warnings };
}

export function mergeImportedSkills(
  existing: readonly SkillItem[],
  candidates: readonly ParsedSkillCandidate[],
  options: {
    defaultEnabled: boolean;
    overwriteExisting: boolean;
    maxTotal?: number;
  },
): {
  nextItems: SkillItem[];
  addedCount: number;
  updatedCount: number;
  skippedCount: number;
  truncatedByLimit: number;
} {
  const maxTotal = options.maxTotal ?? MAX_BOT_SKILLS;
  const nextItems = existing.map((item) => ({ ...item }));
  let addedCount = 0;
  let updatedCount = 0;
  let skippedCount = 0;
  let truncatedByLimit = 0;

  for (const cand of candidates) {
    const lower = cand.name.trim().toLowerCase();
    const idx = nextItems.findIndex((item) => item.name.trim().toLowerCase() === lower);
    if (idx >= 0) {
      const target = nextItems[idx]!;
      if (target.source === "builtin" || !options.overwriteExisting) {
        skippedCount += 1;
        continue;
      }
      nextItems[idx] = {
        ...target,
        name: cand.name,
        ...(cand.description ? { description: cand.description } : {}),
        instructions: cand.instructions,
        ...(cand.version ? { version: cand.version } : {}),
      };
      updatedCount += 1;
      continue;
    }

    if (nextItems.length >= maxTotal) {
      truncatedByLimit += 1;
      continue;
    }

    const idBase = cand.name
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "pack";
    const uniqueSuffix = `${Date.now().toString(36)}-${addedCount}`;
    nextItems.push({
      id: `custom:${idBase}-${uniqueSuffix}`.slice(0, 120),
      name: cand.name,
      ...(cand.description ? { description: cand.description } : {}),
      instructions: cand.instructions,
      ...(cand.version ? { version: cand.version } : {}),
      source: "custom",
      enabled: options.defaultEnabled ? (cand.enabledHint ?? true) : false,
    });
    addedCount += 1;
  }

  return { nextItems, addedCount, updatedCount, skippedCount, truncatedByLimit };
}

export function exportSkillsAsJson(items: readonly SkillItem[]): string {
  const exportable = items
    .filter((item) => item.source !== "builtin")
    .map((item) => ({
      name: item.name,
      ...(item.description ? { description: item.description } : {}),
      instructions: item.instructions,
      ...(item.version ? { version: item.version } : {}),
      enabled: item.enabled,
    }));
  return JSON.stringify({ version: 1, skills: exportable }, null, 2);
}
