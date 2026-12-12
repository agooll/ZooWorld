import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { assistantDraft, messagePage, recentRoutingMessages } from "../src/turn-queries.ts";

test("live assistant drafts reuse rows and stay separate by turn", () => {
  let reads = 0;
  const host = { drafts: new Map(), one: (_, id) => {
    reads++;
    return { id, turn_id: id, thread_id: "room", role: "assistant", text: "start" };
  }};
  for (let i = 0; i < 100; i++) assistantDraft(host, "a").message.text += "x";
  assert.equal(reads, 1);
  assert.equal(assistantDraft(host, "a").message.text, "start" + "x".repeat(100));
  assert.equal(assistantDraft(host, "b").message.text, "start");
  host.drafts.delete("a");
  assert.equal(assistantDraft(host, "a").message.text, "start");
  assert.equal(reads, 3);
});

test("routing reads only eight most recent messages with consistent timestamp ties", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE messages(id TEXT, thread_id TEXT, created_at INTEGER, pinned INTEGER DEFAULT 0, text TEXT)");
    const insert = db.prepare("INSERT INTO messages (id, thread_id, created_at) VALUES (?, ?, ?)");
    for (let i = 0; i < 1000; i++) insert.run(String(i).padStart(4,"0"), "room", Math.floor(i / 3));
    insert.run("other", "different", 9999);
    const result = recentRoutingMessages({ query: (sql, id) => db.prepare(sql).all(id) }, "room");
    const host = { query: (sql, ...args) => db.prepare(sql).all(...args) };
    db.exec("UPDATE messages SET pinned=1, text='pin' WHERE id='0001'");
    let page = messagePage(host, "room");
    assert.deepEqual(page.pinSummaries, [{ id: "0001", text: "pin" }]);
    assert.equal(page.messages.length, 60);
    const merged = [...page.messages];
    while (page.older) {
      page = messagePage(host, "room", page.older);
      merged.unshift(...page.messages);
    }
    assert.deepEqual(merged.map(m => Number(m.id)), Array.from({ length: 1000 }, (_, i) => i));
    assert.deepEqual(result.map(m => Number(m.id)), [992,993,994,995,996,997,998,999]);
  } finally { db.close(); }
});
