import { memoryOrigin, sameMemoryOwner, memoryScopeIdentity } from "./memory-scope.ts";
import type { GoalInfo, MemoryInfo, RoomInfo, ServerEvent } from "../../../packages/protocol/src/index.ts";
import { asString, jsonResponse, type Row } from "./do-utils.ts";
import { deleteMemorySearchIndex, syncMemorySearchIndex } from "./memory-index.ts";
import { type MemoryQueryHost, bumpMemoryVersionFor, memoryById } from "./memory-queries.ts";

export interface MemoryCommandHost extends MemoryQueryHost {
  room(roomId: string): RoomInfo | undefined;
  defaultBotId(): string | undefined;
  runTx<T>(fn: () => T): T;
  publish(kind: ServerEvent["kind"], payload: Record<string, unknown>): void;
}

/** 目标完成时写入线程级结果记忆；同 source_ref 只保留一条。 */
export function upsertGoalMemory(host: MemoryCommandHost, goal: GoalInfo): void {
  const now = Date.now();
  const thread = host.thread(goal.threadId);
  const ownerBotId = thread?.botId ?? goal.botId;
  if (!ownerBotId) return;
  const value = `目标「${goal.title}」已完成。验收条件：${goal.acceptance}。结果摘要：${goal.steps.map((step) => step.result ?? "").join("；").slice(0, 1200)}`;
  const existing = host.one<Row>("SELECT * FROM memories WHERE source = 'goal' AND source_ref = ?", goal.id);
  if (existing) {
    const existingId = asString(existing.id);
    host.runTx(() => {
      host.sql.exec("UPDATE memories SET value = ?, updated_at = ? WHERE id = ?", value, now, existingId);
      syncMemorySearchIndex(host.sql, {
        id: existingId,
        key: asString(existing.key),
        value,
        tags: asString(existing.tags, "[]"),
        status: asString(existing.status, "accepted"),
      }, now);
    });
    const memory = memoryById(host, existingId);
    if (memory) host.publish("memory.upsert", { memory });
    return;
  }
  const id = crypto.randomUUID();
  const titleKey = goal.title.slice(0, 100);
  const tagsJson = JSON.stringify(["goal", "completed"]);
  host.runTx(() => {
    host.sql.exec(
      `INSERT INTO memories(id, bot_id, scope, thread_id, key, value, source, source_ref, confidence, tags, created_at, updated_at)
       VALUES (?, ?, 'thread', ?, ?, ?, 'goal', ?, 0.9, ?, ?, ?)`,
      id,
      ownerBotId,
      goal.threadId,
      titleKey,
      value,
      goal.id,
      tagsJson,
      now,
      now,
    );
    syncMemorySearchIndex(host.sql, { id, key: titleKey, value, tags: tagsJson, status: "accepted" }, now);
  });
  const memory = memoryById(host, id);
  if (memory) host.publish("memory.upsert", { memory });
}

export function createMemory(host: MemoryCommandHost, body: unknown): Response {
  try {
    const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
    if (record.scope !== undefined && record.scope !== "user" && record.scope !== "global" && record.scope !== "thread" && record.scope !== "room") {
      return jsonResponse({ error: "记忆范围只支持 user、global、thread 或 room" }, 400);
    }
    const scope: MemoryInfo["scope"] = record.scope === "user"
      ? "user"
      : record.scope === "thread"
        ? "thread"
        : record.scope === "room"
          ? "room"
          : "global";
    const requestedThreadId=asString(record.threadId);
    const sourceOrigin=requestedThreadId?memoryOrigin(host.thread,requestedThreadId):undefined;
    if(requestedThreadId&&!sourceOrigin)return jsonResponse({error:"记忆来源会话不存在或归属无效",code:"INVALID_SCOPE"},400);
    if((sourceOrigin?.roomId || record.roomId) && (scope==="user"||scope==="global"))return jsonResponse({error:"群聊来源不能写入个人或全体共享记忆",code:"MEMORY_SCOPE_CONFLICT"},409);
    if(scope==="room" && sourceOrigin && (!sourceOrigin.roomId || (record.roomId && sourceOrigin.roomId!==record.roomId)))return jsonResponse({error:"会话和目标房间归属不一致",code:"MEMORY_SCOPE_CONFLICT"},409);
    let botId: string | undefined;
    let threadId: string | undefined;
    let roomId: string | undefined;
    let proposedByBotId: string | undefined;
    if (scope === "room") {
      // 团队事实初始必须是 proposed；只有显式确认接口才能变为 accepted。
      const scopedThreadId = asString(record.threadId);
      const scopedRoomId = asString(record.roomId);
      const thread = scopedThreadId ? host.thread(scopedThreadId) : undefined;
      if (scopedThreadId && !thread) return jsonResponse({ error: "团队事实绑定的会话不存在" }, 404);
      roomId = sourceOrigin?.roomId ?? scopedRoomId;
      if (!roomId) return jsonResponse({ error: "团队事实必须绑定房间" }, 400);
      const room = host.room(roomId);
      if (!room) return jsonResponse({ error: "团队事实绑定的房间不存在" }, 404);
      threadId = thread?.id ?? room.threadId;
      const proposedRaw = record.botId === undefined ? room.coordinatorBotId : asString(record.botId);
      if (!host.botById(proposedRaw)) return jsonResponse({ error: "提议团队事实的机器人不存在" }, 404);
      if (!host.isRoomMember(roomId, proposedRaw)) {
        return jsonResponse({ error: "提议团队事实的机器人不在房间成员中", code: "ROOM_MEMBER_REMOVED" }, 409);
      }
      botId = proposedRaw;
      proposedByBotId = proposedRaw;
    } else if (scope === "thread") {
      threadId = asString(record.threadId);
      const thread = threadId ? host.thread(threadId) : undefined;
      if (!thread) return jsonResponse({ error: "线程记忆必须绑定有效会话" }, 404);
      // 线程记忆的 bot 只能由线程解析；外部 botId 不得覆盖或伪造归属。
      if (record.botId !== undefined && record.botId !== thread.botId) {
        return jsonResponse({ error: "线程记忆的机器人归属由会话决定，不能覆盖" }, 400);
      }
      botId = thread.botId;
      if (!host.botById(botId)) return jsonResponse({ error: "会话绑定的机器人不存在，拒绝写入记忆" }, 409);
    } else {
      // global 记忆仍属于某个 bot。优先用当前会话解析 bot，避免前端 bot 状态过期时写错归属。
      const scopedThreadId = asString(record.threadId);
      if (scopedThreadId) {
        const thread = host.thread(scopedThreadId);
        if (!thread) return jsonResponse({ error: "记忆绑定的会话不存在" }, 404);
        if (record.botId !== undefined && record.botId !== thread.botId) {
          return jsonResponse({ error: "记忆的机器人归属与会话不一致，不能覆盖" }, 400);
        }
        botId = thread.botId;
        if (!host.botById(botId)) return jsonResponse({ error: "会话绑定的机器人不存在，拒绝写入记忆" }, 409);
      } else if (record.botId !== undefined) {
        if (typeof record.botId !== "string" || !record.botId) {
          return jsonResponse({ error: "记忆的机器人 ID 无效" }, 400);
        }
        if (!host.botById(record.botId)) return jsonResponse({ error: "记忆绑定的机器人不存在" }, 404);
        botId = record.botId;
      } else {
        botId = host.defaultBotId();
      }
      if (!botId) return jsonResponse({ error: "没有可用的默认机器人，无法写入记忆" }, 409);
    }
    const key = asString(record.key).trim();
    const value = asString(record.value).trim();
    if (!key || key.length > 100) return jsonResponse({ error: "记忆标题必须为 1–100 字" }, 400);
    if (!value || value.length > 4000) return jsonResponse({ error: "记忆内容必须为 1–4000 字" }, 400);
    const tags = Array.isArray(record.tags) ? record.tags.filter((item): item is string => typeof item === "string").slice(0, 20) : [];
    const confidence = typeof record.confidence === "number" && Number.isFinite(record.confidence)
      ? Math.min(1, Math.max(0, record.confidence)) : 1;
    const now = Date.now();
    const id = crypto.randomUUID();
    const owner=memoryScopeIdentity({scope,bot_id:botId,room_id:roomId,thread_id:threadId});
    const same=host.query<Row>("SELECT * FROM memories WHERE LOWER(TRIM(key))=LOWER(TRIM(?)) AND status IN ('accepted','proposed') AND archived_at IS NULL",key).filter(row=>memoryScopeIdentity(row)===owner);
    const exact=same.find(row=>row.value===value);
    if(exact)return jsonResponse({memory:memoryById(host,asString(exact.id)),duplicate:true},200);
    const conflict=same.find(row=>row.status==="accepted");
    if(same.some(row=>row.status==="proposed"))return jsonResponse({error:"同范围已有待确认的同名记忆，请先处理冲突",code:"MEMORY_KEY_PENDING_CONFLICT"},409);
    const status:MemoryInfo["status"]=conflict?"proposed":"accepted";
    host.runTx(() => {
      host.sql.exec(
        `INSERT INTO memories(id, bot_id, scope, thread_id, room_id, status, proposed_by_bot_id, key, value, source, source_ref, confidence, tags, supersedes_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        botId,
        scope,
        threadId ?? null,
        roomId ?? null,
        status,
        proposedByBotId ?? null,
        key,
        value,
        asString(record.source, scope === "room" ? "room_proposal" : "manual"),
        record.sourceRef ? asString(record.sourceRef) : null,
        confidence,
        JSON.stringify(tags),
        conflict?.id ?? null,
        now,
        now,
      );
      syncMemorySearchIndex(host.sql, { id, key, value, tags, status }, now);
    });
    const memory = memoryById(host, id)!;
    if (status === "accepted") {
      bumpMemoryVersionFor(host, memory);
    }
    host.publish("memory.upsert", { memory });
    return jsonResponse({ memory }, 201);
  } catch (error) {
    return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400);
  }
}

/** 用户显式确认或拒绝任意范围的记忆提议；proposed 之外的状态不允许被改写。 */
export function decideMemory(host: MemoryCommandHost, memoryId: string, body: unknown): Response {
  const memory = memoryById(host, memoryId);
  if (!memory) return jsonResponse({ error: "记忆不存在" }, 404);
  const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const decision = record.decision;
  if (decision !== "accept" && decision !== "reject") {
    return jsonResponse({ error: "确认决定必须是 accept 或 reject", code: "INVALID_DECISION" }, 400);
  }
  if (memory.archivedAt)return jsonResponse({error:"已隔离的旧记忆需要在正确范围重新创建",code:"MEMORY_SCOPE_CONFLICT"},409);
  if (memory.status !== "proposed") {
    return jsonResponse({ error: "该记忆提议已经处理过", code: "DECISION_CONFLICT", memory }, 409);
  }
  const now = Date.now();
  const nextStatus = decision === "accept" ? "accepted" : "rejected";
  const supersedeTargetId = decision === "accept" ? memory.supersedesId : undefined;
  if(supersedeTargetId){const target=memoryById(host,supersedeTargetId);if(!target||!sameMemoryOwner(memory,target)||target.status!=="accepted")return jsonResponse({error:"冲突目标已变化或跨作用域，拒绝覆盖",code:"MEMORY_SCOPE_CONFLICT"},409);}
  let supersededOldId: string | undefined;
  host.runTx(() => {
    if (supersedeTargetId) {
      const targetRow = host.one<Row>("SELECT * FROM memories WHERE id = ? AND status = 'accepted'", supersedeTargetId);
      if (targetRow) {
        const res = host.sql.exec(
          "UPDATE memories SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ? AND status = 'accepted'",
          memoryId,
          now,
          supersedeTargetId,
        );
        if (res.rowsWritten > 0) {
          supersededOldId = supersedeTargetId;
          syncMemorySearchIndex(host.sql, {
            id: supersedeTargetId,
            key: asString(targetRow.key),
            value: asString(targetRow.value),
            tags: asString(targetRow.tags, "[]"),
            status: "superseded",
          }, now);
        }
      }
    }
    host.sql.exec(
      "UPDATE memories SET status = ?, confirmed_by = ?, confirmed_at = ?, updated_at = ? WHERE id = ? AND status = 'proposed'",
      nextStatus,
      asString(record.confirmedBy, "user").slice(0, 100),
      now,
      now,
      memoryId,
    );
    syncMemorySearchIndex(host.sql, { id: memoryId, key: memory.key, value: memory.value, tags: memory.tags, status: nextStatus }, now);
    if (decision === "accept") {
      bumpMemoryVersionFor(host, { ...memory, status: "accepted" });
    }
  });
  if (supersededOldId) {
    const oldMem = memoryById(host, supersededOldId);
    if (oldMem) host.publish("memory.upsert", { memory: oldMem });
  }
  const updated = memoryById(host, memoryId)!;
  host.publish("memory.upsert", { memory: updated });
  return jsonResponse({ memory: updated, ...(supersededOldId ? { supersededId: supersededOldId } : {}) });
}

export function updateMemory(host: MemoryCommandHost, memoryId: string, body: unknown): Response {
  const memory = memoryById(host, memoryId);
  if (!memory) return jsonResponse({ error: "记忆不存在" }, 404);
  // 已替代的历史记录是只读证据链；前端已隐藏编辑，服务端仍须 fail-closed。
  if (memory.status === "superseded") {
    return jsonResponse({ error: "已替代的历史记忆只读，不可修改", code: "MEMORY_SUPERSEDED_READONLY", memory }, 409);
  }
  const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
  // 记忆归属（bot/scope/thread/room/status）是写入时的事实，管理接口只能改内容，不能借 PATCH 迁移归属。
  if (record.botId !== undefined || record.scope !== undefined || record.threadId !== undefined
    || record.roomId !== undefined || record.status !== undefined) {
    return jsonResponse({ error: "记忆的机器人、范围、房间和状态归属不可修改" }, 400);
  }
  const key = record.key === undefined ? memory.key : asString(record.key).trim();
  const value = record.value === undefined ? memory.value : asString(record.value).trim();
  if (!key || key.length > 100) return jsonResponse({ error: "记忆标题必须为 1–100 字" }, 400);
  if (!value || value.length > 4000) return jsonResponse({ error: "记忆内容必须为 1–4000 字" }, 400);
  const tags = Array.isArray(record.tags) ? record.tags.filter((item): item is string => typeof item === "string").slice(0, 20) : memory.tags;
  const confidence = typeof record.confidence === "number" && Number.isFinite(record.confidence)
    ? Math.min(1, Math.max(0, record.confidence)) : memory.confidence;
  const now = Date.now();
  host.runTx(() => {
    host.sql.exec(
      "UPDATE memories SET key = ?, value = ?, tags = ?, confidence = ?, updated_at = ? WHERE id = ?",
      key,
      value,
      JSON.stringify(tags),
      confidence,
      now,
      memoryId,
    );
    syncMemorySearchIndex(host.sql, { id: memoryId, key, value, tags, status: memory.status }, now);
    // accepted 记忆的内容变化必须让已注入旧内容的引擎会话失效。
    bumpMemoryVersionFor(host, memory);
  });
  const updated = memoryById(host, memoryId)!;
  host.publish("memory.upsert", { memory: updated });
  return jsonResponse({ memory: updated });
}

export function deleteMemory(host: MemoryCommandHost, memoryId: string): Response {
  const memory = memoryById(host, memoryId);
  if (!memory) return jsonResponse({ error: "记忆不存在" }, 404);
  host.runTx(() => {
    // 只有 accepted 删除会改变注入内容；proposed/rejected/superseded 删除不轮换会话。
    bumpMemoryVersionFor(host, memory);
    deleteMemorySearchIndex(host.sql, memoryId);
    host.sql.exec("DELETE FROM memories WHERE id = ?", memoryId);
  });
  host.publish("memory.deleted", { memoryId });
  return jsonResponse({ ok: true });
}

/**
 * C1：同 key 替代。旧版保留为 superseded 历史，新版成为唯一 accepted；
 * 跨 key 必须走「新建 + 删除」，避免与同 key 冲突校验语义打架。
 */
export function supersedeMemory(host: MemoryCommandHost, memoryId: string, body: unknown): Response {
  const memory = memoryById(host, memoryId);
  if (!memory) return jsonResponse({ error: "记忆不存在" }, 404);
  if (memory.status !== "accepted") {
    return jsonResponse({ error: "只有已采纳记忆可以替代", code: "MEMORY_NOT_ACCEPTED", memory }, 409);
  }
  const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
  if (record.key !== undefined) {
    const key = asString(record.key).trim();
    if (key !== memory.key) {
      return jsonResponse({ error: "替代必须保持同一 key；跨 key 请新建后再删除旧记忆", code: "SUPERSEDE_KEY_MISMATCH" }, 400);
    }
  }
  const value = record.value === undefined ? "" : asString(record.value).trim();
  if (!value || value.length > 4000) {
    return jsonResponse({ error: "替代内容必须为 1–4000 字" }, 400);
  }
  const tags = Array.isArray(record.tags)
    ? record.tags.filter((item): item is string => typeof item === "string").slice(0, 20)
    : memory.tags;
  const confidence = typeof record.confidence === "number" && Number.isFinite(record.confidence)
    ? Math.min(1, Math.max(0, record.confidence)) : memory.confidence;
  const newId = crypto.randomUUID();
  const now = Date.now();
  host.runTx(() => {
    host.sql.exec(
      "UPDATE memories SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ? AND status = 'accepted'",
      newId,
      now,
      memoryId,
    );
    syncMemorySearchIndex(host.sql, { id: memoryId, key: memory.key, value: memory.value, tags: memory.tags, status: "superseded" }, now);
    host.sql.exec(
      `INSERT INTO memories(id, bot_id, scope, thread_id, room_id, status, key, value, source, source_ref,
         confidence, tags, supersedes_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'accepted', ?, ?, 'manual', ?, ?, ?, ?, ?, ?)`,
      newId,
      memory.botId,
      memory.scope,
      memory.threadId ?? null,
      memory.roomId ?? null,
      memory.key,
      value,
      memoryId,
      confidence,
      JSON.stringify(tags),
      memoryId,
      now,
      now,
    );
    syncMemorySearchIndex(host.sql, { id: newId, key: memory.key, value, tags, status: "accepted" }, now);
    // 状态切换、新行写入与版本递增必须同事务提交。
    bumpMemoryVersionFor(host, memory);
  });
  const created = memoryById(host, newId);
  const superseded = memoryById(host, memoryId);
  if (!created || !superseded) {
    return jsonResponse({ error: "替代结果写入失败", code: "SUPERSEDE_FAILED" }, 500);
  }
  host.publish("memory.upsert", { memory: superseded });
  host.publish("memory.upsert", { memory: created });
  return jsonResponse({ memory: created, superseded }, 201);
}
