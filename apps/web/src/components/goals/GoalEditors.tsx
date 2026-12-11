import { AlertTriangle, ArrowDown, ArrowUp, ChevronDown, ChevronRight, Plus, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import type { BotInfo, DaemonInfo, GoalProbeKind, ModelOption, RoomInfo } from "../../shared/types";
import { displayModelLabel } from "../uiLayout";
import {
  createEmptyProbe,
  createEmptyStep,
  eligibleOwnerBots,
  importMultilineSteps,
  knownDaemonCapabilities,
  MAX_CAPABILITY_LENGTH,
  MAX_REQUIRED_CAPABILITIES,
  MAX_STEPS,
  moveStep,
  normalizeCapabilitiesList,
  removeStep,
  resolveBrokenDependency,
  stepConstraintSummary,
  toggleStepDependency,
  type ProbeDraft,
  type StepDraftItem,
  type StepValidationResult,
} from "../goalStepEditor";

const riskReasonLabels: Record<string, string> = {
  result_unknown: "结果未知",
  failure_after_accept: "受理后失败（可能已执行部分操作）",
  failure_unknown: "失败分类未知",
  writeback_error: "主工作区回写异常",
  cancelled_uncertain: "取消结果不确定",
  tool_invoked: "本轮已调用工具",
  approval_unknown: "工具审批结果未知",
  probe_failed_after_tool: "调用工具后独立验收失败",
  probe_unverifiable: "独立验收无法确认",
  review_rejected_after_tool: "调用工具后被人工驳回",
  daemon_lost_uncertain_state: "执行机失联，状态未知",
  turn_attempt_missing: "轮次 attempt 归属缺失",
  receipt_invalid: "结果回执无效",
  sibling_halted: "关联步骤异常终止",
  failure_uncertain: "失败副作用未排除",
  late_failure_after_accept: "迟到回执：受理后失败",
  late_failure_unknown: "迟到回执：失败未知",
  late_failure_uncertain: "迟到回执：失败不确定",
  late_cancelled_uncertain: "迟到回执：取消不确定",
  late_completion_unaccepted: "迟到回执：未采纳完成",
};

export function formatRiskReasons(reasons: string[]): string {
  return reasons.map((item) => riskReasonLabels[item] ?? item).join("、") || "潜在未知副作用";
}

export function when(value?: number): string {
  return value ? new Date(value).toLocaleString("zh-CN") : "—";
}

export function ProbeListEditor({
  probes,
  onChange,
  title,
  helper,
}: {
  probes: ProbeDraft[];
  onChange: (next: ProbeDraft[]) => void;
  title: string;
  helper?: string;
}) {
  const updateProbe = (clientId: string, patch: Partial<ProbeDraft>) => {
    onChange(probes.map((item) => (item.clientId === clientId ? { ...item, ...patch } : item)));
  };
  const removeProbe = (clientId: string) => {
    onChange(probes.filter((item) => item.clientId !== clientId));
  };

  return (
    <div className="goal-probe-editor">
      <div className="goal-probe-editor-head">
        <span>{title}（{probes.length}/20）</span>
        <button
          type="button"
          className="link-button"
          disabled={probes.length >= 20}
          onClick={() => onChange([...probes, createEmptyProbe("file_exists")])}
        >
          <Plus size={12} /> 添加探针
        </button>
      </div>
      {helper && <p className="goal-next">{helper}</p>}
      {probes.map((probe, index) => (
        <div className="goal-probe-row" key={probe.clientId}>
          <div className="goal-probe-row-head">
            <span>探针 #{index + 1}</span>
            <select
              value={probe.kind}
              onChange={(event) => updateProbe(probe.clientId, { kind: event.target.value as GoalProbeKind })}
              aria-label={`探针 ${index + 1} 类型`}
            >
              <option value="file_exists">file_exists（文件存在）</option>
              <option value="file_contains">file_contains（文本包含）</option>
              <option value="json_path_equals">json_path_equals（JSON 字段相等）</option>
            </select>
            <input
              value={probe.id ?? ""}
              maxLength={100}
              placeholder={`ID（默认 probe-${index + 1}）`}
              onChange={(event) => updateProbe(probe.clientId, { id: event.target.value })}
            />
            <button type="button" className="icon-button" onClick={() => removeProbe(probe.clientId)} title="删除探针" aria-label="删除探针">
              <Trash2 size={13} />
            </button>
          </div>
          <label>
            相对路径
            <input
              value={probe.path}
              maxLength={1000}
              placeholder="例如 output/report.md"
              onChange={(event) => updateProbe(probe.clientId, { path: event.target.value })}
            />
          </label>
          {probe.kind === "file_contains" && (
            <label>
              必需文本（逗号或换行分隔）
              <input
                value={probe.containsText}
                maxLength={2000}
                placeholder="例如 发布完成, 版本号"
                onChange={(event) => updateProbe(probe.clientId, { containsText: event.target.value })}
              />
            </label>
          )}
          {probe.kind === "json_path_equals" && (
            <div className="goal-probe-json-fields">
              <label>
                JSON 字段路径
                <input
                  value={probe.jsonPath}
                  maxLength={300}
                  placeholder="例如 build.status 或 items[0].ok"
                  onChange={(event) => updateProbe(probe.clientId, { jsonPath: event.target.value })}
                />
              </label>
              <label>
                期望值（JSON 原语，空字符串请填 &quot;&quot;）
                <input
                  value={probe.expectedRaw}
                  maxLength={500}
                  placeholder='例如 "ok"、200、true、null、""（不支持对象/数组）'
                  onChange={(event) => updateProbe(probe.clientId, { expectedRaw: event.target.value })}
                />
              </label>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

export function StepListEditor({
  steps,
  onChange,
  bots,
  engineModels,
  activeRoom,
  daemons,
  validation,
}: {
  steps: StepDraftItem[];
  onChange: (next: StepDraftItem[]) => void;
  bots: BotInfo[];
  engineModels?: readonly ModelOption[];
  activeRoom?: RoomInfo;
  daemons?: DaemonInfo[];
  validation: StepValidationResult;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [customCapByStep, setCustomCapByStep] = useState<Record<string, string>>({});
  const [capabilityErrors, setCapabilityErrors] = useState<Record<string, string>>({});
  const [replacementChoice, setReplacementChoice] = useState<Record<string, string>>({});

  const ownerOptions = useMemo(() => eligibleOwnerBots(bots, activeRoom), [bots, activeRoom]);
  const daemonCaps = useMemo(() => knownDaemonCapabilities(daemons), [daemons]);
  const botNameMap = useMemo(() => new Map(bots.map((bot) => [bot.id, bot.name])), [bots]);
  const seqByClientId = useMemo(
    () => new Map(steps.map((step, index) => [step.clientId, index + 1])),
    [steps],
  );

  const updateStep = (clientId: string, patch: Partial<StepDraftItem>) => {
    onChange(steps.map((item) => (item.clientId === clientId ? { ...item, ...patch } : item)));
  };

  const toggleCap = (step: StepDraftItem, cap: string) => {
    const normalized = cap.trim().toLowerCase();
    if (!normalized) return;
    const exists = step.requiredCapabilities.includes(normalized);
    if (exists) {
      updateStep(step.clientId, {
        requiredCapabilities: step.requiredCapabilities.filter((item) => item !== normalized),
      });
      return;
    }
    if (step.requiredCapabilities.length >= MAX_REQUIRED_CAPABILITIES) return;
    try {
      updateStep(step.clientId, {
        requiredCapabilities: normalizeCapabilitiesList([...step.requiredCapabilities, normalized]),
      });
    } catch {
      // 保留用户输入在框中由校验提示
    }
  };

  const addCustomCap = (step: StepDraftItem) => {
    const raw = (customCapByStep[step.clientId] ?? "").trim().toLowerCase();
    const setError = (error: string) => setCapabilityErrors((current) => ({ ...current, [step.clientId]: error }));
    if (!raw) return;
    if (raw.length > MAX_CAPABILITY_LENGTH) {
      setError(`单个能力标签最多 ${MAX_CAPABILITY_LENGTH} 个字符。`);
      return;
    }
    if (step.requiredCapabilities.includes(raw)) { setError("这个能力标签已经存在。"); return; }
    if (step.requiredCapabilities.length >= MAX_REQUIRED_CAPABILITIES) {
      setError("能力标签已达到数量上限。");
      return;
    }
    try {
      const nextCaps = normalizeCapabilitiesList([...step.requiredCapabilities, raw]);
      updateStep(step.clientId, { requiredCapabilities: nextCaps });
      setCustomCapByStep((prev) => ({ ...prev, [step.clientId]: "" }));
      setError("");
    } catch (error) {
      setError(error instanceof Error ? error.message : "标签格式无效。");
    }
  };

  return (
    <div className="goal-step-editor">
      <div className="goal-step-editor-toolbar">
        <strong>执行步骤列表（{steps.length}/{MAX_STEPS}）</strong>
        <div className="goal-step-editor-toolbar-actions">
          <button type="button" className="link-button" onClick={() => setImportOpen((open) => !open)}>
            {importOpen ? "收起多行导入" : "多行导入"}
          </button>
          <button
            type="button"
            className="link-button"
            disabled={steps.length >= MAX_STEPS}
            onClick={() => onChange([...steps, createEmptyStep({ title: `步骤 ${steps.length + 1}` })])}
          >
            <Plus size={13} /> 添加步骤
          </button>
        </div>
      </div>

      {importOpen && (
        <div className="goal-multiline-import">
          <label>
            每行一条步骤指令（导入后可在下方逐条编辑负责人、工作目录、读写权限与独立探针）
            <textarea
              rows={3}
              value={importText}
              onChange={(event) => setImportText(event.target.value)}
              placeholder={"例如：\n检查当前版本号\n整理发布说明并写入 output/release.md"}
            />
          </label>
          <div className="goal-actions">
            <button
              type="button"
              disabled={!importText.trim()}
              onClick={() => {
                onChange(importMultilineSteps(importText, steps, "append"));
                setImportText("");
                setImportOpen(false);
              }}
            >追加到末尾</button>
            <button
              type="button"
              disabled={!importText.trim()}
              onClick={() => {
                onChange(importMultilineSteps(importText, steps, "replace"));
                setImportText("");
                setImportOpen(false);
              }}
            >替换当前步骤</button>
          </div>
        </div>
      )}

      {steps.map((step, index) => {
        const seq = index + 1;
        const isOpen = Boolean(expanded[step.clientId]);
        const errors = validation.stepErrors[step.clientId] ?? [];
        const summary = stepConstraintSummary(step, botNameMap, seqByClientId);
        const otherSteps = steps.filter((candidate) => candidate.clientId !== step.clientId);

        return (
          <div className={`goal-step-editor-card ${errors.length > 0 ? "has-error" : ""}`} key={step.clientId}>
            <div className="goal-step-editor-head">
              <span className="goal-step-seq">{seq}</span>
              <input
                value={step.title}
                maxLength={100}
                placeholder={`步骤 ${seq} 标题（可选）`}
                onChange={(event) => updateStep(step.clientId, { title: event.target.value })}
              />
              <select
                value={step.accessMode}
                aria-label={`步骤 ${seq} 访问模式`}
                onChange={(event) => updateStep(step.clientId, { accessMode: event.target.value as "readonly" | "write" })}
              >
                <option value="readonly">只读（readonly）</option>
                <option value="write">受控写入（write）</option>
              </select>
              <button
                type="button"
                className="icon-button"
                disabled={index === 0}
                onClick={() => onChange(moveStep(steps, step.clientId, "up"))}
                title="上移步骤（保留依赖边）"
                aria-label="上移步骤"
              ><ArrowUp size={13} /></button>
              <button
                type="button"
                className="icon-button"
                disabled={index === steps.length - 1}
                onClick={() => onChange(moveStep(steps, step.clientId, "down"))}
                title="下移步骤（保留依赖边）"
                aria-label="下移步骤"
              ><ArrowDown size={13} /></button>
              <button
                type="button"
                className="icon-button"
                onClick={() => onChange(removeStep(steps, step.clientId))}
                title="删除步骤"
                aria-label="删除步骤"
              ><Trash2 size={13} /></button>
            </div>

            <label>
              执行要求
              <textarea
                rows={2}
                maxLength={4000}
                value={step.instruction}
                placeholder="具体要完成的工作内容（必填）"
                onChange={(event) => updateStep(step.clientId, { instruction: event.target.value })}
              />
            </label>

            <div className="goal-constraint-chips" aria-label="步骤已配置约束摘要">
              {summary.map((tag) => (
                <span className="goal-constraint-chip" key={tag}>{tag}</span>
              ))}
            </div>

            {step.removedCompletedDependencies.length > 0 && (
              <p className="goal-dep-notice">
                已自动移除已完成历史依赖：
                {step.removedCompletedDependencies.map((item) => `原步骤 ${item.seq}（${item.title}）`).join("、")}
              </p>
            )}

            {step.brokenDependencies.map((broken) => {
              const selectKey = `${step.clientId}:${broken.refId}`;
              return (
                <div className="goal-dep-warning" key={broken.refId} role="alert">
                  <span><AlertTriangle size={13} /> {broken.label}</span>
                  <div className="goal-dep-warning-actions">
                    {otherSteps.length > 0 && (
                      <>
                        <select
                          value={replacementChoice[selectKey] ?? ""}
                          onChange={(event) => setReplacementChoice((prev) => ({ ...prev, [selectKey]: event.target.value }))}
                          aria-label="选择替代前置步骤"
                        >
                          <option value="">选择替代前置步骤…</option>
                          {otherSteps.map((candidate) => (
                            <option key={candidate.clientId} value={candidate.clientId}>
                              #{seqByClientId.get(candidate.clientId)} {candidate.title.trim() || candidate.instruction.slice(0, 24)}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          disabled={!replacementChoice[selectKey]}
                          onClick={() => {
                            const rep = replacementChoice[selectKey];
                            if (rep) onChange(resolveBrokenDependency(steps, step.clientId, broken.refId, rep));
                          }}
                        >改选为该步骤</button>
                      </>
                    )}
                    <button
                      type="button"
                      onClick={() => onChange(resolveBrokenDependency(steps, step.clientId, broken.refId))}
                    >确认移除此依赖</button>
                  </div>
                </div>
              );
            })}

            {errors.length > 0 && (
              <ul className="goal-step-editor-errors" role="alert">
                {errors.map((err) => <li key={err}>{err}</li>)}
              </ul>
            )}

            {step.accessMode === "write" && (
              <ProbeListEditor
                title="写步骤独立文件探针（必填）"
                helper="受控写入步骤必须配置至少 1 条独立文件探针，用于隔离工作区回写验收。"
                probes={step.probes}
                onChange={(nextProbes) => updateStep(step.clientId, { probes: nextProbes })}
              />
            )}

            <button
              type="button"
              className="goal-advanced-toggle"
              onClick={() => setExpanded((prev) => ({ ...prev, [step.clientId]: !isOpen }))}
            >
              {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              {isOpen ? "收起高级字段与步骤级检查" : "展开高级字段与步骤级检查（负责人、目录、依赖、资源、能力、探针）"}
            </button>

            {isOpen && (
              <div className="goal-step-advanced">
                <label>
                  步骤验收说明
                  <input
                    value={step.acceptance}
                    maxLength={2000}
                    placeholder="默认：输出非空，并说明实际完成结果"
                    onChange={(event) => updateStep(step.clientId, { acceptance: event.target.value })}
                  />
                </label>

                <div className="goal-step-advanced-grid">
                  <label>
                    负责机器人
                    <select
                      value={step.ownerBotId}
                      onChange={(event) => updateStep(step.clientId, { ownerBotId: event.target.value })}
                    >
                      <option value="">默认（跟随目标/会话）</option>
                      {ownerOptions.map((bot) => (
                        <option key={bot.id} value={bot.id}>{bot.name}（{displayModelLabel(bot.model, engineModels)}）</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    工作目录（相对路径）
                    <input
                      value={step.workspace}
                      maxLength={400}
                      placeholder="例如 apps/web；留空使用根目录"
                      onChange={(event) => updateStep(step.clientId, { workspace: event.target.value })}
                    />
                  </label>
                  <label>
                    最大重试次数
                    <select
                      value={String(step.maxAttempts)}
                      onChange={(event) => updateStep(step.clientId, { maxAttempts: Number(event.target.value) })}
                    >
                      {[1, 2, 3, 4, 5].map((n) => <option key={n} value={String(n)}>{n} 次</option>)}
                    </select>
                  </label>
                  <label>
                    互斥资源键（逗号分隔）
                    <input
                      value={step.resourcesText}
                      maxLength={1000}
                      placeholder="例如 shared:db, build-lock"
                      onChange={(event) => updateStep(step.clientId, { resourcesText: event.target.value })}
                    />
                  </label>
                </div>

                <div className="goal-step-deps">
                  <span>前置依赖（不勾选表示可并行 / 无前置依赖）：</span>
                  <div className="goal-step-deps-list">
                    {otherSteps.length === 0 && <em>暂无其他步骤</em>}
                    {otherSteps.map((candidate) => (
                      <label className="goal-checkbox-inline" key={candidate.clientId}>
                        <input
                          type="checkbox"
                          checked={step.dependsOnClientIds.includes(candidate.clientId)}
                          onChange={() => onChange(toggleStepDependency(steps, step.clientId, candidate.clientId))}
                        />
                        <span>#{seqByClientId.get(candidate.clientId)} {candidate.title.trim() || candidate.instruction.slice(0, 20) || "未命名"}</span>
                      </label>
                    ))}
                  </div>
                </div>

                <div className="goal-step-caps">
                  <span>执行机能力标签（最多 {MAX_REQUIRED_CAPABILITIES} 项，允许离线或自定义标签）：</span>
                  {daemonCaps.length > 0 && (
                    <div className="goal-cap-suggestions">
                      {daemonCaps.map((cap) => {
                        const selected = step.requiredCapabilities.includes(cap);
                        return (
                          <button
                            type="button"
                            key={cap}
                            className={`goal-cap-chip ${selected ? "is-selected" : ""}`}
                            disabled={!selected && step.requiredCapabilities.length >= MAX_REQUIRED_CAPABILITIES}
                            onClick={() => toggleCap(step, cap)}
                          >{cap}</button>
                        );
                      })}
                    </div>
                  )}
                  <div className="goal-cap-custom">
                    <input
                      value={customCapByStep[step.clientId] ?? ""}
                      maxLength={MAX_CAPABILITY_LENGTH + 1}
                      placeholder="自定义能力标签，如 os:linux、gpu:cuda"
                      onChange={(event) => {
                        setCustomCapByStep((prev) => ({ ...prev, [step.clientId]: event.target.value }));
                        setCapabilityErrors((current) => ({ ...current, [step.clientId]: "" }));
                      }}
                    />
                    <button type="button" disabled={!customCapByStep[step.clientId]?.trim()} onClick={() => addCustomCap(step)}>添加标签</button>
                  </div>
                  {capabilityErrors[step.clientId] && <p className="routine-error" role="alert">{capabilityErrors[step.clientId]}</p>}
                  {step.requiredCapabilities.length > 0 && (
                    <div className="goal-cap-selected">
                      {step.requiredCapabilities.map((cap) => (
                        <button
                          type="button"
                          key={cap}
                          className="goal-cap-chip is-selected"
                          onClick={() => toggleCap(step, cap)}
                          title="点击移除"
                        >{cap} ×</button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="goal-step-checks-box">
                  <div className="goal-step-checks-flags">
                    <label className="goal-checkbox-inline">
                      <input
                        type="checkbox"
                        checked={step.requireText}
                        onChange={(event) => updateStep(step.clientId, { requireText: event.target.checked })}
                      />
                      <span>要求文本回复</span>
                    </label>
                    <label className="goal-checkbox-inline">
                      <input
                        type="checkbox"
                        checked={step.requireTool}
                        onChange={(event) => updateStep(step.clientId, { requireTool: event.target.checked })}
                      />
                      <span>要求调用工具</span>
                    </label>
                    <label className="goal-checkbox-inline">
                      <input
                        type="checkbox"
                        checked={step.manual}
                        onChange={(event) => updateStep(step.clientId, { manual: event.target.checked })}
                      />
                      <span>需人工验收</span>
                    </label>
                  </div>
                  <div className="goal-step-advanced-grid">
                    <label>
                      结果必需关键词（逗号分隔）
                      <input
                        value={step.containsText}
                        maxLength={500}
                        placeholder="例如 PASS, BUILD_OK"
                        onChange={(event) => updateStep(step.clientId, { containsText: event.target.value })}
                      />
                    </label>
                    <label>
                      结果正则（可选）
                      <input
                        value={step.regex}
                        maxLength={300}
                        placeholder="例如 DONE:[0-9]+"
                        onChange={(event) => updateStep(step.clientId, { regex: event.target.value })}
                      />
                    </label>
                  </div>
                  {step.accessMode !== "write" && (
                    <ProbeListEditor
                      title="步骤级独立文件探针（可选）"
                      helper="仅检查该步骤对应工作目录中的文件；不会自动复制到其他步骤。"
                      probes={step.probes}
                      onChange={(nextProbes) => updateStep(step.clientId, { probes: nextProbes })}
                    />
                  )}
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
