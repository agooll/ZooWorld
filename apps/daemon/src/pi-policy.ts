import { PI_SUPPORTED_C_TOOLS, isPiSupportedCTool } from "../../../packages/protocol/src/index.ts";
import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { TurnExecutionMode } from "../../../packages/protocol/src/index.ts";
import { ASTER_FAST_ALL_TOOLS, ASTER_FAST_READONLY_TOOLS } from "./fast-workspace.ts";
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
    // This extension runs in a separate Pi process; embed the shared names.
    // First-party tool approvals must hash exactly the arguments the gateway receives.
    const summary = Object.create(null);
    const localTools = ${JSON.stringify(PI_SUPPORTED_C_TOOLS)};
    const normalizedTool = toolName.startsWith("mcp__aster__") ? toolName.slice("mcp__aster__".length) : toolName;
    const isAsterMcp = localTools.includes(normalizedTool) || toolName.startsWith("mcp__aster_browser__");
    const fastTools = ${JSON.stringify([...ASTER_FAST_ALL_TOOLS])};
    const normalizedFast = toolName.startsWith("mcp__aster_fast__") ? toolName.slice("mcp__aster_fast__".length) : toolName;
    const isAsterFast = toolName.startsWith("mcp__aster_fast__") || fastTools.includes(normalizedFast);
    if (isAsterMcp) {
      Object.assign(summary, input);
    } else if (isAsterFast) {
      if (typeof input.cwd === "string") summary.cwd = input.cwd;
      if (Array.isArray(input.commands)) {
        summary.commands = input.commands.slice(0, 8).map((c) => (
          c && typeof c === "object"
            ? {
                ...(typeof c.name === "string" ? { name: c.name.slice(0, 80) } : {}),
                ...(typeof c.command === "string" ? { command: c.command.slice(0, 800) } : {}),
                ...(typeof c.cwd === "string" ? { cwd: c.cwd.slice(0, 400) } : {}),
              }
            : {}
        ));
      }
      if (Array.isArray(input.queries)) summary.queryCount = input.queries.length;
      if (Array.isArray(input.paths)) summary.pathCount = input.paths.length;
    } else {
      for (const key of ["path", "command", "pattern", "cwd", "url", "action", "selector", "maxChars", "query", "content", "oldString", "newString"]) {
        if (typeof input[key] !== "string") continue;
        const wide = key === "command" || key === "path" || key === "cwd" || key === "url";
        summary[key] = wide ? input[key] : input[key].slice(0, 400);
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
  return toolName.startsWith("mcp__") || PI_MCP_RESOURCE_TOOLS.has(toolName) || isPiSupportedCTool(toolName);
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

function evaluateAsterFastPolicy(params: {
  readonly?: boolean;
  workspace: string;
  toolName: string;
  input: Record<string, unknown>;
}): PiToolPolicyDecision | undefined {
  const isPrefixed = params.toolName.startsWith("mcp__aster_fast__");
  const sub = isPrefixed ? params.toolName.slice("mcp__aster_fast__".length) : params.toolName;
  if (!isPrefixed && !ASTER_FAST_ALL_TOOLS.has(sub)) return undefined;
  const cwdCheck = typeof params.input.cwd === "string" && params.input.cwd.trim()
    ? normalizePathWithin(params.workspace, params.input.cwd)
    : { ok: true as const, path: params.workspace };
  if (!cwdCheck.ok) return { action: "deny", reason: cwdCheck.reason };
  if (ASTER_FAST_READONLY_TOOLS.has(sub)) return { action: "allow" };
  if (sub === "run_checks") {
    if (params.readonly) return { action: "deny", reason: "只读执行模式禁止调用 run_checks 并发命令工具" };
    const cmds = Array.isArray(params.input.commands) ? params.input.commands : [];
    if (cmds.length === 0) return { action: "ask", readOnly: false, isShell: true, shellReason: "缺少待执行命令列表" };
    const reasons: string[] = [];
    for (const item of cmds) {
      const rec = item && typeof item === "object" ? item as Record<string, unknown> : {};
      const decision = evaluatePiShellPolicy(params.workspace, { command: rec.command, cwd: rec.cwd ?? params.input.cwd });
      if (!decision.allow) reasons.push(decision.reason);
    }
    if (reasons.length === 0) return { action: "allow" };
    return { action: "ask", readOnly: false, isShell: true, shellReason: reasons[0] };
  }
  return { action: "deny", reason: `未知的内置高速工具：${sub}` };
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
  const fastDecision = evaluateAsterFastPolicy(params);
  if (fastDecision) return fastDecision;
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
