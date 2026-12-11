import { CircleAlert, Plus, SlidersHorizontal, X } from "lucide-react";
import type { Dispatch, FormEvent, SetStateAction } from "react";
import type { ApiAuthMode, ApiProfileInfo, ApiProtocol } from "../../shared/types";
import {
  envVarConflict,
  nextEnvVarName,
  type ModelDraft,
  type ProviderPreset,
  type ProviderPresetId,
} from "../providerCatalog";

export interface ProfileFormState {
  editingId: string | null;
  presetId: ProviderPresetId | null;
  expectedVersion: number;
  name: string;
  protocol: ApiProtocol;
  baseUrl: string;
  models: ModelDraft[];
  authMode: ApiAuthMode;
  envVarName: string;
  envVarNameOriginal: string | null;
  enabled: boolean;
  advanced: boolean;
}

function updateModelDraft(
  current: ProfileFormState | null,
  index: number,
  patch: Partial<ModelDraft>,
): ProfileFormState | null {
  if (!current) return current;
  return {
    ...current,
    models: current.models.map((item, idx) => (idx === index ? { ...item, ...patch } : item)),
  };
}

function ProfileModelEditor({
  models,
  busy,
  setForm,
}: {
  models: ModelDraft[];
  busy: boolean;
  setForm: Dispatch<SetStateAction<ProfileFormState | null>>;
}) {
  return (
    <div className="api-model-editor">
      <div className="api-model-editor-head">
        <span>模型（已内置常用模型，可按需增删）</span>
        <button
          type="button"
          className="settings-inline-button"
          disabled={busy}
          onClick={() => setForm((cur) => (cur ? { ...cur, models: [...cur.models, { id: "", label: "", maxOutputTokens: "" }] } : cur))}
        >
          <Plus size={12} /> 添加模型
        </button>
      </div>
      {models.map((model, index) => (
        <div className="api-model-row" key={index}>
          <input
            type="text"
            aria-label={`第 ${index + 1} 个模型 ID`}
            value={model.id}
            disabled={busy}
            onChange={(e) => setForm((cur) => updateModelDraft(cur, index, { id: e.target.value }))}
            placeholder="模型 ID，例如 gpt-6.1-sol"
          />
          <input
            type="text"
            aria-label={`第 ${index + 1} 个模型显示名称`}
            value={model.label}
            disabled={busy}
            onChange={(e) => setForm((cur) => updateModelDraft(cur, index, { label: e.target.value }))}
            placeholder="显示名称（可选）"
          />
          <input
            type="text"
            inputMode="numeric"
            aria-label={`第 ${index + 1} 个模型最大输出 tokens`}
            value={model.maxOutputTokens}
            disabled={busy}
            onChange={(e) => setForm((cur) => updateModelDraft(cur, index, { maxOutputTokens: e.target.value }))}
            placeholder="最大输出 tokens（可选）"
          />
          <button
            type="button"
            className="settings-inline-button"
            aria-label={`删除第 ${index + 1} 个模型`}
            disabled={busy || models.length <= 1}
            onClick={() => setForm((cur) => (cur ? { ...cur, models: cur.models.filter((_, idx) => idx !== index) } : cur))}
          >
            <X size={12} />
          </button>
        </div>
      ))}
    </div>
  );
}

function ProfileAdvancedFields({
  form,
  profiles,
  preset,
  busy,
  keychainAllowed,
  setForm,
}: {
  form: ProfileFormState;
  profiles: ApiProfileInfo[];
  preset: ProviderPreset | null;
  busy: boolean;
  keychainAllowed: boolean;
  setForm: Dispatch<SetStateAction<ProfileFormState | null>>;
}) {
  const envConflict = form.authMode === "env" ? envVarConflict(profiles, form.envVarName, form.editingId) : null;
  const keepExistingConflict = Boolean(
    form.envVarNameOriginal && form.envVarNameOriginal.toUpperCase() === form.envVarName.trim().toUpperCase(),
  );

  return (
    <>
      <label>
        接口地址（Base URL）
        <input
          type="url"
          value={form.baseUrl}
          disabled={busy}
          onChange={(e) => setForm((cur) => (cur ? { ...cur, baseUrl: e.target.value } : cur))}
          placeholder="https://api.deepseek.com"
          required
        />
        <small className="settings-muted">支持 HTTPS 或本机地址，修改后需重新测试连接。</small>
      </label>
      <div className="api-profile-form-grid">
        <label>
          协议类型
          <select
            value={form.protocol}
            disabled={busy}
            onChange={(e) => setForm((cur) => (cur ? { ...cur, protocol: e.target.value as ApiProtocol } : cur))}
          >
            <option value="openai-compatible">OpenAI 兼容接口（/chat/completions）</option>
            <option value="anthropic-messages">Anthropic 原生接口（/v1/messages）</option>
            <option value="google-generative-ai">Google Gemini 原生接口（/v1beta）</option>
          </select>
        </label>
        <label>
          密钥保存方式
          <select
            value={form.authMode}
            disabled={busy}
            onChange={(e) => setForm((cur) => {
              if (!cur) return cur;
              const authMode = e.target.value as ApiAuthMode;
              const envVarName = authMode === "env" && !cur.envVarName
                ? nextEnvVarName(profiles, preset?.envVar ?? "ASTER_LLM_KEY_CUSTOM", cur.editingId)
                : cur.envVarName;
              return { ...cur, authMode, envVarName };
            })}
          >
            <option value="env">系统环境变量（ASTER_LLM_KEY_*）</option>
            {keychainAllowed && <option value="desktop_keychain">本机系统保险箱（推荐）</option>}
            {!keychainAllowed && form.authMode === "desktop_keychain" && (
              <option value="desktop_keychain">本机系统保险箱（当前模式不可用）</option>
            )}
          </select>
        </label>
      </div>
      {form.authMode === "env" && (
        <label>
          环境变量名
          <input
            type="text"
            value={form.envVarName}
            disabled={busy}
            onChange={(e) => setForm((cur) => (cur ? { ...cur, envVarName: e.target.value.toUpperCase() } : cur))}
            placeholder="ASTER_LLM_KEY_DEEPSEEK"
            required
          />
          {envConflict && (
            <small className="settings-inline-warning">
              <CircleAlert size={12} /> 环境变量名已被「{envConflict.name}」使用
              {keepExistingConflict ? "（既有重复配置，保存其他字段不会被阻断）" : "，保存前请换一个名称"}。
            </small>
          )}
        </label>
      )}
      <label className="api-profile-checkbox">
        <input
          type="checkbox"
          checked={form.enabled}
          disabled={busy}
          onChange={(e) => setForm((cur) => (cur ? { ...cur, enabled: e.target.checked } : cur))}
        />
        <span>启用该配置</span>
      </label>
    </>
  );
}

export function ProfileFormPanel({
  form,
  setForm,
  profiles,
  preset,
  busy,
  keychainAllowed,
  onSubmit,
}: {
  form: ProfileFormState;
  setForm: Dispatch<SetStateAction<ProfileFormState | null>>;
  profiles: ApiProfileInfo[];
  preset: ProviderPreset | null;
  busy: boolean;
  keychainAllowed: boolean;
  onSubmit: (event: FormEvent) => void;
}) {
  const title = form.editingId
    ? `编辑「${form.name || "配置"}」`
    : preset
      ? `添加 ${preset.name} 配置`
      : "添加自定义接口";

  return (
    <form className="api-profile-form" onSubmit={onSubmit}>
      <h4>{title}</h4>
      <label>
        配置名称
        <input
          type="text"
          value={form.name}
          disabled={busy}
          maxLength={60}
          onChange={(e) => setForm((cur) => (cur ? { ...cur, name: e.target.value } : cur))}
          placeholder="例如：DeepSeek 工作账号"
          required
        />
      </label>

      <ProfileModelEditor models={form.models} busy={busy} setForm={setForm} />

      <div className="provider-actions">
        <button
          type="button"
          className="settings-inline-button"
          disabled={busy}
          onClick={() => setForm((cur) => (cur ? { ...cur, advanced: !cur.advanced } : cur))}
        >
          <SlidersHorizontal size={12} /> {form.advanced ? "收起高级设置" : "高级设置"}
        </button>
        <span className="settings-muted">
          {form.authMode === "env" ? "密钥从环境变量读取" : "密钥加密保存在本机保险箱"}
        </span>
      </div>

      {form.advanced && (
        <ProfileAdvancedFields
          form={form}
          profiles={profiles}
          preset={preset}
          busy={busy}
          keychainAllowed={keychainAllowed}
          setForm={setForm}
        />
      )}

      <div className="api-profile-form-actions">
        <button type="submit" className="settings-inline-button is-primary" disabled={busy}>
          {busy ? "保存中…" : (form.editingId ? "保存修改" : "保存配置")}
        </button>
        <button type="button" className="settings-inline-button" disabled={busy} onClick={() => setForm(null)}>
          取消
        </button>
      </div>
    </form>
  );
}
