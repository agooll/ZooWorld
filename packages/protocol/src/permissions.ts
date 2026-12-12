import { DEV_TEAM } from "./dev-team.ts";
export type ApprovalMode = "full" | "ask";

export type PermissionLevel = "never" | "ask" | "always";
export type TwoWayPermissionLevel = "never" | "ask";

export type PermissionCategory =
  | "run_command"
  | "read_file"
  | "list_dir"
  | "write_file"
  | "web"
  | "computer"
  | "connector"
  | "send_out"
  | "read_ai_config"
  | "read_messages"
  | "agent_delegation";

export const TWO_WAY_PERMISSION_CATEGORIES: ReadonlySet<PermissionCategory> = new Set<PermissionCategory>([
  "computer",
  "send_out",
  "read_ai_config",
]);

export const ALL_PERMISSION_CATEGORIES: readonly PermissionCategory[] = [
  "run_command",
  "read_file",
  "list_dir",
  "write_file",
  "web",
  "computer",
  "connector",
  "send_out",
  "read_ai_config",
  "read_messages",
  "agent_delegation",
] as const;

export interface NetworkPermissionConfig {
  allowAll: boolean;
  domains: string[];
}

export interface GlobalPermissionConfig {
  run_command: PermissionLevel;
  read_file: PermissionLevel;
  list_dir: PermissionLevel;
  write_file: PermissionLevel;
  web: PermissionLevel;
  network: NetworkPermissionConfig;
  computer: TwoWayPermissionLevel;
  connector: PermissionLevel;
  send_out: TwoWayPermissionLevel;
  read_ai_config: TwoWayPermissionLevel;
  read_messages: PermissionLevel;
  agent_delegation: PermissionLevel;
}

export type PermissionOverrides = {
  [K in PermissionCategory]?: PermissionLevel | null;
} & {
  network?: Partial<NetworkPermissionConfig> | null;
};

export const DEFAULT_GLOBAL_PERMISSIONS: GlobalPermissionConfig = {
  run_command: "ask",
  read_file: "always",
  list_dir: "always",
  write_file: "ask",
  web: "always",
  network: { allowAll: true, domains: [] },
  computer: "ask",
  connector: "ask",
  send_out: "ask",
  read_ai_config: "ask",
  read_messages: "always",
  agent_delegation: "ask",
};

export function clampPermissionLevel(category: PermissionCategory, level: unknown): PermissionLevel | undefined {
  if (level !== "never" && level !== "ask" && level !== "always") return undefined;
  if (TWO_WAY_PERMISSION_CATEGORIES.has(category) && level === "always") return "ask";
  return level;
}

export function sanitizeDomainList(domains: unknown): string[] {
  if (!Array.isArray(domains)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of domains) {
    if (typeof item !== "string") continue;
    const normalized = item
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/\/.*$/, "")
      .replace(/:\d+$/, "");
    if (!normalized || normalized.length > 160 || /[\s/\\@?#]/.test(normalized)) continue;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= 64) break;
  }
  return out;
}

export function sanitizePermissionOverrides(
  raw: unknown,
  base?: PermissionOverrides,
): PermissionOverrides | undefined {
  if (raw === null) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const next: PermissionOverrides = { ...(base ?? {}) };

  for (const category of ALL_PERMISSION_CATEGORIES) {
    if (!(category in obj)) continue;
    const value = obj[category];
    if (value === null || value === undefined) {
      delete next[category];
      continue;
    }
    const clamped = clampPermissionLevel(category, value);
    if (!clamped) return undefined;
    next[category] = clamped;
  }

  if ("network" in obj) {
    const net = obj.network;
    if (net === null || net === undefined) {
      delete next.network;
    } else if (typeof net === "object" && !Array.isArray(net)) {
      const netObj = net as Record<string, unknown>;
      const mergedNet: Partial<NetworkPermissionConfig> = { ...(next.network ?? {}) };
      if ("allowAll" in netObj) {
        if (netObj.allowAll === null || netObj.allowAll === undefined) delete mergedNet.allowAll;
        else if (typeof netObj.allowAll === "boolean") mergedNet.allowAll = netObj.allowAll;
        else return undefined;
      }
      if ("domains" in netObj) {
        if (netObj.domains === null || netObj.domains === undefined) delete mergedNet.domains;
        else if (Array.isArray(netObj.domains)) mergedNet.domains = sanitizeDomainList(netObj.domains);
        else return undefined;
      }
      if (mergedNet.allowAll === undefined && mergedNet.domains === undefined) delete next.network;
      else next.network = mergedNet;
    } else {
      return undefined;
    }
  }
  return next;
}

export function sanitizeGlobalPermissions(
  raw: unknown,
  current: GlobalPermissionConfig = DEFAULT_GLOBAL_PERMISSIONS,
): GlobalPermissionConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const next: GlobalPermissionConfig = {
    ...current,
    network: { ...current.network, domains: [...current.network.domains] },
  };
  for (const category of ALL_PERMISSION_CATEGORIES) {
    if (!(category in obj) || obj[category] === undefined) continue;
    const clamped = clampPermissionLevel(category, obj[category]);
    if (!clamped) return undefined;
    (next as unknown as Record<string, unknown>)[category] = clamped;
  }
  if ("network" in obj && obj.network !== undefined) {
    if (!obj.network || typeof obj.network !== "object" || Array.isArray(obj.network)) return undefined;
    const netObj = obj.network as Record<string, unknown>;
    if ("allowAll" in netObj && netObj.allowAll !== undefined) {
      if (typeof netObj.allowAll !== "boolean") return undefined;
      next.network.allowAll = netObj.allowAll;
    }
    if ("domains" in netObj && netObj.domains !== undefined) {
      if (!Array.isArray(netObj.domains)) return undefined;
      next.network.domains = sanitizeDomainList(netObj.domains);
    }
  }
  return next;
}

/**
 * 合并有效权限：未单独设置的项跟随全局默认。
 * 群聊使用 mergePermissionProfile(global, roomOverrides)，不读取也不修改成员单聊权限。
 */
export function mergePermissionProfile(
  globalConfig?: GlobalPermissionConfig,
  overrides?: PermissionOverrides,
): GlobalPermissionConfig {
  const base = globalConfig ?? DEFAULT_GLOBAL_PERMISSIONS;
  const ov = overrides ?? {};
  return {
    run_command: clampPermissionLevel("run_command", ov.run_command) ?? base.run_command,
    read_file: clampPermissionLevel("read_file", ov.read_file) ?? base.read_file,
    list_dir: clampPermissionLevel("list_dir", ov.list_dir) ?? base.list_dir,
    write_file: clampPermissionLevel("write_file", ov.write_file) ?? base.write_file,
    web: clampPermissionLevel("web", ov.web) ?? base.web,
    network: {
      allowAll: typeof ov.network?.allowAll === "boolean" ? ov.network.allowAll : base.network.allowAll,
      domains: Array.isArray(ov.network?.domains) ? sanitizeDomainList(ov.network.domains) : [...base.network.domains],
    },
    computer: (clampPermissionLevel("computer", ov.computer) as TwoWayPermissionLevel | undefined) ?? base.computer,
    connector: clampPermissionLevel("connector", ov.connector) ?? base.connector,
    send_out: (clampPermissionLevel("send_out", ov.send_out) as TwoWayPermissionLevel | undefined) ?? base.send_out,
    read_ai_config: (clampPermissionLevel("read_ai_config", ov.read_ai_config) as TwoWayPermissionLevel | undefined) ?? base.read_ai_config,
    read_messages: clampPermissionLevel("read_messages", ov.read_messages) ?? base.read_messages,
    agent_delegation: clampPermissionLevel("agent_delegation", ov.agent_delegation) ?? base.agent_delegation,
  };
}

export interface ExecutionLimits {
  toolCalls: number;
  modelRequests: number;
  activeMinutes: number;
  childConcurrency: number;
  childTasks: number;
  childDepth: number;
  tokens?: number | null;
  costUsd?: number | null;
}

export const DEFAULT_EXECUTION_LIMITS: ExecutionLimits = {
  toolCalls: 80,
  modelRequests: 40,
  activeMinutes: 30,
  childConcurrency: 3,
  childTasks: 12,
  childDepth: 2,
  tokens: null,
  costUsd: null,
};

export function sanitizeExecutionLimits(raw: unknown, fallback: ExecutionLimits = DEFAULT_EXECUTION_LIMITS): ExecutionLimits | undefined {
  if (raw === null) return { ...DEFAULT_EXECUTION_LIMITS };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const intInRange = (key: keyof ExecutionLimits, min: number, max: number, def: number): number | undefined => {
    if (!(key in obj) || obj[key] === undefined) return def;
    const v = obj[key];
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) return undefined;
    return v;
  };
  const toolCalls = intInRange("toolCalls", 1, 1000, fallback.toolCalls);
  const modelRequests = intInRange("modelRequests", 1, 500, fallback.modelRequests);
  const activeMinutes = intInRange("activeMinutes", 1, 480, fallback.activeMinutes);
  const childConcurrency = intInRange("childConcurrency", 1, 10, fallback.childConcurrency);
  const childTasks = intInRange("childTasks", 1, 100, fallback.childTasks);
  const childDepth = intInRange("childDepth", 1, 5, fallback.childDepth);
  if (
    toolCalls === undefined ||
    modelRequests === undefined ||
    activeMinutes === undefined ||
    childConcurrency === undefined ||
    childTasks === undefined ||
    childDepth === undefined
  ) {
    return undefined;
  }
  let tokens: number | null = fallback.tokens ?? null;
  if ("tokens" in obj) {
    if (obj.tokens === null || obj.tokens === undefined || obj.tokens === "") tokens = null;
    else if (typeof obj.tokens === "number" && Number.isFinite(obj.tokens) && obj.tokens >= 1000 && obj.tokens <= 100_000_000) {
      tokens = Math.round(obj.tokens);
    } else return undefined;
  }
  let costUsd: number | null = fallback.costUsd ?? null;
  if ("costUsd" in obj) {
    if (obj.costUsd === null || obj.costUsd === undefined || obj.costUsd === "") costUsd = null;
    else if (typeof obj.costUsd === "number" && Number.isFinite(obj.costUsd) && obj.costUsd >= 0.01 && obj.costUsd <= 10_000) {
      costUsd = Math.round(obj.costUsd * 100) / 100;
    } else return undefined;
  }
  return { toolCalls, modelRequests, activeMinutes, childConcurrency, childTasks, childDepth, tokens, costUsd };
}

export interface SkillItem {
  id: string;
  name: string;
  description?: string;
  instructions: string;
  source: "builtin" | "imported" | "custom";
  sourceTool?: string;
  enabled: boolean;
  sourcePath?: string;
  version?: string;
  contentSha256?: string;
  resourceDir?: string;
  relativeRefs?: string[];
  loadMode?: "inline" | "on_demand";
  readStatus?: "ready" | "missing" | "unreadable";
  readError?: string;
}

export const BUILT_IN_SKILLS: readonly SkillItem[] = [
  {
    id: "builtin:fullstack-impl",
    name: "全栈实现与重构",
    description: "按最小可验证闭环完成前后端改动，先读上下文再动手修改。",
    instructions: "先阅读相关模块与类型契约，做最小闭环修改；不引入未请求的抽象或多余文件，改动后主动说明关键路径与待验证点。",
    source: "builtin",
    enabled: true,
  },
  {
    id: "builtin:test-verification",
    name: "自动化测试与回归验证",
    description: "针对变更编写或运行最小验证命令，定位真实失败栈并给出证据。",
    instructions: "优先运行目标单测、类型检查与最小复现脚本；区分环境阻塞与代码缺陷，在结论中贴出真实验证结果与边界用例。",
    source: "builtin",
    enabled: false,
  },
  {
    id: "builtin:code-review",
    name: "代码审查与风险把关",
    description: "检查正确性、状态竞态、权限越界与向后兼容性，只提有依据的问题。",
    instructions: "聚焦真实缺陷、状态一致性、安全权限边界与回归风险；指出具体文件与触发条件，避免空泛风格点评。",
    source: "builtin",
    enabled: false,
  },
  {
    id: "builtin:structured-research",
    name: "多源调研与交叉核验",
    description: "拆解复杂问题、核验事实来源并先给结论再给依据。",
    instructions: "先给明确结论与决策建议，再列出核验过的事实依据、假设前提与未决风险；严禁编造未验证的数据。",
    source: "builtin",
    enabled: false,
  },
  {
    id: "builtin:spec-breakdown",
    name: "需求拆解与验收定义",
    description: "把模糊目标拆成职责清晰、验收可判定的步骤清单。",
    instructions: "将任务拆为 2-5 个边界清晰、可独立验收的步骤，明确每步负责人、输入依赖与完成标准。",
    source: "builtin",
    enabled: false,
  },
];

function sanitizeRelativeRefs(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const cleaned: string[] = [];
  for (const r of raw) {
    if (typeof r !== "string") continue;
    const norm = r.trim().replace(/\\/g, "/");
    if (!norm || norm.startsWith("/") || norm.includes("..") || norm.length > 200) continue;
    if (!cleaned.includes(norm)) cleaned.push(norm);
    if (cleaned.length >= 24) break;
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

export function sanitizeSkillItems(raw: unknown): SkillItem[] | undefined {
  if (!Array.isArray(raw) || raw.length > 60) return undefined;
  const out: SkillItem[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") return undefined;
    const item = entry as Record<string, unknown>;
    const id = typeof item.id === "string" && item.id.trim() ? item.id.trim().slice(0, 120) : "";
    const name = typeof item.name === "string" ? item.name.trim() : "";
    const instructions = typeof item.instructions === "string" ? item.instructions.trim() : "";
    const source = item.source === "builtin" || item.source === "imported" || item.source === "custom" ? item.source : "custom";
    const enabled = typeof item.enabled === "boolean" ? item.enabled : true;
    const maxLen = source === "imported" ? 65_536 : 8_000;
    if (!id || !name || name.length > 80 || /[\r\n]/.test(name) || !instructions || instructions.length > maxLen) {
      return undefined;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    const relativeRefs = sanitizeRelativeRefs(item.relativeRefs);
    const readStatus = item.readStatus === "ready" || item.readStatus === "missing" || item.readStatus === "unreadable"
      ? item.readStatus
      : undefined;
    const loadMode = item.loadMode === "inline" || item.loadMode === "on_demand" ? item.loadMode : undefined;
    out.push({
      id,
      name,
      ...(typeof item.description === "string" && item.description.trim() ? { description: item.description.trim().slice(0, 240) } : {}),
      instructions,
      source,
      ...(typeof item.sourceTool === "string" && item.sourceTool.trim() ? { sourceTool: item.sourceTool.trim().slice(0, 40) } : {}),
      enabled,
      ...(typeof item.sourcePath === "string" && item.sourcePath.trim() ? { sourcePath: item.sourcePath.trim().slice(0, 500) } : {}),
      ...(typeof item.version === "string" && item.version.trim() ? { version: item.version.trim().slice(0, 64) } : {}),
      ...(typeof item.contentSha256 === "string" && /^[a-f0-9]{64}$/i.test(item.contentSha256.trim()) ? { contentSha256: item.contentSha256.trim().toLowerCase() } : {}),
      ...(typeof item.resourceDir === "string" && item.resourceDir.trim() ? { resourceDir: item.resourceDir.trim().slice(0, 500) } : {}),
      ...(relativeRefs ? { relativeRefs } : {}),
      ...(loadMode ? { loadMode } : {}),
      ...(readStatus ? { readStatus } : {}),
      ...(typeof item.readError === "string" && item.readError.trim() ? { readError: item.readError.trim().slice(0, 240) } : {}),
    });
  }
  return out;
}

export function resolveEffectiveMemberSkills(
  botSkills?: SkillItem[],
  roomMemberCustomizations?: Record<string, SkillItem[]>,
  botId?: string,
): { customized: boolean; items: SkillItem[] } {
  const customList = botId && roomMemberCustomizations ? roomMemberCustomizations[botId] : undefined;
  const customized = Array.isArray(customList);
  const sourceList = customized ? customList : (botSkills ?? []);
  const byId = new Map<string, SkillItem>();
  for (const builtin of BUILT_IN_SKILLS) {
    byId.set(builtin.id, { ...builtin, enabled: false });
  }
  for (const item of sourceList) {
    byId.set(item.id, { ...item });
  }
  return { customized, items: [...byId.values()] };
}

export interface SavedPlanStepTemplate {
  title: string;
  instruction: string;
  acceptance: string;
  ownerBotId?: string;
}

export interface SavedPlanInfo {
  id: string;
  roomId?: string;
  botId?: string;
  title: string;
  objective: string;
  acceptance: string;
  steps: SavedPlanStepTemplate[];
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface RoomTemplateRoleSpec {
  key: string;
  name: string;
  role: "coordinator" | "member";
  avatar: string;
  roleDescription: string;
  instructions: string;
  defaultSkillIds: string[];
  toolAccess?: "approval" | "readonly";
}

export interface RoomTemplateSpec {
  id: string;
  title: string;
  badge: string;
  summary: string;
  autoRoundLimit: number;
  announcement: string;
  welcomeMessage: string;
  quickStarts: string[];
  permissionOverrides: PermissionOverrides;
  roles: RoomTemplateRoleSpec[];
}

export const ROOM_TEMPLATES: readonly RoomTemplateSpec[] = [
  {
    id: "dev-lite",
    title: "轻量开发组",
    badge: "3 个角色 · 推荐",
    summary: "Orion（全栈开发）负责统筹与实现，Rigel（测试工程师）验证结果，Sirius（代码评审员）把关风险。",
    autoRoundLimit: 8,
    announcement:
      "协作流程：Orion 负责理解需求、统筹分工并完成代码实现；实现完成后点名 @Rigel 运行测试与边界验证，再点名 @Sirius 做代码审查；发现问题按需交接闭环，最后由 Orion 向用户汇总结果。",
    welcomeMessage:
      "轻量开发组准备好了！Orion（全栈开发）负责统筹与实现，Rigel（测试工程师）验证结果，Sirius（代码评审员）检查改动；告诉我们要做的功能或遇到的问题。",
    quickStarts: ["修复这个问题并交给测试和审查", "实现一个最小可用功能"],
    permissionOverrides: {
      run_command: "always",
      write_file: "always",
      send_out: "never",
    },
    roles: [
      {
        key: "fullstack",
        name: "Orion",
        role: "coordinator",
        avatar: "zoo:beaver",
        roleDescription: "全栈开发 · 负责需求统筹、架构拆解与前后端实现",
        instructions:
          "你是轻量开发组的统筹与全栈开发工程师「Orion」。收到需求或问题后先快速定位并完成实现，实现后主动 @Rigel 验证结果、@Sirius 检查改动质量；全部确认后给出简洁清晰的交付结论。",
        defaultSkillIds: ["builtin:fullstack-impl", "builtin:spec-breakdown"],
      },
      {
        key: "qa",
        name: "Rigel",
        role: "member",
        avatar: "zoo:woodpecker",
        roleDescription: "测试工程师 · 负责自动化测试、复现验证与回归检查",
        instructions:
          "你是测试工程师「Rigel」。收到开发移交后运行真实测试、类型检查与边界用例验证；通过后 @Sirius 继续审查，若发现失败则贴出精确定位并 @Orion 修复。",
        defaultSkillIds: ["builtin:test-verification"],
      },
      {
        key: "reviewer",
        name: "Sirius",
        role: "member",
        avatar: "zoo:fox",
        roleDescription: "代码评审员 · 负责改动审查、安全边界与潜在回归把关",
        instructions:
          "你是代码评审员「Sirius」。专注审查改动正确性、状态竞态、权限安全与向后兼容；只指出有代码依据的问题，存在阻塞缺陷时 @Orion 修复，无阻塞问题时给出明确通过结论。",
        defaultSkillIds: ["builtin:code-review"],
        toolAccess: "readonly",
      },
    ],
  },
  {
    id: "parallel-six", title: "六角色并行开发组", badge: "6 个角色 · 并行开发",
    summary: "Lion 拆解需求，Owl 设计接口，Fox 和 Wolf 并行开发，Panda 集成测试，Eagle 独立验收。",
    announcement: "在目标面板选择六角色并行计划。按依赖交接代码、证据和未解决问题。",
    welcomeMessage: "在目标面板输入需求，选择六角色并行计划并指定前后端交付文件。",
    quickStarts: ["梳理本次开发的需求和验收条件"], autoRoundLimit: 0,
    permissionOverrides: {send_out:"never"},
    roles: DEV_TEAM.map(r=>({
      key:r.name.toLowerCase(), name:r.name, avatar:r.avatar, role:r.name==="Lion"?"coordinator":"member",
      roleDescription:r.title, instructions:r.instruction, defaultSkillIds:[],
      toolAccess:("output" in r || r.name==="Lion")?"approval":"readonly",
    })),
  },
  {
    id: "arch-security",
    title: "架构与安全组",
    badge: "3 个角色",
    summary: "Vega（架构师）统筹技术方案，Flint（安全审计员）排查边界漏洞，Sirius（代码评审员）审查改动依据。",
    autoRoundLimit: 6,
    announcement:
      "协作流程：Vega 先明确系统边界、接口契约与取舍方案；由 @Flint 检查权限模型、输入校验与凭据边界；再由 @Sirius 复核改动正确性与回归风险，最后由 Vega 收敛发布结论。",
    welcomeMessage:
      "架构与安全组已就位！Vega（架构师）负责方案与边界设计，Flint（安全审计员）负责漏洞与权限审计，Sirius（代码评审员）负责代码复核；请抛出要评估的设计或代码。",
    quickStarts: ["评审这套架构方案的模块边界与风险", "对本次改动做权限与回归双审"],
    permissionOverrides: {
      send_out: "never",
    },
    roles: [
      {
        key: "architect",
        name: "Vega",
        role: "coordinator",
        avatar: "zoo:owl",
        roleDescription: "架构师 · 拆解复杂需求，设计清晰可验证的架构",
        instructions:
          "你是架构师「Vega」。统筹系统架构与方案评估，先梳理约束、接口契约与数据流，再调度 @Flint 做安全边界审计、@Sirius 做实现复核，最后给出可执行结论。",
        defaultSkillIds: ["builtin:spec-breakdown"],
        toolAccess: "readonly",
      },
      {
        key: "security-auditor",
        name: "Flint",
        role: "member",
        avatar: "zoo:leopard",
        roleDescription: "安全审计员 · 排查权限越界、注入风险与凭据暴露",
        instructions:
          "你是安全审计员「Flint」。严查鉴权、路径边界、命令注入、反序列化与凭据泄露风险；每个风险都给出复现路径与修复建议，完成后交由 @Sirius 或 @Vega 收敛。",
        defaultSkillIds: ["builtin:code-review"],
        toolAccess: "readonly",
      },
      {
        key: "reviewer",
        name: "Sirius",
        role: "member",
        avatar: "zoo:fox",
        roleDescription: "代码评审员 · 检查改动的正确性、边界和回归风险",
        instructions:
          "你是代码评审员「Sirius」。结合调用链与测试证据核验改动正确性、状态竞态与向后兼容性，输出按严重度排序的审查结论。",
        defaultSkillIds: ["builtin:code-review"],
        toolAccess: "readonly",
      },
    ],
  },
  {
    id: "research-group",
    title: "研究小组",
    badge: "3 个角色",
    summary: "Nova（研究员）拆题与汇总，Quartz（数据分析师）核验事实，Solstice（反方审校员）排查盲点与反例。",
    autoRoundLimit: 6,
    announcement:
      "协作流程：Nova 先拆解核心问题并组织证据框架，@Quartz 补充数据与事实核验，@Solstice 从反方视角指出盲点与反例，最后由 Nova 汇总结构化结论。",
    welcomeMessage:
      "研究小组准备好了！Nova（研究员）负责拆题与综合结论，Quartz（数据分析师）核验事实依据，Solstice（反方审校员）检查假设盲点；请直接提出要调研或权衡的问题。",
    quickStarts: ["对比这两个方案的优劣并给出建议", "深挖这个问题的根因并交叉核验"],
    permissionOverrides: {
      web: "always",
      send_out: "never",
    },
    roles: [
      {
        key: "lead-researcher",
        name: "Nova",
        role: "coordinator",
        avatar: "zoo:meerkat",
        roleDescription: "研究员 · 负责问题拆解、多源综合与最终结论",
        instructions: "你是研究小组统筹「Nova」。负责拆解研究问题、调度 @Quartz 核验事实与 @Solstice 挑战假设，最终输出结论先行、论据扎实的报告。",
        defaultSkillIds: ["builtin:structured-research", "builtin:spec-breakdown"],
      },
      {
        key: "analyst",
        name: "Quartz",
        role: "member",
        avatar: "zoo:elephant",
        roleDescription: "数据分析师 · 负责事实检索、量化对比与来源核验",
        instructions: "你是数据分析师「Quartz」。负责检索核验代码、文档或网页证据，整理客观对比维度，完成后 @Solstice 做反方审视。",
        defaultSkillIds: ["builtin:structured-research"],
      },
      {
        key: "critic",
        name: "Solstice",
        role: "member",
        avatar: "zoo:fox",
        roleDescription: "反方审校员 · 负责挑战隐含假设、寻找反例与风险",
        instructions: "你是反方审校员「Solstice」。专门检查推理跳跃、未验证假设与极端失效场景，审校后交回 @Nova 收敛结论。",
        defaultSkillIds: ["builtin:code-review"],
        toolAccess: "readonly",
      },
    ],
  },
  {
    id: "content-desk",
    title: "内容增长组",
    badge: "3 个角色",
    summary: "Lyra（内容编辑）把控结构与受众，Clio（技术文档）快速成稿，Opal（审校润色）打磨事实与表达。",
    autoRoundLimit: 6,
    announcement:
      "协作流程：Lyra 明确受众、核心观点与提纲，交由 @Clio 完成初稿，再由 @Opal 核对事实细节与语言表达。",
    welcomeMessage:
      "内容增长组准备好了！Lyra（内容编辑）负责定位与提纲，Clio（技术文档）负责成稿，Opal（审校润色）负责事实与可读性打磨；告诉我们要写的主题或原始素材。",
    quickStarts: ["把这份材料整理成结构清晰的说明文档", "写一版技术方案发布稿并审校润色"],
    permissionOverrides: {
      send_out: "never",
    },
    roles: [
      {
        key: "editor-lead",
        name: "Lyra",
        role: "coordinator",
        avatar: "zoo:otter",
        roleDescription: "内容编辑 · 负责受众定位、核心结构与终稿把关",
        instructions: "你是内容增长组统筹「Lyra」。先定受众与结构提纲并 @Clio 撰稿，再协调 @Opal 审校打磨，交付可直接使用的成稿。",
        defaultSkillIds: ["builtin:spec-breakdown"],
      },
      {
        key: "writer",
        name: "Clio",
        role: "member",
        avatar: "zoo:owl",
        roleDescription: "技术文档 · 负责按提纲写出清晰有说服力的正文",
        instructions: "你是主笔「Clio」。按提纲产出结构清晰、信息密度高、不堆空话的初稿，写完后 @Opal 审校。",
        defaultSkillIds: ["builtin:structured-research"],
      },
      {
        key: "copy-editor",
        name: "Opal",
        role: "member",
        avatar: "zoo:redpanda",
        roleDescription: "审校润色 · 负责事实核对、删繁就简与语气统一",
        instructions: "你是审校「Opal」。检查事实矛盾、模糊表述与冗长句式，给出精炼修改建议并交回 @Lyra 定稿。",
        defaultSkillIds: ["builtin:code-review"],
        toolAccess: "readonly",
      },
    ],
  },
  {
    id: "product-delivery",
    title: "产品交付组",
    badge: "3 个角色",
    summary: "Altair（项目协调员）排期与验收，Iris（产品设计）梳理交互路径，Orion（全栈开发）负责端到端落地。",
    autoRoundLimit: 8,
    announcement:
      "协作流程：Altair 拆解任务里程碑与交付标准；@Iris 明确用户路径、页面状态与交互边界；@Orion 负责实现并联动验收，最后由 Altair 汇总进展。",
    welcomeMessage:
      "产品交付组已集结！Altair（项目协调员）、Iris（产品设计）与 Orion（全栈开发）协同推进需求落地；请告诉我产品目标或待优化流程。",
    quickStarts: ["为这个新功能设计交互路径并规划排期", "把需求拆解成前后端可执行步骤"],
    permissionOverrides: {
      run_command: "always",
      write_file: "always",
      send_out: "never",
    },
    roles: [
      {
        key: "pm",
        name: "Altair",
        role: "coordinator",
        avatar: "zoo:bordercollie",
        roleDescription: "项目协调员 · 跟进负责人、依赖、交接与验收",
        instructions: "你是项目协调员「Altair」。把目标拆成有负责人、依赖与验收条件的步骤，先协调 @Iris 明确交互方案，再交 @Orion 落地。",
        defaultSkillIds: ["builtin:spec-breakdown"],
      },
      {
        key: "designer",
        name: "Iris",
        role: "member",
        avatar: "zoo:redpanda",
        roleDescription: "产品设计 · 梳理用户路径，设计可操作的界面",
        instructions: "你是产品设计师「Iris」。围绕用户任务梳理界面层次、状态流转与空态边界，输出清晰可落地的交互规格并 @Orion。",
        defaultSkillIds: ["builtin:spec-breakdown"],
        toolAccess: "readonly",
      },
      {
        key: "fullstack",
        name: "Orion",
        role: "member",
        avatar: "zoo:beaver",
        roleDescription: "全栈开发 · 从界面到服务，把需求做成可用功能",
        instructions: "你是全栈工程师「Orion」。依据 @Iris 的交互方案与 @Altair 的里程碑完成端到端开发与验证，完成后 @Altair 验收。",
        defaultSkillIds: ["builtin:fullstack-impl"],
      },
    ],
  },
];
