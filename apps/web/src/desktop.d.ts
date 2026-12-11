interface DesktopInfo {
  mode: "local" | "remote";
  origin?: string;
  workspace?: string;
  dataDirectory?: string;
  version: string;
  roomDirectoryPicker?: boolean;
}

interface DesktopApiKeyEntryStatus {
  configured: boolean;
  needsReauth: boolean;
  bindingFingerprint?: string;
  updatedAt?: number;
  error?: string;
}

interface DesktopApiKeysState {
  available: boolean;
  unavailableReason?: string;
  statusByProfile: Record<string, DesktopApiKeyEntryStatus>;
}

interface DesktopPreflightInfo {
  mode: "local" | "remote";
  workspace: string;
  dataDirectory: string;
  opencodeAvailable: boolean;
  opencodeVersion?: string;
  gitAvailable: boolean;
  gitVersion?: string;
  proxyConfigured: boolean;
  httpProxy?: string;
  httpsProxy?: string;
  noProxy?: string;
}

interface DesktopPreferences {
  minimizeToTray: boolean;
  autoStart: boolean;
  floatingIsland?: boolean;
  httpProxy?: string;
  httpsProxy?: string;
  noProxy?: string;
}

interface DesktopNetworkInfo {
  mode: "local" | "remote";
  origin: string;
  stateDirectory: string;
  lanAddresses: string[];
}

interface DesktopTunnelStatus {
  status: "idle" | "starting" | "running" | "error";
  provider: "cloudflared";
  available: boolean;
  publicUrl?: string;
  error?: string;
  startedAt?: number;
}

interface DesktopUpdateState {
  phase: "idle" | "checking" | "current" | "available" | "downloading" | "downloaded" | "installing" | "error" | "unsupported";
  currentVersion: string;
  installable: boolean;
  version?: string;
  percent?: number;
  error?: string;
}

interface Window {
  asterDesktop?: {
    getInfo(): Promise<DesktopInfo>;
    getNetworkInfo?(): Promise<DesktopNetworkInfo>;
    preflight?(): Promise<DesktopPreflightInfo>;
    pickDirectory?(defaultPath?: string): Promise<{ canceled: boolean; path?: string }>;
    pickRoomDirectory?(roomId: string, defaultPath?: string): Promise<{ canceled: boolean; path?: string }>;
    chooseWorkspace(suggestedPath?: string): Promise<boolean>;
    openDataDirectory(): Promise<void>;
    restart(): Promise<void>;
    acp?: { setEnabled(id: string, enabled: boolean): Promise<boolean> };
    preferences?: {
      get(): Promise<DesktopPreferences>;
      set(patch: Partial<DesktopPreferences>): Promise<DesktopPreferences>;
    };
    island?: {
      status(): Promise<{ visible?: boolean; expanded?: boolean }>;
      toggle(): Promise<boolean>;
      setVisible(visible: boolean): Promise<boolean>;
    };
    tunnel?: {
      status(): Promise<DesktopTunnelStatus>;
      start(): Promise<DesktopTunnelStatus>;
      stop(): Promise<DesktopTunnelStatus>;
    };
    updater?: {
      status(): Promise<DesktopUpdateState>;
      check(): Promise<DesktopUpdateState>;
      download(): Promise<DesktopUpdateState>;
      install(): Promise<DesktopUpdateState>;
    };
    apiKeys?: {
      status(): Promise<DesktopApiKeysState>;
      set(profileId: string, apiKey: string): Promise<DesktopApiKeysState>;
      remove(profileId: string): Promise<DesktopApiKeysState>;
    };
  };
}
