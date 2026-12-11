import type { CloudToDaemon, DaemonToCloud } from "../../../packages/protocol/src/index.ts";
import { jsonResponse } from "./do-utils.ts";
import {
  apiProfileById,
  listOnlineDaemonRows,
  readyDaemonsForProfile,
  type ApiProfileStoreHost,
} from "./api-profile-store.ts";

export interface ApiProfileProbeHost extends Omit<ApiProfileStoreHost, "sendToDaemon"> {
  sendToDaemon(message: CloudToDaemon, target?: number | { daemonId?: string; connectionEpoch?: number }): boolean;
  primaryDaemonId(): string | undefined;
  apiProfileTestWaits: Map<string, {
    resolve: (value: Extract<DaemonToCloud, { type: "api.profile.test.response" }>) => void;
    timer: ReturnType<typeof setTimeout>;
  }>;
  apiProfileModelsWaits: Map<string, {
    daemonId: string;
    connectionEpoch: number;
    resolve: (value: Extract<DaemonToCloud, { type: "api.profile.models.response" }>) => void;
    timer: ReturnType<typeof setTimeout>;
  }>;
}

export async function testApiProfile(
  host: ApiProfileProbeHost,
  profileId: string,
  body: unknown,
): Promise<Response> {
  const profile = apiProfileById(host, profileId);
  if (!profile) return jsonResponse({ error: "API 配置不存在", code: "API_PROFILE_NOT_FOUND" }, 404);
  if (!profile.enabled) {
    return jsonResponse({ error: "API 配置已停用，请先启用后再测试。", code: "API_PROFILE_DISABLED" }, 409);
  }
  let modelId: string | undefined;
  if (body !== undefined && body !== null) {
    if (typeof body !== "object" || Array.isArray(body)) {
      return jsonResponse({ error: "测试请求格式无效", code: "INVALID_API_PROFILE_TEST" }, 400);
    }
    const record = body as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (key !== "modelId") {
        return jsonResponse({ error: `不支持的字段：${key}`, code: "INVALID_API_PROFILE_TEST" }, 400);
      }
    }
    if (record.modelId !== undefined) {
      if (typeof record.modelId !== "string" || !record.modelId.trim() || record.modelId.length > 200) {
        return jsonResponse({ error: "modelId 无效", code: "INVALID_API_PROFILE_TEST" }, 400);
      }
      modelId = record.modelId.trim();
      if (!profile.models.some((item) => item.id === modelId)) {
        return jsonResponse({ error: "目标模型不在该 API 配置的模型列表中", code: "MODEL_UNAVAILABLE" }, 400);
      }
    }
  }

  const ready = readyDaemonsForProfile(host, profile.id, profile.configFingerprint);
  if (ready.length === 0) {
    const anyOnline = listOnlineDaemonRows(host).length > 0;
    return jsonResponse({
      error: anyOnline
        ? "在线执行端尚未完成该 API 配置的密钥或环境变量授权，连接无法验证。"
        : "没有在线执行端，连接无法验证；请先启动本地 daemon。",
      code: "API_DAEMON_NOT_READY",
    }, 409);
  }
  const primaryId = host.primaryDaemonId();
  const target = ready.find((item) => item.daemonId === primaryId) ?? ready[0]!;
  const requestId = crypto.randomUUID();
  const sent = host.sendToDaemon(
    {
      type: "api.profile.test",
      requestId,
      profileId: profile.id,
      configFingerprint: profile.configFingerprint,
      ...(modelId ? { modelId } : {}),
    },
    { daemonId: target.daemonId, connectionEpoch: target.connectionEpoch },
  );
  if (!sent) {
    return jsonResponse({ error: "测试请求未能送达本地执行端，请稍后重试。", code: "DAEMON_UNAVAILABLE" }, 503);
  }

  const response = await new Promise<Extract<DaemonToCloud, { type: "api.profile.test.response" }>>((resolve) => {
    const timer = setTimeout(() => {
      host.apiProfileTestWaits.delete(requestId);
      resolve({
        type: "api.profile.test.response",
        requestId,
        profileId: profile.id,
        configFingerprint: profile.configFingerprint,
        ok: false,
        errorCategory: "network",
        message: "连接测试超时（15 秒），未得到执行端结果。",
      });
    }, 15_000);
    host.apiProfileTestWaits.set(requestId, { resolve, timer });
  });
  host.apiProfileTestWaits.delete(requestId);
  const reply = response as Extract<DaemonToCloud, { type: "api.profile.test.response" }>;
  if (reply.profileId !== profile.id || reply.configFingerprint !== profile.configFingerprint) {
    return jsonResponse({ error: "执行端回执与当前配置不匹配，连接仍未验证。", code: "API_PROFILE_TEST_MISMATCH" }, 409);
  }
  return jsonResponse({
    profileId: profile.id,
    ...(reply.modelId ? { modelId: reply.modelId } : {}),
    ok: reply.ok,
    ...(reply.statusCode !== undefined ? { statusCode: reply.statusCode } : {}),
    ...(reply.errorCategory ? { errorCategory: reply.errorCategory } : {}),
    message: reply.message,
    latencyMs: reply.latencyMs,
  });
}

export async function discoverApiProfileModels(
  host: ApiProfileProbeHost,
  profileId: string,
): Promise<Response> {
  const profile = apiProfileById(host, profileId);
  if (!profile) return jsonResponse({ error: "API 配置不存在", code: "API_PROFILE_NOT_FOUND" }, 404);
  const ready = readyDaemonsForProfile(host, profile.id, profile.configFingerprint);
  if (ready.length === 0) {
    const anyOnline = listOnlineDaemonRows(host).length > 0;
    return jsonResponse({
      error: anyOnline
        ? "在线执行端尚未完成该 API 配置的密钥授权，请先保存密钥后再拉取模型。"
        : "没有在线执行端，暂时无法拉取模型列表；请先启动本地 daemon。",
      code: "API_DAEMON_NOT_READY",
    }, 409);
  }
  const primaryId = host.primaryDaemonId();
  const target = ready.find((item) => item.daemonId === primaryId) ?? ready[0]!;
  const requestId = crypto.randomUUID();
  const response = new Promise<Extract<DaemonToCloud, { type: "api.profile.models.response" }>>((resolve) => {
    const timer = setTimeout(() => {
      host.apiProfileModelsWaits.delete(requestId);
      resolve({ type: "api.profile.models.response", requestId, ok: false, error: "上游模型目录拉取超时（12 秒）。" });
    }, 12_000);
    host.apiProfileModelsWaits.set(requestId, { daemonId: target.daemonId, connectionEpoch: target.connectionEpoch, resolve, timer });
  });
  const sent = host.sendToDaemon({
    type: "api.profile.models.request",
    requestId,
    profileId: profile.id,
    workerInstanceId: host.workerInstanceId(),
  }, { daemonId: target.daemonId, connectionEpoch: target.connectionEpoch });
  if (!sent) {
    const pending = host.apiProfileModelsWaits.get(requestId);
    if (pending) clearTimeout(pending.timer);
    host.apiProfileModelsWaits.delete(requestId);
    return jsonResponse({ error: "拉取请求未能送达本地执行端，请稍后重试。", code: "DAEMON_UNAVAILABLE" }, 503);
  }
  const reply = await response;
  if (apiProfileById(host, profileId)?.version !== profile.version) {
    return jsonResponse({ error: "接口配置已更新，请重新拉取模型。", code: "VERSION_CONFLICT" }, 409);
  }
  if (!reply.ok) {
    return jsonResponse({ error: reply.error || "无法拉取上游模型列表" }, 400);
  }
  return jsonResponse({ models: reply.models ?? [] });
}
