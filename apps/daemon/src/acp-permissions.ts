import { isDocumentTool, C_TOOL_NAMES, isValidBotName } from "../../../packages/protocol/src/index.ts";
import type {
  ApprovalDescriptor,
  ApprovalOption,
  CToolName,
  EffortOption,
  ToolActivity,
} from "../../../packages/protocol/src/index.ts";
import { localAcpEnvironment } from "./acp-registry.ts";
import { acpText, type AcpRecord } from "./acp-types.ts";
import { C_MCP_SERVER_NAME } from "./c-tools.ts";
import { isValidBrowserArgs } from "./controlled-browser.ts";
import { toOpenCodeMcpEntries, type SanitizedExternalMcpServer } from "./ecosystem-mcp.ts";
import { ASTER_PLAN_SYSTEM_PROMPT, ASTER_SYSTEM_PROMPT } from "./identity.ts";
import { classifyReadOnlyShellCommand } from "./readonly-shell.ts";
import { inspectWorkspaceScript } from "./script-guard.ts";
import { inspectPermissionPath } from "./workspaces.ts";

const DENY_ALL_RULES = [{ action: "*", resource: "*", effect: "deny" }];
const ASK_ALL_RULES = [{ action: "*", resource: "*", effect: "ask" }];
const READONLY_RULES = [
  { action: "*", resource: "*", effect: "deny" },
  { action: "read", resource: "*", effect: "allow" },
  { action: "glob", resource: "*", effect: "allow" },
  { action: "read", resource: "*.env*", effect: "deny" },
  { action: "read", resource: "*~*", effect: "deny" },
  { action: "external_directory", resource: "*", effect: "deny" },
];

function buildPlannerLaunchConfig(inline: AcpRecord, engineKind: "opencode" | "generic"): { env: NodeJS.ProcessEnv; config: AcpRecord } {
  const config: AcpRecord = {
    ...(inline.provider ? { provider: inline.provider } : {}),
    ...(inline.model ? { model: inline.model } : {}),
    default_agent: "build",
    permissions: DENY_ALL_RULES,
    agents: {
      build: { system: ASTER_PLAN_SYSTEM_PROMPT, permissions: DENY_ALL_RULES },
    },
    plugin: [],
    instructions: [],
    tools: {},
    codemode: false,
    mcp: { servers: {} },
  };
  if (engineKind === "generic") {
    return { config, env: { ...localAcpEnvironment(), NO_COLOR: "1" } };
  }
  const cleanEnv = { ...process.env };
  delete cleanEnv.OPENCODE_CONFIG;
  return { config, env: { ...cleanEnv, NO_COLOR: "1", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) } };
}

export function buildOpenCodeLaunchEnvAndConfig(params: {
  plan: boolean;
  readonly: boolean;
  ask?: { config: AcpRecord; env: Record<string, string> };
  engineKind: "opencode" | "generic";
  cTools?: { serverName: string; entry: Record<string, unknown>; toolNames: CToolName[] };
  fastTools?: { serverName: string; entry: Record<string, unknown> };
  externalMcp: SanitizedExternalMcpServer[];
}): { env: NodeJS.ProcessEnv; config: AcpRecord } {
  const { plan, readonly, ask, engineKind, cTools, fastTools, externalMcp } = params;
  if (ask) {
    const askAgents = ask.config.agents as AcpRecord | undefined;
    const config: AcpRecord = {
      ...ask.config,
      permissions: DENY_ALL_RULES,
      agents: { ...askAgents, build: { ...(askAgents?.build as AcpRecord | undefined), permissions: DENY_ALL_RULES } },
    };
    return {
      config,
      env: { ...ask.env, NO_COLOR: "1", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
    };
  }
  const inline = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? "{}") as AcpRecord;
  if (plan) return buildPlannerLaunchConfig(inline, engineKind);

  const rules = readonly ? READONLY_RULES : ASK_ALL_RULES;
  const externalEntries = !readonly && externalMcp.length > 0 ? toOpenCodeMcpEntries(externalMcp) : undefined;
  const mcpServers = cTools || fastTools || externalEntries
    ? {
        ...(externalEntries ?? {}),
        ...(fastTools ? { [fastTools.serverName]: fastTools.entry } : {}),
        ...(cTools ? { [cTools.serverName]: cTools.entry } : {}),
      }
    : undefined;
  const config: AcpRecord = {
    ...inline,
    default_agent: "build",
    permissions: rules,
    agents: {
      ...inline.agents,
      build: { ...inline.agents?.build, system: ASTER_SYSTEM_PROMPT, permissions: rules },
    },
    ...(cTools ? { codemode: false } : {}),
    ...(mcpServers ? { mcp: { servers: mcpServers } } : readonly ? { mcp: undefined } : {}),
  };
  if (readonly && !mcpServers) delete config.mcp;
  const env = engineKind === "generic"
    ? { ...localAcpEnvironment(), NO_COLOR: "1" }
    : { ...process.env, NO_COLOR: "1", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) };
  return { config, env };
}

export function permissionPathCandidates(input: AcpRecord, locations: unknown): string[] {
  const found: string[] = [];
  const push = (value: unknown) => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (trimmed && !found.includes(trimmed)) found.push(trimmed);
  };
  for (const field of [input.path, input.filePath, input.file_path, input.target]) push(field);
  if (Array.isArray(input.paths)) {
    for (const item of input.paths) push(item);
  }
  if (Array.isArray(locations)) {
    for (const loc of locations) push((loc as { path?: unknown } | undefined)?.path);
  }
  return found;
}

function mapEnginePermissionKind(engineKind: string): ApprovalDescriptor["kind"] {
  if (/^read$/i.test(engineKind)) return "read";
  if (/^(?:edit|write)$/i.test(engineKind)) return "edit";
  if (/^(?:execute|shell|bash|terminal)$/i.test(engineKind)) return "shell";
  if (/^(?:search|glob|grep)$/i.test(engineKind)) return "glob";
  if (/^(?:external_directory|external)$/i.test(engineKind)) return "external";
  return "other";
}

function describePathPermission(
  workspace: string,
  mapped: "read" | "edit",
  engineKind: string,
  candidates: string[],
): ApprovalDescriptor {
  if (candidates.length === 0) {
    return { kind: mapped, engineKind, verified: false, reusable: false, reason: "引擎没有提供可验证的路径；继续单独询问" };
  }
  const checks = candidates.map((candidate) => inspectPermissionPath(workspace, workspace, candidate, { allowMissing: mapped === "edit" }));
  const failed = checks.find((check) => !check.ok);
  if (failed && !failed.ok) {
    return {
      kind: mapped,
      engineKind,
      rawPath: candidates[0],
      verified: false,
      reusable: false,
      reason: failed.code === "INVALID" ? "引擎没有提供可验证的路径；继续单独询问" : `${failed.reason}；不能自动复用授权`,
    };
  }
  const verified = checks as Array<{ ok: true; realPath: string; pathKey?: string; existing?: boolean }>;
  if (verified.some((check) => !check.pathKey)) {
    return {
      kind: mapped,
      engineKind,
      rawPath: candidates[0],
      verified: true,
      reusable: false,
      reason: "daemon 未生成平台路径键；本次允许有效，但不能自动复用授权",
    };
  }
  const unique = new Map<string, { path: string; pathKey: string; existing?: boolean }>();
  for (const check of verified) {
    if (!unique.has(check.pathKey!)) unique.set(check.pathKey!, { path: check.realPath, pathKey: check.pathKey!, existing: check.existing });
  }
  const targets = [...unique.values()];
  if (targets.length > 1) {
    return {
      kind: mapped,
      engineKind,
      path: targets[0]!.path,
      pathKey: targets[0]!.pathKey,
      paths: targets.map((target) => ({ path: target.path, pathKey: target.pathKey })),
      pathPlatform: process.platform,
      rawPath: candidates.join(", ").slice(0, 500),
      verified: true,
      reusable: false,
      reason: `本次调用包含 ${targets.length} 个不同路径；需每次确认，卡片列出全部路径`,
    };
  }
  const first = targets[0]!;
  return {
    kind: mapped,
    engineKind,
    path: first.path,
    pathKey: first.pathKey,
    pathPlatform: process.platform,
    rawPath: candidates[0],
    verified: true,
    reusable: true,
    ...(first.existing === true ? {} : { reason: "目标文件尚不存在；授权按完整新文件路径绑定" }),
  };
}

function describeShellPermission(workspace: string, engineKind: string, input: AcpRecord): ApprovalDescriptor {
  const command = typeof input.command === "string" && input.command.trim() ? input.command.trim() : undefined;
  const cwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : workspace;
  const hasCommandArgs = Boolean(command && /\s/.test(command));
  const shellCheck = command
    ? classifyReadOnlyShellCommand(command, (path) => inspectPermissionPath(workspace, workspace, path).ok)
    : { safe: false as const, reason: "缺少命令内容" };
  const cwdCheck = inspectPermissionPath(workspace, workspace, cwd, { allowMissing: false });
  if (shellCheck.safe && cwdCheck.ok) {
    return {
      kind: "shell",
      engineKind,
      ...(command ? { command } : {}),
      cwd: cwdCheck.realPath,
      verified: true,
      reusable: false,
      safeReadOnlyShell: true,
      reason: "已验证为工作区内安全只读命令（不生成永久授权）",
    };
  }
  const scriptGuard = cwdCheck.ok && command ? inspectWorkspaceScript(workspace, command, cwd) : undefined;
  if (scriptGuard?.matched && scriptGuard.safeReadOnly && cwdCheck.ok) {
    return {
      kind: "shell",
      engineKind,
      ...(command ? { command } : {}),
      cwd: cwdCheck.realPath,
      verified: true,
      reusable: false,
      safeReadOnlyShell: true,
      ...(scriptGuard.scriptPath ? { scriptPath: scriptGuard.scriptPath } : {}),
      ...(scriptGuard.scriptSha256 ? { scriptSha256: scriptGuard.scriptSha256 } : {}),
      reason: scriptGuard.reason ?? "已检查工作区内脚本正文为只读",
    };
  }
  return {
    kind: "shell",
    engineKind,
    ...(command ? { command } : {}),
    cwd,
    verified: false,
    reusable: false,
    ...(scriptGuard?.scriptPath ? { scriptPath: scriptGuard.scriptPath } : {}),
    ...(scriptGuard?.scriptSha256 ? { scriptSha256: scriptGuard.scriptSha256 } : {}),
    reason: !hasCommandArgs
      ? "OpenCode 2.1.0 的权限请求只提供可执行文件名，不提供参数或脚本内容；无法保证同一条命令，故命令不复用授权"
      : scriptGuard?.matched && scriptGuard.reason
        ? scriptGuard.reason
        : !shellCheck.safe ? shellCheck.reason : "命令工作目录超出授权工作区，需要人工确认",
  };
}

function describeGlobPermission(workspace: string, engineKind: string, input: AcpRecord, locations: unknown): ApprovalDescriptor {
  const pattern = typeof input.pattern === "string" ? input.pattern.trim() : "";
  if (!pattern) {
    return { kind: "glob", engineKind, verified: false, reusable: false, reason: "引擎未提供搜索模式，无法绑定参数；继续单独询问" };
  }
  const searchRoots = permissionPathCandidates(input, locations);
  if (typeof input.cwd === "string" && input.cwd.trim()) searchRoots.push(input.cwd.trim());
  const rootCandidates = [...new Set(searchRoots)];
  const checked = rootCandidates.length === 1 ? inspectPermissionPath(workspace, workspace, rootCandidates[0]!) : undefined;
  const safePattern = !/^[a-z]:|^[\\/]|(?:^|[\\/])\.\.(?:$|[\\/])/i.test(pattern);
  const ok = checked?.ok === true && safePattern;
  return {
    kind: "glob",
    engineKind,
    pattern,
    ...(ok ? { path: checked.realPath, pathKey: checked.pathKey, pathPlatform: process.platform } : {}),
    verified: ok,
    reusable: false,
    ...(ok ? {} : { reason: "无法验证搜索路径和模式，继续单独询问" }),
  };
}

export function describeAcpPermission(
  workspace: string,
  kind: string,
  input: AcpRecord,
  locations: unknown,
): ApprovalDescriptor {
  const engineKind = kind || "tool";
  const mapped = mapEnginePermissionKind(engineKind);
  if (mapped === "read" || mapped === "edit") {
    return describePathPermission(workspace, mapped, engineKind, permissionPathCandidates(input, locations));
  }
  if (mapped === "shell") return describeShellPermission(workspace, engineKind, input);
  if (mapped === "glob") return describeGlobPermission(workspace, engineKind, input, locations);
  return {
    kind: mapped,
    engineKind,
    verified: false,
    reusable: false,
    reason: mapped === "external" ? "工作区外目录访问不支持复用授权，必须逐次确认" : "该工具类型不支持复用授权，必须逐次确认",
  };
}

export function acpPermissionSummary(descriptor: ApprovalDescriptor, fallback: unknown): string {
  if (descriptor.kind === "read") {
    return descriptor.verified && descriptor.path
      ? `读取 ${descriptor.path}`
      : `读取${descriptor.rawPath ? ` ${descriptor.rawPath}` : ""}（路径未通过验证）`;
  }
  if (descriptor.kind === "edit") {
    if (descriptor.verified && descriptor.paths && descriptor.paths.length > 1) {
      return `修改 ${descriptor.paths.length} 个路径：${descriptor.paths.slice(0, 3).map((target) => target.path).join("、")}${descriptor.paths.length > 3 ? "…" : ""}`;
    }
    return descriptor.verified && descriptor.path
      ? `修改 ${descriptor.path}`
      : `修改${descriptor.rawPath ? ` ${descriptor.rawPath}` : ""}（路径未通过验证）`;
  }
  if (descriptor.kind === "shell") return `运行命令 ${descriptor.command ?? "(未提供)"}${descriptor.cwd ? `（工作目录 ${descriptor.cwd}）` : ""}`;
  if (descriptor.kind === "glob") return `搜索 ${descriptor.pattern ?? "(未提供 pattern)"}`;
  return String(fallback ?? "工具调用").slice(0, 300);
}

export function cToolNameFrom(
  cTools: { serverName: string; toolNames: CToolName[] } | undefined,
  value: { title?: unknown; kind?: unknown },
): CToolName | undefined {
  if (!cTools) return undefined;
  const kind = String(value.kind ?? "");
  const title = typeof value.title === "string" ? value.title : "";
  const server = cTools.serverName || C_MCP_SERVER_NAME;
  const prefix = `${server}_`;
  if (kind === "other" && title.startsWith(prefix)) {
    return cTools.toolNames.find((tool) => tool === title.slice(prefix.length));
  }
  for (const candidate of C_TOOL_NAMES) {
    if (!cTools.toolNames.includes(candidate) || !title || title.includes(" ")) continue;
    // Legacy memory approvals use the strict server_tool + kind=other contract.
    if (["memory_search","memory_propose","ask_bot"].includes(candidate) && title===prefix+candidate && kind!=="other") continue;
    const aliases = new Set([
      candidate,
      `${server}_${candidate}`,
      `${server}__${candidate}`,
      `mcp__${server}__${candidate}`,
      `${server}/${candidate}`,
      `${server}:${candidate}`,
    ]);
    if (aliases.has(title)) return candidate;
  }
  return undefined;
}

function isValidMemorySearchInput(input: AcpRecord, keys: string[]): boolean {
  if (keys.some((key) => key !== "query" && key !== "scope" && key !== "limit")) return false;
  if (typeof input.query !== "string" || !input.query.trim() || input.query.trim().length > 1000) return false;
  if (input.scope !== undefined && !["auto", "user", "global", "thread", "room"].includes(String(input.scope))) return false;
  if (input.limit !== undefined && !(typeof input.limit === "number" && Number.isInteger(input.limit) && input.limit >= 1 && input.limit <= 10)) return false;
  return true;
}

function isValidAskBotInput(input: AcpRecord, keys: string[]): boolean {
  if (keys.some((key) => key !== "target" && key !== "question" && key !== "reportBack")) return false;
  if (typeof input.target !== "string" || !input.target.trim() || input.target.trim().length > 100) return false;
  if (input.reportBack !== undefined && typeof input.reportBack !== "boolean") return false;
  return typeof input.question === "string" && input.question.trim().length > 0 && input.question.trim().length <= 1000;
}

function isValidReadHandoffInput(input: AcpRecord, keys: string[]): boolean {
  if (keys.some((key) => key !== "messageId" && key !== "offset" && key !== "length")) return false;
  if (typeof input.messageId !== "string" || !input.messageId.trim() || input.messageId.trim().length > 128) return false;
  if (input.offset !== undefined && !(typeof input.offset === "number" && Number.isInteger(input.offset) && input.offset >= 0)) return false;
  if (input.length !== undefined && !(typeof input.length === "number" && Number.isInteger(input.length) && input.length >= 1 && input.length <= 8000)) return false;
  return true;
}

function isValidManageRoomInput(input: AcpRecord, keys: string[]): boolean {
  const allowedKeys = new Set(["action", "room", "name", "templateId", "members", "coordinator", "announcement", "autoReplies", "routingMode"]);
  if (keys.some((key) => !allowedKeys.has(key))) return false;
  if (!["create", "rename", "set_announcement", "add_members", "remove_members", "new_topic", "set_coordinator", "archive", "restore", "delete"].includes(String(input.action))) return false;
  if (input.members !== undefined && (!Array.isArray(input.members) || input.members.length === 0 || input.members.length > 20 || input.members.some((m) => typeof m !== "string" || !m.trim() || m.trim().length > 100))) return false;
  if (input.announcement !== undefined && (typeof input.announcement !== "string" || input.announcement.length > 4000)) return false;
  if (input.autoReplies !== undefined && !(typeof input.autoReplies === "number" && Number.isInteger(input.autoReplies) && input.autoReplies >= -1 && input.autoReplies <= 100)) return false;
  if (input.routingMode !== undefined && input.routingMode !== "smart" && input.routingMode !== "coordinator") return false;
  for (const strKey of ["room", "name", "templateId", "coordinator"] as const) {
    if (input[strKey] !== undefined && (typeof input[strKey] !== "string" || !input[strKey].trim() || input[strKey].trim().length > 128)) return false;
  }
  return true;
}

function isValidCreateBotInput(input: AcpRecord, keys: string[]): boolean {
  const allowedKeys = new Set(["name", "roleDescription", "instructions", "model", "avatar"]);
  if (keys.some((key) => !allowedKeys.has(key))) return false;
  if (typeof input.name !== "string" || !isValidBotName(input.name.trim())) return false;
  if (typeof input.roleDescription !== "string" || !input.roleDescription.trim() || input.roleDescription.trim().length > 200) return false;
  if (typeof input.instructions !== "string" || !input.instructions.trim() || input.instructions.trim().length > 4000) return false;
  for (const opt of ["model", "avatar"] as const) {
    if (input[opt] !== undefined && (typeof input[opt] !== "string" || input[opt].trim().length > (opt==="avatar"?128:160))) return false;
  }
  return true;
}

function isValidAskModelInput(input: AcpRecord, keys: string[]): boolean {
  if (keys.some((key) => key !== "model" && key !== "question")) return false;
  if (typeof input.model !== "string" || !input.model.trim() || input.model.trim().length > 200) return false;
  return typeof input.question === "string" && input.question.trim().length > 0 && input.question.trim().length <= 4000;
}

export function cToolInputValid(tool: CToolName, input: AcpRecord): boolean {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const keys = Object.keys(input);
  if (tool === "memory_search") return isValidMemorySearchInput(input, keys);
  if (tool === "ask_bot") return isValidAskBotInput(input, keys);
  if (tool === "ask_model") return isValidAskModelInput(input, keys);
  if (tool === "browser_control") return isValidBrowserArgs(input);
  if (tool === "read_handoff") return isValidReadHandoffInput(input, keys);
  if (isDocumentTool(tool)) return keys.every(key => ["source", "format", "name", "text", "rows", "slides", "find", "replace", "page", "offset"].includes(key));
  if (tool === "list_bots") return keys.length === 0;
  if (tool === "manage_room") return isValidManageRoomInput(input, keys);
  if (tool === "create_bot") return isValidCreateBotInput(input, keys);
  if (tool === "delete_bot") return keys.length===1 && typeof input.target==="string" && input.target.trim().length>0 && input.target.length<=128;
  if (tool === "ask_user") {
    if (keys.some((k) => k !== "question" && k !== "options" && k !== "multiSelect" && k !== "allowCustom")) return false;
    if (typeof input.question !== "string" || !input.question.trim() || input.question.length > 1200) return false;
    if (!Array.isArray(input.options) || input.options.length < 2 || input.options.length > 8) return false;
    return input.options.every((opt) =>
      opt && typeof opt === "object" && typeof (opt as { label?: unknown }).label === "string"
      && String((opt as { label: string }).label).trim().length > 0,
    );
  }
  if (tool === "check_back" || tool === "wait_until" || tool === "schedule_routine") {
    return typeof input.action === "string" || typeof input.reason === "string" || typeof input.kind === "string";
  }
  if (tool === "todo_update") {
    return Array.isArray(input.items);
  }
  if (tool === "manage_skill") {
    const action = typeof input.action === "string" ? input.action : "";
    if (!["list", "create", "update", "toggle", "delete"].includes(action)) return false;
    if (action === "create") {
      return typeof input.name === "string" && input.name.trim().length > 0 && typeof input.instructions === "string" && input.instructions.trim().length > 0;
    }
    if (action === "update" || action === "toggle" || action === "delete") {
      return (typeof input.skillId === "string" && input.skillId.trim().length > 0) || (typeof input.name === "string" && input.name.trim().length > 0);
    }
    return true;
  }
  if (keys.some((key) => key !== "key" && key !== "value" && key !== "scope")) return false;
  if (input.scope !== undefined && !["user", "thread", "global", "room"].includes(String(input.scope))) return false;
  if (typeof input.key !== "string" || !input.key.trim() || input.key.length > 100) return false;
  return typeof input.value === "string" && input.value.length > 0 && input.value.length <= 4000;
}

export function cToolShapedInput(input: AcpRecord | undefined): boolean {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const keys = Object.keys(input);
  if (keys.some((key) => key === "query" || key === "key" || key === "value" || key === "action" || key === "messageId")) return true;
  const ordinary = new Set(["command", "path", "filePath", "pattern", "content", "url", "cwd", "workdir", "oldString", "newString"]);
  return keys.length > 0 && !keys.some((key) => ordinary.has(key));
}

export function cToolAuditTitle(tool: CToolName, reason: "missing_id" | "missing_params"): string {
  const name = tool === "memory_search" ? "记忆搜索"
    : tool === "memory_propose" ? "记忆提议"
    : tool === "browser_control" ? "受控浏览器"
    : tool === "read_handoff" ? "群交接分段读取"
    : tool === "list_bots" ? "查看伙伴与群聊"
    : tool === "manage_room" ? "创建或管理群聊"
    : tool === "create_bot" ? "创建新伙伴"
    : tool === "delete_bot" ? "删除伙伴"
    : tool === "ask_model" ? "跨模型独立复核"
    : tool === "ask_user" ? "向用户发起选择提问"
    : tool === "check_back" ? "预约延时回查"
    : tool === "wait_until" ? "设置条件监听"
    : tool === "schedule_routine" ? "管理定时任务"
    : tool === "todo_update" ? "更新推进清单"
    : tool === "manage_skill" ? "管理技能开关"
    : "机器人提问";
  return `${name}调用（${reason === "missing_id" ? "缺少调用标识" : "参数缺失"}，已脱敏）`;
}

export function cToolDescriptor(tool: CToolName, input: AcpRecord): ApprovalDescriptor {
  if (tool === "memory_search") {
    const query = typeof input.query === "string" ? input.query.trim().slice(0, 200) : "";
    return { kind: "other", engineKind: "mcp", verified: false, reusable: false, reason: `关键词：${query || "(未提供)"}。记忆内容不会写入工具历史；每次搜索单独确认。` };
  }
  if (tool === "ask_bot") {
    const target = typeof input.target === "string" ? input.target.trim().slice(0, 100) : "";
    const question = typeof input.question === "string" ? input.question.trim() : "";
    return { kind: "other", engineKind: "mcp", verified: false, reusable: false, reason: `目标：@${target || "(未提供)"}；问题：${question || "(未提供)"}` };
  }
  if (tool === "read_handoff") {
    const messageId = typeof input.messageId === "string" ? input.messageId.trim().slice(0, 128) : "";
    const offset = typeof input.offset === "number" ? input.offset : 0;
    const length = typeof input.length === "number" ? input.length : 4000;
    return { kind: "other", engineKind: "mcp", verified: false, reusable: false, reason: `按群成员权限分段读取 msg:${messageId || "(未提供)"}（offset=${offset}, length=${length}）` };
  }
  if (tool === "browser_control") {
    const action = typeof input.action === "string" ? input.action : "navigate";
    const url = typeof input.url === "string" ? input.url.trim().slice(0, 200) : "";
    const ref = typeof input.ref === "string" ? input.ref.trim().slice(0, 32) : "";
    const selector = typeof input.selector === "string" ? input.selector.trim().slice(0, 120) : "";
    const coord = typeof input.x === "number" && typeof input.y === "number" ? `坐标 (${Math.round(input.x)},${Math.round(input.y)})` : "";
    const targetDesc = ref ? `引用 ${ref}` : selector ? `选择器 ${selector}` : coord;
    return {
      kind: "other",
      engineKind: "mcp",
      verified: false,
      reusable: false,
      ...(url ? { rawPath: url } : {}),
      reason: `受控浏览器操作：${action}${url ? ` · ${url}` : ""}${targetDesc ? ` · ${targetDesc}` : ""}${action === "fill" ? "（输入值已脱敏）" : ""}`,
    };
  }
  if (isDocumentTool(tool)) return { kind: "other", engineKind: "mcp", verified: false, reusable: false, reason: "仅处理本轮附件并将副本返回聊天。" };
  if (tool === "list_bots") {
    return { kind: "other", engineKind: "mcp", verified: false, reusable: false, reason: "只读查看所有可用伙伴与群聊摘要，不修改任何配置。" };
  }
  if (tool === "delete_bot") return { kind:"other", engineKind:"mcp", verified:false, reusable:false, reason:"永久删除指定伙伴，需逐次人工确认。" };
  if (tool === "manage_room") {
    const action = typeof input.action === "string" ? input.action : "create";
    const targetName = typeof input.name === "string" ? input.name.trim() : typeof input.room === "string" ? input.room.trim() : "";
    const tpl = typeof input.templateId === "string" ? ` · 模板 ${input.templateId}` : "";
    const count = Array.isArray(input.members) ? ` · ${input.members.length} 位成员` : "";
    const charter = typeof input.announcement === "string" ? ` · 群公告 ${input.announcement.length} 字` : "";
    return { kind: "other", engineKind: "mcp", verified: false, reusable: false, reason: `群聊操作：${action}${targetName ? `「${targetName}」` : ""}${tpl}${count}${charter}。每次单独确认。` };
  }
  if (tool === "create_bot") {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    const role = typeof input.roleDescription === "string" ? input.roleDescription.trim().slice(0, 80) : "";
    return { kind: "other", engineKind: "mcp", verified: false, reusable: false, reason: `创建新伙伴「${name || "(未命名)"}」${role ? `（职责：${role}）` : ""}。每次单独确认。` };
  }
  if (tool === "ask_model") {
    const model = typeof input.model === "string" ? input.model.trim() : "";
    const len = typeof input.question === "string" ? input.question.length : 0;
    return { kind: "other", engineKind: "mcp", verified: false, reusable: false, reason: `向模型 ${model || "(未指定)"} 发起只读第二意见分支复核（${len} 字）。每次单独确认。` };
  }
  if (tool === "ask_user") {
    const q = typeof input.question === "string" ? input.question.trim().slice(0, 120) : "";
    return { kind: "other", engineKind: "mcp", verified: true, reusable: false, reason: `弹出交互提问卡：${q || "(未提供问题)"}` };
  }
  if (tool === "check_back" || tool === "wait_until" || tool === "todo_update" || tool === "schedule_routine") {
    return { kind: "other", engineKind: "mcp", verified: true, reusable: false, reason: `长程自治调度工具：${tool}` };
  }
  if (tool === "manage_skill") {
    const action = typeof input.action === "string" ? input.action : "list";
    const name = typeof input.name === "string" ? input.name.trim().slice(0, 80) : "";
    const scope = input.scope === "room" ? "本群独立技能" : "伙伴技能开关页";
    return { kind: "other", engineKind: "mcp", verified: true, reusable: false, reason: `${scope} · ${action}${name ? `「${name}」` : ""}` };
  }
  const key = typeof input.key === "string" ? input.key.trim().slice(0, 100) : "";
  const length = typeof input.value === "string" ? input.value.length : 0;
  const scope = typeof input.scope === "string" ? input.scope : "";
  const scopeNote = scope === "user" ? "范围：用户共享（所有伙伴可见）；" : scope ? `范围：${scope}；` : "";
  return { kind: "other", engineKind: "mcp", verified: false, reusable: false, reason: `${scopeNote}标题：${key || "(未提供)"}；内容 ${length} 字。本次审批只允许一次。` };
}

export function cToolSummary(tool: CToolName, input?: AcpRecord): string {
  if (tool === "delete_bot") return `永久删除伙伴「${String(input?.target ?? "").slice(0,128)}」`;
  if (tool === "ask_bot") {
    const target = typeof input?.target === "string" ? input.target.trim().slice(0, 100) : "";
    return `向 @${target || "房间成员"} 提问（每次单独确认）`;
  }
  if (tool === "browser_control") {
    const action = typeof input?.action === "string" ? input.action : "navigate";
    const url = typeof input?.url === "string" ? ` ${input.url.trim().slice(0, 120)}` : "";
    const ref = typeof input?.ref === "string" ? ` ${input.ref.trim()}` : "";
    return `受控浏览器 · ${action}${url || ref}`;
  }
  if (tool === "read_handoff") {
    return "分段读取群交接原文（按当前成员权限校验）";
  }
  if (tool === "list_bots") {
    return "查看可用伙伴与群聊列表（每次单独确认）";
  }
  if (tool === "manage_room") {
    const action = typeof input?.action === "string" ? input.action : "create";
    const label = typeof input?.name === "string" ? input.name.trim() : typeof input?.room === "string" ? input.room.trim() : "";
    if (action === "delete") return `群聊操作 delete「${String(input?.room ?? "").slice(0,128)}」（永久删除群与历史）`;
    return `群聊操作 ${action}${label ? `「${label.slice(0, 60)}」` : ""}`;
  }
  if (tool === "create_bot") {
    const name = typeof input?.name === "string" ? input.name.trim() : "";
    return `创建新伙伴${name ? `「${name.slice(0, 40)}」` : ""}`;
  }
  if (tool === "ask_model") {
    const model = typeof input?.model === "string" ? input.model.trim() : "";
    return `跨模型独立复核 ${model ? `(${model.slice(0, 60)})` : ""}`;
  }
  if (tool === "ask_user") {
    const q = typeof input?.question === "string" ? input.question.trim().slice(0, 60) : "";
    return `向用户提问${q ? `：${q}` : ""}`;
  }
  if (tool === "check_back") return `预约延时回查${typeof input?.reason === "string" ? `：${input.reason.slice(0, 50)}` : ""}`;
  if (tool === "wait_until") return `条件监听${typeof input?.kind === "string" ? ` (${input.kind})` : ""}`;
  if (tool === "schedule_routine") return `管理定时任务 (${typeof input?.action === "string" ? input.action : "list"})`;
  if (isDocumentTool(tool)) return "处理本轮文档";
  if (tool === "todo_update") return `更新推进清单`;
  if (tool === "manage_skill") {
    const action = typeof input?.action === "string" ? input.action : "list";
    const name = typeof input?.name === "string" ? input.name.trim().slice(0, 60) : "";
    return `管理技能 (${action})${name ? `「${name}」` : ""}`;
  }
  return tool === "memory_search" ? "搜索长期记忆（每次单独确认）" : "提议团队记忆（每次单独确认）";
}

export function cToolOptions(options: ApprovalOption[]): ApprovalOption[] {
  return options.filter((option) => option.kind === "allow_once" || option.kind.startsWith("reject"));
}

function normalizeAcpToolStatus(rawStatus: string): ToolActivity["status"] {
  if (rawStatus === "completed") return "completed";
  if (rawStatus === "failed" || rawStatus === "cancelled") return "failed";
  if (rawStatus === "pending") return "pending";
  return "running";
}

function extractAcpToolOutput(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  return content
    .map((item: AcpRecord) => item.text ?? item.content?.text ?? "")
    .filter(Boolean)
    .join("\n");
}

function resolveMergedToolTitle(update: AcpRecord, previous?: ToolActivity): string {
  const raw = update.rawInput?.command ?? update.title ?? previous?.title ?? "工具调用";
  return String(raw).slice(0, 300);
}

export function mergeAcpToolActivity(cache: Map<string, ToolActivity>, update: AcpRecord): ToolActivity | undefined {
  const id = String(update.toolCallId ?? update.title ?? update.kind ?? "tool");
  const previous = cache.get(id);
  if (previous && (previous.status === "completed" || previous.status === "failed")) return undefined;
  const now = Date.now();
  const fallbackStatus = update.sessionUpdate === "tool_call" ? "pending" : "running";
  const status = normalizeAcpToolStatus(String(update.status ?? previous?.status ?? fallbackStatus));
  const output = extractAcpToolOutput(update.content);
  const terminal = status === "completed" || status === "failed";
  const error = status === "failed" ? acpText(update.rawOutput ?? update.content?.text ?? output ?? update.title, 800) : undefined;
  const tool: ToolActivity = {
    id,
    title: resolveMergedToolTitle(update, previous),
    kind: String(update.kind ?? previous?.kind ?? "tool"),
    status,
    input: acpText(update.rawInput) ?? previous?.input,
    output: acpText(update.rawOutput ?? output) ?? previous?.output,
    startedAt: previous?.startedAt ?? now,
    ...(terminal ? { endedAt: previous?.endedAt ?? now } : {}),
    ...(error ? { error } : {}),
  };
  cache.set(id, tool);
  return tool;
}

export function extractEffortsFrom(configs: unknown): { options: EffortOption[]; current?: string; configId: string } | undefined {
  if (!Array.isArray(configs)) return undefined;
  const option = configs.find((item) => item && typeof item === "object"
    && (["effort","reasoning_effort","reasoningEffort","thinking_level"].includes(String((item as AcpRecord).id)) || (item as AcpRecord).category === "thought_level"));
  if (!option || !Array.isArray((option as AcpRecord).options)) return undefined;
  const options = ((option as AcpRecord).options as AcpRecord[])
    .flatMap(item => Array.isArray(item?.options) ? item.options : [item])
    .flatMap((item) => typeof item?.value === "string" ? [{ value: item.value, label: String(item.name ?? item.value) }] : []);
  if (options.length === 0) return undefined;
  const current = typeof (option as AcpRecord).currentValue === "string" ? String((option as AcpRecord).currentValue) : undefined;
  return { options, configId: String((option as AcpRecord).id ?? "effort"), ...(current ? { current } : {}) };
}
