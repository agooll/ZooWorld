import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
class ApiError extends Error {
  constructor(message, status, code, currentVersion, payload) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.currentVersion = currentVersion;
    this.payload = payload;
  }
}
import {
  buildProbeSpecsFromDrafts,
  createEmptyProbe,
  createEmptyStep,
  eligibleOwnerBots,
  importMultilineSteps,
  knownDaemonCapabilities,
  moveStep,
  parseProbeExpectedLiteral,
  prefillStepsFromGoal,
  reconcileRiskConfirmOnError,
  removeStep,
  resolveBrokenDependency,
  runGoalAction,
  stepConstraintSummary,
  toggleStepDependency,
  validateAndBuildSteps,
  validateGoalProbes,
} from "./goalStepEditor.ts";

test("parseProbeExpectedLiteral preserves primitive types and rejects unentered/object/array", () => {
  assert.equal(parseProbeExpectedLiteral('""'), "");
  assert.equal(parseProbeExpectedLiteral('"123"'), "123");
  assert.equal(typeof parseProbeExpectedLiteral('"123"'), "string");
  assert.equal(parseProbeExpectedLiteral("123"), 123);
  assert.equal(parseProbeExpectedLiteral("true"), true);
  assert.equal(parseProbeExpectedLiteral("false"), false);
  assert.equal(parseProbeExpectedLiteral("null"), null);
  assert.equal(parseProbeExpectedLiteral("ok"), "ok");

  assert.throws(() => parseProbeExpectedLiteral(""), /缺少期望值/);
  assert.throws(() => parseProbeExpectedLiteral("   "), /缺少期望值/);
  assert.throws(() => parseProbeExpectedLiteral('{"a":1}'), /不支持对象或数组/);
  assert.throws(() => parseProbeExpectedLiteral("[1,2]"), /不支持对象或数组/);
  assert.throws(() => parseProbeExpectedLiteral("{bad"), /不支持对象或数组/);
  assert.throws(() => parseProbeExpectedLiteral('"unclosed'), /引号/);
});

test("buildProbeSpecsFromDrafts rejects half-filled probes without silent filtering", () => {
  assert.throws(() => buildProbeSpecsFromDrafts([{
    ...createEmptyProbe("file_exists"),
    path: "   ",
  }]), /缺少相对路径/);
  assert.throws(() => buildProbeSpecsFromDrafts([{
    ...createEmptyProbe("file_contains"),
    path: "out.txt",
    containsText: " , ",
  }]), /缺少必需文本/);
  assert.throws(() => buildProbeSpecsFromDrafts([{
    ...createEmptyProbe("json_path_equals"),
    path: "out.json",
    jsonPath: "",
    expectedRaw: "true",
  }]), /缺少 JSON 字段路径/);
  assert.throws(() => buildProbeSpecsFromDrafts([{
    ...createEmptyProbe("json_path_equals"),
    path: "out.json",
    jsonPath: "ok",
    expectedRaw: "",
  }]), /缺少期望值/);

  const valid = validateGoalProbes([{
    ...createEmptyProbe("json_path_equals"),
    path: "out.json",
    jsonPath: "emptyKey",
    expectedRaw: '""',
  }]);
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.probes[0].expected, "");
  }
});

test("removeStep blocks submission on broken dependency until explicitly resolved, and moveStep preserves edges", () => {
  const s1 = createEmptyStep({ title: "第一步", instruction: "收集输入" });
  const s2 = createEmptyStep({ title: "第二步", instruction: "处理数据", dependsOnClientIds: [s1.clientId] });
  const s3 = createEmptyStep({ title: "第三步", instruction: "汇总输出", dependsOnClientIds: [s2.clientId] });
  const list = [s1, s2, s3];

  // Deleting s1 leaves s2 with a broken dependency and s3 still bound to s2
  const afterDelete = removeStep(list, s1.clientId);
  assert.equal(afterDelete.length, 2);
  assert.equal(afterDelete[0].brokenDependencies.length, 1);
  assert.equal(afterDelete[0].brokenDependencies[0].kind, "deleted");
  assert.deepEqual(afterDelete[1].dependsOnClientIds, [s2.clientId]);

  const blocked = validateAndBuildSteps(afterDelete);
  assert.equal(blocked.canSubmit, false);
  assert.ok(blocked.stepErrors[s2.clientId]?.length > 0);

  // Explicit resolution removes broken dependency and allows submission
  const resolved = resolveBrokenDependency(afterDelete, s2.clientId, s1.clientId);
  const ready = validateAndBuildSteps(resolved);
  assert.equal(ready.canSubmit, true);
  assert.deepEqual(ready.payload[0].dependsOn, []);
  assert.deepEqual(ready.payload[1].dependsOn, [1]);

  // Moving s2 after s3 triggers dependency cycle detection cleanly without silently corrupting edges
  const moved = moveStep(resolved, s2.clientId, "down");
  assert.equal(moved[0].clientId, s3.clientId);
  assert.equal(moved[1].clientId, s2.clientId);
  const afterMove = validateAndBuildSteps(moved);
  assert.equal(afterMove.canSubmit, true);
  assert.deepEqual(afterMove.payload[0].dependsOn, [2]);
  assert.deepEqual(afterMove.payload[1].dependsOn, []);

  // Direct cycle is rejected
  const cyclic = toggleStepDependency(moved, s2.clientId, s3.clientId);
  const cyclicValidation = validateAndBuildSteps(cyclic);
  assert.equal(cyclicValidation.canSubmit, false);
  assert.ok(cyclicValidation.errors.some((msg) => msg.includes("循环")));
});

test("prefillStepsFromGoal handles completed/cancelled/skipped deps and prioritizes workspaceBase", () => {
  const goal = {
    id: "g1",
    threadId: "t1",
    title: "测试",
    objective: "obj",
    acceptance: "acc",
    status: "blocked",
    currentAttempt: 1,
    maxAttempts: 2,
    createdAt: 1,
    updatedAt: 1,
    steps: [
      { id: "st1", goalId: "g1", seq: 1, title: "已完成", instruction: "a", acceptance: "ok", checks: {}, dependsOn: [], status: "completed", attempt: 1, maxAttempts: 2, updatedAt: 1 },
      { id: "st2", goalId: "g1", seq: 2, title: "已取消", instruction: "b", acceptance: "ok", checks: {}, dependsOn: [], status: "cancelled", attempt: 0, maxAttempts: 2, updatedAt: 1 },
      {
        id: "st3", goalId: "g1", seq: 3, title: "写文件", instruction: "c", acceptance: "ok",
        checks: { probes: [{ id: "p1", kind: "file_exists", path: "out.txt" }] },
        dependsOn: [1, 2], status: "failed", attempt: 1, maxAttempts: 2, updatedAt: 1,
        accessMode: "write", workspace: ".aster-workspaces/g1/st3-a1", workspaceBase: "apps/a",
        ownerBotId: "bot-a", requiredCapabilities: ["os:linux"],
      },
      { id: "st4", goalId: "g1", seq: 4, title: "已跳过", instruction: "d", acceptance: "ok", checks: {}, dependsOn: [], status: "skipped", attempt: 0, maxAttempts: 2, updatedAt: 1 },
      {
        id: "st5", goalId: "g1", seq: 5, title: "根目录写", instruction: "e", acceptance: "ok",
        checks: { probes: [{ id: "p2", kind: "file_exists", path: "root.txt" }] },
        dependsOn: [4], status: "pending", attempt: 1, maxAttempts: 2, updatedAt: 1,
        accessMode: "write", workspace: ".aster-workspaces/g1/st5-a1", workspaceBase: "",
      },
    ],
  };

  const prefilled = prefillStepsFromGoal(goal);
  assert.equal(prefilled.length, 2);
  assert.equal(prefilled[0].workspace, "apps/a");
  assert.equal(prefilled[1].workspace, "");
  assert.equal(prefilled[0].removedCompletedDependencies.length, 1);
  assert.equal(prefilled[0].removedCompletedDependencies[0].seq, 1);
  assert.equal(prefilled[0].brokenDependencies.length, 1);
  assert.equal(prefilled[0].brokenDependencies[0].kind, "cancelled");
  assert.equal(prefilled[1].brokenDependencies.length, 1);
  assert.equal(prefilled[1].brokenDependencies[0].kind, "skipped");

  assert.equal(validateAndBuildSteps(prefilled).canSubmit, false);

  let fixed = resolveBrokenDependency(prefilled, prefilled[0].clientId, "seq:2");
  fixed = resolveBrokenDependency(fixed, prefilled[1].clientId, "seq:4");
  const validated = validateAndBuildSteps(fixed);
  assert.equal(validated.canSubmit, true);
  assert.deepEqual(validated.payload[0].dependsOn, []);
  assert.deepEqual(validated.payload[1].dependsOn, []);
  assert.equal(validated.payload[0].workspace, "apps/a");
  assert.equal(validated.payload[1].workspace, undefined);
});

test("validateAndBuildSteps enforces write probes, workspace exclusions, capability limits and constraint summary", () => {
  const writeWithoutProbe = createEmptyStep({
    title: "写入",
    instruction: "修改代码",
    accessMode: "write",
    workspace: "apps/../secret",
  });
  const bad = validateAndBuildSteps([writeWithoutProbe]);
  assert.equal(bad.canSubmit, false);
  const errs = bad.stepErrors[writeWithoutProbe.clientId] ?? [];
  assert.ok(errs.some((e) => e.includes("探针")));
  assert.ok(errs.some((e) => e.includes("工作目录")));

  const excludedDir = createEmptyStep({
    instruction: "检查",
    workspace: "foo/node_modules/bar",
  });
  const badExcluded = validateAndBuildSteps([excludedDir]);
  assert.equal(badExcluded.canSubmit, false);
  assert.ok((badExcluded.stepErrors[excludedDir.clientId] ?? []).some((e) => e.includes("排除目录")));

  const tooManyCaps = createEmptyStep({
    instruction: "检查",
    requiredCapabilities: Array.from({ length: 17 }, (_, i) => `cap:${i}`),
  });
  assert.equal(validateAndBuildSteps([tooManyCaps]).canSubmit, false);

  const imported = importMultilineSteps("步骤一\n步骤二", [], "replace");
  assert.equal(imported.length, 2);
  assert.equal(imported[0].accessMode, "readonly");
  assert.deepEqual(imported[1].dependsOnClientIds, [imported[0].clientId]);

  const summary = stepConstraintSummary(
    createEmptyStep({
      accessMode: "write",
      ownerBotId: "bot-1",
      workspace: "apps/web",
      requiredCapabilities: ["os:linux"],
      resourcesText: "db:main",
      probes: [createEmptyProbe("file_exists")],
    }),
    new Map([["bot-1", "架构师"]]),
  );
  assert.ok(summary.includes("受控写入"));
  assert.ok(summary.includes("负责：架构师"));
  assert.ok(summary.includes("目录：apps/web"));
  assert.ok(summary.includes("能力：os:linux"));
  assert.ok(summary.includes("探针 1 条"));

  const bots = [
    { id: "b1", name: "B1", instructions: "", model: "m" },
    { id: "b2", name: "B2", instructions: "", model: "m" },
  ];
  const room = {
    id: "r1",
    title: "R",
    coordinatorBotId: "b1",
    threadId: "t1",
    version: 1,
    createdAt: 1,
    updatedAt: 1,
    members: [
      { botId: "b1", name: "B1", model: "m", role: "coordinator", joinedAt: 1 },
      { botId: "b2", name: "B2", model: "m", role: "member", joinedAt: 1, removedAt: 99 },
    ],
  };
  assert.deepEqual(eligibleOwnerBots(bots, room).map((b) => b.id), ["b1"]);
  assert.deepEqual(
    knownDaemonCapabilities([{
      daemonId: "d1",
      name: "D1",
      status: "online",
      connectionEpoch: 1,
      capabilities: { os: "Linux", arch: "x64", toolsets: ["git", "node"] },
    }]),
    ["arch:x64", "os:linux", "toolset:git", "toolset:node"],
  );
});

test("runGoalAction and reconcileRiskConfirmOnError reset checked on 400/403/network errors and refresh on 409", async () => {
  const goalPanelSource = readFileSync(new URL("./GoalPanel.tsx", import.meta.url), "utf8");
  assert.match(goalPanelSource, /runGoalAction\(/, "GoalPanel.tsx must delegate action error handling to runGoalAction");

  const risk1 = { stepId: "st-1", attempt: 1, revision: 1, reasons: ["tool_invoked"] };
  const risk2 = { stepId: "st-1", attempt: 1, revision: 2, reasons: ["tool_invoked", "after_accept"] };
  const makeGoal = (version, unresolvedRisks = [risk1]) => ({
    id: "g1",
    threadId: "t1",
    title: "测试目标",
    objective: "obj",
    acceptance: "acc",
    status: "waiting_review",
    version,
    currentAttempt: 1,
    maxAttempts: 2,
    createdAt: 1,
    updatedAt: 1,
    steps: [],
    unresolvedRisks,
  });

  // 1. 409 SIDE_EFFECTS_CONFIRMATION_REQUIRED opens risk confirm unchecked
  let riskConfirm = null;
  let cancelConfirmFor = "g1";
  let busy = false;
  let error = "";
  let latestGoal = null;
  let metricsLoads = 0;

  const setRiskConfirm = (updater) => {
    riskConfirm = typeof updater === "function" ? updater(riskConfirm) : updater;
  };
  const setCancelConfirmFor = (updater) => {
    cancelConfirmFor = typeof updater === "function" ? updater(cancelConfirmFor) : updater;
  };

  const ok1 = await runGoalAction({
    goalId: "g1",
    action: async () => {
      throw new ApiError(
        "需要确认风险",
        409,
        "SIDE_EFFECTS_CONFIRMATION_REQUIRED",
        3,
        { goal: makeGoal(3, [risk1]), risks: [risk1] },
      );
    },
    context: { action: "plan_approve" },
    setBusy: (v) => { busy = v; },
    setError: (v) => { error = v; },
    onChange: (g) => { latestGoal = g; },
    setRiskConfirm,
    setCancelConfirmFor,
    loadMetrics: () => { metricsLoads += 1; },
  });
  assert.equal(ok1, false);
  assert.equal(busy, false);
  assert.equal(latestGoal?.version, 3);
  assert.equal(riskConfirm?.goalId, "g1");
  assert.equal(riskConfirm?.action, "plan_approve");
  assert.equal(riskConfirm?.version, 3);
  assert.equal(riskConfirm?.checked, false);

  // User checks confirmation box, then encounters 409 (e.g. UNKNOWN_OWNER_BOT / MODEL_CAPABILITY_UNSUPPORTED / VERSION_CONFLICT)
  riskConfirm = { ...riskConfirm, checked: true };
  const ok409Refresh = await runGoalAction({
    goalId: "g1",
    action: async () => {
      throw new ApiError("负责机器人不存在", 409, "UNKNOWN_OWNER_BOT", 4, {
        goal: makeGoal(4, [risk2]),
      });
    },
    context: { action: "plan_approve" },
    setBusy: (v) => { busy = v; },
    setError: (v) => { error = v; },
    onChange: (g) => { latestGoal = g; },
    setRiskConfirm,
    setCancelConfirmFor,
    loadMetrics: () => { metricsLoads += 1; },
  });
  assert.equal(ok409Refresh, false);
  assert.equal(riskConfirm?.checked, false, "409 with unresolved risks must reset checked");
  assert.equal(riskConfirm?.version, 4);
  assert.deepEqual(riskConfirm?.risks, [risk2]);

  // 2. 400 error (e.g. replan validation / ctx error) must reset checked without losing replanSteps
  const replanPayload = [{ instruction: "retry", dependsOn: [] }];
  riskConfirm = {
    goalId: "g1",
    action: "replan",
    version: 4,
    risks: [risk2],
    checked: true,
    replanSteps: replanPayload,
  };
  const ok400 = await runGoalAction({
    goalId: "g1",
    action: async () => {
      throw new ApiError("缺少探针义务", 400, "PROBE_OBLIGATION_MISSING", undefined, {
        goal: makeGoal(4, [risk2]),
      });
    },
    context: { action: "replan", replanSteps: replanPayload },
    setBusy: (v) => { busy = v; },
    setError: (v) => { error = v; },
    onChange: (g) => { latestGoal = g; },
    setRiskConfirm,
    setCancelConfirmFor,
    loadMetrics: () => { metricsLoads += 1; },
  });
  assert.equal(ok400, false);
  assert.equal(riskConfirm?.checked, false, "400 must reset checked");
  assert.deepEqual(riskConfirm?.replanSteps, replanPayload);

  // 3. 403 Forbidden must reset checked
  riskConfirm = { ...riskConfirm, checked: true };
  await runGoalAction({
    goalId: "g1",
    action: async () => {
      throw new ApiError("无权限操作", 403, "FORBIDDEN");
    },
    context: { action: "replan", replanSteps: replanPayload },
    setBusy: (v) => { busy = v; },
    setError: (v) => { error = v; },
    onChange: (g) => { latestGoal = g; },
    setRiskConfirm,
    setCancelConfirmFor,
    loadMetrics: () => { metricsLoads += 1; },
  });
  assert.equal(riskConfirm?.checked, false, "403 must reset checked");

  // 4. Network error (ApiError status 0 from fetch catch) AND raw TypeError must reset checked
  riskConfirm = { ...riskConfirm, checked: true };
  await runGoalAction({
    goalId: "g1",
    action: async () => {
      throw new ApiError("无法连接 Zoo World 服务，请检查服务是否已启动。", 0);
    },
    context: { action: "replan", replanSteps: replanPayload },
    setBusy: (v) => { busy = v; },
    setError: (v) => { error = v; },
    onChange: (g) => { latestGoal = g; },
    setRiskConfirm,
    setCancelConfirmFor,
    loadMetrics: () => { metricsLoads += 1; },
  });
  assert.equal(riskConfirm?.checked, false, "ApiError status=0 network error must reset checked");
  assert.match(error, /无法连接/);

  riskConfirm = { ...riskConfirm, checked: true };
  await runGoalAction({
    goalId: "g1",
    action: async () => {
      throw new TypeError("Failed to fetch");
    },
    context: { action: "plan_approve" },
    setBusy: (v) => { busy = v; },
    setError: (v) => { error = v; },
    onChange: (g) => { latestGoal = g; },
    setRiskConfirm,
    setCancelConfirmFor,
    loadMetrics: () => { metricsLoads += 1; },
  });
  assert.equal(riskConfirm?.checked, false, "raw TypeError network error must reset checked");

  // 5. Payloadless 409 resets checked without crashing; 409 with empty unresolvedRisks clears panel
  const payloadless409 = reconcileRiskConfirmOnError(
    { ...riskConfirm, checked: true },
    "g1",
    new ApiError("冲突", 409, "CONFLICT"),
    { action: "plan_approve" },
  );
  assert.equal(payloadless409?.checked, false);

  const cleared409 = reconcileRiskConfirmOnError(
    { ...riskConfirm, checked: true },
    "g1",
    new ApiError("目标已结束", 409, "TASK_FINISHED", 5, { goal: makeGoal(5, []) }),
    { action: "plan_approve" },
  );
  assert.equal(cleared409, null);

  // 6. Failure on another goalId does not clear/uncheck g1's riskConfirm
  const untouched = reconcileRiskConfirmOnError(
    { ...riskConfirm, checked: true },
    "g-other",
    new ApiError("错误", 400, "BAD_REQUEST"),
  );
  assert.equal(untouched?.checked, true);

  // 7. Success clears riskConfirm and cancelConfirmFor and refreshes metrics
  riskConfirm = { ...riskConfirm, checked: true };
  const okSuccess = await runGoalAction({
    goalId: "g1",
    action: async () => ({ goal: makeGoal(5, []) }),
    context: { action: "plan_approve" },
    setBusy: (v) => { busy = v; },
    setError: (v) => { error = v; },
    onChange: (g) => { latestGoal = g; },
    setRiskConfirm,
    setCancelConfirmFor,
    loadMetrics: () => { metricsLoads += 1; },
  });
  assert.equal(okSuccess, true);
  assert.equal(riskConfirm, null);
  assert.equal(cancelConfirmFor, null);
  assert.equal(metricsLoads, 1);
  assert.equal(error, "");
});