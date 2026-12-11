import { hostname, tmpdir } from "node:os";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import WebSocket from "ws";
import type {
  AcpEngineInfo,
  AcpEngineInput,
  ApiProfileInfo,
  CToolName,
  CloudToDaemon,
  DaemonToCloud,
  FailureClass,
  GoalProbeSpec,
  ModelOption,
  UsageInfo,
} from "../../../packages/protocol/src/index.ts";
import {
  DEFAULT_MODEL,
  computeBindingFingerprint,
  isDirectModelReference,
  parseAcpModelId,
} from "../../../packages/protocol/src/index.ts";
import {
  buildMultiAcpModelOptions,
  mergeAcpEngineConfigs,
  probeAcpEngines,
  type LocalAcpEngineInfo,
  readAcpEngineOverrides,
} from "./acp-registry.ts";
import { normalizeProbeSpecs, probeSpecsDigest } from "../../../packages/protocol/src/index.ts";
import { WORKSPACE_ROOT_TOKEN, normalizeChangeset } from "../../../packages/protocol/src/index.ts";
import { ACP_TIMEOUT_LIMITS, OpenCodeAcpClient, parseBoundedTimeoutMs } from "./acp.ts";
import { runWaitProbe } from "./wait-probe.ts";
import {
  commitWorkspaceChanges,
  inspectWorkspaceChanges,
  revertWorkspaceFile,
  runWorkspaceCheckCommands,
} from "./changes.ts";
import { discoverLocalEcosystem } from "./ecosystem.ts";
import { listExternalSessions, readExternalSession } from "./ecosystem-sessions.ts";
import { type SanitizedExternalMcpServer } from "./ecosystem-mcp.ts";
import { C_MCP_SERVER_NAME, CToolRuntime } from "./c-tools.ts";
import { ControlledBrowserManager } from "./controlled-browser.ts";
import { TurnDsmlSanitizerRegistry } from "./dsml-guard.ts";
import { EmailChannelManager } from "./email-manager.ts";
import { FolderWatcherManager } from "./folder-watcher.ts";
import { ensureExecutionSlot } from "./execution-slots.ts";
import { createSerialQueue } from "./serial-queue.ts";
import {
  type DesktopSyncState,
  type VerifiedApiBinding,
  deriveRemoteScopeOrigin,
  grantEnvAuthorization,
  parseDesktopKeySyncPayload,
  readEnvAuthorizations,
  resolveApiBindings,
  resolveAuthFilePath,
  revokeEnvAuthorization,
} from "./api-authorizations.ts";
import { PiRpcClient } from "./pi-rpc.ts";
import {
  runApiProfileModelsRequest,
  runApiProfileTest,
  runContextCompactionRequest,
  runGoalDraftRequest,
  runMemoryDreamRequest,
  runMemoryExtractRequest,
  runRoomDecideRequest,
  type LightTaskDeps,
} from "./light-tasks.ts";
import { ApiSessionStore, resolveApiSessionsFilePath } from "./api-sessions.ts";
import { discoverModels } from "./models.ts";
import { verifyProbes } from "./verifier.ts";
import {
  acquireWorkspaceLease,
  acquireWorkspaceLeases,
  acquireWorkspaceLeasesWithWait,
  cleanupWorkspace,
  mergeWorkspaces,
  prepareWorkspace,
  retryDeferredCleanup,
  snapshotWorkspace,
  writebackWorkspace,
} from "./workspaces.ts";
import { resolveWorkspaceDirectory } from "./workspace-directory.ts";
import { authorizedRoomWorkspace } from "../../desktop/room-workspaces.mjs";
import { createTurnRunner, type TurnExecutionSlot } from "./turn-runner.ts";

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const dataDirArg = argument("data-dir");
const authFileArg = argument("auth-file");
const authFilePath = resolveAuthFilePath({ dataDir: dataDirArg, authFile: authFileArg });
const apiSessionsFilePath = resolveApiSessionsFilePath({
  ...(dataDirArg ? { dataDir: dataDirArg } : {}),
  ...(authFileArg ? { authFile: authFileArg } : {}),
  ...(argument("api-sessions-file") ? { sessionsFile: argument("api-sessions-file")! } : {}),
});
const apiSessionStore = new ApiSessionStore(apiSessionsFilePath);

function runAuthEnvCli(action: string | undefined): void {
  try {
    switch (action) {
      case "grant": {
        const profileId = argument("profile") ?? argument("profile-id") ?? "";
        const origin = argument("origin") ?? argument("cloud") ?? "";
        const workerInstanceId = argument("worker-id") ?? argument("worker-instance-id") ?? "";
        const baseUrl = argument("base-url") ?? "";
        const envVarName = argument("env-var") ?? argument("env-var-name") ?? "";
        const protocol = argument("protocol") ?? "openai-compatible";
        const record = grantEnvAuthorization(authFilePath, {
          profileId,
          origin,
          workerInstanceId,
          baseUrl,
          envVarName,
          protocol,
        });
        console.log(JSON.stringify({ ok: true, authFile: authFilePath, record }, null, 2));
        return;
      }
      case "list": {
        const authorizations = readEnvAuthorizations(authFilePath).map((record) => ({
          ...record,
          envVarPresent: typeof process.env[record.envVarName] === "string" && process.env[record.envVarName]!.trim().length > 0,
        }));
        console.log(JSON.stringify({ ok: true, authFile: authFilePath, authorizations }, null, 2));
        return;
      }
      case "revoke": {
        const profileId = argument("profile") ?? argument("profile-id") ?? "";
        const origin = argument("origin") ?? argument("cloud");
        const workerInstanceId = argument("worker-id") ?? argument("worker-instance-id");
        const result = revokeEnvAuthorization(authFilePath, { profileId, origin, workerInstanceId });
        console.log(JSON.stringify({ ok: true, authFile: authFilePath, ...result }, null, 2));
        return;
      }
      default:
        console.error("用法: aster-daemon auth-env <grant|list|revoke> [--auth-file <path>] [--data-dir <dir>] ...");
        process.exit(1);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

if (process.argv[2] === "auth-env") {
  runAuthEnvCli(process.argv[3]);
  process.exit(0);
}

const workspaceArg = resolve(argument("workspace") ?? process.env.ASTER_WORKSPACE ?? fileURLToPath(new URL("../../../workspace/", import.meta.url)));
mkdirSync(workspaceArg, { recursive: true });
// M2：授权工作区绑定 daemon 自身的真实规范路径（Windows 大小写/目录链接在此收敛），
// 与展示路径和匹配键分开；Worker 不自行规范化。
const workspace = (() => {
  try {
    return realpathSync.native(workspaceArg);
  } catch {
    return workspaceArg;
  }
})();
const binary = argument("opencode") ?? process.env.OPENCODE_BIN ?? "opencode";
const token = argument("token") ?? process.env.DAEMON_TOKEN ?? "dev-token";
const cloud = (argument("cloud") ?? process.env.CLOUD_URL ?? "ws://127.0.0.1:8787/api/daemon/connect")
  .replace(/^http/i, "ws");
const cloudBaseUrl = new URL(cloud);
cloudBaseUrl.searchParams.delete("token");
if (!["ws:", "wss:"].includes(cloudBaseUrl.protocol)) throw new Error("云端地址必须为 ws:// 或 wss://");
if (cloudBaseUrl.protocol !== "wss:" && !["localhost", "127.0.0.1", "[::1]"].includes(cloudBaseUrl.hostname)) throw new Error("远程 daemon 连接必须使用 wss://");
const expectedRemoteOrigin = deriveRemoteScopeOrigin(cloudBaseUrl);

const acpClientTimeouts = {
  initTimeoutMs: parseBoundedTimeoutMs(
    process.env.ASTER_ACP_INIT_TIMEOUT_MS,
    ACP_TIMEOUT_LIMITS.init.defaultMs,
    ACP_TIMEOUT_LIMITS.init.minMs,
    ACP_TIMEOUT_LIMITS.init.maxMs,
  ),
  sessionTimeoutMs: parseBoundedTimeoutMs(
    process.env.ASTER_ACP_SESSION_TIMEOUT_MS,
    ACP_TIMEOUT_LIMITS.session.defaultMs,
    ACP_TIMEOUT_LIMITS.session.minMs,
    ACP_TIMEOUT_LIMITS.session.maxMs,
  ),
  promptTimeoutMs: parseBoundedTimeoutMs(
    process.env.ASTER_ACP_PROMPT_TIMEOUT_MS,
    ACP_TIMEOUT_LIMITS.prompt.defaultMs,
    ACP_TIMEOUT_LIMITS.prompt.minMs,
    ACP_TIMEOUT_LIMITS.prompt.maxMs,
  ),
  cancelGraceMs: parseBoundedTimeoutMs(
    process.env.ASTER_ACP_CANCEL_GRACE_MS,
    ACP_TIMEOUT_LIMITS.cancelGrace.defaultMs,
    ACP_TIMEOUT_LIMITS.cancelGrace.minMs,
    ACP_TIMEOUT_LIMITS.cancelGrace.maxMs,
  ),
  ...(process.env.ASTER_ACP_TERMINATE_TIMEOUT_MS !== undefined
    ? {
        terminateTimeoutMs: parseBoundedTimeoutMs(
          process.env.ASTER_ACP_TERMINATE_TIMEOUT_MS,
          5_000,
          1,
          30_000,
        ),
      }
    : {}),
};

let socket: WebSocket | undefined;
let plannerClient: OpenCodeAcpClient | undefined;
/** C3：ask 子轮每轮独立进程；按 turnId 登记，取消/断线必须能找到真实 owner。 */
const askClients = new Map<string, OpenCodeAcpClient>();
let taintedPlannerError: string | undefined;
let disposingPlanner: Promise<void> | undefined;
let models: ModelOption[] = [];
let defaultModel = DEFAULT_MODEL;
let reconnectDelay = 1000;
let closed = false;
const activePlanTurns = new Set<string>();
/**
 * P2：同一连接内按槽维护独立 ACP 客户端。
 * 每个槽只跑一个活动轮；槽退出只收敛该槽自己的轮次，不触碰其他槽。
 */
type ExecutionSlot = TurnExecutionSlot;
const slots = new Map<string, ExecutionSlot>();
/** 准入阶段占位：扫描是异步的，必须在 await 前占住槽，避免两个请求同时通过 turns.size 检查。 */
const admittingSlots = new Set<string>();
const turnSlots = new Map<string, string>();
const turnSockets = new Map<string, WebSocket | undefined>();
const taintedSlots = new Map<string, string>();
const disposingSlots = new Map<string, Promise<void>>();
/** Pi RPC 轮次：同一 turnId 一个子进程；停止/审批都按 turnId 路由。 */
const piTurns = new Map<string, PiRpcClient>();
let desktopSyncState: DesktopSyncState | null = null;
let remoteApiProfilesState: { workerInstanceId: string; profiles: ApiProfileInfo[] } | null = null;
let verifiedApiBindings = new Map<string, VerifiedApiBinding>();
let lastSentApiProfilesSignature = "";

const plannerWorkspaceArg = argument("planner-workspace");
const plannerWorkspace = plannerWorkspaceArg ? resolve(plannerWorkspaceArg) : mkdtempSync(join(tmpdir(), "aster-planner-"));
const plannerWorkspaceOwned = !plannerWorkspaceArg;
mkdirSync(plannerWorkspace, { recursive: true });
const modelCache = resolve(workspace, ".aster-models.json");
const effortCacheFile = resolve(workspace, ".aster-model-efforts.json");
const acpEnginesFilePath = resolve(dataDirArg ? resolve(dataDirArg) : join(authFilePath, ".."), "acp-engines.local.json");
let acpEngines: LocalAcpEngineInfo[] = [];
let acpRefreshGeneration = 0;

function publicAcpEngines(): AcpEngineInfo[] {
  return acpEngines.map(({ command: _command, args: _args, ...info }) => info);
}
/**
 * ACP 配置探测得到的模型推理档位。键为模型 id；只保存引擎实际返回的选项，
 * 不根据模型名或供应商猜测。daemon 重启后从文件恢复。
 */
const effortCache = new Map<string, { efforts: { value: string; label: string }[]; current?: string }>();
const instanceId = crypto.randomUUID();
const DAEMON_CAPABILITIES = ["goal.verify.v1", "planner.v1", "approval.ack.v1", "goal.workspace.v1", "daemon.heartbeat.v1", "pi.rpc.v1", "workspace.validate.v1"];
/** P5：执行机稳定标识；同一标识重连只推进自己的连接代次。 */
const daemonId = (argument("id") ?? process.env.ASTER_DAEMON_ID ?? hostname() ?? "local")
  .trim().replace(/[^a-zA-Z0-9._:-]/g, "-").slice(0, 80) || "local";
/**
 * prepare 来源读租约的有界等待：既覆盖仍在运行的活跃写轮次，也覆盖“上一轮已发出结束、
 * 需要回收的写槽仍在退出确认”的窗口。只等待真实释放（轮次结束并释放租约，或需回收的
 * 写槽确认进程树退出），超时即失败关闭；与 Worker 的 15s 请求超时留出余量。
 */
const PREPARE_SOURCE_LEASE_WAIT_MS = 5_000;

/** P5：本轮绑定的目标/步骤/租约；回执原样带回，便于 Worker 做分层校验。 */type TurnLease = {
  goalId?: string;
  stepId?: string;
  attempt?: number;
  leaseEpoch?: number;
  connectionEpoch?: number;
};
const turnLeases = new Map<string, TurnLease>();

function leaseOf(turnId: string | undefined): { daemonId: string } & TurnLease {
  const lease = turnId ? turnLeases.get(turnId) : undefined;
  return { daemonId, ...(lease ?? {}) };
}

function send(message: DaemonToCloud): void {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

const dsmlSanitizers = new TurnDsmlSanitizerRegistry();

function sendOnSocket(targetSocket: WebSocket | undefined, message: DaemonToCloud): void {
  if (closed || !targetSocket || socket !== targetSocket || targetSocket.readyState !== WebSocket.OPEN) return;
  if (message.type === "turn.end") {
    dsmlSanitizers.finalizeTurnEnd(message, (out) => {
      if (!closed && socket === targetSocket && targetSocket.readyState === WebSocket.OPEN) {
        targetSocket.send(JSON.stringify(out));
      }
    });
    return;
  }
  if (message.type === "turn.event") {
    dsmlSanitizers.filterTurnEvent(message.turnId, message, (out) => {
      if (!closed && socket === targetSocket && targetSocket.readyState === WebSocket.OPEN) {
        targetSocket.send(JSON.stringify(out));
      }
    });
    return;
  }
  targetSocket.send(JSON.stringify(message));
}

function sendForTurn(turnId: string, message: DaemonToCloud): void {
  sendOnSocket(turnSockets.get(turnId), message);
}

/** C1/C2 网关需要知道本轮连接是否仍可用；返回 false 时不得把工具调用当作已派发。 */
function trySendForTurn(turnId: string, message: DaemonToCloud): boolean {
  const target = turnSockets.get(turnId);
  if (closed || !target || socket !== target || target.readyState !== WebSocket.OPEN) return false;
  try {
    target.send(JSON.stringify(message));
    return true;
  } catch {
    return false;
  }
}

const controlledBrowser = new ControlledBrowserManager({
  onSessionUpdate: (turnId, session) => {
    const payload = { type: "browser.session.update" as const, turnId, session };
    if (turnSockets.has(turnId)) sendForTurn(turnId, payload);
    else send(payload);
  },
});
const folderWatcher = new FolderWatcherManager({
  workspace,
  onTriggered: (payload) => send({ type: "routine.folder.triggered", ...payload }),
  onError: (routineId, err) => console.warn(`[aster] 目录监听异常 (${routineId}): ${err}`),
});
const emailChannels = new EmailChannelManager({
  onInbound: (payload) => send({ type: "email.inbound", ...payload }),
  onTestResult: (payload) => send({ type: "email.test.response", ...payload }),
  onSendResult: (payload) => send({ type: "email.send.result", ...payload }),
  onError: (channelId, err) => console.warn(`[aster] 邮箱通道轮询异常 (${channelId}): ${err}`),
});

/**
 * C1/C2 本机工具网关。只在启用工具的轮次创建 cap；产品默认不写事件日志，
 * 测试通过 ASTER_C_TOOLS_EVENT_LOG 获取脱敏证据。
 */
const cToolRuntime = new CToolRuntime({
  onToolCall: (turnId, message) => trySendForTurn(turnId, message),
  onToolEvent: (turnId, tool) => sendForTurn(turnId, { type: "turn.event", turnId, event: { type: "tool.upsert", tool } }),
  executeBrowserAction: (turnId, args) => controlledBrowser.executeAction(turnId, args),
  onBindingRevoked: (turnId, reason) => { void controlledBrowser.disposeSession(turnId, reason.includes("cancel") ? "cancelled" : "completed"); },
  ...(process.env.ASTER_C_TOOLS_EVENT_LOG ? { eventLog: process.env.ASTER_C_TOOLS_EVENT_LOG } : {}),
});

function reconcileApiProfiles(forceSend = false): void {
  if (!remoteApiProfilesState) return;
  const resolved = resolveApiBindings({
    workerInstanceId: remoteApiProfilesState.workerInstanceId,
    profiles: remoteApiProfilesState.profiles,
    expectedRemoteOrigin,
    desktopSync: desktopSyncState,
    authFilePath,
  });
  verifiedApiBindings = resolved.verified;
  const signature = JSON.stringify({
    workerInstanceId: remoteApiProfilesState.workerInstanceId,
    profiles: resolved.configured,
  });
  if (forceSend || signature !== lastSentApiProfilesSignature) {
    lastSentApiProfilesSignature = signature;
    send({
      type: "daemon.api_profiles",
      workerInstanceId: remoteApiProfilesState.workerInstanceId,
      profiles: resolved.configured,
    });
  }
}

function numberField(record: Record<string, unknown>, names: string[]): number | undefined {
  for (const name of names) {
    const value = record[name];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function usageInfo(value: unknown): UsageInfo | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const nested = record.usage && typeof record.usage === "object" && !Array.isArray(record.usage)
    ? record.usage as Record<string, unknown>
    : record;
  const inputTokens = numberField(nested, ["inputTokens", "input_tokens", "input", "promptTokens", "prompt_tokens"]);
  const outputTokens = numberField(nested, ["outputTokens", "output_tokens", "output", "completionTokens", "completion_tokens"]);
  const totalTokens = numberField(nested, ["totalTokens", "total_tokens", "total"]);
  const costUsd = numberField(nested, ["costUsd", "cost_usd", "cost", "totalCost", "total_cost"]);
  const cachedReadTokens = numberField(nested, ["cachedReadTokens", "cached_read_tokens", "cacheReadTokens", "cachedInputTokens", "cached_input_tokens"]);
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined && costUsd === undefined && cachedReadTokens === undefined) return undefined;
  return { ...(inputTokens !== undefined ? { inputTokens } : {}), ...(outputTokens !== undefined ? { outputTokens } : {}), ...(totalTokens !== undefined ? { totalTokens } : {}), ...(costUsd !== undefined ? { costUsd } : {}), ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}) };
}

function loadCachedModels(): void {
  if (models.length > 0) return;
  try {
    const cache = JSON.parse(readFileSync(modelCache, "utf8"));
    if (Array.isArray(cache.models) && cache.models.every((model: ModelOption) => typeof model.id === "string" && typeof model.label === "string" && typeof model.provider === "string")) {
      models = cache.models.map(({ id, label, provider, free, contextWindow, efforts, effortDefault }: ModelOption) => ({
        id, label, provider, free, contextWindow,
        ...(Array.isArray(efforts) && efforts.length > 0 ? { efforts } : {}),
        ...(effortDefault ? { effortDefault } : {}),
      }));
      defaultModel = models.some((model) => model.id === DEFAULT_MODEL) ? DEFAULT_MODEL : cache.defaultModel;
      console.log(`[aster] 预加载缓存 OpenCode 模型目录（${models.length} 个）`);
    }
  } catch { /* No usable cache; API models and background discovery continue independently. */ }
}

function loadEffortCache(): void {
  try {
    const parsed = JSON.parse(readFileSync(effortCacheFile, "utf8")) as Record<string, unknown>;
    for (const [model, value] of Object.entries(parsed)) {
      const record = value as { efforts?: unknown; current?: unknown };
      if (!record || !Array.isArray(record.efforts)) continue;
      const efforts = record.efforts.flatMap((item) => {
        const option = item as { value?: unknown; label?: unknown };
        return typeof option.value === "string" && typeof option.label === "string"
          ? [{ value: option.value, label: option.label }]
          : [];
      });
      if (efforts.length === 0) continue;
      effortCache.set(model, { efforts, ...(typeof record.current === "string" ? { current: record.current } : {}) });
    }
  } catch { /* 没有历史探测结果。 */ }
}

function saveEffortCache(): void {
  try {
    writeFileSync(effortCacheFile, JSON.stringify(Object.fromEntries(effortCache), null, 2));
  } catch (error) {
    console.error(`[aster] 推理档位缓存写入失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

/** 把已探测的档位合并进模型目录；没有探测结果不伪造 options。 */
function modelsWithEfforts(source: ModelOption[] = models): ModelOption[] {
  return source.map((model) => {
    const cached = effortCache.get(model.id);
    if (!cached) return model;
    return {
      ...model,
      efforts: cached.efforts,
      ...(cached.current ? { effortDefault: cached.current } : {}),
    };
  });
}

function rememberEfforts(model: string, efforts: { value: string; label: string }[], current?: string): boolean {
  const previous = effortCache.get(model);
  const signature = JSON.stringify({ efforts, current: current ?? null });
  if (previous && JSON.stringify({ efforts: previous.efforts, current: previous.current ?? null }) === signature) return false;
  effortCache.set(model, { efforts, ...(current ? { current } : {}) });
  saveEffortCache();
  return true;
}

function allMergedModels(): ModelOption[] {
  return [...modelsWithEfforts(), ...buildMultiAcpModelOptions(acpEngines)];
}

function resolveAcpEngine(engineId: string): { id: string; command: string; args: string[]; kind: "opencode" | "generic" } | { error: string } {
  const configs = mergeAcpEngineConfigs(readAcpEngineOverrides(acpEnginesFilePath), binary);
  const found = configs.find((item) => item.id === engineId);
  if (!found) return { error: "该 ACP 引擎未在本机注册" };
  if (!found.enabled) return { error: `ACP 引擎 ${found.name} 已被停用` };
  const probed = acpEngines.find((entry) => entry.id === engineId);
  if (found.id !== "opencode" && (!probed?.detected || probed.command !== found.command
    || JSON.stringify(probed.args) !== JSON.stringify(found.args))) {
    return { error: `ACP 引擎 ${found.name} 尚未就绪，请先探测本机配置` };
  }
  return {
    id: found.id,
    command: found.command,
    args: found.args,
    kind: found.id === "opencode" ? "opencode" : "generic",
  };
}

async function refreshAcpEngines(announce = false): Promise<void> {
  const generation = ++acpRefreshGeneration;
  const overrides = readAcpEngineOverrides(acpEnginesFilePath);
  const results = await probeAcpEngines(overrides, binary);
  const probed = await Promise.all(results.map(async (engine) => {
    if (!engine.enabled || engine.id === "opencode") return engine;
    const client = new OpenCodeAcpClient(engine.command, plannerWorkspace, {
      onEvent: () => {},
      onPermission: () => {},
      onExit: () => {},
    }, engine.args, { engineKind: "generic", initTimeoutMs: 5_000, sessionTimeoutMs: 5_000 });
    try {
      const discovered = await client.probeModels();
      const catalog = new Map([...discovered, ...(engine.models ?? [])].map((model) => [model.id, model]));
      return { ...engine, detected: true, error: undefined, ...(catalog.size ? { models: [...catalog.values()] } : {}) };
    } catch {
      return { ...engine, detected: false, error: "ACP 握手或会话初始化失败。请确认适配器已登录，并在本机检查启动命令。" };
    } finally {
      await client.dispose().catch(() => {});
    }
  }));
  if (generation !== acpRefreshGeneration) return;
  acpEngines = probed;
  if (announce) {
    send({ type: "daemon.models", models: allMergedModels(), defaultModel, acpEngines: publicAcpEngines() });
  }
}

async function refreshModels(announce = false): Promise<void> {
  try {
    const discovered = await discoverModels(binary, undefined, workspace);
    models = discovered.models;
    defaultModel = discovered.defaultModel;
    const merged = modelsWithEfforts(models);
    writeFileSync(modelCache, JSON.stringify({ models: merged, defaultModel }));
    console.log(`[aster] 已发现 ${models.length} 个 OpenCode 模型，默认 ${defaultModel}`);
    if (announce) send({ type: "daemon.models", models: allMergedModels(), defaultModel, acpEngines: publicAcpEngines() });
  } catch (error) {
    console.error(`[aster] 模型发现失败：${error instanceof Error ? error.message : String(error)}`);
    loadCachedModels();
  }
}

function resolveScopedWorkspace(requested: unknown, roomId?: string, createRoomFolder = true) {
  if (requested === undefined) return { ok: true as const, workspace, root: workspace };
  const roomWorkspace = authorizedRoomWorkspace(
    process.env.ASTER_DESKTOP_CHILD === "1" && cloudBaseUrl.protocol === "ws:" ? process.env.ASTER_DATA_DIR : undefined,
    roomId,
    requested,
  );
  if (roomWorkspace) return { ok: true as const, workspace: roomWorkspace, root: roomWorkspace };
  const checked = resolveWorkspaceDirectory(workspace, requested, { configuredRoot: workspaceArg, createRoomFolder });
  if (checked.ok) return { ...checked, root: workspace };
  if (roomId && checked.code === "WORKSPACE_ESCAPE") {
    return { ...checked, error: "请在本机桌面版为这个群重新选择工作文件夹。" };
  }
  return checked;
}

function ensureSlot(
  id: string,
  readonly: boolean,
  scopedWorkspace: string,
  cTools?: { entry: Record<string, unknown>; toolNames: CToolName[] },
  acpEngine?: { id: string; command: string; args: string[]; kind: "opencode" | "generic" },
  externalMcpServers?: SanitizedExternalMcpServer[],
): ExecutionSlot | { error: string } {
  return ensureExecutionSlot({
    id,
    readonly,
    scopedWorkspace,
    binary,
    cTools,
    acpEngine,
    externalMcpServers,
    slots,
    taintedSlots,
    disposingSlots,
    turnSockets,
    isConnected: (target) => !closed && target !== undefined && target === socket && target.readyState === WebSocket.OPEN,
    acpClientTimeouts,
    cToolRuntime,
    sendForTurn,
    leaseOf,
  });
}

function clientForTurn(turnId: string | undefined): OpenCodeAcpClient | PiRpcClient | undefined {
  if (!turnId) return undefined;
  const ask = askClients.get(turnId);
  if (ask) return ask;
  const pi = piTurns.get(turnId);
  if (pi) return pi;
  const slotId = turnSlots.get(turnId);
  return slotId ? slots.get(slotId)?.client : undefined;
}

const turnRunner = createTurnRunner({
  workspace,
  binary,
  token,
  cloudBaseUrl,
  daemonId,
  plannerWorkspace,
  acpClientTimeouts,
  defaultModel: () => defaultModel,
  getSocket: () => socket,
  isClosed: () => closed,
  slots,
  admittingSlots,
  turnSlots,
  turnSockets,
  taintedSlots,
  disposingSlots,
  piTurns,
  askClients,
  activePlanTurns,
  turnLeases,
  verifiedApiBindings: () => verifiedApiBindings,
  cToolRuntime,
  disposeBrowserSession: (turnId, status) => controlledBrowser.disposeSession(turnId, status),
  getPlannerClient: () => plannerClient,
  setPlannerClient: (client) => { plannerClient = client; },
  getTaintedPlannerError: () => taintedPlannerError,
  setTaintedPlannerError: (error) => { taintedPlannerError = error; },
  getDisposingPlanner: () => disposingPlanner,
  leaseOf,
  send,
  sendOnSocket,
  sendForTurn,
  usageInfo,
  modelsWithEfforts,
  allMergedModels,
  getAcpEngines: publicAcpEngines,
  resolveAcpEngine,
  rememberEfforts,
  resolveScopedWorkspace,
  ensureSlot,
});

async function runTurn(message: Extract<CloudToDaemon, { type: "turn.start" }>): Promise<void> {
  await turnRunner.runTurn(message);
}

/** P1：模型档位懒探测的有限期限；超时关闭探测进程并如实返回失败原因。 */
const MODEL_CONFIG_PROBE_TIMEOUT_MS = 10_000;
/** I5：探测按到达顺序排队，快速 A→B 切换不会让 B 被一句“已有探测”永久打成无档位。 */
const modelConfigProbeQueue = createSerialQueue(4);

function runModelConfigProbe(message: Extract<CloudToDaemon, { type: "model.config.request" }>): void {
  const accepted = modelConfigProbeQueue.run(() => probeModelConfig(message));
  if (!accepted) {
    send({ type: "model.config.response", requestId: message.requestId, model: message.model, status: "error", error: "模型配置探测排队已满，请稍后重试" });
  }
}

async function probeModelConfig(message: Extract<CloudToDaemon, { type: "model.config.request" }>): Promise<void> {
  const model = typeof message.model === "string" ? message.model.trim() : "";
  if (!model || model.length > 300) {
    send({ type: "model.config.response", requestId: message.requestId, model, status: "error", error: "模型标识无效" });
    return;
  }
  const multiAcp = parseAcpModelId(model);
  if (multiAcp) {
    send({
      type: "model.config.response",
      requestId: message.requestId,
      model,
      status: "unsupported",
      error: "多引擎 ACP 模型使用默认推理档位",
    });
    return;
  }
  const client = new OpenCodeAcpClient(binary, workspace, {
    onEvent: () => {},
    onPermission: () => {},
    onExit: () => {},
  }, ["acp"], { ...acpClientTimeouts });
  try {
    const outcome = await Promise.race([
      client.probeConfig(model),
      new Promise<never>((_, reject) => {
        const timer = setTimeout(() => reject(new Error(`模型配置探测超时（${MODEL_CONFIG_PROBE_TIMEOUT_MS}ms）`)), MODEL_CONFIG_PROBE_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
    if (outcome.efforts && outcome.efforts.length > 0) {
      rememberEfforts(model, outcome.efforts, outcome.current);
    }
    send({
      type: "model.config.response",
      requestId: message.requestId,
      model,
      status: outcome.status,
      ...(outcome.efforts ? { efforts: outcome.efforts } : {}),
      ...(outcome.current ? { current: outcome.current } : {}),
      confirmedModel: outcome.confirmedModel,
    });
    send({ type: "daemon.models", models: allMergedModels(), defaultModel, acpEngines: publicAcpEngines() });
  } catch (error) {
    send({
      type: "model.config.response",
      requestId: message.requestId,
      model,
      status: "error",
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    await client.dispose("模型配置探测结束").catch(() => {});
  }
}

function runVerification(message: Extract<CloudToDaemon, { type: "goal.verify.request" }>): void {
  void verifyWorkspace(message);
}

async function verifyWorkspace(message: Extract<CloudToDaemon, { type: "goal.verify.request" }>): Promise<void> {
  const scoped = resolveScopedWorkspace(message.workspace);
  if (!scoped.ok) {
    send({
      type: "goal.verify.response",
      checkId: message.checkId,
      goalId: message.goalId,
      stepId: message.stepId,
      attempt: message.attempt,
      turnId: message.turnId,
      status: "unverifiable",
      results: [],
      specsDigest: message.specsDigest ?? "",
      workspace: typeof message.workspace === "string" && message.workspace ? message.workspace : workspace,
      error: scoped.error,
    });
    return;
  }
  let specs: GoalProbeSpec[];
  try {
    specs = normalizeProbeSpecs(message.specs);
  } catch (error) {
    send({
      type: "goal.verify.response",
      checkId: message.checkId,
      goalId: message.goalId,
      stepId: message.stepId,
      attempt: message.attempt,
      turnId: message.turnId,
      status: "unverifiable",
      results: [],
      specsDigest: message.specsDigest ?? "",
      workspace: typeof message.workspace === "string" && message.workspace ? message.workspace : workspace,
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  const results = verifyProbes(scoped.workspace, specs);
  let status: "pass" | "fail" | "unverifiable" = results.some((item) => item.status === "fail")
    ? "fail"
    : results.some((item) => item.status === "unverifiable") ? "unverifiable" : "pass";
  let changeset: ReturnType<typeof normalizeChangeset> | undefined;
  let error: string | undefined;
  if (message.changeset === true && status === "pass") {
    // 写步骤验收通过后必须冻结变更集；冻结失败不能让目标误以为下游可安全合并。
    if (!message.workspace || !message.stepId) {
      status = "unverifiable";
      error = "写步骤缺少隔离工作区或步骤标识，无法冻结变更集";
    } else {
      try {
        const snapshot = await snapshotWorkspace(workspace, {
          goalId: message.goalId,
          stepId: message.stepId,
          attempt: message.attempt,
          workspace: message.workspace,
        });
        changeset = snapshot.changeset;
      } catch (snapshotError) {
        status = "unverifiable";
        error = `无法冻结变更集：${snapshotError instanceof Error ? snapshotError.message : String(snapshotError)}`;
      }
    }
  }
  send({
    type: "goal.verify.response",
    checkId: message.checkId,
    goalId: message.goalId,
    stepId: message.stepId,
    attempt: message.attempt,
    turnId: message.turnId,
    status,
    results,
    specsDigest: probeSpecsDigest(specs),
    // 回显请求授权的 workspace 令牌；实际探针使用 scoped.workspace（daemon 根内解析后的路径）。
    workspace: typeof message.workspace === "string" && message.workspace ? message.workspace : workspace,
    ...(changeset ? { changeset } : {}),
    ...(error ? { error } : {}),
  });
}

/** P3：受控工作区请求；所有路径由 daemon 再次解析，错误只返回给 Worker，不抛出到连接层。 */
async function runWorkspaceRequest(message: Extract<CloudToDaemon, { type: "goal.workspace.request" }>): Promise<void> {
  const base = {
    type: "goal.workspace.response" as const,
    requestId: message.requestId,
    action: message.action,
    goalId: message.goalId,
    ...(message.stepId === undefined ? {} : { stepId: message.stepId }),
    attempt: message.attempt,
  };

  // daemon 内部写入口也取得同一读写租约，避免绕过 readonly 轮次的互斥检查。
  const withWriteLease = async <T>(target: string, action: string, run: () => Promise<T>): Promise<T> => {
    const lease = acquireWorkspaceLease(target, "write", `${action} ${message.requestId}`);
    if (!lease.ok) throw new Error(lease.error);
    try {
      return await run();
    } finally {
      lease.lease.release();
    }
  };

  try {
    switch (message.action) {
      case "prepare": {
        if (!message.stepId) throw new Error("prepare 缺少步骤标识");
        // 全局延迟清理会删除旧工作区，必须逐目标自取写租约；若放进 prepareWorkspace，
        // 就会在调用方已持来源读租约的区间内消费队列。这里先无租约消费，再取得本轮租约。
        await retryDeferredCleanup();
        // prepare 读来源、写 daemon 托管的 .aster-workspaces：两条租约原子取得，
        // 冲突时一条都不登记；获取过程不等待，因此不存在跨请求锁顺序死锁。
        const sourceTarget = message.sourceWorkspace === undefined
          ? workspace
          : resolve(workspace, message.sourceWorkspace);
        const leases = await acquireWorkspaceLeasesWithWait([
          { target: resolve(workspace, WORKSPACE_ROOT_TOKEN), mode: "write", label: `工作区准备 ${message.requestId}` },
          // 来源取读租约：复制来源前必须排除本 daemon 的活跃写轮次，
          // 否则复制期间来源可能被改写（例如轮次中途新增链接或替换文件）。
          // 次序问题不靠 write/write 放行解决：runTurn 在本轮租约释放/保留后才发 turn.end，需要回收的
          // 写槽还要先确认进程树退出（default/readonly 长寿命槽不承诺每轮进程退出）；
          // 若 prepare 撞上活跃写轮次或“已结束、仍在退出确认”的写槽，这里做有界等待而不是放行或立刻失败。
          { target: sourceTarget, mode: "read", label: `工作区准备来源 ${message.requestId}` },
        ], PREPARE_SOURCE_LEASE_WAIT_MS);
        if (!leases.ok) throw new Error(leases.error);
        try {
          const prepared = await prepareWorkspace(workspace, {
            goalId: message.goalId,
            stepId: message.stepId!,
            attempt: message.attempt,
            ...(message.sourceWorkspace === undefined ? {} : { sourceWorkspace: message.sourceWorkspace }),
          });
          send({ ...base, status: "ok", workspace: prepared.workspace, fileCount: prepared.fileCount, error: undefined });
        } finally {
          leases.lease.release();
        }
        return;
      }
      case "snapshot": {
        if (!message.workspace || !message.stepId) throw new Error("snapshot 缺少工作区或步骤标识");
        const snapshot = await snapshotWorkspace(workspace, {
          goalId: message.goalId,
          stepId: message.stepId,
          attempt: message.attempt,
          workspace: message.workspace,
        });
        send({ ...base, status: "ok", workspace: message.workspace, changeset: snapshot.changeset });
        return;
      }
      case "merge": {
        if (!message.workspace) throw new Error("merge 缺少集成工作区");
        const merged = await withWriteLease(resolve(workspace, message.workspace), "工作区合并", () => mergeWorkspaces(workspace, {
          goalId: message.goalId,
          workspace: message.workspace!,
          changesets: Array.isArray(message.changesets) ? message.changesets : [],
        }));
        send({
          ...base,
          status: merged.conflicts.length > 0 ? "conflict" : "ok",
          workspace: message.workspace,
          changeset: merged.changeset,
          conflicts: merged.conflicts,
        });
        return;
      }
      case "writeback": {
        const writebackTarget = message.sourceWorkspace ? resolve(workspace, message.sourceWorkspace) : workspace;
        const written = await withWriteLease(writebackTarget, "工作区回写", () => writebackWorkspace(workspace, {
          goalId: message.goalId,
          ...(message.sourceWorkspace === undefined ? {} : { sourceWorkspace: message.sourceWorkspace }),
          entries: message.entries ?? [],
        }));
        send({
          ...base,
          status: written.conflicts.length > 0 ? "conflict" : "ok",
          changeset: written.changeset,
          conflicts: written.conflicts,
        });
        return;
      }
      case "cleanup": {
        if (!message.workspace) throw new Error("cleanup 缺少工作区");
        const cleanup = await withWriteLease(resolve(workspace, message.workspace), "工作区清理", async () => (
          cleanupWorkspace(workspace, message.workspace!)
        ));
        if (cleanup.invalid) {
          send({ ...base, status: "error", workspace: message.workspace, error: cleanup.error });
          return;
        }
        send({
          ...base,
          status: "ok",
          workspace: message.workspace,
          ...(cleanup.deferred ? { error: `CLEANUP_DEFERRED：${cleanup.error ?? "目录仍被占用"}` } : {}),
        });
        return;
      }
      default:
        throw new Error("未知的工作区动作");
    }
  } catch (error) {
    send({ ...base, status: "error", error: error instanceof Error ? error.message : String(error) });
  }
}

type ConnectionContext = { connectionNonce: string; socket: WebSocket };

function approvalAck(
  message: Extract<CloudToDaemon, { type: "approval.response" }>,
  context: ConnectionContext,
  status: "answered" | "expired" | "mismatch" | "not_found" | "send_failed",
  reason?: string,
): DaemonToCloud {
  return {
    type: "approval.ack",
    requestId: message.requestId,
    dispatchId: message.dispatchId ?? "",
    turnId: message.turnId ?? "",
    ...(message.toolCallId ? { toolCallId: message.toolCallId } : {}),
    generation: typeof message.generation === "number" ? message.generation : 0,
    daemonInstanceId: instanceId,
    connectionNonce: context.connectionNonce,
    ...(message.decision ? { decision: message.decision } : {}),
    status,
    ...(reason ? { reason } : {}),
  };
}

function lightTaskDeps(context: ConnectionContext): LightTaskDeps {
  return {
    verifiedApiBindings,
    remoteApiProfilesState,
    apiSessionStore,
    reply: (payload) => sendOnSocket(context.socket, payload),
  };
}

function handleCloudMessage(message: CloudToDaemon, context: ConnectionContext): void {
  switch (message.type) {
    case "api.profiles.sync":
      remoteApiProfilesState = {
        workerInstanceId: message.workerInstanceId,
        profiles: Array.isArray(message.profiles) ? message.profiles : [],
      };
      reconcileApiProfiles(true);
      break;
    case "api.profile.test":
      void runApiProfileTest(message, lightTaskDeps(context));
      break;
    case "api.profile.models.request":
      void runApiProfileModelsRequest(message, lightTaskDeps(context));
      break;
    case "turn.start":
      void runTurn(message);
      break;
    case "turn.cancel": {
      if (!message.turnId) break;
      // C1/C2：先撤权，再取消 ACP；在途工具请求立即失败，不等待引擎自然结束。
      cToolRuntime.revoke(message.turnId, "turn_cancelled");
      if (turnRunner.abortPendingLeaseWait(message.turnId)) break;
      const owner = clientForTurn(message.turnId);
      if (owner) {
        void owner.cancelTurn(message.turnId);
        break;
      }
      if (activePlanTurns.has(message.turnId)) {
        void plannerClient?.cancelTurn(message.turnId);
        break;
      }
      // B5：未知或已结束 turnId 直接忽略，绝不向所有槽广播造成 cancelled 状态泄漏。
      break;
    }
    case "turn.steer": {
      if (!message.turnId || !message.steerId) break;
      const piClient = piTurns.get(message.turnId);
      if (!piClient) {
        sendOnSocket(context.socket, {
          type: "turn.event",
          turnId: message.turnId,
          event: {
            type: "steer.status",
            steerId: message.steerId,
            status: "failed",
            error: "当前执行轮次不支持实时引导或已结束",
          },
        });
        break;
      }
      void piClient.steerTurn(message.steerId, message.text);
      break;
    }
    case "approval.response": {
      // 新协议必须完整绑定；缺字段、错类型、非法代次或期限的旧 worker/伪造包一律不碰 ACP。
      const invalidGeneration = typeof message.generation !== "number"
        || !Number.isInteger(message.generation)
        || message.generation < 1;
      const invalidExpiry = typeof message.expiresAt !== "number" || !Number.isFinite(message.expiresAt);
      const invalidToolCallId = message.toolCallId !== undefined && typeof message.toolCallId !== "string";
      const missing = typeof message.dispatchId !== "string" || !message.dispatchId
        || typeof message.turnId !== "string" || !message.turnId
        || invalidGeneration
        || typeof message.daemonInstanceId !== "string" || !message.daemonInstanceId
        || typeof message.connectionNonce !== "string" || !message.connectionNonce
        || (message.decision !== "allow" && message.decision !== "always" && message.decision !== "deny")
        || invalidToolCallId
        || invalidExpiry;
      if (missing) {
        sendOnSocket(context.socket, approvalAck(message, context, "mismatch", "missing_binding"));
        break;
      }
      if (message.daemonInstanceId !== instanceId || message.connectionNonce !== context.connectionNonce) {
        sendOnSocket(context.socket, approvalAck(message, context, "mismatch", "stale_connection"));
        break;
      }
      void (async () => {
        const owner = clientForTurn(message.turnId);
        const status = owner
          ? await owner.answerPermission(message.requestId, message.optionId, message.decision, {
              turnId: message.turnId,
              ...(message.toolCallId ? { toolCallId: message.toolCallId } : {}),
              ...(typeof message.expiresAt === "number" ? { expiresAt: message.expiresAt } : {}),
            })
          : "not_found";
        sendOnSocket(context.socket, approvalAck(message, context, status, status === "answered" ? undefined : status));
      })();
      break;
    }
    case "approval.cancel": {
      // 云端取消必须带 turnId；缺失或不匹配时忽略，绝不能因 requestId 碰撞误取消其他 turn。
      // 取消只写 cancelled，没有放行路径。
      if (typeof message.turnId !== "string" || !message.turnId) break;
      const owner = clientForTurn(message.turnId);
      if (owner) {
        owner.cancelPermission(message.requestId, message.reason ?? "cloud_cancelled", message.turnId);
      } else if (activePlanTurns.has(message.turnId)) {
        plannerClient?.cancelPermission(message.requestId, message.reason ?? "cloud_cancelled", message.turnId);
      }
      break;
    }
    case "tool.result":
      cToolRuntime.handleToolResult(message);
      break;
    case "browser.hitl.action":
      void controlledBrowser.handleHitlAction(message);
      break;
    case "browser.interact":
      void controlledBrowser.handleRemoteInput({
        turnId: message.turnId,
        threadId: message.threadId,
        input: message.input,
      }).catch((err) => {
        console.error(`[aster] browser.interact 异常: ${err instanceof Error ? err.message : String(err)}`);
      });
      break;
    case "browser.config.sync":
      void controlledBrowser.setConfig(message.config);
      break;
    case "routines.sync":
      folderWatcher.sync(message.folders);
      break;
    case "email.sync":
      emailChannels.sync(message.rules);
      break;
    case "email.test.request":
      void emailChannels.handleTestRequest(message);
      break;
    case "email.send.request":
      void emailChannels.handleSendRequest(message);
      break;
    case "goal.verify.request":
      runVerification(message);
      break;
    case "goal.workspace.request":
      void runWorkspaceRequest(message);
      break;
    case "workspace.validate.request": {
      const result = resolveScopedWorkspace(message.cwd, message.roomId, false);
      sendOnSocket(context.socket, {
        type: "workspace.validate.response",
        requestId: message.requestId,
        ...(result.ok ? { ok: true } as const : result),
      });
      break;
    }
    case "workspace.diff.request": {
      const scoped = resolveScopedWorkspace(message.cwd, message.roomId);
      const result = scoped.ok
        ? inspectWorkspaceChanges(scoped.root, scoped.workspace)
        : { cwd: workspace, isGitRepo: false, files: [], error: scoped.error };
      sendOnSocket(context.socket, {
        type: "workspace.diff.response",
        requestId: message.requestId,
        cwd: result.cwd,
        isGitRepo: result.isGitRepo,
        files: result.files,
        ...(result.commits ? { commits: result.commits } : {}),
        ...(result.error ? { error: result.error } : {}),
      });
      break;
    }
    case "workspace.revert.request": {
      const scoped = resolveScopedWorkspace(message.cwd, message.roomId);
      const result = scoped.ok
        ? revertWorkspaceFile(scoped.root, scoped.workspace, message.filePath, message.hunkPatch)
        : { ok: false, filePath: message.filePath, error: scoped.error };
      sendOnSocket(context.socket, {
        type: "workspace.revert.response",
        requestId: message.requestId,
        ok: result.ok,
        filePath: result.filePath,
        ...(result.error ? { error: result.error } : {}),
      });
      break;
    }
    case "workspace.commit.request": {
      const scoped = resolveScopedWorkspace(message.cwd, message.roomId);
      const result = scoped.ok
        ? commitWorkspaceChanges(scoped.root, scoped.workspace, message.message, message.files)
        : { ok: false, error: scoped.error };
      sendOnSocket(context.socket, {
        type: "workspace.commit.response",
        requestId: message.requestId,
        ...result,
      });
      break;
    }
    case "workspace.checks.request": {
      const scoped = resolveScopedWorkspace(message.cwd, message.roomId);
      const result = scoped.ok
        ? runWorkspaceCheckCommands(scoped.root, scoped.workspace, message.commands)
        : { cwd: workspace, ok: false, passed: false, results: [], error: scoped.error };
      sendOnSocket(context.socket, {
        type: "workspace.checks.response",
        requestId: message.requestId,
        ...result,
      });
      break;
    }
    case "external.sessions.request": {
      try {
        const sessions = listExternalSessions();
        sendOnSocket(context.socket, {
          type: "external.sessions.response",
          requestId: message.requestId,
          sessions,
        });
      } catch (error) {
        sendOnSocket(context.socket, {
          type: "external.sessions.response",
          requestId: message.requestId,
          sessions: [],
          error: error instanceof Error ? error.message : String(error),
        });
      }
      break;
    }
    case "external.session.read.request": {
      const result = readExternalSession(message.source, message.filePath);
      sendOnSocket(context.socket, {
        type: "external.session.read.response",
        requestId: message.requestId,
        ...result,
      });
      break;
    }
    case "goal.draft.request":
      void runGoalDraftRequest(message, lightTaskDeps(context));
      break;
    case "room.decide.request":
      void runRoomDecideRequest(message, lightTaskDeps(context));
      break;
    case "context.compact.request":
      void runContextCompactionRequest(message, lightTaskDeps(context));
      break;
    case "memory.extract.request":
      void runMemoryExtractRequest(message, lightTaskDeps(context));
      break;
    case "memory.dream.request":
      void runMemoryDreamRequest(message, lightTaskDeps(context));
      break;
    case "wait.probe.request": {
      const scoped = resolveScopedWorkspace(message.cwd);
      if (!scoped.ok) {
        sendOnSocket(context.socket, { type: "wait.probe.response", requestId: message.requestId, ok: false, matched: false, error: scoped.error });
        break;
      }
      void runWaitProbe(message, workspace, scoped.workspace).then((res) => {
        sendOnSocket(context.socket, { type: "wait.probe.response", requestId: message.requestId, ...res });
      });
      break;
    }
    case "ecosystem.discover.request": {
      try {
        const result = discoverLocalEcosystem({ workspaceDir: workspace });
        sendOnSocket(context.socket, {
          type: "ecosystem.discover.response",
          requestId: message.requestId,
          result,
        });
      } catch (error) {
        sendOnSocket(context.socket, {
          type: "ecosystem.discover.response",
          requestId: message.requestId,
          result: { scannedAt: Date.now(), sourcesChecked: ["claude", "codex", "cursor"], mcpServers: [], skills: [] },
          error: error instanceof Error ? error.message : String(error),
        });
      }
      break;
    }
    case "acp.engines.refresh":
      void Promise.all([refreshModels(false), refreshAcpEngines(false)]).then(() => {
        send({ type: "daemon.models", models: allMergedModels(), defaultModel, acpEngines: publicAcpEngines() });
      });
      break;
    case "models.refresh":
      void refreshModels(true);
      break;
    case "model.config.request":
      void runModelConfigProbe(message);
      break;
    case "ping":
      send({ type: "pong", at: Date.now() });
      break;
  }
}

function connect(): void {
  if (closed) return;
  const clientInstanceId = crypto.randomUUID();
  const cloudUrl = new URL(cloudBaseUrl);
  cloudUrl.searchParams.set("daemonId", daemonId);
  cloudUrl.searchParams.set("clientInstanceId", clientInstanceId);
  console.log(`[aster] 连接云端 ${cloudUrl.origin}${cloudUrl.pathname}（执行机 ${daemonId}）`);
  const ws = new WebSocket(cloudUrl, { headers: { authorization: `Bearer ${token}` } });
  let missedPongs = 0;
  const heartbeat = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) return;
    // 负载高时 pong 可能迟到；连续 3 次（45 秒）都收不到才判定连接已死，避免误杀正在输出的回合。
    if (missedPongs >= 3) { console.log("[aster] 心跳连续 3 次无响应，重建连接"); ws.terminate(); return; }
    missedPongs += 1;
    ws.ping();
    // P5：应用层心跳；Worker 用它判断执行机是否仍在，而不是替它推断进程已停止。
    send({ type: "daemon.heartbeat", at: Date.now(), activeTurns: [...turnSlots.keys(), ...activePlanTurns.keys(), ...piTurns.keys()] });
  }, 15000);
  heartbeat.unref();
  ws.on("pong", () => { missedPongs = 0; });
  socket = ws;
  const connectionNonce = crypto.randomUUID();
  ws.on("open", () => {
    if (socket !== ws) return;
    reconnectDelay = 1000;
    console.log("[aster] 云端已连接");
    send({
      type: "daemon.hello",
      deviceId: hostname(),
      daemonId,
      clientInstanceId,
      cwd: workspace,
      models: allMergedModels(),
      defaultModel,
      acpEngines: publicAcpEngines(),
      capabilities: DAEMON_CAPABILITIES,
      daemonCapabilities: {
        os: process.platform,
        platform: process.platform,
        arch: process.arch,
        toolsets: DAEMON_CAPABILITIES,
        maxSlots: 2,
      },
      instanceId,
      connectionNonce,
    });
  });
  ws.on("message", (raw) => {
    if (socket !== ws) return;
    try {
      handleCloudMessage(JSON.parse(raw.toString()) as CloudToDaemon, { connectionNonce, socket: ws });
    } catch (error) {
      console.error(`[aster] 无法处理云端消息：${error instanceof Error ? error.message : String(error)}`);
    }
  });
  ws.on("error", (error) => {
    if (socket === ws) console.error(`[aster] WebSocket 错误：${error.message}`);
  });
  ws.on("close", () => {
    clearInterval(heartbeat);
    // 旧连接的迟到 close 不得清理新连接的 client 或触发新代次恢复。
    if (socket !== ws) return;
    socket = undefined;
    console.log("[aster] 云端连接断开，停止本地 Agent 进程");
    remoteApiProfilesState = null;
    verifiedApiBindings.clear();
    lastSentApiProfilesSignature = "";
    // C1/C2：连接断开先撤权，再回收进程；迟到工具调用不能跨连接继续使用旧 cap。
    cToolRuntime.revokeAll("cloud_disconnected");
    dsmlSanitizers.clear();
    folderWatcher.disposeAll();
    emailChannels.disposeAll();
    void controlledBrowser.disposeAllSessions("cancelled");
    for (const slot of slots.values()) {
      const disposePromise = slot.client.dispose("云端连接断开").catch((error) => {
        taintedSlots.set(slot.id, error instanceof Error ? error.message : String(error));
      }).finally(() => {
        if (disposingSlots.get(slot.id) === disposePromise) disposingSlots.delete(slot.id);
      });
      disposingSlots.set(slot.id, disposePromise);
    }
    slots.clear();
    turnSlots.clear();
    const closingPlanner = plannerClient;
    plannerClient = undefined;
    if (closingPlanner) {
      const plannerDisposePromise = closingPlanner.dispose("云端连接断开").catch((error) => {
        taintedPlannerError = error instanceof Error ? error.message : String(error);
      }).finally(() => {
        if (disposingPlanner === plannerDisposePromise) disposingPlanner = undefined;
      });
      disposingPlanner = plannerDisposePromise;
    }
    activePlanTurns.clear();
    if (!closed) {
      const delay = reconnectDelay;
      reconnectDelay = Math.min(10_000, reconnectDelay * 1.7);
      setTimeout(connect, delay);
    }
  });
}

async function shutdown(): Promise<void> {
  closed = true;
  cToolRuntime.revokeAll("daemon_shutdown");
  const piClosing = Array.from(piTurns.entries()).map(async ([turnId, client]) => {
    await client.cancelTurn(turnId).catch(() => {});
  });
  await Promise.allSettled([
    ...piClosing,
    ...Array.from(disposingSlots.values()),
    ...Array.from(slots.values()).map((slot) => slot.client.dispose("进程关闭")),
    disposingPlanner ?? Promise.resolve(),
    plannerClient?.dispose("进程关闭") ?? Promise.resolve(),
  ]);
  piTurns.clear();
  slots.clear();
  turnSlots.clear();
  await cToolRuntime.close("daemon_shutdown").catch(() => {});
  folderWatcher.disposeAll();
  emailChannels.disposeAll();
  await controlledBrowser.disposeAll().catch(() => {});
  try {
    if (plannerWorkspaceOwned) {
      // 只清本进程用 mkdtemp 创建的目录，并在退出前等待删除完成。
      await rm(plannerWorkspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  } catch { /* Temp cleanup is best effort. */ }
  socket?.terminate();
  process.exit(0);
}
process.on("SIGINT", () => { void shutdown(); });
process.on("SIGTERM", () => { void shutdown(); });
const parentPort = (process as typeof process & {
  parentPort?: {
    on(event: "message", listener: (event: { data: { type?: string; stateKey?: string; workerInstanceId?: string; bindings?: unknown[] } }) => void): void;
    postMessage?(message: unknown): void;
  };
}).parentPort;
parentPort?.on("message", ({ data }) => {
  if (data?.type === "shutdown") {
    void shutdown();
    return;
  }
  if (data?.type === "api.keys.sync") {
    desktopSyncState = parseDesktopKeySyncPayload(data);
    reconcileApiProfiles(false);
  }
});
parentPort?.postMessage?.({ type: "daemon.ready" });

console.log(`[aster] 本地工作目录 ${workspace}`);
loadEffortCache();
loadCachedModels();
connect();
void refreshModels(true);
void refreshAcpEngines(true);
