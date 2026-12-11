import type { ApiProfileModelSpec, EngineInfo, ModelOption } from "../shared/types";
import { normalizeLegacyModelId } from "../../../../packages/protocol/src/index.ts";
import { catalogModelFor, isDirectModelId, isPiModelId } from "../shared/storeHelpers.ts";

export { catalogModelFor, isDirectModelId, isPiModelId };

export interface ProviderGroup {
  /** 真实 provider id；未知或空值不伪造，空值显示为「未标注」。 */
  id: string;
  models: ModelOption[];
}

/** 按来源分组：优先用目录给出的 groupLabel（API Profile 或 ACP provider），保留后端顺序。 */
export function groupModelsByProvider(models: ModelOption[]): ProviderGroup[] {
  const groups = new Map<string, ModelOption[]>();
  for (const model of models) {
    const id = model.groupLabel?.trim() || model.provider?.trim() || "未标注";
    const current = groups.get(id);
    if (current) current.push(model);
    else groups.set(id, [model]);
  }
  return [...groups.entries()]
    .map(([id, list]) => ({ id, models: list }))
    .sort((a, b) => {
      const aApi = a.models.some((model) => model.sourceKind === "api_key");
      const bApi = b.models.some((model) => model.sourceKind === "api_key");
      if (aApi !== bApi) return aApi ? -1 : 1;
      return a.id.localeCompare(b.id);
    });
}

/**
 * 模型搜索：按模型名、完整 id 或 provider 过滤；空搜索保留原分组顺序。
 * 过滤后为空的分组会被移除，避免页面上留下只有标题的空卡片。
 */
export function filterModelGroups(groups: ProviderGroup[], query: string): ProviderGroup[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return groups;
  return groups
    .map((group) => ({
      ...group,
      models: group.models.filter((model) =>
        `${model.label} ${model.id} ${group.id}`.toLowerCase().includes(normalized),
      ),
    }))
    .filter((group) => group.models.length > 0);
}

/** 默认模型选择器应展示的值：偏好可用时用偏好，否则用当前生效的回退值。 */
export function preferredModelValue(engine: EngineInfo): string {
  const preferred = engine.preferredDefaultModel;
  if (preferred && engine.models.some((model) => model.id === preferred)) return preferred;
  return engine.defaultModel;
}

/**
 * 是否有待保存的默认模型选择。
 * 以已保存偏好为基准，而不是当前生效值：首次没有偏好时，即使选中的就是执行端默认，
 * 也应允许保存为个人偏好；偏好失效时，也允许用当前回退值替换旧偏好。
 */
export function hasPendingModelChoice(storedPreferred: string | undefined, draft: string): boolean {
  return Boolean(draft) && draft !== storedPreferred;
}

/** 「恢复执行端默认」只取决于是否已有个人偏好，与当前模型目录是否为空无关。 */
export function canRestoreDaemonDefault(storedPreferred: string | undefined): boolean {
  return Boolean(storedPreferred);
}

export type AccessOriginKind = "loopback" | "lan" | "public-https" | "public-http" | "invalid";

export interface AccessOriginInfo {
  kind: AccessOriginKind;
  /** 纯 origin；不含 path/query/hash/凭据。无法解析时为空字符串。 */
  origin: string;
  host: string;
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

function isPrivateAddress(hostname: string): boolean {
  if (hostname === "0.0.0.0") return true;
  if (/\.local$/i.test(hostname)) return true;
  const parts = hostname.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  if (parts[0] === 10) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  return false;
}

/**
 * 只根据当前页面来源判断候选访问范围，不代表 DNS、部署或手机网络已经可用。
 * 返回纯 origin，避免把 query、hash 或 URL 中的凭据当成可分享地址。
 */
export function classifyAccessOrigin(raw: string): AccessOriginInfo {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { kind: "invalid", origin: "", host: "" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { kind: "invalid", origin: "", host: "" };
  }
  const hostname = url.hostname.toLowerCase();
  const kind: AccessOriginKind = isLoopback(hostname)
    ? "loopback"
    : isPrivateAddress(hostname)
      ? "lan"
      : url.protocol === "https:"
        ? "public-https"
        : "public-http";
  return { kind, origin: url.origin, host: url.host };
}

/** 设置侧栏搜索：匹配分组名与关键词，忽略大小写与首尾空白。 */
export function matchesSettingQuery(query: string, label: string, keywords: string[]): boolean {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return true;
  return [label, ...keywords].some((text) => text.toLowerCase().includes(normalized));
}

/** 仅桌面本地模式且桥接暴露 apiKeys 时允许页面录入 OS 保险箱密钥。 */
export function canUseDesktopKeychain(
  desktop?: { mode?: string } | null,
  bridge?: { apiKeys?: unknown } | null,
): boolean {
  return desktop?.mode === "local" && Boolean(bridge?.apiKeys);
}

/** 直连与模型 id 判定助手统一维护在 shared/storeHelpers.ts，此处保留重导出以兼容既有引用。 */

/** 解析设置表单中按行填写的模型列表（支持 `modelId` 或 `modelId | 显示名称`）。 */
export function parseApiModelsText(raw: string): ApiProfileModelSpec[] {
  const seen = new Set<string>();
  const models: ApiProfileModelSpec[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const pipe = trimmed.indexOf("|");
    const id = (pipe >= 0 ? trimmed.slice(0, pipe) : trimmed).trim();
    const label = pipe >= 0 ? trimmed.slice(pipe + 1).trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      ...(label ? { label } : {}),
    });
  }
  return models;
}

export function formatApiModelsText(models: ApiProfileModelSpec[]): string {
  return models
    .map((model) => (model.label && model.label !== model.id ? `${model.id} | ${model.label}` : model.id))
    .join("\n");
}

function shellQuoteArg(value: string): string {
  return `'${String(value ?? "").replace(/'/g, "'\\''")}'`;
}

/** 生成不含任何密钥明文的 CLI 本机环境变量授权命令预览。 */
export function buildAuthEnvGrantCommand(input: {
  profileId: string;
  origin: string;
  workerInstanceId?: string;
  baseUrl: string;
  envVarName: string;
}): string {
  const workerId = input.workerInstanceId?.trim() || "<WORKER_INSTANCE_ID>";
  return [
    "node --experimental-strip-types apps/daemon/src/index.ts auth-env grant",
    `--profile ${shellQuoteArg(input.profileId)}`,
    `--origin ${shellQuoteArg(input.origin || "http://127.0.0.1:8787")}`,
    `--worker-id ${shellQuoteArg(workerId)}`,
    `--base-url ${shellQuoteArg(input.baseUrl)}`,
    `--env-var ${shellQuoteArg(input.envVarName)}`,
  ].join(" ");
}

/* ---------------------------------------------------------------------------
 * 设置导航模型：五页主入口 + 旧 SectionId 兼容 + 页内子页签 + 搜索定位。
 * 页面只负责展示，解析结果（page/tab/anchor）统一由设置弹层消费。
 * ------------------------------------------------------------------------- */

/** 旧深链使用的 17 个入口 id，保留调用兼容。 */
export type SectionId =
  | "computer"
  | "devices"
  | "ai"
  | "you"
  | "desktop"
  | "vault"
  | "spend"
  | "transfer"
  | "data"
  | "account"
  | "billing"
  | "app"
  | "general"
  | "mobile"
  | "models"
  | "providers"
  | "channels"
  | "runtime";

export type SettingsPageId = "device" | "ai" | "usage" | "transfer" | "appearance";

export type SettingsTabId =
  | "control"
  | "access"
  | "mobile"
  | "models"
  | "providers"
  | "vault"
  | "bots"
  | "channels"
  | "usage"
  | "data"
  | "transfer"
  | "appearance";

/** 设置目标：主页面 + 页内子视图，anchor 指向页内可滚动区块。 */
export interface SettingsLocation {
  page: SettingsPageId;
  tab: SettingsTabId;
  anchor?: string;
}

export interface SettingsTabMeta {
  id: SettingsTabId;
  label: string;
}

export interface SettingsPageMeta {
  id: SettingsPageId;
  label: string;
  group: string;
  tabs: SettingsTabMeta[];
}

/** 五页与各自子视图；页面顺序即导航顺序。 */
export const SETTINGS_PAGES: SettingsPageMeta[] = [
  {
    id: "device",
    label: "本机与设备",
    group: "本机",
    tabs: [
      { id: "control", label: "本机控制" },
      { id: "access", label: "访问与状态" },
      { id: "mobile", label: "移动访问" },
    ],
  },
  {
    id: "ai",
    label: "AI 与机器人",
    group: "AI",
    tabs: [
      { id: "models", label: "默认模型" },
      { id: "providers", label: "AI 提供方" },
      { id: "vault", label: "保险库" },
      { id: "bots", label: "机器人" },
      { id: "channels", label: "消息通道" },
    ],
  },
  {
    id: "usage",
    label: "用量与数据",
    group: "数据",
    tabs: [
      { id: "usage", label: "用量与账单" },
      { id: "data", label: "数据状态" },
    ],
  },
  {
    id: "transfer",
    label: "导入与导出",
    group: "数据",
    tabs: [{ id: "transfer", label: "导入与导出" }],
  },
  {
    id: "appearance",
    label: "外观",
    group: "应用",
    tabs: [{ id: "appearance", label: "外观" }],
  },
];

/** 普通设置入口（无深链）落在默认页。 */
export const DEFAULT_SETTINGS_LOCATION: SettingsLocation = { page: "appearance", tab: "appearance" };

export function settingsPageMeta(page: SettingsPageId): SettingsPageMeta {
  return SETTINGS_PAGES.find((entry) => entry.id === page) ?? SETTINGS_PAGES[0]!;
}

export function settingsTabLabel(page: SettingsPageId, tab: SettingsTabId): string {
  return settingsPageMeta(page).tabs.find((entry) => entry.id === tab)?.label ?? settingsPageMeta(page).tabs[0]!.label;
}

/** 旧入口（含默认值）→ 五页与页内目标。未知输入按默认入口处理。 */
export function normalizeSectionId(id: SectionId | undefined): SettingsLocation {
  switch (id) {
    case "computer":
    case "desktop":
      return { page: "device", tab: "control" };
    case "account":
      return { page: "device", tab: "access" };
    case "devices":
    case "mobile":
      return { page: "device", tab: "mobile" };
    case "ai":
    case "models":
      return { page: "ai", tab: "models" };
    case "providers":
      return { page: "ai", tab: "providers" };
    case "vault":
      return { page: "ai", tab: "vault" };
    case "you":
      return { page: "ai", tab: "bots" };
    case "channels":
      return { page: "ai", tab: "channels" };
    case "spend":
    case "billing":
      return { page: "usage", tab: "usage" };
    case "data":
    case "runtime":
      return { page: "usage", tab: "data" };
    case "transfer":
      return { page: "transfer", tab: "transfer" };
    case "app":
    case "general":
    default:
      return { ...DEFAULT_SETTINGS_LOCATION };
  }
}

export function sameSettingsLocation(left: SettingsLocation, right: SettingsLocation): boolean {
  return left.page === right.page && left.tab === right.tab && (left.anchor ?? "") === (right.anchor ?? "");
}

interface SettingsSearchEntry extends SettingsLocation {
  label: string;
  keywords: string[];
}

/**
 * 搜索索引：具体子视图排在页面级入口之前，保证「机器人」落在机器人生效模型而不是整页默认模型。
 * 未提供的套餐、续费等引导不建条目；「账单」只指向真实的本机用量。
 */
const SETTINGS_SEARCH_ENTRIES: SettingsSearchEntry[] = [
  { label: "这台电脑与更新", keywords: ["更新", "版本", "重启", "数据目录", "执行端"], page: "device", tab: "control", anchor: "device-update" },
  { label: "桌面和浏览器", keywords: ["桌面", "浏览器", "工作目录", "访问方式"], page: "device", tab: "control", anchor: "desktop-control" },
  { label: "访问与状态", keywords: ["账号", "登录", "身份", "访问", "诊断"], page: "device", tab: "access", anchor: "device-access" },
  { label: "手机与移动访问", keywords: ["手机", "移动访问", "二维码", "远端"], page: "device", tab: "mobile", anchor: "mobile-access" },
  { label: "默认模型", keywords: ["模型", "引擎", "OpenCode", "偏好"], page: "ai", tab: "models", anchor: "default-model" },
  { label: "AI 提供方与密钥", keywords: ["提供方", "供应商", "provider", "API", "密钥", "key", "OpenAI", "DeepSeek", "OpenRouter", "xAI", "OpenCode Go", "直连"], page: "ai", tab: "providers", anchor: "provider-keys" },
  { label: "ACP 执行引擎", keywords: ["ACP", "OpenCode", "Claude Code", "Codex", "Gemini CLI", "Copilot", "Goose", "Qwen Code", "Kimi CLI"], page: "ai", tab: "providers", anchor: "acp-engines" },
  { label: "保险库状态", keywords: ["保险箱", "keychain", "OS 保险箱", "环境变量", "授权", "凭据"], page: "ai", tab: "vault", anchor: "vault-status" },
  { label: "机器人生效模型", keywords: ["机器人", "bot", "助手", "记忆", "名字", "职责"], page: "ai", tab: "bots", anchor: "bot-models" },
  { label: "外部消息通道（邮箱 / 飞书 / 钉钉 / 企业微信 / Telegram）", keywords: ["通道", "邮箱", "QQ邮箱", "163", "IMAP", "SMTP", "飞书", "Feishu", "钉钉", "DingTalk", "企业微信", "WeCom", "Telegram", "Webhook", "桥接"], page: "ai", tab: "channels", anchor: "im-channels" },
  { label: "用量与账单", keywords: ["用量", "花费", "账单", "token", "配额", "成本", "统计"], page: "usage", tab: "usage", anchor: "usage-summary" },
  { label: "数据状态", keywords: ["数据", "数据目录", "工作目录", "持久化", "runtime"], page: "usage", tab: "data", anchor: "data-status" },
  { label: "导入与导出", keywords: ["导入", "导出", "备份", "JSON", "迁移", "设置文件"], page: "transfer", tab: "transfer", anchor: "transfer-actions" },
  { label: "外观与通用", keywords: ["外观", "密度", "紧凑", "动画", "减少动画", "通用", "主题"], page: "appearance", tab: "appearance", anchor: "appearance-controls" },
  { label: "本机与设备", keywords: ["本机", "设备", "电脑"], page: "device", tab: "control" },
  { label: "AI 与机器人", keywords: ["AI", "智能"], page: "ai", tab: "models" },
  { label: "用量与数据", keywords: ["用量与数据"], page: "usage", tab: "usage" },
];

export interface SettingsSearchHit extends SettingsLocation {
  label: string;
  pageLabel: string;
  tabLabel: string;
}

/**
 * 搜索设置：空查询返回空数组；命中按索引顺序返回（具体子视图优先）。
 * 纯读取，不触发任何写操作或请求。
 */
export function searchSettings(query: string): SettingsSearchHit[] {
  if (!query.trim()) return [];
  return SETTINGS_SEARCH_ENTRIES
    .filter((entry) => matchesSettingQuery(query, entry.label, entry.keywords))
    .map((entry) => ({
      label: entry.label,
      page: entry.page,
      tab: entry.tab,
      ...(entry.anchor ? { anchor: entry.anchor } : {}),
      pageLabel: settingsPageMeta(entry.page).label,
      tabLabel: settingsTabLabel(entry.page, entry.tab),
    }));
}

export type ConnectionCheckState = "testing" | "ok" | "error";

export interface ConnectionCheck {
  state: ConnectionCheckState;
  /** 测试时的配置指纹；配置变化后旧结果自动失效。 */
  fingerprint: string;
  message?: string;
  category?: string;
  statusCode?: number;
  latencyMs?: number;
  checkedAt: number;
}

/**
 * 探测回包只在发起世代仍是当前世代时写入结果。
 * 配置指纹不含密钥本身，换 key 必须靠世代号让旧回包作废。
 */
export function isConnectionEpochCurrent(current: number | undefined, started: number): boolean {
  return (current ?? 0) === started;
}

/** 连接已验证只在同配置、执行端已授权且未被后续操作清除时成立。 */
export function connectionCheckLabel(
  check: ConnectionCheck | undefined,
  profile: { configFingerprint: string },
  readyOnDaemon: boolean,
): { text: string; tone: string } {
  if (!check || check.fingerprint !== profile.configFingerprint || !readyOnDaemon) {
    return { text: "连接未验证", tone: "is-muted" };
  }
  if (check.state === "testing") return { text: "连接验证中…", tone: "is-warn" };
  if (check.state === "ok") return { text: "连接已验证", tone: "is-ok" };
  if (check.category === "unauthorized") return { text: "连接失败 · 密钥无效", tone: "is-warn" };
  if (check.category === "forbidden_model") return { text: "连接失败 · 该模型禁止 API 直连", tone: "is-warn" };
  if (check.category === "rate_limited") return { text: "连接失败 · 额度或限流", tone: "is-warn" };
  if (check.category === "upstream_error") return { text: "连接失败 · 响应不是有效结果", tone: "is-warn" };
  if (check.category === "network") return { text: "连接失败 · 网络或超时", tone: "is-warn" };
  return { text: "连接失败", tone: "is-warn" };
}
