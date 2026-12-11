import type { ApiProfileTestErrorCategory, ApiProtocol } from "../../../packages/protocol/src/index.ts";
import { normalizeApiBaseUrl, sanitizeApiErrorMessage } from "../../../packages/protocol/src/index.ts";
import { anthropicApiBaseUrl, chatApiBaseUrl, geminiApiBaseUrl } from "./api-model-directory.ts";
import { buildApiRequestHeaders } from "./api-sessions.ts";

const MAX_ERROR_BODY_BYTES = 8 * 1024;
/** 探测成功响应只需要确认结构；有界读取避免 200 登录页/大文件拖垮验证。 */
const MAX_PROBE_BODY_BYTES = 256 * 1024;

/** 有界读取响应正文；超限时取消流并标记 truncated，绝不无限读完。 */
async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) return { text: "", truncated: false };
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        truncated = true;
        try {
          await reader.cancel();
        } catch {
          // 忽略取消错误
        }
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    return { text: "", truncated };
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    text: new TextDecoder("utf-8", { fatal: false }).decode(merged).trim(),
    truncated,
  };
}

async function readBoundedErrorSummary(response: Response, secrets: string[]): Promise<string> {
  const { text: rawText } = await readBoundedResponseText(response, MAX_ERROR_BODY_BYTES);
  if (!rawText) return `HTTP ${response.status}`;
  let extracted = rawText;
  try {
    const parsed = JSON.parse(rawText) as { error?: { message?: unknown } | string; message?: unknown };
    if (typeof parsed?.error === "object" && parsed.error && typeof parsed.error.message === "string") {
      extracted = parsed.error.message;
    } else if (typeof parsed?.error === "string") {
      extracted = parsed.error;
    } else if (typeof parsed?.message === "string") {
      extracted = parsed.message;
    }
  } catch {
    // 非 JSON 错误体直接按文本裁剪脱敏
  }
  return `HTTP ${response.status}：${sanitizeApiErrorMessage(extracted, secrets)}`;
}

/**
 * 401/403/429 的语义完全不同：403 常见于 OpenCode 免费档模型禁止 harness 直连，
 * 必须明确提示改用 Go/付费模型，不能显示成形似“密钥无效”。
 */
export function apiHttpFailure(status: number, summary: string, secrets: string[]): {
  category: ApiProfileTestErrorCategory;
  message: string;
} {
  const base = sanitizeApiErrorMessage(summary, secrets);
  if (status === 401) {
    return { category: "unauthorized", message: `HTTP 401：API 密钥无效或未授权。${base}` };
  }
  if (status === 403) {
    return {
      category: "forbidden_model",
      message: `HTTP 403：该模型或权限不允许 API 直连（OpenCode 免费档模型仅限 OpenCode 客户端内使用，请改用 Go/付费模型）。${base}`,
    };
  }
  if (status === 429) {
    return { category: "rate_limited", message: `HTTP 429：额度或限流已触发，请稍后重试或检查套餐额度。${base}` };
  }
  if (status >= 500) {
    return { category: "upstream_error", message: `HTTP ${status}：上游服务错误。${base}` };
  }
  return { category: "upstream_error", message: base };
}

export interface ApiProfileProbeResult {
  ok: boolean;
  statusCode?: number;
  errorCategory?: ApiProfileTestErrorCategory;
  message: string;
  latencyMs: number;
}

function buildProbeRequest(options: {
  protocol: ApiProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  sessionId?: string;
}): {
  endpoint: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  validate: (record: Record<string, unknown>) => string | null;
} {
  if (options.protocol === "anthropic-messages") {
    return {
      endpoint: `${anthropicApiBaseUrl(options.baseUrl)}/v1/messages`,
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "x-api-key": options.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: { model: options.model, max_tokens: 1, messages: [{ role: "user", content: "ping" }] },
      validate: (rec) => (rec.type === "message" || Array.isArray(rec.content))
        ? null
        : "响应缺少 message/content，不是有效的 Anthropic Messages 结果",
    };
  }
  if (options.protocol === "google-generative-ai") {
    return {
      endpoint: `${geminiApiBaseUrl(options.baseUrl)}/models/${encodeURIComponent(options.model)}:generateContent`,
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "x-goog-api-key": options.apiKey,
      },
      body: { contents: [{ role: "user", parts: [{ text: "ping" }] }], generationConfig: { maxOutputTokens: 1 } },
      validate: (rec) => Array.isArray(rec.candidates)
        ? null
        : "响应缺少 candidates，不是有效的 Gemini generateContent 结果",
    };
  }
  const endpoint = `${chatApiBaseUrl(options.baseUrl)}/chat/completions`;
  const headers = buildApiRequestHeaders({
    apiKey: options.apiKey,
    endpoint,
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
  });
  headers.accept = "application/json";
  return {
    endpoint,
    headers,
    body: { model: options.model, messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false },
    validate: (rec) => {
      const choices = rec.choices;
      const first = Array.isArray(choices) && choices.length > 0 && choices[0] && typeof choices[0] === "object" && !Array.isArray(choices[0])
        ? (choices[0] as Record<string, unknown>)
        : undefined;
      const message = first?.message;
      if (typeof rec.id !== "string" || !rec.id.trim() || !first || !message || typeof message !== "object" || Array.isArray(message)) {
        return "响应缺少 id/choices/message，不是有效的 Chat Completions 结果";
      }
      return null;
    },
  };
}

/**
 * 显式测试连接：用本地已授权 binding 按协议发送最小生成探测请求。
 * 不使用免鉴权的 /models，成功才代表真实调用路径可走。
 */
export async function probeApiProfileConnection(input: {
  baseUrl: string;
  apiKey: string;
  model: string;
  protocol?: ApiProtocol;
  sessionId?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<ApiProfileProbeResult> {
  const startedAt = Date.now();
  const secrets = input.apiKey ? [input.apiKey] : [];
  const fail = (message: string, category: ApiProfileTestErrorCategory): ApiProfileProbeResult => ({
    ok: false,
    errorCategory: category,
    message,
    latencyMs: Date.now() - startedAt,
  });

  const baseUrlCheck = normalizeApiBaseUrl(input.baseUrl);
  if (!baseUrlCheck.ok) return fail(baseUrlCheck.error, "invalid_config");
  const apiKey = input.apiKey.trim();
  if (!apiKey) return fail("缺少本地 API 密钥", "invalid_config");
  const model = input.model.trim();
  if (!model) return fail("缺少测试模型", "invalid_config");

  const protocol: ApiProtocol = input.protocol ?? "openai-compatible";
  const spec = buildProbeRequest({
    protocol,
    baseUrl: baseUrlCheck.normalizedBaseUrl,
    apiKey,
    model,
    sessionId: input.sessionId,
  });
  let endpointUrl: URL;
  try {
    endpointUrl = new URL(spec.endpoint);
  } catch {
    return fail("API 请求地址无效", "invalid_config");
  }
  if (
    endpointUrl.username ||
    endpointUrl.password ||
    endpointUrl.search ||
    endpointUrl.hash ||
    (endpointUrl.protocol !== "https:" && endpointUrl.protocol !== "http:")
  ) {
    return fail("API 请求地址不符合安全边界", "invalid_config");
  }

  const timeoutMs = input.timeoutMs ?? 12_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("probe_timeout")), timeoutMs);
  const fetchImpl = input.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(spec.endpoint, {
      method: "POST",
      headers: spec.headers,
      body: JSON.stringify(spec.body),
      signal: controller.signal,
      redirect: "error",
    });
    if (!response.ok) {
      const summary = await readBoundedErrorSummary(response, secrets);
      const failure = apiHttpFailure(response.status, summary, secrets);
      return {
        ok: false,
        statusCode: response.status,
        errorCategory: failure.category,
        message: failure.message,
        latencyMs: Date.now() - startedAt,
      };
    }
    const body = await readBoundedResponseText(response, MAX_PROBE_BODY_BYTES);
    const invalidShape = (reason: string): ApiProfileProbeResult => ({
      ok: false,
      statusCode: response.status,
      errorCategory: "upstream_error",
      message: `HTTP ${response.status}：${reason}，连接未验证。`,
      latencyMs: Date.now() - startedAt,
    });
    if (body.truncated) {
      return invalidShape("响应体超过 256 KB，无法确认接口返回结果");
    }
    if (!body.text) {
      return invalidShape("响应体为空，无法确认接口返回结果");
    }
    let payload: unknown;
    try {
      payload = JSON.parse(body.text);
    } catch {
      return invalidShape("响应不是 JSON（可能是代理登录页或错误页）");
    }
    const record = payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : undefined;
    if (!record) {
      return invalidShape("响应格式不是有效的 JSON 对象");
    }
    const shapeError = spec.validate(record);
    if (shapeError) {
      return invalidShape(shapeError);
    }
    return {
      ok: true,
      statusCode: response.status,
      message: "连接已验证",
      latencyMs: Date.now() - startedAt,
    };
  } catch (error) {
    if (controller.signal.aborted) {
      return fail(`连接测试超时（${Math.round(timeoutMs / 1000)} 秒）`, "network");
    }
    const raw = error instanceof Error
      ? `${error.message}${error.cause instanceof Error ? ` (${error.cause.message})` : ""}`
      : String(error);
    return fail(`网络错误：${sanitizeApiErrorMessage(raw, secrets)}`, "network");
  } finally {
    clearTimeout(timer);
  }
}
