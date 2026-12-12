import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { deliverDocument } from "../src/document-delivery.ts";
import { serveAttachment, uploadAttachment } from "../src/threads-store.ts";
import { saveMessage } from "../src/turn-queries.ts";

test("only current daemon can deliver once per call, attachments survive repeated draft flush", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE turns(id, thread_id, daemon_id, status); INSERT INTO turns VALUES('t','thread','d','running');" +
    "CREATE TABLE tool_calls(id, turn_id, tool, status, response_json); CREATE TABLE threads(id); INSERT INTO threads VALUES('thread');" +
    "CREATE TABLE attachments(id, thread_id, name, mime_type, bytes, sha256, storage_ref, content, created_at);" +
    "CREATE TABLE messages(id PRIMARY KEY, thread_id, turn_id, role, text, thought, tools, bot_id, model, round_id, source_message_id, route_kind, delivery_mode, steer_status, steer_error, steer_id, attachments_json, created_at, streaming)");
  for (const id of ["a", "b"]) db.prepare("INSERT INTO tool_calls VALUES(?, 't','document_create','completed',?)").run(id, JSON.stringify({authorized:true}));
  const message = { id: "m", turnId: "t", role: "assistant", threadId: "thread", text: "", thought: "", tools: [], createdAt: 1 };
  const host = {
    botModelForThread: () => "model", defaultModelFallback: () => "model",
    drafts: new Map([["m", { message }]]), publish() {},
    one: (q,...args) => db.prepare(q).get(...args),
    sql: { exec: (q,...args) => db.prepare(q).run(...args) },
  };
  saveMessage(host, message);
  const send = (requestId, daemon = "d") => deliverDocument(host, new Request("http://localhost/api/documents/deliver", {
    method:"POST", headers: { "x-aster-turn-id":"t", "x-aster-daemon-id": daemon, "x-aster-auth":"daemon" },
    body: JSON.stringify({requestId, name: requestId+".txt", mimeType: "text/plain", base64:"YWJj", preview:"abc"}),
  }), body => uploadAttachment(host, body));
  assert.equal((await send("a","other")).status, 403);
  assert.equal((await send("a")).status, 201);
  assert.equal((await send("a")).status, 403);
  assert.equal((await send("b")).status, 201);
  saveMessage(host,message);
  const saved = JSON.parse(db.prepare("SELECT attachments_json FROM messages").get().attachments_json);
  assert.deepEqual(saved.map(x => x.name), ["a.txt", "b.txt"]);
  assert.equal(saved[0].preview, "abc");
  const download = serveAttachment(host, new Request("http://localhost", {headers:{"x-aster-auth":"user"}}), saved[0].id);
  assert.equal(await download.text(), "abc");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM attachments WHERE thread_id='thread'").get().n,2);
});
