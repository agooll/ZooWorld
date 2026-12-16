import type { CToolName, EffortOption, ToolActivity } from "../../../packages/protocol/src/index.ts";
import type { AcpClientHooks, AcpRecord, TurnContext } from "./acp-types.ts";

export interface AcpSessionUpdateHost {
  plan: boolean;
  hooks: AcpClientHooks;
  sessions: Map<string, string>;
  activeTurns: Map<string, string>;
  turns: Map<string, TurnContext>;
  sessionConfigs: Map<string, AcpRecord[]>;
  firstOutputTurns: Set<string>;
  producedOutputTurns: Set<string>;
  cToolCallIds: Map<string, Set<string>>;
  cToolPendingIds: Map<string, Map<string, CToolName>>;
  toolInputs: Map<string, Map<string, AcpRecord>>;
  effortsFrom(configs: AcpRecord[]): { options: EffortOption[]; current?: string } | undefined;
  bumpToolEvent(turnId: string): void;
  cToolNameFrom(update: AcpRecord): CToolName | undefined;
  cToolAuditCard(turnId: string, id: string, status: string, title: string): ToolActivity | undefined;
  cToolAuditTitle(tool: CToolName, reason: "missing_id" | "missing_params"): string;
  cToolInputValid(tool: CToolName, input: AcpRecord): boolean;
  cToolShapedInput(input: AcpRecord | undefined): boolean;
  mergeTool(turnId: string, update: AcpRecord): ToolActivity | undefined;
}

export function processAcpSessionUpdate(host: AcpSessionUpdateHost, params: AcpRecord): void {
  const sessionId = String(params.sessionId ?? "");
  const update = params.update ?? {};
  if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
    host.sessionConfigs.set(sessionId, update.configOptions);
    const turnId = host.sessions.get(sessionId);
    if (turnId && host.activeTurns.has(turnId)) {
      const efforts = host.effortsFrom(update.configOptions);
      const current = efforts?.current;
      host.hooks.onEvent(turnId, {
        type: "config.options",
        ...(efforts ? { efforts: efforts.options } : {}),
        ...(current ? { current } : {}),
      });
    }
    return;
  }
  const turnId = host.sessions.get(sessionId);
  const turnCtx = turnId ? host.turns.get(turnId) : undefined;
  if (!turnId || !turnCtx || turnCtx.settled || !host.activeTurns.has(turnId)) return;
  if (["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"].includes(String(update.sessionUpdate))) {
    if (!host.firstOutputTurns.has(turnId)) {
      host.firstOutputTurns.add(turnId);
      host.hooks.onEvent(turnId, { type: "phase", phase: "first_output", at: Date.now() });
    }
    host.producedOutputTurns.add(turnId);
    turnCtx.producedOutput = true;
  }
  switch (update.sessionUpdate) {
    case "agent_message_chunk": {
      const delta = update.content?.text;
      if (typeof delta === "string" && delta) host.hooks.onEvent(turnId, { type: "text.delta", delta });
      break;
    }
    case "agent_thought_chunk": {
      const delta = update.content?.text;
      if (typeof delta === "string" && delta) host.hooks.onEvent(turnId, { type: "thought.delta", delta });
      break;
    }
    case "tool_call":
    case "tool_call_update": {
      if (host.plan) host.bumpToolEvent(turnId);
      const cToolCallId = update.toolCallId ? String(update.toolCallId) : undefined;
      const cIdentity = host.cToolNameFrom(update);
      const rawInput = update.rawInput && typeof update.rawInput === "object" && Object.keys(update.rawInput).length > 0
        ? update.rawInput as AcpRecord
        : undefined;
      let cConfirmed = cToolCallId ? host.cToolCallIds.get(turnId) : undefined;
      let cPending = cToolCallId ? host.cToolPendingIds.get(turnId) : undefined;
      if (!cToolCallId && cIdentity) {
        const audit = host.cToolAuditCard(turnId, `c-audit:${cIdentity}`, String(update.status ?? "running"), host.cToolAuditTitle(cIdentity, "missing_id"));
        if (audit) host.hooks.onEvent(turnId, { type: "tool.upsert", tool: audit });
        break;
      }
      if (cToolCallId && !cConfirmed?.has(cToolCallId)) {
        const cIdentityForCall = cIdentity ?? cPending?.get(cToolCallId);
        if (cIdentityForCall) {
          if (rawInput) {
            if (host.cToolInputValid(cIdentityForCall, rawInput)) {
              if (!cConfirmed) {
                cConfirmed = new Set();
                host.cToolCallIds.set(turnId, cConfirmed);
              }
              cConfirmed.add(cToolCallId);
              cPending?.delete(cToolCallId);
            } else if (host.cToolShapedInput(rawInput)) {
              if (!cPending) {
                cPending = new Map();
                host.cToolPendingIds.set(turnId, cPending);
              }
              cPending.set(cToolCallId, cIdentityForCall);
            } else {
              cPending?.delete(cToolCallId);
            }
          } else {
            if (!cPending) {
              cPending = new Map();
              host.cToolPendingIds.set(turnId, cPending);
            }
            cPending.set(cToolCallId, cIdentityForCall);
          }
        } else if (rawInput) {
          cPending?.delete(cToolCallId);
        }
      }
      if (cToolCallId && cConfirmed?.has(cToolCallId)) break;
      if (cToolCallId && cPending?.has(cToolCallId)) {
        const terminalStatus = String(update.status ?? "");
        if (terminalStatus === "completed" || terminalStatus === "failed" || terminalStatus === "cancelled") {
          const identity = cPending.get(cToolCallId)!;
          cPending.delete(cToolCallId);
          const audit = host.cToolAuditCard(turnId, cToolCallId, terminalStatus, host.cToolAuditTitle(identity, "missing_params"));
          if (audit) host.hooks.onEvent(turnId, { type: "tool.upsert", tool: audit });
        }
        break;
      }
      if (update.toolCallId) {
        let cache = host.toolInputs.get(turnId);
        if (!cache) {
          cache = new Map();
          host.toolInputs.set(turnId, cache);
        }
        const id = String(update.toolCallId);
        const previous = cache.get(id);
        const mergedInput = update.rawInput && typeof update.rawInput === "object" && Object.keys(update.rawInput).length > 0
          ? update.rawInput
          : previous?.rawInput;
        if (cache.size < 200 || cache.has(id)) {
          cache.set(id, {
            rawInput: mergedInput ?? {},
            locations: update.locations ?? previous?.locations,
          });
        }
      }
      const tool = host.mergeTool(turnId, update);
      if (tool) host.hooks.onEvent(turnId, { type: "tool.upsert", tool });
      break;
    }
  }
}

export async function runAcpConfigProbe(params: {
  cwd: string;
  engineKind: string;
  model: string;
  sessionTimeoutMs: number;
  initTimeoutMs: number;
  request(method: string, payload: AcpRecord, timeoutMs: number): Promise<AcpRecord>;
  configOptions(res: AcpRecord): AcpRecord[];
  modelConfigValue(configs: AcpRecord[], configId?: string): string | undefined;
  effortsFrom(configs: AcpRecord[]): { options: EffortOption[]; current?: string } | undefined;
  delay(ms: number): Promise<void>;
}): Promise<{
  status: "ok" | "unsupported";
  efforts?: EffortOption[];
  current?: string;
  confirmedModel: string;
}> {
  const created = await params.request("session/new", { cwd: params.cwd, mcpServers: [] }, params.sessionTimeoutMs);
  const sessionId = String(created.sessionId ?? "");
  if (!sessionId) throw new Error("OpenCode 没有返回 ACP sessionId");
  let configs = params.configOptions(created);
  const modelConfig = configs.find(option => option.category === "model" || option.id === "model");
  const configId = String(modelConfig?.id ?? "model");
  const defaultGeneric = params.engineKind === "generic" && params.model === "default";
  if (params.engineKind === "generic" && !defaultGeneric && !modelConfig) {
    void params.request("session/delete", { sessionId }, 2_000).catch(() => {});
    return { status: "unsupported", confirmedModel: params.model };
  }
  if (!defaultGeneric && (params.engineKind !== "generic" || params.modelConfigValue(configs, configId) !== params.model)) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await params.request("session/set_config_option", {sessionId, configId, value: params.model}, params.initTimeoutMs);
      configs = params.configOptions(response);
      if (params.modelConfigValue(configs, configId) === params.model) break;
      if (attempt === 0) await params.delay(100);
    }
  }
  const confirmedModel = defaultGeneric ? "default" : params.modelConfigValue(configs, configId);
  if (confirmedModel !== params.model) throw new Error(`模型配置未确认：请求 ${params.model}，引擎回读 ${confirmedModel ?? "未知"}`);
  const effort = params.effortsFrom(configs);
  void params.request("session/delete", { sessionId }, 2_000).catch(() => {});
  return {
    status: effort ? "ok" : "unsupported",
    ...(effort ? { efforts: effort.options } : {}),
    ...(effort?.current ? { current: effort.current } : {}),
    confirmedModel,
  };
}
