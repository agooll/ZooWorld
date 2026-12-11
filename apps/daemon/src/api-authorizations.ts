import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type {
  ApiAuthMode,
  ApiProfileInfo,
  ApiProfileModelSpec,
  ApiProtocol,
  ConfiguredApiProfileStatus,
} from "../../../packages/protocol/src/index.ts";
import {
  API_PROTOCOLS,
  API_PROFILE_ID_PATTERN,
  LLM_ENV_VAR_PATTERN,
  computeBindingFingerprint,
  computeConfigFingerprint,
  findSecretFieldPaths,
  normalizeApiBaseUrl,
  normalizeBindingScope,
  normalizeScopeOrigin,
} from "../../../packages/protocol/src/index.ts";

function parseSupportedProtocol(value: unknown): ApiProtocol | null {
  return typeof value === "string" && (API_PROTOCOLS as readonly string[]).includes(value)
    ? (value as ApiProtocol)
    : null;
}

export type LocalBindingScope = {
  mode: "local";
  stateKey: string;
  workerInstanceId: string;
};

export type RemoteBindingScope = {
  mode: "remote";
  origin: string;
  workerInstanceId: string;
};

export type ApiBindingScope = LocalBindingScope | RemoteBindingScope;

export interface EnvAuthorizationRecord {
  profileId: string;
  scope: RemoteBindingScope;
  normalizedBaseUrl: string;
  protocol: ApiProtocol;
  authMode: "env";
  envVarName: string;
  configFingerprint: string;
  bindingFingerprint: string;
  updatedAt: number;
}

export interface DesktopInjectedBinding {
  profileId: string;
  scope: LocalBindingScope;
  configFingerprint: string;
  bindingFingerprint: string;
  normalizedBaseUrl: string;
  protocol: ApiProtocol;
  authMode: "desktop_keychain";
  apiKey: string;
}

export interface DesktopKeySyncPayload {
  type: "api.keys.sync";
  stateKey: string;
  workerInstanceId: string;
  bindings: unknown[];
}

export interface VerifiedApiBinding {
  profileId: string;
  configFingerprint: string;
  bindingFingerprint: string;
  scope: ApiBindingScope;
  normalizedBaseUrl: string;
  protocol: ApiProtocol;
  authMode: ApiAuthMode;
  envVarName?: string;
  apiKey: string;
  models: Map<string, ApiProfileModelSpec>;
}

interface EnvAuthorizationStoreFile {
  version: 1;
  authorizations: EnvAuthorizationRecord[];
}

export function defaultDataDirectory(): string {
  return process.env.ASTER_DATA_DIR?.trim()
    ? resolve(process.env.ASTER_DATA_DIR.trim())
    : join(homedir(), ".aster");
}

export function resolveAuthFilePath(options: { dataDir?: string; authFile?: string } = {}): string {
  if (options.authFile?.trim()) {
    return resolve(options.authFile.trim());
  }
  const baseDir = options.dataDir?.trim() ? resolve(options.dataDir.trim()) : defaultDataDirectory();
  return join(baseDir, "llm-authorizations.json");
}

export function deriveRemoteScopeOrigin(cloudUrl: string | URL): string {
  const url = typeof cloudUrl === "string" ? new URL(cloudUrl) : new URL(cloudUrl.toString());
  if (url.protocol === "ws:") url.protocol = "http:";
  else if (url.protocol === "wss:") url.protocol = "https:";
  const normalized = normalizeScopeOrigin(url.origin);
  if (!normalized.ok) {
    throw new Error(normalized.error);
  }
  return normalized.origin;
}

function validateEnvAuthorizationRecord(raw: unknown): EnvAuthorizationRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (findSecretFieldPaths(raw).length > 0) return null;
  const record = raw as Record<string, unknown>;
  const profileId = typeof record.profileId === "string" ? record.profileId.trim() : "";
  if (!API_PROFILE_ID_PATTERN.test(profileId)) return null;
  const protocol = parseSupportedProtocol(record.protocol);
  if (!protocol) return null;
  if (record.authMode !== "env") return null;
  const envVarName = typeof record.envVarName === "string" ? record.envVarName.trim() : "";
  if (!LLM_ENV_VAR_PATTERN.test(envVarName)) return null;
  const urlCheck = normalizeApiBaseUrl(record.normalizedBaseUrl);
  if (!urlCheck.ok) return null;
  let scope: ApiBindingScope;
  try {
    scope = normalizeBindingScope(record.scope);
  } catch {
    return null;
  }
  if (scope.mode !== "remote") return null;
  const expectedConfigFingerprint = computeConfigFingerprint({
    profileId,
    normalizedBaseUrl: urlCheck.normalizedBaseUrl,
    protocol,
    authMode: "env",
    envVarName,
  });
  if (record.configFingerprint !== expectedConfigFingerprint) return null;
  const expectedBindingFingerprint = computeBindingFingerprint({
    profileId,
    scope,
    configFingerprint: expectedConfigFingerprint,
    normalizedBaseUrl: urlCheck.normalizedBaseUrl,
    protocol,
    authMode: "env",
    envVarName,
  });
  if (record.bindingFingerprint !== expectedBindingFingerprint) return null;
  const updatedAt = typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt)
    ? record.updatedAt
    : 0;
  return {
    profileId,
    scope,
    normalizedBaseUrl: urlCheck.normalizedBaseUrl,
    protocol,
    authMode: "env",
    envVarName,
    configFingerprint: expectedConfigFingerprint,
    bindingFingerprint: expectedBindingFingerprint,
    updatedAt,
  };
}

export function readEnvAuthorizations(authFilePath: string): EnvAuthorizationRecord[] {
  if (!existsSync(authFilePath)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(authFilePath, "utf8"));
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  for (const key of Object.keys(parsed)) {
    if (key !== "version" && key !== "authorizations") return [];
  }
  const fileObj = parsed as { version?: unknown; authorizations?: unknown };
  if (fileObj.version !== 1 || !Array.isArray(fileObj.authorizations)) return [];
  const results: EnvAuthorizationRecord[] = [];
  for (const item of fileObj.authorizations) {
    const valid = validateEnvAuthorizationRecord(item);
    if (valid) results.push(valid);
  }
  return results;
}

function writeEnvAuthorizations(authFilePath: string, authorizations: EnvAuthorizationRecord[]): void {
  const dir = dirname(authFilePath);
  mkdirSync(dir, { recursive: true });
  const payload: EnvAuthorizationStoreFile = {
    version: 1,
    authorizations,
  };
  const tempPath = `${authFilePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tempPath, authFilePath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // 忽略临时文件清理失败
    }
    throw error;
  }
}

export function grantEnvAuthorization(
  authFilePath: string,
  input: {
    profileId: string;
    origin: string;
    workerInstanceId: string;
    baseUrl: string;
    envVarName: string;
    protocol?: string;
  },
): EnvAuthorizationRecord {
  const profileId = input.profileId.trim();
  if (!API_PROFILE_ID_PATTERN.test(profileId)) {
    throw new Error("profileId 格式无效（仅允许 4-64 位字母、数字、下划线或连字符）");
  }
  const protocol = parseSupportedProtocol(input.protocol ?? "openai-compatible");
  if (!protocol) {
    throw new Error(`不支持的 API 协议：${String(input.protocol ?? "")}`);
  }
  const envVarName = input.envVarName.trim();
  if (!LLM_ENV_VAR_PATTERN.test(envVarName)) {
    throw new Error("环境变量名必须符合 ASTER_LLM_KEY_* 白名单格式");
  }
  const originNormalized = deriveRemoteScopeOrigin(input.origin);
  const urlNormalized = normalizeApiBaseUrl(input.baseUrl);
  if (!urlNormalized.ok) {
    throw new Error(urlNormalized.error);
  }
  const workerInstanceId = input.workerInstanceId.trim();
  if (!workerInstanceId) {
    throw new Error("缺少 workerInstanceId");
  }
  const scope: RemoteBindingScope = {
    mode: "remote",
    origin: originNormalized,
    workerInstanceId,
  };
  const configFingerprint = computeConfigFingerprint({
    profileId,
    normalizedBaseUrl: urlNormalized.normalizedBaseUrl,
    protocol,
    authMode: "env",
    envVarName,
  });
  const bindingFingerprint = computeBindingFingerprint({
    profileId,
    scope,
    configFingerprint,
    normalizedBaseUrl: urlNormalized.normalizedBaseUrl,
    protocol,
    authMode: "env",
    envVarName,
  });
  const record: EnvAuthorizationRecord = {
    profileId,
    scope,
    normalizedBaseUrl: urlNormalized.normalizedBaseUrl,
    protocol,
    authMode: "env",
    envVarName,
    configFingerprint,
    bindingFingerprint,
    updatedAt: Date.now(),
  };

  const existing = readEnvAuthorizations(authFilePath).filter(
    (item) =>
      !(
        item.profileId === record.profileId &&
        item.scope.origin === record.scope.origin &&
        item.scope.workerInstanceId === record.scope.workerInstanceId
      ),
  );
  existing.push(record);
  writeEnvAuthorizations(authFilePath, existing);
  return record;
}

export function revokeEnvAuthorization(
  authFilePath: string,
  filter: {
    profileId: string;
    origin?: string;
    workerInstanceId?: string;
  },
): { removed: number; remaining: number } {
  const profileId = filter.profileId.trim();
  if (!profileId) {
    throw new Error("revoke 必须指定 profileId");
  }
  const normalizedOrigin = filter.origin?.trim() ? deriveRemoteScopeOrigin(filter.origin.trim()) : undefined;
  const workerInstanceId = filter.workerInstanceId?.trim() || undefined;
  const existing = readEnvAuthorizations(authFilePath);
  const kept = existing.filter((item) => {
    if (item.profileId !== profileId) return true;
    if (normalizedOrigin && item.scope.origin !== normalizedOrigin) return true;
    if (workerInstanceId && item.scope.workerInstanceId !== workerInstanceId) return true;
    return false;
  });
  const removed = existing.length - kept.length;
  if (removed > 0) {
    writeEnvAuthorizations(authFilePath, kept);
  }
  return { removed, remaining: kept.length };
}

export interface DesktopSyncState {
  stateKey: string;
  workerInstanceId: string;
  bindings: Map<string, DesktopInjectedBinding>;
}

export function parseDesktopKeySyncPayload(raw: unknown): DesktopSyncState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const payload = raw as Record<string, unknown>;
  if (payload.type !== "api.keys.sync") return null;
  const stateKey = typeof payload.stateKey === "string" ? payload.stateKey.trim() : "";
  const workerInstanceId = typeof payload.workerInstanceId === "string" ? payload.workerInstanceId.trim() : "";
  if (!stateKey || !workerInstanceId) return null;
  const rawBindings = Array.isArray(payload.bindings) ? payload.bindings : [];
  const bindings = new Map<string, DesktopInjectedBinding>();
  for (const item of rawBindings) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    const profileId = typeof entry.profileId === "string" ? entry.profileId.trim() : "";
    if (!API_PROFILE_ID_PATTERN.test(profileId)) continue;
    const protocol = parseSupportedProtocol(entry.protocol);
    if (!protocol || entry.authMode !== "desktop_keychain") continue;
    const urlCheck = normalizeApiBaseUrl(entry.normalizedBaseUrl);
    if (!urlCheck.ok) continue;
    const apiKey = typeof entry.apiKey === "string" ? entry.apiKey.trim() : "";
    if (!apiKey) continue;
    let scope: ApiBindingScope;
    try {
      scope = normalizeBindingScope(entry.scope);
    } catch {
      continue;
    }
    if (scope.mode !== "local" || scope.stateKey !== stateKey || scope.workerInstanceId !== workerInstanceId) {
      continue;
    }
    const expectedConfigFingerprint = computeConfigFingerprint({
      profileId,
      normalizedBaseUrl: urlCheck.normalizedBaseUrl,
      protocol,
      authMode: "desktop_keychain",
    });
    if (entry.configFingerprint !== expectedConfigFingerprint) continue;
    const expectedBindingFingerprint = computeBindingFingerprint({
      profileId,
      scope,
      configFingerprint: expectedConfigFingerprint,
      normalizedBaseUrl: urlCheck.normalizedBaseUrl,
      protocol,
      authMode: "desktop_keychain",
    });
    if (entry.bindingFingerprint !== expectedBindingFingerprint) continue;
    bindings.set(profileId, {
      profileId,
      scope,
      configFingerprint: expectedConfigFingerprint,
      bindingFingerprint: expectedBindingFingerprint,
      normalizedBaseUrl: urlCheck.normalizedBaseUrl,
      protocol,
      authMode: "desktop_keychain",
      apiKey,
    });
  }
  return { stateKey, workerInstanceId, bindings };
}

function buildModelsMap(models: ApiProfileModelSpec[]): Map<string, ApiProfileModelSpec> {
  const map = new Map<string, ApiProfileModelSpec>();
  if (!Array.isArray(models)) return map;
  for (const item of models) {
    if (!item || typeof item !== "object" || typeof item.id !== "string") continue;
    const id = item.id.trim();
    if (!id || id !== item.id) continue;
    const maxOutputTokens =
      typeof item.maxOutputTokens === "number" &&
      Number.isInteger(item.maxOutputTokens) &&
      item.maxOutputTokens > 0
        ? item.maxOutputTokens
        : undefined;
    const contextWindow =
      typeof item.contextWindow === "number" &&
      Number.isInteger(item.contextWindow) &&
      item.contextWindow >= 512
        ? item.contextWindow
        : undefined;
    map.set(id, {
      id,
      ...(typeof item.label === "string" && item.label.trim() ? { label: item.label.trim() } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(item.supportsVision === true ? { supportsVision: true } : {}),
    });
  }
  return map;
}

export function resolveApiBindings(input: {
  workerInstanceId: string;
  profiles: ApiProfileInfo[];
  expectedRemoteOrigin: string;
  desktopSync: DesktopSyncState | null;
  authFilePath: string;
  env?: NodeJS.ProcessEnv;
}): {
  configured: ConfiguredApiProfileStatus[];
  verified: Map<string, VerifiedApiBinding>;
} {
  const env = input.env ?? process.env;
  const workerInstanceId = input.workerInstanceId.trim();
  const configured: ConfiguredApiProfileStatus[] = [];
  const verified = new Map<string, VerifiedApiBinding>();
  if (!workerInstanceId || !Array.isArray(input.profiles)) {
    return { configured, verified };
  }
  const envRecords = readEnvAuthorizations(input.authFilePath);

  for (const profile of input.profiles) {
    if (!profile || !profile.enabled) continue;
    if (!API_PROFILE_ID_PATTERN.test(profile.id)) continue;
    const protocol = parseSupportedProtocol(profile.protocol);
    if (!protocol) continue;
    const urlCheck = normalizeApiBaseUrl(profile.baseUrl);
    if (!urlCheck.ok) continue;
    const models = buildModelsMap(profile.models);
    if (models.size === 0) continue;

    if (profile.authMode === "desktop_keychain") {
      if (profile.envVarName) continue;
      const expectedConfigFingerprint = computeConfigFingerprint({
        profileId: profile.id,
        normalizedBaseUrl: urlCheck.normalizedBaseUrl,
        protocol,
        authMode: "desktop_keychain",
      });
      if (profile.configFingerprint !== expectedConfigFingerprint) continue;
      if (!input.desktopSync || input.desktopSync.workerInstanceId !== workerInstanceId) continue;
      const injected = input.desktopSync.bindings.get(profile.id);
      if (!injected) continue;
      if (
        injected.configFingerprint !== expectedConfigFingerprint ||
        injected.normalizedBaseUrl !== urlCheck.normalizedBaseUrl ||
        injected.protocol !== protocol ||
        injected.scope.workerInstanceId !== workerInstanceId ||
        injected.scope.stateKey !== input.desktopSync.stateKey ||
        !injected.apiKey.trim()
      ) {
        continue;
      }
      const recomputedBinding = computeBindingFingerprint({
        profileId: profile.id,
        scope: injected.scope,
        configFingerprint: expectedConfigFingerprint,
        normalizedBaseUrl: urlCheck.normalizedBaseUrl,
        protocol,
        authMode: "desktop_keychain",
      });
      if (injected.bindingFingerprint !== recomputedBinding) continue;

      configured.push({
        profileId: profile.id,
        configFingerprint: expectedConfigFingerprint,
      });
      verified.set(profile.id, {
        profileId: profile.id,
        configFingerprint: expectedConfigFingerprint,
        bindingFingerprint: injected.bindingFingerprint,
        scope: injected.scope,
        normalizedBaseUrl: urlCheck.normalizedBaseUrl,
        protocol,
        authMode: "desktop_keychain",
        apiKey: injected.apiKey.trim(),
        models,
      });
      continue;
    }

    if (profile.authMode === "env") {
      const envVarName = typeof profile.envVarName === "string" ? profile.envVarName.trim() : "";
      if (!LLM_ENV_VAR_PATTERN.test(envVarName)) continue;
      const expectedConfigFingerprint = computeConfigFingerprint({
        profileId: profile.id,
        normalizedBaseUrl: urlCheck.normalizedBaseUrl,
        protocol,
        authMode: "env",
        envVarName,
      });
      if (profile.configFingerprint !== expectedConfigFingerprint) continue;
      const matched = envRecords.find(
        (record) =>
          record.profileId === profile.id &&
          record.authMode === "env" &&
          record.protocol === protocol &&
          record.normalizedBaseUrl === urlCheck.normalizedBaseUrl &&
          record.envVarName === envVarName &&
          record.configFingerprint === expectedConfigFingerprint &&
          record.scope.mode === "remote" &&
          record.scope.origin === input.expectedRemoteOrigin &&
          record.scope.workerInstanceId === workerInstanceId,
      );
      if (!matched) continue;
      const rawKey = env[envVarName];
      if (typeof rawKey !== "string" || !rawKey.trim()) continue;
      configured.push({
        profileId: profile.id,
        configFingerprint: expectedConfigFingerprint,
      });
      verified.set(profile.id, {
        profileId: profile.id,
        configFingerprint: expectedConfigFingerprint,
        bindingFingerprint: matched.bindingFingerprint,
        scope: matched.scope,
        normalizedBaseUrl: urlCheck.normalizedBaseUrl,
        protocol,
        authMode: "env",
        envVarName,
        apiKey: rawKey.trim(),
        models,
      });
    }
  }

  return { configured, verified };
}
