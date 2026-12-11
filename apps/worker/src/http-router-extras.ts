import type { HttpRouterContext } from "./http-router.ts";
import { jsonResponse, type Row } from "./do-utils.ts";
import {
  getUserProfile,
  listMemoryDreams,
  resolveMemoryDream,
  runMemoryDreamConsolidation,
  saveUserProfile,
} from "./memory-dream.ts";
import {
  buildOverviewHubSnapshot,
  generateAwayDigest,
  listAwayDigests,
  pauseAllBackgroundWork,
} from "./overview-and-digest.ts";
import {
  createPinnedApp,
  deletePinnedApp,
  listExternalImports,
  listPinnedApps,
  undoExternalImport,
} from "./pinned-apps.ts";
import { answerUserQuestion, listThreadQuestions } from "./user-questions.ts";

/** 第二/三梯队扩展能力 REST 路由（提问卡、用户画像、记忆整理、总览与离开摘要、微应用、导入撤销、Bot 软归档）。 */
export async function routeAgentExtras(
  ctx: HttpRouterContext,
  url: URL,
  request: Request,
): Promise<Response | null> {
  const dbHost = {
    sql: ctx.sql,
    one: <T extends Row>(q: string, ...b: unknown[]) => ctx.one(q, ...b) as T | undefined,
    query: <T extends Row>(q: string, ...b: unknown[]) => ctx.query(q, ...b) as T[],
    metaGet: (k: string) => ctx.metaGet(k),
    metaSet: (k: string, v: unknown) => ctx.metaSet(k, v),
    publish: ctx.publish,
    allBots: () => ctx.allBots(),
    onlineDaemonRows: () => ctx.onlineDaemonRows(),
  };
  // 1) 结构化提问卡（AskCard / ask_user）
  if (url.pathname === "/api/questions" && request.method === "GET") {
    const threadId = url.searchParams.get("thread") ?? "";
    if (!threadId) return jsonResponse({ questions: [] });
    return jsonResponse({ questions: listThreadQuestions(dbHost, threadId) });
  }
  const qAnswerMatch = url.pathname.match(/^\/api\/questions\/([^/]+)\/answer$/);
  if (qAnswerMatch && request.method === "POST") {
    const parsed = await ctx.parseJsonBody(request);
    if (!parsed.ok) return parsed.response;
    return answerUserQuestion(
      { ...dbHost, questionWaits: ctx.questionWaits ?? new Map() },
      decodeURIComponent(qAnswerMatch[1]!),
      parsed.value,
    );
  }

  // 2) 「关于我」统一用户画像
  if (url.pathname === "/api/profile" && request.method === "GET") {
    return jsonResponse({ profile: getUserProfile(dbHost) ?? null });
  }
  if (url.pathname === "/api/profile" && (request.method === "PUT" || request.method === "PATCH")) {
    const parsed = await ctx.parseJsonBody(request);
    return parsed.ok ? saveUserProfile(dbHost, parsed.value) : parsed.response;
  }

  // 3) 空闲期记忆整理（Memory Dream Cards）
  if (url.pathname === "/api/memories/dreams" && request.method === "GET") {
    const scope = url.searchParams.get("status") === "all" ? "all" : "pending";
    return jsonResponse({ dreams: listMemoryDreams(dbHost, scope) });
  }
  if (url.pathname === "/api/memories/dreams/run" && request.method === "POST") {
    const res = runMemoryDreamConsolidation(dbHost);
    return jsonResponse({ ok: true, ...res, dreams: listMemoryDreams(dbHost, "pending") });
  }
  const dreamMatch = url.pathname.match(/^\/api\/memories\/dreams\/([^/]+)\/resolve$/);
  if (dreamMatch && request.method === "POST") {
    const parsed = await ctx.parseJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const rec = parsed.value && typeof parsed.value === "object" ? parsed.value as Record<string, unknown> : {};
    const decision = rec.decision === "accept" ? "accept" : rec.decision === "reject" ? "reject" : undefined;
    if (!decision) return jsonResponse({ error: "decision 必须为 accept 或 reject" }, 400);
    return resolveMemoryDream(
      dbHost,
      decodeURIComponent(dreamMatch[1]!),
      decision,
      typeof rec.editedValue === "string" ? rec.editedValue : undefined,
    );
  }

  // 4) Always-On 统一控制中心 & 主动式离开摘要（Away Digest）
  if (url.pathname === "/api/overview" && request.method === "GET") {
    return jsonResponse({ overview: buildOverviewHubSnapshot(dbHost) });
  }
  if (url.pathname === "/api/overview/pause-all" && request.method === "POST") {
    return pauseAllBackgroundWork(dbHost);
  }
  if (url.pathname === "/api/digest" && request.method === "GET") {
    return jsonResponse({ digests: listAwayDigests(dbHost, 12) });
  }
  if (url.pathname === "/api/digest/generate" && request.method === "POST") {
    const raw = await request.text();
    let rec: Record<string, unknown> = {};
    if (raw.trim()) {
      try { rec = JSON.parse(raw) as Record<string, unknown>; } catch { /* ignore */ }
    }
    const hours = typeof rec.hours === "number" && Number.isFinite(rec.hours) ? rec.hours : undefined;
    const digest = generateAwayDigest(dbHost, hours ? { hours } : undefined);
    return jsonResponse({ ok: true, digest }, 201);
  }

  // 5) 我的小应用（Pin as App）
  if (url.pathname === "/api/pinned-apps" && request.method === "GET") {
    return jsonResponse({ apps: listPinnedApps(dbHost) });
  }
  if (url.pathname === "/api/pinned-apps" && request.method === "POST") {
    const parsed = await ctx.parseJsonBody(request);
    return parsed.ok ? createPinnedApp(dbHost, parsed.value) : parsed.response;
  }
  const appMatch = url.pathname.match(/^\/api\/pinned-apps\/([^/]+)$/);
  if (appMatch && request.method === "DELETE") {
    return deletePinnedApp(dbHost, decodeURIComponent(appMatch[1]!));
  }

  // 6) 外部历史会话导入记录与一键撤销
  if (url.pathname === "/api/ecosystem/imports" && request.method === "GET") {
    return jsonResponse({ imports: listExternalImports(dbHost) });
  }
  const undoImportMatch = url.pathname.match(/^\/api\/ecosystem\/imports\/([^/]+)\/undo$/);
  if (undoImportMatch && request.method === "POST") {
    return undoExternalImport(dbHost, decodeURIComponent(undoImportMatch[1]!));
  }

  // 7) Bot 软归档 / 恢复
  const botArchiveMatch = url.pathname.match(/^\/api\/bots\/([^/]+)\/(archive|restore)$/);
  if (botArchiveMatch && request.method === "POST" && ctx.archiveBot) {
    return ctx.archiveBot(decodeURIComponent(botArchiveMatch[1]!), botArchiveMatch[2] === "archive");
  }

  return null;
}
