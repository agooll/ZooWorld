import test from "node:test";
import assert from "node:assert/strict";
import {
  memorySelectionTrace,
  parseMemorySelectionJson,
  traceMemorySource,
} from "../src/context-visibility.ts";

const memory = (patch = {}) => ({
  id: "mem-1",
  botId: "bot-1",
  scope: "global",
  key: "发布密钥",
  value: "SECRET_VALUE_123",
  source: "manual",
  sourceRef: "/private/path/secret.md",
  confidence: 0.9,
  tags: ["tag-with-content"],
  status: "accepted",
  createdAt: 1,
  updatedAt: 2,
  ...patch,
});

test("memory selection metadata stores identifiers only", () => {
  const selection = memorySelectionTrace([memory()]);
  const raw = JSON.stringify(selection);
  assert.equal(selection.count, 1);
  assert.equal(selection.items[0].memoryId, "mem-1");
  assert.equal(selection.items[0].scope, "global");
  assert.equal(selection.items[0].source, "manual");
  assert.match(selection.items[0].keyDigest, /^[0-9a-f]{12}$/);
  assert.equal(raw.includes("SECRET_VALUE_123"), false);
  assert.equal(raw.includes("发布密钥"), false);
  assert.equal(raw.includes("/private/path"), false);
  assert.equal(raw.includes("tag-with-content"), false);
});

test("memory source is mapped to a controlled category", () => {
  assert.equal(traceMemorySource("manual"), "manual");
  assert.equal(traceMemorySource("room_proposal"), "room_proposal");
  assert.equal(traceMemorySource("personal_proposal"), "personal_proposal");
  assert.equal(traceMemorySource("goal"), "goal");
  assert.equal(traceMemorySource("imported"), "import");
  assert.equal(traceMemorySource("https://example.com/x"), "other");
});

test("stored metadata is only trusted when the full shape is valid", () => {
  const validSelection = memorySelectionTrace([memory()]);
  assert.deepEqual(parseMemorySelectionJson(JSON.stringify(validSelection)), validSelection);
  assert.equal(parseMemorySelectionJson('{"count":2,"items":[]}'), undefined);
  assert.equal(parseMemorySelectionJson('{"count":1,"items":[{"memoryId":"x","scope":"global","source":"manual","updatedAt":2,"keyDigest":"short"}]}'), undefined);
  assert.equal(parseMemorySelectionJson("not json"), undefined);
});
