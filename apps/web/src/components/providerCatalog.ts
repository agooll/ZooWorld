import type { ApiAuthMode, ApiProfileInfo, ApiProfileModelSpec, ApiProtocol } from "../shared/types";
import { formatPiModelId } from "../../../../packages/protocol/src/index.ts";

/** 供应商地址与推荐模型核对日期；文档核对不等于真实供应商调用成功。 */
export const PROVIDER_DOCS_CHECKED_ON = "2026-11-14";

export type ProviderPresetId =
  | "openai"
  | "anthropic"
  | "gemini"
  | "deepseek"
  | "openrouter"
  | "xai"
  | "opencode-go"
  | "opencode-zen"
  | "ollama"
  | "lmstudio";

export interface ProviderPreset {
  id: ProviderPresetId;
  name: string;
  purpose: string;
  protocol?: ApiProtocol;
  baseUrl: string;
  /** 旧配置可能使用的等价地址，仅用于归类，不会被写回。 */
  altBaseUrls?: string[];
  keyUrl: string;
  keyPlaceholder: string;
  envVar: string;
  models: ApiProfileModelSpec[];
  docsUrl: string;
  /** 是否属于本机免密接口（Ollama / LM Studio 等，可不填写密钥直接保存）。 */
  optionalKey?: boolean;
  /** 本机免密接口写入本机凭据绑定时使用的默认占位令牌。 */
  defaultKey?: string;
  /** 该供应商的额外提醒（免费档 403、模型清单地址等），只做说明不自动拉取。 */
  note?: string;
  /** 官方模型清单地址；本批不自动拉取。 */
  modelsUrl?: string;
  /** 该预设单独核对的日期；省略时使用全局核对日期。 */
  checkedOn?: string;
}

/**
 * 首期只内置 OpenAI、DeepSeek、OpenRouter、xAI 四家 OpenAI 兼容文本接口。
 * 地址、模型与获取密钥链接均来自官方文档（核对日期见 PROVIDER_DOCS_CHECKED_ON）：
 * - OpenAI: https://platform.openai.com/docs/models
 * - DeepSeek: https://api-docs.deepseek.com/quick_start/pricing
 * - OpenRouter: https://openrouter.ai/docs/quickstart + https://openrouter.ai/api/v1/models
 * - xAI: https://docs.x.ai/docs/models 与 https://docs.x.ai/docs/quickstart
 * 推荐模型可编辑；Anthropic 需要原生 Messages API 适配，首期明确不支持。
 */
export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: "openai",
    name: "OpenAI",
    purpose: "GPT 模型，OpenAI 兼容接口",
    baseUrl: "https://api.openai.com/v1",
    keyUrl: "https://platform.openai.com/api-keys",
    keyPlaceholder: "sk-…",
    envVar: "ASTER_LLM_KEY_OPENAI",
    docsUrl: "https://platform.openai.com/docs/models",
    models: [
      { id: "gpt-6.1-sol", label: "GPT-6.1 Sol" },
      { id: "gpt-6-luna", label: "GPT-6 Luna" },
      { id: "gpt-6-astra", label: "GPT-6 Astra" },
    ],
  },
  {
    id: "anthropic",
    name: "Anthropic（Claude 原生）",
    purpose: "Claude 原生 Messages API",
    protocol: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    altBaseUrls: ["https://api.anthropic.com/v1"],
    keyUrl: "https://console.anthropic.com/settings/keys",
    keyPlaceholder: "sk-ant-…",
    envVar: "ASTER_LLM_KEY_ANTHROPIC",
    docsUrl: "https://docs.anthropic.com/en/api/messages",
    models: [
      { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" },
      { id: "claude-opus-4-5", label: "Claude Opus 4.5" },
      { id: "claude-haiku-4-5", label: "Claude Haiku 4.5" },
    ],
  },
  {
    id: "gemini",
    name: "Google Gemini（原生）",
    purpose: "Gemini 原生 Generative Language API",
    protocol: "google-generative-ai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    altBaseUrls: ["https://generativelanguage.googleapis.com"],
    keyUrl: "https://aistudio.google.com/app/apikey",
    keyPlaceholder: "AIza…",
    envVar: "ASTER_LLM_KEY_GEMINI",
    docsUrl: "https://ai.google.dev/gemini-api/docs",
    models: [
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
      { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
      { id: "gemini-2.5-flash-lite", label: "Gemini 2.5 Flash-Lite" },
    ],
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    purpose: "DeepSeek V4 模型，长上下文",
    baseUrl: "https://api.deepseek.com",
    altBaseUrls: ["https://api.deepseek.com/v1"],
    keyUrl: "https://platform.deepseek.com/api_keys",
    keyPlaceholder: "sk-…",
    envVar: "ASTER_LLM_KEY_DEEPSEEK",
    docsUrl: "https://api-docs.deepseek.com/quick_start/pricing",
    models: [
      { id: "deepseek-flash", label: "DeepSeek V4.1 Flash" },
      { id: "deepseek-v4-pro", label: "DeepSeek V4 Pro" },
    ],
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    purpose: "一个密钥使用数百个模型",
    baseUrl: "https://openrouter.ai/api/v1",
    keyUrl: "https://openrouter.ai/keys",
    keyPlaceholder: "sk-or-v1-…",
    envVar: "ASTER_LLM_KEY_OPENROUTER",
    docsUrl: "https://openrouter.ai/docs/quickstart",
    models: [
      { id: "openai/gpt-6.1-sol", label: "OpenAI GPT-6.1 Sol" },
      { id: "anthropic/claude-sonnet-5.5", label: "Claude Sonnet 5.5" },
      { id: "x-ai/grok-4.7", label: "Grok 4.7" },
    ],
  },
  {
    id: "xai",
    name: "xAI",
    purpose: "Grok 模型",
    baseUrl: "https://api.x.ai/v1",
    keyUrl: "https://console.x.ai/team/default/api-keys",
    keyPlaceholder: "xai-…",
    envVar: "ASTER_LLM_KEY_XAI",
    docsUrl: "https://docs.x.ai/docs/models",
    models: [
      { id: "grok-4.7", label: "Grok 4.7" },
      { id: "grok-4.6", label: "Grok 4.6" },
      { id: "grok-4.5", label: "Grok 4.5" },
    ],
  },
  {
    id: "opencode-go",
    name: "OpenCode Go",
    purpose: "OpenCode Go 订阅，OpenAI 兼容接口",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    altBaseUrls: ["https://opencode.ai/inference/go", "https://opencode.ai/inference/go/v1", "https://opencode.ai/zen/go/v1"],
    keyUrl: "https://opencode.ai/console",
    keyPlaceholder: "OpenCode Go API Key",
    envVar: "ASTER_LLM_KEY_OPENCODE_GO",
    docsUrl: "https://opencode.ai/docs/console/go/",
    modelsUrl: "https://opencode.ai/inference/go/v1/models",
    checkedOn: "2026-11-19",
    note: "保存密钥后可拉取当前订阅的聊天模型，并默认优先通过 API 直接执行（ACP 仍可作为备选）。",
    models: [
      { id: "deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash" },
      { id: "glm-5.3", label: "GLM 5.3" },
      { id: "glm-5.3-flash", label: "GLM 5.3 Flash" },
      { id: "mimo-v2.6-flash", label: "MiMo V2.6 Flash" },
    ],
  },
  {
    id: "opencode-zen",
    name: "OpenCode Models (Zen)",
    purpose: "OpenCode Console 按量付费模型",
    baseUrl: "https://opencode.ai/inference/openai/v1",
    altBaseUrls: ["https://opencode.ai/inference", "https://opencode.ai/zen/v1"],
    keyUrl: "https://opencode.ai/console",
    keyPlaceholder: "OpenCode Console API Key",
    envVar: "ASTER_LLM_KEY_OPENCODE_ZEN",
    docsUrl: "https://opencode.ai/docs/console/api/inference/",
    modelsUrl: "https://opencode.ai/inference/v1/models",
    checkedOn: "2026-11-29",
    note: "保存密钥后可拉取已授权的聊天模型（含免费与付费模型），并默认优先通过 API 直接执行（ACP 仍可作为备选）。",
    models: [{ id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" }],
  },
  {
    id: "ollama",
    name: "Ollama（本机）",
    purpose: "本机运行开源模型，无需 API 密钥",
    baseUrl: "http://localhost:11434/v1",
    altBaseUrls: [
      "http://127.0.0.1:11434/v1",
      "http://[::1]:11434/v1",
      "http://localhost:11434",
      "http://127.0.0.1:11434",
    ],
    keyUrl: "https://ollama.com/download",
    keyPlaceholder: "本机免密，直接点右侧连接（或选填访问令牌）",
    envVar: "ASTER_LLM_KEY_OLLAMA",
    docsUrl: "https://github.com/ollama/ollama/blob/main/docs/openai.md",
    optionalKey: true,
    defaultKey: "ollama",
    note: "连接后会自动从 http://localhost:11434/v1/models 同步本机已下载的模型。",
    models: [
      { id: "qwen3:8b", label: "Qwen 3 8B" },
      { id: "deepseek-r1:8b", label: "DeepSeek R1 8B" },
    ],
  },
  {
    id: "lmstudio",
    name: "LM Studio（本机）",
    purpose: "本机桌面推理服务，无需 API 密钥",
    baseUrl: "http://localhost:1234/v1",
    altBaseUrls: [
      "http://127.0.0.1:1234/v1",
      "http://[::1]:1234/v1",
      "http://localhost:1234",
      "http://127.0.0.1:1234",
    ],
    keyUrl: "https://lmstudio.ai/",
    keyPlaceholder: "本机免密，直接点右侧连接（或选填访问令牌）",
    envVar: "ASTER_LLM_KEY_LMSTUDIO",
    docsUrl: "https://lmstudio.ai/docs/developer/openai-compat",
    optionalKey: true,
    defaultKey: "lm-studio",
    note: "请先在 LM Studio 打开 Local Server（端口 1234），连接后会自动拉取已加载模型。",
    models: [{ id: "local-model", label: "当前加载模型" }],
  },
];

export interface ProviderProfileGroup {
  preset: ProviderPreset;
  profiles: ApiProfileInfo[];
}

function normalizedBaseUrl(raw: string): string {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  try {
    const url = new URL(trimmed);
    const path = url.pathname.replace(/\/+$/, "");
    return `${url.protocol}//${url.host.toLowerCase()}${path}`.toLowerCase();
  } catch {
    return trimmed.replace(/\/+$/, "").toLowerCase();
  }
}

/** 按规范化后的 Base URL 归类；未知地址返回 null，不猜测供应商。 */
export function matchProviderPreset(baseUrl: string): ProviderPreset | null {
  const target = normalizedBaseUrl(baseUrl);
  if (!target) return null;
  for (const preset of PROVIDER_PRESETS) {
    const candidates = [preset.baseUrl, ...(preset.altBaseUrls ?? [])].map(normalizedBaseUrl);
    if (candidates.includes(target)) return preset;
  }
  return null;
}

/** 四家预设按固定顺序分组；不匹配任何预设的旧配置单独列出，绝不自动改写。 */
export function groupProfilesByPreset(profiles: ApiProfileInfo[]): {
  groups: ProviderProfileGroup[];
  other: ApiProfileInfo[];
} {
  const groups = PROVIDER_PRESETS.map((preset) => ({ preset, profiles: [] as ApiProfileInfo[] }));
  const other: ApiProfileInfo[] = [];
  for (const profile of profiles) {
    const preset = matchProviderPreset(profile.baseUrl);
    if (!preset) {
      other.push(profile);
      continue;
    }
    groups.find((group) => group.preset.id === preset.id)!.profiles.push(profile);
  }
  return { groups, other };
}

/** 生成不与其他配置冲突的环境变量名；既有重复配置只提示，不自动改名。 */
export function nextEnvVarName(
  profiles: ApiProfileInfo[],
  base: string,
  exceptProfileId?: string | null,
): string {
  const taken = new Set(
    profiles
      .filter((profile) => profile.id !== exceptProfileId)
      .map((profile) => (profile.envVarName ?? "").toUpperCase()),
  );
  const normalizedBase = base.toUpperCase();
  if (!taken.has(normalizedBase)) return normalizedBase;
  for (let index = 2; index <= 99; index += 1) {
    const candidate = `${normalizedBase}_${index}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${normalizedBase}_${Date.now().toString(36).toUpperCase()}`;
}

export function envVarConflict(
  profiles: ApiProfileInfo[],
  envVarName: string,
  exceptProfileId?: string | null,
): ApiProfileInfo | null {
  const target = envVarName.trim().toUpperCase();
  if (!target) return null;
  return (
    profiles.find(
      (profile) => profile.id !== exceptProfileId && (profile.envVarName ?? "").toUpperCase() === target,
    ) ?? null
  );
}

/** 完整本机 API 模型引用统一走共享 formatPiModelId（Pi 工具引擎），斜杠模型 ID 会被安全编码。 */
export function modelReference(profileId: string, modelId: string): string {
  try {
    return formatPiModelId(profileId, modelId);
  } catch {
    return `pi:${profileId}/${modelId}`;
  }
}

export interface ModelDraft {
  id: string;
  label: string;
  maxOutputTokens: string;
}

export function modelsToDrafts(models: ApiProfileModelSpec[]): ModelDraft[] {
  return models.map((model) => ({
    id: model.id,
    label: model.label ?? "",
    maxOutputTokens: model.maxOutputTokens === undefined ? "" : String(model.maxOutputTokens),
  }));
}

export type ModelsFromDraftsResult =
  | { ok: true; models: ApiProfileModelSpec[] }
  | { ok: false; error: string };

/**
 * 表单草稿转回模型清单：按 id 保留 label 与 maxOutputTokens，
 * 重复 id、空 id、非法输出上限都明确失败，不静默丢弃用户输入。
 */
export function modelsFromDrafts(drafts: ModelDraft[]): ModelsFromDraftsResult {
  const models: ApiProfileModelSpec[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < drafts.length; index += 1) {
    const draft = drafts[index]!;
    const id = draft.id.trim();
    const label = draft.label.trim();
    const maxOutputTokens = draft.maxOutputTokens.trim();
    if (!id && !label && !maxOutputTokens) continue;
    if (!id) return { ok: false, error: `第 ${index + 1} 个模型缺少模型 ID。` };
    if (/[\s\r\n\0]/.test(id)) {
      return { ok: false, error: `模型 ID「${id}」不能包含空白字符。` };
    }
    if (id.length > 200) return { ok: false, error: `模型 ID「${id}」超过 200 个字符。` };
    if (seen.has(id)) return { ok: false, error: `模型 ID「${id}」重复，请合并后再保存。` };
    seen.add(id);
    let parsedMax: number | undefined;
    if (maxOutputTokens) {
      if (!/^\d+$/.test(maxOutputTokens)) {
        return { ok: false, error: `模型「${id}」的输出上限必须是正整数。` };
      }
      parsedMax = Number(maxOutputTokens);
      if (!Number.isSafeInteger(parsedMax) || parsedMax < 1 || parsedMax > 1_000_000) {
        return { ok: false, error: `模型「${id}」的输出上限需在 1 到 1,000,000 之间。` };
      }
    }
    models.push({
      id,
      ...(label && label !== id ? { label } : {}),
      ...(parsedMax !== undefined ? { maxOutputTokens: parsedMax } : {}),
    });
  }
  if (models.length === 0) return { ok: false, error: "请至少保留 1 个模型 ID。" };
  return { ok: true, models };
}

export function cloneModels(models: ApiProfileModelSpec[]): ApiProfileModelSpec[] {
  return models.map((model) => ({ ...model }));
}

export function defaultAuthMode(keychainAllowed: boolean): ApiAuthMode {
  return keychainAllowed ? "desktop_keychain" : "env";
}
