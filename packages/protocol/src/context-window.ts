export type ContextWindowSource = "configured" | "catalog" | "conservative_default";

export interface ResolvedContextWindow {
  contextWindow: number;
  maxOutputTokens: number;
  source: ContextWindowSource;
  estimated: boolean;
}

export const CONSERVATIVE_DEFAULT_CONTEXT_WINDOW = 32_768;
export const CONSERVATIVE_DEFAULT_OUTPUT_TOKENS = 8_192;

/**
 * 统一解析当前模型真实上下文窗口与输出预留；
 * 优先级：用户显式配置 > 模型目录元数据 > 明确保守默认值（标注 estimated=true）。
 */
export function resolveModelContextWindow(params: {
  profileSpec?: { contextWindow?: number; maxOutputTokens?: number };
  catalogOption?: { contextWindow?: number };
}): ResolvedContextWindow {
  const configuredWindow = params.profileSpec?.contextWindow;
  const catalogWindow = params.catalogOption?.contextWindow;
  const hasConfigured = typeof configuredWindow === "number" && Number.isFinite(configuredWindow) && configuredWindow > 0;
  const hasCatalog = typeof catalogWindow === "number" && Number.isFinite(catalogWindow) && catalogWindow > 0;

  const contextWindow = hasConfigured
    ? Math.floor(configuredWindow)
    : hasCatalog
      ? Math.floor(catalogWindow)
      : CONSERVATIVE_DEFAULT_CONTEXT_WINDOW;
  const source: ContextWindowSource = hasConfigured
    ? "configured"
    : hasCatalog
      ? "catalog"
      : "conservative_default";
  const estimated = source === "conservative_default";

  const rawOut = params.profileSpec?.maxOutputTokens;
  const hasOut = typeof rawOut === "number" && Number.isFinite(rawOut) && rawOut > 0;
  const maxOutputTokens = Math.min(
    hasOut ? Math.floor(rawOut) : CONSERVATIVE_DEFAULT_OUTPUT_TOKENS,
    Math.max(256, Math.floor(contextWindow * 0.6)),
  );
  return { contextWindow, maxOutputTokens, source, estimated };
}
