// Aster API 模型配置共享契约（Worker、Daemon、Web、Desktop 共用，纯 JS 无 Node 专属依赖）。
// 构建脚本会将其复制到 dist-desktop/protocol-api-profile.mjs，确保打包态可用。

// Pi 工具模式使用独立前缀绑定本机 API Profile。
export const PI_MODEL_PREFIX = "pi:";
export const API_PROTOCOLS = Object.freeze(["openai-compatible", "anthropic-messages", "google-generative-ai"]);
export const API_AUTH_MODES = Object.freeze(["desktop_keychain", "env"]);
export const API_PROFILE_ID_PATTERN = /^[a-zA-Z0-9_-]{4,64}$/;
export const LLM_ENV_VAR_PATTERN = /^ASTER_LLM_KEY_[A-Z0-9_]{1,64}$/;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

// 纯 JS FIPS 180-4 SHA-256（同步实现，确保 Worker/Browser/Node/Electron 输出完全一致）。
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const textEncoder = new TextEncoder();

/**
 * 同步计算 UTF-8 字符串的小写十六进制 SHA-256。
 * @param {string} text
 * @returns {string}
 */
export function sha256HexSync(text) {
  const bytes = textEncoder.encode(String(text ?? ""));
  const bitLen = bytes.length * 8;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  const high = Math.floor(bitLen / 0x100000000);
  const low = bitLen >>> 0;
  view.setUint32(paddedLength - 8, high, false);
  view.setUint32(paddedLength - 4, low, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
}

/**
 * 异步 SHA-256（WebCrypto 不可用时回退到同值纯 JS SHA-256）。
 * @param {string} text
 * @returns {Promise<string>}
 */
export async function sha256Hex(text) {
  if (globalThis.crypto?.subtle) {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", textEncoder.encode(String(text ?? "")));
    return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("");
  }
  return sha256HexSync(text);
}

/**
 * 判断主机名是否为精确回环地址。
 * @param {string} hostname
 * @returns {boolean}
 */
export function isLoopbackHostname(hostname) {
  return LOOPBACK_HOSTS.has(String(hostname ?? "").toLowerCase());
}

/**
 * 构造 Pi 工具模型全标识：pi:<profileId>/<encodeURIComponent(modelId)>
 * @param {string} profileId
 * @param {string} modelId
 * @returns {string}
 */
export function formatPiModelId(profileId, modelId) {
  if (typeof profileId !== "string" || !API_PROFILE_ID_PATTERN.test(profileId)) {
    throw new Error("API Profile ID 格式无效");
  }
  if (typeof modelId !== "string") {
    throw new Error("API 模型 ID 必须是字符串");
  }
  const trimmed = modelId.trim();
  if (!trimmed || trimmed !== modelId || trimmed.length > 200 || /[\r\n\0]/.test(trimmed)) {
    throw new Error("API 模型 ID 无效");
  }
  return `${PI_MODEL_PREFIX}${profileId}/${encodeURIComponent(trimmed)}`;
}

/**
 * 解析 Pi 工具模型全标识；不合法时返回 null。
 * @param {unknown} fullModelId
 * @returns {{ profileId: string; modelId: string } | null}
 */
export function parsePiModelId(fullModelId) {
  if (typeof fullModelId !== "string" || !fullModelId.startsWith(PI_MODEL_PREFIX)) {
    return null;
  }
  const rest = fullModelId.slice(PI_MODEL_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash >= rest.length - 1) return null;
  const profileId = rest.slice(0, slash);
  if (!API_PROFILE_ID_PATTERN.test(profileId)) return null;
  const encodedModelId = rest.slice(slash + 1);
  let modelId;
  try {
    modelId = decodeURIComponent(encodedModelId);
  } catch {
    return null;
  }
  if (!modelId || modelId.trim() !== modelId || modelId.length > 200 || /[\r\n\0]/.test(modelId)) {
    return null;
  }
  if (encodeURIComponent(modelId) !== encodedModelId) return null;
  return { profileId, modelId };
}

/**
 * 只要模型前缀是 pi:，均视为 Pi 工具模式模型引用（非 ACP）。
 * @param {unknown} value
 * @returns {boolean}
 */
export function isPiModelReference(value) {
  return typeof value === "string" && value.trim().toLowerCase().startsWith(PI_MODEL_PREFIX);
}

/**
 * 把历史遗留的 `api:` 模型引用迁移归一化为 `pi:` 标识（仅用于存量迁移与配置导入）。
 */
export function normalizeLegacyModelId(modelId) {
  if (typeof modelId !== "string") return modelId;
  const trimmed = modelId.trim();
  if (!trimmed.toLowerCase().startsWith("api:")) return modelId;
  return PI_MODEL_PREFIX + trimmed.slice(4);
}

/**
 * 直连类模型（Pi 工具模式）不使用 OpenCode ACP 会话。
 * @param {unknown} value
 * @returns {boolean}
 */
export function isDirectModelReference(value) {
  return isPiModelReference(value);
}

/**
 * 规范化 OpenAI 兼容接口的 Base URL，强制 HTTPS 或精确回环 HTTP，禁止凭据/query/fragment。
 * @param {unknown} rawUrl
 * @returns {{ ok: true; normalizedBaseUrl: string } | { ok: false; error: string }}
 */
export function normalizeApiBaseUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    return { ok: false, error: "Base URL 不能为空" };
  }
  let url;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: "Base URL 格式无效" };
  }
  if (url.username || url.password) {
    return { ok: false, error: "Base URL 不能包含用户名或密码" };
  }
  if (url.search || url.hash) {
    return { ok: false, error: "Base URL 不能包含查询参数或片段（#）" };
  }
  if (url.protocol === "http:") {
    if (!isLoopbackHostname(url.hostname)) {
      return { ok: false, error: "非本机地址必须使用 HTTPS；HTTP 仅允许 localhost / 127.0.0.1 / [::1]" };
    }
  } else if (url.protocol !== "https:") {
    return { ok: false, error: "Base URL 仅支持 HTTPS（或本机回环 HTTP）" };
  }
  const cleanPath = url.pathname.replace(/\/+$/, "");
  const normalizedBaseUrl = cleanPath ? `${url.origin}${cleanPath}` : url.origin;
  return { ok: true, normalizedBaseUrl };
}

/**
 * 规范化绑定作用域中的远端 origin。
 * @param {unknown} rawOrigin
 * @returns {{ ok: true; origin: string } | { ok: false; error: string }}
 */
export function normalizeScopeOrigin(rawOrigin) {
  if (typeof rawOrigin !== "string" || !rawOrigin.trim()) {
    return { ok: false, error: "远端来源 origin 不能为空" };
  }
  let url;
  try {
    url = new URL(rawOrigin.trim());
  } catch {
    return { ok: false, error: "远端来源 origin 格式无效" };
  }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    return { ok: false, error: "远端来源必须是纯 origin，不能包含路径、凭据、查询参数或片段" };
  }
  if (url.protocol === "http:") {
    if (!isLoopbackHostname(url.hostname)) {
      return { ok: false, error: "非本机远端来源必须使用 HTTPS" };
    }
  } else if (url.protocol !== "https:") {
    return { ok: false, error: "远端来源只支持 HTTPS（或本机回环 HTTP）" };
  }
  return { ok: true, origin: url.origin };
}

/**
 * 校验并规范化绑定作用域。
 * @param {unknown} scope
 * @returns {{ mode: "local"; stateKey: string; workerInstanceId: string } | { mode: "remote"; origin: string; workerInstanceId: string }}
 */
export function normalizeBindingScope(scope) {
  if (!scope || typeof scope !== "object" || Array.isArray(scope)) {
    throw new Error("绑定作用域无效");
  }
  const record = /** @type {Record<string, unknown>} */ (scope);
  const workerInstanceId = typeof record.workerInstanceId === "string" ? record.workerInstanceId.trim() : "";
  if (!workerInstanceId) throw new Error("绑定作用域缺少 workerInstanceId");
  if (record.mode === "local") {
    const stateKey = typeof record.stateKey === "string" ? record.stateKey.trim() : "";
    if (!stateKey) throw new Error("本地绑定作用域缺少 stateKey");
    return { mode: "local", stateKey, workerInstanceId };
  }
  if (record.mode === "remote") {
    const normalized = normalizeScopeOrigin(record.origin);
    if (!normalized.ok) throw new Error(normalized.error);
    return { mode: "remote", origin: normalized.origin, workerInstanceId };
  }
  throw new Error("绑定作用域 mode 只能是 local 或 remote");
}

/**
 * 构造 Profile 配置指纹规范化载荷（显式排除 name、models、enabled、version）。
 * @param {{ profileId: string; normalizedBaseUrl: string; protocol: string; authMode: string; envVarName?: string | null }} input
 * @returns {string}
 */
export function canonicalProfileConfigPayload(input) {
  const profileId = String(input.profileId ?? "");
  const normalizedBaseUrl = String(input.normalizedBaseUrl ?? "");
  const protocol = String(input.protocol ?? "");
  const authMode = String(input.authMode ?? "");
  const envVarName = authMode === "env" && typeof input.envVarName === "string" && input.envVarName.trim()
    ? input.envVarName.trim()
    : null;
  return JSON.stringify({
    authMode,
    envVarName,
    normalizedBaseUrl,
    profileId,
    protocol,
  });
}

/**
 * 计算 Profile 配置指纹（SHA-256 hex）。
 * @param {{ profileId: string; normalizedBaseUrl: string; protocol: string; authMode: string; envVarName?: string | null }} input
 * @returns {string}
 */
export function computeConfigFingerprint(input) {
  return sha256HexSync(canonicalProfileConfigPayload(input));
}

/**
 * 构造本机绑定指纹规范化载荷。
 * @param {{ profileId: string; scope: unknown; configFingerprint: string; normalizedBaseUrl: string; protocol: string; authMode: string; envVarName?: string | null }} input
 * @returns {string}
 */
export function canonicalBindingPayload(input) {
  const scope = normalizeBindingScope(input.scope);
  const authMode = String(input.authMode ?? "");
  const envVarName = authMode === "env" && typeof input.envVarName === "string" && input.envVarName.trim()
    ? input.envVarName.trim()
    : null;
  return JSON.stringify({
    authMode,
    configFingerprint: String(input.configFingerprint ?? ""),
    envVarName,
    normalizedBaseUrl: String(input.normalizedBaseUrl ?? ""),
    profileId: String(input.profileId ?? ""),
    protocol: String(input.protocol ?? ""),
    scope,
  });
}

/**
 * 计算本机绑定指纹（SHA-256 hex）。
 * @param {{ profileId: string; scope: unknown; configFingerprint: string; normalizedBaseUrl: string; protocol: string; authMode: string; envVarName?: string | null }} input
 * @returns {string}
 */
export function computeBindingFingerprint(input) {
  return sha256HexSync(canonicalBindingPayload(input));
}

const TOKEN_COUNT_KEYS = new Set([
  "inputtokens",
  "outputtokens",
  "totaltokens",
  "prompttokens",
  "completiontokens",
  "maxoutputtokens",
  "maxtokens",
  "cachedtokens",
  "reasoningtokens",
]);

/**
 * 判断对象键名是否为秘密字段名（不检查、不回显其值）。
 * @param {string} key
 * @returns {boolean}
 */
export function isSecretFieldKey(key) {
  const raw = String(key ?? "");
  const compact = raw.replace(/[-_\s]/g, "").toLowerCase();
  if (!compact || compact === "envvarname" || TOKEN_COUNT_KEYS.has(compact)) return false;
  if (compact === "key" || compact === "token") return true;
  return (
    compact.includes("apikey")
    || compact.includes("secret")
    || compact.includes("password")
    || compact.includes("passwd")
    || compact.includes("authorization")
    || compact.includes("credential")
    || compact.includes("privatekey")
    || compact.includes("accesskey")
    || compact.includes("bearer")
    || /(?:^|[-_A-Z])token$/i.test(raw)
    || /key$/i.test(compact) && compact !== "statekey" && compact !== "idempotencykey" && compact !== "key"
  );
}

/**
 * 递归查找载荷中出现的秘密字段路径（只返回字段路径，绝不返回字段值）。
 * @param {unknown} value
 * @param {string} [prefix]
 * @param {string[]} [found]
 * @returns {string[]}
 */
export function findSecretFieldPaths(value, prefix = "", found = []) {
  if (value === null || typeof value !== "object") return found;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      findSecretFieldPaths(value[i], `${prefix}[${i}]`, found);
    }
    return found;
  }
  for (const [key, child] of Object.entries(/** @type {Record<string, unknown>} */ (value))) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (isSecretFieldKey(key)) {
      found.push(path);
    } else {
      findSecretFieldPaths(child, path, found);
    }
  }
  return found;
}

const API_ERROR_SECRET_PATTERNS = [
  [/((?:proxy[-_])?authorization\s*[:=]\s*)(?:bearer|basic|digest|token|apikey)?\s*[^\s,;"]+/gi, "$1[已脱敏]"],
  [/\b(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[已脱敏]"],
  [/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[已脱敏]"],
  [/\bgh[pousr]_[A-Za-z0-9]{12,}\b/g, "[已脱敏]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[已脱敏]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[已脱敏]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[已脱敏]"],
  [/(https?:\/\/)([^/@\s]+@)/gi, "$1[已脱敏]@"],
  [/([?&](?:api[-_]?key|key|token|secret|auth|password|signature|sig)=)[^&\s#]+/gi, "$1[已脱敏]"],
];

/**
 * 脱敏 API 错误消息，剥离已知密钥、Bearer、sk-...、URL userinfo 与查询参数中的凭据。
 * @param {unknown} message
 * @param {string[]} [secrets]
 * @returns {string}
 */
export function sanitizeApiErrorMessage(message, secrets = []) {
  let text = String(message ?? "");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) {
      text = text.split(secret).join("[已脱敏]");
    }
  }
  for (const [pattern, replacement] of API_ERROR_SECRET_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  if (text.length > 500) {
    return `${text.slice(0, 500)}…`;
  }
  return text;
}
