import { writeFileSync } from "node:fs";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type {
  AcpEngineModelSpec,
  ApprovalDescriptor,
  ApprovalOption,
  CToolName,
  DaemonEvent,
  EffortOption,
} from "../../../packages/protocol/src/index.ts";
import type { AcpImageBlock } from "./attachments.ts";
import type { SanitizedExternalMcpServer } from "./ecosystem-mcp.ts";
import type { TerminateChildTreeOptions } from "./process.ts";

export type AcpRecord = Record<string, any>;
export type AcpStage = "init" | "load" | "new" | "config" | "prompt";
export type AcpFailurePhase = "before_accept" | "after_accept" | "unknown";
export type PermissionAnswerResult = "answered" | "not_found" | "mismatch" | "expired" | "send_failed";
export type PermissionBinding = { turnId?: string; toolCallId?: string; expiresAt?: number };

export type PendingRequest = {
  resolve: (value: AcpRecord) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
  child: ChildProcessWithoutNullStreams;
  generation: number;
};

export type PendingPermission = {
  rpcId: string | number;
  sessionId: string;
  turnId: string;
  toolCallId?: string;
  descriptor: ApprovalDescriptor;
  options: ApprovalOption[];
  /** C1/C2：记忆工具被拒绝时给出可解释原因，而不是显示普通用户取消。 */
  cTool?: CToolName;
  createdAt: number;
  expiresAt: number;
  timer?: ReturnType<typeof setTimeout>;
  child: ChildProcessWithoutNullStreams;
  generation: number;
};

export type TurnContext = {
  turnId: string;
  stage: AcpStage;
  child?: ChildProcessWithoutNullStreams;
  childGeneration?: number;
  sessionId?: string;
  cancelled: boolean;
  timedOut: boolean;
  failureReason?: string;
  failurePhase?: AcpFailurePhase;
  promptSubmitted: boolean;
  producedOutput: boolean;
  toolEvents: number;
  sessionRebuilt?: boolean;
  sessionLoadFailed?: boolean;
  settled: boolean;
  cancelGraceTimer?: ReturnType<typeof setTimeout>;
};

export class AcpRpcError extends Error {
  code?: unknown;
  constructor(message: string, code?: unknown) {
    super(message);
    this.name = "AcpRpcError";
    this.code = code;
  }
}

export const ACP_TIMEOUT_LIMITS = {
  init: { defaultMs: 20_000, minMs: 1, maxMs: 60_000 },
  session: { defaultMs: 60_000, minMs: 1, maxMs: 5 * 60_000 },
  prompt: { defaultMs: 30 * 60_000, minMs: 1, maxMs: 2 * 60 * 60_000 },
  cancelGrace: { defaultMs: 5_000, minMs: 1, maxMs: 30_000 },
} as const;

/** 严格解析正整数超时毫秒数；0、负数、小数、NaN、Infinity、混合字符串与超上限一律回退默认值。 */
export function parseBoundedTimeoutMs(
  raw: unknown,
  defaultMs: number,
  minMs = 1,
  maxMs = Number.MAX_SAFE_INTEGER,
): number {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && Number.isInteger(raw) && raw >= minMs && raw <= maxMs
      ? raw
      : defaultMs;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return defaultMs;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed >= minMs && parsed <= maxMs
      ? parsed
      : defaultMs;
  }
  return defaultMs;
}

export class AcpTurnError extends Error {
  phase: AcpFailurePhase;
  sessionId?: string;
  promptSubmitted: boolean;
  producedOutput: boolean;
  toolEvents: number;
  sessionRebuilt?: boolean;
  sessionLoadFailed?: boolean;

  constructor(
    message: string,
    phase: AcpFailurePhase,
    details: {
      sessionId?: string;
      promptSubmitted?: boolean;
      producedOutput?: boolean;
      toolEvents?: number;
      sessionRebuilt?: boolean;
      sessionLoadFailed?: boolean;
    } = {},
  ) {
    super(message);
    this.name = "AcpTurnError";
    this.phase = phase;
    this.sessionId = details.sessionId;
    this.promptSubmitted = details.promptSubmitted ?? false;
    this.producedOutput = details.producedOutput ?? false;
    this.toolEvents = details.toolEvents ?? 0;
    this.sessionRebuilt = details.sessionRebuilt;
    this.sessionLoadFailed = details.sessionLoadFailed;
  }
}

export type TurnResult = {
  sessionId?: string;
  stopReason: string;
  usage?: AcpRecord;
  promptSubmitted: boolean;
  producedOutput: boolean;
  toolEvents: number;
  effort?: string;
  effortConfirmed?: boolean;
  effortOptions?: EffortOption[];
  effortResetApplied?: boolean;
  sessionRebuilt?: boolean;
  sessionLoadFailed?: boolean;
  failureReason?: string;
};

export interface PermissionRequest {
  requestId: string;
  turnId: string;
  tool: string;
  summary: string;
  options: ApprovalOption[];
  toolCallId?: string;
  argsDigest?: string;
  expiresAt: number;
  operation: ApprovalDescriptor;
  workspace: string;
}

export interface AcpClientHooks {
  onEvent: (turnId: string, event: DaemonEvent) => void;
  onPermission: (request: PermissionRequest) => void;
  onExit: (error: Error) => void;
}

export interface StartTurnInput {
  turnId: string;
  sessionId?: string;
  model: string;
  prompt: string;
  identityPrompt?: string;
  recoveryPrompt?: string;
  attachments?: AcpImageBlock[];
  cwd: string;
  effort?: string;
  resetEffort?: boolean;
  onSessionReady?: (sessionId: string) => void;
  beforePrompt?: () => Promise<void>;
  /** 会话恢复失败（如会话建立于另一台执行机）时自动新建会话继续，而不是直接报错。 */
  recoverOnSessionLoadFailure?: boolean;
}

export interface AcpClientOptions {
  plan?: boolean;
  readonly?: boolean;
  cTools?: { serverName: string; entry: Record<string, unknown>; toolNames: CToolName[] };
  externalMcpServers?: SanitizedExternalMcpServer[];
  permissionTtlMs?: number;
  now?: () => number;
  initTimeoutMs?: number;
  sessionTimeoutMs?: number;
  promptTimeoutMs?: number;
  cancelGraceMs?: number;
  terminateTimeoutMs?: number;
  terminateOptions?: TerminateChildTreeOptions;
  testDisposeFailure?: string;
  ask?: {
    config: AcpRecord;
    env: Record<string, string>;
  };
  engineKind?: "opencode" | "generic";
}

export function acpText(value: unknown, limit = 8000): string | undefined {
  if (typeof value === "string") return value.slice(0, limit);
  if (value === undefined || value === null) return undefined;
  try {
    return JSON.stringify(value, null, 2).slice(0, limit);
  } catch {
    return String(value).slice(0, limit);
  }
}

export function writeUsageProbe(result: AcpRecord): void {
  const target = process.env.ASTER_ACP_USAGE_KEYS_LOG;
  if (!target) return;
  try {
    const raw = (result.usage ?? result._meta) as unknown;
    const record = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    const numeric: Record<string, number> = {};
    for (const key of Object.keys(record).sort()) {
      const value = record[key];
      if (typeof value === "number" && Number.isFinite(value)) numeric[key] = value;
    }
    writeFileSync(target, `${JSON.stringify({
      at: new Date().toISOString(),
      resultKeys: Object.keys(result).sort(),
      usageKeys: Object.keys(record).sort(),
      numericFields: numeric,
    }, null, 2)}\n`, "utf8");
  } catch {
    // 探针写入失败不影响正常对话。
  }
}

export interface TurnEffortState {
  activeSessionId: string;
  createdSession: boolean;
  effectiveEffort?: string;
  effortConfirmed: boolean;
  effortResetApplied: boolean;
  sessionRebuilt: boolean;
  effortOptions?: { options: EffortOption[]; current?: string };
}

export function buildAcpPromptBlocks(input: StartTurnInput, createdSession: boolean): AcpRecord[] {
  const promptBlocks: AcpRecord[] = [];
  const identityPrompt = typeof input.identityPrompt === "string" ? input.identityPrompt.trim() : "";
  const recoveryPrompt = typeof input.recoveryPrompt === "string" ? input.recoveryPrompt.trim() : "";
  if (createdSession && identityPrompt) promptBlocks.push({ type: "text", text: identityPrompt });
  if (createdSession && recoveryPrompt) promptBlocks.push({ type: "text", text: recoveryPrompt });
  promptBlocks.push({ type: "text", text: input.prompt });
  for (const image of input.attachments ?? []) {
    promptBlocks.push({ type: "image", mimeType: image.mimeType, data: image.data });
  }
  return promptBlocks;
}

export function buildAcpTaintedTurnError(turnCtx: TurnContext, tainted: Error): AcpTurnError {
  const message = turnCtx.failureReason && !turnCtx.failureReason.includes(tainted.message)
    ? `${turnCtx.failureReason}（${tainted.message}）`
    : tainted.message;
  const phase: AcpFailurePhase =
    turnCtx.promptSubmitted || turnCtx.producedOutput || turnCtx.toolEvents > 0 ? "unknown" : "before_accept";
  return new AcpTurnError(message, phase, {
    ...(turnCtx.sessionId ? { sessionId: turnCtx.sessionId } : {}),
    promptSubmitted: turnCtx.promptSubmitted,
    producedOutput: turnCtx.producedOutput,
    toolEvents: turnCtx.toolEvents,
    ...(turnCtx.sessionRebuilt ? { sessionRebuilt: true } : {}),
    ...(turnCtx.sessionLoadFailed ? { sessionLoadFailed: true } : {}),
  });
}

export function buildAcpTurnFailureError(turnCtx: TurnContext, error: unknown, tainted?: Error): AcpTurnError {
  if (tainted) return buildAcpTaintedTurnError(turnCtx, tainted);
  if (error instanceof AcpTurnError) {
    if (turnCtx.sessionRebuilt === true) error.sessionRebuilt = true;
    return error;
  }
  const producedOutput = turnCtx.producedOutput;
  const hasAfterPromptEvidence = turnCtx.promptSubmitted || producedOutput || turnCtx.toolEvents > 0;
  const phase: AcpFailurePhase = turnCtx.failurePhase
    ?? (error instanceof AcpRpcError
      ? (turnCtx.promptSubmitted || producedOutput ? "after_accept" : "before_accept")
      : (hasAfterPromptEvidence ? "unknown" : "before_accept"));
  const message = turnCtx.failureReason ?? (error instanceof Error ? error.message : String(error));
  return new AcpTurnError(message, phase, {
    ...(turnCtx.sessionId ? { sessionId: turnCtx.sessionId } : {}),
    promptSubmitted: turnCtx.promptSubmitted,
    producedOutput,
    toolEvents: turnCtx.toolEvents,
    ...(turnCtx.sessionRebuilt === true ? { sessionRebuilt: true } : {}),
  });
}

export function parseAcpProbeModels(created: AcpRecord, configs: AcpRecord[]): AcpEngineModelSpec[] {
  const modelConfig = configs.find((option) => option.category === "model" || option.id === "model");
  const options: AcpRecord[] = Array.isArray(modelConfig?.options)
    ? modelConfig.options.flatMap((option: AcpRecord) => Array.isArray(option?.options) ? option.options : [option])
    : [];
  const models: AcpRecord[] = Array.isArray(created.models?.availableModels) ? created.models.availableModels : [];
  const catalog = new Map<string, AcpEngineModelSpec>();
  for (const option of [...models, ...options]) {
    const id = option?.value ?? option?.modelId;
    if (typeof id !== "string" || !id.trim() || id.length > 200 || /[\r\n\0]/.test(id)) continue;
    const label = typeof option.name === "string" ? option.name.slice(0, 120) : id;
    catalog.set(id, { id, label });
  }
  return [...catalog.values()];
}
