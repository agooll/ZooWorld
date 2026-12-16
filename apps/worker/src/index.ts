import { PersonalAgentDO } from "./personal-agent.ts";
import { authorize, authorizeDaemon, buildSessionCookieHeader, localDevelopment, session, validOrigin } from "./auth.ts";
import { HEALTH_CAPABILITIES, HEALTH_PROTOCOL_VERSION } from "../../../packages/protocol/src/index.ts";

export interface Env {
  PERSONAL_AGENT: DurableObjectNamespace<PersonalAgentDO>;
  DAEMON_TOKEN?: string;
  USER_TOKEN?: string;
  ALLOW_LOCAL_DEV?: string;
  DEFAULT_APPROVAL_MODE?: string;
  ROUTINE_ALLOWED_ORIGINS?: string;
  ASSETS?: Fetcher;
}

export { PersonalAgentDO };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      if (!validOrigin(request, env)) return Response.json({ error: "不允许的请求来源" }, { status: 403 });
      if (url.pathname === "/api/session") return session(request, env);
      if (url.pathname === "/api/mobile/pair/exchange" && request.method === "POST") {
        const headers = new Headers(request.headers);
        headers.delete("x-aster-auth");
        headers.set("x-aster-auth", "pair_exchange");
        const verifyRes = await env.PERSONAL_AGENT.get(env.PERSONAL_AGENT.idFromName("default")).fetch(new Request(request, { headers }));
        if (!verifyRes.ok) return verifyRes;
        const cookieHeader = await buildSessionCookieHeader(request, env);
        const resHeaders = new Headers({ "cache-control": "no-store" });
        if (cookieHeader) resHeaders.set("set-cookie", cookieHeader);
        return Response.json({ ok: true, localDev: !cookieHeader && localDevelopment(request, env) }, { headers: resHeaders });
      }
      if (url.pathname === "/api/daemon/connect") {
        if (!localDevelopment(request, env) && (!env.DAEMON_TOKEN || env.DAEMON_TOKEN === "dev-token" || env.DAEMON_TOKEN.length < 32)) {
          return Response.json({ error: "请配置生产 daemon 密钥" }, { status: 503 });
        }
      } else if (url.pathname !== "/api/health") {
        // P1：附件下载允许 Web 用户或已认证 daemon；daemon 只走附件路由，
        // 轮次与附件归属由 DO 继续校验，内部标记在入口处清掉外部伪造值。
        const attachmentGet = request.method === "GET" && /^\/api\/attachments\/[^/]+$/.test(url.pathname);
        const webhookPost = /^\/api\/webhooks\/(telegram|feishu|dingtalk|wecom)\/[^/]+$/.test(url.pathname)
          && (request.method === "POST" || (request.method === "GET" && url.pathname.startsWith("/api/webhooks/wecom/")));
        const headers = new Headers(request.headers);
        headers.delete("x-aster-auth");
        headers.delete("x-aster-turn-id");
        headers.delete("x-aster-daemon-id");
        const delivery = url.pathname === "/api/documents/deliver" && request.method === "POST";
        if (!delivery && await authorize(request, env)) {
          headers.set("x-aster-auth", "user");
        } else if ((delivery || attachmentGet) && await authorizeDaemon(request, env)) {
          headers.set("x-aster-auth", "daemon");
          const turnId = request.headers.get("x-aster-turn-id")?.trim();
          const daemonId = request.headers.get("x-aster-daemon-id")?.trim();
          if (turnId) headers.set("x-aster-turn-id", turnId);
          if (daemonId) headers.set("x-aster-daemon-id", daemonId);
        } else if (webhookPost) {
          headers.set("x-aster-auth", "webhook");
        } else {
          return Response.json({ error: "请先登录 Zoo World" }, { status: 401, headers: { "cache-control": "no-store" } });
        }
        return env.PERSONAL_AGENT.get(env.PERSONAL_AGENT.idFromName("default")).fetch(new Request(request, { headers }));
      }
    }
    if (url.pathname === "/api/health") {
      return Response.json({
        ok: true,
        service: "aster",
        time: Date.now(),
        protocolVersion: HEALTH_PROTOCOL_VERSION,
        capabilities: [...HEALTH_CAPABILITIES],
      });
    }
    if (url.pathname === "/api/daemon/connect" || url.pathname.startsWith("/api/")) {
      const agent = env.PERSONAL_AGENT.get(env.PERSONAL_AGENT.idFromName("default"));
      return agent.fetch(request);
    }
    return env.ASSETS ? env.ASSETS.fetch(request) : new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
