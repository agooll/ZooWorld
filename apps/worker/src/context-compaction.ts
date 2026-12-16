import type { CloudToDaemon, DaemonStatus, MemoryInfo, ThreadCompactionInfo, ThreadInfo } from "../../../packages/protocol/src/index.ts";
import { asNumber, asString, type Row } from "./do-utils.ts";
import { awaitAutonomyWait, type AutonomyWaits, type ContextCompactResult } from "./autonomy-waits.ts";
import { readThreadTodos } from "./autonomy-service.ts";
import {
  enqueueUserCorrectionExtractionIfApplicable,
  enqueueUserProfileExtractionIfApplicable,
  processMemoryExtractionJobs,
} from "./memory-extractor.ts";
import { memoriesForThread } from "./memory-queries.ts";
import type { BotInfo } from "../../../packages/protocol/src/index.ts";

export interface CompactionHost {
  sql: SqlStorage;
  query<T extends Row>(text: string, ...values: unknown[]): T[];
  one<T extends Row>(text: string, ...values: unknown[]): T | undefined;
  runTx<T>(fn: () => T): T;
  publish(kind: import("../../../packages/protocol/src/index.ts").ServerEvent["kind"], payload: Record<string, unknown>, persist?: boolean): void;
  thread(id: string): ThreadInfo | undefined;
  botById(id: string): BotInfo | undefined;
  room(id: string): import("../../../packages/protocol/src/index.ts").RoomInfo | undefined;
  daemonStatus(): DaemonStatus;
  sendToDaemon(message: CloudToDaemon, target?: number | { daemonId?: string; connectionEpoch?: number }): boolean;
  autonomyWaits: AutonomyWaits;
  scheduleAlarm(): Promise<void>;
}

export function shouldProactivelyCompact(usedTokens: number, contextWindow: number): boolean {
  if (usedTokens <= 0 || contextWindow <= 0) return false;
  const threshold = Math.min(Math.floor(contextWindow * 0.75), 160_000);
  return usedTokens >= threshold;
}

const PROHIBITION_LINE_RE = /(不要|禁止|绝不|切勿|千万别|严禁|别给我|别用|never\b|do not\b|don't\b|must not\b)/i;

export function extractRetainedProhibitions(messages: Array<{ role: string; text: string }>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of messages) {
    if (m.role !== "user" || !m.text) continue;
    for (const rawSentence of m.text.split(/[\r\n。！？!?;；]+/)) {
      const sentence = rawSentence.trim();
      if (sentence.length < 4 || sentence.length > 200) continue;
      if (!PROHIBITION_LINE_RE.test(sentence)) continue;
      if (!seen.has(sentence)) {
        seen.add(sentence);
        out.push(sentence);
      }
    }
  }
  return out.slice(-12);
}

export function extractSuccessfulWrites(query: CompactionHost["query"], threadId: string): string[] {
  const rows = query<Row>(
    "SELECT tools FROM messages WHERE thread_id = ? AND role = 'assistant' ORDER BY created_at DESC LIMIT 40",
    threadId,
  );
  const items: string[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    if (!r.tools) continue;
    try {
      const tools = JSON.parse(asString(r.tools, "[]")) as Array<{ status?: string; kind?: string; title?: string; input?: string }>;
      if (!Array.isArray(tools)) continue;
      for (const t of tools) {
        if (t?.status !== "completed") continue;
        const kind = String(t.kind ?? "").toLowerCase();
        const title = String(t.title ?? "");
        const input = String(t.input ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
        if (["write", "edit", "write_file", "edit_file", "bash", "powershell", "create_bot", "delete_bot", "manage_room"].includes(kind)
          || /(?:write|edit|patch|create|commit|mkdir)/i.test(title)) {
          const entry = `${title}${input ? ` (${input})` : ""}`.slice(0, 140);
          if (!seen.has(entry)) {
            seen.add(entry);
            items.push(entry);
          }
        }
      }
    } catch {
      // ignore malformed tools
    }
  }
  return items.slice(0, 16);
}

export function extractWorkingSet(one: CompactionHost["one"], query: CompactionHost["query"], threadId: string): string[] {
  const notes: string[] = [];
  const todos = readThreadTodos(one, threadId);
  const unfinished = todos.items.filter((i) => i.status === "pending" || i.status === "in_progress");
  if (unfinished.length > 0) {
    notes.push(`待推进清单 (${unfinished.length} 项): ${unfinished.slice(0, 5).map((i) => i.text).join("；")}`);
  }
  const cbs = query<Row>("SELECT reason FROM check_backs WHERE thread_id = ? AND status = 'pending' LIMIT 4", threadId);
  if (cbs.length > 0) {
    notes.push(`预约回查: ${cbs.map((r) => asString(r.reason)).join("；")}`);
  }
  const waits = query<Row>("SELECT kind FROM condition_waits WHERE thread_id = ? AND status = 'waiting' LIMIT 4", threadId);
  if (waits.length > 0) {
    notes.push(`条件监听: ${waits.map((r) => asString(r.kind)).join(", ")}`);
  }
  return notes;
}

export function buildIncrementalMemoryDeltaBlock(
  host: {
    query<T extends Row>(sql: string, ...args: unknown[]): T[];
    one<T extends Row>(sql: string, ...args: unknown[]): T | undefined;
    thread(id: string): ThreadInfo | undefined;
    memoriesForThread(threadId: string, executingBotId?: string): MemoryInfo[];
  },
  thread: ThreadInfo,
  botId: string,
  lastSyncedAt: number,
): string {
  if (!lastSyncedAt || lastSyncedAt <= 0) return "";
  const visible = host.memoriesForThread(thread.id, botId);
  const changed = visible.filter((m) => m.updatedAt > lastSyncedAt);
  const recentlyClosed = host.query<Row>(
    `SELECT key, status, archived_at FROM memories
     WHERE updated_at > ? AND (status IN ('superseded','rejected') OR archived_at IS NOT NULL)
       AND (scope = 'user' OR bot_id = ? OR thread_id = ? OR room_id = ?)
     ORDER BY updated_at DESC LIMIT 8`,
    lastSyncedAt,
    botId,
    thread.id,
    thread.roomId ?? "",
  );
  if (changed.length === 0 && recentlyClosed.length === 0) return "";
  const lines: string[] = ["[记忆增量同步（仅同步上次对话后新增/变更条目，旧记忆已失效请勿沿用）]"];
  for (const m of changed.slice(0, 8)) {
    lines.push(`+ [${m.scope}] ${m.key}：${m.value.slice(0, 180)}`);
  }
  for (const r of recentlyClosed) {
    lines.push(`- [已失效/${asString(r.status)}] ${asString(r.key)}`);
  }
  return lines.join("\n").slice(0, 1500);
}

export function compactionFromRow(row: Row): ThreadCompactionInfo {
  return {
    id: asString(row.id),
    threadId: asString(row.thread_id),
    botId: asString(row.bot_id),
    summary: asString(row.summary),
    ...(row.first_kept_message_id ? { firstKeptMessageId: asString(row.first_kept_message_id) } : {}),
    ...(row.tokens_before !== null && row.tokens_before !== undefined ? { tokensBefore: asNumber(row.tokens_before) } : {}),
    ...(row.tokens_after !== null && row.tokens_after !== undefined ? { tokensAfter: asNumber(row.tokens_after) } : {}),
    trigger: (asString(row.trigger, "manual") as ThreadCompactionInfo["trigger"]),
    createdAt: asNumber(row.created_at),
  };
}

export function latestCompactionForThread(one: CompactionHost["one"], threadId: string): ThreadCompactionInfo | undefined {
  const row = one<Row>("SELECT * FROM thread_compactions WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1", threadId);
  return row ? compactionFromRow(row) : undefined;
}

export function listThreadCompactions(
  query: (sql: string, ...args: unknown[]) => Row[],
  threadId: string,
): ThreadCompactionInfo[] {
  return query(
    "SELECT * FROM thread_compactions WHERE thread_id = ? ORDER BY created_at DESC LIMIT 20",
    threadId,
  ).map(compactionFromRow);
}

export async function compactThreadContext(
  host: CompactionHost,
  threadId: string,
  trigger: "proactive" | "manual" | "overflow" = "manual",
): Promise<{ ok: true; compaction: ThreadCompactionInfo; keptMessages: number } | { ok: false; error: string }> {
  const thread = host.thread(threadId);
  if (!thread) return { ok: false, error: "会话不存在" };

  const allMsgs = host.query<Row>(
    "SELECT id, role, text, created_at FROM messages WHERE thread_id = ? ORDER BY created_at ASC, id ASC",
    threadId,
  );
  if (allMsgs.length < 4 && trigger === "proactive") {
    return { ok: false, error: "当前消息轮数过少，暂无需压缩" };
  }

  // 保留最近 2 轮完整对话（最多最后 4 条消息）不进摘要，确保衔接上下文零损失
  const keepCount = Math.min(4, Math.max(2, Math.floor(allMsgs.length / 3)));
  const splitIdx = Math.max(0, allMsgs.length - keepCount);
  const toCompact = allMsgs.slice(0, splitIdx);
  const firstKept = allMsgs[splitIdx];
  const firstKeptMessageId = firstKept ? asString(firstKept.id) : undefined;

  const compactMsgs = (toCompact.length > 0 ? toCompact : allMsgs).map((r) => ({
    id: asString(r.id),
    role: asString(r.role),
    text: asString(r.text),
    createdAt: asNumber(r.created_at),
  }));

  // Pre-compaction memory flush：丢弃原文前提取高价值纠正与画像信息
  const extractorHost = {
    sql: host.sql,
    query: host.query,
    one: host.one,
    runTx: host.runTx,
    publish: (k: import("../../../packages/protocol/src/index.ts").ServerEvent["kind"], p: Record<string, unknown>) => host.publish(k, p),
    thread: host.thread,
    botById: host.botById,
    room: host.room,
    scheduleAlarm: host.scheduleAlarm,
  };
  for (const m of compactMsgs.slice(-12)) {
    if (m.role !== "user" || !m.text.trim()) continue;
    enqueueUserCorrectionExtractionIfApplicable(extractorHost, {
      sourceEventId: `precompact_corr:${m.id}`,
      threadId,
      botId: thread.botId,
      userText: m.text,
    });
    enqueueUserProfileExtractionIfApplicable(extractorHost, {
      sourceEventId: `precompact_prof:${m.id}`,
      threadId,
      botId: thread.botId,
      userText: m.text,
    });
  }
  try { processMemoryExtractionJobs(extractorHost, { maxJobs: 6 }); } catch { /* best effort */ }

  const prohibitions = extractRetainedProhibitions(compactMsgs);
  const writes = extractSuccessfulWrites(host.query, threadId);
  const workingSet = extractWorkingSet(host.one, host.query, threadId);

  const tokensBefore = Math.ceil(compactMsgs.reduce((acc, m) => acc + m.text.length, 0) / 2.2);
  let llmStructured: Record<string, unknown> | undefined;
  let coreSummary = "";

  if (host.daemonStatus().online && compactMsgs.length > 0) {
    const transcript = compactMsgs
      .map((m) => `[${m.role === "user" ? "用户" : "助手"}] ${m.text.replace(/\s+/g, " ").trim().slice(0, 1200)}`)
      .join("\n")
      .slice(-42_000);
    const requestId = crypto.randomUUID();
    const res: ContextCompactResult = await awaitAutonomyWait(
      host.autonomyWaits.contextCompact,
      requestId,
      20_000,
      () => ({ ok: false, error: "压缩请求超时" }),
      () => host.sendToDaemon({
        type: "context.compact.request",
        requestId,
        prompt: transcript,
        model: thread.model,
      }),
    );
    if (res.ok && res.structured?.summary) {
      llmStructured = res.structured as unknown as Record<string, unknown>;
      coreSummary = res.structured.summary;
    }
  }

  if (!coreSummary) {
    // 确定性高保真降级摘要（每条消息保留 800 字，不再丢关键事实）
    coreSummary = compactMsgs
      .slice(-16)
      .map((m) => `· ${m.role === "user" ? "用户" : "助手"}：${m.text.replace(/\s+/g, " ").trim().slice(0, 800)}`)
      .join("\n");
  }

  // 反幻觉程序化硬追加证据块（绝不单靠 LLM 记忆）
  const sections: string[] = [coreSummary];
  if (prohibitions.length > 0) {
    sections.push(`【原文保留用户禁令/红线（逐字遵照）】\n${prohibitions.map((p) => `- ${p}`).join("\n")}`);
  }
  if (writes.length > 0) {
    sections.push(`【程序核验已成功修改/命令记录】\n${writes.map((w) => `- ${w}`).join("\n")}`);
  }
  if (workingSet.length > 0) {
    sections.push(`【当前工作集与活跃调度】\n${workingSet.map((w) => `- ${w}`).join("\n")}`);
  }
  const finalSummary = sections.join("\n\n").slice(0, 12_000);
  const tokensAfter = Math.ceil(finalSummary.length / 2.2);
  const id = crypto.randomUUID();
  const now = Date.now();

  host.sql.exec(
    `INSERT INTO thread_compactions(id, thread_id, bot_id, summary, structured_json, first_kept_message_id, tokens_before, tokens_after, trigger, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    threadId,
    thread.botId,
    finalSummary,
    llmStructured ? JSON.stringify(llmStructured) : null,
    firstKeptMessageId ?? null,
    tokensBefore,
    tokensAfter,
    trigger,
    now,
  );
  // 压缩完成后轮换引擎底层会话指针，让下一轮从高质量摘要+最近2轮原文重新起步
  host.sql.exec("UPDATE threads SET acp_session_id = NULL, updated_at = ? WHERE id = ?", now, threadId);
  host.sql.exec("DELETE FROM room_bot_sessions WHERE thread_id = ?", threadId);
  host.sql.exec("DELETE FROM room_bot_session_messages WHERE thread_id = ?", threadId);
  const updatedThread = host.thread(threadId);
  if (updatedThread) host.publish("thread.upsert", { thread: updatedThread });

  const compaction = compactionFromRow(host.one<Row>("SELECT * FROM thread_compactions WHERE id = ?", id)!);
  void memoriesForThread;
  return { ok: true, compaction, keptMessages: allMsgs.length - splitIdx };
}
