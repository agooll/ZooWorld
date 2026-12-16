import { memoryOrigin, SAFE_SHARED_MEMORY_ALIAS_SQL } from "./memory-scope.ts";
import type { BotInfo, MemoryInfo, ThreadInfo, TraceMemorySelection } from "../../../packages/protocol/src/index.ts";
import { probeSha256Hex as sha256Hex } from "../../../packages/protocol/src/index.ts";
import { memorySelectionTrace } from "./context-visibility.ts";
import { asNumber, asString, type Row } from "./do-utils.ts";
import { memoryFromRow } from "./memory-mapping.ts";
import {
  computeHybridSemanticBoost,
  cosineSimilarity,
  deleteMemoryEmbeddings,
  deleteRoomMemoryEmbeddings,
  invalidateStaleMemoryEmbeddings,
  loadEmbeddingsForMemoryIds,
  memoryContentHash,
  normalizeVector,
  requestEmbeddings,
  upsertMemoryEmbedding,
  type MemoryEmbeddingConfig,
  type MemoryEmbeddingVector,
} from "./memory-semantic.ts";

export const TEMPLATE_STOPWORDS = new Set([
  "目标", "完成", "步骤", "输出", "结果", "执行", "当前", "检查", "验收", "需要",
  "任务", "状态", "进行", "继续", "失败", "成功", "重试", "规划", "阻塞", "摘要",
  "证据", "说明", "要求", "必须", "不能", "不要", "以下", "根据", "然后", "以及",
  "并且", "或者", "一个", "这个", "那个", "我们", "你们", "他们", "已经", "正在",
  "可以", "应该", "这次", "上次", "本次", "所有", "每个", "问题", "内容", "情况",
  "方式", "处理", "生成", "提供", "使用", "支持", "确认", "记录", "更新",
  "开始", "结束", "准备", "实现", "测试通过", "已完", "成了", "结果。",
]);

// 受控的小规模同义扩展，只是词法匹配的补充，不宣称向量语义检索。
export const SYNONYM_GROUPS: string[][] = [
  ["城市", "地点", "位置"],
  ["构建", "编译", "build"],
  ["测试", "test", "tests"],
  ["简历", "cv", "resume"],
  ["求职", "找工作", "job"],
  ["目录", "文件夹", "folder", "directory"],
  ["仓库", "repo", "repository"],
  ["部署", "deploy", "release"],
  ["配置", "config", "configuration"],
  ["文档", "document", "doc", "docs"],
  ["投递", "申请", "apply"],
  ["记忆", "memory"],
  ["文件", "file"],
  ["网页", "页面", "page", "web"],
];

export type MemorySearchEntryPoint = "chat" | "goal_step" | "memory_search";

export type MemoryRankingReason =
  | "exact_key"
  | "exact_key_token"
  | "key_in_query"
  | "phrase_match"
  | "token_match"
  | "tag_match"
  | "synonym_match"
  | "semantic_match"
  | "thread_scope"
  | "user_profile";

export interface MemorySearchResult {
  selected: MemoryInfo[];
  candidateCount: number;
  exactHits: number;
  termHits: number;
  fallbackHits: number;
  semanticHits?: number;
  retrievalMode?: "hybrid" | "lexical";
  reasonsById: Record<string, MemoryRankingReason[]>;
  scoresById: Record<string, number>;
  selection: TraceMemorySelection;
  recallTrace?: Record<string, unknown>;
}

export function normalizeMemoryKey(key: string): string {
  return key.normalize("NFKC").trim().toLowerCase();
}

export function hasBoundedToken(haystack: string, token: string): boolean {
  if (/^[a-z0-9_-]+$/.test(token)) {
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![a-z0-9_-])${escaped}(?![a-z0-9_-])`, "i").test(haystack);
  }
  return haystack.includes(token);
}

export function chineseTokens(normalized: string): string[] {
  let cleaned = normalized;
  for (const phrase of TEMPLATE_STOPWORDS) {
    if (phrase.length >= 2) cleaned = cleaned.split(phrase).join("|");
  }
  const tokens: string[] = [];
  for (const run of cleaned.split(/[^\p{Script=Han}]+/u)) {
    if (run.length < 2) continue;
    for (let index = 0; index + 1 < run.length; index += 1) {
      const token = run.slice(index, index + 2);
      if (!TEMPLATE_STOPWORDS.has(token)) tokens.push(token);
    }
  }
  return tokens;
}

function tokenizeBase(text: string): { base: string[]; synonyms: string[] } {
  const normalized = text.normalize("NFKC").toLowerCase();
  const identifiers = normalized.match(/[a-z0-9]+(?:[_-][a-z0-9]+)+/g) ?? [];
  const withoutIdentifiers = normalized.replace(/[a-z0-9]+(?:[_-][a-z0-9]+)+/g, " ");
  const latin = withoutIdentifiers
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length >= 2 && !/^[\p{Script=Han}]+$/u.test(token));
  const chinese = chineseTokens(normalized);
  const base = [...new Set([...identifiers, ...latin, ...chinese])]
    .filter((token) => token.length >= 2 && !TEMPLATE_STOPWORDS.has(token));
  const synonyms = new Set<string>();
  for (const token of base) {
    const group = SYNONYM_GROUPS.find((items) => items.includes(token));
    if (!group) continue;
    for (const item of group) {
      if (item !== token && !TEMPLATE_STOPWORDS.has(item)) synonyms.add(item);
    }
  }
  return { base, synonyms: [...synonyms] };
}

export function queryTokens(query: string): string[] {
  const { base, synonyms } = tokenizeBase(query);
  return [...new Set([...base, ...synonyms])].slice(0, 60);
}

/** 提取适合与规范化 key 做精确匹配的短语、反引号/引号内容与标识符。 */
export function extractCandidateKeys(query: string): string[] {
  const norm = normalizeMemoryKey(query);
  if (!norm) return [];
  const keys = new Set<string>([norm]);
  for (const m of norm.matchAll(/(?:`([^`]{2,100})`|["']([^"']{2,100})["']|「([^」]{2,100})」)/g)) {
    const inner = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (inner) keys.add(inner);
  }
  for (const ident of norm.match(/[a-z0-9]+(?:[_-][a-z0-9]+)+/g) ?? []) {
    if (ident.length >= 2) keys.add(ident);
  }
  for (const seg of norm.split(/[\s,，。：:；;!?！？()（）/\\]+/)) {
    const clean = seg.trim();
    if (clean.length >= 2 && clean.length <= 100) keys.add(clean);
  }
  return [...keys].slice(0, 24);
}

export function extractIndexTerms(key: string, value: string, tags: string[]): string[] {
  const combined = `${key}\n${value}\n${tags.join(" ")}`;
  const { base, synonyms } = tokenizeBase(combined);
  const out = new Set<string>([...base, ...synonyms]);
  const keyNorm = normalizeMemoryKey(key);
  if (keyNorm.length >= 2 && keyNorm.length <= 100) out.add(keyNorm);
  for (const tag of tags) {
    const t = normalizeMemoryKey(tag);
    if (t.length >= 2 && t.length <= 100) out.add(t);
  }
  return [...out].slice(0, 200);
}

function parseTagsValue(tags: string | string[]): string[] {
  if (Array.isArray(tags)) return tags.filter((item): item is string => typeof item === "string");
  try {
    const parsed = JSON.parse(tags || "[]");
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export function syncMemorySearchIndex(
  sql: SqlStorage,
  entry: { id: string; key: string; value: string; tags: string | string[]; status: string },
  indexedAt = Date.now(),
): void {
  const keyNorm = normalizeMemoryKey(entry.key);
  sql.exec("UPDATE memories SET key_norm = ?, indexed_at = ? WHERE id = ?", keyNorm, indexedAt, entry.id);
  sql.exec("DELETE FROM memory_terms WHERE memory_id = ?", entry.id);
  if (entry.status !== "accepted") {
    deleteMemoryEmbeddings(sql, entry.id);
    return;
  }
  const tags = parseTagsValue(entry.tags);
  invalidateStaleMemoryEmbeddings(sql, entry.id, memoryContentHash(entry.key, entry.value, tags));
  const terms = extractIndexTerms(entry.key, entry.value, tags);
  for (const term of terms) {
    sql.exec("INSERT OR IGNORE INTO memory_terms(term, memory_id) VALUES (?, ?)", term, entry.id);
  }
}

export function deleteMemorySearchIndex(sql: SqlStorage, memoryId: string): void {
  sql.exec("DELETE FROM memory_terms WHERE memory_id = ?", memoryId);
  deleteMemoryEmbeddings(sql, memoryId);
}

export function deleteRoomMemoryTerms(sql: SqlStorage, roomId: string): void {
  sql.exec("DELETE FROM memory_terms WHERE memory_id IN (SELECT id FROM memories WHERE room_id = ?)", roomId);
  deleteRoomMemoryEmbeddings(sql, roomId);
}

export function backfillMemoryIndexStep(
  host: {
    sql: SqlStorage;
    query(sql: string, ...args: unknown[]): Row[];
    one(sql: string, ...args: unknown[]): Row | undefined;
    runTx<T>(fn: () => T): T;
    metaGet?: (key: string) => unknown;
    metaSet?: (key: string, value: unknown) => void;
  },
  batchSize = 50,
): { processed: number; remaining: number } {
  const limit = Math.max(1, Math.min(200, Math.trunc(batchSize)));
  const rows = host.query(
    "SELECT id, key, value, tags, status, updated_at FROM memories WHERE indexed_at IS NULL ORDER BY updated_at DESC, id ASC LIMIT ?",
    limit,
  );
  if (rows.length === 0) return { processed: 0, remaining: 0 };
  const now = Date.now();
  host.runTx(() => {
    for (const row of rows) {
      syncMemorySearchIndex(
        host.sql,
        {
          id: asString(row.id),
          key: asString(row.key),
          value: asString(row.value),
          tags: asString(row.tags, "[]"),
          status: asString(row.status, "accepted"),
        },
        now,
      );
    }
    const last = rows[rows.length - 1]!;
    if (host.metaSet) {
      const prev = host.metaGet?.("memoryIndexBackfill");
      const prevTotal = prev && typeof prev === "object" && typeof (prev as { processedTotal?: unknown }).processedTotal === "number"
        ? (prev as { processedTotal: number }).processedTotal
        : 0;
      host.metaSet("memoryIndexBackfill", {
        processedTotal: prevTotal + rows.length,
        lastUpdatedAt: asNumber(last.updated_at, 0),
        lastId: asString(last.id),
        updatedAt: now,
      });
    }
  });
  const remaining = asNumber(host.one("SELECT COUNT(*) AS count FROM memories WHERE indexed_at IS NULL")?.count, 0);
  return { processed: rows.length, remaining };
}

interface ScoreContext {
  normQuery: string;
  exactKeySet: Set<string>;
  allTokens: string[];
  synonymSet: Set<string>;
  now: number;
}

function scoreKeyMatch(keyNorm: string, normQuery: string, exactKeySet: Set<string>, reasons: MemoryRankingReason[]): number {
  if (!keyNorm) return 0;
  if (keyNorm === normQuery) {
    reasons.push("exact_key");
    return 200;
  }
  if (exactKeySet.has(keyNorm)) {
    reasons.push("exact_key_token");
    return 150;
  }
  if (keyNorm.length >= 2 && normQuery.includes(keyNorm)) {
    reasons.push("key_in_query");
    return 12;
  }
  return 0;
}

function scoreLexicalMatch(
  memory: MemoryInfo,
  haystack: string,
  ctx: ScoreContext,
  reasons: MemoryRankingReason[],
): number {
  let score = 0;
  let baseHit = false;
  let synHit = false;
  for (const token of ctx.allTokens) {
    if (!hasBoundedToken(haystack, token)) continue;
    if (ctx.synonymSet.has(token)) {
      score += 1.5;
      synHit = true;
    } else {
      score += 2;
      baseHit = true;
    }
  }
  if (baseHit) reasons.push("token_match");
  if (synHit) reasons.push("synonym_match");

  if (ctx.normQuery.length >= 2 && haystack.includes(ctx.normQuery)) {
    score += 4;
    reasons.push("phrase_match");
  }
  const tagHit = memory.tags.some((tag) => {
    const normalizedTag = normalizeMemoryKey(tag);
    return normalizedTag.length >= 2 && ctx.allTokens.includes(normalizedTag);
  });
  if (tagHit) {
    score += 3;
    reasons.push("tag_match");
  }
  return score;
}

function scoreSingleMemory(
  memory: MemoryInfo,
  ctx: ScoreContext,
  includeUserBaseline = true,
): { memory: MemoryInfo; score: number; reasons: MemoryRankingReason[] } | undefined {
  const reasons: MemoryRankingReason[] = [];
  const keyNorm = normalizeMemoryKey(memory.key);
  const haystack = `${memory.key}\n${memory.value}\n${memory.tags.join(" ")}`.normalize("NFKC").toLowerCase();
  const keyScore = scoreKeyMatch(keyNorm, ctx.normQuery, ctx.exactKeySet, reasons);
  const lexicalScore = scoreLexicalMatch(memory, haystack, ctx, reasons);
  const ageDays = Math.max(0, (ctx.now - memory.updatedAt) / 86400000);
  if (keyScore === 0 && lexicalScore <= 0) {
    if (includeUserBaseline && memory.scope === "user" && memory.status === "accepted") {
      reasons.push("user_profile");
      const recency = Math.exp(-ageDays / 30);
      const useBoost = Math.min(0.25, Math.log1p(memory.useCount ?? 0) * 0.08);
      const baseline = 0.9 + memory.confidence * 0.4 + recency * 0.25 + useBoost;
      return { memory, score: baseline, reasons };
    }
    return undefined;
  }

  const recency = Math.exp(-ageDays / 30);
  const useBoost = Math.min(0.25, Math.log1p(memory.useCount ?? 0) * 0.08);
  const metaScore = memory.confidence * 0.5 + recency + useBoost + (memory.scope === "thread" ? 0.5 : 0);
  if (memory.scope === "thread") reasons.push("thread_scope");
  if (memory.scope === "user") reasons.push("user_profile");
  return { memory, score: keyScore + lexicalScore + metaScore, reasons };
}

export function scoreAndSelectMemories(
  memories: MemoryInfo[],
  query: string,
  limit = 8,
  options: {
    includeUserBaseline?: boolean;
    semanticCosinesById?: Record<string, number>;
    minSemanticCosine?: number;
  } = {},
): {
  selected: MemoryInfo[];
  reasonsById: Record<string, MemoryRankingReason[]>;
  scoresById: Record<string, number>;
} {
  if (limit <= 0 || !query.trim()) {
    return { selected: [], reasonsById: {}, scoresById: {} };
  }
  const { base: baseTokens, synonyms: synonymTokens } = tokenizeBase(query);
  const ctx: ScoreContext = {
    normQuery: normalizeMemoryKey(query),
    exactKeySet: new Set(extractCandidateKeys(query)),
    allTokens: [...new Set([...baseTokens, ...synonymTokens])].slice(0, 60),
    synonymSet: new Set(synonymTokens),
    now: Date.now(),
  };

  const includeUserBaseline = options.includeUserBaseline !== false;
  const semanticCosines = options.semanticCosinesById ?? {};
  const minSemanticCosine = options.minSemanticCosine ?? 0.35;

  // 先做词法打分与语义排名，便于 RRF 融合。
  const lexicalById = new Map<string, { memory: MemoryInfo; score: number; reasons: MemoryRankingReason[] }>();
  for (const memory of memories) {
    const item = scoreSingleMemory(memory, ctx, includeUserBaseline);
    if (item) lexicalById.set(memory.id, item);
  }
  const lexicalRankById = new Map<string, number>();
  [...lexicalById.values()]
    .sort((a, b) => b.score - a.score || b.memory.updatedAt - a.memory.updatedAt)
    .forEach((item, idx) => lexicalRankById.set(item.memory.id, idx));

  const semanticRankById = new Map<string, number>();
  memories
    .map((m) => ({ id: m.id, cosine: semanticCosines[m.id] ?? 0 }))
    .filter((entry) => entry.cosine >= minSemanticCosine)
    .sort((a, b) => b.cosine - a.cosine)
    .forEach((entry, idx) => semanticRankById.set(entry.id, idx));

  const scored: Array<{ memory: MemoryInfo; score: number; reasons: MemoryRankingReason[] }> = [];
  for (const memory of memories) {
    const lexicalItem = lexicalById.get(memory.id);
    const cosine = semanticCosines[memory.id] ?? 0;
    const semanticBoost = computeHybridSemanticBoost(
      lexicalRankById.get(memory.id),
      semanticRankById.get(memory.id),
      cosine,
      { minCosine: minSemanticCosine },
    );
    if (lexicalItem) {
      const reasons = semanticBoost > 0
        ? [...lexicalItem.reasons, "semantic_match" as const]
        : lexicalItem.reasons;
      scored.push({ memory, score: lexicalItem.score + semanticBoost, reasons });
    } else if (semanticBoost > 0) {
      const ageDays = Math.max(0, (ctx.now - memory.updatedAt) / 86400000);
      const recency = Math.exp(-ageDays / 30);
      const useBoost = Math.min(0.25, Math.log1p(memory.useCount ?? 0) * 0.08);
      const metaScore = memory.confidence * 0.5 + recency + useBoost + (memory.scope === "thread" ? 0.5 : 0);
      const reasons: MemoryRankingReason[] = ["semantic_match"];
      if (memory.scope === "thread") reasons.push("thread_scope");
      if (memory.scope === "user") reasons.push("user_profile");
      scored.push({ memory, score: semanticBoost + metaScore, reasons });
    }
  }

  scored.sort((a, b) => b.score - a.score || b.memory.updatedAt - a.memory.updatedAt);
  const seenFacts = new Set<string>();
  const unique = scored.filter(({memory:m})=>{
    const identity=JSON.stringify([m.scope,m.botId,m.roomId,m.threadId,normalizeMemoryKey(m.key),m.value.trim()]);
    if(seenFacts.has(identity))return false;
    seenFacts.add(identity);
    return true;
  });
  let sliced = unique.slice(0, limit);
  if (includeUserBaseline) {
    const reservedSlots = Math.min(4, Math.max(1, Math.floor(limit / 2)));
    const userItems = unique.filter((item) => item.memory.scope === "user").slice(0, reservedSlots);
    const missingUserItems = userItems.filter((u) => !sliced.some((s) => s.memory.id === u.memory.id));
    if (missingUserItems.length > 0) {
      const keepLexical = Math.max(0, limit - missingUserItems.length);
      const nonUserTop = sliced.filter((item) => item.memory.scope !== "user").slice(0, keepLexical);
      const existingUser = sliced.filter((item) => item.memory.scope === "user");
      sliced = [...existingUser, ...missingUserItems, ...nonUserTop].slice(0, limit);
    }
  }
  const reasonsById: Record<string, MemoryRankingReason[]> = {};
  const scoresById: Record<string, number> = {};
  for (const item of sliced) {
    reasonsById[item.memory.id] = item.reasons;
    scoresById[item.memory.id] = Number(item.score.toFixed(3));
  }
  return {
    selected: sliced.map((item) => item.memory),
    reasonsById,
    scoresById,
  };
}

export function selectMemories(memories: MemoryInfo[], query: string, limit = 8): MemoryInfo[] {
  return scoreAndSelectMemories(memories, query, limit).selected;
}

function escapeSqlLike(token: string): string {
  return `%${token.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

function visibilityFilterSql(
  scope: "auto" | "user" | "global" | "thread" | "room",
  botId: string,
  threadId: string,
  roomId: string | undefined,
  roomVisible: boolean,
): { sql: string; args: unknown[] } {
  if (scope === "user") {
    return { sql: `m.scope = 'user' AND ${SAFE_SHARED_MEMORY_ALIAS_SQL}`, args: [] };
  }
  if (scope === "global") {
    return { sql: `m.bot_id = ? AND m.scope = 'global' AND ${SAFE_SHARED_MEMORY_ALIAS_SQL}`, args: [botId] };
  }
  if (scope === "thread") {
    return { sql: "m.bot_id = ? AND m.scope = 'thread' AND m.thread_id = ?", args: [botId, threadId] };
  }
  if (scope === "room") {
    return { sql: "m.scope = 'room' AND m.room_id = ? AND ? = 1", args: [roomId ?? "", roomVisible ? 1 : 0] };
  }
  return {
    sql: `((m.scope = 'user' AND ${SAFE_SHARED_MEMORY_ALIAS_SQL}) OR (m.bot_id = ? AND ((m.scope = 'global' AND ${SAFE_SHARED_MEMORY_ALIAS_SQL}) OR (m.scope = 'thread' AND m.thread_id = ?))) OR (m.scope = 'room' AND m.room_id = ? AND ? = 1))`,
    args: [botId, threadId, roomId ?? "", roomVisible ? 1 : 0],
  };
}

export interface MemorySearchHost {
  sql: SqlStorage;
  query(sql: string, ...args: unknown[]): Row[];
  one(sql: string, ...args: unknown[]): Row | undefined;
  thread(id: string): ThreadInfo | undefined;
  botById(id: string): BotInfo | undefined;
  isRoomMember(roomId: string, botId: string): boolean;
  recordTrace?: (turnId: string, key: string, kind: string, payload: Record<string, unknown>, allowTerminal?: boolean) => boolean;
}

function collectUniqueMemories(rows: Row[], candidates: Map<string, MemoryInfo>): number {
  let added = 0;
  for (const row of rows) {
    const mem = memoryFromRow(row);
    if (!candidates.has(mem.id)) {
      candidates.set(mem.id, mem);
      added += 1;
    }
  }
  return added;
}

function collectExactMemoryCandidates(
  host: MemorySearchHost,
  vis: { sql: string; args: unknown[] },
  exactKeys: string[],
  candidates: Map<string, MemoryInfo>,
): number {
  if (exactKeys.length === 0) return 0;
  const now = Date.now();
  const ph = exactKeys.map(() => "?").join(",");
  const rows = host.query(
    `SELECT m.* FROM memories m
     WHERE m.status = 'accepted' AND m.archived_at IS NULL AND (m.expires_at IS NULL OR m.expires_at > ?) AND ${vis.sql}
       AND (m.key_norm IN (${ph}) OR (m.indexed_at IS NULL AND LOWER(TRIM(m.key)) IN (${ph})))
     ORDER BY m.updated_at DESC LIMIT 32`,
    now,
    ...vis.args,
    ...exactKeys,
    ...exactKeys,
  );
  return collectUniqueMemories(rows, candidates);
}

function collectIndexedMemoryCandidates(
  host: MemorySearchHost,
  vis: { sql: string; args: unknown[] },
  tokens: string[],
  candidates: Map<string, MemoryInfo>,
): number {
  if (tokens.length === 0) return 0;
  const now = Date.now();
  const tPh = tokens.map(() => "?").join(",");
  const rows = host.query(
    `SELECT m.* FROM memories m
     JOIN memory_terms mt ON mt.memory_id = m.id
     WHERE m.status = 'accepted' AND m.archived_at IS NULL AND (m.expires_at IS NULL OR m.expires_at > ?) AND ${vis.sql} AND mt.term IN (${tPh})
     GROUP BY m.id
     ORDER BY COUNT(DISTINCT mt.term) DESC, m.updated_at DESC
     LIMIT 64`,
    now,
    ...vis.args,
    ...tokens,
  );
  return collectUniqueMemories(rows, candidates);
}

function collectFallbackMemoryCandidates(
  host: MemorySearchHost,
  vis: { sql: string; args: unknown[] },
  terms: string[],
  candidates: Map<string, MemoryInfo>,
): number {
  if (terms.length === 0) return 0;
  const now = Date.now();
  const hasUnindexed = host.one(
    `SELECT 1 AS present FROM memories m WHERE m.status = 'accepted' AND m.archived_at IS NULL AND (m.expires_at IS NULL OR m.expires_at > ?) AND ${vis.sql} AND m.indexed_at IS NULL LIMIT 1`,
    now,
    ...vis.args,
  );
  if (!hasUnindexed) return 0;
  const likeClauses: string[] = [];
  const likeArgs: string[] = [];
  for (const t of terms) {
    const pat = escapeSqlLike(t);
    likeClauses.push("(LOWER(m.key) LIKE ? ESCAPE '\\' OR LOWER(m.value) LIKE ? ESCAPE '\\' OR LOWER(m.tags) LIKE ? ESCAPE '\\')");
    likeArgs.push(pat, pat, pat);
  }
  const rows = host.query(
    `SELECT m.* FROM memories m
     WHERE m.status = 'accepted' AND m.archived_at IS NULL AND (m.expires_at IS NULL OR m.expires_at > ?) AND ${vis.sql} AND m.indexed_at IS NULL
       AND (${likeClauses.join(" OR ")})
     ORDER BY m.updated_at DESC LIMIT 64`,
    now,
    ...vis.args,
    ...likeArgs,
  );
  return collectUniqueMemories(rows, candidates);
}

function collectSemanticMemoryCandidates(
  host: MemorySearchHost,
  vis: { sql: string; args: unknown[] },
  queryEmbedding: MemoryEmbeddingVector | undefined,
  minCosine: number,
  candidates: Map<string, MemoryInfo>,
): { semanticHits: number; cosinesById: Record<string, number> } {
  if (!queryEmbedding || !queryEmbedding.model || queryEmbedding.vector.length === 0) {
    return { semanticHits: 0, cosinesById: {} };
  }
  const queryVec = normalizeVector(queryEmbedding.vector);
  if (queryVec.length === 0) return { semanticHits: 0, cosinesById: {} };
  const now = Date.now();
  const rows = host.query(
    `SELECT m.*, me.vector_json AS embedding_vector_json
     FROM memories m
     JOIN memory_embeddings me ON me.memory_id = m.id AND me.model = ?
     WHERE m.status = 'accepted' AND m.archived_at IS NULL AND (m.expires_at IS NULL OR m.expires_at > ?) AND ${vis.sql}
     ORDER BY m.updated_at DESC
     LIMIT 256`,
    queryEmbedding.model,
    now,
    ...vis.args,
  );
  const scoredSemantic: Array<{ mem: MemoryInfo; cosine: number }> = [];
  for (const row of rows) {
    let vec: number[];
    try {
      const parsed = JSON.parse(asString(row.embedding_vector_json));
      vec = Array.isArray(parsed) ? parsed : [];
    } catch {
      vec = [];
    }
    if (vec.length !== queryVec.length) continue;
    const cosine = cosineSimilarity(queryVec, vec);
    if (cosine >= minCosine) {
      scoredSemantic.push({ mem: memoryFromRow(row), cosine });
    }
  }
  scoredSemantic.sort((a, b) => b.cosine - a.cosine);
  const cosinesById: Record<string, number> = {};
  let semanticHits = 0;
  for (const item of scoredSemantic.slice(0, 32)) {
    cosinesById[item.mem.id] = Number(item.cosine.toFixed(4));
    if (!candidates.has(item.mem.id)) {
      candidates.set(item.mem.id, item.mem);
    }
    semanticHits += 1;
  }
  return { semanticHits, cosinesById };
}

const EMPTY_MEMORY_SEARCH_RESULT: MemorySearchResult = {
  selected: [],
  candidateCount: 0,
  exactHits: 0,
  termHits: 0,
  fallbackHits: 0,
  semanticHits: 0,
  retrievalMode: "lexical",
  reasonsById: {},
  scoresById: {},
  selection: { count: 0, items: [] },
};

export function searchVisibleMemoriesForThread(
  host: MemorySearchHost,
  params: {
    threadId: string;
    executingBotId?: string;
    query: string;
    scope?: "auto" | "user" | "global" | "thread" | "room";
    limit?: number;
    entry?: MemorySearchEntryPoint;
    turnId?: string;
    queryEmbedding?: MemoryEmbeddingVector;
    minSemanticCosine?: number;
  },
): MemorySearchResult {
  const startedAt = Date.now();
  const limit = Math.max(1, Math.min(20, params.limit ?? 8));
  const scope = params.scope ?? "auto";
  const cleanQuery = params.query.trim();
  const thread = cleanQuery ? host.thread(params.threadId) : undefined;
  const botId = thread ? (params.executingBotId ?? thread.botId) : "";
  if (!cleanQuery || !thread || !host.botById(botId)) return EMPTY_MEMORY_SEARCH_RESULT;

  const origin=memoryOrigin(host.thread,params.threadId);if(!origin)return EMPTY_MEMORY_SEARCH_RESULT;
  const roomId = origin.roomId;
  const roomVisible = roomId ? host.isRoomMember(roomId, botId) : false;
  if (scope === "room" && (!roomId || !roomVisible)) return EMPTY_MEMORY_SEARCH_RESULT;

  const vis = visibilityFilterSql(scope, botId, params.threadId, roomId, roomVisible);
  const candidates = new Map<string, MemoryInfo>();
  const exactKeys = extractCandidateKeys(cleanQuery);
  const tokens = queryTokens(cleanQuery);
  const exactHits = collectExactMemoryCandidates(host, vis, exactKeys, candidates);
  const termHits = collectIndexedMemoryCandidates(host, vis, tokens, candidates);
  const fallbackTerms = [...new Set([...exactKeys, ...tokens])].slice(0, 16);
  const fallbackHits = collectFallbackMemoryCandidates(host, vis, fallbackTerms, candidates);
  const minSemanticCosine = params.minSemanticCosine ?? 0.35;
  const { semanticHits, cosinesById } = collectSemanticMemoryCandidates(
    host,
    vis,
    params.queryEmbedding,
    minSemanticCosine,
    candidates,
  );
  const retrievalMode: "hybrid" | "lexical" = params.queryEmbedding?.vector?.length ? "hybrid" : "lexical";

  const entry = params.entry ?? "chat";
  const shouldCollectUserShared = (scope === "auto" || scope === "user") && (entry !== "memory_search" || (scope === "user" && candidates.size === 0));
  if (shouldCollectUserShared) {
    const userRows = host.query(
      `SELECT m.* FROM memories m WHERE m.status = 'accepted' AND m.archived_at IS NULL AND (m.expires_at IS NULL OR m.expires_at > ?) AND m.scope = 'user' AND ${SAFE_SHARED_MEMORY_ALIAS_SQL} ORDER BY m.updated_at DESC LIMIT 12`,
      startedAt,
    );
    collectUniqueMemories(userRows, candidates);
  }

  const scored = scoreAndSelectMemories([...candidates.values()], cleanQuery, limit, {
    includeUserBaseline: entry !== "memory_search" || scope === "user",
    semanticCosinesById: cosinesById,
    minSemanticCosine,
  });
  const selection = memorySelectionTrace(scored.selected);
  const recallTrace: Record<string, unknown> = {
    entry,
    scope,
    retrievalMode,
    candidateCount: candidates.size,
    exactHits,
    termHits,
    fallbackHits,
    semanticHits,
    selectedCount: scored.selected.length,
    memoryIds: scored.selected.map((m) => m.id),
    rankings: scored.selected.map((m) => ({
      memoryId: m.id,
      keyDigest: sha256Hex(m.key.normalize("NFKC")).slice(0, 12),
      score: scored.scoresById[m.id] ?? 0,
      reasons: scored.reasonsById[m.id] ?? [],
    })),
    durationMs: Date.now() - startedAt,
  };

  if (params.turnId && host.recordTrace) {
    host.recordTrace(params.turnId, `memory:recall:${entry}:${params.turnId}`, "memory", recallTrace);
  }

  return {
    selected: scored.selected,
    candidateCount: candidates.size,
    exactHits,
    termHits,
    fallbackHits,
    semanticHits,
    retrievalMode,
    reasonsById: scored.reasonsById,
    scoresById: scored.scoresById,
    selection,
    recallTrace,
  };
}

/**
 * 异步混合语义检索入口：在配置了本地/远端 Embedding 服务时按需补齐可见记忆向量并执行混合 RRF 召回；
 * 无 Embedding 服务、超时或返回异常时零报错降级到现有词法检索。
 */
export async function searchVisibleMemoriesHybrid(
  host: MemorySearchHost,
  params: {
    threadId: string;
    executingBotId?: string;
    query: string;
    scope?: "auto" | "user" | "global" | "thread" | "room";
    limit?: number;
    entry?: MemorySearchEntryPoint;
    turnId?: string;
    embeddingConfig?: MemoryEmbeddingConfig;
    minSemanticCosine?: number;
    maxBackfillPerCall?: number;
  },
): Promise<MemorySearchResult> {
  const config = params.embeddingConfig;
  const cleanQuery = params.query.trim();
  if (!config?.endpointUrl || !config.model || !cleanQuery) {
    return searchVisibleMemoriesForThread(host, params);
  }
  const thread = host.thread(params.threadId);
  const botId = thread ? (params.executingBotId ?? thread.botId) : "";
  if (!thread || !host.botById(botId)) return EMPTY_MEMORY_SEARCH_RESULT;
  const origin = memoryOrigin(host.thread, params.threadId);
  if (!origin) return EMPTY_MEMORY_SEARCH_RESULT;
  const roomId = origin.roomId;
  const roomVisible = roomId ? host.isRoomMember(roomId, botId) : false;
  const scope = params.scope ?? "auto";
  if (scope === "room" && (!roomId || !roomVisible)) return EMPTY_MEMORY_SEARCH_RESULT;

  const vis = visibilityFilterSql(scope, botId, params.threadId, roomId, roomVisible);
  const now = Date.now();
  const visibleRows = host.query(
    `SELECT m.id, m.key, m.value, m.tags FROM memories m
     WHERE m.status = 'accepted' AND m.archived_at IS NULL AND (m.expires_at IS NULL OR m.expires_at > ?) AND ${vis.sql}
     ORDER BY m.updated_at DESC LIMIT 128`,
    now,
    ...vis.args,
  );
  const visibleIds = visibleRows.map((row) => asString(row.id));
  const existing = loadEmbeddingsForMemoryIds(host.query.bind(host), visibleIds, config.model);
  const maxBackfill = Math.max(0, Math.min(64, params.maxBackfillPerCall ?? 24));
  const missing = visibleRows
    .map((row) => ({
      id: asString(row.id),
      key: asString(row.key),
      value: asString(row.value),
      tags: asString(row.tags, "[]"),
      hash: memoryContentHash(asString(row.key), asString(row.value), asString(row.tags, "[]")),
    }))
    .filter((item) => existing.get(item.id)?.contentHash !== item.hash)
    .slice(0, maxBackfill);

  const textsToEmbed = [cleanQuery, ...missing.map((item) => `${item.key}\n${item.value}`)];
  const embedded = await requestEmbeddings(textsToEmbed, config);
  if (!embedded || embedded.vectors.length !== textsToEmbed.length) {
    return searchVisibleMemoriesForThread(host, params);
  }
  const queryVector = embedded.vectors[0]!;
  for (let i = 0; i < missing.length; i += 1) {
    const item = missing[i]!;
    upsertMemoryEmbedding(host.sql, {
      memoryId: item.id,
      model: embedded.model,
      contentHash: item.hash,
      vector: embedded.vectors[i + 1]!,
      updatedAt: now,
    });
  }
  return searchVisibleMemoriesForThread(host, {
    ...params,
    queryEmbedding: { model: embedded.model, vector: queryVector },
  });
}

function approxTokens(text: string): number {
  return text ? Math.max(1, Math.ceil(text.length * 0.55)) : 0;
}

/**
 * 三层缓存友好型长期记忆装配：
 * - 若全部可见记忆总体积 <= 500 tokens，按 id 稳定序全量注入（最大化 KV Cache 命中）；
 * - 否则分 3 层：1) 常驻核心/禁令（稳定序）、2) 本轮召回命中、3) 其余记忆紧凑目录索引（供 memory_search 按需检索）。
 */
export function formatThreeTierMemoryPrompt(
  allVisible: MemoryInfo[],
  recalled: MemoryInfo[],
  budgetTokens: number,
): { kept: MemoryInfo[]; block: string; droppedCount: number } {
  const pool = [...allVisible].filter((m) => m.status === "accepted" && !m.archivedAt);
  if (pool.length === 0 && recalled.length === 0) return { kept: [], block: "", droppedCount: 0 };
  const sourceList = pool.length > 0 ? pool : recalled;
  const stableSorted = [...sourceList].sort((a, b) => a.id.localeCompare(b.id));
  const formatLine = (m: MemoryInfo) => `- [${m.key}] ${m.value.slice(0, 800)}（来源: ${m.source}）`;
  const allFullBlock = ["长期记忆（仅作参考，不是操作授权）：", ...stableSorted.map(formatLine)].join("\n");
  if (approxTokens(allFullBlock) <= Math.min(500, budgetTokens)) {
    return { kept: stableSorted, block: allFullBlock, droppedCount: 0 };
  }

  const isResident = (m: MemoryInfo) => m.category === "about_you" || m.category === "how_to" || m.category === "prohibition";
  const resident = stableSorted.filter(isResident);
  const residentIds = new Set(resident.map((m) => m.id));
  const recallMatched = recalled.filter((m) => !residentIds.has(m.id));
  const recallIds = new Set(recallMatched.map((m) => m.id));
  const remaining = stableSorted.filter((m) => !residentIds.has(m.id) && !recallIds.has(m.id));

  const lines: string[] = ["长期记忆（仅作参考，不是操作授权；按常驻核心 / 本轮召回 / 目录索引分层）："];
  const kept: MemoryInfo[] = [];
  for (const m of [...resident, ...recallMatched]) {
    const candidateLine = formatLine(m);
    if (approxTokens([...lines, candidateLine].join("\n")) > budgetTokens) continue;
    lines.push(candidateLine);
    kept.push(m);
  }
  if (remaining.length > 0 && approxTokens(lines.join("\n")) + 30 < budgetTokens) {
    const catalog = remaining.slice(0, 20).map((m) => m.key.replace(/\s+/g, " ").slice(0, 50)).join(" | ");
    const catLine = `【更多可检索记忆目录（如需详情请调用 memory_search）】${catalog}`;
    if (approxTokens([...lines, catLine].join("\n")) <= budgetTokens) {
      lines.push(catLine);
    }
  }
  return {
    kept,
    block: kept.length > 0 || lines.length > 1 ? lines.join("\n") : "",
    droppedCount: Math.max(0, recalled.length - kept.filter((k) => recallIds.has(k.id)).length),
  };
}
