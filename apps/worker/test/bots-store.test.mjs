import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createBot, deleteBot, updateBot } from "../src/bots-store.ts";
import { serveAttachment, uploadAttachment } from "../src/threads-store.ts";
import { migratePersonalAgentSchema } from "../src/schema.ts";

function setupBotDb(now = 1_700_000_000_000) {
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
  const published = [];
  const host = {
    sql,
    query,
    one,
    metaGet,
    publish: (kind, payload) => published.push({ kind, payload }),
    thread: () => undefined,
    room: () => undefined,
    engine: () => ({ id: "opencode", displayName: "OpenCode", defaultModel: "opencode/m", models: [] }),
    isSelectableModel: () => true,
    cancelBotTasksForTarget: () => {},
  };
  return { sql, one, host, published, now };
}

test("fresh schema seeds default Zoo World bot and deleteBot guards system, coordinator, and direct threads", async () => {
  const { sql, one, host, published, now } = setupBotDb();
  const sysBot = one("SELECT id, name, avatar FROM bots LIMIT 1");
  assert.equal(sysBot.name, "Zoo World");
  assert.equal(sysBot.avatar, "zoo:lion");

  const sysRes = deleteBot(host, sysBot.id);
  assert.equal(sysRes.status, 409);
  assert.equal((await sysRes.json()).code, "BOT_SYSTEM_PROTECTED");

  sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES ('b-vega', 'Vega', '', 'opencode/m', ?)", now);
  sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES ('b-orion', 'Orion', '', 'opencode/m', ?)", now);

  // 正在担任房间协调者时拒绝删除
  sql.exec("INSERT INTO rooms(id, title, coordinator_bot_id, created_at, updated_at, settings_json) VALUES ('r1', '架构组', 'b-vega', ?, ?, '{}')", now, now);
  sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, room_id, created_at, updated_at) VALUES ('t-room', 'b-vega', '话题', 'opencode/m', 'room', 'r1', ?, ?)", now, now);
  const coordRes = deleteBot(host, "b-vega");
  assert.equal(coordRes.status, 409);
  assert.equal((await coordRes.json()).code, "BOT_COORDINATOR");

  // 更换协调者为 Orion 后，旧协调者虽仍挂在房间话题 threads.bot_id 上也应可安全重绑并删除
  sql.exec("UPDATE rooms SET coordinator_bot_id = 'b-orion' WHERE id = 'r1'");
  const delFormerCoord = deleteBot(host, "b-vega");
  assert.equal(delFormerCoord.status, 200);
  assert.equal(one("SELECT bot_id FROM threads WHERE id = 't-room'")?.bot_id, "b-orion");
  assert.equal(one("SELECT id FROM bots WHERE id = 'b-vega'"), undefined);
  assert.equal(published.some((e) => e.kind === "bot.deleted" && e.payload.botId === "b-vega"), true);

  // 有直聊会话时仍拒绝删除
  sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, created_at, updated_at) VALUES ('t-direct', 'b-orion', '直聊', 'opencode/m', 'direct', ?, ?)", now, now);
  sql.exec("UPDATE rooms SET coordinator_bot_id = ? WHERE id = 'r1'", sysBot.id);
  const inUseRes = deleteBot(host, "b-orion");
  assert.equal(inUseRes.status, 409);
  assert.equal((await inUseRes.json()).code, "BOT_IN_USE");
});

test("createBot, updateBot, and uploadAttachment support animal avatars and animated image uploads", async () => {
  const { sql, one, host } = setupBotDb();
  const apngUpload = await uploadAttachment({
    sql,
    query: () => [],
    one,
    transactionSync: (fn) => fn(),
    publish: () => {},
    sendToDaemon: () => false,
    defaultBot: () => undefined,
    botById: () => undefined,
  }, {
    name: "wave.apng",
    mimeType: "image/apng",
    dataUrl: "data:image/apng;base64,iVBORw0KGgo=",
  });
  assert.equal(apngUpload.status, 201);
  const { attachment } = await apngUpload.json();
  const customAvatar = `attachment://${attachment.id}`;

  const created = createBot(host, { name: "猫头鹰架构", avatar: "zoo:owl", model: "opencode/m" });
  assert.equal(created.status, 201);
  const { bot } = await created.json();
  assert.equal(bot.avatar, "zoo:owl");

  const updated = updateBot(host, bot.id, { avatar: customAvatar });
  assert.equal(updated.status, 200);
  assert.equal((await updated.json()).bot.avatar, customAvatar);

  const rejected = updateBot(host, bot.id, { avatar: "https://evil.example/a.gif" });
  assert.equal(rejected.status, 400);
  assert.equal((await rejected.json()).code, "INVALID_AVATAR");
});

test("serveAttachment authorizes multi-mention room turns via shared same-thread source_message_id while staying fail-closed", async () => {
  const { sql, query, one, now } = (() => {
    const setup = setupBotDb();
    const q = (text, ...args) => {
      const stmt = text;
      return setup.host.query(stmt, ...args);
    };
    return { ...setup, query: q };
  })();
  sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES ('b2', 'Orion', '', 'opencode/m', ?)", now);
  sql.exec("INSERT INTO rooms(id, title, coordinator_bot_id, created_at, updated_at, settings_json) VALUES ('r1', '轻量开发组', 'b2', ?, ?, '{}')", now, now);
  sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, room_id, created_at, updated_at) VALUES ('t-room', 'b2', '话题', 'opencode/m', 'room', 'r1', ?, ?)", now, now);
  sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, created_at, updated_at) VALUES ('t-other', 'b2', '其他', 'opencode/m', 'direct', ?, ?)", now, now);

  const threadHost = {
    sql,
    query,
    one,
    transactionSync: (fn) => fn(),
    publish: () => {},
    sendToDaemon: () => false,
    defaultBot: () => undefined,
    botById: () => undefined,
    botModelForThread: () => "opencode/m",
    defaultModelFallback: () => "opencode/m",
    turn: () => undefined,
    primaryDaemonId: () => "local",
    onlineDaemonRows: () => [],
    cancelBotTasksForThread: () => {},
    startTurn: () => new Response(),
    workspaceDiffWaits: new Map(),
    workspaceRevertWaits: new Map(),
  };

  const uploadRes = await uploadAttachment(threadHost, {
    threadId: "t-room",
    name: "resume.pdf",
    mimeType: "application/pdf",
    base64: Buffer.from("%PDF-1.4\n").toString("base64"),
  });
  assert.equal(uploadRes.status, 201);
  const { attachment } = await uploadRes.json();

  // 一条用户消息同时 @ 多个机器人：messages.turn_id 只记在第一个 turn 上，其余 turn 靠 source_message_id 关联。
  sql.exec(
    "INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, source_message_id, attachments_json, created_at) VALUES ('m-user', 't-room', 'turn-1', 'user', '@Rigel @Orion @Sirius 看简历', '', '[]', 'b2', 'm-user', ?, ?)",
    JSON.stringify([attachment]),
    now,
  );
  sql.exec(
    "INSERT INTO turns(id, thread_id, bot_id, status, model, daemon_id, source_message_id, created_at) VALUES ('turn-1', 't-room', 'b2', 'running', 'opencode/m', 'local', 'm-user', ?)",
    now,
  );
  sql.exec(
    "INSERT INTO turns(id, thread_id, bot_id, status, model, daemon_id, source_message_id, created_at) VALUES ('turn-2', 't-room', 'b2', 'running', 'opencode/m', 'local', 'm-user', ?)",
    now + 1,
  );
  sql.exec(
    "INSERT INTO turns(id, thread_id, bot_id, status, model, daemon_id, source_message_id, created_at) VALUES ('turn-cross-thread', 't-other', 'b2', 'running', 'opencode/m', 'local', 'm-user', ?)",
    now + 2,
  );

  const reqFor = (turnId, daemonId = "local") => new Request(`https://aster.test/api/attachments/${attachment.id}`, {
    headers: {
      "x-aster-auth": "daemon",
      "x-aster-turn-id": turnId,
      "x-aster-daemon-id": daemonId,
    },
  });

  assert.equal(serveAttachment(threadHost, reqFor("turn-1"), attachment.id).status, 200);
  assert.equal(serveAttachment(threadHost, reqFor("turn-2"), attachment.id).status, 200);
  assert.equal(serveAttachment(threadHost, reqFor("turn-cross-thread"), attachment.id).status, 403);
  assert.equal(serveAttachment(threadHost, reqFor("turn-2", "other-daemon"), attachment.id).status, 403);
});
