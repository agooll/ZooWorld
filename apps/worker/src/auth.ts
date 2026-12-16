export interface AuthEnv { USER_TOKEN?: string; DAEMON_TOKEN?: string; ALLOW_LOCAL_DEV?: string }

export function localDevelopment(request: Request, env: AuthEnv): boolean {
  return env.ALLOW_LOCAL_DEV === "true" && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(request.url).hostname);
}

async function key(secret: string) {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
const encode = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));

/**
 * 常量时间比较，避免按字节提前返回泄露密钥前缀。
 * 长度不同直接 false，不读取双方内容。
 */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return diff === 0;
}

export async function authorize(request: Request, env: AuthEnv): Promise<boolean> {
  if (localDevelopment(request, env)) return true;
  if (!env.USER_TOKEN || env.USER_TOKEN.length < 32) return false;
  if (request.headers.get("authorization") === `Bearer ${env.USER_TOKEN}`) return true;
  const cookie = request.headers.get("cookie")?.match(/(?:^|;\s*)aster_session=([^;]+)/)?.[1];
  if (!cookie) return false;
  try {
    const [expires, signature] = cookie.split(".");
    if (!expires || !signature || Number(expires) <= Date.now()) return false;
    return await crypto.subtle.verify("HMAC", await key(env.USER_TOKEN), Uint8Array.from(atob(signature), (c) => c.charCodeAt(0)), new TextEncoder().encode(expires));
  } catch { return false; }
}

/**
 * P1：daemon 下载附件时的凭据校验。只允许 GET /api/attachments/:id 使用，
 * 且不绕过附件路由自身的轮次与归属检查。生产环境 daemon 密钥必须足够长。
 */
export async function authorizeDaemon(request: Request, env: AuthEnv): Promise<boolean> {
  if (localDevelopment(request, env)) return true;
  if (!env.DAEMON_TOKEN || env.DAEMON_TOKEN.length < 32) return false;
  const header = request.headers.get("authorization") ?? "";
  if (!header.startsWith("Bearer ")) return false;
  return timingSafeEqual(header.slice("Bearer ".length), env.DAEMON_TOKEN);
}

export async function buildSessionCookieHeader(request: Request, env: AuthEnv): Promise<string | null> {
  if (!env.USER_TOKEN || env.USER_TOKEN.length < 32) return null;
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  const expires = String(Date.now() + 7 * 86400000);
  const signature = encode(await crypto.subtle.sign("HMAC", await key(env.USER_TOKEN), new TextEncoder().encode(expires)));
  return `aster_session=${expires}.${signature}; Path=/; HttpOnly; SameSite=Strict; Max-Age=604800${secure}`;
}

export async function session(request: Request, env: AuthEnv): Promise<Response> {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  if (request.method === "DELETE") return Response.json({ ok: true }, { headers: { "set-cookie": `aster_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}` } });
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  let token: unknown;
  try { token = (await request.json() as { token?: unknown }).token; } catch { return Response.json({ error: "无效登录请求" }, { status: 400 }); }
  if (!env.USER_TOKEN || env.USER_TOKEN.length < 32 || token !== env.USER_TOKEN) return Response.json({ error: "访问口令不正确或尚未配置" }, { status: 401 });
  const cookieHeader = await buildSessionCookieHeader(request, env);
  if (!cookieHeader) return Response.json({ error: "访问口令不正确或尚未配置" }, { status: 401 });
  return Response.json({ ok: true }, { headers: { "set-cookie": cookieHeader, "cache-control": "no-store" } });
}

export function validOrigin(request: Request, env: AuthEnv): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true; // CLI/daemon clients authenticate separately.
  if (origin === new URL(request.url).origin) return true;
  return localDevelopment(request, env) && ["http://localhost:5199", "http://127.0.0.1:5199"].includes(origin);
}
