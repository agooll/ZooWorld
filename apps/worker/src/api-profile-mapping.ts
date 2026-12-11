import {
  API_PROTOCOLS,
  type ApiAuthMode,
  type ApiProfileInfo,
  type ApiProfileModelSpec,
  type ApiProtocol,
  type ConfiguredApiProfileStatus,
} from "../../../packages/protocol/src/index.ts";
import { asNumber, asString, type Row } from "./do-utils.ts";

function sanitizeRowProtocol(value: unknown): ApiProtocol {
  return typeof value === "string" && (API_PROTOCOLS as readonly string[]).includes(value)
    ? (value as ApiProtocol)
    : "openai-compatible";
}

/** API 配置行的唯一映射入口。 */
export function apiProfileFromRow(row: Row): ApiProfileInfo {
  let models: ApiProfileModelSpec[] = [];
  try {
    const parsed = JSON.parse(asString(row.models_json, "[]")) as unknown;
    if (Array.isArray(parsed)) {
      models = parsed.filter((item): item is ApiProfileModelSpec =>
        Boolean(item) && typeof item === "object" && typeof (item as ApiProfileModelSpec).id === "string");
    }
  } catch {
    models = [];
  }
  const authMode: ApiAuthMode = row.auth_mode === "env" ? "env" : "desktop_keychain";
  const envVarName = authMode === "env" && typeof row.env_var_name === "string" && row.env_var_name
    ? row.env_var_name
    : undefined;
  return {
    id: asString(row.id),
    name: asString(row.name),
    protocol: sanitizeRowProtocol(row.protocol),
    baseUrl: asString(row.base_url),
    models,
    authMode,
    ...(envVarName ? { envVarName } : {}),
    enabled: row.enabled === 1 || row.enabled === true,
    version: asNumber(row.version, 1),
    configFingerprint: asString(row.config_fingerprint),
    updatedAt: asNumber(row.updated_at),
  };
}

/** daemon 上报的已配置档案：去重、丢弃缺字段的条目，永不抛出。 */
export function parseConfiguredApiProfiles(raw: unknown): ConfiguredApiProfileStatus[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const list: ConfiguredApiProfileStatus[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const record = item as Record<string, unknown>;
      if (typeof record.profileId !== "string" || typeof record.configFingerprint !== "string") continue;
      const profileId = record.profileId.trim();
      const configFingerprint = record.configFingerprint.trim();
      if (!profileId || !configFingerprint) continue;
      const dedupeKey = `${profileId}:${configFingerprint}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      list.push({ profileId, configFingerprint });
    }
    return list;
  } catch {
    return [];
  }
}
