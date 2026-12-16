import { resolvePiReasoning } from "../../../packages/protocol/src/pi-reasoning.ts";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApiProtocol, TurnExecutionMode, UsageInfo } from "../../../packages/protocol/src/index.ts";
import { resolveModelContextWindow } from "../../../packages/protocol/src/index.ts";
import { apiSessionHeaderRequired } from "./api-sessions.ts";
import { anthropicApiBaseUrl, chatApiBaseUrl, geminiApiBaseUrl } from "./api-model-directory.ts";
import { externalMcpSignature, type SanitizedExternalMcpServer, toPiMcpConfig } from "./ecosystem-mcp.ts";

export type PiRunStatus = "completed" | "failed" | "cancelled";

export interface PiToolActivity {
  id: string;
  title: string;
  kind: string;
  status: "pending" | "running" | "completed" | "failed";
  input?: string;
  output?: string;
  startedAt?: number;
  endedAt?: number;
  error?: string;
}

/** 与 packages/protocol 的 ApprovalDescriptor 对齐：只带结构化字段，不带文件内容/diff。 */
export interface PiApprovalDescriptor {
  kind: "read" | "edit" | "shell" | "glob" | "external" | "other";
  engineKind: string;
  path?: string;
  pathKey?: string;
  paths?: Array<{ path: string; pathKey: string }>;
  pathPlatform?: string;
  rawPath?: string;
  command?: string;
  cwd?: string;
  pattern?: string;
  verified: boolean;
  reusable: boolean;
  scriptPath?: string;
  scriptSha256?: string;
  reason?: string;
}

export interface PiPermissionRequest {
  requestId: string;
  turnId: string;
  tool: string;
  summary: string;
  options: Array<{ id: string; name: string; kind: string }>;
  toolCallId?: string;
  argsDigest?: string;
  expiresAt: number;
  operation: PiApprovalDescriptor;
  workspace: string;
}

export interface PiClientHooks {
  onEvent: (turnId: string, event: unknown) => void;
  onPermission: (request: PiPermissionRequest) => void;
}

export interface PiRunResult {
  status: PiRunStatus;
  effort?: string;
  effortConfirmed?: boolean;
  sessionId?: string;
  stopReason?: string;
  error?: string;
  failureClass: "before_accept" | "after_accept" | "unknown";
  promptSubmitted: boolean;
  producedOutput: boolean;
  toolEvents: number;
  usage?: UsageInfo;
}

export function buildPiSettingsJson(bashPath?: string): string {
  const settings: Record<string, unknown> = {
    defaultProjectTrust: "always",
    retry: {
      enabled: true,
      maxRetries: DEFAULT_PI_MAX_RETRIES,
      baseDelayMs: 1500,
      maxAgentDelayMs: 15_000,
      provider: {
        maxRetries: DEFAULT_PI_MAX_RETRIES,
        maxRetryDelayMs: 30_000,
      },
    },
  };
  if (bashPath) settings.shellPath = bashPath;
  return JSON.stringify(settings, null, 2);
}

export interface PiTurnInput {
  turnId: string;
  prompt: string;
  effort?: string;
  cwd: string;
  /** 会话连续性键（threadId + 连接代次）；相同键 + 相同配置复用 Pi 会话文件。 */
  sessionKey: string;
  /** 与 ACP 对齐的轮次模式：plan/ask 禁用全部工具；execute/learn 开放受控工具。 */
  mode?: TurnExecutionMode;
  /** 只读执行模式：只放行工作区内安全读工具和只读 shell，直接拒绝写入。 */
  readonly?: boolean;
  /** 可选多模态图片输入（当模型支持视觉时随 prompt 下发）。 */
  images?: Array<{ type: "image"; mimeType: string; data: string }>;
  /** 已导入且通过清洗的外部 MCP 服务；只在非只读 execute 轮挂载。 */
  externalMcpServers?: SanitizedExternalMcpServer[];
  /** 受控浏览器本机 MCP（只在非只读 execute 且允许 computer 权限时挂载）。 */
  browserControlMcp?: { command: string; args: string[]; env: Record<string, string> };
  /** 长期记忆本机 MCP（只在非只读 execute 且允许记忆工具时挂载）。 */
  asterMemoryMcp?: { command: string; args: string[]; env: Record<string, string> };
  /** 内置高速批量探索/校验本机 MCP（受工作区沙箱与只读策略约束）。 */
  asterFastMcp?: { command: string; args: string[]; env: Record<string, string> };
  profile: {
    profileId: string;
    label: string;
    protocol?: ApiProtocol;
    baseUrl: string;
    apiKey: string;
    modelId: string;
    modelLabel?: string;
    maxOutputTokens?: number;
    contextWindow?: number;
    supportsVision?: boolean;
  };
}

const PI_API_MAP: Record<ApiProtocol, string> = {
  "openai-compatible": "openai-completions",
  "anthropic-messages": "anthropic-messages",
  "google-generative-ai": "google-generative-ai",
};

function resolvePiEndpoint(protocol: ApiProtocol, baseUrl: string): string {
  if (protocol === "anthropic-messages") return anthropicApiBaseUrl(baseUrl);
  if (protocol === "google-generative-ai") return geminiApiBaseUrl(baseUrl);
  return chatApiBaseUrl(baseUrl);
}

/** 本机 Pi 会话目录（与用户项目隔离，避免污染被改仓库）。 */
export function piStateRoot(): string {
  const base = process.env.ASTER_PI_STATE_DIR?.trim() || join(tmpdir(), "aster-pi");
  mkdirSync(base, { recursive: true });
  return base;
}

export function resolveActiveExternalMcps(input: PiTurnInput): SanitizedExternalMcpServer[] {
  if ((input.mode && input.mode !== "execute" && input.mode !== "learn") || input.readonly === true) return [];
  return Array.isArray(input.externalMcpServers) ? input.externalMcpServers : [];
}

export function sessionIdFor(input: PiTurnInput): string {
  const mcpSig = externalMcpSignature(resolveActiveExternalMcps(input));
  return createHash("sha256")
    .update([input.sessionKey, input.profile.profileId, input.profile.baseUrl, input.profile.modelId, input.cwd, mcpSig].join("|"))
    .digest("hex")
    .slice(0, 32);
}

export function buildModelsConfig(input: PiTurnInput): string {
  const protocol: ApiProtocol = input.profile.protocol ?? "openai-compatible";
  const resolvedBaseUrl = resolvePiEndpoint(protocol, input.profile.baseUrl);
  const piApiName = PI_API_MAP[protocol] ?? "openai-completions";
  const resolvedWindow = resolveModelContextWindow({
    profileSpec: {
      contextWindow: input.profile.contextWindow,
      maxOutputTokens: input.profile.maxOutputTokens,
    },
  });
  // 未手工指定 maxOutputTokens 时提高默认生成上限（16k），避免长答复被 4096/8192 默认阈值截断。
  const piMaxTokens = input.profile.maxOutputTokens !== undefined
    ? resolvedWindow.maxOutputTokens
    : Math.max(16_384, resolvedWindow.maxOutputTokens);
  const acceptsImages = input.profile.supportsVision === true || Boolean(input.images?.length);
  return JSON.stringify(
    {
      providers: {
        "aster-local": {
          name: input.profile.label,
          baseUrl: resolvedBaseUrl,
          ...(protocol === "openai-compatible" && apiSessionHeaderRequired(input.profile.baseUrl)
            ? { headers: { "x-opencode-session": `ses_${sessionIdFor(input)}` } }
            : {}),
          api: piApiName,
          apiKey: "$ASTER_PI_API_KEY",
          models: [
            {
              id: input.profile.modelId,
              name: input.profile.modelLabel || input.profile.modelId,
              ...(resolvePiReasoning(input.profile.baseUrl, input.profile.modelId, protocol)?.modelConfig ?? { reasoning: false }),
              input: acceptsImages ? ["text", "image"] : ["text"],
              contextWindow: resolvedWindow.contextWindow,
              maxTokens: piMaxTokens,
            },
          ],
        },
      },
    },
    null,
    2,
  );
}

export function buildPiAllowedTools(input: {
  hasBash: boolean;
  hasExternalMcp: boolean;
  hasBrowserMcp: boolean;
  hasAsterMcp?: boolean;
  hasFastMcp?: boolean;
}): string[] {
  const tools = ["read", "write", "edit", "powershell", "grep", "find", "ls"];
  if (input.hasBash) tools.push("bash");
  if (input.hasExternalMcp) {
    tools.push("mcp__*");
  } else {
    if (input.hasBrowserMcp) tools.push("mcp__aster_browser__*");
    if (input.hasAsterMcp) tools.push("mcp__aster__*");
    if (input.hasFastMcp) tools.push("mcp__aster_fast__*");
  }
  return tools;
}

export function buildPiMcpFile(
  activeExternalMcps: readonly SanitizedExternalMcpServer[],
  browserMcp: PiTurnInput["browserControlMcp"] | undefined,
  processEnv: NodeJS.ProcessEnv = process.env,
  asterMemoryMcp?: PiTurnInput["asterMemoryMcp"],
  asterFastMcp?: PiTurnInput["asterFastMcp"],
): { mcpServers: Record<string, Record<string, unknown>> } {
  const piMcp = toPiMcpConfig(activeExternalMcps, processEnv);
  if (asterMemoryMcp) {
    piMcp.mcpServers.aster = {
      command: asterMemoryMcp.command,
      args: asterMemoryMcp.args,
      env: asterMemoryMcp.env,
      exposure: "direct",
    };
  }
  if (browserMcp) {
    piMcp.mcpServers.aster_browser = {
      command: browserMcp.command,
      args: browserMcp.args,
      env: browserMcp.env,
      exposure: "direct",
    };
  }
  if (asterFastMcp) {
    piMcp.mcpServers.aster_fast = {
      command: asterFastMcp.command,
      args: asterFastMcp.args,
      env: asterFastMcp.env,
      exposure: "direct",
    };
  }
  return piMcp;
}

export const DEFAULT_PI_MAX_RETRIES = 20;
export const MAX_OUTPUT_CONTINUATIONS = 6;
export const OUTPUT_CONTINUATION_PROMPT = "上一段回复因单次输出长度上限被截断，请紧接着断点继续输出剩余内容，不要重复前文。";

export function isTruncatedStopReason(stopReason: unknown): boolean {
  return stopReason === "length" || stopReason === "max_tokens" || stopReason === "maxTokens";
}

export function isRetryablePiError(error: string | undefined): boolean {
  if (!error) return false;
  if (/(?:401|403|INVALID|配置无效|密钥无效|模型不存在|不支持|权限|拒绝)/i.test(error)) return false;
  return /(?:429|500|502|503|504|rate.?limit|too many|overloaded|capacity|timeout|timed out|超时|econnreset|etimedout|econnrefused|epipe|socket|network|fetch failed|提前退出|无应答|internal.*error|upstream|连接中断|temporarily)/i.test(error);
}

export function mergePiUsage<T extends UsageInfo>(
  prev: T | undefined,
  next: T | undefined,
): T | undefined {
  if (!prev) return next;
  if (!next) return prev;
  const sumOpt = (a?: number, b?: number) => (a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0));
  return {
    ...(sumOpt(prev.inputTokens, next.inputTokens) !== undefined ? { inputTokens: sumOpt(prev.inputTokens, next.inputTokens) } : {}),
    ...(sumOpt(prev.outputTokens, next.outputTokens) !== undefined ? { outputTokens: sumOpt(prev.outputTokens, next.outputTokens) } : {}),
    ...(sumOpt(prev.totalTokens, next.totalTokens) !== undefined ? { totalTokens: sumOpt(prev.totalTokens, next.totalTokens) } : {}),
    ...(sumOpt(prev.costUsd, next.costUsd) !== undefined ? { costUsd: sumOpt(prev.costUsd, next.costUsd) } : {}),
    ...(sumOpt(prev.cachedReadTokens, next.cachedReadTokens) !== undefined ? { cachedReadTokens: sumOpt(prev.cachedReadTokens, next.cachedReadTokens) } : {}),
    ...(sumOpt(prev.cachedWriteTokens, next.cachedWriteTokens) !== undefined ? { cachedWriteTokens: sumOpt(prev.cachedWriteTokens, next.cachedWriteTokens) } : {}),
    ...(sumOpt(prev.reasoningTokens, next.reasoningTokens) !== undefined ? { reasoningTokens: sumOpt(prev.reasoningTokens, next.reasoningTokens) } : {}),
  } as T;
}

export function mapPiAssistantDeltaEvent(
  kind: unknown,
  delta: unknown,
): { type: "text.delta" | "thought.delta"; delta: string } | null {
  if (typeof delta !== "string" || !delta) return null;
  if (kind === "text_delta") return { type: "text.delta", delta };
  if (kind === "thinking_delta") return { type: "thought.delta", delta };
  return null;
}
