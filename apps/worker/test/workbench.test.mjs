import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {dispatchHttpRequest} from "../src/http-router.ts";

test("workbench scopes history, lists generated files and reads measured usage only for users",async t=>{
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  db.exec("CREATE TABLE messages(id,thread_id,role,text,streaming,created_at,attachments_json);ALTER TABLE messages ADD COLUMN bot_id;ALTER TABLE messages ADD COLUMN turn_id;CREATE TABLE turns(model,ended_at,created_at,usage_json,status,id);");
  db.exec("INSERT INTO messages(id,thread_id,role,text,streaming,created_at,attachments_json) VALUES ('a','one','assistant','result',0,42,'[]'),('b','two','user','other',0,39,'[]');");
  db.prepare("INSERT INTO turns VALUES ('m',105,5,?,'completed','t')").run(JSON.stringify({costUsd:.25}));
  const host={query:(sql,...args)=>db.prepare(sql).all(...args)};
  const get=auth=>dispatchHttpRequest(host,new Request("http://localhost/api/workbench?thread=two",{headers:{"x-aster-auth":auth}}));
  assert.equal((await get("daemon")).status,401);
  const result=await (await get("user")).json();
  assert.equal(result.files.length,1);
  assert.equal(result.history.length,1);
  assert.equal(result.history[0].id,"b");
  assert.equal(result.history[0].successful,0);
  db.exec("UPDATE messages SET turn_id='t' WHERE id='b'");
  assert.equal((await (await get("user")).json()).history[0].successful,1);
  assert.deepEqual(result.stats.m,{ms:100,cost:.25});
});
