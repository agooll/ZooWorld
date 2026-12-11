import type { FailureClass, GoalStatus, TurnStatus, UsageInfo } from "../../../packages/protocol/src/index.ts";

export type Row = Record<string, unknown>;

/** B4：提交证据的来源，仅用于审计区分，不参与恢复资格判定。 */
export type TurnCommitEvidenceSource = "turn.end" | "worker" | "interrupt" | "expired";

export type FinishTurnOptions = {
  failureClass?: FailureClass;
  usage?: UsageInfo;
  stopReason?: string;
  promptSubmitted?: boolean;
  producedOutput?: boolean;
  toolEvents?: number;
  /** B4：提交证据来源，写入审计快照；缺省按 Worker 内部结束处理。 */
  evidenceSource?: TurnCommitEvidenceSource;
};

export const ACTIVE_TURNS: TurnStatus[] = ["queued", "running", "waiting_approval", "waiting_daemon"];

export const TERMINAL_GOALS: GoalStatus[] = ["completed", "failed", "cancelled"];

export function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
    },
  });
}
