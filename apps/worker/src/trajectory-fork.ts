import { asNumber, asString, type Row } from "./do-utils.ts";

export interface TrajectoryHost {
  sql: SqlStorage;
  query<T extends Row>(sql: string, ...args: unknown[]): T[];
  one<T extends Row>(sql: string, ...args: unknown[]): T | undefined;
  runTx<T>(fn: () => T): T;
}

export interface ReplayStep {
  turnId: string;
  status: string;
  model: string;
  goalId?: string;
  stepId?: string;
  createdAt: number;
  endedAt?: number;
  userMessage?: { id: string; text: string };
  assistantMessage?: { id: string; text: string; toolsJson: string };
  recalledMemoryIds: string[];
  contextBudget?: Record<string, unknown>;
  traces: Array<{ kind: string; key: string; at: number; payload: Record<string, unknown> }>;
}

function safeJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || !raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

export function buildExecutionReplay(host: TrajectoryHost, threadId: string): ReplayStep[] {
  const turns = host.query<Row>(
    "SELECT id, status, model, goal_id, step_id, created_at, ended_at FROM turns WHERE thread_id = ? ORDER BY created_at ASC, rowid ASC",
    threadId,
  );
  const messages = host.query<Row>(
    "SELECT id, turn_id, role, text, tools, created_at FROM messages WHERE thread_id = ? ORDER BY created_at ASC, rowid ASC",
    threadId,
  );
  const traceRows = host.query<Row>(
    "SELECT turn_id, kind, key, at, payload_json FROM trace_events WHERE thread_id = ? ORDER BY at ASC, id ASC",
    threadId,
  );

  const tracesByTurn = new Map<string, ReplayStep["traces"]>();
  for (const row of traceRows) {
    const turnId = asString(row.turn_id);
    const list = tracesByTurn.get(turnId) ?? [];
    list.push({
      kind: asString(row.kind),
      key: asString(row.key),
      at: asNumber(row.at, 0),
      payload: safeJsonObject(row.payload_json),
    });
    tracesByTurn.set(turnId, list);
  }

  const msgsByTurn = new Map<string, Row[]>();
  for (const msg of messages) {
    const turnId = asString(msg.turn_id);
    if (!turnId) continue;
    const list = msgsByTurn.get(turnId) ?? [];
    list.push(msg);
    msgsByTurn.set(turnId, list);
  }

  return turns.map((turn) => {
    const turnId = asString(turn.id);
    const turnMsgs = msgsByTurn.get(turnId) ?? [];
    const userRow = turnMsgs.find((m) => asString(m.role) === "user");
    const assistantRow = [...turnMsgs].reverse().find((m) => asString(m.role) === "assistant");
    const traces = tracesByTurn.get(turnId) ?? [];

    const recalledMemoryIds = new Set<string>();
    let contextBudget: Record<string, unknown> | undefined;
    for (const trace of traces) {
      if (trace.kind === "memory" && Array.isArray(trace.payload.memoryIds)) {
        for (const id of trace.payload.memoryIds) {
          if (typeof id === "string" && id) recalledMemoryIds.add(id);
        }
      }
      if (trace.kind === "context" || trace.key.includes("context")) {
        contextBudget = trace.payload;
      }
    }

    return {
      turnId,
      status: asString(turn.status),
      model: asString(turn.model),
      goalId: asString(turn.goal_id) || undefined,
      stepId: asString(turn.step_id) || undefined,
      createdAt: asNumber(turn.created_at, 0),
      endedAt: turn.ended_at != null ? asNumber(turn.ended_at, 0) : undefined,
      userMessage: userRow ? { id: asString(userRow.id), text: asString(userRow.text) } : undefined,
      assistantMessage: assistantRow
        ? { id: asString(assistantRow.id), text: asString(assistantRow.text), toolsJson: asString(assistantRow.tools, "[]") }
        : undefined,
      recalledMemoryIds: [...recalledMemoryIds],
      contextBudget,
      traces,
    };
  });
}

export function forkThreadFromMessage(
  host: TrajectoryHost,
  params: {
    sourceThreadId: string;
    upToMessageId: string;
    modifiedInstruction?: string;
    overrideModel?: string;
    title?: string;
    now?: number;
  },
): {
  forkThreadId: string;
  sourceThreadId: string;
  copiedMessages: number;
  model: string;
  modifiedInstructionApplied: boolean;
} {
  const now = params.now ?? Date.now();
  const sourceThread = host.one<Row>("SELECT * FROM threads WHERE id = ?", params.sourceThreadId);
  if (!sourceThread) throw new Error(`源会话不存在：${params.sourceThreadId}`);

  const allMessages = host.query<Row>(
    "SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at ASC, rowid ASC",
    params.sourceThreadId,
  );
  const cutIndex = allMessages.findIndex((m) => asString(m.id) === params.upToMessageId);
  if (cutIndex < 0) throw new Error(`源消息不存在：${params.upToMessageId}`);

  const slice = allMessages.slice(0, cutIndex + 1);
  const forkThreadId = crypto.randomUUID();
  const resolvedModel = String(params.overrideModel ?? "").trim() || asString(sourceThread.model);
  const forkTitle = String(params.title ?? "").trim() || `${asString(sourceThread.title)}（分叉）`;
  let modifiedApplied = false;

  host.runTx(() => {
    host.sql.exec(
      `INSERT INTO threads(id, bot_id, title, model, acp_session_id, active_turn_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, NULL, ?, ?)`,
      forkThreadId,
      asString(sourceThread.bot_id),
      forkTitle,
      resolvedModel,
      now,
      now,
    );

    for (let i = 0; i < slice.length; i += 1) {
      const msg = slice[i]!;
      const isLast = i === slice.length - 1;
      const role = asString(msg.role);
      let text = asString(msg.text);
      if (isLast && params.modifiedInstruction !== undefined && role === "user") {
        text = params.modifiedInstruction;
        modifiedApplied = true;
      }
      host.sql.exec(
        `INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, created_at, streaming)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 0)`,
        crypto.randomUUID(),
        forkThreadId,
        role,
        text,
        asString(msg.thought),
        asString(msg.tools, "[]"),
        asNumber(msg.created_at, now),
      );
    }

    if (params.modifiedInstruction !== undefined && !modifiedApplied) {
      host.sql.exec(
        `INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, created_at, streaming)
         VALUES (?, ?, NULL, 'user', ?, '', '[]', ?, 0)`,
        crypto.randomUUID(),
        forkThreadId,
        params.modifiedInstruction,
        now,
      );
      modifiedApplied = true;
    }

    host.sql.exec(
      `INSERT INTO thread_forks(fork_thread_id, source_thread_id, source_message_id, source_goal_id, from_step_seq, override_model, created_at)
       VALUES (?, ?, ?, NULL, NULL, ?, ?)`,
      forkThreadId,
      params.sourceThreadId,
      params.upToMessageId,
      params.overrideModel ?? null,
      now,
    );
  });

  const copiedCount = slice.length + (params.modifiedInstruction !== undefined && asString(slice[slice.length - 1]?.role) !== "user" ? 1 : 0);
  return {
    forkThreadId,
    sourceThreadId: params.sourceThreadId,
    copiedMessages: copiedCount,
    model: resolvedModel,
    modifiedInstructionApplied: modifiedApplied,
  };
}

export function forkGoalFromStep(
  host: TrajectoryHost,
  params: {
    sourceGoalId: string;
    fromStepSeq: number;
    modifiedStepInstruction?: string;
    overrideModel?: string;
    now?: number;
  },
): {
  forkGoalId: string;
  forkThreadId: string;
  preservedSteps: number;
  resetSteps: number;
} {
  const now = params.now ?? Date.now();
  const goal = host.one<Row>("SELECT * FROM goals WHERE id = ?", params.sourceGoalId);
  if (!goal) throw new Error(`源目标不存在：${params.sourceGoalId}`);
  const sourceThread = host.one<Row>("SELECT * FROM threads WHERE id = ?", asString(goal.thread_id));
  if (!sourceThread) throw new Error(`源目标关联会话不存在：${asString(goal.thread_id)}`);

  const steps = host.query<Row>(
    "SELECT * FROM goal_steps WHERE goal_id = ? ORDER BY seq ASC",
    params.sourceGoalId,
  );
  if (!steps.some((s) => asNumber(s.seq, -1) === params.fromStepSeq)) {
    throw new Error(`未找到序号为 ${params.fromStepSeq} 的步骤`);
  }

  const forkThreadId = crypto.randomUUID();
  const forkGoalId = crypto.randomUUID();
  const resolvedModel = String(params.overrideModel ?? "").trim() || asString(sourceThread.model);
  let preservedSteps = 0;
  let resetSteps = 0;
  let firstResetStepId: string | null = null;

  host.runTx(() => {
    host.sql.exec(
      `INSERT INTO threads(id, bot_id, title, model, acp_session_id, active_turn_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, NULL, ?, ?)`,
      forkThreadId,
      asString(sourceThread.bot_id),
      `${asString(sourceThread.title)}（步骤 ${params.fromStepSeq} 分叉）`,
      resolvedModel,
      now,
      now,
    );

    host.sql.exec(
      `INSERT INTO goals(
         id, thread_id, title, objective, acceptance, checks_json, status, current_step_id,
         current_attempt, max_attempts, created_at, updated_at,
         max_replans, replan_count, max_plan_turns, plan_turns_used, max_total_attempts, total_attempts
       ) VALUES (?, ?, ?, ?, ?, ?, 'ready', NULL, 0, ?, ?, ?, ?, 0, ?, 0, ?, 0)`,
      forkGoalId,
      forkThreadId,
      `${asString(goal.title)}（分叉自步骤 ${params.fromStepSeq}）`,
      asString(goal.objective),
      asString(goal.acceptance),
      asString(goal.checks_json, "[]"),
      asNumber(goal.max_attempts, 2),
      now,
      now,
      asNumber(goal.max_replans, 1),
      asNumber(goal.max_plan_turns, 1),
      asNumber(goal.max_total_attempts, 6),
    );

    for (const step of steps) {
      const seq = asNumber(step.seq, 0);
      const newStepId = crypto.randomUUID();
      if (seq < params.fromStepSeq) {
        preservedSteps += 1;
        host.sql.exec(
          `INSERT INTO goal_steps(
             id, goal_id, seq, title, instruction, acceptance, checks_json, depends_on,
             status, attempt, max_attempts, turn_id, checkpoint_json, result, error, failure_class,
             started_at, ended_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, NULL, ?, ?, ?)`,
          newStepId,
          forkGoalId,
          seq,
          asString(step.title),
          asString(step.instruction),
          asString(step.acceptance),
          asString(step.checks_json, "[]"),
          asString(step.depends_on, "[]"),
          asString(step.status, "completed"),
          asNumber(step.attempt, 1),
          asNumber(step.max_attempts, 2),
          step.checkpoint_json ?? null,
          step.result ?? null,
          step.started_at ?? now,
          step.ended_at ?? now,
          now,
        );
      } else {
        resetSteps += 1;
        if (firstResetStepId === null) firstResetStepId = newStepId;
        const instruction = seq === params.fromStepSeq && params.modifiedStepInstruction !== undefined
          ? params.modifiedStepInstruction
          : asString(step.instruction);
        host.sql.exec(
          `INSERT INTO goal_steps(
             id, goal_id, seq, title, instruction, acceptance, checks_json, depends_on,
             status, attempt, max_attempts, turn_id, checkpoint_json, result, error, failure_class,
             started_at, ended_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?)`,
          newStepId,
          forkGoalId,
          seq,
          asString(step.title),
          instruction,
          asString(step.acceptance),
          asString(step.checks_json, "[]"),
          asString(step.depends_on, "[]"),
          asNumber(step.max_attempts, 2),
          now,
        );
      }
    }

    host.sql.exec("UPDATE goals SET current_step_id = ? WHERE id = ?", firstResetStepId, forkGoalId);
    host.sql.exec(
      `INSERT INTO thread_forks(fork_thread_id, source_thread_id, source_message_id, source_goal_id, from_step_seq, override_model, created_at)
       VALUES (?, ?, NULL, ?, ?, ?, ?)`,
      forkThreadId,
      asString(goal.thread_id),
      params.sourceGoalId,
      params.fromStepSeq,
      params.overrideModel ?? null,
      now,
    );
  });

  return { forkGoalId, forkThreadId, preservedSteps, resetSteps };
}
