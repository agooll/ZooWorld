import { memoryOrigin, isExplicitUserSharedStatement, memoryScopeIdentity } from "./memory-scope.ts";
import type { GoalInfo, MemoryInfo, RoomInfo, ServerEvent } from "../../../packages/protocol/src/index.ts";
import { asNumber, asString, type Row } from "./do-utils.ts";
import { chineseTokens, normalizeMemoryKey, syncMemorySearchIndex } from "./memory-index.ts";
import { bumpMemoryVersionFor, memoryById, type MemoryQueryHost } from "./memory-queries.ts";

export type ExtractionTriggerKind = "user_correction" | "user_profile" | "manual_conclusion" | "goal_verified";

export interface MemoryExtractorHost extends Omit<MemoryQueryHost, "isRoomMember"> {
  room(roomId: string): RoomInfo | undefined;
  runTx<T>(fn: () => T): T;
  publish(kind: ServerEvent["kind"], payload: Record<string, unknown>): void;
  scheduleAlarm?: () => Promise<void>;
}

export interface ExtractionJobPayload {
  key: string;
  value: string;
  confidence: number;
  tags: string[];
  proposedByBotId?: string;
}

const DURABLE_CORRECTION_RE = /(?:不对[，,\s]|错了[，,\s]|更正为?|纠正为?|改成|改为|以后(?:统一)?(?:都要|必须|改用|使用)|请记住|记住[:：\s]|不再使用|改用|标准(?:发布|构建|检查|部署)?命令(?:是|为|改成|改为)|默认(?:分支|端口|规范)(?:是|为|改成|改为))/i;

function extractKeyValueFromCorrection(text: string): { key: string; value: string } | undefined {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean || clean.length > 1500 || /(?:假设|假如|what if|suppose)/i.test(clean) || /[?？]$/.test(clean) || !DURABLE_CORRECTION_RE.test(clean)) return undefined;

  const rewriteMatch = clean.match(
    /(?:不对[，,\s]*|错了[，,\s]*|请记住[：:\s]*|记住[：:\s]*|以后(?:统一)?[：:\s]*)?([\u4e00-\u9fffA-Za-z0-9_.\-]{2,24}?)(?:必须|统一|固定)?(?:改为|改成|更正为|纠正为|改用|设为|是|为)[:：\s]*(.+)$/,
  );
  if (rewriteMatch && rewriteMatch[1] && rewriteMatch[2]) {
    const rawKey = rewriteMatch[1]
      .replace(/^(?:把|将|请|我们的?|当前的?|以后)/, "")
      .trim()
      .slice(0, 80);
    const val = rewriteMatch[2].replace(/[。！!]+$/, "").trim().slice(0, 1200);
    if (rawKey.length >= 2 && val.length >= 1) {
      return { key: rawKey, value: val };
    }
  }

  const ruleKey = clean.includes("部署") ? "部署命令"
    : clean.includes("测试") ? "测试命令"
    : clean.includes("构建") ? "构建命令"
    : clean.includes("分支") ? "默认分支"
    : clean.includes("端口") ? "默认端口"
    : "用户纠正规范";
  return { key: ruleKey, value: clean.slice(0, 1200) };
}

export function enqueueMemoryExtractionJob(
  host: Pick<MemoryExtractorHost, "sql" | "one" | "scheduleAlarm">,
  params: {
    sourceEventId: string;
    candidateKey: string;
    triggerKind: ExtractionTriggerKind;
    scope: MemoryInfo["scope"];
    botId: string;
    threadId?: string;
    roomId?: string;
    payload: ExtractionJobPayload;
  },
): { enqueued: boolean; jobId: string } {
  const existing = host.one<Row>(
    "SELECT id FROM memory_extraction_jobs WHERE source_event_id = ? AND candidate_key = ?",
    params.sourceEventId,
    params.candidateKey,
  );
  if (existing) return { enqueued: false, jobId: asString(existing.id) };

  const id = crypto.randomUUID();
  const now = Date.now();
  const res = host.sql.exec(
    `INSERT OR IGNORE INTO memory_extraction_jobs(
       id, source_event_id, candidate_key, trigger_kind, scope, bot_id, thread_id, room_id,
       payload_json, status, attempts, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
    id,
    params.sourceEventId,
    params.candidateKey,
    params.triggerKind,
    params.scope,
    params.botId,
    params.threadId ?? null,
    params.roomId ?? null,
    JSON.stringify(params.payload),
    now,
    now,
  );
  if (res.rowsWritten > 0 && host.scheduleAlarm) {
    void host.scheduleAlarm();
  }
  return { enqueued: res.rowsWritten > 0, jobId: id };
}

const EXPLICIT_RULE_CORRECTION_RE = /(?:不对|错了|更正|纠正|改成|改为|改用|不再使用|标准(?:发布|构建|检查|部署)?命令|默认(?:分支|端口|规范))/i;
const NAME_STOPLIST = new Set([
  "他", "她", "它", "你", "您", "你们", "我们", "大家", "别人", "人家", "谁", "什么", "怎么",
  "哪", "这", "那", "这个", "那个", "一个", "人", "自己", "做", "写", "查", "看", "帮", "给", "让",
]);

function splitStatementClauses(text: string): string[] {
  return text
    .replace(/\r/g, "\n")
    .split(/[。！!\n；;]+/)
    .map((part) => part.trim())
    .filter((part) => Boolean(part) && !/[?？]\s*$/.test(part));
}

function sanitizeExtractedName(raw: string): string | undefined {
  let clean = raw
    .trim()
    .replace(/^[：:\s"“'‘「『]+/, "")
    .replace(/["”'’」』]+$/, "")
    .replace(/[，,]?(?:请|帮我|麻烦)?(?:去)?记(?:下来|一下|住)?$/, "")
    .replace(/[，,]?(?:请|麻烦)?(?:了解|知道|称呼|叫我)(?:一下)?$/, "")
    .trim();
  if (!clean || clean.length > 24) return undefined;
  if (NAME_STOPLIST.has(clean)) return undefined;
  if (/^(?:这|那|他|她|它|你|您|谁|什么|帮|去|给|让|把|在|从|做|写|查|跑|运行|执行)/.test(clean)) return undefined;
  if (clean.length === 1 && !/[\u4e00-\u9fff]/.test(clean)) return undefined;
  return clean;
}

export function extractUserProfileMemories(text: string): Array<{
  candidateKey: string;
  key: string;
  value: string;
  confidence: number;
  tags: string[];
}> {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized || normalized.length > 1500 || /(?:假设|假如|what if|suppose)/i.test(normalized)) return [];
  const clauses = splitStatementClauses(text);
  if (clauses.length === 0) return [];

  const found = new Map<string, { candidateKey: string; key: string; value: string; confidence: number; tags: string[] }>();
  const add = (item: { candidateKey: string; key: string; value: string; confidence: number; tags: string[] }) => {
    if (!found.has(item.candidateKey)) found.set(item.candidateKey, item);
  };

  for (const clause of clauses) {
    const compact = clause.replace(/\s+/g, " ").trim();
    if (!compact || EXPLICIT_RULE_CORRECTION_RE.test(compact)) continue;

    let capturedName = false;
    const explicitNameMatch = compact.match(/(?:我的名字(?:叫|是)|(?:请)?(?:你可以)?(?:叫我|称呼我))[:：\s]*([^\s，,。！？!?；;]{1,28})/)
      ?? compact.match(/\b(?:my name is|call me)\s+([A-Za-z][A-Za-z0-9 _.-]{0,30})/i);
    if (explicitNameMatch?.[1]) {
      const name = sanitizeExtractedName(explicitNameMatch[1]);
      if (name) {
        add({
          candidateKey: "profile:user_name",
          key: "用户姓名",
          value: name,
          confidence: 0.96,
          tags: ["extracted", "user_profile", "identity"],
        });
        capturedName = true;
      }
    } else {
      const selfCallMatch = compact.match(/(?:^|[，,\s：:])我叫([^\s，,。！？!?；;]{1,28})(?=$|[，,\s]|(?:去)?记)/);
      if (selfCallMatch?.[1]) {
        const name = sanitizeExtractedName(selfCallMatch[1]);
        if (name) {
          add({
            candidateKey: "profile:user_name",
            key: "用户姓名",
            value: name,
            confidence: 0.96,
            tags: ["extracted", "user_profile", "identity"],
          });
          capturedName = true;
        }
      }
    }

    const roleMatch = compact.match(/(?:^|[，,\s])我的?(?:职业|工作|岗位|身份)(?:是|为)[:：\s]*([^，,。！？!?；;\n]{2,40})/)
      ?? compact.match(/(?:^|[，,\s])我是(?:一名|一位|一个|个)?([\u4e00-\u9fffA-Za-z0-9_+#.\- ]{2,24}?(?:工程师|开发者|程序员|设计师|产品经理|学生|研究者|学者|老师|教师|医生|自由职业者|架构师|运营|经理|硕士|博士|本科生))(?=$|[，,\s])/);
    if (roleMatch?.[1]) {
      const role = roleMatch[1].trim();
      if (role && !/^(?:谁|什么|哪|来|想|要|说)/.test(role)) {
        add({
          candidateKey: "profile:user_role",
          key: "用户身份职业",
          value: role,
          confidence: 0.9,
          tags: ["extracted", "user_profile", "identity"],
        });
      }
    }

    const locMatch = compact.match(/(?:^|[，,\s])我在([^，,。！？!?；;\n]{2,24}?)(?:工作|上班|上学|读书|生活|居住|常驻|定居)(?=$|[，,\s])/);
    if (locMatch?.[1]) {
      const loc = locMatch[1].trim();
      if (loc && !/^(?:这|那|什么|哪|看|做|写|查)/.test(loc)) {
        add({
          candidateKey: "profile:user_location",
          key: "用户所在地",
          value: loc,
          confidence: 0.88,
          tags: ["extracted", "user_profile"],
        });
      }
    }

    const prefMatch = compact.match(/(?:^|[，,\s])我(?:平时|一般|通常|比较|更)?(?:喜欢|偏好|习惯|常用)[:：\s]*([^，,。！？!?；;\n]{2,80})/);
    if (prefMatch?.[1]) {
      const pref = prefMatch[1].replace(/[，,]?(?:请|帮我)?(?:去)?记(?:下来|住|一下)?$/, "").trim();
      if (pref.length >= 2 && !/^(?:这样|那样|这个|那个|这|那|这里|那里)/.test(pref)) {
        const prefKey = `pref:${normalizeMemoryKey(pref).slice(0, 32)}`;
        add({
          candidateKey: prefKey,
          key: "偏好："+pref.slice(0,60),
          value: pref,
          confidence: 0.88,
          tags: ["extracted", "user_profile", "preference"],
        });
      }
    }

    const explicitRemember = compact.match(/(?:请记住|帮我记住|帮我记一下|帮我记下来|记住|记下来|记一下)[:：\s,，]+(.+)$/);
    if (explicitRemember?.[1] && !capturedName && found.size === 0) {
      const remembered = explicitRemember[1].replace(/[，,]*(?:谢谢|好吗|好的|吧)$/, "").trim().slice(0, 400);
      if (remembered.length >= 2 && !/^[?？]/.test(remembered)) {
        const topic = normalizeMemoryKey(remembered).slice(0, 24) || "note";
        add({
          candidateKey: `profile:note:${topic}`,
          key: remembered.length <= 20 ? "用户备注" : `${remembered.slice(0, 16)}…`,
          value: remembered,
          confidence: 0.92,
          tags: ["extracted", "user_profile"],
        });
      }
    }
  }

  return [...found.values()].slice(0, 3);
}

export function enqueueUserCorrectionExtractionIfApplicable(
  host: MemoryExtractorHost,
  params: {
    sourceEventId: string;
    threadId: string;
    botId: string;
    userText: string;
  },
): { enqueued: boolean; jobId?: string } {
  const thread = host.thread(params.threadId);
  if (!thread) return { enqueued: false };
  // 若用户输入是纯个人档案/偏好陈述（如「请记住我叫何宇」）而非规范纠正，交由用户共享档案提取，避免生成冗余纠正规范提议。
  if (!EXPLICIT_RULE_CORRECTION_RE.test(params.userText) && extractUserProfileMemories(params.userText).length > 0) {
    return { enqueued: false };
  }
  const extracted = extractKeyValueFromCorrection(params.userText);
  if (!extracted) return { enqueued: false };

  const origin=memoryOrigin(host.thread,params.threadId);
  if(!origin)return {enqueued:false};
  const scope:MemoryInfo["scope"]=origin.roomId?"room":origin.direct?"global":"thread";
  const candidateKey = `corr:${normalizeMemoryKey(extracted.key) || "rule"}`;
  return enqueueMemoryExtractionJob(host, {
    sourceEventId: params.sourceEventId,
    candidateKey,
    triggerKind: "user_correction",
    scope,
    botId: params.botId,
    threadId: params.threadId,
    ...(origin.roomId ? {roomId:origin.roomId} : {}),
    payload: {
      key: extracted.key,
      value: extracted.value,
      confidence: 0.95,
      tags: ["extracted", "user_correction"],
      ...(scope === "room" ? { proposedByBotId: params.botId } : {}),
    },
  });
}

export function enqueueUserProfileExtractionIfApplicable(
  host: MemoryExtractorHost,
  params: {
    sourceEventId: string;
    threadId: string;
    botId: string;
    userText: string;
  },
): { enqueuedCount: number; jobIds: string[] } {
  const thread = host.thread(params.threadId);
  if (!thread) return { enqueuedCount: 0, jobIds: [] };
  const origin=memoryOrigin(host.thread,params.threadId);
  if(!origin || (!origin.direct&&!origin.roomId))return {enqueuedCount:0,jobIds:[]};
  const items = extractUserProfileMemories(params.userText);
  if (items.length === 0) return { enqueuedCount: 0, jobIds: [] };

  let enqueuedCount = 0;
  const jobIds: string[] = [];
  for (const item of items) {
    const res = enqueueMemoryExtractionJob(host, {
      sourceEventId: params.sourceEventId,
      candidateKey: item.candidateKey,
      triggerKind: "user_profile",
      scope: origin.roomId?"room":item.candidateKey.startsWith("profile:note:")&&!isExplicitUserSharedStatement(params.userText)?"thread":"user",
      ...(origin.roomId?{roomId:origin.roomId}:{}),
      botId: params.botId,
      threadId: params.threadId,
      payload: {
        key: item.key,
        value: item.value,
        confidence: item.confidence,
        tags: item.tags,
        proposedByBotId: params.botId,
      },
    });
    if (res.enqueued) {
      enqueuedCount += 1;
      jobIds.push(res.jobId);
    }
  }
  return { enqueuedCount, jobIds };
}

export function enqueueGoalVerifiedExtraction(
  host: MemoryExtractorHost,
  goal: GoalInfo,
): { enqueued: boolean; jobId?: string } {
  if (goal.status !== "completed") return { enqueued: false };
  const thread = host.thread(goal.threadId);
  const botId = thread?.botId ?? goal.botId;
  if (!thread || !botId) return { enqueued: false };

  const origin=memoryOrigin(host.thread,goal.threadId);
  if(!origin)return {enqueued:false};
  const scope:MemoryInfo["scope"]=origin.roomId?"room":"thread";
  const key = `${goal.title.slice(0, 72)} · 验收结论`;
  const summary = goal.steps
    .filter((s) => s.status === "completed")
    .map((s) => `${s.seq}. ${s.title}${s.result ? `: ${s.result.slice(0, 120)}` : ""}`)
    .join("；");
  const value = `已验收目标：${goal.objective.slice(0, 300)}。验收标准：${goal.acceptance.slice(0, 240)}。${summary ? `已核验结果：${summary.slice(0, 800)}` : ""}`;
  return enqueueMemoryExtractionJob(host, {
    sourceEventId: `goal_verified:${goal.id}`,
    candidateKey: `goal:${goal.id}`,
    triggerKind: "goal_verified",
    scope,
    botId,
    threadId: goal.threadId,
    ...(origin.roomId ? {roomId:origin.roomId}:{}),
    payload: {
      key,
      value,
      confidence: 0.9,
      tags: ["extracted", "goal_verified"],
      ...(scope === "room" ? { proposedByBotId: botId } : {}),
    },
  });
}

export function enqueueManualConclusionExtraction(
  host: MemoryExtractorHost,
  params: {
    sourceEventId: string;
    threadId?: string;
    botId: string;
    scope: MemoryInfo["scope"];
    roomId?: string;
    key: string;
    value: string;
    tags?: string[];
  },
): { enqueued: boolean; jobId: string } {
  const key = params.key.trim().slice(0, 100);
  const candidateKey = `manual:${normalizeMemoryKey(key) || params.sourceEventId}`;
  return enqueueMemoryExtractionJob(host, {
    sourceEventId: params.sourceEventId,
    candidateKey,
    triggerKind: "manual_conclusion",
    scope: params.scope,
    botId: params.botId,
    threadId: params.threadId,
    roomId: params.roomId,
    payload: {
      key,
      value: params.value.trim().slice(0, 4000),
      confidence: 1,
      tags: ["extracted", "manual_conclusion", ...(params.tags ?? [])].slice(0, 12),
      ...(params.scope === "room" ? { proposedByBotId: params.botId } : {}),
    },
  });
}

function tokenizeTopic(text: string): Set<string> {
  const out = new Set<string>();
  for (const part of normalizeMemoryKey(text).split(/[^a-z0-9_\-\u4e00-\u9fff]+/)) {
    if (!part) continue;
    if (/[\u4e00-\u9fff]/.test(part)) {
      for (const tok of chineseTokens(part)) out.add(tok);
    } else if (part.length >= 2) {
      out.add(part);
    }
  }
  return out;
}

function findConflictingAcceptedRow(
  host: MemoryExtractorHost,
  params: { scope: MemoryInfo["scope"]; botId: string; threadId?: string; roomId?: string; key: string; allowTopicMatch?:boolean },
): { id: string; value: string } | undefined {
  const keyNorm = normalizeMemoryKey(params.key);
  const rows = params.scope === "user"
    ? host.query<Row>(
        "SELECT id, key, key_norm, value FROM memories WHERE scope = 'user' AND status = 'accepted' AND archived_at IS NULL ORDER BY updated_at DESC",
      )
    : params.scope === "room"
      ? host.query<Row>(
          "SELECT id, key, key_norm, value FROM memories WHERE scope = 'room' AND room_id = ? AND status = 'accepted' AND archived_at IS NULL ORDER BY updated_at DESC",
          params.roomId ?? "",
        )
      : params.scope === "thread"
        ? host.query<Row>(
            "SELECT id, key, key_norm, value FROM memories WHERE scope = 'thread' AND bot_id = ? AND thread_id = ? AND status = 'accepted' AND archived_at IS NULL ORDER BY updated_at DESC",
            params.botId,
            params.threadId ?? "",
          )
        : host.query<Row>(
            "SELECT id, key, key_norm, value FROM memories WHERE scope = 'global' AND bot_id = ? AND status = 'accepted' AND archived_at IS NULL ORDER BY updated_at DESC",
            params.botId,
          );

  for (const row of rows) {
    const rNorm = asString(row.key_norm) || normalizeMemoryKey(asString(row.key));
    if (rNorm && keyNorm && (rNorm === keyNorm || (params.allowTopicMatch&&(rNorm.includes(keyNorm)||keyNorm.includes(rNorm))))) {
      return { id: asString(row.id), value: asString(row.value) };
    }
  }
  if(!params.allowTopicMatch)return undefined;
  const candToks = tokenizeTopic(params.key);
  if (candToks.size >= 2) {
    for (const row of rows) {
      const existingToks = tokenizeTopic(asString(row.key));
      let overlap = 0;
      for (const tok of candToks) {
        if (existingToks.has(tok)) overlap += 1;
      }
      if (overlap >= 2) return { id: asString(row.id), value: asString(row.value) };
    }
  }
  return undefined;
}

function processSingleExtractionJob(host: MemoryExtractorHost, jobRow: Row, now: number): string {
  const sourceEventId = asString(jobRow.source_event_id);
  const candidateKey = asString(jobRow.candidate_key);
  const sourceRef = `${sourceEventId}:${candidateKey}`;
  const triggerKind = asString(jobRow.trigger_kind, "user_correction") as ExtractionTriggerKind;
  const origin=jobRow.thread_id?memoryOrigin(host.thread,asString(jobRow.thread_id)):undefined;
  const scope = (origin?.roomId?"room":origin&&!origin.direct?"thread":asString(jobRow.scope)) as MemoryInfo["scope"];
  const botId = asString(jobRow.bot_id);
  const threadId = jobRow.thread_id ? asString(jobRow.thread_id) : undefined;
  const roomId = origin?.roomId ?? (jobRow.room_id ? asString(jobRow.room_id) : undefined);
  if(jobRow.thread_id&&!origin)throw Error("记忆来源会话不存在或归属无效");
  if(scope==="room"&&!roomId)throw Error("群聊记忆缺少房间 ID");
  const payload = JSON.parse(asString(jobRow.payload_json)) as ExtractionJobPayload;

  return host.runTx(() => {
    const existing = host.one<Row>(
      "SELECT id FROM memories WHERE source = 'extraction' AND source_ref = ? LIMIT 1",
      sourceRef,
    );
    const conflict = findConflictingAcceptedRow(host, { scope, botId, threadId, roomId, key: payload.key,allowTopicMatch:triggerKind==="user_correction" });
    const normalizedValue = payload.value.slice(0, 4000);
    const owner=memoryScopeIdentity({scope,bot_id:botId,thread_id:threadId,room_id:roomId});
    const duplicate=host.query<Row>("SELECT * FROM memories WHERE key=? AND value=? AND status IN ('proposed','rejected') AND archived_at IS NULL",payload.key.slice(0,100),normalizedValue).find(row=>memoryScopeIdentity(row)===owner);
    if(!existing&&duplicate){host.sql.exec("UPDATE memory_extraction_jobs SET status='completed',resulting_memory_id=?,last_error=NULL,next_retry_at=NULL,updated_at=? WHERE id=?",asString(duplicate.id),now,asString(jobRow.id));return asString(duplicate.id);}
    if (!existing && conflict && conflict.value === normalizedValue) {
      host.sql.exec(
        "UPDATE memory_extraction_jobs SET status = 'completed', resulting_memory_id = ?, last_error = NULL, next_retry_at = NULL, updated_at = ? WHERE id = ?",
        conflict.id,
        now,
        asString(jobRow.id),
      );
      return conflict.id;
    }
    const targetStatus: MemoryInfo["status"] = !conflict && payload.confidence >= 0.85 ? "accepted" : "proposed";
    const memoryId = existing ? asString(existing.id) : crypto.randomUUID();
    if (!existing) {
      host.sql.exec(
        `INSERT INTO memories(
           id, bot_id, scope, thread_id, room_id, status, proposed_by_bot_id, key, value, source, source_ref,
           confidence, tags, supersedes_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'extraction', ?, ?, ?, ?, ?, ?)`,
        memoryId,
        botId,
        scope,
        scope === "user" ? null : (threadId ?? null),
        roomId ?? null,
        targetStatus,
        payload.proposedByBotId ?? null,
        payload.key.slice(0, 100),
        normalizedValue,
        sourceRef,
        payload.confidence,
        JSON.stringify(payload.tags),
        conflict?.id ?? null,
        now,
        now,
      );
      syncMemorySearchIndex(host.sql, {
        id: memoryId,
        key: payload.key.slice(0, 100),
        value: normalizedValue,
        tags: payload.tags,
        status: targetStatus,
      }, now);
      if (targetStatus === "accepted") {
        const createdMem = memoryById(host, memoryId);
        if (createdMem) bumpMemoryVersionFor(host, createdMem);
      }
    }
    host.sql.exec(
      "UPDATE memory_extraction_jobs SET status = 'completed', resulting_memory_id = ?, last_error = NULL, next_retry_at = NULL, updated_at = ? WHERE id = ?",
      memoryId,
      now,
      asString(jobRow.id),
    );
    return memoryId;
  });
}

export function processMemoryExtractionJobs(
  host: MemoryExtractorHost,
  options: { maxJobs?: number; beforePersistHook?: (job: Row) => void } = {},
): { processed: number; succeeded: number; failed: number; memoryIds: string[] } {
  const limit = Math.max(1, Math.min(20, options.maxJobs ?? 10));
  const now = Date.now();
  const due = host.query<Row>(
    `SELECT * FROM memory_extraction_jobs
     WHERE status = 'pending' OR (status = 'failed' AND attempts < 3 AND (next_retry_at IS NULL OR next_retry_at <= ?))
     ORDER BY created_at ASC LIMIT ?`,
    now,
    limit,
  );
  const memoryIds: string[] = [];
  let succeeded = 0;
  let failed = 0;
  for (const jobRow of due) {
    try {
      if (options.beforePersistHook) options.beforePersistHook(jobRow);
      const memId = processSingleExtractionJob(host, jobRow, Date.now());
      succeeded += 1;
      memoryIds.push(memId);
      const mem = memoryById(host, memId);
      if (mem) host.publish("memory.upsert", { memory: mem });
    } catch (error) {
      failed += 1;
      const attempts = asNumber(jobRow.attempts, 0) + 1;
      const errMsg = error instanceof Error ? error.message : String(error);
      host.sql.exec(
        "UPDATE memory_extraction_jobs SET status = 'failed', attempts = ?, last_error = ?, next_retry_at = ?, updated_at = ? WHERE id = ?",
        attempts,
        errMsg.slice(0, 500),
        Date.now() + attempts * 2000,
        Date.now(),
        asString(jobRow.id),
      );
    }
  }
  return { processed: due.length, succeeded, failed, memoryIds };
}
