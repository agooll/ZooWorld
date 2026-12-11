import { Cloud, FolderOpen, Monitor, RotateCw } from "lucide-react";
import { useState } from "react";

interface DesktopControlsProps {
  desktop?: DesktopInfo | null;
}

export function DesktopControls({ desktop }: DesktopControlsProps) {
  const bridge = typeof window === "undefined" ? undefined : window.asterDesktop;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!bridge || !desktop) return null;
  const remote = desktop?.mode === "remote";
  const host = desktop?.origin ? (() => { try { return new URL(desktop.origin!).host; } catch { return desktop.origin!; } })() : "";
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true); setError("");
    try { await action(); } catch { setError("操作未完成，请重试或使用窗口菜单。"); }
    finally { setBusy(false); }
  };
  return <section className="desktop-controls" aria-label="桌面版设置">
    <div className="desktop-mode">
      {remote ? <Cloud size={15} /> : <Monitor size={15} />}
      <span>{remote ? `远端桌面${host ? ` · ${host}` : ""}` : "桌面本地版"}</span>
      <small>v{desktop?.version || ""}</small>
    </div>
    {remote ? (
      <p className="desktop-note">本机工作目录与重启请使用窗口菜单；远端页面不能操作本机目录或设置。</p>
    ) : (
      <div className="desktop-actions">
        <button type="button" disabled={busy} onClick={() => void run(() => bridge.chooseWorkspace())}><FolderOpen size={15} />工作目录</button>
        <button type="button" disabled={busy} onClick={() => void run(() => bridge.restart())} aria-label="重启本地服务" title="重启本地服务"><RotateCw size={15} /></button>
      </div>
    )}
    {error && <p role="alert">{error}</p>}
  </section>;
}
