import test from "node:test";
import assert from "node:assert/strict";
import {
  buildRoomDecisionPrompt,
  heuristicRoomDecision,
  isStandaloneAckMessage,
  parseDecisionResponseJson,
  resolveSmartRoomDecision,
} from "../src/room-decision.ts";

const BOTS = [
  {
    id: "coord",
    name: "架构师",
    roleDescription: "负责系统架构设计与团队统筹",
    instructions: "梳理架构方案、模块边界和分工",
    model: "opencode-go/deepseek-v4.1-flash",
  },
  {
    id: "db",
    name: "数据顾问",
    roleDescription: "专注 SQL 优化、PostgreSQL 索引与数据库迁移",
    instructions: "排查慢查询、索引设计和表结构演进",
    model: "opencode-go/deepseek-v4.1-flash",
  },
  {
    id: "qa",
    name: "测试员",
    roleDescription: "编写单元测试、回归测试用例和缺陷复现",
    instructions: "核对边界条件和失败场景",
    model: "opencode-go/deepseek-v4.1-flash",
  },
];

function makeRoom(overrides = {}) {
  return {
    id: "room-1",
    title: "核心研发群",
    coordinatorBotId: "coord",
    threadId: "t-1",
    members: [
      { botId: "coord", name: "架构师", model: "m", role: "coordinator", joinedAt: 1 },
      { botId: "db", name: "数据顾问", model: "m", role: "member", joinedAt: 2 },
      { botId: "qa", name: "测试员", model: "m", role: "member", joinedAt: 3 },
    ],
    settings: { announcement: "", autoReplies: 1, routingMode: "smart", skills: [], folders: [] },
    version: 1,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

test("isStandaloneAckMessage 识别纯礼貌确认并放行带问号或明确请求", () => {
  assert.equal(isStandaloneAckMessage("收到"), true);
  assert.equal(isStandaloneAckMessage("好的，谢谢！"), true);
  assert.equal(isStandaloneAckMessage("👍"), true);
  assert.equal(isStandaloneAckMessage("ok!"), true);
  assert.equal(isStandaloneAckMessage("收到，下一步怎么查索引？"), false);
  assert.equal(isStandaloneAckMessage("好的帮我看下报错"), false);
});

test("parseDecisionResponseJson 仅允许在场未静音候选并过滤越权 ID", () => {
  const allowed = new Set(["coord", "db"]);
  assert.deepEqual(
    parseDecisionResponseJson('```json\n{"action":"respond","botIds":["db","evil-bot"],"reason":"匹配SQL"}\n```', allowed),
    { action: "respond", botIds: ["db"], reason: "匹配SQL" },
  );
  assert.deepEqual(
    parseDecisionResponseJson('{"action":"silence","botIds":["db"],"reason":"无需抢答"}', allowed),
    { action: "silence", botIds: [], reason: "无需抢答" },
  );
  assert.equal(parseDecisionResponseJson('{"action":"respond","botIds":["evil"]}', allowed), null);
});

test("heuristicRoomDecision 支持静音、专长路由、上下文连续性与全员静音静默", () => {
  const room = makeRoom();
  const ack = heuristicRoomDecision({ text: "收到，辛苦啦", room, bots: BOTS, recentMessages: [] });
  assert.equal(ack.action, "silence");
  assert.deepEqual(ack.botIds, []);

  const sqlTurn = heuristicRoomDecision({
    text: "帮我排查一下这张表的 PostgreSQL 慢查询和复合索引顺序",
    room,
    bots: BOTS,
    recentMessages: [],
  });
  assert.equal(sqlTurn.action, "respond");
  assert.deepEqual(sqlTurn.botIds, ["db"]);

  const followup = heuristicRoomDecision({
    text: "那为什么这一步会这样？",
    room,
    bots: BOTS,
    recentMessages: [
      { id: "m1", threadId: "t-1", role: "assistant", text: "测试发现边界遗漏", thought: "", tools: [], botId: "qa", createdAt: 10 },
    ],
  });
  assert.equal(followup.action, "respond");
  assert.deepEqual(followup.botIds, ["qa"]);

  const allMutedRoom = makeRoom({
    members: room.members.map((m) => ({ ...m, muted: true })),
  });
  const silenced = heuristicRoomDecision({ text: "看看架构怎么改", room: allMutedRoom, bots: BOTS, recentMessages: [] });
  assert.equal(silenced.action, "silence");
});

test("resolveSmartRoomDecision 优先采用 Decision Model 合法指派，拒绝已静音或非法 ID 并优雅降级", async () => {
  const room = makeRoom({
    members: [
      { botId: "coord", name: "架构师", model: "m", role: "coordinator", joinedAt: 1 },
      { botId: "db", name: "数据顾问", model: "m", role: "member", muted: true, joinedAt: 2 },
      { botId: "qa", name: "测试员", model: "m", role: "member", joinedAt: 3 },
    ],
  });
  let capturedPrompt = "";
  const llmChosen = await resolveSmartRoomDecision({
    text: "这段需求请安排一下验证方案",
    room,
    bots: BOTS,
    recentMessages: [],
    requestDecision: async (prompt) => {
      capturedPrompt = prompt;
      return { action: "respond", botIds: ["qa"], reason: "测试专长匹配" };
    },
  });
  assert.equal(llmChosen.source, "llm");
  assert.deepEqual(llmChosen.botIds, ["qa"]);
  assert.equal(capturedPrompt.includes("数据顾问"), false);

  const rejectedMuted = await resolveSmartRoomDecision({
    text: "帮我看下数据库",
    room,
    bots: BOTS,
    recentMessages: [],
    requestDecision: async () => ({ action: "respond", botIds: ["db"], reason: "越权挑选已静音成员" }),
  });
  assert.equal(rejectedMuted.source, "heuristic");
  assert.equal(rejectedMuted.botIds.includes("db"), false);

  const built = buildRoomDecisionPrompt({
    text: "需要并发测压吗",
    room,
    candidates: [{ bot: BOTS[2], member: room.members[2] }],
    recentMessages: [],
  });
  assert.match(built, /测试员/);
});
