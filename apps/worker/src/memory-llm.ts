import { memoryOrigin, memoryScopeIdentity, isExplicitUserSharedStatement, SAFE_SHARED_MEMORY_SQL } from "./memory-scope.ts";
import type {
  CloudToDaemon,
  DaemonStatus,
  MemoryCategory,
  MemoryDreamIdea,
  MemoryDreamRunInfo,
  MemoryInfo,
  ServerEvent,
  ThreadInfo,
} from "../../../packages/protocol/src/index.ts";
import {
  classifyMemoryCategory,
  hasCompatibleQualifiers,
  isKeepWhenUnused,
  passesDreamGrounding,
  statedInConversation,
} from "./memory-gates.ts";
export {
  classifyMemoryCategory,
  hasCompatibleQualifiers,
  isKeepWhenUnused,
  passesDreamGrounding,
  statedInConversation,
} from "./memory-gates.ts";
import { asNumber, asString, type Row } from "./do-utils.ts";
import { awaitAutonomyWait, type AutonomyWaits, type MemoryDreamResult, type MemoryExtractResult } from "./autonomy-waits.ts";
import { listMemoryDreams, runMemoryDreamConsolidation } from "./memory-dream.ts";
import { syncMemorySearchIndex } from "./memory-index.ts";
import { bumpMemoryVersionFor, memoryById } from "./memory-queries.ts";

export interface MemoryLlmHost {
  sql: SqlStorage;
  query<T extends Row>(text: string, ...values: unknown[]): T[];
  one<T extends Row>(text: string, ...values: unknown[]): T | undefined;
  runTx<T>(fn: () => T): T;
  metaGet(key: string): unknown;
  metaSet(key: string, value: unknown): void;
  publish(kind: ServerEvent["kind"], payload: Record<string, unknown>, persist?: boolean): void;
  thread(id: string): ThreadInfo | undefined;
  daemonStatus(): DaemonStatus;
  sendToDaemon(message: CloudToDaemon): boolean;
  autonomyWaits: AutonomyWaits;
  scheduleAlarm(): Promise<void>;
}

interface BufferedTurn {
  threadId: string;
  botId: string;
  roomId?: string;
  userText: string;
  assistantText: string;
  createdAt: number;
}

const LLM_BUFFER_META_KEY = "memory_llm_buffer_v1";
const LAST_DREAM_RUN_META_KEY = "memory_last_dream_run_at";

export function bufferTurnForLlmMemoryCapture(
  host: Pick<MemoryLlmHost, "metaGet" | "metaSet" | "scheduleAlarm">,
  item: BufferedTurn,
): number {
  if (!item.userText.trim() || item.userText.trim().length < 6) return 0;
  const raw = host.metaGet(LLM_BUFFER_META_KEY);
  const queue = Array.isArray(raw) ? (raw as BufferedTurn[]).slice(-20) : [];
  queue.push({
    threadId: item.threadId,
    botId: item.botId,
    ...(item.roomId ? { roomId: item.roomId } : {}),
    userText: item.userText.slice(0, 1200),
    assistantText: item.assistantText.slice(0, 600),
    createdAt: item.createdAt,
  });
  host.metaSet(LLM_BUFFER_META_KEY, queue);
  return queue.length;
}

// Only unambiguous personal statements/preferences may become cross-bot user memory.
function isExplicitSharedPreference(quote:string,category:MemoryCategory):boolean{
  return (category==="about_you"||category==="prohibition"||category==="fact") && isExplicitUserSharedStatement(quote);
}

function saveGroundedMemory(host:MemoryLlmHost,input:{scope:MemoryInfo["scope"];botId:string;threadId:string;roomId?:string;key:string;value:string;category:MemoryCategory;quote:string;expiresAt:number|null;source:string;now:number}):boolean{
  const owner=memoryScopeIdentity({scope:input.scope,bot_id:input.botId,thread_id:input.threadId,room_id:input.roomId});
  if(!owner)return false;
  const rows=host.query<Row>("SELECT * FROM memories WHERE LOWER(TRIM(key))=LOWER(TRIM(?)) AND status IN ('accepted','proposed','rejected') AND archived_at IS NULL",input.key).filter(row=>memoryScopeIdentity(row)===owner);
  if(rows.some(row=>asString(row.value).trim()===input.value)||rows.some(row=>row.status==="proposed"))return false;
  const conflict=rows.find(row=>row.status==="accepted");
  const id=crypto.randomUUID(),status=conflict?"proposed":"accepted";
  host.sql.exec(`INSERT INTO memories(id,bot_id,scope,thread_id,room_id,status,key,value,source,source_ref,confidence,tags,category,expires_at,evidence_quote,supersedes_id,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,0.9,?,?,?,?,?,?,?)`,id,input.botId,input.scope,input.threadId,input.roomId??null,status,input.key,input.value,input.source,input.threadId,JSON.stringify([input.source]),input.category,input.expiresAt,input.quote.slice(0,240),conflict?.id??null,input.now,input.now);
  const mem=memoryById(host,id);
  if(!mem)return false;
  syncMemorySearchIndex(host.sql,mem);
  if(status==="accepted")bumpMemoryVersionFor(host,mem);
  host.publish("memory.upsert",{memory:mem});
  return true;
}

export async function flushLlmMemoryCapture(
  host: MemoryLlmHost,
  options: { force?: boolean; now?: number } = {},
): Promise<{ processed: number; saved: number }> {
  const now = options.now ?? Date.now();
  const raw = host.metaGet(LLM_BUFFER_META_KEY);
  const queue = Array.isArray(raw) ? (raw as BufferedTurn[]) : [];
  if (queue.length === 0) return { processed: 0, saved: 0 };

  const oldestAge = now - Math.min(...queue.map((q) => q.createdAt || now));
  if (!options.force && queue.length < 4 && oldestAge < 2 * 60_000) {
    return { processed: 0, saved: 0 };
  }
  if (!host.daemonStatus().online) return { processed: 0, saved: 0 };

  // Partition by persisted source thread, executing bot, and room BEFORE any extraction.
  // A model never sees another conversation in this request.
  const groups=new Map<string,BufferedTurn[]>();
  for(const item of queue){
    const origin=memoryOrigin(host.thread,item.threadId);
    if(!origin || (item.roomId&&item.roomId!==origin.roomId))continue;
    if(origin.roomId&&!host.one("SELECT 1 FROM room_members WHERE room_id=? AND bot_id=? AND removed_at IS NULL",origin.roomId,item.botId))continue;
    const key=JSON.stringify([item.threadId,item.botId,origin.roomId??null]);
    const group=groups.get(key)??[];
    group.push({...item,roomId:origin.roomId});
    groups.set(key,group);
  }
  const selected=[...groups.values()].slice(0,3).map(group=>group.slice(0,8));
  // Store remainder before awaiting; newly buffered messages are never erased by completion.
  const selectedIds=new Set(selected.flat().map(item=>JSON.stringify([item.threadId,item.botId,item.createdAt,item.userText])));
  const remaining=[...groups.values()].flat().filter(item=>!selectedIds.has(JSON.stringify([item.threadId,item.botId,item.createdAt,item.userText])));
  host.metaSet(LLM_BUFFER_META_KEY,remaining);
  let saved=0,count=0;
  for(const batch of selected){
    const anchor=batch[0]!;
    const origin=memoryOrigin(host.thread,anchor.threadId);
    if(!origin)continue;
    const userTexts=batch.map(item=>item.userText);
    const transcript=batch.map((item,i)=>"[对话 "+(i+1)+"]\n用户: "+item.userText+"\n助手: "+item.assistantText).join("\n\n");
    const requestId=crypto.randomUUID();
    const res:MemoryExtractResult=await awaitAutonomyWait(host.autonomyWaits.memoryExtract,requestId,18000,()=>({ok:false,candidates:[],error:"记忆提炼超时"}),()=>host.sendToDaemon({type:"memory.extract.request",requestId,prompt:transcript}));
    count+=batch.length;
    const after=memoryOrigin(host.thread,anchor.threadId);
    if(!res.ok||!after||after.roomId!==origin.roomId||after.direct!==origin.direct)continue;
    if(after.roomId&&!host.one("SELECT 1 FROM room_members WHERE room_id=? AND bot_id=? AND removed_at IS NULL",after.roomId,anchor.botId))continue;
    for(const cand of res.candidates.slice(0,6)){
      const key=cand.key.trim().slice(0,80),value=cand.value.trim().slice(0,600),quote=cand.evidenceQuote.trim();
      if(!key||!value||!statedInConversation(userTexts,quote)||!passesDreamGrounding(value,userTexts.join("\n")))continue;
      const category=classifyMemoryCategory(key,value,cand.category);
      const scope=after.roomId?"room":after.direct&&cand.scope==="user"&&isExplicitSharedPreference(quote,category)?"user":after.direct&&cand.scope==="global"?"global":"thread";
      const expiresAt=category==="ephemeral"?now+Math.max(1,Math.min(30,cand.ttlDays??7))*86400000:null;
      if(saveGroundedMemory(host,{scope,botId:anchor.botId,threadId:anchor.threadId,roomId:after.roomId,key,value,category,quote,expiresAt,source:"llm_capture",now}))saved++;
    }
  }
  if(remaining.length)void host.scheduleAlarm();
  return {processed:count,saved};
}

export function listMemoryDreamRuns(
  query: (q: string, ...values: unknown[]) => Row[],
  limit = 15,
): MemoryDreamRunInfo[] {
  return query(
    "SELECT * FROM memory_dream_runs ORDER BY started_at DESC LIMIT ?",
    Math.max(1, Math.min(50, limit)),
  ).map((row) => {
    let ideas: MemoryDreamIdea[] = [];
    if (typeof row.ideas_json === "string" && row.ideas_json.trim()) {
      try {
        const parsed = JSON.parse(row.ideas_json) as unknown;
        if (Array.isArray(parsed)) ideas = parsed as MemoryDreamIdea[];
      } catch { ideas = []; }
    }
    return {
      id: asString(row.id),
      status: asString(row.status) === "failed" ? "failed" : asString(row.status) === "running" ? "running" : "completed",
      startedAt: asNumber(row.started_at),
      ...(row.ended_at ? { endedAt: asNumber(row.ended_at) } : {}),
      scannedMemories: asNumber(row.scanned_memories, 0),
      scannedMessages: asNumber(row.scanned_messages, 0),
      learnedCount: asNumber(row.learned_count, 0),
      outdatedCount: asNumber(row.outdated_count, 0),
      archivedCount: asNumber(row.archived_count, 0),
      ideas,
      ...(row.summary ? { summary: asString(row.summary) } : {}),
      ...(row.error ? { error: asString(row.error) } : {}),
    };
  });
}

export async function runScheduledMemoryDream(
  host: MemoryLlmHost,
  options: { force?: boolean; now?: number } = {},
): Promise<MemoryDreamRunInfo | null> {
  const now = options.now ?? Date.now();
  const lastRunAt = asNumber(host.metaGet(LAST_DREAM_RUN_META_KEY), 0);
  if (!options.force) {
    if (lastRunAt > 0 && now - lastRunAt < 23 * 3600_000) return null;
    // 优先凌晨 3 点或最近 1 小时无用户交互时整理
    const hour = new Date(now).getHours();
    const lastUserRow = host.one<Row>("SELECT MAX(created_at) AS at FROM messages WHERE role = 'user'");
    const idleMs = now - asNumber(lastUserRow?.at, 0);
    if (hour !== 3 && idleMs < 60 * 60_000) return null;
  }

  host.metaSet(LAST_DREAM_RUN_META_KEY, now);
  const runId = crypto.randomUUID();
  host.sql.exec(
    "INSERT INTO memory_dream_runs(id, status, started_at) VALUES (?, 'running', ?)",
    runId,
    now,
  );

  let learnedCount = 0;
  let outdatedCount = 0;
  let archivedCount = 0;
  let ideas: MemoryDreamIdea[] = [];
  let scannedMemories = 0;
  let scannedMessages = 0;

  try {
    // 1) 规则合并整理（带限定词安全保护）
    runMemoryDreamConsolidation({
      sql: host.sql,
      one: host.one,
      query: host.query,
      metaGet: host.metaGet,
      metaSet: host.metaSet,
      publish: host.publish,
    }, now);

    // 2) 归档已过期记忆，但严格保护 prohibition / about_you / user 核心偏好
    const expiredRows = host.query<Row>(
      "SELECT id, category, scope, key, value FROM memories WHERE status = 'accepted' AND archived_at IS NULL AND expires_at IS NOT NULL AND expires_at < ? LIMIT 100",
      now,
    );
    for (const r of expiredRows) {
      if (isKeepWhenUnused({
        category: asString(r.category),
        scope: asString(r.scope),
        key: asString(r.key),
        value: asString(r.value),
      })) {
        continue;
      }
      host.sql.exec("UPDATE memories SET archived_at = ?, updated_at = ? WHERE id = ?", now, now, asString(r.id));
      archivedCount += 1;
    }

    const activeMemRows = host.query<Row>(
      `SELECT id,bot_id,scope,key,value,category FROM memories WHERE status='accepted' AND archived_at IS NULL AND scope='user' AND ${SAFE_SHARED_MEMORY_SQL} ORDER BY updated_at DESC LIMIT 80`,
    );
    const recentMsgs = host.query<Row>(
      "SELECT m.thread_id,m.role,m.text FROM messages m JOIN threads t ON t.id=m.thread_id WHERE m.created_at>=? AND m.role='user' AND t.kind='direct' AND t.room_id IS NULL ORDER BY m.created_at DESC LIMIT 40",now-48*3600_000,
    ).filter(m=>memoryOrigin(host.thread,asString(m.thread_id))?.direct);
    scannedMemories = activeMemRows.length;
    scannedMessages = recentMsgs.length;

    const userCorpus = recentMsgs.filter((m) => asString(m.role) === "user").map((m) => asString(m.text));
    const fullCorpusText = userCorpus.join("\n");

    if (host.daemonStatus().online && (recentMsgs.length > 0 || activeMemRows.length > 0)) {
      const prompt = [
        "【近期用户对话记录】",
        ...recentMsgs.slice(0, 30).reverse().map((m) => `[${asString(m.role)}] ${asString(m.text).slice(0, 400)}`),
        "",
        "【当前已有长期记忆】",
        ...activeMemRows.slice(0, 50).map((m) => `- (${asString(m.id)}) [${asString(m.key)}] ${asString(m.value).slice(0, 200)}`),
      ].join("\n");

      const reqId = crypto.randomUUID();
      const res: MemoryDreamResult = await awaitAutonomyWait(
        host.autonomyWaits.memoryDream,
        reqId,
        20_000,
        () => ({ ok: false, learned: [], outdated: [], ideas: [], error: "夜间记忆整理请求超时" }),
        () => host.sendToDaemon({ type: "memory.dream.request", requestId: reqId, prompt }),
      );
      if (res.ok) {
        const defaultBotRow = host.one<Row>("SELECT id FROM bots ORDER BY rowid LIMIT 1");
        const fallbackBotId = defaultBotRow ? asString(defaultBotRow.id) : "";

        for (const item of res.learned.slice(0, 5)) {
          const key = item.key.trim().slice(0, 80);
          const value = item.value.trim().slice(0, 600);
          const quote = item.evidenceQuote.trim();
          if (!key || !value || !fallbackBotId) continue;
          if (!statedInConversation(userCorpus, quote) || !passesDreamGrounding(value, fullCorpusText)) continue;
          const matches=recentMsgs.filter(m=>statedInConversation([asString(m.text)],quote));
          const sources=[...new Set(matches.map(m=>asString(m.thread_id)))];
          if(sources.length!==1)continue;
          const origin=memoryOrigin(host.thread,sources[0]!);
          if(!origin?.direct || !passesDreamGrounding(value,matches.map(m=>asString(m.text)).join("\n")))continue;
          const cat=classifyMemoryCategory(key,value,item.category);
          if(saveGroundedMemory(host,{scope:isExplicitSharedPreference(quote,cat)?"user":"thread",botId:origin.thread.botId,threadId:origin.thread.id,key,value,category:cat,quote,expiresAt:null,source:"dream_learned",now}))learnedCount++;

        }

        const existingProposals = new Set(listMemoryDreams(host, "pending").flatMap((p) => p.sourceIds));
        for (const out of res.outdated.slice(0, 6)) {
          const target = host.one<Row>("SELECT * FROM memories WHERE id = ? AND status = 'accepted'", out.targetMemoryId);
          if (!target || !activeMemRows.some(m=>m.id===out.targetMemoryId) || existingProposals.has(out.targetMemoryId)) continue;
          if (isKeepWhenUnused({ category: asString(target.category), scope: asString(target.scope), key: asString(target.key), value: asString(target.value) })) {
            continue;
          }
          host.sql.exec(
            `INSERT INTO memory_dream_proposals(id, kind, title, reason, source_ids_json, source_previews_json, target_scope, target_bot_id, target_key, target_value, status, created_at)
             VALUES (?, 'expire', ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
            `drm-${crypto.randomUUID()}`,
            `怀疑过时：「${asString(target.key)}」`,
            out.reason.slice(0, 200) || "夜间记忆整理认为该条可能已过时",
            JSON.stringify([asString(target.id)]),
            JSON.stringify([{ id: asString(target.id), key: asString(target.key), value: asString(target.value).slice(0, 200), scope: asString(target.scope), updatedAt: asNumber(target.updated_at) }]),
            asString(target.scope, "user"),
            target.bot_id ? asString(target.bot_id) : null,
            asString(target.key),
            out.replacementValue?.trim() ?? "",
            now,
          );
          outdatedCount += 1;
        }

        ideas = res.ideas
          .filter((i) => i.title.trim() && i.prompt.trim())
          .slice(0, 3)
          .map((i) => ({
            title: i.title.trim().slice(0, 80),
            prompt: i.prompt.trim().slice(0, 800),
            ...(i.cron ? { cron: i.cron.trim().slice(0, 60) } : {}),
            rationale: i.rationale.trim().slice(0, 200),
          }));
      }
    }

    const summary = `扫描 ${scannedMemories} 条记忆与 ${scannedMessages} 条近期消息：新习得 ${learnedCount} 条、提议清理 ${outdatedCount} 条、归档过期 ${archivedCount} 条、生成 ${ideas.length} 条自动化建议。`;
    host.sql.exec(
      `UPDATE memory_dream_runs
       SET status = 'completed', ended_at = ?, scanned_memories = ?, scanned_messages = ?,
           learned_count = ?, outdated_count = ?, archived_count = ?, ideas_json = ?, summary = ?
       WHERE id = ?`,
      Date.now(),
      scannedMemories,
      scannedMessages,
      learnedCount,
      outdatedCount,
      archivedCount,
      JSON.stringify(ideas),
      summary,
      runId,
    );
  } catch (err) {
    host.sql.exec(
      "UPDATE memory_dream_runs SET status = 'failed', ended_at = ?, error = ? WHERE id = ?",
      Date.now(),
      err instanceof Error ? err.message.slice(0, 200) : String(err),
      runId,
    );
  }
  return listMemoryDreamRuns(host.query, 1)[0] ?? null;
}
