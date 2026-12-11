import type {
  MemoryInfo,
  TraceMemorySelection,
  TraceMemorySelectionItem,
  TraceMemorySource,
} from "../../../packages/protocol/src/index.ts";
import { probeSha256Hex as sha256Hex } from "../../../packages/protocol/src/index.ts";

/** B1：把任意持久化 source 收敛为受控分类；原始文本可能含路径/URL，绝不能写进 trace。 */
export function traceMemorySource(raw: string): TraceMemorySource {
  const value = raw.trim().toLowerCase();
  if (value === "manual") return "manual";
  if (value === "room_proposal") return "room_proposal";
  if (value === "personal_proposal") return "personal_proposal";
  if (value === "goal") return "goal";
  if (value === "import" || value === "imported") return "import";
  return "other";
}

/**
 * B1：只输出定位元数据。绝不包含 value、key 原文、sourceRef、tags 或 confidence。
 * keyDigest 只用于核对“同一标题”，无法还原内容。
 */
export function memorySelectionTrace(memories: MemoryInfo[]): TraceMemorySelection {
  const items: TraceMemorySelectionItem[] = memories.map((memory) => ({
    memoryId: memory.id,
    scope: memory.scope,
    source: traceMemorySource(memory.source),
    updatedAt: memory.updatedAt,
    keyDigest: sha256Hex(memory.key.normalize("NFKC")).slice(0, 12),
  }));
  return { count: items.length, items };
}

/** 只接受自己写出的结构；损坏/旧数据一律当作未记录，绝不让 UI 猜测。 */
export function parseMemorySelectionJson(raw: unknown): TraceMemorySelection | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return undefined;
    const record = parsed as { count?: unknown; items?: unknown };
    if (typeof record.count !== "number" || !Array.isArray(record.items)) return undefined;
    const scopes = new Set(["user", "global", "thread", "room"]);
    const sources = new Set(["manual", "room_proposal", "personal_proposal", "goal", "import", "other"]);
    const items: TraceMemorySelectionItem[] = [];
    for (const item of record.items) {
      if (!item || typeof item !== "object") return undefined;
      const entry = item as Record<string, unknown>;
      if (typeof entry.memoryId !== "string" || !entry.memoryId) return undefined;
      if (typeof entry.scope !== "string" || !scopes.has(entry.scope)) return undefined;
      if (typeof entry.source !== "string" || !sources.has(entry.source)) return undefined;
      if (typeof entry.updatedAt !== "number" || !Number.isFinite(entry.updatedAt)) return undefined;
      if (typeof entry.keyDigest !== "string" || !/^[0-9a-f]{12}$/.test(entry.keyDigest)) return undefined;
      items.push({
        memoryId: entry.memoryId,
        scope: entry.scope as TraceMemorySelectionItem["scope"],
        source: entry.source as TraceMemorySelectionItem["source"],
        updatedAt: entry.updatedAt,
        keyDigest: entry.keyDigest,
      });
    }
    if (items.length !== record.count) return undefined;
    return { count: record.count, items };
  } catch {
    return undefined;
  }
}
