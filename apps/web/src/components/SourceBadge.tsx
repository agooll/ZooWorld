import { Cloud, Monitor, Server } from "lucide-react";
import type { DaemonStatus } from "../shared/types";

interface SourceBadgeProps {
  desktop?: DesktopInfo | null;
  daemon?: DaemonStatus;
  floating?: boolean;
}

function hostOf(origin: string | undefined): string {
  if (!origin) return "";
  try { return new URL(origin).host; } catch { return origin; }
}

/**
 * 常驻来源标识：远端显示 host，普通浏览器使用中性的“服务来源”，
 * 执行端在线/离线单独显示，避免暗示电脑关机后仍可使用本机工具。
 */
export function SourceBadge({ desktop, daemon, floating = false }: SourceBadgeProps) {
  const remote = desktop?.mode === "remote";
  const localDesktop = desktop?.mode === "local";
  const host = remote ? hostOf(desktop?.origin) : localDesktop ? "" : (typeof location === "undefined" ? "" : location.host);
  const label = remote ? "远端" : localDesktop ? "本地" : "服务来源";
  const Icon = remote ? Cloud : localDesktop ? Monitor : Server;
  return (
    <div className={`source-badge ${floating ? "is-floating" : ""}`} data-mode={remote ? "remote" : localDesktop ? "local" : "browser"}
      title={remote ? "页面与任务状态来自远端服务；本机执行端负责运行工具。" : localDesktop ? "页面、历史与执行端都在本机。" : "页面来自当前服务；执行端是否在线见右侧状态。"}>
      <span className="source-mode"><Icon size={13} /><span>{label}</span></span>
      {host && <span className="source-host">{host}</span>}
      {daemon && (
        <span className="source-daemon" data-online={daemon.online ? "true" : "false"}>
          <i className={`status-dot ${daemon.online ? "is-online" : "is-offline"}`} />
          <span>执行端{daemon.online ? "在线" : "离线"}</span>
        </span>
      )}
    </div>
  );
}
