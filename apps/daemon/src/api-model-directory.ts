import { MAX_API_PROFILE_MODELS, type ApiProfileModelSpec, type ApiProtocol } from "../../../packages/protocol/src/index.ts";

function openCodeCatalogRoot(baseUrl: string): string | undefined {
  const url = new URL(baseUrl);
  if (url.origin !== "https://opencode.ai") return undefined;
  const match = /^\/(?:inference|zen)(\/go)?(?:\/openai)?(?:\/v1)?(?:\/chat\/completions|\/models)?\/?$/.exec(url.pathname);
  return match ? `${url.origin}/inference${match[1] ?? ""}` : undefined;
}

export function chatApiBaseUrl(baseUrl: string): string {
  const root = openCodeCatalogRoot(baseUrl);
  return root ? `${root}/openai/v1` : baseUrl.replace(/\/+$/, "");
}

/** Anthropic SDK 与 Messages 接口固定接收不含 `/v1` 或 `/messages` 尾部的根地址。 */
export function anthropicApiBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "").replace(/\/v1\/messages$/i, "").replace(/\/messages$/i, "").replace(/\/v1$/i, "");
}

/** Gemini 原生接口在 Pi 与 REST 请求下统一保留 `/v1beta`（或显式 `/v1`）路径版本段。 */
export function geminiApiBaseUrl(baseUrl: string): string {
  const cleaned = baseUrl.replace(/\/+$/, "").replace(/\/models(?:\/[^/]+)?(?::(?:generateContent|streamGenerateContent))?$/i, "");
  return /\/v1(?:beta)?$/i.test(cleaned) ? cleaned : `${cleaned}/v1beta`;
}

function resolveModelRows(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (!raw || typeof raw !== "object") return [];
  const record = raw as Record<string, unknown>;
  if (Array.isArray(record.data)) return record.data;
  return Array.isArray(record.models) ? record.models : [];
}

function extractRawModelId(item: Record<string, unknown>, protocol: ApiProtocol): string {
  const fields = protocol === "google-generative-ai" ? [item.id, item.name, item.model] : [item.id, item.model, item.name];
  for (const field of fields) {
    if (typeof field !== "string" || !field.trim()) continue;
    const raw = field.trim();
    return protocol === "google-generative-ai" ? raw.replace(/^models\//, "") : raw;
  }
  return "";
}

function extractModelLabel(item: Record<string, unknown>, fallbackId: string): string {
  for (const field of [item.displayName, item.display_name, item.name]) {
    if (typeof field === "string" && field.trim() && !field.startsWith("models/")) {
      return field.trim().slice(0, 120);
    }
  }
  return fallbackId.slice(0, 120);
}

function pickPositiveInt(candidates: unknown[], min: number, max: number): number | undefined {
  for (const raw of candidates) {
    if (typeof raw === "number" && Number.isInteger(raw) && raw >= min && raw <= max) return raw;
  }
  return undefined;
}

const KNOWN_VISION_MODEL_RE = /(?:^|[/:_-])(?:claude-(?:3|4|sonnet-4|opus-4|haiku-4)|gpt-4o|gpt-4\.1|gpt-4\.5|gpt-5|o[34](?:-|$)|gemini-|grok-(?:3|4)|.*(?:vision|vl|pixtral|llava))(?:$|[^a-z])/i;

function detectModelSupportsVision(item: Record<string, unknown>, id: string): boolean {
  if (item.supportsVision === true) return true;
  const caps = item.capabilities && typeof item.capabilities === "object" ? item.capabilities as Record<string, unknown> : undefined;
  if (caps?.vision === true || caps?.image === true) return true;
  const modInputs = [
    (item.modalities as { input?: unknown } | undefined)?.input,
    (item.architecture as { input_modalities?: unknown } | undefined)?.input_modalities,
    item.input_modalities,
  ];
  for (const list of modInputs) {
    if (Array.isArray(list) && list.some((entry) => typeof entry === "string" && entry.toLowerCase().includes("image"))) {
      return true;
    }
  }
  return KNOWN_VISION_MODEL_RE.test(id);
}

function parseModelDirectoryEntry(
  row: unknown,
  seen: ReadonlyMap<string, ApiProfileModelSpec>,
  openCodeRoot: string | undefined,
  protocol: ApiProtocol,
): ApiProfileModelSpec | undefined {
  if (!row || typeof row !== "object") return undefined;
  const item = row as Record<string, unknown>;
  if (protocol === "google-generative-ai" && Array.isArray(item.supportedGenerationMethods)) {
    if (!item.supportedGenerationMethods.includes("generateContent")) return undefined;
  }
  const id = extractRawModelId(item, protocol);
  if (!id || id.length > 200 || /[\r\n\0]/.test(id) || seen.has(id)) return undefined;
  if (openCodeRoot && typeof item.type === "string" && item.type !== "chat") return undefined;
  if (openCodeRoot && openCodeRoot.endsWith("/go") && id.endsWith("-free")) return undefined;

  const limitObj = item.limit as { output?: number; context?: number } | undefined;
  const validOutput = pickPositiveInt(
    [limitObj?.output, item.outputTokenLimit, item.max_output_tokens, item.max_completion_tokens, item.max_tokens],
    1,
    1_000_000,
  );
  const validContext = pickPositiveInt([limitObj?.context, item.inputTokenLimit, item.context_length, item.max_context_length], 512, 10_000_000);
  const supportsVision = detectModelSupportsVision(item, id);
  return {
    id,
    label: extractModelLabel(item, id),
    ...(validOutput !== undefined ? { maxOutputTokens: validOutput } : {}),
    ...(validContext !== undefined ? { contextWindow: validContext } : {}),
    ...(supportsVision ? { supportsVision: true } : {}),
  };
}

function buildModelsDirectoryRequest(baseUrl: string, apiKey: string, protocol: ApiProtocol): {
  endpoint: string;
  headers: Record<string, string>;
  openCodeRoot: string | undefined;
} {
  const trimmedKey = apiKey.trim();
  const headers: Record<string, string> = { accept: "application/json" };
  if (protocol === "anthropic-messages") {
    if (trimmedKey) headers["x-api-key"] = trimmedKey;
    headers["anthropic-version"] = "2023-06-01";
    return { endpoint: `${anthropicApiBaseUrl(baseUrl)}/v1/models`, headers, openCodeRoot: undefined };
  }
  if (protocol === "google-generative-ai") {
    if (trimmedKey) headers["x-goog-api-key"] = trimmedKey;
    return { endpoint: `${geminiApiBaseUrl(baseUrl)}/models`, headers, openCodeRoot: undefined };
  }
  const openCodeRoot = openCodeCatalogRoot(baseUrl);
  if (trimmedKey) headers.authorization = `Bearer ${trimmedKey}`;
  return {
    endpoint: openCodeRoot ? `${openCodeRoot}/v1/models` : `${baseUrl.replace(/\/+$/, "")}/models`,
    headers,
    openCodeRoot,
  };
}

export async function readApiModelDirectory(
  baseUrl: string,
  apiKey: string,
  protocolOrRequest: ApiProtocol | typeof fetch = "openai-compatible",
  request: typeof fetch = fetch,
): Promise<ApiProfileModelSpec[]> {
  const protocol: ApiProtocol = typeof protocolOrRequest === "function" ? "openai-compatible" : protocolOrRequest;
  const fetchFn: typeof fetch = typeof protocolOrRequest === "function" ? protocolOrRequest : request;
  const { endpoint, headers, openCodeRoot } = buildModelsDirectoryRequest(baseUrl, apiKey, protocol);
  const response = await fetchFn(endpoint, {
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`上游 /models 返回 HTTP ${response.status}`);
  const rows = resolveModelRows(await response.json());
  const models = new Map<string, ApiProfileModelSpec>();
  for (const row of rows) {
    const spec = parseModelDirectoryEntry(row, models, openCodeRoot, protocol);
    if (!spec) continue;
    models.set(spec.id, spec);
    if (models.size > MAX_API_PROFILE_MODELS) {
      throw new Error(`模型目录超过 ${MAX_API_PROFILE_MODELS} 项，请手动添加所需模型`);
    }
  }
  if (!models.size) throw new Error("上游没有返回可用于聊天的模型");
  return [...models.values()];
}
