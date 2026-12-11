import test from "node:test";
import assert from "node:assert/strict";
import { nextRunAt, nextFlexibleRunAt, validateSourceUrl, scanSource } from "../src/routines.ts";

test("cron steps restart at the hour and reject unsupported expressions", () => {
  assert.equal(nextRunAt("*/7 * * * *", "UTC", Date.parse("2026-11-07T00:57:00Z")), Date.parse("2026-11-07T01:00:00Z"));
  assert.equal(nextRunAt("0 9 * * *", "Asia/Shanghai", Date.parse("2026-11-07T00:00:00Z")), Date.parse("2026-11-07T01:00:00Z"));
  assert.equal(nextRunAt("0 9 * * *", "UTC", Date.parse("2026-11-07T09:00:00Z")), Date.parse("2026-11-08T09:00:00Z"));
  for (const cron of ["*/0 * * * *", "*/60 * * * *", "61 9 * * *", "0 24 * * *", "0 9 * * 1"]) assert.throws(() => nextRunAt(cron, "UTC", Date.now()));
  assert.throws(() => nextRunAt("* * * * *", "America/New_York", Date.now()));
});

test("flexible routine schedules support hourly and weekday patterns", () => {
  assert.equal(nextFlexibleRunAt("15 * * * *", "UTC", Date.parse("2026-11-07T00:10:00Z")), Date.parse("2026-11-07T00:15:00Z"));
  // 2026-11-07 is Saturday; next weekday 09:00 UTC is Monday 2026-11-09T09:00:00Z
  assert.equal(nextFlexibleRunAt("0 9 * * 1-5", "UTC", Date.parse("2026-11-07T08:00:00Z")), Date.parse("2026-11-09T09:00:00Z"));
});

test("routine sources require an exact admin origin allowlist", () => {
  assert.equal(validateSourceUrl("https://example.com/feed", "https://example.com").pathname, "/feed");
  for (const url of ["http://example.com/feed", "https://example.com.evil.test", "https://user:pass@example.com", "https://example.com/#token", "https://127.0.0.1"]) assert.throws(() => validateSourceUrl(url, "https://example.com"));
  assert.throws(() => validateSourceUrl("https://example.com", ""));
});

test("source hashing detects unchanged data, bounds response size, rejects HTTP errors", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response("same content");
    const first = await scanSource(new URL("https://example.com"));
    assert.equal((await scanSource(new URL("https://example.com"))).hash, first.hash);
    globalThis.fetch = async () => new Response("changed content");
    assert.notEqual((await scanSource(new URL("https://example.com"))).hash, first.hash);
    globalThis.fetch = async () => new Response(new Uint8Array(1024 * 1024 + 1));
    await assert.rejects(scanSource(new URL("https://example.com")), /1 MB/);
    globalThis.fetch = async () => new Response("error", { status: 500 });
    await assert.rejects(scanSource(new URL("https://example.com")), /HTTP 500/);
  } finally { globalThis.fetch = original; }
});
