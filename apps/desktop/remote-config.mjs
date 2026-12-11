// 桌面 local/remote 配置与安全策略（纯 Node，不依赖 Electron）。
// main.mjs 负责实际接线；这里集中可单测的解析、校验与合并写入逻辑。
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export class DesktopConfigError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "DesktopConfigError";
    this.code = code;
  }
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const LOCAL_PAGE_NAMES = new Set(["start.html", "error.html", "island.html"]);
const SECRET_KEY_PATTERN = /token|secret|password|passwd|credential|api[-_]?key/i;

/** 仅接受 localhost/127.0.0.1/[::1] 三种精确回环主机名。 */
export function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.has(String(hostname).toLowerCase());
}

/**
 * 规范化远端来源：只允许纯 origin，生产 HTTPS；HTTP 仅在显式开关且精确回环时允许。
 * @returns {string} 规范化后的 origin
 */
export function normalizeOrigin(value, { allowLoopbackHttp = false } = {}) {
  if (typeof value !== "string" || !value.trim()) {
    throw new DesktopConfigError("REMOTE_ORIGIN_MISSING", "远端模式缺少 remoteOrigin 配置。");
  }
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw new DesktopConfigError("REMOTE_ORIGIN_INVALID", "远端来源不是合法的 URL。");
  }
  if (url.username || url.password) {
    throw new DesktopConfigError("REMOTE_ORIGIN_INVALID", "远端来源不能包含用户名或密码。");
  }
  if (url.pathname !== "/" || url.search || url.hash) {
    throw new DesktopConfigError("REMOTE_ORIGIN_INVALID", "远端来源必须是纯 origin，不能带路径、查询串或片段。");
  }
  if (url.protocol === "http:") {
    if (!allowLoopbackHttp || !isLoopbackHost(url.hostname)) {
      throw new DesktopConfigError("REMOTE_ORIGIN_INSECURE", "远端来源必须使用 HTTPS；HTTP 仅限显式开启的 loopback 测试。");
    }
  } else if (url.protocol !== "https:") {
    throw new DesktopConfigError("REMOTE_ORIGIN_INSECURE", "远端来源只支持 HTTPS。");
  }
  return url.origin;
}

/** 读取 settings 对象（不是文件），返回模式与远端来源；缺 mode 兼容 local。 */
export function parseDesktopSettings(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new DesktopConfigError("SETTINGS_INVALID", "settings.json 不是有效的配置对象。");
  }
  const mode = value.mode === undefined ? "local" : value.mode;
  if (mode !== "local" && mode !== "remote") {
    throw new DesktopConfigError("SETTINGS_MODE_INVALID", "settings.json 的 mode 只能是 local 或 remote。");
  }
  const workspace = typeof value.workspace === "string" && value.workspace.trim() ? resolve(value.workspace) : null;
  const remoteOrigin = typeof value.remoteOrigin === "string" ? value.remoteOrigin.trim() : null;
  return { mode, workspace, remoteOrigin, legacySecretPaths: findLegacySecretPaths(value) };
}

/** 校验代理 URL（允许 http/https/socks5/socks5h；拒绝内嵌账号密码或非代理协议）。 */
export function validateProxyUrl(raw, label = "代理地址") {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") {
    throw new DesktopConfigError("SETTINGS_PROXY_INVALID", `${label}必须是字符串。`);
  }
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DesktopConfigError("SETTINGS_PROXY_INVALID", `${label}不是合法 URL（示例：http://127.0.0.1:7890）。`);
  }
  if (!["http:", "https:", "socks5:", "socks5h:"].includes(parsed.protocol)) {
    throw new DesktopConfigError("SETTINGS_PROXY_INVALID", `${label}只支持 http/https/socks5/socks5h 协议。`);
  }
  if (parsed.username || parsed.password) {
    throw new DesktopConfigError("SETTINGS_PROXY_INVALID", `${label}不得包含用户名或密码，请使用无内嵌凭据的本地代理地址。`);
  }
  return trimmed;
}

/** 解析桌面保活、自启与可选网络代理偏好；未设置代理字段时保持原返回键名兼容现有契约。 */
export function parseDesktopPreferences(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { minimizeToTray: true, autoStart: false, floatingIsland: true };
  }
  const prefs = {
    minimizeToTray: typeof value.minimizeToTray === "boolean" ? value.minimizeToTray : true,
    autoStart: typeof value.autoStart === "boolean" ? value.autoStart : false,
    floatingIsland: typeof value.floatingIsland === "boolean" ? value.floatingIsland : true,
  };
  if (typeof value.httpProxy === "string" && value.httpProxy.trim()) prefs.httpProxy = value.httpProxy.trim();
  if (typeof value.httpsProxy === "string" && value.httpsProxy.trim()) prefs.httpsProxy = value.httpsProxy.trim();
  if (typeof value.noProxy === "string" && value.noProxy.trim()) prefs.noProxy = value.noProxy.trim();
  return prefs;
}

/** 找出遗留秘密字段的键路径（不读取、不输出值）；数组与对象任意交错都递归。 */
export function findLegacySecretPaths(value, prefix = "", found = []) {
  if (value === null || typeof value !== "object") return found;
  if (Array.isArray(value)) {
    value.forEach((child, index) => {
      findLegacySecretPaths(child, `${prefix}[${index}]`, found);
    });
    return found;
  }
  for (const [key, child] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (SECRET_KEY_PATTERN.test(key)) found.push(path);
    else findLegacySecretPaths(child, path, found);
  }
  return found;
}

/** 解析远端模式配置；ASTER_REMOTE_ORIGIN 只能覆盖来源，不能改变 mode。 */
export function resolveRemoteOrigin(settings, env = {}, { allowLoopbackHttp = false } = {}) {
  const candidate = typeof env.ASTER_REMOTE_ORIGIN === "string" && env.ASTER_REMOTE_ORIGIN.trim()
    ? env.ASTER_REMOTE_ORIGIN
    : settings.remoteOrigin;
  return normalizeOrigin(candidate, { allowLoopbackHttp });
}

/** HTTP 健康检查地址。 */
export function healthUrl(origin) {
  return `${origin}/api/health`;
}

/** 由 HTTP(S) 来源派生 daemon 的 WebSocket 地址。 */
export function daemonUrl(origin) {
  const url = new URL(origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/api/daemon/connect";
  return url.toString();
}

/** 审批/导航用的精确同源判断。 */
export function isSameOrigin(value, expectedOrigin) {
  if (!expectedOrigin) return false;
  try {
    return new URL(value).origin === expectedOrigin;
  } catch {
    return false;
  }
}

/** 只允许桌面自己的启动/错误页，避免泛放 file:。错误页允许携带本端生成的提示查询串。 */
export function isAllowedLocalPage(value, allowedDirectory) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "file:") return false;
  if (url.hash) return false;
  const clean = new URL(url);
  clean.search = "";
  const file = resolve(fileURLToPath(clean));
  if (dirname(file) !== resolve(allowedDirectory)) return false;
  const name = file.split(/[\\/]/).pop();
  if (!LOCAL_PAGE_NAMES.has(name)) return false;
  if (url.search && name !== "error.html") return false;
  return true;
}

/** 页面是否可以留在当前窗口：固定来源，或桌面自己的本地启动/错误页。 */
export function isTrustedPage(value, expectedOrigin, allowedDirectory) {
  return isSameOrigin(value, expectedOrigin) || isAllowedLocalPage(value, allowedDirectory);
}

/** 校验 daemon token：只接受进程环境传入、长度 >= 32 且非 dev-token。 */
export function requireDaemonToken(value) {
  if (typeof value !== "string" || value.length < 32 || value === "dev-token") {
    throw new DesktopConfigError("REMOTE_TOKEN_MISSING", "未配置有效的远端执行端密钥。请通过本机环境变量 ASTER_REMOTE_DAEMON_TOKEN 提供后重试。");
  }
  return value;
}

/** IPC 发送方策略：当前窗口 + 主 frame + 未销毁 + 精确 origin。 */
export function isTrustedSender({ senderIsWindow, frameIsMainFrame, frameDestroyed, frameUrl, expectedOrigin }) {
  if (!senderIsWindow || !frameIsMainFrame || frameDestroyed) return false;
  return isSameOrigin(frameUrl, expectedOrigin);
}

function readSettingsObject(settingsPath) {
  if (!existsSync(settingsPath)) return {};
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
  } catch {
    throw new DesktopConfigError("SETTINGS_INVALID", "settings.json 无法解析，未做任何写入。");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new DesktopConfigError("SETTINGS_INVALID", "settings.json 不是有效的配置对象。");
  }
  return parsed;
}

/**
 * 读-改-写 workspace，保留未知非秘密字段；临时文件 + rename，失败不改变原文件。
 * 发现遗留秘密字段时拒绝写回，避免把秘密再次保存。
 */
export function writeWorkspaceSetting(settingsPath, workspace) {
  const current = readSettingsObject(settingsPath);
  const secrets = findLegacySecretPaths(current);
  if (secrets.length > 0) {
    throw new DesktopConfigError(
      "SETTINGS_LEGACY_SECRETS",
      `settings.json 含有不支持的秘密字段（${secrets.join("、")}）。为避免再次保存秘密，已停止写回；请人工清理并轮换相关密钥。`,
    );
  }
  const next = { ...current, workspace: resolve(workspace) };
  const temporary = `${settingsPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, settingsPath);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* 临时文件可能未创建。 */ }
    throw new DesktopConfigError("SETTINGS_WRITE_FAILED", `无法写入 settings.json：${error.code ?? "未知错误"}。原配置未改变。`);
  }
  return next;
}

/**
 * 原子写入桌面保活与自启偏好，保留已有字段并在发现遗留秘密字段时拒绝写回。
 */
export function writeDesktopPreferences(settingsPath, patch) {
  const current = readSettingsObject(settingsPath);
  const secrets = findLegacySecretPaths(current);
  if (secrets.length > 0) {
    throw new DesktopConfigError(
      "SETTINGS_LEGACY_SECRETS",
      `settings.json 含有不支持的秘密字段（${secrets.join("、")}）。为避免再次保存秘密，已停止写回；请人工清理并轮换相关密钥。`,
    );
  }
  const currentPrefs = parseDesktopPreferences(current);
  const nextPrefs = {
    minimizeToTray: typeof patch?.minimizeToTray === "boolean" ? patch.minimizeToTray : currentPrefs.minimizeToTray,
    autoStart: typeof patch?.autoStart === "boolean" ? patch.autoStart : currentPrefs.autoStart,
    floatingIsland: typeof patch?.floatingIsland === "boolean" ? patch.floatingIsland : currentPrefs.floatingIsland,
  };
  const nextHttpProxy = patch?.httpProxy !== undefined
    ? validateProxyUrl(patch.httpProxy, "HTTP 代理")
    : (currentPrefs.httpProxy ?? "");
  const nextHttpsProxy = patch?.httpsProxy !== undefined
    ? validateProxyUrl(patch.httpsProxy, "HTTPS 代理")
    : (currentPrefs.httpsProxy ?? "");
  let nextNoProxy = currentPrefs.noProxy ?? "";
  if (patch?.noProxy !== undefined) {
    if (typeof patch.noProxy !== "string" || /[\r\n\0]/.test(patch.noProxy) || patch.noProxy.trim().length > 500) {
      throw new DesktopConfigError("SETTINGS_PROXY_INVALID", "NO_PROXY 格式无效或过长（最多 500 字符）。");
    }
    nextNoProxy = patch.noProxy.trim();
  }
  if (nextHttpProxy) nextPrefs.httpProxy = nextHttpProxy;
  if (nextHttpsProxy) nextPrefs.httpsProxy = nextHttpsProxy;
  if (nextNoProxy) nextPrefs.noProxy = nextNoProxy;

  const next = {
    ...current,
    minimizeToTray: nextPrefs.minimizeToTray,
    autoStart: nextPrefs.autoStart,
    floatingIsland: nextPrefs.floatingIsland,
  };
  if (nextHttpProxy) next.httpProxy = nextHttpProxy;
  else delete next.httpProxy;
  if (nextHttpsProxy) next.httpsProxy = nextHttpsProxy;
  else delete next.httpsProxy;
  if (nextNoProxy) next.noProxy = nextNoProxy;
  else delete next.noProxy;

  const temporary = `${settingsPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, settingsPath);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* 临时文件可能未创建。 */ }
    throw new DesktopConfigError("SETTINGS_WRITE_FAILED", `无法写入 settings.json：${error.code ?? "未知错误"}。原配置未改变。`);
  }
  return nextPrefs;
}

/** 读取有限大小的响应体，防止远端用超大 body 拖垮桌面进程。 */
export async function readLimitedBody(response, limit = 64 * 1024) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      try { await reader.cancel(); } catch { /* 已断开。 */ }
      throw new DesktopConfigError("REMOTE_HEALTH_TOO_LARGE", "远端健康检查响应过大。");
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(merged);
}

/**
 * 固定来源、无凭据、不跟随重定向、有时限的健康预检。
 * 错误信息只包含本端生成的描述，不回显远端 body 或不可信错误串。
 */
export async function preflightRemote(origin, { contract, timeoutMs = 5000, fetchImpl = fetch } = {}) {
  if (!contract?.validateHealthPayload) throw new DesktopConfigError("HEALTH_CONTRACT_MISSING", "桌面缺少健康协议合同。");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response;
    try {
      response = await fetchImpl(healthUrl(origin), {
        method: "GET",
        redirect: "manual",
        credentials: "omit",
        cache: "no-store",
        headers: { accept: "application/json" },
        signal: controller.signal,
      });
    } catch (error) {
      if (error?.name === "AbortError") {
        throw new DesktopConfigError("REMOTE_HEALTH_TIMEOUT", "远端服务健康检查超时，请检查网络后重试。");
      }
      throw new DesktopConfigError("REMOTE_HEALTH_UNAVAILABLE", "无法连接远端服务，请检查网络后重试。");
    }
    if (response.status !== 200) {
      throw new DesktopConfigError("REMOTE_HEALTH_STATUS", `远端健康检查返回 HTTP ${response.status}。`);
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (!/^application\/json\b/i.test(contentType)) {
      throw new DesktopConfigError("REMOTE_HEALTH_INVALID", "远端健康检查未返回 JSON，可能不是 Asterisk 服务。");
    }
    let payload;
    try {
      payload = JSON.parse(await readLimitedBody(response));
    } catch (error) {
      if (error instanceof DesktopConfigError) throw error;
      throw new DesktopConfigError("REMOTE_HEALTH_INVALID", "远端健康检查返回了无效 JSON。");
    }
    const verdict = contract.validateHealthPayload(payload);
    if (!verdict.ok) {
      throw new DesktopConfigError("REMOTE_INCOMPATIBLE", "远端服务版本过旧或缺少所需能力，请先升级远端后再连接。");
    }
    return payload;
  } finally {
    clearTimeout(timer);
  }
}
