import { installPerformanceMonitor } from "./shared/performance";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { applyAppearancePrefs, loadAppearancePrefs } from "./components/settingsPrefs";
import "./styles.css";

// 设置页保存的界面偏好要在首屏就生效，避免打开设置前一直用默认密度。
applyAppearancePrefs(loadAppearancePrefs());

if (new URLSearchParams(location.search).get("perf") === "1") {
  Object.assign(window, { zooPerf: installPerformanceMonitor() });
}

// 仅在 HTTP/HTTPS 非 Electron 桌面端注册轻量 PWA Service Worker（支持手机添加到主屏幕全屏运行）。
if (
  typeof window !== "undefined"
  && !window.asterDesktop
  && "serviceWorker" in navigator
  && (window.location.protocol === "https:" || window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1")
) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js").catch(() => undefined);
  });
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
