import test from "node:test";
import assert from "node:assert/strict";
import { approvalWaitLabel, timelineRows, traceFreezeAt } from "./traceTimeline.ts";

const turn = {
  id: "turn-1",
  threadId: "thread-1",
  status: "completed",
  outcome: "completed",
  startedAt: 1_000,
  endedAt: 5_000,
  phases: [],
  tools: [],
  approvals: [],
  counts: { tools: 0, toolErrors: 0, errors: 0, approvals: 0, approvalsAllowed: 0, approvalsDenied: 0, approvalsPending: 0, approvalsDispatching: 0, approvalsExpired: 0, approvalsUnknown: 0 },
  notes: [],
};

const pendingApproval = {
  id: "a1",
  tool: "shell",
  summary: "rm -rf build",
  status: "pending",
  requestedAt: 2_000,
};

test("running approval wait keeps growing with the live clock", () => {
  const trace = { ...turn, status: "waiting_approval", outcome: "waiting_approval", endedAt: undefined, approvals: [pendingApproval] };
  assert.equal(traceFreezeAt(trace, 10_000), 10_000);
  assert.equal(approvalWaitLabel(pendingApproval, trace, 10_000), "已等待 8.0 秒");
  const rows = timelineRows(trace, 10_000);
  const approval = rows.find((row) => row.id === "approval-a1");
  assert.equal(approval.end, 10_000);
  assert.equal(approval.status, "等待中 · 8.0 秒");
});

test("terminal pending approval freezes at the real turn end instead of the render clock", () => {
  const trace = { ...turn, approvals: [pendingApproval] };
  // 后台诊断刷新会带来更大的 now，但终态轮次只能冻结到 endedAt。
  assert.equal(traceFreezeAt(trace, 60_000), 5_000);
  assert.equal(approvalWaitLabel(pendingApproval, trace, 60_000), "已等待 3.0 秒（轮次已结束，未收到审批结果）");
  const first = timelineRows(trace, 5_000).find((row) => row.id === "approval-a1");
  const later = timelineRows(trace, 60_000).find((row) => row.id === "approval-a1");
  assert.equal(first.end, 5_000);
  assert.equal(later.end, 5_000, "a later render must not grow a terminal pending approval");
  assert.equal(later.status, "3.0 秒（结束未回报）");
});

test("terminal tool without an end event freezes at the turn end and is marked unreported", () => {
  const trace = {
    ...turn,
    tools: [{ id: "t1", name: "shell", kind: "execute", status: "running", startedAt: 2_000, timed: false }],
  };
  const row = timelineRows(trace, 60_000).find((item) => item.id === "tool-t1");
  assert.equal(row.end, 5_000);
  assert.equal(row.status, "3.0 秒（结束未回报）");
});

test("terminal turn without endedAt falls back to the sample clock once", () => {
  const trace = { ...turn, outcome: "failed", status: "failed", endedAt: undefined, approvals: [pendingApproval] };
  assert.equal(traceFreezeAt(trace, 8_000), 8_000);
  assert.equal(
    approvalWaitLabel(pendingApproval, trace, 8_000),
    "已等待 6.0 秒（轮次已结束，未收到审批结果）",
  );
});

test("decided approvals keep their real wait and never fall back to the render clock", () => {
  const allowed = { ...pendingApproval, status: "allowed", decidedAt: 4_000, decision: "allow" };
  const trace = { ...turn, outcome: "waiting_approval", approvals: [allowed] };
  assert.equal(approvalWaitLabel(allowed, trace, 90_000), "等待 2.0 秒");
  assert.equal(timelineRows(trace, 90_000).find((row) => row.id === "approval-a1").end, 4_000);
});
