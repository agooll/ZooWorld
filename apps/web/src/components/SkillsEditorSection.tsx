import { Download, LoaderCircle, PackagePlus, Pencil, Plus, RotateCcw, Search, Share, Sparkles, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  resolveEffectiveMemberSkills,
  type SkillItem,
} from "../../../../packages/protocol/src/index.ts";
import { api, readableError } from "../shared/api";
import { exportSkillsAsJson, MAX_BOT_SKILLS } from "../shared/skillPack";
import type { DiscoveredSkill } from "../shared/types";
import { SkillPackImportPanel } from "./SkillPackImportPanel";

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
  const [editingSkillId, setEditingSkillId] = useState<string | null>(null);
  const [customName, setCustomName] = useState("");
  const [customDesc, setCustomDesc] = useState("");
  const [customInst, setCustomInst] = useState("");
  const [scanning, setScanning] = useState(false);
  const [discovered, setDiscovered] = useState<DiscoveredSkill[]>([]);
  const [scanError, setScanError] = useState("");
  const [packImportOpen, setPackImportOpen] = useState(false);
  const [packNotice, setPackNotice] = useState("");
  const [discoveredQuery, setDiscoveredQuery] = useState("");

  const exportableCount = useMemo(
    () => effective.items.filter((item) => item.source !== "builtin").length,
    [effective.items],
  );

  const filteredDiscovered = useMemo(() => {
    const q = discoveredQuery.trim().toLowerCase();
    if (!q) return discovered;
    return discovered.filter((item) =>
      item.name.toLowerCase().includes(q)
      || item.source.toLowerCase().includes(q)
      || (item.description ?? "").toLowerCase().includes(q)
      || item.path.toLowerCase().includes(q),
    );
  }, [discovered, discoveredQuery]);

  const unaddedDiscovered = useMemo(
    () => filteredDiscovered.filter((item) => !effective.items.some((s) => s.id === `imported:${item.source}:${item.name}`)),
    [effective.items, filteredDiscovered],
  );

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
    if (editingSkillId === skillId) {
      setEditingSkillId(null);
      setAddingCustom(false);
    }
    const next = effective.items.filter((item) => item.id !== skillId);
    void onSave(next);
  };

  const startAddCustom = () => {
    setEditingSkillId(null);
    setCustomName("");
    setCustomDesc("");
    setCustomInst("");
    setAddingCustom((v) => (editingSkillId ? true : !v));
  };

  const startEditCustom = (skill: SkillItem) => {
    setEditingSkillId(skill.id);
    setCustomName(skill.name);
    setCustomDesc(skill.description ?? "");
    setCustomInst(skill.instructions);
    setAddingCustom(true);
  };

  const saveCustomSkill = () => {
    const name = customName.trim();
    const instructions = customInst.trim();
    if (!name || !instructions || busy) return;
    const desc = customDesc.trim();
    const next = editingSkillId
      ? effective.items.map((item) => (item.id === editingSkillId
        ? {
            ...item,
            name,
            ...(desc ? { description: desc } : { description: undefined }),
            instructions,
          }
        : item))
      : [
          ...effective.items,
          {
            id: `custom:${Date.now().toString(36)}`,
            name,
            ...(desc ? { description: desc } : {}),
            instructions,
            source: "custom" as const,
            enabled: true,
          },
        ];
    setEditingSkillId(null);
    setCustomName("");
    setCustomDesc("");
    setCustomInst("");
    setAddingCustom(false);
    void onSave(next);
  };

  const handleScanLocalSkills = async () => {
    if (scanning) return;
    setScanning(true);
    setScanError("");
    try {
      const res = await api.discoverEcosystem();
      setDiscovered(res.discovery.skills ?? []);
      if ((res.discovery.skills ?? []).length === 0) {
        setScanError("未在 ~/.claude / ~/.codex / ~/.cursor / ~/.agents / ~/.gemini / ~/.config/opencode 及当前工作区中扫描到外部技能文件。");
      }
    } catch (reason) {
      setScanError(readableError(reason, "扫描本机技能失败。"));
    } finally {
      setScanning(false);
    }
  };

  const toImportedSkillItem = (skill: DiscoveredSkill, enabled: boolean): SkillItem => {
    const id = `imported:${skill.source}:${skill.name}`;
    const bodyText = skill.body?.trim()
      || `遵循外部技能「${skill.name}」（来源：${skill.source}，路径：${skill.path}）。${skill.description || ""}`;
    const loadMode: "inline" | "on_demand" = (skill.charCount ?? bodyText.length) > 2400 ? "on_demand" : "inline";
    return {
      id,
      name: skill.name,
      description: skill.description || `导入自 ${skill.source}`,
      instructions: bodyText,
      source: "imported",
      sourceTool: skill.source,
      enabled,
      sourcePath: skill.path,
      ...(skill.version ? { version: skill.version } : {}),
      ...(skill.contentSha256 ? { contentSha256: skill.contentSha256 } : {}),
      ...(skill.resourceDir ? { resourceDir: skill.resourceDir } : {}),
      ...(skill.relativeRefs ? { relativeRefs: skill.relativeRefs } : {}),
      loadMode,
      ...(skill.readStatus ? { readStatus: skill.readStatus } : {}),
      ...(skill.readError ? { readError: skill.readError } : {}),
    };
  };

  const importDiscoveredSkill = (skill: DiscoveredSkill) => {
    if (busy) return;
    const id = `imported:${skill.source}:${skill.name}`;
    if (effective.items.some((s) => s.id === id)) {
      toggleSkill(id);
      return;
    }
    if (effective.items.length >= MAX_BOT_SKILLS) {
      setPackNotice(`当前角色技能数量已达上限（${MAX_BOT_SKILLS} 项），请先移除不需要的技能。`);
      return;
    }
    void onSave([...effective.items, toImportedSkillItem(skill, true)]);
  };

  const bindAllDiscovered = () => {
    if (busy || unaddedDiscovered.length === 0) return;
    const remaining = Math.max(0, MAX_BOT_SKILLS - effective.items.length);
    if (remaining === 0) {
      setPackNotice(`当前角色技能数量已达上限（${MAX_BOT_SKILLS} 项），无法继续批量绑定。`);
      return;
    }
    const batch = unaddedDiscovered.slice(0, remaining);
    const autoEnable = batch.length <= 5;
    const addedItems = batch.map((item) => toImportedSkillItem(item, autoEnable));
    const overflow = unaddedDiscovered.length - batch.length;
    const msg = `已批量绑定 ${batch.length} 项本机技能${autoEnable ? "（已默认开启）" : "（数量较多，已默认关闭，按需开启）"}${overflow > 0 ? `，另有 ${overflow} 项超出上限(${MAX_BOT_SKILLS})未绑定` : ""}`;
    setPackNotice(msg);
    void onSave([...effective.items, ...addedItems]);
  };

  const handleExportCustomSkills = () => {
    if (exportableCount === 0) return;
    const json = exportSkillsAsJson(effective.items);
    const blob = new Blob([json], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    const safeName = (botName || "zoo-world").replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, "-");
    anchor.href = url;
    anchor.download = `${safeName}-skills.json`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
    setPackNotice(`已导出 ${exportableCount} 项技能为 JSON 技能包，可直接导入到其他伙伴。`);
  };

  return (
    <div className="skills-editor-block">
      {title && <h4 className="skills-block-title">{title}</h4>}
      <p className="room-members-note">
        支持下方手动添加，也可以直接在对话中让伙伴把聊好的方法论或规范自动生成为技能并实时同步到这里。
      </p>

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
              {skill.source === "custom" && (
                <button
                  type="button"
                  className="icon-button"
                  disabled={busy}
                  aria-label={`编辑自定义技能 ${skill.name}`}
                  title="查看或编辑技能指令"
                  onClick={() => startEditCustom(skill)}
                >
                  <Pencil size={13} />
                </button>
              )}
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
          onClick={startAddCustom}
        >
          <Plus size={13} /> 添加自定义技能
        </button>
        <button
          type="button"
          className="bot-secondary-button"
          disabled={busy}
          onClick={() => {
            setPackImportOpen((v) => !v);
            setPackNotice("");
          }}
        >
          <PackagePlus size={13} /> 导入技能包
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
        {exportableCount > 0 && (
          <button
            type="button"
            className="bot-secondary-button"
            disabled={busy}
            title="导出当前非内置技能为 JSON 技能包"
            onClick={handleExportCustomSkills}
          >
            <Share size={13} /> 导出技能包 ({exportableCount})
          </button>
        )}
      </div>

      {packNotice && <p className="skills-notice-banner">{packNotice}</p>}
      {scanError && <p className="room-members-note">{scanError}</p>}

      {packImportOpen && (
        <SkillPackImportPanel
          existingItems={effective.items}
          busy={busy}
          onImport={async (nextItems, summary) => {
            setPackNotice(summary);
            await onSave(nextItems);
          }}
          onClose={() => setPackImportOpen(false)}
        />
      )}

      {discovered.length > 0 && (
        <div className="discovered-skills-box">
          <div className="discovered-skills-head">
            <div className="discovered-skills-title">
              <Sparkles size={13} /> 本机生态技能（共 {discovered.length} 项）
            </div>
            {unaddedDiscovered.length > 0 && (
              <button
                type="button"
                className="bot-secondary-button"
                disabled={busy}
                onClick={bindAllDiscovered}
              >
                一键绑定未添加 ({unaddedDiscovered.length})
              </button>
            )}
          </div>
          {discovered.length > 6 && (
            <label className="discovered-skills-search">
              <Search size={12} />
              <input
                type="search"
                value={discoveredQuery}
                placeholder="筛选本机技能名称、来源或路径…"
                onChange={(event) => setDiscoveredQuery(event.target.value)}
              />
            </label>
          )}
          <div className="discovered-skills-list">
            {filteredDiscovered.map((item) => {
              const importedId = `imported:${item.source}:${item.name}`;
              const alreadyAdded = effective.items.some((s) => s.id === importedId);
              return (
                <div key={`${item.source}:${item.path}`} className="discovered-skill-row">
                  <div className="discovered-skill-copy">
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
            {filteredDiscovered.length === 0 && (
              <p className="room-members-note">没有匹配「{discoveredQuery.trim()}」的本机技能。</p>
            )}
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
              rows={4}
              maxLength={8000}
              placeholder="启用该技能时注入到提示词的具体方法与规范…"
              onChange={(e) => setCustomInst(e.target.value)}
            />
          </label>
          <div className="room-settings-actions">
            <button type="button" className="bot-secondary-button" onClick={() => { setAddingCustom(false); setEditingSkillId(null); }}>取消</button>
            <button
              type="button"
              className="bot-primary-button"
              disabled={busy || !customName.trim() || !customInst.trim()}
              onClick={saveCustomSkill}
            >
              {editingSkillId ? "保存修改" : "保存技能"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
