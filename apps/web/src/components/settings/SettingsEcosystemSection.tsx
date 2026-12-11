import { Check, CircleAlert, LoaderCircle, Pencil, PlugZap, Plus, RefreshCw, Sparkles, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api, readableError } from "../../shared/api";
import { confirmAction } from "../../shared/confirmDialog";
import type {
  DiscoveredMcpServer,
  DiscoveredSkill,
  EcosystemDiscoveryResult,
  ImportedEcosystemConfig,
} from "../../shared/types";
import {
  emptyManualMcpForm,
  manualMcpFormFromServer,
  SettingsEcosystemMcpForm,
  type ManualMcpFormState,
} from "./SettingsEcosystemMcpForm";
import { SettingRow, SettingsGroup, SettingsRows } from "./SettingsPrimitives";

const sourceLabels: Record<string, string> = {
  claude: "Claude Code / Desktop",
  codex: "Codex",
  cursor: "Cursor",
  manual: "手动配置",
};

function toggleSetValue(current: Set<string>, id: string, checked: boolean): Set<string> {
  const next = new Set(current);
  if (checked) next.add(id);
  else next.delete(id);
  return next;
}

function DiscoveryResultsCard({
  discovery,
  selectedMcp,
  selectedSkills,
  importing,
  onToggleMcp,
  onToggleSkill,
  onImport,
}: {
  discovery: EcosystemDiscoveryResult;
  selectedMcp: Set<string>;
  selectedSkills: Set<string>;
  importing: boolean;
  onToggleMcp: (id: string, checked: boolean) => void;
  onToggleSkill: (id: string, checked: boolean) => void;
  onImport: () => void;
}) {
  if (discovery.mcpServers.length === 0 && discovery.skills.length === 0) return null;

  return (
    <div className="ecosystem-discovery-card">
      <div className="ecosystem-discovery-head">
        <strong>找到 {discovery.mcpServers.length} 个 MCP 服务 · {discovery.skills.length} 个 Skills</strong>
        <button
          type="button"
          className="settings-inline-button is-primary"
          disabled={importing || (selectedMcp.size === 0 && selectedSkills.size === 0)}
          onClick={onImport}
        >
          {importing ? <LoaderCircle className="spin" size={13} /> : <Check size={13} />} 导入所选项
        </button>
      </div>

      {discovery.mcpServers.length > 0 && (
        <div className="ecosystem-group">
          <div className="ecosystem-group-label">MCP 服务</div>
          {discovery.mcpServers.map((srv) => (
            <label className="ecosystem-item-row" key={srv.id}>
              <input
                type="checkbox"
                checked={selectedMcp.has(srv.id)}
                onChange={(event) => onToggleMcp(srv.id, event.target.checked)}
              />
              <div className="ecosystem-item-copy">
                <div>
                  <strong>{srv.name}</strong>
                  <span className="settings-pill">{sourceLabels[srv.source] ?? srv.source}</span>
                  <span className="settings-pill">{srv.transport}</span>
                </div>
                <code>{srv.url || [srv.command, ...(srv.args ?? [])].join(" ")}</code>
                {srv.envKeys.length > 0 && (
                  <small className="settings-muted">所需环境变量：{srv.envKeys.join(", ")}</small>
                )}
              </div>
            </label>
          ))}
        </div>
      )}

      {discovery.skills.length > 0 && (
        <div className="ecosystem-group">
          <div className="ecosystem-group-label">Skills 与规则</div>
          {discovery.skills.map((skill) => (
            <label className="ecosystem-item-row" key={skill.id}>
              <input
                type="checkbox"
                checked={selectedSkills.has(skill.id)}
                onChange={(event) => onToggleSkill(skill.id, event.target.checked)}
              />
              <div className="ecosystem-item-copy">
                <div>
                  <strong>{skill.name}</strong>
                  <span className="settings-pill">{sourceLabels[skill.source] ?? skill.source}</span>
                </div>
                {skill.description && <small>{skill.description}</small>}
                <code>{skill.path}</code>
              </div>
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

function ImportedEcosystemList({
  imported,
  onEditMcp,
  onRemove,
}: {
  imported: ImportedEcosystemConfig;
  onEditMcp: (server: DiscoveredMcpServer) => void;
  onRemove: (kind: "mcp" | "skill", id: string) => void;
}) {
  if (imported.mcpServers.length === 0 && imported.skills.length === 0) return null;

  return (
    <div className="ecosystem-imported-list">
      <div className="ecosystem-group-label">
        <Sparkles size={13} /> 已接入（{imported.mcpServers.length} MCP · {imported.skills.length} Skills）
      </div>
      {imported.mcpServers.map((srv) => (
        <div className="ecosystem-imported-row" key={srv.id}>
          <div>
            <strong>{srv.name}</strong>
            <span className="settings-pill">{sourceLabels[srv.source] ?? srv.source}</span>
            <code>{srv.url || [srv.command, ...(srv.args ?? [])].join(" ")}</code>
          </div>
          <div className="ecosystem-imported-actions">
            {srv.source === "manual" && (
              <button type="button" className="icon-button" aria-label={`编辑 ${srv.name}`} onClick={() => onEditMcp(srv)}>
                <Pencil size={14} />
              </button>
            )}
            <button type="button" className="icon-button" aria-label={`移除 ${srv.name}`} onClick={() => onRemove("mcp", srv.id)}>
              <Trash2 size={14} />
            </button>
          </div>
        </div>
      ))}
      {imported.skills.map((skill) => (
        <div className="ecosystem-imported-row" key={skill.id}>
          <div>
            <strong>{skill.name}</strong>
            <span className="settings-pill">{skill.source}</span>
            <code>{skill.path}</code>
          </div>
          <button type="button" className="icon-button" aria-label={`移除 ${skill.name}`} onClick={() => onRemove("skill", skill.id)}>
            <Trash2 size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}

export function SettingsEcosystemSection({
  daemonOnline,
  disabled,
}: {
  daemonOnline: boolean;
  disabled?: boolean;
}) {
  const [imported, setImported] = useState<ImportedEcosystemConfig>({ mcpServers: [], skills: [], updatedAt: 0 });
  const [discovery, setDiscovery] = useState<EcosystemDiscoveryResult | null>(null);
  const [selectedMcp, setSelectedMcp] = useState<Set<string>>(() => new Set());
  const [selectedSkills, setSelectedSkills] = useState<Set<string>>(() => new Set());
  const [scanning, setScanning] = useState(false);
  const [importing, setImporting] = useState(false);
  const [manualForm, setManualForm] = useState<ManualMcpFormState | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const loadImported = useCallback(async () => {
    try {
      const res = await api.ecosystem();
      setImported(res.imported);
    } catch {
      // keep silent on initial read if offline
    }
  }, []);

  useEffect(() => {
    void loadImported();
  }, [loadImported]);

  const scanLocal = async () => {
    setScanning(true);
    setError("");
    setNotice("");
    try {
      const res = await api.discoverEcosystem();
      setDiscovery(res.discovery);
      setSelectedMcp(new Set(res.discovery.mcpServers.map((item) => item.id)));
      setSelectedSkills(new Set(res.discovery.skills.map((item) => item.id)));
      if (res.error) setError(res.error);
      else if (res.discovery.mcpServers.length === 0 && res.discovery.skills.length === 0) {
        setNotice("未发现可导入的 MCP 或 Skill。");
      }
    } catch (err) {
      setError(readableError(err, "扫描失败"));
    } finally {
      setScanning(false);
    }
  };

  const importSelected = async () => {
    if (!discovery) return;
    const mcpServers: DiscoveredMcpServer[] = discovery.mcpServers.filter((item) => selectedMcp.has(item.id));
    const skills: DiscoveredSkill[] = discovery.skills.filter((item) => selectedSkills.has(item.id));
    if (mcpServers.length === 0 && skills.length === 0) return;

    setImporting(true);
    setError("");
    setNotice("");
    try {
      const res = await api.importEcosystem({ mcpServers, skills });
      setImported(res.imported);
      setDiscovery(null);
      setNotice(`已导入 ${mcpServers.length} 个 MCP、${skills.length} 个 Skill。`);
    } catch (err) {
      setError(readableError(err, "导入失败"));
    } finally {
      setImporting(false);
    }
  };

  const saveManualMcp = async (server: DiscoveredMcpServer) => {
    setImporting(true);
    setError("");
    setNotice("");
    try {
      const res = await api.importEcosystem({ mcpServers: [server], skills: [] });
      setImported(res.imported);
      setManualForm(null);
      setNotice(`已保存 MCP 服务「${server.name}」。`);
    } catch (err) {
      const msg = readableError(err, "保存 MCP 服务失败");
      setError(msg);
      throw new Error(msg);
    } finally {
      setImporting(false);
    }
  };

  const removeItem = async (kind: "mcp" | "skill", id: string) => {
    const label = kind === "mcp"
      ? imported.mcpServers.find((item) => item.id === id)?.name ?? "该 MCP 服务"
      : imported.skills.find((item) => item.id === id)?.name ?? "该 Skill";
    const ok = await confirmAction({
      title: kind === "mcp" ? "移除外部 MCP 服务" : "移除外部 Skill",
      message: `确定移除「${label}」？`,
      detail: "移除后本机执行器将不再加载此扩展，你可随时重新扫描或添加。",
      confirmLabel: "确认移除",
      tone: "danger",
    });
    if (!ok) return;
    setError("");
    try {
      const res = await api.deleteEcosystemItem(kind, id);
      setImported(res.imported);
      if (manualForm?.editingId === id) setManualForm(null);
    } catch (err) {
      setError(readableError(err, "移除失败"));
    }
  };

  const statusMessage = error
    ? <p className="settings-error" role="alert" style={{ margin: 0 }}><CircleAlert size={15} /><span>{error}</span></p>
    : notice
      ? <p className="settings-success" role="status" style={{ margin: 0 }}><Check size={15} /><span>{notice}</span></p>
      : undefined;

  return (
    <SettingsGroup label="外部 MCP 与 AI 工具扩展" anchor="ecosystem-import">
      <SettingsRows>
        <SettingRow
          icon={PlugZap}
          tone="blue"
          title="扫描本机或手动添加 MCP"
          subtitle="支持扫描 Claude / Codex / Cursor，也支持直接添加抖音 CLI MCP 等本机工具"
          message={statusMessage}
        >
          <div className="ecosystem-row-actions">
            <button
              type="button"
              className="settings-inline-button"
              disabled={disabled || scanning || importing}
              onClick={() => {
                setError("");
                setNotice("");
                setManualForm(emptyManualMcpForm());
              }}
            >
              <Plus size={14} />
              手动添加 MCP
            </button>
            <button
              type="button"
              className="settings-inline-button is-primary"
              disabled={disabled || scanning || importing || !daemonOnline}
              onClick={() => void scanLocal()}
            >
              {scanning ? <LoaderCircle className="spin" size={14} /> : <RefreshCw size={14} />}
              {scanning ? "扫描中…" : daemonOnline ? "开始扫描" : "需连接本机后扫描"}
            </button>
          </div>
        </SettingRow>
      </SettingsRows>

      {manualForm && (
        <SettingsEcosystemMcpForm
          key={manualForm.editingId ?? "new"}
          initial={manualForm}
          busy={Boolean(disabled) || importing}
          onCancel={() => setManualForm(null)}
          onSave={saveManualMcp}
        />
      )}

      {discovery && (
        <DiscoveryResultsCard
          discovery={discovery}
          selectedMcp={selectedMcp}
          selectedSkills={selectedSkills}
          importing={importing}
          onToggleMcp={(id, checked) => setSelectedMcp((cur) => toggleSetValue(cur, id, checked))}
          onToggleSkill={(id, checked) => setSelectedSkills((cur) => toggleSetValue(cur, id, checked))}
          onImport={() => void importSelected()}
        />
      )}

      <ImportedEcosystemList
        imported={imported}
        onEditMcp={(srv) => setManualForm(manualMcpFormFromServer(srv))}
        onRemove={(kind, id) => void removeItem(kind, id)}
      />
    </SettingsGroup>
  );
}
