import type { MemoryInfo } from "../../../packages/protocol/src/index.ts";
import { asNumber, asString, type Row } from "./do-utils.ts";
import { memoryStatusFromRaw } from "./memory-status.ts";

/**
 * 记忆行的唯一映射入口：严格区分 superseded，避免被替代的旧记忆回落成 accepted 后重新注入。
 */
export function memoryFromRow(row: Row): MemoryInfo {
  let tags: string[] = [];
  try {
    const parsed = JSON.parse(asString(row.tags, "[]")) as unknown;
    if (Array.isArray(parsed)) tags = parsed.filter((item): item is string => typeof item === "string");
  } catch { tags = []; }
  const rawScope = asString(row.scope, "global");
  const scope: MemoryInfo["scope"] = rawScope === "user"
    ? "user"
    : rawScope === "room"
      ? "room"
      : rawScope === "thread"
        ? "thread"
        : "global";
  const rawStatus = asString(row.status, "accepted");
  const status: MemoryInfo["status"] = memoryStatusFromRaw(rawStatus);
  return {
    id: asString(row.id),
    botId: asString(row.bot_id),
    scope,
    threadId: row.thread_id ? asString(row.thread_id) : undefined,
    roomId: row.room_id ? asString(row.room_id) : undefined,
    status,
    ...(row.superseded_by ? { supersededBy: asString(row.superseded_by) } : {}),
    ...(row.supersedes_id ? { supersedesId: asString(row.supersedes_id) } : {}),
    proposedByBotId: row.proposed_by_bot_id ? asString(row.proposed_by_bot_id) : undefined,
    confirmedBy: row.confirmed_by ? asString(row.confirmed_by) : undefined,
    confirmedAt: row.confirmed_at ? asNumber(row.confirmed_at) : undefined,
    key: asString(row.key),
    value: asString(row.value),
    source: asString(row.source, "manual"),
    sourceRef: row.source_ref ? asString(row.source_ref) : undefined,
    confidence: asNumber(row.confidence, 1),
    tags,
    ...(row.category ? { category: asString(row.category) as MemoryInfo["category"] } : {}),
    ...(row.expires_at ? { expiresAt: asNumber(row.expires_at) } : {}),
    ...(typeof row.use_count === "number" && row.use_count > 0 ? { useCount: row.use_count } : {}),
    ...(row.last_used_at ? { lastUsedAt: asNumber(row.last_used_at) } : {}),
    ...(row.evidence_quote ? { evidenceQuote: asString(row.evidence_quote) } : {}),
    ...(row.archived_at ? { archivedAt: asNumber(row.archived_at) } : {}),
    createdAt: asNumber(row.created_at),
    updatedAt: asNumber(row.updated_at),
  };
}
