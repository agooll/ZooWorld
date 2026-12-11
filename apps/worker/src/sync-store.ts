import { normalizeLegacyModelId } from "../../../packages/protocol/src/index.ts";
import { parseRoomSettings } from "./room-settings.ts";
import { asNumber, asString, type Row } from "./do-utils.ts";
import { syncMemorySearchIndex } from "./memory-index.ts";

export interface SyncStoreContext {
  sql: SqlStorage;
  one(query: string, ...bindings: unknown[]): Row | undefined;
  query(query: string, ...bindings: unknown[]): Row[];
  runTx<T>(fn: () => T): T;
  workerInstanceId(): string;
}

export interface PortableStateSnapshot {
  version: 1;
  exportedAt: number;
  sourceInstanceId: string;
  bots: Row[];
  rooms: Row[];
  roomMembers: Row[];
  threads: Row[];
  messages: Row[];
  goals: Row[];
  goalSteps: Row[];
  memories: Row[];
  routines: Row[];
}

export interface SnapshotImportResult {
  ok: true;
  merged: {
    bots: number;
    rooms: number;
    roomMembers: number;
    threads: number;
    messages: number;
    goals: number;
    goalSteps: number;
    memories: number;
    routines: number;
  };
  skipped: number;
}

const BENIGN_TOKEN_KEYS = new Set([
  "input_tokens",
  "output_tokens",
  "total_tokens",
  "max_output_tokens",
  "token_count",
  "tokens",
]);
const SECRET_FIELD_PATTERN = /(secret|password|passwd|credential|api[-_]?key|private[-_]?key|authorization|cookie|ciphertext|encrypted|token)/i;

/** 递归检测快照中是否夹带任何秘密字段；词元用量计数字段除外。 */
export function findSnapshotSecretPaths(value: unknown, prefix = "", found: string[] = []): string[] {
  if (value === null || value === undefined || typeof value !== "object") return found;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      findSnapshotSecretPaths(value[i], `${prefix}[${i}]`, found);
    }
    return found;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key;
    const normalizedKey = key.toLowerCase();
    if (!BENIGN_TOKEN_KEYS.has(normalizedKey) && SECRET_FIELD_PATTERN.test(key)) {
      found.push(path);
    } else {
      findSnapshotSecretPaths(child, path, found);
    }
  }
  return found;
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * 导出不含任何凭据、会话密钥、API Key、连接令牌或审批授权的可移植业务状态快照。
 */
export function exportStateSnapshot(ctx: SyncStoreContext): PortableStateSnapshot {
  const bots = ctx.query(
    `SELECT id, name, instructions, model, avatar, role_description, created_at, memory_version
     FROM bots ORDER BY COALESCE(created_at, 0) ASC, id ASC`,
  );
  const rooms = ctx.query(
    `SELECT id, title, coordinator_bot_id, thread_id, version, memory_version, settings_json, created_at, updated_at
     FROM rooms ORDER BY created_at ASC, id ASC`,
  );
  const roomMembers = ctx.query(
    `SELECT room_id, bot_id, role, joined_at, removed_at, tool_access, muted
     FROM room_members ORDER BY joined_at ASC, room_id ASC, bot_id ASC`,
  );
  const threads = ctx.query(
    `SELECT id, bot_id, title, model, follows_bot_model, model_override, kind, room_id, parent_thread_id,
            goal_id, step_id, effort, cwd, ref_dirs_json, archived_at, memory_version, created_at, updated_at
     FROM threads ORDER BY created_at ASC, id ASC`,
  );
  const messages = ctx.query(
    `SELECT id, thread_id, role, text, thought, tools, bot_id, model, attachments_json,
            round_id, source_message_id, route_kind, created_at
     FROM messages ORDER BY created_at ASC, id ASC`,
  );
  const goals = ctx.query(
    `SELECT id, thread_id, owner_bot_id, title, objective, acceptance, checks_json, status,
            current_step_id, current_attempt, max_attempts, block_reason, recommended_action, last_error,
            checkpoint_json, created_at, updated_at, completed_at, max_replans, replan_count,
            max_plan_turns, plan_turns_used, max_total_attempts, total_attempts, version,
            review_decision, reviewed_at, reviewed_evidence_digest
     FROM goals ORDER BY created_at ASC, id ASC`,
  );
  const goalSteps = ctx.query(
    `SELECT id, goal_id, seq, owner_bot_id, title, instruction, acceptance, checks_json, depends_on,
            status, attempt, max_attempts, lane_thread_id, input_version, input_json, receipt_id,
            receipt_json, slot_id, workspace, access_mode, resources_json, workspace_base,
            changeset_json, writeback_state, checkpoint_json, result, error, failure_class,
            reviewed_attempt, review_decision, reviewed_at, reviewed_specs_digest,
            started_at, ended_at, updated_at
     FROM goal_steps ORDER BY goal_id ASC, seq ASC, id ASC`,
  );
  const memories = ctx.query(
    `SELECT id, scope, thread_id, room_id, bot_id, key, value, source, source_ref, confidence, tags,
            status, proposed_by_bot_id, confirmed_by, confirmed_at, superseded_by, supersedes_id,
            created_at, updated_at
     FROM memories ORDER BY created_at ASC, id ASC`,
  );
  const routines = ctx.query(
    `SELECT id, name, trigger_type, watch_path, watch_pattern, watch_event, source_url, prompt, cron, timezone, model, enabled, next_run_at, last_run_at,
            status, error, source_hash, thread_id, schedule_mode, run_at, last_summary
     FROM routines ORDER BY name ASC, id ASC`,
  );

  const snapshot: PortableStateSnapshot = {
    version: 1,
    exportedAt: Date.now(),
    sourceInstanceId: ctx.workerInstanceId(),
    bots,
    rooms,
    roomMembers,
    threads,
    messages,
    goals,
    goalSteps,
    memories,
    routines,
  };
  const secretPaths = findSnapshotSecretPaths(snapshot);
  if (secretPaths.length > 0) {
    throw new Error(`导出快照检测到疑似敏感字段，已中止导出（${secretPaths.slice(0, 5).join("、")}）`);
  }
  return snapshot;
}

/**
 * 幂等导入并合并可移植状态快照：拒绝任何包含敏感键的载荷；
 * 按主键 id + updated_at（较新者胜出）安全合并，不覆盖系统默认机器人。
 */
export function importStateSnapshot(ctx: SyncStoreContext, raw: unknown): SnapshotImportResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("无效的状态快照 JSON 对象");
  }
  const secretPaths = findSnapshotSecretPaths(raw);
  if (secretPaths.length > 0) {
    throw new Error(`状态快照包含禁止导入的敏感字段（${secretPaths.slice(0, 5).join("、")}）`);
  }
  const data = raw as Record<string, unknown>;
  if (data.version !== 1) {
    throw new Error("不支持的状态快照版本");
  }

  const list = (key: string): Row[] => {
    const val = data[key];
    if (val === undefined) return [];
    if (!Array.isArray(val)) throw new Error(`快照字段 ${key} 必须是数组`);
    return val.filter((item): item is Row => Boolean(item && typeof item === "object" && !Array.isArray(item)));
  };

  const bots = list("bots");
  const rooms = list("rooms");
  const roomMembers = list("roomMembers");
  const threads = list("threads");
  const messages = list("messages");
  const goals = list("goals");
  const goalSteps = list("goalSteps");
  const memories = list("memories");
  const routines = list("routines");

  return ctx.runTx(() => {
    const merged = {
      bots: 0,
      rooms: 0,
      roomMembers: 0,
      threads: 0,
      messages: 0,
      goals: 0,
      goalSteps: 0,
      memories: 0,
      routines: 0,
    };
    let skipped = 0;

    for (const row of bots) {
      const id = asString(row.id).trim();
      const name = asString(row.name).trim();
      if (!id || !name) { skipped += 1; continue; }
      const existing = ctx.one("SELECT id FROM bots WHERE id = ?", id);
      if (existing) { skipped += 1; continue; }
      ctx.sql.exec(
        `INSERT INTO bots(id, name, instructions, model, avatar, role_description, created_at, memory_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        name,
        asString(row.instructions),
        normalizeLegacyModelId(asString(row.model)),
        asNullableString(row.avatar),
        asNullableString(row.role_description),
        asNullableNumber(row.created_at) ?? Date.now(),
        asNumber(row.memory_version, 0),
      );
      merged.bots += 1;
    }

    for (const row of rooms) {
      const id = asString(row.id).trim();
      const title = asString(row.title).trim();
      const coordId = asString(row.coordinator_bot_id).trim();
      if (!id || !title || !coordId) { skipped += 1; continue; }
      const updatedAt = asNumber(row.updated_at, 0);
      const createdAt = asNumber(row.created_at, updatedAt || Date.now());
      let settingsJson: string | null = null;
      if (typeof row.settings_json === "string") {
        try {
          const data = JSON.parse(row.settings_json);
          const members = roomMembers.filter((member) => member.room_id === id && !member.removed_at).map((member) => ({
            botId: asString(member.bot_id), name: "", model: "", role: "member" as const, joinedAt: 0,
          }));
          const validated = data && typeof data === "object" ? parseRoomSettings({ members }, data) : undefined;
          if (validated) settingsJson = JSON.stringify(validated);
        } catch { /* Older or malformed settings are ignored. */ }
      }
      const existing = ctx.one("SELECT updated_at FROM rooms WHERE id = ?", id);
      if (!existing) {
        ctx.sql.exec(
          `INSERT INTO rooms(id, title, coordinator_bot_id, thread_id, version, memory_version, created_at, updated_at, settings_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id, title, coordId, asNullableString(row.thread_id), asNumber(row.version, 0),
          asNumber(row.memory_version, 0), createdAt, updatedAt || createdAt, settingsJson,
        );
        merged.rooms += 1;
      } else if (updatedAt > asNumber(existing.updated_at, 0)) {
        ctx.sql.exec(
          `UPDATE rooms SET title = ?, coordinator_bot_id = ?, thread_id = ?, version = ?, memory_version = ?, updated_at = ?, settings_json = COALESCE(?, settings_json) WHERE id = ?`,
          title, coordId, asNullableString(row.thread_id), asNumber(row.version, 0),
          asNumber(row.memory_version, 0), updatedAt, settingsJson, id,
        );
        merged.rooms += 1;
      } else {
        skipped += 1;
      }
    }

    for (const row of roomMembers) {
      const roomId = asString(row.room_id).trim();
      const botId = asString(row.bot_id).trim();
      if (!roomId || !botId) { skipped += 1; continue; }
      const existing = ctx.one("SELECT room_id FROM room_members WHERE room_id = ? AND bot_id = ?", roomId, botId);
      if (existing) { skipped += 1; continue; }
      ctx.sql.exec(
        `INSERT INTO room_members(room_id, bot_id, role, joined_at, removed_at, tool_access, muted) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        roomId, botId, asString(row.role, "member"), asNumber(row.joined_at, Date.now()), asNullableNumber(row.removed_at),
        row.tool_access === "readonly" ? "readonly" : "approval",
        row.muted ? 1 : 0,
      );
      merged.roomMembers += 1;
    }

    for (const row of threads) {
      const id = asString(row.id).trim();
      const botId = asString(row.bot_id).trim();
      if (!id || !botId) { skipped += 1; continue; }
      const updatedAt = asNumber(row.updated_at, 0);
      const createdAt = asNumber(row.created_at, updatedAt || Date.now());
      const existing = ctx.one("SELECT updated_at FROM threads WHERE id = ?", id);
      if (!existing) {
        ctx.sql.exec(
          `INSERT INTO threads(id, bot_id, title, model, follows_bot_model, model_override, kind, room_id, parent_thread_id,
             goal_id, step_id, effort, cwd, ref_dirs_json, archived_at, memory_version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          botId,
          asString(row.title, "新对话"),
          normalizeLegacyModelId(asString(row.model)),
          row.follows_bot_model === null || row.follows_bot_model === undefined ? null : asNumber(row.follows_bot_model, 1),
          normalizeLegacyModelId(asString(row.model_override)) || null,
          asString(row.kind, "direct"),
          asNullableString(row.room_id),
          asNullableString(row.parent_thread_id),
          asNullableString(row.goal_id),
          asNullableString(row.step_id),
          asNullableString(row.effort),
          asNullableString(row.cwd),
          asNullableString(row.ref_dirs_json),
          asNullableNumber(row.archived_at),
          asNumber(row.memory_version, 0),
          createdAt,
          updatedAt || createdAt,
        );
        merged.threads += 1;
      } else if (updatedAt > asNumber(existing.updated_at, 0)) {
        ctx.sql.exec(
          `UPDATE threads SET bot_id = ?, title = ?, model = ?, follows_bot_model = ?, model_override = ?,
             kind = ?, room_id = ?, effort = ?, cwd = ?, ref_dirs_json = ?, archived_at = ?, memory_version = ?, updated_at = ?
           WHERE id = ?`,
          botId,
          asString(row.title, "新对话"),
          normalizeLegacyModelId(asString(row.model)),
          row.follows_bot_model === null || row.follows_bot_model === undefined ? null : asNumber(row.follows_bot_model, 1),
          normalizeLegacyModelId(asString(row.model_override)) || null,
          asString(row.kind, "direct"),
          asNullableString(row.room_id),
          asNullableString(row.effort),
          asNullableString(row.cwd),
          asNullableString(row.ref_dirs_json),
          asNullableNumber(row.archived_at),
          asNumber(row.memory_version, 0),
          updatedAt,
          id,
        );
        merged.threads += 1;
      } else {
        skipped += 1;
      }
    }

    for (const row of messages) {
      const id = asString(row.id).trim();
      const threadId = asString(row.thread_id).trim();
      if (!id || !threadId) { skipped += 1; continue; }
      const existing = ctx.one("SELECT id FROM messages WHERE id = ?", id);
      if (existing) { skipped += 1; continue; }
      ctx.sql.exec(
        `INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, model, attachments_json,
           round_id, source_message_id, route_kind, created_at, streaming)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        id,
        threadId,
        asString(row.role, "user"),
        asString(row.text),
        asString(row.thought),
        asString(row.tools, "[]"),
        asNullableString(row.bot_id),
        asNullableString(row.model),
        asNullableString(row.attachments_json),
        asNullableString(row.round_id),
        asNullableString(row.source_message_id),
        asNullableString(row.route_kind),
        asNumber(row.created_at, Date.now()),
      );
      merged.messages += 1;
    }

    for (const row of goals) {
      const id = asString(row.id).trim();
      const threadId = asString(row.thread_id).trim();
      const title = asString(row.title).trim();
      if (!id || !threadId || !title) { skipped += 1; continue; }
      const updatedAt = asNumber(row.updated_at, 0);
      const createdAt = asNumber(row.created_at, updatedAt || Date.now());
      const existing = ctx.one("SELECT updated_at FROM goals WHERE id = ?", id);
      if (!existing) {
        ctx.sql.exec(
          `INSERT INTO goals(id, thread_id, owner_bot_id, title, objective, acceptance, checks_json, status,
             current_step_id, current_attempt, max_attempts, block_reason, recommended_action, last_error,
             checkpoint_json, created_at, updated_at, completed_at, max_replans, replan_count,
             max_plan_turns, plan_turns_used, max_total_attempts, total_attempts, version,
             review_decision, reviewed_at, reviewed_evidence_digest)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id, threadId, asNullableString(row.owner_bot_id), title, asString(row.objective), asString(row.acceptance),
          asString(row.checks_json, "{}"), asString(row.status, "blocked"), asNullableString(row.current_step_id),
          asNumber(row.current_attempt, 0), asNumber(row.max_attempts, 2), asNullableString(row.block_reason),
          asNullableString(row.recommended_action), asNullableString(row.last_error), asNullableString(row.checkpoint_json),
          createdAt, updatedAt || createdAt, asNullableNumber(row.completed_at), asNumber(row.max_replans, 1),
          asNumber(row.replan_count, 0), asNumber(row.max_plan_turns, 1), asNumber(row.plan_turns_used, 0),
          asNumber(row.max_total_attempts, 6), asNumber(row.total_attempts, 0), asNumber(row.version, 0),
          asNullableString(row.review_decision), asNullableNumber(row.reviewed_at), asNullableString(row.reviewed_evidence_digest),
        );
        merged.goals += 1;
      } else if (updatedAt > asNumber(existing.updated_at, 0)) {
        ctx.sql.exec(
          `UPDATE goals SET title = ?, objective = ?, acceptance = ?, checks_json = ?, status = ?,
             current_step_id = ?, block_reason = ?, recommended_action = ?, last_error = ?, checkpoint_json = ?,
             updated_at = ?, completed_at = ?, version = ?
           WHERE id = ?`,
          title, asString(row.objective), asString(row.acceptance), asString(row.checks_json, "{}"),
          asString(row.status, "blocked"), asNullableString(row.current_step_id), asNullableString(row.block_reason),
          asNullableString(row.recommended_action), asNullableString(row.last_error), asNullableString(row.checkpoint_json),
          updatedAt, asNullableNumber(row.completed_at), asNumber(row.version, 0), id,
        );
        merged.goals += 1;
      } else {
        skipped += 1;
      }
    }

    for (const row of goalSteps) {
      const id = asString(row.id).trim();
      const goalId = asString(row.goal_id).trim();
      if (!id || !goalId) { skipped += 1; continue; }
      const updatedAt = asNumber(row.updated_at, 0);
      const existing = ctx.one("SELECT updated_at FROM goal_steps WHERE id = ?", id);
      if (!existing) {
        ctx.sql.exec(
          `INSERT INTO goal_steps(id, goal_id, seq, owner_bot_id, title, instruction, acceptance, checks_json, depends_on,
             status, attempt, max_attempts, lane_thread_id, input_version, input_json, receipt_id, receipt_json,
             slot_id, workspace, access_mode, resources_json, workspace_base, changeset_json, writeback_state,
             checkpoint_json, result, error, failure_class, reviewed_attempt, review_decision, reviewed_at,
             reviewed_specs_digest, started_at, ended_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id, goalId, asNumber(row.seq, 1), asNullableString(row.owner_bot_id), asString(row.title),
          asString(row.instruction), asString(row.acceptance), asString(row.checks_json, "{}"), asString(row.depends_on, "[]"),
          asString(row.status, "pending"), asNumber(row.attempt, 0), asNumber(row.max_attempts, 2),
          asNullableString(row.lane_thread_id), asNumber(row.input_version, 0), asNullableString(row.input_json),
          asNullableString(row.receipt_id), asNullableString(row.receipt_json), asNullableString(row.slot_id),
          asNullableString(row.workspace), asNullableString(row.access_mode), asNullableString(row.resources_json),
          asNullableString(row.workspace_base), asNullableString(row.changeset_json), asNullableString(row.writeback_state),
          asNullableString(row.checkpoint_json), asNullableString(row.result), asNullableString(row.error),
          asNullableString(row.failure_class), asNullableNumber(row.reviewed_attempt), asNullableString(row.review_decision),
          asNullableNumber(row.reviewed_at), asNullableString(row.reviewed_specs_digest), asNullableNumber(row.started_at),
          asNullableNumber(row.ended_at), updatedAt || Date.now(),
        );
        merged.goalSteps += 1;
      } else if (updatedAt > asNumber(existing.updated_at, 0)) {
        ctx.sql.exec(
          `UPDATE goal_steps SET status = ?, attempt = ?, result = ?, error = ?, failure_class = ?,
             checkpoint_json = ?, changeset_json = ?, ended_at = ?, updated_at = ?
           WHERE id = ?`,
          asString(row.status, "pending"), asNumber(row.attempt, 0), asNullableString(row.result),
          asNullableString(row.error), asNullableString(row.failure_class), asNullableString(row.checkpoint_json),
          asNullableString(row.changeset_json), asNullableNumber(row.ended_at), updatedAt, id,
        );
        merged.goalSteps += 1;
      } else {
        skipped += 1;
      }
    }

    for (const row of memories) {
      const id = asString(row.id).trim();
      const key = asString(row.key).trim();
      if (!id || !key) { skipped += 1; continue; }
      const updatedAt = asNumber(row.updated_at, 0);
      const createdAt = asNumber(row.created_at, updatedAt || Date.now());
      const existing = ctx.one("SELECT updated_at FROM memories WHERE id = ?", id);
      if (!existing) {
        ctx.sql.exec(
          `INSERT INTO memories(id, scope, thread_id, room_id, bot_id, key, value, source, source_ref, confidence, tags,
             status, proposed_by_bot_id, confirmed_by, confirmed_at, superseded_by, supersedes_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id, asString(row.scope, "thread"), asNullableString(row.thread_id), asNullableString(row.room_id),
          asNullableString(row.bot_id), key, asString(row.value), asString(row.source, "sync"),
          asNullableString(row.source_ref), asNumber(row.confidence, 1), asString(row.tags, "[]"),
          asString(row.status, "accepted"), asNullableString(row.proposed_by_bot_id), asNullableString(row.confirmed_by),
          asNullableNumber(row.confirmed_at), asNullableString(row.superseded_by), asNullableString(row.supersedes_id),
          createdAt, updatedAt || createdAt,
        );
        syncMemorySearchIndex(ctx.sql, {
          id,
          key,
          value: asString(row.value),
          tags: asString(row.tags, "[]"),
          status: asString(row.status, "accepted"),
        }, updatedAt || createdAt);
        merged.memories += 1;
      } else if (updatedAt > asNumber(existing.updated_at, 0)) {
        ctx.sql.exec(
          `UPDATE memories SET key = ?, value = ?, confidence = ?, tags = ?, status = ?, superseded_by = ?, updated_at = ?
           WHERE id = ?`,
          key, asString(row.value), asNumber(row.confidence, 1), asString(row.tags, "[]"),
          asString(row.status, "accepted"), asNullableString(row.superseded_by), updatedAt, id,
        );
        syncMemorySearchIndex(ctx.sql, {
          id,
          key,
          value: asString(row.value),
          tags: asString(row.tags, "[]"),
          status: asString(row.status, "accepted"),
        }, updatedAt);
        merged.memories += 1;
      } else {
        skipped += 1;
      }
    }

    for (const row of routines) {
      const id = asString(row.id).trim();
      const name = asString(row.name).trim();
      if (!id || !name) { skipped += 1; continue; }
      const existing = ctx.one("SELECT id FROM routines WHERE id = ?", id);
      if (existing) { skipped += 1; continue; }
      ctx.sql.exec(
        `INSERT INTO routines(id, name, trigger_type, watch_path, watch_pattern, watch_event, source_url, prompt, cron, timezone, model, enabled, next_run_at, last_run_at,
           status, error, source_hash, thread_id, schedule_mode, run_at, last_summary)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, name, row.trigger_type === "folder" ? "folder" : "schedule", asNullableString(row.watch_path),
        asNullableString(row.watch_pattern), asNullableString(row.watch_event), asString(row.source_url), asString(row.prompt),
        asString(row.cron, "*/30 * * * *"), asString(row.timezone, "Asia/Shanghai"), normalizeLegacyModelId(asString(row.model)),
        asNumber(row.enabled, 1), asNumber(row.next_run_at, Date.now() + 60_000), asNullableNumber(row.last_run_at),
        asString(row.status, "waiting"), asNullableString(row.error), asNullableString(row.source_hash),
        asNullableString(row.thread_id), asString(row.schedule_mode, "cron"), asNullableNumber(row.run_at),
        asNullableString(row.last_summary),
      );
      merged.routines += 1;
    }

    return { ok: true, merged, skipped };
  });
}
