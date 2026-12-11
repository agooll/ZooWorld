import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ExternalSessionSummary } from "../../../packages/protocol/src/index.ts";

const MAX_SCAN_FILE_BYTES = 512 * 1024;
const MAX_SESSIONS = 40;
const MAX_IMPORT_MESSAGES = 80;

type SessionSource = ExternalSessionSummary["source"];

function cursorWorkspaceStorageRoot(): string {
  const home = homedir();
  if (process.platform === "win32") {
    return join(process.env.APPDATA || join(home, "AppData", "Roaming"), "Cursor", "User", "workspaceStorage");
  }
  if (process.platform === "darwin") {
    return join(home, "Library", "Application Support", "Cursor", "User", "workspaceStorage");
  }
  return join(home, ".config", "Cursor", "User", "workspaceStorage");
}

function trustedRoots(): Array<{ source: SessionSource; root: string }> {
  const home = homedir();
  return [
    { source: "antigravity", root: join(home, ".gemini", "antigravity", "brain") },
    { source: "claude", root: join(home, ".claude", "projects") },
    { source: "codex", root: join(home, ".codex", "sessions") },
    { source: "opencode", root: join(home, ".local", "share", "opencode", "storage", "session") },
    { source: "cursor", root: cursorWorkspaceStorageRoot() },
  ];
}

function isContainedInRoot(root: string, target: string): boolean {
  try {
    if (!existsSync(root) || !existsSync(target)) return false;
    const realRoot = realpathSync.native(resolve(root));
    const realTarget = realpathSync.native(resolve(target));
    const rel = relative(realRoot, realTarget);
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  } catch {
    return false;
  }
}

function collectFiles(dir: string, matcher: (name: string) => boolean, maxDepth: number, out: string[] = []): string[] {
  if (maxDepth < 0 || !existsSync(dir)) return out;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        collectFiles(full, matcher, maxDepth - 1, out);
      } else if (entry.isFile() && matcher(entry.name)) {
        out.push(full);
      }
      if (out.length >= 120) break;
    }
  } catch {
    /* 忽略不可读目录 */
  }
  return out;
}

function extractTextContent(raw: unknown): string {
  if (typeof raw === "string") return raw.trim();
  if (Array.isArray(raw)) {
    return raw
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") {
          const rec = item as Record<string, unknown>;
          if (typeof rec.text === "string") return rec.text;
          if (typeof rec.content === "string") return rec.content;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  if (raw && typeof raw === "object" && typeof (raw as { text?: unknown }).text === "string") {
    return String((raw as { text: string }).text).trim();
  }
  return "";
}

function parseJsonlTranscript(filePath: string): {
  title?: string;
  cwd?: string;
  messages: Array<{ role: "user" | "assistant"; text: string; createdAt?: number }>;
} {
  const messages: Array<{ role: "user" | "assistant"; text: string; createdAt?: number }> = [];
  let cwd: string | undefined;
  let title: string | undefined;
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_SCAN_FILE_BYTES) return { messages };
    const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;
      let rec: Record<string, unknown>;
      try {
        rec = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (!cwd && typeof rec.cwd === "string" && rec.cwd.trim()) cwd = rec.cwd.trim();
      const rawRole = typeof rec.role === "string"
        ? rec.role
        : typeof rec.type === "string"
          ? rec.type
          : typeof (rec.message as { role?: unknown } | undefined)?.role === "string"
            ? String((rec.message as { role: string }).role)
            : "";
      const role = rawRole === "user" || rawRole === "human"
        ? "user"
        : rawRole === "assistant" || rawRole === "model"
          ? "assistant"
          : undefined;
      if (!role) continue;
      const text = extractTextContent(
        rec.text ?? rec.content ?? (rec.message as { content?: unknown } | undefined)?.content,
      );
      if (!text || text.startsWith("<CONTEXT_SUMMARY>")) continue;
      const ts = typeof rec.timestamp === "number"
        ? rec.timestamp
        : typeof rec.createdAt === "number"
          ? rec.createdAt
          : undefined;
      messages.push({ role, text: text.slice(0, 6000), ...(ts ? { createdAt: ts } : {}) });
      if (!title && role === "user") title = text.replace(/\s+/g, " ").slice(0, 48);
      if (messages.length >= MAX_IMPORT_MESSAGES) break;
    }
  } catch {
    return { messages: [] };
  }
  return { title, cwd, messages };
}

function readCursorWorkspaceCwd(vscdbPath: string): string | undefined {
  try {
    const wsFile = join(dirname(vscdbPath), "workspace.json");
    if (!existsSync(wsFile)) return undefined;
    const raw = JSON.parse(readFileSync(wsFile, "utf8")) as { folder?: unknown };
    if (typeof raw.folder !== "string") return undefined;
    if (raw.folder.startsWith("file://")) {
      let fsPath = decodeURIComponent(raw.folder.replace(/^file:\/\//i, ""));
      if (process.platform === "win32" && /^\/[a-zA-Z]:/.test(fsPath)) fsPath = fsPath.slice(1);
      return fsPath;
    }
    return raw.folder;
  } catch {
    return undefined;
  }
}

interface ParsedCursorTab {
  key: string;
  title?: string;
  cwd?: string;
  messages: Array<{ role: "user" | "assistant"; text: string; createdAt?: number }>;
}

function parseCursorStateDb(vscdbPath: string): ParsedCursorTab[] {
  const tabs: ParsedCursorTab[] = [];
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(vscdbPath, { readOnly: true });
    const rows = db.prepare(
      "SELECT key, value FROM ItemTable WHERE key IN ('workbench.panel.aichat.view.aichat.chatdata', 'composer.composerData')",
    ).all() as Array<{ key?: unknown; value?: unknown }>;
    const cwd = readCursorWorkspaceCwd(vscdbPath);
    for (const row of rows) {
      if (typeof row.value !== "string" || !row.value.trim()) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(row.value) as Record<string, unknown>;
      } catch {
        continue;
      }
      const collections = Array.isArray(parsed.tabs)
        ? parsed.tabs
        : Array.isArray(parsed.allComposers)
          ? parsed.allComposers
          : [];
      for (let i = 0; i < collections.length; i += 1) {
        const entry = collections[i] as Record<string, unknown> | null;
        if (!entry || typeof entry !== "object") continue;
        const rawList = Array.isArray(entry.bubbles)
          ? entry.bubbles
          : Array.isArray(entry.conversation)
            ? entry.conversation
            : [];
        const messages: Array<{ role: "user" | "assistant"; text: string; createdAt?: number }> = [];
        for (const msgRaw of rawList) {
          if (!msgRaw || typeof msgRaw !== "object") continue;
          const m = msgRaw as Record<string, unknown>;
          const typeVal = m.type ?? m.role;
          const role = typeVal === "user" || typeVal === "human" || typeVal === 1
            ? "user"
            : typeVal === "ai" || typeVal === "assistant" || typeVal === 2
              ? "assistant"
              : undefined;
          if (!role) continue;
          const text = extractTextContent(m.text ?? m.rawText ?? m.content);
          if (!text) continue;
          const ts = typeof m.createdAt === "number" ? m.createdAt : typeof m.timestamp === "number" ? m.timestamp : undefined;
          messages.push({ role, text: text.slice(0, 6000), ...(ts ? { createdAt: ts } : {}) });
          if (messages.length >= MAX_IMPORT_MESSAGES) break;
        }
        if (messages.length === 0) continue;
        const tabKey = typeof entry.tabId === "string"
          ? entry.tabId
          : typeof entry.composerId === "string"
            ? entry.composerId
            : `tab-${tabs.length}`;
        const rawTitle = typeof entry.chatTitle === "string"
          ? entry.chatTitle.trim()
          : typeof entry.name === "string"
            ? entry.name.trim()
            : "";
        tabs.push({
          key: tabKey,
          title: rawTitle || messages.find((m) => m.role === "user")?.text.replace(/\s+/g, " ").slice(0, 48),
          cwd,
          messages,
        });
      }
    }
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
  return tabs;
}

export function listExternalSessions(): ExternalSessionSummary[] {
  const found: ExternalSessionSummary[] = [];
  for (const { source, root } of trustedRoots()) {
    if (source === "cursor") {
      const dbFiles = collectFiles(root, (name) => name === "state.vscdb", 2);
      for (const dbPath of dbFiles) {
        try {
          const stat = statSync(dbPath);
          const tabs = parseCursorStateDb(dbPath);
          for (const tab of tabs) {
            const firstUser = tab.messages.find((m) => m.role === "user")?.text ?? tab.messages[0]!.text;
            const compound = `${dbPath}#${tab.key}`;
            found.push({
              id: `cursor:${Buffer.from(compound).toString("base64url").slice(0, 24)}`,
              source: "cursor",
              title: tab.title || basename(dirname(dbPath)),
              ...(tab.cwd ? { cwd: tab.cwd } : {}),
              updatedAt: Math.trunc(stat.mtimeMs),
              messageCount: tab.messages.length,
              preview: firstUser.replace(/\s+/g, " ").slice(0, 120),
              filePath: compound,
            });
          }
        } catch {
          /* 跳过不可解析 Cursor 库 */
        }
      }
      continue;
    }
    const files = source === "antigravity"
      ? collectFiles(root, (name) => name === "transcript.jsonl", 3)
      : source === "claude"
        ? collectFiles(root, (name) => name.endsWith(".jsonl"), 2)
        : source === "codex"
          ? collectFiles(root, (name) => name.endsWith(".jsonl"), 4)
          : collectFiles(root, (name) => name.endsWith(".json"), 2);
    for (const filePath of files) {
      try {
        const stat = statSync(filePath);
        const parsed = parseJsonlTranscript(filePath);
        if (parsed.messages.length === 0) continue;
        const firstUser = parsed.messages.find((m) => m.role === "user")?.text ?? parsed.messages[0]!.text;
        found.push({
          id: `${source}:${Buffer.from(filePath).toString("base64url").slice(0, 24)}`,
          source,
          title: parsed.title || basename(filePath),
          ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
          updatedAt: Math.trunc(stat.mtimeMs),
          messageCount: parsed.messages.length,
          preview: firstUser.replace(/\s+/g, " ").slice(0, 120),
          filePath,
        });
      } catch {
        /* 跳过不可解析会话 */
      }
    }
  }
  return found.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_SESSIONS);
}

export function readExternalSession(
  source: string,
  filePath: string,
): {
  ok: boolean;
  title?: string;
  source?: string;
  cwd?: string;
  messages?: Array<{ role: "user" | "assistant"; text: string; createdAt?: number }>;
  error?: string;
} {
  const rootEntry = trustedRoots().find((r) => r.source === source);
  const hashIdx = source === "cursor" ? filePath.indexOf("#") : -1;
  const basePath = hashIdx >= 0 ? filePath.slice(0, hashIdx) : filePath;
  const targetTabKey = hashIdx >= 0 ? filePath.slice(hashIdx + 1) : undefined;
  if (!rootEntry || !isContainedInRoot(rootEntry.root, basePath)) {
    return { ok: false, error: "会话文件路径不在受信任的本机历史记录目录内" };
  }
  if (source === "cursor") {
    const tabs = parseCursorStateDb(basePath);
    const chosen = (targetTabKey ? tabs.find((t) => t.key === targetTabKey) : undefined) ?? tabs[0];
    if (!chosen || chosen.messages.length === 0) {
      return { ok: false, error: "该 Cursor 会话中没有可导入的对话消息" };
    }
    return {
      ok: true,
      title: chosen.title || "Cursor 对话",
      source: "cursor",
      ...(chosen.cwd ? { cwd: chosen.cwd } : {}),
      messages: chosen.messages,
    };
  }
  const parsed = parseJsonlTranscript(basePath);
  if (parsed.messages.length === 0) {
    return { ok: false, error: "该会话记录中没有可导入的对话消息" };
  }
  return {
    ok: true,
    title: parsed.title || basename(basePath),
    source,
    ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
    messages: parsed.messages,
  };
}
