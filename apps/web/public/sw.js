// Zoo World 轻量 PWA Service Worker（仅缓存静态外壳图标与清单，绝不缓存 /api/* 动态数据或凭据）
const SHELL_CACHE = "zoo-world-shell-v1";
const STATIC_ASSETS = [
  "/manifest.webmanifest",
  "/brand-icon.png",
  "/icon-192.png",
  "/icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then((cache) => cache.addAll(STATIC_ASSETS))
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== SHELL_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;

  // 静态图标与 manifest 走缓存优先，页面导航与构建产物始终走网络优先确保及时更新
  if (STATIC_ASSETS.includes(url.pathname)) {
    event.respondWith(
      caches.match(request).then((cached) => cached || fetch(request)),
    );
    return;
  }

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).catch(() => new Response(
        "<!doctype html><html lang='zh-CN'><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><title>Zoo World 离线</title><body style='font-family:system-ui;display:grid;place-items:center;min-height:100dvh;margin:0;background:#f7f8fa;color:#111827;padding:24px;text-align:center'><div><h2 style='margin:0 0 8px'>暂时无法连接 Zoo World</h2><p style='color:#475569;font-size:14px;margin:0 0 16px'>请确认电脑端服务正在运行且网络可访问。</p><button onclick='location.reload()' style='padding:10px 20px;border-radius:10px;border:0;background:#0f766e;color:#fff;font-size:15px'>重新连接</button></div></body></html>",
        { status: 503, headers: { "content-type": "text/html; charset=utf-8" } },
      )),
    );
  }
});
