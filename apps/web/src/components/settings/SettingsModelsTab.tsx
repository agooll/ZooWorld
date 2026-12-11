import { Check, CircleAlert, Cpu, LoaderCircle, Search, Sparkles, X } from "lucide-react";
import { useMemo, type RefObject } from "react";
import type { EngineInfo, UserSettings } from "../../shared/types";
import { canRestoreDaemonDefault, filterModelGroups, groupModelsByProvider } from "../settingsModel";
import { displayModelLabel, formatModelCodeTag } from "../uiLayout";
import { SettingsLead } from "./SettingsPrimitives";

type ProviderGroup = ReturnType<typeof groupModelsByProvider>[number];

function ModelProviderSection({
  provider,
  draftModel,
  saving,
  onChooseModel,
}: {
  provider: ProviderGroup;
  draftModel: string;
  saving: boolean;
  onChooseModel: (modelId: string) => void;
}) {
  return (
    <div className="settings-model-group">
      <div className="settings-model-group-label">
        <span>{provider.id.startsWith("pi:") ? "API 接口" : provider.id}</span>
        <small>{provider.models.length}</small>
      </div>
      {provider.models.map((model) => {
        const selected = model.id === draftModel;
        const unready = model.executable === false;
        return (
          <button
            type="button"
            aria-pressed={selected}
            key={model.id}
            className={`settings-model-option ${selected ? "is-active" : ""} ${unready ? "is-unready" : ""}`}
            disabled={saving}
            onClick={() => onChooseModel(model.id)}
            title={model.unavailableReason ? `${formatModelCodeTag(model.id)} · ${model.unavailableReason}` : (selected ? "当前默认模型" : `设为默认：${formatModelCodeTag(model.id)}`)}
          >
            <span className="settings-model-option-copy">
              <strong>{model.label}</strong>
              <code>{formatModelCodeTag(model.id)}</code>
              {unready && model.unavailableReason && (
                <small className="settings-model-unready-reason">{model.unavailableReason}</small>
              )}
            </span>
            {model.free && <em>免费</em>}
            {selected && <Check size={15} />}
          </button>
        );
      })}
    </div>
  );
}

function ModelWarnings({
  engine,
  storedPreferred,
  preferredAvailable,
  preferredReason,
}: {
  engine: EngineInfo;
  storedPreferred?: string | null;
  preferredAvailable: boolean;
  preferredReason?: string;
}) {
  const unavailableGroups = engine.unavailableModelGroups ?? [];
  return (
    <>
      {unavailableGroups.length > 0 && (
        <div className="settings-muted" role="status">
          <p>以下提供方暂不可用：</p>
          <ul>
            {unavailableGroups.map((group) => (
              <li key={group.id}><strong>{group.label}</strong>：{group.reason}</li>
            ))}
          </ul>
        </div>
      )}
      {storedPreferred && !preferredAvailable && (
        <p className="settings-warning" role="status">
          <CircleAlert size={15} />
          <span>{engine.defaultModelFallbackReason || "原默认模型已不可用，新会话暂用默认模型。"}</span>
        </p>
      )}
      {storedPreferred && preferredAvailable && preferredReason !== undefined && (
        <p className="settings-warning" role="status">
          <CircleAlert size={15} />
          <span>已选模型 <code>{displayModelLabel(storedPreferred, engine.models)}</code> 尚未就绪：{preferredReason || "请先配置密钥或启动本地服务。"}</span>
        </p>
      )}
    </>
  );
}

export function SettingsModelsTab({
  engine,
  settings,
  draftModel,
  modelQuery,
  setModelQuery,
  saving,
  saveError,
  notice,
  feedbackRef,
  onChooseModel,
  onRestoreDefault,
}: {
  engine: EngineInfo;
  settings: UserSettings;
  draftModel: string;
  modelQuery: string;
  setModelQuery: (q: string) => void;
  saving: boolean;
  saveError: string;
  notice: string;
  feedbackRef: RefObject<HTMLParagraphElement | null>;
  onChooseModel: (modelId: string) => void;
  onRestoreDefault: () => void;
}) {
  const providers = useMemo(() => groupModelsByProvider(engine.models), [engine.models]);
  const filteredProviders = useMemo(() => filterModelGroups(providers, modelQuery), [providers, modelQuery]);
  const storedPreferred = engine.preferredDefaultModel ?? settings.userPreferredDefaultModel;
  const preferredOption = storedPreferred ? engine.models.find((m) => m.id === storedPreferred) : undefined;
  const currentModel = engine.models.find((m) => m.id === draftModel);
  const canRestoreDefault = canRestoreDaemonDefault(storedPreferred);

  return (
    <>
      <SettingsLead>新对话默认使用这里的模型，已有对话保持不变。</SettingsLead>
      <section className="settings-card settings-model-hero" data-settings-anchor="default-model">
        <div className="settings-model-hero-head">
          <div><h3><Sparkles size={16} /> 当前默认模型</h3></div>
          {canRestoreDefault && (
            <button type="button" className="settings-inline-button" disabled={saving} onClick={onRestoreDefault}>
              恢复默认
            </button>
          )}
        </div>

        <div className="settings-current-model">
          <span className="settings-current-icon"><Cpu size={17} /></span>
          <div>
            <span className="settings-current-label">默认</span>
            <strong>{currentModel?.label ?? (draftModel ? displayModelLabel(draftModel, engine.models) : "未选择")}</strong>
            <code>{formatModelCodeTag(draftModel)}</code>
          </div>
          {saving && <LoaderCircle className="spin" size={17} />}
        </div>

        {saveError && (
          <p ref={feedbackRef} className="settings-error settings-feedback-banner" role="alert">
            <CircleAlert size={15} /><span>{saveError}</span>
          </p>
        )}
        {notice && (
          <p className="settings-success settings-feedback-banner" role="status">
            <Check size={15} /><span>{notice}</span>
          </p>
        )}

        {engine.models.length === 0 ? (
          <div className="settings-empty"><CircleAlert size={18} /><span>还没有可用模型，请先在「AI 提供方」添加密钥或连接本地引擎。</span></div>
        ) : (
          <>
            <label className="settings-model-search">
              <Search size={15} />
              <input
                type="text"
                value={modelQuery}
                disabled={saving}
                onChange={(e) => setModelQuery(e.target.value)}
                placeholder="搜索模型或提供方…"
                aria-label="搜索可用模型"
              />
              {modelQuery && (
                <button type="button" disabled={saving} onClick={() => setModelQuery("")} aria-label="清除模型搜索" title="清除搜索">
                  <X size={13} />
                </button>
              )}
            </label>

            {filteredProviders.length === 0 ? (
              <div className="settings-empty">
                <Search size={18} />
                <span>没有匹配「{modelQuery}」的模型。</span>
                <button type="button" className="settings-inline-button" onClick={() => setModelQuery("")}>清空</button>
              </div>
            ) : (
              <div className="settings-model-picker" role="group" aria-label="可用模型">
                {filteredProviders.map((provider) => (
                  <ModelProviderSection
                    key={provider.id}
                    provider={provider}
                    draftModel={draftModel}
                    saving={saving}
                    onChooseModel={onChooseModel}
                  />
                ))}
              </div>
            )}
          </>
        )}

        <ModelWarnings
          engine={engine}
          storedPreferred={storedPreferred}
          preferredAvailable={Boolean(preferredOption)}
          preferredReason={preferredOption?.executable === false ? (preferredOption.unavailableReason ?? "") : undefined}
        />
      </section>
    </>
  );
}
