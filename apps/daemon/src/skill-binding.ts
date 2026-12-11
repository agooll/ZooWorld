import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { sha256HexSync, type SkillReadStatus } from "../../../packages/protocol/src/index.ts";

const MAX_SKILL_BODY_BYTES = 128 * 1024;
const SKIP_DIR_NAMES = new Set(["node_modules", ".git", "dist", "coverage"]);
const INLINE_BODY_LIMIT = 2400;

export interface LoadedSkillDocument {
  name: string;
  description?: string;
  version?: string;
  contentSha256?: string;
  body?: string;
  resourceDir: string;
  relativeRefs: string[];
  charCount: number;
  readStatus: SkillReadStatus;
  readError?: string;
}

function unquoteScalar(raw: string): string {
  const t = raw.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1).trim();
  }
  return t;
}

function stripFrontmatter(raw: string): { meta: { name?: string; description?: string; version?: string }; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n)?/);
  if (!match) {
    const heading = raw.match(/^#\s+(.+)$/m)?.[1]?.trim();
    return { meta: { ...(heading ? { name: heading.slice(0, 80) } : {}) }, body: raw.trim() };
  }
  const block = match[1] ?? "";
  const nameRaw = block.match(/^name:\s*(.+)$/m)?.[1];
  const descRaw = block.match(/^description:\s*(.+)$/m)?.[1];
  const verRaw = block.match(/^version:\s*(.+)$/m)?.[1];
  const body = raw.slice(match[0].length).trim();
  return {
    meta: {
      ...(nameRaw ? { name: unquoteScalar(nameRaw).slice(0, 80) } : {}),
      ...(descRaw ? { description: unquoteScalar(descRaw).slice(0, 240) } : {}),
      ...(verRaw ? { version: unquoteScalar(verRaw).slice(0, 64) } : {}),
    },
    body,
  };
}

function collectSafeRelativeRefs(body: string, skillPath: string, resourceDir: string): string[] {
  const refs = new Set<string>();
  const linkRe = /(?:\]\(|`)([A-Za-z0-9._\-\/]+\.[A-Za-z0-9]{1,8})(?:\)|`)/g;
  for (const m of body.matchAll(linkRe)) {
    const candidate = m[1]!.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!candidate || candidate.startsWith("/") || candidate.includes("..")) continue;
    const abs = resolve(resourceDir, candidate);
    if (abs !== skillPath && abs.startsWith(resourceDir) && existsSync(abs)) {
      refs.add(candidate);
    }
    if (refs.size >= 20) break;
  }

  const scanSubdir = (dir: string, relPrefix: string, depth: number) => {
    if (depth > 2 || refs.size >= 24) return;
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (SKIP_DIR_NAMES.has(entry.name) || entry.name.startsWith(".")) continue;
        const full = join(dir, entry.name);
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          scanSubdir(full, rel, depth + 1);
        } else if (entry.isFile() && full !== skillPath && extname(entry.name).length > 0) {
          refs.add(rel);
        }
        if (refs.size >= 24) break;
      }
    } catch {
      // ignore unreadable resource subdirectory
    }
  };
  if (existsSync(resourceDir)) scanSubdir(resourceDir, "", 0);
  return [...refs].slice(0, 24);
}

/** 读取并校验外部 SKILL.md 正文、版本、SHA256 与同目录相对资源引用。 */
export function readSkillDocumentDetails(filePath: string, fallbackName: string): LoadedSkillDocument {
  const absPath = resolve(filePath);
  const resourceDir = dirname(absPath);
  if (!existsSync(absPath)) {
    return {
      name: fallbackName,
      resourceDir,
      relativeRefs: [],
      charCount: 0,
      readStatus: "missing",
      readError: `外部技能文件不存在：${absPath}`,
    };
  }
  try {
    const st = statSync(absPath);
    if (!st.isFile() || st.size > MAX_SKILL_BODY_BYTES) {
      return {
        name: fallbackName,
        resourceDir,
        relativeRefs: [],
        charCount: 0,
        readStatus: "unreadable",
        readError: !st.isFile() ? "技能路径不是有效文件" : `技能文件超过 ${MAX_SKILL_BODY_BYTES} 字节限制`,
      };
    }
    const raw = readFileSync(absPath, "utf8");
    const parsed = stripFrontmatter(raw);
    const contentSha256 = sha256HexSync(raw);
    const body = parsed.body.slice(0, 60_000);
    const relativeRefs = collectSafeRelativeRefs(body, absPath, resourceDir);
    return {
      name: parsed.meta.name || fallbackName,
      ...(parsed.meta.description ? { description: parsed.meta.description } : {}),
      ...(parsed.meta.version ? { version: parsed.meta.version } : {}),
      contentSha256,
      body,
      resourceDir,
      relativeRefs,
      charCount: body.length,
      readStatus: "ready",
    };
  } catch (error) {
    return {
      name: fallbackName,
      resourceDir,
      relativeRefs: [],
      charCount: 0,
      readStatus: "unreadable",
      readError: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface BoundSkillInput {
  id: string;
  name: string;
  sourceTool?: string;
  sourcePath?: string;
  version?: string;
  contentSha256?: string;
  resourceDir?: string;
  relativeRefs?: string[];
  loadMode?: "inline" | "on_demand";
}

export interface LiveSkillResolutionResult {
  extraPromptBlock: string;
  refDirsToAdd: string[];
  statuses: Array<{
    id: string;
    name: string;
    sourcePath?: string;
    version?: string;
    contentSha256?: string;
    status: "loaded" | "on_demand" | "missing" | "unreadable";
    error?: string;
  }>;
}

/**
 * Daemon 执行前实时核对已绑定的外部技能文件：
 * - 若本地文件已删除/不可读，明确发出缺失告警，不得冒充已加载；
 * - 若本地正文与已绑定哈希一致或有更新，注入实时校验过的正文/按需目录并将资源目录放入只读 refDirs。
 */
export function resolveLiveBoundSkillSections(boundSkills: BoundSkillInput[] | undefined): LiveSkillResolutionResult {
  if (!Array.isArray(boundSkills) || boundSkills.length === 0) {
    return { extraPromptBlock: "", refDirsToAdd: [], statuses: [] };
  }
  const sections: string[] = [];
  const refDirsToAdd: string[] = [];
  const statuses: LiveSkillResolutionResult["statuses"] = [];

  for (const skill of boundSkills) {
    if (!skill.sourcePath) continue;
    const loaded = readSkillDocumentDetails(skill.sourcePath, skill.name);
    if (loaded.readStatus !== "ready") {
      statuses.push({
        id: skill.id,
        name: skill.name,
        sourcePath: skill.sourcePath,
        status: loaded.readStatus,
        error: loaded.readError,
      });
      sections.push(`[外部技能不可用 (${loaded.readStatus})] ${skill.name}\n路径：${skill.sourcePath}\n原因：${loaded.readError ?? "文件不可读"}`);
      continue;
    }

    if (!refDirsToAdd.includes(loaded.resourceDir)) {
      refDirsToAdd.push(loaded.resourceDir);
    }
    const isLong = (loaded.body?.length ?? 0) > INLINE_BODY_LIMIT || skill.loadMode === "on_demand";
    const hashChanged = Boolean(skill.contentSha256 && loaded.contentSha256 !== skill.contentSha256);
    statuses.push({
      id: skill.id,
      name: loaded.name,
      sourcePath: skill.sourcePath,
      ...(loaded.version ? { version: loaded.version } : {}),
      contentSha256: loaded.contentSha256,
      status: isLong ? "on_demand" : "loaded",
    });

    const refsLine = loaded.relativeRefs.length > 0
      ? `\n[相对参考文件] ${loaded.relativeRefs.join("、")}`
      : "";
    if (!isLong && hashChanged && loaded.body) {
      sections.push(
        `[实时刷新外部技能 · ${loaded.name}${loaded.version ? ` v${loaded.version}` : ""} sha256:${loaded.contentSha256?.slice(0, 12)}]\n资源目录：${loaded.resourceDir}${refsLine}\n${loaded.body}`,
      );
    } else if (isLong) {
      sections.push(
        `[按需加载外部技能 · ${loaded.name}${loaded.version ? ` v${loaded.version}` : ""} sha256:${loaded.contentSha256?.slice(0, 12)}]\n正文共 ${loaded.charCount} 字，可通过只读工具读取完整正文：${skill.sourcePath}（资源目录：${loaded.resourceDir}）${refsLine}`,
      );
    } else if (loaded.relativeRefs.length > 0) {
      sections.push(
        `[外部技能校验就绪 · ${loaded.name}${loaded.version ? ` v${loaded.version}` : ""} sha256:${loaded.contentSha256?.slice(0, 12)}]\n资源目录：${loaded.resourceDir}${refsLine}`,
      );
    }
  }

  return {
    extraPromptBlock: sections.join("\n\n"),
    refDirsToAdd,
    statuses,
  };
}
