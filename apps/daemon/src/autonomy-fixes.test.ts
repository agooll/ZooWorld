import assert from "node:assert/strict";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PI_DEFAULT_CAPABILITIES, isPiSupportedCTool } from "../../../packages/protocol/src/index.ts";
import { ProcessWatchdog } from "./process-watchdog.ts";
import { trimOversizedToolOutput } from "./tool-output-trim.ts";
import { runWaitProbe } from "./wait-probe.ts";
import { acquireWorkspaceLease, acquireWorkspaceLeasesWithWait, resetWorkspaceLeasesForTest } from "./workspaces.ts";

test("trimOversizedToolOutput preserves head, error/TS diagnostics, tail, and spills full log", () => {
  const tmp = mkdtempSync(join(tmpdir(), "aster-trim-"));
  try {
    const short = "all ok\nline 2";
    assert.equal(trimOversizedToolOutput(short, { maxChars: 24_000, spillDir: tmp }), short);

    const head = `HEAD_MARKER ${"x".repeat(13_000)}\n`;
    const middle = `${"noise line\n".repeat(400)}src/app.ts(10,5): error TS2345: Type mismatch!\n${"noise line\n".repeat(400)}`;
    const tail = `\n${"y".repeat(8_500)} TAIL_MARKER`;
    const raw = head + middle + tail;
    const trimmed = trimOversizedToolOutput(raw, { maxChars: 24_000, spillDir: tmp, toolCallId: "tc-1" });

    assert.ok(trimmed.length < raw.length);
    assert.match(trimmed, /HEAD_MARKER/);
    assert.match(trimmed, /TS2345: Type mismatch/);
    assert.match(trimmed, /TAIL_MARKER/);
    assert.match(trimmed, /完整日志已保存至本地：/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("runWaitProbe handles file_exists, file_missing, file_changed, process_gone, and containment", async () => {
  const ws = mkdtempSync(join(tmpdir(), "aster-probe-"));
  try {
    const targetFile = join(ws, "flag.txt");
    const r0 = await runWaitProbe({ type: "wait.probe.request", requestId: "1", kind: "file_exists", path: "flag.txt" }, ws, ws);
    assert.equal(r0.ok, true);
    assert.equal(r0.matched, false);

    writeFileSync(targetFile, "v1", "utf8");
    const r1 = await runWaitProbe({ type: "wait.probe.request", requestId: "2", kind: "file_exists", path: "flag.txt" }, ws, ws);
    assert.equal(r1.ok, true);
    assert.equal(r1.matched, true);

    const c0 = await runWaitProbe({ type: "wait.probe.request", requestId: "3", kind: "file_changed", path: "flag.txt" }, ws, ws);
    assert.equal(c0.ok, true);
    assert.equal(c0.matched, false);
    assert.ok(c0.baseline);

    writeFileSync(targetFile, "v2-updated-length", "utf8");
    const c1 = await runWaitProbe({ type: "wait.probe.request", requestId: "4", kind: "file_changed", path: "flag.txt", baseline: c0.baseline }, ws, ws);
    assert.equal(c1.ok, true);
    assert.equal(c1.matched, true);

    unlinkSync(targetFile);
    const m1 = await runWaitProbe({ type: "wait.probe.request", requestId: "5", kind: "file_missing", path: "flag.txt" }, ws, ws);
    assert.equal(m1.ok, true);
    assert.equal(m1.matched, true);

    const escape = await runWaitProbe({ type: "wait.probe.request", requestId: "6", kind: "file_exists", path: "../../outside.txt" }, ws, ws);
    assert.equal(escape.ok, false);

    const deadPid = await runWaitProbe({ type: "wait.probe.request", requestId: "7", kind: "process_gone", pid: 99999999 }, ws, ws);
    assert.equal(deadPid.ok, true);
    assert.equal(deadPid.matched, true);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("ProcessWatchdog shifts baseline on laptop sleep and flags stalled vs max_active", async () => {
  let fakeNow = 1_000_000;
  let fakeCpu = 100;
  const wd = new ProcessWatchdog({
    trueStallMs: 20_000,
    maxActiveMs: 120_000,
    sleepGapThresholdMs: 30_000,
    now: () => fakeNow,
    readCpuMs: async () => fakeCpu,
  });

  // Simulate 5-minute laptop sleep jump (> 30s) -> must NOT falsely mark stalled
  fakeNow += 300_000;
  assert.equal((await wd.step(1234)).status, "ok");

  // Advance normally 25s (> trueStallMs) with unchanging CPU -> stalled
  fakeNow += 25_000;
  const stalled = await wd.step(1234);
  assert.equal(stalled.status, "stalled");
});

test("Pi capability defaults & C-Tool allowlist include read_handoff and autonomy tools", () => {
  assert.equal(PI_DEFAULT_CAPABILITIES.readHandoff, true);
  for (const tool of ["read_handoff", "check_back", "wait_until", "schedule_routine", "todo_update"]) {
    assert.equal(isPiSupportedCTool(tool), true, `expected ${tool} in isPiSupportedCTool`);
  }
});

test("acquireWorkspaceLeasesWithWait waits for active writer release and aborts immediately on cancel signal", async () => {
  resetWorkspaceLeasesForTest();
  const ws = mkdtempSync(join(tmpdir(), "aster-lease-wait-"));
  try {
    const writer = acquireWorkspaceLease(ws, "write", "写入轮次 ffd9c1e9（槽 default）");
    assert.equal(writer.ok, true);
    if (!writer.ok) return;

    // 1) Read turn waits silently for writer release and succeeds
    setTimeout(() => writer.lease.release(), 80);
    const reader = await acquireWorkspaceLeasesWithWait(
      [{ target: ws, mode: "read", label: "Pi 轮次 53146d6a" }],
      3_000,
    );
    assert.equal(reader.ok, true);
    assert.equal(reader.waited, true);
    if (reader.ok) reader.lease.release();

    // 2) Cancelled while waiting aborts immediately without sleeping to deadline
    const writer2 = acquireWorkspaceLease(ws, "write", "写入轮次 long-writer");
    assert.equal(writer2.ok, true);
    if (!writer2.ok) return;
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const t0 = Date.now();
    const cancelledRes = await acquireWorkspaceLeasesWithWait(
      [{ target: ws, mode: "read", label: "Pi 轮次 cancelled" }],
      5_000,
      ac.signal,
    );
    assert.equal(cancelledRes.ok, false);
    if (!cancelledRes.ok) {
      assert.equal(cancelledRes.cancelled, true);
    }
    assert.ok(Date.now() - t0 < 1_000);
    writer2.lease.release();
  } finally {
    resetWorkspaceLeasesForTest();
    rmSync(ws, { recursive: true, force: true });
  }
});
