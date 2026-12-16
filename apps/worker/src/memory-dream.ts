import { memoryScopeIdentity, sameMemoryOwner } from "./memory-scope.ts";
import type { MemoryDreamProposal, ServerEvent, UserProfileInfo } from "../../../packages/protocol/src/index.ts";
import { asNumber, asString, jsonResponse, type Row } from "./do-utils.ts";
import { hasCompatibleQualifiers, isKeepWhenUnused } from "./memory-gates.ts";
import { deleteMemorySearchIndex, syncMemorySearchIndex } from "./memory-index.ts";
import { bumpMemoryVersionFor, memoryById } from "./memory-queries.ts";

export interface MemoryDreamHost {
  sql: SqlStorage;
  one<T extends Row>(q: string, ...b: unknown[]): T | undefined;
  query<T extends Row>(q: string, ...b: unknown[]): T[];
  metaGet(key: string): unknown;
  metaSet(key: string, value: unknown): void;
  publish(kind: ServerEvent["kind"], payload: Record<string, unknown>, persist?: boolean): void;
}

const PROFILE_META_KEY = "userProfile_v1";

export function getUserProfile(host: Pick<MemoryDreamHost, "metaGet">): UserProfileInfo | undefined {
  const raw = host.metaGet(PROFILE_META_KEY);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const profile: UserProfileInfo = {
    displayName: typeof r.displayName === "string" ? r.displayName.slice(0, 80) : "",
    role: typeof r.role === "string" ? r.role.slice(0, 160) : "",
    techStack: typeof r.techStack === "string" ? r.techStack.slice(0, 400) : "",
    communicationStyle: typeof r.communicationStyle === "string" ? r.communicationStyle.slice(0, 400) : "",
    preferences: typeof r.preferences === "string" ? r.preferences.slice(0, 1000) : "",
    boundaries: typeof r.boundaries === "string" ? r.boundaries.slice(0, 800) : "",
    updatedAt: typeof r.updatedAt === "number" ? r.updatedAt : 0,
  };
  if (!profile.displayName && !profile.role && !profile.techStack && !profile.communicationStyle && !profile.preferences && !profile.boundaries) {
    return undefined;
  }
  return profile;
}

export function saveUserProfile(host: Pick<MemoryDreamHost, "metaGet" | "metaSet">, body: unknown): Response {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse({ error: "画像内容无效", code: "INVALID_PROFILE" }, 400);
  }
  const r = body as Record<string, unknown>;
  const profile: UserProfileInfo = {
    displayName: typeof r.displayName === "string" ? r.displayName.trim().slice(0, 80) : "",
    role: typeof r.role === "string" ? r.role.trim().slice(0, 160) : "",
    techStack: typeof r.techStack === "string" ? r.techStack.trim().slice(0, 400) : "",
    communicationStyle: typeof r.communicationStyle === "string" ? r.communicationStyle.trim().slice(0, 400) : "",
    preferences: typeof r.preferences === "string" ? r.preferences.trim().slice(0, 1000) : "",
    boundaries: typeof r.boundaries === "string" ? r.boundaries.trim().slice(0, 800) : "",
    updatedAt: Date.now(),
  };
  host.metaSet(PROFILE_META_KEY, profile);
  return jsonResponse({ ok: true, profile });
}

export function formatUserProfilePrompt(profile?: UserProfileInfo): string {
  if (!profile) return "";
  const lines: string[] = [];
  if (profile.displayName) lines.push(`- 称呼：${profile.displayName}`);
  if (profile.role) lines.push(`- 角色/背景：${profile.role}`);
  if (profile.techStack) lines.push(`- 常用技术/工具：${profile.techStack}`);
  if (profile.communicationStyle) lines.push(`- 沟通风格偏好：${profile.communicationStyle}`);
  if (profile.preferences) lines.push(`- 长期习惯与偏好：${profile.preferences}`);
  if (profile.boundaries) lines.push(`- 禁忌与红线：${profile.boundaries}`);
  if (lines.length === 0) return "";
  return `[关于用户 · 统一画像]\n以下为用户亲自维护的个人画像（所有伙伴共享，回答与决策时请自然遵循）：\n${lines.join("\n")}`;
}

function normText(value: string): string {
  return value.toLowerCase().replace(/[\s\p{P}]+/gu, "").trim();
}

function tokenBigrams(value: string): Set<string> {
  const s = normText(value);
  const out = new Set<string>();
  for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2));
  if (s.length === 1) out.add(s);
  return out;
}

function jaccardSimilarity(a: string, b: string): number {
  const sa = tokenBigrams(a);
  const sb = tokenBigrams(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let overlap = 0;
  for (const item of sa) if (sb.has(item)) overlap += 1;
  return overlap / (sa.size + sb.size - overlap);
}

const EPHEMERAL_MEMORY_RE = /(?:今天|明天|今晚|本周|刚才|临时|待会儿|稍后|今天下午|todo|临时记一下|提醒我)/i;

function dreamFromRow(row: Row): MemoryDreamProposal {
  const parseArr = <T>(raw: unknown): T[] => {
    try {
      const p = JSON.parse(asString(raw, "[]")) as unknown;
      return Array.isArray(p) ? p as T[] : [];
    } catch { return []; }
  };
  const rawKind = asString(row.kind, "dedupe");
  const kind: MemoryDreamProposal["kind"] =
    rawKind === "merge" || rawKind === "conflict" || rawKind === "expire" ? rawKind : "dedupe";
  const rawScope = asString(row.target_scope, "user");
  const targetScope: MemoryDreamProposal["targetScope"] =
    rawScope === "global" || rawScope === "room" || rawScope === "thread" ? rawScope : "user";
  const rawStatus = asString(row.status, "pending");
  const status: MemoryDreamProposal["status"] =
    rawStatus === "accepted" || rawStatus === "rejected" ? rawStatus : "pending";
  return {
    id: asString(row.id),
    kind,
    title: asString(row.title),
    reason: asString(row.reason),
    sourceIds: parseArr<string>(row.source_ids_json),
    sourcePreviews: parseArr<MemoryDreamProposal["sourcePreviews"][number]>(row.source_previews_json),
    targetScope,
    ...(row.target_bot_id ? { targetBotId: asString(row.target_bot_id) } : {}),
    targetKey: asString(row.target_key),
    targetValue: asString(row.target_value),
    status,
    createdAt: asNumber(row.created_at),
    ...(row.resolved_at ? { resolvedAt: asNumber(row.resolved_at) } : {}),
  };
}

export function listMemoryDreams(host: Pick<MemoryDreamHost, "query">, status?: "pending" | "all"): MemoryDreamProposal[] {
  const rows = status === "all"
    ? host.query<Row>("SELECT * FROM memory_dream_proposals ORDER BY created_at DESC LIMIT 60")
    : host.query<Row>("SELECT * FROM memory_dream_proposals WHERE status = 'pending' ORDER BY created_at DESC LIMIT 40");
  return rows.map(dreamFromRow);
}

/** 扫描当前已接受的长期记忆，自动识别重复、同键冲突、高相似可合并与疑似过期临时条目。 */
export function runMemoryDreamConsolidation(host: MemoryDreamHost, now = Date.now()): {
  created: MemoryDreamProposal[];
  totalPending: number;
} {
  const rows = host.query<Row>(
    "SELECT id, bot_id, scope, thread_id, room_id, key, value, category, updated_at FROM memories WHERE status = 'accepted' AND archived_at IS NULL ORDER BY updated_at DESC LIMIT 300",
  );
  const existingPending = listMemoryDreams(host, "pending");
  const alreadyCovered = new Set<string>();
  for (const p of existingPending) {
    alreadyCovered.add([...p.sourceIds].sort().join("|"));
  }

  const created: MemoryDreamProposal[] = [];
  const usedIds = new Set<string>();
  const addProposal = (proposal: Omit<MemoryDreamProposal, "id" | "status" | "createdAt">) => {
    const sig = [...proposal.sourceIds].sort().join("|");
    if (alreadyCovered.has(sig) || created.length >= 16) return;
    alreadyCovered.add(sig);
    const id = `drm-${crypto.randomUUID()}`;
    host.sql.exec(
      `INSERT INTO memory_dream_proposals(id, kind, title, reason, source_ids_json, source_previews_json, target_scope, target_bot_id, target_key, target_value, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      id,
      proposal.kind,
      proposal.title,
      proposal.reason,
      JSON.stringify(proposal.sourceIds),
      JSON.stringify(proposal.sourcePreviews),
      proposal.targetScope,
      proposal.targetBotId ?? null,
      proposal.targetKey,
      proposal.targetValue,
      now,
    );
    const saved = host.one<Row>("SELECT * FROM memory_dream_proposals WHERE id = ?", id);
    if (saved) created.push(dreamFromRow(saved));
  };

  // 1) 同规范化 Key 分组：完全重复 or 冲突合并
  const byKey = new Map<string, Row[]>();
  for (const row of rows) {
    const owner=memoryScopeIdentity(row);if(!owner)continue;
    const nk = `${owner}::${normText(asString(row.key))}`;
    if (!nk.endsWith("::")) {
      const list = byKey.get(nk) ?? [];
      list.push(row);
      byKey.set(nk, list);
    }
  }
  for (const group of byKey.values()) {
    if (group.length < 2) continue;
    const newest = group[0]!;
    const compatibleGroup = group.filter((g) => hasCompatibleQualifiers(asString(newest.value), asString(g.value)));
    if (compatibleGroup.length < 2) continue;
    const vals = compatibleGroup.map((g) => normText(asString(g.value)));
    const allSame = vals.every((v) => v === vals[0]);
    const previews = compatibleGroup.map((g) => ({
      id: asString(g.id),
      key: asString(g.key),
      value: asString(g.value).slice(0, 220),
      scope: asString(g.scope),
      updatedAt: asNumber(g.updated_at),
    }));
    const uniqueValues = [...new Set(compatibleGroup.map((g) => asString(g.value).trim()).filter(Boolean))];
    if(allSame){
      for(const row of compatibleGroup.slice(1)){
        const id=asString(row.id);const mem=memoryById({one:host.one},id);if(!mem)continue;
        host.sql.exec("UPDATE memories SET status='superseded',superseded_by=?,updated_at=? WHERE id=? AND status='accepted'",asString(newest.id),now,id);
        deleteMemorySearchIndex(host.sql,id);bumpMemoryVersionFor(host,mem);
        host.publish("memory.upsert",{memory:memoryById({one:host.one},id)});
      }
      for(const row of compatibleGroup)usedIds.add(asString(row.id));
      continue;
    }
    addProposal({
      kind: "conflict",
      title: allSame ? `清理重复记忆「${asString(newest.key)}」` : `合并冲突记忆「${asString(newest.key)}」`,
      reason: allSame
        ? `检测到 ${compatibleGroup.length} 条内容相同的重复记忆，建议保留最新一条。`
        : `同一主题存在 ${compatibleGroup.length} 条不同表述，建议保留最新值或融合补充后去重。`,
      sourceIds: compatibleGroup.map((g) => asString(g.id)),
      sourcePreviews: previews,
      targetScope: (asString(newest.scope) as MemoryDreamProposal["targetScope"]) || "user",
      ...(newest.bot_id ? { targetBotId: asString(newest.bot_id) } : {}),
      targetKey: asString(newest.key),
      targetValue: allSame ? asString(newest.value) : uniqueValues.slice(0, 3).join("；"),
    });
    for (const g of compatibleGroup) usedIds.add(asString(g.id));
  }

  // 2) 不同 Key 但内容高度相似（>= 0.72 Jaccard）
  const remaining = rows.filter((r) => !usedIds.has(asString(r.id)));
  for (let i = 0; i < remaining.length; i += 1) {
    const a = remaining[i]!;
    const aId = asString(a.id);
    if (usedIds.has(aId)) continue;
    for (let j = i + 1; j < remaining.length; j += 1) {
      const b = remaining[j]!;
      const bId = asString(b.id);
      if (usedIds.has(bId) || !memoryScopeIdentity(a) || memoryScopeIdentity(a)!==memoryScopeIdentity(b)) continue;
      if (!hasCompatibleQualifiers(asString(a.value), asString(b.value))) continue;
      const sim = jaccardSimilarity(asString(a.value), asString(b.value));
      if (sim >= 0.72) {
        const keepLonger = asString(a.value).length >= asString(b.value).length ? a : b;
        addProposal({
          kind: "merge",
          title: `合并相似记忆「${asString(keepLonger.key)}」`,
          reason: `两条记忆正文相似度约 ${Math.round(sim * 100)}%，合并后可减少上下文冗余。`,
          sourceIds: [aId, bId],
          sourcePreviews: [a, b].map((g) => ({
            id: asString(g.id),
            key: asString(g.key),
            value: asString(g.value).slice(0, 220),
            scope: asString(g.scope),
            updatedAt: asNumber(g.updated_at),
          })),
          targetScope: (asString(keepLonger.scope) as MemoryDreamProposal["targetScope"]) || "user",
          ...(keepLonger.bot_id ? { targetBotId: asString(keepLonger.bot_id) } : {}),
          targetKey: asString(keepLonger.key),
          targetValue: asString(keepLonger.value),
        });
        usedIds.add(aId);
        usedIds.add(bId);
        break;
      }
    }
  }

  // 3) 疑似过期临时待办（超过 14 天且含强时效词）
  const fourteenDaysMs = 14 * 24 * 60 * 60 * 1000;
  for (const r of rows) {
    const id = asString(r.id);
    if (usedIds.has(id)) continue;
    if (isKeepWhenUnused({ category: asString(r.category), scope: asString(r.scope), key: asString(r.key), value: asString(r.value) })) continue;
    const age = now - asNumber(r.updated_at, now);
    if (age < fourteenDaysMs) continue;
    const text = `${asString(r.key)} ${asString(r.value)}`;
    if (!EPHEMERAL_MEMORY_RE.test(text)) continue;
    addProposal({
      kind: "expire",
      title: `清理可能已过期的临时记忆「${asString(r.key)}」`,
      reason: `该条目包含强时效词且已超过 ${Math.floor(age / (24 * 3600_000))} 天未更新，建议归档清理。`,
      sourceIds: [id],
      sourcePreviews: [{
        id,
        key: asString(r.key),
        value: asString(r.value).slice(0, 220),
        scope: asString(r.scope),
        updatedAt: asNumber(r.updated_at),
      }],
      targetScope: (asString(r.scope) as MemoryDreamProposal["targetScope"]) || "user",
      ...(r.bot_id ? { targetBotId: asString(r.bot_id) } : {}),
      targetKey: asString(r.key),
      targetValue: "",
    });
  }

  return { created, totalPending: listMemoryDreams(host, "pending").length };
}

export function resolveMemoryDream(
  host: MemoryDreamHost,
  proposalId: string,
  decision: "accept" | "reject",
  editedValue?: string,
): Response {
  const row = host.one<Row>("SELECT * FROM memory_dream_proposals WHERE id = ?", proposalId);
  if (!row) return jsonResponse({ error: "记忆整理卡片不存在", code: "DREAM_NOT_FOUND" }, 404);
  const proposal = dreamFromRow(row);
  if (proposal.status !== "pending") return jsonResponse({ ok: true, proposal });

  const now = Date.now();
  if(decision==="accept"){
    const sources=proposal.sourceIds.map(id=>memoryById({one:host.one},id));
    if(!sources.length||sources.some(m=>!m||m.status!=="accepted"||m.archivedAt)||sources.some(m=>!sameMemoryOwner(sources[0]!,m!)))return jsonResponse({error:"记忆来源已变化或跨越作用域，请拒绝旧整理卡并重新扫描",code:"MEMORY_SCOPE_CONFLICT"},409);
  }
  if (decision === "accept") {
    if (proposal.kind === "expire") {
      for (const sid of proposal.sourceIds) {
        const mem = memoryById({ one: host.one }, sid);
        if (mem) bumpMemoryVersionFor({ sql: host.sql }, mem);
        deleteMemorySearchIndex(host.sql, sid);
        host.sql.exec("DELETE FROM memories WHERE id = ?", sid);
        host.publish("memory.deleted", { memoryId: sid });
      }
    } else if (proposal.sourceIds.length > 0) {
      const keepId = proposal.sourceIds[0]!;
      const finalValue = (typeof editedValue === "string" && editedValue.trim() ? editedValue.trim() : proposal.targetValue).slice(0, 4000);
      host.sql.exec("UPDATE memories SET key = ?, value = ?, updated_at = ? WHERE id = ?", proposal.targetKey, finalValue, now, keepId);
      const keptMem = memoryById({ one: host.one }, keepId);
      if (keptMem) {
        syncMemorySearchIndex(host.sql, {
          id: keptMem.id,
          key: keptMem.key,
          value: keptMem.value,
          tags: keptMem.tags,
          status: keptMem.status,
        }, now);
        bumpMemoryVersionFor({ sql: host.sql }, keptMem);
        host.publish("memory.upsert", { memory: keptMem });
      }
      for (const dropId of proposal.sourceIds.slice(1)) {
        const droppedMem = memoryById({ one: host.one }, dropId);
        if (droppedMem) bumpMemoryVersionFor({ sql: host.sql }, droppedMem);
        deleteMemorySearchIndex(host.sql, dropId);
        host.sql.exec("DELETE FROM memories WHERE id = ?", dropId);
        host.publish("memory.deleted", { memoryId: dropId });
      }
    }
  }
  const nextStatus = decision === "accept" ? "accepted" : "rejected";
  host.sql.exec(
    "UPDATE memory_dream_proposals SET status = ?, resolved_at = ? WHERE id = ?",
    nextStatus,
    now,
    proposalId,
  );
  const updated = dreamFromRow(host.one<Row>("SELECT * FROM memory_dream_proposals WHERE id = ?", proposalId)!);
  return jsonResponse({ ok: true, proposal: updated });
}
