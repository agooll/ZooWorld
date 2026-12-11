import {
  checkTurnCapabilityRequirements,
  intersectTurnCapabilities,
  resolveEngineCapabilities,
  type CapabilityEngineDescriptor,
  type CapabilityModelDescriptor,
  type CToolName,
  type EngineCapabilityMatrix,
  type TurnCapabilityIntersection,
  type TurnExecutionMode,
  type TurnMode,
} from "../../../packages/protocol/src/index.ts";
import type { BotInfo, RoomInfo, ThreadInfo, UserSettings } from "../../../packages/protocol/src/index.ts";
import { resolveEffectivePermissions } from "./permissions-policy.ts";

export interface CapabilityLookupHost {
  availableModels?: () => CapabilityModelDescriptor[];
  listAcpEngines?: () => CapabilityEngineDescriptor[];
  userSettings?: () => UserSettings;
}

export function resolveHostEngineCapabilities(host: CapabilityLookupHost, model: string): EngineCapabilityMatrix {
  const catalogModel = typeof host.availableModels === "function"
    ? host.availableModels().find((entry) => entry.id === model)
    : undefined;
  const acpEngines = typeof host.listAcpEngines === "function"
    ? host.listAcpEngines()
    : undefined;
  return resolveEngineCapabilities({ model, acpEngines, catalogModel });
}

export function resolveHostTurnIntersection(
  host: CapabilityLookupHost,
  params: {
    thread: Pick<ThreadInfo, "kind" | "roomId">;
    bot: BotInfo;
    model: string;
    mode: TurnExecutionMode;
    readonly: boolean;
    isGoalTurn: boolean;
    room?: RoomInfo;
    hasAttachments?: boolean;
  },
): {
  engineCaps: EngineCapabilityMatrix;
  effectivePerms: ReturnType<typeof resolveEffectivePermissions>;
  intersection: TurnCapabilityIntersection;
} {
  const engineCaps = resolveHostEngineCapabilities(host, params.model);
  const globalPermissions = typeof host.userSettings === "function"
    ? host.userSettings().globalPermissions
    : undefined;
  const effectivePerms = resolveEffectivePermissions({
    globalPermissions,
    room: params.room,
    bot: params.bot,
    memberReadonly: params.readonly,
  });
  const intersection = intersectTurnCapabilities({
    engineCaps,
    permissions: effectivePerms,
    threadKind: params.thread.kind,
    enabledConnectors: params.room?.settings?.enabledConnectors,
    mode: params.mode,
    readonly: params.readonly,
    isGoalTurn: params.isGoalTurn,
    hasAttachments: params.hasAttachments,
  });
  return { engineCaps, effectivePerms, intersection };
}

export function validateTurnRequirementAgainstMatrix(
  host: CapabilityLookupHost,
  params: {
    model: string;
    mode: TurnExecutionMode;
    readonly?: boolean;
    isGoalTurn?: boolean;
    hasAttachments?: boolean;
    requestedCTools?: readonly CToolName[];
  },
) {
  const engineCaps = resolveHostEngineCapabilities(host, params.model);
  return {
    engineCaps,
    check: checkTurnCapabilityRequirements({
      engineCaps,
      mode: params.mode,
      readonly: params.readonly,
      isGoalTurn: params.isGoalTurn,
      hasAttachments: params.hasAttachments,
      requestedCTools: params.requestedCTools,
    }),
  };
}

export interface QueuedCapabilitySnapshot {
  requiresHandoff?: boolean;
  hasAttachments?: boolean;
  mode?: TurnMode;
  readonly?: boolean;
  cToolsSnapshot?: CToolName[];
}

export function parseQueuedCapabilitySnapshot(raw: unknown): QueuedCapabilitySnapshot | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? parsed as QueuedCapabilitySnapshot : undefined;
  } catch {
    return undefined;
  }
}

export function revalidateQueuedTurnCapabilities(
  engineCaps: EngineCapabilityMatrix,
  snapshot: QueuedCapabilitySnapshot | undefined,
): { ok: true } | { ok: false; code: "CAPABILITY_CHANGED_REJECTED"; reason: string } {
  if (!snapshot) return { ok: true };
  if (snapshot.requiresHandoff && !(engineCaps.receiveContext && engineCaps.receiveHandoff)) {
    return {
      ok: false,
      code: "CAPABILITY_CHANGED_REJECTED",
      reason: "排队期间执行引擎能力已变更（不再具备接收上下文/交接能力），已拒绝按旧能力派发",
    };
  }
  if (snapshot.hasAttachments && !engineCaps.attachments) {
    return {
      ok: false,
      code: "CAPABILITY_CHANGED_REJECTED",
      reason: "排队期间执行引擎能力已变更（不再支持附件），已拒绝派发",
    };
  }
  if (snapshot.mode === "plan" && !engineCaps.planMode) {
    return {
      ok: false,
      code: "CAPABILITY_CHANGED_REJECTED",
      reason: "排队期间执行引擎能力已变更（不再支持规划模式），已拒绝派发",
    };
  }
  if (snapshot.readonly && !engineCaps.readonlyExec) {
    return {
      ok: false,
      code: "CAPABILITY_CHANGED_REJECTED",
      reason: "排队期间执行引擎能力已变更（不再支持只读隔离执行），已拒绝派发",
    };
  }
  return { ok: true };
}

export function formatEngineCapabilityNotice(caps: EngineCapabilityMatrix): string {
  if (caps.runTests && caps.readonlyExec && caps.readHandoff) return "";
  const limits: string[] = [];
  if (!caps.runTests) limits.push("不具备本地运行测试/终端命令能力（runTests=false）");
  if (!caps.readHandoff) limits.push("无 read_handoff 分段工具（只依据宿主装配片段结论，未覆盖全文禁止输出已核验/verified）");
  if (!caps.readonlyExec) limits.push("无本地只读沙箱探测能力");
  if (limits.length === 0) return "";
  return `[引擎能力矩阵声明]\n当前执行引擎真实能力约束：${limits.join("；")}。请在能力边界内基于已有上下文直接产出分析与审查结论，严禁伪造工具调用、测试结果或执行回执。`;
}
