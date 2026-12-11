import type { ApiProfileInfo, EngineInfo, ServerEvent } from "../../../packages/protocol/src/index.ts";
import { asNumber, asString, jsonResponse, type Row } from "./do-utils.ts";
import { apiProfileFromRow, parseConfiguredApiProfiles } from "./api-profile-mapping.ts";
import { parseApiProfilePayload } from "./api-profile-validation.ts";

export interface ApiProfileStoreHost {
  sql: SqlStorage;
  query<T extends Row>(sql: string, ...args: unknown[]): T[];
  one<T extends Row>(sql: string, ...args: unknown[]): T | undefined;
  publish(kind: ServerEvent["kind"], payload: Record<string, unknown>): void;
  sendToDaemon(message: { type: "api.profiles.sync"; workerInstanceId: string; profiles: ApiProfileInfo[] }, target: { daemonId: string; connectionEpoch: number }): boolean;
  workerInstanceId(): string;
  engine(): EngineInfo;
  syncDefaultBotsToApiModel?: () => void;
}

export function listApiProfiles(host: ApiProfileStoreHost): ApiProfileInfo[] {
  return host.query<Row>("SELECT * FROM api_profiles ORDER BY updated_at DESC, id ASC")
    .map((row) => apiProfileFromRow(row));
}

export function apiProfileById(host: ApiProfileStoreHost, profileId: string): ApiProfileInfo | undefined {
  const row = host.one<Row>("SELECT * FROM api_profiles WHERE id = ?", profileId);
  return row ? apiProfileFromRow(row) : undefined;
}

export function listOnlineDaemonRows(host: ApiProfileStoreHost): Row[] {
  return host.query<Row>(
    `SELECT * FROM daemons WHERE status <> 'offline'
     ORDER BY CASE WHEN daemon_id = 'local' THEN 0 ELSE 1 END, connected_at ASC`,
  );
}

export function readyDaemonsForProfile(
  host: ApiProfileStoreHost,
  profileId: string,
  configFingerprint: string,
): Array<{ daemonId: string; connectionEpoch: number }> {
  const ready: Array<{ daemonId: string; connectionEpoch: number }> = [];
  for (const row of listOnlineDaemonRows(host)) {
    const configured = parseConfiguredApiProfiles(row.configured_api_profiles_json);
    if (configured.some((item) => item.profileId === profileId && item.configFingerprint === configFingerprint)) {
      ready.push({
        daemonId: asString(row.daemon_id),
        connectionEpoch: asNumber(row.connection_epoch),
      });
    }
  }
  return ready;
}

export function syncApiProfilesToDaemons(host: ApiProfileStoreHost): void {
  const payload = {
    type: "api.profiles.sync" as const,
    workerInstanceId: host.workerInstanceId(),
    profiles: listApiProfiles(host),
  };
  for (const row of listOnlineDaemonRows(host)) {
    host.sendToDaemon(payload, {
      daemonId: asString(row.daemon_id),
      connectionEpoch: asNumber(row.connection_epoch),
    });
  }
}

export function createApiProfile(host: ApiProfileStoreHost, body: unknown): Response {
  const id = crypto.randomUUID();
  const parsed = parseApiProfilePayload(body, "create", id);
  if (!parsed.ok) return parsed.response;
  const now = Date.now();
  const v = parsed.value;
  host.sql.exec(
    `INSERT INTO api_profiles(id, name, protocol, base_url, models_json, auth_mode, env_var_name, enabled, version, config_fingerprint, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    id,
    v.name,
    v.protocol,
    v.baseUrl,
    JSON.stringify(v.models),
    v.authMode,
    v.envVarName ?? null,
    v.enabled ? 1 : 0,
    v.configFingerprint,
    now,
  );
  const profile = apiProfileById(host, id)!;
  host.publish("api_profile.upsert", { profile });
  host.syncDefaultBotsToApiModel?.();
  host.publish("engine.updated", { engine: host.engine() });
  syncApiProfilesToDaemons(host);
  return jsonResponse({ workerInstanceId: host.workerInstanceId(), profile }, 201);
}

export function updateApiProfile(host: ApiProfileStoreHost, profileId: string, body: unknown): Response {
  const current = apiProfileById(host, profileId);
  if (!current) return jsonResponse({ error: "API 配置不存在", code: "API_PROFILE_NOT_FOUND" }, 404);
  const parsed = parseApiProfilePayload(body, "update", profileId, current);
  if (!parsed.ok) return parsed.response;
  const v = parsed.value;
  const now = Date.now();
  const cas = host.sql.exec(
    `UPDATE api_profiles
     SET name = ?, protocol = ?, base_url = ?, models_json = ?, auth_mode = ?, env_var_name = ?, enabled = ?,
         version = version + 1, config_fingerprint = ?, updated_at = ?
     WHERE id = ? AND version = ?`,
    v.name,
    v.protocol,
    v.baseUrl,
    JSON.stringify(v.models),
    v.authMode,
    v.envVarName ?? null,
    v.enabled ? 1 : 0,
    v.configFingerprint,
    now,
    profileId,
    v.expectedVersion!,
  );
  if (cas.rowsWritten === 0) {
    const latest = apiProfileById(host, profileId);
    return jsonResponse({
      error: "API 配置已被其他操作修改，请刷新后重试",
      code: "VERSION_CONFLICT",
      currentVersion: latest?.version ?? current.version,
      profile: latest,
    }, 409);
  }
  const profile = apiProfileById(host, profileId)!;
  host.publish("api_profile.upsert", { profile });
  host.syncDefaultBotsToApiModel?.();
  host.publish("engine.updated", { engine: host.engine() });
  syncApiProfilesToDaemons(host);
  return jsonResponse({ workerInstanceId: host.workerInstanceId(), profile });
}

export function deleteApiProfile(host: ApiProfileStoreHost, profileId: string, expectedVersion?: number): Response {
  const current = apiProfileById(host, profileId);
  if (!current) return jsonResponse({ error: "API 配置不存在", code: "API_PROFILE_NOT_FOUND" }, 404);
  if (expectedVersion !== undefined) {
    if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
      return jsonResponse({ error: "expectedVersion 无效", code: "CLIENT_OUTDATED" }, 400);
    }
    if (current.version !== expectedVersion) {
      return jsonResponse({
        error: "API 配置已被其他操作修改，请刷新后重试",
        code: "VERSION_CONFLICT",
        currentVersion: current.version,
        profile: current,
      }, 409);
    }
  }
  host.sql.exec("DELETE FROM api_profiles WHERE id = ?", profileId);
  host.publish("api_profile.delete", { profileId });
  host.syncDefaultBotsToApiModel?.();
  host.publish("engine.updated", { engine: host.engine() });
  syncApiProfilesToDaemons(host);
  return jsonResponse({ ok: true, profileId, workerInstanceId: host.workerInstanceId() });
}
