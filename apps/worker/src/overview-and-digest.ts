import type { AwayDigestReport, BotInfo, OverviewHubSnapshot, ServerEvent } from "../../../packages/protocol/src/index.ts";
import { asNumber, asString, jsonResponse, type Row } from "./do-utils.ts";

export interface OverviewDigestHost {
  sql: SqlStorage;
  one<T extends Row>(q: string, ...b: unknown[]): T | undefined;
  query<T extends Row>(q: string, ...b: unknown[]): T[];
  allBots(): BotInfo[];
  onlineDaemonRows(): Row[];
  publish(kind: ServerEvent["kind"], payload: Record<string, unknown>, persist?: boolean): void;
}

export function listAwayDigests(host: Pick<OverviewDigestHost, "query">, limit = 10): AwayDigestReport[] {
  const rows = host.query<Row>(
    "SELECT payload_json FROM away_digests ORDER BY generated_at DESC LIMIT ?",
    Math.max(1, Math.min(30, limit)),
  );
  const out: AwayDigestReport[] = [];
  for (const r of rows) {
    try {
      const parsed = JSON.parse(asString(r.payload_json)) as AwayDigestReport;
      if (parsed && typeof parsed.id === "string") out.push(parsed);
    } catch { /* ignore */ }
  }
  return out;
}

export function generateAwayDigest(
  host: Pick<OverviewDigestHost, "sql" | "one" | "query">,
  options?: { hours?: number; sinceAt?: number; deliveredChannels?: string[] },
): AwayDigestReport {
  const now = Date.now();
  const latest = host.one<Row>("SELECT generated_at FROM away_digests ORDER BY generated_at DESC LIMIT 1");
  const defaultHours = Math.max(1, Math.min(168, options?.hours ?? 12));
  const sinceAt = options?.sinceAt ?? (latest?.generated_at ? Math.max(now - 72 * 3600_000, asNumber(latest.generated_at)) : now - defaultHours * 3600_000);

  const turnRows = host.query<Row>(
    `SELECT t.id, t.thread_id, t.status, t.error, t.ended_at, th.title AS thread_title
     FROM turns t LEFT JOIN threads th ON th.id = t.thread_id
     WHERE COALESCE(t.ended_at, t.created_at) >= ?
     ORDER BY COALESCE(t.ended_at, t.created_at) DESC LIMIT 120`,
    sinceAt,
  );
  const completed = turnRows.filter((r) => asString(r.status) === "completed");
  const failed = turnRows.filter((r) => asString(r.status) === "failed");
  const routineRuns = asNumber(
    host.one<Row>("SELECT COUNT(*) AS cnt FROM routine_runs WHERE started_at >= ?", sinceAt)?.cnt,
    0,
  );
  const pendingApprovals = asNumber(
    host.one<Row>("SELECT COUNT(*) AS cnt FROM approvals WHERE status = 'pending'")?.cnt,
    0,
  );
  const pendingQuestions = asNumber(
    host.one<Row>("SELECT COUNT(*) AS cnt FROM user_questions WHERE status = 'pending'")?.cnt,
    0,
  );
  const proposedMemories = asNumber(
    host.one<Row>("SELECT COUNT(*) AS cnt FROM memories WHERE status = 'proposed'")?.cnt,
    0,
  );
  const pendingDreams = asNumber(
    host.one<Row>("SELECT COUNT(*) AS cnt FROM memory_dream_proposals WHERE status = 'pending'")?.cnt,
    0,
  );

  const highlights: AwayDigestReport["highlights"] = [];
  for (const r of failed.slice(0, 4)) {
    highlights.push({
      kind: "failed",
      title: `任务失败：${asString(r.thread_title, "未命名会话")}`,
      detail: asString(r.error, "执行异常").slice(0, 140),
      threadId: asString(r.thread_id),
    });
  }
  for (const r of completed.slice(0, 5)) {
    highlights.push({
      kind: "completed",
      title: `已完成：${asString(r.thread_title, "未命名会话")}`,
      threadId: asString(r.thread_id),
    });
  }
  if (pendingApprovals > 0) {
    highlights.push({ kind: "approval", title: `有 ${pendingApprovals} 项操作等待你审批` });
  }
  if (proposedMemories + pendingDreams > 0) {
    highlights.push({ kind: "memory", title: `有 ${proposedMemories} 条新记忆提议、${pendingDreams} 张整理建议待确认` });
  }

  const lines = [
    `【Zoo World 离开摘要】`,
    `- 已完成对话轮次：${completed.length}（定时任务触发 ${routineRuns} 次）`,
    `- 异常/失败轮次：${failed.length}`,
    `- 待你处理：${pendingApprovals} 项审批、${pendingQuestions} 个提问卡、${proposedMemories} 条待审记忆、${pendingDreams} 张记忆整理卡片`,
  ];
  if (failed.length > 0) {
    lines.push(`- 重点告警：${failed.slice(0, 2).map((f) => `${asString(f.thread_title, "会话")}（${asString(f.error, "失败").slice(0, 50)}）`).join("；")}`);
  }
  const report: AwayDigestReport = {
    id: `dig-${crypto.randomUUID()}`,
    sinceAt,
    generatedAt: now,
    completedTurns: completed.length,
    failedTurns: failed.length,
    pendingApprovals,
    pendingQuestions,
    proposedMemories,
    pendingDreams,
    routineRuns,
    summaryText: lines.join("\n"),
    highlights,
    deliveredChannels: options?.deliveredChannels ?? [],
  };
  host.sql.exec(
    "INSERT INTO away_digests(id, since_at, generated_at, payload_json) VALUES (?, ?, ?, ?)",
    report.id,
    report.sinceAt,
    report.generatedAt,
    JSON.stringify(report),
  );
  return report;
}

export function buildOverviewHubSnapshot(host: OverviewDigestHost): OverviewHubSnapshot {
  const now = Date.now();
  const since24h = now - 24 * 3600_000;
  const botsById = new Map(host.allBots().map((b) => [b.id, b.name]));

  const activeRows = host.query<Row>(
    `SELECT t.id, t.thread_id, t.bot_id, t.status, t.model, t.created_at, th.title AS thread_title
     FROM turns t LEFT JOIN threads th ON th.id = t.thread_id
     WHERE t.status IN ('running', 'queued', 'waiting_approval')
     ORDER BY t.created_at DESC LIMIT 20`,
  );
  const recentRows = host.query<Row>(
    "SELECT status, usage_json, fallback_from_model FROM turns WHERE created_at >= ?",
    since24h,
  );
  let completedTurns = 0;
  let failedTurns = 0;
  let fallbackTurns = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  for (const r of recentRows) {
    const st = asString(r.status);
    if (st === "completed") completedTurns += 1;
    if (st === "failed") failedTurns += 1;
    if (r.fallback_from_model) fallbackTurns += 1;
    if (r.usage_json) {
      try {
        const u = JSON.parse(asString(r.usage_json)) as { inputTokens?: number; outputTokens?: number };
        if (typeof u.inputTokens === "number") inputTokens += u.inputTokens;
        if (typeof u.outputTokens === "number") outputTokens += u.outputTokens;
      } catch { /* ignore */ }
    }
  }
  const routineRuns = asNumber(
    host.one<Row>("SELECT COUNT(*) AS cnt FROM routine_runs WHERE started_at >= ?", since24h)?.cnt,
    0,
  );
  const latestDigest = listAwayDigests(host, 1)[0];

  return {
    generatedAt: now,
    onlineDaemons: host.onlineDaemonRows().length,
    activeTurns: activeRows.map((r) => ({
      turnId: asString(r.id),
      threadId: asString(r.thread_id),
      threadTitle: asString(r.thread_title, "未命名会话"),
      botName: botsById.get(asString(r.bot_id)) ?? "Zoo World",
      status: asString(r.status),
      ...(r.model ? { model: asString(r.model) } : {}),
      ...(r.created_at ? { startedAt: asNumber(r.created_at) } : {}),
    })),
    stats24h: {
      completedTurns,
      failedTurns,
      fallbackTurns,
      routineRuns,
      inputTokens,
      outputTokens,
    },
    pending: {
      approvals: asNumber(host.one<Row>("SELECT COUNT(*) AS cnt FROM approvals WHERE status = 'pending'")?.cnt, 0),
      questions: asNumber(host.one<Row>("SELECT COUNT(*) AS cnt FROM user_questions WHERE status = 'pending'")?.cnt, 0),
      proposedMemories: asNumber(host.one<Row>("SELECT COUNT(*) AS cnt FROM memories WHERE status = 'proposed'")?.cnt, 0),
      memoryDreams: asNumber(host.one<Row>("SELECT COUNT(*) AS cnt FROM memory_dream_proposals WHERE status = 'pending'")?.cnt, 0),
      attentionGoals: asNumber(host.one<Row>("SELECT COUNT(*) AS cnt FROM goals WHERE status IN ('blocked', 'waiting_approval', 'failed')")?.cnt, 0),
    },
    activeRoutines: asNumber(host.one<Row>("SELECT COUNT(*) AS cnt FROM routines WHERE enabled = 1")?.cnt, 0),
    activeRooms: asNumber(host.one<Row>("SELECT COUNT(*) AS cnt FROM rooms WHERE archived_at IS NULL AND paused = 0")?.cnt, 0),
    pinnedAppsCount: asNumber(host.one<Row>("SELECT COUNT(*) AS cnt FROM pinned_apps")?.cnt, 0),
    ...(latestDigest ? { latestDigest } : {}),
  };
}

export function pauseAllBackgroundWork(host: OverviewDigestHost): Response {
  const now = Date.now();
  const roomsPaused = asNumber(host.one<Row>("SELECT COUNT(*) AS cnt FROM rooms WHERE paused = 0 AND archived_at IS NULL")?.cnt, 0);
  const routinesPaused = asNumber(host.one<Row>("SELECT COUNT(*) AS cnt FROM routines WHERE enabled = 1")?.cnt, 0);
  host.sql.exec("UPDATE rooms SET paused = 1, updated_at = ? WHERE paused = 0 AND archived_at IS NULL", now);
  host.sql.exec("UPDATE routines SET enabled = 0 WHERE enabled = 1");
  return jsonResponse({ ok: true, roomsPaused, routinesPaused });
}

export interface DailyBriefReport {
  title: string;
  generatedAt: number;
  sinceAt: number;
  isEmpty: boolean;
  summary: string;
  markdown: string;
  routineRunsCompleted: number;
  routineRunsFailed: number;
  routineHighlights: Array<{ name: string; status: string; summary?: string; error?: string }>;
  goalUpdates: Array<{ title: string; status: string }>;
  pendingCheckBacks: Array<{ id: string; reason: string; fireAt: number }>;
  pendingWaits: Array<{ id: string; kind: string; reason: string }>;
  dreamIdeas: Array<{ title: string; prompt: string; cron?: string; rationale: string }>;
}

export function generateDailyBrief(
  host: Pick<OverviewDigestHost, "sql" | "one" | "query">,
  options?: { hours?: number; sinceAt?: number; now?: number },
): DailyBriefReport {
  const now = options?.now ?? Date.now();
  const hours = Math.max(1, Math.min(168, options?.hours ?? 24));
  const sinceAt = options?.sinceAt ?? (now - hours * 3600_000);

  const runStats = host.one<Row>(
    `SELECT
       SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
       SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
     FROM routine_runs WHERE started_at >= ?`,
    sinceAt,
  );
  const routineRunsCompleted = asNumber(runStats?.completed, 0);
  const routineRunsFailed = asNumber(runStats?.failed, 0);

  const routineHighlights = host.query<Row>(
    `SELECT name, status, last_summary, error FROM routines
     WHERE COALESCE(last_run_at, 0) >= ?
     ORDER BY CASE WHEN status = 'failed' THEN 0 ELSE 1 END, last_run_at DESC LIMIT 6`,
    sinceAt,
  ).map((r) => ({
    name: asString(r.name),
    status: asString(r.status),
    ...(r.last_summary ? { summary: asString(r.last_summary).slice(0, 120) } : {}),
    ...(r.error ? { error: asString(r.error).slice(0, 120) } : {}),
  }));

  const goalUpdates = host.query<Row>(
    "SELECT title, status FROM goals WHERE updated_at >= ? ORDER BY updated_at DESC LIMIT 6",
    sinceAt,
  ).map((g) => ({ title: asString(g.title), status: asString(g.status) }));

  const pendingCheckBacks = host.query<Row>(
    "SELECT id, reason, fire_at FROM check_backs WHERE status IN ('pending', 'firing') ORDER BY fire_at ASC LIMIT 5",
  ).map((c) => ({ id: asString(c.id), reason: asString(c.reason), fireAt: asNumber(c.fire_at) }));

  const pendingWaits = host.query<Row>(
    "SELECT id, kind, prompt FROM condition_waits WHERE status = 'waiting' ORDER BY created_at DESC LIMIT 5",
  ).map((w) => ({ id: asString(w.id), kind: asString(w.kind), reason: asString(w.prompt).slice(0, 120) }));

  const dreamRow = host.one<Row>(
    "SELECT ideas_json FROM memory_dream_runs WHERE status = 'completed' ORDER BY started_at DESC LIMIT 1",
  );
  let dreamIdeas: DailyBriefReport["dreamIdeas"] = [];
  if (dreamRow && typeof dreamRow.ideas_json === "string" && dreamRow.ideas_json.trim()) {
    try {
      const parsed = JSON.parse(dreamRow.ideas_json) as unknown;
      if (Array.isArray(parsed)) {
        dreamIdeas = (parsed as DailyBriefReport["dreamIdeas"]).slice(0, 3);
      }
    } catch { dreamIdeas = []; }
  }

  const isEmpty =
    routineRunsCompleted === 0
    && routineRunsFailed === 0
    && routineHighlights.length === 0
    && goalUpdates.length === 0
    && pendingCheckBacks.length === 0
    && pendingWaits.length === 0
    && dreamIdeas.length === 0;

  const lines: string[] = [`【Zoo World 每日简报】`];
  if (routineRunsCompleted > 0 || routineRunsFailed > 0) {
    lines.push(`- 定时/监听任务：完成 ${routineRunsCompleted} 次，失败 ${routineRunsFailed} 次`);
    for (const rh of routineHighlights.slice(0, 3)) {
      lines.push(`  · ${rh.name} [${rh.status}]${rh.error ? `：${rh.error}` : rh.summary ? `：${rh.summary}` : ""}`);
    }
  }
  if (goalUpdates.length > 0) {
    lines.push(`- 长程目标进展：${goalUpdates.map((g) => `${g.title}(${g.status})`).join("、")}`);
  }
  if (pendingCheckBacks.length > 0 || pendingWaits.length > 0) {
    lines.push(`- 后台待机跟进：${pendingCheckBacks.length} 个预约回查、${pendingWaits.length} 个条件监听`);
  }
  if (dreamIdeas.length > 0) {
    lines.push(`- 记忆整理自动化建议：${dreamIdeas.map((i) => i.title).join("、")}`);
  }
  if (isEmpty) lines.push("过去 24 小时暂无定时任务变动、未完成目标或待机回查事项。");

  const summary = isEmpty
    ? "过去 24 小时暂无自动化动态"
    : `完成 ${routineRunsCompleted} 次定时任务${routineRunsFailed > 0 ? `（${routineRunsFailed} 次失败）` : ""} · ${goalUpdates.length} 个目标更新 · ${pendingCheckBacks.length + pendingWaits.length} 项待机跟踪`;

  return {
    title: "Zoo World 每日简报",
    generatedAt: now,
    sinceAt,
    isEmpty,
    summary,
    markdown: lines.join("\n"),
    routineRunsCompleted,
    routineRunsFailed,
    routineHighlights,
    goalUpdates,
    pendingCheckBacks,
    pendingWaits,
    dreamIdeas,
  };
}

export async function maybeSendScheduledDailyBrief(
  host: Pick<OverviewDigestHost, "sql" | "one" | "query" | "publish"> & {
    metaGet(key: string): unknown;
    metaSet(key: string, value: unknown): void;
  },
  options?: { now?: number; force?: boolean; deliverChannels?: (text: string) => Promise<string[]> },
): Promise<{ sent: boolean; skippedEmpty?: boolean; deliveredChannels: string[]; brief: DailyBriefReport }> {
  const now = options?.now ?? Date.now();
  const force = Boolean(options?.force);
  const lastSentAt = asNumber(host.metaGet("daily_brief_last_sent_at"), 0);

  if (!force) {
    if (lastSentAt > 0 && now - lastSentAt < 20 * 3600_000) {
      return { sent: false, deliveredChannels: [], brief: generateDailyBrief(host, { now }) };
    }
    const targetHour = Math.max(0, Math.min(23, asNumber(host.metaGet("daily_brief_hour"), 9)));
    const localHour = new Date(now).getHours();
    if (localHour < targetHour || localHour >= Math.min(24, targetHour + 2)) {
      return { sent: false, deliveredChannels: [], brief: generateDailyBrief(host, { now }) };
    }
  }

  const brief = generateDailyBrief(host, { now });
  if (!force && brief.isEmpty) {
    return { sent: false, skippedEmpty: true, deliveredChannels: [], brief };
  }

  let deliveredChannels: string[] = [];
  if (options?.deliverChannels) {
    try {
      deliveredChannels = await options.deliverChannels(brief.markdown);
    } catch { deliveredChannels = []; }
  }

  host.metaSet("daily_brief_last_sent_at", now);
  host.publish("brief.ready", { title: brief.title, summary: brief.summary, generatedAt: brief.generatedAt });
  host.publish("attention.notify", {
    title: brief.title,
    body: brief.summary.slice(0, 180),
    level: "info",
  });
  return { sent: true, deliveredChannels, brief };
}
