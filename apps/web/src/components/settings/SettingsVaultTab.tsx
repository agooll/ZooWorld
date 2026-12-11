import { CircleAlert, KeyRound, ShieldCheck } from "lucide-react";
import type { ApiProfileInfo } from "../../shared/types";
import { SettingRow, SettingsGroup, SettingsLead, SettingsRows } from "./SettingsPrimitives";

export interface SettingsVaultTabProps {
  keychainAllowed: boolean;
  keychainState: DesktopApiKeysState | null;
  keychainError: string;
  profiles: ApiProfileInfo[];
}

export function SettingsVaultTab({
  keychainAllowed,
  keychainState,
  keychainError,
  profiles,
}: SettingsVaultTabProps) {
  const configuredCount = keychainState
    ? Object.values(keychainState.statusByProfile).filter((entry) => entry.configured).length
    : 0;

  return (
    <>
      <SettingsLead>API 密钥加密保存在本机系统保险箱或环境变量中，可在「AI 提供方」录入或清除。</SettingsLead>

      <SettingsGroup label="系统保险箱" anchor="vault-status">
        {keychainAllowed ? (
          <SettingsRows>
            <SettingRow icon={ShieldCheck} tone={keychainState?.available ? "green" : "amber"} title="系统保险箱状态">
              <span>{keychainState ? (keychainState.available ? "可用" : "不可用") : "检查中…"}</span>
            </SettingRow>
            <SettingRow
              icon={KeyRound}
              tone="teal"
              title="已保存密钥"
              message={
                keychainError
                  ? <p className="settings-error" role="alert" style={{ margin: 0 }}><CircleAlert size={15} /><span>{keychainError}</span></p>
                  : undefined
              }
            >
              <span>{keychainState ? `${configuredCount} 个接口` : "—"}</span>
            </SettingRow>
            {keychainState?.unavailableReason && (
              <SettingRow icon={CircleAlert} tone="amber" title="不可用原因">
                <span>{keychainState.unavailableReason}</span>
              </SettingRow>
            )}
          </SettingsRows>
        ) : (
          <section className="settings-card">
            <div className="settings-unimplemented">
              <span className="settings-pill">桌面端可用</span>
              <div>
                <strong>网页端无法读取本机保险箱</strong>
                <p>请打开桌面客户端保存密钥，或在「AI 提供方」改用环境变量方式授权。</p>
              </div>
            </div>
          </section>
        )}
      </SettingsGroup>

      <SettingsGroup label="各接口凭据方式">
        {profiles.length === 0 ? (
          <section className="settings-card">
            <p className="settings-muted" style={{ margin: 0 }}>还没有配置任何 API 接口。</p>
          </section>
        ) : (
          <SettingsRows>
            {profiles.map((profile) => (
              <SettingRow
                key={profile.id}
                icon={KeyRound}
                tone={profile.enabled ? "blue" : "slate"}
                title={profile.name}
                subtitle={<code>{profile.envVarName || profile.baseUrl}</code>}
              >
                <span className={`settings-pill ${profile.enabled ? "" : "is-warn"}`}>
                  {profile.authMode === "desktop_keychain" ? "系统保险箱" : profile.authMode === "env" ? "环境变量" : profile.authMode}
                  {profile.enabled ? "" : " · 已停用"}
                </span>
              </SettingRow>
            ))}
          </SettingsRows>
        )}
      </SettingsGroup>
    </>
  );
}
