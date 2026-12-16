import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const PREFERRED_EMBED_PATTERNS = [
  /bge-m3/i,
  /qwen.*embed/i,
  /nomic-embed/i,
  /mxbai-embed/i,
  /snowflake-arctic-embed/i,
  /all-minilm/i,
  /embed/i,
];

export function hashChunkText(text) {
  return createHash("sha256").update(String(text)).digest("hex").slice(0, 24);
}

export function normalizeDenseVector(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  let sumSq = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const v = raw[i];
    if (typeof v !== "number" || !Number.isFinite(v)) return [];
    sumSq += v * v;
  }
  if (sumSq <= 0) return [];
  const norm = Math.sqrt(sumSq);
  return raw.map((v) => v / norm);
}

export function denseCosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) dot += a[i] * b[i];
  return Number.isFinite(dot) ? dot : 0;
}

function pickEmbeddingModel(names) {
  for (const pattern of PREFERRED_EMBED_PATTERNS) {
    const found = names.find((name) => pattern.test(name));
    if (found) return found;
  }
  return null;
}

async function fetchJsonWithTimeout(fetchImpl, url, init = {}, timeoutMs = 1500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { ...init, signal: controller.signal });
    if (!res.ok) return null;
    return await res.json().catch(() => null);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function createLocalEmbeddingClient(options = {}) {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const probeTimeoutMs = options.probeTimeoutMs ?? 1200;
  const embedTimeoutMs = options.embedTimeoutMs ?? 4500;
  const cooldownMs = options.cooldownMs ?? 30_000;

  let resolvedTarget = null;
  let unavailableUntil = 0;

  async function resolveTarget() {
    if (typeof fetchImpl !== "function") return null;
    if (resolvedTarget) return resolvedTarget;
    if (Date.now() < unavailableUntil) return null;

    const explicitUrl = String(options.endpointUrl ?? env.ZOO_EMBEDDING_URL ?? "").trim();
    const explicitModel = String(options.model ?? env.ZOO_EMBEDDING_MODEL ?? "").trim();
    const apiKey = String(options.apiKey ?? env.ZOO_EMBEDDING_API_KEY ?? "").trim();
    if (explicitUrl && explicitModel) {
      resolvedTarget = {
        url: explicitUrl,
        model: explicitModel,
        apiKey,
        kind: /\/api\/embed(?:dings)?\/?$/i.test(explicitUrl) ? "ollama" : "openai",
      };
      return resolvedTarget;
    }

    // 1) Auto-probe local Ollama
    const ollamaTags = await fetchJsonWithTimeout(fetchImpl, "http://127.0.0.1:11434/api/tags", {}, probeTimeoutMs);
    if (Array.isArray(ollamaTags?.models)) {
      const names = ollamaTags.models.map((m) => String(m?.name ?? "")).filter(Boolean);
      const picked = explicitModel || pickEmbeddingModel(names);
      if (picked) {
        resolvedTarget = { url: "http://127.0.0.1:11434/api/embed", model: picked, apiKey: "", kind: "ollama" };
        return resolvedTarget;
      }
    }

    // 2) Auto-probe local LM Studio (OpenAI-compatible)
    const lmModels = await fetchJsonWithTimeout(fetchImpl, "http://127.0.0.1:1234/v1/models", {}, probeTimeoutMs);
    if (Array.isArray(lmModels?.data)) {
      const names = lmModels.data.map((m) => String(m?.id ?? "")).filter(Boolean);
      const picked = explicitModel || pickEmbeddingModel(names);
      if (picked) {
        resolvedTarget = { url: "http://127.0.0.1:1234/v1/embeddings", model: picked, apiKey: "", kind: "openai" };
        return resolvedTarget;
      }
    }

    unavailableUntil = Date.now() + cooldownMs;
    return null;
  }

  return {
    reset() {
      resolvedTarget = null;
      unavailableUntil = 0;
    },
    async embed(texts) {
      if (!Array.isArray(texts) || texts.length === 0) return null;
      const target = await resolveTarget();
      if (!target) return null;
      const headers = { "content-type": "application/json" };
      if (target.apiKey) headers.authorization = `Bearer ${target.apiKey}`;
      const payload = await fetchJsonWithTimeout(
        fetchImpl,
        target.url,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ model: target.model, input: texts }),
        },
        embedTimeoutMs,
      );
      if (!payload) {
        resolvedTarget = null;
        unavailableUntil = Date.now() + cooldownMs;
        return null;
      }
      let vectors = [];
      if (Array.isArray(payload.embeddings)) {
        vectors = payload.embeddings;
      } else if (Array.isArray(payload.embedding) && texts.length === 1) {
        vectors = [payload.embedding];
      } else if (Array.isArray(payload.data)) {
        vectors = [...payload.data]
          .sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0))
          .map((item) => item?.embedding);
      }
      if (vectors.length !== texts.length) return null;
      const normalized = vectors.map((vec) => normalizeDenseVector(vec));
      if (normalized.some((vec) => vec.length === 0)) return null;
      return { model: target.model, vectors: normalized };
    },
  };
}

export function defaultVaultCachePath(vaultRoot) {
  const id = createHash("sha256").update(String(vaultRoot)).digest("hex").slice(0, 16);
  return join(tmpdir(), "zoo-world-vault-cache", `${id}.embeddings.json`);
}

export async function loadVaultEmbeddingCache(cachePath) {
  try {
    const raw = JSON.parse(await readFile(cachePath, "utf8"));
    if (raw?.version !== 1 || typeof raw.model !== "string" || typeof raw.vectors !== "object" || !raw.vectors) {
      return { model: "", vectors: new Map() };
    }
    const map = new Map();
    for (const [hash, vec] of Object.entries(raw.vectors)) {
      const normalized = normalizeDenseVector(vec);
      if (normalized.length > 0) map.set(hash, normalized);
    }
    return { model: raw.model, vectors: map };
  } catch {
    return { model: "", vectors: new Map() };
  }
}

export async function saveVaultEmbeddingCache(cachePath, model, vectorMap, maxEntries = 10_000) {
  if (!cachePath || !model) return;
  try {
    await mkdir(dirname(cachePath), { recursive: true });
    const entries = [...vectorMap.entries()].slice(-maxEntries);
    const obj = {};
    for (const [hash, vec] of entries) {
      obj[hash] = vec.map((n) => Number(n.toFixed(6)));
    }
    const tmp = `${cachePath}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify({ version: 1, model, updatedAt: Date.now(), vectors: obj }), "utf8");
    await rename(tmp, cachePath);
  } catch {
    // 缓存写入失败不影响检索功能
  }
}

/**
 * RRF + 余弦融合排序：
 * - lexicalItems: [{ id, name, text, offset, cosine, score }] (已按 lexical score 降序)
 * - denseCandidates: [{ id, name, text, offset, cosine, denseCosine }] (已按 denseCosine 降序)
 */
export function fuseHybridVaultResults(lexicalItems, denseCandidates, options = {}) {
  const limit = options.limit ?? 6;
  const rrfK = options.rrfK ?? 60;
  const minDenseCosine = options.minDenseCosine ?? 0.28;
  const byId = new Map();

  lexicalItems.forEach((item, idx) => {
    byId.set(item.id, {
      ...item,
      lexRank: idx,
      denseRank: undefined,
      denseCosine: 0,
    });
  });

  denseCandidates
    .filter((item) => item.denseCosine >= minDenseCosine)
    .forEach((item, idx) => {
      const existing = byId.get(item.id);
      if (existing) {
        existing.denseRank = idx;
        existing.denseCosine = item.denseCosine;
      } else {
        byId.set(item.id, {
          ...item,
          score: 0,
          lexRank: undefined,
          denseRank: idx,
        });
      }
    });

  const fused = [...byId.values()].map((item) => {
    const lexRrf = item.lexRank !== undefined ? 1 / (rrfK + item.lexRank + 1) : 0;
    const denseRrf = item.denseRank !== undefined ? 1 / (rrfK + item.denseRank + 1) : 0;
    const denseScore = item.denseCosine >= minDenseCosine ? item.denseCosine * 6 : 0;
    const lexScore = Math.min(8, item.score * 0.45);
    const hybridScore = Number(((lexRrf + denseRrf * 1.15) * rrfK * 4 + denseScore + lexScore).toFixed(4));
    return {
      name: item.name,
      text: item.text,
      offset: item.offset,
      cosine: Number((item.cosine ?? 0).toFixed(4)),
      denseCosine: Number((item.denseCosine ?? 0).toFixed(4)),
      score: hybridScore,
      mode: "hybrid",
    };
  });

  return fused.sort((a, b) => b.score - a.score).slice(0, limit);
}
