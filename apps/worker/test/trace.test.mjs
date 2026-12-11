import test from "node:test";
import assert from "node:assert/strict";
import { buildTurnTrace, redactText, redactValue } from "../src/trace.ts";

const baseTurn = {
  id: "turn-1",
  threadId: "thread-1",
  status: "completed",
  createdAt: 1_000,
  endedAt: 9_000,
  model: "opencode/test",
};

const phaseEvents = [
  { kind: "phase", key: "phase:sent", at: 1_100, payload: {} },
  { kind: "phase", key: "phase:accepted", at: 1_300, payload: {} },
  { kind: "phase", key: "phase:prompt_sent", at: 1_800, payload: {} },
];

test("trace builds real phases, tool spans and complete usage", () => {
  const trace = buildTurnTrace({
    turn: { ...baseTurn, usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150, costUsd: 0.004 } },
    events: [
      ...phaseEvents,
      { kind: "tool", key: "tool:a:start", at: 2_000, payload: { toolId: "a", name: "read", kind: "read" } },
      { kind: "tool", key: "tool:a:end", at: 3_500, payload: { toolId: "a", name: "read", kind: "read", status: "completed" } },
    ],
    messageTools: [{ id: "a", title: "read", kind: "read", status: "completed", input: "{\"path\":\"a.txt\"}", output: "ok" }],
    approvals: [],
    now: 9_000,
  });
  assert.equal(trace.observed, true);
  assert.equal(trace.timed, true);
  assert.deepEqual(trace.phases.map((phase) => phase.kind), ["queued", "daemon_wait", "prepare", "response"]);
  assert.equal(trace.phases[3].endedAt, 9_000);
  assert.equal(trace.tools.length, 1);
  assert.equal(trace.tools[0].startedAt, 2_000);
  assert.equal(trace.tools[0].endedAt, 3_500);
  assert.equal(trace.tools[0].timed, true);
  assert.equal(trace.usageStatus, "complete");
  assert.equal(trace.durationMs, 8_000);
  assert.deepEqual(trace.counts, {
    tools: 1, toolErrors: 0, errors: 0, approvals: 0, approvalsAllowed: 0, approvalsDenied: 0, approvalsPending: 0,
    approvalsDispatching: 0, approvalsExpired: 0, approvalsUnknown: 0,
  });
});

test("failed tools are counted once and a denied approval is not an execution failure", () => {
  const failed = buildTurnTrace({
    turn: { ...baseTurn, status: "failed", failureClass: "after_accept", endedAt: 5_000 },
    events: [
      ...phaseEvents,
      { kind: "tool", key: "tool:a:start", at: 2_000, payload: { toolId: "a" } },
      { kind: "tool", key: "tool:a:end", at: 3_000, payload: { toolId: "a", status: "failed", error: "boom" } },
    ],
    messageTools: [{ id: "a", title: "shell", kind: "execute", status: "failed" }],
    approvals: [],
    now: 6_000,
  });
  assert.equal(failed.counts.toolErrors, 1);
  assert.equal(failed.counts.errors, 1, "turn failure must not double count the same tool failure");
  assert.equal(failed.outcome, "failed");

  const denied = buildTurnTrace({
    turn: { ...baseTurn, endedAt: 5_000 },
    events: [{ kind: "approval", key: "approval:x:request", at: 2_000, payload: {} }],
    messageTools: [{ id: "call-x", title: "shell", kind: "execute", status: "failed" }],
    approvals: [{
      id: "x", turnId: "turn-1", threadId: "thread-1", tool: "shell", summary: "rm -rf build",
      options: [], status: "denied", decision: "deny", createdAt: 2_000, decidedAt: 2_400, toolCallId: "call-x",
    }],
    now: 6_000,
  });
  assert.equal(denied.counts.errors, 0);
  assert.equal(denied.counts.approvalsDenied, 1);
  assert.equal(denied.tools[0].denied, true);
  assert.equal(denied.tools[0].error, undefined);
});

test("allowed approval is reported separately from tool failure", () => {
  const trace = buildTurnTrace({
    turn: { ...baseTurn, endedAt: 5_000 },
    events: [
      { kind: "tool", key: "tool:call-y:start", at: 1_000, payload: { toolId: "call-y" } },
      { kind: "tool", key: "tool:call-y:end", at: 2_000, payload: { toolId: "call-y", status: "failed", error: "exit 1" } },
    ],
    messageTools: [{ id: "call-y", title: "shell", kind: "execute", status: "failed" }],
    approvals: [{
      id: "y", turnId: "turn-1", threadId: "thread-1", tool: "shell", summary: "npm test",
      options: [], status: "allowed", decision: "allow", createdAt: 900, decidedAt: 1_000, toolCallId: "call-y",
    }],
    now: 6_000,
  });
  assert.equal(trace.counts.approvalsAllowed, 1);
  assert.equal(trace.tools[0].approvalStatus, "allowed");
  assert.equal(trace.tools[0].status, "failed");
  assert.equal(trace.counts.errors, 1);
});

test("result unknown, cancellation and unfinished turns stay distinct", () => {
  const unknown = buildTurnTrace({ turn: { ...baseTurn, status: "failed", failureClass: "unknown", endedAt: 4_000 }, events: [], messageTools: [], approvals: [], now: 5_000 });
  assert.equal(unknown.outcome, "result_unknown");
  assert.equal(unknown.counts.errors, 1);
  assert.equal(buildTurnTrace({ turn: { ...baseTurn, status: "cancelled", endedAt: 4_000 }, events: [], messageTools: [], approvals: [], now: 5_000 }).outcome, "cancelled");
  assert.equal(buildTurnTrace({ turn: { ...baseTurn, status: "running", endedAt: undefined }, events: [], messageTools: [], approvals: [], now: 5_000 }).outcome, "running");
});

test("old history keeps real turn bounds but never invents phases or tool timing", () => {
  const trace = buildTurnTrace({
    turn: { ...baseTurn, endedAt: 4_000, model: undefined },
    events: [],
    messageTools: [{ id: "old", title: "read", kind: "read", status: "completed", input: "{}" }],
    approvals: [],
    now: 5_000,
  });
  assert.equal(trace.observed, false);
  assert.equal(trace.timed, false);
  assert.deepEqual(trace.phases, []);
  assert.equal(trace.durationMs, 3_000);
  assert.equal(trace.tools[0].timed, false);
  assert.equal(trace.model, undefined);
  assert.match(trace.notes[0], /旧记录/);
});

test("concurrent tools keep independent spans instead of serializing the turn", () => {
  const trace = buildTurnTrace({
    turn: { ...baseTurn, endedAt: 6_000 },
    events: [
      { kind: "tool", key: "tool:a:start", at: 2_000, payload: { toolId: "a" } },
      { kind: "tool", key: "tool:b:start", at: 2_200, payload: { toolId: "b" } },
      { kind: "tool", key: "tool:a:end", at: 5_000, payload: { toolId: "a", status: "completed" } },
      { kind: "tool", key: "tool:b:end", at: 4_000, payload: { toolId: "b", status: "completed" } },
    ],
    messageTools: [
      { id: "a", title: "a", kind: "read", status: "completed" },
      { id: "b", title: "b", kind: "read", status: "completed" },
    ],
    approvals: [],
    now: 6_000,
  });
  const a = trace.tools.find((tool) => tool.id === "a");
  const b = trace.tools.find((tool) => tool.id === "b");
  assert.equal(a.endedAt - a.startedAt, 3_000);
  assert.equal(b.endedAt - b.startedAt, 1_800);
  assert.ok(a.startedAt < b.startedAt && b.startedAt < a.endedAt, "spans overlap");
});

test("partial and unavailable usage are never shown as zero", () => {
  const partial = buildTurnTrace({ turn: { ...baseTurn, usage: { totalTokens: 50 } }, events: [], messageTools: [], approvals: [], now: 9_000 });
  assert.equal(partial.usageStatus, "partial");
  const missing = buildTurnTrace({ turn: { ...baseTurn, usage: undefined }, events: [], messageTools: [], approvals: [], now: 9_000 });
  assert.equal(missing.usageStatus, "unavailable");
  assert.equal(missing.usage, undefined);
});

test("ACP JSON text is redacted by field name, including nested and escaped JSON", () => {
  const json = JSON.stringify({
    apiKey: "synthetic-json-api-key-1",
    password: "synthetic-json-password-2",
    token: "synthetic-json-token-3",
    nested: { client_secret: "synthetic-json-secret-4", keep: "visible" },
    headers: { Authorization: "Bearer synthetic-json-bearer-5" },
  });
  const redacted = redactText(json);
  for (const secret of [
    "synthetic-json-api-key-1",
    "synthetic-json-password-2",
    "synthetic-json-token-3",
    "synthetic-json-secret-4",
    "synthetic-json-bearer-5",
  ]) {
    assert.ok(!redacted.includes(secret), `leaked ${secret}: ${redacted}`);
  }
  assert.ok(redacted.includes("visible"));

  // ACP 也会把整个 JSON 再塞进字符串字段，需要递归处理。
  const nested = redactText(JSON.stringify({ content: JSON.stringify({ password: "synthetic-nested-secret-6" }) }));
  assert.ok(!nested.includes("synthetic-nested-secret-6"), nested);

  // 已被转义一次的形态：{\"apiKey\":\"...\"}
  const escaped = redactText('{"payload":"{\\"apiKey\\":\\"synthetic-escaped-secret-7\\"}"}');
  assert.ok(!escaped.includes("synthetic-escaped-secret-7"), escaped);

  const direct = redactText('{\\"token\\":\\"synthetic-direct-secret-8\\"}');
  assert.ok(!direct.includes("synthetic-direct-secret-8"), direct);
});

test("running phases keep an open end instead of freezing at the sample time", () => {
  const running = buildTurnTrace({
    turn: { ...baseTurn, status: "running", endedAt: undefined },
    events: [
      { kind: "phase", key: "phase:sent", at: 1_100, payload: {} },
      { kind: "phase", key: "phase:accepted", at: 1_300, payload: {} },
      { kind: "phase", key: "phase:prompt_sent", at: 1_800, payload: {} },
      { kind: "tool", key: "tool:a:start", at: 2_500, payload: { toolId: "a", name: "shell", kind: "execute" } },
    ],
    messageTools: [{ id: "a", title: "shell", kind: "execute", status: "running", startedAt: 2_500 }],
    approvals: [],
    now: 60_000,
  });
  const response = running.phases.find((phase) => phase.kind === "response");
  assert.equal(response.startedAt, 1_800);
  assert.equal(response.endedAt, undefined, "running response must stay open");
  assert.equal(running.phases.find((phase) => phase.kind === "queued").endedAt, 1_100);
  assert.equal(running.tools[0].endedAt, undefined);
  assert.equal(running.tools[0].timed, false);
  assert.ok(running.notes.some((note) => note.includes("实时")));

  // 排队 / 等待 daemon / 本地准备阶段同样要能在没有结束事件时显示为进行中。
  const queued = buildTurnTrace({ turn: { ...baseTurn, status: "queued", endedAt: undefined }, events: [], messageTools: [], approvals: [], now: 2_000 });
  assert.deepEqual(queued.phases, [{ kind: "queued", startedAt: 1_000 }]);
  const waiting = buildTurnTrace({
    turn: { ...baseTurn, status: "waiting_daemon", endedAt: undefined },
    events: [{ kind: "phase", key: "phase:sent", at: 1_500, payload: {} }],
    messageTools: [],
    approvals: [],
    now: 9_000,
  });
  assert.equal(waiting.phases.find((phase) => phase.kind === "queued").endedAt, 1_500);
  assert.equal(waiting.phases.find((phase) => phase.kind === "daemon_wait").endedAt, undefined);
});

test("terminal turn freezes open intervals and marks unreported tools as unknown", () => {
  const trace = buildTurnTrace({
    turn: { ...baseTurn, status: "completed", endedAt: 9_000 },
    events: [
      { kind: "phase", key: "phase:accepted", at: 1_300, payload: {} },
      { kind: "phase", key: "phase:prompt_sent", at: 1_800, payload: {} },
      { kind: "tool", key: "tool:a:start", at: 2_000, payload: { toolId: "a", name: "shell", kind: "execute" } },
    ],
    messageTools: [{ id: "a", title: "shell", kind: "execute", status: "running", startedAt: 2_000 }],
    approvals: [],
    now: 30_000,
  });
  const response = trace.phases.find((phase) => phase.kind === "response");
  assert.equal(response.endedAt, 9_000, "terminal turn ends the response interval at the real turn end");
  assert.equal(trace.tools[0].endedAt, undefined, "tool end must not be invented");
  assert.equal(trace.tools[0].status, "running");
  assert.ok(trace.notes.some((note) => note.includes("结果未回报")));
});

test("diagnostic text and structured values are redacted and capped", () => {
  const text = redactText("curl -H 'Authorization: Bearer sk-live-secret-1234567890' https://x.test?token=abc123 password=hunter2");
  assert.ok(!text.includes("sk-live-secret"));
  assert.ok(!text.includes("abc123"));
  assert.ok(!text.includes("hunter2"));
  assert.ok(text.includes("[已脱敏]"));
  const redacted = redactValue({ Authorization: "Bearer abc", password: "x", nested: { apiKey: "k", ok: "visible" } });
  assert.equal(redacted.Authorization, "[已脱敏]");
  assert.equal(redacted.password, "[已脱敏]");
  assert.equal(redacted.nested.apiKey, "[已脱敏]");
  assert.equal(redacted.nested.ok, "visible");
  assert.ok(redactText("x".repeat(5_000)).endsWith("（已截断）"));
  const trace = buildTurnTrace({
    turn: { ...baseTurn, endedAt: 5_000 },
    events: [],
    messageTools: [{ id: "t", title: "curl -H 'Authorization: Bearer sk-secret-1234567890'", kind: "execute", status: "completed" }],
    approvals: [],
    now: 6_000,
  });
  assert.ok(!trace.tools[0].name.includes("sk-secret-1234567890"));
  assert.ok(trace.tools[0].name.includes("[已脱敏]"));
});

test("secret keys embedded after a log prefix and command flags are redacted", () => {
  const cases = [
    ['request failed: {"refresh_token":"synthetic-prefix-refresh-1"}', "synthetic-prefix-refresh-1"],
    ['request failed: {"access_token":"synthetic-prefix-access-2"}', "synthetic-prefix-access-2"],
    ['request failed: {"nested":{"client_secret":"synthetic-prefix-secret-3"}}', "synthetic-prefix-secret-3"],
    ['request failed: {"token":123456}', "123456"],
    ['shell --client-secret synthetic-flag-secret-4 ./run', "synthetic-flag-secret-4"],
    ['shell --client-secret=synthetic-flag-secret-5 ./run', "synthetic-flag-secret-5"],
    ['shell --api-key synthetic-flag-key-6 ./run', "synthetic-flag-key-6"],
    ['USER_TOKEN=synthetic-env-token-7 ./run', "synthetic-env-token-7"],
    ['curl -H "Authorization: Basic c3ludGhldGljLWJhc2ljLTg=" x', "c3ludGhldGljLWJhc2ljLTg="],
    ['error: request failed: {\\"refresh_token\\":\\"synthetic-escaped-prefix-9\\"}', "synthetic-escaped-prefix-9"],
  ];
  for (const [input, secret] of cases) {
    const output = redactText(input);
    assert.ok(!output.includes(secret), `leaked ${secret}: ${output}`);
    assert.ok(output.includes("[已脱敏]"), `missing marker: ${output}`);
  }
  // 普通文本不得被过度脱敏。
  assert.equal(redactText("value keep-visible"), "value keep-visible");
});
