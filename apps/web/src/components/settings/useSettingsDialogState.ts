import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, readableError } from "../../shared/api";
import type { ApiProfileInfo, BotInfo, EngineInfo, EngineUsageInfo, GoalMetrics, UserSettings } from "../../shared/types";
import {
  canUseDesktopKeychain,
  preferredModelValue,
  sameSettingsLocation,
  searchSettings,
  type SectionId,
  type SettingsLocation,
  type SettingsSearchHit,
  normalizeSectionId,
} from "../settingsModel";

export function useDesktopPreferences(mountedRef: React.MutableRefObject<boolean>) {
  const [desktopPrefs, setDesktopPrefs] = useState<DesktopPreferences | null>(null);
  const [desktopPrefsBusy, setDesktopPrefsBusy] = useState(false);

  useEffect(() => {
    const getPrefs = window.asterDesktop?.preferences?.get;
    if (!getPrefs) return;
    void getPrefs()
      .then((prefs) => { if (mountedRef.current) setDesktopPrefs(prefs); })
      .catch(() => {});
  }, [mountedRef]);

  const updateDesktopPref = useCallback((patch: Partial<DesktopPreferences>) => {
    const setPrefs = window.asterDesktop?.preferences?.set;
    if (!setPrefs) return;
    setDesktopPrefsBusy(true);
    void setPrefs(patch)
      .then((updated) => { if (mountedRef.current) setDesktopPrefs(updated); })
      .finally(() => { if (mountedRef.current) setDesktopPrefsBusy(false); });
  }, [mountedRef]);

  return { desktopPrefs, desktopPrefsBusy, updateDesktopPref };
}

export function useKeychainAndProfiles(
  engine: EngineInfo,
  desktop: DesktopInfo | null | undefined,
  onSaved: (settings: UserSettings, engine: EngineInfo) => void,
  mountedRef: React.MutableRefObject<boolean>,
) {
  const [profiles, setProfiles] = useState<ApiProfileInfo[]>(() => engine.apiProfiles ?? []);
  const [workerInstanceId, setWorkerInstanceId] = useState(() => engine.workerInstanceId ?? "");
  const [keychainState, setKeychainState] = useState<DesktopApiKeysState | null>(null);
  const [keychainError, setKeychainError] = useState("");

  const desktopApi = typeof window !== "undefined" ? window.asterDesktop : undefined;
  const keychainAllowed = canUseDesktopKeychain(desktop, desktopApi);
  const keychainReady = Boolean(keychainAllowed && keychainState?.available === true);

  const upsertLocalProfile = useCallback((profile: ApiProfileInfo) => {
    setProfiles((current) => {
      const index = current.findIndex((item) => item.id === profile.id);
      if (index < 0) return [...current, profile];
      const next = [...current];
      next[index] = profile;
      return next;
    });
  }, []);

  const refreshKeychainStatus = useCallback(async () => {
    const apiKeys = window.asterDesktop?.apiKeys;
    if (!keychainAllowed || !apiKeys) return;
    try {
      const status = await apiKeys.status();
      if (mountedRef.current) setKeychainState(status);
    } catch (error) {
      if (mountedRef.current) setKeychainError(readableError(error, "读取系统保险箱状态失败。"));
    }
  }, [keychainAllowed, mountedRef]);

  const refreshProfilesAndEngine = useCallback(async () => {
    const [settingsRes, profileRes] = await Promise.all([api.settings(), api.apiProfiles()]);
    if (!mountedRef.current) return;
    setProfiles(profileRes.profiles);
    setWorkerInstanceId(profileRes.workerInstanceId);
    onSaved(settingsRes.settings, settingsRes.engine);
    if (keychainAllowed) await refreshKeychainStatus();
  }, [keychainAllowed, onSaved, refreshKeychainStatus, mountedRef]);

  useEffect(() => {
    void api.apiProfiles()
      .then((res) => {
        if (!mountedRef.current) return;
        setProfiles(res.profiles);
        setWorkerInstanceId(res.workerInstanceId);
      })
      .catch(() => {});
    if (keychainAllowed) void refreshKeychainStatus();
  }, [keychainAllowed, refreshKeychainStatus, mountedRef]);

  useEffect(() => {
    if (engine.apiProfiles) setProfiles(engine.apiProfiles);
    if (engine.workerInstanceId) setWorkerInstanceId(engine.workerInstanceId);
  }, [engine.apiProfiles, engine.workerInstanceId]);

  return {
    profiles,
    workerInstanceId,
    setWorkerInstanceId,
    keychainAllowed,
    keychainReady,
    keychainState,
    setKeychainState,
    keychainError,
    setKeychainError,
    upsertLocalProfile,
    refreshProfilesAndEngine,
  };
}

export function useUsageAndBotsLoader(
  location: SettingsLocation,
  mountedRef: React.MutableRefObject<boolean>,
) {
  const [bots, setBots] = useState<BotInfo[] | null>(null);
  const [botsError, setBotsError] = useState("");
  const [usage, setUsage] = useState<EngineUsageInfo | null>(null);
  const [usageState, setUsageState] = useState<"idle" | "loading" | "ok" | "error">("idle");
  const [usageError, setUsageError] = useState("");
  const [metrics, setMetrics] = useState<GoalMetrics | null>(null);
  const usageInFlightRef = useRef(false);

  const refreshBots = useCallback(async () => {
    setBotsError("");
    try {
      const res = await api.bots();
      if (mountedRef.current) setBots(res.bots);
    } catch (error) {
      if (mountedRef.current) setBotsError(readableError(error, "读取机器人列表失败。"));
    }
  }, [mountedRef]);

  const loadUsage = useCallback(async () => {
    if (usageInFlightRef.current) return;
    usageInFlightRef.current = true;
    setUsageState("loading");
    setUsageError("");
    try {
      const [usageRes, metricsRes] = await Promise.all([api.engineUsage(), api.metrics()]);
      if (!mountedRef.current) return;
      setUsage(usageRes.usage);
      setMetrics(metricsRes.metrics);
      setUsageState("ok");
    } catch (error) {
      if (!mountedRef.current) return;
      setUsageError(readableError(error, "读取本机用量失败。"));
      setUsageState("error");
    } finally {
      usageInFlightRef.current = false;
    }
  }, [mountedRef]);

  useEffect(() => {
    if (location.page === "ai" && location.tab === "bots" && bots === null) void refreshBots();
  }, [location.page, location.tab, bots, refreshBots]);

  useEffect(() => {
    if (location.page === "usage" && usageState === "idle") void loadUsage();
  }, [location.page, usageState, loadUsage]);

  return { bots, setBots, botsError, refreshBots, usage, usageState, usageError, metrics, loadUsage };
}

export function useSettingsNavigation(
  initialSection: SectionId | undefined,
  busy: boolean,
  dialogRef: React.RefObject<HTMLElement | null>,
) {
  const [query, setQuery] = useState("");
  const [location, setLocation] = useState<SettingsLocation>(() => normalizeSectionId(initialSection));
  const [scrollAnchor, setScrollAnchor] = useState<string | null>(() => normalizeSectionId(initialSection).anchor ?? null);
  const autoLocatedQueryRef = useRef("");
  const searchHits = useMemo(() => searchSettings(query), [query]);

  const navigateTo = useCallback((next: SettingsLocation) => {
    if (busy) return;
    if (sameSettingsLocation(next, location)) {
      if (next.anchor) setScrollAnchor(next.anchor);
      return;
    }
    setLocation(next);
    setScrollAnchor(next.anchor ?? null);
  }, [busy, location]);

  const selectSearchHit = useCallback((hit: SettingsSearchHit) => {
    setQuery("");
    autoLocatedQueryRef.current = "";
    navigateTo({ page: hit.page, tab: hit.tab, ...(hit.anchor ? { anchor: hit.anchor } : {}) });
  }, [navigateTo]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) { autoLocatedQueryRef.current = ""; return; }
    if (busy || searchHits.length === 0 || autoLocatedQueryRef.current === trimmed) return;
    autoLocatedQueryRef.current = trimmed;
    const first = searchHits[0]!;
    if (sameSettingsLocation(first, location)) return;
    setLocation({ page: first.page, tab: first.tab, ...(first.anchor ? { anchor: first.anchor } : {}) });
    setScrollAnchor(first.anchor ?? null);
  }, [query, busy, searchHits, location]);

  useEffect(() => {
    if (!scrollAnchor) return;
    const frame = requestAnimationFrame(() => {
      const container = dialogRef.current;
      const el = container?.querySelector<HTMLElement>(`[data-settings-anchor="${scrollAnchor}"]`);
      el?.scrollIntoView({ block: "start" });
    });
    return () => cancelAnimationFrame(frame);
  }, [scrollAnchor, location.page, location.tab, dialogRef]);

  return { query, setQuery, location, searchHits, navigateTo, selectSearchHit };
}

export function useSettingsModelPreference(
  engine: EngineInfo,
  onSaved: (settings: UserSettings, engine: EngineInfo) => void,
  mountedRef: React.MutableRefObject<boolean>,
) {
  const [draftModel, setDraftModel] = useState(() => preferredModelValue(engine));
  const [modelQuery, setModelQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [notice, setNotice] = useState("");
  const feedbackRef = useRef<HTMLParagraphElement | null>(null);
  const modelSignature = `${engine.defaultModel}|${engine.preferredDefaultModel ?? ""}|${engine.models.map((m) => `${m.id}:${m.executable ?? ""}`).join(",")}`;

  useEffect(() => {
    setDraftModel(preferredModelValue(engine));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelSignature]);

  useEffect(() => {
    if (saveError) feedbackRef.current?.scrollIntoView({ block: "nearest" });
  }, [saveError]);

  const saveModel = async (value: string | null) => {
    if (saving) return;
    setSaving(true);
    setSaveError("");
    setNotice("");
    try {
      const result = await api.updateSettings(value);
      if (!mountedRef.current) return;
      onSaved(result.settings, result.engine);
      setNotice(value === null ? "已恢复为默认模型。" : "已保存。新会话会使用所选模型，旧会话保持不变。");
    } catch (error) {
      if (!mountedRef.current) return;
      setSaveError(readableError(error, "保存失败，默认模型偏好未改变。"));
      setDraftModel(preferredModelValue(engine));
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  return { draftModel, setDraftModel, modelQuery, setModelQuery, saving, setSaving, saveError, notice, feedbackRef, saveModel };
}
