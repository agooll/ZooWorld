import { ChevronLeft, ChevronRight, LoaderCircle, Sparkles, Wand2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  isUnassignedOrLegacyAvatar,
  pickUniqueBotAnimalAvatar,
  resolveBotAvatarTone,
} from "../../../../packages/protocol/src/index.ts";
import { useOverlayLayer } from "../hooks/useOverlayLayer";
import { api, readableError } from "../shared/api";
import type { BotInfo, EngineInfo } from "../shared/types";
import { BotAvatarPicker } from "./BotAvatarPicker";
import { BotFace } from "./BotFace";
import { pickAvailableBotName } from "./uiLayout";
import {
  PERSONA_BOUNDARIES,
  PERSONA_PRESETS,
  PERSONA_TONES,
  synthesizePersonaPrompt,
  type PersonaToneId,
} from "./personaSetup";

interface PersonaSetupModalProps {
  bots: BotInfo[];
  engine: EngineInfo;
  initialBotId?: string | null;
  initialSeed?: string;
  initialName?: string;
  onSaved: (bot: BotInfo) => void;
  onClose: () => void;
  notify?: (message: string) => void;
}

function PersonaStepIdentity(props: {
  bots: BotInfo[];
  targetBotId: string;
  avatar: string;
  name: string;
  focus: string;
  busy: boolean;
  onApplyPreset: (id: string) => void;
  onTargetChange: (id: string) => void;
  onAvatarChange: (v: string) => void;
  onNameChange: (v: string) => void;
  onFocusChange: (v: string) => void;
}) {
  return (
    <>
      <div className="persona-presets-row">
        {PERSONA_PRESETS.map((preset) => (
          <button type="button" key={preset.id} className="persona-preset-chip" onClick={() => props.onApplyPreset(preset.id)} title={preset.roleDescription}>
            <BotFace avatar={preset.avatar} mood="rest" /><span>{preset.name} · {preset.roleTitle}</span>
          </button>
        ))}
      </div>
      <label className="persona-field">
        <span>作用对象</span>
        <select value={props.targetBotId} onChange={(e) => props.onTargetChange(e.target.value)} disabled={props.busy}>
          <option value="">＋ 创建全新的专职机器人</option>
          {props.bots.map((bot) => (
            <option key={bot.id} value={bot.id}>更新已有机器人：{bot.name}</option>
          ))}
        </select>
      </label>
      <label className="persona-field">
        <span>机器人名称</span>
        <input value={props.name} maxLength={40} placeholder="例如：安全审计员" onChange={(e) => props.onNameChange(e.target.value)} disabled={props.busy} />
      </label>
      <div className="persona-field">
        <span>头像与形象</span>
        <BotAvatarPicker
          value={props.avatar}
          existingBots={props.bots}
          editingBotId={props.targetBotId || null}
          busy={props.busy}
          onChange={props.onAvatarChange}
        />
      </div>
      <label className="persona-field">
        <span>Q1. TA 主要帮你处理什么任务、核心职责是什么？</span>
        <textarea
          rows={3}
          value={props.focus}
          placeholder="例如：专门检查 SQL 慢查询与索引设计，给出可执行优化方案与风险提示"
          onChange={(e) => props.onFocusChange(e.target.value)}
          disabled={props.busy}
        />
      </label>
    </>
  );
}

function PersonaStepBoundaries(props: {
  tone: PersonaToneId;
  boundaryIds: string[];
  customBan: string;
  onToneChange: (tone: PersonaToneId) => void;
  onToggleBoundary: (id: string) => void;
  onCustomBanChange: (value: string) => void;
}) {
  return (
    <>
      <div className="persona-field">
        <span>Q2. 希望 TA 用什么表达风格和你沟通？</span>
        <div className="persona-tone-grid">
          {PERSONA_TONES.map((item) => (
            <button
              type="button"
              key={item.id}
              className={`persona-tone-card ${props.tone === item.id ? "is-active" : ""}`}
              onClick={() => props.onToneChange(item.id)}
            >
              <strong>{item.label}</strong>
              <small>{item.desc}</small>
            </button>
          ))}
        </div>
      </div>
      <div className="persona-field">
        <span>Q3. 需要严格遵守哪些行为边界？</span>
        <div className="persona-boundary-list">
          {PERSONA_BOUNDARIES.map((item) => (
            <label key={item.id} className="persona-boundary-item">
              <input type="checkbox" checked={props.boundaryIds.includes(item.id)} onChange={() => props.onToggleBoundary(item.id)} />
              <div>
                <strong>{item.label}</strong>
                <small>{item.rule}</small>
              </div>
            </label>
          ))}
        </div>
      </div>
      <label className="persona-field">
        <span>补充禁忌（可选，每行一条，例如「禁止删除测试文件」）</span>
        <textarea rows={2} value={props.customBan} onChange={(e) => props.onCustomBanChange(e.target.value)} placeholder="每行写一条禁止事项…" />
      </label>
    </>
  );
}

function PersonaStepPreview(props: {
  editedRoleDesc: string;
  model: string;
  editedInstructions: string;
  models: EngineInfo["models"];
  busy: boolean;
  onRoleDescChange: (v: string) => void;
  onModelChange: (v: string) => void;
  onInstructionsChange: (v: string) => void;
}) {
  return (
    <>
      <label className="persona-field">
        <span>一句职责摘要（展示在群成员列表，也供智能决策路由参考）</span>
        <input value={props.editedRoleDesc} maxLength={120} onChange={(e) => props.onRoleDescChange(e.target.value)} disabled={props.busy} />
      </label>
      <label className="persona-field">
        <span>选用模型</span>
        <select value={props.model} onChange={(e) => props.onModelChange(e.target.value)} disabled={props.busy}>
          {props.models.map((item) => (
            <option key={item.id} value={item.id}>{item.label}</option>
          ))}
        </select>
      </label>
      <label className="persona-field">
        <span>最终 systemPrompt（可直接微调）</span>
        <textarea rows={9} value={props.editedInstructions} onChange={(e) => props.onInstructionsChange(e.target.value)} disabled={props.busy} />
      </label>
    </>
  );
}

function resolveInitialPersonaModel(initialBot: BotInfo | undefined, engine: EngineInfo): string {
  return initialBot?.model || engine.defaultModel || engine.models[0]?.id || "";
}

function usePersonaWizardState(props: PersonaSetupModalProps) {
  const { bots, engine, initialBotId, initialSeed, initialName, onSaved, onClose, notify } = props;
  const initialBot = initialBotId ? bots.find((b) => b.id === initialBotId) : undefined;
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [targetBotId, setTargetBotId] = useState<string>(initialBot?.id ?? "");
  const [name, setName] = useState(initialBot?.name ?? initialName ?? "");
  const [avatar, setAvatar] = useState(() => (
    initialBot
      ? (initialBot.avatar && !isUnassignedOrLegacyAvatar(initialBot.avatar)
          ? initialBot.avatar
          : `role:${resolveBotAvatarTone(initialBot.avatar, initialBot.id)}`)
      : pickUniqueBotAnimalAvatar(bots.map((item) => item.avatar))
  ));
  const [focus, setFocus] = useState(initialBot?.roleDescription ?? initialSeed ?? "");
  const [tone, setTone] = useState<PersonaToneId>("structured");
  const [boundaryIds, setBoundaryIds] = useState<string[]>(["verify-facts", "explain-impact"]);
  const [customBan, setCustomBan] = useState("");
  const [model, setModel] = useState(() => resolveInitialPersonaModel(initialBot, engine));
  const [editedInstructions, setEditedInstructions] = useState("");
  const [editedRoleDesc, setEditedRoleDesc] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const synthesized = useMemo(() => synthesizePersonaPrompt({
    targetBotId, name, avatar, focus, tone, boundaryIds, customBan,
  }), [targetBotId, name, avatar, focus, tone, boundaryIds, customBan]);

  useEffect(() => {
    if (step !== 3) return;
    setEditedRoleDesc(synthesized.roleDescription);
    setEditedInstructions(synthesized.instructions);
  }, [step, synthesized]);

  const applyPreset = (presetId: string) => {
    const preset = PERSONA_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    if (!targetBotId || !name.trim()) setName(pickAvailableBotName(preset.name, bots, targetBotId || undefined));
    setAvatar(targetBotId ? preset.avatar : pickUniqueBotAnimalAvatar(bots.map((item) => item.avatar), preset.avatar));
    setFocus(preset.focus);
    setTone(preset.tone);
    setBoundaryIds(preset.boundaries);
  };

  const toggleBoundary = (id: string) => {
    setBoundaryIds((cur) => cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]);
  };

  const handleTargetChange = (nextId: string) => {
    setTargetBotId(nextId);
    const chosen = bots.find((b) => b.id === nextId);
    if (chosen) {
      setName(chosen.name);
      setAvatar(
        chosen.avatar && !isUnassignedOrLegacyAvatar(chosen.avatar)
          ? chosen.avatar
          : `role:${resolveBotAvatarTone(chosen.avatar, chosen.id)}`,
      );
      setFocus(chosen.roleDescription || "");
      setModel(chosen.model);
      return;
    }
    setName("");
    setAvatar(pickUniqueBotAnimalAvatar(bots.map((item) => item.avatar)));
    setFocus(initialSeed ?? "");
  };

  const submit = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      const payload = {
        name: name.trim(),
        avatar: avatar.trim() || pickUniqueBotAnimalAvatar(bots.map((item) => item.avatar)),
        roleDescription: editedRoleDesc.trim() || synthesized.roleDescription,
        instructions: editedInstructions.trim() || synthesized.instructions,
        model: model || engine.defaultModel,
      };
      const res = targetBotId ? await api.updateBot(targetBotId, payload) : await api.createBot(payload);
      onSaved(res.bot);
      notify?.(targetBotId ? `已通过 /setup 更新「${res.bot.name}」人设` : `已通过 /setup 创建「${res.bot.name}」`);
      onClose();
    } catch (reason) {
      setError(readableError(reason));
    } finally {
      setBusy(false);
    }
  };

  return {
    step, setStep, targetBotId, name, setName, avatar, setAvatar, focus, setFocus,
    tone, setTone, boundaryIds, customBan, setCustomBan, model, setModel,
    editedInstructions, setEditedInstructions, editedRoleDesc, setEditedRoleDesc,
    busy, error, applyPreset, toggleBoundary, handleTargetChange, submit,
  };
}

export function PersonaSetupModal(props: PersonaSetupModalProps) {
  const { bots, engine, onClose } = props;
  const {
    step, setStep, targetBotId, name, setName, avatar, setAvatar, focus, setFocus,
    tone, setTone, boundaryIds, customBan, setCustomBan, model, setModel,
    editedInstructions, setEditedInstructions, editedRoleDesc, setEditedRoleDesc,
    busy, error, applyPreset, toggleBoundary, handleTargetChange, submit,
  } = usePersonaWizardState(props);

  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useOverlayLayer({
    active: true,
    priority: 40,
    containerRef: dialogRef,
    initialFocusRef: closeRef,
    trapFocus: true,
    restoreFocus: true,
    onEscape: () => { if (!busy) onClose(); },
  });

  return (
    <div className="modal-backdrop" role="presentation" onClick={() => { if (!busy) onClose(); }}>
      <div
        ref={dialogRef}
        className="modal-card persona-setup-modal"
        role="dialog"
        aria-modal="true"
        aria-label="/setup 机器人人设向导"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="persona-setup-head">
          <div>
            <h2><Wand2 size={17} /> /setup 人设与边界向导</h2>
            <p>第 {step} / 3 步 · 用几轮简单问答生成高质量 systemPrompt 与行为约束</p>
          </div>
          <button type="button" className="icon-button" ref={closeRef} onClick={onClose} disabled={busy} aria-label="关闭向导">
            <X size={18} />
          </button>
        </header>

        <div className="persona-setup-steps" aria-label="向导进度">
          {[
            { id: 1, label: "1. 定位与职责" },
            { id: 2, label: "2. 风格与边界" },
            { id: 3, label: "3. 预览与生效" },
          ].map((item) => (
            <button
              type="button"
              key={item.id}
              className={`persona-step-pill ${step === item.id ? "is-active" : step > item.id ? "is-done" : ""}`}
              onClick={() => {
                if (item.id < step || name.trim()) setStep(item.id as 1 | 2 | 3);
              }}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="persona-setup-body">
          {step === 1 && (
            <PersonaStepIdentity
              bots={bots}
              targetBotId={targetBotId}
              avatar={avatar}
              name={name}
              focus={focus}
              busy={busy}
              onApplyPreset={applyPreset}
              onTargetChange={handleTargetChange}
              onAvatarChange={setAvatar}
              onNameChange={setName}
              onFocusChange={setFocus}
            />
          )}

          {step === 2 && (
            <PersonaStepBoundaries
              tone={tone}
              boundaryIds={boundaryIds}
              customBan={customBan}
              onToneChange={setTone}
              onToggleBoundary={toggleBoundary}
              onCustomBanChange={setCustomBan}
            />
          )}

          {step === 3 && (
            <PersonaStepPreview
              editedRoleDesc={editedRoleDesc}
              model={model}
              editedInstructions={editedInstructions}
              models={engine.models}
              busy={busy}
              onRoleDescChange={setEditedRoleDesc}
              onModelChange={setModel}
              onInstructionsChange={setEditedInstructions}
            />
          )}

          {error && <div className="bot-error" role="alert">{error}</div>}
        </div>

        <footer className="persona-setup-foot">
          <button type="button" className="bot-secondary-button" onClick={step === 1 ? onClose : () => setStep((s) => (s - 1) as 1 | 2)} disabled={busy}>
            {step === 1 ? "取消" : <><ChevronLeft size={14} /> 上一步</>}
          </button>
          {step < 3 ? (
            <button type="button" className="bot-primary-button" disabled={busy || !name.trim()} onClick={() => setStep((s) => (s + 1) as 2 | 3)}>
              下一步 <ChevronRight size={14} />
            </button>
          ) : (
            <button type="button" className="bot-primary-button" disabled={busy || !name.trim()} onClick={() => void submit()}>
              {busy ? <LoaderCircle size={14} className="spin" /> : <Sparkles size={14} />}
              {targetBotId ? "保存并更新人设" : "创建机器人并启用"}
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}
