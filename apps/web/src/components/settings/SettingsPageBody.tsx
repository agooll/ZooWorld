import type { Dispatch, RefObject, SetStateAction } from "react";
import type { ApiProfileInfo, BotInfo, BrowserConfig, DaemonInfo, DaemonStatus, EngineInfo, EngineUsageInfo, GoalMetrics, UserSettings } from "../../shared/types";
import type { AccessOriginKind, SettingsLocation } from "../settingsModel";
import type { AppearancePrefs } from "../settingsPrefs";
import { SettingsAppearanceTab } from "./SettingsAppearanceTab";
import { SettingsBotsTab } from "./SettingsBotsTab";
import { SettingsChannelsTab } from "./SettingsChannelsTab";
import { SettingsAccessTab, SettingsComputerTab } from "./SettingsDeviceTabs";
import { SettingsMobileTab } from "./SettingsMobileTab";
import { SettingsModelsTab } from "./SettingsModelsTab";
import { SettingsProvidersTab } from "./SettingsProvidersTab";
import { SettingsTransferTab } from "./SettingsTransferTab";
import { SettingsUsageTab } from "./SettingsUsageTab";
import { SettingsVaultTab } from "./SettingsVaultTab";

export interface SettingsPageBodyProps {
  location: SettingsLocation;
  botName: string;
  desktop?: DesktopInfo | null;
  daemon: DaemonStatus;
  engine: EngineInfo;
  settings: UserSettings;
  origin: string;
  accessOrigin: string;
  accessKind: AccessOriginKind;
  accessLabelText: string;
  mobileGuidanceText: string;
  appearance: AppearancePrefs;
  setAppearance: Dispatch<SetStateAction<AppearancePrefs>>;
  draftModel: string;
  setDraftModel: Dispatch<SetStateAction<string>>;
  modelQuery: string;
  setModelQuery: Dispatch<SetStateAction<string>>;
  saving: boolean;
  saveError: string;
  notice: string;
  feedbackRef: RefObject<HTMLParagraphElement | null>;
  bots: BotInfo[] | null;
  setBots: (next: BotInfo[]) => void;
  botsError: string;
  usage: EngineUsageInfo | null;
  usageState: "idle" | "loading" | "ok" | "error";
  usageError: string;
  metrics: GoalMetrics | null;
  loadUsage: () => Promise<void>;
  formatTime: (value?: number) => string;
  profiles: ApiProfileInfo[];
  upsertLocalProfile: (profile: ApiProfileInfo) => void;
  workerInstanceId: string;
  setWorkerInstanceId: Dispatch<SetStateAction<string>>;
  desktopPrefs: DesktopPreferences | null;
  desktopPrefsBusy: boolean;
  keychainAllowed: boolean;
  keychainReady: boolean;
  keychainState: DesktopApiKeysState | null;
  setKeychainState: Dispatch<SetStateAction<DesktopApiKeysState | null>>;
  keychainError: string;
  setKeychainError: Dispatch<SetStateAction<string>>;
  onlineDaemons: DaemonInfo[];
  storedPreferred?: string | null;
  providersBusy: boolean;
  setProvidersBusy: Dispatch<SetStateAction<boolean>>;
  setTransferBusy: Dispatch<SetStateAction<boolean>>;
  refreshProfilesAndEngine: () => Promise<void>;
  refreshBots: () => Promise<void>;
  onSaved: (settings: UserSettings, engine: EngineInfo) => void;
  onSaveModel: (value: string | null) => Promise<void>;
  onUpdateDesktopPref: (patch: Partial<DesktopPreferences>) => void;
  onUpdateApprovalMode: (mode: "full" | "ask") => Promise<{ settings: UserSettings; engine: EngineInfo }>;
  onUpdateGlobalPermissions: (next: NonNullable<UserSettings["globalPermissions"]>) => Promise<void>;
  onUpdateBrowserConfig?: (next: BrowserConfig) => Promise<void>;
  onBotsImported?: () => void;
  onOpenOnboarding?: () => void;
}

function DevicePageContent(props: SettingsPageBodyProps) {
  if (props.location.tab === "access") {
    return (
      <SettingsAccessTab
        desktop={props.desktop}
        daemon={props.daemon}
        origin={props.origin}
        accessLabelText={props.accessLabelText}
      />
    );
  }
  if (props.location.tab === "mobile") {
    return (
      <SettingsMobileTab
        desktop={props.desktop}
        daemon={props.daemon}
        accessOrigin={props.accessOrigin}
        accessKindLabel={props.accessLabelText}
        mobileGuidanceText={props.mobileGuidanceText}
      />
    );
  }
  return (
    <SettingsComputerTab
      desktop={props.desktop}
      daemon={props.daemon}
      engine={props.engine}
      desktopPrefs={props.desktopPrefs}
      desktopPrefsBusy={props.desktopPrefsBusy}
      onUpdateDesktopPref={props.onUpdateDesktopPref}
      {...(props.onOpenOnboarding ? { onOpenOnboarding: props.onOpenOnboarding } : {})}
    />
  );
}

function AiPageContent(props: SettingsPageBodyProps) {
  if (props.location.tab === "providers") {
    return (
      <SettingsProvidersTab
        engine={props.engine}
        desktop={props.desktop}
        profiles={props.profiles}
        upsertLocalProfile={props.upsertLocalProfile}
        workerInstanceId={props.workerInstanceId}
        setWorkerInstanceId={props.setWorkerInstanceId}
        keychainAllowed={props.keychainAllowed}
        keychainReady={props.keychainReady}
        keychainState={props.keychainState}
        setKeychainState={props.setKeychainState}
        keychainError={props.keychainError}
        setKeychainError={props.setKeychainError}
        onlineDaemons={props.onlineDaemons}
        accessOrigin={props.accessOrigin}
        refreshProfilesAndEngine={props.refreshProfilesAndEngine}
        onBusyChange={props.setProvidersBusy}
      />
    );
  }
  if (props.location.tab === "vault") {
    return (
      <SettingsVaultTab
        keychainAllowed={props.keychainAllowed}
        keychainState={props.keychainState}
        keychainError={props.keychainError}
        profiles={props.profiles}
      />
    );
  }
  if (props.location.tab === "bots") {
    return (
      <SettingsBotsTab
        botName={props.botName}
        bots={props.bots}
        botsError={props.botsError}
        engineModels={props.engine.models}
        settings={props.settings}
        saving={props.saving}
        onRefreshBots={() => void props.refreshBots()}
        onUpdateApprovalMode={props.onUpdateApprovalMode}
        onUpdateGlobalPermissions={props.onUpdateGlobalPermissions}
        onSaved={props.onSaved}
        {...(props.onUpdateBrowserConfig ? { onUpdateBrowserConfig: props.onUpdateBrowserConfig } : {})}
      />
    );
  }
  if (props.location.tab === "channels") {
    return (
      <SettingsChannelsTab
        origin={props.origin}
        onBusyChange={props.setProvidersBusy}
      />
    );
  }
  return (
    <SettingsModelsTab
      engine={props.engine}
      settings={props.settings}
      draftModel={props.draftModel}
      modelQuery={props.modelQuery}
      setModelQuery={props.setModelQuery}
      saving={props.saving}
      saveError={props.saveError}
      notice={props.notice}
      feedbackRef={props.feedbackRef}
      onChooseModel={(modelId) => {
        if (!props.saving && modelId !== props.storedPreferred) {
          props.setDraftModel(modelId);
          void props.onSaveModel(modelId);
        }
      }}
      onRestoreDefault={() => void props.onSaveModel(null)}
    />
  );
}

export function SettingsPageBody(props: SettingsPageBodyProps) {
  if (props.location.page === "device") return <DevicePageContent {...props} />;
  if (props.location.page === "ai") return <AiPageContent {...props} />;
  if (props.location.page === "usage") {
    return (
      <SettingsUsageTab
        tab={props.location.tab === "data" ? "data" : "spend"}
        engine={props.engine}
        daemon={props.daemon}
        desktop={props.desktop}
        usage={props.usage}
        usageState={props.usageState}
        usageError={props.usageError}
        metrics={props.metrics}
        loadUsage={props.loadUsage}
        formatTime={props.formatTime}
      />
    );
  }
  if (props.location.page === "transfer") {
    return (
      <SettingsTransferTab
        daemon={props.daemon}
        storedPreferred={props.storedPreferred}
        profiles={props.profiles}
        keychainReady={props.keychainReady}
        bots={props.bots}
        disabled={props.saving || props.providersBusy}
        setBots={props.setBots}
        upsertLocalProfile={props.upsertLocalProfile}
        refreshProfilesAndEngine={props.refreshProfilesAndEngine}
        refreshBots={props.refreshBots}
        onSaved={props.onSaved}
        {...(props.onBotsImported ? { onBotsImported: props.onBotsImported } : {})}
        onBusyChange={props.setTransferBusy}
      />
    );
  }
  return <SettingsAppearanceTab appearance={props.appearance} setAppearance={props.setAppearance} />;
}
