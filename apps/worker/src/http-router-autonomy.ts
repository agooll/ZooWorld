import type { ExecutionLimits } from "../../../packages/protocol/src/index.ts";
import { checkBackFromRow, conditionWaitFromRow, readThreadTodos } from "./autonomy-service.ts";
import { compactThreadContext, listThreadCompactions } from "./context-compaction.ts";
import { asNumber, asString, jsonResponse, type Row } from "./do-utils.ts";
import { listMemoryDreamRuns, runScheduledMemoryDream } from "./memory-llm.ts";
import { generateDailyBrief, maybeSendScheduledDailyBrief } from "./overview-and-digest.ts";
import {
  emptyBoostGuardState,
  parseBoostGuardState,
  resetRoomBoostGuard,
  resetThreadBoostGuard,
} from "./boost-guard.ts";
import type { HttpRouterContext } from "./http-router.ts";
import { roomById, roomError, type RoomQueryHost } from "./room-queries.ts";
import { parseRoomSettings } from "./room-settings.ts";

function roomHostView(ctx: HttpRouterContext): RoomQueryHost {
  return {
    query: <T extends Row>(q: string, ...b: unknown[]) => ctx.query(q, ...b) as T[],
    one: <T extends Row>(q: string, ...b: unknown[]) => ctx.one(q, ...b) as T | undefined,
    botById: (id: string) => ctx.botById(id),
  };
}

function raiseLimits(limits: ExecutionLimits | undefined): { nextLimits: ExecutionLimits; note: string } {
  const base = limits ?? {
    toolCalls: 80,
    modelRequests: 40,
    activeMinutes: 30,
    childConcurrency: 3,
    childTasks: 12,
    childDepth: 2,
    tokens: null,
    costUsd: null,
  };
  const nextLimits: ExecutionLimits = {
    ...base,
    toolCalls: Math.min(1000, Math.max(base.toolCalls + 40, Math.round(base.toolCalls * 1.5))),
    modelRequests: Math.min(500, Math.max(base.modelRequests + 20, Math.round(base.modelRequests * 1.5))),
    activeMinutes: Math.min(480, Math.max(base.activeMinutes + 30, Math.round(base.activeMinutes * 1.5))),
    ...(typeof base.tokens === "number" && base.tokens > 0
      ? { tokens: Math.max(base.tokens + 50_000, Math.round(base.tokens * 1.5)) }
      : {}),
    ...(typeof base.costUsd === "number" && base.costUsd > 0
      ? { costUsd: Number((Math.max(base.costUsd + 1, base.costUsd * 1.5)).toFixed(2)) }
      : {}),
  };
  return { nextLimits, note: "已上调 50% 执行与预算上限，并清除熔断暂停状态" };
}

export async function routeAutonomyRequests(
  ctx: HttpRouterContext,
  url: URL,
  request: Request,
): Promise<Response | null> {
  // PATCH /api/threads/:id/boost
  const threadBoostMatch = url.pathname.match(/^\/api\/threads\/([^/]+)\/boost$/);
  if (threadBoostMatch && request.method === "PATCH") {
    const threadId = decodeURIComponent(threadBoostMatch[1]!);
    const thread = ctx.thread(threadId);
    if (!thread) return jsonResponse({ error: "会话不存在" }, 404);
    const parsed = await ctx.parseJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const record = parsed.value && typeof parsed.value === "object" ? parsed.value as Record<string, unknown> : {};
    if (typeof record.boostMode !== "boolean") return jsonResponse({ error: "boostMode 必须为布尔值" }, 400);
    ctx.sql.exec("UPDATE threads SET boost_mode = ?, updated_at = ? WHERE id = ?", record.boostMode ? 1 : 0, Date.now(), threadId);
    resetThreadBoostGuard(ctx.sql, threadId);
    const updated = ctx.thread(threadId)!;
    ctx.publish("thread.upsert", { thread: updated });
    return jsonResponse({ thread: updated });
  }

  // POST /api/threads/:id/budget/raise
  const threadBudgetMatch = url.pathname.match(/^\/api\/threads\/([^/]+)\/budget\/raise$/);
  if (threadBudgetMatch && request.method === "POST") {
    const threadId = decodeURIComponent(threadBudgetMatch[1]!);
    const thread = ctx.thread(threadId);
    if (!thread) return jsonResponse({ error: "会话不存在" }, 404);
    const bot = thread.botId ? ctx.botById(thread.botId) : undefined;
    if (bot) {
      const { nextLimits } = raiseLimits(bot.executionLimits);
      const row = ctx.one("SELECT settings_json FROM bots WHERE id = ?", bot.id);
      let settingsObj: Record<string, unknown> = {};
      try {
        if (typeof row?.settings_json === "string" && row.settings_json.trim()) {
          settingsObj = JSON.parse(row.settings_json) as Record<string, unknown>;
        }
      } catch {
        settingsObj = {};
      }
      settingsObj.executionLimits = nextLimits;
      ctx.sql.exec("UPDATE bots SET settings_json = ? WHERE id = ?", JSON.stringify(settingsObj), bot.id);
      const updatedBot = ctx.botById(bot.id);
      if (updatedBot) ctx.publish("bot.upsert", { bot: updatedBot });
    }
    const row = ctx.one("SELECT boost_guard_json FROM threads WHERE id = ?", threadId);
    const guard = parseBoostGuardState(row?.boost_guard_json);
    delete guard.pausedReason;
    guard.consecutiveNoProgress = 0;
    guard.consecutiveSameError = 0;
    guard.lastUpdatedAt = Date.now();
    ctx.sql.exec("UPDATE threads SET boost_guard_json = ?, updated_at = ? WHERE id = ?", JSON.stringify(guard), Date.now(), threadId);
    const updatedThread = ctx.thread(threadId)!;
    ctx.publish("thread.upsert", { thread: updatedThread });
    return jsonResponse({ thread: updatedThread });
  }

  // POST /api/rooms/:id/boost
  const roomBoostMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/boost$/);
  if (roomBoostMatch && request.method === "POST") {
    const roomId = decodeURIComponent(roomBoostMatch[1]!);
    const host = roomHostView(ctx);
    const room = roomById(host, roomId);
    if (!room) return roomError(404, "ROOM_NOT_FOUND", "房间不存在");
    const parsed = await ctx.parseJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const record = parsed.value && typeof parsed.value === "object" ? parsed.value as Record<string, unknown> : {};
    if (typeof record.boostMode !== "boolean") return roomError(400, "INVALID_ROOM_SETTINGS", "boostMode 必须为布尔值");
    const currentAuto = room.settings?.autoReplies ?? 0;
    const nextSettings = parseRoomSettings(room, {
      boostMode: record.boostMode,
      ...(record.boostMode && currentAuto >= 0 && currentAuto <= 10 ? { autoReplies: -1 } : {}),
      ...(!record.boostMode && currentAuto === -1 ? { autoReplies: 8 } : {}),
    });
    if (!nextSettings) return roomError(400, "INVALID_ROOM_SETTINGS", "群聊 Boost 设置无效");
    const now = Date.now();
    ctx.sql.exec(
      "UPDATE rooms SET settings_json = ?, round_limited = 0, boost_guard_json = ?, updated_at = ?, version = version + 1 WHERE id = ?",
      JSON.stringify(nextSettings),
      JSON.stringify(emptyBoostGuardState(now)),
      now,
      roomId,
    );
    const updated = roomById(host, roomId)!;
    ctx.publish("room.upsert", { room: updated });
    return jsonResponse({ room: updated });
  }

  // POST /api/rooms/:id/budget/raise
  const roomBudgetMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/budget\/raise$/);
  if (roomBudgetMatch && request.method === "POST") {
    const roomId = decodeURIComponent(roomBudgetMatch[1]!);
    const host = roomHostView(ctx);
    const room = roomById(host, roomId);
    if (!room) return roomError(404, "ROOM_NOT_FOUND", "房间不存在");
    const { nextLimits } = raiseLimits(room.settings?.executionLimits);
    const nextSettings = parseRoomSettings(room, { executionLimits: nextLimits });
    if (!nextSettings) return roomError(400, "INVALID_ROOM_SETTINGS", "群聊预算设置无效");
    const row = ctx.one("SELECT boost_guard_json FROM rooms WHERE id = ?", roomId);
    const guard = parseBoostGuardState(row?.boost_guard_json);
    delete guard.pausedReason;
    guard.consecutiveNoProgress = 0;
    guard.consecutiveSameError = 0;
    guard.lastUpdatedAt = Date.now();
    const now = Date.now();
    ctx.sql.exec(
      "UPDATE rooms SET settings_json = ?, paused = 0, round_limited = 0, boost_guard_json = ?, updated_at = ?, version = version + 1 WHERE id = ?",
      JSON.stringify(nextSettings),
      JSON.stringify(guard),
      now,
      roomId,
    );
    resetRoomBoostGuard(ctx.sql, roomId);
    const updated = roomById(host, roomId)!;
    ctx.publish("room.upsert", { room: updated });
    return jsonResponse({ room: updated });
  }

  // GET /api/autonomy/state?threadId=...
  if (url.pathname === "/api/autonomy/state" && request.method === "GET") {
    const threadId = url.searchParams.get("threadId")?.trim();
    const checkBacks = (threadId
      ? ctx.query("SELECT * FROM check_backs WHERE thread_id = ? AND status IN ('pending','firing') ORDER BY fire_at ASC LIMIT 30", threadId)
      : ctx.query("SELECT * FROM check_backs WHERE status IN ('pending','firing') ORDER BY fire_at ASC LIMIT 50")
    ).map((r) => checkBackFromRow(r));
    const waits = (threadId
      ? ctx.query("SELECT * FROM condition_waits WHERE thread_id = ? AND status = 'waiting' ORDER BY next_check_at ASC LIMIT 30", threadId)
      : ctx.query("SELECT * FROM condition_waits WHERE status = 'waiting' ORDER BY next_check_at ASC LIMIT 50")
    ).map((r) => conditionWaitFromRow(r));
    const todos = threadId ? readThreadTodos(ctx.one, threadId) : { items: [], autoContinueCount: 0, updatedAt: 0 };
    return jsonResponse({ checkBacks, waits, todos });
  }

  // DELETE /api/check-backs/:id
  const cbDelete = url.pathname.match(/^\/api\/check-backs\/([^/]+)$/);
  if (cbDelete && request.method === "DELETE") {
    const id = decodeURIComponent(cbDelete[1]!);
    ctx.sql.exec("UPDATE check_backs SET status = 'cancelled' WHERE id = ? AND status IN ('pending','firing')", id);
    ctx.publish("checkback.deleted", { checkBackId: id });
    return jsonResponse({ ok: true, id });
  }

  // DELETE /api/waits/:id
  const waitDelete = url.pathname.match(/^\/api\/waits\/([^/]+)$/);
  if (waitDelete && request.method === "DELETE") {
    const id = decodeURIComponent(waitDelete[1]!);
    ctx.sql.exec("UPDATE condition_waits SET status = 'cancelled' WHERE id = ? AND status = 'waiting'", id);
    const row = ctx.one("SELECT * FROM condition_waits WHERE id = ?", id);
    if (row) ctx.publish("wait.upsert", { wait: conditionWaitFromRow(row) });
    return jsonResponse({ ok: true, id });
  }

  // GET /api/threads/:id/todos
  const todoMatch = url.pathname.match(/^\/api\/threads\/([^/]+)\/todos$/);
  if (todoMatch && request.method === "GET") {
    const threadId = decodeURIComponent(todoMatch[1]!);
    return jsonResponse(readThreadTodos(ctx.one, threadId));
  }

  // POST /api/threads/:id/compact
  const compactMatch = url.pathname.match(/^\/api\/threads\/([^/]+)\/compact$/);
  if (compactMatch && request.method === "POST" && ctx.autonomyWaits) {
    const threadId = decodeURIComponent(compactMatch[1]!);
    const result = await compactThreadContext({
      sql: ctx.sql,
      query: <T extends Row>(q: string, ...b: unknown[]) => ctx.query(q, ...b) as T[],
      one: <T extends Row>(q: string, ...b: unknown[]) => ctx.one(q, ...b) as T | undefined,
      runTx: (fn) => fn(),
      publish: ctx.publish,
      thread: ctx.thread,
      botById: ctx.botById,
      room: (id) => roomById(roomHostView(ctx), id),
      daemonStatus: ctx.daemonStatus,
      sendToDaemon: ctx.sendToDaemon,
      autonomyWaits: ctx.autonomyWaits,
      scheduleAlarm: ctx.scheduleAlarm,
    }, threadId, "manual");
    return result.ok ? jsonResponse(result) : jsonResponse({ error: result.error }, 400);
  }

  // GET /api/threads/:id/compactions
  const compactionsListMatch = url.pathname.match(/^\/api\/threads\/([^/]+)\/compactions$/);
  if (compactionsListMatch && request.method === "GET") {
    const threadId = decodeURIComponent(compactionsListMatch[1]!);
    return jsonResponse({ compactions: listThreadCompactions(ctx.query, threadId) });
  }

  // GET /api/memories/dreams/runs
  if (url.pathname === "/api/memories/dreams/runs" && request.method === "GET") {
    return jsonResponse({ runs: listMemoryDreamRuns(ctx.query, 15) });
  }

  // POST /api/memories/dreams/run-scheduled
  if (url.pathname === "/api/memories/dreams/run-scheduled" && request.method === "POST" && ctx.autonomyWaits) {
    const run = await runScheduledMemoryDream({
      sql: ctx.sql,
      query: <T extends Row>(q: string, ...b: unknown[]) => ctx.query(q, ...b) as T[],
      one: <T extends Row>(q: string, ...b: unknown[]) => ctx.one(q, ...b) as T | undefined,
      runTx: (fn) => fn(),
      metaGet: ctx.metaGet,
      metaSet: ctx.metaSet,
      publish: ctx.publish,
      thread: ctx.thread,
      daemonStatus: ctx.daemonStatus,
      sendToDaemon: (m) => ctx.sendToDaemon(m),
      autonomyWaits: ctx.autonomyWaits,
      scheduleAlarm: ctx.scheduleAlarm,
    }, { force: true });
    return jsonResponse({ run });
  }

  // POST /api/threads/:id/prioritize (用户优先插队，暂停阻塞的后台/定时任务)
  const prioritizeMatch = url.pathname.match(/^\/api\/threads\/([^/]+)\/prioritize$/);
  if (prioritizeMatch && request.method === "POST") {
    const threadId = decodeURIComponent(prioritizeMatch[1]!);
    if (!ctx.thread(threadId)) return jsonResponse({ error: "会话不存在" }, 404);
    const res = ctx.prioritizeThread ? ctx.prioritizeThread(threadId) : { ok: false, error: "不支持优先插队" };
    return res.ok ? jsonResponse(res) : jsonResponse({ error: res.error ?? "优先插队失败" }, 400);
  }

  // GET /api/brief/daily
  if (url.pathname === "/api/brief/daily" && request.method === "GET") {
    const hours = Number(url.searchParams.get("hours") ?? 24) || 24;
    const brief = generateDailyBrief({
      sql: ctx.sql,
      one: <T extends Row>(q: string, ...b: unknown[]) => ctx.one(q, ...b) as T | undefined,
      query: <T extends Row>(q: string, ...b: unknown[]) => ctx.query(q, ...b) as T[],
    }, { hours });
    return jsonResponse({ brief });
  }

  // POST /api/brief/daily/send
  if (url.pathname === "/api/brief/daily/send" && request.method === "POST") {
    const sent = await maybeSendScheduledDailyBrief({
      sql: ctx.sql,
      one: <T extends Row>(q: string, ...b: unknown[]) => ctx.one(q, ...b) as T | undefined,
      query: <T extends Row>(q: string, ...b: unknown[]) => ctx.query(q, ...b) as T[],
      publish: ctx.publish,
      metaGet: ctx.metaGet,
      metaSet: ctx.metaSet,
    }, {
      force: true,
      ...(ctx.broadcastBrief ? { deliverChannels: ctx.broadcastBrief } : {}),
    });
    return jsonResponse(sent);
  }

  return null;
}
