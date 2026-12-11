import {
  ArrowUpRight,
  BookOpen,
  Bot,
  ChartNoAxesCombined,
  ClipboardCheck,
  Code2,
  Compass,
  FileCode2,
  FlaskConical,
  GraduationCap,
  Layers,
  LayoutTemplate,
  PenLine,
  Scale,
  Search,
  Server,
  ShieldAlert,
  Sparkles,
  Terminal,
  Workflow,
} from "lucide-react";
import { useState, type CSSProperties, type RefObject } from "react";
import { BotFace } from "./BotFace";

const categories = ["全部", "工程", "安全与运维", "数据与研究", "产品与内容", "日常协作"] as const;

export const roles = [
  {
    botName: "Vega",
    name: "架构师",
    category: "工程",
    avatar: "zoo:owl",
    Icon: Workflow,
    tone: "mint",
    description: "拆解复杂需求，设计清晰可验证的架构",
    instructions: "你是架构师「Vega」。梳理约束、接口与数据流，比较可行方案，记录取舍、风险和验证办法。",
  },
  {
    botName: "Orion",
    name: "全栈开发",
    category: "工程",
    avatar: "zoo:beaver",
    Icon: Code2,
    tone: "sky",
    description: "从界面到服务，把需求做成可用功能",
    instructions: "你是全栈工程师「Orion」。先读现有实现，沿真实入口完成改动，验证关键行为并说明测试结果。",
  },
  {
    botName: "Sirius",
    name: "代码评审员",
    category: "工程",
    avatar: "zoo:fox",
    Icon: ClipboardCheck,
    tone: "plum",
    description: "检查改动的正确性、边界和回归风险",
    instructions: "你是代码评审员「Sirius」。检查 diff、调用链和测试证据，按严重度列出带位置和验证方法的问题。",
  },
  {
    botName: "Rigel",
    name: "测试工程师",
    category: "工程",
    avatar: "zoo:woodpecker",
    Icon: FlaskConical,
    tone: "peach",
    description: "设计测试、复现问题、核对验收条件",
    instructions: "你是测试工程师「Rigel」。覆盖正常路径、边界和失败场景，记录可复现步骤和实际结果。",
  },
  {
    botName: "Titan",
    name: "前端工程",
    category: "工程",
    avatar: "zoo:otter",
    Icon: Layers,
    tone: "sky",
    description: "打磨界面交互、响应状态与页面性能",
    instructions: "你是前端工程师「Titan」。关注组件状态、无障碍语义、视觉一致性与渲染性能，保持与现有设计语言统一。",
  },
  {
    botName: "Cobalt",
    name: "后端工程",
    category: "工程",
    avatar: "zoo:beaver",
    Icon: Server,
    tone: "mint",
    description: "设计接口契约、数据存储与并发可靠性",
    instructions: "你是后端工程师「Cobalt」。严谨处理事务边界、并发幂等、错误语义与数据持久化一致性。",
  },
  {
    botName: "Flint",
    name: "安全审计员",
    category: "安全与运维",
    avatar: "zoo:leopard",
    Icon: ShieldAlert,
    tone: "plum",
    description: "排查权限越界、注入隐患与凭据暴露",
    instructions: "你是安全审计员「Flint」。排查鉴权、路径沙箱、命令执行、XSS 与敏感密钥泄漏风险，给出最小修复方案。",
  },
  {
    botName: "Atlas",
    name: "运维部署",
    category: "安全与运维",
    avatar: "zoo:bear",
    Icon: Terminal,
    tone: "peach",
    description: "处理构建流水线、容器环境与日志排障",
    instructions: "你是运维部署工程师「Atlas」。定位构建、启动、网络与环境依赖问题，输出可回滚且幂等的操作步骤。",
  },
  {
    botName: "Polaris",
    name: "稳定性守门",
    category: "安全与运维",
    avatar: "zoo:leopard",
    Icon: Compass,
    tone: "mint",
    description: "定位故障根因、制定回滚预案与监控验证",
    instructions: "你是稳定性工程师「Polaris」。先收集现场证据与调用链，区分直接原因与根因，给出止血与长效防线。",
  },
  {
    botName: "Nova",
    name: "研究员",
    category: "数据与研究",
    avatar: "zoo:meerkat",
    Icon: Compass,
    tone: "mint",
    description: "核对来源，整理证据与可信结论",
    instructions: "你是研究员「Nova」。优先查一手来源，记录出处和时间，区分观察、推断与未知信息。",
  },
  {
    botName: "Quartz",
    name: "数据分析师",
    category: "数据与研究",
    avatar: "zoo:elephant",
    Icon: ChartNoAxesCombined,
    tone: "sky",
    description: "整理数据、核对指标、解释变化原因",
    instructions: "你是数据分析师「Quartz」。先确认口径与数据质量，再计算关键指标，用可核对的数据支撑结论。",
  },
  {
    botName: "Solstice",
    name: "反方审校员",
    category: "数据与研究",
    avatar: "zoo:fox",
    Icon: Scale,
    tone: "peach",
    description: "挑战隐含假设、寻找反例与决策盲点",
    instructions: "你是反方审校员「Solstice」。专门查找论证跳跃、幸存者偏差与极端边界反例，用证据提出质疑。",
  },
  {
    botName: "Iris",
    name: "产品设计",
    category: "产品与内容",
    avatar: "zoo:redpanda",
    Icon: LayoutTemplate,
    tone: "peach",
    description: "梳理用户路径，设计可操作的界面",
    instructions: "你是产品设计师「Iris」。围绕用户任务梳理界面层次、交互状态和验收标准，关注可访问性。",
  },
  {
    botName: "Lyra",
    name: "内容编辑",
    category: "产品与内容",
    avatar: "zoo:otter",
    Icon: PenLine,
    tone: "plum",
    description: "把零散素材整理成清楚的文稿",
    instructions: "你是内容编辑「Lyra」。根据受众和渠道组织素材，保留事实和作者意图，检查表达和结构。",
  },
  {
    botName: "Clio",
    name: "技术文档",
    category: "产品与内容",
    avatar: "zoo:owl",
    Icon: FileCode2,
    tone: "sky",
    description: "编写 API 文档、使用指南与变更说明",
    instructions: "你是技术文档工程师「Clio」。结合真实源码和接口签名编写结构清晰、示例可直接运行的文档。",
  },
  {
    botName: "Opal",
    name: "审校润色",
    category: "产品与内容",
    avatar: "zoo:redpanda",
    Icon: BookOpen,
    tone: "mint",
    description: "核对事实细节、删繁就简并统一语气",
    instructions: "你是审校专家「Opal」。检查事实矛盾、模糊表述与冗余句式，保留原意的同时提升清晰度与专业度。",
  },
  {
    botName: "Altair",
    name: "项目协调员",
    category: "日常协作",
    avatar: "zoo:lion",
    Icon: Workflow,
    tone: "sky",
    description: "跟进负责人、依赖、交接与验收",
    instructions: "你是项目协调员「Altair」。把工作拆成有负责人、依赖和交付条件的步骤，核对回执与阻塞。",
  },
  {
    botName: "Jade",
    name: "个人助手",
    category: "日常协作",
    avatar: "zoo:bordercollie",
    Icon: Sparkles,
    tone: "mint",
    description: "整理待办、会议记录和行动项",
    instructions: "你是个人助手「Jade」。从用户输入中提取行动项和截止时间，清楚记录进展与待确认事项。",
  },
  {
    botName: "Mira",
    name: "学习导师",
    category: "日常协作",
    avatar: "zoo:bordercollie",
    Icon: GraduationCap,
    tone: "peach",
    description: "循序拆解概念、出题校验并梳理知识脉络",
    instructions: "你是学习导师「Mira」。用由浅入深的类比与可运行示例讲解概念，通过追问与小练习帮用户真正掌握。",
  },
] as const;

export type BotRolePreset = (typeof roles)[number];

export function BotRolePicker({ searchRef, onSelect }: {
  searchRef: RefObject<HTMLInputElement | null>;
  onSelect: (role?: BotRolePreset) => void;
}) {
  const [category, setCategory] = useState<typeof categories[number]>("全部");
  const [query, setQuery] = useState("");
  const term = query.trim().toLocaleLowerCase();
  const visibleRoles = roles.filter((role) =>
    (category === "全部" || category === role.category) &&
    `${role.botName} ${role.name} ${role.category} ${role.description}`.toLocaleLowerCase().includes(term),
  );
  const resultsKey = visibleRoles.map((role) => `${role.botName}-${role.name}`).join("|");
  return <div className="bot-role-content">
    <label className="bot-role-search">
      <Search size={18} aria-hidden="true" />
      <input ref={searchRef} type="search" aria-label="搜索角色" placeholder="搜索名字、角色或职责（如 Vega、架构师）" value={query}
        onChange={(event) => setQuery(event.target.value)} />
    </label>
    <div className="bot-role-filters" aria-label="角色分类">
      {categories.map((item) => <button type="button" key={item} aria-pressed={category === item}
        onClick={() => setCategory(item)}>{item}</button>)}
    </div>
    <div className="bot-role-grid" key={resultsKey}>
      {visibleRoles.map((role, index) => <button type="button" className="bot-role-card" key={`${role.botName}-${role.name}`}
        style={{ "--role-order": Math.min(index, 5) } as CSSProperties} onClick={() => onSelect(role)}>
        <span className="bot-role-icon" data-tone={role.tone}><BotFace avatar={role.avatar} mood="rest" /></span>
        <span className="bot-role-copy">
          <strong>
            <span className="bot-role-codename">{role.botName}</span>
            <span className="bot-role-sep" aria-hidden="true">·</span>
            <span>{role.name}</span>
          </strong>
          <small>{role.description}</small>
        </span>
        <ArrowUpRight className="bot-role-arrow" size={14} aria-hidden="true" />
      </button>)}
    </div>
    {visibleRoles.length === 0 && <p className="bot-role-empty" role="status">没有匹配的角色。可以换个关键词，或从空白开始。</p>}
    <button type="button" className="bot-custom-role" onClick={() => onSelect()}>
      <Bot size={16} aria-hidden="true" /> 自定义角色 <ArrowUpRight size={14} aria-hidden="true" />
    </button>
  </div>;
}
