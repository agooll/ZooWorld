import { isDocumentTool } from "../../../packages/protocol/src/index.ts";
﻿// Pi RPC 执行器：由 daemon 启动 @earendil-works/pi-coding-agent，
// 复用本机已验证的 API 绑定（Key / Base URL / Model），把 Pi 的工具循环
// 映射成 Aster 的 turn.event / tool.upsert / approval.request 协议。
//
// 设计要点：
// - 严格 JSONL：stdout 只解析协议记录，按 \n 切分（不用 readline）。
// - 凭据：真实 Key 只作为子进程环境变量注入，models.json 里用 "$ASTER_PI_API_KEY" 引用；
//   所有回传文本在发送前做精确脱敏。
// - 审批：Pi 扩展在每个工具执行前调用 ctx.ui.confirm（RPC 转成 extension_ui_request），
//   daemon 按 Aster 权限规则决定自动放行或转成 Aster 审批卡。
// - 停止：先解锁挂起审批，再发 abort；有界等待 agent_settled，最后 terminateChildTree 兜底。

import { spawn, type ChildProcess } from "node:child_process";
import type { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { probeSha256Hex as sha256Hex, stableStringify } from "../../../packages/protocol/src/index.ts";
import type { SanitizedExternalMcpServer } from "./ecosystem-mcp.ts";
import { cToolDescriptor, cToolSummary } from "./acp-permissions.ts";
import { terminateChildTree } from "./process.ts";
import { waitSettledWithWatchdog } from "./process-watchdog.ts";
import { trimOversizedToolOutput } from "./tool-output-trim.ts";
import { verifyScriptHashUnchanged } from "./script-guard.ts";
import {
  buildModelsConfig,
  buildPiAllowedTools,
  buildPiMcpFile,
  buildPiSettingsJson,
  DEFAULT_PI_MAX_RETRIES,
  isRetryablePiError,
  isTruncatedStopReason,
  mapPiAssistantDeltaEvent,
  MAX_OUTPUT_CONTINUATIONS,
  mergePiUsage,
  OUTPUT_CONTINUATION_PROMPT,
  piStateRoot,
  resolveActiveExternalMcps,
  sessionIdFor,
  type PiApprovalDescriptor,
  type PiClientHooks,
  type PiPermissionRequest,
  type PiRunResult,
  type PiRunStatus,
  type PiToolActivity,
  type PiTurnInput,
} from "./pi-rpc-config.ts";
import { PiSteerTracker } from "./pi-rpc-steer.ts";
import {
  GUARD_EXTENSION,
  isPiExternalMcpTool,
  normalizePathWithin,
  type PiToolPolicyDecision,
  evaluatePiToolPolicy,
} from "./pi-policy.ts";
import { inspectPermissionPath } from "./workspaces.ts";

export {
  buildModelsConfig,
  buildPiAllowedTools,
  buildPiMcpFile,
  isPiExternalMcpTool,
  mapPiAssistantDeltaEvent,
  normalizePathWithin,
  type PiToolPolicyDecision,
  type PiTurnInput,
  type PiApprovalDescriptor,
  type PiClientHooks,
  type PiPermissionRequest,
  type PiRunResult,
  type PiRunStatus,
  type PiToolActivity,
  evaluatePiToolPolicy,
};

const APPROVAL_TTL_MS = 10 * 60_000;
/** 整轮（含模型回答）上限；不是提示词被确认的上限。 */
const PROMPT_TIMEOUT_MS = 30 * 60_000;
const ABORT_GRACE_MS = 8_000;
const EXIT_WAIT_MS = 5_000;
/** 提示词被 Pi 确认（返回 started）的上限；可用环境变量覆盖。 */
const PROMPT_ACK_TIMEOUT_DEFAULT_MS = 120_000;
/** 运行时自检：启动后多久内必须答出 get_state。 */
const RUNTIME_SELF_CHECK_MS = 3_000;
/** 失败时附带的 stderr 尾部字节上限（脱敏后）。 */
const STDERR_TAIL_BYTES = 800;

/** 读取 ASTER_PI_PROMPT_ACK_TIMEOUT_MS；非法值回落到默认 120s。 */
export function resolvePromptAckTimeoutMs(): number {
  const raw = process.env.ASTER_PI_PROMPT_ACK_TIMEOUT_MS?.trim();
  if (!raw) return PROMPT_ACK_TIMEOUT_DEFAULT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return PROMPT_ACK_TIMEOUT_DEFAULT_MS;
  return Math.max(100, Math.floor(parsed));
}

/** 解析 Pi CLI 的 JS 入口；解析失败时给出可读原因，由 daemon 转成 before_accept 失败。 */
export function resolvePiCli(): { ok: true; cliPath: string; version: string } | { ok: false; error: string } {
  const override = process.env.ASTER_PI_CLI?.trim();
  if (override) {
    return existsSync(override)
      ? { ok: true, cliPath: override, version: "override" }
      : { ok: false, error: `ASTER_PI_CLI 指向的文件不存在：${override}` };
  }
  // 包只导出 ESM 入口，用 import.meta.resolve 定位；再回退到仓库根 node_modules。
  const candidates: string[] = [];
  try {
    candidates.push(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
  } catch {
    // 解析失败时用下面的固定候选
  }
  candidates.push(join(process.cwd(), "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js"));
  candidates.push(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js"));
  for (const entry of candidates) {
    try {
      if (!existsSync(entry)) continue;
      const root = resolve(dirname(entry), "..");
      const cliPath = join(root, "dist", "bundle", "cli.js");
      if (!existsSync(cliPath)) continue;
      const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: string };
      return { ok: true, cliPath, version: typeof pkg.version === "string" ? pkg.version : "unknown" };
    } catch {
      // 继续下一个候选
    }
  }
  return {
    ok: false,
    error: "未安装 @earendil-works/pi-coding-agent（在项目根执行 npm install 后重启 daemon）",
  };
}

/**
 * 探测可用 shell。Windows 上 Pi 的 bash 工具需要 Git Bash；找不到时只启用 PowerShell 工具。
 * 只做探测，不写入用户全局配置。
 */
export function resolveShell(): { bashPath?: string; shellLabel: string } {
  const candidates: string[] = [];
  const explicit = process.env.ASTER_PI_BASH?.trim();
  if (explicit) candidates.push(explicit);
  if (process.platform === "win32") {
    const git = process.env.GIT_INSTALL_ROOT?.trim();
    if (git) candidates.push(join(git, "bin", "bash.exe"));
    for (const key of ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"]) {
      const base = process.env[key];
      if (base) candidates.push(join(base, "Git", "bin", "bash.exe"));
    }
    candidates.push("D:\\git\\Git\\bin\\bash.exe");
    // PATH 里的 Git 目录推导兄弟 bin/bash.exe
    const pathDirs = (process.env.PATH ?? "").split(";").filter(Boolean);
    for (const dir of pathDirs) {
      if (/git[\\/](cmd|bin)$/i.test(dir) || /git[\\/]mingw64[\\/]bin$/i.test(dir)) {
        candidates.push(join(dir, "..", "bin", "bash.exe"));
        candidates.push(join(dir, "bash.exe"));
      }
    }
  } else {
    candidates.push("/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash");
  }
  for (const candidate of candidates) {
    try {
      if (candidate && existsSync(candidate) && statSync(candidate).isFile()) {
        return { bashPath: resolve(candidate), shellLabel: "bash" };
      }
    } catch {
      // 继续探测下一个候选
    }
  }
  return { shellLabel: process.platform === "win32" ? "powershell" : "bash-missing" };
}

/** Pi 子进程实际使用的 node 运行时。 */
export interface PiRuntime {
  execPath: string;
  /** 是否注入 ELECTRON_RUN_AS_NODE=1，让 Electron 以纯 Node 运行脚本。 */
  electronAsNode: boolean;
  label: string;
}

function isElectronRuntime(): boolean {
  return typeof process.versions.electron === "string" && process.versions.electron.length > 0;
}

/**
 * 桌面 daemon 跑在 Electron utilityProcess 里，process.execPath 是 Aster.exe 而不是 node。
 * 不显式注入 ELECTRON_RUN_AS_NODE 时，Aster.exe <cli.js> 只会启动 Electron 壳，不会执行脚本。
 */
export function primaryPiRuntime(): PiRuntime {
  const electron = isElectronRuntime();
  return {
    execPath: process.execPath,
    electronAsNode: electron,
    label: electron ? `electron-as-node(${process.versions.electron})` : "node",
  };
}

/** 自检失败且进程 0 退出无输出时改用的另一条路径；非 Electron 环境没有可切换的路径。 */
export function alternatePiRuntime(primary: PiRuntime): PiRuntime | undefined {
  if (!isElectronRuntime()) return undefined;
  const electron = process.versions.electron;
  return {
    execPath: primary.execPath,
    electronAsNode: !primary.electronAsNode,
    label: primary.electronAsNode ? `electron-direct(${electron})` : `electron-as-node(${electron})`,
  };
}

/** 字节安全地取文本尾部（避免多字节字符被截断）。 */
function tailBytes(text: string, limit: number): string {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= limit) return text;
  return buffer.subarray(buffer.length - limit).toString("utf8");
}

type PendingPermission = {
  turnId: string;
  toolCallId?: string;
  expiresAt: number;
  resolve: (allowed: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
};

type PendingResponse = {
  resolve: (payload: { success: boolean; data?: unknown; error?: string }) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class PiRpcClient {
  private readonly input: PiTurnInput;
  private readonly hooks: PiClientHooks;
  private child: ChildProcess | undefined;
  private agentDir = "";
  private sessionId = "";
  private ready = false;
  private disposed = false;
  private cancelRequested = false;
  private settled = false;
  private stdoutBuffer = "";
  private stderrTail = "";
  private nextId = 1;
  private readonly responses = new Map<string, PendingResponse>();
  private readonly permissions = new Map<string, PendingPermission>();
  private readonly tools = new Map<string, PiToolActivity>();
  private settleWaiters: Array<() => void> = [];
  private exitInfo: { code: number | null; signal: string | null } | undefined;
  private lastAssistant: Record<string, unknown> | undefined;
  private lastUsage: PiRunResult["usage"];
  private promptSubmitted = false;
  private producedOutput = false;
  private toolEvents = 0;
  private tainted = false;
  private retrySleepCancel: (() => void) | undefined;
  /** 最近一条解析成功的 stdout 记录类型；超时留证用。 */
  private lastStdoutType = "";
  private sawStdoutRecord = false;
  private effectiveRuntime = "";
  // ---- 采样字段：只读观测，用于下一次现场定位（不改执行逻辑） ----
  /** 写入 stdin 的 prompt 字节数。 */
  private promptBytes = 0;
  private stdinWriteOk = 0;
  private stdinWriteErr = 0;
  private stdinWritePending = 0;
  private writeInstant = "";
  private childSpawnedAt = 0;
  private stdinWatched: Writable | undefined;
  private stdinHandlers: { error: (error: Error) => void; drain: () => void } | undefined;
  /** 收到 stdin drain 事件的次数。 */
  private drainSeen = 0;
  /** stdin 的 error 事件文本（最后一次）。 */
  private stdinError = "";
  /** 已解析成功的 stdout 记录数。 */
  private recordCount = 0;
  private jsonParseErrors = 0;
  /** 最近一条 response 的 id 与对应命令。 */
  private lastRecordId = "";
  private lastCommand = "";
  /** 最近一条 stdout 记录的到达时间与本次尝试的开始时间。 */
  private lastStdoutAt = 0;
  private attemptStartedAt = 0;
  /** id → 命令名，用来回答「最后一条 response 是哪条命令」。 */
  private readonly requestCommands = new Map<string, string>();
  private readonly steers = new PiSteerTracker();

  constructor(input: PiTurnInput, hooks: PiClientHooks) {
    this.input = input;
    this.hooks = hooks;
  }

  get hasChild(): boolean {
    return this.child !== undefined && this.exitInfo === undefined;
  }

  get boundSessionId(): string {
    return sessionIdFor(this.input);
  }

  /** 实际生效的运行时标签（启动自检后才有值）。 */
  get runtimeLabel(): string {
    return this.effectiveRuntime;
  }

  isBusy(): boolean {
    return this.ready && !this.settled && !this.disposed;
  }

  /** 精确脱敏：把真实 Key 从任何回传文本里替换掉（含 JSON 转义形式）。 */
  private redact(text: string): string {
    const secret = this.input.profile.apiKey;
    if (!secret || secret.length < 6) return text;
    let out = text.split(secret).join("[已脱敏]");
    const escaped = JSON.stringify(secret).slice(1, -1);
    if (escaped !== secret) out = out.split(escaped).join("[已脱敏]");
    return out;
  }

  private emit(event: unknown): void {
    this.hooks.onEvent(this.input.turnId, event);
  }

  private text(value: unknown, limit = 8000): string | undefined {
    if (typeof value !== "string" || !value) return undefined;
    const redacted = this.redact(value);
    return redacted.length > limit ? `${redacted.slice(0, limit)}…` : redacted;
  }

  private async start(): Promise<void> {
    const cli = resolvePiCli();
    if (!cli.ok) throw new Error(cli.error);
    const shell = resolveShell();
    this.sessionId = sessionIdFor(this.input);
    this.agentDir = join(piStateRoot(), "sessions", this.sessionId);
    const { guardPath, activeExternalMcps } = this.preparePiAgentDir(shell.bashPath);
    const plan = {
      args: this.buildPiSpawnArgs(cli.cliPath, guardPath, activeExternalMcps, Boolean(shell.bashPath)),
      env: this.buildPiSpawnEnv(shell.bashPath),
      version: cli.version,
    };
    await this.launchPiWithRetry(plan);
  }

  private preparePiAgentDir(bashPath?: string): {
    guardPath: string;
    activeExternalMcps: SanitizedExternalMcpServer[];
  } {
    mkdirSync(this.agentDir, { recursive: true });
    mkdirSync(join(this.agentDir, "sessions"), { recursive: true });
    writeFileSync(join(this.agentDir, "models.json"), buildModelsConfig(this.input), "utf8");
    writeFileSync(join(this.agentDir, "settings.json"), buildPiSettingsJson(bashPath), "utf8");
    const guardPath = join(this.agentDir, "aster-guard.mjs");
    writeFileSync(guardPath, GUARD_EXTENSION, "utf8");
    const activeExternalMcps = resolveActiveExternalMcps(this.input);
    const isToolMode = !this.input.mode || this.input.mode === "execute" || this.input.mode === "learn";
    const asterMemoryMcp = isToolMode && !this.input.readonly ? this.input.asterMemoryMcp : undefined;
    const browserMcp = isToolMode && !this.input.readonly ? this.input.browserControlMcp : undefined;
    const mcpJsonPath = join(this.agentDir, "mcp.json");
    if (activeExternalMcps.length > 0 || browserMcp || asterMemoryMcp) {
      const piMcp = buildPiMcpFile(activeExternalMcps, browserMcp, process.env, asterMemoryMcp);
      writeFileSync(mcpJsonPath, JSON.stringify(piMcp, null, 2), "utf8");
    } else if (existsSync(mcpJsonPath)) {
      unlinkSync(mcpJsonPath);
    }
    return { guardPath, activeExternalMcps };
  }

  private buildPiSpawnArgs(
    cliPath: string,
    guardPath: string,
    activeExternalMcps: SanitizedExternalMcpServer[],
    hasBash: boolean,
  ): string[] {
    const isToolMode = !this.input.mode || this.input.mode === "execute" || this.input.mode === "learn";
    const hasAsterMcp = Boolean(isToolMode && !this.input.readonly && this.input.asterMemoryMcp);
    const hasBrowserMcp = Boolean(isToolMode && !this.input.readonly && this.input.browserControlMcp);
    const hasExternalMcp = activeExternalMcps.length > 0;
    const hasAnyMcp = hasExternalMcp || hasBrowserMcp || hasAsterMcp;
    const tools = buildPiAllowedTools({ hasBash, hasExternalMcp, hasBrowserMcp, hasAsterMcp });
    return [
      cliPath,
      "--mode",
      "rpc",
      "--provider",
      "aster-local",
      "--model",
      this.input.profile.modelId,
      "--session-id",
      this.sessionId,
      "--session-dir",
      join(this.agentDir, "sessions"),
      "--no-extensions",
      "-e",
      guardPath,
      ...(hasAnyMcp ? ["-e", "builtin:mcp"] : []),
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
      ...(hasAnyMcp ? [] : ["--no-mcp"]),
      "--offline",
      "--no-approve",
      "--tools",
      tools.join(","),
    ];
  }

  private buildPiSpawnEnv(bashPath?: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PI_CODING_AGENT_DIR: this.agentDir,
      PI_OFFLINE: "1",
      PI_TELEMETRY: "0",
      NO_COLOR: "1",
      ASTER_PI_API_KEY: this.input.profile.apiKey,
    };
    delete env.DAEMON_TOKEN;
    for (const key of Object.keys(env)) {
      if (/^ASTER_LLM_KEY_/.test(key)) delete env[key];
    }
    if (!bashPath) return env;
    const bin = dirname(bashPath);
    const pathKeys = Object.keys(env).filter((k) => k.toLowerCase() === "path");
    const pathKey = pathKeys[0] ?? "PATH";
    const currentPath = pathKeys.map((k) => env[k]).find((v) => typeof v === "string" && v.length > 0) ?? "";
    for (const k of pathKeys) delete env[k];
    const sep = process.platform === "win32" ? ";" : ":";
    env[pathKey] = currentPath ? `${bin}${sep}${currentPath}` : bin;
    return env;
  }

  private async launchPiWithRetry(plan: { args: string[]; env: NodeJS.ProcessEnv; version: string }): Promise<void> {
    const primary = primaryPiRuntime();
    const attempts: PiRuntime[] = [primary];
    const alternate = alternatePiRuntime(primary);
    if (alternate) attempts.push(alternate);

    let lastError: Error | undefined;
    for (let index = 0; index < attempts.length; index += 1) {
      const runtime = attempts[index]!;
      try {
        await this.spawnAttempt(runtime, plan);
        this.effectiveRuntime = runtime.label;
        this.ready = true;
        return;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        const runtimeSuspect = this.exitInfo?.code === 0 && !this.sawStdoutRecord;
        await this.killChildForRetry();
        if (!runtimeSuspect || index === attempts.length - 1) throw lastError;
        const next = attempts[index + 1]!;
        console.error(
          `[aster] Pi 运行时自检失败（${runtime.label}：${lastError.message}），改用 ${next.label} 重试一次`,
        );
      }
    }
    throw lastError ?? new Error("Pi 启动失败：没有可用的 node 运行时");
  }

  /** 按指定运行时拉起子进程并做启动自检（get_state 必须在 3s 内应答）。 */
  private async spawnAttempt(
    runtime: PiRuntime,
    plan: { args: string[]; env: NodeJS.ProcessEnv; version: string },
  ): Promise<void> {
    this.resetAttemptState();
    const env: NodeJS.ProcessEnv = { ...plan.env };
    if (runtime.electronAsNode) env.ELECTRON_RUN_AS_NODE = "1";
    else if (isElectronRuntime()) delete env.ELECTRON_RUN_AS_NODE;

    this.child = spawn(runtime.execPath, plan.args, {
      cwd: this.input.cwd,
      env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const child = this.child;

    child.on("error", (error) => {
      this.failAll(`Pi 启动失败：${error.message}`);
    });
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => this.onStdout(chunk));
    child.stdout?.on("error", () => {});
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      this.stderrTail = `${this.stderrTail}${chunk}`.slice(-4000);
    });
    child.stderr?.on("error", () => {});
    // 只计数与记录：stdin 出错/排空都不能改变既有写入与停机逻辑。
    const onStdinError = (error: Error) => {
      this.stdinError = error.message;
    };
    const onStdinDrain = () => {
      this.drainSeen += 1;
    };
    this.stdinWatched = child.stdin ?? undefined;
    this.stdinHandlers = { error: onStdinError, drain: onStdinDrain };
    child.stdin?.on("error", onStdinError);
    child.stdin?.on("drain", onStdinDrain);
    this.childSpawnedAt = Date.now();
    child.on("close", (code, signal) => {
      this.exitInfo = { code, signal };
      this.ready = false;
      this.failAll(
        this.cancelRequested
          ? ""
          : `Pi 进程提前退出（code=${code ?? "null"}${signal ? `, signal=${signal}` : ""}）${this.stderrTail.trim() ? `：${this.redact(this.stderrTail.trim()).slice(-500)}` : ""}（最后一条 stdout 记录: ${this.lastStdoutType || "无"}）`,
      );
    });

    // 启动日志只记录运行环境信息，不含 key。
    console.log(
      `[aster] Pi 启动 pid=${child.pid ?? "?"} execPath=${runtime.execPath} ELECTRON_RUN_AS_NODE=${runtime.electronAsNode ? "1" : "未注入"} pi=${plan.version} session=${this.sessionId} runtime=${runtime.label}`,
    );

    // 自检：3s 内应答即视为运行时正确；进程还活着但更慢时，退回正常启动窗口继续等（不换运行时）。
    const state = await this.request("get_state", {}, RUNTIME_SELF_CHECK_MS).catch(async (error: unknown) => {
      if (this.exitInfo) throw error;
      return this.request("get_state", {}, 20_000 - RUNTIME_SELF_CHECK_MS);
    });
    if (!state.success) {
      throw new Error(`Pi 运行时自检 get_state 无应答（${state.error || runtime.label}）`);
    }
  }

  /** 重试前清掉上一个子进程的状态，避免把旧证据算到新运行时上。 */
  private resetAttemptState(): void {
    this.detachStdinHandlers();
    this.stdoutBuffer = "";
    this.stderrTail = "";
    this.lastStdoutType = "";
    this.sawStdoutRecord = false;
    this.exitInfo = undefined;
    this.child = undefined;
    this.responses.clear();
    this.requestCommands.clear();
    this.attemptStartedAt = Date.now();
    this.promptBytes = 0;
    this.stdinWriteOk = 0;
    this.stdinWriteErr = 0;
    this.stdinWritePending = 0;
    this.writeInstant = "";
    this.drainSeen = 0;
    this.stdinError = "";
    this.recordCount = 0;
    this.jsonParseErrors = 0;
    this.lastRecordId = "";
    this.lastCommand = "";
    this.lastStdoutAt = 0;
    this.steers.reset();
  }

  /** 自检失败后的清理：结束 stdin，必要时终止整棵进程树。 */
  private async killChildForRetry(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    this.ready = false;
    this.detachStdinHandlers();
    if (!child) return;
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    try {
      await terminateChildTree(child, { timeoutMs: 5_000 });
    } catch {
      // 已经退出时忽略
    }
  }

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let index = this.stdoutBuffer.indexOf("\n");
    while (index >= 0) {
      const line = this.stdoutBuffer.slice(0, index).replace(/\r$/, "");
      this.stdoutBuffer = this.stdoutBuffer.slice(index + 1);
      if (line.trim()) this.onRecord(line);
      index = this.stdoutBuffer.indexOf("\n");
    }
    // 单行上限保护：避免异常输出无限增长
    if (this.stdoutBuffer.length > 32 * 1024 * 1024) {
      this.stdoutBuffer = "";
      this.failAll("Pi RPC 单行输出超限，已终止解析");
    }
  }

  private onRecord(line: string): void {
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.jsonParseErrors += 1;
      return;
    }
    const type = typeof record.type === "string" ? record.type : "";
    this.sawStdoutRecord = true;
    this.lastStdoutType = type || "(无 type)";
    this.recordCount += 1;
    this.lastStdoutAt = Date.now();
    if (type === "response") {
      const id = typeof record.id === "string" ? record.id : "";
      this.lastRecordId = id;
      if (id) {
        this.lastCommand = this.requestCommands.get(id) ?? "";
        this.requestCommands.delete(id);
      }
      const waiter = id ? this.responses.get(id) : undefined;
      if (waiter) {
        this.responses.delete(id);
        clearTimeout(waiter.timer);
        waiter.resolve({
          success: record.success === true,
          data: record.data,
          error: typeof record.error === "string" ? record.error : undefined,
        });
      }
      return;
    }
    if (type === "extension_ui_request") {
      this.onExtensionUi(record).catch((error) => {
        console.error(`[aster] Pi 审批应答失败：${error instanceof Error ? error.message : String(error)}`);
      });
      return;
    }
    switch (type) {
      case "message_start": {
        const message = record.message && typeof record.message === "object" ? record.message as Record<string, unknown> : undefined;
        for (const steerId of this.steers.onMessageStart(message)) {
          this.emit({ type: "steer.status", steerId, status: "applied" });
        }
        return;
      }
      case "message_update": {
        const usage = record.usage && typeof record.usage === "object" ? record.usage as Record<string, unknown> : undefined;
        if (usage) this.lastUsage = this.toUsage(usage);
        const update = record.assistantMessageEvent;
        if (update && typeof update === "object") {
          const eventRecord = update as Record<string, unknown>;
          const mapped = mapPiAssistantDeltaEvent(eventRecord.type, eventRecord.delta);
          if (mapped) {
            this.producedOutput = true;
            this.emit({ type: mapped.type, delta: this.redact(mapped.delta) });
          }
        }
        return;
      }
      case "message_end": {
        const message = record.message && typeof record.message === "object" ? record.message as Record<string, unknown> : undefined;
        if (message?.role === "assistant") {
          this.lastAssistant = message;
          const usage = message.usage && typeof message.usage === "object" ? message.usage as Record<string, unknown> : undefined;
          if (usage) this.lastUsage = this.toUsage(usage);
        }
        return;
      }
      case "tool_execution_start": {
        const id = typeof record.toolCallId === "string" ? record.toolCallId : randomUUID();
        const name = typeof record.toolName === "string" ? record.toolName : "tool";
        const args = record.args && typeof record.args === "object" ? record.args as Record<string, unknown> : {};
        this.toolEvents += 1;
        this.producedOutput = true;
        const tool: PiToolActivity = {
          id,
          title: name,
          kind: name,
          status: "running",
          input: this.toolInputSummary(name, args),
          startedAt: Date.now(),
        };
        this.tools.set(id, tool);
        this.emit({ type: "phase", phase: "first_output", at: Date.now() });
        this.emit({ type: "tool.upsert", tool });
        return;
      }
      case "tool_execution_update": {
        const id = typeof record.toolCallId === "string" ? record.toolCallId : "";
        const tool = id ? this.tools.get(id) : undefined;
        if (!tool) return;
        const partial = this.toolOutput(record.partialResult);
        if (partial) {
          tool.output = partial;
          this.emit({ type: "tool.upsert", tool: { ...tool } });
        }
        return;
      }
      case "tool_execution_end": {
        const id = typeof record.toolCallId === "string" ? record.toolCallId : "";
        const tool = id ? this.tools.get(id) : undefined;
        if (!tool) return;
        const isError = record.isError === true;
        const output = this.toolOutput(record.result);
        tool.status = isError ? "failed" : "completed";
        tool.endedAt = Date.now();
        if (output) tool.output = output;
        if (isError) {
          const detail = output || "工具执行失败";
          tool.error = detail.length > 400 ? `${detail.slice(0, 400)}…` : detail;
        }
        this.emit({ type: "tool.upsert", tool: { ...tool } });
        return;
      }
      case "auto_retry_start": {
        this.emit({
          type: "phase",
          phase: "retrying",
          attempt: typeof record.attempt === "number" ? record.attempt : undefined,
          maxAttempts: typeof record.maxAttempts === "number" ? record.maxAttempts : DEFAULT_PI_MAX_RETRIES,
          delayMs: typeof record.delayMs === "number" ? record.delayMs : undefined,
          errorMessage: typeof record.errorMessage === "string" ? this.redact(record.errorMessage) : undefined,
          at: Date.now(),
        });
        return;
      }
      case "agent_settled": {
        for (const steerId of this.steers.drainUnapplied()) {
          this.emit({ type: "steer.status", steerId, status: "failed", error: "当前回复在引导注入前已结束" });
        }
        this.settled = true;
        for (const waiter of this.settleWaiters.splice(0)) waiter();
        return;
      }
      default:
        return;
    }
  }

  private toUsage(usage: Record<string, unknown>): PiRunResult["usage"] {
    const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
    const cost = usage.cost && typeof usage.cost === "object" ? usage.cost as Record<string, unknown> : undefined;
    return {
      inputTokens: num(usage.input),
      outputTokens: num(usage.output),
      totalTokens: num(usage.totalTokens) ?? num(usage.total),
      costUsd: cost ? num(cost.total) : undefined,
    };
  }

  private toolInputSummary(name: string, args: Record<string, unknown>): string {
    const keys = name === "bash" || name === "powershell"
      ? ["command", "cwd"]
      : ["path", "pattern", "query", "url"];
    const parts: string[] = [];
    for (const key of keys) {
      const value = args[key];
      if (typeof value === "string" && value) {
        parts.push(key === "command" ? this.redact(value).slice(0, 800) : value.slice(0, 400));
      }
    }
    if (name === "write" && typeof args.content === "string") parts.push(`(${args.content.length} 字符)`);
    return parts.length > 0 ? parts.join("\n").slice(0, 2000) : "";
  }

  private toolOutput(result: unknown): string | undefined {
    if (!result || typeof result !== "object") return undefined;
    const content = (result as Record<string, unknown>).content;
    if (!Array.isArray(content)) return undefined;
    const texts: string[] = [];
    for (const block of content) {
      if (block && typeof block === "object" && typeof (block as Record<string, unknown>).text === "string") {
        texts.push((block as Record<string, unknown>).text as string);
      }
    }
    const joined = texts.join("\n");
    return joined ? this.redact(trimOversizedToolOutput(joined, { toolCallId: this.input.turnId })) : undefined;
  }

  private async onExtensionUi(record: Record<string, unknown>): Promise<void> {
    if (record.method !== "confirm") return;
    const id = typeof record.id === "string" ? record.id : "";
    if (!id) return;
    const parsed = this.parseApprovalMessage(typeof record.message === "string" ? record.message : "");
    if (!parsed) {
      this.respondConfirm(id, false);
      return;
    }
    const tool = this.tools.get(parsed.toolCallId);
    const toolName = parsed.toolName || tool?.kind || "tool";
    const workspace = this.input.cwd;
    const policy = evaluatePiToolPolicy({
      mode: this.input.mode,
      readonly: this.input.readonly,
      workspace,
      toolName,
      input: parsed.input,
    });
    if (policy.action === "deny") {
      this.respondConfirm(id, false);
      this.emitDeniedTool(tool, policy.reason);
      return;
    }
    if (policy.action === "allow") {
      this.respondConfirm(id, true);
      return;
    }
    const payload = this.buildPiApprovalPayload(toolName, parsed.input, workspace, policy);
    await this.requestPiApproval(id, parsed.toolCallId, tool, workspace, payload);
  }

  private buildPiApprovalPayload(
    toolName: string,
    input: Record<string, unknown>,
    workspace: string,
    policy: Extract<PiToolPolicyDecision, { action: "ask" }>,
  ): { tool: string; summary: string; argsDigest?: string; operation: PiApprovalDescriptor } {
    const { readOnly, isShell, isConnector, pathInfo, shellReason } = policy;
    if (isConnector) {
      const normalizedTool = toolName.startsWith("mcp__aster__") ? toolName.slice("mcp__aster__".length) : toolName;
      const mappedCTool = isDocumentTool(normalizedTool) || normalizedTool === "memory_search" || normalizedTool === "memory_propose" || normalizedTool === "list_bots" || normalizedTool === "manage_room" || normalizedTool === "create_bot" || normalizedTool === "ask_model"
        ? normalizedTool
        : undefined;
      if (mappedCTool) {
        const cleanArgs = Object.fromEntries(
          Object.entries(input).filter(([, value]) => value !== undefined),
        );
        const descriptor = cToolDescriptor(mappedCTool, cleanArgs);
        return {
          tool: mappedCTool,
          summary: cToolSummary(mappedCTool, cleanArgs),
          argsDigest: sha256Hex(stableStringify(cleanArgs)),
          operation: {
            kind: descriptor.kind,
            engineKind: descriptor.engineKind,
            ...(descriptor.rawPath ? { rawPath: descriptor.rawPath } : {}),
            verified: descriptor.verified,
            reusable: descriptor.reusable,
            ...(descriptor.reason ? { reason: descriptor.reason } : {}),
          },
        };
      }
      if (toolName === "mcp__aster_browser__browser_control" || toolName === "browser_control") {
        const action = typeof input.action === "string" && input.action.trim() ? input.action.trim() : "operate";
        const rawUrl = typeof input.url === "string" && input.url.trim() ? input.url.trim() : undefined;
        return {
          tool: toolName,
          summary: `受控浏览器 · ${action}${rawUrl ? ` ${rawUrl}` : ""}`.slice(0, 500),
          operation: {
            kind: "other",
            engineKind: "browser_control",
            ...(rawUrl ? { rawPath: rawUrl } : {}),
            verified: false,
            reusable: false,
            reason: "受控浏览器工具受计算机与域名权限策略约束，不支持路径复用授权",
          },
        };
      }
      return {
        tool: toolName,
        summary: `Pi 请求调用外部插件工具：${toolName}`.slice(0, 500),
        operation: {
          kind: "other",
          engineKind: toolName,
          verified: false,
          reusable: false,
          reason: "外部 MCP 工具按插件权限确认，不支持路径复用授权",
        },
      };
    }
    const checkedEdit = (toolName === "edit" || toolName === "write") && pathInfo?.ok
      ? inspectPermissionPath(workspace, workspace, input.path, { allowMissing: toolName === "write" })
      : undefined;
    const pathMeta = checkedEdit?.ok
      ? { path: checkedEdit.realPath, pathKey: checkedEdit.pathKey }
      : pathInfo?.ok ? { path: pathInfo.path, pathKey: pathInfo.path.toLowerCase() } : {};
    return {
      tool: isShell ? "shell" : (readOnly ? "read" : "edit"),
      summary: this.approvalSummary(toolName, input, pathInfo),
      operation: {
        kind: isShell ? "shell" : readOnly ? "read" : "edit",
        engineKind: toolName,
        ...pathMeta,
        ...(typeof input.command === "string" ? { command: this.redact(input.command).slice(0, 1000) } : {}),
        ...(typeof input.cwd === "string" ? { cwd: input.cwd.slice(0, 2000) } : {}),
        pathPlatform: process.platform,
        verified: checkedEdit?.ok === true || (readOnly && Boolean(pathInfo?.ok)),
        reusable: false,
        ...(policy.scriptPath ? { scriptPath: policy.scriptPath } : {}),
        ...(policy.scriptSha256 ? { scriptSha256: policy.scriptSha256 } : {}),
        ...(shellReason ? { reason: shellReason } : {}),
      },
    };
  }

  private requestPiApproval(
    confirmId: string,
    toolCallId: string | undefined,
    tool: PiToolActivity | undefined,
    workspace: string,
    payload: { tool: string; summary: string; argsDigest?: string; operation: PiApprovalDescriptor },
  ): Promise<void> {
    const requestId = `pi-${randomUUID()}`;
    const expiresAt = Date.now() + APPROVAL_TTL_MS;
    return new Promise<void>((resolvePromise) => {
      const timer = setTimeout(() => {
        this.permissions.delete(requestId);
        this.respondConfirm(confirmId, false);
        resolvePromise();
      }, APPROVAL_TTL_MS);
      timer.unref();
      this.permissions.set(requestId, {
        turnId: this.input.turnId,
        ...(toolCallId ? { toolCallId } : {}),
        expiresAt,
        resolve: (allowed) => {
          clearTimeout(timer);
          if (allowed && !verifyScriptHashUnchanged(payload.operation.scriptPath, payload.operation.scriptSha256)) {
            this.respondConfirm(confirmId, false);
            if (tool) this.emitDeniedTool(tool, "脚本正文在审批后发生变化，已阻止执行");
            resolvePromise();
            return;
          }
          this.respondConfirm(confirmId, allowed);
          if (!allowed && tool) this.emitDeniedTool(tool, "用户在 Aster 中拒绝了该工具调用");
          resolvePromise();
        },
        timer,
      });
      this.hooks.onPermission({
        requestId,
        turnId: this.input.turnId,
        tool: payload.tool,
        summary: payload.summary,
        options: [
          { id: "allow", name: "允许本次", kind: "allow_once" },
          { id: "deny", name: "拒绝", kind: "reject_once" },
        ],
        ...(toolCallId ? { toolCallId } : {}),
        ...(payload.argsDigest ? { argsDigest: payload.argsDigest } : {}),
        expiresAt,
        operation: payload.operation,
        workspace,
      });
    });
  }

  private parseApprovalMessage(message: string):
    | { toolCallId: string; toolName: string; input: Record<string, unknown> }
    | undefined {
    const prefix = "ASTER_TOOL_APPROVAL:";
    if (!message.startsWith(prefix)) return undefined;
    try {
      const parsed = JSON.parse(message.slice(prefix.length)) as Record<string, unknown>;
      return {
        toolCallId: typeof parsed.toolCallId === "string" ? parsed.toolCallId : "",
        toolName: typeof parsed.toolName === "string" ? parsed.toolName : "",
        input: parsed.input && typeof parsed.input === "object" ? parsed.input as Record<string, unknown> : {},
      };
    } catch {
      return undefined;
    }
  }

  private approvalSummary(
    toolName: string,
    input: Record<string, unknown>,
    pathInfo: { ok: true; path: string } | { ok: false; reason: string } | undefined,
  ): string {
    if (toolName === "bash" || toolName === "powershell") {
      const command = typeof input.command === "string" ? this.redact(input.command) : "";
      return `Pi 请求执行命令（${toolName}）：${command || "(无命令文本)"}`.slice(0, 500);
    }
    const target = pathInfo && pathInfo.ok ? pathInfo.path : (typeof input.path === "string" ? input.path : "");
    if (toolName === "write") return `Pi 请求写入文件：${target}`.slice(0, 500);
    if (toolName === "edit") return `Pi 请求修改文件：${target}`.slice(0, 500);
    return `Pi 请求访问项目外路径（${toolName}）：${target || (pathInfo && !pathInfo.ok ? pathInfo.reason : "")}`.slice(0, 500);
  }

  private emitDeniedTool(tool: PiToolActivity | undefined, reason: string): void {
    if (!tool) return;
    tool.status = "failed";
    tool.endedAt = Date.now();
    tool.error = reason;
    this.emit({ type: "tool.upsert", tool: { ...tool } });
  }

  private respondConfirm(id: string, confirmed: boolean): void {
    this.write({ type: "extension_ui_response", id, confirmed });
  }

  private write(payload: Record<string, unknown>): void {
    const stdin = this.child?.stdin;
    const line = `${JSON.stringify(payload)}\n`;
    const isPrompt = payload.type === "prompt";
    if (isPrompt) {
      this.promptBytes = Buffer.byteLength(line, "utf8");
      this.writeInstant = stdin ? `destroyed=${stdin.destroyed} ended=${stdin.writableEnded}` : "无 stdin";
      // 只统计 prompt 这次写入，避免被 get_state 的写入混淆。
      this.stdinWriteOk = 0;
      this.stdinWriteErr = 0;
      this.stdinWritePending = 0;
    }
    if (typeof payload.id === "string" && typeof payload.type === "string" && payload.type !== "extension_ui_response") {
      this.requestCommands.set(payload.id, payload.type);
    }
    if (!stdin || stdin.destroyed) {
      // 没有可写流：prompt 直接记为写入失败，避免「字节数>0」被读成已送达。
      if (isPrompt) this.stdinWriteErr += 1;
      return;
    }
    if (isPrompt) this.stdinWritePending += 1;
    stdin.write(line, (error?: Error | null) => {
      if (!isPrompt) return;
      this.stdinWritePending = Math.max(0, this.stdinWritePending - 1);
      if (error) {
        this.stdinWriteErr += 1;
        this.stdinError = error.message;
      } else {
        this.stdinWriteOk += 1;
      }
    });
  }

  /** 摘除上一轮 attempt 的 stdin 监听，避免重试时旧流迟到事件污染计数。 */
  private detachStdinHandlers(): void {
    const stream = this.stdinWatched; const handlers = this.stdinHandlers;
    this.stdinWatched = undefined; this.stdinHandlers = undefined;
    if (stream && handlers) { stream.off("error", handlers.error); stream.off("drain", handlers.drain); }
  }
  /** 会话文件快照：jsonl 数量与「spawn 之后是否出现/更新过 jsonl」成对给出。 */
  private fileSnapshot(): { jsonlCount: number; jsonlNewSinceSpawn: boolean; authLockExists: boolean } {
    let jsonlCount = 0;
    let jsonlNewSinceSpawn = false;
    let authLockExists = false;
    if (this.agentDir) {
      try {
        const sessionDir = join(this.agentDir, "sessions");
        const entries = readdirSync(sessionDir).filter((name) => name.endsWith(".jsonl"));
        jsonlCount = entries.length;
        jsonlNewSinceSpawn = entries.some((name) => {
          try {
            return statSync(join(sessionDir, name)).mtimeMs >= this.childSpawnedAt;
          } catch {
            return false;
          }
        });
      } catch {
        jsonlCount = 0;
      }
      try {
        authLockExists = existsSync(join(this.agentDir, "auth.json.lock"));
      } catch {
        authLockExists = false;
      }
    }
    return { jsonlCount, jsonlNewSinceSpawn, authLockExists };
  }

  /** 超时/失败留证：stdin / stdout / 会话文件三组采样 + stderr + 进程状态，全部脱敏。 */
  private diagnostics(): string {
    const parts: string[] = [];
    const stdin = this.child?.stdin;
    const stdinState = stdin
      ? `destroyed=${stdin.destroyed} ended=${stdin.writableEnded} writableLength=${stdin.writableLength}`
      : "无 stdin";
    parts.push(
      `stdin: promptBytes=${this.promptBytes}（仅表示尝试写入，不代表 pi 已处理）writeOk=${this.stdinWriteOk} writeErr=${this.stdinWriteErr} pending=${this.stdinWritePending}（三者只统计 prompt 这次写入）drain=${this.drainSeen} ${stdinState} 写入时 ${this.writeInstant || "未写入"} err=${this.stdinError ? tailBytes(this.redact(this.stdinError), 200) : "(无)"}`,
    );
    const sinceStdout = this.lastStdoutAt ? Date.now() - this.lastStdoutAt : Date.now() - (this.attemptStartedAt || Date.now());
    const bufferTail = tailBytes(this.redact(this.stdoutBuffer), 200).trim();
    parts.push(
      `stdout: records=${this.recordCount} lastId=${this.lastRecordId || "无"} lastCommand=${this.lastCommand || "无"} 距上次=${sinceStdout}ms buffer=${this.stdoutBuffer.length} parseErrors=${this.jsonParseErrors} tail=${bufferTail || "(空)"}`,
    );
    const files = this.fileSnapshot();
    parts.push(
      `文件: jsonlCount=${files.jsonlCount} jsonlNewSinceSpawn=${files.jsonlNewSinceSpawn ? "true" : "false"} authLock=${files.authLockExists ? "存在" : "无"}`,
    );
    const stderr = tailBytes(this.redact(this.stderrTail), STDERR_TAIL_BYTES).trim();
    parts.push(`stderr: ${stderr || "(空)"}`);
    parts.push(`最后一条 stdout 记录: ${this.lastStdoutType || "无"}`);
    if (this.exitInfo) {
      parts.push(`进程已退出 code=${this.exitInfo.code ?? "null"}${this.exitInfo.signal ? ` signal=${this.exitInfo.signal}` : ""}`);
    }
    if (this.effectiveRuntime) parts.push(`运行时: ${this.effectiveRuntime}`);
    return parts.join("；");
  }

  private request(
    command: string,
    body: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<{ success: boolean; data?: unknown; error?: string }> {
    const id = `r${this.nextId++}`;
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.responses.delete(id);
        reject(new Error(`Pi 命令 ${command} 超时（${timeoutMs}ms；${this.diagnostics()}）`));
      }, timeoutMs);
      timer.unref();
      this.responses.set(id, {
        resolve: (payload) => {
          clearTimeout(timer);
          resolvePromise(payload);
        },
        timer,
      });
      this.write({ id, type: command, ...body });
    });
  }

  private waitSettled(timeoutMs: number): Promise<void> {
    if (this.settled) return Promise.resolve(undefined);
    return new Promise((resolvePromise) => {
      const waiter = () => {
        clearTimeout(timer);
        resolvePromise(undefined);
      };
      const timer = setTimeout(() => {
        this.settleWaiters = this.settleWaiters.filter((item) => item !== waiter);
        resolvePromise(undefined);
      }, timeoutMs);
      timer.unref();
      this.settleWaiters.push(waiter);
    });
  }

  private failAll(message: string): void {
    for (const steerId of this.steers.drainUnapplied()) {
      this.emit({ type: "steer.status", steerId, status: "failed", error: message || "当前回复已终止，引导未能生效" });
    }
    for (const [requestId, permission] of this.permissions) {
      clearTimeout(permission.timer);
      this.permissions.delete(requestId);
      permission.resolve(false);
    }
    for (const waiter of this.responses.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve({ success: false, error: message });
    }
    this.responses.clear();
    for (const waiter of this.settleWaiters.splice(0)) waiter();
  }

  /** 运行一轮：支持短暂故障最多 20 次重试，以及因 maxTokens 截断自动续写。 */
  async run(): Promise<PiRunResult> {
    for (let attempt = 1; attempt <= DEFAULT_PI_MAX_RETRIES; attempt += 1) {
      this.disposed = false;
      this.settled = false;
      this.lastAssistant = undefined;
      this.lastUsage = undefined;
      const result = await this.runOnce();
      const canRetry = result.status === "failed"
        && !this.cancelRequested
        && this.toolEvents === 0
        && !this.producedOutput
        && attempt < DEFAULT_PI_MAX_RETRIES
        && isRetryablePiError(result.error);
      if (!canRetry) return result;
      const delayMs = Math.min(15_000, Math.round(1000 * (1.35 ** (attempt - 1))));
      this.emit({
        type: "phase",
        phase: "retrying",
        attempt,
        maxAttempts: DEFAULT_PI_MAX_RETRIES,
        delayMs,
        errorMessage: result.error,
        at: Date.now(),
      });
      await new Promise<void>((resolvePromise) => {
        const finish = () => {
          clearTimeout(timer);
          this.retrySleepCancel = undefined;
          resolvePromise();
        };
        const timer = setTimeout(finish, delayMs);
        timer.unref();
        this.retrySleepCancel = finish;
      });
      if (this.cancelRequested) {
        return {
          status: "cancelled",
          stopReason: "cancelled",
          failureClass: "after_accept",
          promptSubmitted: this.promptSubmitted,
          producedOutput: this.producedOutput,
          toolEvents: this.toolEvents,
          sessionId: this.sessionId,
        };
      }
    }
    return {
      status: "failed",
      error: `Pi 连续重试 ${DEFAULT_PI_MAX_RETRIES} 次仍未成功`,
      failureClass: "after_accept",
      promptSubmitted: this.promptSubmitted,
      producedOutput: this.producedOutput,
      toolEvents: this.toolEvents,
    };
  }

  private async runOnce(): Promise<PiRunResult> {
    try {
      await this.start();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.dispose().catch(() => {});
      return {
        status: "failed",
        error: `Pi 启动失败：${message}`,
        failureClass: "before_accept",
        promptSubmitted: false,
        producedOutput: false,
        toolEvents: 0,
      };
    }

    const submitPrompt = async (messageText: string, includeImages: boolean) => {
      this.emit({ type: "phase", phase: "prompt_sent", at: Date.now() });
      const payload: Record<string, unknown> = { message: messageText };
      if (includeImages && this.input.images?.length && this.input.profile.supportsVision) {
        payload.images = this.input.images;
      }
      return this.request("prompt", payload, resolvePromptAckTimeoutMs());
    };

    let promptResponse: { success: boolean; data?: unknown; error?: string };
    try {
      promptResponse = await submitPrompt(this.input.prompt, true);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      await this.dispose().catch(() => {});
      return {
        status: "failed",
        error: `Pi 提示词提交失败：${detail}`,
        failureClass: "before_accept",
        promptSubmitted: false,
        producedOutput: false,
        toolEvents: 0,
      };
    }
    if (!promptResponse.success) {
      const reason = this.redact(promptResponse.error ?? "未知原因");
      const snapshot = this.diagnostics();
      await this.dispose().catch(() => {});
      return {
        status: "failed",
        error: `Pi 拒绝提示词：${reason}（${snapshot}）`,
        failureClass: "before_accept",
        promptSubmitted: false,
        producedOutput: false,
        toolEvents: 0,
      };
    }
    const disposition = promptResponse.data && typeof promptResponse.data === "object"
      ? (promptResponse.data as Record<string, unknown>).disposition
      : undefined;
    this.promptSubmitted = true;
    if (disposition !== undefined && disposition !== "started") {
      await this.dispose().catch(() => {});
      return {
        status: "failed",
        error: `Pi 提示词未被当前轮执行（disposition=${String(disposition)}）`,
        failureClass: "before_accept",
        promptSubmitted: false,
        producedOutput: this.producedOutput,
        toolEvents: this.toolEvents,
      };
    }

    await waitSettledWithWatchdog({ waitSettledSlice: (ms) => this.waitSettled(ms), isSettled: () => this.settled, isCancelled: () => this.cancelRequested, getLastActivityAt: () => this.lastStdoutAt || this.attemptStartedAt, getPid: () => this.child?.pid, onStall: () => this.dispose() });
    let accumulatedUsage = this.lastUsage;
    let continuations = 0;
    while (
      !this.cancelRequested
      && this.settled
      && this.lastAssistant
      && isTruncatedStopReason(this.lastAssistant.stopReason)
      && continuations < MAX_OUTPUT_CONTINUATIONS
    ) {
      continuations += 1;
      this.settled = false;
      this.lastAssistant = undefined;
      this.lastUsage = undefined;
      this.emit({ type: "thought.delta", delta: "\n（内容达到单次输出上限，正在自动续写剩余部分…）\n" });
      try {
        const cont = await submitPrompt(OUTPUT_CONTINUATION_PROMPT, false);
        if (!cont.success) break;
      } catch {
        break;
      }
      await waitSettledWithWatchdog({ waitSettledSlice: (ms) => this.waitSettled(ms), isSettled: () => this.settled, isCancelled: () => this.cancelRequested, getLastActivityAt: () => this.lastStdoutAt || this.attemptStartedAt, getPid: () => this.child?.pid, onStall: () => this.dispose() });
      accumulatedUsage = mergePiUsage(accumulatedUsage, this.lastUsage);
    }
    if (continuations > 0) this.lastUsage = accumulatedUsage;

    if (!this.settled) {
      await this.dispose().catch(() => {});
      return {
        status: "failed",
        error: this.cancelRequested
          ? "Pi 轮次在停止宽限期内未确认结束"
          : `Pi 轮次超过 ${Math.round(PROMPT_TIMEOUT_MS / 60000)} 分钟未结束，已终止进程树`,
        failureClass: this.cancelRequested ? "after_accept" : "unknown",
        promptSubmitted: this.promptSubmitted,
        producedOutput: this.producedOutput,
        toolEvents: this.toolEvents,
        ...(this.lastUsage ? { usage: this.lastUsage } : {}),
      };
    }

    const aborted = this.cancelRequested;
    const assistant = this.lastAssistant;
    const stopReason = assistant && typeof assistant.stopReason === "string" ? assistant.stopReason : undefined;
    const errorMessage = assistant && typeof assistant.errorMessage === "string"
      ? this.redact(assistant.errorMessage)
      : undefined;
    await this.dispose().catch(() => {});

    if (aborted || stopReason === "aborted") {
      return {
        status: "cancelled",
        stopReason: "cancelled",
        failureClass: "after_accept",
        promptSubmitted: this.promptSubmitted,
        producedOutput: this.producedOutput,
        toolEvents: this.toolEvents,
        ...(this.lastUsage ? { usage: this.lastUsage } : {}),
        sessionId: this.sessionId,
      };
    }
    if (stopReason === "error" || errorMessage) {
      return {
        status: "failed",
        stopReason: stopReason ?? "error",
        error: errorMessage ?? "Pi 上游返回错误",
        failureClass: "after_accept",
        promptSubmitted: this.promptSubmitted,
        producedOutput: this.producedOutput,
        toolEvents: this.toolEvents,
        ...(this.lastUsage ? { usage: this.lastUsage } : {}),
        sessionId: this.sessionId,
      };
    }
    return {
      status: "completed",
      stopReason: stopReason ?? "end_turn",
      failureClass: "after_accept",
      promptSubmitted: this.promptSubmitted,
      producedOutput: this.producedOutput,
      toolEvents: this.toolEvents,
      ...(this.lastUsage ? { usage: this.lastUsage } : {}),
      sessionId: this.sessionId,
    };
  }

  /** 在运行中的 Pi 会话里注入实时引导（当前工具调用后、下次模型请求前生效）。 */
  async steerTurn(steerId: string, rawText: string): Promise<{ ok: boolean; error?: string }> {
    if (!this.isBusy() || this.cancelRequested || this.settled || !this.child || this.exitInfo) {
      const error = "当前回复已结束或未在运行，无法注入实时引导";
      this.emit({ type: "steer.status", steerId, status: "failed", error });
      return { ok: false, error };
    }
    const text = this.steers.register(steerId, rawText);
    if (!text) {
      this.steers.markRejected(steerId);
      const error = "引导内容不能为空";
      this.emit({ type: "steer.status", steerId, status: "failed", error });
      return { ok: false, error };
    }
    try {
      const res = await this.request("steer", { message: text }, 10_000);
      if (!res.success) {
        this.steers.markRejected(steerId);
        const error = this.redact(res.error ?? "Pi 拒绝接收实时引导");
        this.emit({ type: "steer.status", steerId, status: "failed", error });
        return { ok: false, error };
      }
      this.steers.markSubmitted(steerId);
      this.emit({ type: "steer.status", steerId, status: "submitted" });
      return { ok: true };
    } catch (err) {
      this.steers.markRejected(steerId);
      const error = this.redact(err instanceof Error ? err.message : String(err));
      this.emit({ type: "steer.status", steerId, status: "failed", error });
      return { ok: false, error };
    }
  }

  /** 停止本轮：先解锁审批，再 abort；有界等待后强杀进程树。 */
  async cancelTurn(_turnId?: string): Promise<void> {
    this.cancelRequested = true;
    this.retrySleepCancel?.();
    for (const [requestId, permission] of this.permissions) {
      clearTimeout(permission.timer);
      this.permissions.delete(requestId);
      permission.resolve(false);
    }
    if (this.child && !this.exitInfo) {
      this.write({ type: "abort" });
      await this.waitSettled(ABORT_GRACE_MS);
    }
    await this.dispose();
  }

  cancelPermission(requestId: string, _reason: string, expectedTurnId?: string): boolean {
    const permission = this.permissions.get(requestId);
    if (!permission) return false;
    if (expectedTurnId && permission.turnId !== expectedTurnId) return false;
    this.permissions.delete(requestId);
    permission.resolve(false);
    return true;
  }

  /** 处理 Worker 发回的审批应答；校验语义与 ACP 通道一致。 */
  answerPermission(
    requestId: string,
    optionId: string | undefined,
    decision: "allow" | "always" | "deny" | undefined,
    binding: { turnId?: string; toolCallId?: string; expiresAt?: number },
  ): "answered" | "not_found" | "mismatch" | "expired" {
    const permission = this.permissions.get(requestId);
    if (!permission) return "not_found";
    if (!binding.turnId || binding.turnId !== permission.turnId) return "mismatch";
    // toolCallId 必须双方严格一致：本地有值而远端缺失（或相反）都拒绝。
    if ((binding.toolCallId ?? "") !== (permission.toolCallId ?? "")) return "mismatch";
    if (typeof binding.expiresAt !== "number" || !Number.isFinite(binding.expiresAt)) return "mismatch";
    const effectiveExpiry = Math.min(permission.expiresAt, binding.expiresAt);
    if (Date.now() >= effectiveExpiry) {
      this.permissions.delete(requestId);
      permission.resolve(false);
      return "expired";
    }
    if (!decision) return "mismatch";
    if (decision === "deny") {
      if (optionId !== undefined && optionId !== "deny") return "mismatch";
    } else if (optionId !== undefined && optionId !== "allow") {
      return "mismatch";
    }
    this.permissions.delete(requestId);
    permission.resolve(decision === "allow" || decision === "always");
    return "answered";
  }

  isTainted(): boolean {
    return this.tainted;
  }

  /** 有序停机：关闭 stdin 等自行退出；超时或异常后终止整棵进程树。 */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.detachStdinHandlers();
    for (const [requestId, permission] of this.permissions) {
      clearTimeout(permission.timer);
      this.permissions.delete(requestId);
      permission.resolve(false);
    }
    const child = this.child;
    if (!child || this.exitInfo) return;
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    const closed = await new Promise<boolean>((resolvePromise) => {
      if (this.exitInfo) return resolvePromise(true);
      const timer = setTimeout(() => resolvePromise(false), EXIT_WAIT_MS);
      timer.unref();
      child.once("close", () => {
        clearTimeout(timer);
        resolvePromise(true);
      });
    });
    if (closed) return;
    try {
      await terminateChildTree(child, { timeoutMs: 10_000 });
    } catch (error) {
      this.tainted = true;
      throw error instanceof Error ? error : new Error(String(error));
    }
  }
}

/** 清理本机 Pi 会话目录（仅用于测试/交付清理，默认保留以延续上下文）。 */
export async function removePiSessions(): Promise<void> {
  const root = join(piStateRoot(), "sessions");
  try {
    for (const entry of readdirSync(root)) {
      await rm(join(root, entry), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  } catch {
    // 目录不存在时忽略
  }
}
