import assert from "node:assert/strict";
import test from "node:test";
import { intersectTurnCapabilities, DEFAULT_GLOBAL_PERMISSIONS } from "../../../packages/protocol/src/index.ts";
import { executeManageSkill } from "../src/c-tools-skills.ts";
import { evaluateApprovalPolicy } from "../src/permissions-policy.ts";

function makeMockCtx(initialBot, initialRoom) {
  let bot = { ...initialBot };
  let room = initialRoom ? { ...initialRoom, settings: { ...(initialRoom.settings ?? {}) } } : undefined;
  const replies = [];
  const rejections = [];

  const ctx = {
    botById: (id) => (id === bot.id ? bot : undefined),
    allBots: () => [bot],
    room: (id) => (room && room.id === id ? room : undefined),
    updateBot: (botId, body) => {
      if (botId !== bot.id) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      bot = { ...bot, skills: body.skills };
      return new Response(JSON.stringify({ bot }), { status: 200 });
    },
    updateRoomSettings: (roomId, body) => {
      if (!room || room.id !== roomId) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      room = {
        ...room,
        settings: {
          ...room.settings,
          memberSkillCustomizations: {
            ...(room.settings?.memberSkillCustomizations ?? {}),
            ...(body.memberSkillCustomizations ?? {}),
          },
        },
      };
      return new Response(JSON.stringify({ room }), { status: 200 });
    },
    recordTrace: () => true,
    replyToolCall: (_reqId, _binding, payload) => replies.push(payload),
    rejectToolCall: (_msg, _binding, code, error) => rejections.push({ code, error }),
  };

  return { ctx, getBot: () => bot, getRoom: () => room, replies, rejections };
}

function makeCall(args, threadKind = "direct", roomId = undefined) {
  return {
    message: { type: "tool.call", requestId: "req-1", turnId: "turn-1", tool: "manage_skill", args },
    binding: { daemonId: "d-1", connectionEpoch: 1 },
    claimed: {
      turnRow: {},
      turn: { id: "turn-1" },
      thread: { id: "th-1", kind: threadKind, roomId, botId: "bot-vega" },
      roomId,
      turnBotId: "bot-vega",
      sessionId: "ses-1",
      args,
      argsDigest: "abc",
      startedAt: Date.now(),
      approvalId: "appr-1",
      finishCall: () => {},
    },
  };
}

test("manage_skill creates, upserts, toggles, deletes custom skills and protects builtin skills", async () => {
  const { ctx, getBot, replies, rejections } = makeMockCtx({
    id: "bot-vega",
    name: "Vega",
    instructions: "架构师",
    model: "pi:p/m",
    system: false,
  });

  // 1. Create custom skill
  let call = makeCall({
    action: "create",
    name: "接口安全核查",
    description: "每次评审 API 时检查鉴权、越权与输入边界",
    instructions: "1. 检查所有接口鉴权中间件\n2. 核对资源归属校验",
  });
  await executeManageSkill(ctx, call.message, call.binding, call.claimed);
  assert.equal(rejections.length, 0);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].ok, true);
  assert.equal(replies[0].result.action, "created");
  const createdSkill = getBot().skills.find((s) => s.name === "接口安全核查");
  assert.ok(createdSkill);
  assert.equal(createdSkill.source, "custom");
  assert.equal(createdSkill.enabled, true);

  // 2. Calling create again with same name updates in place without duplicating
  call = makeCall({
    action: "create",
    name: "接口安全核查",
    instructions: "1. 检查鉴权\n2. 核对越权\n3. 校验速率限制",
  });
  await executeManageSkill(ctx, call.message, call.binding, call.claimed);
  assert.equal(replies[1].result.action, "updated");
  assert.equal(getBot().skills.filter((s) => s.name === "接口安全核查").length, 1);
  assert.match(getBot().skills.find((s) => s.name === "接口安全核查").instructions, /速率限制/);

  // 3. Toggle custom skill off
  call = makeCall({ action: "toggle", name: "接口安全核查", enabled: false });
  await executeManageSkill(ctx, call.message, call.binding, call.claimed);
  assert.equal(getBot().skills.find((s) => s.name === "接口安全核查").enabled, false);

  // 4. Reject deleting builtin skill
  call = makeCall({ action: "delete", skillId: "builtin:fullstack-impl" });
  await executeManageSkill(ctx, call.message, call.binding, call.claimed);
  assert.equal(rejections.at(-1).code, "BUILTIN_IMMUTABLE");

  // 5. Delete custom skill
  call = makeCall({ action: "delete", skillId: createdSkill.id });
  await executeManageSkill(ctx, call.message, call.binding, call.claimed);
  assert.equal(getBot().skills.some((s) => s.id === createdSkill.id), false);
});

test("manage_skill supports room-scoped customization, capability intersection, and policy guards", async () => {
  const { ctx, getRoom, replies } = makeMockCtx(
    { id: "bot-vega", name: "Vega", instructions: "", model: "pi:p/m" },
    { id: "room-1", title: "架构与安全组", coordinatorBotId: "bot-vega", threadId: "th-1", members: [], settings: {} },
  );

  const call = makeCall(
    {
      action: "create",
      scope: "room",
      name: "本群发布前清单",
      instructions: "发布前必须核对回滚方案与迁移脚本。",
    },
    "room",
    "room-1",
  );
  await executeManageSkill(ctx, call.message, call.binding, call.claimed);
  assert.equal(replies[0].ok, true);
  assert.equal(replies[0].result.scope, "room");
  const roomSkills = getRoom().settings.memberSkillCustomizations["bot-vega"];
  assert.ok(roomSkills.some((s) => s.name === "本群发布前清单" && s.enabled === true));

  // Policy: auto-allow for normal turns, deny for readonly room member
  assert.equal(
    evaluateApprovalPolicy({
      tool: "manage_skill",
      summary: "管理技能 (create)",
      cTool: "manage_skill",
      globalPermissions: DEFAULT_GLOBAL_PERMISSIONS,
      memberReadonly: false,
    }).action,
    "auto_allow",
  );
  assert.equal(
    evaluateApprovalPolicy({
      tool: "manage_skill",
      summary: "管理技能 (create)",
      cTool: "manage_skill",
      globalPermissions: DEFAULT_GLOBAL_PERMISSIONS,
      memberReadonly: true,
    }).action,
    "deny",
  );

  // Capability intersection includes manage_skill
  const cap = intersectTurnCapabilities({
    engineCaps: {
      receiveContext: true,
      memorySearch: true,
      memoryPropose: true,
      delegate: true,
      readHandoff: true,
      browserControl: true,
      documentTools: true,
    },
    permissions: DEFAULT_GLOBAL_PERMISSIONS,
    threadKind: "direct",
    mode: "execute",
    readonly: false,
    isGoalTurn: false,
  });
  assert.ok(cap.allowedCTools.includes("manage_skill"));
});
