import type {
  BotInfo,
  DaemonInfo,
  GoalAttemptRiskInfo,
  GoalChecks,
  GoalInfo,
  GoalProbeKind,
  GoalProbeSpec,
  RoomInfo,
} from "../shared/types.ts";
import type { GoalStepPayload } from "../shared/api.ts";
import { normalizeProbeSpecs } from "../../../../packages/protocol/src/index.ts";
import {
  normalizeResourceKeys,
  normalizeWorkspacePath,
  WORKSPACE_EXCLUDED_NAMES,
} from "../../../../packages/protocol/src/index.ts";

export const MAX_STEPS = 20;
export const MAX_PROBES = 20;
export const MAX_REQUIRED_CAPABILITIES = 16;
export const MAX_CAPABILITY_LENGTH = 64;

export interface ProbeDraft {
  clientId: string;
  id?: string;
  kind: GoalProbeKind;
  path: string;
  containsText: string;
  jsonPath: string;
  expectedRaw: string;
}

export interface BrokenDependency {
  kind: "deleted" | "skipped" | "cancelled" | "missing";
  refId: string;
  seq?: number;
  label: string;
}

export interface RemovedCompletedDependencyNotice {
  seq: number;
  title: string;
}

export interface StepDraftItem {
  clientId: string;
  title: string;
  instruction: string;
  acceptance: string;
  dependsOnClientIds: string[];
  brokenDependencies: BrokenDependency[];
  removedCompletedDependencies: RemovedCompletedDependencyNotice[];
  maxAttempts: number;
  ownerBotId: string;
  workspace: string;
  accessMode: "readonly" | "write";
  resourcesText: string;
  requiredCapabilities: string[];
  requireText: boolean;
  requireTool: boolean;
  manual: boolean;
  containsText: string;
  regex: string;
  probes: ProbeDraft[];
}

export interface StepValidationResult {
  ok: boolean;
  canSubmit: boolean;
  errors: string[];
  stepErrors: Record<string, string[]>;
  payload: GoalStepPayload[];
}

let clientCounter = 0;
function nextClientId(prefix: string): string {
  clientCounter += 1;
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `${prefix}-${globalThis.crypto.randomUUID().slice(0, 8)}-${clientCounter}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${clientCounter}`;
}

export function createEmptyProbe(kind: GoalProbeKind = "file_exists"): ProbeDraft {
  return {
    clientId: nextClientId("probe"),
    kind,
    path: "",
    containsText: "",
    jsonPath: "",
    expectedRaw: "",
  };
}

export function createEmptyStep(overrides: Partial<StepDraftItem> = {}): StepDraftItem {
  return {
    clientId: nextClientId("step"),
    title: "",
    instruction: "",
    acceptance: "",
    dependsOnClientIds: [],
    brokenDependencies: [],
    removedCompletedDependencies: [],
    maxAttempts: 2,
    ownerBotId: "",
    workspace: "",
    accessMode: "readonly",
    resourcesText: "",
    requiredCapabilities: [],
    requireText: true,
    requireTool: false,
    manual: false,
    containsText: "",
    regex: "",
    probes: [],
    ...overrides,
  };
}

export function formatProbeExpectedLiteral(value: string | number | boolean | null | undefined): string {
  if (value === undefined) return "";
  return JSON.stringify(value);
}

/**
 * 解析 json_path_equals.expected：
 * - 未输入（纯空白）显式拒绝，避免空输入被悄悄当成 ""；
 * - 显式输入 ""（合法 JSON 字符串）返回空字符串 ""；
 * - 支持 JSON 字符串/数字/布尔/null 与普通非引号纯文本；
 * - 显式拒绝对象、数组与未闭合 JSON 字面量。
 */
export function parseProbeExpectedLiteral(raw: string): string | number | boolean | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("JSON 探针缺少期望值（若期望空字符串请显式填写 \"\"）");
  }
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    throw new Error("JSON 探针期望值只能是字符串、数字、布尔或 null，不支持对象或数组");
  }
  if (trimmed.startsWith("\"")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error("JSON 字符串期望值格式无效，请检查引号或转义");
    }
    if (typeof parsed !== "string") {
      throw new Error("JSON 探针期望值无效");
    }
    return parsed;
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed === null || typeof parsed === "boolean" || (typeof parsed === "number" && Number.isFinite(parsed)) || typeof parsed === "string") {
      return parsed;
    }
    throw new Error("JSON 探针期望值只能是字符串、数字、布尔或 null");
  } catch (error) {
    if (error instanceof Error && error.message.includes("JSON 探针")) throw error;
    return trimmed;
  }
}

export function splitListInput(raw: string): string[] {
  return raw
    .split(/[\r\n,，]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function buildProbeSpecsFromDrafts(drafts: ProbeDraft[]): GoalProbeSpec[] {
  const rawSpecs: GoalProbeSpec[] = drafts.map((probe, index) => {
    const id = probe.id?.trim() || `probe-${index + 1}`;
    const path = probe.path.trim();
    if (!path) {
      throw new Error(`第 ${index + 1} 条探针缺少相对路径（请填写完整或删除该探针）`);
    }
    if (probe.kind === "file_exists") {
      return { id, kind: "file_exists", path };
    }
    if (probe.kind === "file_contains") {
      const contains = splitListInput(probe.containsText);
      if (contains.length === 0) {
        throw new Error(`第 ${index + 1} 条探针（file_contains）缺少必需文本`);
      }
      return { id, kind: "file_contains", path, contains };
    }
    const jsonPath = probe.jsonPath.trim();
    if (!jsonPath) {
      throw new Error(`第 ${index + 1} 条探针（json_path_equals）缺少 JSON 字段路径`);
    }
    const expected = parseProbeExpectedLiteral(probe.expectedRaw);
    return {
      id,
      kind: "json_path_equals",
      path,
      jsonPath,
      expected,
    };
  });
  return normalizeProbeSpecs(rawSpecs, MAX_PROBES);
}

export function validateGoalProbes(drafts: ProbeDraft[]): { ok: true; probes: GoalProbeSpec[] } | { ok: false; error: string } {
  try {
    return { ok: true, probes: buildProbeSpecsFromDrafts(drafts) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function probeSpecToDraft(spec: GoalProbeSpec): ProbeDraft {
  return {
    clientId: nextClientId("probe"),
    id: spec.id,
    kind: spec.kind,
    path: spec.path,
    containsText: spec.contains?.join(", ") ?? "",
    jsonPath: spec.jsonPath ?? "",
    expectedRaw: formatProbeExpectedLiteral(spec.expected),
  };
}

export function importMultilineSteps(
  text: string,
  existing: StepDraftItem[],
  mode: "replace" | "append" = "append",
): StepDraftItem[] {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return existing;
  const base = mode === "replace" ? [] : [...existing];
  let prevClientId = base.length > 0 ? base[base.length - 1]!.clientId : undefined;
  for (let index = 0; index < lines.length; index += 1) {
    const instruction = lines[index]!;
    const step = createEmptyStep({
      title: `步骤 ${base.length + 1}`,
      instruction,
      dependsOnClientIds: prevClientId ? [prevClientId] : [],
    });
    base.push(step);
    prevClientId = step.clientId;
  }
  return base;
}

/**
 * 从 Goal 预填重规划步骤：
 * - 过滤 completed/skipped/cancelled；
 * - workspace 优先取 workspaceBase（防止 write 隔离副本路径 .aster-workspaces/... 回填）；
 * - 指向 completed 的依赖移除并记录非阻塞提示；
 * - 指向 skipped/cancelled/缺失的依赖写入 brokenDependencies 阻断提交直到显式修正。
 */
export function prefillStepsFromGoal(goal: GoalInfo): StepDraftItem[] {
  const ordered = [...goal.steps].sort((a, b) => a.seq - b.seq);
  const bySeq = new Map(ordered.map((step) => [step.seq, step]));
  const remaining = ordered.filter((step) => !["completed", "skipped", "cancelled"].includes(step.status));
  const seqToClientId = new Map<number, string>();
  for (const step of remaining) {
    seqToClientId.set(step.seq, nextClientId("step"));
  }
  return remaining.map((step) => {
    const dependsOnClientIds: string[] = [];
    const brokenDependencies: BrokenDependency[] = [];
    const removedCompletedDependencies: RemovedCompletedDependencyNotice[] = [];
    for (const depSeq of step.dependsOn) {
      const mapped = seqToClientId.get(depSeq);
      if (mapped) {
        if (!dependsOnClientIds.includes(mapped)) dependsOnClientIds.push(mapped);
        continue;
      }
      const oldDep = bySeq.get(depSeq);
      if (oldDep?.status === "completed") {
        removedCompletedDependencies.push({ seq: depSeq, title: oldDep.title });
      } else if (oldDep?.status === "skipped") {
        brokenDependencies.push({
          kind: "skipped",
          refId: `seq:${depSeq}`,
          seq: depSeq,
          label: `原步骤 ${depSeq}「${oldDep.title}」已跳过，不能作为有效前置完成状态`,
        });
      } else if (oldDep?.status === "cancelled") {
        brokenDependencies.push({
          kind: "cancelled",
          refId: `seq:${depSeq}`,
          seq: depSeq,
          label: `原步骤 ${depSeq}「${oldDep.title}」已取消，不能作为有效前置完成状态`,
        });
      } else {
        brokenDependencies.push({
          kind: "missing",
          refId: `seq:${depSeq}`,
          seq: depSeq,
          label: oldDep
            ? `原步骤 ${depSeq}「${oldDep.title}」未出现在新规划中`
            : `原依赖步骤 ${depSeq} 不存在`,
        });
      }
    }
    const rawWorkspace = step.workspaceBase !== undefined ? step.workspaceBase : (step.workspace ?? "");
    return createEmptyStep({
      clientId: seqToClientId.get(step.seq)!,
      title: step.title,
      instruction: step.instruction,
      acceptance: step.acceptance,
      dependsOnClientIds,
      brokenDependencies,
      removedCompletedDependencies,
      maxAttempts: step.maxAttempts,
      ownerBotId: step.ownerBotId ?? "",
      workspace: rawWorkspace,
      accessMode: step.accessMode === "write" ? "write" : "readonly",
      resourcesText: (step.resources ?? []).join(", "),
      requiredCapabilities: [...(step.requiredCapabilities ?? [])],
      requireText: step.checks.requireText !== false,
      requireTool: step.checks.requireTool === true,
      manual: step.checks.manual === true,
      containsText: (step.checks.contains ?? []).join(", "),
      regex: step.checks.regex ?? "",
      probes: (step.checks.probes ?? []).map(probeSpecToDraft),
    });
  });
}

export function moveStep(steps: StepDraftItem[], clientId: string, direction: "up" | "down"): StepDraftItem[] {
  const index = steps.findIndex((step) => step.clientId === clientId);
  if (index < 0) return steps;
  const targetIndex = direction === "up" ? index - 1 : index + 1;
  if (targetIndex < 0 || targetIndex >= steps.length) return steps;
  const next = [...steps];
  const [moved] = next.splice(index, 1);
  next.splice(targetIndex, 0, moved!);
  return next;
}

export function removeStep(steps: StepDraftItem[], clientId: string): StepDraftItem[] {
  const target = steps.find((step) => step.clientId === clientId);
  if (!target) return steps;
  const targetIndex = steps.findIndex((step) => step.clientId === clientId);
  const label = `前置步骤「${target.title.trim() || `原第 ${targetIndex + 1} 步`}」已被删除`;
  return steps
    .filter((step) => step.clientId !== clientId)
    .map((step) => {
      if (!step.dependsOnClientIds.includes(clientId)) return step;
      const alreadyRecorded = step.brokenDependencies.some((dep) => dep.refId === clientId);
      return {
        ...step,
        dependsOnClientIds: step.dependsOnClientIds.filter((id) => id !== clientId),
        brokenDependencies: alreadyRecorded
          ? step.brokenDependencies
          : [...step.brokenDependencies, { kind: "deleted", refId: clientId, label }],
      };
    });
}

export function resolveBrokenDependency(
  steps: StepDraftItem[],
  stepClientId: string,
  refId: string,
  replacementClientId?: string,
): StepDraftItem[] {
  return steps.map((step) => {
    if (step.clientId !== stepClientId) return step;
    const nextBroken = step.brokenDependencies.filter((dep) => dep.refId !== refId);
    let nextDeps = step.dependsOnClientIds;
    if (replacementClientId && replacementClientId !== stepClientId && !nextDeps.includes(replacementClientId)) {
      nextDeps = [...nextDeps, replacementClientId];
    }
    return {
      ...step,
      brokenDependencies: nextBroken,
      dependsOnClientIds: nextDeps,
    };
  });
}

export function toggleStepDependency(
  steps: StepDraftItem[],
  stepClientId: string,
  depClientId: string,
): StepDraftItem[] {
  if (stepClientId === depClientId) return steps;
  return steps.map((step) => {
    if (step.clientId !== stepClientId) return step;
    const exists = step.dependsOnClientIds.includes(depClientId);
    return {
      ...step,
      dependsOnClientIds: exists
        ? step.dependsOnClientIds.filter((id) => id !== depClientId)
        : [...step.dependsOnClientIds, depClientId],
    };
  });
}

export function normalizeCapabilitiesList(capabilities: string[]): string[] {
  if (capabilities.length > MAX_REQUIRED_CAPABILITIES) {
    throw new Error(`执行机能力标签最多 ${MAX_REQUIRED_CAPABILITIES} 项`);
  }
  const normalized: string[] = [];
  for (const raw of capabilities) {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed) continue;
    if (trimmed.length > MAX_CAPABILITY_LENGTH || /[\r\n\0]/.test(trimmed)) {
      throw new Error(`执行机能力标签无效：${raw}`);
    }
    normalized.push(trimmed);
  }
  return [...new Set(normalized)].sort();
}

function hasDependencyCycle(dependsOnList: number[][]): boolean {
  const total = dependsOnList.length;
  const inDegree = new Array<number>(total + 1).fill(0);
  const dependents: number[][] = Array.from({ length: total + 1 }, () => []);
  for (let index = 0; index < total; index += 1) {
    const seq = index + 1;
    for (const dep of dependsOnList[index]!) {
      dependents[dep]!.push(seq);
      inDegree[seq]! += 1;
    }
  }
  const queue: number[] = [];
  for (let seq = 1; seq <= total; seq += 1) {
    if (inDegree[seq] === 0) queue.push(seq);
  }
  let visited = 0;
  while (queue.length > 0) {
    const current = queue.shift()!;
    visited += 1;
    for (const next of dependents[current]!) {
      inDegree[next]! -= 1;
      if (inDegree[next] === 0) queue.push(next);
    }
  }
  return visited < total;
}

export function validateAndBuildSteps(
  steps: StepDraftItem[],
  options: { currentGoalStepCount?: number } = {},
): StepValidationResult {
  const globalErrors: string[] = [];
  const stepErrors: Record<string, string[]> = {};
  const payload: GoalStepPayload[] = [];

  if (steps.length === 0) {
    globalErrors.push("请至少配置 1 个执行步骤");
  }
  if (steps.length > MAX_STEPS) {
    globalErrors.push(`单次最多支持 ${MAX_STEPS} 个步骤`);
  }
  if (options.currentGoalStepCount !== undefined && options.currentGoalStepCount + steps.length > MAX_STEPS) {
    globalErrors.push(`重规划后目标总步骤将达到 ${options.currentGoalStepCount + steps.length}，超过最多 ${MAX_STEPS} 步限制`);
  }

  const clientIdToSeq = new Map<string, number>();
  steps.forEach((step, index) => {
    clientIdToSeq.set(step.clientId, index + 1);
  });

  const allDependsOn: number[][] = [];
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]!;
    const seq = index + 1;
    const errors: string[] = [];

    const instruction = step.instruction.trim();
    if (!instruction) errors.push("缺少执行要求");
    else if (instruction.length > 4000) errors.push("执行要求最多 4000 字");

    const title = step.title.trim();
    if (title.length > 100) errors.push("步骤标题最多 100 字");

    const acceptance = step.acceptance.trim();
    if (acceptance.length > 2000) errors.push("步骤验收最多 2000 字");

    if (step.brokenDependencies.length > 0) {
      errors.push(`存在 ${step.brokenDependencies.length} 条未处理的失效依赖，请补选替代步骤或显式确认移除`);
    }

    const mappedDeps: number[] = [];
    for (const depClientId of step.dependsOnClientIds) {
      const depSeq = clientIdToSeq.get(depClientId);
      if (!depSeq || depClientId === step.clientId) {
        errors.push("存在无效依赖引用，请检查步骤依赖");
        continue;
      }
      if (!mappedDeps.includes(depSeq)) mappedDeps.push(depSeq);
    }
    mappedDeps.sort((a, b) => a - b);
    allDependsOn.push(mappedDeps);

    let normalizedWorkspace: string | undefined;
    if (step.workspace.trim()) {
      try {
        const candidate = normalizeWorkspacePath(step.workspace);
        if (candidate.split("/").some((segment) => WORKSPACE_EXCLUDED_NAMES.includes(segment))) {
          errors.push(`工作目录不能包含系统排除目录（${WORKSPACE_EXCLUDED_NAMES.join(" / ")}）`);
        } else {
          normalizedWorkspace = candidate;
        }
      } catch (error) {
        errors.push(`工作目录无效：${error instanceof Error ? error.message : String(error)}`);
      }
    }

    let resources: string[] | undefined;
    const rawResources = splitListInput(step.resourcesText);
    if (rawResources.length > 0) {
      try {
        resources = normalizeResourceKeys(rawResources);
      } catch (error) {
        errors.push(`资源互斥键无效：${error instanceof Error ? error.message : String(error)}`);
      }
    }

    let requiredCapabilities: string[] | undefined;
    if (step.requiredCapabilities.length > 0) {
      try {
        requiredCapabilities = normalizeCapabilitiesList(step.requiredCapabilities);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }

    const regex = step.regex.trim() || undefined;
    if (regex) {
      try {
        new RegExp(regex);
      } catch {
        errors.push("验收正则表达式无效");
      }
    }

    let probes: GoalProbeSpec[] = [];
    if (step.probes.length > 0) {
      try {
        probes = buildProbeSpecsFromDrafts(step.probes);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }

    if (step.accessMode === "write" && probes.length === 0) {
      errors.push("写步骤（write）必须至少配置 1 条独立文件探针");
    }

    if (errors.length > 0) {
      stepErrors[step.clientId] = errors;
      globalErrors.push(`步骤 ${seq}：${errors[0]}`);
    }

    const contains = splitListInput(step.containsText).slice(0, 20);
    const checks: GoalChecks = {
      requireText: step.requireText,
      requireTool: step.requireTool,
      ...(contains.length ? { contains } : {}),
      ...(regex ? { regex } : {}),
      ...(step.manual ? { manual: true } : {}),
      ...(probes.length ? { probes } : {}),
    };

    payload.push({
      title: title || instruction.replace(/\s+/g, " ").slice(0, 40) || `步骤 ${seq}`,
      instruction,
      ...(acceptance ? { acceptance } : {}),
      dependsOn: mappedDeps,
      maxAttempts: Math.min(5, Math.max(1, Math.floor(step.maxAttempts || 2))),
      checks,
      ...(step.ownerBotId.trim() ? { ownerBotId: step.ownerBotId.trim() } : {}),
      ...(normalizedWorkspace !== undefined ? { workspace: normalizedWorkspace } : {}),
      accessMode: step.accessMode,
      ...(resources && resources.length > 0 ? { resources } : {}),
      ...(requiredCapabilities && requiredCapabilities.length > 0 ? { requiredCapabilities } : {}),
    });
  }

  if (steps.length > 0 && hasDependencyCycle(allDependsOn)) {
    globalErrors.push("步骤依赖存在循环，无法提交");
  }

  const ok = globalErrors.length === 0 && Object.keys(stepErrors).length === 0;
  return {
    ok,
    canSubmit: ok,
    errors: globalErrors,
    stepErrors,
    payload,
  };
}

export function stepConstraintSummary(step: StepDraftItem, botNameMap?: Map<string, string>, seqByClientId?: Map<string, number>): string[] {
  const tags: string[] = [];
  tags.push(step.accessMode === "write" ? "受控写入" : "只读");
  if (step.ownerBotId) {
    tags.push(`负责：${botNameMap?.get(step.ownerBotId) ?? step.ownerBotId}`);
  }
  if (step.workspace.trim()) {
    tags.push(`目录：${step.workspace.trim()}`);
  }
  if (step.dependsOnClientIds.length > 0) {
    const depLabels = step.dependsOnClientIds.map((id) => {
      const seq = seqByClientId?.get(id);
      return seq ? `#${seq}` : id.slice(0, 6);
    });
    tags.push(`依赖：${depLabels.join(",")}`);
  }
  const resources = splitListInput(step.resourcesText);
  if (resources.length > 0) tags.push(`资源：${resources.join("、")}`);
  if (step.requiredCapabilities.length > 0) tags.push(`能力：${step.requiredCapabilities.join("、")}`);
  if (step.probes.length > 0) tags.push(`探针 ${step.probes.length} 条`);
  if (step.requireTool) tags.push("必调工具");
  if (step.manual) tags.push("人工验收");
  if (splitListInput(step.containsText).length > 0) tags.push("关键词");
  if (step.regex.trim()) tags.push("正则");
  return tags;
}

export function eligibleOwnerBots(bots: BotInfo[], room?: RoomInfo): BotInfo[] {
  if (!room) return bots;
  const activeIds = new Set(room.members.filter((m) => !m.removedAt).map((m) => m.botId));
  return bots.filter((bot) => activeIds.has(bot.id));
}

export function knownDaemonCapabilities(daemons: DaemonInfo[] | undefined): string[] {
  if (!daemons?.length) return [];
  const caps = new Set<string>();
  for (const daemon of daemons) {
    const info = daemon.capabilities;
    if (!info) continue;
    if (info.os?.trim()) caps.add(`os:${info.os.trim().toLowerCase()}`);
    if (info.platform?.trim()) caps.add(`platform:${info.platform.trim().toLowerCase()}`);
    if (info.arch?.trim()) caps.add(`arch:${info.arch.trim().toLowerCase()}`);
    for (const toolset of info.toolsets ?? []) {
      if (toolset.trim()) caps.add(`toolset:${toolset.trim().toLowerCase()}`);
    }
  }
  return [...caps].sort();
}

export type RiskConfirmAction = "retry" | "replan" | "plan_approve";

export interface PendingRiskConfirm {
  goalId: string;
  action: RiskConfirmAction;
  version: number;
  risks: GoalAttemptRiskInfo[];
  checked: boolean;
  replanSteps?: GoalStepPayload[];
}

export interface RiskConfirmActionContext {
  action: RiskConfirmAction;
  replanSteps?: GoalStepPayload[];
}

interface ApiErrorLike {
  status: number;
  code?: string;
  payload?: unknown;
}

function asApiError(reason: unknown): ApiErrorLike | undefined {
  if (!(reason instanceof Error)) return undefined;
  const candidate = reason as unknown as { status?: unknown; code?: unknown; payload?: unknown };
  if (typeof candidate.status !== "number") return undefined;
  return {
    status: candidate.status,
    code: typeof candidate.code === "string" ? candidate.code : undefined,
    payload: candidate.payload,
  };
}

export function extractErrorGoal(reason: unknown): GoalInfo | undefined {
  const apiError = asApiError(reason);
  if (apiError?.payload && typeof apiError.payload === "object") {
    const payload = apiError.payload as { goal?: GoalInfo };
    return payload.goal;
  }
  return undefined;
}

export function reconcileRiskConfirmOnError(
  prev: PendingRiskConfirm | null,
  goalId: string,
  reason: unknown,
  context?: RiskConfirmActionContext,
  sideEffectsCode = "SIDE_EFFECTS_CONFIRMATION_REQUIRED",
): PendingRiskConfirm | null {
  const apiError = asApiError(reason);
  if (apiError && apiError.status === 409) {
    const payload = apiError.payload && typeof apiError.payload === "object"
      ? apiError.payload as { goal?: GoalInfo; risks?: GoalAttemptRiskInfo[] }
      : undefined;
    const updatedGoal = payload?.goal;
    const nextRisks = payload?.risks ?? updatedGoal?.unresolvedRisks ?? [];
    if (apiError.code === sideEffectsCode && context && updatedGoal) {
      return {
        goalId: updatedGoal.id,
        action: context.action,
        version: updatedGoal.version,
        risks: nextRisks,
        checked: false,
        ...(context.replanSteps ? { replanSteps: context.replanSteps } : {}),
      };
    }
    if (prev && prev.goalId === goalId) {
      if (updatedGoal) {
        if (nextRisks.length > 0) {
          return {
            ...prev,
            version: updatedGoal.version,
            risks: nextRisks,
            checked: false,
          };
        }
        return null;
      }
      return { ...prev, checked: false };
    }
    return prev;
  }
  if (prev && prev.goalId === goalId) {
    return { ...prev, checked: false };
  }
  return prev;
}

export async function runGoalAction(options: {
  goalId: string;
  action: () => Promise<{ goal: GoalInfo }>;
  context?: RiskConfirmActionContext;
  sideEffectsCode?: string;
  setBusy: (busy: boolean) => void;
  setError: (error: string) => void;
  onChange: (goal: GoalInfo) => void;
  setRiskConfirm: (updater: (prev: PendingRiskConfirm | null) => PendingRiskConfirm | null) => void;
  setCancelConfirmFor: (updater: (prev: string | null) => string | null) => void;
  loadMetrics: () => void;
}): Promise<boolean> {
  options.setBusy(true);
  options.setError("");
  try {
    const { goal } = await options.action();
    options.onChange(goal);
    options.setRiskConfirm((prev) => (prev?.goalId === goal.id ? null : prev));
    options.setCancelConfirmFor((prev) => (prev === goal.id ? null : prev));
    options.loadMetrics();
    return true;
  } catch (reason) {
    const updatedGoal = extractErrorGoal(reason);
    if (updatedGoal) options.onChange(updatedGoal);
    options.setRiskConfirm((prev) => reconcileRiskConfirmOnError(
      prev,
      options.goalId,
      reason,
      options.context,
      options.sideEffectsCode,
    ));
    options.setError(reason instanceof Error && reason.message ? reason.message : "操作未完成，请重试。");
    return false;
  } finally {
    options.setBusy(false);
  }
}
import { DEV_TEAM } from "../../../../packages/protocol/src/dev-team.ts";

export function buildTeamSteps(members: {id:string;name:string}[], frontend:string, backend:string) {
  const outputs={frontend:frontend.trim(),backend:backend.trim()};
  if(!outputs.frontend || !outputs.backend || outputs.frontend.toLowerCase()===outputs.backend.toLowerCase())
    throw Error("请填写两个不同的前后端交付文件相对路径");
  const steps=DEV_TEAM.map(role=>{
    const owner=members.find(bot=>bot.name.trim().toLowerCase()===role.name.toLowerCase());
    if(!owner)throw Error("群内缺少 "+role.name+"，请用六角色并行开发组模板创建房间或补齐成员");
    const output="output" in role?outputs[role.output]:"";
    const verdict="verdict" in role?role.verdict:"";
    const criteria=verdict?"仅在全部通过时首行单独写「"+verdict+"」，否则首行写失败，并给出具体阻塞原因。":"列明交付结果和可核查的依据。";
    return createEmptyStep({
      ownerBotId:owner.id,title:role.name+" · "+role.title,
      instruction:role.instruction+(output?" 必须交付 "+output+"。":"")+" "+criteria,
      acceptance:criteria,requireText:true,requireTool:!!output||!!verdict,
      regex:verdict?"^"+verdict+"(?:\\r?\\n|$)":"",
      accessMode:output?"write":"readonly",
      resourcesText:output?"module:"+role.name.toLowerCase():"",
      probes:output?[{...createEmptyProbe(),path:output}]:[],
    });
  });
  const graph=steps.map((item,i)=>({...item,dependsOnClientIds:DEV_TEAM[i].deps.map(seq=>steps[seq-1].clientId)}));
  graph.push(createEmptyStep({
    title:"Lion · 集成交付", resourcesText:"integration:verified", ownerBotId:steps[0].ownerBotId, accessMode:"write",
    instruction:"复核 Eagle 的通过结论及两个交付文件，保持审核过的实现不变，提交集成结果和验证记录。若证据不足请报告 blocked。",
    acceptance:"两份交付文件均存在，汇总测试和独立审查证据。",
    dependsOnClientIds:[steps[5].clientId], probes:Object.values(outputs).map(path=>({...createEmptyProbe(),path})),
  }));
  return graph;
}
