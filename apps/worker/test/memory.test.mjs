import test from "node:test";
import assert from "node:assert/strict";
import { memoryStatusFromRaw } from "../src/memory-status.ts";

test("memory status keeps superseded instead of falling back to accepted", () => {
  assert.equal(memoryStatusFromRaw("superseded"), "superseded");
  assert.equal(memoryStatusFromRaw("proposed"), "proposed");
  assert.equal(memoryStatusFromRaw("rejected"), "rejected");
  assert.equal(memoryStatusFromRaw("accepted"), "accepted");
  // 旧行/损坏值按 accepted 兼容，不能被误显示成待确认或被替代。
  assert.equal(memoryStatusFromRaw(undefined), "accepted");
  assert.equal(memoryStatusFromRaw("unknown"), "accepted");
});
