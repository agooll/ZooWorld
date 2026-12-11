import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_ROOM_SHARED_CHARS,
  MAX_ROOM_SHARED_MESSAGES,
  formatSharedRoomTranscript,
} from "../src/room-interaction.ts";

const BOTS = [
  { id: "bot-a", name: "mansss", instructions: "", model: "opencode-go/deepseek-v4.1-flash" },
  { id: "bot-b", name: "架构师", instructions: "", model: "opencode-go/deepseek-v4.1-flash" },
];

function makeMsg(id, role, text, botId) {
  return {
    id,
    threadId: "thread-1",
    role,
    text,
    thought: "",
    tools: [],
    ...(botId ? { botId } : {}),
    createdAt: 1,
    streaming: false,
  };
}

test("formatSharedRoomTranscript rejects single oversized 100000-char message under default 16000 limit", () => {
  const huge = makeMsg("m1", "user", "x".repeat(100_000));
  const result = formatSharedRoomTranscript([huge], BOTS);
  assert.equal(result.text, "");
  assert.equal(result.text.length <= MAX_ROOM_SHARED_CHARS, true);
  assert.deepEqual(result.includedMessageIds, []);
});

test("formatSharedRoomTranscript skips oversized newest message while keeping older fitting messages", () => {
  const older = makeMsg("m1", "user", "较早的正常消息");
  const mid = makeMsg("m2", "assistant", "架构师的简短回复", "bot-b");
  const newestHuge = makeMsg("m3", "user", "y".repeat(100_000));

  const result = formatSharedRoomTranscript([older, mid, newestHuge], BOTS);
  assert.equal(result.text.length <= MAX_ROOM_SHARED_CHARS, true);
  assert.deepEqual(result.includedMessageIds, ["m1", "m2"]);
  assert.equal(result.text, "[用户 (msg:m1)]:\n较早的正常消息\n\n[成员 架构师 (msg:m2)]:\n架构师的简短回复");
});

test("formatSharedRoomTranscript skips oversized middle message without truncating or corrupting order/IDs", () => {
  const m1 = makeMsg("m1", "user", "第一条");
  const m2 = makeMsg("m2", "assistant", "z".repeat(20_000), "bot-a");
  const m3 = makeMsg("m3", "assistant", "第三条", "bot-b");

  const result = formatSharedRoomTranscript([m1, m2, m3], BOTS);
  assert.equal(result.text.length <= MAX_ROOM_SHARED_CHARS, true);
  assert.deepEqual(result.includedMessageIds, ["m1", "m3"]);
  assert.equal(result.text, "[用户 (msg:m1)]:\n第一条\n\n[成员 架构师 (msg:m3)]:\n第三条");
});

test("formatSharedRoomTranscript enforces exact single-message boundary including label length", () => {
  const prefix = "[用户 (msg:m1)]:\n";
  const exactText = "a".repeat(MAX_ROOM_SHARED_CHARS - prefix.length);
  const exactMsg = makeMsg("m1", "user", exactText);
  const exactResult = formatSharedRoomTranscript([exactMsg], BOTS);
  assert.equal(exactResult.text.length, MAX_ROOM_SHARED_CHARS);
  assert.deepEqual(exactResult.includedMessageIds, ["m1"]);

  const overByOne = makeMsg("m1", "user", "a".repeat(MAX_ROOM_SHARED_CHARS - prefix.length + 1));
  const overResult = formatSharedRoomTranscript([overByOne], BOTS);
  assert.equal(overResult.text, "");
  assert.deepEqual(overResult.includedMessageIds, []);
});

test("formatSharedRoomTranscript accounts for \\n\\n separator on multi-message admission boundary", () => {
  const m1 = makeMsg("m1", "user", "hello");
  const m2 = makeMsg("m2", "assistant", "world", "bot-a");
  const block1 = "[用户 (msg:m1)]:\nhello";
  const block2 = "[成员 mansss (msg:m2)]:\nworld";
  const exactCombinedLen = block1.length + 2 + block2.length;

  const fitsBoth = formatSharedRoomTranscript([m1, m2], BOTS, { maxChars: exactCombinedLen });
  assert.equal(fitsBoth.text.length, exactCombinedLen);
  assert.equal(fitsBoth.text, `${block1}\n\n${block2}`);
  assert.deepEqual(fitsBoth.includedMessageIds, ["m1", "m2"]);

  const shortByOne = formatSharedRoomTranscript([m1, m2], BOTS, { maxChars: exactCombinedLen - 1 });
  assert.equal(shortByOne.text.length, block2.length);
  assert.equal(shortByOne.text.length <= exactCombinedLen - 1, true);
  assert.equal(shortByOne.text, block2);
  assert.deepEqual(shortByOne.includedMessageIds, ["m2"]);
});

test("formatSharedRoomTranscript preserves chronological order, filters blank text, and respects maxMessages", () => {
  const msgs = [
    makeMsg("m0", "user", "   "),
    ...Array.from({ length: MAX_ROOM_SHARED_MESSAGES + 5 }, (_, i) =>
      makeMsg(`m${i + 1}`, i % 2 === 0 ? "user" : "assistant", `msg-${i + 1}`, i % 2 === 0 ? undefined : "bot-a"),
    ),
  ];

  const result = formatSharedRoomTranscript(msgs, BOTS);
  const expectedIds = Array.from({ length: MAX_ROOM_SHARED_MESSAGES }, (_, i) => `m${i + 6}`);
  assert.deepEqual(result.includedMessageIds, expectedIds);
  assert.equal(result.text.length <= MAX_ROOM_SHARED_CHARS, true);

  const blocks = result.text.split("\n\n");
  assert.equal(blocks.length, MAX_ROOM_SHARED_MESSAGES);
  for (let i = 0; i < expectedIds.length; i += 1) {
    assert.match(blocks[i], new RegExp(`\\(msg:${expectedIds[i]}\\)`));
  }
});

test("formatSharedRoomTranscript handles zero/negative limits safely", () => {
  const m1 = makeMsg("m1", "user", "hello");
  assert.deepEqual(formatSharedRoomTranscript([m1], BOTS, { maxChars: 0 }), {
    text: "",
    includedMessageIds: [],
  });
  assert.deepEqual(formatSharedRoomTranscript([m1], BOTS, { maxMessages: 0 }), {
    text: "",
    includedMessageIds: [],
  });
});
