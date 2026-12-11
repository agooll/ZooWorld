// Aster 健康协议合同（三端唯一来源）。
// Worker 的 /api/health 按此声明版本与能力；桌面远端入口按同一合同做启动前预检。
// 该文件是纯 JS，供 Worker（经 protocol index 重导出）与 Electron main 进程共同加载；
// 构建脚本会把它复制到 dist-desktop/protocol-health.mjs，避免打包时丢失。

/** 当前健康协议版本；桌面端只接受完全相同版本。 */
export const HEALTH_PROTOCOL_VERSION = "2026-11-09.p2a2.1";

/** 远端桌面入口至少要求的能力；审批安全本身仍由 P2A-1 的完整绑定保证。 */
export const HEALTH_CAPABILITIES = Object.freeze(["approval.ack.v1", "desktop.remote.v1"]);

/**
 * 校验 /api/health 返回的 JSON 是否满足本片合同。
 * 只做部署兼容声明检查，不是身份认证，也不证明 ACP 可用。
 * @param {unknown} payload
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function validateHealthPayload(payload) {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, reason: "invalid_payload" };
  }
  const record = /** @type {Record<string, unknown>} */ (payload);
  if (record.ok !== true) return { ok: false, reason: "not_ok" };
  if (record.service !== "aster") return { ok: false, reason: "wrong_service" };
  if (record.protocolVersion !== HEALTH_PROTOCOL_VERSION) return { ok: false, reason: "protocol_mismatch" };
  if (!Array.isArray(record.capabilities)) return { ok: false, reason: "missing_capabilities" };
  const capabilities = record.capabilities.filter((item) => typeof item === "string");
  for (const required of HEALTH_CAPABILITIES) {
    if (!capabilities.includes(required)) return { ok: false, reason: `missing_capability:${required}` };
  }
  return { ok: true };
}
