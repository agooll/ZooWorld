import { isPiModelReference } from "../api-profile-contract.mjs";
import type { GlobalPermissionConfig } from "./permissions.ts";
import type { CToolName, TurnExecutionMode } from "./thread.ts";

const ACP_ENGINE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const MULTI_ACP_MODEL_PREFIX = "acp:";

export function formatAcpModelId(engineId: string, modelId: string): string {
  const normalizedEngine = String(engineId ?? "").trim();
  const normalizedModel = String(modelId ?? "").trim();
  if (!ACP_ENGINE_ID_PATTERN.test(normalizedEngine)) {
    throw new Error("ACP 引擎 ID 仅允许小写字母、数字、短横线与下划线（1-32 位）");
  }
  if (!normalizedModel || /[\r\n]/.test(normalizedModel)) {
    throw new Error("ACP 模型 ID 无效");
  }
  return `${MULTI_ACP_MODEL_PREFIX}${normalizedEngine}/${normalizedModel}`;
}

export function parseAcpModelId(modelId: unknown): { engineId: string; modelId: string } | null {
  if (typeof modelId !== "string" || !modelId.startsWith(MULTI_ACP_MODEL_PREFIX)) return null;
  const rest = modelId.slice(MULTI_ACP_MODEL_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash >= rest.length - 1) return null;
  const engineId = rest.slice(0, slash);
  const inner = rest.slice(slash + 1);
  if (!ACP_ENGINE_ID_PATTERN.test(engineId) || !inner.trim() || /[\r\n]/.test(inner)) return null;
  return { engineId, modelId: inner };
}

export function isMultiAcpModelReference(modelId: unknown): boolean {
  return parseAcpModelId(modelId) !== null;
}

/** 统一引擎能力矩阵：描述单个模型/执行引擎能可靠提供的真实能力边界。 */
export interface EngineCapabilityMatrix {
  receiveContext: boolean;
  receiveHandoff: boolean;
  documentTools?: boolean;
  memorySearch: boolean;
  memoryPropose: boolean;
  delegate: boolean;
  readHandoff: boolean;
  readOriginal: boolean;
  attachments: boolean;
  planMode: boolean;
  goalSteps: boolean;
  readonlyExec: boolean;
  resumeSession: boolean;
  browserControl: boolean;
  runTests: boolean;
  midTurnSteer: boolean;
}

export const OPENCODE_DEFAULT_CAPABILITIES: EngineCapabilityMatrix = {
  receiveContext: true,
  receiveHandoff: true,
  memorySearch: true,
  memoryPropose: true,
  delegate: true,
  readHandoff: true,
  readOriginal: true,
  attachments: true,
  planMode: true,
  goalSteps: true,
  readonlyExec: true,
  resumeSession: true,
  documentTools: true,
  browserControl: true,
  runTests: true,
  midTurnSteer: false,
};

export const PI_DEFAULT_CAPABILITIES: EngineCapabilityMatrix = {
  receiveContext: true,
  receiveHandoff: true,
  memorySearch: true,
  memoryPropose: true,
  delegate: false,
  readHandoff: true,
  readOriginal: true,
  attachments: true,
  planMode: true,
  goalSteps: true,
  readonlyExec: true,
  resumeSession: true,
  documentTools: true,
  browserControl: true,
  runTests: true,
  midTurnSteer: true,
};

export const MULTI_ACP_DEFAULT_CAPABILITIES: EngineCapabilityMatrix = {
  receiveContext: true,
  receiveHandoff: true,
  memorySearch: false,
  memoryPropose: false,
  delegate: false,
  readHandoff: false,
  readOriginal: false,
  attachments: false,
  planMode: false,
  goalSteps: false,
  readonlyExec: false,
  resumeSession: true,
  documentTools: true,
  browserControl: true,
  runTests: false,
  midTurnSteer: false,
};

export interface CapabilityEngineDescriptor {
  id: string;
  enabled?: boolean;
  detected?: boolean;
  capabilities?: Partial<EngineCapabilityMatrix>;
}

export interface CapabilityModelDescriptor {
  id: string;
  supportsTools?: boolean;
  supportsAttachments?: boolean;
  capabilities?: Partial<EngineCapabilityMatrix>;
}

function applyOverrides(
  base: EngineCapabilityMatrix,
  ...partials: Array<Partial<EngineCapabilityMatrix> | undefined>
): EngineCapabilityMatrix {
  const result = { ...base };
  for (const part of partials) {
    if (!part) continue;
    for (const key of Object.keys(result) as Array<keyof EngineCapabilityMatrix>) {
      if (typeof part[key] === "boolean") {
        result[key] = part[key]!;
      }
    }
  }
  return result;
}

/**
 * 解析当前模型的真实引擎能力。
 * 优先级：引擎默认矩阵 <- Daemon 探测/模型上报 <- 运行态检测限制（如未检测到本机适配器则关闭可执行能力）。
 */
export function resolveEngineCapabilities(params: {
  model: string;
  acpEngines?: readonly CapabilityEngineDescriptor[];
  catalogModel?: CapabilityModelDescriptor;
}): EngineCapabilityMatrix {
  const { model, acpEngines, catalogModel } = params;
  if (isPiModelReference(model)) {
    return applyOverrides(
      {
        ...PI_DEFAULT_CAPABILITIES,
        ...(catalogModel?.supportsAttachments === true ? { attachments: true } : {}),
        ...(catalogModel?.supportsTools === false ? { documentTools: false, browserControl: false, readOriginal: false, runTests: false } : {}),
      },
      catalogModel?.capabilities,
    );
  }
  if (isMultiAcpModelReference(model)) {
    const parsed = parseAcpModelId(model);
    const matchedEngine = parsed && acpEngines
      ? acpEngines.find((entry) => entry.id === parsed.engineId)
      : undefined;
    const base = {
      ...MULTI_ACP_DEFAULT_CAPABILITIES,
      ...(catalogModel?.supportsAttachments !== undefined ? { attachments: catalogModel.supportsAttachments } : {}),
      ...(catalogModel?.supportsTools === false ? { documentTools: false, browserControl: false, runTests: false } : {}),
    };
    const merged = applyOverrides(base, matchedEngine?.capabilities, catalogModel?.capabilities);
    if (matchedEngine && (matchedEngine.enabled === false || matchedEngine.detected === false)) {
      return {
        ...merged,
        receiveHandoff: false,
        documentTools: false, browserControl: false,
        runTests: false,
        readonlyExec: false,
        planMode: false,
        goalSteps: false,
        readOriginal: false,
      };
    }
    return merged;
  }
  const openCodeBase = {
    ...OPENCODE_DEFAULT_CAPABILITIES,
    ...(catalogModel?.supportsAttachments !== undefined ? { attachments: catalogModel.supportsAttachments } : {}),
    ...(catalogModel?.supportsTools === false
      ? {
          memorySearch: false,
          memoryPropose: false,
          delegate: false,
          readHandoff: false,
          readOriginal: false,
          documentTools: false, browserControl: false,
          runTests: false,
        }
      : {}),
  };
  return applyOverrides(openCodeBase, catalogModel?.capabilities);
}

export interface TurnCapabilityIntersectionInput {
  engineCaps: EngineCapabilityMatrix;
  permissions: Pick<GlobalPermissionConfig, "read_messages" | "connector" | "agent_delegation" | "computer">;
  threadKind: "direct" | "room" | "lane";
  enabledConnectors?: readonly string[];
  mode: TurnExecutionMode;
  readonly: boolean;
  isGoalTurn: boolean;
  hasAttachments?: boolean;
}

export interface TurnCapabilityIntersection {
  effective: EngineCapabilityMatrix;
  allowedCTools: CToolName[];
  canAutoHandoff: boolean;
}

interface CToolPolicySpec {
  tool: CToolName;
  capKey: keyof EngineCapabilityMatrix;
  permKey: keyof TurnCapabilityIntersectionInput["permissions"];
  roomOnly?: boolean;
  requiresConnectorCheck?: boolean;
}

const C_TOOL_POLICIES: readonly CToolPolicySpec[] = [
  { tool: "memory_search", capKey: "memorySearch", permKey: "read_messages", requiresConnectorCheck: true },
  { tool: "memory_propose", capKey: "memoryPropose", permKey: "connector", requiresConnectorCheck: true },
  { tool: "ask_bot", capKey: "delegate", permKey: "agent_delegation", roomOnly: true, requiresConnectorCheck: true },
  { tool: "ask_model", capKey: "memorySearch", permKey: "agent_delegation" },
  { tool: "read_handoff", capKey: "readHandoff", permKey: "read_messages", roomOnly: true },
  { tool: "browser_control", capKey: "browserControl", permKey: "computer" },
  { tool: "list_bots", capKey: "memorySearch", permKey: "read_messages" },
  { tool: "manage_room", capKey: "memoryPropose", permKey: "agent_delegation" },
  { tool: "create_bot", capKey: "memoryPropose", permKey: "agent_delegation" },
  { tool: "ask_user", capKey: "memorySearch", permKey: "read_messages" },
  { tool: "check_back", capKey: "memorySearch", permKey: "read_messages" },
  { tool: "wait_until", capKey: "memorySearch", permKey: "read_messages" },
  { tool: "todo_update", capKey: "memorySearch", permKey: "read_messages" },
  { tool: "document_read", capKey: "documentTools", permKey: "read_messages" },
  { tool: "document_create", capKey: "documentTools", permKey: "read_messages" },
  { tool: "document_edit", capKey: "documentTools", permKey: "read_messages" },
  { tool: "document_convert", capKey: "documentTools", permKey: "read_messages" },
  { tool: "document_ocr", capKey: "documentTools", permKey: "read_messages" },
  { tool: "document_export", capKey: "documentTools", permKey: "read_messages" },
  { tool: "schedule_routine", capKey: "memoryPropose", permKey: "connector" },
];

/** 计算引擎能力 ∩ 机器人权限 ∩ 房间权限 ∩ 轮次要求的统一交集。 */
export function intersectTurnCapabilities(input: TurnCapabilityIntersectionInput): TurnCapabilityIntersection {
  const { engineCaps, permissions, threadKind, mode, readonly, isGoalTurn, enabledConnectors } = input;
  const isToolMode = mode === "execute" || mode === "learn";
  const allowCTools = isToolMode && !readonly && !isGoalTurn && (threadKind === "direct" || threadKind === "room");
  const isRoom = threadKind === "room";
  const allowedSet = new Set<CToolName>();

  if (allowCTools) {
    for (const spec of C_TOOL_POLICIES) {
      if (spec.roomOnly && !isRoom) continue;
      if (!engineCaps[spec.capKey]) continue;
      if (permissions[spec.permKey] === "never") continue;
      if (spec.requiresConnectorCheck && isRoom && enabledConnectors && !enabledConnectors.includes(spec.tool)) continue;
      allowedSet.add(spec.tool);
    }
  }

  return {
    effective: {
      receiveContext: engineCaps.receiveContext,
      receiveHandoff: engineCaps.receiveContext && engineCaps.receiveHandoff,
      documentTools: allowedSet.has("document_read"),
      memorySearch: allowedSet.has("memory_search"),
      memoryPropose: allowedSet.has("memory_propose"),
      delegate: allowedSet.has("ask_bot"),
      readHandoff: allowedSet.has("read_handoff"),
      readOriginal: isToolMode && engineCaps.readOriginal,
      attachments: Boolean(engineCaps.attachments),
      planMode: engineCaps.planMode,
      goalSteps: engineCaps.goalSteps,
      readonlyExec: engineCaps.readonlyExec,
      resumeSession: engineCaps.resumeSession,
      browserControl: allowedSet.has("browser_control"),
      runTests: isToolMode && !readonly && engineCaps.runTests,
      midTurnSteer: isToolMode && !isGoalTurn && Boolean(engineCaps.midTurnSteer),
    },
    allowedCTools: [...allowedSet],
    canAutoHandoff: engineCaps.receiveContext && engineCaps.receiveHandoff,
  };
}

export function checkTurnCapabilityRequirements(params: {
  engineCaps: EngineCapabilityMatrix;
  mode: TurnExecutionMode;
  readonly?: boolean;
  isGoalTurn?: boolean;
  hasAttachments?: boolean;
  requiresRunTests?: boolean;
  requestedCTools?: readonly CToolName[];
}): { ok: true } | { ok: false; code: "MODEL_CAPABILITY_UNSUPPORTED"; reason: string } {
  const { engineCaps, mode, readonly, isGoalTurn, hasAttachments, requiresRunTests, requestedCTools } = params;
  if (mode === "ask" && !engineCaps.delegate && !engineCaps.planMode) {
    return { ok: false, code: "MODEL_CAPABILITY_UNSUPPORTED", reason: "当前引擎不支持子问询模式（ask）" };
  }
  if (mode === "plan" && !engineCaps.planMode) {
    return { ok: false, code: "MODEL_CAPABILITY_UNSUPPORTED", reason: "当前引擎不支持仅规划模式（plan），请切换支持规划的引擎" };
  }
  if (isGoalTurn && !engineCaps.goalSteps) {
    return { ok: false, code: "MODEL_CAPABILITY_UNSUPPORTED", reason: "当前引擎不支持目标任务步骤执行，请切换支持目标执行的引擎" };
  }
  if (readonly && !engineCaps.readonlyExec) {
    return { ok: false, code: "MODEL_CAPABILITY_UNSUPPORTED", reason: "当前引擎不支持只读隔离沙箱执行" };
  }
  if (hasAttachments && !engineCaps.attachments) {
    return { ok: false, code: "MODEL_CAPABILITY_UNSUPPORTED", reason: "当前引擎/模型不支持图片或文件附件，请移除附件或切换支持附件的引擎" };
  }
  if (requiresRunTests && !engineCaps.runTests) {
    return { ok: false, code: "MODEL_CAPABILITY_UNSUPPORTED", reason: "当前引擎不具备运行本地测试命令能力（runTests=false）" };
  }
  if (requestedCTools && requestedCTools.length > 0) {
    const toolCapMap: Record<CToolName, keyof EngineCapabilityMatrix> = {
      memory_search: "memorySearch",
      memory_propose: "memoryPropose",
      ask_bot: "delegate",
      read_handoff: "readHandoff",
      browser_control: "browserControl",
      ask_model: "memorySearch",
      list_bots: "memorySearch",
      manage_room: "memoryPropose",
      create_bot: "memoryPropose",
      ask_user: "memorySearch",
      check_back: "memorySearch",
      wait_until: "memorySearch",
      todo_update: "memorySearch",
      document_read: "documentTools",
      document_create: "documentTools",
      document_edit: "documentTools",
      document_convert: "documentTools",
      document_ocr: "documentTools",
      document_export: "documentTools",
      schedule_routine: "memoryPropose",
    };
    for (const tool of requestedCTools) {
      const capKey = toolCapMap[tool];
      if (!engineCaps[capKey]) {
        return {
          ok: false,
          code: "MODEL_CAPABILITY_UNSUPPORTED",
          reason: `当前引擎能力矩阵不支持工具 ${tool}`,
        };
      }
    }
  }
  return { ok: true };
}
