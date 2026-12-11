/**
 * 设置页的本机偏好与设置导入导出。
 *
 * 这里只处理两类不涉密的数据：
 * 1. 本机界面偏好（主题、密度、减少动画），保存在浏览器 localStorage；
 * 2. 设置导出 JSON（默认模型偏好、API 档案元数据、机器人模型），永远不含密钥。
 */

export const APPEARANCE_KEY = "aster.settings.appearance";
export const SETTINGS_EXPORT_KIND = "aster-settings-export";
export const SETTINGS_EXPORT_VERSION = 1;
/** 界面调色板版本；调色板换代时旧偏好随这次升级迁移一次。 */
export const APPEARANCE_PALETTE_VERSION = 3;

export type SettingsDensity = "comfortable" | "compact";
export type SettingsTheme = "system" | "dark" | "light";

export interface AppearancePrefs {
  theme: SettingsTheme;
  density: SettingsDensity;
  reduceMotion: boolean;
}

export interface SettingsExportProfile {
  name: string;
  protocol: string;
  baseUrl: string;
  enabled: boolean;
  authMode?: string;
  envVarName?: string;
  models: string[];
}

export interface SettingsExportPayload {
  kind: typeof SETTINGS_EXPORT_KIND;
  version: typeof SETTINGS_EXPORT_VERSION;
  exportedAt: string;
  settings: { userPreferredDefaultModel?: string };
  profiles: SettingsExportProfile[];
  bots: Array<{
    name: string;
    model?: string;
    instructions?: string;
    avatar?: string;
    roleDescription?: string;
  }>;
}

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function resolveEffectiveTheme(theme: SettingsTheme, prefersLight: boolean): "light" | "dark" {
  if (theme === "light" || theme === "dark") return theme;
  return prefersLight ? "light" : "dark";
}

const DEFAULT_APPEARANCE: AppearancePrefs = { theme: "light", density: "comfortable", reduceMotion: false };

/**
 * 把 localStorage 里读到的原始偏好变成可用偏好。
 *
 * 调色板升级（paletteVersion 增加）时主题回到新的浅色默认值，否则老用户会一直停在
 * 旧配色上，新调色板永远看不到；密度与「减少动画」是用户本人的选择，迁移时保留。
 * 用户在新版本里重新选过主题后，保存时写入当前版本号，后续升级不再覆盖。
 */
export function normalizeAppearancePrefs(
  parsed: (Partial<AppearancePrefs> & { paletteVersion?: number }) | null | undefined,
): AppearancePrefs {
  if (!parsed || typeof parsed !== "object") return { ...DEFAULT_APPEARANCE };
  const density: SettingsDensity = parsed.density === "compact" ? "compact" : "comfortable";
  const reduceMotion = parsed.reduceMotion === true;
  const paletteVersion = typeof parsed.paletteVersion === "number" ? parsed.paletteVersion : 0;
  if (paletteVersion < APPEARANCE_PALETTE_VERSION) {
    return { theme: DEFAULT_APPEARANCE.theme, density, reduceMotion };
  }
  const theme: SettingsTheme = parsed.theme === "system" || parsed.theme === "dark" || parsed.theme === "light"
    ? parsed.theme
    : DEFAULT_APPEARANCE.theme;
  return { theme, density, reduceMotion };
}

export function loadAppearancePrefs(): AppearancePrefs {
  try {
    const raw = storage()?.getItem(APPEARANCE_KEY);
    if (!raw) return { ...DEFAULT_APPEARANCE };
    return normalizeAppearancePrefs(JSON.parse(raw) as (Partial<AppearancePrefs> & { paletteVersion?: number }) | null);
  } catch {
    return { ...DEFAULT_APPEARANCE };
  }
}

export function saveAppearancePrefs(prefs: AppearancePrefs): void {
  try {
    const target = storage();
    target?.setItem(APPEARANCE_KEY, JSON.stringify({ ...prefs, paletteVersion: APPEARANCE_PALETTE_VERSION }));
  } catch {
    /* 同上 */
  }
}

/** 把偏好写到根节点；App 启动和设置页修改时都调用它。 */
export function applyAppearancePrefs(prefs: AppearancePrefs): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const prefersLight = typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: light)").matches
    : false;
  const effectiveTheme = resolveEffectiveTheme(prefs.theme, prefersLight);
  root.dataset.theme = effectiveTheme;
  root.style.colorScheme = effectiveTheme;
  const themeMeta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (themeMeta) {
    themeMeta.content = effectiveTheme === "dark" ? "#0f1217" : "#f7f8fa";
  }
  const appleMeta = document.querySelector<HTMLMetaElement>('meta[name="apple-mobile-web-app-status-bar-style"]');
  if (appleMeta) {
    appleMeta.content = effectiveTheme === "dark" ? "black-translucent" : "default";
  }
  if (prefs.density === "compact") root.dataset.density = "compact";
  else delete root.dataset.density;
  if (prefs.reduceMotion) root.dataset.reduceMotion = "true";
  else delete root.dataset.reduceMotion;
}

export function buildSettingsExportPayload(input: {
  preferredModel?: string;
  profiles: Array<{
    name: string;
    protocol: string;
    baseUrl: string;
    enabled: boolean;
    authMode?: string;
    envVarName?: string;
    models: Array<{ label?: string; id: string }>;
  }>;
  bots: Array<{
    name: string;
    model?: string;
    instructions?: string;
    avatar?: string;
    roleDescription?: string;
  }>;
  now?: Date;
}): SettingsExportPayload {
  const now = input.now ?? new Date();
  return {
    kind: SETTINGS_EXPORT_KIND,
    version: SETTINGS_EXPORT_VERSION,
    exportedAt: now.toISOString(),
    settings: input.preferredModel ? { userPreferredDefaultModel: input.preferredModel } : {},
    profiles: input.profiles.map((profile) => ({
      name: profile.name,
      protocol: profile.protocol,
      baseUrl: profile.baseUrl,
      enabled: profile.enabled,
      ...(profile.authMode ? { authMode: profile.authMode } : {}),
      ...(profile.envVarName ? { envVarName: profile.envVarName } : {}),
      models: profile.models.map((model) => model.id),
    })),
    bots: input.bots.map((bot) => ({
      name: bot.name,
      ...(bot.model ? { model: bot.model } : {}),
      ...(bot.instructions ? { instructions: bot.instructions } : {}),
      ...(bot.avatar ? { avatar: bot.avatar } : {}),
      ...(bot.roleDescription ? { roleDescription: bot.roleDescription } : {}),
    })),
  };
}

export function parseSettingsImport(raw: string): SettingsExportPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("文件不是有效的 JSON。");
  }
  if (!parsed || typeof parsed !== "object") throw new Error("文件内容不是设置对象。");
  const payload = parsed as Partial<SettingsExportPayload>;
  if (payload.kind !== SETTINGS_EXPORT_KIND) {
    throw new Error("这不是 Zoo World 导出的设置文件。");
  }
  if (payload.version !== SETTINGS_EXPORT_VERSION) {
    throw new Error(`不支持的文件版本：${String(payload.version)}。`);
  }
  if (!payload.settings || typeof payload.settings !== "object") {
    throw new Error("文件缺少 settings 字段。");
  }
  return {
    kind: SETTINGS_EXPORT_KIND,
    version: SETTINGS_EXPORT_VERSION,
    exportedAt: typeof payload.exportedAt === "string" ? payload.exportedAt : "",
    settings: {
      ...(typeof payload.settings.userPreferredDefaultModel === "string"
        ? { userPreferredDefaultModel: payload.settings.userPreferredDefaultModel }
        : {}),
    },
    profiles: Array.isArray(payload.profiles)
      ? payload.profiles
          .filter((item): item is SettingsExportProfile => Boolean(item) && typeof item === "object" && Array.isArray((item as SettingsExportProfile).models))
          .map((item) => ({
            name: String(item.name ?? ""),
            protocol: String(item.protocol ?? "openai-compatible"),
            baseUrl: String(item.baseUrl ?? ""),
            enabled: item.enabled !== false,
            ...(typeof item.authMode === "string" && item.authMode ? { authMode: item.authMode } : {}),
            ...(typeof item.envVarName === "string" && item.envVarName ? { envVarName: item.envVarName } : {}),
            models: item.models.filter((m): m is string => typeof m === "string" && Boolean(m.trim())),
          }))
      : [],
    bots: Array.isArray(payload.bots)
      ? payload.bots
          .filter((item): item is { name: string; model?: string; instructions?: string; avatar?: string; roleDescription?: string } =>
            Boolean(item) && typeof item === "object" && typeof (item as { name?: unknown }).name === "string",
          )
          .map((item) => ({
            name: item.name,
            ...(typeof item.model === "string" && item.model ? { model: item.model } : {}),
            ...(typeof item.instructions === "string" && item.instructions ? { instructions: item.instructions } : {}),
            ...(typeof item.avatar === "string" && item.avatar ? { avatar: item.avatar } : {}),
            ...(typeof item.roleDescription === "string" && item.roleDescription ? { roleDescription: item.roleDescription } : {}),
          }))
      : [],
  };
}

/** 导出文件名：aster-settings-2026-11-20.json */
export function exportFileName(now: Date = new Date()): string {
  const day = now.toISOString().slice(0, 10);
  return `aster-settings-${day}.json`;
}
