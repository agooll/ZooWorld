#!/usr/bin/env node
/**
 * Zoo World 环境健康诊断与能力就绪体检（W0-1）。
 *
 * 默认仅在核心运行条件失败（status === "fail"）时返回非零退出码；
 * 传入 --strict 时，任何 warn 也会返回退出码 1；
 * 传入 --json 输出结构化 JSON 供桌面端、Web 健康面板或 CI 复用。
 */
import { existsSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_DESKTOP_ARTIFACTS = [
  "worker.mjs",
  "daemon.mjs",
  "office-reader.mjs",
  "web/index.html",
  "c-tools/mcp-server.mjs",
  "protocol-health.mjs",
  "protocol-api-profile.mjs",
];

const ACP_CLI_CANDIDATES = [
  { id: "opencode", cmd: "opencode" },
  { id: "claude", cmd: "claude" },
  { id: "codex", cmd: "codex" },
  { id: "gemini", cmd: "gemini" },
  { id: "copilot", cmd: "copilot" },
  { id: "goose", cmd: "goose" },
  { id: "qwen", cmd: "qwen" },
  { id: "kimi", cmd: "kimi" },
];

const WINDOWS_CJK_FONTS = [
  "C:\\Windows\\Fonts\\msyh.ttc",
  "C:\\Windows\\Fonts\\msyh.ttf",
  "C:\\Windows\\Fonts\\simhei.ttf",
  "C:\\Windows\\Fonts\\simsun.ttc",
];

export function parseDoctorArgs(argv) {
  const options = { json: false, strict: false, offline: false, rootDir: process.cwd() };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") options.json = true;
    else if (arg === "--strict") options.strict = true;
    else if (arg === "--offline") options.offline = true;
    else if (arg === "--root" && argv[i + 1]) options.rootDir = resolve(argv[++i]);
  }
  return options;
}

function defaultExec(cmd, args, opts = {}) {
  const result = spawnSync(cmd, args, {
    encoding: "utf8",
    timeout: opts.timeoutMs ?? 4000,
    windowsHide: true,
    cwd: opts.cwd,
    env: opts.env,
  });
  return {
    status: result.status,
    stdout: String(result.stdout ?? "").trim(),
    stderr: String(result.stderr ?? "").trim(),
    error: result.error ?? null,
  };
}

async function defaultFetchJson(url, timeoutMs = 1200) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) return { ok: false, status: response.status };
    const data = await response.json().catch(() => null);
    return { ok: true, status: response.status, data };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
  }
}

function defaultCheckCommandOnPath(cmd, exec, platform) {
  const locator = platform === "win32" ? "where.exe" : "which";
  const res = exec(locator, [cmd], { timeoutMs: 2000 });
  if (res.error || res.status !== 0 || !res.stdout) return null;
  return res.stdout.split(/\r?\n/)[0]?.trim() || null;
}

function makeCheck(id, group, status, summary, extra = {}) {
  return {
    id,
    group,
    status, // "pass" | "warn" | "fail" | "info"
    summary,
    ...(extra.detail ? { detail: extra.detail } : {}),
    ...(extra.hint ? { hint: extra.hint } : {}),
  };
}

export async function runDoctor(userOptions = {}) {
  const rootDir = resolve(userOptions.rootDir ?? process.cwd());
  const platform = userOptions.platform ?? process.platform;
  const nodeVersion = userOptions.nodeVersion ?? process.version;
  const env = userOptions.env ?? process.env;
  const offline = Boolean(userOptions.offline);
  const exec = userOptions.exec ?? defaultExec;
  const fetchJson = userOptions.fetchJson ?? defaultFetchJson;
  const exists = userOptions.exists ?? existsSync;
  const stat = userOptions.stat ?? statSync;
  const findOnPath = userOptions.findOnPath ?? ((cmd) => defaultCheckCommandOnPath(cmd, exec, platform));
  const checkRegistry = userOptions.checkRegistry;

  const checks = [];

  // 1. Node version (>= 24)
  const major = Number(String(nodeVersion).replace(/^v/i, "").split(".")[0]);
  if (Number.isFinite(major) && major >= 24) {
    checks.push(makeCheck("node-version", "core", "pass", `Node ${nodeVersion} 满足 >=24 要求`));
  } else {
    checks.push(
      makeCheck("node-version", "core", "fail", `Node ${nodeVersion} 低于要求的 >=24`, {
        hint: "请安装 Node.js 24+ 后重新运行 npm ci。",
      }),
    );
  }

  // 2. workerd runtime (via scripts/check-runtime.mjs)
  const runtimeScript = join(rootDir, "scripts", "check-runtime.mjs");
  if (!exists(runtimeScript)) {
    checks.push(makeCheck("workerd-runtime", "core", "fail", "缺少 scripts/check-runtime.mjs"));
  } else {
    const rt = exec(process.execPath, [runtimeScript], { cwd: rootDir, timeoutMs: 15_000 });
    if (!rt.error && rt.status === 0) {
      const lastLine = rt.stdout.split(/\r?\n/).filter(Boolean).at(-1) || "workerd 可用";
      checks.push(makeCheck("workerd-runtime", "core", "pass", `运行时检查通过（${lastLine}）`));
    } else {
      checks.push(
        makeCheck("workerd-runtime", "core", "fail", "workerd 运行时检查失败", {
          detail: rt.stderr || rt.stdout || (rt.error ? rt.error.message : "unknown error"),
          hint: "运行 npm ci 重新安装 workerd 运行时后重试 npm run check:runtime。",
        }),
      );
    }
  }

  // 3. MCP tool registry alignment (source & packaged if present)
  const sourceMcp = join(rootDir, "apps", "daemon", "src", "c-tools", "mcp-server.mjs");
  const distMcp = join(rootDir, "dist-desktop", "c-tools", "mcp-server.mjs");
  try {
    let verifier = checkRegistry;
    if (!verifier) {
      const mod = await import(new URL("./check-tool-registry.mjs", import.meta.url));
      verifier = mod.checkToolRegistry;
    }
    const verifiedTargets = [];
    const runQuietly = (fn) => {
      const prevLog = console.log;
      console.log = () => {};
      try {
        return fn();
      } finally {
        console.log = prevLog;
      }
    };
    if (exists(sourceMcp)) {
      runQuietly(() => verifier(sourceMcp));
      verifiedTargets.push("源码 MCP");
    }
    if (exists(distMcp)) {
      runQuietly(() => verifier(distMcp));
      verifiedTargets.push("桌面包 MCP");
    }
    if (verifiedTargets.length === 0) {
      checks.push(
        makeCheck("mcp-tool-registry", "core", "fail", "未找到内置 MCP 工具入口", {
          detail: sourceMcp,
        }),
      );
    } else {
      checks.push(
        makeCheck("mcp-tool-registry", "core", "pass", `内置 MCP 工具注册表核验通过（${verifiedTargets.join(" + ")}）`),
      );
    }
  } catch (error) {
    checks.push(
      makeCheck("mcp-tool-registry", "core", "fail", "内置 MCP 工具注册表与协议不一致", {
        detail: error instanceof Error ? error.message : String(error),
        hint: "核对 packages/protocol/src/thread.ts 的 C_TOOL_NAMES 与 apps/daemon/src/c-tools/mcp-server.mjs。",
      }),
    );
  }

  // 4. Desktop bundle readiness
  const distDesktopDir = join(rootDir, "dist-desktop");
  const missingArtifacts = DEFAULT_DESKTOP_ARTIFACTS.filter((rel) => !exists(join(distDesktopDir, rel)));
  if (missingArtifacts.length === 0) {
    checks.push(makeCheck("desktop-bundle", "desktop", "pass", "dist-desktop 桌面构建产物完整"));
  } else {
    checks.push(
      makeCheck("desktop-bundle", "desktop", "warn", `dist-desktop 缺少 ${missingArtifacts.length} 项产物`, {
        detail: missingArtifacts.join(", "),
        hint: "运行 npm run build:desktop 生成完整桌面产物。",
      }),
    );
  }

  // 5. Docker sandbox availability
  const dockerRes = exec("docker", ["version", "--format", "{{.Server.Version}}"], { timeoutMs: 3000 });
  if (!dockerRes.error && dockerRes.status === 0 && dockerRes.stdout) {
    checks.push(makeCheck("docker-sandbox", "capabilities", "pass", `Docker 引擎在线（v${dockerRes.stdout}），代码沙箱可用`));
  } else {
    checks.push(
      makeCheck("docker-sandbox", "capabilities", "warn", "未检测到可用的 Docker 引擎，代码沙箱将无法运行", {
        detail: dockerRes.stderr || (dockerRes.error ? dockerRes.error.message : "docker unavailable"),
        hint: "启动 Docker Desktop 或 Linux Docker 服务后再使用工作台「运行代码」沙箱。",
      }),
    );
  }

  // 6. Local LLM & Embedding endpoints (Ollama / LM Studio)
  if (offline) {
    checks.push(makeCheck("local-llm", "capabilities", "info", "已启用 --offline，跳过本机 Ollama / LM Studio 探测"));
  } else {
    const [ollama, lmStudio] = await Promise.all([
      fetchJson("http://127.0.0.1:11434/api/tags", 1200),
      fetchJson("http://127.0.0.1:1234/v1/models", 1200),
    ]);
    const found = [];
    if (ollama.ok) {
      const count = Array.isArray(ollama.data?.models) ? ollama.data.models.length : 0;
      found.push(`Ollama (${count} 个模型)`);
    }
    if (lmStudio.ok) {
      const count = Array.isArray(lmStudio.data?.data) ? lmStudio.data.data.length : 0;
      found.push(`LM Studio (${count} 个模型)`);
    }
    if (found.length > 0) {
      checks.push(makeCheck("local-llm", "capabilities", "pass", `本机模型服务在线：${found.join("、")}`));
    } else {
      checks.push(
        makeCheck("local-llm", "capabilities", "info", "未检测到运行中的 Ollama (11434) 或 LM Studio (1234)", {
          hint: "如需本机模型、离线语义向量（W1-1）或隐私本地路由（W1-2），可按需启动 Ollama 或 LM Studio。",
        }),
      );
    }
  }

  // 7. OCR language packs & Chinese PDF font
  const req = createRequire(join(rootDir, "package.json"));
  const missingOcrPacks = [];
  for (const pkg of ["@tesseract.js-data/chi_sim", "@tesseract.js-data/eng"]) {
    try {
      req.resolve(pkg);
    } catch {
      missingOcrPacks.push(pkg);
    }
  }
  const configuredFont = env.ZOO_DOCUMENT_FONT ? String(env.ZOO_DOCUMENT_FONT).trim() : "";
  const hasConfiguredFont = configuredFont ? exists(configuredFont) : false;
  const fallbackFont = platform === "win32" ? WINDOWS_CJK_FONTS.find((p) => exists(p)) ?? null : null;
  if (missingOcrPacks.length > 0) {
    checks.push(
      makeCheck("ocr-and-fonts", "capabilities", "warn", `缺少本地 OCR 语言包：${missingOcrPacks.join(", ")}`, {
        hint: "运行 npm ci 安装缺失依赖。",
      }),
    );
  } else if (configuredFont && !hasConfiguredFont) {
    checks.push(
      makeCheck("ocr-and-fonts", "capabilities", "warn", `环境变量 ZOO_DOCUMENT_FONT 指向的文件不存在：${configuredFont}`, {
        hint: "修正 ZOO_DOCUMENT_FONT 指向真实 TTF/TTC 字体，以免导出中文 PDF 缺字。",
      }),
    );
  } else if (hasConfiguredFont || fallbackFont) {
    const fontInfo = hasConfiguredFont ? `ZOO_DOCUMENT_FONT (${configuredFont})` : `系统字体 (${fallbackFont})`;
    checks.push(makeCheck("ocr-and-fonts", "capabilities", "pass", `中英文 OCR 语言包就绪，已检测到中文 PDF 字体：${fontInfo}`));
  } else {
    checks.push(
      makeCheck("ocr-and-fonts", "capabilities", "warn", "OCR 语言包就绪，但未检测到 ZOO_DOCUMENT_FONT 或默认中文字体", {
        hint: "导出中文 PDF 时建议设置 ZOO_DOCUMENT_FONT 指向支持中文的字体文件。",
      }),
    );
  }

  // 8. Preset ACP CLI engines on PATH
  const installedAcp = [];
  for (const candidate of ACP_CLI_CANDIDATES) {
    const foundPath = findOnPath(candidate.cmd);
    if (foundPath) installedAcp.push(`${candidate.id}`);
  }
  if (installedAcp.length > 0) {
    checks.push(makeCheck("acp-engines", "capabilities", "pass", `检测到 ${installedAcp.length} 个预设 ACP CLI：${installedAcp.join("、")}`));
  } else {
    checks.push(
      makeCheck("acp-engines", "capabilities", "info", "PATH 上未检测到预设 ACP CLI（可继续使用 Pi RPC / API 模型）", {
        hint: "如需 ACP 引擎，按需安装并登录 opencode / claude / codex / gemini 等命令行工具。",
      }),
    );
  }

  // 8b. Offline Whisper transcription readiness (W2-2)
  const whisperUrl = env.ZOO_WHISPER_URL ? String(env.ZOO_WHISPER_URL).trim() : "";
  const whisperBin = ["whisper-cli", "faster-whisper", "whisper-ctranslate2", "whisper"].find((cmd) => Boolean(findOnPath(cmd)));
  if (whisperUrl || whisperBin) {
    checks.push(
      makeCheck("whisper-offline", "capabilities", "pass", `离线语音转写就绪：${whisperUrl || whisperBin}`),
    );
  } else {
    checks.push(
      makeCheck("whisper-offline", "capabilities", "info", "未检测到本机 Whisper CLI 或 ZOO_WHISPER_URL（会议录音将仅保存音频）", {
        hint: "如需离线会议转写（W2-2），可安装 whisper-cli / faster-whisper 或设置 ZOO_WHISPER_URL。",
      }),
    );
  }

  // 9. Workspace dependencies presence
  const nodeModulesPath = join(rootDir, "node_modules");
  const hasNodeModules = exists(nodeModulesPath) && stat(nodeModulesPath).isDirectory();
  checks.push(
    hasNodeModules
      ? makeCheck("workspace-deps", "core", "pass", "工作区 node_modules 已安装")
      : makeCheck("workspace-deps", "core", "fail", "工作区缺少 node_modules", { hint: "在 personal-agent 根目录运行 npm ci。" }),
  );

  const summary = {
    pass: checks.filter((c) => c.status === "pass").length,
    warn: checks.filter((c) => c.status === "warn").length,
    fail: checks.filter((c) => c.status === "fail").length,
    info: checks.filter((c) => c.status === "info").length,
  };

  return {
    ok: summary.fail === 0,
    strictOk: summary.fail === 0 && summary.warn === 0,
    checkedAt: new Date().toISOString(),
    rootDir,
    platform,
    nodeVersion,
    summary,
    checks,
  };
}

export function formatDoctorReport(report) {
  const icons = { pass: "PASS", warn: "WARN", fail: "FAIL", info: "INFO" };
  const lines = [
    `[zoo-doctor] Zoo World 健康诊断（${report.platform} / Node ${report.nodeVersion}）`,
    `[zoo-doctor] 汇总：${report.summary.pass} 通过 · ${report.summary.warn} 警告 · ${report.summary.fail} 失败 · ${report.summary.info} 提示`,
    "",
  ];
  for (const check of report.checks) {
    lines.push(`  [${icons[check.status]}] ${check.id} (${check.group}) — ${check.summary}`);
    if (check.detail) lines.push(`         详情: ${check.detail}`);
    if (check.hint) lines.push(`         建议: ${check.hint}`);
  }
  return lines.join("\n");
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const opts = parseDoctorArgs(process.argv.slice(2));
  const report = await runDoctor(opts);
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatDoctorReport(report));
  }
  const ok = opts.strict ? report.strictOk : report.ok;
  process.exit(ok ? 0 : 1);
}
