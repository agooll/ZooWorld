import { executeDocument, documentTitles } from "./document-tools.ts";
import { isDocumentTool } from "../../../packages/protocol/src/index.ts";
/**
 * C1/C2 本机工具通道：逐轮独立 ACP 进程 + 随机 capability + 回环 HTTP 网关。
 *
 * 设计边界：
 * - cap 只通过进程级引擎配置传给白名单 launcher；不写日志、不写 DB、不出现在命令行。
 * - 网关只绑定 127.0.0.1，校验 cap -> turn/session/进程代次；模型参数中的身份字段一律拒绝。
 * - 每轮结束、取消、超时、连接断开、MCP 心跳失效都先撤销 cap，再收敛进程与终态。
 * - 工具未实际执行时必须返回明确错误；网关从不自动重发业务请求。
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { appendFileSync, existsSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CToolName, CloudToDaemon, DaemonToCloud, ToolActivity } from "../../../packages/protocol/src/index.ts";
import { isPiSupportedCTool, isValidCToolName } from "../../../packages/protocol/src/index.ts";
import { isValidBrowserArgs, type BrowserControlArgs } from "./controlled-browser.ts";

const SERVER_DIR = fileURLToPath(new URL("./c-tools/", import.meta.url));
const MCP_SERVER = join(SERVER_DIR, "mcp-server.mjs");
const BROWSER_MCP_SERVER = join(SERVER_DIR, "browser-mcp-server.mjs");
const MCP_LAUNCHER = join(SERVER_DIR, "mcp-launcher.mjs");
export const C_MCP_SERVER_NAME = "aster";

export const C_TOOL_LIMITS = {
  settleMs: 250,
  readyTimeoutMs: 5_000,
  resultTimeoutMs: 45_000,
  heartbeatTimeoutMs: 6_000,
  maxBodyBytes: 64 * 1024,
  maxArgsBytes: 16 * 1024,
} as const;

export type CToolError = { ok: false; code: string; error: string };
export type CToolResult = { ok: true; result: unknown } | CToolError;

export interface CToolMcpEntry {
  type: "local";
  command: string[];
  environment: Record<string, string>;
  codemode: false;
}

export interface CToolTurnHandle {
  entry: CToolMcpEntry;
  toolNames: CToolName[];
  /** 等本进程的 MCP 完成 tools/list 并经过经验 settle；失败必须终止本轮而不是自动重发。 */
  waitReady: () => Promise<void>;
  attachSession: (sessionId: string) => void;
  revoke: (reason: string) => void;
}

type PendingTool = {
  binding: Binding;
  requestId: string;
  timer: ReturnType<typeof setTimeout>;
  settle: (result: CToolResult) => void;
};

type Binding = {
  cap: string;
  capDigest: string;
  turnId: string;
  toolNames: CToolName[];
  state: "active" | "revoked";
  reason?: string;
  sessionId?: string;
  toolsListAt?: number;
  readyAt?: number;
  lastHeartbeatAt?: number;
  allowBoundSessionFallback?: boolean;
  allowAnyToolSessionFallback?: boolean;
  deferReady?: boolean;
  readySettled: boolean;
  readyPromise: Promise<void>;
  resolveReady: () => void;
  rejectReady: (error: Error) => void;
  readyTimer?: ReturnType<typeof setTimeout>;
  settleTimer?: ReturnType<typeof setTimeout>;
  pending: Map<string, PendingTool>;
  createdAt: number;
  revokedAt?: number;
};

export interface CToolRuntimeOptions {
  /** 把工具调用帧发到本轮连接；返回 false 表示连接已不可用。 */
  onToolCall: (turnId: string, message: Extract<DaemonToCloud, { type: "tool.call" }>) => boolean;
  /** 工具活动只发送脱敏摘要，不发送参数或记忆原文。 */
  onToolEvent: (turnId: string, tool: ToolActivity) => void;
  /** P2.3：在 Daemon 本机隔离 Context 中执行已批准的受控浏览器操作。 */
  executeBrowserAction?: (turnId: string, args: BrowserControlArgs) => Promise<CToolResult>;
  /** 当单轮 capability 撤销时同步清理对应受控浏览器会话。 */
  onBindingRevoked?: (turnId: string, reason: string) => void;
  /** 仅测试/证据使用；产品默认不写。 */
  eventLog?: string;
  settleMs?: number;
  readyTimeoutMs?: number;
  resultTimeoutMs?: number;
  heartbeatTimeoutMs?: number;
  maxBodyBytes?: number;
}

function capDigest(cap: string): string {
  return createHash("sha256").update(cap).digest("hex").slice(0, 16);
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function jsonReply(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent || res.destroyed) return;
  if (status === 204 || payload === undefined) {
    res.writeHead(status, { "cache-control": "no-store" });
    res.end();
    return;
  }
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

function hasIdentityArgument(args: Record<string, unknown>): string | undefined {
  return ["botId", "threadId", "roomId", "parentTurnId", "turnId", "sessionId"]
    .find((key) => Object.prototype.hasOwnProperty.call(args, key));
}

function toolTitle(tool: CToolName): string {
  if (isDocumentTool(tool)) return documentTitles[tool];
  return tool === "memory_search" ? "记忆搜索"
    : tool === "memory_propose" ? "记忆保存"
    : tool === "browser_control" ? "受控浏览器"
    : tool === "read_handoff" ? "分段读取群交接"
    : tool === "list_bots" ? "查看伙伴与群聊"
    : tool === "manage_room" ? "创建或管理群聊"
    : tool === "create_bot" ? "创建新伙伴"
    : tool === "delete_bot" ? "删除伙伴"
    : tool === "ask_model" ? "跨模型独立复核"
    : tool === "ask_user" ? "向用户提问"
    : tool === "check_back" ? "预约延时回查"
    : tool === "wait_until" ? "条件监听"
    : tool === "schedule_routine" ? "定时任务管理"
    : tool === "todo_update" ? "推进清单"
    : tool === "manage_skill" ? "技能管理"
    : "机器人提问";
}

function toolEventOutput(tool: CToolName, result: unknown): string {
  const record = result && typeof result === "object" && !Array.isArray(result)
    ? result as Record<string, unknown>
    : {};
  if (isDocumentTool(tool)) return String(record.name ?? record.source ?? documentTitles[tool]);
  if (tool === "list_bots") {
    const botCount = Array.isArray(record.bots) ? record.bots.length : 0;
    const roomCount = Array.isArray(record.rooms) ? record.rooms.length : 0;
    return `返回 ${botCount} 个伙伴、${roomCount} 个群聊`;
  }
  if (tool === "manage_room") {
    return typeof record.summary === "string" && record.summary ? record.summary.slice(0, 160) : "群聊设置已更新";
  }
  if (tool === "create_bot" || tool === "delete_bot") {
    return typeof record.summary === "string" && record.summary ? record.summary.slice(0, 160) : toolTitle(tool);
  }
  if (tool === "ask_model") {
    const base = typeof record.summary === "string" && record.summary ? record.summary.slice(0, 140) : toolTitle(tool);
    const tid = typeof record.childThreadId === "string" ? record.childThreadId : "";
    return tid ? `${base} [子会话:${tid}]` : base;
  }
  if (tool === "ask_user") {
    const answerText = typeof record.answerText === "string" && record.answerText ? record.answerText.slice(0, 120) : "已收到用户回复";
    return `用户选择：${answerText}`;
  }
  if (tool === "check_back") return record.cancelled ? `已取消回查 ${String(record.cancelled)}` : "已安排定时回查唤醒";
  if (tool === "wait_until") return record.cancelled ? `已取消条件监听 ${String(record.cancelled)}` : "已启动零 Token 条件监听";
  if (tool === "schedule_routine") return typeof record.name === "string" ? `定时任务：${record.name}` : "定时任务已更新";
  if (tool === "todo_update") return `已更新 ${typeof record.count === "number" ? record.count : 0} 条推进清单`;
  if (tool === "manage_skill") return typeof record.summary === "string" && record.summary ? record.summary.slice(0, 160) : "技能配置已更新";
  if (tool === "browser_control") {
    const action = typeof record.action === "string" ? record.action : "操作";
    const title = typeof record.title === "string" && record.title ? `「${record.title.slice(0, 60)}」` : "";
    const url = typeof record.url === "string" ? ` (${record.url.slice(0, 120)})` : "";
    return `受控浏览器 ${action} 完成${title}${url}`;
  }
  if (tool === "memory_search") {
    const count = typeof record.count === "number" && Number.isFinite(record.count) ? Math.trunc(record.count) : 0;
    return `返回 ${count} 条记忆（内容未记录）`;
  }
  if (tool === "read_handoff") {
    const offset = typeof record.offset === "number" && Number.isFinite(record.offset) ? Math.trunc(record.offset) : 0;
    const len = typeof record.length === "number" && Number.isFinite(record.length) ? Math.trunc(record.length) : 0;
    const total = typeof record.totalChars === "number" && Number.isFinite(record.totalChars) ? Math.trunc(record.totalChars) : 0;
    return `读取消息分段（${offset}–${offset + len} / ${total} 字）`;
  }
  if (tool === "ask_bot") {
    if (record.duplicate === true) return "同一问题已有异步任务，未重复创建";
    return "已创建异步机器人任务，结果稍后回到当前会话任务卡";
  }
  if (record.duplicate === true) return "同一提议已存在，未重复创建";
  if (record.status === "accepted") {
    return record.scope === "user" ? "已保存用户共享记忆（所有伙伴可用）" : "已保存长期记忆";
  }
  if (record.status === "proposed") {
    return record.scope === "room" ? "已提议团队记忆，等待人工确认" : "已提议个人记忆，等待人工确认";
  }
  return "提议已处理（未记录原文）";
}

export class CToolRuntime {
  private readonly options: CToolRuntimeOptions;
  private readonly bindings = new Map<string, Binding>();
  private readonly turnCaps = new Map<string, string>();
  private readonly pendingById = new Map<string, PendingTool>();
  private server?: Server;
  private port?: number;
  private starting?: Promise<void>;
  private cleanupTimer?: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(options: CToolRuntimeOptions) {
    this.options = options;
  }

  private log(event: Record<string, unknown>): void {
    if (!this.options.eventLog) return;
    try {
      appendFileSync(this.options.eventLog, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`, "utf8");
    } catch {
      // 证据写入失败不影响真实网关。
    }
  }

  private get settleMs(): number {
    return this.options.settleMs ?? C_TOOL_LIMITS.settleMs;
  }

  private get readyTimeoutMs(): number {
    return this.options.readyTimeoutMs ?? C_TOOL_LIMITS.readyTimeoutMs;
  }

  private get resultTimeoutMs(): number {
    return this.options.resultTimeoutMs ?? C_TOOL_LIMITS.resultTimeoutMs;
  }

  private get heartbeatTimeoutMs(): number {
    return this.options.heartbeatTimeoutMs ?? C_TOOL_LIMITS.heartbeatTimeoutMs;
  }

  private get maxBodyBytes(): number {
    return this.options.maxBodyBytes ?? C_TOOL_LIMITS.maxBodyBytes;
  }

  private async ensureGateway(): Promise<void> {
    if (this.closed) throw new Error("本机工具网关已关闭");
    if (this.server && this.port) return;
    if (this.starting) return this.starting;
    const starting = this.startGateway();
    this.starting = starting;
    try {
      await starting;
    } finally {
      if (this.starting === starting) this.starting = undefined;
    }
  }

  private startGateway(): Promise<void> {
    return new Promise((resolveStart, rejectStart) => {
      const server = createServer((req, res) => { void this.handleHttp(req, res); });
      server.on("error", (error) => {
        if (!this.server) rejectStart(error);
      });
      server.listen(0, "127.0.0.1", () => {
        const address = server.address() as AddressInfo | null;
        if (!address || typeof address.port !== "number") {
          server.close();
          rejectStart(new Error("本机工具网关未能取得随机端口"));
          return;
        }
        this.server = server;
        this.port = address.port;
        this.cleanupTimer = setInterval(() => this.cleanupRevoked(), 60_000);
        this.cleanupTimer.unref();
        this.log({ event: "gateway_listen", port: address.port });
        resolveStart();
      });
    });
  }

  get gatewayUrl(): string {
    if (!this.port) throw new Error("本机工具网关尚未启动");
    return `http://127.0.0.1:${this.port}`;
  }

  async beginTurn(
    turnId: string,
    toolNames: CToolName[],
    options: { allowBoundSessionFallback?: boolean; allowAnyToolSessionFallback?: boolean; deferReady?: boolean } = {},
  ): Promise<CToolTurnHandle> {
    if (this.closed) throw new Error("本机工具网关已关闭");
    if (!turnId || toolNames.length === 0) throw new Error("本机工具轮次缺少 turn 或工具名");
    if (!existsSync(MCP_LAUNCHER) || !existsSync(MCP_SERVER)) throw new Error("桌面构建缺少本机 MCP 运行文件，请重新构建并启动 Zoo World。");
    const existing = this.turnCaps.get(turnId);
    if (existing) throw new Error(`轮次 ${turnId} 已存在本机工具能力`);
    await this.ensureGateway();

    const cap = randomBytes(32).toString("hex");
    const deferReady = Boolean(options.deferReady);
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const readyPromise = deferReady
      ? Promise.resolve()
      : new Promise<void>((resolveValue, rejectValue) => {
          resolveReady = resolveValue;
          rejectReady = rejectValue;
        });
    if (deferReady) {
      resolveReady = () => {};
      rejectReady = () => {};
    }
    // 某些轮次在创建后立即失败/关闭，不会有人等待 ready；保留拒绝语义，但避免未处理拒绝。
    void readyPromise.catch(() => {});
    const binding: Binding = {
      cap,
      capDigest: capDigest(cap),
      turnId,
      toolNames: [...toolNames],
      state: "active",
      allowBoundSessionFallback: Boolean(options.allowBoundSessionFallback),
      allowAnyToolSessionFallback: Boolean(options.allowAnyToolSessionFallback),
      deferReady,
      readySettled: deferReady,
      ...(deferReady ? { readyAt: Date.now() } : {}),
      readyPromise,
      resolveReady,
      rejectReady,
      pending: new Map(),
      createdAt: Date.now(),
    };
    binding.readyTimer = undefined;
    this.bindings.set(cap, binding);
    this.turnCaps.set(turnId, cap);
    this.log({
      event: "cap_begin",
      turnId,
      capDigest: binding.capDigest,
      capLength: cap.length,
      toolNames: binding.toolNames,
    });

    const environment: Record<string, string> = {
      ASTER_MCP_GATEWAY_URL: this.gatewayUrl,
      ASTER_MCP_CAP: cap,
      ASTER_MCP_TOOLS: toolNames.join(","),
    };
    if (process.versions.electron) environment.ELECTRON_RUN_AS_NODE = "1";
    if (this.options.eventLog) environment.ASTER_MCP_EVENT_LOG = this.options.eventLog;
    const entry: CToolMcpEntry = {
      type: "local",
      command: [process.execPath, MCP_LAUNCHER, MCP_SERVER],
      environment,
      codemode: false,
    };
    return {
      entry,
      toolNames: [...toolNames],
      waitReady: () => this.waitReady(binding),
      attachSession: (sessionId: string) => this.attachSession(binding, sessionId),
      revoke: (reason: string) => this.revokeBinding(binding, reason),
    };
  }

  /** 为 Pi RPC 模式签发本机受控工具（memory_search / memory_propose / browser_control）的共享单轮能力。 */
  async beginPiCToolsTurn(
    turnId: string,
    toolNames: CToolName[],
  ): Promise<{
    asterMemoryMcp?: { command: string; args: string[]; env: Record<string, string> };
    browserControlMcp?: { command: string; args: string[]; env: Record<string, string> };
    attachSession: (sessionId: string) => void;
    revoke: (reason: string) => void;
  }> {
    if (this.closed) throw new Error("本机工具网关已关闭");
    if (!turnId || toolNames.length === 0) throw new Error("Pi 本机工具轮次缺少 turn 或工具名");
    const asterTools = toolNames.filter(
      (tool) => isPiSupportedCTool(tool) && tool !== "browser_control",
    );
    const hasBrowser = toolNames.includes("browser_control");
    if (asterTools.length > 0 && (!existsSync(MCP_LAUNCHER) || !existsSync(MCP_SERVER))) {
      throw new Error("桌面构建缺少本机 MCP 运行文件，请重新构建并启动 Zoo World。");
    }
    if (hasBrowser && (!existsSync(MCP_LAUNCHER) || !existsSync(BROWSER_MCP_SERVER))) {
      throw new Error("缺少受控浏览器 MCP 运行文件，请重新构建并启动 Zoo World。");
    }
    await this.ensureGateway();
    const cap = randomBytes(32).toString("hex");
    const binding: Binding = {
      cap,
      capDigest: capDigest(cap),
      turnId,
      toolNames: [...toolNames],
      state: "active",
      allowBoundSessionFallback: true,
      allowAnyToolSessionFallback: true,
      deferReady: true,
      readySettled: true,
      readyAt: Date.now(),
      readyPromise: Promise.resolve(),
      resolveReady: () => {},
      rejectReady: () => {},
      pending: new Map(),
      createdAt: Date.now(),
    };
    this.bindings.set(cap, binding);
    this.turnCaps.set(turnId, cap);
    this.log({
      event: "cap_begin",
      turnId,
      capDigest: binding.capDigest,
      capLength: cap.length,
      toolNames: binding.toolNames,
    });
    const baseEnv: Record<string, string> = {
      ASTER_MCP_GATEWAY_URL: this.gatewayUrl,
      ASTER_MCP_CAP: cap,
    };
    if (process.versions.electron) baseEnv.ELECTRON_RUN_AS_NODE = "1";
    const asterMemoryMcp = asterTools.length > 0
      ? {
          command: process.execPath,
          args: [MCP_LAUNCHER, MCP_SERVER],
          env: {
            ...baseEnv,
            ASTER_MCP_TOOLS: asterTools.join(","),
            ...(this.options.eventLog ? { ASTER_MCP_EVENT_LOG: this.options.eventLog } : {}),
          },
        }
      : undefined;
    const browserControlMcp = hasBrowser
      ? {
          command: process.execPath,
          args: [MCP_LAUNCHER, BROWSER_MCP_SERVER],
          env: { ...baseEnv },
        }
      : undefined;
    return {
      ...(asterMemoryMcp ? { asterMemoryMcp } : {}),
      ...(browserControlMcp ? { browserControlMcp } : {}),
      attachSession: (sessionId: string) => this.attachSession(binding, sessionId),
      revoke: (reason: string) => {
        if (this.turnCaps.get(turnId) === cap) this.turnCaps.delete(turnId);
        this.revokeBinding(binding, reason);
      },
    };
  }

  /** 为 Pi RPC 模式签发独立的受控浏览器单轮能力与 stdio MCP 配置。 */
  async beginPiBrowserTurn(turnId: string): Promise<{
    command: string;
    args: string[];
    env: Record<string, string>;
    revoke: (reason: string) => void;
  }> {
    if (this.closed) throw new Error("本机工具网关已关闭");
    if (!existsSync(MCP_LAUNCHER) || !existsSync(BROWSER_MCP_SERVER)) {
      throw new Error("缺少受控浏览器 MCP 运行文件，请重新构建并启动 Zoo World。");
    }
    await this.ensureGateway();
    const cap = randomBytes(32).toString("hex");
    const binding: Binding = {
      cap,
      capDigest: capDigest(cap),
      turnId,
      toolNames: ["browser_control"],
      state: "active",
      readySettled: true,
      readyPromise: Promise.resolve(),
      resolveReady: () => {},
      rejectReady: () => {},
      pending: new Map(),
      createdAt: Date.now(),
    };
    this.bindings.set(cap, binding);
    this.turnCaps.set(turnId, cap);
    const env: Record<string, string> = {
      ASTER_MCP_GATEWAY_URL: this.gatewayUrl,
      ASTER_MCP_CAP: cap,
    };
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
    return {
      command: process.execPath,
      args: [MCP_LAUNCHER, BROWSER_MCP_SERVER],
      env,
      revoke: (reason: string) => {
        if (this.turnCaps.get(turnId) === cap) this.turnCaps.delete(turnId);
        this.revokeBinding(binding, reason);
      },
    };
  }

  private attachSession(binding: Binding, sessionId: string): void {
    if (binding.state !== "active") return;
    if (binding.sessionId && binding.sessionId !== sessionId) {
      this.log({ event: "session_rebind_rejected", turnId: binding.turnId, capDigest: binding.capDigest });
      return;
    }
    binding.sessionId = sessionId;
    this.log({ event: "session_bound", turnId: binding.turnId, capDigest: binding.capDigest, sessionId });
  }

  private async waitReady(binding: Binding): Promise<void> {
    if (binding.state !== "active") throw new Error("本机工具能力已撤销，本轮不能提交提示词");
    // 超时从真正需要提交 prompt 时开始计算，避免把引擎启动时间算进 MCP 注册窗口。
    if (!binding.readySettled && !binding.readyTimer) {
      binding.readyTimer = setTimeout(() => {
        if (binding.readySettled || binding.state !== "active") return;
        binding.readySettled = true;
        binding.rejectReady(new Error("本机工具未就绪：等待 MCP tools/list 超时，本轮没有提交业务提示词"));
        this.log({ event: "ready_timeout", turnId: binding.turnId, capDigest: binding.capDigest });
      }, this.readyTimeoutMs);
      binding.readyTimer.unref();
    }
    await binding.readyPromise;
    if (binding.state !== "active") throw new Error("本机工具能力已撤销，本轮不能提交提示词");
  }

  private scheduleReady(binding: Binding): void {
    if (binding.state !== "active" || binding.readySettled) return;
    if (binding.settleTimer) clearTimeout(binding.settleTimer);
    binding.settleTimer = setTimeout(() => {
      if (binding.state !== "active" || binding.readySettled) return;
      binding.readySettled = true;
      binding.readyAt = Date.now();
      if (binding.readyTimer) clearTimeout(binding.readyTimer);
      binding.resolveReady();
      this.log({
        event: "ready",
        turnId: binding.turnId,
        capDigest: binding.capDigest,
        settleMs: this.settleMs,
      });
    }, this.settleMs);
    binding.settleTimer.unref();
  }

  private revokeBinding(binding: Binding, reason: string): void {
    if (binding.state === "revoked") return;
    binding.state = "revoked";
    binding.reason = reason;
    binding.revokedAt = Date.now();
    if (binding.readyTimer) clearTimeout(binding.readyTimer);
    if (binding.settleTimer) clearTimeout(binding.settleTimer);
    if (!binding.readySettled) {
      binding.readySettled = true;
      binding.rejectReady(new Error("本机工具能力已撤销，本轮没有提交业务提示词"));
    }
    for (const pending of binding.pending.values()) {
      if (this.pendingById.get(pending.requestId) === pending) this.pendingById.delete(pending.requestId);
      clearTimeout(pending.timer);
      pending.settle({ ok: false, code: "CAP_REVOKED", error: "工具能力已撤销，结果未返回" });
    }
    binding.pending.clear();
    this.log({ event: "cap_revoke", turnId: binding.turnId, capDigest: binding.capDigest, reason });
    this.options.onBindingRevoked?.(binding.turnId, reason);
  }

  revoke(turnId: string, reason: string): void {
    const cap = this.turnCaps.get(turnId);
    if (!cap) return;
    this.turnCaps.delete(turnId);
    const binding = this.bindings.get(cap);
    if (binding) this.revokeBinding(binding, reason);
  }

  revokeAll(reason: string): void {
    for (const binding of this.bindings.values()) this.revokeBinding(binding, reason);
    this.turnCaps.clear();
  }

  handleToolResult(message: Extract<CloudToDaemon, { type: "tool.result" }>): void {
    const pending = this.pendingById.get(message.requestId);
    if (!pending) return;
    this.pendingById.delete(message.requestId);
    pending.binding.pending.delete(message.requestId);
    clearTimeout(pending.timer);
    if (pending.binding.state !== "active") {
      pending.settle({ ok: false, code: "CAP_REVOKED", error: "工具能力已撤销，结果未返回" });
      return;
    }
    if (message.ok) {
      pending.settle({ ok: true, result: message.result ?? {} });
    } else {
      pending.settle({
        ok: false,
        code: typeof message.code === "string" && message.code ? clip(message.code, 80) : "TOOL_FAILED",
        error: typeof message.error === "string" && message.error ? clip(message.error, 500) : "工具执行失败",
      });
    }
  }

  private capacityValid(binding: Binding | undefined, cap: string): binding is Binding {
    if (!binding) return false;
    if (binding.cap.length !== cap.length) return false;
    try {
      return timingSafeEqual(Buffer.from(binding.cap), Buffer.from(cap));
    } catch {
      return false;
    }
  }

  private findBinding(cap: string): Binding | undefined {
    const binding = this.bindings.get(cap);
    if (!binding) return undefined;
    if (!this.capacityValid(binding, cap)) return undefined;
    return binding;
  }

  private handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> | void {
    if (this.closed) {
      jsonReply(res, 503, { ok: false, code: "GATEWAY_CLOSED", error: "网关已关闭" });
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method !== "POST") {
      jsonReply(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED", error: "仅支持 POST" });
      return;
    }
    const declaredLength = Number(req.headers["content-length"] ?? 0);
    if (Number.isFinite(declaredLength) && declaredLength > this.maxBodyBytes) {
      jsonReply(res, 413, { ok: false, code: "BODY_TOO_LARGE", error: "请求体超过上限" });
      req.resume();
      return;
    }
    return new Promise<void>((resolveDone) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let finished = false;
      const finish = (status: number, payload: unknown) => {
        if (finished) return;
        finished = true;
        jsonReply(res, status, payload);
        resolveDone();
      };
      req.on("data", (chunk: Buffer) => {
        if (finished) return;
        size += chunk.length;
        if (size > this.maxBodyBytes) {
          finish(413, { ok: false, code: "BODY_TOO_LARGE", error: "请求体超过上限" });
          req.resume();
          return;
        }
        chunks.push(chunk);
      });
      req.on("error", () => finish(400, { ok: false, code: "BODY_READ_FAILED", error: "请求体读取失败" }));
      req.on("end", () => {
        if (finished) return;
        let body: Record<string, unknown> = {};
        try {
          const parsed = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
          body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
        } catch {
          finish(400, { ok: false, code: "INVALID_JSON", error: "请求体不是 JSON 对象" });
          return;
        }
        const cap = String(req.headers["x-aster-cap"] ?? "");
        if (!cap || cap.length > 128) {
          finish(403, { ok: false, code: "CAP_UNKNOWN", error: "缺少或无效的工具能力" });
          return;
        }
        const binding = this.findBinding(cap);
        if (!binding) {
          this.log({ event: "cap_unknown", path: url.pathname, capDigest: capDigest(cap) });
          finish(403, { ok: false, code: "CAP_UNKNOWN", error: "工具能力未知或已过期" });
          return;
        }
        if (binding.state !== "active") {
          this.log({ event: "cap_revoked_request", path: url.pathname, turnId: binding.turnId, capDigest: binding.capDigest });
          finish(403, { ok: false, code: "CAP_REVOKED", error: "工具能力已被撤销" });
          return;
        }
        if (url.pathname === "/ready") {
          binding.toolsListAt = binding.toolsListAt ?? Date.now();
          this.scheduleReady(binding);
          this.log({ event: "tools_list_ready", turnId: binding.turnId, capDigest: binding.capDigest });
          finish(204, undefined);
          return;
        }
        if (url.pathname === "/heartbeat") {
          binding.lastHeartbeatAt = Date.now();
          finish(204, undefined);
          return;
        }
        if (url.pathname === "/pi-browser-tool") {
          const outcome = this.handlePiBrowserRequest(binding, body);
          void outcome
            .then(({ status, payload }) => finish(status, payload))
            .catch(() => finish(500, { ok: false, code: "GATEWAY_ERROR", error: "受控浏览器网关内部错误" }));
          return;
        }
        if (url.pathname === "/tool") {
          const outcome = this.handleToolRequest(binding, body);
          void outcome
            .then(({ status, payload }) => finish(status, payload))
            .catch(() => finish(500, { ok: false, code: "GATEWAY_ERROR", error: "工具网关内部错误，未执行工具" }));
          return;
        }
        finish(404, { ok: false, code: "NOT_FOUND", error: "未知路径" });
      });
    });
  }

  private async handlePiBrowserRequest(
    binding: Binding,
    body: Record<string, unknown>,
  ): Promise<{ status: number; payload: unknown }> {
    if (!binding.toolNames.includes("browser_control") || !this.options.executeBrowserAction) {
      return { status: 403, payload: { ok: false, code: "TOOL_NOT_ALLOWED", error: "当前轮次未开启受控浏览器" } };
    }
    const rawArgs = body.args;
    if (!isValidBrowserArgs(rawArgs)) {
      return { status: 400, payload: { ok: false, code: "INVALID_ARGS", error: "受控浏览器操作参数无效" } };
    }
    const startedAt = Date.now();
    const requestId = `browser-${randomUUID()}`;
    this.options.onToolEvent(binding.turnId, { id: requestId, title: toolTitle("browser_control"), kind: "browser_control", status: "running", startedAt });
    const res = await this.options.executeBrowserAction(binding.turnId, rawArgs);
    const endedAt = Date.now();
    if (binding.state !== "active") {
      return { status: 403, payload: { ok: false, code: "CAP_REVOKED", error: "工具能力已撤销，结果未返回" } };
    }
    this.options.onToolEvent(binding.turnId, {
      id: requestId,
      title: toolTitle("browser_control"),
      kind: "browser_control",
      status: res.ok ? "completed" : "failed",
      output: res.ok ? toolEventOutput("browser_control", res.result) : `${res.code}：${res.error}`.slice(0, 300),
      startedAt,
      endedAt,
    });
    return { status: 200, payload: res };
  }

  private async handleToolRequest(
    binding: Binding,
    body: Record<string, unknown>,
  ): Promise<{ status: number; payload: unknown }> {
    const tool = body.tool;
    if (!isValidCToolName(tool)) {
      return { status: 400, payload: { ok: false, code: "UNKNOWN_TOOL", error: "未知工具" } };
    }
    if (!binding.toolNames.includes(tool)) {
      return { status: 403, payload: { ok: false, code: "TOOL_NOT_ALLOWED", error: "本轮未授权该工具" } };
    }
    const args = body.args && typeof body.args === "object" && !Array.isArray(body.args)
      ? body.args as Record<string, unknown>
      : undefined;
    if (!args) {
      return { status: 400, payload: { ok: false, code: "INVALID_ARGS", error: "工具参数必须是对象" } };
    }
    const identity = hasIdentityArgument(args);
    if (identity) {
      this.log({ event: "identity_argument", turnId: binding.turnId, tool, key: identity, capDigest: binding.capDigest });
      return { status: 400, payload: { ok: false, code: "IDENTITY_ARGUMENT", error: "工具参数不能指定身份字段" } };
    }
    if (Buffer.byteLength(JSON.stringify(args), "utf8") > C_TOOL_LIMITS.maxArgsBytes) {
      return { status: 413, payload: { ok: false, code: "ARGS_TOO_LARGE", error: "工具参数超过上限" } };
    }
    if (!binding.toolsListAt || !binding.readySettled) {
      return { status: 403, payload: { ok: false, code: "MCP_NOT_READY", error: "本机工具尚未完成注册" } };
    }
    if (!binding.sessionId) {
      return { status: 409, payload: { ok: false, code: "SESSION_NOT_BOUND", error: "本轮会话尚未绑定" } };
    }
    const rawSessionId = typeof body.sessionId === "string" ? body.sessionId : "";
    const sessionId = rawSessionId
      || (binding.allowBoundSessionFallback && (tool === "browser_control" || isDocumentTool(tool) || binding.allowAnyToolSessionFallback) ? binding.sessionId : "");
    if (!sessionId || sessionId !== binding.sessionId) {
      this.log({ event: "session_mismatch", turnId: binding.turnId, capDigest: binding.capDigest });
      return { status: 409, payload: { ok: false, code: "SESSION_MISMATCH", error: "工具调用与当前轮次会话不一致" } };
    }
    if (binding.lastHeartbeatAt !== undefined) {
      if (Date.now() - binding.lastHeartbeatAt > this.heartbeatTimeoutMs) {
        this.revokeBinding(binding, "mcp_heartbeat_stale");
        return { status: 403, payload: { ok: false, code: "MCP_UNAVAILABLE", error: "本机工具进程已失联，能力已撤销" } };
      }
    } else if (binding.toolsListAt && Date.now() - binding.toolsListAt > this.heartbeatTimeoutMs) {
      this.revokeBinding(binding, "mcp_heartbeat_missing");
      return { status: 403, payload: { ok: false, code: "MCP_UNAVAILABLE", error: "本机工具进程未上报心跳，能力已撤销" } };
    }

    const requestId = `c-${randomUUID()}`;
    const running: ToolActivity = {
      id: requestId,
      title: toolTitle(tool),
      kind: tool,
      status: "running",
    };
    this.options.onToolEvent(binding.turnId, running);
    this.log({
      event: "tool_request",
      turnId: binding.turnId,
      tool,
      argKeys: Object.keys(args).sort(),
      capDigest: binding.capDigest,
      sessionId,
      requestId,
    });

    const result = await new Promise<CToolResult>((resolveResult) => {
      const timer = setTimeout(() => {
        const pending = binding.pending.get(requestId);
        if (pending) {
          binding.pending.delete(requestId);
          this.pendingById.delete(requestId);
        }
        this.options.onToolEvent(binding.turnId, {
          id: requestId,
          title: toolTitle(tool),
          kind: tool,
          status: "failed",
          output: "工具结果等待超时，本轮不会自动重发",
          startedAt: Date.now() - this.resultTimeoutMs,
          endedAt: Date.now(),
        });
        this.log({ event: "tool_result_timeout", turnId: binding.turnId, tool, requestId, capDigest: binding.capDigest });
        resolveResult({ ok: false, code: "TOOL_RESULT_TIMEOUT", error: "工具结果等待超时，未自动重发" });
      }, tool === "ask_user" ? Math.max(this.resultTimeoutMs, 185_000) : this.resultTimeoutMs);
      timer.unref();
      const pending: PendingTool = {
        binding,
        requestId,
        timer,
        settle: (value) => {
          if (binding.state === "revoked") {
            resolveResult({ ok: false, code: "CAP_REVOKED", error: "工具能力已撤销，结果未返回" });
            return;
          }
          resolveResult(value);
        },
      };
      binding.pending.set(requestId, pending);
      this.pendingById.set(requestId, pending);
      const sent = this.options.onToolCall(binding.turnId, {
        type: "tool.call",
        requestId,
        turnId: binding.turnId,
        sessionId,
        tool,
        args,
      });
      if (!sent) {
        clearTimeout(timer);
        binding.pending.delete(requestId);
        this.pendingById.delete(requestId);
        resolveResult({ ok: false, code: "CLOUD_DISCONNECTED", error: "执行端当前未连接云端，未执行工具" });
      }
    });

    if (binding.state !== "active") {
      return { status: 403, payload: { ok: false, code: "CAP_REVOKED", error: "工具能力已撤销，结果未返回" } };
    }
    let finalResult = result;
    if (result.ok && isDocumentTool(tool)) {
      finalResult = await executeDocument(binding.turnId, requestId, tool, args, () => binding.state === "active");
    }
    if (finalResult.ok && tool === "browser_control" && this.options.executeBrowserAction) {
      if (!isValidBrowserArgs(args)) {
        finalResult = { ok: false, code: "INVALID_ARGS", error: "受控浏览器操作参数无效" };
      } else {
        finalResult = await this.options.executeBrowserAction(binding.turnId, args);
      }
      if (binding.state !== "active") {
        return { status: 403, payload: { ok: false, code: "CAP_REVOKED", error: "工具能力已撤销，结果未返回" } };
      }
    }
    const endedAt = Date.now();
    if (finalResult.ok) {
      this.options.onToolEvent(binding.turnId, {
        id: requestId,
        title: toolTitle(tool),
        kind: tool,
        status: "completed",
        output: toolEventOutput(tool, finalResult.result),
        startedAt: endedAt,
        endedAt,
      });
      this.log({
        event: "tool_result",
        turnId: binding.turnId,
        tool,
        requestId,
        ok: true,
        resultSummary: tool === "memory_search"
          ? { count: (finalResult.result as { count?: unknown } | null)?.count ?? null }
          : tool === "ask_bot"
            ? {
                taskId: (finalResult.result as { taskId?: unknown } | null)?.taskId ?? null,
                status: (finalResult.result as { status?: unknown } | null)?.status ?? null,
                duplicate: (finalResult.result as { duplicate?: unknown } | null)?.duplicate ?? null,
              }
            : tool === "browser_control"
              ? {
                  action: (finalResult.result as { action?: unknown } | null)?.action ?? null,
                  screenshotCaptured: (finalResult.result as { screenshotCaptured?: unknown } | null)?.screenshotCaptured ?? false,
                }
              : { status: (finalResult.result as { status?: unknown } | null)?.status ?? null, duplicate: (finalResult.result as { duplicate?: unknown } | null)?.duplicate ?? null },
        capDigest: binding.capDigest,
      });
      return { status: 200, payload: { ok: true, result: finalResult.result } };
    }
    this.options.onToolEvent(binding.turnId, {
      id: requestId,
      title: toolTitle(tool),
      kind: tool,
      status: "failed",
      output: `${finalResult.code}：${finalResult.error}`.slice(0, 300),
      startedAt: endedAt,
      endedAt,
    });
    this.log({
      event: "tool_result",
      turnId: binding.turnId,
      tool,
      requestId,
      ok: false,
      code: finalResult.code,
      capDigest: binding.capDigest,
    });
    return { status: 200, payload: { ok: false, code: finalResult.code, error: finalResult.error } };
  }

  private cleanupRevoked(): void {
    const cutoff = Date.now() - 10 * 60_000;
    for (const [cap, binding] of this.bindings) {
      if (binding.state === "revoked" && (binding.revokedAt ?? 0) < cutoff) this.bindings.delete(cap);
    }
  }

  async close(reason = "daemon_shutdown"): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.revokeAll(reason);
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    const server = this.server;
    this.server = undefined;
    this.port = undefined;
    if (server) await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
}
