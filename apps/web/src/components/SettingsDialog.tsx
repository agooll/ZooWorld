import { X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useOverlayLayer } from "../hooks/useOverlayLayer";
import { api } from "../shared/api";
import type { BrowserConfig, DaemonStatus, EngineInfo, UserSettings } from "../shared/types";
import { SettingsNavSidebar } from "./settings/SettingsNavSidebar";
import { SettingsPageBody } from "./settings/SettingsPageBody";
import {
  useDesktopPreferences,
  useKeychainAndProfiles,
  useSettingsModelPreference,
  useSettingsNavigation,
  useUsageAndBotsLoader,
} from "./settings/useSettingsDialogState";
import {
  classifyAccessOrigin,
  normalizeSectionId,
  settingsPageMeta,
  type SectionId,
  type SettingsLocation,
  type SettingsPageId,
  type SettingsTabId,
} from "./settingsModel";
import { applyAppearancePrefs, loadAppearancePrefs, saveAppearancePrefs, type AppearancePrefs } from "./settingsPrefs";

/** 兼容既有调用方（App 只用到类型）；解析逻辑统一在 settingsModel。 */
export { normalizeSectionId };
export type { SectionId, SettingsPageId, SettingsTabId };

function formatTime(value?: number): string {
  return value ? new Date(value).toLocaleString("zh-CN") : "未上报";
}

function mobileGuidance(kind: ReturnType<typeof classifyAccessOrigin>["kind"]): string {
  switch (kind) {
    case "loopback":
      return "当前仅限本机访问。请开启下方临时地址，或填写公网 HTTPS 域名后用手机扫码。";
    case "lan":
      return "当前为局域网地址，同一 Wi-Fi 下的手机可直接尝试访问。";
    case "public-https":
      return "用手机扫描下方二维码即可打开，首次访问需输入你的访问口令。";
    case "public-http":
      return "当前不是 HTTPS 加密地址，建议开启临时隧道或使用 HTTPS 域名。";
    default:
      return "暂未检测到外部地址，请在下方填写 HTTPS 域名后扫码。";
  }
}

function accessLabel(kind: ReturnType<typeof classifyAccessOrigin>["kind"]): string {
  switch (kind) {
    case "loopback":
      return "本机地址";
    case "lan":
      return "局域网";
    case "public-https":
      return "公网 HTTPS";
    case "public-http":
      return "HTTP";
    default:
      return "未知";
  }
}

function SettingsSubTabs({
  pageMeta,
  location,
  busy,
  onSelectTab,
}: {
  pageMeta: ReturnType<typeof settingsPageMeta>;
  location: SettingsLocation;
  busy: boolean;
  onSelectTab: (next: SettingsLocation) => void;
}) {
  if (pageMeta.tabs.length <= 1) return null;
  return (
    <div className="settings-subtabs" role="tablist" aria-label={`${pageMeta.label}子页签`}>
      {pageMeta.tabs.map((tab) => (
        <button
          type="button"
          role="tab"
          key={tab.id}
          aria-selected={location.tab === tab.id}
          className={location.tab === tab.id ? "is-active" : ""}
          disabled={busy}
          onClick={() => onSelectTab({ page: location.page, tab: tab.id })}
        >
          {tab.label}
        </button>
      ))}
    </div>
  );
}

interface SettingsDialogProps {
  botName: string;
  desktop?: DesktopInfo | null;
  daemon: DaemonStatus;
  engine: EngineInfo;
  settings: UserSettings;
  /** 从模型弹层底部深链进来时直接落到对应分区。 */
  initialSection?: SectionId;
  onClose: () => void;
  onSaved: (settings: UserSettings, engine: EngineInfo) => void;
  onBotsImported?: () => void;
  onOpenOnboarding?: () => void;
}

export function SettingsDialog({
  botName,
  desktop,
  daemon,
  engine,
  settings,
  initialSection,
  onClose,
  onSaved,
  onBotsImported,
  onOpenOnboarding,
}: SettingsDialogProps) {
  const [appearance, setAppearance] = useState<AppearancePrefs>(() => loadAppearancePrefs());
  const [providersBusy, setProvidersBusy] = useState(false);
  const [transferBusy, setTransferBusy] = useState(false);
  const [childSaving, setChildSaving] = useState(false);

  const dialogRef = useRef<HTMLElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      mountedRef.current = false;
      document.body.style.overflow = previousOverflow;
    };
  }, []);

  useEffect(() => {
    saveAppearancePrefs(appearance);
    applyAppearancePrefs(appearance);
  }, [appearance]);

  const modelPref = useSettingsModelPreference(engine, onSaved, mountedRef);
  const busy = modelPref.saving || childSaving || providersBusy || transferBusy;
  const closeSafely = () => { if (!busy) onClose(); };

  const nav = useSettingsNavigation(initialSection, busy, dialogRef);
  const desktopPrefsState = useDesktopPreferences(mountedRef);
  const profileState = useKeychainAndProfiles(engine, desktop, onSaved, mountedRef);
  const usageState = useUsageAndBotsLoader(nav.location, mountedRef);

  useOverlayLayer({
    active: true,
    priority: 30,
    containerRef: dialogRef,
    initialFocusRef: searchRef,
    trapFocus: true,
    restoreFocus: true,
    fallbackRestoreSelectors: [".mobile-menu-button", ".header-more-button", "#aster-sidebar .sidebar-tool[aria-label=\"设置\"]"],
    onEscape: closeSafely,
  });

  const activePage = settingsPageMeta(nav.location.page);
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  const access = classifyAccessOrigin(origin);
  const storedPreferred = engine.preferredDefaultModel ?? settings.userPreferredDefaultModel;
  const onlineDaemons = useMemo(() => (daemon.daemons ?? []).filter((item) => item.status !== "offline"), [daemon.daemons]);
  const headingTitle = activePage.tabs.find((tab) => tab.id === nav.location.tab)?.label ?? activePage.label;

  const handleUpdateApprovalMode = async (mode: "full" | "ask") => {
    setChildSaving(true);
    try {
      const res = await api.updateApprovalMode(mode);
      onSaved(res.settings, res.engine);
      return res;
    } finally {
      setChildSaving(false);
    }
  };

  const handleUpdateGlobalPermissions = async (next: NonNullable<UserSettings["globalPermissions"]>) => {
    setChildSaving(true);
    try {
      const res = await api.updateGlobalPermissions(next);
      onSaved(res.settings, res.engine);
    } finally {
      setChildSaving(false);
    }
  };

  const handleUpdateBrowserConfig = async (next: BrowserConfig) => {
    setChildSaving(true);
    try {
      const res = await api.updateBrowserConfig(next);
      onSaved(res.settings, res.engine);
    } finally {
      setChildSaving(false);
    }
  };

  return (
    <div className="settings-overlay" onPointerDown={(event) => { if (!busy && event.target === event.currentTarget) closeSafely(); }}>
      <section ref={dialogRef} className="settings-dialog" role="dialog" aria-modal="true" aria-labelledby="settings-title" aria-busy={busy}>
        <SettingsNavSidebar
          displayName={engine.displayName}
          query={nav.query}
          searchRef={searchRef}
          busy={busy}
          location={nav.location}
          searchHits={nav.searchHits}
          onQueryChange={nav.setQuery}
          onSelectSearchHit={nav.selectSearchHit}
          onNavigatePage={nav.navigateTo}
        />

        <div className="settings-main">
          <header className="settings-main-header">
            <h2 id="settings-page-heading">{headingTitle}</h2>
            <button type="button" className="icon-button" onClick={closeSafely} disabled={busy} aria-label="关闭设置" title={busy ? "正在处理，请稍候" : "关闭设置"}>
              <X size={20} />
            </button>
          </header>
          <div className="settings-scroll">
            <div className="settings-content">
              <SettingsSubTabs pageMeta={activePage} location={nav.location} busy={busy} onSelectTab={nav.navigateTo} />
              <SettingsPageBody
                location={nav.location}
                botName={botName}
                desktop={desktop}
                daemon={daemon}
                engine={engine}
                settings={settings}
                origin={origin}
                accessOrigin={access.origin || origin}
                accessKind={access.kind}
                accessLabelText={accessLabel(access.kind)}
                mobileGuidanceText={mobileGuidance(access.kind)}
                appearance={appearance}
                setAppearance={setAppearance}
                draftModel={modelPref.draftModel}
                setDraftModel={modelPref.setDraftModel}
                modelQuery={modelPref.modelQuery}
                setModelQuery={modelPref.setModelQuery}
                saving={modelPref.saving || childSaving}
                saveError={modelPref.saveError}
                notice={modelPref.notice}
                feedbackRef={modelPref.feedbackRef}
                bots={usageState.bots}
                setBots={usageState.setBots}
                botsError={usageState.botsError}
                usage={usageState.usage}
                usageState={usageState.usageState}
                usageError={usageState.usageError}
                metrics={usageState.metrics}
                loadUsage={usageState.loadUsage}
                formatTime={formatTime}
                profiles={profileState.profiles}
                upsertLocalProfile={profileState.upsertLocalProfile}
                workerInstanceId={profileState.workerInstanceId}
                setWorkerInstanceId={profileState.setWorkerInstanceId}
                desktopPrefs={desktopPrefsState.desktopPrefs}
                desktopPrefsBusy={desktopPrefsState.desktopPrefsBusy}
                keychainAllowed={profileState.keychainAllowed}
                keychainReady={profileState.keychainReady}
                keychainState={profileState.keychainState}
                setKeychainState={profileState.setKeychainState}
                keychainError={profileState.keychainError}
                setKeychainError={profileState.setKeychainError}
                onlineDaemons={onlineDaemons}
                storedPreferred={storedPreferred}
                providersBusy={providersBusy}
                setProvidersBusy={setProvidersBusy}
                setTransferBusy={setTransferBusy}
                refreshProfilesAndEngine={profileState.refreshProfilesAndEngine}
                refreshBots={usageState.refreshBots}
                onSaved={onSaved}
                onSaveModel={modelPref.saveModel}
                onUpdateDesktopPref={desktopPrefsState.updateDesktopPref}
                onUpdateApprovalMode={handleUpdateApprovalMode}
                onUpdateGlobalPermissions={handleUpdateGlobalPermissions}
                onUpdateBrowserConfig={handleUpdateBrowserConfig}
                {...(onBotsImported ? { onBotsImported } : {})}
                {...(onOpenOnboarding ? { onOpenOnboarding } : {})}
              />
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
