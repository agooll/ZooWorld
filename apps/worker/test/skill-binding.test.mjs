import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { migratePersonalAgentSchema } from "../src/schema.ts";
import { buildTurnExecutionPayload } from "../src/turn-context.ts";

function createSkillBindingHarness() {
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
  sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES ('b1', 'Coder', 'Helpful coder', 'opencode/claude-sonnet', ?)", now);
  sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, created_at, updated_at) VALUES ('t1', 'b1', 'Skill Binding Topic', 'opencode/claude-sonnet', 'direct', ?, ?)", now, now);
  sql.exec("INSERT INTO bots(id, name, instructions, model, created_at) VALUES ('b-pi', 'PiBot', 'Pi coder', 'pi:p1/gpt-4o', ?)", now);
  sql.exec("INSERT INTO threads(id, bot_id, title, model, kind, created_at, updated_at) VALUES ('t-pi', 'b-pi', 'Pi Topic', 'pi:p1/gpt-4o', 'direct', ?, ?)", now, now);

  const threadFn = (id) => {
    const r = one("SELECT * FROM threads WHERE id = ?", id);
    if (!r) return undefined;
    return {
      id: r.id,
      title: r.title,
      botId: r.bot_id,
      model: r.model,
      kind: r.kind,
      acpSessionId: r.acp_session_id ?? undefined,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      version: 1,
    };
  };
  let skillsList = [];
  const botById = (id) => {
    const r = one("SELECT * FROM bots WHERE id = ?", id);
    return r ? { id: r.id, name: r.name, instructions: r.instructions, model: r.model, skills: skillsList.filter((s) => !s.botId || s.botId === id), createdAt: r.created_at, updatedAt: r.created_at } : undefined;
  };
  const host = {
    sql, query, one, runTx,
    publish: () => {},
    thread: threadFn,
    allBots: () => [botById("b1"), botById("b-pi")].filter(Boolean),
    botById,
    isRoomMember: () => false,
    memoriesForThread: () => [],
    expectedMemoryVersion: () => "m1:0:0:0",
    room: () => undefined,
    enabledSkills: (botId) => skillsList.filter((s) => s.enabled && (!s.botId || s.botId === botId)),
    userSettings: () => ({ skills: skillsList, daemonEmailPolls: [], quickStarts: [] }),
    availableModels: () => [
      { id: "opencode/claude-sonnet", label: "OC", provider: "opencode", executable: true, contextWindow: 100_000 },
      { id: "pi:p1/gpt-4o", label: "Pi", provider: "pi", engine: "pi", executable: true, contextWindow: 100_000 },
    ],
    listAcpEngines: () => [],
  };
  return { sql, threadFn, botById, host, setSkills: (s) => { skillsList = s; }, now };
}

test("Item 06: Worker injects line-20 skill rules, tracks SHA256 identity rotation, supports on_demand long skills, and respects disable/missing states", () => {
  const h = createSkillBindingHarness();
  const sha = (txt) => createHash("sha256").update(txt).digest("hex");

  const lines = Array.from({ length: 19 }, (_, idx) => `通用说明第 ${idx + 1} 行`);
  lines.push("第20行唯一验收规则：所有响应结尾必须附带 CHECK_LINE_20_PASS");
  const bodyV1 = lines.join("\n");
  const hashV1 = sha(bodyV1);

  h.setSkills([{
    id: "custom:rule20",
    name: "rule20-audit",
    description: "Line 20 audit",
    instructions: bodyV1,
    enabled: true,
    source: "imported",
    sourceTool: "claude",
    sourcePath: "/tmp/skills/rule20-audit/SKILL.md",
    version: "1.0.0",
    contentSha256: hashV1,
    resourceDir: "/tmp/skills/rule20-audit",
    relativeRefs: ["refs/params.json"],
    charCount: bodyV1.length,
    loadMode: "inline",
    readStatus: "ready",
  }]);

  // Both OpenCode and Pi threads receive full line-20 rule + boundSkills + skillBindingTrace
  for (const [tid, bid, model] of [
    ["t1", "b1", "opencode/claude-sonnet"],
    ["t-pi", "b-pi", "pi:p1/gpt-4o"],
  ]) {
    const res = buildTurnExecutionPayload(h.host, {
      thread: h.threadFn(tid),
      bot: h.botById(bid),
      model,
      turnId: `turn-${tid}-1`,
      cutoffCreatedAt: h.now + 100,
      displayText: "按规则审计模块",
      memoryQuery: "审计",
      mode: "execute",
    });
    assert.equal(res.ok, true);
    assert.ok(res.prompt.includes("CHECK_LINE_20_PASS"), `${model} must receive line-20 rule`);
    assert.ok(res.prompt.includes("refs/params.json"), `${model} must expose relative refs`);
    assert.equal(res.boundSkills?.[0]?.contentSha256, hashV1);
    assert.equal(res.skillBindingTrace?.loadedSkills?.[0]?.contentSha256, hashV1);
  }

  // Persist session state for v1, then mutate content while keeping same name
  const firstOc = buildTurnExecutionPayload(h.host, {
    thread: h.threadFn("t1"),
    bot: h.botById("b1"),
    model: "opencode/claude-sonnet",
    turnId: "turn-v1",
    cutoffCreatedAt: h.now + 200,
    displayText: "第一版",
    memoryQuery: "第一版",
    mode: "execute",
  });
  h.sql.exec(
    "UPDATE threads SET acp_session_id = 'sess-v1', acp_identity_version = ?, acp_memory_version = 'm1:0:0:0' WHERE id = 't1'",
    firstOc.identityVersion,
  );

  const bodyV2 = `${bodyV1}\n第21行新增规则：REQUIRED_V2_MARKER`;
  const hashV2 = sha(bodyV2);
  assert.notEqual(hashV1, hashV2);
  h.setSkills([{
    ...h.host.userSettings().skills[0],
    version: "1.1.0",
    instructions: bodyV2,
    contentSha256: hashV2,
    charCount: bodyV2.length,
  }]);

  const afterHashUpdate = buildTurnExecutionPayload(h.host, {
    thread: h.threadFn("t1"),
    bot: h.botById("b1"),
    model: "opencode/claude-sonnet",
    turnId: "turn-v2",
    cutoffCreatedAt: h.now + 300,
    displayText: "第二版",
    memoryQuery: "第二版",
    mode: "execute",
  });
  assert.notEqual(afterHashUpdate.identityVersion, firstOc.identityVersion);
  assert.equal(afterHashUpdate.effectiveAcpSessionId, undefined, "Same-name body change must rotate identityVersion and drop stale session");
  assert.equal(afterHashUpdate.boundSkills?.[0]?.contentSha256, hashV2);

  // Long (>2400 char) skill loads in on_demand mode without dumping entire body inline
  const longBody = `${"长正文说明".repeat(600)}\nTAIL_RULE_SECRET`;
  h.setSkills([{
    ...h.host.userSettings().skills[0],
    instructions: longBody,
    contentSha256: sha(longBody),
    charCount: longBody.length,
    loadMode: "on_demand",
  }]);
  const longRes = buildTurnExecutionPayload(h.host, {
    thread: h.threadFn("t1"),
    bot: h.botById("b1"),
    model: "opencode/claude-sonnet",
    turnId: "turn-long",
    cutoffCreatedAt: h.now + 400,
    displayText: "长技能测试",
    memoryQuery: "长技能",
    mode: "execute",
  });
  assert.equal(longRes.ok, true);
  assert.equal(longRes.boundSkills?.[0]?.loadMode, "on_demand");
  assert.equal(longRes.prompt.includes("TAIL_RULE_SECRET"), false);
  assert.ok(longRes.prompt.includes("/tmp/skills/rule20-audit/SKILL.md"));

  // Disabling skill removes it completely from subsequent turn
  h.setSkills([{ ...h.host.userSettings().skills[0], enabled: false, instructions: bodyV1 }]);
  const disabledRes = buildTurnExecutionPayload(h.host, {
    thread: h.threadFn("t1"),
    bot: h.botById("b1"),
    model: "opencode/claude-sonnet",
    turnId: "turn-disabled",
    cutoffCreatedAt: h.now + 500,
    displayText: "禁用后测试",
    memoryQuery: "禁用后",
    mode: "execute",
  });
  assert.equal(disabledRes.ok, true);
  assert.equal(disabledRes.boundSkills, undefined);
  assert.equal(disabledRes.prompt.includes("CHECK_LINE_20_PASS"), false);
});
