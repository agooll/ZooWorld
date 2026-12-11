import type {
  ApprovalInfo,
  FailureClass,
  ToolActivity,
  TraceApprovalInfo,
  TraceCounts,
  TraceMemorySelection,
  TraceOutcome,
  TracePhase,
  TracePhaseKind,
  TraceToolInfo,
  TraceUsageStatus,
  TurnStatus,
  TurnTraceInfo,
  UsageInfo,
} from "../../../packages/protocol/src/index.ts";

export interface TraceEvent {
  kind: string;
  key: string;
  at: number;
  payload: Record<string, unknown>;
}

export interface TraceTurn {
  id: string;
  threadId: string;
  status: TurnStatus;
  createdAt: number;
  endedAt?: number;
  model?: string;
  effort?: string;
  effortConfirmed?: string;
  error?: string;
  failureClass?: FailureClass;
  stopReason?: string;
  usage?: UsageInfo;
}

const MAX_SUMMARY = 1200;
const MAX_ERROR = 800;

/** 凭据字段名：同时用于对象键，以及文本里的 `key: value` / `"key": "value"`。 */
const SECRET_FIELD = "authorization|proxy[-_]?authorization|password|passwd|secret|token|(?:refresh|access|id|auth|user|session)[-_]?token|api[-_]?key|access[-_]?key|private[-_]?key|cookie|credential|client[-_]?secret|session[-_]?id";
const SECRET_KEY = new RegExp(`(?:${SECRET_FIELD})`, "i");

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[已脱敏]"],
  // 其他认证方案：Authorization: Basic xxx / Digest xxx
  [/((?:proxy[-_])?authorization\s*[:=]\s*)(?:basic|digest|token|apikey|bearer)\s+[^\s,;"]+/gi, "$1[已脱敏]"],
  // 命令行长参数：--client-secret value / --api-key=value
  [/((?:^|\s)--?[a-z0-9-]*(?:token|secret|password|passwd|api-?key|credential)[a-z0-9-]*)(\s+|=)("[^"]*"|'[^']*'|\S+)/gi, "$1$2[已脱敏]"],
  // 非引号键：apiKey=... / token: ... / password '...'（含 USER_TOKEN= / --client-secret=）
  [/((?:authorization|client[-_]?secret|api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password)\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1[已脱敏]"],
  // JSON / JS 对象： "apiKey": "value"（ACP 实际把对象序列化成 JSON 文本；可在日志前缀中）
  [new RegExp(`("(?:${SECRET_FIELD})"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`, "gi"), '$1"[已脱敏]"'],
  // 同一形态的非字符串值：{"token":123}
  [new RegExp(`("(?:${SECRET_FIELD})"\\s*:\\s*)(?:true|false|null|-?\\d+(?:\\.\\d+)?)`, "gi"), '$1"[已脱敏]"'],
  // 已被转义一次的 JSON 字符串： \"apiKey\":\"value\"
  [new RegExp(`(\\\\"(?:${SECRET_FIELD})\\\\"\\s*:\\s*)\\\\"[\\s\\S]*?\\\\"`, "gi"), '$1\\"[已脱敏]\\"'],
  [/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[已脱敏]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[已脱敏]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[已脱敏]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[已脱敏]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[已脱敏]"],
];

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…（已截断）` : value;
}

function redactTextAt(value: string, max: number, depth: number): string {
  let text = value;
  // 整段就是 JSON 时按字段名递归脱敏，覆盖嵌套对象与 JSON 字符串里的 JSON。
  const trimmed = text.trim();
  if (depth < 4 && (trimmed.startsWith("{") || trimmed.startsWith("["))) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed !== null && typeof parsed === "object") text = JSON.stringify(redactValue(parsed, depth + 1));
    } catch { /* 不是完整 JSON，走文本规则 */ }
  }
  for (const [pattern, replacement] of SECRET_PATTERNS) text = text.replace(pattern, replacement);
  return clip(text, max);
}

/** 在持久化和响应边界统一脱敏，避免新的执行过程记录带出凭据。 */
export function redactText(value: string, max = MAX_SUMMARY): string {
  return redactTextAt(value, max, 0);
}

export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[已截断]";
  if (typeof value === "string") {
    // JSON 字符串里可能再嵌套一层 JSON，按剩余深度继续解析。
    return redactTextAt(value, MAX_SUMMARY, depth);
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redactValue(item, depth + 1));
  if (typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 50)) {
      result[key] = SECRET_KEY.test(key) ? "[已脱敏]" : redactValue(item, depth + 1);
    }
    return result;
  }
  return redactTextAt(String(value), MAX_SUMMARY, depth);
}

function usageStatus(usage: UsageInfo | undefined): TraceUsageStatus {
  if (!usage) return "unavailable";
  const any = usage.inputTokens !== undefined || usage.outputTokens !== undefined || usage.totalTokens !== undefined || usage.costUsd !== undefined;
  if (!any) return "unavailable";
  return usage.inputTokens !== undefined && usage.outputTokens !== undefined ? "complete" : "partial";
}

function outcome(turn: TraceTurn): TraceOutcome {
  if (turn.status === "completed") return "completed";
  if (turn.status === "cancelled") return "cancelled";
  if (turn.status === "failed") return turn.failureClass === "unknown" ? "result_unknown" : "failed";
  if (turn.status === "waiting_approval") return "waiting_approval";
  if (turn.status === "waiting_daemon") return "waiting_daemon";
  if (turn.status === "running") return "running";
  return "queued";
}

/**
 * 未收到结束事件时保留可选 endedAt：UI 才能按当前时刻画实时区间，
 * 而不是把采样瞬间伪装成结束时间。
 */
function phase(kind: TracePhaseKind, startedAt: number | undefined, endedAt: number | undefined): TracePhase | undefined {
  if (startedAt === undefined || !Number.isFinite(startedAt)) return undefined;
  if (endedAt === undefined) return { kind, startedAt };
  if (!Number.isFinite(endedAt) || endedAt < startedAt) return undefined;
  return { kind, startedAt, endedAt };
}

function isLiveOutcome(outcome: TraceOutcome): boolean {
  return outcome === "queued" || outcome === "running" || outcome === "waiting_approval" || outcome === "waiting_daemon";
}

function eventAt(events: TraceEvent[], key: string): number | undefined {
  return events.find((event) => event.key === key)?.at;
}

function toolFromActivity(tool: ToolActivity): TraceToolInfo {
  return {
    id: tool.id,
    name: redactText(tool.title || tool.id, 300),
    kind: redactText(tool.kind, 100),
    status: tool.status,
    startedAt: tool.startedAt,
    endedAt: tool.endedAt,
    timed: tool.startedAt !== undefined && tool.endedAt !== undefined,
    ...(tool.error ? { error: redactText(tool.error, MAX_ERROR) } : {}),
    ...(tool.input !== undefined ? { inputSummary: redactText(tool.input) } : {}),
    ...(tool.output !== undefined ? { outputSummary: redactText(tool.output) } : {}),
  };
}

function mergeTools(
  messageTools: ToolActivity[],
  events: TraceEvent[],
  approvals: TraceApprovalInfo[],
): TraceToolInfo[] {
  const tools = new Map<string, TraceToolInfo>();
  for (const tool of messageTools) tools.set(tool.id, toolFromActivity(tool));
  for (const event of events) {
    if (!event.key.startsWith("tool:")) continue;
    const id = typeof event.payload.toolId === "string" ? event.payload.toolId : "";
    if (!id) continue;
    let tool = tools.get(id);
    if (!tool) {
      tool = {
        id,
        name: typeof event.payload.name === "string" ? redactText(event.payload.name, 300) : id,
        kind: typeof event.payload.kind === "string" ? redactText(event.payload.kind, 100) : "tool",
        status: "running",
        timed: false,
      };
      tools.set(id, tool);
    }
    if (event.key.endsWith(":start")) {
      tool.startedAt = Math.min(tool.startedAt ?? event.at, event.at);
    } else if (event.key.endsWith(":end")) {
      tool.endedAt = Math.max(tool.endedAt ?? event.at, event.at);
      tool.status = event.payload.status === "completed" ? "completed" : event.payload.status === "failed" ? "failed" : tool.status;
      if (typeof event.payload.error === "string" && event.payload.error) {
        tool.error = redactText(event.payload.error, MAX_ERROR);
      }
    }
    tool.timed = tool.startedAt !== undefined && tool.endedAt !== undefined;
  }
  for (const tool of tools.values()) {
    const approval = approvals.find((item) => item.toolCallId && item.toolCallId === tool.id);
    if (!approval) continue;
    tool.approvalId = approval.id;
    tool.approvalStatus = approval.status;
    tool.approvalDecision = approval.decision;
    if (approval.status === "denied") {
      tool.denied = true;
      tool.error = undefined;
    }
  }
  return [...tools.values()].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0) || a.name.localeCompare(b.name));
}

function countsFor(tools: TraceToolInfo[], approvals: TraceApprovalInfo[], result: TraceOutcome): TraceCounts {
  const toolErrors = tools.filter((tool) => tool.status === "failed" && !tool.denied).length;
  const turnError = result === "failed" || result === "result_unknown";
  return {
    tools: tools.length,
    toolErrors,
    errors: toolErrors + (turnError && toolErrors === 0 ? 1 : 0),
    approvals: approvals.length,
    approvalsAllowed: approvals.filter((approval) => approval.status === "allowed").length,
    approvalsDenied: approvals.filter((approval) => approval.status === "denied").length,
    approvalsPending: approvals.filter((approval) => approval.status === "pending").length,
    approvalsDispatching: approvals.filter((approval) => approval.status === "dispatching").length,
    approvalsExpired: approvals.filter((approval) => approval.status === "expired").length,
    approvalsUnknown: approvals.filter((approval) => approval.status === "unknown").length,
  };
}

function notesFor(input: {
  observed: boolean;
  timed: boolean;
  usage: TraceUsageStatus;
  outcome: TraceOutcome;
  tools: TraceToolInfo[];
  approvals: TraceApprovalInfo[];
  live: boolean;
  openPhase: boolean;
  unreportedTools: number;
}): string[] {
  const notes: string[] = [];
  if (!input.observed) {
    notes.push("本轮没有采集到执行事件（旧记录），只保留轮次起止时间；阶段和工具时间未记录。");
    return notes;
  }
  notes.push("ACP 不提供模型内部步骤；「模型响应」是从提交提示到轮次结束的观测区间。");
  if (!input.timed) notes.push("本轮已开始，但还没有收到可用的阶段时间，时间轴暂不完整。");
  if (input.live) notes.push("轮次仍在进行，时间轴按当前时刻实时计算；收到结束事件后冻结。");
  if (!input.live && input.openPhase) notes.push("轮次结束时仍有阶段没有收到结束事件，该段长度是观测到的最后位置，不代表精确结束时间。");
  if (input.tools.some((tool) => tool.timed)) notes.push("工具起止时间是 daemon 收到 ACP 状态更新的时间。");
  if (input.unreportedTools > 0) notes.push(`${input.unreportedTools} 个工具在轮次结束时没有回报结果，显示为「结果未回报」，不能视为成功或失败。`);
  if (input.usage === "unavailable") notes.push("本轮未上报 Token 与费用，未按 0 计。");
  if (input.usage === "partial") notes.push("本轮只上报了部分 Token 字段，标星号的数值不完整。");
  if (input.approvals.length > 0) notes.push("允许只表示你批准了操作，不代表工具执行成功；拒绝单独计数，不算执行失败。");
  if (input.approvals.some((approval) => approval.status === "dispatching")) notes.push("审批已提交，正在等待执行端确认；确认前不会显示为已允许。");
  if (input.approvals.some((approval) => approval.status === "expired")) notes.push("有审批已过期，相关操作未执行。");
  if (input.approvals.some((approval) => approval.status === "unknown")) notes.push("有审批结果未知，系统不会自动重试，需要人工核查。");
  if (input.outcome === "result_unknown") notes.push("daemon 断开或副作用不确定，系统不会自动重试，需要人工确认。");
  return notes;
}

export function buildTurnTrace(input: {
  turn: TraceTurn;
  events: TraceEvent[];
  messageTools: ToolActivity[];
  approvals: ApprovalInfo[];
  memorySelection?: TraceMemorySelection;
  now: number;
}): TurnTraceInfo {
  const { turn } = input;
  const events = [...input.events].sort((a, b) => a.at - b.at || a.key.localeCompare(b.key));
  const approvals: TraceApprovalInfo[] = input.approvals
    .map((approval) => ({
      id: approval.id,
      tool: redactText(approval.tool, 300),
      ...(approval.toolCallId ? { toolCallId: approval.toolCallId } : {}),
      summary: redactText(approval.summary, MAX_ERROR),
      status: approval.status,
      ...(approval.decision ? { decision: approval.decision } : {}),
      ...(approval.auto ? { auto: true } : {}),
      ...(approval.autoReason ? { autoReason: approval.autoReason } : {}),
      requestedAt: approval.createdAt,
      ...(approval.decidedAt !== undefined ? { decidedAt: approval.decidedAt } : {}),
    }))
    .sort((a, b) => a.requestedAt - b.requestedAt);

  const result = outcome(turn);
  const live = isLiveOutcome(result);
  const sentAt = eventAt(events, "phase:sent");
  const acceptedAt = eventAt(events, "phase:accepted");
  const promptAt = eventAt(events, "phase:prompt_sent");

  const observed = events.some((event) => event.key.startsWith("phase:") || event.key.startsWith("tool:") || event.key.startsWith("approval:"));
  const hasPhaseEvents = events.some((event) => event.key.startsWith("phase:"));
  // 旧记录没有阶段事件时不能凭 createdAt 编造阶段；进行中的轮次可以显示正在排队的开放区间。
  // 缺少结束事件时保持区间开放，由 UI 按当前时刻绘制；绝不把采样时刻写成 endedAt。
  const phases = hasPhaseEvents || live
    ? [
        phase("queued", turn.createdAt, sentAt ?? acceptedAt),
        phase("daemon_wait", sentAt, acceptedAt),
        phase("prepare", acceptedAt, promptAt),
        phase("response", promptAt, turn.endedAt),
      ].filter((item): item is TracePhase => item !== undefined)
    : [];

  const tools = mergeTools(input.messageTools, events, approvals);
  const usage = usageStatus(turn.usage);
  const openPhase = !live && phases.some((item) => item.endedAt === undefined);
  const unreportedTools = live ? 0 : tools.filter((tool) => tool.startedAt !== undefined && tool.endedAt === undefined).length;

  return {
    turnId: turn.id,
    threadId: turn.threadId,
    ...(turn.model ? { model: redactText(turn.model, 200) } : {}),
    ...(turn.effort ? { effort: redactText(turn.effort, 40) } : {}),
    ...(turn.effortConfirmed ? { effortConfirmed: redactText(turn.effortConfirmed, 40) } : {}),
    status: turn.status,
    outcome: result,
    startedAt: turn.createdAt,
    ...(turn.endedAt !== undefined ? { endedAt: turn.endedAt } : {}),
    ...(turn.endedAt !== undefined ? { durationMs: Math.max(0, turn.endedAt - turn.createdAt) } : {}),
    observed,
    timed: phases.length > 0,
    phases,
    tools,
    approvals,
    ...(turn.error ? { error: redactText(turn.error, MAX_ERROR) } : {}),
    ...(turn.failureClass ? { failureClass: turn.failureClass } : {}),
    ...(turn.stopReason ? { stopReason: redactText(turn.stopReason, MAX_ERROR) } : {}),
    ...(turn.usage ? { usage: turn.usage } : {}),
    usageStatus: usage,
    counts: countsFor(tools, approvals, result),
    ...(input.memorySelection ? { memorySelection: input.memorySelection } : {}),
    notes: notesFor({
      observed,
      timed: phases.length > 0,
      usage,
      outcome: result,
      tools,
      approvals,
      live,
      openPhase,
      unreportedTools,
    }),
  };
}
