import type { GoalProbeResult } from "../../../packages/protocol/src/index.ts";
import { redactText } from "./trace.ts";

/**
 * 探针回执来自本地 daemon，诊断字段不是可信输入。
 *
 * 持久化前必须收敛为固定枚举并脱敏：
 * - id/kind/path/status 是规格身份与结论，必须原样保留，否则会破坏回执匹配；
 * - code 只允许已知探针枚举，未知值统一为 PROBE_DIAGNOSTIC；
 * - message 只保留脱敏后的诊断，不写入文件正文、实际字段值或 expected。
 */

const PROBE_RESULT_CODES = new Set([
  "INVALID_PATH",
  "PATH_ESCAPE",
  "NOT_FOUND",
  "SYMLINK_REJECTED",
  "NOT_REGULAR_FILE",
  "READ_FAILED",
  "FILE_TOO_LARGE",
  "MISSING_TEXT",
  "JSON_INVALID",
  "JSON_PATH_MISSING",
  "JSON_VALUE_MISMATCH",
  "WORKSPACE_UNAVAILABLE",
  "PROBE_INTERNAL_ERROR",
  "PROBE_DIAGNOSTIC",
]);

const VERIFICATION_CODES = new Set([
  ...PROBE_RESULT_CODES,
  "PROBE_FAILED",
  "PROBE_UNVERIFIABLE",
  "VERIFY_UNAVAILABLE",
  "VERIFY_SEND_FAILED",
  "VERIFY_TIMEOUT",
  "SPEC_INVALID",
  "GOAL_ENDED",
  "WORKSPACE_CHANGED",
  "STALE_ATTEMPT",
  "SUPERSEDED",
  "GOAL_CANCELLED",
  "VERIFY_DIAGNOSTIC",
]);

const PROBE_STATUSES = new Set(["pass", "fail", "unverifiable"]);

function enumCode(value: string | undefined, allowed: Set<string>, fallback: string): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  if (!normalized) return undefined;
  return allowed.has(normalized) ? normalized : fallback;
}

export function sanitizeProbeCode(value: string | undefined): string | undefined {
  return enumCode(value, PROBE_RESULT_CODES, "PROBE_DIAGNOSTIC");
}

export function sanitizeVerificationCode(value: string | undefined): string | undefined {
  return enumCode(value, VERIFICATION_CODES, "VERIFY_DIAGNOSTIC");
}

export function sanitizeProbeMessage(value: string | undefined, max = 300): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  return redactText(value, max) || undefined;
}

/** 只允许诊断字段变化，规格身份和回执结论保持原样。 */
export function sanitizeProbeResults(results: GoalProbeResult[], limit = 20): GoalProbeResult[] {
  return results.slice(0, limit).map((item) => {
    const status = PROBE_STATUSES.has(item.status) ? item.status : "unverifiable";
    const code = sanitizeProbeCode(item.code);
    const message = sanitizeProbeMessage(item.message);
    return {
      id: item.id,
      kind: item.kind,
      path: item.path,
      status,
      ...(code ? { code } : {}),
      ...(message ? { message } : {}),
    };
  });
}
