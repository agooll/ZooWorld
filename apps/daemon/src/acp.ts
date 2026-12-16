import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type {
  AcpEngineModelSpec, ApprovalDescriptor, ApprovalOption, CToolName, DaemonEvent, EffortOption, ToolActivity,
} from "../../../packages/protocol/src/index.ts";
import { probeSha256Hex as sha256Hex, stableStringify } from "../../../packages/protocol/src/index.ts";
import { type SanitizedExternalMcpServer, toAcpSessionMcpServers } from "./ecosystem-mcp.ts";
import { spawnCommand, terminateChildTree, type TerminateChildTreeOptions } from "./process.ts";
import { runWithAcpWatchdog } from "./process-watchdog.ts";
import { isTruncatedStopReason, OUTPUT_CONTINUATION_PROMPT } from "./pi-rpc-config.ts";
import {
  ACP_TIMEOUT_LIMITS, AcpRpcError, AcpTurnError, buildAcpPromptBlocks, buildAcpTaintedTurnError,
  buildAcpTurnFailureError, parseAcpProbeModels, parseBoundedTimeoutMs, writeUsageProbe,
  type AcpClientHooks, type AcpClientOptions, type AcpFailurePhase, type AcpRecord, type AcpStage, type PendingPermission,
  type PendingRequest, type PermissionAnswerResult, type PermissionBinding, type PermissionRequest,
  type StartTurnInput, type TurnContext, type TurnEffortState, type TurnResult,
} from "./acp-types.ts";
import {
  acpPermissionSummary, buildOpenCodeLaunchEnvAndConfig, cToolAuditTitle as cToolAuditTitleHelper,
  cToolDescriptor as cToolDescriptorHelper, cToolInputValid as cToolInputValidHelper,
  cToolNameFrom as cToolNameFromHelper, cToolOptions as cToolOptionsHelper,
  cToolShapedInput as cToolShapedInputHelper, cToolSummary as cToolSummaryHelper,
  describeAcpPermission, extractEffortsFrom, mergeAcpToolActivity,
  permissionPathCandidates as permissionPathCandidatesHelper,
} from "./acp-permissions.ts";
import { processAcpSessionUpdate, runAcpConfigProbe } from "./acp-session-events.ts";
import { ASTER_FAST_MCP_SERVER_NAME, buildAsterFastOpenCodeEntry } from "./fast-workspace.ts";

export {
  ACP_TIMEOUT_LIMITS, AcpTurnError, parseBoundedTimeoutMs, type AcpClientHooks, type AcpClientOptions,
  type AcpFailurePhase, type PermissionAnswerResult, type PermissionBinding, type PermissionRequest,
  type StartTurnInput, type TurnResult,
} from "./acp-types.ts";

export class OpenCodeAcpClient {
  private child?: ChildProcessWithoutNullStreams;
  private childGeneration = 0;
  private starting?: Promise<void>;
  private disposing?: Promise<void>;
  private taintedError?: Error;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly sessions = new Map<string, string>();
  private readonly activeTurns = new Map<string, string>();
  private readonly turns = new Map<string, TurnContext>();
  private readonly permissions = new Map<string, PendingPermission>();
  private readonly toolCache = new Map<string, Map<string, ToolActivity>>();
  /** 权限请求可能先于 tool_call_update 到达时，用最近一次结构化工具输入作为兜底。 */
  private readonly toolInputs = new Map<string, Map<string, AcpRecord>>();
  /** C1/C2：已识别为记忆工具的 toolCallId；后续通用完成事件也必须抑制，避免泄漏或重复卡片。 */
  private readonly cToolCallIds = new Map<string, Set<string>>();
  /** 首个事件只有精确标题、还没有 rawInput 时的待定 toolCallId 及其已识别身份；出现不匹配参数时恢复普通工具卡。 */
  private readonly cToolPendingIds = new Map<string, Map<string, CToolName>>();
  /** 每个 ACP 会话最近一次配置选项（含 effort），只保存在本进程内。 */
  private readonly sessionConfigs = new Map<string, AcpRecord[]>();
  private readonly producedOutputTurns = new Set<string>();
  private readonly firstOutputTurns = new Set<string>();
  private readonly loadedSessions = new Set<string>();
  private readonly cancelled = new Set<string>();
  private readonly toolEventCounts = new Map<string, number>();
  private stderrTail = "";
  private readonly binary: string;
  private readonly cwd: string;
  private readonly hooks: AcpClientHooks;
  private readonly args: string[];
  private readonly plan: boolean;
  private readonly readonly: boolean;
  private readonly cTools?: { serverName: string; entry: Record<string, unknown>; toolNames: CToolName[] };
  private readonly externalMcp: SanitizedExternalMcpServer[];
  private readonly permissionTtlMs: number;
  private readonly initTimeoutMs: number;
  private readonly sessionTimeoutMs: number;
  private readonly promptTimeoutMs: number;
  private readonly cancelGraceMs: number;
  private readonly terminateTimeoutMs?: number;
  private readonly terminateOptions?: TerminateChildTreeOptions;
  private readonly testDisposeFailure?: string;
  private readonly ask?: { config: AcpRecord; env: Record<string, string> };
  private readonly engineKind: "opencode" | "generic";
  private readonly now: () => number;
  private lastActivityAt = 0;

  constructor(binary: string, cwd: string, hooks: AcpClientHooks, args = ["acp"], options: AcpClientOptions = {}) {
    this.binary = binary;
    this.cwd = cwd;
    this.hooks = hooks;
    this.args = args;
    this.plan = options.plan === true;
    this.readonly = options.readonly === true;
    this.cTools = options.cTools;
    this.externalMcp = this.plan || this.readonly || Boolean(options.ask)
      ? []
      : (options.externalMcpServers ?? []);
    this.engineKind = options.engineKind === "generic" ? "generic" : "opencode";
    this.permissionTtlMs = parseBoundedTimeoutMs(options.permissionTtlMs, 10 * 60_000, 1, 24 * 60 * 60_000);
    this.initTimeoutMs = parseBoundedTimeoutMs(
      options.initTimeoutMs,
      ACP_TIMEOUT_LIMITS.init.defaultMs,
      ACP_TIMEOUT_LIMITS.init.minMs,
      ACP_TIMEOUT_LIMITS.init.maxMs,
    );
    this.sessionTimeoutMs = parseBoundedTimeoutMs(
      options.sessionTimeoutMs,
      ACP_TIMEOUT_LIMITS.session.defaultMs,
      ACP_TIMEOUT_LIMITS.session.minMs,
      ACP_TIMEOUT_LIMITS.session.maxMs,
    );
    this.promptTimeoutMs = parseBoundedTimeoutMs(
      options.promptTimeoutMs,
      ACP_TIMEOUT_LIMITS.prompt.defaultMs,
      ACP_TIMEOUT_LIMITS.prompt.minMs,
      ACP_TIMEOUT_LIMITS.prompt.maxMs,
    );
    this.cancelGraceMs = parseBoundedTimeoutMs(
      options.cancelGraceMs,
      ACP_TIMEOUT_LIMITS.cancelGrace.defaultMs,
      ACP_TIMEOUT_LIMITS.cancelGrace.minMs,
      ACP_TIMEOUT_LIMITS.cancelGrace.maxMs,
    );
    this.terminateTimeoutMs = options.terminateTimeoutMs !== undefined
      ? parseBoundedTimeoutMs(options.terminateTimeoutMs, 5_000, 1, 60_000)
      : undefined;
    this.terminateOptions = options.terminateOptions;
    this.testDisposeFailure = options.testDisposeFailure;
    this.ask = options.ask;
    this.now = options.now ?? Date.now;
  }

  hasChild(): boolean {
    return Boolean(this.child);
  }

  isTainted(): boolean {
    return Boolean(this.taintedError);
  }

  taintedReason(): string | undefined {
    return this.taintedError?.message;
  }

  private currentTaintedError(): Error | undefined {
    return this.taintedError;
  }

  isDisposing(): boolean {
    return Boolean(this.disposing);
  }

  isBusyOrDisposing(): boolean {
    return Boolean(this.disposing || this.turns.size > 0);
  }

  private recordTurnFailure(
    turnCtx: TurnContext,
    reason: string,
    phase: AcpFailurePhase,
    timedOut = false,
  ): void {
    if (timedOut) turnCtx.timedOut = true;
    if (!turnCtx.failureReason) turnCtx.failureReason = reason;
    if (!turnCtx.failurePhase) turnCtx.failurePhase = phase;
  }

  private cancelledTurnResult(turnCtx: TurnContext): TurnResult {
    return {
      ...(turnCtx.sessionId ? { sessionId: turnCtx.sessionId } : {}),
      stopReason: "cancelled",
      promptSubmitted: turnCtx.promptSubmitted,
      producedOutput: turnCtx.producedOutput,
      toolEvents: turnCtx.toolEvents,
      ...(turnCtx.failureReason ? { failureReason: turnCtx.failureReason } : {}),
    };
  }

  private cancelPermissionsForTurn(turnId: string, reason: string): void {
    for (const [id, permission] of this.permissions) {
      if (permission.turnId === turnId) {
        this.cancelPermission(id, reason);
      }
    }
  }

  private async initialize(): Promise<void> {
    if (this.taintedError) throw this.taintedError;
    if (this.starting) return this.starting;
    if (this.child && !this.disposing) return;
    const startPromise = this.launch().finally(() => {
      if (this.starting === startPromise) this.starting = undefined;
    });
    this.starting = startPromise;
    return startPromise;
  }

  private async launch(): Promise<void> {
    if (this.disposing) await this.disposing;
    if (this.taintedError) throw this.taintedError;
    if (this.turns.size > 0 && [...this.turns.values()].every((turn) => turn.cancelled)) {
      throw new Error("OpenCode 轮次已取消");
    }

    const fastEntry = !this.plan && !this.ask && !this.readonly ? buildAsterFastOpenCodeEntry(this.cwd, false) : undefined;
    const { env } = buildOpenCodeLaunchEnvAndConfig({
      plan: this.plan,
      readonly: this.readonly,
      ask: this.ask,
      engineKind: this.engineKind,
      cTools: this.cTools,
      ...(fastEntry ? { fastTools: { serverName: ASTER_FAST_MCP_SERVER_NAME, entry: fastEntry } } : {}),
      externalMcp: this.externalMcp,
    });
    const generation = ++this.childGeneration;
    const child = spawnCommand(this.binary, this.args, { cwd: this.cwd, windowsHide: true, env });
    this.child = child;
    for (const turn of this.turns.values()) {
      if (!turn.child) {
        turn.child = child;
        turn.childGeneration = generation;
      }
    }
    this.wireChildProcess(child);
    await this.initializeChild(child, generation);
  }

  private wireChildProcess(child: ChildProcessWithoutNullStreams): void {
    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (this.child !== child) return;
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) {
          try {
            this.handleMessage(JSON.parse(line) as AcpRecord);
          } catch {
            // CLI 的横幅和非 JSON 日志不属于 ACP。
          }
        }
        newline = buffer.indexOf("\n");
      }
    });
    child.stderr.on("data", (chunk: string) => {
      if (this.child === child) this.stderrTail = (this.stderrTail + chunk).slice(-4000);
    });
    child.on("error", (error) => {
      if (this.child === child) this.processExited(error, child);
    });
    child.on("close", (code) => {
      if (this.child === child) this.processExited(new Error(`OpenCode ACP 已退出（code ${code}）`), child);
    });
  }

  private async initializeChild(child: ChildProcessWithoutNullStreams, generation: number): Promise<void> {
    try {
      await this.requestOnChild(
        child,
        generation,
        "initialize",
        {
          protocolVersion: 1,
          clientInfo: { name: "aster-daemon", version: "0.1.0" },
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        },
        this.initTimeoutMs,
        (timeoutMsg) => {
          for (const turn of this.turns.values()) {
            if (turn.stage === "init" && !turn.settled) {
              this.recordTurnFailure(turn, timeoutMsg, "before_accept", true);
            }
          }
        },
      );
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      if (this.child === child) {
        await this.dispose(err.message);
      } else if (this.disposing) {
        await this.disposing;
      }
      throw err;
    }
  }

  private processExited(error: Error, expectedChild?: ChildProcessWithoutNullStreams): void {
    if (!this.child) return;
    if (expectedChild && this.child !== expectedChild) return;
    if (process.env.ASTER_ACP_DEBUG === "1" && this.stderrTail.trim()) {
      console.error(`[aster-acp] ${this.stderrTail.slice(-2000)}`);
    }
    this.child = undefined;
    this.starting = undefined;
    this.stderrTail = "";
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    for (const permission of this.permissions.values()) {
      if (permission.timer) clearTimeout(permission.timer);
    }
    this.permissions.clear();
    this.loadedSessions.clear();
    this.sessions.clear();
    this.activeTurns.clear();
    this.turns.clear();
    this.toolCache.clear();
    this.toolInputs.clear();
    this.cToolCallIds.clear();
    this.cToolPendingIds.clear();
    this.sessionConfigs.clear();
    this.producedOutputTurns.clear();
    this.firstOutputTurns.clear();
    this.cancelled.clear();
    this.toolEventCounts.clear();
    this.hooks.onExit(error);
  }

  private send(message: AcpRecord, expectedChild = this.child): void {
    if (!expectedChild || this.child !== expectedChild || !expectedChild.stdin.writable) {
      throw new Error("OpenCode ACP 尚未启动");
    }
    expectedChild.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private requestOnChild(
    expectedChild: ChildProcessWithoutNullStreams,
    expectedGeneration: number,
    method: string,
    params: AcpRecord,
    timeoutMs: number,
    onTimeout?: (timeoutMessage: string) => void,
  ): Promise<AcpRecord> {
    const id = this.nextId++;
    return new Promise<AcpRecord>((resolve, reject) => {
      let settled = false;
      const cleanupTimer = (timer?: ReturnType<typeof setTimeout>) => {
        if (timer) clearTimeout(timer);
      };
      const finishResolve = (value: AcpRecord, timer?: ReturnType<typeof setTimeout>) => {
        if (settled) return;
        settled = true;
        cleanupTimer(timer);
        resolve(value);
      };
      const finishReject = (error: Error, timer?: ReturnType<typeof setTimeout>) => {
        if (settled) return;
        settled = true;
        cleanupTimer(timer);
        reject(error);
      };
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            if (settled || this.child !== expectedChild || this.childGeneration !== expectedGeneration) return;
            this.pending.delete(id);
            const timeoutMessage = `OpenCode ${method} 超时（${timeoutMs}ms）`;
            onTimeout?.(timeoutMessage);
            void this.dispose(timeoutMessage).then(
              () => finishReject(new Error(timeoutMessage)),
              (disposeErr) => finishReject(disposeErr instanceof Error ? disposeErr : new Error(String(disposeErr))),
            );
          }, timeoutMs)
        : undefined;
      timer?.unref();
      this.pending.set(id, {
        resolve: (value) => finishResolve(value, timer),
        reject: (error) => finishReject(error, timer),
        timer,
        child: expectedChild,
        generation: expectedGeneration,
      });
      try {
        this.send({ jsonrpc: "2.0", id, method, params }, expectedChild);
      } catch (error) {
        this.pending.delete(id);
        finishReject(error instanceof Error ? error : new Error(String(error)), timer);
      }
    });
  }

  private requestForTurn(
    turnCtx: TurnContext,
    method: string,
    params: AcpRecord,
    timeoutMs: number,
  ): Promise<AcpRecord> {
    const expectedChild = this.child;
    const expectedGeneration = this.childGeneration;
    if (!expectedChild || (turnCtx.child && turnCtx.child !== expectedChild)) {
      return Promise.reject(new Error("OpenCode ACP 尚未启动"));
    }
    if (!turnCtx.child) {
      turnCtx.child = expectedChild;
      turnCtx.childGeneration = expectedGeneration;
    }
    return this.requestOnChild(
      expectedChild,
      expectedGeneration,
      method,
      params,
      timeoutMs,
      (timeoutMessage) => {
        const phase: AcpFailurePhase = turnCtx.promptSubmitted || turnCtx.producedOutput || turnCtx.toolEvents > 0
          ? "unknown"
          : "before_accept";
        this.recordTurnFailure(turnCtx, timeoutMessage, phase, true);
        if (method === "session/prompt") {
          this.cancelPermissionsForTurn(turnCtx.turnId, "turn_timeout");
        }
      },
    );
  }

  private notify(method: string, params: AcpRecord): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  private handleMessage(message: AcpRecord): void {
    this.lastActivityAt = this.now();
    if (message.id !== undefined && message.method) {
      this.handleServerRequest(message);
      return;
    }
    if (message.id !== undefined) {
      const pending = this.pending.get(Number(message.id));
      if (!pending) return;
      if (pending.child !== this.child || pending.generation !== this.childGeneration) return;
      this.pending.delete(Number(message.id));
      if (pending.timer) clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(new AcpRpcError(String(message.error.message ?? JSON.stringify(message.error)), message.error.code));
      } else {
        pending.resolve((message.result ?? {}) as AcpRecord);
      }
      return;
    }
    if (message.method === "session/update") this.handleSessionUpdate(message.params ?? {});
  }

  private permissionPathCandidates(input: AcpRecord, locations: unknown): string[] {
    return permissionPathCandidatesHelper(input, locations);
  }

  private describePermission(kind: string, input: AcpRecord, locations: unknown, _title: unknown): ApprovalDescriptor {
    return describeAcpPermission(this.cwd, kind, input, locations);
  }

  private permissionSummary(descriptor: ApprovalDescriptor, fallback: unknown): string {
    return acpPermissionSummary(descriptor, fallback);
  }

  private sessionMcpServers(): Array<Record<string, unknown>> {
    if (this.engineKind !== "generic" || this.plan || this.readonly || this.ask) {
      return [];
    }
    const servers: Array<Record<string, unknown>> = [];
    if (this.cTools) {
      const entry = this.cTools.entry as { command?: unknown; environment?: unknown };
      const cmd = Array.isArray(entry.command) ? entry.command.filter((x): x is string => typeof x === "string") : [];
      if (cmd.length > 0) {
        const envRecord = entry.environment && typeof entry.environment === "object"
          ? Object.entries(entry.environment as Record<string, unknown>)
              .filter((pair): pair is [string, string] => typeof pair[1] === "string")
              .map(([name, value]) => ({ name, value }))
          : [];
        servers.push({
          name: this.cTools.serverName || "aster",
          command: cmd[0],
          args: cmd.slice(1),
          env: envRecord,
        });
      }
    }
    if (this.externalMcp.length > 0) {
      servers.push(...toAcpSessionMcpServers(this.externalMcp));
    }
    return servers;
  }

  private cToolNameFrom(value: { title?: unknown; kind?: unknown }): CToolName | undefined {
    return cToolNameFromHelper(this.cTools, value);
  }

  private cToolInputValid(tool: CToolName, input: AcpRecord): boolean {
    return cToolInputValidHelper(tool, input);
  }

  private cToolFrom(value: { title?: unknown; kind?: unknown }, input: AcpRecord): CToolName | undefined {
    const tool = this.cToolNameFrom(value);
    return tool && this.cToolInputValid(tool, input) ? tool : undefined;
  }

  private cToolShapedInput(input: AcpRecord | undefined): boolean {
    return cToolShapedInputHelper(input);
  }

  private cToolAuditCard(turnId: string, toolCallId: string, status: string, title: string): ToolActivity | undefined {
    const normalized = status === "completed" || status === "failed" || status === "cancelled"
      ? (status === "completed" ? "completed" : "failed")
      : status === "pending" ? "pending" : "running";
    return this.mergeTool(turnId, { toolCallId, kind: "other", title, status: normalized });
  }

  private cToolAuditTitle(tool: CToolName, reason: "missing_id" | "missing_params"): string {
    return cToolAuditTitleHelper(tool, reason);
  }

  private cToolDescriptor(tool: CToolName, input: AcpRecord): ApprovalDescriptor {
    return cToolDescriptorHelper(tool, input);
  }

  private cToolSummary(tool: CToolName, input?: AcpRecord): string {
    return cToolSummaryHelper(tool, input);
  }

  private cToolOptions(options: ApprovalOption[]): ApprovalOption[] {
    return cToolOptionsHelper(options);
  }

  private handleServerRequest(message: AcpRecord): void {
    const child = this.child;
    const generation = this.childGeneration;
    if (!child) return;
    if (this.ask) {
      // C3：ask 子 lane 没有任何审批通道；任何工具许可都在本地拒绝，
      // 并让本轮工具事件计数 +1，Worker 据此把任务判为 CHILD_TOOL_ATTEMPTED。
      if (message.method === "session/request_permission") {
        const turnId = this.sessions.get(String(message.params?.sessionId ?? ""));
        if (turnId) this.bumpToolEvent(turnId);
        const options: AcpRecord[] = Array.isArray(message.params?.options) ? message.params.options : [];
        const reject = options.find((option) => String(option.kind ?? "").startsWith("reject"));
        this.send({
          jsonrpc: "2.0",
          id: message.id,
          result: reject
            ? { outcome: { outcome: "selected", optionId: String(reject.optionId) } }
            : { outcome: { outcome: "cancelled" } },
        }, child);
        return;
      }
      this.send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: "Ask child turns reject all client requests" },
      }, child);
      return;
    }
    if (this.plan || this.readonly) {
      // 在授权判定之前拦截：规划/只读槽永不向 Worker 发审批，也永不使用任何复用授权。
      if (message.method === "session/request_permission") {
        const turnId = this.sessions.get(String(message.params?.sessionId ?? ""));
        if (turnId && this.plan) this.bumpToolEvent(turnId);
        const options: AcpRecord[] = Array.isArray(message.params?.options) ? message.params.options : [];
        const reject = options.find((option) => String(option.kind ?? "").startsWith("reject"));
        this.send({
          jsonrpc: "2.0",
          id: message.id,
          result: reject
            ? { outcome: { outcome: "selected", optionId: String(reject.optionId) } }
            : { outcome: { outcome: "cancelled" } },
        }, child);
        return;
      }
      this.send({
        jsonrpc: "2.0",
        id: message.id,
        error: {
          code: -32601,
          message: this.plan
            ? "Planner turns do not accept client requests"
            : "Read-only execution slots reject all client requests",
        },
      }, child);
      return;
    }
    if (message.method !== "session/request_permission") {
      this.send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: "Zoo World daemon does not implement this client method" },
      }, child);
      return;
    }
    const params = message.params ?? {};
    const sessionId = String(params.sessionId ?? "");
    const turnId = this.sessions.get(sessionId);
    const turnCtx = turnId ? this.turns.get(turnId) : undefined;
    if (!turnId || !turnCtx || turnCtx.cancelled || turnCtx.settled || this.cancelled.has(turnId) || !this.activeTurns.has(turnId)) {
      this.send({ jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "cancelled" } } }, child);
      return;
    }
    const toolCall = params.toolCall ?? {};
    const kind = String(toolCall.kind ?? "tool");
    const toolCallId = toolCall.toolCallId ? String(toolCall.toolCallId) : undefined;
    // C1/C2：引擎可能为 MCP 工具提供 allow_always；这里在入库前剥离，只保留逐次选项。
    const rawOptions: ApprovalOption[] = Array.isArray(params.options)
      ? params.options.flatMap((option: AcpRecord) => typeof option.optionId === "string"
          ? [{
              id: option.optionId,
              name: String(option.name ?? option.kind ?? option.optionId),
              kind: String(option.kind ?? ""),
            }]
          : [])
      : [];
    // 权限请求可能先于 tool_call_update 到达；只有 rawInput 为空时才使用最近一次结构化输入兜底。
    let input = toolCall.rawInput && typeof toolCall.rawInput === "object" ? toolCall.rawInput as AcpRecord : {};
    let locations = params.locations ?? toolCall.locations;
    if (Object.keys(input).length === 0 && toolCallId) {
      const cached = this.toolInputs.get(turnId)?.get(toolCallId);
      if (cached) {
        input = cached.rawInput ?? {};
        locations = cached.locations ?? locations;
      }
    }
    const cTool = this.cToolFrom(toolCall, input);
    const options = cTool ? this.cToolOptions(rawOptions) : rawOptions;
    const descriptor = cTool ? this.cToolDescriptor(cTool, input) : this.describePermission(kind, input, locations, toolCall.title);
    // C1/C2：记忆工具必须把本次参数摘要交给 Worker，审批只能被同参数的调用消费一次。
    const argsDigest = cTool && Object.keys(input).length > 0 ? sha256Hex(stableStringify(input)) : undefined;
    // 安全读取同样必须经过 Worker：daemon 只负责在本机验证真实路径并把 verified/reusable 报上去，
    // 是否放行由 Worker 在 turn/连接代次/过期/CAS 校验之后决定。daemon 不保留任何本地放行路径。
    const requestId = crypto.randomUUID();
    const createdAt = this.now();
    const expiresAt = createdAt + this.permissionTtlMs;
    const timer = setTimeout(() => {
      if (this.child !== child || this.childGeneration !== generation) return;
      // 本地到期只取消挂起许可，绝不自动放行；worker 也会把审批标记为过期。
      this.cancelPermission(requestId, "expired");
    }, this.permissionTtlMs);
    timer.unref();
    // 该 toolCallId 已被权限请求确认为记忆工具；后续通用工具事件不再生成明文卡片。
    // 参数不满足 schema 时同样解除待定，让后续事件按普通工具恢复历史。
    if (toolCallId) {
      const pendingIds = this.cToolPendingIds.get(turnId);
      if (cTool) {
        let confirmed = this.cToolCallIds.get(turnId);
        if (!confirmed) {
          confirmed = new Set();
          this.cToolCallIds.set(turnId, confirmed);
        }
        confirmed.add(toolCallId);
      }
      pendingIds?.delete(toolCallId);
    }
    this.permissions.set(requestId, {
      rpcId: message.id,
      sessionId,
      turnId,
      ...(toolCallId ? { toolCallId } : {}),
      descriptor,
      options,
      ...(cTool ? { cTool } : {}),
      createdAt,
      expiresAt,
      timer,
      child,
      generation,
    });
    this.hooks.onPermission({
      requestId,
      turnId,
      // Worker 用精确工具名应用 C 工具规则；普通工具的既有分类保持不变。
      tool: cTool ?? (descriptor.kind === "shell" ? "shell" : descriptor.kind),
      summary: (cTool ? this.cToolSummary(cTool, input) : this.permissionSummary(descriptor, toolCall.title)).slice(0, 500),
      options,
      expiresAt,
      ...(toolCallId ? { toolCallId } : {}),
      ...(argsDigest ? { argsDigest } : {}),
      operation: descriptor,
      workspace: this.cwd,
    });
  }

  private handleSessionUpdate(params: AcpRecord): void {
    processAcpSessionUpdate({
      plan: this.plan,
      hooks: this.hooks,
      sessions: this.sessions,
      activeTurns: this.activeTurns,
      turns: this.turns,
      sessionConfigs: this.sessionConfigs,
      firstOutputTurns: this.firstOutputTurns,
      producedOutputTurns: this.producedOutputTurns,
      cToolCallIds: this.cToolCallIds,
      cToolPendingIds: this.cToolPendingIds,
      toolInputs: this.toolInputs,
      effortsFrom: (configs) => this.effortsFrom(configs),
      bumpToolEvent: (turnId) => this.bumpToolEvent(turnId),
      cToolNameFrom: (update) => this.cToolNameFrom(update),
      cToolAuditCard: (turnId, id, status, title) => this.cToolAuditCard(turnId, id, status, title),
      cToolAuditTitle: (tool, reason) => this.cToolAuditTitle(tool, reason),
      cToolInputValid: (tool, input) => this.cToolInputValid(tool, input),
      cToolShapedInput: (input) => this.cToolShapedInput(input),
      mergeTool: (turnId, update) => this.mergeTool(turnId, update),
    }, params);
  }

  private bumpToolEvent(turnId: string): void {
    this.toolEventCounts.set(turnId, (this.toolEventCounts.get(turnId) ?? 0) + 1);
    const turnCtx = this.turns.get(turnId);
    if (turnCtx) turnCtx.toolEvents += 1;
  }

  private mergeTool(turnId: string, update: AcpRecord): ToolActivity | undefined {
    let cache = this.toolCache.get(turnId);
    if (!cache) {
      cache = new Map();
      this.toolCache.set(turnId, cache);
    }
    return mergeAcpToolActivity(cache, update);
  }

  /** 从 ACP configOptions 中提取推理档位；只认 thought_level/effort，避免把 mode 当档位。 */
  private effortsFrom(configs: unknown): { options: EffortOption[]; current?: string } | undefined {
    return extractEffortsFrom(configs);
  }

  private configOptions(result: AcpRecord | undefined): AcpRecord[] {
    return result && Array.isArray(result.configOptions) ? result.configOptions as AcpRecord[] : [];
  }

  private modelConfigValue(configs: AcpRecord[], configId = "model"): string | undefined {
    const model = configs.find((item) => item.id === configId);
    return model && typeof model.currentValue === "string" ? model.currentValue : undefined;
  }

  private async delay(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** 设置模型后必须回读确认；旧值回声时重试一次，仍不一致则拒绝提交 prompt。 */
  private async applyModel(turnCtx: TurnContext, sessionId: string, model: string, configId = "model"): Promise<AcpRecord[]> {
    let configs: AcpRecord[] = [];
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await this.requestForTurn(turnCtx, "session/set_config_option", {
        sessionId,
        configId,
        value: model,
      }, this.initTimeoutMs);
      configs = this.configOptions(response);
      if (configs.length === 0) {
        throw new AcpTurnError("引擎未返回模型配置，无法确认模型已生效，已拒绝提交提示词", "before_accept", {
          ...(turnCtx.sessionId ? { sessionId: turnCtx.sessionId } : {}),
          promptSubmitted: false,
        });
      }
      if (this.modelConfigValue(configs, configId) === model) {
        this.sessionConfigs.set(sessionId, configs);
        return configs;
      }
      if (attempt === 0) await this.delay(100);
    }
    throw new AcpTurnError(
      `模型配置未确认：请求 ${model}，引擎回读 ${this.modelConfigValue(configs, configId) ?? "未知"}；已拒绝提交提示词`,
      "before_accept",
      { ...(turnCtx.sessionId ? { sessionId: turnCtx.sessionId } : {}), promptSubmitted: false },
    );
  }

  /** 设置档位后必须回读确认；旧值回声时重试一次，仍不一致则拒绝提交 prompt。 */
  private async applyEffort(turnCtx: TurnContext, sessionId: string, effort: string): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await this.requestForTurn(turnCtx, "session/set_config_option", {
        sessionId,
        configId: extractEffortsFrom(this.sessionConfigs.get(sessionId))?.configId ?? "effort",
        value: effort,
      }, this.initTimeoutMs);
      const configs = this.configOptions(response);
      this.sessionConfigs.set(sessionId, configs);
      const current = this.effortsFrom(configs)?.current;
      if (current === effort) return;
      if (attempt === 0) await this.delay(100);
    }
    throw new AcpTurnError(
      `推理档位未确认：请求 ${effort}；已拒绝提交提示词`,
      "before_accept",
      { ...(turnCtx.sessionId ? { sessionId: turnCtx.sessionId } : {}), promptSubmitted: false },
    );
  }

  /** 无连接或协议要求时，把本轮标成可解释的失败而不是伪造用户拒绝。 */
  failTurnForPermission(turnId: string, reason: string): void {
    const turnCtx = this.turns.get(turnId);
    if (!turnCtx || turnCtx.settled) return;
    this.recordTurnFailure(
      turnCtx,
      reason,
      turnCtx.promptSubmitted || turnCtx.producedOutput || turnCtx.toolEvents > 0 ? "unknown" : "before_accept",
    );
    void this.cancelTurn(turnId);
  }

  async startTurn(input: StartTurnInput): Promise<TurnResult> {
    const model = this.validateStartTurnInput(input);
    const turnCtx = this.createTurnContext(input.turnId);
    try {
      return await this.executeTurnPipeline(turnCtx, input, model);
    } catch (error) {
      if (turnCtx.cancelled) return this.cancelledTurnResult(turnCtx);
      return this.throwStartTurnFailure(turnCtx, error);
    } finally {
      await this.cleanupFinishedTurn(turnCtx, input.turnId);
    }
  }

  private validateStartTurnInput(input: StartTurnInput): string {
    if (this.taintedError) {
      throw new AcpTurnError(this.taintedError.message, "before_accept", { promptSubmitted: false });
    }
    const model = typeof input.model === "string" ? input.model.trim() : "";
    if (!model) {
      throw new AcpTurnError("本轮没有可用的模型，已停止派发", "before_accept", { promptSubmitted: false });
    }
    if (this.plan && input.sessionId) {
      throw new AcpTurnError("规划轮次必须使用独立新会话", "before_accept", { promptSubmitted: false });
    }
    return model;
  }

  private createTurnContext(turnId: string): TurnContext {
    const turnCtx: TurnContext = {
      turnId,
      stage: "init",
      cancelled: false,
      timedOut: false,
      promptSubmitted: false,
      producedOutput: false,
      toolEvents: 0,
      settled: false,
    };
    this.turns.set(turnId, turnCtx);
    this.toolCache.set(turnId, new Map());
    this.toolEventCounts.set(turnId, 0);
    return turnCtx;
  }

  private async executeTurnPipeline(turnCtx: TurnContext, input: StartTurnInput, model: string): Promise<TurnResult> {
    await this.initialize();
    if (!turnCtx.child && this.child) {
      turnCtx.child = this.child;
      turnCtx.childGeneration = this.childGeneration;
    }
    if (turnCtx.cancelled) return this.cancelledTurnResult(turnCtx);

    const opened = await this.openTurnSession(turnCtx, input);
    if (turnCtx.cancelled) return this.cancelledTurnResult(turnCtx);

    const configs = await this.configureTurnModel(turnCtx, opened.sessionId, model);
    if (turnCtx.cancelled) return this.cancelledTurnResult(turnCtx);

    const resolved = await this.resolveTurnEffortState(turnCtx, input, opened.sessionId, model, configs, opened.createdSession);
    if (turnCtx.cancelled) return this.cancelledTurnResult(turnCtx);

    await this.runBeforePromptHook(turnCtx, input.beforePrompt);
    if (turnCtx.cancelled) return this.cancelledTurnResult(turnCtx);

    return this.submitTurnPrompt(turnCtx, input, resolved.activeSessionId, resolved.createdSession, resolved);
  }

  private async openTurnSession(
    turnCtx: TurnContext,
    input: StartTurnInput,
  ): Promise<{ sessionId: string; createdSession: boolean }> {
    let createdSession = false;
    let openedConfig: AcpRecord[] | undefined;
    let session: AcpRecord | undefined;
    const requestedSessionId = !this.plan ? input.sessionId : undefined;
    if (requestedSessionId) {
      let reuseLoaded = true;
      if (!this.loadedSessions.has(requestedSessionId)) {
        try {
          openedConfig = await this.loadExistingTurnSession(turnCtx, requestedSessionId);
          if (turnCtx.cancelled) return { sessionId: requestedSessionId, createdSession: false };
        } catch (loadError) {
          if (turnCtx.cancelled) throw loadError;
          if (!input.recoverOnSessionLoadFailure) throw loadError;
          // 会话可能建立于另一台执行机（或引擎侧已清理）：恢复失败时自动新建会话继续本轮，
          // 避免历史会话在换机后每次发消息都直接报错。
          reuseLoaded = false;
          turnCtx.sessionLoadFailed = false;
          turnCtx.stage = "new";
          console.warn(
            `[aster] 恢复会话 ${requestedSessionId} 失败，已自动新建会话：${loadError instanceof Error ? loadError.message : String(loadError)}`,
          );
        }
      }
      if (reuseLoaded) session = { sessionId: requestedSessionId };
    }
    if (!session) {
      turnCtx.stage = "new";
      session = await this.requestForTurn(turnCtx, "session/new", { cwd: this.cwd, mcpServers: this.sessionMcpServers() }, this.sessionTimeoutMs);
      createdSession = true;
      if (turnCtx.cancelled) return { sessionId: "", createdSession };
    }
    const sessionId = String(session.sessionId ?? "");
    if (!sessionId) throw new Error("OpenCode 没有返回 ACP sessionId");
    turnCtx.sessionId = sessionId;
    this.loadedSessions.add(sessionId);
    const reportedConfigs = openedConfig ?? this.configOptions(session);
    if (reportedConfigs.length) this.sessionConfigs.set(sessionId, reportedConfigs);
    this.sessions.set(sessionId, input.turnId);
    this.activeTurns.set(input.turnId, sessionId);
    if (input.onSessionReady) {
      try {
        input.onSessionReady(sessionId);
      } catch (error) {
        throw new AcpTurnError(
          `本机工具能力绑定失败：${error instanceof Error ? error.message : String(error)}；已拒绝提交提示词`,
          "before_accept",
          { sessionId, promptSubmitted: false },
        );
      }
    }
    return { sessionId, createdSession };
  }

  private async loadExistingTurnSession(turnCtx: TurnContext, sessionId: string): Promise<AcpRecord[] | undefined> {
    turnCtx.stage = "load";
    // 会话存在时恢复很快；引擎对未知会话可能一直不回包，因此这里用较短的超时，
    // 失败后由调用方自动新建会话，避免历史会话长时间卡住。
    const loadTimeoutMs = Math.max(1_000, Math.min(this.sessionTimeoutMs, 15_000));
    try {
      const loaded = await this.requestForTurn(turnCtx, "session/load", {
        sessionId,
        cwd: this.cwd,
        mcpServers: this.sessionMcpServers(),
      }, loadTimeoutMs);
      return this.configOptions(loaded);
    } catch (loadError) {
      if (turnCtx.cancelled) throw loadError;
      const reason = loadError instanceof Error ? loadError.message : String(loadError);
      turnCtx.sessionLoadFailed = true;
      throw new AcpTurnError(`恢复上次会话失败，可用新会话重试：${reason}`, "before_accept", {
        sessionId,
        promptSubmitted: false,
        producedOutput: false,
        toolEvents: 0,
        sessionLoadFailed: true,
      });
    }
  }

  private async configureTurnModel(turnCtx: TurnContext, sessionId: string, model: string): Promise<AcpRecord[]> {
    turnCtx.stage = "config";
    if (this.engineKind !== "generic") return this.applyModel(turnCtx, sessionId, model);
    if (model === "default") return this.sessionConfigs.get(sessionId) ?? [];
    const modelConfig = this.sessionConfigs.get(sessionId)?.find((option) => option.category === "model" || option.id === "model");
    if (modelConfig) return this.applyModel(turnCtx, sessionId, model, String(modelConfig.id));
    await this.requestForTurn(turnCtx, "session/set_model", { sessionId, modelId: model }, this.initTimeoutMs);
    return [];
  }

  private async resolveTurnEffortState(
    turnCtx: TurnContext,
    input: StartTurnInput,
    sessionId: string,
    model: string,
    configs: AcpRecord[],
    createdSession: boolean,
  ): Promise<{
    activeSessionId: string;
    createdSession: boolean;
    effectiveEffort?: string;
    effortConfirmed: boolean;
    effortResetApplied: boolean;
    sessionRebuilt: boolean;
    effortOptions?: { options: EffortOption[]; current?: string };
  }> {
    const effortOptions = this.effortsFrom(configs);
    const requestedEffort = typeof input.effort === "string" ? input.effort.trim() : "";
    if (requestedEffort) {
      return this.applyRequestedEffort(turnCtx, sessionId, requestedEffort, createdSession, effortOptions);
    }
    return this.applyDefaultOrResetEffort(turnCtx, input, sessionId, model, createdSession, effortOptions);
  }

  private async applyRequestedEffort(
    turnCtx: TurnContext,
    sessionId: string,
    requestedEffort: string,
    createdSession: boolean,
    effortOptions?: { options: EffortOption[]; current?: string },
  ) {
    if (!effortOptions) {
      throw new AcpTurnError("该模型未提供推理档位，无法应用所选项；已拒绝提交提示词", "before_accept", {
        ...(turnCtx.sessionId ? { sessionId: turnCtx.sessionId } : {}),
        promptSubmitted: false,
      });
    }
    if (!effortOptions.options.some((option) => option.value === requestedEffort)) {
      throw new AcpTurnError(
        `该模型不支持推理档位 ${requestedEffort}；可选 ${effortOptions.options.map((option) => option.value).join("/")}，已拒绝提交提示词`,
        "before_accept",
        { ...(turnCtx.sessionId ? { sessionId: turnCtx.sessionId } : {}), promptSubmitted: false },
      );
    }
    await this.applyEffort(turnCtx, sessionId, requestedEffort);
    return {
      activeSessionId: sessionId,
      createdSession,
      effectiveEffort: requestedEffort,
      effortConfirmed: true,
      effortResetApplied: false,
      sessionRebuilt: false,
      effortOptions,
    };
  }

  private async applyDefaultOrResetEffort(
    turnCtx: TurnContext,
    input: StartTurnInput,
    sessionId: string,
    model: string,
    createdSession: boolean,
    effortOptions?: { options: EffortOption[]; current?: string },
  ) {
    const currentEffort = effortOptions?.current;
    const needsReset = input.resetEffort === true || (this.engineKind !== "generic" && currentEffort !== undefined && currentEffort !== "default");
    const base = {
      activeSessionId: sessionId,
      createdSession,
      effectiveEffort: currentEffort,
      effortConfirmed: false,
      effortResetApplied: false,
      sessionRebuilt: false,
      effortOptions,
    };
    if (!needsReset) return base;
    if (!effortOptions) return { ...base, effortResetApplied: input.resetEffort === true };
    if (currentEffort === "default") return { ...base, effectiveEffort: "default", effortConfirmed: true, effortResetApplied: true };
    const defaultEffort = effortOptions.options.find((option) => option.value === "default")?.value;
    if (defaultEffort) {
      await this.applyEffort(turnCtx, sessionId, defaultEffort);
      return { ...base, effectiveEffort: defaultEffort, effortConfirmed: true, effortResetApplied: true };
    }
    return this.rebuildSessionForEffortReset(turnCtx, input.turnId, model);
  }

  private async rebuildSessionForEffortReset(turnCtx: TurnContext, turnId: string, model: string) {
    if (this.cTools) {
      throw new AcpTurnError(
        "本机工具轮次不允许重建 ACP 会话；请先在设置中清空推理档位后重试",
        "before_accept",
        { ...(turnCtx.sessionId ? { sessionId: turnCtx.sessionId } : {}), promptSubmitted: false },
      );
    }
    turnCtx.stage = "new";
    const rebuilt = await this.requestForTurn(turnCtx, "session/new", { cwd: this.cwd, mcpServers: this.sessionMcpServers() }, this.sessionTimeoutMs);
    if (turnCtx.cancelled) {
      return {
        activeSessionId: turnCtx.sessionId ?? "",
        createdSession: true,
        effectiveEffort: undefined,
        effortConfirmed: false,
        effortResetApplied: true,
        sessionRebuilt: false,
        effortOptions: undefined,
      };
    }
    const rebuiltSessionId = String(rebuilt.sessionId ?? "");
    if (!rebuiltSessionId) {
      throw new AcpTurnError("档位已清空但无法重建 ACP 会话，已拒绝沿用旧档位提交提示词", "before_accept", {
        ...(turnCtx.sessionId ? { sessionId: turnCtx.sessionId } : {}),
        promptSubmitted: false,
      });
    }
    turnCtx.sessionId = rebuiltSessionId;
    this.loadedSessions.add(rebuiltSessionId);
    this.sessions.set(rebuiltSessionId, turnId);
    this.activeTurns.set(turnId, rebuiltSessionId);
    turnCtx.stage = "config";
    this.sessionConfigs.set(rebuiltSessionId, this.configOptions(rebuilt));
    const configs = await this.configureTurnModel(turnCtx, rebuiltSessionId, model);
    const effortOptions = this.effortsFrom(configs);
    const rebuiltCurrent = effortOptions?.current;
    const effectiveEffort = rebuiltCurrent && effortOptions?.options.some((option) => option.value === rebuiltCurrent)
      ? rebuiltCurrent
      : undefined;
    turnCtx.sessionRebuilt = true;
    return {
      activeSessionId: rebuiltSessionId,
      createdSession: true,
      effectiveEffort,
      effortConfirmed: false,
      effortResetApplied: true,
      sessionRebuilt: true,
      effortOptions,
    };
  }

  private async runBeforePromptHook(turnCtx: TurnContext, beforePrompt?: () => Promise<void>): Promise<void> {
    if (!beforePrompt) return;
    try {
      await beforePrompt();
    } catch (error) {
      if (turnCtx.cancelled) return;
      throw new AcpTurnError(
        error instanceof Error ? error.message : String(error),
        "before_accept",
        {
          ...(turnCtx.sessionId ? { sessionId: turnCtx.sessionId } : {}),
          promptSubmitted: false,
          producedOutput: turnCtx.producedOutput,
          toolEvents: turnCtx.toolEvents,
        },
      );
    }
  }

  private async submitTurnPrompt(
    turnCtx: TurnContext,
    input: StartTurnInput,
    activeSessionId: string,
    createdSession: boolean,
    effortState: TurnEffortState,
  ): Promise<TurnResult> {
    turnCtx.stage = "prompt";
    turnCtx.promptSubmitted = true;
    this.hooks.onEvent(input.turnId, { type: "phase", phase: "prompt_sent", at: Date.now() });
    const useWatchdog = this.promptTimeoutMs >= 30_000;
    const effectiveTimeout = useWatchdog ? 0 : this.promptTimeoutMs;
    const runPrompt = (blocks: unknown[]) => {
      const call = () => this.requestForTurn(turnCtx, "session/prompt", { sessionId: activeSessionId, prompt: blocks }, effectiveTimeout);
      if (!useWatchdog) return call();
      return runWithAcpWatchdog({
        run: call,
        isSettled: () => turnCtx.settled || turnCtx.cancelled,
        getLastActivityAt: () => this.lastActivityAt,
        getPid: () => this.child?.pid,
        onStall: (reason) => {
          this.recordTurnFailure(turnCtx, reason, "unknown", true);
          this.cancelPermissionsForTurn(turnCtx.turnId, "turn_timeout");
          void this.dispose(reason).catch(() => {});
        },
      });
    };
    let result = await runPrompt(buildAcpPromptBlocks(input, createdSession));
    let stopReason = String(result.stopReason ?? "end_turn");
    for (let i = 0; !turnCtx.cancelled && isTruncatedStopReason(stopReason) && i < 6; i += 1) {
      this.hooks.onEvent(input.turnId, { type: "thought.delta", delta: "\n（内容达到单次输出上限，正在自动续写剩余部分…）\n" });
      result = await runPrompt([{ type: "text", text: OUTPUT_CONTINUATION_PROMPT }]);
      stopReason = String(result.stopReason ?? "end_turn");
    }
    if (turnCtx.cancelled) return this.cancelledTurnResult(turnCtx);
    writeUsageProbe(result);
    return {
      sessionId: activeSessionId, stopReason, usage: result.usage ?? result._meta,
      promptSubmitted: turnCtx.promptSubmitted, producedOutput: turnCtx.producedOutput, toolEvents: turnCtx.toolEvents,
      ...(effortState.effectiveEffort ? { effort: effortState.effectiveEffort } : {}), ...(effortState.effortConfirmed ? { effortConfirmed: true } : {}),
      ...(effortState.effortResetApplied ? { effortResetApplied: true } : {}), ...(effortState.sessionRebuilt ? { sessionRebuilt: true } : {}),
      ...(effortState.effortOptions ? { effortOptions: effortState.effortOptions.options } : {}),
    };
  }

  private throwStartTurnFailure(turnCtx: TurnContext, error: unknown): never {
    throw buildAcpTurnFailureError(turnCtx, error, this.currentTaintedError());
  }

  private async cleanupFinishedTurn(turnCtx: TurnContext, turnId: string): Promise<void> {
    turnCtx.settled = true;
    if (turnCtx.cancelGraceTimer) {
      clearTimeout(turnCtx.cancelGraceTimer);
      turnCtx.cancelGraceTimer = undefined;
    }
    const activeSessionId = this.activeTurns.get(turnId);
    for (const [id, permission] of this.permissions) {
      if (permission.turnId === turnId || (activeSessionId && permission.sessionId === activeSessionId)) {
        this.cancelPermission(id, "turn_finished");
      }
    }
    if (activeSessionId) {
      this.sessions.delete(activeSessionId);
      this.sessionConfigs.delete(activeSessionId);
    }
    for (const map of [
      this.turns, this.activeTurns, this.toolCache, this.toolInputs, this.cToolCallIds,
      this.cToolPendingIds, this.cancelled, this.producedOutputTurns, this.firstOutputTurns, this.toolEventCounts,
    ]) {
      map.delete(turnId);
    }
    if (this.disposing) {
      try {
        await this.disposing;
      } catch (disposeError) {
        if (!this.taintedError) {
          this.taintedError = disposeError instanceof Error ? disposeError : new Error(String(disposeError));
        }
      }
    }
    if (!turnCtx.cancelled) {
      const tainted = this.currentTaintedError();
      if (tainted) throw buildAcpTaintedTurnError(turnCtx, tainted);
    }
  }

  async cancelTurn(turnId: string): Promise<void> {
    const turnCtx = this.turns.get(turnId);
    if (!turnCtx || turnCtx.settled) return;
    turnCtx.cancelled = true;
    this.cancelled.add(turnId);
    this.cancelPermissionsForTurn(turnId, "turn_cancelled");
    if (turnCtx.sessionId && this.child && turnCtx.child === this.child) {
      try {
        this.notify("session/cancel", { sessionId: turnCtx.sessionId });
      } catch {
        // 管道已关闭时忽略通知写入失败，由后续宽限销毁或退出收敛。
      }
    }
    if (!turnCtx.cancelGraceTimer) {
      const targetGeneration = turnCtx.childGeneration;
      const targetChild = turnCtx.child;
      turnCtx.cancelGraceTimer = setTimeout(() => {
        if (turnCtx.settled) return;
        if (targetGeneration !== undefined && this.childGeneration !== targetGeneration) return;
        if (targetChild && this.child !== targetChild) return;
        this.recordTurnFailure(
          turnCtx,
          "OpenCode 轮次取消超时，已强制终止进程",
          turnCtx.promptSubmitted || turnCtx.producedOutput || turnCtx.toolEvents > 0 ? "unknown" : "before_accept",
          false,
        );
        void this.dispose(turnCtx.failureReason).catch(() => {
          // dispose 的失败会记录为 taintedError，并由 startTurn finally 抛出。
        });
      }, this.cancelGraceMs);
      turnCtx.cancelGraceTimer.unref();
    }
  }

  /** 内部取消只回 cancelled，绝不使用 allow 选项。云端取消必须带 turnId，防止 requestId 碰撞误取消其他 turn。 */
  cancelPermission(requestId: string, reason: string, expectedTurnId?: string): boolean {
    const permission = this.permissions.get(requestId);
    if (!permission) return false;
    if (expectedTurnId !== undefined && expectedTurnId !== permission.turnId) return false;
    this.permissions.delete(requestId);
    if (permission.timer) clearTimeout(permission.timer);
    void this.writePermissionOutcome(permission, { outcome: { outcome: "cancelled" } });
    return true;
  }

  /**
   * 云端审批决策的唯一入口。只允许在本地 permission 上下文、绑定字段和期限全部匹配时
   * 写入 ACP；写入结果用回调确认，不把 stdin.write 的布尔背压信号当作失败。
   */
  async answerPermission(
    requestId: string,
    optionId?: string,
    decision?: "allow" | "always" | "deny",
    binding: PermissionBinding = {},
  ): Promise<PermissionAnswerResult> {
    const permission = this.permissions.get(requestId);
    if (!permission) return "not_found";
    if (!binding.turnId || binding.turnId !== permission.turnId) return "mismatch";
    // toolCallId 必须双方严格一致：本地有值而远端缺失（或相反）都拒绝。
    // 双方都为空的兼容情形显式定义为“无工具标识”，仅此时允许通过。
    if ((binding.toolCallId ?? "") !== (permission.toolCallId ?? "")) return "mismatch";
    if (typeof binding.expiresAt !== "number" || !Number.isFinite(binding.expiresAt)) return "mismatch";
    const now = this.now();
    const effectiveExpiry = Math.min(permission.expiresAt, binding.expiresAt);
    if (now >= effectiveExpiry) {
      this.cancelPermission(requestId, "expired");
      return "expired";
    }
    if (!decision) return "mismatch";
    const selected = permission.options.find((option) => option.id === optionId);
    let chosen: ApprovalOption | undefined;
    if (decision === "deny") {
      if (optionId !== undefined && (!selected || !selected.kind.startsWith("reject"))) return "mismatch";
      chosen = selected ?? permission.options.find((option) => option.kind.startsWith("reject"));
      if (!chosen) return "mismatch";
    } else {
      if (!selected || !selected.kind.startsWith("allow")) return "mismatch";
      chosen = selected;
      // 复用授权由 Worker 每次权威判定；daemon 不再按 kind/rawInput 建立本地缓存。
      // decision 仍接受 "always" 以兼容旧客户端，但它只代表这一次的允许。
    }
    this.permissions.delete(requestId);
    if (permission.timer) clearTimeout(permission.timer);
    if (decision === "deny" && permission.cTool) {
      const turnCtx = this.turns.get(permission.turnId);
      if (turnCtx && !turnCtx.failureReason) {
        turnCtx.failureReason = "用户拒绝了记忆工具调用，本轮已停止；未执行该工具，也不会自动重发";
      }
    }
    const written = await this.writePermissionOutcome(permission, {
      outcome: { outcome: "selected", optionId: chosen.id },
    });
    return written ? "answered" : "send_failed";
  }

  private writePermissionOutcome(permission: PendingPermission, result: AcpRecord): Promise<boolean> {
    const child = this.child;
    if (!child || child !== permission.child || !child.stdin.writable) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(ok);
      };
      timer = setTimeout(() => done(false), 5000);
      timer.unref();
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: permission.rpcId, result })}\n`, (error) => done(!error));
      } catch {
        done(false);
      }
    });
  }

  /**
   * P1：无提示词的短生命周期配置探测。
   * 只建立一次性 ACP 会话、设置模型并回读配置；不提交 prompt、不注入 MCP、不加载用户历史。
   */
  async probeModels(): Promise<AcpEngineModelSpec[]> {
    await this.initialize();
    const child = this.child;
    if (!child) throw new Error("ACP 未启动");
    const created = await this.requestOnChild(child, this.childGeneration, "session/new", { cwd: this.cwd, mcpServers: [] }, this.sessionTimeoutMs);
    return parseAcpProbeModels(created, this.configOptions(created));
  }

  async probeConfig(model: string): Promise<{
    status: "ok" | "unsupported";
    efforts?: EffortOption[];
    current?: string;
    confirmedModel: string;
  }> {
    if (this.taintedError) throw this.taintedError;
    await this.initialize();
    const child = this.child;
    if (!child) throw new Error("OpenCode ACP 尚未启动");
    const generation = this.childGeneration;
    return runAcpConfigProbe({
      cwd: this.cwd,
      engineKind: this.engineKind,
      model,
      sessionTimeoutMs: this.sessionTimeoutMs,
      initTimeoutMs: this.initTimeoutMs,
      request: (method, payload, timeoutMs) => this.requestOnChild(child, generation, method, payload, timeoutMs),
      configOptions: (res) => this.configOptions(res),
      modelConfigValue: (configs, configId) => this.modelConfigValue(configs, configId),
      effortsFrom: (configs) => this.effortsFrom(configs),
      delay: (ms) => this.delay(ms),
    });
  }

  dispose(reason = "OpenCode ACP 已停止"): Promise<void> {
    if (this.taintedError) return Promise.reject(this.taintedError);
    if (this.disposing) return this.disposing;
    const child = this.child;
    if (!child) return Promise.resolve();

    let resolveDispose!: () => void;
    let rejectDispose!: (error: Error) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveDispose = resolve;
      rejectDispose = reject;
    });
    this.disposing = promise;

    this.processExited(new Error(reason), child);

    const terminateOpts: TerminateChildTreeOptions = {
      ...(this.terminateOptions ?? {}),
      ...(this.terminateTimeoutMs !== undefined && this.terminateOptions?.timeoutMs === undefined
        ? { timeoutMs: this.terminateTimeoutMs }
        : {}),
    };

    const failDispose = (error: Error) => {
      this.taintedError = error;
      if (this.disposing === promise) this.disposing = undefined;
      rejectDispose(error);
    };
    void terminateChildTree(child, terminateOpts).then(
      () => {
        if (this.testDisposeFailure) {
          failDispose(new Error(this.testDisposeFailure));
          return;
        }
        if (this.disposing === promise) this.disposing = undefined;
        resolveDispose();
      },
      (error) => failDispose(error instanceof Error ? error : new Error(String(error))),
    );
    return promise;
  }
}
