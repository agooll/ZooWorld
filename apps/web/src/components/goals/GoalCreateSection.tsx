import { Sparkles, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { api, readableError } from "../../shared/api";
import type { BotInfo, DaemonInfo, EngineInfo, GoalChecks, GoalDraftResponse, GoalInfo, RoomInfo } from "../../shared/types";
import {
  buildTeamSteps,
  createEmptyProbe,
  createEmptyStep,
  splitListInput,
  validateAndBuildSteps,
  validateGoalProbes,
  type ProbeDraft,
  type StepDraftItem,
} from "../goalStepEditor";
import { ProbeListEditor, StepListEditor } from "./GoalEditors";

export interface GoalCreateSectionProps {
  threadId: string | null;
  activeModel?: string;
  activeRoom?: RoomInfo;
  engine: EngineInfo;
  bots: BotInfo[];
  daemons?: DaemonInfo[];
  latestPlanText?: string;
  laneThreadBlocked: boolean;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  setError: (error: string) => void;
  onChange: (goal: GoalInfo) => void;
  loadMetrics: () => void;
}

export function GoalCreateSection(props: GoalCreateSectionProps) {
  const {
    threadId,
    activeModel,
    activeRoom,
    engine,
    bots,
    daemons,
    latestPlanText,
    laneThreadBlocked,
    busy,
    setBusy,
    setError,
    onChange,
    loadMetrics,
  } = props;

  const [front,setFront]=useState("");
  const [back,setBack]=useState("");
  const [draftPrompt, setDraftPrompt] = useState("");
  const [drafting, setDrafting] = useState(false);
  const [draftPlan, setDraftPlan] = useState<GoalDraftResponse | null>(null);
  const [draftSource, setDraftSource] = useState<"llm" | "heuristic" | null>(null);
  const [draftNote, setDraftNote] = useState("");
  const [manualExpanded, setManualExpanded] = useState(false);

  const [createTitle, setCreateTitle] = useState("");
  const [createObjective, setCreateObjective] = useState("");
  const [createAcceptance, setCreateAcceptance] = useState("");
  const [createContains, setCreateContains] = useState("");
  const [createManual, setCreateManual] = useState(false);
  const [createBoostMode, setCreateBoostMode] = useState(false);
  const [createGoalProbes, setCreateGoalProbes] = useState<ProbeDraft[]>([]);
  const [createSteps, setCreateSteps] = useState<StepDraftItem[]>(() => [createEmptyStep({ title: "步骤 1" })]);
  const [createMaxAttempts, setCreateMaxAttempts] = useState(2);
  const [createMaxReplans, setCreateMaxReplans] = useState(1);
  const [createMaxPlanTurns, setCreateMaxPlanTurns] = useState(1);
  const [createMaxTotalAttempts, setCreateMaxTotalAttempts] = useState(6);

  const createStepValidation = useMemo(() => validateAndBuildSteps(createSteps), [createSteps]);
  const createGoalProbeValidation = useMemo(() => validateGoalProbes(createGoalProbes), [createGoalProbes]);

  const generateDraft = async (sourcePrompt: string, useAi = false) => {
    const clean = sourcePrompt.trim();
    if (!clean) {
      setError("请先输入一句话目标或贴入任务清单");
      return;
    }
    setDrafting(true);
    setError("");
    setDraftNote("");
    try {
      const res = await api.draftGoal(clean, useAi ? (threadId ?? undefined) : undefined);
      setDraftPlan(res.draft);
      setDraftSource(res.source ?? (useAi ? "heuristic" : "heuristic"));
      if (res.fallbackReason) setDraftNote(res.fallbackReason);
    } catch (reason) {
      setError(readableError(reason, "生成计划草案失败"));
    } finally {
      setDrafting(false);
    }
  };

  const launchDraftGoal = () => {
    if (!draftPlan || !threadId || laneThreadBlocked) return;
    if (!draftPlan.title.trim() || !draftPlan.objective.trim() || !draftPlan.acceptance.trim() || draftPlan.steps.length === 0) {
      setError("计划草案至少需要标题、验收条件和 1 个步骤");
      return;
    }
    setBusy(true);
    setError("");
    void api.createGoal({
      threadId,
      title: draftPlan.title.trim(),
      objective: draftPlan.objective.trim(),
      acceptance: draftPlan.acceptance.trim(),
      checks: {
        requireText: true,
        ...(draftPlan.probes.length > 0 ? { probes: draftPlan.probes } : {}),
      },
      steps: draftPlan.steps.map((step) => ({
        title: step.title.trim(),
        instruction: step.instruction.trim(),
        acceptance: step.acceptance.trim(),
        accessMode: step.accessMode === "read" ? "readonly" : "write",
        dependsOn: [...step.dependsOnSeqs],
        checks: { requireText: true },
      })),
      ...(createBoostMode ? { boostMode: true } : {}),
    }).then(({ goal }) => {
      onChange(goal);
      loadMetrics();
      setDraftPlan(null);
      setDraftSource(null);
      setDraftNote("");
      setDraftPrompt("");
    }).catch((reason) => setError(readableError(reason)))
      .finally(() => setBusy(false));
  };

  const loadDraftIntoManualForm = () => {
    if (!draftPlan) return;
    setCreateTitle(draftPlan.title);
    setCreateObjective(draftPlan.objective);
    setCreateAcceptance(draftPlan.acceptance);
    const created = draftPlan.steps.map((step, index) => createEmptyStep({
      title: step.title || `步骤 ${index + 1}`,
      instruction: step.instruction,
      acceptance: step.acceptance,
      accessMode: step.accessMode === "read" ? "readonly" : "write",
    }));
    setCreateSteps(created.map((item, index) => ({
      ...item,
      dependsOnClientIds: (draftPlan.steps[index]?.dependsOnSeqs ?? [])
        .map((seq) => created[seq - 1]?.clientId)
        .filter((id): id is string => Boolean(id)),
    })));
    setCreateGoalProbes(draftPlan.probes.map((probe) => ({
      ...createEmptyProbe(),
      kind: probe.kind,
      path: probe.path,
    })));
    setManualExpanded(true);
  };

  const resetCreateForm = () => {
    setCreateTitle("");
    setCreateObjective("");
    setCreateAcceptance("");
    setCreateContains("");
    setCreateManual(false);
    setCreateBoostMode(false);
    setCreateGoalProbes([]);
    setCreateSteps([createEmptyStep({ title: "步骤 1" })]);
    setCreateMaxAttempts(2);
    setCreateMaxReplans(1);
    setCreateMaxPlanTurns(1);
    setCreateMaxTotalAttempts(6);
  };

  return (
    <form onSubmit={(event) => {
      event.preventDefault();
      if (!threadId) { setError("请先选择一个会话"); return; }
      if (laneThreadBlocked) {
        setError("当前处于协作泳道（lane）会话，请返回主会话创建目标。");
        return;
      }
      if (!createGoalProbeValidation.ok) {
        setError(createGoalProbeValidation.error);
        return;
      }
      const stepCheck = validateAndBuildSteps(createSteps);
      if (!stepCheck.canSubmit) {
        setError(stepCheck.errors[0] ?? "步骤配置无效，请检查后重试。");
        return;
      }
      const contains = splitListInput(createContains).slice(0, 20);
      const goalChecks: GoalChecks = {
        requireText: true,
        ...(contains.length ? { contains } : {}),
        ...(createManual ? { manual: true } : {}),
        ...(createGoalProbeValidation.probes.length ? { probes: createGoalProbeValidation.probes } : {}),
      };
      setBusy(true);
      setError("");
      void api.createGoal({
        threadId,
        title: createTitle.trim(),
        objective: createObjective.trim(),
        acceptance: createAcceptance.trim(),
        checks: goalChecks,
        steps: stepCheck.payload,
        maxAttempts: createMaxAttempts,
        maxReplans: createMaxReplans,
        maxPlanTurns: createMaxPlanTurns,
        maxTotalAttempts: createMaxTotalAttempts,
        ...(createBoostMode ? { boostMode: true } : {}),
      }).then(({ goal }) => { onChange(goal); loadMetrics(); resetCreateForm(); })
        .catch((reason) => setError(readableError(reason)))
        .finally(() => setBusy(false));
    }}>
      <h3>新建目标（对话生成计划草案）</h3>
      {laneThreadBlocked && (
        <p role="alert" className="routine-error">
          当前处于协作泳道会话（lane），不能直接创建目标，请切换回主会话后创建。
        </p>
      )}
      <div className="goal-draft-composer">
        <textarea
          rows={2}
          value={draftPrompt}
          onChange={(event) => setDraftPrompt(event.target.value)}
          placeholder="用一句话描述要达成的目标，或贴入多行要点（例如：1. 检查 auth.ts 2. 修复过期校验 3. 运行单测）…"
        />
        {activeRoom && <details open={activeRoom.settings?.templateId==="parallel-six"}>
          <summary>六角色并行计划</summary>
          <p>Lion → Owl → Fox 与 Wolf 并行 → Panda → Eagle → Lion 集成交付。写入步骤在独立副本执行，交付文件会被检查。</p>
          <label>前端交付文件<input value={front} onChange={e=>setFront(e.target.value)} placeholder="apps/web/src/App.tsx"/></label>
          <label>后端交付文件<input value={back} onChange={e=>setBack(e.target.value)} placeholder="apps/api/src/index.ts"/></label>
          <button className="settings-inline-button" type="button" disabled={busy || !draftPrompt.trim()} onClick={()=>{
            try {
              const members=bots.filter(bot=>activeRoom.members.some(m=>m.botId===bot.id));
              const steps=buildTeamSteps(members,front,back);
              const result=validateAndBuildSteps(steps);
              if(!result.canSubmit)throw Error(result.errors[0]);
              resetCreateForm();setDraftPlan(null);setError("");
              setCreateTitle(draftPrompt.trim().slice(0,60));setCreateObjective(draftPrompt.trim());
              setCreateAcceptance("前后端完成集成，测试及独立审查逐项通过，并提供验证证据");
              setCreateSteps(steps);setCreateMaxTotalAttempts(10);setManualExpanded(true);
            }catch(err){setError(err instanceof Error?err.message:String(err));}
          }}>生成可编辑的七步计划</button>
        </details>}
        <div className="goal-draft-toolbar">
          <button
            type="button"
            className="settings-inline-button is-primary"
            disabled={drafting || !draftPrompt.trim()}
            onClick={() => void generateDraft(draftPrompt, false)}
          >
            {drafting ? "正在生成草案…" : "快速拆解草案"}
          </button>
          <button
            type="button"
            className="settings-inline-button"
            disabled={drafting || !draftPrompt.trim()}
            onClick={() => void generateDraft(draftPrompt, true)}
            title="优先调用本机已配置的模型智能拆解步骤（离线或无绑定时自动回退规则拆解）"
          >
            <Sparkles size={13} /> {drafting ? "AI 拆解中…" : "AI 智能拆解"}
          </button>
          {latestPlanText && (
            <button
              type="button"
              className="settings-inline-button"
              disabled={drafting}
              onClick={() => {
                setDraftPrompt(latestPlanText);
                void generateDraft(latestPlanText, false);
              }}
            >
              从最近规划消息生成
            </button>
          )}
          <button
            type="button"
            className="settings-inline-button"
            onClick={() => setManualExpanded((current) => !current)}
          >
            {manualExpanded ? "收起高级手工表单" : "高级手工编辑"}
          </button>
        </div>
        {draftNote && <p className="goal-next">{draftNote}</p>}
      </div>

      {draftPlan && (
        <div className="goal-draft-card" role="region" aria-label="计划草案卡片">
          <div className="goal-draft-card-head">
            <strong>
              计划草案预览
              {draftSource === "llm" && <span className="goal-draft-badge">AI 生成</span>}
            </strong>
            <span>{draftPlan.steps.length} 个步骤 · 可直接修改后启动</span>
          </div>
          <label>
            目标标题
            <input
              value={draftPlan.title}
              onChange={(event) => setDraftPlan({ ...draftPlan, title: event.target.value })}
            />
          </label>
          <label>
            目标验收标准
            <input
              value={draftPlan.acceptance}
              onChange={(event) => setDraftPlan({ ...draftPlan, acceptance: event.target.value })}
            />
          </label>
          <ol className="goal-draft-steps">
            {draftPlan.steps.map((step, index) => (
              <li key={index} className="goal-draft-step-item">
                <div className="goal-draft-step-row">
                  <span className="goal-draft-step-num">#{index + 1}</span>
                  <input
                    value={step.title}
                    onChange={(event) => {
                      const steps = draftPlan.steps.map((item, idx) => idx === index ? { ...item, title: event.target.value } : item);
                      setDraftPlan({ ...draftPlan, steps });
                    }}
                  />
                  <select
                    value={step.accessMode}
                    onChange={(event) => {
                      const accessMode: "read" | "write" = event.target.value === "read" ? "read" : "write";
                      const steps = draftPlan.steps.map((item, idx) => idx === index ? { ...item, accessMode } : item);
                      setDraftPlan({ ...draftPlan, steps });
                    }}
                  >
                    <option value="read">只读</option>
                    <option value="write">读写</option>
                  </select>
                  {draftPlan.steps.length > 1 && (
                    <button
                      type="button"
                      className="icon-button"
                      aria-label="删除步骤"
                      onClick={() => {
                        const steps = draftPlan.steps
                          .filter((_, idx) => idx !== index)
                          .map((item, idx) => ({ ...item, dependsOnSeqs: idx > 0 ? [idx] : [] }));
                        setDraftPlan({ ...draftPlan, steps });
                      }}
                    >
                      <Trash2 size={13} />
                    </button>
                  )}
                </div>
                <textarea
                  rows={2}
                  value={step.instruction}
                  onChange={(event) => {
                    const steps = draftPlan.steps.map((item, idx) => idx === index ? { ...item, instruction: event.target.value } : item);
                    setDraftPlan({ ...draftPlan, steps });
                  }}
                />
              </li>
            ))}
          </ol>
          {draftPlan.probes.length > 0 && (
            <div className="goal-draft-probes">
              <span>推荐文件探针：</span>
              {draftPlan.probes.map((probe) => (
                <code key={probe.id}>{probe.path}</code>
              ))}
            </div>
          )}
          <div className="goal-draft-actions">
            <button
              type="button"
              className="settings-inline-button is-primary"
              disabled={busy || !threadId || laneThreadBlocked}
              onClick={launchDraftGoal}
            >
              {busy ? "正在启动…" : "确认并一键启动"}
            </button>
            <button type="button" className="settings-inline-button" onClick={loadDraftIntoManualForm}>
              转入高级表单精调
            </button>
            <button type="button" className="settings-inline-button" onClick={() => { setDraftPlan(null); setDraftSource(null); }}>
              丢弃草案
            </button>
          </div>
        </div>
      )}

      {manualExpanded && (
        <>
          <label>
            目标标题
            <input
              value={createTitle}
              onChange={(event) => setCreateTitle(event.target.value)}
              required
              maxLength={100}
              placeholder="例如：完成本周发布准备"
            />
          </label>
          <label>
            目标说明
            <textarea
              value={createObjective}
              onChange={(event) => setCreateObjective(event.target.value)}
              required
              maxLength={4000}
              placeholder="要达成什么，为什么要做"
            />
          </label>
          <label>
            目标级验收条件
            <textarea
              value={createAcceptance}
              onChange={(event) => setCreateAcceptance(event.target.value)}
              required
              maxLength={2000}
              placeholder="怎样算完成；控制器会用它检查最终结果"
            />
          </label>

          <fieldset className="goal-probe-form">
            <legend>目标级验收检查（独立于步骤级检查，全部步骤完成后核查）</legend>
            <label>
              目标结果必需关键词（可选，逗号分隔）
              <input
                value={createContains}
                onChange={(event) => setCreateContains(event.target.value)}
                maxLength={500}
                placeholder="最终汇总回复必须包含这些文字，留空则只要求非空"
              />
            </label>
            <label className="goal-checkbox-inline">
              <input
                type="checkbox"
                checked={createBoostMode}
                onChange={(event) => {
                  const enabled = event.target.checked;
                  setCreateBoostMode(enabled);
                  if (enabled) {
                    setCreateMaxReplans((cur) => Math.max(cur, 10));
                    setCreateMaxPlanTurns((cur) => Math.max(cur, 10));
                    setCreateMaxTotalAttempts((cur) => Math.max(cur, 100));
                  }
                }}
              />
              <span>⚡ Boost 自主推进（自动放宽尝试预算，并在无副作用风险时自动推进/应用重规划）</span>
            </label>
            <label className="goal-checkbox-inline">
              <input
                type="checkbox"
                checked={createManual}
                onChange={(event) => setCreateManual(event.target.checked)}
              />
              <span>最终目标需要人工验收确认</span>
            </label>
            <ProbeListEditor
              title="目标级独立文件探针（不会自动复制到第 1 步）"
              helper="全部步骤结束后，由本地 daemon 按工作区根目录独立校验；步骤级文件验收请在下方对应步骤内配置。"
              probes={createGoalProbes}
              onChange={setCreateGoalProbes}
            />
            {!createGoalProbeValidation.ok && (
              <p role="alert" className="routine-error">{createGoalProbeValidation.error}</p>
            )}
          </fieldset>

          <StepListEditor
            steps={createSteps}
            onChange={setCreateSteps}
            bots={bots}
            engineModels={engine.models}
            activeRoom={activeRoom}
            daemons={daemons}
            validation={createStepValidation}
          />
          {!createStepValidation.canSubmit && createStepValidation.errors.length > 0 && (
            <p role="alert" className="routine-error">{createStepValidation.errors[0]}</p>
          )}

          <div className="routine-fields">
            <label>每步最大尝试
              <select value={String(createMaxAttempts)} onChange={(event) => setCreateMaxAttempts(Number(event.target.value))}>
                <option value="1">1 次</option>
                <option value="2">2 次</option>
                <option value="3">3 次</option>
                <option value="5">5 次</option>
              </select>
            </label>
            <label>最多重规划
              <select value={String(createMaxReplans)} onChange={(event) => setCreateMaxReplans(Number(event.target.value))}>
                <option value="0">0 次</option>
                <option value="1">1 次</option>
                <option value="2">2 次</option>
                <option value="3">3 次</option>
                <option value="10">10 次 (Boost)</option>
              </select>
            </label>
            <label>最多规划轮
              <select value={String(createMaxPlanTurns)} onChange={(event) => setCreateMaxPlanTurns(Number(event.target.value))}>
                <option value="0">0 轮</option>
                <option value="1">1 轮</option>
                <option value="2">2 轮</option>
                <option value="10">10 轮 (Boost)</option>
              </select>
            </label>
            <label>总尝试上限
              <select value={String(createMaxTotalAttempts)} onChange={(event) => setCreateMaxTotalAttempts(Number(event.target.value))}>
                <option value="2">2 次</option>
                <option value="4">4 次</option>
                <option value="6">6 次</option>
                <option value="10">10 次</option>
                <option value="20">20 次</option>
                <option value="100">100 次 (Boost)</option>
              </select>
            </label>
          </div>
          <button
            type="submit"
            disabled={busy || !threadId || laneThreadBlocked || !createStepValidation.canSubmit || !createGoalProbeValidation.ok}
          >
            {busy ? "正在保存…" : laneThreadBlocked ? "仅主会话可创建目标" : engine.available ? "创建并开始推进" : "创建并排队等待上线"}
          </button>
        </>
      )}
    </form>
  );
}
