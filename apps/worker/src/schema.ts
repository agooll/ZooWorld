import { repairLegacyMemoryScopes } from "./memory-scope-repair.ts";
import {
  DEFAULT_MODEL,
  isUnassignedOrLegacyAvatar,
  pickUniqueBotAnimalAvatar,
} from "../../../packages/protocol/src/index.ts";

export type SqlRow = Record<string, unknown>;

export interface SchemaMigrationDeps {
  sql: SqlStorage;
  addColumn: (table: string, column: string, definition: string) => void;
  query: <T extends SqlRow>(text: string, ...values: unknown[]) => T[];
  one: <T extends SqlRow>(text: string, ...values: unknown[]) => T | undefined;
  metaGet: (key: string) => unknown;
  metaSet: (key: string, value: unknown) => void;
  defaultBotId: () => string | undefined;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/**
 * Idempotent SQLite DDL, additive columns, and initial seed rows for PersonalAgentDO.
 */
export function migratePersonalAgentSchema(deps: SchemaMigrationDeps): void {
  const { sql, addColumn, query, one, metaGet, metaSet, defaultBotId } = deps;
  sql.exec(`
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS bots (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, instructions TEXT NOT NULL, model TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS threads (
      id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, title TEXT NOT NULL, model TEXT NOT NULL,
      acp_session_id TEXT, active_turn_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS rooms (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, coordinator_bot_id TEXT NOT NULL,
      thread_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS room_members (
      room_id TEXT NOT NULL, bot_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member',
      joined_at INTEGER NOT NULL, removed_at INTEGER, PRIMARY KEY (room_id, bot_id)
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, turn_id TEXT, role TEXT NOT NULL,
      text TEXT NOT NULL, thought TEXT NOT NULL, tools TEXT NOT NULL,
      created_at INTEGER NOT NULL, streaming INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS turns (
      id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, status TEXT NOT NULL,
      error TEXT, created_at INTEGER NOT NULL, ended_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY, turn_id TEXT NOT NULL, thread_id TEXT NOT NULL,
      tool TEXT NOT NULL, summary TEXT NOT NULL, options_json TEXT NOT NULL,
      status TEXT NOT NULL, decision TEXT, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id, created_at);
    CREATE INDEX IF NOT EXISTS approvals_thread ON approvals(thread_id, created_at);
    CREATE TABLE IF NOT EXISTS routines (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, source_url TEXT NOT NULL, prompt TEXT NOT NULL,
      cron TEXT NOT NULL, timezone TEXT NOT NULL, model TEXT NOT NULL, enabled INTEGER NOT NULL,
      next_run_at INTEGER NOT NULL, last_run_at INTEGER, status TEXT NOT NULL, error TEXT,
      source_hash TEXT, thread_id TEXT, pending_hash TEXT, pending_turn_id TEXT
    );
    CREATE TABLE IF NOT EXISTS goals (
      id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, title TEXT NOT NULL, objective TEXT NOT NULL,
      acceptance TEXT NOT NULL, checks_json TEXT NOT NULL, status TEXT NOT NULL,
      current_step_id TEXT, current_attempt INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 2,
      next_action_at INTEGER, block_reason TEXT, recommended_action TEXT, last_error TEXT,
      checkpoint_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER,
      max_replans INTEGER NOT NULL DEFAULT 1, replan_count INTEGER NOT NULL DEFAULT 0,
      max_plan_turns INTEGER NOT NULL DEFAULT 1, plan_turns_used INTEGER NOT NULL DEFAULT 0,
      max_total_attempts INTEGER NOT NULL DEFAULT 6, total_attempts INTEGER NOT NULL DEFAULT 0,
      candidate_plan_json TEXT, plan_turn_id TEXT
    );
    CREATE TABLE IF NOT EXISTS goal_steps (
      id TEXT PRIMARY KEY, goal_id TEXT NOT NULL, seq INTEGER NOT NULL, title TEXT NOT NULL,
      instruction TEXT NOT NULL, acceptance TEXT NOT NULL, checks_json TEXT NOT NULL,
      depends_on TEXT NOT NULL, status TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 2, turn_id TEXT, checkpoint_json TEXT, result TEXT,
      error TEXT, failure_class TEXT, started_at INTEGER, ended_at INTEGER, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS goal_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, goal_id TEXT NOT NULL, step_id TEXT,
      kind TEXT NOT NULL, detail TEXT, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS goal_verifications (
      id TEXT PRIMARY KEY, goal_id TEXT NOT NULL, step_id TEXT, attempt INTEGER NOT NULL,
      turn_id TEXT, status TEXT NOT NULL, specs_json TEXT NOT NULL, specs_digest TEXT NOT NULL,
      results_json TEXT NOT NULL DEFAULT '[]', daemon_generation INTEGER, workspace TEXT,
      code TEXT, message TEXT, superseded INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, verified_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS goal_verifications_goal ON goal_verifications(goal_id, created_at);
    CREATE INDEX IF NOT EXISTS goal_verifications_step ON goal_verifications(step_id, attempt, created_at);
    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY, scope TEXT NOT NULL, thread_id TEXT, key TEXT NOT NULL, value TEXT NOT NULL,
      source TEXT NOT NULL, source_ref TEXT, confidence REAL NOT NULL DEFAULT 1,
      tags TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS goals_thread ON goals(thread_id, updated_at);
    CREATE INDEX IF NOT EXISTS goals_next ON goals(status, next_action_at);
    CREATE INDEX IF NOT EXISTS goal_steps_goal ON goal_steps(goal_id, seq);
    CREATE INDEX IF NOT EXISTS goal_events_goal ON goal_events(goal_id, created_at);
    CREATE INDEX IF NOT EXISTS memories_scope ON memories(scope, thread_id, updated_at);
    CREATE TABLE IF NOT EXISTS artifacts (
      artifact_id TEXT NOT NULL, version INTEGER NOT NULL, sha256 TEXT NOT NULL,
      media_type TEXT NOT NULL, bytes INTEGER NOT NULL, storage TEXT NOT NULL,
      scope_kind TEXT NOT NULL, scope_id TEXT, uri TEXT NOT NULL, content TEXT NOT NULL,
      created_at INTEGER NOT NULL, PRIMARY KEY (artifact_id, version)
    );
  `);
  addColumn("turns", "goal_id", "TEXT");
  addColumn("turns", "step_id", "TEXT");
  addColumn("turns", "attempt", "INTEGER");
  addColumn("turns", "idempotency_key", "TEXT");
  addColumn("turns", "failure_class", "TEXT");
  addColumn("turns", "usage_json", "TEXT");
  addColumn("turns", "stop_reason", "TEXT");
  addColumn("turns", "model", "TEXT");
  addColumn("turns", "mode", "TEXT NOT NULL DEFAULT 'execute'");
  addColumn("turns", "turbo_binding", "TEXT");
  addColumn("turns", "daemon_generation", "INTEGER");
  addColumn("turns", "tool_events", "INTEGER NOT NULL DEFAULT 0");
  addColumn("goals", "max_replans", "INTEGER NOT NULL DEFAULT 1");
  addColumn("goals", "replan_count", "INTEGER NOT NULL DEFAULT 0");
  addColumn("goals", "max_plan_turns", "INTEGER NOT NULL DEFAULT 1");
  addColumn("goals", "plan_turns_used", "INTEGER NOT NULL DEFAULT 0");
  addColumn("goals", "max_total_attempts", "INTEGER NOT NULL DEFAULT 6");
  addColumn("goals", "total_attempts", "INTEGER NOT NULL DEFAULT 0");
  addColumn("goals", "candidate_plan_json", "TEXT");
  addColumn("goals", "plan_turn_id", "TEXT");
  addColumn("goal_verifications", "superseded", "INTEGER NOT NULL DEFAULT 0");
  addColumn("approvals", "decided_at", "INTEGER");
  addColumn("approvals", "tool_call_id", "TEXT");
  addColumn("approvals", "args_digest", "TEXT");
  addColumn("approvals", "consumed_at", "INTEGER");
  addColumn("approvals", "consumed_by_call_id", "TEXT");
  addColumn("approvals", "daemon_generation", "INTEGER");
  addColumn("approvals", "daemon_instance_id", "TEXT");
  addColumn("approvals", "connection_nonce", "TEXT");
  addColumn("approvals", "expires_at", "INTEGER");
  addColumn("approvals", "version", "INTEGER NOT NULL DEFAULT 0");
  addColumn("approvals", "dispatch_id", "TEXT");
  addColumn("approvals", "dispatch_started_at", "INTEGER");
  addColumn("approvals", "ack_deadline", "INTEGER");
  addColumn("goals", "version", "INTEGER NOT NULL DEFAULT 0");
  // P0：身份与任务上下文绑定。全部为加法列，旧行保持原值，回填只填空值。
  addColumn("turns", "bot_id", "TEXT");
  addColumn("turns", "context_version", "INTEGER");
  addColumn("turns", "context_json", "TEXT");
  addColumn("goals", "owner_bot_id", "TEXT");
  addColumn("goal_steps", "owner_bot_id", "TEXT");
  addColumn("memories", "bot_id", "TEXT");
  // P1：步骤级独立工作线程、输入快照版本与已验收回执绑定。全部为加法列。
  addColumn("goal_steps", "lane_thread_id", "TEXT");
  addColumn("goal_steps", "input_version", "INTEGER NOT NULL DEFAULT 0");
  addColumn("goal_steps", "input_json", "TEXT");
  addColumn("goal_steps", "receipt_id", "TEXT");
  addColumn("goal_steps", "receipt_json", "TEXT");
  // P2：执行槽与步骤授权目录；只加列，旧行保持空值。
  addColumn("turns", "slot_id", "TEXT");
  addColumn("goal_steps", "workspace", "TEXT");
  // P3：访问模式、资源互斥键、基线来源、冻结变更集与回写状态；旧行按只读处理。
  addColumn("goal_steps", "access_mode", "TEXT");
  addColumn("goal_steps", "resources_json", "TEXT");
  addColumn("goal_steps", "workspace_base", "TEXT");
  addColumn("goal_steps", "changeset_json", "TEXT");
  addColumn("goal_steps", "writeback_state", "TEXT");
  addColumn("goal_verifications", "changeset_json", "TEXT");
  // P4：房间、成员、lane 线程归属、真实发言机器人与团队事实门控。全部为加法列。
  addColumn("threads", "room_id", "TEXT");
  addColumn("threads", "kind", "TEXT NOT NULL DEFAULT 'direct'");
  addColumn("threads", "parent_thread_id", "TEXT");
  addColumn("threads", "goal_id", "TEXT");
  addColumn("threads", "step_id", "TEXT");
  addColumn("messages", "bot_id", "TEXT");
  addColumn("messages", "model", "TEXT");
  addColumn("memories", "room_id", "TEXT");
  addColumn("memories", "status", "TEXT NOT NULL DEFAULT 'accepted'");
  addColumn("memories", "proposed_by_bot_id", "TEXT");
  addColumn("memories", "confirmed_by", "TEXT");
  addColumn("memories", "confirmed_at", "INTEGER");
  addColumn("goal_steps", "instructions_json", "TEXT");
  addColumn("goal_steps", "slot_id", "TEXT");
  // P5：多执行机注册、连接代次/租约代次分离、附件元数据与机器人管理。全部为加法列/新表。
  addColumn("turns", "daemon_id", "TEXT");
  addColumn("turns", "connection_epoch", "INTEGER");
  addColumn("turns", "lease_epoch", "INTEGER");
  addColumn("goal_steps", "daemon_id", "TEXT");
  addColumn("goal_steps", "lease_epoch", "INTEGER NOT NULL DEFAULT 0");
  addColumn("goal_steps", "required_capabilities_json", "TEXT");
  addColumn("goal_steps", "cancellation_requested", "INTEGER NOT NULL DEFAULT 0");
  addColumn("approvals", "daemon_id", "TEXT");
  addColumn("messages", "attachments_json", "TEXT");
  addColumn("bots", "avatar", "TEXT");
  addColumn("bots", "role_description", "TEXT");
  addColumn("bots", "created_at", "INTEGER");
  addColumn("rooms", "version", "INTEGER NOT NULL DEFAULT 0");
  addColumn("rooms", "settings_json", "TEXT");
  addColumn("room_members", "tool_access", "TEXT NOT NULL DEFAULT 'approval'");
  addColumn("room_members", "muted", "INTEGER NOT NULL DEFAULT 0");
  addColumn("turns", "auto_room_version", "INTEGER");
  // P0：审批授权与推理档位。全部为加法列/新表，旧行行为不变。
  addColumn("approvals", "operation_json", "TEXT");
  addColumn("approvals", "auto", "INTEGER NOT NULL DEFAULT 0");
  addColumn("approvals", "auto_reason", "TEXT");
  addColumn("approvals", "grant_id", "TEXT");
  addColumn("approvals", "grant_scope", "TEXT");
  addColumn("approvals", "grant_error", "TEXT");
  addColumn("approvals", "workspace_real", "TEXT");
  addColumn("threads", "effort", "TEXT");
  addColumn("threads", "archived_at", "INTEGER");
  addColumn("threads", "cwd", "TEXT");
  addColumn("routines", "schedule_mode", "TEXT NOT NULL DEFAULT 'cron'");
  addColumn("routines", "run_at", "INTEGER");
  addColumn("routines", "last_summary", "TEXT");
  addColumn("routines", "trigger_type", "TEXT NOT NULL DEFAULT 'schedule'");
  addColumn("routines", "watch_path", "TEXT");
  addColumn("routines", "watch_pattern", "TEXT");
  addColumn("routines", "watch_event", "TEXT");
  addColumn("turns", "effort", "TEXT");
  addColumn("turns", "effort_confirmed", "TEXT");
  addColumn("turns", "session_rebuilt", "INTEGER");
  // 阶段 B：记忆选择/历史省略元数据与显式会话恢复标记。全部为加法列，旧行为不变。
  addColumn("turns", "memory_selection_json", "TEXT");
  addColumn("turns", "history_omission_json", "TEXT");
  addColumn("turns", "session_load_failed", "INTEGER");
  addColumn("turns", "recovered_by_turn_id", "TEXT");
  addColumn("turns", "recovered_from_turn_id", "TEXT");
  addColumn("turns", "new_session", "INTEGER NOT NULL DEFAULT 0");
  addColumn("turns", "prompt_submitted", "INTEGER NOT NULL DEFAULT 0");
  addColumn("turns", "produced_output", "INTEGER NOT NULL DEFAULT 0");
  addColumn("turns", "recovery_evidence_json", "TEXT");
  addColumn("turns", "c_tools_json", "TEXT");
  addColumn("turns", "session_id", "TEXT");
  addColumn("memories", "proposed_by_turn_id", "TEXT");
  addColumn("memories", "superseded_by", "TEXT");
  addColumn("memories", "supersedes_id", "TEXT");
  sql.exec(`
    CREATE TABLE IF NOT EXISTS tool_calls (
      id TEXT PRIMARY KEY,
      turn_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      tool TEXT NOT NULL,
      status TEXT NOT NULL,
      code TEXT,
      response_json TEXT,
      approval_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS tool_calls_turn ON tool_calls(turn_id, tool, created_at);
    CREATE INDEX IF NOT EXISTS memories_proposed_turn ON memories(proposed_by_turn_id);
    CREATE TABLE IF NOT EXISTS routine_runs (
      id TEXT PRIMARY KEY,
      routine_id TEXT NOT NULL,
      thread_id TEXT,
      turn_id TEXT,
      status TEXT NOT NULL,
      summary TEXT,
      error TEXT,
      started_at INTEGER NOT NULL,
      ended_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS routine_runs_routine ON routine_runs(routine_id, started_at DESC);
    CREATE TABLE IF NOT EXISTS memory_proposal_charges (
      id TEXT PRIMARY KEY,
      turn_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      room_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      memory_id TEXT,
      key_digest TEXT NOT NULL,
      request_id TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS memory_proposal_charges_turn ON memory_proposal_charges(turn_id);
    CREATE INDEX IF NOT EXISTS memory_proposal_charges_room ON memory_proposal_charges(room_id, created_at);
    CREATE INDEX IF NOT EXISTS memory_proposal_charges_bot ON memory_proposal_charges(bot_id, created_at);
    CREATE TABLE IF NOT EXISTS bot_tasks (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      parent_thread_id TEXT NOT NULL,
      parent_turn_id TEXT NOT NULL,
      requester_bot_id TEXT NOT NULL,
      target_bot_id TEXT NOT NULL,
      question TEXT NOT NULL,
      question_digest TEXT NOT NULL,
      status TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      child_thread_id TEXT,
      child_turn_id TEXT,
      daemon_id TEXT,
      connection_epoch INTEGER,
      lease_epoch INTEGER,
      prompt_submitted INTEGER NOT NULL DEFAULT 0,
      tool_events INTEGER NOT NULL DEFAULT 0,
      result_text TEXT,
      error_code TEXT,
      error_text TEXT,
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      started_at INTEGER,
      ended_at INTEGER,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS bot_tasks_parent ON bot_tasks(parent_thread_id, created_at);
    CREATE INDEX IF NOT EXISTS bot_tasks_queue ON bot_tasks(status, created_at);
    CREATE INDEX IF NOT EXISTS bot_tasks_child ON bot_tasks(child_turn_id);
    CREATE TABLE IF NOT EXISTS bot_task_charges (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      parent_turn_id TEXT NOT NULL,
      parent_thread_id TEXT NOT NULL,
      room_id TEXT NOT NULL,
      requester_bot_id TEXT NOT NULL,
      target_bot_id TEXT NOT NULL,
      request_id TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS bot_task_charges_turn ON bot_task_charges(parent_turn_id);
    CREATE INDEX IF NOT EXISTS bot_task_charges_thread ON bot_task_charges(parent_thread_id, created_at);
    CREATE INDEX IF NOT EXISTS bot_task_charges_room ON bot_task_charges(room_id, created_at);
  `);
  sql.exec(`
    INSERT OR IGNORE INTO memory_proposal_charges(id, turn_id, thread_id, room_id, bot_id, memory_id, key_digest, request_id, created_at)
    SELECT 'legacy:' || id, proposed_by_turn_id, COALESCE(thread_id, ''), room_id, proposed_by_bot_id, id, '',
           'legacy:' || id, created_at
    FROM memories
    WHERE proposed_by_turn_id IS NOT NULL AND room_id IS NOT NULL AND proposed_by_bot_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM memory_proposal_charges c WHERE c.memory_id = memories.id)
  `);
  addColumn("tool_calls", "approval_id", "TEXT");
  sql.exec(`
    CREATE TABLE IF NOT EXISTS approval_grants (
      id TEXT PRIMARY KEY,
      scope_kind TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      daemon_id TEXT NOT NULL,
      workspace_real TEXT NOT NULL,
      tool TEXT NOT NULL,
      matcher TEXT NOT NULL,
      value TEXT NOT NULL,
      value_key TEXT NOT NULL,
      key_platform TEXT,
      created_at INTEGER NOT NULL,
      source_approval_id TEXT NOT NULL,
      last_used_at INTEGER,
      use_count INTEGER NOT NULL DEFAULT 0,
      revoked_at INTEGER,
      UNIQUE(scope_kind, scope_id, bot_id, daemon_id, workspace_real, tool, matcher, value_key)
    );
    CREATE INDEX IF NOT EXISTS approval_grants_scope ON approval_grants(scope_kind, scope_id, revoked_at);
    CREATE INDEX IF NOT EXISTS approval_grants_bot ON approval_grants(bot_id, revoked_at);
    CREATE TABLE IF NOT EXISTS approval_audit (
      id TEXT PRIMARY KEY,
      at INTEGER NOT NULL,
      action TEXT NOT NULL,
      grant_id TEXT NOT NULL,
      approval_id TEXT,
      thread_id TEXT,
      tool TEXT NOT NULL,
      matcher TEXT NOT NULL,
      value TEXT NOT NULL,
      scope_kind TEXT NOT NULL,
      actor TEXT NOT NULL,
      detail TEXT
    );
    CREATE INDEX IF NOT EXISTS approval_audit_at ON approval_audit(at DESC);
    CREATE INDEX IF NOT EXISTS approval_audit_grant ON approval_audit(grant_id, at);
  `);
  addColumn("approval_grants", "key_platform", "TEXT");
  sql.exec(`
    CREATE TABLE IF NOT EXISTS daemons (
      daemon_id TEXT PRIMARY KEY, name TEXT NOT NULL,
      capabilities_json TEXT NOT NULL DEFAULT '{}', capability_tags TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'offline', connection_epoch INTEGER NOT NULL DEFAULT 0,
      connected_at INTEGER, last_heartbeat_at INTEGER, last_seen_at INTEGER,
      device_id TEXT, cwd TEXT, instance_id TEXT, client_instance_id TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS attachments (
      id TEXT PRIMARY KEY, thread_id TEXT, name TEXT NOT NULL, mime_type TEXT NOT NULL,
      bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, storage_ref TEXT NOT NULL UNIQUE,
      content TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS attachments_thread ON attachments(thread_id, created_at);
    CREATE INDEX IF NOT EXISTS daemons_status ON daemons(status, updated_at);
  `);
  sql.exec("CREATE INDEX IF NOT EXISTS room_members_room ON room_members(room_id, removed_at)");
  sql.exec("CREATE INDEX IF NOT EXISTS threads_room ON threads(room_id, kind, updated_at)");
  sql.exec("CREATE INDEX IF NOT EXISTS messages_bot ON messages(bot_id, created_at)");
  sql.exec(`
    UPDATE threads SET
      kind = 'lane',
      parent_thread_id = COALESCE(parent_thread_id, (SELECT g.thread_id FROM goal_steps s JOIN goals g ON g.id = s.goal_id WHERE s.lane_thread_id = threads.id LIMIT 1)),
      goal_id = COALESCE(goal_id, (SELECT s.goal_id FROM goal_steps s WHERE s.lane_thread_id = threads.id LIMIT 1)),
      step_id = COALESCE(step_id, (SELECT s.id FROM goal_steps s WHERE s.lane_thread_id = threads.id LIMIT 1))
    WHERE (kind IS NULL OR kind = 'direct')
      AND id IN (SELECT lane_thread_id FROM goal_steps WHERE lane_thread_id IS NOT NULL)
  `);
  sql.exec(`
    UPDATE threads SET room_id = (SELECT parent.room_id FROM threads parent WHERE parent.id = threads.parent_thread_id)
    WHERE room_id IS NULL AND parent_thread_id IS NOT NULL
  `);
  const now = Date.now();
  sql.exec(
    `UPDATE approvals SET status = 'expired', decision = COALESCE(decision, 'stale_unbound'), decided_at = ?, version = version + 1
     WHERE status = 'pending' AND (daemon_generation IS NULL OR daemon_instance_id IS NULL OR connection_nonce IS NULL OR expires_at IS NULL)`,
    now,
  );
  sql.exec(
    `UPDATE approvals SET status = 'expired', decision = COALESCE(decision, 'orphaned'), decided_at = ?, version = version + 1
     WHERE status = 'pending' AND turn_id IN (SELECT id FROM turns WHERE status IN ('completed','failed','cancelled'))`,
    now,
  );
  sql.exec(
    `UPDATE approvals SET status = 'expired', decision = COALESCE(decision, 'expired'), decided_at = ?, version = version + 1
     WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?`,
    now, now,
  );
  sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS turns_idempotency ON turns(idempotency_key) WHERE idempotency_key IS NOT NULL");
  sql.exec(`
    CREATE TABLE IF NOT EXISTS trace_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      turn_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      key TEXT NOT NULL,
      at INTEGER NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS trace_events_key ON trace_events(turn_id, key);
    CREATE INDEX IF NOT EXISTS trace_events_turn ON trace_events(turn_id, at, id);
  `);
  if (query<SqlRow>("SELECT id FROM bots LIMIT 1").length === 0) {
    const botId = crypto.randomUUID();
    const threadId = crypto.randomUUID();
    const seedNow = Date.now();
    sql.exec(
      "INSERT INTO bots(id, name, instructions, model, avatar, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      botId,
      "Zoo World",
      "你是 Zoo World，用户的个人 Agent。回答清晰、直接，行动前遵守权限边界。",
      DEFAULT_MODEL,
      "zoo:lion",
      seedNow,
    );
    sql.exec(
      "INSERT INTO threads(id, bot_id, title, model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      threadId,
      botId,
      "新对话",
      DEFAULT_MODEL,
      seedNow,
      seedNow,
    );
  }
  if (!metaGet("default_model_crouton_v1")) {
    const old = "opencode-go/deepseek-v4.1-flash";
    sql.exec("UPDATE bots SET model = ? WHERE model = ?", DEFAULT_MODEL, old);
    sql.exec("UPDATE threads SET model = ? WHERE model = ?", DEFAULT_MODEL, old);
    if (metaGet("defaultModel") === old) metaSet("defaultModel", DEFAULT_MODEL);
    metaSet("default_model_crouton_v1", true);
  }
  if (!metaGet("avatar_unified_colors_v1")) {
    const botRows = query<SqlRow>("SELECT id, name, avatar FROM bots ORDER BY rowid");
    const assigned: (string | undefined)[] = [];
    for (const row of botRows) {
      const current = row.avatar ? asString(row.avatar) : undefined;
      if (current && !isUnassignedOrLegacyAvatar(current)) assigned.push(current);
    }
    for (const row of botRows) {
      const current = row.avatar ? asString(row.avatar) : undefined;
      if (!current || isUnassignedOrLegacyAvatar(current)) {
        const preferred = (asString(row.name) === "Zoo World" || asString(row.name) === "Aster" || asString(row.name) === "Asterisk")
          ? "zoo:lion"
          : current;
        const picked = pickUniqueBotAnimalAvatar(assigned, preferred);
        assigned.push(picked);
        sql.exec("UPDATE bots SET avatar = ? WHERE id = ?", picked, asString(row.id));
      }
    }
    metaSet("avatar_unified_colors_v1", true);
  }
  if (!metaGet("zoo_world_default_bot_v1")) {
    const first = one<SqlRow>("SELECT id, name, instructions, avatar FROM bots ORDER BY rowid LIMIT 1");
    if (first) {
      const name = asString(first.name);
      const avatar = asString(first.avatar);
      const instructions = asString(first.instructions).trim();
      const isLegacyStarter = name === "Aster" || name === "Asterisk";
      const isLegacyPrompt = !instructions
        || instructions === "你是 Asterisk，用户的个人 Agent。回答清晰、直接，行动前遵守权限边界。"
        || instructions === "你是 Aster，用户的个人 Agent。回答清晰、直接，行动前遵守权限边界。";
      if (isLegacyStarter && (avatar === "role:indigo" || !avatar)) {
        sql.exec(
          "UPDATE bots SET name = ?, avatar = ?, instructions = ? WHERE id = ?",
          "Zoo World",
          "zoo:lion",
          isLegacyPrompt ? "你是 Zoo World，用户的个人 Agent。回答清晰、直接，行动前遵守权限边界。" : asString(first.instructions),
          asString(first.id),
        );
      }
    }
    metaSet("zoo_world_default_bot_v1", true);
  }
  if (!metaGet("zoo_world_default_avatar_v2")) {
    const sysId = defaultBotId();
    const sysRow = sysId ? one<SqlRow>("SELECT id, name, avatar FROM bots WHERE id = ?", sysId) : undefined;
    const sysAvatar = sysRow?.avatar ? asString(sysRow.avatar).trim() : "";
    if (sysRow && (!sysAvatar || sysAvatar.startsWith("role:"))) {
      sql.exec("UPDATE bots SET avatar = ? WHERE id = ?", "zoo:lion", asString(sysRow.id));
    }
    metaSet("zoo_world_default_avatar_v2", true);
  }
  const firstBot = one<SqlRow>("SELECT id FROM bots ORDER BY rowid LIMIT 1");
  const firstBotId = firstBot ? asString(firstBot.id) : undefined;
  if (firstBotId) {
    if (!metaGet("default_bot_id_v1")) metaSet("default_bot_id_v1", firstBotId);
    sql.exec("UPDATE bots SET created_at = ? WHERE created_at IS NULL", Date.now());
    const resolvedDefaultBotId = defaultBotId() ?? firstBotId;
    sql.exec("UPDATE memories SET bot_id = ? WHERE bot_id IS NULL", resolvedDefaultBotId);
    sql.exec(
      "UPDATE turns SET bot_id = (SELECT bot_id FROM threads WHERE threads.id = turns.thread_id) WHERE bot_id IS NULL",
    );
    sql.exec(
      "UPDATE goals SET owner_bot_id = (SELECT bot_id FROM threads WHERE threads.id = goals.thread_id) WHERE owner_bot_id IS NULL",
    );
    sql.exec(
      "UPDATE goal_steps SET owner_bot_id = (SELECT owner_bot_id FROM goals WHERE goals.id = goal_steps.goal_id) WHERE owner_bot_id IS NULL",
    );
  }
  addColumn("daemons", "configured_api_profiles_json", "TEXT");
  sql.exec(`
    CREATE TABLE IF NOT EXISTS api_profiles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      protocol TEXT NOT NULL,
      base_url TEXT NOT NULL,
      models_json TEXT NOT NULL,
      auth_mode TEXT NOT NULL,
      env_var_name TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      version INTEGER NOT NULL DEFAULT 1,
      config_fingerprint TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  if (typeof metaGet("worker_instance_id") !== "string" || !metaGet("worker_instance_id")) {
    metaSet("worker_instance_id", crypto.randomUUID());
  }
  addColumn("goal_steps", "reviewed_attempt", "INTEGER");
  addColumn("goal_steps", "review_decision", "TEXT");
  addColumn("goal_steps", "reviewed_at", "INTEGER");
  addColumn("goal_steps", "reviewed_specs_digest", "TEXT");
  addColumn("goals", "review_decision", "TEXT");
  addColumn("goals", "reviewed_at", "INTEGER");
  addColumn("goals", "reviewed_evidence_digest", "TEXT");
  sql.exec(`
    CREATE TABLE IF NOT EXISTS goal_attempt_risks (
      goal_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      attempt INTEGER NOT NULL,
      turn_id TEXT,
      reasons_json TEXT NOT NULL,
      evidence_keys_json TEXT NOT NULL DEFAULT '[]',
      revision INTEGER NOT NULL DEFAULT 1,
      confirmed_revision INTEGER NOT NULL DEFAULT 0,
      confirmed_at INTEGER,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (goal_id, step_id, attempt)
    );
    CREATE INDEX IF NOT EXISTS goal_attempt_risks_goal ON goal_attempt_risks(goal_id, step_id, attempt);
  `);
  addColumn("goal_attempt_risks", "evidence_keys_json", "TEXT NOT NULL DEFAULT '[]'");
  sql.exec("CREATE INDEX IF NOT EXISTS memories_bot ON memories(bot_id, scope, thread_id, updated_at)");
  sql.exec("CREATE INDEX IF NOT EXISTS turns_bot ON turns(bot_id, created_at)");
  sql.exec("CREATE INDEX IF NOT EXISTS goals_owner ON goals(owner_bot_id, updated_at)");
  addColumn("threads", "queue_blocked_turn_id", "TEXT");
  addColumn("threads", "queue_blocked_reason", "TEXT");
  addColumn("messages", "round_id", "TEXT");
  addColumn("messages", "source_message_id", "TEXT");
  addColumn("messages", "route_kind", "TEXT");
  addColumn("messages", "delivery_mode", "TEXT");
  addColumn("messages", "steer_status", "TEXT");
  addColumn("messages", "steer_error", "TEXT");
  addColumn("messages", "steer_id", "TEXT");
  sql.exec("CREATE INDEX IF NOT EXISTS messages_steer ON messages(turn_id, steer_id)");
  addColumn("turns", "round_id", "TEXT");
  addColumn("turns", "source_message_id", "TEXT");
  addColumn("turns", "route_kind", "TEXT");
  addColumn("turns", "queue_order", "INTEGER");
  addColumn("turns", "pending_seen_ids_json", "TEXT");
  addColumn("turns", "identity_version", "TEXT");
  addColumn("threads", "acp_identity_version", "TEXT");
  addColumn("bots", "memory_version", "INTEGER NOT NULL DEFAULT 0");
  addColumn("rooms", "memory_version", "INTEGER NOT NULL DEFAULT 0");
  addColumn("threads", "memory_version", "INTEGER NOT NULL DEFAULT 0");
  addColumn("threads", "acp_memory_version", "TEXT");
  addColumn("turns", "memory_version", "TEXT");
  sql.exec(`
    CREATE TABLE IF NOT EXISTS room_bot_sessions (
      thread_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      acp_session_id TEXT,
      model TEXT,
      daemon_id TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (thread_id, bot_id)
    );
    CREATE TABLE IF NOT EXISTS room_bot_session_messages (
      thread_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      acp_session_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      PRIMARY KEY (thread_id, bot_id, acp_session_id, message_id)
    );
    CREATE TABLE IF NOT EXISTS send_receipts (
      thread_id TEXT NOT NULL,
      send_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      status_code INTEGER NOT NULL,
      response_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (thread_id, send_id)
    );
    CREATE INDEX IF NOT EXISTS turns_queue ON turns(thread_id, status, queue_order, created_at);
  `);
  addColumn("room_bot_sessions", "identity_version", "TEXT");
  addColumn("room_bot_sessions", "memory_version", "TEXT");
  addColumn("threads", "follows_bot_model", "INTEGER");
  addColumn("threads", "model_override", "TEXT");
  addColumn("threads", "ref_dirs_json", "TEXT");
  addColumn("threads", "auto_approve", "INTEGER NOT NULL DEFAULT 0");
  addColumn("threads", "quick_starts_json", "TEXT");
  addColumn("rooms", "archived_at", "INTEGER");
  addColumn("rooms", "paused", "INTEGER NOT NULL DEFAULT 0");
  addColumn("rooms", "auto_rounds_used", "INTEGER NOT NULL DEFAULT 0");
  addColumn("rooms", "round_limited", "INTEGER NOT NULL DEFAULT 0");
  addColumn("bots", "settings_json", "TEXT");
  addColumn("approval_grants", "room_id", "TEXT");
  sql.exec(`
    CREATE TABLE IF NOT EXISTS saved_plans (
      id TEXT PRIMARY KEY,
      room_id TEXT,
      bot_id TEXT,
      title TEXT NOT NULL,
      objective TEXT NOT NULL,
      acceptance TEXT NOT NULL,
      steps_json TEXT NOT NULL DEFAULT '[]',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS saved_plans_scope ON saved_plans(room_id, bot_id, updated_at);
  `);
  // 移除纯文本直连 api: 前缀，幂等迁移存量绑定到 Pi 本地工具引擎 pi:
  sql.exec(`
    UPDATE bots SET model = 'pi:' || SUBSTR(TRIM(model), 5) WHERE LOWER(TRIM(model)) LIKE 'api:%';
    UPDATE threads SET model = 'pi:' || SUBSTR(TRIM(model), 5) WHERE LOWER(TRIM(model)) LIKE 'api:%';
    UPDATE threads SET model_override = 'pi:' || SUBSTR(TRIM(model_override), 5) WHERE model_override IS NOT NULL AND LOWER(TRIM(model_override)) LIKE 'api:%';
    UPDATE routines SET model = 'pi:' || SUBSTR(TRIM(model), 5) WHERE LOWER(TRIM(model)) LIKE 'api:%';
  `);
  const preferredMeta = metaGet("userPreferredDefaultModel");
  if (typeof preferredMeta === "string" && preferredMeta.trim().toLowerCase().startsWith("api:")) {
    metaSet("userPreferredDefaultModel", `pi:${preferredMeta.trim().slice(4)}`);
  }

  sql.exec(`
    CREATE TABLE IF NOT EXISTS channel_bridges (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      target_kind TEXT NOT NULL DEFAULT 'thread',
      target_id TEXT NOT NULL,
      allowed_senders_json TEXT NOT NULL DEFAULT '[]',
      bot_username TEXT,
      app_id TEXT,
      last_event_at INTEGER,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS channel_secrets (
      channel_id TEXT PRIMARY KEY,
      bot_token TEXT,
      webhook_secret TEXT,
      app_secret TEXT,
      verification_token TEXT,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS channel_deliveries (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      external_event_id TEXT,
      external_chat_id TEXT NOT NULL,
      external_message_id TEXT,
      external_sender_id TEXT,
      thread_id TEXT NOT NULL,
      turn_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(channel_id, external_event_id)
    );

    CREATE INDEX IF NOT EXISTS idx_channel_deliveries_turn ON channel_deliveries(turn_id);
    CREATE INDEX IF NOT EXISTS idx_channel_deliveries_channel ON channel_deliveries(channel_id, created_at);
  `);

  addColumn("channel_bridges", "config_json", "TEXT");
  addColumn("channel_bridges", "wecom_agent_id", "TEXT");
  addColumn("channel_bridges", "last_uid", "INTEGER DEFAULT 0");
  addColumn("channel_secrets", "encoding_aes_key", "TEXT");
  addColumn("channel_secrets", "robot_webhook_url", "TEXT");
  addColumn("channel_secrets", "email_password", "TEXT");
  addColumn("channel_deliveries", "reply_url", "TEXT");
  addColumn("channel_deliveries", "external_subject", "TEXT");
  addColumn("memories", "key_norm", "TEXT");
  addColumn("memories", "indexed_at", "INTEGER");
  addColumn("turns", "handoff_id", "TEXT");
  sql.exec(`
    CREATE TABLE IF NOT EXISTS memory_terms (
      term TEXT NOT NULL,
      memory_id TEXT NOT NULL,
      PRIMARY KEY (term, memory_id)
    );
    CREATE TABLE IF NOT EXISTS memory_embeddings (
      memory_id TEXT NOT NULL,
      model TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      dims INTEGER NOT NULL,
      vector_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (memory_id, model)
    );
    CREATE INDEX IF NOT EXISTS memories_key_norm ON memories(status, key_norm);
    CREATE INDEX IF NOT EXISTS memories_unindexed ON memories(status, indexed_at);
    CREATE INDEX IF NOT EXISTS memory_terms_mem ON memory_terms(memory_id);
    CREATE INDEX IF NOT EXISTS memory_embeddings_model ON memory_embeddings(model, updated_at);
    CREATE TABLE IF NOT EXISTS room_handoffs (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      turn_id TEXT NOT NULL UNIQUE,
      user_message_id TEXT,
      upstream_message_id TEXT NOT NULL,
      upstream_turn_id TEXT,
      from_bot_id TEXT NOT NULL,
      to_bot_id TEXT NOT NULL,
      source_length INTEGER NOT NULL DEFAULT 0,
      delivery_mode TEXT NOT NULL DEFAULT 'pending',
      delivery_session_id TEXT,
      delivered_ranges_json TEXT NOT NULL DEFAULT '[]',
      evidence_refs_json TEXT NOT NULL DEFAULT '[]',
      missing_input INTEGER NOT NULL DEFAULT 0,
      submitted INTEGER NOT NULL DEFAULT 0,
      reply_message_id TEXT,
      verified INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS room_handoffs_thread ON room_handoffs(thread_id, created_at);
    CREATE INDEX IF NOT EXISTS room_handoffs_upstream ON room_handoffs(upstream_message_id, to_bot_id);
    CREATE TABLE IF NOT EXISTS thread_checkpoints (
      thread_id TEXT PRIMARY KEY,
      version INTEGER NOT NULL DEFAULT 1,
      cursor_msg_created_at INTEGER NOT NULL DEFAULT 0,
      cursor_msg_id TEXT NOT NULL DEFAULT '',
      cursor_goal_updated_at INTEGER NOT NULL DEFAULT 0,
      cursor_turn_updated_at INTEGER NOT NULL DEFAULT 0,
      checkpoint_json TEXT NOT NULL,
      dirty INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS turns_thread ON turns(thread_id, created_at, id);
    CREATE INDEX IF NOT EXISTS messages_thread_order ON messages(thread_id, created_at, id);
  `);
  addColumn("turns", "queued_caps_json", "TEXT");
  addColumn("goals", "max_model_turns", "INTEGER");
  sql.exec(`
    CREATE TABLE IF NOT EXISTS memory_extraction_jobs (
      id TEXT PRIMARY KEY,
      source_event_id TEXT NOT NULL,
      candidate_key TEXT NOT NULL,
      trigger_kind TEXT NOT NULL,
      scope TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      thread_id TEXT,
      room_id TEXT,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      resulting_memory_id TEXT,
      next_retry_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(source_event_id, candidate_key)
    );
    CREATE INDEX IF NOT EXISTS memory_extraction_due ON memory_extraction_jobs(status, next_retry_at);
    CREATE TABLE IF NOT EXISTS goal_budget_ledger (
      id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL,
      step_id TEXT,
      turn_id TEXT NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 0,
      kind TEXT NOT NULL DEFAULT 'step',
      units INTEGER NOT NULL DEFAULT 1,
      state TEXT NOT NULL,
      reason TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(goal_id, turn_id, attempt, kind)
    );
    CREATE INDEX IF NOT EXISTS goal_budget_ledger_goal ON goal_budget_ledger(goal_id, state);
  `);
  addColumn("approvals", "reason", "TEXT");
  addColumn("messages", "pinned", "INTEGER NOT NULL DEFAULT 0");
  addColumn("messages", "reactions_json", "TEXT");
  addColumn("turns", "next_suggestion", "TEXT");
  addColumn("turns", "auto_check_json", "TEXT");
  sql.exec(`
    CREATE TABLE IF NOT EXISTS team_change_receipts (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      turn_id TEXT,
      tool TEXT NOT NULL,
      action TEXT NOT NULL,
      summary TEXT NOT NULL,
      undoable INTEGER NOT NULL DEFAULT 1,
      undone_at INTEGER,
      undo_error TEXT,
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_team_change_thread ON team_change_receipts(thread_id, created_at);

    CREATE TABLE IF NOT EXISTS message_reactions (
      message_id TEXT NOT NULL,
      emoji TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (message_id, emoji)
    );

    CREATE TABLE IF NOT EXISTS workspace_checks (
      cwd TEXT PRIMARY KEY,
      commands_json TEXT NOT NULL DEFAULT '[]',
      repair_mode TEXT NOT NULL DEFAULT 'auto',
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS room_hold_backlog (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      source_message_id TEXT NOT NULL,
      from_label TEXT NOT NULL,
      preview TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      consumed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_hold_backlog_room_bot ON room_hold_backlog(room_id, bot_id, consumed_at, created_at);

    CREATE TABLE IF NOT EXISTS user_questions (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      bot_id TEXT,
      question TEXT NOT NULL,
      options_json TEXT NOT NULL DEFAULT '[]',
      multi_select INTEGER NOT NULL DEFAULT 0,
      allow_custom INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'pending',
      selected_json TEXT,
      custom_text TEXT,
      answer_text TEXT,
      created_at INTEGER NOT NULL,
      answered_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_user_questions_thread ON user_questions(thread_id, created_at);

    CREATE TABLE IF NOT EXISTS memory_dream_proposals (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      reason TEXT NOT NULL,
      source_ids_json TEXT NOT NULL DEFAULT '[]',
      source_previews_json TEXT NOT NULL DEFAULT '[]',
      target_scope TEXT NOT NULL DEFAULT 'user',
      target_bot_id TEXT,
      target_key TEXT NOT NULL,
      target_value TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL,
      resolved_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_memory_dream_status ON memory_dream_proposals(status, created_at);

    CREATE TABLE IF NOT EXISTS pinned_apps (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT,
      kind TEXT NOT NULL DEFAULT 'html',
      code TEXT NOT NULL,
      source_thread_id TEXT,
      source_message_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_pinned_apps_updated ON pinned_apps(updated_at DESC);

    CREATE TABLE IF NOT EXISTS external_import_history (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      source TEXT NOT NULL,
      title TEXT NOT NULL,
      message_count INTEGER NOT NULL DEFAULT 0,
      imported_at INTEGER NOT NULL,
      undone_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS away_digests (
      id TEXT PRIMARY KEY,
      since_at INTEGER NOT NULL,
      generated_at INTEGER NOT NULL,
      payload_json TEXT NOT NULL
    );
  `);
  addColumn("bots", "archived_at", "INTEGER");
  addColumn("bots", "backup_models_json", "TEXT");
  addColumn("turns", "fallback_from_model", "TEXT");
  addColumn("turns", "fallback_attempt", "INTEGER NOT NULL DEFAULT 0");
  addColumn("turns", "is_routine", "INTEGER NOT NULL DEFAULT 0");
  addColumn("routines", "notify_mode", "TEXT NOT NULL DEFAULT 'on_change'");
  addColumn("routines", "consecutive_failures", "INTEGER NOT NULL DEFAULT 0");
  addColumn("routines", "last_content_hash", "TEXT");
  addColumn("routines", "missed_due_at", "INTEGER");
  addColumn("routines", "boost_mode", "INTEGER NOT NULL DEFAULT 0");
  addColumn("threads", "boost_mode", "INTEGER NOT NULL DEFAULT 0");
  addColumn("threads", "boost_guard_json", "TEXT");
  addColumn("rooms", "boost_guard_json", "TEXT");
  addColumn("goals", "boost_mode", "INTEGER NOT NULL DEFAULT 0");
  addColumn("bot_tasks", "report_back", "INTEGER NOT NULL DEFAULT 1");
  addColumn("bot_tasks", "allow_readonly_tools", "INTEGER NOT NULL DEFAULT 0");
  sql.exec(`
    CREATE TABLE IF NOT EXISTS check_backs (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      room_id TEXT,
      bot_id TEXT NOT NULL,
      fire_at INTEGER NOT NULL,
      reason TEXT NOT NULL,
      prompt TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'check_back',
      status TEXT NOT NULL DEFAULT 'pending',
      starting_at INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 60,
      created_at INTEGER NOT NULL,
      fired_at INTEGER,
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_check_backs_due ON check_backs(status, fire_at);
    CREATE INDEX IF NOT EXISTS idx_check_backs_thread ON check_backs(thread_id, status);

    CREATE TABLE IF NOT EXISTS condition_waits (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      room_id TEXT,
      bot_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      target_json TEXT NOT NULL,
      interval_ms INTEGER NOT NULL DEFAULT 60000,
      expires_at INTEGER NOT NULL,
      next_check_at INTEGER NOT NULL,
      saw_positive INTEGER NOT NULL DEFAULT 0,
      baseline_json TEXT,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'waiting',
      created_at INTEGER NOT NULL,
      triggered_at INTEGER,
      last_checked_at INTEGER,
      last_error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_condition_waits_due ON condition_waits(status, next_check_at);
    CREATE INDEX IF NOT EXISTS idx_condition_waits_thread ON condition_waits(thread_id, status);

    CREATE TABLE IF NOT EXISTS thread_todos (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      items_json TEXT NOT NULL DEFAULT '[]',
      auto_continue_count INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_thread_todos_thread ON thread_todos(thread_id);

    CREATE TABLE IF NOT EXISTS thread_compactions (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      summary TEXT NOT NULL,
      structured_json TEXT,
      first_kept_message_id TEXT,
      tokens_before INTEGER,
      tokens_after INTEGER,
      trigger TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_thread_compactions_thread ON thread_compactions(thread_id, created_at DESC);
  `);
  addColumn("threads", "last_memory_synced_at", "INTEGER");
  addColumn("threads", "estimate_scale", "REAL NOT NULL DEFAULT 1.0");
  addColumn("turns", "retry_count", "INTEGER NOT NULL DEFAULT 0");
  addColumn("turns", "retry_after", "INTEGER");
  addColumn("room_bot_sessions", "last_memory_synced_at", "INTEGER");
  addColumn("memories", "category", "TEXT NOT NULL DEFAULT 'fact'");
  addColumn("memories", "expires_at", "INTEGER");
  addColumn("memories", "use_count", "INTEGER NOT NULL DEFAULT 0");
  addColumn("memories", "last_used_at", "INTEGER");
  addColumn("memories", "evidence_quote", "TEXT");
  addColumn("memories", "archived_at", "INTEGER");
  sql.exec(`
    CREATE TABLE IF NOT EXISTS memory_dream_runs (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      scanned_memories INTEGER NOT NULL DEFAULT 0,
      scanned_messages INTEGER NOT NULL DEFAULT 0,
      learned_count INTEGER NOT NULL DEFAULT 0,
      outdated_count INTEGER NOT NULL DEFAULT 0,
      archived_count INTEGER NOT NULL DEFAULT 0,
      ideas_json TEXT,
      summary TEXT,
      error TEXT
    );
    CREATE TABLE IF NOT EXISTS thread_forks (
      fork_thread_id TEXT PRIMARY KEY,
      source_thread_id TEXT NOT NULL,
      source_message_id TEXT,
      source_goal_id TEXT,
      from_step_seq INTEGER,
      override_model TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS thread_forks_source ON thread_forks(source_thread_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS usage_ledger (
      id TEXT PRIMARY KEY,
      turn_id TEXT NOT NULL UNIQUE,
      thread_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      goal_id TEXT,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      cost_source TEXT NOT NULL DEFAULT 'estimated',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS usage_ledger_created ON usage_ledger(created_at DESC);
    CREATE INDEX IF NOT EXISTS usage_ledger_bot ON usage_ledger(bot_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS usage_ledger_thread ON usage_ledger(thread_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS usage_ledger_goal ON usage_ledger(goal_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS budget_policies (
      id TEXT PRIMARY KEY,
      scope_kind TEXT NOT NULL,
      scope_id TEXT NOT NULL DEFAULT '',
      daily_limit_usd REAL,
      monthly_limit_usd REAL,
      anomaly_multiplier REAL NOT NULL DEFAULT 3.0,
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS budget_policies_scope ON budget_policies(scope_kind, scope_id);
    CREATE TABLE IF NOT EXISTS external_triggers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      thread_id TEXT,
      source_url TEXT,
      webhook_secret TEXT,
      prompt_template TEXT NOT NULL,
      max_per_hour INTEGER NOT NULL DEFAULT 20,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_hash TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS trigger_deliveries (
      id TEXT PRIMARY KEY,
      trigger_id TEXT NOT NULL,
      dedupe_key TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS trigger_deliveries_dedupe ON trigger_deliveries(trigger_id, dedupe_key);
    CREATE INDEX IF NOT EXISTS trigger_deliveries_time ON trigger_deliveries(trigger_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS eval_cases (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      prompt TEXT NOT NULL,
      reference_output TEXT NOT NULL DEFAULT '',
      required_terms_json TEXT NOT NULL DEFAULT '[]',
      forbidden_terms_json TEXT NOT NULL DEFAULT '[]',
      source_turn_id TEXT,
      tags_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS eval_runs (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      model TEXT NOT NULL,
      config_json TEXT NOT NULL DEFAULT '{}',
      results_json TEXT NOT NULL DEFAULT '[]',
      pass_rate REAL NOT NULL DEFAULT 0,
      avg_latency_ms REAL NOT NULL DEFAULT 0,
      total_cost_usd REAL NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS daemon_nodes (
      node_id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      capabilities_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'online',
      last_heartbeat_at INTEGER NOT NULL,
      active_tasks INTEGER NOT NULL DEFAULT 0,
      max_concurrency INTEGER NOT NULL DEFAULT 2
    );
    CREATE TABLE IF NOT EXISTS daemon_task_queue (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL UNIQUE,
      required_capabilities_json TEXT NOT NULL DEFAULT '[]',
      payload_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'queued',
      assigned_node_id TEXT,
      created_at INTEGER NOT NULL,
      claimed_at INTEGER,
      completed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS daemon_task_queue_status ON daemon_task_queue(status, created_at ASC);
    CREATE TABLE IF NOT EXISTS mobile_pair_codes (
      code_hash TEXT PRIMARY KEY,
      label TEXT NOT NULL DEFAULT 'mobile',
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      consumed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS mobile_pair_codes_exp ON mobile_pair_codes(expires_at);
  `);
  repairLegacyMemoryScopes(deps);
}
