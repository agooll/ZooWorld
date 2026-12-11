import { useEffect, useMemo, useState } from "react";
import {
  Check,
  CircleAlert,
  LoaderCircle,
  MessageSquarePlus,
  RefreshCw,
  Route,
  ShieldAlert,
  ShieldCheck,
  X,
} from "lucide-react";
import { api, readableError, type GoalStepPayload } from "../shared/api";
import type {
  BotInfo,
  DaemonInfo,
  EngineInfo,
  GoalInfo,
  GoalMetrics,
  GoalStatus,
  GoalStepStatus,
  RoomInfo,
  ThreadInfo,
} from "../shared/types";
import { GoalCreateSection } from "./goals/GoalCreateSection";
import { formatRiskReasons, StepListEditor, when } from "./goals/GoalEditors";
import {
  createEmptyStep,
  prefillStepsFromGoal,
  runGoalAction,
  stepConstraintSummary,
  validateAndBuildSteps,
  type PendingRiskConfirm,
  type RiskConfirmActionContext,
  type StepDraftItem,
} from "./goalStepEditor";

const goalStatusLabels: Record<GoalStatus, string> = {
  planning: "规划中",
  running: "执行中",
  waiting_approval: "等待工具审批",
  waiting_verification: "等待独立验收",
  waiting_review: "等待人工确认",
  waiting_daemon: "等待本地上线",
  waiting_retry: "等待重试",
  result_unknown: "结果未知",
  blocked: "已阻塞",
  completed: "已完成",
  failed: "已失败",
  cancelled: "已取消",
};

const stepStatusLabels: Record<GoalStepStatus, string> = {
  pending: "待执行",
  running: "执行中",
  waiting_approval: "等待审批",
  verifying: "独立验收中",
  waiting_review: "等待确认",
  completed: "已完成",
  failed: "失败",
  result_unknown: "结果未知",
  blocked: "阻塞",
  artifact_verification_failed: "产物校验失败",
  skipped: "已跳过",
  cancelled: "已取消",
};

const verificationLabels = {
  probe: "独立探针验收",
  legacy_text: "文本兼容验收（无独立探针）",
  manual: "人工验收",
} as const;

const probeStatusLabels = {
  pending: "等待中",
  pass: "通过",
  fail: "失败",
  unverifiable: "无法确认",
} as const;

export function GoalPanel({
  goals,
  focusedGoalId,
  threadId,
  activeThread,
  activeRoom,
  activeModel,
  engine,
  bots,
  daemons,
  latestPlanText,
  onChange,
  onOpenLaneThread,
  onClose,
}: {
  goals: GoalInfo[];
  focusedGoalId?: string | null;
  threadId: string | null;
  activeThread?: ThreadInfo;
  activeRoom?: RoomInfo;
  activeModel?: string;
  engine: EngineInfo;
  bots: BotInfo[];
  daemons?: DaemonInfo[];
  latestPlanText?: string;
  onChange: (goal: GoalInfo) => void;
  onOpenLaneThread?: (threadId: string) => void;
  onClose: () => void;
}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [metrics, setMetrics] = useState<GoalMetrics | null>(null);
  const [replanFor, setReplanFor] = useState<string | null>(null);
  const [replanSteps, setReplanSteps] = useState<StepDraftItem[]>([]);
  const [instructionFor, setInstructionFor] = useState<string | null>(null);
  const [instructionText, setInstructionText] = useState("");
  const [riskConfirm, setRiskConfirm] = useState<PendingRiskConfirm | null>(null);
  const [cancelConfirmFor, setCancelConfirmFor] = useState<string | null>(null);

  const visible = goals.filter((goal) => goal.threadId === threadId);
  const focusedGoal = visible.some((goal) => goal.id === focusedGoalId) ? focusedGoalId : null;
  useEffect(() => {
    if (!focusedGoal) return;
    const card = document.getElementById("goal-card-" + focusedGoal);
    card?.focus({ preventScroll: true });
    card?.scrollIntoView({ block: "nearest" });
  }, [focusedGoal]);
  const botName = useMemo(() => new Map(bots.map((bot) => [bot.id, bot.name])), [bots]);
  const laneThreadBlocked = activeThread?.kind === "lane";

  const replanTargetGoal = replanFor ? visible.find((g) => g.id === replanFor) : undefined;
  const replanStepValidation = useMemo(
    () => validateAndBuildSteps(replanSteps, { currentGoalStepCount: replanTargetGoal?.steps.length }),
    [replanSteps, replanTargetGoal?.steps.length],
  );

  const addInstruction = (goal: GoalInfo, stepId: string) => {
    const text = instructionText.trim();
    if (!text) return;
    void run(goal.id, () => api.addStepInstruction(goal.id, stepId, text)).then((ok) => {
      if (ok) { setInstructionFor(null); setInstructionText(""); }
    });
  };

  const loadMetrics = () => {
    void api.metrics().then(({ metrics: value }) => setMetrics(value)).catch(() => {});
  };
  useEffect(() => { loadMetrics(); }, []);

  const run = (
    goalId: string,
    action: () => Promise<{ goal: GoalInfo }>,
    context?: RiskConfirmActionContext,
  ): Promise<boolean> =>
    runGoalAction({
      goalId,
      action,
      context,
      sideEffectsCode: "SIDE_EFFECTS_CONFIRMATION_REQUIRED",
      setBusy,
      setError,
      onChange,
      setRiskConfirm,
      setCancelConfirmFor,
      loadMetrics,
    });

  const retry = (goal: GoalInfo) => {
    const risks = goal.unresolvedRisks ?? [];
    if (risks.length > 0) {
      setRiskConfirm({
        goalId: goal.id,
        action: "retry",
        version: goal.version,
        risks,
        checked: false,
      });
      return;
    }
    void run(goal.id, () => api.retryGoal(goal.id, { expectedVersion: goal.version }), { action: "retry" });
  };

  const startReplan = (goal: GoalInfo) => {
    const prefilled = prefillStepsFromGoal(goal);
    setReplanFor(goal.id);
    setReplanSteps(prefilled.length > 0 ? prefilled : [createEmptyStep({ title: "新步骤 1" })]);
    setError("");
  };

  const submitReplan = (goal: GoalInfo) => {
    const validation = validateAndBuildSteps(replanSteps, { currentGoalStepCount: goal.steps.length });
    if (!validation.canSubmit) {
      setError(validation.errors[0] ?? "重规划步骤配置无效，请修正后重试。");
      return;
    }
    const steps = validation.payload;
    const risks = goal.unresolvedRisks ?? [];
    if (risks.length > 0) {
      setRiskConfirm({
        goalId: goal.id,
        action: "replan",
        version: goal.version,
        risks,
        checked: false,
        replanSteps: steps,
      });
      return;
    }
    void run(goal.id, () => api.replanGoal(goal.id, { steps, expectedVersion: goal.version }), { action: "replan", replanSteps: steps }).then((ok) => {
      if (ok) { setReplanFor(null); setReplanSteps([]); }
    });
  };

  const approvePlan = (goal: GoalInfo) => {
    const risks = goal.unresolvedRisks ?? [];
    if (risks.length > 0) {
      setRiskConfirm({
        goalId: goal.id,
        action: "plan_approve",
        version: goal.version,
        risks,
        checked: false,
      });
      return;
    }
    void run(goal.id, () => api.planDecision(goal.id, { decision: "approve", expectedVersion: goal.version }), { action: "plan_approve" });
  };

  const submitRiskConfirmation = (goal: GoalInfo) => {
    if (!riskConfirm || riskConfirm.goalId !== goal.id || !riskConfirm.checked) return;
    if (riskConfirm.action === "retry") {
      void run(
        goal.id,
        () => api.retryGoal(goal.id, { expectedVersion: riskConfirm.version, confirmSideEffects: true }),
        { action: "retry" },
      );
      return;
    }
    if (riskConfirm.action === "replan" && riskConfirm.replanSteps) {
      const steps = riskConfirm.replanSteps;
      void run(
        goal.id,
        () => api.replanGoal(goal.id, { steps, expectedVersion: riskConfirm.version, confirmSideEffects: true }),
        { action: "replan", replanSteps: steps },
      ).then((ok) => {
        if (ok) { setReplanFor(null); setReplanSteps([]); }
      });
      return;
    }
    if (riskConfirm.action === "plan_approve") {
      void run(
        goal.id,
        () => api.planDecision(goal.id, { decision: "approve", expectedVersion: riskConfirm.version, confirmSideEffects: true }),
        { action: "plan_approve" },
      );
    }
  };

  return (
    <div className="routine-overlay" onClick={onClose}>
      <section className="routine-panel goal-panel" role="dialog" aria-modal="true" aria-label="目标推进" onClick={(event) => event.stopPropagation()}>
        <header>
          <div>
            <h2>目标推进</h2>
            <p>持久化目标、步骤、检查点与生命周期预算。独立探针通过才算完成；目标级检查与步骤级检查相互独立。</p>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="关闭目标面板" title="关闭"><X size={20} /></button>
        </header>

        {metrics && (
          <div className="goal-metrics" aria-label="目标指标">
            <span><strong>{metrics.completed}</strong> / {metrics.totalGoals} 完成</span>
            <span>完成率 <strong>{Math.round(metrics.completionRate * 100)}%</strong></span>
            <span>人工介入 <strong>{metrics.humanInterventions}</strong></span>
            <span>重试 <strong>{metrics.retries}</strong></span>
            <span>重规划 <strong>{metrics.replans}</strong></span>
            <span>Token <strong>{metrics.totalTokens}</strong></span>
            <span>成本 <strong>${metrics.costUsd.toFixed(4)}</strong></span>
            <span>平均耗时 <strong>{(metrics.averageDurationMs / 1000).toFixed(1)}s</strong></span>
            <button type="button" className="icon-button" onClick={loadMetrics} aria-label="刷新指标" title="刷新指标"><RefreshCw size={14} /></button>
          </div>
        )}

        {error && <p role="alert" className="routine-error">{error}</p>}

        <div className="goal-list">
          {visible.length === 0 && <p>当前会话还没有目标。目标会把长任务从聊天文本中拆出来，由控制器逐步推进。</p>}
          {visible.map((goal) => {
            const completedSteps = goal.steps.filter((step) => step.status === "completed").length;
            const skippedSteps = goal.steps.filter((step) => step.status === "skipped").length;
            const current = goal.currentStepId ? goal.steps.find((item) => item.id === goal.currentStepId) : undefined;
            const active = ["planning", "running", "waiting_approval", "waiting_verification", "waiting_daemon", "waiting_retry"].includes(goal.status);
            const finished = ["completed", "failed", "cancelled"].includes(goal.status);
            const retryStatuses = ["failed", "blocked", "result_unknown", "cancelled", "artifact_verification_failed"];
            const retryStep = current ?? goal.steps.find((step) => retryStatuses.includes(step.status));
            const processingStep = goal.steps.some((step) => ["running", "waiting_approval", "verifying"].includes(step.status));
            const goalHasAttempts = goal.totalAttempts < goal.maxTotalAttempts;
            const canRetry = goalHasAttempts && retryStep && retryStatuses.includes(retryStep.status) && retryStep.attempt < retryStep.maxAttempts;
            const canReplan = goalHasAttempts && goal.replanCount < goal.maxReplans;
            const allStepsTerminal = goal.steps.every((step) => step.status === "completed" || step.status === "skipped");
            const risks = goal.unresolvedRisks ?? [];
            const activeRiskConfirm = riskConfirm?.goalId === goal.id ? riskConfirm : null;
            return (
              <article className={`goal-card goal-${goal.status}`} key={goal.id} id={`goal-card-${goal.id}`} tabIndex={-1}>
                <header>
                  <div>
                    <strong>{goal.title}</strong>
                    <p className="goal-objective">{goal.objective}</p>
                  </div>
                  <span className={`goal-status goal-status-${goal.status}`}>{goalStatusLabels[goal.status]}</span>
                </header>
                <p className="goal-acceptance">
                  验收：{goal.acceptance}
                  {goal.checks?.contains?.length ? ` · 关键词：${goal.checks.contains.join("、")}` : ""}
                  {goal.checks?.probes?.length ? ` · 目标探针：${goal.checks.probes.length} 条` : ""}
                  {goal.checks?.manual ? " · 目标人工验收" : ""}
                </p>
                <div className="goal-budget" aria-label="生命周期预算">
                  <span className={goal.totalAttempts >= goal.maxTotalAttempts ? "budget-exhausted" : ""}>执行 {goal.totalAttempts}/{goal.maxTotalAttempts}</span>
                  <span className={goal.replanCount >= goal.maxReplans ? "budget-exhausted" : ""}>重规划 {goal.replanCount}/{goal.maxReplans}</span>
                  <span className={goal.planTurnsUsed >= goal.maxPlanTurns ? "budget-exhausted" : ""}>规划轮 {goal.planTurnsUsed}/{goal.maxPlanTurns}</span>
                  <span>版本 v{goal.version}</span>
                </div>
                <div className="goal-progress">
                  <div className="goal-progress-bar"><span style={{ width: `${goal.steps.length ? (completedSteps / goal.steps.length) * 100 : 0}%` }} /></div>
                  <span>{completedSteps}/{goal.steps.length} 步{skippedSteps > 0 ? `（跳过 ${skippedSteps}）` : ""}</span>
                  {current && <span>当前：{current.title} · 第 {current.attempt}/{current.maxAttempts} 次</span>}
                </div>
                {goal.blockReason && <p className="goal-block"><CircleAlert size={14} /> {goal.blockReason}</p>}
                {risks.length > 0 && (
                  <p className="goal-risk-summary"><ShieldAlert size={14} /> 未确认副作用风险（{risks.length} 条）：操作前需逐项核查并确认风险</p>
                )}
                {typeof goal.checkpoint?.summary === "string" && goal.checkpoint.summary && <p className="goal-next">最近检查点：{goal.checkpoint.summary.slice(0, 300)}</p>}
                {goal.nextActionAt && <p className="goal-next">下次行动：{when(goal.nextActionAt)}</p>}

                {goal.goalVerification && (
                  <div className={`goal-verification verification-${goal.goalVerification.status}`}>
                    <span><ShieldCheck size={14} /> 目标级独立验收：{probeStatusLabels[goal.goalVerification.status]}</span>
                    {goal.goalVerification.results.map((result) => (
                      <span key={result.id} className={`probe-result probe-${result.status}`}>
                        {result.status === "pass" ? "✓" : "✗"} {result.kind} · {result.path}{result.message ? `：${result.message}` : ""}
                      </span>
                    ))}
                  </div>
                )}

                <div className="goal-steps">
                  {goal.steps.map((step) => {
                    const owner = step.ownerBotId ? botName.get(step.ownerBotId) ?? step.ownerBotId.slice(0, 8) : "未指定";
                    const displayWorkspace = step.workspaceBase !== undefined ? step.workspaceBase : step.workspace;
                    const changed = step.changeset ?? [];
                    const conflicts = step.verification?.status === "fail" ? step.verification.results.filter((item) => item.status !== "pass") : [];
                    const canReviewStep = step.status === "waiting_review" && !goal.candidatePlan
                      && !["blocked", "result_unknown", "planning", "completed", "failed", "cancelled"].includes(goal.status);
                    const probeBlockingReview = Boolean(step.checks.probes?.length && step.verification?.status !== "pass");
                    const writebackBlockingReview = step.accessMode === "write" && ["pending", "conflict", "error"].includes(step.writebackState ?? "");
                    return (
                    <div className={`goal-step step-${step.status}`} key={step.id}>
                      <span className="goal-step-seq">{step.seq}</span>
                      <span className="goal-step-title">{step.title}{step.dependsOn.length > 0 ? ` · 依赖 ${step.dependsOn.join(",")}` : ""}</span>
                      <span className={`goal-step-mode mode-${step.verificationMode ?? "legacy_text"}`}>{verificationLabels[step.verificationMode ?? "legacy_text"]}</span>
                      <span className="goal-step-status">{stepStatusLabels[step.status]}</span>
                      <span className="goal-step-attempt">{step.attempt}/{step.maxAttempts}</span>
                      <span className="goal-step-owner">负责：{owner}</span>
                      <span className={`goal-step-access access-${step.accessMode ?? "readonly"}`}>{step.accessMode === "write" ? "受控写入" : "只读"}</span>
                      {displayWorkspace && <span className="goal-step-workspace">目录：{displayWorkspace}</span>}
                      {step.slotId && <span className="goal-step-slot" title={step.slotId}>槽：{step.slotId.slice(0, 22)}</span>}
                      {step.resources?.length ? <span className="goal-step-resources">资源：{step.resources.join("、")}</span> : null}
                      {step.requiredCapabilities?.length ? <span className="goal-step-capabilities">能力：{step.requiredCapabilities.join("、")}</span> : null}
                      {step.acceptance && <span className="goal-step-acceptance">验收：{step.acceptance}</span>}
                      {step.checks.probes?.length ? (
                        <span className="goal-step-probes">
                          探针（{step.checks.probes.length}）：{step.checks.probes.map((p) => `${p.kind}:${p.path}`).join("；")}
                        </span>
                      ) : null}
                      {step.writebackState && <span className="goal-step-writeback">回写：{step.writebackState}</span>}
                      {step.reviewDecision && (
                        <span className="goal-step-reviewed">
                          人工：{step.reviewDecision === "accept" ? "已通过" : "已驳回"}（第 {step.reviewedAttempt ?? step.attempt} 次）
                        </span>
                      )}
                      {changed.length > 0 && (
                        <span className="goal-step-changeset">
                          变更集：{changed.filter((item) => item.action === "add").length} 新增 /
                          {changed.filter((item) => item.action === "modify").length} 修改 /
                          {changed.filter((item) => item.action === "delete").length} 删除
                        </span>
                      )}
                      {conflicts.length > 0 && (
                        <span className="goal-step-conflict">验收失败：{conflicts.map((item) => `${item.path} ${item.message ?? item.code ?? ""}`).join("；")}</span>
                      )}
                      {step.error && <span className="goal-step-error">{step.error}</span>}
                      {step.instructions?.length ? (
                        <span className="goal-step-instructions">追加说明 {step.instructions.length} 条：{step.instructions.map((item) => item.text).join("；").slice(0, 160)}</span>
                      ) : null}
                      <span className="goal-step-links">
                        {step.laneThreadId && onOpenLaneThread && (
                          <button type="button" className="link-button" onClick={() => onOpenLaneThread(step.laneThreadId!)}>查看工作线程</button>
                        )}
                        {!["completed", "skipped", "cancelled"].includes(step.status) && (
                          <button type="button" className="link-button" onClick={() => { setInstructionFor(step.id); setInstructionText(""); }}>
                            <MessageSquarePlus size={12} /> 追加说明
                          </button>
                        )}
                      </span>
                      {canReviewStep && (
                        <span className="goal-step-review-actions">
                          <button
                            type="button"
                            disabled={busy || risks.length > 0 || probeBlockingReview || writebackBlockingReview}
                            onClick={() => void run(goal.id, () => api.reviewGoal(goal.id, {
                              expectedVersion: goal.version,
                              stepId: step.id,
                              scope: "step",
                              decision: "accept",
                            }))}
                          ><Check size={12} /> 通过此步</button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void run(goal.id, () => api.reviewGoal(goal.id, {
                              expectedVersion: goal.version,
                              stepId: step.id,
                              scope: "step",
                              decision: "reject",
                              note: "人工验收未通过（可在重规划中补充原因）",
                            }))}
                          ><X size={12} /> 驳回此步</button>
                        </span>
                      )}
                      {step.verification && (
                        <span className={`goal-step-verification probe-${step.verification.status}`}>
                          独立验收：{probeStatusLabels[step.verification.status]}
                          {step.verification.results.filter((item) => item.status !== "pass").map((item) => ` · ${item.path} ${item.message ?? item.code ?? ""}`).join("")}
                        </span>
                      )}
                      {instructionFor === step.id && (
                        <span className="goal-step-instruction-form">
                          <input value={instructionText} onChange={(event) => setInstructionText(event.target.value)}
                            maxLength={2000} placeholder="只作用于这个步骤；运行中的轮次会在下次重试生效" />
                          <button type="button" disabled={busy || !instructionText.trim()} onClick={() => addInstruction(goal, step.id)}>保存</button>
                          <button type="button" onClick={() => setInstructionFor(null)}>取消</button>
                        </span>
                      )}
                    </div>
                    );
                  })}
                </div>

                {goal.candidatePlan && (
                  <div className="goal-candidate">
                    <h4>候选重规划方案（需要人工批准）</h4>
                    {goal.candidatePlan.reason && <p>{goal.candidatePlan.reason}</p>}
                    {goal.candidatePlan.notes?.map((note) => <p key={note} className="goal-next">{note}</p>)}
                    <ol>
                      {goal.candidatePlan.steps.map((step, index) => (
                        <li key={`${step.title}-${index}`}>
                          <strong>{step.title}</strong>：{step.instruction}
                          {" "}<em>[{step.accessMode === "write" ? "受控写入" : "只读"}]</em>
                          {step.ownerBotId ? <em>（负责：{botName.get(step.ownerBotId) ?? step.ownerBotId}）</em> : null}
                          {step.workspace ? <em>（目录：{step.workspace}）</em> : null}
                          {step.dependsOn.length > 0 ? <em>（依赖：{step.dependsOn.join(",")}）</em> : null}
                          {step.resources?.length ? <em>（资源：{step.resources.join("、")}）</em> : null}
                          {step.requiredCapabilities?.length ? <em>（能力：{step.requiredCapabilities.join("、")}）</em> : null}
                          {step.checks.probes?.length ? <em>（保留 {step.checks.probes.length} 项独立验收）</em> : null}
                        </li>
                      ))}
                    </ol>
                    <div className="goal-actions">
                      <button type="button" disabled={busy} onClick={() => approvePlan(goal)}><Check size={14} /> 批准并应用</button>
                      <button type="button" disabled={busy} onClick={() => void run(goal.id, () => api.planDecision(goal.id, { decision: "reject", note: "人工拒绝候选方案", expectedVersion: goal.version }))}><X size={14} /> 拒绝候选</button>
                    </div>
                  </div>
                )}

                {activeRiskConfirm && (
                  <div className="goal-risk-panel" role="region" aria-label="潜在副作用风险确认">
                    <h4><ShieldAlert size={14} /> 确认潜在副作用风险（版本 v{activeRiskConfirm.version}）</h4>
                    <p className="goal-next">
                      以下历史尝试可能已经产生外部操作；确认仅代表你知悉并允许再次执行，不会核销已发生的外部副作用。
                    </p>
                    <ul className="goal-risk-list">
                      {activeRiskConfirm.risks.map((risk) => {
                        const riskStep = goal.steps.find((item) => item.id === risk.stepId);
                        return (
                          <li key={`${risk.stepId}:${risk.attempt}`}>
                            <strong>{riskStep ? `步骤 ${riskStep.seq}（${riskStep.title}）` : risk.stepId}</strong> · 第 {risk.attempt} 次尝试（修订 r{risk.revision}）：{formatRiskReasons(risk.reasons)}
                          </li>
                        );
                      })}
                    </ul>
                    <label className="goal-risk-checkbox">
                      <input
                        type="checkbox"
                        checked={activeRiskConfirm.checked}
                        disabled={busy}
                        onChange={(event) => {
                          const checked = event.target.checked;
                          setRiskConfirm((prev) => prev ? { ...prev, checked } : null);
                        }}
                      />
                      <span>我已逐条核查上述全部风险步骤，知悉可能重复外部操作并确认继续</span>
                    </label>
                    <div className="goal-actions">
                      <button type="button" disabled={busy || !activeRiskConfirm.checked} onClick={() => submitRiskConfirmation(goal)}>
                        <Check size={14} /> 确认风险并继续
                      </button>
                      <button type="button" disabled={busy} onClick={() => setRiskConfirm(null)}>取消</button>
                    </div>
                  </div>
                )}

                <div className="goal-actions">
                  {goal.status === "waiting_review" && !goal.candidatePlan && allStepsTerminal && (
                    <>
                      <button type="button" disabled={busy || risks.length > 0} onClick={() => void run(goal.id, () => api.reviewGoal(goal.id, { expectedVersion: goal.version, scope: "goal", decision: "accept" }))}><Check size={14} /> 目标验收通过</button>
                      <button type="button" disabled={busy} onClick={() => {
                        void run(goal.id, () => api.reviewGoal(goal.id, { expectedVersion: goal.version, scope: "goal", decision: "reject", note: "人工验收未通过（可在重规划中补充原因）" }));
                      }}><X size={14} /> 驳回目标</button>
                    </>
                  )}
                  {["blocked", "result_unknown", "waiting_retry"].includes(goal.status) && !processingStep && !goal.candidatePlan && (
                    <>
                      {canRetry && (
                        <button type="button" disabled={busy} onClick={() => retry(goal)}><RefreshCw size={14} /> 重试</button>
                      )}
                      {canReplan && <button type="button" disabled={busy} onClick={() => startReplan(goal)}><Route size={14} /> 重规划</button>}
                    </>
                  )}
                  {!finished && (
                    cancelConfirmFor === goal.id ? (
                      <>
                        <button type="button" disabled={busy} onClick={() => void run(goal.id, () => api.cancelGoal(goal.id))}>确认取消目标</button>
                        <button type="button" disabled={busy} onClick={() => setCancelConfirmFor(null)}>保留目标</button>
                      </>
                    ) : (
                      <button type="button" disabled={busy} onClick={() => setCancelConfirmFor(goal.id)}>取消目标</button>
                    )
                  )}
                  {busy && <LoaderCircle className="spin" size={15} />}
                </div>
                {replanFor === goal.id && (
                  <div className="goal-replan">
                    <h4>编辑重规划步骤（共享结构化编辑器）</h4>
                    <p className="goal-next">
                      已排除 completed/skipped/cancelled 历史步骤；未完成步骤的独立验收探针会按（负责人 + 工作目录）作用域保留，不能靠删探针或更换目录绕过。
                    </p>
                    <StepListEditor
                      steps={replanSteps}
                      onChange={setReplanSteps}
                      bots={bots}
                      engineModels={engine.models}
                      activeRoom={activeRoom}
                      daemons={daemons}
                      validation={replanStepValidation}
                    />
                    {!replanStepValidation.canSubmit && replanStepValidation.errors.length > 0 && (
                      <p role="alert" className="routine-error">{replanStepValidation.errors[0]}</p>
                    )}
                    <div className="goal-actions">
                      <button
                        type="button"
                        disabled={busy || !replanStepValidation.canSubmit}
                        onClick={() => submitReplan(goal)}
                      >提交重规划</button>
                      <button type="button" onClick={() => { setReplanFor(null); setReplanSteps([]); }}>取消</button>
                    </div>
                  </div>
                )}
              </article>
            );
          })}
        </div>

        <GoalCreateSection
          threadId={threadId}
          activeModel={activeModel}
          activeRoom={activeRoom}
          engine={engine}
          bots={bots}
          daemons={daemons}
          latestPlanText={latestPlanText}
          laneThreadBlocked={laneThreadBlocked}
          busy={busy}
          setBusy={setBusy}
          setError={setError}
          onChange={onChange}
          loadMetrics={loadMetrics}
        />
      </section>
    </div>
  );
}
