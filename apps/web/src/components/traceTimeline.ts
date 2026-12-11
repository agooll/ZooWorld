import type { TraceApprovalInfo, TracePhaseKind, TraceOutcome, TurnTraceInfo } from "../shared/types.ts";

export function liveOutcome(outcome: TraceOutcome): boolean {
  return outcome === "running" || outcome === "queued" || outcome === "waiting_approval" || outcome === "waiting_daemon";
}

export function formatDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} 秒`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes} 分 ${seconds} 秒`;
}

export const phaseLabels: Record<TracePhaseKind, string> = {
  queued: "排队",
  daemon_wait: "等待本地 daemon",
  prepare: "本地准备",
  response: "模型响应",
};

/**
 * 未结束区间的采样上限：
 * - 进行中的轮次按当前时刻实时增长；
 * - 已终态的轮次冻结在真实轮次结束时刻，后台诊断刷新不得让计时继续增长。
 * 没有 endedAt 的终态记录只能退回当前时刻（观测上限未知）。
 */
export function traceFreezeAt(trace: TurnTraceInfo, now: number): number {
  if (liveOutcome(trace.outcome)) return now;
  return trace.endedAt ?? now;
}

export interface TimelineRow {
  id: string;
  label: string;
  detail?: string;
  start: number;
  end: number;
  startAt?: number;
  endAt?: number;
  status: string;
  tone: "normal" | "error" | "wait" | "tool";
}

export function intervalStatus(start: number, end: number, observedEnd: boolean, live: boolean, waitingLabel = "进行中"): string {
  const duration = formatDuration(end - start);
  if (observedEnd) return duration;
  return live ? `${waitingLabel} · ${duration}` : `${duration}（结束未回报）`;
}

export function approvalWaitLabel(approval: TraceApprovalInfo, trace: TurnTraceInfo, now: number): string {
  if (approval.decidedAt !== undefined) return `等待 ${formatDuration(approval.decidedAt - approval.requestedAt)}`;
  if (approval.status === "dispatching") {
    const waited = formatDuration(Math.max(0, traceFreezeAt(trace, now) - approval.requestedAt));
    return `已提交，等待执行端确认 · ${waited}`;
  }
  if (approval.status !== "pending") return "等待时间未记录";
  const freeze = traceFreezeAt(trace, now);
  const waited = formatDuration(Math.max(0, freeze - approval.requestedAt));
  return liveOutcome(trace.outcome)
    ? `已等待 ${waited}`
    : `已等待 ${waited}（轮次已结束，未收到审批结果）`;
}

export function timelineRows(trace: TurnTraceInfo, now: number): TimelineRow[] {
  const rows: TimelineRow[] = [];
  const live = liveOutcome(trace.outcome);
  // 未结束的区间以当前时刻为右端；终态后冻结在轮次结束处，并标注结束未回报。
  const freeze = traceFreezeAt(trace, now);
  const openEnd = (start: number) => Math.max(freeze, start);
  for (const phase of trace.phases) {
    const end = phase.endedAt ?? openEnd(phase.startedAt);
    rows.push({
      id: `phase-${phase.kind}`,
      label: phaseLabels[phase.kind],
      start: phase.startedAt,
      end,
      startAt: phase.startedAt,
      endAt: phase.endedAt,
      status: intervalStatus(phase.startedAt, end, phase.endedAt !== undefined, live),
      tone: phase.kind === "response" ? "normal" : "wait",
    });
  }
  for (const tool of trace.tools) {
    // 仍在运行的工具也要出现在时间轴上，不能因为缺少 endedAt 被跳过。
    if (tool.startedAt === undefined) continue;
    const end = tool.endedAt ?? openEnd(tool.startedAt);
    rows.push({
      id: `tool-${tool.id}`,
      label: `工具 · ${tool.name}`,
      detail: tool.kind,
      start: tool.startedAt,
      end,
      startAt: tool.startedAt,
      endAt: tool.endedAt,
      status: intervalStatus(tool.startedAt, end, tool.endedAt !== undefined, live),
      tone: tool.denied ? "wait" : tool.status === "failed" ? "error" : "tool",
    });
  }
  for (const approval of trace.approvals) {
    // 终态轮次里仍未决的审批冻结在轮次结束处，不能随后台刷新继续计时。
    const open = approval.status === "pending" || approval.status === "dispatching";
    const end = approval.decidedAt ?? (open ? openEnd(approval.requestedAt) : undefined);
    if (end === undefined) continue;
    const detail = approval.status === "denied" ? (approval.decision === "cancelled" ? "已取消" : "已拒绝")
      : approval.status === "allowed" ? "已允许"
      : approval.status === "dispatching" ? "等待执行端确认"
      : approval.status === "expired" ? "已过期，未执行"
      : approval.status === "unknown" ? "结果未知，需核查"
      : "待处理";
    rows.push({
      id: `approval-${approval.id}`,
      label: `审批等待 · ${approval.tool}`,
      detail,
      start: approval.requestedAt,
      end,
      startAt: approval.requestedAt,
      endAt: approval.decidedAt,
      status: intervalStatus(approval.requestedAt, end, approval.decidedAt !== undefined, live, "等待中"),
      tone: approval.status === "denied" || approval.status === "unknown" ? "error" : "wait",
    });
  }
  return rows.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
}
