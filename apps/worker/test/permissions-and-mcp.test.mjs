import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { DEFAULT_GLOBAL_PERMISSIONS, probeSha256Hex, stableStringify } from "../../../packages/protocol/src/index.ts";
import { deleteBot } from "../src/bots-store.ts";
import { handleCToolCall } from "../src/c-tools-handler.ts";
import { classifyApprovalCategory, evaluateApprovalPolicy } from "../src/permissions-policy.ts";
import { createRoom, createRoomTopic, updateRoomSettings, deleteRoom } from "../src/room-commands.ts";
import { addRoomMember, removeRoomMember, changeRoomCoordinator } from "../src/room-members.ts";
import { isRoomMember, listRooms, roomById, roomMemberRows } from "../src/room-queries.ts";
import { migratePersonalAgentSchema } from "../src/schema.ts";
import { buildTurnExecutionPayload } from "../src/turn-context.ts";
import { resolveTurnCTools, resolveTurnMcpServers } from "../src/turn-dispatch.ts";

const SAMPLE_MCP = [
  {
    id: "claude:docs",
    source: "claude",
    name: "docs",
    transport: "http",
    url: "https://docs.example.com/mcp",
    envKeys: [],
    configPath: "~/.claude.json",
  },
];

test("resolveTurnMcpServers only attaches imported MCPs to interactive non-readonly execute turns when connector != never", () => {
  const host = { importedMcpServers: () => SAMPLE_MCP };
  assert.deepEqual(
    resolveTurnMcpServers(host, { mode: "execute", readonly: false, isGoalTurn: false, connectorLevel: "ask" }),
    SAMPLE_MCP,
  );
  assert.equal(resolveTurnMcpServers(host, { mode: "plan", readonly: false, isGoalTurn: false, connectorLevel: "ask" }), undefined);
  assert.equal(resolveTurnMcpServers(host, { mode: "ask", readonly: false, isGoalTurn: false, connectorLevel: "ask" }), undefined);
  assert.equal(resolveTurnMcpServers(host, { mode: "execute", readonly: true, isGoalTurn: false, connectorLevel: "ask" }), undefined);
  assert.equal(resolveTurnMcpServers(host, { mode: "execute", readonly: false, isGoalTurn: true, connectorLevel: "ask" }), undefined);
  assert.equal(resolveTurnMcpServers(host, { mode: "execute", readonly: false, isGoalTurn: false, connectorLevel: "never" }), undefined);
});

test("external MCP tool calls map to connector category and honor never/ask/always policy", () => {
  const piCat = classifyApprovalCategory({
    tool: "mcp__docs__search",
    summary: "Pi 请求调用外部插件工具：mcp__docs__search",
    descriptor: { kind: "other", engineKind: "mcp__docs__search", verified: false, reusable: false },
  });
  const acpCat = classifyApprovalCategory({
    tool: "other",
    summary: "docs_search",
    descriptor: { kind: "other", engineKind: "other", verified: false, reusable: false },
  });
  assert.equal(piCat, "connector");
  assert.equal(acpCat, "connector");

  const denied = evaluateApprovalPolicy({
    tool: "mcp__docs__search",
    summary: "Pi 请求调用外部插件工具：mcp__docs__search",
    descriptor: { kind: "other", engineKind: "mcp__docs__search", verified: false, reusable: false },
    globalPermissions: { ...DEFAULT_GLOBAL_PERMISSIONS, connector: "never" },
  });
  assert.equal(denied.action, "deny");

  const asked = evaluateApprovalPolicy({
    tool: "mcp__docs__search",
    summary: "Pi 请求调用外部插件工具：mcp__docs__search",
    descriptor: { kind: "other", engineKind: "mcp__docs__search", verified: false, reusable: false },
    globalPermissions: { ...DEFAULT_GLOBAL_PERMISSIONS, connector: "ask" },
  });
  assert.equal(asked.action, "ask");

  const allowed = evaluateApprovalPolicy({
    tool: "mcp__docs__search",
    summary: "Pi 请求调用外部插件工具：mcp__docs__search",
    descriptor: { kind: "other", engineKind: "mcp__docs__search", verified: false, reusable: false },
    globalPermissions: { ...DEFAULT_GLOBAL_PERMISSIONS, connector: "always" },
  });
  assert.equal(allowed.action, "auto_allow");
});

test("controlled browser tools map to computer category and obey ask/never/readonly guardrails", () => {
  assert.equal(
    classifyApprovalCategory({ tool: "aster_browser_control", summary: "navigate", cTool: "browser_control" }),
    "computer",
  );
  assert.equal(
    classifyApprovalCategory({ tool: "mcp__aster_browser__browser_control", summary: "click" }),
    "computer",
  );

  const askDecision = evaluateApprovalPolicy({
    tool: "mcp__aster_browser__browser_control",
    summary: "受控浏览器 · navigate https://example.com",
    cTool: "browser_control",
    globalPermissions: { ...DEFAULT_GLOBAL_PERMISSIONS, computer: "ask" },
  });
  assert.equal(askDecision.action, "ask");
  assert.equal(askDecision.category, "computer");

  const deniedNever = evaluateApprovalPolicy({
    tool: "mcp__aster_browser__browser_control",
    summary: "navigate https://example.com",
    cTool: "browser_control",
    globalPermissions: { ...DEFAULT_GLOBAL_PERMISSIONS, computer: "never" },
  });
  assert.equal(deniedNever.action, "deny");

  const deniedReadonly = evaluateApprovalPolicy({
    tool: "browser_control",
    summary: "click #submit",
    cTool: "browser_control",
    memberReadonly: true,
    globalPermissions: { ...DEFAULT_GLOBAL_PERMISSIONS, computer: "ask" },
  });
  assert.equal(deniedReadonly.action, "deny");

  const legacyRoomAllowed = evaluateApprovalPolicy({
    tool: "browser_control",
    summary: "navigate https://example.com",
    cTool: "browser_control",
    globalPermissions: { ...DEFAULT_GLOBAL_PERMISSIONS, computer: "ask" },
    room: {
      id: "room-legacy",
      title: "Legacy",
      threadId: "t-room",
      coordinatorBotId: "b1",
      members: [{ botId: "b1", name: "Arch", role: "coordinator", addedAt: 1 }],
      settings: { enabledConnectors: ["memory_search", "memory_propose", "ask_bot"] },
      version: 1,
      createdAt: 1,
      updatedAt: 1,
    },
  });
  assert.equal(legacyRoomAllowed.action, "ask");
});

test("resolveTurnCTools enables browser_control across OpenCode, Multi-ACP, and Direct models while preserving readonly/plan/never guards", () => {
  const host = {
    userSettings: () => ({ globalPermissions: { ...DEFAULT_GLOBAL_PERMISSIONS, computer: "ask" } }),
  };
  const documents = ["document_read", "document_create", "document_edit", "document_convert", "document_ocr", "document_export"];
  const directThread = {
    id: "t-direct",
    title: "Chat",
    botId: "b1",
    kind: "direct",
    createdAt: 1,
    updatedAt: 1,
    version: 1,
  };
  const roomThread = {
    id: "t-room",
    title: "Room",
    botId: "b1",
    roomId: "r1",
    kind: "room",
    createdAt: 1,
    updatedAt: 1,
    version: 1,
  };
  const bot = { id: "b1", name: "Tester", instructions: "", model: "opencode/model", createdAt: 1, updatedAt: 1 };
  const room = {
    id: "r1",
    title: "Room",
    threadId: "t-room",
    coordinatorBotId: "b1",
    members: [{ botId: "b1", name: "Tester", role: "coordinator", addedAt: 1 }],
    settings: { enabledConnectors: ["memory_search", "memory_propose", "ask_bot"] },
    version: 1,
    createdAt: 1,
    updatedAt: 1,
  };

  assert.deepEqual(
    resolveTurnCTools(host, directThread, bot, "execute", false, "opencode/model", false, undefined).cToolNames,
    ["memory_search", "memory_propose", "ask_model", "browser_control", "list_bots", "manage_room", "create_bot", "delete_bot", "ask_user", "check_back", "wait_until", "todo_update", "manage_skill", "document_read", "document_create", "document_edit", "document_convert", "document_ocr", "document_export", "schedule_routine"],
  );
  assert.deepEqual(
    resolveTurnCTools(host, directThread, bot, "execute", false, "acp:claude/sonnet", false, undefined).cToolNames,
    ["browser_control", ...documents],
  );
  assert.deepEqual(
    resolveTurnCTools(host, directThread, bot, "execute", false, "pi:openai/gpt-4o", false, undefined).cToolNames,
    ["memory_search", "memory_propose", "ask_model", "browser_control", "list_bots", "manage_room", "create_bot", "delete_bot", "ask_user", "check_back", "wait_until", "todo_update", "manage_skill", "document_read", "document_create", "document_edit", "document_convert", "document_ocr", "document_export", "schedule_routine"],
  );
  assert.deepEqual(
    resolveTurnCTools(host, roomThread, bot, "execute", false, "acp:codex/o3", false, room).cToolNames,
    ["browser_control", ...documents],
  );
  assert.deepEqual(
    resolveTurnCTools(host, roomThread, bot, "execute", true, "acp:claude/sonnet", false, room).cToolNames,
    [],
  );
  assert.deepEqual(
    resolveTurnCTools(host, directThread, bot, "plan", false, "acp:claude/sonnet", false, undefined).cToolNames,
    [],
  );
  const blockedBot = { ...bot, permissionOverrides: { computer: "never" } };
  assert.deepEqual(
    resolveTurnCTools(host, directThread, blockedBot, "execute", false, "acp:claude/sonnet", false, undefined).cToolNames,
    documents,
  );
});

test("buildTurnExecutionPayload injects browser capability hint only in execute mode when hasBrowserControl is enabled", () => {
  const thread = {
    id: "t-hint",
    title: "Hint",
    botId: "b1",
    kind: "direct",
    createdAt: 1,
    updatedAt: 1,
    version: 1,
  };
  const bot = { id: "b1", name: "Tester", instructions: "Be helpful", model: "acp:claude/sonnet", createdAt: 1, updatedAt: 1 };
  const host = {
    memoriesForThread: () => [],
    room: () => undefined,
    allBots: () => [bot],
    expectedMemoryVersion: () => "mem-v1",
    sessionFor: () => undefined,
    messagesForThread: () => [],
    query: () => [],
  };

  const withHint = buildTurnExecutionPayload(host, {
    thread,
    bot,
    model: bot.model,
    daemonId: "d1",
    turnId: "turn-1",
    cutoffCreatedAt: 10,
    displayText: "打开网页检查",
    memoryQuery: "打开网页检查",
    mode: "execute",
    hasBrowserControl: true,
    hasMemoryTools: true,
    hasTeamTools: true,
  });
  assert.equal(withHint.ok, true);
  assert.match(withHint.prompt, /\[已开通工具能力 · 受控浏览器\]/);
  assert.match(withHint.prompt, /\[已开通工具能力 · 长期记忆\]/);
  assert.match(withHint.prompt, /\[已开通工具能力 · 对话建群与团队编排\]/);
  assert.match(withHint.prompt, /scope=user/);

  const planMode = buildTurnExecutionPayload(host, {
    thread,
    bot,
    model: bot.model,
    daemonId: "d1",
    turnId: "turn-2",
    cutoffCreatedAt: 20,
    displayText: "做个计划",
    memoryQuery: "做个计划",
    mode: "plan",
    hasBrowserControl: true,
    hasMemoryTools: true,
    hasTeamTools: true,
  });
  assert.equal(planMode.ok, true);
  assert.doesNotMatch(planMode.prompt, /\[已开通工具能力 · 受控浏览器\]/);
  assert.doesNotMatch(planMode.prompt, /\[已开通工具能力 · 长期记忆\]/);
  assert.doesNotMatch(planMode.prompt, /\[已开通工具能力 · 对话建群与团队编排\]/);
});

test("handleCToolCall supports conversational list_bots & manage_room (create + set_announcement) and rejects nested room creation", async () => {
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
  sql.exec("INSERT INTO bots(id, name, instructions, model, role_description, created_at) VALUES ('b-main', 'Zoo World', '', 'pi:p1/deepseek', '默认主助手', ?)", now);
  sql.exec("INSERT INTO bots(id, name, instructions, model, role_description, created_at) VALUES ('b-orion', 'Orion', '', 'pi:p1/deepseek', '全栈开发', ?)", now);
  sql.exec("INSERT INTO bots(id, name, instructions, model, role_description, created_at) VALUES ('b-rigel', 'Rigel', '', 'pi:p1/deepseek', '测试验证', ?)", now);
  sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, created_at, updated_at) VALUES ('th-main', 'b-main', '主对话', 'pi:p1/deepseek', 'direct', ?, ?)", now, now);
  sql.exec("INSERT INTO turns(id, thread_id, bot_id, status, model, mode, daemon_id, daemon_generation, connection_epoch, session_id, c_tools_json, created_at) VALUES ('turn-main', 'th-main', 'b-main', 'running', 'pi:p1/deepseek', 'execute', 'd1', 1, 1, 'ses-1', ?, ?)", JSON.stringify(["list_bots", "manage_room","delete_bot","create_bot"]), now);

  const botFromRow = (r) => ({ id: r.id, name: r.name, instructions: r.instructions, model: r.model, system: r.id === "b-main", roleDescription: r.role_description, createdAt: r.created_at, updatedAt: r.created_at });
  const threadFromRow = (id) => {
    const r = one("SELECT * FROM threads WHERE id = ?", id);
    return r ? { id: r.id, title: r.title, botId: r.bot_id, model: r.model, kind: r.kind, roomId: r.room_id ?? undefined, createdAt: r.created_at, updatedAt: r.updated_at, version: r.version ?? 1 } : undefined;
  };
  const published = [];
  const replies = [];
  const roomQueryHost = { query, one, botById: (id) => { const r = one("SELECT * FROM bots WHERE id = ?", id); return r ? botFromRow(r) : undefined; } };
  const roomCommandHost = {
    ...roomQueryHost,
    sql,
    runTx,
    publish: (k, p) => published.push({ k, p }),
    allBots: () => query("SELECT * FROM bots").map(botFromRow),
    isSelectableModel: () => true,
    engine: () => ({ defaultModel: "pi:p1/deepseek", models: [], available: true, displayName: "Pi" }),
    thread: threadFromRow,
    hasQueuedTurns: () => false,
    createThread: (botId, opts = {}) => {
      const tid = `th-${Math.random().toString(16).slice(2, 8)}`;
      sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, room_id, created_at, updated_at) VALUES (?, ?, ?, 'pi:p1/deepseek', ?, ?, ?, ?)", tid, botId ?? "b-main", opts.title ?? "话题", opts.kind ?? "direct", opts.roomId ?? null, now, now);
      return threadFromRow(tid);
    },
    saveMessage: () => {},
    finishTurn: () => {},
  };
  const roomMemberHost = {
    ...roomQueryHost,
    sql,
    transactionSync: runTx,
    publish: (k, p) => published.push({ k, p }),
    thread: threadFromRow,
    goal: () => undefined,
    availableModels: () => [{id:"pi:p1/deepseek"}],
    sendToDaemon: () => true,
    finishTurn: () => {},
    cancelBotTasksForTarget: () => {},
    markGoalBlocked: () => {},
    recordGoalEvent: () => {},
  };

  const ctx = {
    sql,
    one,
    query,
    runTx,
    turnFromRow: (r) => ({ id: r.id, threadId: r.thread_id, botId: r.bot_id, status: r.status, model: r.model, mode: r.mode, createdAt: r.created_at }),
    thread: threadFromRow,
    cToolNamesForRow: (r) => JSON.parse(r.c_tools_json),
    isRoomMember: (rId, bId) => isRoomMember(roomQueryHost, rId, bId),
    roomMemberRows: (rId) => roomMemberRows(roomQueryHost, rId),
    approvalById: (id) => {const r=one("SELECT * FROM approvals WHERE id=?",id);return r?{decision:r.decision,auto:r.auto===1}:undefined;},
    memoriesForThread: () => [],
    memory: () => undefined,
    botTaskByChildTurn: () => undefined,
    botById: roomQueryHost.botById,
    allBots: roomCommandHost.allBots,
    rooms: () => listRooms(roomQueryHost),
    room: (id) => roomById(roomQueryHost, id),
    createRoom: (b) => createRoom(roomCommandHost, b),
    updateRoomSettings: (id, b) => updateRoomSettings(roomCommandHost, id, b),
    createRoomTopic: (id, b) => createRoomTopic(roomCommandHost, id, b),
    addRoomMember: (id, b) => addRoomMember(roomMemberHost, id, b),
    removeRoomMember: (rId, bId) => removeRoomMember(roomMemberHost, rId, bId),
    changeRoomCoordinator:(id,b)=>changeRoomCoordinator(roomMemberHost,id,b),
    deleteRoom:id=>deleteRoom(roomCommandHost,id),
    deleteBot:id=>deleteBot({...roomCommandHost,metaGet,cancelBotTasksForTarget:()=>{}},id),
    availableModels:()=>[{id:"pi:p1/deepseek",label:"DeepSeek"},{id:"pi:p2/deepseek",label:"DeepSeek"}],
    createBot:()=>{throw Error("Invalid model must be rejected before createBot");},
    engine: roomCommandHost.engine,
    daemonStatus: () => ({ online: true, count: 1 }),
    replyToolCall: (reqId, _b, payload) => replies.push({ reqId, payload }),
    rejectToolCall: (msg, _b, code, error) => replies.push({ reqId: msg.requestId, payload: { ok: false, code, error } }),
    recordTrace: () => true,
    publish: (k, p) => published.push({ k, p }),
    publishBotTask: () => {},
    scheduleAlarm: async () => {},
  };

  const approveAndCall = async (reqId, threadId, turnId, tool, args, auto=false) => {
    const digest = probeSha256Hex(stableStringify(args));
    sql.exec(
      "INSERT INTO approvals(id, thread_id, turn_id, tool, summary, options_json, status, decision, args_digest, daemon_id, daemon_generation, version, created_at) VALUES (?, ?, ?, ?, ?, '[]', 'allowed', 'allow', ?, 'd1', 1, 1, ?)",
      `ap-${reqId}`, threadId, turnId, tool, tool, digest, now,
    );
    if(auto)sql.exec("UPDATE approvals SET auto=1 WHERE id=?",`ap-${reqId}`);
    handleCToolCall(ctx, { type: "tool.call", requestId: reqId, turnId, sessionId: "ses-1", tool, args }, { daemonId: "d1", connectionEpoch: 1 });
    await new Promise((r) => setTimeout(r, 15));
    return replies.find((item) => item.reqId === reqId);
  };

  const listRes = await approveAndCall("req-list", "th-main", "turn-main", "list_bots", {});
  assert.equal(listRes?.payload.ok, true);
  assert.equal(listRes?.payload.result.bots.length, 4);
  assert.ok(listRes?.payload.result.bots.some((b) => b.name === "Orion"));
  assert.ok(listRes?.payload.result.bots.some((b) => b.name === "Rigel"));
  assert.ok(listRes?.payload.result.templates.length >= 1);

  const createRes = await approveAndCall("req-create", "th-main", "turn-main", "manage_room", {
    action: "create",
    name: "前端攻坚小队",
    members: ["Orion", "Rigel"],
    announcement: "所有成员必须先跑测试再下结论",
  });
  assert.equal(createRes?.payload.ok, true);
  assert.equal(createRes?.payload.result.title, "前端攻坚小队");
  assert.deepEqual(createRes?.payload.result.members.map((m) => m.name), ["Orion", "Rigel"]);
  assert.equal(createRes?.payload.result.announcement, "所有成员必须先跑测试再下结论");
  const roomId = createRes?.payload.result.roomId;
  const roomThreadId = createRes?.payload.result.threadId;

  const updateRes = await approveAndCall("req-ann", "th-main", "turn-main", "manage_room", {
    action: "set_announcement",
    room: "前端攻坚小队",
    announcement: "必须附实测结果；禁止臆测路径",
  });
  assert.equal(updateRes?.payload.ok, true);
  assert.equal(roomById(roomQueryHost, roomId)?.settings?.announcement, "必须附实测结果；禁止臆测路径");

  sql.exec("INSERT INTO turns(id, thread_id, bot_id, status, model, mode, daemon_id, daemon_generation, connection_epoch, session_id, c_tools_json, created_at) VALUES ('turn-room', ?, 'b-orion', 'running', 'pi:p1/deepseek', 'execute', 'd1', 1, 1, 'ses-1', ?, ?)", roomThreadId, JSON.stringify(["manage_room"]), now);
  const nestedRes = await approveAndCall("req-nested", roomThreadId, "turn-room", "manage_room", {
    action: "create",
    name: "套娃群",
    members: ["Rigel"],
  });
  assert.equal(nestedRes?.payload.ok, false);
  assert.equal(nestedRes?.payload.code, "DIRECT_CHAT_ONLY");
  sql.exec("UPDATE turns SET status='completed' WHERE id='turn-room'");
  const before=roomById(roomQueryHost,roomId);
  const refused=await approveAndCall("req-batch","th-main","turn-main","manage_room",{action:"remove_members",room:roomId,members:["Rigel","Orion"]});
  assert.equal(refused.payload.code,"COORDINATOR_REQUIRED");
  assert.equal(roomById(roomQueryHost,roomId).members.filter(x=>!x.removedAt).length,2);
  const transfer=await approveAndCall("req-transfer","th-main","turn-main","manage_room",{action:"set_coordinator",room:roomId,coordinator:"Rigel"});
  assert.equal(transfer.payload.ok,true);
  assert.equal(roomById(roomQueryHost,roomId).coordinatorBotId,"b-rigel");
  const remove=await approveAndCall("req-remove","th-main","turn-main","manage_room",{action:"remove_members",room:roomId,members:["Orion"]});
  assert.equal(remove.payload.ok,true);
  const autoDelete=await approveAndCall("req-auto-room","th-main","turn-main","manage_room",{action:"delete",room:roomId},true);
  assert.equal(autoDelete.payload.code,"MANUAL_APPROVAL_REQUIRED");
  assert.ok(roomById(roomQueryHost,roomId));
  sql.exec("INSERT INTO check_backs(id,thread_id,room_id,bot_id,fire_at,reason,prompt,created_at) VALUES ('pending-room-wake',?,?,'b-rigel',?,'check','test',?)",roomThreadId,roomId,Date.now()+3600000,now);
  sql.exec("INSERT INTO thread_todos(id,thread_id,items_json,updated_at) VALUES ('room-todo',?,'[]',?)",roomThreadId,now);
  const removeRoom=await approveAndCall("req-remove-room","th-main","turn-main","manage_room",{action:"delete",room:roomId});
  assert.equal(removeRoom.payload.ok,true);
  assert.equal(roomById(roomQueryHost,roomId),undefined);
  assert.equal(one("SELECT id FROM check_backs WHERE id='pending-room-wake'"),undefined);
  assert.equal(one("SELECT id FROM thread_todos WHERE id='room-todo'"),undefined);
  const autoBot=await approveAndCall("req-auto-bot","th-main","turn-main","delete_bot",{target:"Rigel"},true);
  assert.equal(autoBot.payload.code,"MANUAL_APPROVAL_REQUIRED");
  const removeBot=await approveAndCall("req-remove-bot","th-main","turn-main","delete_bot",{target:"Rigel"});
  assert.equal(removeBot.payload.ok,true);
  assert.equal(roomQueryHost.botById("b-rigel"),undefined);
  const protect=await approveAndCall("req-protect","th-main","turn-main","delete_bot",{target:"b-main"});
  assert.equal(protect.payload.code,"BOT_SYSTEM_PROTECTED");
  const invalidModel=await approveAndCall("req-invalid-model","th-main","turn-main","create_bot",{name:"ValidName",roleDescription:"test",instructions:"test",model:"missing-model"});
  assert.equal(invalidModel.payload.code,"MODEL_NOT_FOUND");
  const ambiguous=await approveAndCall("req-ambiguous-model","th-main","turn-main","create_bot",{name:"ValidName",roleDescription:"test",instructions:"test",model:"DeepSeek"});
  assert.equal(ambiguous.payload.code,"MODEL_AMBIGUOUS");
  assert.equal(evaluateApprovalPolicy({tool:"delete_bot",cTool:"delete_bot",summary:"永久删除伙伴",approvalMode:"full"}).action,"ask");
  assert.equal(evaluateApprovalPolicy({tool:"manage_room",cTool:"manage_room",summary:"群聊操作 delete「测试」",approvalMode:"full"}).action,"ask");
});
