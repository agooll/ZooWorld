import test from "node:test";
import assert from "node:assert/strict";
import {
  buildTaskContext,
  isSupportedScope,
  validateResultReceipt,
  validateTaskContext,
} from "../src/contracts.ts";

const base = () => ({
  turnId: "turn-1",
  threadId: "thread-1",
  botId: "bot-1",
  goalId: "goal-1",
  stepId: "step-1",
  attempt: 2,
  leaseEpoch: 7,
  scope: { kind: "personal" },
  objective: "完成 P0",
  acceptance: "测试通过",
  createdAt: 1_700_000_000_000,
});

const expectation = {
  turnId: "turn-1",
  threadId: "thread-1",
  botId: "bot-1",
  goalId: "goal-1",
  stepId: "step-1",
  attempt: 2,
  leaseEpoch: 7,
};

test("task context builds a versioned personal context", () => {
  const result = buildTaskContext(base());
  assert.equal(result.ok, true);
  assert.equal(result.value.schemaVersion, 1);
  assert.equal(result.value.contextVersion, 1);
  assert.equal(result.value.botId, "bot-1");
  assert.deepEqual(result.value.scope, { kind: "personal" });
  assert.equal(validateTaskContext(result.value, expectation).ok, true);
});

test("room scope builds after P4 membership wiring; project still fails closed", () => {
  const room = buildTaskContext({ ...base(), scope: { kind: "room", id: "room-1" } });
  assert.equal(room.ok, true);
  assert.deepEqual(room.value.scope, { kind: "room", id: "room-1" });
  assert.equal(isSupportedScope({ kind: "room", id: "room-1" }), true);
  assert.equal(isSupportedScope({ kind: "project", id: "project-1" }), false);
  const project = buildTaskContext({ ...base(), scope: { kind: "project", id: "project-1" } });
  assert.equal(project.ok, false);
  assert.equal(project.code, "SCOPE_UNSUPPORTED");
  assert.equal(buildTaskContext({ ...base(), scope: { kind: "personal", id: "room-1" } }).ok, false);
  assert.equal(buildTaskContext({ ...base(), scope: { kind: "room" } }).code, "SCOPE_INVALID");
});

test("task context rejects forged owner, turn, step, attempt, epoch and version", () => {
  const context = buildTaskContext(base());
  assert.equal(context.ok, true);
  const cases = [
    [{ ...expectation, botId: "bot-2" }, "CONTEXT_OWNER_MISMATCH"],
    [{ ...expectation, turnId: "turn-2" }, "CONTEXT_TURN_MISMATCH"],
    [{ ...expectation, threadId: "thread-2" }, "CONTEXT_THREAD_MISMATCH"],
    [{ ...expectation, goalId: "goal-2" }, "CONTEXT_GOAL_MISMATCH"],
    [{ ...expectation, stepId: "step-2" }, "CONTEXT_STEP_MISMATCH"],
    [{ ...expectation, attempt: 3 }, "CONTEXT_ATTEMPT_MISMATCH"],
    [{ ...expectation, leaseEpoch: 6 }, "CONTEXT_LEASE_EXPIRED"],
  ];
  for (const [expected, code] of cases) {
    const result = validateTaskContext(context.value, expected);
    assert.equal(result.ok, false, code);
    assert.equal(result.code, code);
  }
  const stale = validateTaskContext({ ...context.value, contextVersion: 2 }, expectation);
  assert.equal(stale.ok, false);
  assert.equal(stale.code, "CONTEXT_VERSION_UNSUPPORTED");
  assert.equal(validateTaskContext(undefined, expectation).code, "CONTEXT_MISSING");
});

const dependency = (patch = {}) => ({
  goalId: "goal-1",
  stepId: "step-0",
  attempt: 1,
  receiptId: "turn-end:turn-0",
  summary: "上游已验收摘要",
  artifactRefs: [{
    artifactId: "step-result:step-0",
    version: 1,
    sha256: "c".repeat(64),
    storage: "worker",
    uri: "artifact://worker/step-result%3Astep-0/1",
    mediaType: "text/plain; charset=utf-8",
    bytes: 12,
    accessScope: { kind: "personal" },
  }],
  evidenceRefs: ["fixture"],
  ...patch,
});

test("P1 dependency results are accepted only when goal, attempt and artifacts are consistent", () => {
  const context = buildTaskContext({ ...base(), dependencyResults: [dependency()], inputArtifacts: [dependency().artifactRefs[0]] });
  assert.equal(context.ok, true);
  assert.equal(context.value.dependencyResults.length, 1);
  assert.equal(validateTaskContext(context.value, expectation).ok, true);

  const cases = [
    [dependency({ goalId: "goal-2" }), "DEPENDENCY_GOAL_MISMATCH"],
    [dependency({ attempt: 0 }), "DEPENDENCY_INVALID"],
    [dependency({ receiptId: "" }), "DEPENDENCY_INVALID"],
    [dependency({ artifactRefs: [{ ...dependency().artifactRefs[0], sha256: "bad" }] }), "DEPENDENCY_ARTIFACT_INVALID"],
    [dependency({ artifactRefs: [{ ...dependency().artifactRefs[0], storage: "tape" }] }), "DEPENDENCY_ARTIFACT_INVALID"],
  ];
  for (const [item, code] of cases) {
    const result = validateTaskContext({ ...context.value, dependencyResults: [item], inputArtifacts: undefined }, expectation);
    assert.equal(result.ok, false, code);
    assert.equal(result.code, code);
  }

  const otherGoal = buildTaskContext({ ...base(), dependencyResults: [dependency({ goalId: "goal-2" })] });
  assert.equal(otherGoal.ok, false);
  assert.equal(otherGoal.code, "DEPENDENCY_GOAL_MISMATCH");

  const noStep = buildTaskContext({ ...base(), stepId: undefined, dependencyResults: [dependency()] });
  assert.equal(noStep.ok, false);
  assert.equal(noStep.code, "CONTEXT_INVALID");

  const unmatchedInput = buildTaskContext({
    ...base(),
    dependencyResults: [dependency()],
    inputArtifacts: [{ ...dependency().artifactRefs[0], artifactId: "other-artifact" }],
  });
  assert.equal(unmatchedInput.ok, false);
  assert.equal(unmatchedInput.code, "ARTIFACT_SCOPE_MISMATCH");
});

test("budget validates TaskBudget bounds and rejects malformed fields", () => {
  const context = buildTaskContext({ ...base(), budget: { maxAttempts: 2, maxModelTurns: 4, maxReplans: 1 } });
  assert.equal(context.ok, true);
  assert.deepEqual(context.value.budget, { maxAttempts: 2, maxModelTurns: 4, maxReplans: 1 });
  const validated = validateTaskContext(context.value, expectation);
  assert.equal(validated.ok, true);
  assert.deepEqual(validated.value.budget, { maxAttempts: 2, maxModelTurns: 4, maxReplans: 1 });

  const invalidTurns = validateTaskContext({ ...context.value, budget: { maxModelTurns: 0 } }, expectation);
  assert.equal(invalidTurns.ok, false);
  assert.equal(invalidTurns.code, "CONTEXT_INVALID");

  const emptyBudget = buildTaskContext({ ...base(), budget: {} });
  assert.equal(emptyBudget.ok, false);
  assert.equal(emptyBudget.code, "CONTEXT_INVALID");

  const unknownField = validateTaskContext({ ...context.value, budget: { extra: 1 } }, expectation);
  assert.equal(unknownField.ok, false);
  assert.equal(unknownField.code, "CONTEXT_INVALID");
});

test("result receipt validates a complete personal receipt", () => {
  const receipt = {
    schemaVersion: 1,
    receiptId: "receipt-1",
    contextVersion: 1,
    goalId: "goal-1",
    stepId: "step-1",
    turnId: "turn-1",
    threadId: "thread-1",
    attempt: 2,
    botId: "bot-1",
    leaseEpoch: 7,
    status: "completed",
    summary: "步骤完成",
    artifactRefs: [{
      artifactId: "artifact-1",
      version: 1,
      sha256: "a".repeat(64),
      storage: "workspace",
      uri: "artifacts/artifact-1",
      accessScope: { kind: "personal" },
    }],
    evidenceRefs: ["trace:turn-1"],
    unverified: [],
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    completedAt: Date.now(),
  };
  const result = validateResultReceipt(receipt, { ...expectation, status: "completed", scope: { kind: "personal" } });
  assert.equal(result.ok, true);
  assert.equal(result.value.artifactRefs.length, 1);
});

test("result receipt rejects wrong binding, status, artifact hash/scope and future time", () => {
  const receipt = {
    schemaVersion: 1,
    receiptId: "receipt-1",
    contextVersion: 1,
    goalId: "goal-1",
    stepId: "step-1",
    turnId: "turn-1",
    threadId: "thread-1",
    attempt: 2,
    botId: "bot-1",
    leaseEpoch: 7,
    status: "completed",
    summary: "步骤完成",
    artifactRefs: [],
    evidenceRefs: [],
    unverified: [],
    completedAt: Date.now(),
  };
  const cases = [
    [{ ...receipt, botId: "bot-2" }, { ...expectation }, "CONTEXT_OWNER_MISMATCH"],
    [{ ...receipt, attempt: 1 }, { ...expectation }, "CONTEXT_ATTEMPT_MISMATCH"],
    [{ ...receipt, leaseEpoch: 1 }, { ...expectation }, "CONTEXT_LEASE_EXPIRED"],
    [{ ...receipt, contextVersion: 9 }, { ...expectation }, "CONTEXT_VERSION_UNSUPPORTED"],
    [{ ...receipt, status: "failed" }, { ...expectation, status: "completed" }, "RECEIPT_STATUS_MISMATCH"],
    [{ ...receipt, artifactRefs: [{ artifactId: "a", version: 1, sha256: "bad", storage: "workspace", uri: "x", accessScope: { kind: "personal" } }] }, { ...expectation }, "ARTIFACT_INVALID"],
    [{ ...receipt, artifactRefs: [{ artifactId: "a", version: 1, sha256: "b".repeat(64), storage: "workspace", uri: "x", accessScope: { kind: "room", id: "r" } }] }, { ...expectation }, "ARTIFACT_SCOPE_MISMATCH"],
    [{ ...receipt, artifactRefs: [{ artifactId: "a", version: 1, sha256: "b".repeat(64), storage: "workspace", uri: "x", accessScope: { kind: "project", id: "p" } }] }, { ...expectation }, "ARTIFACT_SCOPE_INVALID"],
    [{ ...receipt, completedAt: Date.now() + 10 * 60_000 }, { ...expectation }, "RECEIPT_FROM_FUTURE"],
  ];
  for (const [raw, expected, code] of cases) {
    const result = validateResultReceipt(raw, { ...expected, scope: { kind: "personal" } });
    assert.equal(result.ok, false, code);
    assert.equal(result.code, code);
  }
  assert.equal(validateResultReceipt(undefined, { ...expectation, scope: { kind: "personal" } }).code, "RECEIPT_MISSING");
});
