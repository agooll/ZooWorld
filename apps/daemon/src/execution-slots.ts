import type WebSocket from "ws";
import type { CToolName, DaemonToCloud } from "../../../packages/protocol/src/index.ts";
import { OpenCodeAcpClient } from "./acp.ts";
import { C_MCP_SERVER_NAME, CToolRuntime } from "./c-tools.ts";
import { externalMcpSignature, type SanitizedExternalMcpServer } from "./ecosystem-mcp.ts";
import type { TurnExecutionSlot, TurnLease } from "./turn-runner.ts";

export interface EnsureSlotDeps {
  id: string;
  readonly: boolean;
  scopedWorkspace: string;
  binary: string;
  cTools?: { entry: Record<string, unknown>; toolNames: CToolName[] };
  acpEngine?: { id: string; command: string; args: string[]; kind: "opencode" | "generic" };
  externalMcpServers?: SanitizedExternalMcpServer[];
  slots: Map<string, TurnExecutionSlot>;
  taintedSlots: Map<string, string>;
  disposingSlots: Map<string, Promise<void>>;
  turnSockets: Map<string, WebSocket | undefined>;
  isConnected: (targetSocket: WebSocket | undefined) => boolean;
  acpClientTimeouts: Record<string, number>;
  cToolRuntime: CToolRuntime;
  sendForTurn: (turnId: string, message: DaemonToCloud) => void;
  leaseOf: (turnId: string | undefined) => { daemonId: string } & TurnLease;
}

function validateExistingSlot(
  existing: TurnExecutionSlot,
  params: {
    id: string;
    readonly: boolean;
    scopedWorkspace: string;
    hasCTools: boolean;
    launchKey: string;
    targetMcpSignature: string;
    targetEngineId: string;
    taintedSlots: Map<string, string>;
  },
): TurnExecutionSlot | { error: string } {
  const { id, taintedSlots } = params;
  if (existing.client.isTainted()) {
    const reason = existing.client.taintedReason() ?? "进程未确认退出";
    taintedSlots.set(id, reason);
    return { error: `执行槽 ${id} 异常进程未确认退出，拒绝复用：${reason}` };
  }
  if (existing.client.isDisposing()) {
    return { error: `执行槽 ${id} 正在清理旧进程，拒绝并发复用` };
  }
  if (existing.readonly !== params.readonly) return { error: `执行槽 ${id} 的权限模式与已建立槽不一致` };
  if (existing.workspace !== params.scopedWorkspace) return { error: `执行槽 ${id} 的工作目录与已建立槽不一致` };
  if (Boolean(existing.cTools) !== params.hasCTools) return { error: `执行槽 ${id} 的工具模式与已建立槽不一致` };
  if (existing.launchKey !== params.launchKey) {
    return { error: "ACP 启动配置已更改，请重启本机执行端后继续。" };
  }
  if ((existing.externalMcpSignature ?? "") !== params.targetMcpSignature) {
    return { error: `执行槽 ${id} 的外部 MCP 配置与已建立槽不一致` };
  }
  if ((existing.engineId ?? "opencode") !== params.targetEngineId) {
    return { error: `执行槽 ${id} 的 ACP 引擎与已建立槽不一致` };
  }
  return existing;
}

/** 校验或新建受控执行槽；所有权限模式、目录、工具与外部 MCP 配置变化均严格隔离。 */
export function ensureExecutionSlot(deps: EnsureSlotDeps): TurnExecutionSlot | { error: string } {
  const { id, readonly, scopedWorkspace, cTools, acpEngine, slots, taintedSlots, disposingSlots } = deps;
  const targetEngineId = acpEngine?.id ?? "opencode";
  const targetCommand = acpEngine?.command ?? deps.binary;
  const targetArgs = acpEngine ? [...acpEngine.args] : ["acp"];
  const targetKind = acpEngine?.kind ?? "opencode";
  const targetExternalMcps = readonly ? [] : (deps.externalMcpServers ?? []);
  const targetMcpSignature = externalMcpSignature(targetExternalMcps);
  const launchKey = JSON.stringify([targetCommand, targetArgs]);

  const tainted = taintedSlots.get(id);
  if (tainted) return { error: `执行槽 ${id} 异常进程未确认退出，拒绝复用：${tainted}` };
  if (disposingSlots.has(id)) return { error: `执行槽 ${id} 正在清理旧进程，拒绝并发复用` };

  const existing = slots.get(id);
  if (existing) {
    return validateExistingSlot(existing, {
      id,
      readonly,
      scopedWorkspace,
      hasCTools: Boolean(cTools),
      launchKey,
      targetMcpSignature,
      targetEngineId,
      taintedSlots,
    });
  }

  const slot = {
    id,
    readonly,
    workspace: scopedWorkspace,
    turns: new Set<string>(),
    ...(cTools ? { cTools: true } : {}),
    ...(targetMcpSignature ? { externalMcpSignature: targetMcpSignature } : {}),
    engineId: targetEngineId,
    launchKey,
  } as TurnExecutionSlot;

  slot.client = new OpenCodeAcpClient(targetCommand, scopedWorkspace, {
    onEvent: (turnId, event) => deps.sendForTurn(turnId, { type: "turn.event", turnId, event }),
    onPermission: (request) => {
      if (readonly) return;
      const target = deps.turnSockets.get(request.turnId);
      if (!deps.isConnected(target)) {
        console.error(`[aster] 轮次 ${request.turnId} 需要审批但云端未连接，已立即停止本轮（cloud_disconnected）`);
        slot.client.cancelPermission(request.requestId, "cloud_disconnected");
        deps.cToolRuntime.revoke(request.turnId, "cloud_disconnected");
        slot.client.failTurnForPermission(
          request.turnId,
          "需要人工审批，但本地执行端当前未连接云端（cloud_disconnected）；已停止本轮，未执行该工具",
        );
        return;
      }
      deps.sendForTurn(request.turnId, { type: "approval.request", ...request, ...deps.leaseOf(request.turnId) });
    },
    onExit: () => {
      if (slots.get(id) === slot && slot.turns.size === 0 && !slot.client.isTainted()) {
        slots.delete(id);
      }
    },
  }, targetArgs, {
    ...(readonly ? { readonly: true } : {}),
    ...(cTools ? { cTools: { serverName: C_MCP_SERVER_NAME, entry: cTools.entry, toolNames: cTools.toolNames } } : {}),
    ...(targetExternalMcps.length > 0 ? { externalMcpServers: targetExternalMcps } : {}),
    ...(targetKind === "generic" ? { engineKind: "generic" } : {}),
    ...deps.acpClientTimeouts,
  });

  slots.set(id, slot);
  return slot;
}
