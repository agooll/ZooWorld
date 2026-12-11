import { Download, LoaderCircle, Plus, RotateCcw, Sparkles, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import {
  resolveEffectiveMemberSkills,
  type SkillItem,
} from "../../../../packages/protocol/src/index.ts";
import { api, readableError } from "../shared/api";
import type { DiscoveredSkill } from "../shared/types";

export function SkillsEditorSection({
  title,
  botName,
  botSkills,
  roomCustomized,
  customizedItems,
  busy = false,
  onSave,
  onResetToBot,
}: {
  title?: string;
  botName?: string;
  botSkills?: SkillItem[];
  roomCustomized?: boolean;
  customizedItems?: SkillItem[];
  busy?: boolean;
  onSave: (nextItems: SkillItem[]) => Promise<void> | void;
  onResetToBot?: () => Promise<void> | void;
}) {
  const effective = roomCustomized && customizedItems
    ? resolveEffectiveMemberSkills(botSkills, { __self: customizedItems }, "__self")
    : resolveEffectiveMemberSkills(botSkills);

  const [addingCustom, setAddingCustom] = useState(false);
  const [customName, setCustomName] = useState("");
  const [customDesc, setCustomDesc] = useState("");
  const [customInst, setCustomInst] = useState("");
  const [scanning, setScanning] = useState(false);
  const [discovered, setDiscovered] = useState<DiscoveredSkill[]>([]);
  const [scanError, setScanError] = useState("");

  useEffect(() => {
    let cancelled = false;
    void api.ecosystem()
      .then((res) => {
        if (!cancelled && res.imported?.skills?.length) {
          setDiscovered(res.imported.skills);
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const toggleSkill = (skillId: string) => {
    if (busy) return;
    const next = effective.items.map((item) =>
      item.id === skillId ? { ...item, enabled: !item.enabled } : item,
    );
    void onSave(next);
  };

  const removeCustomSkill = (skillId: string) => {
    if (busy) return;
    const next = effective.items.filter((item) => item.id !== skillId);
    void onSave(next);
  };

  const addCustomSkill = () => {
    const name = customName.trim();
    const instructions = customInst.trim();
    if (!name || !instructions || busy) return;
    const newItem: SkillItem = {
      id: `custom:${Date.now().toString(36)}`,
      name,
      ...(customDesc.trim() ? { description: customDesc.trim() } : {}),
      instructions,
      source: "custom",
      enabled: true,
    };
    setCustomName("");
    setCustomDesc("");
    setCustomInst("");
    setAddingCustom(false);
    void onSave([...effective.items, newItem]);
  };

  const handleScanLocalSkills = async () => {
    if (scanning) return;
    setScanning(true);
    setScanError("");
    try {
      const res = await api.discoverEcosystem();
      setDiscovered(res.discovery.skills ?? []);
      if ((res.discovery.skills ?? []).length === 0) {
        setScanError("未在 ~/.claude / ~/.codex / ~/.cursor 中扫描到外部技能文件。");
      }
    } catch (reason) {
      setScanError(readableError(reason, "扫描本机技能失败。"));
    } finally {
      setScanning(false);
    }
  };

  const importDiscoveredSkill = (skill: DiscoveredSkill) => {
    if (busy) return;
    const id = `imported:${skill.source}:${skill.name}`;
    if (effective.items.some((s) => s.id === id)) {
      toggleSkill(id);
      return;
    }
    const bodyText = skill.body?.trim()
      || `遵循外部技能「${skill.name}」（来源：${skill.source}，路径：${skill.path}）。${skill.description || ""}`;
    const loadMode: "inline" | "on_demand" = (skill.charCount ?? bodyText.length) > 2400 ? "on_demand" : "inline";
    const nextItem: SkillItem = {
      id,
      name: skill.name,
      description: skill.description || `导入自 ${skill.source}`,
      instructions: bodyText,
      source: "imported",
      sourceTool: skill.source,
      enabled: true,
      sourcePath: skill.path,
      ...(skill.version ? { version: skill.version } : {}),
      ...(skill.contentSha256 ? { contentSha256: skill.contentSha256 } : {}),
      ...(skill.resourceDir ? { resourceDir: skill.resourceDir } : {}),
      ...(skill.relativeRefs ? { relativeRefs: skill.relativeRefs } : {}),
      loadMode,
      ...(skill.readStatus ? { readStatus: skill.readStatus } : {}),
      ...(skill.readError ? { readError: skill.readError } : {}),
    };
    void onSave([...effective.items, nextItem]);
  };

  return (
    <div className="skills-editor-block">
      {title && <h4 className="skills-block-title">{title}</h4>}

      {botName && onResetToBot && (
        <div className={`skills-inherit-banner ${roomCustomized ? "is-customized" : ""}`}>
          <span>
            {roomCustomized
              ? `已为本群单独定制「${botName}」的技能，不影响其单聊设置。`
              : `本群还没有改过「${botName}」的技能，当前先沿用它自己的技能；开关任意一项后将自动转为本群独立定制。`}
          </span>
          {roomCustomized && (
            <button
              type="button"
              className="perm-reset-btn"
              disabled={busy}
              onClick={() => void onResetToBot()}
            >
              <RotateCcw size={12} /> 恢复沿用
            </button>
          )}
        </div>
      )}

      <div className="skills-list">
        {effective.items.map((skill) => (
          <div key={skill.id} className={`skill-card ${skill.enabled ? "is-enabled" : ""}`}>
            <div className="skill-card-copy">
              <div className="skill-card-head">
                <strong>{skill.name}</strong>
                <span className="skill-source-tag">
                  {skill.source === "builtin" ? "内置" : skill.source === "imported" ? `已绑定 · ${skill.sourceTool || "外部"}` : "自定义"}
                </span>
                {skill.version && <span className="skill-source-tag">v{skill.version}</span>}
                {skill.contentSha256 && <span className="skill-source-tag">#{skill.contentSha256.slice(0, 8)}</span>}
                {skill.readStatus && skill.readStatus !== "ready"
                  ? <span className="skill-source-tag">{skill.readStatus === "missing" ? "文件缺失" : "不可读"}</span>
                  : skill.enabled && <span className="skill-source-tag">本轮可加载{skill.loadMode === "on_demand" ? "（按需）" : ""}</span>}
              </div>
              <small>{skill.description || skill.instructions}</small>
            </div>
            <div className="skill-card-controls">
              {skill.source !== "builtin" && (
                <button
                  type="button"
                  className="icon-button"
                  disabled={busy}
                  title="移除技能"
                  onClick={() => removeCustomSkill(skill.id)}
                >
                  <Trash2 size={13} />
                </button>
              )}
              <button
                type="button"
                role="switch"
                aria-checked={skill.enabled}
                aria-label={`启用技能 ${skill.name}`}
                disabled={busy}
                className={`aster-switch ${skill.enabled ? "is-on" : ""}`}
                onClick={() => toggleSkill(skill.id)}
              >
                <span className="aster-switch-thumb" />
              </button>
            </div>
          </div>
        ))}
      </div>

      <div className="skills-actions-row">
        <button
          type="button"
          className="bot-secondary-button"
          disabled={busy}
          onClick={() => setAddingCustom((v) => !v)}
        >
          <Plus size={13} /> 添加自定义技能
        </button>
        <button
          type="button"
          className="bot-secondary-button"
          disabled={busy || scanning}
          onClick={() => void handleScanLocalSkills()}
        >
          {scanning ? <LoaderCircle className="spin" size={13} /> : <Download size={13} />}
          {scanning ? "扫描中…" : "扫描本机外部技能"}
        </button>
      </div>

      {scanError && <p className="room-members-note">{scanError}</p>}

      {discovered.length > 0 && (
        <div className="discovered-skills-box">
          <div className="discovered-skills-title"><Sparkles size={13} /> 可导入的本机生态技能（~/.claude / ~/.codex / ~/.cursor）</div>
          <div className="discovered-skills-list">
            {discovered.slice(0, 12).map((item) => {
              const importedId = `imported:${item.source}:${item.name}`;
              const alreadyAdded = effective.items.some((s) => s.id === importedId);
              return (
                <div key={`${item.source}:${item.path}`} className="discovered-skill-row">
                  <div>
                    <strong>{item.name}</strong>
                    <small>
                      {alreadyAdded ? "已绑定" : "已发现"} · {item.source}
                      {item.version ? ` v${item.version}` : ""}
                      {item.contentSha256 ? ` #${item.contentSha256.slice(0, 8)}` : ""}
                      {` · ${item.description || item.path}`}
                    </small>
                  </div>
                  <button
                    type="button"
                    className="bot-secondary-button"
                    disabled={busy}
                    onClick={() => importDiscoveredSkill(item)}
                  >
                    {alreadyAdded ? "切换" : "绑定"}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {addingCustom && (
        <div className="custom-skill-form">
          <label>
            技能名称
            <input
              value={customName}
              maxLength={80}
              placeholder="例如：数据库迁移核查"
              onChange={(e) => setCustomName(e.target.value)}
            />
          </label>
          <label>
            简介（可选）
            <input
              value={customDesc}
              maxLength={200}
              placeholder="一句话说明适用场景"
              onChange={(e) => setCustomDesc(e.target.value)}
            />
          </label>
          <label>
            执行指令
            <textarea
              value={customInst}
              rows={3}
              maxLength={4000}
              placeholder="启用该技能时注入到提示词的具体方法与规范…"
              onChange={(e) => setCustomInst(e.target.value)}
            />
          </label>
          <div className="room-settings-actions">
            <button type="button" className="bot-secondary-button" onClick={() => setAddingCustom(false)}>取消</button>
            <button
              type="button"
              className="bot-primary-button"
              disabled={busy || !customName.trim() || !customInst.trim()}
              onClick={addCustomSkill}
            >
              保存技能
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
