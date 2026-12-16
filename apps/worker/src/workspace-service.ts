import { resolvePiReasoning } from "../../../packages/protocol/src/pi-reasoning.ts";
import { messagePage } from "./turn-queries.ts";
import {
  DEFAULT_GLOBAL_PERMISSIONS,
  DEFAULT_MODEL,
  formatPiModelId,
  normalizeBrowserConfig,
  normalizeLegacyModelId,
  parsePiModelId,
  sanitizeGlobalPermissions,
  validateLoopbackCdpUrl,
} from "../../../packages/protocol/src/index.ts";
import type {
  AcpEngineInfo,
  ApiProfileInfo,
  ApprovalGrantInfo,
  ApprovalGrantScope,
  ApprovalInfo,
  Bootstrap,
  BotInfo,
  DaemonStatus,
  EngineInfo,
  EngineUsageGroup,
  EngineUsageInfo,
  GoalInfo,
  InboxData,
  InboxSummary,
  MemoryInfo,
  MessageInfo,
  ModelOption,
  RoomInfo,
  RoutineInfo,
  SavedPlanInfo,
  ServerEvent,
  ThreadInfo,
  TurnInfo,
  TurnTraceInfo,
  UnavailableModelGroup,
  UsageInfo,
  UserSettings,
} from "../../../packages/protocol/src/index.ts";
import { asNumber, asString, jsonResponse, type Row } from "./do-utils.ts";
import { sanitizeBackupModels } from "./backup-failover.ts";
import { getUserProfile } from "./memory-dream.ts";
import { listPinnedApps } from "./pinned-apps.ts";
import { listThreadQuestions } from "./user-questions.ts";
import { redactText } from "./trace.ts";
import type { Env } from "./index.ts";

export interface WorkspaceHost {
  env: Env;
  sql: SqlStorage;
  query<T extends Row>(text: string, ...values: unknown[]): T[];
  one<T extends Row>(text: string, ...values: unknown[]): T | undefined;
  metaGet(key: string): unknown;
  metaSet(key: string, value: unknown): void;
  publish(kind: ServerEvent["kind"], payload: Record<string, unknown>, persist?: boolean): void;
  workerInstanceId(): string;
  allApiProfiles(): ApiProfileInfo[];
  apiProfile(profileId: string): ApiProfileInfo | undefined;
  onlineDaemonRows(): Row[];
  readyDaemonsForProfile(profileId: string, configFingerprint: string): Array<{ daemonId: string; connectionEpoch: number }>;
  listAcpEngines(): AcpEngineInfo[];
  daemonSupports(capability: string, daemonId?: string): boolean;
  anyOnlineDaemonSupports(capability: string): boolean;
  daemonStatus(): DaemonStatus;
  allBots(): BotInfo[];
  botById(botId: string): BotInfo | undefined;
  defaultBot(): BotInfo | undefined;
  defaultBotId(): string | undefined;
  botForThread(thread: ThreadInfo): BotInfo | undefined;
  rooms(): RoomInfo[];
  room(id: string): RoomInfo | undefined;
  threadFromRow(row: Row): ThreadInfo;
  thread(id: string): ThreadInfo | undefined;
  messages(threadId: string): MessageInfo[];
  approvals(threadId: string): ApprovalInfo[];
  allPendingApprovals(limit?: number): ApprovalInfo[];
  approvalGrants(botId?: string, roomId?: string): ApprovalGrantInfo[];
  answerApproval(
    approvalId: string,
    decision: "allow" | "always" | "deny",
    expectedVersion: number,
    grantScope?: ApprovalGrantScope,
    answerOptions?: { fullAccess?: boolean },
  ): Response;
  recordTrace(turnId: string, eventKey: string, kind: string, payload: Record<string, unknown>, allowTerminal?: boolean): void;
  turn(turnId: string): TurnInfo | undefined;
  latestTurn(threadId: string): TurnInfo | undefined;
  turns(threadId: string): TurnInfo[];
  queuedTurns(threadId: string): TurnInfo[];
  queueBlockedTurn(threadId: string): TurnInfo | undefined;
  routines(): RoutineInfo[];
  goals(threadId?: string): GoalInfo[];
  memoriesForThread(threadId: string, botId?: string): MemoryInfo[];
  memories(botId?: string, limit?: number): MemoryInfo[];
  proposedMemories(botId?: string, limit?: number): MemoryInfo[];
  traces(threadId: string): TurnTraceInfo[];
}

/**
 * 可被选中的模型：目录中的可执行条目；历史 `api:` 引用在 Profile 仍启用时保留可写。
 * `allowUnchanged` 用于编辑既有引用（改名/改提示词）时不因历史绑定被迫换模型。
 */
export function isSelectableModel(host: WorkspaceHost, modelId: string, allowUnchanged?: string): boolean {
  if (allowUnchanged && allowUnchanged === modelId) return true;
  const normalized = normalizeLegacyModelId(modelId);
  if (engine(host).models.some((model) => (model.id === modelId || model.id === normalized) && model.executable !== false)) return true;
  const parsed = parsePiModelId(normalized);
  if (!parsed) return false;
  const profile = host.apiProfile(parsed.profileId);
  return Boolean(profile?.enabled && profile.models.some((spec) => spec.id === parsed.modelId));
}

const LEGACY_DEFAULT_ACP_MODELS = new Set([
  DEFAULT_MODEL,
  "opencode/deepseek-v4.1-flash-free",
  "opencode-go/deepseek-v4.1-flash",
]);

function isOpenCodeApiBaseUrl(baseUrl: string): boolean {
  try {
    const hostname = new URL(baseUrl).hostname.toLowerCase();
    return hostname === "opencode.ai" || hostname.endsWith(".opencode.ai");
  } catch {
    return false;
  }
}

function pickProfileDefaultModelId(profile: ApiProfileInfo): string | undefined {
  if (!profile.enabled || profile.models.length === 0) return undefined;
  const preferred = profile.models.find((item) => /deepseek-v4\.1-flash/i.test(item.id)) ?? profile.models[0];
  return preferred?.id;
}

/** 轻量查找当前就绪的默认 API 模型（OpenCode API 优先），避免在 threadFromRow 热路径重复组装完整目录。 */
export function readyApiDefaultModel(
  host: Pick<WorkspaceHost, "allApiProfiles" | "readyDaemonsForProfile" | "daemonSupports">,
  options: { openCodeOnly?: boolean } = {},
): string | undefined {
  const readyProfiles = host.allApiProfiles().filter((profile) => {
    if (!profile.enabled || profile.models.length === 0) return false;
    if (options.openCodeOnly && !isOpenCodeApiBaseUrl(profile.baseUrl)) return false;
    return host.readyDaemonsForProfile(profile.id, profile.configFingerprint)
      .some((daemon) => host.daemonSupports("pi.rpc.v1", daemon.daemonId));
  });
  const ordered = [
    ...readyProfiles.filter((profile) => isOpenCodeApiBaseUrl(profile.baseUrl)),
    ...readyProfiles.filter((profile) => !isOpenCodeApiBaseUrl(profile.baseUrl)),
  ];
  for (const profile of ordered) {
    const modelId = pickProfileDefaultModelId(profile);
    if (!modelId) continue;
    try {
      return formatPiModelId(profile.id, modelId);
    } catch {
      continue;
    }
  }
  return undefined;
}

function pickPreferredApiDefaultModel(
  host: Pick<WorkspaceHost, "allApiProfiles">,
  models: ModelOption[],
): string | undefined {
  const readyPi = models.filter((model) => model.engine === "pi" && model.sourceKind === "api_key" && model.executable !== false);
  if (readyPi.length === 0) return undefined;
  const openCodeIds = new Set(
    host.allApiProfiles()
      .filter((profile) => profile.enabled && isOpenCodeApiBaseUrl(profile.baseUrl))
      .map((profile) => profile.id),
  );
  const openCodePi = readyPi.filter((model) => model.apiProfileId && openCodeIds.has(model.apiProfileId));
  const pool = openCodePi.length > 0 ? openCodePi : readyPi;
  return pool.find((model) => /deepseek-v4\.1-flash/i.test(model.id))?.id ?? pool[0]?.id;
}

/**
 * 首次检测到 OpenCode API 配置在本地执行机就绪时，把仍停留在内置默认 ACP 模型上的
 * 机器人及其跟随会话一次性迁移到 OpenCode API；若用户已明确保存偏好或已迁移过则跳过。
 */
function readyOpenCodeApiProfiles(host: WorkspaceHost): ApiProfileInfo[] {
  return host.allApiProfiles().filter((profile) =>
    profile.enabled
    && isOpenCodeApiBaseUrl(profile.baseUrl)
    && host.readyDaemonsForProfile(profile.id, profile.configFingerprint).some((item) => host.daemonSupports("pi.rpc.v1", item.daemonId)),
  );
}

function resolveOpenCodeApiUpgradeModel(
  host: WorkspaceHost,
  currentModel: string,
  defaultOpenCodeTarget: string | undefined,
): string | undefined {
  const normalized = normalizeLegacyModelId(String(currentModel ?? "").trim());
  const readyOpenCode = readyOpenCodeApiProfiles(host);

  const parsedPi = parsePiModelId(normalized);
  if (parsedPi) {
    const existing = host.apiProfile(parsedPi.profileId);
    // 保留仍在启用中的既有 API Profile；仅当配置已删除或停用时自动迁移到当前可用 API 模型。
    if (existing && existing.enabled) return undefined;
    const sameSlugProfile = readyOpenCode.find((profile) => profile.models.some((spec) => spec.id === parsedPi.modelId));
    if (sameSlugProfile) return formatPiModelId(sameSlugProfile.id, parsedPi.modelId);
    return defaultOpenCodeTarget ?? readyApiDefaultModel(host);
  }

  if (!defaultOpenCodeTarget || readyOpenCode.length === 0) return undefined;

  const openCodeAcpMatch = /^(?:opencode|opencode-go)\/(.+)$/.exec(normalized);
  if (openCodeAcpMatch) {
    const slug = openCodeAcpMatch[1]!;
    const matchedProfile = readyOpenCode.find((profile) => profile.models.some((spec) => spec.id === slug));
    if (matchedProfile) return formatPiModelId(matchedProfile.id, slug);
    if (LEGACY_DEFAULT_ACP_MODELS.has(currentModel) || LEGACY_DEFAULT_ACP_MODELS.has(normalized)) {
      return defaultOpenCodeTarget;
    }
    const reportedModels = host.metaGet("models");
    if (Array.isArray(reportedModels) && reportedModels.length > 0) {
      const stillExecutable = reportedModels.some(
        (entry) =>
          Boolean(entry)
          && typeof entry === "object"
          && (entry as { id?: unknown }).id === normalized
          && (entry as { executable?: unknown }).executable !== false,
      );
      if (!stillExecutable) return defaultOpenCodeTarget;
    }
    return undefined;
  }

  if (LEGACY_DEFAULT_ACP_MODELS.has(currentModel) || LEGACY_DEFAULT_ACP_MODELS.has(normalized)) {
    return defaultOpenCodeTarget;
  }
  return undefined;
}

export function syncDefaultBotsToApiModel(host: WorkspaceHost): boolean {
  if (host.metaGet("userPreferredDefaultModel")) return false;
  const openCodeTarget = readyApiDefaultModel(host, { openCodeOnly: true });
  const anyApiTarget = openCodeTarget ?? readyApiDefaultModel(host);
  if (!anyApiTarget) return false;

  const upgrades = new Map<string, string>();
  for (const bot of host.allBots()) {
    const nextModel = resolveOpenCodeApiUpgradeModel(host, bot.model, openCodeTarget);
    if (nextModel && nextModel !== bot.model) {
      upgrades.set(bot.id, nextModel);
    }
  }
  if (upgrades.size === 0) return false;

  for (const [botId, targetModel] of upgrades) {
    host.sql.exec("UPDATE bots SET model = ? WHERE id = ?", targetModel, botId);
    const updatedBot = host.botById(botId);
    if (updatedBot) host.publish("bot.upsert", { bot: updatedBot });
    host.sql.exec(
      "UPDATE threads SET model = ? WHERE bot_id = ? AND (follows_bot_model = 1 OR follows_bot_model IS NULL)",
      targetModel,
      botId,
    );
    for (const row of host.query<Row>(
      "SELECT * FROM threads WHERE bot_id = ? AND (follows_bot_model = 1 OR follows_bot_model IS NULL)",
      botId,
    )) {
      host.publish("thread.upsert", { thread: host.threadFromRow(row) });
    }
  }
  host.metaSet("api_default_migrated_v1", openCodeTarget ?? anyApiTarget);
  return true;
}

/** 执行端兜底默认模型：优先使用已就绪的 OpenCode/API 模型，其次回退到 meta 默认模型。 */
export function defaultModelFallback(host: WorkspaceHost): string {
  const apiDefault = readyApiDefaultModel(host);
  if (apiDefault) return apiDefault;
  const raw = host.metaGet("defaultModel");
  return typeof raw === "string" && raw.length > 0 ? raw : DEFAULT_MODEL;
}

export function botModelForThread(host: WorkspaceHost, botId: string): string {
  const bot = botId ? host.botById(botId) : undefined;
  return bot?.model?.trim() || defaultModelFallback(host);
}

/**
 * 可选模型目录：只包含当前真正可执行的模型。
 *
 * 每个 API Profile 模型只产出一条（`pi:` 工具模式）条目；不可用的来源不产出模型，
 * 由 unavailableModelGroups() 单独给出原因与设置引导。
 */
export function availableModels(host: WorkspaceHost): ModelOption[] {
  const onlineCount = host.onlineDaemonRows().length;
  const stored = host.metaGet("models");
  const currentExtraAcp = host.listAcpEngines();
  const acpModels: ModelOption[] = Array.isArray(stored)
    ? stored
      .filter((item): item is ModelOption => {
        if (typeof item !== "object" || item === null) return false;
        const record = item as Record<string, unknown>;
        return typeof record.id === "string" && record.id.length > 0
          && typeof record.label === "string"
          && typeof record.provider === "string";
      })
      .map((item) => {
        const isExtraAcp = typeof item.acpEngineId === "string" && item.acpEngineId !== "opencode";
        const matchedEngine = isExtraAcp ? currentExtraAcp.find((entry) => entry.id === item.acpEngineId) : undefined;
        const extraAcpReady = !isExtraAcp || Boolean(matchedEngine?.enabled && matchedEngine?.detected);
        const executable = onlineCount > 0 && extraAcpReady && (item.executable ?? true);
        const mergedCaps = {
          ...(matchedEngine?.capabilities ?? {}),
          ...(item.capabilities ?? {}),
        };
        return {
          ...item,
          engine: "acp" as const,
          supportsTools: item.supportsTools ?? (mergedCaps.browserControl ?? true),
          supportsAttachments: item.supportsAttachments ?? (mergedCaps.attachments ?? !isExtraAcp),
          ...(Object.keys(mergedCaps).length > 0 ? { capabilities: mergedCaps } : {}),
          executable,
          groupId: isExtraAcp ? (item.groupId || `acp-engine:${item.acpEngineId}`) : `acp:${item.provider}`,
          groupLabel: isExtraAcp ? (item.groupLabel || item.provider) : item.provider,
          sourceKind: "acp" as const,
          ...(onlineCount === 0
            ? { unavailableReason: "本地执行机离线，请先启动 daemon" }
            : item.unavailableReason ? { unavailableReason: item.unavailableReason } : {}),
        };
      })
    : [];

  const piModels: ModelOption[] = [];
  for (const profile of host.allApiProfiles()) {
    if (!profile.enabled) continue;
    if (!host.readyDaemonsForProfile(profile.id, profile.configFingerprint).some((item) => host.daemonSupports("pi.rpc.v1", item.daemonId))) continue;
    const groupLabel = `${profile.name} · API Key`;
    for (const spec of profile.models) {
      let piId: string;
      try {
        piId = formatPiModelId(profile.id, spec.id);
      } catch {
        continue;
      }
      const reasoning = resolvePiReasoning(profile.baseUrl, spec.id, profile.protocol);
      piModels.push({
        ...(reasoning ? { efforts: reasoning.options, effortDefault: reasoning.effortDefault } : {}),
        id: piId,
        label: spec.label || spec.id,
        provider: profile.name,
        engine: "pi",
        apiProfileId: profile.id,
        supportsTools: true,
        supportsVision: spec.supportsVision === true,
        supportsAttachments: true,
        executable: true,
        ...(typeof spec.contextWindow === "number" ? { contextWindow: spec.contextWindow } : {}),
        groupId: profile.id,
        groupLabel,
        sourceKind: "api_key",
      });
    }
  }
  return [...piModels, ...acpModels];
}

/** 当前不可用的模型来源：缺密钥、待授权、缺 Pi 运行时或执行机离线。 */
export function unavailableModelGroups(host: WorkspaceHost): UnavailableModelGroup[] {
  const onlineCount = host.onlineDaemonRows().length;
  const piRuntimeReady = host.anyOnlineDaemonSupports("pi.rpc.v1");
  const groups: UnavailableModelGroup[] = [];
  // ACP 引擎依赖本机执行机；离线时模型不进目录，但要说清原因，不能只剩一个空列表。
  if (onlineCount === 0) {
    groups.push({
      id: "acp:opencode",
      label: "OpenCode（ACP）",
      sourceKind: "acp",
      reasonCode: "daemon_offline",
      reason: "没有在线执行机，请先启动本地 daemon",
      action: "open_settings",
    });
  }
  for (const profile of host.allApiProfiles()) {
    if (!profile.enabled) continue;
    if (host.readyDaemonsForProfile(profile.id, profile.configFingerprint).length > 0 && piRuntimeReady) continue;
    const reasonCode: UnavailableModelGroup["reasonCode"] = onlineCount === 0
      ? "daemon_offline"
      : !piRuntimeReady
        ? "missing_pi_runtime"
        : profile.authMode === "desktop_keychain"
          ? "pending_auth"
          : "missing_key";
    groups.push({
      id: profile.id,
      label: `${profile.name} · API Key`,
      sourceKind: "api_key",
      reasonCode,
      reason: reasonCode === "daemon_offline"
        ? "没有在线执行机，请先启动 daemon"
        : reasonCode === "missing_pi_runtime"
          ? "本机执行机未提供 Pi 运行时（需安装 @earendil-works/pi-coding-agent）"
          : reasonCode === "pending_auth"
            ? "等待本地桌面钥匙串授权或执行机就绪"
            : `等待执行机完成环境变量 ${profile.envVarName ?? "ASTER_LLM_KEY_*"} 授权`,
      action: "open_settings",
    });
  }
  return groups;
}

export function userSettings(host: WorkspaceHost): UserSettings {
  const preferred = host.metaGet("userPreferredDefaultModel");
  const rawApprovalMode = host.metaGet("approvalMode_v1");
  const defaultApprovalMode = host.env.DEFAULT_APPROVAL_MODE === "full" ? "full" : "ask";
  const approvalMode = rawApprovalMode === "full" || rawApprovalMode === "ask"
    ? rawApprovalMode
    : defaultApprovalMode;
  const rawGlobalPerms = host.metaGet("globalPermissions_v1");
  const globalPermissions = sanitizeGlobalPermissions(rawGlobalPerms, DEFAULT_GLOBAL_PERMISSIONS) ?? DEFAULT_GLOBAL_PERMISSIONS;
  const rawBrowserCfg = host.metaGet("browserConfig_v1");
  const browserConfig = rawBrowserCfg ? normalizeBrowserConfig(rawBrowserCfg) : undefined;
  const rawBackups = host.metaGet("backupModels_v1");
  const backupModels = sanitizeBackupModels(rawBackups);
  const rawSentinel = host.metaGet("sentinelGuard_v1");
  const sentinelGuard = rawSentinel && typeof rawSentinel === "object" && !Array.isArray(rawSentinel)
    ? rawSentinel as UserSettings["sentinelGuard"]
    : undefined;
  const rawMcpGov = host.metaGet("mcpGovernance_v1");
  const mcpGovernance = rawMcpGov && typeof rawMcpGov === "object" && !Array.isArray(rawMcpGov)
    ? rawMcpGov as UserSettings["mcpGovernance"]
    : undefined;
  const rawDigest = host.metaGet("awayDigest_v1");
  const awayDigest = rawDigest && typeof rawDigest === "object" && !Array.isArray(rawDigest)
    ? rawDigest as UserSettings["awayDigest"]
    : undefined;
  const rawVoice = host.metaGet("voiceConfig_v1");
  const voiceConfig = rawVoice && typeof rawVoice === "object" && !Array.isArray(rawVoice)
    ? rawVoice as UserSettings["voiceConfig"]
    : undefined;
  const rawShareLearned = host.metaGet("shareLearnedSkills_v1");
  return {
    schemaVersion: 1,
    ...(typeof preferred === "string" && preferred.length > 0
      ? { userPreferredDefaultModel: preferred }
      : {}),
    approvalMode,
    globalPermissions,
    ...(browserConfig ? { browserConfig } : {}),
    ...(backupModels && backupModels.length > 0 ? { backupModels } : {}),
    ...(sentinelGuard ? { sentinelGuard } : {}),
    ...(mcpGovernance ? { mcpGovernance } : {}),
    ...(awayDigest ? { awayDigest } : {}),
    ...(voiceConfig ? { voiceConfig } : {}),
    ...(typeof rawShareLearned === "boolean" ? { shareLearnedSkills: rawShareLearned } : {}),
  };
}

export function autoApprovePendingForFullAccess(host: WorkspaceHost): void {
  const pendingRows = host.query<Row>(
    "SELECT id, version, turn_id, tool, summary FROM approvals WHERE status = 'pending' ORDER BY created_at ASC",
  );
  for (const row of pendingRows) {
    const id = asString(row.id);
    const version = asNumber(row.version, 0);
    const turnId = asString(row.turn_id);
    host.sql.exec(
      "UPDATE approvals SET auto = 1, auto_reason = 'full_access' WHERE id = ? AND status = 'pending'",
      id,
    );
    const res = host.answerApproval(id, "allow", version, undefined, { fullAccess: true });
    if (res.status === 202) {
      host.recordTrace(turnId, `approval:${id}:full-access-retro`, "approval", {
        approvalId: id,
        tool: redactText(asString(row.tool), 300),
        summary: redactText(asString(row.summary), 800),
        reason: "full_access",
        auto: true,
      });
      const updatedTurn = host.turn(turnId);
      if (updatedTurn) host.publish("turn.status", { turn: updatedTurn });
    }
  }
}

export function saveUserSettings(host: WorkspaceHost, body: unknown): Response {
  const invalid = () => jsonResponse({ error: "设置内容无效", code: "INVALID_SETTINGS" }, 400);
  if (typeof body !== "object" || body === null || Array.isArray(body)) return invalid();
  const record = body as Record<string, unknown>;
  const keys = Object.keys(record);
  const allowedKeys = new Set([
    "userPreferredDefaultModel",
    "globalPermissions",
    "approvalMode",
    "browserConfig",
    "backupModels",
    "sentinelGuard",
    "mcpGovernance",
    "awayDigest",
    "voiceConfig",
    "shareLearnedSkills",
  ]);
  if (keys.length === 0 || keys.some((k) => !allowedKeys.has(k))) return invalid();

  let switchedToFull = false;
  if ("approvalMode" in record) {
    if (record.approvalMode === null) {
      host.sql.exec("DELETE FROM meta WHERE key = ?", "approvalMode_v1");
    } else if (record.approvalMode === "full" || record.approvalMode === "ask") {
      host.metaSet("approvalMode_v1", record.approvalMode);
      switchedToFull = record.approvalMode === "full";
    } else {
      return invalid();
    }
  }

  if ("globalPermissions" in record) {
    if (record.globalPermissions === null) {
      host.sql.exec("DELETE FROM meta WHERE key = ?", "globalPermissions_v1");
    } else {
      const nextPerms = sanitizeGlobalPermissions(record.globalPermissions, userSettings(host).globalPermissions);
      if (!nextPerms) return invalid();
      host.metaSet("globalPermissions_v1", nextPerms);
    }
  }

  if ("browserConfig" in record) {
    if (record.browserConfig === null) {
      host.sql.exec("DELETE FROM meta WHERE key = ?", "browserConfig_v1");
    } else {
      if (!record.browserConfig || typeof record.browserConfig !== "object" || Array.isArray(record.browserConfig)) return invalid();
      const rawCfg = record.browserConfig as Record<string, unknown>;
      if (rawCfg.profileMode === "cdp") {
        const cdpValid = validateLoopbackCdpUrl(rawCfg.cdpUrl);
        if (!cdpValid.ok) return jsonResponse({ error: cdpValid.error, code: "INVALID_BROWSER_CDP" }, 400);
      }
      const normalized = normalizeBrowserConfig(record.browserConfig);
      host.metaSet("browserConfig_v1", normalized);
    }
  }

  if ("backupModels" in record) {
    if (record.backupModels === null) {
      host.sql.exec("DELETE FROM meta WHERE key = ?", "backupModels_v1");
    } else {
      const cleaned = sanitizeBackupModels(record.backupModels);
      if (!cleaned) return invalid();
      host.metaSet("backupModels_v1", cleaned);
    }
  }

  if ("sentinelGuard" in record) {
    if (record.sentinelGuard === null) {
      host.sql.exec("DELETE FROM meta WHERE key = ?", "sentinelGuard_v1");
    } else if (record.sentinelGuard && typeof record.sentinelGuard === "object" && !Array.isArray(record.sentinelGuard)) {
      const sg = record.sentinelGuard as Record<string, unknown>;
      host.metaSet("sentinelGuard_v1", {
        enabled: sg.enabled === true,
        blockExternalSend: sg.blockExternalSend !== false,
        blockDestructiveShell: sg.blockDestructiveShell !== false,
        blockPaymentKeywords: sg.blockPaymentKeywords !== false,
      });
    } else {
      return invalid();
    }
  }

  if ("mcpGovernance" in record) {
    if (record.mcpGovernance === null) {
      host.sql.exec("DELETE FROM meta WHERE key = ?", "mcpGovernance_v1");
    } else if (record.mcpGovernance && typeof record.mcpGovernance === "object" && !Array.isArray(record.mcpGovernance)) {
      const mg = record.mcpGovernance as Record<string, unknown>;
      const timeoutMs = typeof mg.timeoutMs === "number" && Number.isFinite(mg.timeoutMs)
        ? Math.max(5_000, Math.min(180_000, Math.round(mg.timeoutMs)))
        : 50_000;
      const maxResultChars = typeof mg.maxResultChars === "number" && Number.isFinite(mg.maxResultChars)
        ? Math.max(1_000, Math.min(40_000, Math.round(mg.maxResultChars)))
        : 12_000;
      host.metaSet("mcpGovernance_v1", { timeoutMs, maxResultChars });
    } else {
      return invalid();
    }
  }

  if ("awayDigest" in record) {
    if (record.awayDigest === null) {
      host.sql.exec("DELETE FROM meta WHERE key = ?", "awayDigest_v1");
    } else if (record.awayDigest && typeof record.awayDigest === "object" && !Array.isArray(record.awayDigest)) {
      const ad = record.awayDigest as Record<string, unknown>;
      const idleMinutes = typeof ad.idleMinutes === "number" && Number.isFinite(ad.idleMinutes)
        ? Math.max(15, Math.min(1440, Math.round(ad.idleMinutes)))
        : 180;
      const channelIds = Array.isArray(ad.channelIds)
        ? ad.channelIds.filter((c): c is string => typeof c === "string" && c.trim().length > 0).slice(0, 10)
        : [];
      host.metaSet("awayDigest_v1", { enabled: ad.enabled === true, idleMinutes, channelIds });
    } else {
      return invalid();
    }
  }

  if ("voiceConfig" in record) {
    if (record.voiceConfig === null) {
      host.sql.exec("DELETE FROM meta WHERE key = ?", "voiceConfig_v1");
    } else if (record.voiceConfig && typeof record.voiceConfig === "object" && !Array.isArray(record.voiceConfig)) {
      const vc = record.voiceConfig as Record<string, unknown>;
      host.metaSet("voiceConfig_v1", {
        sttEnabled: vc.sttEnabled !== false,
        ttsAutoRead: vc.ttsAutoRead === true,
        ...(typeof vc.language === "string" && vc.language.trim() ? { language: vc.language.trim().slice(0, 16) } : {}),
        ...(typeof vc.sttProfileId === "string" && vc.sttProfileId.trim() ? { sttProfileId: vc.sttProfileId.trim().slice(0, 80) } : {}),
      });
    } else {
      return invalid();
    }
  }

  if ("shareLearnedSkills" in record) {
    if (record.shareLearnedSkills === null) host.sql.exec("DELETE FROM meta WHERE key = ?", "shareLearnedSkills_v1");
    else if (typeof record.shareLearnedSkills === "boolean") host.metaSet("shareLearnedSkills_v1", record.shareLearnedSkills);
    else return invalid();
  }

  if ("userPreferredDefaultModel" in record) {
    const value = record.userPreferredDefaultModel;
    if (value === null) {
      host.sql.exec("DELETE FROM meta WHERE key = ?", "userPreferredDefaultModel");
    } else {
      if (typeof value !== "string" || value.length === 0 || value.length > 200 || value.trim() !== value) {
        return invalid();
      }
      const models = availableModels(host);
      if (models.length === 0) {
        return jsonResponse({ error: "当前没有可用的模型目录，无法保存默认模型", code: "MODEL_CATALOG_EMPTY" }, 409);
      }
      if (!models.some((model) => model.id === value)) {
        return jsonResponse({ error: "该模型不在当前可用列表中", code: "MODEL_UNAVAILABLE" }, 400);
      }
      host.metaSet("userPreferredDefaultModel", value);
    }
  }

  const settings = userSettings(host);
  const nextEngine = engine(host);
  if (switchedToFull) {
    autoApprovePendingForFullAccess(host);
  }
  host.publish("settings.updated", { settings });
  host.publish("engine.updated", { engine: nextEngine });
  return jsonResponse({ settings, engine: nextEngine });
}

export function savedPlanFromRow(row: Row): SavedPlanInfo {
  let steps: SavedPlanInfo["steps"] = [];
  try {
    const parsed = JSON.parse(asString(row.steps_json, "[]")) as unknown;
    if (Array.isArray(parsed)) {
      steps = parsed
        .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object"))
        .map((s) => ({
          title: asString(s.title),
          instruction: asString(s.instruction),
          acceptance: asString(s.acceptance),
          ...(typeof s.ownerBotId === "string" && s.ownerBotId ? { ownerBotId: s.ownerBotId } : {}),
        }));
    }
  } catch { /* ignore */ }
  return {
    id: asString(row.id),
    ...(row.room_id ? { roomId: asString(row.room_id) } : {}),
    ...(row.bot_id ? { botId: asString(row.bot_id) } : {}),
    title: asString(row.title),
    objective: asString(row.objective),
    acceptance: asString(row.acceptance),
    steps,
    enabled: asNumber(row.enabled, 1) === 1,
    createdAt: asNumber(row.created_at),
    updatedAt: asNumber(row.updated_at),
  };
}

export function savedPlans(host: WorkspaceHost, scope?: { roomId?: string; botId?: string }): SavedPlanInfo[] {
  if (scope?.roomId) {
    return host.query<Row>("SELECT * FROM saved_plans WHERE room_id = ? ORDER BY updated_at DESC LIMIT 100", scope.roomId)
      .map((r) => savedPlanFromRow(r));
  }
  if (scope?.botId) {
    return host.query<Row>("SELECT * FROM saved_plans WHERE bot_id = ? AND room_id IS NULL ORDER BY updated_at DESC LIMIT 100", scope.botId)
      .map((r) => savedPlanFromRow(r));
  }
  return host.query<Row>("SELECT * FROM saved_plans ORDER BY updated_at DESC LIMIT 200")
    .map((r) => savedPlanFromRow(r));
}

export function createSavedPlan(host: WorkspaceHost, body: unknown): Response {
  const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const title = asString(record.title).trim();
  const objective = asString(record.objective).trim();
  const acceptance = asString(record.acceptance || "全部步骤验证通过").trim();
  const roomId = typeof record.roomId === "string" && record.roomId.trim() ? record.roomId.trim() : null;
  const botId = typeof record.botId === "string" && record.botId.trim() ? record.botId.trim() : null;
  if (!title || title.length > 100 || !objective || objective.length > 4000) {
    return jsonResponse({ error: "请填写计划名称与目标说明", code: "INVALID_SAVED_PLAN" }, 400);
  }
  if (roomId && !host.room(roomId)) return jsonResponse({ error: "房间不存在", code: "ROOM_NOT_FOUND" }, 404);
  if (botId && !host.botById(botId)) return jsonResponse({ error: "机器人不存在", code: "BOT_NOT_FOUND" }, 404);
  const rawSteps = Array.isArray(record.steps) ? record.steps : [];
  const steps = rawSteps
    .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object"))
    .slice(0, 12)
    .map((s) => ({
      title: asString(s.title || "执行步骤").trim().slice(0, 100),
      instruction: asString(s.instruction || objective).trim().slice(0, 2000),
      acceptance: asString(s.acceptance || acceptance).trim().slice(0, 1000),
      ...(typeof s.ownerBotId === "string" && s.ownerBotId.trim() ? { ownerBotId: s.ownerBotId.trim() } : {}),
    }));
  const id = crypto.randomUUID();
  const now = Date.now();
  host.sql.exec(
    `INSERT INTO saved_plans(id, room_id, bot_id, title, objective, acceptance, steps_json, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    id,
    roomId,
    botId,
    title,
    objective,
    acceptance,
    JSON.stringify(steps),
    now,
    now,
  );
  const plan = savedPlanFromRow(host.one<Row>("SELECT * FROM saved_plans WHERE id = ?", id)!);
  host.publish("saved_plan.upsert", { plan });
  return jsonResponse({ plan }, 201);
}

export function updateSavedPlan(host: WorkspaceHost, planId: string, body: unknown): Response {
  const existing = host.one<Row>("SELECT * FROM saved_plans WHERE id = ?", planId);
  if (!existing) return jsonResponse({ error: "常用计划不存在", code: "NOT_FOUND" }, 404);
  const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const title = record.title === undefined ? asString(existing.title) : asString(record.title).trim();
  const objective = record.objective === undefined ? asString(existing.objective) : asString(record.objective).trim();
  const acceptance = record.acceptance === undefined ? asString(existing.acceptance) : asString(record.acceptance).trim();
  const enabled = typeof record.enabled === "boolean" ? (record.enabled ? 1 : 0) : asNumber(existing.enabled, 1);
  if (!title || title.length > 100 || !objective || objective.length > 4000) {
    return jsonResponse({ error: "常用计划内容无效", code: "INVALID_SAVED_PLAN" }, 400);
  }
  const now = Date.now();
  host.sql.exec(
    "UPDATE saved_plans SET title = ?, objective = ?, acceptance = ?, enabled = ?, updated_at = ? WHERE id = ?",
    title,
    objective,
    acceptance,
    enabled,
    now,
    planId,
  );
  const plan = savedPlanFromRow(host.one<Row>("SELECT * FROM saved_plans WHERE id = ?", planId)!);
  host.publish("saved_plan.upsert", { plan });
  return jsonResponse({ plan });
}

export function deleteSavedPlan(host: WorkspaceHost, planId: string): Response {
  const existing = host.one<Row>("SELECT id FROM saved_plans WHERE id = ?", planId);
  if (!existing) return jsonResponse({ error: "常用计划不存在", code: "NOT_FOUND" }, 404);
  host.sql.exec("DELETE FROM saved_plans WHERE id = ?", planId);
  host.publish("saved_plan.deleted", { planId });
  return jsonResponse({ deleted: planId });
}

export function engine(host: WorkspaceHost): EngineInfo {
  const models = availableModels(host);
  const unavailableGroups = unavailableModelGroups(host);
  const daemonDefault = asString(host.metaGet("defaultModel"), DEFAULT_MODEL);
  const preferredRaw = host.metaGet("userPreferredDefaultModel");
  const preferred = typeof preferredRaw === "string" && preferredRaw.length > 0 ? preferredRaw : undefined;
  const daemon = host.daemonStatus();
  const preferredAvailable = preferred !== undefined && models.some((model) => model.id === preferred);
  const fallbackReason = preferred && !preferredAvailable
    ? (models.length === 0
      ? "尚未发现模型目录，新会话暂用执行端默认模型；已保存的默认模型偏好会保留。"
      : "已保存的默认模型当前不可用，新会话暂用执行端默认模型；目录恢复后会自动恢复偏好。")
    : undefined;
  const fallbackDefault = pickPreferredApiDefaultModel(host, models) ?? daemonDefault;
  return {
    instanceId: "opencode",
    displayName: "OpenCode",
    available: daemon.online,
    reason: daemon.online ? undefined : "本地 daemon 离线，请启动 npm run dev:daemon",
    defaultModel: preferred && preferredAvailable ? preferred : fallbackDefault,
    daemonDefaultModel: daemonDefault,
    ...(preferred ? { preferredDefaultModel: preferred } : {}),
    ...(fallbackReason ? { defaultModelFallbackReason: fallbackReason } : {}),
    workerInstanceId: host.workerInstanceId(),
    apiProfiles: host.allApiProfiles(),
    models,
    ...(unavailableGroups.length > 0 ? { unavailableModelGroups: unavailableGroups } : {}),
    acpEngines: host.listAcpEngines(),
  };
}

/**
 * 2A：引擎用量视图。本机没有官方配额接口，只给出真实统计（近 windowDays 天的
 * turns / tokens / 费用），并用 quotaNote 说明口径；绝不生成估算配额百分比。
 */
export function engineUsage(host: WorkspaceHost, windowDays = 7): EngineUsageInfo {
  const since = Date.now() - windowDays * 24 * 60 * 60 * 1000;
  const models = availableModels(host);
  const byModel = new Map<string, ModelOption>();
  for (const model of models) {
    byModel.set(model.id, model);
    const legacy = normalizeLegacyModelId(model.id);
    if (legacy !== model.id && !byModel.has(legacy)) byModel.set(legacy, model);
  }

  const groups = new Map<string, EngineUsageGroup>();
  const ensureGroup = (model: ModelOption | undefined, fallbackId: string): EngineUsageGroup => {
    const groupId = model?.groupId?.trim() || model?.provider?.trim() || fallbackId;
    const existing = groups.get(groupId);
    if (existing) return existing;
    const group: EngineUsageGroup = {
      groupId,
      label: model?.groupLabel?.trim() || model?.provider?.trim() || "其他",
      sourceKind: model?.sourceKind ?? "acp",
      turns: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      quotaNote: "本机未接入官方配额查询；以下为本地真实统计。",
    };
    groups.set(groupId, group);
    return group;
  };
  // 先按目录建组，未使用过的引擎也显示真实 0，而不是隐藏或伪造。
  for (const model of models) ensureGroup(model, "other");

  const rows = host.query<Row>(
    "SELECT model, usage_json, created_at FROM turns WHERE created_at >= ? AND model IS NOT NULL AND model <> ''",
    since,
  );
  for (const row of rows) {
    const modelId = normalizeLegacyModelId(asString(row.model));
    const group = ensureGroup(byModel.get(modelId) ?? byModel.get(asString(row.model)), "other");
    group.turns += 1;
    let usage: UsageInfo | undefined;
    if (row.usage_json) {
      try {
        usage = JSON.parse(asString(row.usage_json)) as UsageInfo;
      } catch {
        usage = undefined;
      }
    }
    const input = usage?.inputTokens ?? 0;
    const output = usage?.outputTokens ?? 0;
    group.inputTokens += input;
    group.outputTokens += output;
    group.totalTokens += usage?.totalTokens ?? input + output;
    if (typeof usage?.costUsd === "number") group.costUsd = (group.costUsd ?? 0) + usage.costUsd;
    const createdAt = asNumber(row.created_at, 0);
    if (createdAt > (group.lastUsedAt ?? 0)) group.lastUsedAt = createdAt;
  }

  return {
    windowDays,
    checkedAt: Date.now(),
    quotaSupported: false,
    note: "本机没有官方配额接口：用量为本地真实统计，不含未上报 token 的执行端。",
    groups: [...groups.values()].sort((left, right) => left.label.localeCompare(right.label)),
  };
}

export function attentionGoals(host: WorkspaceHost): GoalInfo[] {
  return host.goals().filter(
    (goal) =>
      ["blocked", "waiting_approval", "waiting_review", "waiting_daemon"].includes(goal.status)
      || Boolean(goal.candidatePlan),
  );
}

export function attentionTurns(host: WorkspaceHost): TurnInfo[] {
  try {
    const rows = host.query<Row>(
      `SELECT t.id
       FROM turns t
       JOIN threads th ON th.id = t.thread_id
       WHERE th.archived_at IS NULL
         AND COALESCE(th.kind, 'direct') <> 'lane'
         AND t.status = 'failed'
         AND t.id = (
           SELECT t2.id FROM turns t2
           WHERE t2.thread_id = th.id
           ORDER BY t2.created_at DESC, t2.id DESC
           LIMIT 1
         )
       ORDER BY t.created_at DESC
       LIMIT 20`,
    );
    return rows.map((row) => host.turn(asString(row.id))).filter((t): t is TurnInfo => Boolean(t));
  } catch {
    return [];
  }
}

export function inboxData(host: WorkspaceHost): InboxData {
  return {
    pendingApprovals: host.allPendingApprovals(100),
    proposedMemories: host.proposedMemories(undefined, 100),
    attentionGoals: attentionGoals(host),
    attentionTurns: attentionTurns(host),
  };
}

export function inboxSummary(host: WorkspaceHost): InboxSummary {
  const pendingRow = host.one<Row>("SELECT COUNT(*) AS count FROM approvals WHERE status = 'pending'");
  const proposedRow = host.one<Row>("SELECT COUNT(*) AS count FROM memories WHERE status = 'proposed'");
  return {
    pendingApprovals: asNumber(pendingRow?.count),
    proposedMemories: asNumber(proposedRow?.count),
    attentionGoals: attentionGoals(host).length,
  };
}

export function bootstrap(host: WorkspaceHost, threadId?: string, paged = false): Bootstrap {
  // P4：默认主列表与选中态不被后台 lane 线程劫持；显式传入 lane id 时仍可查看详细日志。
  const threads = host.query<Row>("SELECT * FROM threads WHERE COALESCE(kind, 'direct') <> 'lane' ORDER BY updated_at DESC").map((row) => host.threadFromRow(row));
  const activeThreadId = threadId && host.thread(threadId)
    ? threadId
    : (threads.find((thread) => !thread.archivedAt)?.id ?? threads[0]?.id ?? "");
  const activeThread = activeThreadId ? host.thread(activeThreadId) : undefined;
  const activeBot = activeThread ? host.botForThread(activeThread) : host.defaultBot();
  // 线程绑定的 bot 缺失时返回显式占位，绝不借用其他 bot 的指令冒充当前身份。
  const bot: BotInfo = activeBot ?? {
    id: activeThread?.botId ?? "",
    name: "未知机器人",
    instructions: "",
    model: DEFAULT_MODEL,
  };
  const defaultBotId = host.defaultBotId();
  return {
    bot,
    bots: host.allBots(),
    rooms: host.rooms(),
    threads,
    activeThreadId,
    ...(paged && activeThreadId ? messagePage(host, activeThreadId) : { messages: activeThreadId ? host.messages(activeThreadId) : [] }),
    approvals: activeThreadId ? host.approvals(activeThreadId) : [],
    approvalGrants: activeThread?.roomId
      ? host.approvalGrants(undefined, activeThread.roomId)
      : (activeBot ? host.approvalGrants(activeBot.id) : []),
    engine: engine(host),
    settings: userSettings(host),
    daemon: host.daemonStatus(),
    activeTurn: host.thread(activeThreadId)?.activeTurnId ? host.turn(host.thread(activeThreadId)!.activeTurnId!) : undefined,
    latestTurn: host.latestTurn(activeThreadId),
    ...(activeThreadId ? { turns: host.turns(activeThreadId) } : {}),
    ...(activeThreadId ? { queuedTurns: host.queuedTurns(activeThreadId) } : {}),
    ...(activeThreadId && host.queueBlockedTurn(activeThreadId) ? { queueBlockedTurn: host.queueBlockedTurn(activeThreadId) } : {}),
    routines: host.routines(),
    goals: host.goals(),
    memories: activeThread ? host.memoriesForThread(activeThread.id) : defaultBotId ? host.memories(defaultBotId) : [],
    savedPlans: savedPlans(host),
    traces: activeThreadId ? host.traces(activeThreadId) : [],
    inboxSummary: inboxSummary(host),
    attentionTurns: attentionTurns(host),
    questions: (() => {
      try { return activeThreadId ? listThreadQuestions(host, activeThreadId) : []; } catch { return []; }
    })(),
    pinnedApps: (() => {
      try { return listPinnedApps(host); } catch { return []; }
    })(),
    ...(getUserProfile(host) ? { userProfile: getUserProfile(host)! } : {}),
  };
}
