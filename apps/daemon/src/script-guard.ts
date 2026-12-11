import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { inspectPermissionPath } from "./workspaces.ts";

const MAX_SCRIPT_INSPECT_BYTES = 64 * 1024;
const SHELL_CHAIN_RE = /&&|\|\||[;|><`\r\n]|\$\(/;
const INTERPRETER_RE = /^(?:node|bun|deno|python3?|py|bash|sh|zsh|powershell|pwsh)(?:\.exe)?\s+(?:-(?:File|f)\s+)?([^\s"']+\.(?:mjs|cjs|js|ts|mts|py|sh|ps1))(?:\s|$)/i;
const RISKY_SCRIPT_CONTENT_RE =
  /\b(?:rm(?:dir)?(?:Sync)?|unlink(?:Sync)?|writeFile(?:Sync)?|appendFile(?:Sync)?|copyFile(?:Sync)?|rename(?:Sync)?|createWriteStream|fetch|curl|wget|Invoke-WebRequest|Invoke-RestMethod|spawn(?:Sync)?|exec(?:File)?(?:Sync)?|child_process|system|popen|subprocess|os\.remove|shutil\.rmtree|Remove-Item|Set-Content|Out-File|chmod(?:Sync)?|chown(?:Sync)?|sudo|eval|Function)\b/i;

export interface ScriptGuardInspection {
  matched: boolean;
  scriptPath?: string;
  scriptSha256?: string;
  safeReadOnly: boolean;
  reason?: string;
}

/**
 * 扫描本地命令行引用的单个工作区内脚本正文：计算 SHA256 指纹并在只读与高风险动词之间区分原因。
 */
export function inspectWorkspaceScript(
  workspace: string,
  command: string | undefined,
  cwd?: string,
): ScriptGuardInspection {
  if (!command || SHELL_CHAIN_RE.test(command)) {
    return { matched: false, safeReadOnly: false };
  }
  const match = INTERPRETER_RE.exec(command.trim());
  if (!match?.[1]) {
    return { matched: false, safeReadOnly: false };
  }
  const baseDir = cwd?.trim() ? resolve(workspace, cwd.trim()) : workspace;
  const checked = inspectPermissionPath(baseDir, workspace, match[1], { allowMissing: false });
  if (!checked.ok || !checked.realPath) {
    return {
      matched: true,
      safeReadOnly: false,
      reason: `脚本路径超出授权工作区或不可解析：${match[1]}`,
    };
  }
  const scriptPath = checked.realPath;
  try {
    const stat = statSync(scriptPath);
    if (!stat.isFile() || stat.size > MAX_SCRIPT_INSPECT_BYTES) {
      return {
        matched: true,
        scriptPath,
        safeReadOnly: false,
        reason: `脚本体积过大（>${MAX_SCRIPT_INSPECT_BYTES / 1024} KB）或非常规文件，需人工确认`,
      };
    }
    const content = readFileSync(scriptPath);
    const scriptSha256 = createHash("sha256").update(content).digest("hex");
    const text = content.toString("utf8");
    const hasRisky = RISKY_SCRIPT_CONTENT_RE.test(text);
    return {
      matched: true,
      scriptPath,
      scriptSha256,
      safeReadOnly: !hasRisky,
      reason: hasRisky
        ? `已检查脚本正文（SHA256:${scriptSha256.slice(0, 12)}），含写文件/网络/命令等敏感动作；批准后若被修改将重新拦截`
        : `已读取并核对只读脚本正文（SHA256:${scriptSha256.slice(0, 12)}）`,
    };
  } catch {
    return {
      matched: true,
      scriptPath: checked.realPath,
      safeReadOnly: false,
      reason: "读取脚本正文失败，需人工确认",
    };
  }
}

/** 在用户批准命令准备执行前复核脚本正文未被篡改。 */
export function verifyScriptHashUnchanged(scriptPath: string | undefined, expectedSha256: string | undefined): boolean {
  if (!scriptPath || !expectedSha256) return true;
  try {
    if (!existsSync(scriptPath)) return false;
    const content = readFileSync(scriptPath);
    return createHash("sha256").update(content).digest("hex") === expectedSha256;
  } catch {
    return false;
  }
}
