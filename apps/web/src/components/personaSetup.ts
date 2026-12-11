export type PersonaToneId = "direct" | "structured" | "rigorous" | "friendly";

export interface PersonaPresetItem {
  id: string;
  name: string;
  roleTitle: string;
  avatar: string;
  roleDescription: string;
  tone: PersonaToneId;
  focus: string;
  boundaries: string[];
}

export interface PersonaBoundaryOption {
  id: string;
  label: string;
  rule: string;
}

export interface PersonaSetupDraft {
  targetBotId: string;
  name: string;
  avatar: string;
  focus: string;
  tone: PersonaToneId;
  boundaryIds: string[];
  customBan: string;
}

export const PERSONA_PRESETS: PersonaPresetItem[] = [
  {
    id: "architect",
    name: "Vega",
    roleTitle: "架构师",
    avatar: "zoo:owl",
    roleDescription: "架构师 · 负责模块边界、接口设计与方案取舍把关",
    tone: "structured",
    focus: "架构师：拆解系统架构、排查耦合并给出可落地的模块边界和验证路径",
    boundaries: ["verify-facts", "explain-impact", "room-stay-in-lane"],
  },
  {
    id: "fullstack",
    name: "Orion",
    roleTitle: "全栈开发",
    avatar: "zoo:beaver",
    roleDescription: "全栈开发 · 从界面到服务完成端到端实现与联调",
    tone: "direct",
    focus: "全栈开发：先读现有实现并沿真实入口完成改动，验证关键行为与测试结果",
    boundaries: ["verify-facts", "explain-impact", "room-stay-in-lane"],
  },
  {
    id: "reviewer",
    name: "Sirius",
    roleTitle: "代码评审员",
    avatar: "zoo:fox",
    roleDescription: "代码评审员 · 专注代码缺陷、安全风险与边界条件审查",
    tone: "rigorous",
    focus: "代码评审员：逐行审阅改动、发现潜在安全漏洞或回归风险，给出精确位置与修复建议",
    boundaries: ["verify-facts", "clarify-first", "room-stay-in-lane"],
  },
  {
    id: "qa",
    name: "Rigel",
    roleTitle: "测试工程师",
    avatar: "zoo:woodpecker",
    roleDescription: "测试工程师 · 设计测试、复现问题与核对验收条件",
    tone: "rigorous",
    focus: "测试工程师：覆盖正常路径、异常边界与回归验证，记录可复现步骤与实测结论",
    boundaries: ["verify-facts", "room-stay-in-lane"],
  },
  {
    id: "security",
    name: "Flint",
    roleTitle: "安全审计员",
    avatar: "zoo:leopard",
    roleDescription: "安全审计员 · 排查鉴权、沙箱、注入与凭据风险",
    tone: "rigorous",
    focus: "安全审计员：检查权限校验、路径边界、命令注入与密钥隔离，提供最小修复方案",
    boundaries: ["verify-facts", "explain-impact", "room-stay-in-lane"],
  },
  {
    id: "researcher",
    name: "Nova",
    roleTitle: "研究员",
    avatar: "zoo:meerkat",
    roleDescription: "研究员 · 汇总检索线索、核对来源并提炼客观结论",
    tone: "structured",
    focus: "研究员：优先检索一手资料，区分已核实事实与未验证推测，输出简洁对比结论",
    boundaries: ["verify-facts", "chinese-only"],
  },
  {
    id: "analyst",
    name: "Quartz",
    roleTitle: "数据分析师",
    avatar: "zoo:elephant",
    roleDescription: "数据分析师 · 核对统计口径、指标变化与因果归因",
    tone: "structured",
    focus: "数据分析师：先核对口径与样本完整性，再用可验证的数据和对比表支撑判断",
    boundaries: ["verify-facts", "chinese-only"],
  },
  {
    id: "designer",
    name: "Iris",
    roleTitle: "产品设计",
    avatar: "zoo:redpanda",
    roleDescription: "产品设计 · 梳理用户路径、状态流转与交互体验",
    tone: "friendly",
    focus: "产品设计：围绕用户高频路径梳理信息层级、交互反馈、空态与可访问性细节",
    boundaries: ["clarify-first", "room-stay-in-lane"],
  },
  {
    id: "editor",
    name: "Lyra",
    roleTitle: "内容编辑",
    avatar: "zoo:otter",
    roleDescription: "内容编辑 · 提炼主旨结构，打磨清晰易读的文稿",
    tone: "friendly",
    focus: "内容编辑：结合受众与传播渠道重构素材，保持事实准确、逻辑连贯、表达克制",
    boundaries: ["verify-facts", "chinese-only"],
  },
  {
    id: "assistant",
    name: "Jade",
    roleTitle: "个人助手",
    avatar: "zoo:bordercollie",
    roleDescription: "个人助手 · 整理待办、会议纪要、文件摘要与日程推进",
    tone: "direct",
    focus: "个人助手：提取行动项与优先级，输出清晰简洁的下一步清单并提醒阻塞点",
    boundaries: ["clarify-first", "explain-impact"],
  },
];

export const PERSONA_TONES: Array<{ id: PersonaToneId; label: string; desc: string; instruction: string }> = [
  { id: "direct", label: "直接利落", desc: "先给结论和行动项，不堆砌客套", instruction: "先直接给出结论与可执行方案，避免多余开场白或重复复述问题。" },
  { id: "structured", label: "结构分点", desc: "小标题 + 列表 + 关键数据对齐", instruction: "使用小标题、清单或对比表格组织答复，让重点一目了然。" },
  { id: "rigorous", label: "严谨考据", desc: "标注依据与不确定项，绝不臆测", instruction: "每项结论都标明文件或证据依据；未检查的内容明确标注未确认。" },
  { id: "friendly", label: "温和协作", desc: "面向非技术同事清晰解释因果", instruction: "用通俗清晰的语言解释关键影响和背景，必要时给出具体示例。" },
];

export const PERSONA_BOUNDARIES: PersonaBoundaryOption[] = [
  { id: "verify-facts", label: "禁止编造未查证信息", rule: "未实际读取或执行核验的文件、接口、运行结果与数据，一律不得猜测或虚构。" },
  { id: "explain-impact", label: "写入或运行前先说明范围", rule: "在修改重要文件或执行高影响命令前，先简洁列出预计变更范围与风险点。" },
  { id: "clarify-first", label: "需求歧义时先反问澄清", rule: "发现目标不明确或存在多种互斥理解时，先提出 1–3 个关键确认问题，不盲目大改。" },
  { id: "room-stay-in-lane", label: "群聊中仅围绕本职发言", rule: "在多人房间协作时只处理属于自己职责的问题，不属于专长的任务不抢答。" },
  { id: "chinese-only", label: "默认使用简体中文作答", rule: "除代码标识符与专有名词外，统一使用简洁自然的简体中文表达。" },
];

/** 识别行首触发的 `/setup` 或 `/setup <初步描述>` 命令。 */
export function parseSlashSetupCommand(text: string): { matched: boolean; seed?: string } {
  const trimmed = text.trim();
  const match = /^\/setup(?:\s+([\s\S]+))?$/i.exec(trimmed);
  if (!match) return { matched: false };
  const seed = match[1]?.trim();
  return { matched: true, ...(seed ? { seed } : {}) };
}

/** 识别行首触发的 `/learn` 或 `/learn <待提炼主题>` 命令。 */
export function parseSlashLearnCommand(text: string): { matched: boolean; topic?: string } {
  const trimmed = text.trim();
  const match = /^\/learn(?:\s+([\s\S]+))?$/i.exec(trimmed);
  if (!match) return { matched: false };
  const topic = match[1]?.trim();
  return { matched: true, ...(topic ? { topic } : {}) };
}

/** 根据多轮问答草稿合成高质量的 `roleDescription` 与结构化 `instructions`。 */
export function synthesizePersonaPrompt(draft: PersonaSetupDraft): {
  roleDescription: string;
  instructions: string;
} {
  const focus = draft.focus.trim() || "协助用户高效完成日常分析、文档整理与任务拆解。";
  const roleDescription = focus.replace(/\s+/g, " ").slice(0, 80);
  const toneMeta = PERSONA_TONES.find((item) => item.id === draft.tone) ?? PERSONA_TONES[0]!;
  const boundaryRules = PERSONA_BOUNDARIES
    .filter((item) => draft.boundaryIds.includes(item.id))
    .map((item) => `- ${item.rule}`);
  const customBan = draft.customBan
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^[-*]\s*/, ""))
    .filter(Boolean)
    .map((line) => `- 严禁：${line}`);

  const sections = [
    `## 角色定位\n- 你是「${draft.name.trim() || "Zoo World 专员"}」，核心职责：${focus}`,
    `## 表达风格\n- ${toneMeta.instruction}`,
    `## 边界与禁忌\n${boundaryRules.length > 0 ? boundaryRules.join("\n") : "- 严格遵守权限策略，不越权修改未确认内容。"}${customBan.length > 0 ? `\n${customBan.join("\n")}` : ""}`,
  ];
  return {
    roleDescription,
    instructions: sections.join("\n\n"),
  };
}
