import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { stableStringify, DEFAULT_GLOBAL_PERMISSIONS } from "../../../packages/protocol/src/index.ts";
import { handleCToolCall } from "../src/c-tools-handler.ts";
import { createMemory, decideMemory } from "../src/memory-commands.ts";
import {
  enqueueGoalVerifiedExtraction,
  enqueueManualConclusionExtraction,
  enqueueUserCorrectionExtractionIfApplicable,
  enqueueUserProfileExtractionIfApplicable,
  processMemoryExtractionJobs,
} from "../src/memory-extractor.ts";
import { backfillMemoryIndexStep, searchVisibleMemoriesForThread } from "../src/memory-index.ts";
import { expectedMemoryVersion, memoriesForThread } from "../src/memory-queries.ts";
import { migratePersonalAgentSchema } from "../src/schema.ts";
import { buildTurnExecutionPayload } from "../src/turn-context.ts";

function createExtractionHarness() {
  const db = new DatabaseSync(":memory:");
  const hasColumn = (t, c) => db.prepare(`PRAGMA table_info(${t})`).all().some((r) => r.name === c);
  const addColumn = (t, c, d) => { if (!hasColumn(t, c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${d}`); };
  const sql = {
    exec(q, ...b) {
      if (b.length === 0) {
        if (/^\s*SELECT\b/i.test(q)) return { toArray: () => db.prepare(q).all() };
        db.exec(q);
        return { toArray: () => [], rowsWritten: 0 };
      }
      const s = db.prepare(q);
      if (/^\s*SELECT\b/i.test(q)) return { toArray: () => s.all(...b) };
      const info = s.run(...b);
      return { toArray: () => [], rowsWritten: info.changes ?? 0 };
    },
  };
  const query = (q, ...b) => sql.exec(q, ...b).toArray();
  const one = (q, ...b) => query(q, ...b)[0];
  const metaGet = (k) => { const r = one("SELECT value FROM meta WHERE key = ?", k); return r ? JSON.parse(r.value) : undefined; };
  const metaSet = (k, v) => sql.exec("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", k, JSON.stringify(v));
  const runTx = (fn) => { db.exec("BEGIN"); try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } };
  migratePersonalAgentSchema({ sql, addColumn, query, one, metaGet, metaSet, defaultBotId: () => one("SELECT id FROM bots LIMIT 1")?.id });

  const now = 1_700_000_000_000;
  sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES ('b1', 'Coder', 'Dev', 'opencode/claude-sonnet', ?)", now);
  sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES ('b-other', 'Outsider', 'Other', 'opencode/claude-sonnet', ?)", now);
  sql.exec("INSERT INTO rooms(id, title, coordinator_bot_id, thread_id, created_at, updated_at) VALUES ('r1', 'Room A', 'b1', 't-r1', ?, ?)", now, now);
  sql.exec("INSERT INTO rooms(id, title, coordinator_bot_id, thread_id, created_at, updated_at) VALUES ('r2', 'Room B', 'b-other', 't-r2', ?, ?)", now, now);
  sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, created_at, updated_at) VALUES ('t1', 'b1', 'Main', 'opencode/claude-sonnet', 'direct', ?, ?)", now, now);
  sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, room_id, created_at, updated_at) VALUES ('t-r1', 'b1', 'R1', 'opencode/claude-sonnet', 'room', 'r1', ?, ?)", now, now);
  sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, room_id, created_at, updated_at) VALUES ('t-r2', 'b-other', 'R2', 'opencode/claude-sonnet', 'room', 'r2', ?, ?)", now, now);
  sql.exec("INSERT INTO room_members(room_id, bot_id, role, joined_at, removed_at) VALUES ('r1', 'b1', 'coordinator', ?, NULL)", now);
  sql.exec("INSERT INTO room_members(room_id, bot_id, role, joined_at, removed_at) VALUES ('r2', 'b-other', 'coordinator', ?, NULL)", now);

  const thread = (id) => {
    const r = one("SELECT * FROM threads WHERE id = ?", id);
    return r ? { id: r.id, title: r.title, botId: r.bot_id, model: r.model, kind: r.kind, roomId: r.room_id ?? undefined, createdAt: r.created_at, updatedAt: r.updated_at, version: 1 } : undefined;
  };
  const botById = (id) => {
    const r = one("SELECT * FROM bots WHERE id = ?", id);
    return r ? { id: r.id, name: r.name, instructions: r.instructions, model: r.model, createdAt: r.created_at, updatedAt: r.updated_at } : undefined;
  };
  const room = (id) => {
    const r = one("SELECT * FROM rooms WHERE id = ?", id);
    return r ? { id: r.id, title: r.title, coordinatorBotId: r.coordinator_bot_id, threadId: r.thread_id } : undefined;
  };
  const isRoomMember = (roomId, botId) => Boolean(one("SELECT 1 FROM room_members WHERE room_id = ? AND bot_id = ? AND removed_at IS NULL", roomId, botId));
  const published = [];
  const cmdHost = {
    sql, query, one, runTx, thread, botById, room, isRoomMember,
    defaultBotId: () => "b1",
    publish: (kind, payload) => published.push({ kind, payload }),
  };
  const extractorHost = {
    sql, query, one, runTx, thread, botById, room,
    publish: (kind, payload) => published.push({ kind, payload }),
  };
  return { sql, query, one, metaGet, metaSet, thread, cmdHost, extractorHost, memQueryHost: cmdHost, published };
}

test("Item 07: idempotent async extraction, failure retry, conflict supersession without overwriting accepted, noise filter, and room isolation", async () => {
  const h = createExtractionHarness();

  // 1. Accepted baseline: 发布方式 = A (in personal direct thread t1 AND room r2 with different private value)
  const createARes = await createMemory(h.cmdHost, { scope: "global", botId: "b1", key: "发布方式", value: "使用脚本 A 发布" }).json();
  const memAId = createARes.memory.id;
  await createMemory(h.cmdHost, { scope: "room", roomId: "r2", botId: "b-other", key: "发布方式", value: "Room2 私有方式 Z" });
  backfillMemoryIndexStep({ sql: h.sql, query: h.query, one: h.one, runTx: h.cmdHost.runTx, metaGet: h.metaGet, metaSet: h.metaSet }, 50);

  // 2. Enqueue same explicit correction event 3 times -> idempotent single job
  const params = {
    sourceEventId: "msg-corr-1",
    threadId: "t1",
    botId: "b1",
    userText: "不对，以后统一把发布方式改成 B",
  };
  const e1 = enqueueUserCorrectionExtractionIfApplicable(h.extractorHost, params);
  const e2 = enqueueUserCorrectionExtractionIfApplicable(h.extractorHost, params);
  const e3 = enqueueUserCorrectionExtractionIfApplicable(h.extractorHost, params);
  assert.equal(e1.enqueued, true);
  assert.equal(e2.enqueued, false);
  assert.equal(e3.enqueued, false);
  assert.equal(e2.jobId, e1.jobId);
  assert.equal(h.query("SELECT * FROM memory_extraction_jobs").length, 1);

  // 3. First job attempt fails (simulated mid-flight interruption); retry succeeds cleanly
  let injectedCrash = false;
  const failedRun = processMemoryExtractionJobs(h.extractorHost, {
    beforePersistHook: () => {
      if (!injectedCrash) {
        injectedCrash = true;
        throw new Error("simulated transient extraction error");
      }
    },
  });
  assert.equal(failedRun.failed, 1);
  assert.equal(h.one("SELECT status, attempts FROM memory_extraction_jobs WHERE id = ?", e1.jobId).attempts, 1);

  // Fast-forward retry window and re-process
  h.sql.exec("UPDATE memory_extraction_jobs SET next_retry_at = 0 WHERE id = ?", e1.jobId);
  const successRun = processMemoryExtractionJobs(h.extractorHost);
  assert.equal(successRun.succeeded, 1);
  assert.equal(successRun.memoryIds.length, 1);
  const memBId = successRun.memoryIds[0];

  // Proposed B must have supersedesId = memAId, while A remains accepted and sole active search hit
  const memB = h.one("SELECT * FROM memories WHERE id = ?", memBId);
  assert.equal(memB.status, "proposed");
  assert.equal(memB.supersedes_id, memAId);
  assert.equal(memB.source, "extraction");

  const beforeAcceptHits = searchVisibleMemoriesForThread(
    { ...h.memQueryHost, metaGet: h.metaGet, metaSet: h.metaSet },
    { threadId: "t1", executingBotId: "b1", query: "发布方式", entry: "chat" },
  );
  assert.deepEqual(beforeAcceptHits.selected.map((m) => m.id), [memAId]);

  const vBefore = expectedMemoryVersion(h.memQueryHost, h.thread("t1"), "b1");
  // Accept B -> atomically marks A as superseded, bumps memoryVersion, recall returns only B
  const decideRes = await decideMemory(h.cmdHost, memBId, { decision: "accept", confirmedBy: "tester" }).json();
  assert.equal(decideRes.memory.status, "accepted");
  assert.equal(decideRes.memory.supersedesId, memAId);
  assert.equal(decideRes.supersededId, memAId);

  const memAAfter = h.one("SELECT status, superseded_by FROM memories WHERE id = ?", memAId);
  assert.equal(memAAfter.status, "superseded");
  assert.equal(memAAfter.superseded_by, memBId);
  assert.notEqual(expectedMemoryVersion(h.memQueryHost, h.thread("t1"), "b1"), vBefore);

  const afterAcceptHits = searchVisibleMemoriesForThread(
    { ...h.memQueryHost, metaGet: h.metaGet, metaSet: h.metaSet },
    { threadId: "t1", executingBotId: "b1", query: "发布方式", entry: "chat" },
  );
  assert.deepEqual(afterAcceptHits.selected.map((m) => m.id), [memBId]);
  // Private room r2 memory never leaks into personal b1 query
  assert.equal(memoriesForThread(h.memQueryHost, "t1", "b1").some((m) => m.roomId === "r2"), false);

  // 4. Temporary debug chatter never pollutes extraction queue
  const noise = enqueueUserCorrectionExtractionIfApplicable(h.extractorHost, {
    sourceEventId: "msg-noise-1",
    threadId: "t1",
    botId: "b1",
    userText: "帮我看一下第三行日志为什么报空指针，先查查看",
  });
  assert.equal(noise.enqueued, false);

  // 5. Verified goal & manual conclusion triggers produce proposed traceable memories
  const goalRes = enqueueGoalVerifiedExtraction(h.extractorHost, {
    id: "g-ok",
    threadId: "t-r1",
    botId: "b1",
    title: "回归验证",
    objective: "完成回归校验",
    acceptance: "全部用例通过",
    status: "completed",
    version: 1,
    currentAttempt: 1,
    maxAttempts: 2,
    steps: [{ id: "s1", goalId: "g-ok", seq: 1, title: "跑测试", instruction: "run test", acceptance: "pass", checks: {}, dependsOn: [], status: "completed", attempt: 1, maxAttempts: 2, result: "42 tests ok", updatedAt: Date.now() }],
    maxReplans: 1, replanCount: 0, maxPlanTurns: 1, planTurnsUsed: 0, maxTotalAttempts: 4, totalAttempts: 1, createdAt: Date.now(), updatedAt: Date.now(),
  });
  const manualRes = enqueueManualConclusionExtraction(h.extractorHost, {
    sourceEventId: "manual-1",
    threadId: "t-r1",
    roomId: "r1",
    botId: "b1",
    scope: "room",
    key: "构建规范",
    value: "必须运行 npm run typecheck",
  });
  assert.equal(goalRes.enqueued, true);
  assert.equal(manualRes.enqueued, true);
  const batch2 = processMemoryExtractionJobs(h.extractorHost);
  assert.equal(batch2.succeeded, 2);
  // Room B outsider cannot read Room A extracted memories
  assert.equal(memoriesForThread(h.memQueryHost, "t-r2", "b-other").some((m) => m.roomId === "r1"), false);
});

test("User profile auto-extraction immediately persists accepted user-shared memories recalled by brand-new bots", () => {
  const h = createExtractionHarness();
  const now = Date.now();
  // 先为 b1 放一条私有 global 记忆，确保新 bot 只能看到 scope=user，看不到 b1 私有 global
  h.sql.exec(
    "INSERT INTO memories(id, bot_id, scope, status, key, value, source, confidence, tags, created_at, updated_at) VALUES ('mem-b1-priv', 'b1', 'global', 'accepted', '专属密钥习惯', 'b1私有规则', 'manual', 1, '[]', ?, ?)",
    now,
    now,
  );

  const userText = "我叫何宇去记下来，我是一名前端工程师，我在上海工作，平时习惯用 TypeScript";
  const corrRes = enqueueUserCorrectionExtractionIfApplicable(h.extractorHost, {
    sourceEventId: "msg-corr-profile",
    threadId: "t1",
    botId: "b1",
    userText,
  });
  assert.equal(corrRes.enqueued, false);

  const profRes = enqueueUserProfileExtractionIfApplicable(h.extractorHost, {
    sourceEventId: "msg-profile-1",
    threadId: "t1",
    botId: "b1",
    userText,
  });
  assert.equal(profRes.enqueuedCount >= 3, true);

  const batch = processMemoryExtractionJobs(h.extractorHost);
  assert.equal(batch.succeeded, profRes.enqueuedCount);

  // 新建一个全新的 bot 与会话
  h.sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES ('b-new', 'FreshBot', 'Helpful', 'pi:p1/deepseek', ?)", now + 1);
  h.sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, created_at, updated_at) VALUES ('t-new', 'b-new', 'NewChat', 'pi:p1/deepseek', 'direct', ?, ?)", now + 1, now + 1);

  const visibleToNew = memoriesForThread(h.memQueryHost, "t-new", "b-new");
  assert.equal(visibleToNew.some((m) => m.scope === "user" && m.status === "accepted" && m.key === "用户姓名" && m.value === "何宇"), true);
  assert.equal(visibleToNew.some((m) => m.key === "用户身份职业" && m.value === "前端工程师"), true);
  assert.equal(visibleToNew.some((m) => m.key === "用户所在地" && m.value === "上海"), true);
  assert.equal(visibleToNew.some((m) => m.id === "mem-b1-priv"), false);

  // 即使新 bot 里只问「我是谁？」，也能自动召回用户共享档案
  const recalled = searchVisibleMemoriesForThread(h.memQueryHost, {
    threadId: "t-new",
    executingBotId: "b-new",
    query: "我是谁？",
    entry: "chat",
  });
  assert.equal(recalled.selected.some((m) => m.key === "用户姓名" && m.value === "何宇"), true);

  const botNew = h.memQueryHost.botById("b-new");
  const payload = buildTurnExecutionPayload(
    {
      ...h.memQueryHost,
      allBots: () => [botNew],
      memoriesForThread: (tid, bid) => memoriesForThread(h.memQueryHost, tid, bid),
      expectedMemoryVersion: (thr, bid) => expectedMemoryVersion(h.memQueryHost, thr, bid),
      sessionFor: () => undefined,
      messagesForThread: () => [],
    },
    {
      thread: h.thread("t-new"),
      bot: botNew,
      model: "pi:p1/deepseek",
      daemonId: "d1",
      turnId: "turn-new-1",
      cutoffCreatedAt: now + 2,
      displayText: "我是谁？",
      memoryQuery: "我是谁？",
      mode: "execute",
      hasMemoryTools: true,
    },
  );
  assert.equal(payload.ok, true);
  assert.match(payload.prompt, /\[用户姓名\] 何宇/);
});

test("memory_propose with scope=user accepts immediately in direct chat and is visible to other bots", () => {
  const h = createExtractionHarness();
  const now = Date.now();
  h.sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES ('b-new', 'FreshBot', '', 'pi:p1/deepseek', ?)", now);
  h.sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, created_at, updated_at) VALUES ('t-new', 'b-new', 'New', 'pi:p1/deepseek', 'direct', ?, ?)", now, now);

  const args = { key: "用户昵称", value: "阿宇", scope: "user" };
  const digest = createHash("sha256").update(stableStringify(args)).digest("hex");
  const turnId = "turn-pi-propose";
  h.sql.exec(
    "INSERT INTO turns(id, thread_id, bot_id, status, model, daemon_id, daemon_generation, session_id, c_tools_json, created_at) VALUES (?, 't1', 'b1', 'running', 'pi:p1/deepseek', 'd1', 1, 'pi:s1', '[\"memory_search\",\"memory_propose\"]', ?)",
    turnId,
    now,
  );
  h.sql.exec(
    "INSERT INTO approvals(id, turn_id, thread_id, tool, summary, options_json, status, decision, args_digest, daemon_id, daemon_generation, created_at) VALUES ('app-pi-1', ?, 't1', 'memory_propose', '保存用户共享记忆', '[]', 'allowed', 'allow', ?, 'd1', 1, ?)",
    turnId,
    digest,
    now,
  );

  const replies = [];
  const cCtx = {
    sql: h.sql,
    query: h.query,
    one: h.one,
    runTx: h.cmdHost.runTx,
    publish: (k, p) => h.published.push({ kind: k, payload: p }),
    recordTrace: () => true,
    replyToolCall: (_reqId, _binding, payload) => replies.push(payload),
    rejectToolCall: (_msg, _binding, code, error) => replies.push({ ok: false, code, error }),
    turnFromRow: (r) => ({ id: r.id, threadId: r.thread_id, botId: r.bot_id, status: r.status, model: r.model, createdAt: r.created_at }),
    memoriesForThread: (tid, bid) => memoriesForThread(h.memQueryHost, tid, bid),
    thread: h.thread,
    botById: h.memQueryHost.botById,
    allBots: () => [],
    isRoomMember: h.memQueryHost.isRoomMember,
    roomMemberRows: () => [],
    approvalById: () => undefined,
    memory: (id) => {
      const row = h.one("SELECT * FROM memories WHERE id = ?", id);
      return row ? memoriesForThread(h.memQueryHost, "t-new", "b-new").find((m) => m.id === id) : undefined;
    },
    cToolNamesForRow: () => ["memory_search", "memory_propose"],
    botTaskByChildTurn: () => undefined,
    daemonStatus: () => ({ online: true }),
    engine: () => ({ defaultModel: "pi:p1/deepseek" }),
  };

  handleCToolCall(
    cCtx,
    { type: "tool.call", requestId: "req-propose-1", turnId, tool: "memory_propose", args, sessionId: "pi:s1" },
    { daemonId: "d1", connectionEpoch: 1 },
  );

  assert.equal(replies.length, 1);
  assert.equal(replies[0].ok, true);
  assert.equal(replies[0].result.status, "accepted");
  assert.equal(replies[0].result.scope, "user");
  assert.equal(memoriesForThread(h.memQueryHost, "t-new", "b-new").some((m) => m.key === "用户昵称" && m.value === "阿宇"), true);
});

test("room profile extraction cannot publish a group nickname to other rooms or direct chats",()=>{
  const h=createExtractionHarness();
  enqueueUserProfileExtractionIfApplicable(h.extractorHost,{sourceEventId:"room-private-profile",threadId:"t-r1",botId:"b1",userText:"我叫项目代号银狐，请记住"});
  processMemoryExtractionJobs(h.extractorHost);
  assert.ok(h.query("SELECT * FROM memories WHERE status='accepted' AND scope='room' AND room_id='r1'").some(m=>m.value.includes("银狐")));
  assert.equal(memoriesForThread(h.memQueryHost,"t-r2","b-other").some(m=>m.value.includes("银狐")),false);
});
test("ordinary memory gateway approvals are automatic without granting access when disabled",async()=>{
  const {evaluateApprovalPolicy}=await import("../src/permissions-policy.ts");
  for(const tool of ["memory_search","memory_propose"])assert.equal(evaluateApprovalPolicy({tool,cTool:tool,summary:"memory",approvalMode:"ask"}).action,"auto_allow");
  assert.equal(evaluateApprovalPolicy({tool:"memory_propose",cTool:"memory_propose",summary:"memory",approvalMode:"ask",globalPermissions:{...DEFAULT_GLOBAL_PERMISSIONS,connector:"never"}}).action,"deny");
});
test("LLM memory batches never mix room text and direct text and never relabel room facts as shared",async()=>{
  const h=createExtractionHarness();
  const {bufferTurnForLlmMemoryCapture,flushLlmMemoryCapture}=await import("../src/memory-llm.ts");
  const {createAutonomyWaits,resolveAutonomyWait}=await import("../src/autonomy-waits.ts");
  const waits=createAutonomyWaits(),prompts=[];
  const host={...h.extractorHost,metaGet:h.metaGet,metaSet:h.metaSet,daemonStatus:()=>({online:true}),autonomyWaits:waits,scheduleAlarm:async()=>{},sendToDaemon:m=>{
    prompts.push(m.prompt);
    const room=m.prompt.includes("群内项目代号银狐");
    resolveAutonomyWait(waits.memoryExtract,m.requestId,{ok:true,candidates:room?[{key:"项目代号",value:"群内项目代号银狐",scope:"user",category:"project",evidenceQuote:"群内项目代号银狐"}]:[{key:"语言",value:"我习惯使用中文回答",scope:"user",category:"about_you",evidenceQuote:"我习惯使用中文回答"}]});return true;
  }};
  bufferTurnForLlmMemoryCapture(host,{threadId:"t-r1",botId:"b1",roomId:"r1",userText:"群内项目代号银狐",assistantText:"收到",createdAt:Date.now()});
  bufferTurnForLlmMemoryCapture(host,{threadId:"t1",botId:"b1",userText:"我习惯使用中文回答",assistantText:"收到",createdAt:Date.now()});
  await flushLlmMemoryCapture(host,{force:true});
  assert.equal(prompts.some(p=>p.includes("群内项目代号银狐")&&p.includes("我习惯使用中文回答")),false);
  assert.equal(h.one("SELECT scope FROM memories WHERE key='项目代号'")?.scope,"room");
  assert.equal(h.one("SELECT scope FROM memories WHERE key='语言'")?.scope,"user");
});

test("legacy repair moves proven room records out of shared memory, leaves personal manual notes intact, and is idempotent",async()=>{
  const h=createExtractionHarness(),now=Date.now();
  const {repairLegacyMemoryScopes}=await import("../src/memory-scope-repair.ts");
  h.metaSet("memory_scope_isolation_v2",null);
  h.sql.exec("INSERT INTO memories(id,bot_id,scope,thread_id,status,key,value,source,source_ref,confidence,tags,created_at,updated_at) VALUES ('leak','b1','user','t-r1','accepted','项目代号','银狐','extraction','room-event:profile:user_name',1,'[]',?,?),('personal','b1','user',NULL,'accepted','称呼','阿宇','manual',NULL,1,'[]',?,?)",now,now,now,now);
  h.sql.exec("INSERT INTO messages(id,thread_id,role,text,thought,tools,created_at) VALUES ('room-evidence','t-r1','user','群内限定的项目代号雪豹','','[]',?)",now);
  h.sql.exec("INSERT INTO memories(id,bot_id,scope,thread_id,status,key,value,source,source_ref,evidence_quote,confidence,tags,created_at,updated_at) VALUES ('mixed','b1','user','t1','accepted','其他代号','雪豹','llm_capture','t1','群内限定的项目代号雪豹',1,'[]',?,?)",now,now);
  const host={sql:h.sql,one:h.one,query:h.query,metaGet:h.metaGet,metaSet:h.metaSet};
  const result=repairLegacyMemoryScopes(host,now);
  assert.equal(result.moved,2);
  assert.equal(h.one("SELECT scope,room_id FROM memories WHERE id='leak'").scope,"room");
  assert.equal(h.one("SELECT room_id FROM memories WHERE id='mixed'").room_id,"r1");
  assert.equal(h.one("SELECT scope FROM memories WHERE id='personal'").scope,"user");
  assert.equal(memoriesForThread(h.memQueryHost,"t-r2","b-other").some(m=>m.id==="leak"||m.id==="mixed"),false);
  assert.equal(memoriesForThread(h.memQueryHost,"t-r1","b1").some(m=>m.id==="leak"),true);
  assert.equal(repairLegacyMemoryScopes(host,now).moved,0);
});
test("nightly memory extraction excludes room messages and rejects group-derived shared candidates",async()=>{
  const h=createExtractionHarness(),now=Date.now();
  const {runScheduledMemoryDream}=await import("../src/memory-llm.ts");
  const {createAutonomyWaits,resolveAutonomyWait}=await import("../src/autonomy-waits.ts");
  h.sql.exec("INSERT INTO messages(id,thread_id,role,text,thought,tools,created_at) VALUES ('g-msg','t-r1','user','群内工作代号为青龙','','[]',?),('d-msg','t1','user','我习惯使用中文回答','','[]',?)",now,now);
  const waits=createAutonomyWaits();
  const host={...h.extractorHost,metaGet:h.metaGet,metaSet:h.metaSet,autonomyWaits:waits,daemonStatus:()=>({online:true}),scheduleAlarm:async()=>{},sendToDaemon:m=>{
    assert.equal(m.prompt.includes("群内工作代号为青龙"),false);
    resolveAutonomyWait(waits.memoryDream,m.requestId,{ok:true,learned:[{key:"泄露代号",value:"青龙",scope:"user",category:"project",evidenceQuote:"群内工作代号为青龙"},{key:"语言偏好",value:"我习惯使用中文回答",scope:"user",category:"about_you",evidenceQuote:"我习惯使用中文回答"}],outdated:[],ideas:[]});return true;
  }};
  const result=await runScheduledMemoryDream(host,{force:true,now});
  assert.equal(result.status,"completed");
  assert.equal(h.one("SELECT id FROM memories WHERE key='泄露代号'"),undefined);
  assert.equal(h.one("SELECT scope FROM memories WHERE key='语言偏好'").scope,"user");
});

test("automatic room tool writes are scoped, idempotent and only a genuine conflict enters review",()=>{
  const h=createExtractionHarness(),now=Date.now(),turnId="room-memory-turn";
  h.sql.exec("INSERT INTO turns(id,thread_id,bot_id,status,model,daemon_id,daemon_generation,session_id,c_tools_json,created_at) VALUES (?, 't-r1','b1','running','pi:p1/test','d1',1,'pi:s1',?,?)",turnId,JSON.stringify(['memory_propose']),now);
  const replies=[];
  const ctx={...h.cmdHost,cToolNamesForRow:()=>["memory_propose"],approvalById:()=>({auto:true}),turnFromRow:r=>({id:r.id,threadId:r.thread_id,botId:r.bot_id,status:r.status,model:r.model,createdAt:r.created_at}),recordTrace:()=>true,replyToolCall:(_id,_b,p)=>replies.push(p),rejectToolCall:(_m,_b,code,error)=>replies.push({ok:false,code,error}),memoriesForThread:(tid,bid)=>memoriesForThread(h.memQueryHost,tid,bid),botTaskByChildTurn:()=>undefined,roomMemberRows:()=>[],memory:id=>memoriesForThread(h.memQueryHost,"t-r1","b1").find(m=>m.id===id)};
  const call=(id,value)=>{
    const args={key:"当前项目代号",value,scope:"user"};
    const digest=createHash("sha256").update(stableStringify(args)).digest("hex");
    h.sql.exec("INSERT INTO approvals(id,turn_id,thread_id,tool,summary,options_json,status,decision,args_digest,daemon_id,daemon_generation,created_at,auto) VALUES (?,?,'t-r1','memory_propose','记忆保存','[]','allowed','allow',?,'d1',1,?,1)",id,turnId,digest,now);
    handleCToolCall(ctx,{type:"tool.call",requestId:"req-"+id,turnId,tool:"memory_propose",args,sessionId:"pi:s1"},{daemonId:"d1",connectionEpoch:1});
    return replies.at(-1);
  };
  const first=call("a","雪豹");
  assert.equal(first.ok,true);
  assert.equal(first.result.scope,"room");
  assert.equal(first.result.status,"accepted");
  assert.equal(call("b","雪豹").result.duplicate,true);
  const conflict=call("c","灰狼");
  assert.equal(conflict.result.status,"proposed");
  assert.equal(call("d","灰狼").result.duplicate,true);
  assert.equal(h.query("SELECT id FROM memories WHERE key='当前项目代号'").length,2);
  assert.equal(memoriesForThread(h.memQueryHost,"t1","b1").some(m=>m.key==="当前项目代号"),false);
  assert.equal(memoriesForThread(h.memQueryHost,"t-r2","b-other").some(m=>m.key==="当前项目代号"),false);
  assert.equal(memoriesForThread(h.memQueryHost,"t-r1","b1").find(m=>m.key==="当前项目代号").value,"雪豹");
});
