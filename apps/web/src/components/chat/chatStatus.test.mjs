import assert from "node:assert/strict";
import test from "node:test";
import {
  collectAttentionItems,
  describeLiveBotActivity,
  detectMentionMismatch,
  getTextOnlyAttachmentWarning,
  getUserMessageQueueState,
  shouldShowRoomAutoStatusBar,
  summarizeQueuedWork,
} from "./chatStatus.ts";
import { displayModelLabel, formatModelCodeTag } from "../uiLayout.ts";

test("describeLiveBotActivity reflects approvals, active tools, text output, and model wait accurately", () => {
  const approvalTurn = { id: "t1", status: "waiting_approval" };
  const editActivity = describeLiveBotActivity({
    turn: approvalTurn,
    pendingApprovals: [{ id: "a1", turnId: "t1", tool: "write_file", summary: "写入 config.ts", status: "pending", operation: { kind: "edit" } }],
  });
  assert.equal(editActivity.mood, "waiting");
  assert.equal(editActivity.label, "等你审批 · 修改文件");

  const toolActivity = describeLiveBotActivity({
    turn: { id: "t2", status: "running" },
    message: {
      id: "m1",
      text: "",
      thought: "",
      tools: [{ id: "tool-1", title: "运行测试", status: "running", kind: "exec" }],
      streaming: true,
    },
  });
  assert.equal(toolActivity.mood, "thinking");
  assert.equal(toolActivity.label, "正在调用 运行测试");

  const speaking = describeLiveBotActivity({
    turn: { id: "t3", status: "running" },
    message: { id: "m2", text: "你好", thought: "", tools: [], streaming: true },
  });
  assert.equal(speaking.mood, "speaking");
  assert.equal(speaking.label, "正在回复");

  const waitingModel = describeLiveBotActivity({
    turn: { id: "t4", status: "running" },
    message: { id: "m3", text: "", thought: "", tools: [], streaming: true },
  });
  assert.equal(waitingModel.label, "等待模型");
});

test("summarizeQueuedWork separates follow-up user messages from room multi-bot fanout", () => {
  assert.equal(summarizeQueuedWork([], null, "direct").stopLabel, "停止");

  assert.equal(
    summarizeQueuedWork([{ id: "q1", sourceMessageId: "u2" }, { id: "q2", sourceMessageId: "u3" }], { id: "a1", sourceMessageId: "u1" }, "direct").stopLabel,
    "停止并清空 2 条排队消息",
  );

  // 群聊同一条消息触发多个机器人回复时，显示待执行回复数而非虚假说 N 条消息
  assert.equal(
    summarizeQueuedWork([{ id: "r1", sourceMessageId: "u1" }, { id: "r2", sourceMessageId: "u1" }], { id: "a1", sourceMessageId: "u1" }, "room").stopLabel,
    "停止并取消 2 个待执行回复",
  );

  // 既有当前消息未执行完的成员，又有后续追问消息
  assert.equal(
    summarizeQueuedWork(
      [{ id: "r1", sourceMessageId: "u1" }, { id: "q2", sourceMessageId: "u2" }],
      { id: "a1", sourceMessageId: "u1" },
      "room",
    ).stopLabel,
    "停止并清空 1 条排队（共 2 个待执行回复）",
  );
});

test("getUserMessageQueueState distinguishes queued prompts from steer prompts and running turns", () => {
  const steerMsg = { id: "u-steer", role: "user", deliveryMode: "steer", steerStatus: "submitted" };
  assert.deepEqual(getUserMessageQueueState(steerMsg, {}, [{ id: "t1", sourceMessageId: "u-steer", status: "queued" }]), { queued: false, count: 0 });

  const queuedMsg = { id: "u-q", role: "user" };
  assert.deepEqual(
    getUserMessageQueueState(queuedMsg, {}, [{ id: "t1", sourceMessageId: "u-q", status: "queued" }, { id: "t2", sourceMessageId: "u-q", status: "queued" }]),
    { queued: true, count: 2 },
  );

  assert.deepEqual(
    getUserMessageQueueState(queuedMsg, { t1: { id: "t1", sourceMessageId: "u-q", status: "running" } }, [{ id: "t2", sourceMessageId: "u-q", status: "queued" }]),
    { queued: false, count: 0 },
  );
});

test("detectMentionMismatch flags first-round bot mismatch while ignoring auto handoffs", () => {
  const bots = [
    { id: "b-arch", name: "架构师" },
    { id: "b-res", name: "研究员" },
  ];
  const userMsg = { id: "u1", role: "user", text: "@架构师 看看方案" };

  assert.deepEqual(
    detectMentionMismatch({
      threadKind: "room",
      sourceMessage: userMsg,
      assistantMessage: { id: "a1", role: "assistant", botId: "b-res" },
      turn: { id: "t1", roomAutoReply: false },
      bots,
    }),
    { expectedNames: ["架构师"], actualName: "研究员" },
  );

  // 自动接力轮次不报 mismatch
  assert.equal(
    detectMentionMismatch({
      threadKind: "room",
      sourceMessage: userMsg,
      assistantMessage: { id: "a2", role: "assistant", botId: "b-res" },
      turn: { id: "t2", roomAutoReply: true },
      bots,
    }),
    null,
  );
});

test("collectAttentionItems orders approvals, goals, round limits, and unrecovered failures cleanly", () => {
  const items = collectAttentionItems({
    pendingApprovals: [
      { id: "ap1", threadId: "th-1", botId: "b1", status: "pending", summary: "执行 npm test", createdAt: 100 },
    ],
    attentionTurns: [
      // 同 thread 已有 pending approval，不应重复堆一条 failed 噪音
      { id: "tu-covered", threadId: "th-1", botId: "b1", status: "failed", error: "err", createdAt: 90 },
      { id: "tu-fail", threadId: "th-fail", botId: "b2", status: "failed", failureClass: "unknown", error: "连接中断", createdAt: 80 },
    ],
    rooms: [
      { id: "r1", title: "研发群", threadId: "th-room", roundLimited: true, settings: { autoReplies: 3 }, updatedAt: 70 },
    ],
    threads: [
      { id: "th-1", title: "审批线程" },
      { id: "th-fail", title: "失败线程" },
      { id: "th-room", title: "研发群" },
    ],
    goals: [
      { id: "g1", threadId: "th-goal", title: "重构模块", status: "waiting_review", updatedAt: 60 },
    ],
    bots: [
      { id: "b1", name: "Aster" },
      { id: "b2", name: "架构师" },
    ],
  });

  assert.deepEqual(items.map((item) => item.kind), ["approval", "goal", "round_limit", "failed"]);
  assert.equal(items[0].subtitle, "Aster · 待审批：执行 npm test");
  assert.equal(items[3].subtitle, "架构师 · 结果未知：连接中断");
});

test("displayModelLabel and formatModelCodeTag never leak pi:<uuid>/ prefixes", () => {
  const rawPi = "pi:eca0f83c-29b8-49b2-a8b5-7344961cce76/deepseek-v4.1-flash";
  const labelWithoutCatalog = displayModelLabel(rawPi, []);
  const tag = formatModelCodeTag(rawPi);
  assert.equal(labelWithoutCatalog, "deepseek-v4.1-flash");
  assert.equal(tag, "API · deepseek-v4.1-flash");
  assert.equal(labelWithoutCatalog.includes("eca0f83c"), false);
  assert.equal(tag.includes("eca0f83c"), false);

  const labelWithCatalog = displayModelLabel(rawPi, [{ id: rawPi, label: "DeepSeek V4.1 Flash", provider: "DeepSeek" }]);
  assert.equal(labelWithCatalog, "DeepSeek V4.1 Flash");
});

test("shouldShowRoomAutoStatusBar hides 0/0 status bar when limit is 0 even if paused, and getTextOnlyAttachmentWarning avoids queue hint for goal_instruction", () => {
  assert.equal(shouldShowRoomAutoStatusBar({ running: false, paused: true, limit: 0, used: 0, roundLimited: false }), false);
  assert.equal(shouldShowRoomAutoStatusBar({ running: true, paused: true, limit: 0, used: 0, roundLimited: false }), true);
  assert.equal(shouldShowRoomAutoStatusBar({ running: false, paused: true, limit: 3, used: 0, roundLimited: false }), true);
  assert.equal(shouldShowRoomAutoStatusBar({ running: false, paused: false, limit: 3, used: 2, roundLimited: false }), true);

  assert.equal(getTextOnlyAttachmentWarning("goal_instruction"), "当前步骤备注只支持文字，请移除附件后发送");
  assert.equal(getTextOnlyAttachmentWarning("steer"), "实时引导仅发送文字，请先移除待发送附件或改选「排队发送」。");

  // 多行或超长命令在状态条里应折叠并截断，短名称保持原文
  const longShell = describeLiveBotActivity({
    turn: { id: "t-long", status: "running" },
    message: {
      id: "m-long",
      text: "",
      thought: "",
      tools: [{
        id: "tool-long",
        title: 'Set-Location "D:\\Test\\.aster-rooms\\2a7b930d"\nnpm run build 2>&1 | Select-Object -Last 8',
        status: "running",
        kind: "shell",
      }],
      streaming: true,
    },
  });
  assert.equal(longShell.label.includes("\n"), false);
  assert.equal(longShell.label.endsWith("…"), true);
  assert.equal(longShell.label.length <= 38, true);
});
