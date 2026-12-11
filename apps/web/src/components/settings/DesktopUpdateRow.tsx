import { useEffect, useState } from "react";
import { Download, RefreshCw, RotateCw } from "lucide-react";
import { SettingRow } from "./SettingsPrimitives";

const labels: Record<DesktopUpdateState["phase"], string> = {
  idle: "自动检查 GitHub Releases", checking: "正在检查更新…", current: "已是最新版本",
  available: "发现新版本", downloading: "正在下载更新…", downloaded: "更新已下载，等待重启安装",
  installing: "正在安装更新…", error: "检查或下载失败", unsupported: "源码 / 免安装版请使用正式安装包升级",
};
export function DesktopUpdateRow({ desktop }: { desktop?: DesktopInfo | null }) {
  const updater = typeof window !== "undefined" ? window.asterDesktop?.updater : undefined;
  const [state, setState] = useState<DesktopUpdateState | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!updater || !desktop) return;
    let alive = true;
    const refresh = () => { void updater.status().then((s) => { if (alive) setState(s); }).catch(() => {}); };
    refresh();
    const timer = setInterval(refresh, 1200);
    return () => { alive = false; clearInterval(timer); };
  }, [updater, desktop]);
  async function run(action: "check" | "download" | "install") {
    if (!updater || pending) return;
    setPending(true); setError("");
    try { setState(await updater[action]()); } catch { setError("更新操作未完成，请稍后重试。"); }
    finally { setPending(false); }
  }
  const phase = state?.phase;
  const disabled = pending || !state?.installable || phase === "checking" || phase === "downloading" || phase === "installing";
  const local = desktop?.mode === "local";
  const subtitle = !desktop ? "网页端由服务部署更新" : phase
    ? `${labels[phase]}${state?.version ? ` · v${state.version}` : ""}${phase === "downloading" && state?.percent !== undefined ? ` · ${Math.round(state.percent)}%` : ""}`
    : "安装新版客户端后可自动检测更新";
  return (
    <SettingRow icon={RefreshCw} tone={phase === "available" || phase === "downloaded" ? "green" : "slate"} title="软件更新" subtitle={subtitle}
      message={error || state?.error ? <span role="status">{error || state?.error}</span> : undefined}>
      <div className="settings-inline-actions">
        <span>{desktop ? `v${desktop.version}` : "网页端"}</span>
        {desktop && updater && state?.installable && (
          phase === "available" && local ? <button type="button" className="settings-inline-button" disabled={disabled} onClick={() => void run("download")}><Download size={13} /> 下载更新</button>
          : phase === "downloaded" && local ? <button type="button" className="settings-inline-button" disabled={disabled} onClick={() => void run("install")}><RotateCw size={13} /> 重启更新</button>
          : <button type="button" className="settings-inline-button" disabled={disabled || phase === "downloaded"} onClick={() => void run("check")}><RefreshCw size={13} /> 检查更新</button>
        )}
        {desktop?.mode === "remote" && state?.installable && (phase === "available" || phase === "downloaded") && <span>请在系统托盘中更新</span>}
      </div>
    </SettingRow>
  );
}
