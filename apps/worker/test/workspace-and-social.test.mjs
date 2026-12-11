import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createBot, deleteBot } from "../src/bots-store.ts";
import {
  computeNextStepSuggestion,
  consumeMemberHoldBacklogForRoom,
  executeMemberHoldCommand,
  parseMemberHoldCommand,
  pinMessage,
  reactToMessage,
  recordMutedMentionsToBacklog,
} from "../src/message-social.ts";
import { evaluateApprovalPolicy } from "../src/permissions-policy.ts";
import { createRoom, deleteRoom, updateRoomSettings } from "../src/room-commands.ts";
import { addRoomMember, removeRoomMember } from "../src/room-members.ts";
import { roomById, roomMembers } from "../src/room-queries.ts";
import { migratePersonalAgentSchema } from "../src/schema.ts";
import { listTeamChanges, recordTeamChange, undoTeamChange } from "../src/team-change-receipts.ts";
import {
  getWorkspaceChecks,
  runPostTurnWorkspaceChecks,
  saveWorkspaceChecks,
} from "../src/workspace-extras.ts";

function setupTestDb() {
  const db = new DatabaseSync(":memory:");
  const hasCol = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === col);
  const addCol = (table, col, def) => { if (!hasCol(table, col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`); };
  const query = (q, ...args) => (/^\s*SELECT\b/i.test(q) ? db.prepare(q).all(...args) : (args.length ? db.prepare(q).run(...args) : db.exec(q), []));
  const one = (q, ...args) => query(q, ...args)[0];
  const sql = {
    exec(q, ...args) {
      if (args.length === 0) {
        if (/^\s*SELECT\b/i.test(q)) return { toArray: () => db.prepare(q).all() };
        db.exec(q);
        return { toArray: () => [], rowsWritten: 0 };
      }
      const stmt = db.prepare(q);
      if (/^\s*SELECT\b/i.test(q)) return { toArray: () => stmt.all(...args) };
      const res = stmt.run(...args);
      return { toArray: () => [], rowsWritten: res.changes ?? 0 };
    },
  };
  const metaGet = (k) => { const r = one("SELECT value FROM meta WHERE key = ?", k); return r ? JSON.parse(r.value) : undefined; };
  const metaSet = (k, v) => sql.exec("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", k, JSON.stringify(v));
  migratePersonalAgentSchema({
    sql,
    addColumn: addCol,
    query,
    one,
    metaGet,
    metaSet,
    defaultBotId: () => one("SELECT id FROM bots LIMIT 1")?.id,
  });
  return { db, sql, query, one, metaGet, metaSet };
}

test("TeamChangeReceipt：新建伙伴与建群回执可持久化并一键撤销", async () => {
  const { sql, query, one, metaGet } = setupTestDb();
  const published = [];
  const botsHost = {
    sql,
    query,
    one,
    metaGet,
    publish: (k, p) => published.push({ k, p }),
    thread: () => undefined,
    room: (id) => roomById({ query, one, botById: (bid) => one("SELECT * FROM bots WHERE id = ?", bid) }, id),
    engine: () => ({ id: "opencode", displayName: "OpenCode", defaultModel: "opencode/m", models: [] }),
    isSelectableModel: () => true,
    cancelBotTasksForTarget: () => {},
  };
  const createdRes = createBot(botsHost, { name: "TestQA", roleDescription: "QA", instructions: "Verify" });
  const { bot } = await createdRes.json();
  const teamHost = {
    sql,
    query,
    one,
    publish: (k, p) => published.push({ k, p }),
    botById: (id) => one("SELECT * FROM bots WHERE id = ?", id) ? { id, name: one("SELECT name FROM bots WHERE id = ?", id).name, instructions: "", model: "opencode/m" } : undefined,
    deleteBot: (id) => deleteBot(botsHost, id),
    room: () => undefined,
    deleteRoom: () => new Response(JSON.stringify({ ok: true })),
    updateRoomSettings: () => new Response(JSON.stringify({ ok: true })),
    addRoomMember: () => new Response(JSON.stringify({ ok: true })),
    removeRoomMember: () => new Response(JSON.stringify({ ok: true })),
  };

  const receipt = recordTeamChange(teamHost, {
    threadId: "th-1",
    turnId: "turn-1",
    kind: "create_bot",
    action: "create",
    targetId: bot.id,
    summary: `新建伙伴「${bot.name}」`,
    detail: { botId: bot.id, botName: bot.name },
  });
  assert.equal(listTeamChanges(teamHost, "th-1").length, 1);

  const undoRes = await undoTeamChange(teamHost, receipt.id);
  assert.equal(undoRes.status, 200);
  const undoBody = await undoRes.json();
  assert.ok(undoBody.receipt.undoneAt);
  assert.equal(one("SELECT id FROM bots WHERE id = ?", bot.id), undefined);
  assert.ok(published.some((e) => e.k === "team.change.upsert"));
});

test("MessageSocial：👍/👎 回应自动联动审批、消息置顶与挂起命令 backlog", async () => {
  const { db, sql, query, one } = setupTestDb();
  const now = Date.now();
  const botId = one("SELECT id FROM bots LIMIT 1").id;
  sql.exec(
    "INSERT INTO threads(id, bot_id, title, model, kind, created_at, updated_at) VALUES ('th-s', ?, '测试会话', 'opencode/m', 'direct', ?, ?)",
    botId, now, now,
  );
  sql.exec(
    "INSERT INTO turns(id, thread_id, bot_id, status, model, created_at) VALUES ('t-s', 'th-s', ?, 'waiting_approval', 'opencode/m', ?)",
    botId, now,
  );
  sql.exec(
    "INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, created_at, streaming) VALUES ('m-s', 'th-s', 't-s', 'assistant', '请确认操作', '', '[]', ?, ?, 0)",
    botId, now,
  );
  sql.exec(
    "INSERT INTO approvals(id, turn_id, thread_id, tool, summary, options_json, status, created_at, version) VALUES ('ap-1', 't-s', 'th-s', 'shell', 'run echo', '[]', 'pending', ?, 0)",
    now,
  );

  const approvalCalls = [];
  const published = [];
  const host = {
    sql,
    query,
    one,
    publish: (k, p) => published.push({ k, p }),
    thread: (id) => (id === "th-s" ? { id: "th-s", botId, title: "测试会话", model: "opencode/m", kind: "direct", activeTurnId: "t-s", createdAt: now, updatedAt: now } : undefined),
    answerApproval: (id, decision, version) => {
      approvalCalls.push({ id, decision, version });
      return new Response(JSON.stringify({ ok: true }), { status: 202 });
    },
  };

  const reactRes = reactToMessage(host, "m-s", { emoji: "👍" });
  const reactBody = await reactRes.json();
  assert.equal(reactBody.ok, true);
  assert.equal(reactBody.resolvedApprovalId, "ap-1");
  assert.equal(reactBody.resolvedDecision, "allow");
  assert.equal(approvalCalls[0].decision, "allow");
  assert.equal(reactBody.message.reactions[0].emoji, "👍");

  const pinRes = pinMessage(host, "m-s", { pinned: true });
  const pinBody = await pinRes.json();
  assert.equal(pinBody.message.pinned, true);

  // Room hold / resume & backlog tracking
  const bots = [
    { id: botId, name: "Orion", instructions: "", model: "opencode/m" },
    { id: "b-2", name: "Sirius", instructions: "", model: "opencode/m" },
  ];
  const room = {
    id: "room-h",
    title: "测试群",
    coordinatorBotId: botId,
    threadId: "th-h",
    members: [
      { botId, name: "Orion", model: "opencode/m", role: "coordinator", toolAccess: "approval", joinedAt: now },
      { botId: "b-2", name: "Sirius", model: "opencode/m", role: "member", toolAccess: "approval", muted: true, joinedAt: now },
    ],
    paused: false,
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
  sql.exec(
    "INSERT INTO rooms(id, title, coordinator_bot_id, thread_id, created_at, updated_at) VALUES ('room-h', '测试群', ?, 'th-h', ?, ?)",
    botId, now, now,
  );
  sql.exec("INSERT INTO room_members(room_id, bot_id, role, joined_at, muted) VALUES ('room-h', ?, 'coordinator', ?, 0)", botId, now);
  sql.exec("INSERT INTO room_members(room_id, bot_id, role, joined_at, muted) VALUES ('room-h', 'b-2', 'member', ?, 1)", now);
  const cmdHold = parseMemberHoldCommand("stop @Orion", bots, room);
  assert.equal(cmdHold?.kind, "hold");
  assert.equal(cmdHold?.bot.id, botId);

  const backlogRecorded = recordMutedMentionsToBacklog(
    { sql, allBots: () => bots, room: () => room, publish: (k, p) => published.push({ k, p }) },
    { id: "th-h", botId, roomId: "room-h", title: "话题", model: "opencode/m", kind: "room", createdAt: now, updatedAt: now },
    room,
    "请 @Sirius 帮忙检查这个接口",
    "u-msg-1",
    "用户",
  );
  assert.equal(backlogRecorded, 1);
  const roomQHost = { query, one, botById: (id) => bots.find((b) => b.id === id) };
  const membersWithBacklog = roomMembers(roomQHost, "room-h");
  assert.equal(membersWithBacklog.find((m) => m.botId === "b-2")?.holdBacklogCount, 1);

  const startedTurns = [];
  const holdRes = executeMemberHoldCommand(
    {
      sql,
      query,
      one,
      publish: (k, p) => published.push({ k, p }),
      thread: () => undefined,
      room: () => ({ ...room, members: roomMembers(roomQHost, "room-h") }),
      allBots: () => bots,
      finishTurn: () => {},
      startTurn: (_tid, text, opts) => { startedTurns.push({ text, opts }); return new Response("{}", { status: 201 }); },
    },
    { id: "th-h", botId, roomId: "room-h", title: "话题", model: "opencode/m", kind: "room", createdAt: now, updatedAt: now },
    room,
    { kind: "resume", bot: bots[1] },
    "resume @Sirius",
  );
  assert.equal(holdRes.status, 201);
  assert.equal(startedTurns.length, 1);
  assert.match(startedTurns[0].text, /错过的 1 条提及/);

  // @所有人 全体挂起 + UI 解除静音自动汇总 catch-up
  const holdAll = parseMemberHoldCommand("暂停 @所有人", bots, room);
  assert.equal(holdAll?.kind, "hold");
  assert.equal(holdAll?.targetAll, true);
  assert.equal(holdAll?.targetAll ? holdAll.bots.length : 0, 2);

  const holdAllRes = executeMemberHoldCommand(
    {
      sql,
      query,
      one,
      publish: (k, p) => published.push({ k, p }),
      thread: () => undefined,
      room: () => ({ ...room, members: roomMembers(roomQHost, "room-h") }),
      allBots: () => bots,
      finishTurn: () => {},
      startTurn: (_tid, text, opts) => { startedTurns.push({ text, opts }); return new Response("{}", { status: 201 }); },
    },
    { id: "th-h", botId, roomId: "room-h", title: "话题", model: "opencode/m", kind: "room", createdAt: now, updatedAt: now },
    room,
    holdAll,
    "暂停 @所有人",
  );
  assert.equal(holdAllRes.status, 201);
  const allMutedMembers = roomMembers(roomQHost, "room-h");
  assert.equal(allMutedMembers.every((m) => m.muted), true);

  sql.exec("INSERT INTO threads(id, bot_id, room_id, title, model, kind, created_at, updated_at) VALUES ('th-h', ?, 'room-h', '话题', 'opencode/m', 'room', ?, ?)", botId, now, now);
  const roomWithAllMuted = roomById(roomQHost, "room-h");
  const uiBacklogCount = recordMutedMentionsToBacklog(
    { sql, allBots: () => bots, room: () => roomWithAllMuted, publish: (k, p) => published.push({ k, p }) },
    { id: "th-h", botId, roomId: "room-h", title: "话题", model: "opencode/m", kind: "room", createdAt: now, updatedAt: now },
    roomWithAllMuted,
    "请 @Sirius 补充接口字段",
    "u-ui-1",
    "用户",
  );
  assert.equal(uiBacklogCount, 1);
  const unmuteStarted = [];
  const holdHost = {
    sql,
    query,
    one,
    publish: (k, p) => published.push({ k, p }),
    thread: (id) => (id === "th-h" ? { id: "th-h", botId, roomId: "room-h", title: "话题", model: "opencode/m", kind: "room", createdAt: now, updatedAt: now } : undefined),
    room: (id) => roomById(roomQHost, id),
    allBots: () => bots,
    finishTurn: () => {},
    startTurn: (_tid, text, opts) => { unmuteStarted.push({ text, opts }); return new Response("{}", { status: 201 }); },
  };
  const unmuteRes = updateRoomSettings(
    {
      sql,
      query,
      one,
      runTx: (fn) => { db.exec("BEGIN"); try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } },
      publish: (k, p) => published.push({ k, p }),
      botById: (id) => bots.find((b) => b.id === id),
      allBots: () => bots,
      isSelectableModel: () => true,
      createThread: () => undefined,
      thread: holdHost.thread,
      cancelBotTasksForTarget: () => {},
      onMemberUnmuted: (updatedRoom, targetBotId) => {
        const target = bots.find((b) => b.id === targetBotId);
        const roomThread = holdHost.thread(updatedRoom.threadId);
        if (target && roomThread) consumeMemberHoldBacklogForRoom(holdHost, roomThread.id, updatedRoom, target);
      },
    },
    "room-h",
    { memberMuted: { botId: "b-2", muted: false } },
  );
  assert.equal(unmuteRes.status, 200);
  assert.equal(unmuteStarted.length, 1);
  assert.match(unmuteStarted[0].text, /错过的 1 条提及/);
});

test("evaluateApprovalPolicy 返回清晰询问原因并识别脚本 hash", () => {
  const res = evaluateApprovalPolicy({
    tool: "shell",
    summary: "node scripts/deploy.mjs",
    workspace: "D:/repo",
    descriptor: {
      kind: "shell",
      engineKind: "pi",
      command: "node scripts/deploy.mjs",
      cwd: "D:/repo",
      verified: true,
      reusable: false,
      scriptPath: "D:/repo/scripts/deploy.mjs",
      scriptSha256: "abcdef1234567890abcdef1234567890",
    },
    approvalMode: "ask",
    globalPermissions: {
      read_file: "always",
      list_dir: "always",
      write_file: "ask",
      run_command: "ask",
      web: "ask",
      computer: "ask",
      send_out: "ask",
      read_ai_config: "ask",
      read_messages: "always",
      agent_delegation: "ask",
      connector: "ask",
      network: { allowAll: false, domains: [] },
    },
  });
  assert.equal(res.action, "ask");
  assert.match(res.reason, /abcdef123456/);
});

test("workspaceChecks 保存检查命令并在失败时触发有界自动修复", async () => {
  const { sql, query, one, metaGet, metaSet } = setupTestDb();
  const now = Date.now();
  const botId = one("SELECT id FROM bots LIMIT 1").id;
  sql.exec(
    "INSERT INTO threads(id, bot_id, title, model, kind, cwd, created_at, updated_at) VALUES ('th-c', ?, 'Dev', 'opencode/m', 'direct', 'D:/proj', ?, ?)",
    botId, now, now,
  );
  sql.exec(
    "INSERT INTO turns(id, thread_id, bot_id, status, model, mode, created_at) VALUES ('t-c', 'th-c', ?, 'completed', 'opencode/m', 'execute', ?)",
    botId, now,
  );
  sql.exec(
    "INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, created_at, streaming) VALUES ('m-c', 'th-c', 't-c', 'assistant', 'done', '', '[{\"id\":\"1\",\"title\":\"edit file.ts\",\"status\":\"completed\"}]', ?, ?, 0)",
    botId, now,
  );

  const repairedTurns = [];
  const wsHost = {
    sql,
    query,
    one,
    publish: () => {},
    metaGet,
    metaSet,
    thread: (id) => (id === "th-c" ? { id: "th-c", botId, title: "Dev", model: "opencode/m", kind: "direct", cwd: "D:/proj", createdAt: now, updatedAt: now } : undefined),
    createThread: () => undefined,
    botById: () => undefined,
    allBots: () => [],
    availableModels: () => [],
    turn: (id) => {
      const r = one("SELECT * FROM turns WHERE id = ?", id);
      if (!r) return undefined;
      return {
        id: r.id,
        threadId: r.thread_id,
        botId: r.bot_id,
        status: r.status,
        mode: r.mode,
        autoCheckSummary: r.auto_check_json ? JSON.parse(r.auto_check_json) : undefined,
      };
    },
    turns: () => [],
    startTurn: (_tid, text) => { repairedTurns.push(text); return new Response("{}", { status: 201 }); },
    onlineDaemonRows: () => [{ daemon_id: "d1", connection_epoch: 1 }],
    primaryDaemonId: () => "d1",
    sendToDaemon: (msg) => {
      if (msg.type === "workspace.checks.request") {
        queueMicrotask(() => {
          const w = wsHost.workspaceChecksWaits.get(msg.requestId);
          if (w) {
            clearTimeout(w.timer);
            wsHost.workspaceChecksWaits.delete(msg.requestId);
            w.resolve({
              cwd: msg.cwd,
              ok: true,
              passed: false,
              results: [{ command: "npm test", ok: false, exitCode: 1, durationMs: 20, output: "FAIL foo.test" }],
            });
          }
        });
        return true;
      }
      return false;
    },
    workspaceDiffWaits: new Map(),
    workspaceCommitWaits: new Map(),
    workspaceChecksWaits: new Map(),
    externalSessionsWaits: new Map(),
    externalSessionReadWaits: new Map(),
  };

  const saveRes = saveWorkspaceChecks(wsHost, { cwd: "D:/proj", commands: ["npm test"], repairMode: "auto" });
  assert.equal(saveRes.status, 200);
  const cfg = await getWorkspaceChecks(wsHost, "D:/proj").json();
  assert.deepEqual(cfg.commands, ["npm test"]);

  await runPostTurnWorkspaceChecks(wsHost, "t-c");
  const updatedTurn = wsHost.turn("t-c");
  assert.equal(updatedTurn?.autoCheckSummary?.passed, false);
  assert.equal(repairedTurns.length, 1);
  assert.match(repairedTurns[0], /自动检查修复 1\/2/);

  const suggestion = computeNextStepSuggestion({
    mode: "plan",
    assistantText: "详细计划",
    tools: [],
  });
  assert.match(suggestion ?? "", /方案/);
});
