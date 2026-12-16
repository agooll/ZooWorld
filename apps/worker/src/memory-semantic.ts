import { probeSha256Hex as sha256Hex } from "../../../packages/protocol/src/index.ts";
import { asNumber, asString, type Row } from "./do-utils.ts";

export interface MemoryEmbeddingConfig {
  endpointUrl?: string;
  model?: string;
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface MemoryEmbeddingVector {
  model: string;
  vector: number[];
}

export interface StoredMemoryEmbedding {
  memoryId: string;
  model: string;
  contentHash: string;
  dims: number;
  vector: number[];
  updatedAt: number;
}

export function memoryContentHash(key: string, value: string, tags: string | string[]): string {
  const tagText = Array.isArray(tags) ? tags.join(" ") : String(tags || "");
  return sha256Hex(`${key.trim()}\n${value.trim()}\n${tagText.trim()}`).slice(0, 32);
}

export function normalizeVector(raw: readonly number[]): number[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  let sumSq = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const v = raw[i]!;
    if (!Number.isFinite(v)) return [];
    sumSq += v * v;
  }
  if (sumSq <= 0) return [];
  const norm = Math.sqrt(sumSq);
  const out = new Array<number>(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw[i]! / norm;
  return out;
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const av = a[i]!;
    const bv = b[i]!;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA <= 0 || normB <= 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function serializeVector(vector: readonly number[]): string {
  return JSON.stringify(vector.map((v) => Number(v.toFixed(6))));
}

export function parseStoredVector(json: string): number[] {
  try {
    const parsed = JSON.parse(json);
    if (!Array.isArray(parsed) || parsed.length === 0) return [];
    const nums: number[] = [];
    for (const item of parsed) {
      if (typeof item !== "number" || !Number.isFinite(item)) return [];
      nums.push(item);
    }
    return nums;
  } catch {
    return [];
  }
}

export function upsertMemoryEmbedding(
  sql: SqlStorage,
  entry: { memoryId: string; model: string; contentHash: string; vector: readonly number[]; updatedAt?: number },
): boolean {
  const normalized = normalizeVector(entry.vector);
  if (normalized.length === 0) return false;
  const now = entry.updatedAt ?? Date.now();
  sql.exec(
    `INSERT OR REPLACE INTO memory_embeddings(memory_id, model, content_hash, dims, vector_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    entry.memoryId,
    entry.model,
    entry.contentHash,
    normalized.length,
    serializeVector(normalized),
    now,
  );
  return true;
}

export function deleteMemoryEmbeddings(sql: SqlStorage, memoryId: string): void {
  sql.exec("DELETE FROM memory_embeddings WHERE memory_id = ?", memoryId);
}

export function invalidateStaleMemoryEmbeddings(sql: SqlStorage, memoryId: string, contentHash: string): void {
  sql.exec("DELETE FROM memory_embeddings WHERE memory_id = ? AND content_hash <> ?", memoryId, contentHash);
}

export function deleteRoomMemoryEmbeddings(sql: SqlStorage, roomId: string): void {
  sql.exec("DELETE FROM memory_embeddings WHERE memory_id IN (SELECT id FROM memories WHERE room_id = ?)", roomId);
}

export function loadEmbeddingsForMemoryIds(
  query: (sql: string, ...args: unknown[]) => Row[],
  memoryIds: readonly string[],
  model: string,
): Map<string, StoredMemoryEmbedding> {
  const map = new Map<string, StoredMemoryEmbedding>();
  if (memoryIds.length === 0 || !model) return map;
  const ph = memoryIds.map(() => "?").join(",");
  const rows = query(
    `SELECT memory_id, model, content_hash, dims, vector_json, updated_at
     FROM memory_embeddings
     WHERE model = ? AND memory_id IN (${ph})`,
    model,
    ...memoryIds,
  );
  for (const row of rows) {
    const vector = parseStoredVector(asString(row.vector_json));
    if (vector.length === 0) continue;
    const memoryId = asString(row.memory_id);
    map.set(memoryId, {
      memoryId,
      model: asString(row.model),
      contentHash: asString(row.content_hash),
      dims: asNumber(row.dims, vector.length),
      vector,
      updatedAt: asNumber(row.updated_at, 0),
    });
  }
  return map;
}

/**
 * 融合词法排名与向量语义排名（Reciprocal Rank Fusion + 余弦阈值门控）。
 * - 精确键命中（exact_key / exact_key_token）仍保持绝对优先；
 * - 仅对余弦相似度 >= minCosine 的候选项施加语义加分，避免无关噪声淹没词法结果。
 */
export function computeHybridSemanticBoost(
  lexicalRank: number | undefined,
  semanticRank: number | undefined,
  cosine: number,
  options: { rrfK?: number; minCosine?: number; semanticWeight?: number } = {},
): number {
  const minCosine = options.minCosine ?? 0.35;
  if (!Number.isFinite(cosine) || cosine < minCosine) return 0;
  const rrfK = options.rrfK ?? 60;
  const semanticWeight = options.semanticWeight ?? 18;
  const semRrf = semanticRank !== undefined ? 1 / (rrfK + semanticRank + 1) : 0;
  const lexRrf = lexicalRank !== undefined ? 1 / (rrfK + lexicalRank + 1) : 0;
  const scaledCosine = (cosine - minCosine) / Math.max(0.01, 1 - minCosine);
  // 两者同时命中时额外给予融合奖励；纯语义命中时依靠余弦分与 RRF 进入 Top-K。
  const consensusBonus = lexicalRank !== undefined ? 2.5 : 0;
  return Number(((scaledCosine * 8.5) + (semRrf * rrfK * (semanticWeight / 10)) + (lexRrf * rrfK * 1.2) + consensusBonus).toFixed(4));
}

export async function requestEmbeddings(
  texts: readonly string[],
  config: MemoryEmbeddingConfig,
): Promise<{ model: string; vectors: number[][] } | null> {
  if (texts.length === 0 || !config.endpointUrl || !config.model) return null;
  const fetchFn = config.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") return null;
  const timeoutMs = config.timeoutMs ?? 3000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const url = config.endpointUrl.trim();
  const isOllamaEmbed = /\/api\/embed(?:dings)?\/?$/i.test(url);
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`;
  try {
    const body = isOllamaEmbed
      ? JSON.stringify({ model: config.model, input: texts })
      : JSON.stringify({ model: config.model, input: texts });
    const res = await fetchFn(url, { method: "POST", headers, body, signal: controller.signal });
    if (!res.ok) return null;
    const payload = await res.json() as {
      embeddings?: unknown[];
      embedding?: unknown;
      data?: Array<{ embedding?: unknown; index?: number }>;
    };
    let rawVectors: number[][] = [];
    if (Array.isArray(payload.embeddings)) {
      rawVectors = payload.embeddings.filter((item): item is number[] => Array.isArray(item));
    } else if (Array.isArray(payload.embedding) && texts.length === 1) {
      rawVectors = [payload.embedding as number[]];
    } else if (Array.isArray(payload.data)) {
      const sorted = [...payload.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      rawVectors = sorted
        .map((item) => item.embedding)
        .filter((item): item is number[] => Array.isArray(item));
    }
    if (rawVectors.length !== texts.length) return null;
    const normalized = rawVectors.map((vec) => normalizeVector(vec));
    if (normalized.some((vec) => vec.length === 0)) return null;
    return { model: config.model, vectors: normalized };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
