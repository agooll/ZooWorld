import type {
  FailureClass,
  GoalAttemptRiskInfo,
  GoalStepInfo,
  JsonObject,
  ToolActivity,
} from "../../../packages/protocol/src/index.ts";
import { asNumber, asString, type Row } from "./do-utils.ts";
import type { GoalHost } from "./goal-types.ts";

export function ensureAttemptRisksBackfilled(host: GoalHost): void {
  if (!host.metaGet("goal_attempt_risks_backfilled_v1")) backfillLegacyAttemptRisks(host);
  if (!host.metaGet("goal_attempt_risks_evidence_keys_v1")) backfillAttemptRiskEvidenceKeys(host);
}

export function backfillLegacyAttemptRisks(host: GoalHost): void {
  if (host.metaGet("goal_attempt_risks_backfilled_v1")) return;
  host.runTx(() => {
    if (host.metaGet("goal_attempt_risks_backfilled_v1")) return;
    const now = Date.now();
    const completedGoalIds = new Set(
      host.query<Row>("SELECT id FROM goals WHERE status = 'completed'").map((r) => asString(r.id)).filter(Boolean),
    );
    const stepRows = host.query<Row>(
      "SELECT id, goal_id, status, attempt, turn_id, failure_class, checkpoint_json, writeback_state, updated_at FROM goal_steps",
    );
    const stepMap = new Map<string, Row>();
    for (const s of stepRows) stepMap.set(asString(s.id), s);
    const candidates = new Map<string, { goalId: string; stepId: string; attempt: number; turnId: string | null; reasons: Set<string>; evidenceKeys: Set<string>; updatedAt: number }>();
    const addRisk = (goalId: string, stepId: string, attempt: number, turnId: string | null, reason: string, evidenceKey: string, updatedAt: number) => {
      if (!goalId || !stepId || attempt < 0) return;
      const key = `${goalId}:${stepId}:${attempt}`;
      let entry = candidates.get(key);
      if (!entry) {
        entry = { goalId, stepId, attempt, turnId, reasons: new Set<string>(), evidenceKeys: new Set<string>(), updatedAt };
        candidates.set(key, entry);
      }
      if (!entry.turnId && turnId) entry.turnId = turnId;
      entry.reasons.add(reason);
      entry.evidenceKeys.add(evidenceKey);
      if (updatedAt > entry.updatedAt) entry.updatedAt = updatedAt;
    };
    const unknownApprovalIdsByTurn = new Map<string, string[]>();
    for (const r of host.query<Row>("SELECT id, turn_id FROM approvals WHERE status = 'unknown' ORDER BY id")) {
      const tid = asString(r.turn_id);
      const aid = asString(r.id);
      if (!tid || !aid) continue;
      const list = unknownApprovalIdsByTurn.get(tid) ?? [];
      list.push(aid);
      unknownApprovalIdsByTurn.set(tid, list);
    }
    const messageToolsByTurn = new Map<string, { id?: string; kind?: string; title?: string }[]>();
    for (const msg of host.query<Row>("SELECT turn_id, tools FROM messages WHERE role = 'assistant' AND turn_id IS NOT NULL")) {
      try {
        const parsed = JSON.parse(asString(msg.tools, "[]")) as unknown;
        if (Array.isArray(parsed) && parsed.length > 0) {
          messageToolsByTurn.set(
            asString(msg.turn_id),
            parsed.filter((item): item is { id?: string; kind?: string; title?: string } => Boolean(item && typeof item === "object")),
          );
        }
      } catch { /* ignore */ }
    }
    for (const stepRow of stepRows) {
      const goalId = asString(stepRow.goal_id);
      if (completedGoalIds.has(goalId)) continue;
      const status = asString(stepRow.status);
      const writebackState = stepRow.writeback_state ? asString(stepRow.writeback_state) : "";
      if (status === "completed" && writebackState !== "error") continue;
      const stepId = asString(stepRow.id);
      const attempt = Math.max(0, asNumber(stepRow.attempt, 0));
      const turnId = stepRow.turn_id ? asString(stepRow.turn_id) : null;
      const fc = stepRow.failure_class ? asString(stepRow.failure_class) : "";
      const updatedAt = asNumber(stepRow.updated_at, now);
      if (status === "result_unknown") addRisk(goalId, stepId, attempt, turnId, "result_unknown", `legacy_step:${stepId}:${attempt}:result_unknown`, updatedAt);
      if (fc === "after_accept") addRisk(goalId, stepId, attempt, turnId, "failure_after_accept", turnId ? `failure_class:${turnId}:after_accept` : `legacy_step:${stepId}:${attempt}:after_accept`, updatedAt);
      if (fc === "unknown") addRisk(goalId, stepId, attempt, turnId, "failure_unknown", turnId ? `failure_class:${turnId}:unknown` : `legacy_step:${stepId}:${attempt}:unknown`, updatedAt);
      if (writebackState === "error") addRisk(goalId, stepId, attempt, turnId, "writeback_error", `writeback_error:${stepId}:${attempt}`, updatedAt);
      if (status === "cancelled" && fc !== "before_accept") addRisk(goalId, stepId, attempt, turnId, "cancelled_uncertain", `legacy_step:${stepId}:${attempt}:cancelled_uncertain`, updatedAt);
      if (stepRow.checkpoint_json) {
        try {
          const cp = JSON.parse(asString(stepRow.checkpoint_json)) as Record<string, unknown>;
          if (Array.isArray(cp?.tools) && cp.tools.length > 0) {
            cp.tools.forEach((t, idx) => {
              const toolObj = t && typeof t === "object" ? t as Record<string, unknown> : undefined;
              const tid = typeof toolObj?.id === "string" && toolObj.id.trim() ? toolObj.id : "";
              const evKey = tid
                ? `tool:${turnId ?? stepId}:${tid}`
                : `checkpoint_tool:${turnId ?? stepId}:${idx}:${String(toolObj?.kind ?? "")}:${String(toolObj?.title ?? "")}`;
              addRisk(goalId, stepId, attempt, turnId, "tool_invoked", evKey, updatedAt);
            });
          }
        } catch { /* ignore */ }
      }
    }
    const turnRows = host.query<Row>(
      "SELECT id, goal_id, step_id, attempt, status, failure_class, tool_events, ended_at, created_at FROM turns WHERE goal_id IS NOT NULL AND step_id IS NOT NULL",
    );
    for (const turnRow of turnRows) {
      const goalId = asString(turnRow.goal_id);
      if (completedGoalIds.has(goalId)) continue;
      const stepId = asString(turnRow.step_id);
      const stepRow = stepMap.get(stepId);
      if (stepRow && asString(stepRow.status) === "completed" && asString(stepRow.writeback_state) !== "error") continue;
      const rawAttempt = turnRow.attempt === null || turnRow.attempt === undefined
        ? (stepRow && asString(stepRow.turn_id) === asString(turnRow.id) ? Math.max(0, asNumber(stepRow.attempt, 0)) : null)
        : asNumber(turnRow.attempt, 0);
      if (rawAttempt === null || !Number.isInteger(rawAttempt) || rawAttempt < 0) continue;
      const turnId = asString(turnRow.id);
      const turnStatus = asString(turnRow.status);
      const fc = turnRow.failure_class ? asString(turnRow.failure_class) : "";
      const updatedAt = asNumber(turnRow.ended_at, asNumber(turnRow.created_at, now));
      const msgTools = messageToolsByTurn.get(turnId) ?? [];
      msgTools.forEach((tool, idx) => {
        const evKey = tool.id && tool.id.trim()
          ? `tool:${turnId}:${tool.id}`
          : `tool:${turnId}:idx:${idx}:${String(tool.kind ?? "")}:${String(tool.title ?? "")}`;
        addRisk(goalId, stepId, rawAttempt, turnId, "tool_invoked", evKey, updatedAt);
      });
      const toolEventsCount = asNumber(turnRow.tool_events, 0);
      if (toolEventsCount > msgTools.length) {
        addRisk(goalId, stepId, rawAttempt, turnId, "tool_invoked", `turn_tool_events:${turnId}:${toolEventsCount}`, updatedAt);
      }
      for (const aid of unknownApprovalIdsByTurn.get(turnId) ?? []) {
        addRisk(goalId, stepId, rawAttempt, turnId, "approval_unknown", `approval_unknown:${aid}`, updatedAt);
      }
      if (fc === "after_accept") addRisk(goalId, stepId, rawAttempt, turnId, "failure_after_accept", `failure_class:${turnId}:after_accept`, updatedAt);
      if (fc === "unknown") addRisk(goalId, stepId, rawAttempt, turnId, "failure_unknown", `failure_class:${turnId}:unknown`, updatedAt);
      if (turnStatus === "cancelled" && fc !== "before_accept") addRisk(goalId, stepId, rawAttempt, turnId, "cancelled_uncertain", `legacy_turn:${turnId}:cancelled_uncertain`, updatedAt);
    }
    for (const entry of candidates.values()) {
      if (entry.reasons.size === 0) continue;
      host.sql.exec(
        `INSERT OR IGNORE INTO goal_attempt_risks(goal_id, step_id, attempt, turn_id, reasons_json, evidence_keys_json, revision, confirmed_revision, confirmed_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, 0, NULL, ?)`,
        entry.goalId, entry.stepId, entry.attempt, entry.turnId,
        JSON.stringify([...entry.reasons].sort()),
        JSON.stringify([...entry.evidenceKeys].sort()),
        entry.updatedAt,
      );
    }
    host.metaSet("goal_attempt_risks_backfilled_v1", true);
  });
}

export function backfillAttemptRiskEvidenceKeys(host: GoalHost): void {
  if (host.metaGet("goal_attempt_risks_evidence_keys_v1")) return;
  host.runTx(() => {
    if (host.metaGet("goal_attempt_risks_evidence_keys_v1")) return;
    const rows = host.query<Row>(
      "SELECT goal_id, step_id, attempt, turn_id, reasons_json, evidence_keys_json FROM goal_attempt_risks",
    );
    for (const row of rows) {
      let existingKeys: string[] = [];
      try {
        const parsed = JSON.parse(asString(row.evidence_keys_json, "[]")) as unknown;
        if (Array.isArray(parsed)) existingKeys = parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
      } catch { existingKeys = []; }
      if (existingKeys.length > 0) continue;
      const goalId = asString(row.goal_id);
      const stepId = asString(row.step_id);
      const attempt = asNumber(row.attempt, 0);
      const turnId = row.turn_id ? asString(row.turn_id) : "";
      let reasons: string[] = [];
      try {
        const parsed = JSON.parse(asString(row.reasons_json, "[]")) as unknown;
        if (Array.isArray(parsed)) reasons = parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
      } catch { reasons = []; }
      const keys = new Set<string>();
      if (turnId) {
        const turnEvidence = collectTurnRiskEvidence(host, turnId);
        for (const k of turnEvidence.evidenceKeys) keys.add(k);
      }
      for (const r of reasons) {
        if (r === "tool_invoked" && [...keys].some((k) => k.startsWith("tool:") || k.startsWith("turn_tool_events:"))) continue;
        if (r === "approval_unknown" && [...keys].some((k) => k.startsWith("approval_unknown:"))) continue;
        if (r === "failure_after_accept" && [...keys].some((k) => k.endsWith(":after_accept"))) continue;
        if (r === "failure_unknown" && [...keys].some((k) => k.endsWith(":unknown"))) continue;
        keys.add(`legacy_reason:${goalId}:${stepId}:${attempt}:${r}`);
      }
      if (keys.size > 0) {
        // 只补填稳定的证据键，绝不修改 revision / confirmed_revision / confirmed_at / goals.version。
        host.sql.exec(
          "UPDATE goal_attempt_risks SET evidence_keys_json = ? WHERE goal_id = ? AND step_id = ? AND attempt = ?",
          JSON.stringify([...keys].sort()), goalId, stepId, attempt,
        );
      }
    }
    host.metaSet("goal_attempt_risks_evidence_keys_v1", true);
  });
}

export function turnToolsFromDb(host: GoalHost, turnId: string): ToolActivity[] {
  if (!turnId) return [];
  const msgRow = host.one<Row>("SELECT id, tools FROM messages WHERE turn_id = ? AND role = 'assistant'", turnId);
  if (!msgRow) return [];
  const draft = host.draft(asString(msgRow.id));
  if (draft) return draft.message.tools;
  try {
    const parsed = JSON.parse(asString(msgRow.tools, "[]")) as unknown;
    return Array.isArray(parsed) ? parsed as ToolActivity[] : [];
  } catch {
    return [];
  }
}

export function hasTurnToolEvidence(
  host: GoalHost,
  turnId: string,
  step?: Pick<GoalStepInfo, "checkpoint">,
  extraToolEvents = 0,
): boolean {
  if (extraToolEvents > 0) return true;
  const checkpointTools = step?.checkpoint && Array.isArray((step.checkpoint as JsonObject).tools)
    ? (step.checkpoint as JsonObject).tools as unknown[] : [];
  if (checkpointTools.length > 0) return true;
  if (!turnId) return false;
  const turnRow = host.one<Row>("SELECT tool_events FROM turns WHERE id = ?", turnId);
  if (turnRow && asNumber(turnRow.tool_events, 0) > 0) return true;
  return turnToolsFromDb(host, turnId).length > 0;
}

export function turnEndEvidenceKey(
  turnId: string,
  status: string,
  options: { failureClass?: FailureClass; promptSubmitted?: boolean; producedOutput?: boolean; toolEvents?: number } = {},
): string {
  const ps = options.promptSubmitted === undefined ? "" : String(options.promptSubmitted);
  const po = options.producedOutput === undefined ? "" : String(options.producedOutput);
  const te = typeof options.toolEvents === "number" && Number.isFinite(options.toolEvents) ? options.toolEvents : 0;
  return `turn_end:${turnId}:${status}:${options.failureClass ?? ""}:ps=${ps}:po=${po}:te=${te}`;
}

export function collectTurnRiskEvidence(
  host: GoalHost,
  turnId: string,
  extra?: { failureClass?: FailureClass; toolEvents?: number; step?: Pick<GoalStepInfo, "id" | "checkpoint"> },
): { reasons: string[]; evidenceKeys: string[] } {
  const reasons = new Set<string>();
  const evidenceKeys = new Set<string>();
  const turnRow = turnId ? host.one<Row>("SELECT failure_class, tool_events FROM turns WHERE id = ?", turnId) : undefined;
  const msgTools = turnToolsFromDb(host, turnId);
  msgTools.forEach((tool, idx) => {
    reasons.add("tool_invoked");
    const key = tool?.id && tool.id.trim()
      ? `tool:${turnId}:${tool.id}`
      : `tool:${turnId}:idx:${idx}:${String(tool?.kind ?? "")}:${String(tool?.title ?? "")}`;
    evidenceKeys.add(key);
  });
  const checkpointTools = extra?.step?.checkpoint && Array.isArray((extra.step.checkpoint as JsonObject).tools)
    ? (extra.step.checkpoint as JsonObject).tools as unknown[] : [];
  checkpointTools.forEach((rawTool, idx) => {
    reasons.add("tool_invoked");
    const toolObj = rawTool && typeof rawTool === "object" ? rawTool as Record<string, unknown> : undefined;
    const tid = typeof toolObj?.id === "string" && toolObj.id.trim() ? toolObj.id : "";
    const key = tid
      ? `tool:${turnId || extra?.step?.id || "step"}:${tid}`
      : `checkpoint_tool:${turnId || extra?.step?.id || "step"}:${idx}:${String(toolObj?.kind ?? "")}:${String(toolObj?.title ?? "")}`;
    evidenceKeys.add(key);
  });
  const dbToolEvents = turnRow ? asNumber(turnRow.tool_events, 0) : 0;
  const extraToolEvents = typeof extra?.toolEvents === "number" && Number.isFinite(extra.toolEvents) ? extra.toolEvents : 0;
  const maxToolEvents = Math.max(dbToolEvents, extraToolEvents);
  if (maxToolEvents > msgTools.length && maxToolEvents > checkpointTools.length) {
    reasons.add("tool_invoked");
    evidenceKeys.add(`turn_tool_events:${turnId}:${maxToolEvents}`);
  }
  const fc = extra?.failureClass ?? (turnRow?.failure_class ? asString(turnRow.failure_class) as FailureClass : undefined);
  if (fc === "after_accept") {
    reasons.add("failure_after_accept");
    evidenceKeys.add(`failure_class:${turnId}:after_accept`);
  }
  if (fc === "unknown") {
    reasons.add("failure_unknown");
    evidenceKeys.add(`failure_class:${turnId}:unknown`);
  }
  if (turnId) {
    for (const row of host.query<Row>("SELECT id FROM approvals WHERE turn_id = ? AND status = 'unknown' ORDER BY id", turnId)) {
      reasons.add("approval_unknown");
      evidenceKeys.add(`approval_unknown:${asString(row.id)}`);
    }
  }
  return { reasons: [...reasons].sort(), evidenceKeys: [...evidenceKeys].sort() };
}

export function collectTurnRiskReasons(
  host: GoalHost,
  turnId: string,
  extra?: { failureClass?: FailureClass; toolEvents?: number },
): string[] {
  return collectTurnRiskEvidence(host, turnId, extra).reasons;
}

export function recordAttemptRisk(
  host: GoalHost,
  goalId: string,
  stepId: string,
  attempt: number,
  turnId: string | undefined,
  reasons: string[],
  options: { evidenceKeys?: string[]; bumpGoalVersion?: boolean } = {},
): boolean {
  const cleanReasons = [...new Set(reasons.filter((item) => typeof item === "string" && item.trim().length > 0))].sort();
  if (cleanReasons.length === 0 || !goalId || !stepId || !Number.isInteger(attempt) || attempt < 0) return false;
  const rawKeys = options.evidenceKeys?.filter((item) => typeof item === "string" && item.trim().length > 0) ?? [];
  const cleanKeys = [...new Set(
    rawKeys.length > 0 ? rawKeys : cleanReasons.map((r) => `reason:${goalId}:${stepId}:${attempt}:${turnId ?? ""}:${r}`),
  )].sort();
  ensureAttemptRisksBackfilled(host);
  return host.runTx(() => {
    const now = Date.now();
    const existing = host.one<Row>(
      "SELECT turn_id, reasons_json, evidence_keys_json FROM goal_attempt_risks WHERE goal_id = ? AND step_id = ? AND attempt = ?",
      goalId, stepId, attempt,
    );
    if (!existing) {
      host.sql.exec(
        `INSERT INTO goal_attempt_risks(goal_id, step_id, attempt, turn_id, reasons_json, evidence_keys_json, revision, confirmed_revision, confirmed_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, 0, NULL, ?)`,
        goalId, stepId, attempt, turnId ?? null, JSON.stringify(cleanReasons), JSON.stringify(cleanKeys), now,
      );
      host.sql.exec(
        `UPDATE goals SET review_decision = NULL, reviewed_at = NULL, reviewed_evidence_digest = NULL, updated_at = ?${options.bumpGoalVersion === false ? "" : ", version = version + 1"} WHERE id = ?`,
        now, goalId,
      );
      return true;
    }
    let prevKeys: string[] = [];
    try {
      const parsed = JSON.parse(asString(existing.evidence_keys_json, "[]")) as unknown;
      if (Array.isArray(parsed)) prevKeys = parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
    } catch { prevKeys = []; }
    const mergedKeys = new Set(prevKeys);
    let addedEvidence = false;
    for (const k of cleanKeys) {
      if (!mergedKeys.has(k)) {
        mergedKeys.add(k);
        addedEvidence = true;
      }
    }
    if (!addedEvidence) return false;
    let prevReasons: string[] = [];
    try {
      const parsed = JSON.parse(asString(existing.reasons_json, "[]")) as unknown;
      if (Array.isArray(parsed)) prevReasons = parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
    } catch { prevReasons = []; }
    const mergedReasons = new Set(prevReasons);
    for (const r of cleanReasons) mergedReasons.add(r);
    host.sql.exec(
      `UPDATE goal_attempt_risks SET reasons_json = ?, evidence_keys_json = ?, revision = revision + 1, turn_id = COALESCE(turn_id, ?), updated_at = ?
       WHERE goal_id = ? AND step_id = ? AND attempt = ?`,
      JSON.stringify([...mergedReasons].sort()), JSON.stringify([...mergedKeys].sort()), turnId ?? null, now, goalId, stepId, attempt,
    );
    host.sql.exec(
      `UPDATE goals SET review_decision = NULL, reviewed_at = NULL, reviewed_evidence_digest = NULL, updated_at = ?${options.bumpGoalVersion === false ? "" : ", version = version + 1"} WHERE id = ?`,
      now, goalId,
    );
    return true;
  });
}

export function unresolvedRisksForGoal(host: GoalHost, goalId: string): GoalAttemptRiskInfo[] {
  ensureAttemptRisksBackfilled(host);
  return host.query<Row>(
    "SELECT * FROM goal_attempt_risks WHERE goal_id = ? AND revision > confirmed_revision ORDER BY step_id, attempt",
    goalId,
  ).map((row) => {
    let reasons: string[] = [];
    try {
      const parsed = JSON.parse(asString(row.reasons_json, "[]")) as unknown;
      if (Array.isArray(parsed)) reasons = parsed.filter((item): item is string => typeof item === "string");
    } catch { reasons = []; }
    return {
      goalId: asString(row.goal_id),
      stepId: asString(row.step_id),
      attempt: asNumber(row.attempt),
      turnId: row.turn_id ? asString(row.turn_id) : undefined,
      reasons,
      revision: asNumber(row.revision, 1),
      confirmedRevision: asNumber(row.confirmed_revision, 0),
      confirmedAt: row.confirmed_at === null || row.confirmed_at === undefined ? undefined : asNumber(row.confirmed_at),
      updatedAt: asNumber(row.updated_at),
    };
  });
}
