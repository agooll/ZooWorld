import test from "node:test";
import assert from "node:assert/strict";
import { attributeToolHistory } from "./toolHistoryTurns.ts";

let seq = 0;

function message(id, turnId, role, createdAt) {
  return {
    id,
    threadId: "t1",
    turnId,
    role,
    text: `${role}:${id}`,
    thought: "",
    tools: [],
    createdAt,
  };
}

function approval(id, turnId, overrides = {}) {
  seq += 1;
  return {
    id,
    threadId: "t1",
    turnId,
    tool: "bash",
    summary: `command ${id}`,
    options: [],
    status: "allowed",
    decision: "allow",
    createdAt: overrides.createdAt ?? seq,
    version: 1,
    ...overrides,
  };
}

test("attaches each turn to its last assistant and leaves record-free turns absent", () => {
  const messages = [
    message("m1", "turn-a", "user", 1),
    message("m2", "turn-a", "assistant", 2),
    message("m3", "turn-b", "user", 3),
    message("m4", "turn-b", "assistant", 4),
  ];
  const result = attributeToolHistory(messages, [
    approval("a1", "turn-a", { createdAt: 10 }),
    approval("a2", "turn-a", { createdAt: 11 }),
  ]);

  assert.equal(result.byAnchorMessageId.size, 1);
  const group = result.byAnchorMessageId.get("m2");
  assert.deepEqual(group.records.map((record) => record.id), ["a1", "a2"]);
  assert.equal(group.turnId, "turn-a");
  assert.deepEqual(result.orphan, []);
  assert.equal(result.byAnchorMessageId.has("m4"), false);
});

test("multiple assistant messages in one turn produce one group on the last assistant", () => {
  const messages = [
    message("m1", "turn-a", "user", 1),
    message("m2", "turn-a", "assistant", 2),
    message("m3", "turn-a", "assistant", 3),
  ];
  const result = attributeToolHistory(messages, [approval("a1", "turn-a")]);

  assert.equal(result.byAnchorMessageId.size, 1);
  assert.deepEqual(result.byAnchorMessageId.get("m3").records.map((record) => record.id), ["a1"]);
  assert.equal(result.byAnchorMessageId.has("m2"), false);
});

test("a turn with only user messages anchors on that last user message", () => {
  const messages = [message("m1", "turn-a", "user", 1), message("m2", "turn-a", "user", 2)];
  const result = attributeToolHistory(messages, [approval("a1", "turn-a")]);

  assert.deepEqual(result.byAnchorMessageId.get("m2").records.map((record) => record.id), ["a1"]);
  assert.equal(result.byAnchorMessageId.has("m1"), false);
});

test("missing or unknown turn ids become orphans and pending approvals never enter history", () => {
  const messages = [message("m1", "turn-a", "assistant", 1)];
  const result = attributeToolHistory(messages, [
    approval("a1", "", { createdAt: 1 }),
    approval("a2", "turn-missing", { createdAt: 2 }),
    approval("a3", "turn-a", { status: "pending", createdAt: 3 }),
    approval("a4", "turn-a", { status: "dispatching", createdAt: 4 }),
  ]);

  assert.deepEqual(result.orphan.map((record) => record.id), ["a1", "a2"]);
  assert.deepEqual(result.byAnchorMessageId.get("m1").records.map((record) => record.id), ["a4"]);
});

test("without messages every resolved approval stays reachable as orphan", () => {
  const result = attributeToolHistory([], [
    approval("a1", "turn-a", { createdAt: 2 }),
    approval("a2", "turn-b", { createdAt: 1 }),
    approval("a3", "turn-c", { status: "pending", createdAt: 3 }),
  ]);

  assert.equal(result.byAnchorMessageId.size, 0);
  assert.deepEqual(result.orphan.map((record) => record.id), ["a2", "a1"]);
});

test("appending an assistant moves the same turn group to the new anchor without duplicating", () => {
  const messages = [message("m1", "turn-a", "user", 1)];
  const approvals = [approval("a1", "turn-a")];

  const before = attributeToolHistory(messages, approvals);
  assert.deepEqual([...before.byAnchorMessageId.keys()], ["m1"]);

  const after = attributeToolHistory([...messages, message("m2", "turn-a", "assistant", 2)], approvals);
  assert.deepEqual([...after.byAnchorMessageId.keys()], ["m2"]);
  assert.equal(after.byAnchorMessageId.get("m2").records.length, 1);
  assert.deepEqual(after.orphan, []);
});

test("record order and original fields stay intact", () => {
  const messages = [message("m1", "turn-a", "assistant", 1)];
  const denied = approval("a2", "turn-a", {
    status: "denied",
    decision: "deny",
    createdAt: 5,
    summary: "rm -rf build",
    tool: "bash",
  });
  const unknown = approval("a1", "turn-a", {
    status: "unknown",
    decision: undefined,
    createdAt: 5,
    summary: "deploy",
    tool: "deploy",
  });
  const result = attributeToolHistory(messages, [denied, unknown]);

  const records = result.byAnchorMessageId.get("m1").records;
  assert.deepEqual(records.map((record) => record.id), ["a1", "a2"]);
  assert.equal(records[0].status, "unknown");
  assert.equal(records[1].summary, "rm -rf build");
  assert.equal(records[1].decision, "deny");
});
