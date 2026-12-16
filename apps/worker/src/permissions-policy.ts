import { isDocumentTool } from "../../../packages/protocol/src/index.ts";
import {
  DEFAULT_GLOBAL_PERMISSIONS,
  TWO_WAY_PERMISSION_CATEGORIES,
  mergePermissionProfile,
  type ApprovalAutoReason,
  type ApprovalDescriptor,
  type ApprovalMode,
  type BotInfo,
  type CToolName,
  type GlobalPermissionConfig,
  type PermissionCategory,
  type PermissionLevel,
  type RoomInfo,
  type SentinelGuardConfig,
  type ThreadInfo,
} from "../../../packages/protocol/src/index.ts";

const SENTINEL_DESTRUCTIVE_RE = /\b(?:git\s+push\s+(?:--force|-f)\b|rm\s+-[a-z]*r[a-z]*f\s+(?:\/|~|\$HOME|\*)|remove-item\b.*-recurse.*-force|drop\s+(?:table|database)\b|truncate\s+table\b|mkfs\.|format\s+[a-z]:)/i;
const SENTINEL_PAYMENT_RE = /\b(?:checkout|purchase|confirm_payment|transfer_funds|stripe\.charges|wire_transfer)\b|(?:确认付款|立即支付|提交订单并支付|银行转账|大额转账)/i;

/** Meta Muse Sentinel 风格高危红线：即使在 Full Access 下也可拦截外发、破坏命令与资金操作。 */
export function detectSentinelRedline(params: {
  category: PermissionCategory;
  tool: string;
  summary: string;
  descriptor?: ApprovalDescriptor;
  sentinelGuard?: SentinelGuardConfig;
}): string | null {
  const cfg = params.sentinelGuard;
  if (!cfg?.enabled) return null;
  const text = `${params.tool} ${params.descriptor?.command ?? ""} ${params.descriptor?.rawPath ?? ""} ${params.summary}`;
  if (cfg.blockExternalSend !== false && params.category === "send_out") {
    return "Sentinel 高危红线：对外发送邮件、消息或 Webhook 需人工确认（可在设置中调整）";
  }
  if (cfg.blockDestructiveShell !== false && SENTINEL_DESTRUCTIVE_RE.test(text)) {
    return "Sentinel 高危红线：检测到强推、递归强删或删库/格式化风险命令，已拦截待确认";
  }
  if (cfg.blockPaymentKeywords !== false && SENTINEL_PAYMENT_RE.test(text)) {
    return "Sentinel 高危红线：涉及付款、下单支付或资金转账操作，需人工二次确认";
  }
  return null;
}

const PROTECTED_BASENAME_RE = /(?:^|[\\/])(?:\.env(?:\.[^\\/]+)?|AGENTS\.md|CLAUDE\.md|wrangler\.toml|llm-authorizations\.json|auth\.json|\.git[\\/]config)$/i;
const AI_CONFIG_PATH_RE = /(?:^|[\\/])(?:\.claude|\.codex|\.cursor|\.agents|\.opencode|llm-authorizations\.json)(?:[\\/]|$)/i;
const DANGEROUS_SHELL_RE = /\b(?:rm\s+-rf\s+\/|sudo\s+|mkfs\b|format\s+[a-z]:|shutdown\b|reboot\b|git\s+push\s+--force)/i;
const SEND_OUT_RE = /\b(?:git\s+push|curl\s+.*(?:-X\s*(?:POST|PUT|PATCH|DELETE)|--data|-d\s)|sendmail|slack|webhook|publish)\b/i;

function normalizeComparePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function isPathInsideWorkspace(targetPath: string | undefined, workspace: string | undefined): boolean {
  if (!targetPath || !workspace) return false;
  const normTarget = normalizeComparePath(targetPath);
  const normWs = normalizeComparePath(workspace);
  if (!normTarget || !normWs) return false;
  return normTarget === normWs || normTarget.startsWith(`${normWs}/`);
}

export function isProtectedTargetPath(descriptor: ApprovalDescriptor | undefined): boolean {
  if (!descriptor) return false;
  const candidates = [
    descriptor.path,
    descriptor.rawPath,
    ...(descriptor.paths?.map((p) => p.path) ?? []),
  ].filter((item): item is string => typeof item === "string" && item.length > 0);
  return candidates.some((p) => PROTECTED_BASENAME_RE.test(p));
}

function touchesAiConfigPath(descriptor: ApprovalDescriptor | undefined, summary: string): boolean {
  const candidates = [
    descriptor?.path,
    descriptor?.rawPath,
    ...(descriptor?.paths?.map((p) => p.path) ?? []),
    summary,
  ].filter((item): item is string => typeof item === "string" && item.length > 0);
  return candidates.some((p) => AI_CONFIG_PATH_RE.test(p));
}

function extractUrlHostnames(text: string): string[] {
  const hosts: string[] = [];
  const matches = text.match(/https?:\/\/[^\s"'<>)+]+/gi) ?? [];
  for (const raw of matches) {
    try {
      const host = new URL(raw).hostname.toLowerCase();
      if (host && !hosts.includes(host)) hosts.push(host);
    } catch {
      // ignore malformed url
    }
  }
  return hosts;
}

function isDomainAllowed(host: string, allowedDomains: string[]): boolean {
  const h = host.toLowerCase();
  return allowedDomains.some((domain) => h === domain || h.endsWith(`.${domain}`));
}

export function classifyApprovalCategory(input: {
  tool: string;
  summary: string;
  descriptor?: ApprovalDescriptor;
  cTool?: CToolName;
}): PermissionCategory {
  const { tool, summary, descriptor, cTool } = input;
  const lowerTool = tool.trim().toLowerCase();

  if (cTool === "ask_bot" || cTool === "manage_room" || cTool === "create_bot" || cTool === "delete_bot" || /^(?:ask_bot|manage_room|delegate|subagent|task)$/i.test(lowerTool)) {
    return "agent_delegation";
  }
  if (cTool === "ask_user" || cTool === "check_back" || cTool === "wait_until" || cTool === "todo_update" || cTool === "manage_skill") {
    return "read_messages";
  }
  if (isDocumentTool(cTool) || cTool === "memory_search" || cTool === "read_handoff" || cTool === "list_bots") {
    return "read_messages";
  }
  if (cTool === "memory_propose" || cTool === "schedule_routine") {
    return "connector";
  }
  if (
    cTool === "browser_control" ||
    /^(?:mcp__aster_browser__browser_control|aster_browser_control|browser_(?:control|navigate|snapshot|click|fill|scroll|press_key|hover|wait_for|back|extract|screenshot|close))$/i.test(lowerTool) ||
    /computer|mouse|keyboard|screen_capture|gui_click|desktop_control/i.test(lowerTool)
  ) {
    return "computer";
  }
  if (touchesAiConfigPath(descriptor, `${tool} ${summary}`)) {
    return "read_ai_config";
  }
  if (
    /^(?:send_email|send_mail|post_message|slack_send|webhook_post|publish)$/i.test(lowerTool) ||
    (descriptor?.kind === "shell" && SEND_OUT_RE.test(`${descriptor.command ?? ""} ${summary}`))
  ) {
    return "send_out";
  }
  if (
    /^(?:webfetch|web_fetch|websearch|web_search|fetch_url|http_get)$/i.test(lowerTool) ||
    (descriptor?.kind === "external" && /^https?:\/\//i.test(descriptor.rawPath ?? summary))
  ) {
    return "web";
  }
  if (descriptor?.kind === "shell" || /^(?:bash|sh|zsh|powershell|pwsh|cmd|shell|terminal|execute|run_command)$/i.test(lowerTool)) {
    return "run_command";
  }
  if (descriptor?.kind === "edit" || /^(?:edit|write|write_file|patch|apply_patch|multiedit|delete_file|move_file)$/i.test(lowerTool)) {
    return "write_file";
  }
  if (descriptor?.kind === "glob" || /^(?:ls|list_dir|glob|find_files)$/i.test(lowerTool)) {
    return "list_dir";
  }
  if (descriptor?.kind === "read" || /^(?:read|read_file|view|cat|grep|ripgrep)$/i.test(lowerTool)) {
    return "read_file";
  }
  return "connector";
}

/**
 * 解析本轮生效权限：
 * - 群聊（含群内 lane 任务线程）：只合并 globalPermissions + room.settings.permissionOverrides，不读取成员单聊设置。
 * - 单聊：只合并 globalPermissions + bot.permissionOverrides。
 */
export function resolveEffectivePermissions(input: {
  globalPermissions?: GlobalPermissionConfig;
  room?: RoomInfo;
  bot?: BotInfo;
  memberReadonly?: boolean;
}): GlobalPermissionConfig {
  const base = input.room
    ? mergePermissionProfile(input.globalPermissions ?? DEFAULT_GLOBAL_PERMISSIONS, input.room.settings?.permissionOverrides)
    : mergePermissionProfile(input.globalPermissions ?? DEFAULT_GLOBAL_PERMISSIONS, input.bot?.permissionOverrides);

  if (input.memberReadonly) {
    return {
      ...base,
      write_file: "never",
      send_out: "never",
      computer: "never",
    };
  }
  return base;
}

export type PolicyDecision =
  | { action: "deny"; category: PermissionCategory; reason: string }
  | { action: "auto_allow"; category: PermissionCategory; autoReason: ApprovalAutoReason }
  | { action: "ask"; category: PermissionCategory; reason: string };

const CATEGORY_LABELS: Partial<Record<PermissionCategory, string>> = {
  read_file: "读取工作区文件",
  list_dir: "列举目录或全局搜索",
  write_file: "写入或修改文件",
  run_command: "执行本机命令",
  web: "联网请求",
  computer: "本机桌面/浏览器操作",
  send_out: "对外发送消息或邮件",
  read_ai_config: "读取其他 AI 客户端配置",
  read_messages: "读取消息与记忆",
  agent_delegation: "委派智能体与团队编排",
  connector: "外部连接器调用",
};

export function evaluateApprovalPolicy(input: {
  tool: string;
  summary: string;
  descriptor?: ApprovalDescriptor;
  cTool?: CToolName;
  workspace?: string;
  daemonWorkspace?: string;
  approvalMode?: ApprovalMode;
  sentinelGuard?: SentinelGuardConfig;
  globalPermissions?: GlobalPermissionConfig;
  room?: RoomInfo;
  thread?: ThreadInfo;
  bot?: BotInfo;
  memberReadonly?: boolean;
}): PolicyDecision {
  const category = classifyApprovalCategory({
    tool: input.tool,
    summary: input.summary,
    descriptor: input.descriptor,
    cTool: input.cTool,
  });

  // Memory calls remain bound to the current turn and exact args digest; authorization of the call is separate from acceptance of a conflicting memory.
  if(input.cTool==="memory_search"||input.cTool==="memory_propose"){
    const effective=resolveEffectivePermissions(input);
    if(effective[category]==="never"|| (input.room?.settings?.enabledConnectors && !input.room.settings.enabledConnectors.includes(input.cTool)))return {action:"deny",category,reason:"memory_permission_denied"};
    if(input.memberReadonly&&input.cTool==="memory_propose")return {action:"deny",category,reason:"readonly_member_memory_write_denied"};
    return {action:"auto_allow",category,autoReason:input.cTool==="memory_search"?"safe_read":"policy_always"};
  }

  // ask_user / check_back / wait_until / todo_update 为内部注意力卸载/进度工具，不改外部工作区，直接放行
  if (isDocumentTool(input.cTool) || input.cTool === "ask_user" || input.cTool === "check_back" || input.cTool === "wait_until" || input.cTool === "todo_update") {
    return { action: "auto_allow", category, autoReason: "safe_read" };
  }
  if (input.cTool === "manage_skill") {
    if (input.memberReadonly) return { action: "deny", category, reason: "readonly_member_skill_write_denied" };
    return { action: "auto_allow", category, autoReason: "policy_always" };
  }

  if (input.cTool === "delete_bot" || (input.cTool === "manage_room" && input.summary.startsWith("群聊操作 delete")) || (input.cTool === "schedule_routine" && input.summary.startsWith("管理定时任务 (delete)"))) {
    return { action:"ask", category, reason:"永久删除团队数据必须逐次人工确认，不适用自动放行" };
  }

  // OpenMausBot 风格「完全放行（Full access）」：若启用 Sentinel 红线，则对外发/强推删库/付款仍强制弹确认卡。
  if (input.approvalMode === "full") {
    const redlineReason = detectSentinelRedline({
      category,
      tool: input.tool,
      summary: input.summary,
      descriptor: input.descriptor,
      sentinelGuard: input.sentinelGuard,
    });
    if (redlineReason) {
      return { action: "ask", category, reason: redlineReason };
    }
    return { action: "auto_allow", category, autoReason: "full_access" };
  }
  const effective = resolveEffectivePermissions({
    globalPermissions: input.globalPermissions,
    room: input.room,
    bot: input.bot,
    memberReadonly: input.memberReadonly,
  });

  // 群能用的连接：若群关闭了对应连接器，直接拒绝（browser_control / read_handoff / list_bots / manage_room 不受旧连接器列表阻断）
    if (
      input.room
      && input.cTool
      && !["browser_control", "read_handoff", "list_bots", "manage_room", "schedule_routine"].includes(input.cTool)
    ) {
    const enabled = input.room.settings?.enabledConnectors;
    if (Array.isArray(enabled) && !enabled.includes(input.cTool)) {
      return { action: "deny", category, reason: "connector_disabled_in_room" };
    }
  }

  // 只读成员不允许执行非只读命令
  if (input.memberReadonly && category === "run_command" && input.descriptor?.safeReadOnlyShell !== true) {
    return { action: "deny", category, reason: "readonly_member_shell_denied" };
  }

  const level: PermissionLevel = effective[category];
  if (level === "never") {
    return { action: "deny", category, reason: `policy_never:${category}` };
  }
  if (input.cTool === "schedule_routine") {
    return { action: "auto_allow", category, autoReason: "safe_read" };
  }

  // C1/C2/C3 本机网关工具保留单次 argsDigest 绑定确认，只受 never 拦截，不走批量静默放行
  if (input.cTool) {
    return { action: "ask", category, reason: "本机内置网关工具需单次确认，防止越权调用或误改团队状态" };
  }

  // 二档高风险类别（computer / send_out / read_ai_config）与受保护敏感文件永不自动批准
  if (TWO_WAY_PERMISSION_CATEGORIES.has(category)) {
    return { action: "ask", category, reason: `「${CATEGORY_LABELS[category] ?? category}」属于高影响外部或系统操作，需逐次确认` };
  }
  if (isProtectedTargetPath(input.descriptor)) {
    return { action: "ask", category, reason: "目标涉及受保护目录、配置或敏感密钥路径，已禁用自动放行" };
  }

  // 联网域名范围检查：关闭扩大联网范围时，不在白名单内的域名必须询问或阻断
  if ((category === "web" || category === "computer") && !effective.network.allowAll) {
    const hosts = extractUrlHostnames(`${input.descriptor?.rawPath ?? ""} ${input.summary}`);
    if (hosts.length > 0 && hosts.some((host) => !isDomainAllowed(host, effective.network.domains))) {
      return { action: "ask", category, reason: `访问域名「${hosts[0]}」未在当前联网白名单内` };
    }
    if (category === "web" && hosts.length === 0) {
      return { action: "ask", category, reason: "未能识别此次联网请求的目标域名，需人工确认" };
    }
  }

  const effectiveWs = input.workspace || input.daemonWorkspace || "";
  const canSafelyAutoAllow = (): boolean => {
    const desc = input.descriptor;
    if (category === "read_file" || category === "list_dir" || category === "write_file") {
      if (!desc || desc.verified !== true) return false;
      if (Array.isArray(desc.paths) && desc.paths.length > 0) {
        return effectiveWs ? desc.paths.every((p) => isPathInsideWorkspace(p.path, effectiveWs)) : false;
      }
      if (desc.path) {
        return effectiveWs ? isPathInsideWorkspace(desc.path, effectiveWs) : Boolean(desc.reusable);
      }
      return desc.kind === "glob";
    }
    if (category === "run_command") {
      const cmdText = `${desc?.command ?? ""} ${input.summary}`;
      if (DANGEROUS_SHELL_RE.test(cmdText)) return false;
      if (desc?.cwd && effectiveWs && !isPathInsideWorkspace(desc.cwd, effectiveWs)) return false;
      return true;
    }
    if (category === "web") {
      return true;
    }
    return true;
  };

  const explicitOverride = input.room
    ? input.room.settings?.permissionOverrides?.[category]
    : input.bot?.permissionOverrides?.[category];

  if (level === "always" && canSafelyAutoAllow()) {
    // 保留现有 safe_read / safe_readonly_shell 审计分类，其他显式 always 策略记录为 policy_always
    if (category === "read_file" && input.descriptor?.kind === "read" && input.descriptor?.reusable === true) {
      return { action: "auto_allow", category, autoReason: "safe_read" };
    }
    if (category === "run_command" && input.descriptor?.safeReadOnlyShell === true) {
      return { action: "auto_allow", category, autoReason: "safe_readonly_shell" };
    }
    if (category === "list_dir" && input.descriptor?.kind === "glob" && input.descriptor?.pattern && !explicitOverride && !input.thread?.autoApprove) {
      return { action: "ask", category, reason: "通配符全局搜索可能扫描较多目录，未配置自动放行前需确认" };
    }
    if (category !== "write_file" || explicitOverride === "always" || input.globalPermissions?.write_file === "always") {
      return { action: "auto_allow", category, autoReason: "policy_always" };
    }
  }

  if (input.thread?.autoApprove === true && canSafelyAutoAllow()) {
    return { action: "auto_allow", category, autoReason: "room_auto_approve" };
  }

  if (input.descriptor?.scriptPath) {
    return {
      action: "ask",
      category,
      reason: `将执行本地脚本 ${input.descriptor.scriptPath}${input.descriptor.scriptSha256 ? `（SHA-256 ${input.descriptor.scriptSha256.slice(0, 12)}）` : ""}，放行后执行前会复验内容未被篡改`,
    };
  }
  const askReason = input.workspace && category === "write_file" && !input.descriptor?.verified
    ? "写操作路径未完成工作区边界核验，需确认后执行"
    : level === "always"
      ? `虽开启「${CATEGORY_LABELS[category] ?? category}」自动放行，但操作超出工作区安全范围或涉及危险命令，需单次确认`
      : `当前权限策略将「${CATEGORY_LABELS[category] ?? category}」设为单次询问`;
  return { action: "ask", category, reason: askReason };
}
