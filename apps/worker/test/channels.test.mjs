import assert from "node:assert/strict";
import { createCipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  createChannel,
  deleteChannel,
  emailPollRules,
  handleChannelWebhook,
  handleDaemonEmailInbound,
  handleDaemonEmailSendResult,
  listChannels,
  notifyChannelTurnFinished,
  testChannelBridge,
  updateChannel,
} from "../src/channels-service.ts";
import { parseFeishuWebhookPayload, parseTelegramUpdate } from "../src/channels-im-adapters.ts";
import { migratePersonalAgentSchema } from "../src/schema.ts";
import { exportStateSnapshot } from "../src/sync-store.ts";

function createChannelsHarness() {
  const db = new DatabaseSync(":memory:");
  const hasColumn = (table, col) =>
    db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === col);
  const addColumn = (table, col, def) => {
    if (!hasColumn(table, col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
  };
  const sql = {
    exec(query, ...bindings) {
      if (bindings.length === 0) {
        if (/^\s*SELECT\b/i.test(query)) return { toArray: () => db.prepare(query).all() };
        db.exec(query);
        return { toArray: () => [] };
      }
      const stmt = db.prepare(query);
      if (/^\s*SELECT\b/i.test(query)) return { toArray: () => stmt.all(...bindings) };
      stmt.run(...bindings);
      return { toArray: () => [] };
    },
  };
  const query = (q, ...b) => sql.exec(q, ...b).toArray();
  const one = (q, ...b) => query(q, ...b)[0];
  const metaGet = (key) => {
    const row = one("SELECT value FROM meta WHERE key = ?", key);
    return row ? JSON.parse(row.value) : undefined;
  };
  const metaSet = (key, value) => {
    sql.exec("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", key, JSON.stringify(value));
  };

  migratePersonalAgentSchema({
    sql,
    addColumn,
    query,
    one,
    metaGet,
    metaSet,
    defaultBotId: () => one("SELECT id FROM bots ORDER BY rowid LIMIT 1")?.id,
  });

  const events = [];
  const dispatched = [];
  let turnCounter = 0;

  const baseThread = one("SELECT id, title, bot_id FROM threads LIMIT 1");

  const host = {
    sql,
    one,
    query,
    runTx(fn) {
      db.exec("BEGIN");
      try {
        const res = fn();
        db.exec("COMMIT");
        return res;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
    publish(kind, payload) {
      events.push({ kind, payload });
    },
    thread(id) {
      const row = one("SELECT * FROM threads WHERE id = ?", id);
      if (!row) return undefined;
      return {
        id: row.id,
        kind: row.kind,
        title: row.title,
        ...(row.room_id ? { roomId: row.room_id } : {}),
        ...(row.archived_at ? { archivedAt: row.archived_at } : {}),
      };
    },
    room(id) {
      const row = one("SELECT * FROM rooms WHERE id = ?", id);
      if (!row) return undefined;
      return {
        id: row.id,
        title: row.title,
        threadId: row.thread_id,
        ...(row.archived_at ? { archivedAt: row.archived_at } : {}),
      };
    },
    async dispatchMessage(threadId, body) {
      turnCounter += 1;
      const turnId = `turn-${turnCounter}`;
      const msgId = `msg-assistant-${turnCounter}`;
      dispatched.push({ threadId, body, turnId });
      sql.exec(
        "INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, created_at) VALUES (?, ?, ?, 'assistant', ?, '', '[]', ?)",
        msgId,
        threadId,
        turnId,
        `已处理外部指令：${turnId}`,
        Date.now(),
      );
      return Response.json({ turn: { id: turnId } }, { status: 201 });
    },
  };

  return { db, sql, query, one, metaGet, metaSet, host, events, dispatched, baseThread };
}

test("channels: stores secrets isolated from read/SSE/sync-store and supports CRUD", async () => {
  const { host, events, one, sql, query, metaGet, metaSet, baseThread } = createChannelsHarness();

  const createRes = createChannel(host, {
    kind: "telegram",
    name: "个人通知机器人",
    targetKind: "thread",
    targetId: baseThread.id,
    allowedSenders: ["@Alice", "123456"],
    botUsername: "@my_aster_bot",
    secrets: {
      botToken: "12345:secret-bot-token",
      webhookSecret: "tg-super-secret",
    },
  });
  assert.equal(createRes.status, 201);
  const created = (await createRes.json()).channel;
  assert.equal(created.botUsername, "my_aster_bot");
  assert.deepEqual(created.secretConfigured, {
    botToken: true,
    webhookSecret: true,
    appSecret: false,
    verificationToken: false,
    encodingAesKey: false,
    robotWebhookUrl: false,
    emailPassword: false,
  });

  // Ensure secrets never appear in listChannels, SSE events, or sync-store snapshots
  const listed = listChannels(host);
  assert.equal(listed.length, 1);
  const serializedAll = JSON.stringify({ listed, events });
  assert.equal(serializedAll.includes("12345:secret-bot-token"), false);
  assert.equal(serializedAll.includes("tg-super-secret"), false);

  const snapshot = exportStateSnapshot({ sql, one, query, runTx: host.runTx, workerInstanceId: () => "w1" });
  const snapStr = JSON.stringify(snapshot);
  assert.equal(snapStr.includes("12345:secret-bot-token"), false);
  assert.equal(snapStr.includes("tg-super-secret"), false);
  void metaGet;
  void metaSet;

  // Partial PATCH preserves existing botToken while clearing webhookSecret when empty string
  const patchRes = updateChannel(host, created.id, {
    name: "已改名通道",
    secrets: { webhookSecret: "" },
  });
  assert.equal(patchRes.status, 200);
  const patched = (await patchRes.json()).channel;
  assert.equal(patched.name, "已改名通道");
  assert.equal(patched.secretConfigured.botToken, true);
  assert.equal(patched.secretConfigured.webhookSecret, false);

  const delRes = deleteChannel(host, created.id);
  assert.equal(delRes.status, 200);
  assert.equal(listChannels(host).length, 0);
});

test("channels: Telegram webhook enforces fail-closed secret verification, sender allowlist, dedup, and reply delivery", async () => {
  const { host, dispatched, one, baseThread } = createChannelsHarness();

  const createRes = createChannel(host, {
    kind: "telegram",
    name: "Telegram 桥",
    targetKind: "thread",
    targetId: baseThread.id,
    allowedSenders: ["alice_ok"],
    secrets: {
      botToken: "999:tg-token",
      webhookSecret: "sec-tok-123",
    },
  });
  const channel = (await createRes.json()).channel;

  const sampleUpdate = {
    update_id: 10001,
    message: {
      message_id: 55,
      chat: { id: -9001, type: "private" },
      from: { id: 777, username: "alice_ok" },
      text: "请帮我看一下磁盘状态",
    },
  };

  // Missing secret header -> 401
  const missingHdr = await handleChannelWebhook(host, "telegram", channel.id, new Request(`https://example.com${channel.webhookPath}`, {
    method: "POST",
    body: JSON.stringify(sampleUpdate),
  }));
  assert.equal(missingHdr.status, 401);

  // Wrong secret -> 401
  const wrongHdr = await handleChannelWebhook(host, "telegram", channel.id, new Request(`https://example.com${channel.webhookPath}`, {
    method: "POST",
    headers: { "x-telegram-bot-api-secret-token": "wrong" },
    body: JSON.stringify(sampleUpdate),
  }));
  assert.equal(wrongHdr.status, 401);

  // Sender outside allowlist -> 200 ignored, no turn created
  const blockedSender = await handleChannelWebhook(host, "telegram", channel.id, new Request(`https://example.com${channel.webhookPath}`, {
    method: "POST",
    headers: { "x-telegram-bot-api-secret-token": "sec-tok-123" },
    body: JSON.stringify({
      update_id: 10002,
      message: { message_id: 56, chat: { id: -9001 }, from: { id: 888, username: "stranger" }, text: "hi" },
    }),
  }));
  assert.equal(blockedSender.status, 200);
  assert.equal((await blockedSender.json()).ignored, "sender_not_allowed");
  assert.equal(dispatched.length, 0);

  // Valid request -> creates turn + delivery
  const okRes = await handleChannelWebhook(host, "telegram", channel.id, new Request(`https://example.com${channel.webhookPath}`, {
    method: "POST",
    headers: { "x-telegram-bot-api-secret-token": "sec-tok-123" },
    body: JSON.stringify(sampleUpdate),
  }));
  assert.equal(okRes.status, 200);
  const okJson = await okRes.json();
  assert.equal(okJson.ok, true);
  assert.equal(okJson.duplicate, false);
  assert.equal(dispatched.length, 1);
  assert.match(dispatched[0].body.text, /<external-message channel="/);
  assert.match(dispatched[0].body.text, /请帮我看一下磁盘状态/);

  // Retry with same update_id -> idempotent dedup
  const dupRes = await handleChannelWebhook(host, "telegram", channel.id, new Request(`https://example.com${channel.webhookPath}`, {
    method: "POST",
    headers: { "x-telegram-bot-api-secret-token": "sec-tok-123" },
    body: JSON.stringify(sampleUpdate),
  }));
  assert.equal(dupRes.status, 200);
  assert.equal((await dupRes.json()).duplicate, true);
  assert.equal(dispatched.length, 1);

  // Turn terminal -> sends outbound reply to Telegram sendMessage API
  const sentCalls = [];
  await notifyChannelTurnFinished(host, okJson.turnId, "completed", undefined, async (url, init) => {
    sentCalls.push({ url, body: JSON.parse(init.body) });
    return Response.json({ ok: true, result: { message_id: 99 } });
  });
  assert.equal(sentCalls.length, 1);
  assert.match(sentCalls[0].url, /api\.telegram\.org\/bot999%3Atg-token\/sendMessage/);
  assert.equal(sentCalls[0].body.chat_id, "-9001");
  assert.deepEqual(sentCalls[0].body.reply_parameters, { message_id: 55 });
  assert.match(sentCalls[0].body.text, /已处理外部指令/);
  assert.equal(one("SELECT status FROM channel_deliveries WHERE turn_id = ?", okJson.turnId).status, "replied");
});

test("channels: Feishu url_verification, SHA-256 signature verification, inbound dispatch, and tenant reply", async () => {
  const { host, dispatched, baseThread } = createChannelsHarness();

  const createRes = createChannel(host, {
    kind: "feishu",
    name: "飞书研发群",
    targetKind: "thread",
    targetId: baseThread.id,
    appId: "cli_app_123",
    secrets: {
      appSecret: "fs_app_secret",
      verificationToken: "fs_verify_tok",
    },
  });
  const channel = (await createRes.json()).channel;

  // url_verification with valid verification token -> echoes challenge
  const challengeRes = await handleChannelWebhook(host, "feishu", channel.id, new Request(`https://example.com${channel.webhookPath}`, {
    method: "POST",
    body: JSON.stringify({ type: "url_verification", token: "fs_verify_tok", challenge: "chal-abc" }),
  }));
  assert.equal(challengeRes.status, 200);
  assert.deepEqual(await challengeRes.json(), { challenge: "chal-abc" });

  // Build valid x-lark-signature payload
  const eventBody = JSON.stringify({
    schema: "2.0",
    header: { event_id: "evt_01", event_type: "im.message.receive_v1", token: "fs_verify_tok" },
    event: {
      sender: { sender_type: "user", sender_id: { open_id: "ou_tester" } },
      message: { message_id: "om_123", chat_id: "oc_chat_888", message_type: "text", content: JSON.stringify({ text: "@_user_1 汇总今日构建状态" }) },
    },
  });
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = "nonce-1";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${ts}${nonce}fs_verify_tok${eventBody}`));
  const signature = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");

  // Tampered signature -> 401
  const badSigRes = await handleChannelWebhook(host, "feishu", channel.id, new Request(`https://example.com${channel.webhookPath}`, {
    method: "POST",
    headers: {
      "x-lark-request-timestamp": ts,
      "x-lark-request-nonce": nonce,
      "x-lark-signature": "0000deadbeef",
    },
    body: eventBody,
  }));
  assert.equal(badSigRes.status, 401);

  // Valid signature -> creates turn
  const goodRes = await handleChannelWebhook(host, "feishu", channel.id, new Request(`https://example.com${channel.webhookPath}`, {
    method: "POST",
    headers: {
      "x-lark-request-timestamp": ts,
      "x-lark-request-nonce": nonce,
      "x-lark-signature": signature,
    },
    body: eventBody,
  }));
  assert.equal(goodRes.status, 200);
  const goodJson = await goodRes.json();
  assert.equal(goodJson.ok, true);
  assert.equal(dispatched.length, 1);
  assert.match(dispatched[0].body.text, /汇总今日构建状态/);
  assert.doesNotMatch(dispatched[0].body.text, /@_user_1/);

  // Turn terminal -> tenant_access_token + /open-apis/im/v1/messages
  const feishuCalls = [];
  await notifyChannelTurnFinished(host, goodJson.turnId, "completed", undefined, async (url, init) => {
    feishuCalls.push({ url, body: JSON.parse(init.body), auth: init.headers?.authorization });
    if (String(url).includes("tenant_access_token")) {
      return Response.json({ code: 0, tenant_access_token: "t-token-99" });
    }
    return Response.json({ code: 0, data: { message_id: "om_reply" } });
  });
  assert.equal(feishuCalls.length, 2);
  assert.match(feishuCalls[0].url, /tenant_access_token\/internal/);
  assert.equal(feishuCalls[1].auth, "Bearer t-token-99");
  assert.equal(feishuCalls[1].body.receive_id, "oc_chat_888");
  assert.match(JSON.parse(feishuCalls[1].body.content).text, /已处理外部指令/);

  // Self-test dry_run & dispatch work without external webhook
  const dryRes = await testChannelBridge(host, channel.id, { mode: "dry_run" });
  assert.equal(dryRes.status, 200);
  assert.equal((await dryRes.json()).ok, true);

  const simRes = await testChannelBridge(host, channel.id, { mode: "dispatch", text: "本地模拟测试" });
  assert.equal(simRes.status, 200);
  const simJson = await simRes.json();
  assert.equal(simJson.mode, "dispatch");
  assert.equal(dispatched.length, 2);
});

test("channels: parser ignores bots and unsupported updates safely", () => {
  assert.equal(parseTelegramUpdate({ update_id: 1, message: { chat: { id: 1 }, from: { is_bot: true }, text: "bot" } }).kind, "ignore");
  assert.equal(parseTelegramUpdate({ update_id: 2, my_chat_member: {} }).kind, "ignore");
  assert.equal(parseFeishuWebhookPayload({ header: { event_type: "im.chat.disbanded_v1" }, event: {} }).kind, "ignore");
  assert.equal(parseFeishuWebhookPayload({
    header: { event_type: "im.message.receive_v1" },
    event: { sender: { sender_type: "app" }, message: { chat_id: "oc_1", message_type: "text", content: '{"text":"loop"}' } },
  }).kind, "ignore");
});

function encryptWeComTestPayload(encodingAesKey, corpId, plaintext) {
  const aesKey = Buffer.from(`${encodingAesKey}=`, "base64");
  const iv = aesKey.subarray(0, 16);
  const rand16 = randomBytes(16);
  const msgBuf = Buffer.from(plaintext, "utf8");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(msgBuf.length, 0);
  const corpBuf = Buffer.from(corpId, "utf8");
  const raw = Buffer.concat([rand16, lenBuf, msgBuf, corpBuf]);
  const blockSize = 32;
  const padAmount = blockSize - (raw.length % blockSize);
  const padBuf = Buffer.alloc(padAmount, padAmount);
  const padded = Buffer.concat([raw, padBuf]);
  const cipher = createCipheriv("aes-256-cbc", aesKey, iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString("base64");
}

test("channels: DingTalk HMAC verification, sessionWebhook SSRF guard, and outbound reply", async () => {
  const { host, dispatched, baseThread } = createChannelsHarness();
  const appSecret = "SEC_dingtalk_test_secret";
  const createRes = createChannel(host, {
    kind: "dingtalk",
    name: "钉钉项目群",
    targetKind: "thread",
    targetId: baseThread.id,
    secrets: { appSecret },
  });
  const channel = (await createRes.json()).channel;
  assert.equal(channel.webhookPath.startsWith("/api/webhooks/dingtalk/"), true);

  const ts = String(Date.now());
  const sign = createHmac("sha256", appSecret).update(`${ts}\n${appSecret}`).digest("base64");

  const badSig = await handleChannelWebhook(host, "dingtalk", channel.id, new Request(`https://example.com${channel.webhookPath}`, {
    method: "POST",
    headers: { timestamp: ts, sign: "bad" },
    body: JSON.stringify({ msgtype: "text", text: { content: "hi" }, conversationId: "cid-1", senderId: "s1" }),
  }));
  assert.equal(badSig.status, 401);

  const validRes = await handleChannelWebhook(host, "dingtalk", channel.id, new Request(`https://example.com${channel.webhookPath}`, {
    method: "POST",
    headers: { timestamp: ts, sign },
    body: JSON.stringify({
      msgtype: "text",
      msgId: "dt-msg-1",
      conversationId: "cid-ding-99",
      senderStaffId: "staff_01",
      senderNick: "李四",
      sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=abc",
      text: { content: "帮我看下昨日线上报错" },
    }),
  }));
  assert.equal(validRes.status, 200);
  const validJson = await validRes.json();
  assert.equal(dispatched.length, 1);
  assert.match(dispatched[0].body.text, /来自 钉钉/);

  const dingCalls = [];
  await notifyChannelTurnFinished(host, validJson.turnId, "completed", undefined, async (url, init) => {
    dingCalls.push({ url, body: JSON.parse(init.body) });
    return Response.json({ errcode: 0, errmsg: "ok" });
  });
  assert.equal(dingCalls.length, 1);
  assert.equal(dingCalls[0].url, "https://oapi.dingtalk.com/robot/sendBySession?session=abc");
  assert.match(dingCalls[0].body.text.content, /已处理外部指令/);

  // Untrusted sessionWebhook (SSRF attempt) must be stripped
  const ssrfRes = await handleChannelWebhook(host, "dingtalk", channel.id, new Request(`https://example.com${channel.webhookPath}`, {
    method: "POST",
    headers: { timestamp: ts, sign },
    body: JSON.stringify({
      msgtype: "text",
      msgId: "dt-msg-ssrf",
      conversationId: "cid-ding-99",
      senderStaffId: "staff_01",
      sessionWebhook: "http://127.0.0.1:8787/internal",
      text: { content: "ssrf check" },
    }),
  }));
  const ssrfJson = await ssrfRes.json();
  await notifyChannelTurnFinished(host, ssrfJson.turnId, "completed", undefined, async () => {
    throw new Error("should not call untrusted sessionWebhook");
  });
});

test("channels: WeCom GET echostr decrypt, POST encrypted XML 32-byte PKCS#7 decrypt, and app reply", async () => {
  const { host, dispatched, baseThread } = createChannelsHarness();
  const token = "wecom_tok_123";
  const corpId = "ww_test_corp_01";
  const aesKey = randomBytes(32).toString("base64").replace(/=+$/, "");
  assert.equal(aesKey.length, 43);

  const createRes = createChannel(host, {
    kind: "wecom",
    name: "企微助手",
    targetKind: "thread",
    targetId: baseThread.id,
    appId: corpId,
    wecomAgentId: "1000002",
    secrets: {
      appSecret: "wc_corp_secret",
      verificationToken: token,
      encodingAesKey: aesKey,
    },
  });
  const channel = (await createRes.json()).channel;

  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = "wc-nonce";
  const echostrCipher = encryptWeComTestPayload(aesKey, corpId, "echostr_verified_999");
  const getSig = createHash("sha1").update([token, ts, nonce, echostrCipher].sort().join("")).digest("hex");

  const getUrl = `https://example.com${channel.webhookPath}?msg_signature=${getSig}&timestamp=${ts}&nonce=${nonce}&echostr=${encodeURIComponent(echostrCipher)}`;
  const challengeRes = await handleChannelWebhook(host, "wecom", channel.id, new Request(getUrl, { method: "GET" }));
  assert.equal(challengeRes.status, 200);
  assert.equal(await challengeRes.text(), "echostr_verified_999");

  const innerXml = "<xml><FromUserName><![CDATA[ZhangSan]]></FromUserName><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[今天发布进展如何]]></Content><MsgId>wc-msg-1</MsgId></xml>";
  const postCipher = encryptWeComTestPayload(aesKey, corpId, innerXml);
  const postSig = createHash("sha1").update([token, ts, nonce, postCipher].sort().join("")).digest("hex");
  const postRes = await handleChannelWebhook(host, "wecom", channel.id, new Request(
    `https://example.com${channel.webhookPath}?msg_signature=${postSig}&timestamp=${ts}&nonce=${nonce}`,
    { method: "POST", body: `<xml><Encrypt><![CDATA[${postCipher}]]></Encrypt></xml>` },
  ));
  assert.equal(postRes.status, 200);
  const postJson = await postRes.json();
  assert.equal(dispatched.length, 1);
  assert.match(dispatched[0].body.text, /来自 企业微信 · ZhangSan/);
  assert.match(dispatched[0].body.text, /今天发布进展如何/);

  const wcCalls = [];
  await notifyChannelTurnFinished(host, postJson.turnId, "completed", undefined, async (url, init) => {
    wcCalls.push({ url, body: init?.body ? JSON.parse(init.body) : null });
    if (String(url).includes("/cgi-bin/gettoken")) return Response.json({ errcode: 0, access_token: "wc-access-1" });
    return Response.json({ errcode: 0, errmsg: "ok" });
  });
  assert.equal(wcCalls.length, 2);
  assert.equal(wcCalls[1].body.touser, "ZhangSan");
  assert.equal(wcCalls[1].body.agentid, 1000002);
});

test("channels: QQ email config isolates auth code, syncs poll rules, handles inbound, and triggers SMTP reply", async () => {
  const { host, dispatched, baseThread, one } = createChannelsHarness();
  const syncedBatches = [];
  const sentEmails = [];
  host.syncEmailRules = (rules) => syncedBatches.push(rules);
  host.testEmailConnection = async (cfg) => ({
    ok: true,
    message: `已连接 ${cfg.emailAddress}`,
  });
  host.sendEmailReply = (payload) => {
    sentEmails.push(payload);
    return true;
  };

  const createRes = createChannel(host, {
    kind: "email",
    name: "我的 QQ 邮箱",
    targetKind: "thread",
    targetId: baseThread.id,
    allowedSenders: ["boss@qq.com"],
    emailConfig: {
      preset: "qq",
      emailAddress: "me@qq.com",
      imapHost: "imap.qq.com",
      imapPort: 993,
      imapTls: true,
      smtpHost: "smtp.qq.com",
      smtpPort: 465,
      smtpTls: true,
      pollIntervalSec: 45,
      autoReply: true,
    },
    secrets: { emailPassword: "qq_16_auth_secret" },
  });
  assert.equal(createRes.status, 201);
  const channel = (await createRes.json()).channel;
  assert.equal(channel.secretConfigured.emailPassword, true);
  assert.equal(JSON.stringify(listChannels(host)).includes("qq_16_auth_secret"), false);
  assert.equal(syncedBatches.length, 1);
  assert.equal(emailPollRules(host).length, 1);

  const probeRes = await testChannelBridge(host, channel.id, { mode: "dry_run" });
  assert.equal(probeRes.status, 200);
  assert.match((await probeRes.json()).message, /已连接 me@qq\.com/);

  // Unauthorized sender email skipped; allowed sender email creates turn
  await handleDaemonEmailInbound(host, {
    channelId: channel.id,
    maxUid: 21,
    emails: [
      { uid: 20, messageId: "<spam@evil.com>", fromAddress: "spam@evil.com", subject: "Ad", text: "buy", attachmentNames: [] },
      { uid: 21, messageId: "<boss@qq.com>", fromAddress: "boss@qq.com", fromName: "老板", subject: "报销确认", text: "请核对发票明细", attachmentNames: ["fee.xlsx"] },
    ],
  });
  assert.equal(dispatched.length, 1);
  assert.match(dispatched[0].body.text, /来自邮箱 · 老板 <boss@qq\.com>/);
  assert.match(dispatched[0].body.text, /fee\.xlsx/);

  await notifyChannelTurnFinished(host, dispatched[0].turnId, "completed");
  assert.equal(sentEmails.length, 1);
  assert.equal(sentEmails[0].to, "boss@qq.com");
  assert.equal(sentEmails[0].subject, "Re: 报销确认");
  assert.equal(sentEmails[0].inReplyTo, "<boss@qq.com>");

  handleDaemonEmailSendResult(host, { deliveryId: sentEmails[0].deliveryId, channelId: channel.id, ok: true });
  assert.equal(one("SELECT status FROM channel_deliveries WHERE turn_id = ?", dispatched[0].turnId).status, "replied");
});

