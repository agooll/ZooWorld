import { FolderOpen, Globe, Laptop, Monitor, Power, RefreshCw, RotateCw, Sparkles, UserRound } from "lucide-react";
import type { DaemonStatus, EngineInfo } from "../../shared/types";
import { SourceBadge } from "../SourceBadge";
import { SettingRow, SettingsGroup, SettingsLead, SettingsRows, SettingsSwitch } from "./SettingsPrimitives";

function modeLabel(desktop?: DesktopInfo | null): string {
  if (!desktop) return "网页端";
  return desktop.mode === "remote" ? "远端桌面" : "桌面本地版";
}

export function SettingsComputerTab({
  desktop,
  daemon,
  engine,
  desktopPrefs,
  desktopPrefsBusy,
  onUpdateDesktopPref,
  onOpenOnboarding,
}: {
  desktop?: DesktopInfo | null;
  daemon: DaemonStatus;
  engine: EngineInfo;
  desktopPrefs: DesktopPreferences | null;
  desktopPrefsBusy: boolean;
  onUpdateDesktopPref: (patch: Partial<DesktopPreferences>) => void;
  onOpenOnboarding?: () => void;
}) {
  const bridge = typeof window !== "undefined" ? window.asterDesktop : undefined;
  const isLocalDesktop = desktop?.mode === "local";

  return (
    <>
      <SettingsLead>管理工作目录、本地服务与桌面启动选项。</SettingsLead>
      <SettingsGroup label="工作区与本地服务" anchor="desktop-control">
        <SettingsRows>
          <SettingRow icon={Laptop} tone={daemon.online ? "green" : "slate"} title="执行端状态" subtitle={engine.displayName}>
            <span className="settings-inline-status">
              <span className={`status-dot ${daemon.online ? "is-online" : "is-offline"}`} />
              {daemon.online ? "在线" : "离线"}
            </span>
          </SettingRow>
          <SettingRow
            icon={FolderOpen}
            tone="amber"
            title="默认工作目录"
            subtitle={<code>{desktop?.workspace || daemon.cwd || "由本地服务管理"}</code>}
          >
            {isLocalDesktop && bridge?.chooseWorkspace ? (
              <button type="button" className="settings-inline-button" onClick={() => void bridge.chooseWorkspace()}>
                更改目录
              </button>
            ) : (
              <span>{modeLabel(desktop)}</span>
            )}
          </SettingRow>
          {isLocalDesktop && bridge?.restart && (
            <SettingRow
              icon={RotateCw}
              tone="blue"
              title="本地服务"
              subtitle="修改网络代理或异常无响应时可重启本地服务"
            >
              <button type="button" className="settings-inline-button" onClick={() => void bridge.restart()}>
                <RotateCw size={13} /> 重启服务
              </button>
            </SettingRow>
          )}
        </SettingsRows>
      </SettingsGroup>

      {desktop && desktopPrefs && (
        <SettingsGroup label="启动与托盘">
          <SettingsRows>
            <SettingRow icon={Monitor} tone="teal" title="关闭窗口时最小化到托盘" subtitle="保持后台定时任务与本地服务继续运行">
              <SettingsSwitch
                label="关闭窗口时最小化到托盘"
                checked={desktopPrefs.minimizeToTray}
                disabled={desktopPrefsBusy}
                onChange={(next) => onUpdateDesktopPref({ minimizeToTray: next })}
              />
            </SettingRow>
            <SettingRow icon={Power} tone="violet" title="开机自动启动" subtitle="登录这台电脑后在后台自动启动 Zoo World">
              <SettingsSwitch
                label="开机自动启动"
                checked={desktopPrefs.autoStart}
                disabled={desktopPrefsBusy}
                onChange={(next) => onUpdateDesktopPref({ autoStart: next })}
              />
            </SettingRow>
            {isLocalDesktop && (
              <SettingRow
                icon={Sparkles}
                tone="blue"
                title="桌面灵动悬浮窗（Live Island）"
                subtitle="置顶显示后台任务脉冲，点击呼出极速指令框或拖入文件发送"
              >
                <div className="settings-inline-actions">
                  {bridge?.island?.toggle && (
                    <button type="button" className="settings-inline-button" onClick={() => void bridge.island?.toggle()}>
                      切换显示
                    </button>
                  )}
                  <SettingsSwitch
                    label="桌面灵动悬浮窗"
                    checked={desktopPrefs.floatingIsland !== false}
                    disabled={desktopPrefsBusy}
                    onChange={(next) => onUpdateDesktopPref({ floatingIsland: next })}
                  />
                </div>
              </SettingRow>
            )}
          </SettingsRows>
        </SettingsGroup>
      )}

      <SettingsGroup label="版本与引导" anchor="device-update">
        <SettingsRows>
          <SettingRow icon={RefreshCw} tone="slate" title="版本信息" subtitle="安装新版安装包即可完成升级">
            <span>{desktop ? `v${desktop.version}` : "网页端"}</span>
          </SettingRow>
          {onOpenOnboarding && (
            <SettingRow icon={Sparkles} tone="teal" title="快速上手向导" subtitle="重新检查环境、代理与默认工作区">
              <button type="button" className="settings-inline-button" onClick={onOpenOnboarding}>打开向导</button>
            </SettingRow>
          )}
        </SettingsRows>
      </SettingsGroup>
    </>
  );
}

export function SettingsAccessTab({
  desktop,
  daemon,
  origin,
  accessLabelText,
}: {
  desktop?: DesktopInfo | null;
  daemon: DaemonStatus;
  origin: string;
  accessLabelText: string;
}) {
  return (
    <>
      <SettingsLead>当前访问入口与连接状态信息。</SettingsLead>
      <SettingsGroup label="连接环境" anchor="device-access">
        <SettingsRows>
          <SettingRow icon={Monitor} tone="blue" title="访问方式"><span>{modeLabel(desktop)}</span></SettingRow>
          <SettingRow icon={UserRound} tone="teal" title="服务来源"><SourceBadge desktop={desktop} daemon={daemon} /></SettingRow>
          <SettingRow icon={Globe} tone="violet" title="访问地址"><code>{origin || "无法读取"}</code></SettingRow>
          <SettingRow icon={Laptop} tone="slate" title="网络类型"><span>{accessLabelText}</span></SettingRow>
        </SettingsRows>
      </SettingsGroup>
    </>
  );
}
