import { startDocuments, closeDocuments } from "./document-tools.ts";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import WebSocket from "ws";
import type {
  AcpEngineInfo,
  CloudToDaemon,
  CToolName,
  DaemonToCloud,
  FailureClass,
  ModelOption,
  TurnExecutionMode,
  UsageInfo,
} from "../../../packages/protocol/src/index.ts";
import {
  API_PROTOCOLS,
  C_TOOL_NAMES,
  checkTurnCapabilityRequirements,
  computeBindingFingerprint,
  isDirectModelReference,
  isPiSupportedCTool,
  isValidCToolName,
  normalizeApiBaseUrl,
  parseAcpModelId,
  parsePiModelId,
  resolveEngineCapabilities,
} from "../../../packages/protocol/src/index.ts";
import { AcpTurnError, OpenCodeAcpClient } from "./acp.ts";
import { resolveTurnAttachments, workerHttpOrigin, type AcpImageBlock } from "./attachments.ts";
import { buildAskChildEnvironment } from "./ask.ts";
import type { VerifiedApiBinding } from "./api-authorizations.ts";
import { C_MCP_SERVER_NAME, CToolRuntime, type CToolTurnHandle } from "./c-tools.ts";
import { ASTER_FAST_MCP_SERVER_NAME, buildAsterFastMcpSpec, buildWorkspaceSnapshotBlock } from "./fast-workspace.ts";
import { externalMcpSignature, sanitizeExternalMcpServers, type SanitizedExternalMcpServer } from "./ecosystem-mcp.ts";
import { PiRpcClient, resolvePiCli } from "./pi-rpc.ts";
import { resolveLiveBoundSkillSections } from "./skill-binding.ts";
import { acquireWorkspaceLeasesWithWait, assertReadonlyWorkspaceUsable, type WorkspaceLeasePlan } from "./workspaces.ts";
import { createRoomReviewWorkspace, needsRoomReviewWorkspace } from "./room-review-workspace.ts";

const DEFAULT_TURN_LEASE_WAIT_MS = 12_000;

export interface TurnExecutionSlot {
  id: string;
  readonly: boolean;
  workspace: string;
  client: OpenCodeAcpClient;
  turns: Set<string>;
  cTools?: boolean;
  externalMcpSignature?: string;
  engineId?: string;
  launchKey?: string;
}

export interface TurnLease {
  goalId?: string;
  stepId?: string;
  attempt?: number;
  leaseEpoch?: number;
  connectionEpoch?: number;
}

export interface TurnRunnerContext {
  workspace: string;
  binary: string;
  token: string;
  cloudBaseUrl: URL;
  daemonId: string;
  plannerWorkspace: string;
  acpClientTimeouts: Record<string, number>;
  defaultModel: () => string;
  getSocket: () => WebSocket | undefined;
  isClosed: () => boolean;
  slots: Map<string, TurnExecutionSlot>;
  admittingSlots: Set<string>;
  turnSlots: Map<string, string>;
  turnSockets: Map<string, WebSocket | undefined>;
  taintedSlots: Map<string, string>;
  disposingSlots: Map<string, Promise<void>>;
  piTurns: Map<string, PiRpcClient>;
  askClients: Map<string, OpenCodeAcpClient>;
  activePlanTurns: Set<string>;
  turnLeases: Map<string, TurnLease>;
  verifiedApiBindings: () => Map<string, VerifiedApiBinding>;
  cToolRuntime: CToolRuntime;
  disposeBrowserSession?: (turnId: string, status?: "completed" | "cancelled") => Promise<void>;
  getPlannerClient: () => OpenCodeAcpClient | undefined;
  setPlannerClient: (client: OpenCodeAcpClient | undefined) => void;
  getTaintedPlannerError: () => string | undefined;
  setTaintedPlannerError: (error: string | undefined) => void;
  getDisposingPlanner: () => Promise<void> | undefined;
  leaseOf: (turnId: string | undefined) => { daemonId: string } & TurnLease;
  send: (message: DaemonToCloud) => void;
  sendOnSocket: (targetSocket: WebSocket | undefined, message: DaemonToCloud) => void;
  sendForTurn: (turnId: string, message: DaemonToCloud) => void;
  usageInfo: (value: unknown) => UsageInfo | undefined;
  modelsWithEfforts: () => ModelOption[];
  allMergedModels: () => ModelOption[];
  getAcpEngines: () => AcpEngineInfo[];
  resolveAcpEngine: (engineId: string) => { id: string; command: string; args: string[]; kind: "opencode" | "generic" } | { error: string };
  rememberEfforts: (model: string, efforts: { value: string; label: string }[], current?: string) => boolean;
  resolveScopedWorkspace: (requested: unknown, roomId?: string) => { ok: true; workspace: string; root: string } | { ok: false; error: string };
  ensureSlot: (
    id: string,
    readonly: boolean,
    scopedWorkspace: string,
    cTools?: { entry: Record<string, unknown>; toolNames: CToolName[] },
    acpEngine?: { id: string; command: string; args: string[]; kind: "opencode" | "generic" },
    externalMcpServers?: SanitizedExternalMcpServer[],
  ) => TurnExecutionSlot | { error: string };
}

function formatRefDirsPrefix(refDirs: unknown): string {
  if (!Array.isArray(refDirs) || refDirs.length === 0) return "";
  const cleaned = refDirs
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.replace(/[\r\n\0]+/g, " ").trim())
    .filter((item) => item.length > 0 && item.length <= 1000)
    .slice(0, 8);
  if (cleaned.length === 0) return "";
  return `[只读参考目录（仅供读取查阅，禁止写入或修改）]\n${cleaned.map((dir) => `- ${dir}`).join("\n")}\n\n`;
}

function imageExtFromMime(mimeType: string): string {
  if (mimeType === "image/png") return "png";
  if (mimeType === "image/jpeg") return "jpg";
  if (mimeType === "image/webp") return "webp";
  if (mimeType === "image/gif") return "gif";
  return "bin";
}

/**
 * 封装 daemon 轮次执行器：统一承载 ACP、Pi RPC 与 ask 子轮调度，
 * 与 WebSocket 连接/生命周期管理解耦。
 */

interface TurnRuntime {
  readonly ctx: TurnRunnerContext;
  readonly message: Extract<CloudToDaemon, { type: "turn.start" }>;
  readonly activeSocket: WebSocket | undefined;
  terminalSent: boolean;
  releaseLease?: () => void;
  sendTerminal(payload: DaemonToCloud): void;
  fail(error: string): void;
}

function createTurnRuntime(
  ctx: TurnRunnerContext,
  message: Extract<CloudToDaemon, { type: "turn.start" }>,
  activeSocket: WebSocket | undefined,
): TurnRuntime {
  const runtime: TurnRuntime = {
    ctx,
    message,
    activeSocket,
    terminalSent: false,
    releaseLease: undefined,
    sendTerminal(payload) {
      if (runtime.terminalSent) return;
      runtime.terminalSent = true;
      ctx.sendOnSocket(activeSocket, payload);
    },
    fail(error) {
      runtime.releaseLease?.();
      runtime.sendTerminal({
        type: "turn.end",
        turnId: message.turnId,
        status: "failed",
        error,
        failureClass: "before_accept",
        promptSubmitted: false,
        producedOutput: false,
        toolEvents: 0,
        ...ctx.leaseOf(message.turnId),
      });
      ctx.turnLeases.delete(message.turnId);
      ctx.turnSockets.delete(message.turnId);
    },
  };
  return runtime;
}

function validatePiBinding(
  ctx: TurnRunnerContext,
  message: Extract<CloudToDaemon, { type: "turn.start" }>,
): { ok: true; binding: VerifiedApiBinding; modelId: string; modelLabel?: string; maxOutputTokens?: number; contextWindow?: number; supportsVision?: boolean; normalizedBaseUrl: string } | { ok: false; error: string } {
  if (message.engine !== "pi" || !message.apiTarget) {
    return { ok: false, error: "Pi 执行缺少有效引擎目标" };
  }
  const parsedModel = parsePiModelId(message.model);
  if (!parsedModel || parsedModel.profileId !== message.apiTarget.profileId || parsedModel.modelId !== message.apiTarget.modelId) {
    return { ok: false, error: "Pi 模型标识与派发目标不一致" };
  }
  const binding = ctx.verifiedApiBindings().get(message.apiTarget.profileId);
  if (!binding || binding.configFingerprint !== message.apiTarget.configFingerprint) {
    return { ok: false, error: "本机未授权该 API 配置或配置指纹已变化" };
  }
  const modelSpec = binding.models.get(parsedModel.modelId);
  if (!modelSpec) return { ok: false, error: "目标模型不在已授权 API 模型列表中" };
  const urlCheck = normalizeApiBaseUrl(binding.normalizedBaseUrl);
  if (!urlCheck.ok || !binding.apiKey.trim()) return { ok: false, error: "本机 API 绑定无效或缺少密钥" };
  if (!(API_PROTOCOLS as readonly string[]).includes(binding.protocol)) {
    return { ok: false, error: `Pi 暂不支持该 API 协议：${binding.protocol}` };
  }
  const expected = computeBindingFingerprint({
    profileId: binding.profileId,
    scope: binding.scope,
    configFingerprint: binding.configFingerprint,
    normalizedBaseUrl: urlCheck.normalizedBaseUrl,
    protocol: binding.protocol,
    authMode: binding.authMode,
    envVarName: binding.envVarName ?? null,
  });
  if (binding.bindingFingerprint !== expected) return { ok: false, error: "本机 API 绑定指纹校验失败" };
  return {
    ok: true,
    binding,
    modelId: modelSpec.id,
    modelLabel: modelSpec.label,
    maxOutputTokens: modelSpec.maxOutputTokens,
    contextWindow: modelSpec.contextWindow,
    supportsVision: modelSpec.supportsVision === true,
    normalizedBaseUrl: urlCheck.normalizedBaseUrl,
  };
}

async function resolvePiWorkspace(
  ctx: TurnRunnerContext,
  message: Extract<CloudToDaemon, { type: "turn.start" }>,
  mode: TurnExecutionMode,
  reviewWorkspace?: string,
): Promise<{ ok: true; workspace: string } | { ok: false; error: string }> {
  const scoped = mode === "plan" || mode === "ask"
    ? { ok: true as const, workspace: ctx.plannerWorkspace, root: ctx.workspace }
    : reviewWorkspace
      ? { ok: true as const, workspace: reviewWorkspace, root: reviewWorkspace }
      : ctx.resolveScopedWorkspace(message.cwd, message.roomId);
  if (!scoped.ok || message.readonly !== true) return scoped;
  try {
    const check = await assertReadonlyWorkspaceUsable(scoped.root, scoped.workspace);
    if (!check.ok) {
      return {
        ok: false,
        error: `只读工作目录不可用（${check.code}）${check.path ? `：${check.path}` : ""}；${check.reason}，已拒绝派发`,
      };
    }
    return scoped;
  } catch (error) {
    return {
      ok: false,
      error: `只读工作目录校验异常：${error instanceof Error ? error.message : String(error)}，已拒绝派发`,
    };
  }
}

function sanitizeTempFilename(raw: string, fallback: string): string {
  const clean = raw.replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]/g, "_").replace(/^[._]+/, "").slice(0, 80);
  return clean || fallback;
}

async function buildPiPromptWithAttachments(
  ctx: TurnRunnerContext,
  message: Extract<CloudToDaemon, { type: "turn.start" }>,
): Promise<{ ok: true; effectivePrompt: string; images?: AcpImageBlock[]; attachTempDir?: string } | { ok: false; error: string }> {
  const skillLive = resolveLiveBoundSkillSections(message.boundSkills);
  const mergedRefDirs = [...new Set([...(message.refDirs ?? []), ...skillLive.refDirsToAdd])];
  const basePrompt = [
    formatRefDirsPrefix(mergedRefDirs.length > 0 ? mergedRefDirs : undefined),
    skillLive.extraPromptBlock ? `${skillLive.extraPromptBlock}\n\n` : "",
    message.prompt,
  ].join("");
  if (!Array.isArray(message.attachments) || message.attachments.length === 0) {
    return { ok: true, effectivePrompt: basePrompt };
  }
  const resolved = await resolveTurnAttachments({
    attachments: message.attachments,
    origin: workerHttpOrigin(ctx.cloudBaseUrl),
    token: ctx.token,
    turnId: message.turnId,
    daemonId: ctx.daemonId,
  });
  if (!resolved.ok) {
    return { ok: false, error: `附件无法送进模型（${resolved.code}）：${resolved.error}` };
  }
  const sections: string[] = [];
  if (resolved.texts.length > 0) {
    sections.push(resolved.texts.map((doc) => `[用户附件: ${doc.name} (${doc.mimeType})]\n${doc.text}`).join("\n\n"));
  }
  let attachTempDir: string | undefined;
  const ensureTempDir = () => {
    if (!attachTempDir) {
      attachTempDir = mkdtempSync(join(tmpdir(), "aster-pi-attach-"));
      mkdirSync(attachTempDir, { recursive: true });
    }
    return attachTempDir;
  };
  if (resolved.files && resolved.files.length > 0) {
    const dir = ensureTempDir();
    const fileNotes = resolved.files.map((item, idx) => {
      const outPath = join(dir, `${idx + 1}-${sanitizeTempFilename(item.name, `file-${idx + 1}`)}`);
      writeFileSync(outPath, item.bytes);
      return `[用户附件原文件: ${item.name} (${item.mimeType}) 已验证并暂存于本地只读路径: ${outPath}]`;
    });
    sections.push(fileNotes.join("\n"));
  }
  if (resolved.images.length > 0) {
    const dir = ensureTempDir();
    const imgNotes = resolved.images.map((img, idx) => {
      const outPath = join(dir, `image-${idx + 1}.${imageExtFromMime(img.mimeType)}`);
      writeFileSync(outPath, Buffer.from(img.data, "base64"));
      return `[用户图片附件 #${idx + 1} (${img.mimeType}) 已验证并暂存于本地只读路径: ${outPath}]`;
    });
    sections.push(imgNotes.join("\n"));
  }
  return {
    ok: true,
    effectivePrompt: sections.length > 0 ? `${sections.join("\n\n")}\n\n${basePrompt}` : basePrompt,
    ...(resolved.images.length > 0 ? { images: resolved.images } : {}),
    ...(attachTempDir ? { attachTempDir } : {}),
  };
}

function sendPiTurnTerminal(
  ctx: TurnRunnerContext,
  message: Extract<CloudToDaemon, { type: "turn.start" }>,
  activeSocket: WebSocket | undefined,
  result: Awaited<ReturnType<PiRpcClient["run"]>> | undefined,
  failure: string | undefined,
): void {
  if (!result) {
    ctx.sendOnSocket(activeSocket, {
      type: "turn.end",
      turnId: message.turnId,
      status: "failed",
      error: failure ?? "Pi 轮次异常结束",
      failureClass: "unknown",
      promptSubmitted: false,
      producedOutput: false,
      toolEvents: 0,
      ...ctx.leaseOf(message.turnId),
    });
    return;
  }
  const status: "completed" | "failed" | "cancelled" =
    result.status === "cancelled" ? "cancelled" : result.status === "completed" ? "completed" : "failed";
  ctx.sendOnSocket(activeSocket, {
    type: "turn.end",
    turnId: message.turnId,
    status,
    ...(result.sessionId ? { sessionId: result.sessionId } : {}),
    ...(status === "failed" && result.error ? { error: result.error } : {}),
    ...(status === "failed" ? { failureClass: result.failureClass } : {}),
    ...(result.usage ? { usage: result.usage } : {}),
    ...(result.stopReason ? { stopReason: result.stopReason } : {}),
    ...(result.effort ? { effort: result.effort, effortConfirmed: result.effortConfirmed } : {}),
    promptSubmitted: result.promptSubmitted,
    producedOutput: result.producedOutput,
    toolEvents: result.toolEvents,
    ...ctx.leaseOf(message.turnId),
  });
}

function resolveTurnSlotConfiguration(
  ctx: TurnRunnerContext,
  message: Extract<CloudToDaemon, { type: "turn.start" }>,
  cToolNames: CToolName[],
  selectedAcp: ReturnType<typeof parseAcpModelId>,
  slotId: string,
  plan: boolean,
  readonly: boolean,
) {
  let acpEngineSpec: { id: string; command: string; args: string[]; kind: "opencode" | "generic" } | undefined;
  let effectiveTurnModel = message.model;
  if (selectedAcp) {
    const resolved = ctx.resolveAcpEngine(selectedAcp.engineId);
    if ("error" in resolved) return { ok: false as const, error: resolved.error };
    acpEngineSpec = resolved;
    effectiveTurnModel = selectedAcp.modelId;
  }
  const externalMcp = !plan && !readonly && !message.goalId && !message.stepId
    ? sanitizeExternalMcpServers(message.mcpServers, { reservedNames: new Set([C_MCP_SERVER_NAME]) })
    : [];
  const mcpSig = externalMcpSignature(externalMcp);
  const baseSlotId = cToolNames.length > 0
    ? `c:${message.turnId}`
    : (mcpSig ? `${slotId || "default"}:mcp:${mcpSig}` : (slotId || "default"));
  const effectiveSlotId = acpEngineSpec && acpEngineSpec.id !== "opencode"
    ? `${baseSlotId}:acp:${acpEngineSpec.id}`
    : baseSlotId;
  return { ok: true as const, acpEngineSpec, effectiveTurnModel, externalMcp, effectiveSlotId };
}

function validateTurnStartCTools(
  message: Extract<CloudToDaemon, { type: "turn.start" }>,
  plan: boolean,
  fail: (error: string) => void,
): { ok: true; cToolNames: CToolName[] } | { ok: false } {
  if (message.cTools === undefined) return { ok: true, cToolNames: [] };
  const raw = message.cTools;
  const valid = Array.isArray(raw)
    && raw.length > 0
    && raw.length <= C_TOOL_NAMES.length
    && raw.every((name) => isValidCToolName(name))
    && new Set(raw).size === raw.length;
  if (!valid) {
    fail("本机工具名单无效");
    return { ok: false };
  }
  if (plan || message.readonly === true || message.goalId || message.stepId || message.slotId !== undefined) {
    fail("规划轮、只读槽、目标步骤与显式执行槽不能启用本机工具");
    return { ok: false };
  }
  return { ok: true, cToolNames: [...raw] };
}

function recordTurnLease(ctx: TurnRunnerContext, message: Extract<CloudToDaemon, { type: "turn.start" }>): void {
  ctx.turnLeases.set(message.turnId, {
    ...(message.goalId === undefined ? {} : { goalId: message.goalId }),
    ...(message.stepId === undefined ? {} : { stepId: message.stepId }),
    ...(message.attempt === undefined ? {} : { attempt: message.attempt }),
    ...(message.leaseEpoch === undefined ? {} : { leaseEpoch: message.leaseEpoch }),
    ...(message.connectionEpoch === undefined ? {} : { connectionEpoch: message.connectionEpoch }),
  });
}

async function resolveAcpTurnPromptAndWorkspace(
  ctx: TurnRunnerContext,
  message: Extract<CloudToDaemon, { type: "turn.start" }>,
  scopedWorkspace: string,
  workspaceRoot: string,
  readonly: boolean,
  cHandle: CToolTurnHandle | undefined,
  fail: (error: string) => void,
): Promise<{ ok: true; effectivePrompt: string; attachmentBlocks: AcpImageBlock[] } | { ok: false }> {
  let attachmentBlocks: AcpImageBlock[] = [];
  const skillLive = resolveLiveBoundSkillSections(message.boundSkills);
  const mergedRefDirs = [...new Set([...(message.refDirs ?? []), ...skillLive.refDirsToAdd])];
  const snapshotBlock = !message.goalId && !message.stepId ? buildWorkspaceSnapshotBlock(scopedWorkspace, readonly) : "";
  let effectivePrompt = [
    snapshotBlock ? `${snapshotBlock}\n\n` : "",
    formatRefDirsPrefix(mergedRefDirs.length > 0 ? mergedRefDirs : undefined),
    skillLive.extraPromptBlock ? `${skillLive.extraPromptBlock}\n\n` : "",
    message.prompt,
  ].join("");
  if (Array.isArray(message.attachments) && message.attachments.length > 0) {
    const resolved = await resolveTurnAttachments({
      attachments: message.attachments,
      origin: workerHttpOrigin(ctx.cloudBaseUrl),
      token: ctx.token,
      turnId: message.turnId,
      daemonId: ctx.daemonId,
    });
    if (!resolved.ok) {
      cHandle?.revoke("attachment_unavailable");
      fail(`附件无法送进模型（${resolved.code}）：${resolved.error}`);
      return { ok: false };
    }
    attachmentBlocks = resolved.images;
    if (resolved.texts.length > 0) {
      const docContext = resolved.texts.map((doc) => `[用户附件: ${doc.name} (${doc.mimeType})]\n${doc.text}`).join("\n\n");
      effectivePrompt = `${docContext}\n\n${effectivePrompt}`;
    }
  }
  if (readonly) {
    try {
      const check = await assertReadonlyWorkspaceUsable(workspaceRoot, scopedWorkspace);
      if (!check.ok) {
        fail(`只读工作目录不可用（${check.code}）${check.path ? `：${check.path}` : ""}；${check.reason}，已拒绝派发`);
        return { ok: false };
      }
    } catch (error) {
      fail(`只读工作目录校验异常：${error instanceof Error ? error.message : String(error)}，已拒绝派发`);
      return { ok: false };
    }
  }
  return { ok: true, effectivePrompt, attachmentBlocks };
}

type ValidatedPiTarget = Extract<ReturnType<typeof validatePiBinding>, { ok: true }>;

function createPiClientProfile(validated: ValidatedPiTarget) {
  return {
    profileId: validated.binding.profileId,
    label: "Aster · OpenCode / API",
    protocol: validated.binding.protocol,
    baseUrl: validated.normalizedBaseUrl,
    apiKey: validated.binding.apiKey,
    modelId: validated.modelId,
    ...(validated.modelLabel ? { modelLabel: validated.modelLabel } : {}),
    ...(validated.maxOutputTokens !== undefined ? { maxOutputTokens: validated.maxOutputTokens } : {}),
    ...(validated.contextWindow !== undefined ? { contextWindow: validated.contextWindow } : {}),
    ...(validated.supportsVision ? { supportsVision: true } : {}),
  };
}

function sanitizePiExternalMcp(
  message: Extract<CloudToDaemon, { type: "turn.start" }>,
  mode: TurnExecutionMode,
  readonly: boolean,
): SanitizedExternalMcpServer[] {
  if ((mode !== "execute" && mode !== "learn") || readonly || message.goalId || message.stepId) return [];
  return sanitizeExternalMcpServers(message.mcpServers, { reservedNames: new Set([C_MCP_SERVER_NAME, ASTER_FAST_MCP_SERVER_NAME]) });
}

async function runPiClientLifecycle(params: {
  ctx: TurnRunnerContext;
  message: Extract<CloudToDaemon, { type: "turn.start" }>;
  activeSocket: WebSocket | undefined;
  validated: ValidatedPiTarget;
  workspace: string;
  effectivePrompt: string;
  images?: AcpImageBlock[];
  mode: TurnExecutionMode;
  readonly: boolean;
  attachTempDir?: string;
  lease: { lease: { retain(reason: string): void; release(): void } };
}): Promise<void> {
  const { ctx, message, activeSocket, validated, workspace, effectivePrompt, images, mode, readonly, attachTempDir, lease } = params;
  let cloudLost = false;
  const externalMcp = sanitizePiExternalMcp(message, mode, readonly);
  const piCTools = (mode === "execute" || mode === "learn") && !readonly && !message.goalId && !message.stepId && message.cTools?.length
    ? message.cTools.filter(isPiSupportedCTool)
    : [];
  const piCToolsHandle = piCTools.length > 0
    ? await ctx.cToolRuntime.beginPiCToolsTurn(message.turnId, piCTools)
    : undefined;
  const asterFastMcp = (mode === "execute" || mode === "learn") ? buildAsterFastMcpSpec(workspace, readonly) : undefined;
  const client = new PiRpcClient(
    {
      turnId: message.turnId,
      prompt: effectivePrompt,
      ...(message.effort ? { effort: message.effort } : {}),
      ...(images && images.length > 0 ? { images } : {}),
      cwd: workspace,
      sessionKey: JSON.stringify([message.threadId, message.slotId, message.piContextKey]),
      mode,
      readonly,
      ...(externalMcp.length > 0 ? { externalMcpServers: externalMcp } : {}),
      ...(piCToolsHandle?.browserControlMcp ? { browserControlMcp: piCToolsHandle.browserControlMcp } : {}),
      ...(piCToolsHandle?.asterMemoryMcp ? { asterMemoryMcp: piCToolsHandle.asterMemoryMcp } : {}),
      ...(asterFastMcp ? { asterFastMcp } : {}),
      profile: createPiClientProfile(validated),
    },
    {
      onEvent: (turnId, event) => ctx.sendForTurn(turnId, { type: "turn.event", turnId, event: event as never }),
      onPermission: (request) => {
        const socket = ctx.getSocket();
        const connected = !ctx.isClosed() && activeSocket !== undefined && socket === activeSocket && activeSocket.readyState === WebSocket.OPEN;
        if (!connected) {
          cloudLost = true;
          client.cancelPermission(request.requestId, "cloud_disconnected");
          return;
        }
        ctx.sendOnSocket(activeSocket, { type: "approval.request", ...request, ...ctx.leaseOf(message.turnId) });
      },
    },
  );
  piCToolsHandle?.attachSession(`pi:${client.boundSessionId}`);
  ctx.piTurns.set(message.turnId, client);
  ctx.turnSockets.set(message.turnId, activeSocket);
  let result: Awaited<ReturnType<PiRpcClient["run"]>> | undefined;
  let failure: string | undefined;
  try {
    ctx.sendOnSocket(activeSocket, { type: "turn.event", turnId: message.turnId, event: { type: "phase", phase: "accepted", at: Date.now() } });
    result = await client.run();
    if (cloudLost) {
      result = {
        ...result,
        status: "failed",
        error: "需要人工审批，但本地执行端当前未连接云端（cloud_disconnected）；工具未执行",
        failureClass: "after_accept",
      };
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  } finally {
    piCToolsHandle?.revoke("pi_turn_finished");
    await ctx.disposeBrowserSession?.(message.turnId, result?.status === "cancelled" ? "cancelled" : "completed").catch(() => {});
    ctx.piTurns.delete(message.turnId);
    ctx.turnSockets.delete(message.turnId);
    ctx.turnLeases.delete(message.turnId);
    await client.dispose().catch((error) => {
      console.error(`[aster] Pi 进程树清理未确认：${error instanceof Error ? error.message : String(error)}`);
    });
    if (attachTempDir) await rm(attachTempDir, { recursive: true, force: true }).catch(() => {});
    if (client.isTainted()) lease.lease.retain(`Pi 轮次 ${message.turnId} 的进程树退出未确认，租约保留`);
    else lease.lease.release();
  }
  sendPiTurnTerminal(ctx, message, activeSocket, result, failure);
}

function rejectUnsupportedTurnEngine(
  ctx: TurnRunnerContext,
  message: Extract<CloudToDaemon, { type: "turn.start" }>,
  activeSocket: WebSocket | undefined,
): boolean {
  const unsupportedEngine = message.engine !== undefined && message.engine !== "acp" && message.engine !== "pi";
  if (!unsupportedEngine && !(isDirectModelReference(message.model) && message.engine !== "pi")) return false;
  ctx.sendOnSocket(activeSocket, {
    type: "turn.end",
    turnId: message.turnId,
    status: "failed",
    error: unsupportedEngine ? "收到已停用的执行后端，请使用 Pi 或 ACP" : "该模型需要本机 Pi 运行时执行",
    failureClass: "before_accept",
    promptSubmitted: false,
    producedOutput: false,
    toolEvents: 0,
  });
  return true;
}

function isInvalidAskTurnMessage(message: Extract<CloudToDaemon, { type: "turn.start" }>): boolean {
  return message.cTools !== undefined
    || message.readonly === true
    || message.attachments !== undefined
    || Boolean(message.goalId)
    || Boolean(message.stepId)
    || message.slotId !== undefined
    || (Array.isArray(message.mcpServers) && message.mcpServers.length > 0);
}

export function createTurnRunner(ctx: TurnRunnerContext) {
  const pendingLeaseWaits = new Map<string, AbortController>();

  async function acquireTurnLeaseWithWait(turnId: string, plans: WorkspaceLeasePlan[], timeoutMs = DEFAULT_TURN_LEASE_WAIT_MS) {
    const controller = new AbortController();
    pendingLeaseWaits.set(turnId, controller);
    try {
      return await acquireWorkspaceLeasesWithWait(plans, timeoutMs, controller.signal);
    } finally {
      pendingLeaseWaits.delete(turnId);
    }
  }

  function abortPendingLeaseWait(turnId: string): boolean {
    const controller = pendingLeaseWaits.get(turnId);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  function ensurePlannerClient(): OpenCodeAcpClient {
    const existing = ctx.getPlannerClient();
    if (existing) return existing;
    const instance = new OpenCodeAcpClient(ctx.binary, ctx.plannerWorkspace, {
      onEvent: (turnId, event) => ctx.sendForTurn(turnId, { type: "turn.event", turnId, event }),
      onPermission: () => {},
      onExit: () => {
        if (ctx.getPlannerClient() === instance && ctx.activePlanTurns.size === 0 && !instance.isTainted()) {
          ctx.setPlannerClient(undefined);
        }
      },
    }, ["acp"], { plan: true, ...ctx.acpClientTimeouts });
    ctx.setPlannerClient(instance);
    return instance;
  }

  async function runAskTurn(
    message: Extract<CloudToDaemon, { type: "turn.start" }>,
    activeSocket: WebSocket | undefined,
  ): Promise<void> {
    ctx.turnSockets.set(message.turnId, activeSocket);
    ctx.turnLeases.set(message.turnId, {
      ...(message.connectionEpoch === undefined ? {} : { connectionEpoch: message.connectionEpoch }),
    });
    let terminalSent = false;
    const sendTerminal = (payload: DaemonToCloud) => {
      if (terminalSent) return;
      terminalSent = true;
      ctx.sendOnSocket(activeSocket, payload);
    };
    const model = typeof message.model === "string" ? message.model.trim() : "";
    if (!model) {
      sendTerminal({
        type: "turn.end",
        turnId: message.turnId,
        status: "failed",
        error: "ask 子轮缺少模型",
        failureClass: "before_accept",
        promptSubmitted: false,
        producedOutput: false,
        toolEvents: 0,
        ...ctx.leaseOf(message.turnId),
      });
      ctx.turnLeases.delete(message.turnId);
      ctx.turnSockets.delete(message.turnId);
      return;
    }
    if (typeof message.prompt !== "string" || !message.prompt.trim()) {
      sendTerminal({
        type: "turn.end",
        turnId: message.turnId,
        status: "failed",
        error: "ask 子轮缺少问题文本",
        failureClass: "before_accept",
        promptSubmitted: false,
        producedOutput: false,
        toolEvents: 0,
        ...ctx.leaseOf(message.turnId),
      });
      ctx.turnLeases.delete(message.turnId);
      ctx.turnSockets.delete(message.turnId);
      return;
    }
    const environment = buildAskChildEnvironment(model);
    const askWorkspace = join(environment.root, "workspace");
    const client = new OpenCodeAcpClient(ctx.binary, askWorkspace, {
      onEvent: (turnId, event) => ctx.sendForTurn(turnId, { type: "turn.event", turnId, event }),
      onPermission: () => {},
      onExit: () => {},
    }, ["acp"], {
      ask: { config: environment.config, env: environment.env },
      ...ctx.acpClientTimeouts,
      promptTimeoutMs: 5 * 60_000,
    });
    ctx.askClients.set(message.turnId, client);
    try {
      ctx.sendOnSocket(activeSocket, { type: "turn.event", turnId: message.turnId, event: { type: "phase", phase: "accepted", at: Date.now() } });
      const result = await client.startTurn({
        turnId: message.turnId,
        model,
        prompt: message.prompt,
        cwd: askWorkspace,
      });
      const toolAttempted = result.toolEvents > 0;
      const status = toolAttempted ? "failed"
        : result.stopReason === "cancelled" ? "cancelled"
        : result.stopReason === "end_turn" ? "completed"
        : "failed";
      sendTerminal({
        type: "turn.end",
        turnId: message.turnId,
        ...(result.sessionId ? { sessionId: result.sessionId } : {}),
        status,
        ...(toolAttempted ? { error: "CHILD_TOOL_ATTEMPTED：ask 子轮出现工具事件，结果已丢弃", failureClass: "after_accept" as FailureClass } : {}),
        ...(status === "failed" && !toolAttempted ? { error: `OpenCode 停止原因：${result.stopReason}`, failureClass: "after_accept" as FailureClass } : {}),
        ...(result.usage ? { usage: ctx.usageInfo(result.usage) } : {}),
        ...(result.stopReason ? { stopReason: result.stopReason } : {}),
        promptSubmitted: result.promptSubmitted,
        producedOutput: result.producedOutput,
        toolEvents: result.toolEvents,
        ...ctx.leaseOf(message.turnId),
      });
    } catch (error) {
      const failureClass: FailureClass = error instanceof AcpTurnError ? error.phase : "unknown";
      sendTerminal({
        type: "turn.end",
        turnId: message.turnId,
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
        failureClass,
        toolEvents: error instanceof AcpTurnError ? error.toolEvents : 0,
        ...ctx.leaseOf(message.turnId),
        ...(error instanceof AcpTurnError ? {
          ...(error.sessionId ? { sessionId: error.sessionId } : {}),
          promptSubmitted: error.promptSubmitted,
          producedOutput: error.producedOutput,
        } : {}),
      });
    } finally {
      await client.dispose("ask_turn_finished").catch(() => {});
      ctx.askClients.delete(message.turnId);
      if (!client.isTainted()) await environment.cleanup();
      ctx.turnLeases.delete(message.turnId);
      ctx.turnSockets.delete(message.turnId);
    }
  }

  async function runPiTurn(
    message: Extract<CloudToDaemon, { type: "turn.start" }>,
    activeSocket: WebSocket | undefined,
    reviewWorkspace?: string,
  ): Promise<void> {
    if (ctx.piTurns.has(message.turnId)) return;
    const fail = (error: string) => {
      ctx.sendOnSocket(activeSocket, {
        type: "turn.end",
        turnId: message.turnId,
        status: "failed",
        error,
        failureClass: "before_accept",
        promptSubmitted: false,
        producedOutput: false,
        toolEvents: 0,
        ...ctx.leaseOf(message.turnId),
      });
      ctx.turnLeases.delete(message.turnId);
      ctx.turnSockets.delete(message.turnId);
    };
    recordTurnLease(ctx, message);
    const validated = validatePiBinding(ctx, message);
    if (!validated.ok) { fail(validated.error); return; }
    const piCaps = resolveEngineCapabilities({
      model: message.model,
      acpEngines: ctx.getAcpEngines(),
      catalogModel: ctx.allMergedModels().find((m) => m.id === message.model),
    });
    const mode: TurnExecutionMode = message.mode === "plan"
      ? "plan"
      : message.mode === "ask"
        ? "ask"
        : message.mode === "learn"
          ? "learn"
          : "execute";
    const readonly = message.readonly === true || mode === "plan" || mode === "ask";
    const piCapCheck = checkTurnCapabilityRequirements({
      engineCaps: piCaps,
      mode,
      readonly,
      isGoalTurn: Boolean(message.goalId || message.stepId),
      hasAttachments: Array.isArray(message.attachments) && message.attachments.length > 0,
      requestedCTools: message.cTools,
    });
    if (!piCapCheck.ok) { fail(piCapCheck.reason); return; }
    if (typeof message.prompt !== "string" || !message.prompt.trim()) { fail("Pi 轮次缺少提示词"); return; }
    const piRuntime = resolvePiCli();
    if (!piRuntime.ok) { fail(`Pi 运行时不可用：${piRuntime.error}`); return; }
    const scoped = await resolvePiWorkspace(ctx, message, mode, reviewWorkspace);
    if (!scoped.ok) { fail(scoped.error); return; }
    const promptBuild = await buildPiPromptWithAttachments(ctx, message);
    if (!promptBuild.ok) { fail(promptBuild.error); return; }
    const lease = await acquireTurnLeaseWithWait(message.turnId, [
      { target: scoped.workspace, mode: readonly ? "read" : "write", label: `Pi 轮次 ${message.turnId}` },
    ]);
    if (!lease.ok) {
      if (promptBuild.attachTempDir) await rm(promptBuild.attachTempDir, { recursive: true, force: true }).catch(() => {});
      if (lease.cancelled) {
        ctx.sendOnSocket(activeSocket, {
          type: "turn.end",
          turnId: message.turnId,
          status: "cancelled",
          promptSubmitted: false,
          producedOutput: false,
          toolEvents: 0,
          ...ctx.leaseOf(message.turnId),
        });
        ctx.turnLeases.delete(message.turnId);
        ctx.turnSockets.delete(message.turnId);
      } else {
        fail(lease.error);
      }
      return;
    }
    const snapshotBlock = (mode === "execute" || mode === "learn") && !message.goalId && !message.stepId
      ? buildWorkspaceSnapshotBlock(scoped.workspace, readonly)
      : "";
    await runPiClientLifecycle({
      ctx,
      message,
      activeSocket,
      validated,
      workspace: scoped.workspace,
      effectivePrompt: snapshotBlock ? `${snapshotBlock}\n\n${promptBuild.effectivePrompt}` : promptBuild.effectivePrompt,
      ...(promptBuild.images ? { images: promptBuild.images } : {}),
      mode,
      readonly,
      attachTempDir: promptBuild.attachTempDir,
      lease,
    });
  }

  async function runPlannerTurn(
    message: Extract<CloudToDaemon, { type: "turn.start" }>,
    activeSocket: WebSocket | undefined,
    fail: (error: string) => void,
    sendTerminal: (payload: DaemonToCloud) => void,
  ): Promise<void> {
    const taintedPlanner = ctx.getTaintedPlannerError();
    if (taintedPlanner) {
      fail(`规划执行槽异常进程未确认退出，拒绝复用：${taintedPlanner}`);
      return;
    }
    if (ctx.getDisposingPlanner() || ctx.getPlannerClient()?.isDisposing()) {
      fail("规划执行槽正在清理旧进程，拒绝并发复用");
      return;
    }
    if (ctx.activePlanTurns.size > 0 || ctx.getPlannerClient()?.isBusyOrDisposing()) {
      fail("规划执行槽正忙，拒绝并发复用");
      return;
    }
    const planner = ensurePlannerClient();
    if (planner.isTainted()) {
      const reason = planner.taintedReason() ?? "规划进程未确认退出";
      ctx.setTaintedPlannerError(reason);
      fail(`规划执行槽异常进程未确认退出，拒绝复用：${reason}`);
      return;
    }
    ctx.activePlanTurns.add(message.turnId);
    ctx.sendOnSocket(activeSocket, { type: "turn.event", turnId: message.turnId, event: { type: "phase", phase: "accepted", at: Date.now() } });
    try {
      const result = await planner.startTurn({
        turnId: message.turnId,
        model: message.model,
        prompt: message.prompt,
        cwd: ctx.plannerWorkspace,
      });
      const status = result.stopReason === "cancelled" ? "cancelled"
        : result.stopReason === "end_turn" ? "completed"
        : "failed";
      sendTerminal({
        type: "turn.end",
        turnId: message.turnId,
        ...(result.sessionId ? { sessionId: result.sessionId } : {}),
        status,
        usage: ctx.usageInfo(result.usage),
        stopReason: result.stopReason,
        promptSubmitted: result.promptSubmitted,
        producedOutput: result.producedOutput,
        toolEvents: result.toolEvents,
        ...ctx.leaseOf(message.turnId),
        ...(status === "failed" ? { error: `OpenCode 停止原因：${result.stopReason}`, failureClass: "before_accept" as FailureClass } : {}),
      });
    } catch (error) {
      if (planner.isTainted()) {
        ctx.setTaintedPlannerError(planner.taintedReason() ?? "规划进程未确认退出");
      }
      const failureClass: FailureClass = error instanceof AcpTurnError ? error.phase : "before_accept";
      sendTerminal({
        type: "turn.end",
        turnId: message.turnId,
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
        failureClass,
        toolEvents: error instanceof AcpTurnError ? error.toolEvents : 0,
        ...ctx.leaseOf(message.turnId),
        ...(error instanceof AcpTurnError ? {
          ...(error.sessionId ? { sessionId: error.sessionId } : {}),
          promptSubmitted: error.promptSubmitted,
          producedOutput: error.producedOutput,
        } : {}),
      });
    } finally {
      ctx.activePlanTurns.delete(message.turnId);
      ctx.turnLeases.delete(message.turnId);
      ctx.turnSockets.delete(message.turnId);
      if (planner.isTainted()) {
        ctx.setTaintedPlannerError(planner.taintedReason() ?? "规划进程未确认退出");
      } else if (!planner.hasChild() && ctx.getPlannerClient() === planner && ctx.activePlanTurns.size === 0) {
        ctx.setPlannerClient(undefined);
      }
    }
  }

  async function executeAcpTurn(
    activeSlot: TurnExecutionSlot,
    message: Extract<CloudToDaemon, { type: "turn.start" }>,
    effectiveTurnModel: string,
    effectivePrompt: string,
    attachmentBlocks: AcpImageBlock[],
    cHandle: CToolTurnHandle | undefined,
  ): Promise<{ terminal: DaemonToCloud; mayHaveActed: boolean }> {
    let terminal: DaemonToCloud | undefined;
    let turnMayHaveActed = false;
  try {
    const result = await activeSlot.client.startTurn({
      turnId: message.turnId,
      sessionId: message.sessionId,
      model: effectiveTurnModel,
      prompt: effectivePrompt,
      ...(typeof message.identityPrompt === "string" && message.identityPrompt.trim()
        ? { identityPrompt: message.identityPrompt }
        : {}),
      ...(typeof message.recoveryPrompt === "string" && message.recoveryPrompt.trim()
        ? { recoveryPrompt: message.recoveryPrompt }
        : {}),
      ...(attachmentBlocks.length > 0 ? { attachments: attachmentBlocks } : {}),
      cwd: activeSlot.workspace,
      ...(typeof message.effort === "string" && message.effort.trim() ? { effort: message.effort.trim() } : {}),
      ...(message.resetEffort === true ? { resetEffort: true } : {}),
      recoverOnSessionLoadFailure: true,
      ...(cHandle
        ? {
            onSessionReady: (sessionId: string) => cHandle.attachSession(sessionId),
            beforePrompt: () => cHandle.waitReady(),
          }
        : {}),
    });
    const status = result.stopReason === "cancelled" ? "cancelled"
      : result.stopReason === "end_turn" ? "completed"
      : "failed";
    turnMayHaveActed = result.promptSubmitted || result.producedOutput || result.toolEvents > 0;
    if (result.effortOptions && result.effortOptions.length > 0) {
      if (ctx.rememberEfforts(message.model, result.effortOptions, result.effort)) {
        ctx.send({
          type: "daemon.models",
          models: ctx.allMergedModels(),
          defaultModel: ctx.defaultModel(),
          acpEngines: ctx.getAcpEngines(),
        });
      }
    }
    terminal = {
      type: "turn.end",
      turnId: message.turnId,
      ...(result.sessionId ? { sessionId: result.sessionId } : {}),
      status,
      usage: ctx.usageInfo(result.usage),
      stopReason: result.stopReason,
      promptSubmitted: result.promptSubmitted,
      producedOutput: result.producedOutput,
      toolEvents: result.toolEvents,
      ...ctx.leaseOf(message.turnId),
      ...(result.effort ? { effort: result.effort } : {}),
      ...(result.effortConfirmed ? { effortConfirmed: true } : {}),
      ...(result.effortResetApplied ? { effortResetApplied: true } : {}),
      ...(result.sessionRebuilt ? { sessionRebuilt: true } : {}),
      ...(status === "failed" ? { error: `OpenCode 停止原因：${result.stopReason}`, failureClass: "after_accept" as FailureClass } : {}),
      ...(status === "cancelled" && result.failureReason ? { error: result.failureReason, failureClass: "none" as FailureClass } : {}),
    };
  } catch (error) {
    turnMayHaveActed = error instanceof AcpTurnError
      ? error.promptSubmitted || error.producedOutput || error.toolEvents > 0
      : true;
    if (activeSlot.client.isTainted()) {
      ctx.taintedSlots.set(activeSlot.id, activeSlot.client.taintedReason() ?? `执行槽 ${activeSlot.id} 进程未确认退出`);
    }
    const failureClass: FailureClass = error instanceof AcpTurnError ? error.phase : "unknown";
    terminal = {
      type: "turn.end",
      turnId: message.turnId,
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
      failureClass,
      toolEvents: error instanceof AcpTurnError ? error.toolEvents : 0,
      ...ctx.leaseOf(message.turnId),
      ...(error instanceof AcpTurnError ? {
        ...(error.sessionId ? { sessionId: error.sessionId } : {}),
        promptSubmitted: error.promptSubmitted,
        producedOutput: error.producedOutput,
        ...(error.sessionRebuilt ? { sessionRebuilt: true } : {}),
        ...(error.sessionLoadFailed ? { sessionLoadFailed: true } : {}),
      } : {}),
    };
  }
    return { terminal: terminal!, mayHaveActed: turnMayHaveActed };
  }

interface FinalizeTurnInput {
  ctx: TurnRunnerContext;
  message: Extract<CloudToDaemon, { type: "turn.start" }>;
  cHandle?: CToolTurnHandle;
  admissionKey: string;
  terminal?: DaemonToCloud;
  turnRegistered: boolean;
  slot?: TurnExecutionSlot;
  turnMayHaveActed: boolean;
  lease: { lease: { retain(reason: string): void } };
  releaseLease: () => void;
  discardSlot: boolean;
}

  async function finalizeTurn(input: FinalizeTurnInput): Promise<DaemonToCloud | undefined> {
    const { ctx, message, cHandle, admissionKey, turnRegistered, slot, turnMayHaveActed, lease, releaseLease } = input;
    let terminal = input.terminal;
    if (cHandle) {
      cHandle.revoke(terminal?.type === "turn.end" ? `turn_${terminal.status}` : "turn_finished");
      ctx.cToolRuntime.revoke(message.turnId, terminal?.type === "turn.end" ? `turn_${terminal.status}` : "turn_finished");
    }
    await ctx.disposeBrowserSession?.(
      message.turnId,
      terminal?.type === "turn.end" && terminal.status === "cancelled" ? "cancelled" : "completed",
    ).catch(() => {});
    ctx.admittingSlots.delete(admissionKey);
    if (!terminal && turnRegistered) {
      terminal = {
        type: "turn.end",
        turnId: message.turnId,
        status: "failed",
        error: "轮次异常结束",
        failureClass: "unknown",
        ...ctx.leaseOf(message.turnId),
      };
    }
    if (turnRegistered && slot) {
      const finishedSlot = slot;
      finishedSlot.turns.delete(message.turnId);
      ctx.turnSlots.delete(message.turnId);
      ctx.turnLeases.delete(message.turnId);
      ctx.turnSockets.delete(message.turnId);
      if (finishedSlot.client.isTainted()) {
        ctx.taintedSlots.set(finishedSlot.id, finishedSlot.client.taintedReason() ?? `执行槽 ${finishedSlot.id} 进程未确认退出`);
      } else if ((input.discardSlot || (!finishedSlot.readonly && finishedSlot.id !== "default"))
          && finishedSlot.turns.size === 0 && ctx.slots.get(finishedSlot.id) === finishedSlot) {
        ctx.slots.delete(finishedSlot.id);
        const disposePromise = finishedSlot.client.dispose().catch((error) => {
          ctx.taintedSlots.set(finishedSlot.id, error instanceof Error ? error.message : String(error));
        }).finally(() => {
          if (ctx.disposingSlots.get(finishedSlot.id) === disposePromise) ctx.disposingSlots.delete(finishedSlot.id);
        });
        ctx.disposingSlots.set(finishedSlot.id, disposePromise);
        await disposePromise;
      } else if (!finishedSlot.client.hasChild() && finishedSlot.turns.size === 0 && ctx.slots.get(finishedSlot.id) === finishedSlot) {
        ctx.slots.delete(finishedSlot.id);
      }
    }
    if (slot?.client.isDisposing()) {
      await slot.client.dispose().catch(() => {});
    }
    if (slot?.client.isTainted() && turnMayHaveActed) {
      const reason = slot.client.taintedReason() ?? "未知原因";
      console.error(`[aster] 轮次 ${message.turnId} 的进程退出未确认且可能已执行工具，保留工作目录租约：${reason}`);
      lease.lease.retain(`上一轮次 ${message.turnId} 的进程退出未确认，租约保留（需重启 daemon 才会释放）`);
    } else {
      releaseLease();
    }
    return terminal;
  }

  async function prepareTurnAdmission(
    turn: TurnRuntime,
    cToolNames: CToolName[],
    selectedAcp: ReturnType<typeof parseAcpModelId>,
    reviewWorkspace?: string,
  ) {
    const { ctx: turnCtx, message, fail } = turn;
    const plan = message.mode === "plan";
    const readonly = message.readonly === true;
    const slotId = typeof message.slotId === "string" ? message.slotId.trim() : "";
    if (message.slotId !== undefined && (typeof message.slotId !== "string" || message.slotId.length > 200)) {
      fail("执行槽标识无效");
      return;
    }
    if (readonly && !slotId) {
      fail("只读执行槽必须显式指定 slotId");
      return;
    }
    const scoped = reviewWorkspace
      ? { ok: true as const, workspace: reviewWorkspace, root: reviewWorkspace }
      : turnCtx.resolveScopedWorkspace(message.cwd, message.roomId);
    if (!scoped.ok) { fail(scoped.error); return; }
    const lease = await acquireTurnLeaseWithWait(message.turnId, [
      {
        target: scoped.workspace,
        mode: readonly ? "read" : "write",
        label: `${readonly ? "只读" : "写入"}轮次 ${message.turnId}（槽 ${slotId || "default"}）`,
      },
    ]);
    if (!lease.ok) {
      if (lease.cancelled) {
        turn.sendTerminal({
          type: "turn.end",
          turnId: message.turnId,
          status: "cancelled",
          promptSubmitted: false,
          producedOutput: false,
          toolEvents: 0,
          ...turnCtx.leaseOf(message.turnId),
        });
        turnCtx.turnLeases.delete(message.turnId);
        turnCtx.turnSockets.delete(message.turnId);
      } else {
        fail(lease.error);
      }
      return;
    }
    let leaseReleased = false;
    const releaseLease = () => {
      if (leaseReleased) return;
      leaseReleased = true;
      lease.lease.release();
    };
    turn.releaseLease = releaseLease;

    const roomSlot = message.roomId
      ? `${slotId || `room:${message.threadId}`}:${createHash("sha256").update(scoped.workspace).digest("hex").slice(0, 24)}`
      : slotId;
    const slotConfig = resolveTurnSlotConfiguration(turnCtx, message, cToolNames, selectedAcp, roomSlot, plan, readonly);
    if (!slotConfig.ok) { fail(slotConfig.error); releaseLease(); return; }
    let cHandle: CToolTurnHandle | undefined;
    if (cToolNames.length > 0) {
      try {
        cHandle = await turnCtx.cToolRuntime.beginTurn(
          message.turnId,
          cToolNames,
          slotConfig.acpEngineSpec?.kind === "generic" ? { allowBoundSessionFallback: true, deferReady: true } : undefined,
        );
      } catch (error) {
        fail(`本机工具通道启动失败：${error instanceof Error ? error.message : String(error)}`);
        releaseLease();
        return;
      }
    }
    const admissionKey = slotConfig.effectiveSlotId;
    const pendingDispose = turnCtx.disposingSlots.get(admissionKey);
    if (pendingDispose) await pendingDispose.catch(() => {});
    if (turnCtx.admittingSlots.has(admissionKey)) {
      cHandle?.revoke("slot_busy");
      fail(`执行槽 ${admissionKey} 正忙，拒绝并发复用同一槽`);
      releaseLease();
      return;
    }
    turnCtx.admittingSlots.add(admissionKey);
    return {
      readonly,
      slotId,
      scoped,
      lease,
      releaseLease,
      acpEngineSpec: slotConfig.acpEngineSpec,
      effectiveTurnModel: slotConfig.effectiveTurnModel,
      cHandle,
      admissionKey,
      effectiveSlotId: slotConfig.effectiveSlotId,
      externalMcp: slotConfig.externalMcp,
      discardSlot: reviewWorkspace !== undefined,
    };
  }

  async function executeAdmittedAcpTurn(
    turn: TurnRuntime,
    admission: NonNullable<Awaited<ReturnType<typeof prepareTurnAdmission>>>,
  ): Promise<void> {
    const { message, activeSocket, fail, sendTerminal } = turn;
    const { readonly, scoped, lease, releaseLease, acpEngineSpec, effectiveTurnModel, cHandle, admissionKey, effectiveSlotId, externalMcp } = admission;
    let slot: TurnExecutionSlot | undefined;
    let turnMayHaveActed = false;
    let terminal: DaemonToCloud | undefined;
    let turnRegistered = false;
    try {
      const prepared = await resolveAcpTurnPromptAndWorkspace(ctx, message, scoped.workspace, scoped.root, readonly, cHandle, fail);
      if (!prepared.ok) return;
      const ensured = ctx.ensureSlot(
        effectiveSlotId,
        readonly,
        scoped.workspace,
        cHandle ? { entry: cHandle.entry as unknown as Record<string, unknown>, toolNames: cHandle.toolNames } : undefined,
        acpEngineSpec,
        externalMcp,
      );
      if ("error" in ensured) { cHandle?.revoke("slot_unavailable"); fail(ensured.error); return; }
      slot = ensured;
      if (slot.turns.size > 0 || slot.client.isBusyOrDisposing()) {
        fail(`执行槽 ${slot.id} 正忙，拒绝并发复用同一槽`);
        return;
      }
      slot.turns.add(message.turnId);
      turnRegistered = true;
      ctx.turnSlots.set(message.turnId, slot.id);
      ctx.sendOnSocket(activeSocket, { type: "turn.event", turnId: message.turnId, event: { type: "phase", phase: "accepted", at: Date.now() } });
      const executed = await executeAcpTurn(slot, message, effectiveTurnModel, prepared.effectivePrompt, prepared.attachmentBlocks, cHandle);
      terminal = executed.terminal;
      turnMayHaveActed = executed.mayHaveActed;
    } finally {
      terminal = await finalizeTurn({ ctx, message, cHandle, admissionKey, terminal, turnRegistered, slot, turnMayHaveActed, lease, releaseLease, discardSlot: admission.discardSlot });
    }
    // A temporary review directory cannot be the working directory of a future session.
    if (admission.discardSlot && terminal?.type === "turn.end") delete terminal.sessionId;
    if (terminal) sendTerminal(terminal);
  }

  async function runTurnInWorkspace(message: Extract<CloudToDaemon, { type: "turn.start" }>, reviewWorkspace?: string): Promise<void> {
    const activeSocket = ctx.getSocket();
    if (rejectUnsupportedTurnEngine(ctx, message, activeSocket)) return;
    if (message.engine === "pi") { await runPiTurn(message, activeSocket, reviewWorkspace); return; }
    if (ctx.turnSlots.has(message.turnId) || ctx.activePlanTurns.has(message.turnId)) return;

    const plan = message.mode === "plan";
    const ask = message.mode === "ask";
    ctx.turnSockets.set(message.turnId, activeSocket);
    recordTurnLease(ctx, message);
    const turn = createTurnRuntime(ctx, message, activeSocket);
    const { sendTerminal, fail } = turn;

    const selectedAcp = parseAcpModelId(message.model);
    const engineCaps = resolveEngineCapabilities({
      model: message.model,
      acpEngines: ctx.getAcpEngines(),
      catalogModel: ctx.allMergedModels().find((m) => m.id === message.model),
    });
    const capCheck = checkTurnCapabilityRequirements({
      engineCaps,
      mode: plan ? "plan" : ask ? "ask" : message.mode === "learn" ? "learn" : "execute",
      readonly: message.readonly === true,
      isGoalTurn: Boolean(message.goalId || message.stepId),
      hasAttachments: Boolean(message.attachments?.length),
      requestedCTools: message.cTools,
    });
    if (!capCheck.ok) {
      fail(capCheck.reason);
      return;
    }
    if (ask) {
      if (isInvalidAskTurnMessage(message)) {
        fail("ask 子轮不能携带工具、附件、目标步骤、只读标记或显式执行槽");
        return;
      }
      await runAskTurn(message, activeSocket);
      return;
    }
    const cToolsCheck = validateTurnStartCTools(message, plan, fail);
    if (!cToolsCheck.ok) return;
    if (plan) { await runPlannerTurn(message, activeSocket, fail, sendTerminal); return; }

    const admission = await prepareTurnAdmission(turn, cToolsCheck.cToolNames, selectedAcp, reviewWorkspace);
    if (!admission) return;
    await executeAdmittedAcpTurn(turn, admission);
  }

  async function runTurn(message: Extract<CloudToDaemon, { type: "turn.start" }>): Promise<void> {
    if (!Array.isArray(message.cTools) || !message.cTools.some(name => typeof name === "string" && name.startsWith("document_"))) return runWithWorkspace(message);
    if (Array.isArray(message.attachments) && message.attachments.length) {
      message = { ...message, prompt: message.prompt + "\n本轮文档工具可用文件名 " + JSON.stringify(message.attachments.map(item => item?.name)) };
    }
    const owner = startDocuments(message.turnId, workerHttpOrigin(ctx.cloudBaseUrl), ctx.daemonId, ctx.token);
    try { await runWithWorkspace(message); } finally { if (owner) closeDocuments(message.turnId); }
  }

  async function runWithWorkspace(message: Extract<CloudToDaemon, { type: "turn.start" }>): Promise<void> {
    if (message.readonly !== true || !message.roomId || message.goalId || message.stepId
        || message.mode === "plan" || message.mode === "ask") return runTurnInWorkspace(message);
    const scoped = ctx.resolveScopedWorkspace(message.cwd, message.roomId);
    if (!scoped.ok || !needsRoomReviewWorkspace(scoped.workspace)) return runTurnInWorkspace(message);
    if (pendingLeaseWaits.has(message.turnId) || ctx.piTurns.has(message.turnId) || ctx.turnSlots.has(message.turnId)) return;
    const socket = ctx.getSocket();
    const controller = new AbortController();
    pendingLeaseWaits.set(message.turnId, controller);
    let workspace: string | undefined;
    try {
      const locked = await acquireWorkspaceLeasesWithWait(
        [{ target: scoped.workspace, mode: "read", label: `准备群评审源码副本 ${message.turnId}` }],
        DEFAULT_TURN_LEASE_WAIT_MS,
        controller.signal,
      );
      if (!locked.ok) throw new Error(locked.error);
      try {
        workspace = await createRoomReviewWorkspace(scoped.workspace, controller.signal);
      } finally {
        locked.lease.release();
      }
      controller.signal.throwIfAborted();
    } catch (error) {
      recordTurnLease(ctx, message);
      const runtime = createTurnRuntime(ctx, message, socket);
      if (controller.signal.aborted) {
        runtime.sendTerminal({
          type: "turn.end", turnId: message.turnId, status: "cancelled",
          promptSubmitted: false, producedOutput: false, toolEvents: 0,
          ...ctx.leaseOf(message.turnId),
        });
        ctx.turnLeases.delete(message.turnId);
      } else {
        runtime.fail(`准备群评审源码副本失败：${error instanceof Error ? error.message : String(error)}`);
      }
      if (workspace) await rm(workspace, { recursive: true, force: true }).catch(() => {});
      return;
    } finally {
      pendingLeaseWaits.delete(message.turnId);
    }
    try {
      if (ctx.getSocket() !== socket || ctx.isClosed()) return;
      const reviewNote = "当前目录是项目的只读源码副本。引用文件时请使用项目内相对路径。";
      const prompt = message.recoveryPrompt || message.prompt;
      await runTurnInWorkspace({
        ...message, sessionId: undefined, recoveryPrompt: undefined, prompt: `${reviewNote}\n\n${prompt}`,
      }, workspace);
    } finally {
      await rm(workspace, { recursive: true, force: true }).catch(() => {});
    }
  }

  return { runTurn, runAskTurn, runPiTurn, abortPendingLeaseWait };
}
