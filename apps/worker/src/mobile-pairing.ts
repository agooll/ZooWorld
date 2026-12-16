import { probeSha256Hex as sha256Hex } from "../../../packages/protocol/src/index.ts";
import { asNumber, type Row } from "./do-utils.ts";

export interface MobilePairingHost {
  sql: SqlStorage;
  one(sql: string, ...args: unknown[]): Row | undefined;
}

const DEFAULT_PAIR_TTL_MS = 5 * 60 * 1000;
const MIN_PAIR_TTL_MS = 30 * 1000;
const MAX_PAIR_TTL_MS = 15 * 60 * 1000;

function generateUrlSafeCode(byteLength = 24): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function createMobilePairingCode(
  host: MobilePairingHost,
  options: { label?: string; ttlMs?: number; now?: number } = {},
): { code: string; expiresAt: number; ttlSeconds: number } {
  const now = options.now ?? Date.now();
  const ttlMs = Math.max(MIN_PAIR_TTL_MS, Math.min(MAX_PAIR_TTL_MS, Math.trunc(options.ttlMs ?? DEFAULT_PAIR_TTL_MS)));
  const expiresAt = now + ttlMs;
  const code = generateUrlSafeCode(24);
  const codeHash = sha256Hex(code);
  const label = String(options.label ?? "mobile").slice(0, 60);

  // 顺手清理已过期或已消费超过 1 小时的旧记录
  host.sql.exec("DELETE FROM mobile_pair_codes WHERE expires_at <= ? OR (consumed_at IS NOT NULL AND consumed_at <= ?)", now, now - 3600_000);
  host.sql.exec(
    "INSERT INTO mobile_pair_codes(code_hash, label, created_at, expires_at, consumed_at) VALUES (?, ?, ?, ?, NULL)",
    codeHash,
    label,
    now,
    expiresAt,
  );
  return { code, expiresAt, ttlSeconds: Math.round(ttlMs / 1000) };
}

export function consumeMobilePairingCode(
  host: MobilePairingHost,
  rawCode: unknown,
  now = Date.now(),
): { ok: true } | { ok: false; error: string } {
  const code = typeof rawCode === "string" ? rawCode.trim() : "";
  if (code.length < 16 || code.length > 128) {
    return { ok: false, error: "配对码格式无效" };
  }
  const codeHash = sha256Hex(code);
  const row = host.one(
    "SELECT expires_at, consumed_at FROM mobile_pair_codes WHERE code_hash = ?",
    codeHash,
  );
  if (!row) return { ok: false, error: "配对码无效或已失效，请在桌面端重新生成二维码" };
  if (row.consumed_at != null) return { ok: false, error: "该一次性配对码已被使用，请重新生成" };
  if (asNumber(row.expires_at, 0) <= now) return { ok: false, error: "配对码已过期，请在桌面端重新生成二维码" };

  const updated = host.sql.exec(
    "UPDATE mobile_pair_codes SET consumed_at = ? WHERE code_hash = ? AND consumed_at IS NULL AND expires_at > ?",
    now,
    codeHash,
    now,
  );
  if ((updated.rowsWritten ?? 0) === 0) {
    return { ok: false, error: "配对码已被并发使用或已过期" };
  }
  return { ok: true };
}
