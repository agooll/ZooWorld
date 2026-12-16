/**
 * Zoo World 内置高速批量代码检索、大纲、切片读取与并发校验 MCP Server（零第三方依赖）。
 *
 * 安全边界：
 * - 严格锁定在 ASTER_FAST_WORKSPACE 目录内，禁止 .. 与软链接逃逸，拒绝读取 .env* 敏感文件。
 * - 当 ASTER_FAST_READONLY=1 时，隐藏并拒绝 run_checks，仅暴露纯只读工具。
 * - git 查询严格白名单（仅 status / diff / log / show / branch / rev-parse）。
 * - 单次返回字节严格封顶（<= 8500 chars），避免大日志冲爆机器人上下文。
 */
import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const WORKSPACE_ROOT = resolve(process.env.ASTER_FAST_WORKSPACE || process.cwd());
const WORKSPACE_REAL = safeRealpath(WORKSPACE_ROOT) || WORKSPACE_ROOT;
const READONLY_ONLY = process.env.ASTER_FAST_READONLY === "1";

const SKIP_DIRS = new Set([
  ".git", "node_modules", "dist", "dist-desktop", "build", "coverage",
  "release", "target", ".next", ".nuxt", ".venv", "venv", "__pycache__", ".wrangler",
]);
const ALLOWED_GIT_SUBCMDS = new Set(["status", "diff", "log", "show", "branch", "rev-parse"]);
const DEFAULT_MAX_CHARS = 8200;
const HARD_MAX_CHARS = 8500;

function safeRealpath(target) {
  try {
    return realpathSync.native(target);
  } catch {
    return null;
  }
}

function isSensitiveFilename(filePath) {
  const name = basename(filePath).toLowerCase();
  return name === ".env" || name.startsWith(".env.") || name.endsWith(".pem") || name.endsWith(".key");
}

function resolveInsideWorkspace(rawPath, baseDir = WORKSPACE_REAL) {
  const base = baseDir || WORKSPACE_REAL;
  const candidate = rawPath && String(rawPath).trim()
    ? (isAbsolute(String(rawPath).trim()) ? resolve(String(rawPath).trim()) : resolve(base, String(rawPath).trim()))
    : base;
  const relLogical = relative(WORKSPACE_REAL, candidate);
  if (relLogical.startsWith("..") || isAbsolute(relLogical)) {
    return { ok: false, error: `路径超出工作区边界：${rawPath}` };
  }
  const real = safeRealpath(candidate);
  if (real) {
    const relReal = relative(WORKSPACE_REAL, real);
    if (relReal.startsWith("..") || isAbsolute(relReal)) {
      return { ok: false, error: `真实路径（软链接）超出工作区边界：${rawPath}` };
    }
    return { ok: true, path: real };
  }
  return { ok: true, path: candidate };
}

function clipText(text, maxChars) {
  const limit = Math.max(500, Math.min(HARD_MAX_CHARS, Number(maxChars) || DEFAULT_MAX_CHARS));
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 48)}\n... [truncated; ${text.length} chars total]`;
}

function globToRegExp(pattern) {
  const normalized = String(pattern || "*").replace(/\\/g, "/");
  let out = "^";
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (ch === "{") {
      const end = normalized.indexOf("}", i);
      if (end > i) {
        const parts = normalized.slice(i + 1, end).split(",").map((s) => s.replace(/[.+^$|()[\]\\]/g, "\\$&"));
        out += `(?:${parts.join("|")})`;
        i = end;
      } else {
        out += "\\{";
      }
    } else if (".+^$|()[]\\".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += "$";
  return new RegExp(out, "i");
}

function walkFiles(rootDir, maxFiles = 4000) {
  const files = [];
  const stack = [rootDir];
  while (stack.length > 0 && files.length < maxFiles) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (files.length >= maxFiles) break;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(join(dir, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      const full = join(dir, entry.name);
      if (isSensitiveFilename(full)) continue;
      files.push(full);
    }
  }
  return files;
}

function isLikelyTextFile(filePath) {
  const ext = extname(filePath).toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".pdf", ".zip", ".gz", ".exe", ".dll", ".woff", ".woff2", ".ttf", ".mp3", ".mp4", ".sqlite", ".db"].includes(ext)) {
    return false;
  }
  try {
    const st = statSync(filePath);
    return st.size <= 1024 * 1024;
  } catch {
    return false;
  }
}

async function runSingleQuery(query, baseCwd) {
  const type = String(query?.type || "text");
  const pattern = String(query?.pattern || "");
  if (!pattern) return "(empty pattern)";
  const targetDir = resolveInsideWorkspace(query?.path, baseCwd);
  if (!targetDir.ok) return `ERROR: ${targetDir.error}`;
  const scopeRoot = targetDir.path;
  const maxResults = Math.max(1, Math.min(100, Number(query?.maxResults) || 40));
  const outputMode = query?.outputMode || "content";

  if (type === "git") {
    const tokens = pattern.trim().split(/\s+/).filter(Boolean);
    const sub = tokens[0];
    if (!sub || !ALLOWED_GIT_SUBCMDS.has(sub)) {
      return `ERROR: 仅允许只读 git 子命令（${[...ALLOWED_GIT_SUBCMDS].join(", ")}）`;
    }
    if (tokens.some((tok) => /[;&|`$<>]/.test(tok))) {
      return "ERROR: git 参数包含不允许的 shell 特殊字符";
    }
    try {
      const { stdout, stderr } = await execFileAsync("git", tokens, {
        cwd: scopeRoot,
        timeout: 8000,
        maxBuffer: 512 * 1024,
        windowsHide: true,
      });
      return (stdout || stderr || "(empty)").trim();
    } catch (err) {
      return `ERROR: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  if (type === "glob") {
    const rx = globToRegExp(pattern);
    const all = existsSync(scopeRoot) && statSync(scopeRoot).isFile() ? [scopeRoot] : walkFiles(scopeRoot);
    let matched = all
      .map((f) => ({ full: f, rel: relative(WORKSPACE_REAL, f).replace(/\\/g, "/"), localRel: relative(scopeRoot, f).replace(/\\/g, "/") }))
      .filter((item) => rx.test(item.localRel) || rx.test(item.rel) || rx.test(basename(item.full)));
    if (query?.sortBy === "mtime") {
      matched.sort((a, b) => (statSync(b.full).mtimeMs || 0) - (statSync(a.full).mtimeMs || 0));
    } else {
      matched.sort((a, b) => a.rel.localeCompare(b.rel));
    }
    const sliced = matched.slice(0, maxResults);
    if (sliced.length === 0) return "(no matches)";
    return sliced.map((item) => item.rel).join("\n") + (matched.length > maxResults ? `\n... (+${matched.length - maxResults} more)` : "");
  }

  // text or regex search
  const caseSensitive = query?.caseSensitive !== false;
  let matcher;
  try {
    matcher = type === "regex"
      ? new RegExp(pattern, caseSensitive ? "" : "i")
      : new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), caseSensitive ? "" : "i");
  } catch (err) {
    return `ERROR: 无效正则：${err instanceof Error ? err.message : String(err)}`;
  }

  const globRx = query?.glob ? globToRegExp(query.glob) : null;
  const files = existsSync(scopeRoot) && statSync(scopeRoot).isFile()
    ? (isSensitiveFilename(scopeRoot) ? [] : [scopeRoot])
    : walkFiles(scopeRoot);

  const linesOut = [];
  let hits = 0;
  for (const file of files) {
    if (hits >= maxResults && outputMode === "content") break;
    const rel = relative(WORKSPACE_REAL, file).replace(/\\/g, "/");
    if (globRx && !globRx.test(rel) && !globRx.test(basename(file))) continue;
    if (!isLikelyTextFile(file)) continue;
    let content;
    try {
      content = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (content.includes("\u0000")) continue;
    const fileLines = content.split(/\r?\n/);
    let fileMatches = 0;
    const matchedLines = [];
    for (let i = 0; i < fileLines.length; i++) {
      if (matcher.test(fileLines[i])) {
        fileMatches++;
        if (outputMode === "content" && hits < maxResults) {
          matchedLines.push(`  ${i + 1}: ${fileLines[i].slice(0, 220)}`);
          hits++;
        }
      }
    }
    if (fileMatches === 0) continue;
    if (outputMode === "files_with_matches") {
      linesOut.push(rel);
      hits++;
      if (hits >= maxResults) break;
    } else if (outputMode === "count") {
      linesOut.push(`${rel}: ${fileMatches}`);
      hits++;
      if (hits >= maxResults) break;
    } else {
      linesOut.push(rel, ...matchedLines);
    }
  }
  return linesOut.length > 0 ? linesOut.join("\n") : "(no matches)";
}

function extractOutline(filePath) {
  const resolved = resolveInsideWorkspace(filePath);
  if (!resolved.ok) return `${filePath}: ERROR ${resolved.error}`;
  if (isSensitiveFilename(resolved.path)) return `${filePath}: ERROR 禁止读取敏感文件`;
  let text;
  try {
    text = readFileSync(resolved.path, "utf8");
  } catch (err) {
    return `${filePath}: ERROR ${err instanceof Error ? err.message : String(err)}`;
  }
  const lines = text.split(/\r?\n/);
  const ext = extname(resolved.path).toLowerCase();
  const symbols = [];
  const push = (lineNo, label) => {
    if (symbols.length < 80) symbols.push(`  L${lineNo}: ${label.trim().slice(0, 110)}`);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    if (ext === ".md" || ext === ".markdown") {
      if (/^#{1,4}\s+\S/.test(line)) push(lineNo, line);
    } else if (ext === ".json") {
      const m = /^  "([^"]+)"\s*:/.exec(line);
      if (m) push(lineNo, `"${m[1]}"`);
    } else if (ext === ".yml" || ext === ".yaml") {
      const m = /^([a-zA-Z0-9_.-]+)\s*:/.exec(line);
      if (m) push(lineNo, m[1]);
    } else if (ext === ".css" || ext === ".scss") {
      if (/^(?:@media|@container|@keyframes|\.[a-zA-Z0-9_-]+|#[a-zA-Z0-9_-]+|:root)[^{]*\{/.test(line)) {
        push(lineNo, line.replace(/\{.*$/, ""));
      }
    } else if (ext === ".py") {
      if (/^\s{0,4}(?:async\s+def|def|class)\s+[A-Za-z_]\w*/.test(line)) push(lineNo, line.replace(/:.*$/, ""));
    } else if (ext === ".go") {
      if (/^(?:func|type)\s+/.test(line)) push(lineNo, line.replace(/\{.*$/, ""));
    } else if (ext === ".rs") {
      if (/^\s{0,4}(?:pub\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl|mod)\s+/.test(line)) push(lineNo, line.replace(/\{.*$/, ""));
    } else {
      // TS/JS/JSX/TSX/Java/Vue/Svelte
      if (/^\s{0,2}(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function|class|interface|type|enum)\s+[A-Za-z_$][\w$]*/.test(line)) {
        push(lineNo, line.replace(/\{.*$/, ""));
      } else if (/^\s{0,2}(?:export\s+)?const\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s*)?(?:\([^)]*\)\s*=>|forwardRef|memo|function)/.test(line)) {
        push(lineNo, line.replace(/\{.*$/, ""));
      }
    }
  }
  const rel = relative(WORKSPACE_REAL, resolved.path).replace(/\\/g, "/");
  return `${rel} (${lines.length} lines)\n${symbols.length > 0 ? symbols.join("\n") : "  (no top-level symbols detected)"}`;
}

function readFileSlices(slices, lineRanges) {
  const tasks = [];
  if (Array.isArray(slices)) {
    for (const s of slices.slice(0, 24)) {
      if (!s?.path || !Array.isArray(s.ranges)) continue;
      tasks.push({ path: String(s.path), ranges: s.ranges });
    }
  }
  if (Array.isArray(lineRanges)) {
    for (const spec of lineRanges.slice(0, 24)) {
      const idx = String(spec).lastIndexOf(":");
      if (idx <= 0) continue;
      const p = String(spec).slice(0, idx);
      const ranges = String(spec).slice(idx + 1).split(",").map((part) => {
        const [a, b] = part.split("-").map((n) => Number(n));
        return [a || 1, b || a || 1];
      });
      tasks.push({ path: p, ranges });
    }
  }
  const out = [];
  for (const task of tasks) {
    const resolved = resolveInsideWorkspace(task.path);
    if (!resolved.ok) {
      out.push(`## ${task.path}\nERROR: ${resolved.error}`);
      continue;
    }
    if (isSensitiveFilename(resolved.path)) {
      out.push(`## ${task.path}\nERROR: 禁止读取敏感文件`);
      continue;
    }
    let lines;
    try {
      lines = readFileSync(resolved.path, "utf8").split(/\r?\n/);
    } catch (err) {
      out.push(`## ${task.path}\nERROR: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    const rel = relative(WORKSPACE_REAL, resolved.path).replace(/\\/g, "/");
    for (const range of task.ranges.slice(0, 6)) {
      const start = Math.max(1, Number(range?.[0]) || 1);
      const end = Math.min(lines.length, Math.max(start, Number(range?.[1]) || start + 60));
      const chunk = [];
      for (let ln = start; ln <= end; ln++) chunk.push(`${ln}: ${lines[ln - 1] ?? ""}`);
      out.push(`## ${rel}:${start}-${end} (of ${lines.length})\n${chunk.join("\n")}`);
    }
  }
  return out.join("\n\n");
}

function runSingleShellCommand(cmdObj, defaultCwd, defaultTimeoutSec) {
  return new Promise((resolvePromise) => {
    const command = String(cmdObj?.command || "").trim();
    const label = String(cmdObj?.name || command.slice(0, 40));
    if (!command) {
      resolvePromise({ name: label, ok: false, code: 1, ms: 0, output: "empty command" });
      return;
    }
    const targetCwd = resolveInsideWorkspace(cmdObj?.cwd, defaultCwd);
    if (!targetCwd.ok) {
      resolvePromise({ name: label, ok: false, code: 1, ms: 0, output: targetCwd.error });
      return;
    }
    const timeoutMs = Math.max(5, Math.min(120, Number(cmdObj?.timeoutSec) || defaultTimeoutSec)) * 1000;
    const started = Date.now();
    const isWin = process.platform === "win32";
    const child = spawn(
      isWin ? "powershell.exe" : "sh",
      isWin ? ["-NoProfile", "-Command", command] : ["-lc", command],
      { cwd: targetCwd.path, windowsHide: true, env: process.env },
    );
    let combined = "";
    let timedOut = false;
    const append = (chunk) => {
      if (combined.length < 32 * 1024) combined += chunk.toString("utf8");
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* ignore */ }
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolvePromise({ name: label, ok: false, code: 1, ms: Date.now() - started, output: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const ms = Date.now() - started;
      const tail = combined.trim();
      resolvePromise({
        name: label,
        ok: !timedOut && code === 0,
        code: timedOut ? 124 : (code ?? 1),
        ms,
        output: timedOut ? `Timed out after ${timeoutMs / 1000}s\n${tail}` : tail,
      });
    });
  });
}

async function runChecksBatch(args) {
  if (READONLY_ONLY) return { text: "ERROR: 只读模式禁止执行 run_checks", isError: true };
  const commands = Array.isArray(args?.commands) ? args.commands.slice(0, 8) : [];
  if (commands.length === 0) return { text: "ERROR: commands 不能为空", isError: true };
  const cwdRes = resolveInsideWorkspace(args?.cwd);
  if (!cwdRes.ok) return { text: `ERROR: ${cwdRes.error}`, isError: true };
  const concurrency = Math.max(1, Math.min(6, Number(args?.concurrency) || 4));
  const timeoutSec = Math.max(5, Math.min(120, Number(args?.timeoutSec) || 45));
  const outputMode = args?.outputMode === "full" ? "full" : "compact";

  const results = new Array(commands.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < commands.length) {
      const idx = cursor++;
      results[idx] = await runSingleShellCommand(commands[idx], cwdRes.path, timeoutSec);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, commands.length) }, worker));

  const passed = results.filter((r) => r.ok).length;
  const lines = [`Checks: ${passed}/${results.length} passed`];
  for (const r of results) {
    if (r.ok && outputMode === "compact") {
      const lastLine = r.output.split(/\r?\n/).filter(Boolean).slice(-1)[0] || "ok";
      lines.push(`- [PASS ${r.ms}ms] ${r.name}: ${lastLine.slice(0, 140)}`);
    } else {
      lines.push(`\n## [${r.ok ? "PASS" : "FAIL"} exit=${r.code} ${r.ms}ms] ${r.name}\n${r.output.slice(-2400) || "(no output)"}`);
    }
  }
  return { text: clipText(lines.join("\n"), args?.maxChars || 8000), isError: passed < results.length };
}

const TOOL_DEFS = [
  {
    name: "batch_search",
    description: "Run multiple workspace searches in parallel (literal text, regex, glob, or read-only git status/diff/log/show/branch) in one call.",
    inputSchema: {
      type: "object",
      required: ["queries"],
      properties: {
        cwd: { type: "string", description: "Optional sub-directory inside workspace" },
        maxChars: { type: "integer" },
        queries: {
          type: "array",
          items: {
            type: "object",
            required: ["type", "pattern"],
            properties: {
              type: { type: "string", enum: ["text", "regex", "glob", "git"] },
              pattern: { type: "string" },
              path: { type: "string" },
              glob: { type: "string" },
              outputMode: { type: "string", enum: ["content", "files_with_matches", "count"] },
              sortBy: { type: "string", enum: ["path", "mtime"] },
              caseSensitive: { type: "boolean" },
              maxResults: { type: "integer" },
            },
          },
        },
      },
    },
  },
  {
    name: "quick_outline",
    description: "Extract symbol and section line-number outlines for up to 30 files in one call (TS/JS/Python/Go/Rust/CSS/Markdown/JSON/YAML).",
    inputSchema: {
      type: "object",
      required: ["paths"],
      properties: {
        paths: { type: "array", items: { type: "string" } },
        maxChars: { type: "integer" },
      },
    },
  },
  {
    name: "read_slices",
    description: "Read targeted line ranges across multiple files (and optional outlines) in one compact call.",
    inputSchema: {
      type: "object",
      properties: {
        outlines: { type: "array", items: { type: "string" } },
        lineRanges: { type: "array", items: { type: "string" }, description: "Entries formatted as 'path:start-end'" },
        slices: {
          type: "array",
          items: {
            type: "object",
            required: ["path", "ranges"],
            properties: {
              path: { type: "string" },
              ranges: { type: "array", items: { type: "array", items: { type: "integer" } } },
            },
          },
        },
        maxChars: { type: "integer" },
      },
    },
  },
  ...(READONLY_ONLY ? [] : [{
    name: "run_checks",
    description: "Run 1-8 independent non-interactive shell commands concurrently with compact pass summaries and full failure output.",
    inputSchema: {
      type: "object",
      required: ["commands"],
      properties: {
        cwd: { type: "string" },
        concurrency: { type: "integer" },
        timeoutSec: { type: "integer" },
        outputMode: { type: "string", enum: ["compact", "full"] },
        maxChars: { type: "integer" },
        commands: {
          type: "array",
          items: {
            type: "object",
            required: ["command"],
            properties: {
              name: { type: "string" },
              command: { type: "string" },
              cwd: { type: "string" },
              timeoutSec: { type: "integer" },
            },
          },
        },
      },
    },
  }]),
];

const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
let buffer = "";
let inFlight = 0;
let stdinEnded = false;

function maybeExit() {
  if (stdinEnded && inFlight === 0) setTimeout(() => process.exit(0), 10);
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      inFlight += 1;
      void handle(parsed).finally(() => {
        inFlight -= 1;
        maybeExit();
      });
    } catch {
      /* ignore malformed line */
    }
  }
});
process.stdin.on("end", () => {
  stdinEnded = true;
  maybeExit();
});

async function handle(message) {
  const { id, method, params } = message ?? {};
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "aster-fast-workspace", version: "0.1.0" },
      },
    });
    return;
  }
  if (method === "notifications/initialized" || method === "notifications/cancelled") return;
  if (method === "ping") { send({ jsonrpc: "2.0", id, result: {} }); return; }
  if (method === "tools/list") { send({ jsonrpc: "2.0", id, result: { tools: TOOL_DEFS } }); return; }
  if (method === "tools/call") {
    const name = String(params?.name ?? "");
    const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
    try {
      if (name === "batch_search") {
        const cwdRes = resolveInsideWorkspace(args.cwd);
        if (!cwdRes.ok) {
          send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `ERROR: ${cwdRes.error}` }], isError: true } });
          return;
        }
        const queries = Array.isArray(args.queries) ? args.queries.slice(0, 16) : [];
        const sections = await Promise.all(
          queries.map(async (q, i) => `## Query ${i + 1} [${q?.type || "text"}] ${q?.pattern || ""}\n${await runSingleQuery(q, cwdRes.path)}`),
        );
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: clipText(sections.join("\n\n"), args.maxChars) }] } });
        return;
      }
      if (name === "quick_outline") {
        const paths = Array.isArray(args.paths) ? args.paths.slice(0, 30) : [];
        const text = paths.map((p) => extractOutline(String(p))).join("\n\n");
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: clipText(text || "(no paths)", args.maxChars) }] } });
        return;
      }
      if (name === "read_slices") {
        const parts = [];
        if (Array.isArray(args.outlines) && args.outlines.length > 0) {
          parts.push(args.outlines.slice(0, 20).map((p) => extractOutline(String(p))).join("\n\n"));
        }
        const sliceText = readFileSlices(args.slices, args.lineRanges);
        if (sliceText) parts.push(sliceText);
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: clipText(parts.join("\n\n") || "(empty)", args.maxChars) }] } });
        return;
      }
      if (name === "run_checks") {
        const res = await runChecksBatch(args);
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: res.text }], ...(res.isError ? { isError: true } : {}) } });
        return;
      }
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `MCP_UNKNOWN_TOOL: ${name}` }], isError: true } });
    } catch (err) {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `ERROR: ${err instanceof Error ? err.message : String(err)}` }], isError: true } });
    }
  }
}
