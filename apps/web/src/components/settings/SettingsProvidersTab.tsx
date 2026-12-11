import {
  Check,
  CircleAlert,
  Cpu,
  Plus,
  Server,
  Sparkles,
  Terminal,
  Zap,
  type LucideIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type FormEvent,
  type SetStateAction,
} from "react";
import { api, ApiError, readableError } from "../../shared/api";
import { confirmAction } from "../../shared/confirmDialog";
import type { AcpEngineInfo, ApiProfileInfo, DaemonInfo, EngineInfo } from "../../shared/types";
import {
  PROVIDER_PRESETS,
  cloneModels,
  defaultAuthMode,
  envVarConflict,
  groupProfilesByPreset,
  modelsFromDrafts,
  modelsToDrafts,
  nextEnvVarName,
  type ProviderPreset,
  type ProviderPresetId,
} from "../providerCatalog";
import { isConnectionEpochCurrent, type ConnectionCheck } from "../settingsModel";
import { AcpEnginesSection, ApiProfileCard, ProviderPresetAccordion, ProviderQuickConnect } from "./ApiProfileCards";
import { ProfileFormPanel, type ProfileFormState } from "./ProfileFormPanel";
import { SettingsGroup, SettingsLead } from "./SettingsPrimitives";

export type { ProfileFormState };

const ENV_VAR_PATTERN = /^ASTER_LLM_KEY_[A-Z0-9_]{1,64}$/;
const PROVIDER_ICONS: Record<ProviderPresetId, LucideIcon> = {
  openai: Sparkles,
  anthropic: Sparkles,
  gemini: Zap,
  deepseek: Cpu,
  openrouter: Server,
  xai: Zap,
  "opencode-go": Terminal,
  "opencode-zen": Terminal,
  ollama: Cpu,
  lmstudio: Server,
};

function uniqueProfileName(profiles: ApiProfileInfo[], base: string): string {
  const taken = new Set(profiles.map((profile) => profile.name.trim()));
  if (!taken.has(base)) return base;
  for (let index = 2; index <= 99; index += 1) {
    const candidate = `${base} ${index}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base} ${Date.now().toString(36)}`;
}

function buildCreateFormState(
  profiles: ApiProfileInfo[],
  keychainReady: boolean,
  preset?: ProviderPreset,
): ProfileFormState {
  const envBase = preset?.envVar ?? "ASTER_LLM_KEY_CUSTOM";
  return {
    editingId: null,
    presetId: preset?.id ?? null,
    expectedVersion: 0,
    name: preset ? uniqueProfileName(profiles, preset.name) : "",
    protocol: preset?.protocol ?? "openai-compatible",
    baseUrl: preset?.baseUrl ?? "",
    models: preset ? modelsToDrafts(cloneModels(preset.models)) : [{ id: "", label: "", maxOutputTokens: "" }],
    authMode: defaultAuthMode(keychainReady),
    envVarName: nextEnvVarName(profiles, envBase),
    envVarNameOriginal: null,
    enabled: true,
    advanced: !preset,
  };
}

function buildEditFormState(profile: ApiProfileInfo, profiles: ApiProfileInfo[]): ProfileFormState {
  return {
    editingId: profile.id,
    presetId: null,
    expectedVersion: profile.version,
    name: profile.name,
    protocol: profile.protocol,
    baseUrl: profile.baseUrl,
    models: modelsToDrafts(cloneModels(profile.models)),
    authMode: profile.authMode,
    envVarName: profile.envVarName ?? nextEnvVarName(profiles, "ASTER_LLM_KEY_CUSTOM", profile.id),
    envVarNameOriginal: profile.envVarName ?? null,
    enabled: profile.enabled,
    advanced: true,
  };
}

function validateProfileDraft(
  form: ProfileFormState,
  profiles: ApiProfileInfo[],
): { ok: true; name: string; baseUrl: string; envVarName: string; models: ApiProfileInfo["models"] } | { ok: false; error: string } {
  const name = form.name.trim();
  const baseUrl = form.baseUrl.trim();
  const envVarName = form.envVarName.trim().toUpperCase();
  const modelsResult = modelsFromDrafts(form.models);

  if (!name) return { ok: false, error: "请填写配置名称，例如 DeepSeek。" };
  if (!baseUrl) return { ok: false, error: "请填写接口地址（Base URL）。" };
  if (!modelsResult.ok) return { ok: false, error: modelsResult.error };
  if (form.authMode === "env" && !ENV_VAR_PATTERN.test(envVarName)) {
    return { ok: false, error: "环境变量名必须以 ASTER_LLM_KEY_ 开头，后接大写字母、数字或下划线。" };
  }
  if (form.authMode === "env") {
    const conflict = envVarConflict(profiles, envVarName, form.editingId);
    const changed = !form.editingId || (form.envVarNameOriginal ?? "").toUpperCase() !== envVarName;
    if (conflict && changed) {
      return { ok: false, error: `环境变量名 ${envVarName} 已被「${conflict.name}」使用，请换一个名称。` };
    }
  }
  return { ok: true, name, baseUrl, envVarName, models: modelsResult.models };
}

async function discoverAndMergeModels(
  profile: ApiProfileInfo,
  waitForAuthorization: boolean,
  upsertLocalProfile: (profile: ApiProfileInfo) => void,
): Promise<number> {
  let catalog;
  for (let attempt = 0; ; attempt += 1) {
    try {
      catalog = await api.discoverApiProfileModels(profile.id);
      break;
    } catch (error) {
      if (!waitForAuthorization || attempt >= 4 || !(error instanceof ApiError) || error.code !== "API_DAEMON_NOT_READY") {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  }
  const existing = new Map(profile.models.map((model) => [model.id, model]));
  const models = catalog.models.map((model) => ({ ...model, ...existing.get(model.id) }));
  if (models.length === 0) return profile.models.length;
  for (const model of models) existing.delete(model.id);
  const result = await api.updateApiProfile(profile.id, {
    expectedVersion: profile.version,
    models: waitForAuthorization ? models : [...models, ...existing.values()],
  });
  upsertLocalProfile(result.profile);
  return models.length;
}

async function saveValidatedProfile(
  form: ProfileFormState,
  validated: { name: string; baseUrl: string; envVarName: string; models: ApiProfileInfo["models"] },
) {
  if (form.editingId) {
    return api.updateApiProfile(form.editingId, {
      expectedVersion: form.expectedVersion,
      name: validated.name,
      protocol: form.protocol,
      baseUrl: validated.baseUrl,
      models: validated.models,
      authMode: form.authMode,
      envVarName: form.authMode === "env" ? validated.envVarName : null,
      enabled: form.enabled,
    });
  }
  return api.createApiProfile({
    name: validated.name,
    protocol: form.protocol,
    baseUrl: validated.baseUrl,
    models: validated.models,
    authMode: form.authMode,
    ...(form.authMode === "env" ? { envVarName: validated.envVarName } : {}),
    enabled: form.enabled,
  });
}

function ProvidersFeedbackBanners({
  profileError,
  profileNotice,
  keychainError,
  keychainNotice,
}: {
  profileError: string;
  profileNotice: string;
  keychainError: string;
  keychainNotice: string;
}) {
  return (
    <>
      {profileError && <p className="settings-error settings-feedback-banner" role="alert"><CircleAlert size={15} /><span>{profileError}</span></p>}
      {profileNotice && <p className="settings-success settings-feedback-banner" role="status"><Check size={15} /><span>{profileNotice}</span></p>}
      {keychainError && <p className="settings-error settings-feedback-banner" role="alert"><CircleAlert size={15} /><span>{keychainError}</span></p>}
      {keychainNotice && <p className="settings-success settings-feedback-banner" role="status"><Check size={15} /><span>{keychainNotice}</span></p>}
    </>
  );
}

export interface SettingsProvidersTabProps {
  engine: EngineInfo;
  desktop?: DesktopInfo | null;
  profiles: ApiProfileInfo[];
  upsertLocalProfile: (profile: ApiProfileInfo) => void;
  workerInstanceId: string;
  setWorkerInstanceId: Dispatch<SetStateAction<string>>;
  keychainAllowed: boolean;
  keychainReady: boolean;
  keychainState: DesktopApiKeysState | null;
  setKeychainState: Dispatch<SetStateAction<DesktopApiKeysState | null>>;
  keychainError: string;
  setKeychainError: Dispatch<SetStateAction<string>>;
  onlineDaemons: DaemonInfo[];
  accessOrigin: string;
  refreshProfilesAndEngine: () => Promise<void>;
  onBusyChange?: (busy: boolean) => void;
}

export function SettingsProvidersTab({
  engine,
  desktop,
  profiles,
  upsertLocalProfile,
  workerInstanceId,
  setWorkerInstanceId,
  keychainAllowed,
  keychainReady,
  keychainState,
  setKeychainState,
  keychainError,
  setKeychainError,
  onlineDaemons,
  accessOrigin,
  refreshProfilesAndEngine,
  onBusyChange,
}: SettingsProvidersTabProps) {
  const [profileForm, setProfileForm] = useState<ProfileFormState | null>(null);
  const [profileBusy, setProfileBusy] = useState(false);
  const [acpBusy, setAcpBusy] = useState(false);
  const [profileError, setProfileError] = useState("");
  const [profileNotice, setProfileNotice] = useState("");
  const [keychainBusy, setKeychainBusy] = useState(false);
  const [keychainNotice, setKeychainNotice] = useState("");
  const [editingKeyProfileId, setEditingKeyProfileId] = useState<string | null>(null);
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({});
  const [quickBusy, setQuickBusy] = useState<string | null>(null);
  const [copiedProfileId, setCopiedProfileId] = useState<string | null>(null);
  const [connectionChecks, setConnectionChecks] = useState<Record<string, ConnectionCheck>>({});
  const [openPresets, setOpenPresets] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(PROVIDER_PRESETS.map((preset) => [preset.id, true])),
  );

  const mountedRef = useRef(true);
  const connectionEpochsRef = useRef<Record<string, number>>({});

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      setKeyDrafts({});
      onBusyChange?.(false);
    };
  }, [onBusyChange]);

  useEffect(() => {
    onBusyChange?.(profileBusy || keychainBusy || quickBusy !== null);
  }, [profileBusy, keychainBusy, quickBusy, onBusyChange]);

  const bumpConnectionEpoch = useCallback((profileId: string) => {
    connectionEpochsRef.current[profileId] = (connectionEpochsRef.current[profileId] ?? 0) + 1;
  }, []);

  const keyFor = useCallback((id: string) => keyDrafts[id] ?? "", [keyDrafts]);

  const setKeyFor = useCallback((id: string, value: string) => {
    setKeyDrafts((current) => {
      const next = { ...current };
      if (value) next[id] = value;
      else delete next[id];
      return next;
    });
  }, []);

  const invalidateConnectionCheck = useCallback((profileId: string) => {
    bumpConnectionEpoch(profileId);
    setConnectionChecks((current) => {
      if (!(profileId in current)) return current;
      const next = { ...current };
      delete next[profileId];
      return next;
    });
  }, [bumpConnectionEpoch]);

  const isProfileReadyOnAnyDaemon = useCallback((profile: ApiProfileInfo): boolean => {
    return onlineDaemons.some((item) =>
      (item.configuredApiProfiles ?? []).some(
        (entry) => entry.profileId === profile.id && entry.configFingerprint === profile.configFingerprint,
      ),
    );
  }, [onlineDaemons]);

  const providerGroups = useMemo(() => groupProfilesByPreset(profiles), [profiles]);
  const profileFormPreset = profileForm?.presetId
    ? PROVIDER_PRESETS.find((preset) => preset.id === profileForm.presetId) ?? null
    : null;

  const openCreateProfileForm = (preset?: ProviderPreset) => {
    setProfileError("");
    setProfileNotice("");
    setProfileForm(buildCreateFormState(profiles, keychainReady, preset));
  };

  const openEditProfileForm = (profile: ApiProfileInfo) => {
    setProfileError("");
    setProfileNotice("");
    setProfileForm(buildEditFormState(profile, profiles));
  };

  const testConnection = async (profile: ApiProfileInfo) => {
    if (profileBusy) return;
    setProfileError("");
    setProfileNotice("");
    const epoch = connectionEpochsRef.current[profile.id] ?? 0;
    setConnectionChecks((current) => ({
      ...current,
      [profile.id]: { state: "testing", fingerprint: profile.configFingerprint, checkedAt: Date.now() },
    }));
    try {
      const result = await api.testApiProfile(profile.id);
      if (!mountedRef.current || !isConnectionEpochCurrent(connectionEpochsRef.current[profile.id], epoch)) return;
      setConnectionChecks((current) => ({
        ...current,
        [profile.id]: {
          state: result.ok ? "ok" : "error",
          fingerprint: profile.configFingerprint,
          message: result.message,
          ...(result.errorCategory ? { category: result.errorCategory } : {}),
          ...(result.statusCode !== undefined ? { statusCode: result.statusCode } : {}),
          ...(result.latencyMs !== undefined ? { latencyMs: result.latencyMs } : {}),
          checkedAt: Date.now(),
        },
      }));
      if (result.ok) setProfileNotice(`「${profile.name}」连接已验证（${result.latencyMs ?? 0} ms）。`);
      else setProfileError(`「${profile.name}」连接测试未通过：${result.message}`);
    } catch (error) {
      if (!mountedRef.current || !isConnectionEpochCurrent(connectionEpochsRef.current[profile.id], epoch)) return;
      const message = readableError(error, "连接测试未完成。");
      setConnectionChecks((current) => ({
        ...current,
        [profile.id]: { state: "error", fingerprint: profile.configFingerprint, message, checkedAt: Date.now() },
      }));
      setProfileError(`「${profile.name}」连接测试未完成：${message}`);
    }
  };

  const submitProfileForm = async (event: FormEvent) => {
    event.preventDefault();
    if (!profileForm || profileBusy) return;
    const validated = validateProfileDraft(profileForm, profiles);
    if (!validated.ok) { setProfileError(validated.error); return; }

    setProfileBusy(true);
    setProfileError("");
    setProfileNotice("");
    const wasEditing = Boolean(profileForm.editingId);
    try {
      const result = await saveValidatedProfile(profileForm, validated);
      upsertLocalProfile(result.profile);
      if (result.workerInstanceId) setWorkerInstanceId(result.workerInstanceId);
      if (profileForm.editingId) invalidateConnectionCheck(profileForm.editingId);
      if (!mountedRef.current) return;
      setProfileForm(null);
      setProfileNotice(wasEditing ? `已更新「${validated.name}」。` : `已添加「${validated.name}」接口配置。`);
      await refreshProfilesAndEngine().catch(() => {
        if (mountedRef.current) {
          setProfileNotice(`${wasEditing ? "已更新" : "已添加"}「${validated.name}」，重新打开设置即可刷新显示。`);
        }
      });
    } catch (error) {
      if (!mountedRef.current) return;
      setProfileError(readableError(error, "保存 API 接口配置失败。"));
      if (error instanceof Error && "code" in error && (error as { code?: string }).code === "VERSION_CONFLICT") {
        void refreshProfilesAndEngine().catch(() => {});
      }
    } finally {
      if (mountedRef.current) setProfileBusy(false);
    }
  };

  const pullProfileModels = async (profile: ApiProfileInfo) => {
    if (profileBusy) return;
    setProfileBusy(true);
    setProfileError("");
    setProfileNotice("");
    try {
      const count = await discoverAndMergeModels(profile, false, upsertLocalProfile);
      setProfileNotice(`「${profile.name}」已同步 ${count} 个聊天模型，并保留手动添加的模型。`);
      await refreshProfilesAndEngine();
    } catch (error) {
      setProfileError(readableError(error, "拉取模型列表失败。"));
    } finally {
      setProfileBusy(false);
    }
  };

  const refreshAcp = async (entry?: AcpEngineInfo) => {
    if (acpBusy) return;
    setAcpBusy(true);
    setProfileError("");
    setProfileNotice("");
    try {
      if (entry && !await window.asterDesktop?.acp?.setEnabled(entry.id, !entry.enabled)) return;
      await api.refreshAcpEngines();
      setProfileNotice("已请求本机重新检测可用 CLI 助手。");
    } catch (error) {
      setProfileError(readableError(error, "无法刷新 ACP 引擎。"));
    } finally {
      setAcpBusy(false);
    }
  };

  const toggleProfileEnabled = async (profile: ApiProfileInfo) => {
    if (profileBusy) return;
    setProfileBusy(true);
    setProfileError("");
    setProfileNotice("");
    try {
      await api.updateApiProfile(profile.id, { expectedVersion: profile.version, enabled: !profile.enabled });
      invalidateConnectionCheck(profile.id);
      await refreshProfilesAndEngine();
      if (mountedRef.current) setProfileNotice(profile.enabled ? `已停用「${profile.name}」。` : `已启用「${profile.name}」。`);
    } catch (error) {
      if (mountedRef.current) setProfileError(readableError(error, "更新启用状态失败。"));
    } finally {
      if (mountedRef.current) setProfileBusy(false);
    }
  };

  const removeProfile = async (profile: ApiProfileInfo) => {
    if (profileBusy) return;
    const ok = await confirmAction({
      title: "删除 AI 提供方配置",
      message: `确定删除配置「${profile.name}」？`,
      detail: "已使用该配置的会话或机器人将无法继续调用模型，需要重新选择。",
      confirmLabel: "删除配置",
      tone: "danger",
    });
    if (!ok) return;
    setProfileBusy(true);
    setProfileError("");
    setProfileNotice("");
    try {
      await api.deleteApiProfile(profile.id, profile.version);
      if (keychainAllowed && profile.authMode === "desktop_keychain") {
        await window.asterDesktop?.apiKeys?.remove(profile.id).catch(() => {});
      }
      if (editingKeyProfileId === profile.id) setEditingKeyProfileId(null);
      setKeyFor(profile.id, "");
      await refreshProfilesAndEngine();
      if (mountedRef.current) setProfileNotice(`已删除「${profile.name}」。`);
    } catch (error) {
      if (mountedRef.current) setProfileError(readableError(error, "删除配置失败。"));
    } finally {
      if (mountedRef.current) setProfileBusy(false);
    }
  };

  const saveDesktopKey = async (profile: ApiProfileInfo) => {
    const rawKey = keyFor(profile.id).trim();
    if (!rawKey || !keychainAllowed || !window.asterDesktop?.apiKeys || keychainBusy) return;
    bumpConnectionEpoch(profile.id);
    setKeychainBusy(true);
    setKeychainError("");
    setKeychainNotice("");
    try {
      const nextStatus = await window.asterDesktop.apiKeys.set(profile.id, rawKey);
      if (!mountedRef.current) return;
      setKeychainState(nextStatus);
      setKeyFor(profile.id, "");
      setEditingKeyProfileId(null);
      invalidateConnectionCheck(profile.id);
      setKeychainNotice(`已保存「${profile.name}」的密钥，请点击「测试连接」验证。`);
      await refreshProfilesAndEngine();
    } catch (error) {
      if (!mountedRef.current) return;
      invalidateConnectionCheck(profile.id);
      setKeychainError(readableError(error, "写入系统保险箱失败。"));
    } finally {
      if (mountedRef.current) setKeychainBusy(false);
    }
  };

  const removeDesktopKey = async (profile: ApiProfileInfo) => {
    if (!keychainAllowed || !window.asterDesktop?.apiKeys || keychainBusy) return;
    const ok = await confirmAction({
      title: "清除本机保险箱密钥",
      message: `确定从本机系统保险箱清除「${profile.name}」的 API 密钥？`,
      detail: "提供方配置项与模型列表本身仍会保留，仅清除本地保存的密钥。",
      confirmLabel: "清除密钥",
      tone: "warning",
    });
    if (!ok) return;
    bumpConnectionEpoch(profile.id);
    setKeychainBusy(true);
    setKeychainError("");
    setKeychainNotice("");
    try {
      const nextStatus = await window.asterDesktop.apiKeys.remove(profile.id);
      if (!mountedRef.current) return;
      setKeychainState(nextStatus);
      if (editingKeyProfileId === profile.id) setEditingKeyProfileId(null);
      setKeyFor(profile.id, "");
      invalidateConnectionCheck(profile.id);
      setKeychainNotice(`已清除「${profile.name}」的本机密钥。`);
      await refreshProfilesAndEngine();
    } catch (error) {
      if (!mountedRef.current) return;
      invalidateConnectionCheck(profile.id);
      setKeychainError(readableError(error, "清除本机密钥失败。"));
    } finally {
      if (mountedRef.current) setKeychainBusy(false);
    }
  };

  const quickSavePreset = async (preset: ProviderPreset) => {
    if (!keychainReady || !window.asterDesktop?.apiKeys || quickBusy || profileBusy) return;
    const draftId = `quick:${preset.id}`;
    const rawKey = keyFor(draftId).trim() || (preset.optionalKey ? (preset.defaultKey ?? "local") : "");
    if (!rawKey) return;
    const name = uniqueProfileName(profiles, preset.name);
    setQuickBusy(preset.id);
    setProfileError("");
    setProfileNotice("");
    setKeychainError("");
    setKeychainNotice("");
    try {
      const created = await api.createApiProfile({
        name,
        protocol: preset.protocol ?? "openai-compatible",
        baseUrl: preset.baseUrl,
        models: cloneModels(preset.models),
        authMode: "desktop_keychain",
        enabled: true,
      });
      upsertLocalProfile(created.profile);
      if (created.workerInstanceId) setWorkerInstanceId(created.workerInstanceId);
      if (!mountedRef.current) return;
      setKeyFor(draftId, "");
      let keySaved = false;
      try {
        const nextStatus = await window.asterDesktop.apiKeys.set(created.profile.id, rawKey);
        if (!mountedRef.current) return;
        setKeychainState(nextStatus);
        keySaved = true;
        setProfileNotice(`已添加「${name}」并保存密钥，请点击「测试连接」验证。`);
      } catch (keyError) {
        if (!mountedRef.current) return;
        setEditingKeyProfileId(created.profile.id);
        setKeyDrafts((current) => ({ ...current, [created.profile.id]: rawKey }));
        setKeychainError(`配置「${name}」已创建，但密钥保存失败：${readableError(keyError)}。可在下方重试保存。`);
      }
      if (keySaved) {
        try {
          const count = await discoverAndMergeModels(created.profile, true, upsertLocalProfile);
          if (mountedRef.current) {
            setProfileNotice(`已添加「${name}」并同步 ${count} 个可用模型。`);
          }
        } catch {
          if (mountedRef.current) {
            setProfileNotice(
              preset.optionalKey
                ? `已添加「${name}」并保留默认模型；请先在本机启动服务后再点「拉取模型」。`
                : `已添加「${name}」并保存密钥，已保留默认模型；可点「测试连接」验证。`,
            );
          }
        }
      }
      await refreshProfilesAndEngine().catch(() => {});
    } catch (error) {
      if (mountedRef.current) setProfileError(readableError(error, "创建 API 配置失败。"));
    } finally {
      if (mountedRef.current) setQuickBusy(null);
    }
  };

  const copyCommand = async (profileId: string, command: string) => {
    try {
      await navigator.clipboard.writeText(command);
      if (!mountedRef.current) return;
      setCopiedProfileId(profileId);
      setTimeout(() => {
        if (mountedRef.current) setCopiedProfileId((current) => (current === profileId ? null : current));
      }, 2200);
    } catch {
      setKeychainError("未能读取剪贴板权限，请手动复制命令。");
    }
  };

  const renderProfileCard = (profile: ApiProfileInfo) => (
    <ApiProfileCard
      key={profile.id}
      profile={profile}
      desktop={desktop}
      accessOrigin={accessOrigin}
      workerInstanceId={workerInstanceId}
      ready={isProfileReadyOnAnyDaemon(profile)}
      keychainAllowed={keychainAllowed}
      keychainState={keychainState}
      check={connectionChecks[profile.id]}
      profileBusy={profileBusy}
      keychainBusy={keychainBusy}
      isEditingKey={editingKeyProfileId === profile.id}
      keyValue={keyFor(profile.id)}
      copied={copiedProfileId === profile.id}
      onChangeKeyValue={(val) => setKeyFor(profile.id, val)}
      onStartEditKey={() => { setKeychainError(""); setKeychainNotice(""); setKeyFor(profile.id, ""); setEditingKeyProfileId(profile.id); }}
      onCancelEditKey={() => { setKeyFor(profile.id, ""); setEditingKeyProfileId(null); }}
      onSaveKey={() => void saveDesktopKey(profile)}
      onRemoveKey={() => void removeDesktopKey(profile)}
      onCopyCommand={(cmd) => void copyCommand(profile.id, cmd)}
      onPullModels={() => void pullProfileModels(profile)}
      onTestConnection={() => void testConnection(profile)}
      onEditProfile={() => openEditProfileForm(profile)}
      onToggleEnabled={() => void toggleProfileEnabled(profile)}
      onRemoveProfile={() => void removeProfile(profile)}
    />
  );

  return (
    <>
      <SettingsLead>粘贴常用厂商的 API 密钥，或管理已安装的本地命令行助手。</SettingsLead>
      <ProvidersFeedbackBanners
        profileError={profileError}
        profileNotice={profileNotice}
        keychainError={keychainError}
        keychainNotice={keychainNotice}
      />

      <div className="provider-cards-stack" data-settings-anchor="provider-keys">
        {profileForm && (
          <ProfileFormPanel
            form={profileForm}
            setForm={setProfileForm}
            profiles={profiles}
            preset={profileFormPreset}
            busy={profileBusy}
            keychainAllowed={keychainAllowed}
            onSubmit={(event) => void submitProfileForm(event)}
          />
        )}

        {providerGroups.groups.map(({ preset, profiles: groupProfiles }) => {
          const open = openPresets[preset.id] ?? true;
          return (
            <ProviderPresetAccordion
              key={preset.id}
              preset={preset}
              Icon={PROVIDER_ICONS[preset.id]}
              open={open}
              count={groupProfiles.length}
              onToggleOpen={() => setOpenPresets((current) => ({ ...current, [preset.id]: !open }))}
              onCreateAnother={() => openCreateProfileForm(preset)}
              profileBusy={profileBusy}
            >
              {groupProfiles.length === 0 ? (
                <ProviderQuickConnect
                  preset={preset}
                  desktop={desktop}
                  keychainAllowed={keychainAllowed}
                  keychainState={keychainState}
                  profileBusy={profileBusy}
                  quickBusy={quickBusy === preset.id}
                  draftValue={keyFor(`quick:${preset.id}`)}
                  onChangeDraft={(val) => setKeyFor(`quick:${preset.id}`, val)}
                  onQuickSave={() => void quickSavePreset(preset)}
                  onCreateEnvProfile={() => openCreateProfileForm(preset)}
                />
              ) : groupProfiles.map(renderProfileCard)}
            </ProviderPresetAccordion>
          );
        })}
      </div>

      <SettingsGroup
        label="自定义接口"
        actions={!profileForm ? (
          <button type="button" className="settings-inline-button" disabled={profileBusy} onClick={() => openCreateProfileForm()}>
            <Plus size={13} /> 添加自定义接口
          </button>
        ) : undefined}
      >
        {providerGroups.other.length === 0 ? (
          <section className="settings-card">
            <div className="settings-empty"><Server size={18} /><span>还没有自定义接口。</span></div>
          </section>
        ) : (
          <div className="api-profile-list" style={{ marginTop: 0 }}>
            {providerGroups.other.map(renderProfileCard)}
          </div>
        )}
      </SettingsGroup>

      <AcpEnginesSection
        acpEngines={engine.acpEngines ?? []}
        onlineCount={onlineDaemons.length}
        acpBusy={acpBusy}
        desktop={desktop}
        onRefresh={(entry) => void refreshAcp(entry)}
        onOpenDataDir={() => {
          setProfileError("");
          void window.asterDesktop!.openDataDirectory().catch((error) => setProfileError(readableError(error, "无法打开数据目录。")));
        }}
      />
    </>
  );
}
