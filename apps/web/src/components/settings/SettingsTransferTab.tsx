import { ArrowDownUp, Check, CircleAlert, Download, LoaderCircle, Upload } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { API_PROTOCOLS } from "../../../../../packages/protocol/src/index.ts";
import { api, readableError } from "../../shared/api";
import type { ApiProfileInfo, ApiProtocol, BotInfo, DaemonStatus, EngineInfo, UserSettings } from "../../shared/types";
import { nextEnvVarName } from "../providerCatalog";
import { buildSettingsExportPayload, exportFileName, parseSettingsImport, type SettingsExportPayload } from "../settingsPrefs";
import { SettingsEcosystemSection } from "./SettingsEcosystemSection";
import { SettingRow, SettingsGroup, SettingsLead, SettingsRows } from "./SettingsPrimitives";

const ENV_VAR_PATTERN = /^ASTER_LLM_KEY_[A-Z0-9_]{1,64}$/;

async function exportSettingsJsonFile(options: {
  storedPreferred?: string | null;
  profiles: ApiProfileInfo[];
  existingBots: BotInfo[] | null;
}): Promise<{ fileName: string; profilesCount: number; botsCount: number; botList: BotInfo[] }> {
  const botList = options.existingBots ?? (await api.bots()).bots;
  const payload = buildSettingsExportPayload({
    ...(options.storedPreferred ? { preferredModel: options.storedPreferred } : {}),
    profiles: options.profiles.map((profile) => ({
      name: profile.name,
      protocol: profile.protocol,
      baseUrl: profile.baseUrl,
      enabled: profile.enabled,
      authMode: profile.authMode,
      ...(profile.envVarName ? { envVarName: profile.envVarName } : {}),
      models: profile.models,
    })),
    bots: botList.map((bot) => ({
      name: bot.name,
      ...(bot.model ? { model: bot.model } : {}),
      ...(bot.instructions ? { instructions: bot.instructions } : {}),
      ...(bot.avatar ? { avatar: bot.avatar } : {}),
      ...(bot.roleDescription ? { roleDescription: bot.roleDescription } : {}),
    })),
  });
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  const fileName = exportFileName();
  link.href = url;
  link.download = fileName;
  link.click();
  URL.revokeObjectURL(url);
  return { fileName, profilesCount: payload.profiles.length, botsCount: payload.bots.length, botList };
}

async function importProfilesFromPreview(
  preview: SettingsExportPayload,
  existingProfiles: ApiProfileInfo[],
  keychainReady: boolean,
  upsertLocalProfile: (profile: ApiProfileInfo) => void,
): Promise<{ created: number; skipped: number }> {
  const existingNames = new Set(existingProfiles.map((item) => item.name.trim().toLowerCase()));
  let created = 0;
  let skipped = 0;
  for (const item of preview.profiles) {
    const name = item.name.trim();
    const baseUrl = item.baseUrl.trim();
    const models = item.models.map((id) => id.trim()).filter(Boolean);
    if (!name || !baseUrl || models.length === 0 || existingNames.has(name.toLowerCase())) {
      skipped += 1;
      continue;
    }
    const protocol: ApiProtocol = typeof item.protocol === "string" && (API_PROTOCOLS as readonly string[]).includes(item.protocol)
      ? (item.protocol as ApiProtocol)
      : "openai-compatible";
    const requestedAuth = item.authMode === "desktop_keychain" && keychainReady ? "desktop_keychain" : "env";
    const envVarName = requestedAuth === "env"
      ? (item.envVarName && ENV_VAR_PATTERN.test(item.envVarName.toUpperCase())
        ? item.envVarName.toUpperCase()
        : nextEnvVarName(existingProfiles, "ASTER_LLM_KEY_IMPORTED"))
      : undefined;
    try {
      const res = await api.createApiProfile({
        name,
        protocol,
        baseUrl,
        models: models.map((id) => ({ id })),
        authMode: requestedAuth,
        ...(envVarName ? { envVarName } : {}),
        enabled: item.enabled !== false,
      });
      upsertLocalProfile(res.profile);
      existingNames.add(name.toLowerCase());
      created += 1;
    } catch {
      skipped += 1;
    }
  }
  return { created, skipped };
}

async function importBotsFromPreview(preview: SettingsExportPayload): Promise<{ applied: number; skipped: number }> {
  const currentBots = (await api.bots()).bots;
  const byName = new Map(currentBots.map((item) => [item.name.trim().toLowerCase(), item]));
  let applied = 0;
  let skipped = 0;
  for (const item of preview.bots) {
    const name = item.name.trim();
    if (!name) { skipped += 1; continue; }
    const existing = byName.get(name.toLowerCase());
    try {
      if (existing) {
        await api.updateBot(existing.id, {
          ...(item.model ? { model: item.model } : {}),
          ...(item.instructions !== undefined ? { instructions: item.instructions } : {}),
          ...(item.avatar !== undefined ? { avatar: item.avatar } : {}),
          ...(item.roleDescription !== undefined ? { roleDescription: item.roleDescription } : {}),
        });
      } else {
        const created = await api.createBot({
          name,
          ...(item.model ? { model: item.model } : {}),
          ...(item.instructions ? { instructions: item.instructions } : {}),
          ...(item.avatar ? { avatar: item.avatar } : {}),
          ...(item.roleDescription ? { roleDescription: item.roleDescription } : {}),
        });
        byName.set(name.toLowerCase(), created.bot);
      }
      applied += 1;
    } catch {
      skipped += 1;
    }
  }
  return { applied, skipped };
}

async function executeSettingsImportPlan(options: {
  preview: SettingsExportPayload;
  applyModel: boolean;
  applyProfiles: boolean;
  applyBots: boolean;
  profiles: ApiProfileInfo[];
  keychainReady: boolean;
  upsertLocalProfile: (profile: ApiProfileInfo) => void;
  refreshProfilesAndEngine: () => Promise<void>;
  refreshBots: () => Promise<void>;
  onSaved: (settings: UserSettings, engine: EngineInfo) => void;
  onBotsImported?: () => void;
}): Promise<string> {
  const parts: string[] = [];
  if (options.applyModel) {
    const preferred = options.preview.settings.userPreferredDefaultModel ?? null;
    const result = await api.updateSettings(preferred);
    options.onSaved(result.settings, result.engine);
    parts.push(`默认模型：${preferred ?? "执行端默认"}`);
  }
  if (options.applyProfiles) {
    const res = await importProfilesFromPreview(options.preview, options.profiles, options.keychainReady, options.upsertLocalProfile);
    if (res.created > 0) await options.refreshProfilesAndEngine().catch(() => {});
    parts.push(`API 配置新增 ${res.created} 个${res.skipped > 0 ? `（跳过 ${res.skipped} 个）` : ""}`);
  }
  if (options.applyBots) {
    const res = await importBotsFromPreview(options.preview);
    if (res.applied > 0) {
      await options.refreshBots().catch(() => {});
      options.onBotsImported?.();
    }
    parts.push(`机器人同步 ${res.applied} 个${res.skipped > 0 ? `（跳过 ${res.skipped} 个）` : ""}`);
  }
  return `已应用导入（${parts.join("；")}）。密钥需在本机重新填写。`;
}

function ImportPreviewPanel({
  preview,
  busy,
  saving,
  applyModel,
  applyProfiles,
  applyBots,
  onChangeApplyModel,
  onChangeApplyProfiles,
  onChangeApplyBots,
  onApply,
  onCancel,
}: {
  preview: SettingsExportPayload;
  busy: boolean;
  saving: boolean;
  applyModel: boolean;
  applyProfiles: boolean;
  applyBots: boolean;
  onChangeApplyModel: (checked: boolean) => void;
  onChangeApplyProfiles: (checked: boolean) => void;
  onChangeApplyBots: (checked: boolean) => void;
  onApply: () => void;
  onCancel: () => void;
}) {
  return (
    <SettingsGroup label="导入预览" footnote="密钥不会随文件导入，新增接口需在本机重新填写密钥。">
      <section className="settings-card">
        <dl className="settings-rows">
          <div><dt>导出时间</dt><dd>{preview.exportedAt ? new Date(preview.exportedAt).toLocaleString("zh-CN") : "未记录"}</dd></div>
          <div><dt>默认模型</dt><dd><code>{preview.settings.userPreferredDefaultModel || "未设置"}</code></dd></div>
          <div><dt>API 接口</dt><dd>{preview.profiles.length} 个</dd></div>
          <div><dt>机器人</dt><dd>{preview.bots.length} 个</dd></div>
        </dl>
        <div className="settings-import-options">
          {preview.settings.userPreferredDefaultModel !== undefined && (
            <label className="settings-check-row">
              <input type="checkbox" checked={applyModel} disabled={busy} onChange={(e) => onChangeApplyModel(e.target.checked)} />
              <span>恢复默认模型</span>
            </label>
          )}
          {preview.profiles.length > 0 && (
            <label className="settings-check-row">
              <input type="checkbox" checked={applyProfiles} disabled={busy} onChange={(e) => onChangeApplyProfiles(e.target.checked)} />
              <span>导入新增的 API 接口（同名项保留原样）</span>
            </label>
          )}
          {preview.bots.length > 0 && (
            <label className="settings-check-row">
              <input type="checkbox" checked={applyBots} disabled={busy} onChange={(e) => onChangeApplyBots(e.target.checked)} />
              <span>同步机器人配置</span>
            </label>
          )}
        </div>
        <div className="settings-actions">
          <button type="button" className="settings-inline-button is-primary" onClick={onApply} disabled={busy}>
            {saving ? <LoaderCircle className="spin" size={14} /> : <Check size={14} />} 应用选中项
          </button>
          <button type="button" className="settings-inline-button" onClick={onCancel} disabled={busy}>取消</button>
        </div>
      </section>
    </SettingsGroup>
  );
}

export function SettingsTransferTab({
  daemon,
  storedPreferred,
  profiles,
  keychainReady,
  bots,
  disabled,
  setBots,
  upsertLocalProfile,
  refreshProfilesAndEngine,
  refreshBots,
  onSaved,
  onBotsImported,
  onBusyChange,
}: {
  daemon: DaemonStatus;
  storedPreferred?: string | null;
  profiles: ApiProfileInfo[];
  keychainReady: boolean;
  bots: BotInfo[] | null;
  disabled: boolean;
  setBots: (next: BotInfo[]) => void;
  upsertLocalProfile: (profile: ApiProfileInfo) => void;
  refreshProfilesAndEngine: () => Promise<void>;
  refreshBots: () => Promise<void>;
  onSaved: (settings: UserSettings, engine: EngineInfo) => void;
  onBotsImported?: () => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const [transferNotice, setTransferNotice] = useState("");
  const [transferError, setTransferError] = useState("");
  const [importPreview, setImportPreview] = useState<SettingsExportPayload | null>(null);
  const [importApplyModel, setImportApplyModel] = useState(true);
  const [importApplyProfiles, setImportApplyProfiles] = useState(true);
  const [importApplyBots, setImportApplyBots] = useState(true);
  const [importing, setImporting] = useState(false);
  const importRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      onBusyChange(false);
    };
  }, [onBusyChange]);

  useEffect(() => {
    onBusyChange(importing);
  }, [importing, onBusyChange]);

  const busy = disabled || importing;

  const downloadSettings = async () => {
    setTransferError("");
    setTransferNotice("");
    try {
      const res = await exportSettingsJsonFile({ storedPreferred, profiles, existingBots: bots });
      if (!bots) setBots(res.botList);
      if (mountedRef.current) {
        setTransferNotice(`已导出 ${res.fileName}：${res.profilesCount} 个 API 档案、${res.botsCount} 个机器人；不含密钥。`);
      }
    } catch (error) {
      if (mountedRef.current) setTransferError(readableError(error, "导出设置失败。"));
    }
  };

  const readImportFile = async (file: File | undefined) => {
    setTransferError("");
    setTransferNotice("");
    setImportPreview(null);
    if (!file) return;
    try {
      const payload = parseSettingsImport(await file.text());
      setImportPreview(payload);
      setImportApplyModel(payload.settings.userPreferredDefaultModel !== undefined);
      setImportApplyProfiles(payload.profiles.length > 0);
      setImportApplyBots(payload.bots.length > 0);
      setTransferNotice(`已读取 ${file.name}，请确认导入范围后再应用。`);
    } catch (error) {
      setTransferError(readableError(error, "读取设置文件失败。"));
    }
  };

  const applyImport = async () => {
    if (!importPreview || busy) return;
    const applyModel = importApplyModel && importPreview.settings.userPreferredDefaultModel !== undefined;
    const applyProfiles = importApplyProfiles && importPreview.profiles.length > 0;
    const applyBots = importApplyBots && importPreview.bots.length > 0;
    if (!applyModel && !applyProfiles && !applyBots) {
      setTransferError("请至少勾选一项可应用的配置。");
      return;
    }

    setImporting(true);
    setTransferError("");
    setTransferNotice("");
    try {
      const summary = await executeSettingsImportPlan({
        preview: importPreview,
        applyModel,
        applyProfiles,
        applyBots,
        profiles,
        keychainReady,
        upsertLocalProfile,
        refreshProfilesAndEngine,
        refreshBots,
        onSaved: (nextSettings, nextEngine) => { if (mountedRef.current) onSaved(nextSettings, nextEngine); },
        ...(onBotsImported ? { onBotsImported } : {}),
      });
      if (!mountedRef.current) return;
      setTransferNotice(summary);
      setImportPreview(null);
    } catch (error) {
      if (mountedRef.current) setTransferError(readableError(error, "应用导入失败，部分或全部设置未改变。"));
    } finally {
      if (mountedRef.current) setImporting(false);
    }
  };

  const feedbackMessage = transferError
    ? <p className="settings-error" role="alert" style={{ margin: 0 }}><CircleAlert size={15} /><span>{transferError}</span></p>
    : transferNotice
      ? <p className="settings-success" role="status" style={{ margin: 0 }}><Check size={15} /><span>{transferNotice}</span></p>
      : undefined;

  return (
    <>
      <SettingsLead>从其他 AI 工具导入扩展，或备份和还原当前设置。</SettingsLead>
      <SettingsEcosystemSection daemonOnline={daemon.online} disabled={busy} />
      <SettingsGroup label="配置文件备份" anchor="transfer-actions">
        <SettingsRows>
          <SettingRow
            icon={ArrowDownUp}
            tone="teal"
            title="导入与导出设置"
            subtitle="包含默认模型、接口地址与机器人配置（不含任何密钥）"
            message={feedbackMessage}
          >
            <div className="settings-inline-actions">
              <button type="button" className="settings-inline-button" disabled={busy} onClick={() => void downloadSettings()}>
                <Download size={14} /> 导出 JSON
              </button>
              <button type="button" className="settings-inline-button" disabled={busy} onClick={() => importRef.current?.click()}>
                <Upload size={14} /> 导入文件…
              </button>
              <input
                ref={importRef}
                type="file"
                accept="application/json,.json"
                hidden
                onChange={(event) => void readImportFile(event.target.files?.[0])}
              />
            </div>
          </SettingRow>
        </SettingsRows>
      </SettingsGroup>
      {importPreview && (
        <ImportPreviewPanel
          preview={importPreview}
          busy={busy}
          saving={importing}
          applyModel={importApplyModel}
          applyProfiles={importApplyProfiles}
          applyBots={importApplyBots}
          onChangeApplyModel={setImportApplyModel}
          onChangeApplyProfiles={setImportApplyProfiles}
          onChangeApplyBots={setImportApplyBots}
          onApply={() => void applyImport()}
          onCancel={() => setImportPreview(null)}
        />
      )}
    </>
  );
}
