import { asNumber, asString, type Row } from "./do-utils.ts";
import { chineseTokens, normalizeMemoryKey } from "./memory-index.ts";
import { buildThreadRecoverySummary, type RecoverySummaryGoal, type RecoverySummaryMessage } from "./thread-summary.ts";
import { messageFromRow } from "./turn-queries.ts";

export interface CheckpointConstraint {
  id: string;
  text: string;
  sourceMessageId: string;
  createdAt: number;
}

export interface CheckpointVerifiedStep {
  goalId: string;
  stepId: string;
  title: string;
  resultSummary?: string;
  verificationId?: string;
  verifiedAt: number;
}

export interface CheckpointArtifactRef {
  ref: string;
  title?: string;
  sourceTurnId?: string;
  createdAt: number;
}

export interface CheckpointBlocker {
  kind: "goal" | "step" | "turn";
  id: string;
  reason: string;
  updatedAt: number;
}

export interface CheckpointUnknownAction {
  kind: "turn" | "approval" | "goal_step";
  id: string;
  summary: string;
  createdAt: number;
}

export interface ThreadCheckpointData {
  objective: string;
  acceptance: string;
  constraints: CheckpointConstraint[];
  verifiedSteps: CheckpointVerifiedStep[];
  artifacts: CheckpointArtifactRef[];
  blockers: CheckpointBlocker[];
  unknownActions: CheckpointUnknownAction[];
  recentMessages: RecoverySummaryMessage[];
}

export interface CheckpointHost {
  sql: SqlStorage;
  query(sql: string, ...args: unknown[]): Row[];
  one(sql: string, ...args: unknown[]): Row | undefined;
  runTx<T>(fn: () => T): T;
}

interface CursorState {
  version: number;
  cursorMsgCreatedAt: number;
  cursorMsgId: string;
  cursorGoalUpdatedAt: number;
  cursorTurnUpdatedAt: number;
  dirty: boolean;
}

const TERMINAL_TURN_STATUSES = new Set(["completed", "failed", "cancelled"]);
const CONSTRAINT_RE = /(?:仅审查|只审查|仅修改|只修改|仅限|只能|只许|不得|不要|禁止|严禁|必须|务必|约束|要求|限制|不能|切勿|请勿|\bonly\b|\bmust\b|\bdo not\b|\bdon't\b|\bnever\b|\bforbid\b)/i;
const GENERAL_REVOKE_RE = /(?:取消|撤销|撤回|解除|作废|推翻)(?:之前|原有|上述|全部|所有|第\d+轮)?(?:的)?(?:约束|限制|规定|要求)|(?:不再限制|全部放开)/i;
const SPECIFIC_REVOKE_RE = /(?:不再仅|不再只|不再禁止|不再要求|取消对|解除对|允许(?:修改|改动|编辑|写入|访问)|改为(?:允许|可))/i;
const ARTIFACT_PATH_RE = /(?:apps|packages|output|src|docs|scripts)\/[A-Za-z0-9._\-\/]+\.[A-Za-z0-9]{1,8}/g;

function emptyCheckpointData(): ThreadCheckpointData {
  return {
    objective: "",
    acceptance: "",
    constraints: [],
    verifiedSteps: [],
    artifacts: [],
    blockers: [],
    unknownActions: [],
    recentMessages: [],
  };
}

function parseCheckpointJson(raw: unknown): ThreadCheckpointData {
  if (typeof raw !== "string" || !raw.trim()) return emptyCheckpointData();
  try {
    const parsed = JSON.parse(raw) as Partial<ThreadCheckpointData>;
    return {
      objective: typeof parsed.objective === "string" ? parsed.objective : "",
      acceptance: typeof parsed.acceptance === "string" ? parsed.acceptance : "",
      constraints: Array.isArray(parsed.constraints) ? parsed.constraints : [],
      verifiedSteps: Array.isArray(parsed.verifiedSteps) ? parsed.verifiedSteps : [],
      artifacts: Array.isArray(parsed.artifacts) ? parsed.artifacts : [],
      blockers: Array.isArray(parsed.blockers) ? parsed.blockers : [],
      unknownActions: Array.isArray(parsed.unknownActions) ? parsed.unknownActions : [],
      recentMessages: Array.isArray(parsed.recentMessages) ? parsed.recentMessages : [],
    };
  } catch {
    return emptyCheckpointData();
  }
}

export function invalidateThreadCheckpoint(host: Pick<CheckpointHost, "sql">, threadId: string): void {
  host.sql.exec("UPDATE thread_checkpoints SET dirty = 1, updated_at = ? WHERE thread_id = ?", Date.now(), threadId);
}

function constraintTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const part of normalizeMemoryKey(text).split(/[^a-z0-9_\-\u4e00-\u9fff]+/)) {
    if (!part) continue;
    if (/[\u4e00-\u9fff]/.test(part)) {
      for (const tok of chineseTokens(part)) tokens.add(tok);
    } else if (part.length >= 2) {
      tokens.add(part);
    }
  }
  return tokens;
}

function splitClauses(text: string): string[] {
  return text
    .split(/[\n。；;]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && s.length <= 280);
}

function isRevokedByClause(constraint: CheckpointConstraint, clause: string): boolean {
  if (GENERAL_REVOKE_RE.test(clause)) return true;
  if (!SPECIFIC_REVOKE_RE.test(clause)) return false;
  const oldToks = constraintTokens(constraint.text);
  const newToks = constraintTokens(clause);
  for (const tok of oldToks) {
    if (tok.length >= 2 && newToks.has(tok)) return true;
  }
  return false;
}

function applyUserTextToCheckpoint(
  state: ThreadCheckpointData,
  messageId: string,
  text: string,
  createdAt: number,
): void {
  const clean = text.trim();
  if (!clean) return;
  if (!state.objective && clean.length >= 4) {
    state.objective = clean.slice(0, 220);
  }
  for (const clause of splitClauses(clean)) {
    const isRevoke = GENERAL_REVOKE_RE.test(clause) || SPECIFIC_REVOKE_RE.test(clause);
    if (isRevoke) {
      state.constraints = state.constraints.filter((c) => !isRevokedByClause(c, clause));
      const replacedTail = clause.replace(/^.*?改为[:：\s]*/, "").trim();
      if (clause.includes("改为") && CONSTRAINT_RE.test(replacedTail)) {
        addUniqueConstraint(state, replacedTail, messageId, createdAt);
      }
      continue;
    }
    if (CONSTRAINT_RE.test(clause)) {
      addUniqueConstraint(state, clause, messageId, createdAt);
    }
  }
}

function addUniqueConstraint(
  state: ThreadCheckpointData,
  clause: string,
  sourceMessageId: string,
  createdAt: number,
): void {
  const norm = normalizeMemoryKey(clause);
  if (!norm) return;
  if (state.constraints.some((c) => normalizeMemoryKey(c.text) === norm)) return;
  state.constraints.push({
    id: `${sourceMessageId}:${state.constraints.length}`,
    text: clause.slice(0, 220),
    sourceMessageId,
    createdAt,
  });
  if (state.constraints.length > 12) {
    state.constraints = state.constraints.slice(-12);
  }
}

function collectAssistantArtifacts(
  state: ThreadCheckpointData,
  text: string,
  turnId: string | undefined,
  createdAt: number,
): void {
  const matches = text.match(ARTIFACT_PATH_RE);
  if (!matches) return;
  const seen = new Set(state.artifacts.map((a) => a.ref));
  for (const ref of matches.slice(0, 8)) {
    if (seen.has(ref)) continue;
    seen.add(ref);
    state.artifacts.push({ ref, ...(turnId ? { sourceTurnId: turnId } : {}), createdAt });
  }
  if (state.artifacts.length > 20) {
    state.artifacts = state.artifacts.slice(-20);
  }
}

function verifyConstraintSourcesIntact(host: CheckpointHost, constraints: CheckpointConstraint[]): boolean {
  const ids = [...new Set(constraints.map((c) => c.sourceMessageId).filter(Boolean))];
  if (ids.length === 0) return true;
  const ph = ids.map(() => "?").join(",");
  const rows = host.query(`SELECT id, text FROM messages WHERE id IN (${ph})`, ...ids);
  if (rows.length !== ids.length) return false;
  const textById = new Map(rows.map((r) => [asString(r.id), asString(r.text)]));
  for (const c of constraints) {
    const fullText = textById.get(c.sourceMessageId) ?? "";
    if (!fullText.includes(c.text.slice(0, 24))) return false;
  }
  return true;
}

function loadTurnsForMessages(host: CheckpointHost, threadId: string, msgRows: Row[]): {
  turnsById: Map<string, Row>;
  turnsBySourceMsg: Map<string, Row[]>;
} {
  const turnIds = new Set<string>();
  const sourceIds = new Set<string>();
  for (const row of msgRows) {
    if (typeof row.turn_id === "string" && row.turn_id) turnIds.add(row.turn_id);
    if (asString(row.role) === "user" && typeof row.id === "string") sourceIds.add(row.id);
  }
  const turnsById = new Map<string, Row>();
  const turnsBySourceMsg = new Map<string, Row[]>();
  if (turnIds.size === 0 && sourceIds.size === 0) return { turnsById, turnsBySourceMsg };

  const conditions: string[] = [];
  const args: unknown[] = [threadId];
  if (turnIds.size > 0) {
    conditions.push(`id IN (${[...turnIds].map(() => "?").join(",")})`);
    args.push(...turnIds);
  }
  if (sourceIds.size > 0) {
    conditions.push(`source_message_id IN (${[...sourceIds].map(() => "?").join(",")})`);
    args.push(...sourceIds);
  }
  const turnRows = host.query(
    `SELECT id, status, goal_id, source_message_id, created_at FROM turns WHERE thread_id = ? AND (${conditions.join(" OR ")})`,
    ...args,
  );
  for (const turn of turnRows) {
    turnsById.set(asString(turn.id), turn);
    const src = turn.source_message_id ? asString(turn.source_message_id) : "";
    if (src) {
      const arr = turnsBySourceMsg.get(src) ?? [];
      arr.push(turn);
      turnsBySourceMsg.set(src, arr);
    }
  }
  return { turnsById, turnsBySourceMsg };
}

function isMessageSettled(
  row: Row,
  turnsById: Map<string, Row>,
  turnsBySourceMsg: Map<string, Row[]>,
): { settled: boolean; includeInSummary: boolean; isGoalTurn: boolean; linkedStatus?: string } {
  const role = asString(row.role);
  const turnId = row.turn_id ? asString(row.turn_id) : "";
  if (role === "assistant") {
    if (!turnId) return { settled: true, includeInSummary: false, isGoalTurn: false };
    const turnRow = turnsById.get(turnId);
    if (!turnRow) return { settled: true, includeInSummary: false, isGoalTurn: false };
    const status = asString(turnRow.status);
    const isGoal = turnRow.goal_id !== null && turnRow.goal_id !== undefined;
    if (!TERMINAL_TURN_STATUSES.has(status) || asNumber(row.streaming, 0) === 1) {
      return { settled: false, includeInSummary: false, isGoalTurn: isGoal, linkedStatus: status };
    }
    return { settled: true, includeInSummary: !isGoal && status === "completed", isGoalTurn: isGoal, linkedStatus: status };
  }
  const msgId = asString(row.id);
  const linked = [...(turnsBySourceMsg.get(msgId) ?? [])];
  if (turnId) {
    const turnRow = turnsById.get(turnId);
    if (turnRow && !linked.some((t) => asString(t.id) === asString(turnRow.id))) linked.push(turnRow);
  }
  const hasGoal = linked.some((t) => t.goal_id !== null && t.goal_id !== undefined);
  const hasActive = linked.some((t) => !TERMINAL_TURN_STATUSES.has(asString(t.status)));
  if (hasActive) return { settled: false, includeInSummary: false, isGoalTurn: hasGoal };
  const hasTerminal = linked.length === 0 || linked.some((t) => TERMINAL_TURN_STATUSES.has(asString(t.status)));
  return { settled: true, includeInSummary: !hasGoal && hasTerminal, isGoalTurn: hasGoal };
}

function extractPathsFromJson(raw: unknown, out: CheckpointArtifactRef[], createdAt: number, turnId?: string): void {
  if (typeof raw !== "string" || !raw.trim()) return;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const refs = Array.isArray(parsed.artifactRefs) ? parsed.artifactRefs : [];
    for (const ref of refs) {
      const value = typeof ref === "string" ? ref : typeof (ref as Record<string, unknown>)?.uri === "string"
        ? String((ref as Record<string, unknown>).uri)
        : typeof (ref as Record<string, unknown>)?.path === "string"
          ? String((ref as Record<string, unknown>).path)
          : "";
      if (value && !out.some((a) => a.ref === value)) {
        out.push({ ref: value, ...(turnId ? { sourceTurnId: turnId } : {}), createdAt });
      }
    }
    const files = Array.isArray(parsed.files) ? parsed.files : [];
    for (const file of files) {
      const p = typeof file === "string" ? file : typeof (file as Record<string, unknown>)?.path === "string" ? String((file as Record<string, unknown>).path) : "";
      if (p && !out.some((a) => a.ref === p)) {
        out.push({ ref: p, ...(turnId ? { sourceTurnId: turnId } : {}), createdAt });
      }
    }
  } catch {
    // ignore malformed json
  }
}

function collectGoalStepsArtifacts(
  host: CheckpointHost,
  goalIds: string[],
  artifacts: CheckpointArtifactRef[],
): { verifiedSteps: CheckpointVerifiedStep[]; blockers: CheckpointBlocker[]; unknownActions: CheckpointUnknownAction[] } {
  const verifiedSteps: CheckpointVerifiedStep[] = [];
  const blockers: CheckpointBlocker[] = [];
  const unknownActions: CheckpointUnknownAction[] = [];
  if (goalIds.length === 0) return { verifiedSteps, blockers, unknownActions };

  const gPh = goalIds.map(() => "?").join(",");
  const stepRows = host.query(`SELECT * FROM goal_steps WHERE goal_id IN (${gPh}) ORDER BY updated_at ASC`, ...goalIds);
  const verRows = host.query(
    `SELECT * FROM goal_verifications WHERE goal_id IN (${gPh}) AND superseded = 0 ORDER BY verified_at DESC, created_at DESC`,
    ...goalIds,
  );
  const verByStep = new Map<string, Row>();
  for (const v of verRows) {
    const sid = asString(v.step_id);
    if (sid && asString(v.status) === "passed" && !verByStep.has(sid)) verByStep.set(sid, v);
    extractPathsFromJson(v.changeset_json, artifacts, asNumber(v.created_at, 0), v.turn_id ? asString(v.turn_id) : undefined);
  }
  for (const step of stepRows) {
    const stepId = asString(step.id);
    const status = asString(step.status);
    const ver = verByStep.get(stepId);
    extractPathsFromJson(step.receipt_json, artifacts, asNumber(step.updated_at, 0), step.turn_id ? asString(step.turn_id) : undefined);
    extractPathsFromJson(step.changeset_json, artifacts, asNumber(step.updated_at, 0), step.turn_id ? asString(step.turn_id) : undefined);
    if (status === "completed" || ver) {
      verifiedSteps.push({
        goalId: asString(step.goal_id),
        stepId,
        title: asString(step.title),
        ...(step.result ? { resultSummary: asString(step.result).slice(0, 140) } : {}),
        ...(ver ? { verificationId: asString(ver.id) } : {}),
        verifiedAt: asNumber(ver?.verified_at ?? step.ended_at ?? step.updated_at, 0),
      });
    } else if (status === "result_unknown") {
      unknownActions.push({
        kind: "goal_step",
        id: stepId,
        summary: `${asString(step.title)}：${asString(step.error || "执行副作用状态未知")}`.slice(0, 160),
        createdAt: asNumber(step.updated_at, 0),
      });
    } else if (status === "blocked" || status === "artifact_verification_failed") {
      blockers.push({
        kind: "step",
        id: stepId,
        reason: `${asString(step.title)}：${asString(step.error || status)}`.slice(0, 160),
        updatedAt: asNumber(step.updated_at, 0),
      });
    }
  }
  return { verifiedSteps, blockers, unknownActions };
}

function collectThreadUnknownActions(
  host: CheckpointHost,
  threadId: string,
  unknownActions: CheckpointUnknownAction[],
): void {
  for (const row of host.query(
    `SELECT * FROM turns WHERE thread_id = ? AND status = 'failed' AND failure_class = 'unknown' ORDER BY created_at DESC LIMIT 6`,
    threadId,
  )) {
    const id = asString(row.id);
    if (!unknownActions.some((u) => u.id === id)) {
      unknownActions.push({
        kind: "turn",
        id,
        summary: asString(row.error || "轮次执行中断，副作用状态未知（result_unknown）").slice(0, 160),
        createdAt: asNumber(row.ended_at ?? row.created_at, 0),
      });
    }
  }
  for (const row of host.query(
    `SELECT * FROM approvals WHERE thread_id = ? AND status IN ('dispatched', 'dispatching', 'unknown') ORDER BY created_at DESC LIMIT 6`,
    threadId,
  )) {
    unknownActions.push({
      kind: "approval",
      id: asString(row.id),
      summary: `${asString(row.tool)}：${asString(row.summary || "审批已派发但回执未知")}`.slice(0, 160),
      createdAt: asNumber(row.created_at, 0),
    });
  }
}

function refreshStructuredState(host: CheckpointHost, threadId: string, state: ThreadCheckpointData): {
  goals: RecoverySummaryGoal[];
  goalMaxUpdated: number;
  turnMaxUpdated: number;
} {
  const goalRows = host.query("SELECT * FROM goals WHERE thread_id = ? ORDER BY updated_at DESC", threadId);
  const goalMaxUpdated = goalRows.reduce((m, r) => Math.max(m, asNumber(r.updated_at, 0)), 0);
  const turnMaxUpdated = Math.max(
    asNumber(host.one("SELECT MAX(COALESCE(ended_at, created_at)) AS ts FROM turns WHERE thread_id = ?", threadId)?.ts, 0),
    asNumber(host.one("SELECT MAX(created_at) AS ts FROM approvals WHERE thread_id = ?", threadId)?.ts, 0),
    asNumber(host.one("SELECT MAX(COALESCE(verified_at, created_at)) AS ts FROM goal_verifications WHERE goal_id IN (SELECT id FROM goals WHERE thread_id = ?)", threadId)?.ts, 0),
  );

  const primaryGoal = goalRows.find((r) => !["completed", "cancelled"].includes(asString(r.status))) ?? goalRows[0];
  if (primaryGoal) {
    const obj = asString(primaryGoal.objective).trim();
    const acc = asString(primaryGoal.acceptance).trim();
    if (obj) state.objective = obj;
    if (acc) state.acceptance = acc;
  }

  const artifacts: CheckpointArtifactRef[] = state.artifacts.filter((a) => !a.ref.startsWith("goal:"));
  const goalIds = goalRows.map((g) => asString(g.id));
  const collected = collectGoalStepsArtifacts(host, goalIds, artifacts);
  collectThreadUnknownActions(host, threadId, collected.unknownActions);

  state.verifiedSteps = collected.verifiedSteps.slice(-12);
  state.artifacts = artifacts.slice(-20);
  state.blockers = collected.blockers.slice(-8);
  state.unknownActions = collected.unknownActions.slice(-8);

  const goals: RecoverySummaryGoal[] = goalRows
    .filter((r) => !["completed", "cancelled"].includes(asString(r.status)))
    .slice(0, 3)
    .map((r) => ({
      title: asString(r.title),
      status: asString(r.status),
      ...(r.block_reason ? { blockReason: asString(r.block_reason) } : {}),
    }));
  return { goals, goalMaxUpdated, turnMaxUpdated };
}

function advanceMessageCursor(
  host: CheckpointHost,
  threadId: string,
  state: ThreadCheckpointData,
  cursorCreatedAt: number,
  cursorMsgId: string,
  cutoffCreatedAt: number,
  excludeMessageId?: string,
): { cursorCreatedAt: number; cursorMsgId: string; scannedMessages: number; changed: boolean } {
  const deltaRows = host.query(
    `SELECT * FROM messages
     WHERE thread_id = ?
       AND (created_at > ? OR (created_at = ? AND id > ?))
       AND created_at <= ?
     ORDER BY created_at ASC, id ASC`,
    threadId,
    cursorCreatedAt,
    cursorCreatedAt,
    cursorMsgId,
    cutoffCreatedAt,
  );
  if (deltaRows.length === 0) {
    return { cursorCreatedAt, cursorMsgId, scannedMessages: 0, changed: false };
  }
  const { turnsById, turnsBySourceMsg } = loadTurnsForMessages(host, threadId, deltaRows);
  let nextCreatedAt = cursorCreatedAt;
  let nextMsgId = cursorMsgId;
  let advancingPrefix = true;
  let changed = false;

  for (const row of deltaRows) {
    const msg = messageFromRow(row);
    if (excludeMessageId && msg.id === excludeMessageId) {
      advancingPrefix = false;
      continue;
    }
    const status = isMessageSettled(row, turnsById, turnsBySourceMsg);
    if (!status.settled) {
      advancingPrefix = false;
      continue;
    }
    if (advancingPrefix) {
      nextCreatedAt = msg.createdAt;
      nextMsgId = msg.id;
      changed = true;
    }
    if (msg.role === "user" && !status.isGoalTurn) {
      applyUserTextToCheckpoint(state, msg.id, msg.text, msg.createdAt);
    } else if (msg.role === "assistant" && status.includeInSummary) {
      collectAssistantArtifacts(state, msg.text, msg.turnId, msg.createdAt);
    }
    if (status.includeInSummary && (msg.text.trim() || msg.tools.length > 0)) {
      state.recentMessages.push({
        role: msg.role,
        text: msg.text,
        createdAt: msg.createdAt,
        ...(msg.tools.length > 0 ? { toolLines: msg.tools.map((t) => `${t.title}(${t.status})`) } : {}),
        ...(msg.attachments && msg.attachments.length > 0 ? { attachmentNames: msg.attachments.map((a) => a.name) } : {}),
      });
    }
  }
  if (state.recentMessages.length > 24) {
    state.recentMessages = state.recentMessages.slice(-24);
  }
  return { cursorCreatedAt: nextCreatedAt, cursorMsgId: nextMsgId, scannedMessages: deltaRows.length, changed };
}

export function syncAndBuildCheckpointRecovery(
  host: CheckpointHost,
  params: {
    threadId: string;
    cutoffCreatedAt: number;
    sourceMessageId?: string;
    maxChars?: number;
  },
): {
  summary: string;
  cacheHit: boolean;
  scannedMessages: number;
  version: number;
  state: ThreadCheckpointData;
} {
  return host.runTx(() => {
    const existing = host.one("SELECT * FROM thread_checkpoints WHERE thread_id = ?", params.threadId);
    let cursor: CursorState = existing
      ? {
          version: asNumber(existing.version, 1),
          cursorMsgCreatedAt: asNumber(existing.cursor_msg_created_at, 0),
          cursorMsgId: asString(existing.cursor_msg_id, ""),
          cursorGoalUpdatedAt: asNumber(existing.cursor_goal_updated_at, 0),
          cursorTurnUpdatedAt: asNumber(existing.cursor_turn_updated_at, 0),
          dirty: asNumber(existing.dirty, 0) === 1,
        }
      : { version: 0, cursorMsgCreatedAt: 0, cursorMsgId: "", cursorGoalUpdatedAt: 0, cursorTurnUpdatedAt: 0, dirty: true };

    let state = cursor.dirty || !existing ? emptyCheckpointData() : parseCheckpointJson(existing.checkpoint_json);
    if (!cursor.dirty && state.constraints.length > 0 && !verifyConstraintSourcesIntact(host, state.constraints)) {
      cursor = { version: cursor.version, cursorMsgCreatedAt: 0, cursorMsgId: "", cursorGoalUpdatedAt: 0, cursorTurnUpdatedAt: 0, dirty: true };
      state = emptyCheckpointData();
    }

    const hadValidCache = Boolean(existing) && !cursor.dirty;
    const msgAdvance = advanceMessageCursor(
      host,
      params.threadId,
      state,
      cursor.cursorMsgCreatedAt,
      cursor.cursorMsgId,
      params.cutoffCreatedAt,
      params.sourceMessageId,
    );

    const maxGoal = asNumber(host.one("SELECT MAX(updated_at) AS ts FROM goals WHERE thread_id = ?", params.threadId)?.ts, 0);
    const maxTurn = Math.max(
      asNumber(host.one("SELECT MAX(COALESCE(ended_at, created_at)) AS ts FROM turns WHERE thread_id = ?", params.threadId)?.ts, 0),
      asNumber(host.one("SELECT MAX(created_at) AS ts FROM approvals WHERE thread_id = ?", params.threadId)?.ts, 0),
      asNumber(host.one("SELECT MAX(COALESCE(verified_at, created_at)) AS ts FROM goal_verifications WHERE goal_id IN (SELECT id FROM goals WHERE thread_id = ?)", params.threadId)?.ts, 0),
    );
    const structDirty = cursor.dirty || maxGoal > cursor.cursorGoalUpdatedAt || maxTurn > cursor.cursorTurnUpdatedAt;

    let goals: RecoverySummaryGoal[] = [];
    if (structDirty) {
      const ref = refreshStructuredState(host, params.threadId, state);
      goals = ref.goals;
      cursor.cursorGoalUpdatedAt = ref.goalMaxUpdated;
      cursor.cursorTurnUpdatedAt = ref.turnMaxUpdated;
    } else {
      goals = host.query(
        "SELECT title, status, block_reason FROM goals WHERE thread_id = ? AND status NOT IN ('completed', 'cancelled') ORDER BY created_at ASC LIMIT 3",
        params.threadId,
      ).map((r) => ({
        title: asString(r.title),
        status: asString(r.status),
        ...(r.block_reason ? { blockReason: asString(r.block_reason) } : {}),
      }));
    }

    const cacheHit = hadValidCache && msgAdvance.scannedMessages === 0 && !structDirty;
    let nextVersion = cursor.version || 1;
    if (!existing || cursor.dirty || msgAdvance.changed || structDirty) {
      nextVersion = existing ? cursor.version + 1 : 1;
      host.sql.exec(
        `INSERT INTO thread_checkpoints(
           thread_id, version, cursor_msg_created_at, cursor_msg_id,
           cursor_goal_updated_at, cursor_turn_updated_at, checkpoint_json, dirty, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
         ON CONFLICT(thread_id) DO UPDATE SET
           version = excluded.version,
           cursor_msg_created_at = excluded.cursor_msg_created_at,
           cursor_msg_id = excluded.cursor_msg_id,
           cursor_goal_updated_at = excluded.cursor_goal_updated_at,
           cursor_turn_updated_at = excluded.cursor_turn_updated_at,
           checkpoint_json = excluded.checkpoint_json,
           dirty = 0,
           updated_at = excluded.updated_at`,
        params.threadId,
        nextVersion,
        msgAdvance.cursorCreatedAt,
        msgAdvance.cursorMsgId,
        cursor.cursorGoalUpdatedAt,
        cursor.cursorTurnUpdatedAt,
        JSON.stringify(state),
        Date.now(),
      );
    }

    const summary = buildThreadRecoverySummary({
      messages: state.recentMessages.filter((m) => m.createdAt <= params.cutoffCreatedAt),
      goals,
      checkpoint: {
        objective: state.objective || undefined,
        acceptance: state.acceptance || undefined,
        constraints: state.constraints.filter((c) => c.createdAt <= params.cutoffCreatedAt).map((c) => `${c.text} [msg:${c.sourceMessageId}]`),
        verifiedSteps: state.verifiedSteps.map((s) => ({
          title: s.title,
          verificationId: s.verificationId,
          resultSummary: s.resultSummary,
        })),
        artifacts: state.artifacts.map((a) => a.ref),
        unknownActions: state.unknownActions.map((u) => u.summary),
        blockers: state.blockers.map((b) => b.reason),
      },
      ...(params.maxChars === undefined ? {} : { maxChars: params.maxChars }),
    });
    return { summary, cacheHit, scannedMessages: msgAdvance.scannedMessages, version: nextVersion, state };
  });
}
