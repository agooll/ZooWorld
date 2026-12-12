import { isDocumentTool } from "../../../packages/protocol/src/index.ts";
import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { TurnExecutionMode } from "../../../packages/protocol/src/index.ts";
import { classifyReadOnlyShellCommand } from "./readonly-shell.ts";
import { inspectWorkspaceScript } from "./script-guard.ts";
import { inspectPermissionPath } from "./workspaces.ts";

/** Pi 审批门禁扩展：所有工具执行前都经 Zoo World 审批通道确认，拒绝即阻断。 */
export const GUARD_EXTENSION = `// Zoo World 审批门禁（由 daemon 生成，勿手改）
export default function asterGuard(pi) {
  pi.on("tool_call", async (event, ctx) => {
    const toolName = typeof event?.toolName === "string" ? event.toolName
      : (typeof event?.tool?.name === "string" ? event.tool.name : "unknown");
    const toolCallId = typeof event?.toolCallId === "string" ? event.toolCallId : "";
    const input = event?.input && typeof event.input === "object" ? event.input : {};
    if (!ctx?.hasUI) {
      return { block: true, reason: "Zoo World 审批通道不可用，已阻止工具执行" };
    }
    const summary = {};
    const isAsterMcp = toolName.startsWith("mcp__aster__") || toolName.startsWith("mcp__aster_browser__")
      || toolName === "memory_search" || toolName === "memory_propose" || toolName === "list_bots" || toolName === "manage_room" || toolName === "create_bot" || toolName === "ask_model" || toolName === "ask_user" || toolName === "browser_control"
      || toolName === "check_back" || toolName === "wait_until" || toolName === "schedule_routine" || isDocumentTool(toolName) || toolName === "todo_update";
    if (isAsterMcp) {
      for (const [k, v] of Object.entries(input)) {
        if (typeof v === "string") summary[k] = v.slice(0, 4100);
        else if (typeof v === "number" && Number.isFinite(v)) summary[k] = v;
        else if (typeof v === "boolean") summary[k] = v;
        else if (Array.isArray(v)) summary[k] = v.slice(0, 20).map((item) => {
          if (typeof item === "string") return item.slice(0, 120);
          if (item && typeof item === "object" && typeof item.label === "string") {
            return {
              label: item.label.slice(0, 120),
              ...(typeof item.description === "string" ? { description: item.description.slice(0, 160) } : {}),
              ...(item.recommended === true ? { recommended: true } : {}),
            };
          }
          return null;
        }).filter((item) => item !== null);
      }
    } else {
      for (const key of ["path", "command", "pattern", "cwd", "url", "action", "selector", "maxChars", "query", "content", "oldString", "newString"]) {
        if (typeof input[key] !== "string") continue;
        const wide = key === "command" || key === "path" || key === "cwd" || key === "url";
        summary[key] = input[key].slice(0, wide ? 2000 : 400);
      }
      if (typeof input.content === "string") summary.contentLength = input.content.length;
    }
    const message = "ASTER_TOOL_APPROVAL:" + JSON.stringify({ toolCallId, toolName, input: summary });
    let confirmed = false;
    try {
      confirmed = await ctx.ui.confirm("Zoo World 工具审批", message);
    } catch {
      confirmed = false;
    }
    if (confirmed === true) return;
    return { block: true, reason: "用户在 Zoo World 中拒绝了该工具调用" };
  });
}
`;

const READONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
const PATH_TOOLS = new Set(["read", "write", "edit", "grep", "find", "ls"]);
const PI_MCP_RESOURCE_TOOLS = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);

/** 判定是否为 Pi 内置 MCP 扩展暴露的外部插件工具（mcp__<server>__<tool> 或资源工具）。 */
export function isPiExternalMcpTool(toolName: string): boolean {
  return toolName.startsWith("mcp__") || PI_MCP_RESOURCE_TOOLS.has(toolName);
}

/** 把工具参数里的路径解析到授权目录内；越界或链接逃逸都返回失败原因。 */
export function normalizePathWithin(
  base: string,
  raw: unknown,
): { ok: true; path: string } | { ok: false; reason: string } {
  if (raw !== undefined && raw !== null && typeof raw !== "string") {
    return { ok: false, reason: "工具参数路径类型无效" };
  }
  const input = typeof raw === "string" && raw.trim() ? raw.trim() : ".";
  const home = process.env.USERPROFILE ?? process.env.HOME ?? base;
  const expanded = input.startsWith("~") ? join(home, input.slice(1)) : input;
  const absolute = isAbsolute(expanded) ? resolve(expanded) : resolve(base, expanded);
  const rel = relative(base, absolute);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    return { ok: false, reason: "工具路径超出授权项目目录" };
  }
  try {
    const real = realpathSync.native(absolute);
    const realRel = relative(base, real);
    if (realRel.startsWith("..") || isAbsolute(realRel)) {
      return { ok: false, reason: "工具路径的真实路径超出授权项目目录" };
    }
    return { ok: true, path: real };
  } catch {
    try {
      const parent = realpathSync.native(dirname(absolute));
      const parentRel = relative(base, parent);
      if (parentRel.startsWith("..") || isAbsolute(parentRel)) {
        return { ok: false, reason: "工具路径的父目录超出授权项目目录" };
      }
    } catch {
      // 父目录不可解析时保留逻辑路径校验结果（仍在 base 内）。
    }
    return { ok: true, path: absolute };
  }
}

export type PiToolPolicyDecision =
  | { action: "allow" }
  | { action: "deny"; reason: string }
  | {
      action: "ask";
      readOnly: boolean;
      isShell: boolean;
      isConnector?: boolean;
      pathInfo?: { ok: true; path: string } | { ok: false; reason: string };
      shellReason?: string;
      scriptPath?: string;
      scriptSha256?: string;
    };

function evaluatePiShellPolicy(
  workspace: string,
  input: Record<string, unknown>,
): { allow: true } | { allow: false; reason: string; scriptPath?: string; scriptSha256?: string } {
  const shellCheck = classifyReadOnlyShellCommand(input.command, (path) => inspectPermissionPath(workspace, workspace, path).ok);
  const cwdCheck = typeof input.cwd === "string" && input.cwd.trim()
    ? normalizePathWithin(workspace, input.cwd)
    : { ok: true as const };
  if (shellCheck.safe && cwdCheck.ok) return { allow: true };
  if (cwdCheck.ok && typeof input.command === "string") {
    const scriptCheck = inspectWorkspaceScript(workspace, input.command, typeof input.cwd === "string" ? input.cwd : undefined);
    if (scriptCheck.matched) {
      if (scriptCheck.safeReadOnly) return { allow: true };
      return {
        allow: false,
        reason: scriptCheck.reason ?? "脚本含写操作或高风险动作，需人工确认",
        ...(scriptCheck.scriptPath ? { scriptPath: scriptCheck.scriptPath } : {}),
        ...(scriptCheck.scriptSha256 ? { scriptSha256: scriptCheck.scriptSha256 } : {}),
      };
    }
  }
  return {
    allow: false,
    reason: shellCheck.safe ? "命令工作目录超出授权工作区，需要人工确认" : shellCheck.reason,
  };
}

function resolvePiReadOnlyPolicy(
  workspace: string,
  readonlyMode: boolean | undefined,
  pathInfo: { ok: true; path: string } | { ok: false; reason: string } | undefined,
): PiToolPolicyDecision | undefined {
  if (!pathInfo?.ok) return undefined;
  if (readonlyMode) {
    const checked = inspectPermissionPath(workspace, workspace, pathInfo.path);
    if (!checked.ok) return { action: "deny", reason: checked.reason ?? "只读目标路径未通过验证" };
  }
  return { action: "allow" };
}

function buildPiAskOrDenyDecision(
  readonlyMode: boolean | undefined,
  readOnly: boolean,
  isShell: boolean,
  pathInfo: { ok: true; path: string } | { ok: false; reason: string } | undefined,
  shellReason: string | undefined,
): PiToolPolicyDecision {
  if (readonlyMode) {
    return {
      action: "deny",
      reason: isShell
        ? `只读执行模式禁止非只读或越界命令：${shellReason ?? "需要写入权限"}`
        : "只读执行模式禁止写入或修改工作区",
    };
  }
  return {
    action: "ask",
    readOnly,
    isShell,
    ...(pathInfo ? { pathInfo } : {}),
    ...(shellReason ? { shellReason } : {}),
  };
}

/** 纯函数策略判定：负责 Pi 工具调用的 plan/ask 全禁、readonly 只读放行与越界写拦截。 */
export function evaluatePiToolPolicy(params: {
  mode?: TurnExecutionMode;
  readonly?: boolean;
  workspace: string;
  toolName: string;
  input: Record<string, unknown>;
}): PiToolPolicyDecision {
  if (params.mode === "plan" || params.mode === "ask") {
    return { action: "deny", reason: "规划/提问只读轮次不允许调用工具" };
  }
  const { toolName, input, workspace } = params;
  if (isPiExternalMcpTool(toolName)) {
    return params.readonly
      ? { action: "deny", reason: "只读执行模式禁止调用外部 MCP 工具" }
      : { action: "ask", readOnly: false, isShell: false, isConnector: true };
  }
  const pathInfo = PATH_TOOLS.has(toolName) ? normalizePathWithin(workspace, input.path) : undefined;
  const readOnly = READONLY_TOOLS.has(toolName);
  const isShell = toolName === "powershell" || toolName === "bash";
  if (pathInfo && !pathInfo.ok && !readOnly) return { action: "deny", reason: pathInfo.reason };
  if (readOnly) {
    const readDecision = resolvePiReadOnlyPolicy(workspace, params.readonly, pathInfo);
    if (readDecision) return readDecision;
  }
  let shellReason: string | undefined;
  let scriptPath: string | undefined;
  let scriptSha256: string | undefined;
  if (isShell) {
    const shellDecision = evaluatePiShellPolicy(workspace, input);
    if (shellDecision.allow) return { action: "allow" };
    shellReason = shellDecision.reason;
    scriptPath = shellDecision.scriptPath;
    scriptSha256 = shellDecision.scriptSha256;
  }
  const base = buildPiAskOrDenyDecision(params.readonly, readOnly, isShell, pathInfo, shellReason);
  if (base.action === "ask" && (scriptPath || scriptSha256)) {
    return { ...base, ...(scriptPath ? { scriptPath } : {}), ...(scriptSha256 ? { scriptSha256 } : {}) };
  }
  return base;
}
