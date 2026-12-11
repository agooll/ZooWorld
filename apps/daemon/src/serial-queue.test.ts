import test from "node:test";
import assert from "node:assert/strict";
import { createSerialQueue } from "./serial-queue.ts";

test("serial queue runs tasks in arrival order and never overlaps", async () => {
  const queue = createSerialQueue(4);
  const events: string[] = [];
  let active = 0;
  const task = (name: string, ms: number) => async () => {
    active += 1;
    assert.equal(active, 1, "tasks must not overlap");
    events.push(`start:${name}`);
    await new Promise((resolve) => setTimeout(resolve, ms));
    events.push(`end:${name}`);
    active -= 1;
  };
  assert.equal(queue.run(task("a", 30)), true);
  assert.equal(queue.run(task("b", 5)), true);
  assert.equal(queue.run(task("c", 1)), true);
  assert.equal(queue.queued, 3);
  await queue.idle();
  assert.deepEqual(events, ["start:a", "end:a", "start:b", "end:b", "start:c", "end:c"]);
  assert.equal(queue.queued, 0);
});

test("serial queue rejects beyond its limit and keeps working afterwards", async () => {
  const queue = createSerialQueue(1);
  let release: (() => void) | undefined;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  assert.equal(queue.run(async () => { await blocked; }), true);
  assert.equal(queue.run(async () => {}), false, "second task must be rejected while full");
  release?.();
  await queue.idle();
  assert.equal(queue.run(async () => {}), true, "queue accepts work after draining");
  await queue.idle();
});

test("serial queue continues after a task throws", async () => {
  const queue = createSerialQueue(2);
  const seen: string[] = [];
  queue.run(async () => { throw new Error(" boom "); });
  queue.run(async () => { seen.push("after"); });
  await queue.idle();
  assert.deepEqual(seen, ["after"]);
});
