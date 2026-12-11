import {
  API_AUTH_MODES,
  API_PROTOCOLS,
  LLM_ENV_VAR_PATTERN,
  MAX_API_PROFILE_MODELS,
  computeConfigFingerprint,
  findSecretFieldPaths,
  formatPiModelId,
  normalizeApiBaseUrl,
} from "../../../packages/protocol/src/index.ts";
import type { ApiAuthMode, ApiProfileInfo, ApiProfileModelSpec, ApiProtocol } from "../../../packages/protocol/src/index.ts";
import { jsonResponse } from "./do-utils.ts";

export type ApiProfilePayloadResult =
  | {
      ok: true;
      value: {
        name: string;
        protocol: ApiProtocol;
        baseUrl: string;
        models: ApiProfileModelSpec[];
        authMode: ApiAuthMode;
        envVarName?: string;
        enabled: boolean;
        configFingerprint: string;
        expectedVersion?: number;
      };
    }
  | { ok: false; response: Response };

/**
 * API 配置的唯一校验入口：字段白名单、密钥禁用、URL 归一化、模型去重与版本 CAS 都在这里完成。
 */
export function parseApiProfilePayload(
  body: unknown,
  mode: "create" | "update",
  profileId: string,
  current?: ApiProfileInfo,
): ApiProfilePayloadResult {
  const fail = (status: number, code: string, error: string, extra: Record<string, unknown> = {}) =>
    ({ ok: false as const, response: jsonResponse({ error, code, ...extra }, status) });
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return fail(400, "INVALID_API_PROFILE", "API 配置请求体无效");
  }
  const secretPaths = findSecretFieldPaths(body);
  if (secretPaths.length > 0) {
    return fail(400, "SECRET_FIELD_FORBIDDEN", `请求包含不允许的敏感字段（${secretPaths.join("、")}），明文密钥只能保存在本机环境或桌面钥匙串`);
  }
  const record = body as Record<string, unknown>;
  const allowed = new Set(mode === "update"
    ? ["expectedVersion", "name", "protocol", "baseUrl", "models", "authMode", "envVarName", "enabled"]
    : ["name", "protocol", "baseUrl", "models", "authMode", "envVarName", "enabled"]);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      return fail(400, "INVALID_API_PROFILE", `不支持的字段：${key}`);
    }
  }
  let expectedVersion: number | undefined;
  if (mode === "update") {
    if (typeof record.expectedVersion !== "number" || !Number.isInteger(record.expectedVersion) || record.expectedVersion < 1) {
      return fail(400, "CLIENT_OUTDATED", "缺少或无效的 expectedVersion，请刷新后重试");
    }
    expectedVersion = record.expectedVersion;
    if (current && current.version !== expectedVersion) {
      return fail(409, "VERSION_CONFLICT", "API 配置已被其他操作修改，请刷新后重试", {
        currentVersion: current.version,
        profile: current,
      });
    }
  }

  const rawName = record.name !== undefined ? record.name : current?.name;
  if (typeof rawName !== "string" || !rawName.trim() || rawName.trim().length > 60) {
    return fail(400, "INVALID_API_PROFILE", "接口名称需为 1-60 个字符");
  }
  const name = rawName.trim();

  const rawProtocol = record.protocol !== undefined ? record.protocol : (current?.protocol ?? "openai-compatible");
  if (typeof rawProtocol !== "string" || !(API_PROTOCOLS as readonly string[]).includes(rawProtocol)) {
    return fail(400, "INVALID_API_PROFILE", "协议仅支持 openai-compatible、anthropic-messages 或 google-generative-ai");
  }
  const protocol = rawProtocol as ApiProtocol;

  const rawBaseUrl = record.baseUrl !== undefined ? record.baseUrl : current?.baseUrl;
  const normalizedUrl = normalizeApiBaseUrl(rawBaseUrl);
  if (!normalizedUrl.ok) {
    return fail(400, "INVALID_API_BASE_URL", normalizedUrl.error);
  }
  const baseUrl = normalizedUrl.normalizedBaseUrl;

  let models: ApiProfileModelSpec[];
  if (record.models !== undefined) {
    if (!Array.isArray(record.models) || record.models.length === 0) {
      return fail(400, "INVALID_API_PROFILE", "至少配置 1 个模型 ID");
    }
    const seenIds = new Set<string>();
    models = [];
    for (const item of record.models) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return fail(400, "INVALID_API_PROFILE", "模型项格式无效");
      }
      const modelRec = item as Record<string, unknown>;
      for (const k of Object.keys(modelRec)) {
        if (!["id", "label", "maxOutputTokens", "contextWindow", "supportsVision"].includes(k)) {
          return fail(400, "INVALID_API_PROFILE", `模型项包含不支持字段：${k}`);
        }
      }
      if (typeof modelRec.id !== "string") {
        return fail(400, "INVALID_API_PROFILE", "模型 ID 必须是字符串");
      }
      const id = modelRec.id.trim();
      if (!id || id.length > 200 || /[\r\n\0]/.test(id)) {
        return fail(400, "INVALID_API_PROFILE", "模型 ID 无效或过长");
      }
      try {
        formatPiModelId(profileId, id);
      } catch (err) {
        return fail(400, "INVALID_API_PROFILE", err instanceof Error ? err.message : "模型 ID 无效");
      }
      let label: string | undefined;
      if (modelRec.label !== undefined) {
        if (typeof modelRec.label !== "string") return fail(400, "INVALID_API_PROFILE", "模型显示名称必须是字符串");
        const trimmedLabel = modelRec.label.trim();
        if (trimmedLabel.length > 120) return fail(400, "INVALID_API_PROFILE", "模型显示名称过长");
        if (trimmedLabel) label = trimmedLabel;
      }
      let maxOutputTokens: number | undefined;
      if (modelRec.maxOutputTokens !== undefined) {
        if (typeof modelRec.maxOutputTokens !== "number" || !Number.isInteger(modelRec.maxOutputTokens) || modelRec.maxOutputTokens < 1 || modelRec.maxOutputTokens > 1_000_000) {
          return fail(400, "INVALID_API_PROFILE", "maxOutputTokens 必须是 1..1000000 的整数");
        }
        maxOutputTokens = modelRec.maxOutputTokens;
      }
      let contextWindow: number | undefined;
      if (modelRec.contextWindow !== undefined) {
        if (typeof modelRec.contextWindow !== "number" || !Number.isInteger(modelRec.contextWindow) || modelRec.contextWindow < 512 || modelRec.contextWindow > 10_000_000) {
          return fail(400, "INVALID_API_PROFILE", "contextWindow 必须是 512..10000000 的整数");
        }
        contextWindow = modelRec.contextWindow;
      }
      let supportsVision: boolean | undefined;
      if (modelRec.supportsVision !== undefined) {
        if (typeof modelRec.supportsVision !== "boolean") {
          return fail(400, "INVALID_API_PROFILE", "supportsVision 必须是布尔值");
        }
        supportsVision = modelRec.supportsVision;
      }
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      models.push({
        id,
        ...(label !== undefined ? { label } : {}),
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(supportsVision !== undefined ? { supportsVision } : {}),
      });
    }
    if (models.length === 0 || models.length > MAX_API_PROFILE_MODELS) {
      return fail(400, "INVALID_API_PROFILE", `模型数量需为 1-${MAX_API_PROFILE_MODELS} 个`);
    }
  } else if (current) {
    models = current.models;
  } else {
    return fail(400, "INVALID_API_PROFILE", "缺少模型列表");
  }

  const rawAuthMode = record.authMode !== undefined ? record.authMode : current?.authMode;
  if (typeof rawAuthMode !== "string" || !(API_AUTH_MODES as readonly string[]).includes(rawAuthMode)) {
    return fail(400, "INVALID_API_PROFILE", "认证方式必须是 desktop_keychain 或 env");
  }
  const authMode = rawAuthMode as ApiAuthMode;

  let envVarName: string | undefined;
  if (authMode === "env") {
    const candidate = record.envVarName !== undefined ? record.envVarName : current?.envVarName;
    if (typeof candidate !== "string" || !LLM_ENV_VAR_PATTERN.test(candidate.trim())) {
      return fail(400, "INVALID_ENV_VAR_NAME", "env 认证方式必须提供符合 ASTER_LLM_KEY_* 格式的环境变量名");
    }
    envVarName = candidate.trim();
  } else {
    if (record.envVarName !== undefined && record.envVarName !== null && record.envVarName !== "") {
      return fail(400, "INVALID_ENV_VAR_NAME", "desktop_keychain 认证方式不允许设置 envVarName");
    }
    envVarName = undefined;
  }

  const rawEnabled = record.enabled !== undefined ? record.enabled : (current ? current.enabled : true);
  if (typeof rawEnabled !== "boolean") {
    return fail(400, "INVALID_API_PROFILE", "enabled 必须是布尔值");
  }
  const enabled = rawEnabled;

  const configFingerprint = computeConfigFingerprint({
    profileId,
    normalizedBaseUrl: baseUrl,
    protocol,
    authMode,
    envVarName: envVarName ?? null,
  });

  return {
    ok: true,
    value: {
      name,
      protocol,
      baseUrl,
      models,
      authMode,
      ...(envVarName ? { envVarName } : {}),
      enabled,
      configFingerprint,
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    },
  };
}
