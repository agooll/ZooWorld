import type { ExternalImportRecord, PinnedAppInfo, ServerEvent } from "../../../packages/protocol/src/index.ts";
import { asNumber, asString, jsonResponse, type Row } from "./do-utils.ts";

export interface PinnedAppsHost {
  sql: SqlStorage;
  one<T extends Row>(q: string, ...b: unknown[]): T | undefined;
  query<T extends Row>(q: string, ...b: unknown[]): T[];
  publish(kind: ServerEvent["kind"], payload: Record<string, unknown>, persist?: boolean): void;
  deleteThread?(threadId: string): Response;
}

function appFromRow(row: Row): PinnedAppInfo {
  const rk = asString(row.kind, "html");
  const kind: PinnedAppInfo["kind"] = rk === "svg" || rk === "markdown" || rk === "mermaid" ? rk : "html";
  return {
    id: asString(row.id),
    title: asString(row.title),
    ...(row.description ? { description: asString(row.description) } : {}),
    kind,
    code: asString(row.code),
    ...(row.source_thread_id ? { sourceThreadId: asString(row.source_thread_id) } : {}),
    ...(row.source_message_id ? { sourceMessageId: asString(row.source_message_id) } : {}),
    createdAt: asNumber(row.created_at),
    updatedAt: asNumber(row.updated_at),
  };
}

export function listPinnedApps(host: Pick<PinnedAppsHost, "query">): PinnedAppInfo[] {
  return host.query<Row>("SELECT * FROM pinned_apps ORDER BY updated_at DESC LIMIT 80").map(appFromRow);
}

export function createPinnedApp(host: PinnedAppsHost, body: unknown): Response {
  const r = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const title = typeof r.title === "string" ? r.title.trim().slice(0, 80) : "";
  const code = typeof r.code === "string" ? r.code : "";
  const rk = typeof r.kind === "string" ? r.kind : "html";
  const kind: PinnedAppInfo["kind"] = rk === "svg" || rk === "markdown" || rk === "mermaid" ? rk : "html";
  if (!title || !code.trim() || code.length > 512 * 1024) {
    return jsonResponse({ error: "小应用标题或内容无效（上限 512 KB）", code: "INVALID_PINNED_APP" }, 400);
  }
  const description = typeof r.description === "string" ? r.description.trim().slice(0, 240) : null;
  const sourceThreadId = typeof r.sourceThreadId === "string" ? r.sourceThreadId.trim().slice(0, 128) : null;
  const sourceMessageId = typeof r.sourceMessageId === "string" ? r.sourceMessageId.trim().slice(0, 128) : null;
  const id = `app-${crypto.randomUUID()}`;
  const now = Date.now();
  host.sql.exec(
    `INSERT INTO pinned_apps(id, title, description, kind, code, source_thread_id, source_message_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    title,
    description,
    kind,
    code,
    sourceThreadId,
    sourceMessageId,
    now,
    now,
  );
  const app = appFromRow(host.one<Row>("SELECT * FROM pinned_apps WHERE id = ?", id)!);
  host.publish("pinned_app.upsert", { app });
  return jsonResponse({ ok: true, app }, 201);
}

export function deletePinnedApp(host: PinnedAppsHost, appId: string): Response {
  const existing = host.one<Row>("SELECT id FROM pinned_apps WHERE id = ?", appId);
  if (!existing) return jsonResponse({ error: "小应用不存在", code: "PINNED_APP_NOT_FOUND" }, 404);
  host.sql.exec("DELETE FROM pinned_apps WHERE id = ?", appId);
  host.publish("pinned_app.deleted", { appId });
  return jsonResponse({ ok: true, deleted: appId });
}

export function recordExternalImport(
  host: Pick<PinnedAppsHost, "sql">,
  entry: { threadId: string; source: string; title: string; messageCount: number },
): string {
  const id = `imp-${crypto.randomUUID()}`;
  host.sql.exec(
    `INSERT INTO external_import_history(id, thread_id, source, title, message_count, imported_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    id,
    entry.threadId,
    entry.source.slice(0, 32),
    entry.title.slice(0, 120),
    Math.max(0, Math.trunc(entry.messageCount)),
    Date.now(),
  );
  return id;
}

export function listExternalImports(host: Pick<PinnedAppsHost, "query">): ExternalImportRecord[] {
  return host.query<Row>(
    "SELECT * FROM external_import_history ORDER BY imported_at DESC LIMIT 30",
  ).map((r) => ({
    id: asString(r.id),
    threadId: asString(r.thread_id),
    source: asString(r.source),
    title: asString(r.title),
    messageCount: asNumber(r.message_count),
    importedAt: asNumber(r.imported_at),
    ...(r.undone_at ? { undoneAt: asNumber(r.undone_at) } : {}),
  }));
}

export function undoExternalImport(host: PinnedAppsHost, importId: string): Response {
  const row = host.one<Row>("SELECT * FROM external_import_history WHERE id = ?", importId);
  if (!row) return jsonResponse({ error: "导入记录不存在", code: "IMPORT_NOT_FOUND" }, 404);
  if (row.undone_at) return jsonResponse({ ok: true, alreadyUndone: true });
  const threadId = asString(row.thread_id);
  const now = Date.now();
  if (host.deleteThread) {
    host.deleteThread(threadId);
  } else {
    host.sql.exec("DELETE FROM messages WHERE thread_id = ?", threadId);
    host.sql.exec("DELETE FROM turns WHERE thread_id = ?", threadId);
    host.sql.exec("DELETE FROM threads WHERE id = ?", threadId);
    host.publish("thread.deleted", { threadId });
  }
  host.sql.exec("UPDATE external_import_history SET undone_at = ? WHERE id = ?", now, importId);
  return jsonResponse({ ok: true, undoneId: importId, threadId });
}
