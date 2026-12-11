import assert from "node:assert/strict";
import test from "node:test";
import { PiSteerTracker, extractPiUserMessageText, normalizePiSteerText } from "./pi-rpc-steer.ts";

test("normalizePiSteerText guards slash-prefixed guidance against Pi command parsing", () => {
  assert.equal(normalizePiSteerText("   "), "");
  assert.equal(normalizePiSteerText("  focus on tests  "), "focus on tests");
  assert.equal(normalizePiSteerText("  /plan skip step 2 "), "[引导] /plan skip step 2");
});

test("extractPiUserMessageText handles string and structured text blocks", () => {
  assert.equal(extractPiUserMessageText("hello world"), "hello world");
  assert.equal(
    extractPiUserMessageText([
      { type: "image", data: "..." },
      { type: "text", text: "first " },
      { type: "text", text: "second" },
    ]),
    "first second",
  );
  assert.equal(extractPiUserMessageText(null), "");
});

test("PiSteerTracker ignores initial user prompt and confirms applied steer in order", () => {
  const tracker = new PiSteerTracker();
  const s1 = tracker.register("steer-1", "先跑 unit tests");
  const s2 = tracker.register("steer-2", "/check diff");
  assert.equal(s1, "先跑 unit tests");
  assert.equal(s2, "[引导] /check diff");

  tracker.markSubmitted("steer-1");
  tracker.markSubmitted("steer-2");

  // 初始用户 prompt 的 message_start 不能误消费排队中的 steer
  assert.deepEqual(tracker.onMessageStart({ role: "user", content: "原始问题" }), []);
  // 助手回复开始也不会消耗 steer
  assert.deepEqual(tracker.onMessageStart({ role: "assistant", content: [] }), []);

  // 按文本精确命中 steer-2
  assert.deepEqual(
    tracker.onMessageStart({ role: "user", content: [{ type: "text", text: "[引导] /check diff" }] }),
    ["steer-2"],
  );
  // 再次出现仅 acked 的格式化 user 消息时命中剩余 steer-1
  assert.deepEqual(
    tracker.onMessageStart({ role: "user", content: "wrapped prompt" }),
    ["steer-1"],
  );
  assert.deepEqual(tracker.drainUnapplied(), []);
});

test("PiSteerTracker drains only unapplied steers on turn end and drops rejected ones", () => {
  const tracker = new PiSteerTracker();
  tracker.register("steer-a", "A");
  tracker.register("steer-b", "B");
  tracker.markSubmitted("steer-a");
  tracker.markSubmitted("steer-b");
  tracker.markRejected("steer-a");

  assert.deepEqual(tracker.drainUnapplied(), ["steer-b"]);
  assert.deepEqual(tracker.drainUnapplied(), []);
});
