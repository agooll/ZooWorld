import type { ThreadSearchHit } from "../../../packages/protocol/src/index.ts";

export type SqlRow = Record<string, unknown>;

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * Full-text search across thread titles and message bodies, excluding internal lane threads.
 */
export function searchThreadsInSql(
  queryFn: <T extends SqlRow>(text: string, ...values: unknown[]) => T[],
  rawQuery: string,
  includeArchived: boolean,
): ThreadSearchHit[] {
  const query = rawQuery.trim().slice(0, 200);
  if (!query) return [];
  const escaped = query.toLowerCase().replace(/[\\%_]/g, (ch) => `\\${ch}`);
  const like = `%${escaped}%`;
  const archiveClause = includeArchived ? "" : " AND archived_at IS NULL";
  const archiveJoinClause = includeArchived ? "" : " AND th.archived_at IS NULL";

  const byThread = new Map<string, ThreadSearchHit>();
  const titleRows = queryFn<SqlRow>(
    `SELECT id, bot_id, title, kind, archived_at, updated_at
     FROM threads
     WHERE COALESCE(kind, 'direct') <> 'lane'${archiveClause}
       AND LOWER(title) LIKE ? ESCAPE '\\'
     ORDER BY updated_at DESC
     LIMIT 40`,
    like,
  );
  for (const row of titleRows) {
    const threadId = asString(row.id);
    const kindRaw = asString(row.kind, "direct");
    const title = asString(row.title);
    byThread.set(threadId, {
      threadId,
      threadTitle: title,
      botId: asString(row.bot_id),
      kind: kindRaw === "room" || kindRaw === "lane" ? kindRaw : "direct",
      ...(row.archived_at ? { archivedAt: asNumber(row.archived_at) } : {}),
      matchedIn: "title",
      snippet: title,
      updatedAt: asNumber(row.updated_at),
    });
  }

  const messageRows = queryFn<SqlRow>(
    `SELECT th.id AS thread_id, th.bot_id, th.title AS thread_title, th.kind, th.archived_at, th.updated_at,
            m.text AS message_text, m.created_at AS message_created_at
     FROM messages m
     INNER JOIN threads th ON th.id = m.thread_id
     WHERE COALESCE(th.kind, 'direct') <> 'lane'${archiveJoinClause}
       AND LOWER(m.text) LIKE ? ESCAPE '\\'
     ORDER BY m.created_at DESC
     LIMIT 80`,
    like,
  );
  const needle = query.toLowerCase();
  for (const row of messageRows) {
    const threadId = asString(row.thread_id);
    const existing = byThread.get(threadId);
    if (existing && existing.matchedIn === "message") continue;
    const text = asString(row.message_text).replace(/\s+/g, " ").trim();
    const idx = text.toLowerCase().indexOf(needle);
    const start = Math.max(0, (idx >= 0 ? idx : 0) - 36);
    const end = Math.min(text.length, start + 120);
    const snippet = `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
    const kindRaw = asString(row.kind, "direct");
    byThread.set(threadId, {
      threadId,
      threadTitle: asString(row.thread_title),
      botId: asString(row.bot_id),
      kind: kindRaw === "room" || kindRaw === "lane" ? kindRaw : "direct",
      ...(row.archived_at ? { archivedAt: asNumber(row.archived_at) } : {}),
      matchedIn: "message",
      snippet,
      updatedAt: asNumber(row.updated_at),
    });
  }

  return [...byThread.values()]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 30);
}
