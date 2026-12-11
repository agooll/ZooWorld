import {
  Check,
  ChevronDown,
  CircleAlert,
  Copy,
  KeyRound,
  LoaderCircle,
  Pencil,
  Plus,
  Power,
  RefreshCw,
  Terminal,
  Trash2,
  type LucideIcon,
} from "lucide-react";
import type { AcpEngineInfo, ApiProfileInfo } from "../../shared/types";
import type { ProviderPreset } from "../providerCatalog";
import { buildAuthEnvGrantCommand, connectionCheckLabel, type ConnectionCheck } from "../settingsModel";
import { SettingRow, SettingsGroup, SettingsRows } from "./SettingsPrimitives";

function resolveKeychainChip(
  profile: ApiProfileInfo,
  keychainAllowed: boolean,
  keychainState: DesktopApiKeysState | null,
): { text: string; tone: string } {
  if (profile.authMode !== "desktop_keychain") {
    return { text: `环境变量 · ${profile.envVarName || "未指定"}`, tone: "is-muted" };
  }
  if (!keychainAllowed) return { text: "当前模式无法读写保险箱", tone: "is-warn" };
  const status = keychainState?.statusByProfile?.[profile.id];
  if (!(keychainState?.available ?? false)) return { text: "保险箱不可用", tone: "is-warn" };
  if (status?.needsReauth) return { text: "需重新保存密钥", tone: "is-warn" };
  if (status?.configured) return { text: "已存密钥", tone: "is-ok" };
  return { text: "未填密钥", tone: "is-warn" };
}

function ProfileStatusChips({
  profile,
  ready,
  keychainAllowed,
  keychainState,
  check,
}: {
  profile: ApiProfileInfo;
  ready: boolean;
  keychainAllowed: boolean;
  keychainState: DesktopApiKeysState | null;
  check: ConnectionCheck | undefined;
}) {
  const chips: Array<{ text: string; tone: string }> = [];
  if (!profile.enabled) chips.push({ text: "已停用", tone: "is-warn" });
  chips.push(resolveKeychainChip(profile, keychainAllowed, keychainState));
  if (!ready) chips.push({ text: "等待授权", tone: "is-warn" });
  const connection = connectionCheckLabel(check, profile, ready);
  chips.push({ text: connection.text, tone: connection.tone });

  return (
    <div className="api-profile-badges">
      {chips.map((chip) => (
        <span key={chip.text} className={`settings-pill ${chip.tone}`}>{chip.text}</span>
      ))}
    </div>
  );
}

function ProfileKeychainBox({
  profile,
  desktop,
  keychainAllowed,
  keychainState,
  keychainBusy,
  isEditingKey,
  keyValue,
  onChangeKeyValue,
  onStartEdit,
  onCancelEdit,
  onSaveKey,
  onRemoveKey,
}: {
  profile: ApiProfileInfo;
  desktop?: DesktopInfo | null;
  keychainAllowed: boolean;
  keychainState: DesktopApiKeysState | null;
  keychainBusy: boolean;
  isEditingKey: boolean;
  keyValue: string;
  onChangeKeyValue: (value: string) => void;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onSaveKey: () => void;
  onRemoveKey: () => void;
}) {
  if (!keychainAllowed) {
    return (
      <div className="api-auth-box">
        <p className="settings-warning" role="status">
          <CircleAlert size={15} />
          <span>
            {desktop?.mode === "remote"
              ? "当前为远端桌面，请点「编辑」改为环境变量方式并在执行机设置。"
              : "网页端不支持直接输入密钥，请在桌面端填写或改用环境变量。"}
          </span>
        </p>
      </div>
    );
  }

  const status = keychainState?.statusByProfile?.[profile.id];
  const available = keychainState?.available ?? false;

  return (
    <div className="api-auth-box">
      {!available && (
        <p className="settings-warning" role="status">
          <CircleAlert size={15} />
          <span>
            系统保险箱暂不可用{keychainState?.unavailableReason ? `：${keychainState.unavailableReason}` : ""}，请改用环境变量方式。
          </span>
        </p>
      )}
      {status?.error && <p className="settings-error">{status.error}</p>}
      {isEditingKey ? (
        <div className="api-key-entry">
          <input
            type="password"
            autoComplete="new-password"
            value={keyValue}
            disabled={keychainBusy || !available}
            onChange={(e) => onChangeKeyValue(e.target.value)}
            placeholder="粘贴密钥（保存后加密存储且不回显）"
            aria-label={`为 ${profile.name} 输入 API 密钥`}
          />
          <button
            type="button"
            className="settings-inline-button is-primary"
            disabled={keychainBusy || !available || !keyValue.trim()}
            onClick={onSaveKey}
          >
            {keychainBusy ? "保存中…" : "保存密钥"}
          </button>
          <button type="button" className="settings-inline-button" disabled={keychainBusy} onClick={onCancelEdit}>
            取消
          </button>
        </div>
      ) : (
        <div className="api-auth-actions">
          <span className="settings-muted">
            {status?.configured && !status.needsReauth ? "密钥已保存" : "尚未保存密钥"}
          </span>
          <button type="button" className="settings-inline-button" disabled={keychainBusy || !available} onClick={onStartEdit}>
            <KeyRound size={12} /> {status?.configured ? "替换密钥" : "输入密钥"}
          </button>
          {status?.configured && (
            <button type="button" className="settings-inline-button" disabled={keychainBusy} onClick={onRemoveKey}>
              清除密钥
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function ApiProfileCard({
  profile,
  desktop,
  accessOrigin,
  workerInstanceId,
  ready,
  keychainAllowed,
  keychainState,
  check,
  profileBusy,
  keychainBusy,
  isEditingKey,
  keyValue,
  copied,
  onChangeKeyValue,
  onStartEditKey,
  onCancelEditKey,
  onSaveKey,
  onRemoveKey,
  onCopyCommand,
  onPullModels,
  onTestConnection,
  onEditProfile,
  onToggleEnabled,
  onRemoveProfile,
}: {
  profile: ApiProfileInfo;
  desktop?: DesktopInfo | null;
  accessOrigin: string;
  workerInstanceId: string;
  ready: boolean;
  keychainAllowed: boolean;
  keychainState: DesktopApiKeysState | null;
  check: ConnectionCheck | undefined;
  profileBusy: boolean;
  keychainBusy: boolean;
  isEditingKey: boolean;
  keyValue: string;
  copied: boolean;
  onChangeKeyValue: (val: string) => void;
  onStartEditKey: () => void;
  onCancelEditKey: () => void;
  onSaveKey: () => void;
  onRemoveKey: () => void;
  onCopyCommand: (command: string) => void;
  onPullModels: () => void;
  onTestConnection: () => void;
  onEditProfile: () => void;
  onToggleEnabled: () => void;
  onRemoveProfile: () => void;
}) {
  const grantCommand = profile.authMode !== "desktop_keychain"
    ? buildAuthEnvGrantCommand({
        profileId: profile.id,
        origin: accessOrigin,
        workerInstanceId,
        baseUrl: profile.baseUrl,
        envVarName: profile.envVarName || "ASTER_LLM_KEY_DEFAULT",
      })
    : "";
  const showError = check?.state === "error" && check.fingerprint === profile.configFingerprint && Boolean(check.message);

  return (
    <article className={`api-profile-card ${!profile.enabled ? "is-disabled" : ""}`}>
      <header className="api-profile-head">
        <div>
          <strong>{profile.name}</strong>
          <code>{profile.baseUrl}</code>
        </div>
        <ProfileStatusChips
          profile={profile}
          ready={ready}
          keychainAllowed={keychainAllowed}
          keychainState={keychainState}
          check={check}
        />
      </header>

      <div className="api-profile-models">
        {profile.models.map((item) => (
          <span key={item.id} className="api-model-item" title={item.label || item.id}>
            <strong>{item.label || item.id}</strong>
            <code>{item.id}</code>
            {item.maxOutputTokens ? <em>≤ {item.maxOutputTokens} tokens</em> : null}
          </span>
        ))}
      </div>

      {profile.authMode === "desktop_keychain" ? (
        <ProfileKeychainBox
          profile={profile}
          desktop={desktop}
          keychainAllowed={keychainAllowed}
          keychainState={keychainState}
          keychainBusy={keychainBusy}
          isEditingKey={isEditingKey}
          keyValue={keyValue}
          onChangeKeyValue={onChangeKeyValue}
          onStartEdit={onStartEditKey}
          onCancelEdit={onCancelEditKey}
          onSaveKey={onSaveKey}
          onRemoveKey={onRemoveKey}
        />
      ) : (
        <div className="api-auth-box">
          <p className="settings-muted">
            请在运行本地服务的电脑设置环境变量 <code>{profile.envVarName || "未指定"}</code>，再执行：
          </p>
          <div className="api-command-preview">
            <code>{grantCommand}</code>
            <button
              type="button"
              className="settings-inline-button"
              onClick={() => onCopyCommand(grantCommand)}
              aria-label={`复制 ${profile.name} 的授权命令`}
            >
              <Copy size={12} /> {copied ? "已复制" : "复制命令"}
            </button>
          </div>
        </div>
      )}

      {showError && <p className="settings-error api-profile-connection-error" role="alert">{check!.message}</p>}

      <footer className="api-profile-actions">
        <button type="button" className="settings-inline-button" disabled={profileBusy || !ready} onClick={onPullModels}>
          <RefreshCw size={12} /> 拉取模型列表
        </button>
        <button
          type="button"
          className="settings-inline-button is-primary"
          disabled={profileBusy || check?.state === "testing"}
          onClick={onTestConnection}
          title="发送一条极简测试请求，确认密钥与接口可正常通信"
        >
          {check?.state === "testing" ? <LoaderCircle className="spin" size={12} /> : <Check size={12} />}
          {check?.state === "testing" ? "验证中…" : "测试连接"}
        </button>
        <button type="button" className="settings-inline-button" disabled={profileBusy} onClick={onEditProfile}>
          <Pencil size={12} /> 编辑
        </button>
        <button type="button" className="settings-inline-button" disabled={profileBusy} onClick={onToggleEnabled}>
          <Power size={12} /> {profile.enabled ? "停用" : "启用"}
        </button>
        <button type="button" className="settings-inline-button is-danger" disabled={profileBusy} onClick={onRemoveProfile}>
          <Trash2 size={12} /> 删除
        </button>
      </footer>
    </article>
  );
}

export function ProviderQuickConnect({
  preset,
  desktop,
  keychainAllowed,
  keychainState,
  profileBusy,
  quickBusy,
  draftValue,
  onChangeDraft,
  onQuickSave,
  onCreateEnvProfile,
}: {
  preset: ProviderPreset;
  desktop?: DesktopInfo | null;
  keychainAllowed: boolean;
  keychainState: DesktopApiKeysState | null;
  profileBusy: boolean;
  quickBusy: boolean;
  draftValue: string;
  onChangeDraft: (val: string) => void;
  onQuickSave: () => void;
  onCreateEnvProfile: () => void;
}) {
  if (!keychainAllowed) {
    return (
      <div className="api-auth-box">
        <p className="settings-muted">
          {desktop?.mode === "remote"
            ? "远端桌面请改用环境变量方式："
            : "网页端请改用环境变量方式，或打开本地桌面端直接粘贴密钥："}
        </p>
        <div className="provider-actions">
          <button type="button" className="settings-inline-button is-primary" disabled={profileBusy} onClick={onCreateEnvProfile}>
            <Plus size={13} /> 添加 {preset.name} 环境变量配置
          </button>
        </div>
      </div>
    );
  }
  if (!keychainState) return <p className="settings-muted">正在检查系统保险箱…</p>;
  if (!keychainState.available) {
    return (
      <div className="api-auth-box">
        <p className="settings-warning" role="status">
          <CircleAlert size={15} />
          <span>
            本机系统保险箱不可用{keychainState.unavailableReason ? `：${keychainState.unavailableReason}` : ""}，请改用环境变量配置：
          </span>
        </p>
        <div className="provider-actions">
          <button type="button" className="settings-inline-button is-primary" disabled={profileBusy} onClick={onCreateEnvProfile}>
            <Plus size={13} /> 添加 {preset.name} 环境变量配置
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="provider-quick">
      <div className="api-key-entry">
        <input
          type={preset.optionalKey ? "text" : "password"}
          autoComplete="new-password"
          value={draftValue}
          disabled={quickBusy}
          onChange={(e) => onChangeDraft(e.target.value)}
          placeholder={preset.optionalKey ? preset.keyPlaceholder : `粘贴你的 ${preset.name} 密钥`}
          aria-label={preset.optionalKey ? `${preset.name} 访问令牌（可选）` : `${preset.name} API 密钥`}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              onQuickSave();
            }
          }}
        />
        <button
          type="button"
          className="settings-inline-button is-primary"
          disabled={quickBusy || (!preset.optionalKey && !draftValue.trim())}
          onClick={onQuickSave}
        >
          {quickBusy ? (preset.optionalKey ? "连接中…" : "保存中…") : (preset.optionalKey ? "连接并拉取模型" : "保存")}
        </button>
      </div>
    </div>
  );
}

export function ProviderPresetAccordion({
  preset,
  Icon,
  open,
  count,
  onToggleOpen,
  onCreateAnother,
  profileBusy,
  children,
}: {
  preset: ProviderPreset;
  Icon: LucideIcon;
  open: boolean;
  count: number;
  onToggleOpen: () => void;
  onCreateAnother: () => void;
  profileBusy: boolean;
  children: React.ReactNode;
}) {
  return (
    <section className="settings-card provider-card">
      <button
        type="button"
        className="provider-card-head"
        aria-expanded={open}
        aria-controls={`provider-body-${preset.id}`}
        onClick={onToggleOpen}
      >
        <span className="provider-mark" aria-hidden="true"><Icon size={17} /></span>
        <span className="provider-card-title">
          <strong>{preset.name}</strong>
          <small>{preset.purpose}</small>
        </span>
        <span className={`settings-pill ${count > 0 ? "is-ok" : "is-muted"}`}>
          {count > 0 ? `已保存 ${count} 项` : "未配置"}
        </span>
        <ChevronDown size={16} className={`provider-chevron ${open ? "is-open" : ""}`} />
      </button>
      <div id={`provider-body-${preset.id}`} hidden={!open} className="provider-card-body">
        <div className="provider-links">
          <a href={preset.keyUrl} target="_blank" rel="noopener noreferrer">{preset.optionalKey ? "下载安装" : "获取密钥"}</a>
          <a href={preset.docsUrl} target="_blank" rel="noopener noreferrer">官方文档</a>
          {preset.modelsUrl && <a href={preset.modelsUrl} target="_blank" rel="noopener noreferrer">模型清单</a>}
        </div>
        {preset.note && <p className="settings-muted provider-note">{preset.note}</p>}
        {children}
        {count > 0 && (
          <div className="provider-actions">
            <button type="button" className="settings-inline-button" disabled={profileBusy} onClick={onCreateAnother}>
              <Plus size={12} /> 添加另一个 {preset.name} 配置
            </button>
          </div>
        )}
      </div>
    </section>
  );
}

function acpStatusLabel(onlineDaemons: number, entry: AcpEngineInfo): { connected: boolean; text: string } {
  const connected = onlineDaemons > 0 && Boolean(entry.detected);
  if (onlineDaemons === 0) return { connected: false, text: "离线" };
  if (!entry.enabled) return { connected: false, text: "未启用" };
  return { connected, text: connected ? "已就绪" : "未检测到" };
}

export function AcpEnginesSection({
  acpEngines,
  onlineCount,
  acpBusy,
  desktop,
  onRefresh,
  onOpenDataDir,
}: {
  acpEngines: AcpEngineInfo[];
  onlineCount: number;
  acpBusy: boolean;
  desktop?: DesktopInfo | null;
  onRefresh: (entry?: AcpEngineInfo) => void;
  onOpenDataDir: () => void;
}) {
  return (
    <SettingsGroup
      label="本地 CLI 助手（ACP）"
      anchor="acp-engines"
      actions={(
        <>
          <button type="button" className="settings-inline-button" disabled={acpBusy || onlineCount === 0} onClick={() => onRefresh()}>
            <RefreshCw size={13} /> 重新检测
          </button>
          {desktop?.mode === "local" && window.asterDesktop?.openDataDirectory && (
            <button type="button" className="settings-inline-button" onClick={onOpenDataDir}>
              打开配置目录
            </button>
          )}
        </>
      )}
    >
      <SettingsRows>
        {acpEngines.map((entry) => {
          const status = acpStatusLabel(onlineCount, entry);
          const detail = entry.error
            || (entry.models?.length ? `${entry.models.length} 个模型${entry.version ? ` · ${entry.version}` : ""}` : entry.version || undefined);
          return (
            <SettingRow key={entry.id} icon={Terminal} tone={status.connected ? "green" : "slate"} title={entry.name} subtitle={detail}>
              <span className={`settings-pill ${status.connected ? "is-ok" : "is-muted"}`}>{status.text}</span>
              {entry.builtIn && entry.id !== "opencode" && desktop?.mode === "local" && window.asterDesktop?.acp && (
                <button
                  type="button"
                  className="settings-inline-button"
                  disabled={acpBusy || onlineCount === 0}
                  onClick={() => onRefresh(entry)}
                >
                  {entry.enabled ? "停用" : "启用"}
                </button>
              )}
            </SettingRow>
          );
        })}
      </SettingsRows>
    </SettingsGroup>
  );
}
