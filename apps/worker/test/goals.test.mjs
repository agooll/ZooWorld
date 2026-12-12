import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildMemoryContext,
  buildStepPrompt,
  computeGoalMetrics,
  decideFailure,
  draftsToPlanSteps,
  goalEvidenceDigest,
  inheritProbeSpecs,
  missingProbeObligations,
  missingScopedProbeObligations,
  nextReadyStep,
  normalizeChecks,
  normalizeStepWorkspaceScope,
  parseCandidatePlan,
  parseCheckpoint,
  parseGoalInput,
  parseSteps,
  planStepsToDrafts,
  probeObligations,
  reconcileReplanProbeObligations,
  retryDelayMs,
  scopedProbeObligations,
  selectMemories,
  stepChecksDigest,
  verifyStepResult,
} from "../src/goals.ts";
import { normalizeProbeSpecs } from "../../../packages/protocol/src/index.ts";
import { evaluateProbeResults, probeSha256Hex as sha256Hex, probeSpecsDigest } from "../../../packages/protocol/src/index.ts";
import { sanitizeProbeResults, sanitizeVerificationCode } from "../src/probe-diagnostics.ts";

const checks = (value = {}) => value;

test("goal input normalizes steps, dependencies and retry budgets", () => {
  const draft = parseGoalInput({
    title: "发布准备",
    objective: "完成发布",
    acceptance: "测试通过",
    maxAttempts: 3,
    steps: [
      { title: "检查", instruction: "检查版本", acceptance: "版本正确" },
      "运行测试",
    ],
  });
  assert.equal(draft.steps.length, 2);
  assert.deepEqual(draft.steps[0].dependsOn, []);
  assert.deepEqual(draft.steps[1].dependsOn, [1]);
  assert.equal(draft.steps[0].maxAttempts, 3);
  assert.equal(draft.steps[1].checks.requireText, true);
  assert.throws(() => parseGoalInput({ title: "", objective: "x" }), /标题/);
  assert.throws(() => parseGoalInput({ title: "x", objective: "x", steps: Array.from({ length: 21 }, () => "s") }), /20/);
});

test("goal input carries explicit step owners and rejects malformed owner ids", () => {
  const draft = parseGoalInput({
    title: "分工",
    objective: "两个 bot",
    acceptance: "完成",
    steps: [
      { instruction: "调查", ownerBotId: "bot-a" },
      { instruction: "审阅", ownerBotId: "bot-b", dependsOn: [1] },
    ],
  });
  assert.equal(draft.steps[0].ownerBotId, "bot-a");
  assert.equal(draft.steps[1].ownerBotId, "bot-b");
  assert.equal(draft.steps[0].ownerBotId === undefined, false);
  assert.throws(() => parseGoalInput({
    title: "x", objective: "x", steps: [{ instruction: "s", ownerBotId: 7 }],
  }), /ownerBotId/);
  assert.throws(() => parseGoalInput({
    title: "x", objective: "x", steps: [{ instruction: "s", ownerBotId: "  " }],
  }), /ownerBotId/);
});

test("checkpoint parser accepts the last balanced JSON object and rejects malformed output", () => {
  const parsed = parseCheckpoint('完成。\nASTER_CHECKPOINT: {"status":"done","summary":"ok","evidence":["a"]}');
  assert.equal(parsed.status, "done");
  assert.deepEqual(parsed.evidence, ["a"]);
  assert.equal(parseCheckpoint("没有检查点"), undefined);
  assert.equal(parseCheckpoint('ASTER_CHECKPOINT: {"status":"done"'), undefined);
});

test("step verification enforces text, tool, contains, regex and manual checks", () => {
  const message = {
    text: '结果 ASTER_CHECKPOINT: {"status":"done","summary":"已完成"}',
    tools: [{ id: "t", title: "read", kind: "read", status: "completed" }],
  };
  assert.equal(verifyStepResult({ checks: checks({ requireText: true }) }, message).ok, true);
  assert.equal(verifyStepResult({ checks: checks({ requireTool: true }) }, message).ok, true);
  assert.equal(verifyStepResult({ checks: checks({ contains: ["A"] }) }, message).ok, true);
  assert.equal(verifyStepResult({ checks: checks({ contains: ["B"] }) }, message).ok, false);
  assert.equal(verifyStepResult({ checks: checks({ regex: "结果\\s+A" }) }, message).ok, true);
  assert.equal(verifyStepResult({ checks: checks({ manual: true }) }, message).manual, true);
  assert.equal(verifyStepResult({ checks: checks({ requireTool: true }) }, { ...message, tools: [] }).ok, false);
  const blocked = verifyStepResult({ checks: checks({}) }, { text: 'ASTER_CHECKPOINT: {"status":"blocked","reason":"缺权限"}', tools: [] });
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason, /缺权限/);
});

test("failure decisions retry safe failures and require review after acceptance", () => {
  assert.equal(decideFailure({ failureClass: "before_accept", attempt: 1, maxAttempts: 2 }), "retry");
  assert.equal(decideFailure({ failureClass: "before_accept", attempt: 2, maxAttempts: 2 }), "replan");
  assert.equal(decideFailure({ failureClass: "verification_failed", attempt: 1, maxAttempts: 2 }), "retry");
  assert.equal(decideFailure({ failureClass: "verification_failed", attempt: 1, maxAttempts: 2, hasSideEffects: true }), "review");
  assert.equal(decideFailure({ failureClass: "after_accept", attempt: 1, maxAttempts: 5 }), "review");
  assert.equal(decideFailure({ failureClass: "unknown", attempt: 1, maxAttempts: 5 }), "review");
  assert.equal(decideFailure({ cancelled: true, failureClass: "before_accept", attempt: 1, maxAttempts: 2 }), "fail");
  assert.equal(retryDelayMs(1), 1000);
  assert.equal(retryDelayMs(10), 60000);
});

test("dependency scheduling only returns steps whose dependencies completed", () => {
  const step = (id, seq, dependsOn, status) => ({ id, goalId: "g", seq, title: id, instruction: id, acceptance: "", checks: {}, dependsOn, status, attempt: 0, maxAttempts: 2, updatedAt: 0 });
  const steps = [step("a", 1, [], "completed"), step("b", 2, [1], "pending"), step("c", 3, [2], "pending")];
  assert.equal(nextReadyStep(steps).id, "b");
  steps[1].status = "completed";
  assert.equal(nextReadyStep(steps).id, "c");
});

test("memory selection prefers relevant and recent entries and prompt includes source", () => {
  const now = Date.now();
  const memories = [
    { id: "1", scope: "global", key: "城市", value: "上海", source: "manual", confidence: 1, tags: [], createdAt: now, updatedAt: now },
    { id: "2", scope: "thread", threadId: "t", key: "工作目录", value: "D:\\work", source: "manual", confidence: 1, tags: [], createdAt: now, updatedAt: now },
  ];
  assert.equal(selectMemories(memories, "城市", 1)[0].id, "1");
  const context = buildMemoryContext(memories);
  assert.match(context, /来源: manual/);
  assert.match(context, /上海/);
});

test("memory selection never injects unrelated or template-only matches", () => {
  const now = Date.now();
  const oldGoalMemories = Array.from({ length: 10 }, (_, index) => ({
    id: `goal-${index}`,
    scope: "global",
    key: `旧目标 ${index}`,
    value: `目标「旧目标 ${index}」已完成。验收条件：结果非空。结果摘要：完成当前任务并输出结果。`,
    source: "goal",
    confidence: 0.9,
    tags: ["goal", "completed"],
    createdAt: now - index * 1000,
    updatedAt: now - index * 1000,
  }));
  const marker = {
    id: "marker",
    scope: "global",
    key: "MEMORY_MARKER",
    value: "上海",
    source: "manual",
    confidence: 1,
    tags: ["fixture"],
    createdAt: now,
    updatedAt: now,
  };
  // 模板高频词不能召回旧目标记录。
  assert.deepEqual(selectMemories(oldGoalMemories, "完成任务并输出结果，检查当前状态", 8), []);
  // 相同 MEMORY_ 前缀但主题不同，不能因共同前缀召回。
  assert.deepEqual(selectMemories([marker], "MEMORY_PROMPT 输出检查点", 8), []);
  // 明确主题仍然召回。
  assert.deepEqual(selectMemories([marker], "MEMORY_MARKER 记忆标记所在城市", 8).map((item) => item.id), ["marker"]);
  assert.deepEqual(selectMemories([marker], "", 8), []);
  assert.deepEqual(selectMemories([marker], "城市", 0), []);
});

test("memory selection uses controlled synonyms and tags but ranks with confidence and recency", () => {
  const now = Date.now();
  const memories = [
    { id: "a", scope: "global", key: "地点", value: "杭州", source: "manual", confidence: 0.2, tags: [], createdAt: now, updatedAt: now - 300000 },
    { id: "b", scope: "global", key: "地点", value: "上海", source: "manual", confidence: 1, tags: [], createdAt: now, updatedAt: now },
    { id: "c", scope: "global", key: "无关", value: "成都", source: "manual", confidence: 1, tags: ["deploy"], createdAt: now, updatedAt: now },
  ];
  assert.deepEqual(selectMemories(memories, "城市", 8).map((item) => item.id), ["b", "a"]);
  assert.deepEqual(selectMemories(memories, "deploy", 8).map((item) => item.id), ["c"]);
});

test("candidate plan parsing and probe obligations preserve verification duties", () => {
  const plan = parseCandidatePlan(`重规划完成\nASTER_PLAN: ${JSON.stringify({
    reason: "补一个可验证步骤",
    steps: [{ title: "重新生成", instruction: "生成报告", acceptance: "文件存在", checks: { probes: [{ id: "p1", kind: "file_exists", path: "output/report.md" }] } }],
  })}`);
  assert.equal(plan.steps.length, 1);
  assert.equal(plan.steps[0].checks.probes[0].path, "output/report.md");
  const unfinished = [{
    id: "s1", goalId: "g", seq: 1, title: "失败步骤", instruction: "生成", acceptance: "存在",
    checks: { probes: [{ id: "p1", kind: "file_exists", path: "output/report.md" }] },
    dependsOn: [], status: "failed", attempt: 1, maxAttempts: 2, updatedAt: 0,
  }];
  const obligations = probeObligations(unfinished);
  assert.equal(obligations.length, 1);
  assert.equal(missingProbeObligations(obligations, plan.steps).length, 0);
  assert.equal(missingProbeObligations(obligations, [{ ...plan.steps[0], checks: {} }]).length, 1);
});

test("probe receipts must match digest, ids and every spec before passing", () => {
  assert.equal(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  const specs = [{ id: "p1", kind: "file_exists", path: "output/report.md" }];
  const digest = probeSpecsDigest(specs);
  const pass = evaluateProbeResults(specs, [{ id: "p1", kind: "file_exists", path: "output/report.md", status: "pass" }], digest);
  assert.equal(pass.status, "pass");
  const forged = evaluateProbeResults(specs, [{ id: "p9", kind: "file_exists", path: "output/report.md", status: "pass" }], digest);
  assert.equal(forged.status, "unverifiable");
  const wrongDigest = evaluateProbeResults(specs, [{ id: "p1", kind: "file_exists", path: "output/report.md", status: "pass" }], "deadbeef");
  assert.equal(wrongDigest.status, "unverifiable");
  const unknown = evaluateProbeResults(specs, [{ id: "p1", kind: "file_exists", path: "output/report.md", status: "weird" }], digest);
  assert.equal(unknown.status, "unverifiable");
  const fail = evaluateProbeResults(specs, [{ id: "p1", kind: "file_exists", path: "output/report.md", status: "fail" }], digest);
  assert.equal(fail.status, "fail");
});

test("probe diagnostics are enum-only and redacted before persistence", () => {
  const secret = "sk-live-SYNTHETIC_RECEIPT_SECRET_20261108";
  const [result] = sanitizeProbeResults([{
    id: "p1",
    kind: "file_contains",
    path: "output/report.md",
    status: "fail",
    code: `token=${secret}`,
    message: `api_key=${secret} ${JSON.stringify({ nested: { token: secret, note: "nested diagnostic" } })}`,
  }]);
  // 规格身份与结论不能被脱敏改写，否则会破坏回执匹配。
  assert.equal(result.id, "p1");
  assert.equal(result.kind, "file_contains");
  assert.equal(result.path, "output/report.md");
  assert.equal(result.status, "fail");
  assert.equal(result.code, "PROBE_DIAGNOSTIC");
  assert.ok(!result.message.includes(secret), "synthetic secret must not survive");
  assert.match(result.message, /已脱敏/);
  assert.equal(sanitizeVerificationCode("PROBE_FAILED"), "PROBE_FAILED");
  assert.equal(sanitizeVerificationCode(`token=${secret}`), "VERIFY_DIAGNOSTIC");
});

test("buildStepPrompt carries checkpoint, memory, contract and tool requirement", () => {
  const goal = { id: "g", threadId: "t", title: "目标", objective: "完成", acceptance: "通过", status: "running", currentAttempt: 1, maxAttempts: 2, steps: [], createdAt: 0, updatedAt: 0 };
  const step = { id: "s", goalId: "g", seq: 1, title: "步骤", instruction: "执行", acceptance: "完成", checks: { requireTool: true }, dependsOn: [], status: "running", attempt: 1, maxAttempts: 2, updatedAt: 0 };
  const prompt = buildStepPrompt(goal, step, 1, [{ id: "m", scope: "global", key: "记忆", value: "值", source: "manual", confidence: 1, tags: [], createdAt: 0, updatedAt: 0 }], { summary: "上次" });
  assert.match(prompt, /必须实际调用工具/);
  assert.match(prompt, /上次/);
  assert.match(prompt, /长期记忆/);
  assert.match(prompt, /ASTER_CHECKPOINT/);
});

test("buildStepPrompt passes accepted dependency summaries and artifact refs without private context", () => {
  const goal = { id: "g", threadId: "t", title: "目标", objective: "完成", acceptance: "通过", status: "running", currentAttempt: 1, maxAttempts: 2, steps: [], createdAt: 0, updatedAt: 0 };
  const step = { id: "s2", goalId: "g", seq: 2, title: "审阅", instruction: "审阅上游", acceptance: "完成", checks: {}, dependsOn: [1], status: "running", attempt: 1, maxAttempts: 2, updatedAt: 0 };
  const prompt = buildStepPrompt(goal, step, 2, [], undefined, [{
    seq: 1,
    stepId: "s1",
    title: "调查",
    summary: "A_VERIFIED_SUMMARY",
    receiptId: "turn-end:turn-a",
    evidenceRefs: ["trace:turn-a"],
    artifactRefs: [{
      artifactId: "step-result:s1",
      version: 1,
      sha256: "d".repeat(64),
      storage: "worker",
      uri: "artifact://worker/step-result%3As1/1",
      accessScope: { kind: "personal" },
    }],
  }]);
  assert.match(prompt, /已验收的上游依赖/);
  assert.match(prompt, /A_VERIFIED_SUMMARY/);
  assert.match(prompt, /step-result:s1 v1 sha256=d{64}/);
  assert.match(prompt, /不能假装已经使用该产物/);
  assert.doesNotMatch(prompt, /A_PRIVATE_THREAD_MEMORY/);
});

test("goal metrics aggregate completion, retries, usage and duration", () => {
  const step = (attempt) => ({ id: "s", goalId: "g", seq: 1, title: "s", instruction: "s", acceptance: "", checks: {}, dependsOn: [], status: "completed", attempt, maxAttempts: 3, updatedAt: 0 });
  const goal = (status, attempt) => ({ id: "g", threadId: "t", title: "g", objective: "g", acceptance: "g", status, currentAttempt: 1, maxAttempts: 3, steps: [step(attempt)], createdAt: 0, updatedAt: 0 });
  const metrics = computeGoalMetrics(
    [goal("completed", 2), goal("blocked", 1)],
    [{ goalId: "g", status: "completed", usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.01 }, createdAt: 100, endedAt: 300 }],
    3,
    1,
  );
  assert.equal(metrics.totalGoals, 2);
  assert.equal(metrics.completed, 1);
  assert.equal(metrics.blocked, 1);
  assert.equal(metrics.completionRate, 0.5);
  assert.equal(metrics.retries, 1);
  assert.equal(metrics.inputTokens, 10);
  assert.equal(metrics.totalTokens, 15);
  assert.equal(metrics.humanInterventions, 3);
  assert.equal(metrics.averageDurationMs, 200);
});

test("verifyStepResult follows fixed verification order and rejects false positives even with manual=true", () => {
  const completedTool = { id: "t1", title: "edit", kind: "edit", status: "completed" };
  const runningTool = { id: "t2", title: "bash", kind: "execute", status: "running" };

  // 1. checkpoint status=failed/blocked fails even when text/tools/contains/regex/manual are all set
  const failedCp = verifyStepResult(
    { checks: checks({ requireText: true, requireTool: true, contains: ["SUCCESS"], regex: "SUCCESS", manual: true }) },
    { text: 'SUCCESS\nASTER_CHECKPOINT: {"status":"failed","summary":"cmd failed"}', tools: [completedTool] },
  );
  assert.equal(failedCp.ok, false);
  assert.notEqual(failedCp.manual, true);
  assert.equal(failedCp.failureClass, "after_accept");
  const failedNoTools = verifyStepResult(
    { checks: checks({ requireText: true, contains: ["SUCCESS"], manual: true }) },
    { text: 'SUCCESS\nASTER_CHECKPOINT: {"status":"failed","summary":"cmd failed"}', tools: [] },
  );
  assert.equal(failedNoTools.ok, false);
  assert.notEqual(failedNoTools.manual, true);
  assert.equal(failedNoTools.failureClass, "verification_failed");

  // 2. requireText=false permits empty text when no other check fails
  assert.equal(verifyStepResult({ checks: checks({ requireText: false }) }, { text: "", tools: [] }).ok, true);
  assert.equal(verifyStepResult({ checks: checks({ requireText: true }) }, { text: "   ", tools: [] }).ok, false);

  // 3. requireTool requires a completed tool, while ANY tool (even running) marks hasSideEffects=true
  const onlyRunning = verifyStepResult(
    { checks: checks({ requireTool: true, manual: true }) },
    { text: "已完成", tools: [runningTool] },
  );
  assert.equal(onlyRunning.ok, false);
  assert.notEqual(onlyRunning.manual, true);
  assert.equal(onlyRunning.failureClass, "after_accept");

  // 4. contains/regex fail before manual=true; manual cannot mask pre-check failures
  const forgedDone = verifyStepResult(
    { checks: checks({ requireText: true, contains: ["VERIFIED_BUILD_HASH"], manual: true }) },
    { text: '已经全部完成\nASTER_CHECKPOINT: {"status":"done","summary":"done"}', tools: [completedTool] },
  );
  assert.equal(forgedDone.ok, false);
  assert.notEqual(forgedDone.manual, true);
  assert.equal(forgedDone.failureClass, "after_accept");

  const regexFail = verifyStepResult(
    { checks: checks({ requireText: true, regex: "DONE:[0-9]+", manual: true }) },
    { text: "DONE:abc", tools: [] },
  );
  assert.equal(regexFail.ok, false);
  assert.notEqual(regexFail.manual, true);
});

test("stepChecksDigest and goalEvidenceDigest bind full normalized checks, steps, reviews and verifications", () => {
  const c1 = normalizeChecks({ manual: true, contains: ["a"], probes: [{ id: "p1", kind: "file_exists", path: "out.txt" }] });
  const c2 = normalizeChecks({ probes: [{ path: "out.txt", kind: "file_exists", id: "p1" }], contains: ["a"], manual: true });
  assert.equal(stepChecksDigest(c1), stepChecksDigest(c2));
  const c3 = normalizeChecks({ ...c1, manual: false });
  assert.notEqual(stepChecksDigest(c1), stepChecksDigest(c3));

  const baseStep = {
    id: "s1",
    goalId: "g1",
    seq: 1,
    title: "步骤1",
    instruction: "do",
    acceptance: "ok",
    checks: c1,
    dependsOn: [],
    status: "completed",
    attempt: 1,
    maxAttempts: 2,
    receiptId: "r1",
    reviewedAttempt: 1,
    reviewDecision: "accept",
    reviewedSpecsDigest: stepChecksDigest(c1),
    writebackState: "applied",
    verification: {
      id: "v1",
      goalId: "g1",
      stepId: "s1",
      attempt: 1,
      status: "pass",
      specs: c1.probes,
      specsDigest: probeSpecsDigest(c1.probes),
      results: [{ id: "p1", kind: "file_exists", path: "out.txt", status: "pass" }],
      createdAt: 1,
    },
    updatedAt: 1,
  };
  const d1 = goalEvidenceDigest({ checks: { manual: true }, steps: [baseStep] });
  const d2 = goalEvidenceDigest({ checks: { manual: true }, steps: [{ ...baseStep, attempt: 2 }] });
  const d3 = goalEvidenceDigest({ checks: { manual: true }, steps: [{ ...baseStep, reviewDecision: "reject" }] });
  const d4 = goalEvidenceDigest({ checks: { manual: true }, steps: [{ ...baseStep, writebackState: "conflict" }] });
  const d5 = goalEvidenceDigest({ checks: { manual: false }, steps: [baseStep] });
  assert.notEqual(d1, d2);
  assert.notEqual(d1, d3);
  assert.notEqual(d1, d4);
  assert.notEqual(d1, d5);
});

test("web GoalPanel and api enforce Phase A versioned review and inline side-effect confirmation without window.confirm", async () => {
  const panelSource = readFileSync(resolve(import.meta.dirname, "../../../apps/web/src/components/GoalPanel.tsx"), "utf8");
  assert.equal(/window\.confirm|\bconfirm\s*\(/.test(panelSource), false, "GoalPanel must not use window.confirm");
  assert.match(panelSource, /SIDE_EFFECTS_CONFIRMATION_REQUIRED/);
  assert.match(panelSource, /expectedVersion/);
  assert.match(panelSource, /confirmSideEffects/);
  assert.match(panelSource, /scope:\s*"step"/);
  assert.match(panelSource, /scope:\s*"goal"/);

  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    requests.push({ url: String(url), method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (String(url).includes("/retry") && !JSON.parse(String(init.body)).confirmSideEffects) {
      return new Response(JSON.stringify({
        error: "需要确认副作用",
        code: "SIDE_EFFECTS_CONFIRMATION_REQUIRED",
        currentVersion: 7,
        goal: { id: "g1", version: 7, unresolvedRisks: [{ stepId: "s1", attempt: 1, revision: 2, reasons: ["result_unknown"] }] },
        risks: [{ stepId: "s1", attempt: 1, revision: 2, reasons: ["result_unknown"] }],
      }), { status: 409, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ goal: { id: "g1", version: 8 } }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const { build } = await import("esbuild");
    const bundled = await build({
      entryPoints: [resolve(import.meta.dirname, "../../../apps/web/src/shared/api.ts")],
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
    });
    const { api, ApiError } = await import("data:text/javascript;base64," + Buffer.from(bundled.outputFiles[0].text).toString("base64"));
    await api.reviewGoal("g1", { expectedVersion: 4, scope: "step", stepId: "s1", decision: "accept" });
    await api.reviewGoal("g1", { expectedVersion: 5, scope: "goal", decision: "accept" });
    await api.replanGoal("g1", { expectedVersion: 6, steps: [{ instruction: "next" }], confirmSideEffects: true });
    await api.planDecision("g1", { expectedVersion: 6, decision: "approve", confirmSideEffects: true });
    await assert.rejects(
      () => api.retryGoal("g1", { expectedVersion: 6 }),
      (err) => err instanceof ApiError && err.status === 409 && err.code === "SIDE_EFFECTS_CONFIRMATION_REQUIRED" && err.payload?.currentVersion === 7,
    );
    await api.retryGoal("g1", { expectedVersion: 7, confirmSideEffects: true });
    assert.deepEqual(requests[0].body, { expectedVersion: 4, scope: "step", stepId: "s1", decision: "accept" });
    assert.deepEqual(requests[1].body, { expectedVersion: 5, scope: "goal", decision: "accept" });
    assert.deepEqual(requests[2].body, { expectedVersion: 6, steps: [{ instruction: "next" }], confirmSideEffects: true });
    assert.deepEqual(requests[3].body, { expectedVersion: 6, decision: "approve", confirmSideEffects: true });
    assert.deepEqual(requests[5].body, { expectedVersion: 7, confirmSideEffects: true });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Phase C: parseSteps enforces strict dependsOn, DAG cycle detection, workspace exclusions and capability limits", () => {
  // 1. undefined uses sequential fallback; explicit [] stays parallel
  const mixed = parseSteps([
    { instruction: "步骤1" },
    { instruction: "步骤2", dependsOn: [] },
    { instruction: "步骤3" },
  ]);
  assert.deepEqual(mixed[0].dependsOn, []);
  assert.deepEqual(mixed[1].dependsOn, []);
  assert.deepEqual(mixed[2].dependsOn, [2]);

  // 2. Invalid dependsOn shapes/ranges/self-dependency rejected
  assert.throws(() => parseSteps([{ instruction: "s", dependsOn: "1" }]), /数组/);
  assert.throws(() => parseSteps([{ instruction: "s", dependsOn: ["1"] }]), /整数/);
  assert.throws(() => parseSteps([{ instruction: "s", dependsOn: [1.5] }]), /整数/);
  assert.throws(() => parseSteps([{ instruction: "s", dependsOn: [99] }]), /越界/);
  assert.throws(() => parseSteps([{ instruction: "s", dependsOn: [1] }]), /依赖自己/);

  // 3. DAG cycle rejected (2-node and 3-node)
  assert.throws(() => parseSteps([
    { instruction: "a", dependsOn: [2] },
    { instruction: "b", dependsOn: [1] },
  ]), /循环/);
  assert.throws(() => parseSteps([
    { instruction: "a", dependsOn: [3] },
    { instruction: "b", dependsOn: [1] },
    { instruction: "c", dependsOn: [2] },
  ]), /循环/);

  // 4. Workspace normalization and excluded directory check
  const wsStep = parseSteps([{ instruction: "ok", workspace: "./apps\\web" }])[0];
  assert.equal(wsStep.workspace, "apps/web");
  assert.throws(() => parseSteps([{ instruction: "x", workspace: "" }]), /workspace/);
  assert.throws(() => parseSteps([{ instruction: "x", workspace: "../escape" }]), /workspace/);
  assert.throws(() => parseSteps([{ instruction: "x", workspace: "apps/node_modules/pkg" }]), /排除目录/);
  assert.throws(() => parseSteps([{ instruction: "x", workspace: ".aster-workspaces/g1/s1" }]), /排除目录/);
  assert.throws(() => parseSteps([{ instruction: "x", workspace: "dist/out" }]), /排除目录/);

  // 5. requiredCapabilities bounds & offline/unknown tags permitted
  const capStep = parseSteps([{ instruction: "ok", requiredCapabilities: [" OS:Plan9 ", "gpu:cuda", "os:plan9"] }])[0];
  assert.deepEqual(capStep.requiredCapabilities, ["gpu:cuda", "os:plan9"]);
  assert.throws(() => parseSteps([{
    instruction: "too many",
    requiredCapabilities: Array.from({ length: 17 }, (_, i) => `c:${i}`),
  }]), /最多 16/);
  assert.throws(() => parseSteps([{
    instruction: "too long",
    requiredCapabilities: ["x".repeat(65)],
  }]), /无效项/);
  assert.throws(() => parseSteps([{
    instruction: "control char",
    requiredCapabilities: ["a\nb"],
  }]), /无效项/);
});

test("Phase C: draftsToPlanSteps and planStepsToDrafts preserve all 11 fields and probe primitive types", () => {
  const inputSteps = [
    {
      title: "检查配置",
      instruction: "检查并记录结果",
      acceptance: "字段匹配",
      dependsOn: [],
      maxAttempts: 3,
      ownerBotId: "bot-a",
      workspace: "./apps/a",
      accessMode: "write",
      resources: [" Shared:DB ", "build:lock"],
      requiredCapabilities: ["OS:Linux", "toolset:node"],
      checks: {
        requireText: true,
        requireTool: true,
        manual: true,
        contains: ["DONE"],
        probes: [
          { id: "p-empty", kind: "json_path_equals", path: "out.json", jsonPath: "empty", expected: "" },
          { id: "p-str", kind: "json_path_equals", path: "out.json", jsonPath: "codeStr", expected: "123" },
          { id: "p-num", kind: "json_path_equals", path: "out.json", jsonPath: "codeNum", expected: 123 },
          { id: "p-bool", kind: "json_path_equals", path: "out.json", jsonPath: "flag", expected: false },
          { id: "p-null", kind: "json_path_equals", path: "out.json", jsonPath: "nil", expected: null },
        ],
      },
    },
  ];
  const drafts = parseSteps(inputSteps);
  const planSteps = draftsToPlanSteps(drafts);
  const roundtrip = planStepsToDrafts(planSteps);
  assert.deepEqual(roundtrip, drafts);
  assert.equal(roundtrip[0].ownerBotId, "bot-a");
  assert.equal(roundtrip[0].workspace, "apps/a");
  assert.equal(roundtrip[0].accessMode, "write");
  assert.deepEqual(roundtrip[0].resources, ["build:lock", "shared:db"]);
  assert.deepEqual(roundtrip[0].requiredCapabilities, ["os:linux", "toolset:node"]);
  assert.strictEqual(roundtrip[0].checks.probes[0].expected, "");
  assert.strictEqual(roundtrip[0].checks.probes[1].expected, "123");
  assert.strictEqual(roundtrip[0].checks.probes[2].expected, 123);
  assert.strictEqual(roundtrip[0].checks.probes[3].expected, false);
  assert.strictEqual(roundtrip[0].checks.probes[4].expected, null);

  // Reject object/array/undefined expected in normalizeProbeSpecs
  assert.throws(() => normalizeProbeSpecs([{ id: "p1", kind: "json_path_equals", path: "a.json", jsonPath: "x", expected: { a: 1 } }]), /对象或数组|只能是/);
  assert.throws(() => normalizeProbeSpecs([{ id: "p1", kind: "json_path_equals", path: "a.json", jsonPath: "x", expected: [1] }]), /只能是/);
  assert.throws(() => normalizeProbeSpecs([{ id: "p1", kind: "json_path_equals", path: "a.json", jsonPath: "x" }]), /缺少期望值/);
});

test("Phase C: reconcileReplanProbeObligations enforces scoped matching, workspaceBase, 5-condition compatibility and probe limit", () => {
  const mkStep = (seq, overrides = {}) => ({
    id: `s${seq}`,
    goalId: "g1",
    seq,
    title: `步骤${seq}`,
    instruction: "do",
    acceptance: "ok",
    checks: {},
    dependsOn: [],
    status: "failed",
    attempt: 1,
    maxAttempts: 2,
    updatedAt: 1,
    ...overrides,
  });

  // 1. workspaceBase takes priority over overwritten .aster-workspaces path
  assert.equal(normalizeStepWorkspaceScope(".aster-workspaces/g1/s1-a1", "apps/a"), "apps/a");
  assert.equal(normalizeStepWorkspaceScope(".aster-workspaces/g1/s1-a1", ""), "");
  assert.equal(normalizeStepWorkspaceScope("./apps\\a", undefined), "apps/a");

  // 2. Scoped obligations do NOT merge across workspace or ownerBotId
  const twoWsSteps = [
    mkStep(1, { ownerBotId: "bot-a", workspace: "apps/a", checks: { probes: [{ id: "probe-1", kind: "file_exists", path: "report.md" }] } }),
    mkStep(2, { ownerBotId: "bot-a", workspace: "apps/b", checks: { probes: [{ id: "probe-1", kind: "file_exists", path: "report.md" }] } }),
  ];
  const obligations = scopedProbeObligations(twoWsSteps, "bot-a");
  assert.equal(obligations.length, 2);

  // 3. Cross-workspace or cross-owner same path CANNOT satisfy obligation
  const wrongWs = parseSteps([{ instruction: "new", ownerBotId: "bot-a", workspace: "apps/b", checks: { probes: [{ id: "p1", kind: "file_exists", path: "report.md" }] } }]);
  assert.equal(missingScopedProbeObligations([obligations[0]], wrongWs, "bot-a").length, 1);

  const wrongOwner = parseSteps([{ instruction: "new", ownerBotId: "bot-b", workspace: "apps/a", checks: { probes: [{ id: "p1", kind: "file_exists", path: "report.md" }] } }]);
  assert.equal(missingScopedProbeObligations([obligations[0]], wrongOwner, "bot-a").length, 1);

  // 4. Single-step readonly compatibility with duplicate probe-1 IDs renumbers cleanly
  const dupIdSteps = [
    mkStep(1, { ownerBotId: "bot-a", checks: { probes: [{ id: "probe-1", kind: "file_exists", path: "a.txt" }] } }),
    mkStep(2, { ownerBotId: "bot-a", checks: { probes: [{ id: "probe-1", kind: "file_exists", path: "b.txt" }] } }),
  ];
  const singleReadonly = parseSteps([{ instruction: "合并保留", ownerBotId: "bot-a" }]);
  const compatOk = reconcileReplanProbeObligations(dupIdSteps, singleReadonly, "bot-a");
  assert.equal(compatOk.ok, true);
  assert.equal(compatOk.inheritedCount, 2);
  assert.deepEqual(singleReadonly[0].checks.probes.map((p) => p.id), ["probe-1", "probe-2"]);

  // 5. Fails compatibility if workspace differs, owner differs, multi-step, write step, or explicit probes omit one
  assert.equal(reconcileReplanProbeObligations(dupIdSteps, parseSteps([{ instruction: "x", ownerBotId: "bot-a", workspace: "apps/b" }]), "bot-a").ok, false);
  assert.equal(reconcileReplanProbeObligations(dupIdSteps, parseSteps([{ instruction: "x", ownerBotId: "bot-b" }]), "bot-a").ok, false);
  assert.equal(reconcileReplanProbeObligations(dupIdSteps, parseSteps([{ instruction: "x" }, { instruction: "y" }]), "bot-a").ok, false);

  // 6. >20 probes inheritance returns controlled error { ok: false } instead of throwing
  const twentyOneSteps = [
    mkStep(1, {
      ownerBotId: "bot-a",
      checks: {
        probes: Array.from({ length: 15 }, (_, i) => ({ id: `a-${i + 1}`, kind: "file_exists", path: `a${i}.txt` })),
      },
    }),
    mkStep(2, {
      ownerBotId: "bot-a",
      checks: {
        probes: Array.from({ length: 6 }, (_, i) => ({ id: `a-${i + 1}`, kind: "file_exists", path: `b${i}.txt` })),
      },
    }),
  ];
  const overflowDraft = parseSteps([{ instruction: "overflow", ownerBotId: "bot-a" }]);
  const overflowRes = reconcileReplanProbeObligations(twentyOneSteps, overflowDraft, "bot-a");
  assert.equal(overflowRes.ok, false);
  if (!overflowRes.ok) {
    assert.equal(overflowRes.code, "PROBE_OBLIGATION_MISSING");
  }
  assert.throws(() => inheritProbeSpecs([], twentyOneSteps.flatMap((x) => x.checks.probes)), /最多 20/);
});

test("parallel roots and downstream join retain explicitly empty dependencies", () => {
  const steps = parseSteps([
    { instruction: "frontend", dependsOn: [] },
    { instruction: "backend", dependsOn: [] },
    { instruction: "integration", dependsOn: [1, 2] },
  ]);
  assert.deepEqual(steps.map(s => s.dependsOn), [[], [], [1, 2]]);
});
