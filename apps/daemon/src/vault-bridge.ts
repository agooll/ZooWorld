import { execFileSync } from "node:child_process";
import type { VaultStatusInfo } from "../../../packages/protocol/src/index.ts";

/**
 * 只读探测本机 Bitwarden CLI (`bw`) 可用与解锁状态。
 * 严格禁止读取、记录或向模型 Prompt 注入任何明文密码或会话令牌。
 */
export function probeBitwardenVaultStatus(execRunner?: (cmd: string, args: string[]) => string): VaultStatusInfo {
  const runner = execRunner ?? ((cmd, args) => execFileSync(cmd, args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: 4_000,
    stdio: ["ignore", "pipe", "pipe"],
  }));
  try {
    const raw = runner("bw", ["status"]);
    const parsed = JSON.parse(raw) as { status?: string; serverUrl?: string };
    const status = parsed.status === "unlocked"
      ? "unlocked"
      : parsed.status === "locked"
        ? "locked"
        : "unauthenticated";
    return {
      provider: "bitwarden",
      installed: true,
      status,
      detail: status === "unlocked"
        ? "本机 Bitwarden CLI 已解锁（仅用于安全引用，不导出明文）"
        : status === "locked"
          ? "已检测到 Bitwarden CLI，当前已锁定"
          : "已检测到 Bitwarden CLI，尚未登录",
    };
  } catch (error) {
    const e = error as { code?: string; message?: string };
    if (e.code === "ENOENT" || /not found|不是内部或外部命令/i.test(String(e.message ?? ""))) {
      return {
        provider: "bitwarden",
        installed: false,
        status: "uninstalled",
        detail: "未检测到 bw（Bitwarden CLI），安装后可安全管理登录凭据而不写入 Prompt",
      };
    }
    return {
      provider: "bitwarden",
      installed: true,
      status: "error",
      detail: "读取 Bitwarden 状态失败（已安全忽略）",
    };
  }
}
