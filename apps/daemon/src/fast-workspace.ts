/**
 * Zoo World 内置高速批量探索与校验能力（借鉴 agy-fast）：
 * 1. 提供受工作区沙箱约束的本地 MCP Server（aster_fast），支持 batch_search / quick_outline / read_slices / run_checks；
 * 2. 在非 plan/ask 轮次开头注入 <50ms 的轻量工作区目录与 Git 快照，减少开局探索轮次。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const ASTER_FAST_MCP_SERVER_NAME = "aster_fast";
export const ASTER_FAST_READONLY_TOOLS = new Set(["batch_search", "quick_outline", "read_slices"]);
export const ASTER_FAST_ALL_TOOLS = new Set(["batch_search", "quick_outline", "read_slices", "run_checks"]);

const SERVER_DIR = fileURLToPath(new URL("./c-tools/", import.meta.url));
export const FAST_MCP_SERVER_PATH = join(SERVER_DIR, "fast-mcp-server.mjs");

const SNAPSHOT_SKIP_DIRS = new Set([
  ".git", "node_modules", "dist", "dist-desktop", "build", "coverage",
  "release", "target", ".next", ".nuxt", ".venv", "venv", "__pycache__", ".wrangler",
]);

export interface AsterFastMcpSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export function buildAsterFastMcpSpec(workspace: string, readonly: boolean): AsterFastMcpSpec | undefined {
  if (!workspace || !existsSync(FAST_MCP_SERVER_PATH)) return undefined;
  return {
    command: process.execPath,
    args: [FAST_MCP_SERVER_PATH],
    env: {
      ASTER_FAST_WORKSPACE: workspace,
      ...(readonly ? { ASTER_FAST_READONLY: "1" } : {}),
    },
  };
}

export function buildAsterFastOpenCodeEntry(workspace: string, readonly: boolean): Record<string, unknown> | undefined {
  const spec = buildAsterFastMcpSpec(workspace, readonly);
  if (!spec) return undefined;
  return {
    type: "local",
    command: [spec.command, ...spec.args],
    environment: spec.env,
    codemode: false,
  };
}

function readGitSnapshot(workspace: string): string {
  try {
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: workspace,
      encoding: "utf8",
      timeout: 1200,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const statusRaw = execFileSync("git", ["status", "--short"], {
      cwd: workspace,
      encoding: "utf8",
      timeout: 1200,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const dirtyLines = statusRaw ? statusRaw.split(/\r?\n/) : [];
    const dirtyNote = dirtyLines.length === 0
      ? "clean"
      : `${dirtyLines.length} changed (${dirtyLines.slice(0, 6).map((l) => l.trim()).join(", ")}${dirtyLines.length > 6 ? ", ..." : ""})`;
    return branch ? `Git: ${branch} · ${dirtyNote}` : "";
  } catch {
    return "";
  }
}

/** 生成 <50ms 轻量工作区 2 层布局快照与高速工具路由提示。 */
export function buildWorkspaceSnapshotBlock(workspace: string, readonly: boolean): string {
  if (!workspace || !existsSync(workspace)) return "";
  let entries;
  try {
    entries = readdirSync(workspace, { withFileTypes: true });
  } catch {
    return "";
  }
  const visible = entries
    .filter((entry) => !SNAPSHOT_SKIP_DIRS.has(entry.name) && !entry.name.startsWith(".env"))
    .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));

  const layoutLines: string[] = [];
  const cap = 28;
  for (const entry of visible.slice(0, cap)) {
    if (entry.isDirectory()) {
      let childSummary = "";
      try {
        const children = readdirSync(join(workspace, entry.name), { withFileTypes: true })
          .filter((c) => !SNAPSHOT_SKIP_DIRS.has(c.name) && !c.name.startsWith(".env"))
          .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
        if (children.length > 0) {
          const head = children.slice(0, 6).map((c) => (c.isDirectory() ? `${c.name}/` : c.name));
          const extra = children.length > 6 ? `, +${children.length - 6}` : "";
          childSummary = ` (${head.join(", ")}${extra})`;
        }
      } catch {
        // ignore unreadable subdir
      }
      layoutLines.push(`  ${entry.name}/${childSummary}`);
    } else {
      layoutLines.push(`  ${entry.name}`);
    }
  }
  if (visible.length > cap) layoutLines.push(`  ... (+${visible.length - cap} more)`);

  const gitLine = readGitSnapshot(workspace);
  const toolsHint = readonly
    ? "已内置高速只读工具 aster_fast（batch_search 并行检索/只读git、quick_outline 多文件符号大纲、read_slices 精准行段读取），需要多点探索时优先合并为单次调用。"
    : "已内置高速批量工具 aster_fast（batch_search 并行检索/只读git、quick_outline 多文件符号大纲、read_slices 精准行段读取、run_checks 并发校验与精简输出），多点检索或多项检查优先合并为单次调用以减少轮次。";

  return [
    `[工作区快速快照] ${workspace}`,
    ...(gitLine ? [gitLine] : []),
    ...(layoutLines.length > 0 ? ["Layout (2 levels):", ...layoutLines] : ["Layout: (empty)"]),
    toolsHint,
  ].join("\n");
}
